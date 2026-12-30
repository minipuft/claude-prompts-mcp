// @lifecycle canonical - Captures step results (placeholder or real) in chain sessions.

import { projectBypassSummaries } from '../../gates/services/gate-verdict-summary.js';
import { handoffNodeToken, resolveHandoffEvidenceReason } from '../delegation/handoff-contract.js';
import { planNodeDrivenRender } from '../operators/node-step-projection.js';
import { requiredToolReviewGateIds } from '../pipeline/decisions/gates/ground-truth-coverage.js';
import { hasSemanticReviewRequirements } from '../pipeline/decisions/gates/semantic-review-context.js';
import {
  hasStructuralFinding,
  standingStructuralFailures,
} from '../pipeline/decisions/gates/structural-review-composition.js';
import { isUnknownInterruptPending } from '../pipeline/decisions/mutation/interrupt-policy.js';
import { buildPipelineHookContext } from '../pipeline/hook-context.js';

import type { Logger } from '#infra/logging/index.js';
import type {
  ExecutionRecordAppendInput,
  ExecutionRecordStore,
} from '#modules/chains/execution-record-store.js';
import type { GateReview, InputRequiredReason } from '#shared/types/chain-execution.js';
import type {
  ChainSession,
  ChainSessionService,
  HookRegistryPort,
  McpNotificationEmitterPort,
} from '#shared/types/index.js';
import type { DeferredAdvance } from '../../gates/services/gate-verdict-processor.js';
import type { PromptRequestContext, SessionContext } from '../context/index.js';
import type { ChainStepPrompt } from '../operators/types.js';

import { isConversationPaused, RunOperationRefusedError } from '#shared/types/chain-session.js';
import {
  currentOrdinal,
  nodeIdAt,
  ordinalOf,
  parseStepForNode,
  totalOf,
} from '#shared/utils/node-order.js';

const PLACEHOLDER_SOURCE = 'StepResponseCaptureStage';

/**
 * The step a capture call is acting on, carried as identity + position together.
 *
 * Both are needed and neither derives the other cheaply here: the store is addressed by
 * `nodeId`, while placeholder text, output mappings and diagnostics are all positional.
 */
export interface StepTarget {
  readonly ordinal: number;
  readonly nodeId: string;
}

/**
 * Refuse a capture-path write on a conversation-paused run before anything is written. The store
 * refuses its own mutators, but the execution-record appends below write past it, so every public
 * capture entry checks here first.
 */
function refusePausedCapture(session: ChainSession): void {
  if (isConversationPaused(session))
    throw new RunOperationRefusedError(session.sessionId, 'conversation-paused');
}

/** Supplied response intent addresses the current step, including a defined canonical empty body. */
export function projectCurrentResponseTarget(
  session: ChainSession,
  currentStepAtStart: number
): StepTarget | undefined {
  return resolveCaptureTarget(session, currentStepAtStart, true);
}

/**
 * Resolve which step this call captures for, as BOTH the identity the store addresses by and
 * the position everything else in the pipeline still speaks.
 *
 * - user_response present: capture for the CURRENT step (the one just rendered)
 * - otherwise: capture a placeholder for the PREVIOUS step
 *
 * Returns undefined when the position falls outside the run — before its first step, past its
 * last, or on no node at all. All three mean "nothing to capture", and collapsing them here
 * keeps the decision in one place instead of three guards at the call site.
 */
function resolveCaptureTarget(
  session: ChainSession,
  currentStepAtStart: number,
  hasUserResponseForCapture: boolean
): StepTarget | undefined {
  const ordinal = hasUserResponseForCapture ? currentStepAtStart : currentStepAtStart - 1;
  const totalSteps = totalOf(session.state.nodes);
  if (totalSteps > 0 && ordinal > totalSteps) {
    return undefined;
  }
  const nodeId = nodeIdAt(session.state.nodes, ordinal);
  return nodeId === null ? undefined : { ordinal, nodeId };
}

/** A released hold advances only past its completed real capture, with its output still retained. */
export function resolveCompletedCaptureAdvance(
  session: ChainSession,
  nodeId: string,
  results: unknown
): DeferredAdvance | undefined {
  const completed = session.state.stepStates?.get(nodeId);
  const output =
    results !== null && typeof results === 'object'
      ? (results as Record<string, unknown>)[String(ordinalOf(session.state.nodes, nodeId))]
      : undefined;
  return session.state.currentNodeId === nodeId &&
    completed?.state === 'completed' &&
    completed.isPlaceholder === false &&
    typeof output === 'string' &&
    output.length > 0 &&
    reviewHolding(session, nodeId) === undefined
    ? { sessionId: session.sessionId, nodeId, reason: 'captured' }
    : undefined;
}

/**
 * Input from verdict processing that affects step capture behavior.
 */
export interface StepCaptureInput {
  /** User response content (may have been consumed by verdict processing) */
  readonly userResponse: string | undefined;
  /** Whether a PASS verdict already advanced the step this call */
  readonly passClearedThisCall: boolean;
}

/**
 * Captures chain step results for STDIO transport compatibility.
 *
 * Records placeholder results to enable `{{previous_step_result}}` references
 * in downstream steps. Handles both placeholder capture (no user response)
 * and real response capture (user provided content).
 *
 * Extracted from StepResponseCaptureStage.
 */
export class StepCaptureService {
  constructor(
    private readonly chainSessionStore: ChainSessionService,
    private readonly logger: Logger,
    /**
     * Ledger writer for the step rows (S8). Optional, matching the
     * pipeline stages that hold the same store: absent, capture still happens, just unledgered.
     */
    private readonly executionRecordStore: ExecutionRecordStore | null = null,
    /**
     * Hook fan-out and client push for the step-completed fact. Optional for the same reason
     * the record store is: a pipeline built without them still captures, just unannounced.
     */
    private readonly hookRegistry?: HookRegistryPort,
    private readonly notificationEmitter?: McpNotificationEmitterPort
  ) {}

  /**
   * Capture a step result and optionally advance the chain.
   *
   * Determines target step, checks eligibility, writes placeholder or real response, and
   * returns the advance past it unless a pending gate review holds it. The caller applies that
   * advance through `GateVerdictProcessor.applyDeferredAdvance`, the one place the run's move
   * past a step is announced (R25) — so a capture a review holds announces nothing.
   */
  async captureStep(
    context: PromptRequestContext,
    sessionId: string,
    session: ChainSession,
    sessionContext: SessionContext,
    currentStepAtStart: number,
    input: StepCaptureInput
  ): Promise<DeferredAdvance | undefined> {
    refusePausedCapture(session);
    const captureResponse =
      input.userResponse !== undefined && input.userResponse.length > 0
        ? input.userResponse
        : undefined;
    const hasUserResponseForCapture = captureResponse !== undefined;

    const target = resolveCaptureTarget(session, currentStepAtStart, hasUserResponseForCapture);
    if (target === undefined) {
      return undefined;
    }

    const existingState = this.chainSessionStore.getStepState(sessionId, target.nodeId);
    const hasSavedAnswer = existingState?.state === 'completed' && !existingState.isPlaceholder;
    if (
      this.refusesCorrection(
        context,
        session,
        target,
        { ...input, userResponse: captureResponse },
        hasSavedAnswer
      )
    ) {
      return undefined;
    }

    if (existingState?.state === 'completed' && existingState.isPlaceholder === true) {
      if (captureResponse !== undefined) {
        return this.replaceplaceholderWithReal(
          context,
          sessionId,
          session,
          sessionContext,
          target,
          captureResponse,
          input.passClearedThisCall
        );
      }
      return undefined;
    }

    try {
      let advance: DeferredAdvance | undefined;
      if (captureResponse !== undefined) {
        advance = await this.captureRealAndAdvance(
          context,
          session,
          target,
          captureResponse,
          input.passClearedThisCall,
          hasSavedAnswer
        );
      } else {
        await this.capturePlaceholder(
          sessionId,
          session.chainId,
          target,
          totalOf(session.state.nodes)
        );
      }

      this.syncSessionContext(context, sessionId, sessionContext);
      return advance;
    } catch (error) {
      if (error instanceof Error) {
        this.logger.error(`Failed to capture previous step result: ${error.message}`);
      }
      throw error;
    }
  }

  private refusesCorrection(
    context: PromptRequestContext,
    session: ChainSession,
    target: StepTarget,
    input: StepCaptureInput,
    hasSavedAnswer: boolean
  ): boolean {
    if (this.keepsAnswerForExhaustedShell(context, session, target, input.userResponse))
      return true;

    // An exhausted review can keep its first answer for skip and refuses replacements.
    if (!hasSavedAnswer || this.canReplaceCompletedResponse(context, session, target, input)) {
      return false;
    }
    this.acknowledgeKeptAnswer(context, session, target, input.userResponse);
    return true;
  }

  private keepsAnswerForExhaustedShell(
    context: PromptRequestContext,
    session: ChainSession,
    target: StepTarget,
    submitted: string | undefined
  ): boolean {
    const check = session.pendingShellVerification;
    if (
      submitted === undefined ||
      check?.nodeId !== target.nodeId ||
      check.attemptCount < check.maxAttempts
    ) {
      return false;
    }
    if (context.mcpRequest.gate_action === undefined) {
      context.state.session.keptAnswerOrdinal = target.ordinal;
    }
    return true;
  }

  private acknowledgeKeptAnswer(
    context: PromptRequestContext,
    session: ChainSession,
    target: StepTarget,
    submitted: string | undefined
  ): void {
    const saved = context.state.session.chainContext?.['step_results'] as
      Record<number, string> | undefined;
    if (
      submitted !== undefined &&
      submitted !== saved?.[target.ordinal] &&
      session.reviews?.[target.nodeId] !== undefined &&
      context.mcpRequest.gate_action === undefined
    ) {
      context.state.session.keptAnswerOrdinal = target.ordinal;
      // Those checks graded the submitted replacement, while the review kept the saved answer.
      if (context.state.gates.verdictCheckOutput?.nodeId === target.nodeId) {
        delete context.state.gates.verdictCheckOutput;
      }
    }
  }

  private canReplaceCompletedResponse(
    context: PromptRequestContext,
    session: ChainSession,
    target: StepTarget,
    input: StepCaptureInput
  ): boolean {
    if (input.userResponse === undefined || input.userResponse.length === 0) return false;
    // Text sent with a gate_action is a note on the action, never a replacement answer.
    if (context.mcpRequest.gate_action !== undefined) return false;
    if (input.passClearedThisCall) return true;
    const review = this.chainSessionStore.getReview(session.sessionId, target.nodeId);
    if (review?.phase === 'exhausted') return false;
    const issued = review?.semanticContext;
    const saved = context.state.session.chainContext?.['step_results'] as
      Record<number, string> | undefined;
    return (
      (issued?.nodeId === target.nodeId && issued.target === undefined) ||
      this.acceptsShellRetry(session, target.nodeId) ||
      this.acceptsCheckRetry(context, review) ||
      (input.userResponse !== saved?.[target.ordinal] &&
        this.acceptsReviewCorrection(context, review))
    );
  }

  /** A held inline shell check with attempts left takes a corrected answer, with or without a verdict. */
  private acceptsShellRetry(session: ChainSession | undefined, nodeId: string): boolean {
    const check = session?.pendingShellVerification;
    return check?.nodeId === nodeId && check.attemptCount < check.maxAttempts;
  }

  /** Reminder and structural reviews can take a correction separately from its verdict. */
  private acceptsReviewCorrection(
    context: PromptRequestContext,
    review: GateReview | undefined
  ): boolean {
    if (review === undefined || review.kind === 'detached' || review.phase !== 'awaiting-verdict') {
      return false;
    }
    if (isUnknownInterruptPending(review)) return false;
    const semantic = review.semanticContext;
    const alone = context.getGateVerdict() === undefined;
    // A judged output is replaced only while its section check still fails: nothing was judged yet.
    if (semantic !== undefined && hasSemanticReviewRequirements(semantic)) {
      return alone && standingStructuralFailures(review).length > 0;
    }
    return hasStructuralFinding(review) || alone;
  }

  private acceptsCheckRetry(
    context: PromptRequestContext,
    review: GateReview | undefined
  ): boolean {
    return (
      review?.kind === 'gate' &&
      review.phase === 'awaiting-verdict' &&
      context.getGateVerdict() === undefined &&
      requiredToolReviewGateIds(review).length > 0
    );
  }

  /**
   * Move a run past a DETACHED node the parent resumed without waiting for (Tier 4).
   *
   * The node's output does not exist yet, so it is recorded the way a response-less call has
   * always recorded one — a placeholder, completed — and the run advances past it. The placeholder
   * is what keeps the node OWED: `unreportedDetachedNodeIds` counts a spawned node until it holds
   * a real output, which {@link recordDetachedReport} writes over this placeholder when the
   * worker's result lands. Advancing past the run's last node this way leaves the run held open
   * rather than completed — the store's completion guard decides that, not this method.
   */
  async passDetachedNode(
    context: PromptRequestContext,
    sessionId: string,
    session: ChainSession,
    sessionContext: SessionContext,
    target: StepTarget,
    options: {
      /** The node already holds its reported result (row 4.8): pass it without a placeholder. */
      readonly keepRecordedOutput?: boolean;
    } = {}
  ): Promise<void> {
    refusePausedCapture(session);
    if (options.keepRecordedOutput !== true) {
      await this.capturePlaceholder(
        sessionId,
        session.chainId,
        target,
        totalOf(session.state.nodes)
      );
    }
    await this.chainSessionStore.advanceStep(sessionId, target.nodeId);
    this.syncSessionContext(context, sessionId, sessionContext);
  }

  /**
   * Record a detached node's LATE result on that node — not on the step the run stands on.
   *
   * The same writes an ordinary capture makes for a real output (store, completed lifecycle,
   * capture-time execution record with its `handoff_evidence`, the step-complete announcement),
   * with two deliberate omissions. It does not advance: the run passed this node when the parent
   * moved on, and advancing again would move the CURRENT step. And it does not publish
   * `capturedStep`, which tells the phase-guard stage which output this call graded — a late
   * report is not the current step's answer, and grading it there would raise a review on a step
   * that has not been answered.
   */
  async recordDetachedReport(
    context: PromptRequestContext,
    sessionId: string,
    session: ChainSession,
    target: StepTarget,
    reply: string
  ): Promise<void> {
    refusePausedCapture(session);
    const originalReview = this.chainSessionStore.getReview(sessionId, target.nodeId);
    const review = this.reviewForCapture(context, originalReview, reply, false);
    const recorded = await this.chainSessionStore.updateSessionState(
      sessionId,
      target.nodeId,
      reply,
      {
        isPlaceholder: false,
        source: 'detached_report',
        capturedAt: Date.now(),
        outputMapping: this.getStepOutputMapping(context, session, target),
      }
    );
    if (!recorded) throw new Error(`Output capture refused for node '${target.nodeId}'`);
    const completed = await this.chainSessionStore.completeStep(sessionId, target.nodeId, {
      preservePlaceholder: false,
    });
    if (!completed) throw new Error(`Output completion refused for node '${target.nodeId}'`);
    await this.bindCapturedReview(context, sessionId, review, reply);
    this.ledgerCapturedStep(context, sessionId, session.chainId, target, reply);
    await this.announceStepComplete(context, session.chainId, target, reply);
  }

  private async capturePlaceholder(
    sessionId: string,
    chainId: string,
    target: StepTarget,
    totalSteps: number
  ): Promise<void> {
    const placeholderContent = this.buildPlaceholderContent(chainId, target.ordinal, totalSteps);

    await this.chainSessionStore.updateSessionState(sessionId, target.nodeId, placeholderContent, {
      isPlaceholder: true,
      placeholderSource: PLACEHOLDER_SOURCE,
      capturedAt: Date.now(),
    });

    await this.chainSessionStore.completeStep(sessionId, target.nodeId, {
      preservePlaceholder: true,
    });
  }

  private async captureRealResponse(
    context: PromptRequestContext,
    sessionId: string,
    chainId: string,
    target: StepTarget,
    responseContent: string,
    outputMapping?: Record<string, string>
  ): Promise<void> {
    const originalReview = this.chainSessionStore.getReview(sessionId, target.nodeId);
    const session = this.chainSessionStore.getSession(sessionId, context.getScopeOptions());
    const review = this.reviewForCapture(
      context,
      originalReview,
      responseContent,
      // A verdict in the same call has already graded this text: its check results stay.
      context.getGateVerdict() === undefined &&
        (this.acceptsReviewCorrection(context, originalReview) ||
          this.acceptsCheckRetry(context, originalReview) ||
          this.acceptsShellRetry(session, target.nodeId))
    );
    if (review !== undefined && review !== originalReview) {
      // Invalidate evidence before writing a replacement, even if inline verification stops
      // the request before the review's checks can run again.
      await this.chainSessionStore.setReview(sessionId, review);
    }
    this.logger.debug(
      `Capturing real response for step ${target.ordinal} (${target.nodeId}) in chain ${chainId}: ${responseContent.substring(0, 50)}...`
    );

    const recorded = await this.chainSessionStore.updateSessionState(
      sessionId,
      target.nodeId,
      responseContent,
      {
        isPlaceholder: false,
        source: 'user_response',
        capturedAt: Date.now(),
        outputMapping,
      }
    );
    if (!recorded) throw new Error(`Output capture refused for node '${target.nodeId}'`);
    const completed = await this.chainSessionStore.completeStep(sessionId, target.nodeId, {
      preservePlaceholder: false,
    });
    if (!completed) throw new Error(`Output completion refused for node '${target.nodeId}'`);
    await this.bindCapturedReview(context, sessionId, review, responseContent);

    this.ledgerCapturedStep(context, sessionId, chainId, target, responseContent);

    // Publish which step this call GRADED, for the stages that run after the advance (row 2.11).
    // Here rather than at either call site because this is the one place a non-placeholder
    // output is written — a placeholder must not claim to have produced gradeable output — and
    // it is written BEFORE any advance, so the identity is the producing node's, not the next
    // one's. Reader: `PhaseGuardVerificationStage` (`internal-state.ts` names both ends).
    context.state.session.capturedStep = { nodeId: target.nodeId, ordinal: target.ordinal };

    this.logger.debug(`Step ${target.ordinal} (${target.nodeId}) completed with real response`);
  }

  /** Supersede the old evidence before changing the output it describes. */
  private reviewForCapture(
    context: PromptRequestContext,
    review: GateReview | undefined,
    response: string,
    acceptsReplacement: boolean
  ): GateReview | undefined {
    if (review === undefined) return undefined;
    const issued = review.semanticContext;
    const authority = context.gateEnforcement;
    if (issued !== undefined && authority === undefined) {
      throw new Error('Captured review output requires the server review authority');
    }
    const changesTarget = issued?.target !== undefined && issued.target.content !== response.trim();
    if (!acceptsReplacement) {
      if (changesTarget && hasSemanticReviewRequirements(issued)) {
        throw new Error('A fresh semantic review attempt is required before replacing its target');
      }
      return review;
    }
    const { checkResults: _priorResults, ...pending } = review;
    if (changesTarget && authority !== undefined) {
      return authority.renewReviewAttempt(pending);
    }
    return review.checkResults === undefined ? review : pending;
  }

  /** Only persisted capture content enters the existing binding authority. */
  private async bindCapturedReview(
    context: PromptRequestContext,
    sessionId: string,
    review: GateReview | undefined,
    response: string
  ): Promise<void> {
    if (review?.semanticContext === undefined) return;
    const authority = context.gateEnforcement;
    if (authority === undefined) throw new Error('Server review authority is unavailable');
    const verdict = context.state.gates.verdictDetection;
    const failed = verdict?.verdict === 'FAIL' && verdict.nodeId === review.nodeId;
    await this.chainSessionStore.setReview(
      sessionId,
      authority.bindReviewOutput(review, response, failed)
    );
  }

  /**
   * Announce a detached node's late result to hook consumers and to the connected client.
   *
   * The one announcement not made where the run moves (`applyDeferredAdvance`, R25): the run
   * passed a detached node on a placeholder, silently, because a client told "step 2 complete"
   * for it would act on a result that does not exist yet — so the node is announced when its
   * real output lands, here.
   *
   * Isolated the way the gate emissions are (`GateVerdictProcessor.emitGateEvents`): one catch
   * around both channels, because announcing is never a reason to fail a capture that already
   * persisted. `HookRegistry` isolates each consumer callback itself, so nothing here nests a
   * second layer around that.
   */
  private async announceStepComplete(
    context: PromptRequestContext,
    chainId: string,
    target: StepTarget,
    responseContent: string
  ): Promise<void> {
    if (this.hookRegistry === undefined && this.notificationEmitter === undefined) return;

    try {
      const hookContext = buildPipelineHookContext(context);
      await this.hookRegistry?.emitStepComplete(
        chainId,
        target.ordinal,
        responseContent,
        hookContext
      );
      this.notificationEmitter?.emitChainStepComplete({
        chainId,
        stepIndex: target.ordinal,
        status: 'passed',
      });
    } catch (error) {
      this.logger.warn(
        `[StepCaptureService] Failed to announce step ${target.ordinal} completion: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
  }

  /**
   * Queue the capture-time row for the step whose real output was just captured. Its status is
   * not decided here: the shell check, the gate review and the section check have not run yet, so
   * {@link StepRecordSettlement} writes `input_required` for a step the run still holds and
   * `completed` otherwise. (R72 kept `completed` for a held step until a record reader needed to
   * know it was held without a verdict row; `execution_history` and `status` are that reader.)
   * This is the moment the handoff-evidence fact exists and the only writer that binds
   * `handoff_evidence`: the reason a delegated step's resume was or was not acceptable, bound
   * for EVERY delegated step and in both evidence modes, NULL only when the step was not
   * delegated — partial population BY ROW TYPE. The reason is recorded here regardless of mode
   * BECAUSE the mode decides refusal, not observation: under `required` an unacceptable resume
   * never reaches this method (stage 16 refuses first), so the rows this writes under `required`
   * are `ok`, and the other three are what `advisory` is for. One row per captured attempt:
   * unchanged completed output takes the early return. A renewed, targetless authority permits
   * a fresh captured-attempt row without rewriting prior failed-attempt evidence.
   *
   * It is also the ONLY append that fires on a call carrying a `gate_verdict`, which is why
   * `gateVerdicts` binds here (P4.76). Measured against a hermetic server on 2026-09-20, not
   * reasoned about: of the five `executionRecordStore.append()` sites, this is the one that
   * runs when the client answers the step and submits the verdict in one call — the shape the
   * server's own footer advertises (`user_response="..." gate_verdict={...}`). Stage 16 runs
   * `processPendingReviewVerdict` before `captureStep`, so the verdicts are on request state by
   * the time this reads them.
   *
   * The SPLIT shape — response on one call, verdict on a later one — is covered by
   * {@link ledgerSubmittedVerdict}, which appends a SECOND row for the same step rather than
   * rewriting this one (P4.86).
   */
  private ledgerCapturedStep(
    context: PromptRequestContext,
    sessionId: string,
    chainId: string,
    target: StepTarget,
    responseContent: string
  ): void {
    if (this.executionRecordStore === null) return;

    const session = this.chainSessionStore.getSession(sessionId, context.getScopeOptions());
    const { step, promptId } = recordedStep(context, session, target.nodeId, target.ordinal);

    // The token is derived from the step the same way the brief derived it — one exported
    // derivation, so "what the brief printed" and "what the record measures the reply against"
    // cannot drift. A step the two-key lookup above could not resolve still has an ordinal.
    const handoffEvidence = resolveHandoffEvidenceReason({
      delegated: step?.delegated,
      expectedToken: handoffNodeToken(step ?? { stepNumber: target.ordinal }),
      reply: responseContent,
    });

    // Omitted rather than bound to `[]` when the call carried no per-gate detail: the column
    // already defaults to `'[]'`, and writing it explicitly would make "ungated step" and
    // "reviewer said nothing per-gate" the same row.
    const gateVerdicts = context.state.gates.perGateVerdicts;

    const capturedAt = Date.now();
    this.writeStepRecord(context, {
      sessionId,
      chainId,
      stepNumber: target.ordinal,
      nodeId: target.nodeId,
      ...(promptId !== undefined ? { promptId } : {}),
      substate: { respondedAt: capturedAt },
      startedAt: capturedAt,
      ...(handoffEvidence !== undefined ? { handoffEvidence } : {}),
      ...(gateVerdicts !== undefined ? { gateVerdicts } : {}),
      scope: context.getScopeOptions(),
    });
  }

  /**
   * Write a step's row now, with what is known now, and leave its status to be settled at the end
   * of the call ({@link StepRecordSettlement}): the checks that decide it have not all run.
   */
  private writeStepRecord(
    context: PromptRequestContext,
    record: Omit<ExecutionRecordAppendInput, 'status' | 'inputRequired' | 'completedAt'> & {
      readonly nodeId: string;
    }
  ): void {
    if (this.executionRecordStore === null) return;

    const { sessionId, nodeId } = record;
    const session = this.chainSessionStore.getSession(sessionId, context.getScopeOptions());
    const hold = session === undefined ? undefined : holdBeforeChecks(session, nodeId);
    const capturedAt = record.startedAt ?? Date.now();
    const shownAt = this.executionRecordStore.shownAt(sessionId, nodeId, record.scope);
    const executionId = this.executionRecordStore.append({
      ...record,
      startedAt: shownAt ?? capturedAt,
      ...stepOutcome(hold, capturedAt),
    });
    context.state.session.unsettledStepRecords = [
      ...(context.state.session.unsettledStepRecords ?? []),
      { executionId, sessionId, nodeId, capturedAt },
    ];
  }

  /** Persist authorized bypass custody before a caller may advance or complete the held run. */
  ledgerSubmittedReviewAction(
    context: PromptRequestContext,
    sessionId: string,
    session: ChainSession
  ): void {
    refusePausedCapture(session);
    const receipt = context.state.gates.reviewActionDetection;
    if (receipt === undefined || this.executionRecordStore === null) return;
    const ordinal = ordinalOf(session.state.nodes, receipt.nodeId);
    if (ordinal === -1)
      throw new Error(`Skipped review node '${receipt.nodeId}' is not in the run`);
    const { promptId } = recordedStep(context, session, receipt.nodeId, ordinal);
    const gateVerdicts = projectBypassSummaries(receipt);
    // A skipped review releases the step only if nothing else holds it, so the status is settled.
    this.writeStepRecord(context, {
      sessionId,
      chainId: session.chainId,
      nodeId: receipt.nodeId,
      stepNumber: ordinal,
      ...(promptId !== undefined ? { promptId } : {}),
      startedAt: receipt.at,
      substate: { respondedAt: receipt.at },
      gateVerdicts,
      scope: context.getScopeOptions(),
    });
    context.state.gates.perGateVerdicts = gateVerdicts;
  }

  /**
   * Append the verdict-time row for a call that carried a gate verdict and captured nothing
   * (P4.86).
   *
   * The two-call pattern — answer the step, then submit the verdict — is what the server's own
   * retry prompt asks for on a failed review, and it reached no record at all: the step's
   * `completed` row was written by the earlier call, so `captureStep` takes its
   * completed-non-placeholder early return and {@link ledgerCapturedStep} never runs. The
   * verdict, its per-gate entries and the fact that a review was answered existed only in that
   * request's memory.
   *
   * A SECOND row for the same step, never an edit of the first: `execution_records` is
   * append-only per step (see its contract), the earlier row is the true record of what the
   * step produced and when, and a reader that wants the current picture resolves the latest
   * record for the step — which is exactly what `v_execution_history` already does per session
   * via `MAX(execution_id)` over monotonic ULIDs.
   *
   * Applicability is read off request state rather than passed in, because both facts are
   * already published there and a stage re-deriving either could disagree with the service that
   * wrote it:
   *
   * - `verdictDetection` is set by `GateVerdictProcessor` only for a verdict it PROCESSED. A
   *   verdict refused over a recorded failing check never reaches it, and must not be recorded
   *   as though the engine had accepted it.
   * - `capturedStep` is set by {@link captureRealResponse} for the step captured on this call.
   *   Present means {@link ledgerCapturedStep} already bound this call's verdicts (P4.76), so
   *   recording them again would double-count the same submission.
   *
   * The row names the node whose review the verdict answered (`verdictDetection.nodeId`), which
   * is not always the step the run stands on: a PASS sent alone for step 1's structural review
   * while the run waits on a delegated step 2 records step 1, and step 2 gets no row (R27).
   *
   * `status` is the STEP's lifecycle as this call leaves it, not the verdict's wording, and
   * {@link StepRecordSettlement} decides it from what the run holds once the call is over.
   */
  ledgerSubmittedVerdict(
    context: PromptRequestContext,
    sessionId: string,
    session: ChainSession
  ): void {
    refusePausedCapture(session);
    if (this.executionRecordStore === null) return;

    const detection = context.state.gates.verdictDetection;
    if (detection === undefined || context.state.session.capturedStep !== undefined) return;

    // The node whose review the verdict answered, never the step the run stands on (R27): a
    // verdict sent alone at a later step answers an earlier node's review and completes nothing.
    const target = {
      ordinal: ordinalOf(session.state.nodes, detection.nodeId),
      nodeId: detection.nodeId,
    };
    if (target.ordinal === -1) {
      throw new Error(
        `Verdict answered a review of node ${target.nodeId}, which is not in the run`
      );
    }

    const { promptId } = recordedStep(context, session, target.nodeId, target.ordinal);

    const gateVerdicts = context.state.gates.perGateVerdicts;
    const submittedAt = Date.now();

    this.writeStepRecord(context, {
      sessionId,
      chainId: session.chainId,
      stepNumber: target.ordinal,
      nodeId: target.nodeId,
      ...(promptId !== undefined ? { promptId } : {}),
      substate: { respondedAt: submittedAt },
      startedAt: submittedAt,
      ...(gateVerdicts !== undefined ? { gateVerdicts } : {}),
      scope: context.getScopeOptions(),
    });

    this.logger.debug(
      `Recorded a ${detection.verdict} verdict for step ${target.ordinal} (${target.nodeId}) submitted without a response`
    );
  }

  /**
   * The named outputs the captured node declares — ITS step's, resolved as every record writer
   * resolves it (`recordedStep`). By ordinal, an inserted node published its answer under the
   * next planned step's names and that step's own answer under the step after it (P6.176).
   */
  private getStepOutputMapping(
    context: PromptRequestContext,
    session: ChainSession,
    target: StepTarget
  ): Record<string, string> | undefined {
    return recordedStep(context, session, target.nodeId, target.ordinal).step?.outputMapping;
  }

  private buildPlaceholderContent(chainId: string, stepNumber: number, totalSteps: number): string {
    const timestamp = new Date().toISOString();
    return [
      `Step ${stepNumber}/${totalSteps} for chain "${chainId}" marked complete at ${timestamp}.`,
      'The STDIO transport cannot automatically return assistant output, so this placeholder marks the result as available for downstream templates.',
      'Continue by following the next set of chain instructions.',
    ].join(' ');
  }

  /**
   * Replace an existing placeholder with a real response and optionally advance.
   */
  private async replaceplaceholderWithReal(
    context: PromptRequestContext,
    sessionId: string,
    session: ChainSession,
    sessionContext: SessionContext,
    target: StepTarget,
    captureResponse: string,
    passClearedThisCall: boolean
  ): Promise<DeferredAdvance | undefined> {
    this.logger.debug(
      `User response detected for step ${target.ordinal} (${target.nodeId}), replacing placeholder with real content`
    );

    const outputMapping = this.getStepOutputMapping(context, session, target);
    await this.captureRealResponse(
      context,
      sessionId,
      session.chainId,
      target,
      captureResponse,
      outputMapping
    );

    this.syncSessionContext(context, sessionId, sessionContext);
    return this.advanceUnlessHeld(context, sessionId, target, passClearedThisCall);
  }

  /**
   * Save a real answer and record whether it changed the previous capture before advancing.
   */
  private async captureRealAndAdvance(
    context: PromptRequestContext,
    session: ChainSession,
    target: StepTarget,
    captureResponse: string,
    passClearedThisCall: boolean,
    hasSavedAnswer: boolean
  ): Promise<DeferredAdvance | undefined> {
    const { sessionId } = session;
    const savedResults = context.state.session.chainContext?.['step_results'] as
      Record<number, string> | undefined;
    const replacesAnswer = hasSavedAnswer && savedResults?.[target.ordinal] !== captureResponse;
    const outputMapping = this.getStepOutputMapping(context, session, target);
    await this.captureRealResponse(
      context,
      sessionId,
      session.chainId,
      target,
      captureResponse,
      outputMapping
    );

    if (replacesAnswer) {
      context.state.session.capturedStep = { ...target, replacedResponse: true };
    }
    return this.advanceUnlessHeld(context, sessionId, target, passClearedThisCall);
  }

  /**
   * The advance past the captured node, unless an open review holds it ({@link reviewHolding}). A
   * PASS that decides this node's advance this call (`passClearedThisCall`, which stage 16 sets
   * only when the answered review graded the captured node) leaves nothing to return.
   */
  private advanceUnlessHeld(
    context: PromptRequestContext,
    sessionId: string,
    target: StepTarget,
    passClearedThisCall: boolean
  ): DeferredAdvance | undefined {
    const session = this.chainSessionStore.getSession(sessionId, context.getScopeOptions());
    const review = session === undefined ? undefined : reviewHolding(session, target.nodeId);
    if (review === undefined) {
      return passClearedThisCall
        ? undefined
        : { sessionId, nodeId: target.nodeId, reason: 'captured' };
    }
    context.diagnostics.info(
      'StepCaptureService',
      'Response captured but advancement blocked by pending gate review',
      {
        capturedStep: target.ordinal,
        reviewedNodeId: review.nodeId,
        gateIds: review.gateIds,
        attemptCount: review.attemptCount,
        maxAttempts: review.maxAttempts,
      }
    );
    context.state.gates.awaitingUserChoice = true;
    return undefined;
  }

  private syncSessionContext(
    context: PromptRequestContext,
    sessionId: string,
    sessionContext: SessionContext
  ): void {
    const scopeOptions = context.getScopeOptions();
    const updatedSession = this.chainSessionStore.getSession(sessionId, scopeOptions);
    if (updatedSession !== undefined) {
      context.sessionContext = {
        ...(context.sessionContext ?? sessionContext),
        currentStep: currentOrdinal(updatedSession.state.nodes, updatedSession.state.currentNodeId),
        totalSteps: totalOf(updatedSession.state.nodes),
        currentNodeId: updatedSession.state.currentNodeId,
      };
      context.state.session.chainContext = this.chainSessionStore.getChainContext(
        sessionId,
        scopeOptions
      );
    }
  }
}

/** Existing step-completion boundary, with the processor's injected IO ports passed explicitly. */
export async function announceAdvancedStep(input: {
  readonly context: PromptRequestContext;
  readonly session: ChainSession;
  readonly advance: DeferredAdvance;
  readonly chainSessionStore: ChainSessionService;
  readonly logger: Logger;
  readonly hookRegistry: HookRegistryPort | undefined;
  readonly notificationEmitter: McpNotificationEmitterPort | undefined;
}): Promise<void> {
  const {
    context,
    session,
    advance,
    chainSessionStore,
    logger,
    hookRegistry,
    notificationEmitter,
  } = input;
  if (hookRegistry === undefined && notificationEmitter === undefined) return;
  const stepIndex = ordinalOf(session.state.nodes, advance.nodeId);
  try {
    const results = chainSessionStore.getChainContext(session.sessionId, context.getScopeOptions())[
      'step_results'
    ] as Record<number, string> | undefined;
    const hookContext = buildPipelineHookContext(context);
    const output = results?.[stepIndex] ?? '';
    await hookRegistry?.emitStepComplete(session.chainId, stepIndex, output, hookContext);
    notificationEmitter?.emitChainStepComplete({
      chainId: session.chainId,
      stepIndex,
      status: advance.reason === 'gate-skip' ? 'failed' : 'passed',
    });
  } catch (error) {
    logger.warn(
      `[GateVerdictProcessor] Failed to announce step ${stepIndex}: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }
}

/**
 * The open review that holds a step's advance: the review of the node itself, else any open
 * review of a node BEFORE it in the run (R14). PURE. The one hold derivation: the capture asks it
 * before advancing, and the shell stage asks it before releasing a step its check held (P6.53).
 *
 * The store keeps one review per node, so a FAIL on step N's review sent with step N+1's answer
 * leaves N's review open beside N+1's capture; walking N+1 on would leave N's review behind the
 * run. A review of a later node does not hold an earlier capture, and a detached node's review
 * never holds one — completion counts those (`nodesHoldingRunOpen`).
 */
export function reviewHolding(session: ChainSession, nodeId: string): GateReview | undefined {
  const reviews = session.reviews ?? {};
  const own = reviews[nodeId];
  if (own !== undefined && own.kind !== 'detached') return own;
  const position = ordinalOf(session.state.nodes, nodeId);
  return Object.values(reviews).find(
    (review) =>
      review.kind !== 'detached' && ordinalOf(session.state.nodes, review.nodeId) < position
  );
}

/**
 * Whether the run holds step `nodeId`: an open review of it (or of an earlier step, which holds
 * the advance — {@link reviewHolding}), or a shell check that names it and has not passed (a
 * check names the step whose answer it grades; one only armed for a later answer names none). PURE.
 */
export function holdOn(session: ChainSession, nodeId: string): InputRequiredReason | undefined {
  const review = session.reviews?.[nodeId] ?? reviewHolding(session, nodeId);
  if (review !== undefined) {
    const gateId = review.gateIds[0];
    return gateId === undefined
      ? { kind: 'awaiting_response' }
      : { kind: 'gate_review', gateId, attempt: review.attemptCount };
  }
  const check = session.pendingShellVerification;
  return check?.nodeId === nodeId ? shellHold(check.shellVerify.command) : undefined;
}

/**
 * What holds step `nodeId` when its answer has just been taken: also a check armed and not yet
 * naming a step, which is about to grade this answer. PURE.
 */
function holdBeforeChecks(session: ChainSession, nodeId: string): InputRequiredReason | undefined {
  const check = session.pendingShellVerification;
  return (
    holdOn(session, nodeId) ??
    (check !== undefined && check.nodeId === undefined
      ? shellHold(check.shellVerify.command)
      : undefined)
  );
}

const shellHold = (command: string | string[]): InputRequiredReason => ({
  kind: 'shell_verification',
  commands: [typeof command === 'string' ? command : command.join(' ')],
});

/** The status half of a step's row, from what holds the step. PURE. */
export function stepOutcome(
  hold: InputRequiredReason | undefined,
  at: number
): Pick<ExecutionRecordAppendInput, 'status' | 'inputRequired' | 'completedAt'> {
  return hold === undefined
    ? { status: 'completed', completedAt: at }
    : { status: 'input_required', inputRequired: hold };
}

/**
 * The step an execution record describes, and the prompt the record names (R66). PURE.
 *
 * One resolution for every step-level record writer (this service's two, stage 20's first-render
 * row), and it is the renderer's: {@link planNodeDrivenRender} over the run's live node list, so a
 * record names the prompt that rendered. The writers used to look the step up in the PARSE-TIME
 * array by node id and fall back to the ordinal, which is wrong for any node the parse did not
 * mint — measured 2026-09-27: an inserted `inv-u-r` at ordinal 2 was recorded as parse step 2's
 * `sv_b`, and remainder nodes `r1-a`/`r1-b` (ordinals past the parse array) recorded no prompt.
 *
 * A stepless run (one prompt, no chain steps) mints one node whose `promptId` is the CHAIN id
 * (`ChainSessionStore.resolveCreationNodes`, pinned by P6.135), so its planned node names the
 * parsed command's prompt instead — the prompt the run id names. With no run node to resolve
 * (no session, or a node the run does not carry) the parse steps answer by node id, and by
 * ordinal only when they carry no node ids (`parseStepForNode`).
 */
export function recordedStep(
  context: PromptRequestContext,
  session: ChainSession | undefined,
  nodeId: string | undefined,
  ordinal: number
): { step: ChainStepPrompt | undefined; promptId: string | undefined } {
  const parseSteps = context.parsedCommand?.steps ?? [];
  const nodes = session?.state.nodes ?? [];
  const index = nodeId === undefined ? -1 : nodes.findIndex((node) => node.id === nodeId);
  const node = nodes[index];
  if (node === undefined) {
    const step = parseStepForNode(parseSteps, nodeId, ordinal);
    return {
      step,
      promptId:
        step?.promptId ?? (parseSteps.length === 0 ? context.parsedCommand?.promptId : undefined),
    };
  }
  if (parseSteps.length === 0 && (node.origin ?? 'planned') === 'planned') {
    return { step: undefined, promptId: context.parsedCommand?.promptId };
  }
  const step = planNodeDrivenRender({
    nodes,
    parseSteps,
    currentNodeId: node.id,
    fallbackOrdinal: ordinal,
    ledger: session?.unknownsLedger,
  }).steps[index];
  return { step, promptId: step?.promptId };
}
