import { globIterate, hasMagic } from 'glob';
import globParent from 'glob-parent';
import { stat } from 'node:fs/promises';
import path from 'node:path';

export function artifactSearch(input) {
  const lines = input
    .split(/\r?\n/)
    .map((line) => line.trim().replaceAll('\\', '/'))
    .filter(Boolean);
  const include = lines.filter((line) => !line.startsWith('!'));
  const expand = (pattern) => [pattern, `${pattern.replace(/\/+$/, '')}/**/*`];
  const ignore = lines
    .filter((line) => line.startsWith('!'))
    .flatMap((line) => expand(line.slice(1)));
  return {
    getSearchPaths: () =>
      include.map((pattern) =>
        path.resolve(
          hasMagic(pattern, { magicalBraces: true })
            ? globParent(pattern)
            : pattern
        )
      ),
    async glob() {
      const files = [];
      for await (const file of globIterate(include.flatMap(expand), {
        absolute: true,
        ignore,
        windowsPathsNoEscape: true,
      })) {
        if (
          path
            .relative(process.cwd(), file)
            .split(path.sep)
            .some((part) => part.startsWith('.') && part !== '..')
        ) {
          continue;
        }
        try {
          if ((await stat(file)).isFile()) {
            files.push(file);
          }
        } catch (error) {
          if (error.code !== 'ENOENT') {
            throw error;
          }
        }
      }
      return files;
    },
  };
}
