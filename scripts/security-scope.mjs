import { greenBase } from './green-base.mjs';
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export function scanners(files) {
  const all =
    !files ||
    files.some((file) =>
      /^\.github\/(workflows\/security\.yml|codeql\/)|^scripts\/(security-scope|green-base|check-codeql-results)\.mjs$/.test(
        file
      )
    );
  const dependencies =
    all ||
    files.some((file) =>
      /(^|\/)(package(-lock)?\.json|npm-shrinkwrap\.json|\.npmrc|[^/]*\.lock|bun\.lockb|pnpm-lock\.yaml)$|^scripts\/(npm-audit-report|github-api|run-with-budget-warning|check-deprecated-packages|check-dependency-graph)\.|^\.github\/workflows\/npm-lock-audit\.yml$/.test(
        file
      )
    );
  const languages = [];
  if (
    all ||
    files.some((file) =>
      /\.(?:[cm]?[jt]sx?|html?|vue|svelte|es6|es|json)$/i.test(file)
    )
  ) {
    languages.push('javascript-typescript');
  }
  if (
    all ||
    files.some((file) =>
      /^\.github\/workflows\/.*\.ya?ml$|(^|\/)action\.ya?ml$/.test(file)
    )
  ) {
    languages.push('actions');
  }
  return { languages, dependencies };
}

function changes() {
  const {
    GITHUB_EVENT_NAME: event,
    BASE,
    GITHUB_REPOSITORY: repo,
  } = process.env;
  const run = (cmd, ...args) => execFileSync(cmd, args, { encoding: 'utf8' });
  try {
    let base = BASE;
    if (event === 'push') {
      base = greenBase(
        'security',
        BASE,
        run('git', 'rev-parse', 'HEAD').trim(),
        repo
      );
    } else if (event !== 'pull_request') {
      return null;
    }
    if (!/^[a-f0-9]{40}$/.test(base)) {
      return null;
    }
    run('git', 'merge-base', '--is-ancestor', base, 'HEAD');
    return run(
      'git',
      'diff',
      '--no-renames',
      '--name-only',
      '-z',
      base,
      'HEAD'
    ).split('\0');
  } catch {
    console.warn('Security comparison unavailable, running all scans');
    return null;
  }
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const { languages, dependencies } = scanners(changes());
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    `languages=${JSON.stringify(languages)}\ndependencies=${dependencies}\n`
  );
}
