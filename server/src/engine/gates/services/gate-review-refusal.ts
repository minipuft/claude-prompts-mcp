// @lifecycle canonical - Pure refusal wording for gate review transitions.
import { describeHandoffTrailer } from '../../execution/delegation/handoff-contract.js';
import {
  afterForm,
  buildVerdictForm,
  gateLabels,
  SECTION_CHECK_FAILED,
} from '../../execution/pipeline/decisions/gates/describe-review-for-render.js';
import { missingReviewCheckEvidence } from '../../execution/pipeline/decisions/gates/ground-truth-coverage.js';
import {
  describeSavedStep,
  readSavedStep,
} from '../../execution/pipeline/decisions/gates/saved-step.js';
import { projectFrozenReview } from '../../execution/pipeline/decisions/gates/semantic-review-context.js';

import type { GateReview } from '#shared/types/chain-execution.js';
import type { ChainSession } from '#shared/types/chain-session.js';
import type { GateAction } from '../../execution/pipeline/decisions/gates/gate-enforcement-types.js';
import type { ReviewRefusal } from '../../execution/pipeline/decisions/gates/review-lifecycle.js';
import type { resolveReviewTarget } from '../../execution/pipeline/decisions/gates/review-target.js';

import { attemptInHand, formatAttempt } from '#shared/utils/attempt-number.js';
import { ordinalOf } from '#shared/utils/node-order.js';

/** What a refused call reads. */
export interface RefusalText {
  readonly message: string;
  /** `message` up to the call it asks for, for a step that another call moves on. */
  readonly reason?: string;
}

/**
 * The sentence a refused event reads (`advanceReview` refused it, and nothing was charged).
 *
 * - `failing-check` — a PASS over a check the engine recorded as failing: the stage
 *   that runs a gate's `shell_verify` / `script_tool` criteria writes `checkResults`, and a model
 *   PASS over a recorded exit code is an unnoticed contradiction. `gate_action: skip` is the
 *   operator's override, behind exhaustion; a FAIL is the submitter agreeing with the check.
 *   `checkOutput` is what the checks printed when this call ran them, shown under the sentence.
 * - `missing-check` — a verdict sent alone requires a recorded result for every tool check.
 * - `phase` — the review is not waiting for this kind of call: an exhausted review answers only
 *   review-owned `gate_action` (`retry`/`skip`). Run-level abort bypasses review handling.
 */
export function describeRefusal(
  reason: ReviewRefusal,
  review: GateReview,
  checkOutput = ''
): RefusalText {
  if (reason === 'missing-check') {
    const missing = gateLabels(missingReviewCheckEvidence(review), review.prompts).join(', ');
    const why = `❌ Gate verdict refused: missing check results for ${missing}.`;
    return {
      reason: why,
      message: `${why} Resubmit the step's answer for verification before sending PASS.`,
    };
  }
  if (reason === 'failing-check') {
    const failed = (review.checkResults ?? []).filter((result) => !result.passed);
    const failedIds = [...new Set(failed.map((result) => result.gateId))];
    const gateIds = gateLabels(failedIds, review.prompts).join(', ');
    const summaries = failed.map((result) => result.summary).join('; ');
    const recovery =
      review.kind === 'detached'
        ? 'Submit FAIL to request a replacement worker result.'
        : "Fix the cause, then resubmit the step's answer.";
    const why = `❌ Gate verdict refused: ${gateIds} recorded a failing check (${summaries}).`;
    return {
      reason: why,
      message: `${why} ${recovery}${checkOutput === '' ? '' : `\n\n${checkOutput}`}`,
    };
  }
  const waitingFor: Record<GateReview['phase'], string> = {
    'awaiting-verdict': 'a gate_verdict',
    'awaiting-replacement': "the worker's replacement result",
    exhausted:
      'gate_action "retry" or "skip"; to stop the run, use gate_action "abort" with chain_id',
  };
  return {
    message:
      `❌ The gate review of node '${review.nodeId}' (${formatAttempt(attemptInHand(review.attemptCount, review.maxAttempts), review.maxAttempts)}) ` +
      `is waiting for ${waitingFor[review.phase]}. Nothing was recorded.`,
  };
}

/**
 * The refusal a PASS reads on a review that needs a written judgment, when it brought none that
 * grades and the saved answer still fails its section check. The sections come first: no rubric
 * was shown, so asking for the report would ask for a judgment of an answer that is due again.
 */
export function describePassOverSections(
  review: GateReview,
  sectionFailure: string,
  workerToken: string | undefined
): RefusalText {
  const recovery =
    review.kind === 'detached'
      ? 'Send FAIL to ask the worker for a replacement result.'
      : `Send the whole corrected answer as user_response alone, without a verdict.${describeHandoffTrailer(workerToken)}`;
  const reason = `❌ Gate verdict refused: ${SECTION_CHECK_FAILED} ${sectionFailure}`;
  return { reason, message: `${reason}\n\n${recovery} No attempt was used.` };
}

/** The sentence a call reads when no review answers it: a name the run lacks, or no open review. */
export function describeMissingReview(
  target: ReturnType<typeof resolveReviewTarget>,
  trailerNodeId: string | undefined,
  session: ChainSession
): string {
  if (target.kind === 'refuse' && target.reason === 'unknown-node') {
    return `❌ The reply names node '${trailerNodeId}', which this run does not have. Nothing was recorded.`;
  }
  if (target.kind === 'refuse' && target.reason === 'ambiguous') {
    const named = target.nodeIds.map((nodeId) => `'${nodeId}'`).join(', ');
    return `❌ Gate reviews are open on nodes ${named}; name the one this call answers with a HANDOFF RESULT trailer (\`node: <id>\`). Nothing was recorded.`;
  }
  if (trailerNodeId !== undefined) {
    return `❌ No gate review is open for node '${trailerNodeId}'. Nothing was recorded.`;
  }
  const nothingOpen =
    '❌ No gate review is open on this run, so there is nothing for this call to answer';
  const owed = describeFailedCheck(session);
  if (owed !== undefined) return `${nothingOpen}. ${owed} Nothing was recorded.`;
  const { nodes, currentNodeId } = session.state;
  const ordinal = currentNodeId === null ? -1 : ordinalOf(nodes, currentNodeId);
  return `${nothingOpen}${ordinal > 0 ? `; answer step ${ordinal} first` : ''}. Nothing was recorded.`;
}

/**
 * What a verdict sent alone reads when it was refused on an answered step. The refusal's own reason
 * always stands. Where a failed shell check holds the step, a better verdict would be taken and leave
 * the step held, so the reply asks for the check's call instead. An exhausted review comes before it.
 */
export function describeLoneVerdictRefusal(
  refusal: RefusalText,
  session: ChainSession,
  trailerNodeId: string | undefined
): string {
  const checked = session.pendingShellVerification?.nodeId;
  const owed = describeFailedCheck(session);
  if (checked === undefined || owed === undefined) return refusal.message;
  const review = session.reviews?.[checked];
  const elsewhere = trailerNodeId !== undefined && trailerNodeId !== checked;
  return review === undefined || review.phase === 'exhausted' || elsewhere
    ? refusal.message
    : `${refusal.reason ?? refusal.message.replace(/ Nothing was recorded\.$/, '')} ${owed} Nothing was recorded.`;
}

/** What the step a failed shell check holds owes; undefined when no check holds one. */
function describeFailedCheck(session: ChainSession): string | undefined {
  const nodeId = session.pendingShellVerification?.nodeId;
  if (nodeId === undefined) return undefined;
  const step = readSavedStep(session, nodeId);
  return `Step ${step.stepNumber} is not finished: ${describeSavedStep(step)}. Send ${step.call}.`;
}

/** The sentence a FAIL reads on a step with no gates: there is nothing for it to fail. */
export function describeGatelessStep(session: ChainSession, ordinal: number): string {
  const nothingToGrade = `❌ Step ${ordinal} carries no gates, so a FAIL verdict has nothing to grade`;
  const owed = describeFailedCheck(session);
  return owed === undefined
    ? `${nothingToGrade}; send its output as user_response without a gate_verdict. Nothing was recorded.`
    : `${nothingToGrade}. ${owed} Nothing was recorded.`;
}

/** The sentence a `gate_action` reads on a review that still has attempts left. */
export function describeInBudgetAction(
  action: GateAction,
  review: GateReview,
  session: ChainSession
): string {
  const { stepNumber, call } = readSavedStep(session, review.nodeId);
  return (
    `❌ gate_action "${action}" is accepted only on an exhausted review; the review of step ` +
    `${stepNumber} is on ${formatAttempt(attemptInHand(review.attemptCount, review.maxAttempts), review.maxAttempts)}. ` +
    `Send ${call} instead. Nothing was recorded.`
  );
}

/**
 * The sentence a refused verdict reads when the step its review grades has no answer. With attempts
 * left the verdict came alone; with none left the review takes no verdict, whatever came with it.
 */
export function describeUnansweredStep(session: ChainSession, nodeId: string): string {
  const { stepNumber, reviewSpent, call } = readSavedStep(session, nodeId);
  const why = reviewSpent
    ? 'has no saved answer, and its gate review has no attempts left, so it takes no verdict'
    : 'has no answer yet, so a gate_verdict alone has nothing to grade';
  const stop = reviewSpent ? ' To stop the run, use gate_action "abort" with chain_id.' : '';
  return `❌ Step ${stepNumber} ${why}. Send ${call}.${stop} Nothing was recorded.`;
}

/**
 * The refusal a verdict reads when it carries no report for a semantic gate the review requires
 * (R11.2): its matching `per_gate` entry has no `evaluation`.
 * Nothing is graded, so no attempt is spent and the captured target stays; the reply ends on the
 * review's own structured template, its binding already filled in. An exhausted review takes no
 * verdict at all (R9), so it reads the retry-limit sentence instead of an invitation to resubmit.
 */
export function describeMissingSemanticReport(review: GateReview, gateId: string): RefusalText {
  if (review.phase === 'exhausted') return describeRefusal('phase', review);
  const index = review.gateIds.indexOf(gateId) + 1;
  const form = buildVerdictForm(
    review.gateIds,
    review.prompts,
    new Map(Object.entries(review.gateTiers ?? {})),
    new Map((review.checkResults ?? []).map((result) => [result.gateId, result])),
    projectFrozenReview(review)
  );
  const why = `Semantic gate '${gateId}' needs gate_verdict.per_gate[${index}].evaluation; the submitted verdict carries none.`;
  return {
    reason: why,
    message: `${why} No attempt was used. Resubmit:\n\n\`\`\`\ngate_verdict=${form.template}\n\`\`\`${afterForm(form)}`,
  };
}
