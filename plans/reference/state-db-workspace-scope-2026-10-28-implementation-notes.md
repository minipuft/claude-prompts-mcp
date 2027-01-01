---
title: "one isolating workspace column — implementation notes"
date: 2026-10-30
status: reference
tags: []
---

# One isolating workspace column — implementation notes

## Rulings

| Id  | Date       | Ruling                                                                                                                                                                                                 |
| --- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Q3  | 2026-10-30 | Owner took the default: the workspace id is `<label>-<8hex>` in one column.                                                                                                                            |
| Q4  | 2026-10-30 | Owner took the default: a config file's history keeps `config:<digest>` as its `workspace_id`.                                                                                                         |
| Q5  | 2026-10-30 | Owner took the alternative: no adoption. The v36 step still re-keys basename-era rows to `legacy:<old tenant_id>`, readable through `source_workspace`. Row 4.5 killed. Evidence put to the owner: F1. |
| Q7  | 2026-10-30 | Owner: ADR 0002 (refuse schema downgrades) is accepted; the engine already enforces it and ADR 0005 cites it. Landed on the #521 branch.                                                               |

## Findings

- F1 (2026-10-30): a copy of the live plugin `state.db` (v35) holds 95 version_history rows — 57 under `claude-prompts-mcp`, 34 under `server`, 4 under `default`. 93 are projection-only (no `tree_hash`); 6 of the 12 resource ids with history were not found in the bundle, the plugin data directory or this repo's `.claude-prompts/` (`strategicImplement` was renamed `strategic_implement`; the rest are August probes). The `default` rows carry `registerWithMcp`/`mcpPromptMode`, which later snapshots no longer write.
- F2 (2026-10-30): `handleHistory` and `handleCompare` in `prompt-versioning-processor.ts` look the prompt up in the current catalog before reading history, so `source_workspace` reaches `legacy:<name>` rows only for ids that still exist. Rows for a renamed or deleted id stay in the file, unreadable through the tool. Accepted with Q5.
- F3 (2026-10-30): the plan-sync Stop hook recorded a planner `python3 -I -c` replacement (its argv held backticked text) as a source edit at the path `` `, `` — the predecessor plan's F8 again. The only edits that turn were to this plan, this notes file and ADR 0002, all committed in `810c80a6`; no source file was touched.

- F4 (2026-10-30): `validateStrictIdentityClaims` and `validateLockedIdentityContext` (`request-identity-resolver.ts`) have no call site in `server/src` since #76; only unit tests call them, so row 4.3's change to them altered no runtime behavior and Q8 asked about a refusal that never happens. At runtime `chooseScopedValue` lets the launch value win in `locked` mode, and with no launch workspace (an organization-only launch included) requests run in the `default` workspace. `usedDefaultFallback` has no consumer, so the docs' "logs a warning" was false before PR2 too. Fork (surplus vs never-wired) is out of this plan's scope; it opens when anyone relies on locked mode to refuse a request.

## Deviations

- DEV-T4-0 (2026-10-30): row 4.0 added. Rows 4.1–4.3 each need the owner and workspace resolvers, and `resolveContinuityScopeId` has 18 callers; one prerequisite row defines both before the three fan out, instead of three parallel rows editing one file.
- DEV-T3-2 (2026-10-30): accepted. `objects`/`version_entries.tenant_id` keep no default (a key copy of the parent row); views drop `organization_id` rather than project NULL, so 4.4 supplies the NULL; `resource_changes`, `execution_records`, `chain_runs` keep a nullable `workspace_id`; v35 DDL frozen as `tests/integration/database/fixtures/schema-v35.sql`.

- DEV-T4-1 (2026-10-30): accepted. The CLI's history correction never picks a `legacy:` workspace, so pre-upgrade rows are read only by naming them (Q5); CLI renames `resolveTenantId(dbPath)` → `guessWorkspaceId`, `HistoryResourceRef.tenantId` → `workspaceId`. One commit, because no smaller cut typechecked.
- DEV-T4-2 (2026-10-30): accepted. kv_state reads take the newest row per workspace; a second owner in one workspace leaves a stale row on disk. Unreachable while every owner is `'local'`.
- DEV-T4-3 (2026-10-30): row 4.3 changed locked identity mode to require only a workspace (an organization no longer defaults from it), so an organization-only locked identity is now refused. Put to the owner as Q8.
- DEV-T4-4 (2026-10-30): merging 4.1 conflicted with 4.3 in `tenant-scope-callers.test.ts` (both rewrote the ledger block); the planner kept 4.3's side, which asserts both columns. 14/14 pass.

## Receipts

- 2026-10-30, merged branch `a2e3cf2c`: 204 affected suites, 202 pass. Red: `structured-gate-verdict-flow` (needs a built `dist/`) and `tenant-isolation` (4.2 × 4.3 fixture, row 4.6).
- 2026-10-30, row 5.2 live drive at `c2d8df2f` on a copy of the plugin `state.db` (scratch `MCP_RUNTIME_ROOT`, `MCP_RESOURCES_PATH` unset, HOME and plugin vars scrubbed). Before: v35, version_history 95 = 57/34/4, objects 3, version_entries 4, skills_sync_manifests 5. After the first start: v36, `state.db.v35.bak` valid v35 with the same 95; all `tenant_id='local'`, `legacy:claude-prompts-mcp` 57, `legacy:server` 34, `legacy:default` 4; objects/entries/manifests equal; `foreign_key_check` empty. Startup id `claude-prompts-mcp-901d3b81` from the repo root, `server/`, a linked worktree and the main checkout (= sha256 of the common `.git` realpath). History through `source_workspace`: 10/4/2 versions; none without it. `>>quick_decision` reached step 2 with `chain_runs`/`chain_sessions`/`execution_records` on the launch workspace, then abort cancelled it; `rg organization_id` over every server log: 0. Hooks: `resolve_run_identity` returned the server-written run with `continuity_scope_id == workspace_id`; an unknown chain and the aborted chain returned None. Headless `claude -p` not run: it would load the installed plugin against the real data. Receipts: `~/.cache/ws52/receipts.md`.
- F5 (2026-10-30): the v36 bump empties every non-durable table, as every bump does: kv_state 10 → 2, so active framework, gate enablement and argument history restart from configuration; execution_records 180 → 0. Matches `table-contracts.ts`, which records kv_state's posture as an open finding; stated in the PR for reviewers.
- F6 (2026-10-30): kv_state `resource_hashes` is written under `workspace_id='default'`, not the launch workspace. It is a cache; not examined further.

## Integration on 2027-01-01

The October branch contains all nine component tips. Its migration target was superseded by
disk-edit tracking in v36 and skills-sync changes in v37. The integrated step runs at v38.
It retains config history by location, preserves older project histories under `legacy:` and
keeps the earlier backup if the server refuses an experimental database. The CLI checks for
the new history layout before recording a change or moving a resource.

An owner change left two rows for one preference in the October build. Keying `kv_state`
by workspace and key keeps one current row. An organization-only request now retains the
launch workspace. A workspace-only request retains the launch owner. The hook projection
continues to identify a run by workspace, continuity, run id and chain.
