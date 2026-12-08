// Initialize this clone once: `mise run setup`, run by a person in a terminal.
// Every step is checked read-only; a write runs only after a [Y/n] confirmation (Enter accepts). No step here can lose
// data, so none defaults to no. A command's own output is captured and shown only when its step fails.
// Without a terminal on stdin nothing is written: the script reports what is missing and exits non-zero.
// A declined or failed step affects only itself and is listed in the summary.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// Lines of a failed command's output shown under its step.
const TAIL_LINES = 20;

function readJson(path, missingReason) {
  try {
    return { value: JSON.parse(readFileSync(path, 'utf8')) };
  } catch (error) {
    return { reason: error.code === 'ENOENT' ? missingReason : `cannot read ${path} (${error.code ?? error.message})` };
  }
}

/** Read-only: node_modules exists and records the same packages as package-lock.json. */
export function checkDeps(root) {
  const lock = readJson(join(root, 'package-lock.json'), 'package-lock.json is missing');
  if (lock.reason) return { ok: false, reason: lock.reason };
  const installed = readJson(join(root, 'node_modules', '.package-lock.json'), 'node_modules is missing');
  if (installed.reason) return { ok: false, reason: installed.reason };
  const expected = lock.value.packages;
  const actual = installed.value.packages;
  if (!expected || !actual) return { ok: false, reason: 'a lockfile has no packages section' };
  const names = Object.keys(expected).filter(name => name !== '');
  const changed = names.filter(name => !Object.hasOwn(actual, name)
    || actual[name].version !== expected[name].version
    || actual[name].integrity !== expected[name].integrity);
  const extra = Object.keys(actual).filter(name => name !== '' && !Object.hasOwn(expected, name));
  if (changed.length || extra.length) {
    return { ok: false, reason: `node_modules differs from package-lock.json (${changed.length} missing or changed, ${extra.length} extra)` };
  }
  return { ok: true, reason: `node_modules matches package-lock.json (${names.length} packages)` };
}

/** The repository name: the parent of the common Git directory, so a linked worktree reports its main checkout's name. */
function repositoryName(root, env) {
  const result = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: root, env, encoding: 'utf8' });
  return result.status === 0 ? basename(dirname(result.stdout.trim())) : basename(root);
}

/** Stdout then stderr of a finished child, trailing blank lines dropped. */
function outputOf(result) {
  return [result.stdout, result.stderr]
    .map(text => (text ?? '').trimEnd())
    .filter(Boolean)
    .join('\n');
}

function runMise(root, args, env) {
  // Child mise commands never auto-install tools; a missing tool is a reported failure.
  const result = spawnSync('mise', args, {
    cwd: root,
    env: { ...env, MISE_TASK_RUN_AUTO_INSTALL: 'false' },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error) return { ok: false, reason: `could not start: ${result.error.code}`, output: '' };
  if (result.status !== 0) {
    return { ok: false, reason: `exited with status ${result.status ?? `signal ${result.signal}`}`, output: outputOf(result) };
  }
  return { ok: true, output: '' };
}

const HOOKS_PATH = '.githooks';

/** Read-only: the repository's shared Git config points core.hooksPath at the tracked .githooks directory. */
function checkHooks(root, env) {
  const result = spawnSync('git', ['config', '--get', 'core.hooksPath'], { cwd: root, env, encoding: 'utf8' });
  if (result.error) return { ok: false, reason: `could not run git: ${result.error.code}` };
  const value = result.status === 0 ? result.stdout.trim() : '';
  if (value === HOOKS_PATH) return { ok: true, reason: `core.hooksPath is ${HOOKS_PATH}` };
  return { ok: false, reason: `core.hooksPath is ${value ? `'${value}'` : 'unset'}, not ${HOOKS_PATH}` };
}

function enableHooks(root, env) {
  const result = spawnSync('git', ['config', 'core.hooksPath', HOOKS_PATH], { cwd: root, env, encoding: 'utf8' });
  if (result.error) return { ok: false, reason: `could not start: ${result.error.code}`, output: '' };
  if (result.status !== 0) return { ok: false, reason: `exited with status ${result.status}`, output: outputOf(result) };
  return { ok: true, output: '' };
}

const steps = [
  {
    name: 'deps',
    title: 'install dependencies',
    question: 'Install dependencies',
    check: checkDeps,
    apply: (root, env) => runMise(root, ['run', 'deps'], env),
  },
  {
    name: 'hooks',
    title: 'enable git hooks',
    question: `Enable the git hooks (core.hooksPath ${HOOKS_PATH})`,
    check: checkHooks,
    apply: enableHooks,
  },
];

/**
 * Run every step. Returns the exit code: 0 only when every step is done or present.
 * `interactive` is true only when stdin is a terminal; otherwise nothing is written.
 */
export async function runSetup({ root = defaultRoot, input, output, interactive, env = process.env }) {
  const prompt = interactive ? createInterface({ input, output }) : null;
  const name = repositoryName(root, env);
  const line = (status, text) => output.write(`  ${status.padEnd(9)}${text}\n`);
  const results = [];
  output.write(`== ${name}: setup ==\n`);
  try {
    for (const step of steps) {
      const check = step.check(root, env);
      if (check.ok) {
        line('present', `${step.title}: ${check.reason}`);
        results.push({ title: step.title, status: 'present', reason: check.reason });
        continue;
      }
      if (!prompt) {
        line('missing', `${step.title}: ${check.reason}`);
        results.push({ title: step.title, status: 'missing', reason: check.reason });
        continue;
      }
      // EOF on stdin (Ctrl-D) ends the question without an answer, which counts as a decline.
      const answer = await prompt.question(`  ${step.question}? [Y/n] `).catch(() => null);
      if (answer === null || !(answer.trim() === '' || /^y(es)?$/i.test(answer.trim()))) {
        line('skipped', `${step.title} (declined)`);
        results.push({ title: step.title, status: 'skipped', reason: 'declined' });
        continue;
      }
      const applied = step.apply(root, env);
      if (!applied.ok) {
        line('failed', `${step.title}: ${applied.reason}`);
        for (const tail of applied.output ? applied.output.split('\n').slice(-TAIL_LINES) : []) output.write(`    ${tail}\n`);
        results.push({ title: step.title, status: 'failed', reason: applied.reason });
        continue;
      }
      const after = step.check(root, env);
      if (after.ok) {
        line('done', `${step.title}: ${after.reason}`);
        results.push({ title: step.title, status: 'done', reason: after.reason });
      } else {
        const reason = `still not in place after the command: ${after.reason}`;
        line('failed', `${step.title}: ${reason}`);
        results.push({ title: step.title, status: 'failed', reason });
      }
    }
  } finally {
    prompt?.close();
  }

  const count = status => results.filter(result => result.status === status).length;
  if (!prompt) output.write('No terminal on stdin: checked only, nothing was written. Run `mise run setup` in a terminal to apply the missing steps.\n');
  output.write(`${name}: done ${count('done')}, skipped ${count('skipped')}, missing ${count('missing')}, failed ${count('failed')}\n`);
  for (const result of results.filter(result => result.status === 'missing' || result.status === 'failed')) {
    output.write(`  ${result.status.padEnd(9)}${result.title}: ${result.reason}\n`);
  }
  return results.every(result => result.status === 'done' || result.status === 'present') ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await runSetup({
    input: process.stdin,
    output: process.stdout,
    interactive: process.stdin.isTTY === true,
  });
}
