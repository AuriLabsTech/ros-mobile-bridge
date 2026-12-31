// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * A listener that ends the attempt on its own `'connecting'` status, on every
 * transport. The status goes out before the socket is created, so the attempt
 * must already be one that `disconnect()` or an abort can cancel: `connect()`
 * settles with an `'AbortError'` and no socket is opened.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FoxgloveClient } from '../src/FoxgloveClient';
import { RosbridgeClient } from '../src/RosbridgeClient';
import { ZenohClient } from '../src/ZenohClient';
import type { ConnectionStatus, IProtocolClient } from '../src/types';
import { installMockWebSocket, type MockWebSocketHandle } from './_helpers/mock-websocket';

const URL = 'ws://robot.local:9090';

/** How `promise` stands after a moment: its rejection's name, or what else it is. */
async function outcome(promise: Promise<unknown>): Promise<string> {
  return Promise.race([
    promise.then(
      () => 'resolved',
      (err: Error) => err.name,
    ),
    new Promise<string>((r) => setTimeout(() => r('pending'), 50)),
  ]);
}

describe.each<[string, () => IProtocolClient]>([
  ['Foxglove', () => new FoxgloveClient()],
  ['rosbridge', () => new RosbridgeClient()],
  ['Zenoh', () => new ZenohClient()],
])("%s: a listener that ends the attempt on 'connecting'", (_name, make) => {
  let ws: MockWebSocketHandle;
  const unhandled: unknown[] = [];
  const onUnhandled = (err: unknown): void => void unhandled.push(err);

  beforeEach(() => {
    ws = installMockWebSocket();
    unhandled.length = 0;
    process.on('unhandledRejection', onUnhandled);
  });
  afterEach(() => {
    process.off('unhandledRejection', onUnhandled);
    ws.restore();
  });

  /** Run `act` on the first `'connecting'`, and collect every status. */
  function onConnecting(client: IProtocolClient, act: () => void): ConnectionStatus[] {
    const seen: ConnectionStatus[] = [];
    let done = false;
    client.onStatusChange((status) => {
      seen.push(status);
      if (status !== 'connecting' || done) return;
      done = true;
      act();
    });
    return seen;
  }

  it('disconnect() rejects connect() and opens no socket', async () => {
    const client = make();
    const seen = onConnecting(client, () => void client.disconnect());
    expect(await outcome(client.connect(URL))).toBe('AbortError');
    expect(ws.getInstances()).toHaveLength(0);
    expect(seen[seen.length - 1]).toBe('disconnected');
    expect(client.getLastError()).toBeNull();
  });

  it('an abort of the signal rejects connect() and opens no socket', async () => {
    const client = make();
    const controller = new AbortController();
    const seen = onConnecting(client, () => controller.abort());
    expect(await outcome(client.connect(URL, { signal: controller.signal }))).toBe('AbortError');
    expect(ws.getInstances()).toHaveLength(0);
    expect(seen[seen.length - 1]).toBe('disconnected');
  });

  it('a caller that does not catch the cancelled connect() gets no unhandled rejection', async () => {
    const client = make();
    onConnecting(client, () => void client.disconnect());
    void client.connect(URL, { signal: new AbortController().signal });
    await new Promise((r) => setTimeout(r, 20));
    expect(unhandled).toEqual([]);
  });

  it('disconnect() then connect() elsewhere leaves only the second attempt, still cancellable', async () => {
    const client = make();
    let second: Promise<void> | undefined;
    onConnecting(client, () => {
      void client.disconnect();
      second = client.connect('ws://other.local:9090');
    });
    expect(await outcome(client.connect(URL))).toBe('AbortError');
    expect(ws.getInstances().map((s) => s.url)).toEqual(['ws://other.local:9090']);
    void client.disconnect();
    expect(await outcome(second!)).toBe('AbortError');
    expect(unhandled).toEqual([]);
  });

  it.each(['on its own status', 'from outside'])(
    "a connect() from the 'disconnected' of an attempt cancelled %s is left alone",
    async (where) => {
      const client = make();
      let second: Promise<void> | undefined;
      if (where === 'on its own status') onConnecting(client, () => void client.disconnect());
      let registered = false; // a listener is told the current status at once
      let last: ConnectionStatus | undefined;
      client.onStatusChange((status) => {
        last = status;
        if (!registered || status !== 'disconnected') return;
        second ??= client.connect('ws://other.local:9090');
      });
      registered = true;
      const first = client.connect(URL);
      if (where === 'from outside') void client.disconnect();
      expect(await outcome(first)).toBe('AbortError');
      expect(last).toBe('connecting');
      expect(ws.last().url).toBe('ws://other.local:9090');
      expect(ws.last().readyState).toBe(0);
      void client.disconnect();
      expect(await outcome(second!)).toBe('AbortError');
    },
  );

  it("a late abort of the cancelled attempt's signal leaves the attempt that replaced it", async () => {
    const client = make();
    const controller = new AbortController();
    let second: Promise<void> | undefined;
    onConnecting(client, () => {
      void client.disconnect();
      second = client.connect('ws://other.local:9090');
      controller.abort();
    });
    expect(await outcome(client.connect(URL, { signal: controller.signal }))).toBe('AbortError');
    expect(await outcome(second!)).toBe('pending');
    expect(ws.getInstances()).toHaveLength(1);
    void client.disconnect();
    expect(await outcome(second!)).toBe('AbortError');
  });

  it("a connect() from the 'error' of a socket that cannot be created is the one a disconnect() cancels", async () => {
    const client = make();
    const Mock = globalThis.WebSocket;
    globalThis.WebSocket = class {
      constructor() {
        throw new Error('no socket');
      }
    } as unknown as typeof WebSocket;
    let retried = false;
    client.onStatusChange((status) => {
      if (status !== 'error' || retried) return;
      retried = true;
      globalThis.WebSocket = Mock;
      // Nobody holds this promise: the cancellation must not surface.
      void client.connect('ws://other.local:9090');
    });
    expect(await outcome(client.connect(URL))).toBe('Error');
    void client.disconnect();
    await new Promise((r) => setTimeout(r, 20));
    expect(retried).toBe(true);
    expect(unhandled).toEqual([]);
  });

  it('a caller that does not catch a connect() that failed still hears of it', async () => {
    const client = make();
    void client.connect(URL, { signal: new AbortController().signal });
    ws.last().simulateError();
    await new Promise((r) => setTimeout(r, 20));
    expect(unhandled).toHaveLength(1);
  });
});
