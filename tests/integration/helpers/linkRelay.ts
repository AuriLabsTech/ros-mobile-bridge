/**
 * A TCP relay between a client and a bridge, so a test can drop one client's
 * link while the bridge keeps running. The fixture has no other way to drop a
 * single client's connection without restarting the bridge for every test.
 *
 * Each accepted connection is paired with its own upstream connection to the
 * bridge. `drop()` destroys both ends of every open pair, a prompt TCP close:
 * the client reads a close with no close frame (1006). A link that goes silent
 * and stays half-open, as a lost Wi-Fi often does, is not what it simulates.
 */
import net from 'node:net';

export interface LinkRelay {
  /** `ws://127.0.0.1:<port>`, to pass to `connect()` in place of the bridge's URL. */
  readonly url: string;
  /** Client connections accepted so far. */
  readonly accepted: number;
  /** Client connections open now. */
  readonly live: number;
  /** Destroys every open connection. New connections are still accepted. */
  drop(): void;
  /**
   * Stops passing the bridge's bytes to the client on every open connection,
   * for good: the bytes withheld are discarded, so a frozen connection is only
   * fit to be dropped. The client's bytes still reach the bridge, and a call
   * the client sends now gets no answer. Connections opened later are not
   * frozen.
   */
  freeze(): void;
  /**
   * The other direction: stops passing the client's bytes to the bridge on
   * every open connection, for good, so the bridge hears nothing more from
   * this client. The bridge's bytes still reach the client.
   */
  freezeUpstream(): void;
  /**
   * Holds the bridge's bytes on every open connection until `resume()`, then
   * passes them on in order: a link that stalls and recovers, as TCP does
   * through a Wi-Fi stall of a few seconds. An answer the bridge sent during
   * the stall reaches the client late. The client's bytes still reach the
   * bridge. Connections opened later are not stalled.
   */
  stall(): void;
  /** Passes on the bytes held by `stall()` and relays as usual from then on. */
  resume(): void;
  /**
   * Writes `bytes` to the bridge once on every open connection, right after
   * the client's next chunk has been passed on, so the bytes land between two
   * of the client's frames when its frames are small. Resolves once written.
   * Assumes each chunk ends on a frame boundary, which holds for an idle
   * client's few-byte keepalives but is not guaranteed by TCP: a split frame
   * would make the bridge see a corrupt frame instead. Never settles if the
   * client sends nothing more; the caller's test timeout bounds that.
   */
  injectUpstream(bytes: Uint8Array): Promise<void>;
  /**
   * Cuts the next `count` connections the relay accepts. `'accept'` closes the
   * client's TCP connection as soon as it is accepted, before the WebSocket
   * upgrade: the attempt fails without the socket ever opening. `'upgrade'`
   * passes the bridge's upgrade response and nothing after it, then closes
   * both ends: the socket opens and closes before the bridge's first frame,
   * as when a bridge restarts mid-handshake. Connections after those are
   * relayed as usual.
   */
  cutNext(count: number, at: 'accept' | 'upgrade'): void;
  /** Destroys every connection and stops listening. */
  close(): Promise<void>;
}

/** Starts a relay on an ephemeral port in front of `targetUrl` (`ws://host:port`). */
export async function startLinkRelay(targetUrl: string): Promise<LinkRelay> {
  const target = new URL(targetUrl);
  if (target.port === '') {
    throw new Error(`startLinkRelay needs an explicit port in ${targetUrl}`);
  }
  const targetPort = Number(target.port);
  interface Pair {
    client: net.Socket;
    upstream: net.Socket;
    frozen: boolean;
    upstreamFrozen: boolean;
    /** The bridge's bytes held by `stall()`, or null when not stalled. */
    held: Buffer[] | null;
    /** Bytes to write to the bridge after the client's next chunk. */
    inject: { bytes: Uint8Array; done: () => void } | null;
  }
  const pairs = new Set<Pair>();
  let accepted = 0;
  let cut: { count: number; at: 'accept' | 'upgrade' } = { count: 0, at: 'accept' };

  const server = net.createServer((client) => {
    accepted++;
    const cutAt = cut.count > 0 ? cut.at : null;
    if (cutAt !== null) cut = { ...cut, count: cut.count - 1 };
    if (cutAt === 'accept') {
      client.on('error', () => {});
      client.destroy();
      return;
    }
    const upstream = net.connect(targetPort, target.hostname);
    const pair: Pair = {
      client,
      upstream,
      frozen: false,
      upstreamFrozen: false,
      held: null,
      inject: null,
    };
    pairs.add(pair);
    const end = (): void => {
      if (!pairs.delete(pair)) return;
      client.destroy();
      upstream.destroy();
    };
    for (const s of [client, upstream]) {
      s.on('error', end);
      s.on('close', end);
    }
    client.on('data', (chunk) => {
      if (pair.upstreamFrozen) return;
      upstream.write(chunk);
      const inject = pair.inject;
      if (inject) {
        pair.inject = null;
        upstream.write(inject.bytes, () => inject.done());
      }
    });
    let head = '';
    upstream.on('data', (chunk) => {
      if (cutAt === 'upgrade') {
        // Pass the upgrade response up to its blank line, then close both ends.
        if (client.writableEnded) return;
        head += chunk.toString('latin1');
        const endOfHead = head.indexOf('\r\n\r\n');
        if (endOfHead === -1) return;
        client.end(Buffer.from(head.slice(0, endOfHead + 4), 'latin1'), end);
        return;
      }
      if (pair.frozen) return;
      if (pair.held) pair.held.push(chunk);
      else client.write(chunk);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as net.AddressInfo;

  const drop = (): void => {
    for (const pair of [...pairs]) {
      pairs.delete(pair);
      pair.client.destroy();
      pair.upstream.destroy();
    }
  };

  return {
    url: `ws://127.0.0.1:${port}`,
    get accepted() {
      return accepted;
    },
    get live() {
      return pairs.size;
    },
    drop,
    freeze() {
      for (const pair of pairs) pair.frozen = true;
    },
    freezeUpstream() {
      for (const pair of pairs) pair.upstreamFrozen = true;
    },
    stall() {
      for (const pair of pairs) pair.held ??= [];
    },
    resume() {
      for (const pair of pairs) {
        const held = pair.held;
        pair.held = null;
        for (const chunk of held ?? []) pair.client.write(chunk);
      }
    },
    injectUpstream(bytes) {
      if (pairs.size === 0) {
        return Promise.reject(new Error('injectUpstream: no connection is open'));
      }
      return Promise.all(
        [...pairs].map(
          (pair) =>
            new Promise<void>((resolve) => {
              pair.inject = { bytes, done: resolve };
            }),
        ),
      ).then(() => undefined);
    },
    cutNext(count, at) {
      cut = { count, at };
    },
    close() {
      drop();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
