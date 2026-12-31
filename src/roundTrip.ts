// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * Timing one round trip for `ProtocolClientOptions.onLatency`, the same way
 * on every transport (internal, not exported).
 *
 * `Date.now()` follows the device's wall clock, which steps when the phone
 * syncs its time or the user sets it: a step back during a call gave a
 * negative sample. So a round trip is timed on the monotonic clock. A runtime
 * without one falls back to the wall clock, and a sample a step turned
 * negative is dropped there.
 */

import { steadyNowMs } from './robotTime';

/** Now, to pass to {@link roundTripMs} when the answer is in. */
export function roundTripStart(): number {
  return steadyNowMs();
}

/** Whole milliseconds since `startedAt`, or `null` when the clock was set back. */
export function roundTripMs(startedAt: number): number | null {
  const ms = Math.round(steadyNowMs() - startedAt);
  return ms < 0 ? null : ms;
}
