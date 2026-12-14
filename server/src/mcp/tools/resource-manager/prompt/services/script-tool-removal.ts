// @lifecycle canonical - Which recorded version, if any, undoes an update that deletes script tools.

import * as path from 'node:path';

import type { VersionHistoryService } from '#modules/versioning/index.js';
import type { FileContentChange } from '../analysis/object-diff-generator.js';

import { hashCanonical } from '#shared/utils/hash.js';
import { parseYaml } from '#shared/utils/yaml/yaml-parser.js';

/** The script tools an update deletes the files of, and the version that would put them back. */
export interface ScriptToolRemoval {
  toolIds: readonly string[];
  /** The newest version a rollback to which restores every one of them; unset when none does. */
  restoredBy?: number;
}

const toolIdsIn = (promptYaml: string): unknown[] => {
  const parsed = parseYaml<{ tools?: unknown } | null>(promptYaml);
  const tools = parsed.success ? parsed.data?.tools : undefined;
  return Array.isArray(tools) ? tools : [];
};

/**
 * Asked BEFORE the write, while the tools are still on disk to compare with: a version undoes the
 * removal only when it recorded every file under their folders with the bytes they hold now, and a
 * `prompt.yaml` that binds each tool this update unbinds. A version records the files a tool's
 * loader reads, so a tool with a file beside them (an imported module, say) is one no version
 * restores whole.
 *
 * `changes` is the update's own projection, read from and written under `root`.
 */
export async function planScriptToolRemoval(
  versions: Pick<VersionHistoryService, 'findRestoringVersion'>,
  promptId: string,
  removedToolIds: readonly string[],
  changes: readonly FileContentChange[],
  root: string
): Promise<ScriptToolRemoval> {
  const deleted = changes
    .filter((change) => change.after === null)
    .map((change) => change.previousPath);
  const toolIds = removedToolIds.filter((toolId) =>
    deleted.some((file) => file.includes(`/tools/${toolId}/`))
  );
  if (toolIds.length === 0) return { toolIds };

  const lost = deleted
    .filter((file) => toolIds.some((toolId) => file.includes(`/tools/${toolId}/`)))
    .map((file) => path.resolve(root, file));
  const entry = changes.find((change) => path.posix.basename(change.path) === 'prompt.yaml');
  const bound = toolIdsIn(entry?.before ?? '');
  const unbound = toolIds.filter((toolId) => bound.includes(toolId));

  const restoredBy = await versions.findRestoringVersion('prompt', promptId, (plan, bytes) => {
    const held = new Set(plan.unchanged.map((file) => path.resolve(plan.destinationRoot, file)));
    if (!lost.every((file) => held.has(file))) return false;
    const recordedEntry = plan.write.find((file) => file.path === 'prompt.yaml');
    if (recordedEntry === undefined) return true;
    const recorded = toolIdsIn(Buffer.from(bytes.get(recordedEntry.hash) ?? []).toString('utf8'));
    return unbound.every((toolId) => recorded.includes(toolId));
  });
  return restoredBy === undefined ? { toolIds } : { toolIds, restoredBy };
}

/**
 * Whether the update is nothing but a removal no version undoes, which records no version. Compared
 * as the table stores a snapshot: the persisted text, which holds no `undefined` member.
 */
export function isUnrecordedRemoval(
  removal: ScriptToolRemoval,
  before: unknown,
  produced: Record<string, unknown>
): boolean {
  if (removal.toolIds.length === 0 || removal.restoredBy !== undefined) return false;
  const identity = (state: unknown): string =>
    hashCanonical(JSON.parse(JSON.stringify(state)) as unknown);
  return identity(before) === identity(produced);
}

/**
 * The removal as the history stands once the update is recorded: recording a row can prune the very
 * version that would undo it, and the reply must not name a version that is gone.
 */
export async function settleScriptToolRemoval(
  versions: Pick<VersionHistoryService, 'getVersion'>,
  promptId: string,
  removal: ScriptToolRemoval
): Promise<ScriptToolRemoval> {
  const { toolIds, restoredBy } = removal;
  if (restoredBy === undefined) return removal;
  return (await versions.getVersion('prompt', promptId, restoredBy)) === null
    ? { toolIds }
    : removal;
}
