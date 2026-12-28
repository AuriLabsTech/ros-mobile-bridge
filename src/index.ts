// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

// Public entry point for ros-mobile-bridge.
//
// Every name exported below is part of the public API and follows semver.
// Anything in src/ that isn't re-exported from here is internal and can
// change between any two patch versions without notice. See the "API
// stability" section of the README for the long-form policy.

// Core types
export type {
  ActionGoalAcceptance,
  ActionGoalHandle,
  ActionGoalOutcome,
  BucketDef,
  CallServiceOptions,
  ConstantDefinition,
  DefinitionValue,
  FieldDefinition,
  IProtocolClient,
  ListParametersOptions,
  ParameterAtomicResult,
  ParameterChange,
  ParameterDescription,
  ParameterRange,
  ParameterReading,
  ParameterSetResult,
  ParameterType,
  ParameterValue,
  RosMessage,
  SchemaDefinition,
  TopicInfo,
  TypeDefinition,
  TopicEndpoints,
  TopicSource,
  ServiceInfo,
  ConnectionStatus,
  ProtocolType,
  ConnectionOptions,
  ConnectOptions,
  SendActionGoalOptions,
  SubscribeOptions,
  PublishOptions,
  PublishPermission,
  RobotTimeStatus,
  DiscoveryState,
  ListDiscoveryState,
  DiscoveryUnavailableReason,
  CircuitBreakerState,
  SubscriptionState,
  SubscriptionStats,
  ProtocolClientOptions,
  ReconnectOptions,
  ProtocolLogger,
  ThrottleMode,
} from './types';

// Implementations.
// ZenohClient is intentionally not exported in v0.1.x. ProtocolManager.connect
// throws a "planned for v0.2.0" error for protocol 'zenoh', so the only path
// to the stub is reading the source, which documents the v0.2.0 contract.
export { FoxgloveClient } from './FoxgloveClient';
export { RosbridgeClient } from './RosbridgeClient';

// Typed errors. `ProtocolMismatchError` is surfaced on both transports when a
// client is pointed at a server speaking the other protocol; consumers branch
// on `instanceof` and read `detectedProtocol` / `expectedProtocol`.
// `ActionGoalError` is the rejection carried by `ActionGoalHandle.outcome`
// when a dispatched goal has no lifecycle to report; branch on `reason` with
// a default case, the union can grow. `ServiceResponseDecodeError` is the
// rejection carried by `callService()` when the server answered but the
// client cannot read the answer; it carries the bytes.
// `ParameterServiceError` is the rejection carried by the parameter methods
// when the robot cannot answer at all (no such node, or no service list).
// `DiscoveryUnavailableError` is the rejection carried by `getActionNames()`
// when the robot's actions cannot be listed; its `reason` names the remedy.
export {
  ActionGoalError,
  DiscoveryUnavailableError,
  ParameterServiceError,
  ProtocolMismatchError,
  RobotTimeUnknownError,
  ServiceResponseDecodeError,
} from './errors';

// Robot time for stamped publishes (ADR 0037): put `ROBOT_NOW` in a time
// field; `publish()` throws `RobotTimeUnknownError` when it cannot be resolved.
export { ROBOT_NOW } from './robotTime';
export type {
  ActionGoalErrorReason,
  DetectedProtocol,
  ParameterServiceErrorReason,
  ServiceResponseDecodeErrorReason,
} from './errors';

// Factory.
export { ProtocolManager } from './ProtocolManager';

// Schema utilities — usable independently of any client when consumers want
// to build templates from a schema they obtained another way.
export { schemaToTemplate } from './schemaToTemplate';
export { jsonSchemaToTemplate } from './jsonSchemaToTemplate';

// Schema-name matching — tolerant of the ROS 1 / ROS 2 `msg/` (and `srv/`,
// `action/`) asymmetry, so consumers routing by schema don't reimplement the
// strip-and-compare every time. `normalizeSchema` is deliberately not
// exported: a 2-part name cannot be safely expanded to canonical 3-part form.
export { matchesSchema } from './schemaName';

// Byte-ownership helper — materialize an owned, offset-0 copy of a zero-copy
// `RosMessage.data` view before retaining it past the callback or handing it
// to a native binding that ignores `byteOffset`.
export { materializeBytes } from './materializeBytes';

// Default-port constant — useful for connection-configuration UIs that want
// a sensible value when the user changes protocol.
export { DEFAULT_PORTS } from './constants';

// Default throttle curves — exported so consumers building custom
// `presetOverrides` can compose on top of the library's tuning rather than
// retyping the bucket arrays. Pair with the `BucketDef` and `ThrottleMode`
// types above.
export { DEFAULT_PRESETS } from './SubscriptionBandwidth';

// Diagnostics — readers only. `getMaxLagMs` (1 s max, the throttle's tighten
// input) and `getSustainedLagMs` (4 s p75, its relax input) are the two lag
// signals the adaptive throttle reads; both are exposed so a consumer can
// record why the cap moved, not just the resulting cap. The rest render
// "currently throttled at X Hz" badges and export lag data into bug reports.
// The corresponding writer (`setModeGetter`) stays internal; protocol clients
// invoke it from their constructors using the value they received from
// `ProtocolClientOptions.getThrottleMode`.
export {
  getMaxLagMs,
  getSustainedLagMs,
  getLagStats,
  getLagHistoryCsv,
  clearLagHistory,
} from './EventLoopMonitor';

// Diagnostics helper: resolve a raw lag value to the bucket label the
// adaptive throttle would apply at that lag for a given mode. Useful for
// debug overlays that want to show "JS lag is N ms → bucket X" without
// reaching into a specific subscription's tracker.
export { bucketLabelForLag } from './SubscriptionBandwidth';
