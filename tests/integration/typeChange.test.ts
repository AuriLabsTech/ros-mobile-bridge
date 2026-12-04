import { afterEach, describe, expect, inject, it } from 'vitest';
import { FoxgloveClient } from '../../src/FoxgloveClient';
import { RosbridgeClient } from '../../src/RosbridgeClient';
import type { IProtocolClient } from '../../src/types';
import { execInBridge, startInBridge, stopInBridge } from './helpers/fixture';
import { waitFor } from './helpers/wait';

/**
 * A topic's type changing mid-connection, and a stop published just before a
 * teardown, against the real bridges (ADR 0039).
 *
 * Before this fix, Foxglove WebSocket dropped every message of a second type
 * on a topic with no error (all 15 of 15, foxglove_bridge 3.6.3), and a
 * control-priority stop published just before `unadvertise()` reached the
 * wire after the teardown on both transports.
 *
 * Retried twice: on Kilted with Fast DDS (12-04, three runs) the echo
 * sometimes missed messages a plain publish sent, before any type switch or
 * teardown, in a different case each run. Without the fix these cases see 0
 * every time, so a retry cannot turn the bug green.
 */

const TWIST = 'geometry_msgs/msg/Twist';
const STAMPED = 'geometry_msgs/msg/TwistStamped';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const twist = (x: number) => ({ linear: { x, y: 0, z: 0 }, angular: { x: 0, y: 0, z: 0 } });
const stamped = (x: number) => ({
  header: { stamp: { sec: 0, nanosec: 0 }, frame_id: 'base' },
  twist: twist(x),
});

/** Messages in an echo log whose `linear.x` is `x`. */
function countX(log: string, x: number): number {
  const shown = Number.isInteger(x) ? `${x}.0` : String(x);
  return (log.match(new RegExp(`linear:\\n\\s+x: ${shown.replace('.', '\\.')}\\n`, 'g')) ?? [])
    .length;
}

const transports: Array<{ label: string; make: () => IProtocolClient; url: () => string }> = [
  { label: 'Foxglove', make: () => new FoxgloveClient(), url: () => inject('foxgloveUrl') },
  { label: 'rosbridge', make: () => new RosbridgeClient(), url: () => inject('rosbridgeUrl') },
];

describe.each(transports)(
  '$label: type change and stop before teardown (ADR 0039)',
  { retry: 2 },
  (t) => {
    const clients: IProtocolClient[] = [];
    const echoes: string[] = [];

    afterEach(async () => {
      for (const client of clients.splice(0)) await client.disconnect();
      for (const pattern of echoes.splice(0)) await stopInBridge(pattern);
    });

    async function echo(topic: string, type: string, log: string): Promise<void> {
      echoes.push(`[r]os2 topic echo ${topic} `);
      await startInBridge(`exec ros2 topic echo ${topic} ${type} > ${log} 2>&1`);
    }

    async function seen(log: string, x: number, want: number, what: string): Promise<number> {
      let n = 0;
      await waitFor(
        async () => {
          n = countX(await execInBridge(`cat ${log} || true`), x);
          return n >= want;
        },
        15_000,
        what,
        1_000, // each poll is a container exec on a shared Docker daemon
      ).catch(() => {});
      if (n < want) {
        const raw = await execInBridge(`head -c 1500 ${log} || true`);
        console.log(`[typeChange] ${what}: ${n} of ${want}; echo log head:\n${raw}`);
      }
      return n;
    }

    it('a publish in a new type reaches a robot listening to that type, with no reconnect', async () => {
      const topic = `/type_change/${t.label.toLowerCase()}_switch`;
      const log = `/tmp/type_change_${t.label}_stamped.log`;
      await echo(topic, STAMPED, log);
      await sleep(3_000); // the echo's subscription joins the graph
      const client = t.make();
      clients.push(client);
      await client.connect(t.url());

      for (let i = 0; i < 5; i++) {
        client.publish(topic, TWIST, twist(1));
        await sleep(100);
      }
      for (let i = 0; i < 10; i++) {
        client.publish(topic, STAMPED, stamped(2));
        await sleep(100);
      }
      // Ten sent; a first message can be lost while a new publisher matches.
      expect(await seen(log, 2, 8, 'the new type at the echo')).toBeGreaterThanOrEqual(8);
    }, 60_000);

    // Foxglove only: rosbridge has no first-publish hold, and there a publisher
    // torn down 20 ms after it was created is gone before the echo matched it
    // (measured 12-04: 0 of 1), which no frame order on the client changes.
    it.runIf(t.label === 'Foxglove')(
      'a stop and an unadvertise() inside the first-publish hold still reach the robot',
      async () => {
        const topic = `/type_change/${t.label.toLowerCase()}_held`;
        const log = `/tmp/type_change_${t.label}_held.log`;
        await echo(topic, TWIST, log);
        await sleep(3_000);
        const client = t.make();
        clients.push(client);
        await client.connect(t.url());

        client.publish(topic, TWIST, twist(1));
        await sleep(20);
        client.publish(topic, TWIST, twist(0), { priority: 'control' });
        client.unadvertise(topic);
        expect(await seen(log, 0, 1, 'the stop at the echo')).toBe(1);
      },
      60_000,
    );

    it('a control-priority stop published just before unadvertise() reaches the robot', async () => {
      const topic = `/type_change/${t.label.toLowerCase()}_stop`;
      const log = `/tmp/type_change_${t.label}_stop.log`;
      await echo(topic, TWIST, log);
      await sleep(3_000);
      const client = t.make();
      clients.push(client);
      await client.connect(t.url());

      for (let i = 0; i < 10; i++) {
        client.publish(topic, TWIST, twist(1));
        await sleep(100);
      }
      expect(await seen(log, 1, 5, 'the moves at the echo')).toBeGreaterThanOrEqual(5);
      client.publish(topic, TWIST, twist(0), { priority: 'control' });
      client.unadvertise(topic);
      expect(await seen(log, 0, 1, 'the stop at the echo')).toBe(1);
    }, 60_000);
  },
);
