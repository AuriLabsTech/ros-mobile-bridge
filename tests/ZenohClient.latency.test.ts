// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * ZenohClient's idle latency probe (ADR 0015 decision 5, `latencyProbeMs`):
 * a `current` interest on this session's own liveliness tokens, timed from
 * the INTEREST to the router's D_FINAL for it. The router answers it from
 * its own token table, so the round trip measures the link, not robot-side
 * work (ADR 0016).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ZenohClient } from '../src/ZenohClient';
import { DEFAULT_QOS, endpointToken, nodeToken } from '../src/rmwZenoh/keyExpr';
import type { ProtocolClientOptions } from '../src/types';
import {
  advanceToReconnect,
  installMockWebSocket,
  type MockWebSocket,
  type MockWebSocketHandle,
} from './_helpers/mock-websocket';
import { dFinal, dToken, frame, initAck, openAck } from './zenoh/routerFrames';

const URL = 'ws://robot.local:7448';
const GRAPH_INTEREST = 1;
const STRING_HASH = 'RIHS01_df668c740482bbd48fb39d76a70dfd4bd59db1288021743503259e948f6b1a18';
/** The probe key: any domain, this session's zid, every token under it. */
const PROBE_KEY = /@ros2_lv\/\*\/([0-9a-f]{32})\/\*\*/g;

let mock: MockWebSocketHandle;

beforeEach(() => {
  vi.useFakeTimers();
  mock = installMockWebSocket();
});
afterEach(() => {
  mock.restore();
  vi.useRealTimers();
});

class Router {
  private sn = 0;
  constructor(readonly ws: MockWebSocket) {}

  open(): void {
    this.ws.simulateOpen();
    this.raw(initAck());
    this.raw(openAck(60));
  }

  send(...messages: Uint8Array[]): void {
    this.raw(frame(true, this.sn++, ...messages));
  }

  private raw(bytes: Uint8Array): void {
    this.ws.simulateMessage(
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    );
  }

  /** How many probe interests the client has sent, and the zid they name. */
  probes(): { count: number; zids: string[] } {
    const text = this.ws.sentBinary
      .map((b) => new TextDecoder().decode(new Uint8Array(b)))
      .join('\n');
    const zids = [...text.matchAll(PROBE_KEY)].map((m) => m[1]!);
    return { count: zids.length, zids };
  }
}

function harness(options: ProtocolClientOptions = {}) {
  const samples: number[] = [];
  const logs: string[] = [];
  const client = new ZenohClient({
    onLatency: (ms) => samples.push(ms),
    logger: {
      log: (...a: unknown[]) => logs.push(a.map(String).join(' ')),
      warn: () => {},
      error: () => {},
    },
    ...options,
  });
  return { client, samples, logs };
}

async function connected(client: ZenohClient): Promise<Router> {
  const done = client.connect(URL);
  const router = new Router(mock.last());
  router.open();
  await done;
  return router;
}

describe('the Zenoh latency probe', () => {
  it('asks for its own tokens every 30 s by default and reports the time to D_FINAL', async () => {
    const { client, samples } = harness();
    const router = await connected(client);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(router.probes().count).toBe(0);

    await vi.advanceTimersByTimeAsync(1);
    expect(router.probes().count).toBe(1);
    await vi.advanceTimersByTimeAsync(12);
    router.send(dFinal(GRAPH_INTEREST + 1));
    expect(samples).toEqual([12]);
  });

  it('a device clock set back while a probe waits changes no sample', async () => {
    const { client, samples } = harness();
    const router = await connected(client);
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.advanceTimersByTimeAsync(12);
    vi.setSystemTime(Date.now() - 5_000);
    router.send(dFinal(GRAPH_INTEREST + 1));
    expect(samples).toEqual([12]);
  });

  it("names this session's zid in the probe key", async () => {
    const { client } = harness({ latencyProbeMs: 1_000 });
    const router = await connected(client);
    // A robot node on domain 3: the client declares its own node token there.
    const robot = nodeToken({
      domainId: 3,
      zid: 'aa',
      nodeId: '0',
      enclave: '/',
      namespace: '/',
      name: 'talker',
    });
    router.send(dToken(5, robot, GRAPH_INTEREST), dFinal(GRAPH_INTEREST));
    await vi.advanceTimersByTimeAsync(1_000);
    const sent = router.ws.sentBinary
      .map((b) => new TextDecoder().decode(new Uint8Array(b)))
      .join('\n');
    const own = /@ros2_lv\/3\/([0-9a-f]{32})\/0\/0\/NN/.exec(sent)![1];
    expect(router.probes().zids).toEqual([own]);
  });

  it('sends no probe with latencyProbeMs 0', async () => {
    const { client } = harness({ latencyProbeMs: 0 });
    const router = await connected(client);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(router.probes().count).toBe(0);
  });

  it('keeps tokens answering the probe out of the topic list', async () => {
    const { client } = harness({ latencyProbeMs: 1_000 });
    const router = await connected(client);
    const robot = {
      domainId: 3,
      zid: 'c26adc9d8932fed91e0d0a47365cc5e7',
      nodeId: '0',
      enclave: '/',
      namespace: '/',
      name: 'talker',
    };
    const publisher = (id: string, name: string) =>
      endpointToken({
        node: robot,
        entityId: id,
        kind: 'publisher',
        name,
        ddsType: 'std_msgs::msg::dds_::String_',
        hashSegment: STRING_HASH,
        qos: DEFAULT_QOS,
      });
    router.send(
      dToken(5, nodeToken(robot), GRAPH_INTEREST),
      dToken(6, publisher('1', '/chatter'), GRAPH_INTEREST),
      dFinal(GRAPH_INTEREST),
    );
    await vi.advanceTimersByTimeAsync(1_000);
    // A well-formed robot token, sent as part of the probe's answer only.
    router.send(
      dToken(40, publisher('2', '/probed'), GRAPH_INTEREST + 1),
      dFinal(GRAPH_INTEREST + 1),
    );
    expect((await client.getAvailableTopics()).map((t) => t.topic)).toEqual(['/chatter']);
  });

  it('latches off for the connection, logging once, after three probes with no D_FINAL within 5 s', async () => {
    const { client, samples, logs } = harness({ latencyProbeMs: 1_000 });
    const router = await connected(client);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(router.probes().count).toBe(1);
    // Ticks while the probe waits send nothing more.
    await vi.advanceTimersByTimeAsync(4_999);
    expect(router.probes().count).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    // One miss is not enough to stop.
    expect(logs.filter((l) => /latency probe/i.test(l))).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(router.probes().count).toBe(3);
    expect(logs.filter((l) => /latency probe/i.test(l))).toHaveLength(1);
    router.send(dFinal(GRAPH_INTEREST + 3));
    expect(samples).toEqual([]);
  });

  it('one D_FINAL slower than 5 s does not stop the probe', async () => {
    const { client, samples, logs } = harness({ latencyProbeMs: 30_000 });
    const router = await connected(client);
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.advanceTimersByTimeAsync(6_000);
    router.send(dFinal(GRAPH_INTEREST + 1)); // too late to time
    await vi.advanceTimersByTimeAsync(24_000);
    expect(router.probes().count).toBe(2);
    router.send(dFinal(GRAPH_INTEREST + 2));
    expect(samples).toHaveLength(1);
    expect(logs.filter((l) => /latency probe/i.test(l))).toHaveLength(0);
  });

  it('a drop while a probe waits does not latch it off: the next session probes again', async () => {
    const { client, logs } = harness({ latencyProbeMs: 1_000 });
    const first = await connected(client);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(first.probes().count).toBe(1);
    first.ws.simulateClose(1006);
    await advanceToReconnect(1);
    const second = new Router(mock.last());
    second.open();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(logs.filter((l) => /latency probe/i.test(l))).toHaveLength(0);
    second.send(dFinal(GRAPH_INTEREST + 1));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(second.probes().count).toBeGreaterThanOrEqual(2);
  });

  it('stops probing on disconnect()', async () => {
    const { client } = harness({ latencyProbeMs: 1_000 });
    const router = await connected(client);
    await client.disconnect();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(router.probes().count).toBe(0);
  });

  it('a throwing onLatency does not stop the probe', async () => {
    let calls = 0;
    const client = new ZenohClient({
      latencyProbeMs: 1_000,
      onLatency: () => {
        calls++;
        throw new Error('consumer bug');
      },
    });
    const router = await connected(client);
    await vi.advanceTimersByTimeAsync(1_000);
    router.send(dFinal(GRAPH_INTEREST + 1));
    await vi.advanceTimersByTimeAsync(1_000);
    router.send(dFinal(GRAPH_INTEREST + 2));
    expect(calls).toBe(2);
    expect(client.isConnected).toBe(true);
  });
});
