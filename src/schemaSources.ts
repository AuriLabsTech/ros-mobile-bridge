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
 * 3. the bundle: the parameter and action service types (`builtinSchemas.ts`)
 *    on every transport, and on Zenoh the 14 standard packages
 *    (`standardDefinitions.ts`);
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
import { type ReachedText, serviceTypeHash, typeHash } from './rmwZenoh/typeHash';
import { actionPartOf, stripInterfaceKind } from './schemaName';
import { HUMBLE_VARIANTS, STANDARD_DEFINITIONS } from './standardDefinitions';

/**
 * Where {@link SchemaSources.local} found a definition: a supplied schema
 * text, the bundle, or (Zenoh) the texts read from a node's
 * `~/get_type_description`, held in a `SchemaSources` of their own.
 */
export type LocalSource = 'supplied' | 'bundled' | 'robot';

/**
 * Which texts of the 14 standard packages a lookup may use: `'humble'` for
 * a type a Humble robot publishes, `'current'` for Jazzy and later. Only the
 * Zenoh client passes one (ADR 0030 amendment 7.1: there the naming form
 * picks the variant, and the type hash in the key checks the text, through
 * `local`'s `accept`).
 */
export type StandardVariant = 'current' | 'humble';

/** The standard texts of one variant, resolved on demand. */
interface StandardSet {
  units: Map<string, Unit>;
  /** The standard blocks with the supplied ones over them. */
  withSupplied: Map<string, Block>;
  parsed: Map<string, LocalDefinitions | null>;
  /** Supplied types read again with this variant's blocks. */
  parsedSupplied: Map<string, LocalDefinitions | Missing>;
}

/** A definition the library holds itself, under its 3-part schema name. */
export interface LocalDefinitions {
  /** The parsed definitions, root first, as `@foxglove/rosmsg` returns them. */
  defs: MessageDefinition[];
  /** `schemaName` in three parts, its kind taken from where it was found. */
  name: string;
  /** The kind of the file the definition came from. */
  kind: 'msg' | 'srv' | 'action';
  source: LocalSource;
  /**
   * For a message or an action's message part: its REP-2011 type hash,
   * computed at the first call from the texts the definition was read from
   * (`rmwZenoh/typeHash.ts`).
   */
  typeHash?: () => string | null;
  /**
   * For a service side read from a text that holds the whole service (a
   * supplied or standard `.srv` or `.action` file): the REP-2011 type hash
   * of the service it belongs to, which its servers' `SS` tokens carry,
   * computed at the first call. Absent on the parameter and action service
   * sides of `builtinSchemas.ts`, whose texts are not the `.srv` files.
   */
  serviceTypeHash?: () => string | null;
}

type Kind = LocalDefinitions['kind'];

/** One type a supplied file defines: its 3-part name, kind and body text. */
interface Unit {
  name: string;
  kind: Kind;
  key: string;
  pkg: string;
  body: string;
  /** For a service side: the service's 3-part name and both its sides. */
  service?: { name: string; request: string; response: string };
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
  /** The type itself, to read again once more types are known. */
  unit: Unit;
}

const SEP = '\n' + '='.repeat(80) + '\n';
const SERVICE_SIDE = /^(.+)_(Request|Response)$/;
const KEY = /^[^/\s]+\/(msg|srv|action)\/[^/\s]+$/;
const DIVIDER = /^\s*---\s*$/;
/**
 * The types a topic can carry, which a type hash names: messages, and an
 * action's message parts. A service side is hashed with its service, not
 * on its own. The client checks an action part's hash like a message's,
 * by the same rules. The hash of `tf2_msgs/action/LookupTransform_FeedbackMessage`
 * read from a Jazzy node's description is the one ROS computed
 * (`typeDescription.test.ts`); its `_SendGoal` and `_GetResult` are checked
 * there through their service hash ({@link serviceHashOnce}).
 */
const HASHED = /^[^/]+\/(msg\/.+|action\/.+_(Goal|Result|Feedback|FeedbackMessage))$/;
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
 * found, per name as asked, so a name parses once. A miss in the service
 * table is not kept, since it costs a pattern test and a table read; the
 * standard texts of a variant are read in whole at their first lookup, and
 * every name asked of them is kept, found or not.
 */
export class SchemaSources {
  private readonly parsed = new Map<string, LocalDefinitions>();
  private readonly supplied = new Map<string, LocalDefinitions | Missing>();
  private readonly suppliedUnits = new Map<string, Unit>();
  private readonly warned = new Set<string>();
  private readonly standard = new Map<StandardVariant, StandardSet>();
  /** The supplied types others may refer to. */
  private suppliedBlocks = new Map<string, Block>();

  /**
   * @param schemaTexts the app's `schemaTexts` option.
   * @param warn where the one warning per type supplied nowhere goes.
   * @param source what the texts are: the app's, or a robot's description.
   * @throws TypeError for a key that is not a 3-part `msg`, `srv` or
   * `action` name, or a text that does not parse.
   */
  constructor(
    schemaTexts?: Readonly<Record<string, string>>,
    private readonly warn: (line: string) => void = () => {},
    source: 'supplied' | 'robot' = 'supplied',
  ) {
    if (!schemaTexts) return;
    const actionParts = source === 'robot';
    const units = Object.entries(schemaTexts).flatMap(([key, text]) =>
      unitsOf(key, text, true, actionParts),
    );
    this.suppliedBlocks = blocksOf(units);
    for (const unit of units) {
      this.supplied.set(unit.name, parseUnit(unit, this.suppliedBlocks, source));
      this.suppliedUnits.set(unit.name, unit);
    }
  }

  /**
   * The definition of `schemaName` from a supplied schema text, then the
   * bundle, or `null`. Takes a 2-part or 3-part name; a 2-part name matches
   * a supplied type of any kind when exactly one has that name. Without
   * `standard`, the bundle holds service sides only (`<Service>_Request`,
   * `<Service>_Response`), so a 3-part name whose kind is not `srv` never
   * matches it.
   *
   * With `standard`, the bundle also holds the 14 standard packages and
   * `type_description_interfaces`, under their 3-part names, in the texts
   * of that variant.
   *
   * `accept` may refuse a definition found; the search then goes on down
   * the order (ADR 0030 decision 7: on Zenoh, a definition whose type hash
   * is not the key's).
   */
  local(
    schemaName: string,
    standard?: StandardVariant,
    accept: (found: LocalDefinitions) => boolean = () => true,
  ): LocalDefinitions | null {
    const fromSupplied = this.fromSupplied(schemaName, standard);
    if (fromSupplied && accept(fromSupplied)) return fromSupplied;
    const serviceSide = this.parsed.get(schemaName) ?? bundledServiceSide(schemaName);
    if (serviceSide) {
      this.parsed.set(schemaName, serviceSide);
      if (accept(serviceSide)) return serviceSide;
    }
    // The standard text of a parameter or action service holds the whole
    // `.srv` file, so it can pass a type hash check the side above fails.
    const fromStandard = standard ? this.fromStandard(schemaName, standard) : null;
    return fromStandard && accept(fromStandard) ? fromStandard : null;
  }

  private standardSet(variant: StandardVariant): StandardSet {
    let set = this.standard.get(variant);
    if (!set) {
      const texts =
        variant === 'humble'
          ? { ...STANDARD_DEFINITIONS, ...HUMBLE_VARIANTS }
          : STANDARD_DEFINITIONS;
      // The texts are the library's own, checked by its tests: no line check.
      const units = Object.entries(texts).flatMap(([key, text]) => unitsOf(key, text, false));
      set = {
        units: new Map(units.map((u) => [u.name, u])),
        // A supplied type names the type it means; the app's own text wins.
        withSupplied: new Map([...blocksOf(units), ...this.suppliedBlocks]),
        parsed: new Map(),
        parsedSupplied: new Map(),
      };
      this.standard.set(variant, set);
    }
    return set;
  }

  private fromStandard(schemaName: string, variant: StandardVariant): LocalDefinitions | null {
    const set = this.standardSet(variant);
    if (set.parsed.has(schemaName)) return set.parsed.get(schemaName)!;
    const unit = set.units.get(schemaName);
    // Nested types follow the same order: a supplied text wins there too.
    const entry = unit ? parseUnit(unit, set.withSupplied, 'bundled') : null;
    const found = entry && 'defs' in entry ? entry : null;
    set.parsed.set(schemaName, found);
    return found;
  }

  /**
   * A supplied type that refers to a type no supplied text defines, read
   * again with the standard texts of `variant` filling the gap (ADR 0030
   * amendment 7.1: the search for a nested type goes on down the order).
   */
  private suppliedWithStandard(
    entry: Missing,
    variant: StandardVariant,
  ): LocalDefinitions | Missing {
    const set = this.standardSet(variant);
    let found = set.parsedSupplied.get(entry.unit.name);
    if (!found) {
      try {
        found = parseUnit(entry.unit, set.withSupplied, 'supplied');
      } catch {
        found = entry;
      }
      set.parsedSupplied.set(entry.unit.name, found);
    }
    return found;
  }

  /**
   * A supplied type as read with the standard texts of `variant` where it
   * needs them: when it refers to a type no supplied text defines, or when
   * it is a service side that reads alone but whose other side needs a
   * standard type for the service to be hashed.
   */
  private withStandardIfNeeded(
    name: string,
    stored: LocalDefinitions | Missing,
    variant: StandardVariant,
  ): LocalDefinitions | Missing {
    if (!('defs' in stored)) return this.suppliedWithStandard(stored, variant);
    if (stored.serviceTypeHash?.() !== null) return stored;
    const unit = this.suppliedUnits.get(name)!;
    const again = this.suppliedWithStandard({ missing: '', kind: unit.kind, unit }, variant);
    return 'defs' in again ? again : stored;
  }

  private fromSupplied(schemaName: string, standard?: StandardVariant): LocalDefinitions | null {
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
    const stored = this.supplied.get(name);
    if (!stored) return null;
    const entry = standard ? this.withStandardIfNeeded(name, stored, standard) : stored;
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
 *
 * With `actionParts`, an `action` key may also name one type an action
 * derives, as a robot describes it apart from its action: a message part
 * (`_Goal`, `_Result`, `_Feedback`, `_FeedbackMessage`) with one body, or a
 * hidden service (`_SendGoal`, `_GetResult`) with two. Only a robot's
 * description is read so: an app supplies the whole `.action` file.
 */
function unitsOf(key: string, raw: string, check = true, actionParts = false): Unit[] {
  const kind = KEY.exec(key)?.[1] as Kind | undefined;
  if (!kind) {
    throw new TypeError(
      `schemaTexts: key "${key}" is not a 3-part msg, srv or action name, ` +
        `such as "my_robot/msg/Dock".`,
    );
  }
  const text = raw.replace(/\r\n/g, '\n');
  if (check) checkLines(key, text);
  const pkg = key.split('/')[0]!;
  const shape = shapeOfKey(key, kind, actionParts);
  if (shape === 'message') {
    const divider = text.split('\n').findIndex((line) => DIVIDER.test(line));
    if (divider >= 0) {
      throw new TypeError(
        `schemaTexts: "${key}", line ${divider + 1}: a message has no "---" line; ` +
          `a service or action text goes under a srv or action key.`,
      );
    }
    return [{ name: key, kind, key, pkg, body: text }];
  }
  const parts = splitOnDividers(text);
  if (shape === 'service') {
    if (parts.length !== 2) {
      throw new TypeError(`schemaTexts: "${key}" is a service; its text needs one "---" line.`);
    }
    const service = { name: key, request: parts[0]!, response: parts[1]! };
    return [
      { name: `${key}_Request`, kind, key, pkg, body: parts[0]!, service },
      { name: `${key}_Response`, kind, key, pkg, body: parts[1]!, service },
    ];
  }
  return actionUnits(key, pkg, parts);
}

/** How the text under `key` is read: one body, two sides, or a whole action's three. */
function shapeOfKey(
  key: string,
  kind: Kind,
  actionParts: boolean,
): 'message' | 'service' | 'action' {
  if (kind !== 'action') return kind === 'msg' ? 'message' : 'service';
  const part = actionParts ? actionPartOf(key) : null;
  if (part === null) return 'action';
  return part === 'SendGoal' || part === 'GetResult' ? 'service' : 'message';
}

/** The eight types a whole `.action` file defines. */
function actionUnits(key: string, pkg: string, parts: readonly string[]): Unit[] {
  const kind = 'action';
  if (parts.length !== 3) {
    throw new TypeError(`schemaTexts: "${key}" is an action; its text needs two "---" lines.`);
  }
  const short = `${pkg}/${key.split('/')[2]!}`;
  const unit = (suffix: string, body: string, service?: Unit['service']): Unit => ({
    name: `${key}${suffix}`,
    kind,
    key,
    pkg,
    body,
    ...(service && { service }),
  });
  const sendGoal = {
    name: `${key}_SendGoal`,
    request: `unique_identifier_msgs/UUID goal_id\n${short}_Goal goal`,
    response: 'bool accepted\nbuiltin_interfaces/Time stamp',
  };
  const getResult = {
    name: `${key}_GetResult`,
    request: 'unique_identifier_msgs/UUID goal_id',
    response: `int8 status\n${short}_Result result`,
  };
  return [
    unit('_Goal', parts[0]!),
    unit('_Result', parts[1]!),
    unit('_Feedback', parts[2]!),
    unit('_SendGoal_Request', sendGoal.request, sendGoal),
    unit('_SendGoal_Response', sendGoal.response, sendGoal),
    unit('_GetResult_Request', getResult.request, getResult),
    unit('_GetResult_Response', getResult.response, getResult),
    unit('_FeedbackMessage', `unique_identifier_msgs/UUID goal_id\n${short}_Feedback feedback`),
  ];
}

/**
 * The types other types may refer to, under the 2-part names `MSG:` blocks
 * use: messages and action parts. Two files defining one such name throw.
 */
function blocksOf(units: readonly Unit[]): Map<string, Block> {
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
  return blocks;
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
function parseUnit(
  unit: Unit,
  blocks: ReadonlyMap<string, Block>,
  source: LocalSource,
): LocalDefinitions | Missing {
  const own = qualify(unit.body, unit.pkg);
  const reached = reach(own.refs, blocks);
  if ('missing' in reached) return { missing: reached.missing, kind: unit.kind, unit };
  const text = [own.body, ...[...reached.values()].map((b) => `MSG: ${b.name}\n${b.body}`)].join(
    SEP,
  );
  try {
    return {
      defs: parseRosMsgDef(text, { ros2: true }),
      name: unit.name,
      kind: unit.kind,
      source,
      ...(HASHED.test(unit.name) && {
        typeHash: once(() => typeHash(unit.name, own.body, reachedTexts(reached))),
      }),
      ...(unit.service && { serviceTypeHash: serviceHashOnce(unit.service, unit.pkg, blocks) }),
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new TypeError(`schemaTexts: "${unit.key}": ${message}`);
  }
}

/** Every block `refs` reach, or the first reference no block defines, as written. */
function reach(
  refs: Qualified['refs'],
  blocks: ReadonlyMap<string, Block>,
): Map<string, Block> | { missing: string } {
  const reached = new Map<string, Block>();
  const queue = [...refs];
  for (let ref = queue.shift(); ref; ref = queue.shift()) {
    if (reached.has(ref.name)) continue;
    const block = blocks.get(ref.name);
    if (!block) return { missing: ref.written };
    reached.set(ref.name, block);
    queue.push(...block.refs);
  }
  return reached;
}

/** The reached blocks as the type hash reads them. */
function reachedTexts(reached: ReadonlyMap<string, Block>): Map<string, ReachedText> {
  return new Map(
    [...reached].map(([name, block]): [string, ReachedText] => [
      name,
      { body: block.body, kind: KEY.exec(block.key)?.[1] === 'action' ? 'action' : 'msg' },
    ]),
  );
}

/** `compute`, run at the first call only. */
function once(compute: () => string | null): () => string | null {
  let value: string | null | undefined;
  return () => (value === undefined ? (value = compute()) : value);
}

/**
 * The type hash of the service a side belongs to, from both its sides,
 * computed at the first call: `null` when either side reaches a type no
 * block defines.
 */
function serviceHashOnce(
  service: NonNullable<Unit['service']>,
  pkg: string,
  blocks: ReadonlyMap<string, Block>,
): () => string | null {
  return once(() => {
    const request = qualify(service.request, pkg);
    const response = qualify(service.response, pkg);
    const reached = reach([...request.refs, ...response.refs], blocks);
    if ('missing' in reached) return null;
    return serviceTypeHash(service.name, request.body, response.body, reachedTexts(reached));
  });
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
