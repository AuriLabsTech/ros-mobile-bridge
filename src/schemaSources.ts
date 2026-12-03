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
 * 2. a supplied schema text (not yet wired: `schemaTexts`);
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

/** Where {@link SchemaSources.local} found a definition. */
export type LocalSource = 'bundled';

/** A definition the library holds itself, under its 3-part schema name. */
export interface LocalDefinitions {
  /** The parsed definitions, root first, as `@foxglove/rosmsg` returns them. */
  defs: MessageDefinition[];
  /** `schemaName` in three parts, its kind taken from where it was found. */
  name: string;
  /** `srv` for a service side; the only kind the bundle holds. */
  kind: 'srv';
  source: LocalSource;
}

const SERVICE_SIDE = /^(.+)_(Request|Response)$/;

/**
 * The library-held sources for one client. Keeps what it found, per name
 * as asked, so a name parses once; a miss is not kept, since a lookup that
 * finds nothing costs a pattern test and a table read.
 */
export class SchemaSources {
  private readonly parsed = new Map<string, LocalDefinitions>();

  /**
   * The definition of `schemaName` from a supplied schema text or the
   * bundle, or `null`. Takes a 2-part or 3-part name. The bundle holds
   * service sides only (`<Service>_Request`, `<Service>_Response`), so a
   * 3-part name whose kind is not `srv` never matches it.
   */
  local(schemaName: string): LocalDefinitions | null {
    const kept = this.parsed.get(schemaName);
    if (kept) return kept;
    const found = bundledServiceSide(schemaName);
    if (found) this.parsed.set(schemaName, found);
    return found;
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
