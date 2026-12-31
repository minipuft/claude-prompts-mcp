# Contributing to Claude Prompts

Thank you for contributing to the Claude Prompts MCP server. This guide covers everything from your first PR to advanced contribution workflows.

## Quick Start

```bash
# 1. Fork and clone
git clone https://github.com/<your-fork>/claude-prompts.git
cd claude-prompts-mcp/server

# 2. Install (hooks auto-configure via Husky)
npm install

# 3. Build and verify
npm run build && npm test

# 4. Create a branch
git checkout -b feat/my-change

# 5. Make changes, then commit with conventional format
git add <files>
git commit -m "feat(server): add new capability"
```

> [!TIP]
> First time? Start with a docs fix or a small bug. The hooks will lint, format, and typecheck your staged files automatically.

### Working in a second worktree

Step 2 above wires the git hooks, and it wires them **per worktree**. `core.hooksPath` is the
relative path `.husky/_`, which husky generates and self-ignores, so `git worktree add` produces a
worktree where that path does not resolve — and git skips every hook silently, with no warning and
no failing exit code. Commits and pushes from there run no local validation at all.

Create additional worktrees with the bootstrap script, which adds the worktree, wires husky inside
it, links every installed `node_modules` tree (the root, `server/`, and `cli/` when it has one),
and then verifies the hooks are executable before reporting success:

```bash
npm run worktree:create -- ../claude-prompts-mcp-featurex feat/my-change --from origin/main
```

To repair a worktree that already exists, run husky from inside it:

```bash
npx --prefix /path/to/main-worktree husky
```

`npm run validate:git-hooks-active` reports which case you are in. It is part of `validate:all`,
and it passes without inspecting anything outside a linked worktree, so CI and plain clones are
unaffected.

Do not create the second worktree with Claude Code's `--worktree` flag or `EnterWorktree`:
anthropics/claude-code#72714 writes an absolutized `core.hooksPath` into the shared `.git/config`,
which disables hooks in every worktree, including the main one. Plain `git worktree add` is unsafe
for the reason above. Note also that the bootstrap script links `node_modules` by symlink, so
`npm ci` or an install from a branch that changed `package-lock.json` writes **through** the link
and mutates every worktree's dependency tree at once; a dependency change needs a worktree with a
real install.

## Development Environment

| Surface / requirement                | Version                    | Notes                                            |
| ------------------------------------ | -------------------------- | ------------------------------------------------ |
| **MCP server and desktop extension** | Node.js >=22.13.0          | CI tests the minimum and Node 24                 |
| **Standalone CPM CLI runtime**       | Node.js >=18.18.0          | Separate self-contained compatibility surface    |
| **Local development and publishing** | Node.js 24                 | `.node-version` is the repository pin            |
| **npm**                              | Bundled with Node          | Run `npm ci` inside `server/`                    |
| **Python tooling**                   | See `requirements-dev.txt` | `npm run setup:python` installs the pins CI uses |
| **Git**                              | Any recent                 | Required for Husky hooks                         |

The server uses `node:sqlite` without an experimental flag, which sets its runtime floor. Use Node 24 for repository development so local builds match the publish workflows — every CI job except the test matrix now reads the same `.node-version`, and the matrix is the only place 22.13.0 appears.

Install with `npm ci`, not `npm install`: `ci` reproduces `package-lock.json` exactly, and a tree that has drifted from the lockfile makes every local `validate:*` result describe a toolchain CI will not use. `npm run validate:lockfile-sync` reports that drift by name and runs inside `validate:all`. `npm run setup:python` does the same job for Ruff, Pyrefly, Pytest, and PyYAML, whose pins live in `requirements-dev.txt` — the same file CI installs from.

<details>
<summary><strong>Repo Structure</strong></summary>

```
repo/
├── server/
│   ├── src/            # TypeScript sources
│   ├── dist/           # Compiled runtime (SSOT for behavior)
│   ├── prompts/        # Prompt registry and markdown templates
│   ├── resources/      # Gates, frameworks, styles
│   ├── config.json     # Runtime configuration
│   └── package.json    # Scripts + dependencies
├── docs/               # Canonical documentation (Diataxis)
├── plans/              # Living migration plans + guardrails
├── AGENTS.md           # Generated from CLAUDE.md + .claude/rules (do not edit)
└── CONTRIBUTING.md     # This file
```

</details>

<details>
<summary><strong>Available Scripts</strong> (run inside <code>server/</code>)</summary>

| Command                                     | Description                                                                     |
| ------------------------------------------- | ------------------------------------------------------------------------------- |
| `npm run build`                             | esbuild bundle to `dist/index.js`                                               |
| `npm run typecheck`                         | Strict TypeScript checks without emit                                           |
| `npm run lint` / `lint:fix`                 | ESLint validation + autofix                                                     |
| `npm run lint:ratchet`                      | Fail if ESLint violations increased, or decreased without lowering the baseline |
| `npm run validate:format`                   | Prettier check on every tracked JSON/MD/YAML (repo + server)                    |
| `npm run validate:all`                      | Full validation suite (deps + architecture)                                     |
| `npm run validate:arch`                     | Dependency Cruiser architecture rules                                           |
| `npm test`                                  | Unit suite only (see `test:integration`)                                        |
| `npm run test:integration`                  | Integration tests only                                                          |
| `npm run test:coverage`                     | Coverage report (target: >80%)                                                  |
| `npm run generate:contracts`                | Regenerate MCP schemas from contracts                                           |
| `npm run generate:retirements-doc`          | Regenerate the upgrade page and the runtime projection from the ledger          |
| `npm run validate:retirements`              | Check the retirement ledger against its refusals, tests, docs and page          |
| `npm run start:stdio` / `start:development` | STDIO / Streamable HTTP for manual testing                                      |

`test:unit` and `test:coverage` run every unit file through one Jest worker
(`-w 1`), recycled when its heap passes 1,024 MB (the idle memory limit set in
the script), because heap retained across files adds up: in one process it outgrew V8's
default old-space ceiling on machines with less than about 14 GB of memory
(2,240 MB measured on a 12 GB box), where the run aborted with
`JavaScript heap out of memory` and exit 134. The recycled worker keeps the
heap bounded, so no script raises the ceiling.

Measured 2026-10-04 on the 12 GB box, full unit suite (336 files, 6,012 passed,
1 skipped in every run), peak resident set from `/usr/bin/time -v`:

| Script          | Runner                                 | Wall time | Peak resident set |
| --------------- | -------------------------------------- | --------- | ----------------- |
| `test:unit`     | one process, 4,096 MB ceiling (before) | 2:02      | 2,836 MB          |
| `test:unit`     | one recycled worker (now)              | 1:41      | 1,295 MB          |
| `test:coverage` | one process, 4,096 MB ceiling (before) | 2:41      | 3,588 MB          |
| `test:coverage` | one recycled worker (now)              | 2:06      | 1,419 MB          |

The coverage run still meets the floors in `jest.config.cjs`
(`coverageThreshold`): 62.56 percent of statements against 35. CI calls both
scripts by name (`test:ci` and `test:coverage` in `ci.yml`) and passes no heap
flag of its own. _As of 2026-10-04 · measured peaks above · flips when a
recycled run exits 134 or its wall time passes the single-process run._

What is retained was measured on 2026-09-29 (335 files): the heap left after
each file, with a garbage collection forced between files, climbs from 41 MB
to 2,096 MB, about 6 MB per file, and drops by more than 1 MB after only 8
files. The largest steps are the files that import the largest module graphs
(the composition root in `tests/unit/runtime/`, 44 to 80 MB each; the ESLint
rule tests, 61 MB), and a file that only imports `Application` keeps 89 of the
97 MB the full shutdown-order test keeps. So each file's loaded modules stay
resident under Jest's ESM runtime; no single file leaks a server, database or
timer that a teardown could free. The recycled worker bounds that growth
rather than removing it. _As of 2026-09-29 · measured 2,096 MB retained heap
in one process · flips when a per-file retention fix lands._

</details>

## Documentation Standards

Root-level `README.md` is governed by the [README Charter](docs/portfolio/readme-charter.md) — audience, voice rules, line budgets, Diátaxis section markers, and forbidden-word list. README PRs run `npm run validate:readme`; CI runs the same check on every route that can change `README.md`, so the PR template carries no README section.

Docs under `docs/` follow the Diátaxis split documented in [docs/README.md](docs/README.md): tutorials (learning), how-to (problem-solving), reference (lookup), concepts (understanding).

### Project guidance projection (AGENTS.md)

`AGENTS.md` at the repo root is generated, not authored. `npm run guidance:sync` (root `package.json`) renders it from `CLAUDE.md` plus `.claude/rules/*.md`; `npm run guidance:check` and CI's `validate:agent-guidance` fail when the committed file is stale. Edit the sources and regenerate; do not edit `AGENTS.md` by hand.

It is a compact semantic projection, not a concatenation: the handbook sections listed in `PROJECTED_HANDBOOK_SECTIONS` (`scripts/sync-project-guidance.js`) plus one dispatch entry per scoped rule, under a 32 KiB ceiling (`MAX_PROJECT_GUIDANCE_BYTES`). The ceiling and the dispatch entries exist because clients differ in what they load natively:

| Client      | Loads natively                                                  |
| ----------- | --------------------------------------------------------------- |
| Claude Code | `CLAUDE.md` plus `.claude/rules/*.md` with `paths:` frontmatter |
| Codex       | Hierarchical `AGENTS.md`; no per-path rule activation           |
| OpenCode    | `AGENTS.md` or `CLAUDE.md`, plus files named in `instructions`  |

The [pre-commit hook](#git-hooks) renders the file from the Git index rather than the working tree, so a partially staged source cannot leak unstaged text into the commit.

## How to Contribute

### Contribution Types

Choose the path that matches your change:

| I want to...                  | Path                                                 | Key docs                                                        |
| ----------------------------- | ---------------------------------------------------- | --------------------------------------------------------------- |
| Fix a bug or add a feature    | [Code changes](#code-changes)                        | [Architecture](docs/architecture/overview.md)                   |
| Create or edit a prompt/chain | [Prompt contributions](#prompt--chain-contributions) | [Build Your First Prompt](docs/tutorials/build-first-prompt.md) |
| Add or modify a quality gate  | [Gate contributions](#gate-contributions)            | [Gates Guide](docs/guides/gates.md)                             |
| Add or modify a framework     | [Framework contributions](#framework-contributions)  | [Frameworks Guide](docs/guides/frameworks.md)                   |
| Improve documentation         | [Documentation](#documentation)                      | [Docs Index](docs/README.md)                                    |

### Code Changes

1. Read [Architecture Overview](docs/architecture/overview.md) for the pipeline, transports, and runtime model.
2. Identify the correct domain from the ownership matrix in `CLAUDE.md` -- stages are thin orchestration, domain logic lives in services.
3. Make focused, reversible changes. Respect the guardrails in `CLAUDE.md` (`AGENTS.md` is generated from it; see [Project guidance projection](#project-guidance-projection-agentsmd)).
4. Keep STDIO and Streamable HTTP behavior in parity.
5. Register new modules through the `Application` orchestrator (`server/src/runtime/`).

> [!IMPORTANT]
> **TypeScript strict mode** is enforced. Prefer dependency injection for custom services, but use library globals directly (e.g., `trace.getTracer()`) when the library provides its own accessor.

### Prompt & Chain Contributions

Files under `server/resources/prompts/` are the shipped bundle, so a change to them reaches users through a pull request like any other file. Write it with `resource_manager` or by hand: the server records a version for a file edited on disk, and lists a file it cannot load under **Refused files** in `system_control status` and the change log, while the previous definition keeps serving.

- **Create/update/delete**: Use `resource_manager` with `resource_type:"prompt"`
- **Schema**: Follow [Prompt YAML Schema](docs/reference/prompt-yaml-schema.md)
- **Chains**: See [Chains Lifecycle](docs/concepts/chains-lifecycle.md) and [Chain Schema](docs/reference/chain-schema.md)
- **Test**: Execute via `prompt_engine` and include output in your PR

### Gate Contributions

- Add gate definitions under `server/resources/gates/{id}/gate.yaml`
- Follow [Gate Configuration](docs/reference/gate-configuration.md) for schema
- See [Quality Gates](docs/concepts/quality-gates.md) for precedence and verification types
- Update [Gates Guide](docs/guides/gates.md) when behavior changes

### Framework Contributions

- Add framework definitions under `server/resources/frameworks/{id}/`
- Follow the structure: `framework.yaml` (its system prompt goes inline as `systemPromptGuidance`) + `phases.yaml` + optional `judge-prompt.md`
- See [Frameworks Guide](docs/guides/frameworks.md) for configuration

### Documentation

All docs live under `docs/` organized by [Diataxis](https://diataxis.fr/) intent:

| Quadrant  | Directory         | For                           |
| --------- | ----------------- | ----------------------------- |
| Tutorials | `docs/tutorials/` | Learning by doing             |
| How-to    | `docs/guides/`    | Solving specific problems     |
| Reference | `docs/reference/` | Looking up syntax/API details |
| Concepts  | `docs/concepts/`  | Understanding how things work |

- Update docs **in the same changeset** as code -- no deferred TODOs.
- Verify references against `server/dist/**` for behavioral accuracy.
- Describe what the product does today. A planned change, a default that is meant to change, or
  anything else promised for the future is written in a plan under `plans/`, never in a doc;
  `validate:retirements` fails that wording in user-facing and architecture docs and in the
  strings the product shows.
- Consult [Docs Index](docs/README.md) before creating new files.

### Retiring a Spelling

A spelling the product stops accepting (an environment variable, a config key, a resource field, a
command operator) is refused, never accepted with a note: it is either accepted or refused. Retiring
one is a breaking change and ships in a major release. The steps:

1. Add one entry to `server/tooling/contracts/registries/retirements.json`: the retired spelling,
   what replaces it, `refusedIn` (the release that begins the refusal), `forgetAfter` (the date
   after which the refusal itself is deleted) and a `docPattern` no user-facing text may match, or
   `null` with a `docPatternReason`.
2. Run `npm run generate:retirements-doc`, then make the boundary that read the spelling refuse
   it, composing its message from the entry's member of the generated projection
   (`server/src/shared/utils/_generated/retirement-notices.ts`): import the module as a namespace
   and read `<namespace>.<idInCamelCase>`, so the replacement is written once and each bundle
   carries only the entries it reads.
3. Add a driver for the id to `DRIVERS` in
   `server/tests/unit/retirements/retirement-refusals.test.ts`; it feeds the old spelling to the
   real boundary and reads the refusal.
4. Delete the code path that accepted the spelling and every mention of it in docs and shipped
   text. Guides describe the current form only.
5. Run `npm run generate:retirements-doc` again if the entry changed, and commit
   `docs/reference/upgrading.md`, the one page where a user reads the old name, and
   `server/src/shared/utils/_generated/retirement-notices.ts`, the projection the product reads.

A refusal that cannot read the projection, because it lives in a shipped resource script or a
hook, is declared on its entry instead: `refusalSites` lists each tracked file that holds the
refusal and a `marker`, one line of text the file holds there. Such an entry gets no projection
member, so its message writes the `refusedIn` release itself and its driver checks that it does.
The gate fails a declared file that is not tracked or no longer holds its marker, and
`retirements:list` prints the declared files as the entry's sites.

`npm run validate:retirements` (inside `validate:all`) fails an entry with no refusal site or no
driver, a read of the projection naming no entry, a user-facing line matching a `docPattern`, and
an upgrade page or projection that differs from what the ledger renders. It also fails wording
that describes a form as old yet accepted, in user-facing text and in the strings `server/src`,
`cli/src` and `hooks/` show, and wording that promises a future change in user-facing text, in
those same strings, and in architecture docs. The phrases, and the few dated exemptions for words
that name something other than a spelling of this product, are data in
`server/scripts/retirement-wording.json`, and an exemption whose line is gone fails too. `npm run retirements:list` prints each entry with its dates and its refusal
sites.

**How long a refusal lasts.** `forgetAfter` defaults to six months after the release that begins
the refusal; each entry carries its own date, so a different lifetime is that entry's own choice.
From that date every validation run prints a warning naming the entry, and the pull-request step
`scripts/warn-retirement-expiry.mjs` in `ci.yml` annotates the pull request. The warning never
fails a change. The first major release cut after the date fails `validate:retirements` until the
entry is forgotten.

**Forgetting.** Delete the entry, its refusal site and its driver in one commit, and regenerate the
page. The old spelling is then unknown input and gets what any unknown input gets.

## Commit Conventions

This project uses [Conventional Commits](https://www.conventionalcommits.org/) enforced by CI.

### Format

```
<type>(<scope>): <description>

[optional body]

[optional footer]
```

### Types

| Type       | When                                    |
| ---------- | --------------------------------------- |
| `feat`     | New feature or capability               |
| `fix`      | Bug fix                                 |
| `refactor` | Code restructuring (no behavior change) |
| `chore`    | Maintenance, deps, configs              |
| `docs`     | Documentation only                      |
| `test`     | Adding or updating tests                |
| `ci`       | CI/CD workflow changes                  |
| `perf`     | Performance improvement                 |

### Scopes

Use these project-specific scopes:

`server` `cli` `runtime` `pipeline` `gates` `frameworks` `prompts` `chains` `styles` `scripts` `hooks` `resources` `mcp-tools` `contracts` `parsers` `ci` `deps` `config` `logging` `metrics` `docs` `tests` `semantic` `execution`

### Examples

```bash
git commit -m "feat(gates): add shell verification timeout option"
git commit -m "fix(pipeline): correct framework authority resolution order"
git commit -m "docs(guides): update injection control frequency table"
git commit -m "refactor(runtime): extract module initialization to dedicated service"
```

### Breaking Changes

Add `!` after the type/scope (e.g. `feat(mcp-tools)!: redesign resource_manager schema`) **and** a
`BREAKING CHANGE:` footer. Release Please reads either one to cut a major.

**A change is breaking only if it alters the declared public API.** That surface is defined in
`CLAUDE.md` § Public API Contract — the MCP tool surface, the CLI commands, the resource formats,
the Python hook contract, and the symbolic command language. Internal TypeScript exports, package
manifest fields, `src/` layout and build tooling are explicitly outside it.

This distinction is the difference between a version number that means something and one that
climbs on every refactor. When unsure, ask: **can a user observe this without reading our source?**
If not, it is not breaking.

| Change                                          | Breaking?                                  |
| ----------------------------------------------- | ------------------------------------------ |
| Rename a `prompt_engine` parameter              | **Yes** — MCP tool surface                 |
| Remove a `cpm` flag                             | **Yes** — CLI surface                      |
| Change the gate YAML schema                     | **Yes** — resource format                  |
| Restructure `src/` layers, rewrite imports      | No — internal                              |
| Drop `types` / `src` from the published package | No — packaging, no library API is declared |
| Add a validation script or CI job               | No                                         |

## Testing

### Decision Matrix

Run validations that match what you changed:

| I changed...               | Run this                                                                                            | Required? |
| -------------------------- | --------------------------------------------------------------------------------------------------- | --------- |
| Server source code         | Run the checks that observe the change and the pre-push commands below                              | Yes       |
| Pipeline stages            | Run affected stage tests and smoke test both transports                                             | Yes       |
| MCP tool schemas/contracts | `npm run generate:contracts && npm run validate:contracts && npm run validate:tool-parameter-reads` | Yes       |
| A prompt or chain template | Execute via `prompt_engine`, describe results in PR                                                 | Yes       |
| A gate definition          | Execute via `resource_manager`, verify gate triggers                                                | Yes       |
| Transport/runtime behavior | Smoke test BOTH: `start:stdio` and `start:development`                                              | Yes       |
| Documentation only         | Verify references against `server/dist/**`                                                          | Yes       |
| Dependencies               | `npm audit` + full test suite                                                                       | Yes       |

Hosted validation selects work by impact. A draft needing full coverage defers those checks
and reports a failing `Test Suite` until marked ready. Reopening or updating a ready PR
rechecks its cumulative diff. Batch related changes and plan notes before pushing.

| Push contents                                                                             | Hosted/local route                                                               |
| ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Canonical docs/plan Markdown only                                                         | Text hygiene and formatting; protected CI job names still report success/failure |
| Python files under `hooks/` plus optional docs                                            | Python validation plus text hygiene                                              |
| Source, tests, dependency files, workflows, configuration, mixed, empty, or unknown paths | Full validation, CLI, build, and Node test matrix                                |

The canonical routing rules live in `scripts/classify-validation-scope.js`. Do not add
a competing path list to a hook or required workflow.

### Before pushing

Run the affected check while developing. From `server/`, run these additional checks on the candidate before publishing it for review.

```bash
npm run typecheck && npm run lint:ratchet && npm run typecheck:tests:ratchet && npm run validate:all
```

`typecheck:tests:ratchet` is not optional. `tsconfig.json` excludes `tests/`, so `npm run typecheck`
cannot see the call sites a signature change breaks, and Jest compiles per file without checking the
project. A test file can pass both while carrying type errors.

CI owns the unit, integration and end-to-end suites. Run `npm run test:all` locally to reproduce
a CI failure or when there will be no PR. A merge can reuse complete CI evidence for the same
tree and base. Unverified changes on `main` still get the selected checks.

### Adding or editing a validation script

Two gates read **every** script in the repo, so no check scoped to the file you edited will see
them. Run both when you add a `server/scripts/validate-*` or root `scripts/*` entry, when you add or
remove an export, or when you add a file's first import:

```bash
node scripts/validate-suite-membership.js   # ~0.1s -- every validator declares what it touches
node scripts/knip-ratchet.js check          # ~1min -- unused exports, files, types
```

`validate:suite-membership` fails until the new script has a `SUITE` entry declaring its substrate
(`io`, `reads`, `spawn`, `converse`, ...). The detector re-derives those textually from the source
and strips comments and regex literals but **not strings** -- so a signal token inside a self-test
fixture string counts. Declare it on the SUITE entry with a comment rather than rewriting the source
to hide it; `validate:contributing`'s entry is the precedent.

A new validator also belongs in `validate:all`, which CI runs whole. A step added to a hook that CI
does not run breaks the gate contract described above.

Two more things a new validator owes its readers:

- **A self-test that fires on the defect that motivated it.** Verify both directions -- restore the
  pre-fix content and show the gate exits non-zero, then show it passes on the finished tree. A gate
  that cannot catch its own motivating instance is not a gate.
- **Its blind spots, stated in its own header.** A narrow gate with a documented blind spot is worth
  more than a broad one with silent false negatives. If it exempts a symbol by name, make it fail
  closed when that symbol disappears -- otherwise a rename widens the exemption to everything.

## Issues & Pull Requests

### Opening an Issue

Use the [issue templates](https://github.com/minipuft/claude-prompts-mcp/issues/new/choose) -- they provide structured forms for bug reports and feature requests. Check [Troubleshooting](docs/guides/troubleshooting.md) before filing a bug.

### Pull Request Process

A [PR template](.github/pull_request_template.md) auto-fills when you open a PR. Generate it
pre-filled from your branch instead of typing into it -- the session that did the work should
**edit** the reader's artifact, not author it from inside its own reasoning:

```bash
TITLE="feat(scope): outcome"
npm run pr:body -- --out /tmp/pr-body.md              # skeleton: commit subjects, plan link, open rows, largest diffs
$EDITOR /tmp/pr-body.md                               # fill every ___ and empty table cell
npm run pr:check -- --body-file /tmp/pr-body.md --title "$TITLE"
gh pr create --title "$TITLE" --body-file /tmp/pr-body.md
```

**Note**: `gh pr create --body "..."` BYPASSES the template silently. Use `--body-file`.

**`pr:check` is the whole gate, not half of it.** The `PR Conventions` workflow's gating steps on
a non-bot PR are three positive controls, the body check, the squash-message check, and
`commitlint` on the title -- and `pr:check` runs every one of them locally, from the repo root, in
about a second. Run it before `gh pr create`; a green run means that workflow will be green too.

One step warns and never fails: `scripts/warn-contract-lag.mjs` compares `.delivery-contract.json`
`templateVersion` with the latest repository-standards release and, when the contract is behind
AND that release changed the delivery-contract template, annotates the pull request with both
versions; a release that leaves the template alone stays quiet. It is about the repository, not the change under
review, and only a separate adoption pull request clears it, so do not fix it inside an unrelated
PR. `pr:check` lists it in `ADVISORY_CI_STEPS` instead of running it, and the parity test fails if
an unmirrored workflow step is missing from that list or lacks `continue-on-error: true`.

A second warning step, `scripts/warn-retirement-expiry.mjs` in `ci.yml`, annotates a pull request
when a retired spelling's refusal is past its `forgetAfter` date; see
[Retiring a Spelling](#retiring-a-spelling).

**The squash-message check reads the commit the merge will write, not the body you wrote.**
GitHub re-flows the PR body at 72 columns when it writes the squash commit, and release-please
parses that re-flowed text. A commit the parser rejects is left out of the release silently: no
changelog line, no version bump, no BREAKING CHANGE note, only a debug-log line. A long line that
re-flows into one starting `name(` and closing its parenthesis on the next line is enough; on
2026-10-19 that dropped #501 (a breaking change) and #503 from a release although both bodies passed
every other check. `scripts/validate-squash-message.mjs` rebuilds the squash message, parses it with
the parser release-please bundles (vendored at `scripts/vendor/conventional-commits-parser.cjs`), and
on a refusal names the squash line, the body line it came from, and the fix: put the example call on
one line inside a fenced code block, reword the line, or add a `BEGIN_COMMIT_OVERRIDE` block, which
replaces the squash message for release-please. Release-please splits the body on that marker
wherever it appears, backticks included, so a PR body that only mentions it in prose is read as a
malformed override block and refused.

That completeness is enforced, not promised. `scripts/pr-check.mjs` names each workflow step it
mirrors and `server/tests/unit/scripts/pr-check-ci-parity.test.ts` reads the workflow file and
fails when the two sets diverge, so a new gating step added to CI breaks the suite until the
local mirror catches up. The title is judged separately from the body, so `pr:check` runs both.

**These scripts are installed, not written here.** `scripts/pr-check.mjs`, `scripts/pr-body.mjs`,
`scripts/validate-pr-body.mjs`, `scripts/validate-squash-message.mjs`, `scripts/warn-contract-lag.mjs`,
`scripts/vendor/conventional-commits-parser.cjs`, `scripts/adr.mjs`,
`scripts/validate-github-action-pins.mjs`, `scripts/validate-required-contexts.mjs`,
`scripts/validate-lockfile-sync.mjs`, `scripts/validate-git-hooks-active.mjs`,
`scripts/create-worktree.mjs`, `scripts/merge-unreleased-changelog.mjs`, `scripts/plan-rows.mjs`,
`scripts/validate-plan-rows.mjs`, `commitlint.rules.mjs`,
`.husky/commit-msg` and `.github/workflows/pr-conventions.yml` are managed copies of the fleet delivery contract
(`minipuft/repository-standards`), at the version `.delivery-contract.json` records; this
repository stays on the latest version. Change them upstream, never in place:
`npm run validate:delivery-contract` (inside `validate:all`) fails on any byte of drift. When
Renovate bumps the `@minipuft/repository-standards-validation` pin, that check fails on the bump's
own pull request until the managed files follow it: on that branch, with no uncommitted change to
a managed file (`update` refuses to overwrite one; other edits may stay uncommitted), run
`npx --no -- delivery-contract update --repo ..` from `server/`, review the diff, and commit it
beside the bump. `commitlint.config.mjs` (the scope list), the PR template and the ADR template are
seeded, not managed: they are this repository's own and are edited here.

The `PR Conventions` workflow is a **required** context on every non-bot PR;
bot PRs (renovate, release-please) are exempt from the authored-body checks because their bodies
are machine-owned. The body check fails on surviving `___` placeholders, unfilled verification
rows, a non-finalized `Plan:` footer, and a `Decision: ADR-NNNN` trailer naming an ADR that has no
file under `docs/adr/`. CI also auto-comments a validation summary and the
changed-file list -- never maintain those by hand.

**The body is a two-register document.** Reader voice above the fold (the 400-word budget counts
only this -- fenced blocks, tables, and `<details>` content are exempt); below it, an optional
collapsed appendix:

```markdown
<details><summary>Appendix -- session archive (not review material)</summary>
 ... deviation-log excerpts, captured drive transcripts, extended verification ...
</details>
```

Because the squash commit carries the PR body, the appendix lands **greppable in main's history**
-- it replaces the per-commit bodies squash discards. `npm run pr:body` seeds it from your
implementation-notes' `## Deviations`. Commit bodies are therefore ephemeral working notes: keep
them one-concern and short (commitlint warns past 1,500 characters).

**Plan footer contract.** A PR executing a plan ends its body with exactly one line --
`` Plan: `plans/<path>.md` `` -- and mentions the plan nowhere else (no row ids, no plan
vocabulary). The footer is an assertion -- _this PR advances that plan_ -- and the gate checks it
in two halves, both derived from the diff rather than taken on the author's word:

| Half         | What it requires                                                                                             | When it fires                  |
| ------------ | ------------------------------------------------------------------------------------------------------------ | ------------------------------ |
| **Progress** | at least one row moves from `☐` to a terminal mark (`✓`, `✗`, `⊘`) between the merge base and this PR's head | every PR carrying a footer     |
| **Closure**  | the plan carries a final `status:`                                                                           | once no row is left unfinished |

So a multi-phase plan merges in as many PRs as it takes, and the PR that closes its last row is the
one that must retire it. There is deliberately no opt-out marker: a footer flag saying "partial"
would be author-set and unfalsifiable, which retires the gate rather than satisfying it.

A row nobody has marked counts as **unfinished**, not as done -- so an unmarked row keeps a plan
open rather than triggering a demand to retire it. Where a plan's tables are graded by words
(`RULED`, `REVISED`) instead of the `☐`/`✓`/`✗`/`⊘` vocabulary, there is no progress to measure and
the original rule stands unchanged: finalize the plan in the same PR, or the PR does not merge.

**The footer is also the join key across a multi-PR initiative.** Every PR of one plan carries the
same footer, so `git log --grep='Plan: .*<slug>'` lists the whole arc on `main`; there is no
separate initiative trailer ([ADR 0003](docs/adr/0003-the-plan-footer-is-the-join-key-between-a-pr-and-its.md)).
A PR that adds or changes an ADR names it with one `Decision: ADR-NNNN` line per ADR, which
`npm run pr:body` emits for you.

**The squash-merge commit carries the PR title and body, verbatim.** That is a repository setting
(`squash_merge_commit_title: PR_TITLE`, `squash_merge_commit_message: PR_BODY`, set 2026-09-01;
`delete_branch_on_merge: true`, set 2026-09-02).
Before it, GitHub concatenated every commit body: #254 landed on `main` as a 4,615-word commit
message. The `PR Conventions` workflow asserts their effect on every PR (the newest squash on
`main` must carry a PR-shaped body); if they drift, reapply:

```bash
gh api -X PATCH repos/minipuft/claude-prompts-mcp \
  -f squash_merge_commit_title=PR_TITLE -f squash_merge_commit_message=PR_BODY \
  -F delete_branch_on_merge=true
```

**Merge with `gh pr merge <n> --squash` and nothing else.** `--subject` and `--body` override those
settings for that one merge, so the commit lands without the PR body while the settings themselves
stay correct — and the workflow's check then reports drift that never happened. Measured 2026-09-08:
#265 was merged that way, and #269 read the resulting commit and had to be admin-bypassed. Put the
prose in the PR body before merging, which is where this section already says it belongs. If you
only need a tidier message, edit the PR body; the squash copies it verbatim.

_That check reports and never blocks, deliberately. Its subject is the newest squash on `main` --
state no PR controls and only a merge changes -- so failing would block the merge that clears it
while doing nothing about the merge that caused it. `server/tests/unit/scripts/pr-conventions-merge-settings.test.ts`
holds that property, and the two-cause diagnosis, against controls._

#### Write for the reader, not the session

Measured 2026-09-01 on #254 and #255: both PRs satisfied the template and were still unreadable at
a glance -- 651 and 866 words, Summary bullets packing four facts each in plan-internal vocabulary
(`OQ-A2b`, `stage 06 remains the single producer`), a verification section that was a wall of test
counts with no baseline, and no demonstration of a feature that shipped a state machine. The
CHANGELOG entry and every commit body were written at the same register. The defect was not the
template; it was that one session wrote every artifact in its own voice.

Each reader question has ONE owning artifact. The PR body **links** to the others; it never re-tells them.

| The reader asks                                              | Owner                                                                          | Voice                                                 |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------ | ----------------------------------------------------- |
| What can I now do / what no longer happens?                  | `CHANGELOG.md` `[Unreleased]`                                                  | consumer; one behavior per bullet, two sentences max  |
| Show me                                                      | PR body `## Demonstration`                                                     | transcript, `mermaid`, before/after table, screenshot |
| Where do I look, what do I distrust?                         | PR body `## Notes for Reviewers`                                               | reviewer; three pointers at most                      |
| Why this diff?                                               | commit body                                                                    | one concern; the why, not a restated diff             |
| Why did the session decide X? Falsified rulings, deviations? | plan + `*-implementation-notes.md`, excerpted into the PR's collapsed Appendix | session voice -- collapsed, never above the fold      |
| Did CI run, which files changed?                             | bot comment                                                                    | derived                                               |

**Boundary test**: if a sentence only makes sense to someone who was in the session, it goes in the
implementation-notes and the PR links it. Nothing is lost -- the notes are committed -- it is just not
duplicated into an artifact built for a different reader.

**Demonstrations for a headless server.** Images rarely apply here. What does: a tool-response
transcript before and after (this server's screenshot -- the `verify-*.mjs` drives already emit
them, capture rather than paraphrase); a ` ```mermaid ` `stateDiagram-v2` or `sequenceDiagram`
for a lifecycle or pipeline change (GitHub renders it natively); a before/after table for a
contract or output-shape change; a `vhs` GIF only when there is a terminal session worth watching.

**Verification is a table.** One row per property: claim · probe command · baseline -> measured ·
the mutation that makes it fail. `2823 tests` with no baseline tells the reader nothing;
`unit 2782 -> 2823 (+41)` does. A null result needs its positive control in the same row.

#### Titles name the outcome

The PR title becomes the squash-merge subject and the line release-please writes into the
changelog. It is the one sentence most readers ever see, so it names what is TRUE AFTER MERGE, not
what the session did. `commitlint` warns (never blocks) on the two most common misses.

| Strategy                           | Test                                                                                                                     | Before -> after                                                                                   |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| Outcome over activity              | Complete "After this merges, ___" with the subject                                                                       | `execute the security review` -> `refuse gate commands outside the operator's allowlist`          |
| Release-notes test                 | Would it read correctly under **Fixed** / **Added** in a release?                                                        | `resource-surface consolidation` -> `resource writes land only inside the resource root`          |
| State verbs over session verbs     | refuse · interrupt · require · carry · stop · bound -- not implement · execute · consolidate · update · improve · harden | `harden the HTTP transport` -> `reject requests the MCP spec forbids`                             |
| One outcome                        | `and` or `-- a, b, and c` is two PRs, or one umbrella that has not been named                                            | `mid-chain unknown surfacing and adaptive consolidation` -> `blocking unknowns interrupt the run` |
| No plan names                      | A plan name says what you were doing; the body links the plan                                                            | `execute plan 2A` -> `a paused run can be claimed by another client`                              |
| Scope is where a reader would grep | The narrowest scope in `commitlint.config.mjs` the diff lives in                                                         | `fix(server)` -> `fix(gates)`                                                                     |
| `!` names the consumer's move      | A breaking title says what the consumer must change                                                                      | `fix(gates)!: shell_command is an argv array; a string fails to load`                             |
| Fits `git log --oneline`           | <=72 characters preferred; 100 enforced                                                                                  |                                                                                                   |

Commit subjects follow the same rules one level down: the revert test (below) decides the
boundary, and the subject names what is true after that one commit. A commit body past ~1,500
characters is a plan note wearing a commit -- `commitlint` warns; move the reasoning to the
implementation-notes and link it.

**Scope: a PR is one plan or goal; a commit is one concern.**

These are different units and conflating them is what makes a branch unreviewable. A PR that
executes a plan may legitimately carry a dozen commits -- what makes it reviewable is that each
one is separately understandable, not that there are few of them.

The operational test for "one concern" is the **revert test**: could this commit be reverted on
its own, without breaking the others? Its tests and its docs ship inside it, because reverting a
behavior without its test leaves a suite asserting something untrue. If a commit fails the revert
test it is two commits; if it can only be reverted together with its neighbour, it was one.

**What reviewers look for:**

1. **Focused scope** -- one goal per PR, one concern per commit (see above).
2. **Tests** -- new behavior has tests; changed behavior has updated tests.
   Unit tests live in `server/tests/unit/<domain>/`, integration tests in `server/tests/integration/`.
   Run the suite with `npm test`. To run one file directly, Jest needs the ESM flag:
   `NODE_OPTIONS="--experimental-vm-modules" npx jest tests/unit/<path>`.
3. **Docs updated** -- code and docs ship together.
4. **Conventional commit** -- PR title follows commit conventions and names the outcome (squash-merge uses it).
5. **Demonstration and measured verification** -- a transcript, diagram, or before/after table; a
   verification table with baselines, not a count wall.
6. **No regressions** -- hooks pass, CI green, no new lint violations.

## Git Hooks

Hooks auto-install via `prepare` on first `npm install` inside `server/`.

<details>
<summary><strong>Pre-commit (staged files)</strong></summary>

Runs on staged files only, in order:

1. Generated files: a staged contract source is regenerated and its output staged; a direct edit
   to a generated file is refused
2. Formatting: `prettier --check` on staged `server/` files (`lint:staged`) and on staged
   repo-level JSON, Markdown and YAML. It checks and never rewrites; fix with
   `npm --prefix server run format`
3. `AGENTS.md` is regenerated when `CLAUDE.md` or `.claude/rules/` changed
4. `validate:python`, only when `hooks/**` changed
5. `npm run typecheck`, skipped for docs and Python hook scopes

Commits are blocked if a check fails.

</details>

<details>
<summary><strong>Pre-push (every push)</strong></summary>

Runs before every `git push`, on every route:

1. Type checking (`typecheck`)
2. Linting (`lint:ratchet`)

CI runs the checks selected for each candidate. A push that only deletes remote branches runs nothing.

</details>

> [!CAUTION]
> **Emergency bypass only**: `HUSKY=0 git commit` or `HUSKY=0 git push`. Open a follow-up issue documenting why the bypass was needed.

<details>
<summary><strong>Pipeline State Management Patterns</strong></summary>

When modifying pipeline stages (`server/src/engine/execution/pipeline/stages/`), use centralized state management:

**Gates** -- use `context.gates` accumulator:

```typescript
// Correct: accumulator with source tracking
context.gates.add("research-quality", "registry-auto");
context.gates.addAll(requestGateIds, "temporary-request");
const finalGates = context.gates.getAll();
```

**Framework decisions** -- use `context.frameworkAuthority`:

```typescript
// Correct: authority for consistent resolution
const decision = context.frameworkAuthority.decide({
  modifiers: context.executionPlan?.modifiers,
  operatorOverride: context.parsedCommand?.executionPlan?.frameworkOverride,
  clientOverride: context.state.framework.clientOverride,
  globalActiveFramework: context.frameworkContext?.selectedFramework?.id,
});
```

**Diagnostics** -- use `context.diagnostics`:

```typescript
context.diagnostics.info(this.name, "Stage completed", { key: value });
context.diagnostics.warn(this.name, "Potential issue", { details });
```

See [Architecture Overview](docs/architecture/overview.md) for the full pipeline model.

</details>

## Release Process

```
Conventional commits --> Release-Please PR --> Merge --> GitHub Release --> npm publish
```

Releases are fully automated. Commit with conventional format and Release-Please handles versioning, changelogs, and publishing.

All version references must stay in sync across `server/package.json`, `manifest.json`, and `.claude-plugin/plugin.json`. The `validate:versions` script enforces this.

> [!TIP]
> See [Release Process Guide](docs/guides/release-process.md) for detailed workflows, troubleshooting, and token rotation procedures.

<details>
<summary><strong>Maintainer: Release Secrets & Manual Release</strong></summary>

**Required secrets** (Repository Settings > Secrets and variables > Actions):

| Secret                 | Purpose                                  |
| ---------------------- | ---------------------------------------- |
| `NPM_TOKEN`            | npm automation token for publishing      |
| `RELEASE_PLEASE_TOKEN` | GitHub PAT (Contents: Write, PRs: Write) |

**Manual release** (emergency only):

```bash
cd server
npm run build && npm test
npm version patch  # or minor/major
npm publish --access public
git push --tags
```

</details>

## Security & Dependencies

- Run `npm audit` when bumping dependencies; fix or document high/critical issues immediately.
- Keep hook configs (`.husky/`, `.lintstagedrc.json`, `.prettierrc.json`, ESLint) in sync when updating rules.
- Never commit secrets. Use environment variables for API keys.

## Architecture Decisions

Design decisions are recorded in `docs/adr/` using [ADR format](docs/adr/0000-template.md). Long-running migrations live in `plans/*.md` with checklists and blockers.

Check `plans/` before touching a subsystem -- there may be an active migration that affects your work.

## Getting Help

| Need                              | Where                                                                  |
| --------------------------------- | ---------------------------------------------------------------------- |
| Understand the architecture       | [Architecture Overview](docs/architecture/overview.md)                 |
| Look up MCP tool syntax           | [MCP Tools Reference](docs/reference/mcp-tools.md)                     |
| Debug a common error              | [Troubleshooting](docs/guides/troubleshooting.md)                      |
| Understand agent guidance         | [Project guidance projection](#project-guidance-projection-agentsmd)   |
| Find any doc by topic             | [Docs Index](docs/README.md)                                           |
| Report a bug or request a feature | [GitHub Issues](https://github.com/minipuft/claude-prompts-mcp/issues) |

---

_If anything in this guide becomes outdated, fix it alongside your change so future contributors avoid drift._
