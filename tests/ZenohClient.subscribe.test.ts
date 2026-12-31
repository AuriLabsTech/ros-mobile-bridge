// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * ZenohClient stage 3, first slice: subscribe on a topic, pending until a
 * publisher of one type shows in the graph (ADR 0004), then the subscriber
 * and its MS token are declared and each PUT is delivered through the shared
 * TopicDelivery, decoded from a supplied schema text or the bundled standard
 * definitions, or delivered raw.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse as parseRosMsgDef } from '@foxglove/rosmsg';
import { ZenohClient } from '../src/ZenohClient';
import { cdrPayloadCodec } from '../src/cdrPayload';
import { typeHash } from '../src/rmwZenoh/typeHash';
import {
  DEFAULT_QOS,
  endpointToken,
  nodeToken,
  type EndpointKind,
  type NodeInfo,
} from '../src/rmwZenoh/keyExpr';
import type { ProtocolClientOptions, RosMessage } from '../src/types';
import {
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
  replyErr,
  responseFinal,
  scopedPut,
  uToken,
} from './zenoh/routerFrames';

// The breaker trips only on sustained JS-thread lag, which has no injection
// seam; drive it directly, as breaker.clients.test.ts does.
const lag = vi.hoisted(() => ({ ms: 0 }));
vi.mock('../src/EventLoopMonitor', () => ({
  getMaxLagMs: () => lag.ms,
  getSustainedLagMs: () => lag.ms,
  setModeGetter: () => {},
}));

const URL = 'ws://robot.local:7448';
const STRING_HASH = 'RIHS01_df668c740482bbd48fb39d76a70dfd4bd59db1288021743503259e948f6b1a18';
const INT32_HASH = 'RIHS01_b6578ded3c58c626cfe8d1a6fb6e04f706f97e9f03d2727c9ff4e74b1cef0deb';
const STRING_DDS = 'std_msgs::msg::dds_::String_';
const INT32_DDS = 'std_msgs::msg::dds_::Int32_';
const GRAPH_INTEREST = 1;
const DOMAIN = 3;
const DATA_KEY = `${DOMAIN}/chatter/${STRING_DDS}/${STRING_HASH}`;
const SCHEMA_TEXTS = { 'std_msgs/msg/String': 'string data' };

const STRING_CODEC = cdrPayloadCodec(parseRosMsgDef('string data', { ros2: true }));

let mock: MockWebSocketHandle;

beforeEach(() => {
  lag.ms = 0;
  vi.useFakeTimers();
  mock = installMockWebSocket();
});
afterEach(() => {
  mock.restore();
  vi.useRealTimers();
});

function node(zid = 'c26adc9d8932fed91e0d0a47365cc5e7'): NodeInfo {
  return { domainId: DOMAIN, zid, nodeId: '0', enclave: '/', namespace: '/', name: 'talker' };
}

function endpoint(
  kind: EndpointKind,
  name: string,
  ddsType = STRING_DDS,
  hashSegment = STRING_HASH,
  zid?: string,
  qos: Partial<typeof DEFAULT_QOS> = {},
): string {
  return endpointToken({
    node: node(zid),
    entityId: '1',
    kind,
    name,
    ddsType,
    hashSegment,
    qos: { ...DEFAULT_QOS, ...qos },
  });
}

/** A transient local publisher of String on `/chatter`, from session `zid`. */
const latched = (zid: string, depth: number): string =>
  endpoint('publisher', '/chatter', STRING_DDS, STRING_HASH, zid, {
    durability: 'transient-local',
    depth,
  });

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

  put(key: string, payload: Uint8Array, stampNtp64?: bigint, clock?: number): void {
    this.send(scopedPut(0, key, payload, stampNtp64, clock));
  }

  /** Answer query `rid` with an error reply, then end it. */
  refuse(rid: number, key: string): void {
    this.send(replyErr(rid, key, new TextEncoder().encode('denied')), responseFinal(rid));
  }

  /** Answer query `rid` with one sample per payload on `key`, then end it. */
  answer(rid: number, key: string, ...payloads: Uint8Array[]): void {
    this.send(...payloads.map((p) => reply(rid, key, p)), responseFinal(rid));
  }

  /** Answer query `rid` with one sample stamped `stampNtp64`, then end it. */
  answerStamped(rid: number, key: string, payload: Uint8Array, stampNtp64: bigint): void {
    this.send(reply(rid, key, payload, stampNtp64), responseFinal(rid));
  }

  private send(...messages: Uint8Array[]): void {
    this.raw(frame(true, this.sn++, ...messages));
  }

  private raw(bytes: Uint8Array): void {
    this.ws.simulateMessage(
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    );
  }

  sentText(): string {
    return this.ws.sentBinary.map((b) => new TextDecoder().decode(new Uint8Array(b))).join('\n');
  }
}

function client(options: ProtocolClientOptions = {}) {
  const warnings: string[] = [];
  const c = new ZenohClient({
    latencyProbeMs: 0,
    ...options,
    logger: {
      log: () => {},
      warn: (...args: unknown[]) => warnings.push(args.map(String).join(' ')),
      error: () => {},
    },
  });
  return { c, warnings };
}

async function connected(c: ZenohClient): Promise<Router> {
  const done = c.connect(URL);
  const router = new Router(mock.last());
  router.open();
  await done;
  return router;
}

const hello = (text: string): Uint8Array => STRING_CODEC.encode({ data: text });

/** Let the promise callbacks run; the timers are fake. */
const settle = () => vi.advanceTimersByTimeAsync(0);

describe('subscribe: pending until the graph shows a publisher', () => {
  it('ignores a subscribe while not connected, with a warning', () => {
    const { c, warnings } = client();
    const off = c.subscribe('/chatter', () => {});
    expect(c.getSubscriptionState('/chatter')).toBe('none');
    expect(warnings.join('\n')).toContain('not connected');
    off();
  });

  it('is pending with no publisher, and declares nothing on the wire', async () => {
    const { c } = client();
    const router = await connected(c);
    router.snapshot(nodeToken(node()));
    c.subscribe('/chatter', () => {});
    expect(c.getSubscriptionState('/chatter')).toBe('pending');
    expect(router.sentText()).not.toContain(`${DOMAIN}/chatter/*/*`);
  });

  it('turns active when a publisher appears: subscriber and MS token declared', async () => {
    const { c } = client();
    const router = await connected(c);
    router.snapshot(nodeToken(node()));
    c.subscribe('/chatter', () => {});
    router.declare(7, endpoint('publisher', '/chatter'));
    expect(c.getSubscriptionState('/chatter')).toBe('active');
    const sent = router.sentText();
    expect(sent).toContain(`${DOMAIN}/chatter/*/*`);
    expect(sent).toMatch(
      /@ros2_lv\/3\/[0-9a-f]+\/0\/\d+\/MS\/%\/%\/ros_mobile_bridge_[0-9a-f]{8}\/%chatter\/std_msgs::msg::dds_::String_\//,
    );
  });

  it('stays pending when the publishers disagree on the type, with one warning naming both', async () => {
    const { c, warnings } = client();
    const router = await connected(c);
    router.snapshot(
      nodeToken(node()),
      endpoint('publisher', '/chatter'),
      endpoint('publisher', '/chatter', INT32_DDS, INT32_HASH, 'dd'),
    );
    c.subscribe('/chatter', () => {});
    router.declare(9, endpoint('publisher', '/chatter', STRING_DDS, STRING_HASH, 'ee'));
    expect(c.getSubscriptionState('/chatter')).toBe('pending');
    const named = warnings.filter((w) => w.includes('std_msgs/msg/Int32'));
    expect(named).toHaveLength(1);
    expect(named[0]).toContain('std_msgs/msg/String');
    expect(router.sentText()).not.toContain(`${DOMAIN}/chatter/*/*`);
  });

  describe('a topic with two types, and an app that names one (ADR 0030 decision 14)', () => {
    const INT32_KEY = `${DOMAIN}/chatter/${INT32_DDS}/${INT32_HASH}`;
    const twoTypes = [
      nodeToken(node()),
      endpoint('publisher', '/chatter'),
      endpoint('publisher', '/chatter', INT32_DDS, INT32_HASH, 'dd'),
    ];

    it.each(['std_msgs/msg/String', 'std_msgs/String'])(
      'delivers the named type (%s) and nothing of the other',
      async (schemaName) => {
        const { c, warnings } = client({ schemaTexts: SCHEMA_TEXTS });
        const router = await connected(c);
        router.snapshot(...twoTypes);
        const got: RosMessage[] = [];
        c.subscribe('/chatter', (m) => got.push(m), { schemaName, disableAdaptive: true });
        expect(c.getSubscriptionState('/chatter')).toBe('active');
        router.put(INT32_KEY, new Uint8Array([0, 1, 0, 0, 7, 0, 0, 0]));
        router.put(DATA_KEY, hello('mine'));
        expect(got.map((m) => [m.schemaName, m.data])).toEqual([
          ['std_msgs/msg/String', { data: 'mine' }],
        ]);
        expect(warnings).toEqual([]);
      },
    );

    it('turns a waiting subscription active when a later subscribe names a type', async () => {
      const { c } = client({ schemaTexts: SCHEMA_TEXTS });
      const router = await connected(c);
      router.snapshot(...twoTypes);
      c.subscribe('/chatter', () => {});
      expect(c.getSubscriptionState('/chatter')).toBe('pending');
      c.subscribe('/chatter', () => {}, { schemaName: 'std_msgs/msg/String' });
      expect(c.getSubscriptionState('/chatter')).toBe('active');
    });

    it('stays on the named type when a publisher of another type appears', async () => {
      const { c } = client({ schemaTexts: SCHEMA_TEXTS });
      const router = await connected(c);
      router.snapshot(nodeToken(node()), endpoint('publisher', '/chatter'));
      c.subscribe('/chatter', () => {}, { schemaName: 'std_msgs/msg/String' });
      router.declare(9, endpoint('publisher', '/chatter', INT32_DDS, INT32_HASH, 'dd'));
      expect(c.getSubscriptionState('/chatter')).toBe('active');
    });

    it('asks only the named type for its history', async () => {
      const { c } = client({ schemaTexts: SCHEMA_TEXTS });
      const router = await connected(c);
      router.snapshot(
        nodeToken(node()),
        latched('aa', 1),
        endpoint('publisher', '/chatter', INT32_DDS, INT32_HASH, 'dd', {
          durability: 'transient-local',
          depth: 1,
        }),
      );
      c.subscribe('/chatter', () => {}, { schemaName: 'std_msgs/msg/String' });
      const sent = router.sentText();
      expect(sent).toContain(`${DATA_KEY}/@adv/**`);
      expect(sent).not.toContain(`${INT32_KEY}/@adv`);
    });

    it('keeps the first type named when a second subscribe names the other, with a warning', async () => {
      const { c, warnings } = client({ schemaTexts: SCHEMA_TEXTS });
      const router = await connected(c);
      router.snapshot(...twoTypes);
      const got: RosMessage[] = [];
      c.subscribe('/chatter', (m) => got.push(m), {
        schemaName: 'std_msgs/msg/String',
        disableAdaptive: true,
      });
      c.subscribe('/chatter', () => {}, { schemaName: 'std_msgs/msg/Int32' });
      router.put(DATA_KEY, hello('still mine'));
      expect(got.map((m) => m.data)).toEqual([{ data: 'still mine' }]);
      expect(warnings.filter((w) => w.includes('std_msgs/msg/Int32'))).toHaveLength(1);
    });

    it('keeps the first type named when both subscribes come before the graph, with a warning', async () => {
      const { c, warnings } = client({ schemaTexts: SCHEMA_TEXTS });
      const router = await connected(c);
      const got: RosMessage[] = [];
      c.subscribe('/chatter', (m) => got.push(m), {
        schemaName: 'std_msgs/msg/String',
        disableAdaptive: true,
      });
      c.subscribe('/chatter', () => {}, { schemaName: 'std_msgs/msg/Int32' });
      router.snapshot(...twoTypes);
      router.put(INT32_KEY, new Uint8Array([0, 1, 0, 0, 7, 0, 0, 0]));
      router.put(DATA_KEY, hello('mine'));
      expect(got.map((m) => m.schemaName)).toEqual(['std_msgs/msg/String']);
      expect(warnings.filter((w) => w.includes('std_msgs/msg/Int32'))).toHaveLength(1);
    });

    it('keeps a type in use when a later subscribe names another, with a warning', async () => {
      const { c, warnings } = client({ schemaTexts: SCHEMA_TEXTS });
      const router = await connected(c);
      router.snapshot(nodeToken(node()), endpoint('publisher', '/chatter'));
      const got: RosMessage[] = [];
      c.subscribe('/chatter', (m) => got.push(m), { disableAdaptive: true });
      c.subscribe('/chatter', () => {}, { schemaName: 'std_msgs/msg/Int32' });
      router.declare(9, endpoint('publisher', '/chatter', INT32_DDS, INT32_HASH, 'dd'));
      router.put(INT32_KEY, new Uint8Array([0, 1, 0, 0, 7, 0, 0, 0]));
      router.put(DATA_KEY, hello('mine'));
      expect(got.map((m) => m.schemaName)).toEqual(['std_msgs/msg/String']);
      expect(warnings.filter((w) => w.includes('std_msgs/msg/Int32'))).toHaveLength(1);
      // Its publisher gone, the named type is the one left.
      router.undeclare(101);
      router.put(INT32_KEY, new Uint8Array([0, 1, 0, 0, 7, 0, 0, 0]));
      expect(got.map((m) => m.schemaName)).toEqual(['std_msgs/msg/String', 'std_msgs/msg/Int32']);
    });

    it('moves to the type its opening subscribe named once that has a publisher', async () => {
      const { c } = client({ schemaTexts: SCHEMA_TEXTS });
      const router = await connected(c);
      router.snapshot(nodeToken(node()), endpoint('publisher', '/chatter'));
      const got: RosMessage[] = [];
      c.subscribe('/chatter', (m) => got.push(m), {
        schemaName: 'std_msgs/msg/Int32',
        disableAdaptive: true,
      });
      router.put(DATA_KEY, hello('first'));
      router.declare(9, endpoint('publisher', '/chatter', INT32_DDS, INT32_HASH, 'dd'));
      router.put(DATA_KEY, hello('no longer'));
      router.put(INT32_KEY, new Uint8Array([0, 1, 0, 0, 7, 0, 0, 0]));
      expect(got.map((m) => m.schemaName)).toEqual(['std_msgs/msg/String', 'std_msgs/msg/Int32']);
    });

    it('keeps a type in use that a later subscribe named, against the one its opening subscribe named', async () => {
      const { c, warnings } = client({ schemaTexts: SCHEMA_TEXTS });
      const router = await connected(c);
      router.snapshot(nodeToken(node()), endpoint('publisher', '/chatter'));
      c.subscribe('/chatter', () => {}, { schemaName: 'std_msgs/msg/Int32' });
      const got: RosMessage[] = [];
      c.subscribe('/chatter', (m) => got.push(m), {
        schemaName: 'std_msgs/msg/String',
        disableAdaptive: true,
      });
      router.declare(9, endpoint('publisher', '/chatter', INT32_DDS, INT32_HASH, 'dd'));
      router.put(INT32_KEY, new Uint8Array([0, 1, 0, 0, 7, 0, 0, 0]));
      router.put(DATA_KEY, hello('mine'));
      expect(got.map((m) => m.schemaName)).toEqual(['std_msgs/msg/String']);
      expect(warnings.at(-1)).toContain('std_msgs/msg/String, not std_msgs/msg/Int32');
    });

    it('holds a type in use that a later subscribe names, while its publisher is away', async () => {
      const { c } = client({ schemaTexts: SCHEMA_TEXTS });
      const router = await connected(c);
      router.snapshot(nodeToken(node()), endpoint('publisher', '/chatter'));
      c.subscribe('/chatter', () => {});
      c.subscribe('/chatter', () => {}, { schemaName: 'std_msgs/msg/String' });
      router.declare(9, endpoint('publisher', '/chatter', INT32_DDS, INT32_HASH, 'dd'));
      router.undeclare(101);
      expect(c.getSubscriptionState('/chatter')).toBe('pending');
    });

    it('warns once while the publishers of the named type disagree on its hash', async () => {
      const { c, warnings } = client({ schemaTexts: SCHEMA_TEXTS });
      const router = await connected(c);
      const otherHash = `RIHS01_${'a'.repeat(64)}`;
      router.snapshot(...twoTypes, endpoint('publisher', '/chatter', STRING_DDS, otherHash, 'ee'));
      c.subscribe('/chatter', () => {}, { schemaName: 'std_msgs/msg/String' });
      router.declare(9, endpoint('publisher', '/chatter', STRING_DDS, STRING_HASH, 'ff'));
      expect(c.getSubscriptionState('/chatter')).toBe('pending');
      expect(warnings.filter((w) => w.includes('different types'))).toHaveLength(1);
    });

    it('still waits when no publisher has the named type', async () => {
      const { c, warnings } = client();
      const router = await connected(c);
      router.snapshot(...twoTypes);
      c.subscribe('/chatter', () => {}, { schemaName: 'std_msgs/msg/Bool' });
      expect(c.getSubscriptionState('/chatter')).toBe('pending');
      expect(warnings.filter((w) => w.includes('different types'))).toHaveLength(1);
    });

    it('waits, and delivers nothing of the other type, while the named publisher is away', async () => {
      const { c } = client({ schemaTexts: SCHEMA_TEXTS });
      const router = await connected(c);
      router.snapshot(...twoTypes);
      const got: RosMessage[] = [];
      c.subscribe('/chatter', (m) => got.push(m), {
        schemaName: 'std_msgs/msg/String',
        disableAdaptive: true,
      });
      router.undeclare(101);
      expect(c.getSubscriptionState('/chatter')).toBe('pending');
      router.put(INT32_KEY, new Uint8Array([0, 1, 0, 0, 7, 0, 0, 0]));
      expect(got).toEqual([]);
      router.declare(9, endpoint('publisher', '/chatter'));
      expect(c.getSubscriptionState('/chatter')).toBe('active');
      router.put(DATA_KEY, hello('back'));
      expect(got.map((m) => m.data)).toEqual([{ data: 'back' }]);
    });

    it('takes a later name over a first one no publisher has', async () => {
      const { c, warnings } = client({ schemaTexts: SCHEMA_TEXTS });
      const router = await connected(c);
      router.snapshot(...twoTypes);
      c.subscribe('/chatter', () => {}, { schemaName: 'std_msgs/msg/Bool' });
      c.subscribe('/chatter', () => {}, { schemaName: 'std_msgs/msg/String' });
      expect(c.getSubscriptionState('/chatter')).toBe('active');
      expect(warnings.at(-1)).toContain('std_msgs/msg/String, not std_msgs/msg/Bool');
    });

    it('takes the type the publishers agree on over a wrong name', async () => {
      const { c, warnings } = client({ schemaTexts: SCHEMA_TEXTS });
      const router = await connected(c);
      router.snapshot(nodeToken(node()), endpoint('publisher', '/chatter'));
      const got: RosMessage[] = [];
      c.subscribe('/chatter', (m) => got.push(m), {
        schemaName: 'std_msgs/msg/Int32',
        disableAdaptive: true,
      });
      router.put(DATA_KEY, hello('theirs'));
      router.declare(9, endpoint('publisher', '/chatter', STRING_DDS, STRING_HASH, 'ee'));
      expect(got.map((m) => m.schemaName)).toEqual(['std_msgs/msg/String']);
      // Once, naming both.
      const told = warnings.filter((w) => w.includes('std_msgs/msg/Int32'));
      expect(told).toHaveLength(1);
      expect(told[0]).toContain('std_msgs/msg/String');
    });

    it('forgets the type its opening subscribe named once that callback is removed', async () => {
      const { c } = client({ schemaTexts: SCHEMA_TEXTS });
      const router = await connected(c);
      router.snapshot(nodeToken(node()), endpoint('publisher', '/chatter'));
      const removeOpener = c.subscribe('/chatter', () => {}, { schemaName: 'std_msgs/msg/Int32' });
      const got: RosMessage[] = [];
      c.subscribe('/chatter', (m) => got.push(m), { disableAdaptive: true });
      removeOpener();
      router.declare(9, endpoint('publisher', '/chatter', INT32_DDS, INT32_HASH, 'dd'));
      router.put(INT32_KEY, new Uint8Array([0, 1, 0, 0, 7, 0, 0, 0]));
      router.put(DATA_KEY, hello('mine'));
      expect(got.map((m) => m.schemaName)).toEqual(['std_msgs/msg/String']);
    });

    it('stops waiting for a named type when the callback that named it is removed', async () => {
      const { c } = client({ schemaTexts: SCHEMA_TEXTS });
      const router = await connected(c);
      router.snapshot(...twoTypes);
      const removeNamer = c.subscribe('/chatter', () => {}, { schemaName: 'std_msgs/msg/String' });
      const got: RosMessage[] = [];
      c.subscribe('/chatter', (m) => got.push(m), { disableAdaptive: true });
      router.undeclare(101);
      router.put(INT32_KEY, new Uint8Array([0, 1, 0, 0, 7, 0, 0, 0]));
      expect(got).toEqual([]);
      // No graph change follows: the removal alone settles the topic again.
      removeNamer();
      router.put(INT32_KEY, new Uint8Array([0, 1, 0, 0, 8, 0, 0, 0]));
      expect(got.map((m) => m.schemaName)).toEqual(['std_msgs/msg/Int32']);
    });

    it('keeps a type in use when the callback that named it is removed', async () => {
      const { c } = client({ schemaTexts: SCHEMA_TEXTS });
      const router = await connected(c);
      router.snapshot(...twoTypes);
      const removeNamer = c.subscribe('/chatter', () => {}, { schemaName: 'std_msgs/msg/String' });
      const got: RosMessage[] = [];
      c.subscribe('/chatter', (m) => got.push(m), { disableAdaptive: true });
      removeNamer();
      router.put(INT32_KEY, new Uint8Array([0, 1, 0, 0, 7, 0, 0, 0]));
      router.put(DATA_KEY, hello('mine'));
      expect(got.map((m) => m.schemaName)).toEqual(['std_msgs/msg/String']);
    });

    it('takes the options of the latest subscribe when one callback subscribes twice', async () => {
      const { c } = client({ schemaTexts: SCHEMA_TEXTS });
      const router = await connected(c);
      router.snapshot(nodeToken(node()), endpoint('publisher', '/chatter'));
      const got: RosMessage[] = [];
      const onMessage = (m: RosMessage): void => void got.push(m);
      c.subscribe('/chatter', onMessage, { schemaName: 'std_msgs/msg/Int32' });
      c.subscribe('/chatter', onMessage, { disableAdaptive: true });
      router.declare(9, endpoint('publisher', '/chatter', INT32_DDS, INT32_HASH, 'dd'));
      router.put(DATA_KEY, hello('mine'));
      expect(got.map((m) => m.schemaName)).toEqual(['std_msgs/msg/String']);
    });

    it('waits when a second publisher of the type in use has another type hash, named or not', async () => {
      const { c } = client({ schemaTexts: SCHEMA_TEXTS });
      const router = await connected(c);
      router.snapshot(nodeToken(node()), endpoint('publisher', '/chatter'));
      c.subscribe('/chatter', () => {});
      expect(c.getSubscriptionState('/chatter')).toBe('active');
      const otherHash = `RIHS01_${'a'.repeat(64)}`;
      router.declare(9, endpoint('publisher', '/chatter', STRING_DDS, otherHash, 'ee'));
      expect(c.getSubscriptionState('/chatter')).toBe('pending');
      c.subscribe('/chatter', () => {}, { schemaName: 'std_msgs/msg/String' });
      expect(c.getSubscriptionState('/chatter')).toBe('pending');
    });
  });

  it('redeclares its MS token when the publisher comes back with another type hash', async () => {
    const { c } = client();
    const router = await connected(c);
    router.snapshot(nodeToken(node()), endpoint('publisher', '/chatter'));
    c.subscribe('/chatter', () => {});
    const otherHash = `RIHS01_${'a'.repeat(64)}`;
    router.undeclare(101);
    router.declare(9, endpoint('publisher', '/chatter', STRING_DDS, otherHash));
    // No text matches that hash: the publisher's node is asked first, and
    // has no description service here.
    await settle();
    expect(c.getSubscriptionState('/chatter')).toBe('active');
    expect(router.sentText()).toContain(`${STRING_DDS}/${otherHash}/`);
  });

  it('keeps the settled type when a disagreement comes back, and warns again', async () => {
    const { c, warnings } = client();
    const router = await connected(c);
    router.snapshot(
      nodeToken(node()),
      endpoint('publisher', '/chatter'),
      endpoint('publisher', '/chatter', INT32_DDS, INT32_HASH, 'dd'),
    );
    c.subscribe('/chatter', () => {});
    router.undeclare(102);
    expect(c.getSubscriptionState('/chatter')).toBe('active');
    router.declare(9, endpoint('publisher', '/chatter', INT32_DDS, INT32_HASH, 'dd'));
    expect(c.getSubscriptionState('/chatter')).toBe('active');
    expect(warnings.filter((w) => w.includes('std_msgs/msg/Int32'))).toHaveLength(2);
  });
});

describe('transient local (ADR 0033 decision 3)', () => {
  const HISTORY_KEY = `${DATA_KEY}/@adv/**`;

  it('all publishers transient local: a transient local token and one history query, its replies delivered', async () => {
    const { c } = client({ schemaTexts: SCHEMA_TEXTS });
    const router = await connected(c);
    router.snapshot(nodeToken(node()), latched('aa', 1), latched('bb', 3));
    const got: RosMessage[] = [];
    c.subscribe('/chatter', (m) => got.push(m), { disableAdaptive: true });

    const sent = router.sentText();
    // The QoS chunk: durability transient local (1), depth the sum (4).
    expect(sent).toMatch(
      /\/MS\/.*\/%chatter\/std_msgs::msg::dds_::String_\/RIHS01_[0-9a-f]+\/:1:,4:/,
    );
    expect(sent.split(HISTORY_KEY)).toHaveLength(2);
    expect(sent).toContain('_max=4;_anyke');

    router.answer(1, DATA_KEY, hello('old one'), hello('old two'));
    expect(got.map((m) => m.data)).toEqual([{ data: 'old one' }, { data: 'old two' }]);
  });

  it('one volatile publisher among them: a volatile token and no history query', async () => {
    const { c } = client({ schemaTexts: SCHEMA_TEXTS });
    const router = await connected(c);
    router.snapshot(
      nodeToken(node()),
      latched('aa', 1),
      endpoint('publisher', '/chatter', STRING_DDS, STRING_HASH, 'bb'),
    );
    c.subscribe('/chatter', () => {});
    expect(c.getSubscriptionState('/chatter')).toBe('active');
    const sent = router.sentText();
    expect(sent).not.toContain('@adv');
    expect(sent).toMatch(/\/%chatter\/std_msgs::msg::dds_::String_\/RIHS01_[0-9a-f]+\/::,:/);
  });

  it('a transient local publisher that appears later gets its own query, on its session', async () => {
    const { c } = client({ schemaTexts: SCHEMA_TEXTS });
    const router = await connected(c);
    router.snapshot(nodeToken(node()), latched('aa', 1));
    const got: RosMessage[] = [];
    c.subscribe('/chatter', (m) => got.push(m), { disableAdaptive: true });
    router.declare(9, latched('bb', 2));

    const sent = router.sentText();
    expect(sent.split(HISTORY_KEY)).toHaveLength(2);
    expect(sent).toContain(`${DATA_KEY}/@adv/pub/bb/**`);
    expect(sent).toContain('_max=2;_anyke');

    router.answer(2, DATA_KEY, hello('from bb'));
    expect(got.map((m) => m.data)).toEqual([{ data: 'from bb' }]);
  });

  it('a history reply does not feed the link backlog: a latched sample may be hours old', async () => {
    const { c } = client({ schemaTexts: SCHEMA_TEXTS });
    const router = await connected(c);
    router.snapshot(nodeToken(node()), latched('aa', 1));
    const got: RosMessage[] = [];
    c.subscribe('/chatter', (m) => got.push(m), { disableAdaptive: true });
    const hourAgo = Math.floor(Date.now() / 1000) - 3600;
    router.answerStamped(1, DATA_KEY, hello('old'), BigInt(hourAgo) << 32n);
    // Delivered with its own stamp, but kept out of the link reading.
    expect(got[0]?.receiveTime).toEqual({ sec: hourAgo, nsec: 0 });
    expect(c.getLinkBacklogMs()).toBeNull();
  });

  // A cache keeps the sample as published, stamp included, so a reply that
  // repeats a live sample carries the live sample's stamp.
  it('a history reply that repeats a live sample is delivered once', async () => {
    const { c } = client({ schemaTexts: SCHEMA_TEXTS });
    const router = await connected(c);
    router.snapshot(nodeToken(node()), latched('aa', 2));
    const got: RosMessage[] = [];
    c.subscribe('/chatter', (m) => got.push(m), { disableAdaptive: true });
    const stamp = BigInt(Math.floor(Date.now() / 1000)) << 32n;
    router.put(DATA_KEY, hello('map'), stamp);
    router.answerStamped(1, DATA_KEY, hello('map'), stamp);
    // Control: another stamp from the same clock is a message of its own.
    router.put(DATA_KEY, hello('next'), stamp + (1n << 32n));
    expect(got.map((m) => m.data)).toEqual([{ data: 'map' }, { data: 'next' }]);
  });

  it('a sample delivered while the topic was mixed is not delivered again when it turns latched', async () => {
    const { c } = client({ schemaTexts: SCHEMA_TEXTS });
    const router = await connected(c);
    router.snapshot(
      nodeToken(node()),
      latched('aa', 1),
      endpoint('publisher', '/chatter', STRING_DDS, STRING_HASH, 'bb'),
    );
    const got: RosMessage[] = [];
    c.subscribe('/chatter', (m) => got.push(m), { disableAdaptive: true });
    const stamp = BigInt(Math.floor(Date.now() / 1000)) << 32n;
    router.put(DATA_KEY, hello('map'), stamp);
    router.undeclare(102);
    expect(router.sentText()).toContain(`${DATA_KEY}/@adv/**`);
    router.answerStamped(1, DATA_KEY, hello('map'), stamp);
    expect(got.map((m) => m.data)).toEqual([{ data: 'map' }]);
  });

  it('a fast publisher on another clock does not push a latched sample out of memory', async () => {
    const { c } = client({ schemaTexts: SCHEMA_TEXTS });
    const router = await connected(c);
    router.snapshot(
      nodeToken(node()),
      latched('aa', 1),
      endpoint('publisher', '/chatter', STRING_DDS, STRING_HASH, 'bb'),
    );
    const got: RosMessage[] = [];
    c.subscribe('/chatter', (m) => got.push(m), { maxFrequency: 0, disableAdaptive: true });
    const stamp = BigInt(Math.floor(Date.now() / 1000)) << 32n;
    router.put(DATA_KEY, hello('map'), stamp);
    for (let i = 1; i <= 1100; i++) router.put(DATA_KEY, hello('fast'), stamp + BigInt(i), 0xcd);
    router.undeclare(102);
    router.answerStamped(1, DATA_KEY, hello('map'), stamp);
    expect(got.filter((m) => (m.data as { data: string }).data === 'map')).toHaveLength(1);
  });

  it('replies to the query of an ended subscription reach no later one', async () => {
    const { c } = client({ schemaTexts: SCHEMA_TEXTS });
    const router = await connected(c);
    router.snapshot(nodeToken(node()), latched('aa', 1));
    const off = c.subscribe('/chatter', () => {}, { disableAdaptive: true });
    off();
    const got: RosMessage[] = [];
    c.subscribe('/chatter', (m) => got.push(m), { disableAdaptive: true });
    router.answer(1, DATA_KEY, hello('for the first'));
    router.answer(2, DATA_KEY, hello('for the second'));
    expect(got.map((m) => m.data)).toEqual([{ data: 'for the second' }]);
  });

  it('waits, with one warning, when publishers of one type disagree on its type hash', async () => {
    // Two definitions of one type name: one codec would misread the other's
    // samples, and following either would drop the other's in silence.
    const otherHash = `RIHS01_${'a'.repeat(64)}`;
    const { c, warnings } = client({ schemaTexts: SCHEMA_TEXTS });
    const router = await connected(c);
    router.snapshot(
      nodeToken(node()),
      latched('aa', 1),
      endpoint('publisher', '/chatter', STRING_DDS, otherHash, 'bb', {
        durability: 'transient-local',
        depth: 1,
      }),
    );
    c.subscribe('/chatter', () => {});
    expect(c.getSubscriptionState('/chatter')).toBe('pending');
    const named = warnings.filter((w) => w.includes('/chatter'));
    expect(named).toHaveLength(1);
    expect(named[0]).toContain(STRING_HASH.slice(7, 15));
    expect(named[0]).toContain('a'.repeat(8));
    expect(router.sentText()).not.toContain('@adv');
  });

  it('a history query that fails says so once', async () => {
    const { c, warnings } = client({ schemaTexts: SCHEMA_TEXTS });
    const router = await connected(c);
    router.snapshot(nodeToken(node()), latched('aa', 1));
    c.subscribe('/chatter', () => {});
    router.refuse(1, DATA_KEY);
    expect(warnings.filter((w) => w.includes('/chatter') && w.includes('history'))).toHaveLength(1);
  });

  it('a breaker that re-opens the topic asks for its history again', async () => {
    const { c } = client({ schemaTexts: SCHEMA_TEXTS });
    const router = await connected(c);
    router.snapshot(nodeToken(node()), latched('aa', 1));
    c.subscribe('/chatter', () => {}, { disableAdaptive: true });
    const heavy = new Uint8Array(600_000);
    lag.ms = 300;
    await vi.advanceTimersByTimeAsync(600);
    for (let i = 0; i < 7; i++) {
      router.put(DATA_KEY, heavy);
      await vi.advanceTimersByTimeAsync(500);
    }
    lag.ms = 0;
    expect(c.getBreakerState('/chatter')).toBe('tripped_auto');
    await vi.advanceTimersByTimeAsync(31_000);
    expect(c.getBreakerState('/chatter')).toBe('half_open');
    expect(router.sentText().split(HISTORY_KEY)).toHaveLength(3);
  });

  it('a topic that comes back from another type asks for its history again', async () => {
    const { c } = client({ schemaTexts: SCHEMA_TEXTS });
    const router = await connected(c);
    router.snapshot(nodeToken(node()), latched('aa', 1));
    const removeOpener = c.subscribe('/chatter', () => {}, { schemaName: 'std_msgs/msg/Int32' });
    c.subscribe('/chatter', () => {});
    expect(router.sentText().split(HISTORY_KEY)).toHaveLength(2);
    // On Int32 now: a new latched String message would not be heard.
    router.declare(9, endpoint('publisher', '/chatter', INT32_DDS, INT32_HASH, 'dd'));
    expect(router.sentText()).toContain(INT32_DDS);
    removeOpener();
    router.undeclare(9);
    expect(c.getSubscriptionState('/chatter')).toBe('active');
    expect(router.sentText().split(HISTORY_KEY)).toHaveLength(3);
  });

  it('a topic that waited on a type hash disagreement asks for its history again', async () => {
    const { c } = client({ schemaTexts: SCHEMA_TEXTS });
    const router = await connected(c);
    router.snapshot(nodeToken(node()), latched('aa', 1));
    c.subscribe('/chatter', () => {});
    const otherHash = `RIHS01_${'a'.repeat(64)}`;
    router.declare(9, endpoint('publisher', '/chatter', STRING_DDS, otherHash, 'ee'));
    expect(c.getSubscriptionState('/chatter')).toBe('pending');
    router.undeclare(9);
    expect(c.getSubscriptionState('/chatter')).toBe('active');
    expect(router.sentText().split(HISTORY_KEY)).toHaveLength(3);
  });

  it('a trip undeclares the subscribers but keeps the MS token; half open declares them again', async () => {
    const { c } = client({ schemaTexts: SCHEMA_TEXTS });
    const router = await connected(c);
    router.snapshot(nodeToken(node()), endpoint('publisher', '/chatter'));
    const got: RosMessage[] = [];
    c.subscribe('/chatter', (m) => got.push(m), { disableAdaptive: true });
    const subscriberKey = `${DOMAIN}/chatter/*/*`;
    const declaredOnce = router.sentText().split(subscriberKey).length;
    const heavy = new Uint8Array(600_000);
    lag.ms = 300;
    await vi.advanceTimersByTimeAsync(600);
    // Frames other than the one-byte KEEP_ALIVE the lease timer sends.
    const declarations = () => router.ws.sentBinary.filter((b) => b.byteLength > 1).length;
    const sentBeforeTrip = declarations();
    for (let i = 0; i < 7 && c.getBreakerState('/chatter') === 'closed'; i++) {
      router.put(DATA_KEY, heavy);
      await vi.advanceTimersByTimeAsync(500);
    }
    lag.ms = 0;
    expect(c.getBreakerState('/chatter')).toBe('tripped_auto');
    // One undeclare per subscriber (base key, buffer cpu channel); the MS
    // token stays, so the robot's graph still lists the app as a subscriber.
    expect(declarations()).toBe(sentBeforeTrip + 2);
    await vi.advanceTimersByTimeAsync(31_000);
    expect(c.getBreakerState('/chatter')).toBe('half_open');
    expect(router.sentText().split(subscriberKey).length).toBeGreaterThan(declaredOnce);
    const before = got.length;
    router.put(DATA_KEY, hello('back'));
    expect(got.length).toBe(before + 1);
  });
});

describe('schema texts', () => {
  it('refuses a text that does not parse when the client is built, as the other clients do', () => {
    expect(
      () => new ZenohClient({ schemaTexts: { 'my_robot/msg/Dock': 'float65 speed' } }),
    ).toThrow(/"my_robot\/msg\/Dock", line 1/);
  });
});

/**
 * rmw_zenoh on Lyrical and Rolling: a publisher of a type with buffer fields
 * (its token ends with a backends chunk) sends a subscriber whose token has
 * no backends chunk its data on that subscriber's own `<key>/_buf/<gid>`,
 * and a `backends:cpu:` subscriber on the shared `<key>/_buf_cpu`, the same
 * CDR as the base key.
 */
describe('subscribe: buffer-aware publishers', () => {
  const bufferAware = (zid?: string): string =>
    `${endpoint('publisher', '/chatter', STRING_DDS, STRING_HASH, zid)}/backends:cpu:`;

  it('declares a CPU-buffer MS token and takes the _buf_cpu channel', async () => {
    const { c } = client({ schemaTexts: SCHEMA_TEXTS });
    const router = await connected(c);
    router.snapshot(nodeToken(node()), bufferAware());
    const got: RosMessage[] = [];
    c.subscribe('/chatter', (m) => got.push(m), { disableAdaptive: true });
    const sent = router.sentText();
    expect(sent).toMatch(/\/MS\/[^\n]*\/backends:cpu:/);
    expect(sent).toContain(`${DOMAIN}/chatter/*/*/_buf_cpu`);
    router.put(`${DATA_KEY}/_buf_cpu`, hello('buffered'));
    router.put(DATA_KEY, hello('base'));
    expect(got.map((m) => m.data)).toEqual([{ data: 'buffered' }, { data: 'base' }]);
  });

  it('declares no backends chunk when no publisher has one', async () => {
    const { c } = client({ schemaTexts: SCHEMA_TEXTS });
    const router = await connected(c);
    router.snapshot(nodeToken(node()), endpoint('publisher', '/chatter'));
    c.subscribe('/chatter', () => {});
    expect(router.sentText()).toMatch(/\/MS\/%\/%\/ros_mobile_bridge_/);
    expect(router.sentText()).not.toContain('backends:');
  });

  it('adds the backends chunk when a buffer-aware publisher joins later', async () => {
    const { c } = client({ schemaTexts: SCHEMA_TEXTS });
    const router = await connected(c);
    router.snapshot(nodeToken(node()), endpoint('publisher', '/chatter'));
    c.subscribe('/chatter', () => {});
    router.declare(9, bufferAware('ee'));
    expect(router.sentText()).toMatch(/\/MS\/[^\n]*\/backends:cpu:/);
  });

  it('drops a sample on another subscriber’s _buf/<gid> channel: its payload is a descriptor', async () => {
    const { c } = client({ schemaTexts: SCHEMA_TEXTS });
    const router = await connected(c);
    router.snapshot(nodeToken(node()), bufferAware());
    const got: RosMessage[] = [];
    c.subscribe('/chatter', (m) => got.push(m));
    router.put(`${DATA_KEY}/_buf/0123456789abcdef0123456789abcdef`, hello('x'));
    expect(got).toEqual([]);
  });
});

describe('subscribe: delivery', () => {
  it('delivers a PUT decoded from a supplied schema text', async () => {
    const { c } = client({ schemaTexts: SCHEMA_TEXTS });
    const router = await connected(c);
    router.snapshot(nodeToken(node()), endpoint('publisher', '/chatter'));
    const got: RosMessage[] = [];
    c.subscribe('/chatter', (m) => got.push(m));
    router.put(DATA_KEY, hello('hi'));
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({
      topic: '/chatter',
      schemaName: 'std_msgs/msg/String',
      encoding: 'cdr',
      data: { data: 'hi' },
      byteSize: hello('hi').byteLength,
    });
  });

  it('delivers raw bytes with one warning when no definition is known', async () => {
    const { c, warnings } = client();
    const router = await connected(c);
    const dds = 'my_robot::msg::dds_::Dock_';
    router.snapshot(nodeToken(node()), endpoint('publisher', '/dock', dds, STRING_HASH));
    const got: RosMessage[] = [];
    // The adaptive cap starts at 5 Hz; two frames in a row need it off.
    c.subscribe('/dock', (m) => got.push(m), { disableAdaptive: true });
    // The publisher's node is asked first; it has no description service.
    await settle();
    router.put(`${DOMAIN}/dock/${dds}/${STRING_HASH}`, hello('a'));
    router.put(`${DOMAIN}/dock/${dds}/${STRING_HASH}`, hello('b'));
    expect(got).toHaveLength(2);
    expect(got[0]!.data).toBeInstanceOf(Uint8Array);
    const named = warnings.filter((w) => w.includes('/dock'));
    expect(named).toHaveLength(1);
    expect(named[0]).toContain(
      `the robot's own description could not be used: /talker: Service "/talker/get_type_description" not available`,
    );
  });

  it('decodes a standard type with no schema text, from the bundled definitions', async () => {
    const { c, warnings } = client();
    const router = await connected(c);
    router.snapshot(nodeToken(node()), endpoint('publisher', '/chatter'));
    const got: RosMessage[] = [];
    c.subscribe('/chatter', (m) => got.push(m));
    router.put(DATA_KEY, hello('hi'));
    expect(got[0]?.data).toEqual({ data: 'hi' });
    expect(warnings.filter((w) => w.includes('/chatter'))).toHaveLength(0);
  });

  it('decodes a Humble publisher with the Humble text of a type that changed', async () => {
    const RANGE_DDS = 'sensor_msgs::msg::dds_::Range_';
    const HUMBLE_RANGE = parseRosMsgDef(
      [
        'std_msgs/Header header',
        'uint8 radiation_type',
        'float32 field_of_view',
        'float32 min_range',
        'float32 max_range',
        'float32 range',
        '================================================================================',
        'MSG: std_msgs/Header',
        'builtin_interfaces/Time stamp',
        'string frame_id',
      ].join('\n'),
      { ros2: true },
    );
    const range = {
      header: { stamp: { sec: 1, nanosec: 2 }, frame_id: 'sonar' },
      radiation_type: 0,
      field_of_view: 0.5,
      min_range: 0.25,
      max_range: 4,
      range: 1.5,
    };
    const { c } = client();
    const router = await connected(c);
    router.snapshot(
      nodeToken(node()),
      endpoint('publisher', '/sonar', RANGE_DDS, 'TypeHashNotSupported'),
    );
    const got: RosMessage[] = [];
    c.subscribe('/sonar', (m) => got.push(m));
    router.put(
      `${DOMAIN}/sonar/${RANGE_DDS}/TypeHashNotSupported`,
      cdrPayloadCodec(HUMBLE_RANGE).encode(range),
    );
    // Read with the Jazzy text, the payload ends before `variance` and the
    // decode fails; the Humble text reads it whole.
    expect(got[0]?.data).toEqual(range);
  });

  it('waits, with one warning, when Humble and later publishers share a topic', async () => {
    // Their layouts of one type can differ, and a sample's codec would be a guess.
    const RANGE_DDS = 'sensor_msgs::msg::dds_::Range_';
    const { c, warnings } = client();
    const router = await connected(c);
    router.snapshot(
      nodeToken(node()),
      endpoint('publisher', '/sonar', RANGE_DDS, `RIHS01_${'b'.repeat(64)}`),
      endpoint('publisher', '/sonar', RANGE_DDS, 'TypeHashNotSupported', 'dd'),
    );
    c.subscribe('/sonar', () => {});
    expect(c.getSubscriptionState('/sonar')).toBe('pending');
    const named = warnings.filter((w) => w.includes('/sonar'));
    expect(named).toHaveLength(1);
    expect(named[0]).toContain('Humble');
  });

  it('drops a sample whose key has the other naming form from its settled publishers', async () => {
    // A later publisher's PUT can come before its token; its layout may differ.
    const RANGE_DDS = 'sensor_msgs::msg::dds_::Range_';
    const { c } = client();
    const router = await connected(c);
    router.snapshot(
      nodeToken(node()),
      endpoint('publisher', '/sonar', RANGE_DDS, 'TypeHashNotSupported'),
    );
    const got: RosMessage[] = [];
    c.subscribe('/sonar', (m) => got.push(m));
    router.put(`${DOMAIN}/sonar/${RANGE_DDS}/RIHS01_${'b'.repeat(64)}`, new Uint8Array(48));
    expect(got).toHaveLength(0);
  });

  it('decodes a supplied type that embeds a standard one with the bundled definition', async () => {
    const DOCK_DDS = 'my_robot::msg::dds_::Dock_';
    const DOCK = parseRosMsgDef(
      [
        'std_msgs/Header header',
        'float64 x',
        '================================================================================',
        'MSG: std_msgs/Header',
        'builtin_interfaces/Time stamp',
        'string frame_id',
      ].join('\n'),
      { ros2: true },
    );
    const dock = { header: { stamp: { sec: 3, nanosec: 4 }, frame_id: 'base' }, x: 1.25 };
    const { c, warnings } = client({
      schemaTexts: { 'my_robot/msg/Dock': 'std_msgs/Header header\nfloat64 x' },
    });
    const dockHash = typeHash(
      'my_robot/msg/Dock',
      'std_msgs/Header header\nfloat64 x',
      new Map([
        [
          'std_msgs/Header',
          { body: 'builtin_interfaces/Time stamp\nstring frame_id', kind: 'msg' as const },
        ],
      ]),
    )!;
    const router = await connected(c);
    router.snapshot(nodeToken(node()), endpoint('publisher', '/dock', DOCK_DDS, dockHash));
    const got: RosMessage[] = [];
    c.subscribe('/dock', (m) => got.push(m));
    router.put(`${DOMAIN}/dock/${DOCK_DDS}/${dockHash}`, cdrPayloadCodec(DOCK).encode(dock));
    expect(got[0]?.data).toEqual(dock);
    expect(warnings.filter((w) => w.includes('std_msgs/Header'))).toHaveLength(0);
  });

  it("a supplied text whose type hash is not the key's warns once and gives way to the bundle", async () => {
    // Same layout, another field name: only the hash tells them apart.
    const { c, warnings } = client({ schemaTexts: { 'std_msgs/msg/String': 'string text' } });
    const router = await connected(c);
    router.snapshot(nodeToken(node()), endpoint('publisher', '/chatter'));
    const got: RosMessage[] = [];
    c.subscribe('/chatter', (m) => got.push(m), { disableAdaptive: true });
    router.put(DATA_KEY, hello('hi'));
    router.put(DATA_KEY, hello('again'));
    expect(got.map((m) => m.data)).toEqual([{ data: 'hi' }, { data: 'again' }]);
    const named = warnings.filter((w) => w.includes('type hash'));
    expect(named).toHaveLength(1);
    expect(named[0]).toContain('supplied');
    expect(named[0]).toContain(STRING_HASH);
  });

  it("a bundled definition whose type hash is not the key's warns and delivers raw bytes", async () => {
    // A robot whose std_msgs/String is not the Jazzy one.
    const otherHash = `RIHS01_${'a'.repeat(64)}`;
    const { c, warnings } = client();
    const router = await connected(c);
    router.snapshot(nodeToken(node()), endpoint('publisher', '/chatter', STRING_DDS, otherHash));
    const got: RosMessage[] = [];
    c.subscribe('/chatter', (m) => got.push(m));
    await settle(); // the node asked first has no description service
    router.put(`${DOMAIN}/chatter/${STRING_DDS}/${otherHash}`, hello('hi'));
    expect(got[0]?.data).toBeInstanceOf(Uint8Array);
    const named = warnings.filter((w) => w.includes('type hash'));
    expect(named).toHaveLength(1);
    expect(named[0]).toContain(otherHash);
  });

  it("drops a sample whose type hash is not its settled publisher's", async () => {
    // A later publisher's PUT can come before its token; its definition may differ.
    const { c } = client();
    const router = await connected(c);
    router.snapshot(nodeToken(node()), endpoint('publisher', '/chatter'));
    const got: RosMessage[] = [];
    c.subscribe('/chatter', (m) => got.push(m));
    router.put(`${DOMAIN}/chatter/${STRING_DDS}/RIHS01_${'a'.repeat(64)}`, hello('hi'));
    expect(got).toHaveLength(0);
    router.put(DATA_KEY, hello('hi'));
    expect(got).toHaveLength(1);
  });

  it('delivers nothing on another topic, nor a PUT of another type on this one', async () => {
    const { c } = client({ schemaTexts: SCHEMA_TEXTS });
    const router = await connected(c);
    router.snapshot(nodeToken(node()), endpoint('publisher', '/chatter'));
    const got: RosMessage[] = [];
    c.subscribe('/chatter', (m) => got.push(m));
    router.put(`${DOMAIN}/other/${STRING_DDS}/${STRING_HASH}`, hello('x'));
    router.put(
      `${DOMAIN}/chatter/${INT32_DDS}/${INT32_HASH}`,
      new Uint8Array([0, 1, 0, 0, 5, 0, 0, 0]),
    );
    expect(got).toHaveLength(0);
  });

  it('applies maxFrequency through the shared delivery', async () => {
    const { c } = client({ schemaTexts: SCHEMA_TEXTS });
    const router = await connected(c);
    router.snapshot(nodeToken(node()), endpoint('publisher', '/chatter'));
    const got: string[] = [];
    c.subscribe('/chatter', (m) => got.push((m.data as { data: string }).data), {
      maxFrequency: 1,
      disableAdaptive: true,
    });
    router.put(DATA_KEY, hello('1'));
    router.put(DATA_KEY, hello('2'));
    vi.advanceTimersByTime(1000);
    router.put(DATA_KEY, hello('3'));
    expect(got).toEqual(['1', '3']);
  });

  it('reports stats for an active topic and none for an unknown one', async () => {
    const { c } = client({ schemaTexts: SCHEMA_TEXTS });
    const router = await connected(c);
    router.snapshot(nodeToken(node()), endpoint('publisher', '/chatter'));
    c.subscribe('/chatter', () => {});
    router.put(DATA_KEY, hello('1'));
    expect(c.getSubscriptionStats('/chatter')?.bytesPerSec).toBeGreaterThan(0);
    expect(c.getSubscriptionStats('/nowhere')).toBeNull();
    expect(c.getBreakerState('/chatter')).toBe('closed');
  });

  it('reports stats for a pending subscription: it exists, so not null (types.ts)', async () => {
    const { c } = client();
    const router = await connected(c);
    router.snapshot(nodeToken(node()));
    c.subscribe('/chatter', () => {});
    expect(c.getSubscriptionState('/chatter')).toBe('pending');
    expect(c.getSubscriptionStats('/chatter')).toEqual(expect.objectContaining({ bytesPerSec: 0 }));
  });
});

describe('unsubscribe and the link', () => {
  it('the last unsubscribe ends the subscription: nothing more is delivered', async () => {
    const { c } = client({ schemaTexts: SCHEMA_TEXTS });
    const router = await connected(c);
    router.snapshot(nodeToken(node()), endpoint('publisher', '/chatter'));
    const got: RosMessage[] = [];
    const a = c.subscribe('/chatter', (m) => got.push(m));
    const b = c.subscribe('/chatter', (m) => got.push(m));
    a();
    router.put(DATA_KEY, hello('1'));
    expect(got).toHaveLength(1);
    const sentBefore = router.ws.sentBinary.length;
    b();
    b();
    expect(c.getSubscriptionState('/chatter')).toBe('none');
    // An undeclare of each subscriber (base key, buffer cpu channel) and of the MS token.
    expect(router.ws.sentBinary.length).toBe(sentBefore + 3);
    router.put(DATA_KEY, hello('2'));
    expect(got).toHaveLength(1);
  });

  it('a dropped link ends every subscription (the consumer resubscribes, ADR 0004)', async () => {
    const { c } = client({ schemaTexts: SCHEMA_TEXTS });
    const router = await connected(c);
    router.snapshot(nodeToken(node()), endpoint('publisher', '/chatter'));
    c.subscribe('/chatter', () => {});
    c.subscribe('/later', () => {});
    router.ws.simulateClose(1006);
    expect(c.getSubscriptionState('/chatter')).toBe('none');
    expect(c.getSubscriptionState('/later')).toBe('none');
  });
});
