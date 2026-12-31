// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * `getActionNames()` on rosbridge (ADR 0041): one `/rosapi/action_servers`
 * call. A list that cannot be read rejects with a reason and never resolves
 * empty; one "does not exist" is not yet a reason, since a busy rosapi can
 * refuse once (ADR 0034), so the client waits for its confirming ask.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DiscoveryUnavailableError } from '../src/errors';
import { RosbridgeClient } from '../src/RosbridgeClient';
import {
  disconnectUnderFakeTimers,
  installMockWebSocket,
  type MockWebSocketHandle,
} from './_helpers/mock-websocket';

type Values = Record<string, unknown>;
/** An answer, a refusal text, or silence. */
type Reply = Values | string | null;

const LIST = '/rosapi/action_servers';
const CLOCK = '/rosapi/get_time';
const TIME: Values = { time: { sec: 1, nanosec: 0 } };
const missing = (service: string): string => `Service ${service} does not exist`;

describe('RosbridgeClient getActionNames (ADR 0041)', () => {
  let ws: MockWebSocketHandle;
  let client: RosbridgeClient;
  /** What the robot says to each service; services not listed get no answer. */
  let robot: Record<string, () => Reply>;
  let handled: number;

  beforeEach(async () => {
    vi.useFakeTimers();
    ws = installMockWebSocket();
    client = new RosbridgeClient({ discoveryRefreshMs: 0, latencyProbeMs: 0 });
    handled = 0;
    robot = {
      '/rosapi/topics': () => ({ topics: ['/a'], types: ['std_msgs/msg/String'] }),
      '/rosapi/services': () => ({ services: ['/b'] }),
    };
    const connected = client.connect('ws://localhost:9090');
    ws.last().simulateOpen();
    await connected;
    await run(0);
  });
  afterEach(async () => {
    await disconnectUnderFakeTimers(client);
    vi.useRealTimers();
    ws.restore();
  });

  const calls = () => ws.last().sentJson.filter((m) => m.op === 'call_service');
  const asked = (service: string) => calls().filter((m) => m.service === service).length;

  /** Let `ms` pass, answering each call as it is made. */
  async function run(ms: number): Promise<void> {
    for (let t = 0; t <= ms; t += 100) {
      await vi.advanceTimersByTimeAsync(t === 0 ? 0 : 100);
      for (let fresh = calls().slice(handled); fresh.length > 0; fresh = calls().slice(handled)) {
        handled += fresh.length;
        for (const { id, service } of fresh) {
          const reply = robot[service as string]?.() ?? null;
          if (reply === null) continue;
          ws.last().simulateMessage(
            JSON.stringify({
              op: 'service_response',
              id,
              service,
              result: typeof reply !== 'string',
              values: reply,
            }),
          );
        }
        await vi.advanceTimersByTimeAsync(0);
      }
    }
  }

  /** The settled value or error of `promise`, or 'pending'. */
  function watch(promise: Promise<unknown>): () => unknown {
    let state: unknown = 'pending';
    promise.then(
      (v) => (state = v),
      (e: unknown) => (state = e),
    );
    return () => state;
  }

  it('gives the names rosapi lists, sorted, with one call', async () => {
    robot[LIST] = () => ({ action_servers: ['/spin', '/dock'] });
    const names = watch(client.getActionNames());
    await run(0);
    expect(names()).toEqual(['/dock', '/spin']);
    // Beside the two lists the connect reads, in either order.
    expect(calls().slice(2)).toMatchObject([{ service: LIST }]);
  });

  it('gives an empty list on a robot with no actions', async () => {
    robot[LIST] = () => ({ action_servers: [] });
    const names = watch(client.getActionNames());
    await run(0);
    expect(names()).toEqual([]);
  });

  it('rejects helper-missing only once a second refusal confirms it', async () => {
    robot[LIST] = () => missing(LIST);
    robot[CLOCK] = () => missing(CLOCK);
    robot['rosapi/get_time'] = () => missing(CLOCK);
    const names = watch(client.getActionNames());
    await run(1_900);
    expect(names()).toBe('pending');
    await run(200);
    expect(names()).toBeInstanceOf(DiscoveryUnavailableError);
    expect(names()).toMatchObject({ reason: 'helper-missing' });
    expect((names() as DiscoveryUnavailableError).cause).toMatchObject({ message: missing(LIST) });
    expect(asked(LIST)).toBe(1);

    // Already confirmed: the next call says so without the wait.
    const again = watch(client.getActionNames());
    await run(0);
    expect(again()).toMatchObject({ reason: 'helper-missing' });
  });

  it('asks once more, and answers, when rosapi was only busy', async () => {
    let refusals = 1;
    robot[LIST] = () => (refusals-- > 0 ? missing(LIST) : { action_servers: ['/dock'] });
    robot[CLOCK] = () => TIME;
    const names = watch(client.getActionNames());
    await run(2_100);
    expect(names()).toEqual(['/dock']);
    expect(asked(LIST)).toBe(2);
  });

  it('rejects not-offered when rosapi is up and refuses the list again', async () => {
    robot[LIST] = () => missing(LIST);
    robot[CLOCK] = () => TIME;
    const names = watch(client.getActionNames());
    await run(2_100);
    expect(names()).toMatchObject({ name: 'DiscoveryUnavailableError', reason: 'not-offered' });
    expect(asked(LIST)).toBe(2);
  });

  it('keeps the refusal as the error when the confirming ask gets no answer', async () => {
    robot[LIST] = () => missing(LIST);
    robot['rosapi/get_time'] = () => missing(CLOCK);
    const names = watch(client.getActionNames());
    await run(7_100);
    expect(names()).not.toBeInstanceOf(DiscoveryUnavailableError);
    expect(String(names())).toContain(missing(LIST));
  });

  it('keeps the timeout as the error when the list gets no answer', async () => {
    const names = watch(client.getActionNames());
    await run(5_900);
    expect(names()).toBe('pending');
    await run(200);
    expect(names()).not.toBeInstanceOf(DiscoveryUnavailableError);
    expect(String(names())).toContain(LIST);
  });

  it('rejects with the connection error when not connected, or lost while waiting', async () => {
    robot[LIST] = () => missing(LIST);
    robot['rosapi/get_time'] = () => missing(CLOCK);
    const names = watch(client.getActionNames());
    await run(500);
    ws.last().simulateClose(1006, 'gone');
    await vi.advanceTimersByTimeAsync(0);
    expect(names()).not.toBeInstanceOf(DiscoveryUnavailableError);
    expect(String(names())).toContain('Not connected');
    await expect(client.getActionNames()).rejects.toThrow('Not connected');
  });

  it('settles when the app disconnects while the confirming ask is due', async () => {
    robot[LIST] = () => missing(LIST);
    robot['rosapi/get_time'] = () => missing(CLOCK);
    const names = watch(client.getActionNames());
    await run(500);
    await disconnectUnderFakeTimers(client);
    expect(String(names())).toContain('Not connected');
  });
});
