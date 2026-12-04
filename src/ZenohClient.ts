// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * ZenohClient: the third `IProtocolClient`, built stage by stage.
 *
 * The session lifecycle works: connect, the lease, disconnect and the
 * automatic reconnect. So do the topic and service lists, from the robot's
 * liveliness tokens. The methods of the later stages (subscribe, publish,
 * service calls, schemas) still throw `Not implemented; v0.2.0`. The
 * class stays unexported from `src/index.ts` until actions work on it.
 *
 * `ProtocolManager.connect` throws a clear "Zenoh support is planned for
 * v0.2.0" error when called with `protocol: 'zenoh'`, so the only way to
 * reach this stub is to read the source, which is the intent. The file
 * documents what the v0.2.0 implementation must cover.
 *
 * The planned implementation (ADR 0030) is a native Zenoh session client
 * over the global `WebSocket`, with no runtime dependency, talking to the
 * robot's `rmw_zenohd` router on a `ws/` listener. It maps ROS topic and
 * service names to Zenoh key expressions via the `rmw_zenoh` convention and
 * decodes CDR for ROS 2 message payloads.
 */

import type {
  ActionGoalHandle,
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
  TopicEndpoints,
  TopicInfo,
  ProtocolClientOptions,
  ProtocolLogger,
} from './types';
import { abandonSocket } from './abandonSocket';
import { DiscoveryStateHolder } from './discoveryState';
import { connectAbortReason, validateBackgroundIntervalMs } from './errors';
import { ListenerSet } from './listeners';
import { randomBytes } from './randomBytes';
import { ReconnectCycle } from './ReconnectCycle';
import { RosGraph } from './rmwZenoh/graph';
import { nodeToken } from './rmwZenoh/keyexpr';
import { safeLogger } from './safeLogger';
import { distinctTopics, notKnown } from './topicEndpoints';
import { withSource } from './topicSource';
import { CLIENT_LEASE_MS, ZenohSession, type SessionEnd } from './zenoh/session';

/** Every liveliness token of every ROS domain: the domain is read from them (ADR 0030 decision 13). */
const GRAPH_KEY = '@ros2_lv/**';

/** Lowercase hex of `bytes`, the form a token carries a Zenoh session id in. */
function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

const NOT_IMPLEMENTED = (): Error => new Error('Not implemented; v0.2.0');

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
/** How long a latency probe waits for its D_FINAL before the probe latches off. */
const LATENCY_PROBE_TIMEOUT_MS = 5_000;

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

export class ZenohClient implements IProtocolClient {
  private readonly logger: ProtocolLogger;
  private readonly reconnect: ReconnectCycle;
  /** `getTopicEndpoints` may answer from the graph (ADR 0025 decision 8). */
  private readonly readTopicEndpoints: boolean;
  private readonly onLatency: ((rttMs: number) => void) | undefined;
  private readonly latencyProbeMs: number;
  private latencyProbeTimer: ReturnType<typeof setInterval> | null = null;
  /** The probe waiting for its D_FINAL on the current session, if any. */
  private latencyProbe: {
    interestId: number;
    startedAt: number;
    timer: ReturnType<typeof setTimeout>;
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
   * The robot's graph from the liveliness tokens (stage 2). The domain is
   * detected; the `domainId` setting that pins it lands with the export.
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
  /** The lists as last handed to their listeners, to tell a change. */
  private lastTopicsKey = '[]';
  private lastServicesKey = '[]';
  /** Topics this client advertises: none until the publish path (stage 4). */
  private readonly advertisedTopics = new Set<string>();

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
    this.latencyProbeMs = options?.latencyProbeMs ?? DEFAULT_LATENCY_PROBE_MS;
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

  getRobotTimeStatus(): RobotTimeStatus {
    // ADR 0037: the client will feed an EstimatedClock from each sample's
    // attachment source_timestamp, and from /clock under sim time.
    return { source: 'unknown', simTime: null, sampleAgeMs: null };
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
    // ADR 0028: the sample's HLC timestamp, when the router stamps samples.
    // Not known until the transport reads one.
    return null;
  }

  // Not `async`: the caller receives the exact promise held in
  // `pendingConnect`, so a cancellation can pre-handle it (ADR 0003).
  connect(url: string, options?: ConnectOptions): Promise<void> {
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
    // takes that attempt's place in the cycle; another address starts afresh.
    if (!this.reconnect.waiting || target !== this.url) this.reconnect.end();
    this.url = target;
    this.intentionalDisconnect = false;
    // Only here: an automatic reconnect attempt keeps the previous reason.
    this.lastError = null;
    // Likewise the domain: an automatic reconnect keeps it, a connect()
    // detects it again (ADR 0030 decision 13.4).
    this.graph.reset({ keepDomain: false });

    this.log(`Opening WebSocket to ${this.url}...`);
    let attempt = this.performConnect();
    if (signal) {
      const onAbort = (): void => {
        this.abortPendingConnect(connectAbortReason(signal));
      };
      signal.addEventListener('abort', onAbort);
      // The signal governs the attempt, never the connection.
      attempt = attempt.finally(() => {
        signal.removeEventListener('abort', onAbort);
      });
    }
    this.pendingConnect = attempt;
    return attempt;
  }

  async disconnect(): Promise<void> {
    this.intentionalDisconnect = true;
    // No cycle runs after a disconnect(), so reconnectAttempt reads 0.
    this.reconnect.end();

    // Stage 1 order (ADR 0030, ADR 0018): a Zenoh CLOSE, then the socket's
    // close with 1000. The outbox drain and the fence ahead of the CLOSE come
    // with the publish path, which is what they protect.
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

  private performConnect(): Promise<void> {
    this.cleanup();
    this.setStatus('connecting');

    return new Promise<void>((resolve, reject) => {
      this.connectResolve = resolve;
      this.connectReject = reject;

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
          try {
            session.receive(new Uint8Array(event.data));
          } catch (err) {
            // Never let a malformed batch escape the socket handler: on Node it
            // kills the process, on React Native release builds it is fatal.
            this.logger.error('[ZenohClient] Error handling inbound batch:', err);
          }
        };

        ws.onerror = (event: Event) => {
          const detail =
            (event as Event & { message?: string }).message ??
            'Handshake failed or connection rejected by the router';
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
    });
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
          this.startLatencyProbe(session);
        },
        onClosed: (cause) => {
          if (this.session !== session) return;
          this.log(`Zenoh session ended: ${cause.kind}.`);
          if (this.session !== session) return;
          if (this.connectReject) this.handleConnectionError(sessionEndError(cause));
          else this.handleDrop();
        },
        // Stage 3 matches keys against subscriptions; none exist yet.
        admitPush: () => false,
        onPush: () => {},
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
          if (interestId === this.latencyProbe?.interestId) {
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
    if (domain === undefined || !this.graphViewComplete) return;
    if (!this.nodeDeclared) {
      this.nodeDeclared = true;
      // The client appears in `ros2 node list`, as any ROS process does.
      session.declareToken(
        nodeToken({
          domainId: domain,
          zid: this.sessionZid,
          nodeId: '0',
          enclave: '/',
          namespace: '/',
          name: `ros_mobile_bridge_${this.sessionZid.slice(0, 8)}`,
        }),
      );
    }
    this.discovery.set({ topics: { state: 'available' }, services: { state: 'available' } });
    if (this.session !== session) return;
    this.announceLists();
  }

  /** Tell each list's listeners its current contents, if they changed since last told. */
  private announceLists(): void {
    const topics = this.graph.topics();
    const topicsKey = JSON.stringify(topics);
    const services = this.graph.services();
    const servicesKey = JSON.stringify(services);
    const session = this.session;
    if (topicsKey !== this.lastTopicsKey) {
      this.lastTopicsKey = topicsKey;
      this.topicsListeners.emit(withSource(topics, this.advertisedTopics));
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
    // it neither reports nor latches off.
    this.stopLatencyProbe();
    this.graphInterest = null;
    this.graphViewComplete = false;
    this.nodeDeclared = false;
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
   * client's node token. A tick while a probe waits sends nothing.
   *
   * No D_FINAL within 5 s latches the probe off for the rest of the
   * connection with one log line, as on rosbridge: a router that does not
   * answer this (an access-control rule denies silently) will not answer the
   * next one either.
   */
  private startLatencyProbe(session: ZenohSession): void {
    this.stopLatencyProbe();
    if (this.latencyProbeMs === 0) return;
    this.latencyProbeTimer = setInterval(() => {
      if (this.session !== session || this.latencyProbe) return;
      const interestId = session.interest(latencyProbeKey(this.sessionZid), 'current');
      this.latencyProbe = {
        interestId,
        startedAt: Date.now(),
        timer: setTimeout(() => {
          this.latencyProbe = null;
          this.log(
            `Latency probe got no answer from the router within ${LATENCY_PROBE_TIMEOUT_MS}ms; ` +
              'probe disabled for this connection.',
          );
          this.stopLatencyProbe();
        }, LATENCY_PROBE_TIMEOUT_MS),
      };
    }, this.latencyProbeMs);
  }

  /** The waiting probe's D_FINAL arrived: report the round trip. */
  private finishLatencyProbe(): void {
    const probe = this.latencyProbe;
    if (!probe) return;
    clearTimeout(probe.timer);
    this.latencyProbe = null;
    if (!this.onLatency) return;
    try {
      this.onLatency(Date.now() - probe.startedAt);
    } catch {
      // metrics must never affect protocol operation
    }
  }

  private stopLatencyProbe(): void {
    if (this.latencyProbeTimer) {
      clearInterval(this.latencyProbeTimer);
      this.latencyProbeTimer = null;
    }
    if (this.latencyProbe) {
      clearTimeout(this.latencyProbe.timer);
      this.latencyProbe = null;
    }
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
    this.announceLists();
  }

  private log(message: string): void {
    const timestamp = new Date().toISOString().substring(11, 23);
    const formatted = `[${timestamp}] ${message}`;
    this.logger.log(`[ZenohClient] ${formatted}`);
    this.logListeners.emit(formatted);
  }

  async getAvailableTopics(): Promise<TopicInfo[]> {
    return withSource(this.graph.topics(), this.advertisedTopics);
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
    _topic: string,
    _onMessage: (msg: RosMessage) => void,
    _options?: SubscribeOptions,
  ): () => void {
    throw NOT_IMPLEMENTED();
  }

  getSubscriptionState(_topic: string): SubscriptionState {
    throw NOT_IMPLEMENTED();
  }

  publish(
    _topic: string,
    _schemaName: string,
    _data: Record<string, unknown>,
    _options?: PublishOptions,
  ): void {
    throw NOT_IMPLEMENTED();
  }

  ensureAdvertised(_topic: string, _schemaName: string): void {
    throw NOT_IMPLEMENTED();
  }

  unadvertise(_topic: string): void {
    throw NOT_IMPLEMENTED();
  }

  getBreakerState(_topic: string): CircuitBreakerState {
    throw NOT_IMPLEMENTED();
  }

  getBreakerNextRetryAt(_topic: string): number | null {
    throw NOT_IMPLEMENTED();
  }

  getSubscriptionStats(_topic: string): SubscriptionStats | null {
    throw NOT_IMPLEMENTED();
  }

  breakerRetry(_topic: string): void {
    throw NOT_IMPLEMENTED();
  }

  breakerDisable(_topic: string): void {
    throw NOT_IMPLEMENTED();
  }

  onBreakerStateChange(_topic: string, _cb: (state: CircuitBreakerState) => void): () => void {
    throw NOT_IMPLEMENTED();
  }

  async callService(
    _service: string,
    _request: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    throw NOT_IMPLEMENTED();
  }

  // Zenoh obligation (ADR 0006, which names v0.3.0; Zenoh moved to v0.2.0 in
  // ADR 0030's 2026-11-01 amendment): `rmw_zenoh` maps action internals onto
  // services and topics over key expressions, so the LCD dispatch contract
  // is satisfiable on this transport.
  sendActionGoal(
    _action: string,
    _actionType: string,
    _goal: Record<string, unknown>,
    _options?: SendActionGoalOptions,
  ): ActionGoalHandle {
    throw NOT_IMPLEMENTED();
  }

  getAvailableServices(): ServiceInfo[] {
    return this.graph.services();
  }

  onServicesChange(cb: (services: ServiceInfo[]) => void): () => void {
    return this.servicesListeners.addWithInitialCall(cb, this.getAvailableServices());
  }

  // Planned (ADR 0021): the shared parameters.ts over this client's
  // callService, with service names read from liveliness tokens. Under
  // rmw_zenoh the per-node parameter services are the only parameter route.

  async getParameterNodes(_options?: CallServiceOptions): Promise<string[]> {
    throw NOT_IMPLEMENTED();
  }

  async listParameters(_node: string, _options?: ListParametersOptions): Promise<string[]> {
    throw NOT_IMPLEMENTED();
  }

  async getParameters(
    _node: string,
    _names: readonly string[],
    _options?: CallServiceOptions,
  ): Promise<ParameterReading[]> {
    throw NOT_IMPLEMENTED();
  }

  async describeParameters(
    _node: string,
    _names: readonly string[],
    _options?: CallServiceOptions,
  ): Promise<ParameterDescription[]> {
    throw NOT_IMPLEMENTED();
  }

  async setParameters(
    _node: string,
    _changes: readonly ParameterChange[],
    _options?: CallServiceOptions,
  ): Promise<ParameterSetResult[]> {
    throw NOT_IMPLEMENTED();
  }

  async setParametersAtomically(
    _node: string,
    _changes: readonly ParameterChange[],
    _options?: CallServiceOptions,
  ): Promise<ParameterAtomicResult> {
    throw NOT_IMPLEMENTED();
  }

  getSchemaTemplate(_schemaName: string): Record<string, unknown> | null {
    throw NOT_IMPLEMENTED();
  }

  async getSchemaDefinition(_schemaName: string): Promise<SchemaDefinition | null> {
    throw NOT_IMPLEMENTED();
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
