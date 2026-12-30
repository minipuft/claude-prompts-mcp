// @lifecycle canonical - Captures model responses and lifecycle decisions.
import { buildRetryHints } from '../../../frameworks/phase-guards/index.js';
import { addressedReview } from '../../../gates/services/gate-verdict-processor.js';
import { recordedStep } from '../../capture/step-capture-service.js';
import { UnknownObservationValidationError } from '../../capture/unknown-observation-processor.js';
import {
  collectDetachedNodeFacts,
  collectRunHolds,
  describeDetachedResumeRoute,
  describeDetachedReview,
  describeDetachedReviewOutcome,
  describeLandedReport,
  resolveDetachedReport,
} from '../../delegation/detached.js';
import {
  HANDOFF_RESULT_HEADING,
  handoffNodeToken,
  parseHandoffTrailer,
  resolveHandoffEvidence,
  resolveHandoffEvidenceMode,
} from '../../delegation/handoff-contract.js';
import {
  buildVerdictForm,
  describeReviewForRender,
  semanticReviewResume,
} from '../decisions/gates/describe-review-for-render.js';
import { gradedNodeLeftStanding } from '../decisions/gates/graded-node-left-standing.js';
import { partitionReviewHints } from '../decisions/gates/review-hints.js';
import { hasStructuralFinding } from '../decisions/gates/structural-review-composition.js';
import {
  decideInterrupt,
  decideMutation,
  investigatedUnknownIds,
  isInterruptResolutionAction,
  isUnknownInterruptPending,
  UNKNOWN_INTERRUPT_GATE_ID,
} from '../decisions/index.js';
import { BasePipelineStage } from '../stage.js';

import type { Logger } from '#infra/logging/index.js';
import type { GateReview, PendingGateReview } from '#shared/types/chain-execution.js';
import type {
  ChainSession,
  SessionBlueprint,
  UnknownLedgerEntry,
  UnknownObservation,
} from '#shared/types/chain-session.js';
import type { ChainSessionService, ToolResponse } from '#shared/types/index.js';
import type { AnswerGrade } from '../../../frameworks/phase-guards/index.js';
import type { StructuralGrade } from '../decisions/gates/structural-review-composition.js';
import type { GateEnhancementService } from '../../../gates/services/gate-enhancement-service.js';
import type {
  DeferredAdvance,
  DetachedReviewVerdictResult,
  GateVerdictProcessor,
  VerdictProcessingResult,
} from '../../../gates/services/gate-verdict-processor.js';
import type {
  RemainderApplication,
  RemainderProcessor,
} from '../../capture/remainder-processor.js';
import type { StepCaptureService, StepTarget } from '../../capture/step-capture-service.js';
import type { UnknownObservationProcessor } from '../../capture/unknown-observation-processor.js';
import type { PromptRequestContext, SessionContext } from '../../context/index.js';
import type { DetachedNodeFacts } from '../../delegation/detached.js';
import type { HandoffEvidence, HandoffEvidenceMode } from '../../delegation/handoff-contract.js';
import type { ChainStepPrompt } from '../../operators/types.js';
import type { ChainInterrupt, ChainMutation } from '../decisions/index.js';

import { isRunHeldOpen } from '#shared/types/chain-session.js';
import { currentOrdinal, totalOf } from '#shared/utils/node-order.js';

/**
 * Prompt id of the bundled investigation step the mutation policy inserts (OQ-P4-1).
 *
 * A real registry resource rather than a synthetic promptId: node rendering resolves promptId
 * through the prompt registry, so a synthetic id would need a special case in the render path.
 * Lives under a BUNDLED category (`resources/prompts/workflow/`) — the user-prompt categories
 * are gitignored, so a prompt authored into one of those would exist only on the machine that
 * created it and every other install would insert a node pointing at nothing.
 */
const INVESTIGATION_PROMPT_ID = 'investigate_unknown';

/** Longest statement fragment carried into an inserted node's step name. */
const INSERTED_STEP_NAME_STATEMENT_LIMIT = 60;

/** A changed answer to a missing-sections review, graded before its verdict is read. */
interface StructuralCorrection {
  /** The evaluation the capture and the review reuse; absent when the check graded nothing. */
  readonly grade?: Extract<AnswerGrade, { kind: 'evaluated' }>;
  /** What the verdict path reads of it. */
  readonly structuralGrade: StructuralGrade;
}

/** What the resume was missing, in the words a client sees. */
const HANDOFF_MISSING_PHRASE: Readonly<
  Record<Extract<HandoffEvidence, { kind: 'missing' }>['missing'], string>
> = {
  trailer: 'trailer',
  'node-line': 'node line',
  'node-mismatch': 'matching node',
};

/**
 * The refusal a client reads when a delegated node's resume carries no acceptable trailer.
 *
 * Presentation only — every fact in it comes from the `missing` verdict this receives. Only a
 * resume that carries a reply reaches it: an empty one is admitted before classification (R19).
 */
function describeMissingHandoffEvidence(
  evidence: Extract<HandoffEvidence, { kind: 'missing' }>
): string {
  return [
    `❌ Delegated node ${evidence.expected}: the resume carries no ` +
      `${HANDOFF_MISSING_PHRASE[evidence.missing]} (found: ${evidence.found ?? 'nothing'}). ` +
      `End the worker's reply with:`,
    '```',
    HANDOFF_RESULT_HEADING,
    `node: ${evidence.expected}`,
    '```',
    'Resubmit with chain_id and user_response containing that block.',
  ].join('\n');
}

/**
 * Outcome of handing this call's observation batch to the processor.
 *
 * Three states, not a boolean: the mutation policy fires ONLY on `applied` (D2 — the model
 * never emits graph edits, so the delta is the sole trigger), and `none` and `rejected` are
 * distinct non-firing reasons. A gate retry carries no observations and lands on `none`, which
 * is what makes double-firing structurally impossible rather than guarded against.
 */
type ObservationOutcome =
  | { readonly status: 'none' }
  | { readonly status: 'rejected' }
  | {
      readonly status: 'applied';
      readonly ledger: readonly UnknownLedgerEntry[];
      readonly delta: readonly UnknownObservation[];
    };

/**
 * Pipeline Stage 16: Step Response Capture
 *
 * Thin orchestrator that delegates verdict processing and step capture to domain services.
 *
 * Dependencies: context.sessionContext
 * Output: Captured step results in TextReferenceStore
 * Can Early Exit: No
 */
export class StepResponseCaptureStage extends BasePipelineStage {
  readonly name = 'StepResponseCapture';

  constructor(
    private readonly verdictProcessor: GateVerdictProcessor,
    private readonly stepCaptureService: StepCaptureService,
    private readonly chainSessionStore: ChainSessionService,
    private readonly unknownObservationProcessor: UnknownObservationProcessor,
    logger: Logger,
    /**
     * The collaborators a lightweight harness may omit, as ONE bag rather than a growing tail of
     * optional positionals — `max-params` caps a constructor at 6, and a seventh positional would
     * also make every call site's `undefined` placeholder count as documentation.
     *
     * - `gateEnhancementService` — post-advance review re-evaluation (P5-F6). Absent, this stage
     *   falls back to the pre-existing behavior (no post-advance review).
     * - `remainderProcessor` — the `remainder` parameter (row 2.3). Absent, a submitted remainder
     *   is REFUSED rather than dropped (see `applyRemainder`).
     * - `handoffEvidenceMode` — the configured delegation evidence mode, read as a GETTER so a
     *   hot-reloaded `config.json` is honored (the identity stage and the gates config are both
     *   wired this way). Absent, the stage resolves the default mode itself
     *   (`resolveHandoffEvidenceMode(undefined)` — `required`), so a lightweight harness that
     *   omits the bag gets the shipped behavior rather than a quieter one.
     * - `gradeLateReport` — the phase guard's structural grade of a detached node's late report
     *   (`PhaseGuardVerificationStage.gradeLateReport`, row 3.8): this stage answers that call, so
     *   stage 19 never runs on it. Absent, a late report is reviewed by its gates alone.
     * - `redecideInjection` — stage 14's injection decision taken again for the step the run
     *   stands on after this stage moved it (`InjectionControlStage.redecideAt`, R144): stage 14
     *   runs before the advance, so alone it decides for the step the call answers. Absent, the
     *   stage 14 decision stands.
     * - `gradeAnswer` — the phase guard's grade of the answer this call captured
     *   (`PhaseGuardVerificationStage.gradeAnswer`, R170), taken before the advance so a failing
     *   answer holds its step. Absent, nothing holds here and stage 19 grades after the render.
     */
    private readonly collaborators: {
      readonly gateEnhancementService?: GateEnhancementService;
      readonly remainderProcessor?: RemainderProcessor;
      readonly handoffEvidenceMode?: () => HandoffEvidenceMode;
      readonly gradeLateReport?: (
        context: PromptRequestContext,
        sessionId: string,
        node: DetachedNodeFacts,
        review: GateReview | null,
        recordedOutput: string
      ) => Promise<GateReview | null>;
      readonly redecideInjection?: (
        context: PromptRequestContext,
        position: { readonly currentStep: number; readonly currentNodeId: string }
      ) => void;
      readonly gradeAnswer?: (context: PromptRequestContext) => AnswerGrade;
      readonly gradeCorrection?: (context: PromptRequestContext, target: StepTarget) => AnswerGrade;
      readonly settleCorrectionGrade?: (context: PromptRequestContext) => Promise<void>;
    } = {}
  ) {
    super(logger);
  }

  async execute(context: PromptRequestContext): Promise<void> {
    this.logEntry(context);

    if (context.sessionContext === undefined) {
      this.logExit({ skipped: 'No session context available' });
      return;
    }

    const sessionContext = context.sessionContext;
    if (!sessionContext.isChainExecution) {
      this.logExit({ skipped: 'Not a chain execution' });
      return;
    }

    const sessionId = sessionContext.sessionId;
    if (sessionId.trim().length === 0) {
      this.logExit({ skipped: 'Missing session identifier' });
      return;
    }

    const scopeOptions = context.getScopeOptions();
    const session = this.chainSessionStore.getSession(sessionId, scopeOptions);
    if (session === undefined) {
      this.logExit({ skipped: 'Session not found' });
      return;
    }

    // The run's position is derived from its node list now; the node id it stands at is the
    // identity carried alongside it so downstream calls address the store without re-deriving.
    const currentStepAtStart = currentOrdinal(session.state.nodes, session.state.currentNodeId);
    const currentNodeIdAtStart = session.state.currentNodeId;

    // Align pipeline session context with manager state
    this.alignSessionContext(context, sessionContext, session, currentStepAtStart);

    const targetAdmission = this.verdictProcessor.admitSemanticTargetResponse(context, session, {
      currentStepAtStart,
      evidenceMode: this.resolveEvidenceMode(),
      trailerNodeId: this.resolveVerdictTrailer(context, currentNodeIdAtStart, currentStepAtStart),
    });
    if (targetAdmission.kind === 'refused') {
      context.setResponse(this.buildErrorResponse(targetAdmission.message));
      this.logExit({ semanticTargetAdmission: 'refused' });
      return;
    }

    // The call that CREATES the run renders its first step and carries no resume: it is a brief,
    // not a reply, so admission has nothing to admit. Admitting it anyway refused every chain
    // whose first step is delegated with "the resume carries no worker reply" (row 4.9).
    const lifecycleDecision = context.state.session.lifecycleDecision;
    const opensRun =
      lifecycleDecision === 'create-new' || lifecycleDecision === 'create-force-restart';

    if (
      !opensRun &&
      !(await this.runResumeAdmission(
        context,
        sessionContext,
        session,
        currentNodeIdAtStart,
        currentStepAtStart
      ))
    ) {
      this.logExit({ resumeAdmission: 'answered' });
      return;
    }

    const resolvedAdvance = await this.runUnknownsPhase(
      context,
      sessionId,
      sessionContext,
      currentNodeIdAtStart
    );
    if (resolvedAdvance === false) return;

    // Refresh chain variables for downstream template rendering
    context.state.session.chainContext = this.chainSessionStore.getChainContext(
      sessionId,
      scopeOptions
    );

    if (opensRun) {
      this.logExit({ skipped: 'New session, nothing to capture' });
      return;
    }

    if (await this.answerReviewAction(context, session, sessionContext)) {
      return;
    }

    if (this.refuseExhaustedShellCorrection(context, session, currentNodeIdAtStart)) return;
    const reviewSession = await this.joinSentGates(context, session);
    const correction = this.gradeStructuralCorrection(context, reviewSession, currentStepAtStart);

    // Answer the review this call's verdict addresses — one path, one recorded attempt (P4.116).
    const verdictResult = await this.verdictProcessor.processReviewVerdict(
      context,
      reviewSession,
      sessionContext,
      context.mcpRequest.user_response?.trim(),
      this.resolveVerdictTrailer(context, currentNodeIdAtStart, currentStepAtStart),
      correction?.structuralGrade
    );
    if (verdictResult.earlyExit) {
      await this.raiseInterrupt(context, sessionId, false);
      await this.settleVerdict(context, sessionId, session, verdictResult);
      await this.ensurePostAdvanceReview(context);
      this.logExit({ gateVerdict: 'answered', handled: true });
      return;
    }

    // Capture step result (placeholder or real response)
    const sessionForCapture = this.chainSessionStore.getSession(sessionId, scopeOptions) ?? session;
    const captured = await this.stepCaptureService.captureStep(
      context,
      sessionId,
      sessionForCapture,
      sessionContext,
      currentStepAtStart,
      {
        userResponse: verdictResult.userResponse,
        // The PASS decided THIS step's advance only when its review graded this step. A PASS on
        // an earlier node's review (opened after the run walked on) leaves the capture to
        // advance the step it captures, as it would with no verdict at all.
        passClearedThisCall:
          verdictResult.passClearedThisCall &&
          verdictResult.deferredAdvance?.nodeId === currentNodeIdAtStart,
      }
    );
    // The answer is graded BEFORE the run moves (R170): one that fails its phase guard holds the
    // run on the step it answered, whatever the verdict said — the verdict is recorded, the
    // advance is not taken, and stage 19 opens the structural review from the same grade.
    const heldNodeId = await this.gradeCapturedAnswer(context, correction?.grade);
    await this.raiseInterrupt(context, sessionId, false, heldNodeId !== undefined);
    const advance = captured ?? resolvedAdvance;
    if (advance !== undefined && advance.nodeId !== heldNodeId) {
      await this.verdictProcessor.applyDeferredAdvance(context, advance);
    }

    await this.settleVerdict(context, sessionId, session, verdictResult, heldNodeId);

    // A node the run did not move off asks nothing more of this call's answer: the phase guard
    // held it (R170), or the verdict graded it and a pending `:: verify:` check held the advance.
    const unmovedNodeId =
      heldNodeId ??
      gradedNodeLeftStanding(
        verdictResult,
        this.chainSessionStore.getSession(sessionId, scopeOptions)?.state.currentNodeId
      );
    await this.ensurePostAdvanceReview(context, unmovedNodeId);

    this.logExit({ captured: true, ...(heldNodeId !== undefined ? { heldNodeId } : {}) });
  }

  private refuseExhaustedShellCorrection(
    context: PromptRequestContext,
    session: ChainSession,
    nodeId: string | null
  ): boolean {
    const check = session.pendingShellVerification;
    if (
      check === undefined ||
      check.nodeId !== nodeId ||
      check.attemptCount < check.maxAttempts ||
      context.mcpRequest.gate_action !== undefined ||
      context.getGateVerdict() === undefined ||
      !context.mcpRequest.user_response?.trim()
    ) {
      return false;
    }
    context.setResponse(
      this.buildErrorResponse(
        'The shell check is out of attempts. Use gate_action "retry" or "skip" before submitting another answer with a verdict. Nothing was recorded.'
      )
    );
    return true;
  }

  /** Evaluate a changed answer before a verdict can close its existing structural review. */
  private gradeStructuralCorrection(
    context: PromptRequestContext,
    session: ChainSession,
    ordinal: number
  ): StructuralCorrection | undefined {
    const nodeId = session.state.currentNodeId;
    const response = context.mcpRequest.user_response?.trim();
    const review = nodeId === null ? undefined : session.reviews?.[nodeId];
    const saved = context.state.session.chainContext?.['step_results'] as
      Record<number, string> | undefined;
    if (
      nodeId === null ||
      !response ||
      response === saved?.[ordinal] ||
      review?.phase !== 'awaiting-verdict' ||
      !hasStructuralFinding(review) ||
      context.mcpRequest.gate_action !== undefined
    ) {
      return undefined;
    }
    const grade = this.collaborators.gradeCorrection?.(context, { nodeId, ordinal });
    if (grade === undefined) return undefined;
    // A grade that holds nothing (it passed, or the check is off or in warn mode) settles the
    // finding; only a held node keeps it.
    const failed = grade.kind === 'evaluated' && grade.holdsNodeId !== undefined;
    return {
      ...(grade.kind === 'evaluated' ? { grade } : {}),
      structuralGrade: {
        nodeId,
        ...(failed ? { failure: buildRetryHints(grade.result).join(' ') } : {}),
      },
    };
  }

  private async gradeCapturedAnswer(
    context: PromptRequestContext,
    correction: Extract<AnswerGrade, { kind: 'evaluated' }> | undefined
  ): Promise<string | undefined> {
    const captured = context.state.session.capturedStep;
    if (captured?.replacedResponse !== true) return this.gradeAnswer(context);
    if (correction !== undefined) context.state.gates.answerGrade = correction;
    const heldNodeId =
      correction === undefined ? this.gradeAnswer(context) : correction.holdsNodeId;
    const sessionId = context.getSessionId();
    const carried =
      sessionId === undefined
        ? undefined
        : this.chainSessionStore.getPendingShellVerification(sessionId)?.structuralRetry;
    if (correction !== undefined || carried?.nodeId === captured.nodeId) {
      await this.collaborators.settleCorrectionGrade?.(context);
    }
    return heldNodeId;
  }

  /**
   * Answer this call's `gate_action` on the step review. The action carries two disjoint
   * vocabularies (see `McpToolRequest.gate_action`); run-level abort and pause were consumed by the
   * executor, the interrupt half was consumed earlier, and
   * only the retry-exhaustion half answers the step review — and only while that review is
   * exhausted, the one phase that accepts it. In budget, the processor refuses it by name rather
   * than let it reach the verdict path, where it came back as the same review, neither applied
   * nor refused (P6.76). With no review and no shell check it is refused by name too (R169); with
   * a shell check pending, the action is left to the stage that owns it (at any attempt).
   *
   * @returns true when the call was answered and the stage must stop.
   */
  private async answerReviewAction(
    context: PromptRequestContext,
    session: ChainSession,
    sessionContext: SessionContext
  ): Promise<boolean> {
    const gateAction = context.mcpRequest.gate_action;
    if (
      gateAction === undefined ||
      gateAction === 'abort' ||
      gateAction === 'pause' ||
      isInterruptResolutionAction(gateAction)
    ) {
      return false;
    }
    if (this.stepReviewOf(session)?.phase === 'exhausted') {
      const skipped = await this.verdictProcessor.handleGateAction(
        context,
        session,
        gateAction,
        sessionContext
      );
      if (skipped !== undefined) {
        this.stepCaptureService.ledgerSubmittedReviewAction(context, session.sessionId, session);
        await this.verdictProcessor.applyDeferredAdvance(context, skipped);
        await this.ensurePostAdvanceReview(context);
        await this.raiseInterrupt(context, session.sessionId, false);
      }
      this.logExit({ gateAction, handled: true });
      return true;
    }
    if (this.verdictProcessor.refusesInBudgetAction(context, session, gateAction)) {
      this.logExit({ gateAction, refused: 'review in budget' });
      return true;
    }
    if (this.verdictProcessor.refusesUnheldAction(context, session, gateAction)) {
      this.logExit({ gateAction, refused: 'nothing pending' });
      return true;
    }
    return false;
  }

  /**
   * The run as the verdict must read it after this call's gates joined the open review of the step
   * it stands on (R154). The decision is `GateEnforcementAuthority.joinSentGates`'s; this stage
   * only hands it that review and re-reads the run when it changed.
   */
  private async joinSentGates(
    context: PromptRequestContext,
    session: ChainSession
  ): Promise<ChainSession> {
    const nodeId = session.state.currentNodeId;
    const review = typeof nodeId === 'string' ? session.reviews?.[nodeId] : undefined;
    const authority = context.gateEnforcement;
    if (review?.kind !== 'gate' || authority === undefined) {
      return session;
    }
    const joined = await authority.joinSentGates(context, session.sessionId, review);
    return joined === review
      ? session
      : (this.chainSessionStore.getSession(session.sessionId, context.getScopeOptions()) ??
          session);
  }

  /** The run's step review — the one a call without a trailer addresses (`resolveReviewTarget`). */
  private stepReviewOf(session: ChainSession): GateReview | undefined {
    const target = addressedReview(session);
    return target.kind === 'review' ? session.reviews?.[target.nodeId] : undefined;
  }

  /**
   * The node a verdict's `HANDOFF RESULT` trailer addresses, when it names one other than the
   * step the run stands on — that one is the step's own handoff evidence, not an address. A
   * token resolves to its step's node id; a token naming no step is passed through as named, so
   * the verdict path refuses it by name rather than answering some other review.
   */
  private resolveVerdictTrailer(
    context: PromptRequestContext,
    currentNodeIdAtStart: string | null,
    currentStepAtStart: number
  ): string | undefined {
    const named = parseHandoffTrailer(context.mcpRequest.user_response ?? '').node;
    const current = this.resolveResumeStep(context, currentNodeIdAtStart, currentStepAtStart);
    if (named === null || (current !== undefined && handoffNodeToken(current) === named)) {
      return undefined;
    }
    const step = context.parsedCommand?.steps?.find(
      (candidate) => handoffNodeToken(candidate) === named
    );
    return step?.nodeId ?? named;
  }

  /**
   * Close out this call's verdict handling, in the one order the two halves require.
   *
   * 1. **Ledger** the submitted verdict — a no-op unless this call carried one and captured
   *    nothing, which is the two-call pattern the retry prompt asks for (P4.86). Before the
   *    advance, so the record describes the step the verdict graded rather than the one the run
   *    moves to.
   * 2. **Advance**, for every result that decided one. Verdict processing decides an advance and
   *    does not perform it, because advancing past a run's final node announces the run terminal
   *    — and until that moved here, the announcement reached the client ahead of the
   *    `step_complete` for the step being answered (P4.89).
   *
   * The advance passes the node the answered review graded. Applying it after the capture's own
   * advance is harmless — `advanceStep` no-ops on a node the run has already passed, and a no-op
   * announces nothing. An advance past `heldNodeId` is not taken: that answer failed its grade
   * (R170), so the run stays on it whatever the verdict decided.
   */
  private async settleVerdict(
    context: PromptRequestContext,
    sessionId: string,
    session: NonNullable<ReturnType<ChainSessionService['getSession']>>,
    result: VerdictProcessingResult,
    heldNodeId?: string
  ): Promise<void> {
    this.stepCaptureService.ledgerSubmittedVerdict(context, sessionId, session);
    if (result.deferredAdvance !== undefined && result.deferredAdvance.nodeId !== heldNodeId) {
      await this.verdictProcessor.applyDeferredAdvance(context, result.deferredAdvance);
    }
  }

  /**
   * Decide what this resume is FOR before anything else reads it: a detached node's late result,
   * the parent moving past a detached node, or the ordinary resume of the step the run stands on.
   *
   * Two phases in one order. The detached phase runs first because its trailer can name a node
   * other than the current one, and the handoff-evidence phase would read that as a mismatch on
   * the current node. What the detached phase decides (`resolveDetachedReport`, a pure decision
   * in `delegation/detached.ts`) is acted on here and nowhere else:
   *
   * - `report` — record the result on the node it names, ask the store to complete a run that
   *   was only waiting on it, and answer with an acknowledgement. The pipeline stops: this reply
   *   is not the current step's answer, so no capture, verdict or render may treat it as one.
   * - `continue-past` — record the detached node's placeholder and advance past it; the rest of
   *   this stage and the render then run for the step the run moved to. The evidence phase is
   *   skipped: an empty reply at a detached node is the documented way to move on, not a
   *   missing worker reply.
   * - `review-pending` — a gate review holds the run: nothing detached happens here, and the
   *   review's verdict path below decides the advance as it does for any step. The evidence phase
   *   is skipped for the same reason as `continue-past`.
   * - `refuse` — a refusal that names the node, before any mutation.
   * - `not-detached` — the handoff-evidence phase, unchanged.
   *
   * @returns `false` when a response was set and the pipeline must stop.
   */
  private async runResumeAdmission(
    context: PromptRequestContext,
    sessionContext: SessionContext,
    session: ChainSession,
    currentNodeIdAtStart: string | null,
    currentStepAtStart: number
  ): Promise<boolean> {
    const sessionId = sessionContext.sessionId;
    const reply = context.mcpRequest.user_response?.trim() ?? '';
    const current = this.resolveResumeStep(context, currentNodeIdAtStart, currentStepAtStart);
    const decision = resolveDetachedReport({
      reply,
      mode: this.resolveEvidenceMode(),
      reviewPending: this.stepReviewOf(session) !== undefined,
      submits: {
        verdict: context.getGateVerdict() !== undefined,
        action: context.mcpRequest.gate_action !== undefined,
      },
      current:
        currentNodeIdAtStart === null || current === undefined
          ? null
          : {
              token: handoffNodeToken(current),
              delegated: current.delegated === true,
              detached: current.await === 'run',
            },
      detachedNodes: collectDetachedNodeFacts(context.parsedCommand?.steps, session),
      holds: collectRunHolds(session),
    });

    switch (decision.kind) {
      case 'refuse':
        context.setResponse(this.buildErrorResponse(decision.message));
        return false;
      case 'report':
        await this.landDetachedReport(context, session, decision.node, reply, decision.replaces);
        return false;
      case 'review-verdict':
      case 'review-action':
        await this.answerDetachedReview(context, session, decision.node, decision.kind);
        return false;
      case 'continue-past':
        await this.stepCaptureService.passDetachedNode(
          context,
          sessionId,
          session,
          sessionContext,
          {
            nodeId: decision.node.nodeId,
            ordinal: decision.node.stepNumber,
          },
          { keepRecordedOutput: decision.node.reported }
        );
        return true;
      case 'review-pending':
        return true;
      case 'not-detached':
        return this.runHandoffEvidencePhase(context, currentNodeIdAtStart, currentStepAtStart);
    }
  }

  /**
   * Record a late detached result on its own node, open its gate review when gates apply to it
   * (row 4.8), let the store complete a run that was only waiting on it, and answer the caller.
   * Orchestration only: the writes are `StepCaptureService.recordDetachedReport` and
   * `GateEnforcementAuthority.openDetachedReview`, the completion decision is the store's guard,
   * and the words are `describeLandedReport` / `describeDetachedReview`. A `replaces` report
   * (the review FAILed, R10.2) records over the first result and re-opens the same review.
   */
  private async landDetachedReport(
    context: PromptRequestContext,
    session: ChainSession,
    node: DetachedNodeFacts,
    reply: string,
    replaces = false
  ): Promise<void> {
    const sessionId = session.sessionId;
    let opened = replaces
      ? await this.verdictProcessor.applyReplacementReport(context, session, node.nodeId, reply)
      : null;
    if (replaces && opened === null) {
      throw new Error('Detached replacement review refused before output capture');
    }
    await this.stepCaptureService.recordDetachedReport(
      context,
      sessionId,
      session,
      { nodeId: node.nodeId, ordinal: node.stepNumber },
      reply
    );
    const gateIds = context.state.gates.detachedReviewGateIds?.[node.stepNumber] ?? [];
    if (!replaces) {
      opened =
        (await context.gateEnforcement?.openDetachedReview(
          context,
          sessionId,
          node,
          gateIds,
          reply
        )) ?? null;
    }
    // Capture persisted fresh target pins; grading must not write the pre-capture review over them.
    const capturedReview = this.chainSessionStore.getReview(sessionId, node.nodeId) ?? opened;
    // The structural grade of the recorded result joins that review (row 3.8).
    const grade = this.collaborators.gradeLateReport;
    const review =
      grade === undefined
        ? capturedReview
        : await grade(context, sessionId, node, capturedReview, reply);
    const runCompleted = await this.chainSessionStore.completeHeldRun(sessionId);
    const after =
      this.chainSessionStore.getSession(sessionId, context.getScopeOptions()) ?? session;
    // A semantic review's instructions and its one resume call, routed by the node's trailer.
    const semanticResume =
      review === null
        ? undefined
        : semanticReviewResume(review, after.chainId, describeDetachedResumeRoute(node));
    const hints = partitionReviewHints(review?.retryHints ?? []);
    const text = describeLandedReport(node, {
      runCompleted,
      held: isRunHeldOpen(after),
      detachedNodes: collectDetachedNodeFacts(context.parsedCommand?.steps, after),
      holds: collectRunHolds(after),
      replaced: replaces,
      ...(review !== null
        ? {
            review: describeDetachedReview(node, {
              chainId: after.chainId,
              attempt: review.attemptCount + 1,
              maxAttempts: review.maxAttempts,
              verdictForm: buildVerdictForm(
                review.gateIds,
                review.prompts,
                new Map(Object.entries(review.gateTiers ?? {})),
                new Map(),
                describeReviewForRender(review).protocol
              ),
              ...(semanticResume !== undefined ? { semanticResume } : {}),
              structuralHints: hints.structural,
              semanticHints: hints.semantic,
            }),
          }
        : {}),
    });
    context.setResponse({
      content: [
        {
          type: 'text',
          text: `${text}\n\nChain: ${after.chainId}`,
        },
      ],
      isError: false,
    });
  }

  /**
   * Answer a detached node's gate review — a `gate_verdict`, or a `gate_action` on an exhausted
   * one (row 4.8) — then let the store complete a run that was only waiting on it. The verdict
   * processor owns what the answer means; nothing here reads or moves the current step.
   */
  private async answerDetachedReview(
    context: PromptRequestContext,
    session: ChainSession,
    node: DetachedNodeFacts,
    kind: 'review-verdict' | 'review-action'
  ): Promise<void> {
    const sessionId = session.sessionId;
    const action = context.mcpRequest.gate_action;
    // Run-level abort and pause are consumed by the executor before any detached review admission.
    if (action === 'abort' || action === 'pause') return;
    const result: DetachedReviewVerdictResult =
      kind === 'review-verdict' || action === undefined
        ? await this.verdictProcessor.processDetachedReviewVerdict(context, session, node.nodeId)
        : await this.verdictProcessor.processDetachedReviewAction(
            context,
            session,
            node.nodeId,
            action
          );
    if (result.kind === 'refused') {
      context.setResponse(this.buildErrorResponse(result.message));
      return;
    }
    this.stepCaptureService.ledgerSubmittedReviewAction(context, sessionId, session);
    this.stepCaptureService.ledgerSubmittedVerdict(context, sessionId, session);
    const runCompleted = await this.chainSessionStore.completeHeldRun(sessionId);
    const after =
      this.chainSessionStore.getSession(sessionId, context.getScopeOptions()) ?? session;
    const text = describeDetachedReviewOutcome(node, {
      ...result,
      runCompleted,
      held: isRunHeldOpen(after),
      detachedNodes: collectDetachedNodeFacts(context.parsedCommand?.steps, after),
      holds: collectRunHolds(after),
    });
    // Only a review still awaiting a verdict has a verdict call to offer. After a FAIL the
    // outcome names the replacement report, and at the retry limit the gate_action.
    const open = after.reviews?.[node.nodeId];
    const semanticResume =
      open?.phase === 'awaiting-verdict'
        ? semanticReviewResume(open, after.chainId, describeDetachedResumeRoute(node))
        : undefined;
    context.setResponse({
      content: [
        {
          type: 'text',
          text: [text, semanticResume ?? '', `Chain: ${after.chainId}`]
            .filter((part) => part !== '')
            .join('\n\n'),
        },
      ],
      isError: false,
    });
  }

  /** The configured evidence mode, or the shipped default when no getter was wired. */
  private resolveEvidenceMode(): HandoffEvidenceMode {
    return this.collaborators.handoffEvidenceMode?.() ?? resolveHandoffEvidenceMode(undefined);
  }

  /**
   * The step a resume addresses, resolved as every record writer resolves it (`recordedStep`):
   * through the renderer over the run's live nodes, so an inserted or contributed node is its own
   * synthesized step. The two-key lookup this replaced (parse step by node id, else by ordinal)
   * handed an inserted `inv-u-*` at ordinal 2 the parse step at ordinal 2 — a delegated `n2` — and
   * refused its answer for lacking `n2`'s trailer, while a delegated remainder node, whose ordinal
   * is past the parse array, was never checked at all (P6.157).
   */
  private resolveResumeStep(
    context: PromptRequestContext,
    currentNodeIdAtStart: string | null,
    currentStepAtStart: number
  ): ChainStepPrompt | undefined {
    const sessionId = context.sessionContext?.sessionId;
    const session =
      sessionId === undefined
        ? undefined
        : this.chainSessionStore.getSession(sessionId, context.getScopeOptions());
    return recordedStep(context, session, currentNodeIdAtStart ?? undefined, currentStepAtStart)
      .step;
  }

  /**
   * Refuse a delegated node's resume that does not carry the brief's `HANDOFF RESULT` trailer.
   *
   * FIRST in `execute`, ahead of the unknowns phase, the lifecycle decision, the gate action and
   * every verdict path, because a refusal must leave the run exactly where it stood: no ledger
   * entry, no mutation, no captured step, no recorded verdict. A resume the server will not
   * accept must not be half-accepted.
   *
   * Two applicability conditions, neither a defensive guard on the decision itself: a resume
   * with no reply has no evidence to check (below); and a step the two-key lookup cannot resolve
   * has no token to expect. `resolveHandoffEvidence` owns the rest — whether the step was
   * delegated at all, and whether the mode in force refuses. The stage classifies nothing.
   *
   * An empty `user_response` is exempt because it captures nothing (R19): the trailer is evidence
   * FOR A CAPTURE, and a reply-less call may only answer a review, apply a remainder, resolve an
   * interrupt. Run-level abort exits before this stage. That exemption once was the guarantee-B
   * bypass — a verdict-only call at
   * a delegated node under a pending review advanced the node with nothing captured. What closes
   * the bypass now is the capture half, not a refusal here: the verdict processor refuses a bare
   * PASS on a review whose node has no captured output (`isStepComplete`, P6.22), so the call
   * that used to advance the node is refused by the owner of verdicts, while the same call
   * answering an EARLIER node's open review is admitted (P6.15).
   *
   * @returns `false` when a refusal response was set and the pipeline must stop.
   */
  private runHandoffEvidencePhase(
    context: PromptRequestContext,
    currentNodeIdAtStart: string | null,
    currentStepAtStart: number
  ): boolean {
    const reply = context.mcpRequest.user_response?.trim() ?? '';
    if (reply.length === 0) {
      return true;
    }

    const step = this.resolveResumeStep(context, currentNodeIdAtStart, currentStepAtStart);
    if (step === undefined) {
      return true;
    }

    const evidence = resolveHandoffEvidence({
      delegated: step.delegated,
      mode: this.resolveEvidenceMode(),
      expectedToken: handoffNodeToken(step),
      reply,
    });
    if (evidence.kind === 'ok') {
      return true;
    }

    context.setResponse(this.buildErrorResponse(describeMissingHandoffEvidence(evidence)));
    return false;
  }

  /**
   * The unknowns half of this stage, in the one order that works (rows 2.1-2.3, P4).
   *
   * Extracted from `execute` as a unit because its five steps are sequenced by a single rule —
   * each one must see the state the previous one wrote — and because leaving them inline put
   * `execute` over the cognitive-complexity limit. Every step is itself a call-through; this
   * method owns the ORDER and nothing else, which is the one thing about this phase that is not
   * expressible anywhere but here:
   *
   * 1. **observations** — ahead of everything, so this call's rendering sees the ledger it just
   *    wrote, and because gate-action and verdict handling below can each exit early. A resume
   *    carrying a gate verdict is exactly where an unknown tends to surface, so applying the
   *    batch later would be silent loss. Entries stamp the step being REPORTED on, not the one
   *    this call advances to, and re-submitting a batch is idempotent (`computeUnknownLedger`).
   * 2. **mutation** — after the ledger write succeeded, so no mutation can ride on a ledger that
   *    was never written, and before the chain-context refresh so the CTA sees the new node list.
   * 3. **remainder** — before the verb that accepts it, so `accept_alternative` can be told
   *    whether the plan LANDED rather than merely arrived.
   * 4. **interrupt verb** — before the interrupt is re-decided, so a `resume` that just cleared
   *    the hold is not immediately re-held by the same still-open unknown. Reversed, the pause
   *    would be unanswerable.
   * 5. **interrupt** — last, so the payload describes the run as it stands after every mutation
   *    this call made.
   *
   * @returns `false` when a refusal response was set and the pipeline must stop.
   */
  private async runUnknownsPhase(
    context: PromptRequestContext,
    sessionId: string,
    sessionContext: SessionContext,
    currentNodeIdAtStart: string | null
  ): Promise<false | DeferredAdvance | undefined> {
    const observationOutcome = await this.applyObservations(
      context,
      sessionId,
      currentNodeIdAtStart ?? ''
    );
    if (observationOutcome.status === 'rejected') {
      this.logExit({ observations: 'rejected' });
      return false;
    }

    const insertedThisCall =
      observationOutcome.status === 'applied'
        ? await this.applyMutation(context, sessionId, observationOutcome)
        : false;

    const remainder = await this.applyRemainder(context, sessionId);
    if (remainder.kind === 'refused') {
      context.setResponse(this.buildErrorResponse(`❌ ${remainder.message}`));
      this.logExit({ remainder: 'refused' });
      return false;
    }
    if (remainder.kind === 'applied') {
      this.refreshTotals(context, sessionId, context.getScopeOptions());
      await this.reviewInsertedNodeAfterRemainder(context, sessionId, sessionContext);
    }

    const resolution = await this.resolveInterrupt(context, sessionId, sessionContext, remainder);
    if (resolution === false) {
      this.logExit({ interruptAction: 'refused' });
      return false;
    }

    await this.raiseInterrupt(context, sessionId, insertedThisCall);
    return resolution;
  }

  /**
   * Re-open an inserted node's unanswered review against the run a remainder just changed
   * (P6.170, R81). Stage 13 opened it from stage 11's walk, which ran before the remainder was
   * applied: after a `replace` it named the gates of the steps the replace dropped. The gate set
   * is `GateEnhancementService.inheritedReviewGateIdsNow`'s; this method only swaps the stored
   * review. A review already answered keeps its gates — its attempts were graded against them.
   */
  private async reviewInsertedNodeAfterRemainder(
    context: PromptRequestContext,
    sessionId: string,
    sessionContext: SessionContext
  ): Promise<void> {
    const service = this.collaborators.gateEnhancementService;
    const nodeId = this.chainSessionStore.getSession(sessionId, context.getScopeOptions())?.state
      .currentNodeId;
    const review =
      typeof nodeId === 'string' ? this.chainSessionStore.getReview(sessionId, nodeId) : undefined;
    if (service === undefined || review?.kind !== 'gate' || review.attemptCount > 0) {
      return;
    }
    const gateIds = await service.inheritedReviewGateIdsNow(context);
    if (gateIds === undefined || sameMembers(gateIds, review.gateIds)) {
      return;
    }
    const authority = context.gateEnforcement;
    if (authority === undefined) {
      throw new Error(
        `The review of ${review.nodeId} must be re-opened after the remainder, but no gate enforcement authority is wired`
      );
    }
    await this.chainSessionStore.clearReview(sessionId, review.nodeId);
    sessionContext.pendingReview = undefined;
    if (context.sessionContext?.pendingReview?.nodeId === review.nodeId) {
      context.sessionContext = { ...context.sessionContext, pendingReview: undefined };
    }
    await authority.createReviewForStep(context, sessionContext, gateIds);
    context.diagnostics.info(this.name, 'Inserted node review re-derived after remainder', {
      nodeId: review.nodeId,
      from: review.gateIds,
      to: gateIds,
    });
  }

  /**
   * Thin call-through to `GateEnhancementService.ensurePostAdvanceReview` (P5-F6) — the decision
   * of whether a step-targeted gate needs a fresh review lives there, this stage only supplies
   * the post-advance `context`/`sessionContext` and the guard against a missing session context.
   *
   * Called from every mutually-exclusive exit branch that can follow an advance within this
   * request (deferred-verdict early exit, pending-review-verdict early exit, and the full capture
   * fall-through) — exactly one fires per call, so this never runs twice for the same request.
   * The interrupt is re-measured here for the same reason: see {@link remeasureInterrupt}; so is
   * the injection decision, after the review, so it reads the review the rendered step carries.
   */
  private async ensurePostAdvanceReview(
    context: PromptRequestContext,
    unmovedNodeId?: string
  ): Promise<void> {
    this.remeasureInterrupt(context);
    const service = this.collaborators.gateEnhancementService;
    // An answer that moved nothing has no step to review after the advance: a phase-guard hold
    // leaves its structural review to stage 19, and a held PASS is the verdict this call already
    // gave. A gate review opened here would ask for it again.
    if (
      service !== undefined &&
      context.sessionContext !== undefined &&
      unmovedNodeId === undefined
    ) {
      await service.ensurePostAdvanceReview(context, context.sessionContext);
    }
    this.redecideInjection(context);
  }

  /**
   * Grade the answer this call captured, through the phase guard's grader the builder wires
   * (`PhaseGuardVerificationStage.gradeAnswer`, R170). The grade and every rule in it are the
   * phase guard's; this stage reads only the node it holds.
   *
   * @returns the node the run must stay on, or undefined when nothing holds it (no grader wired,
   *   nothing graded, the answer passed, `warn` mode, or no captured node).
   */
  private gradeAnswer(context: PromptRequestContext): string | undefined {
    const grade = this.collaborators.gradeAnswer?.(context);
    return grade?.kind === 'evaluated' ? grade.holdsNodeId : undefined;
  }

  /**
   * Hand stage 14 the node the run stands on AFTER the advance, so the injection decision is the
   * rendered step's (R144). A run standing on no node renders no step, and keeps the decision.
   */
  private redecideInjection(context: PromptRequestContext): void {
    const redecide = this.collaborators.redecideInjection;
    const sessionId = context.sessionContext?.sessionId;
    if (redecide === undefined || sessionId === undefined) {
      return;
    }
    const session = this.chainSessionStore.getSession(sessionId, context.getScopeOptions());
    const currentNodeId = session?.state.currentNodeId;
    if (session === undefined || currentNodeId === null || currentNodeId === undefined) {
      return;
    }
    redecide(context, {
      currentStep: currentOrdinal(session.state.nodes, currentNodeId),
      currentNodeId,
    });
  }

  /**
   * Re-decide this call's interrupt from the node the run stands on AFTER the advance (P6.195,
   * R95). `raiseInterrupt` decides before the capture advances, so on an advancing call its
   * "remaining" counted the node the reply renders; the retry render, which does not advance,
   * already excluded it. Re-deciding here gives both one meaning: the nodes after the rendered one.
   * A call that did not advance stands where it did, and re-deciding changes nothing.
   */
  private remeasureInterrupt(context: PromptRequestContext): void {
    const raised = context.state.session.chainInterrupt;
    const sessionId = context.sessionContext?.sessionId;
    const session =
      sessionId === undefined
        ? undefined
        : this.chainSessionStore.getSession(sessionId, context.getScopeOptions());
    if (raised === undefined || session === undefined) {
      return;
    }
    context.state.session.chainInterrupt = decideInterrupt({
      ledger: session.unknownsLedger ?? [],
      nodes: session.state.nodes,
      currentNodeId: session.state.currentNodeId,
      pauseOnBlocking: raised.paused,
    });
  }

  /**
   * Hand any declared unknown observations to the processor.
   *
   * @returns `rejected` when the batch was rejected and a tool-result error was set, meaning
   *   the stage must stop; `applied` (carrying the delta and the resulting ledger) when the
   *   batch landed; `none` when this call declared nothing. Non-validation failures
   *   (persistence) propagate untouched.
   */
  private async applyObservations(
    context: PromptRequestContext,
    sessionId: string,
    nodeId: string
  ): Promise<ObservationOutcome> {
    const observations = context.mcpRequest.observations;
    if (observations === undefined || observations.length === 0) {
      return { status: 'none' };
    }

    try {
      const ledger = await this.unknownObservationProcessor.applyObservations(
        context,
        sessionId,
        nodeId,
        observations
      );
      return { status: 'applied', ledger, delta: observations };
    } catch (error) {
      if (error instanceof UnknownObservationValidationError) {
        context.setResponse(this.buildErrorResponse(`❌ Error: ${error.message}`));
        return { status: 'rejected' };
      }
      throw error;
    }
  }

  /**
   * Ask the mutation policy what this call's observation delta should change about the run's
   * remaining node list, and apply its answer through the session store.
   *
   * Thin orchestration by construction: the decision is `decideMutation`'s (pure, in
   * `decisions/mutation/`), the write is `ChainSessionStore`'s, and this method owns only the
   * translation between them plus the log line. Both store operations report a refusal by
   * returning a falsy value rather than throwing — a refusal is a logged no-op here, never an
   * error surfaced to the client, because the mutation is advisory (D6): a run that could not
   * insert its investigation step is still a valid run.
   */
  private async applyMutation(
    context: PromptRequestContext,
    sessionId: string,
    outcome: {
      readonly ledger: readonly UnknownLedgerEntry[];
      readonly delta: readonly UnknownObservation[];
    }
  ): Promise<boolean> {
    const scopeOptions = context.getScopeOptions();
    const session = this.chainSessionStore.getSession(sessionId, scopeOptions);
    if (session === undefined) {
      return false;
    }

    const nodes = session.state.nodes;
    const insertedNodes = nodes.filter((node) => node.origin === 'inserted');
    const decision = decideMutation({
      delta: outcome.delta,
      ledger: outcome.ledger,
      nodes,
      currentNodeId: session.state.currentNodeId,
      // Both cap inputs are derived from the persisted node rows, never from in-memory
      // bookkeeping: `origin`/`origin_unknown_id` reconstruct on a cold load, so a resumed run
      // enforces the same caps as one that never dropped out of memory.
      insertedCount: insertedNodes.length,
      // Per declaration (R127): a re-opened unknown's step from before it was resolved is not
      // counted, so it can get a new one.
      insertedUnknownIds: [...investigatedUnknownIds(outcome.ledger, nodes, 'inserted')],
      // Read off the run's stored blueprint, not off `mcpRequest`: a Workflow IR is submitted on
      // the run's FIRST call and every later step is its own MCP call carrying only a chain_id.
      // The blueprint is the one run-scoped record of the submission that survives that gap, and
      // it survives a cold load with it.
      ...resolveDeclaredInsertionCap(
        this.chainSessionStore.getSessionBlueprint(sessionId, scopeOptions)
      ),
    });

    const applied = await this.performMutation(sessionId, decision);

    context.diagnostics.info(this.name, 'Adaptive mutation decision', {
      sessionId,
      kind: decision.kind,
      ...(decision.kind === 'none' ? { reason: decision.reason } : {}),
      applied,
    });
    this.logger.debug(
      `[ChainMutation] session ${sessionId}: ${describeMutation(decision)} (applied=${applied})`
    );

    if (applied) {
      this.refreshTotals(context, sessionId, scopeOptions);
    }

    // Only an INSERTION is reported back, not any applied mutation: the caller uses this to
    // decide whether to raise the hard pause (D-2), and the pause point is the inserted
    // investigation node (OQ-1). A skip changes the plan without stopping it.
    return applied && decision.kind === 'insert_investigation';
  }

  /**
   * Hand this call's `remainder` to the processor, if it carried one (row 2.3).
   *
   * Thin: entitlement, IR validation and the store write all belong to {@link RemainderProcessor};
   * this method owns the session lookup and the absent-collaborator case. The processor is
   * optional so an `PromptRequestContext`-less harness need not construct the Workflow IR port — and
   * absent, a submitted remainder is REFUSED rather than ignored. A silent drop here would be the
   * argument-allowlist failure again: typechecked at every layer, dead on the wire, and reported
   * as success.
   */
  private async applyRemainder(
    context: PromptRequestContext,
    sessionId: string
  ): Promise<RemainderApplication> {
    const submission = context.mcpRequest.remainder;
    if (submission === undefined) {
      return { kind: 'none' };
    }
    const processor = this.collaborators.remainderProcessor;
    if (processor === undefined) {
      return {
        kind: 'refused',
        message: 'remainder refused: this server was built without remainder support.',
      };
    }
    const session = this.chainSessionStore.getSession(sessionId, context.getScopeOptions());
    if (session === undefined) {
      return { kind: 'refused', message: 'remainder refused: the run is no longer active.' };
    }
    return await processor.apply(sessionId, session, submission);
  }

  /**
   * Route an interrupt-resolution verb to the verdict processor and turn a refusal into the
   * tool-result error the submitter reads (row 2.2).
   *
   * @returns `false` when the pipeline must stop because a refusal response was set.
   */
  private async resolveInterrupt(
    context: PromptRequestContext,
    sessionId: string,
    sessionContext: SessionContext,
    remainder: RemainderApplication
  ): Promise<false | DeferredAdvance | undefined> {
    const action = context.mcpRequest.gate_action;
    if (!isInterruptResolutionAction(action)) {
      return undefined;
    }

    const resolution = await this.verdictProcessor.resolveUnknownInterrupt(
      context,
      sessionId,
      action,
      sessionContext,
      remainder.kind === 'applied'
    );

    if (resolution.kind === 'refused') {
      context.setResponse(this.buildErrorResponse(`❌ ${resolution.message}`));
      return false;
    }
    return resolution.deferredAdvance;
  }

  /**
   * Ask the interrupt policy what this run owes its caller, publish the answer on `context`,
   * and — when the run is holding — raise the synthetic review that stops it (row 2.1).
   *
   * Thin, like `applyMutation` beside it: the decision is `decideInterrupt`'s (pure, in
   * `decisions/mutation/`), the write is `ChainSessionStore`'s, the rendering is
   * `ResponseAssembler`'s. This method owns the translation and one judgement the pure module
   * cannot make — see `resolveEffectivePause`.
   *
   * The interrupt is put on `context.state.session` rather than mutated into any existing
   * structure, per the pipeline-state rule.
   */
  private async raiseInterrupt(
    context: PromptRequestContext,
    sessionId: string,
    insertedThisCall: boolean,
    heldAnswer = false
  ): Promise<void> {
    const scopeOptions = context.getScopeOptions();
    const session = this.chainSessionStore.getSession(sessionId, scopeOptions);
    if (session === undefined) {
      return;
    }

    const pending = this.stepReviewOf(session);
    if (heldAnswer && pending !== undefined && isUnknownInterruptPending(pending)) {
      await this.chainSessionStore.clearReview(sessionId, pending.nodeId);
      if (context.sessionContext !== undefined) delete context.sessionContext.pendingReview;
    }
    const ordinaryHolding = pending !== undefined && !isUnknownInterruptPending(pending);
    const position = currentOrdinal(session.state.nodes, session.state.currentNodeId);
    const next =
      session.state.nodes[context.mcpRequest.gate_action === 'skip' ? position - 1 : position];
    const deferredInsertion =
      !isInterruptResolutionAction(context.mcpRequest.gate_action) &&
      next?.origin === 'inserted' &&
      this.chainSessionStore.getStepState(sessionId, next.id) === undefined &&
      session.unknownsLedger?.some(
        (unknown) =>
          unknown.id === next.originUnknownId && unknown.state === 'active' && unknown.blocking
      ) === true;
    const alreadyHolding = isUnknownInterruptPending(this.stepReviewOf(session));
    const interrupt = decideInterrupt({
      ledger: session.unknownsLedger ?? [],
      nodes: session.state.nodes,
      currentNodeId: session.state.currentNodeId,
      pauseOnBlocking:
        !ordinaryHolding &&
        !heldAnswer &&
        this.resolveEffectivePause(
          sessionId,
          scopeOptions,
          insertedThisCall || deferredInsertion,
          alreadyHolding
        ),
    });
    if (interrupt === undefined) {
      return;
    }

    context.state.session.chainInterrupt = interrupt;

    if (interrupt.paused && !alreadyHolding) {
      const review = buildUnknownInterruptReview(interrupt, session.state.currentNodeId);
      await this.chainSessionStore.setPendingGateReview(sessionId, review);
      // Stage 18 skips step execution on a pending review, so the response is the interrupt
      // alone (D-2). It reads `sessionContext`, not the store, and `alignSessionContext` above
      // ran before this review existed — without this line the run holds in storage while this
      // call still renders the next step. Same two-write shape as the phase-guard stage.
      if (context.sessionContext !== undefined) {
        context.sessionContext = { ...context.sessionContext, pendingReview: review };
      }
    }

    context.diagnostics.info(this.name, 'Chain interrupt raised', {
      sessionId,
      unknownId: interrupt.unknownId,
      paused: interrupt.paused,
      affectedStepIds: interrupt.affectedStepIds.length,
    });
  }

  /**
   * Whether THIS call should leave the run holding on the synthetic review.
   *
   * `decideInterrupt` answers "is the run blocked", which is true on every step while an unknown
   * stays open. The PAUSE cannot follow that shape: re-raising it after the caller answered
   * would hold the run again on the next call, and the call after that, with no verb able to
   * clear it — a livelock, not a supervision knob.
   *
   * The pause is therefore bound to the two states where the run is genuinely stopped:
   *
   * - an inserted investigation still awaits dispatch, including one an ordinary review deferred;
   *   the captured reporting node stays current until the synthetic hold is released;
   * - the synthetic review is ALREADY pending — the run is holding right now, so the payload
   *   must say `paused: true` rather than describing a soft interrupt.
   *
   * `gate_action: 'resume'` and `'accept_alternative'` carry no observations, so neither can
   * insert, and both clear the review before this runs (row 2.2) — which is precisely why
   * answering the interrupt lets the run continue while the unknown is still open.
   */
  private resolveEffectivePause(
    sessionId: string,
    scopeOptions: ReturnType<PromptRequestContext['getScopeOptions']>,
    insertedThisCall: boolean,
    alreadyHolding: boolean
  ): boolean {
    if (!insertedThisCall && !alreadyHolding) {
      return false;
    }
    return resolveDeclaredPauseOnBlocking(
      this.chainSessionStore.getSessionBlueprint(sessionId, scopeOptions)
    );
  }

  /**
   * Execute one decided mutation. Returns whether the run's node list actually changed —
   * `false` covers both `kind:'none'` and a store refusal, which the caller logs rather than
   * raises.
   */
  private async performMutation(sessionId: string, decision: ChainMutation): Promise<boolean> {
    if (decision.kind === 'insert_investigation') {
      // The node id is minted inside the store (`mintInsertionId` with base `inv-<unknownId>`),
      // not here: id minting is part of the never-renumber contract the node list owns.
      const inserted = await this.chainSessionStore.insertNodeAfter(
        sessionId,
        decision.afterNodeId,
        {
          stepName: buildInvestigationStepName(decision.statement),
          promptId: INVESTIGATION_PROMPT_ID,
          origin: 'inserted',
          unknownId: decision.unknownId,
        }
      );
      return inserted !== null;
    }

    if (decision.kind === 'skip_node') {
      return await this.chainSessionStore.markNodeSkipped(
        sessionId,
        decision.nodeId,
        decision.unknownId
      );
    }

    return false;
  }

  /**
   * Re-publish the run's totals after a mutation changed the node list.
   *
   * `alignSessionContext` above ran against the PRE-mutation list, and several paths out of
   * this stage (gate action, deferred verdict, pending review) return before
   * `StepCaptureService.syncSessionContext` would refresh it. Without this, the footer on an
   * insertion call renders "2/2" for a run that now has three nodes. The current ordinal is
   * deliberately re-derived too but cannot move: an insertion lands strictly after the current
   * node and a skip targets a strictly-ahead node, so both leave the run standing where it was.
   */
  private refreshTotals(
    context: PromptRequestContext,
    sessionId: string,
    scopeOptions: ReturnType<PromptRequestContext['getScopeOptions']>
  ): void {
    const session = this.chainSessionStore.getSession(sessionId, scopeOptions);
    if (session === undefined || context.sessionContext === undefined) {
      return;
    }
    context.sessionContext = {
      ...context.sessionContext,
      currentStep: currentOrdinal(session.state.nodes, session.state.currentNodeId),
      totalSteps: totalOf(session.state.nodes),
    };
  }

  private buildErrorResponse(message: string): ToolResponse {
    return {
      content: [{ type: 'text', text: message }],
      isError: true,
    };
  }

  /**
   * Align pipeline session context with manager state.
   * Important for gate reviews where session state may have changed.
   */
  private alignSessionContext(
    context: PromptRequestContext,
    sessionContext: SessionContext,
    session: NonNullable<ReturnType<ChainSessionService['getSession']>>,
    currentStepAtStart: number
  ): void {
    const updatedSessionContext: SessionContext = {
      sessionId: sessionContext.sessionId,
      isChainExecution: sessionContext.isChainExecution,
    };
    if (sessionContext.chainId !== undefined) {
      updatedSessionContext.chainId = sessionContext.chainId;
    }
    updatedSessionContext.currentStep = currentStepAtStart;
    updatedSessionContext.currentNodeId = session.state.currentNodeId;
    updatedSessionContext.totalSteps = totalOf(session.state.nodes);
    const pendingReview = this.stepReviewOf(session) ?? sessionContext.pendingReview;
    if (pendingReview !== undefined) {
      updatedSessionContext.pendingReview = pendingReview;
    }
    if (sessionContext.previousStepResult !== undefined) {
      updatedSessionContext.previousStepResult = sessionContext.previousStepResult;
    }
    if (sessionContext.previousStepQualityScore !== undefined) {
      updatedSessionContext.previousStepQualityScore = sessionContext.previousStepQualityScore;
    }

    context.sessionContext = updatedSessionContext;
  }
}

/**
 * The submission-declared insertion cap, as a spreadable fragment of `DecideMutationInput`.
 *
 * Returns `{}` rather than `{ maxInsertions: undefined }` when nothing was declared, because
 * `exactOptionalPropertyTypes` distinguishes the two and only the first means "server default".
 */
function resolveDeclaredInsertionCap(blueprint: SessionBlueprint | undefined): {
  maxInsertions?: number;
} {
  const declared = blueprint?.parsedCommand.budget?.maxInsertions;
  return declared !== undefined ? { maxInsertions: declared } : {};
}

/**
 * The submission-declared `budget.pauseOnBlocking`, read back off the run's blueprint (D-2).
 *
 * Same source and same reason as {@link resolveDeclaredInsertionCap}: a Workflow IR or a YAML
 * chain declares the knob on the run's FIRST call, and every later step is its own MCP call
 * carrying only a `chain_id` — the blueprint is the one run-scoped record of the submission that
 * survives that gap, and it survives a cold load with it.
 *
 * Returns a plain `boolean`, not the `{}`-or-`{key}` fragment its sibling returns. The cap has to
 * keep "declared 0" distinguishable from "declared nothing" because 0 and the server default
 * differ; this knob has no server default to narrow, so absent and explicit-`false` are the same
 * posture and collapsing them here is the honest projection rather than a lost distinction.
 *
 * Exported for the unit test that pins the two directions. Its production consumer is the
 * interrupt call in row 2.1 — until that lands, this readback is exercised by the test alone.
 */
export function resolveDeclaredPauseOnBlocking(blueprint: SessionBlueprint | undefined): boolean {
  return blueprint?.parsedCommand.budget?.pauseOnBlocking === true;
}

/**
 * The synthetic review that holds a hard-paused run (D-2).
 *
 * Built here rather than in `decisions/` for the reason the phase-guard stage builds its own:
 * a `PendingGateReview` is a STORAGE record with a rendered `combinedPrompt`, and the pure
 * policy neither knows the run's identity nor renders text.
 *
 * `maxAttempts: 1` — this review is not a quality bar being retried; it is a hold with a fixed
 * set of exits, and an attempt counter would render "(attempt 1/3)" on a prompt that has no
 * second attempt. `prompts: []` for the same reason: there is no gate criterion to display, and
 * the resolution vocabulary is rendered by `ResponseAssembler` from the interrupt itself, which
 * is the one place it can name the affected steps and the remaining plan.
 *
 * Keyed by the node the run holds on (R8): a run standing past its last node names none, and the
 * store refuses a review with no node rather than guessing one.
 */
function buildUnknownInterruptReview(
  interrupt: ChainInterrupt,
  nodeId: string | null
): PendingGateReview {
  return {
    ...(nodeId !== null ? { nodeId } : {}),
    combinedPrompt: `A blocking unknown stopped this run: ${interrupt.statement}`,
    gateIds: [UNKNOWN_INTERRUPT_GATE_ID],
    prompts: [],
    createdAt: Date.now(),
    attemptCount: 0,
    maxAttempts: 1,
    metadata: {
      source: 'unknown-interrupt',
      unknownId: interrupt.unknownId,
      affectedStepIds: interrupt.affectedStepIds,
    },
  };
}

/** Human-legible step name for an inserted investigation node, statement truncated. */
function buildInvestigationStepName(statement: string): string {
  const trimmed = statement.trim();
  const fragment =
    trimmed.length > INSERTED_STEP_NAME_STATEMENT_LIMIT
      ? `${trimmed.slice(0, INSERTED_STEP_NAME_STATEMENT_LIMIT - 1)}…`
      : trimmed;
  return `Investigate: ${fragment}`;
}

/** One-line description of a decision, including the named reason when nothing fired. */
function describeMutation(decision: ChainMutation): string {
  if (decision.kind === 'insert_investigation') {
    return `insert_investigation after ${decision.afterNodeId} for unknown ${decision.unknownId}`;
  }
  if (decision.kind === 'skip_node') {
    return `skip_node ${decision.nodeId} for unknown ${decision.unknownId}`;
  }
  return `none (${decision.reason})`;
}

/** Whether two gate lists hold the same ids, in any order. PURE. */
function sameMembers(left: readonly string[], right: readonly string[]): boolean {
  const members = new Set(right);
  return left.length === right.length && left.every((id) => members.has(id));
}
