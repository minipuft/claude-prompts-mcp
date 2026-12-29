import { createShellVerifyExecutor } from '../../../src/engine/gates/shell/shell-verify-executor.js';
import { afterEach, describe, expect, jest, test } from '@jest/globals';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PromptRequestContext } from '../../../src/engine/execution/context/prompt-request-context.js';
import { GateReviewStage } from '../../../src/engine/execution/pipeline/stages/20-gate-review-stage.js';
import { createGateLoader } from '../../../src/engine/gates/core/gate-loader.js';
import { JUDGE_OUTPUT_PLACEHOLDER } from '../../../src/engine/gates/core/review-utils.js';
import { JUDGE_VERDICT_FORMAT } from '../../../src/engine/gates/judge/judge-prompt-builder.js';
import { GateFileWriter } from '../../../src/mcp/tools/gate-manager/services/index.js';

import type { LightweightGateDefinition } from '../../../src/engine/gates/types.js';
import type { GateDefinitionProvider } from '../../../src/engine/gates/core/gate-loader.js';
import type { ConfigManager } from '../../../src/shared/types/index.js';

import { DEFAULT_GATES_CONFIG } from '../../../src/shared/types/core-config.js';

/**
 * Integration test: Judge gate evaluation pipeline wiring.
 *
 * Verifies that gates with `evaluation: { mode: 'judge' }` flow through
 * the pipeline (loader → GateReviewStage → response metadata) correctly.
 * Uses real review-utils/judge-prompt-builder modules with mock I/O.
 */

const baseGate: LightweightGateDefinition = {
  id: 'code-quality',
  name: 'Code Quality',
  type: 'validation',
  description: 'Validates code quality',
  guidance: 'Check for proper error handling.',
  pass_criteria: [{ type: 'inline_guidance' }],
};

function createMockLoader(
  gates: Record<string, LightweightGateDefinition>
): GateDefinitionProvider {
  return {
    loadGate: jest.fn(async (id: string) => gates[id] ?? null),
    loadGates: jest.fn(
      async (ids: string[]) =>
        ids.map((id) => gates[id]).filter(Boolean) as LightweightGateDefinition[]
    ),
    getActiveGates: jest.fn(async () => ({
      activeGates: [],
      guidanceText: [],
      validationGates: [],
    })),
    listAvailableGates: jest.fn(async () => Object.keys(gates)),
    listAvailableGateDefinitions: jest.fn(async () => Object.values(gates)),
    clearCache: jest.fn(),
    isGateActive: jest.fn(() => true),
    getStatistics: jest.fn(() => ({
      cachedGates: 0,
      totalLoads: 0,
      lastAccess: null,
    })),
    isFrameworkGate: jest.fn(async () => false),
    isFrameworkGateCached: jest.fn(() => false),
    getFrameworkGateIds: jest.fn(async () => []),
  } as unknown as GateDefinitionProvider;
}

const mockLogger = {
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
} as any;

function createRenderResult(content = 'Generated output') {
  return {
    stepNumber: 2,
    totalSteps: 2,
    promptId: '__gate_review__',
    promptName: 'Quality Gate Validation',
    content,
  };
}

function createStageWithGates(
  gates: Record<string, LightweightGateDefinition>,
  configEvaluation?: { defaultMode?: 'self' | 'judge'; strict?: boolean },
  overrides?: {
    chainSessionStore?: any;
    loader?: GateDefinitionProvider;
    capturedAnswer?: string;
  }
) {
  const loader = overrides?.loader ?? createMockLoader(gates);
  const chainOperatorExecutor = {
    renderStep: jest.fn().mockResolvedValue(createRenderResult()),
  } as any;
  const chainSessionStore =
    overrides?.chainSessionStore ??
    (() => {
      const review = {
        nodeId: 'n1',
        combinedPrompt: 'Review prompt',
        gateIds: Object.keys(gates),
        prompts: [],
        createdAt: Date.now(),
        attemptCount: 1,
        maxAttempts: 3,
      };
      return {
        getReview: jest.fn().mockReturnValue(review),
        getChainContext: jest.fn().mockReturnValue({ step_results: {} }),
        setPendingGateReview: jest.fn().mockResolvedValue(undefined as never),
        clearReview: jest.fn().mockResolvedValue(undefined as never),
        // The review is the one the run's reviews name (row 3.12); the body resolves against the
        // run's node list (P4 row 3.4), and an empty one exercises the parse-time fallback.
        getSession: jest
          .fn()
          .mockReturnValue({ reviews: { n1: review }, state: { currentNodeId: 'n1', nodes: [] } }),
      } as any;
    })();

  const stage = new GateReviewStage(
    chainOperatorExecutor,
    chainSessionStore,
    loader,
    mockLogger,
    () => ({
      directory: 'resources/gates',
      enabled: true,
      frameworkGates: DEFAULT_GATES_CONFIG.enableFrameworkGates,
      executeInlineGateDefinitions: DEFAULT_GATES_CONFIG.executeInlineGateDefinitions,
      evaluation: { defaultMode: 'self', ...configEvaluation },
      harnessCovers: DEFAULT_GATES_CONFIG.harnessCovers,
      reminderTokenBudget: DEFAULT_GATES_CONFIG.reminderTokenBudget,
    }),
    // Production wires this from PipelineBuilder. Absent, shell_verify criteria now fail
    // closed and say so rather than silently contributing nothing, so a test that means to
    // exercise them has to supply one. UNSAFE_ALLOW_ALL: these run real commands.
    {
      shellVerifyExecutor: createShellVerifyExecutor({
        gateSystemEnabled: () => true,
        allowlist: ['UNSAFE_ALLOW_ALL'],
      }),
    }
  );

  const context = new PromptRequestContext({
    command: '>>chain',
    ...(overrides?.capturedAnswer !== undefined ? { user_response: overrides.capturedAnswer } : {}),
  });
  if (overrides?.capturedAnswer !== undefined) {
    context.state.session.capturedStep = { nodeId: 'n1', ordinal: 2 };
  }
  context.parsedCommand = {
    steps: [{ stepNumber: 1, promptId: 'analyze', args: {} }],
  } as any;
  context.sessionContext = {
    sessionId: 'session-1',
    chainId: 'chain-1',
    isChainExecution: true,
    currentStep: 2,
    totalSteps: 2,
    pendingReview: true,
  };

  return { stage, context, chainOperatorExecutor, chainSessionStore };
}

describe('Judge Gate Pipeline Wiring', () => {
  test('GateReviewStage produces metadata.judge when judge gates are active', async () => {
    const judgeGate: LightweightGateDefinition = {
      ...baseGate,
      id: 'judge-gate',
      evaluation: { mode: 'judge', model: 'haiku', strict: true },
    };

    const { stage, context } = createStageWithGates({ 'judge-gate': judgeGate });
    await stage.execute(context);

    const metadata = context.executionResults?.metadata as any;
    expect(metadata.judge).toBeDefined();
    expect(metadata.judge.judgeGateIds).toEqual(['judge-gate']);
    expect(metadata.judge.modelHint).toBe('haiku');
    expect(metadata.judge.judgePrompt).toContain(JUDGE_VERDICT_FORMAT);
    expect(metadata.judge.judgePrompt).toContain('## Judge Evaluation');
  });

  test('the output slot is left for the client, not filled with the review render (P4.133)', async () => {
    const judgeGate: LightweightGateDefinition = {
      ...baseGate,
      id: 'judge-gate',
      evaluation: { mode: 'judge' },
    };

    const { stage, context } = createStageWithGates({ 'judge-gate': judgeGate });
    await stage.execute(context);

    const judgePrompt = (context.executionResults?.metadata as any).judge.judgePrompt as string;
    // The review is rendered before the output it judges exists; the render is instructions.
    expect(context.executionResults?.content).toContain('Generated output');
    expect(judgePrompt).not.toContain('Generated output');
    expect(judgePrompt).toContain(JUDGE_OUTPUT_PLACEHOLDER);
  });

  test('GateReviewStage omits metadata.judge when all gates are self mode', async () => {
    const selfGate: LightweightGateDefinition = {
      ...baseGate,
      id: 'self-gate',
      evaluation: { mode: 'self' },
    };

    const { stage, context } = createStageWithGates({ 'self-gate': selfGate });
    await stage.execute(context);

    const metadata = context.executionResults?.metadata as any;
    expect(metadata.judge).toBeUndefined();
    expect(metadata.gateReview).toBeDefined();
  });

  test('judge prompt contains criteria from gate definition', async () => {
    // min_length/required_patterns used to render into the judge prompt via
    // formatCriteria; they never had an evaluator (B9), are refused at load, and
    // formatCriteria no longer reads them — `guidance` is the only criteria text an
    // inline_guidance-only gate contributes to the judge prompt now.
    const judgeGate: LightweightGateDefinition = {
      ...baseGate,
      id: 'criteria-gate',
      guidance: 'Follow clean code principles',
      pass_criteria: [{ type: 'inline_guidance' }],
      evaluation: { mode: 'judge' },
    };

    const { stage, context } = createStageWithGates({ 'criteria-gate': judgeGate });
    await stage.execute(context);

    const metadata = context.executionResults?.metadata as any;
    expect(metadata.judge.judgePrompt).toContain('Follow clean code principles');
  });

  test('config defaults apply when gate has no explicit evaluation mode', async () => {
    const gateNoEval: LightweightGateDefinition = {
      ...baseGate,
      id: 'no-eval-gate',
      // No evaluation field — relies on config defaults
    };

    // Config sets defaultMode to 'judge', so gate should be treated as judge
    const { stage, context } = createStageWithGates(
      { 'no-eval-gate': gateNoEval },
      { defaultMode: 'judge', strict: true }
    );
    await stage.execute(context);

    const metadata = context.executionResults?.metadata as any;
    expect(metadata.judge).toBeDefined();
    expect(metadata.judge.judgeGateIds).toEqual(['no-eval-gate']);
  });

  test('evaluation field flows through loader to LightweightGateDefinition', () => {
    // Direct type verification: LightweightGateDefinition accepts evaluation
    const gate: LightweightGateDefinition = {
      ...baseGate,
      evaluation: { mode: 'judge', model: 'haiku', strict: true },
    };

    expect(gate.evaluation?.mode).toBe('judge');
    expect(gate.evaluation?.model).toBe('haiku');
    expect(gate.evaluation?.strict).toBe(true);
  });
});

describe('Shell Verify Auto-Pass', () => {
  test('auto-clears gate review when all shell_verify criteria pass', async () => {
    const shellGate: LightweightGateDefinition = {
      ...baseGate,
      id: 'test-suite',
      pass_criteria: [{ type: 'shell_verify', shell_command: ['echo', 'ok'] }],
    };

    const { stage, context, chainOperatorExecutor, chainSessionStore } = createStageWithGates(
      { 'test-suite': shellGate },
      undefined,
      { capturedAnswer: 'the reviewed output' }
    );
    await stage.execute(context);

    const metadata = context.executionResults?.metadata as any;
    expect(metadata.gateReview.autoCleared).toBe(true);
    expect(metadata.gateReview.verifiedBy).toBe('shell_verify');
    expect(metadata.gateReview.gateIds).toEqual(['test-suite']);
    // renderStep should NOT be called — no LLM review needed
    expect(chainOperatorExecutor.renderStep).not.toHaveBeenCalled();
    // Pending review should be cleared from session
    expect(chainSessionStore.clearReview).toHaveBeenCalledWith('session-1', 'n1');
  });

  test('falls through to normal review when gate has no shell_verify criteria', async () => {
    const nonShellGate: LightweightGateDefinition = {
      ...baseGate,
      id: 'content-gate',
      pass_criteria: [{ type: 'inline_guidance' }],
    };

    const { stage, context, chainOperatorExecutor } = createStageWithGates({
      'content-gate': nonShellGate,
    });
    await stage.execute(context);

    const metadata = context.executionResults?.metadata as any;
    // Normal review — no autoCleared flag
    expect(metadata.gateReview.autoCleared).toBeUndefined();
    // renderStep should be called for normal rendering
    expect(chainOperatorExecutor.renderStep).toHaveBeenCalled();
  });

  test('falls through to normal review when shell_verify command fails', async () => {
    const failingGate: LightweightGateDefinition = {
      ...baseGate,
      id: 'failing-test',
      pass_criteria: [{ type: 'shell_verify', shell_command: ['exit', '1'] }],
    };

    const { stage, context, chainOperatorExecutor } = createStageWithGates(
      { 'failing-test': failingGate },
      undefined,
      { capturedAnswer: 'the reviewed output' }
    );
    await stage.execute(context);

    const metadata = context.executionResults?.metadata as any;
    // Normal review with shell results appended
    expect(metadata.gateReview.autoCleared).toBeUndefined();
    expect(chainOperatorExecutor.renderStep).toHaveBeenCalled();
    // Content should include shell failure section
    expect(context.executionResults?.content).toContain('Shell Verification Results');
    expect(context.executionResults?.content).toContain('FAILED');
  });

  test('falls through when mixed gates (some with shell_verify, some without)', async () => {
    const shellGate: LightweightGateDefinition = {
      ...baseGate,
      id: 'test-suite',
      pass_criteria: [{ type: 'shell_verify', shell_command: ['echo', 'ok'] }],
    };
    const nonShellGate: LightweightGateDefinition = {
      ...baseGate,
      id: 'code-review',
      pass_criteria: [{ type: 'inline_guidance' }],
    };

    const { stage, context, chainOperatorExecutor } = createStageWithGates(
      { 'test-suite': shellGate, 'code-review': nonShellGate },
      undefined,
      { capturedAnswer: 'the reviewed output' }
    );
    await stage.execute(context);

    const metadata = context.executionResults?.metadata as any;
    // Not all gates covered by shell_verify — normal review
    expect(metadata.gateReview.autoCleared).toBeUndefined();
    expect(chainOperatorExecutor.renderStep).toHaveBeenCalled();
  });

  test('includes ShellVerificationStage shellVerifyPassedForGates in coverage check', async () => {
    // Gate has no shell_verify criteria in its definition,
    // but ShellVerificationStage already verified it via inline :: verify
    const nonShellGate: LightweightGateDefinition = {
      ...baseGate,
      id: 'test-suite',
      pass_criteria: [{ type: 'inline_guidance' }],
    };

    const { stage, context, chainOperatorExecutor } = createStageWithGates(
      { 'test-suite': nonShellGate },
      undefined,
      { capturedAnswer: 'the reviewed output' }
    );

    // Simulate ShellVerificationStage having verified this gate via inline :: verify
    context.state.gates.shellVerifyPassedForGates = ['test-suite'];

    await stage.execute(context);

    const metadata = context.executionResults?.metadata as any;
    // Shell results from the GateReviewStage runner are empty (no shell_verify criteria on gate),
    // so allShellPassed is false — falls through to normal review.
    // ShellVerificationStage signal alone is insufficient without GateReviewStage shell results.
    expect(metadata.gateReview.autoCleared).toBeUndefined();
    expect(chainOperatorExecutor.renderStep).toHaveBeenCalled();
  });
});

/**
 * P4.121 — the block the TOOL writes is the block the stage routes on.
 *
 * Every case above hands the stage a `LightweightGateDefinition` built in memory, so none of them
 * shows that an `evaluation` written by `resource_manager`'s writer survives the round trip
 * through gate.yaml and the real loader. Here the writer lays the file down, the real
 * `GateLoader` reads it back, and the stage routes on what was read. The twin differs in ONE
 * value (`mode`), so the absence of `metadata.judge` on it is a statement about `mode`.
 */
describe('Judge routing from a gate written by GateFileWriter (P4.121)', () => {
  let workspaceDir: string | undefined;

  afterEach(() => {
    if (workspaceDir !== undefined) rmSync(workspaceDir, { recursive: true, force: true });
    workspaceDir = undefined;
  });

  async function stageForAuthoredGate(mode: 'judge' | 'self') {
    workspaceDir = mkdtempSync(join(tmpdir(), 'cpm-judge-authored-'));
    const gatesDir = join(workspaceDir, 'gates');
    const configManager = {
      getGatesDirectory: () => gatesDir,
      getBundledResourceDirectory: () => undefined,
    } as unknown as ConfigManager;

    const written = await new GateFileWriter({ logger: mockLogger, configManager }).writeGateFiles({
      id: 'authored-gate',
      name: 'Authored Gate',
      type: 'validation',
      description: 'written through the tool writer',
      guidance: 'AUTHORED-CRITERIA',
      pass_criteria: [{ type: 'inline_guidance' }],
      evaluation: { mode, model: 'haiku-authored' },
    });
    expect(written.success).toBe(true);

    const loader = createGateLoader(mockLogger, gatesDir) as unknown as GateDefinitionProvider;
    return createStageWithGates({ 'authored-gate': baseGate }, undefined, { loader });
  }

  test('mode: judge routes the review to the judge, with the authored model hint', async () => {
    const { stage, context } = await stageForAuthoredGate('judge');
    await stage.execute(context);

    const metadata = context.executionResults?.metadata as any;
    expect(metadata.judge?.judgeGateIds).toEqual(['authored-gate']);
    expect(metadata.judge?.modelHint).toBe('haiku-authored');
    expect(metadata.judge?.judgePrompt).toContain('AUTHORED-CRITERIA');
  });

  test('CONTROL: the twin with mode: self is reviewed, and not by the judge', async () => {
    const { stage, context } = await stageForAuthoredGate('self');
    await stage.execute(context);

    const metadata = context.executionResults?.metadata as any;
    // Positive control for the absence: the review DID render for this gate.
    expect(metadata.gateReview?.gateIds).toEqual(['authored-gate']);
    expect(metadata.judge).toBeUndefined();
  });
});
