// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * Robot time on Zenoh (ADR 0037 decision 4). Two estimates, and the graph
 * chooses between them for the whole robot:
 *
 * - Wall time, from the source time rmw_zenoh attaches to every live sample
 *   (the publisher's system clock, which no router rewrites).
 * - Simulated time, from `/clock` samples, held as the Foxglove `time` op
 *   is: Zenoh carries no other sign of sim time, and the attachment is wall
 *   time even under `use_sim_time`. The library subscribes to nothing; the
 *   consumer's own `/clock` subscription feeds it.
 *
 * Which one a `ROBOT_NOW` gets is the clock the robot runs on
 * (`RosGraph.clockMode`): a node on sim time subscribes to `/clock` itself,
 * and any one such node puts every topic on sim time.
 */

import { RobotTimeUnknownError } from '../errors';
import { EstimatedClock, holdsRobotNow, type DeviceClocks } from '../robotTime';
import type { RobotTimeStatus } from '../types';

export type ClockMode = 'sim' | 'wall' | 'unknown';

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
  /** The log already said, on this link, that the robot runs on sim time. */
  private toldSim = false;

  /**
   * @param mode the clock the robot runs on.
   * @param log receives the one line saying the robot runs on sim time.
   */
  constructor(
    private readonly mode: () => ClockMode,
    private readonly log: (message: string) => void,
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

  /** The graph changed: say once per link when the robot turns out to run on sim time. */
  graphChanged(): void {
    if (this.toldSim || this.mode() !== 'sim') return;
    this.toldSim = true;
    this.log(
      'The robot runs on simulated time (a robot node subscribes to /clock): ' +
        'ROBOT_NOW is filled from /clock samples, so subscribe to /clock to use it.',
    );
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

  /** Throws {@link RobotTimeUnknownError} when `data` holds `ROBOT_NOW` and it cannot be resolved now. */
  check(data: Record<string, unknown>): void {
    if (!holdsRobotNow(data)) return;
    const clock = this.clock();
    if (!clock) throw new RobotTimeUnknownError();
    clock.check(data);
  }

  /** `data` with `ROBOT_NOW` filled, `data` itself when it holds none, `null` when it can no longer be resolved. */
  stamp(data: Record<string, unknown>): Record<string, unknown> | null {
    if (!holdsRobotNow(data)) return data;
    return this.clock()?.stamp(data) ?? null;
  }

  status(): RobotTimeStatus {
    return this.clock()?.status() ?? { source: 'unknown', simTime: null, sampleAgeMs: null };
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
    this.toldSim = false;
  }

  private clock(): EstimatedClock | null {
    const mode = this.mode();
    if (mode === 'sim') return this.sim;
    return mode === 'wall' ? this.wall : null;
  }
}
