// The commit subjects of <base>..HEAD must be Conventional Commits headers.
// Each case builds a throwaway repository; Git variables of a running hook are
// removed first, so the real repository is never read or written.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/check-commit-messages.mjs', import.meta.url));
const directories = [];
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));

after(() => {
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});

function git(root, ...args) {
  const result = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: root, env, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

/** A repository whose `main` holds one commit, checked out on `develop`. */
function repository() {
  const root = mkdtempSync(join(tmpdir(), 'commit-format-'));
  directories.push(root);
  git(root, 'init', '--quiet', '--initial-branch=main');
  commit(root, 'not conventional: on main before the check');
  git(root, 'checkout', '--quiet', '-b', 'develop');
  return root;
}

let counter = 0;
function commit(root, subject) {
  counter += 1;
  writeFileSync(join(root, `file-${counter}`), `${counter}\n`);
  git(root, 'add', '.');
  git(root, 'commit', '--quiet', '-m', subject);
  return git(root, 'rev-parse', 'HEAD');
}

function check(root, args = []) {
  return spawnSync(process.execPath, [script, ...args], { cwd: root, env, encoding: 'utf8' });
}

describe('check-commit-messages', () => {
  it('passes when every subject after the base is a Conventional Commits header', () => {
    const root = repository();
    commit(root, 'feat: add a product');
    commit(root, 'fix(schema)!: reject an empty model number');
    const result = check(root, ['main']);
    assert.equal(result.status, 0, result.stderr);
  });

  it('lists each subject that is not a header and exits 1', () => {
    const root = repository();
    commit(root, 'feat: add a product');
    const bad = commit(root, 'Add another product');
    const result = check(root, ['main']);
    assert.equal(result.status, 1);
    assert.match(result.stderr, new RegExp(`not a Conventional Commits header: ${bad.slice(0, 7)}\\w* Add another product`));
    assert.doesNotMatch(result.stderr, /on main before the check/, 'commits of the base are not checked');
  });

  it('skips merge commits', () => {
    const root = repository();
    git(root, 'checkout', '--quiet', '-b', 'topic');
    commit(root, 'docs: describe a field');
    git(root, 'checkout', '--quiet', 'develop');
    commit(root, 'feat: add a product');
    git(root, '-c', 'core.editor=true', 'merge', '--no-ff', '--quiet', '-m', "Merge branch 'topic'", 'topic');
    assert.equal(check(root, ['main']).status, 0);
  });

  it('defaults the base to main when origin/main is absent', () => {
    const root = repository();
    commit(root, 'Bad subject');
    const result = check(root);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Bad subject/);
    assert.match(result.stderr, /main\.\.HEAD/);
  });

  it('exits 2 when the base cannot be resolved', () => {
    const root = repository();
    const result = check(root, ['origin/nowhere']);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /base origin\/nowhere not found/);
  });
});
