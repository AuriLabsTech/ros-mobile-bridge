// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * rosbridge refuses a subscribe without a type to a topic it has not seen,
 * and never says so or retries it. The client repairs the subscription with a
 * typed re-subscribe once a topics read lists the topic. While a subscription
 * waits without a type, the client re-reads the topic list five times, 1, 2,
 * 4, 8 and 16 s apart, so the repair does not wait for the 30 s poll
 * (ADR 0038). The schedule restarts on a further such subscribe, stops once
 * nothing waits, and sits under `discoveryRefreshMs: 0` (ADR 0015).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { RosbridgeClient } from '../src/RosbridgeClient';
import {
  installMockWebSocket,
  withFakeTimers,
  type MockWebSocketHandle,
} from './_helpers/mock-websocket';

type Socket = ReturnType<MockWebSocketHandle['last']>;

const LATE = '/late';
const LATE_TYPE = 'std_msgs/msg/Float32';
// Long enough that the ordinary topics poll never fires inside a test, while
// keeping the discovery refresh switched on.
const QUIET_POLL_MS = 600_000;

function topicsCalls(socket: Socket): { id: string }[] {
  return socket.sentJson.filter(
    (m) => m.op === 'call_service' && m.service === '/rosapi/topics',
  ) as unknown as { id: string }[];
}

/** Respond to the most recent `/rosapi/topics` call on `socket`. */
function respondTopics(socket: Socket, names: string[], types: string[]): void {
  const calls = topicsCalls(socket);
  const last = calls[calls.length - 1];
  if (!last) throw new Error('no /rosapi/topics call to respond to');
  socket.simulateMessage(
    JSON.stringify({
      op: 'service_response',
      id: last.id,
      result: true,
      values: { topics: names, types },
    }),
  );
}

const flush = async (): Promise<void> => {
  await Promise.resolve();
  await Promise.resolve();
};

function subscribeFrames(socket: Socket, topic: string): Record<string, unknown>[] {
  return socket.sentJson.filter((m) => m.op === 'subscribe' && m.topic === topic) as Record<
    string,
    unknown
  >[];
}

describe('RosbridgeClient: topic re-reads while a subscription waits without a type (ADR 0038)', () => {
  let ws: MockWebSocketHandle;

  beforeEach(() => {
    ws = installMockWebSocket();
  });
  afterEach(() => {
    ws.restore();
  });

  /** A connected client whose on-connect read listed only /rosout. */
  async function connected(
    discoveryRefreshMs = QUIET_POLL_MS,
  ): Promise<{ client: RosbridgeClient; socket: Socket }> {
    const client = new RosbridgeClient({ discoveryRefreshMs, latencyProbeMs: 0 });
    const p = client.connect('ws://localhost:9090');
    const socket = ws.last();
    socket.simulateOpen();
    await p;
    if (discoveryRefreshMs !== 0 || topicsCalls(socket).length > 0) {
      respondTopics(socket, ['/rosout'], ['rcl_interfaces/msg/Log']);
      await flush();
    }
    return { client, socket };
  }

  /** Advance by `ms`, answer any new topics read with /rosout only. */
  async function advanceAnswering(socket: Socket, ms: number): Promise<void> {
    const before = topicsCalls(socket).length;
    await vi.advanceTimersByTimeAsync(ms);
    if (topicsCalls(socket).length > before) {
      respondTopics(socket, ['/rosout'], ['rcl_interfaces/msg/Log']);
      await flush();
    }
  }

  it('re-reads the topic list 1, 2, 4, 8 and 16 s apart, then stops', async () => {
    await withFakeTimers(async () => {
      const { client, socket } = await connected();
      const base = topicsCalls(socket).length;

      client.subscribe(LATE, () => {});
      expect(client.getSubscriptionState(LATE)).toBe('pending');

      await advanceAnswering(socket, 999);
      expect(topicsCalls(socket).length).toBe(base);

      await advanceAnswering(socket, 1);
      expect(topicsCalls(socket).length - base).toBe(1);

      const gaps = [2_000, 4_000, 8_000, 16_000];
      for (const [i, gap] of gaps.entries()) {
        await advanceAnswering(socket, gap - 1);
        expect(topicsCalls(socket).length - base).toBe(i + 1);
        await advanceAnswering(socket, 1);
        expect(topicsCalls(socket).length - base).toBe(i + 2);
      }

      // After the fifth read nothing more until the ordinary poll.
      await advanceAnswering(socket, 60_000);
      expect(topicsCalls(socket).length - base).toBe(5);
    });
  });

  it('repairs the subscription as soon as a re-read lists the topic, and stops re-reading', async () => {
    await withFakeTimers(async () => {
      const { client, socket } = await connected();
      const base = topicsCalls(socket).length;

      client.subscribe(LATE, () => {});
      expect(subscribeFrames(socket, LATE)).toHaveLength(1);
      expect(subscribeFrames(socket, LATE)[0]).not.toHaveProperty('type');

      // First re-read at 1 s: not there yet.
      await advanceAnswering(socket, 1_000);
      // Second re-read at 3 s: rosbridge now lists the topic.
      await vi.advanceTimersByTimeAsync(2_000);
      expect(topicsCalls(socket).length - base).toBe(2);
      respondTopics(socket, ['/rosout', LATE], ['rcl_interfaces/msg/Log', LATE_TYPE]);
      await flush();

      const frames = subscribeFrames(socket, LATE);
      expect(frames).toHaveLength(2);
      expect(frames[1]).toMatchObject({ topic: LATE, type: LATE_TYPE });
      expect(client.getSubscriptionState(LATE)).toBe('active');

      // Nothing waits any more: no third re-read.
      await advanceAnswering(socket, 60_000);
      expect(topicsCalls(socket).length - base).toBe(2);
    });
  });

  it('stops once the waiting subscription is confirmed by a delivery', async () => {
    await withFakeTimers(async () => {
      const { client, socket } = await connected();
      const base = topicsCalls(socket).length;

      client.subscribe(LATE, () => {});
      await advanceAnswering(socket, 1_000);
      expect(topicsCalls(socket).length - base).toBe(1);

      socket.simulateMessage(JSON.stringify({ op: 'publish', topic: LATE, msg: { data: 1 } }));
      expect(client.getSubscriptionState(LATE)).toBe('active');

      await advanceAnswering(socket, 60_000);
      expect(topicsCalls(socket).length - base).toBe(1);
    });
  });

  it('stops once the waiting subscription is unsubscribed', async () => {
    await withFakeTimers(async () => {
      const { client, socket } = await connected();
      const base = topicsCalls(socket).length;

      const off = client.subscribe(LATE, () => {});
      await advanceAnswering(socket, 1_000);
      off();

      await advanceAnswering(socket, 60_000);
      expect(topicsCalls(socket).length - base).toBe(1);
    });
  });

  it('restarts the schedule from 1 s on a further subscribe without a type', async () => {
    await withFakeTimers(async () => {
      const { client, socket } = await connected();
      const base = topicsCalls(socket).length;

      client.subscribe(LATE, () => {});
      await advanceAnswering(socket, 1_000); // read 1 at 1 s
      await advanceAnswering(socket, 2_000); // read 2 at 3 s
      expect(topicsCalls(socket).length - base).toBe(2);

      client.subscribe('/later', () => {});
      await advanceAnswering(socket, 1_000);
      expect(topicsCalls(socket).length - base).toBe(3);

      // A full fresh schedule: four more reads over the next 30 s, then none.
      await advanceAnswering(socket, 2_000);
      await advanceAnswering(socket, 4_000);
      await advanceAnswering(socket, 8_000);
      await advanceAnswering(socket, 16_000);
      expect(topicsCalls(socket).length - base).toBe(7);
      await advanceAnswering(socket, 60_000);
      expect(topicsCalls(socket).length - base).toBe(7);
    });
  });

  it('makes no extra reads for a subscribe that carries its type', async () => {
    await withFakeTimers(async () => {
      const { client, socket } = await connected();
      const base = topicsCalls(socket).length;

      client.subscribe(LATE, () => {}, { schemaName: LATE_TYPE });
      expect(client.getSubscriptionState(LATE)).toBe('active');

      await advanceAnswering(socket, 60_000);
      expect(topicsCalls(socket).length).toBe(base);
    });
  });

  it('makes no re-reads with discoveryRefreshMs set to 0', async () => {
    await withFakeTimers(async () => {
      const { client, socket } = await connected(0);
      const base = topicsCalls(socket).length;

      client.subscribe(LATE, () => {});
      await advanceAnswering(socket, 60_000);
      expect(topicsCalls(socket).length).toBe(base);
    });
  });

  it('stops re-reading when the connection drops, on the old socket and the next', async () => {
    await withFakeTimers(async () => {
      const { client, socket } = await connected();

      const base = topicsCalls(socket).length;
      client.subscribe(LATE, () => {});
      await advanceAnswering(socket, 1_000);
      const before = topicsCalls(socket).length;
      expect(before - base).toBe(1);

      socket.simulateClose(1006);
      // The automatic reconnect opens a new socket, and no re-read may reach
      // it. Pins the outcome, not the teardown's timer stop: the drop clears
      // every subscription, so a timer left behind finds nothing waiting and
      // reads nothing (shown 2026-12-02 by removing the stop: still green).
      await vi.advanceTimersByTimeAsync(1_500);
      const next = ws.last();
      expect(next).not.toBe(socket);
      next.simulateOpen();
      await flush();
      const nextBase = topicsCalls(next).length; // the connect-time read only
      respondTopics(next, ['/rosout'], ['rcl_interfaces/msg/Log']);
      await flush();

      await advanceAnswering(next, 20_000);
      expect(topicsCalls(socket).length).toBe(before);
      expect(topicsCalls(next).length).toBe(nextBase);
      const done = client.disconnect();
      await vi.advanceTimersByTimeAsync(3_000);
      await done.catch(() => {});
    });
  });

  it('stops re-reading at disconnect(), and a subscribe during its wait starts none', async () => {
    await withFakeTimers(async () => {
      const { client, socket } = await connected();
      const base = topicsCalls(socket).length;

      client.subscribe(LATE, () => {});
      const done = client.disconnect();
      // disconnect() waits for its fence answer for up to 2 s, status still
      // 'connected'; a subscribe made now must not restart the re-reads.
      client.subscribe('/later', () => {});
      await vi.advanceTimersByTimeAsync(1_500);
      expect(topicsCalls(socket).length).toBe(base);

      await vi.advanceTimersByTimeAsync(3_000);
      await done.catch(() => {});
      expect(topicsCalls(socket).length).toBe(base);
    });
  });

  it('keeps one re-read of its own in flight: the next waits for the answer', async () => {
    await withFakeTimers(async () => {
      const { client, socket } = await connected();
      const base = topicsCalls(socket).length;

      client.subscribe(LATE, () => {});
      await vi.advanceTimersByTimeAsync(1_000);
      expect(topicsCalls(socket).length - base).toBe(1);

      // rosapi is slow: no answer. The 2 s gap passes, and more.
      await vi.advanceTimersByTimeAsync(10_000);
      expect(topicsCalls(socket).length - base).toBe(1);

      // The answer arrives; the next re-read follows 2 s later.
      respondTopics(socket, ['/rosout'], ['rcl_interfaces/msg/Log']);
      await flush();
      await vi.advanceTimersByTimeAsync(1_999);
      expect(topicsCalls(socket).length - base).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(topicsCalls(socket).length - base).toBe(2);
    });
  });

  it('a restart while a re-read waits on a slow rosapi starts over only once it answers', async () => {
    await withFakeTimers(async () => {
      const { client, socket } = await connected();
      const base = topicsCalls(socket).length;

      client.subscribe(LATE, () => {});
      await vi.advanceTimersByTimeAsync(1_000);
      expect(topicsCalls(socket).length - base).toBe(1);

      // rosapi has not answered; further subscribes without a type arrive.
      client.subscribe('/b', () => {});
      await vi.advanceTimersByTimeAsync(1_500);
      client.subscribe('/c', () => {});
      await vi.advanceTimersByTimeAsync(5_000);
      expect(topicsCalls(socket).length - base).toBe(1);

      // The answer arrives: the schedule starts over from its first gap.
      respondTopics(socket, ['/rosout'], ['rcl_interfaces/msg/Log']);
      await flush();
      await vi.advanceTimersByTimeAsync(999);
      expect(topicsCalls(socket).length - base).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(topicsCalls(socket).length - base).toBe(2);
    });
  });

  it('a further subscribe to a topic still waiting for its type starts the re-reads again', async () => {
    await withFakeTimers(async () => {
      const { client, socket } = await connected();
      const base = topicsCalls(socket).length;

      client.subscribe(LATE, () => {});
      for (const gap of [1_000, 2_000, 4_000, 8_000, 16_000]) {
        await advanceAnswering(socket, gap);
      }
      await advanceAnswering(socket, 10_000);
      expect(topicsCalls(socket).length - base).toBe(5);

      // A second widget on the same, still waiting topic.
      client.subscribe(LATE, () => {});
      await advanceAnswering(socket, 1_000);
      expect(topicsCalls(socket).length - base).toBe(6);
    });
  });
});
