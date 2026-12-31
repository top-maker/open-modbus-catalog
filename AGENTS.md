# Public catalog conventions

<!-- topmaker-rules:begin -->
## TopMaker rules（TopMaker 通用规则）

These rules bind people and coding agents alike. Repo rules below take precedence over this part, and this file takes precedence over `CODING_STANDARDS.md`. When the task or its tooling prescribes a different integration flow (for example an integration branch), follow that flow.

### Branches and commits（分支与提交）

- The base branch is the one named first in Repo rules. Create feature branches from the base branch and merge them back into it.
- Never commit to or push `main` directly. The base branch reaches `main` only through a pull request merged with "Rebase and merge". If `main` has commits the base branch lacks, rebase the base branch onto the latest `main` first. Tidy up commits locally before opening the pull request.
- Before a change goes to `main`, review the whole diff against `main` using `CODING_STANDARDS.md` and what the originating issue or spec asked for, and resolve the findings before opening the pull request.
- Commit each complete feature with a Conventional Commits message. Do not push unless the task authorizes it.
- Once a change passes the ordinary-work checks in “Checks”, fast-forward it into the base branch locally (when that is not possible, merge the latest base branch in and rerun them), then delete the feature branch or worktree, unless a review or pull request was asked for.
- Before opening a pull request: no secrets, no unrelated dirty files, and the ordinary-work checks in “Checks” pass.

### Checks（检查时机）

This section is the only complete statement of which check runs when; `CODING_STANDARDS.md` defines what each task contains. It replaces any older wording that conflicts with it.

| When | What runs |
| --- | --- |
| Commit | the local hook runs `check` |
| Ordinary work: commit, pull request to the base branch, merge into the base branch | `check` and the tests related to the change (`mise run test <path>`); not the full tests and not `check:full` |
| Push to the base branch | no CI |
| Pull request to the base branch | CI runs `check` (guards external pull requests) |
| Before the base branch reaches `main`, before a release tag, before a production deploy or apply | `check:full` on the commit that ships |

- `check:full` is dispatched on its own, not as part of ordinary work. One passing run on a commit satisfies all three gates, so it is not run again on that commit.
- Where CI runs it (the required status check of a pull request from the base branch to `main`, or a release workflow before it publishes), that run is the run; do not repeat it by hand. Without such CI, run it locally.
- A repository without `main`, or one that deploys straight from the base branch, gates at the production deploy or apply. Test environments do not require `check:full`.
- Dispatch instructions and ticket acceptance criteria must not demand stricter checks than this section.
- A failing or timed-out `check` is never bypassed with `--no-verify`: fix the cause.
- Start checks and tests through the repository's own mise tasks. After a failure, fix it and rerun only the failed test files; a `check:full` with failed tests passes its gate on the fixed commit when the rest of that run finished and passed, whatever it did not run has been run, and `check` and the failed files pass. Where CI runs `check:full`, only a passing CI run counts.

### Tests（测试要求）

- Test the key flows and the rules that must never be broken through their real entry points, above all the failure cases; each test can name the incident it prevents. Do not test implementation details, fixed wording or a particular user's data.
- Use your own code and database for real and replace only external services; assert the specific error code, state or outgoing request, not merely that something fails.
- When adding a test for a core rule, break the code it covers once, see the test turn red, and restore it.
- Tier tests by content; `check` has no time limit: every core rule, those of security, compliance and secret handling included, has at least one test in `check`; variants, edge cases and operational features go into `check:full`. A `check` over one minute is only a prompt to see whether tests sit in the wrong tier.

### Checkouts（检出）

- A checkout has one writer at a time, and a person counts as one. A checkout that is not on the base branch or has uncommitted changes is in use: work in a separate worktree instead, and do not switch its branch or stash its changes.
- When the main checkout is on the base branch, is clean and you are its only writer, work there on a feature branch and switch back to the base branch afterwards. Also use a worktree when parallel work in the repository is requested, or when the task will occupy the checkout for a long time (long tests, waiting for a person).
- Each worktree prepares its own ignored local material (dependencies, environment files, local state). Never link mutable directories or files such as `node_modules`, `.venv`, `.env`, `.env.bak`, `.env.hash`, local state or trust records from another checkout; share only content-addressed package caches. Checks that depend on such material run in the checkout under test, not in another one.
- While more than one checkout is in use, do not use `git stash` (the stash is shared by all checkouts); park work in a WIP commit.

### Discipline（纪律）

- Aim at the spec and its acceptance criteria, and follow the repository's existing patterns; overall design quality is enforced at review time with `CODING_STANDARDS.md`, not at every step.
- Agents can run `secrets:decrypt` or `setup` to write plaintext secrets to their ignored paths and run tasks that read them; plaintext never enters the agent's context. Do not `cat`, `grep`, print, copy or quote plaintext, and do not let command output contain secret values. When checking, use tasks that compare only non-secret properties such as key names.
- Make only the requested change. Check the working tree before editing; do not refactor, reformat or clean up unrelated code, and keep unrelated changes out of commits.
- Read the nearby code, documents and scripts before editing. Code and native configuration are the source of truth for behaviour and environment parameters, and runbooks for operating procedures; a plan only states intent. When these conflict, stop and report instead of improvising commands. Confirm the target environment and its configuration before running anything.
- Never commit secrets, tokens, `.env` files or temporary debug files. If a credential is exposed, rotate it and report it at once.
- Diagnose from an observable failure, and deliver the root cause, the change and the verification you actually ran. Do not present documentation, inference or checks you did not run as verification. Keep one-off reports, logs and screenshots in a temporary location and delete them when the task ends.
- When these rules conflict with each other or with the task, stop and report; do not reconcile them yourself.
<!-- topmaker-rules:end -->

---

## Repo rules（本仓规则）

- Base branch: `develop`.

For work that spans multiple repositories, follow each affected repository's own AGENTS.md and confirm the scope and ownership of the change with the user before proceeding.

- Integrate changes into `main` through a reviewed pull request.
- Verify the manufacturer, exact model number, applicable variant, and source before adding product metadata. Share only data and assets cleared for public distribution.
- Use GitHub Issues for product requests, corrections, and public source links. Baseline Thing Models derived from public documents belong here under the MIT License. Keep private or partner-restricted models, private files, and credentials outside this repository.
- `check` (`mise run check`) is the fast core gate: the tests, catalog validation, W3C WoT validation, the Thing Model static checks of every package and a working-tree secret scan, in seconds and offline after `deps`. The commit hook `.githooks/pre-commit` runs it, and CI runs it on pull requests to `develop`. Run it after each change and before merging into `develop`.
- `check:full` (`mise run check:full`) is the release gate: `check`, then the full-history secret scan (`check:history`) and the commit format check, which requires every non-merge commit subject of `origin/main..HEAD` (else `main..HEAD`) to be a Conventional Commits header and names the missing base when neither exists. CI runs it on pull requests from `develop` to `main`; opening a pull request does not require it. Allowlist a gitleaks false positive in `.gitleaks.toml` by its fingerprint only.
- This repository is public: before pushing, scan the new commits with `gitleaks git --redact --no-banner --config .gitleaks.toml --log-opts=origin/develop..HEAD .`. When it or GitHub's push protection reports a finding, stop and report; never bypass it.
- `test` (`mise run test`) runs every test; with test file or glob arguments (`mise run test test/setup.test.mjs`) it runs only those. It removes the Git variables a running commit hook exports before any test starts, so tests that run git in a temporary directory never touch this repository.
- Use lowercase kebab-case filenames except where an external tool requires a different name.
- `deps` (`mise run deps`) runs `npm ci` from `package-lock.json` and prepares the locked uv environments of the Thing Model check script, the verification record and Thing Model skeleton commands and their tests in the shared uv cache. It is non-interactive and idempotent, reads no secrets, and writes only the ignored `node_modules/` and the content-addressed uv cache. New checkouts and worktrees run it unattended.
- `setup` (`mise run setup`) initializes a clone once, run by a person in a terminal; running it again is cheap. It has two steps, each first checked read-only and offline and skipped as present when in place: `deps`, in place when `node_modules` records the packages of `package-lock.json` and `uv sync --locked --offline --check` reports every one of those uv script environments up to date, and the hooks setting, in place when `core.hooksPath` is `.githooks` (the repository's shared Git config, so every worktree uses the tracked hooks). Both are low-risk, so a step that is not in place runs without asking (`mise run deps`, `git config core.hooksPath .githooks` when it is unset); replacing a `core.hooksPath` set to another value overwrites configuration, so it asks `[Y/n]` first (Enter accepts). This repository has no secrets. Output starts with `== <repo>: setup ==`, shows one line per step (present, done, skipped, missing or failed, with a short result), and captures each command's output, showing at most its last 20 lines only when its step fails; it ends with `<repo>: ` and the summary line, followed by the missing or failed steps. It exits non-zero when a step is missing or failed; a declined step alone exits 0. With `WS_SETUP_SUMMARY=1` stdout carries no per-step progress: a question goes to stderr prefixed `<repo>: `, and stdout holds only a failed step's unindented output tail and one final line of non-zero counts in the order ready, done, skipped, missing (a failed step counts as missing), then the missing names, a failed step named `<step> (failed)`, such as `ready 1, done 1` or `ready 1, missing 1, missing: install dependencies (failed)`, or `nothing to do`. Without a terminal on stdin it runs no step, writes nothing, and exits non-zero when a step is missing. A failed step does not stop the other. Child `mise` commands run with `MISE_TASK_RUN_AUTO_INSTALL=false`. The task never runs `mise trust`.

