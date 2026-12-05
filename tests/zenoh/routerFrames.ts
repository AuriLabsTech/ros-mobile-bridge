// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * Router-side Zenoh bytes for unit tests, written by hand from the layouts in
 * `src/zenoh/transport.ts` and `src/zenoh/network.ts`. Shared by the session
 * tests and the ZenohClient tests.
 */

import { ByteWriter } from '../../src/zenoh/codec';

export const hex = (u: Uint8Array): string =>
  Array.from(u, (b) => b.toString(16).padStart(2, '0')).join('');
export const fromHex = (s: string): Uint8Array =>
  new Uint8Array((s.replace(/\s+/g, '').match(/../g) ?? []).map((b) => parseInt(b, 16)));
export const concat = (...parts: Uint8Array[]): Uint8Array => {
  const w = new ByteWriter(64);
  for (const p of parts) w.raw(p);
  return w.finish().slice();
};
export const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);

export const ROUTER_ZID = '25a1b64d49bc0428e79421ed9175d2db';
export const COOKIE = 'c0ffee';

/** InitAck, version 9, router, 16-byte zid. With `batch`, the S flag and 32/32 resolution. */
export function initAck(opts: { batch?: number; version?: number } = {}): Uint8Array {
  const w = new ByteWriter(64).u8(opts.batch === undefined ? 0x21 : 0x61);
  w.u8(opts.version ?? 0x09)
    .u8(0xf0)
    .raw(fromHex(ROUTER_ZID));
  if (opts.batch !== undefined)
    w.u8(0x0a)
      .u8(opts.batch & 0xff)
      .u8(opts.batch >> 8);
  return w.bytes(fromHex(COOKIE)).finish().slice();
}

/** OpenAck with the lease in seconds (T set) or milliseconds. */
export function openAck(lease: number, inSeconds = true): Uint8Array {
  return new ByteWriter(16)
    .u8(0x22 | (inSeconds ? 0x40 : 0))
    .vle(lease)
    .vle(0)
    .finish()
    .slice();
}

/** A router CLOSE (session-wide) with `reason`. */
export function routerClose(reason: number): Uint8Array {
  return new ByteWriter(4)
    .u8(0x03 | 0x20)
    .u8(reason)
    .finish()
    .slice();
}

export function frame(reliable: boolean, sn: number, ...messages: Uint8Array[]): Uint8Array {
  return concat(
    new ByteWriter(8)
      .u8(reliable ? 0x25 : 0x05)
      .vle(sn)
      .finish(),
    ...messages,
  );
}

export function fragment(
  reliable: boolean,
  sn: number,
  more: boolean,
  chunk: Uint8Array,
  marker?: 'first' | 'drop',
): Uint8Array {
  const h = 0x06 | (reliable ? 0x20 : 0) | (more ? 0x40 : 0) | (marker ? 0x80 : 0);
  const w = new ByteWriter(8 + chunk.length).u8(h).vle(sn);
  if (marker === 'first') w.u8(0x02); // unit extension, id 2
  if (marker === 'drop') w.u8(0x03); // unit extension, id 3
  return w.raw(chunk).finish().slice();
}

/**
 * A PUT body: header (T when stamped, Z when it has an attachment), the
 * timestamp, the attachment extension (id 3, zbuf: `0x43`), the payload.
 */
function putBody(
  w: ByteWriter,
  payload: Uint8Array,
  stampNtp64: bigint | undefined,
  clock: number,
  attachment: Uint8Array | undefined,
): Uint8Array {
  w.u8(0x01 | (stampNtp64 === undefined ? 0 : 0x20) | (attachment === undefined ? 0 : 0x80));
  if (stampNtp64 !== undefined) w.vle64(stampNtp64).bytes(new Uint8Array([clock]));
  if (attachment !== undefined) w.u8(0x43).bytes(attachment);
  return w.bytes(payload).finish().slice();
}

/**
 * PUSH of a PUT whose key is `scope` (a router key id) plus `suffix`, M set;
 * stamped with `stampNtp64` from clock `clock` (one byte, `ab` as `reply`
 * stamps) when given, carrying `attachment` when given.
 */
export function scopedPut(
  scope: number,
  suffix: string,
  payload: Uint8Array,
  stampNtp64?: bigint,
  clock = 0xab,
  attachment?: Uint8Array,
): Uint8Array {
  const w = new ByteWriter(64)
    .u8(0x1d | 0x20 | 0x40)
    .vle(scope)
    .str(suffix);
  return putBody(w, payload, stampNtp64, clock, attachment);
}

export function dKeyexpr(id: number, key: string): Uint8Array {
  return new ByteWriter(32)
    .u8(0x1e)
    .u8(0x00 | 0x20)
    .vle(id)
    .vle(0)
    .str(key)
    .finish()
    .slice();
}

export function dToken(id: number, key: string, interestId?: number): Uint8Array {
  const w = new ByteWriter(32).u8(0x1e | (interestId === undefined ? 0 : 0x20));
  if (interestId !== undefined) w.vle(interestId);
  return w
    .u8(0x06 | 0x20)
    .vle(id)
    .vle(0)
    .str(key)
    .finish()
    .slice();
}

export function uToken(id: number): Uint8Array {
  return new ByteWriter(8).u8(0x1e).u8(0x07).vle(id).finish().slice();
}

export function dFinal(interestId: number): Uint8Array {
  return new ByteWriter(8)
    .u8(0x1e | 0x20)
    .vle(interestId)
    .u8(0x1a)
    .finish()
    .slice();
}

/**
 * RESPONSE carrying a REPLY of a PUT; with `stampNtp64`, the PUT has a
 * timestamp (T); with `attachment`, an attachment.
 */
export function reply(
  rid: number,
  key: string,
  payload: Uint8Array,
  stampNtp64?: bigint,
  attachment?: Uint8Array,
): Uint8Array {
  const w = new ByteWriter(96)
    .u8(0x1b | 0x20)
    .vle(rid)
    .vle(0)
    .str(key)
    .u8(0x04);
  return putBody(w, payload, stampNtp64, 0xab, attachment);
}

export function replyErr(rid: number, key: string, payload: Uint8Array): Uint8Array {
  return new ByteWriter(64)
    .u8(0x1b | 0x20)
    .vle(rid)
    .vle(0)
    .str(key)
    .u8(0x05)
    .bytes(payload)
    .finish()
    .slice();
}

export function responseFinal(rid: number): Uint8Array {
  return new ByteWriter(8).u8(0x1a).vle(rid).finish().slice();
}
