// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * A `'control'` publish still waiting when the link drops ends with that
 * link. Its flush timer normally empties the outbox long before a new socket
 * opens, but a runtime may run timers late (a browser throttles them in a
 * background tab) while socket events keep coming. The outbox is also flushed
 * at every incoming message, so the new connection's first message then sent
 * the old command: a robot could start moving on a joystick value from before
 * the drop.
 *
 * No timer fires after the publish in these tests: faking the clock and not
 * advancing it from there is the late timer.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FoxgloveClient } from '../src/FoxgloveClient';
import { RosbridgeClient } from '../src/RosbridgeClient';
import {
  FIRST_MESSAGE_WAIT_MS,
  installMockWebSocket,
  type MockWebSocket,
  type MockWebSocketHandle,
} from './_helpers/mock-websocket';

const TWIST = 'geometry_msgs/msg/Twist';
const MOVE = { linear: { x: 1, y: 0, z: 0 }, angular: { x: 0, y: 0, z: 0 } };

let ws: MockWebSocketHandle;
beforeEach(() => {
  vi.useFakeTimers();
  ws = installMockWebSocket();
});
afterEach(() => {
  ws.restore();
  vi.useRealTimers();
});

const publishFrames = (socket: MockWebSocket) =>
  socket.sentJson.filter((frame) => frame.op === 'publish');

describe('a control publish waiting when the link drops', () => {
  it('rosbridge: is not sent on the next connection', async () => {
    const client = new RosbridgeClient();
    const connect = async (): Promise<MockWebSocket> => {
      const done = client.connect('ws://localhost:9090');
      const socket = ws.last();
      socket.simulateOpen();
      await done;
      return socket;
    };

    const first = await connect();
    // Advertised ahead, so the publish is in the outbox and not a first
    // message, which waits apart from it.
    client.ensureAdvertised('/cmd_vel', TWIST);
    await vi.advanceTimersByTimeAsync(FIRST_MESSAGE_WAIT_MS);
    client.publish('/cmd_vel', TWIST, MOVE, { priority: 'control' });
    first.simulateClose(1006);

    const second = await connect();
    second.simulateMessage(JSON.stringify({ op: 'status', level: 'info', msg: 'hello' }));
    expect(publishFrames(first)).toEqual([]);
    expect(publishFrames(second)).toEqual([]);
  });

  it('foxglove: is not sent on the next connection', async () => {
    const client = new FoxgloveClient();
    const connect = async (): Promise<MockWebSocket> => {
      const done = client.connect('ws://localhost:8765');
      const socket = ws.last();
      socket.simulateOpen('foxglove.websocket.v1');
      socket.simulateMessage(
        JSON.stringify({ op: 'serverInfo', name: 'test-server', capabilities: ['publish'] }),
      );
      socket.simulateMessage(JSON.stringify({ op: 'advertise', channels: [] }));
      await done;
      return socket;
    };

    const first = await connect();
    client.ensureAdvertised('/cmd_vel', TWIST);
    await vi.advanceTimersByTimeAsync(FIRST_MESSAGE_WAIT_MS);
    client.publish('/cmd_vel', TWIST, MOVE, { priority: 'control' });
    first.simulateClose(1006);

    const second = await connect();
    expect(first.sentBinary).toEqual([]);
    expect(second.sentBinary).toEqual([]);
  });
});
