// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * The schema texts the library holds itself, and the order a client reads
 * them in (ADR 0030 decision 7, amendment 7.1 and its 2026-12-03 amendment).
 *
 * One order holds on every transport:
 *
 * 1. the schema text the robot sends, which the client reads itself, since
 *    each transport carries it its own way;
 * 2. a supplied schema text (`ProtocolClientOptions.schemaTexts`);
 * 3. the bundle (`builtinSchemas.ts`);
 * 4. on Zenoh only, the publishing node's `~/get_type_description`;
 * 5. otherwise undecoded delivery with one warning.
 *
 * Steps 2 and 3 are this module's {@link SchemaSources.local}. A client
 * reads the robot's text first and calls `local` only when the robot sent
 * none or sent one it could not read.
 */

import type { MessageDefinition } from '@foxglove/message-definition';
import { parse as parseRosMsgDef } from '@foxglove/rosmsg';
import { getBundledServiceSchema } from './builtinSchemas';
import { stripInterfaceKind } from './schemaName';

/** Where {@link SchemaSources.local} found a definition. */
export type LocalSource = 'supplied' | 'bundled';

/** A definition the library holds itself, under its 3-part schema name. */
export interface LocalDefinitions {
  /** The parsed definitions, root first, as `@foxglove/rosmsg` returns them. */
  defs: MessageDefinition[];
  /** `schemaName` in three parts, its kind taken from where it was found. */
  name: string;
  /** The kind of the file the definition came from. */
  kind: 'msg' | 'srv' | 'action';
  source: LocalSource;
}

type Kind = LocalDefinitions['kind'];

/** One type a supplied file defines: its 3-part name, kind and body text. */
interface Unit {
  name: string;
  kind: Kind;
  key: string;
  pkg: string;
  body: string;
}

/** A type another may refer to, under the 2-part name `MSG:` blocks use. */
interface Block extends Qualified {
  key: string;
  name: string;
}

/** A body with every type reference in its 2-part, package-qualified form. */
interface Qualified {
  body: string;
  /** Each type the body refers to: `name` as qualified, `written` for messages. */
  refs: { name: string; written: string }[];
}

/** A supplied type that refers to a type no supplied text defines. */
interface Missing {
  missing: string;
  kind: Kind;
}

const SEP = '\n' + '='.repeat(80) + '\n';
const SERVICE_SIDE = /^(.+)_(Request|Response)$/;
const KEY = /^[^/\s]+\/(msg|srv|action)\/[^/\s]+$/;
const DIVIDER = /^\s*---\s*$/;
const MISSING_TYPE = /^Expected 1 top level type definition for '([^']+)' but found 0$/;
const FIELD = /^(\s*)([^\s#]+)(.*)$/;
const PRIMITIVES = new Set([
  'bool',
  'byte',
  'char',
  'int8',
  'uint8',
  'int16',
  'uint16',
  'int32',
  'uint32',
  'int64',
  'uint64',
  'float32',
  'float64',
  'string',
  'wstring',
  'time',
  'duration',
]);
/** The parser reads these as its `time` and `duration` primitives. */
const PARSER_BUILTINS = new Set(['builtin_interfaces/Time', 'builtin_interfaces/Duration']);
const UUID: Block = {
  key: '(built in)',
  name: 'unique_identifier_msgs/UUID',
  body: 'uint8[16] uuid',
  refs: [],
};

/**
 * The library-held sources for one client: supplied schema texts, parsed
 * and checked when the client is built, then the bundle. Keeps what it
 * found, per name as asked, so a name parses once; a bundle miss is not
 * kept, since a lookup that finds nothing costs a pattern test and a
 * table read.
 */
export class SchemaSources {
  private readonly parsed = new Map<string, LocalDefinitions>();
  private readonly supplied = new Map<string, LocalDefinitions | Missing>();
  private readonly warned = new Set<string>();

  /**
   * @param schemaTexts the app's `schemaTexts` option.
   * @param warn where the one warning per type supplied nowhere goes.
   * @throws TypeError for a key that is not a 3-part `msg`, `srv` or
   * `action` name, or a text that does not parse.
   */
  constructor(
    schemaTexts?: Readonly<Record<string, string>>,
    private readonly warn: (line: string) => void = () => {},
  ) {
    if (!schemaTexts) return;
    const units = Object.entries(schemaTexts).flatMap(([key, text]) => unitsOf(key, text));
    const blocks = new Map<string, Block>([[UUID.name, UUID]]);
    for (const unit of units) {
      if (unit.kind !== 'msg' && !/_(Goal|Result|Feedback)$/.test(unit.name)) continue;
      const name = stripInterfaceKind(unit.name);
      const clash = blocks.get(name);
      if (clash && clash.key !== UUID.key) {
        throw new TypeError(
          `schemaTexts: "${clash.key}" and "${unit.key}" both define "${name}"; ` +
            `ROS names it the same way for both, so supply only one.`,
        );
      }
      blocks.set(name, { key: unit.key, name, ...qualify(unit.body, unit.pkg) });
    }
    for (const unit of units) this.supplied.set(unit.name, parseUnit(unit, blocks));
  }

  /**
   * The definition of `schemaName` from a supplied schema text, then the
   * bundle, or `null`. Takes a 2-part or 3-part name; a 2-part name matches
   * a supplied type of any kind when exactly one has that name. The bundle
   * holds service sides only (`<Service>_Request`, `<Service>_Response`),
   * so a 3-part name whose kind is not `srv` never matches it.
   */
  local(schemaName: string): LocalDefinitions | null {
    const fromSupplied = this.fromSupplied(schemaName);
    if (fromSupplied) return fromSupplied;
    const kept = this.parsed.get(schemaName);
    if (kept) return kept;
    const found = bundledServiceSide(schemaName);
    if (found) this.parsed.set(schemaName, found);
    return found;
  }

  private fromSupplied(schemaName: string): LocalDefinitions | null {
    let name = schemaName;
    if (schemaName.split('/').length === 2) {
      // A service side asked for in two parts is never a message type.
      const side = SERVICE_SIDE.test(schemaName);
      const matches = [...this.supplied.entries()]
        .filter(([k, e]) => stripInterfaceKind(k) === schemaName && !(side && e.kind === 'msg'))
        .map(([k]) => k);
      if (matches.length !== 1) return null;
      name = matches[0]!;
    }
    const entry = this.supplied.get(name);
    if (!entry) return null;
    if ('defs' in entry) return entry;
    if (!this.warned.has(name)) {
      this.warned.add(name);
      this.warn(
        `[schemaTexts] "${name}" refers to "${entry.missing}", which no supplied schema ` +
          `text defines; reading "${name}" as if it were not supplied. Add ` +
          `"${entry.missing}" to schemaTexts.`,
      );
    }
    return null;
  }
}

/**
 * The types one supplied file defines, each with its body text. Line endings
 * are made `\n` first: a file saved on Windows ends its lines with `\r\n`,
 * and every line rule below reads `\n` only.
 */
function unitsOf(key: string, raw: string): Unit[] {
  const kind = KEY.exec(key)?.[1] as Kind | undefined;
  if (!kind) {
    throw new TypeError(
      `schemaTexts: key "${key}" is not a 3-part msg, srv or action name, ` +
        `such as "my_robot/msg/Dock".`,
    );
  }
  const text = raw.replace(/\r\n/g, '\n');
  checkLines(key, text);
  const parts = splitOnDividers(text);
  const pkg = key.split('/')[0]!;
  if (kind === 'msg') {
    const divider = text.split('\n').findIndex((line) => DIVIDER.test(line));
    if (divider >= 0) {
      throw new TypeError(
        `schemaTexts: "${key}", line ${divider + 1}: a message has no "---" line; ` +
          `a service or action text goes under a srv or action key.`,
      );
    }
    return [{ name: key, kind, key, pkg, body: text }];
  }
  if (kind === 'srv') {
    if (parts.length !== 2) {
      throw new TypeError(`schemaTexts: "${key}" is a service; its text needs one "---" line.`);
    }
    return [
      { name: `${key}_Request`, kind, key, pkg, body: parts[0]! },
      { name: `${key}_Response`, kind, key, pkg, body: parts[1]! },
    ];
  }
  if (parts.length !== 3) {
    throw new TypeError(`schemaTexts: "${key}" is an action; its text needs two "---" lines.`);
  }
  const short = `${pkg}/${key.split('/')[2]!}`;
  const unit = (suffix: string, body: string): Unit => ({
    name: `${key}${suffix}`,
    kind,
    key,
    pkg,
    body,
  });
  return [
    unit('_Goal', parts[0]!),
    unit('_Result', parts[1]!),
    unit('_Feedback', parts[2]!),
    unit('_SendGoal_Request', `unique_identifier_msgs/UUID goal_id\n${short}_Goal goal`),
    unit('_SendGoal_Response', 'bool accepted\nbuiltin_interfaces/Time stamp'),
    unit('_GetResult_Request', 'unique_identifier_msgs/UUID goal_id'),
    unit('_GetResult_Response', `int8 status\n${short}_Result result`),
    unit('_FeedbackMessage', `unique_identifier_msgs/UUID goal_id\n${short}_Feedback feedback`),
  ];
}

function splitOnDividers(text: string): string[] {
  const parts: string[][] = [[]];
  for (const line of text.split('\n')) {
    if (DIVIDER.test(line)) parts.push([]);
    else parts[parts.length - 1]!.push(line);
  }
  return parts.map((p) => p.join('\n'));
}

/**
 * Parses each line of a supplied file on its own, so a refusal can name
 * the line. A line that only names a type defined elsewhere passes here;
 * whether that type is supplied is settled when the file is assembled.
 */
function checkLines(key: string, text: string): void {
  for (const [i, line] of text.split('\n').entries()) {
    if (DIVIDER.test(line)) continue;
    try {
      parseRosMsgDef(line, { ros2: true });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const missing = MISSING_TYPE.exec(message)?.[1];
      if (missing && looksLikeTypeName(missing)) continue;
      const hint = missing
        ? `"${missing}" is not a ROS 2 primitive type, and a type name starts ` +
          `with a capital letter or carries its package (pkg/Type).`
        : message;
      throw new TypeError(`schemaTexts: "${key}", line ${i + 1}: ${hint}`);
    }
  }
}

/** `Pose`, `geometry_msgs/Pose` or `geometry_msgs/msg/Pose`, not `float65`. */
function looksLikeTypeName(name: string): boolean {
  return name.includes('/') || /^[A-Z]/.test(name);
}

/**
 * Writes every type reference in `body` the way ROS resolves it: a short
 * name is in the file's own package, `Header` is `std_msgs/Header`, and a
 * 3-part name loses its kind, the form `MSG:` blocks are named in.
 */
function qualify(body: string, pkg: string): Qualified {
  const refs: Qualified['refs'] = [];
  const lines = body.split('\n').map((line) => {
    const m = FIELD.exec(line);
    if (!m) return line;
    const [, indent, token, rest] = m as unknown as [string, string, string, string];
    const base = token.replace(/\[.*$/, '');
    if (PRIMITIVES.has(base.split('<=')[0]!)) return line;
    const parts = base.split('/');
    const name =
      base === 'Header'
        ? 'std_msgs/Header'
        : parts.length === 1
          ? `${pkg}/${base}`
          : parts.length === 3
            ? `${parts[0]}/${parts[2]}`
            : base;
    if (!PARSER_BUILTINS.has(name)) {
      refs.push({ name, written: base === 'Header' || parts.length === 1 ? name : base });
    }
    return `${indent}${name}${token.slice(base.length)}${rest}`;
  });
  return { body: lines.join('\n'), refs };
}

/**
 * Parses one supplied type with the blocks it reaches and no others, so a
 * type it does not need cannot break it.
 */
function parseUnit(unit: Unit, blocks: ReadonlyMap<string, Block>): LocalDefinitions | Missing {
  const own = qualify(unit.body, unit.pkg);
  const reached = new Map<string, Block>();
  const queue = [...own.refs];
  for (let ref = queue.shift(); ref; ref = queue.shift()) {
    if (reached.has(ref.name)) continue;
    const block = blocks.get(ref.name);
    if (!block) return { missing: ref.written, kind: unit.kind };
    reached.set(ref.name, block);
    queue.push(...block.refs);
  }
  const text = [own.body, ...[...reached.values()].map((b) => `MSG: ${b.name}\n${b.body}`)].join(
    SEP,
  );
  try {
    return {
      defs: parseRosMsgDef(text, { ros2: true }),
      name: unit.name,
      kind: unit.kind,
      source: 'supplied',
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new TypeError(`schemaTexts: "${unit.key}": ${message}`);
  }
}

function bundledServiceSide(schemaName: string): LocalDefinitions | null {
  const side = SERVICE_SIDE.exec(schemaName);
  if (!side) return null;
  const parts = schemaName.split('/');
  if (parts.length === 3 && parts[1] !== 'srv') return null;
  if (parts.length !== 2 && parts.length !== 3) return null;
  const bundled = getBundledServiceSchema(side[1]!);
  if (!bundled) return null;
  const text = side[2] === 'Request' ? bundled.request : bundled.response;
  return {
    defs: parseRosMsgDef(text, { ros2: true }),
    name: parts.length === 2 ? `${parts[0]}/srv/${parts[1]}` : schemaName,
    kind: 'srv',
    source: 'bundled',
  };
}
