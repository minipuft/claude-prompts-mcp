// @lifecycle test - What a saved step owes, for replies that name it without showing it.
import { describe, expect, test } from '@jest/globals';

import {
  collectRunHolds,
  describeSavedStep,
  isSavedAnswerOwedVerdict,
  readSavedStep,
} from '../../../../../src/engine/execution/pipeline/decisions/gates/saved-step.js';
import {
  describeGatelessStep,
  describeLoneVerdictRefusal,
  describeMissingReview,
} from '../../../../../src/engine/gates/services/gate-review-refusal.js';

import type { SavedRun } from '../../../../../src/engine/execution/pipeline/decisions/gates/saved-step.js';
import type { GateReview } from '../../../../../src/shared/types/chain-execution.js';
import type { ChainSession } from '../../../../../src/shared/types/chain-session.js';

const NODES = ['n1', 'n2', 'n3'].map((id) => ({ id, promptId: id, stepName: id }));
const review = (extra: Partial<GateReview> = {}): GateReview =>
  ({
    ...{ nodeId: 'n2', kind: 'gate', phase: 'awaiting-verdict', gateIds: ['g'], prompts: [] },
    ...{ createdAt: 1, attemptCount: 0, maxAttempts: 2, combinedPrompt: '' },
    ...extra,
  }) as GateReview;
const check = (attemptCount: number) => ({ nodeId: 'n2', attemptCount, maxAttempts: 2 });
/** A run standing on step 2. */
const run = (facts: {
  answered?: boolean;
  review?: GateReview;
  check?: ReturnType<typeof check>;
  delegated?: boolean;
}): SavedRun & ChainSession =>
  ({
    state: {
      currentNodeId: 'n2',
      nodes: NODES,
      stepStates: new Map(
        facts.answered === true ? [['n2', { state: 'completed', isPlaceholder: false }]] : []
      ),
    },
    reviews: facts.review === undefined ? {} : { n2: facts.review },
    ...(facts.check !== undefined ? { pendingShellVerification: facts.check } : {}),
    blueprint: { parsedCommand: { steps: [{}, { nodeId: 'n2', delegated: facts.delegated }, {}] } },
  }) as never;

const ANSWER = 'its answer as `user_response`';
const CORRECTED = 'the whole corrected answer as `user_response`';
const ALONE = ', with no `gate_verdict`';
const JOINED = ', with your `gate_verdict` on it in the same call';
const MOVES = '`gate_action:"retry"` or `gate_action:"skip"`';

describe('what a saved step owes, and the one call that answers it', () => {
  test.each<[string, Parameters<typeof run>[0], string, string]>([
    [
      'no answer, no review yet',
      {},
      'answer-due',
      `${ANSWER}, with your \`gate_verdict\` on it if`,
    ],
    ['no answer, review open', { review: review() }, 'answer-due', `${ANSWER}${JOINED}`],
    ['answer waiting', { answered: true, review: review() }, 'unjudged', 'your `gate_verdict` on'],
    ['a failed check', { check: check(1), review: review() }, 'check-failed', CORRECTED + ALONE],
    ['a used-up check', { check: check(2), review: review() }, 'check-spent', MOVES],
    [
      'a failed result to replace',
      { answered: true, review: review({ attemptCount: 1, phase: 'awaiting-replacement' }) },
      'correction-due',
      CORRECTED + JOINED,
    ],
  ])('%s', (_, facts, standing, call) => {
    const step = readSavedStep(run(facts), 'n2');
    expect(step).toMatchObject({ nodeId: 'n2', stepNumber: 2, standing, reviewSpent: false });
    expect(step.call.startsWith(call)).toBe(true);
    expect(isSavedAnswerOwedVerdict(step)).toBe(standing === 'unjudged');
  });

  test('a review with no attempts left comes before a failed check with attempts left', () => {
    const spent = review({ attemptCount: 2, phase: 'exhausted' });
    const step = readSavedStep(run({ check: check(1), review: spent }), 'n2');
    expect(step.call).toBe(MOVES);
    expect(describeSavedStep(step)).toBe('its gate review has no attempts left');
  });

  test("a handed-off step's answer is asked for with the worker's block; a check on it too", () => {
    const block = 'ending with its `HANDOFF RESULT` block (`node: n2`)';
    expect(readSavedStep(run({ delegated: true }), 'n2').call).toContain(block);
    expect(readSavedStep(run({ delegated: true, check: check(1) }), 'n2').call).toContain(block);
    expect(readSavedStep(run({ check: check(1) }), 'n2').call).not.toContain('HANDOFF');
  });

  test('a step held by its review and its check is one hold with one call', () => {
    const holds = collectRunHolds(run({ check: check(1), review: review() }));
    expect(holds).toHaveLength(1);
    expect(holds[0]).toMatchObject({ stepNumber: 2, review: 'gate', shellCheck: true });
    expect(holds[0]!.call).toBe(CORRECTED + ALONE);
    // A detached review has its own line, and a check that names no step holds none (P6.27).
    const other = { ...run({ review: review({ kind: 'detached' }) }) };
    expect(collectRunHolds({ ...other, pendingShellVerification: {} as never })).toEqual([]);
  });
});

describe('a refused verdict names the call the step takes', () => {
  const none = { kind: 'refuse', reason: 'no-review' } as never;

  test('over a failed check, both refusals name its call; with none, the step is to be answered', () => {
    for (const [attempts, call] of [
      [1, CORRECTED + ALONE],
      [2, MOVES],
    ] as const) {
      const held = run({ check: check(attempts) });
      for (const text of [
        describeMissingReview(none, undefined, held),
        describeGatelessStep(held, 2),
      ]) {
        expect(text).toContain(`Send ${call}. Nothing was recorded.`);
        expect(text).not.toContain('answer step 2 first');
        expect(text).not.toContain('send its output');
      }
    }
    expect(describeMissingReview(none, undefined, run({}))).toContain('answer step 2 first');
    expect(describeGatelessStep(run({}), 2)).toContain('send its output as user_response');
  });

  test('a verdict sent alone is told of the missing answer or the failed check first', () => {
    const refuse = (facts: Parameters<typeof run>[0], due?: string) =>
      describeLoneVerdictRefusal('the refusal', run(facts), undefined, due);
    expect(refuse({ review: review() }, 'n2')).toContain('Step 2 has no answer yet');
    expect(refuse({ review: review(), check: check(2) })).toContain(`Send ${MOVES}.`);
    expect(refuse({ review: review(), answered: true })).toBe('the refusal');
    const spent = review({ attemptCount: 2, phase: 'exhausted' });
    expect(refuse({ review: spent, check: check(1) }, 'n2')).toBe('the refusal');
  });
});
