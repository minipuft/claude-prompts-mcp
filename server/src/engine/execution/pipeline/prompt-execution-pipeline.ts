// @lifecycle canonical - Coordinates prompt execution across ordered stages.
import { randomUUID } from 'crypto';

import { trace, SpanStatusCode, context as otelContext } from '@opentelemetry/api';

import {
  buildCommandMetric,
  buildStageMetric,
  summarizeStageAttempt,
  type CommandOutcome,
  type StageAttempt,
} from './execution-metrics.js';
import { buildRootSpanAttributes } from './execution-telemetry.js';
import { formatStageOrderViolations, validateStageOrder } from './validate-stage-order.js';
import { keepSentGates, nameWhatWasKept } from '../capture/refused-call.js';
import { StepRecordSettlement } from '../capture/step-record-settlement.js';
import { PromptRequestContext } from '../context/index.js';

import type { Logger } from '#infra/logging/index.js';
import type { ExecutionRecordStore } from '#modules/chains/execution-record-store.js';
import type { ExecutionRecord } from '#shared/types/chain-execution.js';
import type { ChainSessionService } from '#shared/types/chain-session.js';
import type {
  MetricsCollector,
  PipelineStageStatus,
  MetricStatus,
  McpToolRequest,
  ToolResponse,
  HookRegistryPort,
  PipelineHookContext,
} from '#shared/types/index.js';
import type { GateEnforcementAuthority } from './decisions/index.js';
import type { StageMetricSummary } from './execution-telemetry.js';
import type { PipelineStage } from './stage.js';
import type { TemporaryGateRegistry } from '../../gates/core/temporary-gate-registry.js';
import type { Span } from '@opentelemetry/api';

/**
 * Canonical Prompt Execution Pipeline orchestrator.
 */
/** Everything the pipeline needs that is not a stage. */
export interface PipelinePorts {
  logger: Logger;
  metricsProvider: () => MetricsCollector | undefined;
  hookRegistry?: HookRegistryPort;
  /**
   * Assigned onto every PromptRequestContext before the first stage runs. Built once
   * by `PipelineBuilder` — it depends only on construction-time services, so it
   * has no reason to be rebuilt per request.
   */
  gateEnforcement?: GateEnforcementAuthority;

  /**
   * Optional so the pipeline still runs where persistence is unavailable, matching how
   * stages 18 and 21 receive it. Emission is best-effort by design — see `append`.
   */
  executionRecordStore?: ExecutionRecordStore;

  /**
   * Read-only source of the run-level telemetry stamped onto the terminal record this
   * pipeline emits on the failure path. Present here as well as on stage 21 because both
   * are terminal-record writers: wiring only one leaves failed runs with NULL telemetry
   * while completed runs carry it.
   */
  chainSessionStore?: ChainSessionService;

  /**
   * Where a run adopts the temporary gates its calls register (R47). Optional for the same
   * reason as `chainSessionStore`: a pipeline wired without one registers no temporary gates.
   */
  temporaryGateRegistry?: TemporaryGateRegistry;
}

export class PromptExecutionPipeline {
  private readonly stages: readonly PipelineStage[];
  private readonly logger: Logger;
  private readonly metricsProvider: () => MetricsCollector | undefined;
  private readonly hookRegistry: HookRegistryPort | undefined;
  private readonly gateEnforcement: GateEnforcementAuthority | undefined;
  private readonly executionRecordStore: ExecutionRecordStore | undefined;
  private readonly chainSessionStore: ChainSessionService | undefined;
  private readonly temporaryGateRegistry: TemporaryGateRegistry | undefined;
  private readonly stepRecords: StepRecordSettlement | undefined;

  /**
   * @param stages Executed in array order. The caller owns the ordering and its
   *   rationale — see `PipelineBuilder.build()`, which is the only production
   *   construction site.
   * @param ports Grouped rather than positional: this list has grown twice, and
   *   four positional parameters is the lint ceiling.
   */
  constructor(stages: readonly PipelineStage[], ports: PipelinePorts) {
    if (stages.length === 0) {
      throw new Error('PromptExecutionPipeline requires at least one stage');
    }
    const orderViolations = validateStageOrder(stages);
    if (orderViolations.length > 0) {
      throw new Error(
        `PromptExecutionPipeline received a stage array that violates ${orderViolations.length} declared ordering constraint(s):\n${formatStageOrderViolations(orderViolations)}`
      );
    }
    this.stages = stages;
    this.logger = ports.logger;
    this.metricsProvider = ports.metricsProvider;
    this.hookRegistry = ports.hookRegistry;
    this.gateEnforcement = ports.gateEnforcement;
    this.executionRecordStore = ports.executionRecordStore;
    this.chainSessionStore = ports.chainSessionStore;
    this.temporaryGateRegistry = ports.temporaryGateRegistry;
    this.stepRecords =
      this.executionRecordStore !== undefined && this.chainSessionStore !== undefined
        ? new StepRecordSettlement(this.executionRecordStore, this.chainSessionStore, this.logger)
        : undefined;
  }

  /**
   * Close out the ledger series for a run that died inside any stage.
   *
   * Emitted here rather than from stages 18/21 because those are the renderer and the
   * formatter: a throw in any of the other twenty stages never reaches either, and its
   * last record would stay `working` forever. This catch is the pipeline's single error
   * boundary, so it is the one place that sees every failure.
   */
  private emitFailureRecord(context: PromptRequestContext, failure: Error): void {
    const store = this.executionRecordStore;
    const session = context.sessionContext;
    if (store === undefined || session === undefined) return;

    const failedAt = Date.now();
    const telemetry = this.chainSessionStore?.getRunTelemetry(
      session.sessionId,
      context.getScopeOptions()
    );
    store.append({
      sessionId: session.sessionId,
      chainId: session.chainId,
      // `nodeId` deliberately omitted: this closes out the RUN from the pipeline's single error
      // boundary, which sees every failure but not which node was mid-render. `buildAppendParams`
      // binds the column NULL for it. The prompt is the run's own — the parsed command's, the one
      // the run id names (R66); absent when the failure came before a command parsed.
      ...(context.parsedCommand?.promptId !== undefined
        ? { promptId: context.parsedCommand.promptId }
        : {}),
      status: 'failed',
      errorMessage: failure.message,
      startedAt: failedAt,
      completedAt: failedAt,
      scope: context.getScopeOptions(),
      ...(telemetry ?? {}),
    });
  }

  /**
   * A start call that throws leaves a run nothing was rendered for (R55): the client got the
   * error, not step 1. "Start call" is stage 13's own `lifecycleDecision` for the call that created
   * the run (`create-new` / `create-force-restart`) — the fact stage 20 already reads for "the
   * run-creating call". The run ends `failed` (R56) — the one status no other path writes, so a
   * later `chain_id` is refused on the status itself, naming the `failed` record just written
   * ({@link reportPreviousFailure}); an operator's `abort` stays `cancelled`. Ending it releases
   * its gates (`onRunEnded`, fired for every terminal status). A later call's throw leaves the run
   * `working`.
   *
   * A transition that fails is logged, not thrown: this runs inside the error boundary, and the
   * failure the caller must see is the one that brought it here.
   */
  private async endRunOfFailedStartCall(
    context: PromptRequestContext,
    failure: Error
  ): Promise<void> {
    const decision = context.state.session.lifecycleDecision;
    const sessionId = context.sessionContext?.sessionId;
    if (
      (decision !== 'create-new' && decision !== 'create-force-restart') ||
      sessionId === undefined ||
      this.chainSessionStore === undefined
    ) {
      return;
    }
    try {
      await this.chainSessionStore.transitionRunStatus(sessionId, 'failed');
    } catch (cancelError) {
      this.logger.error('[Pipeline] Could not end the run of a failed start call', {
        sessionId,
        failure: failure.message,
        error: toError(cancelError).message,
      });
    }
  }

  /**
   * Name the previous call's failure on this call's reply, once (R55). A resume stage 13 answered
   * as already ended is refused when the run's STATUS is `failed` — only a failed start call
   * writes it (R56) — naming the newest run-level `failed` record; any other ended run keeps
   * stage 13's reply, so a run an operator cancelled right after a call threw reads as cancelled.
   * On a live run, the newest record written before this call (below `watermark`) being that
   * run-level `failed` one means the call before this one threw, and the reply is prefixed with
   * it; this call's own records then sit above it, so the call after says nothing. The pipeline
   * owns this because it wrote the record, and because it is the one point every reply passes: a
   * stage that sets a response early skips the formatting stage.
   */
  private reportPreviousFailure(
    context: PromptRequestContext,
    watermark: string | undefined
  ): void {
    const response = context.response;
    const sessionId = context.sessionContext?.sessionId ?? context.getSessionId();
    if (
      this.executionRecordStore === undefined ||
      watermark === undefined ||
      response === undefined ||
      sessionId === undefined
    ) {
      return;
    }
    const scope = context.getScopeOptions();
    const isRunLevelFailure = (record: ExecutionRecord): boolean =>
      record.status === 'failed' && record.nodeId === undefined && record.stepNumber === undefined;
    const earlier = this.executionRecordStore
      .queryBySession(sessionId, scope)
      .filter((record) => record.executionId < watermark);
    if (context.state.session.lifecycleDecision === 'resume-completed') {
      if (this.chainSessionStore?.getSession(sessionId, scope)?.runStatus !== 'failed') return;
      const failed = earlier.filter(isRunLevelFailure).at(-1);
      const message = failed?.errorMessage ?? 'no message recorded';
      const chainId = context.state.session.resumeChainId ?? failed?.chainId ?? sessionId;
      context.setResponse({
        content: [
          {
            type: 'text',
            text:
              `❌ **Run Refused**: run \`${chainId}\` failed on its start call: ${message}\n\n` +
              'Nothing was rendered for it, so there is nothing to resume. Start a new run with ' +
              'the chain command.',
          },
        ],
        isError: true,
      });
      return;
    }
    const previous = earlier.at(-1);
    if (previous === undefined || !isRunLevelFailure(previous)) {
      return;
    }
    const message = previous.errorMessage ?? 'no message recorded';
    const [first, ...rest] = response.content;
    if (first?.type !== 'text') {
      return;
    }
    context.setResponse({
      ...response,
      content: [
        { ...first, text: `⚠️ The previous call failed: ${message}\n\n${first.text}` },
        ...rest,
      ],
    });
  }

  /**
   * Say which steps this call renamed, and which checks and gates it left with no step. Here because a
   * stage that sets a response early, as a failing check or a refusal does, skips the footer, and the call
   * after this one no longer knows. A refusal is also told what the run took from the call before it.
   */
  private reportStepNotices(context: PromptRequestContext): void {
    const response = context.response;
    const [first, ...rest] = response?.content ?? [];
    if (response === undefined || first?.type !== 'text') return;
    const said =
      response.isError === true
        ? nameWhatWasKept(first.text, context.state.session.keptFromCall)
        : first.text;
    const printed = new Set(said.split('\n'));
    const notices = (context.state.gates.stepNotices ?? []).filter((line) => !printed.has(line));
    const text = [said, ...notices].join('\n');
    if (text === first.text) return;
    context.setResponse({ ...response, content: [{ ...first, text }, ...rest] });
  }

  /**
   * The ONE point a run adopts the temporary gates its calls register (R47): after the stage
   * loop, whether it completed or threw (P6.111), where the session exists even on the call that
   * created it (stage 13 runs after the stages that register gates), and before
   * {@link completeFinishedRun}, so a run that ends on this call releases them with everything
   * else it owns. A call with no run adopts nothing; stage 02's cleanup removes its gates when
   * the response is set.
   */
  private adoptCallGatesIntoRun(context: PromptRequestContext): void {
    const sessionId = context.sessionContext?.sessionId;
    if (sessionId === undefined || this.temporaryGateRegistry === undefined) return;
    const adopted = this.temporaryGateRegistry.adoptIntoRun(
      sessionId,
      context.state.gates.temporaryGateIds,
      context.sessionContext?.chainId
    );
    if (adopted) keepSentGates(context);
  }

  /**
   * The pipeline's one run-completion point (P4.157 / R12): ask the store to complete a run that
   * stands past its last node. Asked after the stage loop, whichever stage ended the call — a
   * shell-verification bounce (stage 17) or a session short-circuit (stage 13) sets the response
   * before any later stage runs, and a run the capture (stage 16) walked off its last node on
   * that call was left `working` with no `chain/complete`. It must run AFTER every review the
   * call can open exists — stage 16 advances before stage 19 grades the answer that did it and
   * stage 20 renders — so the store's close guard sees them; `transitionRunStatus` decides.
   */
  private async completeFinishedRun(context: PromptRequestContext): Promise<void> {
    const sessionId = context.sessionContext?.sessionId;
    if (sessionId === undefined || this.chainSessionStore === undefined) return;
    await this.chainSessionStore.completeHeldRun(sessionId);
  }

  /**
   * Execute the configured pipeline for the given MCP request.
   */
  async execute(mcpRequest: McpToolRequest): Promise<ToolResponse> {
    const context = new PromptRequestContext(mcpRequest, this.logger);
    if (this.gateEnforcement !== undefined) {
      context.gateEnforcement = this.gateEnforcement;
    }
    const rootSpan = this.startRootSpan(context);

    // If telemetry active, wrap execution in root span context
    // so trace.getActiveSpan() works for hook observer events
    if (rootSpan !== undefined) {
      return otelContext.with(trace.setSpan(otelContext.active(), rootSpan), () =>
        this.executePipelineStages(context, rootSpan)
      );
    }
    return this.executePipelineStages(context);
  }

  private async executePipelineStages(
    context: PromptRequestContext,
    rootSpan?: Span
  ): Promise<ToolResponse> {
    this.logger.info('[Pipeline] Starting execution', {
      command: context.mcpRequest.command ?? '<response-only>',
      chainId: context.mcpRequest.chain_id,
    });

    const pipelineStart = Date.now();
    // Taken before any stage runs, so the run's records below it are earlier calls' (R55).
    const recordWatermark = this.executionRecordStore?.watermark();
    const commandMetricId = this.createCommandMetricId();
    context.state.lifecycle.metricId = commandMetricId;
    // Owned here rather than by `runStages` because the catch and finally blocks
    // below report whatever ran before a failure — an accumulator returned only on
    // success would be empty in exactly the case the metrics matter most.
    const stageMetrics: StageMetricSummary[] = [];
    let commandStatus: MetricStatus = 'success';
    let commandError: string | undefined;

    try {
      let earlyExitStage: string | undefined;
      let callFailed = true;
      try {
        earlyExitStage = await this.runStages(context, stageMetrics);
        callFailed = false;
      } finally {
        // Throw or not (P6.111): a throw does not end the run, so a stage failing after stage 13
        // created or resumed it must still hand it this call's gates, or they go as unowned.
        this.adoptCallGatesIntoRun(context);
        // After every check of this call, and on a throw too: a captured answer keeps its row.
        this.stepRecords?.settle(context, { failed: callFailed });
      }
      await this.completeFinishedRun(context);

      if (!context.response) {
        throw new Error('Pipeline completed without producing a response');
      }
      this.reportPreviousFailure(context, recordWatermark);

      if (context.response.isError) {
        commandStatus = 'error';
        commandError = this.extractResponseError(context.response);
      }
      this.reportStepNotices(context);

      this.logCompletion(earlyExitStage, pipelineStart, stageMetrics);
      this.finishRootSpan(rootSpan, {
        context,
        stageMetrics,
        pipelineStart,
        status: commandStatus,
        error: messageAsError(commandError),
      });
      return context.response;
    } catch (error) {
      const failure = toError(error);
      commandStatus = 'error';
      commandError = failure.message;
      this.logger.error('[Pipeline] Execution failed', {
        error: failure.message,
        stages: stageMetrics,
      });
      this.emitFailureRecord(context, failure);
      await this.endRunOfFailedStartCall(context, failure);
      this.finishRootSpan(rootSpan, {
        context,
        stageMetrics,
        pipelineStart,
        status: 'error',
        error: failure,
        errorType: failure.message,
      });
      throw failure;
    } finally {
      this.recordCommandExecutionMetric(context, {
        commandId: commandMetricId,
        startTime: pipelineStart,
        endTime: Date.now(),
        status: commandStatus,
        errorMessage: commandError,
      });
      await this.runLifecycleCleanupHandlers(context);
    }
  }

  /**
   * Run stages in order until one produces a response.
   *
   * @returns the name of the stage that short-circuited, or undefined if every stage ran.
   */
  private async runStages(
    context: PromptRequestContext,
    stageMetrics: StageMetricSummary[]
  ): Promise<string | undefined> {
    let previousState = this.captureContextState(context);

    for (let i = 0; i < this.stages.length; i++) {
      const stage = this.stages[i] as PipelineStage;
      const { summary, failure } = await this.runStage(stage, i, context);
      stageMetrics.push(summary);

      const currentState = this.captureContextState(context);
      this.logContextTransitions(stage.name, previousState, currentState);
      previousState = currentState;

      // Rethrown here rather than inside `runStage` so a failed stage still records
      // its metrics, span and context transition before the error propagates.
      if (failure !== undefined) {
        throw failure.error;
      }

      if (context.response) {
        return stage.name;
      }
    }

    return undefined;
  }

  /**
   * Execute one stage and report what it did.
   *
   * Reports a thrown error rather than rethrowing it: the caller owns control flow, and
   * every stage that starts gets a metric entry whether or not it completed.
   */
  private async runStage(
    stage: PipelineStage,
    index: number,
    context: PromptRequestContext
  ): Promise<StageRunResult> {
    const startTime = Date.now();
    const memoryBefore = process.memoryUsage();
    const stageSpan = this.startStageSpan(stage.name, index);

    this.logger.info('[Pipeline] -> Stage start', {
      stage: stage.name,
      sessionId: context.getSessionId(),
    });

    let failure: StageFailure | undefined;
    let status: PipelineStageStatus = 'success';
    let errorMessage: string | undefined;

    try {
      await this.emitBeforeStage(stage.name, context);
      await stage.execute(context);
      await this.emitAfterStage(stage.name, context);
    } catch (error) {
      const stageError = toError(error);
      status = 'error';
      errorMessage = stageError.message;
      failure = { error };
      await this.emitStageError(stage.name, stageError, context);
      this.logger.error('[Pipeline] Stage failed', {
        stage: stage.name,
        durationMs: Date.now() - startTime,
        error: stageError.message,
      });
    }

    const attempt: StageAttempt = {
      stageName: stage.name,
      startTime,
      durationMs: Date.now() - startTime,
      status,
      errorMessage,
      memoryBefore,
      memoryAfter: process.memoryUsage(),
    };

    const summary = summarizeStageAttempt(attempt);
    this.logger.debug('[Pipeline] Stage metrics', summary);
    this.recordPipelineStageMetric(attempt, context);
    this.endSpanWithStatus(stageSpan, status, messageAsError(errorMessage));

    this.logger.info('[Pipeline] <- Stage complete', {
      stage: stage.name,
      durationMs: attempt.durationMs,
      responseReady: Boolean(context.response),
    });

    return failure !== undefined ? { summary, failure } : { summary };
  }

  /** Early exit and full completion are distinct events, so they log distinct payloads. */
  private logCompletion(
    earlyExitStage: string | undefined,
    pipelineStart: number,
    stageMetrics: readonly StageMetricSummary[]
  ): void {
    const totalDurationMs = Date.now() - pipelineStart;

    if (earlyExitStage !== undefined) {
      this.logger.info('[Pipeline] Early termination', {
        stage: earlyExitStage,
        reason: 'Response already available',
        totalDurationMs,
        stages: stageMetrics,
      });
      return;
    }

    this.logger.info('[Pipeline] Execution complete', {
      totalDurationMs,
      stages: stageMetrics,
    });
  }

  private captureContextState(context: PromptRequestContext): ContextStateSnapshot {
    return {
      parsedCommand: Boolean(context.parsedCommand),
      executionPlan: Boolean(context.executionPlan),
      frameworkContext: Boolean(context.frameworkContext),
      sessionContext: Boolean(context.sessionContext),
      executionResults: Boolean(context.executionResults),
      response: Boolean(context.response),
    };
  }

  private logContextTransitions(
    stage: string,
    previous: ContextStateSnapshot,
    current: ContextStateSnapshot
  ): void {
    const transitions: Partial<ContextStateSnapshot> = {};
    let hasChanges = false;

    for (const key of Object.keys(current) as Array<keyof ContextStateSnapshot>) {
      if (previous[key] !== current[key]) {
        transitions[key] = current[key];
        hasChanges = true;
      }
    }

    if (hasChanges) {
      this.logger.info('[Pipeline] Context updated', {
        stage,
        transitions,
      });
    }
  }

  private async runLifecycleCleanupHandlers(context: PromptRequestContext): Promise<void> {
    const handlers = context.state.lifecycle.cleanupHandlers;
    if (!Array.isArray(handlers)) {
      return;
    }

    for (const handler of handlers) {
      try {
        await handler();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.warn('[Pipeline] Lifecycle cleanup handler failed', { message });
      }
    }
  }

  private getMetricsCollector(): MetricsCollector | undefined {
    return this.metricsProvider();
  }

  private createCommandMetricId(): string {
    return `cmd_${randomUUID()}`;
  }

  private recordPipelineStageMetric(attempt: StageAttempt, context: PromptRequestContext): void {
    const metrics = this.getMetricsCollector();
    if (!metrics) {
      return;
    }

    metrics.recordPipelineStage(buildStageMetric(attempt, context));
  }

  private recordCommandExecutionMetric(
    context: PromptRequestContext,
    outcome: CommandOutcome
  ): void {
    const metrics = this.getMetricsCollector();
    if (!metrics) {
      return;
    }

    metrics.recordCommandExecutionMetric(buildCommandMetric(context, outcome));
  }

  private extractResponseError(response?: ToolResponse): string | undefined {
    if (!response?.content?.length) {
      return undefined;
    }

    const text = response.content.find((item) => typeof item.text === 'string')?.text;
    return text?.slice(0, 200);
  }

  // ===== Phase 1.3b: Hook Emissions =====

  private buildHookContext(context: PromptRequestContext): PipelineHookContext {
    return {
      executionId: context.state.lifecycle.metricId ?? 'unknown',
      executionType: context.isChainExecution() ? 'chain' : 'single',
      chainId: context.getSessionId(),
      currentStep: context.sessionContext?.currentStep,
      frameworkEnabled: Boolean(context.frameworkContext),
      frameworkId: context.frameworkContext?.selectedFramework?.id,
    };
  }

  private async emitBeforeStage(stageName: string, context: PromptRequestContext): Promise<void> {
    if (this.hookRegistry === undefined) return;
    try {
      await this.hookRegistry.emitBeforeStage(stageName, this.buildHookContext(context));
    } catch (error) {
      this.logger.debug('[Pipeline] Hook emitBeforeStage error', { stageName, error });
    }
  }

  private async emitAfterStage(stageName: string, context: PromptRequestContext): Promise<void> {
    if (this.hookRegistry === undefined) return;
    try {
      await this.hookRegistry.emitAfterStage(stageName, this.buildHookContext(context));
    } catch (error) {
      this.logger.debug('[Pipeline] Hook emitAfterStage error', { stageName, error });
    }
  }

  private async emitStageError(
    stageName: string,
    stageError: Error,
    context: PromptRequestContext
  ): Promise<void> {
    if (this.hookRegistry === undefined) return;
    try {
      await this.hookRegistry.emitStageError(stageName, stageError, this.buildHookContext(context));
    } catch (error) {
      this.logger.debug('[Pipeline] Hook emitStageError error', { stageName, error });
    }
  }

  // ===== Phase 1.4: OTel Span Instrumentation =====

  private startRootSpan(context: PromptRequestContext): Span | undefined {
    // OTel global API: returns a real tracer when the SDK is registered, a no-op
    // tracer otherwise. No DI needed — TelemetryRuntimeImpl.start() registers the
    // global provider.
    //
    // The no-op tracer hands back a NonRecordingSpan that is never exported, so
    // starting the real span and asking IT whether it records answers "is
    // telemetry live?" without emitting anything. Sampling out the root also
    // reports false here, which correctly suppresses the child stage spans.
    const span = trace.getTracer('prompt_engine').startSpan('prompt_engine.request', {
      attributes: {
        'cpm.execution.id': context.state.lifecycle.metricId ?? 'unknown',
        'cpm.command.type': context.mcpRequest.command ?? 'response-only',
        'cpm.execution.mode': context.isChainExecution() ? 'chain' : 'single',
      },
    });

    if (!span.isRecording()) {
      span.end();
      return undefined;
    }
    return span;
  }

  private startStageSpan(stageName: string, stageIndex: number): Span | undefined {
    // Only create stage spans when root span is active (telemetry SDK registered)
    const activeSpan = trace.getActiveSpan();
    if (!activeSpan?.isRecording()) return undefined;

    return trace.getTracer('prompt_engine').startSpan(`pipeline.stage.${stageName}`, {
      attributes: {
        'cpm.stage.name': stageName,
        'cpm.stage.index': stageIndex,
      },
    });
  }

  // ===== Wide-Event Enrichment (per /observability skill) =====

  private enrichRootSpan(
    span: Span | undefined,
    execution: {
      context: PromptRequestContext;
      stageMetrics: readonly StageMetricSummary[];
      pipelineStart: number;
      errorType?: string;
    }
  ): void {
    if (span?.isRecording() !== true) return;

    span.setAttributes(
      buildRootSpanAttributes({
        ...execution,
        registeredStageNames: this.stages.map((stage) => stage.name),
      })
    );
  }

  /**
   * Attach the wide-event attributes and close the root span.
   *
   * One method rather than the enrich/end pair repeated at each exit, so a new exit path
   * cannot close the span without first enriching it.
   */
  private finishRootSpan(span: Span | undefined, outcome: RootSpanOutcome): void {
    this.enrichRootSpan(span, outcome);
    this.endSpanWithStatus(span, outcome.status, outcome.error);
  }

  private endSpanWithStatus(
    span: Span | undefined,
    status: PipelineStageStatus,
    error?: Error
  ): void {
    if (span === undefined) return;
    if (status === 'error') {
      span.setStatus({ code: SpanStatusCode.ERROR, message: error?.message });
      if (error !== undefined) span.recordException(error);
    } else {
      span.setStatus({ code: SpanStatusCode.OK });
    }
    span.end();
  }
}

/** A stage's thrown value, held so the caller can rethrow it after recording. */
interface StageFailure {
  readonly error: unknown;
}

interface StageRunResult {
  readonly summary: StageMetricSummary;
  /** Absent when the stage completed. */
  readonly failure?: StageFailure;
}

interface RootSpanOutcome {
  readonly context: PromptRequestContext;
  readonly stageMetrics: readonly StageMetricSummary[];
  readonly pipelineStart: number;
  readonly status: MetricStatus;
  readonly error: Error | undefined;
  /** Set only when the pipeline threw, which the span reports separately from a failed response. */
  readonly errorType?: string;
}

/** Normalize a thrown value, which JavaScript does not guarantee is an Error. */
function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

/**
 * A non-empty message as an Error, or undefined.
 *
 * An empty message yields undefined so `endSpanWithStatus` records no exception for it —
 * an Error carrying no message tells a reader nothing the status code does not.
 */
function messageAsError(message: string | undefined): Error | undefined {
  return message !== undefined && message.length > 0 ? new Error(message) : undefined;
}

interface ContextStateSnapshot {
  parsedCommand: boolean;
  executionPlan: boolean;
  frameworkContext: boolean;
  sessionContext: boolean;
  executionResults: boolean;
  response: boolean;
}
