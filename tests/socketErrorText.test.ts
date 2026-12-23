// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * What a failed socket reports. On Node, `localhost` is tried on ::1 and
 * 127.0.0.1; when both refuse, the `ws` error event has an empty `message` and
 * the causes sit in an AggregateError on `event.error`. A browser's event has
 * neither. Each client must name the cause in its rejection and in one line of
 * log text, never by logging the event object.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FoxgloveClient } from '../src/FoxgloveClient';
import { RosbridgeClient } from '../src/RosbridgeClient';
import { ZenohClient } from '../src/ZenohClient';
import type { ProtocolLogger } from '../src/types';
import { installMockWebSocket, type MockWebSocketHandle } from './_helpers/mock-websocket';

const V6 = 'connect ECONNREFUSED ::1:9999';
const V4 = 'connect ECONNREFUSED 127.0.0.1:9999';

/** An error event as `ws` builds it; a browser's carries neither field. */
const errorEvent = (fields: { message?: string; error?: unknown }): Event =>
  Object.assign(new Event('error'), fields);

const bothRefused = (): Event =>
  errorEvent({
    message: '',
    error: Object.assign(new Error(''), {
      code: 'ECONNREFUSED',
      errors: [new Error(V6), new Error(V4)],
    }),
  });

let ws: MockWebSocketHandle;
beforeEach(() => {
  vi.useFakeTimers();
  ws = installMockWebSocket();
});
afterEach(() => {
  ws.restore();
  vi.useRealTimers();
});

const clients = [
  ['foxglove', (logger: ProtocolLogger) => new FoxgloveClient({ logger })],
  ['rosbridge', (logger: ProtocolLogger) => new RosbridgeClient({ logger })],
  ['zenoh', (logger: ProtocolLogger) => new ZenohClient({ logger })],
] as const;

describe.each(clients)('%s: a socket error before the connection opens', (_name, build) => {
  async function failWith(event: Event): Promise<{ reason: string; logged: unknown[][] }> {
    const logged: unknown[][] = [];
    const record = (...args: unknown[]): void => void logged.push(args);
    const client = build({ log: record, warn: record, error: record });
    const outcome = client.connect('ws://localhost:9999').then(
      () => 'connected',
      (err: Error) => err.message,
    );
    const socket = ws.last();
    socket.onerror?.call(socket, event);
    const reason = await outcome;
    await client.disconnect();
    return { reason, logged };
  }

  it('names every refused address when the message is empty', async () => {
    const { reason, logged } = await failWith(bothRefused());
    expect(reason).toContain(`${V6}; ${V4}`);
    expect(logged.flat().join('\n')).toContain(`${V6}; ${V4}`);
  });

  it('falls back to the error code when nothing has a message', async () => {
    const error = Object.assign(new Error(''), { code: 'ECONNRESET' });
    const { reason } = await failWith(errorEvent({ message: '', error }));
    expect(reason).toContain('ECONNRESET');
  });

  it('still says something for an event with no details, as in a browser', async () => {
    const { reason } = await failWith(errorEvent({}));
    expect(reason).toMatch(/error: \S/);
  });

  it('logs text only, never the event', async () => {
    const { logged } = await failWith(errorEvent({ message: V4 }));
    expect(logged.flat().filter((arg) => typeof arg !== 'string')).toEqual([]);
    expect(logged.flat().join('\n')).toContain(V4);
  });
});
