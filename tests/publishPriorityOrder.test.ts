// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * Publishes on one topic reach the wire in call order whatever their
 * priority. A `'control'` publish waits in the outbox for its tick; a
 * `'data'` publish is written at once. Without a rule between them, a data
 * publish made while a control publish on the same topic still waits went
 * out first, and the robot ended on the older value (a slider streaming at
 * control whose final value went at data).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { FoxgloveClient } from '../src/FoxgloveClient';
import { RosbridgeClient } from '../src/RosbridgeClient';
import {
  advertiseAhead,
  installMockWebSocket,
  type MockWebSocketHandle,
  type MockWebSocket,
} from './_helpers/mock-websocket';

const BOOL = 'std_msgs/msg/Bool';

/** One macrotask yield: lets an armed `setTimeout(0)` flush run. */
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

let ws: MockWebSocketHandle;
beforeEach(() => {
  ws = installMockWebSocket();
});
afterEach(() => {
  ws.restore();
});

async function foxglove(): Promise<{ client: FoxgloveClient; socket: MockWebSocket }> {
  const client = new FoxgloveClient();
  const promise = client.connect('ws://localhost:8765');
  const socket = ws.last();
  socket.simulateOpen('foxglove.websocket.v1');
  socket.simulateMessage(
    JSON.stringify({ op: 'serverInfo', name: 'test-server', capabilities: ['publish'] }),
  );
  socket.simulateMessage(
    JSON.stringify({
      op: 'advertise',
      channels: [
        {
          id: 1,
          topic: '/chatter',
          encoding: 'json',
          schemaName: 'std_msgs/msg/String',
          schema: '',
        },
      ],
    }),
  );
  await promise;
  // Advertised ahead, so no publish below is a first message, which waits.
  await advertiseAhead(client, { '/button': BOOL, '/other': BOOL });
  return { client, socket };
}

/** Topic and Bool value of every client MESSAGE_DATA frame, in wire order. */
function foxgloveFrames(socket: MockWebSocket): string[] {
  const topicById = new Map<number, string>();
  for (const msg of socket.sentJson) {
    if (msg.op !== 'advertise') continue;
    for (const ch of msg.channels as Array<{ id: number; topic: string }>) {
      topicById.set(ch.id, ch.topic);
    }
  }
  const frames: string[] = [];
  for (const buf of socket.sentBinary) {
    const bytes = new Uint8Array(buf);
    if (bytes[0] !== 0x01) continue;
    const topic = topicById.get(new DataView(buf).getUint32(1, true));
    const { data } = JSON.parse(new TextDecoder().decode(bytes.subarray(5))) as { data: boolean };
    frames.push(`${topic}=${data}`);
  }
  return frames;
}

async function rosbridge(): Promise<{ client: RosbridgeClient; socket: MockWebSocket }> {
  const client = new RosbridgeClient();
  const promise = client.connect('ws://localhost:9090');
  const socket = ws.last();
  socket.simulateOpen();
  await promise;
  await advertiseAhead(client, { '/button': BOOL, '/other': BOOL });
  return { client, socket };
}

function rosbridgeFrames(socket: MockWebSocket): string[] {
  return socket.sentJson
    .filter((m) => m.op === 'publish')
    .map((m) => `${m.topic as string}=${(m.msg as { data: boolean }).data}`);
}

const transports = [
  { name: 'FoxgloveClient', open: foxglove, frames: foxgloveFrames },
  { name: 'RosbridgeClient', open: rosbridge, frames: rosbridgeFrames },
] as const;

for (const t of transports) {
  describe(`${t.name}: one topic's publishes keep call order across priorities`, () => {
    it('a data publish in the same tick goes after the pending control publish', async () => {
      const { client, socket } = await t.open();
      client.publish('/button', BOOL, { data: true }, { priority: 'control' });
      client.publish('/button', BOOL, { data: false });
      await tick();
      expect(t.frames(socket)).toEqual(['/button=true', '/button=false']);
    });

    it('a data publish from a task queued before the outbox tick goes after it too', async () => {
      const { client, socket } = await t.open();
      setTimeout(() => client.publish('/button', BOOL, { data: false }), 0);
      client.publish('/button', BOOL, { data: true }, { priority: 'control' });
      await tick();
      await tick();
      expect(t.frames(socket)).toEqual(['/button=true', '/button=false']);
    });

    it('a pending control publish that cannot be sent is logged; the data publish still goes', async () => {
      const { client, socket } = await t.open();
      const errors: unknown[][] = [];
      // The constructor's logger is private; the test swaps it after connect.
      (client as unknown as { logger: { error: (...a: unknown[]) => void } }).logger.error = (
        ...a: unknown[]
      ) => errors.push(a);
      // A BigInt cannot be JSON-encoded, so this entry's send throws.
      client.publish('/button', BOOL, { data: 1n }, { priority: 'control' });
      expect(() => client.publish('/button', BOOL, { data: false })).not.toThrow();
      expect(t.frames(socket)).toEqual(['/button=false']);
      expect(errors).toHaveLength(1);
      expect(String(errors[0]?.[0])).toContain('/button');
    });

    it("a data publish leaves another topic's control publish for its tick", async () => {
      const { client, socket } = await t.open();
      client.publish('/other', BOOL, { data: true }, { priority: 'control' });
      client.publish('/button', BOOL, { data: false });
      expect(t.frames(socket)).toEqual(['/button=false']);
      await tick();
      expect(t.frames(socket)).toEqual(['/button=false', '/other=true']);
    });
  });
}
