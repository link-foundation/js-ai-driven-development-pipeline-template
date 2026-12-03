#!/usr/bin/env node

/**
 * Syntax-check every tracked JavaScript file (.js, .mjs, .cjs) recursively.
 *
 * Git discovery covers nested sources, tests, shipped examples and local
 * action adapters while skipping dependencies and ignored build output.
 * Historical investigation data is explicitly excluded: it mirrors external
 * sources verbatim and is not executed by this repository.
 *
 * An empty inventory is an error, so a broken discovery cannot pass as green.
 *
 * Usage: node scripts/check-javascript-syntax.mjs
 * Exit code 0 = every discovered file passed; 1 = a failure or no evidence.
 */

import { execFileSync, spawnSync } from 'node:child_process';

import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const packageTypes = new Map();

function packageType(directory) {
  if (packageTypes.has(directory)) {
    return packageTypes.get(directory);
  }
  let type;
  try {
    type = JSON.parse(
      readFileSync(join(directory, 'package.json'), 'utf8')
    )?.type;
  } catch (error) {
    if (error.code !== 'ENOENT') {
      throw error;
    }
    const parent = dirname(directory);
    if (parent !== directory) {
      type = packageType(parent);
    }
  }
  packageTypes.set(directory, type);
  return type;
}

function checkSyntax(file) {
  if (
    file.endsWith('.js') &&
    !['module', 'commonjs'].includes(packageType(dirname(resolve(file))))
  ) {
    // Older supported Node releases can return 0 after detecting invalid
    // untyped ESM. Force both parse modes and require one to succeed.
    const options = {
      input: readFileSync(file),
      encoding: 'utf8',
      timeout: 10000,
    };
    const commonjs = spawnSync(
      process.execPath,
      ['--input-type=commonjs', '--check'],
      options
    );
    if (commonjs.error || commonjs.status === 0) {
      return commonjs;
    }
    const module = spawnSync(
      process.execPath,
      ['--input-type=module', '--check'],
      options
    );
    if (module.stderr && module.status !== 0) {
      console.error(module.stderr);
    }
    return module;
  }
  return spawnSync(process.execPath, ['--check', file], {
    stdio: 'inherit',
    timeout: 10000,
  });
}

const EXCLUDED = /^(?:docs\/case-studies|dev\/log)\//;

let tracked;
try {
  tracked = execFileSync(
    'git',
    ['ls-files', '-z', '--', '*.js', '*.mjs', '*.cjs'],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }
  );
} catch (error) {
  console.error(`::error::Syntax gate could not list files: ${error.message}`);
  process.exit(1);
}

const files = tracked
  .split('\0')
  .filter((file) => file && !EXCLUDED.test(file));

if (!files.length) {
  console.error('::error::Syntax gate found no tracked JavaScript files');
  process.exit(1);
}

let failures = 0;
for (const file of files) {
  console.log(`Checking ${file}...`);
  try {
    const result = checkSyntax(file);
    if (!result.error && result.status === 0) {
      continue;
    }
    throw result.error ?? new Error('Node rejected the file');
  } catch (error) {
    const reason = `: ${error.message}`;
    console.error(
      `::error file=${file}::JavaScript syntax check failed${reason}`
    );
    failures++;
  }
}
console.log(`Syntax check: ${files.length} file(s), ${failures} failure(s)`);
process.exitCode = failures ? 1 : 0;
