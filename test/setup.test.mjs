// The setup script writes only in a terminal, and only the low-risk steps that are not yet in place.
// Fake `mise`, `npm` and `uv` executables on PATH record what would have run; no network.
// Each fixture is its own Git repository, and the Git variables of a running hook are
// removed, so `git config` never reaches the real repository.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkDeps, runSetup } from '../scripts/setup.mjs';

const setupScript = fileURLToPath(new URL('../scripts/setup.mjs', import.meta.url));
const directories = [];
const lockfile = {
  name: 'fixture',
  lockfileVersion: 3,
  packages: {
    '': { name: 'fixture' },
    'node_modules/left-pad': { version: '1.3.0', integrity: 'sha512-fixture' },
  },
};

after(() => {
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});

function write(path, content) {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, content);
}

const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));

function git(root, ...args) {
  const result = spawnSync('git', args, { cwd: root, env: baseEnv, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function hooksPath(root) {
  return spawnSync('git', ['config', '--get', 'core.hooksPath'], { cwd: root, env: baseEnv, encoding: 'utf8' }).stdout.trim();
}

/** A Git repository with a lockfile and fake mise and npm on PATH; hooks are enabled unless `hooks` is false. */
function fixture({ hooks = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'setup-root-'));
  const bin = mkdtempSync(join(tmpdir(), 'setup-bin-'));
  directories.push(root, bin);
  const log = join(bin, 'calls.log');
  write(join(root, 'package.json'), '{"name":"fixture"}\n');
  write(join(root, 'package-lock.json'), JSON.stringify(lockfile, null, 2));
  write(join(root, 'scripts', 'setup.mjs'), readFileSync(setupScript));
  // mise records its own environment, then runs npm and uv for the deps task.
  write(join(bin, 'mise'), `#!/bin/sh
printf 'mise %s MISE_TASK_RUN_AUTO_INSTALL=%s\\n' "$*" "$MISE_TASK_RUN_AUTO_INSTALL" >> "$FAKE_LOG"
if [ "$1" = run ] && [ "$2" = deps ]; then npm ci && uv sync --locked; exit $?; fi
exit 0
`);
  // uv sync --check fails while FAKE_UV_OUTDATED is set and no sync has run; a sync records that it ran.
  write(join(bin, 'uv'), `#!/bin/sh
case " $* " in
  *" --check "*) printf 'uv-check %s\\n' "$*" >> "$FAKE_LOG"
    if [ -n "$FAKE_UV_OUTDATED" ] && [ ! -e "$FAKE_LOG.uv-synced" ]; then echo 'The environment is outdated' >&2; exit 1; fi
    exit 0 ;;
esac
printf 'uv %s\\n' "$*" >> "$FAKE_LOG"
touch "$FAKE_LOG.uv-synced"
`);
  // npm ci writes the installed-tree record that a real install would write; FAKE_NPM_FAIL makes it fail
  // after printing the file it names, if any.
  write(join(bin, 'npm'), `#!/bin/sh
printf 'npm %s\\n' "$*" >> "$FAKE_LOG"
echo npm-progress-noise
if [ -f "$FAKE_NPM_FAIL" ]; then cat "$FAKE_NPM_FAIL"; fi
if [ -n "$FAKE_NPM_FAIL" ]; then echo npm-error-line >&2; exit 1; fi
mkdir -p node_modules && cp package-lock.json node_modules/.package-lock.json
`);
  chmodSync(join(bin, 'mise'), 0o755);
  chmodSync(join(bin, 'npm'), 0o755);
  chmodSync(join(bin, 'uv'), 0o755);
  git(root, 'init', '--quiet');
  if (hooks) git(root, 'config', 'core.hooksPath', '.githooks');
  return { root, bin, log, env: { ...baseEnv, PATH: `${bin}${delimiter}${process.env.PATH}`, FAKE_LOG: log } };
}

function installDeps(root) {
  write(join(root, 'node_modules', '.package-lock.json'), JSON.stringify(lockfile, null, 2));
}

/** The commands that ran, read-only uv checks left out. */
function calls(log) {
  try {
    return readFileSync(log, 'utf8').replace(/^uv-check .*\n/gm, '');
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  }
}

/** Every file and directory under root with its content, to prove a run wrote nothing. */
function snapshot(directory, base = directory) {
  const entries = {};
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    const key = path.slice(base.length);
    if (entry.isDirectory()) {
      entries[key] = 'dir';
      Object.assign(entries, snapshot(path, base));
    } else {
      entries[key] = readFileSync(path, 'utf8');
    }
  }
  return entries;
}

/** A terminal stand-in on which nobody types: a run that waited for an answer would never finish. */
function terminal() {
  const input = new PassThrough();
  let text = '';
  let errors = '';
  const output = new Writable({ write(chunk, _encoding, done) { text += chunk; done(); } });
  const errorOutput = new Writable({ write(chunk, _encoding, done) { errors += chunk; done(); } });
  return { input, output, errorOutput, text: () => text, errors: () => errors };
}

async function runInTerminal(root, env, answers = null) {
  const term = terminal();
  // Answers typed at the terminal, then end of input; without them nobody types.
  if (answers !== null) term.input.end(answers);
  const code = await runSetup({ root, env, input: term.input, output: term.output, errorOutput: term.errorOutput, interactive: true });
  return { code, text: term.text(), errors: term.errors() };
}

function runScript(root, env) {
  return spawnSync(process.execPath, [join(root, 'scripts', 'setup.mjs')], {
    cwd: root,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
  });
}

describe('checkDeps', () => {
  it('reports missing node_modules', () => {
    const { root, env } = fixture();
    const result = checkDeps(root, env);
    assert.equal(result.ok, false);
    assert.match(result.reason, /node_modules is missing/);
  });

  it('accepts node_modules that records the lockfile packages and up-to-date uv environments', () => {
    const { root, env, log } = fixture();
    installDeps(root);
    assert.equal(checkDeps(root, env).ok, true);
    assert.match(readFileSync(log, 'utf8'), /^uv-check sync --locked --offline --check --script scripts\/check-thing-models.py$/m);
    assert.match(readFileSync(log, 'utf8'), /^uv-check sync --locked --offline --check --script test\/check-thing-models.test.py$/m);
    assert.match(readFileSync(log, 'utf8'), /^uv-check sync --locked --offline --check --script scripts\/record-verification.py$/m);
    assert.match(readFileSync(log, 'utf8'), /^uv-check sync --locked --offline --check --script test\/record-verification.test.py$/m);
    assert.match(readFileSync(log, 'utf8'), /^uv-check sync --locked --offline --check --script scripts\/new-thing-model.py$/m);
    assert.match(readFileSync(log, 'utf8'), /^uv-check sync --locked --offline --check --script test\/new-thing-model.test.py$/m);
  });

  it('rejects an outdated uv script environment', () => {
    const { root, env } = fixture();
    installDeps(root);
    const result = checkDeps(root, { ...env, FAKE_UV_OUTDATED: '1' });
    assert.equal(result.ok, false);
    assert.match(result.reason, /uv environment of scripts\/check-thing-models.py is not up to date/);
  });

  it('rejects a changed version and an extra package', () => {
    const { root, env } = fixture();
    installDeps(root);
    write(join(root, 'node_modules', '.package-lock.json'), JSON.stringify({
      packages: { ...lockfile.packages, 'node_modules/left-pad': { version: '1.2.0', integrity: 'sha512-fixture' } },
    }));
    assert.match(checkDeps(root, env).reason, /1 missing or changed, 0 extra/);
    write(join(root, 'node_modules', '.package-lock.json'), JSON.stringify({
      packages: { ...lockfile.packages, 'node_modules/extra': { version: '1.0.0' } },
    }));
    assert.match(checkDeps(root, env).reason, /0 missing or changed, 1 extra/);
  });

  it('writes nothing', () => {
    const { root, env } = fixture();
    installDeps(root);
    const before = snapshot(root);
    checkDeps(root, env);
    assert.deepEqual(snapshot(root), before);
  });
});

describe('setup without a terminal', () => {
  it('reports missing steps, runs none of them, writes nothing, and exits non-zero', () => {
    const { root, env, log } = fixture({ hooks: false });
    const before = snapshot(root);
    const result = runScript(root, env);
    assert.equal(result.status, 1);
    assert.equal(result.stdout.split('\n')[0], `== ${basename(root)}: setup ==`);
    assert.match(result.stdout, /^ {2}missing {2}install dependencies: node_modules is missing$/m);
    assert.match(result.stdout, /^ {2}missing {2}enable git hooks: core.hooksPath is unset, not .githooks$/m);
    assert.match(result.stdout, /No terminal on stdin: checked only, nothing was written/);
    assert.match(result.stdout, new RegExp(`^${basename(root)}: missing 2, missing: install dependencies, enable git hooks$`, 'm'));
    assert.equal(calls(log), '');
    assert.equal(hooksPath(root), '');
    assert.deepEqual(snapshot(root), before);
  });

  it('exits zero and writes nothing when every step is in place', () => {
    const { root, env, log } = fixture();
    installDeps(root);
    const before = snapshot(root);
    const result = runScript(root, env);
    assert.equal(result.status, 0);
    assert.match(result.stdout, /^ {2}present {2}install dependencies: node_modules matches package-lock.json/m);
    assert.match(result.stdout, new RegExp(`^${basename(root)}: ready 2$`, 'm'));
    assert.equal(calls(log), '');
    assert.deepEqual(snapshot(root), before);
  });

  it('prints missing details before the summary line in summary mode', () => {
    const { root, env } = fixture({ hooks: false });
    const result = runScript(root, { ...env, WS_SETUP_SUMMARY: '1' });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, [
      'missing: install dependencies: node_modules is missing (fix: mise run deps)',
      'missing: enable git hooks: core.hooksPath is unset, not .githooks (fix: git config core.hooksPath .githooks)',
      'missing 2, missing: install dependencies, enable git hooks',
      '',
    ].join('\n'));
  });
});

describe('setup in a terminal', () => {
  it('runs the low-risk steps without asking, shows no command output, and summarizes done', async () => {
    const { root, env, log } = fixture({ hooks: false });
    const { code, text, errors } = await runInTerminal(root, env);
    assert.equal(code, 0);
    assert.doesNotMatch(text + errors, /\[Y\/n\]|\[y\/N\]/, 'no step asks');
    assert.match(calls(log), /^mise run deps MISE_TASK_RUN_AUTO_INSTALL=false\nnpm ci\nuv sync --locked\n$/);
    assert.match(text, /^ {2}done {5}install dependencies: node_modules matches package-lock.json/m);
    assert.match(text, /^ {2}done {5}enable git hooks: core.hooksPath is .githooks$/m);
    assert.match(text, new RegExp(`^${basename(root)}: done 2$`, 'm'));
    assert.doesNotMatch(text, /npm-progress-noise/, 'a successful command output is not shown');
    assert.equal(hooksPath(root), '.githooks');
  });

  it('replaces another hooks path with .githooks only after a yes', async () => {
    const { root, env } = fixture({ hooks: false });
    installDeps(root);
    git(root, 'config', 'core.hooksPath', 'elsewhere');
    const { code, text } = await runInTerminal(root, env, '\n');
    assert.equal(code, 0);
    assert.match(text, /^ {2}Replace core\.hooksPath 'elsewhere' with \.githooks\? \[Y\/n\] /m);
    assert.equal(hooksPath(root), '.githooks');
  });

  it('keeps another hooks path when the replacement is declined, without failing', async () => {
    const { root, env } = fixture({ hooks: false });
    installDeps(root);
    git(root, 'config', 'core.hooksPath', 'elsewhere');
    const { code, text } = await runInTerminal(root, env, 'n\n');
    assert.equal(code, 0);
    assert.equal(hooksPath(root), 'elsewhere');
    // No terminal echoes the answer here, so the step line follows the question on the same line.
    assert.match(text, / {2}skipped {2}enable git hooks \(declined\)$/m);
    assert.match(text, new RegExp(`^${basename(root)}: ready 1, skipped 1$`, 'm'));
  });

  it('asks on stderr with the repository name in summary mode', async () => {
    const { root, env } = fixture({ hooks: false });
    installDeps(root);
    git(root, 'config', 'core.hooksPath', 'elsewhere');
    const { code, text, errors } = await runInTerminal(root, { ...env, WS_SETUP_SUMMARY: '1' }, 'n\n');
    assert.equal(code, 0);
    assert.equal(text, 'ready 1, skipped 1\n');
    assert.equal(errors, `${basename(root)}: Replace core.hooksPath 'elsewhere' with .githooks? [Y/n] `);
  });

  it('runs deps when only a uv environment is outdated', async () => {
    const { root, env, log } = fixture();
    installDeps(root);
    const { code, text } = await runInTerminal(root, { ...env, FAKE_UV_OUTDATED: '1' });
    assert.equal(code, 0);
    assert.match(calls(log), /^mise run deps/m);
    assert.match(text, /^ {2}done {5}install dependencies/m);
  });

  it('reports a failed deps run with its output tail and keeps going', async () => {
    const { root, env, log } = fixture({ hooks: false });
    const { code, text } = await runInTerminal(root, { ...env, FAKE_NPM_FAIL: '1' });
    assert.equal(code, 1);
    assert.match(calls(log), /npm ci/);
    assert.match(text, /^ {2}failed {3}install dependencies: exited with status 1$/m);
    assert.match(text, /^ {4}npm-error-line$/m, 'the failed command output is shown, indented');
    assert.match(text, /^ {2}done {5}enable git hooks/m);
    assert.match(text, new RegExp(`^${basename(root)}: done 1, missing 1, missing: install dependencies \\(failed\\)$`, 'm'));
  });

  it('runs nothing when every step is already in place', async () => {
    const { root, env, log } = fixture();
    installDeps(root);
    const before = snapshot(root);
    const { code, text } = await runInTerminal(root, env);
    assert.equal(code, 0);
    assert.match(text, /^ {2}present {2}install dependencies/m);
    assert.match(text, /^ {2}present {2}enable git hooks/m);
    assert.equal(calls(log), '');
    assert.deepEqual(snapshot(root), before);
  });
});

describe('setup in summary mode (WS_SETUP_SUMMARY=1)', () => {
  it('prints one line of ready counts when every step is in place', async () => {
    const { root, env } = fixture();
    installDeps(root);
    const { code, text, errors } = await runInTerminal(root, { ...env, WS_SETUP_SUMMARY: '1' });
    assert.equal(code, 0);
    assert.equal(text, 'ready 2\n');
    assert.equal(errors, '');
  });

  it('prints only the counts after running the low-risk steps', async () => {
    const { root, env } = fixture({ hooks: false });
    const { code, text } = await runInTerminal(root, { ...env, WS_SETUP_SUMMARY: '1' });
    assert.equal(code, 0);
    assert.equal(text, 'done 2\n');
  });

  it('shows failed detail and command output tail, at most 20 lines, before the summary line', async () => {
    const { root, env } = fixture();
    const noisy = join(root, 'noisy');
    write(noisy, `${Array.from({ length: 30 }, (_, i) => `noise-${i + 1}`).join('\n')}\n`);
    git(root, 'config', 'core.hooksPath', '.githooks');
    const { code, text } = await runInTerminal(root, { ...env, WS_SETUP_SUMMARY: '1', FAKE_NPM_FAIL: noisy });
    assert.equal(code, 1);
    const lines = text.trimEnd().split('\n');
    assert.equal(lines[0], 'failed: install dependencies: exited with status 1 (fix: mise run deps)');
    assert.equal(lines.at(-1), 'ready 1, missing 1, missing: install dependencies (failed)');
    assert.equal(lines.length, 22);
    assert.equal(lines[1], 'noise-12');
    assert.equal(lines.at(-2), 'npm-error-line');
  });
});
