// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

import { vi } from 'vitest';

/**
 * Let `ms` pass on both of the device's clocks while no timer runs, as in a
 * paused app. Needs fake timers. Undo it with `vi.unstubAllGlobals()` before
 * `vi.useRealTimers()`.
 *
 * `vi.setSystemTime()` alone is another event: it moves only the wall clock,
 * as a phone does when it syncs its time.
 */
export function passWithoutTimers(ms: number): void {
  vi.setSystemTime(Date.now() + ms);
  const clock = globalThis.performance;
  vi.stubGlobal('performance', { now: () => clock.now() + ms });
}
