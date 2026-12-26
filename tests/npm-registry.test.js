import { execFileSync } from 'node:child_process';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { itUnless, sandboxed, noPosixShell } from './helpers/skip.js';
import assert from 'node:assert/strict';
import { checkNpmVersion } from '../scripts/wait-for-npm.mjs';
import { describe, it, expect } from 'test-anywhere';

import {
  buildPackageMetadataUrl,
  isPackageVersionPublished,
} from '../scripts/npm-registry.mjs';

function jsonResponse(status, body, statusText = 'OK') {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText,
    async json() {
      return body;
    },
  };
}

describe('npm registry package version checks', () => {
  it('builds npm registry metadata URLs for scoped packages', () => {
    expect(buildPackageMetadataUrl('@scope/real-package')).toBe(
      'https://registry.npmjs.org/@scope%2Freal-package'
    );
  });

  it('returns true when package metadata contains the requested version', async () => {
    let request;
    const isPublished = await isPackageVersionPublished(
      '@scope/real-package',
      '1.2.3',
      {
        fetchFn: async (url, options) => {
          request = { url, options };
          return jsonResponse(200, {
            name: '@scope/real-package',
            version: '1.2.3',
          });
        },
      }
    );

    expect(isPublished).toBe(true);
    expect(request.url).toContain('@scope%2Freal-package/1.2.3?cache-bust=');
    expect(request.options.headers['cache-control']).toBe('no-cache');
  });

  it('rejects missing, malformed and mismatched identities', async () => {
    for (const body of [
      null,
      {},
      { version: '1' },
      { name: 'other', version: '1' },
      { name: 'pkg', version: '2' },
      'bad',
    ]) {
      const fetchFn = async (url, { signal }) => {
        assert.ok(signal);
        return body === 'bad'
          ? new globalThis.Response('{')
          : globalThis.Response.json(body);
      };
      await assert.rejects(isPackageVersionPublished('pkg', '1', { fetchFn }));
      expect((await checkNpmVersion('pkg', '1', { fetchFn })).status).toBe(
        'unknown'
      );
    }
  });
  it('treats package 404 as an expected unpublished result', async () => {
    const isPublished = await isPackageVersionPublished(
      '@scope/missing-package',
      '1.0.0',
      {
        fetchFn: async () => jsonResponse(404, {}, 'Not Found'),
      }
    );

    expect(isPublished).toBe(false);
  });

  it('throws for unexpected registry failures', async () => {
    let errorMessage = '';

    try {
      await isPackageVersionPublished('@scope/real-package', '1.2.3', {
        fetchFn: async () => jsonResponse(500, {}, 'Server Error'),
      });
    } catch (error) {
      errorMessage = error.message;
    }

    expect(errorMessage).toContain('500 Server Error');
  });
});

describe('release npm registry usage', () => {
  it('does not shell out to npm view for expected missing package versions', () => {
    const publishScript = readFileSync('scripts/publish-to-npm.mjs', 'utf8');
    const releaseCheckScript = readFileSync(
      'scripts/check-release-needed.mjs',
      'utf8'
    );

    expect(publishScript).not.toContain('npm view');
    expect(releaseCheckScript).not.toContain('npm view');
  });
});

itUnless(sandboxed, noPosixShell)(
  'installs the packed CLI offline and prints help',
  () => {
    const cwd = mkdtempSync(join(tmpdir(), 'cli-pack-'));
    try {
      const options = { encoding: 'utf8', stdio: 'pipe' };
      const archive = execFileSync(
        'npm',
        [
          'pack',
          '--offline',
          '--silent',
          '--ignore-scripts',
          '--pack-destination',
          cwd,
        ],
        options
      ).trim();
      execFileSync(
        'npm',
        [
          'install',
          '--offline',
          '--no-audit',
          '--no-fund',
          '--ignore-scripts',
          join(cwd, archive),
        ],
        { ...options, cwd }
      );
      assert.match(
        execFileSync(
          join(cwd, 'node_modules', '.bin', 'example-package-name'),
          ['--help'],
          options
        ),
        /Usage: example-package-name/
      );
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }
);
