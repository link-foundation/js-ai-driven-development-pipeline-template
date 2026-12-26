# Desktop dependency compatibility

Development and packaging use Node.js 24, as documented in CONTRIBUTING.md.
The scoped overrides in `../package.json` retain electron-builder and
electron-winstaller while removing their deprecated glob 7, inflight and
rimraf 2 dependency chains.

`@electron/asar` 4.3.1 is a released ESM implementation. app-builder-lib loads
it through a dynamic import, and electron-winstaller loads it through
`require()`, which Node 24 supports for ESM. The desktop probe
(`scripts/check-desktop-compat.mjs`) runs the actual builder's
`createPackageFromStreams` call, packed/unpacked byte reads, archive metadata
checks and the electron-winstaller import. CI also packages the application on
Linux, macOS and Windows. Remove this override when the consumers adopt a
maintained ASAR version themselves.

## Native cleanup adapter inventory

Only `temp` 0.9.4 receives the local `temp-rimraf` adapter. Its four cleanup
call sites use literal paths, callback or synchronous removal and
`maxBusyTries: 6`. The adapter maps these contracts to Node's `fs.rm` /
`fs.rmSync`, including recursive removal, missing-path success and bounded
busy-file retries. `tests/temp-cleanup.test.js` covers both APIs, literal
bracket characters, missing paths and symlink removal without deleting its
target. The desktop probe additionally runs temp's actual async file/directory
and synchronous directory cleanup implementations.

This is a narrow adapter, not a general rimraf replacement. Glob patterns and
other rimraf options are unsupported; unknown options and invalid retry counts
fail explicitly before deletion. The override is scoped to the reviewed
consumer. Remove it when temp or its consumer replaces the obsolete dependency,
and keep the refusal and filesystem tests.

Run `node --pending-deprecation --throw-deprecation scripts/check-desktop-compat.mjs`
from the repository root after installing this example, and
`node --test tests/temp-cleanup.test.js`. The deprecated-package gate
(`tests/deprecated-packages.test.js`) covers all three npm lockfiles and permits
no deprecated dependency.

Sources: [ASAR releases](https://github.com/electron/asar/releases),
[temp cleanup implementation](https://github.com/bruce/node-temp/blob/master/lib/temp.js),
[Node removal API](https://nodejs.org/docs/latest-v24.x/api/fs.html#fsrmpath-options-callback).

## Electron rebuild and node-gyp

Use Node 24.15 or later in the 24.x series for the desktop job. Rebuild
4.2.1 still requests node-gyp 12, which passes a writable Tar extractor to
the download pipeline. Tar 8 accepts an input stream instead. The scoped
node-gyp 13.2.0 override supplies that input and drains the remaining bytes
for checksum verification. Remove the override once rebuild selects a
compatible installer itself.

On Linux and macOS, `scripts/check-desktop-compat.mjs` resolves node-gyp from
rebuild and installs a small header fixture from a file and a loopback mirror.
The Windows desktop job uses the same lock and exercises packaging separately.
