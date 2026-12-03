import { afterEach, beforeEach, describe, expect, inject, it } from 'vitest';
import { ZenohClient } from '../../src/ZenohClient';
import { RMW } from './helpers/fixture';
import { startLinkRelay, type LinkRelay } from './helpers/linkRelay';
import { startTlsRelay, type TlsRelay } from './helpers/tlsRelay';
import { waitFor } from './helpers/wait';
import { ZENOH_PROTOCOL_VERSION, zenohInitAckAttempt } from './helpers/readiness';

/**
 * Native Zenoh against the fixture's own `rmw_zenohd`, over the router's
 * `ws/` listener on 7448. Only under `RMB_RMW=rmw_zenoh_cpp`: under the DDS
 * middlewares there is no router, and this file reports as skipped.
 *
 * For now one smoke test: the global `WebSocket` path the library's Zenoh
 * client will use (plain `ws` under Node < 22, unshimmed, see
 * `helpers/ws-global.ts`) reaches the router and completes InitSyn to
 * InitAck in protocol version 9. The Zenoh client's own tests go here once
 * it exists, against the same `/chatter`, `/fixture/empty` and
 * `/fixture/slow` the other two transports test against. The fixture runs
 * ROS domain 17, so every data key starts with `17/` and every liveliness
 * token with `@ros2_lv/17/`.
 */
describe.runIf(RMW === 'rmw_zenoh_cpp')('Zenoh router over WebSocket', () => {
  it('answers an InitSyn with an InitAck in protocol version 9', async () => {
    const url = inject('zenohUrl');
    expect(url).toBeDefined();
    // The runtime's global socket, not the readiness probes' `ws`: undici on
    // Node 22 and later (integration CI), `ws` again below 22.
    const globalSocket = globalThis.WebSocket as unknown as Parameters<
      typeof zenohInitAckAttempt
    >[2];
    const result = await zenohInitAckAttempt(url!, ZENOH_PROTOCOL_VERSION, globalSocket);
    expect(result).toEqual({ ok: true, detail: 'ready' });
  });
});

/**
 * ZenohClient step 1, the session lifecycle, against the real router. A TCP
 * relay sits between client and router so a test can cut, silence or tamper
 * with one client's link while the router keeps running. The `wss://` cases
 * put a TLS-terminating relay in front instead, the shape of the nginx or
 * Caddy proxy a robot owner adds; with its certificate untrusted, the wss
 * case fails (checked 2026-12-03).
 */
describe.runIf(RMW === 'rmw_zenoh_cpp')('ZenohClient session lifecycle against rmw_zenohd', () => {
  let relay: LinkRelay;
  const clients: ZenohClient[] = [];

  function makeClient(): ZenohClient {
    const client = new ZenohClient();
    clients.push(client);
    return client;
  }

  beforeEach(async () => {
    relay = await startLinkRelay(inject('zenohUrl')!);
  });

  afterEach(async () => {
    try {
      for (const client of clients.splice(0)) await client.disconnect();
    } finally {
      await relay.close();
    }
  });

  it('opens a session, then disconnect() closes it and leaves no link open', async () => {
    const client = makeClient();
    await client.connect(relay.url);
    expect(client.isConnected).toBe(true);
    expect(client.getLastError()).toBeNull();

    await client.disconnect();
    expect(client.isConnected).toBe(false);
    await waitFor(() => relay.live === 0, 5_000, 'the router closing the link');
  });

  it('reconnects on its own after the link drops', async () => {
    const client = makeClient();
    await client.connect(relay.url);

    relay.drop();
    await waitFor(() => !client.isConnected, 5_000, 'the drop', 20);
    await waitFor(() => client.isConnected, 15_000, 'the automatic reconnect');
    expect(relay.accepted).toBe(2);
    expect(relay.live).toBe(1);
  });

  it("reports a drop once the router hears nothing from it for the client's lease", async () => {
    const client = makeClient();
    await client.connect(relay.url);

    // The router stops hearing the client's keepalives, as if they were off.
    relay.freezeUpstream();
    const frozenAt = Date.now();
    await waitFor(() => !client.isConnected, 20_000, 'the router ending the session', 100);
    // Not before the 10 s lease the client announced.
    expect(Date.now() - frozenAt).toBeGreaterThanOrEqual(9_000);
  }, 30_000);

  it('names WebSocket pings in getLastError() when one ping ends the session', async () => {
    const client = makeClient();
    await client.connect(relay.url);

    // A client-to-server Ping frame: FIN and opcode 0x9, masked, no payload,
    // mask key zero. The router ends a Zenoh ws session on it.
    await relay.injectUpstream(Uint8Array.of(0x89, 0x80, 0, 0, 0, 0));
    await waitFor(() => !client.isConnected, 10_000, 'the router ending the session', 20);
    expect(client.getLastError()?.message).toMatch(/1005/);
    expect(client.getLastError()?.message).toMatch(/ping/i);
  }, 20_000);

  describe('through a TLS-terminating proxy', () => {
    let proxy: TlsRelay | undefined;
    let untrust: () => void = () => {};

    beforeEach(async () => {
      proxy = await startTlsRelay(inject('zenohUrl')!);
      untrust = proxy.trust();
    });
    afterEach(async () => {
      untrust();
      untrust = () => {};
      await proxy?.close();
      proxy = undefined;
    });

    it('opens the session over wss://', async () => {
      const client = makeClient();
      await client.connect(proxy!.wssUrl);
      expect(client.isConnected).toBe(true);
    });

    it('fails connect() for plain ws:// to the TLS port (the red control)', async () => {
      const client = makeClient();
      await expect(client.connect(proxy!.plainUrl)).rejects.toThrow();
      expect(client.isConnected).toBe(false);
    }, 20_000);
  });
});
