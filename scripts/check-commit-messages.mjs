// Check that every commit subject of <base>..HEAD is a Conventional Commits header.
// Run by `mise run check:full`. Changes reach main with "Rebase and merge", so each
// commit lands on main as it is; merge commits are not carried over and are not
// checked. The base is the first argument (the pull request target), else
// origin/main, else main.
//
// Exit codes: 0 all subjects conform, 1 some do not (each is listed), 2 the base
// cannot be resolved.
import { spawnSync } from 'node:child_process';

const types = 'feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert';
const header = new RegExp(`^(?:${types})(?:\\([^()\\s]+\\))?!?: \\S`);
const defaultBases = ['origin/main', 'main'];

function git(...args) {
  return spawnSync('git', args, { encoding: 'utf8' });
}

const resolves = ref => git('rev-parse', '--verify', '--quiet', `${ref}^{commit}`).status === 0;

const candidates = process.argv.length > 2 ? process.argv.slice(2, 3) : defaultBases;
const base = candidates.find(resolves);
if (!base) {
  console.error(`commit format: base ${candidates.join(' or ')} not found; fetch it or pass the pull request target`);
  process.exit(2);
}
const log = git('log', '--no-merges', '--format=%h %s', `${base}..HEAD`);
if (log.status !== 0) {
  console.error(`commit format: git log failed: ${log.stderr.trim()}`);
  process.exit(2);
}
const bad = log.stdout.split('\n').filter(Boolean).filter(line => !header.test(line.slice(line.indexOf(' ') + 1)));
for (const line of bad) console.error(`commit format: not a Conventional Commits header: ${line}`);
if (bad.length) {
  console.error(`commit format: ${bad.length} commit(s) of ${base}..HEAD need rewording`);
  process.exit(1);
}
