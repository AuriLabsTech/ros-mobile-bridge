// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * A connect() the consumer makes while the automatic reconnect is pending
 * replaces that reconnect: one socket, and the consumer's promise settles.
 * Both clients, since the reconnect cycle is the same shape on each.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { FoxgloveClient } from '../src/FoxgloveClient';
import { RosbridgeClient } from '../src/RosbridgeClient';
import { ZenohClient } from '../src/ZenohClient';
import type { ProtocolClientOptions } from '../src/types';
import { initAck, openAck } from './zenoh/routerFrames';
import {
  advanceToReconnect,
  disconnectUnderFakeTimers,
  installMockWebSocket,
  type MockWebSocketHandle,
} from './_helpers/mock-websocket';

type Socket = ReturnType<MockWebSocketHandle['last']>;

const quiet = { logger: { log() {}, warn() {}, error() {} } };

const transports = [
  {
    name: 'FoxgloveClient',
    make: (options: ProtocolClientOptions = quiet) => new FoxgloveClient(options),
    open: (s: Socket): void => {
      s.simulateOpen('foxglove.sdk.v1');
      s.simulateMessage(JSON.stringify({ op: 'serverInfo', name: '', capabilities: [] }));
      s.simulateMessage(JSON.stringify({ op: 'advertise', channels: [] }));
    },
  },
  {
    name: 'RosbridgeClient',
    make: (options: ProtocolClientOptions = quiet) => new RosbridgeClient(options),
    open: (s: Socket): void => s.simulateOpen(),
  },
  {
    name: 'ZenohClient',
    make: (options: ProtocolClientOptions = quiet) =>
      new ZenohClient({ latencyProbeMs: 0, ...options }),
    open: (s: Socket): void => {
      s.simulateOpen();
      for (const bytes of [initAck(), openAck(60)]) {
        s.simulateMessage(
          bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
        );
      }
    },
  },
];

describe.each(transports)('$name: a connect() during the reconnect wait', ({ make, open }) => {
  let ws: MockWebSocketHandle;

  beforeEach(() => {
    vi.useFakeTimers();
    ws = installMockWebSocket();
  });

  afterEach(() => {
    ws.restore();
    vi.useRealTimers();
  });

  async function connectedThenDropped(client: ReturnType<typeof make>): Promise<void> {
    const first = client.connect('ws://robot:9090');
    open(ws.last());
    await first;
    ws.last().simulateClose(1006, 'gone'); // arms the 1 s reconnect
  }

  it('connect() after the drop cancels the pending reconnect and settles', async () => {
    const client = make();
    let status = '';
    client.onStatusChange((s) => (status = s));
    await connectedThenDropped(client);
    expect(status).toBe('disconnected');

    let settled = false;
    void client.connect('ws://robot:9090').then(() => (settled = true));
    const mine = ws.last();
    await vi.advanceTimersByTimeAsync(1_100); // past the cancelled reconnect's 1 s deadline
    expect(ws.getInstances()).toHaveLength(2);

    open(mine);
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(true);
    expect(status).toBe('connected');

    await disconnectUnderFakeTimers(client);
  });

  it('a status listener that connects on disconnected is not followed by a second socket', async () => {
    const client = make();
    const first = client.connect('ws://robot:9090');
    open(ws.last());
    await first;

    let status = '';
    let listenerConnect: Promise<void> | null = null;
    client.onStatusChange((s) => {
      status = s;
      if (s === 'disconnected') listenerConnect = client.connect('ws://robot:9090');
    });
    ws.last().simulateClose(1006, 'gone');
    expect(listenerConnect).not.toBeNull();
    const mine = ws.last();

    await vi.advanceTimersByTimeAsync(1_100); // past the cancelled reconnect's 1 s deadline
    expect(ws.getInstances()).toHaveLength(2);

    open(mine);
    await expect(listenerConnect).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(ws.getInstances()).toHaveLength(2);
    expect(status).toBe('connected');

    await disconnectUnderFakeTimers(client);
  });

  it('a status listener that connects on error after a failed reconnect attempt gets a working connection', async () => {
    const client = make();
    await connectedThenDropped(client);
    await advanceToReconnect(1); // the reconnect attempt opens its socket
    expect(ws.getInstances()).toHaveLength(2);

    let status = '';
    let listenerConnect: Promise<void> | null = null;
    client.onStatusChange((s) => {
      status = s;
      if (s === 'error' && listenerConnect === null) {
        listenerConnect = client.connect('ws://robot:9090');
      }
    });
    ws.last().simulateError('refused');
    expect(listenerConnect).not.toBeNull();
    expect(ws.getInstances()).toHaveLength(3);
    const mine = ws.last();

    open(mine);
    await expect(listenerConnect).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(ws.getInstances()).toHaveLength(3);
    expect(status).toBe('connected');

    await disconnectUnderFakeTimers(client);
  });

  it('a listener connect() that fails during the reconnect cycle leaves the cycle running', async () => {
    const client = make();
    const first = client.connect('ws://robot:9090');
    open(ws.last());
    await first;

    let status = '';
    let listenerConnect: Promise<void> | null = null;
    client.onStatusChange((s) => {
      status = s;
      if (s === 'disconnected' && listenerConnect === null) {
        listenerConnect = client.connect('ws://robot:9090');
      }
    });
    ws.last().simulateClose(1006, 'gone'); // the bridge restarts
    expect(listenerConnect).not.toBeNull();
    ws.last().simulateError('refused'); // still down
    await expect(listenerConnect).rejects.toThrow();

    await vi.advanceTimersByTimeAsync(20_000); // the backoff tries again
    expect(ws.getInstances().length).toBeGreaterThan(2);
    open(ws.last());
    await vi.advanceTimersByTimeAsync(0);
    expect(status).toBe('connected');

    await disconnectUnderFakeTimers(client);
  });

  it('a status listener that connects on the disconnected ending the cycle gets a working connection', async () => {
    const client = make();
    await connectedThenDropped(client);

    let status = '';
    let listenerConnect: Promise<void> | null = null;
    for (let attempt = 1; attempt <= client.maxReconnectAttempts; attempt++) {
      await advanceToReconnect(attempt);
      expect(ws.getInstances()).toHaveLength(1 + attempt);
      if (attempt === client.maxReconnectAttempts) {
        client.onStatusChange((s) => {
          status = s;
          if (s === 'disconnected' && listenerConnect === null) {
            listenerConnect = client.connect('ws://robot:9090');
          }
        });
      }
      ws.last().simulateError('refused');
    }
    expect(listenerConnect).not.toBeNull();
    const sockets = ws.getInstances().length;
    expect(status).toBe('connecting');

    open(ws.last());
    await expect(listenerConnect).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(ws.getInstances()).toHaveLength(sockets);
    expect(status).toBe('connected');

    await disconnectUnderFakeTimers(client);
  });

  it('a connect() during the wait that is aborted ends the cycle', async () => {
    const client = make();
    await connectedThenDropped(client);
    expect(client.reconnectAttempt).toBe(1);

    const controller = new AbortController();
    const mine = client.connect('ws://robot:9090', { signal: controller.signal });
    controller.abort();
    await expect(mine).rejects.toThrow();
    expect(client.reconnectAttempt).toBe(0);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(ws.getInstances()).toHaveLength(2);
  });

  it('a connect() to another address during the wait starts afresh: a failure is not retried', async () => {
    const client = make();
    await connectedThenDropped(client);

    const elsewhere = client.connect('ws://other:9090');
    ws.last().simulateError('refused');
    await expect(elsewhere).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(ws.getInstances()).toHaveLength(2);
    expect(client.reconnectAttempt).toBe(0);
  });

  it('a status listener that disconnects on disconnected stops the reconnect', async () => {
    const client = make();
    const first = client.connect('ws://robot:9090');
    open(ws.last());
    await first;

    client.onStatusChange((s) => {
      if (s === 'disconnected') void client.disconnect();
    });
    ws.last().simulateClose(1006, 'gone');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(ws.getInstances()).toHaveLength(1);
  });

  it('a disconnect() during the wait ends the cycle: reconnectAttempt reads 0', async () => {
    const client = make();
    await connectedThenDropped(client);
    expect(client.reconnectAttempt).toBe(1);
    await disconnectUnderFakeTimers(client);
    expect(client.reconnectAttempt).toBe(0);
  });

  it('a disconnect() while a reconnect attempt is connecting ends the cycle too', async () => {
    const client = make();
    await connectedThenDropped(client);
    await advanceToReconnect(1);
    ws.last().simulateError('refused');
    await advanceToReconnect(2); // attempt 2 is connecting
    expect(client.reconnectAttempt).toBe(2);
    await disconnectUnderFakeTimers(client);
    expect(client.reconnectAttempt).toBe(0);
  });

  it('a reconnect attempt whose socket constructor throws leaves the cycle running', async () => {
    const client = make();
    let status = '';
    client.onStatusChange((s) => (status = s));
    await connectedThenDropped(client);

    // The runtime refuses to build the socket for this one attempt (for
    // example a network stack that throws while the interface is down).
    const globalAny = globalThis as { WebSocket?: unknown };
    const mock = globalAny.WebSocket;
    globalAny.WebSocket = function ThrowingWebSocket(): never {
      throw new Error('network unreachable');
    };
    try {
      await advanceToReconnect(1);
    } finally {
      globalAny.WebSocket = mock;
    }
    expect(ws.getInstances()).toHaveLength(1);
    expect(status).toBe('error');

    await advanceToReconnect(2); // the backoff tries again
    expect(ws.getInstances()).toHaveLength(2);
    open(ws.last());
    await vi.advanceTimersByTimeAsync(0);
    expect(status).toBe('connected');

    await disconnectUnderFakeTimers(client);
  });
});

describe.each(transports)('$name: giving up after the last reconnect attempt', ({ make, open }) => {
  let ws: MockWebSocketHandle;

  beforeEach(() => {
    vi.useFakeTimers();
    ws = installMockWebSocket();
  });

  afterEach(() => {
    ws.restore();
    vi.useRealTimers();
  });

  /** Connect, drop, and refuse every reconnect attempt. */
  async function exhaustReconnects(client: ReturnType<typeof make>): Promise<void> {
    const first = client.connect('ws://robot:9090');
    open(ws.last());
    await first;
    ws.last().simulateClose(1006, 'gone');
    for (let attempt = 1; attempt <= client.maxReconnectAttempts; attempt++) {
      await advanceToReconnect(attempt);
      ws.last().simulateError('refused');
    }
  }

  it('says it stopped reconnecting through logger.log, onLog and logger.warn, once each', async () => {
    const log = vi.fn();
    const warn = vi.fn();
    const client = make({ logger: { log, warn, error() {} } });
    const onLogLines: string[] = [];
    client.onLog((line) => onLogLines.push(line));
    await exhaustReconnects(client);

    const giveUps = (lines: string[]): string[] =>
      lines.filter((m) => m.includes('Max reconnect attempts'));
    expect(giveUps(warn.mock.calls.map((args) => String(args[0])))).toHaveLength(1);
    expect(giveUps(log.mock.calls.map((args) => String(args[0])))).toHaveLength(1);
    expect(giveUps(onLogLines)).toHaveLength(1);

    await disconnectUnderFakeTimers(client);
  });

  it('a logger whose warn throws does not keep the final disconnected from being announced', async () => {
    const client = make({
      logger: {
        log() {},
        warn() {
          throw new Error('logger down');
        },
        error() {},
      },
    });
    const statuses: string[] = [];
    client.onStatusChange((s) => statuses.push(s));
    await exhaustReconnects(client);

    expect(statuses.at(-1)).toBe('disconnected');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(ws.getInstances()).toHaveLength(1 + client.maxReconnectAttempts);

    await disconnectUnderFakeTimers(client);
  });

  it('a log listener that connects on the give-up line is not announced disconnected over its connect', async () => {
    const client = make();
    let listenerConnect: Promise<void> | null = null;
    client.onLog((line) => {
      if (line.includes('Max reconnect attempts') && listenerConnect === null) {
        listenerConnect = client.connect('ws://robot:9090');
      }
    });
    const statuses: string[] = [];
    client.onStatusChange((s) => statuses.push(s));
    await exhaustReconnects(client);

    expect(listenerConnect).not.toBeNull();
    expect(statuses.at(-1)).toBe('connecting');

    open(ws.last());
    await expect(listenerConnect).resolves.toBeUndefined();
    expect(statuses.at(-1)).toBe('connected');

    await disconnectUnderFakeTimers(client);
  });

  it('a log listener that connects on a scheduling line is not announced error over its connect', async () => {
    const client = make();
    const first = client.connect('ws://robot:9090');
    open(ws.last());
    await first;
    ws.last().simulateClose(1006, 'gone'); // arms attempt 1
    await advanceToReconnect(1);

    let listenerConnect: Promise<void> | null = null;
    client.onLog((line) => {
      if (line.includes('Scheduling reconnect attempt 2') && listenerConnect === null) {
        listenerConnect = client.connect('ws://robot:9090');
      }
    });
    const statuses: string[] = [];
    client.onStatusChange((s) => statuses.push(s));
    ws.last().simulateError('refused'); // attempt 1 fails, logs the line for attempt 2

    expect(listenerConnect).not.toBeNull();
    expect(statuses.at(-1)).toBe('connecting');

    open(ws.last());
    await expect(listenerConnect).resolves.toBeUndefined();
    expect(statuses.at(-1)).toBe('connected');

    await disconnectUnderFakeTimers(client);
  });

  it('giving up reports disconnected with reconnectAttempt at 0, and nothing follows (ADR 0035)', async () => {
    const client = make();
    const statuses: string[] = [];
    client.onStatusChange((s) => statuses.push(`${s}:${client.reconnectAttempt}`));
    await exhaustReconnects(client);
    const afterGivingUp = statuses.length;
    await vi.advanceTimersByTimeAsync(20_000);

    expect(statuses.slice(-2)).toEqual([
      `connecting:${client.maxReconnectAttempts}`,
      'disconnected:0',
    ]);
    expect(statuses).toHaveLength(afterGivingUp); // no 'connecting' follows
    expect(client.reconnectAttempt).toBe(0);
  });

  it('reads the last attempt number with an error status while the last attempt still waits', async () => {
    // Within a cycle an 'error' always has an attempt after it: here the last.
    const client = make();
    const statuses: string[] = [];
    client.onStatusChange((s) => statuses.push(`${s}:${client.reconnectAttempt}`));
    const first = client.connect('ws://robot:9090');
    open(ws.last());
    await first;
    ws.last().simulateClose(1006, 'gone');
    for (let attempt = 1; attempt < client.maxReconnectAttempts; attempt++) {
      await advanceToReconnect(attempt);
      ws.last().simulateError('refused');
    }
    const max = client.maxReconnectAttempts;
    expect(statuses.at(-1)).toBe(`error:${max}`);

    await advanceToReconnect(max);
    expect(statuses.at(-1)).toBe(`connecting:${max}`);

    await disconnectUnderFakeTimers(client);
  });

  it.each([
    ['refused', async (s: Socket): Promise<void> => s.simulateError('refused')],
    ['closed before it opens', async (s: Socket): Promise<void> => s.simulateClose(1006, 'gone')],
    ['timed out', async (): Promise<void> => vi.advanceTimersByTimeAsync(10_050).then(() => {})],
  ])(
    'each failed attempt but the last reports error, the last ends in disconnected at 0 (%s)',
    async (_how, fail) => {
      const client = make();
      const statuses: string[] = [];
      client.onStatusChange((s) => statuses.push(`${s}:${client.reconnectAttempt}`));
      const first = client.connect('ws://robot:9090');
      open(ws.last());
      await first;
      statuses.length = 0;
      ws.last().simulateClose(1006, 'gone');
      for (let attempt = 1; attempt <= client.maxReconnectAttempts; attempt++) {
        await advanceToReconnect(attempt);
        await fail(ws.last());
      }
      await vi.advanceTimersByTimeAsync(20_000);

      const max = client.maxReconnectAttempts;
      const expected = ['disconnected:1'];
      for (let attempt = 1; attempt < max; attempt++) {
        expected.push(`connecting:${attempt}`, `error:${attempt + 1}`);
      }
      expected.push(`connecting:${max}`, 'disconnected:0');
      expect(statuses).toEqual(expected);

      await disconnectUnderFakeTimers(client);
    },
  );

  it('a failed first connect() ends with an error that reads the same number as the status before it', async () => {
    const client = make();
    const statuses: string[] = [];
    client.onStatusChange((s) => statuses.push(`${s}:${client.reconnectAttempt}`));
    const first = client.connect('ws://robot:9090');
    first.catch(() => {});
    ws.last().simulateError('refused');
    await expect(first).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(20_000);

    // The first entry is the current status, replayed to a new listener.
    expect(statuses).toEqual(['disconnected:0', 'connecting:0', 'error:0']);

    await disconnectUnderFakeTimers(client);
  });

  it('a connect() with an already aborted signal after giving up leaves the client idle', async () => {
    const client = make();
    await exhaustReconnects(client);
    const controller = new AbortController();
    controller.abort();

    await expect(
      client.connect('ws://robot:9090', { signal: controller.signal }),
    ).rejects.toThrow();
    let status = '';
    client.onStatusChange((s) => (status = s))(); // hears the current status once
    expect(status).toBe('disconnected');
    expect(client.reconnectAttempt).toBe(0);

    await disconnectUnderFakeTimers(client);
  });

  it('a connect() after giving up connects with reconnectAttempt at 0', async () => {
    const client = make();
    await exhaustReconnects(client);

    const again = client.connect('ws://robot:9090');
    expect(client.reconnectAttempt).toBe(0);
    open(ws.last());
    await again;
    expect(client.reconnectAttempt).toBe(0);

    await disconnectUnderFakeTimers(client);
  });
});

describe.each(transports)('$name: the reconnect option (ADR 0035)', ({ make, open }) => {
  let ws: MockWebSocketHandle;

  beforeEach(() => {
    vi.useFakeTimers();
    ws = installMockWebSocket();
  });

  afterEach(() => {
    ws.restore();
    vi.useRealTimers();
  });

  async function connectedThenDropped(client: ReturnType<typeof make>): Promise<string[]> {
    const first = client.connect('ws://robot:9090');
    open(ws.last());
    await first;
    const statuses: string[] = [];
    client.onStatusChange((s) => statuses.push(`${s}:${client.reconnectAttempt}`));
    statuses.length = 0;
    ws.last().simulateClose(1006, 'gone');
    return statuses;
  }

  it('maxAttempts sets how many attempts run before the client gives up', async () => {
    const client = make({ ...quiet, reconnect: { maxAttempts: 2 } });
    expect(client.maxReconnectAttempts).toBe(2);
    const statuses = await connectedThenDropped(client);
    for (let attempt = 1; attempt <= 2; attempt++) {
      await advanceToReconnect(attempt);
      ws.last().simulateError('refused');
    }
    await vi.advanceTimersByTimeAsync(60_000);

    expect(statuses).toEqual([
      'disconnected:1',
      'connecting:1',
      'error:2',
      'connecting:2',
      'disconnected:0',
    ]);
    expect(ws.getInstances()).toHaveLength(3);
  });

  it('maxAttempts 0 turns automatic reconnect off: a drop is disconnected at 0 and nothing follows', async () => {
    const client = make({ ...quiet, reconnect: { maxAttempts: 0 } });
    const statuses = await connectedThenDropped(client);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(statuses).toEqual(['disconnected:0']);
    expect(ws.getInstances()).toHaveLength(1);
  });

  it('maxAttempts Infinity keeps trying past the default limit', async () => {
    const client = make({ ...quiet, reconnect: { maxAttempts: Infinity } });
    expect(client.maxReconnectAttempts).toBe(Infinity);
    const statuses = await connectedThenDropped(client);
    for (let attempt = 1; attempt <= 8; attempt++) {
      await advanceToReconnect(attempt);
      ws.last().simulateError('refused');
    }

    expect(statuses.at(-1)).toBe('error:9');
    expect(ws.getInstances()).toHaveLength(9);

    await disconnectUnderFakeTimers(client);
  });

  it('maxDelayMs caps the wait between attempts', async () => {
    const client = make({ ...quiet, reconnect: { maxDelayMs: 2_000 } });
    await connectedThenDropped(client);
    await advanceToReconnect(1);
    ws.last().simulateError('refused');
    await advanceToReconnect(2);
    ws.last().simulateError('refused');
    // The third wait would be 4 s by default; the cap makes it 2 s.
    await vi.advanceTimersByTimeAsync(2_050);
    expect(ws.getInstances()).toHaveLength(4);

    await disconnectUnderFakeTimers(client);
  });

  it('a value the client cannot honour throws when the client is built', () => {
    expect(() => make({ ...quiet, reconnect: { maxAttempts: -1 } })).toThrow(RangeError);
    expect(() => make({ ...quiet, reconnect: { maxDelayMs: 500 } })).toThrow(RangeError);
  });
});

describe('RosbridgeClient: a reconnect that reaches a Foxglove server', () => {
  let ws: MockWebSocketHandle;

  beforeEach(() => {
    vi.useFakeTimers();
    ws = installMockWebSocket();
  });

  afterEach(() => {
    ws.restore();
    vi.useRealTimers();
  });

  it('ends with an error that reads the same number as the status before it, and no retry', async () => {
    const client = new RosbridgeClient(quiet);
    const statuses: string[] = [];
    const first = client.connect('ws://robot:9090');
    ws.last().simulateOpen();
    await first;
    client.onStatusChange((s) => statuses.push(`${s}:${client.reconnectAttempt}`));
    ws.last().simulateClose(1006, 'gone');
    await advanceToReconnect(1);
    ws.last().simulateError('refused');
    await advanceToReconnect(2);
    ws.last().simulateOpen();
    ws.last().simulateMessage(JSON.stringify({ op: 'serverInfo', name: '', capabilities: [] }));
    await vi.advanceTimersByTimeAsync(20_000);

    expect(statuses).toEqual([
      'connected:0', // the current status, replayed to a new listener
      'disconnected:1',
      'connecting:1',
      'error:2',
      'connecting:2',
      'connected:0',
      'error:0',
    ]);

    await disconnectUnderFakeTimers(client);
  });
});

describe.each(transports)('$name: getLastError() after a failed attempt', ({ make, open }) => {
  let ws: MockWebSocketHandle;

  beforeEach(() => {
    vi.useFakeTimers();
    ws = installMockWebSocket();
  });

  afterEach(() => {
    ws.restore();
    vi.useRealTimers();
  });

  /** Records what getLastError() returns inside each 'error' announcement. */
  function errorsSeenOnError(client: ReturnType<typeof make>): (Error | null)[] {
    const seen: (Error | null)[] = [];
    client.onStatusChange((s) => {
      if (s === 'error') seen.push(client.getLastError());
    });
    return seen;
  }

  it('names the reason when the first connect is refused', async () => {
    const client = make();
    const seen = errorsSeenOnError(client);
    const attempt = client.connect('ws://robot:9090');
    ws.last().simulateError('refused');
    await expect(attempt).rejects.toThrow();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBeInstanceOf(Error);
    expect(client.getLastError()).toBe(seen[0]);
  });

  it('names the reason when the first connect times out', async () => {
    const client = make();
    const seen = errorsSeenOnError(client);
    const attempt = client.connect('ws://robot:9090');
    const settled = expect(attempt).rejects.toThrow(/timeout/i);
    await vi.advanceTimersByTimeAsync(60_000);
    await settled;
    expect(seen).toHaveLength(1);
    expect(seen[0]?.message).toMatch(/timeout/i);
  });

  it('names the reason when the socket constructor throws', async () => {
    const client = make();
    const seen = errorsSeenOnError(client);
    const globalAny = globalThis as { WebSocket?: unknown };
    const mock = globalAny.WebSocket;
    globalAny.WebSocket = function ThrowingWebSocket(): never {
      throw new Error('network unreachable');
    };
    try {
      await expect(client.connect('ws://robot:9090')).rejects.toThrow('network unreachable');
    } finally {
      globalAny.WebSocket = mock;
    }
    expect(seen).toHaveLength(1);
    expect(seen[0]?.message).toBe('network unreachable');
  });

  it('names the reason when a reconnect attempt is refused', async () => {
    const client = make();
    const first = client.connect('ws://robot:9090');
    open(ws.last());
    await first;
    ws.last().simulateClose(1006, 'gone');
    const seen = errorsSeenOnError(client);

    await advanceToReconnect(1);
    ws.last().simulateError('refused');
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBeInstanceOf(Error);

    await disconnectUnderFakeTimers(client);
  });

  it('still names the reason after giving up', async () => {
    const client = make();
    const first = client.connect('ws://robot:9090');
    open(ws.last());
    await first;
    ws.last().simulateClose(1006, 'gone');
    const statuses: string[] = [];
    client.onStatusChange((s) => statuses.push(s));
    const seen = errorsSeenOnError(client);
    for (let attempt = 1; attempt <= client.maxReconnectAttempts; attempt++) {
      await advanceToReconnect(attempt);
      ws.last().simulateError('refused');
    }
    await vi.advanceTimersByTimeAsync(20_000);
    expect(statuses.at(-1)).toBe('disconnected');
    expect(ws.getInstances()).toHaveLength(1 + client.maxReconnectAttempts);
    // Each attempt but the last is announced with its own failure; the last
    // ends the cycle with 'disconnected', and its failure is what remains.
    expect(seen).toHaveLength(client.maxReconnectAttempts - 1);
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen.every((e) => e instanceof Error)).toBe(true);
    const last = client.getLastError();
    expect(last).toBeInstanceOf(Error);
    expect(seen).not.toContain(last);

    await disconnectUnderFakeTimers(client);
  });

  // Foxglove WebSocket only: on rosbridge an open socket is already usable,
  // so the attempt has no stage between open and connected to fail in.
  it('a reconnect attempt that opens and closes before it is usable does not keep the earlier reason', async () => {
    const client = make();
    if (!(client instanceof FoxgloveClient)) return;
    const first = client.connect('ws://robot:9090');
    open(ws.last());
    await first;
    ws.last().simulateClose(1006, 'gone');
    const seen = errorsSeenOnError(client);

    await advanceToReconnect(1);
    ws.last().simulateError('refused');
    expect(seen).toHaveLength(1);

    // The bridge accepts the socket, then exits before the client can use it
    // (on Foxglove WebSocket, before serverInfo arrives).
    await advanceToReconnect(2);
    const attempt = ws.last();
    attempt.simulateOpen('foxglove.sdk.v1');
    attempt.simulateClose(1006, 'gone');
    await vi.advanceTimersByTimeAsync(0);
    expect(client.getLastError()).not.toBe(seen[0]);
    expect(client.getLastError()?.message).toMatch(/before the handshake/);

    // It is one more failed attempt: announced as one, and the cycle goes on.
    expect(seen).toHaveLength(2);
    await advanceToReconnect(3);
    expect(ws.getInstances()).toHaveLength(4);
    open(ws.last());
    await vi.advanceTimersByTimeAsync(0);
    expect(client.getLastError()).toBe(seen[1]);

    await disconnectUnderFakeTimers(client);
  });

  it('a first connect whose socket closes before it is usable reports error and is not retried', async () => {
    const client = make();
    if (!(client instanceof FoxgloveClient)) return;
    const statuses: string[] = [];
    client.onStatusChange((s) => statuses.push(s));
    const attempt = client.connect('ws://robot:9090');
    ws.last().simulateOpen('foxglove.sdk.v1');
    ws.last().simulateClose(1006, 'gone');
    await expect(attempt).rejects.toThrow(/before the handshake/);
    expect(statuses.at(-1)).toBe('error');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(ws.getInstances()).toHaveLength(1);
  });

  it('keeps the last failure through the retries and after one succeeds, until the next connect()', async () => {
    const client = make();
    const first = client.connect('ws://robot:9090');
    open(ws.last());
    await first;
    ws.last().simulateClose(1006, 'gone');
    const seen = errorsSeenOnError(client);

    await advanceToReconnect(1);
    ws.last().simulateError('refused');
    expect(seen).toHaveLength(1);

    await advanceToReconnect(2); // the next attempt is connecting
    expect(client.getLastError()).toBe(seen[0]);
    open(ws.last());
    await vi.advanceTimersByTimeAsync(0);
    expect(client.getLastError()).toBe(seen[0]);

    await disconnectUnderFakeTimers(client);
    const again = client.connect('ws://robot:9090');
    expect(client.getLastError()).toBeNull();
    open(ws.last());
    await again;

    await disconnectUnderFakeTimers(client);
  });
});

// A runtime may close a socket that never opened without an error event
// first. That is a failed attempt like a refused one, on both transports.
describe.each(transports)(
  '$name: a socket that closes while connecting, with no error event',
  ({ make, open }) => {
    let ws: MockWebSocketHandle;

    beforeEach(() => {
      vi.useFakeTimers();
      ws = installMockWebSocket();
    });

    afterEach(() => {
      ws.restore();
      vi.useRealTimers();
    });

    it('rejects the first connect, reports error and is not retried', async () => {
      const client = make();
      const statuses: string[] = [];
      client.onStatusChange((s) => statuses.push(s));
      const attempt = client.connect('ws://robot:9090');
      attempt.catch(() => {});
      ws.last().simulateClose(1006, 'gone');
      await vi.advanceTimersByTimeAsync(0);
      await expect(attempt).rejects.toThrow();
      expect(statuses.at(-1)).toBe('error');
      expect(client.getLastError()).not.toBeNull();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(ws.getInstances()).toHaveLength(1);
    });

    // rosbridge only: it logs the timeout before ending the attempt, where
    // Foxglove WebSocket ends it without a log line first.
    it('a log listener that disconnects on the timeout line sees no error after it', async () => {
      const client = make();
      if (!(client instanceof RosbridgeClient)) return;
      const statuses: string[] = [];
      client.onStatusChange((s) => statuses.push(s));
      client.onLog((line) => {
        if (/timeout/i.test(line)) void client.disconnect();
      });
      const attempt = client.connect('ws://robot:9090');
      attempt.catch(() => {});
      await vi.advanceTimersByTimeAsync(10_000);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(statuses).not.toContain('error');
      expect(statuses.at(-1)).toBe('disconnected');
      expect(client.getLastError()).toBeNull();
    });

    it('is one more failed attempt inside a reconnect cycle, and the cycle goes on', async () => {
      const client = make();
      const first = client.connect('ws://robot:9090');
      open(ws.last());
      await first;
      ws.last().simulateClose(1006, 'gone');
      const statuses: string[] = [];
      client.onStatusChange((s) => statuses.push(s));

      await advanceToReconnect(1);
      ws.last().simulateClose(1006, 'gone');
      await vi.advanceTimersByTimeAsync(0);
      expect(statuses.at(-1)).toBe('error');
      expect(client.getLastError()?.message).toMatch(/closed before/);
      expect(client.reconnectAttempt).toBe(2);

      await advanceToReconnect(2);
      expect(ws.getInstances()).toHaveLength(3);
      open(ws.last());
      await vi.advanceTimersByTimeAsync(0);
      expect(client.isConnected).toBe(true);

      await disconnectUnderFakeTimers(client);
    });

    /** Connect, drop, then let reconnect attempts 1..`failAt` close unopened. */
    async function closeAttemptsUpTo(
      client: ReturnType<typeof make>,
      failAt: number,
      onLast: () => void,
    ): Promise<void> {
      const first = client.connect('ws://robot:9090');
      open(ws.last());
      await first;
      ws.last().simulateClose(1006, 'gone');
      for (let n = 1; n <= failAt; n++) {
        await advanceToReconnect(n);
        if (n === failAt) onLast();
        ws.last().simulateClose(1006, 'gone');
        await vi.advanceTimersByTimeAsync(0);
      }
    }

    // Mid-cycle a failed attempt reports 'error'; the last one ends the
    // cycle in 'disconnected' (ADR 0035).
    const where = [
      ['on the error mid-cycle', 1, 'error'],
      ['on the disconnected at the retry limit', 5, 'disconnected'],
    ] as const;

    it.each(where)(
      'a status listener that connects %s gets a working connection',
      async (_where, failAt, on) => {
        const client = make();
        let listenerConnect: Promise<void> | null = null;
        await closeAttemptsUpTo(client, failAt, () =>
          client.onStatusChange((s) => {
            if (s === on && listenerConnect === null) {
              listenerConnect = client.connect('ws://robot:9090');
            }
          }),
        );
        expect(listenerConnect).not.toBeNull();
        const sockets = ws.getInstances().length;
        open(ws.last());
        await expect(listenerConnect).resolves.toBeUndefined();
        await vi.advanceTimersByTimeAsync(20_000);
        expect(ws.getInstances()).toHaveLength(sockets);
        expect(client.isConnected).toBe(true);

        await disconnectUnderFakeTimers(client);
      },
    );

    it.each(where)(
      'a status listener that disconnects %s ends the cycle',
      async (_where, failAt, on) => {
        const client = make();
        let disconnected: Promise<void> | null = null;
        await closeAttemptsUpTo(client, failAt, () =>
          client.onStatusChange((s) => {
            if (s === on && disconnected === null) disconnected = client.disconnect();
          }),
        );
        expect(disconnected).not.toBeNull();
        await vi.advanceTimersByTimeAsync(5_000);
        await disconnected;
        const sockets = ws.getInstances().length;
        await vi.advanceTimersByTimeAsync(40_000);
        expect(ws.getInstances()).toHaveLength(sockets);
        expect(client.reconnectAttempt).toBe(0);
        expect(client.isConnected).toBe(false);
      },
    );
  },
);

describe.each(transports)(
  '$name: a live connection that drops with a socket error',
  ({ make, open }) => {
    let ws: MockWebSocketHandle;

    beforeEach(() => {
      vi.useFakeTimers();
      ws = installMockWebSocket();
    });

    afterEach(() => {
      ws.restore();
      vi.useRealTimers();
    });

    // A browser fires 'error' and then 'close' when a connection breaks
    // abnormally (WHATWG "fail the WebSocket connection"); a clean close fires
    // only 'close'. The same drop must read the same either way.
    it.each([
      { events: 'error then close', withError: true },
      { events: 'close alone', withError: false },
    ])(
      'is announced once as disconnected, not error, and reconnects once ($events)',
      async ({ withError }) => {
        const client = make();
        const first = client.connect('ws://robot:9090');
        open(ws.last());
        await first;
        const statuses: string[] = [];
        client.onStatusChange((s) => statuses.push(s));
        statuses.length = 0; // drop the initial call with the current status

        const socket = ws.last();
        if (withError) socket.simulateError('connection reset');
        // A client that detached its handlers on the error hears no close.
        if (socket.onclose) socket.simulateClose(1006, 'gone');
        expect(statuses).toEqual(['disconnected']);
        expect(client.getLastError()).toBeNull();

        await advanceToReconnect(1);
        expect(ws.getInstances()).toHaveLength(2);
        open(ws.last());
        await vi.advanceTimersByTimeAsync(20_000); // no second reconnect armed
        expect(ws.getInstances()).toHaveLength(2);
        expect(statuses.at(-1)).toBe('connected');

        await disconnectUnderFakeTimers(client);
      },
    );
  },
);

describe.each(transports)('$name: a logger that throws', ({ make, open }) => {
  let ws: MockWebSocketHandle;

  beforeEach(() => {
    vi.useFakeTimers();
    ws = installMockWebSocket();
  });

  afterEach(() => {
    ws.restore();
    vi.useRealTimers();
  });

  it('does not stop a refused reconnect from being announced and retried', async () => {
    const boom = (): never => {
      throw new Error('logger down');
    };
    const client = make({ logger: { log: boom, warn: boom, error: boom } });
    const statuses: string[] = [];
    client.onStatusChange((s) => statuses.push(s));

    const first = client.connect('ws://robot:9090');
    open(ws.last());
    await first;
    ws.last().simulateClose(1006, 'gone');

    await advanceToReconnect(1);
    expect(ws.getInstances()).toHaveLength(2);
    ws.last().simulateError('refused');
    expect(statuses.at(-1)).toBe('error');

    await advanceToReconnect(2);
    expect(ws.getInstances()).toHaveLength(3);
    open(ws.last());
    await vi.advanceTimersByTimeAsync(0);
    expect(statuses.at(-1)).toBe('connected');

    await disconnectUnderFakeTimers(client);
  });
});
