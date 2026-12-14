// @lifecycle canonical - The chains that reference a prompt, and how a delete's reply names them.
/**
 * Prompt dependents: which served prompts have a chain step that runs a prompt a delete removes, and
 * the block a delete's reply, its preview and its unconfirmed refusal warn with
 * (`prompt-delete-at-location.ts`).
 *
 * A chain's nested step is a prompt of its own (`chain/step`), which any other chain can run by that
 * id, so a delete of the chain asks about every id that goes with its folder.
 */

import type { ConvertedPrompt } from '#engine/execution/types.js';
import type { ForecastTense } from '#shared/utils/resource-write-location.js';

/** A prompt a removal breaks, and which of the removed ids its chain steps run. */
export interface PromptDependent {
  prompt: ConvertedPrompt;
  runs: string[];
}

/** The prompts in `catalog` with a chain step that runs one of `removedIds`, those going too left out. */
export function findPromptDependents(
  catalog: readonly ConvertedPrompt[],
  removedIds: readonly string[]
): PromptDependent[] {
  const removed = new Set(removedIds);
  return catalog
    .filter((prompt) => !removed.has(prompt.id))
    .map((prompt) => {
      const run = new Set(prompt.chainSteps?.map((step) => step.promptId));
      return { prompt, runs: removedIds.filter((id) => run.has(id)) };
    })
    .filter(({ runs }) => runs.length > 0);
}

/**
 * The warning block naming `dependents` of the prompt `id`, for a delete that runs or one only asked
 * about; '' for none. A dependent that runs a step inside `id` is named with that step.
 */
export function describePromptDependents(
  dependents: readonly PromptDependent[],
  id: string,
  tense: ForecastTense
): string {
  if (dependents.length === 0) return '';
  const named = dependents
    .map(({ prompt, runs }) => {
      const steps = runs.filter((run) => run !== id);
      const which = steps.length === 0 ? '' : `, which runs ${steps.join(', ')}`;
      return `- ${prompt.name} (${prompt.id})${which}`;
    })
    .join('\n');
  return tense === 'would'
    ? `⚠️ ${dependents.length} prompt(s) reference it and would break:\n${named}`
    : `⚠️ **Warning**: This prompt is referenced by ${dependents.length} other prompts:\n${named}\n\n` +
        `Deleting will break these chain references.`;
}
