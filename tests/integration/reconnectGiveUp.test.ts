import { afterEach, beforeEach, describe, expect, inject, it } from 'vitest';
import { FoxgloveClient } from '../../src/FoxgloveClient';
import { RosbridgeClient } from '../../src/RosbridgeClient';
import type { IProtocolClient, ProtocolClientOptions } from '../../src/types';
import { startLinkRelay, type LinkRelay } from './helpers/linkRelay';
import { waitFor } from './helpers/wait';

/**
 * Each client against a real bridge that goes away mid-connection: the relay
 * in front of it drops the link and stops listening, so every reconnect
 * attempt is refused, as when the bridge or the robot is down. The cycle must
 * end in 'disconnected' with reconnectAttempt at 0 (ADR 0035), with real
 * sockets and real refusal timing.
 */
const transports = [
  {
    name: 'FoxgloveClient',
    url: () => inject('foxgloveUrl'),
    make: (options: ProtocolClientOptions): IProtocolClient => new FoxgloveClient(options),
  },
  {
    name: 'RosbridgeClient',
    url: () => inject('rosbridgeUrl'),
    make: (options: ProtocolClientOptions): IProtocolClient => new RosbridgeClient(options),
  },
];

describe.each(transports)(
  '$name: automatic reconnect giving up against a real bridge',
  ({ url, make }) => {
    let relay: LinkRelay;
    const clients: IProtocolClient[] = [];

    beforeEach(async () => {
      relay = await startLinkRelay(url());
    });

    afterEach(async () => {
      try {
        for (const client of clients.splice(0)) {
          await client.disconnect();
        }
      } finally {
        await relay.close();
      }
    });

    it("ends in 'disconnected' with reconnectAttempt at 0 when the bridge stays away", async () => {
      const client = make({ reconnect: { maxAttempts: 2 } });
      clients.push(client);
      await client.connect(relay.url);
      const statuses: string[] = [];
      client.onStatusChange((s) => statuses.push(`${s}:${client.reconnectAttempt}`));
      statuses.length = 0; // registration replays 'connected'

      await relay.close(); // drops the link and refuses every attempt after it

      // Waits of 1 s and 2 s, plus each refusal.
      await waitFor(() => statuses.at(-1) === 'disconnected:0', 15_000, 'the give-up', 50);
      expect(statuses).toEqual([
        'disconnected:1',
        'connecting:1',
        'error:2',
        'connecting:2',
        'disconnected:0',
      ]);
      expect(client.getLastError()).toBeInstanceOf(Error);
      expect(client.isConnected).toBe(false);

      // Idle: nothing follows past the next wait the default schedule would use.
      await new Promise((r) => setTimeout(r, 4_500));
      expect(statuses).toHaveLength(5);
      expect(client.reconnectAttempt).toBe(0);
    });
  },
);
