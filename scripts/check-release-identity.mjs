import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getJsRoot, parseJsRootConfig } from './js-paths.mjs';

const root = getJsRoot({ jsRoot: parseJsRootConfig() });
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const repo = process.env.GITHUB_REPOSITORY.toLowerCase();
const url = (pkg.repository?.url ?? pkg.repository ?? '')
  .toLowerCase()
  .replace(/^git\+/, '')
  .replace(/\.git$/, '');
if (
  !pkg.name ||
  url !== `https://github.com/${repo}` ||
  (pkg.name === '@link-foundation/example-package-name' &&
    repo !== 'link-foundation/js-ai-driven-development-pipeline-template')
) {
  console.error(
    'Release identity mismatch. Choose an owned npm package and matching GitHub repository.'
  );
  process.exitCode = 1;
}
