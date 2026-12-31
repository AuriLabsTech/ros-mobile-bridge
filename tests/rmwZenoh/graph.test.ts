import { describe, expect, it } from 'vitest';
import { RosGraph } from '../../src/rmwZenoh/graph';
import {
  DEFAULT_QOS,
  endpointToken,
  nodeToken,
  type EndpointKind,
  type NodeInfo,
} from '../../src/rmwZenoh/keyExpr';

const STRING_HASH = 'RIHS01_df668c740482bbd48fb39d76a70dfd4bd59db1288021743503259e948f6b1a18';
const OWN_ZID = 'aa00000000000000000000000000000a';

function node(
  domainId: number,
  zid = 'c26adc9d8932fed91e0d0a47365cc5e7',
  name = 'talker',
): NodeInfo {
  return { domainId, zid, nodeId: '0', enclave: '/', namespace: '/', name };
}

function endpoint(
  n: NodeInfo,
  kind: EndpointKind,
  name: string,
  ddsType = 'std_msgs::msg::dds_::String_',
  entityId = '1',
): string {
  return endpointToken({
    node: n,
    entityId,
    kind,
    name,
    ddsType,
    hashSegment: STRING_HASH,
    qos: DEFAULT_QOS,
  });
}

function graph(domainId?: number) {
  const warnings: string[] = [];
  const g = new RosGraph({ domainId, warn: (m) => warnings.push(m) });
  g.ownSession(OWN_ZID);
  return { g, warnings };
}

/** A node on `domain` with one publisher on `topic`, declared as a snapshot. */
function talker(domain: number, topic = '/chatter', zid?: string): string[] {
  const n = node(domain, zid);
  return [nodeToken(n), endpoint(n, 'publisher', topic)];
}

describe('RosGraph: the domain (ADR 0030 decision 13)', () => {
  it('uses a pinned domain and lists only its entities', () => {
    const { g } = graph(17);
    for (const t of [...talker(17, '/a'), ...talker(3, '/b', 'bb')]) g.declare(t);
    g.snapshotDone();
    expect(g.domainId()).toBe(17);
    expect(g.topics().map((t) => t.topic)).toEqual(['/a']);
  });

  it('adopts the one domain the nodes are on once the first view is complete', () => {
    const { g, warnings } = graph();
    for (const t of talker(3)) g.declare(t);
    expect(g.domainId()).toBeUndefined();
    g.snapshotDone();
    expect(g.domainId()).toBe(3);
    expect(g.topics().map((t) => t.topic)).toEqual(['/chatter']);
    expect(warnings).toEqual([]);
  });

  it('picks no domain when nodes are on several, warns once naming them, and lists nothing', () => {
    const { g, warnings } = graph();
    for (const t of [...talker(17), ...talker(3, '/b', 'bb'), ...talker(0, '/c', 'cc')])
      g.declare(t);
    g.snapshotDone();
    expect(g.domainId()).toBeUndefined();
    expect(g.topics()).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/0, 3, 17/);
    g.declare(endpoint(node(3, 'bb'), 'publisher', '/d', undefined, '2'));
    expect(warnings).toHaveLength(1);
  });

  it('adopts the domain when the graph was empty and a node then appears', () => {
    const { g } = graph();
    g.snapshotDone();
    expect(g.domainId()).toBeUndefined();
    for (const t of talker(5)) g.declare(t);
    expect(g.domainId()).toBe(5);
  });

  it('adopts the remaining domain when the nodes of the others leave', () => {
    const { g } = graph();
    const other = talker(4, '/b', 'bb');
    for (const t of [...talker(3), ...other]) g.declare(t);
    g.snapshotDone();
    expect(g.domainId()).toBeUndefined();
    for (const t of other) g.undeclare(t);
    expect(g.domainId()).toBe(3);
  });

  it('never switches once a domain is in use, and names a new domain in one warning', () => {
    const { g, warnings } = graph();
    for (const t of talker(3)) g.declare(t);
    g.snapshotDone();
    for (const t of talker(4, '/b', 'bb')) g.declare(t);
    for (const t of talker(4, '/c', 'cc')) g.declare(t);
    for (const t of talker(3)) g.undeclare(t);
    expect(g.domainId()).toBe(3);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/domain 4/);
  });

  it("does not count this client's own tokens toward detection", () => {
    const { g } = graph();
    for (const t of talker(9, '/own', OWN_ZID)) g.declare(t);
    for (const t of talker(3)) g.declare(t);
    g.snapshotDone();
    expect(g.domainId()).toBe(3);
  });

  describe('another app on this library declares its node behind the same router', () => {
    /** What such a client declares on `domain`: its node and a subscription. */
    const phone = (domain: number): string[] => {
      const n = node(domain, 'ab12cd34ab12cd34', 'ros_mobile_bridge_ab12cd34');
      return [nodeToken(n), endpoint(n, 'subscriber', '/chatter')];
    };

    it('does not make the domain ambiguous', () => {
      const { g, warnings } = graph();
      for (const t of [...talker(3), ...phone(4)]) g.declare(t);
      g.snapshotDone();
      expect(g.domainId()).toBe(3);
      expect(warnings).toEqual([]);
    });

    it('is not adopted while the robot still boots', () => {
      const { g } = graph();
      for (const t of phone(4)) g.declare(t);
      g.snapshotDone();
      expect(g.domainId()).toBeUndefined();
      for (const t of talker(3)) g.declare(t);
      expect(g.domainId()).toBe(3);
    });

    it('still shows among the subscribers of the domain in use', () => {
      const { g } = graph();
      for (const t of [...talker(3), ...phone(3)]) g.declare(t);
      g.snapshotDone();
      expect(g.endpoints(['/chatter'])![0]!.subscribers).toEqual(['/ros_mobile_bridge_ab12cd34']);
    });
  });

  it('a reconnect keeps the domain in use; a new connection detects again', () => {
    const { g } = graph();
    for (const t of talker(3)) g.declare(t);
    g.snapshotDone();
    g.reset({ keepDomain: true });
    expect(g.domainId()).toBe(3);
    for (const t of talker(4, '/b', 'bb')) g.declare(t);
    g.snapshotDone();
    expect(g.domainId()).toBe(3);
    g.reset({ keepDomain: false });
    expect(g.domainId()).toBeUndefined();
    for (const t of talker(4, '/b', 'bb')) g.declare(t);
    g.snapshotDone();
    expect(g.domainId()).toBe(4);
  });

  it('a reset keeps a pinned domain', () => {
    const { g } = graph(17);
    g.reset({ keepDomain: false });
    expect(g.domainId()).toBe(17);
  });

  it('pin() sets the domain for the next connection; pin(undefined) detects again', () => {
    const { g, warnings } = graph();
    g.pin(4);
    expect(g.domainId()).toBe(4);
    for (const t of [...talker(3), ...talker(4, '/b', 'bb')]) g.declare(t);
    g.snapshotDone();
    expect(g.domainId()).toBe(4);
    expect(warnings).toEqual([
      'Nodes on ROS domain 3 are behind this router; this connection stays on domain 4.',
    ]);
    g.reset({ keepDomain: false });
    g.pin(undefined);
    expect(g.domainId()).toBeUndefined();
    for (const t of talker(3)) g.declare(t);
    g.snapshotDone();
    expect(g.domainId()).toBe(3);
  });
});

describe('RosGraph: the lists', () => {
  it('lists publishers and subscribers once per name and type, sorted, as cdr', () => {
    const { g } = graph(3);
    const a = node(3, 'c26adc9d8932fed91e0d0a47365cc5e7', 'a');
    const b = node(3, 'dd', 'b');
    g.declare(endpoint(a, 'publisher', '/z'));
    g.declare(endpoint(b, 'publisher', '/z', undefined, '7'));
    g.declare(endpoint(b, 'subscriber', '/m', 'geometry_msgs::msg::dds_::Twist_', '8'));
    g.declare(endpoint(b, 'publisher', '/z', 'std_msgs::msg::dds_::Int32_', '9'));
    g.snapshotDone();
    expect(g.topics()).toEqual([
      { topic: '/m', schemaName: 'geometry_msgs/msg/Twist', encoding: 'cdr' },
      { topic: '/z', schemaName: 'std_msgs/msg/Int32', encoding: 'cdr' },
      { topic: '/z', schemaName: 'std_msgs/msg/String', encoding: 'cdr' },
    ]);
  });

  it('lists service servers, not clients, once per name and type', () => {
    const { g } = graph(3);
    const a = node(3);
    const srv = 'example_interfaces::srv::dds_::AddTwoInts_';
    g.declare(endpoint(a, 'service-server', '/add', srv, '1'));
    g.declare(endpoint(node(3, 'dd'), 'service-server', '/add', srv, '1'));
    g.declare(endpoint(a, 'service-client', '/other', srv, '2'));
    g.snapshotDone();
    expect(g.services()).toEqual([{ name: '/add', type: 'example_interfaces/srv/AddTwoInts' }]);
  });

  it("leaves this client's own entities out of the robot's lists", () => {
    const { g } = graph(3);
    for (const t of talker(3, '/own', OWN_ZID)) g.declare(t);
    g.snapshotDone();
    expect(g.topics()).toEqual([]);
  });

  it("leaves out an earlier session's tokens, which can outlive a dropped link at the router", () => {
    const { g } = graph(3);
    g.reset({ keepDomain: true });
    g.ownSession('bb00000000000000000000000000000b');
    for (const t of talker(3, '/old', OWN_ZID)) g.declare(t);
    for (const t of talker(3, '/new', 'bb00000000000000000000000000000b')) g.declare(t);
    g.snapshotDone();
    expect(g.topics()).toEqual([]);
  });

  it('removes an undeclared token, and an entry only when its last token goes', () => {
    const { g } = graph(3);
    const first = endpoint(node(3), 'publisher', '/z');
    const second = endpoint(node(3, 'dd'), 'publisher', '/z');
    g.declare(first);
    g.declare(second);
    g.snapshotDone();
    g.undeclare(first);
    expect(g.topics().map((t) => t.topic)).toEqual(['/z']);
    g.undeclare(second);
    expect(g.topics()).toEqual([]);
  });

  it('ignores and counts tokens that do not parse', () => {
    const { g } = graph(3);
    g.declare('@ros2_lv/3/not-a-token');
    g.declare('rmb_test/tok/one');
    g.snapshotDone();
    expect(g.ignoredTokens).toBe(2);
    expect(g.topics()).toEqual([]);
  });

  it('lists nothing after a reset that kept the domain until the new full view is in', () => {
    const { g } = graph();
    for (const t of talker(3)) g.declare(t);
    g.snapshotDone();
    g.reset({ keepDomain: true });
    for (const t of talker(3)) g.declare(t);
    expect(g.topics()).toEqual([]);
    expect(g.services()).toEqual([]);
    g.snapshotDone();
    expect(g.topics().map((t) => t.topic)).toEqual(['/chatter']);
  });

  it('empties the lists on a reset', () => {
    const { g } = graph(3);
    for (const t of talker(3)) g.declare(t);
    g.snapshotDone();
    g.reset({ keepDomain: true });
    expect(g.topics()).toEqual([]);
  });
});

describe('RosGraph: topic endpoints (ADR 0025 decision 8)', () => {
  const sensor = node(3, 'a1', 'sensor');
  const listener = node(3, 'a2', 'listener');
  const relay: NodeInfo = { ...node(3, 'a3', 'relay'), namespace: '/robot1/arm' };

  function robot(): RosGraph {
    const { g } = graph();
    for (const t of [
      nodeToken(sensor),
      endpoint(sensor, 'publisher', '/sensor_out'),
      nodeToken(listener),
      endpoint(listener, 'subscriber', '/cmd_in'),
      nodeToken(relay),
      endpoint(relay, 'publisher', '/both', undefined, '1'),
      endpoint(relay, 'subscriber', '/both', undefined, '2'),
      // A second subscription of the same node on the same topic: one name.
      endpoint(relay, 'subscriber', '/both', undefined, '3'),
      endpoint(listener, 'subscriber', '/both'),
      // Services are not topics.
      endpoint(sensor, 'service-server', '/sensor_out'),
      endpoint(sensor, 'service-client', '/cmd_in'),
    ])
      g.declare(t);
    g.snapshotDone();
    return g;
  }

  it('lists every topic with a publisher or subscriber, sorted, with fully qualified node names', () => {
    expect(robot().endpoints(null)).toEqual([
      {
        topic: '/both',
        publishers: ['/robot1/arm/relay'],
        subscribers: ['/listener', '/robot1/arm/relay'],
      },
      { topic: '/cmd_in', publishers: [], subscribers: ['/listener'] },
      { topic: '/sensor_out', publishers: ['/sensor'], subscribers: [] },
    ]);
  });

  it('answers the named topics in the order given, a topic nobody is on with empty sides', () => {
    expect(robot().endpoints(['/sensor_out', '/nowhere'])).toEqual([
      { topic: '/sensor_out', publishers: ['/sensor'], subscribers: [] },
      { topic: '/nowhere', publishers: [], subscribers: [] },
    ]);
  });

  it('is not known before the first full view, and while no domain is in use', () => {
    const { g } = graph();
    for (const t of talker(3)) g.declare(t);
    expect(g.endpoints(null)).toBeNull();
    for (const t of talker(4, '/other', 'bb')) g.declare(t);
    g.snapshotDone();
    expect(g.domainId()).toBeUndefined();
    expect(g.endpoints(['/chatter'])).toBeNull();
  });

  it('reads only the domain in use, and leaves this client out', () => {
    const { g } = graph(3);
    const own = node(3, OWN_ZID, 'ros_mobile_bridge_aa000000');
    for (const t of [
      ...talker(3),
      ...talker(4, '/chatter', 'bb'),
      endpoint(own, 'subscriber', '/chatter'),
    ])
      g.declare(t);
    g.snapshotDone();
    expect(g.endpoints(null)).toEqual([
      { topic: '/chatter', publishers: ['/talker'], subscribers: [] },
    ]);
  });
});

describe('RosGraph: publishers of one topic (the subscribe path)', () => {
  it("lists the topic's publishers on the domain in use, not its subscribers or another topic's", () => {
    const { g } = graph(3);
    const n = node(3);
    for (const t of [
      ...talker(3),
      endpoint(n, 'publisher', '/chatter', 'std_msgs::msg::dds_::Int32_', '2'),
      endpoint(n, 'subscriber', '/chatter', undefined, '3'),
      endpoint(n, 'publisher', '/chatter2', undefined, '4'),
      ...talker(4, '/chatter', 'bb'),
    ])
      g.declare(t);
    g.snapshotDone();
    expect(
      g
        .publishers('/chatter')
        .map((p) => p.rosType)
        .sort(),
    ).toEqual(['std_msgs/msg/Int32', 'std_msgs/msg/String']);
  });

  it('is empty before the first full view and once the publisher goes', () => {
    const { g } = graph(3);
    const [nodeTok, pub] = talker(3);
    g.declare(nodeTok!);
    g.declare(pub!);
    expect(g.publishers('/chatter')).toEqual([]);
    g.snapshotDone();
    expect(g.publishers('/chatter')).toHaveLength(1);
    g.undeclare(pub!);
    expect(g.publishers('/chatter')).toEqual([]);
  });
});

describe('RosGraph: naming form and type hashes (the publish path)', () => {
  const humble = (n: NodeInfo, topic: string, entityId: string): string =>
    endpointToken({
      node: n,
      entityId,
      kind: 'subscriber',
      name: topic,
      ddsType: 'std_msgs::msg::dds_::String_',
      hashSegment: 'TypeHashNotSupported',
      qos: DEFAULT_QOS,
    });

  it('reads the naming form from the endpoints on the domain in use only', () => {
    const { g } = graph(3);
    expect(g.namingForm()).toBe('unknown');
    for (const t of [...talker(3), humble(node(4, 'bb'), '/old', '2')]) g.declare(t);
    g.snapshotDone();
    expect(g.namingForm()).toBe('rihs01');
    g.declare(humble(node(3), '/old', '3'));
    expect(g.namingForm()).toBe('mixed');
  });

  it("gives the hashes the robot's endpoints carry for a type, on any topic", () => {
    const { g } = graph(3);
    const n = node(3);
    for (const t of [
      nodeToken(n),
      endpoint(n, 'subscriber', '/elsewhere'),
      endpoint(n, 'publisher', '/count', 'std_msgs::msg::dds_::Int32_', '2'),
      humble(n, '/old', '3'),
    ])
      g.declare(t);
    g.snapshotDone();
    expect([...g.typeHashes('std_msgs::msg::dds_::String_')]).toEqual([STRING_HASH]);
    expect([...g.typeHashes('std_msgs::msg::dds_::Float64_')]).toEqual([]);
  });
});

// rclcpp and rclpy subscribe a node to /clock exactly while its use_sim_time
// is true (research 2026-12-06, probed on Jazzy and Humble the same day).
// The rule is robot-wide: any robot node on sim time puts every ROBOT_NOW on
// /clock (Benja, 2026-12-06), so a stray wall-time node cannot flip a topic.
describe('RosGraph: which clock the robot runs on (the ROBOT_NOW path)', () => {
  const CLOCK_DDS = 'rosgraph_msgs::msg::dds_::Clock_';

  /** A node on domain 3 subscribing to `topic`, and to /clock when `sim`. */
  function listener(zid: string, name: string, topic: string, sim: boolean): string[] {
    const n = node(3, zid, name);
    const out = [nodeToken(n), endpoint(n, 'subscriber', topic)];
    if (sim) out.push(endpoint(n, 'subscriber', '/clock', CLOCK_DDS, '2'));
    return out;
  }

  function seen(...tokens: string[][]): RosGraph {
    const { g } = graph();
    for (const t of tokens.flat()) g.declare(t);
    g.snapshotDone();
    return g;
  }

  it("is 'unknown' before the first full view", () => {
    const { g } = graph();
    for (const t of listener('aa', 'servo', '/cmd', true)) g.declare(t);
    expect(g.clockMode()).toBe('unknown');
  });

  it("is 'sim' when any robot node subscribes to /clock, whatever topic it listens on", () => {
    const g = seen(listener('aa', 'servo', '/cmd', false), listener('bb', 'sim', '/other', true));
    expect(g.clockMode()).toBe('sim');
  });

  it("is 'wall' when no robot node subscribes to /clock", () => {
    expect(seen(listener('aa', 'servo', '/cmd', false)).clockMode()).toBe('wall');
  });

  it("is 'wall' again once the last /clock subscriber is gone", () => {
    const g = seen(listener('bb', 'sim', '/other', true));
    g.undeclare(endpoint(node(3, 'bb', 'sim'), 'subscriber', '/clock', CLOCK_DDS, '2'));
    expect(g.clockMode()).toBe('wall');
  });

  it("does not count this client's own /clock subscription", () => {
    const g = seen(listener(OWN_ZID, 'app', '/cmd', true), listener('bb', 'servo', '/cmd', false));
    expect(g.clockMode()).toBe('wall');
  });
});
