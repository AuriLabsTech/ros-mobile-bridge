// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * Reading an action's type on rosbridge (ADR 0041).
 *
 * rosapi has a call for it, and that call stops rosapi, so it is never made.
 * What is left is what rosbridge says when it refuses something:
 *
 * 1. A call to `<action>/_action/get_result` without a type. rosbridge looks
 *    for the type among the package's services, does not find it there, and
 *    names it in the refusal. Nothing reaches the action server.
 * 2. When the package has no services at all, that refusal names only the
 *    package. A subscription to `<action>/_action/feedback` with a wrong type
 *    is refused too, naming the right one, but rosbridge writes that refusal
 *    only to its log, so it is read back from `/rosout`.
 *
 * Internal; not exported from the package.
 */

const LOG_TOPIC = '/rosout';

/**
 * How often, and how many times, the refusal is provoked while waiting to read
 * it. Each ask subscribes `/rosout` anew, because a Humble bridge often does not
 * deliver its log to a new subscription, and repeating only the refused
 * subscribe helps less. From Jazzy on, the first ask is read.
 *
 * The subscribe never carries a `qos`, although one for new lines only is read
 * faster on Humble. rosbridge shares one subscriber per topic between all its
 * clients and the first one's `qos` stays, so an app that subscribed `/rosout`
 * during the read kept ours, which goes silent on a bridge that has run for a
 * while (4 of 4 on Jazzy, with none lost without the `qos`).
 */
const LOG_ASK_INTERVAL_MS = 400;
const LOG_ASKS = 9;

/** What the read needs from the client. */
export interface ActionTypePort {
  /** The error text of a call without a type, or `null` for an answer or silence. */
  refusalOf(service: string): Promise<string | null>;
  send(frame: Record<string, unknown>): void;
  /** Whether the app holds its own subscription to `topic`. */
  appHolds(topic: string): boolean;
  /**
   * Hand every incoming frame that contains `id` to `heard`, until the
   * returned function is called. `ended` is called when the connection ends.
   */
  listen(id: string, heard: (frame: string) => void, ended: () => void): () => void;
}

/** The action's type, or `null` when the robot does not give it away. */
export async function readActionType(port: ActionTypePort, action: string): Promise<string | null> {
  // rosbridge resolves a relative name for the call and not for the subscribe,
  // which would then find no type to refuse the wrong one with, and stand.
  if (!action.startsWith('/')) return null;
  const refusal = await port.refusalOf(`${action}/_action/get_result`);
  if (refusal === null) return null;
  const named = /^Unable to import srv class (\w+)_GetResult from package (\w+)\./.exec(refusal);
  if (named) return `${named[2]}/action/${named[1]}`;
  if (!/^Unable to import (\w+)\.srv from package \1\./.test(refusal)) return null;
  return readTypeFromLog(port, `${action}/_action/feedback`);
}

function readTypeFromLog(port: ActionTypePort, feedback: string): Promise<string | null> {
  // The log carries every client's refusals, so the id has to be ours alone.
  const id = `action_type:${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
  return new Promise((resolve) => {
    let asks = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onLog = false;

    const finish = (type: string | null): void => {
      clearTimeout(timer);
      stopListening();
      resolve(type);
    };
    // Always by id: without one, rosbridge drops the app's subscription too.
    const leave = (): void => {
      if (onLog) port.send({ op: 'unsubscribe', topic: LOG_TOPIC, id });
    };
    const stopListening = port.listen(
      id,
      (frame) => {
        const type = typeInLogFrame(frame, id, feedback);
        if (type === null) return;
        leave();
        finish(type);
      },
      () => finish(null),
    );

    const ask = (): void => {
      if (asks === LOG_ASKS) {
        leave();
        finish(null);
        return;
      }
      asks++;
      // An app that reads the log already gets the line. Subscribing beside it
      // can replay old lines to the app, so that waits for a failed ask.
      if (asks > 1 || !port.appHolds(LOG_TOPIC)) {
        if (onLog) port.send({ op: 'unsubscribe', topic: LOG_TOPIC, id });
        port.send({ op: 'subscribe', topic: LOG_TOPIC, id, type: 'rcl_interfaces/msg/Log' });
        onLog = true;
      }
      // Withdrawn at once: a bridge that does not know the topic yet accepts the
      // wrong type, and while that stands it refuses no later ask, only the
      // clients that have the right type.
      port.send({ op: 'subscribe', topic: feedback, id, type: 'std_msgs/msg/Empty' });
      port.send({ op: 'unsubscribe', topic: feedback, id });
      timer = setTimeout(ask, LOG_ASK_INTERVAL_MS);
    };
    ask();
  });
}

/** The action type in a `/rosout` frame that refuses our own `feedback` subscription. */
function typeInLogFrame(frame: string, id: string, feedback: string): string | null {
  const { op, topic, msg } = JSON.parse(frame) as {
    op?: unknown;
    topic?: unknown;
    msg?: { msg?: unknown };
  };
  const line = op === 'publish' && topic === LOG_TOPIC ? msg?.msg : undefined;
  if (typeof line !== 'string') return null;
  if (!line.includes(`[id: ${id}]`) || !line.includes(` topic ${feedback} with type `)) return null;
  return /already established with type (\w+\/action\/\w+)_FeedbackMessage/.exec(line)?.[1] ?? null;
}
