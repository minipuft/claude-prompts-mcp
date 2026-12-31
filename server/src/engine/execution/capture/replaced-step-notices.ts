// @lifecycle canonical - What a reply says when a `remainder` renames a step or leaves one behind.
/**
 * A step id the client knows can stop naming a step: a `replace` removes the step, and an id used
 * before is given to no later one. Each function returns the lines that say so, for the call that
 * caused it and for a later call that still uses the id. PURE, but for `addStepNotices`.
 */

import { replacedCheckNotices } from '../../gates/shell/index.js';

import type { ChainSession } from '#shared/types/chain-session.js';
import type { GateSpecification } from '#shared/types/execution.js';
import type { GateStepTarget } from '#shared/types/index.js';
import type { RemainderApplication } from './remainder-processor.js';
import type { TemporaryGateRegistry } from '../../gates/core/temporary-gate-registry.js';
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

/** What an accepted remainder leaves for the reply to say. */
export function remainderNotices(
  application: Extract<RemainderApplication, { kind: 'applied' }>,
  session: ChainSession,
  { parsedCommand: parsed, state }: Pick<PromptRequestContext, 'parsedCommand' | 'state'>,
  temporaryGates: Pick<TemporaryGateRegistry, 'getTemporaryGate'> | undefined
): string[] {
  const renamed = application.renamed.map(
    ({ asked, given }) =>
      `Step renamed: \`${asked}\` is already used in this run, so the new step is \`${given}\`.`
  );
  if (application.mode !== 'replace') return renamed;
  const removed = session.replacedSteps?.at(-1)?.removed ?? [];
  const planned = (parsed?.steps ?? []).map(({ nodeId }) => nodeId);
  return [
    ...renamed,
    ...replacedCheckNotices(parsed?.namedInlineGates, session.replacedSteps),
    ...(state.gates.chainWalkSettings?.seedGateIds ?? []).flatMap((gateId) => {
      const gate = temporaryGates?.getTemporaryGate(gateId);
      const targets = gate === undefined ? state.gates.chainWalkSettings?.aims.get(gateId) : [gate];
      return (targets ?? [])
        .flatMap((target) => stepsLostBy(target, session, planned))
        .filter((nodeId) => removed.includes(nodeId))
        .map((nodeId) => gateDropped(gate?.name ?? gateId, nodeId));
    }),
  ];
}

/**
 * The steps a gate of the call was meant for, unless it still grades a step ahead. `apply_to_steps`
 * counts positions, so a new step standing at one of them is graded by it.
 */
function stepsLostBy(
  gate: GateStepTarget,
  session: ChainSession,
  planned: ReadonlyArray<string | undefined>
): string[] {
  if (gate.target_step_id !== undefined) return [gate.target_step_id];
  const positions = gate.apply_to_steps ?? [];
  const { nodes, currentNodeId } = session.state;
  const here = currentOrdinal(nodes, currentNodeId);
  if (positions.some((position) => position > here && position <= nodes.length)) return [];
  return positions.flatMap((position) => planned[position - 1] ?? []);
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
