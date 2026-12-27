import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { RosbridgeClient } from '../../src/RosbridgeClient';
import type { DiscoveryState } from '../../src/types';
import { execInBridge, mappedPort, startInBridge, stopInBridge } from './helpers/fixture';
import { waitFor } from './helpers/wait';

/**
 * ADR 0040 against a stock rosbridge launched in the namespace `robot1`. From
 * Jazzy on its rosapi answers only at `/robot1/rosapi/...`; Humble's keeps
 * `/rosapi/...` in any namespace, so there these tests hold the usual name.
 *
 * The bridge is this file's own, on ROS domain 18: on the fixture's domain the
 * client would find the other bridge's rosapi at `/rosapi/` first, and pass
 * without looking for the prefixed one.
 */
const DOMAIN = 'export ROS_DOMAIN_ID=18 &&';
const ROSAPI = 'rosapi/rosapi_node.*__ns:=/robot1';
const LAUNCH = '/namespaced_bridge_launch.py';

const AVAILABLE: DiscoveryState = {
  topics: { state: 'available' },
  services: { state: 'available' },
};

describe('RosbridgeClient on a rosbridge launched in a namespace (ADR 0040)', () => {
  const clients: RosbridgeClient[] = [];
  let url = '';

  beforeAll(async () => {
    await startInBridge(`${DOMAIN} exec ros2 launch ${LAUNCH} > /tmp/namespaced.log 2>&1`);
    url = `ws://127.0.0.1:${await mappedPort(9091)}`;
    // rosapi in the ROS graph and the port open, both read inside the
    // container: readiness must not be certified by the client under test.
    await waitFor(
      async () => {
        const out = await execInBridge(
          `source "/opt/ros/$ROS_DISTRO/setup.bash" && ${DOMAIN} ` +
            '(exec 3<>/dev/tcp/127.0.0.1/9091) 2>/dev/null && ros2 service list || true',
        );
        return out.includes('rosapi/get_time');
      },
      60_000,
      'the namespaced bridge and its rosapi',
      1_000,
    ).catch(async (err: unknown) => {
      const log = await execInBridge('tail -n 30 /tmp/namespaced.log || true');
      throw new Error(`${String(err)}\nnamespaced bridge log:\n${log}`);
    });
  }, 90_000);

  afterEach(async () => {
    for (const client of clients.splice(0)) await client.disconnect();
  });

  // Everything on domain 18 goes, the daemon `ros2 service list` leaves behind
  // included, and is gone before the next file runs. Under Zenoh every domain
  // shares the fixture's router: one node left here makes ZenohClient see two
  // domains, use neither, and fail every later test of its own (2026-12-27).
  afterAll(async () => {
    await execInBridge(
      'left() { grep -lzx ROS_DOMAIN_ID=18 /proc/[0-9]*/environ 2>/dev/null | cut -d/ -f3; }; ' +
        'for sig in TERM KILL; do kill -$sig $(left) 2>/dev/null; ' +
        'for _ in $(seq 20); do [ -z "$(left)" ] && exit 0; sleep 0.25; done; done; ' +
        'echo "still on domain 18: $(left)" >&2; exit 1',
    );
  }, 30_000);

  function makeClient(discoveryRefreshMs: number): {
    client: RosbridgeClient;
    seen: DiscoveryState[];
  } {
    const client = new RosbridgeClient({ discoveryRefreshMs });
    clients.push(client);
    const seen: DiscoveryState[] = [];
    client.onDiscoveryStateChange((s) => seen.push(s));
    return { client, seen };
  }

  it('lists its topics and services right after connect, with no false alarm', async () => {
    // Refresh off: the lists can only come from the reads the connect makes.
    const { client, seen } = makeClient(0);
    await client.connect(url);
    await waitFor(
      () =>
        client.getDiscoveryState().topics.state === 'available' &&
        client.getDiscoveryState().services.state === 'available',
      10_000,
      'both lists available',
    );

    expect((await client.getAvailableTopics()).map((t) => t.topic)).toContain(
      '/robot1/client_count',
    );
    expect(client.getAvailableServices().map((s) => s.name)).toContain(
      '/robot1/rosbridge_websocket/get_parameters',
    );
    expect(await client.getParameterNodes()).toContain('/robot1/rosbridge_websocket');

    // Past the confirming ask, 2 s after a refusal, which would mark them.
    await new Promise((r) => setTimeout(r, 4_000));
    expect(client.getDiscoveryState()).toEqual(AVAILABLE);
    expect(seen.filter((s) => s.topics.state === 'unavailable')).toEqual([]);
  }, 30_000);

  it('goes helper-missing when its rosapi dies, and finds it again under the same name', async () => {
    const { client } = makeClient(1_000);
    await client.connect(url);
    const both = (state: string): boolean => {
      const s = client.getDiscoveryState();
      return s.topics.state === state && s.services.state === state;
    };
    await waitFor(() => both('available'), 10_000, 'both lists available');

    await stopInBridge(ROSAPI);
    await waitFor(() => both('unavailable'), 20_000, 'both lists unavailable');
    expect(client.getDiscoveryState().topics).toEqual({
      state: 'unavailable',
      reason: 'helper-missing',
    });

    await startInBridge(`${DOMAIN} exec ros2 run rosapi rosapi_node --ros-args -r __ns:=/robot1`);
    await waitFor(() => both('available'), 30_000, 'both lists available again');
  }, 90_000);
});
