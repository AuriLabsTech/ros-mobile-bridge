import { afterEach, describe, expect, inject, it } from 'vitest';
import { FoxgloveClient } from '../../src/FoxgloveClient';
import { RosbridgeClient } from '../../src/RosbridgeClient';
import { ZenohClient } from '../../src/ZenohClient';
import type { IProtocolClient } from '../../src/types';
import {
  RMW,
  execInBridge,
  publishUntilEchoed,
  startInBridge,
  stopInBridge,
} from './helpers/fixture';
import { waitFor } from './helpers/wait';

/**
 * Publishes on one topic reach the robot in call order whatever their
 * priority (`PublishOptions.priority`), against the real bridges.
 *
 * Before the fix, a `'data'` publish made in the same tick as a pending
 * `'control'` publish on its topic was written first, so the robot received
 * the newer value and then the older one, on every transport.
 */

const TWIST = 'geometry_msgs/msg/Twist';
const twist = (x: number) => ({ linear: { x, y: 0, z: 0 }, angular: { x: 0, y: 0, z: 0 } });

/** Every `linear.x` in an echo log, in the order the robot received them. */
function xs(log: string): string[] {
  return Array.from(log.matchAll(/linear:\n\s+x: (\S+)\n/g), (m) => m[1] as string);
}

const transports: Array<{ label: string; make: () => IProtocolClient; url: () => string }> = [
  { label: 'Foxglove', make: () => new FoxgloveClient(), url: () => inject('foxgloveUrl') },
  { label: 'rosbridge', make: () => new RosbridgeClient(), url: () => inject('rosbridgeUrl') },
  // Native Zenoh has a router only under rmw_zenoh_cpp.
  ...(RMW === 'rmw_zenoh_cpp'
    ? [{ label: 'Zenoh', make: () => new ZenohClient(), url: () => inject('zenohUrl')! }]
    : []),
];

describe.each(transports)('$label: one topic keeps call order across priorities', (t) => {
  const clients: IProtocolClient[] = [];
  const echoes: string[] = [];

  afterEach(async () => {
    for (const client of clients.splice(0)) await client.disconnect();
    for (const pattern of echoes.splice(0)) await stopInBridge(pattern);
  });

  it('a data publish made after a pending control publish reaches the robot after it', async () => {
    const topic = `/publish_order/${t.label.toLowerCase()}`;
    const log = `/tmp/publish_order_${t.label}.log`;
    echoes.push(`ros2 topic echo ${topic} `);
    // A log left by an earlier run on a kept container would satisfy
    // publishUntilEchoed before this echo has started.
    await execInBridge(`rm -f ${log}`);
    await startInBridge(`exec ros2 topic echo ${topic} ${TWIST} > ${log} 2>&1`);
    const client = t.make();
    clients.push(client);
    await client.connect(t.url());

    await publishUntilEchoed(
      log,
      () => client.publish(topic, TWIST, twist(1)),
      (out) => xs(out).length > 0,
      'a first move',
    );
    // The streamed value at control, then the final value at data, one tick.
    client.publish(topic, TWIST, twist(2), { priority: 'control' });
    client.publish(topic, TWIST, twist(3));

    let got: string[] = [];
    await waitFor(
      async () => {
        got = xs(await execInBridge(`cat ${log} || true`));
        return got.includes('2.0') && got.includes('3.0');
      },
      15_000,
      'both values at the echo',
      1_000, // each poll is a container exec on a shared Docker daemon
    ).catch(() => {});
    expect(got.filter((x) => x !== '1.0')).toEqual(['2.0', '3.0']);
  }, 60_000);
});
