// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * A fixture that never becomes ready fails the whole integration run, and its
 * error is often all a maintainer has. Several bridges listen on the same
 * container, so the error has to say which address was being waited on.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  foxgloveAttempt,
  rosbridgeAttempt,
  waitForFoxglove,
  waitForRosbridge,
  zenohInitAckAttempt,
} from './integration/helpers/readiness';

/** A socket that fails at once with an error event carrying `message`. */
function failingWebSocket(message: string | null | undefined) {
  return class {
    binaryType = 'blob';
    protocol = '';
    onopen: (() => void) | null = null;
    onmessage: ((event: unknown) => void) | null = null;
    onerror: ((event: { message: string | null | undefined }) => void) | null = null;
    onclose: (() => void) | null = null;
    constructor() {
      queueMicrotask(() => {
        this.onerror?.({ message });
        this.onclose?.();
      });
    }
    send() {}
    close() {}
  };
}

describe('readiness waits', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('carries the socket error message, not a bare "socket error"', async () => {
    vi.stubGlobal('WebSocket', failingWebSocket('connect ECONNREFUSED 127.0.0.1:41236'));
    const refused = { ok: false, detail: 'socket error: connect ECONNREFUSED 127.0.0.1:41236' };
    await expect(foxgloveAttempt('ws://127.0.0.1:41236', '/chatter')).resolves.toEqual(refused);
    await expect(rosbridgeAttempt('ws://127.0.0.1:41236', '/chatter')).resolves.toEqual(refused);
    await expect(zenohInitAckAttempt('ws://127.0.0.1:41236')).resolves.toEqual(refused);
  });

  it.each([
    ['empty', ''],
    ['undefined', undefined],
    ['null', null],
  ])('says so when the error event message is %s', async (_label, message) => {
    vi.stubGlobal('WebSocket', failingWebSocket(message));
    await expect(zenohInitAckAttempt('ws://127.0.0.1:41236')).resolves.toEqual({
      ok: false,
      detail: 'socket error (no message)',
    });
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
