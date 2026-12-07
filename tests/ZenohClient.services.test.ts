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

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse as parseRosMsgDef } from '@foxglove/rosmsg';
import { ZenohClient } from '../src/ZenohClient';
import { cdrPayloadCodec } from '../src/cdrPayload';
import {
  LONGEST_CALL_TIMEOUT_MS,
  ParameterServiceError,
  ServiceResponseDecodeError,
} from '../src/errors';
import { ROBOT_NOW } from '../src/robotTime';
import { readAttachment } from '../src/rmwZenoh/attachment';
import { serviceTypeHash, typeHash } from '../src/rmwZenoh/typeHash';
import { SchemaSources } from '../src/schemaSources';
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
import { readExtensions, type Extension } from '../src/zenoh/extensions';
import { readNetworkMessage, readPushBody } from '../src/zenoh/network';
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
  scopedPut,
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
  /** The Timeout extension (id 6), milliseconds; null when absent. */
  timeoutMs: bigint | null;
  payload: Uint8Array | null;
  attachment: Uint8Array | null;
}

/** Every REQUEST and PUT in the client's frames, and the keys of the tokens it declared. */
function sent(ws: MockWebSocket): {
  requests: SentRequest[];
  tokens: string[];
  puts: { key: string; payload: Uint8Array }[];
} {
  const requests: SentRequest[] = [];
  const tokens: string[] = [];
  const puts: { key: string; payload: Uint8Array }[] = [];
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
      if (m.kind === 'push') puts.push({ key: m.wire.suffix, payload: readPushBody(r).payload });
      if (m.kind === 'declare' && m.decl.kind === 'd-token') tokens.push(m.decl.wire.suffix);
    }
  }
  return { requests, tokens, puts };
}

/** The value of the Z64 extension `id`, or null when absent. */
function z64Of(exts: readonly Extension[], id: number): bigint | null {
  for (const e of exts) if (e.id === id && e.enc === 'z64') return e.value;
  return null;
}

/** A REQUEST carrying a QUERY, as `encodeQuery` writes it. */
function readRequest(r: ByteReader): SentRequest {
  const h = r.u8();
  const rid = r.vle32();
  r.vle32(); // scope
  const key = new TextDecoder().decode(r.take(r.vle32()));
  const exts = h & 0x80 ? readExtensions(r, [0x4, 0x6]) : [];
  const target = z64Of(exts, 0x4);
  const timeoutMs = z64Of(exts, 0x6);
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
  return { rid, key, target, timeoutMs, payload, attachment };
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

  put(key: string, payload: Uint8Array): void {
    this.send(scopedPut(0, key, payload));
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
    schemaTexts: SCHEMA_TEXTS,
    ...options,
    logger: {
      log: () => {},
      warn: (...args: unknown[]) => warnings.push(args.map(String).join(' ')),
      error: (...args: unknown[]) => errors.push(args.map(String).join(' ')),
    },
  });
  return { c, warnings, errors };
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

  it("carries the call's deadline to the router, 1 s later: timeoutMs, else the 30 s default", async () => {
    // The router ends a query at its own queries_default_timeout unless the
    // REQUEST names one; a call allowed longer than that default must say so.
    // The second more lets the local timer win when the app's timers run late.
    const { c } = client();
    const router = await connected(c, ADD_SERVER);
    void c.callService('/add_two_ints', { a: 1n, b: 2n }, { timeoutMs: 700_000 }).catch(() => {});
    void c.callService('/add_two_ints', { a: 3n, b: 4n }).catch(() => {});
    const [long, plain] = sent(router.ws).requests;
    expect(long!.timeoutMs).toBe(701_000n);
    expect(plain!.timeoutMs).toBe(31_000n);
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
    expect(() => c.callService('/add_two_ints', {}, { timeoutMs: 2_147_483_648 })).toThrow(
      /no more than/,
    );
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
    // The server's node is asked for its description first; it has no such service.
    await settle();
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

  it('keeps waiting at the longest accepted timeout, and gives the router 1 s more', async () => {
    // Real timers: the fake ones do not fire an overflowing delay early.
    vi.useRealTimers();
    const { c } = client();
    const router = await connected(c, ADD_SERVER);
    let settled = false;
    const call = c
      .callService('/add_two_ints', { a: 1n, b: 2n }, { timeoutMs: LONGEST_CALL_TIMEOUT_MS })
      .then(
        () => (settled = true),
        () => (settled = true),
      );
    // A delay above 2^31 - 1 ms would fire after about 1 ms.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(lastRequest(router).timeoutMs).toBe(BigInt(LONGEST_CALL_TIMEOUT_MS + 1000));
    expect(settled).toBe(false);
    await c.disconnect();
    await call;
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

/**
 * ADR 0030 decision 7, step 3: with no supplied or bundled text for a type,
 * the client asks the node behind it, through that node's
 * `~/get_type_description`, and uses the answer once it hashes to the type.
 */
describe("the robot's own description", () => {
  const TD = 'type_description_interfaces/srv/GetTypeDescription';
  const TD_DDS = 'type_description_interfaces::srv::dds_::GetTypeDescription_';
  const bundled = new SchemaSources();
  const TD_HASH = bundled.local(`${TD}_Request`, 'current')!.serviceTypeHash!()!;
  const TD_REQUEST = cdrPayloadCodec(bundled.local(`${TD}_Request`, 'current')!.defs);
  const TD_RESPONSE = cdrPayloadCodec(bundled.local(`${TD}_Response`, 'current')!.defs);
  const TD_KEY = `${DOMAIN}/server/get_type_description/${TD_DDS}/${TD_HASH}`;
  /** The node `server`'s description service, as rmw_zenoh declares it. */
  const TD_SERVER = endpoint('service-server', '/server/get_type_description', TD_DDS, TD_HASH);

  const ft = (typeId: number, capacity = 0, nested = '') => ({
    type_id: typeId,
    capacity: BigInt(capacity),
    string_capacity: 0n,
    nested_type_name: nested,
  });
  const f = (name: string, type: ReturnType<typeof ft>) => ({ name, type, default_value: '' });
  const described = (root: unknown, referenced: unknown[] = []) =>
    TD_RESPONSE.encode({
      successful: true,
      failure_reason: '',
      type_description: { type_description: root, referenced_type_descriptions: referenced },
      type_sources: [],
      extra_information: [],
    });
  /** AddTwoInts as a Jazzy node describes it: the service, its three parts and their types. */
  const ADD_DESCRIPTION = described(
    {
      type_name: 'example_interfaces/srv/AddTwoInts',
      fields: [
        f('request_message', ft(1, 0, 'example_interfaces/srv/AddTwoInts_Request')),
        f('response_message', ft(1, 0, 'example_interfaces/srv/AddTwoInts_Response')),
        f('event_message', ft(1, 0, 'example_interfaces/srv/AddTwoInts_Event')),
      ],
    },
    [
      { type_name: 'builtin_interfaces/msg/Time', fields: [f('sec', ft(6)), f('nanosec', ft(7))] },
      {
        type_name: 'example_interfaces/srv/AddTwoInts_Event',
        fields: [
          f('info', ft(1, 0, 'service_msgs/msg/ServiceEventInfo')),
          f('request', ft(97, 1, 'example_interfaces/srv/AddTwoInts_Request')),
          f('response', ft(97, 1, 'example_interfaces/srv/AddTwoInts_Response')),
        ],
      },
      {
        type_name: 'example_interfaces/srv/AddTwoInts_Request',
        fields: [f('a', ft(8)), f('b', ft(8))],
      },
      { type_name: 'example_interfaces/srv/AddTwoInts_Response', fields: [f('sum', ft(8))] },
      {
        type_name: 'service_msgs/msg/ServiceEventInfo',
        fields: [
          f('event_type', ft(3)),
          f('stamp', ft(1, 0, 'builtin_interfaces/msg/Time')),
          f('client_gid', ft(51, 16)),
          f('sequence_number', ft(8)),
        ],
      },
    ],
  );
  const requestsTo = (router: Router, key: string) =>
    sent(router.ws).requests.filter((r) => r.key === key);

  it("asks the server's node, by the type and the server's hash, then calls with the answer", async () => {
    const { c } = client({ schemaTexts: {} });
    const router = await connected(c, ADD_SERVER, TD_SERVER);
    const call = c.callService('/add_two_ints', { a: 2n, b: 3n });
    const [ask] = requestsTo(router, TD_KEY);
    expect(ask).toBeDefined();
    expect(TD_REQUEST.decode(ask!.payload!)).toEqual({
      ok: true,
      message: {
        type_name: 'example_interfaces/srv/AddTwoInts',
        type_hash: ADD_HASH,
        include_type_sources: false,
      },
    });
    expect(requestsTo(router, ADD_KEY)).toHaveLength(0);
    router.answer(ask!.rid, ADD_DESCRIPTION);
    await settle();
    const [req] = requestsTo(router, ADD_KEY);
    expect(hex(req!.payload!)).toBe(hex(REQUEST_CODEC.encode({ a: 2n, b: 3n })));
    router.answer(req!.rid, sum(5n));
    await expect(call).resolves.toEqual({ sum: 5n });
  });

  it('sends the call when the refresh after the answer throws, and logs it', async () => {
    const { c, errors } = client({ schemaTexts: {} });
    const router = await connected(c, ADD_SERVER, TD_SERVER);
    const call = c.callService('/add_two_ints', { a: 2n, b: 3n });
    vi.spyOn(
      c as unknown as { refreshSubscriptions(): void },
      'refreshSubscriptions',
    ).mockImplementationOnce(() => {
      throw new Error('socket refused the write');
    });
    router.answer(requestsTo(router, TD_KEY)[0]!.rid, ADD_DESCRIPTION);
    await settle();
    const [req] = requestsTo(router, ADD_KEY);
    expect(req).toBeDefined();
    router.answer(req!.rid, sum(5n));
    await expect(call).resolves.toEqual({ sum: 5n });
    expect(errors.join('\n')).toMatch(/socket refused the write/);
  });

  it('asks once per type and hash on a link', async () => {
    const { c } = client({ schemaTexts: {} });
    const router = await connected(c, ADD_SERVER, TD_SERVER);
    const first = c.callService('/add_two_ints', { a: 1n, b: 1n });
    router.answer(requestsTo(router, TD_KEY)[0]!.rid, ADD_DESCRIPTION);
    await settle();
    router.answer(requestsTo(router, ADD_KEY)[0]!.rid, sum(2n));
    await first;
    const second = c.callService('/add_two_ints', { a: 2n, b: 2n });
    expect(requestsTo(router, TD_KEY)).toHaveLength(1);
    router.answer(requestsTo(router, ADD_KEY)[1]!.rid, sum(4n));
    await expect(second).resolves.toEqual({ sum: 4n });
  });

  it("a supplied text the server's hash refuses gives way to the robot's description", async () => {
    const { c } = client({
      schemaTexts: { 'example_interfaces/srv/AddTwoInts': 'int32 a\nint32 b\n---\nint32 sum' },
    });
    const router = await connected(c, ADD_SERVER, TD_SERVER);
    const call = c.callService('/add_two_ints', { a: 2n, b: 3n });
    router.answer(requestsTo(router, TD_KEY)[0]!.rid, ADD_DESCRIPTION);
    await settle();
    router.answer(requestsTo(router, ADD_KEY)[0]!.rid, sum(5n));
    await expect(call).resolves.toEqual({ sum: 5n });
  });

  it("refuses the call, naming the robot's reason, when the text held is refused and the robot has no description", async () => {
    const { c } = client({
      schemaTexts: { 'example_interfaces/srv/AddTwoInts': 'int32 a\nint32 b\n---\nint32 sum' },
    });
    const router = await connected(c, ADD_SERVER, TD_SERVER);
    const call = c.callService('/add_two_ints', { a: 2n, b: 3n });
    router.answer(
      requestsTo(router, TD_KEY)[0]!.rid,
      TD_RESPONSE.encode({
        successful: false,
        failure_reason: 'Type not currently in use by this node',
        type_description: {
          type_description: { type_name: '', fields: [] },
          referenced_type_descriptions: [],
        },
        type_sources: [],
        extra_information: [],
      }),
    );
    await expect(call).rejects.toThrow(
      /definition this client holds has RIHS01_[0-9a-f]{64}\..*The robot's own description could not be used: \/server: Type not currently in use by this node\./s,
    );
    expect(requestsTo(router, ADD_KEY)).toHaveLength(0);
  });

  it('on Humble, asks no node: Humble has no description service', async () => {
    const { c } = client({ schemaTexts: {} });
    const humble = endpoint('service-server', '/add_two_ints', ADD_DDS, TYPE_HASH_NOT_SUPPORTED);
    const router = await connected(c, humble, TD_SERVER);
    void c.callService('/add_two_ints', {}).catch(() => {});
    await settle();
    expect(requestsTo(router, TD_KEY)).toHaveLength(0);
    expect(lastRequest(router).key).toBe(
      `${DOMAIN}/add_two_ints/${ADD_DDS}/${TYPE_HASH_NOT_SUPPORTED}`,
    );
  });

  it("a subscription waits pending for the publisher's node to answer, then decodes", async () => {
    const DOCK = 'my_robot/msg/Dock';
    const DOCK_DDS = 'my_robot::msg::dds_::Dock_';
    const DOCK_HASH = typeHash(DOCK, 'string name\nuint32 bay', new Map())!;
    const { c, warnings } = client({ schemaTexts: {} });
    const router = await connected(
      c,
      TD_SERVER,
      endpoint('publisher', '/dock', DOCK_DDS, DOCK_HASH),
    );
    const got: unknown[] = [];
    c.subscribe('/dock', (m) => got.push(m.data));
    expect(c.getSubscriptionState('/dock')).toBe('pending');
    const [ask] = requestsTo(router, TD_KEY);
    expect(TD_REQUEST.decode(ask!.payload!)).toMatchObject({
      message: { type_name: DOCK, type_hash: DOCK_HASH },
    });
    router.answer(
      ask!.rid,
      described({ type_name: DOCK, fields: [f('name', ft(17)), f('bay', ft(7))] }),
    );
    await settle();
    expect(c.getSubscriptionState('/dock')).toBe('active');
    const dock = cdrPayloadCodec(parseRosMsgDef('string name\nuint32 bay', { ros2: true }));
    router.put(`${DOMAIN}/dock/${DOCK_DDS}/${DOCK_HASH}`, dock.encode({ name: 'a', bay: 4 }));
    expect(got).toEqual([{ name: 'a', bay: 4 }]);
    expect(warnings.filter((w) => w.includes('Dock'))).toEqual([]);
  });

  it('asks a node that timed out again when the app subscribes again, never on its own', async () => {
    const DOCK = 'my_robot/msg/Dock';
    const DOCK_DDS = 'my_robot::msg::dds_::Dock_';
    const DOCK_HASH = typeHash(DOCK, 'string name\nuint32 bay', new Map())!;
    const { c, warnings } = client({ schemaTexts: {} });
    const router = await connected(
      c,
      TD_SERVER,
      endpoint('publisher', '/dock', DOCK_DDS, DOCK_HASH),
    );
    const stop = c.subscribe('/dock', () => {});
    await settle();
    expect(requestsTo(router, TD_KEY)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(c.getSubscriptionState('/dock')).toBe('active');
    router.put(`${DOMAIN}/dock/${DOCK_DDS}/${DOCK_HASH}`, new Uint8Array([0, 1, 0, 0]));
    expect(warnings.find((w) => w.includes('/dock'))).toMatch(/timed out after 5000ms/);
    // Nothing the app does: the node is not asked again.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(requestsTo(router, TD_KEY)).toHaveLength(1);
    stop();
    const got: unknown[] = [];
    c.subscribe('/dock', (m) => got.push(m.data));
    await settle();
    const asks = requestsTo(router, TD_KEY);
    expect(asks).toHaveLength(2);
    router.answer(
      asks[1]!.rid,
      described({ type_name: DOCK, fields: [f('name', ft(17)), f('bay', ft(7))] }),
    );
    await settle();
    const dock = cdrPayloadCodec(parseRosMsgDef('string name\nuint32 bay', { ros2: true }));
    router.put(`${DOMAIN}/dock/${DOCK_DDS}/${DOCK_HASH}`, dock.encode({ name: 'a', bay: 4 }));
    expect(got).toEqual([{ name: 'a', bay: 4 }]);
  });

  it('a raw topic asks a publisher node that joins it later', async () => {
    const DOCK = 'my_robot/msg/Dock';
    const DOCK_DDS = 'my_robot::msg::dds_::Dock_';
    const DOCK_HASH = typeHash(DOCK, 'string name\nuint32 bay', new Map())!;
    const { c } = client({ schemaTexts: {} });
    // `server` runs with its description service off.
    const router = await connected(c, endpoint('publisher', '/dock', DOCK_DDS, DOCK_HASH));
    const got: unknown[] = [];
    c.subscribe('/dock', (m) => got.push(m.data));
    await settle();
    const camKey = `${DOMAIN}/cam/get_type_description/${TD_DDS}/${TD_HASH}`;
    const onCam = (kind: EndpointKind, name: string, ddsType: string, hash: string) =>
      endpointToken({
        node: node('ab'.repeat(16), 'cam'),
        entityId: '1',
        kind,
        name,
        ddsType,
        hashSegment: hash,
        qos: { ...DEFAULT_QOS },
      });
    router.declare(91, onCam('service-server', '/cam/get_type_description', TD_DDS, TD_HASH));
    router.declare(92, onCam('publisher', '/dock', DOCK_DDS, DOCK_HASH));
    await settle();
    const [ask] = requestsTo(router, camKey);
    expect(ask).toBeDefined();
    // While cam is asked, the topic goes on delivering raw, as before.
    expect(c.getSubscriptionState('/dock')).toBe('active');
    router.put(`${DOMAIN}/dock/${DOCK_DDS}/${DOCK_HASH}`, new Uint8Array([0, 1, 0, 0]));
    expect(got).toEqual([new Uint8Array([0, 1, 0, 0])]);
    got.length = 0;
    // Past the delivery throttle's interval, so the next sample is not dropped as a burst.
    await vi.advanceTimersByTimeAsync(1_000);
    router.answer(
      ask!.rid,
      described({ type_name: DOCK, fields: [f('name', ft(17)), f('bay', ft(7))] }),
    );
    await settle();
    const dock = cdrPayloadCodec(parseRosMsgDef('string name\nuint32 bay', { ros2: true }));
    router.put(`${DOMAIN}/dock/${DOCK_DDS}/${DOCK_HASH}`, dock.encode({ name: 'a', bay: 4 }));
    expect(got).toEqual([{ name: 'a', bay: 4 }]);
  });

  it("a topic of a type another topic's node could not describe asks its own publisher's node", async () => {
    const DOCK = 'my_robot/msg/Dock';
    const DOCK_DDS = 'my_robot::msg::dds_::Dock_';
    const DOCK_HASH = typeHash(DOCK, 'string name\nuint32 bay', new Map())!;
    const CAM_ZID = 'ab'.repeat(16);
    const onCam = (kind: EndpointKind, name: string, ddsType: string, hash: string) =>
      endpointToken({
        node: node(CAM_ZID, 'cam'),
        entityId: '1',
        kind,
        name,
        ddsType,
        hashSegment: hash,
        qos: { ...DEFAULT_QOS },
      });
    const { c } = client({ schemaTexts: {} });
    // `server` runs with its description service off; `cam` has one.
    const router = await connected(
      c,
      endpoint('publisher', '/dock', DOCK_DDS, DOCK_HASH),
      onCam('service-server', '/cam/get_type_description', TD_DDS, TD_HASH),
      onCam('publisher', '/dock_cam', DOCK_DDS, DOCK_HASH),
    );
    c.subscribe('/dock', () => {});
    await settle();
    expect(c.getSubscriptionState('/dock')).toBe('active');
    const got: unknown[] = [];
    c.subscribe('/dock_cam', (m) => got.push(m.data));
    await settle();
    const camKey = `${DOMAIN}/cam/get_type_description/${TD_DDS}/${TD_HASH}`;
    const [ask] = requestsTo(router, camKey);
    expect(ask).toBeDefined();
    router.answer(
      ask!.rid,
      described({ type_name: DOCK, fields: [f('name', ft(17)), f('bay', ft(7))] }),
    );
    await settle();
    const dock = cdrPayloadCodec(parseRosMsgDef('string name\nuint32 bay', { ros2: true }));
    router.put(`${DOMAIN}/dock_cam/${DOCK_DDS}/${DOCK_HASH}`, dock.encode({ name: 'a', bay: 4 }));
    expect(got).toEqual([{ name: 'a', bay: 4 }]);
  });

  describe("an action the client holds no text for: its server node's description", () => {
    /**
     * A Jazzy node's own replies (`fixtures/rmw-zenoh/jazzy-action-type-descriptions.json`)
     * for `tf2_msgs/action/LookupTransform`, renamed `my_robot/action/Lookup`: the
     * bundle holds tf2_msgs, so the client would never ask for it. The hash is
     * the renamed text's own; `typeDescription.test.ts` checks the real replies
     * against the hashes ROS computed.
     */
    const REPLIES: Record<string, { description: unknown }> = JSON.parse(
      readFileSync(
        fileURLToPath(
          new globalThis.URL(
            './fixtures/rmw-zenoh/jazzy-action-type-descriptions.json',
            import.meta.url,
          ),
        ),
        'utf8',
      ).replace(/tf2_msgs\/action\/LookupTransform/g, 'my_robot/action/Lookup'),
      (k, v: unknown) =>
        (k === 'capacity' || k === 'string_capacity') && typeof v === 'number' ? BigInt(v) : v,
    );
    const SEND_GOAL = 'my_robot/action/Lookup_SendGoal';
    const SEND_GOAL_DDS = 'my_robot::action::dds_::Lookup_SendGoal_';
    /** The same action as a text, to compute the hash and read the wire with. */
    const sides = new SchemaSources({
      'my_robot/action/Lookup':
        'string target_frame\nstring source_frame\nbuiltin_interfaces/Time source_time\n' +
        'builtin_interfaces/Duration timeout\nbuiltin_interfaces/Time target_time\n' +
        'string fixed_frame\nbool advanced\n---\nbool ok\n---\n',
    });
    const SEND_GOAL_HASH = sides.local(`${SEND_GOAL}_Request`, 'current')!.serviceTypeHash!()!;
    const SERVICE = '/lookup/_action/send_goal';
    const SEND_GOAL_KEY = `${DOMAIN}/lookup/_action/send_goal/${SEND_GOAL_DDS}/${SEND_GOAL_HASH}`;
    const SERVER = endpoint('service-server', SERVICE, SEND_GOAL_DDS, SEND_GOAL_HASH);
    const reply = (name: string) =>
      TD_RESPONSE.encode({
        successful: true,
        failure_reason: '',
        type_description: REPLIES[name]!.description,
        type_sources: [],
        extra_information: [],
      });
    const GOAL = {
      target_frame: 'map',
      source_frame: 'base_link',
      source_time: { sec: 0, nanosec: 0 },
      timeout: { sec: 1, nanosec: 0 },
      target_time: { sec: 0, nanosec: 0 },
      fixed_frame: '',
      advanced: false,
    };
    const UUID = Array.from({ length: 16 }, (_, i) => i);

    it('sends a goal encoded from the description', async () => {
      const { c } = client({ schemaTexts: {} });
      const router = await connected(c, SERVER, TD_SERVER);
      const call = c.callService(SERVICE, { goal_id: { uuid: UUID }, goal: GOAL });
      const [ask] = requestsTo(router, TD_KEY);
      expect(TD_REQUEST.decode(ask!.payload!)).toMatchObject({
        message: { type_name: SEND_GOAL, type_hash: SEND_GOAL_HASH },
      });
      router.answer(ask!.rid, reply(SEND_GOAL));
      await settle();
      const [req] = requestsTo(router, SEND_GOAL_KEY);
      expect(req).toBeDefined();
      const request = cdrPayloadCodec(sides.local(`${SEND_GOAL}_Request`, 'current')!.defs);
      expect(request.decode(req!.payload!)).toMatchObject({
        message: {
          goal_id: { uuid: Uint8Array.from(UUID) },
          goal: { target_frame: 'map', source_frame: 'base_link', timeout: { sec: 1 } },
        },
      });
      const response = cdrPayloadCodec(sides.local(`${SEND_GOAL}_Response`, 'current')!.defs);
      router.answer(req!.rid, response.encode({ accepted: true, stamp: { sec: 7, nanosec: 0 } }));
      await expect(call).resolves.toEqual({ accepted: true, stamp: { sec: 7, nanosec: 0 } });
    });

    it("on Humble, sends a goal encoded from the app's .action text", async () => {
      const { c } = client({
        schemaTexts: {
          'my_robot/action/Lookup':
            'string target_frame\nstring source_frame\nbuiltin_interfaces/Time source_time\n' +
            'builtin_interfaces/Duration timeout\nbuiltin_interfaces/Time target_time\n' +
            'string fixed_frame\nbool advanced\n---\nbool ok\n---\n',
        },
      });
      const humble = endpoint('service-server', SERVICE, SEND_GOAL_DDS, TYPE_HASH_NOT_SUPPORTED);
      const router = await connected(c, humble);
      void c.callService(SERVICE, { goal_id: { uuid: UUID }, goal: GOAL }).catch(() => {});
      const req = lastRequest(router);
      expect(req.key).toBe(
        `${DOMAIN}/lookup/_action/send_goal/${SEND_GOAL_DDS}/${TYPE_HASH_NOT_SUPPORTED}`,
      );
      const request = cdrPayloadCodec(sides.local(`${SEND_GOAL}_Request`, 'humble')!.defs);
      expect(request.decode(req.payload!)).toMatchObject({
        message: { goal_id: { uuid: Uint8Array.from(UUID) }, goal: { target_frame: 'map' } },
      });
    });

    it("decodes the feedback topic from the server node's description", async () => {
      const FEEDBACK = 'my_robot/action/Lookup_FeedbackMessage';
      const FEEDBACK_DDS = 'my_robot::action::dds_::Lookup_FeedbackMessage_';
      const feedbackText = sides.local(FEEDBACK, 'current')!;
      const FEEDBACK_HASH = feedbackText.typeHash!()!;
      const { c } = client({ schemaTexts: {} });
      const router = await connected(
        c,
        TD_SERVER,
        endpoint('publisher', '/lookup/_action/feedback', FEEDBACK_DDS, FEEDBACK_HASH),
      );
      const got: unknown[] = [];
      c.subscribe('/lookup/_action/feedback', (m) => got.push(m.data));
      const [ask] = requestsTo(router, TD_KEY);
      expect(TD_REQUEST.decode(ask!.payload!)).toMatchObject({
        message: { type_name: FEEDBACK, type_hash: FEEDBACK_HASH },
      });
      router.answer(ask!.rid, reply(FEEDBACK));
      await settle();
      expect(c.getSubscriptionState('/lookup/_action/feedback')).toBe('active');
      const codec = cdrPayloadCodec(feedbackText.defs);
      router.put(
        `${DOMAIN}/lookup/_action/feedback/${FEEDBACK_DDS}/${FEEDBACK_HASH}`,
        codec.encode({ goal_id: { uuid: UUID }, feedback: {} }),
      );
      expect(got).toEqual([{ goal_id: { uuid: Uint8Array.from(UUID) }, feedback: {} }]);
    });

    it('gives the template of a send_goal side once the server node described it', async () => {
      const { c } = client({ schemaTexts: {} });
      const router = await connected(c, SERVER, TD_SERVER);
      const pending = c.getSchemaDefinition(`${SEND_GOAL}_Request`);
      await settle();
      const [ask] = requestsTo(router, TD_KEY);
      expect(ask).toBeDefined();
      expect(TD_REQUEST.decode(ask!.payload!)).toMatchObject({
        message: { type_name: SEND_GOAL, type_hash: SEND_GOAL_HASH },
      });
      router.answer(ask!.rid, reply(SEND_GOAL));
      const def = await pending;
      expect(def?.root).toBe(`${SEND_GOAL}_Request`);
      expect(c.getSchemaTemplate(`${SEND_GOAL}_Request`)).toMatchObject({
        goal: { target_frame: '', advanced: false },
      });
    });
  });

  describe('publishing', () => {
    const DOCK = 'my_robot/msg/Dock';
    const DOCK_DDS = 'my_robot::msg::dds_::Dock_';
    const DOCK_HASH = typeHash(DOCK, 'string name\nuint32 bay', new Map())!;
    const DOCK_KEY = `${DOMAIN}/dock/${DOCK_DDS}/${DOCK_HASH}`;
    const DOCK_CODEC = cdrPayloadCodec(parseRosMsgDef('string name\nuint32 bay', { ros2: true }));
    const DOCK_DESCRIPTION = described({
      type_name: DOCK,
      fields: [f('name', ft(17)), f('bay', ft(7))],
    });
    /** The node `server` listens on /dock. */
    const DOCK_LISTENER = endpoint('subscriber', '/dock', DOCK_DDS, DOCK_HASH);
    const refusal = (reason: string) =>
      TD_RESPONSE.encode({
        successful: false,
        failure_reason: reason,
        type_description: {
          type_description: { type_name: '', fields: [] },
          referenced_type_descriptions: [],
        },
        type_sources: [],
        extra_information: [],
      });
    const dockPublishers = (router: Router) =>
      sent(router.ws)
        .tokens.map(parseLivelinessToken)
        .filter((t) => t?.kind === 'publisher' && t.name === '/dock');

    it("drops a publish while the listener's node is asked, then publishes with its description", async () => {
      const { c, warnings } = client({ schemaTexts: {} });
      const router = await connected(c, TD_SERVER, DOCK_LISTENER);
      c.publish('/dock', DOCK, { name: 'early', bay: 1 });
      const [ask] = requestsTo(router, TD_KEY);
      expect(TD_REQUEST.decode(ask!.payload!)).toMatchObject({
        message: { type_name: DOCK, type_hash: DOCK_HASH },
      });
      expect(sent(router.ws).puts).toEqual([]);
      expect(warnings.filter((w) => w.includes('/dock'))).toHaveLength(1);
      expect(warnings.find((w) => w.includes('/dock'))).toMatch(/asked for its definition/);
      router.answer(ask!.rid, DOCK_DESCRIPTION);
      await settle();
      // The publish dropped while asking is never sent late.
      expect(sent(router.ws).puts).toEqual([]);
      c.publish('/dock', DOCK, { name: 'a', bay: 4 });
      const { puts } = sent(router.ws);
      expect(puts.map((p) => p.key)).toEqual([DOCK_KEY]);
      expect(DOCK_CODEC.decode(puts[0]!.payload)).toEqual({
        ok: true,
        message: { name: 'a', bay: 4 },
      });
      expect(dockPublishers(router)).toHaveLength(1);
      expect(requestsTo(router, TD_KEY)).toHaveLength(1);
    });

    it('ensureAdvertised starts the ask with no warning and declares the token on the answer', async () => {
      const { c, warnings } = client({ schemaTexts: {} });
      const router = await connected(c, TD_SERVER, DOCK_LISTENER);
      c.ensureAdvertised('/dock', DOCK);
      const [ask] = requestsTo(router, TD_KEY);
      expect(ask).toBeDefined();
      expect(warnings).toEqual([]);
      expect(dockPublishers(router)).toEqual([]);
      router.answer(ask!.rid, DOCK_DESCRIPTION);
      await settle();
      expect(dockPublishers(router)).toHaveLength(1);
      expect(dockPublishers(router)[0]).toMatchObject({ hashSegment: DOCK_HASH });
      c.publish('/dock', DOCK, { name: 'a', bay: 4 });
      expect(sent(router.ws).puts.map((p) => p.key)).toEqual([DOCK_KEY]);
      expect(warnings).toEqual([]);
    });

    it('asks a node that uses the type on another topic when nobody listens on the topic', async () => {
      const { c } = client({ schemaTexts: {} });
      const router = await connected(
        c,
        TD_SERVER,
        endpoint('publisher', '/dock_state', DOCK_DDS, DOCK_HASH),
      );
      c.ensureAdvertised('/dock', DOCK);
      router.answer(requestsTo(router, TD_KEY)[0]!.rid, DOCK_DESCRIPTION);
      await settle();
      c.publish('/dock', DOCK, { name: 'a', bay: 4 });
      expect(sent(router.ws).puts.map((p) => p.key)).toEqual([DOCK_KEY]);
    });

    it("a supplied text the robot's hash refuses gives way to the robot's description", async () => {
      const { c, warnings } = client({ schemaTexts: { [DOCK]: 'string name' } });
      const router = await connected(c, TD_SERVER, DOCK_LISTENER);
      c.publish('/dock', DOCK, { name: 'early' });
      // The warning while asking says why the text held does not serve.
      const asking = warnings.find((w) => w.includes('/dock'));
      expect(asking).not.toMatch(/not known/);
      expect(asking).toContain(typeHash(DOCK, 'string name', new Map())!);
      router.answer(requestsTo(router, TD_KEY)[0]!.rid, DOCK_DESCRIPTION);
      await settle();
      c.publish('/dock', DOCK, { name: 'a', bay: 4 });
      expect(sent(router.ws).puts.map((p) => p.key)).toEqual([DOCK_KEY]);
    });

    it("never publishes under a hash only another topic's node uses: the topic's listener would not hear it", async () => {
      const OLD_HASH = typeHash(DOCK, 'string name', new Map())!;
      const CAM_ZID = 'ab'.repeat(16);
      const onCam = (kind: EndpointKind, name: string, ddsType: string, hash: string) =>
        endpointToken({
          node: node(CAM_ZID, 'cam'),
          entityId: '1',
          kind,
          name,
          ddsType,
          hashSegment: hash,
          qos: { ...DEFAULT_QOS },
        });
      const camKey = `${DOMAIN}/cam/get_type_description/${TD_DDS}/${TD_HASH}`;
      const { c } = client({ schemaTexts: {} });
      // `cam` runs an older build of Dock on another topic.
      const router = await connected(
        c,
        TD_SERVER,
        DOCK_LISTENER,
        onCam('service-server', '/cam/get_type_description', TD_DDS, TD_HASH),
        onCam('publisher', '/dock_state', DOCK_DDS, OLD_HASH),
      );
      c.ensureAdvertised('/dock', DOCK);
      for (const ask of requestsTo(router, camKey)) {
        router.answer(ask.rid, described({ type_name: DOCK, fields: [f('name', ft(17))] }));
      }
      router.answer(requestsTo(router, TD_KEY)[0]!.rid, refusal('Type not in use'));
      await settle();
      c.publish('/dock', DOCK, { name: 'a' });
      expect(sent(router.ws).puts).toEqual([]);
      expect(dockPublishers(router)).toEqual([]);
    });

    it('logs both errors when acting on an answer fails for subscriptions and for publishers', async () => {
      const { c, errors } = client({ schemaTexts: {} });
      const router = await connected(c, TD_SERVER, DOCK_LISTENER);
      c.ensureAdvertised('/dock', DOCK);
      const inner = c as unknown as {
        refreshSubscriptions(): void;
        routeWaitingPublishers(): void;
      };
      vi.spyOn(inner, 'refreshSubscriptions').mockImplementationOnce(() => {
        throw new Error('subscriptions broke');
      });
      vi.spyOn(inner, 'routeWaitingPublishers').mockImplementationOnce(() => {
        throw new Error('publishers broke');
      });
      router.answer(requestsTo(router, TD_KEY)[0]!.rid, DOCK_DESCRIPTION);
      await settle();
      expect(errors.join('\n')).toMatch(/subscriptions broke/);
      expect(errors.join('\n')).toMatch(/publishers broke/);
    });

    it("drops publishes with one warning naming the robot's reason when no node can describe the type", async () => {
      const { c, warnings } = client({ schemaTexts: {} });
      const router = await connected(c, TD_SERVER, DOCK_LISTENER);
      c.ensureAdvertised('/dock', DOCK);
      router.answer(requestsTo(router, TD_KEY)[0]!.rid, refusal('Type not in use'));
      await settle();
      c.publish('/dock', DOCK, { name: 'a', bay: 4 });
      c.publish('/dock', DOCK, { name: 'b', bay: 5 });
      expect(sent(router.ws).puts).toEqual([]);
      const named = warnings.filter((w) => w.includes('/dock'));
      expect(named).toHaveLength(1);
      expect(named[0]).toMatch(/schemaTexts/);
      expect(named[0]).toMatch(/\/server: Type not in use/);
      expect(requestsTo(router, TD_KEY)).toHaveLength(1);
    });

    it('asks a node that timed out again when the app advertises the topic again, never on its own', async () => {
      const { c, warnings } = client({ schemaTexts: {} });
      const router = await connected(c, TD_SERVER, DOCK_LISTENER);
      c.ensureAdvertised('/dock', DOCK);
      await vi.advanceTimersByTimeAsync(5_000);
      c.publish('/dock', DOCK, { name: 'a', bay: 4 });
      expect(warnings.find((w) => w.includes('/dock'))).toMatch(/timed out after 5000ms/);
      await vi.advanceTimersByTimeAsync(10_000);
      c.publish('/dock', DOCK, { name: 'a', bay: 4 });
      expect(requestsTo(router, TD_KEY)).toHaveLength(1);
      c.unadvertise('/dock');
      c.ensureAdvertised('/dock', DOCK);
      const asks = requestsTo(router, TD_KEY);
      expect(asks).toHaveLength(2);
      router.answer(asks[1]!.rid, DOCK_DESCRIPTION);
      await settle();
      c.publish('/dock', DOCK, { name: 'a', bay: 4 });
      expect(sent(router.ws).puts.map((p) => p.key)).toEqual([DOCK_KEY]);
    });
  });

  describe('getSchemaDefinition and getSchemaTemplate', () => {
    const DOCK = 'my_robot/msg/Dock';
    const DOCK_DDS = 'my_robot::msg::dds_::Dock_';
    const DOCK_HASH = typeHash(DOCK, 'string name\nuint32 bay', new Map())!;
    const DOCK_DESCRIPTION = described({
      type_name: DOCK,
      fields: [f('name', ft(17)), f('bay', ft(7))],
    });
    const DOCK_PUBLISHER = endpoint('publisher', '/dock', DOCK_DDS, DOCK_HASH);
    const fieldNames = (def: Awaited<ReturnType<ZenohClient['getSchemaDefinition']>>) =>
      def?.types[def.root]?.fields.map((field) => field.name);

    it('answers a bundled type from the bundle, asking no node', async () => {
      const { c } = client({ schemaTexts: {} });
      const router = await connected(c, TD_SERVER);
      expect(c.getSchemaTemplate('geometry_msgs/msg/Vector3')).toEqual({ x: 0, y: 0, z: 0 });
      const def = await c.getSchemaDefinition('geometry_msgs/Vector3');
      expect(def?.root).toBe('geometry_msgs/msg/Vector3');
      expect(fieldNames(def)).toEqual(['x', 'y', 'z']);
      expect(requestsTo(router, TD_KEY)).toHaveLength(0);
    });

    it('answers a supplied text when the robot carries no hash for the type', async () => {
      const { c } = client({ schemaTexts: { [DOCK]: 'string name\nuint32 bay' } });
      await connected(c, TD_SERVER);
      expect(c.getSchemaTemplate(DOCK)).toEqual({ name: '', bay: 0 });
      expect(fieldNames(await c.getSchemaDefinition(DOCK))).toEqual(['name', 'bay']);
    });

    it('asks the nodes that use the type for its description, and the template follows once it is in', async () => {
      const { c } = client({ schemaTexts: {} });
      const router = await connected(c, TD_SERVER, DOCK_PUBLISHER);
      // The synchronous getter answers only from what is known, and asks nothing.
      expect(c.getSchemaTemplate(DOCK)).toBeNull();
      expect(requestsTo(router, TD_KEY)).toHaveLength(0);
      const pending = c.getSchemaDefinition(DOCK);
      await settle();
      const [ask] = requestsTo(router, TD_KEY);
      expect(TD_REQUEST.decode(ask!.payload!)).toMatchObject({
        message: { type_name: DOCK, type_hash: DOCK_HASH },
      });
      router.answer(ask!.rid, DOCK_DESCRIPTION);
      const def = await pending;
      expect(def?.root).toBe(DOCK);
      expect(fieldNames(def)).toEqual(['name', 'bay']);
      expect(c.getSchemaTemplate(DOCK)).toEqual({ name: '', bay: 0 });
      expect(requestsTo(router, TD_KEY)).toHaveLength(1);
    });

    it("never answers from a text the robot's hash refuses", async () => {
      const { c } = client({ schemaTexts: { [DOCK]: 'string name\nuint16 bay' } });
      const router = await connected(c, TD_SERVER, DOCK_PUBLISHER);
      expect(c.getSchemaTemplate(DOCK)).toBeNull();
      const pending = c.getSchemaDefinition(DOCK);
      await settle();
      router.answer(
        requestsTo(router, TD_KEY)[0]!.rid,
        TD_RESPONSE.encode({
          successful: false,
          failure_reason: 'Type not currently in use by this node',
          type_description: {
            type_description: { type_name: '', fields: [] },
            referenced_type_descriptions: [],
          },
          type_sources: [],
          extra_information: [],
        }),
      );
      await expect(pending).resolves.toBeNull();
      expect(c.getSchemaTemplate(DOCK)).toBeNull();
    });

    it("prefers the robot's description to a text its hash refuses", async () => {
      const { c } = client({ schemaTexts: { [DOCK]: 'string name\nuint16 bay' } });
      const router = await connected(c, TD_SERVER, DOCK_PUBLISHER);
      const pending = c.getSchemaDefinition(DOCK);
      await settle();
      const asks = requestsTo(router, TD_KEY);
      expect(asks).toHaveLength(1);
      router.answer(asks[0]!.rid, DOCK_DESCRIPTION);
      const def = await pending;
      expect(def?.types[DOCK]?.fields.find((field) => field.name === 'bay')?.type).toBe('uint32');
    });

    it("answers a service side from the server node's description of the service", async () => {
      const { c } = client({ schemaTexts: {} });
      const router = await connected(c, ADD_SERVER, TD_SERVER);
      const pending = c.getSchemaDefinition('example_interfaces/srv/AddTwoInts_Request');
      await settle();
      const [ask] = requestsTo(router, TD_KEY);
      expect(TD_REQUEST.decode(ask!.payload!)).toMatchObject({
        message: { type_name: 'example_interfaces/srv/AddTwoInts', type_hash: ADD_HASH },
      });
      router.answer(ask!.rid, ADD_DESCRIPTION);
      const def = await pending;
      expect(def?.root).toBe('example_interfaces/srv/AddTwoInts_Request');
      expect(fieldNames(def)).toEqual(['a', 'b']);
      expect(c.getSchemaTemplate('example_interfaces/srv/AddTwoInts_Response')).toEqual({
        sum: 0,
      });
    });

    it("answers a service side from a supplied text with the server's service hash, asking no node", async () => {
      const { c } = client();
      const router = await connected(c, ADD_SERVER, TD_SERVER);
      expect(c.getSchemaTemplate('example_interfaces/srv/AddTwoInts_Request')).toEqual({
        a: 0,
        b: 0,
      });
      expect(
        fieldNames(await c.getSchemaDefinition('example_interfaces/srv/AddTwoInts_Response')),
      ).toEqual(['sum']);
      expect(requestsTo(router, TD_KEY)).toHaveLength(0);
    });

    it("on Humble, answers from Humble's texts of the standard types", async () => {
      const RANGE_DDS = 'sensor_msgs::msg::dds_::Range_';
      const { c } = client({ schemaTexts: {} });
      await connected(c, endpoint('publisher', '/range', RANGE_DDS, TYPE_HASH_NOT_SUPPORTED));
      expect(c.getSchemaTemplate('sensor_msgs/msg/Range')).not.toHaveProperty('variance');
      expect(fieldNames(await c.getSchemaDefinition('sensor_msgs/msg/Range'))).not.toContain(
        'variance',
      );
    });

    it('waits for the first graph view before choosing, then asks the nodes it shows', async () => {
      const { c } = client({ schemaTexts: {} });
      const router = await opened(c);
      const pending = c.getSchemaDefinition(DOCK);
      await settle();
      router.snapshot(nodeToken(node()), TD_SERVER, DOCK_PUBLISHER);
      await settle();
      const [ask] = requestsTo(router, TD_KEY);
      expect(ask).toBeDefined();
      router.answer(ask!.rid, DOCK_DESCRIPTION);
      expect(fieldNames(await pending)).toEqual(['name', 'bay']);
    });

    it('answers from what it holds when no graph view comes within 2 s', async () => {
      const { c } = client({ schemaTexts: { [DOCK]: 'string name\nuint32 bay' } });
      await opened(c);
      const pending = c.getSchemaDefinition(DOCK);
      let done = false;
      void pending.then(() => (done = true));
      await vi.advanceTimersByTimeAsync(1_999);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(fieldNames(await pending)).toEqual(['name', 'bay']);
    });

    it('does not wait once the first graph view is in, even with no domain in use', async () => {
      const { c } = client({ schemaTexts: {} });
      const router = await opened(c);
      router.snapshot();
      let def: unknown;
      void c.getSchemaDefinition('geometry_msgs/msg/Vector3').then((d) => (def = d));
      await settle();
      expect(fieldNames(def as Awaited<ReturnType<ZenohClient['getSchemaDefinition']>>)).toEqual([
        'x',
        'y',
        'z',
      ]);
    });

    it('gives no template while connected before the first graph view: the naming is not known', async () => {
      const RANGE_DDS = 'sensor_msgs::msg::dds_::Range_';
      const { c } = client({ schemaTexts: {} });
      const router = await opened(c);
      expect(c.getSchemaTemplate('sensor_msgs/msg/Range')).toBeNull();
      router.snapshot(
        nodeToken(node()),
        endpoint('publisher', '/range', RANGE_DDS, TYPE_HASH_NOT_SUPPORTED),
      );
      expect(c.getSchemaTemplate('sensor_msgs/msg/Range')).not.toHaveProperty('variance');
    });

    it('reads a two-part service side as a service type', async () => {
      const { c } = client({ schemaTexts: {} });
      const router = await connected(c, ADD_SERVER, TD_SERVER);
      const pending = c.getSchemaDefinition('example_interfaces/AddTwoInts_Request');
      await settle();
      const asks = requestsTo(router, TD_KEY);
      expect(asks).toHaveLength(1);
      router.answer(asks[0]!.rid, ADD_DESCRIPTION);
      expect((await pending)?.root).toBe('example_interfaces/srv/AddTwoInts_Request');
    });

    it('answers from what it holds when not connected', async () => {
      const { c } = client({ schemaTexts: { [DOCK]: 'string name\nuint32 bay' } });
      expect(fieldNames(await c.getSchemaDefinition(DOCK))).toEqual(['name', 'bay']);
      expect(c.getSchemaTemplate(DOCK)).toEqual({ name: '', bay: 0 });
      expect(c.getSchemaTemplate('my_robot/msg/Unknown')).toBeNull();
    });

    it('does not ask a node that timed out again', async () => {
      const { c } = client({ schemaTexts: {} });
      const router = await connected(c, TD_SERVER, DOCK_PUBLISHER);
      const first = c.getSchemaDefinition(DOCK);
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(first).resolves.toBeNull();
      const second = c.getSchemaDefinition(DOCK);
      await settle();
      expect(requestsTo(router, TD_KEY)).toHaveLength(1);
      await expect(second).resolves.toBeNull();
    });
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
