// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

import type { DiscoveryUnavailableReason, ProtocolType } from './types';

/** The protocol a mismatch resolved to, or `'unknown'` when only the negative is known. */
export type DetectedProtocol = ProtocolType | 'unknown';

function protocolLabel(protocol: DetectedProtocol): string {
  switch (protocol) {
    case 'foxglove-ws':
      return 'Foxglove WebSocket';
    case 'rosbridge':
      return 'rosbridge';
    case 'zenoh':
      return 'Zenoh';
    default:
      return 'a different protocol';
  }
}

function defaultMessage(expected: ProtocolType, detected: DetectedProtocol): string {
  if (detected === 'unknown') {
    return (
      `The server did not complete the ${protocolLabel(expected)} handshake. ` +
      `It may speak a different protocol. Check the selected protocol and port.`
    );
  }
  return (
    `This looks like a ${protocolLabel(detected)} server, but the client is ` +
    `configured for ${protocolLabel(expected)}. Switch the protocol to ` +
    `${protocolLabel(detected)}.`
  );
}

/**
 * Internal: build the rejection reason for a cancelled connection attempt
 * (ADR 0003). Passes through `signal.reason` when the runtime provides one
 * (fetch-style, including a custom `abort(reason)` value); otherwise
 * constructs an `Error` whose `name` is `'AbortError'`. Never constructs a
 * `DOMException` — not all React Native runtimes can. The public contract is
 * the name, not the type: consumers branch on `err.name === 'AbortError'`.
 *
 * Not exported from the package entry point.
 */
export function connectAbortReason(
  signal?: AbortSignal,
  message = 'Connection attempt aborted',
): unknown {
  if (signal !== undefined && signal.reason !== undefined) {
    return signal.reason;
  }
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

/**
 * Internal: the longest delay `setTimeout` honours in browsers, Node and
 * React Native, 2^31 - 1 ms (about 24.8 days). A longer delay does not wait
 * longer: it fires after about 1 ms.
 */
export const LONGEST_TIMER_DELAY_MS = 2_147_483_647;

/**
 * Internal: the longest `timeoutMs` a request accepts, 1000 ms under
 * {@link LONGEST_TIMER_DELAY_MS}. Both rosbridge's local backstop and Zenoh's
 * router deadline add 1000 ms to the caller's value, and the sum must still
 * fit one timer. One limit for every transport, so a value that works on
 * one robot works on all of them.
 */
export const LONGEST_CALL_TIMEOUT_MS = LONGEST_TIMER_DELAY_MS - 1_000;

/**
 * Internal: validate a caller-supplied `CallServiceOptions.timeoutMs`. The
 * contract (pinned in the changelog) is a synchronous throw for zero or
 * below: on rosbridge a non-positive wire `timeout` means an unbounded
 * server-side wait whose worker survives the client's disconnect — a
 * remotely triggerable leak — so the value must never reach the wire.
 * Non-finite values (NaN, Infinity) are rejected for the same reason: they
 * do not survive JSON serialization as numbers. A value above
 * {@link LONGEST_CALL_TIMEOUT_MS} is rejected because no timer can hold it:
 * it would fire after about 1 ms instead of waiting longer.
 *
 * Not exported from the package entry point.
 */
export function validateCallServiceTimeoutMs(timeoutMs: number | undefined): void {
  if (timeoutMs === undefined) return;
  if (Number.isFinite(timeoutMs) && timeoutMs > 0 && timeoutMs <= LONGEST_CALL_TIMEOUT_MS) return;
  throw new Error(
    `options.timeoutMs must be a finite number of milliseconds ` +
      `greater than zero and no more than ${LONGEST_CALL_TIMEOUT_MS} (about 24.8 days); ` +
      `got ${timeoutMs}. On rosbridge a non-positive wire timeout means an unbounded ` +
      `server-side wait that survives disconnect, so it is never forwarded; a longer ` +
      `value does not fit a timer and would fire at once.`,
  );
}

/**
 * Why a dispatched action goal's `outcome` promise rejected — the cases where
 * there is no goal lifecycle to report:
 *
 * - `'rejected'`: the action server declined the goal. Rejection happens
 *   before execution starts; it is not a `GoalStatus` value and not a
 *   terminal outcome.
 * - `'unavailable'`: no action server exists for the action (or, on Foxglove
 *   WebSocket, the bridge does not expose the action's hidden services —
 *   launch it with `include_hidden:=true`).
 * - `'disconnected'`: the connection closed before the goal reached a
 *   terminal state. The outcome is permanently unobservable, but the robot
 *   may still be executing the goal — reassess robot state on reconnect
 *   rather than treating this as goal failure.
 * - `'server-error'`: the server, or the bridge relaying for it, reported an
 *   error the client cannot classify further; the verbatim text is in
 *   `ActionGoalError.detail`. The two speakers are not equal on the question
 *   of whether the goal exists: on Foxglove WebSocket a bridge-level failure
 *   reaches this reason only while the action server has said nothing about
 *   the goal, since once the status topic names it the server's account wins
 *   and the goal keeps running.
 *
 * This union may gain members in future releases as transports surface new
 * failure modes; branch with a default case.
 */
export type ActionGoalErrorReason = 'rejected' | 'unavailable' | 'disconnected' | 'server-error';

function actionGoalMessage(reason: ActionGoalErrorReason, action: string): string {
  switch (reason) {
    case 'rejected':
      return `The action server declined the goal on "${action}".`;
    case 'unavailable':
      return `No action server is available for "${action}".`;
    case 'disconnected':
      return (
        `The connection closed before the goal on "${action}" reached a ` +
        `terminal state. The robot may still be executing it.`
      );
    default:
      return `The server reported an error for the goal on "${action}".`;
  }
}

/**
 * Rejection carried by `ActionGoalHandle.outcome` when a dispatched goal has
 * no lifecycle to report. A goal that *ran* and ended — succeeded, canceled,
 * or aborted — never produces this error; those are resolutions carrying the
 * terminal status.
 *
 * `reason` is the machine-readable branch point (see
 * {@link ActionGoalErrorReason}; branch with a default case, the union can
 * grow). `detail` preserves the server's verbatim message when one exists, or
 * a library-written description when the failure produced no server text
 * (`'disconnected'`). `message` is a clear, ready-to-show default.
 *
 * @example
 * ```ts
 * try {
 *   const { status, result } = await handle.outcome;
 * } catch (err) {
 *   if (err instanceof ActionGoalError && err.reason === 'disconnected') {
 *     // The robot may still be executing; reassess on reconnect.
 *   }
 * }
 * ```
 */
export class ActionGoalError extends Error {
  /** Why there is no lifecycle to report. Branch with a default case. */
  readonly reason: ActionGoalErrorReason;

  /** The action the goal was dispatched to (e.g. `'/dock'`). */
  readonly action: string;

  /**
   * The server's verbatim message when one exists (e.g.
   * `"Action goal was rejected"`), or a library-written description when the
   * failure produced no server text.
   */
  readonly detail: string;

  constructor(reason: ActionGoalErrorReason, action: string, detail: string) {
    super(actionGoalMessage(reason, action));
    this.name = 'ActionGoalError';
    this.reason = reason;
    this.action = action;
    this.detail = detail;
    // Keep `instanceof` working when the class is transpiled to an older target.
    Object.setPrototypeOf(this, ActionGoalError.prototype);
  }
}

/**
 * Why a service response could not be read:
 *
 * - `'unsupported-encoding'`: the server answered in an encoding this client
 *   does not decode (for example `protobuf`, from a Foxglove SDK server).
 * - `'no-schema'`: neither the server nor the schemas bundled with this
 *   library describe the response type.
 * - `'schema-mismatch'`: the server described the response type as having no
 *   fields, but the response carries data, so the description was wrong.
 * - `'malformed'`: the payload could not be parsed in its declared encoding,
 *   or against the schema found for it, or parsed to something that is not a
 *   response record (a JSON `null`, number, string or array).
 *   A zero-length payload lands here when a schema was found for it: even a
 *   response with no fields serializes to a few bytes, so an empty one was
 *   lost or broken on the way. With no schema at all it is `'no-schema'`, as
 *   any payload would be; `bytes` is then empty.
 *   A CDR payload whose encapsulation header (its first 4 bytes) names a
 *   representation this library does not read lands here too, with the
 *   header bytes in the message. The robot's middleware sends that header on
 *   every answer, so retrying the call will not help.
 *
 * This union may gain members in future releases; branch with a default case.
 */
export type ServiceResponseDecodeErrorReason =
  | 'unsupported-encoding'
  | 'no-schema'
  | 'schema-mismatch'
  | 'malformed';

/**
 * Rejection carried by `callService()` when the server answered but this
 * client cannot read the answer. The call reached the server and a response
 * came back; it is not a transport failure or a timeout, and it says nothing
 * about whether the service succeeded.
 *
 * `bytes` is the response payload exactly as received, copied into its own
 * buffer, so a consumer that holds the type's definition can still decode it.
 * `encoding` is the encoding the server declared for it. `reason` is the
 * machine-readable branch point
 * (see {@link ServiceResponseDecodeErrorReason}; branch with a default case,
 * the union can grow). `message` is a clear, ready-to-show default.
 *
 * `name` is `'ServiceResponseDecodeError'`, so code can match on it where
 * `instanceof` fails because two copies of this package were bundled.
 *
 * @example
 * ```ts
 * try {
 *   const resp = await client.callService('/dock', {});
 * } catch (err) {
 *   if (err instanceof ServiceResponseDecodeError) {
 *     // The robot answered in a form this app cannot read: err.bytes holds it.
 *   }
 * }
 * ```
 */
export class ServiceResponseDecodeError extends Error {
  /** Why the response could not be read. Branch with a default case. */
  readonly reason: ServiceResponseDecodeErrorReason;

  /** The service that was called (e.g. `'/dock'`). */
  readonly service: string;

  /** The encoding the server declared for the response (e.g. `'cdr'`). */
  readonly encoding: string;

  /** The response payload, unchanged. */
  readonly bytes: Uint8Array;

  constructor(
    reason: ServiceResponseDecodeErrorReason,
    service: string,
    encoding: string,
    bytes: Uint8Array,
    detail?: string,
  ) {
    super(
      `The server answered the call to "${service}", but its response could not be read ` +
        `(${reason}, encoding "${encoding}", ${bytes.byteLength} bytes)` +
        (detail ? `: ${detail}` : '.'),
    );
    this.name = 'ServiceResponseDecodeError';
    this.reason = reason;
    this.service = service;
    this.encoding = encoding;
    // A copy: the payload arrives as a view into the whole frame, and a
    // consumer handing `bytes.buffer` to a decoder must get the payload alone.
    this.bytes = bytes.slice();
    // Keep `instanceof` working when the class is transpiled to an older target.
    Object.setPrototypeOf(this, ServiceResponseDecodeError.prototype);
  }
}

/**
 * Why a parameter call could not reach a node's parameter services.
 *
 * - `'no-parameter-services'`: the robot's service list has no
 *   `<node>/<service>`. The node does not exist, or it advertises no
 *   parameter services, or a bridge whitelist hides them.
 * - `'discovery-unavailable'`: `getParameterNodes` only. The robot's service
 *   list could not be read: rosbridge with rosapi not running or not
 *   answering within `timeoutMs`, or a Foxglove bridge that does not offer
 *   services. `cause` holds the failed read's error, so a slow robot can be
 *   told from one without rosapi. The other parameter methods reject with
 *   the failed call's own error instead.
 *
 * This union may gain members in future releases; branch with a default case.
 */
export type ParameterServiceErrorReason = 'no-parameter-services' | 'discovery-unavailable';

/**
 * Rejection carried by the parameter methods (`getParameterNodes`,
 * `getParameters` and the rest) when the client can tell why a node's
 * parameter services cannot be reached: the robot's service list does not
 * have them, or (`getParameterNodes` only) the list cannot be read at all.
 * A node that answers with nothing for a name is reported per name, not with
 * this error. Timeouts, unreadable replies, and failures the list cannot
 * explain keep the errors `callService()` uses.
 *
 * `node` and `service` name what was asked for (both empty for
 * `getParameterNodes`, which asks no node). `cause` holds the underlying
 * error when there was one. `name` is `'ParameterServiceError'`, so code can
 * match on it where `instanceof` fails because two copies of this package
 * were bundled.
 *
 * @example
 * ```ts
 * try {
 *   const readings = await client.getParameters('/controller', ['gain']);
 * } catch (err) {
 *   if (err instanceof ParameterServiceError && err.reason === 'no-parameter-services') {
 *     // No such node on this robot, or its parameters are hidden.
 *   }
 * }
 * ```
 */
export class ParameterServiceError extends Error {
  /** Why the call could not be made. Branch with a default case. */
  readonly reason: ParameterServiceErrorReason;

  /** The node asked for (e.g. `'/controller'`); empty for `getParameterNodes`. */
  readonly node: string;

  /** The service the call needed (e.g. `'/controller/get_parameters'`); empty for `getParameterNodes`. */
  readonly service: string;

  /** The error that led here, when there was one. */
  readonly cause: unknown;

  constructor(reason: ParameterServiceErrorReason, node: string, service: string, cause?: unknown) {
    super(
      reason === 'no-parameter-services'
        ? `The robot does not offer "${service}": node "${node}" is unknown, or its parameter services are hidden.`
        : "The robot's service list cannot be read, so its parameter services cannot be found.",
    );
    this.name = 'ParameterServiceError';
    this.reason = reason;
    this.node = node;
    this.service = service;
    this.cause = cause;
    // Keep `instanceof` working when the class is transpiled to an older target.
    Object.setPrototypeOf(this, ParameterServiceError.prototype);
  }
}

/**
 * Rejection carried by `getActionNames()` when the client cannot read the
 * robot's list of actions, so that an empty array is never a failed read.
 *
 * `reason` is a {@link DiscoveryUnavailableReason}, each with its own remedy;
 * branch with a default case. `message` names the remedy. `cause` holds the
 * underlying error when there was one. `name` is
 * `'DiscoveryUnavailableError'`, so code can match on it where `instanceof`
 * fails because two copies of this package were bundled.
 *
 * @example
 * ```ts
 * try {
 *   showPicker(await client.getActionNames());
 * } catch (err) {
 *   if (err instanceof DiscoveryUnavailableError && err.reason === 'not-offered') {
 *     // For example a Foxglove bridge at its default settings, which hides actions.
 *   }
 * }
 * ```
 */
export class DiscoveryUnavailableError extends Error {
  /** Why the list cannot be read. Branch with a default case. */
  readonly reason: DiscoveryUnavailableReason;

  /** The error that led here, when there was one. */
  readonly cause: unknown;

  constructor(reason: DiscoveryUnavailableReason, message: string, cause?: unknown) {
    super(message);
    this.name = 'DiscoveryUnavailableError';
    this.reason = reason;
    this.cause = cause;
    // Keep `instanceof` working when the class is transpiled to an older target.
    Object.setPrototypeOf(this, DiscoveryUnavailableError.prototype);
  }
}

/**
 * Raised when a client is pointed at a server that speaks a different protocol
 * than the client is configured for (for example, the rosbridge client aimed at
 * a Foxglove WebSocket server, or vice versa).
 *
 * How it reaches the consumer depends on when the mismatch is detected:
 *
 * - **At connect time** (the Foxglove client never receives the `serverInfo`
 *   handshake): the `connect()` promise rejects with this error.
 * - **After connect resolves** (the rosbridge client opens with no handshake to
 *   validate, then receives a Foxglove-only frame, or the binary close frame a
 *   Zenoh router sends in answer to its first message): the status transitions
 *   to `'error'` and this error is exposed via `IProtocolClient.getLastError()`.
 *   The rosbridge client reads the robot's services as soon as it connects, so
 *   a Zenoh router is found out within one round trip.
 *
 * A server that refuses the WebSocket itself is not reported this way. The
 * Foxglove servers refuse a socket that does not ask for their subprotocol (the
 * Zenoh client's), and a Zenoh router refuses one that does (the Foxglove
 * client's). A browser reports such a refusal the same way as an unreachable
 * server, and the client does not tell the two apart on any runtime, so
 * `connect()` rejects with a plain `Error`.
 *
 * Either way it is also retrievable through `getLastError()`, so a consumer can
 * branch on `instanceof ProtocolMismatchError` in one place. The two carrier
 * fields let a consumer build its own copy; `message` is a clear, ready-to-show
 * default.
 *
 * @example
 * ```ts
 * client.onStatusChange((status) => {
 *   if (status !== 'error') return;
 *   const err = client.getLastError();
 *   if (err instanceof ProtocolMismatchError) {
 *     showModal(`Wrong protocol: detected ${err.detectedProtocol}, expected ${err.expectedProtocol}.`);
 *   }
 * });
 * ```
 */
export class ProtocolMismatchError extends Error {
  /** The protocol the client is configured for (its own transport). */
  readonly expectedProtocol: ProtocolType;

  /**
   * The protocol the server appears to speak, or `'unknown'` when the client
   * can only tell the server is *not* speaking `expectedProtocol` (e.g. the
   * Foxglove handshake timed out with no positive signal of the real protocol).
   */
  readonly detectedProtocol: DetectedProtocol;

  constructor(
    expectedProtocol: ProtocolType,
    detectedProtocol: DetectedProtocol,
    message?: string,
  ) {
    super(message ?? defaultMessage(expectedProtocol, detectedProtocol));
    this.name = 'ProtocolMismatchError';
    this.expectedProtocol = expectedProtocol;
    this.detectedProtocol = detectedProtocol;
    // Keep `instanceof` working when the class is transpiled to an older target.
    Object.setPrototypeOf(this, ProtocolMismatchError.prototype);
  }
}

/**
 * Thrown synchronously by `publish()` when the message holds `ROBOT_NOW` and
 * the library does not know the robot's time right now (ADR 0037). Nothing is
 * sent. The library never falls back to zero or to this device's clock: that
 * choice is yours. Check `IProtocolClient.getRobotTimeStatus()` before
 * publishing and stamp the message yourself when it reports `'unknown'`.
 *
 * On Foxglove robot time is unknown until messages have arrived over at
 * least 1 s after connecting (or, under simulated time, until the first
 * `time` tick), and again after a disconnect, after this device slept, after
 * 10 s with no message from the server, and after a message whose timestamp
 * is far behind, until the next on-time one; `getRobotTimeStatus()` lists
 * each case. On Zenoh the same rules apply to the messages of the topics you
 * subscribe to, and it is unknown too until the robot's graph is read. While
 * the robot runs on simulated time, only `/clock` messages count there, so
 * subscribe to `/clock`. On
 * rosbridge it is never unknown: the bridge stamps the field itself.
 */
export class RobotTimeUnknownError extends Error {
  constructor(message?: string) {
    super(
      message ??
        'Robot time is not known yet, so ROBOT_NOW cannot be resolved. Subscribe to a topic ' +
          'the robot publishes, or check getRobotTimeStatus() and stamp the message yourself.',
    );
    this.name = 'RobotTimeUnknownError';
    // Keep `instanceof` working when the class is transpiled to an older target.
    Object.setPrototypeOf(this, RobotTimeUnknownError.prototype);
  }
}

/**
 * Internal: validate a caller-supplied background-timer interval
 * (`ProtocolClientOptions.discoveryRefreshMs`, `latencyProbeMs`).
 *
 * The contract, following the `callService` `timeoutMs` precedent above: a
 * dangerous value is refused loudly at construction rather than clamped
 * silently. `undefined` takes the default and `0` disables the timer, both
 * of which are ordinary. Anything above `0` but below one second is refused,
 * because every one of these timers issues a service call to the robot and a
 * sub-second interval turns a background refresh into a load generator on a
 * device the consumer does not own. Non-finite and negative values are
 * refused for the same reason they are on `timeoutMs`: they cannot express
 * an interval.
 *
 * Not exported from the package entry point.
 */
export function validateBackgroundIntervalMs(
  optionName: string,
  intervalMs: number | undefined,
): void {
  if (intervalMs === undefined) return;
  if (intervalMs === 0) return;
  if (Number.isFinite(intervalMs) && intervalMs >= 1000 && intervalMs <= LONGEST_TIMER_DELAY_MS) {
    return;
  }
  throw new Error(
    `ProtocolClientOptions.${optionName} must be 0 (disabled) or a finite ` +
      `number of milliseconds of at least 1000 and no more than ` +
      `${LONGEST_TIMER_DELAY_MS} (about 24.8 days); got ${intervalMs}. These ` +
      `timers issue service calls to the robot, so a sub-second interval is ` +
      `refused rather than clamped, and so is a longer one, which a timer ` +
      `runs about every millisecond.`,
  );
}
