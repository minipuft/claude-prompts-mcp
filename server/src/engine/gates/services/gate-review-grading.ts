// @lifecycle canonical - Grades a gate review's check-tier gates against one output.
import { physicalReviewDefinitionIndex } from '../../execution/pipeline/decisions/gates/frozen-review-definitions.js';
import { requiredToolReviewGateIds } from '../../execution/pipeline/decisions/gates/ground-truth-coverage.js';
import { selectToolReviewGateIds } from '../../execution/pipeline/decisions/gates/structural-review-composition.js';

import type { GateReview, GateReviewSemanticContext } from '#shared/types/chain-execution.js';
import type { StateStoreOptions } from '#shared/types/persistence.js';
import type { GateReviewEvidence } from './gate-review-evidence.js';

/**
 * Runs a review's ground-truth checks (`runGateReviewEvidence`, bound to the gate loader and the
 * executors at the composition root). `scope` is the verdict request's, for the shell executor's
 * gate master-switch read; `issuedDefinitions` is the review's own frozen authority, omitted on
 * legacy reviews.
 */
export type ReviewCheckRunner = (
  gateIds: string[],
  agentResponse: string,
  scope: StateStoreOptions | undefined,
  issuedDefinitions?: GateReviewSemanticContext['definitions']
) => Promise<Pick<GateReviewEvidence, 'checkResults' | 'section'>>;

/** A review with this call's check results on it, and what those checks printed for the reply. */
export interface GradedReview {
  readonly review: GateReview;
  /** The rendered check sections; '' when nothing ran. */
  readonly section: string;
}

/** The review as it stands: this call sent no answer for its checks to run on. */
export async function withoutGrading(review: GateReview): Promise<GradedReview> {
  return { review, section: '' };
}

export interface GradeReviewOptions {
  /**
   * What an inconsistent issued authority does here. `throw` surfaces it at once (a detached
   * review's caller expects that). `skip` grades nothing and hands the review on unchanged, so
   * the adjudication that follows refuses it by name instead of a grader throwing first.
   */
  readonly onInconsistentAuthority: 'throw' | 'skip';
}

/** A new reply must belong to the review. An explicit recheck can use its bound answer. */
export function resolveReviewCheckAnswer(
  review: GateReview,
  captured: { readonly nodeId: string; readonly content: string | undefined } | undefined,
  recheck: boolean
): string | undefined {
  if (review.phase !== 'awaiting-verdict') return undefined;
  if (captured?.nodeId === review.nodeId) {
    return review.semanticContext?.target?.content ?? captured.content;
  }
  if (recheck && captured === undefined && requiredToolReviewGateIds(review).length > 0) {
    return review.semanticContext?.target?.content;
  }
  return undefined;
}

/**
 * Run the review's check-tier gates (`shell_verify`, `script_tool`) against `output` and record
 * what they produced on the review. One grader for both verdict paths: a detached review grades
 * the node's RECORDED output, a step review grades the answer the verdict arrived with. With no
 * runner wired, the review is returned as it was, which the lifecycle then treats as a review
 * whose gates are all reminders; `scope` is read only when a runner is.
 */
export async function gradeReviewChecks(
  runner: ReviewCheckRunner | undefined,
  review: GateReview,
  output: string,
  scope: () => StateStoreOptions | undefined,
  options: GradeReviewOptions = { onInconsistentAuthority: 'throw' }
): Promise<GradedReview> {
  if (runner === undefined || review.phase !== 'awaiting-verdict') return { review, section: '' };
  let issued: GateReviewSemanticContext['definitions'] | undefined;
  try {
    issued = physicalReviewDefinitionIndex(review);
  } catch (error) {
    if (options.onInconsistentAuthority === 'throw') throw error;
    return { review, section: '' };
  }
  const { checkResults, section } = await runner(
    selectToolReviewGateIds(review),
    output,
    scope(),
    issued
  );
  return { review: checkResults.length > 0 ? { ...review, checkResults } : review, section };
}
