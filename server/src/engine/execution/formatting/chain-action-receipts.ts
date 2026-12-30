// @lifecycle canonical - Formats acknowledgements for accepted changes to a chain step.
import {
  describeSpentAttempts,
  PASS_NOT_SETTLED,
  SECTION_CHECK_FAILED,
} from '../pipeline/decisions/gates/describe-review-for-render.js';
import { standingStructuralFailures } from '../pipeline/decisions/gates/structural-review-composition.js';

import type { PromptRequestContext } from '../context/index.js';

import { attemptInHand, formatAttempt } from '#shared/utils/attempt-number.js';

/** The receipt follows the captured replacement, including replies that end at shell verification. */
export function correctionReceipt(context: PromptRequestContext, isComplete: boolean): string[] {
  const captured = context.state.session.capturedStep;
  if (captured?.replacedResponse !== true) {
    const kept = context.state.session.keptAnswerOrdinal;
    return kept === undefined ? [] : [`Step ${kept} kept its saved answer.`];
  }

  const lines = [`Saved the corrected answer for step ${captured.ordinal}.`];
  const grade = context.state.gates.answerGrade;
  if (
    context.state.gates.structuralCorrectionSettled === true &&
    grade?.kind === 'evaluated' &&
    grade.result.allPassed
  ) {
    lines.push('Required sections verified.');
  }
  const nextStep = context.sessionContext?.currentStep;
  if (!isComplete && nextStep !== undefined && nextStep > captured.ordinal) {
    lines.push(`Answer step ${nextStep} in a separate call.`);
  }
  return lines;
}

export function reviewSkipReceipt(context: PromptRequestContext): string[] {
  const shell = context.state.gates.shellVerificationSkip;
  if (shell?.step !== undefined) {
    const skipped = `Skipped the shell check for step ${shell.step}.`;
    return shell.heldForReview
      ? [skipped, `Step ${shell.step} is still waiting for its review.`]
      : [skipped];
  }
  return context.state.gates.reviewActionDetection === undefined
    ? []
    : ['Skipped the gate review.'];
}

export function savedReviewOffersVerdict(context: PromptRequestContext): boolean {
  if (context.state.gates.shellVerificationSkip?.heldForReview === true) return true;
  const captured = context.state.session.capturedStep;
  return (
    captured?.replacedResponse === true &&
    captured.nodeId === context.sessionContext?.pendingReview?.nodeId
  );
}

/** Show the review's outcome even when the shell reply ends the pipeline before review rendering. */
export function shellHeldReviewReceipt(context: PromptRequestContext): string[] {
  const verdict = context.state.gates.verdictDetection;
  const pending = context.sessionContext?.pendingReview;
  const failures = standingStructuralFailures(pending);
  // A PASS over missing sections settles nothing, whether or not a review was open to count it.
  const overruled =
    verdict !== undefined && context.getGateVerdict()?.overall === 'PASS' && failures.length > 0;
  const lines: string[] = [];
  if (verdict?.verdict === 'PASS' && !overruled) {
    lines.push(
      'Gate review accepted PASS for this answer. The shell check still holds the step. A resumed review may ask for another verdict.'
    );
  } else if (verdict?.verdict === 'FAIL' && !overruled) {
    lines.push('Gate verdict FAIL recorded.');
  }
  if (failures.length > 0) {
    lines.push(
      `${overruled ? `${PASS_NOT_SETTLED} ` : ''}${SECTION_CHECK_FAILED}`,
      failures.map((failure) => `- ${failure}`).join('\n')
    );
  }
  if (pending?.phase === 'exhausted') {
    lines.push('## Review Retry Limit Reached', describeSpentAttempts(pending));
  } else if (verdict !== undefined && pending?.nodeId === verdict.nodeId) {
    const next = attemptInHand(pending.attemptCount, pending.maxAttempts);
    lines.push(`**Gate Review Required** (${formatAttempt(next, pending.maxAttempts)})`);
  }
  return lines;
}
