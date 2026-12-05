// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * The attachment rmw_zenoh puts on every PUT and every service query: the
 * publisher's sequence number, its source time in nanoseconds (both int64,
 * little-endian), a length byte of 16, then the publisher's 16-byte GID.
 * 33 bytes in all, on Humble and Jazzy alike (research 2026-10-09 and
 * 2026-10-20; `rmw_publisher_data.cpp` writes it).
 */

export interface RmwAttachment {
  /** Starts at 1 for each publisher, one more per message. */
  sequence: bigint;
  /** The publisher's system time when it published, in Unix nanoseconds. */
  sourceTimeNs: bigint;
  /** 16 bytes naming the publisher. */
  gid: Uint8Array;
}

const GID_LENGTH = 16;
const LENGTH = 8 + 8 + 1 + GID_LENGTH;

export function encodeAttachment(a: RmwAttachment): Uint8Array {
  if (a.gid.byteLength !== GID_LENGTH) {
    throw new RangeError(`a GID is ${GID_LENGTH} bytes, not ${a.gid.byteLength}`);
  }
  const bytes = new Uint8Array(LENGTH);
  const view = new DataView(bytes.buffer);
  view.setBigInt64(0, a.sequence, true);
  view.setBigInt64(8, a.sourceTimeNs, true);
  bytes[16] = GID_LENGTH;
  bytes.set(a.gid, 17);
  return bytes;
}

/** The attachment in `bytes`, or `null` when they are not its layout. */
export function readAttachment(bytes: Uint8Array): RmwAttachment | null {
  if (bytes.byteLength !== LENGTH || bytes[16] !== GID_LENGTH) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    sequence: view.getBigInt64(0, true),
    sourceTimeNs: view.getBigInt64(8, true),
    gid: bytes.slice(17),
  };
}
