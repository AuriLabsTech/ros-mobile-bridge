// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * Public type contracts for ros-mobile-bridge.
 *
 * Every protocol client (Foxglove WS, rosbridge, Zenoh) implements
 * IProtocolClient. Consumer code should program against this interface and
 * pick the transport at runtime via ProtocolManager.
 */

// ─── Messages ────────────────────────────────────────────────────────────────

/**
 * A single ROS message delivered to a subscriber callback.
 *
 * `data` is either a decoded JavaScript object or a raw byte array when the
 * protocol could not decode the payload (no schema available, decode failure).
 * The library decodes CDR and protobuf for Foxglove WS subscriptions when the
 * channel schema is parseable; otherwise it falls back to a `Uint8Array` so the
 * consumer can still inspect the wire bytes.
 *
 * **Zero-copy contract on `Uint8Array` values (v0.1.2+).** When `data` is a
 * `Uint8Array`, it is a *view* into the inbound WebSocket frame's
 * ArrayBuffer, not a copy. The view's `byteOffset` is significant and the
 * underlying buffer is shared with the protocol client. Consumers that hand
 * `data` directly to native bindings which ignore `byteOffset` (some Skia
 * binding paths, some FFI calls) must first materialize an owned copy:
 *
 * ```ts
 * const owned = new Uint8Array(data); // copies if `data` is a view
 * skia.MakeImageFromEncoded(owned);
 * ```
 *
 * The exported `materializeBytes(view)` helper performs this copy and is the
 * recommended way to do it; `new Uint8Array(data)` is the equivalent inline
 * idiom. The helper always copies — it never returns the input view, even
 * when that view already spans its whole buffer — so the result is always
 * safe to retain.
 *
 * The same contract holds for `bytes` fields inside a decoded protobuf
 * message (for example the `data` of a `foxglove.CompressedImage`): each is a
 * view into the same frame, not a copy.
 */
export interface RosMessage {
  /** The topic this message arrived on, as passed to `subscribe`. */
  topic: string;
  /**
   * The message type, spelled as the server advertised it (for example
   * `geometry_msgs/msg/Twist`), or an empty string when the client does not
   * know the type.
   */
  schemaName: string;
  /**
   * The message encoding the server declared for this topic, passed through
   * unchanged: `'json'` and `'cdr'` on the transports shipped today, and on
   * Foxglove WebSocket any other value the server declares, such as
   * `'protobuf'`. It always matches the `encoding` of the same topic in
   * `getAvailableTopics()`.
   *
   * This client decodes `'json'`, `'cdr'` and, on Foxglove WebSocket,
   * `'protobuf'`. A message in any other encoding is delivered with `data` as
   * the raw payload, and the client logs one warning per topic saying so.
   * Treat other values as possible, and branch with a default case: the set
   * belongs to the server, not to this library.
   */
  encoding: string;
  /**
   * The decoded message, or the raw payload when this client could not decode
   * it.
   *
   * A decoded protobuf message uses the field names its `.proto` declares
   * (`frame_id`, not `frameId`). 64-bit integers are `bigint`, `bytes` fields
   * are `Uint8Array`, enums are numbers, and a `google.protobuf.Timestamp` is
   * `{ seconds, nanos }`. A sub-message, a `oneof` member, or an `optional`
   * field the sender did not set is absent; other fields the sender omitted
   * carry protobuf's default. Map fields are plain objects with string keys.
   *
   * Raw bytes mean one of four things: the message is in an encoding this
   * client does not decode (see `encoding`), the server sent no usable
   * description of the type, the description it sent could not be parsed, or
   * the description said the type has no fields and the payload then carried data
   * that contradicts it. A message of a type that genuinely has no fields
   * decodes to `{}` and is not a raw payload, whatever its length on the wire.
   */
  data: Uint8Array | Record<string, unknown>;
  /**
   * A timestamp for this message. It means different things per transport:
   *
   * - **Foxglove WebSocket:** the timestamp the server put on the message
   *   frame. `foxglove_bridge` stamps it with the robot computer's clock (or
   *   its simulated clock under `use_sim_time`) when the message reached the
   *   bridge, before it was sent. It is not the message's own
   *   `header.stamp`, and not the time this device received it.
   * - **rosbridge:** this device's own clock (`Date.now()`) when the frame
   *   arrived, before any rate cap held it. rosbridge's JSON frames carry no
   *   server timestamp.
   * - **Zenoh:** the Zenoh timestamp the message carries. It is put on by
   *   the robot side (its router, or the program that published), from that
   *   computer's clock. The stored messages a new subscription receives
   *   first keep their original time. Only a message that arrives without a
   *   Zenoh timestamp gets this device's clock instead.
   *
   * So the clocks differ: the robot's on Foxglove WebSocket and Zenoh, this
   * device's on rosbridge. Do not subtract one from the other, and do not
   * read `Date.now()` minus this value as network delay on Foxglove
   * WebSocket or Zenoh: the two clocks are not synchronised. For the time a message
   * was produced, read its `header.stamp` when its type has one.
   */
  receiveTime: {
    /** Whole seconds since the Unix epoch on the clock described above. */
    sec: number;
    /** Nanoseconds past `sec`, from 0 to 999 999 999. */
    nsec: number;
  };
  /**
   * Wire payload size in bytes. Populated by the protocol client so consumers
   * don't have to `JSON.stringify` the parsed data to estimate it (which is
   * prohibitively slow for big messages like camera frames).
   */
  byteSize?: number;
}

/**
 * Whether this client publishes to a topic the server lists.
 *
 * - `'app'`: this client currently advertises the topic, through `publish` or
 *   `ensureAdvertised`, whatever other nodes also publish it.
 * - `'robot'`: the server lists the topic and this client does not currently
 *   advertise it.
 *
 * Useful when a UI wants to mark "this app is publishing here". Which other
 * nodes publish or subscribe is `IProtocolClient.getTopicEndpoints`, not this
 * value.
 */
export type TopicSource = 'robot' | 'app';

/**
 * A topic the connected server currently knows about, as returned by
 * `IProtocolClient.getAvailableTopics` and passed to `onTopicsChange`.
 *
 * - Foxglove WebSocket: the channels the bridge has advertised to this
 *   client; the list changes when the bridge advertises or unadvertises.
 * - rosbridge: the answer of the robot's `/rosapi/topics` service, asked on
 *   connect, on the `discoveryRefreshMs` timer, and on each
 *   `getAvailableTopics()` call while connected.
 * - Zenoh: the topics the robot's nodes publish or subscribe to, on the ROS
 *   domain in use, followed as nodes come and go. A topic with several types
 *   is listed once per type.
 */
export interface TopicInfo {
  /** The topic name, for example `/cmd_vel`. */
  topic: string;
  /**
   * The message type, spelled as the server advertised it (for example
   * `geometry_msgs/msg/Twist`). An empty string when the server listed the
   * topic without a type.
   */
  schemaName: string;
  /**
   * The encoding of this topic's messages: `'json'` on rosbridge; `'cdr'` on
   * Zenoh; on Foxglove WebSocket whatever the bridge declares, usually `'cdr'`. The
   * same value `RosMessage.encoding` carries for this topic.
   */
  encoding: string;
  /**
   * Whether this client publishes to the topic (see {@link TopicSource}),
   * read from the client's own state each time a list is handed out.
   * `getAvailableTopics()` reflects a `publish`, `ensureAdvertised` or
   * `unadvertise` at once. These calls do not fire `onTopicsChange`, which
   * reports changes to the server's list, so a listener sees the new value
   * with the next such change. A topic only this client publishes appears
   * once the server lists it; after `unadvertise`, rosbridge can keep listing
   * it, as `'robot'`, for about 10 s while the bridge holds its publisher.
   * Where `unadvertise` takes effect later (about 1 s on Foxglove WebSocket,
   * see {@link IProtocolClient.unadvertise}), the value stays `'app'` until
   * then.
   */
  source?: TopicSource;
}

/**
 * A service advertised by the connected robot.
 *
 * Discovery is best-effort and protocol-specific:
 * - Foxglove WS: the bridge pushes `advertiseServices` on connect and on
 *   every ROS-graph change.
 * - rosbridge: the client polls `/rosapi/services` on a slow timer because
 *   the bridge has no push notification for service add/remove.
 * - Zenoh: from the service servers in the robot's graph, followed live, one
 *   entry per name and type.
 *
 * `type` is the bare ROS service type (e.g. `std_srvs/srv/Trigger`) when the
 * protocol surfaces it; an empty string otherwise. rosbridge returns empty
 * strings to avoid a multi-roundtrip per-service type lookup.
 */
export interface ServiceInfo {
  /** The service name, for example `/turtle1/teleport_absolute`. */
  name: string;
  /** The bare service type, or an empty string when the transport did not report it (see above). */
  type: string;
}

// ─── Subscription Options ───────────────────────────────────────────────────

/**
 * Options for `IProtocolClient.subscribe`. Used to enforce per-callback rate
 * limiting before message parsing — the dominant JS-thread cost for high-
 * bandwidth topics like compressed camera frames.
 */
export interface SubscribeOptions {
  /**
   * Maximum delivery rate in Hz. Messages within the throttle window are
   * dropped before `JSON.parse` / CDR decode, so a noisy publisher cannot
   * starve the JS thread. `undefined` means deliver every message.
   *
   * `0` is the explicit spelling of "no user cap" and is exactly equivalent to
   * omitting the field. Both are supported and stable: use whichever reads
   * better at the call site, `0` being the natural choice when the value comes
   * from a variable or a settings store. Note that `0` disables only *this*
   * cap; the adaptive throttle still applies its own floor unless
   * {@link SubscribeOptions.disableAdaptive} is also set, so
   * `{ maxFrequency: 0, disableAdaptive: true }` is the supported way to say
   * "deliver every message, gate nothing".
   *
   * On rosbridge the cap also travels to the server, which stops the messages
   * you asked not to receive from crossing the network at all: a cap of `N`
   * asks the bridge to send at most one message every `1000 / N` ms, keeping
   * the newest when it has to choose. An uncapped subscription asks the bridge
   * for everything it has. When several subscriptions share one topic, the
   * loosest cap among them is what reaches the wire, so no subscription is
   * gated by another's choice. Foxglove WebSocket has no equivalent, and caps
   * there are enforced by the client alone.
   */
  maxFrequency?: number;
  /**
   * Opt out of the bandwidth-aware adaptive throttle. By default, when a
   * subscription's sustained bytes/sec crosses an internal threshold the
   * client tightens its effective delivery rate beyond what `maxFrequency`
   * requested, to keep the JS thread responsive for gesture and control
   * work. Set `true` when the device has been sized for the workload and
   * the caller wants raw rate.
   */
  disableAdaptive?: boolean;
  /**
   * The topic's ROS message type (e.g. `'geometry_msgs/msg/Twist'`), supplied
   * up front by the consumer. A hint, trusted only while topic discovery is
   * silent: when the client already knows the topic's type at subscribe time,
   * the hint is ignored, and if discovery later reports a different type the
   * client re-subscribes with the discovered one (discovery wins whenever it
   * disagrees).
   *
   * On rosbridge the hint types the subscribe frame, which establishes the
   * subscription at the bridge immediately, even before any publisher exists;
   * `getSubscriptionState` then reports `'active'` from the start, and
   * delivery begins the instant a publisher appears, without waiting for a
   * discovery poll. On Foxglove WebSocket the field is ignored: the wire
   * subscription requires an advertised channel regardless of the type being
   * known.
   *
   * On Zenoh the field also settles a topic that has publishers of several
   * types: the subscription takes the named one and leaves the others out,
   * where without a name it stays `'pending'`. The callbacks of one topic
   * share one subscription, on every transport, and so one type at a time.
   * On Zenoh these rules pick it, with a warning when a callback named
   * another:
   * - The first type named that a publisher has is used, and holds for as long
   *   as a callback that named it is subscribed. While its publisher is away
   *   the subscription is `'pending'` again.
   * - A type already in use, named or not, is not replaced by another while it
   *   has a publisher: a later subscribe that names another does not change
   *   what the earlier callbacks receive. One exception: a type in use that no
   *   callback named gives way to the type named by the subscribe that opened
   *   the topic, while that callback is subscribed.
   * - While no publisher has a named type and all agree on another, theirs
   *   is used.
   *
   * Publishers of one type can still disagree on its definition (another type
   * hash, as when two machines run different builds of a message package).
   * The subscription is then `'pending'`, with a warning, until they agree,
   * even when the type was in use, and naming the type does not settle it.
   *
   * A callback that must not read another type checks
   * `RosMessage.schemaName`. Two parts of a program that need different
   * types of one topic use a client each.
   *
   * Limitation: only hint a type you know from the robot's interface
   * contract. On rosbridge, a hinted subscription to a topic that does not
   * exist yet is itself an endpoint in the ROS graph, and topic discovery
   * reports a single type per topic (the alphabetically first among its
   * endpoints' types), so a wrong hint can be echoed back to the client as
   * the topic's type. If the wrong hint sorts before the true type, the
   * correction above never triggers and the subscription stays `'active'`
   * but never delivers, indistinguishable from a quiet topic. A wrong hint
   * on a topic with a live publisher at subscribe time is always corrected.
   */
  schemaName?: string;
  /**
   * How surviving messages reach the callback. Defaults to `'immediate'`.
   *
   * - `'immediate'` (default): every message that clears the throttle is
   *   parsed and delivered synchronously, on the message-handler tick. This
   *   is the only behavior prior to v0.1.3; existing subscriptions are
   *   unaffected.
   * - `'latest-only'`: under back-pressure, only the newest message reaches
   *   the callback. Superseded messages are dropped *before* being parsed,
   *   and delivery is deferred off the message-handler tick. Use this for
   *   high-bandwidth topics (raw camera frames) where rendering the freshest
   *   frame matters and intermediate frames are waste.
   *
   * `'latest-only'` collapses a burst to its newest member upstream of the
   * CDR/JSON decode — work an external wrapper cannot avoid, because it only
   * ever sees already-parsed messages. The trade-off: on a binary (CDR) topic
   * the stashed payload is copied to survive the deferral, so `'latest-only'`
   * is parse-cheap but not allocation-free (a copy is far cheaper than the
   * decode it replaces).
   *
   * Rate caps shape *when* the newest message is delivered, never *whether*
   * it is. `maxFrequency` and the adaptive cap set the minimum spacing between
   * deliveries; a message arriving inside a closed window replaces the one
   * waiting rather than being discarded, and is delivered when the window
   * reopens. So the last message before a topic falls silent always arrives,
   * at most one window late. This matters for topics that publish on change
   * and may then go quiet indefinitely (action goal status, an e-stop
   * assertion, a map update): there is no later message to restate a discarded
   * one, so dropping it would leave the callback permanently stale. Since
   * v0.1.9; earlier versions dropped it. A callback that throws is logged and
   * never wedges the subscription; on unsubscribe, disconnect, or a breaker
   * trip any pending message is dropped rather than delivered.
   *
   * `'immediate'` is unchanged and remains leading-edge: its contract is
   * synchronous delivery on the message-handler tick, and a trailing message
   * can only be delivered off it. Choose `'latest-only'` when the freshest
   * value matters more than delivery timing.
   *
   * For lossless delivery that is still deferred off-tick, keep a bounded
   * queue in the callback and drain it yourself — the bound and drop policy
   * are device- and workload-specific, so the library does not pick them:
   *
   * ```ts
   * const MAX = 8; // tune to the device
   * const queue: RosMessage[] = [];
   * let draining = false;
   * client.subscribe('/scan', (msg) => {
   *   if (queue.length >= MAX) queue.shift(); // drop oldest
   *   queue.push(msg);
   *   if (draining) return;
   *   draining = true;
   *   const pump = () => {
   *     const next = queue.shift();
   *     if (!next) { draining = false; return; }
   *     process(next);
   *     setTimeout(pump, 0);
   *   };
   *   setTimeout(pump, 0);
   * });
   * ```
   */
  dispatchMode?: 'immediate' | 'latest-only';
}

// ─── Subscription State ──────────────────────────────────────────────────────

/**
 * Establishment state of a subscription as reported by
 * `IProtocolClient.getSubscriptionState`.
 *
 * - `'none'`: no subscription exists for the topic.
 * - `'pending'`: `subscribe()` was called, but the client cannot yet confirm
 *   the subscription is established at the bridge (the topic is not
 *   advertised / not discovered yet). It activates automatically when the
 *   topic appears.
 * - `'active'`: the subscription is established at the bridge. Establishment,
 *   not delivery: a quiet topic is still `'active'`.
 */
export type SubscriptionState = 'none' | 'pending' | 'active';

// ─── Subscription Circuit Breaker ───────────────────────────────────────────

/**
 * State of the per-subscription circuit breaker.
 *
 * The breaker trips when even the deepest adaptive-throttle bucket can't keep
 * JS-thread lag below a "still saturated" threshold for a sustained period —
 * the workload is fundamentally too heavy for the transport on the current
 * device. While tripped the subscription is unsubscribed at the bridge,
 * freeing the JS thread, network, and memory entirely.
 *
 * - `closed`: normal operation; throttle handles everything.
 * - `tripped_auto`: subscription paused; auto-retry timer running. Cooldown
 *   is exponential (30 s, 60 s, 120 s, 300 s on repeated trips within a
 *   single connection).
 * - `tripped_manual`: subscription paused with no auto-retry. The user
 *   opted out via UI to stop the periodic stutter from failing recovery
 *   attempts.
 * - `half_open`: subscription resumed; the breaker watches lag for ~10 s.
 *   If lag stays low the breaker closes; if it spikes again it re-trips
 *   with a longer cooldown.
 */
export type CircuitBreakerState = 'closed' | 'tripped_auto' | 'tripped_manual' | 'half_open';

// ─── Subscription Stats ─────────────────────────────────────────────────────

/**
 * Snapshot of the adaptive-throttle state for one subscription. Surfaced so
 * consumers can show users when delivery is being capped below what they
 * requested (e.g. a "5 Hz" / "1 Hz" / "0.5 Hz" badge near a widget).
 * `adaptiveMinIntervalMs > 0` means the throttle is actively limiting.
 */
export interface SubscriptionStats {
  /** Effective adaptive cap interval in ms. `0` means no cap. */
  adaptiveMinIntervalMs: number;
  /**
   * Human-readable label for the active bucket: `"none"`, `"10 Hz"`,
   * `"5 Hz"`, `"1 Hz"`, `"0.5 Hz"`. Renderable verbatim.
   */
  bucketLabel: string;
  /**
   * Bytes per second arriving for this subscription, computed at each frame:
   * the bytes of the frames in the past second, divided by the time since the
   * frame just before them, and never by less than one second. A topic slower
   * than one frame a second reads its own average rate. A topic's first frame
   * reads its size per second, which is high for a topic slower than that.
   * After a pause the value reads low until a frame from after the pause
   * starts the span. Useful for diagnostics overlays.
   */
  bytesPerSec: number;
}

// ─── Publish Options ────────────────────────────────────────────────────────

/**
 * Options for `IProtocolClient.publish`.
 */
export interface PublishOptions {
  /**
   * Priority hint.
   *
   * - `'control'`: gesture, E-Stop, and other safety-critical topic
   *   publishes that must not be starved by incoming-message parse work.
   *   The client routes control publishes through a small outbox flushed at
   *   the top of every incoming WebSocket message handler, so they ride out
   *   before the JS thread is consumed by the next parse macrotask.
   *
   *   Multiple control publishes for the **same topic** coalesce — only the
   *   latest value drains. This means a release-the-joystick zero-Twist
   *   queued after N stale-value Twists on `/cmd_vel` sends in one WebSocket
   *   frame rather than draining behind the stale ones. Under sustained
   *   JS-thread saturation the robot stops within one WS round-trip of
   *   release, regardless of how deep the queue grew during the block.
   *   Insertion order across **distinct topics** is preserved.
   * - `'data'` (default): sent directly via synchronous `ws.send`. Most
   *   publishes don't share a tick with parse work and don't benefit from
   *   the outbox indirection. Every data publish is sent; none coalesce, so
   *   one-off events (a button press, a goal) belong here.
   *
   * Publishes on one topic reach the wire in call order whatever their
   * priority: a data publish made while a control publish on the same topic
   * still waits in the outbox sends that control publish first. Control
   * publishes on other topics keep their tick.
   *
   * The library targets ROS 2 explicitly; the names reflect the semantics
   * (Twist on `/cmd_vel`, E-Stop publishes) rather than a generic
   * high/normal pair.
   *
   * The option applies to topic publishes only. An action goal's
   * `cancel()` never goes through the outbox, so it needs no priority.
   */
  priority?: 'control' | 'data';
}

// ─── Service call options ───────────────────────────────────────────────────

/**
 * Options for `IProtocolClient.callService`. Omitting the bag (or every
 * field) preserves the default behavior exactly, including the wire frames
 * sent.
 */
export interface CallServiceOptions {
  /**
   * Per-call timeout in milliseconds. Must be a finite number greater than
   * zero; zero or below throws synchronously, because on rosbridge the wire
   * `timeout: 0` means an *unbounded* server-side wait whose worker survives
   * the client's disconnect, and must never be forwarded.
   *
   * On rosbridge the value is forwarded as the protocol's `timeout` field
   * (seconds), so the bridge itself gives up and returns a failure frame
   * carrying its reason instead of leaving the caller to guess from silence;
   * a local backstop is armed slightly later than the wire deadline, so a
   * reasoned server answer always wins when one is coming and the backstop
   * fires only when no frame will ever arrive (as under a restrictive
   * `services_glob`). On Foxglove WebSocket, which has no wire-level
   * equivalent, the value governs the local timer directly.
   *
   * On Zenoh the value governs the local timer and also travels with the
   * query as its timeout, because the router otherwise ends every query at
   * its own `queries_default_timeout` (600 s in rmw_zenoh's router config,
   * 10 s in a plain zenohd's) whatever the caller allowed. The router is
   * given 1 s more than the value, so a call that runs out rejects with this
   * library's timeout error. Only when the app's timers run more than a
   * second late (a hidden browser tab) can the router's "Timeout" error
   * arrive first, as a failure the robot reported.
   *
   * When omitted, the library's default timeout (30 s) applies. Foxglove
   * WebSocket and rosbridge send no wire field for it; Zenoh sends the 30 s,
   * plus the same 1 s, as the query's timeout.
   *
   * The value must be greater than zero and no more than `2147482647` ms
   * (about 24.8 days: the longest delay a JavaScript timer holds, less the
   * 1 s added above); any other value throws synchronously and nothing is
   * sent.
   */
  timeoutMs?: number;
}

// ─── Parameters ─────────────────────────────────────────────────────────────

/**
 * A ROS 2 parameter value with its type. Every value says what it is, so a
 * write sends exactly that type: the integer `2n` and the double `2` cannot
 * be confused, and an empty array still says what it would hold.
 *
 * Integers are `bigint`, scalar and in arrays, on every transport, the same
 * as 64-bit integers in decoded messages. On rosbridge the bridge sends
 * integers as JSON numbers, so a value beyond 2^53 has already lost
 * precision before the library converts it.
 */
export type ParameterValue =
  | {
      /** ROS 2 `PARAMETER_BOOL`. */
      type: 'bool';
      /** The value. */
      value: boolean;
    }
  | {
      /** ROS 2 `PARAMETER_INTEGER` (64-bit). */
      type: 'integer';
      /** The value. */
      value: bigint;
    }
  | {
      /** ROS 2 `PARAMETER_DOUBLE`. */
      type: 'double';
      /** The value. */
      value: number;
    }
  | {
      /** ROS 2 `PARAMETER_STRING`. */
      type: 'string';
      /** The value. */
      value: string;
    }
  | {
      /** ROS 2 `PARAMETER_BYTE_ARRAY`. */
      type: 'byte_array';
      /** The bytes. */
      value: Uint8Array;
    }
  | {
      /** ROS 2 `PARAMETER_BOOL_ARRAY`. */
      type: 'bool_array';
      /** The values. */
      value: boolean[];
    }
  | {
      /** ROS 2 `PARAMETER_INTEGER_ARRAY` (64-bit). */
      type: 'integer_array';
      /** The values. */
      value: bigint[];
    }
  | {
      /** ROS 2 `PARAMETER_DOUBLE_ARRAY`. */
      type: 'double_array';
      /** The values. */
      value: number[];
    }
  | {
      /** ROS 2 `PARAMETER_STRING_ARRAY`. */
      type: 'string_array';
      /** The values. */
      value: string[];
    };

/** The `type` of a {@link ParameterValue}: one of the nine ROS 2 parameter types. */
export type ParameterType = ParameterValue['type'];

/**
 * What a node holds under one parameter name, as read by
 * `IProtocolClient.getParameters`.
 *
 * - `'set'`: the parameter is declared and has `value`.
 * - `'not-set'`: the parameter is declared and holds no value (a statically
 *   typed parameter never given one, or a dynamically typed one set to
 *   nothing).
 * - `'undeclared'`: the node has no parameter by that name.
 * - `'unreadable'`: the parameter exists and holds a value this transport
 *   cannot carry back. Today that is a byte array over rosbridge, which
 *   refuses to send any reply holding one. `type` says what it holds.
 */
export type ParameterReading =
  | {
      /** The parameter name, as asked for. */
      name: string;
      /** Declared, with a value. */
      state: 'set';
      /** What it holds. */
      value: ParameterValue;
    }
  | {
      /** The parameter name, as asked for. */
      name: string;
      /** Declared, without a value. */
      state: 'not-set';
    }
  | {
      /** The parameter name, as asked for. */
      name: string;
      /** Not declared on this node. */
      state: 'undeclared';
    }
  | {
      /** The parameter name, as asked for. */
      name: string;
      /** Holds a value this transport cannot carry back. */
      state: 'unreadable';
      /** The type of what it holds. */
      type: ParameterType;
    };

/**
 * What a node says about one parameter name, as read by
 * `IProtocolClient.describeParameters`. A declared parameter carries its
 * descriptor; `'undeclared'` means the node has no parameter by that name.
 *
 * `type` is `'not-set'` for a dynamically typed parameter that holds no
 * value. `integerRange` and `floatingPointRange` are present only when the
 * node declared one; a write outside the range is refused by the node.
 */
export type ParameterDescription =
  | {
      /** The parameter name, as asked for. */
      name: string;
      /** Declared on this node. */
      state: 'declared';
      /** Its type; `'not-set'` for a dynamically typed parameter holding no value. */
      type: ParameterType | 'not-set';
      /** The node's description of it, often empty. */
      description: string;
      /** Constraints the node states in words, often empty. */
      additionalConstraints: string;
      /** Whether the node refuses every change to it. */
      readOnly: boolean;
      /** Whether a change may give it a different type. */
      dynamicTyping: boolean;
      /** The allowed integer range, when the node declared one. */
      integerRange?: ParameterRange<bigint>;
      /** The allowed floating-point range, when the node declared one. */
      floatingPointRange?: ParameterRange<number>;
    }
  | {
      /** The parameter name, as asked for. */
      name: string;
      /** Not declared on this node. */
      state: 'undeclared';
    };

/**
 * A range a node declared for a parameter. `step` 0 means any value in the
 * range; otherwise a value must be `from` plus a whole number of steps.
 *
 * On rosbridge an integer bound beyond ±2^53 arrives as a JSON number and is
 * rounded before the library sees it, as integer values are: an int64 limit
 * such as 9223372036854775807 can read back one past the int64 maximum.
 */
export interface ParameterRange<T extends bigint | number> {
  /** The lowest allowed value. */
  from: T;
  /** The highest allowed value. */
  to: T;
  /** The spacing between allowed values; 0 for any. */
  step: T;
}

/** The node's one answer to `IProtocolClient.setParametersAtomically`. */
export interface ParameterAtomicResult {
  /** Whether the node applied every change; false means it applied none. */
  successful: boolean;
  /** The node's reason when it refused. */
  reason: string;
}

/** Options for `IProtocolClient.listParameters`: what to list, and the call's timeout. */
export interface ListParametersOptions extends CallServiceOptions {
  /** List only names under these prefixes (`'a'` lists `a.b`, `a.b.c`). Default: every name. */
  prefixes?: readonly string[];
  /**
   * How many dot-separated levels below a prefix to list. A whole number;
   * 0, the default, lists every level.
   */
  depth?: number;
}

/** One parameter to write: its name as the node declares it, and its new value. */
export interface ParameterChange {
  /** The parameter name, dots included (`a.b.c`). */
  name: string;
  /** The new value. Its `type` is sent as given. */
  value: ParameterValue;
}

/**
 * The node's answer to one change. A refused change carries the node's own
 * `reason` (read-only, wrong type, out of range, a node's own validation).
 */
export interface ParameterSetResult {
  /** The parameter this answer is for. */
  name: string;
  /** Whether the node applied the change. */
  successful: boolean;
  /** The node's reason when it refused; usually empty on success. */
  reason: string;
}

// ─── Actions ────────────────────────────────────────────────────────────────

/**
 * Terminal state of a dispatched action goal, delivered by
 * `ActionGoalHandle.outcome` when the goal's lifecycle ends.
 *
 * A canceled or aborted goal is a resolution, not an error: the lifecycle was
 * observed to its end. So is a disowned goal (`status: 0`): the server itself
 * answered that it no longer knows the goal. `outcome` rejects (with
 * `ActionGoalError`) only when there is no lifecycle to report at all.
 */
export interface ActionGoalOutcome {
  /**
   * The `action_msgs/msg/GoalStatus` value the goal ended with, relayed from
   * the wire verbatim: `4` SUCCEEDED, `5` CANCELED, `6` ABORTED, or `0`
   * STATUS_UNKNOWN — the server's specified answer for a goal it no longer
   * knows, typically one evicted after `result_timeout` (10 s by default on
   * current C++ action servers). Status 0 is entered on positive evidence
   * only, the server's own `get_result` answer, never inferred from silence
   * or a timer. It means no reachable server knows this goal: the goal is
   * not executing on any server the client can see, but nothing is known
   * about how execution ended. Branch on these four values.
   */
  status: number;
  /**
   * The action's result payload (the `<Action>_Result` message), as decoded
   * JSON. Empty object when the action's result type declares no fields, or
   * when the server's answer could not be decoded at all. For a `status: 0`
   * resolution this is the server's zero-filled placeholder and carries no
   * information.
   *
   * Bridges describe the result type in two different shapes, and the
   * library normalizes them: some nest the result under its own member,
   * others inline the result's fields at the top level of the response.
   * Either way this object holds the action's own fields and nothing else,
   * and `status` above is always the goal's terminal status, never a value
   * lifted out of the result.
   *
   * One limit follows from the inlined shape: an action whose result
   * declares a field of its own named `status` collides with the response's
   * terminal status, and the two collapse into one name before the message
   * reaches the library. Such a field is not reported here.
   */
  result: Record<string, unknown>;
}

/**
 * The action server's decision about a dispatched goal.
 *
 * - `'accepted'`: the server took the goal on. Reported from whichever
 *   evidence the transport provides first: the dispatch response, the goal
 *   appearing on the action's status topic, the first per-goal feedback
 *   frame, or any terminal state, since a goal that succeeded, aborted or was
 *   canceled was accepted by definition.
 * - `'rejected'`: the server declined it. The goal never runs and never
 *   enters the status state machine; ROS 2 places refusal outside it.
 * - `'unobservable'`: the goal ended and nothing in its life said either
 *   way. A connection that closed mid-goal, a server that died, a bridge
 *   failure whose text carries no classification.
 *
 * The union may grow, on the `ActionGoalErrorReason` precedent: branch with a
 * default case.
 */
export type ActionGoalAcceptance = 'accepted' | 'rejected' | 'unobservable';

/**
 * Handle returned synchronously by `sendActionGoal`. Every member is present
 * on every transport and resolves by the same rule everywhere; what differs
 * between transports is how promptly the evidence arrives, never what the
 * member means.
 */
export interface ActionGoalHandle {
  /**
   * Resolves when the goal's lifecycle ends: any terminal state (SUCCEEDED,
   * CANCELED, ABORTED) with its result payload, or `status: 0`
   * (STATUS_UNKNOWN) when the server answers that it no longer knows the
   * goal — see `ActionGoalOutcome.status`. Rejects with `ActionGoalError`
   * only when there is no lifecycle to report (dispatch rejected, no
   * server, connection closed mid-goal, server-side error).
   *
   * Never times out on its own: the library cannot distinguish a slow goal
   * from a dead one, so patience is the caller's decision. Race it against a
   * timer (`Promise.race`) and call `cancel()` to give up. A goal that
   * produces no evidence at all (a server that dies mid-goal and never
   * returns) stays pending forever; status 0 requires the server's own
   * answer, so it can never fire from mere silence.
   */
  outcome: Promise<ActionGoalOutcome>;
  /**
   * Request cancellation of this goal. Safe to call at any point in the
   * lifecycle: before the server accepted the goal (server-side no-op if the
   * goal never started), repeatedly, or after the outcome settled (no-op;
   * after a `status: 0` resolution in particular, no reachable server knows
   * the goal, so there is nothing left to cancel). Cancellation is confirmed
   * through `outcome` resolving with status `5` (CANCELED), not through this
   * call, which returns nothing.
   *
   * Never throws. Once `disconnect()` was called, or after the connection
   * dropped, it sends nothing and logs one line: cancel first, then
   * disconnect. `outcome` then rejects with reason `'disconnected'` when the
   * connection closes, or gives the real result if the goal ends before that.
   */
  cancel(): void;
  /**
   * Resolves with the server's decision to execute this goal, on evidence
   * rather than on a clock. **Never rejects**, on any path: it is safe to
   * leave unawaited, and safe to await in a runtime that treats an unhandled
   * rejection as fatal.
   *
   * Promptness is a transport capability, not a per-goal answer. On Foxglove
   * WebSocket the dispatch response carries `bool accepted`, so this normally
   * settles within a round trip. On rosbridge the bridge's own action client
   * sees that field and does not relay it, so the evidence is later and
   * implicit: the first feedback frame, or the terminal. An accepted rosbridge
   * goal that emits no feedback resolves only when it ends, possibly minutes
   * after dispatch. On Zenoh the action server's own `send_goal` answer
   * carries the field, as on Foxglove WebSocket.
   *
   * Feedback counts as evidence only for a goal that registered an
   * `onFeedback` callback. Feedback is opt-in on every transport, and a goal
   * that did not ask for it is never sent any: on Foxglove no feedback
   * subscription is opened, and on rosbridge the bridge is never asked to
   * relay the frames. It costs nothing on Foxglove, where the dispatch
   * response answers first either way. On rosbridge it is the difference
   * between settling at the first frame and settling at the terminal.
   *
   * One case leaves it pending for the life of the connection, and it is the
   * same case that leaves `outcome` pending: a Foxglove goal the server
   * refused whose dispatch response was lost. No status entry ever names a
   * refused goal, so no evidence of either kind arrives. A caller who needs a
   * bounded wait races a timer it owns, which is the same pattern on every
   * transport:
   *
   * ```ts
   * const decided = await Promise.race([
   *   handle.acceptance,
   *   new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), 5_000)),
   * ]);
   * ```
   *
   * No settle order is promised between this and `outcome` when both settle
   * from the same frame. Do not build on microtask ordering.
   */
  acceptance: Promise<ActionGoalAcceptance>;
}

/**
 * Options for `sendActionGoal`.
 */
export interface SendActionGoalOptions {
  /**
   * Per-goal progress callback, registered at dispatch time (the shape every
   * native ROS 2 action client uses). Called with the action's feedback
   * payload (the `<Action>_Feedback` message) as decoded JSON.
   *
   * The contract is best-effort progress: the newest state wins under
   * pressure, and there is no rate guarantee. Feedback is expected to be
   * sampled-shaped (each frame restates current progress; the terminal
   * outcome travels separately), so a skipped frame is restated by the next
   * one. Consumers who need every frame subscribe to the action's feedback
   * topic themselves.
   *
   * A callback that throws is logged and never affects the goal or the
   * connection. No feedback is requested from the bridge when this option is
   * omitted.
   */
  onFeedback?: (feedback: Record<string, unknown>) => void;
}

// ─── Connection ──────────────────────────────────────────────────────────────

/**
 * The state of a client's connection, reported by
 * `IProtocolClient.onStatusChange`.
 *
 * - `'disconnected'`: no connection: before the first `connect()`, after
 *   `disconnect()`, after the socket closed, or after automatic reconnecting
 *   gave up.
 * - `'connecting'`: a connection attempt, first or automatic, is in flight.
 * - `'connected'`: the transport's handshake completed and the client is
 *   usable.
 * - `'error'`: a connection attempt failed, or the server turned out to
 *   speak a different protocol. Read the reason from `getLastError()`.
 *
 * When an established connection drops without `disconnect()`, the status
 * goes to `'disconnected'` on every transport, however the socket failed,
 * and the client reconnects on its own through `'connecting'`. A reconnect
 * attempt that fails reports `'error'` and the next one follows. When the
 * last attempt allowed by {@link ProtocolClientOptions.reconnect} fails, the
 * client gives up and reports `'disconnected'`; `getLastError()` keeps that
 * attempt's failure. A protocol mismatch may end a cycle on any attempt,
 * with `'error'` or `'disconnected'` depending on the transport; either way
 * the client is idle by the rule below and `getLastError()` names it. A
 * failed first `connect()` is not retried; its promise rejects and retrying
 * is the caller's choice.
 *
 * `'disconnected'` or `'error'` with {@link IProtocolClient.reconnectAttempt}
 * at `0` means the client is idle: it does nothing until you call
 * `connect()`. Within a reconnect cycle, `'error'` always means another
 * attempt follows.
 */
export type ConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'error';

/**
 * Which wire protocol to speak. `'foxglove-ws'` is the Foxglove WebSocket v1
 * protocol (`foxglove_bridge`), `'rosbridge'` is the rosbridge v2 JSON
 * protocol (`rosbridge_server`). `'zenoh'` is the Zenoh protocol, spoken to
 * an `rmw_zenoh` router's WebSocket listener.
 */
export type ProtocolType = 'foxglove-ws' | 'rosbridge' | 'zenoh';

/**
 * Whether the server accepts publishing from this client, as returned by
 * {@link IProtocolClient.getPublishPermission}. `'unknown'` means the
 * transport did not say, never "probably yes".
 */
export type PublishPermission = 'allowed' | 'refused' | 'unknown';

/**
 * Whether `ROBOT_NOW` can be resolved right now, as returned by
 * {@link IProtocolClient.getRobotTimeStatus} (ADR 0037).
 */
export interface RobotTimeStatus {
  /**
   * - `'bridge'`: the bridge stamps the field itself on arrival (rosbridge).
   *   Always resolvable.
   * - `'estimate'`: the library fills it from its estimate of robot time,
   *   built from timestamps that already arrive: the server's on Foxglove,
   *   the publishers' on Zenoh.
   * - `'unknown'`: a publish holding `ROBOT_NOW` throws
   *   `RobotTimeUnknownError` now.
   */
  source: 'bridge' | 'estimate' | 'unknown';
  /**
   * Whether the server says it runs on simulated time (`use_sim_time`):
   * `true` or `false` on Foxglove, from the server's `time` capability;
   * `null` where the transport does not say (rosbridge) or before the
   * handshake. This is the bridge's clock mode, never the robot's
   * controllers': a bridge on wall time beside controllers on simulated
   * time is outside what the library can see.
   *
   * On Zenoh there is no bridge: `true` when any node other than this client
   * subscribes to `/clock`, as nodes with `use_sim_time` do, `false` when
   * none does, and `null` until the robot's graph is read and its domain
   * known.
   */
  simTime: boolean | null;
  /**
   * How long ago, in ms on this device's monotonic clock, the newest server
   * timestamp behind the estimate arrived; `null` when there is none, when the
   * source is `'bridge'`, or when this runtime has no monotonic clock (under
   * simulated time the estimate works without one). Apply a tighter limit
   * than the library's if you need one.
   */
  sampleAgeMs: number | null;
}

/**
 * Why the client cannot read one of the robot's lists, in
 * {@link ListDiscoveryState}. A closed set, so each value maps to a remedy:
 *
 * - `'helper-missing'`: a helper the transport depends on is not answering.
 *   On rosbridge, that is the `rosapi` node: it has stopped while the bridge
 *   stays up. Restart the bridge, or launch it with `respawn:=true` so rosapi
 *   comes back on its own. The other cause is a rosapi the client cannot find:
 *   it runs in a ROS namespace the bridge does not share, its node was
 *   renamed, or it shares the bridge's namespace and the bridge's
 *   `services_glob` does not list `rosapi/*`. Launch both nodes in one
 *   namespace, under their default names.
 * - `'not-offered'`: the server was launched without the feature, such as a
 *   Foxglove bridge whose `capabilities` lack `services`. Relaunch it with the
 *   feature on.
 * - `'refused'`: the server refused the read for another reason. No shipped
 *   transport reports it yet.
 */
export type DiscoveryUnavailableReason = 'helper-missing' | 'not-offered' | 'refused';

/**
 * Whether the client can read one of the robot's lists (topics or services),
 * as part of {@link DiscoveryState}:
 *
 * - `'unknown'`: not read yet on this connection, or not connected. The list
 *   may be empty only because no answer has come.
 * - `'available'`: the server answered a read since the connection opened,
 *   and no refusal has been confirmed since. A read that times out, or a
 *   single refusal not yet confirmed, leaves it `'available'`, so it does not
 *   promise that the latest read succeeded. On rosbridge, the topics refresh
 *   poll takes an empty answer in mid-connection as a passing glitch and
 *   keeps what the list had; the services refresh, and a read the app asks
 *   for with `getAvailableTopics()`, apply whatever comes back, empty
 *   included. On Foxglove
 *   WebSocket, services also become `'available'` when the bridge offers them
 *   but sends no list within 2 s of the handshake.
 * - `'unavailable'`: the server refused the read, for `reason`. The list keeps
 *   what it had before, which may be empty after a reconnect; it is not the
 *   robot's current list.
 */
export type ListDiscoveryState =
  | {
      /** Not read yet on this connection, or not connected. */
      state: 'unknown';
    }
  | {
      /** A read was answered and no refusal confirmed since, or (Foxglove services) none came within 2 s. */
      state: 'available';
    }
  | {
      /** The server refused the read; the list keeps its last contents. */
      state: 'unavailable';
      /** Why, and so what would fix it. */
      reason: DiscoveryUnavailableReason;
    };

/**
 * Whether the client can read each of the robot's lists, as returned by
 * {@link IProtocolClient.getDiscoveryState}. Separate per list because a
 * transport can serve one and not the other: a Foxglove bridge always pushes
 * its topics, and pushes services only when launched with them.
 */
export interface DiscoveryState {
  /** The state of the list behind `getAvailableTopics()`. */
  topics: ListDiscoveryState;
  /** The state of the list behind `getAvailableServices()`. */
  services: ListDiscoveryState;
}

/**
 * Connection parameters consumed by `ProtocolManager.connect`. Only the
 * fields the library needs to open a WebSocket are declared here; identifiers,
 * display names, and any "saved profile" concept are the host application's
 * concern and should live in its own store.
 */
export interface ConnectionOptions {
  /** Which wire protocol the server speaks. */
  protocol: ProtocolType;
  /**
   * The server's host name or IP address, for example `192.168.1.20`. A
   * pasted URL is cleaned up: a `ws://`, `wss://`, `http://` or `https://`
   * prefix, a `:port` suffix, and any path are removed, so `port` always
   * decides the port. A `wss://` or `https://` prefix also turns on `secure`
   * when `secure` is not set.
   */
  host: string;
  /**
   * Port to connect to. Optional; defaults to `DEFAULT_PORTS[protocol]`
   * (8765 for `foxglove-ws`, 9090 for `rosbridge`, 7448 for `zenoh`).
   */
  port?: number;
  /**
   * The ROS domain to use; not set means "detect it", which is not the same
   * as `0`. Optional. Used on Zenoh, ignored on Foxglove WebSocket and
   * rosbridge, where the bridge's own domain applies. Passed to the client's
   * `connect()` as `ConnectOptions.domainId`, which describes the rules.
   */
  domainId?: number;
  /**
   * Use the secure `wss://` scheme. Optional. When not set, the connection
   * is secure only if `host` was pasted with a `wss://` or `https://`
   * prefix, and plain `ws://` otherwise. An explicit `true` or `false`
   * always wins.
   */
  secure?: boolean;
}

/**
 * Per-attempt options for `IProtocolClient.connect`, also taken by
 * `ProtocolManager.connect` as its second parameter and forwarded to the
 * client. Not to be confused with
 * `ConnectionOptions`, which describes *what to connect to* and is safe to
 * persist; a `ConnectOptions` value carries per-attempt runtime state and
 * should never be stored.
 */
export interface ConnectOptions {
  /**
   * Cancels the **connection attempt** — the window between the `connect()`
   * call and its promise settling. When the signal aborts before the
   * handshake completes, the socket is closed and the `connect()` promise
   * rejects with `signal.reason` (when the runtime provides one) or an
   * `Error` whose `name` is `'AbortError'`. The one stable contract is the
   * name: treat `err.name === 'AbortError'` as cancellation; do not rely on
   * `instanceof`.
   *
   * An abort is not an error: it leaves `getLastError()` untouched, sets
   * status `'disconnected'` (not `'error'`), and schedules no reconnect.
   *
   * Aborting after `connect()` has resolved is a no-op — the signal governs
   * the attempt, never the established connection; end a live session with
   * `disconnect()`. The abort listener is removed as soon as the attempt
   * settles, so a long-lived signal can be reused across attempts safely.
   *
   * If a pre-aborted signal is passed, `connect()` rejects immediately and
   * no socket is created.
   */
  signal?: AbortSignal;
  /**
   * The ROS domain to use; not set means "detect it", which is not the same
   * as `0`. Optional. `ProtocolManager.connect` passes
   * `ConnectionOptions.domainId` here when it is set, in place of a value
   * given in its second parameter.
   *
   * - **Zenoh:** a set value is used for the whole connection, automatic
   *   reconnects included, and never changes. Nodes on other domains behind
   *   the same router are ignored, with one warning naming them. Not set,
   *   the client uses the domain the robot's nodes are on once they are all
   *   on one domain, and uses none while they are on several. Nodes of other
   *   apps on this library do not count. A first `connect()` that fails or is
   *   aborted keeps no domain: give it again in the next one. A value that
   *   is not a whole number from 0 to `Number.MAX_SAFE_INTEGER` makes
   *   `connect()` reject before any socket opens. Like every option, it is
   *   ignored by a `connect()` made while connecting or connected: call
   *   `disconnect()` first to change the domain.
   * - **Foxglove WebSocket and rosbridge:** ignored. The bridge's own domain
   *   applies.
   */
  domainId?: number;
}

// ─── Throttle configuration ─────────────────────────────────────────────────

/**
 * User-selectable adaptive-throttle mode. Each mode maps to a curve of
 * lag-to-delivery-rate buckets; the curves can be overridden per-host via
 * `ProtocolClientOptions.presetOverrides`.
 *
 * - `'performance'`: no adaptive cap, deliver every message the user's
 *   `maxFrequency` allows.
 * - `'auto'` (default): moderate curve tuned for general-purpose mobile use.
 * - `'efficient'`: aggressive curve that prioritises gesture authority over
 *   throughput on lower-end devices.
 *
 * @experimental The throttle-tuning surface (this type, `BucketDef`, and
 * `ProtocolClientOptions.presetOverrides`) is part of the public API but may
 * evolve before `1.0`. The mode names themselves are stable.
 */
export type ThrottleMode = 'performance' | 'auto' | 'efficient';

/**
 * One step in an adaptive-throttle curve. A curve is an array of buckets in
 * ascending `threshold` order; the highest-threshold bucket whose value the
 * measured JS-thread lag exceeds wins, and its `minIntervalMs` becomes the
 * effective delivery interval for every subscription on that throttle mode.
 *
 * The first bucket in every curve must have `threshold === 0` — that's the
 * "no throttle" base case the throttle falls through to when lag is below
 * every higher threshold. Validation in `presetOverrides` enforces this.
 *
 * @experimental Part of the public throttle-tuning surface; the shape is
 * semver-stable but may gain optional fields before `1.0`.
 */
export interface BucketDef {
  /**
   * Minimum JS-thread lag (ms) at which this bucket activates. Compared
   * against the rolling-window max from `getMaxLagMs()`.
   */
  threshold: number;
  /**
   * Minimum interval (ms) between deliveries when this bucket is active.
   * `0` means "no cap" (deliver every message).
   */
  minIntervalMs: number;
  /**
   * Human-readable label used by diagnostics (`bucketLabelForLag`,
   * `getSubscriptionStats.bucketLabel`). Convention: `'none'` for the
   * no-cap bucket, frequency strings like `'5 Hz'` for capped buckets.
   */
  label: string;
}

// ─── Topic endpoints ────────────────────────────────────────────────────────

/**
 * Who is on each side of one topic, as {@link IProtocolClient.getTopicEndpoints}
 * reports it.
 *
 * Each side is either a list of fully qualified node names (`/ns/node`) or
 * `null`. The two mean different things, and the difference is the point:
 *
 * - An array is what the robot reported. An empty array means the robot said
 *   no node is on that side.
 * - `null` means not known: the client could not find out. Treat it as "the
 *   robot could not say" and fall back to your own judgement, never as
 *   "nobody".
 */
export interface TopicEndpoints {
  /** The topic name, as given to `getTopicEndpoints` or as the robot lists it. */
  topic: string;
  /** Nodes that publish on the topic, or `null` when not known. */
  publishers: string[] | null;
  /** Nodes that subscribe to the topic, or `null` when not known. */
  subscribers: string[] | null;
}

// ─── Protocol Client Options ────────────────────────────────────────────────

/**
 * Limits of the automatic reconnect, set through
 * {@link ProtocolClientOptions.reconnect}. Every field is optional; a field
 * left out keeps its default.
 */
export interface ReconnectOptions {
  /**
   * Attempts after a drop before the client gives up. Defaults to `5`.
   * `0` turns automatic reconnect off: a drop reports `'disconnected'` and
   * nothing follows. `Infinity` never gives up. Any other value must be a
   * whole number of `0` or more.
   */
  maxAttempts?: number;
  /**
   * Longest wait, in milliseconds, between two attempts. The wait starts at
   * 1 second and doubles each attempt until it reaches this. Defaults to
   * `16000`. Must be from `1000` to `2147483647` (about 24.8 days, the
   * longest delay a JavaScript timer honours); `1000` makes every wait
   * 1 second.
   */
  maxDelayMs?: number;
}

/**
 * Optional callbacks injected by the host application. These let the
 * protocol layer stay decoupled from app-specific concerns (metrics
 * pipelines, logging frameworks, performance-mode settings).
 *
 * Every callback is optional. The library has sensible no-op defaults.
 */
export interface ProtocolClientOptions {
  /**
   * Called with round-trip latency in milliseconds each time a correlated
   * request the client issued is matched to its response.
   *
   * Every transport reports the same thing: one request-response round trip
   * on this connection, timed client-side, so a busy connection reports often
   * and an idle one reports rarely. Your own `callService` calls yield a
   * sample on every transport. On Foxglove WebSocket and Zenoh so do the
   * service calls the client makes under the hood to dispatch and cancel an
   * action goal. On
   * rosbridge those go through the protocol's own action operations instead:
   * a goal is answered only when it ends, and a cancel is not answered at
   * all, so neither yields a sample.
   *
   * What never yields a sample is a request whose answer arrives when the
   * robot finishes working rather than when the request is served. On
   * Foxglove WebSocket and Zenoh, which have no action operations, an
   * action's result is fetched with a service call that the server answers
   * only when the goal ends; timing it would report the goal's duration under
   * the name latency, so it is excluded. If you issue such a long-polling call yourself through
   * {@link IProtocolClient.callService}, its duration is reported like any
   * other call you make. On rosbridge, a call the bridge itself gives up on
   * ("Timeout exceeded while waiting for service response", sent after its
   * `default_call_service_timeout`) yields no sample either: it times the
   * bridge's wait for the service, not the connection.
   *
   * On rosbridge and Zenoh an idle connection is additionally measured by a
   * background probe (see {@link ProtocolClientOptions.latencyProbeMs}). On
   * Foxglove
   * WebSocket there is no such probe and there deliberately is not going to
   * be one: that protocol offers no idle round trip that does not write to
   * the robot's log on every tick. A Foxglove connection that makes no
   * requests therefore reports no latency, which is the honest state rather
   * than a measurement of zero.
   *
   * Because samples are not periodic, a consumer rendering the number should
   * age it. The library reports that a round trip took this long; it does not
   * assert the measurement is still current.
   */
  onLatency?: (rttMs: number) => void;

  /**
   * How often, in milliseconds, the client re-reads the robot's topics and
   * services when the transport does not announce graph changes on its own.
   * Defaults to `30000`. Pass `0` to disable the refresh entirely.
   *
   * - **rosbridge**: drives the topics poll and the services poll. That
   *   server sends nothing unsolicited when the graph changes on a live
   *   socket, so with this disabled the topic and service lists are frozen
   *   from connect to disconnect and `getAvailableTopics()` serves the
   *   frozen set. Disable it only if you refresh on demand yourself. A
   *   failed read does not stop either poll: each keeps asking, which is how
   *   the client notices a `rosapi` that comes back. It also drives the
   *   extra topic reads made after a `subscribe()` that goes out without a
   *   message type, up to five, at least 1, 2, 4, 8 and 16 seconds apart,
   *   so a topic the server had not seen
   *   yet starts delivering soon after it appears instead of at the next
   *   poll. With this disabled, an
   *   `'unavailable'` topics state in {@link IProtocolClient.getDiscoveryState}
   *   clears when `getAvailableTopics()` reads again, and a services state
   *   when the client reconnects.
   * - **Foxglove WebSocket**: no effect. That transport pushes `advertise`
   *   and `unadvertise` on the live socket, so the lists are already current.
   * - **Zenoh**: no effect. The router tells the client each time a program
   *   on the robot starts or stops, so the lists are already current.
   *
   * A value above `0` but below `1000` throws synchronously at construction:
   * this timer issues service calls to the robot, and a sub-second interval
   * is refused rather than clamped. So does a value above `2147483647`
   * (about 24.8 days), which a JavaScript timer runs about every
   * millisecond.
   */
  discoveryRefreshMs?: number;

  /**
   * How often, in milliseconds, the client measures round-trip time on an
   * otherwise idle connection, for transports that offer a safe idle round
   * trip. Defaults to `30000`. Pass `0` to disable the probe.
   *
   * - **rosbridge**: drives a `/rosapi/get_time` probe, a payload-free
   *   read-only call that carries no graph data.
   * - **Foxglove WebSocket**: no effect, and this is a property of the
   *   protocol rather than of this implementation. Every correlated
   *   read-only round trip Foxglove WS v1 offers makes the bridge write a
   *   log line on the robot for every probe.
   * - **Zenoh**: drives a query to the router for this client's own entry in
   *   the router's graph. The router answers it itself, so no program on the
   *   robot does any work, and the answer is a few hundred bytes at most.
   *   The router cannot refuse it, so only the 3-missed rule below stops it.
   *
   * Each probe waits 5 s for its answer. The probe stops for the rest of the
   * connection, with one log line, when the server says the probe's service
   * does not exist, or after 3 probes in a row go unanswered within those
   * 5 s; one answer starts that count again, so a stall of a few seconds does
   * not stop it. The next connection starts it again.
   *
   * This governs only the idle probe. {@link ProtocolClientOptions.onLatency}
   * still fires for real round trips on every transport with this set to `0`.
   *
   * A value above `0` but below `1000`, or above `2147483647`, throws
   * synchronously at construction, on the same reasoning as
   * {@link ProtocolClientOptions.discoveryRefreshMs}.
   */
  latencyProbeMs?: number;

  /**
   * Limits of the automatic reconnect after an established connection
   * drops. Without this option the client makes at most 5 attempts, waiting
   * 1, 2, 4, 8, then 16 seconds before each.
   *
   * When the last attempt fails the client gives up and reports
   * `'disconnected'` with {@link IProtocolClient.reconnectAttempt} at `0`;
   * it does nothing more until you call `connect()`. `getLastError()` keeps
   * that attempt's failure.
   *
   * A value outside the ranges below throws a `RangeError` synchronously at
   * construction: this loop opens connections to the robot, and a value it
   * cannot honour is refused rather than clamped.
   */
  reconnect?: ReconnectOptions;

  /**
   * Definitions of your own types, for when the robot does not send them.
   * Each key is a 3-part schema name; each value is the text of that type's
   * `.msg`, `.srv` or `.action` file, as it is on disk. Lines may end with
   * `\n` or with `\r\n`, as a file saved on Windows does:
   *
   * ```ts
   * new RosbridgeClient({
   *   schemaTexts: {
   *     'my_robot/msg/Dock': 'geometry_msgs/Point target\nbool fast',
   *     'my_robot/srv/StartDock': 'my_robot/Dock dock\n---\nbool ok',
   *     'geometry_msgs/msg/Point': 'float64 x\nfloat64 y\nfloat64 z',
   *   },
   * });
   * ```
   *
   * A type a text refers to, such as `geometry_msgs/Point` above, is looked
   * up among the other supplied texts, so supply those too. References read
   * as ROS reads them: a short name (`Dock`) is in the file's own package,
   * `Header` is `std_msgs/Header`, and `pkg/Type` and `pkg/msg/Type` are
   * the same type. A `.srv` text
   * gives `<Service>_Request` and `<Service>_Response`; an `.action` text
   * gives `<Action>_Goal`, `_Result` and `_Feedback`, and the request and
   * response types ROS 2 derives from them (`_SendGoal_Request`, ...).
   *
   * On Foxglove WebSocket and rosbridge a schema text the robot sends always
   * wins, and a supplied text is read only where the robot sends none. On
   * Zenoh the supplied text comes first:
   * - **Foxglove WebSocket:** a service or a topic the bridge advertises
   *   with no schema text, for `callService()`, the messages `subscribe()`
   *   delivers, `getSchemaTemplate()` and `getSchemaDefinition()`. A bridge
   *   sends a topic without one when the robot has no definition file for its
   *   type. The text is found by the type's name, so this needs a bridge that
   *   still names the type, as the older `foxglove_bridge` does. The current
   *   one (seen on 3.6.3 to 3.7.1) leaves the name empty as well: such a
   *   topic lists with an empty `schemaName` and its messages stay raw bytes.
   *   A payload too short for the supplied text arrives as raw bytes.
   *   Nothing on the wire says a text is out of date, so keep it equal to the
   *   robot's: one that lacks the newest fields at the end decodes without
   *   them, and one that differs earlier can give wrong values.
   * - **rosbridge:** `getSchemaDefinition()` for a message type rosapi does
   *   not describe and for any service or action type, and
   *   `getSchemaTemplate()`, which cannot wait for rosapi and so answers
   *   from the supplied text alone. No rosapi call is added.
   * - **Zenoh:** no message carries its definition, so the client looks for
   *   one in this order: the supplied text, the standard types the library
   *   bundles, then, on Jazzy and later, the description the robot's own node
   *   gives when asked. On Jazzy and later a text is used only if its type
   *   hash is the robot's; one that differs is warned about and the next
   *   source is tried. Humble sends no hash, so there a text is used
   *   unchecked: keep it equal to the robot's, or values can be wrong.
   *
   * A text that does not parse, or a key that is not a 3-part `msg`, `srv`
   * or `action` name, throws a `TypeError` synchronously at construction,
   * naming the key, and the line where one line is to blame. So does a
   * message type and an action part that ROS would give the same name
   * (`my_robot/msg/Nav_Goal` beside `my_robot/action/Nav`). A text that refers to a type supplied
   * nowhere is not refused: a lookup that needs it answers as if nothing
   * were supplied, and the client warns once naming the missing type.
   */
  schemaTexts?: Readonly<Record<string, string>>;

  /**
   * Allow this client to learn which nodes publish and which subscribe to each
   * topic, for {@link IProtocolClient.getTopicEndpoints}. Defaults to `false`:
   * with it off, that method answers "not known" for every topic and the
   * client touches nothing on the robot for it.
   *
   * What turning it on costs, per transport:
   *
   * - **Foxglove WebSocket**: the client listens to the bridge's connection
   *   graph for the whole connection, from connect on. While anyone listens,
   *   the bridge rebuilds its map of the robot's graph each time a node starts
   *   or stops and sends the change to this client, about 1 KB per change on a
   *   small robot and more on a robot with many nodes, since every node's
   *   services ride along. Measured on a desktop CPU with 200 nodes and one
   *   node starting and stopping every 2 seconds: listening added about 12
   *   CPU-seconds per minute to the bridge (a fifth of one core) and sent this
   *   client about 370 KB per minute, up to 124 KB in one frame. A robot
   *   computer pays more; a robot whose nodes stay up pays next to nothing,
   *   since the bridge rebuilds only on a change. A bridge launched without
   *   the `connectionGraph` capability has nothing to listen to, and the
   *   answers stay not known.
   * - **rosbridge**: nothing runs in the background. Each call to
   *   `getTopicEndpoints` asks the bridge's `rosapi` node, one question at a
   *   time, about the topics you name. **Risk:** `rosapi` 2.7.1 and every
   *   release before it crashes when any node on the robot exits while it is
   *   answering one of these questions, and a crashed `rosapi` stays down until
   *   the bridge restarts. That breaks topic and service lists for every client
   *   of that robot, not only this one. It needs a robot whose nodes come and
   *   go; the client cannot prevent it, only keep the questions few. Name the
   *   topics you care about rather than asking for all of them.
   * - **Zenoh**: nothing extra. The client already follows the robot's graph
   *   for its topic and service lists, and that graph names the nodes on
   *   each side; the option only lets `getTopicEndpoints` answer from it.
   */
  readTopicEndpoints?: boolean;
  /**
   * Logger interface. Falls back to silent no-ops if not provided. The
   * library never writes to `console` directly when a logger is supplied.
   */
  logger?: ProtocolLogger;
  /**
   * Returns the user-selected throttle mode. Read on every incoming message
   * so a Settings change applies immediately to existing subscriptions
   * without resubscribing. Defaults to `'auto'` when not provided.
   */
  getThrottleMode?: () => ThrottleMode;
  /**
   * Override the built-in throttle curves on a per-mode basis. Modes not
   * present in this map (or modes whose override fails validation) fall
   * back to the library's tuned defaults.
   *
   * The library was tuned on one device class; consumers shipping to a
   * different device profile (slower CPU, larger screen, etc.) can supply
   * their own curves here without forking the library.
   *
   * Validation runs once at construction time. A rejected override produces
   * a `logger.warn` and falls back to the default for that mode only; other
   * modes' overrides still take effect. The rules enforced:
   *
   * - The bucket array is non-empty.
   * - The first bucket has `threshold === 0` (the "no throttle" base case).
   *
   * The library does not enforce that thresholds are sorted ascending or
   * that labels are unique within an array — those are consumer-quality
   * concerns; the throttle still terminates with sensible-enough results
   * if they're violated.
   *
   * Note: `bucketLabelForLag(mode, lagMs)` is a stateless module-level
   * diagnostic and always reads the library defaults, never per-client
   * overrides. If a consumer needs override-aware bucket labelling, derive
   * it from `getSubscriptionStats(topic).bucketLabel` instead.
   *
   * @experimental Part of the public throttle-tuning surface; the override
   * shape is semver-stable but may evolve before `1.0`.
   */
  presetOverrides?: Partial<Record<ThrottleMode, BucketDef[]>>;
}

/**
 * Where the library writes its diagnostics, passed as
 * `ProtocolClientOptions.logger`. The shape matches `console`, so
 * `{ logger: console }` works. Most lines start with the name of the part
 * that wrote them, for example `[FoxgloveClient]`.
 *
 * A method that throws is ignored: the line is lost and the client carries
 * on as if the call had returned.
 */
export interface ProtocolLogger {
  /** Routine progress: connects, discovery, reconnect attempts. */
  log: (...args: unknown[]) => void;
  /** Something unexpected that the library worked around. */
  warn: (...args: unknown[]) => void;
  /** A failure, such as a socket error or a listener that threw. */
  error: (...args: unknown[]) => void;
}

// ─── Schema Definitions ─────────────────────────────────────────────────────

/**
 * A message type described field by field, as
 * {@link IProtocolClient.getSchemaDefinition} returns it: the type asked for
 * and every type it contains, in one flat map keyed by three-part name.
 *
 * @example Walking every field of a type
 * ```ts
 * const def = await client.getSchemaDefinition('geometry_msgs/msg/PoseStamped');
 * function walk(typeName: string, path: string): void {
 *   for (const field of def!.types[typeName]!.fields) {
 *     if (field.isComplex) walk(field.type, `${path}${field.name}.`);
 *     else console.log(`${path}${field.name}: ${field.type}${field.isArray ? '[]' : ''}`);
 *   }
 * }
 * walk(def!.root, '');
 * ```
 */
export interface SchemaDefinition {
  /** The three-part name of the type asked for; always a key of {@link types}. */
  root: string;
  /** The root type and every type it contains, each once, keyed by three-part name. */
  types: Record<string, TypeDefinition>;
}

/** One message type: its fields in declaration order, and its constants. */
export interface TypeDefinition {
  /** Three-part name, such as `geometry_msgs/msg/Point`. */
  name: string;
  /** The fields a message of this type carries, in declaration order. Empty for a fieldless type. */
  fields: FieldDefinition[];
  /** The constants the type declares. They are not fields and are not sent. */
  constants: ConstantDefinition[];
}

/** One field of a {@link TypeDefinition}. */
export interface FieldDefinition {
  /** The field name, as the schema spells it. */
  name: string;
  /**
   * A ROS 2 primitive (`bool`, `byte`, `char`, `int8` to `uint64`,
   * `float32`, `float64`, `string`, `wstring`) or, when
   * {@link isComplex} is true, the three-part name of a type in
   * {@link SchemaDefinition.types}. For an array, the element type.
   */
  type: string;
  /** True when {@link type} names another message type. */
  isComplex: boolean;
  /** True for any array: fixed, bounded or unbounded. */
  isArray: boolean;
  /** Set only for a fixed-size array (`float64[9]`): the exact element count. */
  arrayLength?: number;
  /** Set only for a bounded sequence (`int32[<=3]`): the most elements it may hold. */
  arrayUpperBound?: number;
  /** Set only for a bounded string (`string<=10`): the most characters it may hold. */
  stringUpperBound?: number;
  /**
   * Set only when the schema declares a default (`float64 w 1.0`). A scalar
   * has the JavaScript type a decoded message gives that field (a 64-bit
   * integer is a `bigint`); an array default is a plain array of those. A
   * 64-bit default above 2^53 in an IDL schema is left out: the IDL parser
   * has already rounded it.
   */
  defaultValue?: DefinitionValue | DefinitionValue[];
}

/** A constant a {@link TypeDefinition} declares (`uint8 BOX=1`). */
export interface ConstantDefinition {
  /** The constant name. */
  name: string;
  /** Its ROS 2 primitive type. */
  type: string;
  /** Its value, with the JavaScript type a decoded message gives that type (a 64-bit integer is a `bigint`). */
  value: DefinitionValue;
}

/** A value a schema declares for a constant or a field default. */
export type DefinitionValue = boolean | number | bigint | string;

// ─── Protocol Client Interface ───────────────────────────────────────────────

/**
 * The contract every transport implements. Program against this interface
 * and use `ProtocolManager` to pick the concrete implementation at runtime.
 */
export interface IProtocolClient {
  // ── Lifecycle ───────────────────────────────────────────────────────────

  /**
   * Open a connection and resolve once the transport's handshake completes.
   *
   * `options.signal` cancels the attempt (see `ConnectOptions.signal` for
   * the full contract). Calling `disconnect()` while an attempt is in
   * flight also cancels it: the pending promise rejects with an
   * `'AbortError'`-named error. Cancellation rejections are pre-handled by
   * the library, so a caller that does not retain the promise sees no
   * unhandled rejection.
   *
   * If a connect is already in flight or established, this call returns
   * immediately and `options` is ignored.
   */
  connect(url: string, options?: ConnectOptions): Promise<void>;

  /**
   * Close the connection on purpose. No automatic reconnect follows.
   *
   * Before the socket closes, every pending `priority: 'control'` publish is
   * sent, however many are queued. The library sends no stop of its own: to
   * halt a robot on the way out, publish a zero `geometry_msgs/msg/Twist` to
   * each velocity topic you drove, with `priority: 'control'`, then call
   * `disconnect()`:
   *
   * ```ts
   * const zero = { linear: { x: 0, y: 0, z: 0 }, angular: { x: 0, y: 0, z: 0 } };
   * client.publish('/cmd_vel', 'geometry_msgs/msg/Twist', zero, { priority: 'control' });
   * await client.disconnect();
   * ```
   *
   * **Send first, then disconnect.** From this call on, the client takes no
   * new command, although the status stays `'connected'` and `isConnected`
   * stays `true` until the close: `publish` and `ensureAdvertised` do nothing,
   * `callService` and what is built on it reject with "Not connected",
   * `sendActionGoal` throws it, and a goal's `cancel()` sends nothing. What
   * was published before still goes out.
   *
   * One exception, on Zenoh: right after `connect()`, until the client has
   * read the robot's graph, it cannot name the key to publish on. A
   * `disconnect()` in that moment drops what was published, a stop included,
   * with one warning per topic. To be sure a stop goes out, wait until
   * `getDiscoveryState().topics.state` is `'available'`. Otherwise Zenoh closes at
   * once, with no wait: its router handles the close after everything sent
   * before it.
   *
   * On Foxglove WebSocket and rosbridge the close then waits for the bridge,
   * which can lose a message it was sent right before the connection closes,
   * at either priority:
   *
   * - A first message still waiting on a new topic (see
   *   {@link IProtocolClient.publish}) goes out when its 150 ms are over, and
   *   later on Foxglove WebSocket right after a topic changed type: usually
   *   under 300 ms, and about 2.3 s with no answer from the bridge.
   * - On Foxglove WebSocket the client then asks the bridge for an answer (an
   *   empty `setParameters` request) and keeps asking until 20 ms after the
   *   first one. A server without the `parameters` capability is not asked,
   *   and the close waits 20 ms.
   * - On rosbridge the client sends one `/rosapi/get_time` request and closes
   *   on its answer.
   * - With no answer the client closes 2 s after asking. A message that a very
   *   busy bridge has not handled by then can still be lost.
   *
   * That is usually a few tens of milliseconds, longer on a busy robot
   * computer. A second `disconnect()` during the wait joins the first. A
   * `connect()` during it connects once the close is done.
   *
   * On Android a paused app runs no JavaScript timers, while incoming
   * messages still arrive. The wait therefore moves on the bridge's answers.
   * Only a bridge that never answers leaves the close to a timer, which then
   * runs when the app resumes.
   *
   * **Safety boundary.** This only helps while the socket is open. Nothing can
   * stop the robot on an *unexpected* loss of connectivity (network drop, app
   * kill, crash): the transport is already gone, so no command can leave the
   * device. Halting on network loss must be enforced robot-side, by a
   * `cmd_vel` timeout or watchdog that stops the robot when commands stop
   * arriving.
   *
   * Called while a `connect()` is in flight, it cancels that attempt.
   */
  disconnect(): Promise<void>;

  /** `true` exactly when the status is `'connected'`. */
  readonly isConnected: boolean;

  // ── Topics ──────────────────────────────────────────────────────────────

  /**
   * The topics the server currently knows about (see {@link TopicInfo} for
   * where each transport gets them).
   *
   * - Foxglove WebSocket: resolves at once with the channels the bridge has
   *   advertised.
   * - rosbridge: while connected, asks `/rosapi/topics` and resolves with the
   *   answer; if that call fails while the connection stays up, resolves
   *   with the list it already had, and once the connection is gone with an
   *   empty list. It never rejects. When the answer changes the list,
   *   `onTopicsChange` listeners hear the new list before this promise
   *   resolves.
   * - Zenoh: resolves at once with the list as the client has followed it.
   *   Right after `connect()`, until the robot's graph is read and its ROS
   *   domain known, that list is empty; `getDiscoveryState()` tells the two
   *   apart.
   *
   * The list empties when the connection closes, without an
   * `onTopicsChange` call. To follow changes instead of asking, use
   * `onTopicsChange`.
   */
  getAvailableTopics(): Promise<TopicInfo[]>;

  /**
   * Which nodes publish and which subscribe to each topic, as a snapshot taken
   * now. Use it to tell a robot's command inputs (nodes subscribe) from its
   * sensor outputs (nodes publish).
   *
   * Needs {@link ProtocolClientOptions.readTopicEndpoints}. With that option
   * off, every side of every topic is `null` (not known), on every transport.
   *
   * With `topics`, the answer has one entry per distinct name, in the order
   * given, and the client asks only about those topics. Without it, the answer
   * covers every topic the transport knows, sorted by name. A side is `null`
   * whenever the client cannot vouch for it; see {@link TopicEndpoints}.
   *
   * The answer never lists the bridge this client talks through. The bridge
   * shows up in the robot's graph as an endpoint of every topic its clients
   * touch, this app's included, under one node name for all of them, so its
   * entries describe apps rather than the robot. The client leaves it out only
   * on evidence of its name, and when it has none the affected sides are not
   * known. On Foxglove WebSocket a second bridge on the same robot is listed
   * like any other node. On rosbridge, every node that publishes a
   * `client_count` topic is taken for a bridge and left out, since the client
   * cannot tell its own bridge from another one that way.
   * On Zenoh there is no bridge: this app's own node is left out, and every
   * other node is listed, a bridge or another app's node included.
   * Nodes started from the command line (`ros2 topic pub`) are listed where the
   * transport reports them: Foxglove WebSocket and Zenoh do, rosbridge does
   * not.
   *
   * Nothing is updated live, and there is no change callback: call it again
   * when you want a fresher answer. One lookup runs at a time; a call made
   * during a lookup for the same topics shares its answer, and any other call
   * waits for it to finish. Rejects with "Not connected" when called while
   * disconnected, and when the connection ends or changes mid-lookup.
   *
   * Transport notes:
   *
   * - **Foxglove WebSocket** reads the bridge's own map of the robot's graph.
   *   That map is only right once the bridge has rebuilt it while this client
   *   was listening, and the bridge rebuilds only when the graph changes. Until
   *   then every side is not known. In practice this app's first topic
   *   subscription triggers a rebuild. A change made in the last second or so
   *   may not be in the answer yet. The bridge's name is learned from the
   *   topics this client has subscribed to or advertised for at least two
   *   seconds; before that, or when another node is on every one of those
   *   topics too, every side is not known.
   * - **rosbridge** asks the bridge's `rosapi` node, one question at a time,
   *   with a timeout on each, and stops at the first failed question; every
   *   side not yet answered is then not known. Read the risk under
   *   {@link ProtocolClientOptions.readTopicEndpoints} before turning it on.
   *   The bridge's name is the publisher of its `client_count` topic.
   *   `rosapi` sees the graph through its own node, which can lag the robot
   *   by a moment, most likely just after the robot starts: an empty side
   *   then may be stale, and asking again a couple of seconds later gets
   *   the fresh answer.
   * - **Zenoh** answers at once from the graph the client already follows,
   *   for the ROS domain in use (see {@link IProtocolClient.getDomainId}).
   *   Every side is not known until the router has sent its first full view
   *   of the graph, and while no domain is in use.
   */
  getTopicEndpoints(topics?: readonly string[]): Promise<TopicEndpoints[]>;

  /**
   * Subscribe to a topic. Returns an unsubscribe function.
   *
   * If `options.maxFrequency` is set, the client drops messages without
   * parsing them when they arrive sooner than `1000 / maxFrequency` ms
   * after the previous delivery to this callback. Throttle state is
   * per-callback, so multiple subscribers to the same topic with different
   * rates are isolated.
   *
   * **Synchronous callback contract.** `onMessage` is invoked synchronously
   * on the message-handler tick after the per-tick throttle / breaker
   * decisions have already run. A callback that performs heavy work
   * synchronously (an expensive decode, a synchronous render pipeline)
   * blocks the JS thread for the callback's duration — including blocking
   * the lag probe that informs the library's own adaptive throttle and
   * circuit breaker. Under sustained overload this lets queued messages
   * bypass throttle decisions that would otherwise drop them, because the
   * decisions are made at message-arrival granularity, not at
   * callback-completion granularity.
   *
   * The library cannot bound consumer callback duration without breaking
   * the synchronous contract that ordering-sensitive consumers depend on.
   * Yielding via `setImmediate`, `queueMicrotask`, or `requestIdleCallback`
   * is the consumer's responsibility. The canonical shape for heavy work
   * is *defer + skip-if-still-processing + latest-wins*:
   *
   * ```ts
   * let pending: RosMessage | null = null;
   * let processing = false;
   * client.subscribe('/camera/raw', (msg) => {
   *   pending = msg;                   // latest-wins; older value discarded
   *   if (processing) return;          // a deferred decode is in flight
   *   processing = true;
   *   setImmediate(() => {
   *     while (pending) {
   *       const next = pending;
   *       pending = null;
   *       decodeAndRender(next);
   *     }
   *     processing = false;
   *   });
   * });
   * ```
   *
   * `SubscribeOptions.dispatchMode: 'latest-only'` ships the latest-wins half
   * of this pattern as a built-in, and conflates upstream of the parse — see
   * its documentation.
   *
   * **QoS.** The library sends none; the bridge picks the subscription's QoS
   * from the publishers it sees when it creates its subscription to the
   * topic, by its own rule (rosbridge, for one, subscribes best effort to a
   * reliable volatile publisher). On rosbridge that is
   * at the topic's first subscribe, so a subscription made before any
   * publisher exists is volatile: a latched (transient local) message
   * published once, later, is not replayed to a client that subscribes after
   * the publish, as it is when the publisher ran first. On Foxglove WebSocket
   * the bridge subscribes only once the publisher's channel exists, so the
   * latched message arrives either way. On Zenoh there is no bridge, and the
   * client applies the same rule itself, from the publishers the robot's
   * graph shows: when every publisher of the topic is transient local, the
   * subscription is too, and the client fetches the messages they keep. A
   * transient local publisher that starts later is fetched from as well, so
   * the latched message arrives whichever started first.
   *
   * On Zenoh nothing is delivered before the client has a definition of the
   * topic's type. When it must ask the robot's node for one (Jazzy and later,
   * a type neither supplied nor bundled), that takes up to 5 s, all the
   * publishers' nodes asked at once (a node that joins later can add another
   * 5 s), and messages published meanwhile are missed, except latched ones.
   */
  subscribe(
    topic: string,
    onMessage: (msg: RosMessage) => void,
    options?: SubscribeOptions,
  ): () => void;

  /**
   * Establishment state of the subscription on `topic`:
   * `'none' | 'pending' | 'active'`.
   *
   * `subscribe()` on a topic the bridge has not advertised yet succeeds and
   * returns a working unsubscribe function, but the subscription cannot be
   * established at the bridge until the topic appears; until then it is
   * `'pending'` and no messages can arrive. The client cannot tell a typo'd
   * topic from one that will appear later (a robot mode switch that starts
   * new publishers, a node still launching) — only the app can judge that,
   * so the state is surfaced instead of timed out.
   *
   * `'active'` means *established*, not *delivering*:
   *
   * - A quiet topic (no publisher, or nothing published yet) is `'active'`.
   *   Topic liveness is a separate question — `getAvailableTopics()` /
   *   `onTopicsChange`.
   * - A subscription paused by its circuit breaker stays `'active'`; breaker
   *   state has its own observer, `getBreakerState`.
   * - On rosbridge, a subscription typed via `SubscribeOptions.schemaName`
   *   reports `'active'` immediately. If the supplied type turns out wrong,
   *   `'active'` can overstate until topic discovery reports the real type
   *   and the client re-subscribes with it (see `SubscribeOptions.schemaName`).
   * - On Zenoh a topic with no publisher is `'pending'`, since the type comes
   *   from its publishers. So is one whose publishers disagree on the type
   *   while none is in use (`SubscribeOptions.schemaName` settles it), one
   *   whose publishers of the type in use disagree on its definition (nothing
   *   in the app settles that), and one whose named type has no publisher at
   *   the moment. It is also `'pending'` for up to 5 s while the client
   *   asks the publishers' nodes, all at once, for the type's definition. No list changes when
   *   that ends, so there also re-read this from the message callback.
   *
   * Getter only, by design: a pending → active transition shows in an event
   * the consumer can already observe (the topic appearing fires
   * `onTopicsChange`; delivery fires the message callback itself). A
   * "waiting for topic" badge is a small wrapper:
   *
   * ```ts
   * const unsub = client.subscribe('/mode_gated/status', onMsg);
   * const render = () =>
   *   setBadge(client.getSubscriptionState('/mode_gated/status') === 'pending');
   * render();
   * const stop = client.onTopicsChange(render);
   * ```
   */
  getSubscriptionState(topic: string): SubscriptionState;

  /**
   * Publish `data` as one message of type `schemaName` on `topic`.
   *
   * The first publish on a topic also advertises it to the server, which
   * creates the ROS publisher. On Foxglove WebSocket and rosbridge the first
   * message waits until 150 ms after that advertise, because the robot's
   * subscribers need that time to find the new publisher and a best-effort one
   * misses what was sent before. Publishes made meanwhile wait behind it, in
   * order. Then it goes out whether or not anyone listens: neither bridge
   * can say. Call {@link IProtocolClient.ensureAdvertised} at least 150 ms
   * ahead where the first message must go out at once.
   *
   * A topic is advertised under the type of its latest `publish` or
   * `ensureAdvertised`. A call with a different type tears the old
   * advertisement down and advertises the new type, so a switch such as
   * `Twist` to `TwistStamped` needs no reconnect. The topic's pending
   * control-priority publish goes out under the old type first. Neither
   * bridge tells the client when it refuses the new type, so the limits
   * below are silent:
   *
   * - Foxglove WebSocket: the old type is torn down 20 ms after the bridge
   *   answers a question sent behind its last message, so a stop published
   *   right before the change still arrives. That is usually a few tens of
   *   milliseconds, and about 2 s with no answer. The advertise of the new
   *   type then waits 100 ms more (also after your own `unadvertise()`), and
   *   its first message the usual 150 ms after that. The 100 ms work around
   *   foxglove_bridge destroying the old ROS publisher late, which otherwise
   *   makes it refuse the new type. A topic that a
   *   subscription on the same bridge also listens to keeps its old type: the
   *   bridge refuses the new one whatever the wait.
   * - rosbridge: every publish names its type. The server keeps a publisher
   *   10 s after it is torn down and refuses another type on that topic
   *   meanwhile, so messages in the new type are dropped on the server for
   *   up to 10 s, then arrive.
   *
   * A topic that changes type within 150 ms of its first message may lose that
   * message on either bridge: the robot has not discovered the publisher yet.
   *
   * On Zenoh there is no bridge: the client is itself the publisher and
   * encodes the message itself, so it needs the type's definition. When no
   * supplied or bundled text serves, it asks the robot's nodes for it (up to
   * 5 s), and publishes on that topic meanwhile are dropped with one warning,
   * never sent late: call {@link IProtocolClient.ensureAdvertised} early, or
   * supply the type in {@link ProtocolClientOptions.schemaTexts}. Right after
   * `connect()`, before the client has read the robot's graph (it needs it
   * to know the domain and how the robot names the type), publishes are held
   * in call order and sent as soon as the graph is in. A control-priority
   * publish held there replaces the one held before it on the same topic, so
   * a burst of stale commands never goes out at once and no stop is
   * overtaken: apps that drive a robot should publish commands with
   * `priority: 'control'`. Held publishes are dropped, with one warning per
   * topic giving the count, when the graph is not read within 30 s of the
   * first one held, on `unadvertise()` of their topic, and on
   * `disconnect()`; silently when the connection drops. They are also dropped,
   * with a warning, when the graph is read but shows no ROS domain to use: no
   * nodes yet, or nodes on several domains and no `domainId` given to
   * `connect()`. Later publishes are dropped the same way until there is one.
   *
   * Fire and forget: nothing confirms delivery. While the client is not
   * connected, and from the call to `disconnect()` on, the call does nothing;
   * the message is dropped, not queued for later. `options.priority` decides how a publish is queued under load (see
   * {@link PublishOptions}). Whether the server accepts publishing at all is
   * reported by {@link IProtocolClient.getPublishPermission}.
   *
   * A `Time` field holding `ROBOT_NOW` is stamped with the robot's time (ADR
   * 0037). When robot time is unknown at the call, `publish()` throws
   * `RobotTimeUnknownError` and sends nothing. On Foxglove WebSocket the
   * stamp is filled when the message leaves, which can be later than the call
   * (the 150 ms wait, or the outbox under load); if robot time turned unknown
   * in between, that message is dropped with a logged warning instead of
   * going out with a wrong stamp. {@link IProtocolClient.getRobotTimeStatus}
   * reads `'unknown'` while that can happen.
   */
  publish(
    topic: string,
    schemaName: string,
    data: Record<string, unknown>,
    options?: PublishOptions,
  ): void;

  /**
   * Declare intent to publish on `topic` ahead of the first data message, so
   * the robot's subscribers have found the publisher by the time it is needed.
   * Call it when a screen opens for a topic whose first message must not wait,
   * such as an E-Stop: on Foxglove WebSocket and rosbridge a first `publish`
   * within 150 ms of this call still waits out the rest of those 150 ms, and
   * a later one goes out at once.
   *
   * No-op if already advertised under this type, and from the call to
   * `disconnect()` on. A different type re-advertises the topic, as
   * {@link IProtocolClient.publish} does. On Foxglove WebSocket a different
   * type within 100 ms of the old type's teardown is advertised once that
   * wait is over, and the 150 ms count from then.
   */
  ensureAdvertised(topic: string, schemaName: string): void;

  /**
   * Unadvertise a topic the client previously published to. Tells the
   * bridge to tear down its ROS publisher. Returns at once; a publish already
   * made on the topic and still waiting to be sent goes out before the
   * teardown, so a stop published just before this call still reaches the
   * robot:
   *
   * - On Foxglove WebSocket and rosbridge a waiting first message goes out
   *   when its 150 ms are over (see {@link IProtocolClient.publish}), and the
   *   teardown follows it.
   * - On Foxglove WebSocket the topic then stays 1 s more, because the bridge
   *   can lose a message whose topic goes away right behind it. A `publish`
   *   or `ensureAdvertised` of the same type before the teardown keeps the
   *   topic, with no new wait. `disconnect()` does not wait that second out.
   * - On Zenoh, right after `connect()` and until the client has read the
   *   robot's graph, a waiting publish is dropped instead, a stop included,
   *   with one warning (see {@link IProtocolClient.disconnect}).
   *
   * After this call, advertising the topic under another type waits 100 ms on
   * Foxglove WebSocket and may be refused for 10 s on rosbridge (see
   * {@link IProtocolClient.publish}).
   */
  unadvertise(topic: string): void;

  // ── Circuit breaker (per-topic) ─────────────────────────────────────────

  /**
   * Current breaker state for `topic`. Returns `'closed'` when no
   * subscription exists, so consumers don't need to null-check.
   */
  getBreakerState(topic: string): CircuitBreakerState;

  /**
   * `Date.now()` when the next auto-retry will fire for `topic`, or `null`
   * when the breaker is not in `tripped_auto`. Used by UIs to render a
   * countdown.
   */
  getBreakerNextRetryAt(topic: string): number | null;

  /**
   * Snapshot of the adaptive-throttle state for `topic`, or `null` when no
   * subscription exists. Used to render "currently capped at X Hz" badges.
   *
   * Every field advances on frame *receipt*, recomputed per received frame
   * (including frames the cap drops before parse), not on delivery to your
   * callback. So a subscribed topic that receives no traffic, one still
   * `'pending'` included, never updates: it reports its initial, pessimistic
   * cap until the first frame arrives, and
   * `bytesPerSec` is an arrival rate, not a delivered rate.
   */
  getSubscriptionStats(topic: string): SubscriptionStats | null;

  /**
   * Manual retry from any tripped state. Resumes the subscription via
   * `half_open`. No-op if the breaker is already closed or no subscription
   * exists.
   */
  breakerRetry(topic: string): void;

  /**
   * Cancel auto-retry for a subscription whose breaker is in `tripped_auto`,
   * transitioning to `tripped_manual`. No-op otherwise.
   */
  breakerDisable(topic: string): void;

  /**
   * Subscribe to breaker-state-change notifications for a topic. The
   * callback fires on every transition, in order. Returns an unsubscribe
   * function. A transition caused from inside a callback (with
   * `breakerRetry` or `breakerDisable`) is announced once every callback has
   * heard the one going round, so for that moment `getBreakerState` is
   * already ahead of the value a later callback is hearing. A callback
   * registered from inside another one hears the transition going round.
   */
  onBreakerStateChange(topic: string, cb: (state: CircuitBreakerState) => void): () => void;

  // ── Actions ─────────────────────────────────────────────────────────────

  /**
   * Dispatch a ROS 2 action goal and return a minimal handle for it,
   * synchronously. Throws when the client is not connected.
   *
   * `handle.outcome` resolves on any terminal state — SUCCEEDED (4),
   * CANCELED (5), ABORTED (6) — with the `action_msgs/msg/GoalStatus` value
   * and the result payload; a canceled or aborted goal is a resolution, not
   * an error, because the lifecycle was observed to its end. It also
   * resolves `{status: 0}` (STATUS_UNKNOWN) when the server answers that it
   * no longer knows the goal — its specified disowning answer, typically
   * after `result_timeout` eviction — entered on that positive evidence
   * only, never inferred from silence; see `ActionGoalOutcome.status`. A
   * goal that produces no evidence at all stays pending forever. It rejects
   * with `ActionGoalError` only when there is no lifecycle to report; branch
   * on its `reason` with a default case. The `'disconnected'` reason means
   * the outcome became permanently unobservable while the robot may still be
   * executing — reassess robot state on reconnect rather than treating it as
   * goal failure.
   *
   * `options.onFeedback` registers a best-effort per-goal progress callback
   * (newest state wins under pressure, no rate guarantee); consumers who
   * need every frame subscribe to the action's feedback topic themselves.
   * The handle never times out on its own — patience is the caller's
   * decision (`Promise.race`), and `cancel()` is the giving-up mechanism,
   * safe on a goal that never started.
   *
   * Two situations leave a goal pending with no further evidence coming: an
   * action that is still advertised whose server has died, and a goal the
   * server declined whose reply was lost on the way back. Neither is
   * distinguishable from a goal that is simply taking a long time, so an
   * application that needs a deadline sets its own:
   *
   * ```ts
   * const handle = client.sendActionGoal('/dock', 'my_robot/action/Dock', goal);
   * const deadline = new Promise<never>((_, reject) =>
   *   setTimeout(() => reject(new Error('dock did not finish in 60s')), 60_000),
   * );
   * try {
   *   const outcome = await Promise.race([handle.outcome, deadline]);
   * } catch (err) {
   *   handle.cancel();
   *   throw err;
   * }
   * ```
   *
   * `handle.acceptance` resolves with the server's decision to execute the
   * goal (`'accepted'`, `'rejected'` or `'unobservable'`) from whatever
   * evidence the transport provides, and never rejects. It is prompt on
   * Foxglove WebSocket and Zenoh, where the dispatch response carries the flag, and
   * late on rosbridge, where the bridge does not relay it and the first
   * feedback frame or the terminal is the evidence. Cancel-by-UUID and
   * cancel-all remain reachable via `callService` on the action's services
   * where the transport exposes them. {@link getActionNames} lists the
   * robot's actions and {@link getActionType} gives an action's type.
   *
   * If you do call `<action>/_action/send_goal` yourself, put the goal's own
   * fields at the **root** of the request beside `goal_id`, not under a
   * `goal` key. `rosidl` inlines them: three nav2 send-goal schemas captured
   * from a live bridge (jazzy, foxglove-sdk-cpp v0.25.1) all declare the flat
   * shape and none declares a nested one. Getting this wrong is silent rather
   * than fatal, which is what makes it worth stating: CDR carries no field
   * names, so a nested payload encodes without error, every real field is
   * written from its schema default, and the robot executes a goal nobody
   * sent. `sendActionGoal` encodes from the advertised schema and is correct
   * either way; a hand-built request is not.
   *
   * ```ts
   * // Correct: the goal's fields ride at the root.
   * await client.callService('/dock/_action/send_goal', {
   *   goal_id: { uuid: myUuidBytes },
   *   use_dock_id: true,
   *   dock_id: 'bay-3',
   * });
   * ```
   *
   * Transport notes: on rosbridge the client speaks the native
   * `send_action_goal` op family; the bridge's internal action client holds
   * a standing result request from acceptance, so the status-0 disowning
   * case never arises there — one contract, and rosbridge simply never
   * produces the middle value. On Foxglove WebSocket the client composes
   * dispatch from the hidden `_action/*` services and topics, which exist
   * only when the bridge runs with `include_hidden:=true`; on a stock
   * Foxglove bridge the outcome rejects fast with reason `'unavailable'`.
   * A goal sent before the bridge's first service list has arrived waits for
   * that list (at most 2 s, once per connection, as `callService` does) and
   * is then sent; a `cancel()` made during the wait is sent after the goal.
   * On Zenoh the client composes the goal the same way, from the hidden
   * services and topics rmw_zenoh always lists. A goal sent before the
   * robot's graph is read waits for it (at most 30 s, as a service call
   * does); on Jazzy and later it may then wait for the server node's own
   * description of `send_goal`, when no definition the client holds matches
   * the server's type, since that definition decides how the goal is laid
   * out in the request. Each ask of a node waits 5 s, and all of the
   * goal's waits together end 30 s after the call: a goal whose description
   * has not arrived by then rejects with reason `'server-error'` and is not
   * sent. With no `send_goal` for the action in the graph the outcome
   * rejects with reason `'unavailable'`.
   * The terminal result rides a standing `get_result` request armed when
   * the status topic first names the goal — immune to result eviction on
   * every distro and free of any client-side ceiling on goal duration. That
   * same watch is what lets the Foxglove client carry a goal whose `send_goal`
   * reply went missing at the bridge: the goal id is invented here before the
   * request is sent, so a status entry naming it proves the server holds the
   * goal, and from that point the server outranks any bridge-level failure.
   * Over rosbridge that recovery is not available, because the bridge relays
   * the goal without the client's goal id and never surfaces the one it mints,
   * so no status entry there can be matched to this goal.
   *
   * Note for consumers that implement `IProtocolClient` themselves (test
   * doubles, most commonly): the interface is the contract between the
   * library and its transports; additions to it ship in 0.1.x releases.
   * Prefer extending a shipped client or implementing a partial view.
   */
  sendActionGoal(
    action: string,
    actionType: string,
    goal: Record<string, unknown>,
    options?: SendActionGoalOptions,
  ): ActionGoalHandle;

  /**
   * The names of the robot's actions (`/dock`), sorted, read when you ask and
   * at no other time.
   *
   * An empty array means the robot has no actions the client can see. A list
   * that cannot be read rejects instead, with `DiscoveryUnavailableError` and
   * a `reason`:
   *
   * - `'not-offered'`: on Foxglove WebSocket, the bridge hides actions. That is
   *   its default: relaunch it with `include_hidden:=true`, which
   *   {@link sendActionGoal} needs too. With no action listed, the client reads
   *   the bridge's own `include_hidden` parameter to tell a robot without
   *   actions from a bridge that hides them. A bridge whose
   *   `service_whitelist` or capabilities leave out its own services cannot be
   *   asked, so it rejects even with the setting on. A bridge node renamed to
   *   something without `foxglove_bridge` in it cannot be asked, so it rejects
   *   too, unless a second bridge that kept the name runs on the same robot:
   *   the client then reads that one's setting. On rosbridge, rosapi is running but has no such call.
   * - `'helper-missing'`: on rosbridge, the rosapi node is not running or not
   *   found ({@link DiscoveryUnavailableReason}). The client asks a second time
   *   about 2 s after the first refusal before it says so.
   *
   * A lost connection or a timeout rejects with its own error. On rosbridge
   * each question waits up to 6 s. On Foxglove WebSocket a call right after
   * `connect()` waits for the first service list, up to 2 s, and reading
   * `include_hidden` waits up to 5 s for the bridge nodes listed, all asked at
   * once. On Zenoh a call right after `connect()` waits for the robot's graph,
   * up to 30 s.
   *
   * On rosbridge and Foxglove WebSocket an action that a node only uses, with
   * no server running, is listed as well. On both, an action needs its topics
   * to be listed, so a `topics_glob` (rosbridge) or `topic_whitelist`
   * (Foxglove) that hides those makes the list empty. A Foxglove bridge whose
   * `service_whitelist` leaves out the actions' services while it shows their
   * topics rejects `'not-offered'`, after 1 s in which the services could still
   * come: the bridge lists the two apart, usually within 0.1 s. An action that
   * started less than about a second ago can still be missing from the list,
   * without an error. A later call has it.
   *
   * @example
   * ```ts
   * for (const name of await client.getActionNames()) {
   *   const type = await client.getActionType(name);
   *   console.log(name, type ?? 'type not known, ask the user');
   * }
   * ```
   */
  getActionNames(): Promise<string[]>;

  /**
   * The type of the action `name`, in the form {@link sendActionGoal} takes
   * (`nav2_msgs/action/DockRobot`), or `null` when it is not known, which
   * includes an action the robot does not have. Give the name as
   * {@link getActionNames} does, with its leading slash: any other name is
   * `null`. Ask the user for the type then. Rejects only when the client is not connected, or loses the
   * connection while asking.
   *
   * On Foxglove WebSocket and Zenoh the type is read from what the robot
   * already lists. A call right after `connect()` waits for the first list, as
   * {@link getActionNames} does. On Foxglove it needs a bridge launched with
   * `include_hidden:=true`, an action that has just started can give `null`
   * until the bridge lists its services, and one whose server has stopped can
   * keep its type.
   *
   * On rosbridge no safe call returns the type, so the client reads it from
   * the server's own error text:
   *
   * - Each call leaves one or more error lines in the robot's log. Ask once
   *   per action and keep the answer.
   * - For an action whose package has no services, the client reads the
   *   refusal back from the robot's `/rosout` topic, usually within
   *   milliseconds. It asks every 0.4 s, up to 9 times, and then gives `null`:
   *   a bridge that has run for a while can stop passing its log on. This
   *   happens on ROS 2 Humble, above all while the app itself is subscribed
   *   to `/rosout`. An app that is subscribed to that action's feedback topic
   *   through the same bridge can get one message twice.
   * - A server that says nothing gives `null` after about 5 s. A
   *   `services_glob` that does not match the action's own
   *   `_action/get_result` service has that effect on every action.
   */
  getActionType(name: string): Promise<string | null>;

  // ── Services ────────────────────────────────────────────────────────────

  /**
   * Call a ROS service and resolve with its response. `options.timeoutMs`
   * bounds the individual call (see `CallServiceOptions.timeoutMs` for the
   * per-transport mechanics); zero or below throws synchronously. Omitting
   * it preserves the default behavior exactly.
   *
   * Resolves only with a response the client decoded. When the server
   * answered but the client cannot read the answer (no schema for it, an
   * encoding it does not decode, bytes that do not fit the schema, or a
   * malformed payload), the promise rejects with `ServiceResponseDecodeError`,
   * which carries the payload as `bytes` and the case as `reason`. That
   * rejection means the call reached the server; it says nothing about
   * whether the service succeeded. Rosbridge never produces it, because the
   * bridge decodes the response itself.
   *
   * On Foxglove WebSocket the bridge lists its services just after
   * `connect()` resolves. A call made before that list arrives, to a service
   * not yet known, waits for it (at most 2 s, once per connection) and then
   * goes ahead; a service still not listed then rejects as not available.
   * That wait comes before `timeoutMs` starts counting.
   *
   * On Zenoh a call made right after `connect()` waits until the client has
   * read the robot's graph and knows its ROS domain. That wait counts inside
   * `timeoutMs` (30 s when not given).
   */
  callService(
    service: string,
    request: Record<string, unknown>,
    options?: CallServiceOptions,
  ): Promise<Record<string, unknown>>;

  /**
   * Snapshot of services currently advertised by the robot. Returns an
   * empty list when discovery has not completed (e.g. immediately after
   * connect on rosbridge, before the first `/rosapi/services` poll).
   */
  getAvailableServices(): ServiceInfo[];

  /**
   * Subscribe to service-list changes. Fires immediately with the current
   * list and again on every update. Returns an unsubscribe function.
   *
   * A `cb` that throws on that immediate call is removed again before the
   * error reaches the caller, unless it was already registered.
   *
   * A newer list announced from inside a listener replaces the current one
   * for the listeners not called yet, and a listener registered from inside
   * `cb` hears the current list once, from its registration, as for
   * `onStatusChange`.
   */
  onServicesChange(cb: (services: ServiceInfo[]) => void): () => void;

  // ── Parameters ──────────────────────────────────────────────────────────
  //
  // Every parameter method goes through the node's own `rcl_interfaces`
  // services (`<node>/get_parameters` and its siblings) on every transport,
  // never through a bridge's own parameter shortcut. A parameter is named by
  // two arguments: the fully qualified node (`/controller`, `/ns/demo`) and
  // the parameter's name as the node declares it, dots included.
  //
  // When the node has no parameter services the client can see (an unknown
  // node, or a bridge whitelist that hides them), a call rejects with
  // `ParameterServiceError` reason `'no-parameter-services'`. Timeouts and
  // unreadable replies reject with the same errors `callService` uses.
  // `options.timeoutMs` bounds each request a method makes, not the method.
  // A call that fails is followed by one read of the service list, bounded
  // the same way, so a failure can take about twice `timeoutMs`.

  /**
   * The nodes whose parameter services the client can see: every node that
   * advertises `<node>/list_parameters`, sorted. Read fresh on each call.
   *
   * Rejects with `ParameterServiceError` reason `'discovery-unavailable'`
   * when the client cannot see the robot's services at all (rosbridge with
   * rosapi not running, or a Foxglove bridge that does not offer services),
   * rather than resolving `[]`, which would read as a robot with no
   * parameters.
   *
   * On rosbridge the list is a `/rosapi/services` call, which
   * `options.timeoutMs` bounds; a read that times out also rejects as
   * `'discovery-unavailable'`, with the timeout as `cause`. When the robot
   * says rosapi is not at that name and none is known yet, the call also
   * waits for the client to try the other one ({@link getDiscoveryState}),
   * within the same `timeoutMs`, or up to 5 s without one. On Foxglove
   * WebSocket the bridge pushes the list and the option has no request to
   * bound: right after `connect()` the call waits for the first list, up to
   * 2 s whatever `timeoutMs` says. On Zenoh it waits then for the robot's
   * graph, within `timeoutMs` (30 s when not given), and rejects as
   * `'discovery-unavailable'` if that runs out. The other parameter methods
   * wait as {@link callService} does.
   */
  getParameterNodes(options?: CallServiceOptions): Promise<string[]>;

  /**
   * The names of `node`'s parameters (`list_parameters`). With `prefixes`,
   * only names under them; `depth` limits how many dot-separated levels below
   * a prefix are listed, and 0 (the default) lists every level.
   */
  listParameters(node: string, options?: ListParametersOptions): Promise<string[]>;

  /**
   * Read parameters of `node`: one {@link ParameterReading} per name in
   * `names`, in the same order.
   *
   * A ROS 2 node answers a request naming any undeclared parameter, or any
   * declared one without a value, with nothing at all for the whole request.
   * The library sends the names together and, when that happens, asks again
   * one name at a time, so one bad name never hides the others. A name that
   * still comes back empty is described once to tell `'not-set'` from
   * `'undeclared'`. A node started with `allow_undeclared_parameters`
   * answers for every name as if it were declared without a value, so on
   * such a node an unknown name reads as `'not-set'`, never `'undeclared'`.
   *
   * On rosbridge the bridge never sends a reply that holds a non-empty byte
   * array, so the library first asks the parameters' types and does not read
   * the byte-array ones: each comes back as `'unreadable'` (an empty one too,
   * since its length is not known without reading it), and the rest are read
   * as usual.
   *
   * `options.timeoutMs` bounds each request, not the whole call: a read that
   * has to re-ask names one at a time, or describe them, makes several
   * requests in turn, so the call can take a few times `timeoutMs`.
   *
   * @example
   * Reading the robot's URDF. `robot_state_publisher` holds it as its
   * `robot_description` parameter, the same way on every transport. The node
   * follows its launch namespace (`/robot1/robot_state_publisher`) and can be
   * renamed at launch, so look it up with `getParameterNodes()` when the
   * default name is not there.
   * ```ts
   * const [reading] = await client.getParameters('/robot_state_publisher', [
   *   'robot_description',
   * ]);
   * const urdf =
   *   reading?.state === 'set' && reading.value.type === 'string'
   *     ? reading.value.value
   *     : null;
   * ```
   */
  getParameters(
    node: string,
    names: readonly string[],
    options?: CallServiceOptions,
  ): Promise<ParameterReading[]>;

  /**
   * Describe parameters of `node`: one {@link ParameterDescription} per name
   * in `names`, in the same order (type, description, read-only, dynamic
   * typing, ranges, additional constraints). A request naming an undeclared
   * parameter is isolated the same way as in `getParameters`, and
   * `options.timeoutMs` likewise bounds each request rather than the call.
   */
  describeParameters(
    node: string,
    names: readonly string[],
    options?: CallServiceOptions,
  ): Promise<ParameterDescription[]>;

  /**
   * Change parameters of `node`, each on its own: the node applies every
   * change it accepts and refuses the rest. Resolves with one
   * {@link ParameterSetResult} per change, in the same order; a refused
   * change carries the node's reason. Rejects only when the node could not
   * be asked.
   */
  setParameters(
    node: string,
    changes: readonly ParameterChange[],
    options?: CallServiceOptions,
  ): Promise<ParameterSetResult[]>;

  /**
   * Change parameters of `node` all together or not at all. Resolves with the
   * node's one answer: `successful` false means none of the changes was
   * applied, and `reason` says why. ROS 2 has no change across several nodes
   * as one unit, so neither does this.
   */
  setParametersAtomically(
    node: string,
    changes: readonly ParameterChange[],
    options?: CallServiceOptions,
  ): Promise<ParameterAtomicResult>;

  // ── Schemas ─────────────────────────────────────────────────────────────

  /**
   * Returns a default JSON template for a message schema, with every field
   * set to its zero / empty default. Returns `null` if the schema is
   * unknown or the protocol does not carry it. rosbridge does not embed
   * schemas in its wire format, so there it answers only the types the
   * library holds: the bundled system services (parameters, `CancelGoal`)
   * and the types in {@link ProtocolClientOptions.schemaTexts}. Foxglove WS
   * embeds them.
   *
   * Any message type the bridge describes is accepted, not only topic types:
   * on Foxglove WS that includes the request and response of an advertised
   * service (`std_srvs/srv/SetBool_Request`) and the goal of an advertised
   * action (`nav2_msgs/action/NavigateToPose_Goal`, the object
   * {@link IProtocolClient.sendActionGoal} takes). The goal needs the
   * action's hidden services, so a bridge launched without
   * `include_hidden:=true` returns `null` for it. A type with no fields gives
   * `{}`, so the keys of the template are the fields a request must name.
   */
  getSchemaTemplate(schemaName: string): Record<string, unknown> | null;

  /**
   * Describes a message type field by field: each field's type, which arrays
   * are fixed or bounded, string bounds, declared defaults, and the type's
   * constants. Resolves to `null` when the transport cannot describe the
   * type; never rejects for an unknown name.
   *
   * The answer is one flat map: {@link SchemaDefinition.root} is the type
   * asked for, and {@link SchemaDefinition.types} holds it and every type it
   * contains, each once, so a complex field's `type` is always a key of
   * `types`. Names are always in three parts (`geometry_msgs/msg/Point`),
   * whichever form the name was asked in or the bridge sent. Time and
   * duration fields are the nested types `builtin_interfaces/msg/Time` and
   * `builtin_interfaces/msg/Duration`, with fields `sec` and `nanosec`.
   *
   * - **Foxglove WebSocket:** every type {@link getSchemaTemplate} answers
   *   for that is described in ROS 2 `.msg` or IDL: topic types, the request
   *   and response of an advertised service, an action's goal. A channel's
   *   schema is read the way its messages are decoded: as IDL only when its
   *   schema encoding is exactly `ros2idl`, as `.msg` text otherwise, so IDL
   *   under another encoding is not described as IDL even where
   *   `getSchemaTemplate` builds a template from it. A channel
   *   described by JSON Schema or protobuf gives `null`. A service or goal
   *   type waits for the bridge's first service list after `connect()`, as
   *   service calls do; an advertised topic type answers at once.
   * - **rosbridge:** a message type some topic currently carries, read with
   *   one `/rosapi/topics_and_raw_types` call per lookup, and the request and
   *   response of the system services the library bundles (parameters,
   *   `CancelGoal`), with no call. A type in
   *   {@link ProtocolClientOptions.schemaTexts} answers too: a message type
   *   from its supplied text when no topic's text describes it, a service or
   *   action type with no call. Any other service or action type gives
   *   `null`. The library never asks rosapi's type-detail services, which
   *   stop `rosapi_node` on types with a bounded field on every released
   *   rosbridge.
   * - **Zenoh:** the robot sends no type descriptions with its messages, so
   *   the answer comes, in order, from {@link ProtocolClientOptions.schemaTexts},
   *   the standard types the library bundles, or the description a node on
   *   the robot that uses the type gives when asked (Jazzy and later; Humble
   *   nodes cannot be asked). Right after `connect()` the call first waits up
   *   to 2 s for the robot's graph. Asking a node waits up to 5 s; a node
   *   that did not answer in time is not asked again by this method. Where
   *   the robot's graph carries a hash of the type (Jazzy and later), a
   *   supplied or bundled text is used only if its hash matches, so a text
   *   for another version of the type is not used.
   *
   * On every transport, `byte` and `char` fields read as `uint8`: the schema
   * parsers do not keep the difference.
   *
   * Every call returns new objects; changing them changes nothing in the
   * client.
   */
  getSchemaDefinition(schemaName: string): Promise<SchemaDefinition | null>;

  // ── Reconnection info ───────────────────────────────────────────────────

  /**
   * The automatic reconnect attempt in progress or waiting for its delay,
   * counted from `1`, and `0` when no reconnect cycle runs. It goes back to
   * `0` when the client gives up, before `'disconnected'` is announced, and
   * when `connect()` or `disconnect()` ends the cycle.
   *
   * `'disconnected'` or `'error'` with this at `0` means the client is idle
   * and waits for `connect()`. A drop that starts a cycle already reads
   * `1` at its `'disconnected'`, and an `'error'` a retry follows already
   * counts that retry.
   */
  readonly reconnectAttempt: number;
  /**
   * Attempts the client makes after a drop before it gives up: the value of
   * {@link ReconnectOptions.maxAttempts}, `5` by default, `Infinity` when
   * the client never gives up.
   */
  readonly maxReconnectAttempts: number;

  /**
   * The most recent error that drove the connection into a failure, or `null`
   * if none. Read this on a `status === 'error'` transition to recover the
   * reason. In particular, a `ProtocolMismatchError` detected *after* connect
   * resolves (the rosbridge-points-at-Foxglove case) is surfaced only here,
   * since there is no pending `connect()` promise left to reject. Cleared
   * only at the start of the next `connect()`: automatic reconnect attempts
   * keep it, so after a reconnect succeeds it can still name the last failure
   * while the status is `'connected'`. A connection that drops does not set
   * it, except where the transport can name a likely cause the app can fix:
   * on Zenoh, a router closing the WebSocket with code 1005 while this
   * client's keepalives were on time sets an error that points to WebSocket
   * pings.
   */
  getLastError(): Error | null;

  /**
   * Whether the server accepts publishing from this client, as far as the
   * transport says: `'allowed'`, `'refused'`, or `'unknown'` (ADR 0022). Use
   * it to grey out command controls before the user touches them.
   *
   * - **Foxglove WebSocket:** `'allowed'` when the bridge's `serverInfo` lists
   *   the `clientPublish` capability, `'refused'` when it does not. A
   *   `foxglove_bridge` launched without `clientPublish` in its `capabilities`
   *   parameter drops everything you publish, while `publish()` still returns
   *   normally and the status stays `'connected'`.
   * - **rosbridge:** always `'unknown'`. The protocol has no server-wide signal
   *   for it, and a topic refused by the server's `topics_pub_glob` is dropped
   *   with nothing on the wire.
   * - **Zenoh:** always `'unknown'`. The router does not tell a client what
   *   its access control denies.
   * - Before the first handshake and after disconnect: `'unknown'`.
   *
   * The answer is server-wide. `'allowed'` does not promise a given topic gets
   * through: a per-topic rule on the server (rosbridge `topics_pub_glob`, a
   * Foxglove topic whitelist) can still drop it. `publish()` behaves the same
   * whatever this returns; the library does not drop or throw on `'refused'`.
   *
   * The value changes only at a handshake, so re-read it when
   * {@link IProtocolClient.onStatusChange} reports `'connected'`; it is already
   * current inside that callback.
   */
  getPublishPermission(): PublishPermission;

  /**
   * Whether a `publish()` holding `ROBOT_NOW` can be stamped with the robot's
   * time right now, and how (ADR 0037). Check it before publishing a stamped
   * command and choose your own fallback when it reads `'unknown'`: the
   * library throws `RobotTimeUnknownError` rather than guess.
   *
   * - **rosbridge:** always `'bridge'`. The bridge stamps the field on
   *   arrival with its node clock (simulated time from rosbridge 2.0.0).
   * - **Foxglove WebSocket:** `'estimate'` once messages from the server,
   *   on any subscriptions, have arrived over at least 1 s with consistent
   *   timestamps, or, under simulated time, once the first `time` tick
   *   arrived. A burst arriving at once does not count: it may be latched
   *   messages replayed with old timestamps. `'unknown'` before that, after
   *   10 s with no message, after this device slept, after disconnect, and
   *   after a message arrives with a timestamp more than 1 s behind the
   *   estimate: a replay, or a message held up on a slow link, until the
   *   next on-time message; a robot clock stepped back, until messages at the
   *   new time have arrived over 1 s and it is relearnt. On a slow topic that
   *   can last up to the 10 s silence limit. The library subscribes to nothing
   *   to keep it alive: subscribe to a topic the robot streams.
   * - **Zenoh:** `'estimate'` by the same rules, from the publish time each
   *   live message carries. That is the clock of whichever machine published
   *   it, so subscribe to a topic the robot itself publishes. While the robot
   *   runs on simulated time (see {@link RobotTimeStatus.simTime}), only
   *   `/clock` messages count: subscribe to `/clock`, or it stays
   *   `'unknown'`. Also `'unknown'` until the robot's graph is read and its
   *   ROS domain known.
   *
   * The estimate trails robot time by the fastest one-way delay seen
   * recently, never leads it; its accuracy on a given link is not promised.
   */
  getRobotTimeStatus(): RobotTimeStatus;

  /**
   * The ROS domain this connection uses, or `undefined` when the client does
   * not know it.
   *
   * - **Zenoh:** the `domainId` given to the `connect()` that started this
   *   connection, from the moment that call is made. Without one, the domain
   *   the robot's nodes are on, once the first view of the graph is in and
   *   every node is on that one domain; `undefined` before that, and while
   *   nodes are on several domains behind the router. Nodes of other apps on
   *   this library do not count. Once known it stays through an automatic
   *   reconnect. It is `undefined` again after `disconnect()`, after a first
   *   `connect()` that failed or was aborted, and after a drop once the client
   *   stops retrying.
   * - **Foxglove WebSocket and rosbridge:** always `undefined`. The bridge
   *   runs on one domain and does not report it.
   */
  getDomainId(): number | undefined;

  /**
   * Whether the client can read the robot's topic and service lists right now
   * (ADR 0034). Use it to tell "this robot has no topics" from "the client
   * cannot read this robot's topics", and to show "loading" before the first
   * read.
   *
   * - **rosbridge:** the lists come from the `rosapi` node, which can stop
   *   while the bridge stays up. A list is `'unavailable'` with reason
   *   `'helper-missing'` once rosapi refuses a call twice: a `/rosapi/*` call
   *   answered "does not exist", then one `/rosapi/get_time` asked about 2 s
   *   later answered the same. One refusal is not enough, since a busy rosapi
   *   can refuse once. A timeout never sets it: the bridge's own "Timeout
   *   exceeded" reply and a call that gets no answer both leave the state as
   *   it was. Both lists are marked together, since rosapi serves both. The
   *   state clears on the next successful read of that list: the refresh
   *   (`ProtocolClientOptions.discoveryRefreshMs`) keeps asking, so a rosapi
   *   that comes back is noticed without a reconnect. With the refresh off,
   *   the topics state clears when `getAvailableTopics()` reads again, and
   *   the services state when the client reconnects, since services have no
   *   read of their own.
   *
   *   The client asks rosapi at `/rosapi/...` first. When the robot says that
   *   name does not exist, as on a bridge launched in a ROS namespace, it
   *   tries `rosapi/...`, which the bridge resolves in its own namespace, and
   *   uses the name that answers for the rest of the connection. Until one
   *   answers, `getAvailableTopics()`, `getParameterNodes()`,
   *   `getTopicEndpoints()` and `getSchemaDefinition()` wait up to 5 s for
   *   that second name before they give up. A `callService()` you make to
   *   `/rosapi/...` is sent as written.
   * - **Foxglove WebSocket:** both lists are `'unknown'` until the handshake
   *   completes (the bridge's `serverInfo`, then its first `advertise`), by
   *   which time the status is `'connected'`. Then topics are `'available'`.
   *   Services are `'not-offered'` when the bridge does not list the
   *   `services` capability. When it does, they stay `'unknown'` until the
   *   bridge's first service list, which it sends after the handshake, or
   *   until 2 s pass without one, and are `'available'` from then on.
   *   `'available'` means the bridge offers the list, not that it is
   *   complete: a bridge sends its advertisements over the first few
   *   seconds, so the list fills in after connect.
   * - **Zenoh:** both lists come from the router's view of the robot's graph.
   *   They are `'unknown'` until the first full view is in and the ROS domain
   *   is known, and `'available'` from then on. While nodes are on several
   *   domains and no `domainId` was given, they stay `'unknown'`.
   *   `'unavailable'` never appears: a router that denies the view says
   *   nothing.
   * - Before the first connect and after a disconnect: both `'unknown'`.
   *
   * While a list is `'unavailable'`, `getAvailableTopics()` and
   * `getAvailableServices()` keep returning the last list they had. Do not
   * present it as the robot's.
   */
  getDiscoveryState(): DiscoveryState;

  /**
   * Call `cb` with the {@link DiscoveryState} whenever either list's state
   * changes, and once at registration with the current state, as
   * `onStatusChange` does. Returns a function that removes `cb`.
   *
   * A newer state set from inside a listener replaces the current one for
   * the listeners not called yet, and a listener registered from inside `cb`
   * hears the current state once, from its registration, as for
   * `onStatusChange`.
   *
   * A `cb` that throws on a change after registration is reported to
   * `ProtocolClientOptions.logger.error`, and the other listeners still hear
   * the change. A `cb` that throws on the first call, during registration, is
   * removed again before the error reaches the caller, unless it was already
   * registered.
   */
  onDiscoveryStateChange(cb: (state: DiscoveryState) => void): () => void;

  /**
   * How far, in milliseconds, the link's delay has risen above its own recent
   * floor, or `null` when this transport cannot tell (ADR 0028). A rising
   * value means messages are queuing somewhere between the robot and this
   * device: in the bridge, the network, or this device's socket layer.
   *
   * Read it beside the JS-thread lag from `getMaxLagMs()`. The value rising
   * while lag stays flat points at the link. Both rising points at this
   * device, or at both, because a busy JS thread also delays when frames
   * reach the library. The library does not act on the value: when to lower
   * a rate or warn the user is your decision.
   *
   * - **Foxglove WebSocket:** read from the timestamp the server puts on every
   *   message frame, against this device's clock. The clocks need not agree:
   *   each subscribed topic is measured against the lowest delay it has shown
   *   over the last ten minutes, so a constant offset cancels, even one that
   *   differs from topic to topic. The value is the largest of those readings,
   *   since every topic shares the one socket. It updates on every frame,
   *   including frames a rate cap keeps from your callback. A topic counts
   *   while its last frame is under ten seconds old and its circuit breaker
   *   has not paused it. Each new subscription to the server starts the
   *   topic's floor over: the first subscribe to a topic, a breaker
   *   re-subscribe, a re-subscribe after the server advertises the topic
   *   again, and every subscribe on a new connection, but not a second
   *   `subscribe()` to a topic already subscribed. So a latched replay
   *   stamped with its original time reads 0 when it arrives oldest first or
   *   is at most four messages (`foxglove_bridge` stamps a replay on delivery
   *   anyway). A frame stamped 0, or with the same stamp as the frame before,
   *   is not counted: the server does not stamp, or its clock stopped (a
   *   paused simulation, while it stays paused). `null` when no topic counts:
   *   before the first frame,
   *   once nothing is subscribed, and once every subscribed topic has gone
   *   quiet or stopped advancing its stamp.
   * - **rosbridge:** always `null`. Its JSON frames carry no server timestamp.
   * - **Zenoh:** read the same way, from the Zenoh timestamp each live message
   *   carries. A message without one, and a latched message replayed from a
   *   publisher's history, is not counted.
   *
   * Some cases read wrong, and the library cannot detect them. A bridge on
   * simulated time (`use_sim_time`) stamps frames with the simulation's clock,
   * so a simulation running slower or faster than real time makes the value
   * meaningless. A simulation that resumes after a pause, or is reset to an
   * earlier time, reads the pause or the rewind as backlog for up to ten
   * minutes. A robot
   * clock stepped backwards, a robot clock stepped forwards and then back, or
   * this device's clock stepped forwards by less than ten minutes (by NTP, or
   * by hand), reads as backlog for up to ten minutes; a larger forward step
   * starts the floor over and reads 0. More than four latched messages replayed
   * newest first (several latched publishers on one topic) can read as
   * backlog until a fresh message arrives.
   *
   * A link that delivers nothing at all reads `null` after ten seconds, not a
   * large number: no frames look the same as a publisher that stopped, so the
   * library does not guess. Pair it with your own check on when a topic you
   * expect last delivered.
   *
   * There is no drop count: neither bridge reports dropped messages, and ROS 2
   * messages carry no sequence number to infer one from. The value rises
   * before a full bridge queue starts dropping, which is the moment worth
   * acting on.
   *
   * Where to warn is your call. One bench run on `foxglove_bridge` 3.6.0
   * (Jazzy), streaming a camera at up to 4.6 MB/s: with the link uncapped the
   * value never went above 20 ms; with it capped below the camera's byte rate
   * it passed 1 s within seconds of saturating, while lag stayed flat. So a
   * value held above about 1 s is a reasonable sign the link is behind. How
   * fast it falls once the link recovers was not measured.
   */
  getLinkBacklogMs(): number | null;

  // ── Events ──────────────────────────────────────────────────────────────

  /**
   * Call `cb` with each new {@link ConnectionStatus}. `cb` is also called
   * once, right away, with the current status. Returns a function that
   * removes `cb`.
   *
   * After that first call, a status is reported only when it changes.
   * Subscriptions do not survive a reconnect: resubscribe when the status
   * changes to `'connected'`. The first call can itself be `'connected'`
   * when you register on a client that is already connected, so a handler
   * that resubscribes should skip it (or track the previous status), or it
   * subscribes twice.
   *
   * On rosbridge, topic discovery for the new connection has not answered yet
   * when `cb` hears `'connected'`, and nothing is kept from the lost
   * connection. A topic resubscribed there without
   * `SubscribeOptions.schemaName` is sent without its type, the same as right
   * after a first connect: if the topic has no publisher yet, it starts
   * delivering only once discovery names it, which can take until the next
   * refresh (`ProtocolClientOptions.discoveryRefreshMs`), or never with the
   * refresh off. Pass `schemaName` when you know the type.
   *
   * By the time `cb` hears `'connected'`, the `connect()` call that led there
   * has already succeeded. Calling `disconnect()` from inside `cb` closes the
   * connection; it does not turn that `connect()` into a cancellation.
   *
   * When a listener's call leads to a newer status before every listener has
   * heard the current one, the listeners not called yet skip the current
   * status and hear the newer one, so the last status each listener hears is
   * the client's. A listener registered from inside `cb` hears the current
   * status once, from its registration.
   *
   * A `cb` that throws on a status change after registration is reported to
   * `ProtocolClientOptions.logger.error`, and the other listeners still hear
   * the change. A `cb` that throws on the first call, during registration, is
   * removed again before the error reaches the caller, unless it was already
   * registered.
   */
  onStatusChange(cb: (status: ConnectionStatus) => void): () => void;

  /**
   * Call `cb` with the full topic list (see {@link TopicInfo}) when the
   * transport reports a new one. Each call carries the whole list, not a
   * difference, so a handler that reacts to topics appearing should compare
   * against the list it saw last. Unlike `onStatusChange`, `cb` is not called
   * on registration: read `getAvailableTopics()` for the current list.
   * Returns a function that removes `cb`.
   *
   * - Foxglove WebSocket: `cb` fires for the list the bridge sends during the
   *   handshake, on connect and on every automatic reconnect, even when it is
   *   empty (the status is already `'connected'` by then), and then whenever
   *   the bridge advertises or unadvertises topics.
   * - rosbridge: `cb` fires when a discovery finds a set of topic names or
   *   types different from the previous one. The list starts empty on each
   *   connection, so the first discovery fires `cb` only if it finds at least
   *   one topic.
   * - Zenoh: `cb` fires for each connection's first full view of the robot's
   *   graph once a ROS domain is in use, on connect and on every automatic
   *   reconnect, even when it is empty, and then whenever a program on the
   *   robot starts or stops a topic.
   * - No transport calls `cb` when the list empties on disconnect.
   *
   * A newer list announced from inside a listener replaces the current one
   * for the listeners not called yet. A listener registered from inside `cb`
   * hears the list going round.
   */
  onTopicsChange(cb: (topics: TopicInfo[]) => void): () => void;

  /**
   * Call `cb` with each line the client writes to its connection log
   * (connects, discovery, reconnect attempts), prefixed with a
   * `[HH:MM:SS.mmm]` UTC time. Meant for an in-app diagnostics view; the
   * wording is not stable and should not be parsed. The same lines also go
   * to `ProtocolClientOptions.logger.log`. Returns a function that removes
   * `cb`. A `cb` that throws is reported to
   * `ProtocolClientOptions.logger.error`, and the other listeners still hear
   * the line. Every listener hears the lines in the order they were written:
   * a line written because of a `cb` call reaches the listeners once every
   * listener has heard the line going round.
   */
  onLog(cb: (log: string) => void): () => void;
}
