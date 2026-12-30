// @lifecycle canonical - The footer lines that say how the answer a reply asks for will be graded.
/**
 * A gated step's reply asks for its verdict in one line, names the reminders that verdict covers,
 * and names the shell check that will run on the answer. PURE: each reads the call's context and
 * returns the lines to print.
 */

import { workerTokenFor } from '../delegation/handoff-contract.js';
import {
  answerSlotLine,
  inlineVerdictForm,
  reminderIdLine,
  semanticResumePointer,
} from '../pipeline/decisions/gates/describe-review-for-render.js';

import type { PromptRequestContext } from '../context/index.js';
import type { NamedReminder } from '../pipeline/decisions/gates/describe-review-for-render.js';

/**
 * The verdict a `Next:` line asks for, whoever answers the step, and the line naming the reminder
 * ids it covers. An open review lists its reminders beside its own form, so only a step's first
 * render names them here.
 */
export function requestedVerdict(context: PromptRequestContext): {
  readonly form: string;
  readonly reminderLines: readonly string[];
} {
  const review = context.sessionContext?.pendingReview;
  const underReview = context.hasPendingReview();
  const reminders = underReview ? [] : renderedReminders(context);
  const asksReminders = underReview
    ? Object.values(review?.gateTiers ?? {}).includes('reminder')
    : reminders.length > 0;
  return {
    form: inlineVerdictForm(asksReminders),
    reminderLines: reminders.length > 0 ? [reminderIdLine(reminders)] : [],
  };
}

/**
 * The `Next:` line of a reply that asks for a verdict, then the reminder ids it covers.
 *
 * A semantic review's resume is one line here: the review call to action above carries its
 * instructions and full resume fence, and a reply renders them once. The fallback offers the object
 * form, the only shape `gate_verdict` accepts and the object a semantic report extends
 * (`per_gate[i].evaluation`). A held delegated step is asked for its worker's block too, because
 * admission refuses an answer without it.
 */
export function verdictRequestLines(context: PromptRequestContext, chainId: string): string[] {
  const { form, reminderLines } = requestedVerdict(context);
  const review = context.sessionContext?.pendingReview;
  const workerToken = workerTokenFor(context.state.session.delegatedStep, review?.nodeId);
  const next =
    semanticResumePointer(review, chainId, workerToken) ??
    `Next: chain_id="${chainId}", user_response="${answerSlotLine('<your step output>', workerToken)}", gate_verdict=${form}`;
  return [next, ...reminderLines];
}

/**
 * The check that runs on the answer this reply asks for, so no step is graded unannounced. A
 * finished run, a review out of attempts and a saved result owing only its verdict ask for no answer.
 */
export function stepCheckLine(context: PromptRequestContext): string[] {
  const asksNoAnswer =
    context.state.session.chainComplete === true ||
    context.executionResults?.metadata?.['savedResult'] === 'unjudged' ||
    context.sessionContext?.pendingReview?.phase === 'exhausted';
  const check = asksNoAnswer ? undefined : context.state.gates.pendingShellVerification;
  if (check === undefined || check.attemptCount > 0) return [];
  const { maxAttempts, shellVerify } = check;
  return [
    `Check: \`${shellVerify.command}\` runs on your answer to this step ` +
      `(${maxAttempts} attempt${maxAttempts === 1 ? '' : 's'}).`,
  ];
}

/** The reminder gates the rendered step is graded on, as its guidance names them. */
function renderedReminders(context: PromptRequestContext): readonly NamedReminder[] {
  return (
    (context.executionResults?.metadata?.['reminders'] as readonly NamedReminder[] | undefined) ??
    []
  );
}
