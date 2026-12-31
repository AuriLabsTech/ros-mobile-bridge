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
import { encodeAttachment, readAttachment } from '../src/rmwZenoh/attachment';
import { typeHash } from '../src/rmwZenoh/typeHash';
import {
  DEFAULT_QOS,
  TYPE_HASH_NOT_SUPPORTED,
  endpointToken,
  nodeToken,
  parseLivelinessToken,
  type EndpointKind,
  type NodeInfo,
} from '../src/rmwZenoh/keyExpr';
import { ByteReader } from '../src/zenoh/codec';
import { readNetworkMessage, readPushBody } from '../src/zenoh/network';
import { readTransportMessage } from '../src/zenoh/transport';
import type { ProtocolClientOptions, TopicInfo } from '../src/types';
import {
  advanceToReconnect,
  installMockWebSocket,
  type MockWebSocket,
  type MockWebSocketHandle,
} from './_helpers/mock-websocket';
import {
  dFinal,
  dToken,
  frame,
  initAck,
  openAck,
  reply,
  responseFinal,
  scopedPut,
  uToken,
} from './zenoh/routerFrames';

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

  /** Token `id` leaves the graph; a snapshot's tokens are 100, 101, ... in order. */
  undeclare(id: number): void {
    this.send(uToken(id));
  }

  /** A live PUT on `key` from the robot, with `attachment` when given. */
  put(key: string, payload: Uint8Array, attachment?: Uint8Array): void {
    this.send(scopedPut(0, key, payload, undefined, undefined, attachment));
  }

  /** Answer query `rid` with one sample on `key`, then end it. */
  answer(rid: number, key: string, payload: Uint8Array, attachment?: Uint8Array): void {
    this.send(reply(rid, key, payload, undefined, attachment), responseFinal(rid));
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
  const logs: string[] = [];
  const warnings: string[] = [];
  const errors: string[] = [];
  const c = new ZenohClient({
    latencyProbeMs: 0,
    ...options,
    logger: {
      log: (...args: unknown[]) => logs.push(args.map(String).join(' ')),
      warn: (...args: unknown[]) => warnings.push(args.map(String).join(' ')),
      error: (...args: unknown[]) => errors.push(args.map(String).join(' ')),
    },
  });
  return { c, logs, warnings, errors };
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
    // The robot is asked for its own description first; talker offers none.
    await vi.advanceTimersByTimeAsync(0);
    c.publish('/cmd', 'std_msgs/msg/String', { data: 'y' });
    expect(puts(router.ws)).toEqual([]);
    expect(publisherTokens(router.ws)).toEqual([]);
    const named = warnings.filter((w) => w.includes(OTHER_HASH));
    expect(named).toHaveLength(1);
    expect(named[0]).toContain('std_msgs/msg/String');
    expect(named[0]).toContain("the robot's own description could not be used");
  });

  it("drops the publish when only another topic carries the definition's hash: the topic's listener would not hear it", async () => {
    const { c } = client();
    const router = await connected(
      c,
      ...JAZZY,
      endpoint('subscriber', '/cmd', STRING_DDS, OTHER_HASH),
      endpoint('publisher', '/elsewhere', STRING_DDS, STRING_HASH),
    );
    c.publish('/cmd', 'std_msgs/msg/String', { data: 'x' });
    await vi.advanceTimersByTimeAsync(0);
    c.publish('/cmd', 'std_msgs/msg/String', { data: 'y' });
    expect(puts(router.ws)).toEqual([]);
    expect(publisherTokens(router.ws)).toEqual([]);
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
    // The robot is asked for its own description first; talker offers none.
    await vi.advanceTimersByTimeAsync(0);
    c.publish('/cmd', 'std_msgs/msg/String', { data: 'y' });
    expect(puts(router.ws)).toEqual([]);
    expect(warnings.filter((w) => w.includes(OTHER_HASH))).toHaveLength(1);
  });
});

// A publish made before the first graph view is held until the view is in,
// not dropped; bounded by the 30 s the goal path waits.
describe('publish: before the graph is read', () => {
  async function unread(c: ZenohClient): Promise<Router> {
    const done = c.connect(URL);
    const router = new Router(mock.last());
    router.open();
    await done;
    return router;
  }
  const data = (router: Router) =>
    puts(router.ws).map((p) => {
      const decoded = STRING_CODEC.decode(p.payload);
      return { key: p.key, data: decoded.ok ? String(decoded.message.data) : '<undecodable>' };
    });

  it('holds publishes and sends them in order once the view is in, without a warning', async () => {
    const { c, warnings } = client();
    const router = await unread(c);
    c.publish('/a', 'std_msgs/msg/String', { data: '1' });
    c.publish('/b', 'std_msgs/msg/String', { data: '2' });
    c.publish('/a', 'std_msgs/msg/String', { data: '3' });
    expect(puts(router.ws)).toEqual([]);
    router.snapshot(nodeToken(node()), ...JAZZY);
    expect(data(router)).toEqual([
      { key: `${DOMAIN}/a/${STRING_DDS}/${STRING_HASH}`, data: '1' },
      { key: `${DOMAIN}/b/${STRING_DDS}/${STRING_HASH}`, data: '2' },
      { key: `${DOMAIN}/a/${STRING_DDS}/${STRING_HASH}`, data: '3' },
    ]);
    expect(warnings.filter((w) => w.includes('/a') || w.includes('/b'))).toEqual([]);
  });

  it('holds a control-priority publish the same way', async () => {
    const { c } = client();
    const router = await unread(c);
    c.publish('/cmd', 'std_msgs/msg/String', { data: 'stop' }, { priority: 'control' });
    await vi.advanceTimersByTimeAsync(0);
    expect(puts(router.ws)).toEqual([]);
    router.snapshot(nodeToken(node()), ...JAZZY);
    expect(data(router).map((d) => d.data)).toEqual(['stop']);
  });

  // types.ts PublishOptions.priority: control publishes on one topic
  // coalesce, only the latest drains. Each tick's drain lands in the hold, so
  // the hold coalesces them too: no burst of stale commands at the view.
  it('keeps only the newest control publish per topic, across ticks, and every data publish', async () => {
    const { c } = client();
    const router = await unread(c);
    c.publish('/cmd', 'std_msgs/msg/String', { data: 'go' }, { priority: 'control' });
    await vi.advanceTimersByTimeAsync(0);
    c.publish('/a', 'std_msgs/msg/String', { data: '1' });
    c.publish('/cmd', 'std_msgs/msg/String', { data: 'go2' }, { priority: 'control' });
    await vi.advanceTimersByTimeAsync(0);
    c.publish('/a', 'std_msgs/msg/String', { data: '2' });
    c.publish('/cmd', 'std_msgs/msg/String', { data: 'stop' }, { priority: 'control' });
    await vi.advanceTimersByTimeAsync(0);
    router.snapshot(nodeToken(node()), ...JAZZY);
    expect(data(router).map((d) => d.data)).toEqual(['1', '2', 'stop']);
  });

  // Without the hold, a data publish goes at once and the control stop at
  // its tick after it: the stop lands last. The hold keeps that order.
  it('a control stop held after a data publish on its topic is sent after it', async () => {
    const { c } = client();
    const router = await unread(c);
    c.publish('/cmd', 'std_msgs/msg/String', { data: 'go' }, { priority: 'control' });
    await vi.advanceTimersByTimeAsync(0);
    c.publish('/cmd', 'std_msgs/msg/String', { data: 'go2' });
    c.publish('/cmd', 'std_msgs/msg/String', { data: 'stop' }, { priority: 'control' });
    await vi.advanceTimersByTimeAsync(0);
    router.snapshot(nodeToken(node()), ...JAZZY);
    expect(data(router).map((d) => d.data)).toEqual(['go2', 'stop']);
  });

  // PublishOptions.priority: one topic's publishes keep call order across
  // priorities. Once the graph is read nothing holds them, so a data publish
  // made while a control publish on its topic waits for its tick sends that
  // control publish first.
  it('after the graph view, a data publish goes after the control publish pending on its topic', async () => {
    const { c } = client();
    const router = await unread(c);
    router.snapshot(nodeToken(node()), ...JAZZY);
    c.publish('/cmd', 'std_msgs/msg/String', { data: 'go' }, { priority: 'control' });
    c.publish('/cmd', 'std_msgs/msg/String', { data: 'stop' });
    await vi.advanceTimersByTimeAsync(0);
    expect(data(router).map((d) => d.data)).toEqual(['go', 'stop']);
  });

  it('a view with no domain in use refuses what it held at once, with the domain warning', async () => {
    const { c, warnings } = client();
    const router = await unread(c);
    c.publish('/a', 'std_msgs/msg/String', { data: '1' });
    const other = { ...node(), domainId: 4, zid: 'dd' };
    router.snapshot(nodeToken(node()), nodeToken(other));
    const mine = warnings.filter((w) => w.includes('/a'));
    expect(mine).toHaveLength(1);
    expect(mine[0]).toContain('no ROS domain');
    // Both the drop and the warning about domains say what settles it.
    expect(mine[0]).toContain('domainId');
    expect(warnings.find((w) => w.includes('several ROS domains (3, 4)'))).toContain('domainId');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(warnings.filter((w) => w.includes('/a'))).toHaveLength(1);
    expect(puts(router.ws)).toEqual([]);
  });

  it('a first view with no nodes drops what it held, and a node that joins later does not send it', async () => {
    const { c, warnings } = client();
    const router = await unread(c);
    c.publish('/a', 'std_msgs/msg/String', { data: '1' });
    router.snapshot();
    expect(warnings.filter((w) => w.includes('/a'))).toHaveLength(1);
    router.declare(9, nodeToken(node()));
    expect(puts(router.ws)).toEqual([]);
  });

  it('unadvertise() of a topic with held publishes drops them with a warning naming the count', async () => {
    const { c, warnings } = client();
    const router = await unread(c);
    c.publish('/a', 'std_msgs/msg/String', { data: '1' });
    c.publish('/a', 'std_msgs/msg/String', { data: 'stop' }, { priority: 'control' });
    c.publish('/b', 'std_msgs/msg/String', { data: '2' });
    c.unadvertise('/a');
    const mine = warnings.filter((w) => w.includes('"/a"'));
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatch(/2 publishes/);
    expect(mine[0]).toContain('unadvertised');
    router.snapshot(nodeToken(node()), ...JAZZY);
    expect(data(router).map((d) => d.data)).toEqual(['2']);
  });

  it('disconnect() with held publishes drops them with a warning, the control stop included', async () => {
    const { c, warnings } = client();
    await unread(c);
    c.publish('/cmd', 'std_msgs/msg/String', { data: 'stop' }, { priority: 'control' });
    await c.disconnect();
    const mine = warnings.filter((w) => w.includes('"/cmd"'));
    expect(mine).toHaveLength(1);
    expect(mine[0]).toContain('disconnect');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(warnings.filter((w) => w.includes('"/cmd"'))).toHaveLength(1);
  });

  it('drops what it held after 30 s with one warning naming the count; a late view sends none of it', async () => {
    const { c, warnings } = client();
    const router = await unread(c);
    c.publish('/a', 'std_msgs/msg/String', { data: '1' });
    c.publish('/a', 'std_msgs/msg/String', { data: '2' });
    await vi.advanceTimersByTimeAsync(29_999);
    expect(warnings.filter((w) => w.includes('/a'))).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    const mine = warnings.filter((w) => w.includes('/a'));
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatch(/2 publishes/);
    router.snapshot(nodeToken(node()), ...JAZZY);
    expect(puts(router.ws)).toEqual([]);
  });

  it('a link that drops while publishes are held ends them silently: none sent later, no late warning', async () => {
    const { c, warnings } = client();
    const router = await unread(c);
    c.publish('/a', 'std_msgs/msg/String', { data: '1' });
    router.ws.simulateClose(1006);
    await advanceToReconnect(1);
    const second = new Router(mock.last());
    second.open();
    second.snapshot(nodeToken(node()), ...JAZZY);
    expect(puts(second.ws)).toEqual([]);
    expect(warnings.filter((w) => w.includes('/a'))).toEqual([]);
  });

  it('a link that drops while publishes are held gives no late warning, even with no view after it', async () => {
    const { c, warnings } = client();
    const router = await unread(c);
    c.publish('/a', 'std_msgs/msg/String', { data: '1' });
    router.ws.simulateClose(1006);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(warnings.filter((w) => w.includes('/a'))).toEqual([]);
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

  // ADR 0039 decision 3: the app's last control publish (a stop) goes out
  // under the old publisher before its token is undeclared, and only once.
  it('unadvertise() sends a waiting control publish before the undeclare, never again after', async () => {
    const { c } = client();
    const router = await connected(c, ...JAZZY);
    c.publish('/x', 'std_msgs/msg/String', { data: 'stop' }, { priority: 'control' });
    const [token] = publisherTokens(router.ws);
    c.unadvertise('/x');
    c.ensureAdvertised('/x', 'std_msgs/msg/String');
    await vi.advanceTimersByTimeAsync(0);
    const order = sentMessages(router.ws)
      .filter((m) => m.kind === 'put' || (m.kind === 'u-token' && m.id === token!.id))
      .map((m) => m.kind);
    expect(order).toEqual(['put', 'u-token']);
    expect(STRING_CODEC.decode(puts(router.ws)[0]!.payload)).toEqual({
      ok: true,
      message: { data: 'stop' },
    });
  });

  it('unadvertise() still tears down when sending the waiting control publish throws', async () => {
    const { c, errors } = client();
    const router = await connected(c, ...JAZZY);
    c.publish('/x', 'std_msgs/msg/String', { data: 'stop' }, { priority: 'control' });
    const [token] = publisherTokens(router.ws);
    vi.spyOn(router.ws, 'send').mockImplementationOnce(() => {
      throw new Error('link down');
    });
    expect(() => c.unadvertise('/x')).not.toThrow();
    expect(sentMessages(router.ws)).toContainEqual({ kind: 'u-token', id: token!.id });
    expect((await c.getAvailableTopics()).map((t) => t.topic)).not.toContain('/x');
    expect(errors.join('\n')).toContain('/x');
  });

  it("a type change sends the old type's waiting control publish before re-advertising", async () => {
    const { c } = client();
    const router = await connected(c, ...JAZZY);
    c.publish('/x', 'std_msgs/msg/String', { data: 'stop' }, { priority: 'control' });
    const [token] = publisherTokens(router.ws);
    c.publish('/x', 'std_msgs/msg/Int32', { data: 5 });
    await vi.advanceTimersByTimeAsync(0);
    const order = sentMessages(router.ws)
      .filter((m) => m.kind === 'put' || (m.kind === 'u-token' && m.id === token!.id))
      .map((m) => (m.kind === 'put' ? m.key : m.kind));
    expect(order).toEqual([
      `${DOMAIN}/x/${STRING_DDS}/${STRING_HASH}`,
      'u-token',
      `${DOMAIN}/x/${INT32_DDS}/${INT32_HASH}`,
    ]);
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

  // ADR 0037 decision 4: the attachment's source time is the publisher's
  // clock, which no router rewrites.
  const HEADER_CODEC = cdrPayloadCodec(
    parseRosMsgDef(
      'builtin_interfaces/Time stamp\nstring frame_id\n' +
        '================================================================================\n' +
        'MSG: builtin_interfaces/Time\nint32 sec\nuint32 nanosec',
      { ros2: true },
    ),
  );
  const CHATTER_KEY = `${DOMAIN}/chatter/${STRING_DDS}/${STRING_HASH}`;
  /** Robot time is this far ahead of this device's monotonic clock. */
  const ROBOT_OFFSET_MS = 1_800_000_000_000;
  const robotNowNs = (): bigint =>
    BigInt(Math.round((performance.now() + ROBOT_OFFSET_MS) * 1_000_000));
  /** An rmw attachment whose publisher stamped it `delayMs` before now, robot time. */
  const sentAgo = (delayMs: number, sequence = 1n): Uint8Array =>
    encodeAttachment({
      sequence,
      sourceTimeNs: robotNowNs() - BigInt(delayMs * 1_000_000),
      gid: new Uint8Array(16).fill(7),
    });
  const stampMs = (payload: Uint8Array): number => {
    const decoded = HEADER_CODEC.decode(payload);
    if (!decoded.ok) throw new Error('not a Header');
    const s = (decoded.message as { stamp: { sec: number; nanosec: number } }).stamp;
    return s.sec * 1000 + s.nanosec / 1_000_000;
  };
  const latchedChatter = endpointToken({
    node: node(),
    entityId: '1',
    kind: 'publisher',
    name: '/chatter',
    ddsType: STRING_DDS,
    hashSegment: STRING_HASH,
    qos: { ...DEFAULT_QOS, durability: 'transient-local', depth: 1 },
  });

  it("stamps ROBOT_NOW from the source time in the samples' rmw attachments", async () => {
    const { c } = client();
    const router = await connected(
      c,
      ...JAZZY,
      endpoint('publisher', '/chatter', STRING_DDS, STRING_HASH),
    );
    c.subscribe('/chatter', () => {});
    // Two samples a second apart, each 20 ms on the way.
    router.put(CHATTER_KEY, STRING_CODEC.encode({ data: 'a' }), sentAgo(20));
    await vi.advanceTimersByTimeAsync(1_000);
    router.put(CHATTER_KEY, STRING_CODEC.encode({ data: 'b' }), sentAgo(20, 2n));
    expect(c.getRobotTimeStatus().source).toBe('estimate');

    const calledAtMs = Number(robotNowNs()) / 1e6;
    c.publish('/stamped', 'std_msgs/msg/Header', { stamp: ROBOT_NOW, frame_id: 'base_link' });
    const [sent] = puts(router.ws);
    // The estimate trails robot time by the 20 ms delay.
    expect(stampMs(sent!.payload)).toBeCloseTo(calledAtMs - 20, 0);
  });

  it('a sample with no rmw attachment says nothing about robot time', async () => {
    const { c } = client();
    const router = await connected(
      c,
      ...JAZZY,
      endpoint('publisher', '/chatter', STRING_DDS, STRING_HASH),
    );
    c.subscribe('/chatter', () => {});
    router.put(CHATTER_KEY, STRING_CODEC.encode({ data: 'a' }));
    await vi.advanceTimersByTimeAsync(1_000);
    router.put(CHATTER_KEY, STRING_CODEC.encode({ data: 'b' }));
    expect(c.getRobotTimeStatus().source).toBe('unknown');
  });

  it('a history reply does not feed robot time: a latched sample may be hours old', async () => {
    const { c } = client();
    const router = await connected(c, ...JAZZY, latchedChatter);
    const got: unknown[] = [];
    c.subscribe('/chatter', (m) => got.push(m.data), { disableAdaptive: true });
    router.put(CHATTER_KEY, STRING_CODEC.encode({ data: 'a' }), sentAgo(20));
    await vi.advanceTimersByTimeAsync(1_000);
    router.put(CHATTER_KEY, STRING_CODEC.encode({ data: 'b' }), sentAgo(20, 2n));
    expect(c.getRobotTimeStatus().source).toBe('estimate');
    // Fed to the clock, an hour-old stamp would read as a backward step and
    // turn robot time unknown.
    router.answer(1, CHATTER_KEY, STRING_CODEC.encode({ data: 'old' }), sentAgo(3_600_000));
    // The reply reached the subscription, so the guard, not a filter, kept it out.
    expect(got).toContainEqual({ data: 'old' });
    expect(c.getRobotTimeStatus().source).toBe('estimate');
  });

  it('forgets robot time on disconnect', async () => {
    const { c } = client();
    const router = await connected(
      c,
      ...JAZZY,
      endpoint('publisher', '/chatter', STRING_DDS, STRING_HASH),
    );
    c.subscribe('/chatter', () => {});
    router.put(CHATTER_KEY, STRING_CODEC.encode({ data: 'a' }), sentAgo(20));
    await vi.advanceTimersByTimeAsync(1_000);
    router.put(CHATTER_KEY, STRING_CODEC.encode({ data: 'b' }), sentAgo(20, 2n));
    expect(c.getRobotTimeStatus().source).toBe('estimate');
    await c.disconnect();
    expect(c.getRobotTimeStatus()).toEqual({ source: 'unknown', simTime: null, sampleAgeMs: null });
  });
});

// ADR 0037 decision 4: under sim time, /clock is the only source. A node on
// sim time subscribes to /clock itself (research 2026-12-06, probed on
// Jazzy and Humble), so the graph says which clock a topic's listeners use.
describe('publish: robot time under sim time', () => {
  const CLOCK_DDS = 'rosgraph_msgs::msg::dds_::Clock_';
  const CLOCK_KEY = `${DOMAIN}/clock/${CLOCK_DDS}/${OTHER_HASH}`;
  const HEADER_DDS = 'std_msgs::msg::dds_::Header_';
  const HEADER_HASH = typeHash(
    'std_msgs/msg/Header',
    'builtin_interfaces/Time stamp\nstring frame_id',
    new Map(),
  )!;
  const CHATTER_KEY = `${DOMAIN}/chatter/${STRING_DDS}/${STRING_HASH}`;
  const HEADER_CODEC = cdrPayloadCodec(
    parseRosMsgDef(
      'builtin_interfaces/Time stamp\nstring frame_id\n' +
        '================================================================================\n' +
        'MSG: builtin_interfaces/Time\nint32 sec\nuint32 nanosec',
      { ros2: true },
    ),
  );

  /** A node on the robot subscribing to `topic`, and to /clock when `sim`. */
  function listener(zid: string, name: string, topic: string, sim: boolean): string[] {
    const n: NodeInfo = { ...node(), zid, name };
    const sub = (t: string, dds: string, hash: string, id: string) =>
      endpointToken({
        node: n,
        entityId: id,
        kind: 'subscriber',
        name: t,
        ddsType: dds,
        hashSegment: hash,
        qos: { ...DEFAULT_QOS },
      });
    const out = [nodeToken(n), sub(topic, HEADER_DDS, HEADER_HASH, '1')];
    if (sim) out.push(sub('/clock', CLOCK_DDS, OTHER_HASH, '2'));
    return out;
  }
  /** The simulator's /clock publisher. */
  const clockPublisher = endpoint('publisher', '/clock', CLOCK_DDS, OTHER_HASH);

  /** A rosgraph_msgs/msg/Clock sample, CDR little endian. */
  function clockSample(sec: number, nanosec: number): Uint8Array {
    const bytes = new Uint8Array(12);
    bytes[1] = 0x01;
    const view = new DataView(bytes.buffer);
    view.setInt32(4, sec, true);
    view.setUint32(8, nanosec, true);
    return bytes;
  }

  const stampOf = (payload: Uint8Array): { sec: number; nanosec: number } => {
    const decoded = HEADER_CODEC.decode(payload);
    if (!decoded.ok) throw new Error('not a Header');
    return (decoded.message as { stamp: { sec: number; nanosec: number } }).stamp;
  };

  const wallAttachment = (seq: bigint): Uint8Array =>
    encodeAttachment({
      sequence: seq,
      sourceTimeNs: BigInt(Date.now()) * 1_000_000n,
      gid: new Uint8Array(16).fill(7),
    });

  it('stamps ROBOT_NOW from /clock when the topic listens on sim time, and reports simTime', async () => {
    const { c } = client();
    const router = await connected(c, clockPublisher, ...listener('aa', 'servo', '/cmd', true));
    c.subscribe('/clock', () => {});
    // Clock is not bundled: the simulator's node is asked for it first.
    await vi.advanceTimersByTimeAsync(0);
    router.put(CLOCK_KEY, clockSample(120, 500_000_000));
    expect(c.getRobotTimeStatus()).toMatchObject({ source: 'estimate', simTime: true });
    c.publish('/cmd', 'std_msgs/msg/Header', { stamp: ROBOT_NOW, frame_id: 'base_link' });
    expect(stampOf(puts(router.ws)[0]!.payload)).toEqual({ sec: 120, nanosec: 500_000_000 });
  });

  it('never stamps a sim-time topic from the wall time in sample attachments', async () => {
    const { c } = client();
    const router = await connected(
      c,
      clockPublisher,
      endpoint('publisher', '/chatter', STRING_DDS, STRING_HASH),
      ...listener('aa', 'servo', '/cmd', true),
    );
    c.subscribe('/chatter', () => {});
    router.put(CHATTER_KEY, STRING_CODEC.encode({ data: 'a' }), wallAttachment(1n));
    await vi.advanceTimersByTimeAsync(1_000);
    router.put(CHATTER_KEY, STRING_CODEC.encode({ data: 'b' }), wallAttachment(2n));
    expect(c.getRobotTimeStatus()).toEqual({ source: 'unknown', simTime: true, sampleAgeMs: null });
    expect(() =>
      c.publish('/cmd', 'std_msgs/msg/Header', { stamp: ROBOT_NOW, frame_id: 'base_link' }),
    ).toThrow(RobotTimeUnknownError);
    expect(puts(router.ws)).toEqual([]);
  });

  // Robot-wide (Benja, 2026-12-06): a stray wall-time node, such as an echo
  // on the topic or a second phone, neither flips nor blocks a topic.
  it("stamps from /clock when one of the topic's listeners runs on wall time", async () => {
    const { c } = client();
    const router = await connected(
      c,
      clockPublisher,
      ...listener('aa', 'servo', '/cmd', true),
      ...listener('bb', 'echo', '/cmd', false),
    );
    c.subscribe('/clock', () => {});
    await vi.advanceTimersByTimeAsync(0);
    router.put(CLOCK_KEY, clockSample(120, 0));
    c.publish('/cmd', 'std_msgs/msg/Header', { stamp: ROBOT_NOW, frame_id: 'base_link' });
    expect(stampOf(puts(router.ws)[0]!.payload)).toEqual({ sec: 120, nanosec: 0 });
  });

  it('stamps from /clock a topic whose listeners run on wall time, when another robot node runs on sim time', async () => {
    const { c } = client();
    const router = await connected(
      c,
      clockPublisher,
      endpoint('publisher', '/chatter', STRING_DDS, STRING_HASH),
      ...listener('aa', 'servo', '/cmd', false),
      ...listener('bb', 'sim', '/other', true),
    );
    c.subscribe('/chatter', () => {});
    c.subscribe('/clock', () => {});
    router.put(CHATTER_KEY, STRING_CODEC.encode({ data: 'a' }), wallAttachment(1n));
    await vi.advanceTimersByTimeAsync(1_000);
    router.put(CHATTER_KEY, STRING_CODEC.encode({ data: 'b' }), wallAttachment(2n));
    router.put(CLOCK_KEY, clockSample(120, 0));
    c.publish('/cmd', 'std_msgs/msg/Header', { stamp: ROBOT_NOW, frame_id: 'base_link' });
    expect(stampOf(puts(router.ws)[0]!.payload)).toEqual({ sec: 120, nanosec: 0 });
  });

  it('logs once when it finds the robot on simulated time, and again after a new connect', async () => {
    const { c, logs } = client();
    await connected(c, clockPublisher, ...listener('aa', 'servo', '/cmd', true));
    const told = () => logs.filter((l) => l.includes('simulated time') && l.includes('/clock'));
    expect(told()).toHaveLength(1);
    await c.disconnect();
    await connected(c, clockPublisher, ...listener('aa', 'servo', '/cmd', true));
    expect(told()).toHaveLength(2);
  });

  it('tells onLog listeners too, and a listener that disconnects on that line leaves the lists unavailable', async () => {
    const { c } = client();
    const lines: string[] = [];
    c.onLog((line) => {
      lines.push(line);
      if (line.includes('simulated time')) void c.disconnect();
    });
    await connected(c, clockPublisher, ...listener('aa', 'servo', '/cmd', true));
    expect(lines.filter((l) => l.includes('simulated time'))).toHaveLength(1);
    expect(c.getDiscoveryState().topics.state).not.toBe('available');
  });

  it('reads sim time only from the topic named /clock, and keeps it when another Clock topic ends', async () => {
    const { c } = client();
    const BAG_CLOCK_KEY = `${DOMAIN}/bag/clock/${CLOCK_DDS}/${OTHER_HASH}`;
    const router = await connected(
      c,
      clockPublisher,
      endpoint('publisher', '/bag/clock', CLOCK_DDS, OTHER_HASH),
      ...listener('aa', 'servo', '/cmd', true),
    );
    c.subscribe('/clock', () => {});
    const offBag = c.subscribe('/bag/clock', () => {});
    await vi.advanceTimersByTimeAsync(0);
    router.put(BAG_CLOCK_KEY, clockSample(999, 0));
    expect(c.getRobotTimeStatus()).toEqual({ source: 'unknown', simTime: true, sampleAgeMs: null });
    router.put(CLOCK_KEY, clockSample(120, 0));
    offBag();
    c.publish('/cmd', 'std_msgs/msg/Header', { stamp: ROBOT_NOW, frame_id: 'base_link' });
    expect(stampOf(puts(router.ws)[0]!.payload)).toEqual({ sec: 120, nanosec: 0 });
  });

  it('does not log simulated time for a robot on wall time', async () => {
    const { c, logs } = client();
    await connected(c, ...listener('aa', 'servo', '/cmd', false));
    expect(logs.filter((l) => l.includes('simulated time'))).toEqual([]);
  });

  it('forgets the /clock time on disconnect', async () => {
    const { c } = client();
    const router = await connected(c, clockPublisher, ...listener('aa', 'servo', '/cmd', true));
    c.subscribe('/clock', () => {});
    router.put(CLOCK_KEY, clockSample(120, 0));
    await c.disconnect();
    expect(c.getRobotTimeStatus()).toEqual({ source: 'unknown', simTime: null, sampleAgeMs: null });
  });

  it('forgets the /clock time when the /clock subscription ends: the simulation runs on without it', async () => {
    const { c } = client();
    const router = await connected(c, clockPublisher, ...listener('aa', 'servo', '/cmd', true));
    const off = c.subscribe('/clock', () => {});
    await vi.advanceTimersByTimeAsync(0);
    router.put(CLOCK_KEY, clockSample(120, 0));
    expect(c.getRobotTimeStatus().source).toBe('estimate');
    off();
    expect(c.getRobotTimeStatus()).toEqual({ source: 'unknown', simTime: true, sampleAgeMs: null });
    expect(() =>
      c.publish('/cmd', 'std_msgs/msg/Header', { stamp: ROBOT_NOW, frame_id: 'base_link' }),
    ).toThrow(RobotTimeUnknownError);
  });

  it('forgets the /clock time when the /clock subscription ends after the simulator left', async () => {
    const { c } = client();
    const router = await connected(c, clockPublisher, ...listener('aa', 'servo', '/cmd', true));
    const off = c.subscribe('/clock', () => {});
    router.put(CLOCK_KEY, clockSample(120, 0));
    router.undeclare(101); // the simulator's /clock publisher
    off();
    expect(c.getRobotTimeStatus()).toEqual({ source: 'unknown', simTime: true, sampleAgeMs: null });
    expect(() =>
      c.publish('/cmd', 'std_msgs/msg/Header', { stamp: ROBOT_NOW, frame_id: 'base_link' }),
    ).toThrow(RobotTimeUnknownError);
  });

  it('reads sim time only from a /clock of type rosgraph_msgs/msg/Clock', async () => {
    const { c } = client();
    const FLOAT64_DDS = 'std_msgs::msg::dds_::Float64_';
    const router = await connected(
      c,
      endpoint('publisher', '/clock', FLOAT64_DDS, OTHER_HASH),
      ...listener('aa', 'servo', '/cmd', true),
    );
    c.subscribe('/clock', () => {});
    // Twelve bytes of CDR, read as a Clock would give 120 s.
    router.put(`${DOMAIN}/clock/${FLOAT64_DDS}/${OTHER_HASH}`, clockSample(120, 0));
    expect(c.getRobotTimeStatus()).toEqual({ source: 'unknown', simTime: true, sampleAgeMs: null });
  });
});
