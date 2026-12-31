// @lifecycle canonical - Which steps a gate of the request's `gates` list was aimed at, and whether one step is among them.
//
// One reading for both kinds of gate a caller can aim: one written out in the list, which carries
// its target on its temporary definition, and a registered one named by id, whose target the run's
// plan keeps (`ExecutionPlan.aimedGates`). PURE.

import { liveNodeIds } from './run-step-view.js';

import type { GateStepTarget } from '#shared/types/index.js';
import type { RunStepView } from './run-step-view.js';

/** Registered gate id to the targets the caller gave it. A gate absent here has none. */
export type GateAims = ReadonlyMap<string, readonly GateStepTarget[]>;

export const NO_AIMS: GateAims = new Map();

/** The step a gate is asked about: `nodeId: null` is a step with no node to inherit from. */
export interface GateTargetStep {
  readonly nodeId?: string | null;
  readonly stepNumber?: number;
}

/** The target fields `gate` carries, or undefined when it names no step. */
export function declaredStepTarget(gate: GateStepTarget): GateStepTarget | undefined {
  const { target_step_id: id, target_step_number: number, apply_to_steps: steps } = gate;
  const positions = steps !== undefined && steps.length > 0 ? steps : undefined;
  if (id === undefined && number === undefined && positions === undefined) {
    return undefined;
  }
  return {
    ...(id !== undefined ? { target_step_id: id } : {}),
    ...(number !== undefined ? { target_step_number: number } : {}),
    ...(positions !== undefined ? { apply_to_steps: [...positions] } : {}),
  };
}

/**
 * Whether a gate aimed at `aim` fires on `step`; a gate with no target fires on every step. The node
 * id decides when both sides have one, and a target node that is no longer live fires nowhere (R84).
 * See `filterGatesForTarget` for why the id comes first and what a null node id means.
 */
export function firesOnStep(
  aim: GateStepTarget,
  step: GateTargetStep,
  runStepView: RunStepView | undefined
): boolean {
  const targetNodeId = aim.target_step_id;
  if (targetNodeId !== undefined) {
    if (runStepView !== undefined && !liveNodeIds(runStepView).includes(targetNodeId)) {
      return false;
    }
    if (step.nodeId === null) {
      return false;
    }
    if (typeof step.nodeId === 'string' && step.nodeId.length > 0) {
      return targetNodeId === step.nodeId;
    }
  }
  if (aim.target_step_number !== undefined) {
    return aim.target_step_number === step.stepNumber;
  }
  if (aim.apply_to_steps !== undefined && aim.apply_to_steps.length > 0) {
    return step.stepNumber !== undefined && aim.apply_to_steps.includes(step.stepNumber);
  }
  return true;
}

/** `aims` without the gates in `gateIds`. */
export function aimsWithout(aims: GateAims, gateIds: ReadonlySet<string>): GateAims {
  return new Map([...aims].filter(([gateId]) => !gateIds.has(gateId)));
}
