// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * A topic is advertised under the type of its latest publish (ADR 0039).
 *
 * Before this fix both clients keyed their own advertisements by topic only, so
 * a publish in a second type went out under the first advertisement. On
 * Foxglove WebSocket the bridge dropped every such message with no error
 * (measured on foxglove_bridge 3.6.3). A type change now tears the old
 * advertisement down and advertises the new type.
 *
 * Second rule, same ADR: a control-priority publish waits in the outbox for
 * the next tick, while a teardown for a new type writes its frame at once (as
 * the app's own unadvertise() does on rosbridge; on Foxglove that one is
 * written a second later, ADR 0042). Before this fix a
 * stop published at `priority: 'control'` just before `unadvertise()` reached
 * the wire after the teardown, on a released channel. The topic's pending
 * control publish now goes out before any teardown of that topic.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { FoxgloveClient } from '../src/FoxgloveClient';
import { RosbridgeClient } from '../src/RosbridgeClient';
import {
  CLOSE_QUIET_MS,
  FIRST_MESSAGE_WAIT_MS,
  installMockWebSocket,
  withFakeTimers,
  type MockWebSocket,
  type MockWebSocketHandle,
} from './_helpers/mock-websocket';

const TWIST = 'geometry_msgs/msg/Twist';
const STAMPED = 'geometry_msgs/msg/TwistStamped';
const HOLD_MS = FIRST_MESSAGE_WAIT_MS;
/** Foxglove: the app's own unadvertise() is written this long after the call (ADR 0042). */
const UNADVERTISE_MS = 1_000;
/** Foxglove: a new type's advertise waits this long after the old type's teardown (ADR 0039, 2026-12-08 amendment). */
const RETYPE_GAP_MS = 100;
/** Foxglove: the old type stays this long after its last message on a server that cannot be asked (ADR 0042). */
const DELIVERY_MS = CLOSE_QUIET_MS;

const twist = (x: number) => ({ linear: { x, y: 0, z: 0 }, angular: { x: 0, y: 0, z: 0 } });
const stamped = (x: number) => ({ header: { frame_id: 'base' }, twist: twist(x) });

describe('advertising by type (ADR 0039)', () => {
  let ws: MockWebSocketHandle;
  beforeEach(() => {
    ws = installMockWebSocket();
  });
  afterEach(() => ws.restore());

  describe('RosbridgeClient', () => {
    async function connected(): Promise<{ client: RosbridgeClient; socket: MockWebSocket }> {
      const client = new RosbridgeClient();
      const p = client.connect('ws://localhost:9090');
      const socket = ws.last();
      socket.simulateOpen();
      await p;
      return { client, socket };
    }

    /** The frames sent for `topic`, as `op` or `op:type` or `op:x`. */
    function frames(socket: MockWebSocket, topic = '/cmd_vel'): string[] {
      return socket.sentJson
        .filter((m) => m.topic === topic)
        .map((m) => {
          if (m.op === 'advertise') return `advertise:${m.type as string}`;
          if (m.op === 'publish') {
            const msg = m.msg as { linear?: { x: number }; twist?: { linear: { x: number } } };
            return `publish:${msg.linear?.x ?? msg.twist?.linear.x}`;
          }
          return m.op as string;
        });
    }

    it('re-advertises under the new type before publishing it', async () => {
      await withFakeTimers(async () => {
        const { client, socket } = await connected();
        client.publish('/cmd_vel', TWIST, twist(1));
        await vi.advanceTimersByTimeAsync(HOLD_MS);
        client.publish('/cmd_vel', STAMPED, stamped(2));
        await vi.advanceTimersByTimeAsync(HOLD_MS);
        expect(frames(socket)).toEqual([
          `advertise:${TWIST}`,
          'publish:1',
          'unadvertise',
          `advertise:${STAMPED}`,
          'publish:2',
        ]);
      });
    });

    it('sends no new advertise for the same type, with or without its interface kind', async () => {
      await withFakeTimers(async () => {
        const { client, socket } = await connected();
        client.publish('/cmd_vel', TWIST, twist(1));
        await vi.advanceTimersByTimeAsync(HOLD_MS);
        client.publish('/cmd_vel', 'geometry_msgs/Twist', twist(2));
        client.ensureAdvertised('/cmd_vel', TWIST);
        expect(frames(socket)).toEqual([`advertise:${TWIST}`, 'publish:1', 'publish:2']);
      });
    });

    it('ensureAdvertised with a new type re-advertises too', async () => {
      await withFakeTimers(async () => {
        const { client, socket } = await connected();
        client.ensureAdvertised('/cmd_vel', TWIST);
        client.ensureAdvertised('/cmd_vel', STAMPED);
        expect(frames(socket)).toEqual([
          `advertise:${TWIST}`,
          'unadvertise',
          `advertise:${STAMPED}`,
        ]);
      });
    });

    it('a control-priority stop published before unadvertise() goes out first', async () => {
      await withFakeTimers(async () => {
        const { client, socket } = await connected();
        client.publish('/cmd_vel', TWIST, twist(0.5));
        await vi.advanceTimersByTimeAsync(HOLD_MS);
        client.publish('/cmd_vel', TWIST, twist(0), { priority: 'control' });
        client.unadvertise('/cmd_vel');
        await vi.advanceTimersByTimeAsync(50);
        expect(frames(socket)).toEqual([
          `advertise:${TWIST}`,
          'publish:0.5',
          'publish:0',
          'unadvertise',
        ]);
      });
    });

    it('a control-priority stop in the old type goes out before the switch, not conflated into it', async () => {
      await withFakeTimers(async () => {
        const { client, socket } = await connected();
        client.publish('/cmd_vel', TWIST, twist(0.5));
        await vi.advanceTimersByTimeAsync(HOLD_MS);
        client.publish('/cmd_vel', TWIST, twist(0), { priority: 'control' });
        client.publish('/cmd_vel', STAMPED, stamped(0.3), { priority: 'control' });
        await vi.advanceTimersByTimeAsync(HOLD_MS + 50);
        expect(frames(socket)).toEqual([
          `advertise:${TWIST}`,
          'publish:0.5',
          'publish:0',
          'unadvertise',
          `advertise:${STAMPED}`,
          'publish:0.3',
        ]);
      });
    });

    it('a pending control publish that cannot be sent does not stop the teardown', async () => {
      await withFakeTimers(async () => {
        const { client, socket } = await connected();
        client.publish('/cmd_vel', TWIST, twist(0.5));
        await vi.advanceTimersByTimeAsync(HOLD_MS);
        // JSON cannot encode a BigInt: the send throws when the entry leaves.
        client.publish('/cmd_vel', TWIST, { bad: 1n }, { priority: 'control' });
        expect(() => client.publish('/cmd_vel', STAMPED, stamped(2))).not.toThrow();
        await vi.advanceTimersByTimeAsync(HOLD_MS);
        expect(frames(socket)).toEqual([
          `advertise:${TWIST}`,
          'publish:0.5',
          'unadvertise',
          `advertise:${STAMPED}`,
          'publish:2',
        ]);
      });
    });

    // rosbridge 2.7.1 keeps its publisher 10 s after an unadvertise and refuses
    // another type meanwhile; a type-less publish frame is then registered on
    // the old publisher for good, and the new type never arrives. With the
    // type on the frame the server refuses it until its hold expires, then
    // makes a publisher of the new type (2026-12-08 amendment).
    it('every publish frame carries the type it was published as, control priority too', async () => {
      await withFakeTimers(async () => {
        const { client, socket } = await connected();
        client.publish('/cmd_vel', TWIST, twist(1));
        await vi.advanceTimersByTimeAsync(HOLD_MS);
        client.publish('/cmd_vel', STAMPED, stamped(2));
        client.publish('/cmd_vel', STAMPED, stamped(0), { priority: 'control' });
        await vi.advanceTimersByTimeAsync(HOLD_MS + 50);
        const types = socket.sentJson
          .filter((m) => m.op === 'publish' && m.topic === '/cmd_vel')
          .map((m) => m.type);
        expect(types).toEqual([TWIST, STAMPED, STAMPED]);
      });
    });

    it("another topic's pending control publish keeps its tick", async () => {
      await withFakeTimers(async () => {
        const { client, socket } = await connected();
        client.ensureAdvertised('/other', TWIST);
        client.ensureAdvertised('/cmd_vel', TWIST);
        await vi.advanceTimersByTimeAsync(HOLD_MS);
        client.publish('/other', TWIST, twist(9), { priority: 'control' });
        client.publish('/cmd_vel', TWIST, twist(0), { priority: 'control' });
        client.unadvertise('/cmd_vel');
        expect(frames(socket, '/other')).toEqual([`advertise:${TWIST}`]);
        await vi.advanceTimersByTimeAsync(50);
        expect(frames(socket, '/other')).toEqual([`advertise:${TWIST}`, 'publish:9']);
      });
    });
  });

  describe('FoxgloveClient', () => {
    async function connected(
      options?: ConstructorParameters<typeof FoxgloveClient>[0],
    ): Promise<{ client: FoxgloveClient; socket: MockWebSocket }> {
      const client = new FoxgloveClient(options);
      const p = client.connect('ws://localhost:8765');
      const socket = ws.last();
      socket.simulateOpen('foxglove.websocket.v1');
      socket.simulateMessage(
        JSON.stringify({ op: 'serverInfo', name: 'm', capabilities: ['clientPublish'] }),
      );
      socket.simulateMessage(JSON.stringify({ op: 'advertise', channels: [] }));
      await p;
      return { client, socket };
    }

    /**
     * Every frame after `from`, in order: `advertise:<id>:<type>`,
     * `unadvertise:<id>`, or `data:<id>:<linear x>`.
     */
    function frames(socket: MockWebSocket, from = 0): string[] {
      return socket.sentMessages.slice(from).flatMap((m) => {
        if (typeof m === 'string') {
          const j = JSON.parse(m) as {
            op: string;
            channels?: Array<{ id: number; schemaName: string }>;
            channelIds?: number[];
          };
          if (j.op === 'advertise')
            return (j.channels ?? []).map((c) => `advertise:${c.id}:${c.schemaName}`);
          if (j.op === 'unadvertise') return (j.channelIds ?? []).map((id) => `unadvertise:${id}`);
          return [];
        }
        const view = new DataView(m);
        if (view.getUint8(0) !== 0x01) return [];
        const id = view.getUint32(1, true);
        const msg = JSON.parse(new TextDecoder().decode(new Uint8Array(m, 5))) as {
          linear?: { x: number };
          twist?: { linear: { x: number } };
        };
        return [`data:${id}:${msg.linear?.x ?? msg.twist?.linear.x}`];
      });
    }

    it('re-advertises a new channel under the new type, and the new type goes out on it', async () => {
      await withFakeTimers(async () => {
        const { client, socket } = await connected();
        const from = socket.sentMessages.length;
        client.publish('/cmd_vel', TWIST, twist(1));
        await vi.advanceTimersByTimeAsync(HOLD_MS + 10);
        client.publish('/cmd_vel', STAMPED, stamped(2));
        await vi.advanceTimersByTimeAsync(DELIVERY_MS + RETYPE_GAP_MS + HOLD_MS + 10);
        const seen = frames(socket, from);
        const oldId = Number(seen[0]?.split(':')[1]);
        const newId = Number(seen[3]?.split(':')[1]);
        expect(newId).not.toBe(oldId);
        expect(seen).toEqual([
          `advertise:${oldId}:${TWIST}`,
          `data:${oldId}:1`,
          `unadvertise:${oldId}`,
          `advertise:${newId}:${STAMPED}`,
          `data:${newId}:2`,
        ]);
      });
    });

    it('sends no new advertise for the same type, with or without its interface kind', async () => {
      await withFakeTimers(async () => {
        const { client, socket } = await connected();
        const from = socket.sentMessages.length;
        client.publish('/cmd_vel', TWIST, twist(1));
        await vi.advanceTimersByTimeAsync(HOLD_MS + 10);
        client.publish('/cmd_vel', 'geometry_msgs/Twist', twist(2));
        client.ensureAdvertised('/cmd_vel', TWIST);
        const seen = frames(socket, from);
        expect(seen.filter((f) => f.startsWith('advertise'))).toHaveLength(1);
        expect(seen.filter((f) => f.startsWith('unadvertise'))).toHaveLength(0);
        expect(seen.filter((f) => f.startsWith('data'))).toHaveLength(2);
      });
    });

    it('ensureAdvertised with a new type re-advertises too', async () => {
      await withFakeTimers(async () => {
        const { client, socket } = await connected();
        const from = socket.sentMessages.length;
        client.ensureAdvertised('/cmd_vel', TWIST);
        client.ensureAdvertised('/cmd_vel', STAMPED);
        await vi.advanceTimersByTimeAsync(DELIVERY_MS + RETYPE_GAP_MS);
        const seen = frames(socket, from);
        const oldId = Number(seen[0]?.split(':')[1]);
        expect(seen).toEqual([
          `advertise:${oldId}:${TWIST}`,
          `unadvertise:${oldId}`,
          expect.stringMatching(new RegExp(`^advertise:\\d+:${STAMPED}$`)),
        ]);
      });
    });

    it('a control-priority stop published before unadvertise() goes out first, on its own channel', async () => {
      await withFakeTimers(async () => {
        const { client, socket } = await connected();
        client.publish('/cmd_vel', TWIST, twist(0.5));
        await vi.advanceTimersByTimeAsync(HOLD_MS + 10);
        const from = socket.sentMessages.length;
        client.publish('/cmd_vel', TWIST, twist(0), { priority: 'control' });
        client.unadvertise('/cmd_vel');
        await vi.advanceTimersByTimeAsync(UNADVERTISE_MS);
        const seen = frames(socket, from);
        const id = Number(seen[0]?.split(':')[1]);
        expect(seen).toEqual([`data:${id}:0`, `unadvertise:${id}`]);
      });
    });

    it('a control-priority stop in the old type goes out on the old channel before the switch', async () => {
      await withFakeTimers(async () => {
        const { client, socket } = await connected();
        client.publish('/cmd_vel', TWIST, twist(0.5));
        await vi.advanceTimersByTimeAsync(HOLD_MS + 10);
        const from = socket.sentMessages.length;
        client.publish('/cmd_vel', TWIST, twist(0), { priority: 'control' });
        client.publish('/cmd_vel', STAMPED, stamped(0.3), { priority: 'control' });
        await vi.advanceTimersByTimeAsync(DELIVERY_MS + RETYPE_GAP_MS + HOLD_MS + 10);
        const seen = frames(socket, from);
        const oldId = Number(seen[0]?.split(':')[1]);
        const newId = Number(seen[2]?.split(':')[1]);
        expect(seen).toEqual([
          `data:${oldId}:0`,
          `unadvertise:${oldId}`,
          `advertise:${newId}:${STAMPED}`,
          `data:${newId}:0.3`,
        ]);
      });
    });

    it('a pending control publish that cannot be sent does not stop the teardown', async () => {
      await withFakeTimers(async () => {
        const lines: string[] = [];
        const { client, socket } = await connected({
          logger: {
            log: () => {},
            warn: () => {},
            error: (m: unknown) => void lines.push(String(m)),
          },
        });
        client.publish('/cmd_vel', TWIST, twist(0.5));
        await vi.advanceTimersByTimeAsync(HOLD_MS + 10);
        const from = socket.sentMessages.length;
        // JSON cannot encode a BigInt: the send throws when the entry leaves.
        client.publish('/cmd_vel', TWIST, { bad: 1n }, { priority: 'control' });
        // A type switch writes the entry at once; an unadvertise() leaves it a
        // second to go out on its own tick.
        expect(() => client.publish('/cmd_vel', STAMPED, stamped(2))).not.toThrow();
        await vi.advanceTimersByTimeAsync(DELIVERY_MS);
        expect(frames(socket, from)).toEqual([expect.stringMatching(/^unadvertise:\d+$/)]);
        // The control entry, not a first message's wait, names the failure.
        expect(lines.join('\n')).toContain('A pending publish on "/cmd_vel"');
        expect(lines.join('\n')).not.toContain('waiting publish');
      });
    });

    it('a switch inside the first-publish hold sends the held old-type messages before the teardown', async () => {
      await withFakeTimers(async () => {
        const { client, socket } = await connected();
        const from = socket.sentMessages.length;
        client.publish('/cmd_vel', TWIST, twist(1));
        client.publish('/cmd_vel', TWIST, twist(0));
        client.publish('/cmd_vel', STAMPED, stamped(2));
        await vi.advanceTimersByTimeAsync(DELIVERY_MS + RETYPE_GAP_MS + HOLD_MS + 10);
        const seen = frames(socket, from);
        const oldId = Number(seen[0]?.split(':')[1]);
        const newId = Number(seen[4]?.split(':')[1]);
        expect(seen).toEqual([
          `advertise:${oldId}:${TWIST}`,
          `data:${oldId}:1`,
          `data:${oldId}:0`,
          `unadvertise:${oldId}`,
          `advertise:${newId}:${STAMPED}`,
          `data:${newId}:2`,
        ]);
      });
    });

    // foxglove_bridge 3.6.3 drops the old publisher on rclcpp's executor
    // thread, after its unadvertise handler returns; an advertise of another
    // type that arrives first is refused by rmw_fastrtps, with no status to
    // the client (26 of 40 with no gap, 0 of 120 with 10 to 150 ms; 2026-12-08
    // amendment).
    describe('the new type waits 100 ms after the old type is torn down', () => {
      it('no advertise of the new type until the gap has passed, then the held publish on it', async () => {
        await withFakeTimers(async () => {
          const { client, socket } = await connected();
          client.publish('/cmd_vel', TWIST, twist(1));
          await vi.advanceTimersByTimeAsync(HOLD_MS + 10);
          const from = socket.sentMessages.length;
          client.publish('/cmd_vel', STAMPED, stamped(2));
          client.publish('/cmd_vel', STAMPED, stamped(3));
          await vi.advanceTimersByTimeAsync(DELIVERY_MS + RETYPE_GAP_MS - 1);
          expect(frames(socket, from)).toEqual([expect.stringMatching(/^unadvertise:\d+$/)]);
          await vi.advanceTimersByTimeAsync(1);
          const newAdvertise = frames(socket, from)[1];
          expect(newAdvertise).toMatch(new RegExp(`^advertise:\\d+:${STAMPED}$`));
          const newId = Number(newAdvertise?.split(':')[1]);
          // The first-publish hold runs from the advertise, not from the publish.
          await vi.advanceTimersByTimeAsync(HOLD_MS - 1);
          expect(frames(socket, from)).toHaveLength(2);
          await vi.advanceTimersByTimeAsync(1);
          expect(frames(socket, from).slice(2)).toEqual([`data:${newId}:2`, `data:${newId}:3`]);
        });
      });

      it("an app's own unadvertise() then a publish in another type waits too", async () => {
        await withFakeTimers(async () => {
          const { client, socket } = await connected();
          client.publish('/cmd_vel', TWIST, twist(1));
          await vi.advanceTimersByTimeAsync(HOLD_MS + 10);
          const from = socket.sentMessages.length;
          client.unadvertise('/cmd_vel');
          await vi.advanceTimersByTimeAsync(UNADVERTISE_MS + 40);
          client.publish('/cmd_vel', STAMPED, stamped(2));
          await vi.advanceTimersByTimeAsync(RETYPE_GAP_MS - 40 - 1);
          expect(frames(socket, from)).toHaveLength(1);
          await vi.advanceTimersByTimeAsync(1);
          expect(frames(socket, from)[1]).toMatch(new RegExp(`^advertise:\\d+:${STAMPED}$`));
        });
      });

      it('a publish in another type before that unadvertise is written does not wait out its second, and waits from there', async () => {
        await withFakeTimers(async () => {
          const { client, socket } = await connected();
          client.publish('/cmd_vel', TWIST, twist(1));
          await vi.advanceTimersByTimeAsync(HOLD_MS + 10);
          const from = socket.sentMessages.length;
          client.unadvertise('/cmd_vel');
          await vi.advanceTimersByTimeAsync(40);
          expect(frames(socket, from)).toEqual([]);
          client.publish('/cmd_vel', STAMPED, stamped(2));
          await vi.advanceTimersByTimeAsync(DELIVERY_MS);
          expect(frames(socket, from)).toEqual([expect.stringMatching(/^unadvertise:\d+$/)]);
          await vi.advanceTimersByTimeAsync(RETYPE_GAP_MS - 1);
          expect(frames(socket, from)).toHaveLength(1);
          await vi.advanceTimersByTimeAsync(1);
          expect(frames(socket, from)[1]).toMatch(new RegExp(`^advertise:\\d+:${STAMPED}$`));
        });
      });

      it('the same type advertised again after a teardown does not wait', async () => {
        await withFakeTimers(async () => {
          const { client, socket } = await connected();
          client.publish('/cmd_vel', TWIST, twist(1));
          await vi.advanceTimersByTimeAsync(HOLD_MS + 10);
          const from = socket.sentMessages.length;
          client.unadvertise('/cmd_vel');
          await vi.advanceTimersByTimeAsync(UNADVERTISE_MS);
          client.publish('/cmd_vel', 'geometry_msgs/Twist', twist(2));
          expect(frames(socket, from)[1]).toMatch(
            new RegExp(`^advertise:\\d+:geometry_msgs/Twist$`),
          );
        });
      });

      it('another type long after the teardown does not wait', async () => {
        await withFakeTimers(async () => {
          const { client, socket } = await connected();
          client.publish('/cmd_vel', TWIST, twist(1));
          await vi.advanceTimersByTimeAsync(HOLD_MS + 10);
          client.unadvertise('/cmd_vel');
          await vi.advanceTimersByTimeAsync(UNADVERTISE_MS + RETYPE_GAP_MS);
          const from = socket.sentMessages.length;
          client.publish('/cmd_vel', STAMPED, stamped(2));
          expect(frames(socket, from)).toEqual([
            expect.stringMatching(new RegExp(`^advertise:\\d+:${STAMPED}$`)),
          ]);
        });
      });

      it('an unadvertise() inside the gap waits for the advertise and a queued stop, then takes the channel down', async () => {
        await withFakeTimers(async () => {
          const { client, socket } = await connected();
          client.publish('/cmd_vel', TWIST, twist(1));
          await vi.advanceTimersByTimeAsync(HOLD_MS + 10);
          const from = socket.sentMessages.length;
          client.publish('/cmd_vel', STAMPED, stamped(2));
          client.publish('/cmd_vel', STAMPED, stamped(0), { priority: 'control' });
          await vi.advanceTimersByTimeAsync(DELIVERY_MS + 20);
          client.unadvertise('/cmd_vel');
          expect(frames(socket, from)).toEqual([expect.stringMatching(/^unadvertise:\d+$/)]);
          await vi.advanceTimersByTimeAsync(RETYPE_GAP_MS - 20 + HOLD_MS + UNADVERTISE_MS);
          const seen = frames(socket, from);
          const newId = Number(seen[1]?.split(':')[1]);
          expect(seen).toEqual([
            expect.stringMatching(/^unadvertise:\d+$/),
            `advertise:${newId}:${STAMPED}`,
            `data:${newId}:2`,
            `data:${newId}:0`,
            `unadvertise:${newId}`,
          ]);
          // Nothing left to fire: no second advertise, no late data.
          await vi.advanceTimersByTimeAsync(RETYPE_GAP_MS + HOLD_MS + UNADVERTISE_MS);
          expect(frames(socket, from)).toHaveLength(5);
        });
      });

      it('a disconnect() inside the gap waits for the advertise and the held publish, then closes', async () => {
        await withFakeTimers(async () => {
          const { client, socket } = await connected();
          client.publish('/cmd_vel', TWIST, twist(1));
          await vi.advanceTimersByTimeAsync(HOLD_MS + 10);
          const from = socket.sentMessages.length;
          client.publish('/cmd_vel', STAMPED, stamped(0));
          const done = client.disconnect();
          await vi.advanceTimersByTimeAsync(DELIVERY_MS + RETYPE_GAP_MS + HOLD_MS + CLOSE_QUIET_MS);
          await done;
          const seen = frames(socket, from);
          const newId = Number(seen[1]?.split(':')[1]);
          expect(seen.slice(0, 3)).toEqual([
            expect.stringMatching(/^unadvertise:\d+$/),
            `advertise:${newId}:${STAMPED}`,
            `data:${newId}:0`,
          ]);
        });
      });

      it('a device clock stepped back during the gap does not stretch the wait past 100 ms', async () => {
        await withFakeTimers(async () => {
          const { client, socket } = await connected();
          client.publish('/cmd_vel', TWIST, twist(1));
          await vi.advanceTimersByTimeAsync(HOLD_MS + 10);
          client.unadvertise('/cmd_vel');
          await vi.advanceTimersByTimeAsync(UNADVERTISE_MS);
          // A clock resync steps the wall clock back an hour.
          vi.setSystemTime(Date.now() - 3_600_000);
          const from = socket.sentMessages.length;
          client.publish('/cmd_vel', STAMPED, stamped(0));
          const done = client.disconnect();
          await vi.advanceTimersByTimeAsync(RETYPE_GAP_MS + HOLD_MS);
          const seen = frames(socket, from);
          const newId = Number(seen[0]?.split(':')[1]);
          expect(seen.slice(0, 2)).toEqual([`advertise:${newId}:${STAMPED}`, `data:${newId}:0`]);
          await vi.advanceTimersByTimeAsync(CLOSE_QUIET_MS);
          await done;
        });
      });

      it('a publish on a channel ensureAdvertised() left inside its gap is held until the advertise plus the first-publish hold', async () => {
        await withFakeTimers(async () => {
          const { client, socket } = await connected();
          client.ensureAdvertised('/cmd_vel', TWIST);
          const from = socket.sentMessages.length;
          client.ensureAdvertised('/cmd_vel', STAMPED);
          await vi.advanceTimersByTimeAsync(30);
          client.publish('/cmd_vel', STAMPED, stamped(2), { priority: 'control' });
          await vi.advanceTimersByTimeAsync(DELIVERY_MS + RETYPE_GAP_MS - 30 + HOLD_MS - 1);
          const seen = frames(socket, from);
          expect(seen).toHaveLength(2);
          expect(seen[1]).toMatch(new RegExp(`^advertise:\\d+:${STAMPED}$`));
          await vi.advanceTimersByTimeAsync(1);
          const newId = Number(seen[1]?.split(':')[1]);
          // The held first message goes out on the hold's timer, then the outbox tick.
          await vi.advanceTimersByTimeAsync(5);
          expect(frames(socket, from).slice(2)).toEqual([`data:${newId}:2`]);
        });
      });

      it('an ensureAdvertised() still inside its gap at disconnect is neither advertised nor unadvertised', async () => {
        await withFakeTimers(async () => {
          const { client, socket } = await connected();
          client.ensureAdvertised('/cmd_vel', TWIST);
          const from = socket.sentMessages.length;
          client.ensureAdvertised('/cmd_vel', STAMPED);
          const done = client.disconnect();
          await vi.advanceTimersByTimeAsync(CLOSE_QUIET_MS);
          await done;
          await vi.advanceTimersByTimeAsync(RETYPE_GAP_MS + HOLD_MS);
          const seen = frames(socket, from);
          expect(seen.filter((f) => f.includes(STAMPED))).toEqual([]);
          // Only the old channel's teardown: the pending one never reached the bridge.
          expect(seen.filter((f) => f.startsWith('unadvertise'))).toHaveLength(1);
        });
      });
    });
  });
});
