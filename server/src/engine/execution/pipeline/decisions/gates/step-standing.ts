// @lifecycle canonical - Where a held step stands, and the one call it takes next.
/**
 * A reply asks for its next call in up to three places: a sentence at the top, the review form and
 * the `Next:` line. All three read one {@link StepStanding}, and so does a reply that names what a
 * step owes without showing it (`saved-step.ts`), so none can ask for a call another rules out, or
 * for one the server refuses.
 *
 * Pure functions over plain data.
 */

import type { PendingShellVerificationSnapshot } from '#shared/types/chain-execution.js';

/**
 * Where a step stands. A failed typed check comes before the review: the answer it checks is due
 * again before any verdict on it counts. The rest follow what the open review accepts now, which
 * is not the same as whether an attempt was used: a correction already sent is an answer to judge.
 *
 * - `answer-due`: the run holds no answer from this step.
 * - `check-failed`: a corrected answer, sent alone, runs the typed check again.
 * - `check-spent`: the typed check has no attempts left, so only a `gate_action` moves it.
 * - `correction-due`: the review was failed or reopened and no answer came since, so a corrected
 *   one is asked for. A PASS sent alone is still accepted, unless a gate's own check failed or has
 *   not run.
 * - `sections-missing`: the saved answer fails its section check, which no verdict can settle.
 * - `review-open`: a verdict moves it, and so does a corrected answer with its verdict.
 * - `unjudged`: the verdict is all that is owed.
 */
export type StepStanding =
  | 'answer-due'
  | 'check-failed'
  | 'check-spent'
  | 'correction-due'
  | 'sections-missing'
  | 'review-open'
  | 'unjudged';

/** What the review open on a step takes next, as far as this module reads it. */
export interface OpenReviewFacts {
  /** Only `gate_action` moves it, and its own text names the moves. */
  readonly exhausted: boolean;
  /** An attempt was used. */
  readonly attempted: boolean;
  /** An answer is due before the verdict: none came since a FAIL, or a gate's check has not passed. */
  readonly answerDue: boolean;
  /** It takes an answer and a verdict on separate calls only. */
  readonly oneAtATime: boolean;
  /** The answer it holds fails its section check, so a PASS sent alone settles nothing. */
  readonly sectionsMissing: boolean;
}

/** The run's typed check, as far as this module reads it. */
export type PendingCheckFacts = Pick<
  PendingShellVerificationSnapshot,
  'nodeId' | 'attemptCount' | 'maxAttempts'
>;

/** Resolve where `nodeId` stands. */
export function resolveStepStanding(facts: {
  readonly nodeId: string | undefined;
  /** The run holds the step's own answer. */
  readonly answered: boolean;
  readonly pendingCheck: PendingCheckFacts | undefined;
  readonly review: OpenReviewFacts | undefined;
}): StepStanding {
  const { nodeId, answered, pendingCheck, review } = facts;
  // Only a graded answer lacks sections, so that finding stands for one even when it is not listed.
  if (!answered && review?.sectionsMissing !== true) return 'answer-due';
  // A check names the node it holds only once that node's answer failed it.
  if (pendingCheck?.nodeId !== undefined && pendingCheck.nodeId === nodeId) {
    return pendingCheck.attemptCount >= pendingCheck.maxAttempts ? 'check-spent' : 'check-failed';
  }
  if (review === undefined) return 'unjudged';
  if (review.sectionsMissing) return 'sections-missing';
  if (review.answerDue) return 'correction-due';
  return review.attempted && !review.oneAtATime ? 'review-open' : 'unjudged';
}

/** The fields the next call carries beside `chain_id`. */
export interface NextCall {
  readonly answer?: 'new' | 'corrected';
  readonly verdict?: true;
  /** A corrected answer may ride with the verdict, but is not asked for. */
  readonly replaceable?: true;
  readonly action?: true;
}

/** The one call each standing takes. */
const NEXT_CALL: Readonly<Record<StepStanding, NextCall>> = {
  'answer-due': { answer: 'new', verdict: true },
  'check-failed': { answer: 'corrected' },
  'check-spent': { action: true },
  'correction-due': { answer: 'corrected', verdict: true },
  'sections-missing': { answer: 'corrected', verdict: true },
  'review-open': { verdict: true, replaceable: true },
  unjudged: { verdict: true },
};

export function nextCallOf(standing: StepStanding): NextCall {
  return NEXT_CALL[standing];
}

/** Whether the typed check decides the next call, so a verdict and its form have no place yet. */
export function isHeldByCheck(standing: StepStanding | undefined): boolean {
  return standing === 'check-failed' || standing === 'check-spent';
}

/**
 * Whether a review with no attempts left takes `skip` as well as `retry`. `skip` goes on with the
 * saved answer, so the server refuses it on a step that has none.
 */
export function spentReviewTakesSkip(standing: StepStanding | undefined): boolean {
  return standing !== 'answer-due';
}

/** What a review with no attempts left accepts, in the words every reply holding one uses. */
export function describeSpentReviewChoice(standing: StepStanding | undefined): string {
  return spentReviewTakesSkip(standing)
    ? 'Choose a review `gate_action`: `retry`, or `skip` to accept the answer already given.'
    : 'No answer is saved, so there is nothing for `skip` to accept. Send `gate_action:"retry"`, then answer the step.';
}

/**
 * The sentence that opens a render of a step a failed typed check holds, so the step is not shown
 * as if nothing had been answered; empty for every other standing.
 */
export function failedCheckNotice(stepNumber: number, standing: StepStanding): string {
  if (!isHeldByCheck(standing)) return '';
  const saved = `Your answer to step ${stepNumber} is saved, but its shell check has not passed`;
  return standing === 'check-spent'
    ? `${saved} and has no attempts left. Send gate_action="retry" to have a corrected answer checked, or gate_action="skip" to go on with the saved one.`
    : `${saved}. Send the whole corrected answer in user_response, with no gate_verdict; the check runs on it again.`;
}

/** The answer slots a call's `user_response` shows. */
export interface AnswerSlots {
  readonly new: string;
  readonly corrected: string;
}

/** The `Next:` line for `standing`; `form` is the verdict object the step takes. */
export function nextCallLine(
  standing: StepStanding,
  chainId: string,
  form: string,
  slots: AnswerSlots
): string {
  const call = nextCallOf(standing);
  const parts = [
    `Next: chain_id="${chainId}"`,
    ...(call.answer === undefined ? [] : [`user_response="${slots[call.answer]}"`]),
    ...(call.verdict === true ? [`gate_verdict=${form}`] : []),
    ...(call.action === true ? ['gate_action="retry" | gate_action="skip"'] : []),
  ].join(', ');
  return call.replaceable === true
    ? `${parts} (to replace the saved answer, add user_response="${slots.corrected}")`
    : parts;
}
