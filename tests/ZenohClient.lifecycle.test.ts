// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * ZenohClient stage 1: the session lifecycle over a mock socket. The router
 * side is written by hand from the session layer's layouts
 * (`tests/zenoh/routerFrames.ts`); the real router is the integration suite's.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ZenohClient } from '../src/ZenohClient';
import type { ConnectionStatus } from '../src/types';
import {
  advanceToReconnect,
  installMockWebSocket,
  type MockWebSocket,
  type MockWebSocketHandle,
} from './_helpers/mock-websocket';
import { initAck, openAck, routerClose } from './zenoh/routerFrames';

const URL = 'ws://robot.local:7448';

let mock: MockWebSocketHandle;

beforeEach(() => {
  vi.useFakeTimers();
  mock = installMockWebSocket();
});
afterEach(() => {
  mock.restore();
  vi.useRealTimers();
});

/** Hand the client one batch from the router. */
function routerSays(ws: MockWebSocket, bytes: Uint8Array): void {
  ws.simulateMessage(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
}

/** The bytes the client wrote, one Uint8Array per WebSocket message. */
function sent(ws: MockWebSocket): Uint8Array[] {
  return ws.sentBinary.map((b) => new Uint8Array(b));
}

/** Open the socket and answer the handshake: the session opens. */
function handshake(ws: MockWebSocket, leaseS = 60): void {
  ws.simulateOpen();
  routerSays(ws, initAck());
  routerSays(ws, openAck(leaseS));
}

function statuses(client: ZenohClient): ConnectionStatus[] {
  const seen: ConnectionStatus[] = [];
  client.onStatusChange((s) => seen.push(s));
  return seen;
}

describe('connect', () => {
  it('opens a binary WebSocket, sends the InitSyn on open and resolves once the session opens', async () => {
    const client = new ZenohClient();
    const seen = statuses(client);
    const done = client.connect(URL);
    const ws = mock.last();

    expect(ws.url).toBe(URL);
    expect(ws.binaryType).toBe('arraybuffer');
    expect(seen).toEqual(['disconnected', 'connecting']);

    ws.simulateOpen();
    expect(sent(ws).map((b) => b.length)).toEqual([22]); // the InitSyn
    routerSays(ws, initAck());
    expect(sent(ws)).toHaveLength(2); // the OpenSyn
    routerSays(ws, openAck(60));

    await expect(done).resolves.toBeUndefined();
    expect(client.isConnected).toBe(true);
    expect(seen).toEqual(['disconnected', 'connecting', 'connected']);
    expect(client.getLastError()).toBeNull();
  });

  it('rejects naming both versions when the router speaks another protocol version', async () => {
    const client = new ZenohClient();
    const done = client.connect(URL);
    const ws = mock.last();
    ws.simulateOpen();
    routerSays(ws, initAck({ version: 8 }));

    await expect(done).rejects.toThrow(/version 8.*version 9|version 9.*version 8/);
    expect(client.isConnected).toBe(false);
    expect(client.getLastError()?.message).toMatch(/8/);
    // A first connect that fails is not retried: that is the app's call.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mock.getInstances()).toHaveLength(1);
    expect(client.reconnectAttempt).toBe(0);
  });

  it('rejects when the router closes the session before it opens', async () => {
    const client = new ZenohClient();
    const done = client.connect(URL);
    const ws = mock.last();
    ws.simulateOpen();
    routerSays(ws, routerClose(0));

    await expect(done).rejects.toThrow(/closed the session/);
    expect(client.isConnected).toBe(false);
  });

  it('rejects after 10 s when the socket opens but the router never answers', async () => {
    const client = new ZenohClient();
    const done = client.connect(URL);
    done.catch(() => {});
    mock.last().simulateOpen();

    await vi.advanceTimersByTimeAsync(10_000);
    await expect(done).rejects.toThrow(/timeout/i);
    expect(client.isConnected).toBe(false);
  });

  it('rejects and lands on disconnected when its signal aborts the attempt', async () => {
    const client = new ZenohClient();
    const controller = new AbortController();
    const seen = statuses(client);
    const done = client.connect(URL, { signal: controller.signal });
    controller.abort();

    await expect(done).rejects.toMatchObject({ name: 'AbortError' });
    expect(seen.at(-1)).toBe('disconnected');
    expect(client.getLastError()).toBeNull();
  });

  it('fails the attempt, without throwing out of the socket handler, when the first send throws', async () => {
    const client = new ZenohClient();
    const done = client.connect(URL);
    done.catch(() => {});
    const ws = mock.last();
    vi.spyOn(ws, 'send').mockImplementation(() => {
      throw new Error('socket going away');
    });

    expect(() => ws.simulateOpen()).not.toThrow();
    await expect(done).rejects.toThrow(/socket going away/);
    expect(client.isConnected).toBe(false);
  });

  it('is a no-op while connected', async () => {
    const client = new ZenohClient();
    const done = client.connect(URL);
    handshake(mock.last());
    await done;

    await client.connect(URL);
    expect(mock.getInstances()).toHaveLength(1);
  });
});

describe('disconnect', () => {
  it('sends a Zenoh CLOSE, then closes the socket with 1000, and reports disconnected', async () => {
    const client = new ZenohClient();
    const done = client.connect(URL);
    const ws = mock.last();
    handshake(ws);
    await done;
    const closeSpy = vi.spyOn(ws, 'close');
    const before = sent(ws).length;

    await client.disconnect();

    const after = sent(ws).slice(before);
    expect(after.at(-1)).toEqual(Uint8Array.of(0x23, 0x00)); // CLOSE GENERIC, session-wide
    expect(closeSpy).toHaveBeenCalledWith(1000);
    expect(client.isConnected).toBe(false);
    expect(client.reconnectAttempt).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mock.getInstances()).toHaveLength(1);
  });

  it('cancels a connect in flight', async () => {
    const client = new ZenohClient();
    const done = client.connect(URL);
    await client.disconnect();
    await expect(done).rejects.toMatchObject({ name: 'AbortError' });
  });
});

// A listener may call disconnect() from inside any status or log callback;
// the client must end where disconnect() leaves it, as the other clients do.
describe('a listener that disconnects mid-step', () => {
  it('a log listener on the session-open line leaves the client disconnected and able to connect again', async () => {
    const client = new ZenohClient();
    const seen = statuses(client);
    client.onLog((line) => {
      if (line.includes('session open')) void client.disconnect();
    });
    const done = client.connect(URL);
    done.catch(() => {});
    handshake(mock.last());
    await vi.advanceTimersByTimeAsync(0);

    expect(client.isConnected).toBe(false);
    expect(seen.at(-1)).toBe('disconnected');
    const again = client.connect(URL);
    expect(mock.getInstances()).toHaveLength(2);
    handshake(mock.last());
    await expect(again).resolves.toBeUndefined();
  });

  it('a log listener on the socket-open line stops the session from starting', async () => {
    const client = new ZenohClient();
    const seen = statuses(client);
    let fired = false; // once: the second attempt must be left alone
    client.onLog((line) => {
      if (fired || !line.includes('WebSocket open')) return;
      fired = true;
      void client.disconnect();
    });
    const done = client.connect(URL);
    done.catch(() => {});
    const ws = mock.last();
    ws.simulateOpen();
    await vi.advanceTimersByTimeAsync(0);

    expect(sent(ws)).toHaveLength(0); // no InitSyn on an abandoned socket
    expect(seen.at(-1)).toBe('disconnected');
    // Nothing left behind by the abandoned socket disturbs the next attempt.
    const again = client.connect(URL);
    handshake(mock.last());
    await expect(again).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(client.isConnected).toBe(true);
  });

  it("a status listener that disconnects on 'connected' still sees connect() resolve", async () => {
    const client = new ZenohClient();
    const seen = statuses(client);
    client.onStatusChange((s) => {
      if (s === 'connected') void client.disconnect();
    });
    const done = client.connect(URL);
    handshake(mock.last());

    await expect(done).resolves.toBeUndefined();
    expect(seen.at(-1)).toBe('disconnected');
  });

  it("a status listener that connects on the 'disconnected' a disconnect() announces gets a settled attempt", async () => {
    const client = new ZenohClient();
    const first = client.connect(URL);
    first.catch(() => {});
    let fromListener: Promise<void> | null = null;
    client.onStatusChange((s) => {
      if (s === 'disconnected' && !fromListener) fromListener = client.connect(URL);
    });

    await client.disconnect();
    expect(fromListener).not.toBeNull();
    let outcome = 'pending';
    fromListener!.then(
      () => (outcome = 'resolved'),
      () => (outcome = 'rejected'),
    );
    // Whatever the listener's attempt becomes, it must not stay pending past
    // its own connect timeout.
    await vi.advanceTimersByTimeAsync(11_000);
    expect(outcome).not.toBe('pending');
  });

  it('a log listener on a socket error during connect leaves disconnected, with no error recorded', async () => {
    const client = new ZenohClient();
    const seen = statuses(client);
    client.onLog((line) => {
      if (line.includes('WebSocket error')) void client.disconnect();
    });
    const done = client.connect(URL);
    done.catch(() => {});
    mock.last().simulateError();
    await vi.advanceTimersByTimeAsync(0);

    expect(seen.at(-1)).toBe('disconnected');
    expect(client.getLastError()).toBeNull();
  });
});

describe('reconnect', () => {
  it('reports disconnected on a drop and opens a new socket after 1 s', async () => {
    const client = new ZenohClient();
    const done = client.connect(URL);
    handshake(mock.last());
    await done;
    const seen = statuses(client);

    mock.last().simulateClose(1006);
    expect(seen.at(-1)).toBe('disconnected');
    expect(client.reconnectAttempt).toBe(1);

    await advanceToReconnect(1);
    expect(mock.getInstances()).toHaveLength(2);
    handshake(mock.last());
    await vi.advanceTimersByTimeAsync(0);
    expect(client.isConnected).toBe(true);
    expect(client.reconnectAttempt).toBe(0);
  });

  it('treats a router silent for its whole lease as a drop', async () => {
    const client = new ZenohClient();
    const done = client.connect(URL);
    handshake(mock.last(), 2);
    await done;

    await vi.advanceTimersByTimeAsync(2_100);
    expect(client.isConnected).toBe(false);
    expect(client.reconnectAttempt).toBe(1);
  });

  it('takes the app reconnect limits: maxAttempts 0 ends a drop at attempt 0', async () => {
    const client = new ZenohClient({ reconnect: { maxAttempts: 0 } });
    expect(client.maxReconnectAttempts).toBe(0);
    const done = client.connect(URL);
    handshake(mock.last());
    await done;

    mock.last().simulateClose(1006);
    expect(client.reconnectAttempt).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mock.getInstances()).toHaveLength(1);
  });

  // ADR 0030 decision 12: a router that receives a WebSocket Ping ends the
  // session with close code 1005 and no Zenoh CLOSE first (research note
  // 2026-10-21, "Ping close signature").
  describe('the ping hint', () => {
    async function connected(): Promise<{ client: ZenohClient; ws: MockWebSocket }> {
      const client = new ZenohClient();
      const done = client.connect(URL);
      const ws = mock.last();
      handshake(ws);
      await done;
      return { client, ws };
    }

    it('names pings in getLastError() on a 1005 close that no Zenoh CLOSE preceded', async () => {
      const { client, ws } = await connected();
      ws.simulateClose(1005);
      expect(client.isConnected).toBe(false);
      expect(client.reconnectAttempt).toBe(1);
      expect(client.getLastError()?.message).toMatch(/1005/);
      expect(client.getLastError()?.message).toMatch(/ping/i);
    });

    it('gives no hint when the router sent a Zenoh CLOSE first', async () => {
      const { client, ws } = await connected();
      routerSays(ws, routerClose(0));
      ws.simulateClose(1005);
      expect(client.getLastError()?.message ?? '').not.toMatch(/ping/i);
    });

    it('gives no hint on a 1006 close', async () => {
      const { client, ws } = await connected();
      ws.simulateClose(1006);
      expect(client.getLastError()?.message ?? '').not.toMatch(/ping/i);
    });

    it('gives no hint when its own keepalives were late', async () => {
      const { client, ws } = await connected();
      // The clock jumps past the lease the client promised, with no timer
      // run: the app was suspended, so the router had cause to drop it.
      vi.setSystemTime(Date.now() + 20_000);
      ws.simulateClose(1005);
      expect(client.getLastError()?.message ?? '').not.toMatch(/ping/i);
    });
  });

  it('refuses a reconnect limit it cannot honour when built', () => {
    expect(() => new ZenohClient({ reconnect: { maxAttempts: -1 } })).toThrow(RangeError);
  });
});
