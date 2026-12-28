// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * What each client does around a circuit-breaker transition: the frames it
 * sends, the pause it applies, the log line, and what `onBreakerStateChange`
 * listeners hear, including listeners that act on the breaker from inside a
 * transition. `CircuitBreaker.test.ts` covers the state machine on its own.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { FoxgloveClient } from '../src/FoxgloveClient';
import { RosbridgeClient } from '../src/RosbridgeClient';
import type { CircuitBreakerState, RosMessage } from '../src/types';
import {
  disconnectUnderFakeTimers,
  foxgloveMessageDataFrame,
  installMockWebSocket,
  type MockWebSocket,
  type MockWebSocketHandle,
} from './_helpers/mock-websocket';

// The breaker trips only on sustained JS-thread lag, which has no injection
// seam; drive it directly, as RosbridgeClient.resubscribe.test.ts does.
const lag = vi.hoisted(() => ({ ms: 0 }));
vi.mock('../src/EventLoopMonitor', () => ({
  getMaxLagMs: () => lag.ms,
  getSustainedLagMs: () => lag.ms,
  setModeGetter: () => {},
}));

const TOPIC = '/camera';
const CHANNEL = 3;
const SMALL = new TextEncoder().encode(JSON.stringify({ data: 'hi' }));
const HEAVY = new Uint8Array(600_000);
const HEAVY_FILLER = 'x'.repeat(600_000);

let ws: MockWebSocketHandle;

beforeEach(() => {
  lag.ms = 0;
  vi.useFakeTimers();
  vi.setSystemTime(Date.UTC(2026, 10, 30, 12, 0, 0));
  ws = installMockWebSocket();
});
afterEach(() => {
  ws.restore();
  vi.useRealTimers();
});

// ── Foxglove ────────────────────────────────────────────────────────────

async function foxgloveConnected(): Promise<{ client: FoxgloveClient; socket: MockWebSocket }> {
  const client = new FoxgloveClient();
  const promise = client.connect('ws://localhost:8765');
  const socket = ws.last();
  socket.simulateOpen('foxglove.sdk.v1');
  socket.simulateMessage(JSON.stringify({ op: 'serverInfo', name: '', capabilities: [] }));
  socket.simulateMessage(
    JSON.stringify({
      op: 'advertise',
      channels: [
        {
          id: CHANNEL,
          topic: TOPIC,
          encoding: 'json',
          schemaName: 'std_msgs/msg/String',
          schema: '',
        },
      ],
    }),
  );
  await promise;
  return { client, socket };
}

function foxgloveOps(socket: MockWebSocket, op: string): Record<string, unknown>[] {
  return socket.sentJson.filter((m) => m.op === op) as Record<string, unknown>[];
}

/** Heavy frames under sustained lag, past warm-up and the trip dwell. */
async function foxgloveTrip(socket: MockWebSocket, subscriptionId: number): Promise<void> {
  lag.ms = 300;
  await vi.advanceTimersByTimeAsync(600);
  for (let i = 0; i < 7; i++) {
    socket.simulateMessage(
      foxgloveMessageDataFrame(subscriptionId, BigInt(Date.now()) * 1_000_000n, HEAVY),
    );
    await vi.advanceTimersByTimeAsync(500);
  }
  lag.ms = 0;
}

function foxgloveSmallFrame(socket: MockWebSocket, subscriptionId: number): void {
  socket.simulateMessage(
    foxgloveMessageDataFrame(subscriptionId, BigInt(Date.now()) * 1_000_000n, SMALL),
  );
}

describe('Foxglove: breaker wiring', () => {
  it('a trip unsubscribes once, pauses delivery, logs, and tells listeners', async () => {
    const { client, socket } = await foxgloveConnected();
    const received: RosMessage[] = [];
    client.subscribe(TOPIC, (m) => received.push(m), { disableAdaptive: true });
    const subId = foxgloveOps(socket, 'subscribe')[0]!.subscriptions as Array<{ id: number }>;
    const id = subId[0]!.id;
    const heard: CircuitBreakerState[] = [];
    client.onBreakerStateChange(TOPIC, (s) => heard.push(s));
    const logs: string[] = [];
    client.onLog((l) => logs.push(l));

    await foxgloveTrip(socket, id);

    expect(client.getBreakerState(TOPIC)).toBe('tripped_auto');
    expect(heard).toEqual(['tripped_auto']);
    expect(foxgloveOps(socket, 'unsubscribe')).toEqual([
      { op: 'unsubscribe', subscriptionIds: [id] },
    ]);
    expect(logs.some((l) => l.includes(`[breaker] ${TOPIC} → tripped_auto`))).toBe(true);
    const retryAt = client.getBreakerNextRetryAt(TOPIC);
    expect(retryAt).not.toBeNull();
    // A 30 s cooldown, armed a few frames before foxgloveTrip returned.
    expect(retryAt! - Date.now()).toBeGreaterThan(27_000);
    expect(retryAt! - Date.now()).toBeLessThanOrEqual(30_000);

    // A frame already in flight when the trip happened is dropped.
    const before = received.length;
    foxgloveSmallFrame(socket, id);
    expect(received.length).toBe(before);
  });

  it('the cooldown re-subscribes with the same id and channel, and delivery resumes', async () => {
    const { client, socket } = await foxgloveConnected();
    const received: RosMessage[] = [];
    client.subscribe(TOPIC, (m) => received.push(m), { disableAdaptive: true });
    const id = (foxgloveOps(socket, 'subscribe')[0]!.subscriptions as Array<{ id: number }>)[0]!.id;
    const heard: CircuitBreakerState[] = [];
    client.onBreakerStateChange(TOPIC, (s) => heard.push(s));
    const logs: string[] = [];
    client.onLog((l) => logs.push(l));

    await foxgloveTrip(socket, id);
    await vi.advanceTimersByTimeAsync(31_000);

    expect(client.getBreakerState(TOPIC)).toBe('half_open');
    expect(heard).toEqual(['tripped_auto', 'half_open']);
    const subscribes = foxgloveOps(socket, 'subscribe');
    expect(subscribes).toHaveLength(2);
    expect(subscribes[1]).toEqual({
      op: 'subscribe',
      subscriptions: [{ id, channelId: CHANNEL }],
    });
    expect(logs.some((l) => l.includes(`[breaker] ${TOPIC} → half_open`))).toBe(true);
    expect(client.getBreakerNextRetryAt(TOPIC)).toBeNull();

    const before = received.length;
    foxgloveSmallFrame(socket, id);
    expect(received.length).toBe(before + 1);
  });

  it('ten healthy seconds in half_open close the breaker', async () => {
    const { client, socket } = await foxgloveConnected();
    client.subscribe(TOPIC, () => {}, { disableAdaptive: true });
    const id = (foxgloveOps(socket, 'subscribe')[0]!.subscriptions as Array<{ id: number }>)[0]!.id;
    const heard: CircuitBreakerState[] = [];
    client.onBreakerStateChange(TOPIC, (s) => heard.push(s));

    await foxgloveTrip(socket, id);
    await vi.advanceTimersByTimeAsync(31_000);
    for (let i = 0; i < 25; i++) {
      foxgloveSmallFrame(socket, id);
      await vi.advanceTimersByTimeAsync(500);
    }

    expect(client.getBreakerState(TOPIC)).toBe('closed');
    expect(heard).toEqual(['tripped_auto', 'half_open', 'closed']);
  });

  it('breakerDisable stops the auto-retry; breakerRetry re-subscribes', async () => {
    const { client, socket } = await foxgloveConnected();
    client.subscribe(TOPIC, () => {}, { disableAdaptive: true });
    const id = (foxgloveOps(socket, 'subscribe')[0]!.subscriptions as Array<{ id: number }>)[0]!.id;
    const heard: CircuitBreakerState[] = [];
    client.onBreakerStateChange(TOPIC, (s) => heard.push(s));

    await foxgloveTrip(socket, id);
    client.breakerDisable(TOPIC);
    expect(client.getBreakerState(TOPIC)).toBe('tripped_manual');
    expect(client.getBreakerNextRetryAt(TOPIC)).toBeNull();
    await vi.advanceTimersByTimeAsync(400_000);
    expect(foxgloveOps(socket, 'subscribe')).toHaveLength(1);

    client.breakerRetry(TOPIC);
    expect(client.getBreakerState(TOPIC)).toBe('half_open');
    expect(foxgloveOps(socket, 'subscribe')).toHaveLength(2);
    expect(heard).toEqual(['tripped_auto', 'tripped_manual', 'half_open']);
  });

  it('unsubscribing a tripped topic sends no second unsubscribe', async () => {
    const { client, socket } = await foxgloveConnected();
    const off = client.subscribe(TOPIC, () => {}, { disableAdaptive: true });
    const id = (foxgloveOps(socket, 'subscribe')[0]!.subscriptions as Array<{ id: number }>)[0]!.id;

    await foxgloveTrip(socket, id);
    off();

    expect(foxgloveOps(socket, 'unsubscribe')).toHaveLength(1);
    expect(client.getBreakerState(TOPIC)).toBe('closed');
  });

  it('a breaker listener survives an unsubscribe and hears the next subscription', async () => {
    const { client, socket } = await foxgloveConnected();
    const heard: CircuitBreakerState[] = [];
    client.onBreakerStateChange(TOPIC, (s) => heard.push(s));
    client.subscribe(TOPIC, () => {}, { disableAdaptive: true })();
    client.subscribe(TOPIC, () => {}, { disableAdaptive: true });
    const subscribes = foxgloveOps(socket, 'subscribe');
    const id = (subscribes[subscribes.length - 1]!.subscriptions as Array<{ id: number }>)[0]!.id;

    await foxgloveTrip(socket, id);

    expect(heard).toEqual(['tripped_auto']);
  });

  it('the cooldown timer does not outlive a disconnect', async () => {
    const { client, socket } = await foxgloveConnected();
    client.subscribe(TOPIC, () => {}, { disableAdaptive: true });
    const id = (foxgloveOps(socket, 'subscribe')[0]!.subscriptions as Array<{ id: number }>)[0]!.id;
    const heard: CircuitBreakerState[] = [];
    client.onBreakerStateChange(TOPIC, (s) => heard.push(s));

    await foxgloveTrip(socket, id);
    await disconnectUnderFakeTimers(client);
    await vi.advanceTimersByTimeAsync(31_000);

    expect(heard).toEqual(['tripped_auto']);
  });
});

// ── rosbridge ───────────────────────────────────────────────────────────

async function rosbridgeConnected(): Promise<{ client: RosbridgeClient; socket: MockWebSocket }> {
  const client = new RosbridgeClient();
  const promise = client.connect('ws://localhost:9090');
  const socket = ws.last();
  socket.simulateOpen();
  await promise;
  return { client, socket };
}

async function rosbridgeTrip(socket: MockWebSocket): Promise<void> {
  lag.ms = 300;
  await vi.advanceTimersByTimeAsync(600);
  for (let i = 0; i < 7; i++) {
    socket.simulateMessage(
      JSON.stringify({ op: 'publish', topic: TOPIC, msg: { filler: HEAVY_FILLER } }),
    );
    await vi.advanceTimersByTimeAsync(500);
  }
  lag.ms = 0;
}

// ── Listeners that act on the breaker from inside a transition ──────────

type Harness = {
  name: string;
  setup: () => Promise<{
    client: FoxgloveClient | RosbridgeClient;
    trip: () => Promise<void>;
    teardown: () => Promise<void>;
  }>;
};

const harnesses: Harness[] = [
  {
    name: 'Foxglove',
    setup: async () => {
      const { client, socket } = await foxgloveConnected();
      client.subscribe(TOPIC, () => {}, { disableAdaptive: true });
      const id = (foxgloveOps(socket, 'subscribe')[0]!.subscriptions as Array<{ id: number }>)[0]!
        .id;
      return {
        client,
        trip: () => foxgloveTrip(socket, id),
        teardown: () => disconnectUnderFakeTimers(client),
      };
    },
  },
  {
    name: 'rosbridge',
    setup: async () => {
      const { client, socket } = await rosbridgeConnected();
      client.subscribe(TOPIC, () => {}, {
        schemaName: 'sensor_msgs/msg/Image',
        disableAdaptive: true,
      });
      return {
        client,
        trip: () => rosbridgeTrip(socket),
        teardown: () => disconnectUnderFakeTimers(client),
      };
    },
  },
];

describe.each(harnesses)('$name: a breaker listener acting inside a transition', ({ setup }) => {
  it('a listener that retries on tripped_auto: a later listener hears both transitions, in order', async () => {
    const { client, trip, teardown } = await setup();
    const retried: CircuitBreakerState[] = [];
    client.onBreakerStateChange(TOPIC, (s) => {
      retried.push(s);
      if (s === 'tripped_auto') client.breakerRetry(TOPIC);
    });
    const heard: CircuitBreakerState[] = [];
    client.onBreakerStateChange(TOPIC, (s) => heard.push(s));

    await trip();

    expect(client.getBreakerState(TOPIC)).toBe('half_open');
    expect(heard).toEqual(['tripped_auto', 'half_open']);
    expect(retried).toEqual(['tripped_auto', 'half_open']);
    await teardown();
  });

  it('a listener that disables on tripped_auto: a later listener hears both transitions, in order', async () => {
    const { client, trip, teardown } = await setup();
    client.onBreakerStateChange(TOPIC, (s) => {
      if (s === 'tripped_auto') client.breakerDisable(TOPIC);
    });
    const heard: CircuitBreakerState[] = [];
    client.onBreakerStateChange(TOPIC, (s) => heard.push(s));

    await trip();

    expect(client.getBreakerState(TOPIC)).toBe('tripped_manual');
    expect(heard).toEqual(['tripped_auto', 'tripped_manual']);
    await teardown();
  });

  it('a listener that retries on tripped_manual: a later listener hears every transition, in order', async () => {
    const { client, trip, teardown } = await setup();
    client.onBreakerStateChange(TOPIC, (s) => {
      if (s === 'tripped_manual') client.breakerRetry(TOPIC);
    });
    const heard: CircuitBreakerState[] = [];
    client.onBreakerStateChange(TOPIC, (s) => heard.push(s));

    await trip();
    client.breakerDisable(TOPIC);

    expect(client.getBreakerState(TOPIC)).toBe('half_open');
    expect(heard).toEqual(['tripped_auto', 'tripped_manual', 'half_open']);
    await teardown();
  });

  it('a listener registered before the one that retries hears every transition, in order', async () => {
    const { client, trip, teardown } = await setup();
    const heard: CircuitBreakerState[] = [];
    client.onBreakerStateChange(TOPIC, (s) => heard.push(s));
    client.onBreakerStateChange(TOPIC, (s) => {
      if (s === 'tripped_auto') client.breakerRetry(TOPIC);
    });

    await trip();

    expect(heard).toEqual(['tripped_auto', 'half_open']);
    await teardown();
  });

  it('a log listener that retries on the tripped_auto line: breaker listeners and log lines both stay in order', async () => {
    const { client, trip, teardown } = await setup();
    const lines: string[] = [];
    client.onLog((l) => {
      if (l.includes(`${TOPIC} → tripped_auto`)) client.breakerRetry(TOPIC);
    });
    client.onLog((l) => {
      if (l.includes('[breaker]')) lines.push(l.slice(l.indexOf('[breaker]')));
    });
    const heard: CircuitBreakerState[] = [];
    client.onBreakerStateChange(TOPIC, (s) => heard.push(s));

    await trip();

    expect(client.getBreakerState(TOPIC)).toBe('half_open');
    expect(heard).toEqual(['tripped_auto', 'half_open']);
    expect(lines).toEqual([
      `[breaker] ${TOPIC} → tripped_auto (sustained overload)`,
      `[breaker] ${TOPIC} → half_open (re-subscribed)`,
    ]);
    await teardown();
  });

  it('a breaker listener that retries: the log lines stay in order', async () => {
    const { client, trip, teardown } = await setup();
    client.onBreakerStateChange(TOPIC, (s) => {
      if (s === 'tripped_auto') client.breakerRetry(TOPIC);
    });
    const lines: string[] = [];
    client.onLog((l) => {
      if (l.includes('[breaker]')) lines.push(l.slice(l.indexOf('[breaker]')));
    });

    await trip();

    expect(lines).toEqual([
      `[breaker] ${TOPIC} → tripped_auto (sustained overload)`,
      `[breaker] ${TOPIC} → half_open (re-subscribed)`,
    ]);
    await teardown();
  });

  it('getBreakerState reads the new state as soon as breakerRetry returns inside a listener', async () => {
    // The state and its side effects change at once; only the announcement
    // waits for the round in progress.
    const { client, trip, teardown } = await setup();
    let stateSeenAfterRetry: CircuitBreakerState | null = null;
    client.onBreakerStateChange(TOPIC, (s) => {
      if (s === 'tripped_auto') {
        client.breakerRetry(TOPIC);
        stateSeenAfterRetry = client.getBreakerState(TOPIC);
      }
    });

    await trip();

    expect(stateSeenAfterRetry).toBe('half_open');
    await teardown();
  });

  it('a retry inside tripped_auto leaves no stale cooldown to reopen a later trip early', async () => {
    const { client, trip, teardown } = await setup();
    let retried = false;
    client.onBreakerStateChange(TOPIC, (s) => {
      if (s === 'tripped_auto' && !retried) {
        retried = true;
        client.breakerRetry(TOPIC);
      }
    });

    await trip(); // trip 1: retried at once, now half_open
    expect(client.getBreakerState(TOPIC)).toBe('half_open');
    await trip(); // trip 2, about 4 s later: its cooldown is 60 s
    expect(client.getBreakerState(TOPIC)).toBe('tripped_auto');
    const retryAt = client.getBreakerNextRetryAt(TOPIC)!;
    expect(retryAt - Date.now()).toBeGreaterThan(55_000);

    // Trip 1's 30 s cooldown, if still armed, would reopen it here.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(client.getBreakerState(TOPIC)).toBe('tripped_auto');
    expect(client.getBreakerNextRetryAt(TOPIC)).toBe(retryAt);
    await teardown();
  });
});
