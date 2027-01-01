#!/usr/bin/env node
// Only explicitly named CPU test files; no hidden failures, glob or all-suite mode.
import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), '..'));
const args = process.argv.slice(2);
if (args.length === 1 && ['--help','-h'].includes(args[0])) {
  console.log('Usage: node tools/test-node.mjs <explicit test file> [...]');
} else {
  const files = new Set();
  for (const name of args) {
    if (name.startsWith('-') || /[?*\[\]{}]/.test(name) || !/\.test\.(?:mjs|js|cjs)$/.test(name)) throw new Error(`Specify a concrete .test file, not ${name}`);
    const file = resolve(root,name);
    if (!existsSync(file) || !statSync(file).isFile()) throw new Error(`Test file not found: ${name}`);
    const actual = realpathSync(file), rel = relative(root,actual);
    if (isAbsolute(rel) || rel === '..' || rel.startsWith('../') || rel.startsWith('..\\')) throw new Error(`Test outside repository: ${name}`);
    files.add(actual);
  }
  if (!files.size) throw new Error('Specify at least one concrete test file.');
  const result = spawnSync(process.execPath, ['--test', ...files], { cwd: root, stdio: 'inherit', windowsHide: true });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
