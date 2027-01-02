<!-- Deep reference for .claude/rules/sqlite-persistence.md. The rule owns activation and
critical constraints; this document owns the table map, history, and procedures. -->

# SQLite Persistence Architecture

**Declared table properties over inferred ones; the contract module over this file.**

`server/src/infra/database/table-contracts.ts` is the SSOT for owner, posture, scope, and
retention. This file is the orientation map and the traps — when the two disagree, the contract
module wins and this file is stale.

## The Map (12 declared tables + 2 views)

Not 11, and not 13. `tenants` was deleted at v19 (F10); `chain_run_registry` was deleted at v22
(P3 Tier 4), replaced by the two per-row tables below; `objects` and `version_entries` were added
at v29. The schema is at v38. SQLite auto-creates `sqlite_sequence` for
any table declaring `AUTOINCREMENT`; it is never declared in `applySchema()` and is excluded via
`SQLITE_INTERNAL_TABLES`. A startup assert written against a raw `sqlite_master` count throws on
every boot.

| Table                   | Owner                                               | Posture     | Scope           |
| ----------------------- | --------------------------------------------------- | ----------- | --------------- |
| `schema_version`        | `sqlite-engine.ts`                                  | derived     | none            |
| `chain_sessions`        | `modules/chains/manager.ts`                         | derived     | run-owner-pid   |
| `kv_state`              | `stores/sqlite-store.ts`                            | ephemeral   | workspace       |
| `resource_index`        | `resource-indexer.ts`                               | derived     | none            |
| `skills_sync_manifests` | `modules/skills-sync/service.ts`                    | **durable** | client-scope    |
| `version_history`       | `modules/versioning/version-history-service.ts`     | **durable** | workspace       |
| `objects`               | `cli-shared/object-store.ts`                        | **durable** | workspace       |
| `version_entries`       | `cli-shared/object-store.ts`                        | **durable** | workspace       |
| `resource_changes`      | `observability/tracking/resource-change-tracker.ts` | derived     | workspace       |
| `chain_runs`            | `modules/chains/run-registry.ts`                    | ephemeral   | run-owner-pid   |
| `chain_run_nodes`       | `modules/chains/run-registry.ts`                    | ephemeral   | run-owner-pid\* |
| `execution_records`     | `modules/chains/execution-record-store.ts`          | ephemeral   | workspace       |

\* `chain_run_nodes` declares `scope: 'run-owner-pid'` in the contract but carries no scope
columns of its own — a node row belongs to exactly one `chain_runs` row via `session_id`, and
that parent row already owns `run_owner_pid`/`workspace_id`. The scope is real, carried
transitively through the parent, not duplicated. `ScopeKind` has no vocabulary for "scoped via
parent" distinct from "owns this scope directly" — both read the same label in the table. Treat
the two chain-run tables as one storage unit for scope purposes; do not add scope columns to
`chain_run_nodes` on the theory that the contract's label implies they exist.

Views: `v_execution_status` selects `FROM chain_sessions`, which is PID-deleted at cleanup, so it
structurally cannot observe a completed run. Until v20 it could not observe an in-progress one
either — it json_extracted `$.state.currentStep` while its only writer emitted `currentStep` at the
top level, so both step columns read NULL on every row and the hook's primary read path returned
nothing for every input (F12). `v_execution_history` (added v17) reads
`execution_records` directly and can — but **nothing reads it**. Measured 2026-08-11: the
`system_control execution_history` action, which its contract entry names as its reader, calls
`ExecutionRecordStore.queryRecent()` against the raw table; `rg` across `src/` and `hooks/` finds
only the DDL and the contract entry. Do not add columns to it on the theory that its declared
reader will pick them up — that is how this table produced value-dead columns twice. Its
`VIEW_CONTRACTS` entry carries a `finding` saying so.

`execution_records` gained five run-telemetry columns at v21 — `steps_planned`, `gates_fired`,
`gate_retries`, `unknowns_opened`, `unknowns_closed`. They are populated **only on terminal rows**,
by the two terminal-record writers (`run-end-records.ts`, `prompt-execution-pipeline.ts`), and
are NULL on per-step `working` rows. Read that partial population as intentional-by-row-type, not
as either precedent already documented here: unlike `workspace_id` these have a writer that binds a
real value, and unlike `gate_verdicts_json` that writer runs. They are record-only — nothing scores
or routes on them, so a query finding them all NULL means the run never terminated, not that the
column is dead.

`chain_run_nodes` gained two columns at v23 for adaptive mutation (P4) — `origin`
(`'planned' | 'inserted'`) and `origin_unknown_id` (nullable). `origin` is `TEXT NOT NULL` with
**no DDL DEFAULT**, deliberately: `validate:no-phantom-columns` exempts every defaulted column, so
a default here would make the column invisible to the one gate built to catch a dropped writer —
and if a future edit ever did drop it from the INSERT list, a default would silently paper over
that with `'planned'` on every row, the same value-dead shape `execution_records` has already
produced twice. Nothing is lost by omitting it: the table has one declared writer and the bump
recreates it (ephemeral), so no pre-v23 row can arrive missing the column. `origin_unknown_id`
records WHICH declared unknown caused an insertion — `origin` alone answers only the run-wide
insertion count, never "has this unknown id already had its insertion", so both are real columns
rather than one encoding the other (an id-in-the-node-id encoding was rejected: `mintInsertionId`'s
slugify is lossy and not a decodable inverse). NULL on planned rows is partial population BY ROW
TYPE, the same reading as the v21 columns above, not a value-dead column. The skip path has no
symmetrical column: a skip's unknown id is kept in the ledger, in `evidence_json` on the step's
`skipped` row (`skippedBy`, `unknownId`, `reason`, `replacedBy`), which `execution_history` reads.
Skips are uncapped (each requires its own declared target, which is its own bound).

`execution_records` gained two more terminal-row columns at v23, `nodes_inserted` and
`nodes_skipped` — the adaptive mutation policy's audit counters. They extend the same v21
telemetry object rather than adding a second one; both terminal-record writers already spread that
whole object into their row, so the both-writers invariant held structurally with no per-writer
edit required.

`execution_records.delegation_skipped` became `handoff_evidence TEXT` at v30 — a REPLACEMENT, with
no dual-write window. The retired boolean was a projection of a four-valued fact: it could only be
bound for a delegated step that also carried gate text, so an ungated delegated step recorded NULL,
which is the same spelling as "not delegated". The text column records the REASON a delegated
step's resume was or was not acceptable — `'ok' | 'trailer' | 'node-line' | 'node-mismatch'`, the
enumeration `HANDOFF_EVIDENCE_REASONS` (`shared/types/handoff-evidence.ts`) owns and the column's
`CHECK` repeats — for EVERY delegated step and in both evidence modes. NULL means the row
describes no capture: the step was not delegated, or the row is a render, a terminal, or a
verdict-time row (below). Its writer is a THIRD row type, distinct from the per-step and
terminal writers above: the capture-time step row `StepCaptureService` writes when a chain
resume captures real step output. Nullable with **no DDL DEFAULT**, for the reason
`chain_run_nodes.origin` has none.

**A verdict submitted on its own call is a FOURTH row type** (P4.86), also written by
`StepCaptureService` — `ledgerSubmittedVerdict`. The server's retry prompt asks a client to answer
a step and submit its verdict on a later call, and in that shape the step's capture row is
already written, so `captureStep` returns early and no append fired at all: the verdict and its
per-gate entries reached no record. The verdict now gets its own row for the same step, APPENDED —
the earlier row is left byte for byte as it was, because this table is append-only per step and
that row is the true record of what the step produced and when. A reader that wants the current
picture resolves the LATEST record for the step through `MAX(execution_id)` over monotonic ULIDs:
`ExecutionRecordStore.queryLatestPerStep`, surfaced as
`system_control(action:"execution_history", operation:"steps", session_id)`, groups by node (or
ordinal) the way `v_execution_history` groups by session. The row's `status` is the step's
lifecycle as the call leaves it: `input_required` (with an `input_required_json` naming the gate
and attempt, or the shell command) while the run holds the step, `completed` otherwise. The row,
capture or verdict, is written when the answer or verdict is taken, so it is on record even if the
call never ends, and `StepRecordSettlement` sets its status once every check of the call has run.
This is the only update the ledger makes. It also turns the `working` row of a held step that was
already answered, and is shown again, into `input_required`. A call that releases a held step without capturing
anything appends one `completed` row for it, placed at the moment of the release.
`gate_verdicts_json` carries the per-gate entries the submission resolved against the gates the
review advertised. A verdict submitted with NO pending review (the deferred path) carries no
per-gate entries: the numbered gate list a `[n] PASS` refers to is rendered from
`pendingReview.gateIds`, so without a review the server never advertised one to index into.

No migration was owed and none was written: `execution_records` is `ephemeral`, so the bump drops
and recreates it, and no row written under the old name can reach v30 to be read under the new one.
no durable row was discarded. Seven test harnesses
hand-write this table's DDL rather than booting the engine;
`tests/unit/infra/database/ddl-copy-parity.test.ts` enumerates them by shape and fails
when one drifts from the engine's column set — which is how a copy left declaring the retired
column was found after a clean textual merge.

`chain_run_nodes.spawned_at INTEGER` arrived at v31 with detached delegation (a chain step
declared `await: run`). It records when a detached step's brief was rendered — the one way a node
enters the detached lifecycle — and it is what lets a run refuse to COMPLETE while a spawned
detached node has not reported, across a cold load. It is the only new column: "reported" is
already on the row (`milestone = 'completed'` with `is_placeholder = 0`, a real captured output),
and the `await` declaration stays on the step in the run's blueprint, where every other step
declaration lives. `unreportedDetachedNodeIds` (`shared/types/chain-execution.ts`) is the single
reader of the pair. Nullable with no DDL DEFAULT, NULL on every blocking node and on a detached node
the run has not reached. `chain_run_nodes` is `ephemeral`, so the bump drops and recreates it and
no migration is written, and no durable row was discarded. No test hand-writes this table's DDL
today; the parity test holds any copy added later to the engine's column set.

`chain_run_nodes.inline_gate_ids TEXT` arrived at v32 (P6.101). A node a remainder or an
arrow-append contributes has no parse-time step, so the gates its step declares — a chain prompt's
step `inlineGateIds` — had nowhere to live, and such a remainder was refused by name. The column
holds them as a JSON array beside `args_json` and `delegated`; `run-registry` reads it back onto
the node, `synthesizeStep` carries it onto the step, and gate enhancement walks that step as it
walks a parse-time one. Nullable with no DDL DEFAULT, NULL on every planned and inserted node and on
every contributed node whose step declared no gates. `chain_run_nodes` is `ephemeral`, so the bump
drops and recreates it and no migration is written; no durable row was discarded.

`chain_sessions` is keyed `UNIQUE (run_owner_pid, chain_id, workspace_id)`. `workspace_id` is the run's
own workspace: `TEXT NOT NULL` with no DDL DEFAULT, so a writer that omits it fails. One HTTP server
serving two workspaces can hold `chain-x` in each, and both rows persist, because the key names the
workspace. The table has no `run_number` and no `continuity_scope_id` column. The hooks loader
(`hooks/lib/db_reader.py`) selects `workspace_id AS continuity_scope_id` and `NULL AS organization_id`
so the dicts it returns to hooks keep their shape; `v_execution_status` projects `workspace_id` and
no organization column. `chain_sessions` is `derived`, so a schema bump drops and recreates it.

`chain_run_nodes.accepted_at_step INTEGER` arrived at v34 (P6.253). It holds the ordinal of the
node a run stood on when a remainder node was accepted. The per-unknown-id remainder cap counts a
remainder only when it was added since the unknown's current discovery, and it had read the node's
own position as that moment. An `append` puts a remainder at the END of the run, so one accepted
before the unknown was resolved still stood past its re-discovery and refused the re-opened unknown
a new remainder. `run-registry` reads the column back onto the node and the comparator reads it for
remainder nodes; an inserted node still counts by its position, which is exact because it lands
right after the node that declared its unknown. Nullable with no DDL DEFAULT, NULL on every planned
and inserted node. `chain_run_nodes` is `ephemeral`, so the bump drops and recreates it and no
migration is written; no durable row was discarded.

At v35 (P6.20) the hook projection key in the `chain_sessions` state document became
`currentStepReview` (it was `pendingGateReview`), and `v_execution_status.pending_gate_review`
became `current_step_review`. The key holds the review of the step the run stands on, read by the
node `resolveShownReview` names; the old name was the per-run review slot that row 3.6 deleted.
`hooks/lib/db_reader.py` reads the new names in the same commit, and the dicts
`load_active_chain_state` and `load_recoverable_chain_state` return are unchanged. No column
changed, and the view is recreated on every boot, but the bump drops the rows a process wrote
under the old key. `chain_sessions` is `derived`, and `chain_runs` is `ephemeral`, so no
`chain_runs` row older than v35 survives. That is what retired the pre-3.1 residual reader in
`run-registry.ts`. No durable row was discarded.

At v36 `resource_changes` gained `version_recorded` and `reason`. A file edited on disk records its
version before the change is logged, so the row says whether a version was written (`1`), or not
(`0`, with the persistence failure in `reason`); a file its loader refuses is logged with operation
`refused` and the loader's reason. Both columns are NULL on rows that carry no version decision:
`mcp-tool` writes, which record their own version, and the startup baseline. `resource_changes` is
`derived`, so the bump drops its rows; no durable row was discarded.

At v37 `skills_sync_manifests` lost `version` and `version_date`. Export and sync read version
history to fill them and nothing read them back. The table is `durable`, so the v37 step in
`durable-migrations.ts` declares both as dropped; every other column of every row is carried.

## Live Run Ownership and Fresh-Process Handoff

**An ordinary run does not survive its owner's death; a run paused for conversation does.**
At startup, [ChainSessionStore](../../server/src/modules/chains/manager.ts) calls
`cleanupStalePidRows()` before `loadSessions()`, including when the database port is
late-bound. It removes dead owners' `chain_sessions` projections and delegates removal
of their `chain_runs` and `chain_run_nodes` to
[DirectChainRunRegistry.deleteRunsForOwners](../../server/src/modules/chains/run-registry.ts).
For an unpaused run the handoff token lives on the deleted run row, so it is removed too.
Each removed run that had not ended, and whose owner is known to be gone, is reported like any
other removal: the ledger gets its `cancelled` rows, with `evidence_json`
`{"endedBy":"server-stopped"}`, and its verify-loop row in `verify-state.db` is released. An owner
is known to be gone when its process number is free here, or was issued before this boot. A run's
`state` records the boot and process-number space of its owner
([owner-liveness](../../server/src/modules/chains/owner-liveness.ts)); a run from another space of
this boot, or whose process refuses the signal, is deleted without an account. This bounds operational storage by live owners and prevents stale hook projections; saving
an unpaused run to SQLite does not make its token or pending review survive that startup
cleanup.

`deleteRunsForOwners` keeps every nonterminal run whose `state` carries `conversationPause`: the
user parked it on purpose and holds its recovery token, and pruning it would destroy the only thing
the token can claim. The DELETE's own predicate decides (`json_type(state, '$.conversationPause')`,
guarded by `json_valid`), so a caller in a DEFERRED transaction still writes first. The inactivity
sweep (`cleanupStaleSessions`) and run-history pruning (`pruneExcessRuns`) keep it too, and a
clear refuses it until it is aborted. Only the dead owner's `chain_sessions` projection goes.
Startup does not take the run over: `claimRunByToken()` routes a paused row to `claimPausedRun`,
which requires the exact workspace and continuity scope (NULL and `'default'` included), answers a mismatch as `unknown-token`, and writes only the owner and a successor token,
so the next restart is recoverable the same way. A cancelled row keeps an inert pause and token.

Every removal of an unfinished run goes through one record, `queueRemovedRun`: `clear`, the idle
sweep, the run limit and the startup removal above. `endedBy` on the run's ledger row says which,
or `abort`. A run another server claimed is evicted without it, and keeps its verify-loop row even
when this server cleared its own copy first, since that run lives on. Two
removals are outside this and write nothing: a `SCHEMA_VERSION` change, which rebuilds the
ephemeral tables including the ledger, and the ledger's 5,000-row cap. The hooks' own row in
`hooks-state.db` is written and removed by the Python hooks, not by the server.

For an unpaused run, the supported rolling handoff uses compatible processes sharing the
same database:

1. While the original owner is alive, persist the run and mint its handoff token.
2. Start and initialize the replacement process while the original owner is still alive,
   so its startup cleanup preserves the run.
3. Stop the original owner, then submit `prompt_engine(claim_token: token)` to the
   initialized replacement. `claimRunByToken()` transfers `run_owner_pid`, clears the
   single-use token in the same update, and reconstructs the run from its stored rows.

The [registered transport control](../../server/tests/integration/gates/structured-gate-verdict-flow.test.ts)
(`built rolling cold hydration retains frozen authority after private catalog changes`)
uses this chronology on STDIO and Streamable HTTP. It checks that the fresh process
owns the run and retains the pending review's frozen semantic context after the live
gate definition changes. For an unpaused run it does not establish stop-old-first restart
continuity: initializing the replacement after the original owner dies prunes the run before
a claim can hydrate it. The same file's `conversation pause, …` tests measure the paused path
with real processes on both transports (two stop-old-first recoveries, replay and foreign
workspace refused, a default launch, live handoff then abort). The optional evaluation archive below
preserves separate evidence; it does not restore an operational run or its token.

While a run is paused, its `chain_sessions.state` document carries two more keys for hooks:
`conversationPause` (`{kind, nodeId, pausedAt}`) and `owed` (`[{kind, nodeId, step,
review?: {kind, phase}}]`, from the same `deriveObligations` the reply packet uses, so a hook
and a reply cannot disagree about what the run owes). An unpaused row keeps its exact key set,
and neither key carries the token. A dormant run is projected only while paused.
`v_execution_status` does not extract them; hooks read `chain_sessions.state` directly.

## Gate History and Calibration Evidence

`execution_records.gate_verdicts_json` carries operational per-gate review results,
including structured semantic observations and their revision/target bindings. Same-call
capture and later verdict submission use the existing JSON surface. The table remains
ephemeral and workspace-scoped: pruning or schema recreation can remove those records.
An execution-history projection is therefore not a durable calibration receipt.

The opt-in [evaluation archive](../../evaluations/README.md#private-storage-and-replay)
stores frozen gate/suite/evaluator references, target and report bytes, attempts, grades,
and reviewed promotion receipts under a caller-selected private filesystem root.
Calibration and promotion replay verify the full declared dependency graph and
re-adjudicate archived reports without using operational history. Missing or corrupt
archive evidence refuses replay. Removing disposable runtime state does not remove
files held in that separate archive.

Resource `version_history` and its existing byte trees remain authoritative for resource
revisions. Private calibration cases and expected labels belong to the caller's archive;
the public resource carries only an opaque suite association. Calibration adds no table,
column, schema migration, or default server dependency. Existing JSON history retains
its declared retention; the optional archive supplies the durable evidence boundary.
See [How to Calibrate a Semantic Gate](../guides/semantic-gate-calibration.md) for the
operator workflow and the distinction between a reviewed receipt and a resource write.

## Durable Tables Migrate, Caches Rebuild — Four Tables Are Durable

`objects` and `version_entries` joined this list at v29; the reasoning below is why the
classification, not the DDL, is the risky part of that bump.

`version_history` holds rollback snapshots that nothing regenerates. `skills_sync_manifests` drives
orphan detection, and `applySyncPrune` deletes directories listed in it — losing it turns a prune
into either a no-op or a deletion of the wrong thing.

**One prune, one bound, both writers.** `maxRowsPerResource: 50` in the contract is the bound an
unconfigured workspace gets; `versioning.maxVersions` replaces it. Both writers trim through
`pruneVersionHistory` (`cli-shared/version-history-rows.ts`), which keeps the NEWEST N and takes
the bound as an argument — it resolves no default of its own. The server passes its resolved
`VersioningConfig`; `cpm` passes `resolveConfiguredMaxVersions(workspace)`, which reads the
workspace config document's `versioning.maxVersions` through the same reader `cpm config` uses,
and falls back to 50 for a file that reader refuses. Until 2026-09-21 the CLI
bound a hardcoded 50 into every request, so a workspace set to keep three kept three after an MCP
edit and fifty after a `cpm rollback` — against one file. `retention.ts` enforces no
`maxRowsPerResource` for exactly this reason: a generic sweep would know only the declaration.

**Durable is not unbounded: the rows are reclaimed by the delete of the resource they describe.**
Its declared retention is per-resource (`maxRowsPerResource`), which bounds a LIVE resource's
history and says nothing about a dead one's — and until the four `resource_manager` delete handlers
called `VersionHistoryService.deleteHistory`, nothing did. Rows of a deleted resource stayed
forever: unreachable, because every reader resolves the resource before the row, and inherited by
the next resource created under that id. Both delete surfaces purge now, over one subtree predicate
(`RESOURCE_SUBTREE_MATCH`, `modules/versioning/history-key.ts`) so a chain takes its steps'
`chain/step` rows with it. The residual leak is cross-surface, not per-surface: rows written under a
workspace id the other surface does not resolve are not reached by its delete.

A schema bump treats the two kinds of table differently. `ephemeral` and `derived` tables are
simply dropped and recreated from `applySchema()`. `durable` tables go through a snapshot: the
engine reads their rows into memory, applies the migration steps for the version range, drops every
table, runs `applySchema()`, and restores the migrated rows. **Do not "optimize" this into skipping
durable tables during the drop.** `applySchema()` uses `CREATE TABLE IF NOT EXISTS`, so a table that
is never dropped is never recreated and its DDL freezes permanently. The decision record is
[ADR 0005](../adr/0005-runtime-state-lives-in-one-sqlite-file.md).

**A migration step is a pure transform over the snapshot, never SQL.** `DURABLE_MIGRATIONS`
(`infra/database/durable-migrations.ts`) is the registry; each `DurableMigration` carries
`toVersion`, the durable `tables` it rewrites, an optional `droppedColumns` map, a `summary`, and
`migrate(snapshot) → snapshot`, which must not mutate its input. An upgrade from version `v` runs
the steps with `v < toVersion <= SCHEMA_VERSION` in ascending order. Because a step sees rows and
not a live database, it can be tested without one, and a rename is carried by a step that moves the
value rather than discovered as a missing column.

**The restore is strict.** For each durable table the columns restored are the union of keys over
its snapshot rows. A column that no longer exists in the new table, and that no step lists in
`droppedColumns`, throws naming the table and the columns, and the transaction rolls back: the file
stays at its old version with its rows. A column that was removed on purpose is therefore a
declaration, not an accident. Adding a `NOT NULL` column with no default makes the restore throw
too, unless a step supplies the value, so that change needs a step.

**Migrations start at `MIGRATION_FLOOR` (v35).** A database older than the floor is refused at
startup, file unchanged, with a message that names the path, both versions and the two remedies:
move the file aside (a fresh one is created on the next start) or open it once with an earlier
release that still upgrades it. Below the floor no step exists to run, so the engine refuses rather
than guess.

**An upgrade is backed up first.** Before the transaction opens, the engine writes
`<db>.v<version>.bak` (a `VACUUM INTO` a `.tmp` file, renamed over the backup; only the latest
backup is kept beside the database). It happens outside the transaction because SQLite refuses
`VACUUM` inside one, and a backup that cannot be written stops the upgrade before anything changes.
There are no down migrations; the backup is the way back.

**The whole sequence is one `BEGIN IMMEDIATE` transaction**, from the version read through the
restore, and `applySchema()` writes the new `schema_version` row inside it. A restore that throws
rolls back the drop and the apply with it: the file keeps its old tables, its durable rows and its
old version, and every later start fails the same way until the change ships a migration step. Before
2026-10-12 the steps ran unwrapped, so a failed restore left the file at the new version with the
durable table empty, and the next start read it as current. Reading the version under the write
lock also serializes two processes starting on one file: the second waits out `busy_timeout`, then
sees the version the first committed. Nothing in the sequence may commit implicitly (`VACUUM`, a
`journal_mode` change); `journal_mode=WAL` is set in `initialize()` before the transaction opens.
Covered by `tests/integration/database/schema-recreate-atomicity.test.ts`.

## The Object Store Is Additive — Schema v29

`objects` holds raw file bytes keyed `(tenant_id, workspace_id, hash)`; `version_entries` is the manifest, one
row per `(version row, path)`, and it IS the tree. `version_history.tree_hash` is a nullable cache
over that manifest — the manifest is authoritative — and NULL means the row is projection-only.

`version_history.tree_origin` records which root class the recorded bytes were read FROM, using
the file-set enumerator's vocabulary: `primary` | `overlay` | `bundled` | `unknown`. The enumerator
(`shared/utils/resource-file-set.ts`) stays the SSOT — there is no `CHECK` constraint here, because
a second copy of a vocabulary is a second thing to keep in step. It exists because a restore is not
root-agnostic: bytes recorded from the **bundled** catalog restore into the workspace as a NEW
override, which is a different act from restoring a workspace file over itself, and the preview has
to say so. It cannot be derived at restore time — roots are resolved per process, so a row written
under one root layout would be re-classified under another. `tree_origin` is NULL exactly when
`tree_hash` is; the two are one fact and ship in one schema version for that reason.

### The config file is a checkpointed resource too

`version_history.resource_type` is a bare `TEXT` with no `CHECK`, and since ruling R53 it also
carries the literal `'config'`, with `resource_id = 'config'`. No schema change was needed — the
same widening `'category'` took at P4.7.

Four things make it different from the four resource types, and all four are deliberate:

- **Its `workspace_id` is a location, not a workspace.** It is `config:` plus a 16-hex digest of the
  config file's symlink-resolved directory (`shared/utils/config-scope.ts`, `configWorkspaceId`),
  because config is the only checkpointed thing whose writers do not share a working directory:
  `cpm` runs from the operator's cwd and `system_control … persist: true` from the server's install
  path, and a cwd-derived workspace id made those two histories for one file. Every reader and
  writer calls that one function; a config request reaching the generic workspace guess is refused
  by name, because the guess's correction keys on `resource_type`/`resource_id` and every
  workspace's config shares the same pair — it would serve another project's history. Two
  workspaces on one `state.db` are still two directories, so they are still isolated. Config rows
  that predate the digest carry only a basename, so the v38 upgrade filed them under
  `legacy:<name>`; the next config write records the current file as a fresh version 1.

- **It is not a `ResourceType`.** Only `cli-shared/version-history-types.ts`'s union gained the
  literal. The published `resource_manager` union did not: config stays read-only over MCP, as it
  has been since #312, and `cpm config history` / `cpm config rollback` are the whole surface. The
  versioning domain's own union did not either, because it keys `resourceFileSet`'s entry-filename
  table and config has no resource root, no entry filename and no loader to enumerate.
- **Its `snapshot` is not a projection.** It holds `{filename, size, hash}` and nothing else. There
  is no `SnapshotContract` for config, because the file's BYTES are the version — a `.jsonc`
  document's comments are part of what an operator is restoring, and no projection carries them.
- **A row with no tree is therefore unrestorable, and says so.** Every other type degrades to its
  projection when `tree_hash` is NULL; config refuses by name instead, because falling back would
  mean inventing a document. That asymmetry is the price of storing nothing but a digest, and it is
  checked rather than documented (`cli-shared/config-restore.ts`).

Which file gets recorded is the file that was written — `resolveConfigPath` on the CLI side,
`configManager.getConfigPath()` on the server side. There is no overlay layering for config: one
path is resolved, it is both what was read and what is written back, so a restore's destination is
never a different tree and `tree_origin` is always `primary`.

### What writes a tree, and when

`cli-shared/object-store.ts` is the sole writer of both tables. It lives there, rather than beside
the server's versioning service, because both writers of `version_history` must produce the SAME
`tree_hash` for the same files and `cli-shared/` is the only layer the server and `cpm` can share.
It opens no transaction of its own: every statement runs inside the caller's existing
`BEGIN IMMEDIATE`, in foreign-key order — objects, then the manifest, then the row's `tree_hash`
and `tree_origin`. That is invariant WRITE-1: an object insert is always in the same transaction as
the reference that justifies it, so a crash between them leaves neither.

**The file READS are outside that lock, and `recordTree` is synchronous.** `readResourceTree` reads
and hashes the bytes before the caller takes the lock; `recordTree` then runs SQL only. Nothing
read needs the lock — objects are content-addressed, so a file that changes between the read and
the commit produces a different tree rather than a wrong one — and holding a write lock on a file
two processes share across disk I/O blocks the other one for as long as the disk takes. It is also
what lets `cpm` share the recorder at all: that path is a fully synchronous `DatabaseSync`.

The files it stores are the ones `resourceFileSet` enumerates, and it never enumerates for itself —
one answer, shared by the recorder and any later restorer. Finding the resource from a type and an
id is a third party's job again: `runtime/resource-roots.ts` builds a `ResourceFileLocatorPort` from
`resolveResourceRoots` and the composition root threads it into each tool's `VersionHistoryService`,
so root precedence keeps its one owner.

**A row that records no tree is a degradation, not a failure.** An over-limit file (1 MiB per file,
8 MiB per resource), an unreadable one, a resource no root holds, or a service with no locator
leaves `tree_hash` NULL and emits one `warn` naming the resource and the reason. The version row is
the thing nothing regenerates; refusing to write it because its bytes were too large would trade a
degraded rollback for a lost version. A SQLite failure is the other case and propagates, rolling the
caller's transaction back.

**A row gets a tree exactly when the bytes on disk at record time ARE that row's state**, and only
its caller knows that — so the answer is a per-row parameter, never a match against the bridge
row's description text, which is presentation deciding durability.

On the SERVER, `recordEditResult` appends the prior live state and then the produced state, and
BOTH appends run at commit time, after the produced files are on disk. So the produced row
qualifies and the bridge row does not: a tree on the bridge row would describe the produced bytes
under a row whose snapshot is the prior state.

**`cpm rollback` reaches the same rule by interleaving the write between its two rows.** It used
to record both rows and restore the files afterwards, which left the file it produced described by
no row at all: measured 2026-09-21, `Rollback to v1` carried `tree_hash` NULL while the bytes on
disk hashed to something nothing had recorded, so `cpm history` listed a state a later rollback
could not reproduce. `rollbackVersion` now takes the restore as a callback
(`RollbackRestore.apply`) and drives it between the two appends: the prior-state row is written
while the disk still holds the prior bytes, and the produced row once the restored bytes are
there. Both rows carry the tree of the state they describe, and neither carries the other's.

That ordering also gives the two rows the server's atomicity. `recordCheckpointedWrite`
(`cli-shared/checkpointed-write.ts`) runs the restore and the produced append as the `mutate` and
`commit` steps of the same `ResourceMutationTransaction` every server processor uses, so a failed
restore claims nothing and a failed record puts the files back byte-identical. The prior-state row
is deliberately OUTSIDE that transaction: it describes a state that genuinely existed, which is
true whether or not the write that follows succeeds — and after a rolled-back write the files are
once again exactly what it describes.

Pinned by `tests/integration/versioning/cli-tree-parity.test.ts` (both rows' manifests, the
already-current case, a failed restore, a failed record, and the command's own wiring) and by
`tests/e2e/cli-rollback-parity.e2e.test.ts`, which drives the BUILT `cpm` binary against the
server's own `state.db` and hashes the files afterwards. The same file asserts that a `cpm` write
and a server write of identical files produce an identical `tree_hash` — one enumerator, one
hasher, one recorder, reached from both sides.

**One projection per resource type, read by both surfaces.** A version row's `snapshot` is a
`SnapshotContract` projection. For every type — prompt, gate, framework and category — what that
projection RECORDS lives in `src/modules/versioning/projections/`, which both `mcp/tools/**` and
`cli-shared/` import;
the tool-layer contracts keep only `restore`, which rebuilds a write model whose type is a tool-layer
one. `cpm rollback` of a gate or a framework therefore records the state it replaced in the same
shape `resource_manager` would, and no longer writes a "Bridge: prior live state" row for a
server-written resource. Until 2026-09-21 it passed the raw YAML map instead — measured on one gate,
`{id,name,description,type,severity,guidanceFile}` against the server's
`{id,name,type,description,guidance}` with the markdown body inline — so the two could never compare
equal and every such rollback bridged.

**The prompt projection joined them on 2026-09-21, and what it cost was bundle, not layering.**
`canonicalPromptSnapshot` takes a loader-RESOLVED prompt (`userMessageTemplate` inlined, where
`prompt.yaml` holds only `userMessageTemplateFile`), so building its input needs the prompt loader.
`cli-shared/prompt-projection.ts` runs `PromptLoader.loadFromDirectories` +
`PromptConverter.convertMarkdownPromptsToJson` — the pair `PromptAssetManager.loadAndConvertPrompts`
runs, used whole rather than reached past, because the WALK is what sets a prompt's `category` from
its folder and `category` is a projected field. Measured: the dev `cpm` bundle went 918,220 B →
986,048 B, **+66.2 KB**, against the 1,000,000-byte `DEV_BUNDLE_BUDGET_BYTES` (13,952 B of
headroom); the shipped minified budget is untouched. Writing a second, YAML-shaped prompt
projection instead was the shape this arc exists to remove: a differently-shaped snapshot can never
hash-compare equal, so every server edit of a `cpm`-written prompt would have bridged forever.

A prompt the loader cannot serve is not recorded as if it had been projected: the row is written
through the same projection over the raw entry file, so the key set and ORDER still match, and the
reply carries a `snapshot_degraded_reason` naming what is missing.

**`cpm create`, `cpm toggle` and `cpm link-gate` record through the same ordering as of
2026-09-21.** A create records the produced state as version 1 with no prior-state row — nothing
existed to bridge, which is the server's own create rule — and a toggle or a gate link records as
an edit, bridging the pre-write state first if it was not already the newest row. All run their
append as the write's `commit`, so a failed record restores every target: for a create that means
removing the directory the transaction captured as absent. They therefore leave a row the server's
next edit does not have to bridge — driven in
`tests/e2e/cli-create-records-a-version.e2e.test.ts` and
`tests/e2e/cli-toggle-records-a-version.e2e.test.ts`, each with an out-of-band-edit twin as the
positive control for the missing bridge row, and in both directions: a `cpm`-created prompt takes
a server edit with no bridge, and a server-written prompt rolls back from `cpm` with no bridge.

**A row's description names the surface that wrote it.** `createRowDescription(surface)` /
`updateRowDescription(surface)` (`modules/versioning/snapshot-contract.ts`) are the one owner, so a
`cpm` row reads `Created via cpm` / `Update via cpm` and a server row is unchanged. They were a
pair of constants that `cpm` reused, which put `resource_manager` on every row `cpm` wrote — in the
one sentence a history is consulted for, and the two surfaces undo differently.

What still records nothing says so rather than staying silent, in `--json` and in the text, with
the reason: a created or toggled style (styles carry no version rows on either surface), and any
write in a workspace with no `state.db` (the CLI never authors that schema). A silent non-record is
the shape this arc removes.
`tests/integration/versioning/cpm-write-records-a-version.test.ts` is the gate that fails the
moment a still-blocked command starts recording, or a recording one stops.

`cpm delete` purges the subtree, `cpm rename` re-keys it, and `cpm move` leaves it alone because a
category move does not change the id a history row is keyed on. Those three are complete, not
missing a row. The whole classification is enumerated from the command registry, with the open
entries stamped, by `tests/integration/versioning/cpm-write-records-a-version.test.ts`: a command
that starts writing resources without a classification fails there, and so does an entry whose
stated blocker no longer holds.

**Losing every object degrades rollback to the projection path; it never loses history.**
`version_history.snapshot` keeps holding the projection every reader already reads, and it is not
retired, not deduplicated into the store, and not backfilled. That is the whole reason a garbage
collector may sit in front of `objects` at all: its miss path is the shipping code. Read any
proposal to retire `snapshot` as a proposal to put a sweep in front of unrecoverable data.

**Objects are keyed per workspace, not globally.** One `state.db` serves every project on the
machine, so a global hash key would make one workspace's blob the storage for another's identical
file. Cross-workspace dedup is what is given up; in exchange no surface exists, even in principle,
on which one workspace could observe that another holds a given byte sequence. `tenant_id` and
`workspace_id` here are the values the owning `version_history` row carries — resolved once and
passed down, never re-derived in the store.

**The foreign keys are declared, enforced, and now asserted — and the three are different
things.** `rg "foreign_keys"` over `server/src` and `cli/src` used to return nothing, and the
obvious reading of that absence was wrong: `node:sqlite`'s `DatabaseSync` enables foreign key
constraints **by default**, and both openers that WRITE `state.db` are `DatabaseSync`. Measured
2026-09-20 — `PRAGMA foreign_keys` reads `1` on a fresh connection.

Enforcement was therefore inherited from the driver rather than owned by this repository, which is
not a state a v29 invariant may rest on. `STATE_DB_WRITER_PRAGMAS`
(`shared/utils/runtime-state-location.ts`) now carries `PRAGMA foreign_keys = ON` beside the shared
`busy_timeout`, and both writers apply the whole list. **Be honest about what that line proves:
removing the `foreign_keys` line changes no behaviour on this driver, and no test goes red when it
is deleted.** It is an assertion, not a fix — what it buys is that a driver default change, a different Node, or a new
opener written from that list cannot silently withdraw the guarantee.

Every opener of `state.db`, and its foreign key posture:

| Opener                                  | Driver               | Posture                                  |
| --------------------------------------- | -------------------- | ---------------------------------------- |
| `infra/database/sqlite-engine.ts`       | `node:sqlite`        | ON — applies `STATE_DB_WRITER_PRAGMAS`   |
| `cli-shared/version-history.ts` (`cpm`) | `node:sqlite`        | ON — applies the same list               |
| `hooks/lib/db_reader.py`                | `sqlite3`, `mode=ro` | off (driver default); read-only, so moot |

`hooks/lib/hook_state_store.py` and `hooks/lib/verify_active_store.py` open `hooks-state.db` and
`verify-state.db`, which are different files with different schemas.

Two consequences that only show up at a schema bump: `restoreDurableTables` replays
`DURABLE_TABLE_NAMES` in declaration order, so `objects` and `version_entries` must stay declared
**after** `version_history` in `table-contracts.ts` or the restore is refused; and `dropAllTables`
drops in `sqlite_master` order, which reaches `version_history` first and cascades the manifest
empty before either new table is dropped. Both are pinned by
`tests/integration/database/durable-round-trip.test.ts`, which is generated from `TABLE_CONTRACTS`:
it seeds one row in every `durable` table, runs the recreate, requires every row back
byte-identical, and **fails when a durable table has no seed** — so the next durable table anyone
adds is covered by a red run rather than by someone remembering. It also reads the foreign key
edges out of the engine's own DDL and checks the declared restore order against them.

**Do not read enforcement as "the cascade prunes entries for us."** It is still a per-connection
setting, so any opener that turns it off writes into the same file. The startup referential check
is what finds what such an opener left behind.

**Every path that removes rows of `version_history` or `version_entries` also sweeps that workspace's
orphaned objects, in the SAME transaction.** An object is reachable only through
`version_history → version_entries → objects`; nothing enumerates the table and there is no
maintenance pass, so bytes whose last manifest row is gone are unreachable and unreclaimable. The
sweep is `sweepUnreferencedObjects` (`cli-shared/object-store.ts`): `NOT EXISTS` against
`version_entries`, scoped to one `workspace_id`, re-derived every time rather than tracked in a
refcount column a crash could drift. Four callers, and the predicate has to name BOTH tables to
find them all — one of the four deletes no `version_history` row at all:

| Path                                                  | Where                                                          |
| ----------------------------------------------------- | -------------------------------------------------------------- |
| prune, on every append (both writers)                 | `pruneVersionHistory`, `cli-shared/version-history-rows.ts`    |
| `deleteHistory`, from a delete of an id's last copy   | `modules/versioning/version-history-service.ts`                |
| `cpm`'s `deleteVersionRows`                           | the `delete_history` dispatch, `cli-shared/version-history.ts` |
| the startup referential repair (deletes ENTRIES only) | `SqliteEngine.repairVersionTrees`                              |

The `NOT EXISTS` clause is the guard; the foreign key is the backstop. Both matter and they are not
interchangeable — a sweep relying on the constraint would RAISE on a referenced object and abort
the caller's whole transaction, taking its `version_history` deletes with it.

**A rename is GC-neutral and needs no sweep.** `renameSubtree` re-keys `resource_id`/`version`
only; entries key on `version_row_id` and objects on content, so neither moves. Pinned by
`tests/integration/versioning/object-gc.test.ts`, which compares both tables as one value across a
rename — "rename touches history" otherwise invites a speculative fix.

**No backfill of pre-v29 rows, deliberately.** Materialising a tree from a projection would
fabricate file bytes that never existed on disk, which is worse than a NULL. Old rows keep
restoring the way they always did.

## Schema Compatibility and Initialization

**An engine refuses a newer database rather than recreating it.** Its durable-table inventory
cannot preserve tables introduced by a later generation. `SqliteEngine` checks compatibility before
changing WAL mode, tables, views or repair state, on both STDIO and Streamable HTTP startup. The
error names the database path, observed and supported versions, and the compatible-runtime or
isolated-`MCP_RUNTIME_ROOT` remedy. This changes startup policy without a schema-version bump.

`schema_version` must be a table containing exactly one positive safe-integer version. Empty or
multiple records, invalid values, wrong shape and unreadable authority refuse initialization. Missing
authority means a fresh database only when no application tables or views exist. Fresh creation and
current-version reopening are supported. An older database at or above `MIGRATION_FLOOR` is backed
up and upgraded, carrying the declared durable tables through migration steps and a strict
snapshot/drop/recreate/restore (see [Durable Tables Migrate, Caches Rebuild](#durable-tables-migrate-caches-rebuild--four-tables-are-durable));
one below the floor is refused at startup with the file unchanged. Failure clears initialization state and closes
the handle; if closing also fails, the original initialization error remains the reported failure.

The connection's `busy_timeout` and `foreign_keys` pragmas (`STATE_DB_WRITER_PRAGMAS`) are set
before the first read, so a start that meets another process's lock waits up to
`STATE_DB_BUSY_TIMEOUT_MS` instead of failing at once. A read that still times out says the file
was locked and is not damaged; the compatible-runtime remedy above is reserved for an authority that
is missing, malformed or newer.
Every initialization failure names the `state.db` path: one that cannot be opened (an uncreatable
directory, a directory at the file's path) says what to check, and any other failure that did not
already name the file is prefixed with it, the original error kept as `cause`.

**The check belongs to initialization, not every operation.** An already-open process does not
revalidate a schema another writer replaces. Legacy binaries without this guard can still recreate
a newer database and discard durable tables they do not know. Isolate or retire incompatible writers;
changing client homes alone does not isolate a shared runtime root. Forward upgrading can preserve
surviving history, but cannot recreate missing historical object bytes. Recovery requires a coherent
backup and durable-table inventory, then verification on a copy before coordinated compatible writers
resume. See [Recover a shared runtime](../guides/troubleshooting.md#recover-a-shared-runtime-after-schema-incompatibility).

## A Version Number Is an Identity, and Schema v28 Enforces It

`idx_version_history_key` is UNIQUE on `(workspace_id, resource_type, resource_id, version)`: versions
are numbered per workspace, and the owner is not part of the key. Every
reader of `version_history` selects by version — `getVersion`, `compareVersions`, `rollback` — so
two rows sharing one meant a rollback restored whichever row SQLite reached first.

They could. A resource's history rows survive its deletion by design, so an id can carry history
while nothing serves it, and the CLI's `rename_history` re-keyed a resource onto a new id with a
bare `UPDATE ... SET resource_id`: renaming onto such an id merged two sequences and left two rows
claiming to be v1. The producer moved with the index — a rename now renumbers the incoming rows to
continue after the target's newest version, in one transaction, and a target with no history is
re-keyed with its numbers untouched.

Both writers take the key the same way, and each does it atomically: the newest row and the INSERT
that consumes its number run inside one `BEGIN IMMEDIATE`, because the number read is the number
written back and a second connection committing between the two makes the INSERT land on a stale
maximum.

That one read now answers two questions, which is why it selects the row rather than `MAX(version)`:
what number comes next, and whether this snapshot is the one already stored. When
`hashCanonical(snapshot)` — `shared/utils/hash.ts`, the single identity rule both writers import —
matches the newest row's, no row is inserted and the existing version is returned. The equality
decision sits INSIDE the lock for the same reason the numbering does: decided above the `BEGIN`,
two processes could each compare against a newest row the other was about to replace and each
conclude "unchanged", leaving a real change recorded by neither.

**A stored hash must hash what each writer stores, not one uniform projection.** Three of the four
`SnapshotContract`s canonicalise through `canonicalizeSnapshot`; the prompt contract deliberately
does not, because `id` and every `SNAPSHOT_PRESERVED_FIELDS` member sit outside its
`projectedFields` and would be dropped — re-bridging every prompt row already on disk. Anything
that later persists a `snapshot_hash` column has to take each writer's own stored text as its
input, or prompts and the other three resource types will disagree about what a snapshot IS.

Until then the two writers disagreed about what "unchanged" meant. The server used
`isDeepStrictEqual` and let the answer gate only the BRIDGE row, inserting the produced state
regardless; the CLI compared `JSON.stringify` output, which is key-order sensitive, so a snapshot
the server had written read as different data to `cpm`. One rule, imported by both, is what makes
their rows interchangeable.
`DatabasePort.transaction(fn, 'immediate')` is the shared helper; the default stays `deferred`,
which takes no lock until the first write and is correct only for a body that reads OR writes. No
retry loop — a contender waits on the lock, and how long it waits is `busy_timeout`.

**The predicate for which mode a transaction needs is "does it read before its first write".** Only
then is there a lock to upgrade, and an upgrade race is the one `busy_timeout` cannot rescue, since
waiting does not resolve it. Measured rather than assumed: the statements
`ChainManager.persistSessionsOrThrow` issues begin `DELETE, DELETE, SELECT`, so it holds the write
lock before it reads anything and is correct as `deferred` — `tests/integration/database/
transaction-lock-mode.integration.test.ts` records that order and fails if a `SELECT` moves to the
front. `skills-sync`'s manifest batch opens with a `DELETE` for the same reason. An IMMEDIATE lock
costs readers nothing: under WAL a reader still sees the last committed snapshot, which is what lets
the Python hooks keep reading while the server writes.

**A chain-run persist that fails throws to its caller, unless the failure is a held lock.** The
store's persists run one at a time (each waits for the one in flight, since the write awaits inside
its transaction), and the only failure the store logs and continues past is `SQLITE_BUSY`/
`SQLITE_LOCKED` after `busy_timeout` — transient, because every persist rewrites the whole live
set. A constraint violation recurs on every persist, so it reaches the tool call as an error rather
than being logged while every later save of the process is lost (R74).
Three save classes follow from that: the store's awaited mutators reject on every failure but a
held lock, and the rejection is the tool call's error; `replaceRemainder` and
`applyUnknownObservations`, whose reply renders what they wrote, reject on a held lock too; a
background persist (a lifecycle promotion, or the final save at shutdown) has no caller waiting,
so its failure is logged with the context that started it.
An awaited mutator whose save rejects puts memory back where the rows are before the error
reaches the caller (R87): each takes a copy of what it is about to change, and
`persistMutation` restores that copy and rethrows. A run a failed cancel could not write is still
`working` in memory, so a retried cancel writes rather than answering "already cancelled" from a
change the rows never received. A held lock keeps the change in memory, because the next persist
writes it.
What a copy cannot take back runs only after the persist returns (R93): clearing a removed run's
step results, the run-ended and session-cleared callbacks, and recording a
captured step's result. A clear or a create whose save rejects therefore releases nothing, and its
retry releases once. Two mutators interleaving between one's copy and its rejected persist roll
back together (accepted, as of 2026-09-27 · flips when a mutator-level lock or per-field restore
lands).

**Both connections set `busy_timeout` from one constant**, `STATE_DB_BUSY_TIMEOUT_MS` in
`shared/utils/runtime-state-location.ts`, beside the two path segments and for the same reason: the
CLI opens its own connection and cannot import `runtime/`, so two hand-typed values would drift and
the pair would disagree about how patient this file is. Unset, a connection takes SQLite's default
of 0 and loses every race outright — WAL lets readers and one writer coexist, it does not make two
writers coexist, and this file has three openers. The Python hooks are the third; they open
read-only and inherit `sqlite3.connect`'s own 5-second default, the same number by coincidence
rather than by contract, so changing the constant means checking `hooks/lib/db_reader.py` too.

**The two lines of `STATE_DB_WRITER_PRAGMAS` are not equally inert, and until 2026-09-21 nothing
said so.** Deleting the whole loop from the CLI's `openStateDb` left 501 tests green, which read
as "the list is decorative" — true of `foreign_keys` on this driver, false of `busy_timeout`, and
the two were indistinguishable. `tests/integration/database/cli-state-db-busy-timeout.test.ts`
closes that half behaviourally: a child process holds `BEGIN IMMEDIATE` for 300 ms and a real CLI
entry point (`deleteVersionRows`, reached by `cpm delete`) must WAIT for it and succeed, with a
zero-patience connection against the same held lock as the positive control. `openStateDb` is
private and closes its connection before any caller could read a pragma off it, so an observable
probe is the only honest one.

At v28 the startup upgrade renumbered colliding `version_history` rows between the snapshot and
the restore, deterministic by `created_at` then `id`, keeping every row and every chronology, and
logged one line with the count. Without it the restore would have hit the new index and aborted
startup. It ran as code in the engine, with no dual write and no flag; a v28 database cannot
produce a duplicate, and nothing was discarded. The engine now upgrades only from `MIGRATION_FLOOR`
upward, so a v28 database is refused rather than renumbered; the same repair on today's engine is a
migration step.

## Identity Columns: `workspace_id` Isolates, `tenant_id` Names the Owner

Three columns carry identity, and each answers one question.

| Column          | Answers                  | Value                                                                                             | Tables                                                                                                                               |
| --------------- | ------------------------ | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `workspace_id`  | where a row belongs      | `<label>-<8 hex>`, a config file's `config:<digest>`, or `legacy:<old tenant_id>`                 | `kv_state`, `version_history`, `objects`, `version_entries`, `chain_sessions`, `chain_runs`, `execution_records`, `resource_changes` |
| `tenant_id`     | who owns the row         | `'local'` until authentication exists; the `--organization-id` flag or an HTTP organization claim | `kv_state`, `version_history`, `objects`, `version_entries`, `execution_records`, `resource_changes`                                 |
| `run_owner_pid` | which process owns a run | the server PID                                                                                    | `chain_sessions`, `chain_runs`                                                                                                       |

No read selects rows by `tenant_id`: it is recorded on write, and where it sits in a key or a join
(`objects`, `version_entries`) it is carried from the parent row. The workspace is the column a
read or delete scopes by. `organization_id` exists in no table. `workspace_id` is
`NOT NULL` with no DDL DEFAULT in `kv_state`, `version_history`, `objects`, `version_entries` and
`chain_sessions`, so a writer that omits it fails; it is nullable in `chain_runs`,
`execution_records` and `resource_changes`. `run_owner_pid` also carries **no `DEFAULT`** — a run
owner is known at every write site, and a default of `'default'` would make the column name a lie
for exactly the rows hardest to explain.

`resource_changes` records `workspace_id` on write, and its reader (`getChanges`) applies no
workspace filter; the other scoped tables filter every read on it.

An organization claim never becomes the workspace: `resolveContinuityScopeId` reads the
`continuityScopeId` or `workspaceId` and falls back to `'default'`, and `resolveTenantId` reads
`organizationId` and falls back to `'local'` (`shared/utils/request-identity-scope.ts`). In the
`locked` identity mode the launch workspace always wins, and with none every request resolves to the
`'default'` workspace; an organization only names the owner.

### How a workspace id is derived

`deriveWorkspaceId` (`shared/utils/project-scope.ts`) returns `<label>-<8 hex>`. The hash is the
sha256 of the real path of the git common directory, found by walking the filesystem with no child
process: a `.git` directory is itself the common directory, and a `.git` file (a linked worktree)
names a git directory whose `commondir` points at it. A repository's root, its subdirectories and
its linked worktrees therefore share one id, and two projects whose folders share a name do not.
Outside git the hash is taken over the real path of the directory. The label is the main checkout's
folder name. The directory is `CLAUDE_PROJECT_DIR`, else the working directory. A `--workspace-id`
flag or `identity.launchDefaults.workspaceId` is used verbatim and outranks the derivation.

A config file's history is keyed by `configWorkspaceId` instead (see the config section above).

### Rows written before the v38 upgrade

The v38 step (`DURABLE_MIGRATIONS`, `durable-migrations.ts`) re-keys every `version_history`,
`objects` and `version_entries` row to `tenant_id = 'local'` and `workspace_id = 'legacy:<old
tenant_id>'`; a row already under `config:<digest>` keeps that value. The upgrade writes
`<db>.v<previous-version>.bak` first. Nothing adopts a `legacy:` row: the migrating process cannot know which
project root a basename named. `resource_manager` `history` and `compare` read one when called with
`source_workspace: "legacy:<name>"`. That read looks the prompt up in today's catalog first, so the
history of a renamed or deleted id stays in the file and is not reachable through the tool.

The upgrade recreates `kv_state`. Framework selection and gate enablement start from configuration
under the new workspace id. Finish active chains first because the upgrade also recreates run state.

## Workspace Isolation: How Each Table's Scope Arrives

Every table that declares scope columns populates them:

| Table               | How its scope arrives                                                                                                          |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `kv_state`          | `SqliteStateStore` binds the scope's tenant and workspace on save, and loads and deletes by workspace                          |
| `resource_changes`  | `defaultScope` on the tracker; the watcher fires with no request to thread                                                     |
| `chain_sessions`    | `defaultScope` on `ChainSessionStoreOptions`, bound in `projectToHookView`; the run's own workspace in `workspace_id`          |
| `chain_runs`        | merged `runScope` — PID decides `run_owner_pid`, workspace fills `workspace_id`                                                |
| `chain_run_nodes`   | none of its own — scope travels via `session_id` to its `chain_runs` parent row                                                |
| `execution_records` | the append's scope: `resolveTenantId` for `tenant_id`, `resolveContinuityScopeId` for `workspace_id`; every read filters on it |
| `version_history`   | scope injected into the service; every query binds `workspace_id`, every insert also binds the tenant                          |

**`version_history` moves reads and writes together.** Scoping the writes alone would break version
numbering, because `MAX(version)` would read a different set than the INSERT wrote into.

### Changing a Durable Table's Schema

`src/infra/database/durable-schema.lock.json` records `schemaVersion` and a sha256 per durable
table over its normalized `CREATE` statements (the table and its indexes), plus `previous` once a
change has been recorded. `validate:table-contracts` (a member of `validate:all`) computes the same
hashes from `applySchema()` and fails when:

- the lock's version differs from `SCHEMA_VERSION`;
- the durable schema differs from the lock at the same version, which is an edit with no bump;
- a table differs between `previous` and the lock and no step with `toVersion` equal to the lock's
  version lists it in `tables`.

To change a durable table:

1. Edit its DDL in `applySchema()` and bump `SCHEMA_VERSION`.
2. Add a `DurableMigration` to `DURABLE_MIGRATIONS` with `toVersion` equal to the new version, the
   table in `tables`, any deliberately removed column in `droppedColumns`, and a `migrate` that
   carries the rows. A change that only adds a nullable column still needs a step naming the table;
   it can return the snapshot unchanged.
3. Run `npm run validate:table-contracts -- --update` from `server/`. It rewrites the lock with the
   old hashes under `previous`, and refuses when the durable schema moved without a version bump or
   when a changed table has no step.
4. Cover the step with a test that seeds rows at the old version and upgrades through the engine's
   `schemaVersion` and `durableMigrations` options, which exist so a test can aim an upgrade at a
   later version.

A bump that touches no durable table still moves the lock's version (step 3) and needs no step.

## `state.db` Is Shared Across Projects

One file serves every project; isolation comes from `workspace_id`, not from separate databases.
The workspace id derives from the git common directory of `CLAUDE_PROJECT_DIR` → cwd unless
`--workspace-id` is passed.
Never commit `state.db`.

## Three Access Paths, Not One

`SqliteEngine` is not the only writer of `state.db`. `src/cli-shared/version-history.ts` opens the
file directly with its own `DatabaseSync` — the `cpm` binary has no server process to route
through. Tier 6.1 removed the `spawnSync('python3', …)` round-trip and the divergent DDL it
carried, but **not** the second writer, which is declared as an accepted foreign writer.

There are also two other database files: `hooks-state.db` (Python) and `verify-state.db`, which the
shell verification stage writes in `loop:true` mode and the Python Stop hook reads. It lives beside
`state.db` in the runtime state directory — `ConfigManager.getRuntimeStateDirectory()`, never the
package directory — and the hook finds it from the `state.db` it locates.

A workflow's loop row in `verify-state.db` is keyed `workflow-run-<run UUID>`, never by the
public chain id, which repeats across scopes. Its JSON carries `runSessionId`, `chainId` (for
display) and the run's exact `scope`, and the row lives as long as the run: the server releases
it on pass, escalation, skip and abort, and the Stop hook exempts it from the one-hour expiry
that applies to a row keyed by the client's own session id. The Stop hook skips the row of a run
this conversation holds paused and still enforces every other row.

**Every `SqliteEngine.getInstance` call names its `dbPath`.** The path is required and has no
package-relative default; the composition root resolves it once through
`PathResolver.getStateDatabasePath()`, and the engine refuses a later caller that names a different
file. Code outside `runtime/` reads the same path from `ConfigManager.getStateDatabasePath()`
rather than joining `state.db` itself. `validate:db-claim-order` fails on a call without a
`dbPath`, and on any `runtime-state` or `state.db` path segment composed outside
`runtime/paths.ts`.

**No module outside `SqliteEngine.applySchema()` may create a table in `state.db`.** The CLI used
to carry its own `ensure_schema()` predating the scope columns, so a `cpm` invocation before the
server's first run created `version_history` without its scope columns and wrote no
`schema_version` row. The engine then read version 0, took its fresh-database path, and
`CREATE TABLE IF NOT EXISTS` no-opped against the existing table — leaving the columns absent and
`applySchema()` throwing `no such column: workspace_id`. **The server could not boot at all.**
Reproduced 2026-08-05; guarded by `tests/integration/database/cli-schema-ownership.test.ts`.

A second writer must also resolve the SAME scope id, or its rows are invisible to the other.
`shared/utils/project-scope.ts` holds that derivation precisely so both layers read one definition.

Before assuming a table has one writer, run the gate — it enumerates every SQL site.

## Gates

| Command                               | Enforces                                                                                                                                                       |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run validate:table-contracts`    | Contract set-equality vs the embedded DDL, posture coherence, reader/owner paths exist, single-writer, exception hygiene, **one-time bump exclusions retired** |
| `npm run validate:no-phantom-columns` | Every declared column has a writer or a declared exception                                                                                                     |

Both run in `validate:all` with `--self-test` variants.

**Exception hygiene is enforced**: both gates route accepted exceptions through
`scripts/lib/exception-hygiene.js`. A satisfied, unreachable, or malformed exception fails the gate;
every entry needs a non-empty `closedBy`. Re-read exception findings when widening a scanner or
changing a writer because the observed source surface is part of the exception contract.

**Known blind spot — value-dead columns**: `validate:no-phantom-columns` catches _declaration-dead_
columns (no writer names them). It does **not** catch _value-dead_ columns — a writer names the column and always
binds NULL, which is the shape of `execution_records.workspace_id`. Do not read a green run as
proof that scope columns carry values.

## Adding a Table

1. Add the `CREATE TABLE` to `applySchema()`
2. Add its `TableContract` — all four properties are required; `derived` must name `rebuiltFrom`,
   and `unbounded-justified` must carry a `retentionRationale`
3. `readers: []` is a finding, not a default — a table nobody reads is either missing a consumer or
   is redundant. Declare a `finding` if you ship it anyway
4. Every `AcceptedException` needs a non-empty `closedBy`. An exception with no exit is a permanent
   bypass wearing a temporary label
5. Run both gates
