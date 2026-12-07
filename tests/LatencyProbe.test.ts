// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * The idle latency probe's rules, shared by every transport that probes
 * (ADR 0015 decision 5): one probe at a time, a 5 s wait for each, an
 * explicit refusal stops the probe at once, and silence stops it only after
 * three misses in a row, so one slow answer (a Wi-Fi stall, a busy robot)
 * does not switch it off for the rest of the connection.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LATENCY_PROBE_MISSES_TO_STOP,
  LATENCY_PROBE_TIMEOUT_MS,
  LatencyProbe,
  type LatencyProbeAttempt,
} from '../src/LatencyProbe';

const INTERVAL = 30_000;

function harness(options: { canSend?: () => boolean } = {}) {
  const attempts: LatencyProbeAttempt[] = [];
  let cancelled = 0;
  const logs: string[] = [];
  const probe = new LatencyProbe({
    intervalMs: INTERVAL,
    label: 'via /test',
    silenceHint: 'a filter may drop it',
    send: (attempt) => {
      if (options.canSend && !options.canSend()) return null;
      attempts.push(attempt);
      return () => {
        cancelled++;
      };
    },
    log: (line) => logs.push(line),
  });
  return {
    probe,
    attempts,
    logs,
    cancelled: () => cancelled,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('LatencyProbe', () => {
  it('sends one probe per interval while each is answered', async () => {
    const h = harness();
    h.probe.start();
    for (let i = 0; i < 4; i++) {
      await vi.advanceTimersByTimeAsync(INTERVAL);
      h.attempts[i]!.answered();
    }
    expect(h.attempts).toHaveLength(4);
    expect(h.logs).toEqual([]);
  });

  it('one answer slower than the wait does not stop the probe', async () => {
    // Up to 0.1.21 a 6 s stall switched the probe off for the rest of the
    // connection.
    const h = harness();
    h.probe.start();
    await vi.advanceTimersByTimeAsync(INTERVAL);
    await vi.advanceTimersByTimeAsync(6_000);
    h.attempts[0]!.answered(); // too late: ignored
    // The link is back: every later probe is answered.
    for (let i = 1; i <= 10; i++) {
      await vi.advanceTimersByTimeAsync(INTERVAL - (i === 1 ? 6_000 : 0));
      h.attempts[i]!.answered();
    }
    expect(h.attempts).toHaveLength(11);
    expect(h.logs).toEqual([]);
  });

  it(`stops after ${LATENCY_PROBE_MISSES_TO_STOP} misses in a row, logging once`, async () => {
    const h = harness();
    h.probe.start();
    await vi.advanceTimersByTimeAsync(10 * INTERVAL);
    expect(h.attempts).toHaveLength(LATENCY_PROBE_MISSES_TO_STOP);
    expect(h.logs).toHaveLength(1);
    expect(h.logs[0]).toContain('via /test');
    expect(h.logs[0]).toContain('a filter may drop it');
    expect(h.logs[0]).toContain('probe disabled for this connection');
    // Every missed wait dropped the transport's own pending state.
    expect(h.cancelled()).toBe(LATENCY_PROBE_MISSES_TO_STOP);
  });

  it('an answer between misses starts the count again', async () => {
    const h = harness();
    h.probe.start();
    // miss, miss, answer, miss, miss: never three in a row.
    // Each unanswered probe misses 5 s after it went out, inside its interval.
    for (const answer of [false, false, true, false, false]) {
      await vi.advanceTimersByTimeAsync(INTERVAL);
      if (answer) h.attempts[h.attempts.length - 1]!.answered();
    }
    await vi.advanceTimersByTimeAsync(INTERVAL);
    expect(h.attempts).toHaveLength(6);
    expect(h.logs).toEqual([]);
  });

  it('an explicit refusal stops the probe at once, logging once', async () => {
    const h = harness();
    h.probe.start();
    await vi.advanceTimersByTimeAsync(INTERVAL);
    h.attempts[0]!.refused('service does not exist');
    h.attempts[0]!.refused('again');
    await vi.advanceTimersByTimeAsync(10 * INTERVAL);
    expect(h.attempts).toHaveLength(1);
    expect(h.logs).toHaveLength(1);
    expect(h.logs[0]).toContain('service does not exist');
    expect(h.logs[0]).not.toContain('a filter may drop it');
  });

  it('a refusal reported from inside send() still stops the probe at once', async () => {
    const logs: string[] = [];
    let sent = 0;
    const probe = new LatencyProbe({
      intervalMs: INTERVAL,
      label: 'via /test',
      send: (attempt) => {
        sent++;
        attempt.refused('rejected before it left');
        return () => {};
      },
      log: (line) => logs.push(line),
    });
    probe.start();
    await vi.advanceTimersByTimeAsync(10 * INTERVAL);
    expect(sent).toBe(1);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain('rejected before it left');
  });

  it('a tick while a probe waits sends nothing', async () => {
    const h = harness();
    const probe = new LatencyProbe({
      intervalMs: 1_000,
      label: 'via /test',
      send: (attempt) => {
        h.attempts.push(attempt);
        return () => {};
      },
      log: () => {},
    });
    probe.start();
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(LATENCY_PROBE_TIMEOUT_MS - 1);
    expect(h.attempts).toHaveLength(1);
    probe.stop();
  });

  it('a tick the transport cannot send on counts as nothing', async () => {
    let open = false;
    const h = harness({ canSend: () => open });
    h.probe.start();
    await vi.advanceTimersByTimeAsync(10 * INTERVAL);
    expect(h.attempts).toEqual([]);
    expect(h.logs).toEqual([]);
    open = true;
    await vi.advanceTimersByTimeAsync(INTERVAL);
    expect(h.attempts).toHaveLength(1);
  });

  it('stop() drops a waiting probe without counting a miss or logging', async () => {
    const h = harness();
    h.probe.start();
    await vi.advanceTimersByTimeAsync(INTERVAL);
    h.probe.stop();
    expect(h.cancelled()).toBe(1);
    await vi.advanceTimersByTimeAsync(10 * INTERVAL);
    expect(h.attempts).toHaveLength(1);
    expect(h.logs).toEqual([]);
    // An answer to the dropped probe changes nothing.
    h.attempts[0]!.answered();
    h.attempts[0]!.refused('late');
    expect(h.logs).toEqual([]);
  });

  it('start() after a stop begins a fresh count', async () => {
    const h = harness();
    h.probe.start();
    await vi.advanceTimersByTimeAsync(INTERVAL + LATENCY_PROBE_TIMEOUT_MS);
    await vi.advanceTimersByTimeAsync(INTERVAL + LATENCY_PROBE_TIMEOUT_MS);
    h.probe.stop();
    h.probe.start();
    await vi.advanceTimersByTimeAsync(INTERVAL + LATENCY_PROBE_TIMEOUT_MS);
    expect(h.logs).toEqual([]);
  });

  it('intervalMs 0 never probes', async () => {
    const attempts: unknown[] = [];
    const probe = new LatencyProbe({
      intervalMs: 0,
      label: 'via /test',
      send: (a) => {
        attempts.push(a);
        return () => {};
      },
      log: () => {},
    });
    probe.start();
    await vi.advanceTimersByTimeAsync(10 * INTERVAL);
    expect(attempts).toEqual([]);
  });
});
