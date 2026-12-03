// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * Automatic reconnect cycle, shared by the protocol clients (internal, not
 * exported).
 *
 * After a live connection drops, the client retries with exponential
 * backoff starting at 1 s and doubling up to `maxDelayMs` (default 16 s),
 * at most `maxAttempts` attempts (default 5), then gives up (ADR 0035).
 * This module owns the limits, the attempt count, the delay, the timer and
 * the give-up line. The client owns the rest: which failures
 * start or continue a cycle, when the count resets (a successful handshake,
 * a connect() to another address) and when the cycle ends (an abort, a
 * disconnect()), because those depend on its protocol's handshake.
 */

import type { ProtocolLogger } from './types';

/** Attempts in one cycle before the client gives up, unless the app sets its own. */
export const MAX_RECONNECT_ATTEMPTS = 5;

/** Delay before the first attempt; each later one doubles it. */
const BASE_RECONNECT_DELAY_MS = 1_000;

/** Longest delay between two attempts, unless the app sets its own. */
const MAX_RECONNECT_DELAY_MS = 16_000;

/** Longest delay setTimeout honours in browsers, Node and React Native: 2^31 - 1 ms. */
const LONGEST_TIMER_DELAY_MS = 2_147_483_647;

export interface ReconnectCycleOptions {
  /** Client name for the logger lines, such as `'FoxgloveClient'`. */
  name: string;
  /** Start one connect attempt. A rejection is logged, never thrown. */
  attempt: () => Promise<void>;
  /** True after an intentional disconnect: no attempt is armed then. */
  stopped: () => boolean;
  /** The client's own log line (its `onLog` listeners and `logger.log`). */
  log: (message: string) => void;
  /** The client's guarded logger, for the give-up warning and a failed attempt. */
  logger: Pick<ProtocolLogger, 'warn' | 'error'>;
  /** Attempts before giving up: `0` never arms one, `Infinity` never gives up. Default 5. */
  maxAttempts?: number | undefined;
  /** Cap on the doubling wait between attempts. Default 16 000. */
  maxDelayMs?: number | undefined;
}

export class ReconnectCycle {
  private count = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** The attempt limit in force, `Infinity` included. */
  readonly maxAttempts: number;
  private readonly maxDelayMs: number;

  /**
   * Throws a RangeError for a limit it cannot honour, so a client built
   * with one fails at construction instead of reconnecting wrongly later
   * (ADR 0035 decision 3, after ADR 0015 decision 5).
   */
  constructor(private readonly options: ReconnectCycleOptions) {
    const maxAttempts = options.maxAttempts ?? MAX_RECONNECT_ATTEMPTS;
    const maxDelayMs = options.maxDelayMs ?? MAX_RECONNECT_DELAY_MS;
    if (maxAttempts !== Infinity && !(Number.isInteger(maxAttempts) && maxAttempts >= 0)) {
      throw new RangeError(
        `reconnect.maxAttempts must be a whole number of 0 or more, or Infinity, got ${maxAttempts}.`,
      );
    }
    // Above the longest delay setTimeout honours, runtimes fire after about
    // 1 ms, which would turn the backoff into a tight retry loop.
    if (
      !(
        typeof maxDelayMs === 'number' &&
        maxDelayMs >= BASE_RECONNECT_DELAY_MS &&
        maxDelayMs <= LONGEST_TIMER_DELAY_MS
      )
    ) {
      throw new RangeError(
        `reconnect.maxDelayMs must be a number from ${BASE_RECONNECT_DELAY_MS} to ${LONGEST_TIMER_DELAY_MS}, got ${maxDelayMs}.`,
      );
    }
    this.maxAttempts = maxAttempts;
    this.maxDelayMs = maxDelayMs;
  }

  /**
   * Attempts armed in this cycle so far: 0 before a cycle starts, after
   * end() and after giving up. It reaches `maxAttempts` when the last
   * attempt is armed and stays there while that attempt runs; with
   * `maxAttempts` at Infinity it grows without bound.
   */
  get attempts(): number {
    return this.count;
  }

  /** Whether an attempt is armed and waiting for its delay. */
  get waiting(): boolean {
    return this.timer !== null;
  }

  /**
   * Arm the next attempt after its backoff delay: `'armed'`. When stopped
   * or when an attempt is already armed: `'skipped'`, nothing changes. At
   * the limit it gives up: the cycle ends (the count goes back to 0) and the
   * outcome is `'gave-up'`, so the caller announces `'disconnected'` with
   * the count already at 0 (ADR 0035).
   *
   * The caller's status goes out through `announce`, called once with the
   * outcome after the timer is armed and before any log line. So a status
   * listener's connect() finds the timer to cancel, and a connect() from a
   * listener on a log line comes after the status, which never overwrites
   * it. This never sets a status itself.
   */
  scheduleNext(
    announce: (outcome: 'armed' | 'skipped' | 'gave-up') => void,
  ): 'armed' | 'skipped' | 'gave-up' {
    if (this.options.stopped() || this.timer !== null) {
      announce('skipped');
      return 'skipped';
    }
    if (this.count >= this.maxAttempts) {
      this.count = 0;
      announce('gave-up');
      if (this.maxAttempts === 0) {
        // The app turned reconnect off: a drop is no failure to warn about.
        this.options.log('Automatic reconnect is off (maxAttempts 0).');
      } else {
        this.options.log(`Max reconnect attempts (${this.maxAttempts}) reached.`);
        this.options.logger.warn(
          `[${this.options.name}] Max reconnect attempts (${this.maxAttempts}) reached`,
        );
      }
      return 'gave-up';
    }

    // 2 ** count grows past any cap long before it overflows to Infinity,
    // and Math.min of Infinity and a finite cap is the cap.
    const delay = Math.min(BASE_RECONNECT_DELAY_MS * 2 ** this.count, this.maxDelayMs);
    const total = Number.isFinite(this.maxAttempts) ? `/${this.maxAttempts}` : '';
    const line = `Scheduling reconnect attempt ${this.count + 1}${total} in ${delay}ms...`;
    this.count++;
    const armed = this.arm(delay);
    announce('armed');
    // A status listener's connect() or disconnect() may have cancelled the
    // timer, or a connect() that failed at once replaced it with a newer
    // one: the line would then describe an attempt that never runs.
    if (this.timer === armed) this.options.log(line);
    return 'armed';
  }

  private arm(delay: number): ReturnType<typeof setTimeout> {
    return (this.timer = setTimeout(() => {
      this.timer = null;
      // Through a promise, so an attempt that throws before it returns one
      // is logged like a rejection instead of escaping the timer.
      Promise.resolve()
        .then(() => this.options.attempt())
        .catch((err: unknown) => {
          this.options.logger.error(`[${this.options.name}] Reconnect failed:`, err);
        });
    }, delay));
  }

  /** Cancel the armed attempt, if any. The count stays: the cycle may go on. */
  cancel(): void {
    if (this.timer === null) return;
    clearTimeout(this.timer);
    this.timer = null;
  }

  /** End the cycle: cancel the armed attempt and set the count back to 0. */
  end(): void {
    this.cancel();
    this.count = 0;
  }
}
