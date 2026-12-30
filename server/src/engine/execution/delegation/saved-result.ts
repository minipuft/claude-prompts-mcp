// @lifecycle canonical - Whether a handed-off step still needs its worker, and what is said if not.
/**
 * Once a worker's result is saved, a reply that shows the step again must not hand it off a second
 * time. It opens with a sentence naming what is owed on that result, read from the same
 * `StepStanding` as the review form and the `Next:` line.
 *
 * Pure functions over plain data, like the rest of `delegation/`.
 */

import { handoffNodeToken } from './handoff-contract.js';
import { failedCheckNotice } from '../pipeline/decisions/gates/step-standing.js';

import type { OpenReviewFacts, StepStanding } from '../pipeline/decisions/gates/step-standing.js';

import { UNANSWERED_STEPS } from '#shared/utils/constants.js';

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
  /** What is owed on the saved answer, said before the step is shown; empty when nothing is. */
  readonly notice: string;
}

/**
 * Whether a render still hands its step to a worker, or the step's result is saved and something
 * else is owed on it. A failed review never hands a step off, and an exhausted one names its own
 * two moves.
 */
export function resolveHandoff(
  step:
    | { readonly delegated?: boolean; readonly nodeId?: string; readonly stepNumber: number }
    | undefined,
  standing: StepStanding,
  review: OpenReviewFacts | undefined
): ResolvedHandoff {
  if (step === undefined) return { workerOwed: false, notice: '' };
  if (step.delegated !== true) {
    return { workerOwed: false, notice: failedCheckNotice(step.stepNumber, standing) };
  }
  if (standing === 'answer-due') return { workerOwed: review?.attempted !== true, notice: '' };
  if (review?.exhausted === true) return { workerOwed: false, notice: '' };
  return { workerOwed: false, notice: savedResultNotice(step, standing, review?.oneAtATime) };
}

/** The sentence that stands where the handoff was. */
export function savedResultNotice(
  step: { readonly nodeId?: string; readonly stepNumber: number },
  standing: Exclude<StepStanding, 'answer-due'>,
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
      return `${saved}, but its review lists missing sections. ${again} send ${whole}, ${oneAtATime ? alone : together}.`;
    case 'review-open':
      return `${saved} and its review is still open. ${again} send your gate_verdict on it, or ${whole}, ${together}.`;
    case 'unjudged':
      return `${saved}. ${again} review that result.`;
  }
}
