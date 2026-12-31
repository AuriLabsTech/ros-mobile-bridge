// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * Supplied schema texts on Foxglove WebSocket (ADR 0030 amendment 7.1 and
 * its 2026-12-03 amendment): read for a service or a topic the bridge
 * advertises with no schema text, never over a schema text the bridge sends.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { parse as parseRosMsgDef } from '@foxglove/rosmsg';
import { MessageWriter } from '@foxglove/rosmsg2-serialization';
import { FoxgloveClient } from '../src/FoxgloveClient';
import {
  foxgloveMessageDataFrame,
  installMockWebSocket,
  type MockWebSocketHandle,
} from './_helpers/mock-websocket';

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

  describe('for a topic the bridge advertises with no schema text', () => {
    const TOPIC = '/bay';
    const BAY = { 'my_robot/msg/Bay': 'int32 number\nstring name' };
    const PAYLOAD = new MessageWriter(parseRosMsgDef(BAY['my_robot/msg/Bay'], { ros2: true })) //
      .writeMessage({ number: 7, name: 'left' });

    /** Connect to a bridge with one topic, and return what a subscriber gets for `payload`. */
    async function received(
      channel: { schema?: string; encoding?: string },
      options?: ConstructorParameters<typeof FoxgloveClient>[0],
      payload: Uint8Array = PAYLOAD,
    ): Promise<{ client: FoxgloveClient; data: unknown }> {
      const client = await connectAdvertising([], options);
      const socket = ws.last();
      const { schema = '', encoding = 'cdr' } = channel;
      socket.simulateMessage(
        JSON.stringify({
          op: 'advertise',
          channels: [{ id: 7, topic: TOPIC, encoding, schemaName: 'my_robot/msg/Bay', schema }],
        }),
      );
      let data: unknown;
      client.subscribe(TOPIC, (m) => (data = m.data));
      const op = socket.sentJson.find((m) => m.op === 'subscribe');
      const { id } = (op!.subscriptions as Array<{ id: number }>)[0]!;
      socket.simulateMessage(foxgloveMessageDataFrame(id, 0n, payload));
      return { client, data };
    }

    // A bridge that cannot find the type's definition sends no encoding
    // either (ADR 0010); ROS 2 messages are CDR all the same.
    it.each(['cdr', ''])('decodes and describes it, encoding "%s"', async (encoding) => {
      const warn = vi.fn();
      const { client, data } = await received(
        { encoding },
        { schemaTexts: BAY, logger: { log: () => {}, warn, error: () => {} } },
      );
      expect(data).toEqual({ number: 7, name: 'left' });
      expect(client.getSchemaTemplate('my_robot/msg/Bay')).toEqual({ number: 0, name: '' });
      const def = await client.getSchemaDefinition('my_robot/msg/Bay');
      expect(def?.types['my_robot/msg/Bay']?.fields.map((f) => f.name)).toEqual(['number', 'name']);
      expect(warn).not.toHaveBeenCalled();
    });

    it("keeps the bridge's schema text over a supplied one", async () => {
      const { client, data } = await received({ schema: 'int32 advertised' }, { schemaTexts: BAY });
      expect(data).toEqual({ advertised: 7 });
      expect(client.getSchemaTemplate('my_robot/msg/Bay')).toEqual({ advertised: 0 });
    });

    it('describes a JSON topic, whose messages need no schema to be read', async () => {
      const { client, data } = await received(
        { encoding: 'json' },
        { schemaTexts: BAY },
        new TextEncoder().encode('{"number":7}'),
      );
      expect(data).toEqual({ number: 7 });
      expect(client.getSchemaTemplate('my_robot/msg/Bay')).toEqual({ number: 0, name: '' });
    });

    it('leaves an encoding the client does not decode as raw bytes', async () => {
      const { client, data } = await received({ encoding: 'ros1' }, { schemaTexts: BAY });
      expect(data).toBeInstanceOf(Uint8Array);
      expect(client.getSchemaTemplate('my_robot/msg/Bay')).toBeNull();
    });

    it('delivers raw bytes for a payload the supplied text does not fit', async () => {
      const { data } = await received({}, { schemaTexts: BAY }, new Uint8Array([0, 1, 0, 0, 1]));
      expect(data).toBeInstanceOf(Uint8Array);
    });

    it('delivers raw bytes for data under a supplied text with no fields', async () => {
      const warn = vi.fn();
      const { data } = await received(
        {},
        {
          schemaTexts: { 'my_robot/msg/Bay': '' },
          logger: { log: () => {}, warn, error: () => {} },
        },
      );
      expect(data).toBeInstanceOf(Uint8Array);
      expect(warn).toHaveBeenCalledTimes(1);
    });

    // The rule of every schema text here: extra bytes mean an older text.
    it('decodes the fields it knows when the message has more at the end', async () => {
      const { data } = await received({}, { schemaTexts: { 'my_robot/msg/Bay': 'int32 number' } });
      expect(data).toEqual({ number: 7 });
    });

    it('describes the type from the text the bridge sent on another topic', async () => {
      const client = await connectAdvertising([], {
        schemaTexts: { 'my_robot/msg/Bay': 'int32 number' },
      });
      const channel = { encoding: 'cdr', schemaName: 'my_robot/msg/Bay' };
      ws.last().simulateMessage(
        JSON.stringify({
          op: 'advertise',
          channels: [
            { ...channel, id: 7, topic: '/a', encoding: 'json', schema: '' },
            { ...channel, id: 8, topic: '/b', schema: BAY['my_robot/msg/Bay'] },
          ],
        }),
      );
      expect(client.getSchemaTemplate('my_robot/msg/Bay')).toEqual({ number: 0, name: '' });
      const def = await client.getSchemaDefinition('my_robot/msg/Bay');
      expect(def?.types['my_robot/msg/Bay']?.fields.map((f) => f.name)).toEqual(['number', 'name']);
    });

    it('delivers raw bytes without a supplied text', async () => {
      const { data } = await received({});
      expect(data).toBeInstanceOf(Uint8Array);
    });
  });

  it('refuses a text that does not parse when the client is built', () => {
    expect(
      () => new FoxgloveClient({ schemaTexts: { 'my_robot/msg/Dock': 'float65 speed' } }),
    ).toThrow(/"my_robot\/msg\/Dock", line 1/);
  });
});
