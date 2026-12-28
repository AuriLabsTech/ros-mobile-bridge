# ros-mobile-bridge

Protocol adapters for connecting JavaScript and TypeScript runtimes to ROS 2 robots. One `IProtocolClient` interface, two transports today (Foxglove WebSocket v1 and rosbridge v2), Zenoh on the [public roadmap](./ROADMAP.md). Runs in React Native, browsers, Node.js, and Electron from the same build.

- Apache 2.0 licensed.
- Zero React Native imports, zero Expo, zero Node-only globals. The package code uses only `WebSocket`, `TextEncoder`/`TextDecoder`, standard typed arrays, and standard timers.
- Foxglove WebSocket v1 with CDR binary decoding (ros2idl, ros2msg), protobuf decoding from the descriptor the server advertises (the Foxglove SDK's `foxglove.*` types and any other), and JSON.
- rosbridge v2 implemented directly over `WebSocket`, no `roslib` dependency.
- Adaptive throttle driven by JS-thread lag, per-subscription circuit breaker, control-priority publish outbox. Each one is observable through the public API, never hidden.
- 100% typed public surface. `IProtocolClient` is the contract; everything else is implementation detail.

## Install

```bash
npm install ros-mobile-bridge
```

Or with yarn / pnpm:

```bash
yarn add ros-mobile-bridge
pnpm add ros-mobile-bridge
```

Node.js consumers need a WebSocket polyfill (Node 22+ ships one natively, earlier versions need `ws` or similar). React Native and browsers have `WebSocket` globally.

## Quick start

```typescript
import { ProtocolManager } from 'ros-mobile-bridge';

const manager = new ProtocolManager();

const client = await manager.connect({
  protocol: 'foxglove-ws',
  host: 'robot.local',
});

const unsubscribe = client.subscribe('/odom', (msg) => {
  console.log(msg.topic, msg.data);
});

client.publish('/cmd_vel', 'geometry_msgs/msg/Twist', {
  linear: { x: 0.5, y: 0, z: 0 },
  angular: { x: 0, y: 0, z: 0 },
});

await manager.disconnect();
```

`port` defaults to the protocol's standard (`8765` for `foxglove-ws`, `9090` for `rosbridge`); `secure` defaults to `false`. Override either when you need to:

```typescript
const client = await manager.connect({
  protocol: 'rosbridge',
  host: 'robot.example.com',
  port: 443,
  secure: true,
});
```

## Concepts

### `IProtocolClient`

The single interface every transport implements. Methods are grouped into seven concerns: lifecycle (`connect`, `disconnect`, `isConnected`), topic discovery (`getAvailableTopics`, `onTopicsChange`, and `getDiscoveryState` with `onDiscoveryStateChange`, which tell "the robot has no topics or services" from "the client cannot read them right now"), subscribe and publish (`subscribe`, `publish`, `ensureAdvertised`, `unadvertise`), reliability surfaces (the circuit breaker family, `getSubscriptionStats` and `getLinkBacklogMs`), services (`callService`, `getAvailableServices`, `onServicesChange`), actions (`getActionNames`, `getActionType`, `sendActionGoal`), and schemas (`getSchemaTemplate`, `getSchemaDefinition`).

A consumer can write against `IProtocolClient` once and pick the transport at runtime.

### Control-priority publishes

`PublishOptions.priority: 'control'` routes a publish through a small outbox that drains at the top of every incoming WebSocket message handler. Designed for safety-critical topic publishes (`/cmd_vel`, E-Stop) that must not be starved by incoming-message parse work when the JS thread is loaded with camera frames. Defaults to `'data'`. An action goal's `cancel()` needs no priority: it never goes through the outbox.

```typescript
client.publish('/cmd_vel', 'geometry_msgs/msg/Twist', zeroTwist, { priority: 'control' });
```

### Safety: stopping the robot on disconnect

The library sends no stop of its own. Which topics move your robot, and when a stop is due, are your application's decision. What the library does is get your last message out: `disconnect()` sends everything you published before it, waits until the bridge has worked through it, and then closes the socket. To stop on the way out, publish a zero to each velocity topic you drove, then disconnect, in that order: after `disconnect()` is called, the client sends no new command.

```typescript
client.publish('/cmd_vel', 'geometry_msgs/msg/Twist', zeroTwist, { priority: 'control' });
await client.disconnect();
```

Use `priority: 'control'` for the zero: under load it goes out ahead of incoming-message work.

Your stop can only leave the device while the connection is open, so publish it yourself wherever your app tears down on purpose: before `disconnect()`, when the app goes to the background, on an E-Stop. Nothing can stop the robot on an *unexpected* loss of connectivity (network drop, app kill, crash): the transport is already gone, so no command can leave the device. Halting on network loss must be enforced robot-side, by a `cmd_vel` timeout or watchdog on the robot that stops when commands stop arriving. The library delivers the stop you publish before an intentional teardown; it is not a substitute for that watchdog.

### Reconnection

A connection that previously succeeded auto-reconnects with exponential backoff: by default up to 5 attempts, waiting 1, 2, 4, 8, then 16 seconds. A failed attempt reports `'error'` and the next one follows. When the last one fails, the client gives up and reports `'disconnected'` with `reconnectAttempt` at `0`; `getLastError()` says why. A failed *initial* `connect()` rejects and does not retry in the background; first-connect retry is the consumer's call. After an automatic reconnect, prior subscriptions are not re-established: watch `onStatusChange` and resubscribe.

`'disconnected'` or `'error'` with `reconnectAttempt` at `0` means the client is idle until you call `connect()`. Set the limits with the `reconnect` option:

```ts
// Wait out a robot that takes minutes to reboot, retrying at most once a minute.
new RosbridgeClient({ reconnect: { maxAttempts: Infinity, maxDelayMs: 60_000 } });

// Manage reconnects yourself: a drop reports 'disconnected' and nothing follows.
new FoxgloveClient({ reconnect: { maxAttempts: 0 } });
```

### Adaptive throttle and circuit breaker

Both reliability features are observable. Read the current throttle bucket per subscription:

```typescript
const stats = client.getSubscriptionStats('/camera/compressed');
if (stats && stats.adaptiveMinIntervalMs > 0) {
  console.log(`/camera is currently capped at ${stats.bucketLabel}`);
}
```

Watch breaker state changes:

```typescript
const unwatch = client.onBreakerStateChange('/camera/compressed', (state) => {
  if (state === 'tripped_auto') {
    showFallbackUi();
  }
});
```

Manual breaker controls (`breakerRetry`, `breakerDisable`) let consumers expose user-driven recovery in their UI.

### High-throughput subscriptions: `dispatchMode`

`SubscribeOptions.dispatchMode` controls how messages reach your callback when they arrive faster than you can use them. The default, `'immediate'`, parses and delivers every message that survives the throttle, synchronously on the message-handler tick. For a high-bandwidth topic where only the freshest message matters (a raw camera stream feeding a viewport), `'latest-only'` delivers just the newest message and drops the rest *before* they are parsed, so you decode only the frame you actually render:

```typescript
import { materializeBytes } from 'ros-mobile-bridge';

client.subscribe(
  '/camera/raw',
  (msg) => {
    if (msg.data instanceof Uint8Array) {
      // msg.data is a zero-copy view; copy it before retaining past the callback.
      render(materializeBytes(msg.data));
    }
  },
  { dispatchMode: 'latest-only' },
);
```

Delivery is deferred off the message-handler tick, and the conflation happens upstream of the decode, which a wrapper around `subscribe` cannot do because it only ever sees already-parsed messages. `'latest-only'` composes below the throttle: `maxFrequency` and the adaptive cap still decide which messages are eligible, then the newest of those is delivered. For lossless-but-deferred delivery, keep your own bounded queue in the callback (the `dispatchMode` TSDoc shows the pattern); the bound and drop policy are yours to set because they depend on the device.

### Host-app injection

Construct clients with `ProtocolClientOptions` to receive latency callbacks, route logs, and tell the throttle which mode the user picked:

```typescript
manager.setClientOptions({
  onLatency: (rttMs) => metrics.recordLatency(rttMs),
  logger: console,
  getThrottleMode: () => settings.throttleMode, // 'performance' | 'auto' | 'efficient'
});
```

These are optional. The library has sensible no-op defaults.

### Diagnostics

The event-loop lag monitor is the signal the adaptive throttle reads. Consumers can read it too, for diagnostics:

```typescript
import { getMaxLagMs, getLagStats, getLagHistoryCsv } from 'ros-mobile-bridge';

console.log(`current max JS-thread lag: ${getMaxLagMs()} ms`);
console.log(getLagStats()); // p50, p90, p99, count over ~2 min
console.log(getLagHistoryCsv()); // full history dump for bug reports
```

## Why implement the protocols directly?

`ros-mobile-bridge` speaks the Foxglove WebSocket v1 and rosbridge v2 protocols directly over the runtime's global `WebSocket`. It does not wrap `roslib` or the `@foxglove/ws-protocol` SDK.

The reason is the reliability layer. The adaptive throttle drops messages before they are parsed, the control-priority outbox flushes safety-critical publishes at the top of every incoming message handler, and the per-subscription circuit breaker responds to JS-thread saturation as it happens. All three need direct ownership of the WebSocket message loop. A client library that parses and dispatches messages for you sits in exactly the spot these features need to own. (`roslib` also pulls in Node-only dependencies that break under React Native.)

This is a narrow kind of "from scratch." The genuinely hard parts, CDR deserialization and ROS 2 schema parsing, still come from Foxglove's MIT libraries (`@foxglove/rosmsg2-serialization`, `@foxglove/ros2idl-parser`, `@foxglove/rosmsg`), and protobuf decoding from Buf's `@bufbuild/protobuf` (Apache-2.0 and BSD-3-Clause), which decodes without generating code at runtime. That one is bundled into the build rather than installed, so it adds no package to your project and no bundler requirement; its notices are in [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md). The hand-written code is only the transport, framing, and dispatch layer the reliability features depend on, which also keeps the runtime dependency surface to three permissively licensed parsing packages.

Implementing the protocols directly means each transport supports a deliberate subset. Today that is publish/subscribe, service calls, actions, ROS parameter access, and graph introspection (topic endpoints and schema definitions) on both. What comes next is on the [roadmap](./ROADMAP.md).

## Supported runtimes

| Runtime | Status | Notes |
|---|---|---|
| React Native (Hermes) | Tested in production | Uses RN's `WebSocket` |
| Browsers (evergreen) | Tested | Uses native `WebSocket` |
| Node.js 22+ | Supported | Native `WebSocket` |
| Node.js 18–21 | Supported with polyfill | Set `globalThis.WebSocket` to a `ws`-compatible implementation |
| Electron (renderer) | Supported | Browser `WebSocket` |

## Bridge setup

The library talks to a bridge running on the robot. Start the bridge with these settings to get every feature:

```bash
# Foxglove WebSocket
ros2 launch foxglove_bridge foxglove_bridge_launch.xml port:=8765 include_hidden:=true

# rosbridge
ros2 launch rosbridge_server rosbridge_websocket_launch.xml port:=9090 \
  send_action_goals_in_new_thread:=true call_services_in_new_thread:=true
```

What each setting changes:

| Bridge | Setting | Without it |
|---|---|---|
| `foxglove_bridge` | `include_hidden:=true` (default `false`) | Topics, publishing and service calls work. Actions do not: an action's goal, cancel, status and result go over hidden `_action/*` names, which a default bridge does not advertise. `sendActionGoal` fails at once with reason `'unavailable'`, `getActionNames` rejects with reason `'not-offered'`, `getActionType` resolves `null`, `getSchemaTemplate` returns `null` for an `<Action>_Goal` type, and `getSchemaDefinition` resolves `null` for it. |
| `rosbridge_server` | `send_action_goals_in_new_thread:=true` and `call_services_in_new_thread:=true` | On ROS 2 Humble, where both default to `false`, a running action goal holds every later request on the same connection until it ends, including that goal's own cancel. From Jazzy on, both already default to `true`. |
| `rosbridge_server` | the launch file, not the bare `rosbridge_websocket` node | The launch file also starts `rosapi`, the node the library asks for the robot's topic and service lists. Started without it, the bridge cannot answer those requests. |

Leave the other settings at their defaults. In particular, keep `foxglove_bridge`'s default `capabilities`.

The library's integration tests run rosbridge with the command above, and `foxglove_bridge` twice: once with `include_hidden` set to `true` and once with default settings, to check how the library behaves without it. They run on every ROS 2 distribution in [`tests/integration/docker/bridge-versions.lock`](./tests/integration/docker/bridge-versions.lock).

## API stability

The 0.1 line is where the API's shape gets settled, so a 0.1.x patch release may contain a breaking change. Each one opens its `CHANGELOG.md` entry with "Breaking" and carries a migration note: read the changelog before upgrading within 0.1.x, and pin an exact version if you cannot. From 0.2.0 on, a breaking change bumps the minor version; after 1.0, only majors break.

## Documentation

- Type-level docs: every public symbol carries TSDoc, surfaced through your editor.
- Generated reference: `https://aurilabstech.github.io/ros-mobile-bridge/` (published from `main` on release).
- Examples: `examples/` in this repository.
- Roadmap: [`ROADMAP.md`](./ROADMAP.md) — current milestone, what `v0.2.0` and `v0.3.0` will deliver, and what is permanently out of scope.

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md). The short version: discuss non-trivial changes in an issue first, keep the API small, write tests, follow Conventional Commits.

## Security

See [SECURITY.md](./SECURITY.md) for the coordinated-disclosure process. Email `security@aurilabs.tech` for private reports.

## License

Apache 2.0. See [LICENSE](./LICENSE).

## Acknowledgements

This library was extracted from the protocol layer of [Tinca](https://aurilabs.tech/tinca), an iOS and Android ROS 2 teleoperation app, after the layer had stabilized against real hardware. Tinca remains the primary integration test and a reference implementation for a sophisticated mobile consumer of this library, but the library is independent and intended for any JavaScript or TypeScript consumer of ROS 2.

Created and maintained by Benjamín Arratia (Auri Labs).
