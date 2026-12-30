// @lifecycle canonical - Whether the review of a step its shell check still holds was already skipped.
/**
 * A step can wait on its gate review and on its `:: verify:` check. Skipping the review first moves
 * nothing, and the check keeps the reason (`heldAdvance`). While that answer stands, a call that
 * brings neither a new answer nor a verdict opens no second review of it, so skipping the check too
 * moves the run. A new answer is reviewed afresh (P6.56). PURE.
 */

import type { PendingShellVerificationSnapshot } from '#shared/types/chain-execution.js';

export function reviewSkippedForSavedAnswer(
  check: Pick<PendingShellVerificationSnapshot, 'heldAdvance'> | undefined,
  nodeId: string | null | undefined,
  call: { readonly user_response?: string; readonly gate_verdict?: unknown }
): boolean {
  const held = check?.heldAdvance;
  return (
    held?.reason === 'gate-skip' &&
    held.nodeId === nodeId &&
    (call.user_response ?? '').trim() === '' &&
    call.gate_verdict === undefined
  );
}
