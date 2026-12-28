import { afterAll, afterEach, describe, expect, inject, it, onTestFinished } from 'vitest';
import { RosbridgeClient } from '../../src/RosbridgeClient';
import type { RosMessage, TopicEndpoints, TopicInfo } from '../../src/types';
import { ROBOT_NOW } from '../../src/robotTime';
import {
  execInBridge,
  startInBridge,
  startPublisher,
  stopInBridge,
  stopPublisher,
} from './helpers/fixture';
import { waitFor } from './helpers/wait';

/**
 * RosbridgeClient against a real `rosbridge_server` (the distro `RMB_ROS_DISTRO` picks,
 * pinned except on Rolling, ujson serializer present). Every frame on this wire carries the escaped
 * slashes (`"\/chatter"`) that the MockWebSocket harness cannot produce
 * faithfully, so simply operating here exercises the RMB-46 surface.
 */
describe('RosbridgeClient against a stock ujson rosbridge_server', () => {
  const clients: RosbridgeClient[] = [];

  function makeClient(): RosbridgeClient {
    const client = new RosbridgeClient();
    clients.push(client);
    return client;
  }

  afterEach(async () => {
    for (const client of clients.splice(0)) {
      await client.disconnect();
    }
  });

  it('reports who publishes and who subscribes through rosapi, leaving the bridge out (ADR 0025)', async () => {
    const client = new RosbridgeClient({ readTopicEndpoints: true });
    clients.push(client);
    await client.connect(inject('rosbridgeUrl'));
    // Makes /rosbridge_websocket a subscriber of the sensor topic, which the
    // answer must not list. Typed, because when this file runs first, this
    // test runs within about a second of the fixture starting. In CI run
    // 46906142002 (2026-12-02, Jazzy, Fast DDS) the bridge log shows rosbridge
    // refusing the type-less subscribe 13 ms after connect ("Cannot infer
    // topic type ... not yet advertised"). The client repairs a refused
    // subscribe when a topics read lists the topic; when the read on connect
    // does not list it yet, that is the 30 s topics poll, past the wait below.
    // Seen once; whether every earlier miss of this test had the same cause
    // is unverified. A typed subscribe does not need the graph.
    const received: RosMessage[] = [];
    client.subscribe('/endpoints/sensor_out', (m) => received.push(m), {
      schemaName: 'std_msgs/msg/Float32',
    });
    await waitFor(() => received.length >= 1, 20_000, 'delivery on /endpoints/sensor_out');

    // rosapi's view of the graph can lag the robot's for a moment after the
    // fixture starts, and not all at once: one of 20 fresh Jazzy fixtures
    // answered every side of the three endpoint topics as empty, and a Kilted
    // run had the sensor topic's publisher while the other two topics still
    // showed nobody. So ask until the whole answer settles, then check it.
    const expected: TopicEndpoints[] = [
      { topic: '/endpoints/sensor_out', publishers: ['/endpoints_sensor'], subscribers: [] },
      { topic: '/endpoints/cmd_in', publishers: [], subscribers: ['/endpoints_listener'] },
      {
        topic: '/endpoints/both',
        publishers: ['/endpoints_relay'],
        subscribers: ['/endpoints_relay'],
      },
      { topic: '/endpoints/nowhere', publishers: [], subscribers: [] },
    ];
    const ask = (): Promise<TopicEndpoints[]> =>
      client.getTopicEndpoints(expected.map((e) => e.topic));
    let answer = await ask();
    await waitFor(
      async () => {
        if (JSON.stringify(answer) === JSON.stringify(expected)) return true;
        answer = await ask();
        return false;
      },
      10_000,
      'the endpoint topics in the rosapi answer',
    ).catch(() => {}); // the assertion below shows the difference

    expect(answer).toEqual(expected);
  });

  it('delivers a topic message the bridge sent as fragments (over max_message_size)', async () => {
    const client = makeClient();
    await client.connect(inject('rosbridgeUrl'));

    // The message goes out through the bridge and comes back on its own
    // subscription, inside the bridge's node. A message from another node
    // would cross DDS to the bridge's best-effort subscription (Humble,
    // Kilted, Rolling, Cyclone DDS), which lost every 2 MB and 10.5 MB sample
    // in the fixture. That loss is before the bridge, not in the client.
    // 10.2 M characters: over the bridge's 10,000,000 fragment size, under
    // the 10 MiB its WebSocket server accepts from a client.
    const topic = '/fragments/echo';
    const received: RosMessage[] = [];
    client.subscribe(topic, (m) => received.push(m), {
      schemaName: 'std_msgs/msg/String',
      maxFrequency: 0,
      disableAdaptive: true,
    });
    const big = { data: 'x'.repeat(10_200_000) };
    let lastSent = 0;
    await waitFor(
      () => {
        if (received.length >= 1) return true;
        // Re-send until the bridge's subscription is up and catches one.
        if (Date.now() - lastSent > 2_000) {
          client.publish(topic, 'std_msgs/msg/String', big);
          lastSent = Date.now();
        }
        return false;
      },
      20_000,
      `a 10.2 MB message on ${topic}`,
    );
    const text = (received[0]?.data as { data: string }).data;
    expect(text.length).toBe(10_200_000);
    expect(/^x+$/.test(text)).toBe(true);
  });

  it('resolves a service call whose response the bridge sent as fragments', async () => {
    const client = makeClient();
    await client.connect(inject('rosbridgeUrl'));

    const result = await client.callService('/fragments_big/get_parameters', { names: ['blob'] });
    const values = (result as { values: Array<{ string_value: string }> }).values;
    expect(values[0]?.string_value.length).toBe(10_500_000);
  });

  it('connects and discovers the live topic through real escaped-slash frames', async () => {
    const client = makeClient();
    await client.connect(inject('rosbridgeUrl'));

    // rosapi's topic list can leave out a live topic for about 2 s, measured
    // in roughly 1 of 10 fresh fixtures on Jazzy and on Kilted, right after
    // the readiness check's connection closes. So ask until it shows up.
    let chatter: TopicInfo | undefined;
    await waitFor(
      async () => {
        chatter = (await client.getAvailableTopics()).find((t) => t.topic === '/chatter');
        return chatter !== undefined;
      },
      10_000,
      '/chatter in the discovered topics',
    );
    expect(chatter?.schemaName).toBe('std_msgs/msg/String');
  });

  it("describes a topic's type from the robot's own message text, and rosapi survives (ADR 0032)", async () => {
    const client = makeClient();
    await client.connect(inject('rosbridgeUrl'));

    // Same discovery lag as above: ask until rosapi lists /rosout.
    let def: Awaited<ReturnType<RosbridgeClient['getSchemaDefinition']>> = null;
    await waitFor(
      async () => {
        def = await client.getSchemaDefinition('rcl_interfaces/msg/Log');
        return def !== null;
      },
      10_000,
      'rcl_interfaces/msg/Log described',
    );
    expect(def!.root).toBe('rcl_interfaces/msg/Log');
    const log = def!.types['rcl_interfaces/msg/Log']!;
    expect(log.fields[0]).toEqual({
      name: 'stamp',
      type: 'builtin_interfaces/msg/Time',
      isComplex: true,
      isArray: false,
    });
    expect(log.fields.map((f) => f.name)).toEqual([
      'stamp',
      'level',
      'name',
      'msg',
      'file',
      'function',
      'line',
    ]);
    expect(log.constants).toContainEqual({ name: 'ERROR', type: 'uint8', value: 40 });
    expect(def!.types['builtin_interfaces/msg/Time']!.fields.map((f) => f.name)).toEqual([
      'sec',
      'nanosec',
    ]);
    // rosapi is still answering after the lookup.
    expect((await client.getAvailableTopics()).length).toBeGreaterThan(0);
  });

  it('delivers a type-less subscribe on a live topic (server resolves the type)', async () => {
    const client = makeClient();
    await client.connect(inject('rosbridgeUrl'));

    const received: RosMessage[] = [];
    client.subscribe('/chatter', (m) => received.push(m));

    await waitFor(() => received.length >= 2, 15_000, 'immediate-mode delivery on /chatter');
    expect(received[0]?.data).toEqual({ data: 'integration' });
  });

  it('delivers to a latest-only subscriber through real escaped-slash frames (RMB-46 fast path)', async () => {
    const client = makeClient();
    await client.connect(inject('rosbridgeUrl'));

    const received: RosMessage[] = [];
    client.subscribe('/chatter', (m) => received.push(m), {
      dispatchMode: 'latest-only',
      disableAdaptive: true,
    });

    // The latest-only path is served exclusively by the pre-parse fast-path
    // drain; the original RMB-46 bug starved it to zero on this exact wire.
    await waitFor(() => received.length >= 2, 15_000, 'latest-only delivery on /chatter');
    expect(received[0]?.data).toEqual({ data: 'integration' });
  });

  it('activates a subscription made before the topic exists once a publisher appears (RMB-49)', async () => {
    const topic = '/integration/late_arrival';
    const client = makeClient();
    await client.connect(inject('rosbridgeUrl'));

    const received: RosMessage[] = [];
    client.subscribe(topic, (m) => received.push(m));
    expect(client.getSubscriptionState(topic)).toBe('pending');

    await startPublisher(topic, 'std_msgs/msg/String', '{data: late}');
    try {
      // The budget must exceed one whole discovery interval, not equal it.
      // rosbridge announces nothing when the graph changes on a live socket,
      // so a pending subscription activates on the next topics poll, which
      // `discoveryRefreshMs` puts 30 s apart by default. This wait was 30_000
      // and measured delivery at 30_152 ms: correct behaviour, losing to its
      // own deadline. It had ~5 s of slack until 0.1.13, when discovery moved
      // off the old 5 s latency probe onto the declared 30 s poll (ADR 0015
      // decision 4). The client keeps the default cadence here deliberately,
      // so this still covers what a consumer who sets no options gets.
      await waitFor(() => received.length >= 1, 45_000, `delivery on ${topic}`);
      expect(client.getSubscriptionState(topic)).toBe('active');
      expect(received[0]?.data).toEqual({ data: 'late' });
    } finally {
      await stopPublisher(topic);
    }
  });

  it('subscribes typed from the start with a correct schemaName hint on a not-yet-published topic', async () => {
    const topic = '/integration/hinted';
    const client = makeClient();
    await client.connect(inject('rosbridgeUrl'));

    const received: RosMessage[] = [];
    client.subscribe(topic, (m) => received.push(m), { schemaName: 'std_msgs/msg/String' });

    await startPublisher(topic, 'std_msgs/msg/String', '{data: hinted}');
    try {
      // The typed subscribe registers server-side, so delivery needs no
      // discovery poll to converge first.
      await waitFor(() => received.length >= 1, 30_000, `delivery on ${topic}`);
      expect(client.getSubscriptionState(topic)).toBe('active');
      expect(received[0]?.data).toEqual({ data: 'hinted' });
    } finally {
      await stopPublisher(topic);
    }
  });

  it('ROBOT_NOW is stamped by the bridge, at the root header and inside an array (ADR 0037)', async () => {
    const client = makeClient();
    await client.connect(inject('rosbridgeUrl'));
    expect(client.getRobotTimeStatus().source).toBe('bridge');

    const twist = '/integration/robot_now/twist';
    const markers = '/integration/robot_now/markers';
    const gotTwist: RosMessage[] = [];
    const gotMarkers: RosMessage[] = [];
    client.subscribe(twist, (m) => gotTwist.push(m), {
      schemaName: 'geometry_msgs/msg/TwistStamped',
    });
    client.subscribe(markers, (m) => gotMarkers.push(m), {
      schemaName: 'visualization_msgs/msg/MarkerArray',
    });

    // The bridge's first publish on a fresh topic can be lost while its
    // publisher comes up, so publish until each arrives.
    const deadline = Date.now() + 30_000;
    while ((gotTwist.length === 0 || gotMarkers.length === 0) && Date.now() < deadline) {
      client.publish(twist, 'geometry_msgs/msg/TwistStamped', {
        header: { stamp: ROBOT_NOW, frame_id: 'base_link' },
        twist: { linear: { x: 0.1, y: 0, z: 0 }, angular: { x: 0, y: 0, z: 0 } },
      });
      client.publish(markers, 'visualization_msgs/msg/MarkerArray', {
        markers: [
          { header: { stamp: { sec: 7, nanosec: 0 }, frame_id: 'map' }, id: 1 },
          { header: { stamp: ROBOT_NOW, frame_id: 'map' }, id: 2 },
        ],
      });
      await new Promise((r) => setTimeout(r, 200));
    }

    type Stamp = { sec: number; nanosec: number };
    const ms = (s: Stamp): number => s.sec * 1000 + s.nanosec / 1e6;
    // The bridge's clock is this machine's (Docker shares the host's kernel
    // clock), so a stamp from it lands near Date.now(), never at zero.
    const near = (s: Stamp): void => expect(Math.abs(ms(s) - Date.now())).toBeLessThan(60_000);

    const t = gotTwist[0]?.data as { header: { stamp: Stamp } } | undefined;
    expect(t, `delivery on ${twist}`).toBeDefined();
    near(t!.header.stamp);

    const m = gotMarkers[0]?.data as { markers: Array<{ header: { stamp: Stamp } }> } | undefined;
    expect(m, `delivery on ${markers}`).toBeDefined();
    expect(m!.markers[0]!.header.stamp).toEqual({ sec: 7, nanosec: 0 });
    near(m!.markers[1]!.header.stamp);
  });

  it('rejects an aborted connection attempt with AbortError and leaves the client reusable', async () => {
    const client = makeClient();
    const controller = new AbortController();

    const attempt = client.connect(inject('rosbridgeUrl'), { signal: controller.signal });
    controller.abort();

    await expect(attempt).rejects.toMatchObject({ name: 'AbortError' });

    // An abort is not an error: the same client connects cleanly afterwards.
    await client.connect(inject('rosbridgeUrl'));
    const topics = await client.getAvailableTopics();
    expect(topics.length).toBeGreaterThan(0);
  });

  it("marks a topic 'app' while this client advertises it, and 'robot' for everyone else (ADR 0029)", async () => {
    const topic = '/integration/source_probe';
    const client = makeClient();
    const other = makeClient();
    await client.connect(inject('rosbridgeUrl'));
    await other.connect(inject('rosbridgeUrl'));

    client.ensureAdvertised(topic, 'std_msgs/msg/String');
    let mine: TopicInfo | undefined;
    await waitFor(
      async () => {
        mine = (await client.getAvailableTopics()).find((t) => t.topic === topic);
        return mine !== undefined;
      },
      10_000,
      `${topic} in the discovered topics`,
    );
    expect(mine?.source).toBe('app');
    const chatter = (await client.getAvailableTopics()).find((t) => t.topic === '/chatter');
    expect(chatter?.source).toBe('robot');

    // The bridge advertised it for this client, not for the other one.
    let seenByOther: TopicInfo | undefined;
    await waitFor(
      async () => {
        seenByOther = (await other.getAvailableTopics()).find((t) => t.topic === topic);
        return seenByOther !== undefined;
      },
      10_000,
      `${topic} in the other client's topics`,
    );
    expect(seenByOther?.source).toBe('robot');

    // rosbridge keeps the topic listed for about 10 s after unadvertise; for
    // that time it is listed, and no longer this client's.
    client.unadvertise(topic);
    const after = (await client.getAvailableTopics()).find((t) => t.topic === topic);
    expect(after?.source).toBe('robot');
  });

  it("resolves connect() when a status handler disconnects on 'connected', and stays closed", async () => {
    const client = makeClient();
    const statuses: string[] = [];
    client.onStatusChange((s) => {
      statuses.push(s);
      if (s === 'connected') void client.disconnect();
    });

    await expect(client.connect(inject('rosbridgeUrl'))).resolves.toBeUndefined();
    const last = () => statuses[statuses.length - 1];
    await waitFor(() => last() === 'disconnected', 5_000, "status 'disconnected'");
    // Long enough for a discovery poll the handshake would have started.
    await new Promise((r) => setTimeout(r, 1_000));
    expect(client.isConnected).toBe(false);
    expect(last()).toBe('disconnected');
    // The same client connects cleanly afterwards.
    await client.connect(inject('rosbridgeUrl'));
    expect(client.isConnected).toBe(true);
  });

  it('a services listener that throws on its registration call does not hear the services rosapi lists', async () => {
    const client = makeClient();
    let thrower = 0;
    expect(() =>
      client.onServicesChange(() => {
        thrower++;
        throw new Error('listener bug');
      }),
    ).toThrow('listener bug');
    let listed = 0;
    client.onServicesChange((s) => {
      listed = s.length;
    });

    await client.connect(inject('rosbridgeUrl'));
    await waitFor(() => listed > 0, 10_000, 'rosapi listing services');
    expect(thrower).toBe(1);
  });

  it('cancels a running goal on an open connection well before the goal would end', async () => {
    // Humble's rosbridge launch defaults run a goal on the connection's own
    // thread, so a cancel waits until the 10 s goal is over. The fixture sets
    // the *_in_new_thread arguments on every distro; this pins that setup.
    const slowLog = (): Promise<string> =>
      execInBridge('cat /tmp/fixture_slow.log 2>/dev/null || true');
    const tag = `open-cancel-${Date.now()}`;
    const client = makeClient();
    await client.connect(inject('rosbridgeUrl'));
    const handle = client.sendActionGoal('/fixture/slow', 'tf2_msgs/action/LookupTransform', {
      target_frame: tag,
      source_frame: 'b',
      source_time: { sec: 0, nanosec: 0 },
      timeout: { sec: 0, nanosec: 0 },
      target_time: { sec: 0, nanosec: 0 },
      fixed_frame: '',
      advanced: false,
    });
    await waitFor(
      async () => (await slowLog()).includes(`EXEC ${tag}`),
      15_000,
      `goal ${tag} executing`,
    );

    const cancelledAt = Date.now();
    handle.cancel();
    const outcome = await handle.outcome;

    expect(outcome.status).toBe(5); // CANCELED
    expect(Date.now() - cancelledAt).toBeLessThan(3_000);
  }, 30_000);

  it('a goal that cannot be encoded throws, and the disconnect after it rejects nothing', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => void unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    onTestFinished(() => void process.off('unhandledRejection', onUnhandled));

    const client = makeClient();
    await client.connect(inject('rosbridgeUrl'));
    expect(() =>
      client.sendActionGoal('/fixture/slow', 'tf2_msgs/action/LookupTransform', {
        target_frame: 1n,
      }),
    ).toThrow(/BigInt/);
    await client.disconnect();
    await new Promise((r) => setTimeout(r, 50));
    expect(unhandled).toEqual([]);
  });

  it('a goal cancel written just before disconnect() reaches the action server (ADR 0023)', async () => {
    // rosbridge drops ops it has not processed when the socket closes. With
    // nothing at control priority, 0.1.16-rc.1 closed in the same tick as the
    // cancels and lost the real one in 13 of 20 and 6 of 20 runs; an E-Stop
    // left the robot driving. Ten runs, because the loss is a rate: on the old
    // code all ten passing is about a 3 % chance at the lower measured rate.
    const slowLog = (): Promise<string> =>
      execInBridge('cat /tmp/fixture_slow.log 2>/dev/null || true');
    const cancelAll = {
      goal_info: { goal_id: { uuid: new Array(16).fill(0) }, stamp: { sec: 0, nanosec: 0 } },
    };

    for (let run = 0; run < 10; run++) {
      const tag = `teardown-${run}-${Date.now()}`;
      const client = new RosbridgeClient();
      await client.connect(inject('rosbridgeUrl'));
      const handle = client.sendActionGoal('/fixture/slow', 'tf2_msgs/action/LookupTransform', {
        target_frame: tag,
        source_frame: 'b',
        source_time: { sec: 0, nanosec: 0 },
        timeout: { sec: 0, nanosec: 0 },
        target_time: { sec: 0, nanosec: 0 },
        fixed_frame: '',
        advanced: false,
      });
      handle.outcome.catch(() => {});
      await waitFor(
        async () => (await slowLog()).includes(`EXEC ${tag}`),
        15_000,
        `goal ${tag} executing`,
      );

      // The E-Stop shape: cancel every configured action, unawaited, then
      // close. The first one names an action the robot does not have, as the
      // app's sweep did in the lab; a slow op in front is what leaves the real
      // cancel unprocessed when the socket closes.
      client
        .callService('/fixture/missing/_action/cancel_goal', cancelAll, { timeoutMs: 2000 })
        .catch(() => {});
      client
        .callService('/fixture/slow/_action/cancel_goal', cancelAll, { timeoutMs: 2000 })
        .catch(() => {});
      await client.disconnect();

      await waitFor(
        async () => (await slowLog()).includes(`CANCELED ${tag}`),
        3_000,
        `cancel of ${tag} reaching the server`,
      );
    }
  }, 180_000);

  it('a goal cancel behind a subscription teardown still reaches the action server (ADR 0026)', async () => {
    // rosbridge works through a connection's ops in order and drops the
    // unworked rest on close, so what sits in front of the cancels decides how
    // long the server needs. Unsubscribes in front of the sweep outran
    // 0.1.16-rc.2's fixed 20 ms in 4 of 15 runs on this fixture, usually with
    // neither cancel handled, the shape of a device failure on 2026-10-12. With
    // the eleven live topics below, rc.2 code failed this in 3 of 3 sessions,
    // each within its first three runs.
    const slowLog = (): Promise<string> =>
      execInBridge('cat /tmp/fixture_slow.log 2>/dev/null || true');
    const cancelAll = {
      goal_info: { goal_id: { uuid: new Array(16).fill(0) }, stamp: { sec: 0, nanosec: 0 } },
    };
    const probe = makeClient();
    await probe.connect(inject('rosbridgeUrl'));
    // A dashboard's worth of live topics: each unsubscribe destroys a ROS
    // subscription, which is the slow work the sweep queues behind.
    const load = Array.from({ length: 6 }, (_, i) => `/fixture/load_${i}`);
    onTestFinished(async () => {
      for (const topic of load) await stopPublisher(topic);
    });
    for (const topic of load) {
      await startPublisher(topic, 'std_msgs/msg/String', '{data: load}', 20);
    }
    const topics = [
      '/chatter',
      '/rosout',
      '/parameter_events',
      '/fixture/slow/_action/status',
      '/fixture/slow/_action/feedback',
      ...load,
    ];
    await waitFor(
      async () => {
        const known = new Set((await probe.getAvailableTopics()).map((t) => t.topic));
        return load.every((t) => known.has(t));
      },
      20_000,
      'load publishers discovered',
    );

    for (let run = 0; run < 10; run++) {
      const tag = `behind-teardown-${run}-${Date.now()}`;
      // makeClient, so a failed wait below cannot leak a live client with its
      // subscriptions into the tests after this one.
      const client = makeClient();
      await client.connect(inject('rosbridgeUrl'));
      const unsubscribes = topics.map((t) => client.subscribe(t, () => {}));
      // Let the server set the subscriptions up, as a screen open for a while
      // has; the hidden action topics never report active, so no state check.
      await new Promise((r) => setTimeout(r, 1500));
      const handle = client.sendActionGoal('/fixture/slow', 'tf2_msgs/action/LookupTransform', {
        target_frame: tag,
        source_frame: 'b',
        source_time: { sec: 0, nanosec: 0 },
        timeout: { sec: 0, nanosec: 0 },
        target_time: { sec: 0, nanosec: 0 },
        fixed_frame: '',
        advanced: false,
      });
      handle.outcome.catch(() => {});
      await waitFor(
        async () => (await slowLog()).includes(`EXEC ${tag}`),
        15_000,
        `goal ${tag} executing`,
      );

      // Screen teardown first, then the E-Stop sweep, then close, all in one
      // synchronous run.
      for (const unsubscribe of unsubscribes) unsubscribe();
      client
        .callService('/fixture/missing/_action/cancel_goal', cancelAll, { timeoutMs: 2000 })
        .catch(() => {});
      client
        .callService('/fixture/slow/_action/cancel_goal', cancelAll, { timeoutMs: 2000 })
        .catch(() => {});
      await client.disconnect();

      await waitFor(
        async () => (await slowLog()).includes(`CANCELED ${tag}`),
        3_000,
        `cancel of ${tag} reaching the server`,
      );
    }
  }, 300_000);

  it('a call rosbridge gives up on ("Timeout exceeded") reports no latency sample', async () => {
    // /fixture/stall answers after 10 s. With timeoutMs 2000 the client asks
    // rosbridge to wait 2 s, so the bridge answers "Timeout exceeded" after
    // 2 s: that times the bridge's wait, not the link, and must not reach
    // onLatency (ADR 0016).
    const samples: number[] = [];
    const client = new RosbridgeClient({
      onLatency: (ms) => samples.push(ms),
      latencyProbeMs: 0,
      discoveryRefreshMs: 0,
    });
    clients.push(client);
    await client.connect(inject('rosbridgeUrl'));
    // connect() resolves before the services and topics reads it starts are
    // answered, and each answer is a sample: counted after `before`, one
    // failed this test on CI. Both lists in means both reads were answered.
    await waitFor(
      () => {
        const s = client.getDiscoveryState();
        return s.topics.state === 'available' && s.services.state === 'available';
      },
      10_000,
      'both discovery reads answered',
    );

    // A prompt answer is a real round trip: the sample count works.
    await client.callService('/fixture/empty', {});
    await waitFor(() => samples.length > 0, 5_000, 'a sample from /fixture/empty');
    const before = samples.length;

    await expect(client.callService('/fixture/stall', {}, { timeoutMs: 2_000 })).rejects.toThrow(
      /Timeout exceeded/,
    );

    expect(samples.length).toBe(before);
  }, 30_000);
});

/**
 * ADR 0034 against a real bridge: rosapi is killed while the client stays
 * connected, then restarted by hand, as `respawn:=true` would. The fixture is
 * shared with every later test, so a rosapi is running again afterwards
 * whatever happened.
 */
describe('RosbridgeClient discovery state with rosapi killed mid-connection (ADR 0034)', () => {
  const ROSAPI = 'lib/rosapi/rosapi_node';
  const clients: RosbridgeClient[] = [];

  const rosapiRunning = async (): Promise<boolean> =>
    (await execInBridge(`pgrep -f "[${ROSAPI[0]}]${ROSAPI.slice(1)}" || true`)).trim() !== '';

  afterAll(async () => {
    for (const client of clients.splice(0)) await client.disconnect();
    if (!(await rosapiRunning())) await startInBridge('exec ros2 run rosapi rosapi_node');
    // Wait until rosbridge reaches rosapi again, so the next file finds it.
    const probe = new RosbridgeClient({ discoveryRefreshMs: 0, latencyProbeMs: 0 });
    await probe.connect(inject('rosbridgeUrl'));
    try {
      await waitFor(
        () =>
          probe.callService('/rosapi/get_time', {}, { timeoutMs: 2000 }).then(
            () => true,
            () => false,
          ),
        30_000,
        'rosapi answering again',
        500,
      );
    } finally {
      await probe.disconnect();
    }
  }, 60_000);

  it('goes helper-missing when rosapi dies, keeps the bridge working, and clears once rosapi is back', async () => {
    const client = new RosbridgeClient({ discoveryRefreshMs: 1000 });
    clients.push(client);
    await client.connect(inject('rosbridgeUrl'));
    const both = (state: string): boolean => {
      const s = client.getDiscoveryState();
      return s.topics.state === state && s.services.state === state;
    };
    await waitFor(() => both('available'), 10_000, 'both lists available');
    const servicesBefore = client.getAvailableServices().length;
    expect(servicesBefore).toBeGreaterThan(0);

    await stopInBridge(ROSAPI);
    await waitFor(() => both('unavailable'), 20_000, 'both lists unavailable');
    expect(client.getDiscoveryState()).toEqual({
      topics: { state: 'unavailable', reason: 'helper-missing' },
      services: { state: 'unavailable', reason: 'helper-missing' },
    });
    // The last good list is kept, and the bridge still delivers topics.
    expect(client.getAvailableServices()).toHaveLength(servicesBefore);
    const delivered: RosMessage[] = [];
    const unsubscribe = client.subscribe('/chatter', (m) => delivered.push(m), {
      schemaName: 'std_msgs/msg/String',
    });
    await waitFor(() => delivered.length > 0, 10_000, '/chatter with rosapi dead');
    unsubscribe();

    await startInBridge('exec ros2 run rosapi rosapi_node');
    await waitFor(() => both('available'), 30_000, 'both lists available again');
  }, 90_000);
});
