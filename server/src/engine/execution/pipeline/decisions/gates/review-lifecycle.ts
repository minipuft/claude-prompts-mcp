// @lifecycle canonical - Sole owner of a gate review's transitions and of its attempt counter.
/**
 * Review lifecycle (primitive rework row 3.2).
 *
 * Every way a review moves — a verdict, a detached node's replacement report, a `gate_action` —
 * is one transition of one table, decided here from the review's recorded `phase` and `kind`.
 * Before this, four paths each inferred where a review stood (a retry-limit comparison, a
 * `metadata.phase` string, a pending/deferred split) and each charged the attempt counter on its
 * own terms. The counter is now incremented in {@link advanceReview} and nowhere else.
 *
 * | phase                  | accepts                        | on it                                                    |
 * | ---------------------- | ------------------------------ | -------------------------------------------------------- |
 * | `awaiting-verdict`     | `verdict`                      | PASS → passed; FAIL → per enforcement, below             |
 * | `awaiting-replacement` | `replacement-report`           | reopened, awaiting a verdict on the new output           |
 * | `exhausted`            | `gate_action` (`retry`/`skip`)   | retry → reopened, counter 0; skip → cleared                |
 *
 * A blocking FAIL charges one attempt and lands on `exhausted` once `attemptCount` reaches
 * `maxAttempts`; otherwise a detached review awaits a replacement report and any other awaits
 * the next verdict (a current step's answer arrives on the same call as its verdict). An advisory
 * or informational FAIL charges the attempt and clears the review — unless the verdict grades no
 * answer (`unanswered`), when it is charged like a blocking one and the review stays open at that
 * count (R26): the count belongs to the node. Any other event is refused,
 * and so is a PASS over a check the review recorded as failing; a refusal charges nothing.
 *
 * A fresh verdict attempt is requested by `renewAttempt`, never issued here. Ordinary retries
 * request renewal immediately; detached retries wait until replacement output arrives. The
 * returned review keeps its frozen definitions and old pins until the caller applies the intent.
 * A FAIL sent alone drops old tool results; one sent with its answer keeps that answer's results.
 *
 * Pure: never mutates the review it is given; the caller persists what it returns.
 */

import { missingReviewCheckEvidence } from './ground-truth-coverage.js';

import type {
  GateReview,
  GateReviewHistoryEntry,
  GateReviewPhase,
} from '#shared/types/chain-execution.js';
import type {
  EnforcementMode,
  GateAction,
  ParsedVerdict,
  ReviewAttemptIntent,
} from './gate-enforcement-types.js';

/** What can happen to a review. `at` stamps the history entry the event leaves. */
export type ReviewEvent =
  | {
      readonly type: 'verdict';
      readonly verdict: ParsedVerdict;
      readonly at: number;
      /** This verdict relies on stored check results because it brings no answer to grade. */
      readonly answerless?: boolean;
      /** Neither the call nor the graded node carries an answer (R26). */
      readonly unanswered?: boolean;
      /** The gates a FAIL leaves failing, recorded with the attempt it spends. */
      readonly failedGateIds?: readonly string[];
    }
  | { readonly type: 'replacement-report'; readonly output: string }
  | { readonly type: 'gate_action'; readonly action: GateAction; readonly at: number };

/** Why an event was not applied. Nothing is charged or changed. */
export type ReviewRefusal = 'phase' | 'failing-check' | 'missing-check';

/**
 * The review after an event, and what the event did. `review: null` means the review is over and
 * the caller deletes it; `attempt` is the counter after the event (for a verdict, the attempt it
 * charged — which a PASS spends too, though the review it charged is gone).
 */
type ReviewAdvance = ReviewAttemptIntent &
  (
    | {
        readonly outcome: 'passed' | 'cleared';
        readonly review: null;
        readonly attempt: number;
      }
    | {
        readonly outcome: 'failed' | 'exhausted' | 'reopened';
        readonly review: GateReview;
        readonly attempt: number;
      }
    | {
        readonly outcome: 'refused';
        readonly reason: ReviewRefusal;
        readonly review: GateReview;
        readonly attempt: number;
      }
  );

/** The event types a review in `phase` accepts; every other one is refused. */
const ACCEPTS: Readonly<Record<GateReviewPhase, ReviewEvent['type']>> = {
  'awaiting-verdict': 'verdict',
  'awaiting-replacement': 'replacement-report',
  exhausted: 'gate_action',
};

/**
 * Apply `event` to `review`.
 *
 * @param enforcement - What a FAIL does, from `resolveEnforcementMode`; read only for a FAIL.
 */
export function advanceReview(
  review: GateReview,
  event: ReviewEvent,
  enforcement: EnforcementMode
): ReviewAdvance {
  if (ACCEPTS[review.phase] !== event.type) {
    return refuse(review, 'phase');
  }
  switch (event.type) {
    case 'verdict':
      return applyVerdict(review, event, enforcement);
    case 'replacement-report': {
      const { checkResults: _stale, ...kept } = review;
      const reopened: GateReview = {
        ...kept,
        reviewedOutput: event.output,
        phase: 'awaiting-verdict',
      };
      return {
        outcome: 'reopened',
        review: reopened,
        attempt: reopened.attemptCount,
        renewAttempt: true,
      };
    }
    case 'gate_action':
      return applyAction(review, event.action, event.at);
  }
}

function applyVerdict(
  review: GateReview,
  { verdict, at, answerless, unanswered, failedGateIds }: Extract<ReviewEvent, { type: 'verdict' }>,
  enforcement: EnforcementMode
): ReviewAdvance {
  if (verdict.verdict === 'PASS' && (review.checkResults ?? []).some((result) => !result.passed)) {
    return refuse(review, 'failing-check');
  }
  const attempt = review.attemptCount + 1;
  if (verdict.verdict === 'PASS') {
    if (answerless === true && missingReviewCheckEvidence(review).length > 0) {
      return refuse(review, 'missing-check');
    }
    return { outcome: 'passed', review: null, attempt };
  }
  if (enforcement !== 'blocking' && unanswered !== true) {
    return { outcome: 'cleared', review: null, attempt };
  }
  const charged: GateReview = {
    ...review,
    attemptCount: attempt,
    previousResponse: verdict.raw,
    history: [
      ...(review.history ?? []),
      {
        timestamp: at,
        status: 'fail',
        reasoning: verdict.rationale,
        reviewer: verdict.source,
        ...(failedGateIds !== undefined ? { failedGateIds } : {}),
      } satisfies GateReviewHistoryEntry,
    ],
  };
  if (attempt >= review.maxAttempts) {
    return { outcome: 'exhausted', review: { ...charged, phase: 'exhausted' }, attempt };
  }
  // Results graded on the answer this verdict brought describe the answer capture stores on
  // the same call, so they stay. A verdict sent alone opens an attempt with none recorded.
  const { checkResults: _stale, ...withoutResults } = charged;
  const renewed = answerless === true ? withoutResults : charged;
  return {
    outcome: 'failed',
    review: { ...renewed, phase: awaitingAnswer(review) },
    attempt,
    ...(review.kind === 'detached' ? {} : { renewAttempt: true as const }),
  };
}

function applyAction(review: GateReview, action: GateAction, at: number): ReviewAdvance {
  if (action === 'skip') {
    return { outcome: 'cleared', review: null, attempt: review.attemptCount };
  }
  const { checkResults: _stale, ...kept } = review;
  const reset: GateReview = {
    ...kept,
    attemptCount: 0,
    history: [
      ...(review.history ?? []),
      {
        timestamp: at,
        status: 'reset',
        reasoning: 'User requested retry after exhaustion',
      } satisfies GateReviewHistoryEntry,
    ],
  };
  return {
    outcome: 'reopened',
    review: { ...reset, phase: awaitingAnswer(review) },
    attempt: 0,
    ...(review.kind === 'detached' ? {} : { renewAttempt: true as const }),
  };
}

/** Where a review waits for its next answer: a detached node's comes as a separate report. */
function awaitingAnswer(review: GateReview): GateReviewPhase {
  return review.kind === 'detached' ? 'awaiting-replacement' : 'awaiting-verdict';
}

function refuse(review: GateReview, reason: ReviewRefusal): ReviewAdvance {
  return { outcome: 'refused', reason, review, attempt: review.attemptCount };
}
