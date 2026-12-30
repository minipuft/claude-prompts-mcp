/**
 * Primitive rework row 3.5 — the gate-review render reads the review by node
 * (`describeReviewForRender`), and for a CURRENT-STEP review that must change nothing a client
 * reads. Each snapshot below was written by the executor as it stood before the row
 * (`fd8b825a`, which read `pendingGateReview`), then re-run unchanged against this one: the
 * graded step, the gate order handed to the guidance renderer, the explicit (inline) gate ids,
 * the retry hints, the last review line and the retry-limit block are all pinned byte for byte.
 * Two deliberate changes since: row P6.41 (2026-09-25) renders the reviewed node's own args under
 * "### Original Request Intent" in the first-attempt snapshot, where none rendered before; and
 * row P6.45 drops the gate guidance from the exhausted snapshot, since it asks for a verdict an
 * exhausted review refuses.
 */
import { describe, test, expect, jest } from '@jest/globals';

import { ChainOperatorExecutor } from '../../../../src/engine/execution/operators/chain-operator-executor.js';

import type { Logger } from '../../../../src/infra/logging/index.js';
import type { ConvertedPrompt } from '../../../../src/engine/execution/types.js';
import type { ChainStepPrompt } from '../../../../src/engine/execution/operators/types.js';

const logger = {
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
} as any as Logger;

const prompts = [
  {
    id: 'analyze',
    name: 'Code Analyzer',
    description: '',
    category: 'code',
    userMessageTemplate: 'Analyze this code: {{code}}',
    systemMessage: '',
    arguments: [{ name: 'code', type: 'string', description: '', required: true }],
  },
  {
    id: 'summarize',
    name: 'Summarizer',
    description: '',
    category: 'text',
    userMessageTemplate: 'Summarize the analysis.{% if input %} Context: {{input}}{% endif %}',
    systemMessage: '',
    arguments: [{ name: 'input', type: 'string', description: '', required: false }],
  },
] as unknown as ConvertedPrompt[];

/** Echoes what it was handed, so the gate ORDER and the explicit set are part of the snapshot. */
const gateGuidanceRenderer = {
  renderGuidance: async (gateIds: string[], options: { explicitGateIds?: string[] }) =>
    `GUIDANCE gates=${gateIds.join(',')} explicit=${(options.explicitGateIds ?? []).join(',')}`,
};

const steps = [
  { stepNumber: 1, nodeId: 'n1', promptId: 'analyze', args: { code: 'alpha' } },
  {
    stepNumber: 2,
    nodeId: 'n2',
    promptId: 'summarize',
    args: { input: 'beta' },
    inlineGateIds: ['step-inline'],
  },
];

/** A current-step review as `createReviewForStep` writes it: keyed by the node the run stands on. */
const currentStepReview = (over: Record<string, unknown> = {}) => ({
  nodeId: 'n2',
  kind: 'gate',
  phase: 'awaiting-verdict',
  combinedPrompt: 'Review the output',
  gateIds: ['code-quality', 'security'],
  prompts: [
    {
      gateId: 'code-quality',
      criteriaSummary: 'c',
      metadata: { inlineGateIds: ['prompt-inline'] },
    },
  ],
  createdAt: 1,
  attemptCount: 0,
  maxAttempts: 3,
  metadata: { sessionId: 's', stepNumber: 2 },
  ...over,
});

const render = async (
  over: Record<string, unknown> = {},
  chainContext: Record<string, unknown> = {}
): Promise<string> => {
  const executor = new ChainOperatorExecutor(logger, prompts, gateGuidanceRenderer);
  const result = await executor.renderStep({
    executionType: 'gate_review',
    stepPrompts: steps,
    chainContext: { current_step: 2, ...chainContext },
    additionalGateIds: ['extra'],
    review: currentStepReview(over) as any,
  });
  return result.content;
};

describe('gate-review render of a current-step review is byte-identical (row 3.5)', () => {
  test('Gate Coverage lists one line per gate the review grades', async () => {
    const one = await render({ gateIds: ['code-quality'] });
    expect(one).toContain('- [1] PASS|FAIL: rationale');
    expect(one).not.toContain('- [2] PASS|FAIL: rationale');
    // Control: the two-gate review still lists both.
    expect(await render()).toContain('- [2] PASS|FAIL: rationale');
  });

  test('authored framework guidance prevents a second injected framework on the initial worker review', async () => {
    const systemMessage =
      'AUTHORED_SYSTEM_SENTINEL. Apply the C.A.G.E.E.R.F framework systematically';
    const prompt = { ...prompts[0]!, systemMessage };
    const step: ChainStepPrompt = {
      stepNumber: 1,
      nodeId: 'n2',
      promptId: prompt.id,
      args: { code: 'alpha' },
      convertedPrompt: prompt,
      delegated: true,
      frameworkContext: {
        selectedFramework: { id: 'cageerf', name: 'C.A.G.E.E.R.F Framework', type: 'CAGEERF' },
        systemPrompt: 'INJECTED_FRAMEWORK_SENTINEL',
      } as never,
    };
    const executor = new ChainOperatorExecutor(logger, [prompt]);
    const review = await executor.renderStep({
      executionType: 'gate_review',
      stepPrompts: [step],
      chainContext: { current_step: 1 },
      review: currentStepReview() as never,
    });
    expect(review.content.split('AUTHORED_SYSTEM_SENTINEL')).toHaveLength(2);
    expect(review.content).not.toContain('INJECTED_FRAMEWORK_SENTINEL');
    const normal = await executor.renderStep({
      executionType: 'normal',
      stepPrompts: [step],
      currentStepIndex: 0,
    });
    expect(normal.content.split('AUTHORED_SYSTEM_SENTINEL')).toHaveLength(2);
    expect(normal.content).not.toContain('INJECTED_FRAMEWORK_SENTINEL');
    const control = await executor.renderStep({
      executionType: 'gate_review',
      stepPrompts: [
        { ...step, convertedPrompt: { ...prompt, systemMessage: 'AUTHORED_SYSTEM_SENTINEL' } },
      ],
      chainContext: { current_step: 1 },
      review: currentStepReview() as never,
    });
    expect(control.content).toContain('INJECTED_FRAMEWORK_SENTINEL');
  });

  test('first attempt', async () => {
    expect(await render()).toMatchInlineSnapshot(`
      "## Original Task Instructions

      ### Original Request Intent

      This step was given the following request. Your work must satisfy this intent:

      - **input**: beta

      Summarize the analysis. Context: beta

      ---


      GUIDANCE gates=code-quality,security,extra,step-inline,prompt-inline explicit=step-inline,code-quality,prompt-inline

      **Inline Gate Priority:** These inline gates triggered the review. Fix them before checking framework standards.

      ---

      ### Required Response Format

      **Summary**: What was implemented (2-3 sentences)

      **Gate Coverage**:
      - [1] PASS|FAIL: rationale
      - [2] PASS|FAIL: rationale
      "
    `);
  });

  test('a retry with hints and a short last review', async () => {
    expect(
      await render({
        attemptCount: 1,
        retryHints: ['first hint', 'second hint', 'third hint', 'fourth hint'],
        history: [{ timestamp: 1, status: 'fail', reasoning: 'Missing the risk section.' }],
      })
    ).toMatchInlineSnapshot(`
      "## Review Context

      The task has not changed. Its text is in the reply that first showed this step, and the answer under review is the last one you sent for it.

      ---


      GUIDANCE gates=code-quality,security,extra,step-inline,prompt-inline explicit=step-inline,code-quality,prompt-inline

      **Inline Gate Priority:** These inline gates triggered the review. Fix them before checking framework standards.

      **Inline Fix Guidance:**
      - first hint
      - second hint
      - third hint

      **Last Review:** Missing the risk section.

      ---

      ### Required Response Format

      **Summary**: What was implemented (2-3 sentences)

      **Gate Coverage**:
      - [1] PASS|FAIL: rationale
      - [2] PASS|FAIL: rationale
      "
    `);
  });

  test('a last review that repeats a rendered hint is quoted once', async () => {
    const failure = 'covers: the captured output never mentions apples.';
    const content = await render({
      attemptCount: 1,
      retryHints: [failure],
      history: [{ timestamp: 1, status: 'fail', reasoning: failure }],
    });
    expect(content.split(failure)).toHaveLength(2);
    expect(content).not.toContain('**Last Review:**');
    // Control: a last review that differs from every hint still renders.
    const distinct = await render({
      attemptCount: 1,
      retryHints: [failure],
      history: [{ timestamp: 1, status: 'fail', reasoning: 'Another reason.' }],
    });
    expect(distinct).toContain('**Last Review:** Another reason.');
  });

  test('an exhausted review of a step with no answer offers no skip, which would be refused', async () => {
    const content = await render({ attemptCount: 3, phase: 'exhausted' });
    expect(content).toContain('Reset retry count and answer the step; no answer is saved yet');
    expect(content).not.toContain('gate_action: "skip"');
    expect(content).toContain('gate_action: "abort"');
  });

  // R165 (P6.72): the moves only. The retry abbreviation, the inline fix line and the hint the
  // review holds are not rendered: they ask for a fix against criteria the render withholds.
  test('an exhausted review offers the three gate actions', async () => {
    expect(
      await render(
        {
          attemptCount: 3,
          phase: 'exhausted',
          retryHints: ['only hint'],
          history: [{ timestamp: 1, status: 'fail', reasoning: 'x'.repeat(250) }],
        },
        { step_results: { '2': 'the saved answer' } }
      )
    ).toMatchInlineSnapshot(`
      "
      ## ⚠️ Retry Limit Reached

      The following gates failed after 3 attempts: **code-quality, security**

      ### Choose an action:

      | Action | Description |
      |--------|-------------|
      | \`gate_action: "retry"\` | Reset retry count and try again with improvements |
      | \`gate_action: "skip"\` | Skip this gate check and continue the chain |
      | \`gate_action: "abort"\` | Stop chain execution entirely |

      **To continue**, include one of the above in your next call.

      ---

      ### Required Response Format

      **Summary**: What was implemented (2-3 sentences)

      **Gate Coverage**:
      - [1] PASS|FAIL: rationale
      - [2] PASS|FAIL: rationale
      "
    `);
  });
});
