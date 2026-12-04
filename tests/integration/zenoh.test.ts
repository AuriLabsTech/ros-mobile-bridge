import { afterEach, beforeEach, describe, expect, inject, it } from 'vitest';
import { ZenohClient } from '../../src/ZenohClient';
import {
  RMW,
  ROS_SETUP,
  execInBridge,
  startInBridge,
  startPublisher,
  stopInBridge,
  stopPublisher,
} from './helpers/fixture';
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

/**
 * Stage 2: the lists from the router's liveliness tokens, on the domain the
 * nodes are on (ADR 0030 decision 13; the fixture runs domain 17).
 */
describe.runIf(RMW === 'rmw_zenoh_cpp')('ZenohClient graph against rmw_zenohd', () => {
  const clients: ZenohClient[] = [];
  const warnings: string[] = [];

  function makeClient(options?: { readTopicEndpoints?: boolean }): ZenohClient {
    const client = new ZenohClient({
      ...options,
      logger: {
        log: () => {},
        warn: (...args: unknown[]) => warnings.push(args.map(String).join(' ')),
        error: () => {},
      },
    });
    clients.push(client);
    return client;
  }

  async function connectedWithLists(options?: {
    readTopicEndpoints?: boolean;
  }): Promise<ZenohClient> {
    const client = makeClient(options);
    await client.connect(inject('zenohUrl')!);
    await waitFor(
      () => client.getDiscoveryState().topics.state === 'available',
      10_000,
      'the topic list',
    );
    return client;
  }

  afterEach(async () => {
    warnings.length = 0;
    for (const client of clients.splice(0)) await client.disconnect();
    await stopInBridge('topic pub.* /zenoh_graph_');
  });

  it("lists the fixture's topics and services on domain 17, both available", async () => {
    const client = await connectedWithLists();
    const topics = await client.getAvailableTopics();
    expect(topics).toContainEqual({
      topic: '/chatter',
      schemaName: 'std_msgs/msg/String',
      encoding: 'cdr',
      source: 'robot',
    });
    expect(client.getAvailableServices()).toContainEqual({
      name: '/fixture/empty',
      type: 'std_srvs/srv/Empty',
    });
    expect(client.getDiscoveryState()).toEqual({
      topics: { state: 'available' },
      services: { state: 'available' },
    });
  });

  it('appears in ros2 node list as ros_mobile_bridge_<8 hex digits>', async () => {
    await connectedWithLists();
    let nodes = '';
    await waitFor(
      async () => {
        nodes = await execInBridge(`${ROS_SETUP} && ros2 node list --no-daemon`);
        return /\/ros_mobile_bridge_[0-9a-f]{8}\b/.test(nodes);
      },
      20_000,
      'the client in ros2 node list',
      1_000,
    );
  }, 30_000);

  it('adds a topic when its publisher starts and drops it when the publisher stops', async () => {
    const client = await connectedWithLists();
    const has = async () =>
      (await client.getAvailableTopics()).some((t) => t.topic === '/zenoh_graph_probe');
    expect(await has()).toBe(false);
    await startPublisher('/zenoh_graph_probe', 'std_msgs/msg/String', '{data: x}', 2);
    await waitFor(has, 15_000, 'the new publisher in the list');
    await stopPublisher('/zenoh_graph_probe');
    await waitFor(async () => !(await has()), 15_000, 'the stopped publisher leaving the list');
  }, 40_000);

  it('stays on domain 17 when a node on another domain shares the router, and warns once naming it', async () => {
    const client = await connectedWithLists();
    await startInBridge(
      "ROS_DOMAIN_ID=3 exec ros2 topic pub -r 2 /zenoh_graph_dom3 std_msgs/msg/String '{data: x}'",
    );
    await waitFor(() => warnings.some((w) => /domain 3/.test(w)), 15_000, 'the domain-3 warning');
    const topics = await client.getAvailableTopics();
    expect(topics.some((t) => t.topic === '/zenoh_graph_dom3')).toBe(false);
    expect(topics.some((t) => t.topic === '/chatter')).toBe(true);
    expect(warnings.filter((w) => /domain 3/.test(w))).toHaveLength(1);
  }, 30_000);

  it('reports who publishes and who subscribes from the tokens (ADR 0025 decision 8)', async () => {
    const client = await connectedWithLists({ readTopicEndpoints: true });
    // Zenoh lists the bridges like any node, and a bridge's subscription from
    // an earlier test file can outlive that test by a moment: wait for the
    // answer to settle, then check it.
    const ask = () =>
      client.getTopicEndpoints([
        '/endpoints/sensor_out',
        '/endpoints/cmd_in',
        '/endpoints/both',
        '/endpoints/nowhere',
      ]);
    const expected = [
      { topic: '/endpoints/sensor_out', publishers: ['/endpoints_sensor'], subscribers: [] },
      { topic: '/endpoints/cmd_in', publishers: [], subscribers: ['/endpoints_listener'] },
      {
        topic: '/endpoints/both',
        publishers: ['/endpoints_relay'],
        subscribers: ['/endpoints_relay'],
      },
      { topic: '/endpoints/nowhere', publishers: [], subscribers: [] },
    ];
    let answer = await ask();
    await waitFor(
      async () => {
        answer = await ask();
        return JSON.stringify(answer) === JSON.stringify(expected);
      },
      10_000,
      'the endpoint topics in the answer',
    ).catch(() => {}); // the assertion below shows the difference
    expect(answer).toEqual(expected);
  }, 30_000);

  it('drops a publisher from its topic when it stops, leaving the side empty', async () => {
    const client = await connectedWithLists({ readTopicEndpoints: true });
    const publishers = async () =>
      (await client.getTopicEndpoints(['/zenoh_graph_side']))[0]?.publishers;
    await startPublisher('/zenoh_graph_side', 'std_msgs/msg/String', '{data: x}', 2);
    await waitFor(async () => ((await publishers())?.length ?? 0) > 0, 15_000, 'the publisher');
    await stopPublisher('/zenoh_graph_side');
    await waitFor(
      async () => (await publishers())?.length === 0,
      15_000,
      'the publisher side empty',
    );
  }, 40_000);
});
