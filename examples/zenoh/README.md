# Zenoh example

Connects to a robot running `rmw_zenoh`, with no bridge program on the robot: the client speaks Zenoh to the robot's own `rmw_zenohd` router over its WebSocket listener. Consumed by the CI `example-smoke` job, which runs it without a robot to check that the published package exports the Zenoh client.

## Requirements

- Node.js 22 or newer (native `WebSocket`).
- On the robot, the router started with a WebSocket listener, as the top-level [README](../../README.md#zenoh-router-setup) describes:

  ```bash
  ZENOH_CONFIG_OVERRIDE='listen/endpoints=["tcp/[::]:7447","ws/0.0.0.0:7448"]' \
    ros2 run rmw_zenoh_cpp rmw_zenohd
  ```

## Run

From this directory:

```bash
npm install
node src/index.mjs
```

Without `ZENOH_HOST` the script checks the API surface and exits. To connect to a robot:

```bash
ZENOH_HOST=robot.local node src/index.mjs
```

The script lists the robot's topics with their types, counts the messages on one topic for 5 seconds, and disconnects. Optional variables:

| Variable | Default | Meaning |
|---|---|---|
| `ZENOH_PORT` | `7448` | The router's WebSocket port. |
| `ZENOH_DOMAIN` | not set | The ROS domain. Not set, the client uses the domain the robot's nodes are on; set it when several domains share the router. |
| `TOPIC` | `/rosout` | The topic whose messages are counted. |

## What it shows

`connect()` resolves once the router answers, before the client has read the robot's graph. So the script waits for the first topic list through `onTopicsChange` instead of reading `getAvailableTopics()` straight after `connect()`, which may still be empty.
