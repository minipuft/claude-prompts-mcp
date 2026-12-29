# Release Process

Release Please prepares a versioned release. After npm publishes the verified package, two
independent workflows distribute the plugins and register the server in the official MCP Registry.

## Review CI/CD before changing it

Run the bundled `>>ci_cd` prompt for a read-only audit of the current repository. Narrow the question with `target` or ask for help implementing a local change.

```text
>>ci_cd target:"Why did a documentation push run all the tests?"
>>ci_cd mode:"implement" target:"Separate browser tests from ordinary unit tests"
```

The prompt guides the agent through triggers, runner costs, required results and the boundary between validation and delivery. It does not start a workflow or authorize publishing a release.

## Quick Reference

From the repository root, check the version, exercise the Registry checks offline and
verify the package in a temporary consumer.

```bash
npm --prefix server run validate:versions
node --test server/scripts/verify-registry-publication.test.mjs
npm --prefix server run build:prod
npm --prefix server run verify:package-artifact
```

For a failed publication, see [Manual Operations](#manual-operations).

---

## Pre-Release Charter Walkthrough

Before merging a Release PR, walk the README as a first-time reader. Log violations as issues with label `readme-charter`; small fixes ship in the release PR, larger restructures defer.

| Step | What to check                                                          | Source                                     |
| ---- | ---------------------------------------------------------------------- | ------------------------------------------ |
| 1    | `npm run validate:readme --mode=block` exits 0                         | Charter §8 budget + voice + quadrant tests |
| 2    | First 30 lines still contain the pitch table                           | Charter §3 reader journey                  |
| 3    | Quick Start has ≤ 2 visible client sections, others collapsed          | Charter §4 budget                          |
| 4    | Every `## ` heading has a Diátaxis marker                              | Charter §6                                 |
| 5    | No new forbidden words without `<!-- charter-allow: -->` justification | Charter §5                                 |

---

## Distribution Architecture

### Branch Strategy

| Branch | Contains                     | Consumers                     |
| ------ | ---------------------------- | ----------------------------- |
| `main` | Full source, tests, CI, docs | Developers                    |
| `dist` | Pre-built runtime only       | Claude Code desktop extension |

The `dist` branch is **force-pushed** after each release for the desktop extension.

### Distribution Surfaces

| Surface                 | Includes                                                           | Excludes                                                      |
| ----------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------- |
| npm `claude-prompts`    | `claude-prompts` + `cpm` bins, resources, hooks                    | external source maps                                          |
| GitHub Release          | MCPB, versioned `cpm` bundle, SHA-256 checksum, source-map archive | source and development dependencies                           |
| MCPB                    | self-contained registered MCP server entry and public resources    | `cpm`, source maps, generated state, duplicate `node_modules` |
| `dist` / plugin archive | registered MCP server entry, server map, resources, hooks          | unregistered `cpm` bundle and duplicate `node_modules`        |

`server/package.json#version` is the sole release identity. The npm workflow verifies and publishes the same packed tarball; the extension workflow asserts that every named asset reports that version.

### Downstream Consumers

The `sync-downstream` job in [Publish Extensions](../../.github/workflows/extension-publish.yml)
runs after `publish-dist`. It opens PRs for changes and requests auto-merge subject to each
repository's checks. The matrix selects the update path.

| Repository                                                                                                                        | Update                                                                                                                                                            |
| --------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [gemini-prompts](https://github.com/minipuft/gemini-prompts) and [opencode-prompts](https://github.com/minipuft/opencode-prompts) | Update the engine dependency and lock. Each adapter keeps its own version.                                                                                        |
| [codex-prompts](https://github.com/minipuft/codex-prompts)                                                                        | Update the same dependency and lock. After merge, its own `publish-dist` workflow rebuilds the branch installed by the marketplace.                               |
| [minipuft-plugins](https://github.com/minipuft/minipuft-plugins)                                                                  | Update the `claude-prompts` marketplace entry's version and license. Leave the tooling lock alone. The `codex-prompts` entry tracks `dist` with no version field. |

For the three npm consumers, the existing dependency stays in `dependencies` or `devDependencies`
with the range `^MAJOR.0.0`. A missing declaration fails the job.
[Lock synchronization](../../server/scripts/synchronize-downstream-lock.js) waits for
`claude-prompts@<release>` on npm, resolves that exact version in a temporary directory,
then restores the range and checks the lock again. The job requires `npm ci` to install
the selected version before opening a PR. A newer compatible version also fails this check.

The weekly Fleet Drift Audit in `minipuft/repository-standards` compares resolved versions
across its fleet. For local Codex work, [development mode](codex-development.md) uses a
checkout independently of the published plugin.

---

## Workflow Chain

Automatic distribution requires a successful npm publication run from a release in the same repository.
It checks out that run’s commit. Manual recovery uses the selected ref and checks its version.

1. [Release Please](../../.github/workflows/release-please.yml) updates the release PR on
   pushes to `main`, including changelog entries and [plan retirement](#plan-retirement).
   Merging the release PR creates the GitHub Release and `vX.Y.Z` tag.
2. [Publish to npm](../../.github/workflows/npm-publish.yml) checks out that tag, verifies
   its version against `server/package.json` and publishes the tested tarball with provenance.
3. After npm succeeds, **Publish Extensions** and **Publish to MCP Registry** independently
   check out the npm run's `head_sha`. Check both results for that commit. Success in one
   says nothing about the other.

### Official MCP Registry

[Publish to MCP Registry](../../.github/workflows/registry-publish.yml) registers
[server.json](../../server.json). Its [publication checks](../../server/scripts/verify-registry-publication.mjs)
compare the server name, npm `mcpName`, package identity and stable release version.

- **`precheck`** reads the exact version and `latest` separately. If either already shows the
  target, skip publication and proceed to verification. Otherwise wait up to 60 intervals of
  15 seconds for npm's exact and `latest` records to agree, then check the Registry again.
- **`publish`** runs only for a missing release, using GitHub OIDC. The publisher retries
  only a Registry validation response reporting npm 404 for this package and version as its
  sole error. It rechecks npm and the Registry before each attempt, up to 16 attempts
  30 seconds apart. Generic 404s, authentication errors and mismatched identities fail.
- **`verify`** independently checks both Registry records, up to eight times 30 seconds apart.
  Both must be active and match the release, with `isLatest` set on `latest`. A newer version
  stops recovery of a stale release.

---

### Plan retirement

The release PR retires finished plans. `status: done` is the tag meaning "retire at the next
release" — there is no separate queue file, and no fifth frontmatter field (the convention is
exactly four).

The frontmatter schema, the status vocabulary, and the `done` vs `reference` test are defined
once, publicly, at
[`repository-standards/conventions/plan-frontmatter.md`](https://github.com/minipuft/repository-standards/blob/v1.14.0/conventions/plan-frontmatter.md).
This guide owns only how **this** repository runs the retirement — the workflow step, its
placement on the release PR, and the local commands. Restating the convention here is what let it
drift the last time it had two homes.

The versioned `retire-done-plans` executable from `repository-standards` clears finished work out
of the working set by **two different doors**, because the two kinds of finished plan have
different obligations:

| Status      | Destination        | Tracked?        | Why                                                                                           |
| ----------- | ------------------ | --------------- | --------------------------------------------------------------------------------------------- |
| `done`      | `plans/archive/`   | no — gitignored | Nothing cites it. Git history is the archive.                                                 |
| `reference` | `plans/reference/` | **yes**         | Something still cites it (an ADR, a successor plan, a doc), so its citers need it to resolve. |

Both preserve the subpath (`plans/technical-debt/x.md` → `plans/<dest>/technical-debt/x.md`) and
re-base relative links for the added depth. Relocating a `reference` plan additionally rewrites
every **inbound** link to it, across the sources declared by this repository. The workflow stages
the complete retirement transaction rather than duplicating that source list in YAML.

`plan-retirement.config.json` owns the consumer-specific citation corpus. Its `linkSources` array
has no default: missing configuration, an empty key, or a source that does not exist is a hard
error before the tool scans or moves a plan. An incomplete corpus could otherwise turn a live
inbound citation into a destructive false negative.

**A plan must be committed before it is retired, and `--apply` enforces it.** `plans/archive/` is
gitignored, so archiving an untracked plan deletes it outright and archiving a modified one loses
the uncommitted delta from the history that is supposed to preserve it. `--apply` refuses to
archive any queued plan that `git status` reports as untracked or modified — which is what makes
it safe to run by hand between releases (e.g. at phase completion) rather than only on the release
PR, where the checkout is clean by construction. `reference` relocations are not guarded: they
stay tracked and carry their content with them. `plans/future/` is likewise gitignored and is left
alone entirely — relocating out of it would silently commit a file the repo had chosen not to
carry.

It runs on the **release PR**, not on the created release. No workflow in this repo pushes to
`main` — the release doc states that as a principle, and `main` is protected — so retirement that
fired on `release_created` would need a new push-to-main path. On the PR the moves are reviewable
before merge, and the step is idempotent: if Release Please updates the PR branch and drops the
archive commit, the next update re-runs it. That is the same property the changelog merge relies on.

The check half runs in `validate:all` on every CI run. It does **not** fail because the queue is
non-empty; `done` plans exist legitimately between releases, and a gate that fired on their
existence would be red almost always and therefore ignored. It fails on exactly two things:

1. **A `done` plan that something still cites** — a misclassification that would break the citing
   document if archived. Citations from plans that are archiving in the _same_ run do not count:
   a plan and its implementation-notes companion cite each other by convention, and counting that
   would deadlock every such pair permanently.
2. **A plan whose frontmatter is missing, incomplete, or carries a status outside the four.** Such a
   plan is invisible to retirement — never queued, never checked, never archived — so it
   accumulates in the working set looking live. Eight plans had drifted into that state before this
   became an error rather than a silent skip.

A `reference` plan that _nothing_ cites is reported as an advisory, not a failure: it is
misclassified in the opposite direction and is probably `done`, but whether the work is finished is
a judgement the frontmatter author owns.

```bash
npm --prefix server run plans:retire:check      # report queue; fail on misclassification
npm --prefix server run plans:retire:self-test  # exercise safety against this corpus
npm --prefix server run plans:retire            # apply the same operation as the release PR
```

## Configuration

| File                                      | Purpose                                              |
| ----------------------------------------- | ---------------------------------------------------- |
| `release-please-config.json`              | Version bump settings, extra-files                   |
| `.release-please-manifest.json`           | Current version state                                |
| `.github/workflows/release-please.yml`    | Release PR automation                                |
| `.github/workflows/npm-publish.yml`       | Publish the verified npm package                     |
| `.github/workflows/extension-publish.yml` | Release assets, `dist` and downstream PRs            |
| `.github/workflows/registry-publish.yml`  | Publish and verify the official MCP Registry listing |
| `plan-retirement.config.json`             | Required local citation corpus                       |

---

## Secrets

`RELEASE_PLEASE_TOKEN` lets Release Please create a release that triggers the npm workflow
and gives the downstream sync job access to the consumer repositories. npm trusted publishing
uses GitHub OIDC for `minipuft/claude-prompts-mcp`, workflow `npm-publish.yml`, environment
`npm`. The MCP Registry uses its own GitHub OIDC login.

---

## Manual Operations

**Dispatch only with explicit authorization for the affected workflow and release.**
Check the original run, release tag and commit first. Confirm the tag contains the intended
workflow and matches `server/package.json`. Use the existing tag for the current published
release. An older tag can contain older recovery logic.

For a Registry failure, inspect the exact and `latest` listings first. If they already agree
with the release, no publication is needed. Otherwise, with `tag` set to the approved `vX.Y.Z`
tag, recover only the Registry. The workflow reads the version from that ref.

```bash
gh workflow run registry-publish.yml -r "${tag:?Set the approved release tag}"
```

For an extension or consumer sync failure, prefer retrying the failed jobs in the original run.
A full manual extension run **force-pushes `dist` and runs downstream sync**. It saves release
assets as workflow artifacts instead of attaching them to the GitHub Release. If authorized
for those effects, derive the required version input from the same tag.

```bash
gh workflow run extension-publish.yml -r "${tag:?Set the approved release tag}" -f version="${tag#v}"
```

---

## Troubleshooting

### release-please fails: "illegal pathing characters"

`extra-files` paths can't use `../`. Put them at root level:

```json
// ❌ Wrong
{ "packages": { "server": { "extra-files": [{"path": "../manifest.json"}] }}}

// ✅ Correct
{ "packages": { "server": {} }, "extra-files": [{"path": "manifest.json"}] }
```

### npm-publish doesn't trigger

`GITHUB_TOKEN` can't trigger cross-workflow events. Verify `RELEASE_PLEASE_TOKEN` is set.

### dist branch stale or invalid

1. Check `plugin-dist` and `publish-dist` in the extension run for the release commit.
2. Confirm `dist` contains `server/dist/index.js` and excludes `.github/` and `docs/`.
3. For a stale adapter, inspect its sync PR, installed engine version and downstream build.
   See [Manual Operations](#manual-operations) for targeted recovery.

### Version mismatch

```bash
cd server && npm run validate:versions
```

Check the reported manifests, including `server.json` and its npm package entry, against
`server/package.json` and the release tag. Resolve the mismatch before publishing.

### Release artifact mismatch

```bash
cd server
npm run build:prod
npm run verify:package-artifact
npm run prepare:release-artifacts -- --output-dir /tmp/claude-prompts-release
```

The npm tarball must contain both declared bins and no `.map` files. GitHub Release diagnostics are the versioned `claude-prompts-<version>-sourcemaps.tar.gz` asset.
