// @lifecycle canonical - What a reply says of a step id that stopped naming a step.
/**
 * A step id the client knows can stop naming a step: a `replace` removes the step, and an id used
 * before is given to no later one. Each function returns the lines that say so, for the call that
 * caused it and for a later call that still uses the id. PURE, but for `addStepNotices`.
 */

import type { ChainSession } from '#shared/types/chain-session.js';
import type { GateSpecification } from '#shared/types/execution.js';
import type { RemainderApplication } from './remainder-processor.js';
import type { PromptRequestContext } from '../context/index.js';

import { currentOrdinal } from '#shared/utils/node-order.js';

/**
 * Keep `notices` for the end of this call's reply, whichever stage writes it. A gate sent again on
 * each call is registered again each time, and its line is said once.
 */
export function addStepNotices(context: PromptRequestContext, notices: readonly string[]): void {
  if (notices.length === 0) return;
  const { gates } = context.state;
  gates.stepNotices = [...new Set([...(gates.stepNotices ?? []), ...notices])];
}

/** The new steps whose asked id the run had already used. */
export function renamedStepNotices({
  renamed,
}: Pick<Extract<RemainderApplication, { kind: 'applied' }>, 'renamed'>): string[] {
  return renamed.map(
    ({ asked, given }) =>
      `Step renamed: \`${asked}\` is already used in this run, so the new step is \`${given}\`.`
  );
}

/** What this call names by the id of a step an earlier `replace` removed. */
export function replacedTargetNotices(
  {
    state,
    mcpRequest,
    parsedCommand,
  }: Pick<PromptRequestContext, 'state' | 'mcpRequest' | 'parsedCommand'>,
  session: ChainSession
): string[] {
  const { nodes, currentNodeId } = session.state;
  const live = nodes.map(({ id }) => id);
  const removed = new Set((session.replacedSteps ?? []).flatMap((step) => step.removed));
  const isGone = (nodeId: string | undefined): nodeId is string =>
    nodeId !== undefined && removed.has(nodeId) && !live.includes(nodeId);
  const ahead = live.slice(currentOrdinal(nodes, currentNodeId)).map((id) => `\`${id}\``);
  const instead = ahead.length === 0 ? '' : ` The steps ahead are ${ahead.join(', ')}.`;

  // The start call's own gates were answered for by the call that replaced their step.
  const known = (parsedCommand?.requestGates ?? []).map((g) => JSON.stringify(g));
  const sent = (state.gates.requestedOverrides?.gates ?? []) as readonly GateSpecification[];
  const gates = sent.flatMap((gate) => {
    if (typeof gate === 'string' || !('target_step_id' in gate)) return [];
    const { target_step_id: nodeId } = gate;
    return isGone(nodeId) && !known.includes(JSON.stringify(gate))
      ? [`${gateDropped(gate.name ?? gate.id ?? 'a gate', nodeId)}${instead}`]
      : [];
  });
  const unknowns = (mcpRequest.observations ?? []).flatMap((observation) => {
    const nodeId = 'target_step_id' in observation ? observation.target_step_id : undefined;
    return isGone(nodeId)
      ? [
          `Step not found: unknown \`${observation.id}\` names step \`${nodeId}\`, and you replaced that step. No step of the run is linked to it.${instead}`,
        ]
      : [];
  });
  return [...gates, ...unknowns];
}

function gateDropped(name: string, nodeId: string): string {
  return `Gate dropped: \`${name}\` names step \`${nodeId}\` as its target, and you replaced that step. It will not grade a new one.`;
}
