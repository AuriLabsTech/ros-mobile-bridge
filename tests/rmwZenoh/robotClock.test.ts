// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

import { describe, expect, it } from 'vitest';
import { clockSampleNs } from '../../src/rmwZenoh/robotClock';

function sample(
  header: [number, number],
  sec: number,
  nanosec: number,
  little: boolean,
): Uint8Array {
  const bytes = new Uint8Array(12);
  bytes[0] = header[0];
  bytes[1] = header[1];
  const view = new DataView(bytes.buffer);
  view.setInt32(4, sec, little);
  view.setUint32(8, nanosec, little);
  return bytes;
}

describe('clockSampleNs: a rosgraph_msgs/msg/Clock sample', () => {
  it('reads little endian CDR', () => {
    expect(clockSampleNs(sample([0, 1], 120, 500_000_000, true))).toBe(120_500_000_000);
  });

  it('reads big endian CDR', () => {
    expect(clockSampleNs(sample([0, 0], 120, 500_000_000, false))).toBe(120_500_000_000);
  });

  it('reads a view into a larger buffer at its own offset', () => {
    const inner = sample([0, 1], 7, 9, true);
    const outer = new Uint8Array(20);
    outer.set(inner, 5);
    expect(clockSampleNs(outer.subarray(5, 17))).toBe(7_000_000_009);
  });

  it('refuses a short sample, another encapsulation, or a time no clock holds', () => {
    expect(clockSampleNs(new Uint8Array(8))).toBeNull();
    expect(clockSampleNs(sample([0, 3], 1, 0, true))).toBeNull();
    expect(clockSampleNs(sample([0, 1], -1, 0, true))).toBeNull();
    expect(clockSampleNs(sample([0, 1], 1, 1_000_000_000, true))).toBeNull();
  });
});
