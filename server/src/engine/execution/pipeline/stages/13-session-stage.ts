// @lifecycle canonical - Manages chain session lifecycle actions in the pipeline.
import { randomUUID } from 'crypto';

import { keepSentGates } from '../../capture/refused-call.js';
import { addStepNotices, replacedTargetNotices } from '../../capture/replaced-step-notices.js';
import { exhaustedShellCorrectionRefusal } from '../../capture/step-correction.js';
import { resolveShownReview } from '../decisions/gates/review-target.js';
import { reviewSkippedForSavedAnswer } from '../decisions/gates/skipped-review.js';
import { BasePipelineStage } from '../stage.js';

import type { Logger } from '#infra/logging/index.js';
import type { GateSpecification } from '#shared/types/execution.js';
import type {
  ChainNode,
  ChainSession,
  ChainSessionService,
  SessionBlueprint,
  ToolResponse,
} from '#shared/types/index.js';
import type { PromptRequestContext, ParsedCommand, SessionContext } from '../../context/index.js';
import type { ExecutionPlan } from '../../types.js';

import { unreportedDetachedNodeIds } from '#shared/types/chain-execution.js';
import { isRunComplete } from '#shared/types/chain-session.js';
import { formatChainId, nextRunNumber, stripRunNumber } from '#shared/utils/chain-id-codec.js';
import { currentOrdinal, mintSequentialIds, ordinalOf, totalOf } from '#shared/utils/node-order.js';

/**
 * Pipeline Stage 13: Session Management
 *
 * Manages chain execution sessions, handling session creation, resumption,
 * and state persistence for multi-step workflows.
 *
 * Dependencies: context.executionPlan
 * Output: context.sessionContext (session ID, step tracking, state)
 * Can Early Exit: No
 */
export class SessionManagementStage extends BasePipelineStage {
  readonly name = 'SessionManagement';
  readonly requires = ['executionPlan'] as const;
  readonly provides = ['sessionContext.currentStep'] as const;

  constructor(
    private readonly chainSessionStore: ChainSessionService,
    logger: Logger
  ) {
    super(logger);
  }

  async execute(context: PromptRequestContext): Promise<void> {
    this.logEntry(context);

    if (!context.requireExecutionPlan().requiresSession) {
      this.logExit({ skipped: 'Session not required' });
      return;
    }

    try {
      const forceRestart = Boolean(context.mcpRequest.force_restart);
      const baseChainId = this.getBaseChainId(context);
      const explicitChainResume = context.hasExplicitChainId();
      const requestedChainId = explicitChainResume ? context.getRequestedChainId() : undefined;

      let resolvedSessionId = forceRestart ? undefined : context.getSessionId();
      const scopeOptions = context.getScopeOptions();
      let existingSession: ChainSession | undefined =
        !forceRestart &&
        resolvedSessionId &&
        this.chainSessionStore.hasActiveSession(resolvedSessionId)
          ? this.chainSessionStore.getSession(resolvedSessionId, scopeOptions)
          : undefined;

      if (!existingSession && !forceRestart && requestedChainId) {
        const chainSession = this.chainSessionStore.getSessionByChainIdentifier(requestedChainId, {
          includeDormant: explicitChainResume,
          ...scopeOptions,
        });
        if (chainSession) {
          existingSession = chainSession;
          resolvedSessionId = chainSession.sessionId;
        }
      }

      const isChainComplete = this.isChainComplete(existingSession);
      const hasExplicitResumeTarget = context.hasExplicitChainId();
      const isRestart = forceRestart || (isChainComplete && !hasExplicitResumeTarget);

      if (isRestart) {
        existingSession = undefined;
        resolvedSessionId = undefined;
      }

      // Earliest point that holds the resolved session. A `user_response`/`gate_verdict`
      // arriving for a run that has already finished used to fall straight through to
      // `createPendingGateReviewIfNeeded`, which opened a FRESH review (attempt 1/3) against a
      // completed run — the client was asked to re-review work the run had already accepted.
      // Answering here, before any session context is published, is what stops it: with no
      // `context.sessionContext` the capture stage skips, and with `context.response` set both
      // the execution and formatting stages skip too.
      if (
        existingSession !== undefined &&
        !isRestart &&
        this.answerWithoutResuming(context, existingSession)
      ) {
        return;
      }

      if (!resolvedSessionId) {
        resolvedSessionId = this.createSessionId(context);
      }

      let sessionContext: SessionContext;
      let decision: 'resume-chain' | 'resume-chain-id' | 'create-new' | 'create-force-restart';

      if (existingSession) {
        sessionContext = {
          sessionId: resolvedSessionId,
          chainId: existingSession.chainId,
          isChainExecution: true,
          currentStep: currentOrdinal(
            existingSession.state.nodes,
            existingSession.state.currentNodeId
          ),
          currentNodeId: existingSession.state.currentNodeId,
          totalSteps: totalOf(existingSession.state.nodes),
        };
        // The review the client is shown, read by the node it grades (`resolveShownReview`).
        const shownNodeId = resolveShownReview(existingSession);
        const pendingReview =
          shownNodeId === undefined
            ? undefined
            : this.chainSessionStore.getReview(resolvedSessionId, shownNodeId);
        if (pendingReview) {
          sessionContext.pendingReview = pendingReview;
        }
        context.state.session.resumeSessionId = resolvedSessionId;
        context.state.session.resumeChainId = existingSession.chainId;
        if (context.hasExplicitChainId()) {
          decision = 'resume-chain-id';
        } else {
          decision = 'resume-chain';
        }
      } else {
        const totalSteps = this.getTotalSteps(context);
        const chainId = this.buildChainId(baseChainId, isRestart);

        const blueprint = this.buildSessionBlueprint(context);
        const options = { ...scopeOptions, ...(blueprint ? { blueprint } : {}) };

        // Carries the ids minted at parse time into the run — the only path by which an
        // authored `id:` (or a symbolic chain's frozen `nK`) becomes the run's identity.
        const nodes = this.buildChainNodes(context, chainId, totalSteps);
        // The store reserves the run number across every server on this `state.db` (R62), so
        // the id it created the run under can differ from the one minted here.
        const created = await this.chainSessionStore.createSession(
          resolvedSessionId,
          chainId,
          totalSteps,
          context.getPromptArgs(),
          { ...options, nodes }
        );

        sessionContext = {
          sessionId: resolvedSessionId,
          chainId: created.chainId,
          isChainExecution: true,
          currentStep: 1,
          // Derived from the same node list handed to the store rather than read back off its
          // return value: a new run always stands at its first node, and depending on the
          // return would couple this stage to a store implementation detail.
          currentNodeId: nodes?.[0]?.id ?? (totalSteps > 0 ? 'n1' : null),
          totalSteps,
        };
        decision = forceRestart ? 'create-force-restart' : 'create-new';
      }

      context.sessionContext = sessionContext;
      context.state.session.lifecycleDecision = decision;

      if (existingSession !== undefined) {
        addStepNotices(context, replacedTargetNotices(context, existingSession));
      }
      await this.createPendingGateReviewIfNeeded(context, sessionContext, existingSession);

      this.logExit({
        sessionId: sessionContext.sessionId,
        chainId: sessionContext.chainId,
        pendingReview: Boolean(sessionContext.pendingReview),
        decision,
      });
    } catch (error) {
      this.handleError(error, 'Session management failed');
    }
  }

  /**
   * Answer a resume of a run that already ended, before any session context is published. True
   * when the call was answered. (A request gate targeting a step the run has passed is refused
   * earlier, by the gate registrar at stage 11, R65.)
   */
  private answerWithoutResuming(context: PromptRequestContext, session: ChainSession): boolean {
    if (!isRunComplete(session)) return false;
    context.setResponse(this.buildEndedRunResponse(session));
    context.state.session.lifecycleDecision = 'resume-completed';
    this.logExit({
      skipped: 'Run already ended',
      chainId: session.chainId,
      runStatus: session.runStatus,
    });
    return true;
  }

  /**
   * The answer a client gets when it resumes a run that already ended.
   *
   * Names the chain and the final status so a driver can tell "your run is done" apart from
   * "your chain_id was wrong" — the two were indistinguishable when the old path answered with
   * a fresh gate review. A cancelled run is not called complete: it says so, counts the
   * steps it moved past (a detached one whose worker is still out is named, not counted), and says this call saved nothing. A failed run never shows this reply: only a failed start call writes that
   * status, and the pipeline answers it with its own refusal (`reportPreviousFailure`).
   */
  private buildEndedRunResponse(session: ChainSession): ToolResponse {
    const totalSteps = totalOf(session.state.nodes);
    const cancelled = session.runStatus === 'cancelled';
    const { nodes, stepStates } = session.state;
    const unreported = cancelled ? unreportedDetachedNodeIds(nodes, stepStates) : [];
    const stepsPassed = cancelled
      ? session.executionOrder.filter((nodeId) => !unreported.includes(nodeId)).length
      : totalSteps;
    const restart = 'To run the chain again, send its command without chain_id.';
    const lines = [
      cancelled
        ? `🛑 Chain run was cancelled. Nothing in this call was saved.`
        : `✓ Chain run already complete.`,
      ``,
      `Chain: ${session.chainId}`,
      `Status: ${session.runStatus}`,
      `Steps: ${stepsPassed}/${totalSteps}`,
      ...unreported.map(
        (nodeId) => `Step ${ordinalOf(nodes, nodeId)} was handed off and its worker never reported.`
      ),
      ``,
      cancelled
        ? `This run takes no more answers. ${restart}`
        : `No user_response or gate_verdict is needed. ${restart}`,
    ];
    return { content: [{ type: 'text', text: lines.join('\n') }], isError: false };
  }

  /**
   * Creates a PendingGateReview for the current step if gates are present
   * and no review already exists. Delegates to GateEnforcementAuthority.
   */
  private async createPendingGateReviewIfNeeded(
    context: PromptRequestContext,
    sessionContext: SessionContext,
    session?: ChainSession
  ): Promise<void> {
    const check = session?.pendingShellVerification;
    if (
      context.state.gates.hasBlockingGates !== true ||
      sessionContext.pendingReview !== undefined ||
      reviewSkippedForSavedAnswer(check, sessionContext.currentNodeId, context.mcpRequest) ||
      // Stage 16 refuses this call and says it recorded nothing, so it opens no review either.
      (session !== undefined && exhaustedShellCorrectionRefusal(context, session) !== undefined)
    ) {
      return;
    }
    // A run that walked past its last node (held open on a detached node) stands on no step, so
    // there is no step to review. A review is keyed by the node it grades (R8); keying one here
    // used to stamp the last node the run left with a review of a step already answered.
    if (sessionContext.currentNodeId === null) {
      return;
    }

    // Scoped to the step this review is being opened FOR (P4-F3, DEV-T4-2). This is the review
    // feed that actually blocks a chain: `formatChainResponse` renders `buildGateReviewCTA` from
    // `pendingReview.gateIds`, which is this list. Reading the run-wide accumulator here is what
    // put a gate bound to node n2 into every step's review. `accumulatedGateIds` remains the
    // fallback for the single-prompt path, which writes no `reviewGateIds`.
    const gateIds =
      context.state.gates.reviewGateIds ?? context.state.gates.accumulatedGateIds ?? [];
    if (gateIds.length === 0) {
      return;
    }

    // Delegate to GateEnforcementAuthority for consistent review creation. The maxAttempts
    // resolution and review-shape logic live there now (P5-F6) — shared with the post-advance
    // call site in `GateEnhancementService.ensurePostAdvanceReview` — so this stage only decides
    // WHETHER to create (the guards above) and hands off WHAT (`gateIds`).
    const authority = context.gateEnforcement;
    if (!authority) {
      this.logger.warn(
        '[SessionManagement] GateEnforcementAuthority not available - cannot create pending review'
      );
      return;
    }

    const created = await authority.createReviewForStep(
      context,
      sessionContext,
      gateIds,
      check?.structuralRetry
    );
    // Stage 16 can still refuse the rest of this call, and the review stays open.
    if (created !== null) keepSentGates(context, gateIds);

    context.diagnostics.info(this.name, 'Created PendingGateReview for step gates', {
      gateIds,
      maxAttempts: created?.maxAttempts,
      enforcementMode: context.state.gates.enforcementMode,
    });
  }

  private createSessionId(context: PromptRequestContext): string {
    if (context.executionPlan?.gates.length) {
      return `review-${context.parsedCommand?.promptId}-${Date.now()}`;
    }
    return randomUUID();
  }

  private getBaseChainId(context: PromptRequestContext): string {
    const requestedChainId = context.mcpRequest.chain_id ?? context.state.session.resumeChainId;
    if (typeof requestedChainId === 'string' && requestedChainId.length > 0) {
      return stripRunNumber(requestedChainId);
    }

    const parsedChainId = context.parsedCommand?.chainId;
    if (typeof parsedChainId === 'string' && parsedChainId.length > 0) {
      return stripRunNumber(parsedChainId);
    }

    if (context.parsedCommand?.promptId) {
      return `chain-${context.parsedCommand.promptId}`;
    }
    return `chain-${Date.now().toString(36)}`;
  }

  private buildChainId(baseChainId: string, isRestart: boolean): string {
    const normalizedBase = stripRunNumber(baseChainId);
    const chainId = formatChainId(normalizedBase, this.getNextRunNumber(normalizedBase));
    this.logger.debug(
      `[SessionManagement] ${isRestart ? 'Restarting' : 'Starting'} run ${chainId}`
    );
    return chainId;
  }

  /**
   * A new run's step count: its projected steps, or 1 for a genuine single prompt.
   *
   * P6.81: a chain prompt with no projected steps throws. Counting `chainSteps` here minted
   * healthy-looking `n1..nN` nodes whose every step rendered the chain prompt's own template
   * (P6.74). Every source that names a chain prompt projects its steps before this stage, so
   * reaching here without them means a new source skipped the projection.
   */
  private getTotalSteps(context: PromptRequestContext): number {
    // Use type guard for type-safe access to chain steps
    if (context.hasChainCommand()) {
      return context.parsedCommand.steps.length;
    }
    const prompt = context.parsedCommand?.convertedPrompt;
    if ((prompt?.chainSteps?.length ?? 0) > 0) {
      throw new Error(
        `chain prompt ${prompt?.id} reached the session stage with no projected steps`
      );
    }
    return 1;
  }

  /**
   * Build the run's frozen node list from the parsed chain.
   *
   * Returns undefined when the request carries no parsed chain steps (a gated single prompt,
   * for instance) — the store then synthesizes `n1..nK` from `totalSteps`, so the caller need
   * not invent identities it does not have. A parsed chain missing minted ids anywhere falls
   * back to sequential ids for the WHOLE list rather than mixing minted and synthetic ones,
   * which would make the resulting identities depend on which steps happened to be parsed by
   * which builder.
   */
  private buildChainNodes(
    context: PromptRequestContext,
    chainId: string,
    totalSteps: number
  ): ChainNode[] | undefined {
    const steps = context.parsedCommand?.steps;
    if (!Array.isArray(steps) || steps.length === 0) {
      return undefined;
    }

    const chainSteps = context.parsedCommand?.convertedPrompt?.chainSteps;
    const allMinted = steps.every(
      (step) => typeof step.nodeId === 'string' && step.nodeId.length > 0
    );
    const fallbackIds = allMinted ? [] : mintSequentialIds(steps.length);

    if (!allMinted) {
      // The detector standing in for a required `nodeId` on ChainStepPrompt (D10): every
      // production parse path mints, so reaching here means a construction site was added
      // without one and the run's identities are synthetic.
      this.logger.warn(
        `[SessionManagement] Parsed chain ${chainId} reached session creation without minted node ids (${steps.length} steps, expected ${totalSteps}); falling back to sequential ids`
      );
    }

    return steps.map((step, index) => ({
      id: allMinted ? (step.nodeId as string) : (fallbackIds[index] as string),
      promptId: step.promptId,
      stepName: chainSteps?.[index]?.stepName ?? step.promptId,
    }));
  }

  private getNextRunNumber(baseChainId: string): number {
    return nextRunNumber(this.chainSessionStore.getRunHistory(stripRunNumber(baseChainId)));
  }

  /**
   * Whether a run has finished — the input to the auto-restart decision.
   *
   * Was `currentStep >= totalSteps`, which reads a run *standing on* its final step as
   * finished: resuming such a run without an explicit `chain_id` silently restarted it from
   * step 1 instead of continuing. The latch distinguishes the two.
   */
  private isChainComplete(session?: ChainSession): boolean {
    if (!session) {
      return false;
    }
    return isRunComplete(session);
  }

  private buildSessionBlueprint(context: PromptRequestContext): SessionBlueprint | undefined {
    if (!context.parsedCommand) {
      return undefined;
    }

    const parsedClone = this.cloneParsedCommand(context.parsedCommand);
    const planClone = this.cloneExecutionPlan(context.requireExecutionPlan());
    const requestedGates = [
      ...(planClone.requestedGates ?? []),
      ...registeredGatesSentAsObjects(
        context.state.gates.requestedOverrides?.gates,
        context.state.gates.canonicalGateIdsFromTemporary
      ),
    ].filter((gateId) => context.state.gates.aimedCanonicalGates?.has(gateId) !== true);
    if (requestedGates.length > 0) planClone.requestedGates = [...new Set(requestedGates)];
    const aimed = [...(context.state.gates.aimedCanonicalGates ?? [])];
    if (aimed.length > 0) {
      planClone.aimedGates = Object.fromEntries(aimed.map(([id, targets]) => [id, [...targets]]));
    }
    // The run's framework is decided once, here at its first call (R176): every resume decides
    // from this record, so switching the active framework later moves none of the run's steps.
    const runFrameworkId = context.frameworkAuthority.getCachedFrameworkId();
    if (runFrameworkId === undefined) {
      delete planClone.runFrameworkId;
    } else {
      planClone.runFrameworkId = runFrameworkId;
    }
    const requestGates = temporaryRequestGates(
      context.state.gates.requestedOverrides?.gates,
      context.state.gates.canonicalGateIdsFromTemporary
    );
    if (requestGates.length > 0) {
      parsedClone.requestGates = JSON.parse(JSON.stringify(requestGates)) as GateSpecification[];
    }

    const blueprint: SessionBlueprint = {
      parsedCommand: parsedClone,
      executionPlan: planClone,
    };

    if (context.gateInstructions !== undefined) {
      blueprint.gateInstructions = context.gateInstructions;
    }

    return blueprint;
  }

  private cloneParsedCommand(parsed: ParsedCommand): ParsedCommand {
    return JSON.parse(JSON.stringify(parsed)) as ParsedCommand;
  }

  private cloneExecutionPlan(plan: ExecutionPlan): ExecutionPlan {
    return JSON.parse(JSON.stringify(plan)) as ExecutionPlan;
  }
}

/**
 * The request's gates that registered as temporary gates, for the run to re-register after a
 * claim (R54): every entry but the canonical references stage 11 resolved
 * (`canonicalGateIdsFromTemporary`) — a canonical one applies to the start call's step only, and
 * restoring it would apply it again on the step the claim resumes.
 */
function temporaryRequestGates(
  gates: readonly unknown[] | undefined,
  canonicalIds: readonly string[]
): unknown[] {
  const reference = (gate: unknown): string | undefined =>
    typeof gate === 'string'
      ? gate.trim()
      : typeof gate === 'object' &&
          gate !== null &&
          typeof (gate as { id?: unknown }).id === 'string'
        ? (gate as { id: string }).id.trim()
        : undefined;
  return (gates ?? []).filter((gate) => {
    const ref = reference(gate);
    return ref === undefined || !canonicalIds.includes(ref);
  });
}

/**
 * The registered gates a call named as `{ id }`. The planner reads the plain-string spelling only;
 * stage 11 resolves this one to the same gate, and it applies to every step as that one does,
 * unless a target sent beside the id aims it (`aimedCanonicalGates`).
 */
function registeredGatesSentAsObjects(
  gates: readonly unknown[] | undefined,
  canonicalIds: readonly string[]
): string[] {
  return (gates ?? []).flatMap((gate) => {
    const id =
      typeof gate === 'object' && gate !== null ? (gate as { id?: unknown }).id : undefined;
    return typeof id === 'string' && canonicalIds.includes(id.trim()) ? [id.trim()] : [];
  });
}
