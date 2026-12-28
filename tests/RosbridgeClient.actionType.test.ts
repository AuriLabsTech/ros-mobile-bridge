// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * `getActionType()` on rosbridge (ADR 0041). The official rosapi call stops
 * rosapi, so the type is read from refusals: of a call to the action's
 * `get_result` service without a type, and, for a package with no services,
 * of a subscription to the action's feedback with a wrong type, which
 * rosbridge writes only to the robot's log, `/rosout`.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RosbridgeClient } from '../src/RosbridgeClient';
import {
  disconnectUnderFakeTimers,
  installMockWebSocket,
  type MockWebSocketHandle,
} from './_helpers/mock-websocket';

type Frame = Record<string, unknown>;

const GET_RESULT = '/look/_action/get_result';
const FEEDBACK = '/look/_action/feedback';
const TYPE = 'tf2_msgs/action/LookupTransform';
const WITH_SERVICES =
  'Unable to import srv class LookupTransform_GetResult from package tf2_msgs. Caused by ' +
  "module 'tf2_msgs.srv' has no attribute 'LookupTransform_GetResult'";
const NO_SERVICES =
  'Unable to import tf2_msgs.srv from package tf2_msgs. Caused by: ' +
  "No module named 'tf2_msgs.srv'";

/** The line rosbridge logs when it refuses the wrong-typed subscription. */
const logLine = (id: unknown, topic = FEEDBACK, type = `${TYPE}_FeedbackMessage`): string =>
  `[Client 6bb41] [id: ${String(id)}] subscribe: Tried to register topic ${topic} with type ` +
  `std_msgs/msg/Empty but it is already established with type ${type}`;

describe('RosbridgeClient getActionType (ADR 0041)', () => {
  let ws: MockWebSocketHandle;
  let client: RosbridgeClient;

  beforeEach(async () => {
    vi.useFakeTimers();
    ws = installMockWebSocket();
    client = new RosbridgeClient({ discoveryRefreshMs: 0, latencyProbeMs: 0 });
    const connected = client.connect('ws://localhost:9090');
    ws.last().simulateOpen();
    await connected;
  });
  afterEach(async () => {
    await disconnectUnderFakeTimers(client);
    vi.useRealTimers();
    ws.restore();
  });

  const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  const sent = (op: string, field: string, value: string): Frame[] =>
    ws.last().sentJson.filter((m) => m.op === op && m[field] === value);
  const asks = () => sent('subscribe', 'topic', FEEDBACK);

  /** Answer the newest `get_result` call. */
  async function refuse(values: unknown, result = false): Promise<void> {
    const call = sent('call_service', 'service', GET_RESULT).at(-1);
    if (!call) throw new Error('the client did not call get_result');
    ws.last().simulateMessage(
      JSON.stringify({ op: 'service_response', id: call.id, service: GET_RESULT, result, values }),
    );
    await pass(0);
  }

  /** A line on the robot's log, written as rosbridge writes it. */
  async function log(line: string): Promise<void> {
    ws.last().simulateMessage(
      JSON.stringify({ op: 'publish', topic: '/rosout', msg: { level: 40, msg: line } }).replace(
        /\//g,
        '\\/',
      ),
    );
    await pass(0);
  }

  function watch(promise: Promise<unknown>): () => unknown {
    let state: unknown = 'pending';
    promise.then(
      (v) => (state = v),
      (e: unknown) => (state = e),
    );
    return () => state;
  }

  it('reads the type from the refused call, which carries no type', async () => {
    const type = watch(client.getActionType('/look'));
    await refuse(WITH_SERVICES);
    expect(type()).toBe(TYPE);
    expect(sent('call_service', 'service', GET_RESULT)).toHaveLength(1);
    expect(sent('call_service', 'service', GET_RESULT)[0]).not.toHaveProperty('type');
    expect(asks()).toHaveLength(0);
  });

  it('never makes the call that stops rosapi', async () => {
    void client.getActionType('/look');
    await refuse(NO_SERVICES);
    await log(logLine(asks()[0]!.id));
    expect(JSON.stringify(ws.last().sentJson)).not.toContain('action_type"');
  });

  it('gives null for an action the robot does not have, and for an unknown refusal', async () => {
    for (const text of [`Service ${GET_RESULT} does not exist`, 'Something else']) {
      const type = watch(client.getActionType('/look'));
      await refuse(text);
      expect(type()).toBeNull();
    }
    expect(asks()).toHaveLength(0);
  });

  it('gives null when the call answers, or says nothing for 5 s', async () => {
    const answered = watch(client.getActionType('/look'));
    await refuse({}, true);
    expect(answered()).toBeNull();

    const silent = watch(client.getActionType('/look'));
    await pass(4_900);
    expect(silent()).toBe('pending');
    await pass(200);
    expect(silent()).toBeNull();
  });

  it('with no services in the package, reads the type from the log and leaves both topics', async () => {
    const type = watch(client.getActionType('/look'));
    await refuse(NO_SERVICES);
    const id = asks()[0]!.id;
    expect(asks()).toMatchObject([{ type: 'std_msgs/msg/Empty' }]);
    expect(sent('subscribe', 'topic', '/rosout')).toMatchObject([
      { id, type: 'rcl_interfaces/msg/Log' },
    ]);
    await log(logLine(id));
    expect(type()).toBe(TYPE);
    // By id: without one rosbridge drops the app's own subscription as well.
    expect(sent('unsubscribe', 'topic', FEEDBACK)).toMatchObject([{ id }]);
    expect(sent('unsubscribe', 'topic', '/rosout')).toMatchObject([{ id }]);
    await pass(5_000);
    expect(asks()).toHaveLength(1);
  });

  it('ignores log lines that are not about its own question', async () => {
    const type = watch(client.getActionType('/look'));
    await refuse(NO_SERVICES);
    const id = asks()[0]!.id;
    await log(logLine('someone_else', FEEDBACK, 'other/action/Thing_FeedbackMessage'));
    await log(logLine(id, '/other/_action/feedback', 'other/action/Thing_FeedbackMessage'));
    await log(`unrelated text naming ${String(id)}`);
    expect(type()).toBe('pending');
    await log(logLine(id));
    expect(type()).toBe(TYPE);
  });

  it('gives null for a name without its leading slash, and asks nothing', async () => {
    const type = watch(client.getActionType('look'));
    await pass(0);
    expect(type()).toBeNull();
    expect(JSON.stringify(ws.last().sentJson)).not.toContain('look/_action');
  });

  it('asks again with the log subscribed anew, and gives null when it stays silent', async () => {
    const type = watch(client.getActionType('/look'));
    await refuse(NO_SERVICES);
    const logs = () => sent('subscribe', 'topic', '/rosout').map((m) => 'qos' in m);
    // Never with a `qos`: rosbridge shares one subscriber between all its
    // clients, so ours would be the app's too when it subscribes meanwhile.
    await pass(900);
    expect(asks()).toHaveLength(3);
    expect(logs()).toEqual([false, false, false]);
    await pass(2_600);
    expect(type()).toBe('pending');
    await pass(200);
    expect(type()).toBeNull();
    expect(asks()).toHaveLength(9);
    const { id } = asks()[0]!;
    expect(sent('unsubscribe', 'topic', FEEDBACK)).toHaveLength(9);
    expect(ws.last().sentJson.at(-1)).toMatchObject({ op: 'unsubscribe', topic: '/rosout', id });
  });

  // A bridge that does not know the topic yet accepts the wrong type, and would
  // then accept every later ask too, and refuse an app that has the right one.
  it('withdraws each wrong-typed subscribe at once, so none can stand', async () => {
    const type = watch(client.getActionType('/look'));
    await refuse(NO_SERVICES);
    await pass(900);
    const { id } = asks()[0]!;
    const onFeedback = ws.last().sentJson.filter((m) => m.topic === FEEDBACK);
    expect(onFeedback).toMatchObject(
      [1, 2, 3].flatMap(() => [
        { op: 'subscribe', id },
        { op: 'unsubscribe', id },
      ]),
    );
    await log(logLine(id));
    expect(type()).toBe(TYPE);
  });

  it("listens to the app's own log subscription first, and hands its lines on", async () => {
    const lines: unknown[] = [];
    client.subscribe('/rosout', (m) => lines.push(m));
    const before = sent('subscribe', 'topic', '/rosout').length;
    const type = watch(client.getActionType('/look'));
    await refuse(NO_SERVICES);
    expect(sent('subscribe', 'topic', '/rosout')).toHaveLength(before);
    await log(logLine(asks()[0]!.id));
    expect(type()).toBe(TYPE);
    expect(lines).toHaveLength(1);
    expect(sent('unsubscribe', 'topic', '/rosout')).toHaveLength(0);
  });

  it("reads its line even when the app's own cap drops it", async () => {
    const lines: unknown[] = [];
    client.subscribe('/rosout', (m) => lines.push(m), { maxFrequency: 1 });
    const type = watch(client.getActionType('/look'));
    await refuse(NO_SERVICES);
    await log('an unrelated line, which uses up the cap');
    await log(logLine(asks()[0]!.id));
    expect(lines).toHaveLength(1);
    expect(type()).toBe(TYPE);
  });

  it('two questions at once each get their own answer', async () => {
    const first = watch(client.getActionType('/look'));
    await refuse(NO_SERVICES);
    const second = watch(client.getActionType('/look'));
    await refuse(NO_SERVICES);
    await log(logLine(asks()[0]!.id));
    expect(first()).toBe(TYPE);
    await log(logLine(asks().at(-1)!.id));
    expect(second()).toBe(TYPE);
    expect(new Set(asks().map((m) => m.id)).size).toBe(2);
  });

  // Every frame written behind the teardown fence costs another fence.
  it.each(['before the refusal', 'while the log is read'])(
    'stops asking and rejects when the app disconnects %s',
    async (when) => {
      const type = watch(client.getActionType('/look'));
      await pass(0);
      if (when === 'while the log is read') await refuse(NO_SERVICES);
      const before = asks().length;
      const closing = client.disconnect();
      if (when === 'before the refusal') await refuse(NO_SERVICES);
      await pass(900);
      expect(asks()).toHaveLength(before);
      expect(String(type())).toContain('Not connected');
      await pass(5_000);
      await closing;
    },
  );

  it('rejects when not connected, or when the connection ends during either step', async () => {
    const calling = watch(client.getActionType('/look'));
    await pass(0);
    ws.last().simulateClose(1006, 'gone');
    await pass(0);
    expect(String(calling())).toContain('Not connected');
    await expect(client.getActionType('/look')).rejects.toThrow('Not connected');

    const again = client.connect('ws://localhost:9090');
    ws.last().simulateOpen();
    await again;
    const reading = watch(client.getActionType('/look'));
    await refuse(NO_SERVICES);
    ws.last().simulateClose(1006, 'gone');
    await pass(0);
    expect(String(reading())).toContain('Not connected');
  });
});
