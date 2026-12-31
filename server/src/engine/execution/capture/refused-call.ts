// @lifecycle canonical - What a refused call says it recorded.
/**
 * Every refusal of a run's call ends on "Nothing was recorded". A call can carry several things, and
 * the run takes some before a later one is refused: unknowns are recorded ahead of the verdict and
 * the `gate_action` sent with them, so a refusal does not lose them. The stage that takes a thing
 * notes it here, and the pipeline names it in the refusal, whichever stage wrote that. A refusal
 * worded another way would escape this, so `refused-call.test.ts` fails on one.
 */

import type { PromptRequestContext } from '../context/index.js';

/** The words every refusal in `src/engine` uses. */
export const NOTHING_RECORDED = 'Nothing was recorded';

/** Note that the run took `what` from this call, in the words a refusal names it by. */
export function keepFromCall({ state }: PromptRequestContext, what: string): void {
  state.session.keptFromCall = [...new Set([...(state.session.keptFromCall ?? []), what])];
}

/**
 * Note that the run took the `gates` of this call: they joined the step's review, or the run now
 * owns them for a later step. A call that sent none keeps none. Given the gates a review was opened
 * with, only when one of them was sent by id on this call.
 */
export function keepSentGates(context: PromptRequestContext, opened?: readonly string[]): void {
  const sent = (context.mcpRequest.gates ?? []).map((gate) =>
    typeof gate === 'string' ? gate : 'id' in gate ? gate.id : undefined
  );
  const kept = opened === undefined ? sent : opened.filter((id) => sent.includes(id));
  if (kept.length > 0) keepFromCall(context, 'the gates you sent');
}

/** `refusal`, with what the run did take from the call named in it. PURE. */
export function nameWhatWasKept(refusal: string, kept: readonly string[] = []): string {
  if (kept.length === 0) return refusal;
  const all = [kept.slice(0, -1).join(', '), kept.at(-1)].filter(Boolean).join(' and ');
  return refusal.replaceAll(NOTHING_RECORDED, `${NOTHING_RECORDED} except ${all}`);
}
