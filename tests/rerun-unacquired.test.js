import assert from 'node:assert/strict';
import { describe, expect, it } from 'test-anywhere';
import { readFileSync } from 'node:fs';
import {
  GATE_JOBS,
  classifyJobs,
  isUnacquired,
  listJobs,
  reportUnacquired,
  rerunUnacquired,
} from '../scripts/rerun-unacquired.mjs';
import { githubApi, HttpError } from '../scripts/github-api.mjs';

const REPO = 'owner/repo';
const RUN = {
  id: 100,
  run_number: 100,
  created_at: '2026-12-29T20:44:46Z',
  head_sha: 'abc',
  name: 'Checks and release',
  run_attempt: 1,
  conclusion: 'failure',
  workflow_id: 7,
  head_branch: 'main',
  event: 'push',
};

let nextId = 1;
const job = (name, conclusion, ran = true) => ({
  name,
  conclusion,
  id: nextId++,
  runner_id: ran ? 12 : 0,
  runner_name: ran ? 'GitHub Actions 12' : '',
  steps: ran ? [{ name: 'Set up job', conclusion }] : [],
});

const annotations = [
  {
    message:
      'The job was not acquired by Runner of type hosted even after multiple attempts.',
  },
];
const notAcquired = {
  ...job('test (macos-15, node)', 'cancelled', false),
  check_run_url: 'https://api.github.com/repos/owner/repo/check-runs/42',
  annotations,
};
const annotationRoute =
  'GET /repos/owner/repo/check-runs/42/annotations?per_page=100&page=1';
const gate = {
  ...job('Pipeline Status', 'failure'),
  check_run_url: 'https://api.github.com/repos/owner/repo/check-runs/43',
  steps: [
    {
      name: 'Fail the run when a required job was cancelled or failed',
      conclusion: 'failure',
    },
  ],
  annotations: [{ message: 'Failing jobs: test' }],
};
const passed = job('lint', 'success');

/** A scripted GitHub API: every request must be expected. */
function api(routes) {
  const calls = [];
  const request = async (method, path) => {
    const key = `${method} ${path}`;
    calls.push(key);
    if (!(key in routes)) {
      throw new Error(`unexpected request: ${key}`);
    }
    const value = routes[key];
    if (value instanceof Error) {
      throw value;
    }
    return value;
  };
  return { request, calls };
}

function runRoutes({
  jobs,
  current = { status: 'completed', run_attempt: 1 },
  latest = [{ id: 100 }],
}) {
  return {
    'GET /repos/owner/repo/actions/runs/100': { ...RUN, ...current },
    'GET /repos/owner/repo/actions/workflows/7/runs?branch=main&event=push&created=%3E%3D2026-12-29T20%3A44%3A46Z&per_page=100&page=1':
      {
        total_count: latest.length,
        workflow_runs: latest.map((item) => ({
          ...RUN,
          run_number: item.id,
          ...item,
        })),
      },
    'GET /repos/owner/repo/actions/runs/100/attempts/1/jobs?per_page=100&page=1':
      { total_count: jobs.length, jobs },
    [annotationRoute]: annotations,
    [annotationRoute.replace('/42/', '/43/')]: gate.annotations,
    'POST /repos/owner/repo/actions/runs/100/rerun-failed-jobs': {},
  };
}

async function decide(routes, run = RUN) {
  const { request, calls } = api(routes);
  const lines = [];
  const result = await rerunUnacquired({
    request,
    repository: REPO,
    run,
    log: (line) => lines.push(line),
  });
  return { result, calls, lines };
}

const RERUN = 'POST /repos/owner/repo/actions/runs/100/rerun-failed-jobs';

describe('unacquired job detection', () => {
  it('matches a job with no runner and no steps that GitHub gave up on', () => {
    expect(isUnacquired(notAcquired)).toBe(true);
    expect(isUnacquired({ ...notAcquired, conclusion: 'failure' })).toBe(true);
    expect(
      isUnacquired({ name: 'x', conclusion: 'cancelled', runner_name: null })
    ).toBe(false);
  });

  it('never matches a job that ran, or one that did not fail', () => {
    expect(isUnacquired(job('test', 'failure'))).toBe(false);
    expect(isUnacquired(job('test', 'cancelled'))).toBe(false);
    expect(
      isUnacquired({ ...notAcquired, runner_name: 'GitHub Actions 3' })
    ).toBe(false);
    expect(isUnacquired({ ...notAcquired, steps: [{ name: 'Set up' }] })).toBe(
      false
    );
    expect(isUnacquired(job('test', 'skipped', false))).toBe(false);
    expect(isUnacquired(job('test', 'success', false))).toBe(false);
  });

  it('separates unacquired jobs, real failures and status gates', () => {
    expect(GATE_JOBS).toEqual(['Pipeline Status']);
    expect(
      classifyJobs([
        passed,
        notAcquired,
        gate,
        job('build', 'failure'),
        job('slow', 'timed_out'),
        job('skipped', 'skipped', false),
      ])
    ).toEqual({
      unacquired: ['test (macos-15, node)'],
      failed: ['build', 'slow'],
      assignedTimeouts: [],
    });
  });

  it('follows pagination of the jobs API', async () => {
    const page1 = Array.from({ length: 100 }, (_, i) =>
      job(`j${i}`, 'success')
    );
    const { request, calls } = api({
      'GET /repos/owner/repo/actions/runs/5/attempts/2/jobs?per_page=100&page=1':
        { total_count: 101, jobs: page1 },
      'GET /repos/owner/repo/actions/runs/5/attempts/2/jobs?per_page=100&page=2':
        { total_count: 101, jobs: [notAcquired] },
    });
    const jobs = await listJobs(request, {
      repository: REPO,
      runId: 5,
      attempt: 2,
    });
    expect(jobs.length).toBe(101);
    expect(calls.length).toBe(2);
  });

  it('reports the unacquired jobs of an injected jobs response', async () => {
    const names = await reportUnacquired({
      JOBS_JSON: JSON.stringify({ jobs: [passed, notAcquired, gate] }),
    });
    expect(names).toEqual(['test (macos-15, node)']);
  });
});

describe('rerun of runs that never got a runner', () => {
  it('does not retry an ordinary cancellation even alongside a shortage', async () => {
    const setup = {
      ...notAcquired,
      id: nextId++,
      name: 'setup',
      runner_name: null,
      annotations: [],
      check_run_url: 'https://api.github.com/repos/owner/repo/check-runs/43',
    };
    expect(classifyJobs([setup, gate])).toEqual({
      unacquired: [],
      failed: ['setup'],
      assignedTimeouts: [],
    });
    for (const jobs of [
      [setup, gate],
      [setup, notAcquired, gate],
    ]) {
      const routes = runRoutes({ jobs });
      routes[annotationRoute.replace('/42/', '/43/')] = [
        { message: 'The operation was canceled.' },
      ];
      const { result, calls } = await decide(routes);
      expect(result.action).toBe('skip');
      expect(calls).not.toContain(RERUN);
    }
  });

  it('requires server evidence even when a candidate looks unacquired', async () => {
    const routes = runRoutes({ jobs: [notAcquired, gate] });
    routes[annotationRoute] = [];
    const { calls, result } = await decide(routes);
    expect(calls).toContain(annotationRoute);
    expect(calls).not.toContain(RERUN);
    expect(result.failed).toEqual([notAcquired.name]);
  });

  it('reruns failed jobs when unacquired jobs explain the failure', async () => {
    const { result, calls, lines } = await decide(
      runRoutes({ jobs: [passed, notAcquired, gate] })
    );
    expect(result.action).toBe('rerun');
    expect(result.unacquired).toEqual(['test (macos-15, node)']);
    expect(calls).toContain(RERUN);
    expect(lines[0]).toBe(
      '::warning title=Hosted runner not acquired::Checks and release run 100 attempt 1: test (macos-15, node). GitHub could not provide a runner; no code ran.'
    );
  });

  it('never reruns when a job failed after running steps', async () => {
    const { result, calls } = await decide(
      runRoutes({ jobs: [notAcquired, job('lint', 'failure'), gate] })
    );
    expect(result.action).toBe('skip');
    expect(result.reason).toMatch(/lint failed or was cancelled/);
    expect(calls).not.toContain(RERUN);
  });

  it('leaves a run alone when every failed job ran', async () => {
    const { result, calls, lines } = await decide(
      runRoutes({ jobs: [job('lint', 'failure'), gate] })
    );
    expect(result.reason).toBe(
      'no confirmed hosted runner acquisition failure'
    );
    expect(calls).not.toContain(RERUN);
    expect(lines.some((line) => line.startsWith('::warning'))).toBe(false);
  });

  it('stops at the attempt limit without calling the API', async () => {
    const { result, calls } = await decide({}, { ...RUN, run_attempt: 3 });
    expect(result.action).toBe('skip');
    expect(result.reason).toMatch(/attempt 3 reached the limit of 3/);
    expect(calls).toEqual([]);
  });

  it('ignores runs that did not fail', async () => {
    const { result, calls } = await decide(
      {},
      { ...RUN, conclusion: 'success' }
    );
    expect(result.action).toBe('skip');
    expect(calls).toEqual([]);
  });

  it('does not rerun a run someone already reran', async () => {
    const { result, calls } = await decide(
      runRoutes({
        jobs: [notAcquired],
        current: { status: 'in_progress', run_attempt: 2 },
      })
    );
    expect(result.reason).toMatch(/already rerun/);
    expect(calls).not.toContain(RERUN);
  });

  it('does not rerun a run a newer run of the branch supersedes', async () => {
    const { result, calls } = await decide(
      runRoutes({ jobs: [notAcquired], latest: [{ id: 101 }] })
    );
    expect(result.reason).toMatch(/newer run 101 of main supersedes it/);
    expect(calls).not.toContain(RERUN);
  });

  it('reruns a later attempt that again found no runner', async () => {
    const run = { ...RUN, run_attempt: 2 };
    const routes = runRoutes({
      jobs: [notAcquired],
      latest: [run],
      current: { status: 'completed', run_attempt: 2 },
    });
    routes[
      'GET /repos/owner/repo/actions/runs/100/attempts/2/jobs?per_page=100&page=1'
    ] = { total_count: 1, jobs: [notAcquired] };
    const { result } = await decide(routes, run);
    expect(result.action).toBe('rerun');
  });

  it('fails when GitHub refuses the rerun', async () => {
    const routes = runRoutes({ jobs: [notAcquired] });
    routes[RERUN] = new HttpError(403, 'Forbidden', {
      method: 'POST',
      path: '/rerun-failed-jobs',
    });
    let caught;
    try {
      await decide(routes);
    } catch (error) {
      caught = error;
    }
    expect(caught?.status).toBe(403);
  });
});

describe('rerun-unacquired workflow', () => {
  const workflow = readFileSync(
    '.github/workflows/rerun-unacquired.yml',
    'utf8'
  ).replaceAll('\r\n', '\n');

  it('watches every workflow that runs on its own', () => {
    for (const file of [
      'release.yml',
      'example-app.yml',
      'security.yml',
      'links.yml',
      'workflows.yml',
      'javascript-first-example.yml',
    ]) {
      const name = readFileSync(`.github/workflows/${file}`, 'utf8').match(
        /^name: (.+)$/m
      )[1];
      expect(workflow).toContain(`      - ${name}\n`);
    }
    expect(workflow).toContain(
      '  workflow_run: # zizmor: ignore[dangerous-triggers]\n'
    );
    expect(workflow).toContain('    types: [completed]\n');
  });

  it('runs only for failed runs below the attempt limit', () => {
    expect(workflow).toContain(
      "      github.event.workflow_run.conclusion == 'failure' &&\n      github.event.workflow_run.run_attempt < 3\n"
    );
    expect(workflow).toContain(
      '      group: rerun-unacquired-${{ github.event.workflow_run.id }}\n      cancel-in-progress: false\n'
    );
    expect(workflow).toContain('    timeout-minutes: 5\n');
  });

  it('escalates to actions: write only in the rerun job', () => {
    expect(workflow).toContain('\npermissions:\n  contents: read\n');
    expect(workflow).toContain(
      '    permissions:\n      actions: write\n      contents: read\n      checks: read\n'
    );
    expect(workflow).toContain('persist-credentials: false');
    expect(workflow).not.toContain('workflow_run.head_sha');
    expect(workflow).not.toContain('ref:');
  });

  it('runs the tested script', () => {
    expect(workflow).toContain('run: node scripts/rerun-unacquired.mjs rerun');
    expect(workflow).toContain('GITHUB_TOKEN: ${{ github.token }}');
  });
});

it('retries temporary GitHub GET failures and attempts each write only once', async () => {
  let calls = 0;
  const get = githubApi({
    token: 'fixture',
    fetchImpl: async () => {
      calls++;
      if (calls === 1) {
        return new globalThis.Response('', { status: 502 });
      }
      if (calls === 2) {
        return new globalThis.Response('{"jobs":');
      }
      return new globalThis.Response('{"jobs":[]}');
    },
    retryOptions: { delayMs: 0 },
  });
  expect(await get('GET', '/fixture')).toEqual({ jobs: [] });
  expect(calls).toBe(3);
  calls = 0;
  const post = githubApi({
    token: 'fixture',
    fetchImpl: async () => {
      calls++;
      return new globalThis.Response('{"truncated":');
    },
    retryOptions: { delayMs: 0 },
  });
  await assert.rejects(post('POST', '/fixture'), SyntaxError);
  expect(calls).toBe(1);
});
it('blocks independent gate failures even alongside runner loss', () => {
  for (const independent of [
    { steps: [{ name: 'Checkout', conclusion: 'failure' }] },
    { annotations: [] },
    { conclusion: 'timed_out' },
    { conclusion: 'cancelled' },
  ]) {
    expect(
      classifyJobs([notAcquired, { ...gate, ...independent }]).failed
    ).toEqual(['Pipeline Status']);
  }
});

describe('complete hosted runner evidence', () => {
  it('blocks contradictory records and reports assigned timeouts separately', () => {
    for (const fields of [
      { runner_id: 42 },
      { runner_name: undefined },
      { steps: undefined },
      { steps: null },
    ]) {
      assert.equal(isUnacquired({ ...notAcquired, ...fields }), false);
    }
    const assigned = {
      ...notAcquired,
      runner_id: 12,
      runner_name: 'GitHub Actions 12',
      runner_group_name: 'GitHub Actions',
      annotations: [
        {
          annotation_level: 'failure',
          message: 'The job has exceeded the maximum execution time of 30m0s',
        },
      ],
    };
    assert.deepEqual(classifyJobs([assigned]), {
      assignedTimeouts: [assigned.name],
      failed: [assigned.name],
      unacquired: [],
    });
    assert.deepEqual(
      classifyJobs([{ ...assigned, steps: [{}] }]).assignedTimeouts,
      []
    );
  });
  it('requires the unique highest workflow number in either listing order', async () => {
    for (const [ids, expected] of [
      [[], false],
      [[99], false],
      [[101], false],
      [[99, 100], true],
      [[100, 99], true],
      [[100, 101], false],
    ]) {
      const { calls } = await decide(
        runRoutes({ jobs: [notAcquired], latest: ids.map((id) => ({ id })) })
      );
      assert.equal(calls.includes(RERUN), expected);
    }
  });
  it('rejects short, overfull, duplicate, missing and changing totals before replay', async () => {
    const full = Array.from({ length: 100 }, () => job('test', 'success'));
    for (const [count, jobs] of [
      [2, [notAcquired]],
      [0, [notAcquired]],
      [2, [notAcquired, notAcquired]],
      [undefined, full],
      [101, full],
    ]) {
      const routes = runRoutes({ jobs });
      const route = Object.keys(routes).find((key) => key.includes('/jobs?'));
      routes[route].total_count = count;
      routes[route.replace('page=100&page=1', 'page=100&page=2')] = {
        jobs: [notAcquired],
        total_count: 102,
      };
      const { calls, request } = api(routes);
      await assert.rejects(
        rerunUnacquired({ request, repository: REPO, run: RUN }),
        /inconsistent|duplicate/
      );
      assert.ok(!calls.includes(RERUN));
    }
  });
});
