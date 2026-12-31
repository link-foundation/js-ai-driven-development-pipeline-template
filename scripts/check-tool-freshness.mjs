import { readFileSync, readdirSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export function toolPins() {
  const lock = JSON.parse(readFileSync('package-lock.json', 'utf8')).packages;
  const pins = Object.keys(lock[''].devDependencies).map((name) => [
    name,
    lock[`node_modules/${name}`].version,
  ]);
  for (const file of readdirSync('.github/workflows').filter((name) =>
    /\.ya?ml$/.test(name)
  )) {
    const workflow = readFileSync(`.github/workflows/${file}`, 'utf8');
    for (const [, version] of workflow.matchAll(
      /bun-version:\s*['"]?(\d+\.\d+\.\d+)/g
    )) {
      pins.push(['bun', version]);
    }
    for (const line of workflow.split('\n')) {
      if (
        !/\b(?:npx|npm install)\s/.test(line) ||
        line.trim().startsWith('#')
      ) {
        continue;
      }
      for (const [, name, version] of line.matchAll(
        /(?:^|\s)((?:@[\w.-]+\/)?[\w.-]+)@(\d+\.\d+\.\d+)\b/g
      )) {
        pins.push([name, version]);
      }
    }
  }
  return pins;
}

const constraints = new Map([
  [
    'browser-commander@0.8.1->0.37.2',
    'Requires Node >=26.14 and Playwright >=1.65.2. Upgrade the pinned 1.59.1 preview image and CLI together.',
  ],
  [
    'playwright@1.59.1',
    'Matches the digest-pinned browser image in example-app.yml',
  ],
]);

export async function compareTools(pins, fetchFn = fetch) {
  const results = [];
  for (const [name, version] of pins) {
    const pin = `${name}@${version}`;
    try {
      const response = await fetchFn(
        `https://registry.npmjs.org/${encodeURIComponent(name)}/latest`,
        { signal: AbortSignal.timeout(10000) }
      );
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      const data = await response.json();
      if (
        data.name !== name ||
        typeof data.version !== 'string' ||
        !/^\d+\.\d+\.\d+$/.test(data.version)
      ) {
        throw new Error('Invalid registry metadata');
      }
      if (version !== data.version) {
        const reason =
          constraints.get(`${pin}->${data.version}`) ?? constraints.get(pin);
        results.push({
          pin,
          latest: data.version,
          reason,
          status: reason ? 'constrained' : 'drift',
        });
      }
    } catch (error) {
      results.push({ pin, status: 'lookup failed', reason: error.message });
    }
  }
  return results;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  for (const result of await compareTools(toolPins())) {
    console.log(result);
    if (result.status === 'lookup failed') {
      process.exitCode = 1;
    } else if (result.status === 'drift') {
      console.log(`::warning::Update ${result.pin} to ${result.latest}`);
    }
  }
}
