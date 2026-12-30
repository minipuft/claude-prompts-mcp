// @lifecycle canonical - The notice a reply carries for each typed shell check the run lost.
import { describe, expect, test } from '@jest/globals';

import {
  replacedCheckNotices,
  skippedCheckNotices,
} from '../../../../src/engine/gates/shell/index.js';

const check = (gateId: string, command: string, nodeIds: string[]) => ({
  gateId,
  shellVerify: { command },
  nodeIds,
});

describe('notices for shell checks the run will not run', () => {
  const gates = [check('a', 'true a', ['n2']), check('b', 'true b', ['n3'])];

  test('a replace with fewer new steps than checks names each check left without a step', () => {
    expect(replacedCheckNotices(gates, [{ removed: ['n2', 'n3'], added: ['x'] }])).toEqual([
      'Check dropped: `true a` was typed on a step you replaced, and the new steps leave no step for it. It will not run.',
    ]);
  });

  test('a replace that keeps every check, or no replace, says nothing', () => {
    expect(replacedCheckNotices(gates, [{ removed: ['n2'], added: ['x'] }])).toEqual([]);
    expect(replacedCheckNotices(gates, undefined)).toEqual([]);
  });

  test('a skipped step names its check, and a step without one says nothing', () => {
    expect(skippedCheckNotices(gates, undefined, 'n3')).toEqual([
      'Check dropped: `true b` was the check for step `n3`, which is now skipped as not needed. It will not run on that step.',
    ]);
    expect(skippedCheckNotices(gates, undefined, 'n1')).toEqual([]);
    expect(skippedCheckNotices(undefined, undefined, 'n1')).toEqual([]);
  });
});
