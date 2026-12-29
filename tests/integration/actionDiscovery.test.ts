import { afterAll, afterEach, beforeAll, describe, expect, inject, it } from 'vitest';
import { FoxgloveClient } from '../../src/FoxgloveClient';
import { RosbridgeClient } from '../../src/RosbridgeClient';
import {
  execInBridge,
  mappedPort,
  portOpen,
  ROS_DISTRO,
  startInBridge,
  stopInBridge,
  stopOtherDomains,
} from './helpers/fixture';
import { waitFor } from './helpers/wait';

/**
 * Action names and types (ADR 0041) against real bridges. On rosbridge the
 * type is read from the text of refusals, which no protocol fixes, so both
 * texts are pinned here on every distro. The Zenoh half is in zenoh.test.ts.
 */
const SLOW = '/fixture/slow';
const LOOKUP_TRANSFORM = 'tf2_msgs/action/LookupTransform';

// The suite's readiness checks wait for a topic, and the node that serves the
// action can start after it: rosapi then truthfully lists no action.
beforeAll(async () => {
  const client = new RosbridgeClient();
  await client.connect(inject('rosbridgeUrl'));
  try {
    await waitFor(
      async () => (await client.getActionNames()).includes(SLOW),
      30_000,
      `${SLOW} listed by rosapi`,
      200,
    );
  } finally {
    await client.disconnect();
  }
});

describe('action discovery on rosbridge', () => {
  const clients: RosbridgeClient[] = [];

  async function connected(url: string): Promise<RosbridgeClient> {
    const client = new RosbridgeClient();
    clients.push(client);
    await client.connect(url);
    return client;
  }

  afterEach(async () => {
    for (const client of clients.splice(0)) await client.disconnect();
  });

  it('lists the action and reads its type from the refused call; rosapi survives', async () => {
    const client = await connected(inject('rosbridgeUrl'));
    await expect(client.getActionNames()).resolves.toContain(SLOW);
    await expect(client.getActionType(SLOW)).resolves.toBe(LOOKUP_TRANSFORM);
    await expect(client.getActionType('/no_such_action')).resolves.toBeNull();
    await expect(client.getActionNames()).resolves.toContain(SLOW);
  });

  describe('when the package of the action has no services', () => {
    // A second stock rosbridge, beside the fixture's, that cannot import
    // tf2_msgs.srv: what a package that defines only actions looks like to it.
    const NODE = 'rosbridge_no_services';
    const LOG = '/tmp/rosbridge_no_services.log';
    const HIDE = '/tmp/hide_tf2_srv';
    let url = '';

    beforeAll(async () => {
      const hook = [
        'import sys',
        'class Hide:',
        '    def find_spec(self, name, path=None, target=None):',
        "        if name == 'tf2_msgs.srv':",
        '            raise ModuleNotFoundError("No module named \'tf2_msgs.srv\'", name=name)',
        'sys.meta_path.insert(0, Hide())',
        '',
      ].join('\n');
      const encoded = Buffer.from(hook).toString('base64');
      await execInBridge(
        `mkdir -p ${HIDE} && echo ${encoded} | base64 -d > ${HIDE}/sitecustomize.py`,
      );
      await startInBridge(
        `export PYTHONPATH=${HIDE}:$PYTHONPATH && exec ros2 run rosbridge_server ` +
          `rosbridge_websocket --ros-args -r __node:=${NODE} -p port:=9091 > ${LOG} 2>&1`,
      );
      await portOpen(9091, LOG);
      url = `ws://127.0.0.1:${await mappedPort(9091)}`;
      // The port opens before the new node has discovered the action, and until
      // then the bridge truthfully says that its services do not exist.
      const client = await connected(url);
      await waitFor(
        async () => {
          const answer = await client
            .callService(`${SLOW}/_action/get_result`, {})
            .catch((err: unknown) => String(err));
          return typeof answer === 'string' && !answer.includes('does not exist');
        },
        20_000,
        `${SLOW} known to the second bridge`,
        200,
      );
    }, 90_000);

    afterAll(async () => {
      await stopInBridge(NODE);
    });

    it('reads the type back from the robot log, time after time on one connection', async () => {
      const client = await connected(url);
      const types: (string | null)[] = [];
      for (let i = 0; i < 10; i++) types.push(await client.getActionType(SLOW));
      // Humble's bridge does not always pass its log on; the type is then null.
      const read = ROS_DISTRO === 'humble' ? types.filter((t) => t !== null) : types;
      expect(read.length).toBeGreaterThan(0);
      expect(read).toEqual(Array(read.length).fill(LOOKUP_TRANSFORM));
      // Proves the route: the call named only the package, on this distro too.
      const log = await execInBridge(`cat ${LOG}`);
      expect(log).toContain('Unable to import tf2_msgs.srv from package tf2_msgs.');
    });

    // The bridge accepts a wrong type for a topic it does not know yet. Not on
    // Humble, whose bridge does not always pass its log on.
    it.skipIf(ROS_DISTRO === 'humble')(
      'reads the type when the bridge learns of the feedback topic only during the read',
      async () => {
        const LATE = '/fixture/late';
        const node = [
          'import rclpy',
          'from std_srvs.srv import Empty',
          'from tf2_msgs.action import LookupTransform as A',
          'rclpy.init()',
          "n = rclpy.create_node('late_feedback')",
          'pubs = []',
          'def advertise():',
          '    if not pubs:',
          `        pubs.append(n.create_publisher(A.Impl.FeedbackMessage, '${LATE}/_action/feedback', 10))`,
          'def start(q, r):',
          '    n.create_timer(1.0, advertise)',
          '    return r',
          `a = n.create_service(A.Impl.GetResultService, '${LATE}/_action/get_result', lambda q, r: r)`,
          `b = n.create_service(Empty, '${LATE}/start', start)`,
          'rclpy.spin(n)',
        ].join('\n');
        const encoded = Buffer.from(node).toString('base64');
        await execInBridge(`echo ${encoded} | base64 -d > /tmp/late_feedback.py`);
        await startInBridge('exec python3 /tmp/late_feedback.py');
        try {
          const client = await connected(url);
          await waitFor(
            async () => {
              const answer = await client
                .callService(`${LATE}/_action/get_result`, {})
                .catch((err: unknown) => String(err));
              return typeof answer === 'string' && !answer.includes('does not exist');
            },
            20_000,
            `${LATE} known to the second bridge`,
            200,
          );
          // The topic appears one second after this answer.
          await waitFor(
            () =>
              client.callService(`${LATE}/start`, {}).then(
                () => true,
                () => false,
              ),
            20_000,
            `${LATE}/start answered`,
            200,
          );
          await expect(client.getActionType(LATE)).resolves.toBe(LOOKUP_TRANSFORM);
        } finally {
          await stopInBridge('late_feedback');
        }
      },
      60_000,
    );

    // Not on Humble: its bridge often passes an app that subscribes to /rosout
    // only the last ten old lines and then nothing, with or without a type read.
    it.skipIf(ROS_DISTRO === 'humble')(
      "leaves the app's own log subscription in place",
      async () => {
        const client = await connected(url);
        const lines: string[] = [];
        client.subscribe('/rosout', (m) => lines.push(JSON.stringify(m.data)), {
          maxFrequency: 0,
          disableAdaptive: true,
        });
        await expect(client.getActionType(SLOW)).resolves.toBe(LOOKUP_TRANSFORM);
        const service = `/no_such_service_${Date.now()}`;
        await waitFor(
          async () => {
            await client.callService(service, {}).catch(() => undefined);
            return lines.some((l) => l.includes(service));
          },
          10_000,
          'a log line after the type read',
          250,
        );
      },
    );
  });
});

/**
 * Writes the script of a node named `node` that serves `action`, and returns
 * its path. It handles SIGTERM itself: with rclpy's own handler a spinning node
 * sometimes ignores the signal and runs on (6 of 16 on Lyrical, 1 of 8 on
 * Jazzy), and the bridge then rightly keeps its topics.
 */
async function writeActionServer(node: string, action: string): Promise<string> {
  const script = [
    'import signal',
    'import rclpy',
    'from rclpy.action import ActionServer',
    'from rclpy.signals import SignalHandlerOptions',
    'from tf2_msgs.action import LookupTransform',
    'stopped = []',
    'signal.signal(signal.SIGTERM, lambda *_: stopped.append(True))',
    'rclpy.init(signal_handler_options=SignalHandlerOptions.NO)',
    `n = rclpy.create_node('${node}')`,
    `s = ActionServer(n, LookupTransform, '${action}', execute_callback=lambda g: None)`,
    'while not stopped:',
    '    rclpy.spin_once(n, timeout_sec=0.1)',
    's.destroy()',
    'n.destroy_node()',
    'rclpy.shutdown()',
  ].join('\n');
  const path = `/tmp/${node}.py`;
  const encoded = Buffer.from(script).toString('base64');
  await execInBridge(`echo ${encoded} | base64 -d > ${path}`);
  return path;
}

describe('action discovery on foxglove_bridge', () => {
  const clients: FoxgloveClient[] = [];

  async function connected(url: string): Promise<FoxgloveClient> {
    const client = new FoxgloveClient();
    clients.push(client);
    await client.connect(url);
    return client;
  }

  afterEach(async () => {
    for (const client of clients.splice(0)) await client.disconnect();
  });

  it('lists the action and its type on a bridge launched with include_hidden', async () => {
    const client = await connected(inject('foxgloveHiddenUrl'));
    await expect(client.getActionNames()).resolves.toContain(SLOW);
    await expect(client.getActionType(SLOW)).resolves.toBe(LOOKUP_TRANSFORM);
    await expect(client.getActionType('/no_such_action')).resolves.toBeNull();
  });

  it('lists an action that starts and drops it when its server stops', async () => {
    const SHORT = '/fixture/short_lived';
    const client = await connected(inject('foxgloveHiddenUrl'));
    await expect(client.getActionNames()).resolves.not.toContain(SHORT);
    await startInBridge(`exec python3 ${await writeActionServer('short_lived_action', SHORT)}`);
    try {
      await waitFor(
        async () => (await client.getActionNames()).includes(SHORT),
        20_000,
        `${SHORT} listed`,
        200,
      );
    } finally {
      await stopInBridge('short_lived_action');
    }
    // A stopped node leaves the graph after its middleware's lease, at worst.
    await waitFor(
      async () => !(await client.getActionNames()).includes(SHORT),
      40_000,
      `${SHORT} dropped`,
      200,
    );
  }, 90_000);

  it('says a default bridge does not list actions, and knows no type', async () => {
    const client = await connected(inject('foxgloveUrl'));
    await expect(client.getActionNames()).rejects.toMatchObject({
      name: 'DiscoveryUnavailableError',
      reason: 'not-offered',
    });
    await expect(client.getActionType(SLOW)).resolves.toBeNull();
  });

  // Both kinds of bridge list the same names on a robot with no actions, so
  // the client asks the bridge's own parameter, over the bridge itself. Each
  // test has its own bridge on ROS domain 18, where the only action servers are
  // those it starts.
  describe('on a robot of its own', () => {
    const LOG = '/tmp/foxglove_domain_18.log';

    async function bridge(hidden: boolean, launchArgs = ''): Promise<string> {
      await startInBridge(
        'export ROS_DOMAIN_ID=18 && exec ros2 launch foxglove_bridge foxglove_bridge_launch.xml ' +
          `port:=9091 include_hidden:=${hidden} ${launchArgs} > ${LOG} 2>&1`,
      );
      await portOpen(9091, LOG);
      return `ws://127.0.0.1:${await mappedPort(9091)}`;
    }

    afterEach(async () => {
      await stopOtherDomains();
    });

    it('gives an empty list when the bridge shows hidden names', async () => {
      const client = await connected(await bridge(true));
      await expect(client.getActionNames()).resolves.toEqual([]);
    }, 60_000);

    // A topic stays in the ROS graph while anything subscribes to it.
    it('gives an empty list when the last action stops while the app follows its feedback', async () => {
      const ENDING = '/fixture/ending';
      const script = await writeActionServer('ending_action', ENDING);
      const client = await connected(await bridge(true));
      // Asked the moment its status topic is listed, which is usually a few
      // milliseconds before its services: the call waits for those. In the few
      // starts where the services come first this passes without the wait. Red
      // on the code before the wait, 2026-12-29: Jazzy on Fast DDS, Kilted on
      // Zenoh.
      let asked: Promise<unknown> | undefined;
      const stopListening = client.onTopicsChange((topics) => {
        if (asked || !topics.some((t) => t.topic === `${ENDING}/_action/status`)) return;
        asked = client.getActionNames().catch((err: unknown) => err);
      });
      await startInBridge(`export ROS_DOMAIN_ID=18 && exec python3 ${script}`);
      await waitFor(() => asked !== undefined, 20_000, `${ENDING} listed`, 200);
      stopListening();
      expect(await asked).toEqual([ENDING]);
      const listed = async (topic: string) =>
        (await client.getAvailableTopics()).some((t) => t.topic === `${ENDING}/_action/${topic}`);
      await waitFor(() => listed('feedback'), 10_000, 'the feedback topic listed', 200);
      client.subscribe(`${ENDING}/_action/feedback`, () => undefined);
      // Any answer from the bridge shows it has read the subscribe before it.
      await client.getParameters('/foxglove_bridge', ['include_hidden']);
      await stopInBridge('ending_action');
      await waitFor(async () => !(await listed('status')), 40_000, 'the status topic gone', 200);
      expect(await listed('feedback')).toBe(true);
      await expect(client.getActionNames()).resolves.toEqual([]);
    }, 120_000);

    // The bridge keeps listing the services of a node that stopped.
    it('gives an empty list beside a second bridge that has stopped', async () => {
      const SECOND = 'foxglove_bridge_debug';
      const client = await connected(await bridge(true));
      await startInBridge(
        'export ROS_DOMAIN_ID=18 && exec ros2 run foxglove_bridge foxglove_bridge ' +
          `--ros-args -r __node:=${SECOND} -p port:=9092 > /tmp/${SECOND}.log 2>&1`,
      );
      const listed = () =>
        client.getAvailableServices().some((s) => s.name === `/${SECOND}/get_parameters`);
      await waitFor(listed, 20_000, `${SECOND} listed`, 200);
      await stopInBridge(SECOND);
      await waitFor(
        async () => !(await execInBridge('ps -eo args || true')).includes(`__node:=${SECOND}`),
        10_000,
        `${SECOND} stopped`,
        200,
      );
      expect(listed()).toBe(true);
      await expect(client.getActionNames()).resolves.toEqual([]);
    }, 90_000);

    // The bridge shows the action's topics and, by its own setting, never its
    // services. The time is checked too: before the call waited for services
    // that are only late, it gave this answer at once.
    it('rejects after 1 s, naming service_whitelist, when that leaves out the services of the action', async () => {
      const HALF = '/fixture/half_shown';
      const script = await writeActionServer('half_shown_action', HALF);
      const client = await connected(
        await bridge(true, `service_whitelist:="['/.*/get_parameters']"`),
      );
      await startInBridge(`export ROS_DOMAIN_ID=18 && exec python3 ${script}`);
      await waitFor(
        async () =>
          (await client.getAvailableTopics()).some((t) => t.topic === `${HALF}/_action/status`) &&
          client.getAvailableServices().some((s) => s.name === '/half_shown_action/get_parameters'),
        20_000,
        `the status topic and the other services of ${HALF} listed`,
        200,
      );
      const start = performance.now();
      const err = await client.getActionNames().catch((e: unknown) => e);
      const waited = performance.now() - start;
      expect(err).toMatchObject({ name: 'DiscoveryUnavailableError', reason: 'not-offered' });
      expect(String(err)).toContain("lists action topics and not the actions' services");
      expect(String(err)).toContain('service_whitelist');
      expect(waited).toBeGreaterThan(950);
      // The 1 s wait, with room for a slow machine.
      expect(waited).toBeLessThan(2_000);
      expect(client.getAvailableServices().some((s) => s.name.includes('/_action/'))).toBe(false);
    }, 90_000);

    it('rejects when the bridge hides them', async () => {
      const client = await connected(await bridge(false));
      await expect(client.getActionNames()).rejects.toMatchObject({ reason: 'not-offered' });
    }, 60_000);
  });
});
