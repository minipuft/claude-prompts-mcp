// @lifecycle canonical - Which listed folder a resource write lands in, and what that write does to what is served.
/**
 * Resource write location: the one pure answer to two questions every tool manager asks before it
 * writes a resource.
 *
 * 1. {@link chooseWriteLocation} — which folder of the type's location list does this call write to?
 *    A call names no location (the server's default write folder), a location word (`project`,
 *    `profile`, `bundled`), or an absolute folder path. Anything else is refused with one message
 *    that lists what the caller may name.
 * 2. {@link forecastWrite} / {@link describeForecast} — what does writing there do to what is
 *    served? An edit in place, a plain create, or a copy from the location that serves the id
 *    today; and whether a higher-precedence copy keeps the written one from being served.
 *
 * The location list is `PathResolver.getResourceLocations` per entry, highest precedence first,
 * with the facts one call needs ({@link ResourceLocationView}) filled in by the caller. Precedence
 * itself is stated in `resource-root-lookup.ts` (an earlier location wins a duplicate id); this
 * module reads positions in the list it is handed and never re-orders it. No I/O.
 */

import * as path from 'node:path';

import type { ResourceLocationKind } from '../types/resource-location-report.js';

export type { ResourceLocationKind } from '../types/resource-location-report.js';

/**
 * One entry of a type's location list as the server reports it (structurally what
 * `PathResolver.getResourceLocations` returns per entry).
 */
export interface ResourceLocationEntry {
  path: string;
  kind: ResourceLocationKind;
  source: string;
}

/** An entry plus what one call needs to know about it. The list is ordered HIGHEST precedence first. */
export interface ResourceLocationView extends ResourceLocationEntry {
  /** This is where a call that names no location writes; exactly one view in a list has it. */
  defaultWrite: boolean;
  /** The folder exists on disk now. */
  exists: boolean;
  /** This resource id has files here. */
  holdsResource: boolean;
}

/** The folder one write lands in, or the one message that refuses the request. */
export type WriteLocationChoice =
  | { ok: true; root: string; kind: ResourceLocationKind; named: boolean }
  | { ok: false; refusal: string };

/** What writing one id to one location does to what the type serves. */
export interface WriteForecast {
  root: string;
  kind: ResourceLocationKind;
  /** The target already holds the id: the write edits that copy in place. */
  editsInPlace: boolean;
  /**
   * The location the id is served from today (the highest-precedence holder) when the target does
   * not hold it; `null` when the target holds it (edit in place) or nobody does (plain create).
   */
  forksFrom: string | null;
  /** Lower-precedence locations that hold the id; their copies are hidden once the target holds one. */
  outranks: string[];
  /**
   * The highest-precedence location above the target that holds the id: the copy this project
   * actually serves after the write, so the target's copy is not what is served. `null` when no
   * higher location holds it.
   */
  outrankedBy: string | null;
  /** The target folder does not exist yet; the write creates it. */
  createsLocation: boolean;
}

/** A request resolved to a view, or the reason it cannot be. */
type RequestMatch = { view: ResourceLocationView } | { reason: string };

/** The location words a caller may name. `listed` is a kind but never a value: it names no one folder. */
const NAMEABLE_KINDS: ReadonlySet<string> = new Set(['project', 'profile']);

/**
 * The view a call that names no location writes to. Exactly one view carries `defaultWrite`; any
 * other count means the list was built wrong, which is a programming error rather than a request
 * to refuse.
 */
function defaultView(locations: readonly ResourceLocationView[]): ResourceLocationView {
  const defaults = locations.filter((view) => view.defaultWrite);
  if (defaults.length !== 1) {
    throw new Error(
      `A resource location list must mark exactly one default write location; this one marks ${defaults.length}.`
    );
  }
  return defaults[0] as ResourceLocationView;
}

/** Why the package's own folder is not a write target by name. */
function bundledRefusal(view: ResourceLocationView): string {
  return (
    `${view.path} is the server's own resources folder, which is replaced when the package is ` +
    `upgraded, so it is never a write target by name. To make a copy of a bundled resource, name ` +
    `another location and the write copies it there`
  );
}

/**
 * The view an absolute path names: the entry whose folder IS the path, else the entry whose parent
 * is the path (a `paths.resources` entry is known to callers as `<entry>`, its view as
 * `<entry>/<type>`). The exact match wins over a parent match; among parent matches, precedence does.
 */
function matchAbsolutePath(
  locations: readonly ResourceLocationView[],
  requested: string
): ResourceLocationView | undefined {
  const wanted = path.resolve(requested);
  return (
    locations.find((view) => path.resolve(view.path) === wanted) ??
    locations.find((view) => path.dirname(path.resolve(view.path)) === wanted)
  );
}

/** Resolve a named request to a view, before the bundled rule is applied. */
function matchRequest(locations: readonly ResourceLocationView[], requested: string): RequestMatch {
  if (NAMEABLE_KINDS.has(requested) || requested === 'bundled') {
    const view = locations.find((entry) => entry.kind === requested);
    return view !== undefined
      ? { view }
      : { reason: `this resource type has no ${requested} location on this server` };
  }
  if (requested === 'listed') {
    return {
      reason:
        'several folders can be listed under paths.resources, so the word does not name one; name the folder by its absolute path',
    };
  }
  if (path.isAbsolute(requested)) {
    const view = matchAbsolutePath(locations, requested);
    return view !== undefined
      ? { view }
      : { reason: 'that folder is not one of the locations this server serves this type from' };
  }
  return {
    reason:
      'a location is a location word (project, profile) or the absolute path of a listed folder, and this is neither',
  };
}

/** The locations a caller may name, one line each as `kind — path`, the default marked. */
function validValues(locations: readonly ResourceLocationView[]): string {
  return locations
    .filter((view) => view.kind !== 'bundled' || view.defaultWrite)
    .map((view) => `- ${view.kind} — ${view.path}${view.defaultWrite ? ' (default)' : ''}`)
    .join('\n');
}

/** The one refusal message: what was asked, why it cannot be written, and what may be named. */
function refusalMessage(
  locations: readonly ResourceLocationView[],
  requested: string,
  reason: string
): string {
  return (
    `Cannot write to location "${requested}": ${reason}.\n` +
    `Name one of these locations by its word (project, profile) or its absolute path, or name none to use the default:\n` +
    validValues(locations)
  );
}

/**
 * The folder this call writes to.
 *
 * `requested` undefined → the default write view, `named: false`, whatever its kind (it is the
 * bundle when the server runs with the package as its own workspace). `project` / `profile` → the
 * entry of that kind. An absolute path → the entry whose folder is that path or whose parent is.
 * The bundle is accepted by name or path only when it IS the default. Everything else — `listed`,
 * a relative path, an unknown word, an unlisted folder — is refused.
 *
 * @throws when the list does not mark exactly one default write location.
 */
export function chooseWriteLocation(
  locations: readonly ResourceLocationView[],
  requested: string | undefined
): WriteLocationChoice {
  const fallback = defaultView(locations);
  if (requested === undefined) {
    return { ok: true, root: fallback.path, kind: fallback.kind, named: false };
  }

  const match = matchRequest(locations, requested);
  if ('reason' in match) {
    return { ok: false, refusal: refusalMessage(locations, requested, match.reason) };
  }
  const { view } = match;
  if (view.kind === 'bundled' && !view.defaultWrite) {
    return { ok: false, refusal: refusalMessage(locations, requested, bundledRefusal(view)) };
  }
  return { ok: true, root: view.path, kind: view.kind, named: true };
}

/**
 * What writing the id to `root` does, read from the positions of the locations that hold it.
 *
 * @throws when `root` is not the path of one of the views (unreachable for a root that came from
 * {@link chooseWriteLocation} on the same list).
 */
export function forecastWrite(
  locations: readonly ResourceLocationView[],
  root: string
): WriteForecast {
  const targetIndex = locations.findIndex((view) => view.path === root);
  if (targetIndex === -1) {
    throw new Error(`${root} is not one of the locations in this resource location list.`);
  }
  const target = locations[targetIndex] as ResourceLocationView;
  const holders = locations
    .map((view, index) => ({ view, index }))
    .filter(({ view }) => view.holdsResource);

  const higher = holders.filter(({ index }) => index < targetIndex);
  const served = holders[0];
  const outranking = higher[0];

  return {
    root: target.path,
    kind: target.kind,
    editsInPlace: target.holdsResource,
    forksFrom: !target.holdsResource && served !== undefined ? served.view.path : null,
    outranks: holders.filter(({ index }) => index > targetIndex).map(({ view }) => view.path),
    outrankedBy: outranking !== undefined ? outranking.view.path : null,
    createsLocation: !target.exists,
  };
}

/**
 * The verb phrases a forecast is worded with. `done` states the write as the reply to one that
 * ran; `would` states it for a call that writes nothing (a validate), so no sentence says or
 * implies that anything was created.
 */
const FORECAST_WORDS = {
  done: { is: 'is', lands: 'lands', keeps: 'keeps', landsBut: 'The write lands, but this project' },
  would: {
    is: 'would be',
    lands: 'would land',
    keeps: 'would keep',
    landsBut: 'The draft would land there, but this project',
  },
} as const;

/**
 * The clause for a target folder that does not exist yet. Creating the project folder also changes
 * where a write that names no location lands from then on, so only that kind says so.
 */
function describeCreation(forecast: WriteForecast, tense: ForecastTense): string {
  if (!forecast.createsLocation) return '';
  const words = FORECAST_WORDS[tense];
  const created = `; the folder ${forecast.root} does not exist yet and ${words.is} created`;
  return forecast.kind === 'project'
    ? `${created}, and from then on a write from this project that names no location ${words.lands} in the project folder`
    : created;
}

/** The first sentence: what happens to the id at the target. A create copies nothing. */
function describeAction(
  forecast: WriteForecast,
  id: string,
  copyVerb: string,
  action: WriteAction,
  tense: ForecastTense
): string {
  const creates = describeCreation(forecast, tense);
  const is = FORECAST_WORDS[tense].is;
  if (action === 'create') {
    return `"${id}" ${is} created at ${forecast.root}${creates}.`;
  }
  if (forecast.forksFrom !== null) {
    return `"${id}" ${is} ${copyVerb} from ${forecast.forksFrom} into ${forecast.root}${creates}.`;
  }
  if (forecast.editsInPlace) {
    return `"${id}" ${is} edited in place at ${forecast.root}${creates}.`;
  }
  return `"${id}" ${is} created at ${forecast.root}${creates}.`;
}

/**
 * The second sentence, when there is one: which copy is served after the write. An update that
 * copies, or a create beside a lower copy, outranks that copy, so the new one is served.
 */
function describeServing(
  forecast: WriteForecast,
  action: WriteAction,
  tense: ForecastTense
): string | undefined {
  const words = FORECAST_WORDS[tense];
  if (forecast.outrankedBy !== null) {
    return (
      `${words.landsBut} ${words.keeps} serving the copy at ${forecast.outrankedBy}, ` +
      `which ranks above ${forecast.root}.`
    );
  }
  const outranksACopy =
    action === 'create' ? forecast.outranks.length > 0 : forecast.forksFrom !== null;
  if (outranksACopy) {
    return `The new copy at ${forecast.root} ${words.is} what is served from then on.`;
  }
  return undefined;
}

/** The write a forecast is described for: a `create` copies nothing, an `update` may. */
export type WriteAction = 'create' | 'update';

/** Whether a forecast describes a write that ran (`done`, the default) or one a call only checks (`would`). */
export type ForecastTense = 'done' | 'would';

/**
 * How the reply of a repair (the rewrite of a file the loader refused, from what the call sends)
 * describes its write. A repair copies nothing: it edits the refused file in place when that file
 * is in the target folder (`refusedRoot`), and otherwise creates the id there. Returns `location`
 * with its forecast saying so, and the action to describe it as.
 */
export function repairLead<L extends { forecast: WriteForecast }>(
  location: L,
  refusedRoot: string
): { location: L; action: WriteAction } {
  const inPlace = path.resolve(refusedRoot) === path.resolve(location.forecast.root);
  const forecast = { ...location.forecast, editsInPlace: inPlace, forksFrom: null };
  return { location: { ...location, forecast }, action: inPlace ? 'update' : 'create' };
}

/**
 * One or two plain sentences an MCP caller reads before deciding to write: in-place edit, create, or
 * copy (`copyVerb`, default `copied`) from the location that serves the id today, whether the new
 * copy is served afterwards, and whether the folder is created. Every location is named by its
 * full path. `action: 'create'` (default `update`) always says "created at", never a copy.
 * `tense: 'would'` words the same facts for a call that writes nothing: "would be created at …".
 */
export function describeForecast(
  forecast: WriteForecast,
  id: string,
  options?: { copyVerb?: 'copied' | 're-created'; action?: WriteAction; tense?: ForecastTense }
): string {
  const action = options?.action ?? 'update';
  const tense = options?.tense ?? 'done';
  const lead = describeAction(forecast, id, options?.copyVerb ?? 'copied', action, tense);
  const serving = describeServing(forecast, action, tense);
  return serving === undefined ? lead : `${lead} ${serving}`;
}
