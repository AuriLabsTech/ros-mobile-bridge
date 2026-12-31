import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ProtocolManager } from '../src/ProtocolManager';
import { DEFAULT_PORTS } from '../src/constants';
import { FoxgloveClient, RosbridgeClient, ZenohClient } from '../src/index';
import { installMockWebSocket, type MockWebSocketHandle } from './_helpers/mock-websocket';
import { initAck, openAck } from './zenoh/routerFrames';

describe('ProtocolManager', () => {
  let ws: MockWebSocketHandle;

  beforeEach(() => {
    ws = installMockWebSocket();
  });

  afterEach(() => {
    ws.restore();
  });

  describe('URL construction and sanitization', () => {
    const cases: Array<{
      name: string;
      host: string;
      port: number;
      secure: boolean;
      expectedUrl: string;
    }> = [
      {
        name: 'plain host',
        host: 'robot.local',
        port: 8765,
        secure: false,
        expectedUrl: 'ws://robot.local:8765',
      },
      {
        name: 'secure host',
        host: 'robot.local',
        port: 8765,
        secure: true,
        expectedUrl: 'wss://robot.local:8765',
      },
      {
        name: 'strips ws:// prefix',
        host: 'ws://robot.local',
        port: 8765,
        secure: false,
        expectedUrl: 'ws://robot.local:8765',
      },
      {
        name: 'strips wss:// prefix',
        host: 'wss://robot.local',
        port: 8765,
        secure: false,
        expectedUrl: 'ws://robot.local:8765',
      },
      {
        name: 'strips http:// prefix',
        host: 'http://robot.local',
        port: 8765,
        secure: false,
        expectedUrl: 'ws://robot.local:8765',
      },
      {
        name: 'strips trailing :port (port field always wins)',
        host: 'robot.local:9999',
        port: 8765,
        secure: false,
        expectedUrl: 'ws://robot.local:8765',
      },
      {
        name: 'strips trailing path/query/fragment',
        host: 'robot.local/some/path?query#frag',
        port: 8765,
        secure: false,
        expectedUrl: 'ws://robot.local:8765',
      },
      {
        name: 'trims surrounding whitespace',
        host: '  robot.local  ',
        port: 8765,
        secure: false,
        expectedUrl: 'ws://robot.local:8765',
      },
      {
        name: 'combined: ws:// prefix + trailing port',
        host: 'ws://robot.local:8766',
        port: 8765,
        secure: false,
        expectedUrl: 'ws://robot.local:8765',
      },
      {
        name: 'IPv6 literal: strips the :port after the closing bracket (port field wins)',
        host: '[::1]:8765',
        port: 9090,
        secure: false,
        expectedUrl: 'ws://[::1]:9090',
      },
      {
        name: 'IPv6 literal without a port is preserved (inner colons kept)',
        host: '[::1]',
        port: 9090,
        secure: false,
        expectedUrl: 'ws://[::1]:9090',
      },
      {
        name: 'IPv6 full literal: strips only the trailing :port, keeps inner colons',
        host: '[2001:db8::1]:8766',
        port: 9090,
        secure: false,
        expectedUrl: 'ws://[2001:db8::1]:9090',
      },
    ];

    for (const c of cases) {
      it(`builds correct URL: ${c.name}`, () => {
        const manager = new ProtocolManager();
        // Fire-and-forget — connect() blocks on client.connect() awaiting
        // the WS handshake; we only need to verify URL construction, which
        // happens before that. The promise will eventually reject when the
        // test tears down the mock; we attach a catch to silence it.
        void manager
          .connect({
            protocol: 'foxglove-ws',
            host: c.host,
            port: c.port,
            secure: c.secure,
          })
          .catch(() => {
            /* expected — handshake never completes in this test */
          });

        const instances = ws.getInstances();
        expect(instances.length).toBe(1);
        const last = instances[0];
        expect(last).toBeDefined();
        expect(last?.url).toBe(c.expectedUrl);
      });
    }
  });

  describe('protocol "zenoh"', () => {
    /** Answer the client's session open the way a router does. */
    function routerAnswers(): void {
      const socket = ws.last();
      socket.simulateOpen();
      for (const bytes of [initAck(), openAck(60)]) {
        socket.simulateMessage(
          bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
        );
      }
    }

    it('builds a ZenohClient on port 7448 when no port is given', async () => {
      const manager = new ProtocolManager();
      const done = manager.connect({ protocol: 'zenoh', host: 'robot.local' });
      expect(ws.last().url).toBe('ws://robot.local:7448');
      routerAnswers();
      const client = await done;
      expect(client).toBeInstanceOf(ZenohClient);
      expect(manager.getClient()).toBe(client);
      await manager.disconnect();
    });

    it('passes domainId to the client, which uses it from connect', async () => {
      const manager = new ProtocolManager();
      const done = manager.connect({ protocol: 'zenoh', host: 'robot.local', domainId: 4 });
      routerAnswers();
      const client = await done;
      expect(client.getDomainId()).toBe(4);
      await manager.disconnect();
    });

    it('rejects a domainId that is not a safe whole number from 0 up', async () => {
      const manager = new ProtocolManager();
      await expect(
        manager.connect({ protocol: 'zenoh', host: 'robot.local', domainId: -1 }),
      ).rejects.toThrow(/domainId must be a whole number from 0 to Number.MAX_SAFE_INTEGER/);
      expect(manager.getClient()).toBeNull();
    });
  });

  it('DEFAULT_PORTS.zenoh is the WebSocket port 7448, not the router TCP port 7447', () => {
    expect(DEFAULT_PORTS.zenoh).toBe(7448);
  });

  it('the bridge clients ignore domainId and report no domain', () => {
    for (const protocol of ['foxglove-ws', 'rosbridge'] as const) {
      // One manager each: a second connect() on one first cancels the other.
      const manager = new ProtocolManager();
      void manager.connect({ protocol, host: 'robot.local', domainId: -1 }).catch(() => {
        /* the handshake never completes in this test */
      });
      expect(ws.last().url).toBe(`ws://robot.local:${DEFAULT_PORTS[protocol]}`);
    }
    expect(new FoxgloveClient().getDomainId()).toBeUndefined();
    expect(new RosbridgeClient().getDomainId()).toBeUndefined();
  });

  it('throws on a host that produces an invalid URL after sanitization', async () => {
    const manager = new ProtocolManager();
    // Empty host after stripping prefixes — should yield an invalid URL.
    await expect(
      manager.connect({
        protocol: 'foxglove-ws',
        host: 'ws://',
        port: 8765,
        secure: false,
      }),
    ).rejects.toThrow(/Invalid connection URL/);
  });

  it('uses DEFAULT_PORTS when port is 0', async () => {
    const manager = new ProtocolManager();
    void manager
      .connect({
        protocol: 'rosbridge',
        host: 'robot.local',
        port: 0,
        secure: false,
      })
      .catch(() => {
        /* expected */
      });

    const last = ws.last();
    expect(last.url).toBe('ws://robot.local:9090');
  });

  it('uses DEFAULT_PORTS when port is omitted', async () => {
    const manager = new ProtocolManager();
    void manager
      .connect({
        protocol: 'foxglove-ws',
        host: 'robot.local',
      })
      .catch(() => {
        /* expected */
      });

    const last = ws.last();
    expect(last.url).toBe('ws://robot.local:8765');
  });

  it('defaults to insecure ws:// when secure is omitted', async () => {
    const manager = new ProtocolManager();
    void manager
      .connect({
        protocol: 'foxglove-ws',
        host: 'robot.local',
        port: 8765,
      })
      .catch(() => {
        /* expected */
      });

    const last = ws.last();
    expect(last.url.startsWith('ws://')).toBe(true);
  });
});

describe('ProtocolManager — TLS scheme inference (F12)', () => {
  let ws: MockWebSocketHandle;

  beforeEach(() => {
    ws = installMockWebSocket();
  });
  afterEach(() => {
    ws.restore();
  });

  const expectUrl = (host: string, secure: boolean | undefined, url: string) => {
    const manager = new ProtocolManager();
    void manager
      .connect({
        protocol: 'foxglove-ws',
        host,
        port: 8765,
        ...(secure === undefined ? {} : { secure }),
      })
      .catch(() => {
        /* connect never resolves under the mock; ignore */
      });
    expect(ws.last().url).toBe(url);
  };

  it('infers wss:// from a pasted wss:// host when secure is unset', () => {
    expectUrl('wss://robot.local', undefined, 'wss://robot.local:8765');
  });
  it('infers wss:// from a pasted https:// host when secure is unset', () => {
    expectUrl('https://robot.local', undefined, 'wss://robot.local:8765');
  });
  it('explicit secure:false overrides a pasted wss://', () => {
    expectUrl('wss://robot.local', false, 'ws://robot.local:8765');
  });
  it('a plain host with no scheme and no secure stays ws://', () => {
    expectUrl('robot.local', undefined, 'ws://robot.local:8765');
  });
});

describe('ProtocolManager: client options it cannot honour', () => {
  let ws: MockWebSocketHandle;

  beforeEach(() => {
    ws = installMockWebSocket();
  });

  afterEach(() => {
    ws.restore();
  });

  // The client is built inside connect(), so a bad reconnect limit set
  // through setClientOptions() surfaces as a rejected connect(), never as a
  // synchronous throw out of a promise-returning call (ADR 0035).
  it.each(['foxglove-ws', 'rosbridge'] as const)(
    'a bad reconnect limit rejects connect() with a RangeError (%s)',
    async (protocol) => {
      const manager = new ProtocolManager();
      expect(() => manager.setClientOptions({ reconnect: { maxAttempts: -1 } })).not.toThrow();
      let pending: Promise<unknown> | undefined;
      expect(() => {
        pending = manager.connect({ protocol, host: 'robot.local', port: 9090 });
      }).not.toThrow();
      await expect(pending).rejects.toThrow(RangeError);
      await expect(pending).rejects.toThrow(/reconnect\.maxAttempts/);
      expect(ws.getInstances()).toHaveLength(0);
    },
  );

  it.each(['foxglove-ws', 'rosbridge'] as const)(
    'a schema text that does not parse rejects connect() with a TypeError (%s)',
    async (protocol) => {
      const manager = new ProtocolManager();
      manager.setClientOptions({ schemaTexts: { 'my_robot/msg/Dock': 'not valid' } });
      let pending: Promise<unknown> | undefined;
      expect(() => {
        pending = manager.connect({ protocol, host: 'robot.local', port: 9090 });
      }).not.toThrow();
      await expect(pending).rejects.toThrow(TypeError);
      await expect(pending).rejects.toThrow(/"my_robot\/msg\/Dock", line 1/);
      expect(ws.getInstances()).toHaveLength(0);
    },
  );

  // A second connect() tears the first client down before it builds the
  // new one, so a failure after that point must not leave the torn-down
  // client behind as the active one.
  it.each([
    [
      'a refused client option',
      (m: ProtocolManager) => {
        m.setClientOptions({ reconnect: { maxAttempts: -1 } });
        return m.connect({ protocol: 'rosbridge', host: 'otherhost', port: 9090 });
      },
    ],
    [
      'an invalid URL',
      (m: ProtocolManager) => m.connect({ protocol: 'rosbridge', host: 'bad host', port: 9090 }),
    ],
    [
      'a refused connection',
      (m: ProtocolManager) => {
        const pending = m.connect({ protocol: 'rosbridge', host: 'otherhost', port: 9090 });
        // The old client's disconnect settles first, then the new socket exists.
        return vi
          .waitFor(() => expect(ws.getInstances()).toHaveLength(2), { timeout: 4000 })
          .then(() => {
            ws.last().simulateError('refused');
            return pending;
          });
      },
    ],
  ] as const)(
    'a failed second connect() after %s leaves no active client',
    async (_label, secondConnect) => {
      const manager = new ProtocolManager();
      const first = manager.connect({ protocol: 'rosbridge', host: 'robot.local', port: 9090 });
      ws.last().simulateOpen();
      const clientA = await first;

      await expect(secondConnect(manager)).rejects.toThrow();

      expect(clientA.isConnected).toBe(false);
      expect(manager.getClient()).toBeNull();
      expect(manager.getOptions()).toBeNull();
    },
  );
});
