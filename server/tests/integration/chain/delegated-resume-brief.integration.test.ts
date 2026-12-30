// @lifecycle test - Tier 2 row 2.0: a delegated step resumed through the REAL blueprint restore renders its brief.
/**
 * What the BRIEF carries, end to end through the real pipeline: a delegated step resumed through
 * the real blueprint restore renders its self-contained EXECUTION BRIEF, and that brief ends with
 * the `HANDOFF RESULT` trailer contract carrying this node's token — `nodeId` when the chain has
 * one, `n<ordinal>` when it does not.
 *
 * The RECORDED half (what `execution_records.handoff_evidence` ends up holding, and the refusal
 * when the trailer is absent) lives in `delegation-handoff-evidence.integration.test.ts`, which
 * shares this harness.
 *
 * Harness cloned from step-lifecycle.integration.test.ts: real SessionManagementStage,
 * StepResponseCaptureStage (with StepCaptureService holding the record store — the writer under
 * test), StepExecutionStage, GateReviewStage, ResponseFormattingStage, ChainSessionStore,
 * GateVerdictProcessor, GateEnforcementAuthority, ExecutionRecordStore against real in-memory
 * SQLite. Stubs supply parsing/planning/gate-selection inputs and decide nothing about
 * lifecycle. The DDL below mirrors `execution_records` in sqlite-engine.ts so schema/code drift
 * surfaces here as a SQL error rather than a silently-swallowed append.
 */

import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

import { installIssuedReviewCloneFixture } from './issued-review-clone-fixture.js';

import { DatabaseSync } from 'node:sqlite';

import { StepCaptureService } from '../../../src/engine/execution/capture/step-capture-service.js';
import { UnknownObservationProcessor } from '../../../src/engine/execution/capture/unknown-observation-processor.js';
import { PromptRequestContext } from '../../../src/engine/execution/context/prompt-request-context.js';
import { ResponseAssembler } from '../../../src/engine/execution/formatting/response-assembler.js';
import { ChainOperatorExecutor } from '../../../src/engine/execution/operators/chain-operator-executor.js';
import { ChainBlueprintResolver } from '../../../src/engine/execution/parsers/chain-blueprint-resolver.js';
import { GateEnforcementAuthority } from '../../../src/engine/execution/pipeline/decisions/gates/gate-enforcement-authority.js';
import { PromptExecutionPipeline } from '../../../src/engine/execution/pipeline/prompt-execution-pipeline.js';
import { SessionManagementStage } from '../../../src/engine/execution/pipeline/stages/13-session-stage.js';
import { StepResponseCaptureStage } from '../../../src/engine/execution/pipeline/stages/16-response-capture-stage.js';
import { StepExecutionStage } from '../../../src/engine/execution/pipeline/stages/18-execution-stage.js';
import { GateReviewStage } from '../../../src/engine/execution/pipeline/stages/20-gate-review-stage.js';
import { GateLoader } from '../../../src/engine/gates/core/gate-loader.js';
import { TemporaryGateRegistry } from '../../../src/engine/gates/core/temporary-gate-registry.js';
import { recordRunEnds } from '../../../src/engine/execution/capture/run-end-records.js';
import { ResponseFormattingStage } from '../../../src/engine/execution/pipeline/stages/21-formatting-stage.js';
import { GateVerdictProcessor } from '../../../src/engine/gates/services/gate-verdict-processor.js';
import { ResponseFormatter } from '../../../src/mcp/tools/prompt-engine/processors/response-formatter.js';
import { ExecutionRecordStore } from '../../../src/modules/chains/execution-record-store.js';
import { ChainSessionStore } from '../../../src/modules/chains/manager.js';

import type { GateVerdictSubmission } from '../../../src/shared/types/gate-evaluation.js';
import type { PipelineStage } from '../../../src/engine/execution/pipeline/stage.js';
import type { ConvertedPrompt } from '../../../src/engine/execution/types.js';
import type { Logger } from '../../../src/infra/logging/index.js';
import type { DatabasePort } from '../../../src/shared/types/persistence.js';

let issuedCloneFixture: ReturnType<typeof installIssuedReviewCloneFixture>;
beforeEach(() => {
  issuedCloneFixture = installIssuedReviewCloneFixture();
});
afterEach(() => {
  issuedCloneFixture.restore();
});

const CHAIN_BASE = 'chain-delegated-resume-brief';
const GATE_ID = 'step-quality';
/** The delegated step's own gate text — the field the brief derives its Result Contract from. */
const STEP_GATE_TEXT = '## Quality Gates\n\n- step-quality: output must name its evidence';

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
 * `>>draft ==> >>review`-shaped parse: step 1 is a plain non-delegated step; step 2 is DELEGATED
 * and carries its own gate text in `metadata['gateInstructions']` (stage 11's per-step field,
 * stubbed here the way the GateEnhancement stub stands in for stage 11).
 *
 * `withNodeIds` distinguishes the two handoff-token branches (Tier 1 row 1.4): step 2's nodeId
 * is deliberately NOT `n2` when node ids are present, so its rendered token can only match the
 * `nodeId` branch of `handoffNodeToken`, never the `n<stepNumber>` fallback — a legacy chain
 * with `withNodeIds: false` exercises that fallback instead, and both cases land on a different
 * literal string so a test asserting one cannot pass by accident against the other.
 */
const parsedChainSteps = (withNodeIds = true) => [
  {
    stepNumber: 1,
    ...(withNodeIds ? { nodeId: 'n1' } : {}),
    promptId: 'draft',
    args: {},
    convertedPrompt: PROMPTS[0],
  },
  {
    stepNumber: 2,
    ...(withNodeIds ? { nodeId: 'step-review' } : {}),
    promptId: 'review',
    args: {},
    convertedPrompt: PROMPTS[1],
    delegated: true,
    metadata: { gateInstructions: STEP_GATE_TEXT },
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
  steps?: ReturnType<typeof parsedChainSteps>;
}): PromptExecutionPipeline => {
  const { sessionStore, recordStore, logger, steps = parsedChainSteps() } = options;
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
  const chainExecutor = new ChainOperatorExecutor(logger as never, PROMPTS);

  const realStages: Record<string, PipelineStage> = {
    SessionManagement: new SessionManagementStage(sessionStore, logger),
    StepResponseCapture: new StepResponseCaptureStage(
      new GateVerdictProcessor(sessionStore, logger),
      // The writer under test: StepCaptureService holding the record store appends the
      // capture-time `completed` row that carries handoff_evidence.
      new StepCaptureService(sessionStore, logger, recordStore),
      sessionStore,
      new UnknownObservationProcessor(sessionStore, logger),
      logger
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

    if (name === 'CommandParsing') {
      return {
        name,
        execute: async (context: PromptRequestContext) => {
          // The live path: a resume never re-parses — stage 04 restores the persisted blueprint
          // and returns. Only the FIRST call parses.
          if (context.mcpRequest.chain_id) {
            new ChainBlueprintResolver(sessionStore, logger).restoreFromBlueprint(context);
            return;
          }
          context.parsedCommand = {
            commandType: 'chain',
            promptId: 'draft',
            chainId: CHAIN_BASE,
            steps,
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
    if (name === 'GateEnhancement') {
      return {
        name,
        execute: async (context: PromptRequestContext) => {
          context.state.gates.hasBlockingGates = true;
          context.state.gates.accumulatedGateIds = [GATE_ID];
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

describe('a delegated step resumed through the real blueprint restore (Tier 2 row 2.0)', () => {
  let db: DatabaseSync;
  let logger: Logger;
  let recordStore: ExecutionRecordStore;
  let sessionStore: ChainSessionStore;
  let pipeline: PromptExecutionPipeline;
  let legacyPipeline: PromptExecutionPipeline;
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

    pipeline = buildPipeline({ sessionStore, recordStore, logger });
    // A legacy chain with no node ids at all (P3 D10 keeps `nodeId` optional) — exercises the
    // `n<stepNumber>` fallback branch of `handoffNodeToken`, sharing the same session store so
    // both pipelines' sessions can coexist across separate chain_ids within one test.
    legacyPipeline = buildPipeline({
      sessionStore,
      recordStore,
      logger,
      steps: parsedChainSteps(false),
    });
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

  test('step 2 (`==>`-marked) renders EXECUTION BRIEF + a general-purpose handoff on resume', async () => {
    const first = await pipeline.execute({ command: `>>draft ==> >>review` } as any);
    expect(text(first)).toContain('is delegated');
    const sessions = Array.from((sessionStore as any).activeSessions.values()) as Array<{
      chainId: string;
    }>;
    const chainId = sessions[0]!.chainId;

    const resumed = await pipeline.execute({
      chain_id: chainId,
      user_response: 'step 1 output',
      gate_verdict: passVerdict,
    } as any);
    const rendered = text(resumed);

    // The whole point of Tier 2: this is driven through the REAL ChainBlueprintResolver on the
    // resume (stage 04 restores a blueprint and returns; it never re-parses), so it observes what
    // the earlier stdio probe could not — the `delegated` flag survives the restore and the
    // delegated step renders its self-contained brief with the host's default executor.
    expect(rendered).toContain('EXECUTION BRIEF');
    expect(rendered).toContain('HANDOFF INSTRUCTIONS');
    expect(rendered).toContain('subagent_type: "general-purpose"');
    expect(rendered).not.toContain('chain-executor');
    expect(rendered).not.toContain('claude-prompts:');
    // Tier 1 row 1.4: the brief's HANDOFF RESULT trailer carries the step's own nodeId, not the
    // ordinal fallback — this chain's step 2 is `nodeId: 'step-review'`, deliberately not `n2`.
    expect(rendered).toContain('node: step-review');
    // Tier 1 row 1.5: the Claude Code handoff pins the worker to the foreground (D7).
    expect(rendered).toContain('run_in_background: false');
  });

  test('a legacy chain with no node ids falls back to n<stepNumber> in the brief trailer', async () => {
    const first = await legacyPipeline.execute({ command: `>>draft ==> >>review` } as any);
    expect(text(first)).toContain('is delegated');
    const sessions = Array.from((sessionStore as any).activeSessions.values()) as Array<{
      chainId: string;
    }>;
    const chainId = sessions[0]!.chainId;

    const resumed = await legacyPipeline.execute({
      chain_id: chainId,
      user_response: 'step 1 output',
      gate_verdict: passVerdict,
    } as any);
    const rendered = text(resumed);

    expect(rendered).toContain('EXECUTION BRIEF');
    expect(rendered).toContain('node: n2');
    expect(rendered).not.toContain('node: step-review');
  });
});
