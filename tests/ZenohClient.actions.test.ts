// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * ZenohClient `sendActionGoal`: under rmw_zenoh an action is its hidden
 * services (`send_goal`, `get_result`, `cancel_goal`) and topics
 * (`feedback`, `status`) under `<action>/_action/`, so a goal runs on the
 * composition Foxglove WebSocket uses (`sendComposedActionGoal`), over this
 * client's service calls and subscriptions. These tests hold the Zenoh side
 * to the same contract (ADR 0006, 0007, 0009, 0012, 0014, 0016, 0031).
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ZenohClient } from '../src/ZenohClient';
import { cdrPayloadCodec } from '../src/cdrPayload';
import { ActionGoalError } from '../src/errors';
import {
  DEFAULT_QOS,
  TYPE_HASH_NOT_SUPPORTED,
  endpointToken,
  nodeToken,
  type EndpointKind,
  type NodeInfo,
} from '../src/rmwZenoh/keyExpr';
import { SchemaSources } from '../src/schemaSources';
import type { ActionGoalHandle, ProtocolClientOptions } from '../src/types';
import { installMockWebSocket, type MockWebSocketHandle } from './_helpers/mock-websocket';
import { Router, sent, type SentRequest } from './zenoh/mockRouter';

const URL = 'ws://robot.local:7448';
const DOMAIN = 3;
const ACTION = '/count';
const ACTION_TYPE = 'my_robot/action/Count';
const ACTION_TEXT = 'int32 target\n---\nint32 total\n---\nint32 done';
const HUMBLE = TYPE_HASH_NOT_SUPPORTED;

const SEND_GOAL_DDS = 'my_robot::action::dds_::Count_SendGoal_';
const GET_RESULT_DDS = 'my_robot::action::dds_::Count_GetResult_';
const CANCEL_DDS = 'action_msgs::srv::dds_::CancelGoal_';
const FEEDBACK_DDS = 'my_robot::action::dds_::Count_FeedbackMessage_';
const STATUS_DDS = 'action_msgs::msg::dds_::GoalStatusArray_';

const key = (leg: string, dds: string, hash = HUMBLE) =>
  `${DOMAIN}${ACTION}/_action/${leg}/${dds}/${hash}`;
const SEND_GOAL_KEY = key('send_goal', SEND_GOAL_DDS);
const GET_RESULT_KEY = key('get_result', GET_RESULT_DDS);
const CANCEL_KEY = key('cancel_goal', CANCEL_DDS);
const FEEDBACK_KEY = key('feedback', FEEDBACK_DDS);
const STATUS_KEY = key('status', STATUS_DDS);

/** The action's types as the app's text defines them, on Humble. */
const texts = new SchemaSources({ [ACTION_TYPE]: ACTION_TEXT });
const codecOf = (name: string) => cdrPayloadCodec(texts.local(name, 'humble')!.defs);
const SEND_GOAL_REQUEST = codecOf(`${ACTION_TYPE}_SendGoal_Request`);
const SEND_GOAL_RESPONSE = codecOf(`${ACTION_TYPE}_SendGoal_Response`);
const GET_RESULT_REQUEST = codecOf(`${ACTION_TYPE}_GetResult_Request`);
const GET_RESULT_RESPONSE = codecOf(`${ACTION_TYPE}_GetResult_Response`);
const FEEDBACK = codecOf(`${ACTION_TYPE}_FeedbackMessage`);
const CANCEL_REQUEST = codecOf('action_msgs/srv/CancelGoal_Request');
const CANCEL_RESPONSE = codecOf('action_msgs/srv/CancelGoal_Response');
const STATUS = codecOf('action_msgs/msg/GoalStatusArray');

/** u64::MAX: the Timeout extension's "never", as rmw_zenoh sends it on get_result. */
const NO_DEADLINE = 0xffff_ffff_ffff_ffffn;

let mock: MockWebSocketHandle;

beforeEach(() => {
  vi.useFakeTimers();
  mock = installMockWebSocket();
});
afterEach(() => {
  mock.restore();
  vi.useRealTimers();
});

function node(): NodeInfo {
  return {
    domainId: DOMAIN,
    zid: 'c26adc9d8932fed91e0d0a47365cc5e7',
    nodeId: '0',
    enclave: '/',
    namespace: '/',
    name: 'server',
  };
}

function endpoint(kind: EndpointKind, name: string, ddsType: string, hash = HUMBLE): string {
  return endpointToken({
    node: node(),
    entityId: '1',
    kind,
    name,
    ddsType,
    hashSegment: hash,
    qos: { ...DEFAULT_QOS },
  });
}

/** The action server, as rmw_zenoh declares its five endpoints on Humble. */
const ACTION_SERVER = [
  endpoint('service-server', `${ACTION}/_action/send_goal`, SEND_GOAL_DDS),
  endpoint('service-server', `${ACTION}/_action/get_result`, GET_RESULT_DDS),
  endpoint('service-server', `${ACTION}/_action/cancel_goal`, CANCEL_DDS),
  endpoint('publisher', `${ACTION}/_action/feedback`, FEEDBACK_DDS),
  endpoint('publisher', `${ACTION}/_action/status`, STATUS_DDS),
];

function client(options: ProtocolClientOptions = {}) {
  const warnings: string[] = [];
  const c = new ZenohClient({
    latencyProbeMs: 0,
    schemaTexts: { [ACTION_TYPE]: ACTION_TEXT },
    ...options,
    logger: {
      log: () => {},
      warn: (...args: unknown[]) => warnings.push(args.map(String).join(' ')),
      error: () => {},
    },
  });
  return { c, warnings };
}

async function opened(c: ZenohClient): Promise<Router> {
  const done = c.connect(URL);
  const router = new Router(mock.last(), SEND_GOAL_KEY);
  router.open();
  await done;
  return router;
}

async function connected(c: ZenohClient, ...graph: string[]): Promise<Router> {
  const router = await opened(c);
  router.snapshot(nodeToken(node()), ...graph);
  return router;
}

const requestsTo = (router: Router, k: string): SentRequest[] =>
  sent(router.ws).requests.filter((r) => r.key === k);

/** Let the promise callbacks run; the timers are fake. */
const settle = () => vi.advanceTimersByTimeAsync(0);

/** A goal sent and its send_goal request read back: the id the client invented. */
async function dispatched(router: Router, handle: ActionGoalHandle) {
  void handle.outcome.catch(() => {});
  await settle();
  const [req] = requestsTo(router, SEND_GOAL_KEY);
  expect(req).toBeDefined();
  const decoded = SEND_GOAL_REQUEST.decode(req!.payload!);
  if (!decoded.ok) throw new Error(decoded.detail);
  const uuid = (decoded.message.goal_id as { uuid: Uint8Array }).uuid;
  return { req: req!, uuid, request: decoded.message };
}

const statusOf = (uuid: Uint8Array, status: number) =>
  STATUS.encode({
    status_list: [{ goal_info: { goal_id: { uuid }, stamp: { sec: 0, nanosec: 0 } }, status }],
  });

const accepted = (yes: boolean) =>
  SEND_GOAL_RESPONSE.encode({ accepted: yes, stamp: { sec: 1, nanosec: 0 } });

const resultOf = (status: number, total: number) =>
  GET_RESULT_RESPONSE.encode({ status, result: { total } });

describe('action discovery on Zenoh (ADR 0041)', () => {
  it('lists the actions the graph serves and gives the type of each', async () => {
    const { c } = client();
    await connected(c, ...ACTION_SERVER);
    await expect(c.getActionNames()).resolves.toEqual([ACTION]);
    await expect(c.getActionType(ACTION)).resolves.toBe(ACTION_TYPE);
    await expect(c.getActionType('/other')).resolves.toBeNull();
  });

  it('gives an empty list on a robot with no actions', async () => {
    const { c } = client();
    await connected(c);
    await expect(c.getActionNames()).resolves.toEqual([]);
  });

  it('waits for the first graph view', async () => {
    const { c } = client();
    const router = await opened(c);
    const names = c.getActionNames();
    const type = c.getActionType(ACTION);
    await settle();
    router.snapshot(nodeToken(node()), ...ACTION_SERVER);
    await expect(names).resolves.toEqual([ACTION]);
    await expect(type).resolves.toBe(ACTION_TYPE);
  });

  it('with no graph within 30 s the list rejects as timed out and the type is null', async () => {
    const { c } = client();
    await opened(c);
    const names = c.getActionNames().catch((e: unknown) => e);
    const type = c.getActionType(ACTION);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(String(await names)).toContain('30 s');
    await expect(type).resolves.toBeNull();
  });

  it('with the graph read but nodes on two domains, the list rejects naming domainId', async () => {
    const { c } = client();
    const router = await opened(c);
    router.snapshot(nodeToken(node()), nodeToken({ ...node(), domainId: 77 }));
    const names = c.getActionNames().catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(String(await names)).toContain('domainId');
    expect(String(await names)).not.toContain('did not arrive');
  });

  it('servers that disagree on the type list the action once, with no type', async () => {
    const { c } = client();
    const other = 'other_robot::action::dds_::Count_SendGoal_';
    await connected(
      c,
      ...ACTION_SERVER,
      endpoint('service-server', `${ACTION}/_action/send_goal`, other),
    );
    await expect(c.getActionNames()).resolves.toEqual([ACTION]);
    await expect(c.getActionType(ACTION)).resolves.toBeNull();
  });

  it('rejects both when not connected, or when the connection ends during the wait', async () => {
    const { c } = client();
    await expect(c.getActionNames()).rejects.toThrow('Not connected');
    await expect(c.getActionType(ACTION)).rejects.toThrow('Not connected');
    await opened(c);
    const names = c.getActionNames().catch((e: unknown) => e);
    const type = c.getActionType(ACTION).catch((e: unknown) => e);
    void c.disconnect();
    await settle();
    expect(String(await names)).toContain('Not connected');
    expect(String(await type)).toContain('Not connected');
  });
});

describe('sendActionGoal on Zenoh: dispatch and acceptance', () => {
  it('sends the goal nested under the rosidl wrapper, with a client-invented id', async () => {
    const { c } = client();
    const router = await connected(c, ...ACTION_SERVER);
    const { request, uuid } = await dispatched(
      router,
      c.sendActionGoal(ACTION, ACTION_TYPE, { target: 5 }),
    );
    expect(uuid).toHaveLength(16);
    expect(request).toEqual({ goal_id: { uuid }, goal: { target: 5 } });
  });

  it('accepts from the send_goal answer', async () => {
    const { c } = client();
    const router = await connected(c, ...ACTION_SERVER);
    const handle = c.sendActionGoal(ACTION, ACTION_TYPE, { target: 5 });
    const { req } = await dispatched(router, handle);
    router.answer(req.rid, accepted(true));
    await expect(handle.acceptance).resolves.toBe('accepted');
  });

  it('a refused goal rejects as rejected, and acceptance agrees', async () => {
    const { c } = client();
    const router = await connected(c, ...ACTION_SERVER);
    const handle = c.sendActionGoal(ACTION, ACTION_TYPE, { target: 5 });
    const { req } = await dispatched(router, handle);
    router.answer(req.rid, accepted(false));
    await expect(handle.outcome).rejects.toMatchObject({ reason: 'rejected' });
    await expect(handle.acceptance).resolves.toBe('rejected');
  });

  it('send_goal carries no deadline: a lost answer is covered by the status watch', async () => {
    const { c } = client();
    const router = await connected(c, ...ACTION_SERVER);
    const handle = c.sendActionGoal(ACTION, ACTION_TYPE, { target: 5 });
    const { req, uuid } = await dispatched(router, handle);
    expect(req.timeoutMs).toBe(NO_DEADLINE);
    let settled = false;
    void handle.outcome.then(
      () => (settled = true),
      () => (settled = true),
    );
    // Past the 30 s call default, inside the mock router's 60 s lease.
    await vi.advanceTimersByTimeAsync(50_000);
    expect(settled).toBe(false);
    router.put(STATUS_KEY, statusOf(uuid, 2));
    await expect(handle.acceptance).resolves.toBe('accepted');
  });

  it('rejects unavailable when the robot serves no send_goal for the action', async () => {
    const { c } = client();
    const router = await connected(c);
    const handle = c.sendActionGoal(ACTION, ACTION_TYPE, { target: 5 });
    await expect(handle.outcome).rejects.toMatchObject({ reason: 'unavailable' });
    await expect(handle.acceptance).resolves.toBe('unobservable');
    expect(requestsTo(router, SEND_GOAL_KEY)).toHaveLength(0);
  });

  it('send_goal servers that disagree on the type reject server-error, naming both', async () => {
    const { c } = client();
    const otherServer = endpointToken({
      node: node(),
      entityId: '2',
      kind: 'service-server',
      name: `${ACTION}/_action/send_goal`,
      ddsType: 'other_robot::action::dds_::Count_SendGoal_',
      hashSegment: HUMBLE,
      qos: { ...DEFAULT_QOS },
    });
    const router = await connected(c, ...ACTION_SERVER, otherServer);
    const handle = c.sendActionGoal(ACTION, ACTION_TYPE, { target: 5 });
    const error = await handle.outcome.catch((e: unknown) => e);
    expect(error).toMatchObject({ reason: 'server-error' });
    expect((error as ActionGoalError).detail).toMatch(/disagree on its type/);
    expect(requestsTo(router, SEND_GOAL_KEY)).toHaveLength(0);
  });

  it('waits for the first graph view, then sends', async () => {
    const { c } = client();
    const router = await opened(c);
    const handle = c.sendActionGoal(ACTION, ACTION_TYPE, { target: 5 });
    void handle.outcome.catch(() => {});
    await settle();
    expect(requestsTo(router, SEND_GOAL_KEY)).toHaveLength(0);
    router.snapshot(nodeToken(node()), ...ACTION_SERVER);
    await dispatched(router, handle);
  });

  it('waits, as a service call does, while the view is in but no domain is in use yet', async () => {
    const { c } = client();
    const router = await opened(c);
    router.snapshot();
    const handle = c.sendActionGoal(ACTION, ACTION_TYPE, { target: 5 });
    let settled = false;
    void handle.outcome.then(
      () => (settled = true),
      () => (settled = true),
    );
    await settle();
    expect(settled).toBe(false);
    router.declare(10, nodeToken(node()));
    ACTION_SERVER.forEach((token, i) => router.declare(11 + i, token));
    await dispatched(router, handle);
  });

  it('a graph with no domain in use after 30 s rejects unavailable', async () => {
    const { c } = client();
    const router = await opened(c);
    router.snapshot();
    const handle = c.sendActionGoal(ACTION, ACTION_TYPE, { target: 5 });
    let reason: unknown = 'pending';
    void handle.outcome.catch((e: unknown) => (reason = (e as ActionGoalError).reason));
    await vi.advanceTimersByTimeAsync(31_000);
    expect(reason).toBe('unavailable');
  });

  it('send_goal feeds onLatency; neither get_result does', async () => {
    const samples: number[] = [];
    const { c } = client({ onLatency: (ms) => samples.push(ms) });
    const router = await connected(c, ...ACTION_SERVER);
    const handle = c.sendActionGoal(ACTION, ACTION_TYPE, { target: 5 });
    const { req, uuid } = await dispatched(router, handle);
    await vi.advanceTimersByTimeAsync(7);
    router.answer(req.rid, accepted(true));
    await settle();
    expect(samples).toEqual([7]);
    router.put(STATUS_KEY, statusOf(uuid, 2));
    const [standing] = requestsTo(router, GET_RESULT_KEY);
    await vi.advanceTimersByTimeAsync(500);
    router.answer(standing!.rid, resultOf(4, 9));
    await handle.outcome;
    expect(samples).toEqual([7]);
  });
});

describe('sendActionGoal on Zenoh: the result', () => {
  it('the first status naming the goal arms an unbounded get_result; its answer is the outcome', async () => {
    const { c } = client();
    const router = await connected(c, ...ACTION_SERVER);
    const handle = c.sendActionGoal(ACTION, ACTION_TYPE, { target: 5 });
    const { uuid } = await dispatched(router, handle);
    expect(requestsTo(router, GET_RESULT_KEY)).toHaveLength(0);
    router.put(STATUS_KEY, statusOf(uuid, 2));
    const [standing] = requestsTo(router, GET_RESULT_KEY);
    expect(standing).toBeDefined();
    expect(standing!.timeoutMs).toBe(NO_DEADLINE);
    expect(GET_RESULT_REQUEST.decode(standing!.payload!)).toEqual({
      ok: true,
      message: { goal_id: { uuid } },
    });
    router.answer(standing!.rid, resultOf(4, 9));
    await expect(handle.outcome).resolves.toEqual({ status: 4, result: { total: 9 } });
    await expect(handle.acceptance).resolves.toBe('accepted');
  });

  it('a result outliving the 30 s call default still arrives', async () => {
    const { c } = client();
    const router = await connected(c, ...ACTION_SERVER);
    const handle = c.sendActionGoal(ACTION, ACTION_TYPE, { target: 5 });
    const { uuid } = await dispatched(router, handle);
    router.put(STATUS_KEY, statusOf(uuid, 2));
    const [standing] = requestsTo(router, GET_RESULT_KEY);
    // Past the 30 s call default, inside the mock router's 60 s lease.
    await vi.advanceTimersByTimeAsync(50_000);
    router.answer(standing!.rid, resultOf(4, 1));
    await expect(handle.outcome).resolves.toEqual({ status: 4, result: { total: 1 } });
  });

  it('feedback for this goal reaches onFeedback, lifted; another goal’s does not', async () => {
    const { c } = client();
    const router = await connected(c, ...ACTION_SERVER);
    const got: unknown[] = [];
    const handle = c.sendActionGoal(
      ACTION,
      ACTION_TYPE,
      { target: 5 },
      {
        onFeedback: (f) => got.push(f),
      },
    );
    const { uuid } = await dispatched(router, handle);
    const other = new Uint8Array(16).fill(7);
    router.put(FEEDBACK_KEY, FEEDBACK.encode({ goal_id: { uuid: other }, feedback: { done: 1 } }));
    router.put(FEEDBACK_KEY, FEEDBACK.encode({ goal_id: { uuid }, feedback: { done: 3 } }));
    await settle(); // latest-only delivers on the next tick
    expect(got).toEqual([{ done: 3 }]);
    await expect(handle.acceptance).resolves.toBe('accepted');
  });

  it('cancel sends cancel_goal with our id; the standing get_result settles it canceled', async () => {
    const { c } = client();
    const router = await connected(c, ...ACTION_SERVER);
    const handle = c.sendActionGoal(ACTION, ACTION_TYPE, { target: 5 });
    const { uuid } = await dispatched(router, handle);
    router.put(STATUS_KEY, statusOf(uuid, 2));
    handle.cancel();
    await settle();
    const [cancel] = requestsTo(router, CANCEL_KEY);
    expect(cancel).toBeDefined();
    expect(CANCEL_REQUEST.decode(cancel!.payload!)).toMatchObject({
      ok: true,
      message: { goal_info: { goal_id: { uuid } } },
    });
    router.answer(cancel!.rid, CANCEL_RESPONSE.encode({ return_code: 0, goals_canceling: [] }));
    const [standing] = requestsTo(router, GET_RESULT_KEY);
    router.answer(standing!.rid, resultOf(5, 0));
    await expect(handle.outcome).resolves.toMatchObject({ status: 5 });
  });

  it('a goal the status stops naming is probed once; status 0 settles it unknown', async () => {
    const { c } = client();
    const router = await connected(c, ...ACTION_SERVER);
    const handle = c.sendActionGoal(ACTION, ACTION_TYPE, { target: 5 });
    const { uuid } = await dispatched(router, handle);
    router.put(STATUS_KEY, statusOf(uuid, 2));
    router.put(STATUS_KEY, STATUS.encode({ status_list: [] }));
    const [, probe] = requestsTo(router, GET_RESULT_KEY);
    expect(probe).toBeDefined();
    expect(probe!.timeoutMs).toBe(31_000n);
    router.answer(probe!.rid, resultOf(0, 0));
    await expect(handle.outcome).resolves.toMatchObject({ status: 0 });
  });

  it('a standing get_result ended with no reply (the server died) rejects server-error', async () => {
    const { c } = client();
    const router = await connected(c, ...ACTION_SERVER);
    const handle = c.sendActionGoal(ACTION, ACTION_TYPE, { target: 5 });
    const { uuid, req } = await dispatched(router, handle);
    router.answer(req.rid, accepted(true));
    router.put(STATUS_KEY, statusOf(uuid, 2));
    const [standing] = requestsTo(router, GET_RESULT_KEY);
    router.final(standing!.rid);
    const error = await handle.outcome.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ActionGoalError);
    expect(error).toMatchObject({ reason: 'server-error' });
    expect((error as ActionGoalError).detail).toMatch(/gave no answer/);
  });

  it('a disconnect rejects disconnected; with no evidence acceptance is unobservable', async () => {
    const { c } = client();
    const router = await connected(c, ...ACTION_SERVER);
    const handle = c.sendActionGoal(ACTION, ACTION_TYPE, { target: 5 });
    await dispatched(router, handle);
    const closed = c.disconnect();
    await expect(handle.outcome).rejects.toMatchObject({ reason: 'disconnected' });
    await expect(handle.acceptance).resolves.toBe('unobservable');
    await closed;
  });

  it('a settled goal leaves no call pending', async () => {
    const { c } = client();
    const router = await connected(c, ...ACTION_SERVER);
    const handle = c.sendActionGoal(ACTION, ACTION_TYPE, { target: 5 });
    const { uuid } = await dispatched(router, handle);
    // The send_goal answer is lost: its unbounded call must not outlive the goal.
    router.put(STATUS_KEY, statusOf(uuid, 2));
    const [standing] = requestsTo(router, GET_RESULT_KEY);
    router.answer(standing!.rid, resultOf(4, 9));
    await handle.outcome;
    const pending = (c as unknown as { pendingServiceCalls: { size: number } }).pendingServiceCalls;
    expect(pending.size).toBe(0);
  });
});

/**
 * On Jazzy and later the send_goal definition may come only from the
 * server's node. The goal's shape (nested or flat) is read from that
 * definition, so the client asks before it writes the goal.
 */
describe('sendActionGoal on Zenoh: the definition from the robot', () => {
  const bundled = new SchemaSources();
  const TD = 'type_description_interfaces/srv/GetTypeDescription';
  const TD_DDS = 'type_description_interfaces::srv::dds_::GetTypeDescription_';
  const TD_HASH = bundled.local(`${TD}_Request`, 'current')!.serviceTypeHash!()!;
  const TD_RESPONSE = cdrPayloadCodec(bundled.local(`${TD}_Response`, 'current')!.defs);
  const TD_KEY = `${DOMAIN}/server/get_type_description/${TD_DDS}/${TD_HASH}`;
  const TD_SERVER = endpoint('service-server', '/server/get_type_description', TD_DDS, TD_HASH);
  const REPLIES: Record<string, { description: unknown }> = JSON.parse(
    readFileSync(
      fileURLToPath(
        new globalThis.URL(
          './fixtures/rmw-zenoh/jazzy-action-type-descriptions.json',
          import.meta.url,
        ),
      ),
      'utf8',
    ).replace(/tf2_msgs\/action\/LookupTransform/g, 'my_robot/action/Lookup'),
    (k, v: unknown) =>
      (k === 'capacity' || k === 'string_capacity') && typeof v === 'number' ? BigInt(v) : v,
  );
  const LOOKUP = 'my_robot/action/Lookup';
  const sides = new SchemaSources({
    [LOOKUP]:
      'string target_frame\nstring source_frame\nbuiltin_interfaces/Time source_time\n' +
      'builtin_interfaces/Duration timeout\nbuiltin_interfaces/Time target_time\n' +
      'string fixed_frame\nbool advanced\n---\nbool ok\n---\n',
  });
  const SEND_GOAL = `${LOOKUP}_SendGoal`;
  const HASH = sides.local(`${SEND_GOAL}_Request`, 'current')!.serviceTypeHash!()!;
  const LOOKUP_SEND_GOAL_KEY = `${DOMAIN}/lookup/_action/send_goal/my_robot::action::dds_::Lookup_SendGoal_/${HASH}`;
  const SERVER = endpoint(
    'service-server',
    '/lookup/_action/send_goal',
    'my_robot::action::dds_::Lookup_SendGoal_',
    HASH,
  );

  it('asks the server node for send_goal first, then sends the goal nested', async () => {
    const { c } = client({ schemaTexts: {} });
    const router = await connected(c, SERVER, TD_SERVER);
    const handle = c.sendActionGoal('/lookup', LOOKUP, { target_frame: 'map', advanced: true });
    void handle.outcome.catch(() => {});
    await settle();
    expect(requestsTo(router, LOOKUP_SEND_GOAL_KEY)).toHaveLength(0);
    const [ask] = requestsTo(router, TD_KEY);
    expect(ask).toBeDefined();
    router.answer(
      ask!.rid,
      TD_RESPONSE.encode({
        successful: true,
        failure_reason: '',
        type_description: REPLIES[SEND_GOAL]!.description,
        type_sources: [],
        extra_information: [],
      }),
    );
    await settle();
    const [req] = requestsTo(router, LOOKUP_SEND_GOAL_KEY);
    expect(req).toBeDefined();
    const request = cdrPayloadCodec(sides.local(`${SEND_GOAL}_Request`, 'current')!.defs);
    expect(request.decode(req!.payload!)).toMatchObject({
      ok: true,
      message: { goal: { target_frame: 'map', advanced: true } },
    });
  });

  const described = () =>
    TD_RESPONSE.encode({
      successful: true,
      failure_reason: '',
      type_description: REPLIES[SEND_GOAL]!.description,
      type_sources: [],
      extra_information: [],
    });

  it('a node that does not describe send_goal in time fails the goal; nothing is written', async () => {
    const { c } = client({ schemaTexts: {} });
    const router = await connected(c, SERVER, TD_SERVER);
    const handle = c.sendActionGoal('/lookup', LOOKUP, { target_frame: 'map', advanced: true });
    void handle.outcome.catch(() => {});
    await settle();
    expect(requestsTo(router, TD_KEY)).toHaveLength(1);
    // The ask goes unanswered past its 5 s. The goal's own subscriptions
    // must not let the node be asked again: the goal was shaped without a
    // definition, and a second answer would encode it against one.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(requestsTo(router, TD_KEY)).toHaveLength(1);
    expect(requestsTo(router, LOOKUP_SEND_GOAL_KEY)).toHaveLength(0);
    await expect(handle.outcome).rejects.toBeInstanceOf(ActionGoalError);
  });

  it('a node that never describes send_goal fails the goal within 30 s, though the app keeps calling', async () => {
    const { c } = client({ schemaTexts: {} });
    const router = await connected(c, SERVER, TD_SERVER);
    const handle = c.sendActionGoal('/lookup', LOOKUP, { target_frame: 'map', advanced: true });
    let reason: unknown = 'pending';
    void handle.outcome.catch((e: unknown) => (reason = (e as ActionGoalError).reason));
    // A dashboard polling a service every 2 s lets the node be asked again each time.
    for (let t = 0; t < 32_000; t += 2_000) {
      void c.callService('/elsewhere', {}).catch(() => {});
      await vi.advanceTimersByTimeAsync(2_000);
    }
    expect(reason).toBe('server-error');
    expect(requestsTo(router, LOOKUP_SEND_GOAL_KEY)).toHaveLength(0);
  });

  it('a description the app keeps letting be asked again fails the goal at 30 s, unsent', async () => {
    const { c } = client({ schemaTexts: {} });
    const router = await connected(c, SERVER, TD_SERVER);
    const handle = c.sendActionGoal('/lookup', LOOKUP, { target_frame: 'map', advanced: true });
    let reason: unknown = 'pending';
    void handle.outcome.catch((e: unknown) => (reason = (e as ActionGoalError).reason));
    await settle();
    const kept = (c as unknown as { robotDefinitions: { kept: Map<string, Kept> } })
      .robotDefinitions.kept;
    type Kept = { failures: Map<string, unknown> };
    // Each ask times out, and each time the app calls a service in the
    // moment between the timeout being kept and the goal going on.
    for (let i = 0; i < 7 && reason === 'pending'; i++) {
      vi.advanceTimersByTime(5_000);
      await new Promise<void>((resolve) => {
        let ticks = 0;
        const tick = () => {
          const failed = [...kept.values()].some((k) => k.failures.size > 0);
          if (failed) void c.callService('/elsewhere', {}).catch(() => {});
          if (failed || ++ticks > 1000) resolve();
          else queueMicrotask(tick);
        };
        queueMicrotask(tick);
      });
      await settle();
    }
    expect(reason).toBe('server-error');
    expect(requestsTo(router, TD_KEY).length).toBeGreaterThan(2);
    expect(requestsTo(router, LOOKUP_SEND_GOAL_KEY)).toHaveLength(0);
  });

  it('a timeout the app forgets while the goal waits is asked again before the goal is written', async () => {
    const { c } = client({ schemaTexts: {} });
    const router = await connected(c, SERVER, TD_SERVER);
    const handle = c.sendActionGoal('/lookup', LOOKUP, { target_frame: 'map', advanced: true });
    void handle.outcome.catch(() => {});
    await settle();
    // The ask times out. Once its timeout is kept, and before the held goal
    // goes on, the app calls a service, which lets the node be asked again.
    const kept = (c as unknown as { robotDefinitions: { kept: Map<string, unknown> } })
      .robotDefinitions.kept;
    vi.advanceTimersByTime(5_000);
    await new Promise<void>((resolve, reject) => {
      let ticks = 0;
      const tick = () => {
        if (kept.size > 0) {
          void c.callService('/elsewhere', {}).catch(() => {});
          resolve();
        } else if (++ticks > 1000) reject(new Error('the timeout was never kept'));
        else queueMicrotask(tick);
      };
      queueMicrotask(tick);
    });
    await settle();
    expect(requestsTo(router, LOOKUP_SEND_GOAL_KEY)).toHaveLength(0);
    const [, again] = requestsTo(router, TD_KEY);
    expect(again).toBeDefined();
    router.answer(again!.rid, described());
    await settle();
    const [req] = requestsTo(router, LOOKUP_SEND_GOAL_KEY);
    expect(req).toBeDefined();
    const request = cdrPayloadCodec(sides.local(`${SEND_GOAL}_Request`, 'current')!.defs);
    expect(request.decode(req!.payload!)).toMatchObject({
      ok: true,
      message: { goal: { target_frame: 'map', advanced: true } },
    });
  });
});
