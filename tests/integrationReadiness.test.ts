// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * A fixture that never becomes ready fails the whole integration run, and its
 * error is often all a maintainer has. Several bridges listen on the same
 * container, so the error has to say which address was being waited on, and
 * why the socket failed.
 */

import { createServer, type AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket as WsWebSocket } from 'ws';
import {
  type AttemptResult,
  ZENOH_PROTOCOL_VERSION,
  describeSocketError,
  foxgloveAttempt,
  rosbridgeAttempt,
  waitForFoxglove,
  waitForRosbridge,
  zenohInitAckAttempt,
} from './integration/helpers/readiness';

/** A loopback port that was just bound and released, so a connect is refused at once. */
async function closedLoopbackPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** Runs `attempt` against a loopback server that sends `frame` on connect. */
async function withOneFrameServer(
  frame: string,
  attempt: (url: string) => Promise<AttemptResult>,
): Promise<AttemptResult> {
  const server = new WebSocketServer({
    host: '127.0.0.1',
    port: 0,
    handleProtocols: () => 'foxglove.sdk.v1',
  });
  server.on('connection', (socket) => socket.send(frame));
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    return await attempt(`ws://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

/**
 * Node 22's built-in WebSocket: every failure carries this one fixed text.
 * Installed as the global to show the probes do not use it.
 */
class FixedTextWebSocket {
  onerror: ((event: { message: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  constructor() {
    queueMicrotask(() => {
      this.onerror?.({ message: 'Received network error or non-101 status code.' });
      this.onclose?.();
    });
  }
  send() {}
  close() {}
}

describe('readiness waits', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reports the real cause through ws, whatever WebSocket the runtime has', async () => {
    vi.stubGlobal('WebSocket', FixedTextWebSocket);
    const port = await closedLoopbackPort();
    const url = `ws://127.0.0.1:${port}`;
    const refused = { ok: false, detail: `socket error: connect ECONNREFUSED 127.0.0.1:${port}` };
    await expect(foxgloveAttempt(url, '/chatter')).resolves.toEqual(refused);
    await expect(rosbridgeAttempt(url, '/chatter')).resolves.toEqual(refused);
    await expect(zenohInitAckAttempt(url)).resolves.toEqual(refused);
  });

  // The Zenoh smoke test proves the global WebSocket path the library uses.
  it('lets the Zenoh probe run on a socket the caller supplies', async () => {
    const supplied = FixedTextWebSocket as unknown as typeof WsWebSocket;
    await expect(
      zenohInitAckAttempt('ws://127.0.0.1:9', ZENOH_PROTOCOL_VERSION, supplied),
    ).resolves.toEqual({
      ok: false,
      detail: 'socket error: Received network error or non-101 status code.',
    });
  });

  it.each([
    ['rosbridge', (url: string) => rosbridgeAttempt(url, '/chatter')],
    ['foxglove_bridge', (url: string) => foxgloveAttempt(url, '/chatter')],
  ])('%s: a text frame that is not JSON fails the attempt, not the process', async (_n, run) => {
    const result = await withOneFrameServer('<html>bad gateway</html>', run);
    expect(result).toEqual({
      ok: false,
      detail: 'text frame is not JSON: <html>bad gateway</html>',
    });
  });

  it.each([
    ['rosbridge', (url: string) => rosbridgeAttempt(url, '/chatter')],
    ['foxglove_bridge', (url: string) => foxgloveAttempt(url, '/chatter')],
  ])('%s: a JSON text frame that is not an object fails the attempt', async (_n, run) => {
    for (const frame of ['null', '"ok"', '[1]']) {
      const result = await withOneFrameServer(frame, run);
      expect(result).toEqual({ ok: false, detail: `text frame is not a JSON object: ${frame}` });
    }
  });

  it.each([
    ['empty', { message: '' }],
    ['undefined', { message: undefined }],
    ['null', { message: null }],
    ['missing', {}],
  ])('says so when the error event message is %s', (_label, event) => {
    expect(describeSocketError(event)).toBe('socket error (no message)');
  });

  // A zero deadline gives up before the first attempt, so no socket opens.
  it('names the foxglove_bridge URL when it is not ready', async () => {
    await expect(waitForFoxglove('ws://127.0.0.1:41234', '/chatter', 0)).rejects.toThrow(
      'foxglove_bridge at ws://127.0.0.1:41234 not ready after 0 ms',
    );
  });

  it('names the rosbridge URL when it is not ready', async () => {
    await expect(waitForRosbridge('ws://127.0.0.1:41235', '/chatter', 0)).rejects.toThrow(
      'rosbridge at ws://127.0.0.1:41235 not ready after 0 ms',
    );
  });
});
