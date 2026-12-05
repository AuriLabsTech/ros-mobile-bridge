// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * ZenohClient stage 4, first slice: `ensureAdvertised`, `publish` and
 * `unadvertise`. A publisher declares an MP token with rmw_zenoh's default
 * QoS and PUTs CDR to its data key with the 33-byte rmw attachment. The
 * type hash in key and token is the one the robot's graph already carries
 * for the type, which the definition must match; else the hash computed from
 * the definition; on Humble `TypeHashNotSupported`.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse as parseRosMsgDef } from '@foxglove/rosmsg';
import { ZenohClient } from '../src/ZenohClient';
import { cdrPayloadCodec } from '../src/cdrPayload';
import { RobotTimeUnknownError } from '../src/errors';
import { ROBOT_NOW } from '../src/robotTime';
import { readAttachment } from '../src/rmwZenoh/attachment';
import {
  DEFAULT_QOS,
  TYPE_HASH_NOT_SUPPORTED,
  endpointToken,
  nodeToken,
  parseLivelinessToken,
  type EndpointKind,
  type NodeInfo,
} from '../src/rmwZenoh/keyexpr';
import { ByteReader } from '../src/zenoh/codec';
import { readNetworkMessage, readPushBody } from '../src/zenoh/network';
import { readTransportMessage } from '../src/zenoh/transport';
import type { ProtocolClientOptions, TopicInfo } from '../src/types';
import {
  installMockWebSocket,
  type MockWebSocket,
  type MockWebSocketHandle,
} from './_helpers/mock-websocket';
import { dFinal, dToken, frame, initAck, openAck } from './zenoh/routerFrames';

const URL = 'ws://robot.local:7448';
const STRING_HASH = 'RIHS01_df668c740482bbd48fb39d76a70dfd4bd59db1288021743503259e948f6b1a18';
const INT32_HASH = 'RIHS01_b6578ded3c58c626cfe8d1a6fb6e04f706f97e9f03d2727c9ff4e74b1cef0deb';
const OTHER_HASH = `RIHS01_${'a'.repeat(64)}`;
const STRING_DDS = 'std_msgs::msg::dds_::String_';
const INT32_DDS = 'std_msgs::msg::dds_::Int32_';
const GRAPH_INTEREST = 1;
const DOMAIN = 3;
const STRING_CODEC = cdrPayloadCodec(parseRosMsgDef('string data', { ros2: true }));
const INT32_CODEC = cdrPayloadCodec(parseRosMsgDef('int32 data', { ros2: true }));

let mock: MockWebSocketHandle;

beforeEach(() => {
  vi.useFakeTimers();
  mock = installMockWebSocket();
});
afterEach(() => {
  mock.restore();
  vi.useRealTimers();
});

function node(): NodeInfo {
  return {
    domainId: DOMAIN,
    zid: 'c26adc9d8932fed91e0d0a47365cc5e7',
    nodeId: '0',
    enclave: '/',
    namespace: '/',
    name: 'talker',
  };
}

function endpoint(kind: EndpointKind, name: string, ddsType: string, hashSegment: string): string {
  return endpointToken({
    node: node(),
    entityId: '1',
    kind,
    name,
    ddsType,
    hashSegment,
    qos: { ...DEFAULT_QOS },
  });
}

/** What the client sent, read back off the wire. */
type Sent =
  | { kind: 'put'; key: string; payload: Uint8Array; attachment: Uint8Array | null }
  | { kind: 'd-token'; id: number; key: string }
  | { kind: 'u-token'; id: number }
  | { kind: 'close' }
  | { kind: 'other' };

function sentMessages(ws: MockWebSocket): Sent[] {
  const out: Sent[] = [];
  for (const buf of ws.sentBinary) {
    const r = new ByteReader(new Uint8Array(buf));
    let t: ReturnType<typeof readTransportMessage>;
    try {
      t = readTransportMessage(r);
    } catch {
      continue; // the handshake's InitSyn and OpenSyn, which only a router reads
    }
    if (t.kind === 'close') out.push({ kind: 'close' });
    if (t.kind !== 'frame') continue;
    while (r.more()) out.push(readSent(r));
  }
  return out;
}

/** One network message of a FRAME the client sent. */
function readSent(r: ByteReader): Sent {
  const m = readNetworkMessage(r);
  if (m.kind === 'push') {
    const body = readPushBody(r);
    return {
      kind: 'put',
      key: m.wire.suffix,
      payload: body.payload.slice(),
      attachment: body.attachment?.slice() ?? null,
    };
  }
  if (m.kind !== 'declare') return { kind: 'other' };
  if (m.decl.kind === 'd-token') return { kind: 'd-token', id: m.decl.id, key: m.decl.wire.suffix };
  if (m.decl.kind === 'u-token') return { kind: 'u-token', id: m.decl.id };
  return { kind: 'other' };
}

const puts = (ws: MockWebSocket) =>
  sentMessages(ws).filter((m): m is Extract<Sent, { kind: 'put' }> => m.kind === 'put');

/** The MP tokens the client declared, parsed. */
const publisherTokens = (ws: MockWebSocket) =>
  sentMessages(ws)
    .filter((m): m is Extract<Sent, { kind: 'd-token' }> => m.kind === 'd-token')
    .map((m) => ({ id: m.id, entity: parseLivelinessToken(m.key) }))
    .filter((t) => t.entity?.kind === 'publisher');

class Router {
  private sn = 0;
  constructor(readonly ws: MockWebSocket) {}

  open(): void {
    this.ws.simulateOpen();
    this.raw(initAck());
    this.raw(openAck(60));
  }

  snapshot(...tokens: string[]): void {
    this.send(...tokens.map((t, i) => dToken(100 + i, t, GRAPH_INTEREST)), dFinal(GRAPH_INTEREST));
  }

  /** A token that appears after the first full view. */
  declare(id: number, token: string): void {
    this.send(dToken(id, token));
  }

  private send(...messages: Uint8Array[]): void {
    this.raw(frame(true, this.sn++, ...messages));
  }

  private raw(bytes: Uint8Array): void {
    this.ws.simulateMessage(
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    );
  }
}

function client(options: ProtocolClientOptions = {}) {
  const warnings: string[] = [];
  const errors: string[] = [];
  const c = new ZenohClient({
    latencyProbeMs: 0,
    ...options,
    logger: {
      log: () => {},
      warn: (...args: unknown[]) => warnings.push(args.map(String).join(' ')),
      error: (...args: unknown[]) => errors.push(args.map(String).join(' ')),
    },
  });
  return { c, warnings, errors };
}

async function connected(c: ZenohClient, ...graph: string[]): Promise<Router> {
  const done = c.connect(URL);
  const router = new Router(mock.last());
  router.open();
  await done;
  router.snapshot(nodeToken(node()), ...graph);
  return router;
}

/** A Jazzy robot: its endpoints carry type hashes. */
const JAZZY = [endpoint('publisher', '/count', INT32_DDS, INT32_HASH)];
/** A Humble robot: no type hashes. */
const HUMBLE = [endpoint('publisher', '/count', INT32_DDS, TYPE_HASH_NOT_SUPPORTED)];

describe('publish: the PUT', () => {
  it('PUTs CDR to the data key, its type hash computed from the bundled definition', async () => {
    const { c, warnings } = client();
    const router = await connected(c, ...JAZZY);
    c.publish('/cmd', 'std_msgs/msg/String', { data: 'hello' });
    const sent = puts(router.ws);
    expect(sent.map((p) => p.key)).toEqual([`${DOMAIN}/cmd/${STRING_DDS}/${STRING_HASH}`]);
    expect(STRING_CODEC.decode(sent[0]!.payload)).toEqual({ ok: true, message: { data: 'hello' } });
    expect(warnings).toEqual([]);
  });

  it('takes a two-part schema name as a message type', async () => {
    const { c } = client();
    const router = await connected(c, ...JAZZY);
    c.publish('/cmd', 'std_msgs/String', { data: 'hello' });
    expect(puts(router.ws).map((p) => p.key)).toEqual([
      `${DOMAIN}/cmd/${STRING_DDS}/${STRING_HASH}`,
    ]);
  });

  it("uses the hash the robot's graph carries for the type, which the definition matches", async () => {
    const { c } = client();
    const router = await connected(
      c,
      ...JAZZY,
      endpoint('subscriber', '/elsewhere', STRING_DDS, STRING_HASH),
    );
    c.publish('/cmd', 'std_msgs/msg/String', { data: 'x' });
    expect(puts(router.ws)[0]!.key).toBe(`${DOMAIN}/cmd/${STRING_DDS}/${STRING_HASH}`);
  });

  it("drops the publish with one warning when the robot's hash is not the definition's", async () => {
    const { c, warnings } = client();
    const router = await connected(
      c,
      ...JAZZY,
      endpoint('subscriber', '/cmd', STRING_DDS, OTHER_HASH),
    );
    c.publish('/cmd', 'std_msgs/msg/String', { data: 'x' });
    c.publish('/cmd', 'std_msgs/msg/String', { data: 'y' });
    expect(puts(router.ws)).toEqual([]);
    expect(publisherTokens(router.ws)).toEqual([]);
    const named = warnings.filter((w) => w.includes(OTHER_HASH));
    expect(named).toHaveLength(1);
    expect(named[0]).toContain('std_msgs/msg/String');
  });

  it("uses the supplied schema text over the bundle's", async () => {
    const { c } = client({ schemaTexts: { 'std_msgs/msg/String': 'string data' } });
    const router = await connected(c, ...JAZZY);
    c.publish('/cmd', 'std_msgs/msg/String', { data: 'supplied' });
    expect(puts(router.ws)[0]!.key).toBe(`${DOMAIN}/cmd/${STRING_DDS}/${STRING_HASH}`);
  });

  it('on Humble, PUTs under TypeHashNotSupported', async () => {
    const { c } = client();
    const router = await connected(c, ...HUMBLE);
    c.publish('/cmd', 'std_msgs/msg/String', { data: 'humble' });
    const sent = puts(router.ws);
    expect(sent.map((p) => p.key)).toEqual([
      `${DOMAIN}/cmd/${STRING_DDS}/${TYPE_HASH_NOT_SUPPORTED}`,
    ]);
    expect(STRING_CODEC.decode(sent[0]!.payload)).toEqual({
      ok: true,
      message: { data: 'humble' },
    });
  });

  it('drops the publish with one warning when the graph mixes Humble and later naming', async () => {
    const { c, warnings } = client();
    const router = await connected(
      c,
      ...JAZZY,
      endpoint('publisher', '/old', INT32_DDS, TYPE_HASH_NOT_SUPPORTED),
    );
    c.publish('/cmd', 'std_msgs/msg/String', { data: 'x' });
    c.publish('/cmd', 'std_msgs/msg/String', { data: 'y' });
    expect(puts(router.ws)).toEqual([]);
    expect(warnings.filter((w) => w.includes('/cmd'))).toHaveLength(1);
  });

  it('drops the publish with one warning naming the type when no definition is known', async () => {
    const { c, warnings } = client();
    const router = await connected(c, ...JAZZY);
    c.publish('/cmd', 'my_pkg/msg/Thing', { a: 1 });
    c.publish('/cmd', 'my_pkg/msg/Thing', { a: 2 });
    expect(puts(router.ws)).toEqual([]);
    const named = warnings.filter((w) => w.includes('my_pkg/msg/Thing'));
    expect(named).toHaveLength(1);
    expect(named[0]).toContain('schemaTexts');
  });

  it('drops a publish before the robot graph is read, with one warning', async () => {
    const { c, warnings } = client();
    const done = c.connect(URL);
    const router = new Router(mock.last());
    router.open();
    await done;
    c.publish('/cmd', 'std_msgs/msg/String', { data: 'early' });
    c.publish('/cmd', 'std_msgs/msg/String', { data: 'early' });
    expect(puts(router.ws)).toEqual([]);
    expect(warnings.filter((w) => w.includes('/cmd'))).toHaveLength(1);
  });

  it('ignores a publish while not connected', () => {
    const { c, warnings } = client();
    expect(() => c.publish('/cmd', 'std_msgs/msg/String', { data: 'x' })).not.toThrow();
    expect(warnings).toEqual([]);
  });
});

describe('publish: the attachment', () => {
  it('numbers each publisher from 1, stamps the send time, and keeps one GID per publisher', async () => {
    vi.setSystemTime(new Date('2026-12-05T12:00:00.000Z'));
    const { c } = client();
    const router = await connected(c, ...JAZZY);
    c.publish('/a', 'std_msgs/msg/String', { data: '1' });
    c.publish('/a', 'std_msgs/msg/String', { data: '2' });
    c.publish('/b', 'std_msgs/msg/String', { data: '1' });
    const [a1, a2, b1] = puts(router.ws).map((p) => readAttachment(p.attachment!)!);
    expect([a1!.sequence, a2!.sequence, b1!.sequence]).toEqual([1n, 2n, 1n]);
    expect(a1!.sourceTimeNs).toBe(BigInt(Date.parse('2026-12-05T12:00:00.000Z')) * 1_000_000n);
    expect(a2!.gid).toEqual(a1!.gid);
    expect(b1!.gid).not.toEqual(a1!.gid);
  });
});

describe('publish: the MP token', () => {
  it('ensureAdvertised declares the MP token with the default QoS before any publish', async () => {
    const { c } = client();
    const router = await connected(c, ...JAZZY);
    c.ensureAdvertised('/cmd', 'std_msgs/msg/String');
    c.ensureAdvertised('/cmd', 'std_msgs/msg/String');
    const tokens = publisherTokens(router.ws);
    expect(tokens).toHaveLength(1);
    expect(tokens[0]!.entity).toMatchObject({
      kind: 'publisher',
      name: '/cmd',
      ddsType: STRING_DDS,
      hashSegment: STRING_HASH,
      qos: DEFAULT_QOS,
    });
    expect(tokens[0]!.entity!.node.name).toMatch(/^ros_mobile_bridge_[0-9a-f]{8}$/);
    expect(puts(router.ws)).toEqual([]);
  });

  it('a first publish declares the token once, before its PUT', async () => {
    const { c } = client();
    const router = await connected(c, ...JAZZY);
    c.publish('/cmd', 'std_msgs/msg/String', { data: '1' });
    c.publish('/cmd', 'std_msgs/msg/String', { data: '2' });
    const kinds = sentMessages(router.ws)
      .filter((m) => m.kind === 'put' || (m.kind === 'd-token' && m.key.includes('/MP/')))
      .map((m) => m.kind);
    expect(kinds).toEqual(['d-token', 'put', 'put']);
  });

  it('ensureAdvertised before the graph is read declares the token once it is', async () => {
    const { c } = client();
    const done = c.connect(URL);
    const router = new Router(mock.last());
    router.open();
    await done;
    c.ensureAdvertised('/cmd', 'std_msgs/msg/String');
    expect(publisherTokens(router.ws)).toEqual([]);
    router.snapshot(nodeToken(node()), ...JAZZY);
    expect(publisherTokens(router.ws)).toHaveLength(1);
  });

  it('unadvertise undeclares the token; the next publish declares a new one, numbered from 1', async () => {
    const { c } = client();
    const router = await connected(c, ...JAZZY);
    c.publish('/cmd', 'std_msgs/msg/String', { data: '1' });
    const [first] = publisherTokens(router.ws);
    c.unadvertise('/cmd');
    expect(sentMessages(router.ws)).toContainEqual({ kind: 'u-token', id: first!.id });
    c.publish('/cmd', 'std_msgs/msg/String', { data: '2' });
    const tokens = publisherTokens(router.ws);
    expect(tokens).toHaveLength(2);
    expect(tokens[1]!.entity!.token).not.toBe(first!.entity!.token);
    const last = puts(router.ws).at(-1)!;
    expect(readAttachment(last.attachment!)!.sequence).toBe(1n);
  });

  // TopicInfo.source's contract: these calls show in getAvailableTopics()
  // at once and do not fire onTopicsChange, which reports the robot's list.
  it("lists a topic only this client publishes, marked 'app', without firing the topic listeners", async () => {
    const { c } = client();
    await connected(c, ...JAZZY);
    const heard: TopicInfo[][] = [];
    c.onTopicsChange((t) => heard.push(t));
    const before = heard.length;
    c.ensureAdvertised('/cmd', 'std_msgs/msg/String');
    const mine = {
      topic: '/cmd',
      schemaName: 'std_msgs/msg/String',
      encoding: 'cdr',
      source: 'app',
    };
    expect(await c.getAvailableTopics()).toContainEqual(mine);
    c.unadvertise('/cmd');
    expect((await c.getAvailableTopics()).map((t) => t.topic)).not.toContain('/cmd');
    expect(heard.length).toBe(before);
  });

  it("a robot change that leaves the robot's topics as they were does not fire the topic listeners", async () => {
    const { c } = client();
    const router = await connected(c, ...JAZZY);
    const heard: TopicInfo[][] = [];
    c.onTopicsChange((t) => heard.push(t));
    c.ensureAdvertised('/cmd', 'std_msgs/msg/String');
    // A service appears: the robot's topic list is unchanged.
    router.declare(
      60,
      endpoint('service-server', '/reset', 'std_srvs::srv::dds_::Empty_', INT32_HASH),
    );
    expect(heard).toEqual([]);
  });

  it('says no domain is in use, not that the graph is unread, when the robot spans two domains', async () => {
    const { c, warnings } = client();
    const done = c.connect(URL);
    const router = new Router(mock.last());
    router.open();
    await done;
    const other = { ...node(), domainId: 4, zid: 'dd' };
    router.snapshot(nodeToken(node()), nodeToken(other));
    c.publish('/cmd', 'std_msgs/msg/String', { data: 'x' });
    const mine = warnings.filter((w) => w.includes('/cmd'));
    expect(mine).toHaveLength(1);
    expect(mine[0]).not.toContain('not read yet');
    expect(mine[0]).toContain('domain');
  });

  it('does not list a topic whose publisher could not be set up', async () => {
    const { c } = client();
    await connected(c, ...JAZZY);
    c.publish('/cmd', 'my_pkg/msg/Thing', { a: 1 });
    expect((await c.getAvailableTopics()).map((t) => t.topic)).not.toContain('/cmd');
  });

  it('a publish under another type on the same topic re-advertises it under that type', async () => {
    const { c } = client();
    const router = await connected(c, ...JAZZY);
    c.publish('/x', 'std_msgs/msg/String', { data: 'a' });
    const [first] = publisherTokens(router.ws);
    c.publish('/x', 'std_msgs/msg/Int32', { data: 5 });
    expect(sentMessages(router.ws)).toContainEqual({ kind: 'u-token', id: first!.id });
    const last = puts(router.ws).at(-1)!;
    expect(last.key).toBe(`${DOMAIN}/x/${INT32_DDS}/${INT32_HASH}`);
    expect(INT32_CODEC.decode(last.payload)).toEqual({ ok: true, message: { data: 5 } });
    expect(readAttachment(last.attachment!)!.sequence).toBe(1n);
  });

  it("moves to the robot's type hash when an endpoint with another hash appears later", async () => {
    const { c, warnings } = client();
    const router = await connected(c, ...JAZZY);
    c.ensureAdvertised('/cmd', 'std_msgs/msg/String');
    const [first] = publisherTokens(router.ws);
    expect(first!.entity).toMatchObject({ hashSegment: STRING_HASH });
    router.declare(50, endpoint('subscriber', '/cmd', STRING_DDS, OTHER_HASH));
    expect(sentMessages(router.ws)).toContainEqual({ kind: 'u-token', id: first!.id });
    c.publish('/cmd', 'std_msgs/msg/String', { data: 'x' });
    expect(puts(router.ws)).toEqual([]);
    expect(warnings.filter((w) => w.includes(OTHER_HASH))).toHaveLength(1);
  });
});

describe('publish: control priority', () => {
  it('goes out on the next tick, a newer publish on the topic replacing a waiting one', async () => {
    const { c } = client();
    const router = await connected(c, ...JAZZY);
    c.publish('/cmd', 'std_msgs/msg/String', { data: 'go' }, { priority: 'control' });
    c.publish('/cmd', 'std_msgs/msg/String', { data: 'stop' }, { priority: 'control' });
    expect(puts(router.ws)).toEqual([]);
    await vi.advanceTimersByTimeAsync(0);
    const sent = puts(router.ws);
    expect(sent).toHaveLength(1);
    expect(STRING_CODEC.decode(sent[0]!.payload)).toEqual({ ok: true, message: { data: 'stop' } });
  });

  it('unadvertise() withdraws a waiting control publish, even if the topic is advertised again', async () => {
    const { c } = client();
    const router = await connected(c, ...JAZZY);
    c.publish('/x', 'std_msgs/msg/String', { data: 'withdrawn' }, { priority: 'control' });
    c.unadvertise('/x');
    c.ensureAdvertised('/x', 'std_msgs/msg/String');
    await vi.advanceTimersByTimeAsync(0);
    expect(puts(router.ws)).toEqual([]);
  });

  it('disconnect() sends a waiting control publish before the CLOSE', async () => {
    const { c } = client();
    const router = await connected(c, ...JAZZY);
    c.publish('/cmd', 'std_msgs/msg/String', { data: 'stop' }, { priority: 'control' });
    await c.disconnect();
    const order = sentMessages(router.ws)
      .filter((m) => m.kind === 'put' || m.kind === 'close')
      .map((m) => m.kind);
    expect(order).toEqual(['put', 'close']);
  });

  it('a publish that cannot be encoded at the tick is logged, never thrown from the timer', async () => {
    const { c, errors } = client();
    const router = await connected(c, ...JAZZY);
    // An int64 cannot hold 1.5: the CDR writer throws.
    c.publish('/cmd', 'std_msgs/msg/Int64', { data: 1.5 }, { priority: 'control' });
    await vi.advanceTimersByTimeAsync(0);
    expect(puts(router.ws)).toEqual([]);
    expect(errors.join('\n')).toContain('/cmd');
  });

  it('a data-priority publish that cannot be encoded throws to the caller, and sends nothing', async () => {
    const { c } = client();
    const router = await connected(c, ...JAZZY);
    expect(() => c.publish('/cmd', 'std_msgs/msg/Int64', { data: 1.5 })).toThrow(/1\.5/);
    expect(puts(router.ws)).toEqual([]);
    c.publish('/cmd', 'std_msgs/msg/Int64', { data: 2 });
    expect(readAttachment(puts(router.ws)[0]!.attachment!)!.sequence).toBe(1n);
  });
});

describe('publish: robot time', () => {
  it('throws RobotTimeUnknownError for ROBOT_NOW while robot time is unknown, and sends nothing', async () => {
    const { c } = client();
    const router = await connected(c, ...JAZZY);
    expect(c.getRobotTimeStatus().source).toBe('unknown');
    expect(() =>
      c.publish('/stamped', 'std_msgs/msg/Header', { stamp: ROBOT_NOW, frame_id: 'base_link' }),
    ).toThrow(RobotTimeUnknownError);
    expect(puts(router.ws)).toEqual([]);
  });
});
