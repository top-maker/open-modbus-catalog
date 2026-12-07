// Initialize this clone once: `mise run setup`, run by a person in a terminal.
// Every step is checked read-only and its result is shown before anything is
// written; a write runs only after a [y/N] confirmation. Without a terminal on
// stdin nothing is written: the script reports what is missing and exits non-zero.
// A declined or failed step affects only itself and is listed in the summary.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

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

function runMise(root, args, env) {
  // Child mise commands never auto-install tools; a missing tool is a reported failure.
  const result = spawnSync('mise', args, {
    cwd: root,
    env: { ...env, MISE_TASK_RUN_AUTO_INSTALL: 'false' },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  if (result.error) return { ok: false, reason: `cannot start mise (${result.error.code})` };
  if (result.status !== 0) return { ok: false, reason: `mise ${args.join(' ')} exited with ${result.status ?? `signal ${result.signal}`}` };
  return { ok: true };
}

const steps = [
  {
    name: 'deps',
    check: checkDeps,
    command: 'mise run deps (npm ci)',
    apply: (root, env) => runMise(root, ['run', 'deps'], env),
  },
];

/**
 * Run every step. Returns the exit code: 0 only when every step is done.
 * `interactive` is true only when stdin is a terminal; otherwise nothing is written.
 */
export async function runSetup({ root = defaultRoot, input, output, interactive, env = process.env }) {
  const prompt = interactive ? createInterface({ input, output }) : null;
  const results = [];
  output.write(interactive
    ? 'Setup: each write is shown and asked for before it runs.\n'
    : 'Setup: no terminal on stdin, so nothing is written; reporting only.\n');
  try {
    for (const step of steps) {
      const check = step.check(root);
      output.write(`\n[${step.name}] ${check.ok ? 'ok' : 'missing'}: ${check.reason}\n`);
      if (check.ok) {
        results.push({ name: step.name, status: 'done', detail: 'already in place' });
        continue;
      }
      if (!prompt) {
        results.push({ name: step.name, status: 'missing', detail: `${check.reason}; run \`mise run setup\` in a terminal` });
        continue;
      }
      // EOF on stdin (Ctrl-D) ends the question without an answer, which counts as a decline.
      const answer = await prompt.question(`[${step.name}] Run ${step.command}? [y/N] `).catch(() => '');
      if (!/^y(es)?$/i.test(answer.trim())) {
        results.push({ name: step.name, status: 'skipped', detail: 'declined' });
        continue;
      }
      const applied = step.apply(root, env);
      if (!applied.ok) {
        results.push({ name: step.name, status: 'missing', detail: `failed: ${applied.reason}` });
        continue;
      }
      const after = step.check(root);
      if (after.ok) {
        results.push({ name: step.name, status: 'done', detail: `applied; ${after.reason}` });
      } else {
        results.push({ name: step.name, status: 'missing', detail: `still not in place after ${step.command}: ${after.reason}` });
      }
    }
  } finally {
    prompt?.close();
  }

  output.write('\nSummary\n');
  for (const status of ['done', 'skipped', 'missing']) {
    const matches = results.filter(result => result.status === status);
    const label = status[0].toUpperCase() + status.slice(1);
    output.write(matches.length ? `${label}:\n${matches.map(result => `  ${result.name}: ${result.detail}\n`).join('')}` : `${label}: none\n`);
  }
  return results.every(result => result.status === 'done') ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await runSetup({
    input: process.stdin,
    output: process.stdout,
    interactive: process.stdin.isTTY === true,
  });
}
