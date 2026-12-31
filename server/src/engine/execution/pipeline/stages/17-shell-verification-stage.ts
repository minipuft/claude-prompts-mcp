// @lifecycle canonical - Shell verification gate execution for Ralph Wiggum loops.
/**
 * Pipeline Stage 17: Shell Verification
 *
 * Executes shell verification gates that enable "Ralph Wiggum" style autonomous loops
 * where Claude's work is validated by real shell command execution (ground truth)
 * rather than LLM self-evaluation.
 *
 * Position: After StepResponseCaptureStage, before StepExecutionStage
 *
 * Flow:
 * 1. Check for pendingShellVerification in state; a `gate_action` is acted on at any attempt
 * 2. The render call arms the check and runs nothing; only a call with a captured answer runs it
 * 3. Execute shell command via ShellVerifyExecutor; the check holds its step until it passes
 * 4. If PASS (exit 0): release the held step, then arm the check typed on the next step, if any
 * 5. If FAIL (exit != 0):
 *    - If attemptCount < maxAttempts (`max:N` or the preset): bounce-back feedback to chat
 *    - If attemptCount >= maxAttempts: escalation with gate_action options; a further answer
 *      re-renders it without running the command
 *
 * @see plans/ralph-mode-shell-verification-gates.md for the implementation plan
 */

import { projectShellCheckBypass } from '../../../gates/services/gate-verdict-summary.js';
import {
  type ShellVerifyExecutor,
  type PendingShellVerification,
  type VerifyActiveStateStore,
  armShellCheck,
  createBounceBackFeedback,
  createEscalationFeedback,
  formatLastShellRun,
  shellCheckBudget,
  shellCheckForNode,
  shellCheckGoal,
  shellChecksInForce,
  typedShellChecks,
} from '../../../gates/shell/index.js';
import { reviewHolding } from '../../capture/step-capture-service.js';
import { describeHandoffTrailer, workerTokenFor } from '../../delegation/handoff-contract.js';
import {
  correctionReceipt,
  reviewSkipReceipt,
  shellHeldReviewReceipt,
} from '../../formatting/chain-action-receipts.js';
import { BasePipelineStage } from '../stage.js';

import type { Logger } from '#infra/logging/index.js';
import type { PendingShellVerificationSnapshot } from '#shared/types/chain-execution.js';
import type { ChainSession, ChainSessionService } from '#shared/types/chain-session.js';
import type { GateEnhancementService } from '../../../gates/services/gate-enhancement-service.js';
import type {
  DeferredAdvance,
  GateVerdictProcessor,
} from '../../../gates/services/gate-verdict-processor.js';
import type { WorkflowVerifyIdentity } from '../../../gates/shell/types.js';
import type { PromptRequestContext } from '../../context/index.js';

import { formatAttempt } from '#shared/utils/attempt-number.js';
import { nextExecutionId } from '#shared/utils/execution-record-id.js';
import {
  buildIdentityScope,
  resolveContinuityScopeId,
} from '#shared/utils/request-identity-scope.js';
import { shellCommandText } from '#shared/utils/skip-sentences.js';

/**
 * How to resume after the check held the step. A resent answer is graded like the first one,
 * structure included, so the hint asks for the whole answer and not a note that it is fixed.
 */
function resumeHintFor(chainId: string | undefined, workerToken: string | undefined): string {
  return chainId !== undefined
    ? `\n\n---\n**Resume with:** \`chain_id: "${chainId}"\` and \`user_response\` holding the step's whole corrected answer. It is checked like the first one.${describeHandoffTrailer(workerToken)}`
    : '';
}

function exhaustedResumeHint(chainId: string | undefined): string {
  return chainId === undefined
    ? ''
    : `\n\n---\n**Resume with:** \`chain_id: "${chainId}"\` and \`gate_action: "retry"\` or \`gate_action: "skip"\`.`;
}

/**
 * Shell Verification Stage - thin orchestration layer.
 *
 * Delegates to:
 * - ShellVerifyExecutor: Command execution
 * - VerifyActiveStateStore: State file for Stop hook
 * - createBounceBackFeedback/createEscalationFeedback: Message formatting
 *
 * Note: checkpoint/rollback is no longer available — the resource_type was removed in the 4.0
 * line; it wrapped `git stash` and its handler was never constructed.
 */
export class ShellVerificationStage extends BasePipelineStage {
  readonly name = 'ShellVerification';

  constructor(
    private readonly shellVerifyExecutor: ShellVerifyExecutor,
    private readonly stateManager: VerifyActiveStateStore,
    private readonly chainSessionService: ChainSessionService,
    /** The one advance owner (R25): a released hold moves the run and announces it there. */
    private readonly advanceOwner: Pick<GateVerdictProcessor, 'applyDeferredAdvance'>,
    /** Opens the review a step needs as the run reaches it, as stage 16 does after its advances. */
    private readonly reviewOpener: Pick<GateEnhancementService, 'ensurePostAdvanceReview'>,
    logger: Logger
  ) {
    super(logger);
  }

  async execute(context: PromptRequestContext): Promise<void> {
    this.logEntry(context);

    let pending = context.state.gates.pendingShellVerification;
    // Armed by InlineGateExtractionStage on this call (the render), rather than restored on a resume
    const armedThisCall = pending !== undefined;

    // Restore from session on response-only resume (InlineGateExtractionStage is skipped, so pending is undefined)
    if (pending === undefined) {
      pending = this.restoreFromSession(context);
    }

    const standing = await this.armStandingStep(context, pending);
    if (standing !== 'unchanged') {
      this.logExit({ skipped: `Check ${standing} for the step the run reached` });
      return;
    }

    if (pending === undefined) {
      this.logExit({ skipped: 'No pending shell verification' });
      return;
    }
    if (await this.disarmAfterLastStep(context, pending)) return;

    // Handle gate_action response (retry/skip); run-level abort exits in the executor.
    const gateAction = context.mcpRequest.gate_action;
    if (this.reviewAnsweredAction(context, gateAction, pending)) return;
    if (gateAction === 'skip' && this.refusesSkip(context)) {
      await this.saveToSession(context, pending);
      return;
    }
    // A gate_action is acted on whenever a check is pending, at any attempt count (P6.32)
    if (gateAction !== undefined) {
      await this.handleGateAction(context, gateAction, pending);
      return;
    }

    if (this.replyFromFailedCheck(context, pending)) return;

    // The command checks an answer, so it runs only on a call that has one to grade (P6.27,
    // P6.57). The render call runs nothing and spends no attempt, even when a `user_response`
    // rides along: the run captured nothing on it. It saves the check so the resume that
    // answers it finds it (and the step stays held), and arms the Stop hook's loop state.
    const userResponse = context.mcpRequest.user_response?.trim();
    if (userResponse === undefined || userResponse === '' || !this.hasAnswerToGrade(context)) {
      if (armedThisCall) await this.armOnRender(context, pending);
      this.logExit({ skipped: 'Awaiting user response before verification' });
      return;
    }

    const { shellVerify } = pending;

    // LOOP MODE: Write verify-state.db for Stop hook integration
    if (shellVerify.loop === true) {
      await this.stateManager.writeWorkflowState(
        workflowIdentity(context, this.chainSessionService),
        pending
      );
    }

    // Execute verification via ShellVerifyExecutor. The caller's workspace decides whether the
    // gate system is on, and the switch is what the executor refuses on.
    const result = await this.shellVerifyExecutor.execute(shellVerify, context.getScopeOptions());

    // Update attempt count and results in state
    pending.attemptCount += 1;
    pending.previousResults.push(result);
    context.state.gates.shellVerifyResults = [
      ...(context.state.gates.shellVerifyResults ?? []),
      result,
    ];

    if (result.passed) {
      await this.handleVerificationPassed(context, pending);
      return;
    }

    // Persist updated state to session for cross-request resume
    await this.saveToSession(context, pending);
    await this.handleVerificationFailed(context, result, pending);
  }

  /**
   * The render call arms the check without running it: saved with `attemptCount 0` and no node
   * (no answer was captured yet), and the loop's Stop-hook state written.
   */
  private async armOnRender(
    context: PromptRequestContext,
    pending: PendingShellVerification
  ): Promise<void> {
    if (pending.shellVerify.loop === true) {
      await this.stateManager.writeWorkflowState(
        workflowIdentity(context, this.chainSessionService),
        pending
      );
    }
    await this.saveToSession(context, pending);
  }

  /**
   * Handle verification success - clear state and proceed.
   */
  private async handleVerificationPassed(
    context: PromptRequestContext,
    pending: PendingShellVerification
  ): Promise<void> {
    const heldNodeId = this.heldNodeId(context);
    const heldReason = this.heldAdvanceReason(context, heldNodeId);
    context.state.gates.pendingShellVerification = undefined;
    await this.clearFromSession(context);
    const release = await this.releaseHeldStep(context, heldNodeId, heldReason);
    await this.handToNextStep(context, pending, heldNodeId, release === 'left-to-review');

    // Include these gate IDs in the review's tool coverage.
    if (pending.sourceGateIds && pending.sourceGateIds.length > 0) {
      context.state.gates.shellVerifyPassedForGates = pending.sourceGateIds;
    }

    context.diagnostics.info(this.name, 'Shell verification PASSED', {
      attemptCount: pending.attemptCount,
    });
    this.logExit({ passed: true, attemptCount: pending.attemptCount });
  }

  /**
   * Handle verification failure - bounce-back or escalate.
   */
  private async handleVerificationFailed(
    context: PromptRequestContext,
    result: Awaited<ReturnType<ShellVerifyExecutor['execute']>>,
    pending: PendingShellVerification
  ): Promise<void> {
    const { shellVerify } = pending;

    context.diagnostics.warn(this.name, 'Shell verification FAILED', {
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      attemptCount: pending.attemptCount,
      maxAttempts: pending.maxAttempts,
    });

    // Max attempts: clear verify-state.db (the Stop hook shouldn't keep trying). The session
    // keeps the check — `retry` needs it; skip or the next pass clears it.
    if (pending.attemptCount >= pending.maxAttempts && shellVerify.loop === true) {
      await this.releaseLoopState(context);
    }

    this.renderFeedback(context, result, pending);

    this.logExit({
      passed: false,
      attemptCount: pending.attemptCount,
      maxAttempts: pending.maxAttempts,
      escalated: pending.attemptCount >= pending.maxAttempts,
    });
  }

  /**
   * Show the last failed result again when this call gives the command nothing new to run on: the
   * check has no attempts left, or the call carried only a verdict. True when the reply is written.
   */
  private replyFromFailedCheck(
    context: PromptRequestContext,
    pending: PendingShellVerification
  ): boolean {
    const lastResult = pending.previousResults.at(-1);
    if (pending.attemptCount >= pending.maxAttempts && lastResult !== undefined) {
      // A bare resume sees the exhausted check rather than rendering the step again.
      this.renderFeedback(context, lastResult, pending);
      this.logExit({ passed: false, spent: true, attemptCount: pending.attemptCount });
      return true;
    }
    // A verdict sent alone runs no command, so the failed check it leaves standing is shown again.
    if (
      context.state.gates.verdictDetection !== undefined &&
      context.state.session.capturedStep === undefined &&
      context.sessionContext?.pendingReview?.phase !== 'exhausted' &&
      pending.attemptCount > 0 &&
      lastResult !== undefined &&
      !lastResult.passed &&
      this.heldNodeId(context) !== undefined
    ) {
      this.renderFeedback(context, lastResult, pending);
      this.logExit({ passed: false, verdictOnly: true, attemptCount: pending.attemptCount });
      return true;
    }
    // A check that passed waits for the next answer and holds no step: the review's own reply runs.
    if (
      context.sessionContext?.pendingReview?.phase === 'exhausted' &&
      context.state.session.capturedStep === undefined &&
      this.heldNodeId(context) !== undefined
    ) {
      this.renderFeedback(context, undefined, pending);
      this.logExit({ skipped: 'Gate review awaits an action' });
      return true;
    }
    return false;
  }

  /**
   * Short-circuit the pipeline with the bounce-back, or with the escalation once the attempts are
   * spent (flagging the call as awaiting the user's `gate_action`). Renders only: no log, no
   * loop state.
   */
  private renderFeedback(
    context: PromptRequestContext,
    result: Awaited<ReturnType<ShellVerifyExecutor['execute']>> | undefined,
    pending: PendingShellVerification
  ): void {
    const exhausted = pending.attemptCount >= pending.maxAttempts;
    const reviewFirst = context.sessionContext?.pendingReview?.phase === 'exhausted';
    const needsAction = exhausted || reviewFirst;
    if (needsAction) {
      context.state.gates.retryLimitExceeded = true;
      context.state.gates.awaitingUserChoice = true;
      context.state.gates.escalationSource = reviewFirst ? 'gate-review' : 'shell-verify';
    }
    const owner = reviewFirst ? 'review' : 'shell';
    if (result !== undefined) {
      context.state.gates.shellVerifyFeedback = exhausted
        ? createEscalationFeedback(result, pending, owner)
        : createBounceBackFeedback(result, pending, owner);
    }
    const receipt =
      context.state.session.keptAnswerOrdinal !== undefined
        ? 'The step kept its saved answer.'
        : correctionReceipt(context, false).join('\n');
    const feedbackMessage =
      context.state.gates.shellVerifyFeedback?.message ??
      'Resolve the exhausted gate review first. The shell check still holds the step.';

    // Include chain_id so the LLM can resume the chain after fixing (prefer human-readable ID)
    const chainId = context.getRequestedChainId() ?? context.state.session.resumeChainId;
    const resumeHint = needsAction
      ? exhaustedResumeHint(chainId)
      : this.answerAgainHint(context, chainId);

    context.setResponse({
      content: [
        {
          type: 'text',
          text: [receipt, ...shellHeldReviewReceipt(context), feedbackMessage + resumeHint]
            .filter(Boolean)
            .join('\n\n'),
        },
      ],
    });
  }

  /** The resume hint of the held step, naming the worker's block when that step is delegated. */
  private answerAgainHint(context: PromptRequestContext, chainId: string | undefined): string {
    const delegated = context.state.session.delegatedStep;
    return resumeHintFor(chainId, workerTokenFor(delegated, this.heldNodeId(context)));
  }

  /**
   * One call acts once (P6.56). The review consumes the action. If verification still holds an
   * answer, show that hold. If the review advanced, let execution render the next prompt.
   */
  private reviewAnsweredAction(
    context: PromptRequestContext,
    gateAction: string | undefined,
    pending: PendingShellVerification
  ): boolean {
    if (gateAction === undefined || context.state.gates.gateActionAnsweredReview !== true) {
      return false;
    }
    if (gateAction === 'skip' && this.heldNodeId(context) !== undefined) {
      this.renderStillPending(context, pending);
    }
    this.logExit({ skipped: 'gate_action answered the step review' });
    return true;
  }

  /**
   * A skip that answered the step's review leaves the check holding the step: say so, rather than
   * render the held step again as if nothing were pending. Renders only.
   */
  private renderStillPending(
    context: PromptRequestContext,
    pending: PendingShellVerification
  ): void {
    const chainId = context.getRequestedChainId() ?? context.state.session.resumeChainId;
    const next =
      pending.attemptCount >= pending.maxAttempts
        ? exhaustedResumeHint(chainId)
        : this.answerAgainHint(context, chainId);
    context.setResponse({
      content: [
        {
          type: 'text',
          text: `## Shell Verification — Still Pending\n\n${reviewSkipReceipt(context).join('\n')}\n\nThe shell check still holds the step.\n\n**Command:** \`${String(pending.shellVerify.command)}\`\n**Last run:** ${formatLastShellRun(pending)}${next}`,
        },
      ],
    });
  }

  /** Release this run's loop row under the identity abort cleanup uses; a row it cannot claim fails. */
  private async releaseLoopState(context: PromptRequestContext): Promise<void> {
    const { runSessionId, chainId } = workflowRunKey(context);
    const outcome = await this.stateManager.releaseRunState(chainId, runSessionId);
    if (outcome === 'foreign' || outcome === 'unbound') {
      throw new Error(`Failed to clear verify-loop state for run ${runSessionId}: ${outcome}`);
    }
  }

  /** A review can advance past the last step with verification still armed for the next answer. */
  private async disarmAfterLastStep(
    context: PromptRequestContext,
    pending: PendingShellVerification
  ): Promise<boolean> {
    if (context.sessionContext?.currentNodeId !== null || this.hasAnswerToGrade(context)) {
      return false;
    }
    if (pending.shellVerify.loop === true) await this.releaseLoopState(context);
    await this.clearFromSession(context);
    context.state.gates.pendingShellVerification = undefined;
    this.logExit({ skipped: 'No next step to verify' });
    return true;
  }

  /**
   * Restore pendingShellVerification from the chain session (for response-only resume).
   * On resume, InlineGateExtractionStage is skipped so the ephemeral context has no pending state.
   */
  private restoreFromSession(context: PromptRequestContext): PendingShellVerification | undefined {
    const sessionId = context.getSessionId();
    if (!sessionId) return undefined;

    const snapshot = this.chainSessionService.getPendingShellVerification(sessionId);
    if (!snapshot) return undefined;

    const restored: PendingShellVerification = {
      gateId: snapshot.gateId,
      shellVerify: snapshot.shellVerify,
      attemptCount: snapshot.attemptCount,
      maxAttempts: snapshot.maxAttempts,
      previousResults: snapshot.previousResults,
      originalGoal: snapshot.originalGoal,
      sourceGateIds: snapshot.sourceGateIds,
    };

    context.state.gates.pendingShellVerification = restored;
    this.logger.info?.(
      `[${this.name}] Restored pending shell verification from session (last run: ${formatLastShellRun(restored)})`
    );
    return restored;
  }

  /**
   * Save pending state to session for cross-request persistence.
   */
  private async saveToSession(
    context: PromptRequestContext,
    pending: PendingShellVerification
  ): Promise<void> {
    // The node it holds open: the step captured on this call, else the node an earlier save
    // named — a failing re-run on a call that captured nothing must not release the hold.
    await this.writeSnapshot(context, pending, this.heldNodeId(context));
  }

  /** Persist the check as holding `nodeId`; `undefined` holds nothing until a capture names one. */
  private async writeSnapshot(
    context: PromptRequestContext,
    pending: PendingShellVerification,
    nodeId: string | undefined
  ): Promise<void> {
    const sessionId = context.getSessionId();
    if (sessionId === undefined) return;

    // An advance held on this node keeps its reason across re-saves of the same hold (P6.54)
    const saved = this.chainSessionService.getPendingShellVerification(sessionId);
    const heldAdvance = saved?.heldAdvance;
    const cleared = context.state.gates.clearedStructuralReview;
    const structuralRetry =
      cleared !== undefined && cleared.nodeId === nodeId
        ? {
            nodeId: cleared.nodeId,
            attemptCount: cleared.attemptCount,
            maxAttempts: cleared.maxAttempts,
            history: cleared.history,
          }
        : saved?.structuralRetry;
    const snapshot: PendingShellVerificationSnapshot = {
      gateId: pending.gateId,
      shellVerify: pending.shellVerify,
      attemptCount: pending.attemptCount,
      maxAttempts: pending.maxAttempts,
      previousResults: pending.previousResults,
      originalGoal: pending.originalGoal,
      sourceGateIds: pending.sourceGateIds,
      nodeId,
      ...(heldAdvance !== undefined && heldAdvance.nodeId === nodeId ? { heldAdvance } : {}),
      ...(structuralRetry !== undefined && structuralRetry.nodeId === nodeId
        ? { structuralRetry }
        : {}),
    };

    await this.chainSessionService.setPendingShellVerification(sessionId, snapshot);
  }

  /**
   * On a run, the check grades a step's answer: the one captured on this call, or the held one an
   * earlier save named (a re-run). A call that captured nothing on a check holding no step — the
   * render, or a re-armed check before the next step is answered — has nothing to grade. A
   * single prompt with no run grades the answer the call carries.
   */
  private hasAnswerToGrade(context: PromptRequestContext): boolean {
    return runSessionId(context) === undefined || this.heldNodeId(context) !== undefined;
  }

  /**
   * Why the held step advances when this check releases it: the reason a verdict or a review's
   * `gate_action` decided while the check held it (P6.54), else the capture's own.
   */
  private heldAdvanceReason(
    context: PromptRequestContext,
    nodeId: string | undefined
  ): DeferredAdvance['reason'] {
    const sessionId = runSessionId(context);
    const held =
      sessionId === undefined
        ? undefined
        : this.chainSessionService.getPendingShellVerification(sessionId)?.heldAdvance;
    return held !== undefined && held.nodeId === nodeId ? held.reason : 'captured';
  }

  /** The step this check holds: the one captured on this call, else the one an earlier save named. */
  private heldNodeId(context: PromptRequestContext): string | undefined {
    const sessionId = runSessionId(context);
    return (
      context.state.session.capturedStep?.nodeId ??
      (sessionId === undefined
        ? undefined
        : this.chainSessionService.getPendingShellVerification(sessionId)?.nodeId)
    );
  }

  /**
   * Release the hold on a step once its check passes or is skipped (R29): advance past it through
   * the one advance owner, which announces its `step_complete` on this call, and open the review the
   * step it reaches needs before that step renders: a step judged by quoted evidence takes its
   * answer alone, and only its review says so. A step an open review
   * holds — its own, or an earlier node's (R14, `reviewHolding`, P6.53) — is left to that review.
   * A structural hold already decided by capture also counts before stage 19 opens its review.
   */
  private async releaseHeldStep(
    context: PromptRequestContext,
    nodeId: string | undefined,
    reason: DeferredAdvance['reason']
  ): Promise<'released' | 'left-to-review' | 'none'> {
    const sessionId = runSessionId(context);
    if (nodeId === undefined || sessionId === undefined) return 'none';
    const grade = context.state.gates.answerGrade;
    if (grade?.kind === 'evaluated' && grade.holdsNodeId === nodeId) {
      return 'left-to-review';
    }
    const session = this.chainSessionService.getSession(sessionId, context.getScopeOptions());
    if (session !== undefined && reviewHolding(session, nodeId) !== undefined) {
      return 'left-to-review';
    }
    const leftNodeId = context.sessionContext?.currentNodeId;
    await this.advanceOwner.applyDeferredAdvance(context, { sessionId, nodeId, reason });
    context.state.session.releasedStep = { nodeId, executionId: nextExecutionId() };
    const reached = context.sessionContext;
    if (reached !== undefined && reached.currentNodeId !== leftNodeId) {
      await this.reviewOpener.ensurePostAdvanceReview(context, reached);
    }
    return 'released';
  }

  /**
   * After a pass or a skip, arm the check typed on the step the run now stands on, with a fresh
   * budget and no node (the capture of its answer names it, as on the render). A step a pass left to
   * a review keeps its own check armed: the review's verdict moves the run (an armed check holds
   * only a capture), and a corrected answer is checked again (P6.53). A skipped check stays skipped
   * for its step. A step with no check of its own is left with none, as is a run that completed or
   * did not move.
   */
  private async handToNextStep(
    context: PromptRequestContext,
    spent: PendingShellVerification,
    releasedNodeId: string | undefined,
    checkAgain: boolean
  ): Promise<void> {
    const standsOn = this.standingNodeId(context);
    const moved =
      releasedNodeId !== undefined &&
      typeof standsOn === 'string' &&
      (standsOn !== releasedNodeId || checkAgain);
    const next = moved ? this.checkFor(context, standsOn, spent) : undefined;
    // The loop row stays only while a looping check stands.
    if (spent.shellVerify.loop === true && next?.shellVerify.loop !== true) {
      await this.releaseLoopState(context);
    }
    if (next !== undefined) await this.armCheck(context, next, standsOn);
  }

  /**
   * Keep the saved check that of the step the run stands on, for a run something else moved: a
   * review's verdict, or the answer to a step with no check. A check left from the step before is
   * cleared, so no step is graded by a command it was not told of. An answered step with no check
   * saved had its check skipped, because a pass that leaves the step to a review saves it again.
   * A call that brings an answer for the saved check to grade keeps that check.
   */
  private async armStandingStep(
    context: PromptRequestContext,
    pending: PendingShellVerification | undefined
  ): Promise<'armed' | 'cleared' | 'unchanged'> {
    if (pending !== undefined && this.hasAnswerToGrade(context)) return 'unchanged';
    const standsOn = this.standingNodeId(context);
    if (typeof standsOn !== 'string') return 'unchanged';
    if (pending === undefined && this.isAnswered(context, standsOn)) return 'unchanged';
    const next = this.checkFor(context, standsOn, pending);
    if (next?.gateId === pending?.gateId) return 'unchanged';

    if (pending?.shellVerify.loop === true) await this.releaseLoopState(context);
    if (next !== undefined) {
      await this.armCheck(context, next, standsOn);
      return 'armed';
    }
    context.state.gates.pendingShellVerification = undefined;
    await this.clearFromSession(context);
    return 'cleared';
  }

  /**
   * The check that grades `nodeId`'s answer, with its whole budget. A command that lists no check
   * cannot say whose the saved one is, so that one stays: dropping it would pass a step unchecked.
   */
  private checkFor(
    context: PromptRequestContext,
    nodeId: string,
    saved: PendingShellVerification | undefined
  ): PendingShellVerification | undefined {
    const typed = typedShellChecks(context.parsedCommand?.namedInlineGates);
    if (typed.length === 0) {
      return saved === undefined ? undefined : { ...saved, attemptCount: 0, previousResults: [] };
    }
    const checks = shellChecksInForce(typed, this.currentRun(context)?.replacedSteps);
    const check = shellCheckForNode(checks, nodeId);
    return check === undefined
      ? undefined
      : armShellCheck(check, saved?.originalGoal ?? shellCheckGoal(context.parsedCommand));
  }

  /** Save `check` as waiting for the answer of the step the run stands on. */
  private async armCheck(
    context: PromptRequestContext,
    check: PendingShellVerification,
    nodeId: string | undefined | null
  ): Promise<void> {
    context.state.gates.pendingShellVerification = check;
    context.state.gates.shellVerifyBudget = shellCheckBudget(check);
    await this.writeSnapshot(context, check, undefined);
    if (check.shellVerify.loop === true) {
      await this.stateManager.writeWorkflowState(
        workflowIdentity(context, this.chainSessionService),
        check
      );
    }
    context.diagnostics.info(this.name, 'Shell verification armed for the next step', {
      gateId: check.gateId,
      nodeId,
    });
  }

  private isAnswered(context: PromptRequestContext, nodeId: string): boolean {
    const sessionId = runSessionId(context);
    return sessionId !== undefined && this.chainSessionService.isStepComplete(sessionId, nodeId);
  }

  /** The step the run stands on: null once it walked past its last, undefined with no run. */
  private standingNodeId(context: PromptRequestContext): string | null | undefined {
    return this.currentRun(context)?.state.currentNodeId;
  }

  private currentRun(context: PromptRequestContext): ChainSession | undefined {
    const sessionId = runSessionId(context);
    return sessionId === undefined
      ? undefined
      : this.chainSessionService.getSession(sessionId, context.getScopeOptions());
  }

  /**
   * `skip` accepts the step's captured answer (R24), so on a run with no captured answer it has
   * nothing to skip past and is refused by name. A single prompt has no run: skip there only
   * clears the check, as it always has.
   */
  private refusesSkip(context: PromptRequestContext): boolean {
    if (runSessionId(context) === undefined || this.heldNodeId(context) !== undefined) return false;
    const step = context.sessionContext?.currentStep ?? 1;
    context.setResponse({
      content: [
        {
          type: 'text',
          text: `Shell verification skip refused: nothing to skip past on step ${step}; answer it first.`,
        },
      ],
      isError: true,
    });
    this.logExit({ gateAction: 'skip', refused: 'no captured answer' });
    return true;
  }

  /**
   * Clear pending state from session (on pass, skip, or escalation).
   */
  private async clearFromSession(context: PromptRequestContext): Promise<void> {
    const sessionId = context.getSessionId();
    if (!sessionId) return;
    await this.chainSessionService.clearPendingShellVerification(sessionId);
  }

  /**
   * Handle gate_action user decision (retry/skip).
   */
  private async handleGateAction(
    context: PromptRequestContext,
    gateAction: string,
    pending: PendingShellVerification
  ): Promise<void> {
    const chainId = context.getRequestedChainId() ?? context.state.session.resumeChainId;

    switch (gateAction) {
      case 'retry': {
        pending.attemptCount = 0;
        pending.previousResults = [];
        context.state.gates.shellVerifyResults = [];
        await this.saveToSession(context, pending);
        context.diagnostics.info(this.name, 'User chose to retry shell verification', {
          gateId: pending.gateId,
        });

        const resumeHint = this.answerAgainHint(context, chainId);
        context.setResponse({
          content: [
            {
              type: 'text',
              text: `## Shell Verification — Attempts Reset\n\n**Command:** \`${pending.shellVerify.command}\`\n**Next run:** ${formatAttempt(1, pending.maxAttempts)}\n\nSubmit your fix to re-run verification.${resumeHint}`,
            },
          ],
        });

        this.logExit({ gateAction: 'retry', reset: true });
        break;
      }

      case 'skip': {
        const step = context.sessionContext?.currentStep;
        const heldNodeId = this.heldNodeId(context);
        context.state.gates.pendingShellVerification = undefined;
        await this.clearFromSession(context);
        const release = await this.releaseHeldStep(context, heldNodeId, 'gate-skip');
        context.state.gates.shellVerificationSkip = {
          step,
          command: shellCommandText(pending.shellVerify.command),
          heldForReview: release === 'left-to-review',
          ...(heldNodeId !== undefined
            ? { nodeId: heldNodeId, bypass: projectShellCheckBypass(pending, Date.now()) }
            : {}),
        };
        await this.handToNextStep(context, pending, heldNodeId, false);
        context.diagnostics.warn(this.name, 'User chose to skip shell verification', {
          gateId: pending.gateId,
        });
        this.logExit({ gateAction: 'skip' });
        break;
      }

      default:
        this.logger.warn(`[${this.name}] Unknown gate_action: ${gateAction}`);
    }
  }
}

/** The run's session id, or `undefined` for a single prompt, which has no run. */
function runSessionId(context: PromptRequestContext): string | undefined {
  const sessionId = context.getSessionId();
  return sessionId === undefined || sessionId.length === 0 ? undefined : sessionId;
}

/** Every loop write, rearm and release keys by the run UUID; no run, refused. */
function workflowRunKey(context: PromptRequestContext): Omit<WorkflowVerifyIdentity, 'scope'> {
  const sessionId = runSessionId(context);
  if (sessionId === undefined) {
    throw new Error('Verify loop refused: this call has no workflow run identity');
  }
  const chainId = context.getRequestedChainId() ?? context.state.session.resumeChainId;
  return { runSessionId: sessionId, chainId };
}

/**
 * The loop row records the run's own stored scope, the one `chain_runs` and the `chain_sessions`
 * projection hold: the store's storage namespace plus the run's continuity. A run is visible to
 * this call only when its continuity is the caller's (`getSession`), so the caller's resolved
 * continuity is the run's. The request scope is not used: its organization falls back to the
 * workspace while the run's is stored as given, and the Stop hook compares scopes exactly.
 */
function workflowIdentity(
  context: PromptRequestContext,
  sessions: ChainSessionService
): WorkflowVerifyIdentity {
  const stored = sessions.getConversationControlScope(
    resolveContinuityScopeId(context.getScopeOptions())
  );
  return { ...workflowRunKey(context), scope: { ...buildIdentityScope(stored) } };
}

/**
 * Factory function for creating the shell verification stage.
 */
export function createShellVerificationStage(
  shellVerifyExecutor: ShellVerifyExecutor,
  stateManager: VerifyActiveStateStore,
  chainSessionService: ChainSessionService,
  advanceOwner: Pick<GateVerdictProcessor, 'applyDeferredAdvance'>,
  reviewOpener: Pick<GateEnhancementService, 'ensurePostAdvanceReview'>,
  logger: Logger
): ShellVerificationStage {
  return new ShellVerificationStage(
    shellVerifyExecutor,
    stateManager,
    chainSessionService,
    advanceOwner,
    reviewOpener,
    logger
  );
}
