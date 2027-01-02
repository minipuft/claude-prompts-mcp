import { describe, test, expect, jest } from '@jest/globals';

import { BRIEF_END, BRIEF_START } from '../../../../src/engine/execution/delegation/brief.js';
import { ChainOperatorExecutor } from '../../../../src/engine/execution/operators/chain-operator-executor.js';
import { UNANSWERED_STEPS } from '../../../../src/shared/utils/constants.js';

import type { Logger } from '../../../../src/infra/logging/index.js';
import type { ConvertedPrompt } from '../../../../src/engine/execution/types.js';

const mockLogger: Logger = {
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
} as any;

const prompts: ConvertedPrompt[] = [
  {
    id: 'step1',
    name: 'Step One',
    description: 'first',
    category: 'code',
    userMessageTemplate: 'Do step one: {{input}}',
    systemMessage: 'You are step one',
    arguments: [{ name: 'input', type: 'string', description: 'in', required: false }],
  },
  {
    id: 'step2',
    name: 'Step Two',
    description: 'second',
    category: 'code',
    userMessageTemplate: 'Do step two: {{previous_step_output}}',
    systemMessage: 'You are step two',
    arguments: [],
  },
  {
    id: 'step3',
    name: 'Step Three',
    description: 'third',
    category: 'code',
    userMessageTemplate: 'Do step three: {{previous_step_output}}',
    systemMessage: 'You are step three',
    arguments: [],
  },
];

describe('ChainOperatorExecutor delegation rendering (R-1)', () => {
  const handedOff = { delegated: true, nodeId: 'n1' };

  /**
   * The last step, handed off, rendering `template`; the steps before it answered `answers`.
   * `firstStep` and `context` add to step one and to the chain context.
   */
  const briefAfter = async (
    template: string,
    answers: string | string[],
    firstStep: Record<string, unknown> = {},
    review = false,
    context: Record<string, unknown> = {},
    lastStep: Record<string, unknown> = {}
  ): Promise<string> => {
    const given = [answers].flat();
    const last = given.length + 1;
    const executor = new ChainOperatorExecutor(mockLogger, [
      ...prompts.slice(0, given.length),
      { ...prompts[given.length]!, userMessageTemplate: template },
    ]);
    const stepPrompts = Array.from({ length: last }, (_, i) => ({
      stepNumber: i + 1,
      promptId: `step${i + 1}`,
      args: {},
      ...(i === 0 ? firstStep : {}),
      ...(i === last - 1 ? { delegated: true, nodeId: `n${last}`, ...lastStep } : {}),
    }));
    const chainContext = {
      current_step: last,
      step_results: Object.fromEntries(given.map((answer, i) => [String(i + 1), answer])),
      ...context,
    };
    const result = await executor.renderStep(
      review
        ? {
            executionType: 'gate_review',
            stepPrompts,
            chainContext,
            review: {
              nodeId: `n${last}`,
              kind: 'gate',
              phase: 'awaiting-verdict',
              combinedPrompt: 'Review the output',
              gateIds: ['code-quality'],
              prompts: [],
              createdAt: 0,
              attemptCount: 0,
              maxAttempts: 2,
            },
          }
        : { executionType: 'normal', stepPrompts, currentStepIndex: last - 1, chainContext }
    );
    const { content } = result;
    return content.slice(content.indexOf(BRIEF_START), content.indexOf(BRIEF_END));
  };
  const copies = (text: string, part: string): number => text.split(part).length - 1;

  for (const review of [false, true]) {
    const path = review ? 'gate-review brief' : 'normal brief';

    test.each(['input', 'previous_message', 'previous_step_output'])(
      `${path}: %s carries the work without the previous worker's reporting block`,
      async (name) => {
        const body = 'work done\n\n```\nHANDOFF RESULT\nnode: n1\n```';
        const brief = await briefAfter(`Use [{{${name}}}]`, body, handedOff, review);
        expect(brief).toContain('Use [work done]');
        expect(copies(brief, 'work done')).toBe(1);
        expect(brief.match(/^node: .*$/gm)).toEqual(['node: n2']);
      }
    );

    test(`${path}: a mapped input and history deliver the chosen answer once`, async () => {
      for (const source of ['steps.n1.result', 'previous_step_result']) {
        const brief = await briefAfter(
          'Use the note.',
          'chosen note',
          { nodeId: 'n1' },
          review,
          {},
          { inputMapping: { input: source } }
        );
        expect(copies(brief, 'chosen note')).toBe(1);
      }
    });

    test(`${path}: a template that never quotes the previous answer still gets it`, async () => {
      const brief = await briefAfter('Write the plan.', 'the previous answer', {}, review);
      expect(copies(brief, 'the previous answer')).toBe(1);
      expect(brief).toContain('#### Step 1: step1');
    });

    test(`${path}: an answer the template placed is not repeated`, async () => {
      const brief = await briefAfter(
        'Plan from: {{step_results[1]}}',
        'the previous answer',
        {},
        review
      );
      expect(copies(brief, 'the previous answer')).toBe(1);
      expect(brief).not.toContain('#### Step 1');
    });

    test(`${path}: an answer placed under an inputMapping name is not repeated`, async () => {
      const brief = await briefAfter(
        'Plan from: {{research}}',
        'the previous answer',
        {},
        review,
        { step1_result: 'the previous answer' },
        { inputMapping: { research: 'step1_result' } }
      );
      expect(copies(brief, 'the previous answer')).toBe(1);
      expect(brief).not.toContain('#### Step 1');
    });
  }

  test('a handed-off answer leaves its own node line behind, however far back', async () => {
    const block = '```\nHANDOFF RESULT\nnode: n1\n```';
    for (const answers of [[`first\n\n${block}`], [`first\n\n${block}`, 'second']]) {
      const brief = await briefAfter('Write the plan.', answers, handedOff);
      expect(brief).toContain('first');
      expect(brief.match(/^node: .*$/gm)).toEqual([`node: n${answers.length + 1}`]);
    }
  });

  test('a result block that is part of an answer stays in it', async () => {
    const quoted = (node: string): string =>
      `Workers close with:\n\n\`\`\`\nHANDOFF RESULT\nnode: ${node}\n\`\`\`\n\nevery time.`;
    // Never handed off, and handed off but naming a node that is not its own.
    expect(await briefAfter('Write the plan.', quoted('n1'))).toContain('node: n1');
    expect(await briefAfter('Write the plan.', quoted('step-x'), handedOff)).toContain(
      'node: step-x'
    );
  });

  test('the same words from an argument or an earlier answer do not count as placed', async () => {
    const argument = await briefAfter('Topic: {{topic}}', 'approved', {}, false, {
      topic: 'approved vendors',
    });
    expect(argument).toContain('#### Step 1: step1');

    const earlier = await briefAfter('Choose. {{step_results[1]}}', [
      'Options: Postgres, SQLite.',
      'SQLite',
    ]);
    expect(earlier).toContain('#### Step 2: step2');
  });

  test('an earlier step that gave the same answer does not count as the previous one', async () => {
    const brief = await briefAfter('Choose from: {{step_results[1]}}', ['approved', 'approved']);
    expect(brief).toContain('#### Step 2: step2');
  });

  test('an inputMapping name for an earlier step with the same answer does not count either', async () => {
    const brief = await briefAfter(
      'Choose from: {{first}}',
      ['approved', 'approved'],
      {},
      false,
      { step1_result: 'approved', step2_result: 'approved' },
      { inputMapping: { first: 'step1_result' } }
    );
    expect(brief).toContain('Choose from: approved');
    expect(brief).toContain('#### Step 2: step2');
  });

  test('a cut answer is carried whole, though the marker itself survives the cut', async () => {
    const answer = 'long '.repeat(240).trim();
    const brief = await briefAfter('Plan from: {{previous_step_output | truncate(500)}}', answer);
    expect(brief).toContain(answer);
  });

  test('an answer placed under its outputMapping name is not repeated', async () => {
    const brief = await briefAfter(
      'Plan from: {{outputs.findings}}',
      'the previous answer',
      { outputMapping: { findings: 'output' } },
      false,
      { outputs: { findings: 'the previous answer' } }
    );
    expect(copies(brief, 'the previous answer')).toBe(1);
  });

  test('a template that reshapes the answer gets the whole of it too', async () => {
    const brief = await briefAfter(
      'Plan from: {{previous_step_output | upper}}',
      'the previous answer'
    );
    expect(brief).toContain('#### Step 1: step1');
  });

  test('a placeholder standing in for an answer is not listed', async () => {
    const brief = await briefAfter(
      'Write the plan.',
      ['first', 'Step 2/3 for chain "chain-x#1" marked complete.'],
      {},
      false,
      { [UNANSWERED_STEPS]: [2] }
    );
    expect(brief).toContain('#### Step 1: step1');
    expect(brief).not.toContain('chain-x#1');
  });

  test('a short answer the template text happens to contain is still carried', async () => {
    const brief = await briefAfter('Reply yes or no.', 'no');
    expect(brief).toContain('#### Step 1: step1');
  });

  test('a withheld previous answer stays out; withheld history does not take it along', async () => {
    const withheld = await briefAfter('Write the plan.', 'the previous answer', {
      visibility: { withhold: ['previous_step_output'] },
    });
    expect(withheld).not.toContain('the previous answer');

    const historyOnly = await briefAfter('Write the plan.', 'the previous answer', {
      visibility: { withhold: ['chain_history'] },
    });
    expect(historyOnly).toContain('the previous answer');
  });

  test('S2/S4: delegated step brief carries its OWN gate text under ### Quality Gates', async () => {
    const executor = new ChainOperatorExecutor(mockLogger, prompts);
    const stepPrompts = [
      {
        stepNumber: 1,
        promptId: 'step1',
        args: {},
        metadata: { gateInstructions: 'GATE-A: check step one output' },
      },
      {
        stepNumber: 2,
        promptId: 'step2',
        args: {},
        delegated: true,
        metadata: { gateInstructions: 'GATE-B: check step two output' },
      },
    ];

    const result = await executor.renderStep({
      executionType: 'normal',
      stepPrompts,
      currentStepIndex: 1,
      chainContext: { step_results: { '1': 'step one result' } },
    });

    expect(result.content).toContain('### Quality Gates');
    expect(result.content).toContain('GATE-B: check step two output');
    expect(result.content).not.toContain('GATE-A: check step one output');
    expect(result.currentStepDelegated).toBe(true);
  });

  test('S1: brief carries prior-step history; withholding chain_history removes it and manifests it', async () => {
    const executor = new ChainOperatorExecutor(mockLogger, prompts);
    const stepPromptsBase = [
      { stepNumber: 1, promptId: 'step1', args: {} },
      { stepNumber: 2, promptId: 'step2', args: {} },
      { stepNumber: 3, promptId: 'step3', args: {}, delegated: true },
    ];
    const chainContext = {
      step_results: { '1': 'step one output content', '2': 'step two output content' },
    };

    const historyResult = await executor.renderStep({
      executionType: 'normal',
      stepPrompts: stepPromptsBase,
      currentStepIndex: 2,
      chainContext,
    });

    expect(historyResult.content).toContain('### Chain History');
    expect(historyResult.content).toContain('#### Step 1');
    expect(historyResult.content).toContain('step one output content');

    // Withhold: step 1 declares withhold chain_history — reaches step 3's render.
    const withholdSteps = [
      {
        stepNumber: 1,
        promptId: 'step1',
        args: {},
        visibility: { withhold: ['chain_history' as const] },
      },
      { stepNumber: 2, promptId: 'step2', args: {} },
      { stepNumber: 3, promptId: 'step3', args: {}, delegated: true },
    ];

    const withheldResult = await executor.renderStep({
      executionType: 'normal',
      stepPrompts: withholdSteps,
      currentStepIndex: 2,
      chainContext,
    });

    expect(withheldResult.content).not.toContain('### Chain History');
    expect(withheldResult.content).not.toContain('step one output content');
    expect(withheldResult.content).toContain(
      'CONTEXT WITHHELD (names only, values not provided): chain_history'
    );
  });

  test('S7: a next-step-delegated render flags the delegation without carrying the handoff', async () => {
    const executor = new ChainOperatorExecutor(mockLogger, prompts);
    const stepPrompts = [
      { stepNumber: 1, promptId: 'step1', args: {} },
      { stepNumber: 2, promptId: 'step2', args: {}, delegated: true },
    ];

    const result = await executor.renderStep({
      executionType: 'normal',
      stepPrompts,
      currentStepIndex: 0,
    });

    expect(result.content).not.toContain('HANDOFF INSTRUCTIONS');
    expect(result.content).not.toContain('Pass ALL content above');
    expect(result.nextStepDelegated).toBe(true);
    expect(result.currentStepDelegated).toBeUndefined();
  });

  test('S7: the delegated step itself carries exactly one HANDOFF INSTRUCTIONS block, after the brief', async () => {
    const executor = new ChainOperatorExecutor(mockLogger, prompts);
    const stepPrompts = [
      { stepNumber: 1, promptId: 'step1', args: {} },
      { stepNumber: 2, promptId: 'step2', args: {}, delegated: true },
    ];

    const result = await executor.renderStep({
      executionType: 'normal',
      stepPrompts,
      currentStepIndex: 1,
      chainContext: { step_results: { '1': 'step one result' } },
    });

    expect(result.content).toContain(BRIEF_START);
    expect(result.content).toContain(BRIEF_END);

    const handoffOccurrences = result.content.split('HANDOFF INSTRUCTIONS').length - 1;
    expect(handoffOccurrences).toBe(1);

    const briefEndIndex = result.content.indexOf(BRIEF_END);
    const handoffIndex = result.content.indexOf('HANDOFF INSTRUCTIONS');
    expect(briefEndIndex).toBeGreaterThanOrEqual(0);
    expect(handoffIndex).toBeGreaterThan(briefEndIndex);
    expect(result.currentStepDelegated).toBe(true);
  });

  // Ported from response-assembler-visibility.test.ts (P5 Tier 3.2) when the envelope's second
  // producer was retired (S7): the manifest wiring these pinned now lives in the operator's
  // brief, so the wiring proof moves to the producer that remains.
  test('P5 port: the delegated step’s own expose cancels the manifest and restores history', async () => {
    const executor = new ChainOperatorExecutor(mockLogger, prompts);
    const stepPrompts = [
      {
        stepNumber: 1,
        promptId: 'step1',
        args: {},
        visibility: { withhold: ['chain_history' as const] },
      },
      { stepNumber: 2, promptId: 'step2', args: {} },
      {
        stepNumber: 3,
        promptId: 'step3',
        args: {},
        delegated: true,
        visibility: { expose: ['chain_history' as const] },
      },
    ];

    const result = await executor.renderStep({
      executionType: 'normal',
      stepPrompts,
      currentStepIndex: 2,
      chainContext: { step_results: { '1': 'step one output content', '2': 'step two out' } },
    });

    expect(result.content).not.toContain('CONTEXT WITHHELD');
    expect(result.content).toContain('### Chain History');
    expect(result.content).toContain('step one output content');
  });

  test('P5 port: the manifest coexists with the brief’s Quality Gates section', async () => {
    const executor = new ChainOperatorExecutor(mockLogger, prompts);
    const stepPrompts = [
      {
        stepNumber: 1,
        promptId: 'step1',
        args: {},
        visibility: { withhold: ['unknowns_ledger' as const] },
      },
      {
        stepNumber: 2,
        promptId: 'step2',
        args: {},
        delegated: true,
        metadata: { gateInstructions: 'GATE-D: coexistence check' },
      },
    ];

    const result = await executor.renderStep({
      executionType: 'normal',
      stepPrompts,
      currentStepIndex: 1,
      chainContext: { step_results: { '1': 'step one result' } },
    });

    expect(result.content).toContain('### Quality Gates');
    expect(result.content).toContain('GATE-D: coexistence check');
    expect(result.content).toContain(
      'CONTEXT WITHHELD (names only, values not provided): unknowns_ledger'
    );
  });

  // S10: the gate-review render's synthetic identity (`__gate_review__`, stepNumber
  // stepPrompts.length + 1) is deliberate and pinned by gate-review-stage tests — but no
  // delegation advisory may originate here wearing those coordinates. The advisory for a
  // review response is assembler-owned (ResponseAssembler.buildHandoffSection resolves the
  // REAL delegated step from parsed steps; see response-assembler-delegation.test.ts). This
  // pins the producer boundary: the review render emits no advisory at all.
  test('S10: gate-review render emits no delegation advisory of its own', async () => {
    const executor = new ChainOperatorExecutor(mockLogger, prompts);
    const stepPrompts = [
      {
        stepNumber: 1,
        promptId: 'step1',
        args: {},
        metadata: { gateInstructions: 'GATE-A: check step one output' },
      },
      { stepNumber: 2, promptId: 'step2', args: {}, delegated: true },
    ];

    const result = await executor.renderStep({
      executionType: 'gate_review',
      stepPrompts,
      chainContext: { current_step: 1, step_results: { '1': 'step one result' } },
      review: {
        nodeId: 'n1',
        kind: 'gate',
        phase: 'awaiting-verdict',
        combinedPrompt: 'Review the output',
        gateIds: ['code-quality'],
        prompts: [],
        createdAt: Date.now(),
        attemptCount: 0,
        maxAttempts: 3,
      },
      additionalGateIds: ['code-quality'],
    });

    // Synthetic identity stays on the render result (that contract is pinned elsewhere)...
    expect(result.promptId).toBe('__gate_review__');
    expect(result.promptName).toBe('Quality Gate Validation');
    // ...but no advisory line may leave this producer carrying those coordinates.
    expect(result.content).not.toContain('⚡ Note');
    expect(result.content).not.toContain('is delegated');
    expect(result.content).not.toContain('⚡ Note');
    expect(result.content).not.toContain('is delegated');
  });

  test('a gate-review render quotes its step with the inputs that step was given', async () => {
    const reviewed: ConvertedPrompt = {
      ...prompts[1]!,
      id: 'reviewed',
      userMessageTemplate: 'Mapped [{{plan}}] previous [{{previous_step_result}}]',
    };
    const executor = new ChainOperatorExecutor(mockLogger, [...prompts, reviewed]);

    const result = await executor.renderStep({
      executionType: 'gate_review',
      stepPrompts: [
        { stepNumber: 1, promptId: 'step1', args: {}, variableName: 'Draft' },
        {
          stepNumber: 2,
          promptId: 'reviewed',
          args: {},
          inputMapping: { plan: 'steps.Draft.result' },
        },
      ],
      // The run's newest answer is the reviewed step's own.
      chainContext: {
        current_step: 2,
        previous_step_result: 'step two answer',
        step_results: { '1': 'step one answer', '2': 'step two answer' },
      },
      review: {
        nodeId: 'n2',
        kind: 'gate',
        phase: 'awaiting-verdict',
        combinedPrompt: 'Review the output',
        gateIds: ['code-quality'],
        prompts: [],
        createdAt: Date.now(),
        attemptCount: 0,
        maxAttempts: 3,
      },
      additionalGateIds: ['code-quality'],
    });

    expect(result.content).toContain('Mapped [step one answer] previous [step one answer]');
  });

  test('a gate-review render whose TARGET step is delegated carries that step’s brief', async () => {
    const executor = new ChainOperatorExecutor(mockLogger, prompts);
    const stepPrompts = [
      { stepNumber: 1, promptId: 'step1', args: {} },
      {
        stepNumber: 2,
        promptId: 'step2',
        args: {},
        delegated: true,
        metadata: { gateInstructions: 'GATE-B: check step two output' },
      },
    ];

    // Since row 2.11 a phase-guard review NAMES the step it graded, so this is the case where
    // the delegated step is the one that failed its own guards — its worker's reply came back
    // without a required section. `current_step` agrees here, which is what makes this the
    // reviewed-step-is-the-standing-step shape rather than the split one.
    const result = await executor.renderStep({
      executionType: 'gate_review',
      stepPrompts,
      chainContext: { current_step: 2, step_results: { '1': 'step one result' } },
      review: {
        nodeId: 'n2',
        kind: 'structural',
        phase: 'awaiting-verdict',
        combinedPrompt: 'Review the output',
        gateIds: ['__phase_guard__'],
        prompts: [],
        createdAt: Date.now(),
        attemptCount: 0,
        maxAttempts: 3,
        metadata: { source: 'phase-guard-verification', stepNumber: 2, nodeId: 'n2' },
      },
      additionalGateIds: ['__phase_guard__'],
    });

    expect(result.content).toContain(BRIEF_START);
    expect(result.content).toContain('HANDOFF RESULT');
    expect(result.content).toContain('node: n2');
    expect(result.content).toContain('run_in_background: false');
    // The reviewed step's task is INSIDE the brief — it is what the worker is being handed.
    const briefBody = result.content.slice(
      result.content.indexOf(BRIEF_START),
      result.content.indexOf(BRIEF_END)
    );
    expect(briefBody).toContain('Original Task Instructions');
    expect(briefBody).toContain('GATE-B: check step two output');
  });

  test('a gate-review RETRY of the same delegated step renders no brief', async () => {
    const executor = new ChainOperatorExecutor(mockLogger, prompts);
    const stepPrompts = [
      { stepNumber: 1, promptId: 'step1', args: {} },
      { stepNumber: 2, promptId: 'step2', args: {}, delegated: true },
    ];

    const result = await executor.renderStep({
      executionType: 'gate_review',
      stepPrompts,
      chainContext: { current_step: 2, step_results: { '1': 'step one result' } },
      review: {
        nodeId: 'n2',
        kind: 'structural',
        phase: 'awaiting-verdict',
        combinedPrompt: 'Review the output',
        gateIds: ['__phase_guard__'],
        prompts: [],
        createdAt: Date.now(),
        // attemptCount > 0 abbreviates the task body to "review the original task above", so a
        // brief here would hand the worker a task the retry is not asking anyone to redo.
        attemptCount: 1,
        maxAttempts: 3,
        metadata: { source: 'phase-guard-verification', stepNumber: 2, nodeId: 'n2' },
      },
      additionalGateIds: ['__phase_guard__'],
    });

    expect(result.content).not.toContain(BRIEF_START);
    expect(result.content).not.toContain('HANDOFF RESULT');
  });

  test('R-2: result contract labels the worker verdict PROPOSED', async () => {
    const executor = new ChainOperatorExecutor(mockLogger, prompts);
    const stepPrompts = [
      { stepNumber: 1, promptId: 'step1', args: {} },
      {
        stepNumber: 2,
        promptId: 'step2',
        args: {},
        delegated: true,
        metadata: { gateInstructions: 'GATE-C: verify correctness' },
      },
    ];

    const result = await executor.renderStep({
      executionType: 'normal',
      stepPrompts,
      currentStepIndex: 1,
      chainContext: { step_results: { '1': 'step one result' } },
    });

    const briefStart = result.content.indexOf(BRIEF_START);
    const briefEnd = result.content.indexOf(BRIEF_END);
    const briefBody = result.content.slice(briefStart, briefEnd);

    expect(briefBody).toContain('Proposed Gate Review');
  });
});
