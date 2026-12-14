// @lifecycle canonical - Removes the one copy of a resource that a delete call's location holds.
/**
 * Delete at location: the type-agnostic half of `resource_manager` `action:"delete"` with
 * `location`, which removes the copy of a resource one named location holds and no other copy.
 *
 * {@link planDeleteAtLocation} decides, removing nothing: the named location (the vocabulary an
 * update's `location` has, except that the package's own folder is never deleted from), the entry
 * the type's `locate` finds for the id under it, and every refusal. {@link runDeleteAtLocation}
 * removes that entry inside a `ResourceMutationTransaction` whose target is the entry, so a failure
 * part-way puts it back byte for byte. {@link describeDeletion} words the reply's lead from the
 * type's location list read AFTER the removal: which copy is served now, if any.
 *
 * A preview is the same plan answered by {@link previewDeletion} instead of run: every refusal is
 * the plan's own, and what would serve afterwards is read from the list without the planned root.
 * {@link unnamedDeletionForecast} is that sentence for a delete that names no location.
 *
 * Every doubt about "only this copy" is a refusal: an entry that is a symbolic link or resolves
 * outside its root, a root that is not a folder, or a folder inside the entry this process may
 * not remove files from (a removal that stops part-way there could not be rolled back either).
 */

import { accessSync, constants, lstatSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import * as path from 'node:path';

import { choiceLines, resolveCallLocation } from './call-location.js';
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

/** The parts of a delete call this module reads. */
export interface DeleteRequest {
  id: string;
  location: string;
  confirm: boolean | undefined;
  /** The call is `action:"preview"`: planned as a confirmed delete is, since it removes nothing. */
  preview: boolean;
}

/** A delete that may run: the one entry it removes, and what was served before it. */
export interface DeletePlan {
  id: string;
  /** The location as the call named it. */
  location: string;
  root: string;
  kind: ResourceLocationKind;
  entry: string;
  entryKind: 'file' | 'directory';
  /** The entry is a copy the loader refused, so it served nothing. */
  refusedCopy: boolean;
  /** The location serving the id before the delete, or null when none did. */
  servedBefore: string | null;
}

export type DeletePlanOutcome =
  { ok: true; plan: DeletePlan } | { ok: false; refusal: ToolResponse };

type Step<T> = { ok: true; value: T } | { ok: false; text: string };

/** The refusal every named-delete refusal is worded in, its last line saying nothing was deleted. */
export function notDeleted(label: string, id: string, why: string): ToolResponse {
  const end = why.includes('\n') ? '\n' : ' ';
  const text = `${label} "${id}" was not deleted: ${why}${end}Nothing was deleted.`;
  return { content: [{ type: 'text', text }], isError: true };
}

function refused(label: string, id: string, why: string): { ok: false; refusal: ToolResponse } {
  return { ok: false, refusal: notDeleted(label, id, why) };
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

/** The view the call names, refusing an unlisted location and the package's own folder. */
function chooseTarget(
  source: LocatedSource,
  views: readonly ResourceLocationView[],
  request: DeleteRequest
): Step<ResourceLocationView> {
  const { id, location } = request;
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
  const refusedCopy = !view.holdsResource;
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

/** Why the call itself cannot delete, before any location is read, or null. */
function callRefusal(request: DeleteRequest): string | null {
  if (request.preview || request.confirm === true) return null;
  return `a delete that names a location removes files; re-send it with confirm: true.`;
}

/**
 * The one entry a named delete removes, or the reply that refuses it with nothing removed. Refused:
 * no `confirm: true` (unless a preview); an unlisted location; the package's own folder; a location that
 * does not hold the id (the reply names the ones that do); an id held nowhere; a refused copy whose
 * entry cannot be told exactly; and every doubt {@link entryDoubt} raises.
 */
export function planDeleteAtLocation(
  source: DeleteSource,
  request: DeleteRequest
): DeletePlanOutcome {
  const { id } = request;
  const blocked = callRefusal(request);
  if (blocked !== null) return refused(source.label, id, blocked);
  const views = locationViews(source, id);
  const target = chooseTarget(source, views, request);
  if (!target.ok) return refused(source.label, id, target.text);
  const view = target.value;
  const chosen = chooseEntry(source, view, id);
  if (!chosen.ok) return refused(source.label, id, chosen.text);

  const { entry, refusedCopy } = chosen.value;
  const served = views.find((candidate) => candidate.holdsResource);
  return {
    ok: true,
    plan: {
      id,
      location: request.location,
      root: view.path,
      kind: view.kind,
      entry,
      entryKind: lstatSync(entry).isDirectory() ? 'directory' : 'file',
      refusedCopy,
      servedBefore: served?.path ?? null,
    },
  };
}

/** How the removal went: done, or the sentence that says what failed and what was restored. */
export type DeleteRunOutcome = { ok: true } | { ok: false; refusal: ToolResponse };

/**
 * Remove the planned entry in one transaction whose target is the entry, so a failure in the
 * removal or in `afterRemove` (a type's own tidy-up inside the same folder) restores it.
 */
export async function runDeleteAtLocation(
  plan: DeletePlan,
  label: string,
  afterRemove?: () => Promise<void>
): Promise<DeleteRunOutcome> {
  const outcome = await new ResourceMutationTransaction().run({
    targets: [{ path: plan.entry, kind: plan.entryKind }],
    mutate: async () => {
      await rm(plan.entry, { recursive: true });
      await afterRemove?.();
    },
  });
  if (outcome.success) return { ok: true };
  const reason = outcome.error ?? 'no reason reported';
  if (outcome.rolledBack) {
    return {
      ok: false,
      refusal: notDeleted(
        label,
        plan.id,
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
export function anyCopyLeft(source: LocatedSource, id: string): boolean {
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
export function describeDeletion(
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
 * The version history after a named delete, as the reply's line, or the failure to return instead.
 * Purged as an unnamed delete purges it only when no location has a file for the id any more; while
 * one does, the id lives on and its history is left as it was.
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

/** The reply to a named delete that ran: {@link describeDeletion} first, then the type's lines. */
export function deletionReply(
  plan: DeletePlan,
  after: ResourceLocationView | undefined,
  lines: readonly string[]
): ToolResponse {
  const text = [describeDeletion(plan, after), `📁 Removed: ${plan.entry}`, ...lines].join('\n\n');
  return {
    content: [{ type: 'text', text }],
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

/**
 * The reply to a previewed named delete: the sentence {@link deletionReply} leads with, as what the
 * delete would do, then what it would do to the version history and the type's lines. Removes
 * nothing. The copy that would serve is {@link servedWithout}'s.
 */
export function previewDeletion(
  source: DeleteSource,
  plan: DeletePlan,
  lines: readonly string[] = []
): ToolResponse {
  const others = locationViews(source, plan.id).filter((view) => view.path !== plan.root);
  const after = servedWithout(source, plan);
  const keepsHistory = after !== undefined || heldLines(source, others, plan.id) !== '';
  const text = [
    describeDeletion(plan, after, 'would'),
    `🔍 **Preview** — deletion of ${source.label.toLowerCase()} '${plan.id}' at ${plan.root}`,
    `Nothing was removed.`,
    ...lines,
    keepsHistory
      ? `📜 Would keep its version history: another location still has a copy of "${plan.id}"`
      : `📜 Would also purge its \`version_history\` rows — a preview purges nothing`,
    `⚠️ Deletion cannot be undone — rollback cannot restore a deleted ${source.label.toLowerCase()}.`,
    `💡 Re-send as \`action:"delete"\` with \`location:"${plan.location}"\` and \`confirm: true\` to apply it.`,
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

/**
 * What a delete of `id` that names no location would remove and what would serve afterwards, or
 * null when the default write folder has the one copy there is, which leaves no question of which.
 * Such a delete acts on that folder alone, so when it has no copy the sentence says nothing would
 * be removed.
 *
 * `loadsNext` is whether that delete loads the copy that then ranks first. A gate's and a
 * framework's only unregisters the id, so their sentence says a reload is needed to serve it.
 */
export function unnamedDeletionForecast(
  source: DeleteSource,
  id: string,
  loadsNext: boolean
): string | null {
  const views = locationViews(source, id);
  const copies = views.filter((view) => view.holdsResource || holdsRefusedCopy(source, view, id));
  const served = views.find((view) => view.holdsResource);
  const target = copies.find((view) => view.defaultWrite);
  if (copies.length === 0 || (copies.length === 1 && target !== undefined)) return null;
  if (target === undefined) {
    const folder = views.find((view) => view.defaultWrite)?.path;
    const serving =
      served === undefined ? '' : ` "${id}" would still be served from ${served.path}.`;
    return (
      `A delete that names no location acts on ${folder}, which holds no copy of "${id}", so it ` +
      `would be refused and remove nothing.${serving}`
    );
  }
  const entry = source.locate(target.path, id);
  if (entry === null) {
    throw new Error(`${target.path} is listed as holding "${id}", but its entry cannot be found.`);
  }
  const after = views.find((view) => view.holdsResource && view !== target);
  const forecast = describeDeletion(
    {
      id,
      root: target.path,
      entry,
      refusedCopy: !target.holdsResource,
      servedBefore: served?.path ?? null,
    },
    after,
    'would'
  );
  if (loadsNext || after === undefined) return forecast;
  return (
    `${forecast} A delete that names no location only unregisters "${id}": re-send ` +
    `\`action:"reload"\` afterwards to load that copy.`
  );
}
