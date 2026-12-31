// @lifecycle canonical - Counts what changed a run's plan over the run's whole life.
/**
 * A `replace` remainder takes steps out of the run's node list. Given the run's replacements, each
 * count here adds the steps they removed, which is what the history reports: planned is every step
 * the run ever held, so planned less skipped is the steps that ran or were still to run.
 *
 * The per-run caps are measured WITHOUT the replacements, on the steps in the plan now. Counting
 * the removed ones there would stop a run from inserting, and so from pausing on, a blocking
 * unknown it still has room for.
 *
 * Lives in shared/utils (Layer 0): engine/ applies one cap and modules/ the other. PURE.
 */

import type { ChainNode } from '#shared/types/chain-execution.js';
import type { RemovedStep, StepReplacement } from '#shared/types/chain-session.js';

type Origin = Pick<ChainNode, 'origin' | 'originUnknownId'>;

/** By id, which every stored replacement has; what each step was, an older one lacks. */
function countRemoved(replacements: readonly StepReplacement[] | undefined): number {
  return (replacements ?? []).reduce((total, { removed }) => total + removed.length, 0);
}

function removedSteps(replacements: readonly StepReplacement[] | undefined): RemovedStep[] {
  return (replacements ?? []).flatMap(({ steps }) => steps ?? []);
}

/** Every step the run has held: those in its plan and those a replacement took out of it. */
export function countPlannedSteps(
  nodes: readonly unknown[],
  replacements?: readonly StepReplacement[]
): number {
  return nodes.length + countRemoved(replacements);
}

/** Investigation steps the server inserted. */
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
  return nodes.filter(({ id }) => isSkipped(id)).length + countRemoved(replacements);
}
