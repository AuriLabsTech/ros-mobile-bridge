// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * How a {@link ListenerSet} treats a value sent from inside a listener while
 * an earlier value is still going round.
 *
 * - `'latest'`: each value is the new state (a status, a list). The round of
 *   the older value stops, so no listener hears the older state after the
 *   newer one: the last call every listener gets is the current state.
 * - `'every'`: each value is an event of its own (a log line, a breaker
 *   transition). Every listener hears every value, in the order sent: a value
 *   sent from inside a listener waits until the round going on has called
 *   every listener, then goes round itself.
 */
export type ListenerSetMode = 'latest' | 'every';

/**
 * Values one `'every'` emit delivers, counting those sent from inside its
 * listeners, before it stops: a listener that sends a value on every value it
 * hears would otherwise keep the thread busy for good.
 */
export const MAX_QUEUED_ROUNDS = 1000;

/**
 * The listeners of one client event (`onStatusChange`, `onLog`, ...), and the
 * rules every such event shares:
 *
 * - A round calls each listener registered by the time the round reaches it,
 *   once (a listener removed and added again with {@link add} after the
 *   round called it is called again, as a new registration). One registered
 *   from inside a callback with
 *   {@link addWithInitialCall} has heard the value going round in that call,
 *   so the round skips it; one registered with {@link add} hears it from the
 *   round, as it gets no other call.
 * - One removed during a round is not called for the rest of it, unless it
 *   is registered again.
 * - A listener that throws is reported, and the others still hear the value.
 */
export class ListenerSet<T> {
  /** Each listener, with the last round it heard (by a round or its initial call). */
  private readonly listeners = new Map<(value: T) => void, number>();
  private round = 0;
  /** `'every'` mode: values sent while a round runs, oldest first, or `null` when none runs. */
  private queued: T[] | null = null;

  /**
   * @param reportError receives what a listener throws during {@link emit}.
   * @param mode see {@link ListenerSetMode}.
   * @param copy when given, each listener gets `copy(value)` instead of the
   *   value itself, so one listener that changes the object cannot change
   *   what the next one hears.
   */
  constructor(
    private readonly reportError: (err: unknown) => void,
    private readonly mode: ListenerSetMode,
    private readonly copy?: (value: T) => T,
  ) {}

  /** The number of registered listeners. */
  get size(): number {
    return this.listeners.size;
  }

  /** Add `cb`; returns the function that removes it. */
  add(cb: (value: T) => void): () => void {
    if (!this.listeners.has(cb)) this.listeners.set(cb, -1);
    return () => {
      this.listeners.delete(cb);
    };
  }

  /** Remove `cb` if registered. */
  delete(cb: (value: T) => void): void {
    this.listeners.delete(cb);
  }

  /**
   * Add `cb` and call it once with `initial`: the registration shape of
   * `onStatusChange` and `onServicesChange` on every client.
   *
   * `cb` is added before the call, so a change the call itself causes reaches
   * it. When the call throws, the error goes on to the caller, who never
   * receives the remover, so the registration this call made is undone
   * first. An earlier registration of the same function is left in place.
   */
  addWithInitialCall(cb: (value: T) => void, initial: T): () => void {
    const added = !this.listeners.has(cb);
    // `initial` is the value of the round in progress, if any: the round
    // must not call `cb` with it again.
    this.listeners.set(cb, this.round);
    try {
      cb(initial);
    } catch (err) {
      if (added) this.listeners.delete(cb);
      throw err;
    }
    return () => {
      this.listeners.delete(cb);
    };
  }

  /** Call every listener with `value`, by the rules in the class comment. */
  emit(value: T): void {
    if (this.mode === 'latest') {
      this.runRound(value);
      return;
    }
    if (this.queued) {
      this.queued.push(value);
      return;
    }
    const queued: T[] = [];
    this.queued = queued;
    try {
      this.runRound(value);
      let rounds = 1;
      while (queued.length > 0) {
        if (rounds >= MAX_QUEUED_ROUNDS) {
          this.reportError(
            new Error(
              `Stopped after delivering ${MAX_QUEUED_ROUNDS} values from one emit; ` +
                `dropped ${queued.length} more sent from inside listener calls ` +
                `(a listener that sends a value on every value it hears never ends).`,
            ),
          );
          break;
        }
        rounds++;
        this.runRound(queued.shift() as T);
      }
    } finally {
      this.queued = null;
    }
  }

  private runRound(value: T): void {
    const round = ++this.round;
    // A Map's iteration skips entries deleted before it reaches them and
    // visits entries added while it runs.
    for (const [cb, heard] of this.listeners) {
      if (this.mode === 'latest' && this.round !== round) return;
      if (heard === round) continue;
      this.listeners.set(cb, round);
      try {
        cb(this.copy ? this.copy(value) : value);
      } catch (err) {
        this.reportError(err);
      }
    }
  }
}

/**
 * {@link ListenerSet}s by key, as `onBreakerStateChange` keeps them per topic.
 * A key's set is dropped once its last listener goes and no round is running
 * on it: a listener added during the round then joins the set the round is
 * calling, and hears that round.
 */
export class KeyedListenerSets<K, T> {
  private readonly sets = new Map<K, ListenerSet<T>>();
  /** Rounds running per key, counting nested ones. */
  private readonly running = new Map<K, number>();

  constructor(
    private readonly reportError: (err: unknown) => void,
    private readonly mode: ListenerSetMode,
  ) {}

  /** Add `cb` under `key`; returns the function that removes it. */
  add(key: K, cb: (value: T) => void): () => void {
    let set = this.sets.get(key);
    if (!set) {
      set = new ListenerSet<T>(this.reportError, this.mode);
      this.sets.set(key, set);
    }
    set.add(cb);
    return () => {
      const current = this.sets.get(key);
      if (current) {
        current.delete(cb);
        this.dropIfEmpty(key);
      }
    };
  }

  /** Call the listeners under `key` with `value`. */
  emit(key: K, value: T): void {
    const set = this.sets.get(key);
    if (!set) return;
    this.running.set(key, (this.running.get(key) ?? 0) + 1);
    try {
      set.emit(value);
    } finally {
      const left = (this.running.get(key) ?? 1) - 1;
      if (left === 0) this.running.delete(key);
      else this.running.set(key, left);
      this.dropIfEmpty(key);
    }
  }

  private dropIfEmpty(key: K): void {
    if (this.running.has(key)) return;
    if (this.sets.get(key)?.size === 0) this.sets.delete(key);
  }
}
