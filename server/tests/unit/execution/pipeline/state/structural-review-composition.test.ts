// @lifecycle canonical - Pins which open review a structural failure joins.
import { describe, expect, test } from '@jest/globals';

import {
  composeStructuralReview,
  hasStructuralFinding,
  PHASE_GUARD_GATE_ID,
  selectToolReviewGateIds,
  standingSectionFailure,
  standingStructuralFailures,
  withoutStructuralFinding,
} from '../../../../../src/engine/execution/pipeline/decisions/gates/structural-review-composition.js';
import { UNKNOWN_INTERRUPT_GATE_ID } from '../../../../../src/engine/execution/pipeline/decisions/mutation/types.js';
import { PHASE_GUARD_GATE_ID as STAGE_STRUCTURAL_ID } from '../../../../../src/engine/execution/pipeline/stages/19-phase-guard-verification-stage.js';
import { GateDefinitionSchema } from '../../../../../src/engine/gates/core/gate-schema.js';
import { adjudicateReviewEvent } from '../../../../../src/engine/gates/services/gate-verdict-adjudication.js';

import type { ParsedGateVerdict } from '../../../../../src/engine/gates/core/gate-verdict-contract.js';
import type {
  GateReview,
  PendingGateReview,
  GateReviewDefinitionSnapshot,
} from '../../../../../src/shared/types/chain-execution.js';

const STRUCTURAL = PHASE_GUARD_GATE_ID;

const finding = (reviewedStep: { stepNumber: number; nodeId: string } | Record<string, never>) => ({
  gateId: STRUCTURAL,
  feedback: 'Add the missing sections.',
  retryHints: ['Ensure your response includes the required "## Context" section'],
  failedPhases: ['context'],
  mode: 'enforce',
  previousResponse: 'one line',
  reviewedStep,
  maxAttempts: 3,
  createdAt: 42,
});

const gateReview = (
  metadata: Record<string, unknown>,
  gateIds = ['my-gate']
): PendingGateReview => ({
  combinedPrompt: 'gate instructions',
  gateIds,
  prompts: [{ gateId: 'my-gate', gateName: 'My gate' } as PendingGateReview['prompts'][number]],
  createdAt: 1,
  attemptCount: 2,
  maxAttempts: 5,
  retryHints: [],
  history: [],
  metadata,
});

const STEP_1 = { stepNumber: 1, nodeId: 'n1' };

function authoredCollision(): PendingGateReview {
  // The public schema permits this authored id: the collision is not merely a fabricated label.
  const definition = GateDefinitionSchema.parse({
    id: STRUCTURAL,
    name: 'Authored collision',
    type: 'validation',
    description: 'Public fixture',
    pass_criteria: [{ type: 'shell_verify', shell_command: ['node', 'check.js'] }],
  }) as GateReviewDefinitionSnapshot['definition'];
  return {
    ...gateReview({ nodeId: 'n1', source: 'worker-report' }, [STRUCTURAL]),
    kind: 'detached',
    semanticContext: {
      nodeId: 'n1',
      attemptId: 'attempt-1',
      definitions: { [STRUCTURAL]: { definition, definitionDigest: 'frozen-public-digest' } },
    },
  };
}

function identified(review: PendingGateReview): GateReview {
  return { ...review, nodeId: 'n1', kind: 'detached', phase: 'awaiting-verdict' };
}

describe('composeStructuralReview', () => {
  test('joins a gate review of the graded step, keeping its budget and spent attempts', () => {
    const open = gateReview({ stepNumber: 1 });
    const review = composeStructuralReview(open, finding(STEP_1));

    expect(review.gateIds).toEqual(['my-gate', STRUCTURAL]);
    expect(review.structuralGateIds).toEqual([STRUCTURAL]);
    expect(selectToolReviewGateIds(review)).toEqual(['my-gate']);
    expect(review.maxAttempts).toBe(5);
    expect(review.attemptCount).toBe(2);
    expect(review.prompts).toBe(open.prompts);
    expect(review.combinedPrompt).toBe('gate instructions\n\n---\n\nAdd the missing sections.');
    expect(review.metadata).toEqual({
      stepNumber: 1,
      nodeId: 'n1',
      failedPhases: ['context'],
      mode: 'enforce',
    });
    // The open review is not mutated: the store owns it until the stage persists the result.
    expect(open.gateIds).toEqual(['my-gate']);
  });

  test('with no review open, opens the structural review on its own budget', () => {
    const review = composeStructuralReview(undefined, finding(STEP_1));

    expect(review.gateIds).toEqual([STRUCTURAL]);
    expect(review.structuralGateIds).toEqual([STRUCTURAL]);
    expect(selectToolReviewGateIds(review)).toEqual([]);
    expect(review.maxAttempts).toBe(3);
    expect(review.attemptCount).toBe(0);
    expect(review.metadata?.['source']).toBe('phase-guard-verification');
  });

  test('a review of a DIFFERENT step is not joined; the node-id twin of the same step is', () => {
    expect(composeStructuralReview(gateReview({ stepNumber: 2 }), finding(STEP_1)).gateIds).toEqual(
      [STRUCTURAL]
    );
    expect(composeStructuralReview(gateReview({ nodeId: 'n2' }), finding(STEP_1)).gateIds).toEqual([
      STRUCTURAL,
    ]);
    // CONTROL: the same review naming the graded node is joined.
    expect(composeStructuralReview(gateReview({ nodeId: 'n1' }), finding(STEP_1)).gateIds).toEqual([
      'my-gate',
      STRUCTURAL,
    ]);
  });

  test('a call that captured no step joins the review that is open', () => {
    expect(composeStructuralReview(gateReview({ stepNumber: 2 }), finding({})).gateIds).toEqual([
      'my-gate',
      STRUCTURAL,
    ]);
  });

  test('an unknown-interrupt hold is never joined', () => {
    const hold = gateReview({ stepNumber: 1 }, [UNKNOWN_INTERRUPT_GATE_ID]);
    expect(composeStructuralReview(hold, finding(STEP_1)).gateIds).toEqual([STRUCTURAL]);
  });

  test('Stage19 reexports the composition owner binding', () => {
    expect(STRUCTURAL).toBe('__phase_guard__');
    expect(STAGE_STRUCTURAL_ID).toBe(STRUCTURAL);
  });

  test('merged detached review keeps identity/source and its full hold while selecting tool work', () => {
    const open = identified(gateReview({ nodeId: 'n1', source: 'worker-report' }));
    const review = composeStructuralReview(open, finding(STEP_1));
    const before = JSON.stringify(review);
    expect(review.kind).toBe('detached');
    expect(review.metadata?.['source']).toBe('worker-report');
    expect(review.history).toBe(open.history);
    expect(review.structuralGateIds).toEqual([STRUCTURAL]);
    expect(selectToolReviewGateIds(review)).toEqual(['my-gate']);
    expect(review.gateIds).toEqual(['my-gate', STRUCTURAL]);
    expect(review.retryHints).toEqual(finding(STEP_1).retryHints);
    expect(JSON.stringify(review)).toBe(before);
  });

  test.each(['unknown-gate', '__phase_guard__suffix', UNKNOWN_INTERRUPT_GATE_ID])(
    'an unknown finding %s mints no trusted structural exception',
    (gateId) => {
      const review = composeStructuralReview(undefined, { ...finding(STEP_1), gateId });
      expect(review.structuralGateIds).toEqual([]);
      expect(selectToolReviewGateIds(review)).toEqual([gateId]);
    }
  );

  test('kind/source labels and unknown/prefix markers cannot exclude ordinary or legacy gate ids', () => {
    const ids = ['my-gate', STRUCTURAL, '__phase_guard__suffix', UNKNOWN_INTERRUPT_GATE_ID];
    const legacy = {
      ...gateReview({ source: 'phase-guard-verification' }, ids),
      kind: 'structural' as const,
    };
    expect(selectToolReviewGateIds(legacy)).toEqual(ids);
    expect(
      selectToolReviewGateIds({
        ...legacy,
        structuralGateIds: ['__phase_guard__suffix', UNKNOWN_INTERRUPT_GATE_ID],
      })
    ).toEqual(ids);
    const minted = composeStructuralReview(
      gateReview({ nodeId: 'n1' }, ['my-gate', '__phase_guard__suffix']),
      finding(STEP_1)
    );
    expect(selectToolReviewGateIds(minted)).toEqual(['my-gate', '__phase_guard__suffix']);
    expect(minted.gateIds).toContain(STRUCTURAL);
  });

  test('compose preserves an authored canonical-ID snapshot and selector keeps its tool requirement', () => {
    const open = authoredCollision();
    const review = composeStructuralReview(open, finding(STEP_1));
    expect(review.gateIds).toEqual([STRUCTURAL]);
    expect(review.structuralGateIds).toEqual([STRUCTURAL]);
    expect(review.semanticContext).toBe(open.semanticContext);
    expect(review.prompts).toBe(open.prompts);
    expect(review.history).toBe(open.history);
    expect(review.maxAttempts).toBe(5);
    expect(review.attemptCount).toBe(2);
    expect(review.metadata?.['source']).toBe('worker-report');
    expect(selectToolReviewGateIds(review)).toEqual([STRUCTURAL]);
    expect(open.structuralGateIds).toBeUndefined();
  });

  test('a structural review without an authored definition still opens fresh on repeated finding', () => {
    const open = composeStructuralReview(undefined, finding(STEP_1));
    expect(
      composeStructuralReview({ ...open, attemptCount: 2 }, finding(STEP_1)).attemptCount
    ).toBe(0);
  });

  test('an own snapshot key with a different definition id confers no authored collision authority', () => {
    const open = authoredCollision();
    const mismatched = {
      ...open,
      semanticContext: {
        ...open.semanticContext!,
        definitions: {
          [STRUCTURAL]: { definition: { id: 'different-gate' }, definitionDigest: 'digest' },
        },
      },
    };
    const review = composeStructuralReview(mismatched, finding(STEP_1));
    expect(review.attemptCount).toBe(0);
    expect(selectToolReviewGateIds(review)).toEqual([]);
    const stripped = withoutStructuralFinding(
      identified({ ...mismatched, structuralGateIds: [STRUCTURAL] })
    );
    expect(stripped.gateIds).toEqual([]);
  });

  test('plain structural compose/select/strip preserves the hold until its structural grade is removed', () => {
    const review = identified(composeStructuralReview(undefined, finding(STEP_1)));
    expect(review.gateIds).toEqual([STRUCTURAL]);
    expect(selectToolReviewGateIds(review)).toEqual([]);
    expect(review.gateIds).toEqual([STRUCTURAL]);
    const stripped = withoutStructuralFinding(review);
    expect(stripped.gateIds).toEqual([]);
    expect(stripped.structuralGateIds).toEqual([]);
    expect(stripped.retryHints).toEqual([]);
    expect(stripped.metadata).toEqual({ nodeId: 'n1', stepNumber: 1 });
    expect(selectToolReviewGateIds(stripped)).toEqual([]);
  });

  test('stripping a synthetic finding clears membership, hints and phase metadata without mutating the review', () => {
    const review = identified(
      composeStructuralReview(
        gateReview({ nodeId: 'n1', source: 'worker-report' }),
        finding(STEP_1)
      )
    );
    const before = JSON.stringify(review);
    const stripped = withoutStructuralFinding(review);
    expect(stripped.gateIds).toEqual(['my-gate']);
    expect(stripped.structuralGateIds).toEqual([]);
    expect(stripped.combinedPrompt).toBe('');
    expect(stripped.retryHints).toEqual([]);
    expect(stripped.metadata).toEqual({ nodeId: 'n1', stepNumber: 1, source: 'worker-report' });
    expect(stripped.prompts).toBe(review.prompts);
    expect(stripped.history).toBe(review.history);
    expect(stripped.attemptCount).toBe(review.attemptCount);
    expect(selectToolReviewGateIds(stripped)).toEqual(['my-gate']);
    expect(JSON.stringify(review)).toBe(before);
  });

  test('stripping an authored collision clears only structural membership and retains the authored id/authority', () => {
    const review = identified(composeStructuralReview(authoredCollision(), finding(STEP_1)));
    const stripped = withoutStructuralFinding(review);
    expect(stripped.structuralGateIds).toEqual([]);
    expect(stripped.gateIds).toEqual([STRUCTURAL]);
    expect(stripped.semanticContext).toBe(review.semanticContext);
    expect(stripped.metadata?.['source']).toBe('worker-report');
    expect(stripped.retryHints).toEqual([]);
    expect(stripped.metadata).not.toHaveProperty('failedPhases');
    expect(selectToolReviewGateIds(stripped)).toEqual([STRUCTURAL]);
  });

  test('strip is inert for an unrelated review', () => {
    const review = identified(gateReview({ source: 'worker-report' }));
    expect(withoutStructuralFinding(review)).toBe(review);
  });

  test('strip is inert for an unmarked authored collision, retaining all original review fields', () => {
    const review = identified(authoredCollision());
    expect(hasStructuralFinding(review)).toBe(false);
    expect(withoutStructuralFinding(review)).toBe(review);
    expect(selectToolReviewGateIds(review)).toEqual([STRUCTURAL]);
  });

  test('structural membership requires the canonical id; legacy fallback requires both authority fields absent', () => {
    const legacy = gateReview({ source: 'other-source' }, [STRUCTURAL]);
    expect(hasStructuralFinding(legacy)).toBe(true);
    expect(hasStructuralFinding({ ...legacy, structuralGateIds: [] })).toBe(false);
    expect(hasStructuralFinding(authoredCollision())).toBe(false);
    const marked = composeStructuralReview(authoredCollision(), finding(STEP_1));
    expect(hasStructuralFinding(marked)).toBe(true);
    expect(hasStructuralFinding({ ...marked, gateIds: ['my-gate'] })).toBe(false);
    expect(hasStructuralFinding(undefined)).toBe(false);
  });
});

describe('a structural finding stands until an answer passes its section check', () => {
  const structural = (): GateReview => ({
    ...composeStructuralReview(undefined, finding(STEP_1)),
    nodeId: 'n1',
    kind: 'structural',
    phase: 'awaiting-verdict',
  });
  const HINT = finding(STEP_1).retryHints[0];
  const pass = {
    type: 'verdict' as const,
    at: 1,
    verdict: {
      verdict: 'PASS',
      rationale: 'fine by me',
      submission: { overall: 'PASS', rationale: 'fine by me' },
    } as unknown as ParsedGateVerdict,
  };

  test('the saved failure stands when the call graded no answer', () => {
    expect(standingStructuralFailures(structural())).toEqual([HINT]);
    expect(standingSectionFailure(structural(), undefined)).toBe(HINT);
  });

  test("this call's grade decides over the saved one", () => {
    expect(standingSectionFailure(structural(), { nodeId: 'n1' })).toBeUndefined();
    expect(standingSectionFailure(structural(), { nodeId: 'n1', failure: 'still short' })).toBe(
      'still short'
    );
    // A grade of another node says nothing about this review.
    expect(standingSectionFailure(structural(), { nodeId: 'n2' })).toBe(HINT);
  });

  test('a review whose finding was refreshed, or that never had one, is free to settle', () => {
    const { failedPhases: _dropped, ...metadata } = structural().metadata ?? {};
    expect(standingStructuralFailures({ ...structural(), metadata })).toEqual([]);
    expect(standingStructuralFailures(gateReview({ failedPhases: ['context'] }))).toEqual([]);
  });

  test('a PASS becomes a FAIL that names the sections, unless a failing check refuses it first', () => {
    const held = adjudicateReviewEvent(structural(), pass, 'missing');
    expect(held).toMatchObject({
      kind: 'accepted',
      failedGateIds: [PHASE_GUARD_GATE_ID],
      event: { verdict: { verdict: 'FAIL', rationale: 'missing' } },
    });
    // The same PASS with nothing standing goes through untouched.
    expect(adjudicateReviewEvent(structural(), pass)).toMatchObject({ event: pass });

    const failingCheck = {
      ...structural(),
      checkResults: [{ gateId: 'lint', passed: false, summary: 'exit 1' }],
    } as unknown as GateReview;
    expect(adjudicateReviewEvent(failingCheck, pass, 'missing')).toMatchObject({ event: pass });
  });

  test('a PASS with no report on a judged review is refused, and only while it can still answer', () => {
    // A context that names another node cannot be judged, so its adjudication refuses any verdict.
    const judged = {
      ...structural(),
      semanticContext: { nodeId: 'other' },
    } as unknown as GateReview;
    const refused = adjudicateReviewEvent(judged, pass, 'missing', 'n1');
    expect(refused).toMatchObject({ kind: 'refused' });
    const message = refused.kind === 'refused' ? refused.message : '';
    expect(message).toContain('missing');
    expect(message).toContain('No attempt was used.');
    expect(message).toContain('`node: n1`');
    // A FAIL is still the way to the retry limit, and past it the lifecycle owns the refusal.
    const fail = { ...pass, verdict: { ...pass.verdict, verdict: 'FAIL' as const } };
    expect(adjudicateReviewEvent(judged, fail, 'missing')).toMatchObject({ kind: 'accepted' });
    const exhausted = { ...judged, phase: 'exhausted' as const };
    expect(adjudicateReviewEvent(exhausted, pass, 'missing')).toMatchObject({ kind: 'accepted' });
    // A detached worker's result is corrected by the worker, not by this call.
    const detached = { ...judged, kind: 'detached' as const };
    const late = adjudicateReviewEvent(detached, pass, 'missing');
    expect(late.kind === 'refused' ? late.message : '').toContain('Send FAIL to ask the worker');
  });
});
