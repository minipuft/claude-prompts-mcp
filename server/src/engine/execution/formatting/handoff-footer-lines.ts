// @lifecycle canonical - The footer's `Next:` lines of a reply that hands its step to a sub-agent.
import { requestedVerdict } from './step-grading-lines.js';
import { getHandoffFooterInstruction } from '../delegation/strategy.js';

import type { DelegationProfile } from '#shared/types/index.js';
import type { PromptRequestContext } from '../context/index.js';

/** The handoff, then the call that brings its result, with the step's verdict when it asks one. */
export function buildHandoffFooterLines(
  context: PromptRequestContext,
  chainIdentifier: string,
  handoff: { readonly profile: DelegationProfile | undefined; readonly asksVerdict: boolean }
): readonly string[] {
  const prefix = getHandoffFooterInstruction(handoff.profile);
  // A detached step's instructions say not to wait, so its resume line carries no result.
  if (context.executionResults?.metadata?.['currentStepDetached'] === true) {
    return [
      `Next: ${prefix} (see instructions above), then, without waiting for it: chain_id="${chainIdentifier}"`,
    ];
  }
  const resume = `Next: ${prefix} (see instructions above), then: chain_id="${chainIdentifier}", user_response="<sub-agent result>"`;
  if (!handoff.asksVerdict) return [resume];
  const { form, reminderLines } = requestedVerdict(context);
  return [`${resume}, gate_verdict=${form}`, ...reminderLines];
}
