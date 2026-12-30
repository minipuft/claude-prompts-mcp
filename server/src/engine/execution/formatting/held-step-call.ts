// @lifecycle canonical - The one call a held step's reply asks for, as a form and as a `Next:` line.
/**
 * The review form and the footer print the same call. Both read the standing the render recorded,
 * so the fields they ask for cannot differ.
 */
import { requestedVerdict } from './step-grading-lines.js';
import {
  describeHandoffTrailer,
  withHandoffTrailer,
  workerTokenFor,
} from '../delegation/handoff-contract.js';
import {
  afterForm,
  answerSlotLine,
  CORRECTED_ANSWER_SLOT,
  describeOpenReview,
  OVERALL_VERDICT_GUIDE,
  PASS_NOT_SETTLED,
  SECTION_CHECK_FAILED,
  semanticResumePointer,
} from '../pipeline/decisions/gates/describe-review-for-render.js';
import {
  isHeldByCheck,
  nextCallLine,
  nextCallOf,
  resolveStepStanding,
  spentReviewTakesSkip,
} from '../pipeline/decisions/gates/step-standing.js';

import type { PromptRequestContext } from '../context/index.js';
import type { VerdictForm } from '../pipeline/decisions/gates/describe-review-for-render.js';
import type { StepStanding } from '../pipeline/decisions/gates/step-standing.js';

const NEW_ANSWER_SLOT = '<your step output>';

/**
 * Where the rendered step stands. A reply that shows a review without rendering its step (a blocked
 * response) records none; its review was opened over an answer, so the review itself says what that
 * answer owes.
 */
export function standingOf(context: PromptRequestContext): StepStanding | undefined {
  const recorded = context.executionResults?.metadata?.['standing'] as StepStanding | undefined;
  const review = context.sessionContext?.pendingReview;
  if (recorded !== undefined || review === undefined) return recorded;
  return resolveStepStanding({
    nodeId: review.nodeId,
    answered: true,
    pendingCheck: context.state.gates.pendingShellVerification,
    review: describeOpenReview(review),
  });
}

/** The step's verdict is all that is owed: the review form above already asks for it. */
function owesOnlyVerdict(standing: StepStanding | undefined): boolean {
  return standing === 'unjudged' || standing === 'review-open';
}

/**
 * The `Next:` line of a step whose answer is saved, never asking for a first answer. A semantic
 * review words its own line unless a typed check holds the step. A run's last step carries none
 * while a review of it is open (R96, P4.119): the review form is the whole call to action.
 */
export function heldStepLines(
  context: PromptRequestContext,
  chainId: string,
  standing: StepStanding
): readonly string[] {
  const { currentStep, totalSteps, pendingReview } = context.sessionContext ?? {};
  const formShown = pendingReview !== undefined && !isHeldByCheck(standing);
  if ((formShown || owesOnlyVerdict(standing)) && currentStep === totalSteps) return [];
  const { form, reminderLines } = requestedVerdict(context);
  const delegated = context.state.session.delegatedStep;
  const nodeId = pendingReview?.nodeId ?? context.sessionContext?.currentNodeId ?? undefined;
  const workerToken = workerTokenFor(delegated, nodeId);
  const next = nextCallLine(standing, chainId, form, {
    new: answerSlotLine(NEW_ANSWER_SLOT, workerToken),
    corrected: answerSlotLine(CORRECTED_ANSWER_SLOT, workerToken),
  });
  if (isHeldByCheck(standing)) return [next];
  return [semanticResumePointer(pendingReview, chainId, workerToken) ?? next, ...reminderLines];
}

/** The moves a review with no attempts left takes, and the run-level stop that is always there. */
export function spentReviewLines(chainId: string, standing: StepStanding | undefined): string {
  const moves = `gate_action="retry"${spentReviewTakesSkip(standing) ? ' | gate_action="skip"' : ''}`;
  return `Next: chain_id="${chainId}", ${moves}\nStop the whole run at any time: chain_id="${chainId}", gate_action="abort". No node, trailer or report is required.`;
}

/** The `Next:` line of a run held open past its last step, when a worker's result is what it needs. */
export function heldRunLines(context: PromptRequestContext): string[] {
  const next = context.executionResults?.metadata?.['heldRunNext'];
  return typeof next === 'string' ? [next] : [];
}

/**
 * What a review form says before its fence, for each standing that has a form. `block` names the
 * worker's block a handed-off answer ends with; it stands before the sentence that leads into the
 * fence.
 */
function formLead(standing: StepStanding, sentPass: boolean, block: string): string {
  switch (standing) {
    case 'answer-due':
      return `${block} Answer the step, review your answer against the gates, then submit both:`.trim();
    case 'sections-missing':
      return `${sentPass ? `${PASS_NOT_SETTLED} ` : ''}${SECTION_CHECK_FAILED} Send the whole corrected answer; its sections are checked again before the verdict counts. A verdict without it accepts nothing and can spend an attempt.${block}`;
    case 'correction-due':
      return `The saved answer has not passed its review.${block} Send the whole corrected answer with your verdict on it:`;
    default:
      return 'Review the saved answer against the gates, then submit:';
  }
}

/** The review form: what to do, the call to send, and how to answer it. */
export function renderReviewForm(
  form: VerdictForm,
  call: {
    readonly chainId: string;
    readonly standing: StepStanding;
    readonly workerToken: string | undefined;
    /** This call sent a PASS, which the form says did not settle missing sections. */
    readonly sentPass: boolean;
  }
): string {
  const { chainId, standing, workerToken } = call;
  const { answer } = nextCallOf(standing);
  const slot = answer === 'corrected' ? CORRECTED_ANSWER_SLOT : NEW_ANSWER_SLOT;
  const fence = [
    `chain_id="${chainId}"`,
    ...(answer === undefined ? [] : [`user_response="${withHandoffTrailer(slot, workerToken)}"`]),
    `gate_verdict=${form.template}`,
  ].join('\n');
  const trailer = answer === undefined ? '' : describeHandoffTrailer(workerToken);
  return `${formLead(standing, call.sentPass, trailer)}\n\n\`\`\`\n${fence}\n\`\`\`\n\n${OVERALL_VERDICT_GUIDE}${afterForm(form)}`;
}
