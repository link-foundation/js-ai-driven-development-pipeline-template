// Test the installed desktop consumers, including their CommonJS/ESM boundary.
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { close, createReadStream } from 'node:fs';
import {
  readFile,
  access,
  mkdtemp,
  mkdir,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { URL } from 'node:url';
import { promisify } from 'node:util';

const require = createRequire(
  new URL('../examples/universal-app/package.json', import.meta.url)
);
const { AsarPackager } = require('app-builder-lib/out/asar/asarUtil.js');
const {
  checkFileInArchive,
} = require('app-builder-lib/out/asar/asarFileChecker.js');
const asar = require('@electron/asar');
const temp = require('temp').track();
const { createTempDir } = require('electron-winstaller/lib/temp-utils.js');
// electron-winstaller loads asar through require(), then extracts package.json.
require('electron-winstaller');
const root = await mkdtemp(join(tmpdir(), 'desktop-compat-'));
try {
  if (process.platform !== 'win32') {
    await checkHeaders(root);
  }
  const source = join(root, 'source');
  await mkdir(join(source, 'nested'), { recursive: true });
  const fixtures = new Map([
    ['package.json', Buffer.from('{"name":"desktop-compat-fixture"}')],
    ['nested/bytes.bin', Buffer.from([0, 255, 13, 10, 128])],
  ]);
  const streams = [];
  for (const [name, bytes] of fixtures) {
    const file = join(source, name);
    await writeFile(file, bytes);
    streams.push({
      path: name,
      type: 'file',
      stat: await stat(file),
      unpacked: name.endsWith('.bin'),
      streamGenerator: () => createReadStream(file),
    });
  }
  const packager = new AsarPackager({}, { resourcePath: root });
  await packager.executeElectronAsar(streams);
  for (const [name, bytes] of fixtures) {
    assert.deepEqual(asar.extractFile(packager.outFile, name), bytes);
    const metadata = await checkFileInArchive(
      packager.outFile,
      name,
      'fixture'
    );
    assert.equal(metadata.size, bytes.length);
  }
  await assert.rejects(
    checkFileInArchive(packager.outFile, 'missing', 'fixture'),
    /does not exist|corrupted/
  );
  const asyncDirectory = await createTempDir({ dir: root, prefix: 'async-' });
  await writeFile(join(asyncDirectory, 'file'), 'temporary');
  const file = await temp.open({ dir: root });
  await promisify(close)(file.fd);
  assert.deepEqual(await temp.cleanup(), { files: 1, dirs: 1 });
  await assert.rejects(access(asyncDirectory), { code: 'ENOENT' });
  await assert.rejects(access(file.path), { code: 'ENOENT' });
  const syncDirectory = temp.mkdirSync({ dir: root, prefix: 'sync-' });
  await writeFile(join(syncDirectory, 'file'), 'temporary');
  assert.deepEqual(temp.cleanupSync(), { files: 0, dirs: 1 });
  await assert.rejects(access(syncDirectory), { code: 'ENOENT' });
  console.log(
    'Desktop consumers: ASAR packed/unpacked bytes and temp cleanup passed.'
  );
} finally {
  asar.uncacheAll();
  await rm(root, { recursive: true, force: true });
}

// Use the same factory and install command as the Electron rebuild worker.
// Windows additionally needs a platform import library from the mirror.
async function checkHeaders(dir) {
  const fromRebuild = createRequire(require.resolve('@electron/rebuild'));
  const nodeGyp = fromRebuild('node-gyp');
  const tar = createRequire(fromRebuild.resolve('node-gyp'))('tar');
  const version = process.versions.node;
  const name = `node-v${version}-headers.tar.gz`;
  const file = join(dir, name);
  await mkdir(join(dir, 'headers'));
  await writeFile(join(dir, 'headers', 'node.h'), 'fixture');
  await tar.create({ cwd: dir, file, gzip: true }, ['headers/node.h']);
  const data = await readFile(file);
  const digest = createHash('sha256').update(data).digest('hex');
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(req.url);
    if (req.url.endsWith('/SHASUMS256.txt')) {
      res.end(`${digest}  ${name}\n`);
    } else {
      res.write(data.subarray(0, 20));
      res.end(data.subarray(20));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    for (const mode of ['local', 'stream']) {
      const gyp = nodeGyp();
      gyp.parseArgv([
        'node',
        'node-gyp',
        'install',
        version,
        `--dist-url=http://127.0.0.1:${server.address().port}`,
        ...(mode === 'local' ? [`--tarball=${file}`] : []),
      ]);
      gyp.devDir = join(dir, mode);
      await gyp.commands.install([version]);
      assert.equal(
        await readFile(join(gyp.devDir, version, 'node.h'), 'utf8'),
        'fixture'
      );
      assert.equal(requests.length, mode === 'local' ? 0 : 2);
    }
  } finally {
    server.close();
  }
}
