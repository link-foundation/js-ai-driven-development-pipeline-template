import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'test-anywhere';
import {
  HANG_GUARD_MS,
  killTree,
  removeFixture,
  runBounded,
} from './helpers/bounded-run.js';
import { itUnless, sandboxed } from './helpers/skip.js';

function isAlive(
  pid,
  {
    platform = process.platform,
    readStat = readFileSync,
    signal = process.kill,
  } = {}
) {
  // A killed orphan stays a zombie until init reaps it.
  if (platform === 'linux') {
    try {
      const stat = readStat(`/proc/${pid}/stat`, 'utf8');
      const state = stat.slice(stat.lastIndexOf(')') + 1).trimStart()[0];
      if (state) {
        return state !== 'Z';
      }
    } catch (error) {
      if (error.code === 'ENOENT') {
        return false;
      }
    }
  }
  try {
    signal(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

// The child starts a grandchild that shares its output pipe and outlives it,
// like cmd.exe starting npx: only a tree kill ends both.
const PARENT = `
const { spawn } = require('node:child_process');
const grandchild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], {
  stdio: 'inherit',
});
console.log('grandchild ' + grandchild.pid);
setInterval(() => {}, 1000);
`;

it('observes a reaped Linux PID even if the earlier zero-signal probe would succeed', () => {
  let signals = 0;
  const alive = isAlive(42, {
    platform: 'linux',
    signal: () => {
      signals++;
    },
    readStat: () => {
      throw Object.assign(new Error('PID disappeared'), { code: 'ENOENT' });
    },
  });
  expect(alive).toBe(false);
  expect(signals).toBe(0);
});

describe('killTree', () => {
  it('kills the whole tree with taskkill on Windows', () => {
    const calls = [];
    killTree(42, {
      platform: 'win32',
      run: (...args) => calls.push(args),
    });
    expect(calls).toEqual([
      ['taskkill', ['/pid', '42', '/T', '/F'], { stdio: 'ignore' }],
    ]);
  });

  it('kills the process group on POSIX', () => {
    const calls = [];
    killTree(42, {
      platform: 'linux',
      kill: (...args) => calls.push(args),
    });
    expect(calls).toEqual([[-42, 'SIGKILL']]);
  });

  it('ignores a group that has already exited, and nothing else', () => {
    const failWith = (code) => () => {
      throw Object.assign(new Error(code), { code });
    };
    killTree(42, { platform: 'linux', kill: failWith('ESRCH') });
    assert.throws(
      () => killTree(42, { platform: 'linux', kill: failWith('EPERM') }),
      /EPERM/
    );
  });
});

describe('runBounded', () => {
  itUnless(sandboxed)(
    'returns the output of a successful command',
    async () => {
      const result = await runBounded(
        'node',
        ['-e', 'console.log("out"); console.error("err")'],
        { timeout: HANG_GUARD_MS }
      );
      expect(result.stdout).toBe('out\n');
      expect(result.stderr).toBe('err\n');
    }
  );

  itUnless(sandboxed)(
    'reports the exit code and output of a failure',
    async () => {
      await assert.rejects(
        runBounded('node', ['-e', 'console.error("bad"); process.exit(3)'], {
          timeout: HANG_GUARD_MS,
        }),
        (error) =>
          error.code === 3 &&
          !error.timedOut &&
          error.stderr === 'bad\n' &&
          /exited with code 3/.test(error.message)
      );
    }
  );

  itUnless(sandboxed)(
    'kills descendants on timeout and reports the timeout',
    async () => {
      let failure;
      try {
        await runBounded('node', ['-e', PARENT], { timeout: 2000 });
      } catch (error) {
        failure = error;
      }
      assert.ok(failure, 'the command must not succeed');
      expect(failure.timedOut).toBe(true);
      expect(failure.message).toContain('timed out after 2000 ms');
      // The pipes closed by themselves, so no descendant kept them open.
      expect(failure.elapsedMs).toBeLessThan(6000);
      const pid = Number(/grandchild (\d+)/.exec(failure.stdout)?.[1]);
      assert.ok(pid > 0, `no grandchild pid in ${failure.stdout}`);
      // taskkill returns before Windows finishes tearing processes down.
      let alive = isAlive(pid);
      for (let attempt = 0; attempt < 50 && alive; attempt++) {
        await new Promise((done) => setTimeout(done, 100));
        alive = isAlive(pid);
      }
      expect(alive).toBe(false);
    }
  );

  itUnless(sandboxed)(
    'settles when a descendant escapes the kill and holds the pipes',
    async () => {
      // A detached grandchild leaves the POSIX process group. Windows
      // taskkill /T still finds it by parent process, so the run settles there too.
      const escaped = PARENT.replace(
        "stdio: 'inherit'",
        "stdio: 'inherit', detached: true"
      );
      let failure;
      try {
        await runBounded('node', ['-e', escaped], {
          timeout: 1000,
          closeAfterKillMs: 500,
        });
      } catch (error) {
        failure = error;
      }
      assert.ok(failure, 'the command must not succeed');
      expect(failure.timedOut).toBe(true);
      const pid = Number(/grandchild (\d+)/.exec(failure.stdout)?.[1]);
      assert.ok(pid > 0, `no grandchild pid in ${failure.stdout}`);
      if (isAlive(pid)) {
        process.kill(pid, 'SIGKILL');
      }
    }
  );
});

describe('removeFixture', () => {
  const busy = () => {
    throw new Error('EBUSY: resource busy or locked, rm');
  };

  it('fails a passing test whose fixture cannot be removed', () => {
    assert.throws(() => removeFixture('dir', undefined, busy), /EBUSY/);
  });

  it('keeps the test failure when cleanup fails too', () => {
    const original = console.error;
    const logged = [];
    console.error = (message) => logged.push(message);
    try {
      removeFixture('dir', new Error('timed out'), busy);
    } finally {
      console.error = original;
    }
    expect(logged).toEqual([
      'Fixture cleanup also failed: Error: EBUSY: resource busy or locked, rm',
    ]);
  });
});
