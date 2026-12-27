// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * A fixture that fails while starting is when its container logs matter most:
 * the global setup must save them and tear down (`composeDown`) whatever
 * step fails, `composeUp` included, so a red CI job has logs to upload and no
 * half-started containers stay behind.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import setup from './integration/globalSetup';

// vi.mock and vi.hoisted run before the imports above, whatever their place.
const fixture = vi.hoisted(() => ({
  RMW: 'rmw_fastrtps_cpp',
  assertDockerAvailable: vi.fn(async () => 1),
  assertUjsonPresent: vi.fn(async () => {}),
  bridgeVersions: vi.fn(async () => ''),
  composeDown: vi.fn(async () => {}),
  composeUp: vi.fn(async () => {}),
  mappedPort: vi.fn(async (_containerPort: number, _timeoutMs?: number) => 1),
  stopOtherDomains: vi.fn(async (): Promise<string[]> => []),
}));

vi.mock('./integration/helpers/fixture', () => fixture);
vi.mock('./integration/helpers/ws-global', () => ({ ensureWebSocket: vi.fn(async () => {}) }));
const readiness = vi.hoisted(() => ({
  waitForFoxglove: vi.fn(async () => {}),
  waitForRosbridge: vi.fn(async () => {}),
  waitForZenoh: vi.fn(async () => {}),
}));

vi.mock('./integration/helpers/readiness', () => readiness);

const context = { provide: vi.fn() } as unknown as Parameters<typeof setup>[0];

describe('integration global setup', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // clearAllMocks keeps implementations; the port tests replace this one.
    fixture.mappedPort.mockReset();
    fixture.mappedPort.mockImplementation(async () => 1);
    // A one-shot failure a test queued but never reached must not leak on.
    for (const wait of Object.values(readiness)) {
      wait.mockReset();
      wait.mockImplementation(async () => {});
    }
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  it('tears down, saving the logs, when compose up fails', async () => {
    fixture.composeUp.mockRejectedValueOnce(new Error('compose up timed out'));
    await expect(setup(context)).rejects.toThrow('compose up timed out');
    expect(fixture.composeDown).toHaveBeenCalledTimes(1);
  });

  it('reports the start failure, not the teardown failure, when both fail', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    fixture.composeUp.mockRejectedValueOnce(new Error('compose up timed out'));
    fixture.composeDown.mockRejectedValueOnce(new Error('compose down timed out'));
    await expect(setup(context)).rejects.toThrow('compose up timed out');
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('compose down timed out'));
  });

  it('tears down when a readiness step fails', async () => {
    fixture.assertUjsonPresent.mockRejectedValueOnce(new Error('no ujson'));
    await expect(setup(context)).rejects.toThrow('no ujson');
    expect(fixture.composeDown).toHaveBeenCalledTimes(1);
  });

  it('prints each host port as resolved and as Docker maps it now when a wait fails', async () => {
    fixture.mappedPort.mockImplementation(async (containerPort: number) => containerPort + 30000);
    readiness.waitForFoxglove.mockImplementationOnce(async () => {
      // The port moved after it was resolved.
      fixture.mappedPort.mockImplementation(async (containerPort: number) =>
        containerPort === 8765 ? 40000 : containerPort + 30000,
      );
      throw new Error('foxglove_bridge at ws://127.0.0.1:38765 not ready');
    });
    await expect(setup(context)).rejects.toThrow('not ready');
    const printed = vi
      .mocked(console.log)
      .mock.calls.map((call) => String(call[0]))
      .join('\n');
    expect(printed).toContain('8765 -> 38765 at start, 40000 now');
    expect(printed).toContain('9090 -> 39090 at start, 39090 now');
    expect(fixture.composeDown).toHaveBeenCalledTimes(1);
  });

  it('caps each port lookup after a failed wait at 5 s, so teardown is not held up', async () => {
    readiness.waitForFoxglove.mockRejectedValueOnce(new Error('not ready'));
    await expect(setup(context)).rejects.toThrow('not ready');
    // Five lookups before the waits, then the five diagnostic ones.
    const diagnostic = fixture.mappedPort.mock.calls.slice(5);
    expect(diagnostic).toHaveLength(5);
    for (const call of diagnostic) expect(call[1]).toBe(5_000);
  });

  it('still tears down when the port lookup after a failed wait fails too', async () => {
    readiness.waitForRosbridge.mockImplementationOnce(async () => {
      fixture.mappedPort.mockRejectedValue(new Error('compose port timed out'));
      throw new Error('rosbridge not ready');
    });
    await expect(setup(context)).rejects.toThrow('rosbridge not ready');
    const printed = vi
      .mocked(console.log)
      .mock.calls.map((call) => String(call[0]))
      .join('\n');
    expect(printed).toContain('9090 -> 1 at start, lookup failed: compose port timed out');
    expect(fixture.composeDown).toHaveBeenCalledTimes(1);
  });

  it('leaves the fixture up and hands back the teardown when setup succeeds', async () => {
    const teardown = await setup(context);
    expect(fixture.composeDown).not.toHaveBeenCalled();
    expect(teardown).toBe(fixture.composeDown);
  });
});
