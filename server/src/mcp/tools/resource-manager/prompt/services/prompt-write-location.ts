// @lifecycle canonical - Where one prompt create or update writes, and the copy of the prompt held there.
/**
 * Prompt write location: the prompt manager's glue between a call's `location` and
 * `mcp/tools/shared/call-location.ts`, which owns everything that is not about prompts (the
 * refusal, the reply's forecast line, the version row's description).
 *
 * {@link promptLocationSource} names the prompt type's location list, default write folder and
 * holds probe; {@link resolvePromptWriteLocation} resolves one call through it; and
 * {@link loadPromptCopyAt} reads the copy one location holds, for a write whose target is not the
 * location the prompt is served from.
 */

import {
  resolveWriteLocation,
  type WriteLocationOutcome,
  type WriteLocationSource,
} from '../../../shared/call-location.js';

import type { ConvertedPrompt } from '#engine/execution/types.js';
import type { ConfigManager, Logger } from '#shared/types/index.js';
import type { WriteAction } from '#shared/utils/resource-write-location.js';
import type { PromptResourceContext } from '../core/context.js';
import type { FileOperations } from '../operations/file-operations.js';

import { PromptConverter } from '#modules/prompts/converter.js';
import { PromptLoader } from '#modules/prompts/loader.js';

/** The prompt type's location list, default write folder and holds probe. */
export function promptLocationSource(
  configManager: ConfigManager,
  fileOperations: Pick<FileOperations, 'holdsPrompt'>
): WriteLocationSource {
  return {
    listing: configManager.getResourceLocations('prompts'),
    defaultRoot: configManager.getResolvedPromptsDirectory(),
    holds: (root, id) => fileOperations.holdsPrompt(root, id),
  };
}

/** `resolveWriteLocation` for a prompt id, reading the source off the prompt context. */
export function resolvePromptWriteLocation(
  context: Pick<PromptResourceContext, 'dependencies' | 'fileOperations'>,
  id: string,
  requested: string | undefined,
  action: WriteAction
): WriteLocationOutcome {
  const source = promptLocationSource(context.dependencies.configManager, context.fileOperations);
  return resolveWriteLocation(source, id, requested, action);
}

/**
 * The prompt `id` as the loader reads it from `root` alone, stamped with that root, or undefined
 * when the loader serves no such prompt there.
 *
 * The same loader and converter pair `PromptAssetManager.loadAndConvertPrompts` runs per root, so
 * the result has the shape a served prompt has; it walks the whole root because the walk is what
 * sets `category` from the folder (`cli-shared/prompt-projection.ts` says why that matters).
 */
export async function loadPromptCopyAt(
  root: string,
  id: string,
  logger: Logger
): Promise<ConvertedPrompt | undefined> {
  const loader = new PromptLoader(logger);
  const { promptsData } = await loader.loadFromDirectories(root);
  const converted = await new PromptConverter(logger, loader).convertMarkdownPromptsToJson(
    promptsData,
    root
  );
  const copy = converted.find((prompt) => prompt.id === id);
  return copy === undefined ? undefined : { ...copy, sourceRoot: root };
}
