// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * Finding rosapi under a name prefix (ADR 0040): the client asks rosapi under
 * its usual name `/rosapi/...` first, and when the robot says that name does
 * not exist it tries `rosapi/...`, which rosbridge resolves against its own
 * namespace, and uses the name that answers for the rest of the connection.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { RosbridgeClient } from '../src/RosbridgeClient';
import type { DiscoveryState, ProtocolClientOptions } from '../src/types';
import {
  disconnectUnderFakeTimers,
  installMockWebSocket,
  withFakeTimers,
  type MockWebSocketHandle,
} from './_helpers/mock-websocket';

type Socket = ReturnType<MockWebSocketHandle['last']>;

/** What the robot does with a call under one of the two names. */
type Behaviour = 'answers' | 'missing' | 'silent';

const VALUES: Record<string, Record<string, unknown>> = {
  // The bridge's own topic, which names it for the endpoint lookup (ADR 0025).
  topics: { topics: ['/robot1/client_count'], types: ['std_msgs/msg/Int32'] },
  services: { services: ['/robot1/arm/home'] },
  get_time: { time: { sec: 1, nanosec: 0 } },
  get_param: { value: '1' },
  topics_and_raw_types: {
    topics: ['/robot1/chatter'],
    types: ['my_robot/msg/Mood'],
    typedefs_full_text: ['string mood'],
  },
  publishers: { publishers: ['/robot1/talker'] },
  subscribers: { subscribers: [] },
};

/**
 * A rosbridge that answers each `call_service` once, by how its rosapi treats
 * the usual name and the relative one. `usual` and `relative` can change
 * mid-test, as when rosapi starts late or dies.
 */
class Robot {
  readonly calls: string[] = [];
  /** Relative names an allow list lets through while it silences the rest. */
  readonly relativeListed = new Set<string>();
  private handled = 0;

  constructor(
    readonly socket: Socket,
    public usual: Behaviour,
    public relative: Behaviour,
  ) {}

  /** Answer everything sent so far, and what those answers make the client send. */
  async serve(): Promise<void> {
    for (;;) {
      const sent = this.socket.sentJson.filter((m) => m.op === 'call_service');
      const fresh = sent.slice(this.handled);
      if (fresh.length === 0) return;
      this.handled = sent.length;
      for (const call of fresh) this.answer(call.id as string, call.service as string);
      await vi.advanceTimersByTimeAsync(0);
    }
  }

  /** Let `ms` pass, answering at every 100 ms. */
  async run(ms: number): Promise<void> {
    await this.serve();
    for (let t = 0; t < ms; t += 100) {
      await vi.advanceTimersByTimeAsync(100);
      await this.serve();
    }
  }

  private answer(id: string, service: string): void {
    this.calls.push(service);
    const absolute = service.startsWith('/rosapi/');
    if (!absolute && !service.startsWith('rosapi/')) return;
    const name = service.slice(service.lastIndexOf('/') + 1);
    const listed = !absolute && this.relativeListed.has(name);
    const how = absolute ? this.usual : listed ? 'answers' : this.relative;
    if (how === 'silent') return;
    // rosbridge reports a missing service under the name it resolved.
    const resolved = absolute ? service : `/robot1/${service}`;
    const values = how === 'answers' ? VALUES[name] : undefined;
    this.socket.simulateMessage(
      JSON.stringify({
        op: 'service_response',
        id,
        service,
        result: values !== undefined,
        values: values ?? `Service ${resolved} does not exist`,
      }),
    );
  }
}

const HELPER_MISSING: DiscoveryState = {
  topics: { state: 'unavailable', reason: 'helper-missing' },
  services: { state: 'unavailable', reason: 'helper-missing' },
};
const AVAILABLE: DiscoveryState = {
  topics: { state: 'available' },
  services: { state: 'available' },
};

describe('RosbridgeClient finds rosapi under a name prefix (ADR 0040)', () => {
  let ws: MockWebSocketHandle;

  beforeEach(() => {
    ws = installMockWebSocket();
  });
  afterEach(() => {
    ws.restore();
  });

  async function connected(
    usual: Behaviour,
    relative: Behaviour,
    options: ProtocolClientOptions = {},
  ): Promise<{ client: RosbridgeClient; robot: Robot; seen: DiscoveryState[] }> {
    const client = new RosbridgeClient({ latencyProbeMs: 0, ...options });
    const seen: DiscoveryState[] = [];
    client.onDiscoveryStateChange((s) => seen.push(s));
    const p = client.connect('ws://localhost:9090');
    const socket = ws.last();
    socket.simulateOpen();
    await p;
    return { client, robot: new Robot(socket, usual, relative), seen };
  }

  it('lists the topics and services of a prefixed robot at connect, with no false alarm', async () => {
    await withFakeTimers(async () => {
      const { client, robot, seen } = await connected('missing', 'answers');
      await robot.serve();

      expect(client.getAvailableServices().map((s) => s.name)).toEqual(['/robot1/arm/home']);
      expect(client.getDiscoveryState()).toEqual(AVAILABLE);
      // Both refused reads share one trial.
      expect(robot.calls.filter((c) => c === 'rosapi/get_time')).toHaveLength(1);

      await robot.run(10_000);
      expect(client.getDiscoveryState()).toEqual(AVAILABLE);
      expect(seen.some((s) => s.topics.state === 'unavailable')).toBe(false);
      await disconnectUnderFakeTimers(client);
    });
  });

  it('asks an ordinary robot nothing under the relative name', async () => {
    await withFakeTimers(async () => {
      const { client, robot } = await connected('answers', 'answers', { latencyProbeMs: 1_000 });
      await robot.run(65_000);

      expect(robot.calls.length).toBeGreaterThan(5);
      expect(robot.calls.filter((c) => !c.startsWith('/rosapi/'))).toEqual([]);
      await disconnectUnderFakeTimers(client);
    });
  });

  it('uses the name found for every later call of its own, the teardown fence included', async () => {
    await withFakeTimers(async () => {
      const { client, robot } = await connected('missing', 'answers', {
        latencyProbeMs: 1_000,
        readTopicEndpoints: true,
      });
      await robot.serve();
      const before = robot.calls.length;

      const topics = client.getAvailableTopics();
      await robot.run(100);
      expect((await topics).map((t) => t.topic)).toEqual(['/robot1/client_count']);
      const nodes = client.getParameterNodes();
      await robot.run(100);
      await nodes;
      const definition = client.getSchemaDefinition('my_robot/msg/Mood');
      await robot.run(100);
      expect(await definition).not.toBeNull();
      const endpoints = client.getTopicEndpoints();
      await robot.run(100);
      await endpoints;
      await robot.run(31_000);

      const beforeClose = robot.calls.length;
      const closing = client.disconnect();
      await robot.run(100);
      await closing;

      const after = robot.calls.slice(before);
      expect(after.filter((c) => c.startsWith('/rosapi/'))).toEqual([]);
      expect([...new Set(after)].sort()).toEqual([
        'rosapi/get_time',
        'rosapi/publishers',
        'rosapi/services',
        'rosapi/subscribers',
        'rosapi/topics',
        'rosapi/topics_and_raw_types',
      ]);
      expect(robot.calls.slice(beforeClose)).toEqual(['rosapi/get_time']);
    });
  });

  it('finds a prefixed rosapi that starts after the bridge, on the next refused read', async () => {
    await withFakeTimers(async () => {
      const { client, robot } = await connected('missing', 'missing');
      await robot.run(5_000);
      expect(client.getDiscoveryState()).toEqual(HELPER_MISSING);

      robot.relative = 'answers';
      await robot.run(31_000);

      expect(client.getDiscoveryState()).toEqual(AVAILABLE);
      await disconnectUnderFakeTimers(client);
    });
  });

  it('marks the lists helper-missing when both names refuse, as soon as for one name', async () => {
    await withFakeTimers(async () => {
      const { client, robot } = await connected('missing', 'missing');
      await robot.run(1_900);
      expect(client.getDiscoveryState().services).toEqual({ state: 'unknown' });
      await robot.run(200);
      expect(client.getDiscoveryState()).toEqual(HELPER_MISSING);
      await disconnectUnderFakeTimers(client);
    });
  });

  it('is not held back by a relative name that an allow list silences', async () => {
    await withFakeTimers(async () => {
      const { client, robot } = await connected('missing', 'silent');
      await robot.run(2_100);
      expect(client.getDiscoveryState()).toEqual(HELPER_MISSING);
      await disconnectUnderFakeTimers(client);
    });
  });

  it('rejects a read with the refusal once a silent trial has run out', async () => {
    await withFakeTimers(async () => {
      const { client, robot } = await connected('missing', 'silent', { discoveryRefreshMs: 0 });
      await robot.run(30_000);
      const outcome = client.getParameterNodes().then(
        () => 'resolved',
        (e: unknown) => String((e as { reason?: string }).reason),
      );
      await robot.run(5_100);
      expect(await outcome).toBe('discovery-unavailable');
      await disconnectUnderFakeTimers(client);
    });
  });

  it('marks a found rosapi gone when it dies, on two refusals of the name found', async () => {
    await withFakeTimers(async () => {
      const { client, robot } = await connected('missing', 'answers', {
        discoveryRefreshMs: 1_000,
      });
      await robot.serve();
      expect(client.getDiscoveryState()).toEqual(AVAILABLE);

      const before = robot.calls.length;
      robot.relative = 'missing';
      await robot.run(4_000);

      expect(client.getDiscoveryState()).toEqual(HELPER_MISSING);
      expect(robot.calls.slice(before).filter((c) => c.startsWith('/rosapi/'))).toEqual([]);

      robot.relative = 'answers';
      await robot.run(1_100);
      expect(client.getDiscoveryState()).toEqual(AVAILABLE);
      await disconnectUnderFakeTimers(client);
    });
  });

  it("sends the app's own /rosapi/ call as written, and its refusal raises no alarm", async () => {
    await withFakeTimers(async () => {
      const { client, robot, seen } = await connected('missing', 'answers', {
        discoveryRefreshMs: 0,
      });
      await robot.serve();
      const before = robot.calls.length;

      const outcome = client.callService('/rosapi/topics', {}).then(
        () => 'resolved',
        (e: Error) => e.message,
      );
      await robot.run(4_000);

      expect(await outcome).toBe('Service /rosapi/topics does not exist');
      // As written, then only the confirming ask (ADR 0034), under the name found.
      expect(robot.calls.slice(before)).toEqual(['/rosapi/topics', 'rosapi/get_time']);
      expect(seen.some((s) => s.topics.state === 'unavailable')).toBe(false);
      await disconnectUnderFakeTimers(client);
    });
  });

  it('starts afresh on a new connection', async () => {
    await withFakeTimers(async () => {
      const { client, robot } = await connected('missing', 'answers');
      await robot.serve();
      await disconnectUnderFakeTimers(client);

      const p = client.connect('ws://localhost:9090');
      const socket = ws.last();
      socket.simulateOpen();
      await p;
      const other = new Robot(socket, 'answers', 'silent');
      await other.serve();

      expect(client.getDiscoveryState()).toEqual(AVAILABLE);
      expect(other.calls.filter((c) => !c.startsWith('/rosapi/'))).toEqual([]);
      await disconnectUnderFakeTimers(client);
    });
  });

  it('keeps the latency probe on when its first call is what finds the name', async () => {
    await withFakeTimers(async () => {
      const logs: string[] = [];
      const { client, robot } = await connected('silent', 'answers', {
        latencyProbeMs: 40_000,
        discoveryRefreshMs: 0,
      });
      client.onLog((l) => logs.push(l));
      // The connect's reads get no answer; then the usual name starts refusing.
      await robot.run(39_000);
      robot.usual = 'missing';
      const before = robot.calls.length;
      await robot.run(82_000);

      // Refused once under the usual name, which stops it; the trial that
      // refusal started finds the name, and the probe goes on under it.
      expect(robot.calls.slice(before).filter((c) => c.endsWith('get_time'))).toEqual([
        '/rosapi/get_time',
        'rosapi/get_time', // the trial
        'rosapi/get_time', // the probe, one interval later
        'rosapi/get_time',
      ]);
      const found = 'rosapi answers as "rosapi/get_time", not under "/rosapi/"; using that name.';
      expect(logs.filter((l) => l.endsWith(found))).toHaveLength(1);
      await disconnectUnderFakeTimers(client);
    });
  });

  it('sends no trial and no repeated read while a disconnect waits for its fence', async () => {
    await withFakeTimers(async () => {
      const { client, robot } = await connected('missing', 'answers');
      const socket = robot.socket;
      // Nothing answered yet: the connect's reads are refused during the wait.
      const closing = client.disconnect();
      await robot.serve();
      await vi.advanceTimersByTimeAsync(3_000);
      await closing;

      const names = socket.sentJson.filter((m) => m.op === 'call_service').map((m) => m.service);
      expect(names.filter((n) => String(n).startsWith('rosapi/'))).toEqual([]);
      expect(names.filter((n) => n === '/rosapi/get_time')).toHaveLength(1);
    });
  });

  it('reads both lists as soon as a trial finds rosapi, with the refresh off', async () => {
    await withFakeTimers(async () => {
      const { client, robot } = await connected('missing', 'missing', { discoveryRefreshMs: 0 });
      // rosapi comes up just before the confirming ask, whose refusal under the
      // usual name starts the trial that finds it: no list read waits by then.
      await robot.run(1_900);
      // The topics retries end; only the confirming ask is left to ask.
      robot.relative = 'answers';
      await robot.run(1_000);

      expect(client.getDiscoveryState()).toEqual(AVAILABLE);
      expect(client.getAvailableServices().map((s) => s.name)).toEqual(['/robot1/arm/home']);
      await disconnectUnderFakeTimers(client);
    });
  });

  it("keeps a read inside the caller's timeoutMs when the trial gets no reply", async () => {
    await withFakeTimers(async () => {
      const { client, robot } = await connected('missing', 'silent', { discoveryRefreshMs: 0 });
      await robot.run(30_000);
      let outcome = 'pending';
      client.getParameterNodes({ timeoutMs: 500 }).then(
        () => (outcome = 'resolved'),
        (e: unknown) => (outcome = String((e as { reason?: string }).reason)),
      );
      await robot.run(600);

      expect(outcome).toBe('discovery-unavailable');
      await disconnectUnderFakeTimers(client);
    });
  });

  it('repeats a read although the device clock jumps ahead of its timeoutMs meanwhile', async () => {
    await withFakeTimers(async () => {
      const { client, robot } = await connected('missing', 'answers');
      const read = client.getParameterNodes({ timeoutMs: 5_000 }).then(
        () => 'resolved',
        (e: unknown) => String(e),
      );
      vi.setSystemTime(Date.now() + 10_000); // a phone syncing its time
      await robot.run(600);

      expect(await Promise.race([read, Promise.resolve('pending')])).toBe('resolved');
      await disconnectUnderFakeTimers(client);
    });
  });

  it("keeps a read inside the caller's timeoutMs when the device clock jumps back", async () => {
    await withFakeTimers(async () => {
      const { client, robot } = await connected('missing', 'silent', { discoveryRefreshMs: 0 });
      await robot.run(30_000);
      let outcome = 'pending';
      client.getParameterNodes({ timeoutMs: 500 }).then(
        () => (outcome = 'resolved'),
        (e: unknown) => (outcome = String((e as { reason?: string }).reason)),
      );
      vi.setSystemTime(Date.now() - 10_000);
      await robot.run(600);

      expect(outcome).toBe('discovery-unavailable');
      await disconnectUnderFakeTimers(client);
    });
  });

  it("never takes its name from the app's own relative call", async () => {
    await withFakeTimers(async () => {
      // An ordinary robot whose allow list names one relative rosapi service.
      const { client, robot } = await connected('answers', 'silent');
      robot.relativeListed.add('get_param');
      const socket = robot.socket;
      const call = client.callService('rosapi/get_param', { name: '/a:b' });
      // Answered before the connect's own reads are.
      const sent = socket.sentJson.find((m) => m.service === 'rosapi/get_param');
      socket.simulateMessage(
        JSON.stringify({ op: 'service_response', id: sent!.id, result: true, values: {} }),
      );
      await call;
      await robot.run(31_000);

      const own = robot.calls.filter((c) => c !== 'rosapi/get_param');
      expect(own.length).toBeGreaterThan(2);
      expect(own.filter((c) => !c.startsWith('/rosapi/'))).toEqual([]);
      await disconnectUnderFakeTimers(client);
    });
  });

  it('still retries the topics read every 600 ms where an allow list silences the trial', async () => {
    await withFakeTimers(async () => {
      const { client, robot } = await connected('missing', 'silent', { discoveryRefreshMs: 0 });
      await robot.run(300);
      robot.usual = 'answers'; // rosapi came up just after the client connected
      await robot.run(700);

      expect(client.getDiscoveryState().topics).toEqual({ state: 'available' });
      await disconnectUnderFakeTimers(client);
    });
  });

  it('repeats a waiting read as soon as the usual name answers another call', async () => {
    await withFakeTimers(async () => {
      const { client, robot } = await connected('missing', 'silent', { discoveryRefreshMs: 0 });
      let outcome = 'pending';
      client.getParameterNodes().then(
        () => (outcome = 'resolved'),
        (e: Error) => (outcome = e.message),
      );
      await robot.run(300);
      robot.usual = 'answers';
      const call = client.callService('/rosapi/get_time', {});
      await robot.run(200);
      await call;

      expect(outcome).toBe('resolved');
      await disconnectUnderFakeTimers(client);
    });
  });

  it('rejects a read still waiting for the trial when the connection drops', async () => {
    await withFakeTimers(async () => {
      const { client, robot } = await connected('missing', 'silent', {
        discoveryRefreshMs: 0,
        reconnect: { maxAttempts: 0 },
      });
      const outcome = client.getParameterNodes().then(
        () => 'resolved',
        (e: Error) => e.message,
      );
      await robot.serve();
      robot.socket.simulateClose(1006, 'gone');
      await vi.advanceTimersByTimeAsync(0);

      expect(await outcome).toBe('Connection closed');
    });
  });
});
