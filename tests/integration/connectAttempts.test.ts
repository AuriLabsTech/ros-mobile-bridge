import net from 'node:net';
import { afterEach, beforeEach, describe, expect, inject, it } from 'vitest';
import { WebSocket as WsWebSocket } from 'ws';
import { FoxgloveClient } from '../../src/FoxgloveClient';
import { ProtocolManager } from '../../src/ProtocolManager';
import { RosbridgeClient } from '../../src/RosbridgeClient';
import type { IProtocolClient, ProtocolType } from '../../src/types';
import { startLinkRelay, type LinkRelay } from './helpers/linkRelay';
import { waitFor } from './helpers/wait';

/**
 * Connection attempts that are cancelled, overlap or are refused, against the
 * real bridges. A relay in front of the bridge counts the sockets, so a
 * connection nobody holds shows.
 */
const transports: Array<{
  label: string;
  protocol: ProtocolType;
  make: () => IProtocolClient;
  url: () => string;
}> = [
  {
    label: 'Foxglove',
    protocol: 'foxglove-ws',
    make: () => new FoxgloveClient(),
    url: () => inject('foxgloveUrl'),
  },
  {
    label: 'rosbridge',
    protocol: 'rosbridge',
    make: () => new RosbridgeClient(),
    url: () => inject('rosbridgeUrl'),
  },
];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** How `attempt` ends: `'connected'`, the name of its error, or `'pending'` after 5 s. */
function outcome(attempt: Promise<unknown>): Promise<string> {
  return Promise.race([
    attempt.then(
      () => 'connected',
      (err: Error) => err.name,
    ),
    sleep(5_000).then(() => 'pending'),
  ]);
}

describe.each(transports)('$label: connection attempts', ({ protocol, make, url }) => {
  let relay: LinkRelay;

  beforeEach(async () => {
    relay = await startLinkRelay(url());
  });
  afterEach(async () => {
    await relay.close();
  });

  it("a status listener that disconnects on 'connecting' stops the attempt", async () => {
    const client = make();
    client.onStatusChange((status) => {
      if (status === 'connecting') void client.disconnect();
    });
    expect(await outcome(client.connect(relay.url))).toBe('AbortError');
    await sleep(300);
    expect(relay.accepted).toBe(0);
    expect(client.isConnected).toBe(false);
  });

  const target = () => ({ protocol, host: '127.0.0.1', port: Number(new URL(relay.url).port) });

  it('two overlapping connect() calls on a ProtocolManager leave one connection, the last', async () => {
    const manager = new ProtocolManager();
    try {
      const first = manager.connect(target());
      const second = manager.connect(target());
      expect(await outcome(first)).toBe('AbortError');
      expect(await outcome(second)).toBe('connected');
      expect(manager.getClient()).toBe(await second);
      await waitFor(() => relay.live === 1, 3_000, 'only one connection open', 20);
    } finally {
      await manager.disconnect();
    }
    await waitFor(() => relay.live === 0, 3_000, 'no connection open after disconnect()', 20);
  });

  it('disconnect() on a ProtocolManager cancels a connect() in progress', async () => {
    const manager = new ProtocolManager();
    const attempt = manager.connect(target());
    await manager.disconnect();
    expect(await outcome(attempt)).toBe('AbortError');
    await waitFor(() => relay.live === 0, 3_000, 'no connection open', 20);
    expect(manager.getClient()).toBeNull();
  });

  // The `ws` package is what reports two refused addresses with an empty
  // message; Node's own WebSocket (Node 22 on) names no cause at all.
  it('names the refused address of `localhost` with the `ws` package', async () => {
    const free = net.createServer();
    await new Promise<void>((r) => free.listen(0, '127.0.0.1', r));
    const { port } = free.address() as net.AddressInfo;
    await new Promise<void>((r) => free.close(() => r()));

    const before = globalThis.WebSocket;
    globalThis.WebSocket = WsWebSocket as unknown as typeof WebSocket;
    try {
      const client = make();
      const refusal = `ECONNREFUSED 127.0.0.1:${port}`;
      await expect(client.connect(`ws://localhost:${port}`)).rejects.toThrow(refusal);
      expect(client.getLastError()?.message).toContain(refusal);
      await client.disconnect();
    } finally {
      globalThis.WebSocket = before;
    }
  });
});
