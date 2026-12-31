import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, inject, it, onTestFinished } from 'vitest';
import { FoxgloveClient } from '../../src/FoxgloveClient';
import { RosbridgeClient } from '../../src/RosbridgeClient';
import { ZenohClient } from '../../src/ZenohClient';
import { ProtocolMismatchError, RobotTimeUnknownError } from '../../src/errors';
import { ROBOT_NOW } from '../../src/robotTime';
import { parseLivelinessToken } from '../../src/rmwZenoh/keyExpr';
import { SchemaSources } from '../../src/schemaSources';
import { STANDARD_DEFINITIONS } from '../../src/standardDefinitions';
import type { RosMessage } from '../../src/types';
import type { Sample } from '../../src/zenoh/session';
import {
  RMW,
  ROS_DISTRO,
  ROS_SETUP,
  execInBridge,
  startInBridge,
  startPublisher,
  stopInBridge,
  stopOtherDomains,
  stopPublisher,
} from './helpers/fixture';
import { startLinkRelay, type LinkRelay } from './helpers/linkRelay';
import { startTlsRelay, type TlsRelay } from './helpers/tlsRelay';
import { waitFor } from './helpers/wait';
import { ZENOH_PROTOCOL_VERSION, zenohInitAckAttempt } from './helpers/readiness';
import { openLiveSession } from './helpers/zenohLive';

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
 * Each client pointed at the wrong server, both ways between Zenoh and the
 * two bridges. Measured 2026-12-10 on Jazzy: the Foxglove servers refuse a
 * socket without their subprotocol, the router refuses one with it, and
 * rosbridge closes on our InitSyn with no frame. None of those reaches a
 * browser or React Native as more than a failed socket, so they stay plain
 * errors. The router does answer rosbridge's first JSON with a Zenoh CLOSE
 * frame: that one is a ProtocolMismatchError naming Zenoh.
 */
describe.runIf(RMW === 'rmw_zenoh_cpp')('wrong protocol between Zenoh and the bridges', () => {
  // Every refusal above is immediate; 5 s is half the 10 s connect timeout,
  // so a pass shows the attempt was refused, not timed out.
  const FAST_MS = 5_000;
  const quiet = { logger: { log() {}, warn() {}, error() {} } };

  async function rejection(connect: () => Promise<void>): Promise<{ err: unknown; ms: number }> {
    const t0 = Date.now();
    try {
      await connect();
    } catch (err) {
      return { err, ms: Date.now() - t0 };
    }
    throw new Error('connect resolved against the wrong server');
  }

  it('the rosbridge client at the router reports a Zenoh server and stops', async () => {
    const client = new RosbridgeClient(quiet);
    const statuses: string[] = [];
    client.onStatusChange((s) => statuses.push(s));
    try {
      await client.connect(inject('zenohUrl')!);
      await waitFor(() => statuses.includes('error'), FAST_MS, "status 'error'");
      const err = client.getLastError();
      expect(err).toBeInstanceOf(ProtocolMismatchError);
      expect((err as ProtocolMismatchError).detectedProtocol).toBe('zenoh');
      // No reconnect: before the fix it opened a new socket every second.
      const after = statuses.length;
      await new Promise((r) => setTimeout(r, 2_500));
      expect(statuses.slice(after)).toEqual([]);
    } finally {
      await client.disconnect();
    }
  });

  // Red with the teardown after the announcement in raiseProtocolMismatch: it
  // closed the socket the listener had just opened, and its connect() never
  // settled. No Foxglove bridge reaches this, since it refuses the handshake.
  it('a listener that connects to the bridge on that error gets a working connection', async () => {
    const client = new RosbridgeClient(quiet);
    const statuses: string[] = [];
    let settled: string | null = null;
    client.onStatusChange((s) => {
      statuses.push(s);
      if (s !== 'error' || statuses.filter((x) => x === 'error').length > 1) return;
      client.connect(inject('rosbridgeUrl')).then(
        () => (settled = 'connected'),
        (err: Error) => (settled = `rejected: ${err.message}`),
      );
    });
    try {
      await client.connect(inject('zenohUrl')!);
      await waitFor(() => settled !== null, FAST_MS, 'the second connect() to settle');
      expect(settled).toBe('connected');
      // A call only the bridge can answer: the new socket is the live one.
      await expect(client.callService('/rosapi/get_time', {})).resolves.toHaveProperty('time');
      expect(statuses.slice(statuses.indexOf('error'))).toEqual([
        'error',
        'connecting',
        'connected',
      ]);
      expect(client.getLastError()).toBeNull();
    } finally {
      await client.disconnect();
    }
  });

  it('the Foxglove client at the router is refused at once, a plain error', async () => {
    const client = new FoxgloveClient(quiet);
    const { err, ms } = await rejection(() => client.connect(inject('zenohUrl')!));
    await client.disconnect();
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(ProtocolMismatchError);
    expect(ms).toBeLessThan(FAST_MS);
  });

  it.each([
    ['Foxglove bridge', 'foxgloveUrl'],
    ['Foxglove SDK server', 'foxgloveSdkUrl'],
    ['rosbridge', 'rosbridgeUrl'],
  ] as const)('the Zenoh client at the %s is refused at once, a plain error', async (_, key) => {
    const client = new ZenohClient(quiet);
    const { err, ms } = await rejection(() => client.connect(inject(key)));
    await client.disconnect();
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(ProtocolMismatchError);
    expect(ms).toBeLessThan(FAST_MS);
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
    // Runs after the afterEach, whose `stopInBridge` does not wait: the next
    // test's client must not find domain 3 still there.
    onTestFinished(async () => {
      await stopOtherDomains();
    });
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

  it('a pinned domainId reads the robot on that domain, beside the fixture on 17', async () => {
    onTestFinished(async () => {
      await stopOtherDomains();
    });
    await startInBridge(
      "ROS_DOMAIN_ID=3 exec ros2 topic pub -r 5 /zenoh_graph_dom3 std_msgs/msg/String '{data: pinned}'",
    );
    const client = makeClient();
    await client.connect(inject('zenohUrl')!, { domainId: 3 });
    expect(client.getDomainId()).toBe(3);
    const got: RosMessage[] = [];
    client.subscribe('/zenoh_graph_dom3', (m) => got.push(m));
    await waitFor(() => got.length > 0, 15_000, 'a message from domain 3');
    expect(got[0]!.data).toEqual({ data: 'pinned' });
    expect((await client.getAvailableTopics()).some((t) => t.topic === '/chatter')).toBe(false);
  }, 30_000);

  it('on a topic with two types, waits without a name and delivers the named one', async () => {
    const topic = '/zenoh_graph_two_types';
    await startPublisher(topic, 'std_msgs/msg/String', '{data: x}', 5);
    await startPublisher(topic, 'std_msgs/msg/Int32', '{data: 7}', 5);
    const client = await connectedWithLists();
    const types = async () =>
      (await client.getAvailableTopics()).filter((t) => t.topic === topic).length;
    await waitFor(async () => (await types()) === 2, 15_000, 'both types in the list');
    client.subscribe(topic, () => {});
    expect(client.getSubscriptionState(topic)).toBe('pending');

    const got: RosMessage[] = [];
    client.subscribe(topic, (m) => got.push(m), { schemaName: 'std_msgs/msg/Int32' });
    // Both publish at 5 Hz, so ten messages leave the other type time to arrive.
    await waitFor(() => got.length >= 10, 15_000, 'ten messages of the named type');
    expect(new Set(got.map((m) => m.schemaName))).toEqual(new Set(['std_msgs/msg/Int32']));
    expect(got[0]!.data).toEqual({ data: 7 });
  }, 40_000);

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

/**
 * The latency probe (ADR 0015 decision 5) measures the link only if the
 * router answers it alone (ADR 0016). Every ROS process in the container but
 * the router is frozen with SIGSTOP for a few seconds, under the 10 s Zenoh
 * lease so their sessions survive. A query only a node can answer is the
 * control: it must not finish while they are frozen, or the freeze missed
 * the node and the probe's result would prove nothing.
 */
describe.runIf(RMW === 'rmw_zenoh_cpp')('ZenohClient latency probe against rmw_zenohd', () => {
  /**
   * Every ROS process the entrypoint starts, and the CLI daemon; never
   * rmw_zenohd. Each name's first letter sits in a class (`[r]osbridge`), so
   * the pattern never matches the command line of the shell running pgrep,
   * nor of the commands that shell forks.
   */
  const ROBOT_PROCESSES = [
    'rosbridge',
    'rosapi',
    'foxglove',
    'fixture_nodes',
    'sdk_server',
    'ros2 topic',
    'ros2 launch',
    '_ros2_daemon',
  ]
    .map((name) => `[${name[0]}]${name.slice(1)}`)
    .join('|');
  const EMPTY_SERVICE_KEY = '17/fixture/empty/std_srvs::srv::dds_::Empty_/*';
  const EMPTY_REQUEST_CDR = new Uint8Array([0x00, 0x01, 0x00, 0x00, 0x00]);
  /** The 33-byte attachment rmw_zenoh expects on a request: seq, time in ns, GID. */
  const attachment = (seq: number): Uint8Array => {
    const a = new Uint8Array(33);
    const dv = new DataView(a.buffer);
    dv.setBigInt64(0, BigInt(seq), true);
    dv.setBigInt64(8, BigInt(Date.now()) * 1_000_000n, true);
    a[16] = 16;
    for (let i = 0; i < 16; i++) a[17 + i] = 0xa0 + i;
    return a;
  };

  it('gets its answer from the router while every robot process is frozen', async () => {
    const samples: number[] = [];
    const client = new ZenohClient({ latencyProbeMs: 1_000, onLatency: (ms) => samples.push(ms) });
    const live = await openLiveSession(inject('zenohUrl')!);
    /** Ask `/fixture/empty`; the returned list fills with what came back and when. */
    const askNode = (seq: number): string[] => {
      const t0 = Date.now();
      const events: string[] = [];
      live.session.query(
        EMPTY_SERVICE_KEY,
        { payload: EMPTY_REQUEST_CDR, attachment: attachment(seq), target: 'best-matching' },
        {
          onReply: () => events.push(`reply +${Date.now() - t0}ms`),
          onError: () => events.push(`error +${Date.now() - t0}ms`),
          onFinal: () => events.push(`final +${Date.now() - t0}ms`),
          onSessionEnd: () => {},
        },
      );
      return events;
    };
    try {
      await client.connect(inject('zenohUrl')!);
      await waitFor(() => samples.length >= 1, 10_000, 'a latency sample with the nodes running');
      // The control reaches the node while it runs: a reply, then the final.
      const running = askNode(1);
      await waitFor(() => running.length >= 2, 5_000, 'the running node answering the control');
      expect(running[0]).toMatch(/^reply/);

      await execInBridge(': > /tmp/frozen');
      // Thaw in `finally` from before the STOP: any failure after it must
      // leave no process frozen for the tests that follow.
      try {
        const frozen = await execInBridge(
          `pgrep -f -- '${ROBOT_PROCESSES}' > /tmp/frozen; xargs -r kill -STOP < /tmp/frozen; wc -l < /tmp/frozen`,
        );
        expect(Number(frozen.trim())).toBeGreaterThan(3);
        const before = samples.length;
        const control = askNode(2);
        await new Promise((r) => setTimeout(r, 3_500));
        const states = await execInBridge('ps -o pid,stat,args -p $(paste -sd, /tmp/frozen)');
        expect(control, `a query a frozen node must answer finished; frozen:\n${states}`).toEqual(
          [],
        );
        expect(samples.length - before).toBeGreaterThanOrEqual(2);
      } finally {
        await execInBridge('xargs -r kill -CONT < /tmp/frozen');
      }
    } finally {
      await client.disconnect();
      await live.shutdown();
    }
  }, 40_000);
});

/**
 * ZenohClient stage 3, first slice, against the real router: a subscribe on
 * the fixture's `/chatter` (10 Hz, `{data: integration}`) delivers decoded
 * messages from a supplied schema text, and a subscribe made before its
 * publisher starts turns active when it does (ADR 0004).
 */
describe.runIf(RMW === 'rmw_zenoh_cpp')('ZenohClient subscribe against rmw_zenohd', () => {
  const clients: ZenohClient[] = [];

  async function connected(): Promise<ZenohClient> {
    const client = new ZenohClient({
      schemaTexts: { 'std_msgs/msg/String': 'string data' },
      latencyProbeMs: 0,
    });
    clients.push(client);
    await client.connect(inject('zenohUrl')!);
    await waitFor(
      () => client.getDiscoveryState().topics.state === 'available',
      10_000,
      'the topic list',
    );
    return client;
  }

  afterEach(async () => {
    for (const client of clients.splice(0)) await client.disconnect();
    await stopInBridge('topic pub.* /zenoh_sub_');
  });

  it('delivers /chatter decoded, under its type, from the robot', async () => {
    const client = await connected();
    const received: RosMessage[] = [];
    client.subscribe('/chatter', (m) => received.push(m), { disableAdaptive: true });
    expect(client.getSubscriptionState('/chatter')).toBe('active');
    await waitFor(() => received.length >= 3, 15_000, 'delivery on /chatter');
    expect(received[0]).toMatchObject({
      topic: '/chatter',
      schemaName: 'std_msgs/msg/String',
      encoding: 'cdr',
      data: { data: 'integration' },
    });
  }, 30_000);

  // ADR 0028: the link backlog reads from each sample's HLC stamp, put on
  // the robot side (by the publisher's session or the router). With no
  // stamp the reading stays null, so a number here shows this distro's
  // robot stamps what reaches a client.
  it('reads the link backlog from the stamps on the robot samples', async () => {
    const client = await connected();
    const received: RosMessage[] = [];
    client.subscribe('/chatter', (m) => received.push(m), { disableAdaptive: true });
    expect(client.getLinkBacklogMs()).toBeNull();
    await waitFor(() => received.length >= 5, 15_000, 'delivery on /chatter');
    const backlog = client.getLinkBacklogMs();
    expect(backlog).not.toBeNull();
    expect(backlog).toBeGreaterThanOrEqual(0);
  }, 30_000);

  // ADR 0030 decision 7: with no schema text supplied, a standard type
  // decodes from the bundle, which on Jazzy and later is used only once
  // its type hash is the one in the robot's key. Twist reaches Vector3.
  it("decodes a standard type from the bundle, its type hash the robot's", async () => {
    const warnings: string[] = [];
    const client = new ZenohClient({
      latencyProbeMs: 0,
      logger: {
        log: () => {},
        warn: (...args: unknown[]) => warnings.push(args.map(String).join(' ')),
        error: () => {},
      },
    });
    clients.push(client);
    await client.connect(inject('zenohUrl')!);
    const received: RosMessage[] = [];
    client.subscribe('/zenoh_sub_bundled', (m) => received.push(m), { disableAdaptive: true });
    await startPublisher(
      '/zenoh_sub_bundled',
      'geometry_msgs/msg/Twist',
      '{linear: {x: 1.5}, angular: {z: -0.25}}',
      5,
    );
    await waitFor(() => received.length >= 1, 15_000, 'delivery on the bundled topic');
    expect(received[0]!.data).toEqual({
      linear: { x: 1.5, y: 0, z: 0 },
      angular: { x: 0, y: 0, z: -0.25 },
    });
    expect(warnings.filter((w) => w.includes('type hash'))).toEqual([]);
  }, 40_000);

  // ADR 0030 decision 7, step 3: a type neither supplied nor bundled
  // (lifecycle_msgs is not one of the 14 packages) is read from the
  // publishing node's own `~/get_type_description`. Humble has none.
  it.skipIf(ROS_DISTRO === 'humble')(
    "decodes a type no text covers from the publishing node's own description",
    async () => {
      const warnings: string[] = [];
      const client = new ZenohClient({
        latencyProbeMs: 0,
        logger: {
          log: () => {},
          warn: (...args: unknown[]) => warnings.push(args.map(String).join(' ')),
          error: () => {},
        },
      });
      clients.push(client);
      await client.connect(inject('zenohUrl')!);
      const received: RosMessage[] = [];
      client.subscribe('/zenoh_sub_described', (m) => received.push(m), {
        disableAdaptive: true,
      });
      await startPublisher(
        '/zenoh_sub_described',
        'lifecycle_msgs/msg/State',
        '{id: 3, label: active}',
        5,
      );
      await waitFor(() => received.length >= 1, 20_000, 'delivery on the described topic');
      expect(received[0]).toMatchObject({
        schemaName: 'lifecycle_msgs/msg/State',
        data: { id: 3, label: 'active' },
      });
      expect(warnings).toEqual([]);
    },
    40_000,
  );

  // Stage 6: getSchemaDefinition asks the same nodes, and getSchemaTemplate
  // answers from the description once it is in. Humble has none.
  it.skipIf(ROS_DISTRO === 'humble')(
    "describes a type no text covers from the publishing node's own description",
    async () => {
      const client = new ZenohClient({ latencyProbeMs: 0 });
      clients.push(client);
      await client.connect(inject('zenohUrl')!);
      await startPublisher(
        '/zenoh_schema_described',
        'lifecycle_msgs/msg/State',
        '{id: 3, label: active}',
        5,
      );
      await waitFor(
        async () =>
          (await client.getAvailableTopics()).some((t) => t.topic === '/zenoh_schema_described'),
        20_000,
        'the publisher in the graph',
      );
      expect(client.getSchemaTemplate('lifecycle_msgs/msg/State')).toBeNull();
      const def = await client.getSchemaDefinition('lifecycle_msgs/msg/State');
      expect(def?.root).toBe('lifecycle_msgs/msg/State');
      expect(def?.types['lifecycle_msgs/msg/State']?.fields.map((f) => [f.name, f.type])).toEqual([
        ['id', 'uint8'],
        ['label', 'string'],
      ]);
      expect(client.getSchemaTemplate('lifecycle_msgs/msg/State')).toEqual({ id: 0, label: '' });
    },
    40_000,
  );

  // The same type from a node started with its description service off:
  // raw bytes, and the one warning says why the robot could not help.
  it.skipIf(ROS_DISTRO === 'humble')(
    'delivers raw bytes, naming why, from a node whose description service is off',
    async () => {
      const warnings: string[] = [];
      const client = new ZenohClient({
        latencyProbeMs: 0,
        logger: {
          log: () => {},
          warn: (...args: unknown[]) => warnings.push(args.map(String).join(' ')),
          error: () => {},
        },
      });
      clients.push(client);
      await client.connect(inject('zenohUrl')!);
      const received: RosMessage[] = [];
      client.subscribe('/zenoh_sub_nodesc', (m) => received.push(m), { disableAdaptive: true });
      const waitForNode = await runScript('zenoh_sub_nodesc', [
        'import rclpy',
        'from rclpy.node import Node',
        'from rclpy.parameter import Parameter',
        'from lifecycle_msgs.msg import State',
        'rclpy.init()',
        "n = Node('zenoh_sub_nodesc', parameter_overrides=[",
        "    Parameter('start_type_description_service', Parameter.Type.BOOL, False)])",
        "p = n.create_publisher(State, '/zenoh_sub_nodesc', 10)",
        'def tick():',
        '    p.publish(State(id=3, label="active"))',
        'n.create_timer(0.2, tick)',
        'rclpy.spin(n)',
      ]);
      try {
        await waitForNode(() => received.length >= 1, 20_000, 'delivery on the topic', 200);
        expect(received[0]!.data).toBeInstanceOf(Uint8Array);
        const named = warnings.filter((w) => w.includes('/zenoh_sub_nodesc'));
        expect(named).toHaveLength(1);
        expect(named[0]).toContain(
          `the robot's own description could not be used: /zenoh_sub_nodesc: ` +
            'Service "/zenoh_sub_nodesc/get_type_description" not available',
        );
      } finally {
        await stopInBridge('zenoh_sub_nodesc');
      }
    },
    40_000,
  );

  it('turns a subscription made before the publisher active when it starts', async () => {
    const client = await connected();
    const received: RosMessage[] = [];
    client.subscribe('/zenoh_sub_late', (m) => received.push(m), { disableAdaptive: true });
    expect(client.getSubscriptionState('/zenoh_sub_late')).toBe('pending');
    await startPublisher('/zenoh_sub_late', 'std_msgs/msg/String', '{data: late}', 5);
    await waitFor(() => received.length >= 1, 15_000, 'delivery on the late topic');
    expect(client.getSubscriptionState('/zenoh_sub_late')).toBe('active');
    expect(received[0]!.data).toEqual({ data: 'late' });
  }, 40_000);

  /**
   * ADR 0033 decision 3 through the client. The publishers send every 10 s,
   * so a message seen within 4 s of the subscribe (or of the publisher's
   * start) came from its history: the next live one is 10 s away.
   */
  it('delivers a transient local message published before the subscribe', async () => {
    const client = await connected();
    await startPublisher(
      '/zenoh_sub_tl_before',
      'std_msgs/msg/String',
      '{data: kept}',
      0.1,
      '--qos-durability transient_local --qos-depth 1',
    );
    await waitFor(
      async () =>
        (await client.getAvailableTopics()).some((t) => t.topic === '/zenoh_sub_tl_before'),
      15_000,
      'the latched publisher in the graph',
    );
    // Let its one message go out before the subscription exists.
    await new Promise((r) => setTimeout(r, 1_000));
    const received: RosMessage[] = [];
    client.subscribe('/zenoh_sub_tl_before', (m) => received.push(m), { disableAdaptive: true });
    await waitFor(() => received.length >= 1, 4_000, 'the latched message from history');
    expect(received[0]!.data).toEqual({ data: 'kept' });
  }, 40_000);

  /**
   * Either path may deliver the first message here: the live PUT, or the
   * reply to the query the publisher's token sets off. On Jazzy the query
   * found the cache still empty: with repeat dropping switched off the test
   * stayed green (12-05), so it pins delivery, not the dropping; the next
   * test pins that. The query alone is pinned by the raw test below
   * (`pub/<session id>/**` with a wrong-id red control).
   */
  // A keep-all publisher's token may carry a depth that is no count (0):
  // the query's `_max` must still let its cache answer.
  it('delivers a transient local keep-all message published before the subscribe', async () => {
    const client = await connected();
    await startPublisher(
      '/zenoh_sub_tl_keepall',
      'std_msgs/msg/String',
      '{data: kept all}',
      0.1,
      '--qos-durability transient_local --qos-history keep_all',
    );
    await waitFor(
      async () =>
        (await client.getAvailableTopics()).some((t) => t.topic === '/zenoh_sub_tl_keepall'),
      15_000,
      'the keep-all publisher in the graph',
    );
    await new Promise((r) => setTimeout(r, 1_000));
    const received: RosMessage[] = [];
    client.subscribe('/zenoh_sub_tl_keepall', (m) => received.push(m), { disableAdaptive: true });
    await waitFor(() => received.length >= 1, 4_000, 'the keep-all latched message from history');
    expect(received[0]!.data).toEqual({ data: 'kept all' });
  }, 40_000);

  it('delivers the first message of a transient local publisher that starts after the subscribe, once', async () => {
    const client = await connected();
    const received: RosMessage[] = [];
    client.subscribe('/zenoh_sub_tl_after', (m) => received.push(m), { disableAdaptive: true });
    await startPublisher(
      '/zenoh_sub_tl_after',
      'std_msgs/msg/String',
      '{data: first}',
      0.1,
      '--qos-durability transient_local --qos-depth 1',
    );
    await waitFor(() => received.length >= 1, 8_000, 'the first latched message');
    expect(received[0]!.data).toEqual({ data: 'first' });
    // The next live message is 10 s after the first; a second copy within 3 s is a repeat.
    await new Promise((r) => setTimeout(r, 3_000));
    expect(received).toHaveLength(1);
  }, 40_000);

  /**
   * A topic that turns all transient local when its volatile publisher stops
   * asks the latched publisher's cache, which holds a sample already
   * delivered live: the reply repeats it, stamp and all, every time. Only the
   * client's stamp check keeps it to one copy; a repeat shows as two
   * messages with one receive time (the sample's stamp). The red control is
   * the run with repeat dropping switched off.
   */
  it('a latched sample already delivered live is not delivered again by the history query', async () => {
    const client = await connected();
    await startPublisher(
      '/zenoh_sub_tl_mixed',
      'std_msgs/msg/String',
      '{data: latched}',
      0.2,
      '--qos-durability transient_local --qos-depth 1',
    );
    await startPublisher(
      '/zenoh_sub_tl_mixed',
      'std_msgs/msg/String',
      '{data: volatile}',
      0.2,
      '--qos-durability volatile',
    );
    const publishers = async () =>
      (await client.getAvailableTopics()).find((t) => t.topic === '/zenoh_sub_tl_mixed');
    await waitFor(async () => (await publishers()) !== undefined, 15_000, 'the mixed topic');
    // Both publishers in the graph before the subscribe, so it starts volatile.
    await new Promise((r) => setTimeout(r, 1_000));
    const latched: RosMessage[] = [];
    client.subscribe(
      '/zenoh_sub_tl_mixed',
      (m) => {
        if ((m.data as { data: string }).data === 'latched') latched.push(m);
      },
      { disableAdaptive: true },
    );
    await waitFor(() => latched.length >= 1, 10_000, 'a latched sample delivered live');
    await stopInBridge('durability volatile /zenoh_sub_tl_mixed ');
    // The volatile publisher's token leaving sets off the query; its reply
    // comes well inside 3 s on the fixture.
    await new Promise((r) => setTimeout(r, 3_000));
    const times = latched.map((m) => `${m.receiveTime.sec}.${m.receiveTime.nsec}`);
    expect(new Set(times).size).toBe(times.length);
  }, 40_000);

  /**
   * ADR 0033 decision 3, on a raw session: a transient local publisher's
   * cache answers one query on `<topic key>/@adv/**` with `_anyke`, replying
   * on the sample's own key; without `_anyke` the cache may not reply on that
   * disjoint key, so the same query ends with no reply (the red control).
   * The per-publisher form the client sends for a publisher that joins
   * later, `<topic key>/@adv/pub/<its session id>/**`, reaches that cache
   * and no other: a wrong session id gets nothing (its red control).
   */
  it('a transient local cache answers the @adv history query only with _anyke', async () => {
    await startPublisher(
      '/zenoh_sub_latched',
      'std_msgs/msg/String',
      '{data: latched}',
      1,
      '--qos-durability transient_local --qos-depth 1',
    );
    const live = await openLiveSession(inject('zenohUrl')!);
    try {
      const ask = (parameters: string, adv = '**') =>
        new Promise<string[]>((resolve) => {
          const keys: string[] = [];
          live.session.query(
            `17/zenoh_sub_latched/*/*/@adv/${adv}`,
            { target: 'all', consolidation: 'none', parameters },
            {
              onReply: (key, sample) =>
                keys.push(`${key} ${new TextDecoder().decode(sample.payload)}`),
              onError: () => keys.push('error'),
              onFinal: () => resolve(keys),
              onSessionEnd: () => resolve(keys),
            },
          );
        });
      let replies: string[] = [];
      await waitFor(
        async () => (replies = await ask('_max=1;_anyke')).length > 0,
        15_000,
        'a history reply with _anyke',
      );
      expect(replies).toHaveLength(1);
      expect(replies[0]).toMatch(
        /^17\/zenoh_sub_latched\/std_msgs::msg::dds_::String_\/\S+ .*latched/,
      );
      expect(await ask('_max=1')).toEqual([]);

      // The publisher's session id, from its MP token.
      const interest = live.session.interest('@ros2_lv/17/**', 'current');
      await waitFor(() => live.finals.includes(interest), 10_000, 'the liveliness view');
      const zid = live.tokens
        .map((t) => parseLivelinessToken(t.key))
        .find((e) => e?.kind === 'publisher' && e.name === '/zenoh_sub_latched')?.node.zid;
      expect(zid).toBeDefined();
      expect(await ask('_max=1;_anyke', `pub/${zid}/**`)).toHaveLength(1);
      expect(await ask('_max=1;_anyke', `pub/${'f'.repeat(32)}/**`)).toEqual([]);

      // The client drops a history reply that repeats a live sample by its
      // stamp: the cache's copy carries the live copy's stamp. The publisher
      // sends every second, so a reply may already hold a newer sample than
      // the last push; ask until one reply matches it.
      const stampOf = (s: Sample) => (s.timestamp ? `${s.timestamp.time}` : 'none');
      live.session.declareSubscriber('17/zenoh_sub_latched/*/*');
      await waitFor(() => live.pushes.length > 0, 5_000, 'a live sample');
      expect(stampOf(live.pushes[0]!.sample)).not.toBe('none');
      await waitFor(
        () =>
          new Promise<boolean>((resolve) => {
            const stamps: string[] = [];
            live.session.query(
              '17/zenoh_sub_latched/*/*/@adv/**',
              { target: 'all', consolidation: 'none', parameters: '_max=1;_anyke' },
              {
                onReply: (_key, sample) => stamps.push(stampOf(sample)),
                onError: () => resolve(false),
                onFinal: () =>
                  resolve(stamps.some((s) => live.pushes.some((p) => stampOf(p.sample) === s))),
                onSessionEnd: () => resolve(false),
              },
            );
          }),
        10_000,
        'a history reply stamped as its live copy',
      );
    } finally {
      await live.shutdown();
    }
  }, 40_000);
});

describe.runIf(RMW === 'rmw_zenoh_cpp')('ZenohClient publish against rmw_zenohd', () => {
  const clients: ZenohClient[] = [];

  afterEach(async () => {
    for (const client of clients.splice(0)) await client.disconnect();
  });

  async function connected(): Promise<ZenohClient> {
    const client = new ZenohClient({ latencyProbeMs: 0 });
    clients.push(client);
    await client.connect(inject('zenohUrl')!);
    await waitFor(
      () => client.getDiscoveryState().topics.state === 'available',
      10_000,
      'the topic list',
    );
    return client;
  }

  /**
   * Publish `message` every 300 ms until `ros2 topic echo --once` on the
   * robot prints one, and return what it printed: `''` when it printed
   * nothing in 25 s. The robot's subscriber matches the data key's type
   * hash, so a wrong hash prints nothing.
   */
  async function echoedOnRobot(
    client: ZenohClient,
    topic: string,
    type: string,
    message: Record<string, unknown>,
  ): Promise<string> {
    let done = false;
    const printed = execInBridge(
      `${ROS_SETUP} && timeout 25 ros2 topic echo --once --no-daemon ${topic} ${type}`,
      30_000,
    )
      // `timeout` ends the echo with an error when nothing arrived.
      .catch(() => '')
      .finally(() => {
        done = true;
      });
    while (!done) {
      client.publish(topic, type, message);
      await new Promise((r) => setTimeout(r, 300));
    }
    return printed;
  }

  // A nested standard type from the bundle: Twist reaches Vector3, so its
  // type hash is computed over both, and the robot's echo matches it.
  it('the robot receives a bundled type the client publishes', async () => {
    const client = await connected();
    const printed = await echoedOnRobot(client, '/zenoh_pub_twist', 'geometry_msgs/msg/Twist', {
      linear: { x: 0.5, y: 0, z: 0 },
      angular: { x: 0, y: 0, z: -0.25 },
    });
    expect(printed).toMatch(/linear:\s*\n\s*x: 0\.5/);
    expect(printed).toMatch(/angular:[\s\S]*z: -0\.25/);
  }, 40_000);

  // ADR 0030 decision 7, step 3, publishing: lifecycle_msgs is neither
  // supplied nor bundled, so the definition comes from the echo node's own
  // description, the node that subscribes to it. Publishes made while that
  // node is asked are dropped. Humble has no description service.
  it.skipIf(ROS_DISTRO === 'humble')(
    "the robot receives a type no text covers, through its subscriber node's own description",
    async () => {
      const client = await connected();
      const printed = await echoedOnRobot(
        client,
        '/zenoh_pub_described',
        'lifecycle_msgs/msg/State',
        { id: 3, label: 'active' },
      );
      expect(printed).toMatch(/id: 3/);
      expect(printed).toMatch(/label: active/);
    },
    40_000,
  );

  it('the robot sees the client as the publisher of its topic', async () => {
    const client = await connected();
    client.ensureAdvertised('/zenoh_pub_info', 'std_msgs/msg/String');
    let info = '';
    await waitFor(
      async () => {
        info = await execInBridge(`${ROS_SETUP} && ros2 topic info -v --no-daemon /zenoh_pub_info`);
        return /Publisher count: 1/.test(info);
      },
      20_000,
      'the client as publisher in ros2 topic info',
      1_000,
    );
    expect(info).toMatch(/Node name: ros_mobile_bridge_[0-9a-f]{8}/);
    expect(info).toContain('std_msgs/msg/String');
  }, 30_000);

  // ADR 0037 decision 4: robot time from the source time in the rmw
  // attachment of each live sample, here the fixture's /chatter. The robot's
  // echo prints the stamp, which must be its own clock, to the second.
  it('stamps ROBOT_NOW with robot time learned from the samples it receives', async () => {
    const client = await connected();
    // The robot container shares this machine's clock, so the stamp alone
    // cannot tell the estimate from the device's clock: with no sample yet,
    // there is no estimate, and the publish must refuse.
    expect(() =>
      client.publish('/zenoh_pub_stamped', 'std_msgs/msg/Header', {
        stamp: ROBOT_NOW,
        frame_id: 'base_link',
      }),
    ).toThrow(RobotTimeUnknownError);
    client.subscribe('/chatter', () => {}, { disableAdaptive: true });
    await waitFor(
      () => client.getRobotTimeStatus().source === 'estimate',
      15_000,
      'robot time from /chatter',
    );
    const printed = await echoedOnRobot(client, '/zenoh_pub_stamped', 'std_msgs/msg/Header', {
      stamp: ROBOT_NOW,
      frame_id: 'base_link',
    });
    const robotSec = Number((await execInBridge('date +%s')).trim());
    const sec = Number(/sec: (\d+)/.exec(printed)?.[1]);
    expect(printed).toContain('frame_id: base_link');
    expect(Math.abs(sec - robotSec)).toBeLessThanOrEqual(3);
  }, 60_000);

  // ADR 0037 decision 4 under sim time: a node with use_sim_time subscribes
  // to /clock itself, so the graph marks the whole robot as on sim time, and
  // the stamp comes from the /clock samples the client subscribes to.
  it('stamps ROBOT_NOW from /clock for a node on sim time', async () => {
    const listener =
      `python3 -c "import rclpy; from rclpy.node import Node; from rclpy.parameter import Parameter; ` +
      `from std_msgs.msg import Header; rclpy.init(); ` +
      `n = Node('zenoh_sim_listener', parameter_overrides=[Parameter('use_sim_time', value=True)]); ` +
      `n.create_subscription(Header, '/zenoh_sim_cmd', ` +
      `lambda m: open('/tmp/zenoh_sim_stamp', 'w').write(str(m.stamp.sec)), 10); rclpy.spin(n)"`;
    try {
      await execInBridge('rm -f /tmp/zenoh_sim_stamp');
      await startInBridge(listener);
      await startInBridge(
        `ros2 topic pub -r 10 /clock rosgraph_msgs/msg/Clock "{clock: {sec: 4242}}"`,
      );
      const client = await connected();
      client.subscribe('/clock', () => {}, { disableAdaptive: true });
      await waitFor(
        () => {
          const s = client.getRobotTimeStatus();
          return s.simTime === true && s.source === 'estimate';
        },
        20_000,
        'sim time from /clock',
      );
      let stamp = '';
      await waitFor(
        async () => {
          try {
            client.publish('/zenoh_sim_cmd', 'std_msgs/msg/Header', {
              stamp: ROBOT_NOW,
              frame_id: 'base_link',
            });
          } catch (err) {
            // Retried until the deadline: the assertion below says which clock won.
            if (!(err instanceof RobotTimeUnknownError)) throw err;
          }
          stamp = await execInBridge('cat /tmp/zenoh_sim_stamp 2>/dev/null || true');
          return stamp.trim() !== '';
        },
        20_000,
        'the sim-time node receiving a stamped Header',
        300,
      );
      expect(stamp.trim()).toBe('4242');
    } finally {
      await stopInBridge('python3 -c import rclpy');
      await stopInBridge('ros2 topic pub -r 10 /clock');
    }
  }, 60_000);

  // ADR 0018 and 0026 on Zenoh: the stop an app queues right before
  // disconnect(), behind a burst, reaches the robot. Zenoh sends no fence:
  // the router handles a link's messages and its CLOSE in arrival order, and
  // waiting for a router reply before closing lost no fewer messages under
  // load. Only the stop is asserted: on a loaded robot a burst can lose
  // messages with or without a disconnect, so an exact count would go red on
  // load, not on the close.
  it('the robot receives the stop that ends a burst published right before disconnect()', async () => {
    const N = 200;
    // Writes "<warm-up seen> <burst messages counted> <stop seen>"
    // atomically; warm-ups (data -1) are not counted in the burst.
    const counterScript = [
      'import os, rclpy',
      'from rclpy.node import Node',
      'from rclpy.qos import QoSProfile',
      'from std_msgs.msg import Int32',
      'rclpy.init()',
      "n = Node('zenoh_burst_counter')",
      's = {"count": 0, "stop": 0, "warm": 0}',
      'def on(m):',
      '    if m.data < 0: s["warm"] = 1',
      '    else: s["count"] += 1',
      `    if m.data == ${N - 1}: s["stop"] = 1`,
      "    open('/tmp/zenoh_burst.tmp', 'w').write(f\"{s['warm']} {s['count']} {s['stop']}\")",
      "    os.replace('/tmp/zenoh_burst.tmp', '/tmp/zenoh_burst')",
      "n.create_subscription(Int32, '/zenoh_burst', on, QoSProfile(depth=1000))",
      'rclpy.spin(n)',
    ].join('\n');
    const read = async (): Promise<{ warm: boolean; count: number; stop: boolean }> => {
      const [warm, count, stop] = (
        await execInBridge('cat /tmp/zenoh_burst 2>/dev/null || echo 0 0 0')
      )
        .trim()
        .split(/\s+/)
        .map(Number);
      return { warm: warm === 1, count: count ?? 0, stop: stop === 1 };
    };
    try {
      const b64 = Buffer.from(counterScript).toString('base64');
      await execInBridge(
        `rm -f /tmp/zenoh_burst && echo ${b64} | base64 -d > /tmp/zenoh_burst_counter.py`,
      );
      await startInBridge('exec python3 /tmp/zenoh_burst_counter.py');
      const client = await connected();
      // Warm up until the counter's subscription has matched.
      await waitFor(
        async () => {
          client.publish('/zenoh_burst', 'std_msgs/msg/Int32', { data: -1 });
          return (await read()).warm;
        },
        20_000,
        'the counter receiving a warm-up message',
        300,
      );

      for (let i = 0; i < N - 1; i++)
        client.publish('/zenoh_burst', 'std_msgs/msg/Int32', { data: i });
      client.publish(
        '/zenoh_burst',
        'std_msgs/msg/Int32',
        { data: N - 1 },
        { priority: 'control' },
      );
      await client.disconnect();

      // A missing stop fails on the assertion, naming the count, not on a wait.
      let seen = await read();
      for (const deadline = Date.now() + 10_000; !seen.stop && Date.now() < deadline; ) {
        await new Promise((r) => setTimeout(r, 200));
        seen = await read();
      }
      expect(seen.stop, `stop not received; ${seen.count} of ${N} counted`).toBe(true);
    } finally {
      await stopInBridge('zenoh_burst_counter.py');
    }
  }, 60_000);
});

/**
 * Writes `lines` as `/tmp/<name>.py` in the robot container and starts it
 * there, its stderr in `/tmp/<name>.log`. Returns `waitFor` for the script's
 * effects: on a timeout its message ends with the last lines of that log.
 * The script runs detached, so without them an error that ends it (an
 * `ImportError`) reads as a wait timing out.
 */
async function runScript(name: string, lines: string[]): Promise<typeof waitFor> {
  const b64 = Buffer.from(lines.join('\n')).toString('base64');
  const log = `/tmp/${name}.log`;
  // The old log goes first: a script that never starts must not show the
  // last run's error (the container outlives runs under RMB_INTEGRATION_KEEP).
  await execInBridge(`rm -f ${log} && echo ${b64} | base64 -d > /tmp/${name}.py`);
  await startInBridge(`exec python3 /tmp/${name}.py 2> ${log}`);
  return async (...args) => {
    try {
      await waitFor(...args);
    } catch (err) {
      const tail = await execInBridge(`tail -n 20 ${log} 2>&1`).catch(
        (e: unknown) => `(could not read it: ${e instanceof Error ? e.message : String(e)})`,
      );
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(`${message}\n${log} ends with:\n${tail.trimEnd() || '(empty)'}`);
    }
  };
}

/**
 * A message far larger than one batch crosses between the client and a ROS
 * node, each way, byte for byte: the session layer splits what the client
 * sends into fragments, and puts back together what rmw_zenoh splits on the
 * robot. Run on every distro the CI matrix carries, since each ships its own
 * zenoh version. The bytes follow a pattern, so a fragment lost, repeated or
 * placed out of order shows as a wrong byte, not only a wrong length.
 */
describe.runIf(RMW === 'rmw_zenoh_cpp')('ZenohClient 2 MB message against rmw_zenohd', () => {
  const SIZE = 2_000_000;
  const TYPE = 'std_msgs/msg/UInt8MultiArray';
  const pattern = (): Uint8Array => Uint8Array.from({ length: SIZE }, (_, i) => (i * 7 + 3) % 251);
  const clients: ZenohClient[] = [];

  async function connected(): Promise<ZenohClient> {
    const client = new ZenohClient({ latencyProbeMs: 0 });
    clients.push(client);
    await client.connect(inject('zenohUrl')!);
    await waitFor(
      () => client.getDiscoveryState().topics.state === 'available',
      10_000,
      'the topic list',
    );
    return client;
  }

  afterEach(async () => {
    for (const client of clients.splice(0)) await client.disconnect();
    await stopInBridge('zenoh_big_');
  });

  it('receives 2 MB from a ROS node, every byte in place', async () => {
    const waitForNode = await runScript('zenoh_big_pub', [
      'import array, rclpy',
      'from rclpy.node import Node',
      'from std_msgs.msg import UInt8MultiArray',
      'rclpy.init()',
      "n = Node('zenoh_big_pub')",
      `p = n.create_publisher(UInt8MultiArray, '/zenoh_big_down', 10)`,
      'm = UInt8MultiArray()',
      `m.data = array.array('B', ((i * 7 + 3) % 251 for i in range(${SIZE})))`,
      'n.create_timer(1.0, lambda: p.publish(m))',
      'rclpy.spin(n)',
    ]);
    const client = await connected();
    const received: RosMessage[] = [];
    client.subscribe('/zenoh_big_down', (m) => received.push(m), { disableAdaptive: true });
    await waitForNode(() => received.length >= 1, 30_000, 'the 2 MB message from the robot');

    const data = (received[0]!.data as { data: Uint8Array }).data;
    expect(data).toBeInstanceOf(Uint8Array);
    expect(data.length).toBe(SIZE);
    const expected = pattern();
    // Not toEqual, which walks 2 MB element by element (seconds). -1: every byte matches.
    expect(
      data.findIndex((b, i) => b !== expected[i]),
      'index of the first wrong byte',
    ).toBe(-1);
  }, 60_000);

  it('sends 2 MB that a ROS node receives, every byte in place', async () => {
    // Writes "<length> <sha256>" of the first message atomically.
    const waitForNode = await runScript('zenoh_big_sub', [
      'import hashlib, os, rclpy',
      'from rclpy.node import Node',
      'from std_msgs.msg import UInt8MultiArray',
      'rclpy.init()',
      "n = Node('zenoh_big_sub')",
      'def on(m):',
      '    b = bytes(m.data)',
      "    open('/tmp/zenoh_big.tmp', 'w').write(f'{len(b)} {hashlib.sha256(b).hexdigest()}')",
      "    os.replace('/tmp/zenoh_big.tmp', '/tmp/zenoh_big')",
      `n.create_subscription(UInt8MultiArray, '/zenoh_big_up', on, 10)`,
      'rclpy.spin(n)',
    ]);
    await execInBridge('rm -f /tmp/zenoh_big');
    const client = await connected();
    const bytes = pattern();
    const message = { layout: { dim: [], data_offset: 0 }, data: bytes };
    let seen = '';
    // Resent until the node's subscription has matched and one arrived.
    await waitForNode(
      async () => {
        client.publish('/zenoh_big_up', TYPE, message);
        seen = (await execInBridge('cat /tmp/zenoh_big 2>/dev/null || true')).trim();
        return seen !== '';
      },
      30_000,
      'the robot receiving the 2 MB message',
      1_000,
    );
    const sha = createHash('sha256').update(bytes).digest('hex');
    expect(seen).toBe(`${SIZE} ${sha}`);
  }, 60_000);
});

/**
 * ADR 0030 decision 7 against every robot that writes type hashes: for each
 * message type in the library's bundle, the REP-2011 hash the library
 * computes from its text equals the hash rmw_zenoh writes into a publisher's
 * token for that type. A ROS node on the robot declares one publisher per
 * type; a raw session reads their tokens. Humble writes no hash.
 */
describe.runIf(RMW === 'rmw_zenoh_cpp' && ROS_DISTRO !== 'humble')(
  'bundled type hashes against rmw_zenohd',
  () => {
    const TYPES = Object.keys(STANDARD_DEFINITIONS).filter((k) => k.includes('/msg/'));
    const NODE = 'zenoh_hash_check';
    const topicOf = (type: string): string => `/${NODE}/${type.replace('/msg/', '/')}`;

    afterEach(async () => {
      await stopInBridge(NODE);
    });

    /**
     * The hash in each of the node's publisher tokens, by ROS type; `''` for
     * a type this distro does not have.
     */
    async function robotHashes(): Promise<Map<string, string>> {
      await execInBridge(`rm -f /tmp/${NODE}_missing`);
      const waitForNode = await runScript(NODE, [
        'import os, rclpy',
        'from rclpy.node import Node',
        'from rosidl_runtime_py.utilities import get_message',
        'rclpy.init()',
        `n = Node('${NODE}')`,
        `types = ${JSON.stringify(TYPES.map((t) => [t, topicOf(t)]))}`,
        'missing, keep = [], []',
        // Only a failed type lookup means "not on this distro"; any other
        // failure ends the script, and the wait below times out with the
        // end of the script's log.
        'for t, topic in types:',
        '    try:',
        '        cls = get_message(t)',
        '    except (ImportError, AttributeError, ValueError):',
        '        missing.append(t)',
        '        continue',
        '    keep.append(n.create_publisher(cls, topic, 1))',
        `open('/tmp/${NODE}.tmp', 'w').write('\\n'.join(missing))`,
        `os.replace('/tmp/${NODE}.tmp', '/tmp/${NODE}_missing')`,
        'rclpy.spin(n)',
      ]);
      let missing: string[] = [];
      await waitForNode(
        async () => {
          const out = await execInBridge(`cat /tmp/${NODE}_missing 2>/dev/null || echo -n '?'`);
          if (out === '?') return false;
          missing = out.split('\n').filter(Boolean);
          return true;
        },
        30_000,
        'the hash-check node to declare its publishers',
        500,
      );
      const live = await openLiveSession(inject('zenohUrl')!);
      try {
        const hashes = new Map<string, string>(missing.map((t) => [t, '']));
        await waitForNode(
          async () => {
            live.tokens.length = 0;
            const interest = live.session.interest('@ros2_lv/17/**', 'current');
            try {
              await waitFor(() => live.finals.includes(interest), 5_000, 'the liveliness view');
            } catch {
              return false; // a slow view: ask again within the outer budget
            }
            for (const t of live.tokens) {
              const e = parseLivelinessToken(t.key);
              // The node's own /rosout and /parameter_events are not asked about.
              if (e?.kind === 'publisher' && e.node.name === NODE && TYPES.includes(e.rosType)) {
                hashes.set(e.rosType, e.hashSegment);
              }
            }
            return TYPES.every((t) => hashes.has(t));
          },
          30_000,
          'a token for every bundled type',
          1_000,
        );
        return hashes;
      } finally {
        await live.shutdown();
      }
    }

    it('computes the hash in the robot token for every bundled message type', async () => {
      const robot = await robotHashes();
      // ros2/common_interfaces da15991 (2025-06) removed the deprecated
      // Pose2D after Kilted; the bundle keeps it for Jazzy and Kilted robots.
      const absent = ['lyrical', 'rolling'].includes(ROS_DISTRO)
        ? ['geometry_msgs/msg/Pose2D']
        : [];
      expect(TYPES.filter((t) => robot.get(t) === '')).toEqual(absent);

      const sources = new SchemaSources();
      const wrong: Record<string, { computed: string | null; robot: string }> = {};
      for (const type of TYPES.filter((t) => robot.get(t) !== '')) {
        const computed = sources.local(type, 'current')?.typeHash?.() ?? null;
        if (computed !== robot.get(type)) wrong[type] = { computed, robot: robot.get(type)! };
      }
      expect(wrong, `${Object.keys(wrong).length} of ${TYPES.length} types differ`).toEqual({});

      // One field changed (z read as float32) gives another hash.
      const planted = new SchemaSources({
        'geometry_msgs/msg/Vector3': 'float64 x\nfloat64 y\nfloat32 z',
      });
      const changed = planted.local('geometry_msgs/msg/Vector3', 'current')?.typeHash?.();
      expect(changed).toMatch(/^RIHS01_[0-9a-f]{64}$/);
      expect(robot.get('geometry_msgs/msg/Vector3')).toMatch(/^RIHS01_[0-9a-f]{64}$/);
      expect(changed).not.toBe(robot.get('geometry_msgs/msg/Vector3'));
    }, 120_000);
  },
);

/**
 * Stage 5: `callService` against ROS service servers through rmw_zenohd. The
 * key comes from the server's SS token, its exact hash included; a server
 * that ends the call without a reply rejects it at once (ADR 0030 decision
 * 6). The parameter surface over Zenoh is in `parameters.test.ts`.
 */
describe.runIf(RMW === 'rmw_zenoh_cpp')('ZenohClient services against rmw_zenohd', () => {
  // The fixture image has no example_interfaces, so the stand-in for the
  // usual add_two_ints demo is a std_srvs SetBool server: data both ways.
  const SERVICE = '/zenoh_set_bool';
  const SET_BOOL_TEXT = { 'std_srvs/srv/SetBool': 'bool data\n---\nbool success\nstring message' };
  const clients: ZenohClient[] = [];

  async function connected(schemaTexts?: Record<string, string>): Promise<ZenohClient> {
    const client = new ZenohClient({ latencyProbeMs: 0, ...(schemaTexts && { schemaTexts }) });
    clients.push(client);
    await client.connect(inject('zenohUrl')!);
    return client;
  }

  /** Starts a SetBool server on {@link SERVICE} and waits until `client` sees it. */
  async function setBoolServer(client: ZenohClient): Promise<void> {
    const waitForNode = await runScript('zenoh_set_bool_server', [
      'import rclpy',
      'from rclpy.node import Node',
      'from std_srvs.srv import SetBool',
      'rclpy.init()',
      "n = Node('zenoh_set_bool_server')",
      'def flip(req, resp):',
      '    resp.success = not req.data',
      "    resp.message = 'got ' + str(req.data)",
      '    return resp',
      `n.create_service(SetBool, '${SERVICE}', flip)`,
      'rclpy.spin(n)',
    ]);
    await waitForNode(
      () => client.getAvailableServices().some((s) => s.name === SERVICE),
      30_000,
      'the SetBool server in the graph',
      200,
    );
  }

  afterEach(async () => {
    for (const client of clients.splice(0)) await client.disconnect();
    await stopInBridge('zenoh_set_bool_server');
  });

  it('calls a service with data both ways and reads the response', async () => {
    const client = await connected(SET_BOOL_TEXT);
    await setBoolServer(client);
    await expect(client.callService(SERVICE, { data: true })).resolves.toEqual({
      success: false,
      message: 'got True',
    });
  }, 60_000);

  // Humble keys carry no type hash, so there is nothing to compute or check.
  it.skipIf(ROS_DISTRO === 'humble')(
    "computes the hash in the robot's SS tokens for SetBool and the parameter services",
    async () => {
      const client = await connected(SET_BOOL_TEXT);
      await setBoolServer(client);
      const checked = [
        'std_srvs/srv/SetBool',
        'rcl_interfaces/srv/DescribeParameters',
        'rcl_interfaces/srv/GetParameterTypes',
        'rcl_interfaces/srv/GetParameters',
        'rcl_interfaces/srv/ListParameters',
        'rcl_interfaces/srv/SetParameters',
        'rcl_interfaces/srv/SetParametersAtomically',
      ];
      // Every type the server node serves, with the hash its SS token carries.
      // A second session's one-off view of the liveliness tokens can come back
      // before the server's tokens reach it (CI, Rolling, 12-07), so ask again
      // with a fresh view until every checked type is in it.
      const robot = new Map<string, string>();
      const live = await openLiveSession(inject('zenohUrl')!);
      try {
        // A round whose view never ends is retried, and running out of time
        // falls through to the expect below, which names the missing types.
        const deadline = Date.now() + 20_000;
        while (!checked.every((t) => robot.has(t)) && Date.now() < deadline) {
          const interest = live.session.interest('@ros2_lv/17/**', 'current');
          await waitFor(() => live.finals.includes(interest), 5_000).catch(() => {});
          for (const t of live.tokens) {
            const e = parseLivelinessToken(t.key);
            if (e?.kind === 'service-server' && e.node.name === 'zenoh_set_bool_server') {
              if (t.kind === 'declare') robot.set(e.rosType, e.hashSegment);
              else robot.delete(e.rosType);
            }
          }
          if (!checked.every((t) => robot.has(t))) await new Promise((r) => setTimeout(r, 500));
        }
      } finally {
        await live.shutdown();
      }
      expect(checked.filter((t) => !/^RIHS01_/.test(robot.get(t) ?? ''))).toEqual([]);

      // The lookup a call makes, keeping every hash it weighed.
      const sources = new SchemaSources(SET_BOOL_TEXT);
      const wrong: Record<string, { computed: (string | null)[]; robot: string }> = {};
      for (const type of checked) {
        const hash = robot.get(type)!;
        const computed: (string | null)[] = [];
        const found = sources.local(`${type}_Request`, 'current', (f) => {
          computed.push(f.serviceTypeHash?.() ?? null);
          return f.serviceTypeHash?.() === hash;
        });
        if (!found) wrong[type] = { computed, robot: hash };
      }
      expect(wrong).toEqual({});
    },
    // Connect (10 s) and server start (30 s) plus the token rounds (20 s and
    // one last 5 s round) stay inside it, so a miss reaches the expect above.
    90_000,
  );

  // On Humble the text goes out as written, and the server it would reach
  // is the fixture's /params/demo, which dies on a request it cannot read.
  it.skipIf(ROS_DISTRO === 'humble')(
    "a supplied text the robot's hash refuses gives way to the bundled one",
    async () => {
      // A GetParameters text the robot does not serve: sent as written, the
      // server could not read it and the call would end with no answer.
      const client = await connected({
        'rcl_interfaces/srv/GetParameters': 'uint8 x\n---\nuint8 y',
      });
      await expect(
        client.callService('/params/demo/get_parameters', { names: ['ro'] }),
      ).resolves.toEqual({ values: [expect.objectContaining({ type: 2, integer_value: 7n })] });
    },
  );

  it('a call made right after connect() waits for the graph and goes out', async () => {
    const client = await connected();
    await expect(client.callService('/params/demo/list_parameters', {})).resolves.toHaveProperty(
      'result.names',
    );
  });

  it('a service with no server rejects at once', async () => {
    const client = await connected();
    const started = Date.now();
    await expect(client.callService('/zenoh_no_such_service', {})).rejects.toThrow(
      'Service "/zenoh_no_such_service" not available',
    );
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it('a server that ends the call without a reply gives "no answer" at once, not at the timeout', async () => {
    // A server that cannot read a request sends no reply, and the router
    // ends the query (research 2026-10-20, round 2). On Jazzy and later the
    // client no longer sends a text the server's type hash refuses, so this
    // uses a server whose process exits on the request: no reply either.
    // A request the server cannot read has no integration test any more. Its own
    // server process, since the fixture's nodes must outlive this test.
    const client = await connected();
    const waitForNode = await runScript('zenoh_fragile_server', [
      'import os, rclpy',
      'from rclpy.node import Node',
      'from rcl_interfaces.srv import GetParameters',
      'rclpy.init()',
      "n = Node('zenoh_fragile_server')",
      "n.create_service(GetParameters, '/zenoh_fragile', lambda req, resp: os._exit(0))",
      'rclpy.spin(n)',
    ]);
    try {
      await waitForNode(
        () => client.getAvailableServices().some((s) => s.name === '/zenoh_fragile'),
        30_000,
        'the fragile server in the graph',
        200,
      );
      const started = Date.now();
      await expect(client.callService('/zenoh_fragile', { names: ['x'] })).rejects.toThrow(
        /no answer/,
      );
      expect(Date.now() - started).toBeLessThan(5_000);
    } finally {
      await stopInBridge('zenoh_fragile_server');
    }
  }, 60_000);

  // ADR 0030 decision 7, step 3: std_srvs is not bundled, so with no text
  // the definition comes from the server node's own description.
  it.skipIf(ROS_DISTRO === 'humble')(
    "calls a service no text covers, with data both ways, through its node's own description",
    async () => {
      const client = await connected();
      await setBoolServer(client);
      await expect(client.callService(SERVICE, { data: true })).resolves.toEqual({
        success: false,
        message: 'got True',
      });
    },
    60_000,
  );

  it.skipIf(ROS_DISTRO === 'humble')(
    "describes a service's request from its server node's own description",
    async () => {
      const client = await connected();
      await setBoolServer(client);
      const def = await client.getSchemaDefinition('std_srvs/srv/SetBool_Request');
      expect(def?.types[def.root]?.fields.map((f) => f.name)).toEqual(['data']);
      expect(client.getSchemaTemplate('std_srvs/srv/SetBool_Response')).toEqual({
        success: false,
        message: '',
      });
    },
    60_000,
  );

  it.skipIf(ROS_DISTRO === 'humble')(
    "with no text, the fieldless /fixture/empty resolves {} from its node's own description",
    async () => {
      const client = await connected();
      await expect(client.callService('/fixture/empty', {})).resolves.toEqual({});
    },
  );

  it("with no definition of the response, the server's reply rejects as 'no-schema' with its bytes", async () => {
    // A server whose node has its description service off (Humble has
    // none), so no step of the order finds std_srvs/Empty.
    const client = await connected();
    const waitForNode = await runScript('zenoh_empty_nodesc', [
      'import rclpy',
      'from rclpy.node import Node',
      'from rclpy.parameter import Parameter',
      'from std_srvs.srv import Empty',
      'rclpy.init()',
      "n = Node('zenoh_empty_nodesc', parameter_overrides=[",
      "    Parameter('start_type_description_service', Parameter.Type.BOOL, False)])",
      "n.create_service(Empty, '/zenoh_empty_nodesc', lambda req, resp: resp)",
      'rclpy.spin(n)',
    ]);
    try {
      await waitForNode(
        () => client.getAvailableServices().some((s) => s.name === '/zenoh_empty_nodesc'),
        30_000,
        'the Empty server in the graph',
        200,
      );
      const err: unknown = await client
        .callService('/zenoh_empty_nodesc', {})
        .catch((e: unknown) => e);
      expect(err).toMatchObject({ name: 'ServiceResponseDecodeError', reason: 'no-schema' });
      // A fieldless response: the CDR header and rosidl's one placeholder byte.
      expect((err as { bytes: Uint8Array }).bytes.byteLength).toBeGreaterThanOrEqual(5);
    } finally {
      await stopInBridge('zenoh_empty_nodesc');
    }
  }, 60_000);

  it('with a supplied definition, the fieldless /fixture/empty resolves {}', async () => {
    const client = await connected({ 'std_srvs/srv/Empty': '---' });
    await expect(client.callService('/fixture/empty', {})).resolves.toEqual({});
  });

  it('the robot sees the client as a service client of what it called', async () => {
    const client = await connected(SET_BOOL_TEXT);
    await setBoolServer(client);
    await client.callService(SERVICE, { data: false });
    const live = await openLiveSession(inject('zenohUrl')!);
    try {
      const interest = live.session.interest('@ros2_lv/17/**', 'current');
      await waitFor(() => live.finals.includes(interest), 5_000, 'the liveliness view');
      // The robot's Foxglove bridges hold a client of every service they
      // list, so only this library's nodes are counted.
      const ours = live.tokens
        .map((t) => parseLivelinessToken(t.key))
        .filter(
          (e) =>
            e?.kind === 'service-client' &&
            e.name === SERVICE &&
            /^ros_mobile_bridge_[0-9a-f]{8}$/.test(e.node.name),
        );
      expect(ours).toHaveLength(1);
    } finally {
      await live.shutdown();
    }
  }, 60_000);
});

/**
 * Action goals over the action's hidden services and topics. `/fixture/slow`
 * runs each goal 10 s with no feedback, so the goal that must report
 * feedback and outlive the 30 s call default runs on a server started here.
 * Both use `tf2_msgs/action/LookupTransform`, which the bundle holds, so no
 * text is supplied.
 */
describe.runIf(RMW === 'rmw_zenoh_cpp')('ZenohClient actions against rmw_zenohd', () => {
  const LOOKUP_TRANSFORM = 'tf2_msgs/action/LookupTransform';
  const LONG = '/zenoh_long';
  const LONG_SECONDS = 32;
  const clients: ZenohClient[] = [];

  /** A goal; `/fixture/slow` logs `target_frame` as the goal's tag. */
  const goal = (tag: string) => ({
    target_frame: tag,
    source_frame: 'b',
    source_time: { sec: 0, nanosec: 0 },
    timeout: { sec: 0, nanosec: 0 },
    target_time: { sec: 0, nanosec: 0 },
    fixed_frame: '',
    advanced: false,
  });

  async function connected(): Promise<ZenohClient> {
    const client = new ZenohClient({ latencyProbeMs: 0 });
    clients.push(client);
    await client.connect(inject('zenohUrl')!);
    return client;
  }

  afterEach(async () => {
    for (const client of clients.splice(0)) await client.disconnect();
    await stopInBridge('zenoh_long_action');
  });

  it(`a goal running ${LONG_SECONDS} s reports feedback and succeeds, past the 30 s call default`, async () => {
    const client = await connected();
    const waitForNode = await runScript('zenoh_long_action', [
      'import time',
      'import rclpy',
      'from rclpy.action import ActionServer',
      'from rclpy.node import Node',
      'from tf2_msgs.action import LookupTransform',
      'rclpy.init()',
      "n = Node('zenoh_long_action')",
      'def execute(handle):',
      `    for _ in range(${LONG_SECONDS}):`,
      '        handle.publish_feedback(LookupTransform.Feedback())',
      '        time.sleep(1)',
      '    handle.succeed()',
      '    r = LookupTransform.Result()',
      "    r.error.error_string = 'done'",
      '    return r',
      `ActionServer(n, LookupTransform, '${LONG}', execute_callback=execute)`,
      'rclpy.spin(n)',
    ]);
    await waitForNode(
      () => client.getAvailableServices().some((s) => s.name === `${LONG}/_action/send_goal`),
      30_000,
      'the long action server in the graph',
      200,
    );
    const feedback: Record<string, unknown>[] = [];
    const started = Date.now();
    const handle = client.sendActionGoal(LONG, LOOKUP_TRANSFORM, goal('long'), {
      onFeedback: (f) => feedback.push(f),
    });
    await expect(handle.acceptance).resolves.toBe('accepted');
    const outcome = await handle.outcome;
    expect(outcome.status).toBe(4); // SUCCEEDED
    expect(outcome.result).toMatchObject({ error: { error_string: 'done' } });
    expect(Date.now() - started).toBeGreaterThan((LONG_SECONDS - 1) * 1000);
    expect(feedback.length).toBeGreaterThanOrEqual(3);
    expect(feedback[0]).toEqual({});
  }, 120_000); // Connect, the server start (up to 30 s) and the goal itself.

  it('cancels a goal on /fixture/slow while it runs', async () => {
    const slowLog = (): Promise<string> =>
      execInBridge('cat /tmp/fixture_slow.log 2>/dev/null || true');
    const tag = `zenoh-cancel-${Date.now()}`;
    const client = await connected();
    const handle = client.sendActionGoal('/fixture/slow', LOOKUP_TRANSFORM, goal(tag));
    await waitFor(
      async () => (await slowLog()).includes(`EXEC ${tag}`),
      15_000,
      `goal ${tag} executing`,
    );
    const cancelledAt = Date.now();
    handle.cancel();
    const outcome = await handle.outcome;
    expect(outcome.status).toBe(5); // CANCELED
    // Well inside the goal's 10 s, with room for a loaded CI host.
    expect(Date.now() - cancelledAt).toBeLessThan(5_000);
    expect(await slowLog()).toContain(`CANCELED ${tag}`);
  }, 45_000);

  it('lists the actions right after connect, with their types (ADR 0041)', async () => {
    const client = await connected();
    await expect(client.getActionNames()).resolves.toContain('/fixture/slow');
    await expect(client.getActionType('/fixture/slow')).resolves.toBe(LOOKUP_TRANSFORM);
    await expect(client.getActionType('/no_such_action')).resolves.toBeNull();
  });

  it('a goal for an action no server offers rejects unavailable', async () => {
    const client = await connected();
    const handle = client.sendActionGoal('/zenoh_no_such_action', LOOKUP_TRANSFORM, goal('x'));
    await expect(handle.outcome).rejects.toMatchObject({ reason: 'unavailable' });
  });
});
