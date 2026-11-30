// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * The order in which each client calls its listeners and settles its
 * promises, as one list a consumer can check a hand-written test double
 * against. Each `it` names one rule; the per-transport differences are
 * spelled out rather than hidden.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { FoxgloveClient } from '../src/FoxgloveClient';
import { RosbridgeClient } from '../src/RosbridgeClient';
import type { ProtocolClientOptions } from '../src/types';
import {
  disconnectUnderFakeTimers,
  findSentServiceCallRequest,
  installMockWebSocket,
  type MockWebSocketHandle,
} from './_helpers/mock-websocket';

type Socket = ReturnType<MockWebSocketHandle['last']>;

function channel(id: number, topic: string): Record<string, unknown> {
  return { id, topic, encoding: 'json', schemaName: 'std_msgs/msg/String', schema: '' };
}

/** Answer the latest rosbridge `call_service` to `service` with `values`. */
function answer(socket: Socket, service: string, values: Record<string, unknown>): void {
  const calls = socket.sentJson.filter((m) => m.op === 'call_service' && m.service === service);
  const last = calls[calls.length - 1] as { id: string } | undefined;
  if (!last) throw new Error(`no ${service} call to answer`);
  socket.simulateMessage(
    JSON.stringify({ op: 'service_response', id: last.id, result: true, values }),
  );
}

function answerTopics(socket: Socket, names: string[]): void {
  answer(socket, '/rosapi/topics', {
    topics: names,
    types: names.map(() => 'std_msgs/msg/String'),
  });
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

describe('event order', () => {
  let ws: MockWebSocketHandle;

  beforeEach(() => {
    ws = installMockWebSocket();
  });
  afterEach(() => {
    ws.restore();
  });

  describe.each([
    ['Foxglove', (options?: ProtocolClientOptions) => new FoxgloveClient(options)],
    ['rosbridge', (options?: ProtocolClientOptions) => new RosbridgeClient(options)],
  ] as const)('%s', (_name, make) => {
    it('onStatusChange calls the listener with the current status before it returns', () => {
      const client = make();
      const seen: string[] = [];
      client.onStatusChange((s) => seen.push(s));
      seen.push('returned');
      expect(seen).toEqual(['disconnected', 'returned']);
    });

    it('onServicesChange calls the listener with the current list before it returns; onTopicsChange does not', () => {
      const client = make();
      const seen: string[] = [];
      client.onServicesChange((s) => seen.push(`services:${s.length}`));
      client.onTopicsChange((t) => seen.push(`topics:${t.length}`));
      seen.push('returned');
      expect(seen).toEqual(['services:0', 'returned']);
    });

    it('a status listener that throws does not stop the next one', async () => {
      const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const client = make({ logger });
      let registered = false;
      client.onStatusChange(() => {
        if (registered) throw new Error('listener bug');
      });
      registered = true;
      const seen: string[] = [];
      client.onStatusChange((s) => seen.push(s));
      void client.connect('ws://localhost:1').catch(() => {});
      expect(seen).toEqual(['disconnected', 'connecting']);
      expect(logger.error).toHaveBeenCalled();
      await client.disconnect();
    });

    it("a service call on the wire rejects with 'Connection closed' when the connection drops, after the status listener hears 'disconnected'", async () => {
      const client = make();
      const seen: string[] = [];
      client.onStatusChange((s) => seen.push(s));
      const connected = client.connect('ws://localhost:1');
      const socket = ws.last();
      if (client instanceof FoxgloveClient) {
        socket.simulateOpen('foxglove.websocket.v1');
        socket.simulateMessage(JSON.stringify({ op: 'serverInfo', name: 'm', capabilities: [] }));
        socket.simulateMessage(JSON.stringify({ op: 'advertise', channels: [] }));
        socket.simulateMessage(
          JSON.stringify({
            op: 'advertiseServices',
            services: [{ id: 1, name: '/x', type: 'std_srvs/srv/Trigger' }],
          }),
        );
      } else {
        socket.simulateOpen();
      }
      await connected;
      const call = client.callService('/x', {}, { timeoutMs: 60_000 }).then(
        () => seen.push('call-resolved'),
        (err: Error) => seen.push(`call-rejected:${err.message}`),
      );
      const onWire =
        client instanceof FoxgloveClient
          ? findSentServiceCallRequest(socket) !== null
          : socket.sentJson.some((m) => m.op === 'call_service' && m.service === '/x');
      expect(onWire).toBe(true);
      socket.simulateClose(1006, 'gone');
      await call;
      expect(seen.slice(-2)).toEqual(['disconnected', 'call-rejected:Connection closed']);
      await client.disconnect();
    });

    it.each(['drop', 'disconnect()'] as const)(
      "a services listener that acts on a %s meets a closed connection: its service call rejects with 'Not connected' at once and its subscribe is ignored",
      async (end) => {
        const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
        const client = make({ logger });
        const connected = client.connect('ws://localhost:1');
        const socket = ws.last();
        if (client instanceof FoxgloveClient) {
          socket.simulateOpen('foxglove.websocket.v1');
          socket.simulateMessage(JSON.stringify({ op: 'serverInfo', name: 'm', capabilities: [] }));
          socket.simulateMessage(JSON.stringify({ op: 'advertise', channels: [] }));
          socket.simulateMessage(
            JSON.stringify({
              op: 'advertiseServices',
              services: [{ id: 1, name: '/x', type: 'std_srvs/srv/Trigger' }],
            }),
          );
        } else {
          socket.simulateOpen();
          answer(socket, '/rosapi/services', { services: ['/x'] });
        }
        await connected;
        await flush();
        expect(client.getAvailableServices()).toHaveLength(1);
        let call: Promise<string> | null = null;
        client.onServicesChange((s) => {
          if (s.length > 0 || call) return;
          call = client.callService('/x', {}, { timeoutMs: 60_000 }).then(
            () => 'resolved',
            (err: Error) => `rejected:${err.message}`,
          );
          client.subscribe('/b', () => {});
        });
        const sentBefore = socket.sentMessages.length;
        if (end === 'drop') {
          socket.simulateClose(1006, 'gone');
        } else {
          // rosbridge's disconnect() waits on a write fence the mock never
          // answers; fake time carries it past the fence's timeout.
          vi.useFakeTimers();
          try {
            await disconnectUnderFakeTimers(client);
          } finally {
            vi.useRealTimers();
          }
        }
        expect(call).not.toBeNull();
        const settled = await Promise.race([call, flush().then(() => 'pending')]);
        expect(settled).toBe('rejected:Not connected');
        const sentSince = socket.sentMessages.slice(sentBefore).map(String);
        expect(sentSince.some((m) => m.includes('/b'))).toBe(false);
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining('subscribe("/b") ignored'),
        );
        await client.disconnect();
      },
    );

    it('a status or services listener that throws on its registration call is left unregistered, and the throw reaches the caller', async () => {
      const client = make();
      let statusCalls = 0;
      let servicesCalls = 0;
      expect(() =>
        client.onStatusChange(() => {
          statusCalls++;
          throw new Error('listener bug');
        }),
      ).toThrow('listener bug');
      expect(() =>
        client.onServicesChange(() => {
          servicesCalls++;
          throw new Error('listener bug');
        }),
      ).toThrow('listener bug');
      // 'connecting' and the drop's services reset would reach a listener
      // still registered.
      void client.connect('ws://localhost:1').catch(() => {});
      await client.disconnect();
      expect(statusCalls).toBe(1);
      expect(servicesCalls).toBe(1);
    });

    it('a listener already registered keeps hearing changes when registering the same function again throws', async () => {
      const client = make();
      let throwNow = false;
      const statusSeen: string[] = [];
      const servicesSeen: number[] = [];
      const onStatus = (s: string): void => {
        if (throwNow) throw new Error('listener bug');
        statusSeen.push(s);
      };
      const onServices = (s: unknown[]): void => {
        if (throwNow) throw new Error('listener bug');
        servicesSeen.push(s.length);
      };
      client.onStatusChange(onStatus);
      client.onServicesChange(onServices);
      throwNow = true;
      expect(() => client.onStatusChange(onStatus)).toThrow('listener bug');
      expect(() => client.onServicesChange(onServices)).toThrow('listener bug');
      throwNow = false;
      void client.connect('ws://localhost:1').catch(() => {});
      await client.disconnect();
      expect(statusSeen).toEqual(['disconnected', 'connecting', 'disconnected']);
      expect(servicesSeen[0]).toBe(0);
    });

    it('a status listener hears a change its own registration call causes', async () => {
      const client = make();
      const seen: string[] = [];
      client.onStatusChange((s) => {
        seen.push(s);
        if (s === 'disconnected' && seen.length === 1) {
          void client.connect('ws://localhost:1').catch(() => {});
        }
      });
      expect(seen).toEqual(['disconnected', 'connecting']);
      await client.disconnect();
    });

    it('after an unexpected drop, both lists are empty while down, and both listeners hear the same robot again after the reconnect', async () => {
      vi.useFakeTimers();
      try {
        const client = make();
        const seen: string[] = [];
        client.onTopicsChange((t) => seen.push(`topics:${t.map((x) => x.topic).join(',')}`));
        client.onServicesChange((s) => seen.push(`services:${s.map((x) => x.name).join(',')}`));
        const bringUp = (socket: Socket): void => {
          if (client instanceof FoxgloveClient) {
            socket.simulateOpen('foxglove.websocket.v1');
            socket.simulateMessage(
              JSON.stringify({ op: 'serverInfo', name: 'm', capabilities: [] }),
            );
            socket.simulateMessage(
              JSON.stringify({ op: 'advertise', channels: [channel(1, '/a')] }),
            );
            socket.simulateMessage(
              JSON.stringify({
                op: 'advertiseServices',
                services: [{ id: 1, name: '/x', type: 'std_srvs/srv/Trigger' }],
              }),
            );
          } else {
            socket.simulateOpen();
            answerTopics(socket, ['/a']);
            answer(socket, '/rosapi/services', { services: ['/x'] });
          }
        };

        const connected = client.connect('ws://localhost:1');
        const socket = ws.last();
        bringUp(socket);
        await connected;
        await vi.advanceTimersByTimeAsync(0);
        // Only the non-empty lists are compared: whether an empty services
        // list is repeated around a connect is not part of this rule.
        const lists = (): string[] => seen.filter((e) => !e.endsWith(':'));
        expect(lists()).toEqual(['topics:/a', 'services:/x']);

        seen.length = 0;
        socket.simulateClose(1006, 'gone');
        expect(seen).toEqual(['services:']);
        expect(client.getAvailableServices()).toEqual([]);
        expect(await client.getAvailableTopics()).toEqual([]);

        seen.length = 0;
        await vi.advanceTimersByTimeAsync(20_000);
        const socket2 = ws.last();
        expect(socket2).not.toBe(socket);
        bringUp(socket2);
        await vi.advanceTimersByTimeAsync(0);
        expect(client.isConnected).toBe(true);
        expect(lists()).toEqual(['topics:/a', 'services:/x']);
        await disconnectUnderFakeTimers(client);
      } finally {
        vi.useRealTimers();
      }
    });

    /** Open `socket` far enough that `connect()` resolves. */
    const bringUpBare = (client: unknown, socket: Socket): void => {
      if (client instanceof FoxgloveClient) {
        socket.simulateOpen('foxglove.websocket.v1');
        socket.simulateMessage(JSON.stringify({ op: 'serverInfo', name: 'm', capabilities: [] }));
        socket.simulateMessage(JSON.stringify({ op: 'advertise', channels: [] }));
      } else {
        socket.simulateOpen();
      }
    };

    it('a status listener registered from inside a status call hears that status once, from its registration', async () => {
      const client = make();
      const late: string[] = [];
      let registered = false;
      client.onStatusChange((s) => {
        if (s === 'connecting' && !registered) {
          registered = true;
          client.onStatusChange((t) => late.push(t));
        }
      });
      const connected = client.connect('ws://localhost:1');
      bringUpBare(client, ws.last());
      await connected;
      expect(late).toEqual(['connecting', 'connected']);
      await client.disconnect();
    });

    it('a services listener registered from inside a services call hears that list once, from its registration', async () => {
      const client = make();
      // The later listener notes which of the earlier listener's calls it was
      // registered in, or heard alongside.
      const late: string[] = [];
      let round = '';
      let registered = false;
      client.onServicesChange((s) => {
        round = s.map((x) => x.name).join(',');
        if (round === '/x' && !registered) {
          registered = true;
          client.onServicesChange((t) => late.push(t.map((x) => x.name).join(',')));
        }
      });
      const connected = client.connect('ws://localhost:1');
      const socket = ws.last();
      bringUpBare(client, socket);
      await connected;
      if (client instanceof FoxgloveClient) {
        socket.simulateMessage(
          JSON.stringify({
            op: 'advertiseServices',
            services: [{ id: 1, name: '/x', type: 'std_srvs/srv/Trigger' }],
          }),
        );
      } else {
        answer(socket, '/rosapi/services', { services: ['/x'] });
        await flush();
      }
      expect(registered).toBe(true);
      expect(late).toEqual(['/x']);
      await client.disconnect();
    });

    // onTopicsChange makes no call on registration, so a listener added from
    // inside a topics call must hear the list going round, or it may hear
    // nothing for the whole connection.
    it('a topics listener registered from inside a topics call hears the list going round', async () => {
      const client = make();
      const late: string[] = [];
      let registered = false;
      client.onTopicsChange((t) => {
        if (t.length > 0 && !registered) {
          registered = true;
          client.onTopicsChange((u) => late.push(u.map((x) => x.topic).join(',')));
        }
      });
      const connected = client.connect('ws://localhost:1');
      const socket = ws.last();
      if (client instanceof FoxgloveClient) {
        socket.simulateOpen('foxglove.websocket.v1');
        socket.simulateMessage(JSON.stringify({ op: 'serverInfo', name: 'm', capabilities: [] }));
        socket.simulateMessage(JSON.stringify({ op: 'advertise', channels: [channel(1, '/a')] }));
        await connected;
      } else {
        socket.simulateOpen();
        await connected;
        answerTopics(socket, ['/a']);
        await flush();
      }
      expect(registered).toBe(true);
      expect(late).toEqual(['/a']);
      await client.disconnect();
    });

    it('a status listener removed and registered again from inside a status call hears that status once, from its registration', async () => {
      const client = make();
      const heard: string[] = [];
      const b = (s: string): void => {
        heard.push(s);
      };
      let removeB = (): void => {};
      let armed = false;
      client.onStatusChange((s) => {
        if (armed && s === 'connecting') {
          armed = false;
          removeB();
          removeB = client.onStatusChange(b);
        }
      });
      removeB = client.onStatusChange(b);
      armed = true;
      void client.connect('ws://localhost:1').catch(() => {});
      await client.disconnect();
      expect(heard.filter((s) => s === 'connecting')).toEqual(['connecting']);
    });

    // Foxglove's disconnect() announces 'disconnected' from inside the
    // 'connected' round; rosbridge's waits for its teardown fence first
    // (ADR 0026). Either way the later listener must end on the status the
    // client has.
    it("a status listener that disconnects on 'connected' leaves a later listener on 'disconnected', never on the older status", async () => {
      vi.useFakeTimers();
      try {
        const client = make();
        let stopping: Promise<void> | null = null;
        client.onStatusChange((s) => {
          if (s === 'connected' && !stopping) stopping = client.disconnect();
        });
        const seen: string[] = [];
        client.onStatusChange((s) => seen.push(s));
        const connected = client.connect('ws://localhost:1');
        bringUpBare(client, ws.last());
        await connected;
        await vi.advanceTimersByTimeAsync(10_000);
        await stopping;
        let now = '';
        client.onStatusChange((s) => (now = s))();
        expect(now).toBe('disconnected');
        expect(seen.at(-1)).toBe('disconnected');
      } finally {
        vi.useRealTimers();
      }
    });

    it('a status listener removed by an earlier one during a change does not hear that change', async () => {
      const client = make();
      const seen: string[] = [];
      let removeLater = (): void => {};
      let armed = false;
      client.onStatusChange((s) => {
        if (armed && s === 'connecting') removeLater();
      });
      removeLater = client.onStatusChange((s) => seen.push(s));
      armed = true;
      void client.connect('ws://localhost:1').catch(() => {});
      await client.disconnect();
      expect(seen).toEqual(['disconnected']);
    });

    it('a log listener that throws is reported to logger.error, and the next log listener still hears the line', async () => {
      const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const client = make({ logger });
      client.onLog(() => {
        throw new Error('listener bug');
      });
      const lines: string[] = [];
      client.onLog((l) => lines.push(l));
      void client.connect('ws://localhost:1').catch(() => {});
      await client.disconnect();
      expect(lines.length).toBeGreaterThan(0);
      expect(logger.error).toHaveBeenCalledTimes(lines.length);
    });
  });

  it("Foxglove: on connect, 'connected', then the first topic list, then the code after `await connect()`", async () => {
    const client = new FoxgloveClient();
    const seen: string[] = [];
    client.onStatusChange((s) => seen.push(`status:${s}`));
    client.onTopicsChange((t) => seen.push(`topics:${t.length}`));
    const connected = client.connect('ws://localhost:8765').then(() => seen.push('resolved'));
    const socket = ws.last();
    socket.simulateOpen('foxglove.websocket.v1');
    socket.simulateMessage(JSON.stringify({ op: 'serverInfo', name: 'm', capabilities: [] }));
    socket.simulateMessage(JSON.stringify({ op: 'advertise', channels: [channel(1, '/a')] }));
    await connected;
    expect(seen).toEqual([
      'status:disconnected',
      'status:connecting',
      'status:connected',
      'topics:1',
      'resolved',
    ]);
    await client.disconnect();
  });

  it("rosbridge: on connect, 'connected', then the code after `await connect()`, then the first topic list when discovery answers", async () => {
    const client = new RosbridgeClient();
    const seen: string[] = [];
    client.onStatusChange((s) => seen.push(`status:${s}`));
    client.onTopicsChange((t) => seen.push(`topics:${t.length}`));
    const connected = client.connect('ws://localhost:9090').then(() => seen.push('resolved'));
    const socket = ws.last();
    socket.simulateOpen();
    // Discovery answers before anything awaits connect(), so the order below
    // is the client's, not the test's.
    answerTopics(socket, ['/a']);
    await connected;
    await flush();
    expect(seen).toEqual([
      'status:disconnected',
      'status:connecting',
      'status:connected',
      'resolved',
      'topics:1',
    ]);
    await client.disconnect();
  });

  it('rosbridge: getAvailableTopics() calls onTopicsChange before it resolves when the answer changes the list, and not at all when it does not', async () => {
    const client = new RosbridgeClient();
    const connected = client.connect('ws://localhost:9090');
    const socket = ws.last();
    socket.simulateOpen();
    await connected;
    answerTopics(socket, ['/a']);
    await flush();

    const seen: string[] = [];
    client.onTopicsChange((t) => seen.push(`topics:${t.length}`));

    const same = client.getAvailableTopics().then((t) => seen.push(`resolved:${t.length}`));
    answerTopics(socket, ['/a']);
    await same;
    const changed = client.getAvailableTopics().then((t) => seen.push(`resolved:${t.length}`));
    answerTopics(socket, ['/a', '/b']);
    await changed;

    expect(seen).toEqual(['resolved:1', 'topics:2', 'resolved:2']);
    await client.disconnect();
  });

  it('Foxglove: getAvailableTopics() resolves from what the bridge advertised and calls no listener', async () => {
    const client = new FoxgloveClient();
    const connected = client.connect('ws://localhost:8765');
    const socket = ws.last();
    socket.simulateOpen('foxglove.websocket.v1');
    socket.simulateMessage(JSON.stringify({ op: 'serverInfo', name: 'm', capabilities: [] }));
    socket.simulateMessage(JSON.stringify({ op: 'advertise', channels: [channel(1, '/a')] }));
    await connected;

    const seen: string[] = [];
    client.onTopicsChange((t) => seen.push(`topics:${t.length}`));
    const sent = socket.sentMessages.length;
    await client.getAvailableTopics().then((t) => seen.push(`resolved:${t.length}`));
    expect(seen).toEqual(['resolved:1']);
    expect(socket.sentMessages.length).toBe(sent);
    await client.disconnect();
  });
});
