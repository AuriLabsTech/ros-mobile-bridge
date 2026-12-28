import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { FoxgloveClient } from '../../src/FoxgloveClient';
import { RosbridgeClient } from '../../src/RosbridgeClient';
import { ZenohClient } from '../../src/ZenohClient';
import type { IProtocolClient } from '../../src/types';
import {
  RMW,
  execInBridge,
  mappedPort,
  portOpen,
  startInBridge,
  stopInBridge,
  stopPattern,
} from './helpers/fixture';
import { waitFor } from './helpers/wait';

/**
 * The first message on a new topic, and the last one before a teardown,
 * reach the robot's subscribers (ADR 0042), against the real bridges.
 *
 * Both losses are a matter of chance, so each case repeats on topics of its
 * own and names the ones that lost their message. Before the fix, on Jazzy
 * with Fast DDS:
 *
 * - a first message followed by `disconnect()` missed a best-effort
 *   subscriber about every second time on rosbridge (32 of 60);
 * - on Foxglove WebSocket a stop right before `disconnect()` was lost 14
 *   times in 200, and right before `unadvertise()` 8 times. So few that 60
 *   runs can pass without the fix: these two cases guard against a client
 *   that closes much too early, not against a small loss.
 *
 * The subscribers are up before any client connects, one reliable and one
 * best-effort on each topic, and both must get the message.
 *
 * The rosbridge cases run against a bridge of their own. Rosbridge removes a
 * publisher 10 s after its last client leaves, and up to 2.0.8 (Humble) and
 * 3.3.1 (Kilted) that removal can kill the thread that runs its ROS side
 * (rosbridge_suite #1343): the bridge still accepts connections, and nothing
 * arrives from the robot until it restarts. These cases leave 140 publishers
 * behind, and on the shared bridge that failed most of the files after this
 * one. `unregister_timeout` keeps every publisher until the bridge is stopped.
 */

const INT = 'std_msgs/msg/Int32';
const DRIVE = 0;
const STOP = 1;
const LISTENER = '/tmp/first_last_listener.py';
const LISTENER_SOURCE = `
import sys
import rclpy
from rclpy.qos import QoSProfile, ReliabilityPolicy
from std_msgs.msg import Int32

prefix, count = sys.argv[1], int(sys.argv[2])
rclpy.init()
node = rclpy.create_node("first_last_listener")
for i in range(count):
    for tag, rel in (("reliable", ReliabilityPolicy.RELIABLE), ("best_effort", ReliabilityPolicy.BEST_EFFORT)):
        topic = f"{prefix}{i}"
        node.create_subscription(
            Int32, topic,
            lambda m, topic=topic, tag=tag: print(topic, tag, m.data, flush=True),
            QoSProfile(depth=50, reliability=rel))
print("READY", flush=True)
rclpy.spin(node)
`;

const OWN_ROSBRIDGE = 'rosbridge_first_last';
const OWN_ROSBRIDGE_LOG = '/tmp/rosbridge_first_last.log';
let ownRosbridgeUrl = '';

async function startOwnRosbridge(): Promise<void> {
  await startInBridge(
    `exec ros2 run rosbridge_server rosbridge_websocket --ros-args -r __node:=${OWN_ROSBRIDGE} ` +
      `-p port:=9091 -p unregister_timeout:=600.0 > ${OWN_ROSBRIDGE_LOG} 2>&1`,
  );
  await portOpen(9091, OWN_ROSBRIDGE_LOG);
  ownRosbridgeUrl = `ws://127.0.0.1:${await mappedPort(9091)}`;
}

/** SIGTERM first, so the node leaves the ROS graph; then SIGKILL, for a process its timers hold. */
async function stopOwnRosbridge(): Promise<void> {
  await stopInBridge(OWN_ROSBRIDGE);
  await execInBridge(`sleep 3; pkill -KILL -f -- "${stopPattern(OWN_ROSBRIDGE)}" || true`);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Transport {
  label: string;
  make: () => IProtocolClient;
  url: () => string;
  /** Awaited between `connect()` and the first publish. */
  ready?: (client: IProtocolClient) => Promise<unknown>;
}

const transports: Transport[] = [
  { label: 'Foxglove', make: () => new FoxgloveClient(), url: () => inject('foxgloveUrl') },
  { label: 'rosbridge', make: () => new RosbridgeClient(), url: () => ownRosbridgeUrl },
  // Native Zenoh has a router only under rmw_zenoh_cpp.
  ...(RMW === 'rmw_zenoh_cpp'
    ? [
        {
          label: 'Zenoh',
          make: () => new ZenohClient(),
          url: () => inject('zenohUrl')!,
          // A Zenoh key needs the robot's domain and naming, read from its
          // graph after `connect()`. A publish made before that is held, and
          // `disconnect()` drops it with a warning: without this wait all of
          // the first messages below are lost.
          ready: (client: IProtocolClient) =>
            waitFor(
              () => client.getDiscoveryState().topics.state === 'available',
              10_000,
              "the robot's graph",
              20,
            ),
        },
      ]
    : []),
];

describe.each(transports)('$label: the first and the last message arrive (ADR 0042)', (t) => {
  const clients = new Set<IProtocolClient>();

  if (t.label === 'rosbridge') {
    beforeAll(startOwnRosbridge, 60_000);
    afterAll(stopOwnRosbridge);
  }

  beforeEach(async () => {
    const encoded = Buffer.from(LISTENER_SOURCE).toString('base64');
    await execInBridge(`echo ${encoded} | base64 -d > ${LISTENER}`);
  });

  afterEach(async () => {
    for (const client of clients) await client.disconnect();
    clients.clear();
    await stopInBridge(`python3 ${LISTENER}`);
  });

  /**
   * Start the subscribers, make `runs` runs a little apart, and return each
   * "<topic> <subscriber>" that never got the stop.
   */
  async function lost(
    name: string,
    runs: number,
    run: (client: IProtocolClient, topic: string) => Promise<void>,
  ): Promise<string[]> {
    const prefix = `/first_last/${t.label.toLowerCase()}_${name}_`;
    const log = `/tmp/first_last_${t.label}_${name}.log`;
    await execInBridge(`rm -f ${log}`);
    await startInBridge(`exec python3 ${LISTENER} ${prefix} ${runs} > ${log} 2>&1`);
    const read = () => execInBridge(`cat ${log} || true`);
    await waitFor(async () => (await read()).includes('READY'), 30_000, 'the subscribers', 1_000);
    // The bridges learn of the subscribers through ROS discovery.
    await sleep(3_000);

    const all: Promise<void>[] = [];
    for (let i = 0; i < runs; i++) {
      const client = t.make();
      clients.add(client);
      all.push(
        (async () => {
          await client.connect(t.url());
          await t.ready?.(client);
          await run(client, `${prefix}${i}`);
        })(),
      );
      await sleep(100);
    }
    await Promise.all(all);

    let missing: string[] = [];
    await waitFor(
      async () => {
        const got = new Set((await read()).split('\n'));
        missing = Array.from({ length: runs }, (_, i) => `${prefix}${i}`)
          .flatMap((topic) => [`${topic} reliable`, `${topic} best_effort`])
          .filter((who) => !got.has(`${who} ${STOP}`));
        return missing.length === 0;
      },
      5_000,
      'every stop',
      1_000, // each poll is a container exec on a shared Docker daemon
    ).catch(() => {});
    return missing;
  }

  const stop = (client: IProtocolClient, topic: string) =>
    client.publish(topic, INT, { data: STOP }, { priority: 'control' });

  /** A topic in use: the subscribers have found its publisher. */
  async function drive(client: IProtocolClient, topic: string): Promise<void> {
    for (let k = 0; k < 10; k++) {
      client.publish(topic, INT, { data: DRIVE });
      await sleep(50);
    }
  }

  it('a first message right before disconnect() reaches every subscriber', async () => {
    const missing = await lost('first', 20, async (client, topic) => {
      stop(client, topic);
      await client.disconnect();
    });
    expect(missing).toEqual([]);
  }, 90_000);

  it('a stop right before disconnect() reaches every subscriber', async () => {
    const missing = await lost('close', 60, async (client, topic) => {
      await drive(client, topic);
      stop(client, topic);
      await client.disconnect();
    });
    expect(missing).toEqual([]);
  }, 90_000);

  it('a stop right before unadvertise() reaches every subscriber', async () => {
    const missing = await lost('unadvertise', 60, async (client, topic) => {
      await drive(client, topic);
      stop(client, topic);
      client.unadvertise(topic);
      await sleep(2_000);
      await client.disconnect();
    });
    expect(missing).toEqual([]);
  }, 90_000);
});
