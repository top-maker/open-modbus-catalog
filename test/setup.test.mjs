// The setup script must never write unless a person confirms it in a terminal.
// Fake `mise` and `npm` executables on PATH record what would have run; no network.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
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

/** A repository-like root with a lockfile and fake mise and npm on PATH. */
function fixture() {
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
if [ -n "$FAKE_NPM_FAIL" ]; then exit 1; fi
mkdir -p node_modules && cp package-lock.json node_modules/.package-lock.json
`);
  chmodSync(join(bin, 'mise'), 0o755);
  chmodSync(join(bin, 'npm'), 0o755);
  return { root, bin, log, env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}`, FAKE_LOG: log } };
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

/** A terminal stand-in: the answer is typed as soon as the [y/N] prompt is written. */
function terminal(answer) {
  const input = new PassThrough();
  let text = '';
  const output = new Writable({
    write(chunk, _encoding, done) {
      text += chunk;
      if (String(chunk).includes('[y/N]')) input.write(`${answer}\n`);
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

describe('setup without a terminal', () => {
  it('reports a missing step, writes nothing, and exits non-zero', () => {
    const { root, env, log } = fixture();
    const before = snapshot(root);
    const result = runScript(root, env);
    assert.equal(result.status, 1);
    assert.match(result.stdout, /\[deps\] missing: node_modules is missing/);
    assert.match(result.stdout, /Missing:\n {2}deps: node_modules is missing; run `mise run setup` in a terminal/);
    assert.equal(calls(log), '');
    assert.deepEqual(snapshot(root), before);
  });

  it('exits zero and writes nothing when every step is in place', () => {
    const { root, env, log } = fixture();
    installDeps(root);
    const before = snapshot(root);
    const result = runScript(root, env);
    assert.equal(result.status, 0);
    assert.match(result.stdout, /Done:\n {2}deps: already in place/);
    assert.equal(calls(log), '');
    assert.deepEqual(snapshot(root), before);
  });
});

describe('setup in a terminal', () => {
  it('shows the check before asking, runs deps when confirmed, and summarizes done', async () => {
    const { root, env, log } = fixture();
    const term = terminal('y');
    const code = await runSetup({ root, env, input: term.input, output: term.output, interactive: true });
    const text = term.text();
    assert.equal(code, 0);
    assert.ok(text.indexOf('[deps] missing') < text.indexOf('[y/N]'), 'check result is shown before the prompt');
    assert.match(calls(log), /^mise run deps MISE_TASK_RUN_AUTO_INSTALL=false\nnpm ci\n$/);
    assert.match(text, /Done:\n {2}deps: applied;/);
  });

  it('skips a declined step without running it, and exits non-zero', async () => {
    const { root, env, log } = fixture();
    const term = terminal('n');
    const code = await runSetup({ root, env, input: term.input, output: term.output, interactive: true });
    assert.equal(code, 1);
    assert.equal(calls(log), '');
    assert.match(term.text(), /Skipped:\n {2}deps: declined/);
  });

  it('classifies a failed deps run as missing and keeps reporting', async () => {
    const { root, env, log } = fixture();
    const term = terminal('y');
    const code = await runSetup({ root, env: { ...env, FAKE_NPM_FAIL: '1' }, input: term.input, output: term.output, interactive: true });
    assert.equal(code, 1);
    assert.match(calls(log), /npm ci/);
    assert.match(term.text(), /Missing:\n {2}deps: failed: mise run deps exited with 1/);
  });

  it('asks nothing when every step is already in place', async () => {
    const { root, env, log } = fixture();
    installDeps(root);
    const term = terminal('y');
    const code = await runSetup({ root, env, input: term.input, output: term.output, interactive: true });
    assert.equal(code, 0);
    assert.doesNotMatch(term.text(), /\[y\/N\]/);
    assert.equal(calls(log), '');
  });
});
