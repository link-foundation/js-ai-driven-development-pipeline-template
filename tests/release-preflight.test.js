import { describe, expect, it } from 'test-anywhere';
import { spawn } from 'node:child_process';
import {
  rmSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildPublishFailureGuidance,
  isNonRetryableFailure,
} from '../scripts/publish-failure-classifier.mjs';
import { publishWithRetry } from '../scripts/publish-retry.mjs';
import { itUnless, sandboxed } from './helpers/skip.js';

const SCRIPT = 'scripts/preflight-credentials.sh';
// PATH entries are directories, so the stub lives at
// tests/fixtures/preflight-stub/curl and the directory goes on PATH.
const STUB_DIR = 'tests/fixtures/preflight-stub';
const WORKFLOW = readFileSync(
  '.github/workflows/release.yml',
  'utf8'
).replaceAll('\r\n', '\n');

function getJobBlock(workflow, jobName) {
  const lines = workflow.split('\n');
  const start = lines.findIndex((line) => line === `  ${jobName}:`);

  if (start === -1) {
    return '';
  }

  const end = lines.findIndex(
    (line, index) => index > start && /^ {2}[a-zA-Z0-9_-]+:$/.test(line)
  );

  return lines.slice(start, end === -1 ? lines.length : end).join('\n');
}

const OIDC_URL = 'https://token.actions.githubusercontent.com';

function makeFixtures({
  whoamiStatus = 200,
  postStatus = 202,
  oidcStatus = 200,
  exchangeStatus = 201,
  packageStatus = 200,
  deleteStatus = 204,
  location,
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'preflight-fixtures-'));
  writeFileSync(join(dir, 'whoami_status'), String(whoamiStatus));
  writeFileSync(join(dir, 'whoami.json'), '{"username":"stub-user"}');
  writeFileSync(join(dir, 'token.json'), '{"token":"stub-registry-token"}');
  writeFileSync(join(dir, 'post_status'), String(postStatus));
  writeFileSync(join(dir, 'delete_status'), String(deleteStatus));
  if (location !== undefined) {
    writeFileSync(join(dir, 'location'), location);
  }
  writeFileSync(join(dir, 'oidc_status'), String(oidcStatus));
  writeFileSync(
    join(dir, 'oidc.json'),
    JSON.stringify({ value: 'private-fixture-jwt' })
  );
  writeFileSync(join(dir, 'exchange_status'), String(exchangeStatus));
  writeFileSync(join(dir, 'package_status'), String(packageStatus));
  writeFileSync(
    join(dir, 'exchange.json'),
    JSON.stringify({ token: 'private-fixture-npm-token' })
  );
  return dir;
}

function runPreflight(env, fixtureDir) {
  return new Promise((resolve, reject) => {
    const child = spawn('bash', [SCRIPT], {
      env: {
        ...process.env,
        // The stub prepends itself ahead of the real curl; everything else
        // (notably node, which the script uses for JSON parsing) stays real.
        PATH: `${STUB_DIR}:${process.env.PATH}`,
        PREFLIGHT_FIXTURE_DIR: fixtureDir,
        GITHUB_OUTPUT: join(fixtureDir, 'outputs'),
        GITHUB_STEP_SUMMARY: join(fixtureDir, 'summary'),
        ACTIONS_ID_TOKEN_REQUEST_URL: '',
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'private-request-token',
        NPM_TOKEN: '',
        DOCKERHUB_IMAGE: '',
        DOCKERHUB_USERNAME: '',
        DOCKERHUB_TOKEN: '',
        ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout }));
  });
}

describe('release-preflight workflow wiring', () => {
  it('runs the preflight job before anything can publish', () => {
    expect(WORKFLOW).toContain('  release-preflight:');
    expect(WORKFLOW).toContain('bash scripts/preflight-credentials.sh');
    // The runner only injects ACTIONS_ID_TOKEN_REQUEST_URL when the job may
    // mint OIDC tokens; npm publishes with provenance, so the preflight
    // checks the same envelope the publishing jobs use.
    expect(WORKFLOW).toMatch(
      /release-preflight:[\s\S]*?permissions:[\s\S]*?id-token: write/
    );
  });

  it('probes with a write, not a login', () => {
    const script = readFileSync(SCRIPT, 'utf8');
    expect(script).toContain('/blobs/uploads/');
    expect(script).toContain('-X POST');
    // The opened upload session is cancelled: nothing is stored, no tag moves.
    expect(script).toContain('-X DELETE');
  });

  it('gates every publishing job on an explicit preflight success', () => {
    const releaseBlock = getJobBlock(WORKFLOW, 'release');
    const instantBlock = getJobBlock(WORKFLOW, 'instant-release');
    const dockerConfigBlock = getJobBlock(WORKFLOW, 'docker-publish-config');

    expect(releaseBlock).toContain('        release-preflight,');
    expect(instantBlock).toContain('        release-preflight,');
    expect(dockerConfigBlock).toContain(
      'needs: [release, instant-release, release-preflight, npm-audit]'
    );

    for (const block of [releaseBlock, instantBlock, dockerConfigBlock]) {
      expect(block).toContain("needs.release-preflight.result == 'success'");
    }
  });

  it('runs only on main pushes and instant releases on main', () => {
    const preflightBlock = getJobBlock(WORKFLOW, 'release-preflight');

    expect(preflightBlock).toContain("github.ref == 'refs/heads/main' &&");
    expect(preflightBlock).toContain(
      "github.event_name == 'workflow_dispatch' && inputs.release_mode == 'instant'"
    );
    expect(preflightBlock).toContain('PREFLIGHT_MODE: release');
  });

  it('passes the publishing credentials to the probe', () => {
    const preflightBlock = getJobBlock(WORKFLOW, 'release-preflight');

    expect(preflightBlock).toContain('NPM_TOKEN: ${{ secrets.NPM_TOKEN }}');
    expect(preflightBlock).toContain(
      'DOCKERHUB_IMAGE: ${{ vars.DOCKERHUB_IMAGE }}'
    );
    expect(preflightBlock).toContain(
      'DOCKERHUB_USERNAME: ${{ vars.DOCKERHUB_USERNAME }}'
    );
    expect(preflightBlock).toContain(
      'DOCKERHUB_TOKEN: ${{ secrets.DOCKERHUB_TOKEN }}'
    );
  });

  it('keeps the preflight checkout credential-free and observes the job', () => {
    const preflightBlock = getJobBlock(WORKFLOW, 'release-preflight');

    expect(preflightBlock).toContain('persist-credentials: false');

    const statusBlock = getJobBlock(WORKFLOW, 'pipeline-status');
    expect(statusBlock).toContain('- release-preflight');
  });
});

describe('release-preflight probe behaviour (offline, curl stub)', () => {
  itUnless(sandboxed)(
    'verifies the package mapping and diagnoses a rejected direct npm publish',
    async () => {
      const fixtures = makeFixtures();
      const { code, stdout } = await runPreflight(
        { PREFLIGHT_MODE: 'release', ACTIONS_ID_TOKEN_REQUEST_URL: OIDC_URL },
        fixtures
      );

      expect(code).toBe(0);
      expect(stdout).toContain(
        'npm OIDC identity and package mapping verified'
      );
      expect(stdout).toContain('npm direct-publish authorization unverified');
      expect(readFileSync(join(fixtures, 'requests'), 'utf8')).toContain(
        'audience=npm%3Aregistry.npmjs.org'
      );
      expect(readFileSync(join(fixtures, 'requests'), 'utf8')).toContain(
        '/exchange/package/%40link-foundation%2Fexample-package-name'
      );
      expect(stdout).not.toContain('private-fixture');

      const output = 'npm error E403: workflow can stage but cannot publish';
      const rejected = await publishWithRetry({
        publish: async () => ({
          success: false,
          output,
          error: Object.assign(new Error(output), {
            nonRetryable: isNonRetryableFailure(output),
          }),
        }),
        verify: async () => {
          throw new Error('Rejected direct writes must not be verified');
        },
      });
      expect(rejected.success).toBe(false);
      expect(rejected.publishAttempts).toBe(1);
      expect(
        buildPublishFailureGuidance('fixture', rejected.error.message)
      ).toContain('Allowed actions → npm publish');
    }
  );

  itUnless(sandboxed)(
    'fails in release mode when there is nothing to publish with',
    async () => {
      const fixtures = makeFixtures();
      const { code, stdout } = await runPreflight(
        { PREFLIGHT_MODE: 'release' },
        fixtures
      );

      expect(code).toBe(1);
      expect(stdout).toContain('::error::');
      expect(stdout).toContain('npm has no publish path');
    }
  );

  itUnless(sandboxed)(
    'passes in report mode when there is nothing to publish with',
    async () => {
      const fixtures = makeFixtures();
      const { code, stdout } = await runPreflight(
        { PREFLIGHT_MODE: 'report' },
        fixtures
      );

      expect(code).toBe(0);
      expect(stdout).toContain('::warning::');
      expect(stdout).toContain('Report mode');
    }
  );

  itUnless(sandboxed)(
    'verifies the Docker Hub write when the registry accepts it',
    async () => {
      const fixtures = makeFixtures({ postStatus: 202 });
      const { code, stdout } = await runPreflight(
        {
          PREFLIGHT_MODE: 'release',
          ACTIONS_ID_TOKEN_REQUEST_URL: OIDC_URL,
          DOCKERHUB_IMAGE: 'acme/widget',
          DOCKERHUB_USERNAME: 'acme',
          DOCKERHUB_TOKEN: 'stub',
        },
        fixtures
      );

      expect(code).toBe(0);
      expect(stdout).toContain('accepted a blob-upload write for acme/widget');
    }
  );

  itUnless(sandboxed)(
    'fails in release mode when Docker Hub refuses the write',
    async () => {
      const fixtures = makeFixtures({ postStatus: 403 });
      const { code, stdout } = await runPreflight(
        {
          PREFLIGHT_MODE: 'release',
          ACTIONS_ID_TOKEN_REQUEST_URL: OIDC_URL,
          DOCKERHUB_IMAGE: 'acme/widget',
          DOCKERHUB_USERNAME: 'acme',
          DOCKERHUB_TOKEN: 'stub',
        },
        fixtures
      );

      expect(code).toBe(1);
      expect(stdout).toContain('::error::');
      expect(stdout).toContain('refused the write for acme/widget (403)');
    }
  );

  itUnless(sandboxed)(
    'never blocks a pull request on a refused credential',
    async () => {
      const fixtures = makeFixtures({ postStatus: 403 });
      const { code, stdout } = await runPreflight(
        {
          PREFLIGHT_MODE: 'report',
          ACTIONS_ID_TOKEN_REQUEST_URL: OIDC_URL,
          DOCKERHUB_IMAGE: 'acme/widget',
          DOCKERHUB_USERNAME: 'acme',
          DOCKERHUB_TOKEN: 'stub',
        },
        fixtures
      );

      expect(code).toBe(0);
      expect(stdout).toContain('::warning::');
      expect(stdout).toContain('refused the write for acme/widget (403)');
    }
  );

  itUnless(sandboxed)(
    'blocks release when any configured target remains unknown',
    async () => {
      const fixtures = makeFixtures({ postStatus: 429 });
      const { code, stdout } = await runPreflight(
        {
          PREFLIGHT_MODE: 'release',
          ACTIONS_ID_TOKEN_REQUEST_URL: OIDC_URL,
          DOCKERHUB_IMAGE: 'acme/widget',
          DOCKERHUB_USERNAME: 'acme',
          DOCKERHUB_TOKEN: 'stub',
        },
        fixtures
      );

      expect(code).toBe(1);
      expect(stdout).toContain('rate-limited the write probe (429)');
    }
  );
});

describe('release-preflight npm token diagnostics', () => {
  itUnless(sandboxed)(
    'ignores a stale bootstrap secret after verified exchange',
    async () => {
      const fixtures = makeFixtures({ whoamiStatus: 401 });
      const result = await runPreflight(
        {
          PREFLIGHT_MODE: 'release',
          ACTIONS_ID_TOKEN_REQUEST_URL: OIDC_URL,
          NPM_TOKEN: 'expired',
        },
        fixtures
      );
      expect(result.code).toBe(0);
      expect(result.stdout).toContain('Allowed actions');
      expect(existsSync(join(fixtures, 'outputs'))).toBe(false);
      expect(readFileSync(join(fixtures, 'requests'), 'utf8')).not.toContain(
        'whoami'
      );
    }
  );
  itUnless(sandboxed)(
    'rejects copied release identity before credential probes',
    async () => {
      const fixtures = makeFixtures();
      const result = await runPreflight(
        {
          PREFLIGHT_MODE: 'release',
          GITHUB_REPOSITORY: 'owner/copy',
          NPM_TOKEN: 'stub',
        },
        fixtures
      );
      expect(result.code).toBe(1);
      expect(existsSync(join(fixtures, 'requests'))).toBe(false);
    }
  );
  itUnless(sandboxed)(
    'fails in release mode when npm rejects the token',
    async () => {
      const fixtures = makeFixtures({ exchangeStatus: 404, whoamiStatus: 401 });
      const { code, stdout } = await runPreflight(
        {
          PREFLIGHT_MODE: 'release',
          ACTIONS_ID_TOKEN_REQUEST_URL: OIDC_URL,
          NPM_TOKEN: 'stub-expired-token',
        },
        fixtures
      );

      expect(code).toBe(1);
      expect(stdout).toContain('::error::');
      expect(stdout).toContain('npm rejected NPM_TOKEN (401 Unauthorized)');
    }
  );

  itUnless(sandboxed)(
    'fails in release mode when it verified nothing',
    async () => {
      // No OIDC URL, an unknown-answering registry (500 has not said the token
      // is broken), and Docker publishing disabled: zero verified probes.
      const fixtures = makeFixtures({ whoamiStatus: 500 });
      const { code, stdout } = await runPreflight(
        { PREFLIGHT_MODE: 'release', NPM_TOKEN: 'stub-token' },
        fixtures
      );

      expect(code).toBe(1);
      expect(stdout).toContain('::error::');
      expect(stdout).toContain('verified nothing');
    }
  );
});

describe('npm OIDC package exchange regression', () => {
  for (const exchangeStatus of [401, 403, 404, 429, 500, 0]) {
    itUnless(sandboxed)(
      `does not allow Docker success to hide npm exchange status ${exchangeStatus}`,
      async () => {
        const fixtures = makeFixtures({ exchangeStatus });
        const { code, stdout } = await runPreflight(
          {
            PREFLIGHT_MODE: 'release',
            ACTIONS_ID_TOKEN_REQUEST_URL: OIDC_URL,
            DOCKERHUB_IMAGE: 'acme/widget',
            DOCKERHUB_USERNAME: 'acme',
            DOCKERHUB_TOKEN: 'stub',
          },
          fixtures
        );
        expect(code).toBe(1);
        expect(stdout).not.toContain(
          'npm OIDC identity and package mapping verified'
        );
        expect(stdout).not.toContain('private-fixture');
      }
    );
  }
  for (const response of [
    'invalid JSON',
    '{}',
    '{"token":42}',
    '{"token":""}',
  ]) {
    itUnless(sandboxed)(
      `rejects malformed npm exchange body ${response}`,
      async () => {
        const fixtures = makeFixtures();
        writeFileSync(join(fixtures, 'exchange.json'), response);
        const { code, stdout } = await runPreflight(
          { PREFLIGHT_MODE: 'release', ACTIONS_ID_TOKEN_REQUEST_URL: OIDC_URL },
          fixtures
        );
        expect(code).toBe(1);
        expect(stdout).not.toContain(
          'npm OIDC identity and package mapping verified'
        );
      }
    );
  }
  itUnless(sandboxed)(
    'rejects malformed JWT responses without exchanging them',
    async () => {
      const fixtures = makeFixtures();
      writeFileSync(join(fixtures, 'oidc.json'), '{}');
      const { code } = await runPreflight(
        { PREFLIGHT_MODE: 'release', ACTIONS_ID_TOKEN_REQUEST_URL: OIDC_URL },
        fixtures
      );
      expect(code).toBe(1);
      expect(readFileSync(join(fixtures, 'requests'), 'utf8')).not.toContain(
        '/exchange/'
      );
    }
  );
  itUnless(sandboxed)('rejects a missing GitHub request token', async () => {
    const fixtures = makeFixtures();
    const { code } = await runPreflight(
      {
        PREFLIGHT_MODE: 'release',
        ACTIONS_ID_TOKEN_REQUEST_URL: OIDC_URL,
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: '',
      },
      fixtures
    );
    expect(code).toBe(1);
  });
  itUnless(sandboxed)(
    'preserves the token bootstrap path when npm reports a nonexistent package',
    async () => {
      const fixtures = makeFixtures({ exchangeStatus: 404 });
      const { code, stdout } = await runPreflight(
        {
          PREFLIGHT_MODE: 'release',
          ACTIONS_ID_TOKEN_REQUEST_URL: OIDC_URL,
          NPM_TOKEN: 'stub',
        },
        fixtures
      );
      expect(code).toBe(0);
      expect(stdout).toContain('bootstrap');
      expect(readFileSync(join(fixtures, 'outputs'), 'utf8').trim()).toBe(
        'bootstrap=true'
      );
      expect(stdout).not.toContain(
        'npm OIDC identity and package mapping verified'
      );
    }
  );
  for (const [packageStatus, expected] of [
    [
      404,
      [
        'npm has no package @link-foundation/example-package-name yet',
        'Add an NPM_TOKEN repository secret',
        'https://github.com/link-foundation/js-ai-driven-development-pipeline-template/settings/secrets/actions',
        'add a trusted publisher for link-foundation/js-ai-driven-development-pipeline-template, workflow release.yml, at https://www.npmjs.com/package/@link-foundation/example-package-name/access',
      ],
    ],
    [
      200,
      [
        'npm rejected the OIDC exchange for @link-foundation/example-package-name (404): add a trusted publisher for link-foundation/js-ai-driven-development-pipeline-template',
      ],
    ],
    ['000', ['the package lookup answered 000']],
  ]) {
    itUnless(sandboxed)(
      `names the maintainer action when npm answers the package lookup with ${packageStatus}`,
      async () => {
        const fixtures = makeFixtures({ exchangeStatus: 404, packageStatus });
        const { code, stdout } = await runPreflight(
          {
            PREFLIGHT_MODE: 'release',
            ACTIONS_ID_TOKEN_REQUEST_URL: OIDC_URL,
            GITHUB_SERVER_URL: 'https://github.com',
            GITHUB_REPOSITORY:
              'link-foundation/js-ai-driven-development-pipeline-template',
          },
          fixtures
        );
        expect(code).toBe(1);
        for (const text of expected) {
          expect(stdout).toContain(text);
        }
        expect(stdout).toContain('::error::release-preflight: npm ');
        expect(readFileSync(join(fixtures, 'requests'), 'utf8')).toContain(
          'https://registry.npmjs.org/%40link-foundation%2Fexample-package-name'
        );
      }
    );
  }
});

// The 202 to the upload-session POST is the write verdict. The
// DELETE that cancels the empty session is cleanup with its own status:
// Docker Hub can answer it 401 with a delete-scope challenge, which says
// nothing about push access and must not be reported as a cancellation.
function deleteRequests(fixtures) {
  const file = join(fixtures, 'requests');
  return existsSync(file)
    ? readFileSync(file, 'utf8')
        .split('\n')
        .filter((line) => line.startsWith('DELETE '))
    : [];
}

describe('Docker Hub upload-session cancellation', () => {
  const DOCKER_ENV = {
    PREFLIGHT_MODE: 'release',
    ACTIONS_ID_TOKEN_REQUEST_URL: OIDC_URL,
    DOCKERHUB_IMAGE: 'acme/widget',
    DOCKERHUB_USERNAME: 'acme',
    DOCKERHUB_TOKEN: 'stub',
  };
  const SESSION =
    '/v2/acme/widget/blobs/uploads/stub-session?_state=private-upload-state';

  itUnless(sandboxed)(
    'only cancels a unique padded Location in the final response',
    async () => {
      for (const [location, count] of [
        [` \t${SESSION} \t`, 1],
        [`${SESSION}\r\nLoCaTiOn: ${SESSION}2`, 0],
      ]) {
        const fixtures = makeFixtures({ location });
        try {
          const { code, stdout } = await runPreflight(DOCKER_ENV, fixtures);
          expect(code).toBe(0);
          expectNoSecrets(stdout);
          expect(deleteRequests(fixtures).length).toBe(count);
        } finally {
          rmSync(fixtures, { recursive: true, force: true });
        }
      }
    }
  );
  function expectNoSecrets(stdout) {
    expect(stdout).not.toContain('private-upload-state');
    expect(stdout).not.toContain('stub-session');
    expect(stdout).not.toContain('stub-registry-token');
  }

  itUnless(sandboxed)(
    'reports a 401 cancellation separately and keeps the verified write',
    async () => {
      const fixtures = makeFixtures({ deleteStatus: 401, location: SESSION });
      const { code, stdout } = await runPreflight(DOCKER_ENV, fixtures);

      expect(code).toBe(0);
      expect(stdout).toContain(
        'Docker Hub accepted a blob-upload write for acme/widget (202)'
      );
      expect(stdout).toContain('registry answered 401 to the cancellation');
      expect(stdout).not.toContain('upload session cancelled');
      expect(stdout).not.toContain('FAIL:');
      expectNoSecrets(stdout);
      // The relative Location resolves against the registry origin.
      expect(deleteRequests(fixtures)).toEqual([
        `DELETE https://registry-1.docker.io${SESSION}`,
      ]);
    }
  );

  itUnless(sandboxed)(
    'reports a confirmed cancellation only when the registry accepts it',
    async () => {
      const fixtures = makeFixtures({
        deleteStatus: 204,
        location: SESSION.split('/').at(-1),
      });
      const { code, stdout } = await runPreflight(DOCKER_ENV, fixtures);

      expect(code).toBe(0);
      expect(stdout).toContain('CLEANUP: upload session cancelled (204)');
      expect(deleteRequests(fixtures)).toEqual([
        `DELETE https://registry-1.docker.io${SESSION}`,
      ]);
      expectNoSecrets(stdout);
    }
  );

  itUnless(sandboxed)(
    'reports an unanswered cancellation without a credential verdict',
    async () => {
      const fixtures = makeFixtures({ deleteStatus: '000', location: SESSION });
      const { code, stdout } = await runPreflight(DOCKER_ENV, fixtures);

      expect(code).toBe(0);
      expect(stdout).toContain('cancellation got no answer');
      expect(stdout).not.toContain('upload session cancelled');
    }
  );

  itUnless(sandboxed)(
    'keeps a refused POST fatal whatever the cancellation would answer',
    async () => {
      const fixtures = makeFixtures({
        postStatus: 403,
        deleteStatus: 401,
        location: SESSION,
      });
      const { code, stdout } = await runPreflight(DOCKER_ENV, fixtures);

      expect(code).toBe(1);
      expect(stdout).toContain('refused the write for acme/widget (403)');
      expect(stdout).not.toContain('CLEANUP:');
      expect(deleteRequests(fixtures)).toEqual([]);
    }
  );

  for (const [label, location] of [
    ['a cross-origin', 'https://evil.example/v2/acme/widget/blobs/uploads/x'],
    [
      'a downgraded-scheme',
      'http://registry-1.docker.io/v2/acme/widget/blobs/uploads/x',
    ],
    [
      'a userinfo',
      'https://user@registry-1.docker.io/v2/acme/widget/blobs/uploads/x',
    ],
    ['another repository', '/v2/acme/other/blobs/uploads/x'],
    ['a traversal', '/v2/acme/widget/blobs/uploads/../../../other/x'],
    ['an encoded-slash', '/v2/acme/widget/blobs/uploads/a%2F..%2Fb'],
    ['a non-upload', '/v2/acme/widget/manifests/latest'],
    ['a missing', ''],
  ]) {
    itUnless(sandboxed)(
      `never sends the token to ${label} upload Location`,
      async () => {
        const fixtures = makeFixtures({ location });
        const { code, stdout } = await runPreflight(DOCKER_ENV, fixtures);

        expect(code).toBe(0);
        expect(stdout).toContain(
          'Docker Hub accepted a blob-upload write for acme/widget (202)'
        );
        expect(stdout).toContain('CLEANUP: not attempted');
        expect(stdout).not.toContain('upload session cancelled');
        expect(deleteRequests(fixtures)).toEqual([]);
        if (location) {
          expect(stdout).not.toContain(location);
        }
      }
    );
  }

  itUnless(sandboxed)(
    'rejects an image name that could widen the token scope',
    async () => {
      const fixtures = makeFixtures();
      const { code, stdout } = await runPreflight(
        {
          ...DOCKER_ENV,
          DOCKERHUB_IMAGE: 'acme/widget:pull,push&scope=repository:other/x',
        },
        fixtures
      );

      expect(code).toBe(1);
      expect(stdout).toContain('DOCKERHUB_IMAGE is not a repository name');
      expect(deleteRequests(fixtures)).toEqual([]);
    }
  );
});

itUnless(sandboxed)(
  'distinguishes Docker token rejection from throttling',
  async () => {
    for (const mode of ['report', 'release']) {
      for (const status of ['401', '429', '000']) {
        const { code, stdout } = await runPreflight(
          {
            TOKEN_STATUS: status,
            PREFLIGHT_MODE: mode,
            ACTIONS_ID_TOKEN_REQUEST_URL: OIDC_URL,
            DOCKERHUB_IMAGE: 'acme/widget',
            DOCKERHUB_USERNAME: 'acme',
            DOCKERHUB_TOKEN: 'stub',
          },
          makeFixtures()
        );
        expect(code).toBe(mode === 'release' ? 1 : 0);
        expect(stdout).toContain(
          status === '401'
            ? 'rejected credentials for acme/widget (401). Check DOCKERHUB_USERNAME and DOCKERHUB_TOKEN'
            : 'token endpoint unavailable'
        );
      }
    }
  }
);
itUnless(sandboxed)(
  'validates explicit preflight modes before probing',
  async () => {
    for (const [mode, expected] of [
      [undefined, 0],
      ['report', 0],
      ['release', 1],
      ['relase', 2],
      ['', 2],
    ]) {
      const result = await runPreflight(
        { PREFLIGHT_MODE: mode },
        makeFixtures()
      );
      expect(result.code).toBe(expected);
      if (expected === 2) {
        expect(result.stdout).toBe('');
      }
    }
  }
);
