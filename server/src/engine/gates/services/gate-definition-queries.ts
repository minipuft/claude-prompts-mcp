// @lifecycle canonical - What gate enhancement asks a gate's own definition: covered, reminder, semantic, or suited to a prompt.
/**
 * Each answer reads gate definitions through the loader on every call, as hot reload needs, and
 * holds no state. With no loader wired there is no definition to ask, so each says what an
 * installation with no such gate would.
 */

import { DEFAULT_FRAMEWORK_GATE_ID } from './gate-set-resolver.js';
import {
  hasGeneratedGateName,
  summarizeCriteriaGuidance,
} from '../../execution/pipeline/criteria-guidance.js';
import { deriveGateTier, hasSemanticEvaluation, isCoveredReminder } from '../core/gate-tier.js';

import type { GateSystemSettings } from '#shared/types/index.js';
import type { NamedReminder } from '../../execution/pipeline/decisions/gates/describe-review-for-render.js';
import type { GateDefinitionProvider } from '../core/gate-loader.js';

/**
 * The reminder gates `gates.harnessCovers` names, read before gates are resolved so that a
 * covered one is never applied. Skipping only its text left the review grading a gate the reply
 * had not shown.
 */
export async function coveredReminderIds(
  loader: GateDefinitionProvider | undefined,
  gatesConfig: GateSystemSettings | undefined
): Promise<readonly string[]> {
  const harnessCovers = gatesConfig?.harnessCovers ?? [];
  if (harnessCovers.length === 0 || loader === undefined) {
    return [];
  }
  const definitions = await loader.listAvailableGateDefinitions();
  return definitions.filter((gate) => isCoveredReminder(gate, harnessCovers)).map(({ id }) => id);
}

/** What was typed, in quotes; `name` when the guidance is not a list of typed criteria. */
function quotedCriteria(guidance: string | undefined, name: string): string {
  const typed = summarizeCriteriaGuidance(guidance ?? '');
  return typed === undefined || typed === '' ? name : `"${typed}"`;
}

/**
 * The reminders among `gateIds`, named as the step's guidance names them. Typed criteria have no
 * heading there, so they are named by what was typed.
 */
export async function namedReminders(
  loader: GateDefinitionProvider | undefined,
  gateIds: readonly string[]
): Promise<NamedReminder[]> {
  const definitions = (await loader?.loadGates([...gateIds])) ?? [];
  return definitions
    .filter((gate) => deriveGateTier(gate) === 'reminder')
    .map(({ id, name, guidance }) => ({
      id,
      name: hasGeneratedGateName(name) ? quotedCriteria(guidance, name) : name,
    }));
}

/**
 * The gates among `gateIds` a semantic evaluation grades, read through the loader the review
 * authority snapshots definitions from.
 */
export async function semanticallyGradedIds(
  loader: GateDefinitionProvider | undefined,
  gateIds: readonly string[]
): Promise<ReadonlySet<string>> {
  const definitions = (await loader?.loadGates([...gateIds])) ?? [];
  return new Set(definitions.filter((gate) => hasSemanticEvaluation(gate)).map(({ id }) => id));
}

/**
 * Whether the default framework gate's own `activation` accepts a single prompt of this category.
 * The fallback names a gate nobody asked for, so the gate's rule decides: it keeps itself off
 * simple prompts. A chain's steps get the fallback whatever their category. An unloadable gate
 * stays in, so the renderer reports it missing.
 */
export async function defaultFrameworkGateSuits(
  loader: GateDefinitionProvider | undefined,
  category: string,
  framework: string | undefined
): Promise<boolean> {
  const gate = await loader?.loadGate(DEFAULT_FRAMEWORK_GATE_ID);
  if (loader === undefined || gate === undefined || gate === null) return true;
  return loader.isGateActive(gate, {
    ...(category.length > 0 ? { promptCategory: category } : {}),
    ...(framework !== undefined ? { framework } : {}),
  });
}
