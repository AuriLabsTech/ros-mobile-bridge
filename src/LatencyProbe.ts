// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * The idle latency probe's rules, for every transport that probes an idle
 * connection (ADR 0015 decision 5, `latencyProbeMs`). The transport supplies
 * one thing, how to send a single probe; this module owns when to send, how
 * long to wait, and when to give up.
 *
 * - Every `intervalMs` it asks the transport for one probe. A tick while a
 *   probe still waits sends nothing, so probes never pile up.
 * - Each probe waits {@link LATENCY_PROBE_TIMEOUT_MS}. An answer after that
 *   is ignored, and the transport's own wait is dropped through the cancel
 *   function it returned.
 * - An explicit refusal (the server answered "no") stops the probe for the
 *   rest of the connection at once: a server that refuses the probe will
 *   refuse every retry, so it costs one log line rather than one per
 *   interval.
 * - Silence stops it only after {@link LATENCY_PROBE_MISSES_TO_STOP} misses
 *   in a row. A filter that drops the probe silently looks the same as one
 *   slow answer (a Wi-Fi stall, a busy robot) to a single wait; three in a
 *   row tell them apart, and one answer starts the count again.
 *
 * Reporting the round trip is the transport's job: it already times every
 * matched answer, the probe's among them.
 */

/** How long one probe waits for its answer before it counts as a miss. */
export const LATENCY_PROBE_TIMEOUT_MS = 5_000;

/** Misses in a row, with no answer between them, that stop the probe. */
export const LATENCY_PROBE_MISSES_TO_STOP = 3;

/** One probe in flight. Calls after the first that settles it are ignored. */
export interface LatencyProbeAttempt {
  /** The answer came back. */
  answered(): void;
  /** The server answered with a refusal; `reason` goes in the log line. */
  refused(reason: string): void;
}

export interface LatencyProbeOptions {
  /** Time between probes in ms; `0` never probes. */
  intervalMs: number;
  /** Names the probe in the log line, for example `via /rosapi/get_time`. */
  label: string;
  /** Said in the log line when silence stopped the probe: its usual cause. */
  silenceHint?: string;
  /**
   * Send one probe. Returns a function that drops the transport's own wait
   * for it, or `null` when nothing could be sent on this tick (the link is
   * not ready), which counts as neither an answer nor a miss.
   */
  send(attempt: LatencyProbeAttempt): (() => void) | null;
  /** Writes one line to the client's log. */
  log(line: string): void;
}

/** The probe in flight; it is current while `this.waiting` holds it. */
interface Waiting {
  timer: ReturnType<typeof setTimeout> | null;
  cancel: () => void;
}

export class LatencyProbe {
  private interval: ReturnType<typeof setInterval> | null = null;
  private waiting: Waiting | null = null;
  private misses = 0;

  constructor(private readonly options: LatencyProbeOptions) {}

  /** Start probing a fresh connection; any earlier run is stopped first. */
  start(): void {
    this.stop();
    if (this.options.intervalMs === 0) return;
    this.interval = setInterval(() => this.tick(), this.options.intervalMs);
  }

  /**
   * Stop probing, without a log line. A probe still waiting is dropped and
   * counts as nothing: a closing connection says nothing about the server.
   */
  stop(): void {
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = null;
    }
    this.dropWaiting();
    this.misses = 0;
  }

  private tick(): void {
    if (this.waiting) return;
    const waiting: Waiting = { timer: null, cancel: () => {} };
    // An answer counts only while its probe is the one waiting: not after
    // its wait ran out, not after stop(), not twice.
    const settle = (): boolean => {
      if (this.waiting !== waiting) return false;
      if (waiting.timer) clearTimeout(waiting.timer);
      this.waiting = null;
      return true;
    };
    // Waiting before send(), so an answer or refusal the transport reports
    // from inside send() counts.
    this.waiting = waiting;
    const cancel = this.options.send({
      answered: () => {
        if (settle()) this.misses = 0;
      },
      refused: (reason) => {
        if (settle()) this.giveUp(`failed (${reason})`);
      },
    });
    if (cancel === null) {
      if (this.waiting === waiting) this.waiting = null;
      return;
    }
    // Settled inside send(): drop the transport's wait, start no timer.
    if (this.waiting !== waiting) {
      cancel();
      return;
    }
    waiting.cancel = cancel;
    waiting.timer = setTimeout(() => this.missed(waiting), LATENCY_PROBE_TIMEOUT_MS);
  }

  private missed(waiting: Waiting): void {
    if (this.waiting !== waiting) return;
    this.dropWaiting();
    this.misses++;
    if (this.misses < LATENCY_PROBE_MISSES_TO_STOP) return;
    const hint = this.options.silenceHint
      ? `, which usually means ${this.options.silenceHint}`
      : '';
    this.giveUp(
      `got no answer within ${LATENCY_PROBE_TIMEOUT_MS}ms ` +
        `${LATENCY_PROBE_MISSES_TO_STOP} times in a row${hint}`,
    );
  }

  private dropWaiting(): void {
    const waiting = this.waiting;
    if (!waiting) return;
    if (waiting.timer) clearTimeout(waiting.timer);
    this.waiting = null;
    waiting.cancel();
  }

  private giveUp(what: string): void {
    this.stop();
    this.options.log(
      `Latency probe ${this.options.label} ${what}; probe disabled for this connection.`,
    );
  }
}
