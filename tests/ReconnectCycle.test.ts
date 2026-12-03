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

/** The status callback, for tests that do not look at the status. */
const noAnnounce = (): void => {};

function makeCycle(
  stopped = () => false,
  limits: { maxAttempts?: number; maxDelayMs?: number } = {},
) {
  const attempt = vi.fn(async () => {});
  const log = vi.fn((_message: string) => {});
  const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const cycle = new ReconnectCycle({
    name: 'TestClient',
    attempt,
    stopped,
    log,
    logger,
    ...limits,
  });
  return { cycle, attempt, log, logger };
}

/** Arm and cancel `n` attempts, as `n` failed attempts would. */
function burn(cycle: ReconnectCycle, n: number): void {
  for (let i = 0; i < n; i++) {
    expect(cycle.scheduleNext(noAnnounce)).toBe('armed');
    cycle.cancel();
  }
}

describe('ReconnectCycle', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('announces after arming and before the scheduling line', () => {
    const { cycle, log } = makeCycle();
    const order: string[] = [];
    log.mockImplementation((m: string) => order.push(`log:${m.split(' 1/')[0]}`));
    cycle.scheduleNext((outcome) => order.push(`announce:${outcome}:${cycle.waiting}`));
    expect(order).toEqual(['announce:armed:true', 'log:Scheduling reconnect attempt']);
  });

  it('logs no scheduling line for an attempt the announce cancelled', () => {
    const { cycle, log } = makeCycle();
    expect(cycle.scheduleNext(() => cycle.cancel())).toBe('armed');
    expect(log).not.toHaveBeenCalled();
  });

  it('logs no scheduling line for an attempt the announce replaced with a newer one', () => {
    const { cycle, log } = makeCycle();
    // A listener's connect() that fails at once cancels this attempt and arms the next.
    cycle.scheduleNext(() => {
      cycle.cancel();
      cycle.scheduleNext(noAnnounce);
    });
    const lines = log.mock.calls.map((args) => String(args[0]));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^Scheduling reconnect attempt 2\//);
  });

  it('announces giving up with the count at 0, before the give-up lines', () => {
    const { cycle, log, logger } = makeCycle(() => false, { maxAttempts: 1 });
    burn(cycle, 1);
    log.mockClear();
    let countAtAnnounce = -1;
    cycle.scheduleNext(() => {
      countAtAnnounce = cycle.attempts;
      expect(log).not.toHaveBeenCalled();
      expect(logger.warn).not.toHaveBeenCalled();
    });
    expect(countAtAnnounce).toBe(0);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it('backs off 1, 2, 4, 8 then 16 s and counts each attempt when it is armed', async () => {
    const { cycle, attempt } = makeCycle();
    for (const [n, delay] of [1_000, 2_000, 4_000, 8_000, 16_000].entries()) {
      cycle.scheduleNext(noAnnounce);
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
    cycle.scheduleNext(noAnnounce);
    cycle.scheduleNext(noAnnounce);
    expect(cycle.attempts).toBe(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it('gives up at the limit, saying so through log and logger.warn, and ends the cycle', () => {
    const { cycle, log, logger } = makeCycle();
    for (let n = 0; n < MAX_RECONNECT_ATTEMPTS; n++) {
      cycle.scheduleNext(noAnnounce);
      cycle.cancel();
    }
    expect(cycle.scheduleNext(noAnnounce)).toBe('gave-up');
    expect(cycle.waiting).toBe(false);
    // The count is back to 0 before the caller announces anything, so a
    // status other than 'connected' with attempt 0 reads as idle (ADR 0035).
    expect(cycle.attempts).toBe(0);
    expect(log).toHaveBeenLastCalledWith('Max reconnect attempts (5) reached.');
    expect(logger.warn).toHaveBeenCalledWith('[TestClient] Max reconnect attempts (5) reached');
  });

  it('says nothing about the limit when it is stopped or already waiting', () => {
    let stopped = false;
    const { cycle, log, logger } = makeCycle(() => stopped);
    for (let n = 0; n < MAX_RECONNECT_ATTEMPTS; n++) {
      cycle.scheduleNext(noAnnounce);
      if (n < MAX_RECONNECT_ATTEMPTS - 1) cycle.cancel();
    }
    log.mockClear();
    // Attempt 5 is armed: a second request is a no-op, not a give-up.
    expect(cycle.scheduleNext(noAnnounce)).toBe('skipped');
    cycle.cancel();
    // Stopped by an intentional disconnect at the limit: no give-up either.
    stopped = true;
    expect(cycle.scheduleNext(noAnnounce)).toBe('skipped');
    expect(log).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('cancel keeps the count, end sets it back to 0', async () => {
    const { cycle, attempt } = makeCycle();
    cycle.scheduleNext(noAnnounce);
    cycle.cancel();
    expect(cycle.attempts).toBe(1);
    expect(cycle.waiting).toBe(false);
    cycle.scheduleNext(noAnnounce);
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
    cycle.scheduleNext(noAnnounce);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(logger.error).toHaveBeenCalledWith('[TestClient] Reconnect failed:', failure);
    expect(cycle.scheduleNext(noAnnounce)).toBe('armed');
  });

  it('gives up after maxAttempts when the owner sets it', () => {
    const { cycle, log } = makeCycle(undefined, { maxAttempts: 2 });
    burn(cycle, 2);
    expect(cycle.scheduleNext(noAnnounce)).toBe('gave-up');
    expect(log).toHaveBeenLastCalledWith('Max reconnect attempts (2) reached.');
  });

  it('with maxAttempts 0 gives up at once and never arms an attempt', async () => {
    const { cycle, attempt } = makeCycle(undefined, { maxAttempts: 0 });
    expect(cycle.scheduleNext(noAnnounce)).toBe('gave-up');
    expect(cycle.attempts).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(attempt).not.toHaveBeenCalled();
  });

  it('with maxAttempts Infinity never gives up, and logs attempts without a total', () => {
    const { cycle, log } = makeCycle(undefined, { maxAttempts: Infinity });
    burn(cycle, 50);
    expect(cycle.attempts).toBe(50);
    expect(log).toHaveBeenLastCalledWith('Scheduling reconnect attempt 50 in 16000ms...');
  });

  it('caps the doubling wait at maxDelayMs', async () => {
    const { cycle, attempt } = makeCycle(undefined, { maxAttempts: Infinity, maxDelayMs: 60_000 });
    // 1, 2, 4, 8, 16, 32 s, then 60 s from the seventh attempt on.
    burn(cycle, 6);
    cycle.scheduleNext(noAnnounce);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(attempt).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it('a maxDelayMs of 1000 makes every wait 1 s', async () => {
    const { cycle, attempt } = makeCycle(undefined, { maxDelayMs: 1_000 });
    burn(cycle, 3);
    cycle.scheduleNext(noAnnounce);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it.each([-1, Number.NaN, 1.5, -Infinity])('refuses maxAttempts %s when it is built', (value) => {
    expect(() => makeCycle(undefined, { maxAttempts: value })).toThrow(
      /reconnect\.maxAttempts must be a whole number of 0 or more, or Infinity/,
    );
  });

  // Runtimes run a setTimeout longer than 2^31 - 1 ms after about 1 ms, so a
  // longer cap would turn the backoff into a tight retry loop.
  it.each([999, 0, -5, Number.NaN, Infinity, 2 ** 31, 3e9])(
    'refuses maxDelayMs %s when it is built',
    (value) => {
      expect(() => makeCycle(undefined, { maxDelayMs: value })).toThrow(
        /reconnect\.maxDelayMs must be a number from 1000 to 2147483647/,
      );
    },
  );

  it.each([['60000'], [60_000n]])('refuses a maxDelayMs that is not a number (%s)', (value) => {
    // A JavaScript caller can pass these past the types; a BigInt would throw
    // inside the backoff after a drop and leave the status unannounced.
    expect(() => makeCycle(undefined, { maxDelayMs: value as unknown as number })).toThrow(
      RangeError,
    );
  });

  it('accepts the longest timer delay as maxDelayMs', () => {
    expect(() => makeCycle(undefined, { maxDelayMs: 2 ** 31 - 1 })).not.toThrow();
  });

  it('with maxAttempts 0 notes the drop through log, without a warning: the app chose it', () => {
    const { cycle, log, logger } = makeCycle(undefined, { maxAttempts: 0 });
    expect(cycle.scheduleNext(noAnnounce)).toBe('gave-up');
    expect(log).toHaveBeenLastCalledWith('Automatic reconnect is off (maxAttempts 0).');
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('accepts the edge values 0 and Infinity attempts and a 1000 ms cap', () => {
    expect(() => makeCycle(undefined, { maxAttempts: 0, maxDelayMs: 1_000 })).not.toThrow();
    expect(() => makeCycle(undefined, { maxAttempts: Infinity })).not.toThrow();
  });

  it('logs a rejected attempt instead of leaving it unhandled', async () => {
    const { cycle, attempt, logger } = makeCycle();
    const failure = new Error('refused');
    attempt.mockRejectedValueOnce(failure);
    cycle.scheduleNext(noAnnounce);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(logger.error).toHaveBeenCalledWith('[TestClient] Reconnect failed:', failure);
  });
});
