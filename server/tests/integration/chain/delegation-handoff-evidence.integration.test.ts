// @lifecycle test - Tier 2 row 2.7: the server refuses a delegated resume with no handoff trailer.
/**
 * The delegation handoff contract at the boundary the server actually owns — render ↔ accept.
 *
 * The server cannot wait for a spawned worker, so the only place it can verify a handoff is the
 * resume it is handed. Under the shipped default (`required`, R3) a delegated node's resume that
 * does not echo the brief's node token is REFUSED, and every delegated capture records the reason
 * it carried in `execution_records.handoff_evidence`.
 *
 * POSITIVE CONTROL FIRST: the accept path (case 2) and the refusal path (case 1) are asserted
 * against the same chain, the same harness and the same worker helper, so "nothing was captured"
 * is only evidence because the sibling case shows the same probe capturing when the trailer is
 * present. `runFakeWorker` reads the token out of the RENDERED brief rather than taking it as an
 * argument, so an accept-path assertion cannot pass against a brief the server never printed.
 *
 * Harness cloned from `delegated-resume-brief.integration.test.ts` (which owns the render half):
 * real SessionManagementStage, StepResponseCaptureStage, StepExecutionStage, GateReviewStage,
 * ResponseFormattingStage, ChainSessionStore, GateVerdictProcessor, GateEnforcementAuthority and
 * ExecutionRecordStore against real in-memory SQLite. The DDL below mirrors `execution_records`
 * in sqlite-engine.ts — including the `handoff_evidence` CHECK — so a writer that drifts to a
 * value the column does not admit surfaces here as a SQL error rather than a swallowed append.
 */

import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

import { installIssuedReviewCloneFixture } from './issued-review-clone-fixture.js';

import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { RemainderProcessor } from '../../../src/engine/execution/capture/remainder-processor.js';
import { StepCaptureService } from '../../../src/engine/execution/capture/step-capture-service.js';
import { UnknownObservationProcessor } from '../../../src/engine/execution/capture/unknown-observation-processor.js';
import { PromptRequestContext } from '../../../src/engine/execution/context/prompt-request-context.js';
import { BRIEF_START, BRIEF_END } from '../../../src/engine/execution/delegation/brief.js';
import { resolveDeclaredSections } from '../../../src/engine/frameworks/declared-sections.js';
import {
  createFrameworkManager,
  type FrameworkManager,
} from '../../../src/engine/frameworks/framework-manager.js';
import { ResponseAssembler } from '../../../src/engine/execution/formatting/response-assembler.js';
import { ChainOperatorExecutor } from '../../../src/engine/execution/operators/chain-operator-executor.js';
import { ChainBlueprintResolver } from '../../../src/engine/execution/parsers/chain-blueprint-resolver.js';
import { GateEnforcementAuthority } from '../../../src/engine/execution/pipeline/decisions/gates/gate-enforcement-authority.js';
import { PromptExecutionPipeline } from '../../../src/engine/execution/pipeline/prompt-execution-pipeline.js';
import { IdentityResolutionStage } from '../../../src/engine/execution/pipeline/stages/03-identity-resolution-stage.js';
import { SessionManagementStage } from '../../../src/engine/execution/pipeline/stages/13-session-stage.js';
import { StepResponseCaptureStage } from '../../../src/engine/execution/pipeline/stages/16-response-capture-stage.js';
import { StepExecutionStage } from '../../../src/engine/execution/pipeline/stages/18-execution-stage.js';
import { PhaseGuardVerificationStage } from '../../../src/engine/execution/pipeline/stages/19-phase-guard-verification-stage.js';
import { GateReviewStage } from '../../../src/engine/execution/pipeline/stages/20-gate-review-stage.js';
import { GateLoader } from '../../../src/engine/gates/core/gate-loader.js';
import { TemporaryGateRegistry } from '../../../src/engine/gates/core/temporary-gate-registry.js';
import { recordRunEnds } from '../../../src/engine/execution/capture/run-end-records.js';
import { ResponseFormattingStage } from '../../../src/engine/execution/pipeline/stages/21-formatting-stage.js';
import { GateVerdictProcessor } from '../../../src/engine/gates/services/gate-verdict-processor.js';
import { ResponseFormatter } from '../../../src/mcp/tools/prompt-engine/processors/response-formatter.js';
import { ExecutionRecordStore } from '../../../src/modules/chains/execution-record-store.js';
import { ChainSessionStore } from '../../../src/modules/chains/manager.js';
import { PromptLoader } from '../../../src/modules/prompts/loader.js';
import { PromptConverter } from '../../../src/modules/prompts/converter.js';
import { DEFAULT_WORKFLOW_CAPS } from '../../../src/modules/workflow-ir/node-schema.js';
import { validateWorkflowIR } from '../../../src/modules/workflow-ir/validator.js';
import { runFakeWorker } from '../../helpers/delegation/fake-worker.js';

import type { GateVerdictSubmission } from '../../../src/shared/types/gate-evaluation.js';
import type { HandoffEvidenceMode } from '../../../src/engine/execution/delegation/handoff-contract.js';
import type { PipelineStage } from '../../../src/engine/execution/pipeline/stage.js';
import type { ConvertedPrompt } from '../../../src/engine/execution/types.js';
import type { ChainStepPrompt } from '../../../src/engine/execution/operators/types.js';
import type { Logger } from '../../../src/infra/logging/index.js';
import type { DatabasePort } from '../../../src/shared/types/persistence.js';

let issuedCloneFixture: ReturnType<typeof installIssuedReviewCloneFixture>;
beforeEach(() => {
  issuedCloneFixture = installIssuedReviewCloneFixture();
});
afterEach(() => {
  issuedCloneFixture.restore();
});

const GATE_ID = 'step-quality';
/** The delegated step's own gate text — the field the brief derives its Result Contract from. */
const STEP_GATE_TEXT = '## Quality Gates\n\n- step-quality: output must name its evidence';
/** Step 2's node id, deliberately not `n2`, so a token assertion cannot pass by ordinal accident. */
const DELEGATED_NODE_ID = 'step-review';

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

const PROMPTS: ConvertedPrompt[] = [stepPrompt('draft', 'Draft'), stepPrompt('review', 'Review')];

/**
 * The framework the phase-guard cases run under: one guarded phase requiring a `## Context`
 * section. Both halves of the declaration contract read this same object — the render declares
 * the header (through `declaredSectionsProvider`) and stage 19 grades against it — so a case
 * cannot be blocked on a header the model was never shown.
 */
const GUARD_FRAMEWORK_ID = 'guardfw';
const GUARDED_HEADER = '## Context';
const guardedFrameworkRegistry = () => ({
  getFrameworkGuide: (id: string) =>
    id === GUARD_FRAMEWORK_ID
      ? ({
          enhanceWithFramework: () => ({
            processingEnhancements: [
              {
                id: 'context',
                name: 'Context',
                section_header: GUARDED_HEADER,
                guards: { required: true },
              },
            ],
          }),
        } as never)
      : undefined,
});
const guardFrameworkContext = {
  selectedFramework: { id: GUARD_FRAMEWORK_ID, name: 'Guard FW', type: GUARD_FRAMEWORK_ID },
  systemPrompt: '',
  executionGuidelines: [],
  metadata: { confidence: 1, appliedAt: new Date() },
};

/** `>>draft ==> >>review`: step 1 plain, step 2 DELEGATED and carrying its own gate text. */
const parsedChainSteps = (withNodeIds = true, withFramework = false) => [
  {
    stepNumber: 1,
    ...(withNodeIds ? { nodeId: 'n1' } : {}),
    promptId: 'draft',
    args: {},
    convertedPrompt: PROMPTS[0],
    ...(withFramework ? { frameworkContext: guardFrameworkContext } : {}),
  },
  {
    stepNumber: 2,
    ...(withNodeIds ? { nodeId: DELEGATED_NODE_ID } : {}),
    promptId: 'review',
    args: {},
    convertedPrompt: PROMPTS[1],
    delegated: true,
    metadata: { gateInstructions: STEP_GATE_TEXT },
    ...(withFramework ? { frameworkContext: guardFrameworkContext } : {}),
  },
];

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

const buildPipeline = (options: {
  sessionStore: ChainSessionStore;
  recordStore: ExecutionRecordStore;
  logger: Logger;
  steps?: ReturnType<typeof parsedChainSteps> | ChainStepPrompt[];
  /** Real identity/framework owners; parser/planner/gate-selection adapters supply fixture inputs. */
  nativeWorker?: { prompt: ConvertedPrompt; frameworks: FrameworkManager };
  /** Omitted = the collaborators bag carries no mode, which is the shipped default (`required`). */
  evidenceMode?: HandoffEvidenceMode;
  /**
   * Run the REAL `PhaseGuardVerificationStage` against `guardedFrameworkRegistry` — the live
   * shape a `>>a ==> >>b` run hits under CAGEERF, where a step's output fails a structural guard
   * and the review that follows quotes a step back at the client. It is the real stage rather
   * than a stub because row 2.11 is about WHICH step the review names, and that attribution is
   * decided across three collaborators (capture records the graded step, this stage stamps it,
   * stage 20 renders it) — a stub writing the metadata by hand asserts nothing about the chain
   * that produces it. The framework's declared header reaches the render through
   * `declaredSectionsProvider` below, so the guard blocks on a header the model was shown.
   */
  phaseGuards?: boolean;
  /** The step gate's enforcement mode; omitted = `blocking`, the mode every other case runs. */
  gateMode?: 'blocking' | 'advisory';
}): PromptExecutionPipeline => {
  const {
    sessionStore,
    recordStore,
    logger,
    steps = parsedChainSteps(true, options.phaseGuards === true),
    evidenceMode,
  } = options;
  const gateRegistry = new TemporaryGateRegistry(logger, { isCanonicalGateId: () => false });
  gateRegistry.createTemporaryGate({
    id: GATE_ID,
    name: 'Step Quality',
    type: 'validation',
    scope: 'chain',
    description: 'Declared step-quality fixture review',
    source: 'manual',
    guidance: 'Output must name its evidence',
    pass_criteria: [{ type: 'inline_guidance' }],
  });
  const gateLoader = new GateLoader(logger, undefined, gateRegistry);
  const prompts = options.nativeWorker === undefined ? PROMPTS : [options.nativeWorker.prompt];
  const frameworks = options.nativeWorker?.frameworks;
  const chainExecutor = new ChainOperatorExecutor(
    logger as never,
    prompts,
    undefined,
    undefined,
    frameworks !== undefined
      ? {
          declaredSectionsProvider: (id) => resolveDeclaredSections(() => frameworks, id),
        }
      : options.phaseGuards === true
        ? {
            declaredSectionsProvider: (frameworkId: string) =>
              frameworkId === GUARD_FRAMEWORK_ID
                ? [{ header: GUARDED_HEADER, required: true, phaseId: 'context', criteria: [] }]
                : [],
          }
        : undefined
  );

  const realStages: Record<string, PipelineStage> = {
    ...(frameworks === undefined
      ? {}
      : {
          IdentityResolution: new IdentityResolutionStage(
            () => ({ mode: 'permissive', allowPerRequestOverride: false, transportMode: 'stdio' }),
            logger
          ),
          PhaseGuardVerification: new PhaseGuardVerificationStage(
            () => frameworks,
            () => ({ mode: 'enforce', maxRetries: 2 }),
            sessionStore,
            logger
          ),
        }),
    SessionManagement: new SessionManagementStage(sessionStore, logger),
    StepResponseCapture: new StepResponseCaptureStage(
      new GateVerdictProcessor(sessionStore, logger),
      new StepCaptureService(sessionStore, logger, recordStore),
      sessionStore,
      new UnknownObservationProcessor(sessionStore, logger),
      logger,
      {
        // Wired as the composition root wires it, so a `remainder` reaches the real processor.
        remainderProcessor: new RemainderProcessor(
          sessionStore,
          { validate: validateWorkflowIR, defaultCaps: DEFAULT_WORKFLOW_CAPS },
          () => PROMPTS,
          logger
        ),
        ...(evidenceMode === undefined ? {} : { handoffEvidenceMode: () => evidenceMode }),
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

    if (name === 'FrameworkResolution' && frameworks !== undefined) {
      return {
        name,
        execute: async (context) => {
          context.frameworkContext = frameworks.generateExecutionContext(prompts[0]!, {
            userPreference: 'cageerf',
          });
        },
      };
    }

    if (name === 'PhaseGuardVerification' && options.phaseGuards === true) {
      return new PhaseGuardVerificationStage(
        guardedFrameworkRegistry as never,
        () => ({ mode: 'enforce' as const, maxRetries: 2 }),
        sessionStore,
        logger
      );
    }

    if (name === 'FrameworkResolution' && options.phaseGuards === true) {
      return {
        name,
        execute: async (context: PromptRequestContext) => {
          // What stage 12 publishes on a run whose framework resolved. Stage 19 reads `.id` off
          // exactly this, and the render reads the same id off each step's own frameworkContext.
          context.frameworkContext = guardFrameworkContext as never;
        },
      };
    }

    if (name === 'CommandParsing') {
      return {
        name,
        execute: async (context: PromptRequestContext) => {
          // The live path: a resume never re-parses — stage 04 restores the persisted blueprint.
          if (context.mcpRequest.chain_id) {
            new ChainBlueprintResolver(sessionStore, logger).restoreFromBlueprint(context);
            return;
          }
          context.parsedCommand = {
            commandType: 'chain',
            promptId: steps[0]?.promptId ?? 'draft',
            chainId: 'chain-delegation-handoff-evidence',
            steps,
            promptArgs: {},
            convertedPrompt: prompts[0],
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
    if (name === 'GateEnhancement') {
      return {
        name,
        execute: async (context: PromptRequestContext) => {
          context.state.gates.hasBlockingGates = true;
          context.state.gates.accumulatedGateIds = [GATE_ID];
          context.state.gates.enforcementMode = options.gateMode ?? 'blocking';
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

describe('delegation handoff evidence at resume (Tier 2 row 2.7)', () => {
  let db: DatabaseSync;
  let logger: Logger;
  let recordStore: ExecutionRecordStore;
  let sessionStore: ChainSessionStore;
  let saveSpy: jest.SpiedFunction<() => Promise<void>>;
  let loadSpy: jest.SpiedFunction<() => Promise<void>>;
  let schedulerSpy: jest.SpiedFunction<() => void>;

  beforeEach(() => {
    const created = createInMemoryDb();
    db = created.db;
    logger = createLogger();
    recordStore = new ExecutionRecordStore(created.port, logger);

    saveSpy = jest
      .spyOn(ChainSessionStore.prototype as any, 'saveSessions')
      .mockResolvedValue(undefined) as unknown as jest.SpiedFunction<() => Promise<void>>;
    loadSpy = jest
      .spyOn(ChainSessionStore.prototype as any, 'loadSessions')
      .mockResolvedValue(undefined) as unknown as jest.SpiedFunction<() => Promise<void>>;
    schedulerSpy = jest
      .spyOn(ChainSessionStore.prototype as any, 'startCleanupScheduler')
      .mockImplementation(() => {}) as unknown as jest.SpiedFunction<() => void>;

    sessionStore = new ChainSessionStore(logger, new StubTextReferenceStore() as any, {
      cleanupIntervalMs: 60_000,
    });
    recordRunEnds(sessionStore, () => recordStore);
  });

  afterEach(async () => {
    await sessionStore.cleanup();
    saveSpy.mockRestore();
    loadSpy.mockRestore();
    schedulerSpy.mockRestore();
    db.close();
  });

  const text = (response: { content?: Array<{ text?: string }> }): string =>
    (response.content ?? []).map((c) => c.text ?? '').join('\n');

  const passVerdict: GateVerdictSubmission = {
    overall: 'PASS',
    rationale: 'meets the gate',
    per_gate: [{ index: 1, passed: true, rationale: `${GATE_ID}: satisfied` }],
  };

  const onlySession = (): {
    sessionId: string;
    chainId: string;
    state: { currentNodeId: string };
  } =>
    Array.from((sessionStore as any).activeSessions.values())[0] as {
      sessionId: string;
      chainId: string;
      state: { currentNodeId: string };
    };

  /** The rows written for captured steps, oldest first: `completed`, or held for a review. */
  const capturedRows = (
    sessionId: string
  ): Array<{ step_number: number | null; handoff_evidence: string | null }> =>
    db
      .prepare(
        `SELECT step_number, handoff_evidence FROM execution_records
         WHERE session_id = ? AND status != 'working' AND step_number IS NOT NULL
         ORDER BY execution_id ASC`
      )
      .all(sessionId) as Array<{ step_number: number | null; handoff_evidence: string | null }>;

  /** The run's capture and verdict rows (render-time `working` rows left out), oldest first. */
  const recordRows = (sessionId: string): Array<[number | null, string | null, string]> =>
    (
      db
        .prepare(
          `SELECT step_number, node_id, status FROM execution_records
           WHERE session_id = ? AND step_number IS NOT NULL AND status != 'working'
           ORDER BY execution_id ASC`
        )
        .all(sessionId) as Array<{
        step_number: number | null;
        node_id: string | null;
        status: string;
      }>
    ).map((row) => [row.step_number, row.node_id, row.status]);

  // These cases add real identity resolution, resource loading, FrameworkManager/CAGEERF and
  // phase guards to the lifecycle harness. Parsing/planning/gate-selection adapters provide
  // fixture inputs; they never populate client identity or manufacture authored instructions.
  const nativeWorkerHarness = async () => {
    const promptsRoot = fileURLToPath(new URL('../../../resources/prompts/', import.meta.url));
    const loader = new PromptLoader(logger);
    const loaded = loader.loadYamlPrompt(
      path.join(promptsRoot, 'development/strategic_worker'),
      path.join(promptsRoot, 'development')
    );
    if (loaded === null) throw new Error('Shipped strategic_worker resource did not load');
    const [prompt] = await new PromptConverter(logger, loader).convertMarkdownPromptsToJson(
      [loaded.promptData],
      path.join(promptsRoot, 'development')
    );
    if (prompt === undefined || prompt.systemMessage === undefined)
      throw new Error('Worker authored system was not converted');
    const frameworks = await createFrameworkManager(logger);
    expect(frameworks.getFramework('cageerf')).toBeDefined();
    expect(resolveDeclaredSections(() => frameworks, 'cageerf').length).toBeGreaterThan(0);
    const steps: ChainStepPrompt[] = [1, 2].map((stepNumber) => ({
      stepNumber,
      nodeId: `native-worker-${stepNumber}`,
      promptId: prompt.id,
      delegated: true,
      args: {
        task: `Bounded row ${stepNumber}`,
        files: 'server/tests/integration/chain/delegation-handoff-evidence.integration.test.ts',
      },
      convertedPrompt: prompt,
      metadata: { gateInstructions: STEP_GATE_TEXT },
      frameworkContext: frameworks.generateExecutionContext(prompt, { userPreference: 'cageerf' }),
    }));
    const pipeline = buildPipeline({
      sessionStore,
      recordStore,
      logger,
      steps,
      nativeWorker: { prompt, frameworks },
    });
    const call = (request: Parameters<PromptExecutionPipeline['execute']>[0]) =>
      pipeline.execute({
        ...request,
        _extra: { clientInfo: { name: 'codex-cli', version: 'native-control' } },
      });
    return { prompt, call };
  };
  const briefBody = (reply: string) => reply.split(BRIEF_START)[1]?.split(BRIEF_END)[0] ?? '';
  const workerProduct =
    '## done\nartifacts: server/tests/integration/chain/delegation-handoff-evidence.integration.test.ts\n\n## concerns\nnone\n\n## deviations\nnone\n\n## findings\nverified\n\n## feedback\nclear brief';

  test('trusted Codex identity reaches the first blocking worker review and the next normal delegated brief', async () => {
    const { call } = await nativeWorkerHarness();
    const initial = text(await call({ command: '>>strategic_worker' }));
    const brief = briefBody(initial);
    expect(initial).toContain('Tool: spawn_agent');
    expect(initial).not.toContain('Tool: Task');
    const session = sessionStore.getSession(onlySession().sessionId)!;
    const next = text(
      await call({
        chain_id: session.chainId,
        user_response: runFakeWorker(brief, { body: workerProduct }),
        gate_verdict: passVerdict,
      })
    );
    expect(next).toContain('Tool: spawn_agent');
    expect(next).not.toContain('Tool: Task');
    expect(next).toContain('node: native-worker-2');
    expect(next).not.toContain('Structural Review Required');
    expect(sessionStore.getSession(session.sessionId)?.state.currentNodeId).toBe('native-worker-2');
    expect(capturedRows(session.sessionId)[0]?.handoff_evidence).toBe('ok');
  });

  test('real authored worker system appears once with five headings and its mandatory trailer, without declared framework sections', async () => {
    const { prompt, call } = await nativeWorkerHarness();
    const initial = text(await call({ command: '>>strategic_worker' }));
    const authored = prompt.systemMessage!.split('\n')[0]!;
    const brief = briefBody(initial);
    expect(brief.split(authored)).toHaveLength(2);
    expect(brief).toContain('exactly five headings');
    expect(brief).toContain('done · concerns · deviations · findings · feedback');
    expect(brief).toContain('This transport envelope is mandatory');
    expect(brief).toContain('HANDOFF RESULT');
    expect(brief).toContain('node: native-worker-1');
    expect(brief).not.toContain('**Summary**:');
    expect(brief).not.toContain('**Gate Coverage**:');
    expect(initial.slice(initial.indexOf(BRIEF_END))).toContain('**Summary**:');
    expect(initial.slice(initial.indexOf(BRIEF_END))).toContain('**Gate Coverage**:');
    const session = sessionStore.getSession(onlySession().sessionId)!;
    expect(session.state.stepStates?.get('native-worker-1')?.declaredSections).toEqual([]);
    const next = text(
      await call({
        chain_id: session.chainId,
        user_response: runFakeWorker(brief, { body: workerProduct }),
        gate_verdict: passVerdict,
      })
    );
    expect(briefBody(next).split(authored)).toHaveLength(2);
    expect(session.state.stepStates?.get('native-worker-2')?.declaredSections).toEqual([]);
    expect(next).not.toContain('Structural Review Required');
  });

  test('a native delegated retry stays abbreviated and never redispatches authored worker instructions', async () => {
    const { prompt, call } = await nativeWorkerHarness();
    const initial = text(await call({ command: '>>strategic_worker' }));
    const reply = text(
      await call({
        chain_id: onlySession().chainId,
        user_response: runFakeWorker(briefBody(initial), { body: workerProduct }),
        gate_verdict: { overall: 'FAIL', rationale: 'needs correction' },
      })
    );
    expect(reply).toContain('Review Context');
    expect(reply).not.toContain(BRIEF_START);
    expect(reply).not.toContain('HANDOFF INSTRUCTIONS');
    expect(reply).not.toContain(prompt.systemMessage!.split('\n')[0]!);
    expect(onlySession().state.currentNodeId).toBe('native-worker-1');
  });

  test.each([{ omitTrailer: true }, { overrideToken: 'wrong-worker' }])(
    'native worker transport refuses malformed evidence %j without capture or advance',
    async (failure) => {
      const { call } = await nativeWorkerHarness();
      const initial = text(await call({ command: '>>strategic_worker' }));
      const session = onlySession();
      const refused = await call({
        chain_id: session.chainId,
        user_response: runFakeWorker(briefBody(initial), { body: workerProduct, ...failure }),
        gate_verdict: passVerdict,
      });
      expect(refused.isError).toBe(true);
      expect(text(refused)).toContain('native-worker-1');
      expect(sessionStore.getSession(session.sessionId)?.state.currentNodeId).toBe(
        'native-worker-1'
      );
      expect(capturedRows(session.sessionId)).toEqual([]);
    }
  );

  /**
   * Start the chain and resume step 1 (plain, non-delegated), which advances onto step 2 and
   * renders its delegation brief. Returns the ids plus the RENDERED brief the fake worker reads.
   */
  const advanceToDelegatedStep = async (
    pipeline: PromptExecutionPipeline
  ): Promise<{ chainId: string; sessionId: string; brief: string }> => {
    await pipeline.execute({ command: `>>draft ==> >>review` } as any);
    const { chainId, sessionId } = onlySession();
    const rendered = await pipeline.execute({
      chain_id: chainId,
      user_response: 'step 1 output',
      gate_verdict: passVerdict,
    } as any);
    const brief = text(rendered);
    expect(brief).toContain('EXECUTION BRIEF');
    return { chainId, sessionId, brief };
  };

  describe('the shipped default (no config key set → `required`)', () => {
    test('POSITIVE CONTROL: a prose-only resume of the delegated node is refused, and nothing moves', async () => {
      const pipeline = buildPipeline({ sessionStore, recordStore, logger });
      const { chainId, sessionId, brief } = await advanceToDelegatedStep(pipeline);

      const refused = await pipeline.execute({
        chain_id: chainId,
        user_response: runFakeWorker(brief, { omitTrailer: true }),
        gate_verdict: passVerdict,
      } as any);
      const message = text(refused);

      expect(refused.isError).toBe(true);
      expect(message).toContain('❌ Delegated node');
      expect(message).toContain(DELEGATED_NODE_ID);
      // The refusal prints the exact block to append, so the fix is a copy.
      expect(message).toContain('HANDOFF RESULT');
      expect(message).toContain(`node: ${DELEGATED_NODE_ID}`);

      // Nothing moved: the run still stands on the delegated node, only step 1 was ever
      // captured, and the gate verdict submitted alongside the prose was not consumed. The
      // `working` row stage 18 wrote when it RENDERED step 2 is not a capture and is excluded
      // by `status = 'completed'` — case 2 below shows the same query seeing a step-2 row.
      expect(onlySession().state.currentNodeId).toBe(DELEGATED_NODE_ID);
      expect(capturedRows(sessionId)).toEqual([{ step_number: 1, handoff_evidence: null }]);
    });

    test('a conforming worker reply is captured, the chain advances, and the row reads `ok`', async () => {
      const pipeline = buildPipeline({ sessionStore, recordStore, logger });
      const { chainId, sessionId, brief } = await advanceToDelegatedStep(pipeline);

      const accepted = await pipeline.execute({
        chain_id: chainId,
        user_response: runFakeWorker(brief),
        gate_verdict: passVerdict,
      } as any);

      expect(accepted.isError).not.toBe(true);
      expect(text(accepted)).not.toContain('❌ Delegated node');
      expect(capturedRows(sessionId)).toEqual([
        { step_number: 1, handoff_evidence: null },
        { step_number: 2, handoff_evidence: 'ok' },
      ]);
      // The read-back path (the execution_history source) surfaces the same value.
      const captured = recordStore
        .queryRecent(50)
        .find(
          (record) =>
            record.sessionId === sessionId &&
            record.status === 'completed' &&
            record.stepNumber === 2
        );
      expect(captured?.handoffEvidence).toBe('ok');
    });

    test('CONTROL: a verdict-only resume with no review open is refused by the verdict owner, and nothing moves', async () => {
      const pipeline = buildPipeline({ sessionStore, recordStore, logger });
      const { chainId, sessionId } = await advanceToDelegatedStep(pipeline);

      // No `user_response` at all — the old guarantee-B bypass shape. The evidence phase admits
      // it (R19: a reply-less call captures nothing, so it owes no trailer), and what refuses it
      // is the verdict processor: the only review it could answer is the delegated node's own,
      // which has nothing captured to grade (P6.22). That refusal is what makes the admission
      // safe, so it is pinned by NAME — the evidence phase's words must not be what answers.
      const refused = await pipeline.execute({
        chain_id: chainId,
        gate_verdict: passVerdict,
      } as any);
      const message = text(refused);

      expect(refused.isError).toBe(true);
      expect(message).not.toContain('❌ Delegated node');
      expect(message).toContain('Step 2 has no answer yet');

      // Same "nothing moved" probe the prose-only control uses, and the sibling accept case
      // shows it seeing a step-2 row when a reply IS carried.
      expect(onlySession().state.currentNodeId).toBe(DELEGATED_NODE_ID);
      expect(sessionStore.isStepComplete(sessionId, DELEGATED_NODE_ID)).toBe(false);
      expect(capturedRows(sessionId)).toEqual([{ step_number: 1, handoff_evidence: null }]);
    });

    test('the two-call pattern: reply captured first, then a verdict-only call is NOT refused', async () => {
      const pipeline = buildPipeline({ sessionStore, recordStore, logger });
      const { chainId, sessionId, brief } = await advanceToDelegatedStep(pipeline);

      // Call 1 carries the worker's reply and no verdict: this is the call the contract checks,
      // and it captures a real (non-placeholder) output for the delegated node.
      const captured = await pipeline.execute({
        chain_id: chainId,
        user_response: runFakeWorker(brief),
      } as any);
      expect(captured.isError).not.toBe(true);
      expect(text(captured)).not.toContain('❌ Delegated node');
      expect(capturedRows(sessionId)).toEqual([
        { step_number: 1, handoff_evidence: null },
        { step_number: 2, handoff_evidence: 'ok' },
      ]);

      // Call 2 carries only the verdict. It is exempt because the node it stands on already holds
      // that captured output — the exemption is "already verified", never "no reply present".
      const ratified = await pipeline.execute({
        chain_id: chainId,
        gate_verdict: passVerdict,
      } as any);
      expect(ratified.isError).not.toBe(true);
      expect(text(ratified)).not.toContain('❌ Delegated node');
    });

    test('a trailer naming ANOTHER node is refused, and the message names the token it found', async () => {
      const pipeline = buildPipeline({ sessionStore, recordStore, logger });
      const { chainId, sessionId, brief } = await advanceToDelegatedStep(pipeline);

      const refused = await pipeline.execute({
        chain_id: chainId,
        user_response: runFakeWorker(brief, { overrideToken: 'some-other-node' }),
        gate_verdict: passVerdict,
      } as any);
      const message = text(refused);

      expect(refused.isError).toBe(true);
      expect(message).toContain(`❌ Delegated node ${DELEGATED_NODE_ID}`);
      expect(message).toContain('matching node');
      expect(message).toContain('found: some-other-node');
      expect(capturedRows(sessionId)).toEqual([{ step_number: 1, handoff_evidence: null }]);
    });
  });

  describe('a phase-guard review beside the delegated node (rows 2.10 + 2.11)', () => {
    /**
     * The live shape (`>>creative ==> >>analytical` under CAGEERF), driven through the REAL
     * PhaseGuardVerificationStage: the resume that captures step 1 advances onto the delegated
     * step 2, and the guard then fails STEP 1's output. Two facts have to hold in the one
     * response that follows, and before row 2.11 neither did — the review quoted step 2's task
     * above step 1's missing sections, and it was the only thing in the response.
     *
     * This harness wires no grading hook into the capture stage, so the run gets past step 1. The
     * server wires them and holds the run on step 1 (`grade-before-advance.e2e.test.ts`).
     */
    const resumeStep1With = async (
      reply: string
    ): Promise<{
      pipeline: PromptExecutionPipeline;
      chainId: string;
      sessionId: string;
      rendered: string;
    }> => {
      const pipeline = buildPipeline({ sessionStore, recordStore, logger, phaseGuards: true });
      await pipeline.execute({ command: `>>draft ==> >>review` } as any);
      const { chainId, sessionId } = onlySession();
      const rendered = await pipeline.execute({
        chain_id: chainId,
        user_response: reply,
        gate_verdict: passVerdict,
      } as any);
      return { pipeline, chainId, sessionId, rendered: text(rendered) };
    };

    /** The run's open reviews as `[nodeId, phase, attemptCount]`, for the P6.15 twins. */
    const openReviews = (): Array<[string, string, number]> =>
      Object.values(
        (onlySession() as unknown as { reviews?: Record<string, unknown> }).reviews ?? {}
      ).map((review) => {
        const r = review as { nodeId: string; phase: string; attemptCount: number };
        return [r.nodeId, r.phase, r.attemptCount];
      });

    /** A step-1 reply that satisfies the guarded phase — the sibling case's positive control. */
    const conformingStep1 = `${GUARDED_HEADER}\n\nThe context, stated.\n\nstep 1 output`;

    test('the review quotes STEP 1, the step it graded — not the node the run advanced to', async () => {
      const { rendered } = await resumeStep1With('step 1 output');

      // The guard really fired (otherwise this asserts the ordinary render path).
      expect(rendered).toContain('Structural Review Required');

      // Attribution is asserted against the REVIEW BODY alone — everything ahead of the brief.
      // Step 2's task is legitimately present further down, inside the brief being handed to a
      // worker (the sibling case), so a whole-response assertion could not tell the defect from
      // the fix.
      const reviewBody = rendered.slice(0, rendered.indexOf(BRIEF_START));
      expect(reviewBody).toContain('Original Task Instructions');
      // The two prompts render distinguishable text on purpose.
      expect(reviewBody).toContain('Do Draft.');
      expect(reviewBody).not.toContain('Do Review.');
      // ...and the missing section named beside it is the one step 1 omitted.
      expect(reviewBody).toContain(`"${GUARDED_HEADER}" section`);
    });

    test('the delegated node the run stands on is still handed over in that same response', async () => {
      const { rendered } = await resumeStep1With('step 1 output');

      // Row 2.11's consequence: the review is about step 1, but the run stands on the delegated
      // step 2 and the client cannot resume it without the token only this render prints.
      expect(rendered).toContain('EXECUTION BRIEF');
      expect(rendered).toContain('HANDOFF INSTRUCTIONS');
      expect(rendered).toContain('HANDOFF RESULT');
      expect(rendered).toContain(`node: ${DELEGATED_NODE_ID}`);
      expect(rendered).toContain('run_in_background: false');
      expect(rendered).toContain('### Quality Gates');
    });

    test('the brief in that response is the one a conforming worker reply clears the run with', async () => {
      const { pipeline, chainId, sessionId, rendered } = await resumeStep1With('step 1 output');

      // Step 1's sections are still missing, so a verdict cannot settle its review: the attempts
      // run out and `skip` moves past it.
      for (let sent = 0; openReviews()[0]?.[1] !== 'exhausted' && sent < 5; sent++) {
        await pipeline.execute({ chain_id: chainId, gate_verdict: passVerdict } as any);
      }
      expect(openReviews()).toEqual([['n1', 'exhausted', 3]]);
      await pipeline.execute({ chain_id: chainId, gate_action: 'skip' } as any);
      expect(openReviews()).toEqual([]);
      expect(onlySession().state.currentNodeId).toBe(DELEGATED_NODE_ID);

      // The worker's reply reads the token out of the brief this render printed, so the accept
      // path cannot pass against a brief the response never carried.
      const accepted = await pipeline.execute({
        chain_id: chainId,
        user_response: `${GUARDED_HEADER}\n\nWorker context.\n\n${runFakeWorker(rendered)}`,
        gate_verdict: passVerdict,
      } as any);

      expect(accepted.isError).not.toBe(true);
      expect(capturedRows(sessionId)).toEqual([
        // Step 1's answer, then each PASS that left it held.
        { step_number: 1, handoff_evidence: null },
        { step_number: 1, handoff_evidence: null },
        { step_number: 1, handoff_evidence: null },
        { step_number: 1, handoff_evidence: null },
        // The `skip`, recorded against the step it moved past.
        { step_number: 1, handoff_evidence: null },
        { step_number: 2, handoff_evidence: 'ok' },
      ]);
    });

    const failVerdict: GateVerdictSubmission = {
      overall: 'FAIL',
      rationale: 'the section is missing',
      per_gate: [{ index: 1, passed: false, rationale: `${GATE_ID}: not satisfied` }],
    };

    test("P6.15 (a): a verdict alone goes to step 1's review; the delegated node is not captured", async () => {
      const { pipeline, chainId, sessionId } = await resumeStep1With('step 1 output');
      expect(openReviews()).toEqual([['n1', 'awaiting-verdict', 0]]);

      // R19: the call carries no reply, so it owes no trailer — the review it answers is the
      // run's one open step review (`resolveReviewTarget`), which is step 1's. Its sections are
      // still missing, so the PASS spends an attempt there and settles nothing.
      const answered = await pipeline.execute({
        chain_id: chainId,
        gate_verdict: passVerdict,
      } as any);
      const message = text(answered);

      expect(answered.isError).not.toBe(true);
      expect(message).not.toContain('❌');
      expect(message).toContain('Your PASS did not settle this step.');
      expect(openReviews()).toEqual([['n1', 'awaiting-verdict', 1]]);
      // The run still waits on its worker: the node holds no captured output, and the run has not
      // moved.
      expect(onlySession().state.currentNodeId).toBe(DELEGATED_NODE_ID);
      expect(sessionStore.isStepComplete(sessionId, DELEGATED_NODE_ID)).toBe(false);
      expect(capturedRows(sessionId).filter((row) => row.handoff_evidence !== null)).toEqual([]);
    });

    test('P6.15 (b) CONTROL: a prose reply with no trailer at the delegated node is still refused', async () => {
      const { pipeline, chainId, sessionId, rendered } = await resumeStep1With('step 1 output');

      const refused = await pipeline.execute({
        chain_id: chainId,
        user_response: runFakeWorker(rendered, { omitTrailer: true }),
        gate_verdict: passVerdict,
      } as any);

      expect(refused.isError).toBe(true);
      expect(text(refused)).toContain(`❌ Delegated node ${DELEGATED_NODE_ID}`);
      expect(text(refused)).toContain('carries no trailer');
      // Refused before any verdict path: step 1's review is untouched.
      expect(openReviews()).toEqual([['n1', 'awaiting-verdict', 0]]);
      expect(sessionStore.isStepComplete(sessionId, DELEGATED_NODE_ID)).toBe(false);
    });

    test("P6.15 (c): gate_action retry alone reopens step 1's exhausted review; the delegated node is untouched", async () => {
      const { pipeline, chainId, sessionId } = await resumeStep1With('step 1 output');

      // FAILs sent alone at the delegated node spend step 1's budget — each is itself the (a)
      // shape with a FAIL. Bounded so a budget that never exhausts fails here, not by hanging.
      let fails = 0;
      while (openReviews()[0]?.[1] !== 'exhausted' && fails < 5) {
        const failed = await pipeline.execute({
          chain_id: chainId,
          gate_verdict: failVerdict,
        } as any);
        expect(failed.isError).not.toBe(true);
        fails++;
      }
      expect(openReviews()).toEqual([['n1', 'exhausted', fails]]);
      expect(sessionStore.isStepComplete(sessionId, DELEGATED_NODE_ID)).toBe(false);

      const retried = await pipeline.execute({
        chain_id: chainId,
        gate_action: 'retry',
      } as any);

      expect(retried.isError).not.toBe(true);
      expect(text(retried)).not.toContain('❌');
      // The reopened review quotes step 1 back — the step it grades, not the delegated node.
      expect(text(retried)).toContain('Do Draft.');
      expect(text(retried)).toContain('User requested retry after exhaustion');
      expect(openReviews()).toEqual([['n1', 'awaiting-verdict', 0]]);
      expect(onlySession().state.currentNodeId).toBe(DELEGATED_NODE_ID);
      expect(sessionStore.isStepComplete(sessionId, DELEGATED_NODE_ID)).toBe(false);
    });

    test("P6.36 (a): a verdict alone on step 1's review records step 1, never the delegated node", async () => {
      const { pipeline, chainId, sessionId } = await resumeStep1With('step 1 output');
      expect(openReviews()).toEqual([['n1', 'awaiting-verdict', 0]]);
      expect(recordRows(sessionId)).toEqual([[1, 'n1', 'input_required']]);

      await pipeline.execute({ chain_id: chainId, gate_verdict: passVerdict } as any);

      // R27: the verdict row names the node whose review it answered (step 1, still open because
      // its sections are missing), and the delegated step 2 — which never produced anything — gets
      // no row at all.
      expect(recordRows(sessionId)).toEqual([
        [1, 'n1', 'input_required'],
        [1, 'n1', 'input_required'],
      ]);
      expect(onlySession().state.currentNodeId).toBe(DELEGATED_NODE_ID);
    });

    test('P6.36 (b) CONTROL: an answer, then a PASS on the same node, keeps its two rows (P4.86)', async () => {
      const pipeline = buildPipeline({
        sessionStore,
        recordStore,
        logger,
        steps: parsedChainSteps().map((step) => ({ ...step, delegated: false })),
      });
      await pipeline.execute({ command: `>>draft --> >>review` } as any);
      const { chainId, sessionId } = onlySession();

      await pipeline.execute({ chain_id: chainId, user_response: 'step 1 output' } as any);
      expect(onlySession().state.currentNodeId).toBe('n1');
      await pipeline.execute({ chain_id: chainId, gate_verdict: passVerdict } as any);

      expect(recordRows(sessionId)).toEqual([
        [1, 'n1', 'input_required'],
        [1, 'n1', 'completed'],
      ]);
      expect(onlySession().state.currentNodeId).toBe(DELEGATED_NODE_ID);
    });

    test('POSITIVE CONTROL: a conforming step 1 raises no review, and step 2 renders normally', async () => {
      const { rendered } = await resumeStep1With(conformingStep1);

      // Same harness, same guard, same chain — the only change is that step 1 declared the
      // section. Without this case, "the review names step 1" could be a guard that always
      // fires and a renderer that always quotes step 1.
      expect(rendered).not.toContain('Structural Review Required');
      expect(rendered).toContain('EXECUTION BRIEF');
      expect(rendered).toContain(`node: ${DELEGATED_NODE_ID}`);
    });
  });

  test('`advisory` accepts the prose-only resume and records what it carried', async () => {
    const pipeline = buildPipeline({
      sessionStore,
      recordStore,
      logger,
      evidenceMode: 'advisory',
    });
    const { chainId, sessionId, brief } = await advanceToDelegatedStep(pipeline);

    const accepted = await pipeline.execute({
      chain_id: chainId,
      user_response: runFakeWorker(brief, { omitTrailer: true }),
      gate_verdict: passVerdict,
    } as any);

    expect(accepted.isError).not.toBe(true);
    expect(text(accepted)).not.toContain('❌ Delegated node');
    // The reason is recorded in BOTH modes — this is the row `required` would have refused on.
    expect(capturedRows(sessionId)).toEqual([
      { step_number: 1, handoff_evidence: null },
      { step_number: 2, handoff_evidence: 'trailer' },
    ]);
  });

  test('`advisory` admits the verdict-only resume at the delegated node, and the verdict is refused', async () => {
    const pipeline = buildPipeline({
      sessionStore,
      recordStore,
      logger,
      evidenceMode: 'advisory',
    });
    const { chainId, sessionId } = await advanceToDelegatedStep(pipeline);
    const standing = onlySession().state.currentNodeId;

    const reply = await pipeline.execute({
      chain_id: chainId,
      gate_verdict: passVerdict,
    } as any);

    // The evidence phase admits it — `advisory` refuses nothing — but the verdict has nothing to
    // grade: step 2 holds no captured output, and a PASS alone captures nothing, so it advances
    // nothing (R19, P6.22). Before P6.22 this call ADVANCED the delegated node with no output
    // (`currentNodeId` null) — the behaviour `required` exists to stop, reached here instead.
    expect(text(reply)).not.toContain('❌ Delegated node');
    expect(reply.isError).toBe(true);
    expect(text(reply)).toContain('Step 2 has no answer yet');
    expect(capturedRows(sessionId)).toEqual([{ step_number: 1, handoff_evidence: null }]);
    expect(onlySession().state.currentNodeId).toBe(standing);
    expect(standing).not.toBeNull();
  });

  /**
   * R19 for a non-blocking FAIL (P6.35). An advisory FAIL answers its review and renders its
   * warning, and with the step's answer it moves the run on; sent alone it captures nothing, so
   * it advances nothing — before P6.35 it finished the chain past a step nobody answered.
   */
  describe('an advisory FAIL sent with no answer advances nothing (R19, P6.35)', () => {
    const failVerdict: GateVerdictSubmission = {
      overall: 'FAIL',
      rationale: 'misses the gate',
      per_gate: [{ index: 1, passed: false, rationale: `${GATE_ID}: unmet` }],
    };
    const plainSteps = () => parsedChainSteps().map((step) => ({ ...step, delegated: false }));

    test('at the delegated step: the FAIL is recorded, and the run stays on the step', async () => {
      const pipeline = buildPipeline({ sessionStore, recordStore, logger, gateMode: 'advisory' });
      const { chainId, sessionId } = await advanceToDelegatedStep(pipeline);

      const reply = await pipeline.execute({ chain_id: chainId, gate_verdict: failVerdict } as any);

      expect(text(reply)).not.toContain('Chain complete');
      expect(onlySession().state.currentNodeId).toBe(DELEGATED_NODE_ID);
      expect(sessionStore.isStepComplete(sessionId, DELEGATED_NODE_ID)).toBe(false);
      // The FAIL is on record for the delegated node as held: nothing has answered it.
      expect(recordRows(sessionId).filter(([, node]) => node === DELEGATED_NODE_ID)).toEqual([
        [2, DELEGATED_NODE_ID, 'input_required'],
      ]);
    });

    test('CONTROL at the delegated step: the same FAIL sent with the answer finishes the chain', async () => {
      const pipeline = buildPipeline({ sessionStore, recordStore, logger, gateMode: 'advisory' });
      const { chainId, brief } = await advanceToDelegatedStep(pipeline);

      const reply = await pipeline.execute({
        chain_id: chainId,
        user_response: runFakeWorker(brief),
        gate_verdict: failVerdict,
      } as any);

      expect(reply.isError).not.toBe(true);
      expect(text(reply)).toContain('Chain complete');
      expect(onlySession().state.currentNodeId).toBeNull();
    });

    test('at a step that is not delegated: the run stays on step 1', async () => {
      const pipeline = buildPipeline({
        sessionStore,
        recordStore,
        logger,
        gateMode: 'advisory',
        steps: plainSteps(),
      });
      await pipeline.execute({ command: `>>draft --> >>review` } as any);
      const { chainId, sessionId } = onlySession();

      const reply = await pipeline.execute({ chain_id: chainId, gate_verdict: failVerdict } as any);

      expect(text(reply)).toContain(`Gate ${GATE_ID} failed: misses the gate`);
      expect(onlySession().state.currentNodeId).toBe('n1');
      expect(sessionStore.isStepComplete(sessionId, 'n1')).toBe(false);
    });

    test('CONTROL at a step that is not delegated: the FAIL sent with the answer moves to step 2', async () => {
      const pipeline = buildPipeline({
        sessionStore,
        recordStore,
        logger,
        gateMode: 'advisory',
        steps: plainSteps(),
      });
      await pipeline.execute({ command: `>>draft --> >>review` } as any);
      const { chainId } = onlySession();

      const reply = await pipeline.execute({
        chain_id: chainId,
        user_response: 'step 1 output',
        gate_verdict: failVerdict,
      } as any);

      expect(text(reply)).toContain(`Gate ${GATE_ID} failed: misses the gate`);
      expect(onlySession().state.currentNodeId).toBe(DELEGATED_NODE_ID);
    });

    /**
     * R26 (P6.38): a review's attempt count belongs to its node. A bare non-blocking FAIL spends
     * an attempt and leaves the review OPEN at that count; before, it cleared the review and
     * stage 13 opened a fresh one on the next resume, so the count read 1 on every call.
     */
    /**
     * P6.37: the warning of an advisory FAIL on the LAST step reaches the completion reply.
     * Before, "Chain complete" rendered and the warning of the FAIL that finished it did not.
     */
    describe("an advisory FAIL's warning reaches every reply (P6.37)", () => {
      const startPlainAdvisory = async (): Promise<{
        pipeline: PromptExecutionPipeline;
        chainId: string;
      }> => {
        const pipeline = buildPipeline({
          sessionStore,
          recordStore,
          logger,
          gateMode: 'advisory',
          steps: plainSteps(),
        });
        await pipeline.execute({ command: `>>draft --> >>review` } as any);
        return { pipeline, chainId: onlySession().chainId };
      };

      test('an advisory FAIL sent with the last answer: "Chain complete" AND the warning', async () => {
        const { pipeline, chainId } = await startPlainAdvisory();
        await pipeline.execute({
          chain_id: chainId,
          user_response: 'step 1 output',
          gate_verdict: passVerdict,
        } as any);

        const reply = await pipeline.execute({
          chain_id: chainId,
          user_response: 'step 2 output',
          gate_verdict: failVerdict,
        } as any);

        expect(text(reply)).toContain('Chain complete');
        expect(text(reply)).toContain(`Gate ${GATE_ID} failed: misses the gate`);
      });

      test('CONTROL: a mid-chain advisory FAIL renders its warning', async () => {
        const { pipeline, chainId } = await startPlainAdvisory();

        const reply = await pipeline.execute({
          chain_id: chainId,
          user_response: 'step 1 output',
          gate_verdict: failVerdict,
        } as any);

        expect(text(reply)).not.toContain('Chain complete');
        expect(text(reply)).toContain(`Gate ${GATE_ID} failed: misses the gate`);
      });
    });

    describe('a bare non-blocking FAIL spends an attempt of an open review (R26, P6.38)', () => {
      const startPlain = async (
        gateMode: 'blocking' | 'advisory',
        retries?: number
      ): Promise<{ pipeline: PromptExecutionPipeline; chainId: string; sessionId: string }> => {
        const steps = plainSteps().map((step) =>
          retries === undefined ? step : { ...step, retries }
        );
        const pipeline = buildPipeline({ sessionStore, recordStore, logger, gateMode, steps });
        await pipeline.execute({ command: `>>draft --> >>review` } as any);
        const { chainId, sessionId } = onlySession();
        return { pipeline, chainId, sessionId };
      };

      test('two bare advisory FAILs read attempt 2 and the review stays open; a third exhausts it', async () => {
        const { pipeline, chainId, sessionId } = await startPlain('advisory', 3);

        await pipeline.execute({ chain_id: chainId, gate_verdict: failVerdict } as any);
        const second = await pipeline.execute({
          chain_id: chainId,
          gate_verdict: failVerdict,
        } as any);

        expect(text(second)).toContain(`Gate ${GATE_ID} failed: misses the gate`);
        // The review is still open, so the reply offers it; the label names the NEXT attempt,
        // as it does for a blocking review. Before R26 the reply offered no review at all.
        expect(text(second)).toContain('**Gate Review Required** (attempt 3/3)');
        expect(sessionStore.getReview(sessionId, 'n1')).toMatchObject({
          attemptCount: 2,
          maxAttempts: 3,
          phase: 'awaiting-verdict',
        });
        expect(onlySession().state.currentNodeId).toBe('n1');

        const third = await pipeline.execute({
          chain_id: chainId,
          gate_verdict: failVerdict,
        } as any);
        // No answer is saved, so `skip` would be refused and only `retry` is offered.
        expect(text(third)).toMatch(/^Next: chain_id="[^"]+", gate_action="retry"$/m);
        expect(sessionStore.getReview(sessionId, 'n1')).toMatchObject({
          attemptCount: 3,
          phase: 'exhausted',
        });
        expect(onlySession().state.currentNodeId).toBe('n1');
      });

      test('CONTROL: an advisory FAIL WITH the answer advances with its warning', async () => {
        const { pipeline, chainId, sessionId } = await startPlain('advisory', 3);

        const reply = await pipeline.execute({
          chain_id: chainId,
          user_response: 'step 1 output',
          gate_verdict: failVerdict,
        } as any);

        expect(text(reply)).toContain(`Gate ${GATE_ID} failed: misses the gate`);
        expect(onlySession().state.currentNodeId).toBe(DELEGATED_NODE_ID);
        expect(sessionStore.getReview(sessionId, 'n1')).toBeUndefined();
      });

      test('CONTROL: a bare blocking FAIL reads attempt 1 and the review stays open (P4.116)', async () => {
        const { pipeline, chainId, sessionId } = await startPlain('blocking');

        await pipeline.execute({ chain_id: chainId, gate_verdict: failVerdict } as any);

        expect(sessionStore.getReview(sessionId, 'n1')).toMatchObject({
          attemptCount: 1,
          phase: 'awaiting-verdict',
        });
        expect(onlySession().state.currentNodeId).toBe('n1');
      });
    });
  });

  describe('a remainder sent alone at the delegated node (R19, P6.17)', () => {
    /** Three steps, so the delegated node has a tail for a remainder to replace. */
    const threeSteps = () => [
      ...parsedChainSteps(),
      {
        stepNumber: 3,
        nodeId: 'n3',
        promptId: 'draft',
        args: {},
        convertedPrompt: PROMPTS[0],
      },
    ];
    const nodeIds = (): string[] =>
      (onlySession() as unknown as { state: { nodes: Array<{ id: string }> } }).state.nodes.map(
        (node) => node.id
      );
    const blockingUnknown = {
      type: 'unknown_discovered' as const,
      id: 'cache-ttl',
      statement: 'TTL for the new cache layer is undecided',
      blocking: true,
    };
    // The ledger write (`observations`) persists through the throwing variant, which the
    // suite-level spies leave unmocked — the unknown-interrupt suite stubs it the same way.
    let persistSpy: jest.SpiedFunction<() => Promise<void>>;
    beforeEach(() => {
      persistSpy = jest
        .spyOn(ChainSessionStore.prototype as any, 'persistSessionsOrThrow')
        .mockResolvedValue(undefined) as unknown as jest.SpiedFunction<() => Promise<void>>;
    });
    afterEach(() => persistSpy.mockRestore());

    const confirmTail = {
      mode: 'replace' as const,
      nodes: [{ id: 'confirm-ttl', promptId: 'draft', stepName: 'Confirm' }],
    };

    /** Stand on the delegated node with its brief rendered, and declare one blocking unknown. */
    const standOnDelegatedWithUnknown = async (): Promise<{
      pipeline: PromptExecutionPipeline;
      chainId: string;
      sessionId: string;
      brief: string;
    }> => {
      const pipeline = buildPipeline({
        sessionStore,
        recordStore,
        logger,
        steps: threeSteps() as ReturnType<typeof parsedChainSteps>,
      });
      const { chainId, sessionId, brief } = await advanceToDelegatedStep(pipeline);
      // Written straight to the ledger rather than through a reply-less `observations` call, so
      // the setup does not itself ride the admission the mutation takes away: only (a)'s own
      // remainder-only call does. No investigation node is inserted this way, so the tail the
      // remainder replaces is `n3`.
      await sessionStore.applyUnknownObservations(sessionId, DELEGATED_NODE_ID, [blockingUnknown]);
      expect(nodeIds()).toEqual(['n1', DELEGATED_NODE_ID, 'n3']);
      return { pipeline, chainId, sessionId, brief };
    };

    test('(a) a remainder alone replaces the tail; the delegated node is untouched and still owed', async () => {
      const { pipeline, chainId, sessionId } = await standOnDelegatedWithUnknown();

      const applied = await pipeline.execute({ chain_id: chainId, remainder: confirmTail } as any);
      const message = text(applied);

      expect(applied.isError).not.toBe(true);
      expect(message).not.toContain('❌');
      // Tail replaced strictly AFTER the delegated node, which keeps its place.
      expect(nodeIds()).toEqual(['n1', DELEGATED_NODE_ID, 'confirm-ttl']);
      // The run still waits on its worker: same node, nothing captured, brief handed over again.
      expect(onlySession().state.currentNodeId).toBe(DELEGATED_NODE_ID);
      expect(sessionStore.isStepComplete(sessionId, DELEGATED_NODE_ID)).toBe(false);
      expect(capturedRows(sessionId)).toEqual([{ step_number: 1, handoff_evidence: null }]);
      expect(message).toContain('EXECUTION BRIEF');
      expect(message).toContain(`node: ${DELEGATED_NODE_ID}`);
    });

    test('(b) CONTROL: a remainder whose edge names an unknown node id is refused by name, before any capture', async () => {
      const { pipeline, chainId, sessionId, brief } = await standOnDelegatedWithUnknown();

      // Carries the worker's conforming reply, so admission cannot be what answers: the refusal
      // is the remainder validator's, and it lands before the reply is captured.
      const refused = await pipeline.execute({
        chain_id: chainId,
        user_response: runFakeWorker(brief),
        gate_verdict: passVerdict,
        remainder: { ...confirmTail, edges: [{ from: 'confirm-ttl', to: 'ghost-node' }] },
      } as any);
      const message = text(refused);

      expect(refused.isError).toBe(true);
      expect(message).toContain('remainder refused');
      expect(message).toContain('edge-endpoint-missing');
      expect(message).toContain('"ghost-node"');
      expect(message).not.toContain('❌ Delegated node');
      expect(nodeIds()).toEqual(['n1', DELEGATED_NODE_ID, 'n3']);
      expect(onlySession().state.currentNodeId).toBe(DELEGATED_NODE_ID);
      expect(sessionStore.isStepComplete(sessionId, DELEGATED_NODE_ID)).toBe(false);
      expect(capturedRows(sessionId)).toEqual([{ step_number: 1, handoff_evidence: null }]);
    });

    test('(c) a remainder with the worker reply in one call: the remainder lands first, then the capture', async () => {
      const { pipeline, chainId, sessionId, brief } = await standOnDelegatedWithUnknown();

      const both = await pipeline.execute({
        chain_id: chainId,
        user_response: runFakeWorker(brief),
        gate_verdict: passVerdict,
        remainder: confirmTail,
      } as any);

      expect(both.isError).not.toBe(true);
      // Had the capture run first, the run would stand on `n3` and the replacement (strictly
      // after the current node) would have left it in place, with the run on `n3`. The node list
      // and the current node witness the documented order: remainder, then the capture.
      expect(nodeIds()).toEqual(['n1', DELEGATED_NODE_ID, 'confirm-ttl']);
      expect(onlySession().state.currentNodeId).toBe('confirm-ttl');
      expect(sessionStore.isStepComplete(sessionId, DELEGATED_NODE_ID)).toBe(true);
      expect(capturedRows(sessionId)).toEqual([
        { step_number: 1, handoff_evidence: null },
        { step_number: 2, handoff_evidence: 'ok' },
      ]);
    });
  });

  test('a legacy chain with no node ids uses `n2` in the brief AND in the accepted trailer', async () => {
    const pipeline = buildPipeline({
      sessionStore,
      recordStore,
      logger,
      steps: parsedChainSteps(false),
    });
    const { chainId, sessionId, brief } = await advanceToDelegatedStep(pipeline);

    expect(brief).toContain('node: n2');
    expect(brief).not.toContain(`node: ${DELEGATED_NODE_ID}`);

    const accepted = await pipeline.execute({
      chain_id: chainId,
      user_response: runFakeWorker(brief),
      gate_verdict: passVerdict,
    } as any);

    expect(accepted.isError).not.toBe(true);
    expect(capturedRows(sessionId)).toEqual([
      { step_number: 1, handoff_evidence: null },
      { step_number: 2, handoff_evidence: 'ok' },
    ]);
  });
});
