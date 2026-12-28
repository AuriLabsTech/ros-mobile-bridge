// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * The robot clock (ADR 0037): everything the library knows about the robot's
 * time, behind one interface each client calls. A client checks a message at
 * `publish()` (`check`, which throws by name when the placeholder cannot be
 * resolved), fills it when the frame leaves (`stamp`), and reports `status`.
 *
 * Two adapters. `BridgeStampedClock` is for a transport whose bridge fills the
 * stamp itself (rosbridge's `"now"`). The estimating clock, for transports
 * that only carry server timestamps (Foxglove, Zenoh), lives beside it.
 */

import { RobotTimeUnknownError } from './errors';
import type { RobotTimeStatus } from './types';

/**
 * Put this in any `builtin_interfaces/msg/Time` field of a message you pass to
 * `publish()` to have it stamped with the robot's time, typically
 * `header.stamp`. Each transport resolves it: rosbridge has its bridge stamp
 * the field on arrival, Foxglove fills it from the library's estimate of
 * robot time. When robot time is not known, `publish()` throws
 * {@link RobotTimeUnknownError} and sends nothing; check
 * `IProtocolClient.getRobotTimeStatus()` first to choose a fallback yourself.
 *
 * It is matched by value, not by identity, so a message copied through a
 * state store or JSON still resolves. Its `nanosec` is above 999,999,999,
 * which no real time can hold.
 *
 * Only `publish()` resolves it. `callService()` and `sendActionGoal()` throw
 * a `TypeError` when the request or goal holds it, rather than send an
 * invalid time.
 *
 * @example
 * ```ts
 * client.publish('/servo/twist', 'geometry_msgs/msg/TwistStamped', {
 *   header: { stamp: ROBOT_NOW, frame_id: 'base_link' },
 *   twist: { linear: { x: 0.1, y: 0, z: 0 }, angular: { x: 0, y: 0, z: 0 } },
 * });
 * ```
 */
export const ROBOT_NOW: Readonly<{
  /** `0`. Only the pair together means "the robot's time now". */
  sec: number;
  /** `4294967295`, above any real `nanosec` (at most 999,999,999). */
  nanosec: number;
}> = Object.freeze({
  sec: 0,
  nanosec: 0xffffffff,
});

function isPlaceholder(value: object): boolean {
  const v = value as { sec?: unknown; nanosec?: unknown };
  return (
    v.nanosec === ROBOT_NOW.nanosec && v.sec === ROBOT_NOW.sec && Object.keys(value).length === 2
  );
}

/**
 * Copy of `value` with every placeholder replaced by `fill()`, or `value`
 * itself when it holds none. Only the path to a placeholder is copied.
 */
function replacePlaceholders(value: unknown, fill: () => unknown): unknown {
  if (value === null || typeof value !== 'object' || ArrayBuffer.isView(value)) return value;
  if (isPlaceholder(value)) return fill();
  if (Array.isArray(value)) return replaceInArray(value as unknown[], fill);
  return replaceInRecord(value as Record<string, unknown>, fill);
}

function replaceInArray(value: unknown[], fill: () => unknown): unknown[] {
  let out: unknown[] | null = null;
  for (let i = 0; i < value.length; i++) {
    const next = replacePlaceholders(value[i], fill);
    if (next !== value[i]) {
      out ??= value.slice();
      out[i] = next;
    }
  }
  return out ?? value;
}

function replaceInRecord(
  value: Record<string, unknown>,
  fill: () => unknown,
): Record<string, unknown> {
  let out: Record<string, unknown> | null = null;
  for (const key of Object.keys(value)) {
    const next = replacePlaceholders(value[key], fill);
    if (next !== value[key]) {
      out ??= { ...value };
      out[key] = next;
    }
  }
  return out ?? value;
}

/** Whether `data` holds the placeholder anywhere. */
export function holdsRobotNow(data: Record<string, unknown>): boolean {
  let found = false;
  replacePlaceholders(data, () => {
    found = true;
    return null;
  });
  return found;
}

/**
 * Throws a `TypeError` when `data` holds the placeholder: only `publish()`
 * resolves it, and anywhere else it would reach the robot as an invalid time.
 */
export function refuseRobotNow(data: Record<string, unknown>, method: string): void {
  if (!holdsRobotNow(data)) return;
  throw new TypeError(
    `ROBOT_NOW is resolved only by publish(); ${method}() would send it to the robot as an ` +
      'invalid time. Put a real time in that field.',
  );
}

/** The interface every client calls; one adapter per kind of transport. */
export interface RobotClock {
  /** Throws {@link RobotTimeUnknownError} when `data` holds the placeholder and it cannot be resolved now. */
  check(data: Record<string, unknown>): void;
  /**
   * `data` with every placeholder filled, `data` itself when it holds none,
   * or `null` when it holds one and robot time is no longer known.
   */
  stamp(data: Record<string, unknown>): Record<string, unknown> | null;
  status(): RobotTimeStatus;
}

/**
 * This device's two clocks. `monotonicMs` never steps (`performance.now()`);
 * `null` where the runtime has none, and then robot time stays unknown rather
 * than run on a clock that steps. `wallMs` is `Date.now()`, used only to
 * notice that the monotonic clock stopped while the device slept.
 */
export interface DeviceClocks {
  monotonicMs: (() => number) | null;
  wallMs: () => number;
}

/** This device's clock that never steps, or `null` where the runtime has none. */
export function monotonicClock(): (() => number) | null {
  const perf = (globalThis as { performance?: { now?: () => number } }).performance;
  return perf && typeof perf.now === 'function' ? () => perf.now!() : null;
}

/**
 * Now, for measuring how long something took. Follows {@link monotonicClock},
 * or the wall clock in a runtime without one: that one steps when the device
 * syncs its time.
 */
export function steadyNowMs(): number {
  return (monotonicClock() ?? Date.now)();
}

function defaultDeviceClocks(): DeviceClocks {
  return { monotonicMs: monotonicClock(), wallMs: () => Date.now() };
}

/** No frame for this long: unknown (ADR 0028's silence rule, one rule in the library). */
const SILENCE_MS = 10_000;
/** The offset is the best of the frames seen this recently. */
const WINDOW_MS = 10_000;
/**
 * A frame whose offset differs from the estimate by more than this is a clock
 * step or an old replay, not link delay; so is a wall-versus-monotonic gap
 * this large (the device slept, or its wall clock was set).
 */
const STEP_MS = 1_000;
/**
 * Consistent frames must arrive over at least this long to set or lower the
 * estimate. Latched replays and frames held up by a stall arrive in a burst;
 * live traffic and a real clock step keep arriving.
 */
const CONFIRM_MS = 1_000;

interface Sample {
  mono: number;
  wall: number;
  /** Robot time minus this device's monotonic time at arrival, in ms. */
  offset: number;
}

/**
 * Consistent frames in arrival order, kept as a sliding-window maximum: the
 * offsets fall from front to back, so the front is the best and the back is
 * the newest frame. A frame never rescans the window: it pops the frames it
 * beats and drops the ones older than the window.
 */
interface Run {
  /** Arrival of the run's first frame. */
  since: number;
  samples: Sample[];
}

function newRun(sample: Sample): Run {
  return { since: sample.mono, samples: [sample] };
}

function pushToRun(run: Run, sample: Sample): void {
  const s = run.samples;
  while (s.length > 0 && s[s.length - 1]!.offset <= sample.offset) s.pop();
  s.push(sample);
}

type RosTime = { sec: number; nanosec: number };

function timeFromMs(ms: number): RosTime {
  let sec = Math.floor(ms / 1000);
  let nanosec = Math.round((ms - sec * 1000) * 1_000_000);
  if (nanosec >= 1_000_000_000) {
    sec += 1;
    nanosec -= 1_000_000_000;
  }
  return { sec, nanosec };
}

function timeFromNs(ns: number): RosTime {
  const sec = Math.floor(ns / 1_000_000_000);
  return { sec, nanosec: ns - sec * 1_000_000_000 };
}

/**
 * Robot time estimated from timestamps the server already sends (ADR 0037
 * and its 2026-12-02 staleness amendment). The client feeds it every server
 * frame stamp (`observeStamp`), every `time` op (`observeTimeTick`), the
 * server's clock mode (`setSimTime`), and `reset()` on disconnect.
 *
 * Wall time: each frame gives robot time minus this device's monotonic time,
 * lower than the truth by that frame's one-way delay. The estimate is the
 * highest of the last WINDOW_MS, so it trails robot time by the fastest delay
 * seen, never leads it. It runs on between frames and is known while:
 * consistent frames back it that arrived over at least CONFIRM_MS (a burst
 * may be latched replays with old stamps), the newest is under SILENCE_MS
 * old, and the device's wall clock moved with its monotonic clock since then
 * (it did not sleep). A frame far above the estimate is a forward step:
 * taken, unknown until frames over CONFIRM_MS confirm it. A frame far below
 * is a backward step, an old replay, or a frame held up by a stall: unknown
 * until low frames over CONFIRM_MS show a step (relearnt) or a frame matching
 * the estimate shows it was not (ignored).
 *
 * Simulated time: the last `time` tick, held, never extrapolated, with no age
 * limit while connected; frames are ignored. An earlier tick replaces it.
 */
export class EstimatedClock implements RobotClock {
  private simTime: boolean | null = null;
  /** The frames the estimate stands on. */
  private run: Run | null = null;
  /** Frames far below the estimate, waiting to show a step or not. */
  private suspect: Run | null = null;
  private tick: { ns: number; mono: number | null } | null = null;

  constructor(private readonly clocks: DeviceClocks = defaultDeviceClocks()) {}

  setSimTime(simTime: boolean): void {
    this.simTime = simTime;
  }

  observeTimeTick(stampNs: number): void {
    this.tick = { ns: stampNs, mono: this.clocks.monotonicMs?.() ?? null };
  }

  observeStamp(stampNs: number): void {
    const mono = this.clocks.monotonicMs;
    if (this.simTime === true || mono === null || stampNs === 0) return;
    const m = mono();
    const sample: Sample = { mono: m, wall: this.clocks.wallMs(), offset: stampNs / 1e6 - m };

    const run = this.run;
    if (run === null || !this.fresh(m, sample.wall)) {
      this.run = newRun(sample);
      this.suspect = null;
      return;
    }
    // `fresh` held, so the newest frame is inside the window and survives.
    while (run.samples[0]!.mono < m - WINDOW_MS) run.samples.shift();
    const best = run.samples[0]!.offset;
    if (sample.offset > best + STEP_MS) {
      this.run = newRun(sample);
      this.suspect = null;
    } else if (sample.offset < best - STEP_MS) {
      this.observeLow(sample);
    } else {
      pushToRun(run, sample);
      this.suspect = null;
    }
  }

  /** A frame far below the estimate: a step once low frames last CONFIRM_MS. */
  private observeLow(sample: Sample): void {
    const low = this.suspect;
    const last = low?.samples[low.samples.length - 1];
    if (!low || !last || Math.abs(sample.offset - last.offset) > STEP_MS) {
      this.suspect = newRun(sample);
      return;
    }
    pushToRun(low, sample);
    if (sample.mono - low.since >= CONFIRM_MS) {
      this.run = low;
      this.suspect = null;
    }
  }

  reset(): void {
    this.simTime = null;
    this.run = null;
    this.suspect = null;
    this.tick = null;
  }

  check(data: Record<string, unknown>): void {
    if (holdsRobotNow(data) && this.current() === null) throw new RobotTimeUnknownError();
  }

  stamp(data: Record<string, unknown>): Record<string, unknown> | null {
    let value: RosTime | null | undefined;
    const out = replacePlaceholders(data, () => {
      if (value === undefined) value = this.current();
      return value ? { ...value } : null;
    }) as Record<string, unknown>;
    return value === null ? null : out;
  }

  status(): RobotTimeStatus {
    const known = this.current() !== null;
    const mono = this.clocks.monotonicMs?.() ?? null;
    let at: number | null = null;
    if (this.simTime === true) at = this.tick?.mono ?? null;
    else if (known) at = this.newest()!.mono;
    return {
      source: known ? 'estimate' : 'unknown',
      simTime: this.simTime,
      sampleAgeMs: known && at !== null && mono !== null ? mono - at : null,
    };
  }

  /** Robot time now, or `null` when unknown. */
  private current(): RosTime | null {
    if (this.simTime === true) return this.tick ? timeFromNs(this.tick.ns) : null;
    const mono = this.clocks.monotonicMs;
    const run = this.run;
    const newest = this.newest();
    if (mono === null || run === null || newest === null || this.suspect !== null) return null;
    if (newest.mono - run.since < CONFIRM_MS) return null;
    const m = mono();
    if (!this.fresh(m, this.clocks.wallMs())) return null;
    return timeFromMs(m + run.samples[0]!.offset);
  }

  private newest(): Sample | null {
    const s = this.run?.samples;
    return s && s.length > 0 ? s[s.length - 1]! : null;
  }

  /** The newest frame is recent, and this device has not slept since it. */
  private fresh(mono: number, wall: number): boolean {
    const newest = this.newest();
    if (!newest) return false;
    const age = mono - newest.mono;
    return age >= 0 && age <= SILENCE_MS && Math.abs(wall - newest.wall - age) <= STEP_MS;
  }
}

/** The bridge stamps the field on arrival: rosbridge's `"now"`. */
export class BridgeStampedClock implements RobotClock {
  check(_data: Record<string, unknown>): void {
    // The bridge always has a clock.
  }

  stamp(data: Record<string, unknown>): Record<string, unknown> {
    return replacePlaceholders(data, () => 'now') as Record<string, unknown>;
  }

  status(): RobotTimeStatus {
    return { source: 'bridge', simTime: null, sampleAgeMs: null };
  }
}
