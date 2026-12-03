/**
 * A TLS-terminating relay in front of a plain `ws://` listener: the shape of
 * the reverse proxy (nginx, Caddy) a robot owner puts in front of a router
 * to offer `wss://`. The client speaks TLS to the relay; the relay passes the
 * decrypted bytes, WebSocket upgrade included, to the target over plain TCP.
 *
 * The certificate is self-signed for 127.0.0.1, made with `openssl` in a
 * temporary folder. `trust()` adds it to this process's default CA list, so
 * the runtime's global `WebSocket` accepts it, and returns the undo.
 */
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import tls from 'node:tls';
import { promisify } from 'node:util';

const execFileP = promisify(execFile);

export interface TlsRelay {
  /** `wss://127.0.0.1:<port>`. */
  readonly wssUrl: string;
  /** `ws://127.0.0.1:<port>`: plain WebSocket to the TLS port, the red control. */
  readonly plainUrl: string;
  /** Adds the relay's certificate to the default CA list; returns the undo. */
  trust(): () => void;
  /** Destroys every connection, stops listening and deletes the certificate. */
  close(): Promise<void>;
}

/** Starts a TLS relay on an ephemeral port in front of `targetUrl` (`ws://host:port`). */
export async function startTlsRelay(targetUrl: string): Promise<TlsRelay> {
  const target = new URL(targetUrl);
  if (target.port === '') throw new Error(`startTlsRelay needs an explicit port in ${targetUrl}`);
  const dir = await mkdtemp(join(tmpdir(), 'rmb-tls-'));
  const keyPath = join(dir, 'key.pem');
  const certPath = join(dir, 'cert.pem');
  let key: string;
  let cert: string;
  try {
    await execFileP('openssl', [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=127.0.0.1',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
      '-keyout',
      keyPath,
      '-out',
      certPath,
    ]);
    key = await readFile(keyPath, 'utf8');
    cert = await readFile(certPath, 'utf8');
  } catch (err) {
    await rm(dir, { recursive: true, force: true });
    throw err;
  }

  const sockets = new Set<net.Socket>();
  const track = (s: net.Socket): void => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  };
  const server = tls.createServer({ key, cert }, (client) => {
    const upstream = net.connect(Number(target.port), target.hostname);
    track(client);
    track(upstream);
    const end = (): void => {
      client.destroy();
      upstream.destroy();
    };
    for (const s of [client, upstream]) {
      s.on('error', end);
      s.on('close', end);
    }
    client.pipe(upstream);
    upstream.pipe(client);
  });
  // A plain-WebSocket client fails the TLS handshake: not a test failure here.
  server.on('tlsClientError', () => {});
  server.on('connection', track);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as net.AddressInfo;

  return {
    wssUrl: `wss://127.0.0.1:${port}`,
    plainUrl: `ws://127.0.0.1:${port}`,
    trust() {
      // Present in recent Node 22 releases; the installed @types/node lacks them.
      const caApi = tls as unknown as {
        getCACertificates?: (type: 'default') => string[];
        setDefaultCACertificates?: (certs: string[]) => void;
      };
      const { getCACertificates, setDefaultCACertificates } = caApi;
      if (!getCACertificates || !setDefaultCACertificates) {
        throw new Error(
          `tls.setDefaultCACertificates is missing in Node ${process.version}: the wss test needs a newer Node 22`,
        );
      }
      const before = getCACertificates('default');
      setDefaultCACertificates([...before, cert]);
      return () => setDefaultCACertificates(before);
    },
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    },
  };
}
