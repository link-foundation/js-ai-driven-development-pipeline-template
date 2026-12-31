import { blankEnv } from './helpers/env.js';
import { describe, expect, it } from 'test-anywhere';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { itUnless, sandboxed, noPosixShell } from './helpers/skip.js';

const scriptPath = fileURLToPath(
  new URL('../scripts/detect-code-changes.mjs', import.meta.url)
);

function runGit(root, args) {
  const result = spawnSync('git', args, {
    cwd: root,
    encoding: 'utf8',
  });

  if (result.status !== 0) {
    throw new Error(
      `git ${args.join(' ')} failed\nstdout:\n${result.stdout}\nstderr:\n${
        result.stderr
      }`
    );
  }
}

function commit(root, message) {
  runGit(root, ['add', '.']);
  runGit(root, ['commit', '-m', message]);
}

function createMergeCommitFixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'detect-code-changes-'));

  runGit(root, ['init', '-b', 'main']);
  runGit(root, ['config', 'user.email', 'ci@example.com']);
  runGit(root, ['config', 'user.name', 'CI Test']);

  writeFileSync(path.join(root, 'README.md'), '# Fixture\n');
  commit(root, 'Initial commit');

  runGit(root, ['checkout', '-b', 'feature']);
  mkdirSync(path.join(root, 'src'), { recursive: true });
  writeFileSync(
    path.join(root, 'src', 'index.mjs'),
    'export const value = 1;\n'
  );
  commit(root, 'Add source change');

  mkdirSync(path.join(root, 'docs'), { recursive: true });
  writeFileSync(path.join(root, 'docs', 'notes.md'), '# Notes\n');
  commit(root, 'Add docs change');

  runGit(root, ['checkout', 'main']);
  runGit(root, ['merge', '--no-ff', 'feature', '-m', 'Merge feature']);

  return root;
}

function createChangeFixture(filePath, eventName, options = {}) {
  const { packageRoot = '.', content: fileContent } = options;
  const root = mkdtempSync(path.join(tmpdir(), 'detect-code-changes-'));

  runGit(root, ['init', '-b', 'main']);
  runGit(root, ['config', 'user.email', 'ci@example.com']);
  runGit(root, ['config', 'user.name', 'CI Test']);

  writeFileSync(path.join(root, 'README.md'), '# Fixture\n');
  mkdirSync(path.join(root, packageRoot), { recursive: true });
  writeFileSync(
    path.join(root, packageRoot, 'package.json'),
    '{ "name": "fixture" }\n'
  );
  commit(root, 'Initial commit');

  if (eventName === 'pull_request') {
    runGit(root, ['checkout', '-b', 'feature']);
  }

  mkdirSync(path.dirname(path.join(root, filePath)), { recursive: true });
  // Bun reads bunfig.toml from its working directory, so it must parse.
  const content =
    fileContent ??
    (filePath.endsWith('.toml')
      ? '# Fixture change\n'
      : 'export const ignored = true;\n');
  writeFileSync(path.join(root, filePath), content);
  commit(root, 'Add excluded file');

  if (eventName === 'pull_request') {
    runGit(root, ['checkout', 'main']);
    runGit(root, ['merge', '--no-ff', 'feature', '-m', 'Synthetic PR merge']);
  }

  return root;
}

function runDetectCodeChanges(root, eventName, range = {}) {
  const outputFile = path.join(root, 'github-output.txt');
  const result = spawnSync(process.execPath, [scriptPath], {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...blankEnv(process.env, (key) => /^(GITHUB_|CI$|JS_ROOT$)/.test(key)),
      GITHUB_EVENT_NAME: eventName,
      GITHUB_OUTPUT: outputFile,
      ...(eventName === 'push'
        ? {
            GITHUB_BEFORE_SHA: spawnGit(root, ['rev-parse', 'HEAD^1']),
            GITHUB_AFTER_SHA: spawnGit(root, ['rev-parse', 'HEAD']),
          }
        : {}),
      ...range,
    },
  });

  return {
    outputs: readFileSync(outputFile, 'utf8'),
    result,
  };
}

describe('test and metadata selection', () => {
  for (const [file, flag, value] of [
    [
      'examples/universal-app/compat/temp-rimraf/index.cjs',
      'test-input-changed',
      true,
    ],
    [
      'docs/case-studies/issue-3/original-format-release-notes.mjs',
      'test-input-changed',
      true,
    ],
    ['docs/case-studies/archive/example.mjs', 'test-input-changed', false],
    ['.changeset/tidy.md', 'release-metadata-changed', true],
    ['dev/log/review.md', 'release-metadata-changed', false],
  ]) {
    itUnless(sandboxed)(`selects ${file} in the merge diff`, () => {
      const root = createChangeFixture(file, 'pull_request');
      try {
        const { outputs } = runDetectCodeChanges(root, 'pull_request');
        expect(outputs).toContain(`${flag}=${value}`);
        expect(outputs).toContain('any-code-changed=false');
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
});
describe('detect-code-changes CLI', () => {
  itUnless(sandboxed)(
    'detects code introduced by a real merge commit pushed to main',
    () => {
      const root = createMergeCommitFixture();

      try {
        const { outputs, result } = runDetectCodeChanges(root, 'push');

        expect(result.status).toBe(0);
        expect(outputs).toContain('js-changed=true\n');
        expect(outputs).toContain('docs-changed=true\n');
        expect(outputs).toContain('any-code-changed=true\n');
      } finally {
        rmSync(root, { force: true, recursive: true });
      }
    }
  );

  itUnless(sandboxed)(
    'detects the full synthetic merge even when the last PR commit is docs-only',
    () => {
      const root = createMergeCommitFixture();

      try {
        const { outputs, result } = runDetectCodeChanges(root, 'pull_request');

        expect(result.status).toBe(0);
        expect(outputs).toContain('js-changed=true\n');
        expect(outputs).toContain('docs-changed=true\n');
        expect(outputs).toContain('any-code-changed=true\n');
      } finally {
        rmSync(root, { force: true, recursive: true });
      }
    }
  );

  for (const eventName of ['pull_request', 'push']) {
    for (const filePath of [
      'dev/log/repro.js',
      'docs/case-studies/issue-113/repro.md',
    ]) {
      itUnless(sandboxed)(`ignores ${filePath} changes on ${eventName}`, () => {
        const root = createChangeFixture(filePath, eventName);

        try {
          const { outputs, result } = runDetectCodeChanges(root, eventName);

          expect(result.status).toBe(0);
          expect(outputs).toContain('js-changed=false\n');
          expect(outputs).toContain('docs-changed=false\n');
          expect(outputs).toContain('any-code-changed=false\n');
          expect(outputs).not.toContain('mjs-changed=');
          expect(outputs).not.toContain('package-changed=');
          expect(outputs).not.toContain('workflow-changed=');
        } finally {
          rmSync(root, { force: true, recursive: true });
        }
      });
    }
  }

  for (const [filePath, expectedOutput] of [
    ['src/relevant.mjs', 'js-changed=true\n'],
    ['docs/relevant.md', 'docs-changed=true\n'],
  ]) {
    itUnless(sandboxed)(
      `keeps detecting non-ignored ${filePath} changes`,
      () => {
        const root = createChangeFixture(filePath, 'push');

        try {
          const { outputs, result } = runDetectCodeChanges(root, 'push');

          expect(result.status).toBe(0);
          expect(outputs).toContain(expectedOutput);
        } finally {
          rmSync(root, { force: true, recursive: true });
        }
      }
    );
  }

  // git prints repository-root-relative paths, so in the multi-language
  // layout (package.json in js/) the package-relative ignore list matches
  // only after the js/ prefix has been stripped.
  for (const eventName of ['pull_request', 'push']) {
    for (const filePath of [
      'js/.changeset/tidy-cats-shine.md',
      'js/dev/log/repro.js',
      'js/docs/case-studies/issue-141/repro.md',
    ]) {
      itUnless(sandboxed)(
        `ignores ${filePath} changes on ${eventName} in the multi-language layout`,
        () => {
          const root = createChangeFixture(filePath, eventName, {
            packageRoot: 'js',
          });

          try {
            const { outputs, result } = runDetectCodeChanges(root, eventName);

            expect(result.status).toBe(0);
            expect(outputs).toContain('js-changed=false\n');
            expect(outputs).toContain('docs-changed=false\n');
            expect(outputs).toContain('any-code-changed=false\n');
          } finally {
            rmSync(root, { force: true, recursive: true });
          }
        }
      );
    }
  }

  for (const [filePath, expectedOutputs] of [
    ['js/src/relevant.mjs', ['js-changed=true\n', 'any-code-changed=true\n']],
    ['js/docs/relevant.md', ['docs-changed=true\n']],
    ['.github/workflows/ci.yml', ['any-code-changed=true\n']],
  ]) {
    itUnless(sandboxed)(
      `keeps detecting ${filePath} changes in the multi-language layout`,
      () => {
        const root = createChangeFixture(filePath, 'push', {
          packageRoot: 'js',
        });

        try {
          const { outputs, result } = runDetectCodeChanges(root, 'push');

          expect(result.status).toBe(0);
          for (const expected of expectedOutputs) {
            expect(outputs).toContain(expected);
          }
        } finally {
          rmSync(root, { force: true, recursive: true });
        }
      }
    );
  }

  itUnless(sandboxed)(
    'ignores changes belonging to another language package',
    () => {
      const root = createChangeFixture('rust/Cargo.toml', 'push', {
        packageRoot: 'js',
      });

      try {
        const { outputs, result } = runDetectCodeChanges(root, 'push');

        expect(result.status).toBe(0);
        expect(outputs).toContain('js-changed=false\n');
        expect(outputs).toContain('any-code-changed=false\n');
      } finally {
        rmSync(root, { force: true, recursive: true });
      }
    }
  );
});

describe('detect-code-changes file types', () => {
  // The pipeline runs shell scripts, publishes type declarations and builds
  // the Dockerfile, so a change to any of them must run the checks.
  for (const eventName of ['pull_request', 'push']) {
    for (const filePath of [
      'scripts/check-pages.sh',
      'src/index.d.ts',
      'Dockerfile',
      'bunfig.toml',
      'tests/fixtures/pages-stub/gh',
    ]) {
      itUnless(sandboxed)(`counts ${filePath} as code on ${eventName}`, () => {
        const root = createChangeFixture(filePath, eventName);

        try {
          const { outputs, result } = runDetectCodeChanges(root, eventName);

          expect(result.status).toBe(0);
          expect(outputs).toContain('any-code-changed=true\n');
        } finally {
          rmSync(root, { force: true, recursive: true });
        }
      });
    }
  }

  itUnless(sandboxed)('does not count a .gitkeep placeholder as code', () => {
    const root = createChangeFixture('assets/.gitkeep', 'push', {
      content: '',
    });

    try {
      const { outputs, result } = runDetectCodeChanges(root, 'push');

      expect(result.status).toBe(0);
      expect(outputs).toContain('any-code-changed=false\n');
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });
});

// A pull request can carry several commits, and a superseded run may never
function createMultiCommitFixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'detect-code-changes-push-'));

  runGit(root, ['init', '-b', 'main']);
  runGit(root, ['config', 'user.email', 'ci@example.com']);
  runGit(root, ['config', 'user.name', 'CI Test']);

  writeFileSync(path.join(root, 'package.json'), '{ "name": "fixture" }\n');
  commit(root, 'Initial commit');
  const baseSha = spawnGit(root, ['rev-parse', 'HEAD']);

  runGit(root, ['checkout', '-b', 'feature']);
  mkdirSync(path.join(root, 'src'), { recursive: true });
  writeFileSync(path.join(root, 'src', 'feature.mjs'), 'export const x = 1;\n');
  commit(root, 'Add code change');
  const codeSha = spawnGit(root, ['rev-parse', 'HEAD']);

  mkdirSync(path.join(root, 'docs'), { recursive: true });
  writeFileSync(path.join(root, 'docs', 'notes.md'), '# Notes\n');
  commit(root, 'Add docs change');
  const headSha = spawnGit(root, ['rev-parse', 'HEAD']);

  runGit(root, ['checkout', 'main']);
  runGit(root, ['merge', '--no-ff', 'feature', '-m', 'Merge pull request']);

  return { root, baseSha, codeSha, headSha };
}

function spawnGit(root, args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  return result.stdout.trim();
}

describe('detect-code-changes event ranges', () => {
  itUnless(sandboxed, noPosixShell)(
    'includes a failed code push before a docs-only push',
    () => {
      const { root, baseSha, codeSha, headSha } = createMultiCommitFixture();
      try {
        writeFileSync(
          path.join(root, 'gh'),
          `#!/bin/sh\necho '["${baseSha}"]'\n`,
          { mode: 0o755 }
        );
        const { outputs, result } = runDetectCodeChanges(root, 'push', {
          GITHUB_REPOSITORY: 'example/demo',
          PATH: `${root}:${process.env.PATH}`,
          GITHUB_BEFORE_SHA: codeSha,
          GITHUB_AFTER_SHA: headSha,
        });
        expect(result.status).toBe(0);
        expect(outputs).toContain('js-changed=true');
        expect(outputs).toContain('docs-changed=true');
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  );
  for (const before of ['event base', 'git object missing', 'new branch']) {
    itUnless(sandboxed)(
      `checks cumulative changes when the push has ${before}`,
      () => {
        const fixture = createMultiCommitFixture();
        try {
          const { outputs, result } = runDetectCodeChanges(
            fixture.root,
            'push',
            {
              GITHUB_BEFORE_SHA:
                before === 'event base'
                  ? fixture.baseSha
                  : (before === 'new branch' ? '0' : 'f').repeat(40),
              GITHUB_AFTER_SHA: fixture.headSha,
            }
          );
          expect(result.status).toBe(0);
          expect(outputs).toContain('js-changed=true');
          expect(outputs).toContain('docs-changed=true');
          expect(outputs).toContain('any-code-changed=true');
        } finally {
          rmSync(fixture.root, { force: true, recursive: true });
        }
      }
    );
  }

  itUnless(sandboxed)(
    'retains the full PR comparison when synchronize carries a newer range',
    () => {
      const fixture = createMultiCommitFixture();
      try {
        const { outputs, result } = runDetectCodeChanges(
          fixture.root,
          'pull_request',
          {
            GITHUB_BEFORE_SHA: fixture.codeSha,
            GITHUB_AFTER_SHA: fixture.headSha,
          }
        );
        expect(result.status).toBe(0);
        expect(outputs).toContain('js-changed=true');
        expect(outputs).toContain('docs-changed=true');
      } finally {
        rmSync(fixture.root, { force: true, recursive: true });
      }
    }
  );
});

describe('example and experiment syntax triggers', () => {
  for (const eventName of ['pull_request', 'push']) {
    for (const packageRoot of ['.', 'js']) {
      for (const file of [
        'examples/demo.js',
        'examples/demo.mjs',
        'examples/nested/demo.cjs',
        'experiments/repro.mjs',
      ]) {
        itUnless(sandboxed)(
          `syntax checks ${file} on ${eventName} in ${packageRoot}`,
          () => {
            const filePath =
              packageRoot === '.' ? file : `${packageRoot}/${file}`;
            const root = createChangeFixture(filePath, eventName, {
              packageRoot,
            });
            try {
              const { outputs, result } = runDetectCodeChanges(root, eventName);
              expect(result.status).toBe(0);
              expect(outputs).toContain('js-changed=true\n');
              expect(outputs).toContain('docs-changed=false\n');
              expect(outputs).toContain('any-code-changed=false\n');
            } finally {
              rmSync(root, { force: true, recursive: true });
            }
          }
        );
      }
    }
  }
});

const MARKER =
  '# .gitkeep file auto-generated at 2026-12-04T03:11:14.335Z for PR ' +
  'creation at branch issue-342-f77caa5b55f7 for issue ' +
  'https://github.com/link-foundation/js-ai-driven-development-pipeline-template/issues/342';

function createRepo() {
  const root = mkdtempSync(path.join(tmpdir(), 'detect-code-changes-raw-'));
  runGit(root, ['init', '-b', 'main']);
  runGit(root, ['config', 'user.email', 'ci@example.com']);
  runGit(root, ['config', 'user.name', 'CI Test']);
  writeFileSync(path.join(root, 'package.json'), '{ "name": "fixture" }\n');
  commit(root, 'Initial commit');
  return root;
}

/** Stage one entry with an exact Git mode, independent of the file system. */
function stageEntry(root, mode, filePath, content) {
  const blob = spawnSync('git', ['hash-object', '-w', '--stdin'], {
    cwd: root,
    encoding: 'utf8',
    input: content,
  }).stdout.trim();
  runGit(root, [
    'update-index',
    '--add',
    '--cacheinfo',
    `${mode},${blob},${filePath}`,
  ]);
}

function commitIndex(root, message) {
  runGit(root, ['commit', '-q', '-m', message]);
  return spawnGit(root, ['rev-parse', 'HEAD']);
}

function pushRangeOf(root) {
  return {
    GITHUB_BEFORE_SHA: spawnGit(root, ['rev-parse', 'HEAD^1']),
    GITHUB_AFTER_SHA: spawnGit(root, ['rev-parse', 'HEAD']),
  };
}

// Only an empty regular placeholder or the exact generator marker qualifies;
// the raw records carry the mode and blob that decide it.
describe('detect-code-changes placeholder qualification', () => {
  for (const [label, mode, content, expected] of [
    ['an empty regular .gitkeep', '100644', '', 'false'],
    ['the generator marker', '100644', MARKER, 'false'],
    ['the generator marker with a newline', '100644', `${MARKER}\n`, 'false'],
    ['a .gitkeep with other content', '100644', 'echo hi\n', 'true'],
    ['the marker followed by more', '100644', `${MARKER}\nrm -rf /\n`, 'true'],
    ['a marker with a different prefix', '100644', `x${MARKER}`, 'true'],
    ['an executable empty .gitkeep', '100755', '', 'true'],
    ['a symlinked .gitkeep', '120000', '../src/index.js', 'true'],
  ]) {
    itUnless(sandboxed)(`classifies ${label} as code=${expected}`, () => {
      const root = createRepo();
      try {
        stageEntry(root, mode, 'assets/.gitkeep', content);
        commitIndex(root, 'Add placeholder');
        const { outputs, result } = runDetectCodeChanges(
          root,
          'push',
          pushRangeOf(root)
        );
        expect(result.status).toBe(0);
        expect(outputs).toContain(`any-code-changed=${expected}\n`);
      } finally {
        rmSync(root, { force: true, recursive: true });
      }
    });
  }

  itUnless(sandboxed)('treats removing the generator marker as no code', () => {
    const root = createRepo();
    try {
      stageEntry(root, '100644', '.gitkeep', MARKER);
      commitIndex(root, 'Add placeholder');
      runGit(root, ['rm', '-q', '--cached', '.gitkeep']);
      commitIndex(root, 'Remove placeholder');
      const { outputs, result } = runDetectCodeChanges(
        root,
        'push',
        pushRangeOf(root)
      );
      expect(result.status).toBe(0);
      expect(outputs).toContain('any-code-changed=false\n');
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  itUnless(sandboxed)(
    'treats replacing a placeholder with content as code',
    () => {
      const root = createRepo();
      try {
        stageEntry(root, '100644', '.gitkeep', '');
        commitIndex(root, 'Add placeholder');
        stageEntry(root, '100644', '.gitkeep', 'payload\n');
        commitIndex(root, 'Fill placeholder');
        const { outputs } = runDetectCodeChanges(
          root,
          'push',
          pushRangeOf(root)
        );
        expect(outputs).toContain('any-code-changed=true\n');
      } finally {
        rmSync(root, { force: true, recursive: true });
      }
    }
  );

  itUnless(sandboxed)(
    'qualifies placeholders the same way in the tracked-tree fallback',
    () => {
      const root = createRepo();
      try {
        stageEntry(root, '100644', 'docs/notes.md', '# Notes\n');
        stageEntry(root, '100644', 'assets/.gitkeep', MARKER);
        commitIndex(root, 'Docs and placeholder');
        // package.json is tracked, so drop it to isolate the placeholder.
        runGit(root, ['rm', '-q', '--cached', 'package.json']);
        commitIndex(root, 'Drop package.json');
        const { outputs } = runDetectCodeChanges(root, 'push', {
          GITHUB_BEFORE_SHA: '0'.repeat(40),
          GITHUB_AFTER_SHA: spawnGit(root, ['rev-parse', 'HEAD']),
        });
        expect(outputs).toContain('docs-changed=true\n');
        expect(outputs).toContain('any-code-changed=false\n');
      } finally {
        rmSync(root, { force: true, recursive: true });
      }
    }
  );

  itUnless(sandboxed)('reads non-ASCII paths without quoting them', () => {
    const root = createRepo();
    try {
      stageEntry(root, '100644', 'docs/résumé.md', '# Notes\n');
      commitIndex(root, 'Add accented docs');
      const { outputs } = runDetectCodeChanges(root, 'push', pushRangeOf(root));
      expect(outputs).toContain('docs-changed=true\n');
      expect(outputs).toContain('any-code-changed=false\n');
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });
});

// A PR with a real source change and a placeholder passes; the base moves
// ahead; the PR head drops only the placeholder. That push touches nothing
// but `.gitkeep`, yet the merge tree under test differs, so the full suites
// run.
describe('detect-code-changes merge-tree evidence', () => {
  itUnless(sandboxed)(
    'runs the full checks after a placeholder-only push on an advanced base',
    () => {
      const root = createRepo();
      try {
        runGit(root, ['checkout', '-q', '-b', 'feature']);
        stageEntry(root, '100644', 'src/feature.mjs', 'export const x = 1;\n');
        stageEntry(root, '100644', '.gitkeep', MARKER);
        const testedHead = commitIndex(root, 'Feature and placeholder');

        runGit(root, ['checkout', '-q', 'main']);
        stageEntry(root, '100644', 'src/base.mjs', 'export const y = 2;\n');
        commitIndex(root, 'Advance the base');

        runGit(root, ['checkout', '-q', 'feature']);
        runGit(root, ['rm', '-q', '--cached', '.gitkeep']);
        const newHead = commitIndex(root, 'Remove placeholder');
        // The push itself carries only the placeholder removal.
        expect(
          spawnGit(root, ['diff', '--name-only', testedHead, newHead])
        ).toBe('.gitkeep');

        runGit(root, ['checkout', '-q', 'main']);
        runGit(root, [
          'merge',
          '-q',
          '--no-ff',
          'feature',
          '-m',
          'Synthetic merge',
        ]);

        const { outputs, result } = runDetectCodeChanges(root, 'pull_request', {
          GITHUB_BEFORE_SHA: testedHead,
          GITHUB_AFTER_SHA: newHead,
          // Previous-run context must not narrow the comparison.
          GITHUB_TOKEN: 'unused-token',
          GITHUB_REPOSITORY: 'acme/widget',
          GITHUB_API_URL: 'http://127.0.0.1:9',
          GITHUB_WORKFLOW_REF:
            'acme/widget/.github/workflows/release.yml@refs/pull/1/merge',
        });
        expect(result.status).toBe(0);
        expect(result.stdout).toContain('Comparing HEAD^1 to HEAD');
        expect(result.stdout).toContain('src/feature.mjs');
        expect(outputs).toContain('js-changed=true\n');
        expect(outputs).toContain('any-code-changed=true\n');
      } finally {
        rmSync(root, { force: true, recursive: true });
      }
    }
  );

  it('never looks up previous workflow runs to narrow the diff', () => {
    const source = readFileSync(scriptPath, 'utf8');
    expect(source).not.toContain('fetch(');
    expect(source).not.toContain('actions/workflows');
    expect(source).not.toContain('head_sha');
    expect(source).toContain("range = ['HEAD^1', 'HEAD']");
  });
});

describe('detect-code-changes raw record parsing', () => {
  it('parses NUL-delimited raw diff and ls-tree records', async () => {
    const { parseRawDiff, parseLsTree, isPlaceholderRecord } =
      await import('../scripts/detect-code-changes.mjs');
    const zero = '0'.repeat(40);
    const blob = 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391';
    const records = parseRawDiff(
      `:000000 100644 ${zero} ${blob} A\0weird\nname.js\0` +
        `:100644 000000 ${blob} ${zero} D\0.gitkeep\0`
    );
    expect(records.map((record) => record.path)).toEqual([
      'weird\nname.js',
      '.gitkeep',
    ]);
    expect(records[1].sides).toEqual([{ mode: '100644', blob }]);
    const readEmpty = () => '';
    expect(isPlaceholderRecord(records[1], readEmpty)).toBe(true);
    expect(isPlaceholderRecord(records[0], readEmpty)).toBe(false);

    const tree = parseLsTree(`120000 blob ${blob}\ta/.gitkeep\0`);
    expect(isPlaceholderRecord(tree[0], readEmpty)).toBe(false);
    expect(() => parseRawDiff('garbage\0path\0')).toThrow();
  });
});
