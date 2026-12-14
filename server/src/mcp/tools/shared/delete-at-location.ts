// @lifecycle canonical - Removes the one copy of a resource that a delete call acts on, named location or default.
/**
 * Delete at location: the type-agnostic half of `resource_manager` `action:"delete"`, which removes
 * the copy of a resource one location holds and no other copy. A call that names a `location` acts
 * on that one; a call that names none acts on the default write folder, the copy an `update` that
 * names none would edit. From there the two are one operation.
 *
 * {@link planDeleteAtLocation} decides, removing nothing: the location (for a named one, the
 * vocabulary an update's `location` has, except that the package's own folder is never deleted from
 * by name), the entry the type's `locate` finds for the id under it, and every refusal.
 * {@link runDeleteAtLocation} removes that entry inside a `ResourceMutationTransaction` whose target
 * is the entry, so a failure part-way puts it back byte for byte. A type whose entry sits in a
 * category folder has that folder removed with it when nothing else is in it ({@link emptiedFolder}),
 * since an empty folder still loads as a category. {@link describeDeletion} words the
 * reply's lead from the type's location list read AFTER the removal: which copy is served now, if any.
 *
 * A preview is the same plan answered by {@link previewDeletion} instead of run: every refusal is
 * the plan's own, and what would serve afterwards is read from the list without the planned root.
 *
 * Every doubt about "only this copy" is a refusal: an entry that is a symbolic link or resolves
 * outside its root, a root that is not a folder, or a folder inside the entry this process may
 * not remove files from (a removal that stops part-way there could not be rolled back either).
 */

import { accessSync, constants, lstatSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { readdir, rm, rmdir } from 'node:fs/promises';
import * as path from 'node:path';

import { choiceLines, previewRefusal, resolveCallLocation } from './call-location.js';
import { asSourceViews, holderLines, type LocatedSource } from './copy-resource.js';

import type { VersionHistoryService } from '#modules/versioning/index.js';
import type { ToolResponse } from '#shared/types/index.js';
import type {
  ForecastTense,
  ResourceLocationKind,
  ResourceLocationView,
} from '#shared/utils/resource-write-location.js';

import { ResourceMutationTransaction } from '#modules/resources/services/index.js';
import { purgeHistoryOnDelete } from '#modules/versioning/delete-purge.js';
import { isPathInside, resolveContainedPath } from '#shared/utils/path-containment.js';
import { chooseWriteLocation } from '#shared/utils/resource-write-location.js';

/** What a type adds for a delete: the file of a refused copy, so exactly that entry is removed. */
export interface DeleteSource extends LocatedSource {
  /** The path of the file the loader refused for `id` under `root`, when it refused one there. */
  refusedPath?: (root: string, id: string) => string | undefined;
}

/**
 * A type's own sentences for a delete that names no location. They word the reply only: which copy
 * goes, and what follows, is the plan's, the same as for a named one.
 */
export interface UnnamedDeleteWording {
  /** The reply's first line when the copy removed was the only one there was. */
  deleted: string;
  /** What a removal that failed, or could not be started, leads with. */
  failed: string;
  /** The whole reply for an id no location holds. */
  notFound: () => string;
  /** Follows the id in the title of a preview of the only copy. */
  title?: string;
  /** The lines of that preview that name what goes; absent when the type's reply lines say it. */
  wouldRemove?: (plan: DeletePlan) => Promise<readonly string[]>;
  /**
   * The refusal of a call sent without `confirm`, for the type whose handler asks for it (prompts).
   * Absent for a type whose confirmation the router checks before the handler runs.
   */
  unconfirmed?: string;
}

/** The parts of a delete call this module reads. */
export interface DeleteRequest {
  id: string;
  /** The location the call names; undefined acts on the default write folder. */
  location: string | undefined;
  confirm: boolean | undefined;
  /** The call is `action:"preview"`: planned as a confirmed delete is, since it removes nothing. */
  preview: boolean;
  unnamed: UnnamedDeleteWording;
}

/** A delete that may run: the one entry it removes, and what was served before it. */
export interface DeletePlan {
  id: string;
  /** The location as the call named it, undefined when it named none. */
  location: string | undefined;
  /** The type's wording when the call named no location, null when it named one. */
  unnamed: UnnamedDeleteWording | null;
  root: string;
  kind: ResourceLocationKind;
  entry: string;
  entryKind: 'file' | 'directory';
  /** The entry is a copy the loader refused, so it served nothing. */
  refusedCopy: boolean;
  /** The location serving the id before the delete, or null when none did. */
  servedBefore: string | null;
  /** No other location has a file for the id, served or refused: the id goes with this copy. */
  lastCopy: boolean;
}

export type DeletePlanOutcome =
  { ok: true; plan: DeletePlan } | { ok: false; refusal: ToolResponse };

type Step<T> = { ok: true; value: T } | { ok: false; text: string };

function errorReply(text: string): ToolResponse {
  return { content: [{ type: 'text', text }], isError: true };
}

/** `lead: why`, its last sentence saying nothing was deleted. */
function nothingDeleted(lead: string, why: string): ToolResponse {
  return errorReply(`${lead}: ${why}${why.includes('\n') ? '\n' : ' '}Nothing was deleted.`);
}

/** The refusal a delete's refusals are worded in, its last line saying nothing was deleted. */
export function notDeleted(label: string, id: string, why: string): ToolResponse {
  return nothingDeleted(`${label} "${id}" was not deleted`, why);
}

/** The refusal of an entry that could not be removed: a delete that names no location says it as its type does. */
function notRemoved(
  label: string,
  plan: Pick<DeletePlan, 'id' | 'unnamed'>,
  why: string
): ToolResponse {
  return plan.unnamed === null
    ? notDeleted(label, plan.id, why)
    : nothingDeleted(plan.unnamed.failed, why);
}

/** The type's location list as it is on disk now, highest precedence first. */
export function locationViews(source: LocatedSource, id: string): ResourceLocationView[] {
  const unnamed = resolveCallLocation({ ...source, id, requested: undefined });
  if (!unnamed.ok) throw new Error(unnamed.refusal);
  return unnamed.locations;
}

/** Whether `view` holds a copy the loader refused for `id` that is still on disk. */
function holdsRefusedCopy(source: LocatedSource, view: ResourceLocationView, id: string): boolean {
  return source.refused?.(view.path, id) === true && source.locate(view.path, id) !== null;
}

/** The holders a refusal names: served copies, then copies the loader refused. */
function heldLines(
  source: LocatedSource,
  views: readonly ResourceLocationView[],
  id: string
): string {
  const served = holderLines(views.filter((view) => view.holdsResource));
  const broken = views
    .filter((view) => !view.holdsResource && holdsRefusedCopy(source, view, id))
    .map((view) => `- ${view.kind} (${view.path}): a file the server refused to load`);
  return [served, ...broken].filter((line) => line !== '').join('\n');
}

/** Why a delete that names no location removes nothing of an id its default folder has no copy of. */
function heldElsewhere(
  source: LocatedSource,
  views: readonly ResourceLocationView[],
  id: string,
  folder: string
): string {
  const acts = `A delete that names no location acts on ${folder}, which holds no copy of "${id}".`;
  const served = views.find((view) => view.holdsResource);
  if (served === undefined) {
    return (
      `no location serves "${id}". ${acts}\n` +
      `The locations that hold "${id}":\n${heldLines(source, views, id)}`
    );
  }
  if (served.kind === 'bundled') {
    return (
      `'${id}' ships with the server and is served from the bundled resources tree ` +
      `(${source.locate(served.path, id) ?? served.path}), which is read-only — deleting it is not ` +
      `possible. Your resources root is ${folder}, which holds no copy of "${id}". To change how ` +
      `it behaves for you, update it with a \`location\`: the update copies it there first, and a ` +
      `copy in a location that ranks above the bundled one is served instead.`
    );
  }
  const name = served.kind === 'listed' ? served.path : served.kind;
  return (
    `"${id}" is served from ${served.path}. ${acts} To remove the copy at ${served.path}, send ` +
    `the same call with location:"${name}".`
  );
}

/**
 * The default write folder, for a call that names no location, when it has an entry for the id. The
 * entry on disk is the authority, not whether it loads: a folder whose definition is missing or was
 * never registered is what a failed create leaves, and this is the call that clears it.
 */
function chooseDefault(
  source: LocatedSource,
  views: readonly ResourceLocationView[],
  request: DeleteRequest
): { ok: true; value: ResourceLocationView } | { ok: false; refusal: ToolResponse } {
  const { id, unnamed } = request;
  const view = views.find((candidate) => candidate.defaultWrite);
  if (view === undefined) throw new Error('A location list marks no default write location.');
  try {
    resolveContainedPath(view.path, id);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { ok: false, refusal: notDeleted(source.label, id, reason) };
  }
  const here = view.exists && source.locate(view.path, id) !== null;
  if (!here && heldLines(source, views, id) === '') {
    return { ok: false, refusal: errorReply(unnamed.notFound()) };
  }
  if (unnamed.unconfirmed !== undefined && !request.preview && request.confirm !== true) {
    return { ok: false, refusal: errorReply(unnamed.unconfirmed) };
  }
  if (here) return { ok: true, value: view };
  const why = heldElsewhere(source, views, id, view.path);
  return { ok: false, refusal: notDeleted(source.label, id, why) };
}

/** The view the call names, refusing an unlisted location and the package's own folder. */
function chooseNamed(
  source: LocatedSource,
  views: readonly ResourceLocationView[],
  id: string,
  location: string
): Step<ResourceLocationView> {
  const match = chooseWriteLocation(asSourceViews(views), location);
  if (!match.ok) {
    return {
      ok: false,
      text:
        `"${location}" is not a location this server serves this type from.\n` +
        `The locations you may name:\n${choiceLines(views, id)}`,
    };
  }
  const view = views.find((entry) => entry.path === match.root);
  if (view === undefined) throw new Error(`${match.root} is not one of the listed locations.`);
  if (view.kind === 'bundled') {
    return {
      ok: false,
      text:
        `${view.path} is the server's own resources folder, which is replaced when the package ` +
        `is upgraded, so nothing in it is deleted by name.`,
    };
  }
  if (view.holdsResource || holdsRefusedCopy(source, view, id)) return { ok: true, value: view };
  const holders = heldLines(source, views, id);
  if (holders === '') {
    return { ok: false, text: `"${id}" is held by no location, so there is nothing to delete.` };
  }
  return {
    ok: false,
    text: `${view.path} does not hold "${id}".\nThe locations that hold "${id}":\n${holders}`,
  };
}

/** The first folder inside `entry` (or its parent) this process may not remove files from. */
function lockedFolder(entry: string, isDirectory: boolean): string | undefined {
  const folders = [path.dirname(entry)];
  if (isDirectory) {
    folders.push(entry);
    for (const child of readdirSync(entry, { recursive: true, withFileTypes: true })) {
      if (child.isDirectory()) folders.push(path.join(child.parentPath, child.name));
    }
  }
  return folders.find((folder) => {
    try {
      accessSync(folder, constants.W_OK | constants.X_OK);
      return false;
    } catch {
      return true;
    }
  });
}

/** Why `entry` cannot be removed as exactly this location's copy, or null when it can. */
function entryDoubt(root: string, entry: string): string | null {
  if (!statSync(root).isDirectory()) return `${root} is not a folder.`;
  const resolvedRoot = realpathSync(root);
  const contained = resolveContainedPath(root, path.relative(root, entry));
  if (lstatSync(contained).isSymbolicLink()) {
    return `${entry} is a symbolic link, so removing it would not remove the copy it points to.`;
  }
  const resolved = realpathSync(contained);
  if (resolved === resolvedRoot || !isPathInside(resolvedRoot, resolved)) {
    return `${entry} resolves to ${resolved}, which is not inside ${root}.`;
  }
  const locked = lockedFolder(contained, lstatSync(contained).isDirectory());
  return locked === undefined
    ? null
    : `${locked} does not allow its files to be removed, so ${entry} could not be removed whole.`;
}

/** The entry under the named root: the type's own entry, which must contain a refused file. */
function chooseEntry(
  source: DeleteSource,
  view: ResourceLocationView,
  id: string
): Step<{ entry: string; refusedCopy: boolean }> {
  const entry = source.locate(view.path, id);
  if (entry === null) {
    throw new Error(`${view.path} is listed as holding "${id}", but its entry cannot be found.`);
  }
  const refusedCopy = !view.holdsResource && source.refused?.(view.path, id) === true;
  if (refusedCopy) {
    const file = source.refusedPath?.(view.path, id);
    if (file === undefined || !isPathInside(entry, file)) {
      return {
        ok: false,
        text:
          `${view.path} holds a file for "${id}" that the server refused to load, and which ` +
          `entry it belongs to cannot be told exactly. Remove it by hand.`,
      };
    }
  }
  const doubt = entryDoubt(view.path, entry);
  return doubt === null ? { ok: true, value: { entry, refusedCopy } } : { ok: false, text: doubt };
}

/**
 * The view a call acts on: the one it names, else the default write folder. A named delete asks for
 * `confirm: true` (unless a preview) before any location is read.
 */
function chooseTarget(
  source: LocatedSource,
  views: readonly ResourceLocationView[],
  request: DeleteRequest
): { ok: true; value: ResourceLocationView } | { ok: false; refusal: ToolResponse } {
  const { id, location } = request;
  if (location === undefined) return chooseDefault(source, views, request);
  if (!request.preview && request.confirm !== true) {
    const why = `a delete that names a location removes files; re-send it with confirm: true.`;
    return { ok: false, refusal: notDeleted(source.label, id, why) };
  }
  const named = chooseNamed(source, views, id, location);
  return named.ok ? named : { ok: false, refusal: notDeleted(source.label, id, named.text) };
}

/**
 * A refusal as the call that met it answers with it: a preview of a delete that names no location
 * adds that nothing would be removed. A named delete's refusals already read the same for both.
 */
export function deleteRefusal(
  request: Pick<DeleteRequest, 'location' | 'preview'>,
  refusal: ToolResponse
): ToolResponse {
  return request.preview && request.location === undefined
    ? previewRefusal(refusal, 'removed')
    : refusal;
}

/**
 * The one entry a delete removes, or the reply that refuses it with nothing removed. Refused for a
 * named location: no `confirm: true` (unless a preview); an unlisted location; the package's own
 * folder; a location that does not hold the id (the reply names the ones that do). Refused for none
 * named: an id the default write folder has no entry for, the reply naming the copy that serves and
 * why this call does not remove it. Refused for both: an id held nowhere; a refused copy whose entry
 * cannot be told exactly; and every doubt {@link entryDoubt} raises.
 */
export function planDeleteAtLocation(
  source: DeleteSource,
  request: DeleteRequest
): DeletePlanOutcome {
  const { id, location } = request;
  const views = locationViews(source, id);
  const target = chooseTarget(source, views, request);
  if (!target.ok) return { ok: false, refusal: deleteRefusal(request, target.refusal) };
  const view = target.value;
  const unnamed = location === undefined ? request.unnamed : null;
  const chosen = chooseEntry(source, view, id);
  if (!chosen.ok) {
    const refusal = notRemoved(source.label, { id, unnamed }, chosen.text);
    return { ok: false, refusal: deleteRefusal(request, refusal) };
  }

  const { entry, refusedCopy } = chosen.value;
  const served = views.find((candidate) => candidate.holdsResource);
  const others = views.filter((candidate) => candidate !== view);
  return {
    ok: true,
    plan: {
      id,
      location,
      unnamed,
      root: view.path,
      kind: view.kind,
      entry,
      entryKind: lstatSync(entry).isDirectory() ? 'directory' : 'file',
      refusedCopy,
      servedBefore: served?.path ?? null,
      lastCopy: heldLines(source, others, id) === '',
    },
  };
}

/** How the removal went: done, or the sentence that says what failed and what was restored. */
export type DeleteRunOutcome =
  { ok: true; folderRemoved: boolean } | { ok: false; refusal: ToolResponse };

/**
 * The category folder the planned entry sits in, when the entry is all it holds; undefined when any
 * other file or folder is in it, hidden ones included. Only a folder directly under the planned root
 * counts, so a chain step's parent prompt and the root itself never do, and a symbolic link is left.
 */
export function emptiedFolder(plan: Pick<DeletePlan, 'root' | 'entry'>): string | undefined {
  const folder = path.dirname(plan.entry);
  if (path.resolve(path.dirname(folder)) !== path.resolve(plan.root)) return undefined;
  if (!lstatSync(folder).isDirectory()) return undefined;
  return readdirSync(folder).length === 1 ? folder : undefined;
}

/**
 * Remove the planned entry, then `folder` (the {@link emptiedFolder} of a type that has one) if it
 * is empty by then, in one transaction whose target is the entry: a failure in either restores both.
 */
export async function runDeleteAtLocation(
  plan: DeletePlan,
  label: string,
  folder?: string
): Promise<DeleteRunOutcome> {
  let folderRemoved = false;
  const outcome = await new ResourceMutationTransaction().run({
    targets: [{ path: plan.entry, kind: plan.entryKind }],
    mutate: async () => {
      await rm(plan.entry, { recursive: true });
      if (folder === undefined || (await readdir(folder)).length > 0) return;
      await rmdir(folder);
      folderRemoved = true;
    },
  });
  if (outcome.success) return { ok: true, folderRemoved };
  const reason = outcome.error ?? 'no reason reported';
  if (outcome.rolledBack) {
    return {
      ok: false,
      refusal: notRemoved(
        label,
        plan,
        `the removal of ${plan.entry} failed and was rolled back: ${reason}.`
      ),
    };
  }
  const text =
    `${label} "${plan.id}": the removal of ${plan.entry} failed and was NOT rolled back: ` +
    `${reason}. Some of its files may be gone.`;
  return { ok: false, refusal: { content: [{ type: 'text', text }], isError: true } };
}

/** The location serving the id after the delete, read from the list as it is on disk now. */
export function servedAfter(source: LocatedSource, id: string): ResourceLocationView | undefined {
  return locationViews(source, id).find((view) => view.holdsResource);
}

/**
 * The location that would serve the id without the planned copy, read before the removal: the first
 * holder outside the planned root. Undefined when the plan removes the last copy that serves.
 */
export function servedWithout(
  source: LocatedSource,
  plan: Pick<DeletePlan, 'id' | 'root'>
): ResourceLocationView | undefined {
  return locationViews(source, plan.id).find(
    (view) => view.holdsResource && view.path !== plan.root
  );
}

/** Whether any location still has a file for the id after the delete, served or refused. */
function anyCopyLeft(source: LocatedSource, id: string): boolean {
  return locationViews(source, id).some(
    (view) => view.holdsResource || holdsRefusedCopy(source, view, id)
  );
}

/** The verb phrases of {@link describeDeletion}: a removal that ran, or one a preview only forecasts. */
const DELETION_WORDS = {
  done: {
    removed: 'Removed',
    nothingServes: 'Nothing serves',
    wasServing: 'was serving',
    still: 'still is',
    now: 'is now',
  },
  would: {
    removed: 'Would remove',
    nothingServes: 'Nothing would serve',
    wasServing: 'is serving',
    still: 'still would be',
    now: 'would then be',
  },
} as const;

/**
 * The reply's first paragraph: which copy was removed (its path), then what serves the id now,
 * from `after` (the {@link servedAfter} of the list read after the removal and reload). `would`
 * words the same facts for a preview, with `after` the copy that would serve.
 */
function describeDeletion(
  plan: Pick<DeletePlan, 'id' | 'root' | 'entry' | 'refusedCopy' | 'servedBefore'>,
  after: ResourceLocationView | undefined,
  tense: ForecastTense = 'done'
): string {
  const words = DELETION_WORDS[tense];
  const what = plan.refusedCopy ? 'the file the server refused to load for' : 'the copy of';
  const removed = `${words.removed} ${what} "${plan.id}" at ${plan.entry}.`;
  if (after === undefined) return `${removed} ${words.nothingServes} "${plan.id}" any more.`;
  if (
    plan.servedBefore !== null &&
    plan.servedBefore !== plan.root &&
    after.path === plan.servedBefore
  ) {
    return `${removed} This project ${words.wasServing} the copy at ${after.path} and ${words.still}.`;
  }
  const shipped = after.kind === 'bundled' ? ', the copy that ships with the server' : '';
  return `${removed} "${plan.id}" ${words.now} served from ${after.path}${shipped}.`;
}

/**
 * The version history after a delete, as the reply's line, or the failure to return instead. Purged
 * only when no location has a file for the id any more; while one does, the id lives on and its
 * history is left as it was.
 */
export async function settleHistory(
  service: VersionHistoryService,
  source: DeleteSource,
  plan: DeletePlan
): Promise<{ ok: true; line: string } | { ok: false; failure: string }> {
  if (anyCopyLeft(source, plan.id)) {
    return {
      ok: true,
      line: `📜 Version history kept: another location still has a copy of "${plan.id}"`,
    };
  }
  const purge = await purgeHistoryOnDelete(
    service,
    source.resourceType,
    plan.id,
    `removed: ${plan.entry}`
  );
  if (purge.failure !== undefined) return { ok: false, failure: purge.failure };
  return { ok: true, line: `📜 Version history purged: ${purge.removed} row(s)` };
}

/**
 * The reply to a delete that ran: {@link describeDeletion} first, then the type's lines. A call that
 * named no location and removed the only copy leads with its type's own line for that.
 */
export function deletionReply(
  plan: DeletePlan,
  after: ResourceLocationView | undefined,
  lines: readonly string[]
): ToolResponse {
  const lead = plan.unnamed !== null && plan.lastCopy ? [plan.unnamed.deleted] : [];
  const said = [describeDeletion(plan, after), `📁 Removed: ${plan.entry}`, ...lines];
  return {
    content: [{ type: 'text', text: [...lead, ...said].join('\n\n') }],
    structuredContent: {
      action: 'delete',
      location: plan.root,
      removed: plan.entry,
      served_from: after?.path ?? null,
      mutated: true,
    },
    isError: false,
  };
}

const WOULD_PURGE = `📜 Would also purge its \`version_history\` rows — a preview purges nothing`;

/** What every preview of a delete warns of, whatever it would remove. */
function cannotUndo(label: string): string {
  return `⚠️ Deletion cannot be undone — rollback cannot restore a deleted ${label.toLowerCase()}.`;
}

/**
 * A preview of the only copy there is, for a call that names no location: which copy would go and
 * what would serve are then no question, so it lists what its type removes.
 */
async function previewOnlyCopy(
  label: string,
  plan: DeletePlan,
  wording: UnnamedDeleteWording,
  lines: readonly string[]
): Promise<string> {
  const tail = [WOULD_PURGE, cannotUndo(label)];
  const body =
    wording.wouldRemove === undefined
      ? [...lines, ...tail].join('\n\n')
      : [...(await wording.wouldRemove(plan)), ...tail].join('\n');
  return [
    `🔍 **Preview** — deletion of ${label.toLowerCase()} '${plan.id}'${wording.title ?? ''}`,
    `Nothing was removed.`,
    body,
    `💡 Re-send as \`action:"delete"\` with \`confirm: true\` to apply it.`,
  ].join('\n\n');
}

/**
 * The reply to a previewed delete: the sentence {@link deletionReply} leads with, as what the delete
 * would do, then what it would do to the version history and the type's lines. Removes nothing. The
 * copy that would serve is {@link servedWithout}'s.
 */
export async function previewDeletion(
  source: DeleteSource,
  plan: DeletePlan,
  lines: readonly string[] = []
): Promise<ToolResponse> {
  const after = servedWithout(source, plan);
  const resend =
    plan.location === undefined
      ? `\`confirm: true\``
      : `\`location:"${plan.location}"\` and \`confirm: true\``;
  const text =
    plan.unnamed !== null && plan.lastCopy
      ? await previewOnlyCopy(source.label, plan, plan.unnamed, lines)
      : [
          describeDeletion(plan, after, 'would'),
          `🔍 **Preview** — deletion of ${source.label.toLowerCase()} '${plan.id}' at ${plan.root}`,
          `Nothing was removed.`,
          ...lines,
          plan.lastCopy
            ? WOULD_PURGE
            : `📜 Would keep its version history: another location still has a copy of "${plan.id}"`,
          cannotUndo(source.label),
          `💡 Re-send as \`action:"delete"\` with ${resend} to apply it.`,
        ].join('\n\n');
  return {
    content: [{ type: 'text', text }],
    structuredContent: {
      action: 'preview',
      preview_action: 'delete',
      location: plan.root,
      would_remove: plan.entry,
      served_from: after?.path ?? null,
      mutated: false,
    },
    isError: false,
  };
}
