// @lifecycle canonical - Runs post-execution gate review workflows.
import { deriveGateTier } from '../../../gates/core/gate-tier.js';
import {
  JUDGE_OUTPUT_PLACEHOLDER,
  resolveJudgeGates,
  composeJudgeReviewPrompt,
} from '../../../gates/core/review-utils.js';
import { runGateReviewEvidence } from '../../../gates/services/gate-review-evidence.js';
import { resolveReviewCheckAnswer } from '../../../gates/services/gate-review-grading.js';
import { recordedStep } from '../../capture/step-capture-service.js';
import { planNodeDrivenRender } from '../../operators/node-step-projection.js';
import { describeFrozenJudgeReview } from '../decisions/gates/describe-review-for-render.js';
import { physicalReviewDefinitionIndex } from '../decisions/gates/frozen-review-definitions.js';
import { resolveGroundTruthCoverage } from '../decisions/gates/ground-truth-coverage.js';
import { resolveShownReview } from '../decisions/gates/review-target.js';
import { readSavedStep } from '../decisions/gates/saved-step.js';
import {
  projectFrozenReview,
  assertFrozenReviewAvailable,
} from '../decisions/gates/semantic-review-context.js';
import {
  hasStructuralFinding,
  selectToolReviewGateIds,
} from '../decisions/gates/structural-review-composition.js';
import { isUnknownInterruptPending } from '../decisions/mutation/interrupt-policy.js';
import { BasePipelineStage } from '../stage.js';

import type { Logger } from '#infra/logging/index.js';
import type { ExecutionRecordStore } from '#modules/chains/execution-record-store.js';
import type {
  GateCheckResult,
  GateReview,
  PendingGateTier,
} from '#shared/types/chain-execution.js';
import type { GatesConfig } from '#shared/types/core-config.js';
import type { ChainSessionService } from '#shared/types/index.js';
import type { GateDefinitionProvider } from '../../../gates/core/gate-loader.js';
import type { JudgeReviewMetadata } from '../../../gates/core/review-utils.js';
import type { GateReviewEvidence } from '../../../gates/services/gate-review-evidence.js';
import type { ScriptToolRuntimeProvider } from '../../../gates/services/script-tool-criterion-runner.js';
import type { ShellVerifyExecutor } from '../../../gates/shell/shell-verify-executor.js';
import type { PromptRequestContext } from '../../context/index.js';
import type { ChainOperatorExecutor } from '../../operators/chain-operator-executor.js';
import type { ChainStepRenderResult } from '../../operators/types.js';

type GatesConfigProvider = () => GatesConfig | undefined;

/** Optional collaborators for {@link GateReviewStage}. */
export interface GateReviewCollaborators {
  /**
   * Ledger writer for the one step this stage renders that StepExecutionStage never does.
   * Optional, matching stages 18 and 21: absent, the render still happens, just unledgered.
   */
  executionRecordStore?: ExecutionRecordStore | null;
  /**
   * Registry + executor for `script_tool` criteria. Read through a provider because the
   * workspace script loader is rebuilt on every prompt reload. Absent, `script_tool`
   * criteria fail closed and say so — never silently skip, which is the defect that left
   * this whole criteria type inert.
   */
  scriptToolRuntime?: ScriptToolRuntimeProvider;
  /**
   * Executor for `shell_verify` criteria. The SAME instance the inline
   * `:: verify:` path uses, so the gate master switch and the operator allowlist
   * it carries govern both. Absent, criteria FAIL CLOSED and say so — never
   * silently skip, which is the defect that left `script_tool` inert and which a
   * first cut of this wiring reintroduced here.
   */
  shellVerifyExecutor?: ShellVerifyExecutor;
}

/**
 * Whether this call has the review's checks run on the answer it already holds: a bare resume, or a
 * `skip` past a typed check that leaves the step to this review. Without that a verdict sent next
 * is refused for results nobody recorded. Text beside a `gate_action` is a note, never an answer.
 */
function gradesSavedAnswer(context: PromptRequestContext, response: string | undefined): boolean {
  const { command, gate_action: action } = context.mcpRequest;
  if (context.getRequestedChainId() === undefined || command !== undefined) return false;
  if (context.getGateVerdict() !== undefined) return false;
  return action === undefined ? response === undefined : action === 'skip';
}

/**
 * Pipeline Stage 20: Gate Review Rendering
 *
 * Renders synthetic gate review steps when a session has a pending review.
 * When gates declare ground-truth criteria — `shell_verify` (exit codes) or `script_tool`
 * (a registered tool returning a structured verdict) — checks the reviewed step's captured
 * answer and enriches the review feedback with the results.
 *
 * The verdict processor runs the same checks when a verdict arrives with its answer.
 */
export class GateReviewStage extends BasePipelineStage {
  readonly name = 'GateReview';

  constructor(
    private readonly chainOperatorExecutor: ChainOperatorExecutor,
    private readonly chainSessionStore: ChainSessionService,
    private readonly gateDefinitionProvider: GateDefinitionProvider | null,
    logger: Logger,
    private readonly gatesConfigProvider: GatesConfigProvider,
    /**
     * Optional collaborators, grouped rather than appended. The stage carries the four it
     * cannot work without plus the config provider; every further positional argument makes
     * each call site harder to read than the one before, and a `null` in slot six tells a
     * reader nothing about which collaborator it is. Matches `ChainOperatorCollaborators`.
     */
    private readonly collaborators: GateReviewCollaborators = {}
  ) {
    super(logger);
  }

  /**
   * Ledger the first step of a run that this stage — not StepExecutionStage — rendered.
   *
   * OQ6 trace result. On a gated chain the start call creates the pending review in
   * SessionManagementStage, so StepExecutionStage takes its `pendingReview` early exit and its
   * `working` append never runs; THIS stage renders step 1 instead, and appended nothing. Every
   * later step is rendered by stage 18 on the call that clears the previous review, so exactly
   * one row was missing per run — the measured `planned 3 / executed 2`.
   *
   * Scoped to the run-creating call for that reason: on any resume the current step already has
   * a row from stage 18, and appending again would add a duplicate `working` row per gate retry.
   */
  private ledgerFirstRenderedStep(
    context: PromptRequestContext,
    session: NonNullable<PromptRequestContext['sessionContext']>
  ): void {
    if (this.collaborators.executionRecordStore == null) return;

    const decision = context.state.session.lifecycleDecision;
    if (decision !== 'create-new' && decision !== 'create-force-restart') return;

    const currentNodeId = session.currentNodeId ?? undefined;
    const stepNumber = session.currentStep ?? 1;
    // The one record-step resolution every step-level writer uses (R66): the renderer's, over the
    // run's live nodes, so the row names the prompt that rendered.
    const { step, promptId } = recordedStep(
      context,
      this.chainSessionStore.getSession(session.sessionId, context.getScopeOptions()),
      currentNodeId,
      stepNumber
    );

    const renderedAt = Date.now();
    this.collaborators.executionRecordStore.append({
      sessionId: session.sessionId,
      ...(session.chainId !== undefined ? { chainId: session.chainId } : {}),
      stepNumber,
      // Prefer the id on the resolved step over the session's, for the same reason stage 18
      // does: the step object is what this stage rendered. Falls back to the session's node id,
      // then to nothing — this stage resolves its step by either key already.
      ...(step?.nodeId !== undefined
        ? { nodeId: step.nodeId }
        : currentNodeId !== undefined
          ? { nodeId: currentNodeId }
          : {}),
      ...(promptId !== undefined ? { promptId } : {}),
      status: 'working',
      substate: { renderedAt },
      startedAt: renderedAt,
      scope: context.getScopeOptions(),
    });
  }

  /**
   * Write this call's ground-truth evidence onto the pending review and return the stored shape.
   *
   * Two fields, one write:
   *
   * - `checkResults` — what the runners just produced. Omitted entirely when nothing ran, so a
   *   review whose gates are all reminders records nothing and the processor has nothing to
   *   refuse on, which is the intended reading of ruling B4.
   * - `gateTiers` — each gate's tier by `deriveGateTier`. The formatting layer needs it and has
   *   no synchronous reach to gate definitions (`ResponseAssembler` takes no gate provider), and
   *   this stage is already the one holding the provider. Recorded even when NO check ran,
   *   because that is precisely the all-reminder review whose verdict template must carry no
   *   `per_gate` block at all.
   *
   * Everything else on the review is carried through untouched: the store persists what it is
   * handed, so a field dropped here is a field deleted from the session.
   */
  private async recordReviewEvidence(
    sessionId: string,
    review: GateReview,
    checkResults: GateCheckResult[],
    gateDefinitionProvider: GateDefinitionProvider
  ): Promise<GateReview> {
    const gateTiers = await this.deriveGateTiers(review, gateDefinitionProvider);

    if (checkResults.length === 0 && Object.keys(gateTiers).length === 0) {
      return review;
    }

    const enriched: GateReview = {
      ...review,
      ...(checkResults.length > 0 ? { checkResults } : {}),
      ...(Object.keys(gateTiers).length > 0 ? { gateTiers } : {}),
    };
    await this.chainSessionStore.setPendingGateReview(sessionId, enriched);
    return enriched;
  }

  /**
   * Tier per gate id, from the same derivation the gate index prints (`deriveGateTier`).
   *
   * A gate the provider cannot load contributes no entry rather than a guessed one — readers
   * treat a missing id as `check`, which keeps an unloadable gate attestable instead of
   * silently demoting it to a reminder nobody grades.
   */
  private async deriveGateTiers(
    review: GateReview,
    gateDefinitionProvider: GateDefinitionProvider
  ): Promise<Record<string, PendingGateTier>> {
    const frozen = projectFrozenReview(review);
    assertFrozenReviewAvailable(frozen);
    if (frozen.definitions !== undefined)
      return Object.fromEntries(
        frozen.definitions.map((definition) => [definition.id, deriveGateTier(definition)])
      );
    const gateIds = review.gateIds;

    try {
      const definitions = await gateDefinitionProvider.loadGates(gateIds);
      const tiers: Record<string, PendingGateTier> = {};
      for (const definition of definitions) {
        tiers[definition.id] = deriveGateTier(definition);
      }
      return tiers;
    } catch (error) {
      this.logger.warn('[GateReview] Failed to derive gate tiers for pending review', {
        gateIds,
        error: error instanceof Error ? error.message : String(error),
      });
      return {};
    }
  }

  /**
   * The render this stage is about to replace, when the review is about a DIFFERENT node.
   *
   * Every gate review re-renders the reviewed step and overwrites `context.executionResults`,
   * which is correct while the reviewed step is the one the run stands on. Row 2.11 made the two
   * come apart: a phase-guard review grades the step just CAPTURED, and StepResponseCaptureStage
   * has already advanced the run to the next node — the node StepExecutionStage rendered into
   * `executionResults` moments ago. Discarding that render leaves the client holding a review of
   * step N and a run standing on step N+1 it was never shown; when N+1 is delegated it is also
   * unresumable, because the reply must echo a token only that render prints.
   *
   * Keyed on node identity, not on delegation: what makes the render worth keeping is that it is
   * about a different step than the review, and a client that must act on both needs both.
   * Returns '' when the review's node (`GateReview.nodeId`, the node it grades) is the one the
   * run stands on, when the run stands on no node, or when nothing was rendered
   * (stage 18 takes its pending-review early exit on a retry, which is also where the brief is
   * deliberately suppressed).
   */
  private resolveCarriedRender(
    context: PromptRequestContext,
    review: Pick<GateReview, 'nodeId'>,
    run: { state: { currentNodeId: string | null } } | undefined
  ): string {
    const reviewedNodeId = review.nodeId;
    const standingNodeId = run?.state.currentNodeId ?? context.sessionContext?.currentNodeId;
    if (standingNodeId == null || standingNodeId === reviewedNodeId) return '';

    const rendered = context.executionResults?.content;
    return typeof rendered === 'string' && rendered.trim().length > 0 ? rendered : '';
  }

  private async verifyReviewAnswer(
    context: PromptRequestContext,
    review: GateReview,
    provider: GateDefinitionProvider,
    definitions: ReturnType<typeof physicalReviewDefinitionIndex>,
    inlineHeld: boolean
  ): Promise<GateReviewEvidence> {
    const captured = context.state.session.capturedStep;
    const response = context.mcpRequest.user_response?.trim();
    const answer = resolveReviewCheckAnswer(
      review,
      captured === undefined || context.state.gates.verdictDetection?.nodeId === captured.nodeId
        ? undefined
        : { nodeId: captured.nodeId, content: response },
      !inlineHeld && gradesSavedAnswer(context, response)
    );
    if (answer === undefined) {
      return { shellResults: [], scriptResults: [], section: '', checkResults: [] };
    }
    return runGateReviewEvidence(
      selectToolReviewGateIds(review),
      provider,
      answer,
      this.collaborators,
      context.getScopeOptions(),
      definitions
    );
  }

  /**
   * A gated single prompt has no chain step to render again, so its review is shown under the
   * prompt itself. Where that prompt stands is read off the run: a FAIL can open the review before
   * any answer came, and the form then asks for the answer too.
   */
  private recordSinglePromptStanding(
    context: PromptRequestContext,
    sessionId: string,
    nodeId: string | undefined
  ): void {
    const run = this.chainSessionStore.getSession(sessionId, context.getScopeOptions());
    const results = context.executionResults;
    if (nodeId === undefined || run === undefined || results === undefined) return;
    const { standing } = readSavedStep(run, nodeId);
    context.executionResults = { ...results, metadata: { ...results.metadata, standing } };
  }

  async execute(context: PromptRequestContext): Promise<void> {
    this.logEntry(context);

    const sessionContext = context.sessionContext;
    const sessionId = sessionContext?.sessionId;
    if (!sessionId || !sessionContext?.pendingReview) {
      this.logExit({ skipped: 'No pending gate review' });
      return;
    }

    const steps = context.parsedCommand?.steps;
    if (!Array.isArray(steps) || steps.length === 0) {
      this.recordSinglePromptStanding(context, sessionId, sessionContext.pendingReview.nodeId);
      this.logExit({ skipped: 'No chain steps available for gate review rendering' });
      return;
    }

    // The review the client is shown (`resolveShownReview`), read by the node it grades.
    const run = this.chainSessionStore.getSession(sessionId, context.getScopeOptions());
    const shownNodeId = run === undefined ? undefined : resolveShownReview(run);
    const pendingReview =
      shownNodeId === undefined
        ? undefined
        : this.chainSessionStore.getReview(sessionId, shownNodeId);
    if (!pendingReview) {
      this.logExit({ skipped: 'Pending gate review missing from session manager' });
      return;
    }

    context.sessionContext = { ...sessionContext, pendingReview };

    if (isUnknownInterruptPending(pendingReview)) {
      context.executionResults = { content: '', generatedAt: Date.now() };
      this.logExit({ skipped: 'Blocking-unknown interrupt has no work prompt' });
      return;
    }

    // The review handed to the renderer below. Reassigned once, when this stage records check
    // results onto it (ruling B4) — the store copy and the context copy must be the same object
    // or the assembler renders a template built from stale evidence in the very same call.
    let reviewForRender: GateReview = pendingReview;

    try {
      assertFrozenReviewAvailable(projectFrozenReview(pendingReview));
      const physicalDefinitions = physicalReviewDefinitionIndex(pendingReview);
      // Run the gates' ground-truth criteria (`gate-review-evidence.ts`, shared with a detached
      // node's review). The agent's response is forwarded so gates that opt in via
      // `shell_stdin_source: 'agent_response'` can verify response-content claims (file paths,
      // line numbers, symbols) against ground truth. A failing check of either kind blocks, and
      // coverage requires every required gate to have been verified by SOMETHING.
      // A verdict that came with its answer was graded before it landed; those checks do not run
      // again below, so their output is the one this review shows.
      const graded = context.state.gates.verdictCheckOutput;
      let shellSection = graded?.nodeId === pendingReview.nodeId ? graded.section : '';
      const gateDefinitionProvider = this.gateDefinitionProvider;
      if (gateDefinitionProvider && pendingReview.gateIds.length > 0) {
        const evidence = await this.verifyReviewAnswer(
          context,
          pendingReview,
          gateDefinitionProvider,
          physicalDefinitions,
          run?.pendingShellVerification?.nodeId === pendingReview.nodeId
        );
        const { checkResults } = evidence;
        if (evidence.section !== '') shellSection = evidence.section;

        const coverage = resolveGroundTruthCoverage({
          requiredGateIds: pendingReview.gateIds,
          reviewDefinitions: physicalDefinitions,
          structuralPending: hasStructuralFinding(pendingReview),
          results: checkResults,
          priorVerifiedGateIds: context.state.gates.shellVerifyPassedForGates ?? [],
        });

        context.diagnostics.info(this.name, 'Gate review check coverage', {
          sessionId,
          satisfied: coverage.satisfied,
          reason: coverage.reason,
        });

        // A split verdict reads these results on its next call, including when every tool passed.
        reviewForRender = await this.recordReviewEvidence(
          sessionId,
          pendingReview,
          checkResults,
          gateDefinitionProvider
        );
        context.sessionContext = { ...context.sessionContext, pendingReview: reviewForRender };
      }

      // R63: one framework-injection decision per call. The review render honours the call's
      // recorded system-prompt decision exactly as stage 18's normal render does, so a step's
      // framework block does not depend on which stage rendered it. Only that decision: the
      // call's gate-guidance decision targets steps (shipped `target: "steps"`), and handed to a
      // review it hides the very gates the review asks a verdict on.
      const chainContext = {
        ...this.chainSessionStore.getChainContext(sessionId, context.getScopeOptions()),
        // The current request owns dispatch identity, just as on stage 18's normal render.
        // Keep it on this render context: persisting it would pin a later client to this one.
        requestIdentityContext: context.state.identity.context,
        clientProfile: context.state.identity.context?.clientProfile,
        injectionState: { systemPrompt: context.state.injection.systemPrompt },
      };
      // Node-driven, for the same reason stage 18 is (P4 row 3.4 / DEV-T3-7). The review body is
      // the reviewed step's own template, and `resolveReviewStep` locates it with the ordinal
      // `getChainContext` publishes — which counts the RUN's nodes. Handing it the parse-time
      // array put the two on different scales the moment a node was inserted, so a review opened
      // on a step after an insertion quoted the NEXT step's task back to the client.
      // The render this stage is about to REPLACE, kept when the review is not about the node
      // that render targeted (row 2.11). Resolved before the review render so it reads stage
      // 18's output, not this stage's.
      const carriedRender = this.resolveCarriedRender(context, pendingReview, run);
      const reviewSteps = planNodeDrivenRender({
        nodes: run?.state.nodes ?? [],
        parseSteps: steps,
        currentNodeId: run?.state.currentNodeId ?? context.sessionContext.currentNodeId,
        fallbackOrdinal: context.sessionContext.currentStep ?? 1,
        ledger: run?.unknownsLedger,
      }).steps;
      const renderResult = await this.chainOperatorExecutor.renderStep({
        executionType: 'gate_review',
        stepPrompts: reviewSteps,
        chainContext,
        review: reviewForRender,
        additionalGateIds: reviewForRender.gateIds,
        scope: context.getScopeOptions(),
        pendingCheck: run?.pendingShellVerification,
        ...(context.executionPlan?.modifiers !== undefined
          ? { runModifiers: context.executionPlan.modifiers }
          : {}),
        // The run's framework decision, which a contributed step renders under (R88).
        ...(context.frameworkAuthority.getCachedFrameworkId() !== undefined
          ? { runFrameworkId: context.frameworkAuthority.getCachedFrameworkId() }
          : {}),
      });

      this.recordReviewedDeclaration(sessionId, renderResult);

      const judgeMetadata = await this.renderJudgeMetadata(pendingReview);

      context.executionResults = {
        content: [renderResult.content, carriedRender, shellSection]
          .filter((part) => part !== '')
          .join('\n\n'),
        metadata: {
          stepNumber: renderResult.stepNumber,
          totalSteps: renderResult.totalSteps,
          promptId: renderResult.promptId,
          promptName: renderResult.promptName,
          standing: renderResult.standing,
          gateReview: {
            gateIds: pendingReview.gateIds,
            attemptCount: pendingReview.attemptCount,
            maxAttempts: pendingReview.maxAttempts,
          },
          ...(judgeMetadata ? { judge: judgeMetadata } : {}),
        },
        generatedAt: Date.now(),
      };

      this.ledgerFirstRenderedStep(context, context.sessionContext);

      // Record diagnostic for gate review rendering
      context.diagnostics.info(this.name, 'Gate review step rendered', {
        sessionId,
        gateIds: pendingReview.gateIds,
        attemptCount: pendingReview.attemptCount,
        maxAttempts: pendingReview.maxAttempts,
        contentLength: renderResult.content.length,
      });

      this.logExit({
        renderedGateReview: true,
        gateCount: pendingReview.gateIds.length,
        attemptCount: pendingReview.attemptCount,
      });
    } catch (error) {
      this.handleError(error, 'Failed to render gate review step');
    }
  }

  /** Compose the existing context-isolated judge prompt for the assembler (P4.133). */
  private async renderJudgeMetadata(review: GateReview): Promise<JudgeReviewMetadata | undefined> {
    const frozen = projectFrozenReview(review);
    if (frozen.definitions !== undefined) return describeFrozenJudgeReview(frozen);
    if (this.gateDefinitionProvider === null || review.gateIds.length === 0) return undefined;
    const gatesConfig = this.gatesConfigProvider();
    const { judgeGates } = await resolveJudgeGates(
      review.gateIds,
      this.gateDefinitionProvider,
      gatesConfig?.evaluation
    );
    if (judgeGates.length === 0) return undefined;
    const result = composeJudgeReviewPrompt(judgeGates, JUDGE_OUTPUT_PLACEHOLDER);
    return {
      judgePrompt: result.judgePrompt,
      judgeGateIds: result.judgeGateIds,
      ...(result.modelHint !== undefined ? { modelHint: result.modelHint } : {}),
    };
  }

  /**
   * Record the reviewed node's declaration, as stage 18 records a normal render's (P4.115).
   * Stage 18 never renders a step held by a review, so this is the only record that step can
   * have — and stage 19 grades its answer against exactly this, not against the run's union.
   */
  private recordReviewedDeclaration(sessionId: string, renderResult: ChainStepRenderResult): void {
    if (renderResult.declaredSections === undefined || renderResult.declaredNodeId === undefined) {
      return;
    }
    this.chainSessionStore.recordStepDeclaration(
      sessionId,
      renderResult.declaredNodeId,
      renderResult.declaredSections
    );
  }
}
