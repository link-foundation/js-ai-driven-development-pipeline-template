import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  symlinkSync,
  writeFileSync,
  rmSync,
  readdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { itUnless, noPosixShell, sandboxed } from './helpers/skip.js';

for (const recover of [false, true]) {
  itUnless(sandboxed, noPosixShell)(
    recover
      ? 'fast-forwards without touching either pending fragment'
      : 'merges both fragments before fresh versioning',
    () => {
      const cwd = mkdtempSync(join(tmpdir(), 'release-race-'));
      const git = (...args) =>
        execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
      const write = (file, data) =>
        writeFileSync(join(cwd, file), data, { mode: 0o755 });
      function version(value) {
        const pkg = {
          name: 'fixture',
          version: value,
          scripts: { 'changeset:version': 'sh version.sh' },
        };
        write('package.json', JSON.stringify(pkg));
        write(
          'package-lock.json',
          JSON.stringify({ ...pkg, lockfileVersion: 3, packages: { '': pkg } })
        );
      }
      try {
        git('init', '-qb', 'main');
        git('config', 'user.name', 'Fixture');
        git('config', 'user.email', 'fixture@example.org');
        git('init', '--bare', '-q', 'origin.git');
        git('remote', 'add', 'origin', join(cwd, 'origin.git'));
        symlinkSync(resolve('scripts'), join(cwd, 'scripts'));
        mkdirSync(join(cwd, '.changeset'));
        for (const name of ['a', 'b']) {
          write(
            `.changeset/${name}.md`,
            `---\n'fixture': patch\n---\n\nChange ${name}\n`
          );
        }
        version('1.0.0');
        git('add', '.changeset', 'package.json', 'package-lock.json');
        git('commit', '-qm', 'validated');
        const parent = git('rev-parse', 'HEAD');
        if (recover) {
          version('1.0.1');
          git('commit', '-qam', 'instant');
        }
        git('push', '-q', 'origin', 'main');
        git('checkout', '-q', '--detach', parent);
        symlinkSync(resolve('node_modules'), join(cwd, 'node_modules'));
        write(
          'version.sh',
          `#!/bin/sh
set -eu
set -- .changeset/*.md
test "$#" = 1
grep 'Change a' "$1"
grep 'Change b' "$1"
rm "$1"
node -e 'const pkg=require("./package.json");pkg.version="1.0.1";require("fs").writeFileSync("package.json",JSON.stringify(pkg,null,2)+"\\n")'
`
        );
        execFileSync(
          'node',
          ['scripts/version-and-commit.mjs', '--mode', 'changeset'],
          {
            cwd,
            env: {
              ...process.env,
              GITHUB_SHA: parent,
              GITHUB_OUTPUT: join(cwd, 'outputs'),
              npm_config_offline: 'true',
            },
          }
        );
        assert.equal(git('diff', 'HEAD', '--'), '');
        assert.equal(git('rev-parse', 'HEAD'), git('rev-parse', 'origin/main'));
        assert.notEqual(git('rev-parse', 'HEAD'), parent);
        assert.deepEqual(
          readdirSync(join(cwd, '.changeset')).sort(),
          recover ? ['a.md', 'b.md'] : []
        );
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    }
  );
}
