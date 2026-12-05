// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

import { describe, expect, it } from 'vitest';
import { encodeAttachment, readAttachment } from '../../src/rmwZenoh/attachment';

const GID = Uint8Array.from({ length: 16 }, (_, i) => 0xa0 + i);

describe('rmw_zenoh attachment', () => {
  it('is 33 bytes: sequence number and source time as int64 LE, 16, then the GID', () => {
    const bytes = encodeAttachment({ sequence: 2n, sourceTimeNs: 0x0102030405060708n, gid: GID });
    expect(bytes.byteLength).toBe(33);
    expect(Array.from(bytes.subarray(0, 8))).toEqual([2, 0, 0, 0, 0, 0, 0, 0]);
    expect(Array.from(bytes.subarray(8, 16))).toEqual([8, 7, 6, 5, 4, 3, 2, 1]);
    expect(bytes[16]).toBe(16);
    expect(Array.from(bytes.subarray(17))).toEqual(Array.from(GID));
  });

  // The bytes a robot's talker sent on /chatter (research 2026-10-20, 2c):
  // sequence 28, a Jazzy source time, a 16-byte GID.
  it('reads back what it writes', () => {
    const written = { sequence: 28n, sourceTimeNs: 1_760_000_000_123_456_789n, gid: GID };
    expect(readAttachment(encodeAttachment(written))).toEqual(written);
  });

  it('reads null from anything that is not the 33-byte layout', () => {
    expect(readAttachment(new Uint8Array(32))).toBeNull();
    const wrongLength = encodeAttachment({ sequence: 1n, sourceTimeNs: 1n, gid: GID });
    wrongLength[16] = 8;
    expect(readAttachment(wrongLength)).toBeNull();
  });

  it('refuses a GID that is not 16 bytes', () => {
    expect(() =>
      encodeAttachment({ sequence: 1n, sourceTimeNs: 1n, gid: new Uint8Array(8) }),
    ).toThrow(RangeError);
  });
});
