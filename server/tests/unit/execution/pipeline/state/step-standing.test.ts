// @lifecycle test - Where a held step stands, and that every place naming its next call agrees.
import { describe, expect, test } from '@jest/globals';

import {
  resolveHandoff,
  savedResultNotice,
} from '../../../../../src/engine/execution/delegation/saved-result.js';
import { renderReviewForm } from '../../../../../src/engine/execution/formatting/held-step-call.js';
import {
  failedCheckNotice,
  isHeldByCheck,
  nextCallLine,
  resolveStepStanding,
} from '../../../../../src/engine/execution/pipeline/decisions/gates/step-standing.js';

import type {
  OpenReviewFacts,
  StepStanding,
} from '../../../../../src/engine/execution/pipeline/decisions/gates/step-standing.js';

const open: OpenReviewFacts = {
  exhausted: false,
  attempted: false,
  answerDue: false,
  oneAtATime: false,
  sectionsMissing: false,
};
const check = (nodeId: string | undefined, attemptCount: number) => ({
  nodeId,
  attemptCount,
  maxAttempts: 2,
});
const FORM = '{"overall": "PASS|FAIL"}';
const SLOTS = { new: '<your step output>', corrected: '<the whole corrected answer>' };

describe('where a held step stands', () => {
  test.each<[string, Partial<OpenReviewFacts> | undefined, StepStanding]>([
    ['no review is open', undefined, 'unjudged'],
    ['its first review', {}, 'unjudged'],
    ['a failed review with no new answer', { attempted: true, answerDue: true }, 'correction-due'],
    ['a correction sent after the FAIL', { attempted: true }, 'review-open'],
    ['the same, for a judged step', { attempted: true, oneAtATime: true }, 'unjudged'],
    ['a check gate fails', { answerDue: true }, 'correction-due'],
    ['sections are missing', { sectionsMissing: true }, 'sections-missing'],
    [
      'sections were missing, then failed',
      { attempted: true, answerDue: true, sectionsMissing: true },
      'sections-missing',
    ],
  ])('%s', (_, facts, standing) => {
    const review = facts === undefined ? undefined : { ...open, ...facts };
    const read = (answered: boolean) =>
      resolveStepStanding({ nodeId: 'n2', answered, pendingCheck: undefined, review });
    expect(read(true)).toBe(standing);
    // Only a graded answer lacks sections, so that finding outlasts an unlisted answer.
    expect(read(false)).toBe(facts?.sectionsMissing === true ? 'sections-missing' : 'answer-due');
  });

  test.each<[string, ReturnType<typeof check>, StepStanding]>([
    ['its check failed', check('n2', 1), 'check-failed'],
    ['its check has no attempts left', check('n2', 2), 'check-spent'],
    ['the check waits for an answer', check(undefined, 0), 'sections-missing'],
    ['the check holds another step', check('n1', 2), 'sections-missing'],
  ])('%s, before anything the review says', (_, pendingCheck, standing) => {
    const review = { ...open, attempted: true, answerDue: true, sectionsMissing: true };
    expect(resolveStepStanding({ nodeId: 'n2', answered: true, pendingCheck, review })).toBe(
      standing
    );
  });
});

describe('every place that names the next call asks for the same fields', () => {
  // [standing, takes an answer, takes a verdict, takes a gate_action]
  test.each<[StepStanding, boolean, boolean, boolean]>([
    ['answer-due', true, true, false],
    ['check-failed', true, false, false],
    ['check-spent', false, false, true],
    ['correction-due', true, true, false],
    ['sections-missing', true, true, false],
    ['review-open', false, true, false],
    ['unjudged', false, true, false],
  ])('%s', (standing, answer, verdict, action) => {
    const next = nextCallLine(standing, 'chain-x#1', FORM, SLOTS);
    const asked = next.replace(/ \(to replace the saved answer.*$/, '');
    expect(asked.includes('user_response=')).toBe(answer);
    expect(asked.includes('gate_verdict=')).toBe(verdict);
    expect(asked.includes('gate_action=')).toBe(action);
    expect(next !== asked).toBe(standing === 'review-open');

    if (isHeldByCheck(standing)) {
      const notice = failedCheckNotice(2, standing);
      expect(notice.includes('user_response')).toBe(answer);
      expect(notice.includes('gate_action="retry"')).toBe(action);
      return;
    }
    expect(failedCheckNotice(2, standing)).toBe('');
    const form = renderReviewForm(
      { template: FORM, gates: [], reminderGuide: '' },
      {
        chainId: 'chain-x#1',
        standing,
        workerToken: undefined,
        sentPass: false,
      }
    );
    const fence = /```\n([^]*?)\n```/.exec(form)?.[1] ?? '';
    expect(fence.includes('user_response=')).toBe(answer);
    expect(fence.includes('gate_verdict=')).toBe(verdict);
  });

  test.each<[Exclude<StepStanding, 'answer-due'>, boolean, boolean]>([
    ['check-failed', true, false],
    ['check-spent', false, true],
    ['correction-due', true, false],
    ['sections-missing', true, false],
    ['review-open', true, false],
    ['unjudged', false, false],
  ])('%s: a handed-off step says the same of its saved result', (standing, result, action) => {
    const step = { nodeId: 'n2', stepNumber: 2 };
    const notice = savedResultNotice(step, standing);
    expect(notice).toContain('Do not hand the step off again');
    expect(notice.includes('user_response')).toBe(result);
    expect(notice.includes('gate_action="retry"')).toBe(action);
    // A result that is asked for always names the block the worker has to end on.
    expect(notice.includes('node: n2')).toBe(result);
    expect(notice.includes('in the same call')).toBe(result && standing !== 'check-failed');
    // A step whose review takes one thing at a time is never asked for both on one call.
    expect(savedResultNotice(step, 'correction-due', true)).not.toContain('in the same call');
  });
});

describe('what a render says about its handoff', () => {
  const step = { delegated: true, nodeId: 'n2', stepNumber: 2 };

  test.each<
    [
      string,
      Parameters<typeof resolveHandoff>[0],
      StepStanding,
      Partial<OpenReviewFacts>,
      boolean,
      boolean,
    ]
  >([
    ['no step', undefined, 'unjudged', {}, false, false],
    ['a step the client answers', { stepNumber: 2 }, 'unjudged', {}, false, false],
    ['the same, its check failed', { stepNumber: 2 }, 'check-failed', {}, false, true],
    ['no answer yet', step, 'answer-due', {}, true, false],
    ['no answer, failed review', step, 'answer-due', { attempted: true }, false, false],
    ['a saved answer', step, 'unjudged', {}, false, true],
    ['an exhausted review', step, 'unjudged', { exhausted: true }, false, false],
  ])('%s', (_, given, standing, review, workerOwed, says) => {
    const handoff = resolveHandoff(given, standing, { ...open, ...review });
    expect(handoff.workerOwed).toBe(workerOwed);
    expect(handoff.notice !== '').toBe(says);
  });
});
