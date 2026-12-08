// Run the tests: all of them without arguments, or only the given test files or glob
// patterns (`mise run test test/setup.test.mjs`, `mise run test 'test/*.py'`).
// `*.test.mjs` files run under `node --test`, `*.test.py` files as locked uv scripts.
// Arguments resolve against the caller's directory ($MISE_ORIGINAL_CWD) when mise sets it.
// The Git variables a running commit hook exports are removed first, so a test that runs
// git in a temporary directory never reads or writes this repository.
import { spawnSync } from 'node:child_process';
import { globSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const defaults = ['test/*.test.mjs', 'test/*.test.py'];

const localVariables = spawnSync('git', ['rev-parse', '--local-env-vars'], { cwd: root, encoding: 'utf8' }).stdout ?? '';
const env = { ...process.env };
for (const name of localVariables.split('\n').filter(Boolean)) delete env[name];

const base = process.env.MISE_ORIGINAL_CWD || process.cwd();
const args = process.argv.slice(2);
const patterns = args.length ? args.map(arg => (isAbsolute(arg) ? arg : resolve(base, arg))) : defaults.map(pattern => resolve(root, pattern));
const files = [...new Set(patterns.flatMap(pattern => globSync(pattern)))].sort();
const javascript = files.filter(file => file.endsWith('.mjs'));
const python = files.filter(file => file.endsWith('.py'));
const unknown = files.filter(file => !file.endsWith('.mjs') && !file.endsWith('.py'));
if (unknown.length) {
  console.error(`test: not a test file: ${unknown.join(', ')}`);
  process.exit(1);
}
if (!files.length) {
  console.error(`test: no test files match ${args.join(' ')}`);
  process.exit(1);
}

const run = (command, commandArgs) => spawnSync(command, commandArgs, { cwd: root, env, stdio: 'inherit' }).status ?? 1;
let status = 0;
if (javascript.length) status ||= run(process.execPath, ['--test', ...javascript]);
for (const file of python) status ||= run('uv', ['run', '--locked', '--script', file]);
process.exit(status);
