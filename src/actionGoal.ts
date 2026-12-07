// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

import type { ActionGoalError } from './errors';
import type { ActionGoalAcceptance, ActionGoalOutcome } from './types';

/**
 * The two promises of one goal dispatch, and the rules every transport keeps
 * when it settles them. Internal: each client finds the evidence on its own
 * wire and reports it here; what this owns is what the evidence means for the
 * handle (ADR 0012, ADR 0007).
 *
 * - `acceptance` resolves once and never rejects. A source that reports after
 *   it settled is ignored.
 * - A goal ends once, by {@link resolve} or {@link reject}. A later call does
 *   nothing, so an answer racing past the goal's end is harmless.
 * - When a goal ends, `onEnd` runs first, before either promise settles, so
 *   code reacting to the outcome never finds the goal still pending in its
 *   client.
 * - Acceptance settles before the outcome. With no evidence before it, a
 *   rejection with reason `'rejected'` reports `'rejected'`, so the two
 *   surfaces carrying the server's one answer agree, and any other end
 *   reports `'unobservable'`: the goal is over, so no evidence is still on
 *   its way. Acceptance already settled keeps its first value. A terminal that implies execution is evidence the caller
 *   reports through {@link accept} before resolving, since only the transport
 *   knows which of its terminals do.
 */
export class GoalSettlement {
  /** The handle's `outcome`. */
  readonly outcome: Promise<ActionGoalOutcome>;
  /** The handle's `acceptance`. Never rejects. */
  readonly acceptance: Promise<ActionGoalAcceptance>;

  private resolveOutcome!: (outcome: ActionGoalOutcome) => void;
  private rejectOutcome!: (error: Error) => void;
  private resolveAcceptance!: (acceptance: ActionGoalAcceptance) => void;
  private acceptanceSettled = false;
  private hasEnded = false;

  /**
   * @param onEnd Runs once, when the goal ends, before either promise
   *   settles: the client drops the goal from its tables and releases what it
   *   held for it.
   */
  constructor(private readonly onEnd: () => void = () => {}) {
    this.outcome = new Promise<ActionGoalOutcome>((resolve, reject) => {
      this.resolveOutcome = resolve;
      this.rejectOutcome = reject;
    });
    this.acceptance = new Promise<ActionGoalAcceptance>((resolve) => {
      this.resolveAcceptance = resolve;
    });
  }

  /** Whether the goal has ended. */
  get ended(): boolean {
    return this.hasEnded;
  }

  /** Evidence the server took the goal on. */
  accept(): void {
    this.settleAcceptance('accepted');
  }

  /** End the goal with the lifecycle it reached. */
  resolve(outcome: ActionGoalOutcome): void {
    if (!this.end()) return;
    this.settleAcceptance('unobservable');
    this.resolveOutcome(outcome);
  }

  /** End the goal with no lifecycle to report. */
  reject(error: ActionGoalError): void {
    if (!this.end()) return;
    this.settleAcceptance(error.reason === 'rejected' ? 'rejected' : 'unobservable');
    this.rejectOutcome(error);
  }

  private end(): boolean {
    if (this.hasEnded) return false;
    this.hasEnded = true;
    this.onEnd();
    return true;
  }

  private settleAcceptance(value: ActionGoalAcceptance): void {
    if (this.acceptanceSettled) return;
    this.acceptanceSettled = true;
    this.resolveAcceptance(value);
  }
}
