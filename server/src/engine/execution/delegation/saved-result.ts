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
 * before any verdict on it counts.
 *
 * - `check-failed`: a corrected result, sent alone, runs the check again.
 * - `check-spent`: the check has no attempts left, so only a `gate_action` moves it.
 * - `sections-missing` / `review-failed`: a corrected result, with the verdict on it.
 * - `unjudged`: the verdict is all that is owed.
 */
export type SavedResultStanding =
  'check-failed' | 'check-spent' | 'sections-missing' | 'review-failed' | 'unjudged';

/** The run's typed check, as far as this module reads it. */
export type PendingCheckFacts = Pick<
  PendingShellVerificationSnapshot,
  'nodeId' | 'attemptCount' | 'maxAttempts'
>;

/** Resolve where the saved result of `nodeId` stands. */
export function resolveSavedResultStanding(facts: {
  readonly nodeId: string | undefined;
  readonly pendingCheck: PendingCheckFacts | undefined;
  readonly sectionsMissing: boolean;
  readonly reviewFailed: boolean;
}): SavedResultStanding {
  const { nodeId, pendingCheck } = facts;
  // A check names the node it holds only once that node's answer failed it.
  if (pendingCheck?.nodeId !== undefined && pendingCheck.nodeId === nodeId) {
    return pendingCheck.attemptCount >= pendingCheck.maxAttempts ? 'check-spent' : 'check-failed';
  }
  if (facts.sectionsMissing) return 'sections-missing';
  return facts.reviewFailed ? 'review-failed' : 'unjudged';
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
  /** What the render reports for the footer's `Next:` line. */
  readonly report: { readonly savedResult?: SavedResultStanding };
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
    readonly sectionsMissing: boolean;
    readonly reviewFailed: boolean;
    readonly reviewExhausted: boolean;
  }
): ResolvedHandoff {
  if (step?.delegated !== true) return { workerOwed: false, notice: '', report: {} };
  if (!facts.answered) return { workerOwed: !facts.reviewFailed, notice: '', report: {} };
  if (facts.reviewExhausted) return { workerOwed: false, notice: '', report: {} };
  const standing = resolveSavedResultStanding({ ...facts, nodeId: step.nodeId });
  return {
    workerOwed: false,
    notice: savedResultNotice(step, standing),
    // A detached step's verdict is routed by the trailer its review shows, so no `Next:` here.
    report: step.await === 'run' ? {} : { savedResult: standing },
  };
}

/** The sentence that stands where the handoff was. */
export function savedResultNotice(
  step: { readonly nodeId?: string; readonly stepNumber: number },
  standing: SavedResultStanding
): string {
  const saved = `The sub-agent's result for step ${step.stepNumber} is saved`;
  const again = 'Do not hand the step off again;';
  const corrected = `send the whole corrected result in user_response, ending with its HANDOFF RESULT block (\`node: ${handoffNodeToken(step)}\`)`;
  switch (standing) {
    case 'check-failed':
      return `${saved}, but a check on it has not passed. ${again} ${corrected}, with no gate_verdict.`;
    case 'check-spent':
      return `${saved}, but a check on it has not passed and has no attempts left. ${again} send gate_action="retry" to have a corrected result checked, or gate_action="skip" to go on without the check.`;
    case 'sections-missing':
      return `${saved}, but it does not pass its section check. ${again} ${corrected}.`;
    case 'review-failed':
      return `${saved}, but its review did not pass. ${again} ${corrected}.`;
    case 'unjudged':
      return `${saved}. ${again} review that result.`;
  }
}

/** The `Next:` line that asks for the same thing. */
export function savedResultNext(standing: SavedResultStanding, chainId: string): string {
  const resume = `Next: chain_id="${chainId}"`;
  const corrected = 'user_response="<whole corrected sub-agent result>"';
  const verdict = 'gate_verdict={"overall": "PASS|FAIL", "rationale": "<why>"}';
  switch (standing) {
    case 'check-failed':
      return `${resume}, ${corrected}`;
    case 'check-spent':
      return `${resume}, gate_action="retry" | gate_action="skip"`;
    case 'sections-missing':
    case 'review-failed':
      return `${resume}, ${corrected}, ${verdict}`;
    case 'unjudged':
      return `${resume}, ${verdict}`;
  }
}
