// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

import { FoxgloveClient } from './FoxgloveClient';
import { RosbridgeClient } from './RosbridgeClient';
import { ZenohClient } from './ZenohClient';
import type {
  ConnectOptions,
  ConnectionOptions,
  IProtocolClient,
  ProtocolClientOptions,
} from './types';
import { connectAbortReason } from './errors';
import { DEFAULT_PORTS } from './constants';

/**
 * Normalize a user-entered host string into something safe to drop into
 * `${scheme}://${host}:${port}`. Strips `ws://`, `wss://`, `http://`,
 * `https://` prefixes (paste from a browser address bar or a Foxglove URL),
 * drops a trailing `:port` (so a `host:8766` paste doesn't poison the URL
 * with two ports — the dedicated `port` field always wins), and trims
 * trailing path / query / fragment plus whitespace.
 */
function sanitizeHost(raw: string): string {
  let host = (raw ?? '').trim();
  host = host.replace(/^(wss?|https?):\/\//i, '');
  // Drop trailing path/query/fragment.
  host = host.split('/')[0] ?? host;
  host = host.split('?')[0] ?? host;
  host = host.split('#')[0] ?? host;
  // Strip a trailing :port. IPv6 literals are bracketed and contain their own
  // colons (`[::1]`), so for a bracketed host strip only a `:port` that follows
  // the closing bracket (`[::1]:8765` -> `[::1]`), never the colons inside it.
  if (host.startsWith('[')) {
    const close = host.indexOf(']');
    if (close !== -1 && host[close + 1] === ':') {
      host = host.slice(0, close + 1);
    }
  } else {
    const colonIx = host.indexOf(':');
    if (colonIx !== -1) host = host.slice(0, colonIx);
  }
  return host;
}

/** One connect() in progress. */
interface Attempt {
  /** Null until the client is built: the old one may still be closing. */
  client: IProtocolClient | null;
  /** The promise the caller holds. */
  readonly returned: Promise<IProtocolClient>;
}

/** End an attempt another call has replaced; its connect() rejects as cancelled. */
async function cancelAttempt(attempt: Attempt): Promise<void> {
  attempt.returned.catch(() => {}); // pre-handled cancellation (ADR 0003)
  await attempt.client?.disconnect();
}

/**
 * Factory plus active-connection lifecycle manager.
 *
 * Builds the appropriate `IProtocolClient` for `options.protocol`, sanitizes
 * the user-entered host, validates the URL with `new URL()`, and forwards
 * the connection. Holds the active client so callers don't have to.
 *
 * `setClientOptions` is the injection point for the host's `onLatency`
 * callback, `logger`, and `getThrottleMode` selector. Options are stored
 * and forwarded into every client the manager constructs.
 */
export class ProtocolManager {
  private activeClient: IProtocolClient | null = null;
  private activeOptions: ConnectionOptions | null = null;
  private clientOptions: ProtocolClientOptions | undefined;
  /** The connect() in progress. A later connect() or a disconnect() cancels it. */
  private attempt: Attempt | null = null;

  /**
   * Set options forwarded to every client constructed by this manager.
   * Host applications typically call this once at startup.
   */
  setClientOptions(options: ProtocolClientOptions): void {
    this.clientOptions = options;
  }

  /**
   * Create and connect a protocol client for the given options.
   *
   * `connectOptions` is forwarded to the client's `connect` (see
   * `ConnectOptions.signal` for the cancellation contract). The signal is
   * checked before any side effect: a pre-aborted call rejects immediately
   * and leaves the currently active client connected and untouched.
   * `options.domainId`, when set, is passed to the client as
   * `ConnectOptions.domainId`, in place of the one in `connectOptions`.
   *
   * The manager holds one client. The active one is disconnected first, and
   * a `connect()` still in progress is cancelled: its promise rejects with an
   * `'AbortError'`, and the last call wins.
   */
  connect(options: ConnectionOptions, connectOptions?: ConnectOptions): Promise<IProtocolClient> {
    const signal = connectOptions?.signal;
    if (signal?.aborted) {
      const rejected = Promise.reject<IProtocolClient>(connectAbortReason(signal));
      rejected.catch(() => {}); // pre-handled cancellation (ADR 0003)
      return rejected;
    }

    // The caller's promise exists before the work starts: that work calls app
    // code (the logger, a status listener), which may cancel this attempt
    // before this method has returned.
    let start!: (work: Promise<IProtocolClient>) => void;
    let returned = new Promise<IProtocolClient>((resolve) => {
      start = resolve;
    });
    if (signal) {
      // Pre-handle the caller's promise only when an abort actually fires, so
      // cancellations never surface as unhandled rejections while genuine
      // failures keep their visibility.
      const onAbort = (): void => {
        returned.catch(() => {}); // pre-handled cancellation (ADR 0003)
      };
      signal.addEventListener('abort', onAbort);
      returned = returned.finally(() => {
        signal.removeEventListener('abort', onAbort);
      });
    }
    start(this.doConnect({ client: null, returned }, options, connectOptions));
    return returned;
  }

  /** Run `attempt` as the manager's current one, in place of any earlier one. */
  private async doConnect(
    attempt: Attempt,
    options: ConnectionOptions,
    connectOptions?: ConnectOptions,
  ): Promise<IProtocolClient> {
    const earlier = this.attempt;
    this.attempt = attempt;
    try {
      if (earlier) await cancelAttempt(earlier);
      // That wait can be long enough for a later call to connect its own client.
      this.assertCurrent(attempt);
      return await this.runAttempt(attempt, options, connectOptions);
    } finally {
      if (this.attempt === attempt) this.attempt = null;
    }
  }

  /** Rejects as cancelled once a later connect() or a disconnect() took over. */
  private assertCurrent(attempt: Attempt): void {
    if (this.attempt === attempt) return;
    throw connectAbortReason(
      undefined,
      'Connection attempt cancelled by a later connect() or disconnect()',
    );
  }

  private async runAttempt(
    attempt: Attempt,
    options: ConnectionOptions,
    connectOptions?: ConnectOptions,
  ): Promise<IProtocolClient> {
    // Forget the old client once it is torn down, so a failure further on
    // (a refused option, a bad URL, a failed connect) never leaves a
    // disconnected client behind as the active one. A disconnect that
    // rejects keeps it, so manager.disconnect() can still reach it.
    if (this.activeClient) {
      await this.activeClient.disconnect();
    }
    this.assertCurrent(attempt);
    this.activeClient = null;
    this.activeOptions = null;

    const client = this.createClient(options);
    // Infer TLS from a pasted `wss://` / `https://` host when `secure` is unset,
    // so a user who pastes a wss:// URL doesn't silently get a plaintext
    // connection — the one input that explicitly asked for TLS. An explicit
    // `secure` (true or false) always wins.
    const pastedTls = /^\s*(wss|https):\/\//i.test(options.host);
    const scheme = (options.secure ?? pastedTls) ? 'wss' : 'ws';
    const port = options.port || DEFAULT_PORTS[options.protocol];
    const host = sanitizeHost(options.host);
    const url = `${scheme}://${host}:${port}`;

    // Validate before handing to the runtime's WebSocket implementation.
    // Some platforms (React Native on Android via okhttp3) throw on the
    // native message-queue thread for malformed ports/hosts — there's no
    // JS-side handler for that, so the process dies. Catching here keeps
    // the failure inside the connection flow where the host can surface
    // it as a regular connection error.
    try {
      // eslint-disable-next-line no-new
      new URL(url);
    } catch {
      throw new Error(
        `Invalid connection URL "${url}" — check host and port. Hosts should not include "ws://" or ":port"; use the port field instead.`,
      );
    }

    attempt.client = client;
    try {
      await client.connect(
        url,
        options.domainId === undefined
          ? connectOptions
          : { ...connectOptions, domainId: options.domainId },
      );
      // Cancelled in the moment between the client connecting and this line.
      this.assertCurrent(attempt);
    } catch (err) {
      // Tear the client down on a failed connect so a rejected connect() can't
      // leave a background reconnect loop or an open socket behind — the manager
      // never stored this client, so the caller has no handle to clean it up.
      await client.disconnect().catch(() => {});
      throw err;
    }

    this.activeClient = client;
    this.activeOptions = options;

    return client;
  }

  /**
   * Disconnect the active client and forget it. A `connect()` still in
   * progress is cancelled: its promise rejects with an `'AbortError'`.
   */
  async disconnect(): Promise<void> {
    const active = this.activeClient;
    const connecting = this.attempt;
    this.attempt = null;
    if (connecting) await cancelAttempt(connecting);
    if (!active) return;
    await active.disconnect();
    // A connect() made meanwhile may have put its own client here.
    if (this.activeClient !== active) return;
    this.activeClient = null;
    this.activeOptions = null;
  }

  /**
   * Currently active client, or `null` if not connected.
   */
  getClient(): IProtocolClient | null {
    return this.activeClient;
  }

  /**
   * Currently active connection options, or `null` if not connected.
   */
  getOptions(): ConnectionOptions | null {
    return this.activeOptions;
  }

  private createClient(options: ConnectionOptions): IProtocolClient {
    switch (options.protocol) {
      case 'foxglove-ws':
        return new FoxgloveClient(this.clientOptions);
      case 'rosbridge':
        return new RosbridgeClient(this.clientOptions);
      case 'zenoh':
        return new ZenohClient(this.clientOptions);
      default: {
        const exhaustive: never = options.protocol;
        throw new Error(`Unknown protocol: ${String(exhaustive)}`);
      }
    }
  }
}
