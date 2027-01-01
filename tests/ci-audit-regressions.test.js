import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parse } from 'yaml';
import { describe, it } from 'test-anywhere';
import { itUnless, noPosixShell, sandboxed } from './helpers/skip.js';

// Windows checkouts may convert tracked text to CRLF.
const readText = (path) => readFileSync(path, 'utf8').replaceAll('\r\n', '\n');

const roots = [
  '.',
  'examples/universal-app',
  '.github/actions/artifact-transport',
];

it('keeps the shared glob and minimatch releases aligned across locks', () => {
  const [root, app, action] = roots.map(
    (dir) => JSON.parse(readText(`${dir}/package-lock.json`)).packages
  );
  const deno = JSON.parse(readText('deno.lock')).npm;
  // Nested consumers that require minimatch 3 or 5 keep their own copies.
  const matcher = root['node_modules/minimatch'];
  for (const packages of [app, action]) {
    assert.equal(packages['node_modules/minimatch'].version, matcher.version);
  }
  assert.equal(
    deno[`minimatch@${matcher.version}`]?.integrity,
    matcher.integrity
  );
  assert.equal(
    app['node_modules/glob'].version,
    action['node_modules/glob'].version
  );
});

describe('CI audit regressions', () => {
  for (const root of roots) {
    it(`records a decision for every dependency install script in ${root}`, () => {
      const manifest = JSON.parse(readFileSync(`${root}/package.json`, 'utf8'));
      const lock = JSON.parse(
        readFileSync(`${root}/package-lock.json`, 'utf8')
      );
      for (const [path, dependency] of Object.entries(lock.packages)) {
        if (!dependency.hasInstallScript) {
          continue;
        }
        const name = path.split('node_modules/').at(-1);
        const policy = manifest.allowScripts || {};
        assert.ok(
          policy[name] === false ||
            policy[`${name}@${dependency.version}`] === true,
          `${root}: review and pin ${name}@${dependency.version}`
        );
      }
    });
  }

  it('records Deno decisions separately from npm install-script decisions', () => {
    const { allowScripts } = JSON.parse(readFileSync('deno.json', 'utf8'));
    const { packages } = JSON.parse(readFileSync('package-lock.json', 'utf8'));
    const npmPolicy = JSON.parse(
      readFileSync('package.json', 'utf8')
    ).allowScripts;
    for (const [path, dependency] of Object.entries(packages)) {
      if (!dependency.hasInstallScript) {
        continue;
      }
      const name = path.split('node_modules/').at(-1);
      const decision = npmPolicy[name] === false ? 'deny' : 'allow';
      assert.ok(
        allowScripts?.[decision]?.includes(`npm:${name}@${dependency.version}`),
        `Deno must independently ${decision} ${name}@${dependency.version}`
      );
    }
  });

  it('includes shipped applications in CodeQL analysis', () => {
    const config = readText('.github/codeql/codeql-config.yml');
    assert.doesNotMatch(config, /^\s*-\s*examples\s*$/m);
    assert.doesNotMatch(config, /^\s*-\s*examples\//m);
  });

  it('lets the Pages build and artifact upload run independently of repository settings', () => {
    const workflow = readText('.github/workflows/example-app.yml');
    const build = workflow
      .split('  web-build:')[1]
      .split('  pages-prerequisite:')[0];
    const prerequisite = workflow
      .split('  pages-prerequisite:')[1]
      .split('  pages-deploy:')[0];
    assert.match(build, /Upload GitHub Pages artifact/);
    assert.doesNotMatch(build, /needs:|check-pages\.sh|configure-pages/);
    assert.match(
      prerequisite,
      /github.event_name == 'push' && github.ref == 'refs\/heads\/main'/
    );
    assert.match(prerequisite, /pages: read/);
    assert.match(prerequisite, /PAGES_MODE: require/);
    assert.match(prerequisite, /check-pages\.sh/);
    assert.match(
      workflow.split('  pipeline-status:')[1],
      /- pages-prerequisite/
    );
  });

  it('keeps Pages deployment permissions and preconditions', () => {
    const workflow = readText('.github/workflows/example-app.yml');
    const job = workflow
      .split('\n  pages-deploy:')[1]
      .split('\n  desktop-package:')[0];
    assert.match(
      job,
      /if: github\.event_name == 'push' && github\.ref == 'refs\/heads\/main'/
    );
    assert.match(job, /needs: \[web-build, pages-prerequisite\]/);
    assert.match(
      job,
      /permissions:\n(?:\s+#[^\n]*\n)*\s+contents: read\n\s+pages: write\n\s+id-token: write\n\s+environment:/
    );
    assert.match(job, /name: github-pages/);
    assert.match(
      job,
      /run: node --throw-deprecation scripts\/deploy-pages\.mjs/
    );
    assert.match(job, /GITHUB_TOKEN: \$\{\{ github\.token \}\}/);
    assert.match(
      job,
      /ARTIFACT_ID: \$\{\{ needs\.web-build\.outputs\.pages-artifact-id \}\}/
    );
    assert.match(
      workflow,
      /pages-artifact-id: \$\{\{ steps\.pages-artifact\.outputs\.artifact-id \}\}/
    );
    assert.match(workflow, /id: pages-artifact\n/);
    assert.doesNotMatch(
      job,
      /--disable-warning|--no-warnings|NODE_NO_WARNINGS/
    );
  });

  it('gives each example runner OS a single npm cache publisher', () => {
    const { jobs } = parse(readText('.github/workflows/example-app.yml'));
    const setup = (job) =>
      jobs[job].steps.find((step) =>
        step.uses?.startsWith('actions/setup-node@')
      ).with;
    assert.equal(setup('web-build').cache, 'npm');
    assert.equal(
      setup('desktop-package').cache,
      "${{ runner.os != 'Linux' && 'npm' || '' }}"
    );
    for (const job of ['desktop-package', 'android-build', 'ios-build']) {
      assert.equal(setup(job)['package-manager-cache'], false);
      assert.ok(jobs[job].steps.some((step) => step.run?.includes('npm ci')));
    }
    assert.equal(setup('android-build').cache, undefined);
    assert.equal(setup('ios-build').cache, undefined);
  });

  it('installs artifact dependencies without deprecated packages', () => {
    const lock = JSON.parse(
      readFileSync(
        '.github/actions/artifact-transport/package-lock.json',
        'utf8'
      )
    );
    assert.equal(lock.packages['node_modules/@actions/glob'], undefined);
    assert.deepEqual(
      Object.entries(lock.packages)
        .filter(([, entry]) => entry.deprecated)
        .map(([path]) => path),
      []
    );
  });
});

describe('JavaScript syntax gate', () => {
  for (const files of [
    { 'src/index.js': 'const broken = ;' },
    { 'scripts/nested/adapter.cjs': 'module.exports = ;' },
    { 'tests/nested/check.mjs': 'export const broken = ;' },
    {},
    { 'untyped-esm.js': 'export const invalid = ;\n' },
  ]) {
    itUnless(sandboxed || noPosixShell)(
      `syntax gate rejects incomplete evidence: ${Object.keys(files).join(', ') || 'empty repository'}`,
      () => {
        const root = mkdtempSync(join(tmpdir(), 'ci-syntax-'));
        try {
          assert.equal(
            spawnSync('git', ['init', '-q'], { cwd: root }).status,
            0
          );
          for (const [file, source] of Object.entries(files)) {
            mkdirSync(dirname(join(root, file)), { recursive: true });
            writeFileSync(join(root, file), source);
          }
          assert.equal(spawnSync('git', ['add', '.'], { cwd: root }).status, 0);
          const result = spawnSync(
            'bash',
            [resolve('scripts/check-mjs-syntax.sh')],
            { cwd: root, encoding: 'utf8' }
          );
          assert.notEqual(result.status, 0, result.stdout + result.stderr);
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      }
    );
  }

  itUnless(sandboxed || noPosixShell)(
    'syntax gate accepts valid nested shipped code',
    () => {
      const root = mkdtempSync(join(tmpdir(), 'ci-syntax-valid-'));
      try {
        assert.equal(spawnSync('git', ['init', '-q'], { cwd: root }).status, 0);
        mkdirSync(join(root, 'examples/app/src'), { recursive: true });
        writeFileSync(
          join(root, 'examples/app/src/index.mjs'),
          'export const ready = true;'
        );
        writeFileSync(join(root, 'cjs.js'), 'module.exports = {};');
        writeFileSync(join(root, 'esm.js'), 'export const ok = true;');
        assert.equal(spawnSync('git', ['add', '.'], { cwd: root }).status, 0);
        const result = spawnSync(
          'bash',
          [resolve('scripts/check-mjs-syntax.sh')],
          { cwd: root, encoding: 'utf8' }
        );
        assert.equal(result.status, 0, result.stdout + result.stderr);
        assert.match(result.stdout, /3 file\(s\), 0 failure\(s\)/);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  );
});

it('keeps direct and nested semver and Vite locks above advisory floors', () => {
  for (const root of roots) {
    const { packages } = JSON.parse(readText(`${root}/package-lock.json`));
    for (const [path, { version }] of Object.entries(packages)) {
      if (!/node_modules\/(semver|vite)$/.test(path)) {
        continue;
      }
      const [major, minor, patch] = version.split('.').map(Number);
      const floors = path.endsWith('/vite')
        ? { 6: [4, 6], 7: [3, 8], 8: [3, 7] }
        : { 5: [7, 3], 6: [3, 2], 7: [8, 6] };
      assert.ok(
        floors[major],
        `Review advisory coverage for ${path}@${version}`
      );
      const [minMinor, minPatch] = floors[major];
      assert.ok(
        minor > minMinor || (minor === minMinor && patch >= minPatch),
        `${root}/${path}@${version}`
      );
    }
  }
});
