// @lifecycle canonical - Defines internal execution context state contracts.
import type { GateReview } from '#shared/types/chain-execution.js';
import type {
  ConfirmationRequired,
  GateStepTarget,
  GateSystemSettings,
  GateVerdictSummary,
  RequestIdentityContext,
  ScriptExecutionResult,
  ToolResponse,
} from '#shared/types/index.js';
import type { AnswerGrade } from '../../frameworks/phase-guards/index.js';
import type { PendingShellVerification, ShellVerifyResult } from '../../gates/shell/index.js';
import type { GateEnforcementMode } from '../../gates/types.js';
import type { DelegatedStep } from '../delegation/handoff-contract.js';
import type { ChainStepPrompt } from '../operators/types.js';
import type { GateSetEnforcement } from '../pipeline/decisions/gates/index.js';
import type { InjectionState } from '../pipeline/decisions/injection/index.js';
import type { ChainInterrupt } from '../pipeline/decisions/mutation/index.js';

/**
 * Cleanup handler function type for lifecycle management.
 */
export type CleanupHandler = () => void | Promise<void>;

/**
 * Typed internal state for the execution pipeline.
 */
export interface PipelineInternalState {
  /**
   * State related to execution lifecycle management.
   */
  lifecycle: {
    /** Timestamp when pipeline execution started */
    startTimestamp?: number;
    /** Unique metric ID for this execution */
    metricId?: string;
    /** Cleanup handlers registered during execution */
    cleanupHandlers?: CleanupHandler[];
  };
  /**
   * State related to modular injection control.
   * Controls when system prompts, gate guidance, and style guidance are injected.
   * @see injection/types.ts for InjectionState definition
   */
  injection: InjectionState;

  /**
   * State related to the Two-Phase Judge Selection and Framework Resolution.
   */
  framework: {
    /**
     * Style ID selected by the client, normalized to lowercase.
     * Written by JudgeSelectionStage from the `#style` operator — the re-entry
     * mechanism the judge menu documents. Framework and gate selections re-enter
     * through `^framework` and `::`, which reach their consumers via
     * `parsedCommand` and need no state field here.
     */
    clientSelectedStyle?: string;
    /** Whether the judge selection phase was triggered */
    judgePhaseTriggered: boolean;
    /** Whether style guidance has been applied */
    styleEnhancementApplied: boolean;
    /** The specific style guidance text applied */
    selectedStyleGuidance?: string;
    /** Results from prompt guidance service, keyed by prompt ID */
    guidanceResults?: Record<string, unknown>;
  };

  /**
   * State related to Request Normalization and Command Canonicalization.
   */
  normalization: {
    /** Whether the normalization stage has completed successfully */
    completed: boolean;
    /** Whether this is a canonical pipeline execution */
    isCanonical: boolean;
    /** The final normalized command string */
    normalizedCommand?: string;
    /** Typed prompt arguments that must not be coerced through command-string parsing. */
    requestInputs?: Record<string, unknown>;
  };

  /**
   * State related to Session Lifecycle and Continuity.
   */
  session: {
    /** What the run took from this call before it could be refused (`capture/refused-call.ts`). */
    keptFromCall?: readonly string[];
    /** ID of the session being resumed */
    resumeSessionId?: string;
    /** ID of the chain being resumed */
    resumeChainId?: string;
    /** Whether a previous execution blueprint was restored */
    isBlueprintRestored: boolean;
    /** Whether this is an explicit chain resume operation */
    isExplicitChainResume: boolean;
    /** The decision made by the lifecycle manager (e.g., 'create-new', 'resume') */
    lifecycleDecision?: string;
    /** ID of the current execution scope */
    executionScopeId?: string;
    /** Whether the chain has already advanced past the final step */
    chainComplete?: boolean;
    /** Chain variables for template rendering (from ChainSessionStore) */
    chainContext?: Record<string, unknown>;
    /**
     * Identity of the step whose REAL output this call captured (row 2.11).
     *
     * Writer: `StepCaptureService.captureRealResponse` — the one place a non-placeholder output
     * is written, so the field exists exactly when there is a graded-able output and never for a
     * placeholder. Reader: `PhaseGuardVerificationStage`, which stamps it into the pending
     * review's metadata so `ChainOperatorExecutor.resolveReviewStep` re-renders the step that was
     * GRADED rather than the one the run advanced to in the same call.
     *
     * It exists because those two are different steps and nothing else records which: stage 19
     * grades `user_response`, but stage 16 has already advanced the run past the node that
     * produced it. Both keys, for the two-key resolution the rest of this pipeline uses — the
     * node id is the identity, the ordinal is the fallback for a chain parsed before node-id
     * minting.
     *
     * Absent whenever the call captured nothing: a placeholder write, a refusal, a verdict-only
     * resume, a deferred-verdict early exit. Readers must fall back rather than derive
     * `currentStep - 1`, which is wrong exactly when advancement did NOT happen (last step,
     * advance blocked by a pending review).
     *
     * Assigned whole rather than mutated, per the pipeline-state rule.
     */
    capturedStep?: {
      readonly nodeId: string;
      readonly ordinal: number;
      /** Capture changed an already saved real answer. Read by the phase guard and reply. */
      readonly replacedResponse?: true;
    };
    /**
     * The delegated step this call answers, and the token its worker's result must end with.
     * Writer: stage 16 admission, from the step it checks that trailer on. Readers: every reply
     * that asks for the step's answer again, so none asks for a call admission refuses.
     */
    delegatedStep?: DelegatedStep | undefined;
    /** The step kept its saved answer when an open review declined a replacement. */
    keptAnswerOrdinal?: number;
    /**
     * The structured account a blocking unknown owes this call's caller (OQ-1).
     *
     * Written by `StepResponseCaptureStage` (row 2.1) from `decideInterrupt`, read by
     * `ResponseAssembler` (row 2.4) to render the text section and the
     * `structuredContent.chain_interrupt` payload. Request-scoped like every other field here:
     * the run's durable record of the interrupt is its ledger plus, at terminal, the
     * `interrupts_raised` column — never this.
     *
     * Assigned whole rather than mutated, per the pipeline-state rule: a later stage that
     * re-decides replaces the object, so no reader can observe a half-updated interrupt.
     */
    chainInterrupt?: ChainInterrupt;
    /**
     * Step rows of the execution ledger this call wrote with a provisional status. Writer:
     * `StepCaptureService` (capture and verdict rows). Reader: `StepRecordSettlement`, which the
     * pipeline runs after its stages: only then is it known whether the run holds the step,
     * which decides `completed` or `input_required`.
     */
    unsettledStepRecords?: ReadonlyArray<{
      readonly executionId: string;
      readonly sessionId: string;
      readonly nodeId: string;
      readonly capturedAt: number;
    }>;
    /**
     * The step this call's shell check let go (passed or skipped), with the ledger place of that
     * moment. Writer: the shell-verification stage. Reader: `StepRecordSettlement`, whose row
     * saying the step is done then sorts before what the call did after the release.
     */
    releasedStep?: { readonly nodeId: string; readonly executionId: string };
  };

  /**
   * State related to Request Identity and Scope Resolution.
   * Populated by IdentityResolutionStage from MCP SDK extra payload.
   */
  identity: {
    /** Whether identity resolution has completed */
    resolved: boolean;
    /** Full identity context (workspace, organization, provenance) */
    context?: RequestIdentityContext;
    /** Composite scope ID for state store isolation (e.g., "org:ws" or "default") */
    continuityScopeId: string;
  };

  /**
   * State related to Gates and Validation.
   */
  gates: {
    /** Gate overrides requested in the input payload */
    requestedOverrides?: {
      gates?: unknown[];
      [key: string]: unknown;
    };
    /** IDs of temporary gates created for this execution */
    temporaryGateIds: string[];
    /** IDs of framework-specific gates registered for this execution */
    frameworkGateIds: string[];
    /** IDs of canonical gates that were resolved from temporary inputs */
    canonicalGateIdsFromTemporary: string[];
    /**
     * Those of them this call aimed at a step, on the call that starts a run. Writer:
     * `TemporaryGateRegistrar`. Reader: the session stage, which saves them in the run's plan.
     */
    aimedCanonicalGates?: ReadonlyMap<string, readonly GateStepTarget[]>;
    /** IDs of inline gates registered during extraction */
    registeredInlineGateIds: string[];
    /** Whether the gate retry limit has been exceeded */
    retryLimitExceeded?: boolean;
    /** Gate IDs that have exhausted their retry attempts */
    retryExhaustedGateIds?: string[];
    /**
     * Advisory warnings from non-blocking failures (pipeline-level display bucket).
     * Writers: GateVerdictProcessor (advisory-mode failures), PhaseGuardVerificationStage (warn-mode).
     * Reader: ResponseAssembler (formatting layer).
     */
    advisoryWarnings: string[];
    /** Resolved enforcement mode for the current gate set (most restrictive wins) */
    enforcementMode?: GateEnforcementMode;
    /**
     * The step's applying gates and the mode each declares (P4.137). Writer: stage 11
     * (`GateEnhancementService`). Reader: `resolveEnforcementMode` only, via the verdict
     * processor, which adds the gates a verdict failed by name (R107).
     */
    stepEnforcement?: GateSetEnforcement;
    /** Whether user choice is being awaited after retry exhaustion */
    awaitingUserChoice?: boolean;
    /** Which subsystem triggered the escalation (retry exhaustion). */
    escalationSource?: 'gate-review' | 'shell-verify';
    /**
     * This call's `gate_action` answered the step's exhausted review (P6.56). Writer:
     * `GateVerdictProcessor.handleGateAction`. Reader: `ShellVerificationStage`, which then does
     * not act on the same action for a pending check: one call acts once.
     */
    gateActionAnsweredReview?: boolean;
    /**
     * Accumulated gate IDs from enhancement stage for downstream use.
     *
     * RUN-WIDE, and deliberately so: the chain accumulator is never reset between steps, so this
     * is "every gate the run has picked up by now". It is the INJECTION input (stage 14 builds
     * gate-guidance from it) and the run-wide inheritance record. It is NOT a statement about
     * which gates the step being rendered must be reviewed against — see `reviewGateIds`.
     */
    accumulatedGateIds?: string[];
    /**
     * Gate IDs that THIS step must be reviewed against (P4-F3, OQ-P5-4).
     *
     * The per-step slice of `accumulatedGateIds`: step-targeted gates bound to another node are
     * absent, untargeted gates are present on every step. Written only on the chain path, by
     * `GateEnhancementService.enhanceChainSteps`, for the step the run is standing at; the
     * single-prompt path leaves it undefined so its readers fall back to `accumulatedGateIds`
     * and stay byte-identical.
     *
     * Kept separate rather than filtering `accumulatedGateIds` in place: that list feeds gate
     * guidance INJECTION and run-wide inheritance, and narrowing it would scope those too.
     */
    reviewGateIds?: string[];
    /**
     * The parse-time step numbers whose applicable gate set is not empty, from this call's chain
     * walk. Writer: `GateEnhancementService.applyGatesToStep`. Reader: stage 14, which counts the
     * gated steps before the one it decides for, the gate-guidance frequency's counter (R155).
     */
    gatedStepNumbers?: number[];
    /**
     * The gate walk of a stepless run a remainder grew (R71): its base step, then each step a
     * remainder contributed, in run order, with the gate instructions stage 11 wrote on them.
     * Writer: `GateEnhancementService.resolveGateContext`, only for such a run — `parsedCommand.steps`
     * stays empty for it. Reader: stage 18, which renders the run's nodes over these steps (R78).
     * Absent when the walk is the base step alone; the render then derives that step itself.
     */
    steplessRunSteps?: ChainStepPrompt[];
    /**
     * The investigation step the run stands on, with the gate instructions of the review it takes.
     * No walk visits it, so its text has no other place. Writer: `GateEnhancementService`. Reader:
     * stage 18, which shows the text with the step.
     */
    insertedStep?: ChainStepPrompt;
    /**
     * What this call's chain gate walk resolved against (P6.170): its settings and the gates the
     * call held before the walk. Writers: `GateEnhancementService.enhanceChainSteps` (stage 11), and
     * `enhanceSinglePrompt`, for a prompt a `remainder` grows on the same call.
     * Readers: `GateEnhancementService.gateStepsAddedByRemainder`, which gates the steps a
     * `remainder` added on this call, and `inheritedReviewGateIdsNow`, which walks the run again after
     * stage 16 applied a `remainder`, so an inserted node's review is computed against the run the
     * remainder left (R81). Also read by `ensurePostAdvanceReview`, for `stepBindings`.
     */
    chainWalkSettings?: {
      readonly gatesConfig: GateSystemSettings | undefined;
      readonly frameworkGateIds: Set<string>;
      readonly coveredGateIds: readonly string[];
      readonly inlineDefinitionGateIds: readonly string[];
      readonly stepDefinitionIds: ReadonlyMap<string, string>;
      readonly seedGateIds: readonly string[];
      /** The registered gates among them the caller aimed, and the steps each names. */
      readonly aims: ReadonlyMap<string, readonly GateStepTarget[]>;
      /**
       * Each gate a step of the walk's own resolution accepted, with the steps that accepted it: a
       * gate the step declared inline (R194) or its own prompt supplied (R204) is that step's and
       * reaches no other. The chain prompt's own gates are bound to the run's final step (R1). A
       * gate the call held before the walk (a request or framework gate), or a framework gate no
       * step wrote inline, is run-wide and absent here.
       */
      readonly stepBindings: ReadonlyMap<
        string,
        ReadonlyArray<{ readonly nodeId?: string; readonly stepNumber: number }>
      >;
      /**
       * Those of the bound gates the chain prompt supplied. They follow the run's last live step, so
       * a step passed over does not take them with it (`passed-over-steps.ts`).
       */
      readonly chainPromptGateIds?: readonly string[];
    };
    /**
     * Gate IDs each DETACHED (`await: run`) step is reviewed against, keyed by its parse-time
     * step number — the key `collectDetachedNodeFacts` resolves a step's node by (row 4.8).
     * Written by `GateEnhancementService.enhanceChainSteps` for every detached step, and never
     * into `reviewGateIds`: a detached step's review opens against its late report
     * (`GateEnforcementAuthority.openDetachedReview`), not when its brief renders.
     */
    detachedReviewGateIds?: Record<number, string[]>;
    /** Whether blocking gates are present that require review */
    hasBlockingGates?: boolean;
    /**
     * Whether response content should be blocked due to gate failure.
     * Set when a gate with blockResponseOnFail: true receives a FAIL verdict.
     */
    responseBlocked?: boolean;
    /**
     * Gate IDs that triggered response blocking.
     * These are gates with blockResponseOnFail: true that received FAIL verdicts.
     */
    blockedGateIds?: string[];
    /**
     * The reviewer's per-gate verdicts for the submission processed on THIS call, keyed by
     * gate id (P4.75).
     *
     * Writer: `GateVerdictProcessor`, from `GateEnforcementAuthority.parseGateVerdicts`.
     * Readers: `ResponseAssembler` (names the failing gates in the retry reply and fills
     * `GateValidationInfo.failedGates[].reason`) and `StepCaptureService` (persists them onto
     * the `execution_records` row).
     *
     * Request-scoped on purpose, and that is what makes it transport-agnostic: the verdict is
     * submitted and the reply is rendered inside one call, so neither transport needs an
     * instance field surviving between requests — HTTP builds a fresh server per request and
     * one would be empty there.
     */
    perGateVerdicts?: GateVerdictSummary[];
    /** Server-only authorized skip custody, consumed by the operational ledger before advance. */
    reviewActionDetection?: {
      readonly action: 'skip';
      readonly source: 'gate_action';
      readonly nodeId: string;
      readonly stepNumber: number;
      readonly at: number;
      readonly review: GateReview;
    };
    /**
     * What the reviewed step's checks printed when this call's verdict was graded. Writer:
     * `GateVerdictProcessor`, which runs them before the verdict lands. Reader: `GateReviewStage`,
     * which does not run them again on that answer and shows this in the review it renders for
     * `nodeId`.
     */
    verdictCheckOutput?: { readonly nodeId: string; readonly section: string };
    /** Parsed verdict detection metadata from gate review processing */
    verdictDetection?: {
      verdict: 'PASS' | 'FAIL';
      source: 'gate_verdict' | 'user_response';
      rationale?: string;
      pattern?: string;
      outcome?: string;
      /** The node whose review the verdict answered — what a verdict-time record names (R27). */
      nodeId: string;
    };
    /**
     * Structural review closed by this call's PASS, set by GateVerdictProcessor. The phase
     * guard grades changed answers and carries over the retry budget if the finding remains.
     */
    clearedStructuralReview?: GateReview;
    /** The correction's grade reached its review before the shell stage could end the call. */
    structuralCorrectionSettled?: boolean;
    /**
     * This call's grade of a captured answer or a shell retry, taken once (R170). Writer:
     * `PhaseGuardVerificationStage.gradeAnswer` — called by StepResponseCaptureStage before it
     * decides the advance, else by stage 19 itself. Readers: stage 16 (a `holdsNodeId` keeps the
     * run on the answered step), stage 17 (a passing shell check respects that hold), stage 18
     * (renders nothing for a held step) and stage 19 (opens the structural review from the grade).
     * Per call, never on a stage instance: HTTP builds a fresh pipeline per request.
     */
    answerGrade?: AnswerGrade;
    /**
     * Pending shell verification gate for Ralph Wiggum loop execution.
     * Tracks command, attempt count, and previous results across iterations.
     */
    pendingShellVerification?: PendingShellVerification;
    /**
     * The attempt budget a shell-verify gate RESOLVED to, kept for reporting.
     *
     * Separate from `pendingShellVerification` because that field is the loop's working state and
     * ShellVerificationStage clears it the moment verification finishes (stage 17, lines 124/312) —
     * long before the formatting stage builds a response. Reading the budget from there therefore
     * showed nothing for any command that PASSED, which is every preset scenario. Written once
     * where the presets expand, never cleared, so the response can state which budget applied.
     */
    shellVerifyBudget?: {
      maxAttempts: number;
      timeoutMs?: number;
      preset?: 'fast' | 'full' | 'extended';
    };
    /**
     * Lines on steps this call skipped, renamed, replaced or named after they were gone, and on a
     * framework another one stands in for; every reply prints them.
     */
    stepNotices?: string[];
    /**
     * Results from shell verification command executions.
     * Accumulated across multiple attempts for diagnostic display.
     */
    shellVerifyResults?: ShellVerifyResult[];
    /**
     * Formatted feedback from shell verification for downstream stages.
     * Includes bounce-back messages and escalation prompts.
     */
    /**
     * A shell skip accepted by stage 17, for the reply that follows it and for the ledger:
     * `bypass` is recorded on `nodeId`, the step the check held (`StepRecordSettlement`).
     */
    shellVerificationSkip?: {
      readonly step?: number;
      readonly command: string;
      readonly heldForReview: boolean;
      readonly nodeId?: string;
      readonly bypass?: GateVerdictSummary;
    };
    shellVerifyFeedback?: {
      type: 'bounce_back' | 'escalation';
      message: string;
    };
    /**
     * Gate IDs whose shell_verify criteria passed (exit 0) during ShellVerificationStage.
     * GateReviewStage counts these gates as already verified when it reads a review's coverage.
     */
    shellVerifyPassedForGates?: string[];
  };

  /**
   * State related to Script Tool Execution.
   * Holds results from script tools executed during pipeline processing.
   */
  scripts?: ScriptState;
}

/**
 * Full script state with optional fields.
 * Use InitializedScriptState when accessing via ensureScriptState().
 */
export interface ScriptState {
  /** Results from executed script tools, keyed by tool ID */
  results?: Map<string, ScriptExecutionResult>;
  /** Results from auto-executed MCP tools, keyed by script tool ID */
  autoExecuteResults?: Map<string, ToolResponse>;
  /** Tool IDs awaiting user confirmation (`confirm: true`) */
  toolsPendingConfirmation?: string[];
  /** Structured confirmation response when tools require user approval */
  confirmationRequired?: ConfirmationRequired;
  /**
   * Validation errors from script tools with autoApproveOnValid: true.
   * When validation fails (valid: false), these errors are captured
   * and the auto_execute is blocked.
   */
  validationErrors?: string[];
  /**
   * Validation warnings from script tools with autoApproveOnValid: true.
   * When validation passes with warnings, these are captured and shown
   * to the user while still proceeding with auto_execute.
   */
  validationWarnings?: string[];
  /**
   * Tool IDs that were auto-approved via autoApproveOnValid mechanism.
   * Tracked for diagnostics and logging purposes.
   */
  autoApprovedTools?: string[];
}

/**
 * Script state after initialization via ensureScriptState().
 * Guarantees results and autoExecuteResults Maps exist.
 */
export interface InitializedScriptState extends ScriptState {
  results: Map<string, ScriptExecutionResult>;
  autoExecuteResults: Map<string, ToolResponse>;
}
