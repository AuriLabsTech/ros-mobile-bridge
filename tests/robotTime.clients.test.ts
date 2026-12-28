// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * `ROBOT_NOW` through `publish()` on each client, and `getRobotTimeStatus()`
 * (ADR 0037). The estimate's rules are tested on the robot clock itself
 * (robotTime.test.ts); this file checks only what each client feeds it and
 * what reaches the wire.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { FoxgloveClient } from '../src/FoxgloveClient';
import { RosbridgeClient } from '../src/RosbridgeClient';
import { ROBOT_NOW, RobotTimeUnknownError } from '../src';
import {
  disconnectUnderFakeTimers,
  FIRST_MESSAGE_WAIT_MS,
  installMockWebSocket,
  withFakeTimers,
  type MockWebSocketHandle,
  type MockWebSocket,
} from './_helpers/mock-websocket';

const STAMPED = 'geometry_msgs/msg/TwistStamped';
const TWIST = { linear: { x: 0.1, y: 0, z: 0 }, angular: { x: 0, y: 0, z: 0 } };
const MSG = { header: { stamp: ROBOT_NOW, frame_id: 'base_link' }, twist: TWIST };
/** Robot time is this far ahead of this device's monotonic clock. */
const ROBOT_OFFSET_MS = 1_800_000_000_000;

function u64(view: DataView, at: number, ns: number): void {
  view.setUint32(at, ns % 0x100000000, true);
  view.setUint32(at + 4, Math.floor(ns / 0x100000000), true);
}

/** A server messageData frame stamped `stampNs`. */
function messageData(stampNs: number): ArrayBuffer {
  const buf = new ArrayBuffer(13 + 2);
  const view = new DataView(buf);
  view.setUint8(0, 0x01);
  view.setUint32(1, 99, true);
  u64(view, 5, stampNs);
  return buf;
}

/** A server `time` op (binary opcode 0x02). */
function timeOp(stampNs: number): ArrayBuffer {
  const buf = new ArrayBuffer(9);
  const view = new DataView(buf);
  view.setUint8(0, 0x02);
  u64(view, 1, stampNs);
  return buf;
}

/** Robot time now, in ns, by the fake monotonic clock. */
function robotNowNs(): number {
  return Math.round((performance.now() + ROBOT_OFFSET_MS) * 1_000_000);
}

function stampMs(payload: unknown): number {
  const s = (payload as { header: { stamp: { sec: number; nanosec: number } } }).header.stamp;
  return s.sec * 1000 + s.nanosec / 1_000_000;
}

describe('ROBOT_NOW on Foxglove', () => {
  let ws: MockWebSocketHandle;
  beforeEach(() => {
    ws = installMockWebSocket();
  });
  afterEach(() => {
    ws.restore();
  });

  async function connected(
    capabilities: string[] = ['clientPublish'],
  ): Promise<{ client: FoxgloveClient; socket: MockWebSocket }> {
    const client = new FoxgloveClient();
    const promise = client.connect('ws://localhost:8765');
    const socket = ws.last();
    socket.simulateOpen('foxglove.websocket.v1');
    socket.simulateMessage(JSON.stringify({ op: 'serverInfo', name: 'm', capabilities }));
    socket.simulateMessage(JSON.stringify({ op: 'advertise', channels: [] }));
    await promise;
    return { client, socket };
  }

  function payloads(socket: MockWebSocket): unknown[] {
    return socket.sentBinary
      .map((buf) => new DataView(buf))
      .filter((v) => v.getUint8(0) === 0x01)
      .map((v) => JSON.parse(new TextDecoder().decode(new Uint8Array(v.buffer, 5))));
  }

  /** Two frames from the robot a second apart, each 20 ms on the way. */
  async function twoFrames(socket: MockWebSocket): Promise<void> {
    socket.simulateMessage(messageData(robotNowNs() - 20_000_000));
    await vi.advanceTimersByTimeAsync(1_000);
    socket.simulateMessage(messageData(robotNowNs() - 20_000_000));
  }

  it('throws RobotTimeUnknownError before any frame, and sends nothing, not even the advertise', async () => {
    await withFakeTimers(async () => {
      const { client, socket } = await connected();
      const before = socket.sentMessages.length;
      expect(client.getRobotTimeStatus()).toEqual({
        source: 'unknown',
        simTime: false,
        sampleAgeMs: null,
      });
      expect(() => client.publish('/servo/twist', STAMPED, MSG)).toThrow(RobotTimeUnknownError);
      expect(socket.sentMessages.length).toBe(before);
    });
  });

  it('stamps when the frame leaves, so a held first publish is not 150 ms old', async () => {
    await withFakeTimers(async () => {
      const { client, socket } = await connected();
      await twoFrames(socket);
      expect(client.getRobotTimeStatus().source).toBe('estimate');

      const calledAtMs = robotNowNs() / 1e6;
      client.publish('/servo/twist', STAMPED, MSG);
      await vi.advanceTimersByTimeAsync(150);

      const [sent] = payloads(socket);
      // Released 150 ms after the call; the estimate trails by the 20 ms delay.
      expect(stampMs(sent)).toBeCloseTo(calledAtMs + 150 - 20, 0);
      expect((sent as { header: { frame_id: string } }).header.frame_id).toBe('base_link');
    });
  });

  it('stamps an outbox (control priority) publish too', async () => {
    await withFakeTimers(async () => {
      const { client, socket } = await connected();
      await twoFrames(socket);
      client.publish('/servo/twist', STAMPED, MSG);
      await vi.advanceTimersByTimeAsync(150);
      client.publish('/servo/twist', STAMPED, MSG, { priority: 'control' });
      await vi.advanceTimersByTimeAsync(50);
      const sent = payloads(socket);
      expect(sent.length).toBe(2);
      // Stamped when the outbox flushed, somewhere in the last 50 ms.
      const nowMs = robotNowNs() / 1e6;
      expect(stampMs(sent[1])).toBeGreaterThanOrEqual(nowMs - 50 - 20);
      expect(stampMs(sent[1])).toBeLessThanOrEqual(nowMs - 20);
    });
  });

  it('drops a held publish whose robot time turned unknown before it left, rather than send a wrong stamp', async () => {
    await withFakeTimers(async () => {
      const { client, socket } = await connected();
      await twoFrames(socket);
      // 9.9 s of silence: still known at the call, past 10 s when the hold ends.
      await vi.advanceTimersByTimeAsync(9_900);
      expect(client.getRobotTimeStatus().source).toBe('estimate');
      client.publish('/servo/twist', STAMPED, MSG);
      await vi.advanceTimersByTimeAsync(150);
      expect(client.getRobotTimeStatus().source).toBe('unknown');
      expect(payloads(socket)).toEqual([]);
    });
  });

  it('under sim time reads the time op, held, and reports simTime', async () => {
    await withFakeTimers(async () => {
      const { client, socket } = await connected(['clientPublish', 'time']);
      expect(client.getRobotTimeStatus().simTime).toBe(true);
      socket.simulateMessage(timeOp(42_500_000_000));
      await vi.advanceTimersByTimeAsync(10);
      expect(client.getRobotTimeStatus().source).toBe('estimate');

      client.publish('/servo/twist', STAMPED, MSG);
      await vi.advanceTimersByTimeAsync(150);
      expect(payloads(socket)).toEqual([
        {
          header: { stamp: { sec: 42, nanosec: 500_000_000 }, frame_id: 'base_link' },
          twist: TWIST,
        },
      ]);
    });
  });

  it('forgets robot time on disconnect', async () => {
    await withFakeTimers(async () => {
      const { client, socket } = await connected();
      await twoFrames(socket);
      await disconnectUnderFakeTimers(client);
      expect(client.getRobotTimeStatus()).toEqual({
        source: 'unknown',
        simTime: null,
        sampleAgeMs: null,
      });
    });
  });
});

describe('ROBOT_NOW on rosbridge', () => {
  let ws: MockWebSocketHandle;
  beforeEach(() => {
    ws = installMockWebSocket();
  });
  afterEach(() => {
    ws.restore();
  });

  it('sends the placeholder as "now" for the bridge to stamp, and reports source bridge', async () => {
    await withFakeTimers(async () => {
      const client = new RosbridgeClient();
      const promise = client.connect('ws://localhost:9090');
      const socket = ws.last();
      socket.simulateOpen();
      await promise;

      expect(client.getRobotTimeStatus()).toEqual({
        source: 'bridge',
        simTime: null,
        sampleAgeMs: null,
      });
      client.publish('/servo/twist', STAMPED, MSG);
      await vi.advanceTimersByTimeAsync(FIRST_MESSAGE_WAIT_MS);
      const publish = socket.sentJson.find((m) => m.op === 'publish');
      expect(publish?.msg).toEqual({
        header: { stamp: 'now', frame_id: 'base_link' },
        twist: TWIST,
      });
      expect(MSG.header.stamp).toBe(ROBOT_NOW);
    });
  });
});

describe('ROBOT_NOW outside publish() is refused by name, never sent unresolved', () => {
  let ws: MockWebSocketHandle;
  beforeEach(() => {
    ws = installMockWebSocket();
  });
  afterEach(() => {
    ws.restore();
  });
  const GOAL = { trajectory: { header: { stamp: ROBOT_NOW, frame_id: '' }, points: [] } };

  it('on rosbridge: callService rejects and sendActionGoal throws, and nothing is sent', async () => {
    const client = new RosbridgeClient();
    const promise = client.connect('ws://localhost:9090');
    const socket = ws.last();
    socket.simulateOpen();
    await promise;
    const before = socket.sentMessages.length;

    // Thrown at the call, like callService's other argument checks.
    expect(() => client.callService('/set_time', { stamp: ROBOT_NOW })).toThrow(TypeError);
    expect(() =>
      client.sendActionGoal('/arm/follow', 'control_msgs/action/FollowJointTrajectory', GOAL),
    ).toThrow(/ROBOT_NOW/);
    expect(socket.sentMessages.length).toBe(before);
  });

  it('on Foxglove: callService and sendActionGoal throw at the call', async () => {
    const client = new FoxgloveClient();
    const promise = client.connect('ws://localhost:8765');
    const socket = ws.last();
    socket.simulateOpen('foxglove.websocket.v1');
    socket.simulateMessage(
      JSON.stringify({ op: 'serverInfo', name: 'm', capabilities: ['services'] }),
    );
    socket.simulateMessage(JSON.stringify({ op: 'advertise', channels: [] }));
    await promise;

    expect(() => client.callService('/set_time', { stamp: ROBOT_NOW })).toThrow(/ROBOT_NOW/);
    expect(() =>
      client.sendActionGoal('/arm/follow', 'control_msgs/action/FollowJointTrajectory', GOAL),
    ).toThrow(/ROBOT_NOW/);
  });
});
