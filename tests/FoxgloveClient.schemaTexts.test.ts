// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * Supplied schema texts on Foxglove WebSocket (ADR 0030 amendment 7.1 and
 * its 2026-12-03 amendment): read for a service the bridge advertises with
 * no schema text, never over a schema text the bridge sends.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { FoxgloveClient } from '../src/FoxgloveClient';
import { installMockWebSocket, type MockWebSocketHandle } from './_helpers/mock-websocket';

describe('FoxgloveClient with supplied schema texts', () => {
  let ws: MockWebSocketHandle;

  beforeEach(() => {
    ws = installMockWebSocket();
  });
  afterEach(() => {
    ws.restore();
  });

  async function connectAdvertising(
    services: Record<string, unknown>[],
    options?: ConstructorParameters<typeof FoxgloveClient>[0],
  ): Promise<FoxgloveClient> {
    const client = new FoxgloveClient(options);
    const connectPromise = client.connect('ws://localhost:8765');
    const socket = ws.last();
    socket.simulateOpen('foxglove.sdk.v1');
    socket.simulateMessage(JSON.stringify({ op: 'serverInfo', name: 'm', capabilities: [] }));
    socket.simulateMessage(JSON.stringify({ op: 'advertise', channels: [] }));
    socket.simulateMessage(JSON.stringify({ op: 'advertiseServices', services }));
    await connectPromise;
    return client;
  }

  const dock = (schema: string): Record<string, unknown> => ({
    id: 4,
    name: '/dock/start',
    type: 'my_robot/srv/StartDock',
    request: { encoding: 'cdr', schemaName: 'my_robot/srv/StartDock_Request', schema },
    response: { encoding: 'cdr', schemaName: 'my_robot/srv/StartDock_Response', schema: '' },
  });
  const START_DOCK = { 'my_robot/srv/StartDock': 'int32 bay\nstring name\n---\nbool ok' };

  it('describes a service the bridge advertises with no schema text', async () => {
    const client = await connectAdvertising([dock('')], { schemaTexts: START_DOCK });
    expect(client.getSchemaTemplate('my_robot/srv/StartDock_Request')).toEqual({
      bay: 0,
      name: '',
    });
    const def = await client.getSchemaDefinition('my_robot/srv/StartDock_Response');
    expect(def?.types['my_robot/srv/StartDock_Response']?.fields.map((f) => f.name)).toEqual([
      'ok',
    ]);
  });

  it("keeps the bridge's schema text over a supplied one", async () => {
    const client = await connectAdvertising([dock('bool advertised\n')], {
      schemaTexts: START_DOCK,
    });
    expect(client.getSchemaTemplate('my_robot/srv/StartDock_Request')).toEqual({
      advertised: false,
    });
  });

  // With nothing to read, the client describes the side as fieldless, the
  // empty-request fallback callService uses (EMPTY_REQUEST_CDR).
  it('describes such a service as fieldless without them', async () => {
    const client = await connectAdvertising([dock('')]);
    expect(client.getSchemaTemplate('my_robot/srv/StartDock_Request')).toEqual({});
  });

  it('warns once, naming the missing type, and reads the service as if nothing were supplied', async () => {
    const warn = vi.fn();
    const client = await connectAdvertising([dock('')], {
      logger: { log: () => {}, warn, error: () => {} },
      schemaTexts: { 'my_robot/srv/StartDock': 'my_robot/Bay bay\n---\nbool ok' },
    });
    expect(client.getSchemaTemplate('my_robot/srv/StartDock_Request')).toEqual({});
    expect(client.getSchemaTemplate('my_robot/srv/StartDock_Request')).toEqual({});
    const lines = warn.mock.calls
      .map((c) => String(c[0]))
      .filter((l) => l.includes('my_robot/Bay'));
    expect(lines).toHaveLength(1);
  });

  it('refuses a text that does not parse when the client is built', () => {
    expect(
      () => new FoxgloveClient({ schemaTexts: { 'my_robot/msg/Dock': 'float65 speed' } }),
    ).toThrow(/"my_robot\/msg\/Dock", line 1/);
  });
});
