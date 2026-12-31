// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * The ROS graph as rmw_zenoh's liveliness tokens describe it, and the ROS
 * domain the client uses (ADR 0030 decision 13). Pure: the client feeds it
 * the tokens its liveliness interest reports and reads the lists back.
 *
 * Domain rules. A pinned domain is used and never changes. Without one, the
 * domain is detected, and only where that is unambiguous: once the first full
 * view is in (`snapshotDone`), nodes on exactly one domain make that domain
 * the one in use; nodes on several leave it unknown, with one warning naming
 * them. A graph that is empty or ambiguous adopts a domain later, as soon as
 * the nodes are on exactly one. Once in use, the domain stays until
 * `reset({ keepDomain: false })`; nodes on any other domain are named in one
 * warning. This client's own tokens never count, and neither do the nodes other
 * apps on this library declare: a phone pinned to a domain has its node there
 * whether or not a robot is.
 */

import type { ServiceInfo, TopicEndpoints, TopicInfo } from '../types';
import {
  detectNamingForm,
  parseLivelinessToken,
  type GraphEndpoint,
  type GraphEntity,
  type HashForm,
} from './keyExpr';

/** The name of the node a client on this library declares in session `zid`. */
export function clientNodeName(zid: string): string {
  return `ros_mobile_bridge_${zid.slice(0, 8)}`;
}

/** Whether a node name is one {@link clientNodeName} gives. */
function isClientNodeName(name: string): boolean {
  return /^ros_mobile_bridge_[0-9a-f]{1,8}$/.test(name);
}

export interface RosGraphOptions {
  /** The domain to use; `undefined` detects it. */
  domainId?: number | undefined;
  /** Receives each warning the domain rules give. */
  warn(message: string): void;
}

export class RosGraph {
  private pinned: number | undefined;
  /**
   * Every Zenoh session id this client has used, lowercase hex. A dropped
   * session's tokens can stay at the router until its lease runs out, so the
   * old ids stay here too.
   */
  private readonly ownZids = new Set<string>();
  private readonly warn: (message: string) => void;
  /** The robot's entities by token; this client's own are kept out. */
  private readonly entities = new Map<string, GraphEntity>();
  private adopted: number | undefined;
  private snapshotComplete = false;
  private ambiguityWarned = false;
  /** Domains other than the one in use that a warning already named. */
  private readonly namedOthers = new Set<number>();
  private ignored = 0;

  constructor(options: RosGraphOptions) {
    this.pinned = options.domainId;
    this.warn = options.warn;
  }

  /**
   * Pin the domain (`undefined` detects it), for a new connection: call it
   * after `reset({ keepDomain: false })`, before any token arrives.
   */
  pin(domainId: number | undefined): void {
    this.pinned = domainId;
  }

  /** Mark `zid` (lowercase hex) as one of this client's sessions: its tokens are its own. */
  ownSession(zid: string): void {
    this.ownZids.add(zid);
  }

  /** Tokens that did not parse as rmw_zenoh tokens and were ignored. */
  get ignoredTokens(): number {
    return this.ignored;
  }

  /** The domain in use, or `undefined` while it is not known or ambiguous. */
  domainId(): number | undefined {
    return this.pinned ?? this.adopted;
  }

  declare(token: string): void {
    const entity = parseLivelinessToken(token);
    if (entity === null) {
      this.ignored++;
      return;
    }
    if (this.ownZids.has(entity.node.zid)) return;
    this.entities.set(token, entity);
    this.evaluate();
  }

  undeclare(token: string): void {
    if (this.entities.delete(token)) this.evaluate();
  }

  /** The first full view is in: the domain can be decided from it. */
  snapshotDone(): void {
    this.snapshotComplete = true;
    this.evaluate();
  }

  /**
   * Forget every token, for a new link. An automatic reconnect keeps the
   * domain in use (`keepDomain: true`); a new `connect()` detects again.
   */
  reset(options: { keepDomain: boolean }): void {
    this.entities.clear();
    this.snapshotComplete = false;
    if (!options.keepDomain) {
      this.adopted = undefined;
      this.ambiguityWarned = false;
      this.namedOthers.clear();
    }
  }

  /** The robot's topics on the domain in use: one entry per name and type, sorted. */
  topics(): Omit<TopicInfo, 'source'>[] {
    const out = new Map<string, Omit<TopicInfo, 'source'>>();
    for (const e of this.inDomain()) {
      if (e.kind !== 'publisher' && e.kind !== 'subscriber') continue;
      out.set(`${e.name}\0${e.rosType}`, { topic: e.name, schemaName: e.rosType, encoding: 'cdr' });
    }
    return sorted(out, (t) => `${t.topic}\0${t.schemaName}`);
  }

  /** The robot's services on the domain in use, from their servers: one entry per name and type, sorted. */
  services(): ServiceInfo[] {
    const out = new Map<string, ServiceInfo>();
    for (const e of this.inDomain()) {
      if (e.kind !== 'service-server') continue;
      out.set(`${e.name}\0${e.rosType}`, { name: e.name, type: e.rosType });
    }
    return sorted(out, (s) => `${s.name}\0${s.type}`);
  }

  /**
   * Who publishes and who subscribes to each topic on the domain in use (ADR
   * 0025 decision 8): publishers from `MP` tokens, subscribers from `MS`, each
   * side the fully qualified names of its nodes (`/ns/node`), once each,
   * sorted. With `named`, one entry per name in the order given; without, one
   * per topic in the graph, sorted. `null` (not known) until the first full
   * view is in and while no domain is in use: the client cannot tell which
   * nodes are the robot's.
   */
  endpoints(named: readonly string[] | null): TopicEndpoints[] | null {
    if (this.domainId() === undefined || !this.snapshotComplete) return null;
    const publishers = new Map<string, Set<string>>();
    const subscribers = new Map<string, Set<string>>();
    for (const e of this.inDomain()) {
      if (e.kind !== 'publisher' && e.kind !== 'subscriber') continue;
      const side = e.kind === 'publisher' ? publishers : subscribers;
      let nodes = side.get(e.name);
      if (!nodes) side.set(e.name, (nodes = new Set()));
      nodes.add(qualifiedNodeName(e.node.namespace, e.node.name));
    }
    const order = named ?? [...new Set([...publishers.keys(), ...subscribers.keys()])].sort();
    const names = (nodes: Set<string> | undefined): string[] => [...(nodes ?? [])].sort();
    return order.map((topic) => ({
      topic,
      publishers: names(publishers.get(topic)),
      subscribers: names(subscribers.get(topic)),
    }));
  }

  /** The publishers of `topic` on the domain in use; none until the first full view is in. */
  publishers(topic: string): GraphEndpoint[] {
    const out: GraphEndpoint[] = [];
    for (const e of this.inDomain()) {
      if (e.kind === 'publisher' && e.name === topic) out.push(e);
    }
    return out;
  }

  /** The servers of service `name` on the domain in use, from their `SS` tokens. */
  serviceServers(name: string): GraphEndpoint[] {
    const out: GraphEndpoint[] = [];
    for (const e of this.inDomain()) {
      if (e.kind === 'service-server' && e.name === name) out.push(e);
    }
    return out;
  }

  /**
   * Which naming form the robot's endpoints on the domain in use take (ADR
   * 0030 decision 5): Humble's `'unsupported'`, `'rihs01'` for Jazzy and
   * later, `'mixed'`, or `'unknown'` with no endpoint to read.
   */
  namingForm(): HashForm | 'mixed' | 'unknown' {
    return detectNamingForm(this.inDomain());
  }

  /**
   * The type hashes the robot's endpoints on the domain in use carry for
   * `ddsType`, on any topic: a hash belongs to the type, not to the topic.
   */
  typeHashes(ddsType: string): Set<string> {
    const out = new Set<string>();
    for (const e of this.inDomain()) {
      if (e.kind !== 'node' && e.ddsType === ddsType && e.hashForm === 'rihs01') {
        out.add(e.hashSegment);
      }
    }
    return out;
  }

  /**
   * The type hashes a publisher of `ddsType` on `topic` may publish under:
   * those the topic's own endpoints carry for the type, since a subscriber
   * hears only the key with its exact hash; with none on the topic, every
   * hash the robot carries for the type (`typeHashes`).
   */
  publishHashes(ddsType: string, topic: string): Set<string> {
    const onTopic = new Set<string>();
    for (const e of this.inDomain()) {
      if (
        (e.kind === 'publisher' || e.kind === 'subscriber') &&
        e.name === topic &&
        e.ddsType === ddsType &&
        e.hashForm === 'rihs01'
      ) {
        onTopic.add(e.hashSegment);
      }
    }
    return onTopic.size > 0 ? onTopic : this.typeHashes(ddsType);
  }

  /**
   * The nodes on the domain in use with an endpoint of `ddsType` under
   * `hashSegment`, on any topic or service, as fully qualified names, once
   * each, sorted: the nodes that can describe the type.
   */
  typeUsers(ddsType: string, hashSegment: string): string[] {
    const out = new Set<string>();
    for (const e of this.inDomain()) {
      if (e.kind !== 'node' && e.ddsType === ddsType && e.hashSegment === hashSegment) {
        out.add(qualifiedNodeName(e.node.namespace, e.node.name));
      }
    }
    return [...out].sort();
  }

  /**
   * Which clock the robot runs on. rclcpp and rclpy subscribe a node to
   * `/clock` exactly while its `use_sim_time` is true (research 2026-12-06),
   * so any robot node with a `/clock` subscriber makes the whole robot
   * `'sim'`: a stamp in wall time to a sim-time node is the unsafe mistake
   * (a command that never goes stale), and a stray wall-time node, such as
   * an echo, must not flip that. `'unknown'` until the first full view is in
   * and while no domain is in use.
   */
  clockMode(): 'sim' | 'wall' | 'unknown' {
    if (this.domainId() === undefined || !this.snapshotComplete) return 'unknown';
    for (const e of this.inDomain()) {
      if (e.kind === 'subscriber' && e.name === '/clock') return 'sim';
    }
    return 'wall';
  }

  /** Nothing until the first full view is in: a list from part of one would look complete. */
  private *inDomain(): Iterable<GraphEntity> {
    const domain = this.domainId();
    if (domain === undefined || !this.snapshotComplete) return;
    for (const e of this.entities.values()) if (e.node.domainId === domain) yield e;
  }

  private evaluate(): void {
    if (!this.snapshotComplete) return;
    const domains = new Set<number>();
    for (const e of this.entities.values()) {
      if (!isClientNodeName(e.node.name)) domains.add(e.node.domainId);
    }
    const inUse = this.domainId();
    if (inUse === undefined) {
      if (domains.size === 1) {
        this.adopted = domains.values().next().value;
      } else if (domains.size > 1 && !this.ambiguityWarned) {
        this.ambiguityWarned = true;
        this.warn(
          `Nodes are on several ROS domains (${list(domains)}) behind this router, so none ` +
            'is used. Pass domainId to connect() to choose one.',
        );
      }
      return;
    }
    const fresh = [...domains].filter((d) => d !== inUse && !this.namedOthers.has(d));
    if (fresh.length === 0) return;
    for (const d of fresh) this.namedOthers.add(d);
    this.warn(
      `Nodes on ROS domain ${list(new Set(fresh))} are behind this router; this connection ` +
        `stays on domain ${inUse}.`,
    );
  }
}

/** `/ns/node`, or `/node` in the root namespace. */
export function qualifiedNodeName(namespace: string, name: string): string {
  return namespace === '/' ? `/${name}` : `${namespace}/${name}`;
}

function list(domains: Set<number>): string {
  return [...domains].sort((a, b) => a - b).join(', ');
}

function sorted<T>(entries: Map<string, T>, key: (v: T) => string): T[] {
  return [...entries.values()].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
}
