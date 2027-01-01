// @lifecycle canonical - Append-only execution log writer for chain lifecycle transitions.
/**
 * ExecutionRecordStore
 *
 * Writes durable per-step (or per-chain when stepNumber is null) execution records
 * to the `execution_records` table. The append-only series forms the queryable
 * execution log consumed by:
 *  - v_execution_status view (Tier 4 Python hook read path)
 *  - In-process queries by sessionId/chainId
 *  - Future evidence contract validation (Tier 8)
 *
 * Identifiers are ULIDs so records sort lexicographically by creation order
 * without requiring an extra timestamp index for ordering.
 */

import type {
  ExecutionRecord,
  StepLifecycle,
  StepSubstate,
  InputRequiredReason,
  EvidencePayload,
  GateVerdictSummary,
} from '#shared/types/chain-execution.js';
import type { HandoffEvidenceReason } from '#shared/types/handoff-evidence.js';
import type { Logger } from '#shared/types/index.js';
import type { DatabasePort, StateStoreOptions } from '#shared/types/persistence.js';

import { mintedAt, nextExecutionId } from '#shared/utils/execution-record-id.js';
import {
  DEFAULT_TENANT_ID,
  resolveContinuityScopeId,
  resolveTenantId,
} from '#shared/utils/request-identity-scope.js';

interface ExecutionRecordRow {
  execution_id: string;
  tenant_id: string;
  workspace_id: string | null;
  session_id: string;
  chain_id: string | null;
  step_number: number | null;
  node_id: string | null;
  prompt_id: string | null;
  status: string;
  substate_json: string | null;
  input_required_json: string | null;
  evidence_json: string | null;
  gate_verdicts_json: string;
  error_message: string | null;
  started_at: number;
  completed_at: number | null;
  steps_planned: number | null;
  gates_fired: number | null;
  gate_retries: number | null;
  unknowns_opened: number | null;
  unknowns_closed: number | null;
  nodes_inserted: number | null;
  nodes_skipped: number | null;
  interrupts_raised: number | null;
  remainders_accepted: number | null;
  handoff_evidence: string | null;
}

export interface ExecutionRecordAppendInput {
  sessionId: string;
  chainId?: string;
  stepNumber?: number;
  /**
   * Stable node identity of the step this record describes. Omitted by the three run-level
   * terminal writers, which describe a run rather than a node; `buildAppendParams` binds NULL
   * for them explicitly rather than letting the column go unnamed.
   */
  nodeId?: string;
  promptId?: string;
  status: StepLifecycle;
  substate?: StepSubstate;
  inputRequired?: InputRequiredReason;
  evidence?: EvidencePayload;
  gateVerdicts?: GateVerdictSummary[];
  errorMessage?: string;
  startedAt?: number;
  completedAt?: number;
  /**
   * Run-level telemetry, flat rather than nested: this file's existing flat-scalar style
   * (sessionId/chainId/stepNumber/promptId) maps one field to one column, which is what keeps
   * the column names literal in the INSERT below and therefore visible to
   * `validate:no-phantom-columns`. Bound by completion, failure and cancellation terminal writers.
   */
  stepsPlanned?: number;
  gatesFired?: number;
  gateRetries?: number;
  unknownsOpened?: number;
  unknownsClosed?: number;
  /**
   * P4 adaptive-mutation counters. Same terminal-rows-only posture as the five above — they
   * arrive on the same telemetry projection all terminal writers spread, so a writer
   * cannot pick up one group and miss the other.
   */
  nodesInserted?: number;
  nodesSkipped?: number;
  /**
   * D-8 mid-chain interrupt counters. Same terminal-rows-only posture and the same delivery
   * route as the P4 pair above — they ride the same telemetry projection all terminal
   * writers spread, so a writer cannot bind one group and miss this one. See `RunTelemetry`
   * for what unit each counts.
   */
  interruptsRaised?: number;
  remaindersAccepted?: number;
  /**
   * Delegation handoff evidence (v28). Bound by the capture-time step writer
   * (StepCaptureService) for EVERY delegated step, in both evidence modes — the reason the
   * resume was or was not acceptable, as `resolveHandoffEvidenceReason` returned it. Omitted
   * (NULL) exactly when the step was not delegated: partial population BY ROW TYPE, the same
   * reading as the v21/v23 columns above.
   */
  handoffEvidence?: HandoffEvidenceReason;
  scope?: StateStoreOptions;
}

/** Default page size for `queryRecent` when a caller does not specify one. */
const DEFAULT_RECENT_LIMIT = 50;

/** Ceiling for `queryRecent`, so a caller cannot request the entire ledger in one call. */
const MAX_RECENT_LIMIT = 500;

/** Coerce an untrusted limit into `[1, MAX_RECENT_LIMIT]`; non-finite input falls back to default. */
function clampRecentLimit(limit: number): number {
  if (!Number.isFinite(limit)) return DEFAULT_RECENT_LIMIT;
  return Math.min(Math.max(Math.trunc(limit), 1), MAX_RECENT_LIMIT);
}

export class ExecutionRecordStore {
  constructor(
    private readonly db: DatabasePort,
    private readonly logger: Logger
  ) {}

  /**
   * Append a record describing one lifecycle transition. Returns the generated
   * executionId. Best-effort: failures are logged at warn level but do not throw
   * — emission must never break pipeline execution.
   *
   * `reservedId` is one from {@link nextExecutionId}, taken earlier in the call for a fact
   * that is only written later: the row keeps the place in the order the fact happened at.
   */
  append(input: ExecutionRecordAppendInput, reservedId?: string): string {
    const executionId = reservedId ?? nextExecutionId();
    const params = buildAppendParams(executionId, input);

    try {
      this.db.run(
        `INSERT INTO execution_records (
          execution_id, tenant_id, workspace_id,
          session_id, chain_id, step_number, node_id, prompt_id, status,
          substate_json, input_required_json, evidence_json, gate_verdicts_json,
          error_message, started_at, completed_at,
          steps_planned, gates_fired, gate_retries, unknowns_opened, unknowns_closed,
          nodes_inserted, nodes_skipped, interrupts_raised, remainders_accepted,
          handoff_evidence
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        params
      );
    } catch (error) {
      this.logger.warn(
        `[ExecutionRecordStore] Failed to append record for session ${input.sessionId} step ${input.stepNumber ?? 'chain'}: ${error instanceof Error ? error.message : String(error)}`
      );
    }

    return executionId;
  }
  /**
   * Set the status of a row already written. A step's row goes in when it is shown or its answer is
   * taken, before the call's checks have judged it, so it is on record even if the call never ends;
   * the status is the one thing changed on it. Best-effort, like `append`.
   */
  settleOutcome(
    executionId: string,
    outcome: Pick<ExecutionRecordAppendInput, 'status' | 'inputRequired' | 'completedAt'>
  ): void {
    try {
      this.db.run(
        `UPDATE execution_records
         SET status = ?, input_required_json = ?, completed_at = ?
         WHERE execution_id = ?`,
        [
          outcome.status,
          outcome.inputRequired !== undefined ? JSON.stringify(outcome.inputRequired) : null,
          outcome.completedAt ?? null,
          executionId,
        ]
      );
    } catch (error) {
      this.logger.warn(
        `[ExecutionRecordStore] Failed to settle record ${executionId}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  /**
   * An id from the same monotonic factory `append` uses, never inserted: every record appended
   * after this call sorts above it, every record appended before sorts below, even within one
   * millisecond. The pipeline takes one at the start of a call to tell the run's earlier records
   * from the ones this call writes (R55).
   */
  watermark(): string {
    return nextExecutionId();
  }

  /**
   * Return all records for a session ordered by creation (ULID order).
   * Scope filter is applied when provided so rows of other workspaces are excluded.
   */
  queryBySession(sessionId: string, scope?: StateStoreOptions): ExecutionRecord[] {
    const workspaceId = resolveContinuityScopeId(scope);
    const rows = this.db.query<ExecutionRecordRow>(
      `SELECT * FROM execution_records
       WHERE session_id = ? AND workspace_id = ?
       ORDER BY execution_id ASC`,
      [sessionId, workspaceId]
    );
    return rows.map((row) => this.fromRow(row));
  }

  /**
   * When step `nodeId` of a session was first handed to the client: the start of its oldest row.
   * A step's later rows start there too, so their duration is the step's, not the write's.
   */
  shownAt(sessionId: string, nodeId: string, scope?: StateStoreOptions): number | undefined {
    const rows = this.db.query<{ started_at: number }>(
      `SELECT started_at FROM execution_records
       WHERE session_id = ? AND node_id = ? AND workspace_id = ?
       ORDER BY execution_id ASC
       LIMIT 1`,
      [sessionId, nodeId, resolveContinuityScopeId(scope)]
    );
    return rows[0]?.started_at;
  }

  /**
   * Return the most recent records for the resolved scope, newest first.
   *
   * Ordering is by `execution_id` rather than by `started_at` because ULIDs are
   * monotonic (see the factory above): they sort lexicographically by creation even
   * for records written inside the same millisecond, which a timestamp sort does not.
   *
   * `limit` is clamped rather than trusted — this backs an MCP-facing action, and an
   * unbounded LIMIT against an append-only table with no retention (see the
   * `execution_records` contract) would let one call read the whole ledger.
   */
  queryRecent(limit: number = DEFAULT_RECENT_LIMIT, scope?: StateStoreOptions): ExecutionRecord[] {
    const workspaceId = resolveContinuityScopeId(scope);
    const rows = this.db.query<ExecutionRecordRow>(
      `SELECT * FROM execution_records
       WHERE workspace_id = ?
       ORDER BY execution_id DESC
       LIMIT ?`,
      [workspaceId, clampRecentLimit(limit)]
    );
    return rows.map((row) => this.fromRow(row));
  }

  /**
   * The latest record of every step of one run, in step order (P4.118).
   *
   * A step's series is append-only — `working` at render, `completed` at capture, and a further
   * row when a verdict arrives on its own call — so the step's current state is its NEWEST row,
   * and the newest is `MAX(execution_id)` because ULIDs sort by creation. `v_execution_history`
   * answers the same question per SESSION; this answers it per step, which is the grain a
   * verdict row is written at. A step is its node when the row names one, its ordinal otherwise;
   * the run-level terminal row names neither and is not a step.
   *
   * `runId` matches either the session id or the run's chain id, the two names a client holds.
   */
  queryLatestPerStep(runId: string, scope?: StateStoreOptions): ExecutionRecord[] {
    const workspaceId = resolveContinuityScopeId(scope);
    const rows = this.db.query<ExecutionRecordRow>(
      `SELECT r.* FROM execution_records r
       JOIN (
         SELECT MAX(execution_id) AS latest_execution_id
         FROM execution_records
         WHERE workspace_id = ? AND (session_id = ? OR chain_id = ?)
           AND (node_id IS NOT NULL OR step_number IS NOT NULL)
         GROUP BY session_id, COALESCE(node_id, 'ordinal:' || step_number)
       ) latest ON r.execution_id = latest.latest_execution_id
       ORDER BY r.step_number ASC, r.execution_id ASC`,
      [workspaceId, runId, runId]
    );
    return rows.map((row) => this.fromRow(row));
  }

  /**
   * Return all records for a chain ordered by creation (ULID order).
   */
  queryByChain(chainId: string, scope?: StateStoreOptions): ExecutionRecord[] {
    const workspaceId = resolveContinuityScopeId(scope);
    const rows = this.db.query<ExecutionRecordRow>(
      `SELECT * FROM execution_records
       WHERE chain_id = ? AND workspace_id = ?
       ORDER BY execution_id ASC`,
      [chainId, workspaceId]
    );
    return rows.map((row) => this.fromRow(row));
  }

  private fromRow(row: ExecutionRecordRow): ExecutionRecord {
    return {
      executionId: row.execution_id,
      sessionId: row.session_id,
      chainId: row.chain_id ?? undefined,
      stepNumber: row.step_number ?? undefined,
      nodeId: row.node_id ?? undefined,
      promptId: row.prompt_id ?? undefined,
      status: row.status as StepLifecycle,
      substate: parseJson<StepSubstate>(row.substate_json),
      inputRequired: parseJson<InputRequiredReason>(row.input_required_json),
      evidence: parseJson<EvidencePayload>(row.evidence_json),
      gateVerdicts: parseJsonArray<GateVerdictSummary>(row.gate_verdicts_json),
      errorMessage: row.error_message ?? undefined,
      recordedAt: mintedAt(row.execution_id),
      startedAt: row.started_at,
      completedAt: row.completed_at ?? undefined,
      organizationId: row.tenant_id === DEFAULT_TENANT_ID ? undefined : row.tenant_id,
      workspaceId: row.workspace_id ?? undefined,
      stepsPlanned: row.steps_planned ?? undefined,
      gatesFired: row.gates_fired ?? undefined,
      gateRetries: row.gate_retries ?? undefined,
      unknownsOpened: row.unknowns_opened ?? undefined,
      unknownsClosed: row.unknowns_closed ?? undefined,
      nodesInserted: row.nodes_inserted ?? undefined,
      nodesSkipped: row.nodes_skipped ?? undefined,
      interruptsRaised: row.interrupts_raised ?? undefined,
      remaindersAccepted: row.remainders_accepted ?? undefined,
      ...(row.handoff_evidence !== null
        ? { handoffEvidence: row.handoff_evidence as HandoffEvidenceReason }
        : {}),
    };
  }
}

/**
 * `tenant_id` names the owner and `workspace_id` the isolating location, so a record is stored
 * under both and every read filters on the location alone.
 */
function buildAppendParams(executionId: string, input: ExecutionRecordAppendInput): unknown[] {
  const startedAt = input.startedAt ?? Date.now();
  const gateVerdicts = input.gateVerdicts ?? [];
  return [
    executionId,
    resolveTenantId(input.scope),
    resolveContinuityScopeId(input.scope),
    input.sessionId,
    input.chainId ?? null,
    input.stepNumber ?? null,
    input.nodeId ?? null,
    input.promptId ?? null,
    input.status,
    input.substate !== undefined ? JSON.stringify(input.substate) : null,
    input.inputRequired !== undefined ? JSON.stringify(input.inputRequired) : null,
    input.evidence !== undefined ? JSON.stringify(input.evidence) : null,
    JSON.stringify(gateVerdicts),
    input.errorMessage ?? null,
    startedAt,
    input.completedAt ?? null,
    input.stepsPlanned ?? null,
    input.gatesFired ?? null,
    input.gateRetries ?? null,
    input.unknownsOpened ?? null,
    input.unknownsClosed ?? null,
    input.nodesInserted ?? null,
    input.nodesSkipped ?? null,
    input.interruptsRaised ?? null,
    input.remaindersAccepted ?? null,
    input.handoffEvidence ?? null,
  ];
}

function parseJson<T>(raw: string | null): T | undefined {
  if (raw === null || raw === '') return undefined;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

function parseJsonArray<T>(raw: string): T[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

export function createExecutionRecordStore(db: DatabasePort, logger: Logger): ExecutionRecordStore {
  return new ExecutionRecordStore(db, logger);
}
