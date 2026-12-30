// @lifecycle canonical - What a reply asks for once a handed-off step's result is saved.
/**
 * A reply about a saved result says two things: a sentence at the top and the `Next:` line. Both
 * read the one {@link SavedResultStanding}, so neither can ask for a call the other rules out.
 *
 * Pure functions over plain data, like the rest of `delegation/`.
 */

import { handoffNodeToken } from './handoff-contract.js';

import type { PendingShellVerificationSnapshot } from '#shared/types/chain-execution.js';

import { UNANSWERED_STEPS } from '#shared/utils/constants.js';

/**
 * Where a saved result stands. A failed typed check comes first: the answer it checks is due again
 * before any verdict on it counts. The rest follow what the open review accepts now, which is not
 * the same as whether an attempt was used: a correction already sent is an answer to judge.
 *
 * - `check-failed`: a corrected result, sent alone, runs the check again.
 * - `check-spent`: the check has no attempts left, so only a `gate_action` moves it.
 * - `correction-due`: the review was failed or reopened and holds no answer it can pass.
 * - `sections-missing`: the review lists sections the result lacked when it was graded.
 * - `review-open`: a verdict moves it, and so does a corrected result with its verdict.
 * - `unjudged`: the verdict is all that is owed.
 */
export type SavedResultStanding =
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
  /** It holds no answer a verdict could pass: none was sent since it failed, or none was checked. */
  readonly answerDue: boolean;
  /** It takes a result and a verdict on separate calls only. */
  readonly oneAtATime: boolean;
  /** A check recorded on the answer it holds is failing, so a PASS sent alone is refused. */
  readonly checkFailing: boolean;
  readonly sectionsMissing: boolean;
}

/** The run's typed check, as far as this module reads it. */
export type PendingCheckFacts = Pick<
  PendingShellVerificationSnapshot,
  'nodeId' | 'attemptCount' | 'maxAttempts'
>;

/** Resolve where the saved result of `nodeId` stands. */
export function resolveSavedResultStanding(facts: {
  readonly nodeId: string | undefined;
  readonly pendingCheck: PendingCheckFacts | undefined;
  readonly review: OpenReviewFacts | undefined;
}): SavedResultStanding {
  const { nodeId, pendingCheck, review } = facts;
  // A check names the node it holds only once that node's answer failed it.
  if (pendingCheck?.nodeId !== undefined && pendingCheck.nodeId === nodeId) {
    return pendingCheck.attemptCount >= pendingCheck.maxAttempts ? 'check-spent' : 'check-failed';
  }
  if (review === undefined) return 'unjudged';
  if (review.answerDue) return 'correction-due';
  // Once an attempt is used the sections named may be those of an earlier result, not this one.
  if (review.sectionsMissing && !review.attempted) return 'sections-missing';
  const takesBoth = !review.oneAtATime && (review.attempted || review.checkFailing);
  return takesBoth ? 'review-open' : 'unjudged';
}

/** Whether the run holds only the server's placeholder for this step's answer. */
export function isUnanswered(chainContext: Record<string, unknown>, stepNumber: number): boolean {
  const unanswered = (Reflect.get(chainContext, UNANSWERED_STEPS) ?? []) as readonly number[];
  return unanswered.includes(stepNumber);
}

/** Whether the run holds the step's own answer. */
export function hasSavedAnswer(
  chainContext: Record<string, unknown>,
  stepNumber: number | undefined
): boolean {
  if (stepNumber === undefined || isUnanswered(chainContext, stepNumber)) return false;
  const results = chainContext['step_results'] as Record<string, string> | undefined;
  return results?.[String(stepNumber)] !== undefined;
}

/** What a render says about its step's handoff. */
export interface ResolvedHandoff {
  /** The step still has to be handed to a worker. */
  readonly workerOwed: boolean;
  /** The sentence that stands where the handoff was; empty when there is none. */
  readonly notice: string;
  /** Where the saved result stands, for the footer's `Next:` line; absent when that says nothing. */
  readonly savedResult?: SavedResultStanding;
}

/**
 * Whether a render still hands its step to a worker, or the step's result is saved and something
 * else is owed on it. A failed review never hands a step off, and an exhausted one names its own
 * two moves.
 */
export function resolveHandoff(
  step:
    | {
        readonly delegated?: boolean;
        readonly await?: string;
        readonly nodeId?: string;
        readonly stepNumber: number;
      }
    | undefined,
  facts: {
    readonly answered: boolean;
    readonly pendingCheck: PendingCheckFacts | undefined;
    readonly review: OpenReviewFacts | undefined;
  }
): ResolvedHandoff {
  if (step?.delegated !== true) return { workerOwed: false, notice: '' };
  if (!facts.answered) {
    return { workerOwed: facts.review?.attempted !== true, notice: '' };
  }
  if (facts.review?.exhausted === true) return { workerOwed: false, notice: '' };
  const standing = resolveSavedResultStanding({ ...facts, nodeId: step.nodeId });
  return {
    workerOwed: false,
    notice: savedResultNotice(step, standing, facts.review?.oneAtATime),
    // A detached step's verdict is routed by the trailer its review shows, so no `Next:` here.
    savedResult: step.await === 'run' ? undefined : standing,
  };
}

/** The sentence that stands where the handoff was. */
export function savedResultNotice(
  step: { readonly nodeId?: string; readonly stepNumber: number },
  standing: SavedResultStanding,
  oneAtATime = false
): string {
  const saved = `The sub-agent's result for step ${step.stepNumber} is saved`;
  const again = 'Do not hand the step off again;';
  const whole = `the whole corrected result in user_response, ending with its HANDOFF RESULT block (\`node: ${handoffNodeToken(step)}\`)`;
  const alone = 'with no gate_verdict';
  const together = 'with your gate_verdict on it in the same call';
  switch (standing) {
    case 'check-failed':
      return `${saved}, but a check on it has not passed. ${again} send ${whole}, ${alone}.`;
    case 'check-spent':
      return `${saved}, but a check on it has not passed and has no attempts left. ${again} send gate_action="retry" to have a corrected result checked, or gate_action="skip" to go on with the saved one.`;
    case 'correction-due':
      return `${saved}, but its review did not pass. ${again} send ${whole}, ${oneAtATime ? alone : together}.`;
    case 'sections-missing':
      return oneAtATime
        ? `${saved}, but its review lists missing sections. ${again} review that result first. A corrected result is a separate call, after a FAIL.`
        : `${saved}, but its review lists missing sections. ${again} send ${whole}, ${together}.`;
    case 'review-open':
      return `${saved} and its review is still open. ${again} send your gate_verdict on it, or ${whole}, ${together}.`;
    case 'unjudged':
      return `${saved}. ${again} review that result.`;
  }
}

/** The `Next:` line that asks for the same thing; `form` is the verdict object the step takes. */
export function savedResultNext(
  standing: SavedResultStanding,
  chainId: string,
  form: string
): string {
  const resume = `Next: chain_id="${chainId}"`;
  const corrected = 'user_response="<whole corrected sub-agent result>"';
  const verdict = `gate_verdict=${form}`;
  switch (standing) {
    case 'check-failed':
      return `${resume}, ${corrected}`;
    case 'check-spent':
      return `${resume}, gate_action="retry" | gate_action="skip"`;
    case 'correction-due':
    case 'sections-missing':
      return `${resume}, ${corrected}, ${verdict}`;
    case 'review-open':
      return `${resume}, ${verdict} (to replace the saved result, add ${corrected})`;
    case 'unjudged':
      return `${resume}, ${verdict}`;
  }
}
