// @lifecycle canonical - The chain gate walk taken again over the run as a remainder left it.
/**
 * Stage 11 walks a chain's gates before stage 16 applies a `remainder`, so the steps a remainder
 * added or dropped are not in that walk. This takes it again from the same settings and reports
 * what each step's resolution gives, without touching the call's own accumulator, which still feeds
 * the guidance already written for this call. PURE apart from the resolutions it asks for.
 */

import {
  chainPromptBindings,
  chainPromptGates,
  runWideGatesOf,
  withStepGates,
} from './chain-step-gate-bindings.js';
import { suppressingModifier } from './gate-suppression-refusal.js';
import { walkedStepResolutionInput } from './step-gate-resolution-input.js';
import { planNodeDrivenRender } from '../../execution/operators/node-step-projection.js';

import type { ChainNode } from '#shared/types/chain-execution.js';
import type { StepGateBindings } from './chain-step-gate-bindings.js';
import type { GateSetResolver } from './gate-set-resolver.js';
import type { GateAims } from './gate-step-target.js';
import type { RunStepView } from './run-step-view.js';
import type { StepWalkResolutionSettings } from './step-gate-resolution-input.js';
import type { PromptRequestContext } from '../../execution/context/index.js';
import type { ChainStepPrompt } from '../../execution/operators/types.js';

/** What the walk is taken over, and what it is taken from. */
interface RunWalkInput {
  readonly context: PromptRequestContext;
  readonly steps: readonly ChainStepPrompt[];
  readonly runStepView: RunStepView | undefined;
  readonly activeFrameworkId: string | undefined;
  readonly settings: StepWalkResolutionSettings & {
    readonly seedGateIds: readonly string[];
    readonly aims: GateAims;
  };
}

/** The run's steps, every gate they and the call supply, and which step each gate is bound to. */
export interface RunWalk {
  readonly steps: readonly ChainStepPrompt[];
  readonly gateIds: ReadonlySet<string>;
  readonly stepBindings: StepGateBindings;
  readonly chainGates: Awaited<ReturnType<typeof chainPromptGates>>;
}

export async function walkRunGates(
  resolver: Pick<GateSetResolver, 'resolve'>,
  { context, steps, runStepView, activeFrameworkId, settings }: RunWalkInput
): Promise<RunWalk> {
  const gateIds = new Set(settings.seedGateIds);
  const runWide = runWideGatesOf(settings.seedGateIds, settings.frameworkGateIds, settings.aims);
  const chainGates = await chainPromptGates(
    resolver,
    context,
    steps,
    runStepView,
    activeFrameworkId,
    settings
  );
  let stepBindings = chainPromptBindings(chainGates, runWide);
  for (const step of steps) {
    const prompt = step.convertedPrompt;
    if (prompt === undefined || suppressingModifier(step.executionPlan?.modifiers) !== undefined) {
      continue;
    }
    const frameworkId = step.frameworkContext?.selectedFramework.id ?? activeFrameworkId;
    const resolution = await resolver.resolve(
      walkedStepResolutionInput(step, prompt, frameworkId, settings)
    );
    resolution.accepted.forEach((gate) => gateIds.add(gate.id));
    if (step === chainGates?.finalStep) {
      chainGates.resolution.accepted.forEach((gate) => gateIds.add(gate.id));
    }
    stepBindings = withStepGates(stepBindings, step, resolution.accepted, runWide);
  }
  return { steps, gateIds, stepBindings, chainGates };
}

/**
 * The gate walk in the run's node order (P6.160, R71), or undefined when it is `parseSteps` as
 * given: no run, no contributed node, or a legacy chain whose parse steps carry no node ids. PURE.
 *
 * Per node: the parse step naming it, by reference (gate enhancement writes onto that object);
 * else, for a contributed node, the step `synthesizeStep` builds from it (listed again in
 * `contributed`); an inserted node is skipped. A parse step no node names — one a `replace`
 * remainder dropped — is not in the walk.
 */
export function runOrderWalk(
  nodes: readonly ChainNode[],
  parseSteps: readonly ChainStepPrompt[]
): { steps: ChainStepPrompt[]; contributed: ChainStepPrompt[] } | undefined {
  const byNodeId = new Map(
    parseSteps.flatMap((step) =>
      typeof step.nodeId === 'string' && step.nodeId.length > 0 ? [[step.nodeId, step]] : []
    )
  );
  const isContributed = (node: ChainNode): boolean =>
    node.origin === 'remainder' && !byNodeId.has(node.id);
  if (byNodeId.size === 0 || !nodes.some(isContributed)) {
    return undefined;
  }
  const planned = planNodeDrivenRender({
    nodes,
    parseSteps,
    currentNodeId: undefined,
    fallbackOrdinal: 1,
  }).steps;
  const steps: ChainStepPrompt[] = [];
  const contributed: ChainStepPrompt[] = [];
  nodes.forEach((node, index) => {
    const parsed = byNodeId.get(node.id);
    const synthesized = planned[index];
    if (parsed !== undefined) {
      steps.push(parsed);
    } else if (isContributed(node) && synthesized !== undefined) {
      steps.push(synthesized);
      contributed.push(synthesized);
    }
  });
  return { steps, contributed };
}
