// @lifecycle canonical - Counts what changed a run's plan over the run's whole life.
/**
 * A `replace` remainder takes steps out of the run's node list. Counted from that list alone, a
 * step the server inserted or the run skipped stops counting once it is replaced, so both the
 * history's numbers and the caps read off them came out low. These counts add the steps each
 * replacement removed. The history reports them and the per-run caps are measured with them.
 *
 * Lives in shared/utils (Layer 0): engine/ applies one cap and modules/ the other. PURE.
 */

import type { ChainNode } from '#shared/types/chain-execution.js';
import type { RemovedStep, StepReplacement } from '#shared/types/chain-session.js';

type Origin = Pick<ChainNode, 'origin' | 'originUnknownId'>;

function removedSteps(replacements: readonly StepReplacement[] | undefined): RemovedStep[] {
  return (replacements ?? []).flatMap(({ steps }) => steps ?? []);
}

/** Investigation steps the server has inserted, those since replaced included. */
export function countInsertedSteps(
  nodes: readonly Origin[],
  replacements?: readonly StepReplacement[]
): number {
  return [...nodes, ...removedSteps(replacements)].filter(({ origin }) => origin === 'inserted')
    .length;
}

/**
 * Remainders the run has accepted: distinct unknown ids among the steps they added. A remainder of
 * four steps is one remainder.
 */
export function countRemainders(
  nodes: readonly Origin[],
  replacements?: readonly StepReplacement[]
): number {
  return new Set(
    [...nodes, ...removedSteps(replacements)].flatMap(({ origin, originUnknownId }) =>
      origin === 'remainder' && originUnknownId !== undefined ? [originUnknownId] : []
    )
  ).size;
}

/** Steps the run passed over without running: skipped as irrelevant, or replaced. */
export function countSkippedSteps(
  nodes: readonly { readonly id: string }[],
  isSkipped: (nodeId: string) => boolean,
  replacements?: readonly StepReplacement[]
): number {
  return nodes.filter(({ id }) => isSkipped(id)).length + removedSteps(replacements).length;
}
