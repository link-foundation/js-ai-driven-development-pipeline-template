import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'test-anywhere';
import { itUnless, sandboxed } from './helpers/skip.js';

const report = (results = []) => ({
  version: '2.1.0',
  runs: [
    {
      tool: { driver: { name: 'CodeQL' } },
      invocations: [{ executionSuccessful: true }],
      results,
    },
  ],
});
function check(reports, accepted = [], log = 'INFO: interpreted') {
  const root = mkdtempSync(join(tmpdir(), 'sarif-gate-'));
  try {
    for (const [index, data] of reports.entries()) {
      writeFileSync(
        join(root, `${index}.sarif`),
        typeof data === 'string' ? data : JSON.stringify(data)
      );
    }
    mkdirSync(join(root, 'interpreter'));
    if (log !== null) {
      writeFileSync(join(root, 'interpreter', 'interpret.log'), log);
    }
    const acceptedFile = join(root, 'accepted.json');
    writeFileSync(acceptedFile, JSON.stringify(accepted));
    return spawnSync(
      'node',
      [resolve('scripts/check-codeql-results.mjs'), root, acceptedFile],
      { encoding: 'utf8' }
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
describe('CodeQL local result gate', () => {
  itUnless(sandboxed)(
    'accepts explicit clean reports from every language',
    () => {
      const result = check([report(), report()]);
      assert.equal(result.status, 0, result.stdout + result.stderr);
    }
  );
  for (const data of [
    [],
    ['{'],
    [{}],
    [{ version: '2.1.0', runs: [] }],
    [{ version: '2.1.0', runs: [{}] }],
    [
      {
        version: '2.1.0',
        runs: [
          {
            ...report().runs[0],
            invocations: [{ executionSuccessful: false }],
          },
        ],
      },
    ],
  ]) {
    itUnless(sandboxed)(
      `rejects missing, malformed, or unsuccessful evidence ${JSON.stringify(data)}`,
      () => {
        assert.notEqual(check(data).status, 0);
      }
    );
  }
  for (const level of ['error', 'warning', 'note', 'none', undefined]) {
    itUnless(sandboxed)(
      `rejects a finding with severity ${level} in a later run/file`,
      () => {
        const data = report();
        data.runs.push(
          report([
            {
              ruleId: 'test/finding',
              level,
              message: { text: 'regression finding' },
            },
          ]).runs[0]
        );
        const result = check([report(), data]);
        assert.notEqual(result.status, 0);
        assert.match(result.stdout + result.stderr, /test\/finding/);
      }
    );
  }
  it('makes full analysis and the strict result gate prerequisites of terminal success', () => {
    const workflow = readFileSync('.github/workflows/security.yml', 'utf8');
    assert.match(workflow, /CODEQL_ACTION_DIFF_INFORMED_QUERIES: 'false'/);
    assert.match(workflow, /output: codeql-results/);
    assert.ok(
      workflow.indexOf('scripts/check-codeql-results.mjs') >
        workflow.indexOf('github/codeql-action/analyze@v4')
    );
    assert.match(workflow, /path: codeql-results/);
  });
});

describe('CodeQL extraction diagnostics', () => {
  for (const key of [
    'toolExecutionNotifications',
    'toolConfigurationNotifications',
  ]) {
    for (const level of ['error', 'warning', undefined, 'note', 'none']) {
      itUnless(sandboxed)(
        `${key} enforces ${level ?? 'default warning'} even without findings`,
        () => {
          const data = report();
          data.runs[0].invocations[0][key] = [
            {
              level,
              descriptor: { id: 'extractor/failure' },
              message: { text: 'Extraction diagnostic' },
              locations: [
                {
                  physicalLocation: {
                    artifactLocation: { uri: 'src/example.js' },
                    region: { startLine: 42 },
                  },
                },
              ],
            },
          ];
          const result = check([data]);
          assert.equal(
            result.status,
            ['note', 'none'].includes(level) ? 0 : 1,
            result.stderr
          );
          if (result.status) {
            for (const text of [
              'extractor/failure',
              'src/example.js:42',
              'Extraction diagnostic',
            ]) {
              assert.ok(result.stderr.includes(text), result.stderr);
            }
          }
        }
      );
    }
    itUnless(sandboxed)(
      `${key} accepts CodeQL's empty success diagnostic`,
      () => {
        const data = report();
        data.runs[0].invocations[0][key] = [
          {
            level: 'none',
            descriptor: { id: 'js/diagnostics/successfully-extracted-files' },
            message: { text: '' },
            locations: [
              {
                physicalLocation: { artifactLocation: { uri: 'src/index.js' } },
              },
            ],
          },
        ];
        const result = check([data]);
        assert.equal(result.status, 0, result.stderr);
      }
    );
    for (const value of [
      null,
      {},
      'broken',
      [null],
      [{}],
      [{ level: 'invalid', message: { text: 'bad' } }],
      [{ level: 'none' }],
    ]) {
      itUnless(sandboxed)(
        `${key} rejects malformed evidence ${JSON.stringify(value)}`,
        () => {
          const data = report();
          data.runs[0].invocations[0][key] = value;
          assert.notEqual(check([data]).status, 0);
        }
      );
    }
  }
});

for (const field of ['message', 'ruleId', 'level', 'diagnostic']) {
  itUnless(sandboxed)(`quotes workflow commands from SARIF ${field}`, () => {
    const injected =
      'x\n::error title=spoof::forged\r::add-mask::secret\n::stop-commands::token ##[error]legacy';
    const data = report([
      {
        ruleId: field === 'ruleId' ? injected : 'rule',
        level: field === 'level' ? injected : 'error',
        message: { text: field === 'message' ? injected : 'finding' },
      },
    ]);
    if (field === 'diagnostic') {
      data.runs[0].invocations[0].toolExecutionNotifications = [
        {
          level: 'warning',
          descriptor: { id: injected },
          message: { text: injected },
          locations: [
            { physicalLocation: { artifactLocation: { uri: injected } } },
          ],
        },
      ];
    }
    const result = check([data]);
    assert.equal(result.status, 1);
    assert.doesNotMatch(
      result.stderr,
      /::(?:error|add-mask|stop-commands)|##\[error\]/
    );
    assert.match(result.stderr, /spoof/);
  });
}

describe('reviewed CodeQL findings', () => {
  const entry = {
    ruleId: 'js/example',
    path: 'src/example.js',
    primaryLocationLineHash: 'abc:1',
    alert: 'https://github.com/owner/repo/security/code-scanning/42',
    reason: 'Reviewed fixture',
  };
  const finding = (path, hash) => ({
    ruleId: entry.ruleId,
    partialFingerprints: { primaryLocationLineHash: hash },
    locations: [
      {
        physicalLocation: {
          artifactLocation: { uri: path },
          region: { startLine: 14 },
        },
      },
    ],
  });

  itUnless(sandboxed)(
    'accepts the exact fingerprint and prints rejected source locations',
    () => {
      const known = finding(entry.path, entry.primaryLocationLineHash);
      const accepted = check([report([known])], [entry]);
      assert.equal(accepted.status, 0, accepted.stderr);
      assert.match(accepted.stdout, /::notice title=Accepted CodeQL finding::/);
      const other = check(
        [
          report([
            known,
            finding('src/other.js', 'abc:1'),
            finding(entry.path, 'edited:1'),
          ]),
        ],
        [entry]
      );
      assert.equal(other.status, 1);
      assert.match(
        other.stderr,
        /src\/other\.js:14 .*primaryLocationLineHash abc:1/
      );
      assert.match(
        other.stderr,
        /src\/example\.js:14 .*primaryLocationLineHash edited:1/
      );
    }
  );

  itUnless(sandboxed)('rejects stale entries only when the rule ran', () => {
    assert.equal(check([report()], [entry]).status, 0);
    const evidence = report();
    evidence.runs[0].tool.extensions = [{ rules: [{ id: entry.ruleId }] }];
    const stale = check([evidence], [entry]);
    assert.equal(stale.status, 1);
    assert.match(stale.stderr, /Stale accepted CodeQL finding/);
  });

  itUnless(sandboxed)('fails closed on malformed or duplicate evidence', () => {
    for (const list of [
      {},
      [entry, entry],
      [{ ...entry, path: ' ' }],
      [{ ...entry, alert: 'https://github.com/owner/repo/issues/42' }],
    ]) {
      assert.equal(check([report()], list).status, 1);
    }
  });
});

itUnless(sandboxed)(
  'requires clean interpreter evidence alongside successful SARIF',
  () => {
    for (const log of [
      null,
      '',
      'ERROR: While processing path-problem rule actions/cache-poisoning/poisonable-step, got end node that does not appear in graph: Run Step.',
    ]) {
      assert.equal(check([report()], [], log).status, 1);
    }
  }
);

itUnless(sandboxed)(
  'requires a usable hosted analysis even with clean local SARIF',
  async () => {
    const { checkStoredAnalysis } =
      await import('../scripts/check-stored-analysis.mjs');
    assert.equal(check([report()]).status, 0);
    const record = { sarif_id: 'upload', commit_sha: 'sha', error: '' };
    const verify = (rows) =>
      checkStoredAnalysis(
        (method, path) => {
          assert.match(path, /analyses\?sarif_id=upload&/);
          return rows;
        },
        'owner/repo',
        'upload',
        'sha'
      );
    await verify([record]);
    for (const rows of [
      [],
      [{ ...record, error: 'Unknown Error' }],
      [{ ...record, commit_sha: 'old' }],
      [{ ...record, sarif_id: 'old' }],
    ]) {
      await assert.rejects(verify(rows));
    }
  }
);
