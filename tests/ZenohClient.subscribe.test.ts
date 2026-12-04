// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * ZenohClient stage 3, first slice: subscribe on a topic, pending until a
 * publisher of one type shows in the graph (ADR 0004), then the subscriber
 * and its MS token are declared and each PUT is delivered through the shared
 * TopicDelivery, decoded from a supplied schema text or delivered raw.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse as parseRosMsgDef } from '@foxglove/rosmsg';
import { ZenohClient } from '../src/ZenohClient';
import { cdrPayloadCodec } from '../src/cdrPayload';
import {
  DEFAULT_QOS,
  endpointToken,
  nodeToken,
  type EndpointKind,
  type NodeInfo,
} from '../src/rmwZenoh/keyexpr';
import type { ProtocolClientOptions, RosMessage } from '../src/types';
import {
  installMockWebSocket,
  type MockWebSocket,
  type MockWebSocketHandle,
} from './_helpers/mock-websocket';
import { dFinal, dToken, frame, initAck, openAck, scopedPut, uToken } from './zenoh/routerFrames';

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
): string {
  return endpointToken({
    node: node(zid),
    entityId: '1',
    kind,
    name,
    ddsType,
    hashSegment,
    qos: DEFAULT_QOS,
  });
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

  it('redeclares its MS token when the publisher comes back with another type hash', async () => {
    const { c } = client();
    const router = await connected(c);
    router.snapshot(nodeToken(node()), endpoint('publisher', '/chatter'));
    c.subscribe('/chatter', () => {});
    const otherHash = `RIHS01_${'a'.repeat(64)}`;
    router.undeclare(101);
    router.declare(9, endpoint('publisher', '/chatter', STRING_DDS, otherHash));
    expect(c.getSubscriptionState('/chatter')).toBe('active');
    expect(router.sentText()).toContain(`${STRING_DDS}/${otherHash}/`);
  });

  it('warns again when a settled disagreement comes back', async () => {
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
    expect(c.getSubscriptionState('/chatter')).toBe('pending');
    expect(warnings.filter((w) => w.includes('std_msgs/msg/Int32'))).toHaveLength(2);
  });
});

describe('schema texts', () => {
  it('refuses a text that does not parse when the client is built, as the other clients do', () => {
    expect(
      () => new ZenohClient({ schemaTexts: { 'my_robot/msg/Dock': 'float65 speed' } }),
    ).toThrow(/"my_robot\/msg\/Dock", line 1/);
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
    router.snapshot(nodeToken(node()), endpoint('publisher', '/chatter'));
    const got: RosMessage[] = [];
    // The adaptive cap starts at 5 Hz; two frames in a row need it off.
    c.subscribe('/chatter', (m) => got.push(m), { disableAdaptive: true });
    router.put(DATA_KEY, hello('a'));
    router.put(DATA_KEY, hello('b'));
    expect(got).toHaveLength(2);
    expect(got[0]!.data).toBeInstanceOf(Uint8Array);
    expect(warnings.filter((w) => w.includes('/chatter'))).toHaveLength(1);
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
    // An undeclare of the subscriber and of the MS token.
    expect(router.ws.sentBinary.length).toBe(sentBefore + 2);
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
