// @lifecycle canonical - Which gates the steps a `remainder` adds take from the run they join.
/**
 * Two kinds of gate reach a step the client adds while the run is on:
 *
 * - one the call named in its `gates` list by id, which applies to every step;
 * - one set on a step that a `replace` removes. It stays with the run until its review is answered
 *   (owner ruling R194), and the client that replaces the step did not set it. It moves as a
 *   `:: verify:` check does (`step-shell-check.ts`): the gates of the last gated step go to the last
 *   new step, those of the one before it to the step before. A step holds any number of gates, so
 *   with too few new steps the first one takes the rest and none is lost.
 *
 * "Set on a step" is typed after it with `::`, or declared on it by its chain prompt. What the
 * step's own prompt brings leaves with that prompt. PURE.
 */

import type { ChainNode } from '#shared/types/chain-execution.js';
import type {
  ChainSession,
  RemainderMode,
  RemainderNodeSpec,
} from '#shared/types/chain-session.js';
import type { TemporaryGateRegistry } from '../core/temporary-gate-registry.js';

import { currentOrdinal, parseStepForNode } from '#shared/utils/node-order.js';

/** The new steps with the run's gates that reach them added after their own. */
export function withRunGates(
  added: readonly RemainderNodeSpec[],
  mode: RemainderMode,
  session: ChainSession
): RemainderNodeSpec[] {
  const everyStep = session.blueprint?.executionPlan.requestedGates ?? [];
  const moved = mode === 'replace' ? gatesOfStepsAhead(session, everyStep) : [];
  const firstHeir = added.length - moved.length;
  return added.map((step, index) => {
    const gateIds = [
      ...(step.inlineGateIds ?? []),
      ...moved.filter((_, place) => Math.max(0, firstHeir + place) === index).flat(),
      ...everyStep,
    ];
    return gateIds.length === 0 ? step : { ...step, inlineGateIds: [...new Set(gateIds)] };
  });
}

/** The gates set on each step a `replace` removes, in run order; steps with none are left out. */
function gatesOfStepsAhead(session: ChainSession, everyStep: readonly string[]): string[][] {
  const { nodes, currentNodeId } = session.state;
  return nodes
    .slice(currentOrdinal(nodes, currentNodeId))
    .map((node) => gatesSetOn(node, session).filter((gateId) => !everyStep.includes(gateId)))
    .filter((gateIds) => gateIds.length > 0);
}

/** An added step carries its gates on its node; a planned one on the command the run started with. */
function gatesSetOn(node: ChainNode, session: ChainSession): readonly string[] {
  const planned = session.blueprint?.parsedCommand.steps ?? [];
  return node.inlineGateIds ?? parseStepForNode(planned, node.id, NO_ORDINAL)?.inlineGateIds ?? [];
}

/** No step has ordinal 0: a removed step is found by its node id or not at all. */
const NO_ORDINAL = 0;

/** One line for each gate of the call's `gates` that names a removed step: it names that step only. */
export function aimedGateNotices(
  call: { readonly seedGateIds?: readonly string[] } | undefined,
  session: Pick<ChainSession, 'replacedSteps'>,
  gates: Pick<TemporaryGateRegistry, 'getTemporaryGate'> | undefined
): string[] {
  const removedNodeIds = session.replacedSteps?.at(-1)?.removed ?? [];
  return (call?.seedGateIds ?? []).flatMap((gateId) => {
    const gate = gates?.getTemporaryGate(gateId);
    const nodeId = gate?.target_step_id;
    return gate !== undefined && nodeId !== undefined && removedNodeIds.includes(nodeId)
      ? [
          `Gate dropped: \`${gate.name}\` names step \`${nodeId}\` as its target, and you replaced that step. It will not grade a new one.`,
        ]
      : [];
  });
}
