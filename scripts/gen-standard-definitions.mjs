#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * Writes `src/standardDefinitions.ts`: the interface files of the 14
 * standard ROS 2 packages a Zenoh client decodes without a schema text,
 * and of `type_description_interfaces`, whose service the client calls to
 * read any other type from the robot, with comments and blank lines
 * removed.
 *
 * The Jazzy texts are the base. Jazzy, Kilted, Lyrical and Rolling carry the
 * same fields in these packages, except that Lyrical and Rolling no longer
 * have `geometry_msgs/msg/Pose2D` (the Zenoh integration test checks every
 * message type's hash per distro); Humble differs, so every Humble text that differs from
 * Jazzy's after stripping is written as a Humble variant.
 *
 * Usage: node scripts/gen-standard-definitions.mjs
 *
 * The upstream repositories are fetched at the commits below into a
 * gitignored folder. To move a pin, change it here and run the script
 * again; the commits are written into the generated file.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CACHE = join(ROOT, '.cache', 'std-defs');
const OUT = join(ROOT, 'src', 'standardDefinitions.ts');

const REPOS = {
  common_interfaces: {
    jazzy: 'a941f14bb318d8d904505ed935ccbb97f24a70a4',
    humble: '08434490d3e4abd37ccc5462cdde69b88853b5b8',
  },
  rcl_interfaces: {
    jazzy: '7aa3caf43377ea6ad615bc1040832e2c7566bfbe',
    humble: '82776fc9068d1e0cd4af11c2e2700195994b2eb1',
  },
  unique_identifier_msgs: {
    jazzy: '901599ee92c2ee949f42a5c5d821c92b3e515d69',
    humble: '27767cefcf8a80da44641dc208c57722c28aa11c',
  },
  geometry2: {
    jazzy: 'f702874b1c8535d6a038230ab2cda0ba5d521ebd',
    humble: '404b7224d623d614f18fa9738dbf1716403d857e',
  },
};

/** The 14 standard packages and `type_description_interfaces`, each with the repository that holds it. */
const PACKAGES = {
  action_msgs: 'rcl_interfaces',
  builtin_interfaces: 'rcl_interfaces',
  diagnostic_msgs: 'common_interfaces',
  geometry_msgs: 'common_interfaces',
  nav_msgs: 'common_interfaces',
  rcl_interfaces: 'rcl_interfaces',
  sensor_msgs: 'common_interfaces',
  shape_msgs: 'common_interfaces',
  std_msgs: 'common_interfaces',
  stereo_msgs: 'common_interfaces',
  tf2_msgs: 'geometry2',
  trajectory_msgs: 'common_interfaces',
  // Not one of the 14: the types of a node's `~/get_type_description`,
  // which the client calls for a type it holds no text of. Humble has none.
  type_description_interfaces: 'rcl_interfaces',
  unique_identifier_msgs: 'unique_identifier_msgs',
  visualization_msgs: 'common_interfaces',
};

function checkout(repo, distro) {
  const dir = join(CACHE, `${repo}-${distro}`);
  const sha = REPOS[repo][distro];
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe' });
  if (!existsSync(dir)) {
    execFileSync('git', [
      'clone',
      '-q',
      '--filter=blob:none',
      '--no-checkout',
      `https://github.com/ros2/${repo}.git`,
      dir,
    ]);
  }
  if (git('rev-parse', 'HEAD').toString().trim() !== sha) {
    // A pin newer than the cached clone is fetched first.
    try {
      git('cat-file', '-e', `${sha}^{commit}`);
    } catch {
      git('fetch', '-q', 'origin');
    }
    git('checkout', '-q', sha);
  }
  return dir;
}

/**
 * Removes comments and blank lines. A `#` inside a quoted value is part of
 * the value, and the quoted part is kept as written; only the text before
 * the first quote has its runs of spaces made one.
 */
export function strip(text) {
  const out = [];
  for (const raw of text.replace(/\r\n/g, '\n').split('\n')) {
    const line = withoutComment(raw).trim();
    if (line === '') continue;
    const quote = line.search(/["']/);
    const head = quote < 0 ? line : line.slice(0, quote);
    out.push(head.replace(/\s+/g, ' ') + (quote < 0 ? '' : line.slice(quote)));
  }
  return out.join('\n');
}

/** `line` up to its first `#` outside quotes. */
function withoutComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}

function texts(distro) {
  const found = {};
  for (const [pkg, repo] of Object.entries(PACKAGES)) {
    // A repository that holds one package keeps it at the root.
    const root = checkout(repo, distro);
    const dir = existsSync(join(root, pkg)) ? join(root, pkg) : root;
    for (const kind of ['msg', 'srv', 'action']) {
      const kindDir = join(dir, kind);
      if (!existsSync(kindDir)) continue;
      for (const file of readdirSync(kindDir).sort()) {
        if (!file.endsWith(`.${kind}`)) continue;
        const name = `${pkg}/${kind}/${file.slice(0, -kind.length - 1)}`;
        found[name] = strip(readFileSync(join(kindDir, file), 'utf8'));
      }
    }
  }
  return found;
}

function table(name, doc, entries) {
  const lines = Object.keys(entries)
    .sort()
    .map((k) => `  ${JSON.stringify(k)}: ${JSON.stringify(entries[k])},`);
  return `${doc}\nexport const ${name}: Readonly<Record<string, string>> = {\n${lines.join('\n')}\n};\n`;
}

const jazzy = texts('jazzy');
const humble = texts('humble');
const humbleVariants = Object.fromEntries(
  Object.entries(humble).filter(([k, v]) => jazzy[k] !== undefined && jazzy[k] !== v),
);
const pins = Object.entries(REPOS)
  .map(
    ([repo, p]) =>
      ` * - ros2/${repo}: jazzy ${p.jazzy.slice(0, 12)}, humble ${p.humble.slice(0, 12)}`,
  )
  .join('\n');

const source = `// SPDX-License-Identifier: Apache-2.0 AND BSD-3-Clause

// Generated by scripts/gen-standard-definitions.mjs. Do not edit by hand.

/**
 * The interface files of the 14 standard ROS 2 packages, and of
 * \`type_description_interfaces\` (the types of a node's
 * \`~/get_type_description\`, which the client calls), comments and blank
 * lines removed, keyed by their 3-part name (ADR 0030 decision 7). Not
 * exported from \`src/index.ts\`; \`schemaSources.ts\` reads them for a Zenoh
 * client only.
 *
 * The texts are their upstream authors' work: Apache-2.0, except
 * \`tf2_msgs\` and \`unique_identifier_msgs\`, BSD-3-Clause. Their notices
 * are in THIRD_PARTY_NOTICES.md. They come from these commits:
${pins}
 */

${table('STANDARD_DEFINITIONS', '/** The Jazzy texts, the same fields on Jazzy, Kilted, Lyrical and Rolling (Pose2D: not on Lyrical or Rolling). */', jazzy)}
${table('HUMBLE_VARIANTS', '/** The Humble texts that differ from the Jazzy ones. */', humbleVariants)}`;

writeFileSync(OUT, source);
// The repository's format check reads the file as Prettier writes it.
execFileSync(join(ROOT, 'node_modules', '.bin', 'prettier'), ['--write', OUT], { stdio: 'pipe' });
console.log(
  `${OUT}: ${Object.keys(jazzy).length} files, ${Object.keys(humbleVariants).length} Humble variants`,
);
