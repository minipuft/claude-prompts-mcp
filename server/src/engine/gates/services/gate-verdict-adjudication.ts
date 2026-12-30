// @lifecycle canonical - Adjudicates server-owned findings within a review verdict.
import { describeMissingSemanticReport, describePassOverSections } from './gate-review-refusal.js';
import { physicalReviewDefinitionIndex } from '../../execution/pipeline/decisions/gates/frozen-review-definitions.js';
import { formatSemanticGateHint } from '../../execution/pipeline/decisions/gates/review-hints.js';
import {
  readSemanticReviewCriteria,
  resolvePinnedSemanticContext,
} from '../../execution/pipeline/decisions/gates/semantic-review-context.js';
import { PHASE_GUARD_GATE_ID } from '../../execution/pipeline/decisions/gates/structural-review-composition.js';
import {
  evaluateSemanticEvaluation,
  semanticAttributionFaults,
  semanticFailureReasons,
} from '../core/semantic-evaluation.js';

import type { GateReview } from '#shared/types/chain-execution.js';
import type { RefusalText } from './gate-review-refusal.js';
import type { SemanticGateSummaryFacts } from './gate-verdict-summary.js';
import type { ReviewEvent } from '../../execution/pipeline/decisions/gates/review-lifecycle.js';
import type { ParsedGateVerdict } from '../core/gate-verdict-contract.js';

type SemanticGateDecision =
  | ({ readonly kind: 'passed' } & SemanticGateSummaryFacts)
  | ({ readonly kind: 'failed'; readonly hint: string } & SemanticGateSummaryFacts)
  | ({ readonly kind: 'refused' } & RefusalText);

type AdjudicatedReviewEvent =
  | {
      readonly kind: 'accepted';
      readonly event: ReviewEvent;
      readonly review: GateReview;
      readonly failedGateIds: readonly string[];
      readonly semantic?: readonly SemanticGateSummaryFacts[];
    }
  | ({ readonly kind: 'refused' } & RefusalText);

/**
 * One adjudication seam for ordinary and detached verdicts; report data supplies no authority.
 * `sectionFailure` is what the answer still fails of its section check (`standingSectionFailure`);
 * `workerToken` is the trailer token of a delegated step, for the reply that asks for it again.
 */
export function adjudicateReviewEvent(
  review: GateReview,
  event: ReviewEvent,
  sectionFailure?: string,
  workerToken?: string
): AdjudicatedReviewEvent {
  const judged = adjudicateJudgment(review, event);
  return sectionFailure === undefined
    ? judged
    : holdForSections(review, event, judged, sectionFailure, workerToken);
}

/**
 * The verdict on a review whose sections still fail: a FAIL that spends one attempt, whatever the
 * reviewer said of the content, so repeating it reaches the retry limit and its `skip`. A written
 * judgment that came with it is kept.
 *
 * Where the review needs a written judgment and none came that grades, a PASS is refused and
 * spends nothing, as it is once the sections are in order. A FAIL needs none: no rubric is shown
 * while the answer is due again, and FAIL is the way to that retry limit.
 *
 * A PASS over a failing shell or script check, or on a review past its last attempt, is left as it
 * is: the lifecycle refuses it and names the reason.
 */
function holdForSections(
  review: GateReview,
  submitted: ReviewEvent,
  judged: AdjudicatedReviewEvent,
  failure: string,
  workerToken: string | undefined
): AdjudicatedReviewEvent {
  const checksPass = (review.checkResults ?? []).every((result) => result.passed);
  const refusesPass =
    judged.kind === 'refused' &&
    submitted.type === 'verdict' &&
    submitted.verdict.verdict === 'PASS' &&
    checksPass &&
    review.phase === 'awaiting-verdict';
  if (refusesPass) {
    return { kind: 'refused', ...describePassOverSections(review, failure, workerToken) };
  }
  const base =
    judged.kind === 'accepted'
      ? judged
      : { kind: judged.kind, event: submitted, review, failedGateIds: [] };
  const { event } = base;
  const overruled = event.type === 'verdict' && event.verdict.verdict === 'PASS' && checksPass;
  return {
    ...base,
    kind: 'accepted',
    failedGateIds: [...base.failedGateIds, PHASE_GUARD_GATE_ID],
    event: overruled
      ? { ...event, verdict: { ...event.verdict, verdict: 'FAIL', rationale: failure } }
      : event,
  };
}

function adjudicateJudgment(review: GateReview, event: ReviewEvent): AdjudicatedReviewEvent {
  if (event.type !== 'verdict') return { kind: 'accepted', event, review, failedGateIds: [] };
  const issued = review.semanticContext;
  if (issued === undefined) {
    return event.verdict.submission.per_gate?.some((entry) => entry.evaluation !== undefined) ===
      true
      ? {
          kind: 'refused',
          message: 'Open a fresh server-issued review, then capture the node.',
        }
      : { kind: 'accepted', event, review, failedGateIds: [] };
  }
  if (issued.nodeId !== review.nodeId) {
    return {
      kind: 'refused',
      message: 'Server review context names a different node; no attempt was charged.',
    };
  }
  let decisions: SemanticGateDecision[];
  try {
    decisions = Object.entries(physicalReviewDefinitionIndex(review) ?? {})
      .filter(([, snapshot]) => readSemanticReviewCriteria(snapshot).length > 0)
      .map(([gateId]) => adjudicateSemanticGate(review, event.verdict, gateId));
  } catch (error) {
    return {
      kind: 'refused',
      message: `Semantic review context unavailable: ${error instanceof Error ? error.message : 'unavailable context'}`,
    };
  }
  const refused = decisions.find((decision) => decision.kind === 'refused');
  if (refused !== undefined) return refused;
  const failed = decisions.filter((decision) => decision.kind === 'failed');
  const semantic = decisions.filter((decision) => decision.kind !== 'refused');
  if (failed.length === 0) return { kind: 'accepted', event, review, failedGateIds: [], semantic };
  const hints = failed.map((decision) => decision.hint);
  const verdict: ParsedGateVerdict = {
    ...event.verdict,
    verdict: 'FAIL',
    rationale: hints.join('; '),
  };
  return {
    kind: 'accepted',
    event: { ...event, verdict },
    review: { ...review, retryHints: [...new Set([...(review.retryHints ?? []), ...hints])] },
    failedGateIds: failed.map((decision) => decision.gateId),
    semantic,
  };
}

function adjudicateSemanticGate(
  review: GateReview,
  verdict: ParsedGateVerdict,
  gateId: string
): SemanticGateDecision {
  const issued = review.semanticContext;
  const index = review.gateIds.indexOf(gateId) + 1;
  if (issued === undefined || index === 0) {
    return {
      kind: 'refused',
      message: `Server semantic definition '${gateId}' is not available in this review.`,
    };
  }
  const expected = resolvePinnedSemanticContext(issued, gateId);
  const claim = verdict.submission.per_gate?.find((entry) => entry.index === index);
  const report = claim?.evaluation;
  const result = evaluateSemanticEvaluation(expected, report);
  const faults = semanticAttributionFaults(result);
  if (faults.some((entry) => entry.code === 'missing_report')) {
    return { kind: 'refused', ...describeMissingSemanticReport(review, gateId) };
  }
  if (faults.length > 0) {
    return {
      kind: 'refused',
      message: `Semantic report for '${gateId}' refused: ${faults.map((entry) => entry.message).join('; ')}. Capture the current attempt before reviewing it.`,
    };
  }
  const facts = { gateId, result, binding: expected.binding };
  if (result.passed && claim?.passed !== false) return { kind: 'passed', ...facts };
  return {
    kind: 'failed',
    ...facts,
    hint: result.passed
      ? formatSemanticGateHint(
          gateId,
          `held by explicit per-gate FAIL: ${claim?.rationale ?? verdict.rationale}`
        )
      : formatSemanticGateHint(gateId, `failed: ${semanticFailureReasons(result).join('; ')}`),
  };
}
