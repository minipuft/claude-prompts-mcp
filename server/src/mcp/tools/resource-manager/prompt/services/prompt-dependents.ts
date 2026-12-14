// @lifecycle canonical - The chains that reference a prompt, and how a delete's reply names them.
/**
 * Prompt dependents: which served prompts have a chain step that runs a given prompt, and the block
 * a delete's reply warns with. The unnamed delete (`prompt-lifecycle-processor.ts`) and the delete
 * that names a location (`prompt-delete-at-location.ts`) both read it, so the two cannot differ on
 * what a deletion breaks.
 */

import type { ConvertedPrompt } from '#engine/execution/types.js';
import type { ForecastTense } from '#shared/utils/resource-write-location.js';

/** The prompts in `catalog` with a chain step that runs `promptId`. */
export function findPromptDependents(
  catalog: readonly ConvertedPrompt[],
  promptId: string
): ConvertedPrompt[] {
  return catalog.filter(
    (prompt) => prompt.chainSteps?.some((step) => step.promptId === promptId) === true
  );
}

/** The warning block naming `dependents`, for a delete that runs or one only asked about; '' for none. */
export function describePromptDependents(
  dependents: readonly ConvertedPrompt[],
  tense: ForecastTense
): string {
  if (dependents.length === 0) return '';
  const named = dependents.map((prompt) => `- ${prompt.name} (${prompt.id})`).join('\n');
  return tense === 'would'
    ? `⚠️ ${dependents.length} prompt(s) reference it and would break:\n${named}`
    : `⚠️ **Warning**: This prompt is referenced by ${dependents.length} other prompts:\n${named}\n\n` +
        `Deleting will break these chain references.`;
}
