import { afterEach, beforeEach, describe, expect, inject, it } from 'vitest';
import { FoxgloveClient } from '../../src/FoxgloveClient';
import { RosbridgeClient } from '../../src/RosbridgeClient';
import type { IProtocolClient, ProtocolClientOptions } from '../../src/types';
import { startLinkRelay, type LinkRelay } from './helpers/linkRelay';
import { waitFor } from './helpers/wait';

/**
 * The automatic reconnect against a real bridge whose link the relay drops or
 * cuts, for the cases a dropped link, a refused attempt and a bridge that
 * restarts mid-handshake produce. Each client uses the default reconnect
 * limits, so the first wait is 1 s and the second 2 s.
 */
const transports = [
  {
    name: 'FoxgloveClient',
    url: () => inject('foxgloveUrl'),
    make: (options: ProtocolClientOptions = {}): IProtocolClient => new FoxgloveClient(options),
  },
  {
    name: 'RosbridgeClient',
    url: () => inject('rosbridgeUrl'),
    make: (options: ProtocolClientOptions = {}): IProtocolClient => new RosbridgeClient(options),
  },
];

let relay: LinkRelay;
const clients: IProtocolClient[] = [];

afterEach(async () => {
  try {
    for (const client of clients.splice(0)) {
      await client.disconnect();
    }
  } finally {
    await relay.close();
  }
});

describe.each(transports)('$name: reconnect through a link that drops', ({ url, make }) => {
  beforeEach(async () => {
    relay = await startLinkRelay(url());
  });

  it('reads reconnectAttempt 0 after a disconnect() made while the reconnect waits', async () => {
    const client = make();
    clients.push(client);
    await client.connect(relay.url);
    const statuses: string[] = [];
    client.onStatusChange((s) => statuses.push(`${s}:${client.reconnectAttempt}`));
    statuses.length = 0; // registration replays 'connected'

    relay.drop();
    await waitFor(() => statuses.includes('disconnected:1'), 5_000, 'the drop', 20);
    await client.disconnect(); // within the first 1 s wait

    expect(client.reconnectAttempt).toBe(0);
    const accepted = relay.accepted;
    await new Promise((r) => setTimeout(r, 1_500)); // past the wait it cancelled
    expect(relay.accepted).toBe(accepted);
    expect(client.reconnectAttempt).toBe(0);
  });
});

describe('FoxgloveClient: failed reconnect attempts against a real bridge', () => {
  beforeEach(async () => {
    relay = await startLinkRelay(inject('foxgloveUrl'));
  });

  async function connectedClient(): Promise<{ client: IProtocolClient; statuses: string[] }> {
    const client = new FoxgloveClient();
    clients.push(client);
    await client.connect(relay.url);
    const statuses: string[] = [];
    client.onStatusChange((s) => statuses.push(`${s}:${client.reconnectAttempt}`));
    statuses.length = 0;
    return { client, statuses };
  }

  it('keeps the failed attempt in getLastError() after the reconnect that follows succeeds', async () => {
    const { client, statuses } = await connectedClient();

    relay.cutNext(1, 'accept'); // the first attempt fails before the socket opens
    relay.drop();

    await waitFor(() => statuses.at(-1) === 'connected:0', 10_000, 'the reconnect', 20);
    expect(statuses).toEqual([
      'disconnected:1',
      'connecting:1',
      'error:2',
      'connecting:2',
      'connected:0',
    ]);
    expect(client.getLastError()).toBeInstanceOf(Error);
  });

  it('counts a socket that opens and closes before the handshake as a failed attempt, and retries', async () => {
    const { client, statuses } = await connectedClient();

    relay.cutNext(1, 'upgrade'); // the bridge's upgrade answer, then nothing
    relay.drop();

    await waitFor(() => statuses.at(-1) === 'connected:0', 10_000, 'the reconnect', 20);
    expect(statuses).toEqual([
      'disconnected:1',
      'connecting:1',
      'error:2',
      'connecting:2',
      'connected:0',
    ]);
    expect(client.getLastError()).toBeInstanceOf(Error);
    expect(client.isConnected).toBe(true);
  });
});
