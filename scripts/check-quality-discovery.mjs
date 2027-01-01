import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import eslintConfig from '../eslint.config.js';

const root = path.resolve(import.meta.dirname, '..');
const requiredPatterns = ['.worktrees', '.agent/runtime', '.agent/scratch'];

function assertCoversPatterns(label, entries) {
  for (const pattern of requiredPatterns) {
    assert(
      entries.some((entry) => entry.includes(pattern)),
      `${label} must ignore '${pattern}'`
    );
  }
}

const eslintIgnores = eslintConfig.flatMap((entry) => entry.ignores ?? []);
assertCoversPatterns('eslint.config.js ignores', eslintIgnores);

const fallowConfig = JSON.parse(await fs.readFile(path.join(root, '.fallowrc.json'), 'utf8'));
assertCoversPatterns('.fallowrc.json ignorePatterns', fallowConfig.ignorePatterns ?? []);

const prettierLines = (await fs.readFile(path.join(root, '.prettierignore'), 'utf8'))
  .split(/\r?\n/)
  .map((line) => line.trim())
  .filter((line) => line && !line.startsWith('#'));
assertCoversPatterns('.prettierignore', prettierLines);

const viteConfig = await fs.readFile(path.join(root, 'vite.config.ts'), 'utf8');
const watchIgnoredMatch = viteConfig.match(/ignored\s*:\s*\[([^\]]*)\]/s);
const testExcludeMatch = viteConfig.match(/exclude\s*:\s*\[([^\]]*)\]/s);
assert(watchIgnoredMatch, 'vite.config.ts must define server.watch.ignored');
assert(testExcludeMatch, 'vite.config.ts must define test.exclude');
assertCoversPatterns('vite.config.ts server.watch.ignored', [watchIgnoredMatch[1]]);
assertCoversPatterns('vite.config.ts test.exclude', [testExcludeMatch[1]]);

console.log('quality discovery config checks passed');
