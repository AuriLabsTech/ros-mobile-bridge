// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * RosbridgeClient — rosbridge v2 protocol implementation.
 *
 * Implements the rosbridge v2 JSON protocol directly over the runtime's
 * `WebSocket`. No `roslib` dependency: that library pulls in Node-only
 * modules (`bson`, `ws`) that break in React Native and that we don't need
 * because the protocol is a small JSON envelope.
 *
 * Protocol spec: https://github.com/RobotWebTools/rosbridge_suite/blob/ros2/ROSBRIDGE_PROTOCOL.md
 * Default port: 9090.
 *
 * Features:
 *
 * - Topic discovery via the `/rosapi/topics` service.
 * - Subscribe with a wire policy derived from the subscription's own options:
 *   a `maxFrequency` cap becomes `throttle_rate` plus a one-deep latest-wins
 *   queue, and an uncapped subscription carries the server's own baseline.
 *   Consumers sharing a topic pool to the loosest policy among them.
 * - Publish with auto-advertise on first send.
 * - Service calls with a 30 s timeout.
 * - No stop of its own: `disconnect()` drains the control outbox and waits for
 *   the server to work through what was written before the close, so a zero
 *   the consumer publishes at `priority: 'control'` just before it reaches the
 *   robot. Network loss / app kill / crash cannot
 *   send and require a robot-side `cmd_vel` watchdog.
 * - Exponential backoff reconnection (1 s → 2 s → 4 s → 8 s → 16 s, max 5
 *   attempts) after a connection that previously succeeded; subscriptions are
 *   NOT re-established after an automatic reconnect — the consumer resubscribes.
 * - `tryDropPublishBeforeParse` fast-path: bounded substring scan extracts
 *   `op` and `topic` from a `publish` envelope so we can drop messages no
 *   callback wants without paying `JSON.parse` cost on the full payload.
 *   Matters for high-bandwidth topics where parse dominates per-message
 *   work.
 */

import {
  type ActionGoalHandle,
  type BucketDef,
  type CallServiceOptions,
  type CircuitBreakerState,
  type ConnectOptions,
  type ConnectionStatus,
  type DiscoveryState,
  type IProtocolClient,
  type ListParametersOptions,
  type ParameterAtomicResult,
  type ParameterChange,
  type ParameterDescription,
  type ParameterReading,
  type ParameterSetResult,
  type ProtocolClientOptions,
  type ProtocolLogger,
  type PublishOptions,
  type PublishPermission,
  type RobotTimeStatus,
  type RosMessage,
  type SchemaDefinition,
  type SendActionGoalOptions,
  type ServiceInfo,
  type SubscribeOptions,
  type SubscriptionState,
  type SubscriptionStats,
  type ThrottleMode,
  type TopicEndpoints,
  type TopicInfo,
} from './types';
import { BridgeStampedClock, refuseRobotNow, steadyNowMs } from './robotTime';
import { roundTripMs, roundTripStart } from './roundTrip';
import { distinctTopics, LookupGate, notKnown, stringList, withoutBridge } from './topicEndpoints';
import { CircuitBreaker, DEFAULT_BREAKER_CONFIG } from './CircuitBreaker';
import {
  ActionGoalError,
  connectAbortReason,
  DiscoveryUnavailableError,
  ParameterServiceError,
  ProtocolMismatchError,
  validateBackgroundIntervalMs,
  validateCallServiceTimeoutMs,
} from './errors';
import { abandonSocket } from './abandonSocket';
import { isZenohCloseFrame } from './zenoh/transport';
import { GoalSettlement } from './actionGoal';
import { KeyedListenerSets, ListenerSet } from './listeners';
import { DiscoveryStateHolder, type DiscoveryList } from './discoveryState';
import { withSource } from './topicSource';
import { connectAfterDisconnect } from './connectAfterDisconnect';
import * as parameters from './parameters';
import type { ParameterPort } from './parameters';
import { readActionType, type ActionTypePort } from './rosbridgeActionType';
import { FragmentAssembler } from './rosbridgeFragments';
import { ControlOutbox } from './ControlOutbox';
import { FirstMessageWait, waitBeforeClose, type ClosingPort } from './messageWaits';
import { PendingCalls } from './PendingCalls';
import { LatencyProbe, type LatencyProbeAttempt } from './LatencyProbe';
import { isRosapiRefusal, RosapiName, type RosapiCall } from './RosapiName';
import { ReconnectCycle } from './ReconnectCycle';
import { getMaxLagMs, setModeGetter } from './EventLoopMonitor';
import { matchesSchema } from './schemaName';
import { rawTypesDefinition, toSchemaDefinition } from './schemaDefinition';
import { SchemaSources } from './schemaSources';
import { schemaToTemplate } from './schemaToTemplate';
import {
  type BandwidthTracker,
  buildEffectivePresets,
  createBandwidthTracker,
  effectiveMinInterval,
  getTrackerBucketLabel,
  recordBytes,
  setTrackerToDeepest,
} from './SubscriptionBandwidth';
import { safeLogger } from './safeLogger';
import { socketErrorText } from './socketErrorText';

// Module-level decoder singleton — see the FoxgloveClient comment for the
// rationale; same reasoning for the rosbridge binary-frame path.
const TEXT_DECODER = new TextDecoder();

const CONNECTION_TIMEOUT_MS = 10_000;
const SERVICE_CALL_TIMEOUT_MS = 30_000;

/**
 * How long an intentional `disconnect()` keeps the connection after the server
 * answered the teardown fence.
 *
 * `rosbridge_server` works through a connection's ops one at a time, in the
 * order they arrived, on one thread, and on close it discards every op it has
 * not reached yet (`IncomingQueue.finish()` in 2.7.1). So what the consumer
 * wrote last before `disconnect()` -- an E-Stop's goal cancels, the drain's
 * zero Twist -- is lost whenever the close arrives while slower ops are still
 * queued in front of it. The last instruction the robot then holds is "keep
 * moving".
 *
 * No fixed wait covers that: the time needed is the server's backlog, not the
 * network. Up to 0.1.16-rc.2 it was 20 ms (ADR 0023); a subscription teardown
 * in front of the cancels outran it 4 of 15 times on the Docker fixture, and
 * 10 of 10 on a fifth of a CPU, where even 200 ms lost 1 of 10 (measured
 * 2026-10-13 against rosbridge 2.7.1, after a device test lost an E-Stop's
 * cancel on 0.1.16-rc.2).
 *
 * The close now waits for the answer to one `/rosapi/get_time` call written
 * behind everything else: the server only answers it once its queue reaches
 * the call, so the answer proves every op in front was taken off the queue
 * (ADR 0026).
 *
 * The cap is for a fence that is never answered (a `services_glob` blocking
 * `/rosapi/get_time`, a link that died without the socket noticing), where the
 * close falls back to what it did before the fence. It is deliberately not
 * configurable: a consumer cannot know the server's backlog any better.
 *
 * The cap is `CLOSE_ANSWER_LIMIT_MS` in `messageWaits.ts`, which runs the wait
 * for this client and the Foxglove one (ADR 0042). No time is added after the
 * answer here: rosbridge keeps a publisher for 10 s after its client left, so
 * what it took off its queue is delivered (0 of 200 lost).
 */
const CLOSE_QUIET_MS = 0;

/**
 * The wire timeout on each `rosapi` question of a topic-endpoints lookup.
 * rosbridge's own service timeout is 5 s, and under node churn the lab saw
 * answers take longer than that; a question that slow ends the lookup rather
 * than holding it (ADR 0025 decision 6).
 */
const ROSAPI_LOOKUP_TIMEOUT_MS = 5_000;

/**
 * How long `getActionType` waits for a call to be refused. rosbridge refuses
 * within milliseconds, and an allow list that silences the call never does.
 */
const ACTION_TYPE_CALL_TIMEOUT_MS = 5_000;

/**
 * How long after a rosapi refusal the confirming `/rosapi/get_time` ask goes
 * out (ADR 0034 decision 5). A dead rosapi refuses every time; a busy one that
 * missed rosbridge's 1.0 s readiness wait answers on the second ask.
 */
const ROSAPI_CONFIRM_DELAY_MS = 2_000;

/**
 * Whether a failed answer is rosbridge's own "Timeout exceeded while waiting
 * for service response": the bridge stopped waiting, the service said nothing.
 */
function isRosbridgeTimeout(errorMessage: string): boolean {
  return errorMessage.includes('Timeout exceeded while waiting for service response');
}

/** An error's message, or the thrown value as text. */
function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** What the ask that confirms a rosapi refusal found; see `rosapiVerdict`. */
type RosapiVerdict = 'gone' | 'answered' | 'unsettled';

/** One `rosapi` question of a lookup the app asked for. */
type RosapiAsk = (
  call: RosapiCall,
  args: Record<string, unknown>,
) => Promise<Record<string, unknown>>;

/**
 * Ask about each entry in `answer`, publishers then subscribers, one question
 * at a time, filling each side as it is answered. A topic the robot does not
 * list has no endpoint on either side and is not asked about. A failed
 * question throws, leaving every side not yet answered as not known.
 */
async function fillEndpoints(
  answer: TopicEndpoints[],
  known: ReadonlySet<string>,
  bridgeIds: ReadonlySet<string>,
  ask: RosapiAsk,
): Promise<void> {
  for (const entry of answer) {
    if (!known.has(entry.topic)) {
      entry.publishers = [];
      entry.subscribers = [];
      continue;
    }
    const pubs = await ask('publishers', { topic: entry.topic });
    entry.publishers = withoutBridge(stringList(pubs.publishers), bridgeIds);
    const subs = await ask('subscribers', { topic: entry.topic });
    entry.subscribers = withoutBridge(stringList(subs.subscribers), bridgeIds);
  }
}

/** A `publish` frame, ready for the socket. */
interface PublishFrame extends Record<string, unknown> {
  op: 'publish';
  topic: string;
  type: string;
  msg: Record<string, unknown>;
}

/** A publish kept back by the first-message wait. */
interface WaitingPublish {
  payload: PublishFrame;
  options: PublishOptions | undefined;
}

/** A `call_service` frame without its `op`, which `issueServiceCall` adds. */
interface ServiceCallFrame {
  id: string;
  service: string;
  args: Record<string, unknown>;
  /** Seconds, as the protocol has it. */
  timeout?: number;
}

/**
 * The delivery policy a rosbridge `subscribe` frame asks the server to apply,
 * before anything reaches this client.
 *
 * `throttleRateMs` is the minimum interval between sends; `queueLength` is the
 * depth of the server's per-subscription buffer. `{0, 0}` is the server's own
 * resting default: unthrottled, unbuffered, deliver everything.
 */
interface WireSubscribePolicy {
  throttleRateMs: number;
  queueLength: number;
}

/** The server's resting default: gate nothing, buffer nothing (ADR 0008). */
const OPEN_WIRE_POLICY: WireSubscribePolicy = { throttleRateMs: 0, queueLength: 0 };

/**
 * Derive one consumer's wire policy from the cap it asked for (ADR 0008).
 *
 * A capped subscription asks the server to gate at the same rate the client
 * would gate at anyway, with a one-deep latest-wins queue, so the cap costs
 * radio bandwidth rather than only JS-thread time. An uncapped subscription
 * carries the server's baseline: a consumer who declined a cap gets the rate
 * it declined to bound.
 *
 * Every published version through 0.1.10 hardcoded `100/1` here, which bounded
 * every rosbridge subscription near 10 Hz no matter what `maxFrequency` said,
 * and made `{ maxFrequency: 0, disableAdaptive: true }` -- the documented
 * spelling of "deliver every message, gate nothing" -- untrue on the wire.
 *
 * @param userMinIntervalMs The consumer's cap as a minimum interval, or
 *   `undefined` when it set no cap.
 */
function deriveWirePolicy(userMinIntervalMs: number | undefined): WireSubscribePolicy {
  if (userMinIntervalMs === undefined) return OPEN_WIRE_POLICY;
  return { throttleRateMs: Math.floor(userMinIntervalMs), queueLength: 1 };
}

/**
 * Merge every live consumer's derived policy into the one policy the shared
 * wire subscription carries: the componentwise minimum, so the loosest
 * consumer wins (ADR 0008).
 *
 * One wire subscription serves every callback on a topic, so a policy strict
 * enough for one consumer would silently gate the others. Taking the minimum
 * implements client-side the same pooling rule rosbridge documents for
 * multiple same-connection subscriptions to one topic. An empty callback set
 * cannot happen on a live subscription (the last removal tears it down), and
 * resolves to the baseline rather than to `Infinity`.
 */
function mergeWirePolicy(
  callbacks: Map<(msg: RosMessage) => void, RosbridgeCallbackEntry>,
): WireSubscribePolicy {
  let throttleRateMs = Infinity;
  let queueLength = Infinity;
  for (const entry of callbacks.values()) {
    const policy = deriveWirePolicy(entry.userMinIntervalMs);
    throttleRateMs = Math.min(throttleRateMs, policy.throttleRateMs);
    queueLength = Math.min(queueLength, policy.queueLength);
  }
  if (!Number.isFinite(throttleRateMs)) return OPEN_WIRE_POLICY;
  return { throttleRateMs, queueLength };
}

/** True when two wire policies would put the same values on the wire. */
function sameWirePolicy(a: WireSubscribePolicy, b: WireSubscribePolicy): boolean {
  return a.throttleRateMs === b.throttleRateMs && a.queueLength === b.queueLength;
}

/**
 * How much later than a caller's wire `timeout` the local backstop fires. A
 * bridge that reaches its own deadline replies with a reasoned failure frame,
 * measured landing 20-40 ms late on loopback and arbitrarily later over a
 * real link; a local timer racing the same deadline would win and eat that
 * reason. The backstop exists only for the frame that never comes at all
 * (`services_glob` drops the call before name resolution, answering nothing).
 */
const SERVICE_CALL_BACKSTOP_MARGIN_MS = 1_000;

/**
 * On (re)connect, the first `/rosapi/topics` can come back empty if the host
 * has not re-attached the robot yet (e.g. a relay or sim that drops the host
 * and re-attaches a different robot). Rather than stick an empty list, retry a
 * bounded number of times with a short delay before accepting an empty result.
 */
const TOPICS_REDISCOVERY_ATTEMPTS = 5;
const TOPICS_REDISCOVERY_RETRY_MS = 600;

/**
 * Gaps between the topic re-reads made while a subscription waits without a
 * type (ADR 0038): rosbridge refuses such a subscribe to a topic it has not
 * seen and never retries it, so the client repairs it when a read lists the
 * topic. Five reads over 31 s, about one poll interval, then the ordinary
 * poll takes over.
 */
const WAITING_REREAD_GAPS_MS = [1_000, 2_000, 4_000, 8_000, 16_000] as const;

/**
 * Default cadence for the two background timers this client runs: the
 * discovery refresh (topics + services) and the idle latency probe. Both are
 * overridable per client via `ProtocolClientOptions.discoveryRefreshMs` and
 * `latencyProbeMs`, and both are separately disableable with `0` (ADR 0015).
 */
const DEFAULT_BACKGROUND_INTERVAL_MS = 30_000;

// Per-callback subscription state. `dispatchMode` and the deferred-drain
// fields below it are only exercised by `latest-only` subscribers. rosbridge
// frames are JSON text, so a `latest-only` callback stashes the raw,
// unparsed string (immutable, so the stash is copy-free) and parses only the
// survivor on drain.
interface RosbridgeCallbackEntry {
  userMinIntervalMs: number | undefined;
  disableAdaptive: boolean;
  lastDeliveredAt: number;
  dispatchMode: 'immediate' | 'latest-only';
  // `schemaName` is captured at stash time rather than read at drain time: it
  // describes the topic as typed when the bytes arrived, and discovery can
  // re-type a topic (the 0.1.7 self-heal re-subscribes with a corrected type)
  // while the drain is armed. Trailing delivery makes that window as long as
  // the throttle interval. Foxglove has the same rule, with encoding too.
  pending: { raw: string; receivedAt: number; schemaName: string } | null;
  drainTimer: ReturnType<typeof setTimeout> | null;
}

/**
 * A fresh `RosbridgeCallbackEntry` for a newly registered `onMessage`, from
 * its subscribe options.
 */
function newCallbackEntry(options: SubscribeOptions | undefined): RosbridgeCallbackEntry {
  return {
    userMinIntervalMs:
      options?.maxFrequency && options.maxFrequency > 0 ? 1000 / options.maxFrequency : undefined,
    disableAdaptive: options?.disableAdaptive ?? false,
    lastDeliveredAt: 0,
    dispatchMode: options?.dispatchMode ?? 'immediate',
    pending: null,
    drainTimer: null,
  };
}

export class RosbridgeClient implements IProtocolClient {
  private readonly onLatency: ((rttMs: number) => void) | undefined;
  private readonly logger: ProtocolLogger;
  /** Definitions the library holds, read where rosapi has none to give. */
  private readonly schemaSources: SchemaSources;
  private readonly getThrottleMode: () => ThrottleMode;
  private readonly presets: Record<ThrottleMode, BucketDef[]>;

  private ws: WebSocket | null = null;
  private url = '';
  private status: ConnectionStatus = 'disconnected';
  private statusListeners = new ListenerSet<ConnectionStatus>(
    (err) => this.logger.error('[RosbridgeClient] Status listener error:', err),
    'latest',
  );
  private logListeners = new ListenerSet<string>(
    (err) => this.logger.error('[RosbridgeClient] Log listener error:', err),
    'every',
  );
  private topicsListeners = new ListenerSet<TopicInfo[]>(
    (err) => this.logger.error('[RosbridgeClient] Topics listener error:', err),
    'latest',
  );
  private servicesListeners = new ListenerSet<ServiceInfo[]>(
    (err) => this.logger.error('[RosbridgeClient] Services listener error:', err),
    'latest',
  );
  private availableServices: ServiceInfo[] = [];
  private servicesPollTimer: ReturnType<typeof setInterval> | null = null;
  private topicsPollTimer: ReturnType<typeof setInterval> | null = null;
  private waitingRereadTimer: ReturnType<typeof setTimeout> | null = null;
  // Bumped on every stop or restart of the waiting re-reads, so a read that
  // settles afterwards does not arm a second schedule beside the new one.
  private waitingRereadGeneration = 0;
  // A schedule read is waiting on rosapi, and whether a restart came in
  // meanwhile; the restart then starts over when that read settles.
  private waitingRereadInFlight = false;
  private waitingRereadRestart = false;

  private readonly discoveryRefreshMs: number;
  private readonly latencyProbe: LatencyProbe;
  private readonly readTopicEndpoints: boolean;
  private readonly endpointLookups = new LookupGate<TopicEndpoints[]>();

  constructor(options?: ProtocolClientOptions) {
    // Refuse a dangerous cadence before anything is wired up: these timers
    // call services on the robot, so the value must never reach a setInterval.
    validateBackgroundIntervalMs('discoveryRefreshMs', options?.discoveryRefreshMs);
    validateBackgroundIntervalMs('latencyProbeMs', options?.latencyProbeMs);
    // Throws on a reconnect limit it cannot honour (ADR 0035). The logger is
    // read through closures: it is set below.
    this.reconnect = new ReconnectCycle({
      name: 'RosbridgeClient',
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
    this.discoveryRefreshMs = options?.discoveryRefreshMs ?? DEFAULT_BACKGROUND_INTERVAL_MS;
    this.latencyProbe = new LatencyProbe({
      intervalMs: options?.latencyProbeMs ?? DEFAULT_BACKGROUND_INTERVAL_MS,
      label: 'via /rosapi/get_time',
      silenceHint: 'a restrictive services_glob dropped the call',
      send: (attempt) => this.sendLatencyProbe(attempt),
      log: (line) => this.log(line),
    });
    this.readTopicEndpoints = options?.readTopicEndpoints ?? false;
    this.onLatency = options?.onLatency;
    this.logger = safeLogger(options?.logger);
    this.schemaSources = new SchemaSources(options?.schemaTexts, (line) => this.logger.warn(line));
    this.getThrottleMode = options?.getThrottleMode ?? (() => 'auto');
    this.presets = buildEffectivePresets(options?.presetOverrides, this.logger);
    // Wire the EventLoopMonitor's mode getter from our own throttle-mode
    // option so consumers never need to know that setter exists.
    setModeGetter(this.getThrottleMode);
  }

  private activeSubscriptions = new Map<
    string,
    {
      schemaName: string;
      callbacks: Map<(msg: RosMessage) => void, RosbridgeCallbackEntry>;
      bandwidth: BandwidthTracker;
      breaker: CircuitBreaker;
      isPaused: boolean;
      // The merged policy currently on the wire for this topic: the loosest
      // among every live callback's own derivation. Stored rather than
      // recomputed at send time so a change can be detected, and so every
      // re-send path carries the same values.
      wirePolicy: WireSubscribePolicy;
      // Establishment at the bridge is not yet confirmable: the subscribe
      // frame went out typeless, and a rejected subscribe is invisible (rosout
      // ERROR server-side, no `status` op). Cleared when a typed subscribe is
      // sent (type known at creation, hinted, or adopted by the self-heal) or
      // when delivery is observed on the typeless frame.
      pending: boolean;
    }
  >();
  private breakerListeners = new KeyedListenerSets<string, CircuitBreakerState>(
    (err) => this.logger.error('[RosbridgeClient] Breaker listener error:', err),
    'every',
  );

  /** Topics this client advertised, each with the type it advertised (ADR 0039). */
  private advertisedTopics = new Map<string, string>();
  /**
   * Topics the app unadvertised while their first message still waits: the
   * frame is written behind that message. Publishing takes a topic back.
   */
  private leavingTopics = new Set<string>();
  /** What was published on topics announced less than 150 ms ago (ADR 0042). */
  private readonly firstMessages = new FirstMessageWait<WaitingPublish>((topic, messages) => {
    messages.forEach(({ payload, options }, i) => {
      this.sendWaitedLogged(topic, () => this.sendPublish(payload, i === 0 ? undefined : options));
    });
    if (this.leavingTopics.has(topic)) this.retireTopic(topic);
  });

  // Control-priority outbox, flushed at the top of every incoming message.
  private readonly controlOutbox = new ControlOutbox<PublishFrame>({
    keyOf: (e) => e.topic,
    // No socket short-circuits before the global is read: a flush timer can
    // fire after teardown in a runtime whose global WebSocket is gone.
    isOpen: () => !!this.ws && this.ws.readyState === WebSocket.OPEN,
    send: (e) => this.send(e),
    onSendError: (e, err) =>
      this.logger.error(
        `[RosbridgeClient] A pending publish on "${e.topic}" could not be sent: ` +
          (err instanceof Error ? err.message : String(err)),
      ),
  });

  private discoveredTopics: TopicInfo[] = [];
  private topicsRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private lastError: Error | null = null;

  // Joins `fragment` frames back into the frame the server cut up. Connection-
  // scoped: cleared in cleanupConnection().
  private readonly fragments = new FragmentAssembler({
    onDrop: (reason) => this.log(`rosbridge fragments: ${reason}`),
  });

  private pendingServiceCalls = new PendingCalls<
    string,
    {
      resolve: (result: Record<string, unknown>) => void;
      reject: (error: Error) => void;
      // When the request left this client, for the passive latency sample
      // reported when its response is matched (ADR 0015 decision 1). Null for
      // the teardown fence, whose answer waits on everything the server had
      // queued in front of it and so is no latency sample (ADR 0016).
      startedAt: number | null;
      // The service called, so the answer can count as discovery evidence
      // whoever made the call (ADR 0034).
      service: string;
    }
  >();
  private serviceCallCounter = 0;

  private readonly discovery = new DiscoveryStateHolder((err) =>
    this.logger.error('[RosbridgeClient] Discovery state listener error:', err),
  );
  // The confirming `/rosapi/get_time` ask after a refusal (ADR 0034 decision
  // 5): its timer while waiting, then true while the call is in flight. At
  // most one at a time, so refusals arriving meanwhile add nothing.
  private rosapiConfirmTimer: ReturnType<typeof setTimeout> | null = null;
  private rosapiConfirmInFlight = false;
  /** Calls waiting to hear what the confirming ask finds. */
  private readonly verdictWaiters: Array<(verdict: RosapiVerdict) => void> = [];

  /** The name rosapi answers under, for every call the client makes itself. */
  private readonly rosapi = new RosapiName({
    ask: (service) => this.askRosapiName(service),
    onFound: () => this.rosapiFound(),
  });

  // In-flight goal dispatches, keyed by the client-invented op `id` — the
  // only correlation mechanism the wire provides (`action_result` and
  // `action_feedback` carry no goal UUID). Connection-scoped by nature: the
  // per-connection handler server-side owns the goal, so these are rejected
  // as 'disconnected' when the connection ends.
  private pendingActionGoals = new Map<
    string,
    {
      action: string;
      onFeedback: ((feedback: Record<string, unknown>) => void) | undefined;
      /**
       * The handle's two promises (ADR 0012). Ending it removes this entry,
       * so an entry never outlives its goal and a goal never ends without
       * settling acceptance.
       */
      goal: GoalSettlement;
    }
  >();
  private actionGoalCounter = 0;

  // Reconnection, built in the constructor from `options.reconnect`.
  private readonly reconnect: ReconnectCycle;
  private connectionTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
  private intentionalDisconnect = false;
  // Set from the call to disconnect() until the socket is closed. No new
  // command is taken meanwhile (ADR 0042), and a connect() waits for it.
  private disconnecting: Promise<void> | null = null;
  // Counts disconnect() calls, so a connect() parked on `disconnecting` can
  // tell that a later disconnect() cancelled it.
  private disconnectGeneration = 0;
  // Connect-attempt settle functions, held in fields (not only handler
  // closures) so a cancellation can settle the pending attempt from outside
  // the socket callbacks. `pendingConnect` is the promise the current
  // initial connect() caller holds, kept so a library-initiated cancellation
  // can pre-handle it before rejecting (ADR 0003; mirrors FoxgloveClient).
  private connectResolve: (() => void) | null = null;
  private connectReject: ((e: Error) => void) | null = null;
  private pendingConnect: Promise<void> | null = null;

  get isConnected(): boolean {
    return this.status === 'connected';
  }

  getLastError(): Error | null {
    return this.lastError;
  }

  getPublishPermission(): PublishPermission {
    // rosbridge announces no server-wide answer, and the library does not
    // guess from rosapi (ADR 0022).
    return 'unknown';
  }

  // ADR 0037: rosbridge fills "now" with its node clock on arrival.
  private readonly robotClock = new BridgeStampedClock();

  getRobotTimeStatus(): RobotTimeStatus {
    return this.robotClock.status();
  }

  /** Always `undefined`: the bridge does not report its domain. */
  getDomainId(): number | undefined {
    return undefined;
  }

  getLinkBacklogMs(): number | null {
    // JSON frames carry no server timestamp to read a delay from, and the
    // get_time probe is a 30 s round trip, not a per-frame reading (ADR 0028).
    return null;
  }

  get reconnectAttempt(): number {
    return this.reconnect.attempts;
  }

  get maxReconnectAttempts(): number {
    return this.reconnect.maxAttempts;
  }

  // Deliberately not `async`: the caller must receive the exact promise
  // object the library holds in `pendingConnect`, so cancellation can
  // pre-handle it. An async wrapper would be a different promise.
  connect(url: string, options?: ConnectOptions): Promise<void> {
    // A disconnect() still settling has not closed yet; connect once it has,
    // rather than reading 'connected' as done.
    if (this.disconnecting) {
      const generation = this.disconnectGeneration;
      return connectAfterDisconnect(
        this.disconnecting,
        () => this.disconnectGeneration === generation,
        options?.signal,
        () => this.connect(url, options),
      );
    }
    if (this.status === 'connecting' || this.status === 'connected') {
      return Promise.resolve();
    }

    const signal = options?.signal;
    if (signal?.aborted) {
      const rejected = Promise.reject(connectAbortReason(signal));
      rejected.catch(() => {}); // pre-handled cancellation (ADR 0003)
      return rejected;
    }

    const target = url.trim();
    // A connect() to the same address while the automatic reconnect waits
    // takes that attempt's place in the cycle: if it fails, the backoff
    // carries on. Another address starts afresh.
    if (!this.reconnect.waiting || target !== this.url) this.reconnect.end();
    this.url = target;
    this.intentionalDisconnect = false;
    this.lastError = null;

    this.log(`Connecting to rosbridge at ${this.url}...`);
    return this.performConnect(signal);
  }

  async disconnect(): Promise<void> {
    this.intentionalDisconnect = true;
    this.disconnectGeneration++;

    // A disconnect() while a connect attempt is in flight is a cancellation
    // of that attempt: settle the caller's promise instead of orphaning it
    // (pre-ADR-0003 behavior left it pending forever). That is the whole
    // teardown, so nothing is left to close.
    const cancelled = connectAbortReason(undefined, 'Connection attempt cancelled by disconnect()');
    if (this.abortPendingConnect(cancelled)) return;
    // A reconnect waiting for its delay ends here too: no cycle runs after a
    // disconnect(), so reconnectAttempt reads 0, as its TSDoc says.
    this.reconnect.end();

    // Drain pending control-priority publishes BEFORE closing the socket,
    // uncapped: anything a batched drain left behind dies with the socket
    // when the re-armed flush finds it closed, which is the same silent
    // drop one tick later.
    this.controlOutbox.flush('all');

    // A disconnect() already waiting covers this one too: no command is taken
    // once it was called, so nothing was written since.
    if (this.disconnecting) return this.disconnecting;

    // Writing an op is not the same as the robot receiving it. Wait for the
    // server to work through what is queued, the drain and anything the
    // consumer wrote just before it, before the close takes the connection
    // away; see CLOSE_QUIET_MS. The status stays 'connected'
    // meanwhile, so a connect() made now waits on `disconnecting` instead of
    // being a no-op.
    let finished!: () => void;
    const disconnecting = new Promise<void>((resolve) => {
      finished = resolve;
    });
    this.disconnecting = disconnecting;
    // The library's own background calls stop now rather than at the close: a
    // tick during the wait would queue in front of the fence and delay it.
    this.latencyProbe.stop();
    this.stopServicesPoll();
    this.stopTopicsPoll();
    this.stopTopicsRetry();
    this.stopWaitingRereads();
    this.stopRosapiConfirm();
    this.stopActionTypeReads();
    try {
      try {
        if (this.ws) await waitBeforeClose(this.firstMessages, this.closingPort(this.ws));
      } catch (err) {
        // A socket whose send throws still has to close.
        this.logger.warn('[RosbridgeClient] Teardown fence failed; closing anyway:', err);
      }
      this.cleanup();
      this.setStatus('disconnected');
    } finally {
      if (this.disconnecting === disconnecting) this.disconnecting = null;
      finished();
    }
  }

  /**
   * How this client closes on the server's answers: one `/rosapi/get_time`
   * call behind everything else, so what was just written is processed rather
   * than discarded (ADR 0026). While a first message waits, the same call is
   * repeated to time that wait (ADR 0042 decision 5).
   *
   * Any answer releases the close, a failure frame included: a server without
   * rosapi answers "does not exist" only once its queue reaches the call, so
   * the frame proves the same thing. The call is the latency probe's own, but
   * its answer is no latency sample (ADR 0016), and it never reaches the
   * consumer.
   *
   * What the answer proves is that the server took every earlier op off its
   * queue. A `call_service` taken off it runs in a thread of its own, which
   * rosbridge 2.7.1's close does not stop (its `CallService` has no teardown),
   * so a cancel taken off the queue still reaches the action server.
   *
   * The status stays 'connected' during the wait, and a second `disconnect()`
   * joins this one. The app's commands are refused meanwhile, so nothing of
   * its own is written behind the fence.
   *
   * Scoped to `disconnect()`. Every other path into `cleanup()` is either a
   * socket that is already gone (an involuntary close, an error) or an attempt
   * that never connected (an abort), and delaying those would only slow a
   * reconnect down. Within `disconnect()` it runs whether or not anything was
   * written (ADR 0023). A socket that closes under the fence ends the wait:
   * `cleanupConnection()` settles every pending call, this one too.
   *
   * Messages arriving during the wait are still delivered: the subscriptions
   * are torn down by `cleanupConnection()` after the wait, not before, so the
   * window behaves like any other moment on a live connection rather than
   * introducing a half-closed state.
   */
  private closingPort(socket: WebSocket): ClosingPort {
    return {
      isOpen: () => this.ws === socket && socket.readyState === WebSocket.OPEN,
      canAsk: () => true,
      ask: (limitMs) => this.sendFence(limitMs),
      announceDue: () => {}, // every advertise is written at once here
      writeQueued: () => this.controlOutbox.flush('all'),
      quietMs: CLOSE_QUIET_MS,
    };
  }

  /**
   * Whether the app may still send: connected, and `disconnect()` not called.
   * The status stays `'connected'` while a `disconnect()` waits, so every
   * public command asks this and not the status (ADR 0042 decision 7).
   */
  private takesCommands(): boolean {
    return this.ws !== null && this.status === 'connected' && !this.disconnecting;
  }

  /** Write one fence and resolve true on its answer, false at `timeoutMs`. */
  private sendFence(timeoutMs: number): Promise<boolean> {
    const id = `teardown_fence:${++this.serviceCallCounter}`;
    const service = this.rosapi.service('get_time');
    return new Promise((resolve) => {
      // Any answer counts, a failure frame or the close included.
      this.issueServiceCall({ id, service, args: {} }, timeoutMs, null, {
        resolve: () => resolve(true),
        reject: () => resolve(true),
        onTimeout: () => resolve(false),
      });
    });
  }

  /**
   * Settle the in-flight connect attempt as cancelled: close the socket,
   * clear all attempt state, and reject the caller's promise with `reason`.
   * Returns false when no attempt is pending. An abort is not an error:
   * `lastError` stays untouched, status lands on 'disconnected', and no
   * reconnect is scheduled. A listener may connect() on that status, so the
   * caller must touch nothing of the connection after a true.
   */
  private abortPendingConnect(reason: unknown): boolean {
    const reject = this.connectReject;
    if (!reject) return false;
    this.connectResolve = null;
    this.connectReject = null;
    this.pendingConnect?.catch(() => {}); // pre-handled cancellation (ADR 0003)
    this.pendingConnect = null;
    this.cleanup();
    // cleanup() cancelled any pending reconnect: the cycle is over.
    this.reconnect.end();
    this.setStatus('disconnected');
    reject(reason as Error);
    return true;
  }

  async getAvailableTopics(): Promise<TopicInfo[]> {
    if (!this.ws || !this.isConnected) {
      return this.topicsWithSource();
    }

    try {
      const result = await this.callRosapi('topics', {});
      this.applyTopicsRead(this.topicsResultToInfos(result));
      return this.topicsWithSource();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log(`Failed to get topics via rosapi: ${msg}`);
      return this.topicsWithSource();
    }
  }

  /**
   * The discovered topics as handed out, marked from what this client
   * advertises now (ADR 0029). A poll whose names and types did not move keeps
   * the cached list, so a `source` stored in it would go stale.
   */
  private topicsWithSource(): TopicInfo[] {
    return withSource(this.discoveredTopics, this.advertisedTopics);
  }

  getTopicEndpoints(topics?: readonly string[]): Promise<TopicEndpoints[]> {
    const socket = this.ws;
    if (!socket || !this.isConnected) return Promise.reject(new Error('Not connected'));
    const named = topics ? distinctTopics(topics) : null;
    if (!this.readTopicEndpoints) {
      const all = named ?? this.discoveredTopics.map((t) => t.topic).sort();
      return Promise.resolve(notKnown(all));
    }
    const key = named ? JSON.stringify(named) : '*';
    // The socket is taken now, not when the gate starts the lookup: a call
    // queued behind one on a connection that ends must reject, never answer
    // from the next connection.
    return this.endpointLookups.run(key, () => this.lookUpTopicEndpoints(named, socket));
  }

  /**
   * One careful `rosapi` lookup (ADR 0025 decision 6, amended 2026-10-14).
   *
   * Every `/rosapi/publishers` and `/rosapi/subscribers` call walks every node
   * on the robot with no guard, and a node exiting mid-walk kills `rosapi` for
   * good. The client cannot close that window, only keep it small: one call in
   * flight, a timeout on each, nothing asked about a topic the robot does not
   * list, and the lookup ends at the first failure, since each further call is
   * one more chance to hit the crash (or the bridge freeze the lab saw under
   * the same load). `node_details` is never called: it kills `rosapi` on any
   * node it does not list.
   */
  private async lookUpTopicEndpoints(
    named: string[] | null,
    socket: WebSocket,
  ): Promise<TopicEndpoints[]> {
    if (!this.isOn(socket)) throw new Error('Not connected');
    const ask = this.rosapiAsker(socket);

    const listed = await this.lookupStep(socket, '/rosapi/topics', async () =>
      this.topicsResultToInfos(await ask('topics', {})),
    );
    if (!listed) return notKnown(named ?? this.discoveredTopics.map((t) => t.topic).sort());
    const answer = notKnown(named ?? listed.map((t) => t.topic).sort());

    const bridgeIds = await this.lookupStep(socket, 'naming the bridge', () =>
      this.rosbridgeNodeIds(listed, ask),
    );
    if (!bridgeIds || bridgeIds.size === 0) return answer;

    await this.lookupStep(socket, 'a rosapi question', () =>
      fillEndpoints(answer, new Set(listed.map((t) => t.topic)), bridgeIds, ask),
    );
    return answer;
  }

  /**
   * A `callRosapi` for one lookup's questions, with the lookup's timeout. A
   * lookup whose connection ended or changed discards what it learned and
   * rejects with "Not connected", whatever the call in flight answered.
   */
  private rosapiAsker(socket: WebSocket | null): RosapiAsk {
    const ensureSameConnection = (): void => {
      if (!this.isOn(socket)) throw new Error('Not connected');
    };
    return async (call, args) => {
      ensureSameConnection();
      const result = await this.callRosapi(
        call,
        args,
        { timeoutMs: ROSAPI_LOOKUP_TIMEOUT_MS },
        false,
      ).catch((err: unknown) => {
        ensureSameConnection();
        throw err;
      });
      ensureSameConnection();
      return result;
    };
  }

  private isOn(socket: WebSocket | null): boolean {
    return socket !== null && this.ws === socket && this.isConnected;
  }

  /**
   * Run one step of a lookup. A failed question ends the lookup: the step
   * gives `null` and what it would have answered stays not known. A changed
   * connection rejects instead.
   */
  private async lookupStep<T>(
    socket: WebSocket | null,
    what: string,
    step: () => Promise<T>,
  ): Promise<T | null> {
    try {
      return await step();
    } catch (err) {
      if (!this.isOn(socket)) throw err;
      this.log(`Topic endpoints: ${what} failed (${errorText(err)}); the rest is not known.`);
      return null;
    }
  }

  /**
   * The bridge's own node ids: the publishers of its `client_count` topic,
   * which follows the bridge's namespace. With no such topic there is no
   * evidence of its name, the set is empty, and the bridge is never guessed
   * (ADR 0025 decision 5).
   */
  private async rosbridgeNodeIds(listed: TopicInfo[], ask: RosapiAsk): Promise<Set<string>> {
    const counters = listed.filter(
      (t) =>
        (t.topic === '/client_count' || t.topic.endsWith('/client_count')) &&
        matchesSchema(t.schemaName, 'std_msgs/msg/Int32'),
    );
    if (counters.length === 0) {
      this.log('Topic endpoints: no client_count topic names the bridge; answering not known.');
    }
    const ids = new Set<string>();
    for (const counter of counters) {
      const result = await ask('publishers', { topic: counter.topic });
      for (const id of stringList(result.publishers)) ids.add(id);
    }
    return ids;
  }

  /** Map a `/rosapi/topics` service result into the discovered-topic shape. */
  private topicsResultToInfos(result: Record<string, unknown>): TopicInfo[] {
    const names: string[] = (result.topics as string[]) ?? [];
    const types: string[] = (result.types as string[]) ?? [];
    const topics: TopicInfo[] = [];
    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      if (!name) continue;
      topics.push({
        topic: name,
        schemaName: types[i] ?? '',
        encoding: 'json',
      });
    }
    return topics;
  }

  /**
   * Apply a topics read: replace the discovered-topic set, mark topics
   * available (ADR 0034), and fire `onTopicsChange` only when the set actually
   * changed (by topic name + type), mirroring the services-poll diff. Keeps
   * reconnect / mid-session re-discovery quiet when nothing moved. The order
   * is list, then state, then listeners, as in `discoverServices`, so either
   * kind of listener reads both the new list and the new state.
   */
  private applyTopicsRead(next: TopicInfo[]): void {
    const key = (list: TopicInfo[]): string =>
      list
        .map((t) => `${t.topic}::${t.schemaName}`)
        .sort()
        .join('|');
    const changed = key(this.discoveredTopics) !== key(next);
    if (changed) {
      this.discoveredTopics = next;
      this.log(`Discovered ${next.length} topics.`);
      // Repair before notifying, so a listener that inspects or subscribes from
      // its `onTopicsChange` handler observes an already-consistent client.
      this.resubscribeNewlyTypedTopics();
    }
    this.markListRead('topics');
    // A discovery state listener may have disconnected.
    if (changed && this.isConnected) this.notifyTopicsChanged();
  }

  /**
   * Re-issue the subscribe frame for any subscription whose recorded message
   * type disagrees with what topic discovery now reports — because it was
   * unknown when the subscription was created, or because a consumer-supplied
   * `SubscribeOptions.schemaName` turns out wrong. Discovery always wins.
   *
   * `subscribe()` resolves the type once, from `discoveredTopics` (or the
   * consumer's hint) as it stands at the moment of the call, and stores it as
   * the subscription's `schemaName`. A topic with no publisher yet is absent
   * from that set, so an unhinted subscription is recorded with an empty
   * `schemaName` and its frame goes out without a `type` (see
   * `buildSubscribeFrame`). A stock `rosbridge_server` cannot infer the type
   * of a topic nothing advertises: it logs a rosout ERROR and never
   * establishes the subscription, which then stays dead for the life of the
   * connection. Nothing else revisits it, and a consumer cannot repair it
   * either, since a second `subscribe()` for the same topic only appends a
   * callback to the dead entry.
   *
   * So the moment discovery learns (or corrects) the type, adopt it and
   * re-subscribe. The repair has two shapes, matching how the server treats
   * type conflicts (each wire-verified against a stock bridge):
   *
   * - **Recorded type empty:** a bare typed re-subscribe. The server keys a
   *   subscription by client and topic and updates it in place when the types
   *   don't conflict; no preceding `unsubscribe`, so a typeless-but-flowing
   *   subscription (live publisher, server resolved the type itself) never
   *   loses delivery to the repair.
   * - **Recorded type differs from discovered:** `unsubscribe`, then the
   *   typed re-subscribe. The server rejects any subscribe whose type
   *   conflicts with the topic's established type — where "established" is
   *   the live graph's type or the server's own wrong-typed registration —
   *   silently (rosout ERROR, no `status` op), so a bare corrective frame
   *   would bounce off a wrong-typed registration. Only `unsubscribe` clears
   *   it, and the `unsubscribe` is accepted and harmless in the states where
   *   the wrong-typed subscribe itself was rejected and registered nothing.
   *
   * "Differs" is judged kind-agnostically (`matchesSchema`): the 2-part ROS 1
   * spelling is an accepted alias on the wire, so `std_msgs/String` recorded
   * against `std_msgs/msg/String` discovered is a healthy subscription, not a
   * wrong one — the canonical discovered spelling is adopted silently and no
   * frame is sent.
   *
   * Three properties hold:
   *
   * - **One-shot per divergence.** Adopting the discovered `schemaName` is
   *   what makes the subscription ineligible on the next pass, so a topic is
   *   re-subscribed at most once per discovered type, no matter how often the
   *   topic set changes afterwards.
   * - **Healthy subscriptions are never re-sent.** A subscription whose
   *   recorded type matches discovery is skipped, so no duplicate frame is
   *   emitted for it.
   * - **A paused subscription stays off the wire.** Its type is still
   *   adopted, because the breaker replays
   *   `buildSubscribeFrame(topic, sub.schemaName)` when it reopens, and that
   *   replay must carry the real type. But sending here would undo the
   *   `unsubscribe` the breaker just issued to shed load.
   */
  private resubscribeNewlyTypedTopics(): void {
    for (const [topic, sub] of this.activeSubscriptions) {
      const discovered = this.discoveredTopics.find((t) => t.topic === topic)?.schemaName;
      if (!discovered) continue;

      if (sub.schemaName && matchesSchema(sub.schemaName, discovered)) {
        // Same type; adopt the canonical discovered spelling for delivered
        // messages and the breaker's half-open replay. Nothing to send.
        sub.schemaName = discovered;
        continue;
      }

      const recordedDiffers = sub.schemaName !== '';
      sub.schemaName = discovered;
      // A typed subscribe confirms establishment (a paused subscription's
      // breaker replays the typed frame when it reopens, same confirmation).
      sub.pending = false;
      if (sub.isPaused) continue;

      if (recordedDiffers) this.send({ op: 'unsubscribe', topic });
      this.send(this.buildSubscribeFrame(topic, discovered));
      this.log(`Re-subscribed to "${topic}" with discovered type ${discovered}`);
    }
  }

  /**
   * Re-discover topics on (re)connect. The first result after a reconnect can
   * come back empty if the host has not re-attached the robot yet (e.g. a relay
   * or sim that drops the host and re-attaches a different robot); retry a
   * bounded number of times before accepting an empty set, so the list, empty
   * since the drop, fills as soon as the robot is back rather than at the
   * first topics-poll tick. Mid-session re-discovery is a separate
   * declared job, {@link startTopicsPoll}.
   */
  private rediscoverTopics(attemptsLeft: number): void {
    if (!this.ws || !this.isConnected) return;
    this.readRosapiList('topics')
      .then((result) => {
        if (!this.isConnected) return;
        const next = this.topicsResultToInfos(result);
        if (next.length === 0 && attemptsLeft > 0) {
          this.scheduleTopicsRetry(attemptsLeft);
          return;
        }
        this.applyTopicsRead(next);
      })
      .catch(() => {
        if (this.isConnected && attemptsLeft > 0) this.scheduleTopicsRetry(attemptsLeft);
      });
  }

  private scheduleTopicsRetry(attemptsLeft: number): void {
    if (this.topicsRetryTimer) return;
    this.topicsRetryTimer = setTimeout(() => {
      this.topicsRetryTimer = null;
      this.rediscoverTopics(attemptsLeft - 1);
    }, TOPICS_REDISCOVERY_RETRY_MS);
  }

  private stopTopicsRetry(): void {
    if (this.topicsRetryTimer) {
      clearTimeout(this.topicsRetryTimer);
      this.topicsRetryTimer = null;
    }
  }

  getSchemaTemplate(schemaName: string): Record<string, unknown> | null {
    // Only the definitions the library holds: a supplied schema text or the
    // bundle. The robot's own text comes through an async rosapi call this
    // synchronous method cannot wait for (getSchemaDefinition can), and the
    // type-detail services stop rosapi_node on a bounded field (ADR 0032).
    const local = this.schemaSources.local(schemaName);
    return local ? schemaToTemplate(local.defs) : null;
  }

  async getSchemaDefinition(schemaName: string): Promise<SchemaDefinition | null> {
    // `topics_and_raw_types` describes message types only, so a service or
    // action type the library holds is answered from it with no call, and a
    // name whose kind is not `msg` is not worth one. For a message type the
    // robot's text comes first and the library's own only after it (ADR 0030
    // amendment 7.1). Never the type-detail services: they stop rosapi_node
    // on a bounded field (ADR 0032).
    const local = this.schemaSources.local(schemaName);
    const fromLocal = (): SchemaDefinition | null =>
      local ? toSchemaDefinition(local.defs, local.name) : null;
    if (local && local.kind !== 'msg') return fromLocal();
    const parts = schemaName.split('/');
    if (parts.length === 3 && parts[1] !== 'msg') return null;
    if (!this.ws || !this.isConnected) return fromLocal();
    try {
      // Asked like the other rosapi lookups: their timeout, no latency sample
      // (the answer waits on reading files on the robot, ADR 0016), and an
      // answer from a connection that has since changed is dropped.
      const ask = this.rosapiAsker(this.ws);
      const robot = rawTypesDefinition(await ask('topics_and_raw_types', {}), schemaName);
      return robot ?? fromLocal();
    } catch {
      return fromLocal();
    }
  }

  subscribe(
    topic: string,
    onMessage: (msg: RosMessage) => void,
    options?: SubscribeOptions,
  ): () => void {
    if (!this.ws || this.status !== 'connected') {
      this.logger.warn(`[RosbridgeClient] subscribe("${topic}") ignored: client is not connected.`);
      return () => {};
    }

    const existing = this.activeSubscriptions.get(topic);
    if (existing) {
      existing.callbacks.set(onMessage, newCallbackEntry(options));
      // A joining consumer can only loosen the shared policy, and it has to
      // reach the wire: the topic's existing subscription was established
      // under whatever the previous consumers asked for.
      this.syncWirePolicy(topic);
      // A further consumer of a topic still waiting for its type waits too:
      // restart the re-reads, which may have ended (ADR 0038 decision 1).
      if (existing.pending && !existing.schemaName) this.startWaitingRereads();
      return this.unsubscribeClosure(topic, onMessage);
    }

    // Discovery wins over the consumer's hint; the hint is trusted only while
    // discovery is silent; a topic discovery lists with an empty type counts
    // as silent. A hint that turns out wrong is converged by the discovery
    // self-heal (see resubscribeNewlyTypedTopics).
    const topicInfo = this.discoveredTopics.find((t) => t.topic === topic);
    const messageType = topicInfo?.schemaName || options?.schemaName || '';

    if (!messageType) {
      this.log(`Warning: subscribing to "${topic}" without known message type`);
    }

    const callbacks = new Map<(msg: RosMessage) => void, RosbridgeCallbackEntry>();
    callbacks.set(onMessage, newCallbackEntry(options));

    const breaker = new CircuitBreaker({
      ...DEFAULT_BREAKER_CONFIG,
      onStateChange: (newState) => {
        const sub = this.activeSubscriptions.get(topic);
        if (!sub) return;
        sub.isPaused = newState === 'tripped_auto' || newState === 'tripped_manual';
        // A breaker trip discards any pending latest-only payload: stale bytes,
        // and we must not deliver after pausing the subscription.
        if (sub.isPaused) this.cancelAllDrains(sub);
        if (newState === 'tripped_auto') {
          if (this.ws && this.status === 'connected') {
            this.send({ op: 'unsubscribe', topic });
          }
          this.log(`[breaker] ${topic} → tripped_auto (sustained overload)`);
        } else if (newState === 'half_open') {
          setTrackerToDeepest(sub.bandwidth, this.getThrottleMode());
          if (this.ws && this.status === 'connected') {
            this.send(this.buildSubscribeFrame(topic, sub.schemaName));
          }
          this.log(`[breaker] ${topic} → half_open (re-subscribed)`);
        } else if (newState === 'closed') {
          this.log(`[breaker] ${topic} → closed (recovered)`);
        } else if (newState === 'tripped_manual') {
          this.log(`[breaker] ${topic} → tripped_manual (user disabled auto-retry)`);
        }
        this.breakerListeners.emit(topic, newState);
      },
    });

    this.activeSubscriptions.set(topic, {
      schemaName: messageType,
      callbacks,
      bandwidth: createBandwidthTracker(this.getThrottleMode(), this.presets),
      breaker,
      isPaused: false,
      wirePolicy: mergeWirePolicy(callbacks),
      pending: !messageType,
    });

    this.send(this.buildSubscribeFrame(topic, messageType));
    if (!messageType) this.startWaitingRereads();

    return this.unsubscribeClosure(topic, onMessage);
  }

  /**
   * The closure `subscribe()` hands back. It acts at most once, and it acts on
   * the topic's subscription as it is *now*, keyed by the stable
   * `(topic, callback)` pair, never on an entry captured at subscribe time: a
   * reconnect replaces every entry and a consumer can unsubscribe and
   * subscribe again, so a captured entry can be dead by the time a closure
   * runs. Found empty, a dead entry used to unsubscribe the topic by name and
   * destroy the live successor, silencing whichever consumer had healed.
   */
  private unsubscribeClosure(topic: string, onMessage: (msg: RosMessage) => void): () => void {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const sub = this.activeSubscriptions.get(topic);
      const entry = sub?.callbacks.get(onMessage);
      if (!sub || !entry) return;
      this.cancelDrain(entry);
      sub.callbacks.delete(onMessage);
      if (sub.callbacks.size === 0) {
        this.unsubscribeTopic(topic);
      } else {
        this.syncWirePolicy(topic);
      }
    };
  }

  publish(
    topic: string,
    schemaName: string,
    data: Record<string, unknown>,
    options?: PublishOptions,
  ): void {
    if (!this.takesCommands()) return;

    this.advertiseAs(topic, schemaName);

    // The frame names its type, the spelling it was advertised under. Without
    // it, rosbridge registers a type-less publish on whatever publisher it
    // still holds for the topic (it keeps one 10 s after an unadvertise), and
    // a topic that changed type never gets a publisher of the new type
    // (ADR 0039, 2026-12-08 amendment).
    const payload = {
      op: 'publish' as const,
      topic,
      type: this.advertisedTopics.get(topic) ?? schemaName,
      msg: this.robotClock.stamp(data),
    };

    // On a topic announced less than 150 ms ago the message waits, behind any
    // other that does: the robot's listeners have not found the publisher yet
    // (ADR 0042).
    if (this.firstMessages.keep(topic, { payload, options })) return;
    this.sendPublish(payload, options);
  }

  /** Put one publish on the wire, or in the outbox at priority `'control'`. */
  private sendPublish(payload: PublishFrame, options: PublishOptions | undefined): void {
    if (options?.priority === 'control') {
      // Conflates by topic: a pending publish on this topic is replaced in
      // place (see ControlOutbox.enqueue).
      this.controlOutbox.enqueue(payload);
      return;
    }

    // After a control publish still pending on this topic (see
    // ControlOutbox.sendDirect).
    this.controlOutbox.sendDirect(payload.topic, () => this.send(payload));
  }

  /**
   * Run one send of a publish that waited. A send that throws here has no
   * caller to reach (the wait's timer) or must not stop a teardown, so it is
   * logged, and it does not keep the publishes behind it from going out.
   */
  private sendWaitedLogged(topic: string, send: () => void): void {
    try {
      send();
    } catch (err) {
      this.logger.error(
        `[RosbridgeClient] A waiting publish on "${topic}" could not be sent: ` +
          (err instanceof Error ? err.message : String(err)),
      );
    }
  }

  ensureAdvertised(topic: string, schemaName: string): void {
    if (!this.takesCommands()) return;
    this.advertiseAs(topic, schemaName);
  }

  /**
   * Advertise `topic` under `schemaName` unless it already is (ADR 0039). A
   * topic advertised under another type is torn down first. The server may
   * still pick the type already on the ROS graph; the client sends what the
   * consumer asked and does not mask that.
   */
  private advertiseAs(topic: string, schemaName: string): void {
    const current = this.advertisedTopics.get(topic);
    if (current !== undefined && matchesSchema(current, schemaName)) {
      this.leavingTopics.delete(topic); // unadvertised, and taken back
      return;
    }
    if (current !== undefined) this.retireTopic(topic);

    this.send({
      op: 'advertise',
      topic,
      type: schemaName,
    });
    this.advertisedTopics.set(topic, schemaName);
    this.firstMessages.announced(topic);
  }

  unadvertise(topic: string): void {
    // A disconnect() that is waiting takes every topic down itself.
    if (!this.takesCommands() || !this.advertisedTopics.has(topic)) return;
    if (this.firstMessages.holds(topic)) this.leavingTopics.add(topic);
    else this.retireTopic(topic);
  }

  /** Take `topic` down at the server now, behind what was published on it. */
  private retireTopic(topic: string): void {
    this.advertisedTopics.delete(topic);
    this.leavingTopics.delete(topic);
    for (const { payload } of this.firstMessages.end(topic)) {
      this.sendWaitedLogged(topic, () => this.send(payload));
    }
    // The app's last control publish on this topic (a stop, typically) is
    // still waiting for its tick; sent after the teardown it would be lost.
    this.controlOutbox.sendNow(topic);

    if (this.ws && this.status === 'connected') {
      this.send({
        op: 'unadvertise',
        topic,
      });
    }
  }

  // Deliberately not `async`: an invalid `timeoutMs` is a programmer error
  // and throws synchronously (the value must never reach the wire), while
  // runtime failures — not connected, timeout, server failure — stay promise
  // rejections, exactly as before.
  callService(
    service: string,
    request: Record<string, unknown>,
    options?: CallServiceOptions,
  ): Promise<Record<string, unknown>> {
    refuseRobotNow(request, 'callService');
    return this.requestService(service, request, options, true);
  }

  /**
   * `callService`, with the choice of whether the answer is a latency sample.
   * A call whose answer waits on robot-side work (the topic-endpoints lookup's
   * graph walks) is no sample (ADR 0016).
   */
  private requestService(
    service: string,
    request: Record<string, unknown>,
    options: CallServiceOptions | undefined,
    sample: boolean,
  ): Promise<Record<string, unknown>> {
    const timeoutMs = options?.timeoutMs;
    validateCallServiceTimeoutMs(timeoutMs);

    if (!this.takesCommands()) {
      return Promise.reject(new Error('Not connected'));
    }

    const id = `service_call:${service}:${++this.serviceCallCounter}`;

    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const armMs =
        timeoutMs !== undefined
          ? timeoutMs + SERVICE_CALL_BACKSTOP_MARGIN_MS
          : SERVICE_CALL_TIMEOUT_MS;
      const frame: ServiceCallFrame = { id, service, args: request };
      // The protocol's `timeout` is seconds (float). Forwarded only when the
      // caller asked: an omitted option must preserve the wire frame exactly.
      if (timeoutMs !== undefined) frame.timeout = timeoutMs / 1000;

      this.issueServiceCall(frame, armMs, sample ? roundTripStart() : null, {
        resolve,
        reject,
        onTimeout: () =>
          reject(
            timeoutMs !== undefined
              ? new Error(
                  `Service call "${service}" got no response frame within ${armMs}ms ` +
                    `(${timeoutMs}ms wire timeout + ${SERVICE_CALL_BACKSTOP_MARGIN_MS}ms backstop margin). ` +
                    `A bridge that reaches its own timeout replies with a failure frame; ` +
                    `total silence usually means a restrictive services_glob dropped the call.`,
                )
              : new Error(`Service call "${service}" timed out after ${SERVICE_CALL_TIMEOUT_MS}ms`),
          ),
      });
    });
  }

  /**
   * One of the client's own list reads, on connect or from a poll, under the
   * name rosapi answers to (ADR 0040). A refusal rejects at once: the caller
   * has its own retry, and {@link rosapiFound} reads both lists again.
   */
  private readRosapiList(list: DiscoveryList): Promise<Record<string, unknown>> {
    return this.requestService(this.rosapi.service(list), {}, undefined, true);
  }

  /**
   * One rosapi call the app is waiting on, under the name rosapi answers to
   * (ADR 0040). A call refused while no name is known waits until one is, and
   * is then made once more; otherwise it rejects with its own refusal. The
   * wait ends with the trial, and with `timeoutMs`, which covers the first
   * call, the wait and the repeat together.
   *
   * Not repeated while a `disconnect()` waits for its fence: the connection is
   * about to close.
   */
  private async callRosapi(
    call: RosapiCall,
    request: Record<string, unknown>,
    options?: CallServiceOptions,
    sample = true,
  ): Promise<Record<string, unknown>> {
    const socket = this.ws;
    const wasKnown = this.rosapi.known;
    const asked = this.rosapi.service(call);
    const startedAt = steadyNowMs();
    const timeoutMs = options?.timeoutMs;
    // Whole milliseconds, as `Date.now()` gave: the bridge is sent this value.
    const msLeft = (): number =>
      timeoutMs === undefined ? Infinity : Math.floor(timeoutMs - (steadyNowMs() - startedAt));
    try {
      return await this.requestService(asked, request, options, sample);
    } catch (err) {
      const wait = msLeft();
      if (wasKnown || !isRosapiRefusal(asked, errorText(err)) || wait <= 0) throw err;
      await this.rosapi.settled(Math.min(wait, ROSAPI_LOOKUP_TIMEOUT_MS));
      if (!this.isOn(socket)) throw new Error('Connection closed');
      const left = msLeft();
      if (!this.rosapi.known || this.disconnecting || left <= 0) throw err;
      const rest = timeoutMs === undefined ? options : { ...options, timeoutMs: left };
      return this.requestService(this.rosapi.service(call), request, rest, sample);
    }
  }

  /** Ask rosapi's clock under `service`: whether it answered. */
  private askRosapiName(service: string): Promise<boolean> {
    const id = `rosapi_name:${++this.serviceCallCounter}`;
    return new Promise<boolean>((resolve) => {
      this.issueServiceCall({ id, service, args: {} }, ROSAPI_LOOKUP_TIMEOUT_MS, null, {
        resolve: () => resolve(true),
        reject: () => resolve(false),
        onTimeout: () => resolve(false),
      });
    }).catch(() => false); // a socket whose send throws gives no answer either
  }

  /**
   * A trial found rosapi under the name relative to the bridge: do again what
   * the refusals under the usual name ended. Neither list has been read on
   * this connection yet, so both are, as on connect; the latency probe starts
   * afresh; a confirming ask still waiting has nothing left to confirm.
   */
  private rosapiFound(): void {
    if (this.disconnecting) return;
    this.tellVerdict('answered');
    this.stopRosapiConfirm();
    this.latencyProbe.start();
    this.stopTopicsRetry();
    void this.discoverServices();
    this.rediscoverTopics(TOPICS_REDISCOVERY_ATTEMPTS);
    const name = this.rosapi.service('get_time');
    this.log(`rosapi answers as "${name}", not under "/rosapi/"; using that name.`);
  }

  sendActionGoal(
    action: string,
    actionType: string,
    goal: Record<string, unknown>,
    options?: SendActionGoalOptions,
  ): ActionGoalHandle {
    refuseRobotNow(goal, 'sendActionGoal');
    if (!this.takesCommands()) {
      throw new Error('Not connected');
    }

    const id = `action_goal:${action}:${++this.actionGoalCounter}`;
    const onFeedback = options?.onFeedback;

    // Acceptance (ADR 0012). Nothing is settled at dispatch: this bridge's
    // internal action client sees `bool accepted` and does not relay it, but
    // acceptance and refusal both do arrive here — late and implicitly, as
    // the first feedback frame, the terminal, or the refusal frame. "No
    // evidence yet" is not "no evidence ever", so settling early would be a
    // prediction rather than a report, and it would be the wrong one for
    // nearly every goal. Never rejects, on any path.
    const settlement = new GoalSettlement(() => this.pendingActionGoals.delete(id));
    const { outcome, acceptance } = settlement;

    const frame: Record<string, unknown> = {
      op: 'send_action_goal',
      id,
      action,
      action_type: actionType,
      args: goal,
    };
    // The wire flag is sent only when a callback is supplied; without it the
    // bridge is never asked to relay feedback frames.
    if (onFeedback) frame.feedback = true;
    // Pending only once written: a goal JSON cannot encode throws here, and
    // its `outcome`, which the app never got, must not reject at the close.
    this.send(frame);
    this.pendingActionGoals.set(id, { action, onFeedback, goal: settlement });

    return {
      outcome,
      acceptance,
      // `cancel_action_goal` is connection-scoped: the server resolves the id
      // against this connection's own dispatches, so it is exact for our goal
      // and a server-side no-op if the goal never started. Once the terminal
      // frame settled the dispatch (entry deleted), there is nothing left to
      // cancel and no frame is sent.
      cancel: () => {
        if (!this.pendingActionGoals.has(id)) return;
        // Never throws: a throw in a loop of cancels would skip the rest and
        // any stop behind it (ADR 0042 decision 8).
        try {
          if (!this.takesCommands()) throw new Error('Not connected');
          this.send({ op: 'cancel_action_goal', id, action });
        } catch (err) {
          this.log(`cancel for a goal on "${action}" was not sent: ${errorText(err)}`);
        }
      },
    };
  }

  onStatusChange(cb: (status: ConnectionStatus) => void): () => void {
    return this.statusListeners.addWithInitialCall(cb, this.status);
  }

  onTopicsChange(cb: (topics: TopicInfo[]) => void): () => void {
    return this.topicsListeners.add(cb);
  }

  getAvailableServices(): ServiceInfo[] {
    return [...this.availableServices];
  }

  onServicesChange(cb: (services: ServiceInfo[]) => void): () => void {
    return this.servicesListeners.addWithInitialCall(cb, this.getAvailableServices());
  }

  // ── Action discovery (ADR 0041) ──────────────────────────────────────────

  async getActionNames(): Promise<string[]> {
    const socket = this.ws;
    const ask = this.rosapiAsker(socket);
    const read = async (): Promise<string[]> =>
      stringList((await ask('action_servers', {})).action_servers).sort();
    const refused = (err: unknown): boolean =>
      isRosapiRefusal(this.rosapi.service('action_servers'), errorText(err));
    try {
      return await read();
    } catch (err) {
      if (!refused(err)) throw err;
      // A busy rosapi can refuse once (ADR 0034 decision 5): wait for the
      // confirming ask the refusal started before giving a reason.
      const verdict = await this.rosapiVerdict();
      if (!this.isOn(socket) || this.disconnecting) throw new Error('Not connected');
      if (verdict === 'gone') {
        throw new DiscoveryUnavailableError(
          'helper-missing',
          'The robot does not list its actions: the rosapi node is not running, or was not ' +
            'found. Restart the bridge with rosapi beside it.',
          err,
        );
      }
      if (verdict === 'unsettled') throw err;
    }
    try {
      return await read();
    } catch (err) {
      if (!refused(err)) throw err;
      throw new DiscoveryUnavailableError(
        'not-offered',
        'The robot does not list its actions: its rosapi has no action_servers service. ' +
          'Update rosbridge_suite on the robot.',
        err,
      );
    }
  }

  async getActionType(name: string): Promise<string | null> {
    const socket = this.ws;
    if (!this.isOn(socket) || this.disconnecting) throw new Error('Not connected');
    const type = await readActionType(this.actionTypePort, name);
    if (!this.isOn(socket) || this.disconnecting) throw new Error('Not connected');
    return type;
  }

  /** End every read of an action's type from the log; each then gives `null`. */
  private stopActionTypeReads(): void {
    for (const { ended } of [...this.frameListeners.values()]) ended();
  }

  private readonly actionTypePort: ActionTypePort = {
    refusalOf: (service) =>
      new Promise((resolve) => {
        const id = `action_type_call:${++this.serviceCallCounter}`;
        this.issueServiceCall({ id, service, args: {} }, ACTION_TYPE_CALL_TIMEOUT_MS, null, {
          resolve: () => resolve(null),
          // During a disconnect() a refusal must not start the log read.
          reject: (err) => resolve(this.disconnecting ? null : err.message),
          onTimeout: () => resolve(null),
        });
      }),
    send: (frame) => this.send(frame),
    appHolds: (topic) => this.activeSubscriptions.has(topic),
    listen: (id, heard, ended) => {
      this.frameListeners.set(id, { heard, ended });
      return () => this.frameListeners.delete(id);
    },
  };

  /** Reads waiting for a frame that contains their id; see `ActionTypePort.listen`. */
  private readonly frameListeners = new Map<
    string,
    { heard: (frame: string) => void; ended: () => void }
  >();

  // ── Parameters (ADR 0021): the shared implementation in parameters.ts ────

  private readonly parameterPort: ParameterPort = {
    callService: (service, request, options) => this.callService(service, request, options),
    // Read fresh rather than from the poll: right after connect the polled
    // list is still empty, and empty would read as "no such node".
    serviceNames: async (options) => {
      if (!this.takesCommands()) throw new Error('Not connected');
      try {
        const result = await this.callRosapi('services', {}, options);
        return stringList(result.services);
      } catch (err) {
        // A connection lost meanwhile is that, not a robot without rosapi.
        if (!this.isConnected) throw err;
        throw new ParameterServiceError('discovery-unavailable', '', '', err);
      }
    },
    wire: 'json',
  };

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

  private async discoverServices(): Promise<void> {
    if (!this.isConnected) return;
    try {
      const result = await this.readRosapiList('services');
      // A listener may have disconnected while the answer was on its way.
      if (!this.isConnected) return;
      const names: string[] = (result.services as string[]) ?? [];
      const next: ServiceInfo[] = names.map((n) => ({ name: n, type: '' }));
      const prevKey = this.availableServices
        .map((s) => s.name)
        .sort()
        .join('|');
      const nextKey = next
        .map((s) => s.name)
        .sort()
        .join('|');
      if (prevKey !== nextKey) this.availableServices = next;
      this.markListRead('services');
      if (prevKey !== nextKey && this.isConnected) this.notifyServicesChanged();
    } catch (err) {
      // Log and let the next tick retry, as the topics poll does. This used to
      // stop the poll for the rest of the connection, so a rosapi that came
      // back (`respawn:=true`) went unnoticed until a reconnect; the retry is
      // what clears the discovery state (ADR 0034 decision 7).
      const msg = err instanceof Error ? err.message : String(err);
      this.log(`Service discovery via /rosapi/services failed: ${msg}`);
    }
  }

  private startServicesPoll(): void {
    if (this.servicesPollTimer) return;
    // The first read is immediate whatever the cadence, and it still runs when
    // the recurring refresh is switched off: a consumer disabling
    // `discoveryRefreshMs` is declining the *refresh*, not asking to connect
    // to a robot whose services it never learns.
    void this.discoverServices();
    if (this.discoveryRefreshMs === 0) return;
    this.servicesPollTimer = setInterval(() => {
      void this.discoverServices();
    }, this.discoveryRefreshMs);
  }

  private stopServicesPoll(): void {
    if (this.servicesPollTimer) {
      clearInterval(this.servicesPollTimer);
      this.servicesPollTimer = null;
    }
  }

  /**
   * Re-read the robot's topic list on a timer, so a node launched after the
   * client connected becomes visible without a reconnect.
   *
   * This is a rosbridge-only obligation. That server sends nothing unsolicited
   * when the graph changes on a live socket, where Foxglove WebSocket pushes
   * `advertise` and `unadvertise`, so without this timer a rosbridge topic
   * list would be frozen from connect to disconnect. The work used to happen
   * as a side effect of the latency probe; it is a declared job with its own
   * timer as of 0.1.13 (ADR 0015 decision 4).
   *
   * Deliberately a separate timer from {@link startServicesPoll} even though
   * both default to the same interval. Two jobs sharing one timer is the
   * defect this change exists to remove, and a shared timer would resurrect it
   * the first time either cadence needed to differ.
   *
   * No immediate first call: the connect path already runs `rediscoverTopics`
   * with its bounded empty-result retry, and firing both would double every
   * connect's discovery traffic.
   */
  private startTopicsPoll(): void {
    if (this.topicsPollTimer) return;
    if (this.discoveryRefreshMs === 0) return;
    this.topicsPollTimer = setInterval(() => {
      void this.pollTopics();
    }, this.discoveryRefreshMs);
  }

  private async pollTopics(): Promise<void> {
    if (!this.ws || !this.isConnected) return;
    try {
      const result = await this.readRosapiList('topics');
      if (!this.isConnected) return;
      const next = this.topicsResultToInfos(result);
      // Only apply a non-empty result. An empty mid-session read is almost
      // always transient (a connected ROS graph always has at least /rosout),
      // and the reconnect race is already covered by `rediscoverTopics`.
      if (next.length > 0) {
        this.applyTopicsRead(next);
      }
    } catch (err) {
      // Log and let the next tick retry. This deliberately does NOT latch the
      // poll off: unlike the latency probe, whose failure means a glob is
      // blocking the service for the life of the connection, a topics read
      // fails for transient reasons too — one timeout under load, one bridge
      // hiccup. Latching on those froze `getAvailableTopics()` until the next
      // reconnect and made a node launched afterwards permanently invisible,
      // which is the opposite of what `discoveryRefreshMs` promises a consumer
      // who left the refresh on. The services poll retries the same way
      // (ADR 0034 decision 7).
      const msg = err instanceof Error ? err.message : String(err);
      this.log(`Topic discovery via /rosapi/topics failed: ${msg}`);
    }
  }

  private stopTopicsPoll(): void {
    if (this.topicsPollTimer) {
      clearInterval(this.topicsPollTimer);
      this.topicsPollTimer = null;
    }
  }

  /**
   * Re-read the topic list five times, {@link WAITING_REREAD_GAPS_MS} apart,
   * after a subscribe that went out without a type (ADR 0038). rosbridge
   * refuses that subscribe for a topic it has not seen and never retries it;
   * the read that lists the topic lets `resubscribeNewlyTypedTopics` repair
   * it, instead of the repair waiting for the next topics-poll tick. A
   * further subscribe that leaves a subscription waiting without a type
   * restarts the schedule. Each tick checks first whether anything still
   * waits, so a repair, a delivery or an unsubscribe ends it. A discovery
   * job like the polls, so `discoveryRefreshMs: 0` turns it off with them
   * (ADR 0015).
   *
   * The next gap starts only when the previous read has settled, so the
   * schedule never has two reads of its own waiting on a slow rosapi, the
   * node that fails under parallel load. A restart while a read waits
   * starts the schedule over when that read settles, not beside it. A read
   * that settles after the schedule was stopped schedules nothing: the
   * `generation` it carries is stale.
   */
  private startWaitingRereads(): void {
    if (this.discoveryRefreshMs === 0 || this.disconnecting) return;
    if (this.waitingRereadInFlight) {
      if (this.waitingRereadTimer) clearTimeout(this.waitingRereadTimer);
      this.waitingRereadTimer = null;
      this.waitingRereadRestart = true;
      return;
    }
    this.stopWaitingRereads();
    this.scheduleWaitingReread(0, this.waitingRereadGeneration);
  }

  private scheduleWaitingReread(step: number, generation: number): void {
    const gap = WAITING_REREAD_GAPS_MS[step];
    if (gap === undefined) return;
    this.waitingRereadTimer = setTimeout(() => {
      this.waitingRereadTimer = null;
      if (!this.isConnected || this.disconnecting || !this.hasSubscriptionWaitingForType()) {
        return;
      }
      this.waitingRereadInFlight = true;
      void this.pollTopics().then(() => {
        if (generation !== this.waitingRereadGeneration) return;
        this.waitingRereadInFlight = false;
        const next = this.waitingRereadRestart ? 0 : step + 1;
        this.waitingRereadRestart = false;
        this.scheduleWaitingReread(next, generation);
      });
    }, gap);
  }

  private hasSubscriptionWaitingForType(): boolean {
    for (const sub of this.activeSubscriptions.values()) {
      if (sub.pending && !sub.schemaName) return true;
    }
    return false;
  }

  private stopWaitingRereads(): void {
    this.waitingRereadGeneration++;
    this.waitingRereadInFlight = false;
    this.waitingRereadRestart = false;
    if (this.waitingRereadTimer) {
      clearTimeout(this.waitingRereadTimer);
      this.waitingRereadTimer = null;
    }
  }

  private notifyServicesChanged(): void {
    this.servicesListeners.emit(this.getAvailableServices());
  }

  onLog(cb: (log: string) => void): () => void {
    return this.logListeners.add(cb);
  }

  // ── Private: connection lifecycle ──────────────────────────────────────

  /**
   * One connect attempt, settled through `connectResolve` and `connectReject`.
   * All that a cancellation needs is in place before 'connecting' goes out: a
   * listener may disconnect() or abort the signal right there, and then no
   * socket is opened.
   */
  private performConnect(signal?: AbortSignal): Promise<void> {
    // The full cleanup, as FoxgloveClient's: a connect() made while the
    // reconnect timer waits cancels the timer and abandons the old socket.
    this.cleanup();

    let reject!: (e: Error) => void;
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
      // Remove the listener as soon as the attempt settles either way, so a
      // long-lived signal neither accumulates listeners across attempts nor
      // can touch the established connection (the signal governs the
      // attempt, not the connection).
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
    // Settle through the fields (null-after-use) so a cancellation that
    // already settled the attempt makes these late socket callbacks no-ops
    // (failAttempt rejects the same way).
    const settleResolve = (): void => {
      if (!this.connectResolve) return;
      const r = this.connectResolve;
      this.connectResolve = null;
      this.connectReject = null;
      r();
    };

    try {
      this.ws = new WebSocket(this.url);
      // Binary frames as ArrayBuffer, as handleMessage reads them; the
      // default 'blob' would hand a Zenoh router's close frame over unread.
      this.ws.binaryType = 'arraybuffer';

      this.connectionTimeoutTimer = setTimeout(() => {
        this.log(`Connection timeout after ${CONNECTION_TIMEOUT_MS}ms`);
        this.failAttempt(new Error(`Connection timeout after ${CONNECTION_TIMEOUT_MS}ms`));
      }, CONNECTION_TIMEOUT_MS);

      this.ws.onopen = () => {
        this.clearConnectionTimeout();
        this.reconnect.end();
        // Settle before announcing: a status or log listener that
        // disconnects on 'connected' must find the attempt already done,
        // not cancel it.
        settleResolve();
        this.setStatus('connected');
        // The log line and the background jobs follow the announcement,
        // and only if no listener disconnected from it. A fenced
        // disconnect() keeps the status 'connected' while it waits, so
        // `disconnecting` is checked too: it has already stopped the polls
        // these would restart.
        if (this.status !== 'connected' || this.disconnecting) return;
        this.log('Connected to rosbridge server.');
        if (this.status !== 'connected' || this.disconnecting) return;
        this.latencyProbe.start();
        this.startServicesPoll();
        this.startTopicsPoll();
        // Re-discover topics immediately so a reconnect to a host now serving
        // a different robot reflects the new set without waiting for the first
        // topics-poll tick; bounded retry covers the empty-first-result race.
        this.rediscoverTopics(TOPICS_REDISCOVERY_ATTEMPTS);
      };

      this.ws.onerror = (event: Event) => {
        const detail = socketErrorText(event, 'Connection error');
        this.log(`Rosbridge error: ${detail}`);
        // The text, not the event, as in FoxgloveClient.
        this.logger.error(`[RosbridgeClient] Error: ${detail}`);

        if (this.status === 'connecting') {
          this.failAttempt(new Error(`Rosbridge error: ${detail}`));
        }
      };

      const socket = this.ws;
      this.ws.onclose = () => {
        // A close before the socket opened, with no error event first, is a
        // failed attempt as a refused socket is (FoxgloveClient's handleClose).
        if (this.connectReject) {
          this.log('Rosbridge connection closed before it opened.');
          this.failAttempt(new Error('Connection closed before it opened'));
          return;
        }
        const wasConnected = this.status === 'connected';
        this.log('Rosbridge connection closed.');

        // Let go of the closed socket before the services listeners hear
        // the emptied list (see emptyConnectionLists).
        if (this.ws === socket) this.ws = null;
        this.cleanupConnection();
        this.emptyConnectionLists();
        // Arm the reconnect before announcing, so a status listener's
        // connect() cancels it through cleanup().
        const announce = (): void => this.setStatus('disconnected');
        if (wasConnected) this.reconnect.scheduleNext(announce);
        else announce();
      };

      this.ws.onmessage = (event: MessageEvent) => {
        this.handleMessage(event.data as string | ArrayBuffer);
      };
    } catch (err) {
      // A constructor that throws mid-cycle is one more failed attempt, as
      // in the timeout and error paths.
      this.failAttempt(err instanceof Error ? err : new Error(String(err)));
    }
  }

  /**
   * End the pending connect attempt as failed: record why, reject the
   * caller's promise, tear the attempt down and announce 'error'. Only a
   * reconnect cycle retries; a failed initial connect rejects the caller and
   * stops, leaving first-connect retry to the consumer. The reason is set
   * first, as on FoxgloveClient, so getLastError() is readable from inside
   * any listener the rest calls, and the retry is armed before announcing,
   * so a status listener's connect() cancels it.
   */
  private failAttempt(error: Error): void {
    // Already settled, by a disconnect() from a listener on the line logged
    // just before: that cancellation stands.
    if (!this.connectReject) return;
    const reconnecting = this.reconnect.attempts > 0;
    this.clearConnectionTimeout();
    this.lastError = error;
    const reject = this.connectReject;
    this.connectResolve = null;
    this.connectReject = null;
    reject?.(error);
    this.cleanup();
    // The last allowed attempt ends the cycle in 'disconnected' with the
    // count at 0 (ADR 0035): within a cycle, 'error' means a retry follows.
    const announce = (outcome: 'armed' | 'skipped' | 'gave-up'): void => {
      this.setStatus(outcome === 'gave-up' ? 'disconnected' : 'error');
    };
    if (reconnecting) this.reconnect.scheduleNext(announce);
    else announce('skipped');
  }

  // ── Private: message handling ──────────────────────────────────────────

  private handleMessage(raw: string | ArrayBuffer): void {
    if (this.controlOutbox.size > 0) {
      this.controlOutbox.flush();
    }

    if (this.fragments.pending > 0) this.fragments.sweep(Date.now());

    // A Zenoh router answers our first JSON frame with a binary transport
    // CLOSE, then closes the socket: without this the client would reconnect
    // into it every second. Checked before decoding: it is not JSON.
    if (typeof raw !== 'string' && isZenohCloseFrame(new Uint8Array(raw))) {
      this.raiseProtocolMismatch('zenoh');
      return;
    }

    try {
      const data = typeof raw === 'string' ? raw : TEXT_DECODER.decode(raw);
      this.dispatchFrame(data, typeof raw === 'string' ? data.length : raw.byteLength);
    } catch (err) {
      this.logger.error('[RosbridgeClient] Failed to parse message:', err);
    }
  }

  /**
   * Route one complete rosbridge frame. A `fragment` frame feeds the
   * assembler; the frame it completes comes back through here, so the
   * throttle fast path sees the joined publish, not the slices.
   */
  private dispatchFrame(data: string, byteSize: number): void {
    // Before the throttle, which may drop the one frame a read waits for.
    for (const [id, { heard }] of this.frameListeners) {
      if (data.includes(id)) heard(data);
    }

    // Compute mode once per incoming message and forward to the inner
    // handlers so we don't call the host's `getThrottleMode` twice on the
    // fast-path → dispatch flow.
    const mode = this.getThrottleMode();

    if (this.tryDropPublishBeforeParse(data, byteSize, mode)) {
      return;
    }

    const msg = JSON.parse(data) as Record<string, unknown>;
    const op = msg.op as string;

    switch (op) {
      case 'publish':
        this.handlePublish(msg, byteSize, mode);
        break;
      case 'service_response':
        this.handleServiceResponse(msg);
        break;
      case 'action_result':
        this.handleActionResult(msg);
        break;
      case 'action_feedback':
        this.handleActionFeedback(msg);
        break;
      case 'fragment':
        this.handleFragment(msg);
        break;
      case 'status':
        this.handleStatus(msg);
        break;
      default:
        this.handleUnknownOp(op, msg);
    }
  }

  /** Feed one `fragment` frame to the assembler; dispatch the frame it completes. */
  private handleFragment(msg: Record<string, unknown>): void {
    const joined = this.fragments.accept(msg, Date.now());
    if (joined !== null) this.dispatchFrame(joined, joined.length);
  }

  private handleStatus(msg: Record<string, unknown>): void {
    const level = msg.level as string | undefined;
    const statusMsg = msg.msg as string | undefined;
    if (level === 'error' || level === 'warning') {
      this.log(`rosbridge ${level}: ${statusMsg ?? 'unknown'}`);
    }
  }

  /**
   * Handle an op the rosbridge protocol does not define. The rosbridge client
   * resolves connect at socket-open with no handshake to validate, so a
   * wrong-protocol endpoint (a Foxglove WebSocket server) is only detectable
   * from the frames it sends. A Foxglove server sends an unsolicited
   * `serverInfo` on connect and `advertise` frames carrying a `channels` array;
   * a real rosbridge server sends neither, so either is precise proof of a
   * protocol mismatch. Other unknown ops are ignored (forward-compatible).
   */
  private handleUnknownOp(op: string, msg: Record<string, unknown>): void {
    const looksFoxglove =
      op === 'serverInfo' || (op === 'advertise' && Array.isArray(msg.channels));
    if (looksFoxglove) this.raiseProtocolMismatch('foxglove-ws');
  }

  /**
   * Surface a detected protocol mismatch (a Foxglove server or a Zenoh router
   * on the rosbridge client). This is a post-connect transition: `connect()` already resolved
   * at socket-open — so the error reaches the consumer via `getLastError()` on
   * the `status === 'error'` edge rather than a connect rejection. Tear the
   * connection down and suppress auto-reconnect, which would only re-trigger
   * the same mismatch.
   */
  private raiseProtocolMismatch(detected: 'foxglove-ws' | 'zenoh'): void {
    if (this.status === 'error') return; // already raised; ignore further frames
    // The app is leaving: the close under way ends this connection, and an
    // error about it would reach a user who already closed it.
    if (this.disconnecting) return;
    this.intentionalDisconnect = true;
    // Set first, as in failAttempt, so getLastError() is readable from inside
    // any listener the rest calls.
    this.lastError = this.protocolMismatchError(detected);

    // Tear down before announcing, as failAttempt does: a status listener's
    // connect() starts a new attempt, which a cleanup() after it would abandon.
    // The consumer must always receive the 'error' (RMB-45), so nothing before
    // setStatus may let a throw out: handleMessage swallows one from the
    // Foxglove check, and one from the Zenoh check would end in the socket's
    // message handler.
    try {
      this.cleanup();
    } catch {
      // Best effort: the error below is what the consumer needs.
    }
    this.setStatus('error');
  }

  private protocolMismatchError(detected: 'foxglove-ws' | 'zenoh'): Error {
    try {
      return new ProtocolMismatchError('rosbridge', detected);
    } catch {
      // Fall back to a plain Error so the terminal status is emitted even if
      // constructing the typed error ever fails in a bundled runtime. The
      // message matches the typed error's default.
      const label = detected === 'zenoh' ? 'Zenoh' : 'Foxglove WebSocket';
      return new Error(
        `This looks like a ${label} server, but the client is configured for ` +
          `rosbridge. Switch the protocol to ${label}.`,
      );
    }
  }

  /**
   * Drop a publish message before paying full `JSON.parse` cost.
   *
   * Rosbridge frames look like `{"op":"publish","topic":"…","msg":{…}}`.
   * For fat payloads (base64-encoded camera frames, large arrays)
   * `JSON.parse` on the whole envelope dominates per-message cost. We do a
   * cheap substring search to extract `op` and `topic`, run the same
   * throttle/breaker accounting `handlePublish` would do, and return `true`
   * to skip the parse when no callback wants the message right now.
   *
   * Handles both compact (`{"op":"publish"`) and pretty (`{"op": "publish"`)
   * JSON forms.
   */
  private tryDropPublishBeforeParse(data: string, byteSize: number, mode: ThrottleMode): boolean {
    if (!data.startsWith('{"op":"publish"') && !data.startsWith('{"op": "publish"')) {
      return false;
    }

    // Assumes rosbridge's conventional key order (op, topic, msg), so `"topic"`
    // appears in the envelope head before the payload. The 200-char bound keeps
    // the scan in that head. If a server reorders keys so `msg` precedes
    // `topic`, this either finds nothing in the head (-> full parse) or matches
    // a `"topic"` string inside the payload (-> a wrong/absent topic -> treated
    // as not-subscribed -> dropped). Both are safe fallbacks: this is a parse-
    // cost fast path, never the correctness path, so the misorder is benign.
    const topicKeyIdx = data.indexOf('"topic"');
    if (topicKeyIdx < 0 || topicKeyIdx > 200) return false;

    let i = topicKeyIdx + 7;
    if (data[i] !== ':') return false;
    i++;
    if (data[i] === ' ') i++;
    if (data[i] !== '"') return false;
    i++;
    const topicEnd = data.indexOf('"', i);
    if (topicEnd < 0) return false;
    let topic = data.slice(i, topicEnd);
    if (topic.indexOf('\\') !== -1) {
      // A stock ROS 2 `rosbridge_server` serializes outbound frames with ujson,
      // which escapes '/' as '\/', so the sliced topic is e.g. "\/model\/pose".
      // Unescape via the authoritative JSON string parser so the key matches
      // `activeSubscriptions`; on any malformed escape, defer to the full parse
      // below. This must resolve the real topic HERE, not by deferring on the
      // sub-miss: a `latest-only` subscriber is served exclusively by this
      // path's deferred drain (`handlePublish` skips latest-only), so a bare
      // defer would still starve it.
      try {
        topic = JSON.parse(`"${topic}"`) as string;
      } catch {
        return false;
      }
    }

    const sub = this.activeSubscriptions.get(topic);
    if (!sub) return false; // topic not matched here → defer to the authoritative
    // JSON.parse rather than silently drop. The fast-path is a parse-cost
    // optimization, never the correctness path: it only drops (returns true)
    // on a certain positive match. Any extraction miss (an unexpected wire
    // shape, a decoy `topic` in the payload) falls through to the full parse,
    // where `handlePublish` re-reads the authoritative topic. Genuinely
    // unsubscribed frames are then dropped cheaply there; rosbridge only sends
    // topics we subscribed to, so the extra parse is near-zero frequency.

    // A frame that certainly matched this topic is observed delivery, and a
    // latest-only-only subscriber never reaches handlePublish, so the
    // pending → active promotion must happen here too.
    sub.pending = false;

    const now = Date.now();

    if (sub.isPaused) {
      recordBytes(sub.bandwidth, now, byteSize, mode);
      return true;
    }

    // Walk the callbacks. A `latest-only` subscriber conflates before parse:
    // stash the raw (unparsed) frame string — immutable, so copy-free — and
    // defer the JSON.parse to a drain that parses only the survivor. The stash
    // is unconditional: a frame arriving inside a closed window supersedes the
    // pending one instead of being discarded, because the mode promises the
    // newest frame reaches the callback and a burst that ends inside a closed
    // window has no later frame to restate it. The drain is armed for the
    // moment the window reopens, and `lastDeliveredAt` moves at delivery.
    //
    // `immediate` subscribers stay a leading-edge gate and fall through to the
    // normal parse + `handlePublish` path.
    let anyImmediateWantsThis = false;
    for (const [cb, entry] of sub.callbacks) {
      const interval = effectiveMinInterval(
        entry.userMinIntervalMs,
        entry.disableAdaptive,
        sub.bandwidth,
      );

      if (entry.dispatchMode === 'latest-only') {
        entry.pending = { raw: data, receivedAt: now, schemaName: sub.schemaName };
        if (entry.drainTimer === null) {
          entry.drainTimer = setTimeout(
            () => this.drainLatestOnly(topic, cb, entry),
            Math.max(0, interval - (now - entry.lastDeliveredAt)),
          );
        }
        continue;
      }

      if (interval <= 0 || now - entry.lastDeliveredAt >= interval) {
        anyImmediateWantsThis = true;
      }
    }

    // An immediate subscriber needs the parsed message: let the frame through
    // to JSON.parse + handlePublish, which does the bytes/breaker accounting.
    if (anyImmediateWantsThis) return false;

    // Nothing immediate wanted it (all eligible callbacks were latest-only, or
    // none were eligible). Account here and skip the parse.
    recordBytes(sub.bandwidth, now, byteSize, mode);
    sub.breaker.recordObservation(now, sub.bandwidth.bytesPerSec, getMaxLagMs());

    return true;
  }

  private handlePublish(msg: Record<string, unknown>, byteSize: number, mode: ThrottleMode): void {
    const topic = msg.topic as string;
    const msgData = (msg.msg ?? {}) as Record<string, unknown>;

    const sub = this.activeSubscriptions.get(topic);
    if (!sub) return;
    // Delivery on a typeless subscription proves the bridge established it
    // (it resolved the type from a live publisher): promote pending → active.
    sub.pending = false;
    if (sub.isPaused) return;

    const now = Date.now();
    recordBytes(sub.bandwidth, now, byteSize, mode);
    sub.breaker.recordObservation(now, sub.bandwidth.bytesPerSec, getMaxLagMs());

    // Single pass over callbacks: collect those whose throttle window allows
    // delivery. Avoids recomputing `effectiveMinInterval` in a second loop.
    // `latest-only` callbacks are skipped here — they were stashed and armed
    // for deferred delivery in `tryDropPublishBeforeParse`, upstream of parse.
    const deliverTo: Array<[(msg: RosMessage) => void, RosbridgeCallbackEntry]> = [];
    for (const [cb, entry] of sub.callbacks) {
      if (entry.dispatchMode === 'latest-only') continue;
      const interval = effectiveMinInterval(
        entry.userMinIntervalMs,
        entry.disableAdaptive,
        sub.bandwidth,
      );
      if (interval <= 0 || now - entry.lastDeliveredAt >= interval) {
        deliverTo.push([cb, entry]);
      }
    }
    if (deliverTo.length === 0) return;

    const rosMsg: RosMessage = {
      topic,
      schemaName: sub.schemaName,
      encoding: 'json',
      data: msgData,
      receiveTime: {
        sec: Math.floor(now / 1000),
        nsec: (now % 1000) * 1_000_000,
      },
      byteSize,
    };

    for (const [cb, entry] of deliverTo) {
      entry.lastDeliveredAt = now;
      try {
        cb(rosMsg);
      } catch (err) {
        this.logger.error('[RosbridgeClient] Subscriber callback error:', err);
      }
    }
  }

  /**
   * Drain one `latest-only` callback's pending frame: parse the survivor and
   * deliver it. State (`pending`, `drainTimer`) is cleared *before* the
   * callback runs, so a throwing callback never wedges future delivery. Bails
   * if the subscription was torn down or paused while the drain was armed (no
   * post-teardown delivery).
   */
  private drainLatestOnly(
    topic: string,
    cb: (msg: RosMessage) => void,
    entry: RosbridgeCallbackEntry,
  ): void {
    entry.drainTimer = null;
    const pending = entry.pending;
    if (!pending) return;

    const sub = this.activeSubscriptions.get(topic);
    if (!sub || sub.isPaused) {
      entry.pending = null;
      return;
    }

    // Re-check the window before delivering. The adaptive interval can widen
    // between arming and firing, and a drain armed under the older, narrower
    // interval must not deliver early on the strength of a stale deadline.
    // Re-arm for the remainder instead; the pending frame is kept, so it is
    // deferred rather than lost.
    const nowMs = Date.now();
    const interval = effectiveMinInterval(
      entry.userMinIntervalMs,
      entry.disableAdaptive,
      sub.bandwidth,
    );
    const remaining = interval - (nowMs - entry.lastDeliveredAt);
    if (remaining > 0) {
      entry.drainTimer = setTimeout(() => this.drainLatestOnly(topic, cb, entry), remaining);
      return;
    }

    entry.pending = null;

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(pending.raw) as Record<string, unknown>;
    } catch {
      return; // malformed frame; nothing to deliver, and no window consumed
    }

    entry.lastDeliveredAt = nowMs;

    const rosMsg: RosMessage = {
      topic,
      schemaName: pending.schemaName,
      encoding: 'json',
      data: (parsed.msg ?? {}) as Record<string, unknown>,
      receiveTime: {
        sec: Math.floor(pending.receivedAt / 1000),
        nsec: (pending.receivedAt % 1000) * 1_000_000,
      },
      byteSize: pending.raw.length,
    };
    try {
      cb(rosMsg);
    } catch (err) {
      this.logger.error('[RosbridgeClient] Subscriber callback error:', err);
    }
  }

  /** Cancel one callback's armed drain and drop its pending frame. */
  private cancelDrain(entry: RosbridgeCallbackEntry): void {
    if (entry.drainTimer !== null) {
      clearTimeout(entry.drainTimer);
      entry.drainTimer = null;
    }
    entry.pending = null;
  }

  /** Cancel every armed drain on a subscription (teardown / pause). */
  private cancelAllDrains(sub: {
    callbacks: Map<(msg: RosMessage) => void, RosbridgeCallbackEntry>;
  }): void {
    for (const entry of sub.callbacks.values()) this.cancelDrain(entry);
  }

  /**
   * Deliver an `action_feedback` frame to the dispatching goal's callback.
   * Correlation is the dispatch `id` alone (the frame carries no goal UUID).
   * Frames for unknown ids — another client's goal relayed by a confused
   * bridge, or a frame racing past its own terminal `action_result` — are
   * dropped. A throwing callback is logged and never affects the goal or the
   * connection.
   */
  private handleActionFeedback(msg: Record<string, unknown>): void {
    const pending = this.pendingActionGoals.get(msg.id as string);
    if (!pending) return;
    // A server only feeds back on a goal it is executing, so the frame is
    // acceptance evidence whether or not anyone registered a callback for it.
    // (In practice the bridge is only asked to relay feedback when one was,
    // which is why this is the earliest evidence rather than the only one.)
    pending.goal.accept();
    if (!pending.onFeedback) return;
    try {
      pending.onFeedback((msg.values ?? {}) as Record<string, unknown>);
    } catch (err) {
      this.logger.error('[RosbridgeClient] Action feedback callback error:', err);
    }
  }

  /**
   * Settle a goal dispatch from its terminal `action_result` frame. Exactly
   * one arrives per dispatch. `result` on the frame reports *op* success, not
   * goal success: a canceled or aborted goal arrives with `result: true` and
   * its `GoalStatus` in `status`, and resolves the outcome — the lifecycle
   * was observed to its end.
   */
  private handleActionResult(msg: Record<string, unknown>): void {
    const id = msg.id as string;
    const pending = this.pendingActionGoals.get(id);
    if (!pending) return;

    const opSucceeded = msg.result === true || msg.result === 'true';
    if (!opSucceeded) {
      // On failure frames `values` is a bare string from the server. The two
      // known strings (pinned in docs/PROTOCOLS.md, present on every
      // maintained rosbridge branch) are matched exactly; the text is the
      // only classification signal the wire carries. Anything else is
      // relayed verbatim as 'server-error'.
      const detail = typeof msg.values === 'string' ? msg.values : 'Action goal failed';
      const reason =
        detail === 'Action goal was rejected'
          ? 'rejected'
          : detail === 'No action server available'
            ? 'unavailable'
            : 'server-error';
      // Refusal is the one failure text that reports on the server's
      // decision. Everything else — no server, an unrecognized string — ends
      // the goal without saying whether it was ever taken on, and the
      // settlement reports that as `'unobservable'`.
      pending.goal.reject(new ActionGoalError(reason, pending.action, detail));
      return;
    }

    // A terminal at all implies the goal ran, which implies it was accepted.
    // The status-0 disowning case never arises on this transport (the
    // bridge's action client holds a standing result request from
    // acceptance), so there is no terminal here that fails to imply it.
    pending.goal.accept();
    pending.goal.resolve({
      status: msg.status as number,
      result: (msg.values ?? {}) as Record<string, unknown>,
    });
  }

  /**
   * Register one `call_service` frame under its `id` and write it. The entry
   * leaves the map on the first of: its response frame
   * ({@link handleServiceResponse} takes it, which stops its timer, then calls
   * `resolve` or `reject`), `onTimeout` after `timeoutMs` with no frame, or
   * connection close (`cleanupConnection()` rejects every entry through
   * `PendingCalls.rejectAll`). `startedAt` is the
   * latency-sample start, or null for a call whose answer is no sample.
   *
   * A `send` that throws propagates to the caller and leaves the entry
   * registered until its timeout or the close. `callService` and the fence
   * call this inside a promise executor, so the throw rejects their promise.
   */
  private issueServiceCall(
    frame: ServiceCallFrame,
    /** `null`: no timer here, the caller drops the entry itself. */
    timeoutMs: number | null,
    startedAt: number | null,
    handlers: {
      resolve: (result: Record<string, unknown>) => void;
      reject: (error: Error) => void;
      onTimeout: () => void;
    },
  ): void {
    this.pendingServiceCalls.add(
      frame.id,
      { resolve: handlers.resolve, reject: handlers.reject, startedAt, service: frame.service },
      timeoutMs,
      () => handlers.onTimeout(),
    );
    this.send({ op: 'call_service', ...frame });
  }

  private handleServiceResponse(msg: Record<string, unknown>): void {
    const pending = this.pendingServiceCalls.take(msg.id as string);
    if (!pending) return;

    // A matched response frame is a completed round trip whether the service
    // succeeded or failed, so both report (ADR 0015 decision 1). A timeout
    // does not: nothing came back, so there is no round trip to time. Nor
    // does rosbridge's own "Timeout exceeded": it arrives when the bridge
    // gives up waiting on the service, so it times that wait, not the link
    // (ADR 0016).
    const success = msg.result === true || msg.result === 'true';
    const errorMsg = typeof msg.values === 'string' ? msg.values : 'Service call failed';
    if (pending.startedAt !== null && (success || !isRosbridgeTimeout(errorMsg))) {
      this.reportLatency(pending.startedAt);
    }

    if (success) {
      const values = (msg.values ?? {}) as Record<string, unknown>;
      this.rosapi.answered(pending.service);
      pending.resolve(values);
    } else {
      if (isRosapiRefusal(pending.service, errorMsg)) this.noteRosapiRefusal();
      pending.reject(new Error(errorMsg));
    }
  }

  // ── Private: discovery state (ADR 0034) ────────────────────────────────

  /**
   * A rosapi call answered "does not exist". While no name of rosapi's is
   * known, the other name is tried (ADR 0040).
   *
   * One refusal is not enough to mark the lists (a busy rosapi can miss
   * rosbridge's 1.0 s readiness wait), so ask `get_time` once,
   * {@link ROSAPI_CONFIRM_DELAY_MS} later; only a second refusal marks them
   * (decision 5), without waiting for a trial that gets no reply. Nothing is
   * confirmed while a confirmation is pending, or once both lists are already
   * marked: a dead rosapi then costs the refresh's own refused call, plus the
   * trial when no name was ever found.
   *
   * Nothing is asked while a `disconnect()` waits for its fence.
   */
  private noteRosapiRefusal(): void {
    if (this.disconnecting) return;
    this.rosapi.refused();
    if (this.rosapiConfirmTimer || this.rosapiConfirmInFlight) return;
    if (this.rosapiMarkedGone()) return;
    this.rosapiConfirmTimer = setTimeout(() => {
      this.rosapiConfirmTimer = null;
      this.confirmRosapiRefusal();
    }, ROSAPI_CONFIRM_DELAY_MS);
  }

  private confirmRosapiRefusal(): void {
    if (!this.ws || this.status !== 'connected') return;
    this.rosapiConfirmInFlight = true;
    const id = `discovery_confirm:${++this.serviceCallCounter}`;
    const service = this.rosapi.service('get_time');
    const settle = (): boolean => {
      // A confirmation cut short by a disconnect belongs to no connection.
      const current = this.rosapiConfirmInFlight;
      this.rosapiConfirmInFlight = false;
      return current;
    };
    this.issueServiceCall({ id, service, args: {} }, ROSAPI_LOOKUP_TIMEOUT_MS, null, {
      resolve: () => {
        settle();
        this.tellVerdict('answered');
      },
      reject: (err) => {
        if (!settle()) return;
        if (!isRosapiRefusal(service, err.message)) {
          this.tellVerdict('unsettled');
          return;
        }
        const gone = { state: 'unavailable', reason: 'helper-missing' } as const;
        this.discovery.set({ topics: gone, services: gone });
        this.tellVerdict('gone');
      },
      onTimeout: () => {
        settle();
        this.tellVerdict('unsettled');
      },
    });
  }

  /**
   * What the confirming ask after a refusal finds: rosapi is `'gone'` (at
   * once when the lists are already marked so), it `'answered'`, or nothing
   * was learned: no answer came, the connection ended, or no ask is due.
   */
  private rosapiVerdict(): Promise<RosapiVerdict> {
    if (this.rosapiMarkedGone()) return Promise.resolve('gone');
    if (!this.rosapiConfirmTimer && !this.rosapiConfirmInFlight) {
      return Promise.resolve('unsettled');
    }
    return new Promise((resolve) => this.verdictWaiters.push(resolve));
  }

  private tellVerdict(verdict: RosapiVerdict): void {
    for (const resolve of this.verdictWaiters.splice(0)) resolve(verdict);
  }

  /**
   * A read of `list` was applied: it is available, and an earlier refusal is
   * cleared (decision 7). Called where each read lands in the list, after the
   * list holds it, so a listener reading the list sees the new contents; a
   * read the client sets aside (an empty answer it retries) changes nothing.
   */
  private markListRead(list: DiscoveryList): void {
    if (!this.isConnected) return;
    this.discovery.set({ [list]: { state: 'available' } });
  }

  private rosapiMarkedGone(): boolean {
    const marked = (list: 'topics' | 'services'): boolean => {
      const s = this.discovery.of(list);
      return s.state === 'unavailable' && s.reason === 'helper-missing';
    };
    return marked('topics') && marked('services');
  }

  /**
   * Drop any pending confirmation. The state itself returns to not read yet
   * in {@link emptyConnectionLists}, once the socket is released.
   */
  private stopRosapiConfirm(): void {
    if (this.rosapiConfirmTimer) {
      clearTimeout(this.rosapiConfirmTimer);
      this.rosapiConfirmTimer = null;
    }
    this.rosapiConfirmInFlight = false;
    this.tellVerdict('unsettled');
  }

  getDiscoveryState(): DiscoveryState {
    return this.discovery.get();
  }

  onDiscoveryStateChange(cb: (state: DiscoveryState) => void): () => void {
    return this.discovery.onChange(cb);
  }

  // ── Private: topic management ──────────────────────────────────────────

  private unsubscribeTopic(topic: string): void {
    const sub = this.activeSubscriptions.get(topic);
    if (sub) this.cancelAllDrains(sub);
    sub?.breaker.destroy();
    // `breakerListeners` are owned by the caller of `onBreakerStateChange`,
    // not by the subscription. Their cleanup happens through the unsubscribe
    // function that `onBreakerStateChange` returns.

    this.activeSubscriptions.delete(topic);
    if (this.ws && this.status === 'connected' && !sub?.isPaused) {
      this.send({ op: 'unsubscribe', topic });
    }
  }

  getSubscriptionState(topic: string): SubscriptionState {
    const sub = this.activeSubscriptions.get(topic);
    if (!sub) return 'none';
    return sub.pending ? 'pending' : 'active';
  }

  // ── IProtocolClient: circuit breaker controls ─────────────────────────────

  getBreakerState(topic: string): CircuitBreakerState {
    return this.activeSubscriptions.get(topic)?.breaker.getState() ?? 'closed';
  }

  getBreakerNextRetryAt(topic: string): number | null {
    return this.activeSubscriptions.get(topic)?.breaker.getNextRetryAt() ?? null;
  }

  getSubscriptionStats(topic: string): SubscriptionStats | null {
    const sub = this.activeSubscriptions.get(topic);
    if (!sub) return null;
    const mode = this.getThrottleMode();
    return {
      adaptiveMinIntervalMs: sub.bandwidth.adaptiveMinIntervalMs,
      bucketLabel: getTrackerBucketLabel(sub.bandwidth, mode),
      bytesPerSec: sub.bandwidth.bytesPerSec,
    };
  }

  breakerRetry(topic: string): void {
    this.activeSubscriptions.get(topic)?.breaker.retry();
  }

  breakerDisable(topic: string): void {
    this.activeSubscriptions.get(topic)?.breaker.disable();
  }

  onBreakerStateChange(topic: string, cb: (state: CircuitBreakerState) => void): () => void {
    return this.breakerListeners.add(topic, cb);
  }

  // ── Private: latency ────────────────────────────────────────────────────

  /**
   * Report one round trip to the consumer's `onLatency`. Never lets a
   * throwing consumer callback affect protocol operation: metrics are an
   * observer of the connection, never a participant in it.
   */
  private reportLatency(startedAt: number): void {
    const ms = roundTripMs(startedAt);
    if (!this.onLatency || ms === null) return;
    try {
      this.onLatency(ms);
    } catch {
      // metrics must never affect protocol operation
    }
  }

  // ── Private: latency probe ──────────────────────────────────────────────

  /**
   * Measure round-trip time on an otherwise idle connection.
   *
   * `/rosapi/get_time` is the right call for this and `/rosapi/topics` was
   * not. It is purpose-built, read-only and payload-free: the handler reads a
   * clock and returns it, so the probe carries no graph data, allocates
   * nothing on the robot and writes nothing to its log.
   * `rosapi_msgs/srv/GetTime` traces to 2012 in the ROS 1 tree and moved into
   * `rosapi_msgs` for ROS 2 in October 2021, predating every maintained
   * branch, and the node registers it unconditionally rather than behind a
   * glob.
   *
   * Up to 0.1.12 this probe also fed its `/rosapi/topics` answer back into the
   * topic list, so a measurement silently doubled as mid-session discovery.
   * That coupling was deliberate but it made the two transports fail
   * differently, hiding a stale-topic-list bug on rosbridge that reproduced on
   * Foxglove. Discovery is now its own declared timer ({@link startTopicsPoll})
   * and this measures and nothing else (ADR 0015 decisions 3 and 4).
   *
   * When to probe, how long to wait and when to give up are
   * {@link LatencyProbe}'s rules, shared with Zenoh: a "does not exist" answer
   * stops the probe for the rest of the connection at once (a server without
   * the service will refuse every retry too), and silence stops
   * it only after three misses in a row, because a blocked call and one slow
   * answer look the same to a single 5 s wait. A connection that closes is
   * not a failed call: `cleanupConnection()` stops the probe before it
   * rejects the pending calls, so the close does not stop it or log.
   */
  private sendLatencyProbe(attempt: LatencyProbeAttempt): (() => void) | null {
    if (!this.ws || this.status !== 'connected') return null;
    const id = `latency_probe:${++this.serviceCallCounter}`;
    // No timeout here: the probe's own 5 s wait owns it, and drops this entry
    // through the function returned below. No `reportLatency` either:
    // `handleServiceResponse` reports the probe's response frame as it does
    // any call's, and skips rosbridge's own "Timeout exceeded" for both.
    const service = this.rosapi.service('get_time');
    this.issueServiceCall({ id, service, args: {} }, null, roundTripStart(), {
      resolve: () => attempt.answered(),
      // Only "does not exist" says every retry will be refused too. rosbridge's
      // own "Timeout exceeded" says rosapi gave no answer, so it is left to
      // the probe's wait to count as a miss: a robot whose
      // `default_call_service_timeout` is under 5 s sends it inside that wait.
      // Any other failure frame is the server answering: a round trip.
      // Finding rosapi under its other name starts a stopped probe again.
      reject: (err) => {
        if (isRosapiRefusal(service, err.message)) attempt.refused(err.message);
        else if (!isRosbridgeTimeout(err.message)) attempt.answered();
      },
      onTimeout: () => {},
    });
    return () => {
      this.pendingServiceCalls.take(id);
    };
  }

  // ── Private: cleanup ───────────────────────────────────────────────────

  private cleanupConnection(): void {
    this.clearConnectionTimeout();
    this.stopServicesPoll();
    this.stopTopicsPoll();
    this.stopTopicsRetry();
    this.stopWaitingRereads();
    this.fragments.clear();
    // A command from before the drop must not reach the next connection.
    this.controlOutbox.clear();
    this.firstMessages.clear();
    this.leavingTopics.clear();
    for (const sub of this.activeSubscriptions.values()) {
      this.cancelAllDrains(sub);
      // Destroy the breaker so its cooldown timer can't outlive the
      // connection and fire half_open into the next one.
      sub.breaker.destroy();
    }
    this.activeSubscriptions.clear();

    // Before the rejections below: a probe rejected with "Connection closed"
    // would otherwise stop the probe and log a server fault that is not one.
    // The next connection's onopen starts a new probe.
    this.latencyProbe.stop();
    this.stopRosapiConfirm();
    this.pendingServiceCalls.rejectAll('Connection closed');
    this.stopActionTypeReads();
    this.rosapi.reset();

    // Dispatch correlation is connection-scoped: the per-connection handler
    // server-side owns the goal, so once this connection ends the terminal
    // outcome is permanently unobservable — while the robot may keep
    // executing. That asymmetry is exactly what the 'disconnected' reason
    // exists to signal; goal failure it is not.
    // Copy first: ending a goal removes its entry. With no evidence before
    // now, the settlement reports acceptance `'unobservable'`: the answer to
    // whether the goal was ever accepted went with the outcome.
    for (const pending of [...this.pendingActionGoals.values()]) {
      pending.goal.reject(
        new ActionGoalError(
          'disconnected',
          pending.action,
          'Connection closed before the goal reached a terminal state.',
        ),
      );
    }

    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      for (const topic of this.advertisedTopics.keys()) {
        try {
          this.send({ op: 'unadvertise', topic });
        } catch {
          // best effort
        }
      }
    }

    this.advertisedTopics.clear();
  }

  /**
   * The lists belong to the connection that read them: an unexpected drop
   * empties them too, so the reconnect's discovery reports the robot again
   * even when it serves the same topics and services. Called only once the
   * socket is released, as FoxgloveClient's cleanup does, so a call or
   * subscribe made from a services or discovery state listener sees no
   * connection instead of queuing on a closing one. Both lists return to not
   * read yet here for the same reason (ADR 0034 decision 7), before the
   * services listeners hear the emptied list: an empty list next to
   * 'available' would read as a robot with no services.
   */
  private emptyConnectionLists(): void {
    this.discoveredTopics = [];
    const hadServices = this.availableServices.length > 0;
    this.availableServices = [];
    this.discovery.reset();
    if (hadServices) this.notifyServicesChanged();
  }

  private cleanup(): void {
    this.cleanupConnection();
    this.reconnect.cancel();

    if (this.ws) {
      // Detach handlers before close (mirroring FoxgloveClient.cleanup).
      // Otherwise a late onclose from a stale socket — e.g. a timed-out
      // CONNECTING socket whose close lands after a reconnect succeeded —
      // fires handleClose into the live connection's state and tears it down.
      abandonSocket(this.ws);
      this.ws = null;
    }
    this.emptyConnectionLists();
  }

  private clearConnectionTimeout(): void {
    if (this.connectionTimeoutTimer) {
      clearTimeout(this.connectionTimeoutTimer);
      this.connectionTimeoutTimer = null;
    }
  }

  // ── Private: helpers ───────────────────────────────────────────────────

  private send(msg: Record<string, unknown>): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  /**
   * Build a rosbridge `subscribe` frame, omitting `type` when the message type
   * is not yet known. A topic subscribed before topic discovery has populated
   * `discoveredTopics` (a startup race) has an empty `schemaName`; sending
   * `type:""` makes a stock rosbridge_server run `get_message_class("")`, throw
   * InvalidTypeStringException, log a rosout ERROR, and silently drop the
   * subscription (zero delivery, no self-heal until reconnect). With `type`
   * absent, rosbridge resolves the type from the live publisher instead.
   *
   * The wire policy is read from the subscription rather than passed in, so
   * every path that re-sends a frame -- the discovery self-heal, the breaker's
   * half-open replay, a policy change -- carries the current merged values
   * without having to thread them through.
   */
  private buildSubscribeFrame(topic: string, schemaName: string): Record<string, unknown> {
    const policy = this.activeSubscriptions.get(topic)?.wirePolicy ?? OPEN_WIRE_POLICY;
    const frame: Record<string, unknown> = {
      op: 'subscribe',
      topic,
      throttle_rate: policy.throttleRateMs,
      queue_length: policy.queueLength,
    };
    if (schemaName) frame.type = schemaName;
    return frame;
  }

  /**
   * Recompute a topic's merged wire policy and re-subscribe in place when it
   * changed. Called whenever the topic's consumer set changes: a second
   * consumer joining can only loosen the policy, and the loosest consumer
   * leaving can only tighten it.
   *
   * The re-subscribe carries no preceding `unsubscribe`. rosbridge keys a
   * subscription by client and topic and updates it in place, so a bare frame
   * is enough, and an `unsubscribe` would open the server's teardown flush
   * race (a pending message dropped by `QueueMessageHandler.finish`) for no
   * gain. A paused subscription is left off the wire; the breaker's half-open
   * replay reads the stored policy when it re-subscribes.
   */
  private syncWirePolicy(topic: string): void {
    const sub = this.activeSubscriptions.get(topic);
    if (!sub) return;
    const next = mergeWirePolicy(sub.callbacks);
    if (sameWirePolicy(next, sub.wirePolicy)) return;
    sub.wirePolicy = next;
    if (sub.isPaused) return;
    this.send(this.buildSubscribeFrame(topic, sub.schemaName));
  }

  private setStatus(status: ConnectionStatus): void {
    if (this.status === status) return;
    this.status = status;
    this.statusListeners.emit(status);
  }

  private notifyTopicsChanged(): void {
    this.topicsListeners.emit(this.topicsWithSource());
  }

  private log(message: string): void {
    const timestamp = new Date().toISOString().substring(11, 23);
    const formatted = `[${timestamp}] ${message}`;
    this.logger.log(`[RosbridgeClient] ${formatted}`); // guarded: see safeLogger
    this.logListeners.emit(formatted);
  }
}
