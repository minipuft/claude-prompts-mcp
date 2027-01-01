// @lifecycle canonical - Cross-cutting chain session types used by engine/, modules/, and mcp/.
/**
 * Chain Session Types
 *
 * Types for chain session management consumed across architectural layers.
 * Relocated from modules/chains/types.ts to shared/ to respect the dependency
 * direction: shared → engine → modules → mcp.
 *
 * Note: SessionBlueprint.parsedCommand uses ParsedCommandSnapshot (a minimal
 * structural contract) rather than the full engine-layer ParsedCommand type.
 * Engine code should cast to ParsedCommand when full type access is needed.
 */

import { unreportedDetachedNodeIds } from './chain-execution.js';

import type {
  StepMilestone,
  ChainNode,
  ChainRunStatus,
  ChainState,
  GateReview,
  GateReviewPhase,
  PendingGateReview,
  PendingShellVerificationSnapshot,
  RunEndCause,
  RunTelemetry,
  StepMetadata,
  VisibilityItem,
} from './chain-execution.js';
import type { ExecutionModifiers, ExecutionPlan } from './core-config.js';
import type { StateStoreOptions } from './persistence.js';

// Re-export StepMilestone for consumers that previously imported StepState via modules/chains/types.ts
export type { StepMilestone };

// Re-export SEP-1686-aligned execution-lifecycle types so consumers can continue importing
// from chain-session.ts without reaching into chain-execution.ts directly.
export type {
  ChainLifecycleEvent,
  ChainRunStatus,
  EvidenceContract,
  EvidencePayload,
  ExecutionRecord,
  ExecutionStatusBlock,
  GateVerdictSummary,
  InputRequiredReason,
  RunTelemetry,
  StepLifecycle,
  StepSubstate,
  VisibilityItem,
} from './chain-execution.js';

/**
 * The run-level budget declarations that outlive the submission that carried them.
 *
 * A submitted Workflow IR declares five budget fields (`WorkflowBudget`,
 * `modules/workflow-ir/types.ts`). Two of them — `maxNodes` and `maxFanOut` — are answered
 * entirely at validation time from the submission itself and have no reader afterwards, so
 * persisting them would be two write-only fields. These three DO have post-validation consumers,
 * which is why they are the only three here:
 *
 * - `maxInsertions` is read by the P4 adaptive-mutation policy on every LATER request of the run
 *   (each chain step is its own MCP call), so the cap has to survive the call that declared it.
 * - `declaredCostCeiling` is RECORD-ONLY (D4/D6, OQ-P6-3): nothing compares it to anything. It is
 *   kept so a run's declared intent is readable back off the run, not so the server can act on it.
 * - `pauseOnBlocking` is read back per step by the blocking-unknown interrupt (D-2), the same way
 *   `maxInsertions` is — a knob declared once on the first call has to be answerable on the
 *   twentieth.
 *
 * **This interface is the FIRST of four strippers a budget field must pass.** The others are
 * `compileBudget` (IR path), `normalizeChainBudget` (YAML path) and the stage-16 readback. Each
 * projects a named subset, so a field added to `workflowBudgetSchema` alone is silently dropped
 * three times and the readback reads `undefined` forever while typechecking perfectly (measured
 * 2026-08-30, DEV-T0-3). Adding one here means adding it in all four places, with a test per hop.
 *
 * Carried on {@link ParsedCommandSnapshot} rather than on {@link ChainSession} directly: the
 * blueprint is already cloned into the run's residual document and restored on resume, so this
 * needs no column, no `createSession` parameter and no new persistence path.
 */
export interface DeclaredRunBudget {
  /** ENFORCED at runtime — may only NARROW `MAX_INSERTIONS_PER_RUN`, never widen it. */
  maxInsertions?: number;
  /** RECORD-ONLY — never enforced, never compared against a server-side estimate. */
  declaredCostCeiling?: number;
  /**
   * BEHAVIOURAL DIAL (D-2) — `true` makes a blocking unknown hard-pause the run on the synthetic
   * `__unknown_interrupt__` review instead of continuing into the inserted investigation step.
   *
   * Absent means the default, `false`. Unlike `maxInsertions` there is no server value to narrow,
   * so absent and explicit-`false` are the same posture and nothing needs to tell them apart.
   */
  pauseOnBlocking?: boolean;
}

/**
 * Minimal structural contract for parsed commands stored in session blueprints.
 * Covers the fields accessed through blueprint consumers across layers.
 * Engine code should cast to the full ParsedCommand type when needed.
 */
export interface ParsedCommandSnapshot {
  promptId?: string;
  commandType?: 'single' | 'chain';
  chainId?: string;
  convertedPrompt?: {
    id?: string;
    name?: string;
    description?: string;
    category?: string;
  };
  steps?: Array<{
    /**
     * Stable node identity for this parse-time step — the SAME id space as {@link ChainNode.id}
     * and `GateSpecification.target_step_id`, minted once at parse time and frozen for the run.
     *
     * Declared here (P6 Tier 2, closing P4-F2) because the value was already travelling: the
     * blueprint clone is `JSON.parse(JSON.stringify(...))`, so a `ChainStepPrompt.nodeId` survived
     * into this slot by serialization accident while the type denied it existed. A field that is
     * present but undeclared is reachable only by cast, and a cast is how a structural narrowing
     * hides — so every consumer that wanted to address the blueprint by identity indexed it by
     * array position instead, which is exactly the drift P4 mutation introduces (P6-F1).
     *
     * `undefined` means "this step carries no node identity" — a legacy chain addressed by
     * ordinal (P3 D10 keeps `nodeId` optional on `ChainStepPrompt`). It is NOT the same as a
     * resolved-but-absent target, which the node-addressing readers spell `null`; see
     * `GateEnhancementService.filterGatesForTarget` for the canonical statement of that split.
     * Do not introduce a third state here.
     */
    nodeId?: string;
    /** The step is handed to a worker, so its answer must end with the worker's block. */
    delegated?: boolean;
    inlineGateIds?: string[];
    args?: Record<string, unknown>;
    /** Additive only (P5 Tier 1) — no consumer reads this yet. */
    visibility?: { withhold?: VisibilityItem[]; expose?: VisibilityItem[] };
  }>;
  inlineGateIds?: string[];
  namedInlineGates?: unknown[];
  modifiers?: ExecutionModifiers;
  promptArgs?: Record<string, unknown>;
  /**
   * Run-level budget declared by a submitted Workflow IR (P6 Tier 5). Absent on every other
   * submission path — a `>>chain` and a symbolic chain declare no budget, and absence means
   * "server defaults", never "zero".
   */
  budget?: DeclaredRunBudget;
}

export type ChainSessionLifecycle = 'dormant' | 'canonical';

/**
 * Which half of the one remainder mechanism a submission is asking for (OQ-A1).
 *
 * `'replace'` is the answer to a blocking unknown that invalidated the plan's SHAPE — every node
 * strictly after the current one goes. `'append'` extends the plan without disturbing it, and is
 * the shape a leading-`-->` command string parses into, so both spellings meet at one store call.
 */
export type RemainderMode = 'replace' | 'append';

/**
 * One node of a caller-authored remainder, reduced to what the STORE needs.
 *
 * Deliberately not `WorkflowNode`: the IR node carries mapping, gate, framework and visibility
 * declarations that belong to the compile path, and `shared/` may not reach into `modules/` for
 * a value. The caller (row 2.3) validates a submission against the IR schemas and projects the
 * accepted nodes onto this shape; the store's job is identity, ordering and provenance.
 *
 * WHAT THIS SHAPE CARRIES IS A CLOSED DECISION, not an accident of what was needed first
 * (row A.5). A remainder node has NO parse-time counterpart in `parsedCommand.steps`, so the
 * renderer synthesizes its step from the NODE alone (`operators/node-step-projection.ts`
 * `synthesizeStep`). Every field the node does not carry is therefore a field the run can never
 * see, however well-formed the submission was — which is why `RemainderProcessor` REFUSES the
 * IR-node fields absent here instead of accepting and dropping them, and why
 * `remainder-node-fields.test.ts` fails when a new IR node field is neither carried nor refused.
 */
export interface RemainderNodeSpec {
  readonly promptId: string;
  readonly stepName: string;
  /**
   * The id the caller declared, when it declared one. Honoured when free; otherwise a
   * collision-suffixed id is minted from it, because a remainder may never rename a node the run
   * already carries — gate targets, execution records and `executionOrder` address nodes by id.
   */
  readonly id?: string;
  /**
   * Resolved arguments for the step (row A.5).
   *
   * Carried rather than refused because the append spelling already parses `key="value"` pairs
   * to satisfy `validateWorkflowIR`'s required-argument check — refusing them would refuse
   * appends of every prompt with a required argument. Before A.5 they satisfied that check and
   * were then dropped, so an appended step rendered with no arguments at all.
   */
  readonly args?: Record<string, unknown>;
  /**
   * Declared context isolation — the `==>` operator's declaration (row A.5).
   *
   * The DECLARATION, exactly as `WorkflowNode.delegated` is: the runtime flag on a rendered step
   * still has its own producer (stage 06 for parse-time steps, `synthesizeStep` for these).
   */
  readonly delegated?: boolean;
  /**
   * The step's gate ids (P6.101, R68): what a chain prompt's step declares, or what the node
   * itself declared. Carried onto the node, persisted in `chain_run_nodes.inline_gate_ids`, and
   * walked by gate enhancement on the step `synthesizeStep` builds.
   */
  readonly inlineGateIds?: readonly string[];
}

/**
 * Named refusal causes for {@link ChainSessionStore.replaceRemainder}.
 *
 * Same posture as `NoSkipReason` (`shared/utils/skip-sentences.ts`): every refusal is its own branch so a caller (and a
 * test) can tell "the run is over" from "the cap is spent" from "that node is already running".
 * A single boolean would collapse four different client-facing answers into one unobservable
 * outcome — and this method's refusals ARE client-facing, since row 2.2 requires a refusal to
 * name its reason back to the submitter.
 *
 * - `session-unknown`      — no such run in this process.
 * - `run-terminal`         — the run has finished, or has advanced past its terminal node, so
 *                            there is no "after the current node" to write into. One reason
 *                            rather than two: both mean the same thing to a caller, and neither
 *                            is recoverable by re-submitting.
 * - `empty-remainder`      — the submission carried no nodes. Distinguished from a successful
 *                            no-op because "replace the remainder with nothing" is a request to
 *                            truncate the run, which this method does not perform.
 * - `cap-reached`          — this unknown id already spent its one remainder since its current
 *                            discovery (R133: a re-open is a new declaration), or the run has
 *                            spent its per-run ceiling.
 * - `node-already-started` — a node in the range `'replace'` would remove has already been
 *                            rendered to the client and cannot be un-shown (the OQ-P4-2
 *                            boundary `markNodeSkipped` draws, applied to a range).
 */
export type RemainderRejectionReason =
  'session-unknown' | 'run-terminal' | 'empty-remainder' | 'cap-reached' | 'node-already-started';

/** The outcome of a remainder submission: the nodes that landed, or a named refusal. */
export type RemainderOutcome =
  | {
      readonly kind: 'applied';
      readonly mode: RemainderMode;
      /** The nodes as they entered the run — minted ids, `origin` and `originUnknownId` set. */
      readonly nodes: readonly ChainNode[];
    }
  | {
      readonly kind: 'rejected';
      readonly reason: RemainderRejectionReason;
    };

/**
 * A single typed observation a chain step declares about a run-scoped unknown.
 * `unknown_discovered` opens a ledger entry; `unknown_resolved` closes one.
 */
export interface UnknownObservation {
  type: 'unknown_discovered' | 'unknown_resolved';
  /** Stable kebab-case slug identifying the unknown within the run. */
  id: string;
  statement: string;
  /** Required iff type === 'unknown_resolved'. */
  resolution?: 'answered' | 'irrelevant';
  /** Discovered-only. Defaults to false. */
  blocking?: boolean;
  /**
   * Discovered-only. Stable node id (kebab-case or `nK`) of the downstream step the P4
   * mutation policy skips if this unknown later resolves `irrelevant`. Snake_case here
   * (not `targetStepId`) because this interface is the exact runtime shape the Zod
   * `unknownDiscoveredSchema` parse produces — there is no field-renaming layer between the
   * MCP request and this type, matching the precedent already set by the sibling
   * `GateSpecification['target_step_id']` union member in `execution.ts`.
   */
  target_step_id?: string;
}

/** A ledger row tracking one unknown's lifecycle across a chain run. */
export interface UnknownLedgerEntry {
  id: string;
  statement: string;
  state: 'active' | 'resolved';
  resolution?: 'answered' | 'irrelevant';
  resolutionStatement?: string;
  blocking: boolean;
  discoveredAtStep: number;
  resolvedAtStep?: number;
  /**
   * Carried from `UnknownObservation.target_step_id` at discovery time (camelCase here,
   * matching this interface's existing `discoveredAtStep`/`resolvedAtStep` convention rather
   * than the wire's snake_case). Present only when the discovering observation named one;
   * still readable at resolution time, which is the point — the mutation policy consults it
   * when an `unknown_resolved` observation carries `resolution: 'irrelevant'`.
   */
  targetStepId?: string;
}

export interface SessionBlueprint {
  parsedCommand: ParsedCommandSnapshot;
  executionPlan: ExecutionPlan;
  gateInstructions?: string;
}

/** SQL storage namespace and resolved caller continuity are separate, exact identity axes. */
export interface ExactControlScope {
  /** The explicit owner organization, or null when none was given; never a workspace. */
  readonly organizationId: string | null;
  readonly workspaceId: string | null;
  readonly continuityScopeId: string;
}

/** Detached durable view; inspecting it neither repairs nor promotes the held local session. */
export interface ConversationControlInspection {
  readonly ownerPid: string;
  readonly scope: ExactControlScope;
  readonly session: Readonly<Omit<ChainSession, 'handoffToken'>>;
}

export interface ConversationPause {
  readonly kind: 'conversation';
  readonly nodeId: string | null;
  readonly pausedAt: number;
}

export type ConversationControlReadDecision<T> = { kind: 'write' } | { kind: 'read'; value: T };

export type ConversationControlResult =
  | {
      outcome: 'paused' | 'already-paused';
      inspection: ConversationControlInspection;
      token: string;
    }
  | { outcome: 'resumed'; inspection: ConversationControlInspection }
  | {
      outcome: 'refused';
      sessionId: string;
      chainId: string | null;
      scope: ExactControlScope;
      /** `busy`: work on the run had not settled when the control arrived; retry, nothing changed. */
      reason:
        | 'unknown-session'
        | 'scope-mismatch'
        | 'ownership-lost'
        | 'run-terminal'
        | 'recovery-credential-missing'
        | 'busy';
      inspection: ConversationControlInspection | null;
    };

/** Why the store's operation admission refused a workflow mutation before it changed anything. */
export type RunOperationRefusalReason = 'conversation-paused' | 'control-in-progress';

/**
 * A workflow mutation the store refused before mutating (T1.4). `conversation-paused` waits for an
 * explicit resume or abort; `control-in-progress` is retryable once the pause, resume or paused
 * mint holding the run settles. Abort is never refused this way.
 */
export class RunOperationRefusedError extends Error {
  readonly sessionId: string;
  readonly reason: RunOperationRefusalReason;
  readonly retryable: boolean;

  constructor(sessionId: string, reason: RunOperationRefusalReason) {
    super(
      reason === 'conversation-paused'
        ? `Run ${sessionId} is paused for conversation: resume it explicitly or abort it before any workflow change.`
        : `Run ${sessionId} has a workflow control in progress: retry once it settles.`
    );
    this.name = 'RunOperationRefusedError';
    this.sessionId = sessionId;
    this.reason = reason;
    this.retryable = reason === 'control-in-progress';
  }
}

/** The node ids one `replace` remainder removed from the run, and the ids it put in their place. */
export interface StepReplacement {
  readonly removed: readonly string[];
  readonly added: readonly string[];
  /** What each removed step was. Absent on a run stored before the field existed. */
  readonly steps?: readonly RemovedStep[];
}

/**
 * A step a `replace` took out of the run's node list, kept because the run's history still counts
 * it (`run-plan-tally.ts`) and names it.
 */
export interface RemovedStep extends Pick<
  ChainNode,
  'id' | 'promptId' | 'origin' | 'originUnknownId'
> {
  /** The position it held when it was removed. */
  readonly stepNumber: number;
  /** It was already skipped as irrelevant, so its record was written then. */
  readonly skipped?: true;
}

/** One step's answer as the run keeps it. `ordinal` is the position the step held when stored. */
export interface StoredStepAnswer {
  readonly content: string;
  readonly ordinal: number;
  readonly isPlaceholder: boolean;
  readonly outputMapping?: Record<string, string>;
}

export interface ChainSession {
  conversationPause?: ConversationPause;
  sessionId: string;
  chainId: string;
  state: ChainState;
  /** Node ids in the order they were advanced past. Length = steps actually executed. */
  executionOrder: string[];
  startTime: number;
  lastActivity: number;
  originalArgs: Record<string, unknown>;
  /** Each step's stored answer, by node id. Saved with the run, so whoever holds it can quote it. */
  stepAnswers?: Record<string, StoredStepAnswer>;
  /** Continuity scope ID for tenant isolation. Sessions with matching scope are visible to each other. */
  continuityScopeId?: string;
  /**
   * Every open gate review of the run, keyed by the node it grades — the one review store, and
   * the only review field the residual document persists. Absent when no review is open.
   *
   * A detached (`await: run`) node's review (`kind: 'detached'`, row 4.8) opens against its LATE
   * report, when the run already stands elsewhere. The store keeps one review per node and never
   * lets one node's review displace another's (`ChainSessionService.setReview`), so a review of a
   * node the run has left can stand beside the current node's. Any open review holds the run open
   * (`nodesHoldingRunOpen`).
   */
  reviews?: Record<string, GateReview>;
  /**
   * Recorded gate id to the id the owning process registered it under, for each named gate a
   * claim could not restore under its recorded id because that process held it for another run
   * (R60, R69). Persisted with the run, so a later claimer composes onto it: the open reviews name
   * these ids. The blueprint keeps the recorded ids. Absent when every gate kept its recorded id.
   */
  gateRemap?: Record<string, string>;
  /** Each `replace` remainder the run took, in order: whatever was bound to a removed step reads it. */
  replacedSteps?: StepReplacement[];
  /** Pending shell verification state for bounce-back resume across MCP requests. */
  pendingShellVerification?: PendingShellVerificationSnapshot;
  blueprint?: SessionBlueprint;
  lifecycle?: ChainSessionLifecycle;
  /**
   * Single-use handoff token (2A). Minted by the owning server on
   * `prompt_engine(chain_id, handoff:true)`, stored on the run row, and nulled when another
   * session claims the run. Present only between mint and claim.
   */
  handoffToken?: string;
  /**
   * SEP-1686-aligned run-level status. Sticky on terminal values
   * ('completed' | 'failed' | 'cancelled') — once set, transitions are refused.
   * `createSession` sets 'working' and a load reads `chain_runs.run_status` (NOT NULL), so every
   * run carries one: there is no fourth, unset phase to default. Whether the run has FINISHED is
   * not this field alone — {@link isRunComplete} decides that.
   */
  runStatus: ChainRunStatus;
  /** Timestamp set when runStatus transitions to 'completed' (or other terminal). */
  runCompletedAt?: number;
  /** Run-scoped unknowns ledger, populated via applyUnknownObservations. */
  unknownsLedger?: UnknownLedgerEntry[];
  /**
   * Cumulative count of gate verdict submissions this run, incremented in
   * recordGateReviewOutcome. Distinct from a review's `attemptCount`, which is
   * destroyed whenever the review clears on PASS and so cannot answer
   * "how many across the whole run".
   */
  gatesFiredCount?: number;
  /** Cumulative count of the subset of those submissions whose verdict was FAIL. */
  gateRetriesCount?: number;
}

/** Terminal run-status values — sticky once entered. */
const TERMINAL_RUN_STATUSES: readonly ChainRunStatus[] = [
  'completed',
  'failed',
  'cancelled',
] as const;

export const isTerminalRunStatus = (status: ChainRunStatus): boolean =>
  (TERMINAL_RUN_STATUSES as readonly string[]).includes(status);

/** True while a nonterminal run holds a conversation pause: only an explicit resume or abort ends it. */
export function isConversationPaused(
  session: Pick<ChainSession, 'conversationPause' | 'runStatus'> | undefined
): boolean {
  return session?.conversationPause !== undefined && !isTerminalRunStatus(session.runStatus);
}

/**
 * True when a run has finished: its status is terminal, or it has advanced past its last node
 * (`currentNodeId === null`) and nothing holds it open ({@link isRunHeldOpen}).
 *
 * Identity-based on purpose. The ordinal comparison this replaces (`currentStep >= totalSteps`)
 * reports a run *standing on* its final step as finished — the completion lie that made a
 * banner-obeying client abandon a run that still owed one gate verdict. `runStatus` is latched by
 * the pipeline's one completion point (after the stage loop, once the call is graded), so
 * `currentNodeId === null` with no hold is the same fact read earlier in that call, and covers a
 * session loaded from a pre-latch blob. An open review holds the run through
 * {@link nodesHoldingRunOpen}, the one derivation — no second review clause here.
 */
export const isRunComplete = (session: RunHoldFacts & { runStatus: ChainRunStatus }): boolean =>
  isTerminalRunStatus(session.runStatus) ||
  (session.state.currentNodeId === null && !isRunHeldOpen(session));

/** What a run is right now, as every list and status of it says (one derivation). */
export type RunStanding =
  'active' | 'awaiting-review' | 'check-failed' | 'awaiting-worker' | 'paused' | ChainRunStatusEnd;

type ChainRunStatusEnd = 'completed' | 'cancelled' | 'failed';

const RUN_STANDING_LABELS: Readonly<Record<RunStanding, string>> = {
  active: '🟢 Active',
  'awaiting-review': '⚠️ Awaiting Review',
  'check-failed': '⚠️ Held: shell check not passed',
  'awaiting-worker': '⏳ Waiting on a detached step',
  paused: '⏸️ Paused',
  completed: '✅ Completed',
  cancelled: '🚫 Cancelled',
  failed: '❌ Failed',
};

export const formatRunStanding = (standing: RunStanding): string => RUN_STANDING_LABELS[standing];

/** A run that accepts no further step: listed because its state is retained, never as live. */
export const isEndedStanding = (standing: RunStanding): boolean =>
  standing === 'completed' || standing === 'cancelled' || standing === 'failed';

/**
 * Read a run's standing off its header: the terminal status first, then what holds it. PURE.
 * A shell check is reported only once it has run on the step it names: a passed check is re-armed
 * on the next step before that step has an answer (R32), which holds nothing yet.
 */
export function runStandingOf(
  run: RunHoldFacts &
    Pick<ChainSession, 'conversationPause' | 'runStatus' | 'pendingShellVerification'>
): RunStanding {
  const { runStatus } = run;
  if (runStatus === 'completed' || runStatus === 'cancelled' || runStatus === 'failed') {
    return runStatus;
  }
  if (isConversationPaused(run)) return 'paused';
  if (isRunComplete(run)) return 'completed';
  const check = run.pendingShellVerification;
  // A check that names a step grades that step's answer and has not passed it; `retry` resets the
  // attempts and keeps the name. One only armed for a later answer names none.
  if (check?.nodeId !== undefined) return 'check-failed';
  if (Object.keys(run.reviews ?? {}).length > 0) return 'awaiting-review';
  return isRunHeldOpen(run) ? 'awaiting-worker' : 'active';
}

/**
 * True when a call carrying request gates and no verdict joins `review` (R173): a step's gate
 * review awaiting a verdict, so the next verdict grades what joined. The run-step view reads it to
 * accept such a gate on the reviewed node and `GateEnforcementAuthority.joinSentGates` to join it,
 * so the acceptance and the join cannot disagree. PURE.
 */
export const acceptsVerdictlessJoin = (review: GateReview | undefined): boolean =>
  review?.kind === 'gate' && review.phase === 'awaiting-verdict';

/**
 * True when a run has walked past its last node but may not complete yet: a detached
 * (`await: run`) node it spawned has not reported (Tier 4), or a review of one of its nodes is
 * still open. Such a run is NOT complete — its status stays non-terminal, and a resume reaches it
 * to deliver the owed result or verdict (or run abort). PURE; {@link nodesHoldingRunOpen} is the
 * one derivation.
 */
export const isRunHeldOpen = (run: RunHoldFacts): boolean =>
  run.state.currentNodeId === null && nodesHoldingRunOpen(run).length > 0;

/** What {@link nodesHoldingRunOpen} reads off a run. */
export interface RunHoldFacts {
  readonly state: {
    readonly currentNodeId: string | null;
    readonly nodes?: readonly Pick<ChainNode, 'id'>[];
    readonly stepStates?: ReadonlyMap<string, StepMetadata>;
  };
  readonly reviews?: Readonly<Record<string, unknown>>;
  readonly pendingShellVerification?: { readonly nodeId?: string };
}

/**
 * The nodes a run may not complete without: every detached node still owed its result
 * (`unreportedDetachedNodeIds`), and every node with an open review of any kind — a detached
 * node's late-report review (row 4.8), a step's gate review, or the phase guard's structural
 * review of the final answer (P4.157, which opens AFTER the capture walked the run past its last
 * node), and the node of a pending shell verification — a failing `verify` on the last step
 * holds the run until a later call passes it (R15; a snapshot with no `nodeId` holds nothing).
 * The one derivation the completion guard, `isRunComplete` and the held-run render read. PURE.
 */
export function nodesHoldingRunOpen(run: RunHoldFacts): string[] {
  const owed = unreportedDetachedNodeIds(run.state.nodes ?? [], run.state.stepStates);
  const held = [...owed, ...Object.keys(run.reviews ?? {}).filter((id) => !owed.includes(id))];
  const verifying = run.pendingShellVerification?.nodeId;
  return verifying === undefined || held.includes(verifying) ? held : [...held, verifying];
}

/** Selects a detached node's review (row 4.8): a slot addresses detached reviews only. */
export interface ReviewSlot {
  readonly nodeId: string;
}

/**
 * The phase a review written in the pre-3.1 shape stands in: its own `phase` when it carries one,
 * else the `metadata.phase` a detached review persisted before `phase` existed (row 4.8, reached
 * only by `run-registry`'s legacy load — no writer sets that key any more), else `exhausted` once
 * its attempts are spent, else awaiting a verdict. PURE.
 */
function deriveReviewPhase(review: PendingGateReview): GateReviewPhase {
  if (review.phase !== undefined) return review.phase;
  const recorded = review.metadata?.['phase'];
  if (
    recorded === 'awaiting-verdict' ||
    recorded === 'awaiting-replacement' ||
    recorded === 'exhausted'
  ) {
    return recorded;
  }
  return review.attemptCount >= review.maxAttempts ? 'exhausted' : 'awaiting-verdict';
}

/**
 * The node a review written in the pre-3.1 shape grades: its own `nodeId`, else the `nodeId` its
 * metadata records (the phase guard's graded step), else the node the run stands on, else the
 * node it last left (a final-step review, after the walk past the last node). PURE.
 */
function resolveReviewedNodeId(
  review: PendingGateReview,
  run: {
    readonly state: { readonly currentNodeId: string | null };
    readonly executionOrder: readonly string[];
  }
): string | undefined {
  const recorded = review.metadata?.['nodeId'];
  return (
    review.nodeId ??
    (typeof recorded === 'string' && recorded.length > 0 ? recorded : undefined) ??
    run.state.currentNodeId ??
    run.executionOrder[run.executionOrder.length - 1]
  );
}

/**
 * Stamp a review written in the pre-3.1 shape with its identity and phase. `slot` names a
 * detached node's review; without one the review is the current step's, `structural` when the
 * phase guard opened it and `gate` otherwise — a kind already on the review is kept, so a gate
 * review a structural finding joined stays `gate`. PURE.
 *
 * @throws when no node can be resolved (a run that stands nowhere and never advanced), or when a
 *   review stamped `detached` is written to the current-step slot.
 */
export function stampLegacyReview(
  review: PendingGateReview,
  run: {
    readonly state: { readonly currentNodeId: string | null };
    readonly executionOrder: readonly string[];
  },
  slot?: ReviewSlot
): GateReview {
  if (slot !== undefined) {
    return { ...review, nodeId: slot.nodeId, kind: 'detached', phase: deriveReviewPhase(review) };
  }
  if (review.kind === 'detached') {
    throw new Error(`A detached review of '${review.nodeId}' was written without its node slot`);
  }
  const nodeId = resolveReviewedNodeId(review, run);
  if (nodeId === undefined) {
    throw new Error('A gate review was written to a run that has no node to key it by');
  }
  const kind =
    review.kind ??
    (review.metadata?.['source'] === 'phase-guard-verification' ? 'structural' : 'gate');
  return { ...review, nodeId, kind, phase: deriveReviewPhase(review) };
}

/** What the run's gate counters read off a verdict. */
export interface GateReviewOutcomeUpdate {
  verdict: 'PASS' | 'FAIL';
}

export interface ChainSessionSummary {
  sessionId: string;
  chainId: string;
  /** 1-based, never above `totalSteps`: a run past its last step reads as on the last one. */
  currentStep: number;
  totalSteps: number;
  standing: RunStanding;
  pendingReview: boolean;
  lastActivity: number;
  startTime: number;
  promptName?: string;
  promptId?: string;
}

// Chain runs persist as `chain_runs` + `chain_run_nodes` rows. `ChainRunRegistry.load/save`
// exchange `ChainSession` directly, so no persisted-shape type sits between the store and
// storage — the columns and the residual document ARE the persisted shape.

export interface ChainSessionLookupOptions extends StateStoreOptions {
  includeDormant?: boolean;
  /**
   * Default true: a dormant run found is promoted to canonical, as an explicit resume. False
   * reads it as it stands, for a control that names a run without resuming it.
   */
  promoteDormant?: boolean;
}

/**
 * Outcome of claiming a handed-off run (plan 2A). The registry owns transfer, unknown-token,
 * launch-storage, request-continuity and `no-blueprint` refusals before transferring ownership.
 * The store adds `chain-id-held` before transfer when this server already runs a different run
 * under the claimed chain id (R62: a `chain_id` must name one run).
 */
export type ChainHandoffClaimResult =
  | { status: 'claimed'; session: ChainSession }
  | { status: 'unknown-token' }
  | { status: 'workspace-mismatch'; rowWorkspaceId: string; claimantWorkspaceId: string }
  | {
      status: 'request-continuity-mismatch';
      runContinuityScopeId: string | undefined;
      requestContinuityScopeId: string;
    }
  | { status: 'no-blueprint'; chainId: string }
  | { status: 'chain-id-held'; chainId: string };

/** Immutable projection of a terminal transition that has already persisted. */
export interface RunTerminalFact {
  readonly chainId: string;
  readonly status: 'completed' | 'failed' | 'cancelled';
  readonly completedAt: number;
  readonly promptId?: string;
  /** Set on `cancelled`. */
  readonly endedBy?: RunEndCause;
  readonly telemetry: Readonly<RunTelemetry>;
  readonly scope?: Readonly<StateStoreOptions>;
}

export type RunEndedCallback = (sessionId: string, terminal?: RunTerminalFact) => void;

/**
 * Every workflow mutator below throws {@link RunOperationRefusedError} before changing a run that is
 * conversation-paused or held by an in-flight control; `cancelChain` (abort) is never refused, and
 * `completeHeldRun` reads a pause as a hold.
 */
export interface ChainSessionService {
  /**
   * Create a run.
   *
   * `totalSteps` remains the cardinality of the run; `options.nodes` supplies the run's frozen
   * identity list. Callers that have parsed steps pass `nodes` (ids minted at parse time);
   * callers that only know a count get `mintSequentialIds(totalSteps)` synthesized for them, so
   * the legacy call shape keeps working.
   *
   * `chainId` is provisional: the store reserves the run number across every server on the
   * database (R62) and may create the run under a later one, so read it off the returned session.
   */
  createSession(
    sessionId: string,
    chainId: string,
    totalSteps: number,
    originalArgs?: Record<string, unknown>,
    options?: StateStoreOptions & { blueprint?: SessionBlueprint; nodes?: ChainNode[] }
  ): Promise<ChainSession>;
  getSession(sessionId: string, scope?: StateStoreOptions): ChainSession | undefined;
  /** A run's stored scope: this store's storage namespace plus the resolved continuity. */
  getConversationControlScope(resolvedCallerContinuity: string): ExactControlScope;
  hasActiveSession(sessionId: string): boolean;
  getSessionByChainIdentifier(
    chainId: string,
    options?: ChainSessionLookupOptions
  ): ChainSession | undefined;
  getRunHistory(baseChainId: string): string[];
  getChainContext(sessionId: string, scope?: StateStoreOptions): Record<string, unknown>;
  /**
   * Pure read projection of the run's record-only complexity facts. Returns undefined
   * when the session is not found (mirrors getSession). Performs no scoring — see
   * {@link RunTelemetry}.
   */
  getRunTelemetry(sessionId: string, scope?: StateStoreOptions): RunTelemetry | undefined;
  getSessionBlueprint(sessionId: string, scope?: StateStoreOptions): SessionBlueprint | undefined;
  getInlineGateIds(sessionId: string, scope?: StateStoreOptions): string[] | undefined;
  /**
   * Adopt the gate ids this process registered for a restored run in place of the ids its
   * blueprint recorded (R60 amended): `remap` is recorded id to registered id, and a recorded id
   * it leaves out registered under itself. It composes onto the map an earlier claimer persisted
   * on the run (`gateRemap`, R69), so an open review naming that claimer's id is rewritten to this
   * process's id too. Every read of the recorded inline gate ids resolves through the run's map.
   * The blueprint is untouched.
   */
  remapRunGates(sessionId: string, remap: ReadonlyMap<string, string>): Promise<void>;
  /**
   * Store `review` at `reviews[review.nodeId]`, replacing only that node's review: one review per
   * node, and every other node's review stays open.
   */
  setReview(sessionId: string, review: GateReview): Promise<void>;
  /** The review of `nodeId`, whatever its kind — a copy; there is no review read without a node. */
  getReview(sessionId: string, nodeId: string): GateReview | undefined;
  /** Remove the review of `nodeId`, whatever its kind; every other node's review stays open. */
  clearReview(sessionId: string, nodeId: string): Promise<void>;
  /**
   * `slot` selects a detached node's review (row 4.8); absent, the current-step slot.
   *
   * @deprecated stamped: (as of 2026-09-23 · flips when `setPendingGateReview` has no `src`
   * caller; stages 16, 19 and 20 still write through it) — stamps the review's identity (`stampLegacyReview`) and delegates to {@link setReview}.
   */
  setPendingGateReview(
    sessionId: string,
    review: PendingGateReview,
    slot?: ReviewSlot
  ): Promise<void>;
  /** Remove the detached review `slot` names; a slot naming any other kind removes nothing. */
  clearPendingGateReview(sessionId: string, slot: ReviewSlot): Promise<void>;
  setPendingShellVerification(
    sessionId: string,
    state: PendingShellVerificationSnapshot
  ): Promise<void>;
  getPendingShellVerification(sessionId: string): PendingShellVerificationSnapshot | undefined;
  clearPendingShellVerification(sessionId: string): Promise<void>;
  /** Count one verdict in the run's gate counters; the review it answered is not touched. */
  recordGateReviewOutcome(sessionId: string, outcome: GateReviewOutcomeUpdate): Promise<void>;
  /** `endedBy` is required, so a new caller says why it removes a run. */
  clearSession(
    sessionId: string,
    scope: StateStoreOptions | undefined,
    endedBy: RunEndCause
  ): Promise<boolean>;
  clearSessionsForChain(chainId: string, scope?: StateStoreOptions): Promise<void>;
  listActiveSessions(limit?: number, scope?: StateStoreOptions): ChainSessionSummary[];
  updateSessionState(
    sessionId: string,
    nodeId: string,
    stepResult: string,
    metadata?: Record<string, unknown>
  ): Promise<boolean>;
  setStepState(
    sessionId: string,
    nodeId: string,
    milestone: StepMilestone,
    isPlaceholder?: boolean,
    declaredSections?: readonly string[]
  ): boolean;
  /**
   * Record what a render declared to the model for `nodeId`, leaving the node's lifecycle where it
   * stands. A node with no record yet is marked `rendered`, since a render is what is recorded.
   */
  recordStepDeclaration(
    sessionId: string,
    nodeId: string,
    declaredSections: readonly string[]
  ): boolean;
  getStepState(sessionId: string, nodeId: string): StepMetadata | undefined;
  isStepComplete(sessionId: string, nodeId: string): boolean;
  /**
   * Mark a detached (`await: run`) node spawned — its brief was rendered. Idempotent; persisted.
   * The one way a node enters the detached lifecycle the completion guard reads (Tier 4).
   */
  markNodeSpawned(sessionId: string, nodeId: string): Promise<boolean>;
  /**
   * Ask for `completed` on a run standing past its last node — the pipeline's one completion
   * point (after the stage loop; stage 16 also asks on a late-report call whose reply names the
   * outcome). `advanceStep` never
   * completes a run. `transitionRunStatus` still decides; false while anything holds the run.
   */
  completeHeldRun(sessionId: string): Promise<boolean>;
  /**
   * Transition the run-level lifecycle status. Refuses transitions out of terminal
   * states (completed/failed/cancelled). Returns true on accepted transition,
   * false on rejection (terminal-stickiness violation or session not found).
   */
  transitionRunStatus(
    sessionId: string,
    target: ChainRunStatus,
    scope?: StateStoreOptions
  ): Promise<boolean>;
  /**
   * Cancel a chain session. Idempotent: already-cancelled sessions return true.
   * Sets runStatus to 'cancelled' and propagates cancellation to non-terminal
   * step states. Returns false only if session is not found or is in a terminal
   * non-cancelled state (completed/failed).
   */
  cancelChain(sessionId: string, scope?: StateStoreOptions): Promise<boolean>;
  /**
   * Mint a single-use handoff token for a live run (plan 2A). Minting again rotates it.
   * Undefined for an unknown, out-of-scope, or terminal run.
   */
  mintHandoffToken(
    sessionId: string,
    scope?: StateStoreOptions
  ): Promise<{ token: string; chainId: string; sessionId: string } | undefined>;
  /** Claim a run minted elsewhere and load it here; every refusal names its reason (plan 2A). */
  claimHandoff(token: string, requestScope?: StateStoreOptions): Promise<ChainHandoffClaimResult>;
  completeStep(
    sessionId: string,
    nodeId: string,
    options?: { preservePlaceholder?: boolean; metadata?: Record<string, unknown> }
  ): Promise<boolean>;
  /**
   * Advance past `nodeId` after gate validation passes.
   *
   * Returns the node the run now stands at plus its derived ordinal, or `false` when the
   * session does not exist. `nodeId: null` in the result means the run advanced past its
   * terminal node; its `ordinal` is then `totalSteps + 1`, the sentinel the position-keyed
   * arithmetic produced.
   *
   * A `nodeId` that is absent from the run (including the empty string, which callers use when
   * they cannot resolve one) is treated as already-passed: the run is left untouched and its
   * current position is returned.
   *
   * Callers MUST use the returned ordinal to sync pipeline context:
   *   const advanced = await mgr.advanceStep(id, nodeId);
   *   if (advanced !== false) sessionContext.currentStep = advanced.ordinal;
   *
   * Should be called ONLY when:
   * - Gate review passes (PASS verdict)
   * - No gates are configured for this step
   * - Enforcement mode is advisory/informational (non-blocking)
   */
  advanceStep(
    sessionId: string,
    nodeId: string
  ): Promise<{ nodeId: string | null; ordinal: number } | false>;
  /**
   * Insert a node immediately after `afterNodeId` (P4 adaptive mutation).
   *
   * Resolves to the minted node, or `null` when the insertion was refused — the session is
   * unknown, the run is terminal, `afterNodeId` is not in the run, or `afterNodeId` sits behind
   * the node the run is standing at (the new node would never be reached). Existing node ids are
   * never renumbered, so anything already addressed by id survives the insertion.
   *
   * `origin` defaults to `'inserted'`; `unknownId` is persisted so the per-unknown-id insertion
   * cap can be recomputed from rows after a cold load.
   */
  insertNodeAfter(
    sessionId: string,
    afterNodeId: string,
    spec: {
      stepName: string;
      promptId: string;
      origin?: 'planned' | 'inserted';
      unknownId?: string;
    }
  ): Promise<ChainNode | null>;
  /**
   * Apply a caller-authored remainder to the run's plan (OQ-3 / OQ-A1).
   *
   * `mode: 'replace'` swaps every node STRICTLY after the current one for `nodes`;
   * `mode: 'append'` leaves the existing remainder alone and adds `nodes` after it. Both
   * spellings of an append — the structured `remainder: {mode:'append'}` parameter and a
   * leading-`-->` command string — take this one method (OQ-A1: one mechanism, two spellings),
   * so validation, caps and recorded provenance cannot diverge between them.
   *
   * Atomic and awaited: the in-memory node list and the persisted rows move together inside one
   * transaction, and a persistence failure THROWS rather than reporting success (the state
   * mutation contract in `architecture.md` — validate, mutate, await persist, only then report).
   * A REFUSAL is not a failure and does not throw: it comes back as
   * `{kind:'rejected', reason}` with a named {@link RemainderRejectionReason}, the same
   * observable-rejection vocabulary `NoSkipReason` uses, because "the cap is spent" and
   * "the database is down" are different facts and a caller answers them differently.
   *
   * Every applied node carries `origin: 'remainder'`, `originUnknownId: unknownId` and
   * `acceptedAtStep` (the ordinal the run stood on, R136), which is what makes both caps
   * recomputable from persisted rows after a cold load.
   */
  replaceRemainder(
    sessionId: string,
    nodes: readonly RemainderNodeSpec[],
    unknownId: string,
    mode: RemainderMode
  ): Promise<RemainderOutcome>;
  /**
   * Retire a not-yet-executed node ahead of the run (P4 adaptive mutation).
   *
   * The row is preserved and its lifecycle becomes `'skipped'`; `advanceStep` passes over it.
   * Resolves `true` on success and on a repeat skip (idempotent), `false` when refused — the
   * session is unknown, the node is not in the run, the node has already started, or the node is
   * not STRICTLY ahead of the current node (OQ-P4-2: the current node is already rendered
   * client-side and cannot be un-shown).
   */
  markNodeSkipped(sessionId: string, nodeId: string, unknownId: string): Promise<boolean>;
  /** Register a callback invoked for every run the store removes; see the implementation. */
  onSessionCleared(
    callback: (sessionId: string, session: ChainSession) => void | Promise<void>
  ): void;
  /** Terminal transitions carry a persisted fact; session removal carries only the ID. */
  onRunEnded(callback: RunEndedCallback): void;
  /**
   * Apply a batch of typed unknown observations to the session's ledger.
   *
   * Validates transitions: resolving requires an existing active id; a
   * re-discover of an existing id is an idempotent statement update rather
   * than a duplicate entry. Mutates the session's `unknownsLedger`, awaits
   * persistence, and throws on persist failure. Invalid transitions surface
   * as tool-result validation errors rather than being silently dropped.
   *
   * Returns the full updated ledger.
   *
   * `nodeId` addresses the step reporting the observations. Ledger entries record the
   * *ordinal at write time* (`discoveredAtStep`/`resolvedAtStep` stay numbers) — that is a
   * historical stamp, not an address, and is deliberately out of the identity flip's scope.
   */
  applyUnknownObservations(
    sessionId: string,
    nodeId: string,
    observations: UnknownObservation[]
  ): Promise<UnknownLedgerEntry[]>;
  cleanup(): Promise<void>;
}
