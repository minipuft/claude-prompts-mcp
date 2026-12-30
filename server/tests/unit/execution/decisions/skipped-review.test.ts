// @lifecycle test - When a review skipped before its step's shell check stays skipped.
import { describe, expect, test } from '@jest/globals';

import { reviewSkippedForSavedAnswer } from '../../../../src/engine/execution/pipeline/decisions/gates/skipped-review.js';

const skipped = { heldAdvance: { nodeId: 'n1', reason: 'gate-skip' as const } };

describe('reviewSkippedForSavedAnswer', () => {
  test.each([
    { name: 'the check is skipped too', check: skipped, call: {}, expected: true },
    { name: 'the answer is blank', check: skipped, call: { user_response: ' ' }, expected: true },
    { name: 'a new answer arrives', check: skipped, call: { user_response: 'B' }, expected: false },
    {
      name: 'a verdict arrives',
      check: skipped,
      call: { gate_verdict: { overall: 'PASS' } },
      expected: false,
    },
    {
      name: 'the review passed instead',
      check: { heldAdvance: { nodeId: 'n1', reason: 'gate-pass' as const } },
      call: {},
      expected: false,
    },
    {
      name: 'another step was skipped',
      check: { heldAdvance: { nodeId: 'n2', reason: 'gate-skip' as const } },
      call: {},
      expected: false,
    },
    { name: 'no check holds the step', check: undefined, call: {}, expected: false },
  ])('$name: $expected', ({ check, call, expected }) => {
    expect(reviewSkippedForSavedAnswer(check, 'n1', call)).toBe(expected);
  });
});
