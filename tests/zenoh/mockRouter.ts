// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * A router at the far end of a `MockWebSocket`, for the ZenohClient tests:
 * it sends the frames a `rmw_zenohd` router would, and reads back the
 * queries, publications and tokens the client sent.
 */

import { ByteReader } from '../../src/zenoh/codec';
import { readExtensions, type Extension } from '../../src/zenoh/extensions';
import { readNetworkMessage, readPushBody } from '../../src/zenoh/network';
import { readTransportMessage } from '../../src/zenoh/transport';
import type { MockWebSocket } from '../_helpers/mock-websocket';
import {
  dFinal,
  dToken,
  frame,
  initAck,
  openAck,
  reply,
  replyErr,
  responseFinal,
  scopedPut,
  uToken,
} from './routerFrames';

/** The interest id the client's first graph interest takes. */
export const GRAPH_INTEREST = 1;

/** A request the client sent, read back off the wire. */
export interface SentRequest {
  rid: number;
  key: string;
  target: bigint | null;
  /** The Timeout extension (id 6), milliseconds; null when absent. */
  timeoutMs: bigint | null;
  payload: Uint8Array | null;
  attachment: Uint8Array | null;
}

/** Every REQUEST and PUT in the client's frames, and the keys of the tokens it declared. */
export function sent(ws: MockWebSocket): {
  requests: SentRequest[];
  tokens: string[];
  puts: { key: string; payload: Uint8Array }[];
} {
  const requests: SentRequest[] = [];
  const tokens: string[] = [];
  const puts: { key: string; payload: Uint8Array }[] = [];
  for (const buf of ws.sentBinary) {
    const r = new ByteReader(new Uint8Array(buf));
    let t: ReturnType<typeof readTransportMessage>;
    try {
      t = readTransportMessage(r);
    } catch {
      continue; // the handshake, which only a router reads
    }
    if (t.kind !== 'frame') continue;
    while (r.more()) {
      if ((r.peek() & 0x1f) === 0x1c) {
        requests.push(readRequest(r));
        continue;
      }
      const m = readNetworkMessage(r);
      if (m.kind === 'push') puts.push({ key: m.wire.suffix, payload: readPushBody(r).payload });
      if (m.kind === 'declare' && m.decl.kind === 'd-token') tokens.push(m.decl.wire.suffix);
    }
  }
  return { requests, tokens, puts };
}

/** The value of the Z64 extension `id`, or null when absent. */
function z64Of(exts: readonly Extension[], id: number): bigint | null {
  for (const e of exts) if (e.id === id && e.enc === 'z64') return e.value;
  return null;
}

/** A REQUEST carrying a QUERY, as `encodeQuery` writes it. */
function readRequest(r: ByteReader): SentRequest {
  const h = r.u8();
  const rid = r.vle32();
  r.vle32(); // scope
  const key = new TextDecoder().decode(r.take(r.vle32()));
  const exts = h & 0x80 ? readExtensions(r, [0x4, 0x6]) : [];
  const target = z64Of(exts, 0x4);
  const timeoutMs = z64Of(exts, 0x6);
  const bh = r.u8();
  if (bh & 0x20) r.vle32();
  if (bh & 0x40) r.bytes();
  let payload: Uint8Array | null = null;
  let attachment: Uint8Array | null = null;
  if (bh & 0x80) {
    for (const e of readExtensions(r, [0x3, 0x5])) {
      if (e.enc !== 'zbuf') continue;
      if (e.id === 0x3) {
        const body = new ByteReader(e.value);
        body.vle32(); // encoding
        payload = body.rest().slice();
      } else {
        attachment = e.value.slice();
      }
    }
  }
  return { rid, key, target, timeoutMs, payload, attachment };
}

/** The router: replies to a query go out under `replyKey`, which the client does not read. */
export class Router {
  private sn = 0;
  constructor(
    readonly ws: MockWebSocket,
    private readonly replyKey: string,
  ) {}

  open(): void {
    this.ws.simulateOpen();
    this.raw(initAck());
    this.raw(openAck(60));
  }

  snapshot(...tokens: string[]): void {
    this.send(...tokens.map((t, i) => dToken(100 + i, t, GRAPH_INTEREST)), dFinal(GRAPH_INTEREST));
  }

  declare(id: number, token: string): void {
    this.send(dToken(id, token));
  }

  undeclare(id: number): void {
    this.send(uToken(id));
  }

  /** Answer query `rid` with one reply per payload, then end it. */
  answer(rid: number, ...payloads: Uint8Array[]): void {
    this.send(...payloads.map((p) => reply(rid, this.replyKey, p)), responseFinal(rid));
  }

  replyOnly(rid: number, payload: Uint8Array): void {
    this.send(reply(rid, this.replyKey, payload));
  }

  refuse(rid: number, text: string): void {
    this.send(replyErr(rid, this.replyKey, new TextEncoder().encode(text)), responseFinal(rid));
  }

  final(rid: number): void {
    this.send(responseFinal(rid));
  }

  put(key: string, payload: Uint8Array): void {
    this.send(scopedPut(0, key, payload));
  }

  private send(...messages: Uint8Array[]): void {
    this.raw(frame(true, this.sn++, ...messages));
  }

  private raw(bytes: Uint8Array): void {
    this.ws.simulateMessage(
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    );
  }
}
