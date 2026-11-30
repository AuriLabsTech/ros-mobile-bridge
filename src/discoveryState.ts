// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

import { ListenerSet } from './listeners';
import type { DiscoveryState, ListDiscoveryState } from './types';

function copyState(state: DiscoveryState): DiscoveryState {
  return { topics: { ...state.topics }, services: { ...state.services } };
}

/** One of the two lists a {@link DiscoveryState} reports on. */
export type DiscoveryList = keyof DiscoveryState;

const UNKNOWN: ListDiscoveryState = { state: 'unknown' };

function sameState(a: ListDiscoveryState, b: ListDiscoveryState): boolean {
  return (
    a.state === b.state &&
    (a.state !== 'unavailable' || b.state !== 'unavailable' || a.reason === b.reason)
  );
}

/**
 * The discovery state of one client and its listeners (ADR 0034). Each
 * client decides when a list changes state; this owns the value, telling
 * listeners only when it actually changed, and the registration shape of
 * `onDiscoveryStateChange`.
 */
export class DiscoveryStateHolder {
  private state: DiscoveryState = { topics: UNKNOWN, services: UNKNOWN };
  private readonly listeners: ListenerSet<DiscoveryState>;

  constructor(reportListenerError: (err: unknown) => void) {
    // A listener that changes the state again starts its own round, which
    // tells every listener the newer state, so the older round stops.
    this.listeners = new ListenerSet(reportListenerError, 'latest', copyState);
  }

  /** A copy of the current state, safe to hand to a consumer. */
  get(): DiscoveryState {
    return copyState(this.state);
  }

  /** Set the lists named in `next`; listeners hear one call if anything moved. */
  set(next: Partial<Record<DiscoveryList, ListDiscoveryState>>): void {
    let changed = false;
    const updated: DiscoveryState = { ...this.state };
    for (const list of ['topics', 'services'] as const) {
      const value = next[list];
      if (value && !sameState(value, this.state[list])) {
        updated[list] = value;
        changed = true;
      }
    }
    if (!changed) return;
    this.state = updated;
    this.listeners.emit(updated);
  }

  /** Both lists back to not read yet, as on a disconnect. */
  reset(): void {
    this.set({ topics: UNKNOWN, services: UNKNOWN });
  }

  /** The current state of one list. */
  of(list: DiscoveryList): ListDiscoveryState {
    return this.state[list];
  }

  /** `onDiscoveryStateChange`: register `cb` and call it with the current state. */
  onChange(cb: (state: DiscoveryState) => void): () => void {
    return this.listeners.addWithInitialCall(cb, this.get());
  }
}
