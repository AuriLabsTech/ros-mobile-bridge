// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * Action names and types on Foxglove WebSocket (ADR 0041): both come from the
 * `<action>/_action/send_goal` services the bridge lists when it was launched
 * with `include_hidden:=true`. A bridge that hides them lists the same names
 * as one on a robot without actions, so an empty answer is given only when the
 * client can tell that hidden names are shown.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse as parseRosMsgDef } from '@foxglove/rosmsg';
import { cdrPayloadCodec } from '../src/cdrPayload';
import { DiscoveryUnavailableError } from '../src/errors';
import { FoxgloveClient } from '../src/FoxgloveClient';
import {
  foxgloveServiceCallResponseFrame,
  installMockWebSocket,
  parseFoxgloveServiceCallRequestFrame,
  type MockWebSocketHandle,
} from './_helpers/mock-websocket';

type Socket = ReturnType<MockWebSocketHandle['last']>;

const PARAMETER_VALUE =
  'uint8 type\nbool bool_value\nint64 integer_value\nfloat64 double_value\nstring string_value\n' +
  'byte[] byte_array_value\nbool[] bool_array_value\nint64[] integer_array_value\n' +
  'float64[] double_array_value\nstring[] string_array_value';
const VALUES = cdrPayloadCodec(
  parseRosMsgDef(
    `rcl_interfaces/ParameterValue[] values\n${'='.repeat(80)}\n` +
      `MSG: rcl_interfaces/ParameterValue\n${PARAMETER_VALUE}`,
    { ros2: true },
  ),
);

/** A `get_parameters` answer holding one bool, or nothing for an undeclared name. */
function boolAnswer(value: boolean | null): Uint8Array {
  const entry = {
    type: 1,
    bool_value: value,
    integer_value: 0n,
    double_value: 0,
    string_value: '',
    byte_array_value: [],
    bool_array_value: [],
    integer_array_value: [],
    double_array_value: [],
    string_array_value: [],
  };
  return VALUES.encode({ values: value === null ? [] : [entry] });
}

describe('FoxgloveClient action discovery (ADR 0041)', () => {
  let ws: MockWebSocketHandle;

  beforeEach(() => {
    ws = installMockWebSocket();
  });
  afterEach(() => {
    vi.useRealTimers();
    ws.restore();
  });

  async function connected(
    capabilities = ['services'],
  ): Promise<{ client: FoxgloveClient; socket: Socket }> {
    const client = new FoxgloveClient();
    const promise = client.connect('ws://localhost:8765');
    const socket = ws.last();
    socket.simulateOpen('foxglove.websocket.v1');
    socket.simulateMessage(JSON.stringify({ op: 'serverInfo', name: 'm', capabilities }));
    socket.simulateMessage(JSON.stringify({ op: 'advertise', channels: [] }));
    await promise;
    return { client, socket };
  }

  /** List services, with the status topic of each action, ids from 101 in order. */
  function list(socket: Socket, services: Record<string, string>): void {
    const actions = Object.keys(services).filter((name) => name.endsWith('/_action/send_goal'));
    socket.simulateMessage(
      JSON.stringify({
        op: 'advertise',
        channels: actions.map((name, i) => ({
          id: 101 + i,
          topic: name.replace(/send_goal$/, 'status'),
          encoding: 'cdr',
          schemaName: 'action_msgs/msg/GoalStatusArray',
          schema: '',
        })),
      }),
    );
    socket.simulateMessage(
      JSON.stringify({
        op: 'advertiseServices',
        services: Object.entries(services).map(([name, type], i) => ({ id: i + 1, name, type })),
      }),
    );
  }

  /** Answer the parameter questions sent so far, by service id. */
  async function answerParameters(
    socket: Socket,
    answers: Record<number, boolean | null>,
  ): Promise<void> {
    await new Promise((r) => setTimeout(r, 0));
    for (const buffer of socket.sentBinary) {
      const call = parseFoxgloveServiceCallRequestFrame(buffer);
      const value = call ? answers[call.serviceId] : undefined;
      if (!call || value === undefined) continue;
      socket.simulateMessage(
        foxgloveServiceCallResponseFrame(call.serviceId, call.callId, 'cdr', boolAnswer(value)),
      );
    }
  }

  const GET_PARAMETERS = 'rcl_interfaces/srv/GetParameters';
  const DOCK = { '/dock/_action/send_goal': 'my_robot/action/Dock_SendGoal' };

  it('lists each action once, sorted, from the send_goal services', async () => {
    const { client, socket } = await connected();
    list(socket, {
      '/ns/spin/_action/send_goal': 'nav2_msgs/action/Spin_SendGoal',
      '/ns/spin/_action/get_result': 'nav2_msgs/action/Spin_GetResult',
      ...DOCK,
      '/dock/_action/cancel_goal': 'action_msgs/srv/CancelGoal',
      '/send_goal': 'std_srvs/srv/Trigger',
    });
    await expect(client.getActionNames()).resolves.toEqual(['/dock', '/ns/spin']);
    await client.disconnect();
  });

  it('gives the type sendActionGoal takes, and null for an action the robot lacks', async () => {
    const { client, socket } = await connected();
    list(socket, DOCK);
    await expect(client.getActionType('/dock')).resolves.toBe('my_robot/action/Dock');
    await expect(client.getActionType('/undock')).resolves.toBeNull();
    await client.disconnect();
  });

  it('waits for the first service list right after connect', async () => {
    const { client, socket } = await connected();
    const names = client.getActionNames();
    const type = client.getActionType('/dock');
    list(socket, DOCK);
    await expect(names).resolves.toEqual(['/dock']);
    await expect(type).resolves.toBe('my_robot/action/Dock');
    await client.disconnect();
  });

  it('rejects not-offered, naming the launch argument, on a bridge that hides actions', async () => {
    const { client, socket } = await connected();
    list(socket, { '/foxglove_bridge/get_parameters': GET_PARAMETERS });
    const caught = client.getActionNames().catch((e: unknown) => e);
    await answerParameters(socket, { 1: false });
    const err = await caught;
    expect(err).toBeInstanceOf(DiscoveryUnavailableError);
    expect(err).toMatchObject({ reason: 'not-offered', name: 'DiscoveryUnavailableError' });
    expect(String(err)).toContain('include_hidden:=true');
    await expect(client.getActionType('/dock')).resolves.toBeNull();
    await client.disconnect();
  });

  it('gives an empty list when the bridge says it shows hidden names', async () => {
    const { client, socket } = await connected();
    list(socket, { '/robot1/foxglove_bridge/get_parameters': GET_PARAMETERS });
    const names = client.getActionNames();
    await answerParameters(socket, { 1: true });
    await expect(names).resolves.toEqual([]);
    await client.disconnect();
  });

  it('gives an empty list without asking when another hidden name is listed', async () => {
    const { client, socket } = await connected();
    list(socket, { '/node/_private/reset': 'std_srvs/srv/Trigger' });
    await expect(client.getActionNames()).resolves.toEqual([]);
    expect(socket.sentBinary).toEqual([]);
    await client.disconnect();
  });

  it('does not take one of two bridges for the one it is connected to', async () => {
    const { client, socket } = await connected();
    list(socket, {
      '/foxglove_bridge/get_parameters': GET_PARAMETERS,
      '/foxglove_bridge_hidden/get_parameters': GET_PARAMETERS,
    });
    const caught = client.getActionNames().catch((e: unknown) => e);
    await answerParameters(socket, { 1: false, 2: true });
    expect(await caught).toMatchObject({ reason: 'not-offered' });
    await client.disconnect();
  });

  it('rejects not-offered when no bridge node can be asked', async () => {
    const { client, socket } = await connected();
    list(socket, { '/renamed/get_parameters': GET_PARAMETERS });
    await expect(client.getActionNames()).rejects.toMatchObject({ reason: 'not-offered' });
    await client.disconnect();
  });

  it('lists an action that appears while the bridge is being asked', async () => {
    const { client, socket } = await connected();
    list(socket, { '/foxglove_bridge/get_parameters': GET_PARAMETERS });
    const names = client.getActionNames();
    await new Promise((r) => setTimeout(r, 0));
    list(socket, { '/foxglove_bridge/get_parameters': GET_PARAMETERS, ...DOCK });
    await answerParameters(socket, { 1: true });
    await expect(names).resolves.toEqual(['/dock']);
    await client.disconnect();
  });

  it('rejects not-offered on a server without services, and types are null', async () => {
    const { client } = await connected([]);
    await expect(client.getActionNames()).rejects.toMatchObject({ reason: 'not-offered' });
    await expect(client.getActionType('/dock')).resolves.toBeNull();
    await client.disconnect();
  });

  // The names come from the services, so action topics alone prove nothing.
  it.each([
    { what: 'a server without services', capabilities: [] },
    { what: 'a bridge whose service list has not arrived', capabilities: ['services'] },
  ])('rejects on $what, even when it shows action topics', async ({ capabilities }) => {
    vi.useFakeTimers();
    const { client, socket } = await connected(capabilities);
    socket.simulateMessage(
      JSON.stringify({
        op: 'advertise',
        channels: [
          {
            id: 1,
            topic: '/dock/_action/status',
            encoding: 'cdr',
            schemaName: 'action_msgs/msg/GoalStatusArray',
            schema: '',
          },
        ],
      }),
    );
    const caught = client.getActionNames().catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(2_100);
    expect(await caught).toMatchObject({ reason: 'not-offered' });
    void client.disconnect();
    await vi.advanceTimersByTimeAsync(5_000);
  });

  it('rejects when action topics are listed and their services are not', async () => {
    const { client, socket } = await connected();
    list(socket, { '/node/reset': 'std_srvs/srv/Trigger' });
    socket.simulateMessage(
      JSON.stringify({
        op: 'advertise',
        channels: [
          {
            id: 1,
            topic: '/dock/_action/status',
            encoding: 'cdr',
            schemaName: 'action_msgs/msg/GoalStatusArray',
            schema: '',
          },
        ],
      }),
    );
    const err = await client.getActionNames().catch((e: unknown) => e);
    expect(err).toMatchObject({ reason: 'not-offered' });
    expect(String(err)).toContain('service_whitelist');
    await client.disconnect();
  });

  // foxglove_bridge withdraws a stopped server's topics and keeps its services.
  it('drops an action whose topics are gone though its services stay listed', async () => {
    const { client, socket } = await connected();
    list(socket, { ...DOCK, '/spin/_action/send_goal': 'nav2_msgs/action/Spin_SendGoal' });
    await expect(client.getActionNames()).resolves.toEqual(['/dock', '/spin']);
    socket.simulateMessage(JSON.stringify({ op: 'unadvertise', channelIds: [101] }));
    await expect(client.getActionNames()).resolves.toEqual(['/spin']);
    socket.simulateMessage(JSON.stringify({ op: 'unadvertise', channelIds: [102] }));
    await expect(client.getActionNames()).resolves.toEqual([]);
    await client.disconnect();
  });

  // A topic stays in the ROS graph while anything subscribes to it.
  it('gives an empty list when a stopped action keeps its feedback topic', async () => {
    const { client, socket } = await connected();
    list(socket, DOCK);
    socket.simulateMessage(
      JSON.stringify({
        op: 'advertise',
        channels: [
          {
            id: 201,
            topic: '/dock/_action/feedback',
            encoding: 'cdr',
            schemaName: 'my_robot/action/Dock_FeedbackMessage',
            schema: '',
          },
        ],
      }),
    );
    socket.simulateMessage(JSON.stringify({ op: 'unadvertise', channelIds: [101] }));
    await expect(client.getActionNames()).resolves.toEqual([]);
    await client.disconnect();
  });

  // What a bridge started after the server stopped shows of a leftover subscriber.
  it('gives an empty list when all that is left of an action is a feedback topic', async () => {
    const { client, socket } = await connected();
    list(socket, { '/node/reset': 'std_srvs/srv/Trigger' });
    socket.simulateMessage(
      JSON.stringify({
        op: 'advertise',
        channels: [
          {
            id: 201,
            topic: '/dock/_action/feedback',
            encoding: 'cdr',
            schemaName: 'my_robot/action/Dock_FeedbackMessage',
            schema: '',
          },
        ],
      }),
    );
    await expect(client.getActionNames()).resolves.toEqual([]);
    await client.disconnect();
  });

  it('names the filters too when the bridge does not list its own services', async () => {
    const { client, socket } = await connected();
    list(socket, { '/my_robot/reset': 'std_srvs/srv/Trigger' });
    const err = await client.getActionNames().catch((e: unknown) => e);
    expect(err).toMatchObject({ reason: 'not-offered' });
    expect(String(err)).toContain('include_hidden:=true');
    expect(String(err)).toContain('service_whitelist');
    await client.disconnect();
  });

  // foxglove_bridge keeps listing the services of a node that stopped.
  it.each([
    { says: true, expected: [] },
    { says: false, expected: 'not-offered' },
  ])(
    'goes by the bridge that answers ($says) when a second, stopped one does not',
    async ({ says, expected }) => {
      vi.useFakeTimers();
      const { client, socket } = await connected();
      list(socket, {
        '/foxglove_bridge/get_parameters': GET_PARAMETERS,
        '/foxglove_bridge_debug/get_parameters': GET_PARAMETERS,
      });
      const outcome = client
        .getActionNames()
        .catch((e: unknown) => (e instanceof DiscoveryUnavailableError ? e.reason : e));
      const answered = answerParameters(socket, { 1: says });
      await vi.advanceTimersByTimeAsync(1);
      await answered;
      await vi.advanceTimersByTimeAsync(5_100);
      expect(await outcome).toEqual(expected);
      void client.disconnect();
      await vi.advanceTimersByTimeAsync(5_000);
    },
  );

  it('keeps the timeout as the error when the bridge does not answer about itself', async () => {
    vi.useFakeTimers();
    const { client, socket } = await connected();
    list(socket, { '/foxglove_bridge/get_parameters': GET_PARAMETERS });
    const caught = client.getActionNames().catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(5_100);
    const err = await caught;
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(DiscoveryUnavailableError);
    expect(String(err)).toMatch(/time/i);
    void client.disconnect();
    await vi.advanceTimersByTimeAsync(5_000);
  });

  it('rejects both with the connection error when it is not up or is lost while asking', async () => {
    const { client, socket } = await connected();
    list(socket, { '/foxglove_bridge/get_parameters': GET_PARAMETERS });
    const asking = client.getActionNames().catch((e: unknown) => e);
    await new Promise((r) => setTimeout(r, 0));
    await client.disconnect();
    const lost = await asking;
    expect(lost).toBeInstanceOf(Error);
    expect(lost).not.toBeInstanceOf(DiscoveryUnavailableError);
    await expect(client.getActionNames()).rejects.toThrow('Not connected');
    await expect(client.getActionType('/dock')).rejects.toThrow('Not connected');
  });

  it('rejects a type asked for before the first list when the connection ends', async () => {
    const { client } = await connected();
    const type = client.getActionType('/dock').catch((e: unknown) => e);
    await client.disconnect();
    expect(String(await type)).toContain('Not connected');
  });
});
