// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * The two waits that keep a topic's first and last message from being lost on
 * a bridge, shared by the Foxglove and rosbridge clients (internal, not
 * exported; ADR 0042).
 *
 * - {@link FirstMessageWait}: a new ROS publisher is not heard until the
 *   robot's subscribers have found it, so a topic's first message waits until
 *   {@link FIRST_MESSAGE_WAIT_MS} after the topic was announced.
 * - {@link waitBeforeClose}: an intentional close finishes that wait, then
 *   closes only once the bridge has shown it worked through what was written.
 *
 * The client supplies how it writes and how it asks the bridge a question.
 * This module owns the order, the timings and what ends each wait. Zenoh uses
 * neither: there the client is itself the publisher.
 *
 * Both are timed on the clock that never steps, so a phone that syncs its
 * time meanwhile does not cut them short.
 */

import { steadyNowMs } from './robotTime';

/**
 * How long after its announcement a topic's first message waits. Measured:
 * with no wait, 4 to 26 of 40 first messages were lost to best-effort
 * subscribers on Fast DDS; the slowest listener took 61 ms; with 150 ms none
 * was lost. Neither bridge can say that a listener exists.
 */
export const FIRST_MESSAGE_WAIT_MS = 150;

/** The longest a close waits for the bridge's answers after the last write. */
export const CLOSE_ANSWER_LIMIT_MS = 2_000;

/** A promise that settles after `ms`, and the way to drop its timer. */
function delay(ms: number): { over: Promise<void>; cancel: () => void } {
  let timer!: ReturnType<typeof setTimeout>;
  const over = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  return { over, cancel: () => clearTimeout(timer) };
}

interface WaitingTopic<M> {
  /** What was published meanwhile, in publish order. */
  messages: M[];
  /** When the wait ends; `null` while the topic is still to be announced. */
  dueAt: number | null;
  timer: ReturnType<typeof setTimeout> | null;
}

/**
 * Topics too new to publish on, each with what was published meanwhile.
 *
 * A topic enters with {@link announced}, called when its announcement is
 * written, or with {@link begin} when that write is itself still to come. It
 * leaves once, by the end of its wait, by {@link end} or by {@link clear}.
 */
export class FirstMessageWait<M> {
  private readonly topics = new Map<string, WaitingTopic<M>>();
  private whenEmptied: Array<() => void> = [];

  /**
   * @param deliver Writes a topic's messages, in order, when its wait ends.
   *   Called only with at least one message, after the topic has left the
   *   wait, so a publish made from inside it goes straight out. It must not
   *   throw: it runs on a timer, with no caller to reach.
   */
  constructor(private readonly deliver: (topic: string, messages: M[]) => void) {}

  /** Whether any message is still kept. */
  get holding(): boolean {
    for (const waiting of this.topics.values()) if (waiting.messages.length > 0) return true;
    return false;
  }

  /** Whether a message on `topic` is still kept. */
  holds(topic: string): boolean {
    return (this.topics.get(topic)?.messages.length ?? 0) > 0;
  }

  /** `topic` will be announced later: keep its messages, count nothing yet. */
  begin(topic: string): void {
    this.end(topic);
    this.topics.set(topic, { messages: [], dueAt: null, timer: null });
  }

  /** The announcement of `topic` was just written: its wait counts from now. */
  announced(topic: string): void {
    const waiting = this.topics.get(topic) ?? { messages: [], dueAt: null, timer: null };
    if (waiting.timer !== null) clearTimeout(waiting.timer);
    waiting.dueAt = steadyNowMs() + FIRST_MESSAGE_WAIT_MS;
    waiting.timer = setTimeout(() => this.release(topic), FIRST_MESSAGE_WAIT_MS);
    this.topics.set(topic, waiting);
  }

  /**
   * Keep `message` if `topic` is still too new, and say whether it was kept.
   *
   * Kept as it is now: an app may change the object before the wait ends, and
   * a publish sends what it was called with. Both bridges take JSON, so a JSON
   * copy is what would have been written. A message JSON cannot hold throws
   * here, to the caller of the publish.
   */
  keep(topic: string, message: M): boolean {
    this.releaseIfDue(topic);
    const waiting = this.topics.get(topic);
    if (waiting === undefined) return false;
    waiting.messages.push(JSON.parse(JSON.stringify(message)) as M);
    return true;
  }

  /**
   * End the waits whose time has passed on the clock, without their timers. A
   * paused Android app runs no timer but still gets the bridge's answers, so
   * a close calls this first and on each answer.
   */
  releaseDue(): void {
    for (const topic of [...this.topics.keys()]) this.releaseIfDue(topic);
  }

  private releaseIfDue(topic: string): void {
    const dueAt = this.topics.get(topic)?.dueAt ?? null;
    if (dueAt !== null && dueAt <= steadyNowMs()) this.release(topic);
  }

  /** End the wait of `topic` now and give its messages to the caller to write. */
  end(topic: string): M[] {
    const waiting = this.topics.get(topic);
    if (waiting === undefined) return [];
    if (waiting.timer !== null) clearTimeout(waiting.timer);
    this.topics.delete(topic);
    this.settleIfEmptied();
    return waiting.messages;
  }

  /** Drop everything unsent: the connection it was for is gone. */
  clear(): void {
    for (const waiting of this.topics.values()) {
      if (waiting.timer !== null) clearTimeout(waiting.timer);
    }
    this.topics.clear();
    this.settleIfEmptied();
  }

  /** Settles once no message is kept, sent or dropped alike. */
  emptied(): Promise<void> {
    if (!this.holding) return Promise.resolve();
    return new Promise((resolve) => this.whenEmptied.push(resolve));
  }

  private release(topic: string): void {
    const waiting = this.topics.get(topic);
    if (waiting === undefined) return;
    if (waiting.timer !== null) clearTimeout(waiting.timer);
    this.topics.delete(topic);
    try {
      if (waiting.messages.length > 0) this.deliver(topic, waiting.messages);
    } finally {
      this.settleIfEmptied();
    }
  }

  private settleIfEmptied(): void {
    if (this.whenEmptied.length === 0 || this.holding) return;
    const waiting = this.whenEmptied;
    this.whenEmptied = [];
    for (const settle of waiting) settle();
  }
}

/** What a client supplies to close on the bridge's answers. */
export interface ClosingPort {
  /** Whether the connection being closed is still there to write on. */
  isOpen(): boolean;
  /** Whether the bridge has a question it can be asked now. */
  canAsk(): boolean;
  /**
   * Write one question behind everything written so far. Resolves `true` on
   * any answer, `false` when none came within `limitMs` or the connection
   * ended. Never rejects, unless the write itself throws.
   */
  ask(limitMs: number): Promise<boolean>;
  /** Write the announcements due by the clock whose timer has not run. */
  announceDue(): void;
  /** Write what still waits for its tick (the control outbox). */
  writeQueued(): void;
  /** How long to keep the connection after the first answer. 0 closes on it. */
  readonly quietMs: number;
}

/**
 * Everything an intentional close waits for before the socket goes away.
 *
 * 1. Messages in a first-message wait go out in their time. The bridge's
 *    answers time that beside the ordinary timers, and whichever ends first
 *    wins: a delayed timer does not run in a paused Android app, and an
 *    incoming message still does.
 * 2. Then one question goes out behind the last write. Its answer shows the
 *    bridge reached that point.
 * 3. Then the connection stays `quietMs` longer, counted from that answer and
 *    timed the same two ways, for a bridge that answers before its publisher
 *    has delivered. Counted from the message instead, a late answer would
 *    close with nothing behind it.
 *
 * With no answer within {@link CLOSE_ANSWER_LIMIT_MS} of the last write it
 * returns anyway. One question is out at a time.
 */
export async function waitBeforeClose(wait: ClosingWait, port: ClosingPort): Promise<void> {
  // No await with nothing waiting: the question then leaves in the tick of the
  // disconnect(), before the system can freeze the app. So does what is
  // overdue because its timer has not run.
  port.announceDue();
  wait.releaseDue();
  if (wait.holding) await finishFirstMessages(wait, port);
  if (!port.isOpen()) return;
  port.writeQueued();
  await waitForDelivery(port);
}

/**
 * Steps 2 and 3 of {@link waitBeforeClose}, for a teardown behind messages
 * already written. The first question is written before this returns.
 */
export async function waitForDelivery(port: DeliveryPort): Promise<void> {
  const deadline = steadyNowMs() + CLOSE_ANSWER_LIMIT_MS;
  if (port.canAsk() && !(await port.ask(CLOSE_ANSWER_LIMIT_MS))) return;
  if (port.quietMs > 0) await stayQuiet(port, deadline);
}

type DeliveryPort = Pick<ClosingPort, 'isOpen' | 'canAsk' | 'ask' | 'quietMs'>;

type ClosingWait = Pick<FirstMessageWait<unknown>, 'holding' | 'emptied' | 'releaseDue'>;

/** Step 1 of {@link waitBeforeClose}: returns once no first message waits. */
async function finishFirstMessages(wait: ClosingWait, port: ClosingPort): Promise<void> {
  while (port.isOpen() && wait.holding) {
    if (!port.canAsk()) {
      await wait.emptied();
      continue;
    }
    const answered = await Promise.race([
      port.ask(CLOSE_ANSWER_LIMIT_MS),
      wait.emptied().then(() => false),
    ]);
    if (!answered) {
      // Unanswered, or the timers were first: they finish the wait.
      await wait.emptied();
      continue;
    }
    port.announceDue();
    wait.releaseDue();
  }
}

/**
 * Step 3 of {@link waitBeforeClose}: `quietMs` from now, on the timer or on
 * answers, whichever ends first. Asks nothing past `deadline`.
 */
async function stayQuiet(port: DeliveryPort, deadline: number): Promise<void> {
  const quietUntil = steadyNowMs() + port.quietMs;
  const quiet = delay(port.quietMs);
  let timedOut = false;
  const quietOver = quiet.over.then(() => {
    timedOut = true;
    return false;
  });
  try {
    while (port.isOpen() && !timedOut && steadyNowMs() < quietUntil) {
      const left = deadline - steadyNowMs();
      const asked = port.canAsk() && left > 0;
      if (!(await (asked ? Promise.race([port.ask(left), quietOver]) : quietOver))) return;
    }
  } finally {
    quiet.cancel();
  }
}
