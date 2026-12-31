// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * `run-matrix.sh` runs the integration suite once per combination and
 * prints one line per row. These tests put stub `npm` and `docker`
 * commands first on the PATH, so they run without containers: the stub
 * `npm` prints what a real run would and exits with its status.
 */

import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const script = fileURLToPath(new URL('./integration/run-matrix.sh', import.meta.url));

let dir = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'rmb-run-matrix-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/**
 * Runs the script with a stub `npm` whose output for the row named in
 * `buildFails` ("distro rmw") is a failed image build; every other row
 * passes. The failure is the fixture's own error line for a build cut off
 * by its timeout, which carries none of Docker's wording. `calls` holds the
 * arguments each row's `npm` was started with.
 */
function run(buildFails: string, { tmp = join(dir, 'tmp'), args = [] as string[], rmw = '' } = {}) {
  const callsFile = join(dir, 'calls');
  writeFileSync(callsFile, '');
  const bin = join(dir, 'bin');
  spawnSync('mkdir', ['-p', bin, join(dir, 'tmp')]);
  const npm = join(bin, 'npm');
  writeFileSync(
    npm,
    [
      '#!/bin/bash',
      '(IFS="|"; echo "$*") >>"$STUB_CALLS"',
      'if [ "$RMB_ROS_DISTRO $RMB_RMW" = "$STUB_BUILD_FAILS" ]; then',
      '  echo "Error: Building the $RMB_ROS_DISTRO bridge image failed: Command failed: bash build.sh $RMB_ROS_DISTRO"',
      '  exit 1',
      'fi',
      'printf "\\033[2m      Tests \\033[22m 68 passed\\033[90m (68)\\033[39m\\n"',
      '',
    ].join('\n'),
  );
  const docker = join(bin, 'docker');
  writeFileSync(docker, '#!/bin/bash\nexit 0\n');
  chmodSync(npm, 0o755);
  chmodSync(docker, 0o755);
  const result = spawnSync('bash', [script, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      TMPDIR: tmp,
      STUB_BUILD_FAILS: buildFails,
      STUB_CALLS: callsFile,
      RMB_MATRIX_RMW: rmw,
    },
  });
  const lines = result.stdout.trimEnd().split('\n');
  return {
    status: result.status,
    lines,
    rows: lines.filter((l) => /^(ok|FAIL) /.test(l)),
    calls: readFileSync(callsFile, 'utf8').trimEnd().split('\n'),
    stderr: result.stderr,
  };
}

describe('run-matrix.sh', () => {
  it('prints the log folder as its first line', () => {
    const { lines } = run('');
    expect(lines[0]).toMatch(/^logs: \S+rmb-integration-matrix\.\S+$/);
  });

  it('reports a row whose image failed to build as a build failure, naming its log', () => {
    const { status, lines } = run('jazzy rmw_cyclonedds_cpp');
    const folder = lines[0]!.replace(/^logs: /, '');
    const row = lines.find((l) => /jazzy +rmw_cyclonedds_cpp/.test(l));
    expect(row).toMatch(/^FAIL /);
    // The fixture's line also covers a timeout, so the row names no cause.
    expect(row).toContain(`image build failed, see ${folder}/jazzy-rmw_cyclonedds_cpp.log`);
    expect(row).not.toContain('no test summary');
    expect(status).toBe(1);
  });

  it('stops before any row when it cannot create the log folder', () => {
    const { status, lines, stderr } = run('', { tmp: join(dir, 'missing') });
    expect(lines).toEqual(['']);
    expect(stderr).toContain('cannot create a log folder');
    expect(status).toBe(1);
  });

  it('still reports the test summary for rows that ran', () => {
    const { status, lines } = run('');
    const row = lines.find((l) => /jazzy +rmw_fastrtps_cpp/.test(l));
    expect(row).toMatch(/^ok +jazzy +rmw_fastrtps_cpp +Tests +68 passed \(68\)$/);
    expect(status).toBe(0);
  });

  it('runs only the middleware named in RMB_MATRIX_RMW', () => {
    const all = run('').rows;
    const { status, rows } = run('', { rmw: 'rmw_zenoh_cpp' });
    expect(rows).toEqual(all.filter((l) => l.includes(' rmw_zenoh_cpp ')));
    expect(rows.length).toBeGreaterThan(1);
    expect(status).toBe(0);
  });

  it('fails when RMB_MATRIX_RMW matches no combination, instead of passing on nothing', () => {
    const { status, rows, stderr } = run('', { rmw: 'zenoh' });
    expect(rows).toEqual([]);
    expect(stderr).toContain('no combination runs on "zenoh"');
    expect(stderr).toContain('rmw_zenoh_cpp');
    expect(status).toBe(1);
  });

  it('passes its arguments to every row', () => {
    const args = ['tests/integration/parameters.test.ts', '-t', 'right after connect'];
    const { calls, rows } = run('', { args });
    expect(calls).toHaveLength(rows.length);
    expect(new Set(calls)).toEqual(
      new Set([['run', '--silent', 'test:integration', '--', ...args].join('|')]),
    );
  });
});
