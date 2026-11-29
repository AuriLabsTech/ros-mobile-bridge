// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * The consumer's logger, guarded once for the protocol clients (internal,
 * not exported).
 *
 * A consumer's logger must never break protocol operation. The clients log
 * from inside socket callbacks, the reconnect cycle and status changes, so a
 * logger that throws (one torn down with the app, say) would otherwise end a
 * reconnect cycle or keep a final status from being announced. Each client
 * wraps the logger it was given here, once, and every log, warn and error
 * call goes through the wrapper.
 */

import type { ProtocolLogger } from './types';

const NOOP_LOGGER: ProtocolLogger = { log() {}, warn() {}, error() {} };

/** The given logger (silent when absent) with every method's throw swallowed. */
export function safeLogger(logger: ProtocolLogger | undefined): ProtocolLogger {
  if (!logger) return NOOP_LOGGER;
  const guard =
    (method: keyof ProtocolLogger) =>
    (...args: unknown[]): void => {
      try {
        logger[method](...args);
      } catch {
        // ignore: see the module comment
      }
    };
  return { log: guard('log'), warn: guard('warn'), error: guard('error') };
}
