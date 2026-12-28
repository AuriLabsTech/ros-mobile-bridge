import { afterEach, beforeEach, describe, expect, inject, it, vi } from 'vitest';
import { FoxgloveClient } from '../../src/FoxgloveClient';
import { RosbridgeClient } from '../../src/RosbridgeClient';
import type { IProtocolClient, ProtocolClientOptions } from '../../src/types';
import { execInBridge, publishUntilEchoed, startInBridge, stopInBridge } from './helpers/fixture';
import { startLinkRelay, type LinkRelay } from './helpers/linkRelay';
import { waitFor } from './helpers/wait';

/**
 * A `priority: 'control'` publish waits for the next timer tick. What becomes
 * of it when the link drops first, and when it cannot be encoded, against the
 * real bridges.
 */
const TWIST = 'geometry_msgs/msg/Twist';
const twist = (x: unknown) => ({ linear: { x, y: 0, z: 0 }, angular: { x: 0, y: 0, z: 0 } });

const transports: Array<{
  label: string;
  make: (options?: ProtocolClientOptions) => IProtocolClient;
  url: () => string;
}> = [
  { label: 'Foxglove', make: (o) => new FoxgloveClient(o), url: () => inject('foxgloveUrl') },
  { label: 'rosbridge', make: (o) => new RosbridgeClient(o), url: () => inject('rosbridgeUrl') },
];

describe.each(transports)('$label: a waiting control publish', ({ label, make, url }) => {
  let relay: LinkRelay;
  const clients: IProtocolClient[] = [];
  const echoes: string[] = [];

  beforeEach(async () => {
    relay = await startLinkRelay(url());
  });
  afterEach(async () => {
    try {
      for (const client of clients.splice(0)) await client.disconnect();
    } finally {
      await relay.close();
      for (const pattern of echoes.splice(0)) await stopInBridge(pattern);
    }
  });

  /** Echoes `topic` inside the container to a fresh log, and returns the log's path. */
  async function echo(topic: string): Promise<string> {
    const log = `/tmp${topic.replace(/\//g, '_')}.log`;
    echoes.push(`ros2 topic echo ${topic} `);
    await execInBridge(`rm -f ${log}`);
    await startInBridge(`exec ros2 topic echo ${topic} ${TWIST} > ${log} 2>&1`);
    return log;
  }

  // Up to 0.1.22 rosbridge sent it; Foxglove did not in this scenario.
  it('is not sent on the connection after a drop', async () => {
    const topic = `/control_publish/${label.toLowerCase()}_drop`;
    const log = await echo(topic);
    const client = make();
    // rosbridge has one publisher per topic for all its clients. A second
    // client keeps it, and its match with the echo, over the drop: a stale
    // value sent right after the reconnect would be seen.
    const keeper = make();
    clients.push(client, keeper);
    await keeper.connect(url());
    keeper.ensureAdvertised(topic, TWIST);
    await client.connect(relay.url);
    await publishUntilEchoed(
      log,
      () => client.publish(topic, TWIST, twist(1)),
      (out) => out.includes('x: 1.0'),
      'a first move',
    );

    // A late timer, as in a browser's background tab: the tick the publish
    // waits for does not come before the client has reconnected.
    const realSetTimeout = globalThis.setTimeout;
    const late = vi
      .spyOn(globalThis, 'setTimeout')
      .mockImplementation(((run: () => void) => realSetTimeout(run, 60_000)) as never);
    client.publish(topic, TWIST, twist(2), { priority: 'control' });
    expect(late).toHaveBeenCalled();
    late.mockRestore();

    relay.drop();
    await waitFor(() => !client.isConnected, 5_000, 'the drop seen', 20);
    await client.connect(relay.url);
    // At `'data'`: a control publish would replace the stale one on its topic,
    // and hide it.
    await publishUntilEchoed(
      log,
      () => client.publish(topic, TWIST, twist(3)),
      (out) => out.includes('x: 3.0'),
      'a move after the reconnect',
    );
    expect(await execInBridge(`cat ${log}`)).not.toContain('x: 2.0');
  });

  it('that cannot be encoded is logged and dropped, and the one behind it arrives', async () => {
    const name = label.toLowerCase();
    const bad = `/control_publish/${name}_bad`;
    const good = `/control_publish/${name}_good`;
    const log = await echo(good);
    const errors: string[] = [];
    const client = make({
      logger: { log: () => {}, warn: () => {}, error: (line) => void errors.push(String(line)) },
    });
    clients.push(client);
    await client.connect(relay.url);
    client.ensureAdvertised(bad, TWIST);
    await publishUntilEchoed(
      log,
      () => client.publish(good, TWIST, twist(1)),
      (out) => out.includes('x: 1.0'),
      'a first move',
    );

    client.publish(bad, TWIST, twist(1n), { priority: 'control' });
    client.publish(good, TWIST, twist(2), { priority: 'control' });
    await client.disconnect();

    expect(errors.filter((line) => line.includes(bad))).toHaveLength(1);
    await waitFor(() => relay.live === 0, 3_000, 'the socket closed', 20);
    await waitFor(
      async () => (await execInBridge(`cat ${log}`)).includes('x: 2.0'),
      10_000,
      'the publish behind the bad one at the echo',
      500,
    );
  });
});
