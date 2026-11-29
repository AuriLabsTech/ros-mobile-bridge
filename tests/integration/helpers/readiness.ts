/**
 * Protocol-level readiness checks for the two bridges and, under Zenoh, the
 * router's WebSocket listener.
 *
 * TCP-accept is a weak readiness signal: both bridges accept sockets before
 * their ROS side is functional. Ready means the protocol actually works:
 * rosbridge answers /rosapi/topics AND delivers live publishes; foxglove
 * negotiates its subprotocol, sends serverInfo, AND delivers binary message
 * data. Deliberately implemented on raw WebSocket, not on the library under
 * test, so fixture health is never certified by the code being tested.
 *
 * The probes use the `ws` package on every Node version, not the runtime's
 * global WebSocket: `ws` names the cause of a failure ("connect
 * ECONNREFUSED ..."), where Node 22's built-in one gives the same fixed text
 * ("Received network error or non-101 status code.") for every failure. The
 * library tests still run on the global (`ws-global.ts`).
 */

import { WebSocket } from 'ws';

const ATTEMPT_TIMEOUT_MS = 10_000;
const RETRY_DELAY_MS = 1_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export type AttemptResult = { ok: boolean; detail: string };

/**
 * Parses a bridge's text frame, or returns the failure detail. A throw from a
 * `ws` message listener is uncaught and would end the setup process.
 */
function parseTextFrame<T>(text: string): T | string {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return `text frame is not JSON: ${text.slice(0, 80)}`;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return `text frame is not a JSON object: ${text.slice(0, 80)}`;
  }
  return value as T;
}

/** Names a socket's error event by its `message`, the cause under `ws`. */
export function describeSocketError(event: unknown): string {
  const message =
    typeof event === 'object' && event !== null && 'message' in event
      ? (event as { message: unknown }).message
      : undefined;
  return typeof message === 'string' && message !== ''
    ? `socket error: ${message}`
    : 'socket error (no message)';
}

async function withDeadline(
  name: string,
  deadlineMs: number,
  attempt: () => Promise<AttemptResult>,
): Promise<void> {
  const t0 = Date.now();
  let last: AttemptResult = { ok: false, detail: 'no attempt completed' };
  while (Date.now() - t0 < deadlineMs) {
    try {
      last = await attempt();
    } catch (err) {
      last = { ok: false, detail: err instanceof Error ? err.message : String(err) };
    }
    if (last.ok) return;
    await sleep(RETRY_DELAY_MS);
  }
  throw new Error(`${name} not ready after ${deadlineMs} ms: ${last.detail}`);
}

/** Ready when /rosapi/topics answers and `watchTopic` delivers 2+ live publishes. */
export async function waitForRosbridge(
  url: string,
  watchTopic: string,
  deadlineMs = 120_000,
): Promise<void> {
  await withDeadline(`rosbridge at ${url}`, deadlineMs, () => rosbridgeAttempt(url, watchTopic));
}

/** One rosbridge readiness attempt; exported so its verdicts can be unit-tested. */
export function rosbridgeAttempt(url: string, watchTopic: string): Promise<AttemptResult> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url);
    let gotTopics = false;
    let published = 0;
    let settled = false;

    const finish = (ok: boolean, detail: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {
        /* already closed */
      }
      resolve({ ok, detail });
    };

    const timer = setTimeout(
      () =>
        finish(
          false,
          `timed out (topics response: ${gotTopics}, ${watchTopic} publishes: ${published})`,
        ),
      ATTEMPT_TIMEOUT_MS,
    );

    ws.onopen = () => {
      ws.send(JSON.stringify({ op: 'call_service', service: '/rosapi/topics', id: 'ready' }));
      ws.send(JSON.stringify({ op: 'subscribe', topic: watchTopic }));
    };
    ws.onmessage = (event) => {
      if (typeof event.data !== 'string') return;
      const frame = parseTextFrame<{ op?: string; id?: string; topic?: string }>(event.data);
      if (typeof frame === 'string') {
        finish(false, frame);
        return;
      }
      if (frame.op === 'service_response' && frame.id === 'ready') gotTopics = true;
      if (frame.op === 'publish' && frame.topic === watchTopic) published += 1;
      if (gotTopics && published >= 2) {
        ws.send(JSON.stringify({ op: 'unsubscribe', topic: watchTopic }));
        finish(true, 'ready');
      }
    };
    ws.onerror = (event) => finish(false, describeSocketError(event));
    ws.onclose = () => finish(false, 'socket closed before ready');
  });
}

/** The Zenoh protocol version the library's Zenoh client speaks (ADR 0030 decision 3). */
export const ZENOH_PROTOCOL_VERSION = 0x09;

/**
 * A 22-byte Zenoh InitSyn: header 0x41 (InitSyn, S flag: resolution and
 * batch size follow), protocol version 0x09, 0xf2 (zid length 16, whatami
 * client), a 16-byte zid ("rmb-fixture-zeno" in ASCII), resolution 0x0a, and
 * batch size 65535 little-endian. No Patch extension.
 */
const ZENOH_INIT_SYN = new Uint8Array([
  0x41, 0x09, 0xf2, 0x72, 0x6d, 0x62, 0x2d, 0x66, 0x69, 0x78, 0x74, 0x75, 0x72, 0x65, 0x2d, 0x7a,
  0x65, 0x6e, 0x6f, 0x0a, 0xff, 0xff,
]);

/**
 * Reads a router's first reply to an InitSyn. `ok` when it is an InitAck
 * carrying `expectedVersion`; otherwise the detail names what arrived.
 */
export function readInitAck(bytes: Uint8Array, expectedVersion: number): AttemptResult {
  if (bytes.length === 0) return { ok: false, detail: 'empty reply' };
  const header = bytes[0]!;
  // Transport message id in the low 5 bits; InitAck is Init (0x01) with the A flag (0x20).
  if ((header & 0x1f) !== 0x01 || (header & 0x20) === 0) {
    return { ok: false, detail: `first reply is not an InitAck (header 0x${header.toString(16)})` };
  }
  if (bytes.length < 2) {
    return { ok: false, detail: `truncated InitAck (${bytes.length} byte)` };
  }
  const version = bytes[1]!;
  if (version !== expectedVersion) {
    return {
      ok: false,
      detail: `InitAck carries protocol version 0x${version.toString(16)}, expected 0x${expectedVersion.toString(16)}`,
    };
  }
  return { ok: true, detail: 'ready' };
}

/**
 * Opens a raw WebSocket to a Zenoh router's `ws/` listener, sends one
 * InitSyn and reads the reply. `ok` when the reply is an InitAck carrying
 * `expectedVersion`; the detail names what arrived otherwise. No session is
 * opened (no OpenSyn), so the router keeps no state for it. `Socket` is
 * `ws` for the readiness wait; the Zenoh smoke test passes the runtime's
 * global WebSocket, the path the library's Zenoh client will use. That global
 * is undici only on Node 22 and later (integration CI); below 22 the test
 * setup installs `ws` as the global, so the two paths are the same there.
 */
export function zenohInitAckAttempt(
  url: string,
  expectedVersion = ZENOH_PROTOCOL_VERSION,
  Socket: typeof WebSocket = WebSocket,
): Promise<AttemptResult> {
  return new Promise((resolve) => {
    const ws = new Socket(url);
    ws.binaryType = 'arraybuffer';
    let settled = false;

    const finish = (ok: boolean, detail: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {
        /* already closed */
      }
      resolve({ ok, detail });
    };

    const timer = setTimeout(
      () => finish(false, 'timed out waiting for InitAck'),
      ATTEMPT_TIMEOUT_MS,
    );

    ws.onopen = () => ws.send(ZENOH_INIT_SYN);
    ws.onmessage = (event) => {
      if (typeof event.data === 'string') {
        finish(false, 'got a text frame, not a Zenoh batch');
        return;
      }
      const verdict = readInitAck(new Uint8Array(event.data as ArrayBuffer), expectedVersion);
      finish(verdict.ok, verdict.detail);
    };
    ws.onerror = (event) => finish(false, describeSocketError(event));
    ws.onclose = () => finish(false, 'socket closed before InitAck');
  });
}

/**
 * Ready when the router's `ws/` listener answers an InitSyn with an InitAck
 * in the protocol version the library speaks. This proves the listener only:
 * the ROS graph over the same router is already proven by the bridges' waits
 * on `/chatter`. The router's "Zenoh can be reached at: ws/..." log line is no
 * signal, since Humble's router never prints it.
 */
export async function waitForZenoh(url: string, deadlineMs = 120_000): Promise<void> {
  await withDeadline(`Zenoh router at ${url}`, deadlineMs, () => zenohInitAckAttempt(url));
}

/**
 * Ready when the `foxglove.sdk.v1` subprotocol is negotiated (current
 * foxglove_bridge accepts only that one), serverInfo arrives, and the watch
 * topic's channel delivers at least one binary MessageData frame.
 */
export async function waitForFoxglove(
  url: string,
  watchTopic: string,
  deadlineMs = 120_000,
): Promise<void> {
  await withDeadline(`foxglove_bridge at ${url}`, deadlineMs, () =>
    foxgloveAttempt(url, watchTopic),
  );
}

/** One foxglove_bridge readiness attempt; exported so its verdicts can be unit-tested. */
export function foxgloveAttempt(url: string, watchTopic: string): Promise<AttemptResult> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, ['foxglove.sdk.v1']);
    ws.binaryType = 'arraybuffer';
    const SUB_ID = 1;
    let gotServerInfo = false;
    let subscribed = false;
    let delivered = 0;
    let settled = false;

    const finish = (ok: boolean, detail: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {
        /* already closed */
      }
      resolve({ ok, detail });
    };

    const timer = setTimeout(
      () =>
        finish(
          false,
          `timed out (serverInfo: ${gotServerInfo}, subscribed: ${subscribed}, delivered: ${delivered})`,
        ),
      ATTEMPT_TIMEOUT_MS,
    );

    // No subprotocol check on open: `ws` fails the handshake itself when the
    // bridge sends none or another one, and that arrives as a socket error.
    const onText = (text: string) => {
      const frame = parseTextFrame<{
        op?: string;
        channels?: Array<{ id: number; topic: string }>;
      }>(text);
      if (typeof frame === 'string') {
        finish(false, frame);
        return;
      }
      if (frame.op === 'serverInfo') gotServerInfo = true;
      if (frame.op !== 'advertise' || subscribed) return;
      const channel = frame.channels?.find((c) => c.topic === watchTopic);
      if (!channel) return;
      subscribed = true;
      ws.send(
        JSON.stringify({ op: 'subscribe', subscriptions: [{ id: SUB_ID, channelId: channel.id }] }),
      );
    };

    ws.onmessage = (event) => {
      if (typeof event.data === 'string') {
        onText(event.data);
        return;
      }
      // Binary MessageData: opcode 0x01, then subscription id as u32 LE.
      const view = new DataView(event.data as ArrayBuffer);
      if (view.byteLength >= 5 && view.getUint8(0) === 0x01 && view.getUint32(1, true) === SUB_ID) {
        delivered += 1;
        if (gotServerInfo) finish(true, 'ready');
      }
    };
    ws.onerror = (event) => finish(false, describeSocketError(event));
    ws.onclose = () => finish(false, 'socket closed before ready');
  });
}
