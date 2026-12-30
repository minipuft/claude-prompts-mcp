// @lifecycle test - A saved result's notice and its `Next:` line ask for the same call.
import { describe, expect, test } from '@jest/globals';

import {
  resolveHandoff,
  resolveSavedResultStanding,
  savedResultNext,
  savedResultNotice,
} from '../../../src/engine/execution/delegation/saved-result.js';

import type {
  OpenReviewFacts,
  SavedResultStanding,
} from '../../../src/engine/execution/delegation/saved-result.js';

const open: OpenReviewFacts = {
  exhausted: false,
  attempted: false,
  answerDue: false,
  oneAtATime: false,
  checkFailing: false,
  sectionsMissing: false,
};
const check = (nodeId: string | undefined, attemptCount: number) => ({
  nodeId,
  attemptCount,
  maxAttempts: 2,
});

describe('where a saved result stands', () => {
  test.each<[string, Partial<OpenReviewFacts> | undefined, SavedResultStanding]>([
    ['no review is open', undefined, 'unjudged'],
    ['its first review', {}, 'unjudged'],
    [
      'a review was failed and holds no new answer',
      { attempted: true, answerDue: true },
      'correction-due',
    ],
    ['a correction was sent after the FAIL', { attempted: true }, 'review-open'],
    ['the same, for a judged step', { attempted: true, oneAtATime: true }, 'unjudged'],
    ['its check gate fails', { checkFailing: true }, 'review-open'],
    ['sections are missing', { sectionsMissing: true }, 'sections-missing'],
    [
      'sections are still missing after an attempt',
      { attempted: true, sectionsMissing: true },
      'sections-missing',
    ],
    [
      'sections were missing, then failed',
      { attempted: true, answerDue: true, sectionsMissing: true },
      'sections-missing',
    ],
  ])('%s', (_, review, standing) => {
    const facts = review === undefined ? undefined : { ...open, ...review };
    expect(
      resolveSavedResultStanding({ nodeId: 'n2', pendingCheck: undefined, review: facts })
    ).toBe(standing);
  });

  test.each<[string, ReturnType<typeof check>, SavedResultStanding]>([
    ['its check failed', check('n2', 1), 'check-failed'],
    ['its check has no attempts left', check('n2', 2), 'check-spent'],
    ['the check waits for an answer', check(undefined, 0), 'sections-missing'],
    ['the check holds another step', check('n1', 2), 'sections-missing'],
  ])('%s, before anything the review says', (_, pendingCheck, standing) => {
    const review = { ...open, attempted: true, answerDue: true, sectionsMissing: true };
    expect(resolveSavedResultStanding({ nodeId: 'n2', pendingCheck, review })).toBe(standing);
  });

  test.each<[SavedResultStanding, boolean, boolean, boolean]>([
    ['check-failed', true, false, false],
    ['check-spent', false, false, true],
    ['correction-due', true, true, false],
    ['sections-missing', true, true, false],
    ['review-open', true, true, false],
    ['unjudged', false, true, false],
  ])('%s: the notice and the Next line agree', (standing, result, verdict, action) => {
    const step = { nodeId: 'n2', stepNumber: 2 };
    const notice = savedResultNotice(step, standing);
    const next = savedResultNext(standing, 'chain-x#1', '{"overall": "PASS|FAIL"}');
    expect(notice).toContain('Do not hand the step off again');
    for (const text of [notice, next]) {
      expect(text.includes('user_response')).toBe(result);
      expect(text.includes('gate_action="retry"')).toBe(action);
    }
    expect(next.includes('gate_verdict')).toBe(verdict);
    // A result asked for along with its verdict goes in one call.
    expect(notice.includes('gate_verdict on it in the same call')).toBe(result && verdict);
    expect(notice.includes('node: n2')).toBe(result);
  });

  test.each<[SavedResultStanding, boolean]>([
    ['correction-due', true],
    ['sections-missing', true],
    ['unjudged', false],
  ])('%s: a judged step is never asked for both on one call', (standing, result) => {
    const notice = savedResultNotice({ nodeId: 'n2', stepNumber: 2 }, standing, true);
    expect(notice.includes('user_response')).toBe(result);
    expect(notice).not.toContain('in the same call');
  });
});

describe('what a render says about its handoff', () => {
  const step = { delegated: true, nodeId: 'n2', stepNumber: 2 };
  type Row = [
    string,
    Parameters<typeof resolveHandoff>[0],
    boolean,
    Partial<OpenReviewFacts>,
    boolean,
    SavedResultStanding | undefined,
    boolean,
  ];

  test.each<Row>([
    ['no step', undefined, true, {}, false, undefined, false],
    ['a step the client answers', { stepNumber: 2 }, true, {}, false, undefined, false],
    ['no answer yet', step, false, {}, true, undefined, false],
    ['no answer, failed review', step, false, { attempted: true }, false, undefined, false],
    ['a saved answer', step, true, {}, false, 'unjudged', true],
    ['an exhausted review', step, true, { exhausted: true }, false, undefined, false],
    ['a detached step', { ...step, await: 'run' }, true, {}, false, undefined, true],
  ])('%s', (_, given, answered, review, workerOwed, savedResult, says) => {
    const handoff = resolveHandoff(given, {
      answered,
      pendingCheck: undefined,
      review: { ...open, ...review },
    });
    expect(handoff.workerOwed).toBe(workerOwed);
    expect(handoff.savedResult).toBe(savedResult);
    expect(handoff.notice !== '').toBe(says);
  });
});
