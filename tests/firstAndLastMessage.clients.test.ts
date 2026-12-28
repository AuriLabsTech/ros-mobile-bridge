// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * A topic's first message and the last one before a teardown both arrive, on
 * both bridge clients, and no command is taken once `disconnect()` was called.
 *
 * A robot's best-effort subscribers miss what a new publisher sends before
 * they have found it, and `foxglove_bridge` can drop a message that a close
 * or an unadvertise follows too closely (14 and 8 of 200 stops lost, measured
 * on a real bridge). The mock socket shows the order and the timing of what
 * the client writes; the losses themselves need a real bridge.
 *
 * The mock ignores every send after `close()`, so a frame in `sentMessages`
 * went out before the close.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { FoxgloveClient } from '../src/FoxgloveClient';
import { RosbridgeClient } from '../src/RosbridgeClient';
import type { ActionGoalError } from '../src/errors';
import {
  findSentServiceCallRequest,
  installMockWebSocket,
  type MockWebSocketHandle,
  type MockWebSocket,
} from './_helpers/mock-websocket';

const TWIST = 'geometry_msgs/msg/Twist';
const STAMPED = 'geometry_msgs/msg/TwistStamped';
const MOVE = { linear: { x: 0.5 } };
const ZERO = { linear: { x: 0 } };
const WAIT_MS = 150;
const QUIET_MS = 20;
const LIMIT_MS = 2_000;
const LINGER_MS = 1_000;

let ws: MockWebSocketHandle;

beforeEach(() => {
  ws = installMockWebSocket();
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  ws.restore();
});

const tick = (ms = 0): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);
const isOpen = (socket: MockWebSocket): boolean => socket.readyState === 1;

describe('FoxgloveClient', () => {
  async function connected(
    capabilities = ['clientPublish', 'parameters', 'services'],
    services: unknown[] | null = [],
  ): Promise<{ client: FoxgloveClient; socket: MockWebSocket; logs: string[] }> {
    const client = new FoxgloveClient({ logger: { log() {}, warn() {}, error() {} } });
    const logs: string[] = [];
    client.onLog((line) => logs.push(line));
    const promise = client.connect('ws://localhost:8765');
    const socket = ws.last();
    socket.simulateOpen('foxglove.websocket.v1');
    socket.simulateMessage(JSON.stringify({ op: 'serverInfo', name: 'm', capabilities }));
    socket.simulateMessage(JSON.stringify({ op: 'advertise', channels: [] }));
    if (services) socket.simulateMessage(JSON.stringify({ op: 'advertiseServices', services }));
    await promise;
    logs.length = 0;
    return { client, socket, logs };
  }

  /** What the client sent, in order: message payloads, and the ops of JSON frames. */
  function sent(socket: MockWebSocket): unknown[] {
    return socket.sentMessages.flatMap((m): unknown[] => {
      if (typeof m === 'string') return [(JSON.parse(m) as { op: string }).op];
      if (new DataView(m).getUint8(0) !== 0x01) return ['service call'];
      return [JSON.parse(new TextDecoder().decode(new Uint8Array(m, 5)))];
    });
  }

  function questions(socket: MockWebSocket): Array<Record<string, unknown>> {
    return socket.sentJson.filter((m) => m.op === 'setParameters');
  }

  /** Answer the newest question as `foxglove_bridge` does. */
  async function answer(socket: MockWebSocket, parameters: unknown[] = []): Promise<void> {
    const id = questions(socket).at(-1)?.id;
    if (id === undefined) throw new Error('no question on the wire');
    socket.simulateMessage(JSON.stringify({ op: 'parameterValues', parameters, id }));
    await tick();
  }

  /** A topic announced long enough ago to be past its first-message wait. */
  async function drive(client: FoxgloveClient, topic = '/cmd_vel'): Promise<void> {
    client.publish(topic, TWIST, MOVE);
    await tick(WAIT_MS);
  }

  describe('first message', () => {
    it('counts the wait from ensureAdvertised(), and does not skip it', async () => {
      const { client, socket } = await connected();
      client.ensureAdvertised('/cmd_vel', TWIST);
      await tick(100);
      client.publish('/cmd_vel', TWIST, ZERO, { priority: 'control' });
      await tick(WAIT_MS - 101);
      expect(sent(socket)).toEqual(['advertise']);
      await tick(1);
      expect(sent(socket)).toEqual(['advertise', ZERO]);
    });

    it('has no wait on a topic announced earlier than that', async () => {
      const { client, socket } = await connected();
      client.ensureAdvertised('/cmd_vel', TWIST);
      await tick(WAIT_MS);
      client.publish('/cmd_vel', TWIST, ZERO);
      expect(sent(socket)).toEqual(['advertise', ZERO]);
    });
  });

  describe('disconnect()', () => {
    it('asks behind the stop and closes 20 ms after the first answer', async () => {
      const { client, socket } = await connected();
      await drive(client);
      client.publish('/cmd_vel', TWIST, ZERO, { priority: 'control' });
      const done = client.disconnect();
      expect(sent(socket)).toEqual(['advertise', MOVE, ZERO, 'setParameters']);
      expect(questions(socket)[0]).toMatchObject({ parameters: [] });

      await tick(500);
      expect(isOpen(socket)).toBe(true);
      await answer(socket);
      await tick(QUIET_MS - 1);
      expect(isOpen(socket)).toBe(true);
      expect(client.isConnected).toBe(true);
      await tick(1);
      await done;
      expect(isOpen(socket)).toBe(false);
      expect(client.isConnected).toBe(false);
    });

    it('closes on answers alone, with no timer running (a paused app)', async () => {
      const { client, socket } = await connected();
      await drive(client);
      client.publish('/arm', TWIST, ZERO);
      void client.disconnect();
      vi.setSystemTime(Date.now() + WAIT_MS);
      await answer(socket);
      expect(sent(socket).at(-2)).toEqual(ZERO);
      await answer(socket);
      expect(isOpen(socket)).toBe(true);
      vi.setSystemTime(Date.now() + QUIET_MS);
      await answer(socket);
      expect(isOpen(socket)).toBe(false);
    });

    it('announces and sends a waiting message of a new type on answers alone too', async () => {
      const { client, socket } = await connected();
      await drive(client);
      client.publish('/cmd_vel', STAMPED, ZERO);
      void client.disconnect();
      // Two waits ask at once here, the type change's and the close's.
      const answered = new Set<unknown>();
      const answerAll = async (): Promise<void> => {
        for (const { id } of questions(socket).filter((q) => !answered.has(q.id))) {
          answered.add(id);
          socket.simulateMessage(JSON.stringify({ op: 'parameterValues', parameters: [], id }));
        }
        await tick();
      };
      await answerAll();
      expect(sent(socket)).not.toContain('unadvertise');
      vi.setSystemTime(Date.now() + QUIET_MS);
      await answerAll();
      expect(sent(socket)).toContain('unadvertise');
      vi.setSystemTime(Date.now() + 100);
      await answerAll();
      expect(sent(socket).filter((m) => m === 'advertise')).toHaveLength(2);
      vi.setSystemTime(Date.now() + WAIT_MS);
      await answerAll();
      expect(sent(socket)).toContainEqual(ZERO);
    });

    it('closes 2 s after the last write when nothing answers', async () => {
      const { client, socket } = await connected();
      const done = client.disconnect();
      await tick(LIMIT_MS - 1);
      expect(isOpen(socket)).toBe(true);
      await tick(1);
      await done;
      expect(isOpen(socket)).toBe(false);
    });

    it('never asks a server without the parameters capability: 20 ms, then the close', async () => {
      const { client, socket } = await connected(['clientPublish']);
      const done = client.disconnect();
      await tick(QUIET_MS - 1);
      expect(isOpen(socket)).toBe(true);
      await tick(1);
      await done;
      expect(questions(socket)).toEqual([]);
      expect(isOpen(socket)).toBe(false);
    });

    it('asks a bridge that answers with parameters only once, and finishes on the timers', async () => {
      const { client, socket } = await connected();
      client.publish('/cmd_vel', TWIST, ZERO);
      const done = client.disconnect();
      await answer(socket, [{ name: '/node.a', value: 1 }]);
      await tick(WAIT_MS);
      expect(sent(socket)).toContainEqual(ZERO);
      await tick(QUIET_MS);
      await done;
      expect(questions(socket)).toHaveLength(1);
      expect(isOpen(socket)).toBe(false);
    });

    it('sends what was published before it, in order, though it takes nothing new', async () => {
      const { client, socket } = await connected();
      client.publish('/cmd_vel', TWIST, MOVE);
      client.publish('/cmd_vel', TWIST, ZERO, { priority: 'control' });
      void client.disconnect();
      client.publish('/cmd_vel', TWIST, { linear: { x: 9 } });
      client.publish('/late', TWIST, MOVE);
      client.ensureAdvertised('/later', TWIST);
      await tick(WAIT_MS);
      expect(sent(socket).filter((m) => m !== 'setParameters')).toEqual(['advertise', MOVE, ZERO]);
    });

    it('refuses calls and goals from the call on, as when not connected', async () => {
      const service = { id: 1, name: '/reset', type: 'std_srvs/srv/Trigger' };
      const { client, socket } = await connected(undefined, [service]);
      void client.disconnect();
      await expect(client.callService('/reset', {})).rejects.toThrow('Not connected');
      expect(() => client.sendActionGoal('/dock', 'a/action/Dock', {})).toThrow('Not connected');
      await expect(client.getParameters('/n', ['a'])).rejects.toThrow('Not connected');
      expect(findSentServiceCallRequest(socket)).toBeNull();
    });

    it('does not send a call or a goal that was waiting for the first service list', async () => {
      const { client, socket } = await connected(undefined, null);
      const call = client.callService('/reset', {}).catch((e: Error) => e.message);
      const goal = client.sendActionGoal('/dock', 'a/action/Dock', {});
      const end = goal.outcome.catch((e: ActionGoalError) => e.reason);
      void client.disconnect();
      const services = [
        { id: 1, name: '/reset', type: 'std_srvs/srv/Trigger' },
        { id: 2, name: '/dock/_action/send_goal', type: 'a/action/Dock_SendGoal' },
      ];
      socket.simulateMessage(JSON.stringify({ op: 'advertiseServices', services }));
      expect(await call).toBe('Not connected');
      expect(await end).toBe('disconnected');
      expect(findSentServiceCallRequest(socket)).toBeNull();
    });

    it("a goal's cancel() sends nothing, logs one line and does not throw", async () => {
      const services = ['send_goal', 'get_result', 'cancel_goal'].map((leg, i) => ({
        id: i + 1,
        name: `/dock/_action/${leg}`,
        type: 'action_msgs/srv/CancelGoal',
      }));
      const { client, socket, logs } = await connected(undefined, services);
      const goal = client.sendActionGoal('/dock', 'a/action/Dock', {});
      const end = goal.outcome.catch((e: ActionGoalError) => e.reason);
      const before = socket.sentBinary.length;
      logs.length = 0;
      const done = client.disconnect();
      expect(() => goal.cancel()).not.toThrow();
      await tick();
      expect(socket.sentBinary).toHaveLength(before);
      expect(logs.filter((line) => line.includes('/dock'))).toHaveLength(1);
      await tick(LIMIT_MS);
      await done;
      expect(await end).toBe('disconnected');
    });

    it('a second call joins the first and does not ask again', async () => {
      const { client, socket } = await connected();
      const both = Promise.all([client.disconnect(), client.disconnect()]);
      expect(questions(socket)).toHaveLength(1);
      await answer(socket);
      await tick(QUIET_MS);
      await both;
      expect(isOpen(socket)).toBe(false);
    });

    it('a socket lost during the wait ends it at once', async () => {
      const { client, socket } = await connected();
      client.publish('/cmd_vel', TWIST, ZERO);
      const services: number[] = [];
      const done = client.disconnect();
      client.onServicesChange((list) => services.push(list.length));
      services.length = 0; // the call at registration
      socket.simulateClose(1006, 'lost');
      await done;
      expect(client.isConnected).toBe(false);
      expect(services).toEqual([0]);
    });

    it('an overdue first message leaves ahead of the question when timers are paused', async () => {
      const { client, socket } = await connected();
      client.publish('/cmd_vel', TWIST, ZERO);
      vi.setSystemTime(Date.now() + 60_000);
      void client.disconnect();
      expect(sent(socket)).toEqual(['advertise', ZERO, 'setParameters']);
    });

    it('a waiting message still goes out beside a control one that cannot be encoded', async () => {
      const { client, socket } = await connected();
      client.ensureAdvertised('/bad', TWIST);
      await tick(WAIT_MS);
      client.publish('/cmd_vel', TWIST, ZERO);
      client.publish('/bad', TWIST, { bad: 1n }, { priority: 'control' });
      const done = client.disconnect();
      await tick(WAIT_MS + LIMIT_MS);
      await done;
      expect(sent(socket)).toContainEqual(ZERO);
    });

    it('a listener that disconnects while subscriptions activate stops the rest', async () => {
      const { client, socket } = await connected();
      client.subscribe('/a', () => {});
      client.subscribe('/b', () => {});
      const lists: number[] = [];
      client.onTopicsChange((topics) => lists.push(topics.length));
      client.onLog((line) => {
        if (line.includes('activated')) void client.disconnect();
      });
      const channels = ['/a', '/b'].map((topic, i) => ({
        id: i + 1,
        topic,
        encoding: 'json',
        schemaName: 'std_msgs/msg/String',
        schema: '',
      }));
      socket.simulateMessage(JSON.stringify({ op: 'advertise', channels }));
      expect(sent(socket).filter((op) => op === 'subscribe')).toHaveLength(1);
      expect(lists).toEqual([]);
    });

    it('a topic the bridge withdraws during the wait reaches no topics listener', async () => {
      const { client, socket } = await connected();
      const channel = { id: 7, topic: '/a', encoding: 'cdr', schemaName: TWIST, schema: '' };
      socket.simulateMessage(JSON.stringify({ op: 'advertise', channels: [channel] }));
      const lists: number[] = [];
      client.onTopicsChange((topics) => lists.push(topics.length));
      void client.disconnect();
      socket.simulateMessage(JSON.stringify({ op: 'unadvertise', channelIds: [7] }));
      expect(lists).toEqual([]);
    });
  });

  describe('a topic that changes type', () => {
    const SPEED = { twist: { linear: { x: 0.3 } } };
    const GAP_MS = 100;
    const withoutQuestions = (socket: MockWebSocket): unknown[] =>
      sent(socket).filter((frame) => frame !== 'setParameters');

    it('leaves the old channel up until 20 ms after the bridge answers', async () => {
      const { client, socket } = await connected();
      await drive(client);
      client.publish('/cmd_vel', TWIST, ZERO, { priority: 'control' });
      client.publish('/cmd_vel', STAMPED, SPEED);
      expect(sent(socket)).toEqual(['advertise', MOVE, ZERO, 'setParameters']);
      await tick(500);
      expect(withoutQuestions(socket)).toEqual(['advertise', MOVE, ZERO]);
      await answer(socket);
      await tick(QUIET_MS - 1);
      expect(withoutQuestions(socket)).toEqual(['advertise', MOVE, ZERO]);
      await tick(1);
      expect(withoutQuestions(socket)).toEqual(['advertise', MOVE, ZERO, 'unadvertise']);
      await tick(GAP_MS);
      expect(withoutQuestions(socket).slice(4)).toEqual(['advertise']);
      await tick(WAIT_MS);
      expect(withoutQuestions(socket).slice(4)).toEqual(['advertise', SPEED]);
    });

    it('goes on after 2 s when nothing answers, and after 20 ms where nothing can be asked', async () => {
      for (const [capabilities, ms] of [
        [undefined, LIMIT_MS],
        [['clientPublish'], QUIET_MS],
      ] as const) {
        const { client, socket } = await connected(capabilities && [...capabilities]);
        await drive(client);
        client.publish('/cmd_vel', STAMPED, SPEED);
        await tick(ms - 1);
        expect(withoutQuestions(socket)).toEqual(['advertise', MOVE]);
        await tick(1);
        expect(withoutQuestions(socket)).toEqual(['advertise', MOVE, 'unadvertise']);
      }
    });

    it('a disconnect() meanwhile still sends what waits in the new type', async () => {
      const { client, socket } = await connected();
      await drive(client);
      client.publish('/cmd_vel', STAMPED, SPEED);
      void client.disconnect();
      for (let i = 0; i < 60 && isOpen(socket); i++) {
        for (const { id } of questions(socket)) {
          socket.simulateMessage(JSON.stringify({ op: 'parameterValues', parameters: [], id }));
        }
        await tick(10);
      }
      expect(isOpen(socket)).toBe(false);
      expect(withoutQuestions(socket)).toEqual([
        'advertise',
        MOVE,
        'unadvertise',
        'advertise',
        SPEED,
        'unadvertise',
      ]);
    });

    it('a third type meanwhile writes the frames in order', async () => {
      const { client, socket } = await connected(['clientPublish']);
      await drive(client);
      client.publish('/cmd_vel', STAMPED, SPEED);
      client.publish('/cmd_vel', 'std_msgs/msg/String', { data: 'x' });
      await tick(QUIET_MS + GAP_MS + WAIT_MS);
      expect(sent(socket)).toEqual([
        'advertise',
        MOVE,
        'unadvertise',
        'advertise',
        SPEED,
        'unadvertise',
        'advertise',
        { data: 'x' },
      ]);
    });

    it('an unadvertise() of the new type meanwhile leaves only the old teardown', async () => {
      const { client, socket } = await connected();
      const channel = { id: 7, topic: '/cmd_vel', encoding: 'cdr', schemaName: TWIST, schema: '' };
      socket.simulateMessage(JSON.stringify({ op: 'advertise', channels: [channel] }));
      await drive(client);
      client.ensureAdvertised('/cmd_vel', STAMPED);
      client.unadvertise('/cmd_vel');
      // Still this client's at the bridge until that teardown is written.
      expect((await client.getAvailableTopics())[0]?.source).toBe('app');
      await answer(socket);
      await tick(5_000);
      expect(withoutQuestions(socket)).toEqual(['advertise', MOVE, 'unadvertise']);
      expect((await client.getAvailableTopics())[0]?.source).toBe('robot');
    });

    it('a link lost meanwhile leaves nothing for the next connection', async () => {
      const { client, socket } = await connected();
      await drive(client);
      client.publish('/cmd_vel', STAMPED, SPEED);
      void client.disconnect();
      socket.simulateClose();
      await tick();
      const again = client.connect('ws://localhost:8765');
      await tick();
      const next = ws.last();
      next.simulateOpen('foxglove.websocket.v1');
      next.simulateMessage(
        JSON.stringify({ op: 'serverInfo', name: 'm', capabilities: ['clientPublish'] }),
      );
      next.simulateMessage(JSON.stringify({ op: 'advertise', channels: [] }));
      await again;
      client.publish('/cmd_vel', TWIST, ZERO);
      await tick(5_000);
      expect(withoutQuestions(next)).toEqual(['advertise', ZERO]);
    });
  });

  describe('unadvertise()', () => {
    it('keeps the topic one more second, and it stays the app’s own meanwhile', async () => {
      const { client, socket } = await connected();
      const channel = { id: 7, topic: '/cmd_vel', encoding: 'cdr', schemaName: TWIST, schema: '' };
      socket.simulateMessage(JSON.stringify({ op: 'advertise', channels: [channel] }));
      await drive(client);
      client.publish('/cmd_vel', TWIST, ZERO, { priority: 'control' });
      client.unadvertise('/cmd_vel');
      await tick(LINGER_MS - 1);
      expect(sent(socket)).toEqual(['advertise', MOVE, ZERO]);
      expect((await client.getAvailableTopics())[0]?.source).toBe('app');
      await tick(1);
      expect(sent(socket)).toEqual(['advertise', MOVE, ZERO, 'unadvertise']);
      expect((await client.getAvailableTopics())[0]?.source).toBe('robot');
    });

    it('lets a waiting first message go out in its time, then keeps the topic a second', async () => {
      const { client, socket } = await connected();
      client.publish('/cmd_vel', TWIST, ZERO);
      client.unadvertise('/cmd_vel');
      expect(sent(socket)).toEqual(['advertise']);
      await tick(WAIT_MS);
      expect(sent(socket)).toEqual(['advertise', ZERO]);
      await tick(LINGER_MS - 1);
      expect(sent(socket)).toEqual(['advertise', ZERO]);
      await tick(1);
      expect(sent(socket)).toEqual(['advertise', ZERO, 'unadvertise']);
    });

    it.each(['publish', 'ensureAdvertised'] as const)(
      'a %s of the same type within that second takes the topic back',
      async (how) => {
        const { client, socket } = await connected();
        await drive(client);
        client.unadvertise('/cmd_vel');
        await tick(500);
        if (how === 'publish') client.publish('/cmd_vel', TWIST, ZERO);
        else client.ensureAdvertised('/cmd_vel', TWIST);
        await tick(5_000);
        expect(sent(socket)).toEqual(
          how === 'publish' ? ['advertise', MOVE, ZERO] : ['advertise', MOVE],
        );
      },
    );

    it('a publish behind a message still waiting takes the topic back as well', async () => {
      const { client, socket } = await connected();
      client.publish('/cmd_vel', TWIST, MOVE);
      client.unadvertise('/cmd_vel');
      client.publish('/cmd_vel', TWIST, ZERO);
      await tick(5_000);
      expect(sent(socket)).toEqual(['advertise', MOVE, ZERO]);
    });

    it('a disconnect() within the second does not wait it out', async () => {
      const { client, socket } = await connected();
      await drive(client);
      client.unadvertise('/cmd_vel');
      const done = client.disconnect();
      await answer(socket);
      await tick(QUIET_MS);
      await done;
      expect(isOpen(socket)).toBe(false);
      expect(sent(socket).at(-1)).toBe('unadvertise');
      // Nothing of the old connection's second is left to fire.
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});

describe('RosbridgeClient', () => {
  async function connected(): Promise<{
    client: RosbridgeClient;
    socket: MockWebSocket;
    logs: string[];
  }> {
    const client = new RosbridgeClient({
      discoveryRefreshMs: 0,
      latencyProbeMs: 0,
      logger: { log() {}, warn() {}, error() {} },
    });
    const logs: string[] = [];
    client.onLog((line) => logs.push(line));
    const promise = client.connect('ws://localhost:9090');
    const socket = ws.last();
    socket.simulateOpen();
    await promise;
    logs.length = 0;
    return { client, socket, logs };
  }

  const isQuestion = (m: Record<string, unknown>): boolean =>
    String(m.id).startsWith('teardown_fence:');

  /** The app's own frames in order: publishes as their message, others as their op. */
  function sent(socket: MockWebSocket): unknown[] {
    return socket.sentJson
      .filter((m) => m.op !== 'call_service' && m.op !== 'subscribe')
      .map((m) => (m.op === 'publish' ? m.msg : m.op));
  }

  function questions(socket: MockWebSocket): Array<Record<string, unknown>> {
    return socket.sentJson.filter(isQuestion);
  }

  async function answer(socket: MockWebSocket): Promise<void> {
    const id = questions(socket).at(-1)?.id;
    if (id === undefined) throw new Error('no question on the wire');
    socket.simulateMessage(
      JSON.stringify({ op: 'service_response', id, result: true, values: {} }),
    );
    await tick();
  }

  it('the first message waits until 150 ms after the announcement, later ones behind it', async () => {
    const { client, socket } = await connected();
    client.ensureAdvertised('/cmd_vel', TWIST);
    await tick(100);
    client.publish('/cmd_vel', TWIST, MOVE);
    client.publish('/cmd_vel', TWIST, ZERO, { priority: 'control' });
    await tick(WAIT_MS - 101);
    expect(sent(socket)).toEqual(['advertise']);
    await tick(1);
    expect(sent(socket)).toEqual(['advertise', MOVE]);
    await tick(1); // the outbox's own tick
    expect(sent(socket)).toEqual(['advertise', MOVE, ZERO]);
    client.publish('/cmd_vel', TWIST, MOVE);
    expect(sent(socket)).toEqual(['advertise', MOVE, ZERO, MOVE]);
  });

  it('disconnect() finishes that wait on answers alone, then closes on one more', async () => {
    const { client, socket } = await connected();
    client.publish('/cmd_vel', TWIST, ZERO, { priority: 'control' });
    const done = client.disconnect();
    await answer(socket);
    expect(sent(socket)).toEqual(['advertise']);
    vi.setSystemTime(Date.now() + WAIT_MS);
    await answer(socket);
    expect(sent(socket)).toEqual(['advertise', ZERO]);
    expect(isOpen(socket)).toBe(true);
    // The question the close waits for was written behind the stop.
    const frames = socket.sentJson;
    expect(isQuestion(frames.at(-1)!)).toBe(true);
    await answer(socket);
    await done;
    expect(isOpen(socket)).toBe(false);
  });

  it('takes no new command once disconnect() was called', async () => {
    const { client, socket } = await connected();
    const before = socket.sentJson.length;
    const done = client.disconnect();
    client.publish('/cmd_vel', TWIST, MOVE);
    client.ensureAdvertised('/cmd_vel', TWIST);
    await expect(client.callService('/reset', {})).rejects.toThrow('Not connected');
    await expect(client.getParameterNodes()).rejects.toThrow('Not connected');
    expect(() => client.sendActionGoal('/dock', 'a/action/Dock', {})).toThrow('Not connected');
    expect(socket.sentJson.slice(before).every(isQuestion)).toBe(true);
    await answer(socket);
    await done;
    expect(questions(socket)).toHaveLength(1);
  });

  it("a goal's cancel() sends nothing, logs one line and does not throw", async () => {
    const { client, socket, logs } = await connected();
    const goal = client.sendActionGoal('/dock', 'a/action/Dock', {});
    const end = goal.outcome.catch((e: ActionGoalError) => e.reason);
    const done = client.disconnect();
    expect(() => goal.cancel()).not.toThrow();
    expect(socket.sentJson.some((m) => m.op === 'cancel_action_goal')).toBe(false);
    expect(logs.filter((line) => line.includes('/dock'))).toHaveLength(1);
    await answer(socket);
    await done;
    expect(await end).toBe('disconnected');
  });

  it('disconnect() closes, and a waiting message goes out, beside a control one that cannot be encoded', async () => {
    const { client, socket } = await connected();
    client.ensureAdvertised('/bad', TWIST);
    await tick(WAIT_MS);
    client.publish('/cmd_vel', TWIST, ZERO);
    client.publish('/bad', TWIST, { bad: 1n }, { priority: 'control' });
    const done = client.disconnect().then(
      () => 'closed',
      (e: Error) => e.message,
    );
    await tick(WAIT_MS + LIMIT_MS);
    expect(await done).toBe('closed');
    expect(isOpen(socket)).toBe(false);
    expect(sent(socket)).toContainEqual(ZERO);
  });

  it('an app that changes one message object between publishes sends each value', async () => {
    const { client, socket } = await connected();
    const message = { linear: { x: 0.5 } };
    client.publish('/cmd_vel', TWIST, message);
    message.linear.x = 0;
    client.publish('/cmd_vel', TWIST, message);
    await tick(WAIT_MS);
    expect(sent(socket)).toEqual(['advertise', MOVE, ZERO]);
  });

  it('a first message still waiting when the link drops is not sent on the next connection', async () => {
    const { client, socket } = await connected();
    client.publish('/cmd_vel', TWIST, MOVE);
    socket.simulateClose(1006, 'lost');
    await tick(1_000); // the first reconnect attempt
    const next = ws.last();
    expect(next).not.toBe(socket);
    next.simulateOpen();
    await tick(LIMIT_MS);
    expect(client.isConnected).toBe(true);
    expect(sent(next)).toEqual([]);
  });

  it('unadvertise() lets a waiting first message go out in its time, then writes the frame', async () => {
    const { client, socket } = await connected();
    client.publish('/cmd_vel', TWIST, MOVE);
    client.publish('/cmd_vel', TWIST, ZERO, { priority: 'control' });
    client.unadvertise('/cmd_vel');
    await tick(WAIT_MS - 1);
    expect(sent(socket)).toEqual(['advertise']);
    await tick(1);
    expect(sent(socket)).toEqual(['advertise', MOVE, ZERO, 'unadvertise']);
  });

  it('a publish of the same type before that frame takes the topic back', async () => {
    const { client, socket } = await connected();
    client.publish('/cmd_vel', TWIST, MOVE);
    client.unadvertise('/cmd_vel');
    client.publish('/cmd_vel', TWIST, ZERO);
    await tick(5_000);
    expect(sent(socket)).toEqual(['advertise', MOVE, ZERO]);
  });

  it('unadvertise() with nothing waiting writes its frame at once', async () => {
    const { client, socket } = await connected();
    client.publish('/cmd_vel', TWIST, MOVE);
    await tick(WAIT_MS);
    client.publish('/cmd_vel', TWIST, ZERO, { priority: 'control' });
    client.unadvertise('/cmd_vel');
    expect(sent(socket)).toEqual(['advertise', MOVE, ZERO, 'unadvertise']);
  });
});
