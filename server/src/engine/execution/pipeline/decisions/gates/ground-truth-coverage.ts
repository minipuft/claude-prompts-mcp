// @lifecycle canonical - Decides whether ground-truth verification clears a gate review.
/**
 * Ground-truth coverage decision.
 *
 * "Has this pending gate review already been satisfied by running something?" is
 * gate-verdict domain work — it decides a gate is cleared — so it belongs beside the
 * other gate-enforcement decisions rather than inside the stage that renders reviews.
 *
 * It is a **function, not a method on `GateEnforcementAuthority`**, and deliberately so.
 * The authority is stateful (it caches an enforcement decision and holds the session
 * store) and reaches stages as an optional `context.gateEnforcement`. This decision is
 * stateless and is needed on a path that must work whether or not an authority instance
 * was wired: routing it through the instance would mean a pending review silently fails
 * to auto-clear wherever the port is unset. Per the layer model a stateless decision is a
 * pure utility, and `architecture.md` imports pure functions directly rather than
 * injecting them.
 */

import { readSemanticReviewCriteria } from './semantic-review-context.js';
import { selectToolReviewGateIds } from './structural-review-composition.js';

import type { GateReview } from '#shared/types/chain-execution.js';
import type { GroundTruthCoverage, GroundTruthCoverageInput } from './gate-enforcement-types.js';

/** The tier declares which evidence a review requires. */
export function requiredToolReviewGateIds(review: GateReview): string[] {
  return selectToolReviewGateIds(review).filter((gateId) => review.gateTiers?.[gateId] === 'check');
}

/** Results may still describe the previous answer while a renewed attempt waits for capture. */
export function missingReviewCheckEvidence(review: GateReview): string[] {
  const required = requiredToolReviewGateIds(review);
  if (review.semanticContext !== undefined && review.semanticContext.target === undefined) {
    return required;
  }
  const results = review.checkResults ?? [];
  return required.filter((gateId) => !results.some((result) => result.gateId === gateId));
}

/**
 * Decide whether ground-truth verification alone clears a pending review.
 *
 * Clears only when this request actually ran verifications, every one passed, and the
 * gates verified here plus any an earlier stage verified cover every gate the review is
 * waiting on. Partial coverage falls through to normal review: a gate with no
 * ground-truth criteria has been checked by nothing, and a passing sibling does not speak
 * for it.
 *
 * **Mechanism-agnostic by construction.** It reads `gateId` and `passed` for tool outcomes, so
 * `shell_verify` exit codes and `script_tool` structured verdicts feed it unchanged and a
 * third mechanism would too. Required semantic criteria come from frozen review definitions,
 * independently of those results. The name said "shell" until 2026-08-19 purely because shell
 * was the only mechanism that existed.
 */
export function resolveGroundTruthCoverage(input: GroundTruthCoverageInput): GroundTruthCoverage {
  const priorVerified = input.priorVerifiedGateIds ?? [];

  if (input.results.length === 0) {
    return {
      satisfied: false,
      verifiedGateIds: [...new Set(priorVerified)],
      reason: 'No ground-truth criteria ran for this review',
    };
  }

  const verifiedGateIds = [
    ...new Set([...input.results.map((result) => result.gateId), ...priorVerified]),
  ];

  const failedGateIds = [
    ...new Set(input.results.filter((result) => !result.passed).map((result) => result.gateId)),
  ];
  if (failedGateIds.length > 0) {
    return {
      satisfied: false,
      verifiedGateIds,
      reason: `Ground-truth verification failed for ${failedGateIds.join(', ')}`,
    };
  }

  const semanticGateIds = input.requiredGateIds.filter((id) => {
    const snapshot = input.reviewDefinitions?.[id];
    return snapshot !== undefined && readSemanticReviewCriteria(snapshot).length > 0;
  });
  if (semanticGateIds.length > 0) {
    return {
      satisfied: false,
      verifiedGateIds,
      reason: `Ground-truth verification cannot satisfy semantic reports required by ${semanticGateIds.join(', ')}`,
    };
  }

  const uncovered = input.requiredGateIds.filter((id) => !verifiedGateIds.includes(id));
  if (uncovered.length > 0) {
    return {
      satisfied: false,
      verifiedGateIds,
      reason: `Ground-truth verification does not cover ${uncovered.join(', ')}`,
    };
  }

  if (input.structuralPending === true) {
    return {
      satisfied: false,
      verifiedGateIds,
      reason: 'Structural verification is still pending; passing tool checks do not clear it',
    };
  }

  return {
    satisfied: true,
    verifiedGateIds,
    reason: 'Every required gate passed ground-truth verification',
  };
}
