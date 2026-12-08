// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

import type { MessageDefinition } from '@foxglove/message-definition';
import { base64ToUint8 } from './base64';
import { ActionGoalError, ServiceResponseDecodeError } from './errors';
import { randomBytes } from './randomBytes';
import { rootDefinition } from './schemaToTemplate';
import type {
  ActionGoalAcceptance,
  ActionGoalHandle,
  ActionGoalOutcome,
  ProtocolLogger,
  RosMessage,
  SendActionGoalOptions,
  SubscribeOptions,
} from './types';

/**
 * The two promises of one goal dispatch, and the rules every transport keeps
 * when it settles them. Internal: each client finds the evidence on its own
 * wire and reports it here; what this owns is what the evidence means for the
 * handle (ADR 0012, ADR 0007).
 *
 * - `acceptance` resolves once and never rejects. A source that reports after
 *   it settled is ignored.
 * - A goal ends once, by {@link resolve} or {@link reject}. A later call does
 *   nothing, so an answer racing past the goal's end is harmless.
 * - When a goal ends, `onEnd` runs first, before either promise settles, so
 *   code reacting to the outcome never finds the goal still pending in its
 *   client.
 * - Acceptance settles before the outcome. With no evidence before it, a
 *   rejection with reason `'rejected'` reports `'rejected'`, so the two
 *   surfaces carrying the server's one answer agree, and any other end
 *   reports `'unobservable'`: the goal is over, so no evidence is still on
 *   its way. Acceptance already settled keeps its first value. A terminal
 *   that implies execution is evidence the caller reports through
 *   {@link accept} before resolving, since only the transport knows which of
 *   its terminals do.
 */
export class GoalSettlement {
  /** The handle's `outcome`. */
  readonly outcome: Promise<ActionGoalOutcome>;
  /** The handle's `acceptance`. Never rejects. */
  readonly acceptance: Promise<ActionGoalAcceptance>;

  private resolveOutcome!: (outcome: ActionGoalOutcome) => void;
  private rejectOutcome!: (error: Error) => void;
  private resolveAcceptance!: (acceptance: ActionGoalAcceptance) => void;
  private acceptanceSettled = false;
  private hasEnded = false;

  /**
   * @param onEnd Runs once, when the goal ends, before either promise
   *   settles: the client drops the goal from its tables and releases what it
   *   held for it.
   */
  constructor(private readonly onEnd: () => void = () => {}) {
    this.outcome = new Promise<ActionGoalOutcome>((resolve, reject) => {
      this.resolveOutcome = resolve;
      this.rejectOutcome = reject;
    });
    this.acceptance = new Promise<ActionGoalAcceptance>((resolve) => {
      this.resolveAcceptance = resolve;
    });
  }

  /** Whether the goal has ended. */
  get ended(): boolean {
    return this.hasEnded;
  }

  /** Evidence the server took the goal on. */
  accept(): void {
    this.settleAcceptance('accepted');
  }

  /** End the goal with the lifecycle it reached. */
  resolve(outcome: ActionGoalOutcome): void {
    if (!this.end()) return;
    this.settleAcceptance('unobservable');
    this.resolveOutcome(outcome);
  }

  /** End the goal with no lifecycle to report. */
  reject(error: ActionGoalError): void {
    if (!this.end()) return;
    this.settleAcceptance(error.reason === 'rejected' ? 'rejected' : 'unobservable');
    this.rejectOutcome(error);
  }

  private end(): boolean {
    if (this.hasEnded) return false;
    this.hasEnded = true;
    this.onEnd();
    return true;
  }

  private settleAcceptance(value: ActionGoalAcceptance): void {
    if (this.acceptanceSettled) return;
    this.acceptanceSettled = true;
    this.resolveAcceptance(value);
  }
}

/**
 * Generate a client-invented goal UUID (16 bytes, RFC 4122 v4 bit layout).
 * The UUID is a correlation key for filtering the action's shared status and
 * feedback topics, not a security token (see `randomBytes`).
 */
function generateGoalUuid(): Uint8Array {
  const bytes = randomBytes(16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  return bytes;
}

function uuidBytesToHex(bytes: ArrayLike<number>): string {
  let s = '';
  for (let i = 0; i < bytes.length; i++) {
    s += (bytes[i]! & 0xff).toString(16).padStart(2, '0');
  }
  return s;
}

/**
 * Normalize a goal UUID as it appears in a decoded message to a hex key, or
 * `null` when the value is not a 16-byte UUID in any known spelling. Three
 * spellings arrive in practice: a `Uint8Array` (CDR decode of `uint8[16]`),
 * a plain number array (JSON-encoded channels that serialize byte arrays as
 * arrays), and a base64 string (JSON serializers that pack byte arrays,
 * which is how a `foxglove_bridge` JSON channel ships them).
 */
function uuidValueToHex(value: unknown): string | null {
  if (value instanceof Uint8Array) {
    return value.length === 16 ? uuidBytesToHex(value) : null;
  }
  if (Array.isArray(value)) {
    return value.length === 16 ? uuidBytesToHex(value as number[]) : null;
  }
  if (typeof value === 'string') {
    const bytes = base64ToUint8(value);
    return bytes.length === 16 ? uuidBytesToHex(bytes) : null;
  }
  return null;
}

/** Terminal `action_msgs/msg/GoalStatus` floor: 4 SUCCEEDED, 5 CANCELED, 6 ABORTED. */
const GOAL_STATUS_TERMINAL_FLOOR = 4;

/**
 * The status a `status_list` gives the goal whose UUID hex is `key`: its
 * numeric status, `-1` when the entry names the goal with no numeric status,
 * or `null` when no entry names it.
 */
function statusNaming(list: unknown[], key: string): number | null {
  for (const entry of list) {
    const rec = entry as Record<string, unknown>;
    const info = rec.goal_info as Record<string, unknown> | undefined;
    const goalId = (info?.goal_id as Record<string, unknown> | undefined)?.uuid;
    if (uuidValueToHex(goalId) !== key) continue;
    return typeof rec.status === 'number' ? rec.status : -1;
  }
  return null;
}

/**
 * True if a parsed `<Action>_SendGoal_Request` really does carry the goal as a
 * nested member.
 *
 * `rosidl` does not generate one: it emits `unique_identifier_msgs/UUID
 * goal_id` followed by the goal's own fields inlined at the root, which is
 * what three nav2 send-goal schemas captured from a live bridge show (jazzy,
 * foxglove-sdk-cpp v0.25.1; `tests/fixtures/`). The encoder still asks rather
 * than assuming, because CDR carries no field names: a payload whose keys do
 * not match the definition encodes without error, writing each unmatched field
 * from its schema default. Guessing wrong in either direction is silent on the
 * wire and arrives at the robot as a goal nobody asked for.
 *
 * The name alone is not the witness, because a goal may declare a member of
 * its own called `goal`: nav2's `ComputePathToPose` does, as
 * `geometry_msgs/PoseStamped goal` beside `start`, `planner_id` and
 * `use_start`. Inlined, that field sits at the root looking exactly like a
 * wrapper. The **type** separates them, and it is the one thing `rosidl`
 * fixes about the wrapper: it is always named `<Action>_Goal` (ADR 0031).
 * A field named `goal` whose type does not end in `_Goal` is the goal's own
 * data and the request is flat.
 */
export function requestNestsGoal(defs: MessageDefinition[], action: string | undefined): boolean {
  return declaresActionWrapper(defs, 'goal', '_Goal', action);
}

/**
 * The bare action name (`NavigateToPose`) of an action service type such as
 * `nav2_msgs/action/NavigateToPose_SendGoal`, or `undefined` when the type is
 * unknown or not that leg's.
 */
export function actionNameOf(
  serviceType: string | undefined,
  leg: '_SendGoal' | '_GetResult',
): string | undefined {
  if (serviceType === undefined) return undefined;
  const bare = serviceType.slice(serviceType.lastIndexOf('/') + 1);
  return bare.length > leg.length && bare.endsWith(leg) ? bare.slice(0, -leg.length) : undefined;
}

/**
 * True if the root of `defs` declares `member` as the `rosidl`-generated
 * action wrapper: a single struct field of that name whose type is
 * `<Action>` plus `suffix` (`_Goal`, `_Result`, `_Feedback`). The type is
 * compared on its bare name, so `my_pkg/Dock_Goal` and
 * `my_pkg/action/Dock_Goal` answer the same. With `action` (the bare action
 * name, from the action's advertised service types) the type must be that
 * action's own wrapper, so a field of another action's `_Result` type stays a
 * payload field. Without it, any type ending in `suffix` counts, and a type
 * that is nothing but the suffix does not. The one rule for all three legs
 * (ADR 0031).
 */
function declaresActionWrapper(
  defs: MessageDefinition[],
  member: string,
  suffix: string,
  action: string | undefined,
): boolean {
  const root = rootDefinition(defs);
  if (!root) return false;
  return root.definitions.some((f) => {
    if (f.name !== member || f.isComplex !== true || f.isArray === true || f.isConstant) {
      return false;
    }
    const bare = f.type.slice(f.type.lastIndexOf('/') + 1);
    if (action !== undefined) return bare === `${action}${suffix}`;
    return bare.length > suffix.length && bare.endsWith(suffix);
  });
}

/**
 * Read the payload out of a decoded ROS 2 action envelope, whichever way the
 * bridge advertised it.
 *
 * The advertised definition inlines the action-generated wrapper types —
 * `<Action>_Goal`, `_Feedback`, `_Result` — into the root of the type that
 * carries them, putting a comment where a `MSG:` separator would go. Ordinary message types
 * keep their sections, so only these three members are ever in question, and
 * only on the three legs that carry one: the send-goal request, the feedback
 * message, and the GetResult response. Status and `cancel_goal` nest
 * `action_msgs/GoalInfo`, an ordinary type, and are not affected.
 *
 * `nests` is the answer from the definition the frame was decoded with
 * ({@link declaresActionWrapper}): the wrapper is nested only where the
 * definition declares a member of the wrapper's type. The decoded value
 * alone cannot tell, because a result or feedback may declare a struct field
 * of its own named `result` or `feedback`, and that decodes to a record too
 * (ADR 0031, superseding ADR 0013 decision 2). `undefined` means no
 * definition is at hand, and only then does the value decide: a record under
 * `member` is taken for the wrapper. Either way, the fields not nested are at
 * the root beside the envelope keys named in `exclude`.
 *
 * A payload field whose name collides with an excluded envelope key is lost
 * on the inlined branch. That is inherent to a wire format the bridge has
 * already flattened, and it is the tradeoff the GetResult lift takes with
 * `status`.
 *
 * `member` itself is NOT in that class and is deliberately not excluded on
 * the inlined branch. The whole meaning of that branch is that no wrapper
 * occupies the name, so a key named `feedback` or `result` found there is the
 * payload's own field, of whatever type: an action whose feedback declares
 * `float32 feedback`, or a result that declares `builtin_interfaces/Time
 * result`. Nothing occupies the name for it to collide with, so unlike
 * `status` and `goal_id` it is recoverable, and up to 0.1.12 it was dropped
 * anyway.
 */
function liftActionWrapper(
  rec: Record<string, unknown>,
  nests: boolean | undefined,
  member: string,
  ...exclude: string[]
): Record<string, unknown> {
  const nested = rec[member];
  // A typed array (CDR's decode of `int32[]` and friends) is an object too,
  // but a payload field, never the struct wrapper.
  if (
    nests !== false &&
    nested !== null &&
    typeof nested === 'object' &&
    !Array.isArray(nested) &&
    !ArrayBuffer.isView(nested)
  ) {
    return nested as Record<string, unknown>;
  }
  const lifted: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) {
    if (!exclude.includes(k)) lifted[k] = v;
  }
  return lifted;
}

/**
 * A service call the composition made: its answer, and disposal. Disposal
 * is not cancellation: the server may still answer, and the client simply
 * stops waiting. A bounded call clears itself when its timer fires; an
 * unbounded one has nothing to clear it, which is what `forget` is for
 * (ADR 0009).
 */
export interface ActionGoalCall {
  promise: Promise<Record<string, unknown>>;
  forget: () => void;
}

/**
 * What a transport supplies to run a goal as service calls and topics: the
 * transports with no action primitive of their own. Nothing in the
 * composition asks which transport it runs on (ADR 0013). Two pieces still
 * carry Foxglove WebSocket's wording: a failed dispatch is classified
 * `'unavailable'` by its "not available" text, and the log lines speak of a
 * bridge.
 */
export interface ActionGoalPort {
  /** The client's log prefix, such as `[FoxgloveClient]`. */
  readonly label: string;
  readonly logger: ProtocolLogger;
  /** A line for the client's own log (its `onLog` listeners). */
  log(message: string): void;
  /**
   * The `send_goal` service as the robot offers it, or `null` when it does
   * not. `type` is its service type, when known; `requestDefs` reads its
   * request definition, `null` when none can be read.
   */
  findSendGoal(
    service: string,
  ): { type: string | undefined; requestDefs: () => MessageDefinition[] | null } | null;
  /** The `'unavailable'` detail for an action whose `send_goal` is not offered. */
  unavailableDetail(service: string): string;
  /**
   * An internal call on one of the action's services. `timeoutMs: null` is
   * unbounded, `undefined` the 30 s default. `workGoverned`: the server
   * answers at the goal's own pace, so the round trip feeds no latency
   * sample (ADR 0016).
   */
  call(
    service: string,
    request: Record<string, unknown>,
    options: { timeoutMs: null | undefined; workGoverned: boolean },
  ): ActionGoalCall;
  /** The `cancel_goal` request, sent as the client's public `callService` sends one. */
  cancel(service: string, request: Record<string, unknown>): Promise<unknown>;
  subscribe(
    topic: string,
    callback: (msg: RosMessage) => void,
    options: SubscribeOptions,
  ): () => void;
  /** The definition that decoded a record, when one did (ADR 0031). */
  definitionOf(record: object): MessageDefinition[] | undefined;
  /** Hold the goal so the client's teardown can end it as `'disconnected'`. */
  track(key: string, fail: (error: ActionGoalError) => void): void;
  /** Release the goal from the teardown table. */
  untrack(key: string): void;
}

/**
 * A handle for a goal held until `ready` settles, then sent by `start`,
 * whose outcome and acceptance it follows: the wait a client makes right
 * after connect, while what the goal needs from the robot is not in yet. A
 * cancel made during the wait is applied to the goal once it is sent, the
 * same as a cancel made right after dispatch. When the link is down once the
 * wait ends (`connected` false), the goal is never sent and rejects
 * `'disconnected'`.
 */
export function sendActionGoalAfter(
  ready: Promise<unknown>,
  action: string,
  connected: () => boolean,
  start: () => ActionGoalHandle,
): ActionGoalHandle {
  let inner: ActionGoalHandle | null = null;
  let cancelRequested = false;
  const started = ready.then((): ActionGoalHandle => {
    if (!connected()) {
      throw new ActionGoalError(
        'disconnected',
        action,
        'Connection closed before the goal was sent.',
      );
    }
    inner = start();
    if (cancelRequested) inner.cancel();
    return inner;
  });
  return {
    outcome: started.then((h) => h.outcome),
    // Acceptance never rejects (ADR 0012): a goal never sent is unobservable.
    acceptance: started.then(
      (h) => h.acceptance,
      (): ActionGoalAcceptance => 'unobservable',
    ),
    cancel: () => {
      if (inner) inner.cancel();
      else cancelRequested = true;
    },
  };
}

/**
 * Dispatch a goal built from the action's hidden services and topics
 * (`<action>/_action/send_goal`, `get_result`, `cancel_goal`, `feedback`,
 * `status`), for a transport with no action primitive: the goal-dispatch
 * contract (ADR 0006, 0007, 0009, 0011, 0012, 0013, 0014, 0031) over the
 * port's calls and subscriptions.
 */
export function sendComposedActionGoal(
  port: ActionGoalPort,
  action: string,
  goal: Record<string, unknown>,
  options?: SendActionGoalOptions,
): ActionGoalHandle {
  const uuid = generateGoalUuid();
  const uuidArr = Array.from(uuid);
  const key = uuidBytesToHex(uuid);
  const sendGoalService = `${action}/_action/send_goal`;

  // Acceptance (ADR 0012). Resolves on evidence, never on a clock, and
  // never rejects: most callers will not await it, and a rejecting promise
  // nobody awaits is an unhandled-rejection trap in every runtime this
  // library targets. Four sources feed it, whichever lands first — the
  // dispatch response, a status entry naming the goal, a per-goal feedback
  // frame, and a terminal that implies the goal ran — and the settlement
  // reports `'unobservable'` for a goal that ends having produced none of
  // them.
  //
  // Three of the four are always present. The feedback source is not: the
  // subscription below is created only when the caller passed `onFeedback`,
  // because feedback is opt-in (ADR 0006 decision 5) and this client does
  // not subscribe to a topic nobody asked for. Nothing is lost by that, and
  // a rig bench on 2026-08-26 measured why on Foxglove WebSocket: the
  // dispatch response carries `bool accepted` and arrived 6.2 ms before the
  // first feedback frame, with the feedback callback having fired zero
  // times when acceptance settled. Feedback is a redundant source here, not
  // a load-bearing one.
  let unsubStatus: (() => void) | null = null;
  let unsubFeedback: (() => void) | null = null;

  // Disposal for the composition's unbounded requests. They carry no timer
  // by design, so a goal that ends while one is still outstanding (the
  // ordinary shape of a lost dispatch answer) has to drop them itself, or
  // they sit in the pending table until the next disconnect (ADR 0009
  // decision 5).
  let forgetDispatch: (() => void) | null = null;
  let forgetStandingResult: (() => void) | null = null;
  const forgetPendingCalls = (): void => {
    if (forgetDispatch) {
      forgetDispatch();
      forgetDispatch = null;
    }
    if (forgetStandingResult) {
      forgetStandingResult();
      forgetStandingResult = null;
    }
  };

  // Ends the goal once: drops it from the teardown table and releases its
  // requests and subscriptions before either promise settles.
  const settlement = new GoalSettlement(() => {
    port.untrack(key);
    forgetPendingCalls();
    if (unsubStatus) {
      unsubStatus();
      unsubStatus = null;
    }
    if (unsubFeedback) {
      unsubFeedback();
      unsubFeedback = null;
    }
  });
  const { outcome, acceptance } = settlement;
  const fail = (e: ActionGoalError): void => settlement.reject(e);

  // Fail fast when the robot does not offer the action's hidden services:
  // nothing later in the composition can work.
  const sendGoalInfo = port.findSendGoal(sendGoalService);
  if (!sendGoalInfo) {
    fail(new ActionGoalError('unavailable', action, port.unavailableDetail(sendGoalService)));
    return { outcome, acceptance, cancel: () => {} };
  }

  port.track(key, fail);
  // Names the wrapper types on all three legs (`<Action>_Goal`, `_Feedback`,
  // `_Result`), from the robot's own advertisement, not the caller's type.
  const actionName = actionNameOf(sendGoalInfo.type, '_SendGoal');

  // Per-goal feedback rides the action's shared feedback topic, filtered
  // by our UUID. `latest-only`: the contract is best-effort progress where
  // the newest state wins; conflation under pressure is safe by
  // construction because each frame restates progress.
  const onFeedback = options?.onFeedback;
  if (onFeedback) {
    unsubFeedback = port.subscribe(
      `${action}/_action/feedback`,
      (msg) => {
        const data = msg.data;
        if (data instanceof Uint8Array) return; // undecodable channel; feedback is best-effort
        const rec = data as Record<string, unknown>;
        const goalId = (rec.goal_id as Record<string, unknown> | undefined)?.uuid;
        if (uuidValueToHex(goalId) !== key) return;
        // A server only feeds back on a goal it is executing.
        settlement.accept();
        const defs = port.definitionOf(rec);
        const nests = defs
          ? declaresActionWrapper(defs, 'feedback', '_Feedback', actionName)
          : undefined;
        try {
          onFeedback(liftActionWrapper(rec, nests, 'feedback', 'goal_id'));
        } catch (err) {
          port.logger.error(`${port.label} Action feedback callback error:`, err);
        }
      },
      { dispatchMode: 'latest-only' },
    );
  }

  // Status watch on the shared `_action/status` topic, keyed by our UUID.
  // It arms the standing result request, classifies residuals (ADR 0007),
  // and is released at settle. Uncapped and non-adaptive: status is an
  // event topic (a goal's terminal frame is the moment the topic goes
  // quiet), so no gate may discard it.
  const getResultService = `${action}/_action/get_result`;
  let armed = false;
  let observed = false;
  let absent = false;
  let probeInFlight = false;
  let lastNamedStatus = -1;
  let resultAwaitingStatus: Record<string, unknown> | null = null;

  // The single funnel for all three result paths: the standing request, the
  // ADR 0007 probe, and the status-supplied terminal.
  //
  // `foxglove_bridge` advertises the GetResult response schema flattened,
  // inlining the action result's own fields at the top level with no `MSG:`
  // separator, so the fields are lifted back out (ADR 0011) unless the
  // definition that decoded the response declares the wrapper (ADR 0031).
  // The numeric-status gate is load-bearing, not decoration: a
  // response held for the watch's status, or decoded without a numeric
  // `status`, is not a GetResult answer, and its fields are not the
  // result. A real GetResult answer always carries a numeric `status`.
  // `status` itself is excluded from the lift, so the authoritative
  // terminal enum can never be overwritten by a result field.
  const settleResult = (status: number, resp: Record<string, unknown>): void => {
    // One witness for both shapes, and it is the definition that decoded the
    // response: a `result` member of type `<Action>_Result` is the nested
    // wrapper and is returned whole, anything else means the fields are at
    // the root (ADR 0031). A result may declare a member of its own named
    // `result`, of any type, and it stays one of the result's fields. A JSON
    // answer was decoded by no definition, so its own shape decides.
    const defs = port.definitionOf(resp);
    const nests = defs ? declaresActionWrapper(defs, 'result', '_Result', actionName) : undefined;
    const result =
      typeof resp.status === 'number' ? liftActionWrapper(resp, nests, 'result', 'status') : {};
    // A goal that succeeded, was canceled or aborted was accepted to get
    // there. STATUS_UNKNOWN (0) is excluded: a server answering that it no
    // longer knows the goal says nothing about whether it ever took it on,
    // so that path falls through to the settlement's `'unobservable'`.
    if (status >= GOAL_STATUS_TERMINAL_FLOOR) settlement.accept();
    settlement.resolve({ status, result });
  };

  // The standing `get_result`, armed on the FIRST status frame naming our
  // UUID — never at acceptance: the rclcpp server registers the goal only
  // after sending the goal response, so an accept-time request can draw a
  // spurious STATUS_UNKNOWN for a healthy goal. It is the primary result
  // channel: the server answers it synchronously at the terminal
  // transition, before the `result_timeout` expiry clock arms, which
  // makes it immune to result eviction on every distro — including
  // humble, whose expiry runs from acceptance and would defeat any
  // fetch-after-terminal design for goals outliving `result_timeout`.
  // Internally unbounded (`timeoutMs: null`): a goal's lifetime is not
  // time-bounded, and a 30 s ride-along would reintroduce the ceiling
  // this architecture removes.
  const armStandingResult = (): void => {
    if (armed || settlement.ended) return;
    armed = true;
    const standing = port.call(
      getResultService,
      { goal_id: { uuid: uuidArr } },
      // `workGoverned`: the server answers this at the terminal transition,
      // so its round trip is the goal's duration and not the connection's
      // (ADR 0016).
      { timeoutMs: null, workGoverned: true },
    );
    forgetStandingResult = standing.forget;
    // An answer with no readable status: the server answered, but what it
    // said cannot be read (ADR 0020), or it decoded without a numeric
    // `status`. Either way it carries no status, so the watch supplies one.
    const deferToWatch = (resp: Record<string, unknown>): void => {
      if (lastNamedStatus >= GOAL_STATUS_TERMINAL_FLOOR) {
        // The watch already saw the terminal transition; report that
        // status with an empty result, matching the pre-standing-request
        // behavior.
        settleResult(lastNamedStatus, {});
      } else {
        // No terminal frame yet: hold it and let the watch's terminal
        // frame supply the status.
        resultAwaitingStatus = resp;
      }
    };
    standing.promise
      .then((resp) => {
        if (settlement.ended) return;
        if (typeof resp.status === 'number') {
          settleResult(resp.status, resp);
        } else {
          deferToWatch(resp);
        }
      })
      .catch((err: unknown) => {
        if (err instanceof ServiceResponseDecodeError) {
          if (settlement.ended) return;
          // Whatever result the robot sent is lost here; say so.
          port.logger.warn(
            `${port.label} The get_result answer for a goal on "${action}" could not be ` +
              `read (${err.reason}); the goal settles from ${action}/_action/status with an ` +
              `empty result.`,
          );
          deferToWatch({});
          return;
        }
        fail(
          new ActionGoalError(
            'server-error',
            action,
            err instanceof Error ? err.message : String(err),
          ),
        );
      });
  };

  // The residual probe (ADR 0007): fired once per absence episode when a
  // readable status array stops naming a goal the watch has previously
  // observed. Bounded by the ordinary 30 s default — an unknown-goal
  // answer is immediate, and a probe that parks on a still-live goal is
  // superseded by the standing request anyway. Only the server's own
  // answer settles anything: STATUS_UNKNOWN resolves the designed
  // `{status: 0}` disowning outcome, a real terminal resolves normally,
  // and everything else (a non-terminal status, an undecodable payload, a
  // timeout, a transport rejection) is inconclusive and leaves the goal
  // pending for the watch to keep classifying.
  const probeResult = (): void => {
    if (probeInFlight || settlement.ended) return;
    probeInFlight = true;
    port
      .call(
        getResultService,
        { goal_id: { uuid: uuidArr } },
        // Bounded by the 30 s default, and still work-governed: a probe that
        // lands on a goal the server still owns is answered at that goal's
        // terminal like any other `get_result` (ADR 0016).
        { timeoutMs: undefined, workGoverned: true },
      )
      .promise.then((resp) => {
        probeInFlight = false;
        if (settlement.ended) return;
        const s = resp.status;
        if (typeof s === 'number' && (s === 0 || s >= GOAL_STATUS_TERMINAL_FLOOR)) {
          settleResult(s, resp);
        }
      })
      .catch(() => {
        probeInFlight = false;
      });
  };

  unsubStatus = port.subscribe(
    `${action}/_action/status`,
    (msg) => {
      if (settlement.ended) return;
      const data = msg.data;
      if (data instanceof Uint8Array) return;
      const list = (data as Record<string, unknown>).status_list;
      if (!Array.isArray(list)) return;

      const named = statusNaming(list, key);
      if (named !== null) {
        observed = true;
        absent = false;
        // The server never registers a goal it refused, and this id was
        // invented client-side before dispatch, so a status entry naming it
        // is positive proof of acceptance (ADR 0009 decision 2's inference,
        // on the same evidence). This is the source that covers a lost
        // dispatch response.
        settlement.accept();
        lastNamedStatus = named;
        armStandingResult();
        if (resultAwaitingStatus !== null && named >= GOAL_STATUS_TERMINAL_FLOOR) {
          settleResult(named, resultAwaitingStatus);
        }
        return;
      }

      // A readable array that does not name the goal. Before any
      // observation that is expected (the latch replay may predate the
      // goal, and probing then can draw a spurious UNKNOWN); after
      // observation it opens an absence episode: probe once, and let the
      // server's own answer classify. Reappearance above withdraws the
      // episode so a later absence can probe again.
      if (!observed || absent) return;
      absent = true;
      probeResult();
    },
    { maxFrequency: 0, disableAdaptive: true },
  );

  // Internally unbounded (`timeoutMs: null`), like the standing get_result
  // armed beside it. The 30 s this used to inherit from `callService` was
  // never chosen for actions: it is the public service default, and a
  // dispatch answer that goes missing (measured, roughly one restarted-server
  // run in seven) is not evidence that the goal does not exist. Every native
  // ROS 2 action client waits for the answer or not at all, and rosbridge
  // never had a dispatch deadline here either. ADR 0009.
  // The request shape follows the advertised schema. `rosidl` inlines the
  // goal's fields at the root beside `goal_id`, so that is both the shape a
  // real bridge asks for and the fallback when no schema could be read; a
  // root that genuinely declares a complex `goal` member gets the nested
  // form instead. Up to 0.1.11 this always nested, and because CDR matches
  // fields by position rather than by name, the writer silently wrote every
  // real goal field from its schema default: a `DockRobot` goal went out as
  // `use_dock_id: true, max_staging_time: 1000.0` with the caller's dock id
  // dropped, and no error was raised anywhere on the path.
  //
  // `goal_id` is written after the spread so a goal that happens to carry a
  // field of that name cannot displace the id this client invented. Key
  // order itself is not wire-visible; the override is.
  //
  // That override is also the one place a caller's field is dropped on
  // purpose, so it is announced. ADR 0013 decision 6 accepts wrapper name
  // collisions rather than mitigating them, and this is not a mitigation:
  // the id has to win, because the client keys its status watch, its
  // `get_result` and its cancel on the id it invented, and a goal it cannot
  // name is a goal it cannot follow. What changes is that the loss is no
  // longer silent. The read side genuinely cannot see a collision, because
  // the bridge merged the two names before the frame arrived; the write
  // side is holding both halves at once and can.
  const sendGoalDefs = sendGoalInfo.requestDefs();
  const nestsGoal = sendGoalDefs !== null && requestNestsGoal(sendGoalDefs, actionName);
  if (!nestsGoal && Object.prototype.hasOwnProperty.call(goal, 'goal_id')) {
    port.logger.warn(
      `${port.label} The goal for "${action}" carries a field named "goal_id", which ` +
        `this client replaces with the id it generated to track the goal. That field will ` +
        `not reach the action server. The advertised send_goal request puts the goal's own ` +
        `fields at the root beside the envelope's goal_id, so the two names collide there.`,
    );
  }
  const dispatchRequest = nestsGoal
    ? { goal_id: { uuid: uuidArr }, goal }
    : { ...goal, goal_id: { uuid: uuidArr } };

  const dispatch = port.call(sendGoalService, dispatchRequest, {
    timeoutMs: null,
    workGoverned: false,
  });
  forgetDispatch = dispatch.forget;
  // The goal ended before this handle existed: dispose it here instead.
  if (settlement.ended) forgetPendingCalls();
  dispatch.promise
    .then((resp) => {
      if (resp.accepted === true) settlement.accept();
      if (resp.accepted === false) {
        // Unless earlier evidence already settled acceptance, the
        // settlement reports it `'rejected'` before the outcome rejects, so
        // the two surfaces carry the server's one answer.
        fail(
          new ActionGoalError(
            'rejected',
            action,
            'The action server rejected the goal (send_goal responded accepted: false).',
          ),
        );
      }
      // Accepted (or acceptance unobservable): the status watch owns the
      // lifecycle from here.
    })
    .catch((err: unknown) => {
      // The server answered, but the answer cannot be read (ADR 0020
      // decision 5). That is no information about acceptance, not a failure
      // of the goal: the status watch owns the lifecycle, as it does when
      // the answer never arrives. Logged, because if the server declined
      // the goal no status frame will ever name it, and the outcome waits
      // until the connection ends.
      if (err instanceof ServiceResponseDecodeError) {
        port.logger.warn(
          `${port.label} The send_goal answer for "${action}" could not be read ` +
            `(${err.reason}), so whether the server accepted the goal is unknown. ` +
            `Following the goal on ${action}/_action/status.`,
        );
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      // On whether the goal exists, the action server outranks the bridge
      // (ADR 0009 decision 2). This failure is the bridge reporting on its
      // own handling of our request; the status topic is the server
      // reporting on the goal it is running. The goal id was invented here
      // before the request went out, so a status frame naming it is proof
      // that the request arrived and the server registered it, and a
      // request the bridge failed to forward can never draw one.
      if (observed) {
        port.logger.warn(
          `${port.label} send_goal for "${action}" failed at the bridge (${message}), but the ` +
            `action server has already named this goal on ${action}/_action/status. Keeping the ` +
            `goal: the status watch owns its lifecycle from here.`,
        );
        return;
      }
      fail(
        new ActionGoalError(
          /not available/i.test(message) ? 'unavailable' : 'server-error',
          action,
          message,
        ),
      );
    });

  return {
    outcome,
    acceptance,
    // Cancellation is a `CancelGoal` service call carrying our self-invented
    // UUID, so it is exact for this goal. Confirmation arrives through the
    // status watch (terminal status 5), never through this call.
    cancel: () => {
      if (settlement.ended) return;
      port
        .cancel(`${action}/_action/cancel_goal`, {
          goal_info: { goal_id: { uuid: uuidArr }, stamp: { sec: 0, nanosec: 0 } },
        })
        .catch((err: unknown) => {
          port.log(
            `cancel_goal for "${action}" failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
    },
  };
}
