import { describe, expect, it } from 'vitest';
import { RosGraph } from '../../src/rmwZenoh/graph';
import {
  DEFAULT_QOS,
  endpointToken,
  nodeToken,
  type EndpointKind,
  type NodeInfo,
} from '../../src/rmwZenoh/keyexpr';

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
