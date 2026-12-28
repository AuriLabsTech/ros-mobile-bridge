// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * Which name rosapi answers under on this connection (ADR 0040). Every rosapi
 * call the client makes for itself takes its service name from here; a literal
 * `/rosapi/...` elsewhere would fail on a robot whose bridge runs in a
 * namespace.
 *
 * - The usual name, `/rosapi/<call>`, is asked first, and is the name as soon
 *   as any call under it is answered.
 * - When the robot says it does not exist, one trial asks `rosapi/get_time`,
 *   a name rosbridge resolves against its own namespace. When that answers,
 *   the relative name is used for the rest of the connection.
 * - Until a name is known each refusal starts a new trial, so a rosapi that
 *   starts after the bridge is found.
 *
 * The relative name is never first, and only a trial selects it: a
 * `services_glob` is matched on the text sent, so it can silence that name for
 * some calls and not for others, on ordinary robots too.
 */

/** The rosapi services the client asks for itself. */
export type RosapiCall =
  | 'action_servers'
  | 'get_time'
  | 'publishers'
  | 'services'
  | 'subscribers'
  | 'topics'
  | 'topics_and_raw_types';

const USUAL = '/rosapi/';
const RELATIVE = 'rosapi/';

/**
 * Whether a failed answer is the robot saying a rosapi service is missing from
 * the bridge's graph: "Service /rosapi/... does not exist". rosbridge's own
 * "Timeout exceeded" reply is a timeout, never a refusal (ADR 0034, amendment
 * 2026-11-13), and only names under `/rosapi/` or `rosapi/` count.
 */
export function isRosapiRefusal(service: string, errorMessage: string): boolean {
  const rosapis = service.startsWith(USUAL) || service.startsWith(RELATIVE);
  return rosapis && errorMessage.includes('does not exist');
}

export interface RosapiNameOptions {
  /** Send one trial call to `service`; resolves whether it was answered. Never rejects. */
  ask(service: string): Promise<boolean>;
  /** A trial found rosapi under the relative name, which is in use from now on. */
  onFound(): void;
}

export class RosapiName {
  private prefix: string | null = null;
  private trial: Promise<boolean> | null = null;
  private readonly waiting = new Set<() => void>();

  constructor(private readonly options: RosapiNameOptions) {}

  /** Whether a name has answered on this connection. */
  get known(): boolean {
    return this.prefix !== null;
  }

  /** The full service name to call now: under the known name, or the usual one. */
  service(call: RosapiCall): string {
    return `${this.prefix ?? USUAL}${call}`;
  }

  /** A call to `service` succeeded, whoever made it. */
  answered(service: string): void {
    if (this.prefix !== null || !service.startsWith(USUAL)) return;
    this.prefix = USUAL;
    this.wake();
  }

  /** A rosapi call was refused: start a trial, unless a name is known or one runs. */
  refused(): void {
    if (this.prefix !== null || this.trial) return;
    const trial = this.options.ask(`${RELATIVE}get_time`);
    this.trial = trial;
    void trial.then((answered) => {
      if (this.trial !== trial) return; // the connection ended meanwhile
      this.trial = null;
      const found = answered && this.prefix === null;
      if (found) this.prefix = RELATIVE;
      this.wake();
      if (found) this.options.onFound();
    });
  }

  /** Wait until a name is known, the trial in flight is over, or `ms` passed. */
  settled(ms: number): Promise<void> {
    if (this.prefix !== null || !this.trial) return Promise.resolve();
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        this.waiting.delete(done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.waiting.add(done);
    });
  }

  /** The connection ended: the next one starts from the usual name. */
  reset(): void {
    this.prefix = null;
    this.trial = null;
    this.wake();
  }

  private wake(): void {
    for (const done of [...this.waiting]) done();
  }
}
