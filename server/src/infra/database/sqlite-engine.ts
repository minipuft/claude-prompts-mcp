// @lifecycle canonical - Manages SQLite database lifecycle via node:sqlite (native)
/**
 * SQLite Engine
 *
 * Singleton that manages the native Node.js SQLite database lifecycle.
 * Uses node:sqlite (DatabaseSync) for file-backed storage with no WASM dependency.
 *
 * Key Features:
 * - File-backed natively (no manual persist() needed)
 * - WAL mode for concurrent reader access (Python hooks)
 * - Embedded schema with version-based drop-and-recreate
 * - Synchronous operations via DatabaseSync
 *
 * Schema Strategy:
 * The complete schema is embedded in this file (SSOT). On startup:
 * - Fresh DB: create all tables from embedded schema
 * - Matching version: refresh views and run existing startup checks
 * - Older version: snapshot durable tables, drop all, recreate, restore
 * - Newer or malformed authority: refuse before WAL, schema or repair mutation
 *
 * Most of state.db is reconstructible: resource_index (including tools) is rebuilt
 * from YAML on startup, chain sessions and framework state are interrupted by the
 * restart that triggers a schema change anyway.
 *
 * DURABLE_TABLES are the exception and must survive the recreate. Their rows exist
 * nowhere else — version_history holds the pre-update snapshots that back resource
 * rollback, and skills_sync_manifests is the record of which files were exported to
 * which client, without which already-exported files can no longer be detected as
 * orphans or pruned. Dropping either is unrecoverable user-visible data loss.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  DURABLE_MIGRATIONS,
  MIGRATION_FLOOR,
  applyDurableMigrations,
  declaredDroppedColumns,
  planDurableMigrations,
  snapshotColumns,
  undeclaredColumnLoss,
  type DurableMigration,
  type DurableRow,
  type DurableSnapshot,
} from './durable-migrations.js';
import { enforceRetention } from './retention.js';
import {
  CONTRACTED_TABLE_NAMES,
  DURABLE_TABLE_NAMES,
  SQLITE_INTERNAL_TABLES,
  VIEW_CONTRACTS,
} from './table-contracts.js';
import {
  DANGLING_ENTRY_SQL,
  EMPTY_TREE_SQL,
  describeVersionTreeRepair,
  planVersionTreeRepair,
  type VersionTreeRow,
} from './version-tree-fsck.js';

import type { DatabasePort, TransactionMode } from '#shared/types/persistence.js';
import type { Logger } from '../logging/index.js';

import { sweepUnreferencedObjects } from '#cli-shared/object-store.js';
import {
  STATE_DB_BUSY_TIMEOUT_MS,
  STATE_DB_WRITER_PRAGMAS,
} from '#shared/utils/runtime-state-location.js';

/**
 * Bump this when changing the embedded schema. An older database is upgraded by snapshot, drop,
 * recreate and restore; a durable column the new DDL renames or removes needs a step in
 * `durable-migrations.ts` (`DURABLE_MIGRATIONS`), or the restore refuses the upgrade.
 *
 * v38: `workspace_id` isolates rows and `tenant_id` records the owner. Scoped durable rows
 * get owner `local` and keep their old config key or move under `legacy:<old tenant_id>`.
 * The object key and entry foreign key now include the workspace. Rebuilding ephemeral
 * `kv_state` also removes the retired argument history from earlier releases.
 *
 * v37: `skills_sync_manifests` lost `version` and `version_date`. Export and sync read version
 * history to fill them and nothing read them back. The table is `durable`, so the drop is declared
 * by the v37 step in `durable-migrations.ts`.
 *
 * v36: adds `version_recorded` and `reason` to `resource_changes`. A file edited on disk now records
 * a version before the change is logged, and a file its loader refuses is logged as `refused`; the
 * row says which happened and why (`version_recorded` 0 with the persistence failure, or the
 * refusal text). NULL in both on every row that carries no version decision — `mcp-tool` writes
 * and the startup baseline. `resource_changes` is `derived`, so this bump drops its rows and the
 * ephemeral run tables with it; nothing durable is touched.
 *
 * v35: the hook projection key in the `chain_sessions` state document becomes `currentStepReview`,
 * and its `v_execution_status` column `current_step_review` (P6.20, R193; the old names are in
 * `docs/architecture/sqlite-persistence.md`). The key holds the review of the step the run stands
 * on (`resolveShownReview`), not a per-run slot; that slot was deleted at row 3.6 and the key
 * still carried its name. The Python readers (`hooks/lib/db_reader.py`) move in the same
 * commit, and the dicts their loaders return to hooks do not change. The view alone is recreated
 * on every boot; the bump is what drops the rows a process wrote under the old key, since
 * `chain_sessions` is `derived` and `chain_runs`/`chain_run_nodes` are `ephemeral`. It also
 * retires the pre-3.1 residual reader in `run-registry.ts`: no `chain_runs` row older than this
 * bump survives it.
 *
 * v34: adds `accepted_at_step` to `chain_run_nodes` (P6.253, R136 — a remainder's acceptance
 * stamp).
 *
 * The per-unknown-id remainder cap counts a remainder only when it was added since the unknown's
 * current discovery, and it read a node's ORDINAL as when it was added. That holds for an inserted
 * step, placed right after the node that declared its unknown, and not for an `append` remainder,
 * placed at the end of the run: a remainder accepted before a re-open still stood ahead of the
 * re-discovery and refused the re-opened unknown its new one. The column holds the ordinal of the
 * node the run stood on when the remainder was accepted; `run-registry.reconstructNode` reads it
 * back onto `ChainNode.acceptedAtStep`, which the comparator reads. Nullable INTEGER with NO DDL
 * DEFAULT, for the reason `origin` has none; NULL on every planned and inserted node — partial
 * population BY ROW TYPE. `chain_run_nodes` is `ephemeral`, so the bump drops and recreates it.
 *
 * v33: `chain_sessions` is keyed by `(run_owner_pid, chain_id, continuity_scope_id)` and drops
 * `run_number` (P6.147, R70 — one process serving two continuity scopes).
 *
 * Run numbers are counted per continuity scope (`reserveRunNumbers`), so one HTTP server serving
 * two workspaces holds `chain-x#1` in each, and the projection wrote both under the old
 * `UNIQUE (run_owner_pid, chain_id, run_number)` with `run_number` a literal 1. The second INSERT
 * failed that key, the persist transaction rolled back with it, and while both runs lived no run of
 * the process reached `chain_runs` again. `continuity_scope_id` is the run's own scope (NOT NULL,
 * no DDL DEFAULT, so a writer that omits it fails); `workspace_id` stays the process's launch
 * workspace and answers a different question. `run_number` had no reader but the view projecting
 * it, and none in the hooks or downstream repos (measured 2026-09-27). `chain_sessions` is
 * `derived`, so the bump drops and recreates it.
 *
 * v32: adds `inline_gate_ids` to `chain_run_nodes` (P6.101, R68 — a contributed node carries its
 * step's gates).
 *
 * A node a remainder or an arrow-append contributes has no entry in `parsedCommand.steps`; its step
 * is synthesized from the node (`node-step-projection.synthesizeStep`), so a gate the step declared
 * had nowhere to live, and a chain prompt whose steps declare gates was REFUSED as a remainder by
 * name rather than run ungated. This column is where the gate ids survive a cold load, beside
 * `args_json` and `delegated` (v27), and `run-registry.reconstructNode` reads them back onto the
 * node. JSON array of gate ids; nullable with NO DDL DEFAULT, for the reason `origin` has none. NULL
 * is every planned and inserted node, and every contributed node whose step declared no gates —
 * partial population BY ROW TYPE. `chain_run_nodes` is `ephemeral`, so the bump drops and recreates
 * it.
 *
 * v31: adds `spawned_at` to `chain_run_nodes` (delegation handoff contract, Tier 4 — detached
 * delegation).
 *
 * A step declared `await: run` is DETACHED: the run renders its brief and moves on without the
 * worker's result, and the result reports later, routed by the node token in its `HANDOFF RESULT`
 * trailer. That gives the run an obligation it did not have before — it may not COMPLETE while a
 * spawned detached node has not reported — and the obligation has to survive a cold load, because
 * the result can arrive after the process that rendered the brief is gone. `spawned_at` is the
 * one new fact: when the brief was rendered, which is the only way a node enters the detached
 * lifecycle. A detached step the run never reached has NULL here and is owed nothing, so it can
 * never hold a run open.
 *
 * One column, not three. "Reported" is not a new column: a detached node has reported exactly
 * when it holds a real captured output (`milestone = 'completed'` with `is_placeholder = 0`),
 * which this table already records — a `reported_at` beside it would be a second writer for one
 * fact. And the `await` declaration itself stays on the step, where every other step declaration
 * lives (the run's blueprint re-derives it on every call); only nodes that were actually spawned
 * carry a lifecycle, so the completion guard reads `spawned_at` and nothing else
 * (`unreportedDetachedNodeIds` in `shared/types/chain-execution.ts`).
 *
 * Nullable with NO DDL DEFAULT, for the reason `origin` has none: a default hides a dropped
 * writer from `validate:no-phantom-columns`. NULL is a real value — every blocking node and every
 * detached node not yet rendered — so this is partial population BY ROW TYPE, the v21/v23
 * pattern. `chain_run_nodes` is `ephemeral`: the bump drops its rows, no migration is written or
 * wanted, and a run in flight across the upgrade is lost exactly as every ephemeral bump before
 * this one loses it.
 *
 * v30: replaces the v24 delegation-acknowledgment boolean on `execution_records` with
 * `handoff_evidence TEXT` (delegation handoff contract, Tier 2 / R1).
 *
 * The boolean was a PROJECTION of a four-valued fact and lost the other three. It could only be
 * bound for a delegated step that also carried gate text — the `Proposed Gate Review:` token was
 * the only thing it could look for — so an ungated delegated step recorded NULL, which is the
 * same spelling as "not delegated". The text column records the REASON the resume was or was not
 * acceptable (`ok` · `trailer` · `node-line` · `node-mismatch`, the exact values
 * `HANDOFF_EVIDENCE_REASONS` enumerates), for EVERY delegated step and in both evidence modes.
 * NULL now means one thing: the step was not delegated.
 *
 * A CHECK constraint bounds the column rather than a comment, because the value is a closed set
 * a resolver owns: a writer that drifts to a fifth spelling fails at the INSERT instead of
 * silently widening the vocabulary a reader has to handle. Still no DDL DEFAULT, for the reason
 * `origin` has none — a default hides a dropped writer from `validate:no-phantom-columns`.
 *
 * Replacement, not addition: there was no dual-write window and none was needed. Nothing outside
 * this repo read the retired boolean (grep across `minipuft-plugins`, `gemini-prompts` and
 * `opencode-prompts` at the v20 rename found no reader of any `execution_records` column, and no
 * hook opens it), and `execution_records` is `ephemeral`, so this bump drops its rows and no old
 * row can reach v30 to be interpreted under the new name.
 *
 * v29: adds `objects` and `version_entries` — the content-addressed store that backs byte-exact
 * resource rollback — and two nullable columns on `version_history`, `tree_hash` and
 * `tree_origin`.
 *
 * **Both new tables are `durable`, and that classification is the whole of this bump's risk.**
 * `DURABLE_TABLE_NAMES` derives from `posture` in `table-contracts.ts`, so a table declared
 * `ephemeral` here would be silently dropped by the NEXT bump while `version_history.tree_hash`
 * stayed non-NULL — a row pointing at a tree that is not there. `objects` holds file bytes that
 * exist nowhere else once the resource on disk has moved on, which is the definition of durable.
 *
 * They are declared AFTER `version_history` in `TABLE_CONTRACTS`, because `DURABLE_TABLE_NAMES`
 * preserves that order and `restoreDurableTables` replays it: a child row must be re-inserted
 * after the parent it references, or the restore breaks the moment `PRAGMA foreign_keys` is on.
 *
 * The store is ADDITIVE. `version_history.snapshot` keeps holding the projection every reader
 * already reads, so losing every object degrades rollback to today's projection path and never
 * loses history. That is why a garbage collector may sit in front of `objects` at all.
 *
 * Both new columns are nullable with NO DDL DEFAULT, for the reason `chain_run_nodes.origin` has
 * none: `validate:no-phantom-columns` exempts defaulted columns, so a default would hide a dropped
 * writer from the one gate built to catch it. NULL is a real value — it means the row is
 * projection-only and restores through `SnapshotContract`, which is every row that predates this
 * bump. No backfill is performed or wanted: materialising a tree from a projection would fabricate
 * file bytes that never existed on disk.
 *
 * `tree_origin` ships in the SAME bump as `tree_hash` rather than arriving with the writer that
 * binds it, because the two are one fact: `tree_origin` is NULL exactly when `tree_hash` is, and
 * adding it later would cost a second `SCHEMA_VERSION` bump and a second durable snapshot/restore
 * round trip over the one table in this database that nothing regenerates. Its vocabulary is the
 * file-set enumerator's — `'primary' | 'overlay' | 'bundled' | 'unknown'` — and the enumerator
 * remains its SSOT; nothing here imports or re-declares it.
 *
 * The two foreign keys are DECLARED and, on both writers, ENFORCED — which is not what the design
 * for this slice assumed. `rg "foreign_keys"` over `server/src` and `cli/src` returns nothing, and
 * the conclusion drawn from that absence ("so SQLite's default of off applies") is wrong here:
 * `node:sqlite`'s `DatabaseSync` turns foreign keys ON by default
 * (`enableForeignKeyConstraints`), and both openers of `state.db` that WRITE — this engine and
 * `cli-shared/version-history.ts` — are `DatabaseSync`. Measured 2026-09-20: `PRAGMA foreign_keys`
 * reads 1 on a fresh connection. The Python hooks open read-only through `sqlite3`, where the
 * default really is off, but a reader cannot violate a constraint.
 *
 * So `ON DELETE CASCADE` DOES fire and `ON DELETE RESTRICT` DOES refuse, today, for both writers.
 * Two consequences the DDL alone does not show:
 *   * `restoreDurableTables` replays `DURABLE_TABLE_NAMES` in declaration order, so `objects` and
 *     `version_entries` must stay declared after `version_history` in `table-contracts.ts` — with
 *     constraints live, a child restored before its parent is refused outright;
 *   * `dropAllTables` drops in `sqlite_master` order, which puts `version_history` before both new
 *     tables, so its implicit DELETE cascades the manifest empty before either is dropped.
 *
 * What is NOT closed: the guarantee is inherited from a driver default rather than asserted by
 * this repo, and it is per connection — a future opener (another language, the `sqlite3` CLI, a
 * connection that turns the pragma off) can still leave a dangling entry behind. That residue is
 * what the startup referential check finds, and it is why the check is not made redundant by the
 * constraints being live.
 *
 * `version_history` is `durable`, so its rows ride the snapshot/restore round-trip and come back
 * with `tree_hash` NULL by column intersection. Older, unguarded servers can drop tables their
 * `DURABLE_TABLE_NAMES` does not know. This engine refuses a newer schema before mutation;
 * incompatible legacy writers must still be retired or isolated. The startup check repairs
 * surviving history rows whose trees a legacy downgrade already removed.
 *
 * Nothing is discarded.
 *
 * v28: adds `idx_version_history_key`, a UNIQUE index on
 * `(tenant_id, resource_type, resource_id, version)` — the key `version_history` always meant and
 * never enforced.
 *
 * A version number identifies a row within a resource's history; every reader selects by it. Two
 * rows could share one, and the producer that made that happen was the CLI's `rename_history`: it
 * re-keyed a resource's rows with a bare `UPDATE ... SET resource_id`, so renaming onto an id that
 * still carried history — a deleted resource's rows survive it by design, which every delete path
 * says out loud — merged two sequences and left two rows claiming to be v1. `getVersion`,
 * `compareVersions` and `rollback` then restored whichever SQLite returned first. The producer was
 * fixed with the index: the rename now renumbers the incoming rows to continue after the target's
 * newest version, in one transaction.
 *
 * `version_history` is `durable`, so this bump took the snapshot/restore round-trip, and a
 * database that already held duplicates had its colliding rows renumbered by `created_at` then
 * `id` between the snapshot and the restore, keeping every row. This engine upgrades only from
 * `MIGRATION_FLOOR` upward and refuses anything older, so it carries no v28 renumbering: a v28
 * database cannot produce a duplicate.
 *
 * v27: adds `delegated` and `args_json` to `chain_run_nodes` (row A.5, remainder node fields).
 *
 * A node the caller CONTRIBUTED mid-run has no entry in `parsedCommand.steps`, so the renderer
 * synthesizes its step from the node alone. Before this bump the node carried identity and
 * provenance only, which meant an appended step's declared arguments and its `==>` delegation
 * were validated, accepted, and then dropped one layer above the row. These two columns are the
 * place the declaration survives a cold load, and `node-step-projection.synthesizeStep` is what
 * reads them back onto the rendered step.
 *
 * Both are nullable with NO DDL DEFAULT, for the reason `origin` has none: a default makes a
 * column invisible to `validate:no-phantom-columns`, which is the gate that would otherwise
 * catch a writer dropping it. NULL is a real value on both — it means the node declared nothing,
 * which is every planned and every inserted node. Partial population BY ROW TYPE, the v21/v23
 * pattern, not a value-dead column. `chain_run_nodes` is `ephemeral`, so this bump touches no
 * durable table.
 *
 * v26: adds `interrupts_raised` and `remainders_accepted` to `execution_records` (D-8, mid-chain
 * unknown surfacing). Nullable INTEGER, no DDL DEFAULT, bound only on terminal rows — the same
 * three properties, for the same three reasons, as the v21/v23 telemetry groups they extend.
 *
 * They exist because the two live records of an interrupt do not survive the process. The
 * unknowns ledger lives in the `chain_runs` residual document and `origin='remainder'` lives in
 * `chain_run_nodes`; both tables are `ephemeral` and DELETEd per-PID at cleanup, so a run's whole
 * account of "a blocking unknown stopped this plan and the caller rewrote it" is gone by the next
 * boot. These two columns are what the corpus follow-on
 * (`plans/features/unknowns-corpus-prompt-evolution-2026-08-30.md`) can still read.
 *
 * Note the counting UNIT, which the column names do not carry: `interrupts_raised` counts
 * BLOCKING LEDGER ENTRIES rather than raise events, because `decideInterrupt` is a function of
 * open state and re-raises on every step while an unknown is open; `remainders_accepted` counts
 * DISTINCT unknown ids, the same unit `replaceRemainder`'s per-unknown-id cap counts. Both are
 * derived at read time in `getRunTelemetry`, never from a parallel counter — see `RunTelemetry`.
 *
 * `execution_records` is `ephemeral`, so this bump drops its rows and nothing durable is touched.
 * `v_execution_history` is deliberately NOT widened for the reason v21 recorded — it has zero code readers, and adding
 * columns to a reader-less view is how this table produced value-dead columns twice.
 *
 * v24: adds `declared_sections_json` to `chain_run_nodes` (phase-guard declaration contract)
 * and a delegation-acknowledgment boolean to `execution_records` (S8, R-4; replaced by
 * `handoff_evidence` at v30 above). Both are
 * nullable with no DDL DEFAULT — rationale at each column's DDL comment. Both tables are
 * `ephemeral`, so the bump is free of the durable snapshot/restore path.
 *
 * v23: adds `origin` and `origin_unknown_id` to `chain_run_nodes`, and `nodes_inserted` /
 * `nodes_skipped` to `execution_records` (P4 adaptive mutation).
 *
 * `origin` records whether a node was planned when the run started or inserted mid-run by the
 * mutation policy. It is the accounting column for OQ-P4-5's caps: the run-wide "3 insertions"
 * ceiling is `COUNT(*) WHERE origin = 'inserted'`, and it survives a cold load because it is a
 * row, not in-memory state. It is `NOT NULL` with **no DEFAULT** on purpose. The plan sketched
 * `DEFAULT 'planned'`, but a default would make the column invisible to
 * `validate:no-phantom-columns` (which exempts defaulted columns) AND would silently fill in
 * 'planned' if a future edit dropped it from the INSERT list — the value-dead shape that table
 * has produced twice. With no default, the same edit fails loudly on the NOT NULL constraint.
 *
 * `origin_unknown_id` records WHICH declared unknown caused an insertion. `origin` alone answers
 * the run-wide cap but not the per-unknown-id one ("has THIS unknown already received its one
 * insertion"), and the alternative — recovering the id back out of the node id — is not a
 * decodable inverse: `mintInsertionId` slugifies (lossy) and appends collision suffixes. It is
 * NULL on planned rows because the fact does not exist there; that is intentional partial
 * population BY ROW TYPE, the same pattern as the v21 telemetry columns, not a value-dead column.
 *
 * `nodes_inserted` / `nodes_skipped` on `execution_records` are the audit trail for the same two
 * mutations, at run granularity. They extend the v21 telemetry group exactly — bound only on
 * terminal rows, NULL on per-step `working` rows — and they are not a second copy of `origin`:
 * `chain_run_nodes` is `ephemeral` and PID-deleted at cleanup, so once the run's rows are gone
 * the terminal record is the only surviving statement of what the policy did. Both arrive on the
 * one `getRunTelemetry` object that BOTH terminal writers spread, which is what stops the
 * failure mode this table already produced once: a completed run carrying values while a failed
 * run carries NULLs because only one writer was taught the new fields.
 *
 * All three tables touched are `ephemeral`, so this bump is free of the durable snapshot/restore
 * path.
 *
 * v22: retires `chain_run_registry` into per-row `chain_runs` + `chain_run_nodes`, and adds a
 * nullable `node_id` to `execution_records`.
 *
 * The registry held one JSON blob per owning process containing every run, every run's node list,
 * every step's lifecycle metadata, and three chain-id mapping dictionaries. Nothing in it was
 * queryable: answering "which node is run X standing at" meant parsing the whole document, and the
 * three mapping dicts were a second copy of facts the sessions already carried. `chain_runs` holds
 * one row per run with the run-level facts as columns (status, current node, scope, timestamps)
 * plus a residual JSON document for the genuinely document-shaped remainder (blueprint,
 * originalArgs, step answers, unknowns ledger, pending reviews, telemetry counters, execution order).
 * `chain_run_nodes` holds one row per node with its position, prompt, and step lifecycle.
 *
 * `current_node_id` is the SINGLE source for where a run stands — the residual JSON deliberately
 * does not carry it. Two copies of one fact with no gate between them is the drift shape this
 * schema has produced twice; the column wins because it is the one a query can reach.
 *
 * The dropped table needs no migration step: steps carry DURABLE tables across the
 * snapshot/restore round-trip, and `chain_run_registry` is
 * `ephemeral` — its rows are PID-scoped live-run state that a restart already invalidated. The
 * drop needs no ceremony because there is nothing to carry.
 *
 * `node_id` on `execution_records` records WHICH node produced a record without renumbering the
 * append-only log; `step_number` stays the ordinal-at-write. It is nullable because run-level
 * terminal records (`run-end-records.ts`, `prompt-execution-pipeline.ts`) describe a run, not
 * a node, and bind it NULL explicitly.
 *
 * v21: adds five nullable INTEGER columns to `execution_records` — `steps_planned`,
 * `gates_fired`, `gate_retries`, `unknowns_opened`, `unknowns_closed`. They are run-level
 * facts, so they are bound ONLY on terminal records (the `completed`/`cancelled` path in
 * `run-end-records.ts` and the `failed` path in `prompt-execution-pipeline.ts`) and are
 * left NULL on per-step `working` rows. That partial population is intentional by row type,
 * not the value-dead pattern `workspace_id` exhibited: every column has a writer that binds a
 * real number, on the rows where the number exists.
 *
 * Record-only by master decision D4 — nothing reads these to score, weight, or route.
 *
 * Consequence, stated rather than discovered: `execution_records` is `ephemeral`, so this bump
 * drops it and existing rows do not survive, exactly as at v17. `v_execution_history` is
 * deliberately NOT widened to project the new columns — it has zero code readers today (its
 * declared reader queries the raw table via `ExecutionRecordStore.queryRecent()`), and adding
 * columns to a reader-less view is how this table produced value-dead columns twice already.
 *
 * v20: renamed `tenant_id` → `run_owner_pid` on `chain_sessions` and `chain_run_registry`, and
 * repaired `v_execution_status`, which had never been able to read its own rows.
 *
 * The rename closes F3: one column name carried a server PID here and a workspace id in
 * `kv_state`, so a filter written against the wrong meaning was not type-detectable. It is a clean
 * break with no dual-write window, because both premises for one were measured false — zero
 * downstream readers of the column across `minipuft-plugins`, `gemini-prompts` and
 * `opencode-prompts`, and no old-format row can survive a bump anyway, since both tables are
 * `derived`/`ephemeral` and their rows are DELETEd per-PID at cleanup. A parity gate protecting
 * data that cannot exist and readers that do not exist is a parallel code path with a nicer name.
 *
 * `DEFAULT 'default'` was dropped in the same move. A run owner is known at every write site, and
 * a default that produced the string `'default'` under a column named `run_owner_pid` would make
 * the name a lie for exactly the rows hardest to explain. The `WHERE tenant_id = 'default'` sweep
 * in `cleanupStalePidRows` went with it: this bump drops the table, so no legacy row reaches v20,
 * and with no default nothing can mint a new one.
 *
 * The view repair (F12) is folded in because it alters the same object. `v_execution_status`
 * extracted `$.state.currentStep` and `$.state.totalSteps`, but its only writer —
 * `ChainManager.collectActiveSessionRows()` — serializes `currentStep` at the top level, so both
 * columns resolved NULL on every row and the hook's primary read path returned nothing for every
 * input. The paths now match the writer. `lifecycle` was dropped from the projection: the writer
 * never emitted it either, and every projected row is canonical by construction, so the column
 * could only ever have been NULL.
 *
 * v19: deletes the `tenants` table and its seeded default row (F10). It held exactly one row,
 * had no reader outside tests that inserted into it to prove it existed, and nothing referenced
 * it — `tenant_id` elsewhere is a bare TEXT column, never a `REFERENCES tenants(id)`. Removing a
 * table from `applySchema()` requires a bump: existing databases still carry it, and
 * `assertSchemaMatchesContracts()` rejects a live table with no contract.
 *
 * `version_history` is preserved across this bump, as a durable table should be — the v18 drop
 * was a one-time act.
 *
 * v18: dropped pre-scoping `version_history` rows by withholding the table from the restore.
 * Every row written before Tier 4 carried the literal `tenant_id = 'default'`, and many projects
 * sharing one
 * state.db wrote into it, so nothing distinguishes which workspace produced which row. Once reads
 * are workspace-scoped those rows are unreachable regardless; carrying them across would preserve
 * data no query can return. **This destroys rollback history predating the upgrade** — intended and
 * operator-approved, not incidental.
 *
 * The drop is expressed as a bump rather than as engine-resident purge code on purpose: F5 in the
 * remediation plan was migration logic that ran on every startup forever, and a one-time step
 * guarded by a marker in `kv_state` — an `ephemeral` table — would have been the same shape, since
 * anything clearing that table would re-arm the deletion against legitimately scoped rows.
 *
 * v17: added the `v_execution_history` view. A view is only created by `applySchema()`, which
 * runs only on a version mismatch, so adding one to the DDL without bumping leaves every existing
 * database without it — and `assertSchemaMatchesContracts()` then fails startup, because the
 * contract declares a view the live schema does not have. Any DDL addition implies a bump.
 *
 * Consequence, stated rather than discovered: this bump drops `execution_records`, whose declared
 * posture is `ephemeral`. Existing rows do not survive. That is the intended trade here — 35 of
 * the 64 rows present at the time were stuck in `working` because nothing emitted a terminal
 * record on the failure and abort paths (fixed in the same tier), so preserving them would carry
 * a majority of unterminated entries into the history feature that reads them. `version_history`
 * and `skills_sync_manifests` are `durable` and are snapshot/restored across this bump.
 *
 * v25: `chain_runs.handoff_token` (nullable TEXT) — the single-use cross-client handoff token
 * (plan 2A). `chain_runs`/`chain_run_nodes`/`chain_sessions` are `ephemeral`, so this bump drops
 * live runs on first start; they are per-PID rows of servers that must restart to read the new
 * column anyway. Nothing durable is touched.
 *
 * v16: retired the `StepState` enum. Persisted step `state` values `rendered` and
 * `response_captured` no longer exist — both are now lifecycle `working`, distinguished by the
 * `renderedAt` / `respondedAt` substate timestamps. `StepSubstate.responseAt` was also renamed to
 * `respondedAt`, which changes the `substate_json` shape in `execution_records`. Rows written by
 * v15 would decode to a lifecycle value outside `StepLifecycle`, so they must not survive.
 */
const SCHEMA_VERSION = 38;

/**
 * Tables whose rows exist nowhere else and therefore survive a SCHEMA_VERSION bump.
 *
 * Declared in `table-contracts.ts` as `posture: 'durable'` rather than listed here, so the
 * classification lives with the rest of the table's contract and the validation gates read
 * the same source. Marking a table durable is a commitment: its rows are carried across the
 * drop-and-recreate, so a snapshot column the new DDL lacks refuses the upgrade unless a
 * migration step declares it dropped, and a new NOT NULL column without a default fails the
 * restore loudly rather than discarding rows.
 */
const DURABLE_TABLES = DURABLE_TABLE_NAMES;

/** One durable table the recreate carried across, and how many rows came with it. */
interface PreservedTable {
  readonly table: string;
  readonly rows: number;
}

/** What `ensureSchema` did inside its transaction, reported once the transaction commits. */
type SchemaOutcome =
  | { readonly kind: 'current' }
  | { readonly kind: 'created' | 'recreated'; readonly preserved: readonly PreservedTable[] };

/** What to do about a lock another connection held past `busy_timeout`. */
const LOCK_REMEDY =
  `Another process held a lock on this file for longer than ${STATE_DB_BUSY_TIMEOUT_MS} ms ` +
  '(busy_timeout); the file itself is not damaged. Retry once that process finishes, or set ' +
  'MCP_RUNTIME_ROOT to a directory no other process uses.';

/**
 * A thrown value's message. Duck-typed, not `instanceof Error`: `node:sqlite` errors can come from
 * another realm (Jest's VM context is one), where `instanceof` is false and `String(error)` would
 * prefix the text with "Error: ".
 */
function messageOf(error: unknown): string {
  const message = (error as { message?: unknown } | null)?.message;
  return typeof message === 'string' ? message : String(error);
}

/**
 * Whether a `node:sqlite` error is a lock another connection held past `busy_timeout`. Classified by
 * `errcode` (the extended result code), whose low byte is the primary code: 5 is `SQLITE_BUSY`, 6 is
 * `SQLITE_LOCKED`. The same rule as `isTransientLockError` in `modules/chains/manager.ts`, which
 * cannot be imported from here (`modules/` sits above `infra/`).
 */
function isSqliteLockError(error: unknown): boolean {
  const errcode = (error as { errcode?: unknown } | null)?.errcode;
  if (typeof errcode !== 'number') return false;
  const primary = errcode & 0xff;
  return primary === 5 || primary === 6;
}

/**
 * The error `initialize()` reports: the original when it already names the file, otherwise the
 * same failure prefixed with the file's path (and the lock remedy for a lock), the original kept
 * as `cause`. Every startup failure says which `state.db` it is about — the restore and contract
 * failures name a table, not the file, and a lock met after the first read named nothing.
 */
function nameTheFile(dbPath: string, error: unknown): Error {
  const message = messageOf(error);
  if (message.includes(dbPath) && error instanceof Error) {
    return error;
  }
  const remedy = isSqliteLockError(error) ? ` ${LOCK_REMEDY}` : '';
  return new Error(`state.db at ${dbPath}: ${message}${remedy}`, { cause: error });
}

/** Whether `name` is a `<base>.v<digits>.bak` upgrade backup of the database file `base`. */
function isUpgradeBackupOf(base: string, name: string): boolean {
  const prefix = `${base}.v`;
  const suffix = '.bak';
  if (!name.startsWith(prefix) || !name.endsWith(suffix)) return false;
  return /^\d+$/.test(name.slice(prefix.length, name.length - suffix.length));
}

/**
 * Database configuration options
 */
export interface DatabaseConfig {
  /**
   * Path to the database file. Required, with no default: the only defaultable anchor an engine
   * could see is the package directory, which is read-only under a sandboxed MCP child and
   * replaced by every Claude Code plugin update. The composition root resolves it through
   * `PathResolver.getStateDatabasePath()` and hands it down.
   */
  dbPath: string;
  /** Enable verbose SQL logging */
  verbose?: boolean;
  /**
   * The schema version an upgrade aims at: written into `schema_version` by a create or upgrade,
   * compared against on every start, and the ceiling above which a database is refused as newer.
   * Defaults to `SCHEMA_VERSION`. A test seam, so a test can upgrade a file one version past the
   * current one with an injected step against today's DDL; production callers pass nothing.
   */
  schemaVersion?: number;
  /**
   * The migration steps an upgrade toward `schemaVersion` may run. Defaults to
   * `DURABLE_MIGRATIONS`; a test seam like `schemaVersion`, and production callers pass nothing.
   */
  durableMigrations?: readonly DurableMigration[];
}

/**
 * SQLite Engine - Singleton for native SQLite lifecycle management
 *
 * Replaces the former sql.js WASM-based DatabaseManager with node:sqlite.
 * All state writes go directly to the file — no persist() step needed.
 */
export class SqliteEngine implements DatabasePort {
  private static instance: SqliteEngine | null = null;

  private db: DatabaseSync | null = null;
  private readonly dbPath: string;
  private readonly logger: Logger;
  private readonly verbose: boolean;
  private readonly targetVersion: number;
  private readonly migrations: readonly DurableMigration[];
  private initialized: boolean = false;

  private constructor(logger: Logger, config: DatabaseConfig) {
    if (config.dbPath.trim() === '') {
      // `new DatabaseSync('')` opens an anonymous temporary database, so an empty path would
      // persist nothing while every write reported success.
      throw new Error('SqliteEngine requires a non-empty dbPath.');
    }
    const targetVersion = config.schemaVersion ?? SCHEMA_VERSION;
    if (!Number.isSafeInteger(targetVersion) || targetVersion <= 0) {
      // Interpolated into the schema DDL, so anything but a positive integer is refused here.
      throw new Error(
        `SqliteEngine schemaVersion must be a positive integer, got ${targetVersion}.`
      );
    }
    this.logger = logger;
    this.verbose = config.verbose ?? false;
    this.dbPath = config.dbPath;
    this.targetVersion = targetVersion;
    this.migrations = config.durableMigrations ?? DURABLE_MIGRATIONS;
  }

  /**
   * Get or create the SqliteEngine singleton
   *
   * A singleton drops the config of every call after the first, so every caller names the path it
   * expects and a later caller that disagrees is refused rather than silently served another file.
   * Until B.62 `dbPath` was optional and fell back to `serverRoot/runtime-state/state.db` — the
   * PACKAGE directory — and six call sites relied on the composition root having opened the
   * engine first with the right path. Which one ran first decided where `state.db` lived.
   */
  static async getInstance(logger: Logger, config: DatabaseConfig): Promise<SqliteEngine> {
    if (!SqliteEngine.instance) {
      SqliteEngine.instance = new SqliteEngine(logger, config);
      return SqliteEngine.instance;
    }

    const requested = config.dbPath;
    if (requested !== SqliteEngine.instance.dbPath) {
      throw new Error(
        `SqliteEngine is already open at ${SqliteEngine.instance.dbPath}, but a later caller ` +
          `requested ${requested}. Every caller must resolve state.db through the same ` +
          `PathResolver (getStateDatabasePath, directly or through ConfigManager).`
      );
    }
    return SqliteEngine.instance;
  }

  /**
   * Check if database is initialized
   */
  isInitialized(): boolean {
    return this.initialized && this.db !== null;
  }

  /**
   * Initialize the database (lazy - call when needed)
   */
  async initialize(): Promise<void> {
    if (this.initialized) {
      this.logger.debug('SqliteEngine already initialized');
      return;
    }

    this.logger.info('Initializing SQLite database (node:sqlite)...');

    try {
      this.db = this.openFile();

      // The per-connection pragmas every WRITER of this file sets, from the one list both writers
      // read (`STATE_DB_WRITER_PRAGMAS`) — this server and `cpm` cannot share a module tree, so a
      // hand-typed copy on either side is how the two would drift into disagreeing about how
      // patient this file is, or about whether its foreign keys hold. `journal_mode` is not in it:
      // it is written into the file and persists, so it belongs to whoever creates it.
      //
      // FIRST, before any read: these touch only this connection, and `busy_timeout` governs every
      // statement after it. Until 2026-10-12 the schema-version read below ran before them, with
      // SQLite's default patience of zero, so a server starting while another process held the
      // file failed in ~2 ms with "database is locked" instead of waiting its turn.
      for (const pragma of STATE_DB_WRITER_PRAGMAS) {
        this.db.exec(pragma);
      }

      // Refuse incompatible or malformed authority before even changing the journal mode. The
      // version read here is a peek, taken outside the schema transaction: it decides only
      // whether to back the file up, and `ensureSchema` reads it again under the write lock.
      const peekedVersion = this.getSupportedSchemaVersion();

      // Enable WAL mode for concurrent reader access (Python hooks, skills-sync CLI)
      this.db.exec('PRAGMA journal_mode=WAL');

      const backupPath = this.backupBeforeUpgrade(peekedVersion);

      // Ensure schema is current (creates fresh or upgrades an older version)
      const schemaOutcome = this.ensureSchema(backupPath);
      this.assertSchemaMatchesContracts();

      // Referential check A over the v29 object store. Skipped on a database this call just
      // created: there is nothing to check, and running it would spend two queries per boot of
      // every fresh install to confirm that empty tables agree with each other.
      if (schemaOutcome !== 'created') {
        this.repairVersionTrees();
      }

      this.initialized = true;

      // Trim to the caps declared in table-contracts.ts. Runs after `initialized` is set because
      // it goes back through this instance's own query/run methods, which refuse an uninitialized
      // engine. Startup is the right moment: it is the one point where every table is reachable
      // and nothing is mid-write.
      enforceRetention(this, this.logger);
      this.logger.info('SQLite database initialized successfully');
    } catch (error) {
      this.initialized = false;
      try {
        this.db?.close();
      } catch (closeError) {
        this.logger.warn(
          `Failed to close SQLite database after initialization failure: ${String(closeError)}`
        );
      } finally {
        this.db = null;
      }
      const reported = nameTheFile(this.dbPath, error);
      this.logger.error(`Failed to initialize SQLite database: ${reported.message}`);
      if (reported.stack) this.logger.error(`Stack: ${reported.stack}`);
      throw reported;
    }
  }

  /**
   * Create the runtime-state directory and open the file, naming the file if either fails.
   *
   * `node:sqlite` reports any unopenable file as "unable to open database file" and `mkdirSync`
   * names only the directory, so neither said WHICH `state.db` — the one fact an operator running
   * several runtime roots needs before anything else.
   */
  private openFile(): DatabaseSync {
    try {
      fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
      // Creates the file if it does not exist.
      return new DatabaseSync(this.dbPath);
    } catch (error) {
      throw new Error(
        `Cannot open state.db at ${this.dbPath}: ${messageOf(error)}. Check that its directory ` +
          'exists or can be created, that this process can write there, and that the path is not ' +
          'a directory; or set MCP_RUNTIME_ROOT to a writable directory.',
        { cause: error }
      );
    }
  }

  /**
   * Copy the file to `<dbPath>.v<version>.bak` before an upgrade from `version`, keeping only the
   * latest such backup beside it. Returns the backup path, or null when no upgrade is due (fresh,
   * current, or below the floor, which `bringSchemaCurrent` refuses) or the database is in memory.
   *
   * Runs before the schema transaction because SQLite refuses `VACUUM` inside one. `VACUUM INTO`
   * refuses an existing target, so it writes a `.tmp` (any stale one removed first) and renames it
   * over the backup. Another process may upgrade the file between this peek and the write lock;
   * that costs one extra backup of a file that was then still at `version`, which is acceptable.
   * A failure to write the new backup throws: an upgrade that could not be backed up does not
   * start. Deleting older backups is best-effort (see `removeOtherUpgradeBackups`).
   */
  private backupBeforeUpgrade(version: number): string | null {
    const upgradeDue = version >= MIGRATION_FLOOR && version < this.targetVersion;
    if (!upgradeDue || this.dbPath === ':memory:') {
      return null;
    }
    const backupPath = `${this.dbPath}.v${version}.bak`;
    const staging = `${backupPath}.tmp`;
    try {
      fs.rmSync(staging, { force: true });
      this.getDb().prepare('VACUUM INTO ?').run(staging);
      fs.renameSync(staging, backupPath);
    } catch (error) {
      throw new Error(
        `Cannot back up state.db at ${this.dbPath} to ${backupPath} before upgrading it from ` +
          `schema v${version} to v${this.targetVersion}: ${messageOf(error)}. The upgrade did not ` +
          'start and the database is unchanged; free space or fix permissions in that directory.',
        { cause: error }
      );
    }
    return backupPath;
  }

  /**
   * Delete every `<basename>.v*.bak` beside the database except `kept`: the latest one only.
   *
   * Best-effort: `kept` already exists, so it is the way back, and a stale copy that cannot be
   * deleted (permissions, a directory in its place) only costs disk. Each failure is warned about
   * by file and the sweep continues, so it never refuses an upgrade that has its backup.
   */
  private removeOtherUpgradeBackups(kept: string): void {
    const directory = path.dirname(this.dbPath);
    const base = path.basename(this.dbPath);
    let names: string[];
    try {
      names = fs.readdirSync(directory);
    } catch (error) {
      this.logger.warn(`Could not list older upgrade backups in ${directory}: ${messageOf(error)}`);
      return;
    }
    for (const name of names) {
      const candidate = path.join(directory, name);
      if (candidate === kept || !isUpgradeBackupOf(base, name)) continue;
      try {
        fs.rmSync(candidate, { force: true });
      } catch (error) {
        this.logger.warn(
          `Could not delete the older upgrade backup ${candidate}: ${messageOf(error)}`
        );
      }
    }
  }

  /**
   * Get the database instance (throws if not initialized)
   */
  getDb(): DatabaseSync {
    if (!this.db) {
      throw new Error('Database not initialized. Call initialize() first.');
    }
    return this.db;
  }

  /**
   * Execute a SQL statement (no return value).
   * Uses exec() for DDL/unparam statements, prepare().run() for parameterized DML.
   */
  run(sql: string, params?: any[]): void {
    if (this.verbose) {
      this.logger.debug(`SQL: ${sql.slice(0, 100)}...`);
    }
    if (params && params.length > 0) {
      this.getDb()
        .prepare(sql)
        .run(...params);
    } else {
      this.getDb().exec(sql);
    }
  }

  /**
   * Execute a SQL query and return all results
   */
  query<T = Record<string, any>>(sql: string, params?: any[]): T[] {
    if (this.verbose) {
      this.logger.debug(`SQL Query: ${sql.slice(0, 100)}...`);
    }

    const stmt = this.getDb().prepare(sql);

    if (params && params.length > 0) {
      return stmt.all(...params) as T[];
    }
    return stmt.all() as T[];
  }

  /**
   * Execute a SQL query and return first result (or null)
   */
  queryOne<T = Record<string, any>>(sql: string, params?: any[]): T | null {
    const stmt = this.getDb().prepare(sql);
    const result = params && params.length > 0 ? stmt.get(...params) : stmt.get();
    return (result as T) ?? null;
  }

  /**
   * Begin a transaction.
   *
   * Defaults to SQLite's DEFERRED, which takes no lock until the first write — so two connections
   * can both read, and the second to write is refused. A body that reads a value and writes it back
   * (`MAX(version)` + INSERT) must pass `'immediate'`, which takes the write lock at BEGIN and makes
   * the pair one unit.
   */
  beginTransaction(mode: TransactionMode = 'deferred'): void {
    this.run(mode === 'immediate' ? 'BEGIN IMMEDIATE' : 'BEGIN TRANSACTION');
  }

  /**
   * Commit a transaction
   */
  commit(): void {
    this.run('COMMIT');
  }

  /**
   * Rollback a transaction
   */
  rollback(): void {
    this.run('ROLLBACK');
  }

  /**
   * Execute multiple statements in a transaction
   */
  async transaction<T>(fn: () => T | Promise<T>, mode: TransactionMode = 'deferred'): Promise<T> {
    this.beginTransaction(mode);
    try {
      const result = await fn();
      this.commit();
      return result;
    } catch (error) {
      this.rollback();
      throw error;
    }
  }

  /**
   * Ensure database schema is current.
   *
   * Strategy: embedded schema is the SSOT. On an older version at or above `MIGRATION_FLOOR`,
   * snapshot DURABLE_TABLES, run the declared migration steps over the snapshot, drop everything,
   * recreate from the embedded schema, then restore the migrated snapshot. The snapshot/restore
   * round-trip is what lets durable rows survive while still letting their DDL evolve —
   * preserving the table in place instead would freeze its shape, because applySchema uses
   * CREATE TABLE IF NOT EXISTS. A version below the floor is refused, unchanged.
   *
   * The three outcomes are named rather than returned as a boolean because a caller needs to tell
   * "this database already existed" from "this call created it" — a startup check over rows has
   * nothing to do in the second case, and `false` said both.
   *
   * **The whole decision is ONE `BEGIN IMMEDIATE` transaction**, version read included. The
   * upgrade is drop → apply → restore, and `applySchema` writes the new `schema_version` row, so
   * without a transaction a restore that threw would leave the file at the NEW version with the
   * durable table empty — the next start would read it as current, and the rows would be gone
   * (measured 2026-10-12). SQLite DDL is transactional, and nothing in the sequence commits
   * implicitly (no `VACUUM` — the upgrade backup runs in `initialize` before this — and no
   * `journal_mode` change), so a ROLLBACK restores the old tables, rows and version together.
   * Reading the version under the write lock also means two processes starting on one file cannot
   * both decide to upgrade it: the second waits (`busy_timeout`) and then reads the version the
   * first committed.
   *
   * `backupPath` is the copy `backupBeforeUpgrade` wrote, reported here with the other lines that
   * are only true once the transaction commits.
   */
  private ensureSchema(backupPath: string | null): 'current' | 'created' | 'recreated' {
    this.beginTransaction('immediate');
    let outcome: SchemaOutcome;
    try {
      outcome = this.bringSchemaCurrent();
      this.commit();
    } catch (error) {
      this.rollbackAfterFailure(error);
      throw error;
    }

    // Logged only once the transaction has committed: before that, nothing here was true yet.
    if (backupPath !== null) {
      this.logger.info(`Backed up state.db to ${backupPath} before the schema upgrade`);
      // A refused migration may need the backup that predates the incompatible file.
      if (outcome.kind === 'recreated') this.removeOtherUpgradeBackups(backupPath);
    }
    if (outcome.kind === 'current') {
      this.logger.info(`Database schema is up to date (version ${this.targetVersion})`);
    } else {
      for (const { table, rows } of outcome.preserved) {
        this.logger.info(`Preserved ${rows} row(s) in durable table ${table}`);
      }
      this.logger.info(`Schema version ${this.targetVersion} applied`);
    }
    return outcome.kind;
  }

  /** The body of {@link ensureSchema}; runs inside its transaction and must not commit. */
  private bringSchemaCurrent(): SchemaOutcome {
    const currentVersion = this.getSupportedSchemaVersion();

    if (currentVersion === this.targetVersion) {
      // Tables are current, but views must still refresh: a stale view survives every
      // version-match boot otherwise (see applyViews docblock).
      this.applyViews();
      return { kind: 'current' };
    }

    if (currentVersion === 0) {
      // Not an upgrade: a fresh database has no durable rows to protect.
      this.applySchema();
      return { kind: 'created', preserved: [] };
    }

    return { kind: 'recreated', preserved: this.upgradeSchema(currentVersion) };
  }

  /**
   * Carry the durable rows of a database at `fromVersion` across a recreate at the target version:
   * snapshot, migrate, drop, apply, strict restore. Runs inside the schema transaction.
   */
  private upgradeSchema(fromVersion: number): PreservedTable[] {
    const steps = this.planUpgrade(fromVersion);
    this.logger.info(
      `Schema version mismatch (have ${fromVersion}, need ${this.targetVersion}), upgrading ` +
        `through ${steps.length} durable migration step(s)...`
    );
    const migrated = applyDurableMigrations(this.snapshotDurableTables(), steps);
    this.dropAllTables();
    this.applySchema();
    return this.restoreDurableTables(migrated, steps);
  }

  /**
   * The migration steps from `fromVersion` to the target, or a refusal for a database older than
   * `MIGRATION_FLOOR`. The refusal throws inside the schema transaction, so the rollback leaves the
   * file exactly as it was.
   */
  private planUpgrade(fromVersion: number): readonly DurableMigration[] {
    const plan = planDurableMigrations(fromVersion, this.targetVersion, this.migrations);
    if (plan.kind === 'below-floor') {
      throw new Error(
        `state.db at ${this.dbPath} has schema v${plan.from}; this engine needs ` +
          `v${this.targetVersion} and upgrades only from v${plan.floor} onward, so nothing was ` +
          'changed. Move the file aside (a fresh one is created on the next start), or open it ' +
          `once with an earlier release that still upgrades v${plan.from}.`
      );
    }
    return plan.steps;
  }

  /**
   * Roll back after a failed schema transaction without masking why it failed.
   *
   * SQLite rolls some failures back on its own (`SQLITE_FULL`, `SQLITE_IOERR`, …), and then the
   * explicit ROLLBACK throws "no transaction is active". That second error says nothing about the
   * first, so it is logged and the caller rethrows the original.
   */
  private rollbackAfterFailure(cause: unknown): void {
    try {
      this.rollback();
    } catch (rollbackError) {
      const reason = cause instanceof Error ? cause.message : String(cause);
      this.logger.warn(
        `Schema transaction rollback after "${reason}" also failed: ${String(rollbackError)}`
      );
    }
  }

  /**
   * Referential check A over the v29 object store, plus its repair. Runs on every startup.
   *
   * An intact database logs NOTHING and writes nothing — silence is the honest output, and it is
   * also what keeps this affordable on every boot. The decision is pure and lives in
   * `version-tree-fsck.ts`; this method is the I/O half, which is here rather than in a versioning
   * module because `validate:arch` forbids `infra/` from importing upward.
   *
   * A repair is a DEGRADE: the affected rows go back to the projection path they used at v28.
   * Nothing here deletes a `version_history` row, so no history can be lost by a false positive —
   * the worst outcome of a wrong verdict is a byte-exact restore downgraded to a merging one.
   *
   * SQL failures are not swallowed. A dangling entry is a bookkeeping fact this repairs; a
   * database that cannot execute the repair is a different problem, and initialize() reports it.
   */
  private repairVersionTrees(): void {
    const dangling = this.query<VersionTreeRow>(DANGLING_ENTRY_SQL);
    const emptyTrees = this.query<VersionTreeRow>(EMPTY_TREE_SQL);
    const plan = planVersionTreeRepair(dangling, emptyTrees);

    if (plan.rowIds.length === 0) {
      return;
    }

    const placeholders = plan.rowIds.map(() => '?').join(', ');
    this.beginTransaction('immediate');
    try {
      // The workspaces whose manifest rows are about to go, read BEFORE the delete — afterwards
      // there is nothing left to read them from, and an object is only reachable through a
      // manifest row of its own workspace. One sweep per workspace covers every owner in it.
      const affected = this.query<{ workspace_id: string }>(
        `SELECT DISTINCT workspace_id FROM version_entries WHERE version_row_id IN (${placeholders})`,
        [...plan.rowIds]
      );
      this.run(`DELETE FROM version_entries WHERE version_row_id IN (${placeholders})`, [
        ...plan.rowIds,
      ]);
      this.run(`UPDATE version_history SET tree_hash = NULL WHERE id IN (${placeholders})`, [
        ...plan.rowIds,
      ]);
      // Same class as the prune and both deletes: a path that drops manifest rows must drop the
      // objects they were the last reference to, in the same transaction. This repair is the one
      // member of that class that removes no `version_history` row, which is exactly why a search
      // for `DELETE FROM version_history` would have missed it.
      for (const { workspace_id: workspaceId } of affected) {
        sweepUnreferencedObjects(this, workspaceId);
      }
      this.commit();
    } catch (error) {
      this.rollback();
      throw error;
    }

    this.logger.info(describeVersionTreeRepair(plan));
  }

  /**
   * Read every row of each durable table that exists in the outgoing schema.
   *
   * Absent tables and empty tables are skipped, so a fresh install and a bump that
   * predates a durable table both produce an empty snapshot.
   */
  private snapshotDurableTables(): DurableSnapshot {
    const snapshot = new Map<string, readonly DurableRow[]>();
    for (const table of DURABLE_TABLES) {
      if (this.getTableColumns(table).size === 0) {
        continue;
      }
      const rows = this.query<DurableRow>(`SELECT * FROM "${table}"`);
      if (rows.length > 0) {
        snapshot.set(table, rows);
      }
    }
    return snapshot;
  }

  /**
   * Re-insert the migrated snapshot rows into the freshly created schema. STRICT.
   *
   * A table's columns are the union of keys across its rows. A column the new table lacks must be
   * declared in some step's `droppedColumns`, or the restore throws naming the table and columns
   * and the whole upgrade rolls back: losing a durable column is a decision a step records, never
   * a side effect of the DDL. Declared columns are not inserted; a column the new table adds takes
   * its default. An INSERT failure (a new NOT NULL column without a default, a violated key)
   * rethrows with the table named rather than losing the rows quietly.
   *
   * Returns what it carried rather than logging it: this runs inside the schema transaction, and a
   * "preserved" line written before that transaction commits would be false if it then rolled back.
   */
  private restoreDurableTables(
    snapshot: DurableSnapshot,
    steps: readonly DurableMigration[]
  ): PreservedTable[] {
    const preserved: PreservedTable[] = [];
    for (const [table, rows] of snapshot) {
      const carried = this.restorableColumns(table, rows, steps);
      // Empty when a step emptied the table, or declared every one of its columns dropped.
      if (rows.length === 0 || carried.length === 0) {
        continue;
      }
      this.insertDurableRows(table, carried, rows);
      preserved.push({ table, rows: rows.length });
    }
    return preserved;
  }

  /** The snapshot columns of `table` to insert, after refusing any undeclared loss. */
  private restorableColumns(
    table: string,
    rows: readonly DurableRow[],
    steps: readonly DurableMigration[]
  ): string[] {
    const columns = snapshotColumns(rows);
    const newColumns = this.getTableColumns(table);
    const lost = undeclaredColumnLoss(table, columns, newColumns, steps);
    if (lost.length > 0) {
      throw new Error(
        `Durable table ${table}: column(s) ${lost.join(', ')} hold rows in the outgoing schema and ` +
          `do not exist in schema v${this.targetVersion}. A migration step in ` +
          'durable-migrations.ts must declare them in droppedColumns or carry their values into ' +
          'a column that exists; the upgrade was rolled back and nothing changed.'
      );
    }
    const declared = declaredDroppedColumns(table, steps);
    return columns.filter((column) => newColumns.has(column) && !declared.has(column));
  }

  private insertDurableRows(
    table: string,
    columns: readonly string[],
    rows: readonly DurableRow[]
  ): void {
    const columnList = columns.map((column) => `"${column}"`).join(', ');
    const placeholders = columns.map(() => '?').join(', ');
    const sql = `INSERT INTO "${table}" (${columnList}) VALUES (${placeholders})`;
    try {
      for (const row of rows) {
        this.run(
          sql,
          columns.map((column) => row[column] ?? null)
        );
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Failed to restore ${rows.length} durable row(s) into ${table} after schema recreate: ${msg}. ` +
          `This schema change needs an explicit migration for ${table}.`,
        { cause: error }
      );
    }
  }

  /**
   * Drop every table, durable ones included. Callers that need durable rows to survive
   * must bracket this with snapshotDurableTables/restoreDurableTables — ensureSchema is
   * the only such caller today.
   */
  private dropAllTables(): void {
    const tables = this.query<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type='table' AND name != 'sqlite_sequence'"
    );
    for (const { name } of tables) {
      this.run(`DROP TABLE IF EXISTS "${name}"`);
    }
  }

  /**
   * Apply the complete schema. This is the single source of truth for all tables.
   * Bump SCHEMA_VERSION at the top of this file when making changes here.
   *
   * Uses exec() to run the entire schema as a single multi-statement string.
   */
  private applySchema(): void {
    this.getDb().exec(`
      CREATE TABLE IF NOT EXISTS schema_version (
        version INTEGER PRIMARY KEY,
        applied_at TEXT DEFAULT (datetime('now'))
      );

      -- Derived hook-read view of chain_runs + chain_run_nodes (the SSOT rows).
      -- Holds only the active subset of sessions for indexed PID-scoped queries
      -- by Python hooks. Writers MUST go through ChainSessionStore.projectToHookView,
      -- not direct INSERT/UPDATE — primary writes land on chain_runs/chain_run_nodes and
      -- this table is rebuilt atomically inside the same transaction.
      -- v38: workspace_id is the run's own workspace and part of the row key (NOT NULL, no DDL
      -- DEFAULT, so a writer that omits it fails); continuity_scope_id and organization_id are gone.
      CREATE TABLE IF NOT EXISTS chain_sessions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_owner_pid TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        chain_id TEXT NOT NULL,
        state TEXT NOT NULL,
        run_status TEXT NOT NULL DEFAULT 'working',
        run_completed_at INTEGER,
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now')),
        UNIQUE (run_owner_pid, chain_id, workspace_id)
      );

      -- Shared key-value blob store for scoped state with a discriminator.
      -- Replaces what used to be 4 identical-shape tables (framework_state,
      -- gate_system_state, argument_history, resource_hash_cache) plus their
      -- per-table workspace/organization indexes. Consumers pass key to
      -- SqliteStateStoreConfig to claim a slot. Chain run state is intentionally
      -- excluded -- it lives in the per-row chain_runs/chain_run_nodes tables.
      -- v38: one slot per workspace and key. tenant_id identifies its latest writer.
      CREATE TABLE IF NOT EXISTS kv_state (
        tenant_id TEXT NOT NULL DEFAULT 'local',
        workspace_id TEXT NOT NULL,
        key TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT '{}',
        updated_at TEXT DEFAULT (datetime('now')),
        PRIMARY KEY (workspace_id, key)
      );

      CREATE TABLE IF NOT EXISTS resource_index (
        id TEXT NOT NULL,
        type TEXT NOT NULL,
        name TEXT,
        category TEXT,
        description TEXT,
        content_hash TEXT,
        file_path TEXT,
        metadata_json TEXT,
        keywords TEXT,
        indexed_at TEXT DEFAULT (datetime('now')),
        PRIMARY KEY (id, type)
      );

      CREATE TABLE IF NOT EXISTS skills_sync_manifests (
        client TEXT NOT NULL,
        scope TEXT NOT NULL CHECK (scope IN ('user', 'project')),
        resource_key TEXT NOT NULL,
        resource_id TEXT NOT NULL,
        resource_type TEXT NOT NULL,
        source_hash TEXT NOT NULL,
        output_hash TEXT NOT NULL,
        output_files TEXT NOT NULL,
        exported_at TEXT NOT NULL,
        config_hash TEXT NOT NULL,
        source_snapshot TEXT,
        PRIMARY KEY (client, scope, resource_key)
      );

      CREATE TABLE IF NOT EXISTS version_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        -- v38: the owner ('local' until auth exists). It does not isolate; workspace_id does.
        tenant_id TEXT NOT NULL DEFAULT 'local',
        -- v38: the location a history belongs to -- a workspace id, a config file's
        -- config:<digest>, or legacy:<old tenant_id> for a row the v38 step carried. NOT NULL with
        -- no DDL DEFAULT: a writer that omits it fails rather than filing a row nowhere.
        workspace_id TEXT NOT NULL,
        resource_type TEXT NOT NULL,
        resource_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        snapshot TEXT NOT NULL,
        diff_summary TEXT DEFAULT '',
        description TEXT DEFAULT '',
        created_at TEXT NOT NULL,
        -- v29: the hash of this row's recorded file set, or NULL for a projection-only row.
        -- A CACHE over version_entries, which is authoritative -- it buys O(1) "did anything
        -- change" and gives the startup check a recomputable claim. Nullable with NO DDL DEFAULT,
        -- the chain_run_nodes.origin precedent: validate:no-phantom-columns exempts defaulted
        -- columns, so a default would hide a dropped writer from the gate built to catch it.
        -- NULL is a real value -- the row restores through SnapshotContract, as every pre-v29 row
        -- does -- so nothing here is backfilled.
        tree_hash TEXT,
        -- v29: which root class the recorded bytes were read FROM -- one of the file-set
        -- enumerator's four values, 'primary' | 'overlay' | 'bundled' | 'unknown'. Not validated
        -- by a CHECK, for the same reason no other vocabulary column in this schema carries one:
        -- the owning enumerator is the SSOT and a second copy here would drift from it.
        --
        -- It exists because a restore is not root-agnostic. Bytes recorded from the BUNDLED
        -- catalog restore into the workspace as a NEW override, which is a different act from
        -- restoring a workspace file over itself, and the preview has to say so. Deriving it at
        -- restore time is not available: the roots are resolved per process, so a row written
        -- under one root layout would be re-classified under another.
        --
        -- NULL iff tree_hash is NULL -- a projection-only row read no root. Nullable with no DDL
        -- DEFAULT, the same reasoning as tree_hash: a default would exempt it from
        -- validate:no-phantom-columns, and 'primary' is exactly the value a dropped writer would
        -- be papered over with.
        tree_origin TEXT
      );

      -- v29: content-addressed file bytes, keyed PER WORKSPACE.
      --
      -- The key is (tenant_id, workspace_id, hash), not hash alone: one state.db serves every
      -- project on the machine, and a global key would make one workspace's blob the storage for
      -- another's identical file. Cross-workspace dedup is the thing given up, deliberately; in
      -- exchange there is no surface, even in principle, on which one workspace can observe that
      -- another holds a given byte sequence. tenant_id and workspace_id are the values the OWNING
      -- version_history row carries, resolved once and passed down -- never re-derived here.
      -- v38 added workspace_id to the key; it isolates, and tenant_id names the owner.
      CREATE TABLE IF NOT EXISTS objects (
        tenant_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        -- 'sha256:<hex>'. Content-addressed, so an identical file written twice is one row.
        hash TEXT NOT NULL,
        bytes BLOB NOT NULL,
        -- length(bytes), redundant by construction and cheap: it is the integrity check that
        -- costs no re-hash, so a truncated BLOB round-trip is visible without reading every byte.
        size INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (tenant_id, workspace_id, hash)
      );

      -- v29: the manifest. One row per (version row, path) -- this IS the tree, as a table rather
      -- than as a parseable object, so reachability is one SQL predicate instead of a recursive
      -- walk over blobs that can themselves fail to parse.
      --
      -- FOREIGN KEYS ARE LIVE ON BOTH WRITERS, contrary to what a grep for PRAGMA foreign_keys
      -- over this repo suggests: node:sqlite's DatabaseSync enables them by default, and both writing
      -- openers are DatabaseSync. So the CASCADE fires and the RESTRICT refuses, today. The
      -- Python hooks open read-only through sqlite3, where the default is off -- a reader cannot
      -- violate a constraint.
      --
      -- Do NOT read that as "the cascade can be relied on to prune entries": it is a per-CONNECTION
      -- driver default, not something this repo asserts, and any opener that turns it off writes
      -- into the same file. A prune should delete its entries explicitly, and the startup
      -- referential check is what finds the rows an opener without constraints left behind.
      CREATE TABLE IF NOT EXISTS version_entries (
        version_row_id INTEGER NOT NULL REFERENCES version_history(id) ON DELETE CASCADE,
        -- Both denormalised from the owning version_history row so the object reference can be a
        -- single composite key. They are not a second scope channel: they are two thirds of the
        -- foreign key below, and the only values they may ever hold are the parent row's own.
        tenant_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        -- POSIX, RELATIVE to the resource's root directory. Never absolute: a restore re-roots
        -- onto the primary resource root, and an absolute path would write outside it.
        path TEXT NOT NULL,
        object_hash TEXT NOT NULL,
        PRIMARY KEY (version_row_id, path),
        FOREIGN KEY (tenant_id, workspace_id, object_hash)
          REFERENCES objects(tenant_id, workspace_id, hash) ON DELETE RESTRICT
      );

      CREATE TABLE IF NOT EXISTS resource_changes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id TEXT NOT NULL DEFAULT 'local',
        workspace_id TEXT,
        timestamp TEXT NOT NULL,
        source TEXT NOT NULL,
        operation TEXT NOT NULL,
        resource_type TEXT NOT NULL,
        resource_id TEXT NOT NULL,
        file_path TEXT,
        content_hash TEXT,
        previous_hash TEXT,
        -- 1/0 when the change decided a version_history row (a disk edit), NULL otherwise.
        version_recorded INTEGER,
        -- The loader's refusal, or why a version was not recorded. Never resource content.
        reason TEXT
      );

      -- One row per chain run. Replaces the chain_run_registry blob at v22.
      -- Run-level facts that anything queries are columns; the state column carries only the
      -- genuinely document-shaped remainder (blueprint, originalArgs, stepAnswers, unknownsLedger,
      -- reviews, pendingShellVerification, telemetry counters, executionOrder).
      -- current_node_id is NOT duplicated into that document — the column is the single
      -- source, and NULL means the run advanced past its terminal node.
      CREATE TABLE IF NOT EXISTS chain_runs (
        session_id TEXT PRIMARY KEY,
        chain_id TEXT NOT NULL,
        base_chain_id TEXT NOT NULL,
        run_owner_pid TEXT NOT NULL,
        workspace_id TEXT,
        run_status TEXT NOT NULL,
        current_node_id TEXT,
        state TEXT NOT NULL,
        created_at INTEGER,
        last_activity INTEGER,
        run_completed_at INTEGER,
        -- Single-use cross-client handoff token (2A). NULL except between mint and claim;
        -- the claim nulls it in the same UPDATE that rewrites run_owner_pid.
        handoff_token TEXT
      );

      -- One row per node of a run, in run order. position is the per-run order and is
      -- mutable (P4 reorders inside the persistence transaction); it is NOT identity —
      -- (session_id, node_id) is. The step lifecycle columns carry what the old blob held
      -- in ChainState.stepStates: milestone is the queryable StepLifecycle, and the four
      -- companions are the substate the lifecycle alone cannot express (a placeholder step
      -- and a genuinely completed one both read 'completed').
      CREATE TABLE IF NOT EXISTS chain_run_nodes (
        session_id TEXT NOT NULL,
        node_id TEXT NOT NULL,
        position INTEGER NOT NULL,
        prompt_id TEXT NOT NULL,
        step_name TEXT,
        milestone TEXT,
        is_placeholder INTEGER,
        rendered_at INTEGER,
        responded_at INTEGER,
        completed_at INTEGER,
        -- P4 (v23): provenance. 'planned' when the node was in the run at creation,
        -- 'inserted' when the mutation policy added it mid-run. NOT NULL with no DEFAULT so
        -- dropping it from the writer's column list fails loudly instead of filling 'planned'.
        origin TEXT NOT NULL,
        -- Which declared unknown caused an insertion. NULL on planned rows (the fact does not
        -- exist there); non-NULL on inserted rows, which is what the per-unknown-id insertion
        -- cap counts. Not recoverable from node_id: mintInsertionId slugifies and suffixes.
        origin_unknown_id TEXT,
        -- v34 (P6.253): the ordinal of the node the run stood on when a remainder was accepted.
        -- An appended remainder sits at the END of the run, so its position is not when it came;
        -- the per-unknown-id remainder cap reads this instead. NULL on planned and inserted rows.
        -- Nullable with NO DDL DEFAULT, for the reason origin has none.
        accepted_at_step INTEGER,
        -- v24: the phase-guard section headers this step's prompt actually declared, JSON array
        -- of verbatim header strings. Nullable with NO DDL DEFAULT, for the same reason origin
        -- has none: validate:no-phantom-columns exempts defaulted columns, so a default would
        -- hide a dropped writer from the one gate built to catch that. NULL is a real value here
        -- -- it means no declaration was recorded, which the verification stage reads as nothing
        -- being declared, and therefore blocks on nothing. Partial population BY ROW TYPE, the
        -- same reading as the v21 and v23 telemetry columns.
        declared_sections_json TEXT,
        -- A.5 (v27): what a caller-contributed node declared about ITSELF. A remainder node has
        -- no row in parsedCommand.steps, so these two are the only surviving statement of its
        -- arguments and its delegation operator once the process restarts.
        --
        -- delegated is 0/1/NULL rather than NOT NULL DEFAULT 0: NULL means "declared nothing",
        -- which is not the same claim as "declared not delegated", and a DDL default would hide
        -- a dropped writer from validate:no-phantom-columns.
        delegated INTEGER,
        -- Resolved argument bag, JSON object. NULL when the node declared no arguments.
        args_json TEXT,
        -- v32 (P6.101): the contributed node's step gate ids, JSON array. NULL when its step
        -- declared none, and on every planned and inserted node, whose gates live on their parse
        -- step. Nullable with NO DDL DEFAULT, for the reason origin has none.
        inline_gate_ids TEXT,
        -- v31 (Tier 4): when a detached (await: run) step's brief was rendered. NULL on every
        -- blocking node and on a detached node the run has not reached. A spawned node whose
        -- milestone is not a real completed output is one the run may not complete without.
        -- Nullable with NO DDL DEFAULT, for the reason origin has none.
        spawned_at INTEGER,
        updated_at INTEGER,
        PRIMARY KEY (session_id, node_id)
      );

      -- Durable per-step (or per-chain when step_number IS NULL) execution records.
      -- Append-only series forms the queryable execution log.
      -- session_id is the application-level ChainSession.sessionId (TEXT), not chain_sessions.id.
      -- No FK constraint by design — matches existing schema convention; lookup is by index.
      CREATE TABLE IF NOT EXISTS execution_records (
        execution_id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL DEFAULT 'local',
        workspace_id TEXT,
        session_id TEXT NOT NULL,
        chain_id TEXT,
        step_number INTEGER,
        -- Which node produced this record. Nullable: run-level terminal records describe a
        -- run, not a node, and bind it NULL explicitly. step_number stays the
        -- ordinal-at-write, so the append-only log never renumbers.
        node_id TEXT,
        prompt_id TEXT,
        status TEXT NOT NULL,
        substate_json TEXT,
        input_required_json TEXT,
        evidence_json TEXT,
        gate_verdicts_json TEXT NOT NULL DEFAULT '[]',
        error_message TEXT,
        started_at INTEGER NOT NULL,
        completed_at INTEGER,
        -- Run-level telemetry (record-only, D4). Bound on terminal records only; NULL on
        -- per-step 'working' rows by design. Nullable because the fact does not exist yet
        -- on a non-terminal row, not because nothing writes them.
        steps_planned INTEGER,
        gates_fired INTEGER,
        gate_retries INTEGER,
        unknowns_opened INTEGER,
        unknowns_closed INTEGER,
        -- P4 (v23): what the adaptive mutation policy did to this run's node list. Same
        -- terminal-rows-only posture as the five above; they arrive together on one
        -- getRunTelemetry object, so no writer can bind one group and miss the other.
        nodes_inserted INTEGER,
        nodes_skipped INTEGER,
        -- D-8 (v26): what the mid-chain blocking-unknown interrupt did to this run.
        -- interrupts_raised counts BLOCKING LEDGER ENTRIES, not raise events, and
        -- remainders_accepted counts DISTINCT unknown ids that spent a remainder — the same
        -- unit replaceRemainder's per-unknown-id cap counts. Terminal-rows-only, riding the same
        -- getRunTelemetry object as the two groups above. These are the surviving record once
        -- chain_runs/chain_run_nodes (ephemeral, PID-deleted) are gone: the ledger holding the
        -- statements never outlives the process at all.
        interrupts_raised INTEGER,
        remainders_accepted INTEGER,
        -- Delegation handoff evidence (v30, replacing the v24 acknowledgment boolean).
        -- Bound at capture time by StepCaptureService for EVERY delegated step, in both
        -- evidence modes: the REASON the resume was or was not acceptable, as
        -- resolveHandoffEvidenceReason returned it. 'ok' — the HANDOFF RESULT trailer named
        -- this node; 'trailer' — no trailer at all; 'node-line' — a trailer with no node: line;
        -- 'node-mismatch' — a node: line naming some other node. NULL means exactly one thing:
        -- the step was not delegated (plus every render/terminal row, which describe no step
        -- capture). Partial population BY ROW TYPE, same reading as the v21/v23 columns above.
        -- The CHECK is the enumeration: HANDOFF_EVIDENCE_REASONS in
        -- shared/types/handoff-evidence.ts is its one source, and a writer that
        -- drifts to a fifth spelling fails here rather than widening the column silently. No DDL
        -- DEFAULT deliberately, for the same reason chain_run_nodes.origin has none:
        -- validate:no-phantom-columns exempts defaulted columns, and a default would hide a
        -- dropped writer from the one gate built to notice it.
        handoff_evidence TEXT CHECK (
          handoff_evidence IS NULL
          OR handoff_evidence IN ('ok', 'trailer', 'node-line', 'node-mismatch')
        ),
        created_at TEXT DEFAULT (datetime('now'))
      );

      CREATE INDEX IF NOT EXISTS idx_chain_sessions_run_owner ON chain_sessions(run_owner_pid);
      CREATE INDEX IF NOT EXISTS idx_chain_sessions_workspace ON chain_sessions(workspace_id);
      CREATE INDEX IF NOT EXISTS idx_chain_sessions_chain ON chain_sessions(chain_id);
      CREATE INDEX IF NOT EXISTS idx_resource_index_type ON resource_index(type);
      CREATE INDEX IF NOT EXISTS idx_kv_state_workspace ON kv_state(workspace_id);
      CREATE INDEX IF NOT EXISTS idx_resource_changes_tenant ON resource_changes(tenant_id, timestamp);
      CREATE INDEX IF NOT EXISTS idx_ssm_client_scope ON skills_sync_manifests(client, scope);
      CREATE INDEX IF NOT EXISTS idx_version_history_resource ON version_history(tenant_id, workspace_id, resource_type, resource_id);
      -- A version number is an IDENTITY within a resource's history, not an attribute of a row:
      -- every reader selects by it (getVersion, compareVersions, rollback), so two rows sharing
      -- one makes those reads return whichever SQLite reached first. This index is also the gate
      -- that closes the class — it refuses a duplicate from ANY writer, including one nobody
      -- enumerated, which a name-keyed source scan could not do. The owner is not part of the
      -- key: versions are numbered per workspace (every writer takes MAX within one), so a
      -- second owner's duplicate in the same workspace is a duplicate.
      CREATE UNIQUE INDEX IF NOT EXISTS idx_version_history_key ON version_history(workspace_id, resource_type, resource_id, version);
      -- The reachability index: the sweep and the startup check both ask "is this object
      -- referenced by any entry in this workspace", which is exactly this key.
      CREATE INDEX IF NOT EXISTS idx_version_entries_object ON version_entries(tenant_id, workspace_id, object_hash);
      CREATE INDEX IF NOT EXISTS idx_version_history_workspace ON version_history(workspace_id);
      CREATE INDEX IF NOT EXISTS idx_resource_changes_workspace ON resource_changes(workspace_id);
      CREATE INDEX IF NOT EXISTS idx_chain_runs_run_owner ON chain_runs(run_owner_pid);
      CREATE INDEX IF NOT EXISTS idx_chain_runs_workspace ON chain_runs(workspace_id);
      CREATE INDEX IF NOT EXISTS idx_chain_runs_base_chain ON chain_runs(base_chain_id);
      CREATE INDEX IF NOT EXISTS idx_chain_run_nodes_session ON chain_run_nodes(session_id, position);
      CREATE INDEX IF NOT EXISTS idx_execution_records_session ON execution_records(session_id);
      CREATE INDEX IF NOT EXISTS idx_execution_records_chain ON execution_records(chain_id);
      CREATE INDEX IF NOT EXISTS idx_execution_records_started ON execution_records(started_at);
      CREATE INDEX IF NOT EXISTS idx_execution_records_tenant ON execution_records(tenant_id);
      CREATE INDEX IF NOT EXISTS idx_chain_sessions_run_status ON chain_sessions(run_status);
    `);
    // Bound, not interpolated: the DDL literal above is read verbatim by the Python hook fixtures
    // (hooks/tests/test_db_reader.py), which refuse any interpolation they cannot resolve.
    this.run('INSERT OR IGNORE INTO schema_version (version) VALUES (?)', [this.targetVersion]);
    this.applyViews();
  }

  /**
   * (Re)create the derived views unconditionally.
   *
   * Views are pure derivations with no rows of their own, so recreating them is free — and
   * necessary: the IF-NOT-EXISTS form of view creation cannot replace an existing
   * definition, and the version-bump recreate path only drops tables. A database file created before a view
   * repair therefore kept its stale definition at ANY later schema version (observed live
   * 2026-08-11: a file at v22 still carried the pre-v20 v_execution_status referencing
   * cs.tenant_id and $.state.currentStep, so the F12 repair never reached it). Called from
   * applySchema() and on every version-match boot so the embedded DDL is always live.
   */
  private applyViews(): void {
    this.getDb().exec(`
      DROP VIEW IF EXISTS v_execution_status;
      DROP VIEW IF EXISTS v_execution_history;

      -- Cross-language SSOT view consumed by both TS server and Python hooks (db_reader.py).
      -- Single query answers "where is this chain run right now and what's the next action?".
      -- ChainSession is serialized as JSON in chain_sessions.state; nested ChainState is at $.state.
      CREATE VIEW v_execution_status AS
      SELECT
        cs.id AS row_id,
        json_extract(cs.state, '$.sessionId') AS session_id,
        cs.chain_id,
        cs.run_status,
        cs.run_completed_at,
        json_extract(cs.state, '$.currentStep') AS current_step,
        json_extract(cs.state, '$.totalSteps') AS total_steps,
        json_extract(cs.state, '$.lastActivity') AS last_activity,
        json_extract(cs.state, '$.currentStepReview') AS current_step_review,
        json_extract(cs.state, '$.pendingShellVerification') AS pending_shell_verification,
        cs.run_owner_pid,
        cs.workspace_id,
        (SELECT MAX(started_at) FROM execution_records er
          WHERE er.session_id = json_extract(cs.state, '$.sessionId')) AS last_execution_at,
        (SELECT er.error_message FROM execution_records er
          WHERE er.session_id = json_extract(cs.state, '$.sessionId')
            AND er.error_message IS NOT NULL
          ORDER BY er.started_at DESC LIMIT 1) AS last_error,
        cs.updated_at
      FROM chain_sessions cs;

      -- Companion to v_execution_status, reading the ledger DIRECTLY.
      --
      -- v_execution_status selects FROM chain_sessions, which is DELETEd per-PID at
      -- cleanup, so it structurally cannot report a run that finished: it returned 0 rows
      -- against 64 live execution_records when this view was added. Widening that view
      -- could not fix it -- its FROM clause is the defect -- so history gets its own view.
      --
      -- One row per session, carrying the latest record's state plus a count of the whole
      -- series. MAX(execution_id) identifies the newest record because execution ids are
      -- monotonic ULIDs (see ExecutionRecordStore), so lexical order IS creation order.
      CREATE VIEW v_execution_history AS
      SELECT
        latest.session_id,
        latest.chain_id,
        latest.prompt_id,
        latest.status              AS current_status,
        latest.step_number         AS current_step,
        latest.error_message,
        agg.record_count,
        agg.first_started_at,
        latest.started_at          AS last_started_at,
        latest.completed_at        AS last_completed_at,
        latest.tenant_id,
        latest.workspace_id
      FROM (
        SELECT session_id,
               COUNT(*)          AS record_count,
               MIN(started_at)   AS first_started_at,
               MAX(execution_id) AS latest_execution_id
        FROM execution_records
        GROUP BY session_id
      ) agg
      JOIN execution_records latest ON latest.execution_id = agg.latest_execution_id;
    `);
  }

  /**
   * Fail startup when the live schema and TABLE_CONTRACTS disagree.
   *
   * A contract is worth what it is checked against. Without this, a table added to
   * applySchema() with no contract entry — or an entry for a table that was removed — stays
   * invisible until something downstream depends on a table nobody declared the ownership,
   * posture, or retention of. That is how all eleven audited findings accumulated.
   *
   * sqlite_master also lists tables SQLite creates for itself: sqlite_sequence materializes
   * as soon as any table declares AUTOINCREMENT. Those are excluded, not declared, because
   * their existence depends on unrelated DDL details.
   */
  private assertSchemaMatchesContracts(): void {
    const liveTables = this.listSchemaObjects('table').filter(
      (name) => !SQLITE_INTERNAL_TABLES.includes(name)
    );
    const liveViews = this.listSchemaObjects('view');

    const declaredTables = new Set(CONTRACTED_TABLE_NAMES);
    const declaredViews = new Set(VIEW_CONTRACTS.map((contract) => contract.view));

    const problems: string[] = [];
    const report = (label: string, names: string[]): void => {
      if (names.length > 0) {
        problems.push(`${label}: ${names.join(', ')}`);
      }
    };

    report(
      'tables present with no contract',
      liveTables.filter((name) => !declaredTables.has(name))
    );
    report(
      'contracted tables absent from the database',
      [...declaredTables].filter((name) => !liveTables.includes(name))
    );
    report(
      'views present with no contract',
      liveViews.filter((name) => !declaredViews.has(name))
    );
    report(
      'contracted views absent from the database',
      [...declaredViews].filter((name) => !liveViews.includes(name))
    );

    if (problems.length > 0) {
      throw new Error(
        `state.db does not match table-contracts.ts — ${problems.join('; ')}. ` +
          'Declare the change in src/infra/database/table-contracts.ts, including owner, ' +
          'posture, scope, and retention.'
      );
    }
  }

  private listSchemaObjects(type: 'table' | 'view'): string[] {
    return this.query<{ name: string }>('SELECT name FROM sqlite_master WHERE type = ?', [
      type,
    ]).map((row) => row.name);
  }

  private getTableColumns(tableName: string): Set<string> {
    const rows = this.query<{ name?: string }>(`PRAGMA table_info(${tableName})`);
    return new Set(
      rows
        .map((row) => row.name)
        .filter((name): name is string => typeof name === 'string' && name.length > 0)
    );
  }

  /**
   * Shut down the process-wide instance, if one was ever opened.
   *
   * Shutdown must not route through `getInstance()`, which CREATES an engine when none
   * exists — a teardown path that constructs the thing it is tearing down would open a
   * database handle during shutdown and log a checkpoint for a file nobody wrote.
   */
  static async shutdownInstance(): Promise<void> {
    if (SqliteEngine.instance) {
      await SqliteEngine.instance.shutdown();
    }
  }

  /**
   * Shutdown and cleanup
   */
  async shutdown(): Promise<void> {
    this.logger.info('Shutting down SqliteEngine...');

    if (this.db) {
      this.checkpointWal();
      this.db.close();
      this.db = null;
    }

    this.initialized = false;
    SqliteEngine.instance = null;

    this.logger.info('SqliteEngine shutdown complete');
  }

  /**
   * Truncate the write-ahead log so the next process opens a small file.
   *
   * SQLite checkpoints on its own when the LAST connection closes, which is why this
   * looks redundant. It is not: `state.db` typically has concurrent readers (Python
   * hooks, the skills-sync CLI), so this connection is often not the last one and that
   * automatic pass is skipped. Measured 2026-08-05 — a 4.2 MB WAL against a 598 KB
   * database, because shutdown never ran at all.
   *
   * A checkpoint may return SQLITE_BUSY while a reader holds the file. That is not a
   * shutdown failure: the WAL stays valid and replayable, and the next clean close
   * retries. So this logs and returns rather than throwing — a throw here would skip
   * `db.close()` below and leak the handle, trading a large file for a lost one.
   */
  private checkpointWal(): void {
    try {
      this.db?.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.logger.warn(`WAL checkpoint skipped during shutdown: ${msg}`);
    }
  }

  /**
   * Get current schema version.
   *
   * Missing authority means fresh only when no application schema exists. An existing authority
   * must contain exactly one positive integer; failed reads and malformed rows refuse startup.
   *
   * The recovery hint ("use a compatible runtime…") is attached only where it is true: a read that
   * failed because another process held the file past `busy_timeout` says so instead, because the
   * file is fine and the remedy is to wait, not to recover it.
   */
  getSchemaVersion(): number {
    try {
      const authority = this.queryOne<{ type: string }>(
        "SELECT type FROM sqlite_master WHERE name = 'schema_version'"
      );
      if (authority === null) {
        const existing = this.queryOne<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT GLOB 'sqlite_*' LIMIT 1"
        );
        if (existing !== null) {
          throw new Error(
            `schema_version is absent but application schema exists (${existing.name})`
          );
        }
        return 0;
      }
      if (authority.type !== 'table') {
        throw new Error('schema_version must be a table');
      }
      const rows = this.query<{ version: unknown }>('SELECT version FROM schema_version');
      const version = rows[0]?.version;
      if (
        rows.length !== 1 ||
        typeof version !== 'number' ||
        !Number.isSafeInteger(version) ||
        version <= 0
      ) {
        throw new Error('schema_version must contain exactly one positive safe integer version');
      }
      return version;
    } catch (error) {
      const prefix = `Cannot read schema authority at ${this.dbPath} (supported schema ${this.targetVersion}): ${messageOf(error)}.`;
      if (isSqliteLockError(error)) {
        throw new Error(`${prefix} ${LOCK_REMEDY}`, { cause: error });
      }
      throw new Error(
        `${prefix} Use a compatible runtime to inspect/recover this database, or set MCP_RUNTIME_ROOT to an isolated directory.`,
        { cause: error }
      );
    }
  }

  private getSupportedSchemaVersion(): number {
    const version = this.getSchemaVersion();
    if (version > this.targetVersion) {
      throw new Error(
        `Database at ${this.dbPath} has schema ${version}, newer than supported schema ${this.targetVersion}. ` +
          'Use a compatible server runtime, or set MCP_RUNTIME_ROOT to an isolated directory. ' +
          'Retire or isolate incompatible writers before recovering the shared database.'
      );
    }
    return version;
  }
}
