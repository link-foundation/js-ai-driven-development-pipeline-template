#!/usr/bin/env node

// Detect code changes for CI/CD pipeline
//
// Detects what types of files changed and outputs results for use in
// GitHub Actions workflow conditions.
//
// PRs compare the synthetic merge to its first parent, preserving cumulative
// changes without relying on workflow history. Pushes use the full event
// range and fall back to the tracked tree when the range is unavailable.
//
// The detector never skips incrementally from a previous run. A run's PR head
// SHA does not name the synthetic merge it tested, and a base update can change
// the integrated tree while a push only touches a placeholder, so every PR run
// classifies the whole merge tree against its first parent, and a missing
// range widens to the complete tracked tree.
//
// Git output is read as NUL-delimited raw records (mode, blob, status, path),
// so unusual path names cannot be misparsed and a `.gitkeep` only counts as a
// placeholder when every side of its change is a regular, non-executable file
// that is empty or holds exactly the known PR-generator marker line.
//
// Paths are compared package-relative: in a multi-language repository
// (package.json in js/) the js/ prefix is stripped first and files belonging
// to other languages are ignored, so the lists below match in both layouts.
//
// Ignored for code/changeset gating (syntax still checks examples/experiments):
// - .changeset/ folder (changeset metadata)
// - docs/case-studies/ folder (research documents)
// - dev/log/ folder (development logs)
// - experiments/ folder (experimental scripts)
// - examples/ folder (example scripts)
//
// Additionally excluded from code changes (don't require changesets):
// - Markdown files in any folder
// - docs/ folder (documentation)
//
// Outputs (written to GITHUB_OUTPUT):
//   js-changed, docs-changed, any-code-changed

import { greenBase } from './green-base.mjs';
import { execFileSync } from 'child_process';
import { appendFileSync } from 'fs';
import { resolve } from 'path';
import { pathToFileURL } from 'url';

import { getJsRoot, parseJsRootConfig } from './js-paths.mjs';

const ignoredPathPrefixes = [
  '.changeset/',
  'dev/log/',
  'docs/case-studies/',
  'examples/',
  'experiments/',
];

const workflowPathPrefix = '.github/workflows/';

/**
 * Path prefix of the JavaScript package relative to the repository root:
 * `js/` in a multi-language repository, `''` in a single-package one.
 *
 * `git diff --name-only` prints repository-root-relative paths, while the
 * ignore list is package-relative, so this prefix has to be stripped before
 * the two are compared.
 *
 * @returns {string} Prefix ending with `/`, or an empty string.
 */
function getPackagePathPrefix() {
  let jsRoot;
  try {
    jsRoot = getJsRoot({ jsRoot: parseJsRootConfig() });
  } catch {
    // No package.json anywhere: treat the repository root as the package root.
    return '';
  }
  return !jsRoot || jsRoot === '.' ? '' : `${jsRoot.replace(/\/+$/, '')}/`;
}

/**
 * Re-express repository-root-relative paths as package-relative ones.
 *
 * Files belonging to another language's package (`rust/Cargo.toml`) are
 * dropped, since they are not JavaScript code changes. Workflow files are
 * genuinely repository-root-relative and are kept as they are.
 *
 * @param {string[]} changedFiles Repository-root-relative paths.
 * @param {string} prefix Package prefix from {@link getPackagePathPrefix}.
 * @returns {string[]} Package-relative paths plus root-level workflow files.
 */
function toPackagePaths(changedFiles, prefix) {
  if (!prefix) {
    return changedFiles;
  }

  return changedFiles
    .filter(
      (file) => file.startsWith(prefix) || file.startsWith(workflowPathPrefix)
    )
    .map((file) =>
      file.startsWith(prefix) ? file.slice(prefix.length) : file
    );
}

function execGit(args) {
  try {
    return execFileSync('git', args, { encoding: 'utf-8' }).trim();
  } catch (error) {
    console.error(`Error executing command: git ${args.join(' ')}`);
    console.error(error.message);
    throw error;
  }
}

const ZERO_MODE = '000000';
const REGULAR_FILE_MODE = '100644';
const PLACEHOLDER_NAME = '.gitkeep';
const MAX_PLACEHOLDER_BYTES = 1024;

// The one line the PR generator writes into the placeholder it commits
// (`# .gitkeep file auto-generated at <ISO time> for PR creation at branch
// <branch> for issue <issue URL>`), with or without one trailing newline.
const GENERATOR_MARKER =
  /^# \.gitkeep file auto-generated at \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z for PR creation at branch [A-Za-z0-9._/-]+ for issue https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/issues\/\d+\n?$/;

function execGitRaw(args) {
  try {
    return execFileSync('git', args, {
      encoding: 'utf-8',
      maxBuffer: 256 * 1024 * 1024,
    });
  } catch (error) {
    console.error(`Error executing command: git ${args.join(' ')}`);
    console.error(error.message);
    throw error;
  }
}

/**
 * Parse `git diff --raw -z --no-renames --no-abbrev` output.
 *
 * Each record is `:<old mode> <new mode> <old blob> <new blob> <status>`,
 * NUL, path, NUL. Rename and copy detection is disabled, so every record
 * carries exactly one path.
 *
 * @param {string} output
 * @returns {{path: string, status: string, sides: {mode: string, blob: string}[]}[]}
 */
export function parseRawDiff(output) {
  const fields = output.split('\0');
  const records = [];
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const header = fields[index];
    const filePath = fields[index + 1];
    const match = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) ([A-Z])\d*$/.exec(
      header
    );
    if (!match || !filePath) {
      throw new Error(`Unexpected raw diff record: ${JSON.stringify(header)}`);
    }
    const [, oldMode, newMode, oldBlob, newBlob, status] = match;
    records.push({
      path: filePath,
      status,
      sides: [
        { mode: oldMode, blob: oldBlob },
        { mode: newMode, blob: newBlob },
      ].filter((side) => side.mode !== ZERO_MODE),
    });
  }
  return records;
}

/**
 * Parse `git ls-tree -r -z --full-tree` output into records whose single
 * side is the tracked entry, so the fallback classifies exactly like a diff
 * that adds every file.
 *
 * @param {string} output
 */
export function parseLsTree(output) {
  return output
    .split('\0')
    .filter(Boolean)
    .map((entry) => {
      const match = /^(\d{6}) \w+ ([0-9a-f]+)\t(.+)$/s.exec(entry);
      if (!match) {
        throw new Error(`Unexpected ls-tree record: ${JSON.stringify(entry)}`);
      }
      const [, mode, blob, filePath] = match;
      return { path: filePath, status: 'A', sides: [{ mode, blob }] };
    });
}

/**
 * Whether one side of a change is a placeholder: a regular non-executable
 * file that is empty or holds exactly the generator marker.
 *
 * @param {{mode: string, blob: string}} side
 * @param {(blob: string) => string} readBlob
 */
export function isPlaceholderSide(side, readBlob) {
  if (side.mode !== REGULAR_FILE_MODE) {
    return false;
  }
  const content = readBlob(side.blob);
  return content !== null && (content === '' || GENERATOR_MARKER.test(content));
}

/**
 * A `.gitkeep` change is a placeholder change only when every existing side
 * (old and new) qualifies; anything else is classified as code.
 */
export function isPlaceholderRecord(record, readBlob) {
  const base = record.path.split('/').at(-1);
  return (
    base === PLACEHOLDER_NAME &&
    record.sides.length > 0 &&
    record.sides.every((side) => isPlaceholderSide(side, readBlob))
  );
}

function readBlobFromGit(blob) {
  const size = Number(execGit(['cat-file', '-s', blob]));
  if (!Number.isInteger(size) || size > MAX_PLACEHOLDER_BYTES) {
    return null;
  }
  return size === 0 ? '' : execGitRaw(['cat-file', 'blob', blob]);
}

function setOutput(name, value) {
  const outputFile = process.env.GITHUB_OUTPUT;
  if (outputFile) {
    appendFileSync(outputFile, `${name}=${value}\n`);
  }
  console.log(`${name}=${value}`);
}

function getChangedRecords() {
  const event = process.env.GITHUB_EVENT_NAME;
  const before = process.env.GITHUB_BEFORE_SHA;
  const after = process.env.GITHUB_AFTER_SHA;
  const isSha = (ref) => /^(?!0+$)[a-f0-9]{40}$/i.test(ref ?? '');
  let range;
  if (event === 'pull_request') {
    // The second parent identifies the synthetic merge. With incomplete
    // history, a single commit cannot establish the complete PR diff.
    if (
      execGit(['rev-list', '--parents', '-n', '1', 'HEAD']).split(' ').length >
      2
    ) {
      range = ['HEAD^1', 'HEAD'];
    }
  } else if (event === 'push') {
    if (isSha(before) && isSha(after)) {
      const green = greenBase(
        'release',
        before,
        after,
        process.env.GITHUB_REPOSITORY
      );
      range = [green ?? before, after];
    }
  } else {
    range = ['HEAD^1', 'HEAD'];
  }

  if (range) {
    try {
      console.log(`Comparing ${range[0]} to ${range[1]}`);
      return parseRawDiff(
        execGitRaw([
          'diff',
          '--raw',
          '-z',
          '--no-renames',
          '--no-abbrev',
          '--no-ext-diff',
          '--no-textconv',
          ...range,
          '--',
        ])
      );
    } catch {
      console.log('The comparison range is unavailable.');
    }
  }
  console.log('Checking all tracked files in HEAD.');
  return parseLsTree(
    execGitRaw(['ls-tree', '-r', '-z', '--full-tree', 'HEAD'])
  );
}

/**
 * Everything else counts as code, so a file type nobody listed (a shell
 * script, a type declaration, the Dockerfile) still runs the checks.
 *
 * @param {string} filePath package-relative path
 * @returns {boolean}
 */
function isExcludedFromCodeChanges(filePath) {
  return filePath.endsWith('.md') || filePath.startsWith('docs/');
}

function detectChanges() {
  console.log('Detecting file changes for CI/CD...\n');

  const records = getChangedRecords();
  const placeholderPaths = new Set(
    records
      .filter((record) => isPlaceholderRecord(record, readBlobFromGit))
      .map((record) => record.path)
  );
  const changedFiles = [...new Set(records.map((record) => record.path))];

  console.log('Changed files:');
  if (changedFiles.length === 0) {
    console.log('  (none)');
  } else {
    changedFiles.forEach((file) =>
      console.log(
        `  ${JSON.stringify(file).slice(1, -1)}${
          placeholderPaths.has(file) ? ' (placeholder)' : ''
        }`
      )
    );
  }
  console.log('');

  const packageChangedFiles = toPackagePaths(
    changedFiles.filter((file) => !placeholderPaths.has(file)),
    getPackagePathPrefix()
  );

  const testInputs = new Set([
    'examples/universal-app/compat/temp-rimraf/index.cjs',
    'docs/case-studies/issue-3/original-format-release-notes.mjs',
  ]);
  setOutput(
    'test-input-changed',
    String(packageChangedFiles.some((path) => testInputs.has(path)))
  );
  setOutput(
    'release-metadata-changed',
    String(packageChangedFiles.some((path) => path.startsWith('.changeset/')))
  );
  const relevantChangedFiles = packageChangedFiles.filter(
    (file) => !ignoredPathPrefixes.some((prefix) => file.startsWith(prefix))
  );

  const jsChanged = packageChangedFiles.some(
    (file) =>
      !/^(?:docs\/case-studies|dev\/log)\//.test(file) &&
      /\.(mjs|cjs|js)$/.test(file)
  );
  setOutput('js-changed', jsChanged ? 'true' : 'false');

  const docsChanged = relevantChangedFiles.some((file) => file.endsWith('.md'));
  setOutput('docs-changed', docsChanged ? 'true' : 'false');

  const codeChangedFiles = relevantChangedFiles.filter(
    (file) => !isExcludedFromCodeChanges(file)
  );

  console.log('\nFiles considered as code changes:');
  if (codeChangedFiles.length === 0) {
    console.log('  (none)');
  } else {
    codeChangedFiles.forEach((file) => console.log(`  ${file}`));
  }
  console.log('');

  const anyCodeChanged = codeChangedFiles.length > 0;
  setOutput('any-code-changed', anyCodeChanged ? 'true' : 'false');

  console.log('\nChange detection completed.');
}

// Run the detection only as a CLI, so the parsers stay importable in tests.
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  detectChanges();
}
