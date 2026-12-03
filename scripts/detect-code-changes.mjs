#!/usr/bin/env node

// Detect code changes for CI/CD pipeline
//
// Detects what types of files changed and outputs results for use in
// GitHub Actions workflow conditions.
//
// PRs compare the synthetic merge to its first parent, preserving cumulative
// changes without relying on workflow history. Pushes use the full event
// range and fall back to the tracked tree when the range is unavailable.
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

import { execFileSync } from 'child_process';
import { appendFileSync } from 'fs';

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

function splitChangedFiles(output) {
  return output ? output.split('\n').filter(Boolean) : [];
}

function setOutput(name, value) {
  const outputFile = process.env.GITHUB_OUTPUT;
  if (outputFile) {
    appendFileSync(outputFile, `${name}=${value}\n`);
  }
  console.log(`${name}=${value}`);
}

function getChangedFiles() {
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
      range = [before, after];
    }
  } else {
    range = ['HEAD^1', 'HEAD'];
  }

  if (range) {
    try {
      console.log(`Comparing ${range[0]} to ${range[1]}`);
      return splitChangedFiles(execGit(['diff', '--name-only', ...range]));
    } catch {
      console.log('The comparison range is unavailable.');
    }
  }
  console.log('Checking all tracked files in HEAD.');
  return splitChangedFiles(execGit(['ls-tree', '--name-only', '-r', 'HEAD']));
}

/**
 * Everything else counts as code, so a file type nobody listed (a shell
 * script, a type declaration, the Dockerfile) still runs the checks.
 *
 * @param {string} filePath package-relative path
 * @returns {boolean}
 */
function isExcludedFromCodeChanges(filePath) {
  if (filePath.endsWith('.md') || filePath.endsWith('/.gitkeep')) {
    return true;
  }

  return filePath.startsWith('docs/') || filePath === '.gitkeep';
}

function detectChanges() {
  console.log('Detecting file changes for CI/CD...\n');

  const changedFiles = getChangedFiles();

  console.log('Changed files:');
  if (changedFiles.length === 0) {
    console.log('  (none)');
  } else {
    changedFiles.forEach((file) => console.log(`  ${file}`));
  }
  console.log('');

  const packageChangedFiles = toPackagePaths(
    changedFiles,
    getPackagePathPrefix()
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

// Run the detection
detectChanges();
