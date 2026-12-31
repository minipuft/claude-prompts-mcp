// @lifecycle test - A run's planned, inserted, skipped and remainder counts, with and without the steps a replace removed.
import { describe, expect, test } from '@jest/globals';

import {
  countInsertedSteps,
  countPlannedSteps,
  countRemainders,
  countSkippedSteps,
} from '../../../../src/shared/utils/run-plan-tally.js';

import type { ChainNode } from '../../../../src/shared/types/chain-execution.js';
import type { StepReplacement } from '../../../../src/shared/types/chain-session.js';

const node = (
  id: string,
  origin: 'planned' | 'inserted' | 'remainder',
  originUnknownId?: string
): ChainNode => ({
  id,
  promptId: 'p',
  stepName: id,
  origin,
  ...(originUnknownId === undefined ? {} : { originUnknownId }),
});

describe('run plan tally', () => {
  const nodes = [
    node('a', 'planned'),
    node('inv-u1', 'inserted', 'u1'),
    node('r1', 'remainder', 'u3'),
    node('r2', 'remainder', 'u3'),
  ];
  const replacements: StepReplacement[] = [
    {
      removed: ['b', 'inv-u2', 'q'],
      added: ['r1', 'r2'],
      steps: [
        { id: 'b', promptId: 'p', stepNumber: 3, origin: 'planned', skipped: true },
        {
          id: 'inv-u2',
          promptId: 'p',
          stepNumber: 4,
          origin: 'inserted',
          originUnknownId: 'u2',
        },
        { id: 'q', promptId: 'p', stepNumber: 5, origin: 'remainder', originUnknownId: 'u0' },
      ],
    },
  ];

  test('counts what is in the plan', () => {
    expect(countPlannedSteps(nodes)).toBe(4);
    expect(countInsertedSteps(nodes)).toBe(1);
    expect(countRemainders(nodes)).toBe(1);
    expect(countSkippedSteps(nodes, (id) => id === 'a')).toBe(1);
  });

  test('and what a replace took out of it', () => {
    expect(countPlannedSteps(nodes, replacements)).toBe(7);
    expect(countInsertedSteps(nodes, replacements)).toBe(2);
    expect(countRemainders(nodes, replacements)).toBe(2);
    expect(countSkippedSteps(nodes, (id) => id === 'a', replacements)).toBe(4);
  });

  test('a run stored before each removed step was described still counts them by id', () => {
    const stored: StepReplacement[] = [{ removed: ['b', 'inv-u2'], added: ['r1'] }];
    expect(countPlannedSteps(nodes, stored)).toBe(6);
    expect(countSkippedSteps(nodes, () => false, stored)).toBe(2);
    // Nothing says which of them was inserted.
    expect(countInsertedSteps(nodes, stored)).toBe(1);
  });
});
