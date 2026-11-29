// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * The automatic reconnect cycle both clients share: the attempt count, the
 * backoff, the timer and the give-up line. When a cycle starts, resets and
 * ends is each client's call and is tested through the clients in
 * `reconnectRaces.test.ts`.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_RECONNECT_ATTEMPTS, ReconnectCycle } from '../src/ReconnectCycle';

function makeCycle(stopped = () => false) {
  const attempt = vi.fn(async () => {});
  const log = vi.fn((_message: string) => {});
  const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const cycle = new ReconnectCycle({ name: 'TestClient', attempt, stopped, log, logger });
  return { cycle, attempt, log, logger };
}

describe('ReconnectCycle', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('backs off 1, 2, 4, 8 then 16 s and counts each attempt when it is armed', async () => {
    const { cycle, attempt } = makeCycle();
    for (const [n, delay] of [1_000, 2_000, 4_000, 8_000, 16_000].entries()) {
      cycle.scheduleNext();
      expect(cycle.attempts).toBe(n + 1);
      expect(cycle.waiting).toBe(true);
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(attempt).toHaveBeenCalledTimes(n);
      await vi.advanceTimersByTimeAsync(1);
      expect(attempt).toHaveBeenCalledTimes(n + 1);
      expect(cycle.waiting).toBe(false);
    }
  });

  it('arms one attempt at a time', async () => {
    const { cycle, attempt } = makeCycle();
    cycle.scheduleNext();
    cycle.scheduleNext();
    expect(cycle.attempts).toBe(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it('gives up at the limit, saying so through log and logger.warn', () => {
    const { cycle, log, logger } = makeCycle();
    for (let n = 0; n < MAX_RECONNECT_ATTEMPTS; n++) {
      cycle.scheduleNext();
      cycle.cancel();
    }
    expect(cycle.scheduleNext()).toBe(false);
    expect(cycle.waiting).toBe(false);
    expect(log).toHaveBeenLastCalledWith('Max reconnect attempts (5) reached.');
    expect(logger.warn).toHaveBeenCalledWith('[TestClient] Max reconnect attempts (5) reached');
  });

  it('says nothing about the limit when it is stopped or already waiting', () => {
    let stopped = false;
    const { cycle, log, logger } = makeCycle(() => stopped);
    for (let n = 0; n < MAX_RECONNECT_ATTEMPTS; n++) {
      cycle.scheduleNext();
      if (n < MAX_RECONNECT_ATTEMPTS - 1) cycle.cancel();
    }
    log.mockClear();
    // Attempt 5 is armed: a second request is a no-op, not a give-up.
    expect(cycle.scheduleNext()).toBe(false);
    cycle.cancel();
    // Stopped by an intentional disconnect at the limit: no give-up either.
    stopped = true;
    expect(cycle.scheduleNext()).toBe(false);
    expect(log).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('cancel keeps the count, end sets it back to 0', async () => {
    const { cycle, attempt } = makeCycle();
    cycle.scheduleNext();
    cycle.cancel();
    expect(cycle.attempts).toBe(1);
    expect(cycle.waiting).toBe(false);
    cycle.scheduleNext();
    cycle.end();
    expect(cycle.attempts).toBe(0);
    expect(cycle.waiting).toBe(false);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(attempt).not.toHaveBeenCalled();
  });

  it('logs an attempt that throws before returning its promise, and stays usable', async () => {
    const { cycle, attempt, logger } = makeCycle();
    const failure = new Error('cleanup threw');
    attempt.mockImplementationOnce(() => {
      throw failure;
    });
    cycle.scheduleNext();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(logger.error).toHaveBeenCalledWith('[TestClient] Reconnect failed:', failure);
    expect(cycle.scheduleNext()).toBe(true);
  });

  it('logs a rejected attempt instead of leaving it unhandled', async () => {
    const { cycle, attempt, logger } = makeCycle();
    const failure = new Error('refused');
    attempt.mockRejectedValueOnce(failure);
    cycle.scheduleNext();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(logger.error).toHaveBeenCalledWith('[TestClient] Reconnect failed:', failure);
  });
});
