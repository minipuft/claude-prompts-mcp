// @lifecycle test - What a reply says when a `remainder` renames a step or leaves one behind.
import { describe, expect, test } from '@jest/globals';

import {
  addStepNotices,
  remainderNotices,
  replacedTargetNotices,
} from '../../../../src/engine/execution/capture/replaced-step-notices.js';

import type { ChainSession } from '../../../../src/shared/types/chain-session.js';

/** A run of `n1`, `n2` standing on `n1`, whose `n2` was replaced by `ahead`. */
const run = (...ahead: string[]) =>
  ({
    state: { currentNodeId: 'n1', nodes: ['n1', ...ahead].map((id) => ({ id })) },
    replacedSteps: [{ removed: ['n2'], added: ahead }],
  }) as unknown as ChainSession;

type Applied = Parameters<typeof remainderNotices>[0];

const said = (
  gate: Record<string, unknown>,
  session: ChainSession,
  application: Partial<Applied> = {}
) =>
  remainderNotices(
    { kind: 'applied', mode: 'replace', unknownId: 'u', nodes: [], renamed: [], ...application },
    session,
    {
      parsedCommand: { steps: [{ nodeId: 'n1' }, { nodeId: 'n2' }] },
      state: { gates: { chainWalkSettings: { seedGateIds: ['g'] } } },
    } as unknown as Parameters<typeof remainderNotices>[2],
    { getTemporaryGate: () => ({ id: 'g', name: 'Aim', ...gate }) as never }
  );

describe('remainderNotices', () => {
  test.each([
    { name: 'aimed at the replaced step', gate: { target_step_id: 'n2' }, lines: 1 },
    { name: 'aimed at a step that stays', gate: { target_step_id: 'n1' }, lines: 0 },
    { name: 'aimed at no step', gate: {}, lines: 0 },
    { name: 'for a position a new step holds', gate: { apply_to_steps: [2] }, lines: 0 },
    { name: 'for a position behind the run', gate: { apply_to_steps: [1] }, lines: 0 },
  ])('a gate $name: $lines line(s)', ({ gate, lines }) => {
    expect(said(gate, run('r1'))).toHaveLength(lines);
  });

  test('an append names a renamed step and drops no gate', () => {
    const lines = said({ target_step_id: 'n2' }, run('r1'), {
      mode: 'append',
      renamed: [{ asked: 'n2', given: 'n2-2' }],
    });
    expect(lines).toEqual([
      'Step renamed: `n2` is already used in this run, so the new step is `n2-2`.',
    ]);
  });
});

describe('replacedTargetNotices', () => {
  const gate = { name: 'Aim', criteria: ['c'], target_step_id: 'n2' };
  const later = (
    sent: { gates?: unknown[]; observations?: unknown[]; startGates?: unknown[] },
    session: ChainSession
  ) =>
    replacedTargetNotices(
      {
        state: { gates: { requestedOverrides: { gates: sent.gates } } },
        mcpRequest: { observations: sent.observations },
        parsedCommand: { requestGates: sent.startGates },
      } as unknown as Parameters<typeof replacedTargetNotices>[0],
      session
    );

  test.each([
    { name: 'a gate aimed at it', sent: { gates: [gate] }, starts: 'Gate dropped: `Aim`' },
    {
      name: 'an unknown naming it',
      sent: { observations: [{ type: 'unknown_discovered', id: 'u', target_step_id: 'n2' }] },
      starts: 'Step not found: unknown `u`',
    },
  ])('$name is told the steps ahead', ({ sent, starts }) => {
    const [line, ...rest] = later(sent, run('r1', 'r2'));
    expect(rest).toEqual([]);
    expect(line).toContain(starts);
    expect(line).toContain('The steps ahead are `r1`, `r2`.');
  });

  test.each([
    { name: 'a gate of the start call', sent: { gates: [gate], startGates: [gate] } },
    { name: 'a gate on a step ahead', sent: { gates: [{ ...gate, target_step_id: 'r1' }] } },
    { name: 'a gate by name', sent: { gates: ['tone'] } },
    { name: 'a call that names nothing', sent: {} },
  ])('$name adds no line', ({ sent }) => {
    expect(later(sent, run('r1'))).toEqual([]);
  });

  test('with no step ahead the line names none', () => {
    expect(later({ gates: [gate] }, run())[0]).not.toContain('The steps ahead');
  });
});

test('a line said twice on one call is kept once', () => {
  const context = { state: { gates: {} } } as unknown as Parameters<typeof addStepNotices>[0];
  addStepNotices(context, ['a', 'a']);
  addStepNotices(context, ['a', 'b']);
  expect(context.state.gates.stepNotices).toEqual(['a', 'b']);
});
