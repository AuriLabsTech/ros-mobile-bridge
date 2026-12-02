// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * The robot clock (ADR 0037): the one module that resolves `ROBOT_NOW`.
 * Two adapters: the bridge stamps (rosbridge), or the client estimates from
 * server timestamps it already receives (Foxglove; Zenoh later).
 */

import { describe, it, expect } from 'vitest';
import { ROBOT_NOW, RobotTimeUnknownError } from '../src';
import { BridgeStampedClock, EstimatedClock } from '../src/robotTime';

describe('ROBOT_NOW', () => {
  it('is a frozen value no real time can hold (nanosec above 999,999,999)', () => {
    expect(Object.isFrozen(ROBOT_NOW)).toBe(true);
    expect(ROBOT_NOW.nanosec).toBeGreaterThan(999_999_999);
  });
});

describe('BridgeStampedClock (rosbridge)', () => {
  const clock = new BridgeStampedClock();

  it('sends the placeholder as "now" at the root header, nested, and inside arrays', () => {
    const msg = {
      header: { stamp: ROBOT_NOW, frame_id: 'base_link' },
      goal: { target: { header: { stamp: ROBOT_NOW } } },
      points: [{ time: ROBOT_NOW }, { time: { sec: 5, nanosec: 7 } }],
    };
    expect(clock.stamp(msg)).toEqual({
      header: { stamp: 'now', frame_id: 'base_link' },
      goal: { target: { header: { stamp: 'now' } } },
      points: [{ time: 'now' }, { time: { sec: 5, nanosec: 7 } }],
    });
  });

  it('matches by value, so a JSON copy of the message still resolves', () => {
    const copied = JSON.parse(JSON.stringify({ header: { stamp: ROBOT_NOW } })) as Record<
      string,
      unknown
    >;
    expect(clock.stamp(copied)).toEqual({ header: { stamp: 'now' } });
  });

  it("leaves the caller's message unchanged", () => {
    const msg = { header: { stamp: ROBOT_NOW }, other: { a: 1 } };
    const out = clock.stamp(msg);
    expect(msg.header.stamp).toBe(ROBOT_NOW);
    expect(out).not.toBe(msg);
  });

  it('returns the same object when there is no placeholder', () => {
    const msg = { header: { stamp: { sec: 1, nanosec: 2 } }, data: new Uint8Array([1, 2]) };
    expect(clock.stamp(msg)).toBe(msg);
  });

  it('never refuses: the bridge always has a clock', () => {
    expect(() => clock.check({ header: { stamp: ROBOT_NOW } })).not.toThrow();
    expect(clock.status()).toEqual({ source: 'bridge', simTime: null, sampleAgeMs: null });
  });
});

describe('EstimatedClock (Foxglove)', () => {
  /** This device's two clocks, moved by hand. */
  function fakeClocks(): { mono: number; wall: number; advance(ms: number): void } {
    const c = {
      mono: 1_000,
      wall: 1_700_000_000_000,
      advance(ms: number) {
        c.mono += ms;
        c.wall += ms;
      },
    };
    return c;
  }
  function make(c: ReturnType<typeof fakeClocks>): EstimatedClock {
    return new EstimatedClock({ monotonicMs: () => c.mono, wallMs: () => c.wall });
  }
  // Robot time is 50 s past this epoch; a frame stamped now arrives 20 ms later.
  const ROBOT_EPOCH_MS = 1_800_000_000_000;
  const msg = { header: { stamp: ROBOT_NOW } };
  /** A frame the robot stamped `delayMs` before it arrived. */
  function frame(clock: EstimatedClock, c: ReturnType<typeof fakeClocks>, delayMs = 20): void {
    clock.observeStamp((ROBOT_EPOCH_MS + c.mono - delayMs) * 1_000_000);
  }
  function stampedMs(clock: EstimatedClock): number {
    const out = clock.stamp(msg) as { header: { stamp: { sec: number; nanosec: number } } };
    return out.header.stamp.sec * 1000 + out.header.stamp.nanosec / 1_000_000;
  }
  /** Two consistent frames a second apart: the least that makes an estimate. */
  function warm(clock: EstimatedClock, c: ReturnType<typeof fakeClocks>): void {
    frame(clock, c);
    c.advance(1_000);
    frame(clock, c);
  }
  /** A latched replay: stamped when it was published, an hour ago. */
  function replay(clock: EstimatedClock): void {
    clock.observeStamp((ROBOT_EPOCH_MS - 3_600_000) * 1_000_000);
  }

  it('is unknown before any frame, and check() throws by name', () => {
    const c = fakeClocks();
    const clock = make(c);
    expect(clock.status()).toEqual({ source: 'unknown', simTime: null, sampleAgeMs: null });
    expect(() => clock.check(msg)).toThrow(RobotTimeUnknownError);
    expect(clock.stamp(msg)).toBeNull();
  });

  it('check() passes a message without the placeholder even when unknown', () => {
    const clock = make(fakeClocks());
    const plain = { header: { stamp: { sec: 1, nanosec: 0 } } };
    expect(() => clock.check(plain)).not.toThrow();
    expect(clock.stamp(plain)).toBe(plain);
  });

  it('needs consistent frames arriving 1 s apart: a burst may be latched replays with old stamps', () => {
    const c = fakeClocks();
    const clock = make(c);
    frame(clock, c);
    expect(clock.status().source).toBe('unknown');
    c.advance(999);
    frame(clock, c);
    expect(clock.status().source).toBe('unknown');
    c.advance(1);
    frame(clock, c);
    expect(clock.status().source).toBe('estimate');
  });

  it('two replays arriving together at connect are not an estimate, and live frames then are', () => {
    const c = fakeClocks();
    const clock = make(c);
    replay(clock);
    c.advance(1);
    replay(clock);
    expect(clock.status().source).toBe('unknown');
    c.advance(100);
    warm(clock, c);
    expect(stampedMs(clock)).toBeCloseTo(ROBOT_EPOCH_MS + c.mono - 20, 3);
  });

  it('fills the stamp behind robot time by the fastest delay seen, never ahead', () => {
    const c = fakeClocks();
    const clock = make(c);
    frame(clock, c, 40);
    c.advance(500);
    frame(clock, c, 15);
    c.advance(500);
    frame(clock, c, 60);
    c.advance(500);
    // Robot time now is ROBOT_EPOCH_MS + c.mono; the best frame was 15 ms late.
    expect(stampedMs(clock)).toBeCloseTo(ROBOT_EPOCH_MS + c.mono - 15, 3);
  });

  it('holds between frames and reports the sample age, then turns unknown after 10 s of silence', () => {
    const c = fakeClocks();
    const clock = make(c);
    warm(clock, c);
    c.advance(9_000);
    expect(clock.status()).toEqual({ source: 'estimate', simTime: null, sampleAgeMs: 9_000 });
    expect(stampedMs(clock)).toBeCloseTo(ROBOT_EPOCH_MS + c.mono - 20, 3);
    c.advance(1_001);
    expect(clock.status().source).toBe('unknown');
  });

  it('turns unknown when this device slept: wall time moved, the monotonic clock did not', () => {
    const c = fakeClocks();
    const clock = make(c);
    warm(clock, c);
    c.wall += 600_000; // ten minutes asleep; the monotonic clock stopped
    c.mono += 50;
    expect(clock.status().source).toBe('unknown');
    expect(clock.stamp(msg)).toBeNull();
  });

  it('a robot clock stepped back does not leave the estimate ahead: it relearns once the step lasts 1 s', () => {
    const c = fakeClocks();
    const clock = make(c);
    warm(clock, c);
    // The robot's clock steps back 30 s; its frames now read 30 s earlier.
    const stepped = (): void =>
      clock.observeStamp((ROBOT_EPOCH_MS - 30_000 + c.mono - 20) * 1_000_000);
    c.advance(100);
    stepped();
    expect(clock.status().source).toBe('unknown');
    c.advance(100);
    stepped();
    expect(clock.status().source).toBe('unknown');
    c.advance(900);
    stepped();
    expect(stampedMs(clock)).toBeCloseTo(ROBOT_EPOCH_MS - 30_000 + c.mono - 20, 3);
  });

  it('a robot clock stepped forward is taken at once, known once it lasts 1 s', () => {
    const c = fakeClocks();
    const clock = make(c);
    warm(clock, c);
    const stepped = (): void =>
      clock.observeStamp((ROBOT_EPOCH_MS + 600_000 + c.mono - 20) * 1_000_000);
    c.advance(100);
    stepped();
    c.advance(100);
    stepped();
    expect(clock.status().source).toBe('unknown');
    c.advance(900);
    stepped();
    expect(stampedMs(clock)).toBeCloseTo(ROBOT_EPOCH_MS + 600_000 + c.mono - 20, 3);
  });

  it('an old latched replay mid-session reads unknown until the next fresh frame, then the estimate is as before', () => {
    // One low frame cannot be told from a robot clock stepped back, and
    // holding the old estimate through a step would stamp ahead of robot time.
    const c = fakeClocks();
    const clock = make(c);
    warm(clock, c);
    replay(clock);
    expect(clock.status().source).toBe('unknown');
    c.advance(100);
    frame(clock, c, 30);
    expect(stampedMs(clock)).toBeCloseTo(ROBOT_EPOCH_MS + c.mono - 20, 3);
  });

  it('a burst of replays mid-session is not taken as a step: the estimate comes back with the next fresh frame', () => {
    const c = fakeClocks();
    const clock = make(c);
    warm(clock, c);
    replay(clock);
    c.advance(1);
    replay(clock);
    c.advance(1);
    replay(clock);
    expect(clock.status().source).toBe('unknown');
    c.advance(100);
    frame(clock, c, 30);
    expect(stampedMs(clock)).toBeCloseTo(ROBOT_EPOCH_MS + c.mono - 20, 3);
  });

  it('a frame held 1.5 s by a stall on a 1 Hz topic reads unknown, and the next on-time frame restores the estimate', () => {
    const c = fakeClocks();
    const clock = make(c);
    warm(clock, c);
    c.advance(1_000);
    frame(clock, c, 1_500);
    expect(clock.status().source).toBe('unknown');
    c.advance(1_000);
    frame(clock, c);
    expect(stampedMs(clock)).toBeCloseTo(ROBOT_EPOCH_MS + c.mono - 20, 3);
  });

  it('a late frame on a slow topic leaves robot time unknown until the next on-time frame, not just a second', () => {
    const c = fakeClocks();
    const clock = make(c);
    warm(clock, c);
    c.advance(1_000);
    frame(clock, c, 1_500);
    c.advance(4_000);
    expect(clock.status().source).toBe('unknown');
    c.advance(1_000);
    frame(clock, c);
    expect(clock.status().source).toBe('estimate');
  });

  it('costs about the same per frame at 400 frames/s as at 4 (the window is not rescanned)', () => {
    const run = (gapMs: number): number => {
      const c = fakeClocks();
      const clock = make(c);
      const t0 = performance.now();
      for (let i = 0; i < 8_000; i++) {
        // Jitter so the offsets are not all equal.
        frame(clock, c, 20 + (i % 7));
        c.advance(gapMs);
      }
      return performance.now() - t0;
    };
    run(2.5); // warm the JIT
    const sparse = run(2_500); // about 4 frames in the 10 s window
    const dense = run(2.5); // about 4,000 frames in the window
    expect(dense).toBeLessThan(sparse * 5 + 5);
  });

  it('forgets everything on reset (a disconnect)', () => {
    const c = fakeClocks();
    const clock = make(c);
    warm(clock, c);
    clock.reset();
    expect(clock.status()).toEqual({ source: 'unknown', simTime: null, sampleAgeMs: null });
  });

  it('is unknown on a runtime with no monotonic clock, rather than trust the wall clock', () => {
    const clock = new EstimatedClock({ monotonicMs: null, wallMs: () => 0 });
    clock.observeStamp(1e18);
    clock.observeStamp(1e18 + 1e8);
    expect(clock.status().source).toBe('unknown');
  });

  describe('under simulated time', () => {
    it('uses the last time tick, held, not extrapolated, with no age limit, and ignores frames', () => {
      const c = fakeClocks();
      const clock = make(c);
      clock.setSimTime(true);
      expect(clock.status()).toEqual({ source: 'unknown', simTime: true, sampleAgeMs: null });
      frame(clock, c);
      frame(clock, c);
      expect(clock.status().source).toBe('unknown');
      clock.observeTimeTick(42_500_000_000); // 42.5 s of sim time
      c.advance(60_000); // the simulation paused for a minute
      expect(clock.status()).toEqual({ source: 'estimate', simTime: true, sampleAgeMs: 60_000 });
      expect(clock.stamp(msg)).toEqual({ header: { stamp: { sec: 42, nanosec: 500_000_000 } } });
    });

    it('an earlier tick replaces the held one (the simulation was reset)', () => {
      const clock = make(fakeClocks());
      clock.setSimTime(true);
      clock.observeTimeTick(90_000_000_000);
      clock.observeTimeTick(3_000_000_000);
      expect(clock.stamp(msg)).toEqual({ header: { stamp: { sec: 3, nanosec: 0 } } });
    });

    it('reports simTime false when the server says wall time', () => {
      const clock = make(fakeClocks());
      clock.setSimTime(false);
      expect(clock.status().simTime).toBe(false);
    });
  });
});

describe('RobotTimeUnknownError', () => {
  it('is a named error', () => {
    const err = new RobotTimeUnknownError();
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe('RobotTimeUnknownError');
  });
});
