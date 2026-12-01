// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/** What every pending call can be told: the request will get no answer. */
export interface PendingCall {
  reject(error: Error): void;
}

/**
 * The requests a client has sent and still waits on an answer for, keyed by
 * the id the answer will carry. Internal: both clients keep their service
 * calls here, each with its own entry fields, ids and error texts; what this
 * owns is the bookkeeping they share.
 *
 * - An entry leaves the map before anything is settled: {@link take} removes
 *   it and stops its timer before the caller resolves or rejects it, a timeout
 *   removes it before `onTimeout` runs, and {@link rejectAll} removes each one
 *   before rejecting it. Code that runs inside a settle never finds a call that
 *   is already over.
 * - Every entry leaves the map once: by its answer, its timeout, or a
 *   `rejectAll`. A timer never outlives its entry.
 */
export class PendingCalls<K, E extends PendingCall> {
  private readonly entries = new Map<
    K,
    { entry: E; timer: ReturnType<typeof setTimeout> | null }
  >();

  /** How many calls are waiting. */
  get size(): number {
    return this.entries.size;
  }

  /**
   * Register a call under `id`. With a `timeoutMs`, the entry is removed after
   * that long without a {@link take} and `onTimeout` is called with it; `null`
   * arms no timer, and the entry waits for its answer or a {@link rejectAll}.
   * A call already waiting under the same `id` is removed, its timer stopped,
   * and rejected: an answer carrying that id can no longer tell the two apart.
   */
  add(id: K, entry: E, timeoutMs: number | null, onTimeout: (entry: E) => void): void {
    this.take(id)?.reject(new Error('Superseded by a call with the same id'));
    const timer =
      timeoutMs === null
        ? null
        : setTimeout(() => {
            this.entries.delete(id);
            onTimeout(entry);
          }, timeoutMs);
    this.entries.set(id, { entry, timer });
  }

  /**
   * Remove the call under `id` and stop its timer, returning it for the caller
   * to settle; `undefined` when no call waits under that id (an answer to a
   * call that already timed out, or one this client never sent).
   */
  take(id: K): E | undefined {
    const slot = this.entries.get(id);
    if (!slot) return undefined;
    if (slot.timer !== null) clearTimeout(slot.timer);
    this.entries.delete(id);
    return slot.entry;
  }

  /**
   * Reject every waiting call with a new `Error(reason)` each, except those
   * `spare` returns true for, which keep waiting with their timers running. A
   * call added from inside one of these rejections is reached by the same
   * pass, so a connection that is ending leaves nothing waiting behind it.
   */
  rejectAll(reason: string, spare?: (entry: E) => boolean): void {
    for (const [id, slot] of this.entries) {
      if (spare?.(slot.entry)) continue;
      if (slot.timer !== null) clearTimeout(slot.timer);
      this.entries.delete(id);
      slot.entry.reject(new Error(reason));
    }
  }
}
