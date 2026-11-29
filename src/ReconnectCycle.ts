// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * Automatic reconnect cycle, shared by the protocol clients (internal, not
 * exported).
 *
 * After a live connection drops, the client retries with exponential
 * backoff: 1 s, 2 s, 4 s, 8 s, then 16 s, at most MAX_RECONNECT_ATTEMPTS
 * attempts, then gives up. This module owns the attempt count, the delay,
 * the timer and the give-up line. The client owns the rest: which failures
 * start or continue a cycle, when the count resets (a successful handshake,
 * a connect() to another address) and when the cycle ends (an abort, a
 * disconnect()), because those depend on its protocol's handshake.
 */

import type { ProtocolLogger } from './types';

/** Attempts in one cycle before the client gives up. */
export const MAX_RECONNECT_ATTEMPTS = 5;

/** Delay before the first attempt; each later one doubles it. */
const BASE_RECONNECT_DELAY_MS = 1_000;

/** Longest delay between two attempts. */
const MAX_RECONNECT_DELAY_MS = 16_000;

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
}

export class ReconnectCycle {
  private count = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly options: ReconnectCycleOptions) {}

  /**
   * Attempts armed in this cycle so far: 0 before a cycle starts and after
   * end(). It reaches MAX_RECONNECT_ATTEMPTS when the last attempt is armed
   * and stays there, after giving up too, until end().
   */
  get attempts(): number {
    return this.count;
  }

  /** Whether an attempt is armed and waiting for its delay. */
  get waiting(): boolean {
    return this.timer !== null;
  }

  /**
   * Arm the next attempt after its backoff delay. Returns false and arms
   * nothing when stopped, when an attempt is already armed, or at the
   * limit. Only the limit is announced, with the give-up line: the caller
   * announces the status itself, so this never sets one.
   */
  scheduleNext(): boolean {
    if (this.options.stopped() || this.timer !== null) return false;
    if (this.count >= MAX_RECONNECT_ATTEMPTS) {
      this.options.log(`Max reconnect attempts (${MAX_RECONNECT_ATTEMPTS}) reached.`);
      this.options.logger.warn(
        `[${this.options.name}] Max reconnect attempts (${MAX_RECONNECT_ATTEMPTS}) reached`,
      );
      return false;
    }

    const delay = Math.min(BASE_RECONNECT_DELAY_MS * 2 ** this.count, MAX_RECONNECT_DELAY_MS);
    this.options.log(
      `Scheduling reconnect attempt ${this.count + 1}/${MAX_RECONNECT_ATTEMPTS} in ${delay}ms...`,
    );
    this.count++;
    this.timer = setTimeout(() => {
      this.timer = null;
      // Through a promise, so an attempt that throws before it returns one
      // is logged like a rejection instead of escaping the timer.
      Promise.resolve()
        .then(() => this.options.attempt())
        .catch((err: unknown) => {
          this.options.logger.error(`[${this.options.name}] Reconnect failed:`, err);
        });
    }, delay);
    return true;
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
