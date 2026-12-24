// Initialize this clone once: `mise run setup`, run by a person in a terminal.
// Every step is checked read-only first and skipped when it is in place. Both steps here (deps and enabling unset git
// hooks) are low-risk: idempotent, writing only ignored local material or this repository's Git config, with no
// secrets, so a step that is not in place runs without asking. Replacing a core.hooksPath set to another value
// overwrites configuration, so it asks [Y/n] first (Enter accepts). A command's own output is captured and shown only
// when its step fails. Without a terminal on stdin nothing runs and nothing is written: the script reports what is
// missing and exits non-zero. A declined or failed step affects only itself; the run fails only when a step is missing
// or failed. With WS_SETUP_SUMMARY=1 (set by a caller that initializes several repositories) stdout carries no
// per-step progress, only the unindented output tail of a failed step and one final summary line such as
// `ready 1, done 1`; questions go to stderr prefixed with the repository name.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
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

// The locked uv script environments that `deps` prepares in the shared uv cache.
const UV_SCRIPTS = [
  'scripts/check-thing-models.py',
  'test/check-thing-models.test.py',
  'scripts/record-verification.py',
  'test/record-verification.test.py',
  'scripts/new-thing-model.py',
  'test/new-thing-model.test.py',
];

/** Read-only and offline: uv reports the script environment up to date with its lockfile. */
function checkUvScript(root, script, env) {
  // A read-only check: a mise shim must not install a missing uv here.
  const result = spawnSync('uv', ['sync', '--locked', '--offline', '--check', '--script', script], {
    cwd: root,
    env: { ...env, UV_PYTHON_DOWNLOADS: 'never', MISE_AUTO_INSTALL: 'false' },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error) return { ok: false, reason: `could not run uv: ${result.error.code}` };
  if (result.status !== 0) return { ok: false, reason: `the uv environment of ${script} is not up to date` };
  return { ok: true };
}

/**
 * Read-only: node_modules exists and records the same packages as package-lock.json, and every locked uv script
 * environment is up to date. Anything it cannot judge counts as not in place, so `deps` (idempotent) runs.
 */
export function checkDeps(root, env = process.env) {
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
  for (const script of UV_SCRIPTS) {
    const uv = checkUvScript(root, script, env);
    if (!uv.ok) return uv;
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
  // Replacing another value overwrites configuration, so it is confirmed; enabling an unset one is not.
  return {
    ok: false,
    reason: `core.hooksPath is ${value ? `'${value}'` : 'unset'}, not ${HOOKS_PATH}`,
    confirm: value ? `Replace core.hooksPath '${value}' with ${HOOKS_PATH}` : null,
  };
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
    fix: 'mise run deps',
    check: checkDeps,
    apply: (root, env) => runMise(root, ['run', 'deps'], env),
  },
  {
    name: 'hooks',
    title: 'enable git hooks',
    fix: `git config core.hooksPath ${HOOKS_PATH}`,
    check: checkHooks,
    apply: enableHooks,
  },
];

/**
 * The summary line: the non-zero ready, done, skipped and missing counts (a failed step counts as missing), then the
 * missing and failed step names; `nothing to do` when every count is zero.
 */
function summaryLine(results) {
  const count = status => results.filter(result => result.status === status).length;
  const parts = [['ready', count('present')], ['done', count('done')], ['skipped', count('skipped')], ['missing', count('missing') + count('failed')]]
    .filter(([, n]) => n > 0)
    .map(([label, n]) => `${label} ${n}`);
  const missing = results
    .filter(result => result.status === 'missing' || result.status === 'failed')
    .map(result => (result.status === 'failed' ? `${result.title} (failed)` : result.title));
  if (missing.length) parts.push(`missing: ${missing.join(', ')}`);
  return parts.join(', ') || 'nothing to do';
}

/** Ask one [Y/n] question on `questions` and read a line from `input`: Enter accepts, end of input declines. */
function confirm(input, questions, question) {
  return new Promise(resolveAnswer => {
    const reader = createInterface({ input, terminal: false });
    let answered = false;
    questions.write(`${question}? [Y/n] `);
    reader.once('line', line => {
      answered = true;
      reader.close();
      resolveAnswer(/^(y(es)?)?$/i.test(line.trim()));
    });
    reader.once('close', () => {
      if (answered) return;
      questions.write('\n');
      resolveAnswer(false);
    });
  });
}

/**
 * Run every step. Returns the exit code: non-zero when a step is missing or failed; a declined step alone gives 0.
 * `interactive` is true only when stdin is a terminal; otherwise nothing runs and nothing is written. A question is
 * read from `input` and written to `output`, or to `errorOutput` in summary mode.
 */
export async function runSetup({
  root = defaultRoot, output, interactive, env = process.env, input = process.stdin, errorOutput = process.stderr,
}) {
  const summary = env.WS_SETUP_SUMMARY === '1';
  const name = repositoryName(root, env);
  const line = (status, text) => { if (!summary) output.write(`  ${status.padEnd(9)}${text}\n`); };
  const summaryDetail = (status, step, reason) => {
    if (!summary) return;
    const suffix = step.fix ? ` (fix: ${step.fix})` : '';
    output.write(`${status}: ${step.title}: ${reason}${suffix}\n`);
  };
  const results = [];
  if (!summary) output.write(`== ${name}: setup ==\n`);
  for (const step of steps) {
    const check = step.check(root, env);
    if (check.ok) {
      line('present', `${step.title}: ${check.reason}`);
      results.push({ title: step.title, status: 'present', reason: check.reason });
      continue;
    }
    if (!interactive) {
      line('missing', `${step.title}: ${check.reason}`);
      summaryDetail('missing', step, check.reason);
      results.push({ title: step.title, status: 'missing', reason: check.reason });
      continue;
    }
    if (check.confirm && !(await confirm(input, summary ? errorOutput : output, summary ? `${name}: ${check.confirm}` : `  ${check.confirm}`))) {
      line('skipped', `${step.title} (declined)`);
      results.push({ title: step.title, status: 'skipped', reason: 'declined' });
      continue;
    }
    const applied = step.apply(root, env);
    if (!applied.ok) {
      line('failed', `${step.title}: ${applied.reason}`);
      summaryDetail('failed', step, applied.reason);
      const tail = applied.output ? applied.output.split('\n').slice(-TAIL_LINES) : [];
      for (const text of tail) output.write(summary ? `${text}\n` : `    ${text}\n`);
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
      summaryDetail('failed', step, reason);
      results.push({ title: step.title, status: 'failed', reason });
    }
  }

  const code = results.some(result => result.status === 'missing' || result.status === 'failed') ? 1 : 0;
  if (summary) {
    output.write(`${summaryLine(results)}\n`);
    return code;
  }
  if (!interactive) output.write('No terminal on stdin: checked only, nothing was written. Run `mise run setup` in a terminal to apply the missing steps.\n');
  output.write(`${name}: ${summaryLine(results)}\n`);
  for (const result of results.filter(result => result.status === 'missing' || result.status === 'failed')) {
    output.write(`  ${result.status.padEnd(9)}${result.title}: ${result.reason}\n`);
  }
  return code;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await runSetup({
    output: process.stdout,
    interactive: process.stdin.isTTY === true,
  });
}
