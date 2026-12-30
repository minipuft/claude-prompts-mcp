// @lifecycle test - Tier 4: the pure half of detached delegation — owed nodes, routing, held-run words.
/**
 * `delegation/detached.ts` decides what a resume means for a run's detached nodes, and
 * `unreportedDetachedNodeIds` / `isRunComplete` decide what the run is owed. Both are pure, so
 * every branch is asserted here directly; the pipeline half is
 * `tests/integration/chain/delegation-detached.integration.test.ts`.
 */

import { describe, expect, test } from '@jest/globals';

import {
  collectDetachedNodeFacts,
  collectRunHolds,
  describeDetachedResumeRoute,
  describeDetachedReview,
  describeDetachedReviewOutcome,
  describeHeldRun,
  heldRunNextLine,
  resolveDetachedReport,
} from '../../../../src/engine/execution/delegation/detached.js';
import { semanticReviewResume } from '../../../../src/engine/execution/pipeline/decisions/gates/describe-review-for-render.js';
import {
  bindSemanticReviewTarget,
  createSemanticReviewContext,
} from '../../../../src/engine/execution/pipeline/decisions/gates/semantic-review-context.js';
import { unreportedDetachedNodeIds } from '../../../../src/shared/types/chain-execution.js';
import {
  nodesHoldingRunOpen,
  isRunComplete,
  isRunHeldOpen,
} from '../../../../src/shared/types/chain-session.js';

import type { DetachedNodeFacts } from '../../../../src/engine/execution/delegation/detached.js';
import type { SemanticReviewDefinitionInput } from '../../../../src/engine/execution/pipeline/decisions/gates/semantic-review-context.js';
import type { GateReview } from '../../../../src/shared/types/chain-execution.js';
import type { StepMetadata } from '../../../../src/shared/types/chain-execution.js';

const NODES = [{ id: 'n1' }, { id: 'rev' }, { id: 'n3' }];

const states = (entries: Array<[string, StepMetadata]>) => new Map(entries);
const spawned = (extra: Partial<StepMetadata> = {}): StepMetadata => ({
  state: 'working',
  isPlaceholder: false,
  spawnedAt: 1,
  ...extra,
});

describe('unreportedDetachedNodeIds', () => {
  test('owes a spawned node until it holds a real output', () => {
    expect(unreportedDetachedNodeIds(NODES, states([['rev', spawned()]]))).toEqual(['rev']);
    expect(
      unreportedDetachedNodeIds(
        NODES,
        states([['rev', spawned({ state: 'completed', isPlaceholder: true })]])
      )
    ).toEqual(['rev']);
    expect(
      unreportedDetachedNodeIds(
        NODES,
        states([['rev', spawned({ state: 'completed', isPlaceholder: false })]])
      )
    ).toEqual([]);
  });

  test('never owes a node that was not spawned, or that was retired', () => {
    // A detached node the run never reached — and a blocking node passed as a placeholder — are
    // owed nothing, so neither can hold a run open.
    expect(
      unreportedDetachedNodeIds(
        NODES,
        states([['rev', { state: 'completed', isPlaceholder: true }]])
      )
    ).toEqual([]);
    expect(
      unreportedDetachedNodeIds(NODES, states([['rev', spawned({ state: 'skipped' })]]))
    ).toEqual([]);
    expect(unreportedDetachedNodeIds(NODES, undefined)).toEqual([]);
  });
});

describe('isRunComplete / isRunHeldOpen', () => {
  const pastEnd = (stepStates?: Map<string, StepMetadata>) => ({
    currentNodeId: null,
    nodes: NODES,
    ...(stepStates ? { stepStates } : {}),
  });

  test('a run past its end that owes a detached report is held, not complete', () => {
    const state = pastEnd(states([['rev', spawned()]]));
    expect(isRunHeldOpen({ state })).toBe(true);
    expect(isRunComplete({ runStatus: 'working', state })).toBe(false);
  });

  test('a run past its end that owes nothing is complete (control)', () => {
    const state = pastEnd(states([['rev', spawned({ state: 'completed' })]]));
    expect(isRunHeldOpen({ state })).toBe(false);
    expect(isRunComplete({ runStatus: 'working', state })).toBe(true);
  });

  test('a reported node whose gate review is open still holds the run (row 4.8)', () => {
    // Same run as the control above — reported, nothing owed — plus an open detached review.
    const state = pastEnd(states([['rev', spawned({ state: 'completed' })]]));
    const reviews = { rev: { kind: 'detached' as const } };
    expect(nodesHoldingRunOpen({ state, reviews })).toEqual(['rev']);
    expect(isRunHeldOpen({ state, reviews })).toBe(true);
    expect(isRunComplete({ runStatus: 'working', state, reviews })).toBe(false);
    // A node both owed and under review is named once.
    const owedToo = pastEnd(states([['rev', spawned()]]));
    expect(nodesHoldingRunOpen({ state: owedToo, reviews })).toEqual(['rev']);
    // Any open review holds the run, not only a detached one (P4.157 / R12): the phase guard's
    // structural review of the final answer opens after the run already walked past its end.
    expect(nodesHoldingRunOpen({ state, reviews: { last: { kind: 'gate' as const } } })).toEqual([
      'last',
    ]);
    expect(
      isRunComplete({ runStatus: 'working', state, reviews: { last: { kind: 'gate' as const } } })
    ).toBe(false);
  });

  test('a pending shell verification holds its node; a snapshot with no node holds nothing (R15)', () => {
    const state = pastEnd(states([['rev', spawned({ state: 'completed' })]]));
    const verifying = { pendingShellVerification: { nodeId: 'n3' } };
    expect(nodesHoldingRunOpen({ state, ...verifying })).toEqual(['n3']);
    expect(isRunComplete({ runStatus: 'working', state, ...verifying })).toBe(false);
    // Named once when the same node also has an open review.
    expect(
      nodesHoldingRunOpen({ state, reviews: { n3: { kind: 'gate' as const } }, ...verifying })
    ).toEqual(['n3']);
    // Legacy fallback (as of 2026-09-23): a pre-`nodeId` snapshot holds nothing.
    expect(isRunComplete({ runStatus: 'working', state, pendingShellVerification: {} })).toBe(true);
  });

  test('a terminal status is complete regardless of what is owed', () => {
    const state = pastEnd(states([['rev', spawned()]]));
    expect(isRunComplete({ runStatus: 'cancelled', state })).toBe(true);
  });
});

describe('collectDetachedNodeFacts', () => {
  test('reads the declaration off the steps and the lifecycle off the run', () => {
    const facts = collectDetachedNodeFacts(
      [
        { stepNumber: 1, nodeId: 'n1' },
        { stepNumber: 2, nodeId: 'rev', await: 'run' },
        { stepNumber: 3, await: 'run' },
      ],
      { state: { nodes: NODES, stepStates: states([['rev', spawned({ state: 'completed' })]]) } }
    );
    expect(facts).toEqual([
      { token: 'rev', nodeId: 'rev', stepNumber: 2, spawned: true, reported: true },
      // No node id on the step: resolved by position, token by the shared `n<ordinal>` fallback.
      { token: 'n3', nodeId: 'n3', stepNumber: 3, spawned: false, reported: false },
    ]);
  });

  test("reads an open review's phase off the node's review record, by node (row 4.8, 3.5)", () => {
    const run = (review?: Record<string, unknown>) => ({
      state: { nodes: NODES, stepStates: states([['rev', spawned({ state: 'completed' })]]) },
      ...(review !== undefined ? { reviews: { rev: review as never } } : {}),
    });
    const steps = [{ stepNumber: 2, nodeId: 'rev', await: 'run' as const }];
    const detached = (phase: string, metadata?: Record<string, unknown>) =>
      run({ kind: 'detached', phase, ...(metadata !== undefined ? { metadata } : {}) });

    expect(collectDetachedNodeFacts(steps, detached('awaiting-verdict'))[0]?.review).toBe(
      'awaiting-verdict'
    );
    expect(collectDetachedNodeFacts(steps, detached('awaiting-replacement'))[0]?.review).toBe(
      'awaiting-replacement'
    );
    expect(collectDetachedNodeFacts(steps, detached('exhausted'))[0]?.review).toBe('exhausted');
    // The record's phase decides; a `metadata.phase` that disagrees with it is never read.
    expect(
      collectDetachedNodeFacts(steps, detached('exhausted', { phase: 'awaiting-verdict' }))[0]
        ?.review
    ).toBe('exhausted');
    // No review, or a review that is not the node's detached one: no phase key at all.
    expect(collectDetachedNodeFacts(steps, run())[0]).not.toHaveProperty('review');
    expect(
      collectDetachedNodeFacts(steps, run({ kind: 'gate', phase: 'awaiting-verdict' }))[0]
    ).not.toHaveProperty('review');
  });
});

describe('resolveDetachedReport', () => {
  const owed: DetachedNodeFacts = {
    token: 'rev',
    nodeId: 'rev',
    stepNumber: 2,
    spawned: true,
    reported: false,
  };
  const trailer = (token: string) => `the work\n\nHANDOFF RESULT\nnode: ${token}`;
  const plain = { token: 'n3', delegated: false, detached: false };
  const base = { mode: 'required' as const, detachedNodes: [owed] };

  test('a run with no detached node is never touched — blocking chains are unchanged', () => {
    expect(
      resolveDetachedReport({
        reply: trailer('zzz'),
        mode: 'required',
        current: plain,
        detachedNodes: [],
      })
    ).toEqual({ kind: 'not-detached' });
  });

  test('a trailer naming a spawned, unreported detached node routes there', () => {
    expect(resolveDetachedReport({ ...base, reply: trailer('rev'), current: plain })).toEqual({
      kind: 'report',
      node: owed,
    });
    expect(resolveDetachedReport({ ...base, reply: trailer('rev'), current: null })).toEqual({
      kind: 'report',
      node: owed,
    });
  });

  test('a trailer naming the CURRENT node: a detached one reports (row 4.8), any other is the ordinary capture', () => {
    // Early arrival: the detached node's result before the parent moved on lands like a late one,
    // so it is reviewed in the same place.
    const detachedCurrent = { token: 'rev', delegated: true, detached: true };
    expect(
      resolveDetachedReport({ ...base, reply: trailer('rev'), current: detachedCurrent })
    ).toEqual({ kind: 'report', node: owed });
    // Control: the same token on a delegated, NOT detached current node is its own capture.
    const blockingCurrent = { token: 'n3', delegated: true, detached: false };
    expect(
      resolveDetachedReport({
        ...base,
        detachedNodes: [{ ...owed, token: 'n3' }, owed],
        reply: trailer('n3'),
        current: blockingCurrent,
      })
    ).toEqual({ kind: 'not-detached' });
  });

  test('standing on a detached node that already reported: an empty resume passes it', () => {
    const current = { token: 'rev', delegated: true, detached: true };
    const reported = { ...owed, reported: true };
    expect(
      resolveDetachedReport({ ...base, detachedNodes: [reported], reply: '', current })
    ).toEqual({ kind: 'continue-past', node: reported });
  });

  test('already-reported and never-spawned nodes are refused by name', () => {
    const reported = resolveDetachedReport({
      ...base,
      detachedNodes: [{ ...owed, reported: true }],
      reply: trailer('rev'),
      current: plain,
    });
    expect(reported).toMatchObject({ kind: 'refuse' });
    expect(reported.kind === 'refuse' && reported.message).toContain(
      'rev (step 2) already reported'
    );

    const unspawned = resolveDetachedReport({
      ...base,
      detachedNodes: [{ ...owed, spawned: false }],
      reply: trailer('rev'),
      current: plain,
    });
    expect(unspawned.kind === 'refuse' && unspawned.message).toContain('has not been spawned yet');
  });

  test('an unknown token is refused — unless the current node is delegated, whose own check names it', () => {
    const refused = resolveDetachedReport({ ...base, reply: trailer('zzz'), current: plain });
    expect(refused.kind === 'refuse' && refused.message).toContain('names node zzz');
    expect(refused.kind === 'refuse' && refused.message).toContain('waiting for a result: rev');

    const delegatedCurrent = { token: 'n3', delegated: true, detached: false };
    expect(
      resolveDetachedReport({ ...base, reply: trailer('zzz'), current: delegatedCurrent })
    ).toEqual({
      kind: 'not-detached',
    });
  });

  test('a held run refuses a reply that reports nothing, naming what it is owed', () => {
    const refused = resolveDetachedReport({ ...base, reply: '', current: null });
    expect(refused.kind === 'refuse' && refused.message).toContain('rev (step 2)');
    expect(refused.kind === 'refuse' && refused.message).toContain('node: rev');
  });

  test('standing on a spawned detached node: empty moves past, text is refused under required only', () => {
    const current = { token: 'rev', delegated: true, detached: true };
    expect(resolveDetachedReport({ ...base, reply: '', current })).toEqual({
      kind: 'continue-past',
      node: owed,
    });
    // A gate review holding the run owns the advance: nothing detached happens on this call.
    expect(resolveDetachedReport({ ...base, reply: '', current, reviewPending: true })).toEqual({
      kind: 'review-pending',
      node: owed,
    });
    const refused = resolveDetachedReport({ ...base, reply: 'spawned it', current });
    expect(refused.kind === 'refuse' && refused.message).toContain('is detached');
    expect(
      resolveDetachedReport({ ...base, mode: 'advisory', reply: 'spawned it', current })
    ).toEqual({
      kind: 'not-detached',
    });
  });
});

describe('describeHeldRun', () => {
  test('names every owed node and never uses the completion wording hooks key on', () => {
    const text = describeHeldRun(
      [
        { token: 'a', nodeId: 'a', stepNumber: 2, spawned: true, reported: false },
        { token: 'b', nodeId: 'b', stepNumber: 3, spawned: true, reported: false },
        { token: 'c', nodeId: 'c', stepNumber: 4, spawned: true, reported: true },
      ],
      { reviews: [] }
    );
    expect(text).toContain('a (step 2), b (step 3)');
    expect(text).not.toContain('c (step 4)');
    expect(text).toContain('send chain_id and gate_action "abort"');
    expect(text).toContain('No node, trailer, report or retry exhaustion is required.');
    expect(text).not.toContain('cancel: true');
    expect(text).not.toMatch(/[Cc]hain complete|Execution complete/);
  });
});

describe('resolveDetachedReport: a reported node under gate review (row 4.8)', () => {
  const trailer = (token: string) => `HANDOFF RESULT\nnode: ${token}`;
  const plain = { token: 'n3', delegated: false, detached: false };
  const underReview = (review?: DetachedNodeFacts['review']): DetachedNodeFacts => ({
    token: 'rev',
    nodeId: 'rev',
    stepNumber: 2,
    spawned: true,
    reported: true,
    ...(review !== undefined ? { review } : {}),
  });
  const route = (
    node: DetachedNodeFacts,
    submits: { verdict: boolean; action: boolean },
    reply = trailer('rev')
  ) =>
    resolveDetachedReport({
      reply,
      mode: 'required',
      current: plain,
      detachedNodes: [node],
      submits,
    });
  const none = { verdict: false, action: false };
  const verdict = { verdict: true, action: false };
  const action = { verdict: false, action: true };
  const message = (decision: ReturnType<typeof route>): string =>
    decision.kind === 'refuse' ? decision.message : `<${decision.kind}>`;

  test('each phase admits exactly the call it waits for', () => {
    expect(route(underReview('awaiting-verdict'), verdict)).toEqual({
      kind: 'review-verdict',
      node: underReview('awaiting-verdict'),
    });
    expect(route(underReview('awaiting-replacement'), none)).toEqual({
      kind: 'report',
      node: underReview('awaiting-replacement'),
      replaces: true,
    });
    expect(route(underReview('exhausted'), action)).toEqual({
      kind: 'review-action',
      node: underReview('exhausted'),
    });
  });

  test('anything else is refused by name, naming the call the phase waits for', () => {
    expect(message(route(underReview('awaiting-verdict'), none))).toContain(
      'waiting for a gate_verdict'
    );
    expect(message(route(underReview('awaiting-replacement'), verdict))).toContain(
      "worker's replacement result"
    );
    expect(message(route(underReview('exhausted'), verdict))).toContain('gate_action "retry"');
    expect(message(route(underReview('exhausted'), verdict))).toContain(
      'send chain_id and gate_action "abort"'
    );
    expect(message(route(underReview('exhausted'), verdict))).not.toContain('cancel: true');
    expect(message(route(underReview('awaiting-verdict'), none))).toContain('node: rev');
  });

  test('"already reported" stands when no review is open; a verdict there is refused as reviewless', () => {
    expect(message(route(underReview(), none))).toContain('rev (step 2) already reported');
    expect(message(route(underReview(), verdict))).toContain('No gate review is open');
  });

  test('a verdict naming an unknown node gets the unknown-token refusal, never the current step', () => {
    expect(message(route(underReview('awaiting-verdict'), verdict, trailer('zzz')))).toContain(
      'names node zzz, which is no detached node of this run'
    );
  });

  test('a verdict with no trailer is not routed to a detached review', () => {
    // The current step's verdict: the detached router leaves it alone entirely.
    const current = { token: 'n3', delegated: false, detached: false };
    expect(
      resolveDetachedReport({
        reply: '',
        mode: 'required',
        current,
        detachedNodes: [underReview('awaiting-verdict')],
        submits: verdict,
      })
    ).toEqual({ kind: 'not-detached' });
  });
});

describe('describeHeldRun: reviews still open', () => {
  test('a held run with nothing owed but an open review names the review, not a report', () => {
    const text = describeHeldRun(
      [
        {
          token: 'a',
          nodeId: 'a',
          stepNumber: 2,
          spawned: true,
          reported: true,
          review: 'awaiting-verdict',
        },
      ],
      { reviews: [] }
    );
    expect(text).toContain('until its detached review(s) are answered');
    expect(text).toContain('Gate review still open on reported detached node(s): a (step 2)');
    expect(text).not.toMatch(/[Cc]hain complete|Execution complete/);
  });

  test.each([
    ['awaiting-verdict', 'answer each with gate_verdict', false],
    ['awaiting-replacement', "send each worker's new result as user_response", true],
    ['exhausted', 'gate_action "retry" or "skip"', false],
  ] as const)('%s: only the move that phase takes is offered', (review, move, resultDue) => {
    const node = { token: 'a', nodeId: 'a', stepNumber: 2, spawned: true, reported: true, review };
    const text = describeHeldRun([node], { reviews: [] });
    expect(text).toContain(move);
    expect(text.includes('answer each with gate_verdict')).toBe(review === 'awaiting-verdict');
    expect(heldRunNextLine([node], 'chain-x#1') !== undefined).toBe(resultDue);
  });
});

/**
 * P6.30: the held-run notice names the hold kinds actually open, from the facts
 * `nodesHoldingRunOpen` reads. Measured (3.13 drive) before this: a run held only by a shell check
 * said "until its detached review(s) are answered".
 */
describe('describeHeldRun: every open hold kind, each with its move (P6.30)', () => {
  const owedNode: DetachedNodeFacts = {
    token: 'w',
    nodeId: 'w',
    stepNumber: 1,
    spawned: true,
    reported: false,
  };

  test('(a) a shell check alone names the verification, its step and user_response', () => {
    const text = describeHeldRun([], { reviews: [], shellStep: 2 });
    expect(text).toContain('until its shell verification of step 2 passes');
    expect(text).toContain('user_response');
    expect(text).not.toMatch(/detached/);
    expect(text).not.toMatch(/[Cc]hain complete|Execution complete/);
  });

  test('(b) an open step review names the step and gate_verdict, or gate_action once exhausted', () => {
    const open = describeHeldRun([], {
      reviews: [{ stepNumber: 2, kind: 'gate', phase: 'awaiting-verdict' }],
    });
    expect(open).toContain('until its gate review of step 2 is answered');
    expect(open).toContain(
      'The gate review of step 2 is still open: resume with chain_id and gate_verdict'
    );
    expect(open).not.toMatch(/detached|shell/);
    const spent = describeHeldRun([], {
      reviews: [{ stepNumber: 2, kind: 'structural', phase: 'exhausted' }],
    });
    expect(spent).toContain('The structural review of step 2 has spent its retries');
    expect(spent).toContain('gate_action "retry" or "skip"');
    expect(spent).toContain('send chain_id and gate_action "abort"');
  });

  test('(c) an owed report and a step review: both, each with its own move', () => {
    const text = describeHeldRun([owedNode], {
      reviews: [{ stepNumber: 2, kind: 'gate', phase: 'awaiting-verdict' }],
    });
    expect(text).toContain(
      'until its detached node(s) report: w (step 1); and until its gate review of step 2 is answered'
    );
    expect(text).toContain('node: w');
    expect(text).toContain('The gate review of step 2 is still open');
    expect(text).not.toMatch(/shell/);
  });

  test('collectRunHolds reads step reviews and the shell node, never a detached review', () => {
    const holds = collectRunHolds({
      state: { nodes: [{ id: 'n1' }, { id: 'n2' }, { id: 'n3' }] },
      reviews: {
        n2: { kind: 'structural', phase: 'awaiting-verdict' },
        n1: { kind: 'detached', phase: 'awaiting-verdict' },
      },
      pendingShellVerification: { nodeId: 'n3' },
    });
    expect(holds).toEqual({
      reviews: [{ stepNumber: 2, kind: 'structural', phase: 'awaiting-verdict' }],
      shellStep: 3,
    });
    // A snapshot with no nodeId holds nothing (the render's save, P6.27), so it names no step.
    expect(collectRunHolds({ state: { nodes: [] }, pendingShellVerification: {} })).toEqual({
      reviews: [],
    });
  });
});

describe('the words a detached review says', () => {
  const node: DetachedNodeFacts = {
    token: 'rev',
    nodeId: 'rev',
    stepNumber: 2,
    spawned: true,
    reported: true,
  };
  const outcome = (result: 'cleared' | 'passed') =>
    describeDetachedReviewOutcome(node, {
      chainId: 'chain-x#1',
      result,
      attempt: 1,
      maxAttempts: 2,
      runCompleted: false,
      held: false,
      detachedNodes: [node],
    });

  test('an advisory FAIL is cleared: it says the gate failed, is not blocking, and the result stands', () => {
    const text = outcome('cleared');
    expect(text.split('\n\n')[0]).toBe(
      '⚠ Gate review of detached node rev (step 2) failed (attempt 1/2), but its gates are not ' +
        'blocking: its recorded result stands.'
    );
    expect(text).not.toContain('passed');
    // Twin: a PASS keeps its own head.
    expect(outcome('passed')).toContain('✓ Gate review of detached node rev (step 2) passed');
  });

  test('a review opened on a result missing sections names each one; a sectioned one names none', () => {
    const review = {
      chainId: 'c',
      attempt: 1,
      maxAttempts: 2,
      verdictForm: { template: '{}', gates: [], reminderGuide: '' },
    };
    const missing = describeDetachedReview(node, {
      ...review,
      structuralHints: ['Ensure your response includes the required "## Context" section'],
    });
    expect(missing).toContain('The reported result is missing required structure:');
    expect(missing).toContain('- Ensure your response includes the required "## Context" section');
    expect(missing).toContain('send chain_id="c", gate_action="abort"');
    expect(missing).toContain('No node, trailer or report is required.');
    expect(missing).not.toContain('cancel: true');
    expect(describeDetachedReview(node, { ...review, structuralHints: [] })).not.toContain(
      'missing required structure'
    );
  });

  test('a semantic FAIL hint renders under its own heading, never as missing structure', () => {
    const review = {
      chainId: 'c',
      attempt: 2,
      maxAttempts: 2,
      verdictForm: { template: '{}', gates: [], reminderGuide: '' },
    };
    const semanticHint = "Semantic gate 'sem' failed: criterion-A: unmet";
    const structuralHint = 'Ensure your response includes the required "## Context" section';
    const semanticOnly = describeDetachedReview(node, {
      ...review,
      semanticHints: [semanticHint],
      structuralHints: [],
    });
    expect(semanticOnly).toContain(
      `An earlier result failed the semantic review:\n- ${semanticHint}`
    );
    expect(semanticOnly).not.toContain('missing required structure');

    // Both kinds: each list sits under its own heading, structural first.
    const both = describeDetachedReview(node, {
      ...review,
      semanticHints: [semanticHint],
      structuralHints: [structuralHint],
    });
    const structuralAt = both.indexOf(
      `The reported result is missing required structure:\n- ${structuralHint}`
    );
    const semanticAt = both.indexOf(
      `An earlier result failed the semantic review:\n- ${semanticHint}`
    );
    expect(structuralAt).toBeGreaterThan(-1);
    expect(semanticAt).toBeGreaterThan(structuralAt);
    expect(both.split(semanticHint)).toHaveLength(2);
  });

  test('an exhausted review keeps its retry and skip trailer separate from whole-run abort', () => {
    const text = describeDetachedReviewOutcome(node, {
      chainId: 'chain-x#1',
      result: 'exhausted',
      attempt: 2,
      maxAttempts: 2,
      runCompleted: false,
      held: true,
      detachedNodes: [node],
    });
    expect(text).toContain('gate_action "retry" (another replacement) or "skip"');
    expect(text).toContain('user_response ending in:\n```\nHANDOFF RESULT\nnode: rev\n```');
    expect(text).toContain('send chain_id and gate_action "abort"');
    expect(text).toContain('No node, trailer or report is required.');
    expect(text).not.toContain('cancel: true');
  });
});

describe("a detached semantic review renders one resume call, routed by the node's trailer", () => {
  const node: DetachedNodeFacts = {
    token: 'rev',
    nodeId: 'rev',
    stepNumber: 2,
    spawned: true,
    reported: true,
  };
  const TRAILER = 'HANDOFF RESULT\nnode: rev';
  const definition: SemanticReviewDefinitionInput = {
    id: 'sem',
    name: 'Semantic',
    type: 'validation',
    description: 'Public criterion',
    guidance: 'Guidance',
    pass_criteria: [
      {
        type: 'semantic_evaluation',
        id: 'criterion-A',
        target: { kind: 'step_output' },
        question: 'PUBLIC QUESTION A',
        result: { kind: 'boolean' },
        acceptance: { kind: 'equals', value: true },
        evidence_requirements: { min_items: 1 },
        allow_not_applicable: false,
      },
    ],
  };
  const review = (target: 'bound' | 'capture-first' | 'unavailable'): GateReview => {
    const issued = createSemanticReviewContext('rev', 'attempt-1', [definition]);
    return {
      nodeId: 'rev',
      kind: 'detached',
      phase: 'awaiting-verdict',
      combinedPrompt: '',
      gateIds: ['sem'],
      prompts: [],
      createdAt: 0,
      attemptCount: 0,
      maxAttempts: 2,
      semanticContext:
        target === 'bound'
          ? bindSemanticReviewTarget(issued, 'WORKER RESULT')
          : target === 'unavailable'
            ? { ...issued, definitions: {} }
            : issued,
    };
  };
  const reply = (target: 'bound' | 'capture-first' | 'unavailable') => {
    const semanticResume = semanticReviewResume(
      review(target),
      'chain#1',
      describeDetachedResumeRoute(node)
    );
    return describeDetachedReview(node, {
      chainId: 'chain#1',
      attempt: 1,
      maxAttempts: 2,
      verdictForm: { template: '', gates: [], reminderGuide: '' },
      ...(semanticResume !== undefined ? { semanticResume } : {}),
    });
  };
  const count = (text: string, needle: string) => text.split(needle).length - 1;

  test.each(['bound', 'capture-first', 'unavailable'] as const)(
    'a %s semantic review offers the independent whole-run abort',
    (target) => {
      const text = reply(target);
      expect(text).toContain(
        'To stop the whole run at any time, send chain_id="chain#1", gate_action="abort". ' +
          'No node, trailer or report is required.'
      );
      expect(count(text, 'gate_action="abort"')).toBe(1);
      expect(text).not.toContain('cancel: true');
    }
  );

  test('a bound review: one fence with the filled verdict and the trailer as user_response', () => {
    const text = reply('bound');
    expect(count(text, '```\nchain_id=')).toBe(1);
    expect(count(text, 'gate_verdict=')).toBe(1);
    expect(text).not.toMatch(/gate_verdict=\s*\n/);
    expect(count(text, 'Public rubric')).toBe(1);
    expect(text).toContain(`user_response="${TRAILER}"`);
    expect(text).not.toContain('Omit user_response');
  });

  test('an uncaptured review asks for the worker result ending in the trailer, with no verdict', () => {
    const text = reply('capture-first');
    expect(count(text, '```\nchain_id=')).toBe(1);
    expect(text).not.toContain('gate_verdict=');
    expect(text).toContain(`user_response="<the worker's result>\n\n${TRAILER}"`);
    expect(text).not.toContain('with user_response alone');
  });

  test('an unavailable review offers no verdict call, so no empty gate_verdict', () => {
    const text = reply('unavailable');
    expect(text).not.toContain('gate_verdict=');
    expect(text).toContain('No verdict can be accepted');
  });

  test('twin: without a route the ordinary review keeps its own action and no trailer', () => {
    const text = semanticReviewResume(review('bound'), 'chain#1')!;
    expect(text).toContain('Omit user_response');
    expect(text).not.toContain(TRAILER);
  });
});
