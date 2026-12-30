// @lifecycle test - Which gates the steps a remainder adds take from the run they join.
import { describe, expect, test } from '@jest/globals';

import { withRunGates } from '../../../../src/engine/gates/services/replaced-step-gates.js';

import type { ChainSession } from '../../../../src/shared/types/chain-session.js';

/** A run standing on `n1`: planned steps with their typed gates, and the gates on added nodes. */
const run = (
  steps: Record<string, string[]>,
  everyStep: string[] = [],
  onNode: Record<string, string[]> = {}
) =>
  ({
    state: {
      currentNodeId: 'n1',
      nodes: [...Object.keys(steps), ...Object.keys(onNode)].map((id) => ({
        id,
        ...(id in onNode ? { inlineGateIds: onNode[id] } : {}),
      })),
    },
    blueprint: {
      parsedCommand: {
        steps: Object.entries(steps).map(([nodeId, inlineGateIds], index) => ({
          stepNumber: index + 1,
          nodeId,
          inlineGateIds,
        })),
      },
      executionPlan: { requestedGates: everyStep },
    },
  }) as unknown as ChainSession;

const added = (...own: Array<string[] | undefined>) =>
  own.map((inlineGateIds, index) => ({
    promptId: 'p',
    stepName: `new ${index + 1}`,
    ...(inlineGateIds === undefined ? {} : { inlineGateIds }),
  }));

describe('withRunGates', () => {
  test.each([
    {
      name: 'one gated step passes its gates to the last new step',
      session: run({ n1: [], n2: ['a', 'b'], n3: [] }),
      nodes: added(undefined, undefined),
      expected: [undefined, ['a', 'b']],
    },
    {
      name: 'several gated steps keep their order, counted from the end',
      session: run({ n1: [], n2: ['a'], n3: ['b'] }),
      nodes: added(undefined, undefined, undefined),
      expected: [undefined, ['a'], ['b']],
    },
    {
      name: 'with too few new steps the first takes the rest',
      session: run({ n1: [], n2: ['a'], n3: ['b'], n4: ['c'] }),
      nodes: added(undefined, undefined),
      expected: [['a', 'b'], ['c']],
    },
    {
      name: "a step's own gates come first, and a gate is listed once",
      session: run({ n1: [], n2: ['a', 'own'] }),
      nodes: added(['own']),
      expected: [['own', 'a']],
    },
    {
      name: 'a gate an added step carries moves on',
      session: run({ n1: [] }, [], { r1: ['a'] }),
      nodes: added(undefined),
      expected: [['a']],
    },
    {
      name: 'the gates of the step the run stands on stay there',
      session: run({ n1: ['a'], n2: [] }),
      nodes: added(undefined),
      expected: [undefined],
    },
    {
      name: 'a gate for every step reaches each new one',
      session: run({ n1: ['all'], n2: ['all', 'a'] }, ['all']),
      nodes: added(undefined, undefined),
      expected: [['all'], ['a', 'all']],
    },
  ])('replace: $name', ({ session, nodes, expected }) => {
    expect(withRunGates(nodes, 'replace', session).map((node) => node.inlineGateIds)).toEqual(
      expected
    );
  });

  test('append: the steps ahead keep their gates, and one for every step reaches the new one', () => {
    const session = run({ n1: [], n2: ['a'] }, ['all']);
    expect(withRunGates(added(undefined), 'append', session)[0]?.inlineGateIds).toEqual(['all']);
  });
});
