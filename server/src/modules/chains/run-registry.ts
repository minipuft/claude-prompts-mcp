// @lifecycle canonical - Per-row persistence for chain runs (chain_runs + chain_run_nodes).
/**
 * Chain run persistence.
 *
 * Replaces the `chain_run_registry` JSON blob (retired at schema v22). The blob carried every
 * run, every node, every step's lifecycle metadata AND three chain-id mapping dictionaries in one
 * opaque document, so answering "which node is this run standing at" meant parsing all of it.
 *
 * The mapping dictionaries are deliberately NOT persisted. `runMapping` (chainId -> sessionIds)
 * is `session.chainId` read the other way round; `baseRunMapping` and `runToBase` are
 * `stripRunNumber(chainId)` applied to the same data. Storing three derivable indexes alongside
 * their source is how they drift, and `ChainSessionStore.ensureRunMappingConsistency()` already
 * rebuilds all three from the chain ids at load. `base_chain_id` is stored as a column because a
 * query needs it, and it comes from the same `stripRunNumber` the rebuild uses.
 *
 * `current_node_id` is the single source for where a run stands. The residual `state` document
 * does not carry it — see the v22 note in `sqlite-engine.ts`.
 */
import { PROCESS_SPACE } from './owner-liveness.js';

import type {
  ChainNode,
  ChainRunStatus,
  GateReview,
  StepLifecycle,
  StepMetadata,
} from '#shared/types/chain-execution.js';
import type {
  ChainHandoffClaimResult,
  ChainSession,
  ChainSessionLifecycle,
  ExactControlScope,
  SessionBlueprint,
  UnknownLedgerEntry,
} from '#shared/types/chain-session.js';
import type { DatabasePort, StateStoreOptions } from '#shared/types/persistence.js';

import { isConversationPaused, isTerminalRunStatus } from '#shared/types/chain-session.js';
import { stripRunNumber } from '#shared/utils/chain-id-codec.js';
import { resolveContinuityScopeId } from '#shared/utils/request-identity-scope.js';

type OwnedControlRunResult =
  | { status: 'owned'; run: { ownerPid: string; scope: ExactControlScope; session: ChainSession } }
  | { status: 'refused'; reason: 'unknown-session' | 'ownership-lost' | 'scope-mismatch' };

type SelectedControlRunResult =
  | { status: 'saved'; run: Extract<OwnedControlRunResult, { status: 'owned' }>['run'] }
  | Extract<OwnedControlRunResult, { status: 'refused' }>;

/** A run a starting server deleted, with what it needs to judge whether the owner is gone. */
export interface DroppedRun {
  ownerPid: string;
  ownerSpace: string | undefined;
  session: ChainSession;
}

const RUN_COLUMNS = `session_id, chain_id, base_chain_id, run_owner_pid, organization_id, workspace_id,
  run_status, current_node_id, state, created_at, last_activity, run_completed_at, handoff_token`;
const NODE_COLUMNS = `session_id, node_id, position, prompt_id, step_name, milestone,
  is_placeholder, rendered_at, responded_at, completed_at, origin, origin_unknown_id,
  accepted_at_step, declared_sections_json, delegated, args_json, inline_gate_ids, spawned_at, updated_at`;

export interface ChainRunRegistry {
  ensureInitialized(): Promise<void>;
  /** Every run owned by the scope's run owner, with its nodes in position order. */
  load(scope?: StateStoreOptions): Promise<ChainSession[]>;
  readOwnedControlRun(
    sessionId: string,
    ownerScope: StateStoreOptions,
    scope: ExactControlScope
  ): OwnedControlRunResult;
  saveSelectedControlRun(
    session: ChainSession,
    ownerScope: StateStoreOptions,
    scope: ExactControlScope
  ): SelectedControlRunResult;
  /** Replace the scope owner's runs wholesale. Must run inside the caller's transaction. */
  /**
   * Replace this owner's runs with `sessions`. Returns the session ids that were NOT written
   * because another owner has claimed them since (2A handoff) — the caller evicts those from
   * memory, since the claimer's row is now the run.
   */
  save(sessions: readonly ChainSession[], scope?: StateStoreOptions): Promise<string[]>;
  /**
   * Transfer the run carrying `token` to the owner/scope in `scope`, nulling the token in the
   * same statement so it cannot be claimed twice (2A). Refuses a row whose workspace differs
   * from the claimant's when both are known. A conversation-paused run instead needs an exact
   * namespace and continuity match and receives `mintSuccessor()` in place of the token, so it
   * stays recoverable; a paused claim without that factory throws and rolls back.
   */
  claimRunByToken(
    token: string,
    scope?: StateStoreOptions,
    requestContinuityFilter?: string,
    mintSuccessor?: () => string
  ): ClaimRunResult;
  /**
   * Drop unprotected runs of the named owners, and return what was dropped with where each owner's
   * process number was issued: the caller records an end only for an owner it can tell is gone.
   */
  deleteRunsForOwners(ownerPids: readonly string[]): DroppedRun[];
  /** Which of `sessionIds` another owner now holds: a run claimed here is not removed by us. */
  findRunsOwnedByOthers(sessionIds: readonly string[], ownerPid: string): Set<string>;
}

/** The document-shaped remainder of a session, everything the columns do not carry. */
interface ResidualRunState {
  /** Where the owner's process number was issued ({@link PROCESS_SPACE}), at the last save. */
  ownerSpace?: string;
  conversationPause?: ChainSession['conversationPause'];
  executionOrder?: string[];
  originalArgs?: Record<string, unknown>;
  stepAnswers?: ChainSession['stepAnswers'];
  continuityScopeId?: string;
  /** `ChainSession.reviews`, the one review store. */
  reviews?: unknown;
  pendingShellVerification?: unknown;
  /** `ChainSession.gateRemap` (R69). */
  gateRemap?: Record<string, string>;
  replacedSteps?: ChainSession['replacedSteps'];
  blueprint?: SessionBlueprint;
  lifecycle?: ChainSessionLifecycle;
  unknownsLedger?: UnknownLedgerEntry[];
  gatesFiredCount?: number;
  gateRetriesCount?: number;
  /** ChainState.lastUpdated — a timestamp on the state document, not on the run. */
  stateLastUpdated?: number;
}

interface ChainRunRow {
  session_id: string;
  chain_id: string;
  run_status: string;
  current_node_id: string | null;
  state: string;
  created_at: number | null;
  last_activity: number | null;
  run_completed_at: number | null;
  handoff_token: string | null;
}

type ClaimRow = ChainRunRow & { workspace_id: string | null; organization_id: string | null };

/** What a registry claim hands back: the run, or the reason it was refused at the row level. */
export type ClaimRunResult = ChainHandoffClaimResult;

interface ChainRunNodeRow {
  session_id: string;
  node_id: string;
  position: number;
  prompt_id: string;
  step_name: string | null;
  milestone: string | null;
  is_placeholder: number | null;
  rendered_at: number | null;
  declared_sections_json?: string | null;
  responded_at: number | null;
  completed_at: number | null;
  /**
   * P4 (v23). Typed `string | null` rather than the DDL's `TEXT NOT NULL` because this shape
   * describes what a SELECT hands back, and nothing stops a row from predating the column or
   * carrying a value outside the union — {@link reconstructNodeOrigin} is the single place that
   * narrows it, and it narrows anything unrecognized to 'planned'.
   */
  origin: string | null;
  origin_unknown_id: string | null;
  /**
   * v34 (P6.253): the ordinal the run stood on when a remainder node was accepted; NULL on every
   * planned and inserted node. Optional for the reason `inline_gate_ids` is.
   */
  accepted_at_step?: number | null;
  /**
   * A.5 (v27). What a caller-contributed node declared about itself: `delegated` is 0/1/NULL
   * (NULL = declared nothing), `args_json` a JSON object or NULL. Typed loosely for the same
   * reason `origin` is — this is what a SELECT hands back, and {@link reconstructNode} is the
   * single place that narrows it.
   */
  delegated: number | null;
  args_json: string | null;
  /**
   * v32 (P6.101): a contributed node's step gate ids, JSON array or NULL. Optional because a
   * SELECT that does not name it hands back no key, which {@link reconstructNode} reads as absent.
   */
  inline_gate_ids?: string | null;
  /** v31 (Tier 4): when a detached step was spawned; NULL on every other node. */
  spawned_at?: number | null;
}

/**
 * Chain run persistence backed directly by DatabasePort (no infra/ dependency).
 * Used when DatabasePort is injected from the runtime layer to avoid modules/ → infra/ imports.
 */
export class DirectChainRunRegistry implements ChainRunRegistry {
  constructor(private readonly db: DatabasePort) {}

  async ensureInitialized(): Promise<void> {
    // Tables created by SqliteEngine.applySchema() during db.initialize()
  }

  /** Pure exact read: namespace/owner checks precede residual continuity and node hydration. */
  readOwnedControlRun(
    sessionId: string,
    ownerScope: StateStoreOptions,
    scope: ExactControlScope
  ): OwnedControlRunResult {
    const row = this.db.queryOne<
      ChainRunRow & {
        run_owner_pid: string;
        organization_id: string | null;
        workspace_id: string | null;
      }
    >('SELECT * FROM chain_runs WHERE session_id = ?', [sessionId]);
    if (row === null) return { status: 'refused', reason: 'unknown-session' };
    if (row.run_owner_pid !== resolveRunOwnerPid(ownerScope)) {
      return { status: 'refused', reason: 'ownership-lost' };
    }
    if (
      row.organization_id !== (ownerScope.organizationId ?? null) ||
      row.workspace_id !== (ownerScope.workspaceId ?? null) ||
      row.organization_id !== scope.organizationId ||
      row.workspace_id !== scope.workspaceId
    )
      return { status: 'refused', reason: 'scope-mismatch' };
    const continuityScopeId = resolveContinuityScopeId({
      continuityScopeId: parseResidual(row.state).continuityScopeId,
    });
    if (continuityScopeId !== scope.continuityScopeId) {
      return { status: 'refused', reason: 'scope-mismatch' };
    }
    const nodeRows = this.db.query<ChainRunNodeRow>(
      'SELECT * FROM chain_run_nodes WHERE session_id = ? ORDER BY position',
      [sessionId]
    );
    return {
      status: 'owned',
      run: {
        ownerPid: row.run_owner_pid,
        scope: {
          organizationId: row.organization_id,
          workspaceId: row.workspace_id,
          continuityScopeId,
        },
        session: reconstructSession(row, nodeRows),
      },
    };
  }

  async load(scope?: StateStoreOptions): Promise<ChainSession[]> {
    const runOwnerPid = resolveRunOwnerPid(scope);

    const runRows = this.db.query<ChainRunRow>(
      `SELECT session_id, chain_id, run_status, current_node_id, state,
              created_at, last_activity, run_completed_at, handoff_token
         FROM chain_runs
        WHERE run_owner_pid = ?`,
      [runOwnerPid]
    );
    if (runRows.length === 0) return [];

    const nodeRows = this.db.query<ChainRunNodeRow>(
      `SELECT n.session_id, n.node_id, n.position, n.prompt_id, n.step_name, n.milestone,
              n.is_placeholder, n.rendered_at, n.responded_at, n.completed_at,
              n.declared_sections_json,
              n.origin, n.origin_unknown_id, n.accepted_at_step, n.delegated, n.args_json,
              n.inline_gate_ids, n.spawned_at
         FROM chain_run_nodes n
         JOIN chain_runs r ON r.session_id = n.session_id
        WHERE r.run_owner_pid = ?
        ORDER BY n.session_id, n.position`,
      [runOwnerPid]
    );

    const nodesBySession = new Map<string, ChainRunNodeRow[]>();
    for (const row of nodeRows) {
      const bucket = nodesBySession.get(row.session_id);
      if (bucket === undefined) {
        nodesBySession.set(row.session_id, [row]);
      } else {
        bucket.push(row);
      }
    }

    return runRows.map((row) => reconstructSession(row, nodesBySession.get(row.session_id) ?? []));
  }

  /**
   * Replace this owner's runs with `sessions`.
   *
   * Delete-then-insert rather than UPSERT, mirroring `projectToHookView`: a run cleared from
   * memory must disappear from storage in the same write, and an UPSERT would leave it behind
   * unless a separate reconciling DELETE ran anyway. The caller (`persistSessions`) owns the
   * transaction, so the window where a PID has no rows is never observable.
   */
  async save(sessions: readonly ChainSession[], scope?: StateStoreOptions): Promise<string[]> {
    const runOwnerPid = resolveRunOwnerPid(scope);
    const organizationId = scope?.organizationId ?? null;
    const workspaceId = scope?.workspaceId ?? null;

    // A stored paused run survives unless memory holds it unpaused or terminal. The DELETE decides
    // that itself, so the transaction's first statement is a write: reading the protected ids
    // first would make this DEFERRED persist read-then-write (transaction-lock-mode test).
    const released = sessions.filter((session) => !isConversationPaused(session));
    this.deleteUnprotectedRuns(
      runOwnerPid,
      released.map((session) => session.sessionId)
    );
    // Whatever this owner still has after the DELETE is a retained paused run: keep it as stored.
    const retained = new Set(
      this.db
        .query<{
          session_id: string;
        }>('SELECT session_id FROM chain_runs WHERE run_owner_pid = ?', [runOwnerPid])
        .map((row) => row.session_id)
    );

    // A run another owner has claimed (2A) still sits in this process's memory until the next
    // persist — which is now. Its row survived the owner-scoped DELETE above because the claim
    // rewrote run_owner_pid, so inserting it again would collide on the primary key and take the
    // whole save down. Skip it and report it, so the caller evicts the stale copy.
    const claimedElsewhere = this.findRunsOwnedByOthers(
      sessions.map((session) => session.sessionId),
      runOwnerPid
    );

    const updatedAt = Date.now();
    const namespace = { runOwnerPid, organizationId, workspaceId };
    for (const session of sessions) {
      if (claimedElsewhere.has(session.sessionId) || retained.has(session.sessionId)) continue;
      this.writeSession(serializeSessionRows(session, namespace, updatedAt));
    }
    return [...claimedElsewhere];
  }

  private writeSession(rows: ReturnType<typeof serializeSessionRows>): void {
    this.db.run(
      `INSERT INTO chain_runs (${RUN_COLUMNS}) VALUES (${rows.run.map(() => '?').join(', ')})`,
      rows.run
    );
    for (const node of rows.nodes)
      this.db.run(
        `INSERT INTO chain_run_nodes (${NODE_COLUMNS}) VALUES (${node.map(() => '?').join(', ')})`,
        node
      );
  }

  /** Caller owns the immediate transaction; both write and witness use one canonical payload. */
  saveSelectedControlRun(
    session: ChainSession,
    ownerScope: StateStoreOptions,
    scope: ExactControlScope
  ): SelectedControlRunResult {
    const owned = this.readOwnedControlRun(session.sessionId, ownerScope, scope);
    if (owned.status === 'refused') return owned;
    if (
      owned.run.session.chainId !== session.chainId ||
      resolveContinuityScopeId({ continuityScopeId: session.continuityScopeId }) !==
        scope.continuityScopeId
    )
      return { status: 'refused', reason: 'scope-mismatch' };
    const namespace = {
      runOwnerPid: owned.run.ownerPid,
      organizationId: owned.run.scope.organizationId,
      workspaceId: owned.run.scope.workspaceId,
    };
    const identity = [
      session.sessionId,
      namespace.runOwnerPid,
      namespace.organizationId,
      namespace.workspaceId,
    ];
    const before = this.db.queryOne<{ state: string }>(
      `SELECT state FROM chain_runs WHERE session_id = ? AND run_owner_pid = ?
        AND organization_id IS ? AND workspace_id IS ?`,
      identity
    );
    if (before === null) return { status: 'refused', reason: 'ownership-lost' };
    if (
      resolveContinuityScopeId({
        continuityScopeId: parseResidual(before.state).continuityScopeId,
      }) !== scope.continuityScopeId
    ) {
      return { status: 'refused', reason: 'scope-mismatch' };
    }
    const rows = serializeSessionRows(session, namespace, Date.now());
    const winner = this.db.queryOne<{ session_id: string }>(
      `DELETE FROM chain_runs WHERE session_id = ? AND run_owner_pid = ?
        AND organization_id IS ? AND workspace_id IS ? AND state = ? RETURNING session_id`,
      [...identity, before.state]
    );
    if (winner === null) return { status: 'refused', reason: 'ownership-lost' };
    this.db.run('DELETE FROM chain_run_nodes WHERE session_id = ?', [session.sessionId]);
    this.writeSession(rows);
    this.assertSelectedRows(session.sessionId, rows);
    const after = this.readOwnedControlRun(session.sessionId, ownerScope, scope);
    if (after.status === 'refused') throw new Error('Selected control durable identity changed');
    return { status: 'saved', run: after.run };
  }

  private assertSelectedRows(
    sessionId: string,
    expected: ReturnType<typeof serializeSessionRows>
  ): void {
    const run = this.db.queryOne<Record<string, unknown>>(
      `SELECT ${RUN_COLUMNS} FROM chain_runs WHERE session_id = ?`,
      [sessionId]
    );
    const nodes = this.db.query<Record<string, unknown>>(
      `SELECT ${NODE_COLUMNS} FROM chain_run_nodes WHERE session_id = ? ORDER BY position`,
      [sessionId]
    );
    if (
      JSON.stringify(run === null ? null : Object.values(run)) !== JSON.stringify(expected.run) ||
      JSON.stringify(nodes.map((node) => Object.values(node))) !== JSON.stringify(expected.nodes)
    )
      throw new Error('Selected control durable row or node mismatch');
  }

  /** Session ids among `sessionIds` whose row is currently owned by someone other than `ownerPid`. */
  findRunsOwnedByOthers(sessionIds: readonly string[], ownerPid: string): Set<string> {
    const result = new Set<string>();
    if (sessionIds.length === 0) return result;
    const placeholders = sessionIds.map(() => '?').join(', ');
    const rows = this.db.query<{ session_id: string }>(
      `SELECT session_id FROM chain_runs
        WHERE session_id IN (${placeholders}) AND run_owner_pid != ?`,
      [...sessionIds, ownerPid]
    );
    for (const row of rows) result.add(row.session_id);
    return result;
  }

  claimRunByToken(
    token: string,
    scope?: StateStoreOptions,
    requestContinuityFilter?: string,
    mintSuccessor?: () => string
  ): ClaimRunResult {
    this.db.beginTransaction('immediate');
    try {
      const result = this.claimSelectedRun(token, scope, requestContinuityFilter, mintSuccessor);
      this.db.commit();
      return result;
    } catch (error) {
      this.db.rollback();
      throw error;
    }
  }

  private claimSelectedRun(
    token: string,
    scope?: StateStoreOptions,
    requestContinuityFilter?: string,
    mintSuccessor?: () => string
  ): ClaimRunResult {
    const claimantPid = resolveRunOwnerPid(scope);
    const claimantWorkspace = scope?.workspaceId ?? null;
    const claimantOrganization = scope?.organizationId ?? null;

    const row = this.db.queryOne<ClaimRow>(
      `SELECT session_id, chain_id, run_status, current_node_id, state,
              created_at, last_activity, run_completed_at, handoff_token, workspace_id,
              organization_id
         FROM chain_runs
        WHERE handoff_token = ?`,
      [token]
    );
    if (row === null || isTerminalRunStatus(row.run_status as ChainRunStatus)) {
      return { status: 'unknown-token' };
    }
    if (parseResidual(row.state).conversationPause !== undefined) {
      return this.claimPausedRun(row, token, scope, requestContinuityFilter, mintSuccessor);
    }

    // OQ-3: a claim never rewrites workspace scope. Known-and-different is refused; an unknown
    // side (NULL) is not evidence of a mismatch.
    if (
      row.workspace_id !== null &&
      claimantWorkspace !== null &&
      row.workspace_id !== claimantWorkspace
    ) {
      return {
        status: 'workspace-mismatch',
        rowWorkspaceId: row.workspace_id,
        claimantWorkspaceId: claimantWorkspace,
      };
    }

    const residual = parseResidual(row.state);
    const runContinuityScopeId = residual.continuityScopeId;
    if (requestContinuityFilter !== undefined && runContinuityScopeId !== requestContinuityFilter) {
      return {
        status: 'request-continuity-mismatch',
        runContinuityScopeId,
        requestContinuityScopeId: requestContinuityFilter,
      };
    }

    if (!isCompatibleBlueprint(residual.blueprint)) {
      return { status: 'no-blueprint', chainId: row.chain_id };
    }

    const session = reconstructSession({ ...row, handoff_token: null }, this.claimNodeRows(row));
    const transferred = this.db.queryOne<{ session_id: string }>(
      `UPDATE chain_runs
          SET run_owner_pid = ?, organization_id = COALESCE(?, organization_id),
              workspace_id = COALESCE(?, workspace_id), handoff_token = NULL
        WHERE session_id = ? AND handoff_token = ? RETURNING session_id`,
      [claimantPid, claimantOrganization, claimantWorkspace, row.session_id, token]
    );
    return transferred === null ? { status: 'unknown-token' } : { status: 'claimed', session };
  }

  /**
   * Paused recovery: exact storage namespace and normalized continuity, no NULL-as-unknown and no
   * namespace restamping. A mismatch answers `unknown-token` so no foreign metadata leaks; every
   * refusal precedes the conditional update, which swaps owner and credential and nothing else.
   */
  private claimPausedRun(
    row: ClaimRow,
    token: string,
    scope: StateStoreOptions | undefined,
    requestContinuityFilter: string | undefined,
    mintSuccessor: (() => string) | undefined
  ): ClaimRunResult {
    const residual = parseResidual(row.state);
    if (
      row.organization_id !== (scope?.organizationId ?? null) ||
      row.workspace_id !== (scope?.workspaceId ?? null) ||
      resolveContinuityScopeId({ continuityScopeId: residual.continuityScopeId }) !==
        resolveContinuityScopeId({ continuityScopeId: requestContinuityFilter })
    )
      return { status: 'unknown-token' };
    if (!isCompatibleBlueprint(residual.blueprint)) {
      return { status: 'no-blueprint', chainId: row.chain_id };
    }
    if (mintSuccessor === undefined)
      throw new Error('Paused handoff claim requires a successor credential factory');
    const successor = mintSuccessor();
    if (successor.length === 0 || successor === token)
      throw new Error('Paused handoff claim produced an unusable successor credential');
    const nodeRows = this.claimNodeRows(row);
    const transferred = this.db.queryOne<{ session_id: string }>(
      `UPDATE chain_runs SET run_owner_pid = ?, handoff_token = ?
        WHERE session_id = ? AND handoff_token = ? RETURNING session_id`,
      [resolveRunOwnerPid(scope), successor, row.session_id, token]
    );
    if (transferred === null) return { status: 'unknown-token' };
    return {
      status: 'claimed',
      session: reconstructSession({ ...row, handoff_token: successor }, nodeRows),
    };
  }

  private claimNodeRows(row: ChainRunRow): ChainRunNodeRow[] {
    return this.db.query<ChainRunNodeRow>(
      `SELECT session_id, node_id, position, prompt_id, step_name, milestone,
              is_placeholder, rendered_at, responded_at, completed_at,
              declared_sections_json, origin, origin_unknown_id, accepted_at_step, delegated,
              args_json, inline_gate_ids, spawned_at
         FROM chain_run_nodes
        WHERE session_id = ?
        ORDER BY position`,
      [row.session_id]
    );
  }

  /**
   * Delete `ownerPid`'s runs except a nonterminal paused one, unless its id is in `released`.
   *
   * Protection is decided in SQL, not by a SELECT beforehand, so a caller inside a DEFERRED
   * transaction issues a write first. `json_type` is non-NULL for any present key, JSON `null`
   * included, matching `parseResidual(state).conversationPause !== undefined`; the `json_valid`
   * guard reads an undecodable document as unpaused, as `parseResidual` does.
   */
  private deleteUnprotectedRuns(ownerPid: string, released: readonly string[]): void {
    const { where: removable, selection } = removableRuns(ownerPid, released);
    this.db.run(
      `DELETE FROM chain_run_nodes
        WHERE session_id IN (SELECT session_id FROM chain_runs WHERE ${removable})`,
      selection
    );
    this.db.run(`DELETE FROM chain_runs WHERE ${removable}`, selection);
  }

  /** Read and delete in one `immediate` transaction, so two starting servers cannot both report a run. */
  deleteRunsForOwners(ownerPids: readonly string[]): DroppedRun[] {
    if (ownerPids.length === 0) return [];
    this.db.beginTransaction('immediate');
    try {
      const dropped: DroppedRun[] = [];
      for (const pid of ownerPids) {
        dropped.push(...this.readRemovableRuns(pid));
        this.deleteUnprotectedRuns(pid, []);
      }
      this.db.commit();
      return dropped;
    } catch (error) {
      this.db.rollback();
      throw error;
    }
  }

  private readRemovableRuns(ownerPid: string): DroppedRun[] {
    const { where, selection } = removableRuns(ownerPid, []);
    const rows = this.db.query<ChainRunRow>(
      `SELECT session_id, chain_id, run_status, current_node_id, state,
              created_at, last_activity, run_completed_at, handoff_token
         FROM chain_runs
        WHERE ${where}`,
      selection
    );
    return rows.map((row) => ({
      ownerPid,
      ownerSpace: parseResidual(row.state).ownerSpace,
      session: reconstructSession(row, this.claimNodeRows(row)),
    }));
  }
}

/** The rows of `ownerPid` a delete may take: every one but a nonterminal paused run not `released`. */
function removableRuns(
  ownerPid: string,
  released: readonly string[]
): { where: string; selection: string[] } {
  return {
    where: `run_owner_pid = ? AND (session_id IN (SELECT value FROM json_each(?))
      OR NOT (run_status NOT IN (SELECT value FROM json_each(?))
        AND CASE WHEN json_valid(state) THEN json_type(state, '$.conversationPause') END
          IS NOT NULL))`,
    selection: [ownerPid, JSON.stringify(released), TERMINAL_RUN_STATUS_JSON],
  };
}

/**
 * Every run status, so the terminal set can be bound into SQL. A `Record` keyed by the union makes
 * a status added to `ChainRunStatus` a compile error here; which ones are terminal stays
 * `isTerminalRunStatus`'s answer.
 */
const RUN_STATUSES: Record<ChainRunStatus, true> = {
  working: true,
  input_required: true,
  completed: true,
  failed: true,
  cancelled: true,
};
const TERMINAL_RUN_STATUS_JSON = JSON.stringify(
  (Object.keys(RUN_STATUSES) as ChainRunStatus[]).filter(isTerminalRunStatus)
);

type RunRowNamespace = {
  runOwnerPid: string;
  organizationId: string | null;
  workspaceId: string | null;
};

function serializeSessionRows(
  session: ChainSession,
  namespace: RunRowNamespace,
  updatedAt: number
): { run: unknown[]; nodes: unknown[][] } {
  return {
    run: [
      session.sessionId,
      session.chainId,
      stripRunNumber(session.chainId),
      namespace.runOwnerPid,
      namespace.organizationId,
      namespace.workspaceId,
      session.runStatus,
      session.state.currentNodeId,
      JSON.stringify(toResidual(session)),
      session.startTime,
      session.lastActivity,
      session.runCompletedAt ?? null,
      session.handoffToken ?? null,
    ],
    nodes: session.state.nodes.map((node, index) => {
      const metadata = session.state.stepStates?.get(node.id);
      return [
        session.sessionId,
        node.id,
        index + 1,
        node.promptId,
        node.stepName,
        metadata?.state ?? null,
        metadata === undefined ? null : metadata.isPlaceholder ? 1 : 0,
        metadata?.renderedAt ?? null,
        metadata?.respondedAt ?? null,
        metadata?.completedAt ?? null,
        // The column is NOT NULL with no DDL default, so this bind is the only source of
        // the value — a real 'planned'/'inserted' string on every row, never a NULL that a
        // default would paper over.
        node.origin ?? 'planned',
        node.originUnknownId ?? null,
        // P6.253: a remainder's acceptance stamp. NULL on every planned and inserted node.
        node.acceptedAtStep ?? null,
        // Serialised only when the render recorded one. A step that declared nothing and a
        // step whose declaration was never recorded are the same row here, and both mean the
        // verification stage has no declared header to block on.
        metadata?.declaredSections === undefined ? null : JSON.stringify(metadata.declaredSections),
        // A.5: the node's own declaration. NULL rather than 0/'{}' when absent, so "declared
        // nothing" and "declared not delegated" stay distinguishable on the row.
        node.delegated === undefined ? null : node.delegated ? 1 : 0,
        node.args === undefined ? null : JSON.stringify(node.args),
        // P6.101: a contributed node's step gates. NULL when it carries none.
        node.inlineGateIds === undefined ? null : JSON.stringify(node.inlineGateIds),
        // Tier 4: the detached lifecycle's way in. NULL for every node never spawned.
        metadata?.spawnedAt ?? null,
        updatedAt,
      ];
    }),
  };
}

/**
 * Resolve which owning process a scope addresses.
 *
 * `continuityScopeId` first, matching the blob registry it replaces: the caller merges the PID
 * scope with the workspace scope, and the PID is what decides row ownership. The workspace keys
 * fill the scope columns and must not be able to change who owns a run.
 */
function resolveRunOwnerPid(scope?: StateStoreOptions): string {
  return scope?.continuityScopeId ?? scope?.workspaceId ?? scope?.organizationId ?? 'default';
}

function toResidual(session: ChainSession): ResidualRunState {
  const residual: ResidualRunState = {
    executionOrder: [...session.executionOrder],
    originalArgs: session.originalArgs,
    // `?? 'canonical'` reproduces the blob writer's default: a session with no explicit
    // lifecycle was serialized as canonical, and load demotes everything to dormant anyway.
    lifecycle: session.lifecycle ?? 'canonical',
    stateLastUpdated: session.state.lastUpdated,
  };
  if (PROCESS_SPACE !== undefined) residual.ownerSpace = PROCESS_SPACE;
  if (session.continuityScopeId !== undefined)
    residual.continuityScopeId = session.continuityScopeId;
  if (session.reviews !== undefined && Object.keys(session.reviews).length > 0) {
    residual.reviews = session.reviews;
  }
  if (session.pendingShellVerification !== undefined) {
    residual.pendingShellVerification = session.pendingShellVerification;
  }
  if (session.conversationPause !== undefined)
    residual.conversationPause = session.conversationPause;
  if (session.stepAnswers !== undefined) residual.stepAnswers = session.stepAnswers;
  if (session.gateRemap !== undefined) residual.gateRemap = session.gateRemap;
  if (session.replacedSteps !== undefined) residual.replacedSteps = session.replacedSteps;
  if (session.blueprint !== undefined) residual.blueprint = session.blueprint;
  if (session.unknownsLedger !== undefined) residual.unknownsLedger = session.unknownsLedger;
  if (session.gatesFiredCount !== undefined) residual.gatesFiredCount = session.gatesFiredCount;
  if (session.gateRetriesCount !== undefined) residual.gateRetriesCount = session.gateRetriesCount;
  return residual;
}

function parseResidual(raw: string): ResidualRunState {
  try {
    const parsed = JSON.parse(raw) as ResidualRunState | null;
    return parsed !== null && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Narrow the persisted `origin` string to the {@link ChainNode} union.
 *
 * Anything that is not a recognized non-default member reads as 'planned', including NULL. That
 * is the conservative direction on purpose: mis-reading a planned node as inserted would inflate
 * the run's insertion count and silently exhaust the P4 cap, while the reverse only loses
 * provenance on a row the schema says cannot exist (the column is NOT NULL, and v23 recreates
 * the table).
 *
 * Every non-default member must be listed here. This function is the ONLY place a persisted
 * origin becomes a typed one, so a member added to the union and not added here round-trips to
 * 'planned' after a cold load — the run's caps would then recompute against a provenance the
 * writer never lost, which is exactly the silent-drop shape the NOT NULL column exists to
 * prevent on the write side.
 */
function reconstructNodeOrigin(raw: string | null): 'planned' | 'inserted' | 'remainder' {
  if (raw === 'inserted' || raw === 'remainder') {
    return raw;
  }
  return 'planned';
}

/** A node's declared argument bag, or `undefined` when the column is NULL or undecodable. */
function parseNodeArgs(raw: string | null): Record<string, unknown> | undefined {
  if (raw === null) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Rebuild one {@link ChainNode} from its row, provenance included.
 *
 * `origin` is always set here even though the field is optional on the type: a node that has
 * been through storage should never leave a reader to re-apply the default.
 */
function reconstructNode(node: ChainRunNodeRow): ChainNode {
  const reconstructed: ChainNode = {
    id: node.node_id,
    promptId: node.prompt_id,
    stepName: node.step_name ?? '',
    origin: reconstructNodeOrigin(node.origin),
  };
  // Assigned only when present: `exactOptionalPropertyTypes` rejects an explicit `undefined`,
  // and the hook-projection tests pin the resulting key set.
  if (node.origin_unknown_id !== null) {
    reconstructed.originUnknownId = node.origin_unknown_id;
  }
  // P6.253: the per-unknown-id remainder cap reads this after a cold load or a claim, so both
  // node SELECTs name the column.
  if (node.accepted_at_step !== null && node.accepted_at_step !== undefined) {
    reconstructed.acceptedAtStep = node.accepted_at_step;
  }
  // A.5: `delegated` and `args` are what a caller-contributed node declared about itself, and a
  // cold-loaded run has nowhere else to recover them from — `parsedCommand.steps` never had an
  // entry for this node. A malformed `args_json` is dropped rather than thrown on: the run is
  // resumable without it, and a throw here would take the whole owner's session load with it.
  if (node.delegated !== null) {
    reconstructed.delegated = node.delegated !== 0;
  }
  const args = parseNodeArgs(node.args_json);
  if (args !== undefined) {
    reconstructed.args = args;
  }
  // P6.101: the contributed node's step gates — as with `args`, the only statement of them a
  // cold-loaded or claimed run has, so both node SELECTs name the column.
  const inlineGateIds = parseNodeGateIds(node.inline_gate_ids);
  if (inlineGateIds !== undefined) {
    reconstructed.inlineGateIds = inlineGateIds;
  }
  return reconstructed;
}

/**
 * Read back a contributed node's gate ids. A malformed payload, or one holding anything but
 * strings, is treated as absent for the reason `parseNodeArgs` drops a malformed bag: a run must
 * stay resumable, and the loss is visible — the step renders without the gate.
 */
function parseNodeGateIds(raw: string | null | undefined): string[] | undefined {
  if (raw === null || raw === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.every((id) => typeof id === 'string')
      ? parsed
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Read back the recorded declaration. A malformed or non-array payload is treated as absent
 * rather than thrown: this column records what a prompt declared, and a run must not fail to
 * resume because that record is unreadable — an absent declaration only relaxes enforcement.
 */
function parseDeclaredSections(raw: string | null | undefined): string[] | undefined {
  if (raw === null || raw === undefined || raw === '') return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return undefined;
    return parsed.filter((entry): entry is string => typeof entry === 'string');
  } catch {
    return undefined;
  }
}

/** Rebuild the step-lifecycle map from the node rows. Rows with no milestone have no entry. */
function toStepStates(nodeRows: readonly ChainRunNodeRow[]): Map<string, StepMetadata> {
  const stepStates = new Map<string, StepMetadata>();
  for (const node of nodeRows) {
    if (node.milestone === null) continue;
    const metadata: StepMetadata = {
      state: node.milestone as StepLifecycle,
      isPlaceholder: node.is_placeholder === 1,
    };
    if (node.rendered_at !== null) metadata.renderedAt = node.rendered_at;
    if (node.responded_at !== null) metadata.respondedAt = node.responded_at;
    if (node.completed_at !== null) metadata.completedAt = node.completed_at;
    if (node.spawned_at !== undefined && node.spawned_at !== null) {
      metadata.spawnedAt = node.spawned_at;
    }
    const declared = parseDeclaredSections(node.declared_sections_json);
    if (declared !== undefined) metadata.declaredSections = declared;
    stepStates.set(node.node_id, metadata);
  }
  return stepStates;
}

/**
 * Copy the residual document's optional fields onto the session.
 *
 * Assigned only when present, rather than assigned unconditionally: `ChainSession` distinguishes
 * an absent optional from one explicitly set to `undefined` in several places (the hook
 * projection tests pin the resulting key set), and `exactOptionalPropertyTypes` rejects the
 * unconditional form outright.
 */
function applyResidual(session: ChainSession, residual: ResidualRunState): void {
  const optional: Array<[keyof ResidualRunState, keyof ChainSession]> = [
    ['continuityScopeId', 'continuityScopeId'],
    ['conversationPause', 'conversationPause'],
    ['pendingShellVerification', 'pendingShellVerification'],
    ['stepAnswers', 'stepAnswers'],
    ['gateRemap', 'gateRemap'],
    ['replacedSteps', 'replacedSteps'],
    ['blueprint', 'blueprint'],
    ['lifecycle', 'lifecycle'],
    ['unknownsLedger', 'unknownsLedger'],
    ['gatesFiredCount', 'gatesFiredCount'],
    ['gateRetriesCount', 'gateRetriesCount'],
  ];
  const target = session as unknown as Record<string, unknown>;
  for (const [from, to] of optional) {
    const value = residual[from];
    if (value !== undefined) target[to as string] = value;
  }
  const reviews = asRecord(residual.reviews);
  if (Object.keys(reviews).length > 0) session.reviews = reviews as Record<string, GateReview>;
}

/** `value` when it is a plain object, else an empty one. */
function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function isCompatibleBlueprint(value: unknown): boolean {
  const blueprint = asRecord(value);
  const parsed = asRecord(blueprint['parsedCommand']);
  const plan = asRecord(blueprint['executionPlan']);
  const promptId = parsed['promptId'];
  const steps = parsed['steps'];
  const gates = plan['gates'];
  const usablePrompt = typeof promptId === 'string' && promptId.trim().length > 0;
  const objectSteps =
    Array.isArray(steps) &&
    steps.every(
      (step: unknown) => step !== null && typeof step === 'object' && !Array.isArray(step)
    );
  return (
    (usablePrompt || (objectSteps && steps.length > 0)) &&
    (promptId === undefined || usablePrompt) &&
    (steps === undefined || objectSteps) &&
    (parsed['commandType'] === undefined ||
      parsed['commandType'] === 'single' ||
      parsed['commandType'] === 'chain') &&
    (plan['strategy'] === 'single' || plan['strategy'] === 'chain') &&
    Array.isArray(gates) &&
    gates.every((gate: unknown) => typeof gate === 'string') &&
    typeof plan['requiresFramework'] === 'boolean' &&
    typeof plan['requiresSession'] === 'boolean' &&
    (blueprint['gateInstructions'] === undefined ||
      typeof blueprint['gateInstructions'] === 'string')
  );
}

function reconstructSession(row: ChainRunRow, nodeRows: readonly ChainRunNodeRow[]): ChainSession {
  const residual = parseResidual(row.state);

  const session: ChainSession = {
    sessionId: row.session_id,
    chainId: row.chain_id,
    state: {
      currentNodeId: row.current_node_id,
      nodes: nodeRows.map(reconstructNode),
      lastUpdated: residual.stateLastUpdated ?? row.last_activity ?? 0,
      stepStates: toStepStates(nodeRows),
    },
    executionOrder: residual.executionOrder ?? [],
    startTime: row.created_at ?? 0,
    lastActivity: row.last_activity ?? 0,
    originalArgs: residual.originalArgs ?? {},
    runStatus: row.run_status as ChainRunStatus,
  };

  applyResidual(session, residual);
  if (row.run_completed_at !== null) session.runCompletedAt = row.run_completed_at;
  if (row.handoff_token !== null && row.handoff_token !== '') {
    session.handoffToken = row.handoff_token;
  }

  return session;
}
