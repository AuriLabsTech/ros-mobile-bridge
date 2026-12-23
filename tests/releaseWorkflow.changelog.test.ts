// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * The release workflow finds the tag's CHANGELOG section twice: to refuse a tag
 * without one, and to write the GitHub Release notes. Both steps run here as
 * they are written in release.yml, against a small CHANGELOG.
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const NOTES_PATH = '/tmp/changelog-section.md';

const workflow = readFileSync(
  fileURLToPath(new URL('../.github/workflows/release.yml', import.meta.url)),
  'utf8',
);

/** The shell text of a step's `run: |` block. */
function runBlock(stepName: string): string {
  const step = workflow.split(/^ {6}- /m).find((s) => s.startsWith(`name: ${stepName}\n`));
  const block = step?.split(/^ {8}run: \|\n/m)[1];
  if (block === undefined) throw new Error(`no run block in step "${stepName}"`);
  return block.replace(/^ {10}/gm, '');
}

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'rmb-release-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function runStep(stepName: string, tag: string, changelog: string) {
  writeFileSync(join(dir, 'CHANGELOG.md'), changelog);
  const script = runBlock(stepName).split(NOTES_PATH).join(join(dir, 'notes.md'));
  // GitHub runs a `run:` block with `bash -e`.
  return spawnSync('bash', ['-e', '-c', script], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, GITHUB_REF_NAME: tag, GITHUB_OUTPUT: join(dir, 'output') },
  });
}

const verify = (tag: string, changelog: string) =>
  runStep('Verify CHANGELOG has a section for this version', tag, changelog);

function notesFor(tag: string, changelog: string): string {
  const result = runStep('Extract changelog section for this release', tag, changelog);
  expect(result.status, result.stderr).toBe(0);
  return readFileSync(join(dir, 'notes.md'), 'utf8').trim();
}

const both = `# Changelog

## [0.1.22] - 2026-12-22

- Twenty-two.

## [0.1.2] - 2026-06-01

- Two.

## [0.1.1] - 2026-05-27

- One.
`;

describe('release workflow: the section check', () => {
  it('accepts a tag whose section exists', () => {
    expect(verify('v0.1.2', both).status).toBe(0);
  });

  it('refuses v0.1.2 when only 0.1.22 has a section', () => {
    const result = verify('v0.1.2', '## [0.1.22] - 2026-12-22\n\n- Twenty-two.\n');
    expect(result.stdout).toContain('CHANGELOG.md is missing a section for 0.1.2');
    expect(result.status).toBe(1);
  });

  it('refuses a version that only matches with its dots read as wildcards', () => {
    expect(verify('v0.1.2', '## [0x1y2] - 2026-12-22\n').status).toBe(1);
  });
});

describe('release workflow: the release notes', () => {
  it('takes only the 0.1.2 section for v0.1.2', () => {
    expect(notesFor('v0.1.2', both)).toBe('- Two.');
  });

  it('takes only the 0.1.22 section for v0.1.22', () => {
    expect(notesFor('v0.1.22', both)).toBe('- Twenty-two.');
  });
});
