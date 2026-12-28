// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * `onLatency` reports the round trips the library already makes, on every
 * transport (ADR 0015).
 *
 * Up to 0.1.12 exactly one of the two shipped transports ever called it.
 * `RosbridgeClient` ran a 5 s `/rosapi/topics` probe; `FoxgloveClient` never
 * called `onLatency` at all, so a consumer who passed the option got a
 * permanently blank readout on that transport with nothing to distinguish it
 * from a connection that had not measured yet.
 *
 * The contract is now one sentence, true on both: a sample is reported when a
 * correlated request is matched to its response, and a connection that makes
 * no round trips reports none. What differs between the transports is only
 * whether an *idle* connection is additionally measured, and that difference
 * is a property of the protocols rather than of these implementations —
 * rosbridge has `/rosapi/get_time`, and every read-only correlated op Foxglove
 * WS v1 offers makes the bridge write a log line on the robot per probe.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { parse as parseRosMsgDef } from '@foxglove/rosmsg';
import { MessageWriter } from '@foxglove/rosmsg2-serialization';
import { FoxgloveClient } from '../src/FoxgloveClient';
import { RosbridgeClient } from '../src/RosbridgeClient';
import {
  installMockWebSocket,
  withFakeTimers,
  findSentServiceCallRequest,
  foxgloveServiceCallResponseFrame,
  type MockWebSocketHandle,
  type MockWebSocket,
} from './_helpers/mock-websocket';

const SERVICE = '/dock';
const SERVICE_ID = 3;
const RESP_DEF = 'bool success\nstring message\n';

const flush = async (): Promise<void> => {
  await Promise.resolve();
  await Promise.resolve();
};

describe('onLatency — passive measurement from real round trips', () => {
  let ws: MockWebSocketHandle;

  beforeEach(() => {
    ws = installMockWebSocket();
  });
  afterEach(() => {
    ws.restore();
  });

  // ── Foxglove ────────────────────────────────────────────────────────────

  describe('FoxgloveClient', () => {
    async function connected(
      onLatency: (ms: number) => void = () => {},
    ): Promise<{ client: FoxgloveClient; socket: MockWebSocket }> {
      const client = new FoxgloveClient({ onLatency });
      const promise = client.connect('ws://localhost:8765');
      const socket = ws.last();
      socket.simulateOpen('foxglove.websocket.v1');
      socket.simulateMessage(
        JSON.stringify({ op: 'serverInfo', name: 'm', capabilities: ['services'] }),
      );
      // `connect()` resolves on the first `advertise`, not on `serverInfo`.
      socket.simulateMessage(JSON.stringify({ op: 'advertise', channels: [] }));
      socket.simulateMessage(
        JSON.stringify({
          op: 'advertiseServices',
          services: [
            {
              id: SERVICE_ID,
              name: SERVICE,
              type: 'std_srvs/srv/SetBool',
              requestSchema: 'bool data\n',
              responseSchema: RESP_DEF,
            },
          ],
        }),
      );
      await promise;
      return { client, socket };
    }

    it('reports a sample when a service call is matched to its response', async () => {
      const samples: number[] = [];
      const { client, socket } = await connected((ms) => samples.push(ms));

      const call = client.callService(SERVICE, { data: true });
      await flush();

      const sent = findSentServiceCallRequest(socket);
      expect(sent).not.toBeNull();

      const payload = new MessageWriter(parseRosMsgDef(RESP_DEF, { ros2: true })).writeMessage({
        success: true,
        message: 'ok',
      });
      socket.simulateMessage(
        foxgloveServiceCallResponseFrame(SERVICE_ID, sent!.callId, 'cdr', payload),
      );

      await call;
      expect(samples).toHaveLength(1);
      expect(samples[0]).toBeGreaterThanOrEqual(0);
    });

    it('a device clock set back during the call changes no sample', async () => {
      await withFakeTimers(async () => {
        const samples: number[] = [];
        const { client, socket } = await connected((ms) => samples.push(ms));
        const call = client.callService(SERVICE, { data: true });
        await flush();
        const sent = findSentServiceCallRequest(socket);
        await vi.advanceTimersByTimeAsync(12);
        vi.setSystemTime(Date.now() - 5_000);
        const payload = new MessageWriter(parseRosMsgDef(RESP_DEF, { ros2: true })).writeMessage({
          success: true,
          message: 'ok',
        });
        socket.simulateMessage(
          foxgloveServiceCallResponseFrame(SERVICE_ID, sent!.callId, 'cdr', payload),
        );
        await call;
        expect(samples).toEqual([12]);
      });
    });

    it('reports a sample for a failure frame too: the round trip completed', async () => {
      // A `serviceCallFailure` means the request reached the bridge and an
      // answer came back. That the service failed is a different fact from how
      // long the wire took, and a consumer watching latency wants the number.
      const samples: number[] = [];
      const { client, socket } = await connected((ms) => samples.push(ms));

      const call = client.callService(SERVICE, { data: true });
      await flush();
      const sent = findSentServiceCallRequest(socket);

      socket.simulateMessage(
        JSON.stringify({
          op: 'serviceCallFailure',
          serviceId: SERVICE_ID,
          callId: sent!.callId,
          message: 'no server',
        }),
      );

      await expect(call).rejects.toThrow('no server');
      expect(samples).toHaveLength(1);
    });

    it('reports nothing on a timeout: nothing came back to time', async () => {
      await withFakeTimers(async () => {
        const samples: number[] = [];
        const { client } = await connected((ms) => samples.push(ms));

        const call = client.callService(SERVICE, { data: true }, { timeoutMs: 1000 });
        const settled = call.catch(() => 'timed out');
        await vi.advanceTimersByTimeAsync(2000);

        expect(await settled).toBe('timed out');
        expect(samples).toEqual([]);
      });
    });

    it('runs no idle probe: a connection that makes no requests reports nothing', async () => {
      // The honest state, and the whole of ADR 0015 decision 2. Every
      // correlated read-only op Foxglove WS v1 offers costs a log line on the
      // user's robot per tick, so no synthetic probe is added here. If this
      // test ever fails, something started measuring an idle Foxglove
      // connection and the ADR needs revisiting before the code does.
      await withFakeTimers(async () => {
        const samples: number[] = [];
        await connected((ms) => samples.push(ms));
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        expect(samples).toEqual([]);
      });
    });

    it('a throwing onLatency never reaches the caller', async () => {
      const { client, socket } = await connected(() => {
        throw new Error('consumer metrics blew up');
      });

      const call = client.callService(SERVICE, { data: true });
      await flush();
      const sent = findSentServiceCallRequest(socket);
      const payload = new MessageWriter(parseRosMsgDef(RESP_DEF, { ros2: true })).writeMessage({
        success: true,
        message: 'ok',
      });
      socket.simulateMessage(
        foxgloveServiceCallResponseFrame(SERVICE_ID, sent!.callId, 'cdr', payload),
      );

      await expect(call).resolves.toEqual({ success: true, message: 'ok' });
    });
  });

  // ── rosbridge ───────────────────────────────────────────────────────────

  describe('RosbridgeClient', () => {
    async function connected(
      options?: ConstructorParameters<typeof RosbridgeClient>[0],
    ): Promise<{ client: RosbridgeClient; socket: MockWebSocket }> {
      const client = new RosbridgeClient(options);
      const promise = client.connect('ws://localhost:9090');
      const socket = ws.last();
      socket.simulateOpen();
      await promise;
      return { client, socket };
    }

    /** The most recent `call_service` frame for `service`, or undefined. */
    function lastCall(socket: MockWebSocket, service: string): { id: string } | undefined {
      const calls = socket.sentJson.filter((m) => m.op === 'call_service' && m.service === service);
      return calls[calls.length - 1] as { id: string } | undefined;
    }

    it('reports a sample when a service call is matched to its response', async () => {
      const samples: number[] = [];
      const { client, socket } = await connected({ onLatency: (ms) => samples.push(ms) });

      const call = client.callService('/dock', {});
      await flush();
      const sent = lastCall(socket, '/dock');
      socket.simulateMessage(
        JSON.stringify({ op: 'service_response', id: sent!.id, result: true, values: {} }),
      );

      await call;
      // The connect path's own `/rosapi/topics` and `/rosapi/services` reads
      // are round trips too and are still unanswered here, so this is the one.
      expect(samples).toHaveLength(1);
    });

    it('a device clock set back during the call changes no sample', async () => {
      await withFakeTimers(async () => {
        const samples: number[] = [];
        const { client, socket } = await connected({ onLatency: (ms) => samples.push(ms) });
        const call = client.callService('/dock', {});
        await flush();
        const sent = lastCall(socket, '/dock');
        await vi.advanceTimersByTimeAsync(12);
        vi.setSystemTime(Date.now() - 5_000);
        socket.simulateMessage(
          JSON.stringify({ op: 'service_response', id: sent!.id, result: true, values: {} }),
        );
        await call;
        expect(samples).toEqual([12]);
      });
    });

    it('with no monotonic clock in the runtime, a clock set back gives no sample', async () => {
      await withFakeTimers(async () => {
        vi.stubGlobal('performance', undefined);
        try {
          const samples: number[] = [];
          const { client, socket } = await connected({ onLatency: (ms) => samples.push(ms) });
          const answer = async (step: () => void): Promise<void> => {
            const call = client.callService('/dock', {});
            await flush();
            const sent = lastCall(socket, '/dock');
            step();
            socket.simulateMessage(
              JSON.stringify({ op: 'service_response', id: sent!.id, result: true, values: {} }),
            );
            await call;
          };
          await answer(() => vi.setSystemTime(Date.now() + 12));
          await answer(() => vi.setSystemTime(Date.now() - 5_000));
          expect(samples).toEqual([12]);
        } finally {
          vi.unstubAllGlobals();
        }
      });
    });

    it('probes an idle connection on /rosapi/get_time, not /rosapi/topics', async () => {
      // The probe used to reuse a `/rosapi/topics` call and feed the answer
      // back into the topic list, so a measurement silently doubled as
      // discovery. `/rosapi/get_time` is purpose-built, read-only and
      // payload-free: it carries no graph data and there is nothing to mutate.
      await withFakeTimers(async () => {
        const samples: number[] = [];
        const { socket } = await connected({
          onLatency: (ms) => samples.push(ms),
          discoveryRefreshMs: 0, // isolate the probe from the discovery timers
        });

        await vi.advanceTimersByTimeAsync(30_000);
        const probe = lastCall(socket, '/rosapi/get_time');
        expect(probe).toBeDefined();

        socket.simulateMessage(
          JSON.stringify({
            op: 'service_response',
            id: probe!.id,
            result: true,
            values: { time: { secs: 1, nsecs: 0 } },
          }),
        );
        await flush();

        expect(samples).toHaveLength(1);
      });
    });

    it('the probe does not touch the topic list', async () => {
      await withFakeTimers(async () => {
        const { client, socket } = await connected({ discoveryRefreshMs: 0 });

        // On-connect discovery establishes a known set.
        const initial = lastCall(socket, '/rosapi/topics');
        socket.simulateMessage(
          JSON.stringify({
            op: 'service_response',
            id: initial!.id,
            result: true,
            values: { topics: ['/a'], types: ['ta'] },
          }),
        );
        await flush();

        const changes: string[][] = [];
        client.onTopicsChange((t) => changes.push(t.map((x) => x.topic)));

        // A probe answer carrying something topic-shaped must change nothing.
        await vi.advanceTimersByTimeAsync(30_000);
        const probe = lastCall(socket, '/rosapi/get_time');
        socket.simulateMessage(
          JSON.stringify({
            op: 'service_response',
            id: probe!.id,
            result: true,
            values: { topics: ['/a', '/b'], types: ['ta', 'tb'] },
          }),
        );
        await flush();

        expect(changes).toEqual([]);
      });
    });

    it('a "does not exist" answer stops the probe at once', async () => {
      // rosapi missing from the bridge's graph refuses every retry too. One
      // error, then silence, rather than an error every interval for the
      // life of the connection. Any other answer leaves the probe running;
      // silence stops it after three misses in a row.
      await withFakeTimers(async () => {
        const { socket } = await connected({ discoveryRefreshMs: 0 });

        await vi.advanceTimersByTimeAsync(30_000);
        const first = lastCall(socket, '/rosapi/get_time');
        expect(first).toBeDefined();

        socket.simulateMessage(
          JSON.stringify({
            op: 'service_response',
            id: first!.id,
            result: false,
            values: 'service /rosapi/get_time does not exist',
          }),
        );
        await flush();

        await vi.advanceTimersByTimeAsync(5 * 60_000);
        // The refusal also draws one confirming ask from the discovery state
        // (ADR 0034 decision 8); that is not the probe firing again.
        const probes = socket.sentJson.filter(
          (m) => m.op === 'call_service' && String(m.id).startsWith('latency_probe:'),
        );
        expect(probes).toHaveLength(1);
      });
    });

    it('latches the probe off after three silent drops in a row, with no failure frame', async () => {
      // A restrictive `services_glob` makes rosbridge answer nothing, so the
      // 5 s wait is the only observer. One silent wait cannot tell that from
      // a slow answer, so the probe stops after three in a row: three calls
      // and one log line, not a call every interval forever.
      await withFakeTimers(async () => {
        const { client, socket } = await connected({ discoveryRefreshMs: 0 });
        const logs: string[] = [];
        client.onLog((l) => logs.push(l));

        // No response of any kind, well past several probe intervals.
        await vi.advanceTimersByTimeAsync(10 * 60_000);

        const calls = socket.sentJson.filter(
          (m) => m.op === 'call_service' && m.service === '/rosapi/get_time',
        );
        expect(calls).toHaveLength(3);
        expect(logs.filter((l) => l.includes('probe disabled'))).toHaveLength(1);
      });
    });

    it('a failure frame other than "does not exist" counts as an answer and restarts the miss count', async () => {
      // A server that answers with a failure still answered: the round trip
      // completed. Only "does not exist" says every retry will be refused.
      await withFakeTimers(async () => {
        const { client, socket } = await connected({ discoveryRefreshMs: 0 });
        const logs: string[] = [];
        client.onLog((l) => logs.push(l));
        const probes = (): number =>
          socket.sentJson.filter((m) => m.op === 'call_service' && m.service === '/rosapi/get_time')
            .length;

        // Two silent misses.
        await vi.advanceTimersByTimeAsync(60_000);
        expect(probes()).toBe(2);

        // The third probe is answered with a failure inside its 5 s wait.
        await vi.advanceTimersByTimeAsync(30_000);
        const failed = lastCall(socket, '/rosapi/get_time')!;
        await vi.advanceTimersByTimeAsync(1_000);
        socket.simulateMessage(
          JSON.stringify({
            op: 'service_response',
            id: failed.id,
            result: false,
            values: 'Service call failed',
          }),
        );
        await flush();

        // Two more silent misses. Had the failure counted as a miss, the
        // probe would have stopped after the third probe; had it not restarted
        // the count, after the fourth.
        await vi.advanceTimersByTimeAsync(59_000);
        expect(probes()).toBe(5);
        await vi.advanceTimersByTimeAsync(30_000);
        expect(probes()).toBe(6);
        expect(logs.filter((l) => l.includes('probe disabled'))).toEqual([]);
      });
    });

    it('rosbridge\'s own "Timeout exceeded" counts as a miss, even inside the 5 s wait', async () => {
      // A robot that sets `default_call_service_timeout` under 5 s answers a
      // stuck rosapi with this frame inside the probe's wait. rosapi still
      // gave no answer, so it is a miss: three in a row stop the probe.
      await withFakeTimers(async () => {
        const { client, socket } = await connected({ discoveryRefreshMs: 0 });
        const logs: string[] = [];
        client.onLog((l) => logs.push(l));
        let answered = 0;
        for (let i = 0; i < 6; i++) {
          await vi.advanceTimersByTimeAsync(30_000);
          const probe = lastCall(socket, '/rosapi/get_time');
          if (probe === undefined || answered >= Number(probe.id.split(':')[1])) continue;
          answered = Number(probe.id.split(':')[1]);
          await vi.advanceTimersByTimeAsync(1_000);
          socket.simulateMessage(
            JSON.stringify({
              op: 'service_response',
              id: probe.id,
              result: false,
              values: 'Timeout exceeded while waiting for service response',
            }),
          );
          await flush();
        }
        const calls = socket.sentJson.filter(
          (m) => m.op === 'call_service' && m.service === '/rosapi/get_time',
        );
        expect(calls).toHaveLength(3);
        expect(logs.filter((l) => l.includes('probe disabled'))).toHaveLength(1);
      });
    });

    it('rosbridge\'s own "Timeout exceeded" reports no sample: it times the bridge\'s wait, not the link', async () => {
      // The frame comes back when rosbridge gives up waiting on the service
      // (`default_call_service_timeout`), so its round trip is that wait, not
      // the connection's (ADR 0016). Neither the probe nor an app's call
      // reports it.
      await withFakeTimers(async () => {
        const samples: number[] = [];
        const { client, socket } = await connected({
          onLatency: (ms) => samples.push(ms),
          discoveryRefreshMs: 0,
        });
        const timeoutFrame = (id: string): string =>
          JSON.stringify({
            op: 'service_response',
            id,
            result: false,
            values: 'Timeout exceeded while waiting for service response',
          });

        await vi.advanceTimersByTimeAsync(30_000);
        const probe = lastCall(socket, '/rosapi/get_time')!;
        await vi.advanceTimersByTimeAsync(2_000);
        socket.simulateMessage(timeoutFrame(probe.id));
        await flush();

        const call = client.callService('/dock', {});
        const rejected = expect(call).rejects.toThrow(/Timeout exceeded/);
        await flush();
        const sent = lastCall(socket, '/dock')!;
        await vi.advanceTimersByTimeAsync(2_000);
        socket.simulateMessage(timeoutFrame(sent.id));
        await rejected;

        expect(samples).toEqual([]);
      });
    });

    it('one answer slower than 5 s does not stop the probe', async () => {
      // A Wi-Fi stall of about 6 s without a close. Up to 0.1.21 the single
      // missed wait switched the probe off until the next reconnect.
      await withFakeTimers(async () => {
        const samples: number[] = [];
        const { socket } = await connected({
          onLatency: (ms) => samples.push(ms),
          discoveryRefreshMs: 0,
        });
        const answer = (id: string): void =>
          socket.simulateMessage(
            JSON.stringify({
              op: 'service_response',
              id,
              result: true,
              values: { time: { secs: 1, nsecs: 0 } },
            }),
          );

        await vi.advanceTimersByTimeAsync(30_000);
        const slow = lastCall(socket, '/rosapi/get_time')!;
        await vi.advanceTimersByTimeAsync(6_000);
        answer(slow.id); // too late to time
        await flush();

        // The link is back: the next probe goes out and is timed.
        await vi.advanceTimersByTimeAsync(24_000);
        const next = lastCall(socket, '/rosapi/get_time')!;
        expect(next.id).not.toBe(slow.id);
        answer(next.id);
        await flush();
        expect(samples).toHaveLength(1);
      });
    });

    it('a socket that drops while a probe waits logs no "probe disabled" line', async () => {
      // The close rejects every pending call with "Connection closed". That
      // says nothing about the server's services_glob, and the next
      // connection starts its own probe anyway.
      await withFakeTimers(async () => {
        const { client, socket } = await connected({ discoveryRefreshMs: 0 });
        const logs: string[] = [];
        client.onLog((l) => logs.push(l));

        await vi.advanceTimersByTimeAsync(30_000);
        expect(lastCall(socket, '/rosapi/get_time')).toBeDefined();
        socket.simulateClose(1006, 'gone');
        await flush();

        expect(logs.filter((l) => l.includes('probe disabled'))).toEqual([]);

        // The reconnect starts a new probe.
        await vi.advanceTimersByTimeAsync(2_000);
        const next = ws.last();
        expect(next).not.toBe(socket);
        next.simulateOpen();
        await vi.advanceTimersByTimeAsync(30_000);
        expect(lastCall(next, '/rosapi/get_time')).toBeDefined();
      });
    });

    it('latencyProbeMs: 0 runs no probe, and real round trips still report', async () => {
      await withFakeTimers(async () => {
        const samples: number[] = [];
        const { client, socket } = await connected({
          onLatency: (ms) => samples.push(ms),
          latencyProbeMs: 0,
          discoveryRefreshMs: 0,
        });

        await vi.advanceTimersByTimeAsync(5 * 60_000);
        expect(lastCall(socket, '/rosapi/get_time')).toBeUndefined();
        expect(samples).toEqual([]);

        const call = client.callService('/dock', {});
        await flush();
        const sent = lastCall(socket, '/dock');
        socket.simulateMessage(
          JSON.stringify({ op: 'service_response', id: sent!.id, result: true, values: {} }),
        );
        await call;

        expect(samples).toHaveLength(1);
      });
    });

    it('honours a custom latencyProbeMs', async () => {
      await withFakeTimers(async () => {
        const { socket } = await connected({ latencyProbeMs: 60_000, discoveryRefreshMs: 0 });

        await vi.advanceTimersByTimeAsync(30_000);
        expect(lastCall(socket, '/rosapi/get_time')).toBeUndefined();

        await vi.advanceTimersByTimeAsync(30_000);
        expect(lastCall(socket, '/rosapi/get_time')).toBeDefined();
      });
    });
  });
});
