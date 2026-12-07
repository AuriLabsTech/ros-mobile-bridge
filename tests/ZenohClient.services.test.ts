// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * ZenohClient stage 5: `callService` and the parameter surface. A call is a
 * Zenoh query on the service key the server's `SS` token names, its exact
 * type hash included, with target AllComplete, the request's CDR as the
 * query body and the rmw attachment. The first reply answers it; a
 * RESPONSE_FINAL with no reply rejects at once (ADR 0030 decision 6). The
 * client declares one `SC` token per service it calls.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse as parseRosMsgDef } from '@foxglove/rosmsg';
import { ZenohClient } from '../src/ZenohClient';
import { cdrPayloadCodec } from '../src/cdrPayload';
import { ParameterServiceError, ServiceResponseDecodeError } from '../src/errors';
import { ROBOT_NOW } from '../src/robotTime';
import { readAttachment } from '../src/rmwZenoh/attachment';
import { serviceTypeHash } from '../src/rmwZenoh/typeHash';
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
import { readExtensions } from '../src/zenoh/extensions';
import { readNetworkMessage } from '../src/zenoh/network';
import { readTransportMessage } from '../src/zenoh/transport';
import type { ProtocolClientOptions } from '../src/types';
import {
  installMockWebSocket,
  type MockWebSocket,
  type MockWebSocketHandle,
} from './_helpers/mock-websocket';
import {
  dFinal,
  dToken,
  frame,
  hex,
  initAck,
  openAck,
  reply,
  replyErr,
  responseFinal,
  uToken,
} from './zenoh/routerFrames';

const URL = 'ws://robot.local:7448';
const DOMAIN = 3;
const GRAPH_INTEREST = 1;
const ADD_DDS = 'example_interfaces::srv::dds_::AddTwoInts_';
/** The hash of the AddTwoInts text below, which a server of it carries. */
const ADD_HASH = serviceTypeHash(
  'example_interfaces/srv/AddTwoInts',
  'int64 a\nint64 b',
  'int64 sum',
  new Map(),
)!;
const OTHER_HASH = `RIHS01_${'a'.repeat(64)}`;
/** `rcl_interfaces/srv/ListParameters` on Jazzy (`fixtures/rmw-zenoh/jazzy-service-hashes.json`). */
const LIST_HASH = 'RIHS01_3e6062bfbb27bfb8730d4cef2558221f51a11646d78e7bb30a1e83afac3aad9d';
const TRIGGER_DDS = 'std_srvs::srv::dds_::Trigger_';
const ADD_KEY = `${DOMAIN}/add_two_ints/${ADD_DDS}/${ADD_HASH}`;
const SCHEMA_TEXTS = { 'example_interfaces/srv/AddTwoInts': 'int64 a\nint64 b\n---\nint64 sum' };
const REQUEST_CODEC = cdrPayloadCodec(parseRosMsgDef('int64 a\nint64 b', { ros2: true }));
const RESPONSE_CODEC = cdrPayloadCodec(parseRosMsgDef('int64 sum', { ros2: true }));
const sum = (n: bigint): Uint8Array => RESPONSE_CODEC.encode({ sum: n });

let mock: MockWebSocketHandle;

beforeEach(() => {
  vi.useFakeTimers();
  mock = installMockWebSocket();
});
afterEach(() => {
  mock.restore();
  vi.useRealTimers();
});

function node(zid = 'c26adc9d8932fed91e0d0a47365cc5e7', name = 'server'): NodeInfo {
  return { domainId: DOMAIN, zid, nodeId: '0', enclave: '/', namespace: '/', name };
}

function endpoint(
  kind: EndpointKind,
  name: string,
  ddsType = ADD_DDS,
  hashSegment = ADD_HASH,
  zid?: string,
): string {
  return endpointToken({
    node: node(zid),
    entityId: '1',
    kind,
    name,
    ddsType,
    hashSegment,
    qos: { ...DEFAULT_QOS },
  });
}

/** The add_two_ints server, as rmw_zenoh declares it. */
const ADD_SERVER = endpoint('service-server', '/add_two_ints');

/** A request the client sent, read back off the wire. */
interface SentRequest {
  rid: number;
  key: string;
  target: bigint | null;
  payload: Uint8Array | null;
  attachment: Uint8Array | null;
}

/** Every REQUEST in the client's frames, and the keys of the tokens it declared. */
function sent(ws: MockWebSocket): { requests: SentRequest[]; tokens: string[] } {
  const requests: SentRequest[] = [];
  const tokens: string[] = [];
  for (const buf of ws.sentBinary) {
    const r = new ByteReader(new Uint8Array(buf));
    let t: ReturnType<typeof readTransportMessage>;
    try {
      t = readTransportMessage(r);
    } catch {
      continue; // the handshake, which only a router reads
    }
    if (t.kind !== 'frame') continue;
    while (r.more()) {
      if ((r.peek() & 0x1f) === 0x1c) {
        requests.push(readRequest(r));
        continue;
      }
      const m = readNetworkMessage(r);
      if (m.kind === 'declare' && m.decl.kind === 'd-token') tokens.push(m.decl.wire.suffix);
    }
  }
  return { requests, tokens };
}

/** A REQUEST carrying a QUERY, as `encodeQuery` writes it. */
function readRequest(r: ByteReader): SentRequest {
  const h = r.u8();
  const rid = r.vle32();
  r.vle32(); // scope
  const key = new TextDecoder().decode(r.take(r.vle32()));
  let target: bigint | null = null;
  if (h & 0x80) {
    for (const e of readExtensions(r, [0x4])) if (e.enc === 'z64') target = e.value;
  }
  const bh = r.u8();
  if (bh & 0x20) r.vle32();
  if (bh & 0x40) r.bytes();
  let payload: Uint8Array | null = null;
  let attachment: Uint8Array | null = null;
  if (bh & 0x80) {
    for (const e of readExtensions(r, [0x3, 0x5])) {
      if (e.enc !== 'zbuf') continue;
      if (e.id === 0x3) {
        const body = new ByteReader(e.value);
        body.vle32(); // encoding
        payload = body.rest().slice();
      } else {
        attachment = e.value.slice();
      }
    }
  }
  return { rid, key, target, payload, attachment };
}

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

  declare(id: number, token: string): void {
    this.send(dToken(id, token));
  }

  undeclare(id: number): void {
    this.send(uToken(id));
  }

  /** Answer query `rid` with one reply per payload, then end it. */
  answer(rid: number, ...payloads: Uint8Array[]): void {
    this.send(...payloads.map((p) => reply(rid, ADD_KEY, p)), responseFinal(rid));
  }

  replyOnly(rid: number, payload: Uint8Array): void {
    this.send(reply(rid, ADD_KEY, payload));
  }

  refuse(rid: number, text: string): void {
    this.send(replyErr(rid, ADD_KEY, new TextEncoder().encode(text)), responseFinal(rid));
  }

  final(rid: number): void {
    this.send(responseFinal(rid));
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
  const c = new ZenohClient({
    latencyProbeMs: 0,
    schemaTexts: SCHEMA_TEXTS,
    ...options,
    logger: {
      log: () => {},
      warn: (...args: unknown[]) => warnings.push(args.map(String).join(' ')),
      error: () => {},
    },
  });
  return { c, warnings };
}

/** Connected, with no graph view yet. */
async function opened(c: ZenohClient): Promise<Router> {
  const done = c.connect(URL);
  const router = new Router(mock.last());
  router.open();
  await done;
  return router;
}

/** Connected, its first graph view holding a node and `graph`. */
async function connected(c: ZenohClient, ...graph: string[]): Promise<Router> {
  const router = await opened(c);
  router.snapshot(nodeToken(node()), ...graph);
  return router;
}

const lastRequest = (router: Router): SentRequest => {
  const { requests } = sent(router.ws);
  expect(requests.length).toBeGreaterThan(0);
  return requests[requests.length - 1]!;
};

/** Let the promise callbacks run; the timers are fake. */
const settle = () => vi.advanceTimersByTimeAsync(0);

describe('callService: the query', () => {
  it("queries the key of the server's SS token, its hash exact, target AllComplete, the request as CDR", async () => {
    const { c } = client();
    const router = await connected(c, ADD_SERVER);
    const call = c.callService('/add_two_ints', { a: 40n, b: 2n });
    const req = lastRequest(router);
    expect(req.key).toBe(ADD_KEY);
    expect(req.target).toBe(2n); // AllComplete
    expect(hex(req.payload!)).toBe(hex(REQUEST_CODEC.encode({ a: 40n, b: 2n })));
    router.answer(req.rid, sum(42n));
    await expect(call).resolves.toEqual({ sum: 42n });
  });

  it('carries the rmw attachment: sequence numbers from 1, one GID per service client', async () => {
    const { c } = client();
    const router = await connected(c, ADD_SERVER);
    void c.callService('/add_two_ints', { a: 1n, b: 2n }).catch(() => {});
    void c.callService('/add_two_ints', { a: 3n, b: 4n }).catch(() => {});
    const [first, second] = sent(router.ws).requests.map((r) => readAttachment(r.attachment!));
    expect(first!.sequence).toBe(1n);
    expect(second!.sequence).toBe(2n);
    expect(hex(first!.gid)).toBe(hex(second!.gid));
    expect(first!.gid).toHaveLength(16);
  });

  it('declares one SC token for the service, at the first call, with the server type and hash', async () => {
    const { c } = client();
    const router = await connected(c, ADD_SERVER);
    expect(sent(router.ws).tokens.filter((t) => t.includes('/SC/'))).toHaveLength(0);
    void c.callService('/add_two_ints', { a: 1n, b: 2n }).catch(() => {});
    void c.callService('/add_two_ints', { a: 3n, b: 4n }).catch(() => {});
    const sc = sent(router.ws).tokens.filter((t) => t.includes('/SC/'));
    expect(sc).toHaveLength(1);
    const parsed = parseLivelinessToken(sc[0]!);
    expect(parsed).toMatchObject({
      kind: 'service-client',
      name: '/add_two_ints',
      ddsType: ADD_DDS,
      hashSegment: ADD_HASH,
    });
  });

  it('fills an empty request with the zero values of its definition', async () => {
    const { c } = client();
    const router = await connected(c, ADD_SERVER);
    void c.callService('/add_two_ints', {}).catch(() => {});
    expect(hex(lastRequest(router).payload!)).toBe(hex(REQUEST_CODEC.encode({ a: 0n, b: 0n })));
  });

  it('takes an undefined or null request as empty, as Foxglove does', async () => {
    const { c } = client();
    const router = await connected(c, ADD_SERVER);
    const zeros = hex(REQUEST_CODEC.encode({ a: 0n, b: 0n }));
    for (const empty of [undefined, null]) {
      void c
        .callService('/add_two_ints', empty as unknown as Record<string, unknown>)
        .catch(() => {});
      await settle();
      expect(hex(lastRequest(router).payload!)).toBe(zeros);
    }
  });

  it('with no definition known, an undefined request goes out as the empty message and an array is refused', async () => {
    const { c } = client({ schemaTexts: {} });
    const router = await connected(c, ADD_SERVER);
    void c
      .callService('/add_two_ints', undefined as unknown as Record<string, unknown>)
      .catch(() => {});
    await settle();
    expect(hex(lastRequest(router).payload!)).toBe('0001000000');
    const before = sent(router.ws).requests.length;
    await expect(
      c.callService('/add_two_ints', [] as unknown as Record<string, unknown>),
    ).rejects.toThrow(/Failed to encode request/);
    expect(sent(router.ws).requests).toHaveLength(before);
  });

  it('on Humble, queries under TypeHashNotSupported', async () => {
    const { c } = client();
    const humble = endpoint('service-server', '/add_two_ints', ADD_DDS, TYPE_HASH_NOT_SUPPORTED);
    const router = await connected(c, humble);
    void c.callService('/add_two_ints', { a: 1n, b: 2n }).catch(() => {});
    expect(lastRequest(router).key).toBe(
      `${DOMAIN}/add_two_ints/${ADD_DDS}/${TYPE_HASH_NOT_SUPPORTED}`,
    );
  });

  it('waits for the first graph view, then sends', async () => {
    const { c } = client();
    const router = await opened(c);
    const call = c.callService('/add_two_ints', { a: 40n, b: 2n });
    expect(sent(router.ws).requests).toHaveLength(0);
    router.snapshot(nodeToken(node()), ADD_SERVER);
    await settle();
    const req = lastRequest(router);
    expect(req.key).toBe(ADD_KEY);
    router.answer(req.rid, sum(42n));
    await expect(call).resolves.toEqual({ sum: 42n });
  });

  it('a send that throws fails its own call only: the next waiting call still goes out', async () => {
    const { c } = client();
    const router = await opened(c);
    const first = c.callService('/add_two_ints', { a: 1n, b: 2n }).catch((e: unknown) => e);
    const second = c.callService('/add_two_ints', { a: 3n, b: 4n });
    const ws = router.ws;
    const send = ws.send.bind(ws);
    let failed = false;
    ws.send = (data: string | ArrayBuffer | ArrayBufferView) => {
      const bytes = data instanceof ArrayBuffer ? data : (data as Uint8Array).slice().buffer;
      const probe = { sentBinary: [bytes as ArrayBuffer] } as unknown as MockWebSocket;
      if (!failed && sent(probe).requests.length > 0) {
        failed = true;
        throw new Error('socket refused the write');
      }
      send(data);
    };
    router.snapshot(nodeToken(node()), ADD_SERVER);
    await settle();
    expect(String(await first)).toContain('socket refused the write');
    const req = lastRequest(router);
    expect(readAttachment(req.attachment!)!.sequence).toBe(2n);
    router.answer(req.rid, sum(7n));
    await expect(second).resolves.toEqual({ sum: 7n });
  });

  it('a call that times out waiting for the graph leaves nothing waiting behind', async () => {
    const { c } = client();
    await opened(c);
    const caught = c.callService('/add_two_ints', {}, { timeoutMs: 100 }).catch(() => {});
    await vi.advanceTimersByTimeAsync(100);
    await caught;
    expect((c as unknown as { graphWaiters: Set<unknown> }).graphWaiters.size).toBe(0);
  });

  it('a wait for the graph is bounded by the call timeout', async () => {
    const { c } = client();
    const router = await opened(c);
    const call = c.callService('/add_two_ints', { a: 1n, b: 2n }, { timeoutMs: 500 });
    const caught = call.catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(500);
    expect(String(await caught)).toContain('timed out after 500ms');
    router.snapshot(nodeToken(node()), ADD_SERVER);
    await settle();
    expect(sent(router.ws).requests).toHaveLength(0);
  });
});

describe('callService: refusals before anything is sent', () => {
  it('rejects at once when no server of that name is in the graph', async () => {
    const { c } = client();
    const router = await connected(c, endpoint('service-server', '/other'));
    await expect(c.callService('/add_two_ints', { a: 1n, b: 2n })).rejects.toThrow(
      'Service "/add_two_ints" not available',
    );
    expect(sent(router.ws).requests).toHaveLength(0);
  });

  it('a service client alone is no server', async () => {
    const { c } = client();
    const router = await connected(c, endpoint('service-client', '/add_two_ints'));
    await expect(c.callService('/add_two_ints', {})).rejects.toThrow('not available');
    expect(sent(router.ws).requests).toHaveLength(0);
  });

  it('rejects naming both types when two servers of the name disagree on the type', async () => {
    const { c } = client();
    const router = await connected(
      c,
      ADD_SERVER,
      endpoint('service-server', '/add_two_ints', TRIGGER_DDS, OTHER_HASH, 'dd'),
    );
    const err: unknown = await c.callService('/add_two_ints', {}).catch((e: unknown) => e);
    expect(String(err)).toContain('example_interfaces/srv/AddTwoInts');
    expect(String(err)).toContain('std_srvs/srv/Trigger');
    expect(sent(router.ws).requests).toHaveLength(0);
  });

  it('rejects when two servers of one type carry different hashes', async () => {
    const { c } = client();
    const router = await connected(
      c,
      ADD_SERVER,
      endpoint('service-server', '/add_two_ints', ADD_DDS, OTHER_HASH, 'dd'),
    );
    const err: unknown = await c.callService('/add_two_ints', {}).catch((e: unknown) => e);
    expect(String(err)).toContain(ADD_HASH);
    expect(String(err)).toContain(OTHER_HASH);
    expect(sent(router.ws).requests).toHaveLength(0);
  });

  it('two servers of one type and hash are one key: the call goes out', async () => {
    const { c } = client();
    const router = await connected(
      c,
      ADD_SERVER,
      endpoint('service-server', '/add_two_ints', ADD_DDS, ADD_HASH, 'dd'),
    );
    const call = c.callService('/add_two_ints', { a: 1n, b: 2n });
    const req = lastRequest(router);
    router.answer(req.rid, sum(3n), sum(3n));
    await expect(call).resolves.toEqual({ sum: 3n });
  });

  it("rejects naming both hashes when the definition held is not the server's type", async () => {
    const { c } = client();
    const router = await connected(
      c,
      endpoint('service-server', '/add_two_ints', ADD_DDS, OTHER_HASH),
    );
    const err: unknown = await c
      .callService('/add_two_ints', { a: 1n, b: 2n })
      .catch((e: unknown) => e);
    expect(String(err)).toContain(`the robot's type hash for example_interfaces/srv/AddTwoInts`);
    expect(String(err)).toContain(OTHER_HASH);
    expect(String(err)).toContain(ADD_HASH);
    expect(sent(router.ws).requests).toHaveLength(0);
  });

  it('rejects an empty request too when the definition held is not the server type', async () => {
    const { c } = client();
    const router = await connected(
      c,
      endpoint('service-server', '/add_two_ints', ADD_DDS, OTHER_HASH),
    );
    await expect(c.callService('/add_two_ints', {})).rejects.toThrow(OTHER_HASH);
    expect(sent(router.ws).requests).toHaveLength(0);
  });

  it('names the hash the bundled text gives when the server carries another', async () => {
    const LIST_DDS = 'rcl_interfaces::srv::dds_::ListParameters_';
    const { c } = client();
    await connected(c, endpoint('service-server', '/arm/list_parameters', LIST_DDS, OTHER_HASH));
    const err: unknown = await c.callService('/arm/list_parameters', {}).catch((e: unknown) => e);
    expect(String(err)).toContain(
      `${OTHER_HASH}, and the definition this client holds has ${LIST_HASH}`,
    );
  });

  it('says a hash could not be computed, not that it differs, when a referenced type is missing', async () => {
    const GO_DDS = 'my_robot::srv::dds_::Go_';
    const { c } = client({
      schemaTexts: { 'my_robot/srv/Go': 'my_robot/Mode mode\n---\nbool ok' },
    });
    const router = await connected(c, endpoint('service-server', '/go', GO_DDS, OTHER_HASH));
    const err: unknown = await c.callService('/go', {}).catch((e: unknown) => e);
    expect(String(err)).toContain('the type hash of my_robot/srv/Go could not be computed');
    expect(sent(router.ws).requests).toHaveLength(0);
  });

  it("a supplied text the server's hash refuses gives way to the bundled one", async () => {
    const LIST_DDS = 'rcl_interfaces::srv::dds_::ListParameters_';
    const { c } = client({
      // depth read as uint32: not the type the robot serves.
      schemaTexts: {
        'rcl_interfaces/srv/ListParameters': 'string[] prefixes\nuint32 depth\n---\nbool ok',
      },
    });
    const router = await connected(
      c,
      endpoint('service-server', '/controller/list_parameters', LIST_DDS, LIST_HASH),
    );
    void c
      .callService('/controller/list_parameters', { prefixes: ['a'], depth: 1n })
      .catch(() => {});
    const req = lastRequest(router);
    const bundled = cdrPayloadCodec(
      parseRosMsgDef('string[] prefixes\nuint64 depth', { ros2: true }),
    );
    expect(hex(req.payload!)).toBe(hex(bundled.encode({ prefixes: ['a'], depth: 1n })));
  });

  it('rejects a non-empty request when no definition of the type is known', async () => {
    const { c } = client({ schemaTexts: {} });
    const router = await connected(c, ADD_SERVER);
    await expect(c.callService('/add_two_ints', { a: 1n, b: 2n })).rejects.toThrow(
      /no usable request schema/,
    );
    expect(sent(router.ws).requests).toHaveLength(0);
  });

  it('throws synchronously on an invalid timeout, and refuses ROBOT_NOW', async () => {
    const { c } = client();
    await connected(c, ADD_SERVER);
    expect(() => c.callService('/add_two_ints', {}, { timeoutMs: 0 })).toThrow();
    expect(() => c.callService('/add_two_ints', { stamp: ROBOT_NOW })).toThrow(/ROBOT_NOW/);
  });

  it('rejects while not connected', async () => {
    const { c } = client();
    await expect(c.callService('/add_two_ints', {})).rejects.toThrow('Not connected');
  });
});

describe('callService: answers', () => {
  it('RESPONSE_FINAL with no reply rejects at once, saying the robot gave no answer', async () => {
    const { c } = client();
    const router = await connected(c, ADD_SERVER);
    const call = c.callService('/add_two_ints', { a: 1n, b: 2n });
    router.final(lastRequest(router).rid);
    await expect(call).rejects.toThrow(/"\/add_two_ints".*no answer/);
  });

  it('an ERR reply rejects with its text', async () => {
    const { c } = client();
    const router = await connected(c, ADD_SERVER);
    const call = c.callService('/add_two_ints', { a: 1n, b: 2n });
    router.refuse(lastRequest(router).rid, 'access denied');
    await expect(call).rejects.toThrow(/access denied/);
  });

  it('a reply the definition cannot read rejects with ServiceResponseDecodeError and the bytes', async () => {
    const { c } = client();
    const router = await connected(c, ADD_SERVER);
    const call = c.callService('/add_two_ints', { a: 1n, b: 2n });
    const junk = new Uint8Array([0, 1, 0, 0, 7]);
    router.answer(lastRequest(router).rid, junk);
    const err: unknown = await call.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ServiceResponseDecodeError);
    expect(err).toMatchObject({ reason: 'malformed', service: '/add_two_ints', encoding: 'cdr' });
    expect(hex((err as ServiceResponseDecodeError).bytes)).toBe(hex(junk));
  });

  it("with no definition, an empty request goes out as the fieldless CDR, and the reply rejects as 'no-schema'", async () => {
    const { c } = client({ schemaTexts: {} });
    const router = await connected(c, ADD_SERVER);
    const call = c.callService('/add_two_ints', {});
    const req = lastRequest(router);
    expect(hex(req.payload!)).toBe('0001000000');
    router.answer(req.rid, sum(0n));
    await expect(call).rejects.toMatchObject({
      name: 'ServiceResponseDecodeError',
      reason: 'no-schema',
    });
  });

  it('the first reply answers; a later one and the final change nothing', async () => {
    const { c } = client();
    const router = await connected(c, ADD_SERVER);
    const call = c.callService('/add_two_ints', { a: 1n, b: 2n });
    const rid = lastRequest(router).rid;
    router.replyOnly(rid, sum(3n));
    router.answer(rid, sum(99n));
    await expect(call).resolves.toEqual({ sum: 3n });
  });

  it('times out after timeoutMs; a late reply is dropped', async () => {
    const { c } = client();
    const router = await connected(c, ADD_SERVER);
    const call = c.callService('/add_two_ints', { a: 1n, b: 2n }, { timeoutMs: 1000 });
    const caught = call.catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(1000);
    expect(String(await caught)).toContain('Service call "/add_two_ints" timed out after 1000ms');
    router.answer(lastRequest(router).rid, sum(3n));
  });

  it('times out after 30 s by default', async () => {
    const { c } = client();
    await connected(c, ADD_SERVER);
    const caught = c.callService('/add_two_ints', { a: 1n, b: 2n }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(29_999);
    await vi.advanceTimersByTimeAsync(1);
    expect(String(await caught)).toContain('timed out after 30s');
  });

  it('disconnect() rejects a pending call', async () => {
    const { c } = client();
    await connected(c, ADD_SERVER);
    const caught = c.callService('/add_two_ints', { a: 1n, b: 2n }).catch((e: unknown) => e);
    await c.disconnect();
    expect(String(await caught)).toContain('Connection closed');
  });

  it('disconnect() rejects a call still waiting for the graph', async () => {
    const { c } = client();
    await opened(c);
    const caught = c.callService('/add_two_ints', {}).catch((e: unknown) => e);
    await c.disconnect();
    expect(String(await caught)).toContain('Connection closed');
  });

  it('reports the round trip to onLatency', async () => {
    const samples: number[] = [];
    const { c } = client({ onLatency: (ms) => samples.push(ms) });
    const router = await connected(c, ADD_SERVER);
    const call = c.callService('/add_two_ints', { a: 1n, b: 2n });
    await vi.advanceTimersByTimeAsync(25);
    router.answer(lastRequest(router).rid, sum(3n));
    await call;
    expect(samples).toEqual([25]);
  });

  it('an ERR reply and a RESPONSE_FINAL with no reply each complete a round trip; a timeout does not', async () => {
    const samples: number[] = [];
    const { c } = client({ onLatency: (ms) => samples.push(ms) });
    const router = await connected(c, ADD_SERVER);
    const refused = c.callService('/add_two_ints', { a: 1n, b: 2n }).catch(() => {});
    await vi.advanceTimersByTimeAsync(10);
    router.refuse(lastRequest(router).rid, 'denied');
    await refused;
    const unanswered = c.callService('/add_two_ints', { a: 1n, b: 2n }).catch(() => {});
    await vi.advanceTimersByTimeAsync(20);
    router.final(lastRequest(router).rid);
    await unanswered;
    const timedOut = c
      .callService('/add_two_ints', { a: 1n, b: 2n }, { timeoutMs: 50 })
      .catch(() => {});
    await vi.advanceTimersByTimeAsync(50);
    await timedOut;
    expect(samples).toEqual([10, 20]);
  });
});

describe('parameters over callService (ADR 0021)', () => {
  const DESCRIBE_DDS = 'rcl_interfaces::srv::dds_::ListParameters_';

  it('getParameterNodes lists the nodes whose list_parameters service is in the graph', async () => {
    const { c } = client();
    await connected(
      c,
      endpoint('service-server', '/controller/list_parameters', DESCRIBE_DDS, OTHER_HASH),
      endpoint('service-server', '/ns/demo/list_parameters', DESCRIBE_DDS, OTHER_HASH, 'dd'),
      ADD_SERVER,
    );
    await expect(c.getParameterNodes()).resolves.toEqual(['/controller', '/ns/demo']);
  });

  it('getParameterNodes lists a node once when its servers disagree on the type', async () => {
    const { c } = client();
    await connected(
      c,
      endpoint('service-server', '/arm/list_parameters', DESCRIBE_DDS, OTHER_HASH),
      endpoint('service-server', '/arm/list_parameters', TRIGGER_DDS, ADD_HASH, 'dd'),
    );
    await expect(c.getParameterNodes()).resolves.toEqual(['/arm']);
  });

  it('getParameterNodes waits for the first graph view', async () => {
    const { c } = client();
    const router = await opened(c);
    const nodes = c.getParameterNodes();
    router.snapshot(
      nodeToken(node()),
      endpoint('service-server', '/controller/list_parameters', DESCRIBE_DDS, OTHER_HASH),
    );
    await expect(nodes).resolves.toEqual(['/controller']);
  });

  it("getParameterNodes rejects as 'discovery-unavailable' when no domain is in use within the timeout", async () => {
    const { c } = client();
    await opened(c);
    const caught = c.getParameterNodes({ timeoutMs: 200 }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(200);
    const err = await caught;
    expect(err).toBeInstanceOf(ParameterServiceError);
    expect(err).toMatchObject({ reason: 'discovery-unavailable' });
  });

  it('listParameters queries the node list_parameters service and reads the names', async () => {
    const { c } = client();
    const listKey = `${DOMAIN}/controller/list_parameters/${DESCRIBE_DDS}/${LIST_HASH}`;
    const router = await connected(
      c,
      endpoint('service-server', '/controller/list_parameters', DESCRIBE_DDS, LIST_HASH),
    );
    const names = c.listParameters('/controller');
    await settle();
    const req = lastRequest(router);
    expect(req.key).toBe(listKey);
    const listResponse = cdrPayloadCodec(
      parseRosMsgDef(
        'ListParametersResult result\n' +
          '================================================================================\n' +
          'MSG: rcl_interfaces/ListParametersResult\nstring[] names\nstring[] prefixes',
        { ros2: true },
      ),
    );
    router.answer(
      req.rid,
      listResponse.encode({ result: { names: ['gain', 'rate'], prefixes: [] } }),
    );
    await expect(names).resolves.toEqual(['gain', 'rate']);
  });
});
