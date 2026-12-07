// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * A node's `~/get_type_description` reply read as definitions: the last
 * source in ADR 0030 decision 7's order before undecoded delivery, on
 * Jazzy and later.
 *
 * The reply's `TypeDescription` lists the type and every type it reaches as
 * fields with a type id, capacities and a nested type name. Each type is
 * written back as the text of its `.msg` file, read by the same parser as a
 * supplied schema text, and its REP-2011 hash computed from those texts
 * must be the hash the type was asked by. So a text this module writes
 * wrong is refused, not used: the hash covers every field's name, type id,
 * capacity and nested type. Constants and default values are not in the
 * hash and are left out; decoding needs neither.
 *
 * The texts are written from the fields, not taken from the reply's
 * `type_sources`: a type generated from an `.idl` file has no `.msg` text.
 */

import { actionPartOf } from '../schemaName';
import { SchemaSources } from '../schemaSources';

/** One field's type, as `type_description_interfaces/msg/FieldType` carries it. */
export interface DescribedFieldType {
  type_id: number;
  /** uint64 on the wire: a CDR reader may hand it over as a bigint. */
  capacity: number | bigint;
  string_capacity: number | bigint;
  /** The nested type's 3-part name, `''` for a primitive. */
  nested_type_name: string;
}

/** `type_description_interfaces/msg/IndividualTypeDescription`. */
export interface DescribedType {
  type_name: string;
  fields: { name: string; type: DescribedFieldType }[];
}

/** `type_description_interfaces/msg/TypeDescription`: a type and every type it reaches. */
export interface TypeDescription {
  type_description: DescribedType;
  referenced_type_descriptions: DescribedType[];
}

/** The primitive type ids a `.msg` file can write, by name (rosidl `FieldType`). */
const PRIMITIVE: ReadonlyMap<number, string> = new Map([
  [2, 'int8'],
  [3, 'uint8'],
  [4, 'int16'],
  [5, 'uint16'],
  [6, 'int32'],
  [7, 'uint32'],
  [8, 'int64'],
  [9, 'uint64'],
  [10, 'float32'],
  [11, 'float64'],
  [15, 'bool'],
  [16, 'byte'],
  [17, 'string'],
  [18, 'wstring'],
]);
const NESTED_TYPE = 1;
const BOUNDED_STRING = 21;
const BOUNDED_WSTRING = 22;
const ARRAY = 48;
const BOUNDED_SEQUENCE = 96;
const UNBOUNDED_SEQUENCE = 144;
/** The member rosidl gives a type with no fields; its `.msg` file has none. */
const PLACEHOLDER = 'structure_needs_at_least_one_member';

/**
 * The definitions `description` gives, read as a supplied schema text is,
 * in a `SchemaSources` of their own whose entries say `source: 'robot'`.
 * For a message or an action's `_FeedbackMessage`, `local(<its name>)`; for
 * a service or an action's `_SendGoal` or `_GetResult`,
 * `local(<its name>_Request)` and `_Response`.
 *
 * @param hash the type hash the type was asked by: the texts' own hash must
 * be it.
 * @returns the definitions, or why they cannot be used: a type no topic or
 * service carries (an action as a whole), a field type a `.msg` file cannot
 * write (`long double`, a fixed or wide `char`), or a hash that is not
 * `hash`.
 */
export function describedDefinitions(
  description: TypeDescription,
  hash: string,
): { sources: SchemaSources } | { unreadable: string } {
  const root = description.type_description;
  const read = textsOf(description);
  if (!('texts' in read)) return read;
  let sources: SchemaSources;
  try {
    sources = new SchemaSources(read.texts, () => {}, 'robot');
  } catch (err) {
    return { unreadable: err instanceof Error ? err.message : String(err) };
  }
  const own = read.service
    ? sources.local(`${root.type_name}_Request`)?.serviceTypeHash?.()
    : sources.local(root.type_name)?.typeHash?.();
  if (own !== hash) {
    return {
      unreadable:
        `the description of ${root.type_name} read back has type hash ${own ?? 'none'}, ` +
        `not ${hash}`,
    };
  }
  return { sources };
}

/** What a node said about a type: its definitions, or why there are none. */
export type RobotAnswer = { sources: SchemaSources } | { unreadable: string };

/** A service call on the robot, as the client makes one for the app. */
export type AskRobot = (
  service: string,
  request: Record<string, unknown>,
) => Promise<Record<string, unknown>>;

/** The package of the service this module calls: its types are never asked for. */
const OWN_PACKAGE = 'type_description_interfaces/';

/**
 * An {@link AskRobot} call that ran out of time: the node gave no answer,
 * which {@link RobotDefinitions.forgetTimeouts} lets the client ask again.
 */
export class RobotAskTimeout extends Error {}

/** One node's failure to describe a type. */
interface NodeFailure {
  reason: string;
  timedOut: boolean;
}

/** What is kept for one type and hash: its definitions once found, else each node's failure. */
interface Kept {
  found: { sources: SchemaSources } | null;
  failures: Map<string, NodeFailure>;
}

/**
 * The robot's own descriptions of the types it uses, asked of its nodes'
 * `~/get_type_description` (Jazzy and later; Humble has no such service).
 * Each node is asked once per type and hash, and the answer is kept until
 * {@link clear}: the client clears it when its session ends, since a
 * restarted robot may run other builds of its types. A description found is
 * the type's for the link; a failure covers only the node that gave it, so a
 * node not yet asked is asked by the next lookup that names it, and a node
 * that timed out is asked again after {@link forgetTimeouts}.
 */
export class RobotDefinitions {
  private readonly kept = new Map<string, Kept>();
  private readonly asking = new Map<string, Promise<RobotAnswer>>();

  /**
   * @param ask makes one service call on the robot.
   * @param onSettled runs once per lookup that settles before a
   * {@link clear}, after its answer is kept: what waited on it can look again.
   * @param onSettledError gets what `onSettled` throws: the lookup still
   * answers, so a call waiting on it is not left hanging.
   */
  constructor(
    private readonly ask: AskRobot,
    private readonly onSettled: () => void = () => {},
    private readonly onSettledError: (err: unknown) => void = () => {},
  ) {}

  /**
   * The kept answer for `rosType` under `hash`: a description found, or a
   * failure that covers every one of `nodes`. `undefined` while asked, never
   * asked, or when one of `nodes` was not asked yet.
   */
  settled(rosType: string, hash: string, nodes: readonly string[]): RobotAnswer | undefined {
    if (rosType.startsWith(OWN_PACKAGE)) {
      return { unreadable: `${rosType} is the type of the description service itself` };
    }
    if (nodes.length === 0) return { unreadable: 'no node to ask' };
    const kept = this.kept.get(`${rosType} ${hash}`);
    if (!kept) return undefined;
    if (kept.found) return kept.found;
    const reasons: string[] = [];
    for (const node of nodes) {
      const failure = kept.failures.get(node);
      if (!failure) return undefined;
      reasons.push(`${node}: ${failure.reason}`);
    }
    return { unreadable: reasons.join('; ') };
  }

  /**
   * The answer for `rosType` under `hash`, asking at once each of `nodes`
   * (fully qualified names) not asked before; the first description that
   * hashes to `hash` is the answer. A lookup already under way is joined,
   * and the nodes it did not ask are asked once it is in.
   */
  lookup(rosType: string, hash: string, nodes: readonly string[]): Promise<RobotAnswer> {
    const known = this.settled(rosType, hash, nodes);
    if (known) return Promise.resolve(known);
    const key = `${rosType} ${hash}`;
    const shared = this.asking.get(key);
    // The lookup under way asks its own nodes only: once it is in, ask
    // those of `nodes` it did not. Nothing kept means a clear() came first.
    if (shared) {
      return shared.then((answer) =>
        this.kept.has(key)
          ? (this.settled(rosType, hash, nodes) ?? this.lookup(rosType, hash, nodes))
          : answer,
      );
    }
    const kept = this.kept.get(key) ?? { found: null, failures: new Map<string, NodeFailure>() };
    const fresh = nodes.filter((node) => !kept.failures.has(node));
    const asking = this.askNodes(rosType, hash, fresh).then((result) => {
      // A clear() while asking: the answer belongs to an ended session.
      if (this.asking.get(key) !== asking) return { unreadable: 'the session ended' };
      this.asking.delete(key);
      if ('sources' in result) kept.found = result;
      else for (const [node, failure] of result) kept.failures.set(node, failure);
      this.kept.set(key, kept);
      try {
        this.onSettled();
      } catch (err) {
        this.onSettledError(err);
      }
      // A forgetTimeouts() while asking may have uncovered a node answered
      // before: ask it again rather than answer for it.
      return this.settled(rosType, hash, nodes) ?? this.lookup(rosType, hash, nodes);
    });
    this.asking.set(key, asking);
    return asking;
  }

  /**
   * Forget every node's timeout, so the next lookup that names the node asks
   * it again. The client calls this on the app's own subscribe, advertise and call,
   * never on a timer: a timeout is no answer, but the library does not poll
   * a node that gave none. A refusal or an unusable description stays kept.
   */
  forgetTimeouts(): void {
    for (const kept of this.kept.values()) {
      for (const [node, failure] of kept.failures) {
        if (failure.timedOut) kept.failures.delete(node);
      }
    }
  }

  /** Forget every answer, and any that settles later. */
  clear(): void {
    this.kept.clear();
    this.asking.clear();
  }

  /** Ask every one of `nodes` at once: the first usable description, else each node's failure. */
  private askNodes(
    rosType: string,
    hash: string,
    nodes: readonly string[],
  ): Promise<{ sources: SchemaSources } | Map<string, NodeFailure>> {
    // At once: a node that holds its answer (a busy executor) must not hold
    // up one that would answer now. askNode never rejects.
    return new Promise((resolve) => {
      const failures = new Map<string, NodeFailure>();
      for (const node of nodes) {
        void this.askNode(node, rosType, hash).then((answer) => {
          if ('sources' in answer) {
            resolve(answer);
            return;
          }
          failures.set(node, answer);
          if (failures.size === nodes.length) resolve(failures);
        });
      }
    });
  }

  private async askNode(
    node: string,
    rosType: string,
    hash: string,
  ): Promise<{ sources: SchemaSources } | NodeFailure> {
    try {
      const reply = await this.ask(`${node}/get_type_description`, {
        type_name: rosType,
        type_hash: hash,
        include_type_sources: false,
      });
      if (reply.successful !== true) {
        const reason = reply.failure_reason;
        return {
          reason: typeof reason === 'string' && reason ? reason : 'no description',
          timedOut: false,
        };
      }
      // A reply of another shape than the bundled service's throws here too.
      const answer = describedDefinitions(reply.type_description as TypeDescription, hash);
      return 'sources' in answer ? answer : { reason: answer.unreadable, timedOut: false };
    } catch (err) {
      return {
        reason: err instanceof Error ? err.message : String(err),
        timedOut: err instanceof RobotAskTimeout,
      };
    }
  }
}

/**
 * The texts of `description` as a robot's `SchemaSources` holds them: the
 * type's own text (a service's two sides joined by `---`) and every message
 * it reaches, each under its own name. The type may be a message, a
 * service, or one an action derives that a topic or service carries: its
 * `_SendGoal` and `_GetResult` services and its `_FeedbackMessage`. An
 * action's message parts it reaches (`_Goal`, `_Result`, `_Feedback`) are
 * held as messages are. `service` says which way the root was read.
 */
function textsOf(
  description: TypeDescription,
): { texts: Record<string, string>; service: boolean } | { unreadable: string } {
  const root = description.type_description;
  const shape = shapeOf(root.type_name);
  if (shape === null) {
    return {
      unreadable:
        `${root.type_name} is not a message, a service, or a type of an action ` +
        'that a topic or service carries',
    };
  }
  const service = shape === 'service';
  const texts: Record<string, string> = {};
  for (const type of description.referenced_type_descriptions) {
    // The root service's own request, response and event.
    if (service && type.type_name.startsWith(`${root.type_name}_`)) continue;
    if (!isMessage(type.type_name)) {
      return { unreadable: `${root.type_name} reaches ${type.type_name}, which is not a message` };
    }
    const body = bodyOf(type);
    if (typeof body !== 'string') return body;
    texts[type.type_name] = body;
  }
  const own = service ? serviceText(description) : bodyOf(root);
  if (typeof own !== 'string') return own;
  texts[root.type_name] = own;
  return { texts, service };
}

/**
 * How a described root type is read: one body, two sides, or not at all.
 * Of an action's types, only those a topic or service carries are asked.
 */
function shapeOf(typeName: string): 'message' | 'service' | null {
  const kind = typeName.split('/')[1];
  if (kind === 'msg') return 'message';
  if (kind === 'srv') return 'service';
  const part = actionPartOf(typeName);
  if (part === 'FeedbackMessage') return 'message';
  return part === 'SendGoal' || part === 'GetResult' ? 'service' : null;
}

/** A message, or an action's message part: a type a field may hold. */
function isMessage(typeName: string): boolean {
  const part = actionPartOf(typeName);
  return (
    typeName.split('/')[1] === 'msg' || part === 'Goal' || part === 'Result' || part === 'Feedback'
  );
}

/** A described service's `.srv` text: its request and response sides. */
function serviceText(description: TypeDescription): string | { unreadable: string } {
  const name = description.type_description.type_name;
  const side = (suffix: string) =>
    description.referenced_type_descriptions.find((t) => t.type_name === `${name}_${suffix}`);
  const requestType = side('Request');
  const responseType = side('Response');
  if (!requestType || !responseType) {
    return { unreadable: `the description of ${name} lacks its request or response` };
  }
  const request = bodyOf(requestType);
  if (typeof request !== 'string') return request;
  const response = bodyOf(responseType);
  if (typeof response !== 'string') return response;
  return `${request}\n---\n${response}`;
}

/** The `.msg` text of `type`, or why it has none. */
function bodyOf(type: DescribedType): string | { unreadable: string } {
  const only = type.fields.length === 1 ? type.fields[0]! : null;
  if (only?.name === PLACEHOLDER && only.type.type_id === 3) return '';
  const lines: string[] = [];
  for (const { name, type: t } of type.fields) {
    const written = fieldType(t);
    if (written === null) {
      return {
        unreadable: `${type.type_name} field "${name}" has type id ${t.type_id}, which a .msg file cannot write`,
      };
    }
    lines.push(`${written} ${name}`);
  }
  return lines.join('\n');
}

/** A field's type as a `.msg` file writes it, or `null` when it cannot. */
function fieldType(t: DescribedFieldType): string | null {
  const id = t.type_id;
  const offset =
    id > UNBOUNDED_SEQUENCE
      ? UNBOUNDED_SEQUENCE
      : id > BOUNDED_SEQUENCE
        ? BOUNDED_SEQUENCE
        : id > ARRAY
          ? ARRAY
          : 0;
  const element = elementType(id - offset, t);
  return element === null ? null : `${element}${suffix(offset, String(t.capacity))}`;
}

/** The array or sequence suffix for a type id's `offset`. */
function suffix(offset: number, capacity: string): string {
  if (offset === ARRAY) return `[${capacity}]`;
  if (offset === BOUNDED_SEQUENCE) return `[<=${capacity}]`;
  return offset === UNBOUNDED_SEQUENCE ? '[]' : '';
}

/** The type of one element, from the type id with its array offset taken off. */
function elementType(base: number, t: DescribedFieldType): string | null {
  if (base === NESTED_TYPE) {
    const parts = t.nested_type_name.split('/');
    return parts.length === 3 ? `${parts[0]}/${parts[2]}` : null;
  }
  if (base === BOUNDED_STRING || base === BOUNDED_WSTRING) {
    return `${base === BOUNDED_STRING ? 'string' : 'wstring'}<=${String(t.string_capacity)}`;
  }
  return PRIMITIVE.get(base) ?? null;
}
