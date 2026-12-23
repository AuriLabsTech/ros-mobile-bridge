// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * The cause of a WebSocket `error` event as one line of text, shared by the
 * protocol clients (internal, not exported).
 *
 * Runtimes put it in different places. React Native and Node's `ws` set
 * `message`. When `ws` tried several addresses (`localhost` is ::1 and
 * 127.0.0.1) and all failed, `message` is empty and `error` is an
 * AggregateError holding one error per address. A browser says nothing, and
 * the caller's `fallback` is used.
 */
export function socketErrorText(event: Event, fallback: string): string {
  const { message, error } = event as Event & { message?: string; error?: unknown };
  if (message) return message;
  const cause = (error ?? {}) as { message?: string; code?: string; errors?: unknown };
  const each = Array.isArray(cause.errors)
    ? cause.errors.map((e) => (e as Error | undefined)?.message).filter(Boolean)
    : [];
  return each.join('; ') || cause.message || cause.code || fallback;
}
