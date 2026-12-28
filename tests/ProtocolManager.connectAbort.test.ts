import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { ProtocolManager } from '../src/ProtocolManager';
import { installMockWebSocket, type MockWebSocketHandle } from './_helpers/mock-websocket';

describe('ProtocolManager connect abort (ADR 0003)', () => {
  let ws: MockWebSocketHandle;

  beforeEach(() => {
    ws = installMockWebSocket();
  });

  afterEach(() => {
    ws.restore();
  });

  it('forwards ConnectOptions to the client: aborting mid-attempt rejects and stores no client', async () => {
    const manager = new ProtocolManager();
    const controller = new AbortController();

    const promise = manager.connect(
      { protocol: 'rosbridge', host: 'localhost' },
      { signal: controller.signal },
    );
    expect(ws.getInstances().length).toBe(1); // attempt reached the wire

    controller.abort();

    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
    expect(manager.getClient()).toBeNull();
  });

  it('checks the signal before any side effect: a pre-aborted call leaves the active client connected', async () => {
    const manager = new ProtocolManager();
    const first = manager.connect({ protocol: 'rosbridge', host: 'localhost' });
    ws.last().simulateOpen();
    const clientA = await first;
    expect(clientA.isConnected).toBe(true);

    const controller = new AbortController();
    controller.abort();

    await expect(
      manager.connect({ protocol: 'rosbridge', host: 'otherhost' }, { signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });

    // The pre-aborted call must not have torn down the live connection or
    // opened a new socket.
    expect(manager.getClient()).toBe(clientA);
    expect(clientA.isConnected).toBe(true);
    expect(ws.getInstances().length).toBe(1);

    await manager.disconnect();
  });
});

describe('ProtocolManager holds one client, connecting or connected', () => {
  let ws: MockWebSocketHandle;
  const unhandled: unknown[] = [];
  const onUnhandled = (err: unknown): void => void unhandled.push(err);
  const OPEN = 1;

  beforeEach(() => {
    ws = installMockWebSocket();
    unhandled.length = 0;
    process.on('unhandledRejection', onUnhandled);
  });

  afterEach(() => {
    process.off('unhandledRejection', onUnhandled);
    ws.restore();
  });

  const tick = () => new Promise((r) => setTimeout(r, 10));
  const openUrls = () =>
    ws
      .getInstances()
      .filter((s) => s.readyState === OPEN)
      .map((s) => s.url);
  /** Open every socket still connecting, as a reachable robot would. */
  const openAll = async () => {
    await tick();
    for (const s of ws.getInstances()) if (s.readyState === 0) s.simulateOpen();
    await tick();
  };
  /** Disconnect with a server that closes at once, not after the 2 s limit. */
  const leave = async (manager: ProtocolManager) => {
    const left = manager.disconnect();
    for (const s of ws.getInstances()) if (s.readyState === OPEN) s.simulateClose();
    await left;
  };

  it('a second connect() cancels the one still connecting, and the last one wins', async () => {
    const manager = new ProtocolManager();
    const first = manager.connect({ protocol: 'rosbridge', host: 'one' });
    const second = manager.connect({ protocol: 'rosbridge', host: 'two' });
    await openAll();

    await expect(first).rejects.toMatchObject({ name: 'AbortError' });
    expect(manager.getClient()).toBe(await second);
    expect(manager.getOptions()?.host).toBe('two');
    expect(openUrls()).toEqual(['ws://two:9090']);
    await manager.disconnect();
    expect(openUrls()).toEqual([]);
  });

  it('a caller that does not catch the cancelled connect() gets no unhandled rejection', async () => {
    const manager = new ProtocolManager();
    void manager.connect({ protocol: 'rosbridge', host: 'one' });
    const second = manager.connect({ protocol: 'rosbridge', host: 'two' });
    await openAll();
    await second;
    expect(unhandled).toEqual([]);
    await leave(manager);
  });

  it('two connect() calls while the old client closes leave only the last one', async () => {
    const manager = new ProtocolManager();
    const old = manager.connect({ protocol: 'rosbridge', host: 'old' });
    await openAll();
    await old;

    const first = manager.connect({ protocol: 'rosbridge', host: 'one' });
    const second = manager.connect({ protocol: 'rosbridge', host: 'two' });
    // The old client's close waits for the server's answer, 2 s at most.
    ws.getInstances()[0]!.simulateClose();
    await openAll();

    await expect(first).rejects.toMatchObject({ name: 'AbortError' });
    expect(manager.getClient()).toBe(await second);
    expect(ws.getInstances().map((s) => s.url)).toEqual(['ws://old:9090', 'ws://two:9090']);
    await leave(manager);
  });

  it('a connect() from app code that runs inside connect() cancels it without an unhandled rejection', async () => {
    const manager = new ProtocolManager();
    let second: Promise<unknown> | undefined;
    // The logger is app code, called before manager.connect() has returned.
    const log = (line: unknown): void => {
      if (!second && String(line).includes('ws://one')) {
        second = manager.connect({ protocol: 'rosbridge', host: 'two' });
      }
    };
    manager.setClientOptions({ logger: { log, warn: () => {}, error: () => {} } });

    void manager.connect({ protocol: 'rosbridge', host: 'one' });
    expect(second).toBeDefined();
    await openAll();
    // The first one's close waits for the server's answer, 2 s at most.
    for (const s of ws.getInstances()) if (s.url.includes('one')) s.simulateClose();
    await tick();

    expect(manager.getClient()).toBe(await second);
    expect(openUrls()).toEqual(['ws://two:9090']);
    expect(unhandled).toEqual([]);
    await leave(manager);
  });

  it('a cancelled connect() leaves the connection that replaced it open', async () => {
    const manager = new ProtocolManager();
    const first = manager.connect({ protocol: 'rosbridge', host: 'one' });
    // Connected, but the manager has not resumed yet when the next call comes.
    ws.last().simulateOpen();
    const second = manager.connect({ protocol: 'rosbridge', host: 'two' });
    // The second waits for the first one's close; the third does not.
    const third = manager.connect({ protocol: 'rosbridge', host: 'three' });
    await openAll();
    const client = await third;

    ws.getInstances()[0]!.simulateClose(); // now the second resumes
    await expect(first).rejects.toMatchObject({ name: 'AbortError' });
    await expect(second).rejects.toMatchObject({ name: 'AbortError' });
    expect(client.isConnected).toBe(true);
    expect(manager.getClient()).toBe(client);
    expect(openUrls()).toEqual(['ws://three:9090']);
    await leave(manager);
  });

  it('disconnect() cancels a connect() still in progress', async () => {
    const manager = new ProtocolManager();
    const connecting = manager.connect({ protocol: 'rosbridge', host: 'one' });
    await manager.disconnect();
    await openAll();

    await expect(connecting).rejects.toMatchObject({ name: 'AbortError' });
    expect(manager.getClient()).toBeNull();
    expect(openUrls()).toEqual([]);
  });
});
