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
  withStepGates,
} from './chain-step-gate-bindings.js';
import { suppressingModifier } from './gate-suppression-refusal.js';
import { walkedStepResolutionInput } from './step-gate-resolution-input.js';

import type { RunWideGates, StepGateBindings } from './chain-step-gate-bindings.js';
import type { GateSetResolver } from './gate-set-resolver.js';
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
  readonly settings: StepWalkResolutionSettings & { readonly seedGateIds: readonly string[] };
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
  const runWide: RunWideGates = {
    seedGateIds: new Set(settings.seedGateIds),
    frameworkGateIds: settings.frameworkGateIds,
  };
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
