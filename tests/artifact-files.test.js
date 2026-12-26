import assert from 'node:assert/strict';
import {
  mkdtemp,
  mkdir,
  writeFile,
  rm,
  readdir,
  symlink,
} from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe } from 'test-anywhere';
import { itUnless, sandboxed } from './helpers/skip.js';
import {
  collectArtifactFiles,
  packagePages,
  gnuTar,
} from '../scripts/artifact-files.mjs';

describe('artifact filesystem evidence', () => {
  itUnless(sandboxed)(
    'preserves file symlinks used by packaged applications',
    async () => {
      const cwd = await mkdtemp(join(tmpdir(), 'artifact-symlink-'));
      try {
        const target = join(cwd, 'binary');
        const alias = join(cwd, 'binary-alias');
        await writeFile(target, 'packaged application');
        await symlink(target, alias, 'file');
        assert.deepEqual(
          await collectArtifactFiles(
            { glob: () => [alias], getSearchPaths: () => [cwd] },
            cwd
          ),
          { files: [alias], root: cwd }
        );
      } finally {
        await rm(cwd, { recursive: true, force: true });
      }
    }
  );
  itUnless(sandboxed)(
    'requires the report even when optional diagnostics exist',
    async () => {
      const cwd = await mkdtemp(join(tmpdir(), 'artifact-report-'));
      try {
        const recovered = join(cwd, 'recovered.txt');
        const report = join(cwd, 'out.md');
        await writeFile(recovered, 'optional archive suggestions');
        const search = {
          glob: () => [recovered],
          getSearchPaths: () => [cwd],
        };
        await assert.rejects(() => collectArtifactFiles(search, cwd, report));
        await writeFile(report, '');
        await assert.rejects(
          () => collectArtifactFiles(search, cwd, report),
          /Required artifact file is empty/
        );
        await writeFile(report, '# Broken links\n');
        assert.deepEqual(
          await collectArtifactFiles(
            { ...search, glob: () => [report, recovered] },
            cwd,
            report
          ),
          { files: [report, recovered], root: cwd }
        );
      } finally {
        await rm(cwd, { recursive: true, force: true });
      }
    }
  );
  itUnless(sandboxed)(
    'rejects real empty directories and keeps the Pages tar contract',
    async () => {
      const cwd = await mkdtemp(join(tmpdir(), 'artifact-files-'));
      let archive;
      try {
        const search = {
          glob: () => [cwd],
          getSearchPaths: () => [cwd],
        };
        await assert.rejects(
          () => collectArtifactFiles(search, cwd),
          /missing or empty/
        );
        await writeFile(join(cwd, 'index.html'), '<p>Required evidence</p>');
        await mkdir(join(cwd, '.github'));
        await writeFile(join(cwd, '.github', 'private'), 'excluded');
        const file = join(cwd, 'index.html');
        assert.deepEqual(
          await collectArtifactFiles(
            { ...search, glob: () => [cwd, file] },
            cwd
          ),
          { files: [file], root: cwd }
        );
        archive = await packagePages(cwd);
        assert.deepEqual(await readdir(archive.root), ['artifact.tar']);
        const listing = execFileSync(
          gnuTar(),
          ['--force-local', '-tf', archive.files[0]],
          { encoding: 'utf8' }
        );
        assert.match(listing, /index.html/);
        assert.doesNotMatch(listing, /private|\.github/);
      } finally {
        if (archive) {
          await rm(archive.root, { recursive: true, force: true });
        }
        await rm(cwd, { recursive: true, force: true });
      }
    }
  );
});

itUnless(sandboxed)(
  'expands visible evidence with missing matrix outputs and symlinks',
  async () => {
    const { artifactSearch } =
      await import('../.github/actions/artifact-transport/search.mjs');
    const cwd = await mkdtemp(join(tmpdir(), 'matrix-'));
    try {
      const nested = join(cwd, 'linux', 'nested');
      await mkdir(nested, { recursive: true });
      const file = join(nested, 'out');
      await writeFile(file, 'data');
      await writeFile(join(nested, '.hidden'), 'private');
      const expected = [file];
      if (process.platform !== 'win32') {
        const link = join(nested, 'alias');
        await symlink(file, link);
        await symlink(join(cwd, 'missing'), join(nested, 'broken'));
        expected.push(link);
      }
      const input = `${join(cwd, 'linux')}\n${join(cwd, 'windows', '*.zip')}`;
      const evidence = await collectArtifactFiles(artifactSearch(input), input);
      assert.equal(evidence.root, cwd);
      assert.deepEqual(evidence.files.sort(), expected.sort());
      const missing = join(cwd, '*.missing');
      await assert.rejects(
        collectArtifactFiles(artifactSearch(missing), missing),
        /missing or empty/
      );
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  }
);
