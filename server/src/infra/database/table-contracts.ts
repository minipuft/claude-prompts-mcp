// @lifecycle canonical - Declares the per-table contract every state.db table must satisfy
/**
 * Table Contracts — the SSOT for what each table in `state.db` IS.
 *
 * Four properties went undeclared for the life of this schema, and every one of the findings
 * in `plans/sqlite-layer-remediation-2026-08-03.md` traces back to one of them being assumed
 * differently by two modules:
 *
 *   owner     — exactly one module may write the table. A second writer is how `version_history`
 *               ended up with two divergent CREATE statements, and how `kv_state` acquired a raw
 *               SQL writer that bypasses the scope columns the store populates.
 *   posture   — whether rows may be discarded when the schema is recreated. Treating this as a
 *               binary ("ephemeral or not") is what silently destroyed resource rollback history:
 *               `resource_index` and `version_history` are both "not ephemeral" yet need opposite
 *               handling.
 *   scope     — what the identity columns mean HERE. Until v20 `tenant_id` carried a server PID
 *               in some tables, a workspace id in others, and the literal 'default' in the rest.
 *   retention — an append-only table with no declared bound grows until the disk does. `state.db`
 *               is shared across every project on the machine, so "small in my repo" is not a bound.
 *
 * This file is data, not behavior: it imports nothing so that build-time gates can read it
 * without pulling `node:sqlite` or the engine singleton into a validation process.
 *
 * Consumers:
 *   - `sqlite-engine.ts` — derives the durable set for schema recreate, and asserts at startup
 *     that the live schema matches these declarations
 *   - `scripts/validate-table-contracts.js` — DDL/declaration set equality, ownership, readers
 *   - `scripts/validate-no-phantom-columns.js` — every declared column has a writer
 */

/**
 * Whether a table's rows may be discarded when SCHEMA_VERSION changes.
 *
 * - `derived`   — reconstructible from a source outside the database. MUST name `rebuiltFrom`.
 * - `ephemeral` — not reconstructible, but losing it is accepted (live-run state the restart
 *                 already invalidated, or rows coupled to the schema version being replaced).
 * - `durable`   — exists nowhere else. Carried across a schema recreate; losing it is data loss.
 */
export type Posture = 'derived' | 'ephemeral' | 'durable';

/** What the identity columns (`run_owner_pid`/`tenant_id`, `workspace_id`, `organization_id`) mean in a table. */
export type ScopeKind =
  /** No meaningful scope — the table is global to the file. */
  | 'none'
  /** Rows are partitioned per workspace, resolved via `resolveContinuityScopeId`. */
  | 'workspace'
  /** `run_owner_pid` holds the OS process id of the server that owns the run. */
  | 'run-owner-pid'
  /** Rows are partitioned by export client + scope (skills sync). */
  | 'client-scope';

/** The declared growth bound. Every append-only table states one. */
export type Retention =
  | { readonly maxRows: number }
  | { readonly maxRowsPerResource: number }
  | { readonly maxAgeDays: number }
  /** Bounded by something outside the table (resource count, one row per key). State why. */
  | 'unbounded-justified';

/**
 * A violation that exists today and is tolerated until a named change removes it.
 *
 * `closedBy` is mandatory and is the whole point: an exception that cannot name what retires it
 * is a permanent bypass wearing a TODO's clothes. The gates print these, so an exception whose
 * tier has already shipped shows up as noise and gets deleted.
 */
export interface AcceptedException {
  /** A module path (foreign writer) or a column name (phantom column). */
  readonly subject: string;
  readonly reason: string;
  /** What removes this exception — e.g. 'Tier 4.2'. */
  readonly closedBy: string;
}

export interface TableContract {
  /** Table name exactly as it appears in `applySchema()`. */
  readonly table: string;
  /** Repo-relative path of the single module permitted to write this table. */
  readonly owner: string;
  readonly posture: Posture;
  readonly scope: ScopeKind;
  readonly retention: Retention;
  /** Why `retention` is what it is — required when retention is 'unbounded-justified'. */
  readonly retentionRationale?: string;
  /** Where rows come back from. Required when `posture` is 'derived', absent otherwise. */
  readonly rebuiltFrom?: string;
  /**
   * Repo-relative paths that read this table, excluding the owner's own read-back.
   *
   * An empty array is a FINDING, not a default: a table written and never read is either a
   * missing consumer or a redundant channel. Entries that are legitimately empty today must
   * carry `finding` naming the tier that closes them.
   */
  readonly readers: readonly string[];
  /** An accepted open violation. MUST name what closes it, so the exception cannot outlive it. */
  readonly finding?: string;
  /** Modules other than `owner` that write or declare DDL for this table today. */
  readonly acceptedForeignWriters?: readonly AcceptedException[];
  /** Declared columns with no writer in the owner today. */
  readonly acceptedPhantomColumns?: readonly AcceptedException[];
}

export interface ViewContract {
  readonly view: string;
  /** The table this view projects. Its owner also owns the view's DDL. */
  readonly sourceTable: string;
  readonly readers: readonly string[];
  readonly finding?: string;
}

/**
 * Tables SQLite creates on its own. They appear in `sqlite_master` but never in `applySchema()`,
 * so set-equality checks must exclude them or they report a permanent false mismatch.
 * `sqlite_sequence` materializes as soon as any table declares AUTOINCREMENT.
 */
export const SQLITE_INTERNAL_TABLES: readonly string[] = ['sqlite_sequence'];

export const TABLE_CONTRACTS: readonly TableContract[] = [
  {
    table: 'schema_version',
    owner: 'src/infra/database/sqlite-engine.ts',
    posture: 'derived',
    rebuiltFrom: 'applySchema() writes the current SCHEMA_VERSION on every recreate',
    scope: 'none',
    retention: { maxRows: 1 },
    readers: ['src/infra/database/sqlite-engine.ts'],
  },
  // `tenants` was deleted by Tier 6.3 (F10). It held one seeded row, had no reader outside tests
  // that inserted into it only to prove it existed, and no foreign key referenced it — `tenant_id`
  // on the other tables is a bare TEXT column, never a REFERENCES. It was a registry nothing
  // registered with. `readers: []` is what surfaced it.
  {
    table: 'chain_sessions',
    owner: 'src/modules/chains/manager.ts',
    posture: 'derived',
    rebuiltFrom:
      'chain_runs + chain_run_nodes, via ChainSessionStore.projectToHookView in the same ' +
      'transaction that writes them',
    scope: 'run-owner-pid',
    retention: 'unbounded-justified',
    retentionRationale:
      'Holds only live runs; rows are DELETEd per-PID by cleanupStalePidRows when a server exits.',
    readers: ['hooks/lib/db_reader.py', 'src/infra/database/sqlite-engine.ts'],
    // F3 closed at v20: the PID column is now named `run_owner_pid`, so no column name means both
    // a run owner and a workspace. Scope columns remain `workspace_id`/`organization_id`, bound by
    // projectToHookView from the store's defaultScope (Tier 4) — run ownership and workspace scope
    // are separate questions and now have separate names. `continuity_scope_id` (v33, R70) is the
    // run's own scope, part of the row key with the PID and the chain id: one process serving two
    // workspaces holds `chain-x#1` in each. It is not `workspace_id`, which stays the launch
    // workspace.
  },
  {
    table: 'kv_state',
    owner: 'src/infra/database/stores/sqlite-store.ts',
    posture: 'ephemeral',
    scope: 'workspace',
    retention: 'unbounded-justified',
    retentionRationale:
      'One row per (scope, key) discriminator, so growth is bounded by workspace count. ' +
      "The key='arg_history' payload is itself capped at 50 entries per chain by its writer.",
    readers: [
      'src/engine/frameworks/framework-state-store.ts',
      'src/engine/gates/gate-state-store.ts',
      'src/infra/observability/tracking/resource-change-tracker.ts',
      'src/modules/text-refs/argument-history-tracker.ts',
    ],
    finding:
      'One open violation. F9 (argument-history-tracker.ts writing raw SQL with a hardcoded ' +
      "'default' scope) was closed by Tier 4.2 — it now receives a SqliteStateStore through the " +
      'StateStore interface, built by the composition root because neither modules/ nor mcp/ may ' +
      'import infra/. Still open: ' +
      "mixed posture — key='resource_hashes' is a cache, but key='framework', 'gates' and " +
      "'arg_history' are user state that today does not survive a SCHEMA_VERSION bump. The table " +
      'carries one posture while its discriminators need two. Not closed by any current tier — ' +
      'raised during Tier 1 and recorded in the deviation log for a scoping decision.',
    // Foreign-writer exception removed by Tier 4.2: the tracker no longer writes SQL at all.
    // It is still a reader above, but reads go through the injected store.
    acceptedPhantomColumns: [
      {
        subject: 'key',
        reason:
          'FALSE POSITIVE with the same cause as the two below, newly exposed by Tier 4.2. The ' +
          "tracker's raw INSERT was the only statement naming this column as a literal; now that " +
          'it goes through SqliteStateStore, the discriminator is bound from the PRAGMA-derived ' +
          'column list and no literal names it. The column is unambiguously written — every ' +
          'kv_state row in a live database has one.',
        closedBy:
          "Gate improvement: teach collectWrittenColumns to resolve the store's PRAGMA-derived " +
          'column list. Same fix as organization_id/workspace_id below.',
      },
      {
        subject: 'organization_id',
        reason:
          'FALSE POSITIVE, not a defect. SqliteStateStore assembles its column list at runtime ' +
          'from PRAGMA table_info, so no literal INSERT names this column anywhere. It IS ' +
          'written — tests/integration/database/sqlite-backend.test.ts asserts the canonical ' +
          'identity columns after a scoped save.',
        closedBy:
          "Gate improvement: teach collectWrittenColumns to resolve the store's PRAGMA-derived " +
          'column list. Until then this entry is what keeps the blind spot visible.',
      },
      {
        subject: 'workspace_id',
        reason:
          'FALSE POSITIVE for the same reason as organization_id — dynamically assembled INSERT.',
        closedBy: 'Gate improvement, as above.',
      },
    ],
  },
  {
    table: 'resource_index',
    owner: 'src/infra/database/resource-indexer.ts',
    posture: 'derived',
    rebuiltFrom: 'YAML resource files, rescanned on every startup and on hot reload',
    scope: 'none',
    retention: 'unbounded-justified',
    retentionRationale: 'One row per on-disk resource; bounded by the resource tree itself.',
    readers: ['hooks/lib/db_reader.py', 'src/modules/skills-sync/service.ts'],
  },
  {
    table: 'skills_sync_manifests',
    owner: 'src/modules/skills-sync/service.ts',
    posture: 'durable',
    scope: 'client-scope',
    retention: 'unbounded-justified',
    retentionRationale:
      'One row per exported resource per (client, scope); the owner rewrites the set on each export.',
    readers: ['src/mcp/tools/skills-sync.ts'],
    acceptedPhantomColumns: [
      {
        subject: 'version',
        reason:
          'Export and sync filled this stamp from version history and nothing read it back, so ' +
          'they stopped. The column stays because dropping it bumps SCHEMA_VERSION, and a bump ' +
          'rebuilds every non-durable table for every server sharing the file.',
        closedBy:
          'The next SCHEMA_VERSION bump: remove `version` and `version_date` from the DDL and ' +
          "declare both in that bump's `droppedColumns`.",
      },
      {
        subject: 'version_date',
        reason: 'Same stamp as `version` above, and the same reason it stays.',
        closedBy: 'The next SCHEMA_VERSION bump, together with `version`.',
      },
    ],
  },
  {
    table: 'version_history',
    owner: 'src/modules/versioning/version-history-service.ts',
    posture: 'durable',
    scope: 'workspace',
    // The DEFAULT bound, which `versioning.maxVersions` replaces — so this number states the
    // shape of the cap (per resource, not per table) and what an unconfigured workspace keeps,
    // never a value a sweep may enforce behind the operator's back. Both writers trim through
    // `pruneVersionHistory`; `retention.ts` deliberately enforces no `maxRowsPerResource`.
    retention: { maxRowsPerResource: 50 },
    readers: ['src/cli-shared/version-history.ts', 'src/cli-shared/version-history-scope.ts'],
    acceptedForeignWriters: [
      {
        // The CLI writer is one module by ownership and four files by size: `version-history.ts`
        // crossed the 1000-line gate and was split along its responsibilities. This gate keys on
        // PATH, so the split moved every write site out from under an exception that still
        // applies to all of them — the second writer did not change, its file name did.
        //
        // `version-history.ts` carried its own entry beside this one until the subtree DELETE
        // moved here too (2026-09-21, so the delete and the sweep of the objects it orphans could
        // be one transaction in the module that owns both statements). That module now issues no
        // SQL against this table at all, and the gate's satisfied-exception check said so by
        // name — which is exactly what an exception list is for. It is listed under `readers`.
        subject: 'src/cli-shared/version-history-rows.ts',
        reason:
          'The CLI writes this table directly — the `cpm` binary has no server process to route ' +
          'through — and this file holds every statement it issues: the INSERT, the trim DELETE, ' +
          'the subtree DELETE and the rename UPDATE. What Tier 6.1 removed is the DIVERGENCE, ' +
          'not the second writer: it uses node:sqlite against the engine-created schema, binds ' +
          'the same scope columns, and creates no DDL of its own (it reports a missing table ' +
          'instead). It resolves no scope of its own — every function takes the tenant id as a ' +
          'parameter — so it cannot drift from the owner on the axis this contract protects. ' +
          'Retiring this needs the CLI to reach the server, not another rewrite of this module.',
        closedBy: 'A CLI-to-server transport, or an accepted permanent second writer',
      },
      {
        subject: 'src/cli-shared/object-store.ts',
        reason:
          "Two columns, one statement: after storing a version row's files it sets that row's " +
          'tree_hash and tree_origin. It is a foreign writer by PATH and not by ownership — the ' +
          "statement runs inside the owner's own BEGIN IMMEDIATE, on a row the owner inserted " +
          'microseconds earlier, and it touches no other column. Routing it back through the ' +
          'owner would put the UPDATE in a module the CLI writer cannot import, which is the one ' +
          'thing this store exists to avoid: both writers must produce the same tree_hash, so ' +
          'there is one implementation and it lives where both can reach it.',
        closedBy:
          'A CLI-to-server transport — the same event that retires the two entries above, since ' +
          'a single writer would put this statement back inside the owner.',
      },
    ],
    // Its key is `(tenant_id, resource_type, resource_id, version)`, UNIQUE since schema v28
    // (`idx_version_history_key`). A version number identifies a row within one history and every
    // reader selects by it, so a duplicate made `rollback` restore whichever row SQLite reached
    // first. Both writers must therefore place a row at a version no row in that history holds —
    // which is what the CLI's rename renumbers for.
    //
    // F6's divergent-DDL half is closed. The old `ensure_schema()` here created version_history
    // without organization_id/workspace_id and wrote no schema_version row, which left the engine
    // taking its "fresh database" path against an existing table — CREATE TABLE IF NOT EXISTS
    // no-opped, the scope columns stayed absent, and applySchema threw `no such column:
    // workspace_id`. Reproduced 2026-08-05; regression-tested in cli-schema-ownership.test.ts.
    //
    // Phantom exceptions removed by Tier 4: saveVersion now binds organization_id and workspace_id
    // from the service's injected scope. They were still listed after the writers landed, and the
    // gate said nothing — an exception suppresses its finding whether or not it is still true.
  },
  // v29: the content-addressed object store. Declared here, between version_history and the rest,
  // because DURABLE_TABLE_NAMES preserves this order and restoreDurableTables replays it — a child
  // row must be re-inserted after the parent it references.
  {
    table: 'objects',
    owner: 'src/cli-shared/object-store.ts',
    // The classification this whole slice turns on. DURABLE_TABLE_NAMES derives from `posture`,
    // so `ephemeral` here would mean the next SCHEMA_VERSION bump silently dropped every object
    // while version_history.tree_hash stayed non-NULL — a row pointing at a tree that is not
    // there. The bytes exist nowhere else once the file on disk has moved on.
    posture: 'durable',
    // Per-workspace by owner ruling: the key is (tenant_id, hash), and tenant_id is the value the
    // owning version_history row carries. Cross-workspace dedup is given up on purpose — one
    // state.db serves every project on the machine.
    scope: 'workspace',
    retention: 'unbounded-justified',
    retentionRationale:
      'The referenced closure of version_history, which is itself capped at ' +
      'maxRowsPerResource: 50, times the files per resource, times a per-blob byte limit the ' +
      'write path enforces. Bounded by (capped rows × files × file size), not by time — and ' +
      'reclaimed by the sweep when the rows that referenced an object are pruned or deleted.',
    readers: ['src/infra/database/sqlite-engine.ts'],
  },
  {
    table: 'version_entries',
    owner: 'src/cli-shared/object-store.ts',
    // Same reasoning as `objects`, and the two must agree: an ephemeral manifest over a durable
    // blob store would lose every reference and leave the sweep looking at unreachable bytes.
    posture: 'durable',
    // Its own tenant_id is not a second scope channel — it is one half of the composite foreign
    // key into objects, and the only value it may hold is its parent version_history row's.
    scope: 'workspace',
    retention: 'unbounded-justified',
    retentionRationale:
      'One row per (version row, file). Bounded by the same capped closure as objects: ' +
      'version_history is capped at maxRowsPerResource: 50 and these rows are deleted with the ' +
      'version row they describe.',
    readers: ['src/infra/database/sqlite-engine.ts'],
  },
  {
    table: 'resource_changes',
    owner: 'src/infra/observability/tracking/resource-change-tracker.ts',
    posture: 'derived',
    rebuiltFrom:
      'Regenerated as resources change. A truncatable audit trail — which is precisely why it ' +
      'cannot be the source for version_history, whose snapshots must never be evicted.',
    scope: 'workspace',
    retention: { maxRows: 1000 },
    readers: [],
    finding:
      'Written and read only by its owner, and currently sitting exactly at the 1000-row cap ' +
      '(actively evicting). Either a consumer is missing or this is a redundant channel. ' +
      'Not closed by any current tier — the posture comparison against version_history is ' +
      'recorded, but the zero-reader question is open.',
  },
  // `chain_run_registry` was deleted at v22 (P3 Tier 4). It held one JSON blob per owning
  // process — every run, every node, every step's lifecycle, plus three chain-id mapping dicts
  // that were a second copy of facts the sessions already carried. Nothing about it was
  // queryable. The two tables below replace it. Its `acceptedForeignWriters` entry (manager.ts
  // deleting registry rows during stale-PID cleanup) is gone with it: the cleanup now asks the
  // owner to do the delete, so the exception has no subject rather than merely no deadline.
  {
    table: 'chain_runs',
    owner: 'src/modules/chains/run-registry.ts',
    posture: 'ephemeral',
    scope: 'run-owner-pid',
    retention: 'unbounded-justified',
    retentionRationale:
      'One row per live run of one owning process. Rows are DELETEd per-PID on every save and ' +
      'purged for dead owners at startup, so growth is bounded by concurrent runs, not by time.',
    readers: ['src/modules/chains/manager.ts'],
    // No Python reader: hooks read `chain_sessions` (and `v_execution_status` over it), which
    // projectToHookView rebuilds from these rows in the same transaction. `db_reader.py` keeps a
    // guarded legacy fallback naming the retired blob table; it catches OperationalError and
    // returns None, so the dropped table degrades to "no fallback row" rather than to an error.
  },
  {
    table: 'chain_run_nodes',
    owner: 'src/modules/chains/run-registry.ts',
    posture: 'ephemeral',
    scope: 'run-owner-pid',
    retention: 'unbounded-justified',
    retentionRationale:
      'One row per node of a live run; deleted with its run. Bounded by concurrent runs times ' +
      'chain length.',
    readers: ['src/modules/chains/manager.ts'],
    // Scope columns are deliberately absent rather than declared-and-unwritten: a node belongs
    // to exactly one run, and that run's row already carries run_owner_pid/workspace_id. A
    // duplicated scope here would be a second copy nothing keeps in step — and, on the evidence
    // of `execution_records.workspace_id`, the copy that ends up NULL.
    //
    // P4 (v23) added two provenance columns, both written by the owner's INSERT:
    //   origin            — 'planned' | 'inserted'. NOT NULL, and deliberately WITHOUT a DDL
    //                       DEFAULT: `validate:no-phantom-columns` exempts defaulted columns, so
    //                       a default would make this column unobservable to the very gate that
    //                       exists to catch a writer dropping it. Without one, the same mistake
    //                       fails on the NOT NULL constraint instead of quietly reading 'planned'.
    //   origin_unknown_id — the declared unknown that caused an insertion; NULL on planned rows.
    //                       Partial population BY ROW TYPE (the v21 execution_records pattern),
    //                       not the value-dead pattern: the writer binds a real id on every row
    //                       where the fact exists. It is a column rather than a substring of
    //                       node_id because `mintInsertionId` slugifies and collision-suffixes,
    //                       which has no decodable inverse.
    //
    // v24 added one more, also in the owner's INSERT list:
    //   declared_sections_json — the phase-guard section headers a step's prompt ACTUALLY
    //                       declared to the model, JSON array of verbatim header strings,
    //                       recorded by 18-execution-stage at render time and read back by
    //                       19-phase-guard-verification-stage. It exists because that fact has
    //                       no other source: `phases.yaml` is what the GUARD reads, so deriving
    //                       the declaration from it would make declared and guarded identical by
    //                       construction and the advisory branch unreachable. Nullable and
    //                       WITHOUT a DDL DEFAULT, for the same reason `origin` has none. NULL is
    //                       meaningful: no declaration was recorded, so the verification stage
    //                       blocks on nothing — the change can only relax enforcement, never
    //                       tighten it. Partial population BY ROW TYPE, like origin_unknown_id.
    //
    // v27 (row A.5) added two more, also in the owner's INSERT list:
    //   delegated       — the `==>` declaration of a node the CALLER contributed mid-run
    //                     (`origin='remainder'`). 0/1/NULL, where NULL means the node declared
    //                     nothing at all and is not the same claim as a declared `false`.
    //   args_json       — that node's resolved argument bag, JSON object or NULL.
    //                     Both exist because a remainder node has no row in
    //                     `parsedCommand.steps`: the renderer synthesizes its step from the node
    //                     alone, so a declaration the node does not carry is a declaration the
    //                     run can never see. Partial population BY ROW TYPE again — every
    //                     planned and inserted node leaves both NULL.
    //
    // v31 (delegation Tier 4) added one more, also in the owner's INSERT list:
    //   spawned_at      — when a detached (`await: run`) step's brief was rendered, the one way a
    //                     node enters the detached lifecycle. Read back as `StepMetadata.spawnedAt`
    //                     by `unreportedDetachedNodeIds`, which the run-completion guard reads.
    //                     "Reported" has no column of its own: it is `milestone = 'completed'`
    //                     with `is_placeholder = 0`, already on this row. Partial population BY
    //                     ROW TYPE — NULL on every blocking node.
    //
    // v32 (P6.101, R68) added one more, also in the owner's INSERT list:
    //   inline_gate_ids — a contributed node's step gate ids, JSON array or NULL. The same reason
    //                     as `args_json`: the node has no parse step, so its step's gates live
    //                     here or nowhere. Read back onto `ChainNode.inlineGateIds`, which
    //                     `synthesizeStep` carries onto the step gate enhancement walks. NULL on
    //                     every planned and inserted node and every ungated contributed one.
    //
    // v34 (P6.253, R136) added one more, also in the owner's INSERT list:
    //   accepted_at_step — the ordinal of the node the run stood on when a remainder node was
    //                     accepted. An `append` places a remainder at the end of the run, so its
    //                     position is not when it was added; the per-unknown-id remainder cap
    //                     (`investigatedUnknownIds`) compares this to the unknown's current
    //                     `discoveredAtStep`. Read back onto `ChainNode.acceptedAtStep`. NULL on
    //                     every planned and inserted node — partial population BY ROW TYPE.
    // None needs an `acceptedPhantomColumns` entry — all appear in the owner's INSERT list.
  },
  {
    table: 'execution_records',
    owner: 'src/modules/chains/execution-record-store.ts',
    posture: 'ephemeral',
    scope: 'workspace',
    // 5000 rows, not a smaller number: this is an append-only per-STEP ledger, so a single busy
    // chain run contributes dozens of rows, and the `execution_history` action reads it newest-
    // first with a clamp of 500. A cap an order of magnitude above the largest readable page
    // keeps history the reader can actually reach while bounding a file shared across every
    // project on the machine. Enforced by `enforceRetention()` at startup — see retention.ts for
    // why only `maxRows` is enforced generically.
    retention: { maxRows: 5000 },
    readers: [
      'src/mcp/tools/system-control/handlers/execution-history-action-handler.ts',
      'src/infra/database/sqlite-engine.ts',
    ],
    finding:
      'F1 — queryBySession/queryByChain had zero callers, and the one documented consumer ' +
      '(v_execution_status) could not reach completed runs. F2 — workspace_id and ' +
      'organization_id were declared and indexed but structurally unwritable. ' +
      'Closed by Tier 3 (reader + direct view + terminal records), 4.1 (scope), 6.4 (retention). ' +
      "Posture is 'ephemeral' deliberately: the SCHEMA_VERSION 16 note records that v15 rows " +
      'decode to a lifecycle outside StepLifecycle, so these rows must not survive a bump. ' +
      'P2 (v21) added steps_planned, gates_fired, gate_retries, unknowns_opened and ' +
      'unknowns_closed. These are populated ONLY on terminal rows, by the two terminal-record ' +
      'writers (21-formatting-stage.ts, prompt-execution-pipeline.ts), and are NULL on per-step ' +
      '`working` rows. That is intentional partial population BY ROW TYPE — not the value-dead ' +
      'pattern F2 named: a writer binds a real number on every row where the fact exists. They ' +
      'are record-only (master decision D4): no consumer scores, weights, or routes on them. ' +
      'P3 (v22) added node_id: bound by the two per-step writers (18-execution-stage, ' +
      '20-gate-review-stage) and bound NULL explicitly by the two run-level terminal writers ' +
      '(21-formatting-stage, prompt-execution-pipeline), which describe a run rather than a node. ' +
      'P4 (v23) added nodes_inserted and nodes_skipped on the same terminal-rows-only terms: ' +
      'they ride the same getRunTelemetry object both terminal writers spread, so neither ' +
      'writer can bind the v21 group and miss these. They are the surviving audit of adaptive ' +
      'mutation once chain_run_nodes (ephemeral, PID-deleted at cleanup) is gone. ' +
      'handoff_evidence (v30, replacing the v24 acknowledgment boolean) is bound by a THIRD ' +
      'row type: the capture-time `completed` step row StepCaptureService appends when a chain ' +
      'resume captures real step output. It is bound for EVERY delegated step, in both evidence ' +
      'modes, and carries the REASON the resume was or was not acceptable — ' +
      "'ok' | 'trailer' | 'node-line' | 'node-mismatch', the enumeration " +
      'HANDOFF_EVIDENCE_REASONS owns and the column CHECK repeats ' +
      '(resolveHandoffEvidenceReason in delegation/handoff-contract.ts; the vocabulary in ' +
      'shared/types/handoff-evidence.ts). NULL means the row describes no capture — the step ' +
      'was not delegated, or the row is a render, a terminal, or the verdict-time row P4.86 ' +
      'added (StepCaptureService.ledgerSubmittedVerdict), which records a verdict submitted on ' +
      'a call that carried no reply and therefore has no resume to judge. That is the ' +
      'difference from the boolean it replaces, which could only be bound ' +
      'for a delegated step that ALSO carried gate text, so "no gates" and "not delegated" ' +
      'shared the NULL spelling. Same partial-population-BY-ROW-TYPE reading as the v21/v23 ' +
      'groups; read back by the execution_history action, and by stage 16 never — the refusal ' +
      'under evidence mode `required` reads the reply, not this column. ' +
      'D-8 (v26) added interrupts_raised and remainders_accepted on the v21/v23 terms exactly: ' +
      'terminal rows only, riding the same getRunTelemetry object both terminal writers spread. ' +
      'They are the surviving audit of the mid-chain blocking-unknown interrupt once the ' +
      'unknowns ledger (chain_runs residual document) and origin=remainder (chain_run_nodes) are ' +
      'gone — both tables are ephemeral and PID-deleted, so nothing else outlives the process. ' +
      'UNITS, which the names do not carry: interrupts_raised counts blocking LEDGER ENTRIES ' +
      'rather than raise events (decideInterrupt is a function of open state and re-raises every ' +
      'step while an unknown is open), and remainders_accepted counts DISTINCT unknown ids — the ' +
      "same unit replaceRemainder's per-unknown-id cap counts, sharing one expression with it.",
  },
];

export const VIEW_CONTRACTS: readonly ViewContract[] = [
  {
    view: 'v_execution_status',
    sourceTable: 'chain_sessions',
    readers: ['hooks/lib/db_reader.py'],
    finding:
      'Selects FROM chain_sessions, which is DELETEd per-PID at cleanup, so it structurally ' +
      'cannot report a completed run. Tier 3.3 adds v_execution_history reading ' +
      'execution_records directly rather than widening this view.',
  },
  {
    view: 'v_execution_history',
    sourceTable: 'execution_records',
    readers: ['src/mcp/tools/system-control/handlers/execution-history-action-handler.ts'],
    finding:
      'The declared reader does not actually read this view: measured 2026-08-11, ' +
      'execution-history-action-handler.ts sources rows via ExecutionRecordStore.queryRecent() ' +
      'against the raw table, and rg across src/ and hooks/ finds no other reader — only this ' +
      'contract entry and the DDL. The view therefore has zero code readers today. P2 ' +
      'deliberately did NOT project its five new columns here, nor add a steps_executed ' +
      'aggregate: columns on a reader-less view are the value-dead defect class this table has ' +
      'already produced twice (F2). The view gains columns when a real consumer exists, and ' +
      'this finding retires when that consumer lands or the view is deleted.',
  },
];

/** Tables whose rows are carried across a schema recreate. Derived — do not maintain by hand. */
export const DURABLE_TABLE_NAMES: readonly string[] = TABLE_CONTRACTS.filter(
  (contract) => contract.posture === 'durable'
).map((contract) => contract.table);

/** Every table name `applySchema()` is expected to declare. */
export const CONTRACTED_TABLE_NAMES: readonly string[] = TABLE_CONTRACTS.map(
  (contract) => contract.table
);
