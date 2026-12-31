// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * ZenohClient stage 2: the topic and service lists from the router's
 * liveliness tokens, the domain they are read on (ADR 0030 decision 13), the
 * client's own node token, and the lists' discovery state (ADR 0034).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ZenohClient } from '../src/ZenohClient';
import {
  DEFAULT_QOS,
  endpointToken,
  nodeToken,
  type EndpointKind,
  type NodeInfo,
} from '../src/rmwZenoh/keyExpr';
import type { DiscoveryState, ServiceInfo, TopicInfo } from '../src/types';
import {
  advanceToReconnect,
  installMockWebSocket,
  type MockWebSocket,
  type MockWebSocketHandle,
} from './_helpers/mock-websocket';
import { dFinal, dToken, frame, initAck, openAck, uToken } from './zenoh/routerFrames';

const URL = 'ws://robot.local:7448';
const STRING_HASH = 'RIHS01_df668c740482bbd48fb39d76a70dfd4bd59db1288021743503259e948f6b1a18';
/** The client's graph interest is the first interest of each session. */
const GRAPH_INTEREST = 1;
const AVAILABLE: DiscoveryState = {
  topics: { state: 'available' },
  services: { state: 'available' },
};
const UNKNOWN: DiscoveryState = { topics: { state: 'unknown' }, services: { state: 'unknown' } };

let mock: MockWebSocketHandle;

beforeEach(() => {
  vi.useFakeTimers();
  mock = installMockWebSocket();
});
afterEach(() => {
  mock.restore();
  vi.useRealTimers();
});

function node(domainId: number, zid = 'c26adc9d8932fed91e0d0a47365cc5e7'): NodeInfo {
  return { domainId, zid, nodeId: '0', enclave: '/', namespace: '/', name: 'talker' };
}

function endpoint(n: NodeInfo, kind: EndpointKind, name: string, ddsType: string): string {
  return endpointToken({
    node: n,
    entityId: '1',
    kind,
    name,
    ddsType,
    hashSegment: STRING_HASH,
    qos: DEFAULT_QOS,
  });
}

const chatter = (domain: number, zid?: string) =>
  endpoint(node(domain, zid), 'publisher', '/chatter', 'std_msgs::msg::dds_::String_');
const addTwoInts = (domain: number) =>
  endpoint(node(domain), 'service-server', '/add', 'example_interfaces::srv::dds_::AddTwoInts_');

/** A router on one socket: sends frames with consecutive sequence numbers. */
class Router {
  private sn = 0;
  constructor(readonly ws: MockWebSocket) {}

  open(): void {
    this.ws.simulateOpen();
    this.raw(initAck());
    this.raw(openAck(60));
  }

  /** The current view: each token with the interest's id, then D_FINAL. */
  snapshot(...tokens: string[]): void {
    this.send(...tokens.map((t, i) => dToken(100 + i, t, GRAPH_INTEREST)), dFinal(GRAPH_INTEREST));
  }

  /** A later change: a token with no interest id. */
  declare(id: number, token: string): void {
    this.send(dToken(id, token));
  }

  undeclare(id: number): void {
    this.send(uToken(id));
  }

  private send(...messages: Uint8Array[]): void {
    this.raw(frame(true, this.sn++, ...messages));
  }

  private raw(bytes: Uint8Array): void {
    this.ws.simulateMessage(
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    );
  }

  /** Everything the client wrote, as text where it is text. */
  sentText(): string {
    return this.ws.sentBinary.map((b) => new TextDecoder().decode(new Uint8Array(b))).join('\n');
  }
}

function logger() {
  const warnings: string[] = [];
  return {
    warnings,
    logger: {
      log: () => {},
      warn: (...args: unknown[]) => warnings.push(args.map(String).join(' ')),
      error: () => {},
    },
  };
}

async function connected(client: ZenohClient): Promise<Router> {
  const done = client.connect(URL);
  const router = new Router(mock.last());
  router.open();
  await done;
  return router;
}

describe('the graph interest', () => {
  it('asks the router for every liveliness token once the session opens', async () => {
    const router = await connected(new ZenohClient());
    expect(router.sentText()).toContain('@ros2_lv/**');
  });

  it('keeps the lists empty and not read yet until the first full view is in', async () => {
    const client = new ZenohClient();
    const router = await connected(client);
    router.declare(5, chatter(3));
    expect(await client.getAvailableTopics()).toEqual([]);
    expect(client.getDiscoveryState()).toEqual(UNKNOWN);
  });
});

describe('the lists', () => {
  it('lists topics and services once the view is in, as available, and tells the listeners', async () => {
    const client = new ZenohClient();
    const topicsSeen: TopicInfo[][] = [];
    const servicesSeen: ServiceInfo[][] = [];
    client.onTopicsChange((t) => topicsSeen.push(t));
    client.onServicesChange((s) => servicesSeen.push(s));
    const router = await connected(client);
    router.snapshot(nodeToken(node(3)), chatter(3), addTwoInts(3));

    const topic = {
      topic: '/chatter',
      schemaName: 'std_msgs/msg/String',
      encoding: 'cdr',
      source: 'robot',
    };
    const service = { name: '/add', type: 'example_interfaces/srv/AddTwoInts' };
    expect(await client.getAvailableTopics()).toEqual([topic]);
    expect(client.getAvailableServices()).toEqual([service]);
    expect(client.getDiscoveryState()).toEqual(AVAILABLE);
    expect(topicsSeen).toEqual([[topic]]);
    expect(servicesSeen).toEqual([[], [service]]);
  });

  it('follows later tokens: a new publisher joins the list, its undeclare removes it', async () => {
    const client = new ZenohClient();
    const topicsSeen: string[][] = [];
    client.onTopicsChange((t) => topicsSeen.push(t.map((x) => x.topic)));
    const router = await connected(client);
    router.snapshot(nodeToken(node(3)));
    router.declare(7, chatter(3));
    router.undeclare(7);
    // The first full view is told even empty, as Foxglove's handshake list.
    expect(topicsSeen).toEqual([[], ['/chatter'], []]);
  });

  it('tells a listener nothing when a token changes nothing in its list', async () => {
    const client = new ZenohClient();
    let calls = 0;
    client.onTopicsChange(() => calls++);
    const router = await connected(client);
    router.snapshot(nodeToken(node(3)), chatter(3));
    router.declare(7, chatter(3, 'dd'));
    expect(calls).toBe(1);
  });

  it('empties the lists and sets them not read yet on a drop, without telling the topics listeners', async () => {
    const client = new ZenohClient();
    const router = await connected(client);
    router.snapshot(nodeToken(node(3)), chatter(3), addTwoInts(3));
    const order: string[] = [];
    client.onDiscoveryStateChange((s) => order.push(`state ${s.topics.state}`));
    client.onTopicsChange((t) => order.push(`topics ${t.length}`));
    client.onServicesChange((s) => order.push(`services ${s.length}`));
    router.ws.simulateClose(1006);
    // types.ts onTopicsChange: never called when the list empties on
    // disconnect. The services list is announced emptied, as on the other
    // transports.
    expect(order).toEqual(['state available', 'services 1', 'state unknown', 'services 0']);
    expect(await client.getAvailableTopics()).toEqual([]);
  });

  it('tells the topics listeners the list again after a drop, when the new session reads it', async () => {
    const client = new ZenohClient();
    const router = await connected(client);
    router.snapshot(nodeToken(node(3)), chatter(3));
    const seen: string[][] = [];
    client.onTopicsChange((t) => seen.push(t.map((x) => x.topic)));
    router.ws.simulateClose(1006);
    await advanceToReconnect(1);
    const second = new Router(mock.last());
    second.open();
    second.snapshot(nodeToken(node(3)), chatter(3));
    expect(seen).toEqual([['/chatter']]);
  });

  // As Foxglove's handshake list: each session's first full view reaches
  // the topics listeners even when empty, so no list from the last session
  // stands for the new one.
  it('tells the topics listeners the first view after a drop even when it is empty', async () => {
    const client = new ZenohClient();
    const seen: string[][] = [];
    client.onTopicsChange((t) => seen.push(t.map((x) => x.topic)));
    const router = await connected(client);
    router.snapshot(nodeToken(node(3)), chatter(3));
    router.ws.simulateClose(1006);
    await advanceToReconnect(1);
    const second = new Router(mock.last());
    second.open();
    second.snapshot(nodeToken(node(3)));
    expect(seen).toEqual([['/chatter'], []]);
  });

  it('on a drop, a discovery listener hears not read yet only once the status left connected', async () => {
    const client = new ZenohClient();
    const router = await connected(client);
    router.snapshot(nodeToken(node(3)), chatter(3), addTwoInts(3));
    const connectedThen: boolean[] = [];
    client.onDiscoveryStateChange((s) => {
      if (s.topics.state === 'unknown') connectedThen.push(client.isConnected);
    });
    client.onServicesChange((s) => {
      if (s.length === 0) connectedThen.push(client.isConnected);
    });
    router.ws.simulateClose(1006);
    expect(connectedThen).toEqual([false, false]);
  });

  it.each([
    ['a dropped link', (_c: ZenohClient, router: Router) => router.ws.simulateClose(1006)],
    ['disconnect()', (c: ZenohClient) => void c.disconnect()],
    [
      'a drop, after an earlier listener called disconnect(),',
      (_c: ZenohClient, router: Router) => router.ws.simulateClose(1006),
      true,
    ],
  ])('a status listener told disconnected by %s reads agreeing lists', async (...row) => {
    const [, end, earlierListenerDisconnects] = row;
    const client = new ZenohClient();
    const router = await connected(client);
    router.snapshot(nodeToken(node(3)), chatter(3));
    if (earlierListenerDisconnects) {
      client.onStatusChange((s) => {
        if (s === 'disconnected') void client.disconnect();
      });
    }
    let read: { state: string; topics: Promise<TopicInfo[]> } | null = null;
    client.onStatusChange((s) => {
      if (s === 'disconnected') {
        read = {
          state: client.getDiscoveryState().topics.state,
          topics: client.getAvailableTopics(),
        };
      }
    });
    end(client, router);
    expect(read).not.toBeNull();
    const { state, topics } = read!;
    const count = (await topics).length;
    // 'available' with an empty list would read as a robot with nothing on it.
    expect(state === 'available' && count === 0).toBe(false);
  });

  it('on disconnect(), a discovery listener that connects again starts a new attempt', async () => {
    const client = new ZenohClient();
    const router = await connected(client);
    router.snapshot(nodeToken(node(3)), chatter(3));
    const sockets = mock.getInstances().length;
    let again: Promise<void> | null = null;
    client.onDiscoveryStateChange((s) => {
      if (s.topics.state === 'unknown' && again === null) again = client.connect(URL);
    });
    await client.disconnect();
    expect(again).not.toBeNull();
    expect(mock.getInstances().length).toBe(sockets + 1);
    let status = '';
    client.onStatusChange((s) => (status = s))();
    expect(status).toBe('connecting');
  });

  it('a topics listener that disconnects stops the services listeners hearing that round', async () => {
    const client = new ZenohClient();
    const router = await connected(client);
    client.onTopicsChange(() => void client.disconnect());
    const services: ServiceInfo[][] = [];
    client.onServicesChange((s) => services.push(s));
    router.snapshot(nodeToken(node(3)), chatter(3), addTwoInts(3));
    expect(client.isConnected).toBe(false);
    expect(services.every((s) => s.length === 0)).toBe(true);
  });
});

describe('the domain (ADR 0030 decision 13)', () => {
  it('reads only the domain the nodes are on, and declares its own node there', async () => {
    const client = new ZenohClient();
    const router = await connected(client);
    router.snapshot(nodeToken(node(3)), chatter(3));
    expect(router.sentText()).toMatch(
      /@ros2_lv\/3\/[0-9a-f]{32}\/0\/0\/NN\/%\/%\/ros_mobile_bridge_[0-9a-f]{8}/,
    );
  });

  it('with nodes on two domains: no domain, one warning naming both, no node token, lists not read yet', async () => {
    const { warnings, logger: log } = logger();
    const client = new ZenohClient({ logger: log });
    const router = await connected(client);
    router.snapshot(chatter(3), chatter(4, 'dd'));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/3, 4/);
    expect(router.sentText()).not.toContain('ros_mobile_bridge_');
    expect(client.getDiscoveryState()).toEqual(UNKNOWN);
    expect(await client.getAvailableTopics()).toEqual([]);
  });

  it('with an empty graph at connect, adopts the domain of the first node that appears', async () => {
    const client = new ZenohClient();
    const router = await connected(client);
    router.snapshot();
    expect(client.getDiscoveryState()).toEqual(UNKNOWN);
    router.declare(9, chatter(5));
    expect(client.getDiscoveryState()).toEqual(AVAILABLE);
    expect((await client.getAvailableTopics()).map((t) => t.topic)).toEqual(['/chatter']);
  });

  it('an automatic reconnect keeps the domain; a new connect() detects again', async () => {
    const client = new ZenohClient();
    const first = await connected(client);
    first.snapshot(chatter(3));
    first.ws.simulateClose(1006);
    await advanceToReconnect(1);
    const second = new Router(mock.last());
    second.open();
    second.snapshot(chatter(4, 'dd'), chatter(3));
    expect(client.isConnected).toBe(true);
    expect((await client.getAvailableTopics()).length).toBe(1);
    expect(second.sentText()).toMatch(/@ros2_lv\/3\/[0-9a-f]{32}\/0\/0\/NN/);

    await client.disconnect();
    const third = await connected(client);
    third.snapshot(chatter(4, 'dd'));
    expect(third.sentText()).toMatch(/@ros2_lv\/4\/[0-9a-f]{32}\/0\/0\/NN/);
  });

  it('getDomainId() is undefined until a domain is in use, then the domain detected', async () => {
    const client = new ZenohClient();
    expect(client.getDomainId()).toBeUndefined();
    const router = await connected(client);
    expect(client.getDomainId()).toBeUndefined();
    router.snapshot(chatter(3));
    expect(client.getDomainId()).toBe(3);
  });

  it('getDomainId() stays undefined while nodes are on several domains', async () => {
    const client = new ZenohClient({ logger: logger().logger });
    const router = await connected(client);
    router.snapshot(chatter(3), chatter(4, 'dd'));
    expect(client.getDomainId()).toBeUndefined();
  });

  it('a pinned domainId is used at once, on a graph with nodes on several domains', async () => {
    const { warnings, logger: log } = logger();
    const client = new ZenohClient({ logger: log });
    const done = client.connect(URL, { domainId: 4 });
    const router = new Router(mock.last());
    router.open();
    await done;
    expect(client.getDomainId()).toBe(4);
    router.snapshot(nodeToken(node(4, 'dd')), chatter(3), chatter(4, 'dd'));
    expect(client.getDomainId()).toBe(4);
    expect(router.sentText()).toMatch(/@ros2_lv\/4\/[0-9a-f]{32}\/0\/0\/NN/);
    expect(client.getDiscoveryState()).toEqual(AVAILABLE);
    expect((await client.getAvailableTopics()).map((t) => t.topic)).toEqual(['/chatter']);
    // The other domain is named once, never adopted.
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/domain 3 .*stays on domain 4/);
  });

  it('a pinned domainId with no nodes on it yet still waits for nothing else', async () => {
    const client = new ZenohClient({ logger: logger().logger });
    const done = client.connect(URL, { domainId: 0 });
    const router = new Router(mock.last());
    router.open();
    await done;
    router.snapshot(chatter(5));
    expect(client.getDomainId()).toBe(0);
    expect(await client.getAvailableTopics()).toEqual([]);
  });

  it('an automatic reconnect keeps a pinned domain; a new connect() without one detects again', async () => {
    const client = new ZenohClient({ logger: logger().logger });
    const done = client.connect(URL, { domainId: 4 });
    const first = new Router(mock.last());
    first.open();
    await done;
    first.snapshot(chatter(3));
    first.ws.simulateClose(1006);
    await advanceToReconnect(1);
    const second = new Router(mock.last());
    second.open();
    second.snapshot(chatter(3));
    expect(client.getDomainId()).toBe(4);
    expect(second.sentText()).toMatch(/@ros2_lv\/4\/[0-9a-f]{32}\/0\/0\/NN/);

    await client.disconnect();
    const third = await connected(client);
    third.snapshot(chatter(3));
    expect(client.getDomainId()).toBe(3);
  });

  it('disconnect() ends the domain, pinned or detected', async () => {
    const client = new ZenohClient({ logger: logger().logger });
    const done = client.connect(URL, { domainId: 4 });
    new Router(mock.last()).open();
    await done;
    expect(client.getDomainId()).toBe(4);
    await client.disconnect();
    expect(client.getDomainId()).toBeUndefined();

    const router = await connected(client);
    router.snapshot(chatter(3));
    expect(client.getDomainId()).toBe(3);
    await client.disconnect();
    expect(client.getDomainId()).toBeUndefined();
  });

  it('a status listener told disconnected by disconnect() reads no domain', async () => {
    const client = new ZenohClient({ logger: logger().logger });
    const done = client.connect(URL, { domainId: 4 });
    new Router(mock.last()).open();
    await done;
    const read: Array<number | undefined> = [];
    client.onStatusChange((s) => {
      if (s === 'disconnected') read.push(client.getDomainId());
    });
    await client.disconnect();
    expect(read).toEqual([undefined]);
  });

  it('refuses a domainId that is not a whole number from 0 up', async () => {
    // 2 ** 53 is whole but not safe: the key builders refuse it mid-session.
    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, 1e21]) {
      const client = new ZenohClient();
      await expect(client.connect(URL, { domainId: bad })).rejects.toThrow(
        /domainId must be a whole number from 0 to Number.MAX_SAFE_INTEGER/,
      );
      expect(mock.getInstances()).toHaveLength(0);
    }
  });

  it('getDomainId() is undefined after a connect() cancelled through its signal', async () => {
    const client = new ZenohClient();
    const abort = new AbortController();
    const done = client.connect(URL, { domainId: 4, signal: abort.signal });
    expect(client.getDomainId()).toBe(4);
    abort.abort();
    await expect(done).rejects.toThrow();
    expect(client.getDomainId()).toBeUndefined();
  });

  it('getDomainId() is undefined after a first connect() that failed', async () => {
    const client = new ZenohClient();
    const done = client.connect(URL, { domainId: 4 });
    mock.last().simulateClose(1006, '');
    await expect(done).rejects.toThrow();
    expect(client.getDomainId()).toBeUndefined();
  });

  it.each([4, undefined])(
    'getDomainId() is undefined after a drop that is not retried (domainId %s)',
    async (domainId) => {
      const client = new ZenohClient({ reconnect: { maxAttempts: 0 } });
      const done = client.connect(URL, domainId === undefined ? {} : { domainId });
      const router = new Router(mock.last());
      router.open();
      await done;
      router.snapshot(chatter(4));
      expect(client.getDomainId()).toBe(4);
      const read: Array<number | undefined> = [];
      client.onStatusChange(() => read.push(client.getDomainId()));
      router.ws.simulateClose(1006);
      // The first is the status at registration.
      expect(read).toEqual([4, undefined]);
      expect(client.getDomainId()).toBeUndefined();
    },
  );

  it('getDomainId() keeps the domain through a reconnect cycle until the cycle gives up', async () => {
    const client = new ZenohClient({ reconnect: { maxAttempts: 1 }, logger: logger().logger });
    const router = await connected(client);
    router.snapshot(chatter(4));
    const read: Array<[string, number | undefined]> = [];
    client.onStatusChange((s) => read.push([s, client.getDomainId()]));
    router.ws.simulateClose(1006);
    await advanceToReconnect(1);
    mock.last().simulateClose(1006);
    expect(read).toEqual([
      ['connected', 4],
      ['disconnected', 4],
      ['connecting', 4],
      ['disconnected', undefined],
    ]);
  });

  it('ignores a bad domainId, like every option, while connecting or connected', async () => {
    const client = new ZenohClient();
    const done = client.connect(URL);
    await expect(client.connect(URL, { domainId: -1 })).resolves.toBeUndefined();
    const router = new Router(mock.last());
    router.open();
    await done;
    await expect(client.connect(URL, { domainId: -1 })).resolves.toBeUndefined();
    expect(mock.getInstances()).toHaveLength(1);
  });

  it('leaves out its own node token when the router reports it back', async () => {
    const client = new ZenohClient();
    const router = await connected(client);
    router.snapshot(chatter(3));
    const own = /@ros2_lv\/3\/([0-9a-f]{32})\/0\/0\/NN/.exec(router.sentText())![1]!;
    router.declare(11, chatter(3, own).replace('/chatter', '/mine').replace('%chatter', '%mine'));
    expect((await client.getAvailableTopics()).map((t) => t.topic)).toEqual(['/chatter']);
  });
});

describe('topic endpoints (ADR 0025 decision 8)', () => {
  const listener = (domain: number) =>
    endpoint(node(domain, 'ee'), 'subscriber', '/chatter', 'std_msgs::msg::dds_::String_');

  it('answers from the graph with readTopicEndpoints on', async () => {
    const client = new ZenohClient({ readTopicEndpoints: true });
    const router = await connected(client);
    router.snapshot(chatter(3), listener(3), addTwoInts(3));
    expect(await client.getTopicEndpoints()).toEqual([
      { topic: '/chatter', publishers: ['/talker'], subscribers: ['/talker'] },
    ]);
    expect(await client.getTopicEndpoints(['/nowhere', '/chatter', '/nowhere'])).toEqual([
      { topic: '/nowhere', publishers: [], subscribers: [] },
      { topic: '/chatter', publishers: ['/talker'], subscribers: ['/talker'] },
    ]);
  });

  it('answers not known for every topic with readTopicEndpoints off', async () => {
    const client = new ZenohClient();
    const router = await connected(client);
    // The same topic under a second type: still one entry.
    const typed = endpoint(node(3, 'ff'), 'publisher', '/chatter', 'std_msgs::msg::dds_::Bool_');
    router.snapshot(chatter(3), listener(3), typed);
    expect(await client.getTopicEndpoints()).toEqual([
      { topic: '/chatter', publishers: null, subscribers: null },
    ]);
    expect(await client.getTopicEndpoints(['/x'])).toEqual([
      { topic: '/x', publishers: null, subscribers: null },
    ]);
  });

  it('answers not known before the first full view is in', async () => {
    const client = new ZenohClient({ readTopicEndpoints: true });
    const router = await connected(client);
    router.declare(5, chatter(3));
    expect(await client.getTopicEndpoints(['/chatter'])).toEqual([
      { topic: '/chatter', publishers: null, subscribers: null },
    ]);
    expect(await client.getTopicEndpoints()).toEqual([]);
  });

  it('rejects with "Not connected" before connect and after a drop', async () => {
    const client = new ZenohClient({ readTopicEndpoints: true });
    await expect(client.getTopicEndpoints()).rejects.toThrow('Not connected');
    const router = await connected(client);
    router.snapshot(chatter(3));
    router.ws.simulateClose(1006);
    await expect(client.getTopicEndpoints(['/chatter'])).rejects.toThrow('Not connected');
  });
});
