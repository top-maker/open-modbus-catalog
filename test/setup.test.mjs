// The setup script must never write unless a person confirms it in a terminal.
// Fake `mise` and `npm` executables on PATH record what would have run; no network.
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
  // mise records its own environment, then runs npm for the deps task.
  write(join(bin, 'mise'), `#!/bin/sh
printf 'mise %s MISE_TASK_RUN_AUTO_INSTALL=%s\\n' "$*" "$MISE_TASK_RUN_AUTO_INSTALL" >> "$FAKE_LOG"
if [ "$1" = run ] && [ "$2" = deps ]; then exec npm ci; fi
exit 0
`);
  // npm ci writes the installed-tree record that a real install would write.
  write(join(bin, 'npm'), `#!/bin/sh
printf 'npm %s\\n' "$*" >> "$FAKE_LOG"
echo npm-progress-noise
if [ -n "$FAKE_NPM_FAIL" ]; then echo npm-error-line >&2; exit 1; fi
mkdir -p node_modules && cp package-lock.json node_modules/.package-lock.json
`);
  chmodSync(join(bin, 'mise'), 0o755);
  chmodSync(join(bin, 'npm'), 0o755);
  git(root, 'init', '--quiet');
  if (hooks) git(root, 'config', 'core.hooksPath', '.githooks');
  return { root, bin, log, env: { ...baseEnv, PATH: `${bin}${delimiter}${process.env.PATH}`, FAKE_LOG: log } };
}

function installDeps(root) {
  write(join(root, 'node_modules', '.package-lock.json'), JSON.stringify(lockfile, null, 2));
}

function calls(log) {
  try {
    return readFileSync(log, 'utf8');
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

/** A terminal stand-in: the answer is typed as soon as the [Y/n] prompt is written, and echoed with its newline. */
function terminal(answer) {
  const input = new PassThrough();
  let text = '';
  const output = new Writable({
    write(chunk, _encoding, done) {
      text += chunk;
      if (String(chunk).includes('[Y/n]')) {
        input.write(`${answer}\n`);
        text += `${answer}\n`;
      }
      done();
    },
  });
  return { input, output, text: () => text };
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
    const { root } = fixture();
    const result = checkDeps(root);
    assert.equal(result.ok, false);
    assert.match(result.reason, /node_modules is missing/);
  });

  it('accepts node_modules that records the lockfile packages', () => {
    const { root } = fixture();
    installDeps(root);
    assert.equal(checkDeps(root).ok, true);
  });

  it('rejects a changed version and an extra package', () => {
    const { root } = fixture();
    installDeps(root);
    write(join(root, 'node_modules', '.package-lock.json'), JSON.stringify({
      packages: { ...lockfile.packages, 'node_modules/left-pad': { version: '1.2.0', integrity: 'sha512-fixture' } },
    }));
    assert.match(checkDeps(root).reason, /1 missing or changed, 0 extra/);
    write(join(root, 'node_modules', '.package-lock.json'), JSON.stringify({
      packages: { ...lockfile.packages, 'node_modules/extra': { version: '1.0.0' } },
    }));
    assert.match(checkDeps(root).reason, /0 missing or changed, 1 extra/);
  });

  it('writes nothing', () => {
    const { root } = fixture();
    const before = snapshot(root);
    checkDeps(root);
    assert.deepEqual(snapshot(root), before);
  });
});

describe('the hooks step', () => {
  it('reports unset hooks without a terminal and leaves the Git config alone', () => {
    const { root, env } = fixture({ hooks: false });
    installDeps(root);
    const result = runScript(root, env);
    assert.equal(result.status, 1);
    assert.match(result.stdout, /^ {2}missing {2}enable git hooks: core.hooksPath is unset, not .githooks$/m);
    assert.equal(hooksPath(root), '');
  });

  it('sets core.hooksPath to .githooks when confirmed', async () => {
    const { root, env, log } = fixture({ hooks: false });
    installDeps(root);
    const term = terminal('');
    const code = await runSetup({ root, env, input: term.input, output: term.output, interactive: true });
    assert.equal(code, 0);
    assert.match(term.text(), /^ {2}Enable the git hooks \(core.hooksPath .githooks\)\? \[Y\/n\] $/m);
    assert.match(term.text(), /^ {2}done {5}enable git hooks: core.hooksPath is .githooks$/m);
    assert.equal(hooksPath(root), '.githooks');
    assert.equal(calls(log), '', 'enabling hooks runs no mise task');
  });

  it('keeps another hooks path when declined', async () => {
    const { root, env } = fixture({ hooks: false });
    installDeps(root);
    git(root, 'config', 'core.hooksPath', 'elsewhere');
    const term = terminal('n');
    const code = await runSetup({ root, env, input: term.input, output: term.output, interactive: true });
    assert.equal(code, 1);
    assert.match(term.text(), /^ {2}skipped {2}enable git hooks \(declined\)$/m);
    assert.equal(hooksPath(root), 'elsewhere');
  });
});

describe('setup without a terminal', () => {
  it('reports a missing step, writes nothing, and exits non-zero', () => {
    const { root, env, log } = fixture();
    const before = snapshot(root);
    const result = runScript(root, env);
    assert.equal(result.status, 1);
    assert.equal(result.stdout.split('\n')[0], `== ${basename(root)}: setup ==`);
    assert.match(result.stdout, /^ {2}missing {2}install dependencies: node_modules is missing$/m);
    assert.match(result.stdout, /No terminal on stdin: checked only, nothing was written/);
    assert.match(result.stdout, new RegExp(`^${basename(root)}: done 0, skipped 0, missing 1, failed 0$`, 'm'));
    assert.equal(calls(log), '');
    assert.deepEqual(snapshot(root), before);
  });

  it('exits zero and writes nothing when every step is in place', () => {
    const { root, env, log } = fixture();
    installDeps(root);
    const before = snapshot(root);
    const result = runScript(root, env);
    assert.equal(result.status, 0);
    assert.match(result.stdout, /^ {2}present {2}install dependencies: node_modules matches package-lock.json/m);
    assert.match(result.stdout, new RegExp(`^${basename(root)}: done 0, skipped 0, missing 0, failed 0$`, 'm'));
    assert.equal(calls(log), '');
    assert.deepEqual(snapshot(root), before);
  });
});

describe('setup in a terminal', () => {
  it('asks [Y/n], runs deps when confirmed, shows no command output, and summarizes done', async () => {
    const { root, env, log } = fixture();
    const term = terminal('y');
    const code = await runSetup({ root, env, input: term.input, output: term.output, interactive: true });
    const text = term.text();
    assert.equal(code, 0);
    assert.match(text, /^ {2}Install dependencies\? \[Y\/n\] y$/m);
    assert.match(calls(log), /^mise run deps MISE_TASK_RUN_AUTO_INSTALL=false\nnpm ci\n$/);
    assert.match(text, /^ {2}done {5}install dependencies: node_modules matches package-lock.json/m);
    assert.match(text, new RegExp(`^${basename(root)}: done 1, skipped 0, missing 0, failed 0$`, 'm'));
    assert.doesNotMatch(text, /npm-progress-noise/, 'a successful command output is not shown');
  });

  it('accepts the default when the answer is only Enter', async () => {
    const { root, env, log } = fixture();
    const term = terminal('');
    const code = await runSetup({ root, env, input: term.input, output: term.output, interactive: true });
    assert.equal(code, 0);
    assert.match(calls(log), /npm ci/);
    assert.match(term.text(), /^ {2}done {5}install dependencies/m);
  });

  // Every setup step in this repository is default-yes (none can lose data), so there is no default-no case to test.

  it('skips a declined step without running it, and exits non-zero', async () => {
    const { root, env, log } = fixture();
    const term = terminal('n');
    const code = await runSetup({ root, env, input: term.input, output: term.output, interactive: true });
    assert.equal(code, 1);
    assert.equal(calls(log), '');
    assert.match(term.text(), /^ {2}skipped {2}install dependencies \(declined\)$/m);
    assert.match(term.text(), new RegExp(`^${basename(root)}: done 0, skipped 1, missing 0, failed 0$`, 'm'));
  });

  it('classifies a failed deps run as missing and keeps reporting', async () => {
    const { root, env, log } = fixture();
    const term = terminal('y');
    const code = await runSetup({ root, env: { ...env, FAKE_NPM_FAIL: '1' }, input: term.input, output: term.output, interactive: true });
    assert.equal(code, 1);
    assert.match(calls(log), /npm ci/);
    assert.match(term.text(), /^ {2}failed {3}install dependencies: exited with status 1$/m);
    assert.match(term.text(), /^ {4}npm-error-line$/m, 'the failed command output is shown, indented');
    assert.match(term.text(), new RegExp(`^${basename(root)}: done 0, skipped 0, missing 0, failed 1$`, 'm'));
  });

  it('asks nothing when every step is already in place', async () => {
    const { root, env, log } = fixture();
    installDeps(root);
    const term = terminal('y');
    const code = await runSetup({ root, env, input: term.input, output: term.output, interactive: true });
    assert.equal(code, 0);
    assert.doesNotMatch(term.text(), /\[Y\/n\]/);
    assert.equal(calls(log), '');
  });
});
