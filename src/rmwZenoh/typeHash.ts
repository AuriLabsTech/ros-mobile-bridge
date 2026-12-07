// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * The REP-2011 type hash (`RIHS01_<sha256>`) of a message type, from the
 * text of its `.msg` file and of every type it reaches. On Jazzy and later
 * rmw_zenoh writes this hash into every key, so a definition the library
 * holds can be checked before it decodes anything (ADR 0030 decision 7).
 *
 * The rules are `rosidl_generator_type_description`'s (`jazzy`): each type
 * becomes its fields' names, type ids, capacities and nested type names;
 * comments, constants and default values are left out; the referenced
 * types are listed by name; the whole is JSON with `", "` and `": "`
 * separators, and the hash is its SHA-256.
 *
 * It reads the text, not the parsed definition, because the message parser
 * reads `byte` as `uint8` and the hash tells them apart.
 *
 * A service's hash ({@link serviceTypeHash}) is the one in its servers'
 * `SS` tokens, so a call can be checked the same way.
 */

import { sha256 } from './sha256';

const BASE: Readonly<Record<string, number>> = {
  // ROS 2 reads `char` as uint8 and `byte` as an octet.
  int8: 2,
  uint8: 3,
  char: 3,
  int16: 4,
  uint16: 5,
  int32: 6,
  uint32: 7,
  int64: 8,
  uint64: 9,
  float32: 10,
  float64: 11,
  bool: 15,
  byte: 16,
  string: 17,
  wstring: 18,
};
const NESTED_TYPE = 1;
const BOUNDED_STRING = 21;
const BOUNDED_WSTRING = 22;
const ARRAY = 48;
const BOUNDED_SEQUENCE = 96;
const UNBOUNDED_SEQUENCE = 144;

/** The types the message parser reads as primitives, in the form ROS names them. */
const BUILTIN: Readonly<Record<string, string>> = {
  'builtin_interfaces/Time': 'int32 sec\nuint32 nanosec',
  'builtin_interfaces/Duration': 'int32 sec\nuint32 nanosec',
};

const STRING_CONSTANT = /^\s*w?string(<=\d+)?\s+[A-Z0-9_]+\s*=/;
const SUFFIX = /^(.*?)\[(.*)\]$/;
const BOUNDED = /^(w?string)<=(\d+)$/;

interface Field {
  name: string;
  typeId: number;
  capacity: number;
  stringCapacity: number;
  /** The nested type's 2-part name, `''` for a primitive. */
  nested: string;
}

/** The text of a type another reaches, and the kind of file it is in. */
export interface ReachedText {
  body: string;
  /**
   * `action` for an action's parts (`pkg/action/Nav_Goal`), `srv` for a
   * service's, else `msg`.
   */
  kind: 'msg' | 'srv' | 'action';
}

/**
 * `service_msgs/msg/ServiceEventInfo`, which every service's event message
 * holds, as Jazzy defines it (its constants left out, as the hash leaves
 * them out).
 */
const SERVICE_EVENT_INFO =
  'uint8 event_type\nbuiltin_interfaces/Time stamp\nchar[16] client_gid\nint64 sequence_number';

/**
 * The type hash of service `name` (3-part: `pkg/srv/Type`, or
 * `pkg/action/Type_SendGoal` for an action's service) from the texts of
 * its request and response sides. ROS hashes a service as a type of three
 * nested parts: the request, the response, and the event message
 * `rosidl` generates for it (a `ServiceEventInfo` and at most one of each
 * side). `refs` is as for {@link typeHash}, holding what either side
 * reaches.
 *
 * @returns the hash, or `null` when a reached type is in neither `refs`
 * nor the built-in time types.
 */
export function serviceTypeHash(
  name: string,
  request: string,
  response: string,
  refs: ReadonlyMap<string, ReachedText>,
): string | null {
  const [pkg, kind, type] = name.split('/') as [string, 'srv' | 'action', string];
  const part = `${pkg}/${type}`;
  const parts = new Map(refs);
  parts.set(`${part}_Request`, { body: request, kind });
  parts.set(`${part}_Response`, { body: response, kind });
  parts.set(`${part}_Event`, {
    body:
      'service_msgs/ServiceEventInfo info\n' +
      `${part}_Request[<=1] request\n${part}_Response[<=1] response`,
    kind,
  });
  parts.set('service_msgs/ServiceEventInfo', { body: SERVICE_EVENT_INFO, kind: 'msg' });
  return typeHash(
    name,
    `${part}_Request request_message\n${part}_Response response_message\n` +
      `${part}_Event event_message`,
    parts,
  );
}

/**
 * The type hash of type `name` (3-part, such as `pkg/msg/Type` or
 * `pkg/action/Type_FeedbackMessage`) whose text is `body`. `refs` holds
 * every type it reaches, under the 2-part name a reference resolves to
 * (`geometry_msgs/Pose`); the `builtin_interfaces` time types need not be
 * in it. A reference may be written short (`Pose`, in the type's own
 * package), 2-part or 3-part.
 *
 * @returns the hash, or `null` when a reached type is in neither `refs`
 * nor the built-in time types.
 */
export function typeHash(
  name: string,
  body: string,
  refs: ReadonlyMap<string, ReachedText>,
): string | null {
  const root = fieldsOf(body, name.split('/')[0]!);
  const reached = new Map<string, Field[]>();
  const queue = root.map((f) => f.nested).filter(Boolean);
  for (let next = queue.pop(); next !== undefined; next = queue.pop()) {
    if (reached.has(next)) continue;
    const text = refs.get(next)?.body ?? BUILTIN[next];
    if (text === undefined) return null;
    const fields = fieldsOf(text, next.split('/')[0]!);
    reached.set(next, fields);
    queue.push(...fields.map((f) => f.nested).filter(Boolean));
  }
  // ROS names a nested type in 3 parts, its kind taken from its file.
  const full = (short: string): string => {
    const [pkg, type] = short.split('/') as [string, string];
    return `${pkg}/${refs.get(short)?.kind ?? 'msg'}/${type}`;
  };
  const described = [...reached]
    .map(([short, fields]) => [full(short), fields] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([n, fields]) => describe(n, fields, full));
  const json =
    `{"type_description": ${describe(name, root, full)}, ` +
    `"referenced_type_descriptions": [${described.join(', ')}]}`;
  const digest = sha256(new TextEncoder().encode(json));
  return `RIHS01_${Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

function describe(name: string, fields: readonly Field[], full: (short: string) => string): string {
  const listed = fields.map(
    (f) =>
      `{"name": ${JSON.stringify(f.name)}, "type": {"type_id": ${f.typeId}, ` +
      `"capacity": ${f.capacity}, "string_capacity": ${f.stringCapacity}, ` +
      `"nested_type_name": ${JSON.stringify(f.nested && full(f.nested))}}}`,
  );
  return `{"type_name": ${JSON.stringify(name)}, "fields": [${listed.join(', ')}]}`;
}

/** The fields of one `.msg` text; a type with none gets the member ROS adds. */
function fieldsOf(body: string, pkg: string): Field[] {
  const fields: Field[] = [];
  for (const line of body.split('\n')) {
    if (STRING_CONSTANT.test(line)) continue;
    const tokens = line.split('#', 1)[0]!.trim().split(/\s+/);
    if (tokens.length < 2) continue;
    const [type, name, third] = tokens as [string, string, string | undefined];
    // `int8 A=1` and `int8 A = 1` are constants.
    if (name.includes('=') || third?.startsWith('=')) continue;
    fields.push({ name, ...fieldType(type, pkg) });
  }
  if (fields.length === 0) {
    return [{ name: 'structure_needs_at_least_one_member', ...fieldType('uint8', pkg) }];
  }
  return fields;
}

function fieldType(written: string, pkg: string): Omit<Field, 'name'> {
  let type = written;
  let offset = 0;
  let capacity = 0;
  const suffix = SUFFIX.exec(written);
  if (suffix) {
    type = suffix[1]!;
    const inner = suffix[2]!;
    if (inner === '') offset = UNBOUNDED_SEQUENCE;
    else if (inner.startsWith('<='))
      [offset, capacity] = [BOUNDED_SEQUENCE, Number(inner.slice(2))];
    else [offset, capacity] = [ARRAY, Number(inner)];
  }
  const bounded = BOUNDED.exec(type);
  if (bounded) {
    const id = bounded[1] === 'string' ? BOUNDED_STRING : BOUNDED_WSTRING;
    return { typeId: id + offset, capacity, stringCapacity: Number(bounded[2]), nested: '' };
  }
  const base = BASE[type];
  if (base !== undefined) {
    return { typeId: base + offset, capacity, stringCapacity: 0, nested: '' };
  }
  return { typeId: NESTED_TYPE + offset, capacity, stringCapacity: 0, nested: resolve(type, pkg) };
}

/** A type reference as ROS resolves it, in 2 parts. */
function resolve(type: string, pkg: string): string {
  if (type === 'time') return 'builtin_interfaces/Time';
  if (type === 'duration') return 'builtin_interfaces/Duration';
  if (type === 'Header') return 'std_msgs/Header';
  const parts = type.split('/');
  if (parts.length === 1) return `${pkg}/${type}`;
  if (parts.length === 3) return `${parts[0]}/${parts[2]}`;
  return type;
}
