import { afterEach, describe, expect, inject, it } from 'vitest';
import { FoxgloveClient } from '../../src/FoxgloveClient';
import { RosbridgeClient } from '../../src/RosbridgeClient';
import { ZenohClient } from '../../src/ZenohClient';
import type { IProtocolClient, TopicEndpoints } from '../../src/types';
import { RMW } from './helpers/fixture';
import { waitFor } from './helpers/wait';

/**
 * One node-name form on every transport (ADR 0025 decision 1): a node is
 * named `/ns/node`, and `/node` in the root namespace. The fixture's
 * `/params/demo` lives in a namespace and `/endpoints_sensor` in the root;
 * every rclpy node publishes `/parameter_events`, so one question about that
 * topic shows both forms. The Zenoh row runs only under rmw_zenoh, where the
 * fixture has a router; the two bridges run under every middleware.
 */
const NAME = /^(?:\/[A-Za-z0-9_]+)+$/;

type Row = [string, () => IProtocolClient, () => string];
const rows: Row[] = [
  [
    'Foxglove WebSocket',
    () => new FoxgloveClient({ readTopicEndpoints: true }),
    () => inject('foxgloveUrl'),
  ],
  [
    'rosbridge',
    () => new RosbridgeClient({ readTopicEndpoints: true }),
    () => inject('rosbridgeUrl'),
  ],
];
if (RMW === 'rmw_zenoh_cpp') {
  rows.push([
    'Zenoh',
    () => new ZenohClient({ readTopicEndpoints: true }),
    () => inject('zenohUrl')!,
  ]);
}

describe.each(rows)('node names in topic endpoints on %s', (_name, make, url) => {
  const clients: IProtocolClient[] = [];

  afterEach(async () => {
    for (const client of clients.splice(0)) await client.disconnect();
  });

  it('names a namespaced node /ns/node and a root node /node', async () => {
    const client = make();
    clients.push(client);
    await client.connect(url());
    // Foxglove learns its bridge's name from a topic this client holds, and
    // its graph is not known until then. The other two need nothing.
    if (client instanceof FoxgloveClient) {
      client.subscribe('/endpoints/sensor_out', () => {}, { schemaName: 'std_msgs/msg/Float32' });
    }

    let answer: TopicEndpoints[] = [];
    const expected = ['/endpoints_sensor', '/params/demo'];
    await waitFor(
      async () => {
        answer = await client.getTopicEndpoints(['/parameter_events']);
        const publishers = answer[0]?.publishers ?? [];
        return expected.every((n) => publishers.includes(n));
      },
      30_000,
      'both fixture nodes among the /parameter_events publishers',
      // On rosbridge each ask is a rosapi lookup, which a node exiting
      // mid-answer can crash for good: ask once a second, not every 200 ms.
      1_000,
    ).catch(() => {}); // the assertions below show the difference

    const [entry] = answer;
    expect(entry?.publishers).toEqual(expect.arrayContaining(expected));
    for (const name of [...(entry?.publishers ?? []), ...(entry?.subscribers ?? [])]) {
      expect(name).toMatch(NAME);
    }
  }, 60_000);
});
