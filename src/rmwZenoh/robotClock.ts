// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * Robot time on Zenoh (ADR 0037 decision 4). Two estimates, and the graph
 * chooses between them per topic:
 *
 * - Wall time, from the source time rmw_zenoh attaches to every live sample
 *   (the publisher's system clock, which no router rewrites).
 * - Simulated time, from `/clock` samples, held as the Foxglove `time` op
 *   is: Zenoh carries no other sign of sim time, and the attachment is wall
 *   time even under `use_sim_time`. The library subscribes to nothing; the
 *   consumer's own `/clock` subscription feeds it.
 *
 * Which one a `ROBOT_NOW` on a topic gets is the clock the topic's
 * subscribers run on (`RosGraph.clockMode`): a node on sim time subscribes
 * to `/clock` itself. Subscribers that disagree leave it unresolvable.
 */

import { RobotTimeUnknownError } from '../errors';
import { EstimatedClock, holdsRobotNow, type DeviceClocks } from '../robotTime';
import type { RobotTimeStatus } from '../types';

export type ClockMode = 'sim' | 'wall' | 'mixed' | 'unknown';

/**
 * Nanoseconds in a `rosgraph_msgs/msg/Clock` sample (a lone
 * `builtin_interfaces/Time`: int32 sec, uint32 nanosec after the 4-byte CDR
 * header), or `null` when the bytes are not that.
 */
export function clockSampleNs(payload: Uint8Array): number | null {
  if (payload.byteLength < 12 || payload[0] !== 0 || (payload[1]! & ~1) !== 0) return null;
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const little = payload[1] === 1;
  const sec = view.getInt32(4, little);
  const nanosec = view.getUint32(8, little);
  if (sec < 0 || nanosec > 999_999_999) return null;
  return sec * 1_000_000_000 + nanosec;
}

export class ZenohRobotClock {
  private readonly wall: EstimatedClock;
  private readonly sim: EstimatedClock;
  /** Topics whose disagreeing subscribers a warning already named. */
  private readonly warnedMixed = new Set<string>();

  /**
   * @param mode the clock `topic`'s subscribers run on; with `null`, the
   * robot's as a whole (never `'mixed'`).
   */
  constructor(
    private readonly mode: (topic: string | null) => ClockMode,
    private readonly warn: (message: string) => void,
    clocks?: DeviceClocks,
  ) {
    this.wall = new EstimatedClock(clocks);
    this.sim = new EstimatedClock(clocks);
    this.setModes();
  }

  private setModes(): void {
    this.wall.setSimTime(false);
    this.sim.setSimTime(true);
  }

  /** A live sample's attachment source time, in Unix nanoseconds. */
  observeSourceTime(ns: number): void {
    this.wall.observeStamp(ns);
  }

  /** A live `/clock` sample's payload. */
  observeClockSample(payload: Uint8Array): void {
    const ns = clockSampleNs(payload);
    if (ns !== null) this.sim.observeTimeTick(ns);
  }

  /** Throws {@link RobotTimeUnknownError} when `data` holds `ROBOT_NOW` and it cannot be resolved for `topic` now. */
  check(topic: string, data: Record<string, unknown>): void {
    if (!holdsRobotNow(data)) return;
    const clock = this.clockFor(topic);
    if (!clock) throw new RobotTimeUnknownError();
    clock.check(data);
  }

  /** `data` with `ROBOT_NOW` filled for `topic`, `data` itself when it holds none, `null` when it can no longer be resolved. */
  stamp(topic: string, data: Record<string, unknown>): Record<string, unknown> | null {
    if (!holdsRobotNow(data)) return data;
    return this.clockFor(topic)?.stamp(data) ?? null;
  }

  status(): RobotTimeStatus {
    const mode = this.mode(null);
    if (mode === 'sim') return this.sim.status();
    if (mode === 'wall') return this.wall.status();
    return { source: 'unknown', simTime: null, sampleAgeMs: null };
  }

  /** The `/clock` feed ended: sim time is unknown until it starts again. */
  forgetSimTime(): void {
    this.sim.reset();
    this.sim.setSimTime(true);
  }

  reset(): void {
    this.wall.reset();
    this.sim.reset();
    this.setModes();
    this.warnedMixed.clear();
  }

  private clockFor(topic: string): EstimatedClock | null {
    const mode = this.mode(topic);
    if (mode === 'sim') return this.sim;
    if (mode === 'wall') return this.wall;
    if (mode === 'mixed' && !this.warnedMixed.has(topic)) {
      this.warnedMixed.add(topic);
      this.warn(
        `ROBOT_NOW on "${topic}" cannot be resolved: some of its subscribers run on ` +
          'simulated time (they subscribe to /clock) and some on wall time.',
      );
    }
    return null;
  }
}
