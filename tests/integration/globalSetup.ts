/**
 * Boots the pinned-bridge fixture once for the whole integration run:
 * compose up, assert the ujson serializer is present, resolve the ephemeral
 * host ports, and block on protocol-level readiness for both bridges and,
 * under Zenoh, for the router's WebSocket listener.
 */
import type { GlobalSetupContext } from 'vitest/node';
import {
  RMW,
  assertDockerAvailable,
  assertUjsonPresent,
  bridgeVersions,
  composeDown,
  composeUp,
  mappedPort,
  stopOtherDomains,
} from './helpers/fixture';
import { waitForFoxglove, waitForRosbridge, waitForZenoh } from './helpers/readiness';
import { ensureWebSocket } from './helpers/ws-global';

/** Host port per container port, as resolved before the readiness waits. */
type ResolvedPorts = Map<number, number>;

/** How long a diagnostic port lookup may take before teardown goes ahead. */
const DIAGNOSTIC_LOOKUP_TIMEOUT_MS = 5_000;

async function resolveUrl(ports: ResolvedPorts, containerPort: number): Promise<string> {
  const hostPort = await mappedPort(containerPort);
  ports.set(containerPort, hostPort);
  return `ws://127.0.0.1:${hostPort}`;
}

/**
 * Runs readiness waits; when one fails, asks Docker for every port again and
 * prints both values, so a port that moved after it was resolved shows in
 * the log. The lookup is a diagnostic: its own failure is printed, never
 * thrown, and the wait's error is the one that propagates.
 */
async function withPortReport(ports: ResolvedPorts, waits: () => Promise<void>): Promise<void> {
  try {
    await waits();
  } catch (err) {
    const lines = await Promise.all(
      [...ports].map(async ([containerPort, atStart]) => {
        const now = await mappedPort(containerPort, DIAGNOSTIC_LOOKUP_TIMEOUT_MS).then(
          (port) => `${port} now`,
          (lookupErr: unknown) =>
            `lookup failed: ${lookupErr instanceof Error ? lookupErr.message : String(lookupErr)}`,
        );
        return `  ${containerPort} -> ${atStart} at start, ${now}`;
      }),
    );
    console.log(`Host ports after a failed readiness wait:\n${lines.join('\n')}`);
    throw err;
  }
}

export default async function setup({ provide }: GlobalSetupContext): Promise<() => Promise<void>> {
  const ports: ResolvedPorts = new Map();
  await ensureWebSocket();
  console.log(`docker info answered in ${await assertDockerAvailable()} ms`);
  // composeUp sits inside the try: a fixture that fails to start still has
  // its container logs saved and its half-started containers removed.
  try {
    await composeUp();
    await assertUjsonPresent();
    // A container kept from an earlier run can still hold nodes that run
    // left, and `setup.ts` would blame this run's first file for them.
    const older = await stopOtherDomains();
    if (older.length > 0) console.log(`Stopped what an earlier run left:\n${older.join('\n')}`);
    // A diagnostic: a failed lookup (a renamed package) must not skip the suite.
    const versions = await bridgeVersions().catch((err: unknown) => `unavailable: ${String(err)}`);
    console.log(`Bridge versions under test:\n${versions}`);

    const rosbridgeUrl = await resolveUrl(ports, 9090);
    const foxgloveUrl = await resolveUrl(ports, 8765);
    const foxgloveSdkUrl = await resolveUrl(ports, 8766);
    const foxgloveHiddenUrl = await resolveUrl(ports, 8767);
    const foxgloveNoPublishUrl = await resolveUrl(ports, 8768);

    await withPortReport(ports, async () => {
      await waitForRosbridge(rosbridgeUrl, '/chatter');
      await waitForFoxglove(foxgloveUrl, '/chatter');
      await waitForFoxglove(foxgloveSdkUrl, '/sdk/image');
      await waitForFoxglove(foxgloveHiddenUrl, '/chatter');
      await waitForFoxglove(foxgloveNoPublishUrl, '/chatter');
    });

    provide('rosbridgeUrl', rosbridgeUrl);
    provide('foxgloveUrl', foxgloveUrl);
    provide('foxgloveSdkUrl', foxgloveSdkUrl);
    provide('foxgloveHiddenUrl', foxgloveHiddenUrl);
    provide('foxgloveNoPublishUrl', foxgloveNoPublishUrl);

    // Only the Zenoh router listens on 7448; under the DDS middlewares there
    // is nothing to wait for, and the Zenoh tests skip.
    if (RMW === 'rmw_zenoh_cpp') {
      const zenohUrl = await resolveUrl(ports, 7448);
      await withPortReport(ports, () => waitForZenoh(zenohUrl));
      provide('zenohUrl', zenohUrl);
    }
  } catch (err) {
    // A teardown that fails too (a slow runner times out both) must not
    // replace the error that says why the fixture did not start.
    await composeDown().catch((downErr: unknown) =>
      console.warn(`Teardown after a failed start also failed: ${String(downErr)}`),
    );
    throw err;
  }

  return composeDown;
}

declare module 'vitest' {
  export interface ProvidedContext {
    rosbridgeUrl: string;
    foxgloveUrl: string;
    foxgloveSdkUrl: string;
    foxgloveHiddenUrl: string;
    foxgloveNoPublishUrl: string;
    /** The Zenoh router's `ws/` listener; set only when `RMB_RMW` is `rmw_zenoh_cpp`. */
    zenohUrl?: string;
  }
}
