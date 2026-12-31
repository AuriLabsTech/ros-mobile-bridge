// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * ZenohClient: the `IProtocolClient` for a robot running `rmw_zenoh`.
 *
 * A native Zenoh session client (ADR 0030) over the global `WebSocket`, with
 * no runtime dependency, talking to the robot's `rmw_zenohd` router on a
 * `ws/` listener. This file is the ROS client: it reads the robot's topics
 * and services from the graph's liveliness tokens and builds actions and
 * parameters from service calls and subscriptions. The wire protocol lives
 * in `src/zenoh/`, and the `rmw_zenoh` conventions (key expressions, type
 * hashes, attachments) in `src/rmwZenoh/`.
 */

import type { MessageDefinition } from '@foxglove/message-definition';
import type {
  ActionGoalHandle,
  BucketDef,
  CallServiceOptions,
  CircuitBreakerState,
  ConnectOptions,
  ConnectionStatus,
  DiscoveryState,
  IProtocolClient,
  ListParametersOptions,
  ParameterAtomicResult,
  ParameterChange,
  ParameterDescription,
  ParameterReading,
  ParameterSetResult,
  PublishOptions,
  PublishPermission,
  RobotTimeStatus,
  RosMessage,
  SchemaDefinition,
  SendActionGoalOptions,
  ServiceInfo,
  SubscribeOptions,
  SubscriptionState,
  SubscriptionStats,
  ThrottleMode,
  TopicEndpoints,
  TopicInfo,
  ProtocolClientOptions,
  ProtocolLogger,
} from './types';
import { abandonSocket } from './abandonSocket';
import { actionNames, actionTypeOf, sendGoalService } from './actionDiscovery';
import { sendActionGoalAfter, sendComposedActionGoal, type ActionGoalPort } from './actionGoal';
import { cdrPayloadCodec, fieldlessCdrPayloadCodec, type CdrPayloadCodec } from './cdrPayload';
import { ControlOutbox } from './ControlOutbox';
import { DiscoveryStateHolder } from './discoveryState';
import {
  ActionGoalError,
  ParameterServiceError,
  ServiceResponseDecodeError,
  connectAbortReason,
  validateBackgroundIntervalMs,
  validateCallServiceTimeoutMs,
} from './errors';
import { setModeGetter } from './EventLoopMonitor';
import { KeyedListenerSets, ListenerSet } from './listeners';
import * as parameters from './parameters';
import type { ParameterPort } from './parameters';
import { PendingCalls } from './PendingCalls';
import { randomBytes } from './randomBytes';
import { LatencyProbe, type LatencyProbeAttempt } from './LatencyProbe';
import { ReconnectCycle } from './ReconnectCycle';
import { encodeAttachment, readAttachment } from './rmwZenoh/attachment';
import { RosGraph, clientNodeName, qualifiedNodeName } from './rmwZenoh/graph';
import {
  DEFAULT_QOS,
  TYPE_HASH_NOT_SUPPORTED,
  dataKey,
  ddsTypeName,
  endpointToken,
  hashForm,
  nodeToken,
  parseDataKey,
  rosTypeName,
  topicBufferCpuKeyExpr,
  topicSubscriptionKeyExpr,
  type EndpointQos,
  type GraphEndpoint,
  type NodeInfo,
} from './rmwZenoh/keyExpr';
import { ZenohRobotClock } from './rmwZenoh/robotClock';
import { RobotAskTimeout, RobotDefinitions } from './rmwZenoh/typeDescription';
import { refuseRobotNow } from './robotTime';
import { roundTripMs, roundTripStart } from './roundTrip';
import { safeLogger } from './safeLogger';
import { socketErrorText } from './socketErrorText';
import { SchemaSources, type LocalDefinitions } from './schemaSources';
import { toSchemaDefinition } from './schemaDefinition';
import { serviceOfSide } from './schemaName';
import { schemaToTemplate } from './schemaToTemplate';
import { EMPTY_REQUEST_CDR, isEmptyRequest } from './serviceRequest';
import { buildEffectivePresets } from './SubscriptionBandwidth';
import { TopicDelivery, type DeliveryLabel } from './TopicDelivery';
import { distinctTopics, notKnown } from './topicEndpoints';
import { withSource } from './topicSource';
import { CLIENT_LEASE_MS, ZenohSession, type Sample, type SessionEnd } from './zenoh/session';

/** Every liveliness token of every ROS domain: the domain is read from them (ADR 0030 decision 13). */
const GRAPH_KEY = '@ros2_lv/**';
/** The type of `/clock`, whose samples feed sim time (ADR 0037 decision 4). */
const CLOCK_TYPE = 'rosgraph_msgs/msg/Clock';

/**
 * Whether `sub` is the robot's sim clock: `/clock` by name, as `use_sim_time`
 * nodes read it, and of its own type.
 */
function isSimClock(sub: { topic: string; label: { schemaName: string } | null }): boolean {
  return sub.topic === '/clock' && sub.label?.schemaName === CLOCK_TYPE;
}

/** Lowercase hex of `bytes`, the form a token carries a Zenoh session id in. */
function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** A type's labels and its codec; `null` when no definition is known (raw delivery). */
interface ZenohLabel extends DeliveryLabel {
  readonly codec: CdrPayloadCodec | null;
  /** The definition the codec reads, recorded against each record it decodes (ADR 0031). */
  readonly defs: MessageDefinition[] | undefined;
  /**
   * The type hash segment of the publishers' keys: a type hash, or Humble's
   * `TypeHashNotSupported`. The codec was checked against it, so a sample
   * under another segment may need another codec.
   */
  readonly hashSegment: string;
  /** With no codec: why the robot's own description could not be used, if it was asked. */
  readonly robotSaid: string | null;
}

/**
 * One subscribed topic (stage 3). Pending until the graph shows publishers
 * that agree on one type (ADR 0004, ADR 0030 decision 14); then its Zenoh
 * subscriber and MS token are declared, and they stay declared while the
 * topic is subscribed, so a publisher that comes back delivers at once.
 */
interface ZenohSubscription {
  readonly topic: string;
  readonly delivery: TopicDelivery<Uint8Array, ZenohLabel>;
  /**
   * The type each callback named (`SubscribeOptions.schemaName`), in the order
   * given; a callback that named none has no entry. A name goes with its callback.
   */
  readonly namedTypes: Map<(msg: RosMessage) => void, string>;
  /** The callback whose subscribe opened the topic; `null` once it is removed. */
  opener: ((msg: RosMessage) => void) | null;
  /**
   * The named type in use, once a publisher had it. It stays for as long as
   * a callback names it: another name would take the first callback's
   * data away, and its publisher leaving is no reason to deliver another type.
   */
  heldType: string | null;
  /** The type last settled on, named or not. It stays while it has a publisher. */
  runningType: string | null;
  /** The type every publisher agrees on, or the named one; `null` while pending. */
  label: ZenohLabel | null;
  /**
   * The Zenoh subscribers while declared, else empty: the base key and the
   * shared CPU buffer channel (`topicBufferCpuKeyExpr`), both always, since
   * a publisher of a buffer-aware type may send on either.
   */
  subscriberIds: number[];
  /** The MS token and what it declared: type, hash and QoS chunk together. */
  token: { id: number; declared: string } | null;
  /** The tokens of the transient local publishers whose history was asked for. */
  historyAsked: Set<string>;
  /** Whether any publisher of the topic is transient local: its cache may replay a sample. */
  anyLatched: boolean;
  /**
   * Per clock (a stamp's Zenoh id), the times of the latest samples
   * delivered while `anyLatched`, oldest first, at most `SEEN_STAMPS` each:
   * a history reply repeats a live sample with its stamp, and one already
   * seen is not delivered again. Per clock, so a fast publisher in one
   * process cannot push out what another delivered.
   */
  seenStamps: Map<string, Set<bigint>>;
  /** What the last type warning named: the disagreeing types, or the one in use and those left out. */
  warnedTypes: string | null;
  warnedRaw: boolean;
}

/**
 * One topic this client publishes (stage 4). Its MP token is declared once
 * the graph tells how to name the type (domain, naming form, type hash);
 * until then, and while that cannot be settled, a publish is dropped with
 * one warning per reason.
 */
interface ZenohPublisher {
  readonly topic: string;
  /** The type as the app named it. */
  readonly schemaName: string;
  /** Where a PUT goes, its codec and the token declared for it; `null` until settled. */
  route: { key: string; codec: CdrPayloadCodec; tokenId: number } | null;
  /** The last sequence number sent: the first PUT carries 1. */
  sequence: bigint;
  /** Names this publisher in each attachment, as a ROS publisher's GID does. */
  readonly gid: Uint8Array;
  /** The reason a warning last named, so each is told once. */
  warned: string | null;
}

/** A publish held for the first graph view; `control` marks one from the control outbox. */
interface HeldPublish {
  readonly pub: ZenohPublisher;
  readonly data: Record<string, unknown>;
  readonly control: boolean;
}

/**
 * One service this client has called (stage 5): its SC token, declared at
 * the first call so the robot's graph shows the client as it shows any ROS
 * service client, and what each request's attachment carries.
 */
interface ZenohServiceClient {
  /** The data key the token was declared for; a server of another type or hash needs a new one. */
  readonly key: string;
  readonly tokenId: number;
  /** The last sequence number sent: the first request carries 1. */
  sequence: bigint;
  /** Names this client in each attachment, as a ROS client's GID does. */
  readonly gid: Uint8Array;
}

/** A service call waiting for its answer, or for the graph before it is sent. */
interface ZenohServiceCall {
  readonly service: string;
  /**
   * The call's whole deadline. The query carries it to the router, plus
   * `ROUTER_DEADLINE_MARGIN_MS`, as its Timeout extension, so the router's
   * `queries_default_timeout` does not end the call first. Not reduced by a
   * wait for the graph: the local timer started before that wait. `null`
   * for an unbounded call (the action composition's, ADR 0009): no local
   * timer, and the router is told never.
   */
  readonly timeoutMs: number | null;
  /**
   * The answer comes when robot-side work ends, not when the request is
   * served, so the round trip feeds no `onLatency` sample (ADR 0016): the
   * two `get_result` legs of an action goal.
   */
  readonly workGoverned: boolean;
  resolve(response: Record<string, unknown>): void;
  reject(error: Error): void;
  /** When the query went out, for `onLatency`; `null` while it waits for the graph. */
  startedAt: number | null;
  /** The query's request id once sent, so a timeout can stop routing its replies. */
  rid: number | null;
  /** Settled by any path: answer, timeout, or the link's end. */
  settled: boolean;
}

/** Where a call to one service goes: the key its servers agree on, and its type. */
interface ServiceTarget {
  key: string;
  ddsType: string;
  rosType: string;
  hashSegment: string;
  /** The servers' nodes, fully qualified: the robot's description is asked of them. */
  nodes: string[];
}

/** The default local timeout of a call, as on the other clients. */
const DEFAULT_CALL_TIMEOUT_MS = 30_000;

/**
 * How much later than a call's own deadline the router is told to end its
 * query. The local timer should win: the router's "Timeout" error rejects
 * with the robot's text and reports the whole deadline as a latency sample.
 * Only the request's one-way trip separates the two timers otherwise, and an
 * app's timers can run late (a hidden browser tab). A timer more than this
 * late still loses; the `timeoutMs` TSDoc says so. Mirrors rosbridge's
 * `SERVICE_CALL_BACKSTOP_MARGIN_MS`, the other way round.
 */
const ROUTER_DEADLINE_MARGIN_MS = 1_000;

/**
 * How long publishes made before the first graph view are held for it,
 * counted from the first one held: the wait a goal gives the graph.
 */
const PUBLISH_HOLD_MS = DEFAULT_CALL_TIMEOUT_MS;

/**
 * How long a node's `~/get_type_description` may take. The nodes behind a
 * type are asked at once, so this is the longest a subscription waits
 * pending for the robot's answer: a node that holds the call (a busy
 * single-threaded executor) does not hold it for a whole call timeout.
 */
const ROBOT_DESCRIPTION_TIMEOUT_MS = 5_000;

/**
 * How long `getSchemaDefinition` waits for the first graph view after
 * `connect()` before answering from the definitions the client holds, as
 * Foxglove's lookup waits for the bridge's first service list.
 */
const SCHEMA_GRAPH_WAIT_MS = 2_000;

/** A service side named in two parts, `pkg/Name_Request`. */
const TWO_PART_SERVICE_SIDE = /^[^/]+\/[^/]+_(?:Request|Response)$/;

/** A definition found for a schema getter, under its three-part name. */
interface SchemaFound {
  defs: MessageDefinition[];
  name: string;
}

/** No definition found: the robot's hashes for `owner` whose nodes have not answered yet. */
interface SchemaToAsk {
  owner: string;
  ask: { hash: string; nodes: string[] }[];
}

const TEXT_DECODER = new TextDecoder();

/** The codec of a definition; one with no fields reads and writes the fieldless form. */
function codecFor(defs: MessageDefinition[]): CdrPayloadCodec {
  return (defs[0]?.definitions.length ?? 0) === 0
    ? fieldlessCdrPayloadCodec()
    : cdrPayloadCodec(defs);
}

/**
 * A request's CDR. An empty request takes its definition's zero values, or
 * with no definition the empty message's bytes; a non-empty one with no
 * definition throws, as on Foxglove.
 */
function encodeServiceRequest(
  service: string,
  rosType: string,
  defs: MessageDefinition[] | undefined,
  request: Record<string, unknown>,
): Uint8Array {
  if (defs)
    return codecFor(defs).encode(isEmptyRequest(request) ? schemaToTemplate(defs) : request);
  if (isEmptyRequest(request)) return EMPTY_REQUEST_CDR;
  throw new Error(
    `Service "${service}" (type "${rosType}") has no usable request schema: no definition ` +
      'of the type is known, so a non-empty request cannot be encoded. Supply it in ' +
      'schemaTexts; an empty request still goes out as the empty message.',
  );
}

/** A request's CDR, or the error that says why it could not be written. */
function encodedRequest(
  service: string,
  rosType: string,
  defs: MessageDefinition[] | undefined,
  request: Record<string, unknown>,
): Uint8Array | Error {
  try {
    return encodeServiceRequest(service, rosType, defs, request);
  } catch (err) {
    return new Error(
      `Failed to encode request for "${service}": ` +
        (err instanceof Error ? err.message : String(err)),
    );
  }
}

/** A type hash that could not be computed, as `serviceDefinitions` records it. */
const UNCOMPUTED = '';

/**
 * Why a call to `target` is refused: the definition held has hash
 * `unmatched` (or `UNCOMPUTED`), not the server's, and the robot's own
 * description could not stand in, for the reason `robotSaid` when it was
 * asked.
 */
function serviceHashRefusal(
  target: ServiceTarget,
  unmatched: string,
  robotSaid: string | null,
): Error {
  const held =
    unmatched === UNCOMPUTED
      ? `the type hash of ${target.rosType} could not be computed: its text refers to a ` +
        'type no schema text defines. Supply that type in schemaTexts.'
      : `the robot's type hash for ${target.rosType} is ${target.hashSegment}, and the ` +
        `definition this client holds has ${unmatched}. Supply the text the robot's ` +
        'server was built from in schemaTexts.';
  const robot =
    robotSaid === null ? '' : ` The robot's own description could not be used: ${robotSaid}.`;
  return new Error(held + robot);
}

/**
 * A service reply's CDR as the caller's response, or the
 * `ServiceResponseDecodeError` that says why not (ADR 0020): no definition
 * known, a fieldless one meeting data, or bytes the reader throws on.
 * rmw_zenoh replies carry CDR, so the encoding is `'cdr'`.
 */
function decodeServiceResponse(
  service: string,
  defs: MessageDefinition[] | undefined,
  payload: Uint8Array,
): Record<string, unknown> {
  if (!defs) throw new ServiceResponseDecodeError('no-schema', service, 'cdr', payload);
  const result = codecFor(defs).decode(payload);
  if (result.ok) return result.message;
  if (result.reason === 'unaccounted-bytes') {
    throw new ServiceResponseDecodeError(
      'schema-mismatch',
      service,
      'cdr',
      payload,
      'the response type has no fields, but the response carries data',
    );
  }
  throw new ServiceResponseDecodeError('malformed', service, 'cdr', payload, result.detail);
}

/**
 * How many delivered stamps a subscription remembers per clock. A history
 * reply older than that many later samples from its own process can come a
 * second time.
 */
const SEEN_STAMPS = 1024;

/** How many clocks (publishing processes) a subscription remembers stamps for. */
const SEEN_CLOCKS = 64;

/**
 * A publisher's type as its key names it: marked Humble, whose keys carry no
 * hash, or with the start of its type hash, so two definitions of one type
 * name count as two types. One codec reads one definition.
 */
function typeAsPublished(p: GraphEndpoint): string {
  return hashForm(p.hashSegment) === 'unsupported'
    ? `${p.rosType} (Humble)`
    : `${p.rosType} (type hash ${p.hashSegment.slice('RIHS01_'.length, 'RIHS01_'.length + 8)})`;
}

/** The type a subscribe names, as the graph spells it, or `null`. */
function typeNamedIn(options: SubscribeOptions | undefined): string | null {
  const name = options?.schemaName;
  return name ? (threePartMessageType(name) ?? name) : null;
}

/** How a type is named on the robot, for a publisher. */
interface PublishNaming {
  domain: number;
  ddsType: string;
  rosType: string;
  form: 'rihs01' | 'unsupported';
}

/** Why a publisher cannot be settled: `reason` keys its one warning. */
interface PublishRefusal {
  reason: string;
  why: string;
}

/**
 * Why publishes of `rosType` are dropped when no definition serves: none is
 * held, or the one held has hash `unmatched`, not one of `robotHashes`; and
 * the robot's own description could not stand in, for the reason
 * `robotSaid` when it was asked.
 */
function noPublishDefinition(
  rosType: string,
  robotHashes: ReadonlySet<string>,
  unmatched: string | null,
  robotSaid: string | null,
): PublishRefusal {
  const robot =
    robotSaid === null ? '' : ` (the robot's own description could not be used: ${robotSaid})`;
  if (unmatched === null) {
    return {
      reason: 'no definition',
      why: `no definition of ${rosType} is known${robot}; supply it in schemaTexts`,
    };
  }
  return {
    reason: 'hash',
    why:
      `the robot's type hash for ${rosType} is ${[...robotHashes].sort().join(', ')}, ` +
      `and the definition this client holds has ${unmatched}${robot}`,
  };
}

/** `pkg/msg/Name` for a message type named in two or three parts, else `null`. */
function threePartMessageType(schemaName: string): string | null {
  const dds = ddsTypeName(schemaName, 'msg');
  return dds === null ? null : rosTypeName(dds);
}

/** The publishers' history depths added up: what the bridges ask for (ADR 0033). */
function sumDepths(publishers: readonly GraphEndpoint[]): number {
  return publishers.reduce((total, p) => total + p.qos.depth, 0);
}

/**
 * Whether `sample` was already delivered on `sub`, remembering it if not.
 * Only while a publisher is transient local, even beside volatile ones (the
 * topic may turn all transient local and ask for history later), and only
 * for a stamped sample: a stamp (clock id and time) names one sample, and a
 * cache's reply keeps it.
 */
function seenBefore(sub: ZenohSubscription, sample: Sample): boolean {
  if (!sample.timestamp || !sub.anyLatched) return false;
  const clock = hex(sample.timestamp.zid);
  let times = sub.seenStamps.get(clock);
  if (!times) {
    times = new Set();
    sub.seenStamps.set(clock, times);
    // Processes that came and went leave clocks behind; keep the newest.
    if (sub.seenStamps.size > SEEN_CLOCKS) {
      sub.seenStamps.delete(sub.seenStamps.keys().next().value!);
    }
  }
  if (times.has(sample.timestamp.time)) return true;
  times.add(sample.timestamp.time);
  if (times.size > SEEN_STAMPS) times.delete(times.values().next().value!);
  return false;
}

/** Unix nanoseconds from a Zenoh NTP64 time: seconds in the upper 32 bits, a binary fraction below. */
function ntp64ToNs(time: bigint): { sec: number; nsec: number; ns: number } {
  const sec = Number(time >> 32n);
  const nsec = Math.floor((Number(time & 0xffffffffn) * 1e9) / 2 ** 32);
  return { sec, nsec, ns: sec * 1e9 + nsec };
}

/** Take the client's handlers off a socket it closes on purpose, so its close event reports nothing. */
function detachSocket(ws: WebSocket): void {
  ws.onopen = null;
  ws.onmessage = null;
  ws.onerror = () => {}; // an unlistened 'error' crashes Node's `ws`
  ws.onclose = null;
}

/** How long one connect attempt may take, socket open to session open. */
const CONNECTION_TIMEOUT_MS = 10_000;

/** `latencyProbeMs` when the consumer gives none (ADR 0015 decision 5). */
const DEFAULT_LATENCY_PROBE_MS = 30_000;

/**
 * The latency probe's key: this session's own liveliness tokens on any
 * domain. The router answers it from its own token table, and the answer is
 * at most this client's node token, whatever the robot runs.
 */
function latencyProbeKey(zid: string): string {
  return `@ros2_lv/*/${zid}/**`;
}

/** The error a session end reports when it ends a connect attempt. */
function sessionEndError(cause: SessionEnd): Error {
  switch (cause.kind) {
    case 'version-mismatch':
      return new Error(
        `The robot's Zenoh router speaks protocol version ${cause.theirs}; this client ` +
          `speaks version ${cause.ours}, the version of every Zenoh 1.x release. ` +
          'Use a router from Zenoh 1.0 or later.',
      );
    case 'router-close':
      return new Error(
        `The Zenoh router closed the session before it opened (reason ${cause.reason}). ` +
          'Reason 0 can mean the router requires a user and password, and reason 2 that ' +
          "it runs a Zenoh older than 1.0; the router's log names the cause.",
      );
    case 'lease-expired':
      return new Error(`The Zenoh router sent nothing for ${cause.silentMs}ms.`);
    case 'protocol-error':
      return new Error(`Zenoh protocol error: ${cause.message}`);
    case 'local-close':
      return new Error('The Zenoh session was closed.');
  }
}

/**
 * {@link IProtocolClient} over a Zenoh router that carries a ROS 2 graph
 * (rmw_zenoh), with no bridge node on the robot.
 *
 * With no bridge, the client encodes and decodes messages itself, so it
 * needs each type's definition: a text from `schemaTexts`, the bundled
 * standard types, or, on Jazzy and later, the robot's own description of
 * the type. That last one is asked of the nodes that publish the topic or
 * serve the service (for a publish, the nodes that use the type on any
 * topic), all at once, and each may take up to 5 s to answer. Meanwhile a
 * `subscribe()` stays `'pending'` and delivers nothing, a `callService()`
 * waits inside its own `timeoutMs`, and a `publish()` is dropped with one
 * warning, never sent late: call `ensureAdvertised()` early to start the
 * ask before the first publish. Supplying the type in `schemaTexts` skips
 * the wait. When no node can describe the type, the subscription delivers
 * raw bytes and warns once with the robot's reason, and publishes stay
 * dropped with one warning naming it.
 *
 * `getSchemaDefinition()` reads the same sources. Right after `connect()`
 * it waits up to 2 s for the robot's graph, then asks the nodes that use
 * the type when nothing it holds serves (up to 5 s). It resolves to `null`
 * when none can describe the type. `getSchemaTemplate()` cannot wait and
 * asks nothing. It answers from a supplied or bundled text, or from a
 * description the robot already gave on this connection, and is `null`
 * until then. On Jazzy and later, once the robot uses the type, a supplied
 * or bundled text whose type hash is not the robot's answers neither. A
 * definition from the robot's description lists no constants: a ROS type
 * description carries none.
 */
export class ZenohClient implements IProtocolClient {
  private readonly logger: ProtocolLogger;
  private readonly reconnect: ReconnectCycle;
  /** `getTopicEndpoints` may answer from the graph (ADR 0025 decision 8). */
  private readonly readTopicEndpoints: boolean;
  private readonly onLatency: ((rttMs: number) => void) | undefined;
  private readonly latencyProbe: LatencyProbe;
  /** The probe waiting for its D_FINAL on the current session, if any. */
  private latencyProbeWait: {
    interestId: number;
    startedAt: number;
    attempt: LatencyProbeAttempt;
  } | null = null;

  private ws: WebSocket | null = null;
  /** The session on the current link; a link's callbacks act only while theirs is current. */
  private session: ZenohSession | null = null;
  private url = '';
  private status: ConnectionStatus = 'disconnected';
  private lastError: Error | null = null;
  private intentionalDisconnect = false;
  private connectResolve: (() => void) | null = null;
  private connectReject: ((err: Error) => void) | null = null;
  private pendingConnect: Promise<void> | null = null;
  private connectionTimeoutTimer: ReturnType<typeof setTimeout> | null = null;

  private readonly statusListeners = new ListenerSet<ConnectionStatus>(
    (err) => this.logger.error('[ZenohClient] Status listener error:', err),
    'latest',
  );
  private readonly logListeners = new ListenerSet<string>(
    (err) => this.logger.error('[ZenohClient] Log listener error:', err),
    'every',
  );
  private readonly topicsListeners = new ListenerSet<TopicInfo[]>(
    (err) => this.logger.error('[ZenohClient] Topics listener error:', err),
    'latest',
  );
  private readonly servicesListeners = new ListenerSet<ServiceInfo[]>(
    (err) => this.logger.error('[ZenohClient] Services listener error:', err),
    'latest',
  );

  /**
   * The robot's graph from the liveliness tokens. Each `connect()` pins the
   * domain it was given, or detects it.
   */
  private readonly graph = new RosGraph({
    warn: (message) => this.logger.warn(`[ZenohClient] ${message}`),
  });
  /** The standing graph interest on the current session, once declared. */
  private graphInterest: number | null = null;
  /** The first full view of the graph arrived on the current session. */
  private graphViewComplete = false;
  /** This client's own node token is declared on the current session. */
  private nodeDeclared = false;
  /** The current session's id, lowercase hex. */
  private sessionZid = '';
  /**
   * The lists as last handed to their listeners, to tell a change. A null
   * topics key: not told this session, so its first full view with a domain
   * in use is told even empty, as Foxglove tells its handshake list. With no
   * domain the lists stay not read yet, and nothing is told.
   */
  private lastTopicsKey: string | null = null;
  private lastServicesKey = '[]';
  /** Topics this client publishes on the current link; they end with it, as on the other clients. */
  private readonly publishers = new Map<string, ZenohPublisher>();
  /** The services this client has called, by name: their SC tokens (stage 5). */
  private readonly serviceClients = new Map<string, ZenohServiceClient>();
  private readonly pendingServiceCalls = new PendingCalls<number, ZenohServiceCall>();
  private nextCallId = 1;
  /** The definition that decoded each record, for the action wrapper rule (ADR 0031 decision 2). */
  private readonly decodedWith = new WeakMap<object, MessageDefinition[]>();
  /**
   * Goals in flight, by goal id (hex), held only so the link's end can
   * reject each `'disconnected'`; filled and emptied through the action-goal
   * port.
   */
  private readonly pendingActionGoals = new Map<
    string,
    { action: string; fail: (e: ActionGoalError) => void }
  >();
  /**
   * What waits for the graph: until the first full view is in and a domain
   * is in use (ADR 0030 decision 13.3), a service call cannot name its key.
   */
  private readonly graphWaiters = new Set<{ ready(): void; closed(): void }>();
  /**
   * Publishes made before the first graph view, in call order: no key can be
   * named yet; they are held, not dropped. Control-priority ones
   * coalesce per topic, as in the outbox (`PublishOptions.priority`). Sent
   * when the view is in, dropped with a warning `PUBLISH_HOLD_MS` after the
   * first, on `unadvertise()` or on `disconnect()`, and silently when the
   * link drops, as a publish made while not connected is.
   */
  private heldPublishes: HeldPublish[] = [];
  private heldPublishTimer: ReturnType<typeof setTimeout> | null = null;
  /** Robot time (ADR 0037): wall time from attachments, sim time from `/clock`, chosen for the whole robot by the graph. */
  private readonly robotClock = new ZenohRobotClock(
    () => this.graph.clockMode(),
    (message) => this.log(message),
  );
  /**
   * Control-priority publishes (ADR 0018): sent at the top of the next tick,
   * a newer one on a topic replacing a waiting one.
   */
  private readonly controlOutbox = new ControlOutbox<{
    pub: ZenohPublisher;
    data: Record<string, unknown>;
  }>({
    keyOf: (e) => e.pub,
    isOpen: () => this.session !== null && this.status === 'connected',
    send: (e) => this.sendPublish(e.pub, e.data, 'log', true),
    onSendError: (e, err) =>
      this.logger.error(
        `[ZenohClient] A pending publish on "${e.pub.topic}" could not be sent: ` +
          (err instanceof Error ? err.message : String(err)),
      ),
  });

  private readonly schemaSources: SchemaSources;
  private readonly getThrottleMode: () => ThrottleMode;
  private readonly presets: Record<ThrottleMode, BucketDef[]>;
  /** Subscribed topics on the current link; they end with it (ADR 0004 decision 4). */
  private readonly subscriptions = new Map<string, ZenohSubscription>();
  /** Labels by ROS type for the current link, so each type's codec is compiled once. */
  private readonly labels = new Map<string, ZenohLabel>();
  /** The definitions a type hash refused that a warning already named, for the current link. */
  private readonly hashWarned = new Set<string>();
  /**
   * The robot's own descriptions of types no supplied or bundled text
   * covers, asked of its nodes (ADR 0030 decision 7, step 3) and kept for
   * the link. An answer lets the subscriptions waiting on it look again.
   */
  private readonly robotDefinitions = new RobotDefinitions(
    // Not through callService: the client's own ask is not the app acting,
    // so it must not let a node that timed out be asked again.
    (service, request) =>
      this.startServiceCall(
        service,
        request,
        ROBOT_DESCRIPTION_TIMEOUT_MS,
        (message) => new RobotAskTimeout(message),
      ).promise,
    () => {
      // Each step runs, and each one's error is logged: a second throw
      // must not hide the first.
      try {
        this.refreshSubscriptions();
      } catch (err) {
        this.logger.error("[ZenohClient] Acting on the robot's description answer failed:", err);
      }
      this.routeWaitingPublishers();
    },
    (err) =>
      this.logger.error("[ZenohClient] Acting on the robot's description answer failed:", err),
  );
  /** The next entity id within this client's node, for its endpoint tokens. */
  private nextEntityId = 1;
  private readonly breakerListeners = new KeyedListenerSets<string, CircuitBreakerState>(
    (err) => this.logger.error('[ZenohClient] Breaker listener error:', err),
    'every',
  );

  constructor(options?: ProtocolClientOptions) {
    validateBackgroundIntervalMs('discoveryRefreshMs', options?.discoveryRefreshMs);
    validateBackgroundIntervalMs('latencyProbeMs', options?.latencyProbeMs);
    // Throws on a reconnect limit it cannot honour (ADR 0035). The logger is
    // read through closures: it is set below.
    this.reconnect = new ReconnectCycle({
      name: 'ZenohClient',
      attempt: () => this.performConnect(),
      stopped: () => this.intentionalDisconnect,
      log: (message) => this.log(message),
      logger: {
        warn: (...args) => this.logger.warn(...args),
        error: (...args) => this.logger.error(...args),
      },
      maxAttempts: options?.reconnect?.maxAttempts,
      maxDelayMs: options?.reconnect?.maxDelayMs,
    });
    this.logger = safeLogger(options?.logger);
    this.readTopicEndpoints = options?.readTopicEndpoints ?? false;
    this.onLatency = options?.onLatency;
    this.latencyProbe = new LatencyProbe({
      intervalMs: options?.latencyProbeMs ?? DEFAULT_LATENCY_PROBE_MS,
      label: 'to the router',
      silenceHint: 'an access-control rule on the router denies it silently',
      send: (attempt) => this.sendLatencyProbe(attempt),
      log: (line) => this.log(line),
    });
    this.schemaSources = new SchemaSources(options?.schemaTexts, (line) => this.logger.warn(line));
    this.getThrottleMode = options?.getThrottleMode ?? (() => 'auto');
    this.presets = buildEffectivePresets(options?.presetOverrides, this.logger);
    setModeGetter(this.getThrottleMode);
  }

  get isConnected(): boolean {
    return this.status === 'connected';
  }

  get reconnectAttempt(): number {
    return this.reconnect.attempts;
  }

  get maxReconnectAttempts(): number {
    return this.reconnect.maxAttempts;
  }

  getLastError(): Error | null {
    return this.lastError;
  }

  getPublishPermission(): PublishPermission {
    // No Zenoh signal for this is known yet (ADR 0022): 'unknown' until the
    // transport establishes one.
    return 'unknown';
  }

  /**
   * Robot time on Zenoh comes from the publish time rmw_zenoh attaches to
   * every live sample on the topics this client subscribes to, whichever
   * machine published it. Subscribe to a topic the robot itself publishes:
   * a laptop or another phone publishing on a subscribed topic adds its own
   * clock. Clocks more than about a second apart leave robot time unknown,
   * so `ROBOT_NOW` refuses; clocks closer than that can put the estimate
   * ahead of the robot by the gap.
   *
   * Under simulated time, robot time comes from `/clock` samples only, so
   * subscribe to `/clock`. The robot is on simulated time when any of its
   * nodes subscribes to `/clock`, as ROS nodes with `use_sim_time` do; then
   * every `ROBOT_NOW`, on any topic, is filled from `/clock`, and `simTime`
   * here is `true`. The client logs one line when it finds the robot on
   * simulated time. This client's own `/clock` subscription does not count,
   * but any other subscriber does. On a robot on wall time this matters
   * while something publishes `/clock`, such as a `ros2 bag play --clock`:
   * another process or app subscribing to it then puts `ROBOT_NOW` on
   * `/clock` too, so it refuses, or stamps the time `/clock` carries, until
   * that subscriber leaves.
   */
  getRobotTimeStatus(): RobotTimeStatus {
    return this.robotClock.status();
  }

  getDomainId(): number | undefined {
    // The graph keeps its domain past the connection's end: the lists a status
    // listener reads then depend on it. The next connect() resets it. A drop
    // ends the connection only when no reconnect cycle follows.
    const inUse =
      this.status === 'connected' || this.status === 'connecting' || this.reconnect.attempts > 0;
    return inUse && !this.intentionalDisconnect ? this.graph.domainId() : undefined;
  }

  // ADR 0034: both lists come from the one liveliness interest the router
  // answers. They turn 'available' once its first full view is in and a
  // domain is in use: with no domain, the client cannot tell which nodes are
  // the robot's, so the lists stay not read yet. The Zenoh protocol has no
  // refusal for an interest (a router access-control deny is silent), so
  // 'unavailable' is never set here.
  private readonly discovery = new DiscoveryStateHolder((err) =>
    this.logger.error('[ZenohClient] Discovery state listener error:', err),
  );

  getDiscoveryState(): DiscoveryState {
    return this.discovery.get();
  }

  onDiscoveryStateChange(cb: (state: DiscoveryState) => void): () => void {
    return this.discovery.onChange(cb);
  }

  getLinkBacklogMs(): number | null {
    // ADR 0028, from each sample's HLC stamp when the router puts one. Every
    // topic shares the link, so the one furthest behind is the link's.
    let worst: number | null = null;
    const now = Date.now();
    for (const sub of this.subscriptions.values()) {
      const ms = sub.delivery.linkBacklogMs(now);
      if (ms !== null && (worst === null || ms > worst)) worst = ms;
    }
    return worst;
  }

  // Not `async`: the caller receives the exact promise held in
  // `pendingConnect`, so a cancellation can pre-handle it (ADR 0003).
  connect(url: string, options?: ConnectOptions): Promise<void> {
    // First: a call made now is ignored, its options unread.
    if (this.status === 'connecting' || this.status === 'connected') {
      return Promise.resolve();
    }
    const domainId = options?.domainId;
    // Safe integers only: the key builders (rmwZenoh/keyExpr.ts) refuse the rest.
    if (domainId !== undefined && !(Number.isSafeInteger(domainId) && domainId >= 0)) {
      return Promise.reject(
        new Error(
          `options.domainId must be a whole number from 0 to Number.MAX_SAFE_INTEGER; got ${String(domainId)}`,
        ),
      );
    }

    const signal = options?.signal;
    if (signal?.aborted) {
      const rejected = Promise.reject(connectAbortReason(signal));
      rejected.catch(() => {}); // pre-handled cancellation (ADR 0003)
      return rejected;
    }

    const target = url.trim();
    // A connect() to the same address while the automatic reconnect waits
    // takes that attempt's place in the cycle; another address starts afresh.
    if (!this.reconnect.waiting || target !== this.url) this.reconnect.end();
    this.url = target;
    this.intentionalDisconnect = false;
    // Only here: an automatic reconnect attempt keeps the previous reason.
    this.lastError = null;
    // Likewise the domain: an automatic reconnect keeps it, a connect()
    // detects it again (ADR 0030 decision 13.4).
    this.graph.reset({ keepDomain: false });
    this.graph.pin(domainId);

    this.log(`Opening WebSocket to ${this.url}...`);
    return this.performConnect(signal);
  }

  async disconnect(): Promise<void> {
    this.intentionalDisconnect = true;
    // No cycle runs after a disconnect(), so reconnectAttempt reads 0.
    this.reconnect.end();

    // ADR 0018 and 0030: the control outbox drains, then a Zenoh CLOSE, then
    // the socket's close with 1000. No fence (ADR 0026, amendment 2026-12-06):
    // as read in the router's source (zenoh 1.10.1, the unicast transport's
    // read loop), it handles a link's messages and its CLOSE in arrival order,
    // so nothing written before the CLOSE is cleared by it. The integration
    // test on a stop published right before disconnect() pins the drain.
    this.controlOutbox.flush('all');
    // A publish held for the graph, a stop the drain just held included,
    // cannot go before the CLOSE: no key can be named for it.
    this.dropHeldPublishes(
      () => true,
      "the client disconnected before the robot's ROS graph was read",
    );
    const session = this.session;
    const ws = this.ws;
    this.session = null;
    this.ws = null;
    session?.close();
    if (ws) {
      detachSocket(ws);
      if (ws.readyState === WebSocket.OPEN) ws.close(1000);
      else abandonSocket(ws);
    }
    this.cleanup();
    // Announce last, once the old link is gone: a listener that connect()s
    // on 'disconnected' starts an attempt nothing here tears down again.
    if (this.connectReject) {
      this.abortPendingConnect(
        connectAbortReason(undefined, 'Connection attempt cancelled by disconnect()'),
      );
      return;
    }
    this.setStatus('disconnected');
  }

  /**
   * Settle the in-flight connect attempt as cancelled: no error, status
   * 'disconnected', no reconnect. No-op when no attempt is pending.
   */
  private abortPendingConnect(reason: unknown): void {
    const reject = this.connectReject;
    if (!reject) return;
    this.connectResolve = null;
    this.connectReject = null;
    this.pendingConnect?.catch(() => {}); // pre-handled cancellation (ADR 0003)
    this.pendingConnect = null;
    this.cleanup();
    this.reconnect.end();
    this.setStatus('disconnected');
    reject(reason as Error);
  }

  /**
   * One connect attempt, settled through `connectResolve` and `connectReject`.
   * All that a cancellation needs is in place before 'connecting' goes out: a
   * listener may disconnect() or abort the signal right there, and then no
   * socket is opened.
   */
  private performConnect(signal?: AbortSignal): Promise<void> {
    this.cleanup();

    let reject!: (err: Error) => void;
    let attempt = new Promise<void>((res, rej) => {
      this.connectResolve = res;
      this.connectReject = reject = rej;
    });
    if (signal) {
      const onAbort = (): void => {
        // Not a later attempt, begun by a listener that cancelled this one.
        if (this.connectReject !== reject) return;
        this.abortPendingConnect(connectAbortReason(signal));
      };
      signal.addEventListener('abort', onAbort);
      // The signal governs the attempt, never the connection.
      attempt = attempt.finally(() => {
        signal.removeEventListener('abort', onAbort);
      });
    }
    this.pendingConnect = attempt;

    this.setStatus('connecting');
    if (this.connectReject === reject) this.openSocket();
    return attempt;
  }

  private openSocket(): void {
    try {
      const ws = new WebSocket(this.url);
      ws.binaryType = 'arraybuffer';
      this.ws = ws;

      // onerror and onclose log first, then act only if `ws` is still the
      // current socket: a log listener may have called disconnect().
      ws.onopen = () => {
        this.log('WebSocket open, opening the Zenoh session...');
        const session = this.openSession(ws);
        this.session = session;
        try {
          session.start();
        } catch (err) {
          // A throw must not escape the socket handler (see onmessage).
          this.handleConnectionError(err instanceof Error ? err : new Error(String(err)));
        }
      };

      ws.onmessage = (event: MessageEvent) => {
        const session = this.session;
        if (!session || !(event.data instanceof ArrayBuffer)) return;
        // Control publishes that waited while the thread was busy go out
        // before this batch is parsed (ADR 0018), as on Foxglove.
        if (this.controlOutbox.size > 0) this.controlOutbox.flush();
        if (this.session !== session) return;
        try {
          session.receive(new Uint8Array(event.data));
        } catch (err) {
          // Never let a malformed batch escape the socket handler: on Node it
          // kills the process, on React Native release builds it is fatal.
          this.logger.error('[ZenohClient] Error handling inbound batch:', err);
        }
      };

      ws.onerror = (event: Event) => {
        const detail = socketErrorText(
          event,
          'Handshake failed or connection rejected by the router',
        );
        this.log(`WebSocket error: ${detail}`);
        if (this.ws !== ws) return;
        this.handleConnectionError(new Error(`WebSocket error: ${detail}`));
      };

      ws.onclose = (event: CloseEvent) => {
        this.log(`WebSocket closed: code=${event.code}, reason=${event.reason || 'none'}`);
        if (this.ws !== ws) return;
        this.handleClose(event.code);
      };

      // Covers the whole attempt, socket open to session open.
      this.connectionTimeoutTimer = setTimeout(() => {
        this.handleConnectionError(
          new Error(
            `Connection timeout after ${CONNECTION_TIMEOUT_MS}ms: ` +
              'the Zenoh session did not open. Check the address and that the ' +
              "router's ws listener is on.",
          ),
        );
      }, CONNECTION_TIMEOUT_MS);
    } catch (err) {
      this.handleConnectionError(err instanceof Error ? err : new Error(String(err)));
    }
  }

  /** A session over `ws`. Its callbacks act only while it is the current one. */
  private openSession(ws: WebSocket): ZenohSession {
    const zid = randomBytes(16);
    this.sessionZid = hex(zid);
    this.graph.ownSession(this.sessionZid);
    const session: ZenohSession = new ZenohSession(
      {
        onOpen: (info) => {
          if (this.session !== session) return;
          this.clearConnectionTimeout();
          this.reconnect.end();
          // Settle the attempt before announcing it: a status or log
          // listener that disconnects on 'connected' must find it done.
          const resolve = this.connectResolve;
          this.connectResolve = null;
          this.connectReject = null;
          this.pendingConnect = null;
          resolve?.();
          this.setStatus('connected');
          if (this.session !== session) return;
          this.log(`Zenoh session open (router lease ${info.routerLeaseMs}ms).`);
          if (this.session !== session) return;
          this.graphInterest = session.interest(GRAPH_KEY, 'current-future');
          this.latencyProbe.start();
        },
        onClosed: (cause) => {
          if (this.session !== session) return;
          this.log(`Zenoh session ended: ${cause.kind}.`);
          if (this.session !== session) return;
          if (this.connectReject) this.handleConnectionError(sessionEndError(cause));
          else this.handleDrop();
        },
        admitPush: (key) => this.subscriptionFor(key) !== null,
        onPush: (key, sample) => this.deliverSample(session, key, sample, null),
        onToken: (ev) => {
          if (this.session !== session || this.graphInterest === null) return;
          // A token of the current phase carries the interest's id; one that
          // comes later carries none. The graph interest is the only one.
          if (ev.interestId !== null && ev.interestId !== this.graphInterest) return;
          if (ev.kind === 'declare') this.graph.declare(ev.key);
          else this.graph.undeclare(ev.key);
          this.graphChanged(session);
        },
        onDeclareFinal: (interestId) => {
          if (this.session !== session) return;
          if (interestId === this.latencyProbeWait?.interestId) {
            this.finishLatencyProbe();
            return;
          }
          if (interestId !== this.graphInterest) return;
          this.graphViewComplete = true;
          this.graph.snapshotDone();
          this.graphChanged(session);
        },
      },
      {
        send: (batch) => {
          if (ws.readyState !== WebSocket.OPEN) return;
          // A view into a larger buffer goes out as its own copy: some
          // runtimes send the whole underlying buffer of a view.
          ws.send(
            batch.byteOffset === 0 && batch.byteLength === batch.buffer.byteLength
              ? batch
              : batch.slice(),
          );
        },
        zid,
      },
    );
    return session;
  }

  /**
   * After the graph took a token or its first full view: declare this
   * client's node once a domain is in use, set the lists' state, and tell
   * the list listeners what changed. Each step may run a listener that
   * disconnects, so each checks the session is still current.
   */
  private graphChanged(session: ZenohSession): void {
    const domain = this.graph.domainId();
    if (!this.graphViewComplete) return;
    if (domain === undefined) {
      // Held publishes go as one made now would: refused, saying no domain
      // is in use, not held on to the deadline's wrong reason.
      this.sendHeldPublishes();
      return;
    }
    if (!this.nodeDeclared) {
      this.nodeDeclared = true;
      // The client appears in `ros2 node list`, as any ROS process does.
      session.declareToken(nodeToken(this.ownNode(domain)));
    }
    // Before the listeners: a listener that reads a subscription's state
    // after a publisher appeared finds it active.
    this.refreshSubscriptions();
    this.rerouteStalePublishers(session);
    // Calls made before the graph was read go out now; each settles its
    // promise later, so no listener runs here.
    const waiting = [...this.graphWaiters];
    this.graphWaiters.clear();
    for (const w of waiting) w.ready();
    // Publishes held for the first view, likewise.
    this.sendHeldPublishes();
    // Its log line reaches onLog listeners, and one may disconnect.
    this.robotClock.graphChanged();
    if (this.session !== session) return;
    this.discovery.set({ topics: { state: 'available' }, services: { state: 'available' } });
    if (this.session !== session) return;
    this.announceLists();
  }

  /**
   * A topic advertised before the graph was read declares its token now;
   * one whose type hash the robot no longer carries is set up again.
   */
  private rerouteStalePublishers(session: ZenohSession): void {
    for (const pub of this.publishers.values()) {
      if (pub.route !== null && this.hashStillValid(pub.route.key)) continue;
      if (pub.route !== null) session.undeclare(pub.route.tokenId);
      pub.route = null;
      this.routeFor(pub, session, 'quiet');
    }
  }

  /**
   * After the robot answered for a type: each publisher still waiting for a
   * route looks again, so an `ensureAdvertised` topic declares its token
   * before the app's next publish.
   */
  private routeWaitingPublishers(): void {
    const session = this.session;
    if (!session) return;
    for (const pub of this.publishers.values()) {
      if (pub.route === null) this.routeFor(pub, session, 'quiet');
    }
  }

  /**
   * Whether a publisher's data key still names a type hash the robot can
   * read: with no robot endpoint of the type, the computed hash stands; once
   * one appears, its hash must be among those the topic may publish under
   * (`publishHashes`), as in `publishDefinition`.
   */
  private hashStillValid(key: string): boolean {
    const data = parseDataKey(key);
    if (!data || data.hashForm !== 'rihs01') return true;
    const robot = this.graph.publishHashes(data.ddsType, data.name);
    return robot.size === 0 || robot.has(data.hashSegment);
  }

  /** This client's node on `domain`: one per session, named for it. */
  private ownNode(domain: number): NodeInfo {
    return {
      domainId: domain,
      zid: this.sessionZid,
      nodeId: '0',
      enclave: '/',
      namespace: '/',
      name: clientNodeName(this.sessionZid),
    };
  }

  /** Bring every subscription in line with the graph and with what is known of its type. */
  private refreshSubscriptions(): void {
    const session = this.session;
    const domain = this.graph.domainId();
    if (!session || domain === undefined || !this.graphViewComplete) return;
    for (const sub of this.subscriptions.values()) this.refreshSubscription(sub, session, domain);
  }

  /**
   * Bring one subscription in line with the graph: active once its
   * publishers agree on one type or some have the type the app named (the
   * others are then left out), pending with one warning while they
   * disagree, pending while there are none, and pending while the robot is
   * asked for the type's description. The first time it turns active
   * its Zenoh subscriber and MS token are declared; a later change of type,
   * type hash or QoS redeclares the token. ADR 0033 decision 3: when every
   * publisher is transient local, the token says so and their history is
   * asked for.
   */
  private refreshSubscription(sub: ZenohSubscription, session: ZenohSession, domain: number): void {
    const publishers = this.publishersFor(sub);
    if (!this.settleType(sub, publishers)) {
      sub.label = null;
      return;
    }
    const publisher = publishers[0]!;
    // Nothing is declared before the definition is known: a sample, or a
    // latched one the history query brings, would arrive with none.
    if (!this.settleLabel(sub, publishers)) return;
    if (sub.subscriberIds.length === 0 && !sub.delivery.paused) {
      sub.subscriberIds = [
        session.declareSubscriber(topicSubscriptionKeyExpr(domain, sub.topic)),
        session.declareSubscriber(topicBufferCpuKeyExpr(domain, sub.topic)),
      ];
    }
    const transientLocal = publishers.every((p) => p.qos.durability === 'transient-local');
    sub.anyLatched = publishers.some((p) => p.qos.durability === 'transient-local');
    const qos: EndpointQos = transientLocal
      ? { ...DEFAULT_QOS, durability: 'transient-local', depth: sumDepths(publishers) }
      : DEFAULT_QOS;
    // rmw_zenoh on Lyrical and Rolling: a publisher whose token has a
    // backends chunk sends a subscriber with none only on its own
    // `_buf/<gid>` channel, so the client declares itself a CPU-buffer
    // subscriber and reads the shared `_buf_cpu` channel.
    const cpuBuffers = publishers.some((p) => p.backends !== null);
    this.declareSubscriberToken(sub, session, domain, publisher, qos, cpuBuffers);
    // Not while the breaker holds the subscriber undeclared: nothing would read the replies.
    if (transientLocal && sub.subscriberIds.length > 0) {
      this.askHistory(sub, session, domain, publishers);
    }
  }

  /**
   * The publishers `sub` listens to: those of one type when a callback named
   * it or it is already in use, else all of the topic's. A type in use that
   * no callback named gives way only to the one the opening subscribe named,
   * and a named one to none, so a later subscribe never changes what an
   * earlier callback receives. A name no publisher has
   * had is a hint that may be wrong, and settles nothing.
   */
  private publishersFor(sub: ZenohSubscription): GraphEndpoint[] {
    const all = this.graph.publishers(sub.topic);
    const published = (type: string | null) => all.some((p) => p.rosType === type);
    sub.heldType = this.namedTypeToHold(sub, published);
    const type = sub.heldType ?? (published(sub.runningType) ? sub.runningType : null);
    return type === null ? all : all.filter((p) => p.rosType === type);
  }

  /** The named type `sub` holds from now on, or `null` while none is to be held. */
  private namedTypeToHold(
    sub: ZenohSubscription,
    published: (type: string | null) => boolean,
  ): string | null {
    const named = [...sub.namedTypes.values()];
    if (sub.heldType !== null && named.includes(sub.heldType)) return sub.heldType;
    const openerType = (sub.opener && sub.namedTypes.get(sub.opener)) ?? null;
    if (published(openerType)) return openerType;
    if (published(sub.runningType)) return named.find((type) => type === sub.runningType) ?? null;
    return named.find(published) ?? null;
  }

  /**
   * Whether `publishers`, those `sub` listens to, have one type, which is then
   * the one in use. Warns once when they do not, or when it is not the type a
   * callback named. A Humble publisher's layout of a type can differ from a
   * later one's, so the two forms of one type count as two types (ADR 0030
   * decision 5: mixed naming forms are not guessed at).
   */
  private settleType(sub: ZenohSubscription, publishers: readonly GraphEndpoint[]): boolean {
    const types = [...new Set(publishers.map(typeAsPublished))].sort();
    if (types.length === 1) {
      sub.runningType = publishers[0]!.rosType;
      this.noteTypeInUse(sub, sub.runningType);
      return true;
    }
    if (types.length === 0) {
      // The held type's publisher is away: a callback that names another is told.
      if (sub.heldType !== null) this.noteTypeInUse(sub, sub.heldType);
      return false;
    }
    const key = types.join(', ');
    if (sub.warnedTypes !== key) {
      sub.warnedTypes = key;
      this.logger.warn(
        `[ZenohClient] ${sub.topic} has publishers of different types or type ` +
          `definitions (${key}); ` +
          'the subscription waits until they agree. Where the types differ, name the one ' +
          'you want in the schemaName option of subscribe().',
      );
    }
    return false;
  }

  /**
   * One warning when `sub` uses `rosType` while a callback named another
   * type, or while the topic has another that no callback chose against.
   */
  private noteTypeInUse(sub: ZenohSubscription, rosType: string): void {
    const published =
      sub.heldType === null ? this.graph.publishers(sub.topic).map((p) => p.rosType) : [];
    const leftOut = [...new Set([...sub.namedTypes.values(), ...published])]
      .filter((type) => type !== rosType)
      .sort()
      .join(', ');
    const key = leftOut === '' ? null : `${rosType}, not ${leftOut}`;
    if (key !== null && sub.warnedTypes !== key) {
      this.logger.warn(
        `[ZenohClient] ${sub.topic} is subscribed as ${key}: every callback of a topic ` +
          'receives one type at a time (SubscribeOptions.schemaName says which).',
      );
    }
    sub.warnedTypes = key;
  }

  /**
   * Declare the MS token for `publisher`'s type with `qos`, a CPU-buffer one
   * with `cpuBuffers`, replacing one that differs.
   */
  private declareSubscriberToken(
    sub: ZenohSubscription,
    session: ZenohSession,
    domain: number,
    publisher: GraphEndpoint,
    qos: EndpointQos,
    cpuBuffers: boolean,
  ): void {
    const declared = `${publisher.ddsType}/${publisher.hashSegment}/${JSON.stringify(qos)}/${cpuBuffers}`;
    if (sub.token?.declared === declared) return;
    if (sub.token) session.undeclare(sub.token.id);
    const id = session.declareToken(
      endpointToken({
        node: this.ownNode(domain),
        entityId: String(this.nextEntityId++),
        kind: 'subscriber',
        name: sub.topic,
        ddsType: publisher.ddsType,
        hashSegment: publisher.hashSegment,
        qos,
        cpuBuffers,
      }),
    );
    sub.token = { id, declared };
  }

  /**
   * Ask the transient local publishers not yet asked for their history
   * (ADR 0033 decision 3, the query `AdvancedSubscriber` sends; research note
   * 2026-10-27, 3c). The first time, one query per data key (type hash) on
   * `<data key>/@adv/**` with `_max` the sum of their depths; a publisher
   * that appears later, a query on its own session's cache. `_anyke` because
   * a cache replies on the sample's own key, which the query's key does not
   * cover; no consolidation, because those replies share that one key.
   * Replies reach only this subscription, and repeats of samples already
   * delivered are dropped by their stamp (`deliverSample`).
   */
  private askHistory(
    sub: ZenohSubscription,
    session: ZenohSession,
    domain: number,
    publishers: GraphEndpoint[],
  ): void {
    const fresh = publishers.filter((p) => !sub.historyAsked.has(p.token));
    if (fresh.length === 0) return;
    const first = sub.historyAsked.size === 0;
    for (const p of fresh) sub.historyAsked.add(p.token);
    const base = (p: GraphEndpoint) =>
      `${dataKey(domain, sub.topic, p.ddsType, p.hashSegment)}/@adv`;
    const asks = new Map<string, number>();
    for (const p of fresh) {
      const key = first ? `${base(p)}/**` : `${base(p)}/pub/${p.node.zid}/**`;
      asks.set(key, (asks.get(key) ?? 0) + p.qos.depth);
    }
    for (const [key, max] of asks) {
      session.query(
        key,
        { target: 'all', consolidation: 'none', parameters: `_max=${max};_anyke` },
        {
          onReply: (replyKey, sample) => this.deliverSample(session, replyKey, sample, sub),
          onError: (payload) =>
            this.logger.warn(
              `[ZenohClient] ${sub.topic}: a history query failed ` +
                `(${new TextDecoder().decode(payload)}); a latched message may be missing.`,
            ),
          onFinal: () => {},
          onSessionEnd: () => {},
        },
      );
    }
  }

  /**
   * Give `sub` the label for the type and type hash its publishers agree
   * on. `false` while the robot is asked for the type's description: `sub`
   * has no label until the answer.
   */
  private settleLabel(sub: ZenohSubscription, publishers: readonly GraphEndpoint[]): boolean {
    const { rosType, hashSegment } = publishers[0]!;
    // A label the robot could not describe is looked at again: a publisher
    // node that joined since may describe the type (the lookup asks only
    // nodes it has not asked).
    const same = sub.label?.schemaName === rosType && sub.label.hashSegment === hashSegment;
    // Back from another type or from waiting: a latched message published
    // meanwhile is asked for; the seen stamps drop what was delivered before.
    if (!same) sub.historyAsked.clear();
    if (same && sub.label!.robotSaid === null) return true;
    const next = this.labelFor(rosType, hashSegment, publishers);
    // A raw subscription stays raw while the robot is asked again.
    if (same && next === null) return true;
    sub.label = next;
    return sub.label !== null;
  }

  /**
   * The label and codec for `rosType` under `hashSegment`, in ADR 0030
   * decision 7's order: a supplied schema text, the bundle, then the robot's
   * own description, asked of the publishers' nodes. Humble's keys carry no
   * hash, and its publishers send Humble's layout of the standard types;
   * Humble nodes have no description service, so after the bundle comes raw
   * delivery. On Jazzy and later a supplied or bundled definition is used
   * only if its type hash is the key's; one that is not warns, once per
   * connection and type hash (`hashMatches`), and gives way to the next. The robot's description is checked against the
   * hash too (`rmwZenoh/typeDescription.ts`).
   *
   * `null` while the robot is asked: the answer refreshes the subscriptions.
   */
  private labelFor(
    rosType: string,
    hashSegment: string,
    publishers: readonly GraphEndpoint[],
  ): ZenohLabel | null {
    const cacheKey = `${rosType} ${hashSegment}`;
    const cached = this.labels.get(cacheKey);
    if (cached) return cached;
    const form = hashForm(hashSegment);
    const local = this.schemaSources.local(
      rosType,
      form === 'unsupported' ? 'humble' : 'current',
      form === 'rihs01' ? (found) => this.hashMatches(found, hashSegment) : undefined,
    );
    let defs = local?.defs;
    let robotSaid: string | null = null;
    if (!defs && form === 'rihs01') {
      const nodes = [
        ...new Set(publishers.map((p) => qualifiedNodeName(p.node.namespace, p.node.name))),
      ];
      const answer = this.robotDefinitions.settled(rosType, hashSegment, nodes);
      if (answer === undefined) {
        void this.robotDefinitions.lookup(rosType, hashSegment, nodes);
        return null;
      }
      if ('sources' in answer) defs = answer.sources.local(rosType)?.defs;
      else robotSaid = answer.unreadable;
    }
    const label: ZenohLabel = {
      schemaName: rosType,
      encoding: 'cdr',
      codec: defs ? codecFor(defs) : null,
      defs,
      hashSegment,
      robotSaid,
    };
    // A failed robot lookup covers only the nodes it asked: another topic of
    // this type, behind other nodes, looks again.
    if (robotSaid === null) this.labels.set(cacheKey, label);
    return label;
  }

  /**
   * Whether `found`'s type hash is `hashSegment`, warning when not, once per
   * connection, definition and hash: a type is looked up again once the
   * robot answers for it. Only messages and an action's message parts carry
   * one; anything else found here is not checked.
   */
  private hashMatches(found: LocalDefinitions, hashSegment: string): boolean {
    const hash = found.typeHash?.();
    if (hash === undefined || hash === hashSegment) return true;
    const warning = `${found.source} ${found.name} ${hashSegment}`;
    if (this.hashWarned.has(warning)) return false;
    this.hashWarned.add(warning);
    const what =
      found.source === 'supplied' ? 'the supplied schema text' : "the library's bundled definition";
    this.logger.warn(
      hash === null
        ? `[ZenohClient] Could not compute the type hash of ${what} of ${found.name} to ` +
            `check it against the robot's (${hashSegment}). Not using it.`
        : `[ZenohClient] ${what[0]!.toUpperCase()}${what.slice(1)} of ${found.name} does not ` +
            `match the robot's: its type hash is ${hash}, the robot's is ${hashSegment}. ` +
            'Not using it.',
    );
    return false;
  }

  /**
   * Hand one sample to its subscription: a live PUT, or a reply to a history
   * query `asker` sent, which reaches no other subscription. A history sample
   * keeps its stamp for `receiveTime` but stays out of the link reading: a
   * latched message may be hours old. While history is asked for, a stamped
   * sample already delivered is dropped: a cache's reply repeats it.
   */
  private deliverSample(
    session: ZenohSession,
    key: string,
    sample: Sample,
    asker: ZenohSubscription | null,
  ): void {
    if (this.session !== session || sample.kind !== 'put') return;
    const sub = this.subscriptionFor(key);
    if (!sub?.label || (asker && sub !== asker)) return;
    if (seenBefore(sub, sample)) return;
    if (!asker) this.observeRobotTime(sub, sample);
    const now = Date.now();
    // The sample's stamp, when the router put one, is the robot side's
    // clock, as the bridge's stamp is on Foxglove; else this device's.
    const stamp = sample.timestamp
      ? ntp64ToNs(sample.timestamp.time)
      : { sec: Math.floor(now / 1000), nsec: (now % 1000) * 1_000_000, ns: null };
    sub.delivery.receive(
      sample.payload,
      sub.label,
      sample.payload.byteLength,
      stamp.sec,
      stamp.nsec,
      now,
      asker ? null : stamp.ns,
    );
  }

  /**
   * Feed robot time from a live sample's rmw attachment (ADR 0037 decision
   * 4): the publisher's clock when it published, which no router rewrites,
   * unlike the sample's own timestamp. History replies stay out: a latched
   * sample may be hours old, and would read as the robot's clock stepping
   * back. A paused subscription's samples are dropped before they are read
   * (`admitPush`), so they feed nothing. A sample on `/clock` of its own
   * type also feeds sim time; another type on that name would be misread,
   * and another Clock topic (a bag's, another robot's) is another time base.
   */
  private observeRobotTime(sub: ZenohSubscription, sample: Sample): void {
    const attachment = sample.attachment && readAttachment(sample.attachment);
    if (attachment) this.robotClock.observeSourceTime(Number(attachment.sourceTimeNs));
    if (isSimClock(sub)) this.robotClock.observeClockSample(sample.payload);
  }

  /**
   * The subscription a data key's PUT is for, if it should be read: on the
   * domain in use, of the type the subscription is active on, not paused.
   * No side effects: the session asks it again for a fragmented message.
   */
  private subscriptionFor(key: string): ZenohSubscription | null {
    const data = parseDataKey(key);
    if (!data || data.domainId !== this.graph.domainId()) return null;
    const sub = this.subscriptions.get(data.name);
    if (!sub?.label || sub.label.schemaName !== data.rosType || sub.delivery.paused) return null;
    // A sample under another type hash, or in the other naming form, may
    // carry another layout: the label's codec would misread it.
    return data.hashSegment === sub.label.hashSegment ? sub : null;
  }

  /** Tell each list's listeners its current contents, if they changed since last told. */
  private announceLists(): void {
    // Keyed on the robot's list alone: the listeners report its changes, and
    // the app's own topics ride along (TopicInfo.source).
    const topics = this.topicList();
    const topicsKey = JSON.stringify(this.graph.topics());
    const services = this.graph.services();
    const servicesKey = JSON.stringify(services);
    const session = this.session;
    // Only a full view is told to the topics listeners: never the list
    // emptied on disconnect (onTopicsChange contract).
    if (this.graphViewComplete && topicsKey !== this.lastTopicsKey) {
      this.lastTopicsKey = topicsKey;
      this.topicsListeners.emit(topics);
      if (this.session !== session) return;
    }
    if (servicesKey !== this.lastServicesKey) {
      this.lastServicesKey = servicesKey;
      this.servicesListeners.emit(services);
    }
  }

  /** A failed attempt: reject the caller, record why, and retry only within a cycle. */
  private handleConnectionError(error: Error): void {
    this.clearConnectionTimeout();
    const wasConnected = this.status === 'connected';
    const reconnecting = this.reconnect.attempts > 0;
    // A socket error on a live link is a drop, not a failed attempt.
    if (!wasConnected) this.lastError = error;

    const reject = this.connectReject;
    this.connectResolve = null;
    this.connectReject = null;
    this.pendingConnect = null;
    reject?.(error);

    // Clean up and arm the reconnect before announcing, so a status
    // listener's connect() finds the timer to cancel.
    this.cleanup();
    const announce = (outcome: 'armed' | 'skipped' | 'gave-up'): void => {
      this.setStatus(wasConnected || outcome === 'gave-up' ? 'disconnected' : 'error');
    };
    if (wasConnected || reconnecting) this.reconnect.scheduleNext(announce);
    else announce('skipped');
  }

  /** The socket closed: a failed attempt before the session opened, a drop after. */
  private handleClose(code: number): void {
    if (this.connectReject) {
      this.handleConnectionError(new Error('Connection closed before the Zenoh session opened'));
      return;
    }
    // ADR 0030 decision 12. A router that receives a WebSocket Ping closes
    // with 1005 and no Zenoh CLOSE first (research 2026-10-21, "Ping close
    // signature"). A router CLOSE ends the session before the socket closes,
    // and the socket is detached then, so it never reaches this line. Late
    // keepalives give the router its own cause, so they rule the hint out.
    const link = this.session?.linkState();
    if (code === 1005 && link && Date.now() - link.lastTxMs < CLIENT_LEASE_MS) {
      this.lastError = new Error(
        'The router closed the WebSocket with code 1005 and no Zenoh CLOSE, while this ' +
          "client's keepalives were on time. A likely cause is a WebSocket Ping, which " +
          'ends a Zenoh ws session: on Android, check for a pingInterval set on the ' +
          "OkHttp client React Native's WebSocket shares, or a WebSocket.ping() call.",
      );
    }
    this.handleDrop();
  }

  /** A live link ended without disconnect(): report it and start the cycle. */
  private handleDrop(): void {
    const wasConnected = this.status === 'connected';
    this.cleanup();
    const announce = (): void => this.setStatus('disconnected');
    if (wasConnected) this.reconnect.scheduleNext(announce);
    else announce();
  }

  /** Drop everything that dies with a link: the session, the socket, the timers. */
  private cleanup(): void {
    this.clearConnectionTimeout();
    this.reconnect.cancel();
    const session = this.session;
    this.session = null;
    // Not current any more, so its own end report is ignored; its socket is
    // closed or about to be, so its CLOSE goes nowhere.
    session?.close();
    if (this.ws) {
      abandonSocket(this.ws);
      this.ws = null;
    }
    // A probe cut short by the link's end says nothing about the router, so
    // it neither reports nor counts as a miss.
    this.latencyProbe.stop();
    this.graphInterest = null;
    this.graphViewComplete = false;
    this.nodeDeclared = false;
    // Subscriptions end with the link, pending ones included: the consumer
    // resubscribes from onStatusChange (ADR 0004 decision 4). Their
    // declarations died with the session.
    for (const sub of this.subscriptions.values()) sub.delivery.dispose();
    this.subscriptions.clear();
    this.labels.clear();
    this.hashWarned.clear();
    // A restarted robot may run other builds of its types.
    this.robotDefinitions.clear();
    // Publishers end with the link too, as on Foxglove and rosbridge; their
    // tokens died with the session. Publishes held for the graph go with
    // them, as a publish made while not connected is dropped.
    this.publishers.clear();
    this.takeHeldPublishes(() => true);
    // Service calls end with the link, as on the other clients; their SC
    // tokens died with the session.
    this.serviceClients.clear();
    const waiting = [...this.graphWaiters];
    this.graphWaiters.clear();
    for (const w of waiting) w.closed();
    // A goal's outcome is unobservable once the link ends, while the robot
    // may keep executing it. Copy first: fail() empties the map.
    for (const pending of [...this.pendingActionGoals.values()]) {
      pending.fail(
        new ActionGoalError(
          'disconnected',
          pending.action,
          'Connection closed before the goal reached a terminal state.',
        ),
      );
    }
    this.pendingServiceCalls.rejectAll('Connection closed');
    this.nextEntityId = 1;
    // Unknown at once on a drop: a restarted robot may be about to step its
    // clock (ADR 0037, staleness amendment item 2).
    this.robotClock.reset();
    // The graph's tokens go in setStatus, with the lists' state, once the
    // status has left 'connected': a listener that connect()s here would be
    // told the dying link is up, and a status listener reads lists and state
    // that agree.
  }

  // ── Latency probe ───────────────────────────────────────────────────────

  /**
   * Measure the round trip on an otherwise idle session (ADR 0015 decision
   * 5): every `latencyProbeMs`, a `current` interest on this session's own
   * liveliness tokens, timed to the router's D_FINAL for it. The router
   * answers from its own token table, so no robot process does any work and
   * the number measures the link (ADR 0016); the answer is at most this
   * client's node token.
   *
   * When to probe, how long to wait and when to give up are
   * {@link LatencyProbe}'s rules, shared with rosbridge. The router has no
   * way to refuse this, so only silence stops it: three probes in a row with
   * no D_FINAL within 5 s (an access-control rule that denies silently will
   * not answer the next one either), while one slow answer does not.
   */
  private sendLatencyProbe(attempt: LatencyProbeAttempt): (() => void) | null {
    const session = this.session;
    if (!session) return null;
    const interestId = session.interest(latencyProbeKey(this.sessionZid), 'current');
    const wait = { interestId, startedAt: roundTripStart(), attempt };
    this.latencyProbeWait = wait;
    return () => {
      if (this.latencyProbeWait === wait) this.latencyProbeWait = null;
    };
  }

  /** The waiting probe's D_FINAL arrived: report the round trip. */
  private finishLatencyProbe(): void {
    const wait = this.latencyProbeWait;
    if (!wait) return;
    this.latencyProbeWait = null;
    this.reportLatency(wait.startedAt);
    wait.attempt.answered();
  }

  private clearConnectionTimeout(): void {
    if (this.connectionTimeoutTimer) {
      clearTimeout(this.connectionTimeoutTimer);
      this.connectionTimeoutTimer = null;
    }
  }

  private setStatus(status: ConnectionStatus): void {
    if (this.status === status) return;
    this.status = status;
    this.statusListeners.emit(status);
    // A status listener may have moved the status on; that round told this.
    if (this.status !== status || status === 'connected') return;
    // The graph dies with the session (a graph holds tokens only while
    // 'connected'); the domain in use does not. Not read yet before the list
    // listeners hear the emptied lists: an empty list next to 'available'
    // would read as a robot with nothing on it.
    this.graph.reset({ keepDomain: true });
    this.discovery.reset();
    if (this.status !== status) return;
    // The topics listeners are not told the emptied list (announceLists
    // waits for a full view). Their last list is forgotten, so the next
    // session's first view with a domain in use reaches them, even empty.
    this.lastTopicsKey = null;
    this.announceLists();
  }

  private log(message: string): void {
    const timestamp = new Date().toISOString().substring(11, 23);
    const formatted = `[${timestamp}] ${message}`;
    this.logger.log(`[ZenohClient] ${formatted}`);
    this.logListeners.emit(formatted);
  }

  async getAvailableTopics(): Promise<TopicInfo[]> {
    return this.topicList();
  }

  /**
   * The robot's topics and this client's own (ADR 0029). The graph leaves
   * this client's tokens out, so its own topics come from its publishers,
   * marked `'app'`, as is a robot topic it also publishes on.
   */
  private topicList(): TopicInfo[] {
    const topics = this.graph.topics();
    const listed = new Set(topics.map((t) => `${t.topic}\0${t.schemaName}`));
    // Only publishers declared on the robot: one that could not be set up
    // publishes nothing.
    const declared = new Set<string>();
    for (const pub of this.publishers.values()) {
      if (pub.route === null) continue;
      declared.add(pub.topic);
      const rosType = threePartMessageType(pub.schemaName) ?? pub.schemaName;
      if (listed.has(`${pub.topic}\0${rosType}`)) continue;
      topics.push({ topic: pub.topic, schemaName: rosType, encoding: 'cdr' });
    }
    topics.sort((a, b) =>
      a.topic < b.topic ? -1 : a.topic > b.topic ? 1 : a.schemaName < b.schemaName ? -1 : 1,
    );
    return withSource(topics, declared);
  }

  /**
   * ADR 0025 decision 8, answered from the standing graph interest rather
   * than a read per call: the interest already holds every `MP` and `MS`
   * token the router knows, so a second read would ask the router for the
   * same tokens. No lookup runs, so there is nothing to queue. This client's
   * own entities are never in the graph. Not known with `readTopicEndpoints`
   * off, before the first full view, and while no domain is in use.
   */
  async getTopicEndpoints(topics?: readonly string[]): Promise<TopicEndpoints[]> {
    if (this.status !== 'connected') throw new Error('Not connected');
    const named = topics ? distinctTopics(topics) : null;
    const answer = this.readTopicEndpoints ? this.graph.endpoints(named) : null;
    // One entry per topic name: the topic list has one per name and type.
    return answer ?? notKnown(named ?? distinctTopics(this.graph.topics().map((t) => t.topic)));
  }

  subscribe(
    topic: string,
    onMessage: (msg: RosMessage) => void,
    options?: SubscribeOptions,
  ): () => void {
    return this.openSubscription(topic, onMessage, options, true);
  }

  /**
   * `subscribe`, for the app (`appActing`) or for the client's own work. A
   * new subscription the app opens, or a type it newly names on one, lets a
   * node that timed out be asked again; one an action goal opens does not, since the goal already did
   * when it was sent, and a forget then would undo the description the
   * goal was shaped from.
   */
  private openSubscription(
    topic: string,
    onMessage: (msg: RosMessage) => void,
    options: SubscribeOptions | undefined,
    appActing: boolean,
  ): () => void {
    const session = this.session;
    if (!session || this.status !== 'connected') {
      this.logger.warn(`[ZenohClient] subscribe("${topic}") ignored: client is not connected.`);
      return () => {};
    }
    const named = typeNamedIn(options);
    let sub = this.subscriptions.get(topic);
    const isNew = sub === undefined;
    if (!sub) {
      sub = this.newSubscription(topic, session, onMessage);
      this.subscriptions.set(topic, sub);
    }
    // A callback already here gets the new options, its name included.
    const renamed = (sub.namedTypes.get(onMessage) ?? null) !== named;
    if (named === null) sub.namedTypes.delete(onMessage);
    else sub.namedTypes.set(onMessage, named);
    if (isNew || renamed) {
      if (appActing) this.robotDefinitions.forgetTimeouts();
      if (this.graphReady()) this.refreshSubscription(sub, session, this.graph.domainId()!);
    }
    sub.delivery.add(onMessage, options);
    // At most once: a second call must not detach a later registration of the same callback.
    let done = false;
    const owner = sub;
    return () => {
      if (done) return;
      done = true;
      if (this.subscriptions.get(topic) === owner) this.removeCallback(owner, onMessage);
    };
  }

  private newSubscription(
    topic: string,
    session: ZenohSession,
    opener: (msg: RosMessage) => void,
  ): ZenohSubscription {
    const sub: ZenohSubscription = {
      topic,
      namedTypes: new Map(),
      opener,
      heldType: null,
      runningType: null,
      label: null,
      subscriberIds: [],
      token: null,
      historyAsked: new Set(),
      anyLatched: false,
      seenStamps: new Map(),
      warnedTypes: null,
      warnedRaw: false,
      delivery: new TopicDelivery<Uint8Array, ZenohLabel>({
        topic,
        throttleMode: this.getThrottleMode,
        presets: this.presets,
        // A sample's payload is a view the session never reuses.
        hold: (payload) => payload,
        decode: (payload, label) => this.decode(sub, payload, label),
        onBreakerStateChange: (state) => this.onBreakerState(sub, session, state),
        logError: (message, err) => this.logger.error(`[ZenohClient] ${message}`, err),
      }),
    };
    return sub;
  }

  /** Decoded, or the bytes as they came with one warning per topic (ADR 0017's rule). */
  private decode(
    sub: ZenohSubscription,
    payload: Uint8Array,
    label: ZenohLabel,
  ): RosMessage['data'] {
    const result = label.codec?.decode(payload);
    if (result?.ok) {
      if (label.defs) this.decodedWith.set(result.message, label.defs);
      return result.message;
    }
    if (!sub.warnedRaw) {
      sub.warnedRaw = true;
      this.logger.warn(
        result
          ? `[ZenohClient] ${sub.topic}: a ${label.schemaName} message did not decode ` +
              `(${result.detail}); delivering raw bytes.`
          : `[ZenohClient] ${sub.topic}: no definition of ${label.schemaName} is known` +
              (label.robotSaid === null
                ? ''
                : ` (the robot's own description could not be used: ${label.robotSaid})`) +
              '; delivering raw bytes. Supply it in schemaTexts to decode it.',
      );
    }
    return payload;
  }

  /**
   * What a breaker state means on Zenoh: a tripped topic undeclares its
   * subscriber, so the router stops sending it; half open declares it again.
   */
  private onBreakerState(
    sub: ZenohSubscription,
    session: ZenohSession,
    state: CircuitBreakerState,
  ): void {
    const current = this.session === session && this.subscriptions.get(sub.topic) === sub;
    if (current && state === 'tripped_auto' && sub.subscriberIds.length > 0) {
      for (const id of sub.subscriberIds) session.undeclare(id);
      sub.subscriberIds = [];
      // A latched message published while tripped is asked for again on half
      // open; the seen stamps keep what was delivered from coming twice.
      sub.historyAsked.clear();
      this.log(`[breaker] ${sub.topic} → tripped_auto (sustained overload)`);
    } else if (current && state === 'half_open') {
      sub.delivery.restartLink();
      const domain = this.graph.domainId();
      if (domain !== undefined && this.graphViewComplete) {
        this.refreshSubscription(sub, session, domain);
      }
      this.log(`[breaker] ${sub.topic} → half_open (re-subscribed)`);
    }
    this.breakerListeners.emit(sub.topic, state);
  }

  /**
   * Remove one callback and the type it named, which may settle the topic on
   * another; the last one ends the subscription and its declarations.
   */
  private removeCallback(sub: ZenohSubscription, onMessage: (msg: RosMessage) => void): void {
    sub.delivery.remove(onMessage);
    const hadName = sub.namedTypes.delete(onMessage);
    if (sub.opener === onMessage) sub.opener = null;
    if (sub.delivery.callbackCount > 0) {
      if (hadName && this.session && this.graphReady()) {
        this.refreshSubscription(sub, this.session, this.graph.domainId()!);
      }
      return;
    }
    sub.delivery.dispose();
    this.subscriptions.delete(sub.topic);
    // The simulation runs on without the feed: a held tick would only age.
    // By name alone: the label is gone once the simulator's publisher left,
    // and forgetting is harmless if this `/clock` never fed sim time.
    if (sub.topic === '/clock') this.robotClock.forgetSimTime();
    const session = this.session;
    if (!session) return;
    for (const id of sub.subscriberIds) session.undeclare(id);
    if (sub.token) session.undeclare(sub.token.id);
  }

  getSubscriptionState(topic: string): SubscriptionState {
    const sub = this.subscriptions.get(topic);
    if (!sub) return 'none';
    // Established: a subscriber is declared and its topic has publishers of
    // one type. A breaker-paused one stays 'active' (ADR 0004 decision 5).
    return sub.token !== null && sub.label !== null ? 'active' : 'pending';
  }

  /**
   * Stage 4. A PUT of the message's CDR on the topic's data key, with the
   * rmw attachment, reliable. No first-message wait as on the bridges: the
   * router hands a PUT to the subscribers already declared, with no
   * publisher to create on the robot first.
   */
  publish(
    topic: string,
    schemaName: string,
    data: Record<string, unknown>,
    options?: PublishOptions,
  ): void {
    if (!this.session || this.status !== 'connected') return;
    // Throws before anything is queued; the stamp is filled at the send.
    this.robotClock.check(data);
    const pub = this.advertise(topic, schemaName);
    if (options?.priority === 'control') {
      this.controlOutbox.enqueue({ pub, data });
      return;
    }
    // After a control publish still pending on this publisher (see
    // ControlOutbox.sendDirect).
    this.controlOutbox.sendDirect(pub, () => this.sendPublish(pub, data, 'throw'));
  }

  ensureAdvertised(topic: string, schemaName: string): void {
    if (!this.session || this.status !== 'connected') return;
    this.advertise(topic, schemaName);
  }

  unadvertise(topic: string): void {
    const pub = this.publishers.get(topic);
    if (!pub) return;
    // The app's last control publish on this topic (a stop, typically) goes
    // out under this publisher before its token is undeclared (ADR 0039
    // decision 3). It must go before the delete: `sendPublish` sends only
    // for the topic's current publisher.
    this.controlOutbox.sendNow(pub);
    // Held for the graph, the stop above included, they have no key to go to
    // before the token goes.
    this.dropHeldPublishes(
      (h) => h.pub === pub,
      "the topic was unadvertised before the robot's ROS graph was read",
    );
    this.publishers.delete(topic);
    if (pub.route) this.session?.undeclare(pub.route.tokenId);
  }

  /**
   * Register `topic` as this client's, and declare its token if the graph
   * allows. Another type on a topic already advertised replaces its
   * publisher, as rosbridge re-advertises. No list listener is told: they
   * report the robot's list (`TopicInfo.source`).
   */
  private advertise(topic: string, schemaName: string): ZenohPublisher {
    const existing = this.publishers.get(topic);
    if (existing) {
      const named = (s: string) => threePartMessageType(s) ?? s;
      if (named(existing.schemaName) === named(schemaName)) return existing;
      this.unadvertise(topic);
    }
    const pub: ZenohPublisher = {
      topic,
      schemaName,
      route: null,
      sequence: 0n,
      gid: randomBytes(16),
      warned: null,
    };
    this.publishers.set(topic, pub);
    // The app acting is what lets a node that timed out be asked again.
    this.robotDefinitions.forgetTimeouts();
    this.routeFor(pub, this.session!, 'quiet');
    return pub;
  }

  /**
   * PUT `data` on `topic`, its `ROBOT_NOW` filled now. A message the codec
   * cannot encode throws to a `publish()` caller (`'throw'`); from the
   * outbox's tick there is no caller, so it is logged (`'log'`). `control`
   * marks a publish from the control outbox, which a hold coalesces.
   */
  private sendPublish(
    pub: ZenohPublisher,
    data: Record<string, unknown>,
    onError: 'throw' | 'log',
    control = false,
  ): void {
    const { topic } = pub;
    const session = this.session;
    // A publisher unadvertised or replaced since the publish sends nothing.
    if (this.publishers.get(topic) !== pub || !session) return;
    const route = this.routeOrHold(pub, session, data, control);
    if (!route) return;
    const stamped = this.robotClock.stamp(data);
    if (stamped === null) {
      this.logger.warn(
        `[ZenohClient] A publish holding ROBOT_NOW on "${topic}" was dropped: ` +
          'robot time became unknown before it was sent.',
      );
      return;
    }
    let payload: Uint8Array;
    try {
      payload = route.codec.encode(stamped);
    } catch (err) {
      if (onError === 'throw') throw err;
      this.logger.error(
        `[ZenohClient] A control-priority publish on "${topic}" could not be encoded: ` +
          (err instanceof Error ? err.message : String(err)),
      );
      return;
    }
    pub.sequence += 1n;
    session.put(route.key, payload, {
      attachment: encodeAttachment({
        sequence: pub.sequence,
        sourceTimeNs: BigInt(Date.now()) * 1_000_000n,
        gid: pub.gid,
      }),
    });
  }

  /**
   * Where `pub`'s PUT goes now, or `null`: held for the first graph view,
   * or refused with `routeFor`'s warning.
   */
  private routeOrHold(
    pub: ZenohPublisher,
    session: ZenohSession,
    data: Record<string, unknown>,
    control: boolean,
  ): ZenohPublisher['route'] {
    if (pub.route) return pub.route;
    if (!this.graphViewComplete) {
      this.holdPublish({ pub, data, control });
      return null;
    }
    return this.routeFor(pub, session, 'warn');
  }

  /**
   * Keep `entry` until the first graph view; the first one held starts the
   * deadline. A control publish replaces the one held for its publisher, so
   * only the latest intent drains, as in the outbox; it goes last, where its
   * tick would have sent it, so no publish held before it overtakes it.
   */
  private holdPublish(entry: HeldPublish): void {
    if (entry.control) {
      this.heldPublishes = this.heldPublishes.filter((h) => !(h.control && h.pub === entry.pub));
    }
    this.heldPublishes.push(entry);
    this.heldPublishTimer ??= setTimeout(
      () =>
        this.dropHeldPublishes(
          () => true,
          `the robot's ROS graph was not read within ${PUBLISH_HOLD_MS / 1000} s, so the ` +
            "domain and the type's naming are not known",
        ),
      PUBLISH_HOLD_MS,
    );
  }

  /**
   * The first graph view is in: send what was held, in call order, as a
   * publish made now would go (with no domain in use, refused with its
   * warning). A message that cannot be encoded is logged, as from the
   * outbox: its `publish()` call has returned.
   */
  private sendHeldPublishes(): void {
    const held = this.takeHeldPublishes(() => true);
    for (const { pub, data } of held) this.sendPublish(pub, data, 'log');
  }

  /** Drop the held publishes `which` picks, one warning per topic giving `why`. */
  private dropHeldPublishes(which: (h: HeldPublish) => boolean, why: string): void {
    const counts = new Map<string, number>();
    for (const { pub } of this.takeHeldPublishes(which)) {
      counts.set(pub.topic, (counts.get(pub.topic) ?? 0) + 1);
    }
    for (const [topic, n] of counts) {
      this.logger.warn(
        `[ZenohClient] ${n} ${n === 1 ? 'publish' : 'publishes'} on "${topic}" dropped: ${why}.`,
      );
    }
  }

  /** Remove and return the held publishes `which` picks; the deadline ends with the last. */
  private takeHeldPublishes(which: (h: HeldPublish) => boolean): HeldPublish[] {
    const taken = this.heldPublishes.filter(which);
    this.heldPublishes = this.heldPublishes.filter((h) => !which(h));
    if (this.heldPublishes.length === 0 && this.heldPublishTimer) {
      clearTimeout(this.heldPublishTimer);
      this.heldPublishTimer = null;
    }
    return taken;
  }

  /**
   * Settle where `pub`'s PUTs go, declaring its MP token, or return `null`
   * with one warning per reason. Before the graph is read the publisher
   * waits, and says so only when a publish is dropped for it (`'warn'`).
   *
   * The type hash (stage 4): Humble's keys carry none. On Jazzy and later,
   * the hash the robot's endpoints already carry for the type, which the
   * definition must match, so the bytes are the layout the robot reads;
   * with none in the graph, the hash computed from the definition.
   */
  private routeFor(
    pub: ZenohPublisher,
    session: ZenohSession,
    quietBeforeGraph: 'quiet' | 'warn',
  ): ZenohPublisher['route'] {
    const naming = this.publishNaming(pub.schemaName);
    const settled = 'reason' in naming ? naming : this.publishDefinition(naming, pub.topic);
    if ('reason' in settled) {
      // Waiting on the graph or on the robot's answer drops nothing yet.
      const waiting = settled.reason === 'not read' || settled.reason === 'asking';
      if (!waiting || quietBeforeGraph === 'warn') {
        this.publishWarning(pub, settled.reason, settled.why);
      }
      return null;
    }
    const { domain, ddsType, hashSegment, defs } = settled;
    let key: string;
    let token: string;
    try {
      key = dataKey(domain, pub.topic, ddsType, hashSegment);
      token = endpointToken({
        node: this.ownNode(domain),
        entityId: String(this.nextEntityId),
        kind: 'publisher',
        name: pub.topic,
        ddsType,
        hashSegment,
        qos: DEFAULT_QOS,
      });
    } catch (err) {
      this.publishWarning(pub, 'topic', err instanceof Error ? err.message : String(err));
      return null;
    }
    this.nextEntityId++;
    const codec =
      (defs[0]?.definitions.length ?? 0) === 0 ? fieldlessCdrPayloadCodec() : cdrPayloadCodec(defs);
    pub.route = { key, codec, tokenId: session.declareToken(token) };
    pub.warned = null;
    return pub.route;
  }

  /** How the graph names `schemaName` on this robot: domain, DDS type and naming form. */
  private publishNaming(schemaName: string): PublishNaming | PublishRefusal {
    const domain = this.graph.domainId();
    if (!this.graphViewComplete) {
      return {
        reason: 'not read',
        why: "the robot's ROS graph is not read yet, so the domain and the type's naming are not known",
      };
    }
    if (domain === undefined) {
      return {
        reason: 'no domain',
        why:
          'no ROS domain is in use: the router shows no nodes, or nodes on several domains ' +
          '(the warning about domains names them; pass domainId to connect() to choose one)',
      };
    }
    const ddsType = ddsTypeName(schemaName, 'msg');
    const rosType = ddsType && rosTypeName(ddsType);
    if (!ddsType || !rosType) {
      return { reason: 'name', why: `"${schemaName}" is not a message type name` };
    }
    const form = this.graph.namingForm();
    if (form === 'mixed') {
      return {
        reason: form,
        why:
          "the robot's endpoints mix Humble's naming and a later distribution's, so the " +
          'type cannot be named for both',
      };
    }
    if (form === 'unknown') {
      return {
        reason: form,
        why:
          'no endpoint on the robot shows whether it runs Humble or a later distribution, ' +
          "so the type's naming is not known",
      };
    }
    return { domain, ddsType, rosType, form };
  }

  /**
   * The definition to encode with and the hash segment to publish `topic`
   * under: on Jazzy and later one the robot's endpoints carry for the type,
   * the topic's own first (`publishHashes`), which the definition must
   * match, else the one computed from it.
   */
  private publishDefinition(
    naming: PublishNaming,
    topic: string,
  ): (PublishNaming & { hashSegment: string; defs: MessageDefinition[] }) | PublishRefusal {
    const { ddsType, rosType, form } = naming;
    const robotHashes =
      form === 'rihs01' ? this.graph.publishHashes(ddsType, topic) : new Set<string>();
    let unmatched: string | null = null;
    const accept =
      robotHashes.size === 0
        ? undefined
        : (found: LocalDefinitions): boolean => {
            const hash = found.typeHash?.() ?? null;
            if (hash !== null && robotHashes.has(hash)) return true;
            unmatched ??= hash ?? 'one that could not be computed';
            return false;
          };
    const variant = form === 'unsupported' ? 'humble' : 'current';
    const local = this.schemaSources.local(rosType, variant, accept);
    if (!local) return this.robotPublishDefinition(naming, robotHashes, unmatched);
    const hashSegment = form === 'unsupported' ? TYPE_HASH_NOT_SUPPORTED : local.typeHash?.();
    if (!hashSegment) {
      return { reason: 'no hash', why: `the type hash of ${rosType} could not be computed` };
    }
    return { ...naming, hashSegment, defs: local.defs };
  }

  /**
   * The robot's own description of `rosType` to publish with, when no
   * supplied or bundled text serves (ADR 0030 decision 7, step 3), asked of
   * the nodes that use the type, on any topic, under each of `robotHashes`
   * (the topic's own, when it has any: `publishHashes`). While they are asked, a refusal
   * that drops the publish: a late command is worse than a dropped one, so
   * nothing is held to send later. With no hash on the robot for the type
   * (Humble, or no endpoint of it) there is nothing to ask. `unmatched` is
   * the hash of a definition held that the robot's hashes refused, if any.
   */
  private robotPublishDefinition(
    naming: PublishNaming,
    robotHashes: ReadonlySet<string>,
    unmatched: string | null,
  ): (PublishNaming & { hashSegment: string; defs: MessageDefinition[] }) | PublishRefusal {
    const { rosType } = naming;
    const robot = this.robotDescriptionFor(naming.ddsType, rosType, robotHashes);
    if (robot === null || 'said' in robot) {
      return noPublishDefinition(rosType, robotHashes, unmatched, robot?.said ?? null);
    }
    if (!('reason' in robot)) return { ...naming, ...robot };
    if (unmatched === null) return robot;
    // A text is held: the warning says why it does not serve, not that none is known.
    return {
      reason: robot.reason,
      why:
        `the definition this client holds of ${rosType} has ${unmatched}, not the robot's ` +
        `type hash, and the robot's nodes are being asked for theirs ` +
        `(up to ${ROBOT_DESCRIPTION_TIMEOUT_MS / 1000} s)`,
    };
  }

  /**
   * The robot's description of `rosType` under one of `robotHashes`, a
   * refusal while its nodes are asked, what they said when none could
   * describe it, or `null` when there is no hash to ask by.
   */
  private robotDescriptionFor(
    ddsType: string,
    rosType: string,
    robotHashes: ReadonlySet<string>,
  ): { hashSegment: string; defs: MessageDefinition[] } | PublishRefusal | { said: string } | null {
    if (robotHashes.size === 0) return null;
    const said: string[] = [];
    const unasked: { hash: string; nodes: string[] }[] = [];
    for (const hash of [...robotHashes].sort()) {
      const nodes = this.graph.typeUsers(ddsType, hash);
      const answer = this.robotDefinitions.settled(rosType, hash, nodes);
      if (answer === undefined) unasked.push({ hash, nodes });
      else if ('unreadable' in answer) said.push(answer.unreadable);
      else {
        const defs = answer.sources.local(rosType)?.defs;
        if (defs) return { hashSegment: hash, defs };
      }
    }
    if (unasked.length === 0) return { said: said.join('; ') || 'no description' };
    for (const { hash, nodes } of unasked) {
      void this.robotDefinitions.lookup(rosType, hash, nodes);
    }
    return {
      reason: 'asking',
      why:
        `${rosType} is not known to this client, and the robot's nodes are being asked ` +
        `for its definition (up to ${ROBOT_DESCRIPTION_TIMEOUT_MS / 1000} s)`,
    };
  }

  /** Warn that publishes on `pub` are dropped, once per `reason`. */
  private publishWarning(pub: ZenohPublisher, reason: string, why: string): void {
    if (pub.warned === reason) return;
    pub.warned = reason;
    this.logger.warn(`[ZenohClient] Publishes on "${pub.topic}" are dropped: ${why}.`);
  }

  getBreakerState(topic: string): CircuitBreakerState {
    return this.subscriptions.get(topic)?.delivery.breakerState() ?? 'closed';
  }

  getBreakerNextRetryAt(topic: string): number | null {
    return this.subscriptions.get(topic)?.delivery.breakerNextRetryAt() ?? null;
  }

  getSubscriptionStats(topic: string): SubscriptionStats | null {
    return this.subscriptions.get(topic)?.delivery.stats() ?? null;
  }

  breakerRetry(topic: string): void {
    this.subscriptions.get(topic)?.delivery.breakerRetry();
  }

  breakerDisable(topic: string): void {
    this.subscriptions.get(topic)?.delivery.breakerDisable();
  }

  onBreakerStateChange(topic: string, cb: (state: CircuitBreakerState) => void): () => void {
    return this.breakerListeners.add(topic, cb);
  }

  /**
   * Stage 5. A query on the service key the server's `SS` token names, its
   * exact type hash included: a wildcard hash with target AllComplete reaches
   * no server and ends in silence (research 2026-10-20, round 3 step 8). The
   * request's CDR goes unprefixed in the query body, with the rmw attachment.
   * The first reply answers; a RESPONSE_FINAL with none rejects at once (ADR
   * 0030 decision 6). Until the graph is read and a domain is in use the call
   * waits, inside its timeout (decision 13.3).
   *
   * Deliberately not `async`: an invalid `timeoutMs` and a `ROBOT_NOW` in the
   * request throw synchronously, as on the other clients.
   */
  callService(
    service: string,
    request: Record<string, unknown>,
    options?: CallServiceOptions,
  ): Promise<Record<string, unknown>> {
    refuseRobotNow(request, 'callService');
    const timeoutMs = options?.timeoutMs;
    validateCallServiceTimeoutMs(timeoutMs);
    // The app acting is what lets a node that timed out be asked again.
    this.robotDefinitions.forgetTimeouts();
    return this.startServiceCall(service, request, timeoutMs, (message) => new Error(message))
      .promise;
  }

  /**
   * One service call, as `callService` makes it for the app, as the client
   * makes its own robot description asks, and as an action goal makes its
   * calls; `timedOut` builds the error a timeout rejects with. `timeoutMs`:
   * a number is the call's deadline, `undefined` the 30 s default, `null`
   * none (internal callers only). `forget` stops waiting for the answer
   * without cancelling anything on the robot: an unbounded call has no
   * timer to clear it.
   */
  private startServiceCall(
    service: string,
    request: Record<string, unknown>,
    timeoutMs: number | undefined | null,
    timedOut: (message: string) => Error,
    options?: { workGoverned?: boolean },
  ): { promise: Promise<Record<string, unknown>>; forget: () => void } {
    if (!this.session || this.status !== 'connected') {
      return { promise: Promise.reject(new Error('Not connected')), forget: () => {} };
    }
    let forget = (): void => {};
    const promise = new Promise<Record<string, unknown>>((resolve, reject) => {
      const callId = this.nextCallId++;
      const deadlineMs = timeoutMs === null ? null : (timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS);
      const call: ZenohServiceCall = {
        service,
        timeoutMs: deadlineMs,
        workGoverned: options?.workGoverned === true,
        resolve: (response) => {
          call.settled = true;
          resolve(response);
        },
        reject: (error) => {
          call.settled = true;
          reject(error);
        },
        startedAt: null,
        rid: null,
        settled: false,
      };
      const waiter = {
        ready: () => {
          if (!call.settled) this.sendServiceCall(callId, call, request);
        },
        // The pending call itself is rejected by the cleanup that runs this.
        closed: () => {},
      };
      // Stop routing the call's replies and drop it from the graph wait.
      const release = (): void => {
        if (call.rid !== null) this.session?.forgetQuery(call.rid);
        this.graphWaiters.delete(waiter);
      };
      this.pendingServiceCalls.add(callId, call, deadlineMs, () => {
        release();
        call.reject(
          timedOut(
            timeoutMs != null
              ? `Service call "${service}" timed out after ${timeoutMs}ms`
              : `Service call "${service}" timed out after 30s`,
          ),
        );
      });
      forget = () => {
        if (!this.pendingServiceCalls.take(callId)) return;
        call.settled = true;
        release();
      };
      if (this.graphReady()) waiter.ready();
      else this.graphWaiters.add(waiter);
    });
    return { promise, forget: () => forget() };
  }

  /** Whether the first full view is in and a domain is in use: a service key can be named. */
  private graphReady(): boolean {
    return this.graphViewComplete && this.graph.domainId() !== undefined;
  }

  /** Send call `callId`'s query, or settle it with the reason it cannot go out. */
  private sendServiceCall(
    callId: number,
    call: ZenohServiceCall,
    request: Record<string, unknown>,
  ): void {
    const session = this.session;
    const fail = (error: Error) => {
      if (this.pendingServiceCalls.take(callId)) call.reject(error);
    };
    if (!session) {
      fail(new Error('Not connected'));
      return;
    }
    const target = this.serviceTarget(call.service);
    if (target instanceof Error) {
      fail(target);
      return;
    }
    const sides = this.serviceDefinitions(target);
    if (sides === 'ask robot') {
      this.askServersThenSend(session, target, callId, call, request);
      return;
    }
    if (sides instanceof Error) {
      fail(new Error(`Service "${call.service}" was not called: ${sides.message}`));
      return;
    }
    const payload = encodedRequest(call.service, target.rosType, sides.request, request);
    if (payload instanceof Error) {
      fail(payload);
      return;
    }
    let client: ZenohServiceClient;
    try {
      client = this.serviceClient(call.service, target, session);
    } catch (err) {
      fail(err instanceof Error ? err : new Error(String(err)));
      return;
    }
    client.sequence += 1n;
    call.startedAt = roundTripStart();
    // An ERR reply and a final with no reply are answers too: the round trip
    // completed, so each yields a latency sample, as a failure response does
    // on the other clients. The link's end yields none.
    const answeredWith = (error: Error) => {
      if (!this.pendingServiceCalls.take(callId)) return;
      this.reportCallLatency(call);
      call.reject(error);
    };
    // A send that throws (a socket refusing the write) fails this call alone:
    // the graph-ready pass that sent it goes on to the next waiting call.
    try {
      call.rid = this.queryService(
        session,
        target,
        payload,
        sides.response,
        client,
        callId,
        call,
        answeredWith,
      );
    } catch (err) {
      fail(err instanceof Error ? err : new Error(String(err)));
    }
  }

  /**
   * Ask the nodes serving `target` for its description, then send call
   * `callId` again: inside the call's own timeout, and once, since the
   * answer is kept for the link.
   */
  private askServersThenSend(
    session: ZenohSession,
    target: ServiceTarget,
    callId: number,
    call: ZenohServiceCall,
    request: Record<string, unknown>,
  ): void {
    void this.robotDefinitions.lookup(target.rosType, target.hashSegment, target.nodes).then(() => {
      if (!call.settled && this.session === session) this.sendServiceCall(callId, call, request);
    });
  }

  /**
   * The definitions of a service's two sides, each `undefined` when none
   * is known. On Jazzy and later a definition is used only if the hash of
   * its service is the one in the server's `SS` key, as for a topic (ADR
   * 0030 decision 7); one that fails gives way to the next in the order,
   * whose last step is the robot's own description, asked of the server's
   * node: `'ask robot'` until its answer is in. An `Error` when every
   * definition found fails: the call would go out in a type the server does
   * not serve.
   */
  private serviceDefinitions(
    target: ServiceTarget,
  ):
    | { request: MessageDefinition[] | undefined; response: MessageDefinition[] | undefined }
    | 'ask robot'
    | Error {
    const form = hashForm(target.hashSegment);
    let unmatched: string | null = null;
    const accept =
      form === 'rihs01'
        ? (found: LocalDefinitions): boolean => {
            // A text that is not the whole `.srv` file has no hash to weigh.
            if (!found.serviceTypeHash) return false;
            const hash = found.serviceTypeHash();
            if (hash === target.hashSegment) return true;
            unmatched ??= hash ?? UNCOMPUTED;
            return false;
          }
        : undefined;
    const variant = form === 'unsupported' ? 'humble' : 'current';
    const request = this.schemaSources.local(`${target.rosType}_Request`, variant, accept);
    const response = this.schemaSources.local(`${target.rosType}_Response`, variant, accept);
    if (request && response) return { request: request.defs, response: response.defs };
    const robot = form === 'rihs01' ? this.robotServiceSides(target) : { robotSaid: null };
    if (robot === 'ask robot' || 'request' in robot) return robot;
    if (unmatched !== null) {
      return serviceHashRefusal(target, unmatched, robot.robotSaid);
    }
    return { request: request?.defs, response: response?.defs };
  }

  /**
   * Both sides of a service from the robot's description of the server's
   * type, which was checked against its hash; `'ask robot'` until the
   * server's node answered; else why the answer could not be used.
   */
  private robotServiceSides(
    target: ServiceTarget,
  ):
    | { request: MessageDefinition[]; response: MessageDefinition[] }
    | 'ask robot'
    | { robotSaid: string | null } {
    const answer = this.robotDefinitions.settled(target.rosType, target.hashSegment, target.nodes);
    if (answer === undefined) return 'ask robot';
    if (!('sources' in answer)) return { robotSaid: answer.unreadable };
    const request = answer.sources.local(`${target.rosType}_Request`);
    const response = answer.sources.local(`${target.rosType}_Response`);
    return request && response
      ? { request: request.defs, response: response.defs }
      : { robotSaid: null };
  }

  /** The query of one service call, its answers settling `call`. Returns its request id. */
  private queryService(
    session: ZenohSession,
    target: ServiceTarget,
    payload: Uint8Array,
    responseDefs: MessageDefinition[] | undefined,
    client: ZenohServiceClient,
    callId: number,
    call: ZenohServiceCall,
    answeredWith: (error: Error) => void,
  ): number {
    return session.query(
      target.key,
      {
        target: 'all-complete',
        payload,
        timeoutMs: call.timeoutMs === null ? Infinity : call.timeoutMs + ROUTER_DEADLINE_MARGIN_MS,
        attachment: encodeAttachment({
          sequence: client.sequence,
          sourceTimeNs: BigInt(Date.now()) * 1_000_000n,
          gid: client.gid,
        }),
      },
      {
        onReply: (_key, sample) => {
          if (!this.pendingServiceCalls.take(callId)) return;
          this.reportCallLatency(call);
          try {
            const response = decodeServiceResponse(call.service, responseDefs, sample.payload);
            if (responseDefs) this.decodedWith.set(response, responseDefs);
            call.resolve(response);
          } catch (err) {
            call.reject(err instanceof Error ? err : new Error(String(err)));
          }
        },
        onError: (errPayload) => {
          answeredWith(
            new Error(
              `Service call "${call.service}" failed on the robot: ${TEXT_DECODER.decode(errPayload)}`,
            ),
          );
        },
        onFinal: () => {
          answeredWith(
            new Error(
              `Service "${call.service}" gave no answer: the robot ended the call without a ` +
                'reply. The server may be gone, or it could not read the request.',
            ),
          );
        },
        onSessionEnd: () => {
          if (this.pendingServiceCalls.take(callId)) call.reject(new Error('Connection closed'));
        },
      },
    );
  }

  /**
   * Where a call to `service` goes: the key of its servers' `SS` tokens. An
   * `Error` when there is none, or when servers of the name disagree on the
   * type or its hash: the client does not pick one (as ADR 0030 decision 14
   * does for a topic).
   */
  private serviceTarget(service: string): ServiceTarget | Error {
    const domain = this.graph.domainId()!;
    const targets = new Map<string, ServiceTarget>();
    for (const e of this.graph.serviceServers(service)) {
      let key: string;
      try {
        key = dataKey(domain, e.name, e.ddsType, e.hashSegment);
      } catch {
        continue; // a token this module would not name a key for
      }
      const target = targets.get(key) ?? {
        key,
        ddsType: e.ddsType,
        rosType: e.rosType,
        hashSegment: e.hashSegment,
        nodes: [],
      };
      const node = qualifiedNodeName(e.node.namespace, e.node.name);
      if (!target.nodes.includes(node)) target.nodes.push(node);
      targets.set(key, target);
    }
    if (targets.size === 0) return new Error(`Service "${service}" not available`);
    if (targets.size > 1) {
      const seen = [...targets.values()].map((t) => `${t.rosType} (${t.hashSegment})`).sort();
      return new Error(
        `Service "${service}" has servers that disagree on its type: ${seen.join(', ')}. ` +
          'The client does not pick one.',
      );
    }
    return targets.values().next().value!;
  }

  /** The SC token for `service`, declared at its first call or when its servers' key changed. */
  private serviceClient(
    service: string,
    target: ServiceTarget,
    session: ZenohSession,
  ): ZenohServiceClient {
    const existing = this.serviceClients.get(service);
    if (existing?.key === target.key) return existing;
    if (existing) session.undeclare(existing.tokenId);
    const token = endpointToken({
      node: this.ownNode(this.graph.domainId()!),
      entityId: String(this.nextEntityId),
      kind: 'service-client',
      name: service,
      ddsType: target.ddsType,
      hashSegment: target.hashSegment,
      qos: DEFAULT_QOS,
    });
    this.nextEntityId++;
    const client: ZenohServiceClient = {
      key: target.key,
      tokenId: session.declareToken(token),
      sequence: existing?.sequence ?? 0n,
      gid: existing?.gid ?? randomBytes(16),
    };
    this.serviceClients.set(service, client);
    return client;
  }

  /** Report a call's round trip, unless its answer waited on robot-side work (ADR 0016). */
  private reportCallLatency(call: ZenohServiceCall): void {
    if (!call.workGoverned) this.reportLatency(call.startedAt!);
  }

  /** Report one round trip to `onLatency`; a throwing listener changes nothing. */
  private reportLatency(startedAt: number): void {
    const ms = roundTripMs(startedAt);
    if (!this.onLatency || ms === null) return;
    try {
      this.onLatency(ms);
    } catch {
      // metrics must never affect protocol operation
    }
  }

  /**
   * Under rmw_zenoh an action is its hidden services (`send_goal`,
   * `get_result`, `cancel_goal`) and topics (`feedback`, `status`) under
   * `<action>/_action/`, so the goal runs on the composition Foxglove
   * WebSocket uses, over this client's own calls and subscriptions.
   * `_actionType` is unused: the server's `SS` tokens name the types.
   *
   * Before the goal is written the client may wait: for the first graph
   * view, as a service call does (ADR 0030 decision 13.3), up to 30 s; then,
   * on Jazzy and later, for the server node's description of `send_goal`
   * when no text it holds matches, since that definition decides whether
   * the goal is nested in the request (ADR 0031). Every wait ends 30 s after
   * the call. A robot whose graph has no `send_goal` for the action rejects
   * `'unavailable'`; a description still missing at 30 s rejects
   * `'server-error'`, the goal unsent.
   */
  sendActionGoal(
    action: string,
    _actionType: string,
    goal: Record<string, unknown>,
    options?: SendActionGoalOptions,
  ): ActionGoalHandle {
    refuseRobotNow(goal, 'sendActionGoal');
    if (!this.session || this.status !== 'connected') throw new Error('Not connected');
    // The app acting is what lets a node that timed out be asked again.
    this.robotDefinitions.forgetTimeouts();
    const service = `${action}/_action/send_goal`;
    const session = this.session;
    // Checked again each time a wait ends: a timed-out description can be
    // forgotten, or a new server node join, while the goal waited, and a
    // goal written before its definition is known goes out flat. One
    // deadline covers every wait, so the goal always settles.
    const deadline = Date.now() + DEFAULT_CALL_TIMEOUT_MS;
    const compose = () =>
      sendComposedActionGoal(this.actionGoalPort(action), action, goal, options);
    const connected = () => this.session === session && this.status === 'connected';
    const start = (): ActionGoalHandle => {
      const remainingMs = deadline - Date.now();
      const wait = this.sendGoalWait(service, Math.max(remainingMs, 0));
      if (wait === null) return compose();
      if (remainingMs <= 0) {
        // No graph: the composition rejects 'unavailable' on its own.
        if (!this.graphReady()) return compose();
        const late = new ActionGoalError(
          'server-error',
          action,
          `The node serving "${service}" did not describe its type within ` +
            `${DEFAULT_CALL_TIMEOUT_MS / 1000} s, so the goal could not be laid out and was not sent.`,
        );
        return sendActionGoalAfter(Promise.reject(late), action, connected, compose);
      }
      return sendActionGoalAfter(wait, action, connected, start);
    };
    return start();
  }

  /**
   * What a goal on `service` (its `send_goal`) waits for before it is
   * written, or `null` when nothing: the graph, up to `graphWaitMs`, then
   * the server node's description of the service when the client must ask
   * for it.
   */
  private sendGoalWait(service: string, graphWaitMs: number): Promise<void> | null {
    const describe = (): Promise<void> | null => {
      if (!this.graphReady()) return null;
      const target = this.serviceTarget(service);
      if (target instanceof Error || this.serviceDefinitions(target) !== 'ask robot') return null;
      return this.robotDefinitions
        .lookup(target.rosType, target.hashSegment, target.nodes)
        .then(() => {});
    };
    // Until a domain is in use, as a service call waits: a view in with no
    // domain names no key yet.
    if (this.graphReady()) return describe();
    return this.firstGraphView(graphWaitMs, () => this.graphReady()).then(
      () => describe() ?? undefined,
    );
  }

  /**
   * The composition's view of this client: the action's hidden services and
   * topics as the robot's graph names them, called and subscribed through
   * the client's own paths.
   */
  private actionGoalPort(action: string): ActionGoalPort {
    return {
      label: '[ZenohClient]',
      logger: this.logger,
      log: (message) => this.log(message),
      findSendGoal: (service) => {
        if (!this.graphReady()) return null;
        const target = this.serviceTarget(service);
        // Servers that disagree on the type are not an absent server: the
        // dispatch fails with the client's own message instead.
        if (target instanceof Error) {
          if (this.graph.serviceServers(service).length === 0) return null;
          return { type: undefined, requestDefs: () => null };
        }
        return {
          type: target.rosType,
          requestDefs: () => {
            const sides = this.serviceDefinitions(target);
            return sides === 'ask robot' || sides instanceof Error ? null : (sides.request ?? null);
          },
        };
      },
      unavailableDetail: (service) =>
        `Service "${service}" is not in the robot's graph: no action server for this ` +
        'action is running, or it is in another ROS domain.',
      call: (service, request, { timeoutMs, workGoverned }) =>
        this.startServiceCall(service, request, timeoutMs, (message) => new Error(message), {
          workGoverned,
        }),
      cancel: (service, request) => this.callService(service, request),
      subscribe: (topic, callback, options) =>
        this.openSubscription(topic, callback, options, false),
      definitionOf: (record) => this.decodedWith.get(record),
      track: (key, fail) => {
        this.pendingActionGoals.set(key, { action, fail });
      },
      untrack: (key) => {
        this.pendingActionGoals.delete(key);
      },
    };
  }

  getAvailableServices(): ServiceInfo[] {
    return this.graph.services();
  }

  onServicesChange(cb: (services: ServiceInfo[]) => void): () => void {
    return this.servicesListeners.addWithInitialCall(cb, this.getAvailableServices());
  }

  // ── Action discovery (ADR 0041) ──────────────────────────────────────────

  async getActionNames(): Promise<string[]> {
    if (!(await this.graphForActions())) {
      const seconds = DEFAULT_CALL_TIMEOUT_MS / 1000;
      throw new Error(
        this.graphViewComplete
          ? `No ROS domain was in use within ${seconds} s, so no action is known: the robot's ` +
              'graph shows nodes on several domains, or none. Pass domainId to connect().'
          : `The robot's graph did not arrive within ${seconds} s, so no action is known.`,
      );
    }
    return actionNames(this.graph.services().map((s) => s.name));
  }

  async getActionType(name: string): Promise<string | null> {
    if (!(await this.graphForActions())) return null;
    const service = sendGoalService(name);
    // One entry per type its servers carry: with two, neither is the answer.
    const [served, other] = this.graph.services().filter((s) => s.name === service);
    return served && !other ? actionTypeOf(served.type) : null;
  }

  /** Whether the graph can be read, after the wait a service call makes for it. */
  private async graphForActions(): Promise<boolean> {
    const session = this.session;
    await this.firstGraphView(DEFAULT_CALL_TIMEOUT_MS, () => this.graphReady());
    if (!session || this.session !== session || this.status !== 'connected') {
      throw new Error('Not connected');
    }
    return this.graphReady();
  }

  // ── Parameters (ADR 0021): the shared implementation in parameters.ts ────
  // Under rmw_zenoh the per-node parameter services are the only parameter
  // route; their names come from the graph's SS tokens.

  private readonly parameterPort: ParameterPort = {
    callService: (service, request, options) => this.callService(service, request, options),
    serviceNames: (options) => this.serviceNamesWhenReady(options?.timeoutMs),
    wire: 'cdr',
  };

  /**
   * The robot's service names, once the graph is read and a domain is in
   * use, as a call waits for (ADR 0030 decision 13.3). No domain within the
   * timeout rejects as `'discovery-unavailable'`: an empty list would read as
   * "this robot has no parameters" (ADR 0021 decision 7).
   */
  private serviceNamesWhenReady(timeoutMs: number | undefined): Promise<string[]> {
    if (!this.session || this.status !== 'connected') {
      return Promise.reject(new Error('Not connected'));
    }
    // One entry per name: the graph lists a name once per type its servers carry.
    const names = () => [...new Set(this.graph.services().map((s) => s.name))];
    if (this.graphReady()) return Promise.resolve(names());
    return new Promise((resolve, reject) => {
      const waiter = {
        ready: () => {
          clearTimeout(timer);
          resolve(names());
        },
        closed: () => {
          clearTimeout(timer);
          reject(new Error('Connection closed'));
        },
      };
      const timer = setTimeout(() => {
        this.graphWaiters.delete(waiter);
        reject(new ParameterServiceError('discovery-unavailable', '', ''));
      }, timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS);
      this.graphWaiters.add(waiter);
    });
  }

  getParameterNodes(options?: CallServiceOptions): Promise<string[]> {
    validateCallServiceTimeoutMs(options?.timeoutMs);
    return parameters.getParameterNodes(this.parameterPort, options);
  }

  listParameters(node: string, options?: ListParametersOptions): Promise<string[]> {
    validateCallServiceTimeoutMs(options?.timeoutMs);
    parameters.validateListDepth(options?.depth);
    return parameters.listParameters(this.parameterPort, node, options);
  }

  getParameters(
    node: string,
    names: readonly string[],
    options?: CallServiceOptions,
  ): Promise<ParameterReading[]> {
    validateCallServiceTimeoutMs(options?.timeoutMs);
    return parameters.getParameters(this.parameterPort, node, names, options);
  }

  describeParameters(
    node: string,
    names: readonly string[],
    options?: CallServiceOptions,
  ): Promise<ParameterDescription[]> {
    validateCallServiceTimeoutMs(options?.timeoutMs);
    return parameters.describeParameters(this.parameterPort, node, names, options);
  }

  setParameters(
    node: string,
    changes: readonly ParameterChange[],
    options?: CallServiceOptions,
  ): Promise<ParameterSetResult[]> {
    validateCallServiceTimeoutMs(options?.timeoutMs);
    return parameters.setParameters(this.parameterPort, node, changes, options);
  }

  setParametersAtomically(
    node: string,
    changes: readonly ParameterChange[],
    options?: CallServiceOptions,
  ): Promise<ParameterAtomicResult> {
    validateCallServiceTimeoutMs(options?.timeoutMs);
    return parameters.setParametersAtomically(this.parameterPort, node, changes, options);
  }

  /**
   * From what the client already holds, in ADR 0030 decision 7's order: a
   * supplied text, the bundle, then a description the robot's nodes gave
   * earlier on this link. Never asks the robot: `null` until something
   * else (a subscribe, a call, `getSchemaDefinition`) has. `null` while
   * connected before the first graph view: until it is in, the robot's
   * naming (Humble or later) and its type hashes are not known, and a
   * template given then could disagree with the one given a moment later.
   */
  getSchemaTemplate(schemaName: string): Record<string, unknown> | null {
    if (this.session && !this.graphViewComplete) return null;
    const found = this.schemaLookup(schemaName);
    return 'defs' in found ? schemaToTemplate(found.defs) : null;
  }

  /**
   * As {@link getSchemaTemplate}, after waiting up to 2 s for the first
   * graph view, and asking the nodes that use the type for its description
   * when nothing held serves, up to 5 s. With no view within 2 s it answers
   * from what it holds, unchecked against the robot. A node that timed out is not
   * asked again here: only the app's subscribe, advertise or call does that.
   */
  async getSchemaDefinition(schemaName: string): Promise<SchemaDefinition | null> {
    await this.firstGraphView(SCHEMA_GRAPH_WAIT_MS);
    let found = this.schemaLookup(schemaName);
    if ('ask' in found && found.ask.length > 0) {
      const { owner, ask } = found;
      await Promise.all(ask.map((a) => this.robotDefinitions.lookup(owner, a.hash, a.nodes)));
      found = this.schemaLookup(schemaName);
    }
    return 'defs' in found ? toSchemaDefinition(found.defs, found.name) : null;
  }

  /**
   * The definitions of `schemaName` the client holds, or the robot's hashes
   * whose nodes have not answered yet. Once the robot carries a hash for the
   * type (for a service side, its service's), a supplied or bundled text
   * counts only if it has that hash, as for a subscription or a call; the
   * robot's description, checked against the hash when it came, is next.
   * Humble's naming picks Humble's texts of the standard types.
   */
  private schemaLookup(schemaName: string): SchemaFound | SchemaToAsk {
    const variant = this.graph.namingForm() === 'unsupported' ? 'humble' : 'current';
    const named = this.schemaNaming(schemaName, variant);
    if (!named) return { owner: schemaName, ask: [] };
    const { name, owner, ddsType } = named;
    const hashes = this.graph.typeHashes(ddsType);
    const hashOf = (found: LocalDefinitions) =>
      (owner === name ? found.typeHash?.() : found.serviceTypeHash?.()) ?? null;
    const accept =
      hashes.size === 0 ? undefined : (found: LocalDefinitions) => hashes.has(hashOf(found) ?? '');
    const local = this.schemaSources.local(name, variant, accept);
    if (local) return { defs: local.defs, name: local.name };
    return this.robotSchema(named, hashes);
  }

  /**
   * `schemaName` in three parts (a two-part name is a type held under that
   * name, else a message type), the type that carries its hash (a service
   * side's service), and that type's DDS name; `null` for a name no ROS
   * type can have.
   */
  private schemaNaming(
    schemaName: string,
    variant: 'humble' | 'current',
  ): { name: string; owner: string; ddsType: string } | null {
    const name =
      schemaName.split('/').length === 3
        ? schemaName
        : (this.schemaSources.local(schemaName, variant)?.name ??
          (TWO_PART_SERVICE_SIDE.test(schemaName)
            ? schemaName.replace('/', '/srv/')
            : threePartMessageType(schemaName)));
    if (!name) return null;
    const owner = serviceOfSide(name) ?? name;
    const ddsType = ddsTypeName(owner, 'msg');
    return ddsType ? { name, owner, ddsType } : null;
  }

  /** The robot's description of `name` under one of `hashes`, else the hashes whose nodes were not asked. */
  private robotSchema(
    { name, owner, ddsType }: { name: string; owner: string; ddsType: string },
    hashes: ReadonlySet<string>,
  ): SchemaFound | SchemaToAsk {
    const ask: SchemaToAsk['ask'] = [];
    for (const hash of [...hashes].sort()) {
      const nodes = this.graph.typeUsers(ddsType, hash);
      const answer = this.robotDefinitions.settled(owner, hash, nodes);
      if (answer === undefined) ask.push({ hash, nodes });
      const robot = answer && 'sources' in answer ? answer.sources.local(name) : null;
      if (robot) return { defs: robot.defs, name: robot.name };
    }
    return { owner, ask };
  }

  /**
   * Resolves at once when not connected or when `inAlready` holds (by
   * default: the first graph view is in); else once the view is in with a
   * domain in use, when the link ends, or after `waitMs`, whichever comes
   * first. A view that arrives with no domain in use releases nothing, so a
   * call made before it waits `waitMs`. Never rejects: the caller answers
   * from what it holds.
   */
  private firstGraphView(
    waitMs: number,
    inAlready: () => boolean = () => this.graphViewComplete,
  ): Promise<void> {
    if (!this.session || this.status !== 'connected' || inAlready()) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const waiter = {
        ready: () => {
          clearTimeout(timer);
          resolve();
        },
        closed: () => waiter.ready(),
      };
      const timer = setTimeout(() => {
        this.graphWaiters.delete(waiter);
        resolve();
      }, waitMs);
      this.graphWaiters.add(waiter);
    });
  }

  onStatusChange(cb: (status: ConnectionStatus) => void): () => void {
    return this.statusListeners.addWithInitialCall(cb, this.status);
  }

  onTopicsChange(cb: (topics: TopicInfo[]) => void): () => void {
    return this.topicsListeners.add(cb);
  }

  onLog(cb: (log: string) => void): () => void {
    return this.logListeners.add(cb);
  }
}
