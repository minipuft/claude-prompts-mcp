// @lifecycle canonical - What a reply asks for once a handed-off step's result is saved.
/**
 * A reply about a saved result says two things: a sentence at the top and the `Next:` line. Both
 * read the one {@link SavedResultStanding}, so neither can ask for a call the other rules out.
 *
 * Pure functions over plain data, like the rest of `delegation/`.
 */

import { handoffNodeToken } from './handoff-contract.js';

import type { PendingShellVerificationSnapshot } from '#shared/types/chain-execution.js';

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
