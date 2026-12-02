// @lifecycle canonical - Where one prompt create or update writes, and the copy of the prompt held there.
/**
 * Prompt write location: the prompt manager's glue between a call's `location` and
 * `mcp/tools/shared/call-location.ts`, which owns everything that is not about prompts (the
 * refusal, the reply's forecast line, the version row's description).
 *
 * {@link promptLocationSource} names the prompt type's location list, default write folder and
 * holds probe; {@link resolvePromptWriteLocation} resolves one call through it; and
 * {@link loadPromptCopyAt} reads the copy one location holds, and {@link resolvePromptUpdateBase}
 * decides which copy an update starts from, refusing one whose target copy cannot be loaded.
 */

import {
  resolveWriteLocation,
  type WriteLocationOutcome,
  type WriteLocationSource,
} from '../../../shared/call-location.js';

import type { ConvertedPrompt } from '#engine/execution/types.js';
import type { ConfigManager, Logger, ToolResponse } from '#shared/types/index.js';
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
  const read = await readPromptCopyAt(root, id, logger);
  return read.ok ? read.copy : undefined;
}

/** One location's copy of a prompt, or why the loader serves none there. */
type PromptCopyRead =
  | { ok: true; copy: ConvertedPrompt }
  | { ok: false; reason: string | undefined; file: string | undefined };

/** {@link loadPromptCopyAt} that also carries the loader's own reason when it refused the copy. */
async function readPromptCopyAt(root: string, id: string, logger: Logger): Promise<PromptCopyRead> {
  const loader = new PromptLoader(logger);
  const { promptsData } = await loader.loadFromDirectories(root);
  const converted = await new PromptConverter(logger, loader).convertMarkdownPromptsToJson(
    promptsData,
    root
  );
  const copy = converted.find((prompt) => prompt.id === id);
  if (copy !== undefined) return { ok: true, copy: { ...copy, sourceRoot: root } };
  const refused = loader
    .getQuarantine()
    .byId(id)
    .find((record) => record.root === root);
  return { ok: false, reason: refused?.error, file: refused?.path };
}

/** The prompt an update starts from, or the reply that refuses it with nothing written. */
export type PromptUpdateBase =
  { ok: true; prompt: ConvertedPrompt | undefined } | { ok: false; refusal: ToolResponse };

/**
 * The copy an update merges its fields onto.
 *
 * The served prompt, unless the call edits another location's own copy in place; then that copy.
 * A target copy the loader cannot load is a refusal, never a fallback to the served copy: starting
 * from the served one would merge two different copies, which is what reading the target exists to
 * prevent.
 */
export async function resolvePromptUpdateBase(
  location: Extract<WriteLocationOutcome, { ok: true }>['location'],
  served: ConvertedPrompt | undefined,
  id: string,
  logger: Logger
): Promise<PromptUpdateBase> {
  const editsAnotherCopy =
    location.forecast.editsInPlace && served !== undefined && served.sourceRoot !== location.root;
  if (!editsAnotherCopy) return { ok: true, prompt: served };
  let failure: { reason: string | undefined; file: string | undefined };
  try {
    const read = await readPromptCopyAt(location.root, id, logger);
    if (read.ok) return { ok: true, prompt: read.copy };
    failure = read;
  } catch (error) {
    failure = { reason: error instanceof Error ? error.message : String(error), file: undefined };
  }
  return { ok: false, refusal: unloadableCopyRefusal(id, location.root, failure) };
}

function unloadableCopyRefusal(
  id: string,
  root: string,
  failure: { reason: string | undefined; file: string | undefined }
): ToolResponse {
  const why = failure.reason === undefined ? '' : ` (the loader's reason: ${failure.reason})`;
  const file = failure.file === undefined ? '' : ` The file it refused: ${failure.file}.`;
  const text =
    `Prompt "${id}" was not updated. The copy of it held at ${root} could not be loaded${why}.` +
    `${file} Nothing was written. This update edits the copy at ${root}, and the project ` +
    `serves a different copy, so it will not start from the served copy instead. To go on, ` +
    `repair the copy at ${root} by hand, or name a different location.`;
  return { content: [{ type: 'text', text }], isError: true };
}
