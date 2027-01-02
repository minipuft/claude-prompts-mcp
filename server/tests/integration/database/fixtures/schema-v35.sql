CREATE TABLE schema_version (
        version INTEGER PRIMARY KEY,
        applied_at TEXT DEFAULT (datetime('now'))
      );

CREATE TABLE chain_sessions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_owner_pid TEXT NOT NULL,
        organization_id TEXT,
        workspace_id TEXT,
        continuity_scope_id TEXT NOT NULL,
        chain_id TEXT NOT NULL,
        state TEXT NOT NULL,
        run_status TEXT NOT NULL DEFAULT 'working',
        run_completed_at INTEGER,
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now')),
        UNIQUE (run_owner_pid, chain_id, continuity_scope_id)
      );

CREATE TABLE kv_state (
        tenant_id TEXT NOT NULL DEFAULT 'default',
        organization_id TEXT,
        workspace_id TEXT,
        key TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT '{}',
        updated_at TEXT DEFAULT (datetime('now')),
        PRIMARY KEY (tenant_id, key)
      );

CREATE TABLE resource_index (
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

CREATE TABLE skills_sync_manifests (
        client TEXT NOT NULL,
        scope TEXT NOT NULL CHECK (scope IN ('user', 'project')),
        resource_key TEXT NOT NULL,
        resource_id TEXT NOT NULL,
        resource_type TEXT NOT NULL,
        source_hash TEXT NOT NULL,
        output_hash TEXT NOT NULL,
        output_files TEXT NOT NULL,
        exported_at TEXT NOT NULL,
        version INTEGER,
        version_date TEXT,
        config_hash TEXT NOT NULL,
        source_snapshot TEXT,
        PRIMARY KEY (client, scope, resource_key)
      );

CREATE TABLE version_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id TEXT NOT NULL DEFAULT 'default',
        organization_id TEXT,
        workspace_id TEXT,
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

CREATE TABLE objects (
        tenant_id TEXT NOT NULL,
        -- 'sha256:<hex>'. Content-addressed, so an identical file written twice is one row.
        hash TEXT NOT NULL,
        bytes BLOB NOT NULL,
        -- length(bytes), redundant by construction and cheap: it is the integrity check that
        -- costs no re-hash, so a truncated BLOB round-trip is visible without reading every byte.
        size INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (tenant_id, hash)
      );

CREATE TABLE version_entries (
        version_row_id INTEGER NOT NULL REFERENCES version_history(id) ON DELETE CASCADE,
        -- Denormalised from the owning version_history row so the object reference can be a
        -- single composite key. It is not a second scope channel: it is one half of the foreign
        -- key below, and the only value it may ever hold is the parent row's own tenant_id.
        tenant_id TEXT NOT NULL,
        -- POSIX, RELATIVE to the resource's root directory. Never absolute: a restore re-roots
        -- onto the primary resource root, and an absolute path would write outside it.
        path TEXT NOT NULL,
        object_hash TEXT NOT NULL,
        PRIMARY KEY (version_row_id, path),
        FOREIGN KEY (tenant_id, object_hash) REFERENCES objects(tenant_id, hash) ON DELETE RESTRICT
      );

CREATE TABLE resource_changes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id TEXT NOT NULL DEFAULT 'default',
        organization_id TEXT,
        workspace_id TEXT,
        timestamp TEXT NOT NULL,
        source TEXT NOT NULL,
        operation TEXT NOT NULL,
        resource_type TEXT NOT NULL,
        resource_id TEXT NOT NULL,
        file_path TEXT,
        content_hash TEXT,
        previous_hash TEXT
      );

CREATE TABLE chain_runs (
        session_id TEXT PRIMARY KEY,
        chain_id TEXT NOT NULL,
        base_chain_id TEXT NOT NULL,
        run_owner_pid TEXT NOT NULL,
        organization_id TEXT,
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

CREATE TABLE chain_run_nodes (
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

CREATE TABLE execution_records (
        execution_id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL DEFAULT 'default',
        organization_id TEXT,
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

CREATE INDEX idx_chain_sessions_run_owner ON chain_sessions(run_owner_pid);

CREATE INDEX idx_chain_sessions_workspace ON chain_sessions(workspace_id);

CREATE INDEX idx_chain_sessions_organization ON chain_sessions(organization_id);

CREATE INDEX idx_chain_sessions_chain ON chain_sessions(chain_id);

CREATE INDEX idx_resource_index_type ON resource_index(type);

CREATE INDEX idx_kv_state_workspace ON kv_state(workspace_id);

CREATE INDEX idx_kv_state_organization ON kv_state(organization_id);

CREATE INDEX idx_resource_changes_tenant ON resource_changes(tenant_id, timestamp);

CREATE INDEX idx_ssm_client_scope ON skills_sync_manifests(client, scope);

CREATE INDEX idx_version_history_resource ON version_history(tenant_id, resource_type, resource_id);

CREATE UNIQUE INDEX idx_version_history_key ON version_history(tenant_id, resource_type, resource_id, version);

CREATE INDEX idx_version_entries_object ON version_entries(tenant_id, object_hash);

CREATE INDEX idx_version_history_workspace ON version_history(workspace_id);

CREATE INDEX idx_version_history_organization ON version_history(organization_id);

CREATE INDEX idx_resource_changes_workspace ON resource_changes(workspace_id);

CREATE INDEX idx_resource_changes_organization ON resource_changes(organization_id);

CREATE INDEX idx_chain_runs_run_owner ON chain_runs(run_owner_pid);

CREATE INDEX idx_chain_runs_workspace ON chain_runs(workspace_id);

CREATE INDEX idx_chain_runs_base_chain ON chain_runs(base_chain_id);

CREATE INDEX idx_chain_run_nodes_session ON chain_run_nodes(session_id, position);

CREATE INDEX idx_execution_records_session ON execution_records(session_id);

CREATE INDEX idx_execution_records_chain ON execution_records(chain_id);

CREATE INDEX idx_execution_records_started ON execution_records(started_at);

CREATE INDEX idx_execution_records_tenant ON execution_records(tenant_id);

CREATE INDEX idx_chain_sessions_run_status ON chain_sessions(run_status);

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
        cs.organization_id,
        cs.workspace_id,
        (SELECT MAX(started_at) FROM execution_records er
          WHERE er.session_id = json_extract(cs.state, '$.sessionId')) AS last_execution_at,
        (SELECT er.error_message FROM execution_records er
          WHERE er.session_id = json_extract(cs.state, '$.sessionId')
            AND er.error_message IS NOT NULL
          ORDER BY er.started_at DESC LIMIT 1) AS last_error,
        cs.updated_at
      FROM chain_sessions cs;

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
        latest.organization_id,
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

INSERT INTO schema_version (version) VALUES (35);
