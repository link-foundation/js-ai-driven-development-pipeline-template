import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';
import { it } from 'test-anywhere';
import { itUnless, noPosixShell, sandboxed } from './helpers/skip.js';
import { scanners } from '../scripts/security-scope.mjs';
import { archiveScanner } from '../scripts/check-secrets.mjs';

const read = (file) => readFileSync(file, 'utf8');
const release = parse(read('.github/workflows/release.yml'));
it('assigns the root devEngines npm cache only to successful default branch Node tests', () => {
  assert.equal(
    JSON.parse(read('package.json')).devEngines.packageManager.name,
    'npm'
  );
  const writers = [];
  for (const [job, { steps = [] }] of Object.entries(release.jobs)) {
    for (const step of steps) {
      if (step.uses?.startsWith('actions/setup-node')) {
        assert.equal(step.with['package-manager-cache'], false);
      }
      if (step.uses?.startsWith('actions/cache/save')) {
        writers.push(job);
      }
      if (step.run?.endsWith(' npm ci')) {
        assert.ok(steps.some((s) => s.id === 'root-cache'));
      }
    }
  }
  assert.deepEqual(writers, ['test']);
  const save = release.jobs.test.steps.at(-1);
  for (const guard of [
    "github.event_name == 'push'",
    'github.event.repository.default_branch',
    "matrix.runtime == 'node'",
    "outputs.hit != 'true'",
  ]) {
    assert.ok(save.if.includes(guard));
  }
  const cache = read('.github/actions/root-cache/action.yml');
  for (const key of [
    'npm config get cache',
    'runner.os',
    'runner.arch',
    "hashFiles('package-lock.json')",
  ]) {
    assert.ok(cache.includes(key));
  }
});
it('routes scanner inputs and falls back to full analysis', () => {
  assert.deepEqual(scanners(['dev/log/x/.gitkeep']), {
    languages: [],
    dependencies: false,
  });
  assert.deepEqual(scanners(['.github/workflows/release.yml']).languages, [
    'actions',
  ]);
  assert.deepEqual(scanners(['lib/a.ts']).languages, ['javascript-typescript']);
  assert.equal(scanners(['nested/package-lock.json']).dependencies, true);
  assert.deepEqual(scanners(null), {
    languages: ['javascript-typescript', 'actions'],
    dependencies: true,
  });
  const workflow = parse(read('.github/workflows/security.yml'));
  assert.deepEqual(workflow.on.push.paths, workflow.on.pull_request.paths);
  assert.ok(workflow.on.push.paths.includes('**.ts'));
});
it('batches complete named archive members', () => {
  const inputs = [];
  const batch = archiveScanner((data) => inputs.push(data.toString()), 12);
  for (const name of ['a', 'b', 'c']) {
    batch.add(name, Buffer.from('123'));
  }
  batch.flush();
  assert.deepEqual(inputs, ['\na\n123\nb\n123', '\nc\n123']);
});
it('keeps individual Actions updates and pins both audits', () => {
  const actions = parse(read('.github/dependabot.yml')).updates.find(
    (x) => x['package-ecosystem'] === 'github-actions'
  );
  assert.equal(actions.groups, undefined);
  const steps = parse(read('.github/workflows/workflows.yml')).jobs.zizmor
    .steps;
  const passes = steps.filter(
    (x) => x.uses === 'zizmorcore/zizmor-action@v0.10.0'
  );
  assert.equal(passes.length, 2);
  for (const [index, step] of passes.entries()) {
    assert.deepEqual(step.with, {
      version: '1.34.0',
      inputs: '.',
      config: '.github/zizmor.yml',
      token: '${{ github.token }}',
      persona: index ? 'pedantic' : 'regular',
      'min-confidence': index ? 'high' : 'low',
      ...(index ? { 'min-severity': 'high' } : {}),
      'online-audits': true,
      'advanced-security': false,
      annotations: true,
    });
    assert.ok(!step['continue-on-error']);
  }
  assert.equal(passes[1]['timeout-minutes'], 6);
  assert.ok(!steps.some((step) => step.run?.includes('pipx')));
});
it('retries incomplete Bun setup once with the same version and checks the executable', () => {
  const steps = parse(read('.github/actions/setup-bun/action.yml')).runs.steps;
  assert.equal(steps[0].uses, steps[2].uses);
  assert.deepEqual(steps[0].with, steps[2].with);
  assert.equal(steps[0]['continue-on-error'], true);
  assert.equal(steps[1].run, 'sleep 5');
  assert.equal(steps[1].if, steps[2].if);
  assert.match(steps[2].if, /bun-path == ''/);
  assert.match(steps[3].run, /BUN_PATH.*--version/);
});
itUnless(sandboxed, noPosixShell)(
  'retries transient npm failures inside the budget and preserves flags and final status',
  () => {
    const dir = mkdtempSync(join(tmpdir(), 'install-'));
    try {
      writeFileSync(
        join(dir, 'npm'),
        `#!/bin/sh
echo "$*" >> "$CALLS"
if [ "$ERROR" = EAI_AGAIN ] && [ "$(wc -l < "$CALLS")" -gt 1 ]; then exit 0; fi
echo "$ERROR" >&2
exit 17
`,
        { mode: 0o755 }
      );
      writeFileSync(
        join(dir, 'sleep'),
        '#!/bin/sh\ncase "$1" in 2|4) exit 0;; *) exec /bin/sleep "$1";; esac\n',
        { mode: 0o755 }
      );
      for (const [error, count, status] of [
        ['EAI_AGAIN', 2, 0],
        ['EUSAGE', 1, 17],
        ['ENETUNREACH', 3, 17],
      ]) {
        const calls = join(dir, error);
        const result = spawnSync(
          'bash',
          [
            'scripts/run-with-budget-warning.sh',
            '30',
            'test',
            'npm',
            'ci',
            '--ignore-scripts',
          ],
          {
            encoding: 'utf8',
            env: {
              ...process.env,
              PATH: `${dir}:${process.env.PATH}`,
              ERROR: error,
              CALLS: calls,
              BUDGET_POLL_SECONDS: '0.1',
            },
          }
        );
        assert.equal(result.status, status, result.stdout + result.stderr);
        assert.equal(read(calls), 'ci --ignore-scripts\n'.repeat(count));
        assert.match(result.stdout + result.stderr, new RegExp(error));
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
);
