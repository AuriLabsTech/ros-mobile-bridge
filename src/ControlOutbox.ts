// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * Control-priority publish outbox, shared by the protocol clients (internal,
 * not exported).
 *
 * Publishes at `priority: 'control'` (Twist, E-Stop) wait here instead of
 * going straight to the socket. The client drains the outbox at the top of
 * every incoming message handler, before it spends the JS thread parsing that
 * message, and on a `setTimeout(0)` armed at enqueue, so a control publish
 * never waits behind a parse. The client owns the entry shape and the send:
 * this module owns ordering, conflation and the drain budget.
 */

export interface ControlOutboxOptions<E> {
  /** Destination of an entry. A newer entry for the same key replaces the pending one. */
  keyOf: (entry: E) => unknown;
  /** Whether the socket can take a send right now. */
  isOpen: () => boolean;
  /** Put one entry on the wire. */
  send: (entry: E) => void;
  /**
   * `send` threw for `entry` (a message that cannot be encoded). Its publish
   * has returned, so there is no caller to throw to: the entry is reported
   * here and dropped, and whatever is behind it still goes out.
   */
  onSendError: (entry: E, err: unknown) => void;
}

/** Entries sent per live flush. */
const CONTROL_FLUSH_BATCH = 3;

export class ControlOutbox<E> {
  private readonly entries: E[] = [];
  private flushScheduled = false;

  constructor(private readonly options: ControlOutboxOptions<E>) {}

  /** Entries waiting to be sent. */
  get size(): number {
    return this.entries.length;
  }

  /**
   * Queue `entry` and arm a flush for the next tick.
   *
   * Conflate-on-replace by destination. If an entry for this destination is
   * already pending, replace it with the new one rather than appending. Under
   * sustained JS-thread saturation the outbox can accumulate dozens of stale
   * control-priority publishes (e.g. a 30 Hz joystick streaming /cmd_vel while
   * the thread is blocked by a camera decode); without conflation a
   * release-the-joystick zero-Twist queued behind them drains LAST, so the
   * robot keeps moving until every stale frame has been sent. With conflation
   * the zero replaces the stale entry at the same slot and the robot stops in
   * one WS send. The latest publish IS the latest intent, including a stop
   * command. Insertion order across distinct destinations is preserved
   * (replace happens in place); only same-destination duplicates collapse.
   * The exceptions are a destination being torn down ({@link
   * ControlOutbox.sendNow}) and a data-priority publish to it ({@link
   * ControlOutbox.sendDirect}): its entry is sent at once, ahead of entries
   * queued before it for other destinations.
   */
  enqueue(entry: E): void {
    const key = this.options.keyOf(entry);
    const existing = this.entries.findIndex((e) => this.options.keyOf(e) === key);
    if (existing >= 0) {
      this.entries[existing] = entry;
    } else {
      this.entries.push(entry);
    }
    this.scheduleFlush();
  }

  /**
   * Drain the outbox to the socket.
   *
   * `'batch'`, the live path, sends at most `CONTROL_FLUSH_BATCH` entries
   * per tick and re-arms for the rest, so a saturated JS thread never
   * spends an unbounded slice here.
   *
   * `'all'` ignores the cap and is for teardown only. There is no next
   * tick to re-arm into: the socket closes as soon as the caller returns,
   * so a re-armed flush finds it shut and clears the remainder unsent,
   * silently dropping every E-Stop publish past the cap. Bounded by
   * construction: the outbox conflates per destination, so its length is
   * the number of distinct control-priority destinations, not a burst.
   *
   * With the socket not open, the queue is cleared unsent: those publishes
   * were for a connection that is gone.
   */
  flush(mode: 'batch' | 'all' = 'batch'): void {
    if (!this.options.isOpen()) {
      this.entries.length = 0;
      return;
    }
    const budget = mode === 'all' ? Infinity : CONTROL_FLUSH_BATCH;
    let drained = 0;
    while (this.entries.length > 0 && drained < budget) {
      const entry = this.entries.shift();
      if (entry === undefined) break;
      this.sendReported(entry);
      drained++;
    }
    if (this.entries.length > 0) {
      this.scheduleFlush();
    }
  }

  /**
   * Drop every entry unsent: the connection they were queued for has ended.
   *
   * {@link ControlOutbox.flush} drops them too when it finds the socket shut,
   * but a flush timer that runs late (a browser throttles timers in a
   * background tab) can find the next connection open instead, and the first
   * message on that connection flushes as well. Either would send a command
   * from before the drop.
   */
  clear(): void {
    this.entries.length = 0;
  }

  /**
   * Send the pending entry for one destination now, ahead of its tick.
   *
   * For the moment before a destination is torn down (an unadvertise, a
   * re-advertise under a new type: ADR 0039 decision 3). The teardown frame is
   * written at once, so an entry left for the next tick would reach the wire
   * after it, on a destination that no longer exists, and a stop published
   * just before the teardown would be lost. Other destinations keep their
   * tick. With the socket not open the entry is dropped unsent, as in
   * {@link ControlOutbox.flush}.
   */
  sendNow(key: unknown): void {
    const index = this.entries.findIndex((e) => this.options.keyOf(e) === key);
    if (index < 0) return;
    const [entry] = this.entries.splice(index, 1);
    if (entry === undefined || !this.options.isOpen()) return;
    this.sendReported(entry);
  }

  /**
   * Run `send`, a data-priority publish to destination `key`, at once, after
   * the entry still pending for that destination.
   *
   * One destination's publishes reach the wire in call order whatever their
   * priority. A data publish skips the tick, so without this a control
   * publish made just before it on the same destination went out after it,
   * and the robot ended on the older value. Only that destination's entry is
   * sent early, as in {@link ControlOutbox.sendNow}; other destinations keep
   * their tick, since ROS keeps no order between topics.
   *
   * A pending entry that cannot be sent is reported and `send` still runs:
   * that failure belongs to the earlier publish, and must not cost the robot
   * this one (often the final value or a stop). What `send` itself throws
   * reaches the caller.
   */
  sendDirect(key: unknown, send: () => void): void {
    this.sendNow(key);
    send();
  }

  private sendReported(entry: E): void {
    try {
      this.options.send(entry);
    } catch (err) {
      this.options.onSendError(entry, err);
    }
  }

  private scheduleFlush(): void {
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    setTimeout(() => {
      this.flushScheduled = false;
      this.flush();
    }, 0);
  }
}
