// @lifecycle test - Chain run lifecycle driven as a client drives it: ledger, reviews, mutation and cold load.
/**
 * Chain run lifecycle, from the client's side of the tool boundary.
 *
 * A suite that reaches completion by *constructing* `currentStep > totalSteps` drives a state no
 * client that obeys the rendered footer ever produces. So this suite never writes session
 * state. It hands `PromptExecutionPipeline` the same request shapes a client sends —
 * `{command}`, then `{chain_id, user_response, gate_verdict}` — and reads back only what a
 * client can read: the rendered text, the `execution_records` ledger, and the store's own
 * `runStatus`.
 *
 * Real production units: SessionManagementStage, StepResponseCaptureStage, StepExecutionStage,
 * GateReviewStage, ResponseFormattingStage, ChainSessionStore, GateVerdictProcessor,
 * StepCaptureService, GateEnforcementAuthority, ChainOperatorExecutor, ResponseAssembler,
 * ExecutionRecordStore against real in-memory SQLite. The stubbed stages stand in for parsing,
 * planning and gate selection — they supply this request's inputs and decide nothing about
 * lifecycle.
 *
 * The DDL below mirrors `execution_records` in sqlite-engine.ts, as run-telemetry does: drift
 * surfaces here as a SQL error rather than as a silently-swallowed append.
 */

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  jest,
  test,
} from '@jest/globals';

import { installIssuedReviewCloneFixture } from './issued-review-clone-fixture.js';

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { SqliteEngine } from '../../../src/infra/database/index.js';

import { PromptRequestContext } from '../../../src/engine/execution/context/prompt-request-context.js';
import { ResponseAssembler } from '../../../src/engine/execution/formatting/response-assembler.js';
import { ChainOperatorExecutor } from '../../../src/engine/execution/operators/chain-operator-executor.js';
import { GateEnforcementAuthority } from '../../../src/engine/execution/pipeline/decisions/gates/gate-enforcement-authority.js';
import { PromptExecutionPipeline } from '../../../src/engine/execution/pipeline/prompt-execution-pipeline.js';
import { DiagnosticAccumulator } from '../../../src/engine/execution/pipeline/state/accumulators/diagnostic-accumulator.js';
import { SessionManagementStage } from '../../../src/engine/execution/pipeline/stages/13-session-stage.js';
import { StepResponseCaptureStage } from '../../../src/engine/execution/pipeline/stages/16-response-capture-stage.js';
import { StepExecutionStage } from '../../../src/engine/execution/pipeline/stages/18-execution-stage.js';
import { PhaseGuardVerificationStage } from '../../../src/engine/execution/pipeline/stages/19-phase-guard-verification-stage.js';
import { GateReviewStage } from '../../../src/engine/execution/pipeline/stages/20-gate-review-stage.js';
import { GateLoader } from '../../../src/engine/gates/core/gate-loader.js';
import { recordRunEnds } from '../../../src/engine/execution/capture/run-end-records.js';
import { ResponseFormattingStage } from '../../../src/engine/execution/pipeline/stages/21-formatting-stage.js';
import { StepCaptureService } from '../../../src/engine/execution/capture/step-capture-service.js';
import { UnknownObservationProcessor } from '../../../src/engine/execution/capture/unknown-observation-processor.js';
import { TemporaryGateRegistry } from '../../../src/engine/gates/core/temporary-gate-registry.js';
import { GateEnhancementService } from '../../../src/engine/gates/services/gate-enhancement-service.js';
import { GateMetricsRecorder } from '../../../src/engine/gates/services/gate-metrics-recorder.js';
import { GateVerdictProcessor } from '../../../src/engine/gates/services/gate-verdict-processor.js';
import { createRunStepViewProvider } from '../../../src/engine/gates/services/run-step-view.js';
import { ResponseFormatter } from '../../../src/mcp/tools/prompt-engine/processors/response-formatter.js';
import { ExecutionRecordStore } from '../../../src/modules/chains/execution-record-store.js';
import { ChainSessionStore } from '../../../src/modules/chains/manager.js';
import { TextReferenceStore } from '../../../src/modules/text-refs/index.js';
import { ArgumentHistoryTracker } from '../../../src/modules/text-refs/argument-history-tracker.js';
import { ExecutionHistoryActionHandler } from '../../../src/mcp/tools/system-control/handlers/execution-history-action-handler.js';

import type { GateVerdictSubmission } from '../../../src/shared/types/gate-evaluation.js';
import type { PipelineStage } from '../../../src/engine/execution/pipeline/stage.js';
import type { Logger } from '../../../src/infra/logging/index.js';
import type { ConvertedPrompt } from '../../../src/engine/execution/types.js';
import { resolveReviewTarget } from '../../../src/engine/execution/pipeline/decisions/gates/review-target.js';
import type { GateReview } from '../../../src/shared/types/chain-execution.js';
import type { ChainSession } from '../../../src/shared/types/chain-session.js';

/** The review a bare verdict answers (`resolveReviewTarget`), read by the node it names. */
let issuedCloneFixture: ReturnType<typeof installIssuedReviewCloneFixture>;
beforeEach(() => {
  issuedCloneFixture = installIssuedReviewCloneFixture();
});
afterEach(() => {
  issuedCloneFixture.restore();
});

const stepReviewOf = (session: {
  reviews?: Record<string, GateReview>;
  state: { currentNodeId: string | null };
}): GateReview | undefined => {
  const target = resolveReviewTarget({
    reviews: session.reviews ?? {},
    currentNodeId: session.state.currentNodeId,
    nodeIds: [],
  });
  return target.kind === 'review' ? session.reviews?.[target.nodeId] : undefined;
};
import type { DatabasePort } from '../../../src/shared/types/persistence.js';
import type { SystemControlContext } from '../../../src/mcp/tools/system-control/core/types.js';

const CHAIN_BASE = 'chain-lifecycle-demo';
const GATE_ID = 'step-quality';

const createLogger = (): Logger =>
  ({
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  }) as unknown as Logger;

class StubTextReferenceStore {
  storeChainStepResult = jest.fn();
  buildChainVariables = jest.fn().mockReturnValue({});
  clearChainStepResults = jest.fn();
  getChainStepResults = jest.fn().mockReturnValue({});
}

const stepPrompt = (id: string, name: string): ConvertedPrompt => ({
  id,
  name,
  description: name,
  category: 'analysis',
  userMessageTemplate: `Do ${name}.`,
  systemMessage: '',
  arguments: [],
});

/**
 * The bundled resource an adaptive insertion points at (OQ-P4-1). Registered here the same way
 * a real server registers it — by id, in the executor's prompt list — so the render path has to
 * resolve it through `promptId` rather than through a position in the parsed chain, which is
 * exactly the P4 row 3.4 contract. Its template echoes both arguments so the test can tell
 * "rendered the investigation prompt" apart from "rendered it with nothing in it".
 */
const INVESTIGATION_PROMPT: ConvertedPrompt = {
  id: 'investigate_unknown',
  name: 'Investigate Unknown',
  description: 'Investigate one blocking unknown declared during a chain run.',
  category: 'workflow',
  userMessageTemplate: 'Investigate {{unknown_id}}: {{statement}}',
  systemMessage: '',
  arguments: [],
};

const PROMPTS: ConvertedPrompt[] = [
  stepPrompt('draft', 'Draft'),
  stepPrompt('review', 'Review'),
  stepPrompt('analyze', 'Analyze'),
  INVESTIGATION_PROMPT,
];

/** The parsed chain a client's `>>draft --> >>review` produces, node ids already minted. */
const parsedChainSteps = () => [
  { stepNumber: 1, nodeId: 'draft', promptId: 'draft', args: {}, convertedPrompt: PROMPTS[0] },
  { stepNumber: 2, nodeId: 'review', promptId: 'review', args: {}, convertedPrompt: PROMPTS[1] },
];

/** `>>draft --> >>analyze --> >>review` — a chain with a node BETWEEN the first and the last. */
const parsedThreeStepChain = () => [
  { stepNumber: 1, nodeId: 'draft', promptId: 'draft', args: {}, convertedPrompt: PROMPTS[0] },
  { stepNumber: 2, nodeId: 'analyze', promptId: 'analyze', args: {}, convertedPrompt: PROMPTS[2] },
  { stepNumber: 3, nodeId: 'review', promptId: 'review', args: {}, convertedPrompt: PROMPTS[1] },
];

/** Headers a framework declares, and the two-step chain whose steps run under it (P4.115). */
const FRAMEWORK_SECTIONS = [
  { header: '## Context', required: true, phaseId: 'context', criteria: [] },
  { header: '## Analysis', required: true, phaseId: 'analysis', criteria: [] },
];
/**
 * The guarded phases behind FRAMEWORK_SECTIONS, as the framework registry reports them, so the
 * real phase-guard stage grades against the headers the review declared (R103).
 */
const GUARDED_FRAMEWORK_REGISTRY = {
  getFrameworkGuide: () => ({
    enhanceWithFramework: () => ({
      processingEnhancements: FRAMEWORK_SECTIONS.map((section) => ({
        id: section.phaseId,
        name: section.phaseId,
        section_header: section.header,
        guards: { required: true },
      })),
    }),
  }),
};
const underFramework = (steps: ReturnType<typeof parsedChainSteps>) =>
  steps.map((step) => ({
    ...step,
    frameworkContext: {
      selectedFramework: { id: 'cageerf', name: 'CAGEERF' },
      systemPrompt: 'Apply CAGEERF.',
    } as never,
  }));
const parsedFrameworkChain = () => underFramework(parsedChainSteps());
const parsedThreeStepFrameworkChain = () => underFramework(parsedThreeStepChain());

const createInMemoryDb = (): { db: DatabaseSync; port: DatabasePort } => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE execution_records (
      execution_id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL DEFAULT 'default',
      organization_id TEXT,
      workspace_id TEXT,
      session_id TEXT NOT NULL,
      chain_id TEXT,
      step_number INTEGER,
      node_id TEXT,
      prompt_id TEXT,
      status TEXT NOT NULL,
      substate_json TEXT,
      input_required_json TEXT,
      evidence_json TEXT,
      gate_verdicts_json TEXT NOT NULL DEFAULT '[]',
      error_message TEXT,
      started_at INTEGER NOT NULL,
      completed_at INTEGER,
      steps_planned INTEGER,
      gates_fired INTEGER,
      gate_retries INTEGER,
      unknowns_opened INTEGER,
      unknowns_closed INTEGER,
      nodes_inserted INTEGER,
      nodes_skipped INTEGER,
      interrupts_raised INTEGER,
      remainders_accepted INTEGER,
      handoff_evidence TEXT CHECK (
        handoff_evidence IS NULL
        OR handoff_evidence IN ('ok', 'trailer', 'node-line', 'node-mismatch')
      ),
      created_at TEXT DEFAULT (datetime('now'))
    );
  `);

  const port: DatabasePort = {
    isInitialized: () => true,
    initialize: async () => undefined,
    query: <T = Record<string, unknown>>(sql: string, params?: unknown[]): T[] =>
      db.prepare(sql).all(...((params ?? []) as never[])) as T[],
    queryOne: <T = Record<string, unknown>>(sql: string, params?: unknown[]): T | null =>
      (db.prepare(sql).get(...((params ?? []) as never[])) ?? null) as T | null,
    run: (sql: string, params?: unknown[]): void => {
      db.prepare(sql).run(...((params ?? []) as never[]));
    },
    transaction: async <T>(fn: () => T | Promise<T>): Promise<T> => fn(),
    beginTransaction: () => db.exec('BEGIN'),
    commit: () => db.exec('COMMIT'),
    rollback: () => db.exec('ROLLBACK'),
  };

  return { db, port };
};

/** Stage order accepted by validateStageOrder; only the five real stages do anything. */
const STAGE_ORDER = [
  'RequestNormalization',
  'ExecutionLifecycle',
  'IdentityResolution',
  'CommandParsing',
  'InlineGateExtraction',
  'OperatorValidation',
  'ExecutionPlanning',
  'ScriptExecution',
  'ScriptAutoExecute',
  'JudgeSelection',
  'GateEnhancement',
  'FrameworkResolution',
  'SessionManagement',
  'InjectionControl',
  'PromptGuidance',
  'StepResponseCapture',
  'ShellVerification',
  'StepExecution',
  'PhaseGuardVerification',
  'GateReview',
  'ResponseFormatting',
] as const;

/**
 * Wire the pipeline over ONE session store.
 *
 * A factory rather than inline wiring because the P4 cold-load case needs a SECOND pipeline over
 * a second store reading the same database — a reconstruction from rows is only a reconstruction
 * if the store that reads was never the store that wrote.
 */
const buildPipeline = (options: {
  sessionStore: ChainSessionStore;
  recordStore: ExecutionRecordStore;
  logger: Logger;
  steps: () => ReturnType<typeof parsedChainSteps>;
  /** Whether gate enhancement selects a blocking gate; absent means it does. */
  blockingGates?: () => boolean;
  /** The framework this request resolves; absent means none, so the phase guard skips. */
  activeFramework?: () => string | undefined;
  /**
   * The gates stage 11 selects for this request: every id, and the set its per-step walk scopes
   * to the step the call STARTS on (`reviewGateIds`). Absent, the one run-wide `GATE_ID` and no
   * step scoping.
   */
  gateSelection?: () => { accumulated: string[]; review?: string[] } | undefined;
  /** Where a test registers a step-targeted gate; absent, an empty registry of the pipeline's own. */
  gateRegistry?: TemporaryGateRegistry;
}): PromptExecutionPipeline => {
  const { sessionStore, recordStore, logger } = options;
  const registry =
    options.gateRegistry ?? new TemporaryGateRegistry(logger, { isCanonicalGateId: () => false });
  for (const id of [GATE_ID, 'phase-guard']) {
    if (registry.getTemporaryGate(id) === undefined)
      registry.createTemporaryGate({
        id,
        name: id,
        type: 'validation',
        scope: 'chain',
        description: 'Declared lifecycle fixture review',
        source: 'manual',
        guidance: 'Review the step output',
        pass_criteria: [{ type: 'inline_guidance' }],
      });
  }
  const gateLoader = new GateLoader(logger, undefined, registry);
  // The post-advance review (`ensurePostAdvanceReview`, P6.25) runs on the real service, wired to
  // stage 16 exactly as `pipeline-builder.ts` wires it. It opens a review only for a gate the
  // registry holds with a step target, so a test that registers none drives the same path as
  // before it was wired.
  const gateEnhancementService = new GateEnhancementService(
    null,
    registry,
    () => undefined,
    () => undefined,
    gateLoader,
    new GateMetricsRecorder(() => undefined),
    logger,
    createRunStepViewProvider(sessionStore)
  );
  // A framework's section headers, declared only for a step that names a framework — every
  // parsed chain here but `parsedFrameworkChain` names none, so their renders are unchanged.
  const chainExecutor = new ChainOperatorExecutor(logger as never, PROMPTS, undefined, undefined, {
    declaredSectionsProvider: () => FRAMEWORK_SECTIONS,
  });

  // Stage 19 is built before stage 16 because stage 16 takes its grader, as `pipeline-builder.ts`
  // wires it (R170): an answer that fails its phase guard holds the step it answered.
  const phaseGuardVerificationStage = new PhaseGuardVerificationStage(
    () => GUARDED_FRAMEWORK_REGISTRY as never,
    () => ({ mode: 'enforce', maxRetries: 2 }),
    sessionStore,
    logger
  );

  const realStages: Record<string, PipelineStage> = {
    SessionManagement: new SessionManagementStage(sessionStore, logger),
    StepResponseCapture: new StepResponseCaptureStage(
      new GateVerdictProcessor(sessionStore, logger),
      // The record store reaches the capture service too: `ledgerCapturedStep` is the only
      // append that fires on a call carrying a `gate_verdict`, so without it the whole
      // capture-time ledger — the `completed` rows and `gate_verdicts_json` — is invisible here.
      new StepCaptureService(sessionStore, logger, recordStore),
      sessionStore,
      new UnknownObservationProcessor(sessionStore, logger),
      logger,
      {
        gateEnhancementService,
        gradeAnswer: (context) => phaseGuardVerificationStage.gradeAnswer(context),
        gradeCorrection: (context, target) =>
          phaseGuardVerificationStage.gradeCorrection(context, target),
        settleCorrectionGrade: (context) => phaseGuardVerificationStage.settleCorrection(context),
      }
    ),
    StepExecution: new StepExecutionStage(
      chainExecutor,
      sessionStore,
      logger,
      undefined,
      undefined,
      recordStore
    ),
    PhaseGuardVerification: phaseGuardVerificationStage,
    GateReview: new GateReviewStage(
      chainExecutor,
      sessionStore,
      gateLoader,
      logger,
      () => undefined,
      {
        executionRecordStore: recordStore,
      }
    ),
    ResponseFormatting: new ResponseFormattingStage(
      new ResponseFormatter(logger),
      new ResponseAssembler(),
      logger,
      sessionStore
    ),
  };

  const stages: PipelineStage[] = STAGE_ORDER.map((name) => {
    const real = realStages[name];
    if (real !== undefined) return real;

    // Stubs for the stages this suite does not exercise. They supply THIS request's parsed
    // inputs and gate selection — never lifecycle state.
    if (name === 'CommandParsing') {
      return {
        name,
        execute: async (context: PromptRequestContext) => {
          context.parsedCommand = {
            commandType: 'chain',
            promptId: 'draft',
            chainId: CHAIN_BASE,
            steps: options.steps(),
            promptArgs: {},
            convertedPrompt: PROMPTS[0],
          } as never;
        },
      };
    }
    if (name === 'ExecutionPlanning') {
      return {
        name,
        provides: ['executionPlan'],
        execute: async (context: PromptRequestContext) => {
          context.executionPlan = {
            strategy: 'chain',
            gates: [GATE_ID],
            requiresFramework: false,
            requiresSession: true,
            llmValidationEnabled: false,
            category: 'analysis',
          } as never;
        },
      };
    }
    if (name === 'FrameworkResolution') {
      return {
        name,
        execute: async (context: PromptRequestContext) => {
          const frameworkId = options.activeFramework?.();
          if (frameworkId !== undefined) {
            context.frameworkAuthority.decide({ globalActiveFramework: frameworkId });
          }
        },
      };
    }
    if (name === 'GateEnhancement') {
      return {
        name,
        execute: async (context: PromptRequestContext) => {
          context.state.gates.hasBlockingGates = options.blockingGates?.() ?? true;
          const selection = options.gateSelection?.();
          context.state.gates.accumulatedGateIds = selection?.accumulated ?? [GATE_ID];
          if (selection?.review !== undefined) {
            context.state.gates.reviewGateIds = selection.review;
          }
          context.state.gates.enforcementMode = 'blocking';
          context.gateInstructions = 'Check the step output against the gate.';
        },
      };
    }
    return { name, execute: async () => undefined };
  });

  return new PromptExecutionPipeline(stages, {
    logger,
    metricsProvider: () => undefined,
    gateEnforcement: new GateEnforcementAuthority(sessionStore, logger, gateLoader, () => ({
      evaluation: {},
    })),
    executionRecordStore: recordStore,
    chainSessionStore: sessionStore,
  });
};

describe('chain run lifecycle, driven the way a client drives it', () => {
  let db: DatabaseSync;
  let recordStore: ExecutionRecordStore;
  let sessionStore: ChainSessionStore;
  let pipeline: PromptExecutionPipeline;
  let saveSpy: jest.SpiedFunction<() => Promise<void>>;
  let loadSpy: jest.SpiedFunction<() => Promise<void>>;
  let schedulerSpy: jest.SpiedFunction<() => void>;
  /**
   * Which parsed chain the CommandParsing stub supplies. Defaults to the two-step chain every
   * pre-existing test in this suite drives; one P4 test swaps in a three-step chain, because a
   * two-step chain cannot distinguish "renders the right node" from "clamps to the last parse
   * step and happens to be right" — the clamp always lands on the final step, so only a chain
   * with a node BETWEEN the first and the last can fail the old behaviour.
   */
  let parsedSteps: () => ReturnType<typeof parsedChainSteps>;
  /**
   * Whether the run opens a review before each step. Off, no review exists when a verdict
   * arrives, so the verdict takes the deferred path — the only way to reach it here.
   */
  let blockingGates: boolean;
  /** The framework the run resolves. None by default, so the real phase guard stage skips. */
  let activeFramework: string | undefined;
  /** The logger every stage writes to; a stage's exit reason is its last `debug` metadata. */
  let logger: Logger;
  /** The pipeline's temporary gates: where a test registers a step-targeted gate. */
  let gateRegistry: TemporaryGateRegistry;
  /** What the stage 11 stub selects; undefined keeps the run-wide `GATE_ID`. */
  let gateSelection: { accumulated: string[]; review?: string[] } | undefined;

  beforeEach(() => {
    parsedSteps = parsedChainSteps;
    blockingGates = true;
    activeFramework = undefined;
    gateSelection = undefined;
    const created = createInMemoryDb();
    db = created.db;
    logger = createLogger();
    recordStore = new ExecutionRecordStore(created.port, logger);

    // `persistSessionsOrThrow`, not `saveSessions`: it is the funnel BOTH persist paths run
    // through, so stubbing it covers the swallowing callers and the throwing ones alike. Since
    // row 1.4 `applyUnknownObservations` takes the throwing path, and stubbing only the
    // swallowing wrapper left the real strict persist reaching an unwired run registry.
    saveSpy = jest
      .spyOn(ChainSessionStore.prototype as any, 'persistSessionsOrThrow')
      .mockResolvedValue(undefined) as unknown as jest.SpiedFunction<() => Promise<void>>;
    loadSpy = jest
      .spyOn(ChainSessionStore.prototype as any, 'loadSessions')
      .mockResolvedValue(undefined) as unknown as jest.SpiedFunction<() => Promise<void>>;
    schedulerSpy = jest
      .spyOn(ChainSessionStore.prototype as any, 'startCleanupScheduler')
      .mockImplementation(() => {}) as unknown as jest.SpiedFunction<() => void>;

    sessionStore = new ChainSessionStore(logger, new TextReferenceStore(logger), {
      cleanupIntervalMs: 60_000,
    });
    recordRunEnds(sessionStore, () => recordStore);
    gateRegistry = new TemporaryGateRegistry(logger, { isCanonicalGateId: () => false });

    pipeline = buildPipeline({
      sessionStore,
      recordStore,
      logger,
      steps: () => parsedSteps(),
      blockingGates: () => blockingGates,
      activeFramework: () => activeFramework,
      gateSelection: () => gateSelection,
      gateRegistry,
    });
  });

  afterEach(async () => {
    await sessionStore.cleanup();
    saveSpy.mockRestore();
    loadSpy.mockRestore();
    schedulerSpy.mockRestore();
    db.close();
  });

  /** Exactly what the tool returns to the client, as text. */
  const textOf = (response: { content: Array<{ text?: string }> }): string =>
    response.content.map((part) => part.text ?? '').join('\n');

  const onlySession = () => {
    const sessions = Array.from((sessionStore as any).activeSessions.values());
    expect(sessions).toHaveLength(1);
    return sessions[0] as {
      sessionId: string;
      chainId: string;
      runStatus?: string;
      reviews?: Record<string, GateReview>;
      state: { currentNodeId: string | null };
    };
  };

  const workingRows = (sessionId: string): Array<{ step_number: number | null }> =>
    db
      .prepare(
        `SELECT step_number FROM execution_records
         WHERE session_id = ? AND status = 'working' ORDER BY execution_id ASC`
      )
      .all(sessionId) as Array<{ step_number: number | null }>;

  /**
   * A structured `gate_verdict` after the boundary normalization `mcp/tools/index.ts` performs
   * before the pipeline ever sees it. Rendering it here rather than hand-writing the legacy
   * string keeps the drive on the contract a real client goes through.
   */
  const passVerdict: GateVerdictSubmission = {
    overall: 'PASS',
    rationale: 'meets the gate',
    per_gate: [{ index: 1, passed: true, rationale: `${GATE_ID}: satisfied` }],
  };

  /**
   * Drive the two-step chain to completion the way a client does: start, then answer each
   * rendered prompt. No call in here writes session state, and none of them is "one extra
   * call to finish it off" — the run has to end on its own final verdict.
   */
  const driveToFinalStep = async (): Promise<{ chainId: string; texts: string[] }> => {
    const texts: string[] = [];

    texts.push(textOf(await pipeline.execute({ command: `>>draft --> >>review` })));
    const chainId = onlySession().chainId;

    // Step 1 output + its gate verdict.
    texts.push(
      textOf(
        await pipeline.execute({
          chain_id: chainId,
          user_response: 'step 1 output',
          gate_verdict: passVerdict,
        } as any)
      )
    );
    // Step 2 output — the run now stands at 2/2 with a review open.
    texts.push(
      textOf(await pipeline.execute({ chain_id: chainId, user_response: 'step 2 output' } as any))
    );

    return { chainId, texts };
  };

  const driveToCompletion = async (): Promise<{ chainId: string; texts: string[] }> => {
    const { chainId, texts } = await driveToFinalStep();
    // The FINAL verdict. Nothing follows it.
    texts.push(
      textOf(await pipeline.execute({ chain_id: chainId, gate_verdict: passVerdict } as any))
    );
    return { chainId, texts };
  };

  test('the final PASS verdict completes the run — no extra call', async () => {
    const { texts } = await driveToCompletion();

    const session = onlySession();
    expect(session.runStatus).toBe('completed');
    expect(session.state.currentNodeId).toBeNull();
    expect(texts[3]).toContain('✓ Chain complete (2/2)');
    expect(texts[3]).toContain('Chain execution complete');
    // R96: the reply that says complete offers no next step.
    expect(texts[3]).not.toContain('Next:');
  });

  test('the footer does not claim completion while the final step still owes a verdict', async () => {
    const { texts } = await driveToFinalStep();

    // The response to step 2's output: the run stands at 2/2 with a review open. This is the
    // exact call that rendered "✓ Chain complete (2/2) … No user_response needed" against a
    // `working` run, so a banner-obeying client stopped driving right here.
    const atFinalStep = texts[2];
    expect(atFinalStep).not.toContain('Chain complete');
    expect(atFinalStep).not.toContain('No user_response needed');
    expect(atFinalStep).toContain('Final step 2/2');
    // R96 (P4.119): the final step's review is the whole call to action — no `Next:` line
    // inviting another step. CONTROL: the mid-run reply before it keeps its `Next:`.
    expect(atFinalStep).not.toContain('Next:');
    expect(texts[1]).toContain('Next: chain_id=');
    expect(atFinalStep).toContain('awaiting gate verdict');
    expect(atFinalStep).toContain('gate_verdict');

    // The store agrees: the run is not finished, and the text no longer says otherwise.
    expect(onlySession().runStatus).toBe('working');
  });

  /**
   * P4.76: `execution_records.gate_verdicts_json` had a column, a typed row shape, a read path
   * and a JSON parse — and no writer anywhere, so every row read `'[]'`.
   *
   * The binding site was MEASURED rather than reasoned about (drive against a hermetic server,
   * 2026-09-20): of the five `append()` sites, only `StepCaptureService.ledgerCapturedStep`
   * fires on a call carrying a `gate_verdict`, and only in the shape the server's own footer
   * advertises — `user_response` and `gate_verdict` in one call, which is what
   * `driveToFinalStep` does.
   */
  const capturedVerdicts = (sessionId: string): string[] =>
    (
      db
        .prepare(
          `SELECT gate_verdicts_json FROM execution_records
           WHERE session_id = ? AND status != 'working' ORDER BY execution_id ASC`
        )
        .all(sessionId) as Array<{ gate_verdicts_json: string }>
    ).map((row) => row.gate_verdicts_json);

  test("a reviewed step's row carries the per-gate verdicts, keyed by gate id", async () => {
    const failVerdict: GateVerdictSubmission = {
      overall: 'FAIL',
      rationale: 'the gate is not met',
      per_gate: [{ index: 1, passed: false, rationale: 'no evidence of review' }],
    };

    await pipeline.execute({ command: `>>draft --> >>review` });
    const chainId = onlySession().chainId;
    await pipeline.execute({
      chain_id: chainId,
      user_response: 'step 1 output',
      gate_verdict: failVerdict,
    } as any);

    // P6.144 / R66: the FAIL left the review holding step 1, so the row the capture writes says
    // the step awaits its review — it was `completed` before, beside the open review.
    const rows = db
      .prepare(
        `SELECT status, gate_verdicts_json FROM execution_records
         WHERE session_id = ? AND status != 'working' ORDER BY execution_id ASC`
      )
      .all(onlySession().sessionId) as Array<{ status: string; gate_verdicts_json: string }>;
    expect(rows.map((row) => row.status)).toEqual(['input_required']);
    const parsed = JSON.parse(rows[0]?.gate_verdicts_json ?? '[]') as Array<
      Record<string, unknown>
    >;
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({
      gateId: GATE_ID,
      verdict: 'FAIL',
      rationale: 'no evidence of review',
    });
    expect(typeof parsed[0]?.['timestamp']).toBe('number');
  });

  /**
   * P4.86: the SPLIT shape — the step is answered on one call and its verdict submitted on the
   * next, which is what the retry prompt asks for after a failed review. The step's row was
   * already written by the first call, so `captureStep` takes its early return and no
   * append fired at all on the verdict call: the verdict, and its per-gate entries, reached no
   * record. The verdict now gets its OWN row for the same step, appended rather than merged
   * into the first, since the ledger is append-only per step.
   */
  const stepRows = (
    sessionId: string
  ): Array<{ step_number: number | null; status: string; gate_verdicts_json: string }> =>
    db
      .prepare(
        `SELECT step_number, status, gate_verdicts_json FROM execution_records
         WHERE session_id = ? AND status != 'working' ORDER BY execution_id ASC`
      )
      .all(sessionId) as Array<{
      step_number: number | null;
      status: string;
      gate_verdicts_json: string;
    }>;

  const driveAnswerThenVerdict = async (verdict: GateVerdictSubmission): Promise<string> => {
    await pipeline.execute({ command: `>>draft --> >>review` });
    const chainId = onlySession().chainId;
    // Answer only. The review stays open, so the run does not advance.
    await pipeline.execute({ chain_id: chainId, user_response: 'step 1 output' } as any);
    // Verdict only, on its own call — the shape this row is about.
    await pipeline.execute({ chain_id: chainId, gate_verdict: verdict } as any);
    return onlySession().sessionId;
  };

  test('a verdict sent on its own call leaves its per-gate entries on a record', async () => {
    const sessionId = await driveAnswerThenVerdict(passVerdict);

    const rows = stepRows(sessionId);
    // Two rows for step 1, in order: what it produced, held while its review was open, then what
    // was submitted about it. The first is left exactly as it was written — the ledger appends.
    expect(rows.map((row) => [row.step_number, row.status])).toEqual([
      [1, 'input_required'],
      [1, 'completed'],
    ]);
    expect(rows[0]?.gate_verdicts_json).toBe('[]');

    const parsed = JSON.parse(rows[1]?.gate_verdicts_json ?? '[]') as Array<
      Record<string, unknown>
    >;
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({ gateId: GATE_ID, verdict: 'PASS' });
  });

  test('a FAIL sent on its own call records the step as still owing its submitter', async () => {
    const failVerdict: GateVerdictSubmission = {
      overall: 'FAIL',
      rationale: 'the gate is not met',
      per_gate: [{ index: 1, passed: false, rationale: 'no evidence of review' }],
    };

    const sessionId = await driveAnswerThenVerdict(failVerdict);

    const rows = stepRows(sessionId);
    expect(rows.map((row) => [row.step_number, row.status])).toEqual([
      [1, 'input_required'],
      [1, 'input_required'],
    ]);
    const parsed = JSON.parse(rows[1]?.gate_verdicts_json ?? '[]') as Array<
      Record<string, unknown>
    >;
    expect(parsed[0]).toMatchObject({ gateId: GATE_ID, verdict: 'FAIL' });
  });

  /**
   * P4.118: the verdict row above was written and never read back by step — `list` renders the
   * whole series and `v_execution_history` resolves the latest row per SESSION. `steps` resolves
   * it per step, so the step reads as what its verdict left it, not as what its answer did.
   */
  describe('execution_history steps reads each step at its latest record', () => {
    const readHistory = async (args: Record<string, unknown>): Promise<string> => {
      const handler = new ExecutionHistoryActionHandler({
        executionRecordStore: recordStore,
        createMinimalSystemResponse: (text: string) => ({ content: [{ type: 'text', text }] }),
      } as unknown as SystemControlContext);
      const response = await handler.execute({ action: 'execution_history', ...args });
      return response.content[0]?.text ?? '';
    };

    const failVerdict: GateVerdictSubmission = {
      overall: 'FAIL',
      rationale: 'the gate is not met',
      per_gate: [{ index: 1, passed: false, rationale: 'no evidence of review' }],
    };

    test('a step whose FAIL arrived on its own call reads as its verdict row', async () => {
      const sessionId = await driveAnswerThenVerdict(failVerdict);

      const text = await readHistory({ operation: 'steps', session_id: sessionId });

      expect(text).toContain('`input_required` step 1');
      expect(text).not.toContain('`completed` step 1');
      expect(text).toContain(`✗ \`${GATE_ID}\` FAIL`);
      // One line per step: step 1's earlier `completed` and `working` rows are not repeated.
      expect(text.match(/ step 1\b/g)).toHaveLength(1);
    });

    test('CONTROL: the series still holds the held row a PASS superseded', async () => {
      const sessionId = await driveAnswerThenVerdict(passVerdict);
      expect(await readHistory({ operation: 'steps', session_id: sessionId })).not.toContain(
        '`input_required` step 1'
      );

      const text = await readHistory({ operation: 'list' });

      expect(text).toContain('`completed` step 1');
      expect(text).toContain('`input_required` step 1');
    });

    test('the run is found by its chain id too', async () => {
      const sessionId = await driveAnswerThenVerdict(failVerdict);
      const chainId = onlySession().chainId;
      expect(chainId).not.toBe(sessionId);

      const text = await readHistory({ operation: 'steps', session_id: chainId });

      expect(text).toContain('`input_required` step 1');
    });
  });

  /**
   * P6.161, flipped 2026-12-30. R72 (planner, 2026-09-27) kept `completed` for a step answered
   * with no verdict while its review was open, "until a record reader needs held-ness without a
   * verdict row". A driven sweep found that reader: `execution_history` listed a held step as
   * `completed`. A held step now reads `input_required` however its review was answered.
   */
  test('P6.161: a held step records input_required, answered alone or with a FAIL', async () => {
    const failVerdict: GateVerdictSubmission = {
      overall: 'FAIL',
      rationale: 'the gate is not met',
      per_gate: [{ index: 1, passed: false, rationale: 'no evidence of review' }],
    };
    const newestSession = () =>
      Array.from((sessionStore as any).activeSessions.values()).at(-1) as {
        sessionId: string;
        chainId: string;
        reviews?: Record<string, GateReview>;
      };

    await pipeline.execute({ command: `>>draft --> >>review` });
    const answered = newestSession();
    await pipeline.execute({ chain_id: answered.chainId, user_response: 'step 1 output' } as any);
    // Positive control: the review holds step 1.
    expect(Object.keys(newestSession().reviews ?? {})).not.toHaveLength(0);
    expect(stepRows(answered.sessionId).map((row) => row.status)).toEqual(['input_required']);

    await pipeline.execute({ command: `>>draft --> >>review` });
    const failed = newestSession();
    expect(failed.sessionId).not.toBe(answered.sessionId);
    await pipeline.execute({
      chain_id: failed.chainId,
      user_response: 'step 1 output',
      gate_verdict: failVerdict,
    } as any);
    expect(stepRows(failed.sessionId).map((row) => row.status)).toEqual(['input_required']);
  });

  test('positive control: a second call carrying no verdict appends no verdict row', async () => {
    // Same drive, same two calls, the `gate_verdict` argument removed — so the row asserted
    // above is evidence about the verdict rather than about making a second call at all.
    await pipeline.execute({ command: `>>draft --> >>review` });
    const chainId = onlySession().chainId;
    await pipeline.execute({ chain_id: chainId, user_response: 'step 1 output' } as any);
    await pipeline.execute({ chain_id: chainId } as any);

    expect(stepRows(onlySession().sessionId).map((row) => row.status)).toEqual(['input_required']);
  });

  test("positive control: a step answered with no verdict leaves its row's column at '[]'", async () => {
    // The absence asserted here is evidence only because the drive above — same chain, same
    // step, same row — does write entries. The single difference is the `gate_verdict` argument.
    await pipeline.execute({ command: `>>draft --> >>review` });
    const chainId = onlySession().chainId;
    await pipeline.execute({ chain_id: chainId, user_response: 'step 1 output' } as any);

    expect(capturedVerdicts(onlySession().sessionId)).toEqual(['[]']);
  });

  test('step 1 is ledgered on the chain-start call', async () => {
    await pipeline.execute({ command: `>>draft --> >>review` });

    const session = onlySession();
    expect(workingRows(session.sessionId).map((row) => row.step_number)).toEqual([1]);
  });

  test('a fully driven run ledgers every planned step, not one short', async () => {
    await driveToCompletion();

    const session = onlySession();
    const distinctSteps = new Set(workingRows(session.sessionId).map((row) => row.step_number));
    // `executed` in system_control execution_history is COUNT(DISTINCT step_number). It
    // reported 2 of 3 on every live run because step 1 never got a row.
    expect(Array.from(distinctSteps).sort()).toEqual([1, 2]);
  });

  /**
   * P4 Tier 3.3 — what the client observes after an adaptive insertion.
   *
   * Driven the way a client drives it: the step-1 call carries `user_response`, its gate
   * verdict, and a BLOCKING `unknown_discovered`. Nothing here writes session state.
   */
  const driveBlockingUnknownAtStep1 = async (): Promise<{
    chainId: string;
    sessionId: string;
    text: string;
  }> => {
    await pipeline.execute({ command: `>>draft --> >>review` });
    const { chainId, sessionId } = onlySession();
    const text = textOf(
      await pipeline.execute({
        chain_id: chainId,
        user_response: 'step 1 output',
        gate_verdict: passVerdict,
        observations: [
          {
            type: 'unknown_discovered',
            id: 'cache-ttl',
            statement: 'TTL undecided',
            blocking: true,
          },
        ],
      } as any)
    );
    return { chainId, sessionId, text };
  };

  const nodesOf = (sessionId: string): Array<{ id: string; promptId: string; origin?: string }> =>
    (sessionStore as any).activeSessions.get(sessionId).state.nodes;

  test('a blocking unknown inserts an investigation node and the run advances onto it', async () => {
    const { sessionId } = await driveBlockingUnknownAtStep1();

    expect(nodesOf(sessionId).map((node) => node.id)).toEqual(['draft', 'inv-cache-ttl', 'review']);
    expect(nodesOf(sessionId)[1]).toMatchObject({
      promptId: 'investigate_unknown',
      origin: 'inserted',
    });
    // The inserted node is the run's next node with no extra round-trip: it lands immediately
    // after the node the discovery was declared at, so `advanceStep`'s `nextAfter` finds it.
    expect(onlySession().state.currentNodeId).toBe('inv-cache-ttl');
  });

  test('the rendered totals reflect the mutated node list, not the parsed one', async () => {
    const { text } = await driveBlockingUnknownAtStep1();

    // The chain was parsed with two steps. The footer must speak the run's CURRENT list.
    expect(text).toContain('Progress 2/3');
    expect(text).not.toContain('/2');
  });

  test('an early-exit call republishes the mutated totals — capture never runs there', async () => {
    // A client may declare an unknown on the very call that CREATES the run. That call exits
    // at the `create-new` branch, before StepCaptureService (whose own syncSessionContext is
    // what refreshes totals on the capture path). Without stage 16 republishing them here, the
    // footer renders the PRE-mutation denominator for a run that already has three nodes.
    const text = textOf(
      await pipeline.execute({
        command: `>>draft --> >>review`,
        observations: [
          {
            type: 'unknown_discovered',
            id: 'cache-ttl',
            statement: 'TTL undecided',
            blocking: true,
          },
        ],
      } as any)
    );

    expect(nodesOf(onlySession().sessionId).map((node) => node.id)).toEqual([
      'draft',
      'inv-cache-ttl',
      'review',
    ]);
    expect(text).toContain('Progress 1/3');
  });

  // --- P4 row 3.4 (DEV-T3-7): rendering is NODE-driven, not ordinal-indexed ------------------
  //
  // Every assertion below reads the rendered BODY, not the footer. The footer was already
  // correct when this defect was found ("Progress 2/3" on a three-node run) — what was wrong was
  // the text underneath it, because the body came from `parsedCommand.steps[currentStep - 1]`
  // while the ordinal came from the mutated node list.

  test('the inserted node renders its OWN prompt, not the next planned one', async () => {
    const { text } = await driveBlockingUnknownAtStep1();

    // The measured defect: the run correctly stood at `inv-cache-ttl` and correctly said
    // "Progress 2/3", and then rendered `review`'s template because that is what sat at index 1
    // of the parse-time array.
    expect(text).toContain('Investigate cache-ttl: TTL undecided');
    expect(text).not.toContain('Do Review.');
    expect(text).toContain('Progress 2/3');
  });

  test('every planned node past an insertion renders its own prompt, and the last stays reachable', async () => {
    // Three parse steps, so the node the run lands on after the investigation (`analyze`, now at
    // ordinal 3) is NOT the last parse step. That is the case the old clamp could not survive:
    // `Math.min(3, 3) - 1` indexed `review`, so `analyze` rendered the final step's prompt and
    // `review` — the actual last node, now at ordinal 4 — had no index left to reach.
    parsedSteps = parsedThreeStepChain;

    await pipeline.execute({ command: `>>draft --> >>analyze --> >>review` });
    const { chainId } = onlySession();

    await pipeline.execute({
      chain_id: chainId,
      user_response: 'step 1 output',
      gate_verdict: passVerdict,
      observations: [
        { type: 'unknown_discovered', id: 'cache-ttl', statement: 'TTL undecided', blocking: true },
      ],
    } as never);

    expect(nodesOf(onlySession().sessionId).map((node) => node.id)).toEqual([
      'draft',
      'inv-cache-ttl',
      'analyze',
      'review',
    ]);

    const atAnalyze = textOf(
      await pipeline.execute({
        chain_id: chainId,
        user_response: 'investigation output',
        gate_verdict: passVerdict,
      } as never)
    );
    expect(onlySession().state.currentNodeId).toBe('analyze');
    expect(atAnalyze).toContain('Do Analyze.');
    expect(atAnalyze).not.toContain('Do Review.');
    expect(atAnalyze).toContain('Progress 3/4');

    const atReview = textOf(
      await pipeline.execute({
        chain_id: chainId,
        user_response: 'analysis output',
        gate_verdict: passVerdict,
      } as never)
    );
    expect(onlySession().state.currentNodeId).toBe('review');
    expect(atReview).toContain('Do Review.');
    expect(atReview).not.toContain('Do Analyze.');
    expect(atReview).toContain('Progress 4/4');
  });

  test('a run with no mutation renders each planned step at its own ordinal, unchanged', async () => {
    // The byte-identity criterion in observable form: with an empty node list mutation, the
    // projection hands the renderer the very same step objects in the same order, so the bodies
    // and the ordinals are what they were before rendering became node-driven.
    const { texts } = await driveToFinalStep();

    expect(texts[0]).toContain('Do Draft.');
    expect(texts[0]).toContain('Progress 1/2');
    expect(texts[0]).not.toContain('Do Review.');

    expect(texts[1]).toContain('Do Review.');
    expect(texts[1]).toContain('2/2');
    expect(texts[1]).not.toContain('Do Draft.');
  });

  test('resuming a completed run answers "already complete" and opens no review', async () => {
    const { chainId } = await driveToCompletion();

    const response = await pipeline.execute({
      chain_id: chainId,
      user_response: 'more output nobody asked for',
    } as any);

    const text = textOf(response);
    expect(text).toContain('already complete');
    expect(text).toContain(chainId);
    expect(text).toContain('completed');

    const session = onlySession();
    expect(stepReviewOf(session)).toBeUndefined();
    expect(session.runStatus).toBe('completed');
    // No review means no attempt counter, and no re-rendered step.
    expect(text).not.toContain('attempt 1/');
    expect(text).not.toContain('Review Required');
  });

  test('an answer sent to a cancelled run is not told the run is complete', async () => {
    const { chainId } = await driveToFinalStep();
    await sessionStore.cancelChain(onlySession().sessionId);

    const text = textOf(
      await pipeline.execute({ chain_id: chainId, user_response: 'a late answer' } as any)
    );

    expect(text).toContain('Chain run was cancelled. Nothing in this call was saved.');
    expect(text).toContain('Status: cancelled');
    // One of the two steps was answered before the run stopped.
    expect(text).toContain('Steps: 1/2');
    expect(text).not.toContain('complete');
    // force_restart beside this chain_id is refused, so the reply does not suggest it.
    expect(text).toContain('send its command without chain_id');
    expect(onlySession().runStatus).toBe('cancelled');
  });

  /**
   * P4.115: a step held by a blocking gate is never rendered by stage 18, so its gate review is
   * the only render it gets — and nothing recorded what that review declared. Stage 19 then
   * graded the step's answer against the run's union instead of against its own headers.
   */
  test("a reviewed step's record carries the headers its review declared", async () => {
    parsedSteps = parsedFrameworkChain;

    const opened = textOf(await pipeline.execute({ command: `>>draft --> >>review` }));
    const session = onlySession() as unknown as {
      sessionId: string;
      reviews?: Record<string, GateReview>;
      state: {
        currentNodeId: string | null;
        stepStates?: Map<string, { declaredSections?: string[] }>;
      };
    };

    // The run opened on a review of step 1, and the review told the model these headers.
    expect(stepReviewOf(session)).toBeDefined();
    expect(opened).toContain('`## Context`');
    expect(session.state.stepStates?.get('draft')?.declaredSections).toEqual([
      '## Context',
      '## Analysis',
    ]);
    // CONTROL: a node no render has reached records nothing, so stage 19 still falls back to the
    // run's union for it — the record above is the review's, not a blanket write.
    expect(session.state.stepStates?.get('review')?.declaredSections).toBeUndefined();
  });

  /**
   * R103 / P4.156: a structural failure on a gated step joins the gate review open for it. Before
   * the merge, the phase guard's review REPLACED the gate's: the gate id, its criteria and its
   * retry budget left the reply and the record. The twin differs only in the answer.
   */
  describe('a structural failure joins the gate review (R103)', () => {
    const openGatedFrameworkRun = async () => {
      parsedSteps = parsedFrameworkChain;
      activeFramework = 'cageerf';
      await pipeline.execute({ command: `>>draft --> >>review` });
      const opened = onlySession();
      return { chainId: opened.chainId, gateReview: { ...stepReviewOf(opened) } as any };
    };

    test('a one-line answer yields ONE review naming the gate, the missing sections and the counter', async () => {
      const { chainId, gateReview } = await openGatedFrameworkRun();
      expect(gateReview.gateIds).toEqual([GATE_ID]);

      const text = textOf(await pipeline.execute({ chain_id: chainId, user_response: 'one line' }));

      const review = stepReviewOf(onlySession()) as any;
      expect(review.gateIds).toEqual([GATE_ID, '__phase_guard__']);
      expect(review.maxAttempts).toBe(gateReview.maxAttempts);
      expect(review.attemptCount).toBe(gateReview.attemptCount);
      expect(review.prompts).toEqual(gateReview.prompts);
      expect(review.metadata.failedPhases).toEqual(['context', 'analysis']);

      expect(text).toContain('Structural + Gate Review Required');
      expect(text).toContain(`(attempt 1/${gateReview.maxAttempts})`);
      expect(text).toContain('"## Context"');
    });

    /**
     * R28 (P6.33, completing R17): a call that captured no step is still graded and warned about,
     * but it opens no review — with no captured node there is nothing to grade against or hold.
     * Here step 1's answer is captured and held by its review, and the same answer re-sent
     * without a verdict captures nothing.
     */
    const stage19Exit = () =>
      (logger.debug as jest.Mock).mock.calls
        .filter((call) => call[0] === '[PhaseGuardVerification] Complete')
        .at(-1)?.[1];

    test('P6.33 (a): an answer re-sent to a held, completed step warns and opens no review', async () => {
      const { chainId } = await openGatedFrameworkRun();
      await pipeline.execute({ chain_id: chainId, user_response: 'one line' });
      const held = structuredClone((onlySession() as unknown as ChainSession).reviews);
      expect(Object.keys(held ?? {})).toEqual(['draft']);
      const warn = jest.spyOn(DiagnosticAccumulator.prototype, 'warn');

      await pipeline.execute({ chain_id: chainId, user_response: 'one line' });

      expect(warn).toHaveBeenCalledWith(
        'PhaseGuardVerification',
        'Structural failure on a call that captured no step',
        expect.anything()
      );
      warn.mockRestore();
      expect(stage19Exit()).toEqual({
        passed: false,
        skipped: 'No captured step to key a review by',
      });
      expect((onlySession() as unknown as ChainSession).reviews).toEqual(held);
      expect(onlySession().state.currentNodeId).toBe('draft');
    });

    test('P6.33 (b) CONTROL: a captured one-line answer opens its own structural review', async () => {
      const { chainId } = await openGatedFrameworkRun();

      await pipeline.execute({ chain_id: chainId, user_response: 'one line' });

      expect(stage19Exit()).toMatchObject({ passed: false, createdPendingReview: true });
      const review = stepReviewOf(onlySession()) as any;
      expect(review.nodeId).toBe('draft');
      expect(review.gateIds).toContain('__phase_guard__');
    });

    test('TWIN: the same step answered in sections reaches the gate review unchanged', async () => {
      const { chainId, gateReview } = await openGatedFrameworkRun();

      const text = textOf(
        await pipeline.execute({
          chain_id: chainId,
          user_response: '## Context\nThe situation, stated.\n\n## Analysis\nThe options, weighed.',
        })
      );

      const review = stepReviewOf(onlySession()) as any;
      expect(review.gateIds).toEqual([GATE_ID]);
      expect(review.maxAttempts).toBe(gateReview.maxAttempts);
      // Positive control: the phase guard DID grade this answer, and passed it.
      expect(review.metadata.phaseGuardContext?.allPassed).toBe(true);
      expect(text).toContain('Gate Review Required');
      expect(text).not.toContain('Structural');
    });
  });

  /**
   * P4.116: a deferred FAIL that arrives WITH a `user_response` was processed twice in one call.
   * `processDeferredVerdict` opened a review and recorded the verdict against it, then the same
   * call handed the same `gate_verdict` to `processPendingReviewVerdict`, which recorded it again
   * — two retry attempts spent on one submission.
   */
  describe('a deferred FAIL is one recorded attempt per submission', () => {
    const failVerdict = { overall: 'FAIL', rationale: 'the step misses a constraint' };

    const attemptCount = (): number | undefined => stepReviewOf(onlySession())?.attemptCount;

    beforeEach(() => {
      blockingGates = false;
    });

    test('one call carrying the answer and a FAIL records one attempt', async () => {
      await pipeline.execute({ command: `>>draft --> >>review` });
      const chainId = onlySession().chainId;
      // Nothing is pending, so this verdict takes the deferred path.
      expect(stepReviewOf(onlySession())).toBeUndefined();

      await pipeline.execute({
        chain_id: chainId,
        user_response: 'step 1 output',
        gate_verdict: failVerdict,
      } as any);

      expect(attemptCount()).toBe(1);
    });

    test('CONTROL: the same FAIL submitted on two calls records two attempts', async () => {
      await pipeline.execute({ command: `>>draft --> >>review` });
      const chainId = onlySession().chainId;

      await pipeline.execute({ chain_id: chainId, gate_verdict: failVerdict } as any);
      expect(attemptCount()).toBe(1);

      await pipeline.execute({
        chain_id: chainId,
        user_response: 'step 1 output',
        gate_verdict: failVerdict,
      } as any);
      expect(attemptCount()).toBe(2);
    });
  });

  /**
   * Row 3.3: a verdict answers the review of the node that review GRADES, found through
   * `resolveReviewTarget` — never a node derived from where the run stands. Answered by position,
   * a PASS walked the run past the step it should land on and completed it unanswered.
   *
   * P6.308 (2026-10-05). The harness grades an answer before the advance, as production does
   * (R170), so a one-line answer HOLDS the step it answered. Three tests here opened step 1's
   * structural review while the run stood on step 2, a state only an unwired grade produced and
   * no client drive reaches (measured over Streamable HTTP); they are converted or removed by name
   * in the P6.308 handoff.
   */
  describe('a verdict answers the review of the node it grades (row 3.3)', () => {
    const passOnly = { overall: 'PASS', rationale: 'the sections are there now' };
    const sectionedAnswer =
      '## Context\nThe situation, stated.\n\n## Analysis\nThe options, weighed.';
    const reviews = () => (onlySession() as unknown as ChainSession).reviews ?? {};

    test("a verdict on step 1's held structural review lands on step 1, and skip on step 2", async () => {
      parsedSteps = parsedFrameworkChain;
      activeFramework = 'cageerf';
      blockingGates = false;
      await pipeline.execute({ command: `>>draft --> >>review` });
      const chainId = onlySession().chainId;

      await pipeline.execute({ chain_id: chainId, user_response: 'one line' });
      expect(onlySession().state.currentNodeId).toBe('draft');
      expect(Object.keys(reviews())).toEqual(['draft']);

      // The section check is the server's, so a PASS alone spends an attempt and holds (sweep 7).
      await pipeline.execute({ chain_id: chainId, gate_verdict: passOnly } as any);
      expect(reviews()['draft']?.attemptCount).toBe(1);
      expect(onlySession().state.currentNodeId).toBe('draft');

      while (reviews()['draft']?.phase !== 'exhausted') {
        await pipeline.execute({ chain_id: chainId, gate_verdict: passOnly } as any);
      }
      await pipeline.execute({ chain_id: chainId, gate_action: 'skip' } as any);

      expect(reviews()).toEqual({});
      expect(onlySession().state.currentNodeId).toBe('review');
      expect(onlySession().runStatus).not.toBe('completed');
    });

    /**
     * Row 3.10 (R14): two step reviews open at once — a structural review of step 1 and a gate
     * review of step 2 — while the run stands on step 3. A bare verdict addresses neither, so it
     * is refused naming both; a trailer naming one lands on it and leaves the other open. No
     * pipeline path in this harness opens a second node's review while one is open, so the second
     * is written through the store's own creation path (`GateEnforcementAuthority.createReview`).
     */
    test('two open step reviews: a bare verdict is refused naming both, a trailer picks one', async () => {
      parsedSteps = parsedThreeStepChain;
      blockingGates = false;
      await pipeline.execute({ command: `>>draft --> >>analyze --> >>review` });
      const chainId = onlySession().chainId;
      const sessionId = onlySession().sessionId;
      await pipeline.execute({ chain_id: chainId, user_response: 'step 1 output' });
      await pipeline.execute({ chain_id: chainId, user_response: 'step 2 output' });
      expect(onlySession().state.currentNodeId).toBe('review');
      const authority = new GateEnforcementAuthority(
        sessionStore,
        createLogger(),
        new GateLoader(createLogger(), undefined, gateRegistry),
        () => ({ evaluation: {} })
      );
      await authority.createReview(sessionId, 'structural', 'draft', {
        gateIds: ['phase-guard'],
        instructions: 'Add the missing sections.',
      });
      await authority.createReview(sessionId, 'gate', 'analyze', {
        gateIds: [GATE_ID],
        instructions: 'Check step 2.',
      });
      expect(Object.keys(reviews())).toEqual(['draft', 'analyze']);

      const bare = await pipeline.execute({ chain_id: chainId, gate_verdict: passOnly } as any);
      expect(bare.isError).toBe(true);
      expect(textOf(bare)).toContain("Gate reviews are open on nodes 'draft', 'analyze'");
      expect(reviews()['draft']?.attemptCount).toBe(0);
      expect(reviews()['analyze']?.attemptCount).toBe(0);

      await pipeline.execute({
        chain_id: chainId,
        user_response: 'step 3 output\n\nHANDOFF RESULT\nnode: analyze',
        gate_verdict: passOnly,
      } as any);
      expect(Object.keys(reviews())).toEqual(['draft']);
      // Step 1's review still open holds step 3's capture.
      expect(onlySession().state.currentNodeId).toBe('review');
      expect(onlySession().runStatus).not.toBe('completed');
    });

    /**
     * P6.308: the run never stands past an open review of an earlier step (`reviewHolding`).
     * Every call is read as ONE value: where the run stands, its open reviews by kind, and the
     * open reviews of nodes before the one it stands on, which must stay empty. A gate targets
     * step 2, so the post-advance path (`ensurePostAdvanceReview`, P6.25) opens step 2's review
     * once step 1 is answered in full.
     *
     * With the grade unwired (the harness before P6.308), step 1's one-line answer advanced the
     * run onto step 2 and stage 19 then opened step 1's structural review behind it, beside step
     * 2's gate review; a bare PASS then answered step 2's and walked the run on to step 3 with
     * step 1's still open (the P6.25 handoff). Graded before the advance, the answer holds step 1.
     */
    test('an answer failing its phase guard holds its step; the run never stands past an open review', async () => {
      parsedSteps = parsedThreeStepFrameworkChain;
      activeFramework = 'cageerf';
      const step2Gate = gateRegistry.createTemporaryGate({
        id: 'analyze-check',
        name: 'Analyze check',
        type: 'validation',
        scope: 'chain',
        description: 'Checks step 2.',
        guidance: 'Check step 2.',
        source: 'manual',
        target_step_id: 'analyze',
      });
      // Stage 11's walk scopes no gate to the step a call starts on.
      gateSelection = { accumulated: [step2Gate], review: [] };
      await pipeline.execute({ command: `>>draft --> >>analyze --> >>review` });
      const chainId = onlySession().chainId;

      /** Open reviews of nodes BEFORE the one the run stands on: the invariant's subject. */
      const behindRun = (): string[] => {
        const session = onlySession() as unknown as ChainSession;
        const order = session.state.nodes.map((node) => node.id);
        const current = session.state.currentNodeId;
        const position = current === null ? order.length : order.indexOf(current);
        return Object.values(session.reviews ?? {})
          .filter((review) => review.kind !== 'detached' && order.indexOf(review.nodeId) < position)
          .map((review) => review.nodeId);
      };
      const observe = () => ({
        current: onlySession().state.currentNodeId,
        reviews: Object.fromEntries(
          Object.entries(reviews()).map(([nodeId, review]) => [nodeId, review.kind])
        ),
        behind: behindRun(),
      });
      const calls: Array<Record<string, unknown>> = [
        { user_response: 'one line' },
        { gate_verdict: passOnly },
        { user_response: sectionedAnswer, gate_verdict: passOnly },
        { user_response: sectionedAnswer, gate_verdict: passOnly },
      ];
      const observed = [];
      for (const call of calls) {
        await pipeline.execute({ chain_id: chainId, ...call } as any);
        observed.push(observe());
      }

      expect(observed).toEqual([
        { current: 'draft', reviews: { draft: 'structural' }, behind: [] },
        { current: 'draft', reviews: { draft: 'structural' }, behind: [] },
        { current: 'analyze', reviews: { analyze: 'gate' }, behind: [] },
        { current: 'review', reviews: {}, behind: [] },
      ]);
    });

    /**
     * Row 3.12: a structural finding lands on the review of the step it GRADED. Step 1's gate
     * review is open while step 2 is answered without its sections; the finding belongs to step
     * 2. Merged into "the" open review, it joined step 1's gate review and step 2 went ungraded.
     */
    test("a structural finding on step 2 opens step 2's review, not step 1's", async () => {
      parsedSteps = parsedFrameworkChain;
      activeFramework = 'cageerf';
      blockingGates = false;
      await pipeline.execute({ command: `>>draft --> >>review` });
      const { chainId, sessionId } = onlySession();
      await pipeline.execute({
        chain_id: chainId,
        user_response: '## Context\nThe situation, stated.\n\n## Analysis\nThe options, weighed.',
      });
      expect(onlySession().state.currentNodeId).toBe('review');
      await new GateEnforcementAuthority(
        sessionStore,
        createLogger(),
        new GateLoader(createLogger(), undefined, gateRegistry),
        () => ({ evaluation: {} })
      ).createReview(sessionId, 'gate', 'draft', {
        gateIds: [GATE_ID],
        instructions: 'Check step 1.',
      });

      await pipeline.execute({ chain_id: chainId, user_response: 'one line' });

      expect(reviews()['draft']?.gateIds).toEqual([GATE_ID]);
      expect(reviews()['review']?.gateIds).toEqual(['__phase_guard__']);
    });

    /**
     * Row 3.14 (R16): stage 19 reads the review of the step this call CAPTURED, never the review
     * it is shown (an earlier step's, while one is open). Step 2 is answered while step 1's review
     * is still open; `answerStep2` drives it and returns the run's reviews after the call.
     */
    describe("stage 19 grades against the captured step's own review (row 3.14)", () => {
      const sectioned = '## Context\nThe situation, stated.\n\n## Analysis\nThe options, weighed.';
      const answerStep2 = async (
        openReviews: (authority: GateEnforcementAuthority, sessionId: string) => Promise<unknown>,
        step2: Record<string, unknown>
      ) => {
        parsedSteps = parsedFrameworkChain;
        activeFramework = 'cageerf';
        blockingGates = false;
        await pipeline.execute({ command: `>>draft --> >>review` });
        const { chainId, sessionId } = onlySession();
        await pipeline.execute({ chain_id: chainId, user_response: sectioned });
        expect(onlySession().state.currentNodeId).toBe('review');
        await openReviews(
          new GateEnforcementAuthority(
            sessionStore,
            createLogger(),
            new GateLoader(createLogger(), undefined, gateRegistry),
            () => ({ evaluation: {} })
          ),
          sessionId
        );
        await pipeline.execute({ chain_id: chainId, ...step2 } as any);
        return reviews();
      };
      const stage19Exit = () =>
        (logger.debug as jest.Mock).mock.calls
          .filter((call) => call[0] === '[PhaseGuardVerification] Complete')
          .at(-1)?.[1];

      test("a structural review open on step 1 does not stop step 2's one-line answer being graded", async () => {
        const after = await answerStep2(
          (authority, sessionId) =>
            authority.createReview(sessionId, 'structural', 'draft', {
              gateIds: ['__phase_guard__'],
              instructions: 'Add the missing sections.',
            }),
          { user_response: 'one line' }
        );

        expect(after['review']?.gateIds).toEqual(['__phase_guard__']);
        expect(after['review']?.metadata?.['failedPhases']).toEqual(['context', 'analysis']);
        expect(after['draft']?.combinedPrompt).toBe('Add the missing sections.');
      });

      test("the pass summary joins step 2's own gate review; step 1's is untouched", async () => {
        const after = await answerStep2(
          async (authority, sessionId) => {
            await authority.createReview(sessionId, 'gate', 'draft', {
              gateIds: [GATE_ID],
              instructions: 'Check step 1.',
            });
            await authority.createReview(sessionId, 'gate', 'review', {
              gateIds: [GATE_ID],
              instructions: 'Check step 2.',
            });
          },
          { user_response: sectioned }
        );

        expect(after['review']?.combinedPrompt).toMatch(
          /^## Structural Verification: PASS[\s\S]*Check step 2\.$/
        );
        expect(after['review']?.metadata?.['phaseGuardContext']).toMatchObject({ allPassed: true });
        expect(after['draft']?.combinedPrompt).toBe('Check step 1.');
        expect(after['draft']?.metadata?.['phaseGuardContext']).toBeUndefined();
      });

      test('with no review on step 2, its pass summary is merged nowhere', async () => {
        const after = await answerStep2(
          (authority, sessionId) =>
            authority.createReview(sessionId, 'gate', 'draft', {
              gateIds: [GATE_ID],
              instructions: 'Check step 1.',
            }),
          { user_response: sectioned }
        );

        expect(Object.keys(after)).toEqual(['draft']);
        expect(after['draft']?.combinedPrompt).toBe('Check step 1.');
        expect(after['draft']?.metadata?.['phaseGuardContext']).toBeUndefined();
        expect(stage19Exit()).toEqual({ passed: true, phases: 2, mergedIntoGateReview: false });
      });

      test('a call that captured no step exits stage 19 before any review is read', async () => {
        const after = await answerStep2(
          (authority, sessionId) =>
            authority.createReview(sessionId, 'gate', 'draft', {
              gateIds: [GATE_ID],
              instructions: 'Check step 1.',
            }),
          { gate_verdict: passOnly }
        );

        expect(stage19Exit()).toEqual({ skipped: 'No user_response to evaluate' });
        expect(after).toEqual({});
      });
    });

    /**
     * A structural finding stands until an answer passes its section check, so the reviewer's PASS
     * on an answer still missing its sections spends an attempt and holds the step. Row 3.15 had
     * pinned the opposite here (the PASS closed the review); decided with the open-faults work of
     * 2026-12-30, sweep 7. A PASS closes the review once an answer has its sections, below.
     */
    describe('a verdict on a structural review never stands in for the missing sections', () => {
      const heldOnDraft = async (): Promise<string> => {
        parsedSteps = parsedFrameworkChain;
        activeFramework = 'cageerf';
        await pipeline.execute({ command: `>>draft --> >>review` });
        const { chainId } = onlySession();
        await pipeline.execute({ chain_id: chainId, user_response: 'one line' });
        expect(onlySession().state.currentNodeId).toBe('draft');
        expect(reviews()['draft']?.gateIds).toEqual([GATE_ID, '__phase_guard__']);
        return chainId;
      };

      test('a PASS with the same one-line answer holds the step and spends an attempt', async () => {
        const chainId = await heldOnDraft();

        await pipeline.execute({
          chain_id: chainId,
          user_response: 'one line',
          gate_verdict: passVerdict,
        } as any);

        expect(onlySession().state.currentNodeId).toBe('draft');
        expect(reviews()['draft']).toMatchObject({
          gateIds: [GATE_ID, '__phase_guard__'],
          attemptCount: 1,
        });
      });

      test('CONTROL: the same PASS with an answer that has its sections closes it', async () => {
        const chainId = await heldOnDraft();

        await pipeline.execute({
          chain_id: chainId,
          user_response: '## Context\nThe situation, stated.\n\n## Analysis\nThe options, weighed.',
          gate_verdict: passVerdict,
        } as any);

        expect(reviews()).toEqual({});
        expect(onlySession().state.currentNodeId).toBe('review');
      });
    });

    /**
     * P6.16 (R22): a prompt that turns framework gates off declares no sections, so its render
     * shows none and stage 19 grades nothing for its node. The twin differs in ONE key — the
     * flag — and opens the structural review exactly as before.
     */
    describe('a prompt with framework_gates: false is not graded for the sections (P6.16)', () => {
      const oneLine = 'one line that mentions a placeholder';
      const startWithDraftGates = async (frameworkGates: boolean | undefined) => {
        parsedSteps = () =>
          parsedFrameworkChain().map((step, index) =>
            index === 0 && frameworkGates !== undefined
              ? {
                  ...step,
                  convertedPrompt: {
                    ...step.convertedPrompt!,
                    gateConfiguration: { framework_gates: frameworkGates },
                  },
                }
              : step
          );
        activeFramework = 'cageerf';
        blockingGates = false;
        const start = textOf(await pipeline.execute({ command: `>>draft --> >>review` }));
        const { chainId } = onlySession();
        await pipeline.execute({ chain_id: chainId, user_response: oneLine });
        return start;
      };

      test('its render shows no Required Sections, no review opens, and the run advances', async () => {
        const start = await startWithDraftGates(false);

        expect(start).not.toContain('Required Sections');
        expect(reviews()).toEqual({});
        expect(onlySession().state.currentNodeId).toBe('review');
      });

      test('TWIN: the same one-line answer on a prompt without the flag opens the review', async () => {
        const start = await startWithDraftGates(undefined);

        expect(start).toContain('Required Sections');
        expect(reviews()['draft']?.gateIds).toEqual(['__phase_guard__']);
        expect(reviews()['draft']?.metadata?.['failedPhases']).toEqual(['context', 'analysis']);
      });
    });

    /**
     * The twin differs in whose review is open: the node the run stands on, opened when it
     * rendered and never answered. A PASS alone captures nothing, so it advances nothing (R19,
     * P6.22) — before P6.22 this call moved the run to `review` with `draft` unanswered.
     */
    test('TWIN: the same PASS on a review of the unanswered node the run stands on is refused', async () => {
      await pipeline.execute({ command: `>>draft --> >>review` });
      const chainId = onlySession().chainId;
      expect(Object.keys(reviews())).toEqual(['draft']);

      const reply = await pipeline.execute({ chain_id: chainId, gate_verdict: passOnly } as any);

      expect(reply.isError).toBe(true);
      expect(textOf(reply)).toContain('Step 1 has no answer yet');
      expect(reviews()['draft']?.attemptCount).toBe(0);
      expect(onlySession().state.currentNodeId).toBe('draft');

      // CONTROL, the two-call pattern on one node: once the answer is captured, the same PASS
      // alone answers the review and moves the run past it.
      await pipeline.execute({ chain_id: chainId, user_response: 'step 1 output' });
      expect(onlySession().state.currentNodeId).toBe('draft');
      await pipeline.execute({ chain_id: chainId, gate_verdict: passOnly } as any);
      expect(reviews()).toEqual({});
      expect(onlySession().state.currentNodeId).toBe('review');
    });

    test('a verdict whose trailer names a node the run lacks is refused by that name', async () => {
      await pipeline.execute({ command: `>>draft --> >>review` });
      const chainId = onlySession().chainId;

      const reply = await pipeline.execute({
        chain_id: chainId,
        user_response: 'step 1 output\n\nHANDOFF RESULT\nnode: ghost',
        gate_verdict: passOnly,
      } as any);

      expect(reply.isError).toBe(true);
      expect(textOf(reply)).toContain("names node 'ghost'");
      expect(reviews()['draft']?.attemptCount).toBe(0);
      expect(onlySession().state.currentNodeId).toBe('draft');
    });

    test('CONTROL: the same verdict whose trailer names the step it answers is accepted', async () => {
      await pipeline.execute({ command: `>>draft --> >>review` });
      const chainId = onlySession().chainId;

      await pipeline.execute({
        chain_id: chainId,
        user_response: 'step 1 output\n\nHANDOFF RESULT\nnode: draft',
        gate_verdict: passOnly,
      } as any);

      expect(reviews()['draft']).toBeUndefined();
      expect(onlySession().state.currentNodeId).toBe('review');
    });

    test('an exhausted review refuses a further verdict and spends nothing (R9)', async () => {
      const fail = { overall: 'FAIL', rationale: 'still missing a constraint' };
      await pipeline.execute({ command: `>>draft --> >>review` });
      const chainId = onlySession().chainId;
      await pipeline.execute({ chain_id: chainId, gate_verdict: fail } as any);
      await pipeline.execute({ chain_id: chainId, gate_verdict: fail } as any);
      expect(reviews()['draft']).toMatchObject({ attemptCount: 2, phase: 'exhausted' });

      const reply = await pipeline.execute({ chain_id: chainId, gate_verdict: fail } as any);

      expect(reply.isError).toBe(true);
      expect(textOf(reply)).toContain(
        'gate_action "retry" or "skip"; to stop the run, use gate_action "abort" with chain_id.'
      );
      expect(reviews()['draft']?.attemptCount).toBe(2);
    });
  });

  /**
   * P6.145 PIN (R67; as of 2026-09-27 · flips when `persistStepResult` passes a step's prompt id to
   * `trackExecution`, or argument history gains a per-step reader). Argument history answers "what
   * did this RUN receive", so `ChainSessionStore.persistStepResult` keys every captured step by the
   * run's chain id, by design; the prompt a step ran is the execution record's to name (R66), and
   * re-keying argument history per step would make two stores answer one question. CONTROL: the
   * execution record of the same capture names the step's prompt.
   */
  test('P6.145: argument history keys a captured step by the run, its record by the prompt', async () => {
    const tracker = new ArgumentHistoryTracker(logger, 10);
    const tracked = jest.spyOn(tracker, 'trackExecution').mockResolvedValue('entry');
    const trackedStore = new ChainSessionStore(
      logger,
      new StubTextReferenceStore() as any,
      { cleanupIntervalMs: 60_000 },
      tracker
    );
    const trackedPipeline = buildPipeline({
      sessionStore: trackedStore,
      recordStore,
      logger,
      steps: () => parsedSteps(),
      blockingGates: () => false,
      activeFramework: () => activeFramework,
    });
    try {
      await trackedPipeline.execute({ command: `>>draft --> >>review` });
      const session = Array.from(
        (
          trackedStore as unknown as { activeSessions: Map<string, ChainSession> }
        ).activeSessions.values()
      )[0] as ChainSession;
      await trackedPipeline.execute({
        chain_id: session.chainId,
        user_response: 'step 1 output',
      } as any);

      expect(tracked).toHaveBeenCalledTimes(1);
      expect(tracked.mock.calls[0]?.[0]).toMatchObject({
        promptId: session.chainId,
        nodeId: 'draft',
        stepNumber: 1,
      });
      const record = db
        .prepare(
          `SELECT node_id, prompt_id FROM execution_records
           WHERE session_id = ? AND status = 'completed'`
        )
        .all(session.sessionId);
      expect(record).toEqual([{ node_id: 'draft', prompt_id: 'draft' }]);
    } finally {
      await trackedStore.cleanup();
    }
  });
});

/**
 * P4 row 4.2 (F10) — a MUTATED run survives a cold load.
 *
 * The other describe in this file mocks `persistSessionsOrThrow`/`loadSessions`, which is right for
 * lifecycle-from-the-client's-side but structurally blind to persistence: an insertion that never
 * reached a row, and a skip that never reached a `milestone` column, both pass there. So this
 * block runs against the REAL `SqliteEngine` schema and hands the reload to a SECOND
 * `ChainSessionStore` over the same file — a reconstruction from rows is only a reconstruction if
 * the store that reads was never the store that wrote.
 *
 * It is also this phase's in-thread detector for master-ledger P4-F1: `persistSessions` catches
 * and logs its write failures, so every store operation can report success after a silent persist
 * failure. A mutation that did not persist fails the reload assertions below and nothing else.
 */
describe('a mutated run survives a cold load (P4 row 4.2 / F10)', () => {
  let tmpDir: string;
  let engine: SqliteEngine;
  let logger: Logger;

  const newStore = (): ChainSessionStore =>
    new ChainSessionStore(
      logger,
      new StubTextReferenceStore() as never,
      { cleanupIntervalMs: 60_000, defaultScope: { workspaceId: 'ws-p4-coldload' } },
      engine
    );

  const forcePersist = async (store: ChainSessionStore): Promise<void> =>
    await (store as unknown as { persistSessions: () => Promise<void> }).persistSessions();

  const awaitInit = async (store: ChainSessionStore): Promise<void> =>
    await (store as unknown as { initPromise: Promise<void> }).initPromise;

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'p4-cold-load-'));
    logger = createLogger();
    engine = await SqliteEngine.getInstance(logger, {
      dbPath: path.join(tmpDir, 'runtime-state', 'state.db'),
    });
    await engine.initialize();
  });

  afterAll(async () => {
    await engine.shutdown();
    try {
      await fs.rm(tmpDir, { recursive: true, force: true });
    } catch {
      // cleanup best-effort
    }
  });

  beforeEach(() => {
    engine.run('DELETE FROM chain_run_nodes');
    engine.run('DELETE FROM chain_runs');
    engine.run('DELETE FROM chain_sessions');
    engine.run('DELETE FROM execution_records');
  });

  const textOf = (response: { content: Array<{ text?: string }> }): string =>
    response.content.map((part) => part.text ?? '').join('\n');

  const passVerdict: GateVerdictSubmission = {
    overall: 'PASS',
    rationale: 'meets the gate',
    per_gate: [{ index: 1, passed: true, rationale: `${GATE_ID}: satisfied` }],
  };

  const onlySessionOf = (store: ChainSessionStore): ChainSession => {
    const sessions = Array.from(
      (store as unknown as { activeSessions: Map<string, ChainSession> }).activeSessions.values()
    );
    expect(sessions).toHaveLength(1);
    return sessions[0] as ChainSession;
  };

  /**
   * Drive both mutation directions on a live store, then persist and drop it.
   *
   * Step 1 declares a BLOCKING unknown that also names `review` as the step it would make
   * pointless; the investigation node's own call resolves that unknown as irrelevant, which
   * retires `review`. One run, both directions, no session state written by the test.
   */
  const driveMutatedRunAndPersist = async (): Promise<{ chainId: string; sessionId: string }> => {
    const writer = newStore();
    await awaitInit(writer);
    const recordStore = new ExecutionRecordStore(engine, logger);
    const pipeline = buildPipeline({
      sessionStore: writer,
      recordStore,
      logger,
      steps: parsedThreeStepChain,
    });

    await pipeline.execute({ command: `>>draft --> >>analyze --> >>review` });
    const { chainId, sessionId } = onlySessionOf(writer);

    await pipeline.execute({
      chain_id: chainId,
      user_response: 'step 1 output',
      gate_verdict: passVerdict,
      observations: [
        {
          type: 'unknown_discovered',
          id: 'cache-ttl',
          statement: 'TTL undecided',
          blocking: true,
          target_step_id: 'review',
        },
      ],
    } as never);

    await pipeline.execute({
      chain_id: chainId,
      user_response: 'investigation output',
      gate_verdict: passVerdict,
      observations: [
        {
          type: 'unknown_resolved',
          id: 'cache-ttl',
          statement: 'the cache layer was cut from scope',
          resolution: 'irrelevant',
        },
      ],
    } as never);

    await forcePersist(writer);
    await writer.cleanup();

    return { chainId, sessionId };
  };

  /**
   * P4 row 5.1 — THE phase acceptance test (master plan §P4: "Both directions demonstrated in
   * one E2E test or the phase is not done"). One run, driven the way a client drives it:
   * a blocking unknown expands the run, an irrelevant resolution contracts it, the run
   * completes, and the terminal record audits both. Every assertion is client-observable
   * (rendered text or queryable rows), never fabricated internal state.
   */
  test('P4 acceptance: one run expands on a blocking unknown AND contracts on an irrelevant one, audited', async () => {
    const store = newStore();
    await awaitInit(store);
    const recordStore = new ExecutionRecordStore(engine, logger);
    recordRunEnds(store, () => recordStore);
    const pipeline = buildPipeline({
      sessionStore: store,
      recordStore,
      logger,
      steps: parsedThreeStepChain,
    });

    await pipeline.execute({ command: `>>draft --> >>analyze --> >>review` });
    const { chainId, sessionId } = onlySessionOf(store);

    // Direction 1 — EXPAND. The same call that carries the blocking observation renders the
    // inserted investigation node as the next step: no extra round-trip (F5), and the body is
    // the investigation prompt, not the next planned step (row 3.4).
    const afterBlocking = textOf(
      await pipeline.execute({
        chain_id: chainId,
        user_response: 'step 1 output',
        gate_verdict: passVerdict,
        observations: [
          {
            type: 'unknown_discovered',
            id: 'cache-ttl',
            statement: 'TTL undecided',
            blocking: true,
            target_step_id: 'review',
          },
        ],
      } as never)
    );
    expect(afterBlocking).toContain('Investigate cache-ttl');
    expect(afterBlocking).not.toContain('Do Analyze.');
    const midRun = onlySessionOf(store);
    expect(midRun.state.nodes.map((node) => node.id)).toEqual([
      'draft',
      'inv-cache-ttl',
      'analyze',
      'review',
    ]);
    expect(midRun.state.currentNodeId).toBe('inv-cache-ttl');

    // Direction 2 — CONTRACT. The investigation resolves the unknown as irrelevant; its
    // declared target retires. The run lands on `analyze`, and `review` is milestone-skipped.
    const afterResolution = textOf(
      await pipeline.execute({
        chain_id: chainId,
        user_response: 'investigation output',
        gate_verdict: passVerdict,
        observations: [
          {
            type: 'unknown_resolved',
            id: 'cache-ttl',
            statement: 'the cache layer was cut from scope',
            resolution: 'irrelevant',
          },
        ],
      } as never)
    );
    expect(afterResolution).not.toContain('Do Review.');
    expect(store.getStepState(sessionId, 'review')?.state).toBe('skipped');

    // Completion — advancing past `analyze` walks over the retired node and latches terminal.
    await pipeline.execute({
      chain_id: chainId,
      user_response: 'analysis output',
      gate_verdict: passVerdict,
    } as never);
    expect((store.getSession(sessionId) as ChainSession).runStatus).toBe('completed');

    // Audit — the terminal execution record carries BOTH counters as values (not merely
    // declared columns), queryable exactly the way `execution_history` reads them.
    const terminal = engine.queryOne<{ nodes_inserted: number; nodes_skipped: number }>(
      `SELECT nodes_inserted, nodes_skipped
         FROM execution_records
        WHERE session_id = ? AND completed_at IS NOT NULL
        ORDER BY execution_id DESC LIMIT 1`,
      [sessionId]
    );
    expect(terminal).not.toBeNull();
    expect(terminal?.nodes_inserted).toBe(1);
    expect(terminal?.nodes_skipped).toBe(1);

    await store.cleanup();
  });

  test('the mutated node list, its provenance and the skip all come back from rows', async () => {
    const { sessionId } = await driveMutatedRunAndPersist();

    const reader = newStore();
    await awaitInit(reader);
    const after = reader.getSession(sessionId) as ChainSession;

    expect(after).toBeDefined();
    // Order and identity: the inserted node sits where it was inserted, and nothing around it
    // was renumbered.
    expect(after.state.nodes.map((node) => node.id)).toEqual([
      'draft',
      'inv-cache-ttl',
      'analyze',
      'review',
    ]);
    expect(after.state.nodes.map((node) => node.origin)).toEqual([
      'planned',
      'inserted',
      'planned',
      'planned',
    ]);
    // Provenance, not just the flag: the per-unknown insertion cap is recomputed from this after
    // a restart, so a resumed run that lost it would insert a second investigation node for an
    // unknown that already had one.
    expect(after.state.nodes[1]?.originUnknownId).toBe('cache-ttl');
    expect(after.state.nodes[3]?.originUnknownId).toBeUndefined();

    // The skip is a milestone on a preserved row, so it survives as a lifecycle rather than as
    // an absence that would be indistinguishable from a node that was never there.
    expect(reader.getStepState(sessionId, 'review')?.state).toBe('skipped');
    expect(reader.getStepState(sessionId, 'analyze')?.state).not.toBe('skipped');

    // The ledger that motivated both mutations comes back too — the render path reads an
    // inserted node's statement out of it.
    expect(after.unknownsLedger?.map((entry) => [entry.id, entry.state, entry.resolution])).toEqual(
      [['cache-ttl', 'resolved', 'irrelevant']]
    );

    await reader.cleanup();
  });

  test('the reloaded run resumes at the right node and renders THAT node’s prompt', async () => {
    const { chainId, sessionId } = await driveMutatedRunAndPersist();

    const reader = newStore();
    await awaitInit(reader);
    // Reconstructed, then resumed: the run stands on `analyze`, the node after the investigation
    // step, with `review` retired ahead of it.
    expect((reader.getSession(sessionId) as ChainSession).state.currentNodeId).toBe('analyze');

    const resumed = buildPipeline({
      sessionStore: reader,
      recordStore: new ExecutionRecordStore(engine, logger),
      logger,
      steps: parsedThreeStepChain,
    });

    const atAnalyze = textOf(
      await resumed.execute({ chain_id: chainId, user_response: 'resumed output' } as never)
    );

    // Ties row 4.2 to row 3.4: after a cold load the ordinals come from the reconstructed node
    // list, so a render path still indexing the parse-time array would show a different prompt
    // here than the one the run is actually standing on. This particular call lands on the GATE
    // REVIEW render (the resume carries no verdict), which quotes the reviewed step's own task —
    // and it quoted `review`'s until stage 20 became node-driven too.
    expect(atAnalyze).toContain('Do Analyze.');
    expect(atAnalyze).not.toContain('Do Review.');
    expect(atAnalyze).not.toContain('Investigate cache-ttl');

    await reader.cleanup();
  });

  test('the retired node never renders, and the run completes past it', async () => {
    const { chainId, sessionId } = await driveMutatedRunAndPersist();

    const reader = newStore();
    await awaitInit(reader);
    const resumed = buildPipeline({
      sessionStore: reader,
      recordStore: new ExecutionRecordStore(engine, logger),
      logger,
      steps: parsedThreeStepChain,
    });

    // Answer `analyze`. `advanceStep` walks over the retired `review` node, so the next thing
    // the client sees is completion — not the step whose work the resolution made pointless.
    const afterAnalyze = textOf(
      await resumed.execute({
        chain_id: chainId,
        user_response: 'analysis output',
        gate_verdict: passVerdict,
      } as never)
    );

    expect(afterAnalyze).not.toContain('Do Review.');
    expect((reader.getSession(sessionId) as ChainSession).runStatus).toBe('completed');
    // The row is retired, not deleted: it still counts toward the run's total.
    expect((reader.getSession(sessionId) as ChainSession).state.nodes).toHaveLength(4);

    await reader.cleanup();
  });
});
