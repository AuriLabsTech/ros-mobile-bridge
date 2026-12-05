// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * The standard definitions ship to every consumer, so their size is capped
 * (ADR 0030 amendment 7.1): at most 10 KB gzipped, minified as the build
 * would. A pin bump or a new package that crosses it fails here.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { transform } from 'esbuild';
import { describe, expect, it } from 'vitest';

const LIMIT = 10 * 1024;

describe('standard definitions size', () => {
  it('stays at or under 10 KB gzipped once minified', async () => {
    const source = readFileSync(join(__dirname, '..', 'src', 'standardDefinitions.ts'), 'utf8');
    const { code } = await transform(source, { loader: 'ts', minify: true, format: 'esm' });
    const gzipped = gzipSync(code, { level: 6 }).byteLength;
    expect(gzipped).toBeGreaterThan(1024);
    expect(gzipped).toBeLessThanOrEqual(LIMIT);
  });
});
