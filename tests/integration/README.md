# Integration tests

Protocol-conformance tests that run the library against real, pinned bridge
servers instead of the `MockWebSocket` harness: `rosbridge_server` and
`foxglove_bridge` from one ROS 2 distro (any in `docker/bridge-versions.lock`),
and a Foxglove SDK server, inside one Docker Compose container.

The unit suite proves the library implements the protocol we understood.
This suite proves that understanding against the servers themselves. The
motivating case: a stock `rosbridge_server` serializes with ujson, which
escapes `/` as `\/` on the wire. No mock surfaced that; a pinned container
would have caught it before any consumer did.

## Running

```bash
npm run test:integration
```

Requirements: a running Docker daemon with Compose v2. The first run builds
the bridge image (a few minutes); later runs reuse the cached layers. The
default `npm test` never touches Docker, and this suite is excluded from it.

Two environment variables pick what the suite runs against:

- `RMB_ROS_DISTRO`: any distro listed in `docker/bridge-versions.lock`,
  `jazzy` by default.
- `RMB_RMW`: the middleware under the ROS graph, `rmw_fastrtps_cpp`
  (default), `rmw_cyclonedds_cpp` or `rmw_zenoh_cpp`. With Zenoh the
  container starts the Zenoh router before any node.

```bash
RMB_ROS_DISTRO=humble RMB_RMW=rmw_cyclonedds_cpp npm run test:integration
```

To run some tests only, pass a file and a `-t` filter. Labels made by
`describe.each` print with quotes (`parameters over 'Zenoh'`), so filter
on the bare word (`-t Zenoh`) and check the skipped count in the summary:
a filter that matches no label skips every test instead of failing.

CI runs every distro on the default middleware and on Zenoh, and Cyclone
DDS on Jazzy, on every push, every pull request and once a week: 11 jobs in
parallel. Zenoh runs on every distro because a distro's `rmw_zenohd` counts
as supported only once the suite passes against it.
`tests/integrationMatrix.ciDistros.test.ts`, in the default `npm test`,
fails when a distro in the lock is missing from either list.
`npm run test:integration:matrix` runs the same combinations locally, one
after another, and prints one result line for each. Each takes about two
minutes once its image is built, so the whole matrix takes about 22 minutes:
start it in the background. Stopping it (Ctrl-C, or SIGTERM to the script or
its process group) stops the combination in progress and takes its fixture
down; with `RMB_INTEGRATION_KEEP=1` that fixture stays up. To run less of it,
name one middleware, pass arguments for Vitest, or both:

```bash
RMB_MATRIX_RMW=rmw_zenoh_cpp npm run test:integration:matrix -- tests/integration/parameters.test.ts
```

To compare a commit and its parent in CI, re-run one, wait for it, then the
other: two re-runs on `main` at once cancel each other (the workflow's
concurrency group).

Host ports are ephemeral and each distro and middleware pair gets its own
compose project, so the suite can run next to anything else, including a
second copy of itself. Set `RMB_INTEGRATION_KEEP=1` to leave the container
running after a run for debugging; tear it down with
`docker compose -p rmb-integration-<distro>-<rmw> -f tests/integration/docker/compose.yaml down -v`,
where `<rmw>` is the middleware name with dashes (`rmw-fastrtps-cpp`).

The images start the robot from their entrypoint. To read a file from one
without starting it, override the entrypoint:
`docker run --rm --network none --entrypoint bash rmb-integration-bridge:jazzy -c 'cat /opt/ros/jazzy/share/...'`.

### Zenoh session recordings

`tests/fixtures/zenoh/*.json` hold every batch a session received from the
fixture's router in a real run, and `tests/zenoh/replay.test.ts` in the
default `npm test` feeds them back to a fresh session. They are written by
`zenohSession.test.ts`, never by hand. To re-record, after a change the
replays reject on purpose or a router upgrade worth pinning:

```bash
RMB_RMW=rmw_zenoh_cpp RMB_ZENOH_RECORD=1 npm run test:integration -- tests/integration/zenohSession.test.ts
```

Recording runs on Jazzy only. A matrix run with the variable set still
rewrites every file, from its Jazzy and Zenoh row, so set it on a single run
like the one above. The repo is public: before committing a new recording, check that
its strings hold no hostname, user name or local path.

## What is covered

- Discovery and delivery through real ujson-escaped frames, in both dispatch
  modes (the 0.1.6 regression surface, RMB-46).
- Type-less subscribe against a live topic (rosbridge resolves the type).
- Subscribe before the topic or channel exists, then start the publisher:
  pending-to-active activation and delivery on both transports (RMB-49,
  RMB-51), observed through `getSubscriptionState`.
- Hinted subscribe (`SubscribeOptions.schemaName`) on a not-yet-published
  topic.
- Discovery on a rosbridge launched in a ROS namespace, whose rosapi answers
  at `/robot1/rosapi/...` from Jazzy on.
- Aborting a connection attempt against a real server (`ConnectOptions.signal`).
- Protobuf decoding against a real Foxglove SDK server: the SDK's own
  `CompressedImage` and `FrameTransform` channels, decoded from the
  `FileDescriptorSet` the server advertises.
- A channel encoded `ros1` on the same server: delivered as raw bytes, with
  no schema template or definition.

## Fixture layout

- `docker/`: the pinned image. `build.sh <distro>` builds
  `rmb-integration-bridge:<distro>` from the Dockerfile and the lock file;
  the suite calls it, and anything else that wants the same image (a test
  rig starting `FROM` it) can too. One
  container runs both bridges plus a steady `/chatter` publisher on a fixed,
  non-default `ROS_DOMAIN_ID`, and `sdk_server.py`, a Foxglove SDK server on
  port 8766 publishing fixed values on `/sdk/image` and `/sdk/tf` (protobuf) and
  `/sdk/ros1` (raw `ros1` bytes). A second
  `foxglove_bridge` on port 8767 runs with `include_hidden:=true`, which
  action goals over Foxglove need; the one on 8765 keeps the launch defaults.
  A third on port 8768 leaves `clientPublish` and `services` out of its
  `capabilities`, the setup of a robot that lets an app watch but not
  command; the suite's `'not-offered'` services test relies on it.
- `rosapiName.test.ts` starts and stops a second `rosbridge_server` itself,
  in the namespace `robot1` on port 9091 (`namespaced_bridge_launch.py`). It
  runs on ROS domain 18: on the fixture's own domain the client would find
  the first bridge's rosapi at `/rosapi/` and never look for the prefixed one.
- `firstAndLastMessage.test.ts` runs its rosbridge cases against a second
  `rosbridge_server` on port 9091 with `unregister_timeout` at 600 s. Up to
  2.0.8 (Humble) and 3.3.1 (Kilted), rosbridge can lose its ROS side for good
  when it removes a publisher (rosbridge_suite #1343). That file leaves 140
  of them, and on the shared bridge it failed the files that ran after it. On
  Humble or Kilted, when every rosbridge test times out from some point on,
  look for `InvalidHandle` in the container log.
- A test that starts nodes on a domain of its own calls `stopOtherDomains()`
  when it is done. `setup.ts` checks after every file and fails the one that
  left a process there: under Zenoh all domains share the router, and one
  leftover node breaks every later test of the Zenoh client.
- Under `RMB_RMW=rmw_zenoh_cpp` the container first starts the distro's own
  `rmw_zenohd`, the router every node discovers through, so the bridges,
  `/chatter` and the fixture's services all run on a Zenoh graph. The router
  also listens for native Zenoh over WebSocket on port 7448, the one setting
  a robot owner adds for the library's Zenoh client:
  `ZENOH_CONFIG_OVERRIDE='listen/endpoints=["tcp/[::]:7447","ws/0.0.0.0:7448"]'`.
  It is set on the router's command only: nodes read the same variable for
  their own sessions and would all try to listen on 7448. Under the DDS
  middlewares nothing listens on 7448, and `zenoh.test.ts` reports as
  skipped.
- The domain id is 17, not the default 0, so under Zenoh every data key
  starts with `17/` and every liveliness token with `@ros2_lv/17/`. A key
  copied from a capture on a default robot (domain 0) has to change that
  segment. Do not move the fixture to domain 0: a
  non-zero domain is what shows a client builds its keys from the right one.
- `ros2 topic echo <topic> <type>`, started while a publisher of another type
  is already on the topic, printed nothing in the fixture, through either
  bridge (Jazzy on Fast DDS, one run each; cause not known). An empty echo in
  that setup does not show that the client sent nothing.
- `helpers/fixture.ts`: compose control, in-container publishers, the ujson
  presence assert.
- `helpers/readiness.ts`: protocol-level readiness. TCP-accept is not
  readiness; ready means rosapi answers and live frames flow. Implemented on
  raw WebSocket so fixture health is never certified by the library under
  test. Under Zenoh, ready also means the router's WebSocket listener
  answers an InitSyn with an InitAck in protocol version 9, the version the
  library speaks. The router's log is no signal: Humble's router never
  prints its `ws/` address.
- `helpers/linkRelay.ts`: a TCP relay between a client and a bridge, so a
  test can drop one client's link while the bridge keeps running. `drop()` is
  a prompt TCP close (the client reads 1006); `freeze()` keeps the socket open
  and withholds the bridge's bytes for good, so a frozen link is only fit to
  be dropped. Neither loses packets the way a weak radio does. `cutNext()`
  fails the next connections on purpose: at accept, before the WebSocket
  opens, or right after the bridge's upgrade response, so the socket opens
  and closes before the bridge's first frame.
- `globalSetup.ts`: boots the fixture once per run and injects the resolved
  URLs into the tests (`zenohUrl` only under Zenoh). It prints what the run
  tested: the Ubuntu release, the bridge packages and, under Zenoh, the
  rmw_zenoh packages and the Zenoh version compiled into `libzenohc.so`.

## rosbridge launch arguments on Humble

The fixture starts `rosbridge_server` with `call_services_in_new_thread:=true`
and `send_action_goals_in_new_thread:=true` on every distro. Both default to
`true` from Jazzy on and to `false` on Humble (`rosbridge_server` 2.0.8).

With them off, rosbridge works through a connection's operations one at a
time: a running action goal holds every later operation on that connection,
its cancel included, until the goal ends. Measured on the Humble image
(2026-10-14): a cancel sent 1.5 s into a 10 s goal was answered at 10.6 s,
after the goal had succeeded, and a `/rosapi/get_time` call sent with it
waited just as long. The same exchange on Jazzy answered in 70 ms and the
goal ended canceled. No client can work around this on the same connection,
so a Humble robot that needs to cancel goals has to launch rosbridge with
both arguments set to `true`. The suite tests that configuration.

## Version pinning policy

`docker/bridge-versions.lock` is the matrix: for each distro, the base image
pinned by digest and the release of each bridge and middleware package. apt
cannot install an old release (packages.ros.org keeps only the current build
of each package), so the image installs what the index carries and
`check-bridge-versions.sh` then fails the build if any release differs from
the lock. It compares the release only, upstream version plus Debian
revision (`3.6.0-1`), and ignores the buildfarm's build stamp after it
(`3.6.0-1noble.20260929.221626`), which changes whenever the farm rebuilds
the same release.

So when upstream ships a new bridge release, that distro's build goes red
until the lock is updated. The weekly CI run is there to catch it on its own
day. A release often reaches each distro's index on a different day, so on a
red version check run `bash docker/check-lock-index.sh` first: it compares
every pinned row with today's index, without Docker, and the lock is fixed
for all distros in one change. It reads the amd64 index, the one CI installs
from; a local image on Apple Silicon installs arm64, which can move on
another day. Updating the lock is a reviewable change that says what moved, and a
new bridge release is a reason to re-check the known per-version
differences.

Rolling is the exception. Its package rows say `latest`: the check passes
with whatever apt installed and prints that release in the build log.
Rolling is the development distro and its bridges ship new releases every
few days, so a pin there only made each release a red build fixed by a
one-line edit. Its place in the matrix is the early warning, and a red
Rolling run now means the newest bridge broke something. Its base image
stays pinned by digest, and the build upgrades the whole ROS stack on it, so
the newest bridges run on the core they were built against. If Rolling
moves to a newer Ubuntu release, the pinned base stops receiving updates:
bump the base digest then.

Locally, `build.sh` passes each distro's lock rows into its build, so a lock
bump rebuilds that distro's apt install layer on the next run, and editing
one distro's rows does not re-run the other distros' apt install (the layers
after the lock file's copy, the SDK install among them, do rebuild for every
distro). No `--no-cache` rebuild is needed. A distro with `latest` rows re-installs its packages on the first build of
each day (UTC), so a local Rolling image is at most a day behind the index.

The Foxglove SDK is pinned by exact version (`foxglove-sdk==0.27.0`),
installed into a venv because Ubuntu's system Python is externally managed
from 24.04 on. Bumping it is a deliberate, reviewable PR too, never a
floating tag.
If `import ujson` ever stops working inside the container, the suite fails
loudly rather than silently shrinking its coverage.
