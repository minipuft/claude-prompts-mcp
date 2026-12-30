// @lifecycle test - Which steps a typed shell check grades after `replace` remainders.
import { describe, expect, test } from '@jest/globals';

import {
  shellCheckOfSkipped,
  shellChecksInForce,
  shellChecksJustDropped,
  type StepShellCheck,
} from '../../../../src/engine/gates/shell/step-shell-check.js';

const check = (gateId: string, ...nodeIds: string[]): StepShellCheck => ({
  gateId,
  shellVerify: { command: `run ${gateId}` },
  nodeIds,
});
const steps = (checks: readonly StepShellCheck[]) =>
  Object.fromEntries(checks.map(({ gateId, nodeIds }) => [gateId, nodeIds]));

describe('checks of replaced steps', () => {
  test.each([
    {
      name: 'one check goes to the last new step, wherever its own step stood',
      typed: [check('a', 'n2')],
      replacements: [{ removed: ['n2', 'n3'], added: ['x', 'y'] }],
      expected: { a: ['y'] },
    },
    {
      name: 'several keep their order, counted from the end',
      typed: [check('a', 'n2'), check('b', 'n3')],
      replacements: [{ removed: ['n2', 'n3'], added: ['x', 'y', 'z'] }],
      expected: { a: ['y'], b: ['z'] },
    },
    {
      name: 'a check on a kept step stays there',
      typed: [check('a', 'n1')],
      replacements: [{ removed: ['n2'], added: ['x'] }],
      expected: { a: ['n1'] },
    },
    {
      name: 'a check on every step of a chain prompt keeps its earlier steps',
      typed: [check('a', 'n1', 'n2', 'n3')],
      replacements: [{ removed: ['n2', 'n3'], added: ['x', 'y'] }],
      expected: { a: ['n1', 'y'] },
    },
    {
      name: 'a second replacement moves it again',
      typed: [check('a', 'n2')],
      replacements: [
        { removed: ['n2'], added: ['x', 'y'] },
        { removed: ['y'], added: ['z'] },
      ],
      expected: { a: ['z'] },
    },
    {
      name: 'a new step that reuses the removed id is a new step',
      typed: [check('a', 'n2')],
      replacements: [{ removed: ['n2'], added: ['n2', 'x'] }],
      expected: { a: ['x'] },
    },
  ])('$name', ({ typed, replacements, expected }) => {
    expect(steps(shellChecksInForce(typed, replacements))).toEqual(expected);
    expect(shellChecksJustDropped(typed, replacements)).toEqual([]);
  });

  test('with fewer new steps than checks the earliest is dropped, and named once', () => {
    const typed = [check('a', 'n2'), check('b', 'n3')];
    const first = { removed: ['n2', 'n3'], added: ['x'] };
    expect(steps(shellChecksInForce(typed, [first]))).toEqual({ a: [], b: ['x'] });
    expect(shellChecksJustDropped(typed, [first]).map(({ gateId }) => gateId)).toEqual(['a']);
    const second = { removed: ['x'], added: ['y'] };
    expect(shellChecksJustDropped(typed, [first, second])).toEqual([]);
  });

  test('a skipped step loses the check it holds now, not the one it was typed with', () => {
    const typed = [check('a', 'n2')];
    const moved = [{ removed: ['n2'], added: ['x'] }];
    expect(shellCheckOfSkipped(typed, undefined, 'n2')?.gateId).toBe('a');
    expect(shellCheckOfSkipped(typed, moved, 'x')?.gateId).toBe('a');
    expect(shellCheckOfSkipped(typed, moved, 'n3')).toBeUndefined();
  });

  test('a check stored with no steps grades every step, replaced or not', () => {
    const legacy: StepShellCheck = { gateId: 'a', shellVerify: { command: 'run a' } };
    expect(shellChecksInForce([legacy], [{ removed: ['n2'], added: ['x'] }])).toEqual([legacy]);
    expect(shellCheckOfSkipped([legacy], undefined, 'n2')).toBeUndefined();
  });
});
