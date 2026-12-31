// @lifecycle canonical - Cross-cutting chain execution types used by engine/, modules/, and mcp/.
/**
 * Chain Execution Types
 *
 * Types that are consumed across multiple architectural layers (engine, modules, mcp).
 * Lives in shared/ to respect the dependency direction: shared → engine → modules → mcp.
 */

import type {
  SemanticEvaluationReport,
  SemanticEvaluationResult,
  SemanticEvaluationBinding,
  ResolvedJudgeConfig,
} from '#shared/types/gate-evaluation.js';
// The handoff evidence reason's ONE definition lives with the contract that produces it, so the
// record shape and the resolver cannot drift. Type-only, like `execution.ts`'s
// `#modules/workflow-ir` import — no value crosses the layer.
import type { HandoffEvidenceReason } from './handoff-evidence.js';

/**
 * What just happened to a step. Call sites report a milestone; {@link StepMetadata} derives the
 * sticky {@link StepLifecycle} from it and stamps the matching substate timestamp.
 *
 * `rendered` and `responded` both map to lifecycle `working` — they are distinguished only by
 * which timestamp gets set, which is precisely the distinction a single enum could not express.
 *
 * `skipped` (P4) is the one milestone that is never reported by an executing step: it is asserted
 * by `ChainSessionStore.markNodeSkipped` about a step that will now never execute. It is a
 * milestone rather than a separate marker so that skipping reuses the existing lifecycle
 * plumbing end to end — `setStepState` preserves substate, the `milestone` column persists it,
 * and `run-registry.toStepStates` reconstructs it after a cold load with no new machinery.
 */
export type StepMilestone = 'pending' | 'rendered' | 'responded' | 'completed' | 'skipped';

/**
 * A named item of chain-run context a step's `visibility` declaration can withhold from or
 * expose to that step's render (P5 OQ-P5-1: ruled item-kind addressing for v1 — node-id-addressed
 * exposure hard-depended on `ParsedCommandSnapshot.steps` carrying a nodeId, which it now does as
 * of P6 Tier 2. The blocker is gone; widening this union to node-addressed items is a separate
 * vocabulary decision, not a plumbing one).
 *
 * Tier 1 (schema + type threading) is additive only: declaring `visibility` on a chain step
 * threads it through parsing and persistence, but nothing reads it yet. Consumption is Tier 2-3.
 */
export type VisibilityItem = 'previous_step_output' | 'chain_history' | 'unknowns_ledger';

/**
 * Whether a chain run waits for a delegated step's worker before moving on (`node`, the default:
 * a blocking step) or continues past it and takes the worker's result later (`run`: a detached
 * step, delegation handoff contract Tier 4). Declared per step as `await:` in YAML and in a
 * Workflow IR node.
 */
export type StepAwaitMode = 'node' | 'run';

// `enum StepState` (PENDING | RENDERED | RESPONSE_CAPTURED | COMPLETED) was removed here.
// Its two transient members had no counterpart in the sticky-terminal model: RENDERED and
// RESPONSE_CAPTURED are not states, they are progress *within* `working`, and are now carried
// by the {@link StepSubstate} timestamps (`renderedAt`, `respondedAt`). Use {@link StepLifecycle}.

/**
 * SEP-1686-aligned chain run lifecycle. Terminal states (`completed`, `failed`, `cancelled`)
 * are sticky — once reached, transitions out are forbidden.
 *
 * Vocabulary matches the MCP Tasks spec (SEP-1686) but is not exposed over the wire;
 * this is internal data-model alignment only. Protocol surface (tasks/get, tasks/result,
 * etc.) is deferred until the spec stabilizes.
 */
export type ChainRunStatus = 'working' | 'input_required' | 'completed' | 'failed' | 'cancelled';

/**
 * Per-step lifecycle. Subset of {@link ChainRunStatus} plus `pending` (pre-execution) and
 * `skipped` (P4: the mutation policy retired this step before it ran).
 * Sticky terminal states. Non-sticky progress within `working` is captured by
 * {@link StepSubstate} flags.
 *
 * `skipped` is terminal and is NOT a member of {@link ChainRunStatus} — a run is never skipped,
 * only a step within it. Its one `execution_records` row is written when it is passed over and
 * says by what means ({@link EvidencePayload.skippedBy}).
 */
export type StepLifecycle =
  'pending' | 'working' | 'input_required' | 'completed' | 'failed' | 'cancelled' | 'skipped';

/**
 * Non-sticky progress flags meaningful only when the enclosing step is in `working`.
 * Each timestamp records when the corresponding milestone was reached (epoch ms).
 *
 * Replaces the substate-as-enum granularity of the retired `StepState` enum
 * (RENDERED / RESPONSE_CAPTURED) — multiple substates can be true simultaneously,
 * which is naturally expressed as flags rather than as a single enum value.
 */
export interface StepSubstate {
  renderedAt?: number;
  respondedAt?: number;
  validatingSince?: number;
}

/**
 * Discriminated reason for a step or chain in {@link ChainRunStatus} `input_required`
 * or {@link StepLifecycle} `input_required`. Hooks switch on `kind` to render the
 * correct prompt or enforcement message.
 */
export type InputRequiredReason =
  | { kind: 'awaiting_response' }
  | { kind: 'gate_review'; gateId: string; attempt: number }
  | { kind: 'shell_verification'; commands: string[] }
  | { kind: 'evidence_missing'; missing: string[] };

/**
 * Minimal structural contract for a gate verdict captured on an {@link ExecutionRecord}.
 * Engine code should map its richer `ParsedGateVerdict` (engine/gates/core/gate-verdict-contract)
 * to this shared shape when emitting records — same pattern as
 * {@link import('./chain-session.js').ParsedCommandSnapshot}.
 */
export interface GateVerdictSummary {
  gateId: string;
  verdict: 'PASS' | 'FAIL' | 'BYPASS';
  rationale?: string;
  timestamp: number;
  /**
   * Stored, not displayed: on a PASS/FAIL, the review's CONSUMED `attemptCount` when the verdict
   * was graded (0 on the first attempt); on a BYPASS, the exhausted review's spent count. Renders
   * go through `formatAttempt` (`#shared/utils/attempt-number.js`), never this raw value.
   */
  attempt?: number;
  /** Original client report retained for later adjudication; custody alone grants no authority. */
  evaluation?: SemanticEvaluationReport;
  /** Raw validated per-gate claim, distinct from effective acceptance. */
  reportedVerdict?: 'PASS' | 'FAIL';
  reportedRationale?: string;
  reportedReview?: { readonly overall: 'PASS' | 'FAIL'; readonly rationale: string };
  /** Full canonical result from the one adjudication, never inferred from the client flag. */
  semanticResult?: SemanticEvaluationResult;
  toolChecks?: readonly GateCheckResult[];
  /** Expected pins from the server review, independent of evaluation.binding. */
  reviewBinding?: SemanticEvaluationBinding;
  requestedEvaluation?: ResolvedJudgeConfig;
  disposition?: 'passed' | 'held' | 'advisory-cleared' | 'informational-cleared' | 'bypassed';
  /**
   * How a bypassed gate was passed over: the client let it go on a step that ran (`gate_action`),
   * or it went with a step that never ran (`step_skip`).
   */
  source?: 'gate_action' | 'step_skip';
  /** Server review at authorized bypass; no generation prompts or fabricated evaluation. */
  bypassReview?: Pick<
    GateReview,
    | 'nodeId'
    | 'kind'
    | 'phase'
    | 'gateIds'
    | 'structuralGateIds'
    | 'createdAt'
    | 'attemptCount'
    | 'maxAttempts'
    | 'semanticContext'
    | 'checkResults'
    | 'gateTiers'
    | 'reviewedOutput'
    | 'metadata'
  >;
  /**
   * Which kind of gate produced this verdict, so a self-declared attestation is never counted
   * as a graded result.
   *
   * A `check` gate is evaluated — the engine runs its `shell_verify` / `script_tool` criteria
   * and a PASS over a recorded failure is refused. A `reminder` has no evaluator at all: the
   * reviewer attests to it, which is a fact worth recording and a different fact from a check
   * passing. Without this field a pass rate over both is two systems averaged together.
   *
   * Absent means `check`, which is what every entry parsed from a `GATE_VERDICTS:` block is.
   */
  tier?: 'check' | 'reminder';
}

/**
 * Why a run ended `cancelled`: stopped by `gate_action:"abort"`, or removed by `session` `clear`,
 * the idle cleanup, the limit of kept runs per chain, or the first start after its server stopped.
 */
export type RunEndCause = 'abort' | 'clear' | 'idle' | 'run-limit' | 'server-stopped';

/**
 * Declarative evidence contract attached to a prompt or chain step via frontmatter
 * `completion.requires`. The pipeline blocks step advancement when required fields are
 * missing from the captured response (subject to {@link blockOnMissing}).
 *
 * Defaults: `blockOnMissing` SHOULD be treated as `true` when the field is omitted
 * (consumers are responsible for applying the default; interfaces cannot encode defaults).
 */
export interface EvidenceContract {
  requires: string[];
  optional?: string[];
  blockOnMissing: boolean;
}

/**
 * Runtime evidence payload extracted from a step response and validated against
 * the step's {@link EvidenceContract}. Index signature allows extension fields
 * authored on a per-prompt basis without changing this shape.
 */
export interface EvidencePayload {
  /** On a run's own row: what ended a run that did not finish. */
  endedBy?: RunEndCause;
  summary?: string;
  changedFiles?: string[];
  validations?: Array<{
    command: string;
    status: 'passed' | 'failed' | 'skipped';
    outputSummary?: string;
    reason?: string;
  }>;
  risks?: string[];
  followups?: string[];
  /**
   * On a `skipped` step's row: by what means the run passed over the step. `irrelevant` is an
   * unknown resolved as irrelevant, `replaced` a `replace` remainder. Written and read back by
   * `shared/utils/skip-sentences.ts`.
   */
  skippedBy?: 'irrelevant' | 'replaced';
  /** The unknown behind it. */
  unknownId?: string;
  /** What the client said when it resolved that unknown. */
  reason?: string;
  /** The ids of the steps that took its place. */
  replacedBy?: string[];
  [key: string]: unknown;
}

/**
 * Run-level complexity facts observed by the server at the moment a chain run reaches
 * a terminal state. Record-only: nothing derives a score, weight, or routing decision
 * from these numbers (master decision D4). They exist so a future consumer has real
 * history to reason about, not so the runtime can react to them.
 *
 * `gatesFired` counts gate VERDICT SUBMISSIONS (not distinct gate ids); `gateRetries`
 * counts the subset of those submissions whose verdict was FAIL.
 *
 * `nodesInserted`/`nodesSkipped` count, over the run's whole life, the investigation steps the
 * server inserted and the steps the run passed over: skipped as irrelevant or replaced, one
 * `skipped` record each. Both are derived at read time from the node list, its step states and the
 * steps a `replace` removed (`run-plan-tally.ts`) — the same posture as `unknownsOpened`, which
 * reads the ledger rather than a parallel counter that can drift from it. `stepsPlanned` is every
 * step the run ever held, the skipped and the replaced included, so what it exceeds `nodesSkipped`
 * by is the steps that ran, or were still to run when the run ended early.
 *
 * `interruptsRaised`/`remaindersAccepted` (D-8) are the surviving record of the mid-chain
 * interrupt once the run's ledger and node rows are gone — both are `ephemeral` and PID-deleted,
 * so `execution_records` is the only place this signal outlives the process. Derived at read
 * time from the same two lists, for the reason the four counters above are:
 *
 * - `interruptsRaised` counts BLOCKING LEDGER ENTRIES, not raise events. `decideInterrupt` is a
 *   function of what is OPEN rather than of a delta, so it re-raises on every step while an
 *   unknown stays open; counting events would report "how many steps ran while blocked", which
 *   is a different fact and one `stepsPlanned` already bounds. One blocking unknown = one
 *   interrupt, whether the run saw it once or six times. Resolved entries still count: the
 *   interrupt WAS raised, and the run's history is what this column records.
 * - `remaindersAccepted` counts DISTINCT unknown ids that spent a remainder, which is exactly
 *   the unit `replaceRemainder`'s per-unknown-id cap counts, so the number and the cap can never
 *   disagree about what "a remainder" is.
 */
export interface RunTelemetry {
  stepsPlanned: number;
  gatesFired: number;
  gateRetries: number;
  unknownsOpened: number;
  unknownsClosed: number;
  nodesInserted: number;
  nodesSkipped: number;
  interruptsRaised: number;
  remaindersAccepted: number;
}

/**
 * Durable per-step (or per-chain when `stepNumber` is null) execution record.
 * One record is appended for each significant lifecycle transition; the resulting
 * series forms the queryable execution log.
 *
 * Persisted to the `execution_records` table. The `executionId` is a ULID so records
 * sort lexicographically by creation order without requiring a separate timestamp index.
 */
export interface ExecutionRecord {
  executionId: string;
  sessionId: string;
  chainId?: string;
  stepNumber?: number;
  /**
   * Stable node identity of the step this record describes. Undefined on run-level terminal
   * records, which describe a run rather than a node. `stepNumber` stays the ordinal at write
   * time — a historical stamp, so the append-only log never renumbers when a run reorders.
   */
  nodeId?: string;
  promptId?: string;
  status: StepLifecycle;
  substate?: StepSubstate;
  inputRequired?: InputRequiredReason;
  /** When this row was written, read off its id. A later row of a step was written later. */
  recordedAt: number;
  /** A step row: when the step was first shown. A run's own row: when the run ended. */
  startedAt: number;
  completedAt?: number;
  evidence?: EvidencePayload;
  gateVerdicts: GateVerdictSummary[];
  errorMessage?: string;
  organizationId?: string;
  workspaceId?: string;
  /**
   * Run-level telemetry ({@link RunTelemetry}), populated ONLY on terminal records
   * (`completed` / `failed` / `cancelled`). Per-step `working` rows leave these
   * undefined by design — they are run summaries, not per-step facts.
   */
  stepsPlanned?: number;
  gatesFired?: number;
  gateRetries?: number;
  unknownsOpened?: number;
  unknownsClosed?: number;
  nodesInserted?: number;
  nodesSkipped?: number;
  interruptsRaised?: number;
  remaindersAccepted?: number;
  /**
   * Delegation handoff evidence (v28), populated on capture-time `completed` step rows for
   * EVERY delegated step, in both evidence modes: the reason the resume was or was not
   * acceptable (`resolveHandoffEvidenceReason`). `ok` — the `HANDOFF RESULT` trailer named this
   * node; `trailer` / `node-line` / `node-mismatch` — what it carried instead. Undefined
   * everywhere else, which now means exactly one thing: the step was not delegated (and every
   * render/terminal row, which describes no capture).
   */
  handoffEvidence?: HandoffEvidenceReason;
}

/**
 * Embedded in `prompt_engine` tool responses so the agent currently driving the chain
 * has zero-extra-call access to its own execution status. Companion to the
 * `v_execution_status` SQL view used by out-of-process consumers (Python hooks).
 */
export interface ExecutionStatusBlock {
  runStatus: ChainRunStatus;
  chainId?: string;
  currentStep: number;
  totalSteps: number;
  inputRequired?: InputRequiredReason;
  evidenceRequired?: string[];
  lastActivity: number;
}

/**
 * HookRegistry-bound chain lifecycle event surface. Subscribers switch on `type`.
 * `step.*` events carry stepNumber; `chain.*` events apply to the run as a whole.
 */
export type ChainLifecycleEvent =
  | { type: 'step.rendered'; sessionId: string; stepNumber: number }
  | {
      type: 'step.input_required';
      sessionId: string;
      stepNumber: number;
      reason: InputRequiredReason;
    }
  | { type: 'step.response_captured'; sessionId: string; stepNumber: number }
  | {
      type: 'step.evidence_validated';
      sessionId: string;
      stepNumber: number;
      payload: EvidencePayload;
    }
  | { type: 'step.blocked'; sessionId: string; stepNumber: number; reason: string }
  | { type: 'step.completed'; sessionId: string; stepNumber: number }
  | { type: 'step.failed'; sessionId: string; stepNumber: number; error: string }
  | { type: 'chain.cancelled'; sessionId: string }
  | { type: 'chain.completed'; sessionId: string };

/**
 * Metadata tracked for each chain step as it transitions through its lifecycle.
 *
 * Two-tier by design: `state` holds the sticky {@link StepLifecycle} value, while the
 * timestamps below record non-sticky progress *within* `working`. Several timestamps may
 * be set at once, which is why they are flags rather than a single enum value — the
 * distinction the retired `StepState` enum could not express.
 *
 * `renderedAt` and `respondedAt` are the sole discriminators between a step that has only
 * been rendered and one whose response was captured; both are `state: 'working'`.
 */
export interface StepMetadata {
  state: StepLifecycle;
  isPlaceholder: boolean;
  renderedAt?: number;
  respondedAt?: number;
  completedAt?: number;
  /**
   * Phase-guard section headers this step's prompt ACTUALLY declared, verbatim, captured at
   * render time. Not derivable from `phases.yaml` after the fact: that is the source the guard
   * already reads, so re-deriving it would make declared and guarded identical by construction
   * and the advisory branch unreachable. Absent means "no declaration was recorded for this
   * step", which `19-phase-guard-verification-stage` treats as nothing being declared — it can
   * only make blocking rarer, never more frequent.
   */
  declaredSections?: string[];
  /**
   * When a DETACHED step (`await: run`) was spawned — the render that handed its brief to the
   * client, which is the one way a node enters the detached lifecycle (Tier 4). Set once and
   * carried forward across every later milestone, like `renderedAt`.
   *
   * There is no matching `reportedAt`: a detached node has reported exactly when it holds a real
   * captured output (`state: 'completed'` and not a placeholder), which the lifecycle already
   * records. A second field for the same fact is a second writer that could disagree with it.
   * {@link unreportedDetachedNodeIds} is the one reader of the pair.
   */
  spawnedAt?: number;
}

/**
 * The node ids of a run's spawned detached steps whose worker has not reported yet — the one
 * derivation every reader of "is this run still owed a detached result?" uses: the completion
 * guard in `ChainSessionStore.transitionRunStatus`, `isRunComplete`, the held-run render, and the
 * late-result router. PURE.
 *
 * A node counts only when it was SPAWNED (its brief was rendered) and has neither reported (a
 * real, non-placeholder `completed` output) nor been retired (`skipped`). A detached step the
 * run never reached is not owed anything, so it can never hold a run open.
 */
export function unreportedDetachedNodeIds(
  nodes: readonly Pick<ChainNode, 'id'>[],
  stepStates: ReadonlyMap<string, StepMetadata> | undefined
): string[] {
  return nodes
    .filter((node) => {
      const metadata = stepStates?.get(node.id);
      if (metadata?.spawnedAt === undefined) return false;
      if (metadata.state === 'skipped') return false;
      return !(metadata.state === 'completed' && !metadata.isPlaceholder);
    })
    .map((node) => node.id);
}

/**
 * History entry captured for each manual gate review attempt.
 */
export interface GateReviewHistoryEntry {
  timestamp: number;
  status: 'pending' | 'pass' | 'fail' | 'retry' | string;
  reasoning?: string;
  reviewer?: string;
  /**
   * On a FAIL: the gates it left failing. Absent on an entry recorded before the field existed;
   * empty when the verdict was FAIL over gates it had each passed.
   */
  failedGateIds?: readonly string[];
}

/**
 * Execution context snapshot attached to a gate review prompt.
 */
export interface GateReviewExecutionContext {
  originalArgs: Record<string, unknown>;
  previousResults: Record<number, string>;
  currentStep?: number;
  totalSteps?: number;
  chainId?: string;
  sessionId?: string;
}

/**
 * Gate review prompt configuration for quality validation.
 */
export interface GateReviewPrompt {
  gateId?: string;
  gateName?: string;
  criteriaSummary: string;
  promptTemplate?: string;
  explicitInstructions?: string[];
  retryHints?: string[];
  previousResponse?: string;
  executionContext?: GateReviewExecutionContext;
  metadata?: Record<string, unknown>;
}

/**
 * A gate's tier, mirrored from `deriveGateTier` in
 * `engine/gates/core/gate-tier.ts` as a literal union rather than imported.
 *
 * Same reason `PendingShellVerificationSnapshot` below mirrors its engine type: this module is
 * the shared contract the session store persists, and it does not import engine types. The two
 * spellings are structurally identical, so an engine `GateTier` assigns to this and back.
 */
export type PendingGateTier = 'check' | 'evaluation' | 'reminder';

/**
 * One ground-truth check result the ENGINE recorded for a gate — never the model's opinion.
 *
 * Written by `GateReviewStage` after it runs a gate's `shell_verify` / `script_tool` criteria,
 * read by `GateVerdictProcessor` before it clears a review (ruling B4,
 * `~/.claude/plans/gate-checks-and-reminders.md`). Without it a model PASS silently overrode a
 * recorded shell failure: the stage ran the command, printed the failure into the review, and
 * then had nowhere to put the result, so the processor cleared on the verdict alone.
 */
export interface GateCheckResult {
  gateId: string;
  passed: boolean;
  /** One line: the command or tool id plus its exit code / reason. Capped at 200 chars. */
  summary: string;
}

/** What opened a review: a step's gates, a failed structural check, or a detached node's report. */
export type GateReviewKind = 'gate' | 'structural' | 'detached';

/** Where a review stands. A PASS, a skip or an abort deletes the review, so none is a phase. */
export type GateReviewPhase = 'awaiting-verdict' | 'awaiting-replacement' | 'exhausted';

/** Serializable public definition content; engine readers narrow the persisted JSON. */
export type GateReviewJsonValue =
  | null
  | boolean
  | number
  | string
  | readonly GateReviewJsonValue[]
  | { readonly [key: string]: GateReviewJsonValue };

export interface GateReviewDefinitionSnapshot {
  readonly definition: Readonly<Record<string, GateReviewJsonValue>>;
  readonly definitionDigest: string;
}

/** Server-issued authority, separate from any client's evaluation report. */
export interface GateReviewSemanticContext {
  readonly nodeId: string;
  readonly attemptId: string;
  readonly definitions: Readonly<Record<string, GateReviewDefinitionSnapshot>>;
  /** Server-owned current physical gate IDs -> original issued definition keys; one hop only. */
  readonly definitionAliases?: Readonly<Record<string, string>>;
  /** Absent until owned capture binds canonical step output. Spans use half-open UTF-16 code units. */
  readonly target?: {
    readonly kind: 'step_output';
    readonly content: string;
    readonly digest: string;
    /**
     * The call that brought this answer was graded FAIL. Its own verdict may have said PASS: an
     * answer that lacks required sections is graded FAIL whatever the verdict says.
     */
    readonly failed?: true;
  };
}

/**
 * A gate review, keyed by the node it reviews: `ChainSession.reviews[nodeId]` is the one store.
 *
 * `nodeId` is the node whose answer is graded, which is not always the node the run stands on: a
 * phase-guard review grades the step a capture just advanced past, a detached node's review opens
 * against its late report, and a final-step review outlives the walk past the last node.
 */
export interface GateReview {
  /** The node this review grades; also its key in `ChainSession.reviews`. */
  nodeId: string;
  kind: GateReviewKind;
  phase: GateReviewPhase;
  combinedPrompt: string;
  gateIds: string[];
  /**
   * Server-minted structural membership; never accepted from a client verdict.
   * Tool-runner selection may omit a known synthetic id, while gateIds retains the full hold.
   */
  structuralGateIds?: readonly string[];
  prompts: GateReviewPrompt[];
  createdAt: number;
  attemptCount: number;
  maxAttempts: number;
  retryHints?: string[];
  previousResponse?: string;
  /**
   * Extensible metadata. Known keys:
   * - `source`: Origin subsystem (e.g., 'phase-guard-verification', 'gate-enforcement')
   * - `phaseGuardContext`: When phase guards evaluated — `{ allPassed: boolean, phaseCount: number, evaluatedAt: number }`
   * - `failedPhases`: Phase names that failed phase guard checks (phase-guard-sourced reviews only)
   * - `mode`: Phase guard config mode ('enforce' | 'warn')
   */
  metadata?: Record<string, unknown>;
  history?: GateReviewHistoryEntry[];
  /**
   * Ground-truth results for this review's check-tier gates, one per criterion that ran.
   *
   * Absent when the review's gates declare no `shell_verify` / `script_tool` criteria — a review
   * of reminders alone records nothing. Present results outrank any verdict: the processor
   * refuses a PASS while one of these is `passed: false`.
   */
  checkResults?: ReadonlyArray<GateCheckResult>;
  /**
   * Tier per gate id for this review, derived from each gate's `pass_criteria`.
   *
   * Recorded here because the formatting layer has no synchronous reach to gate definitions —
   * `ResponseAssembler` takes no gate provider, and the verdict template it renders must list
   * only check-tier gates under `per_gate`. An id missing from this map is treated as `check`,
   * which is the pre-B4 shape.
   */
  gateTiers?: Readonly<Record<string, PendingGateTier>>;
  /**
   * The captured output a DETACHED node's review grades (row 4.8, R10.3): the late report, or
   * the replacement that superseded it. Its ground-truth checks read this, never the text of the
   * call that answers the review. Absent on a current-step review, whose output is the call's.
   */
  reviewedOutput?: string;
  /** Frozen public definitions and server pins; legacy reviews may predate this authority. */
  semanticContext?: GateReviewSemanticContext;
}

/**
 * The pre-3.1 review shape: a {@link GateReview} whose identity the store resolves on write.
 *
 * @deprecated stamped: (as of 2026-09-23 · flips when row 3.6's exception list is empty) — callers
 * that build a review without `nodeId`/`kind`/`phase` write it through the store's
 * `setPendingGateReview`, which stamps all three; new writers build a {@link GateReview} and call
 * `setReview`.
 */
export type PendingGateReview = Omit<GateReview, 'nodeId' | 'kind' | 'phase'> &
  Partial<Pick<GateReview, 'nodeId' | 'kind' | 'phase'>>;

/**
 * Serializable snapshot of pending shell verification state persisted to chain sessions.
 * Enables bounce-back resume across MCP requests (ephemeral PromptRequestContext loses this state).
 * Mirrors engine-layer PendingShellVerification without importing engine types.
 */
export interface PendingShellVerificationSnapshot {
  gateId: string;
  shellVerify: {
    /** Mirrors `ShellVerifyGate.command`: argv from a gate file, string from `:: verify:`. */
    command: string | string[];
    timeout?: number;
    workingDir?: string;
    preset?: 'fast' | 'full' | 'extended';
    loop?: boolean;
    maxIterations?: number;
  };
  attemptCount: number;
  maxAttempts: number;
  previousResults: Array<{
    passed: boolean;
    exitCode: number;
    stdout: string;
    stderr: string;
    durationMs: number;
    command: string;
    timedOut?: boolean;
  }>;
  originalGoal?: string;
  sourceGateIds?: string[];
  /**
   * The node whose answer this verification checks: the step captured on the call that last
   * saved it. It holds the run open (`nodesHoldingRunOpen`), so a failing verification on the
   * last step keeps the run from completing until a later call passes it. Absent on a snapshot
   * saved before the field existed, or on a call that captured no step: no node, no hold
   * (as of 2026-09-23 · flips when no pre-`nodeId` snapshot can be loaded).
   */
  nodeId?: string;
  /** A cleared structural review's budget follows the answer until this check releases it. */
  structuralRetry?: Pick<GateReview, 'nodeId' | 'attemptCount' | 'maxAttempts' | 'history'>;
  /**
   * An advance past `nodeId` that a verdict or a review's `gate_action` decided while this check
   * held the step, and why (P6.54). The hold moved nothing, so the reason is kept here for the
   * call whose pass releases the step: a skipped review's step is announced `failed`, not
   * `passed`. Absent: the release is the capture's own (`captured`).
   */
  heldAdvance?: {
    nodeId: string;
    reason: 'gate-pass' | 'advisory-fail' | 'informational-fail' | 'gate-skip';
  };
}

/**
 * Framework execution context for prompt processing.
 */
export interface FormatterExecutionContext {
  executionId: string;
  executionType: 'single' | 'chain';
  startTime: number;
  endTime: number;
  frameworkUsed?: string;
  frameworkEnabled: boolean;
  success: boolean;
  stepsExecuted?: number;
  /** Public identifier surfaced to MCP clients */
  chainId?: string;
  /** Internal session handle retained for analytics/logging */
  sessionId?: string;
  chainProgress?: {
    currentStep?: number;
    totalSteps?: number;
    status: 'in_progress' | 'complete';
  };
}

/**
 * Stable node identity for a chain step.
 *
 * Minted once at parse time and frozen for the lifetime of a run: `id` is never recomputed and
 * never renumbered, which is what lets P4 insert or reorder steps without invalidating anything
 * already addressed by node id.
 */
export interface ChainNode {
  id: string;
  promptId: string;
  stepName: string;
  /**
   * Provenance (P4, schema v23). `'inserted'` marks a node the mutation policy added mid-run;
   * `'remainder'` marks one a caller-authored replacement plan contributed (D-8); everything
   * else was in the run when it started.
   *
   * The three values are DISTINCT accounting classes, not shades of one: `'inserted'` counts
   * against the adaptive-insertion cap, `'remainder'` against the remainder cap, and neither
   * count may absorb the other. Widening the union needed no schema bump — the column is
   * `TEXT NOT NULL` with no CHECK and no DDL default (verified 2026-08-30 against
   * `sqlite-engine.ts`'s `chain_run_nodes` DDL), so a new member is a new string, not a
   * migration. `reconstructNodeOrigin` is the one reader that must learn it.
   *
   * OPTIONAL rather than required, and absence means `'planned'`. `ChainNode` is minted at four
   * unrelated sites (`13-session-stage.buildChainNodes`, `ChainSessionStore.resolveCreationNodes`,
   * `run-registry.reconstructSession`, and test helpers), and only the mutation path has an
   * opinion here — a required field would force three call sites to restate the default. The
   * persisted column is NOT NULL: the writer resolves `origin ?? 'planned'`, and reconstruction
   * always sets it explicitly, so a node that has been through storage is never ambiguous.
   */
  origin?: 'planned' | 'inserted' | 'remainder';
  /**
   * The declared unknown id whose blocking discovery caused this node to be inserted, or whose
   * interrupt the accepted remainder answered. Present on `origin: 'inserted'` and
   * `origin: 'remainder'` nodes. Read by the mutation policy's per-unknown-id insertion cap
   * (OQ-P4-5) and by `replaceRemainder`'s per-unknown-id remainder cap, which is why it is
   * carried as data instead of parsed back out of `id`.
   */
  originUnknownId?: string;
  /**
   * The ordinal of the node the run stood on when this remainder was accepted (P6.253, R136).
   * Present on `origin: 'remainder'` nodes only. An `append` places a remainder at the END of the
   * run, so its own ordinal says nothing about when it was added; the per-unknown-id remainder
   * cap compares this stamp to the entry's `discoveredAtStep` instead. An inserted node needs no
   * stamp: it sits right after the node that declared its unknown, so its ordinal is one.
   */
  acceptedAtStep?: number;
  /**
   * Resolved arguments for a node with no parse-time step (row A.5).
   *
   * `parsedCommand.steps` is where a planned step's authoring data lives, and a remainder node
   * has no entry there — `synthesizeStep` builds its step from this node alone. Present on
   * `origin: 'remainder'` nodes whose submission declared arguments, absent everywhere else: a
   * planned node's args are already on its parse step, and a second copy is a fact nothing keeps
   * in step.
   */
  args?: Record<string, unknown>;
  /**
   * Declared context isolation for a node with no parse-time step (row A.5).
   *
   * The same reading as `WorkflowNode.delegated`: a DECLARATION. `synthesizeStep` is what turns
   * it into `ChainStepPrompt.delegated`, the flag the renderer actually reads — stage 06 never
   * sees a synthesized step, because it runs at parse time and is skipped on a blueprint resume.
   */
  delegated?: boolean;
  /**
   * The step's gate ids, for a node with no parse-time step (P6.101, R68).
   *
   * Present on a contributed node whose step declared gates — a remainder or arrow-append naming
   * a chain prompt whose steps carry `inlineGateIds`. A planned node's gates are on its parse
   * step, so a second copy here would be a fact nothing keeps in step. `synthesizeStep` carries
   * them onto the step and gate enhancement walks that step the way it walks a parse-time one.
   */
  inlineGateIds?: string[];
}

/**
 * Chain state, addressed by stable node identity rather than by position.
 *
 * Integer positions are still what the hook projection, the state blob, and the rendering
 * contract emit — but they are *derived* here (`shared/utils/node-order.ts`: `ordinalOf`,
 * `totalOf`, `currentOrdinal`) rather than stored, so a run's identity survives reordering.
 */
export interface ChainState {
  /** Node the run is standing at. `null` means the run advanced past its terminal node. */
  currentNodeId: string | null;
  /** Run order, frozen at creation. P4 mutates this inside the persistence transaction. */
  nodes: ChainNode[];
  lastUpdated: number;
  /** Map of node id -> lifecycle metadata */
  stepStates?: Map<string, StepMetadata>;
}
