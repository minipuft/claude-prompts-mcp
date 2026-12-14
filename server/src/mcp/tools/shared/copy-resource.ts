// @lifecycle canonical - Places a copy of one resource's files in a location the call names.
/**
 * Copy resource: the type-agnostic half of `resource_manager` `action:"copy"`, which places a copy
 * of a resource held in one location into another location the caller names.
 *
 * {@link planResourceCopy} decides, writing nothing: the destination (`location`, required, with
 * the vocabulary and refusals an update's `location` has), the source (`from_location`, else the
 * location serving the id today), every refusal, and the reply's forecast. {@link runResourceCopy}
 * copies the source's whole entry (its folder subtree byte for byte, or its one file) inside a
 * `ResourceMutationTransaction`, so a failure part-way leaves nothing at the destination.
 *
 * A type supplies its location source (the one `resolve…WriteLocation` reads) plus where its
 * entry for an id sits under a root; everything else here is the same for every type.
 */

import { existsSync, statSync } from 'node:fs';
import { cp, readdir, stat } from 'node:fs/promises';
import * as path from 'node:path';

import {
  choiceLines,
  locationRowSuffix,
  resolveCallLocation,
  type ResolvedLocation,
  type WriteLocationSource,
} from './call-location.js';
import { selectSavedPath } from './saved-line.js';

import type { ResourceWriteCommitOptions } from '#modules/resources/services/index.js';
import type { Logger, ToolResponse } from '#shared/types/index.js';
import type { FileBackedResourceType } from '#shared/types/version-history.js';
import type {
  ForecastTense,
  ResourceLocationView,
  WriteForecast,
} from '#shared/utils/resource-write-location.js';

import { ResourceMutationTransaction } from '#modules/resources/services/index.js';
import { logMcpToolChange } from '#shared/core/resource-change-log.js';
import { resolveContainedPath } from '#shared/utils/path-containment.js';
import { resourceEntryFileName } from '#shared/utils/resource-file-set.js';
import { chooseWriteLocation, describeForecast } from '#shared/utils/resource-write-location.js';

/**
 * One type's location source, plus where its entry for an id sits under a root: what a copy reads
 * and writes, and what a delete that names a location removes (`delete-at-location.ts`).
 */
export interface LocatedSource extends WriteLocationSource {
  resourceType: FileBackedResourceType;
  /** How a reply names the type: `Prompt "x" was not copied`. */
  label: string;
  /** The id's entry under `root` (its folder, or the one file of a single-file layout), or null. */
  locate: (root: string, id: string) => string | null;
}

/** The source a copy reads: a {@link LocatedSource}. */
export type CopySource = LocatedSource;

/** What a copy call names, and whether the call only previews that copy. */
export interface CopyRequest {
  id: string;
  /** The destination; a copy without one is refused. */
  location: string | undefined;
  /** The source; undefined means the location serving the id today. */
  fromLocation: string | undefined;
  /** The call is `action:"preview"`: planned as the real copy is, then answered before any write. */
  preview: boolean;
}

/** A copy that may run: where it reads, where it writes, and what serving looks like after. */
export interface CopyPlan {
  id: string;
  sourceRoot: string;
  sourceEntry: string;
  destination: ResolvedLocation;
  destinationEntry: string;
  /** The file a `saved:` line names: the type's entry file inside the copied folder, or the copied file. */
  entryFile: string;
  /** The destination's forecast, forking from the source the call chose. */
  forecast: WriteForecast;
}

export type CopyPlanOutcome = { ok: true; plan: CopyPlan } | { ok: false; refusal: ToolResponse };

type SourceChoice = { ok: true; root: string } | { ok: false; text: string };

function refuse(text: string): { ok: false; refusal: ToolResponse } {
  return { ok: false, refusal: { content: [{ type: 'text', text }], isError: true } };
}

/** `- kind (path)` per location that holds the id, highest precedence first. */
export function holderLines(holders: readonly ResourceLocationView[]): string {
  return holders.map((view) => `- ${view.kind} (${view.path})`).join('\n');
}

/**
 * The views with the bundled folder as the one default, so `chooseWriteLocation` matches a source
 * by exactly the words and paths a destination is matched by, without its rule that the bundle is
 * no write target: a source is read, never written. Unchanged when the type has no bundled folder.
 */
export function asSourceViews(views: readonly ResourceLocationView[]): ResourceLocationView[] {
  if (!views.some((view) => view.kind === 'bundled')) return [...views];
  return views.map((view) => ({ ...view, defaultWrite: view.kind === 'bundled' }));
}

/** The source root: `from_location`'s folder when named, else the location serving the id. */
function chooseSource(
  views: readonly ResourceLocationView[],
  request: CopyRequest,
  destinationRoot: string
): SourceChoice {
  const { id, fromLocation } = request;
  const holders = views.filter((view) => view.holdsResource);
  if (holders.length === 0) {
    return { ok: false, text: `"${id}" is held by no location, so there is nothing to copy.` };
  }
  if (fromLocation === undefined)
    return { ok: true, root: (holders[0] as ResourceLocationView).path };

  const match = chooseWriteLocation(asSourceViews(views), fromLocation);
  if (match.ok && path.resolve(match.root) === path.resolve(destinationRoot)) {
    return {
      ok: false,
      text: `from_location and location both name ${match.root}; a copy needs two different locations.`,
    };
  }
  if (match.ok && holders.some((view) => view.path === match.root)) {
    return { ok: true, root: match.root };
  }
  const why = match.ok
    ? `${match.root} does not hold "${id}"`
    : `"${fromLocation}" is not a location this server serves this type from`;
  return { ok: false, text: `${why}.\nThe locations that hold "${id}":\n${holderLines(holders)}` };
}

/** Why the destination cannot receive the copy, or null when it can. */
function destinationRefusal(
  source: CopySource,
  destination: ResolvedLocation,
  request: CopyRequest
): string | null {
  const { id, location } = request;
  if (destination.forecast.editsInPlace) {
    return (
      `${destination.root} already holds "${id}". To change that copy, send action:"update" ` +
      `with location:"${String(location)}".`
    );
  }
  if (source.refused?.(destination.root, id) === true) {
    return (
      `${destination.root} holds a file for "${id}" that the server refused to load. Repair or ` +
      `remove that file first, then copy again.`
    );
  }
  return null;
}

/** The refusal sentence every copy refusal is worded in: what was not done, why, nothing written. */
function notCopied(
  source: CopySource,
  id: string,
  why: string
): { ok: false; refusal: ToolResponse } {
  const [reason, ...rest] = why.split('\n');
  const tail = rest.length > 0 ? `\n${rest.join('\n')}` : '';
  return refuse(`${source.label} "${id}" was not copied: ${reason} Nothing was written.${tail}`);
}

/**
 * Where the copy reads and writes, or the reply that refuses it with nothing written. Refused: no
 * `location`; a `location` an update may not name either; a destination that already holds the id
 * or holds a file the loader refused for it; an id held nowhere; a `from_location` that names no
 * holder, or names the destination; and a destination entry path already taken on disk.
 */
export function planResourceCopy(source: CopySource, request: CopyRequest): CopyPlanOutcome {
  const { id } = request;
  if (request.location === undefined) {
    const unnamed = resolveCallLocation({ ...source, id, requested: undefined });
    const views = unnamed.ok ? unnamed.locations : [];
    return notCopied(
      source,
      id,
      `a copy names its destination in 'location'.\nThe locations you may name:\n${choiceLines(views, id)}`
    );
  }
  const destination = resolveCallLocation({ ...source, id, requested: request.location });
  if (!destination.ok) return refuse(destination.refusal);
  const blocked = destinationRefusal(source, destination, request);
  if (blocked !== null) return notCopied(source, id, blocked);
  const from = chooseSource(destination.locations, request, destination.root);
  if (!from.ok) return notCopied(source, id, from.text);

  const sourceEntry = source.locate(from.root, id);
  if (sourceEntry === null) {
    throw new Error(`${from.root} is listed as holding "${id}", but its entry cannot be found.`);
  }
  const destinationEntry = resolveContainedPath(
    destination.root,
    path.relative(from.root, sourceEntry)
  );
  if (existsSync(destinationEntry)) {
    return notCopied(
      source,
      id,
      `${destinationEntry} already exists and does not load as "${id}". Remove it first.`
    );
  }
  const entryFile = statSync(sourceEntry).isFile()
    ? destinationEntry
    : path.join(destinationEntry, resourceEntryFileName(source.resourceType));
  const forecast = { ...destination.forecast, editsInPlace: false, forksFrom: from.root };
  return {
    ok: true,
    plan: {
      id,
      sourceRoot: from.root,
      sourceEntry,
      destination,
      destinationEntry,
      entryFile,
      forecast,
    },
  };
}

/** The reply's first sentence: what is copied from where to where, then which copy is served. */
export function describeCopy(plan: CopyPlan, tense: ForecastTense = 'done'): string {
  return describeForecast(plan.forecast, plan.id, { action: 'update', copyVerb: 'copied', tense });
}

/** The reply to a previewed copy: {@link describeCopy} first, then the files it would place. Writes nothing. */
export async function previewCopy(source: CopySource, plan: CopyPlan): Promise<ToolResponse> {
  const { id, sourceRoot, sourceEntry, destination, destinationEntry, forecast } = plan;
  const files = (await stat(sourceEntry)).isDirectory()
    ? (await entryFiles(sourceEntry)).length
    : 1;
  const text = [
    describeCopy(plan, 'would'),
    `🔍 **Preview** — copy of ${source.label.toLowerCase()} '${id}'`,
    `Nothing was written and no version was recorded.`,
    `📁 Would copy ${files} file(s) from ${sourceEntry} to ${destinationEntry}.`,
    `💡 Re-send as \`action:"copy"\` with the same \`location\` to apply it.`,
  ].join('\n\n');
  return {
    content: [{ type: 'text', text }],
    structuredContent: {
      action: 'preview',
      preview_action: 'copy',
      from: sourceRoot,
      to: destination.root,
      served_from: forecast.outrankedBy ?? destination.root,
      mutated: false,
    },
    isError: false,
  };
}

/** The version row description of a copy: its source, and the destination it named. */
export function copyRowDescription(plan: CopyPlan): string {
  return `Copied via resource_manager from ${plan.sourceRoot}${locationRowSuffix(plan.destination)}`;
}

/**
 * Write a prompt or gate copy's one change-log row: the file it placed, and
 * {@link copyRowDescription} as the reason, which names the source and the destination. The log
 * holds no change of any other type, so a framework or category copy writes none.
 */
export function logCopy(logger: Logger, source: CopySource, plan: CopyPlan): void {
  const { resourceType } = source;
  if (resourceType !== 'prompt' && resourceType !== 'gate') return;
  void logMcpToolChange(logger, {
    operation: 'added',
    resourceType,
    resourceId: plan.id,
    filePath: plan.entryFile,
    reason: copyRowDescription(plan),
  });
}

/** Every file under the folder `entry`, relative to it: what a copy of that folder places. */
async function entryFiles(entry: string): Promise<string[]> {
  const entries = await readdir(entry, { recursive: true, withFileTypes: true });
  return entries
    .filter((child) => child.isFile())
    .map((child) => path.relative(entry, path.join(child.parentPath, child.name)));
}

/**
 * Copy `source` (a folder's whole subtree, or one file) to `destination`, byte for byte, and return
 * the absolute path of every file this copy wrote. The list is read from `source`, so a file that
 * was already under `destination` and that the copy did not write is never reported as written.
 */
export async function copyResourceTree(source: string, destination: string): Promise<string[]> {
  if (!(await stat(source)).isDirectory()) {
    await cp(source, destination);
    return [destination];
  }
  const files = await entryFiles(source);
  await cp(source, destination, { recursive: true });
  return files.map((file) => path.join(destination, file));
}

/** The highest folder on `entry`'s path that does not exist yet: the one a rollback removes. */
function firstMissingAncestor(entry: string): string {
  let top = entry;
  for (let parent = path.dirname(top); parent !== top && !existsSync(parent);) {
    top = parent;
    parent = path.dirname(top);
  }
  return top;
}

/** What a copy wrote: every file, and the one its `saved:` line names. */
export interface CopyWriteResult {
  writtenFiles: string[];
  savedPath: string | undefined;
}

/**
 * Run the planned copy in one transaction. Its target is the highest folder the copy creates, so a
 * failure in the copy or in `commit` (the version record) removes everything the copy made,
 * folders included.
 *
 * @throws when the transaction fails; the message says whether it was rolled back.
 */
export async function runResourceCopy(
  plan: CopyPlan,
  options: ResourceWriteCommitOptions & { transaction?: ResourceMutationTransaction } = {}
): Promise<CopyWriteResult> {
  const transaction = options.transaction ?? new ResourceMutationTransaction();
  const outcome = await transaction.run({
    targets: [{ path: firstMissingAncestor(plan.destinationEntry), kind: 'directory' }],
    mutate: () => copyResourceTree(plan.sourceEntry, plan.destinationEntry),
    ...(options.commit !== undefined ? { commit: options.commit } : {}),
  });
  if (!outcome.success) {
    const state = outcome.rolledBack ? 'failed and was rolled back' : 'failed';
    throw new Error(`The copy of "${plan.id}" ${state}: ${outcome.error ?? 'no reason reported'}`);
  }
  const writtenFiles = outcome.result ?? [];
  return { writtenFiles, savedPath: selectSavedPath(writtenFiles, plan.entryFile) };
}
