// @lifecycle canonical - Where one prompt create or update writes, and the copy of the prompt held there.
/**
 * Prompt write location: the prompt manager's glue between a call's `location` and
 * `mcp/tools/shared/call-location.ts`, which owns everything that is not about prompts (the
 * refusal, the reply's forecast line, the version row's description).
 *
 * `promptLocationSource` names the prompt type's location list, default write folder and probes;
 * {@link resolvePromptWriteLocation} resolves one call through it;
 * {@link loadPromptCopyAt} reads the copy one location holds; and {@link resolvePromptUpdateBase}
 * decides which copy an update starts from: the target's own copy, the repair of the target's
 * refused file, or a refusal when that file is neither loadable nor quarantined.
 */

import * as path from 'node:path';

import {
  resolveWriteLocation,
  unloadableCopyRefusal,
  type WriteLocationOutcome,
  type WriteLocationSource,
} from '../../../shared/call-location.js';

import type { ConvertedPrompt } from '#engine/execution/types.js';
import type { Logger, ToolResponse } from '#shared/types/index.js';
import type { QuarantinedResource, QuarantineView } from '#shared/utils/resource-quarantine.js';
import type { WriteAction } from '#shared/utils/resource-write-location.js';
import type { DeleteSource } from '../../../shared/delete-at-location.js';
import type { PromptResourceContext } from '../core/context.js';
import type { FileOperations } from '../operations/file-operations.js';

import { PromptConverter } from '#modules/prompts/converter.js';
import { PromptLoader } from '#modules/prompts/loader.js';
import { preferredRepairTarget } from '#shared/utils/resource-quarantine.js';

/** The quarantine record of the prompt file `root` holds for `id`, when the server refused it. */
function refusedPromptAt(
  quarantine: QuarantineView | undefined,
  root: string,
  id: string
): QuarantinedResource | undefined {
  return (quarantine?.byId(id) ?? []).find(
    (record) => path.resolve(record.root) === path.resolve(root)
  );
}

/**
 * The prompt type's location list, default write folder and probes. A folder holds a prompt when
 * its copy is not one the server quarantined: a refused file serves nothing, so it is never named
 * as where the prompt is served, and an update there is that file's repair.
 */
export function promptLocationSource(
  dependencies: Pick<PromptResourceContext['dependencies'], 'configManager' | 'quarantine'>,
  fileOperations: Pick<FileOperations, 'holdsPrompt'>
): WriteLocationSource {
  const refused = (root: string, id: string): boolean =>
    refusedPromptAt(dependencies.quarantine, root, id) !== undefined;
  return {
    listing: dependencies.configManager.getResourceLocations('prompts'),
    defaultRoot: dependencies.configManager.getResolvedPromptsDirectory(),
    holds: (root, id) => fileOperations.holdsPrompt(root, id) && !refused(root, id),
    refused,
  };
}

/** The prompt type's location source for a delete that names a location: its entry, its refused file. */
export function promptDeleteSource(
  dependencies: Pick<PromptResourceContext['dependencies'], 'configManager' | 'quarantine'>,
  fileOperations: Pick<FileOperations, 'holdsPrompt' | 'locatePrompt'>
): DeleteSource {
  return {
    ...promptLocationSource(dependencies, fileOperations),
    resourceType: 'prompt',
    label: 'Prompt',
    locate: (root, id) => fileOperations.locatePrompt(root, id),
    refusedPath: (root, id) => refusedPromptAt(dependencies.quarantine, root, id)?.path,
  };
}

/**
 * The quarantine record an unqualified `update` on this id means, if any.
 *
 * WRITABLE root first: `preferredRepairTarget` prefers `writeRoot` because that is the root this
 * call's write lands in, so an operator repairing `foo` edits the copy they can
 * actually edit rather than the bundled one they cannot. That root is also the highest in
 * `shared/utils/resource-root-lookup.ts` §resourceRootPrecedence, but the preference is stated by
 * where a write lands, so it would survive a change to that order.
 */
export function promptRepairTarget(
  quarantine: QuarantineView | undefined,
  id: string,
  writeRoot: string
): QuarantinedResource | undefined {
  const records = quarantine?.byId(id) ?? [];
  if (records.length === 0) return undefined;
  return preferredRepairTarget(records, writeRoot);
}

/** `resolveWriteLocation` for a prompt id, reading the source off the prompt context. */
export function resolvePromptWriteLocation(
  context: Pick<PromptResourceContext, 'dependencies' | 'fileOperations'>,
  id: string,
  requested: string | undefined,
  action: WriteAction
): WriteLocationOutcome {
  const source = promptLocationSource(context.dependencies, context.fileOperations);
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

/**
 * The prompt an update starts from (`repairTarget` set when it is the repair of the target's refused
 * file, which starts from nothing), or the reply that refuses it with nothing written.
 */
export type PromptUpdateBase =
  | { ok: true; prompt: ConvertedPrompt | undefined; repairTarget?: QuarantinedResource }
  | { ok: false; refusal: ToolResponse };

/**
 * The copy an update merges its fields onto.
 *
 * The served prompt, unless the call edits another location's own copy in place; then that copy.
 * A served prompt with no stamped root is the one the call edits, as before locations existed. A
 * target copy the loader refused is never a fallback to the served copy, because that would merge
 * two different copies: it is the repair of that file when the server quarantined it (the same
 * repair an unserved prompt gets), and a refusal when it did not.
 */
export async function resolvePromptUpdateBase(
  location: Extract<WriteLocationOutcome, { ok: true }>['location'],
  served: ConvertedPrompt | undefined,
  id: string,
  dependencies: { logger: Logger; quarantine?: QuarantineView | undefined }
): Promise<PromptUpdateBase> {
  const servedFrom = served?.sourceRoot;
  // A refused copy does not hold the prompt for the forecast, so its record is read here.
  const repairTarget = refusedPromptAt(dependencies.quarantine, location.root, id);
  const editsAnotherCopy =
    (location.forecast.editsInPlace || repairTarget !== undefined) &&
    servedFrom !== undefined &&
    path.resolve(servedFrom) !== path.resolve(location.root);
  if (!editsAnotherCopy) return { ok: true, prompt: served };
  if (repairTarget !== undefined) return { ok: true, prompt: undefined, repairTarget };
  let failure: { reason: string | undefined; file: string | undefined };
  try {
    const read = await readPromptCopyAt(location.root, id, dependencies.logger);
    if (read.ok) return { ok: true, prompt: read.copy };
    failure = read;
  } catch (error) {
    failure = { reason: error instanceof Error ? error.message : String(error), file: undefined };
  }
  return { ok: false, refusal: unloadableCopyRefusal('Prompt', id, location.root, failure) };
}
