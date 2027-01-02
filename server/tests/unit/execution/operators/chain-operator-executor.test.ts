import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, test, expect, beforeEach, jest } from '@jest/globals';

import { PromptRequestContext } from '../../../../src/engine/execution/context/prompt-request-context.js';
import { ChainOperatorExecutor } from '../../../../src/engine/execution/operators/chain-operator-executor.js';
import { DEFAULT_INJECTION_CONFIG } from '../../../../src/engine/execution/pipeline/decisions/injection/constants.js';
import { InjectionDecisionService } from '../../../../src/engine/execution/pipeline/decisions/injection/injection-decision-service.js';
import { GateReviewStage } from '../../../../src/engine/execution/pipeline/stages/20-gate-review-stage.js';

import type { GateGuidanceRenderer } from '../../../../src/engine/gates/guidance/GateGuidanceRenderer.js';
import type { DeclaredSection } from '../../../../src/engine/frameworks/declared-sections.js';
import type { Logger } from '../../../../src/infra/logging/index.js';
import type { ConvertedPrompt } from '../../../../src/shared/types/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(__dirname, '../../../../src');

const mockLogger: Logger = {
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
} as any;

const mockConvertedPrompts: ConvertedPrompt[] = [
  {
    id: 'analyze',
    name: 'Code Analyzer',
    description: 'Analyze code',
    category: 'code',
    userMessageTemplate: 'Analyze this code: {{code}}',
    systemMessage: 'You are a code analyzer',
    arguments: [
      {
        name: 'code',
        type: 'string',
        description: 'Code to analyze',
        required: true,
      },
    ],
  },
  {
    id: 'summarize',
    name: 'Summarizer',
    description: 'Summarize analysis',
    category: 'text',
    userMessageTemplate:
      'Summarize: {{previous_step_output}}{% if input %} Additional context: {{input}}{% endif %}',
    systemMessage: 'You are a summarizer',
    arguments: [
      {
        name: 'input',
        type: 'string',
        description: 'Text to summarize',
        required: false,
      },
    ],
  },
];

describe('ChainOperatorExecutor', () => {
  let executor: ChainOperatorExecutor;

  beforeEach(() => {
    jest.clearAllMocks();
    executor = new ChainOperatorExecutor(mockLogger, mockConvertedPrompts);
  });

  test('renders first step instructions with guidance', async () => {
    const result = await executor.renderStep({
      executionType: 'normal',
      stepPrompts: [
        { stepNumber: 1, promptId: 'analyze', args: { code: 'function foo() {}' } },
        { stepNumber: 2, promptId: 'summarize', args: {} },
      ],
      currentStepIndex: 0,
    });

    expect(result.content).toContain('You are a code analyzer');
    expect(result.content).toContain('Analyze this code: function foo() {}');
  });

  test.each([
    { input: 42, expected: '42' },
    { input: false, expected: 'false' },
    { input: { title: 'Typed' }, expected: '{\n  "title": "Typed"\n}' },
    { input: ['a', 'b'], expected: 'a,b' },
  ])('places a typed override once for $expected', async ({ input, expected }) => {
    const render = async (template: string) => {
      const result = await new ChainOperatorExecutor(mockLogger, [
        { ...mockConvertedPrompts[1]!, userMessageTemplate: template },
      ]).renderStep({
        executionType: 'normal',
        stepPrompts: [
          { stepNumber: 1, promptId: 'analyze', args: {} },
          { stepNumber: 2, promptId: 'summarize', args: { input } },
        ],
        currentStepIndex: 1,
        chainContext: { step_results: { '1': 'UNUSED' } },
      });
      return result.content;
    };
    const placed = await render('Quote[{{input}}]');
    expect(placed).toContain(`Quote[${expected}]`);
    expect(placed).not.toContain('### Input');
    expect(await render('Quote this.')).toContain(`### Input\n\n${JSON.stringify(input)}`);
  });

  test('injects stored previous step output when available', async () => {
    const chainContext = {
      step_results: {
        '1': 'Analysis result: key findings identified',
      },
    };

    const result = await executor.renderStep({
      executionType: 'normal',
      stepPrompts: [
        { stepNumber: 1, promptId: 'analyze', args: { code: 'test' } },
        { stepNumber: 2, promptId: 'summarize', args: {} },
      ],
      currentStepIndex: 1,
      chainContext,
    });

    expect(result.content).toContain('You are a summarizer');
    expect(result.content).toContain('Analysis result: key findings identified');
    expect(result.content).toContain('Summarize: Analysis result: key findings identified');
  });

  test('handles empty chains gracefully', async () => {
    const result = await executor.renderStep({
      executionType: 'normal',
      stepPrompts: [],
      currentStepIndex: 0,
    });

    expect(result.content).toContain('No executable steps');
  });

  test('refuses a step whose prompt is missing, like the four sibling assert sites', async () => {
    // It used to warn and render `Execute the prompt "unknown_prompt"` with `Complete this step
    // manually` — a step that cannot run, reported as a step, while the footer counted it as
    // progress. The other four sites for this exact condition all throw.
    await expect(
      executor.renderStep({
        executionType: 'normal',
        stepPrompts: [{ stepNumber: 1, promptId: 'unknown_prompt', args: {} }],
        currentStepIndex: 0,
      })
    ).rejects.toThrow('Converted prompt data not found for chain step: unknown_prompt');
  });

  test('parses key=value arguments correctly', async () => {
    const result = await executor.renderStep({
      executionType: 'normal',
      stepPrompts: [{ stepNumber: 1, promptId: 'analyze', args: { code: 'test code' } }],
      currentStepIndex: 0,
    });

    expect(result.content).toContain('Analyze this code: test code');
  });

  test('parses JSON arguments correctly', async () => {
    const result = await executor.renderStep({
      executionType: 'normal',
      stepPrompts: [{ stepNumber: 1, promptId: 'analyze', args: { code: 'json test' } }],
      currentStepIndex: 0,
    });

    expect(result.content).toContain('Analyze this code: json test');
  });

  test('renders streamlined chain metadata banner on first step when context present', async () => {
    const result = await executor.renderStep({
      executionType: 'normal',
      stepPrompts: [
        { stepNumber: 1, promptId: 'analyze', args: { code: 'metadata test' } },
        { stepNumber: 2, promptId: 'summarize', args: {} },
      ],
      currentStepIndex: 0,
      chainContext: {
        current_step: 1,
        chain_metadata: {
          chainId: 'chain-alpha',
          name: 'Chain Alpha',
          description: 'Test chain for metadata rendering',
          inlineGateIds: ['inline_gate_focus'],
          totalSteps: 2,
          chainRunId: 'session-context',
        },
      },
    });

    expect(result.content).not.toContain('prompt:');
  });

  test('injects framework guidance when context provided', async () => {
    const frameworkExecutor = new ChainOperatorExecutor(
      mockLogger,
      mockConvertedPrompts,
      undefined,
      async () => ({
        selectedFramework: { framework: 'CAGEERF', name: 'CAGEERF' },
        category: 'code',
        systemPrompt: 'Apply the CAGEERF framework with rigor.',
      })
    );

    const result = await frameworkExecutor.renderStep({
      executionType: 'normal',
      stepPrompts: [{ stepNumber: 1, promptId: 'analyze', args: { code: 'framework' } }],
      currentStepIndex: 0,
    });

    expect(result.content).toContain('## 🎯 CAGEERF Framework Active');
    expect(result.content).not.toContain('Framework Framework');
    expect(result.content).toContain('Apply the CAGEERF framework with rigor.');
  });

  test('uses step-level framework context when provided', async () => {
    const executor = new ChainOperatorExecutor(mockLogger, mockConvertedPrompts);

    const result = await executor.renderStep({
      executionType: 'normal',
      stepPrompts: [
        {
          stepNumber: 1,
          promptId: 'analyze',
          args: { code: 'context' },
          frameworkContext: {
            selectedFramework: { name: 'SCAMPER', framework: 'SCAMPER' },
            systemPrompt: 'Use SCAMPER for ideation.',
          } as any,
        },
      ],
      currentStepIndex: 0,
    });

    expect(result.content).toContain('SCAMPER');
    expect(result.content).toContain('Use SCAMPER for ideation.');
  });

  test('skips duplicate framework banners when prompt already contains guidance', async () => {
    const frameworkResolver = jest.fn().mockResolvedValue({
      selectedFramework: { framework: 'CAGEERF', name: 'CAGEERF' },
      systemPrompt: 'Apply the framework.',
    });

    const executor = new ChainOperatorExecutor(
      mockLogger,
      [
        {
          ...mockConvertedPrompts[0],
          systemMessage: 'You are operating under the C.A.G.E.E.R.F framework for prompts.',
        },
      ],
      undefined,
      frameworkResolver
    );

    const result = await executor.renderStep({
      executionType: 'normal',
      stepPrompts: [{ stepNumber: 1, promptId: 'analyze', args: { code: 'context' } }],
      currentStepIndex: 0,
    });

    expect(frameworkResolver).not.toHaveBeenCalled();
    expect(result.content).not.toContain('Framework Active');
    expect(result.content).toContain(
      'You are operating under the C.A.G.E.E.R.F framework for prompts.'
    );
  });

  test('renders gate review instructions using explicit :: gate references', async () => {
    const gateRenderer = {
      renderGuidance: jest
        .fn<GateGuidanceRenderer['renderGuidance']>()
        .mockResolvedValue('## Gate Guidance'),
    };
    const reviewExecutor = new ChainOperatorExecutor(
      mockLogger,
      mockConvertedPrompts,
      gateRenderer
    );

    const pendingReview = {
      nodeId: 'n1',
      kind: 'gate',
      phase: 'awaiting-verdict',
      combinedPrompt: '',
      gateIds: [],
      prompts: [
        {
          gateId: 'code-quality',
          gateName: 'Code Quality',
          criteriaSummary: 'Ensure code quality',
        },
      ],
      createdAt: Date.now(),
      attemptCount: 0,
      maxAttempts: 3,
    };

    const chainContext = {
      current_step: 1,
      currentStepArgs: { code: 'alpha' },
      chain_metadata: { inlineGateIds: ['inline_gate_focus'] },
    };

    const result = await reviewExecutor.renderStep({
      executionType: 'gate_review',
      review: pendingReview as any,
      stepPrompts: [
        {
          stepNumber: 1,
          promptId: 'analyze',
          args: { code: 'alpha' },
          inlineGateIds: ['inline_gate_focus'],
        },
      ],
      chainContext,
      additionalGateIds: [],
    });

    expect(gateRenderer.renderGuidance).toHaveBeenCalledWith(
      expect.arrayContaining(['code-quality']),
      expect.objectContaining({
        explicitGateIds: expect.arrayContaining(['code-quality']),
        promptId: 'analyze',
      })
    );
    // Original task template used as review body (gate guidance comes from GateGuidanceRenderer)
    expect(result.content).toContain('Analyze this code: alpha');
  });

  test('renderSimpleGateGuidance fallback (no GateGuidanceRenderer configured) emits the shared attestation line, not the retired Post-Execution Review pair', async () => {
    // `executor` (from beforeEach) is constructed with no gateGuidanceRenderer, so the gate
    // review path falls through to the private renderSimpleGateGuidance fallback (row 0.9).
    const pendingReview = {
      nodeId: 'n1',
      kind: 'gate',
      phase: 'awaiting-verdict',
      combinedPrompt: '',
      gateIds: [],
      prompts: [
        {
          gateId: 'code-quality',
          gateName: 'Code Quality',
          criteriaSummary: 'Ensure code quality',
        },
      ],
      createdAt: Date.now(),
      attemptCount: 0,
      maxAttempts: 3,
    };

    const result = await executor.renderStep({
      executionType: 'gate_review',
      review: pendingReview as any,
      stepPrompts: [
        {
          stepNumber: 1,
          promptId: 'analyze',
          args: { code: 'alpha' },
        },
      ],
      chainContext: { current_step: 1, currentStepArgs: { code: 'alpha' } },
      additionalGateIds: [],
    });

    expect(result.content).toContain(
      "Attest reminders in the verdict's `reminders` field; checks are recorded by the engine."
    );
    expect(result.content).not.toContain('Post-Execution Review Guidelines');
  });

  test('renders the run original_args as intent for a node with no args of its own', async () => {
    const result = await executor.renderStep({
      executionType: 'normal',
      stepPrompts: [
        { stepNumber: 1, promptId: 'analyze', args: { code: 'intent test' } },
        { stepNumber: 2, promptId: 'summarize', args: {} },
      ],
      currentStepIndex: 1,
      chainContext: {
        original_args: { command: '>>analyze', code: 'intent test' },
      },
    });

    expect(result.content).toContain('### Original Request Intent');
    expect(result.content).toContain('This chain was initiated with the following request');
    expect(result.content).toContain('- **command**: >>analyze');
    expect(result.content).toContain('- **code**: intent test');
  });

  test("renders a node's own args as intent, not the run's first-node args (P6.41)", async () => {
    const result = await executor.renderStep({
      executionType: 'normal',
      stepPrompts: [
        { stepNumber: 1, promptId: 'analyze', args: { code: 'row one' } },
        { stepNumber: 2, promptId: 'analyze', args: { code: 'row two' } },
      ],
      currentStepIndex: 1,
      chainContext: {
        original_args: { code: 'row one' },
        currentStepArgs: { code: 'row two' },
      },
    });

    expect(result.content).toContain('This step was given the following request');
    expect(result.content).toContain('- **code**: row two');
    expect(result.content).not.toContain('- **code**: row one');
  });

  test('omits original intent section when neither the node nor the run has args', async () => {
    const result = await executor.renderStep({
      executionType: 'normal',
      stepPrompts: [{ stepNumber: 1, promptId: 'analyze', args: {} }],
      currentStepIndex: 0,
      chainContext: {
        original_args: {},
      },
    });

    expect(result.content).not.toContain('### Original Request Intent');
  });

  // R171: a gated step's render (gate enhancement wrote its gate instructions on the step) names
  // its gates and asks for its verdict whether or not it is the last step; an ungated render
  // asks for no verdict, the last one included.
  test('renders response format section with gate coverage and the verdict line for a gated step', async () => {
    const gateRenderer = {
      renderGuidance: jest
        .fn<GateGuidanceRenderer['renderGuidance']>()
        .mockResolvedValue('## Gate Guidance'),
    };
    const gatedExecutor = new ChainOperatorExecutor(mockLogger, mockConvertedPrompts, gateRenderer);

    const result = await gatedExecutor.renderStep({
      executionType: 'normal',
      stepPrompts: [
        {
          stepNumber: 1,
          promptId: 'analyze',
          args: { code: 'format test' },
          inlineGateIds: ['code-quality'],
          metadata: { gateInstructions: 'GATE-INSTRUCTIONS code-quality' },
        },
        { stepNumber: 2, promptId: 'analyze', args: { code: 'next' } },
      ],
      currentStepIndex: 0,
      chainContext: {
        chain_metadata: { inlineGateIds: ['code-quality'] },
      },
    });

    expect(result.content).toContain('GATE-INSTRUCTIONS code-quality');
    expect(result.content).toContain('### Required Response Format');
    expect(result.content).toContain('**Summary**: What was implemented');
    expect(result.content).toContain('**Gate Coverage**:');
    // A normal render holds the step's gate text, not its gate list, so it asks for one line per
    // gate shown instead of printing a count: two fixed lines asked a one-gate step for a second.
    expect(result.content).toContain(
      '- [n] PASS|FAIL: rationale (one line per gate listed above, numbered in order)'
    );
    expect(result.content).not.toContain('[2] PASS|FAIL');
    // The verdict is submitted as the structured `gate_verdict`, never written into the output.
    expect(result.content).not.toContain('GATE_REVIEW');
    expect(result.asksVerdict).toBe(true);
  });

  test('renders no verdict request for an ungated step, the final step included', async () => {
    const result = await executor.renderStep({
      executionType: 'normal',
      stepPrompts: [{ stepNumber: 1, promptId: 'analyze', args: { code: 'final step' } }],
      currentStepIndex: 0,
    });

    expect(result.content).toContain('### Required Response Format');
    expect(result.content).not.toContain('**Gate Coverage**');
    expect(result.content).not.toContain('GATE_REVIEW');
    expect(result.asksVerdict).toBeUndefined();
  });

  test('prefers current_step metadata when selecting review step context', async () => {
    const gateRenderer = {
      renderGuidance: jest
        .fn<GateGuidanceRenderer['renderGuidance']>()
        .mockResolvedValue('## Gate Guidance'),
    };
    const reviewExecutor = new ChainOperatorExecutor(
      mockLogger,
      mockConvertedPrompts,
      gateRenderer
    );

    const pendingReview = {
      nodeId: 'n1',
      kind: 'gate',
      phase: 'awaiting-verdict',
      combinedPrompt: '',
      gateIds: [],
      prompts: [
        {
          gateId: 'framework-compliance',
          gateName: 'Framework Compliance',
          criteriaSummary: 'Follow framework',
          metadata: { stepNumber: 2 },
        },
      ],
      createdAt: Date.now(),
      attemptCount: 1,
      maxAttempts: 3,
    };

    const chainContext = {
      current_step: 2,
      currentStepArgs: { input: 'beta' },
      chain_metadata: { inlineGateIds: ['inline_gate_focus_step'] },
    };

    await reviewExecutor.renderStep({
      executionType: 'gate_review',
      review: pendingReview as any,
      stepPrompts: [
        {
          stepNumber: 1,
          promptId: 'analyze',
          args: { code: 'alpha' },
          inlineGateIds: ['inline_gate_focus'],
        },
        {
          stepNumber: 2,
          promptId: 'summarize',
          args: { input: 'beta' },
          inlineGateIds: ['inline_gate_focus_step'],
        },
      ],
      chainContext,
      additionalGateIds: [],
    });

    expect(gateRenderer.renderGuidance).toHaveBeenCalledWith(
      expect.any(Array),
      expect.objectContaining({
        promptId: 'summarize',
      })
    );
  });

  /**
   * Row 2.11 / primitive rework 3.5. `resolveReviewStep` decides which step a review re-renders as
   * "Original Task Instructions". Its three keys are asserted here in priority order: the node the
   * review grades (`GateReview.nodeId`), the ordinal recorded on it, and last
   * `chainContext.current_step` — which names the step the run has ADVANCED TO, not the step a
   * phase-guard review graded. The two later keys are reached only when the node id names no step
   * in the list (a step list parsed before node-id minting).
   */
  describe('reviewed-step attribution (row 2.11)', () => {
    const twoSteps = [
      { stepNumber: 1, nodeId: 'n1', promptId: 'analyze', args: { code: 'alpha' } },
      { stepNumber: 2, nodeId: 'n2', promptId: 'summarize', args: { input: 'beta' } },
    ];

    const reviewOfStep = (nodeId: string, metadata?: Record<string, unknown>) => ({
      nodeId,
      kind: 'structural',
      phase: 'awaiting-verdict',
      combinedPrompt: 'Your output is missing required sections.',
      gateIds: ['__phase_guard__'],
      prompts: [],
      createdAt: Date.now(),
      attemptCount: 0,
      maxAttempts: 3,
      retryHints: ['Ensure your response includes the required "## Context" section'],
      ...(metadata !== undefined ? { metadata } : {}),
    });

    test('the review node wins over a stale ordinal and current_step: it quotes the GRADED step', async () => {
      const result = await executor.renderStep({
        executionType: 'gate_review',
        review: reviewOfStep('n1', {
          source: 'phase-guard-verification',
          // A stale ordinal — what an insertion mid-run leaves behind. The node id is the
          // identity and must win.
          stepNumber: 2,
        }) as any,
        stepPrompts: twoSteps,
        // The run advanced to step 2 before the guard graded step 1's output.
        chainContext: { current_step: 2 },
        additionalGateIds: [],
      });

      expect(result.content).toContain('Analyze this code: alpha');
      expect(result.content).not.toContain('Summarize:');
      // The retry hints describe the same step the task body does — this is the pairing that
      // was broken: step N+1's task above step N's missing sections.
      expect(result.content).toContain('Improvements Needed');
      expect(result.content).toContain('"## Context" section');
    });

    test('a node naming no listed step falls back to the recorded ordinal over current_step', async () => {
      const result = await executor.renderStep({
        executionType: 'gate_review',
        review: reviewOfStep('unlisted', {
          source: 'phase-guard-verification',
          stepNumber: 1,
        }) as any,
        stepPrompts: twoSteps,
        chainContext: { current_step: 2 },
        additionalGateIds: [],
      });

      expect(result.content).toContain('Analyze this code: alpha');
      expect(result.content).not.toContain('Summarize:');
    });

    test('POSITIVE CONTROL: with neither a listed node nor an ordinal, current_step decides', async () => {
      const result = await executor.renderStep({
        executionType: 'gate_review',
        review: reviewOfStep('unlisted') as any,
        stepPrompts: twoSteps,
        chainContext: { current_step: 2 },
        additionalGateIds: [],
      });

      // Documented path, not an accident: with nothing naming the graded step, the review
      // renders the step the run stands on.
      expect(result.content).toContain('Summarize:');
      expect(result.content).not.toContain('Analyze this code: alpha');
    });
  });

  describe('declared section headers (Tier 2.3, OQ-1)', () => {
    /** The four required CAGEERF sections, matching phases.yaml at HEAD 2026-08-17. */
    const cageerfSections: DeclaredSection[] = [
      { header: '## Context', required: true, phaseId: 'context_establishment', criteria: [] },
      { header: '## Analysis', required: true, phaseId: 'systematic_analysis', criteria: [] },
      { header: '## Goals', required: true, phaseId: 'goal_definition', criteria: [] },
      { header: '## Execution', required: true, phaseId: 'execution_planning', criteria: [] },
    ];

    function buildExecutor(sections: DeclaredSection[]): ChainOperatorExecutor {
      return new ChainOperatorExecutor(mockLogger, mockConvertedPrompts, undefined, undefined, {
        declaredSectionsProvider: () => sections,
      });
    }

    function stepWithFramework(frameworkId: string) {
      return {
        stepNumber: 1,
        promptId: 'analyze',
        args: { code: 'x' },
        frameworkContext: {
          selectedFramework: { id: frameworkId, name: frameworkId.toUpperCase() },
          systemPrompt: `Apply ${frameworkId}.`,
        } as any,
      };
    }

    test('emitted prompt contains every declared header for the active framework', async () => {
      const executor = buildExecutor(cageerfSections);

      const result = await executor.renderStep({
        executionType: 'normal',
        stepPrompts: [stepWithFramework('cageerf')],
        currentStepIndex: 0,
      });

      for (const section of cageerfSections) {
        expect(result.content).toContain(`\`${section.header}\``);
      }
    });

    test('back-test: mutating a fixture section_header changes the rendered prompt and fails an assertion against the old value', async () => {
      const OLD_HEADER = '## Goals';
      const NEW_HEADER = '## Objectives';

      // Simulates phases.yaml renaming a declared header — the exact drift this tier exists to
      // make impossible to miss. A snapshot test would silently re-record this output and never
      // surface the rename; this test instead proves the rendered prompt tracks the fixture.
      const mutatedSections = cageerfSections.map((section) =>
        section.header === OLD_HEADER ? { ...section, header: NEW_HEADER } : section
      );

      const executor = buildExecutor(mutatedSections);
      const result = await executor.renderStep({
        executionType: 'normal',
        stepPrompts: [stepWithFramework('cageerf')],
        currentStepIndex: 0,
      });

      // The rendered prompt reflects the mutated fixture...
      expect(result.content).toContain(`\`${NEW_HEADER}\``);

      // ...and an assertion written against the STALE header value now fails — proving this
      // check is live rather than frozen. `toThrow` makes the failure itself the assertion: if
      // the renderer ever regressed to hardcoding '## Goals' instead of reading the fixture,
      // this proof would stop throwing and the test above (asserting NEW_HEADER) would also fail.
      expect(() => expect(result.content).toContain(`\`${OLD_HEADER}\``)).toThrow();
    });

    test('no provider wired declares nothing (pre-Tier-2 behavior, byte-identical)', async () => {
      const executor = new ChainOperatorExecutor(mockLogger, mockConvertedPrompts);

      const result = await executor.renderStep({
        executionType: 'normal',
        stepPrompts: [stepWithFramework('cageerf')],
        currentStepIndex: 0,
      });

      expect(result.content).not.toContain('Required Sections');
    });

    test('a framework with no guarded phases declares nothing', async () => {
      const executor = buildExecutor([]);

      const result = await executor.renderStep({
        executionType: 'normal',
        stepPrompts: [stepWithFramework('plain-framework')],
        currentStepIndex: 0,
      });

      expect(result.content).not.toContain('Required Sections');
    });

    /**
     * P4.111 / R85. A step that declines the framework must not be handed its section
     * vocabulary: it is not shown the framework's system prompt, so a contract quoting that
     * framework's headers is one it was never given — and stage 19 reads this render's record
     * back, so declaring here is what makes an opted-out step gradeable against headers it
     * never saw.
     *
     * The three opt-out spellings are the ones `isFrameworkInjected` already recognises for the
     * same step's framework GATES, which is why this asks that predicate rather than adding a
     * second reading of the same declaration.
     */
    describe('a step that declines the framework declares nothing (P4.111)', () => {
      const declineCases: Array<[string, Record<string, unknown>]> = [
        [
          '`injection.system-prompt.enabled: false`',
          { convertedPrompt: { injection: { 'system-prompt': { enabled: false } } } },
        ],
        ['the `%clean` modifier', { executionPlan: { modifiers: { clean: true } } }],
        ['the `%lean` modifier', { executionPlan: { modifiers: { lean: true } } }],
        // R22: the sections are graded, so turning the framework's gates off turns them off too.
        [
          '`gateConfiguration.framework_gates: false`',
          { convertedPrompt: { gateConfiguration: { framework_gates: false } } },
        ],
      ];

      test.each(declineCases)('%s withholds the Required Sections block', async (_label, extra) => {
        const executor = buildExecutor(cageerfSections);

        const result = await executor.renderStep({
          executionType: 'normal',
          stepPrompts: [{ ...stepWithFramework('cageerf'), ...extra } as never],
          currentStepIndex: 0,
        });

        expect(result.content).not.toContain('Required Sections');
      });

      /**
       * The control for all three: the byte-identical fixture WITHOUT the declining key still
       * gets the block, so "not contained" is a property of the declaration and not of the
       * fixture or the provider.
       */
      test('CONTROL: the same step without the opt-out still declares', async () => {
        const executor = buildExecutor(cageerfSections);

        const result = await executor.renderStep({
          executionType: 'normal',
          stepPrompts: [stepWithFramework('cageerf')],
          currentStepIndex: 0,
        });

        expect(result.content).toContain('Required Sections');
      });

      /**
       * The RECORD, not just the render. Stage 18 writes `declaredSections` straight through to
       * the store and stage 19 grades on it, so an omitted key there is read as "no render wrote
       * for this node" and falls back to the run's headers — exactly the sibling-vocabulary
       * grading this row removes. An explicit empty array is the marked form.
       */
      test('the opted-out render reports an EMPTY declaration, not an absent one', async () => {
        const executor = buildExecutor(cageerfSections);

        const result = await executor.renderStep({
          executionType: 'normal',
          stepPrompts: [
            {
              ...stepWithFramework('cageerf'),
              convertedPrompt: { injection: { 'system-prompt': { enabled: false } } },
            } as never,
          ],
          currentStepIndex: 0,
        });

        expect(result.declaredSections).toEqual([]);
      });

      test('CONTROL: the declaring render reports the headers it emitted', async () => {
        const executor = buildExecutor(cageerfSections);

        const result = await executor.renderStep({
          executionType: 'normal',
          stepPrompts: [stepWithFramework('cageerf')],
          currentStepIndex: 0,
        });

        expect(result.declaredSections).toEqual(cageerfSections.map((s) => s.header));
      });
    });

    describe('gate review render (F5 — 13-session-stage opens the review upfront, renderNormalStep never runs)', () => {
      function buildPendingReview(attemptCount: number) {
        return {
          nodeId: 'n1',
          kind: 'gate',
          phase: 'awaiting-verdict',
          combinedPrompt: '',
          gateIds: [],
          prompts: [],
          createdAt: Date.now(),
          attemptCount,
          maxAttempts: 3,
        };
      }

      test('declares every header for the reviewed step on the FIRST render (attemptCount 0)', async () => {
        const executor = buildExecutor(cageerfSections);

        const result = await executor.renderStep({
          executionType: 'gate_review',
          review: buildPendingReview(0) as any,
          stepPrompts: [stepWithFramework('cageerf')],
          chainContext: {},
          additionalGateIds: [],
        });

        expect(result.content).toContain('Required Sections');
        for (const section of cageerfSections) {
          expect(result.content).toContain(`\`${section.header}\``);
        }
      });

      test('still declares every header on a RETRY (attemptCount > 0), unlike frameworkGuidance which is suppressed', async () => {
        const executor = buildExecutor(cageerfSections);

        const result = await executor.renderStep({
          executionType: 'gate_review',
          review: buildPendingReview(1) as any,
          stepPrompts: [stepWithFramework('cageerf')],
          chainContext: {},
          additionalGateIds: [],
        });

        // A retry exists because a declared header failed to appear (or a structural check
        // failed); the vocabulary must be restated so the retry can actually fix it — omitting
        // it here would tell the model to fix its structure without telling it the structure.
        expect(result.content).toContain('Required Sections');
        for (const section of cageerfSections) {
          expect(result.content).toContain(`\`${section.header}\``);
        }
      });

      test('no provider wired declares nothing on gate review (matches the normal-step behavior)', async () => {
        const executor = new ChainOperatorExecutor(mockLogger, mockConvertedPrompts);

        const result = await executor.renderStep({
          executionType: 'gate_review',
          review: buildPendingReview(0) as any,
          stepPrompts: [stepWithFramework('cageerf')],
          chainContext: {},
          additionalGateIds: [],
        });

        expect(result.content).not.toContain('Required Sections');
      });

      /**
       * P4.115. The review is the reviewed step's only render, so what it declared has to reach
       * that node's record — reported for the REVIEWED node, which is not the node the run stands
       * on once the run has moved past it.
       */
      test('a gate review reports the headers it declared, for the node it reviewed', async () => {
        const executor = buildExecutor(cageerfSections);

        const result = await executor.renderStep({
          executionType: 'gate_review',
          review: {
            ...buildPendingReview(0),
            metadata: { stepNumber: 1, nodeId: 'n1' },
          } as any,
          stepPrompts: [
            { ...stepWithFramework('cageerf'), nodeId: 'n1' },
            { ...stepWithFramework('cageerf'), stepNumber: 2, promptId: 'summarize', nodeId: 'n2' },
          ],
          chainContext: { current_step: 2 },
          additionalGateIds: [],
        });

        expect(result.declaredNodeId).toBe('n1');
        expect(result.declaredSections).toEqual(cageerfSections.map((section) => section.header));
      });
    });
  });
});

/**
 * P6.131 traced a step's framework block following the render path, not the injection decision:
 * stage 18 handed the executor the call's `injectionState`, stage 20 did not. P6.143 / R63: one
 * decision per call, and stage 20 hands the review render the call's system-prompt decision.
 *
 * P6.152 / R63 amended: that decision was computed for execution context 'gate_review', and the
 * target filter read shipped `target: "steps"` as "not a review", so every review render dropped
 * the block (and the executor re-checked the target on top). A review render of a step IS a step
 * render for the target. Driven here through the real InjectionDecisionService, stage 20 and
 * executor under the shipped system-prompt config: the decision for a review call now says inject
 * and both renders carry the block; the control is a decision that says no (frequency skips step
 * 2), which hides it on both renders, so the probe is shown to see the block's absence too.
 */
describe('P6.152: a review render of a step follows the steps target, like the normal render', () => {
  const step = {
    stepNumber: 1,
    nodeId: 'n1',
    promptId: 'analyze',
    args: { code: 'alpha' },
    frameworkContext: {
      selectedFramework: { name: 'C.A.G.E.E.R.F Framework', framework: 'CAGEERF', id: 'cageerf' },
      systemPrompt: 'FRAMEWORK-131',
    } as any,
  };
  /**
   * One call's decisions under shipped defaults (`frameworks.injection.systemPrompt` is
   * `{ frequency: 3, target: 'steps' }`). A fresh service per call: the service caches per type.
   */
  const decide = (currentStep: number, executionContext: 'step' | 'gate_review') =>
    new InjectionDecisionService(
      {
        ...DEFAULT_INJECTION_CONFIG,
        'system-prompt': {
          enabled: true,
          frequency: { mode: 'every', interval: 3 },
          target: 'steps',
        },
      },
      mockLogger
    ).decideAll({ currentStep, totalSteps: 3, executionContext });
  const review = {
    nodeId: 'n1',
    kind: 'gate',
    phase: 'awaiting-verdict',
    combinedPrompt: '',
    gateIds: ['rq131'],
    prompts: [],
    createdAt: 0,
    attemptCount: 0,
    maxAttempts: 2,
  };
  const prompts = mockConvertedPrompts.map((prompt) => ({ ...prompt, systemMessage: undefined }));

  /** Stage 20's review render of `step`, for a call whose recorded decision is `decision`. */
  const reviewRender = async (decision: ReturnType<typeof decide>): Promise<string> => {
    const store = {
      getReview: jest.fn().mockReturnValue(review),
      recordStepDeclaration: jest.fn(),
      getChainContext: jest
        .fn()
        .mockReturnValue({ current_step: 1, currentStepArgs: { code: 'alpha' } }),
      getSession: jest.fn().mockReturnValue({
        reviews: { n1: review },
        state: { currentNodeId: 'n1', nodes: [] },
      }),
    } as any;
    const stage = new GateReviewStage(
      new ChainOperatorExecutor(mockLogger, prompts as never),
      store,
      null,
      mockLogger,
      () => undefined
    );
    const context = new PromptRequestContext({ command: '>>analyze' });
    context.parsedCommand = { steps: [step] } as any;
    context.sessionContext = {
      sessionId: 'session-131',
      chainId: 'chain-131#1',
      isChainExecution: true,
      currentStep: 1,
      totalSteps: 1,
      pendingReview: true,
    } as any;
    context.state.injection = decision;
    await stage.execute(context);
    return String(context.executionResults?.content ?? '');
  };

  /** Stage 18's normal render of `step`, handed `decision` as stage 18 hands it. */
  const normalRender = async (decision: ReturnType<typeof decide>): Promise<string> =>
    (
      await new ChainOperatorExecutor(mockLogger, prompts as never).renderStep({
        executionType: 'normal',
        stepPrompts: [step],
        currentStepIndex: 0,
        chainContext: { injectionState: decision },
      })
    ).content;

  test('the decision for a review call under target steps says inject', () => {
    expect(decide(1, 'gate_review').systemPrompt).toMatchObject({ inject: true, target: 'steps' });
  });

  test('stage 20 review render and stage 18 normal render both carry the block', async () => {
    const reviewed = await reviewRender(decide(1, 'gate_review'));
    const normal = await normalRender(decide(1, 'step'));
    expect(reviewed).toContain('Analyze this code: alpha');
    expect(normal).toContain('Analyze this code: alpha');
    expect({
      review: reviewed.includes('FRAMEWORK-131'),
      normal: normal.includes('FRAMEWORK-131'),
    }).toEqual({ review: true, normal: true });
    expect(reviewed).toContain('## 🎯 C.A.G.E.E.R.F Framework Active');
  });

  test('control: a decision that says no hides the block on both renders', async () => {
    const reviewed = await reviewRender(decide(2, 'gate_review'));
    const normal = await normalRender(decide(2, 'step'));
    expect(reviewed).toContain('Analyze this code: alpha');
    expect({
      review: reviewed.includes('FRAMEWORK-131'),
      normal: normal.includes('FRAMEWORK-131'),
    }).toEqual({ review: false, normal: false });
  });
});

describe('retired "Post-Execution Review Guidelines" pair — class guard', () => {
  // Row 0.4 (GateGuidanceRenderer.ts) and row 0.9 (this file's chain-operator-executor.ts
  // fallback) each retired one copy of the pair `**Post-Execution Review Guidelines:**` /
  // `Review your output against these quality standards before finalizing your response.` in
  // favor of the shared GATE_ATTESTATION_LINE. This is the enumeration that fails if a third
  // copy is introduced anywhere under src/engine, instead of trusting the two known sites stay
  // fixed forever (cleanup-standards.md "A fix at the sites you found is not a fix of the class").
  const ENGINE_DIR = path.join(SRC_DIR, 'engine');
  const RETIRED_LITERAL = 'Post-Execution Review Guidelines';

  function listTsFiles(dir: string): string[] {
    return readdirSync(dir, { recursive: true, encoding: 'utf-8' })
      .filter((entry) => entry.endsWith('.ts'))
      .map((entry) => path.join(dir, entry));
  }

  test('no file under src/engine contains the retired literal', () => {
    const offenders = listTsFiles(ENGINE_DIR).filter((filePath) =>
      readFileSync(filePath, 'utf-8').includes(RETIRED_LITERAL)
    );

    expect(offenders).toEqual([]);
  });
});
