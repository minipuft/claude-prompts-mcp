// @lifecycle canonical - What one step of the chain gate walk asks the resolver and the gate service with.
//
// The per-step inputs of the chain gate walk, apart from the service that runs it: the resolution
// input a walked step asks `GateSetResolver` with, and the gate context its guidance renders under.
// PURE: every answer reads only the step, its prompt and the walk's fixed settings, so each stays
// answerable without a PromptRequestContext (`architecture.md`). The call's own walk
// (`GateEnhancementService.enhanceChainSteps`) and the one taken again after a remainder
// (`walkRunGates`) both ask with these, so the two cannot ask with different inputs.

import { isFrameworkInjected } from '../../execution/pipeline/decisions/injection/index.js';
import { resolveDeclaredArtifacts } from '../utils/artifact-kinds.js';

import type { GateSystemSettings } from '#shared/types/index.js';
import type { GateResolutionInput } from './gate-set-resolver.js';
import type { GateAims } from './gate-step-target.js';
import type { RegisteredGateResult } from './temporary-gate-registrar.js';
import type { ChainStepPrompt } from '../../execution/operators/types.js';
import type { ConvertedPrompt, ExecutionPlan } from '../../execution/types.js';
import type { GateContext } from '../core/gate-definitions.js';

/** The walk's settings a step's resolution reads: fixed for the whole walk, read per step. */
export interface StepWalkResolutionSettings {
  readonly gatesConfig: GateSystemSettings | undefined;
  readonly frameworkGateIds: Set<string>;
  /** Reminder gates the installation already covers, withheld from every step (B2). */
  readonly coveredGateIds: readonly string[];
  readonly inlineDefinitionGateIds: readonly string[];
  readonly stepDefinitionIds: ReadonlyMap<string, string>;
}

/** Every gate the caller put in `gates`, and the steps the aimed registered ones name. */
export interface CallerNamedGates {
  readonly ids: string[];
  readonly aims: GateAims;
}

/**
 * Every gate the caller put in `gates`, registered or written out, which all enter at rank 80 (ADR
 * 0001). The call that starts the run is the one that names its gates, so a later call reads them
 * from the run's plan (`requestedGates`, `aimedGates`). A gate the plan holds an aim for keeps it
 * when a later call sends the gate again. PURE.
 */
export function callerNamedGates(
  { temporaryGateIds, canonicalGateIds, aims }: RegisteredGateResult,
  plan: ExecutionPlan | undefined
): CallerNamedGates {
  const planned = Object.entries(plan?.aimedGates ?? {});
  return {
    ids: [
      ...new Set([
        ...temporaryGateIds,
        ...canonicalGateIds,
        ...(plan?.requestedGates ?? []),
        ...planned.map(([gateId]) => gateId),
      ]),
    ],
    aims: new Map([...(aims ?? []), ...planned]),
  };
}

/**
 * A step's `inlineGateIds` with each chain-prompt reference replaced by the id it registered
 * under (P6.158). PURE. A reference nothing registered stays as given and resolves to no gate.
 */
export function resolvedInlineGateIds(
  step: ChainStepPrompt,
  stepDefinitionIds: ReadonlyMap<string, string>
): string[] | undefined {
  return step.inlineGateIds?.map((gateId) => stepDefinitionIds.get(gateId) ?? gateId);
}

/**
 * The resolution input for one step of the gate walk: its own prompt (not the chain entry
 * prompt — each step may carry its own injection block and `gateConfiguration`), its inline gates
 * with chain-prompt references resolved, and the walk's settings. PURE.
 */
export function walkedStepResolutionInput(
  step: ChainStepPrompt,
  prompt: ConvertedPrompt,
  frameworkId: string | undefined,
  settings: StepWalkResolutionSettings
): GateResolutionInput {
  return stepResolutionInput({
    step,
    inlineGateIds: resolvedInlineGateIds(step, settings.stepDefinitionIds),
    prompt,
    frameworkId,
    frameworkInjected: isFrameworkInjected({
      modifiers: step.executionPlan?.modifiers,
      promptInjection: prompt.injection,
    }),
    frameworkGatesEnabled: settings.gatesConfig?.enableFrameworkGates !== false,
    knownFrameworkGateIds: [...settings.frameworkGateIds],
    coveredGateIds: settings.coveredGateIds,
    inlineDefinitionGateIds: settings.inlineDefinitionGateIds,
  });
}

/**
 * One step's contribution to the chain's cumulative gate resolution.
 *
 * A free function rather than a method: deciding WHAT a step contributes reads only the step and
 * its prompt, so it stays answerable without a PromptRequestContext (`architecture.md`).
 */
function stepResolutionInput(args: {
  readonly step: ChainStepPrompt;
  /** The step's `inlineGateIds`, chain-prompt references resolved (P6.158). */
  readonly inlineGateIds: string[] | undefined;
  readonly prompt: ConvertedPrompt;
  readonly frameworkId: string | undefined;
  readonly frameworkInjected: boolean;
  readonly frameworkGatesEnabled: boolean;
  readonly knownFrameworkGateIds: readonly string[];
  readonly coveredGateIds: readonly string[];
  readonly inlineDefinitionGateIds: readonly string[];
}): GateResolutionInput {
  const { step, prompt } = args;
  const plannedGates =
    Array.isArray(step.executionPlan?.gates) && step.executionPlan.gates.length > 0
      ? step.executionPlan.gates
      : [];

  return {
    prompt,
    category: prompt.category ?? '',
    modifiers: step.executionPlan?.modifiers,
    frameworkId: args.frameworkId,
    frameworkInjected: args.frameworkInjected,
    frameworkGatesEnabled: args.frameworkGatesEnabled,
    knownFrameworkGateIds: args.knownFrameworkGateIds,
    coveredGateIds: args.coveredGateIds,
    inlineOperatorGateIds: args.inlineGateIds ?? [],
    plannedGateIds: plannedGates,
    inlineDefinitionGateIds: args.inlineDefinitionGateIds,
    // From the step's own arguments, as its plan reads them: a step a remainder contributed has no
    // plan, so this is the only place its files can switch a gate on.
    declaredArtifacts: resolveDeclaredArtifacts(prompt.artifacts, step.args),
    // A step with no category must not pull in registry gates on a 'general' fallback.
    autoAssignCategoryGates: prompt.category !== undefined && prompt.category.length > 0,
  };
}

/**
 * The gate context one step's enhancement runs under.
 *
 * Optional fields are assigned only when present: an absent key is what the readers of
 * `GateContext` test for, so writing `undefined` would not mean the same thing.
 */
export function stepGateContext(
  prompt: ConvertedPrompt,
  inlineGateIds: string[] | undefined,
  frameworkId: string | undefined
): GateContext {
  const gateCtx: GateContext = {
    promptId: prompt.id,
    criteriaExecution: 'pipeline',
  };
  if (inlineGateIds !== undefined) {
    gateCtx.explicitGateIds = inlineGateIds;
  }
  if (frameworkId !== undefined) {
    gateCtx.framework = frameworkId;
  }
  if (prompt.category !== undefined) {
    gateCtx.category = prompt.category;
  }
  return gateCtx;
}
