// @lifecycle test - A saved result's notice and its `Next:` line ask for the same call.
import { describe, expect, test } from '@jest/globals';

import {
  resolveHandoff,
  resolveSavedResultStanding,
  savedResultNext,
  savedResultNotice,
} from '../../../src/engine/execution/delegation/saved-result.js';

import type { SavedResultStanding } from '../../../src/engine/execution/delegation/saved-result.js';

const facts = {
  nodeId: 'n2',
  pendingCheck: undefined,
  sectionsMissing: false,
  reviewFailed: false,
};
const check = (nodeId: string | undefined, attemptCount: number) => ({
  nodeId,
  attemptCount,
  maxAttempts: 2,
});

describe('where a saved result stands', () => {
  test.each<
    [string, Partial<Parameters<typeof resolveSavedResultStanding>[0]>, SavedResultStanding]
  >([
    ['nothing else is owed', {}, 'unjudged'],
    ['its check failed', { pendingCheck: check('n2', 1) }, 'check-failed'],
    ['its check has no attempts left', { pendingCheck: check('n2', 2) }, 'check-spent'],
    ['the check waits for an answer', { pendingCheck: check(undefined, 0) }, 'unjudged'],
    ['the check holds another step', { pendingCheck: check('n1', 2) }, 'unjudged'],
    ['sections are missing', { sectionsMissing: true, reviewFailed: true }, 'sections-missing'],
    ['a review failed', { reviewFailed: true }, 'review-failed'],
    [
      'a failed check comes before the rest',
      { pendingCheck: check('n2', 1), sectionsMissing: true, reviewFailed: true },
      'check-failed',
    ],
  ])('%s', (_, given, standing) => {
    expect(resolveSavedResultStanding({ ...facts, ...given })).toBe(standing);
  });

  test.each<[SavedResultStanding, boolean, boolean]>([
    ['check-failed', true, false],
    ['check-spent', false, true],
    ['sections-missing', true, false],
    ['review-failed', true, false],
    ['unjudged', false, false],
  ])('%s: the notice and the Next line agree', (standing, asksResult, asksAction) => {
    const notice = savedResultNotice({ nodeId: 'n2', stepNumber: 2 }, standing);
    const next = savedResultNext(standing, 'chain-x#1');
    expect(notice).toContain('Do not hand the step off again');
    for (const text of [notice, next]) {
      expect(text.includes('user_response')).toBe(asksResult);
      expect(text.includes('gate_action="retry"')).toBe(asksAction);
    }
    expect(notice.includes('node: n2')).toBe(asksResult);
  });
});

describe('what a render says about its handoff', () => {
  const step = { delegated: true, nodeId: 'n2', stepNumber: 2 };
  const saved = {
    answered: true,
    pendingCheck: undefined,
    sectionsMissing: false,
    reviewFailed: false,
    reviewExhausted: false,
  };

  test.each<
    [
      string,
      Parameters<typeof resolveHandoff>[0],
      Partial<typeof saved>,
      boolean,
      SavedResultStanding | undefined,
      boolean,
    ]
  >([
    ['no step', undefined, {}, false, undefined, false],
    ['a step the client answers', { stepNumber: 2 }, {}, false, undefined, false],
    ['no answer yet', step, { answered: false }, true, undefined, false],
    [
      'no answer, failed review',
      step,
      { answered: false, reviewFailed: true },
      false,
      undefined,
      false,
    ],
    ['a saved answer', step, {}, false, 'unjudged', true],
    ['an exhausted review', step, { reviewExhausted: true }, false, undefined, false],
    ['a detached step', { ...step, await: 'run' }, {}, false, undefined, true],
  ])('%s', (_, given, facts, workerOwed, savedResult, says) => {
    const handoff = resolveHandoff(given, { ...saved, ...facts });
    expect(handoff.workerOwed).toBe(workerOwed);
    expect(handoff.report.savedResult).toBe(savedResult);
    expect(handoff.notice !== '').toBe(says);
  });
});
