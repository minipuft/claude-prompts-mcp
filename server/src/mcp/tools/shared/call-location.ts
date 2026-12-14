// @lifecycle canonical - The one caller-side step that resolves where a resource tool call writes and what that write does.
/**
 * Call location: the one module the prompt, gate, framework and category managers each call per
 * create or update, so the four cannot drift on where a write lands or how a copy is announced.
 *
 * `resource-write-location.ts` holds the pure decisions over a list of {@link ResourceLocationView}
 * (which folder, what the write does). This module builds that list from a manager's
 * {@link WriteLocationSource} (its location listing, default write folder and a probe for "does
 * this folder hold this id"), asks those decisions, and words their outcome: the refusal, the
 * reply's leading forecast line and the version row's description. Its only I/O is those probes.
 */

import { existsSync } from 'node:fs';
import * as path from 'node:path';

import type { ResourceLocationListing } from '#shared/types/config-manager.js';
import type { ToolResponse } from '#shared/types/index.js';
import type {
  ForecastTense,
  ResourceLocationKind,
  ResourceLocationView,
  WriteAction,
  WriteForecast,
} from '#shared/utils/resource-write-location.js';

import { createRowDescription, updateRowDescription } from '#modules/versioning/index.js';
import {
  chooseWriteLocation,
  describeForecast,
  forecastWrite,
} from '#shared/utils/resource-write-location.js';

export interface CallLocationInput {
  /** The type's location list, from `configManager.getResourceLocations(typeDir)`; undefined when no path source is injected. */
  listing: ResourceLocationListing | undefined;
  /** The type's default write folder (what the manager writes to today), used as the single location when `listing` is undefined. */
  defaultRoot: string;
  /** The resource id this call acts on. */
  id: string;
  /** The call's `location` parameter, or undefined. */
  requested: string | undefined;
  /** Whether `root` holds files for `id` — each resource type supplies its own probe. */
  holds: (root: string, id: string) => boolean;
}

export type CallLocation =
  | {
      ok: true;
      root: string;
      kind: ResourceLocationKind;
      named: boolean;
      forecast: WriteForecast;
      locations: ResourceLocationView[];
    }
  | { ok: false; refusal: string };

/** Where one call writes: its root, the location kind, whether the call named it, the forecast. */
export type ResolvedLocation = Extract<CallLocation, { ok: true }>;

/** What the probes say about one folder; `holds` is never called on a folder that does not exist. */
function probeFolder(
  folder: string,
  id: string,
  holds: CallLocationInput['holds']
): Pick<ResourceLocationView, 'exists' | 'holdsResource'> {
  const exists = existsSync(folder);
  return { exists, holdsResource: exists && holds(folder, id) };
}

/**
 * One view per listing entry, in the listing's order (highest precedence first). With no listing
 * the type has one location: the folder the manager writes to today.
 *
 * @throws when the listing's write root is none of its entries: a state the path source cannot
 * produce, so inventing an entry would hide a wiring defect.
 */
function buildViews(input: CallLocationInput): ResourceLocationView[] {
  const { listing, defaultRoot, id, holds } = input;
  if (listing === undefined) {
    return [
      {
        path: defaultRoot,
        kind: 'profile',
        source: 'default write folder',
        defaultWrite: true,
        ...probeFolder(defaultRoot, id, holds),
      },
    ];
  }

  const writeRoot = path.resolve(listing.writeRoot);
  const views = listing.locations.map((entry): ResourceLocationView => ({
    ...entry,
    defaultWrite: path.resolve(entry.path) === writeRoot,
    ...probeFolder(entry.path, id, holds),
  }));
  if (!views.some((view) => view.defaultWrite)) {
    const listed = listing.locations.map((entry) => entry.path);
    throw new Error(
      `The write root ${listing.writeRoot} is not one of the listed resource locations: ` +
        `${listed.length > 0 ? listed.join(', ') : '(none listed)'}.`
    );
  }
  return views;
}

/**
 * Where this call writes and what writing there does: the folder (`root`, its `kind`, and whether
 * the call `named` it), the {@link WriteForecast}, and the views the answer was read from. A
 * `location` the call may not name comes back as `{ ok: false, refusal }`, the refusal unchanged.
 *
 * @throws when the listing's write root is none of its entries.
 */
export function resolveCallLocation(input: CallLocationInput): CallLocation {
  const locations = buildViews(input);
  const choice = chooseWriteLocation(locations, input.requested);
  if (!choice.ok) {
    return { ok: false, refusal: choice.refusal };
  }
  return {
    ok: true,
    root: choice.root,
    kind: choice.kind,
    named: choice.named,
    forecast: forecastWrite(locations, choice.root),
    locations,
  };
}

/** One line per location a call may name; the bundle only when it is the default write folder. */
export function choiceLines(locations: readonly ResourceLocationView[], id: string): string {
  return locations
    .filter((view) => view.kind !== 'bundled' || view.defaultWrite)
    .map((view) => {
      const name = view.kind === 'listed' ? view.path : `${view.kind} (${view.path})`;
      const marker = view.defaultWrite ? ' (default)' : '';
      const holding = view.holdsResource ? `already holds "${id}"` : `does not hold "${id}"`;
      return `- ${name}${marker}: ${holding}`;
    })
    .join('\n');
}

/**
 * The refusal for a write that names no location and would copy a resource served from another
 * location, or null when the call named one or nothing is copied.
 *
 * Copying a resource into a folder nobody asked for is the one write whose destination the caller
 * may not intend, so it stops here, writes nothing, and lists the two real choices. Every sentence
 * is conditional, because nothing was copied.
 */
export function describeUnnamedFork(location: ResolvedLocation, id: string): string | null {
  const { forecast } = location;
  if (location.named || forecast.forksFrom === null) {
    return null;
  }
  const serving =
    forecast.outrankedBy === null
      ? 'that copy would be what this project serves from then on'
      : `this project would keep serving the copy at ${forecast.outrankedBy}, which ranks above it`;
  return (
    `"${id}" is served from ${forecast.forksFrom} today. This call names no location, so it ` +
    `would copy it into ${forecast.root} (the default write folder here), and ${serving}. ` +
    `Nothing was written. To proceed the call must name one location: name the default ` +
    `location to make the copy at ${forecast.root} on purpose, or name another location to ` +
    `change or create the copy there. The locations you may name:\n` +
    choiceLines(location.locations, id)
  );
}

/** A type's listing, default folder, holds probe, and whether a folder holds a refused copy. */
export type WriteLocationSource = Pick<CallLocationInput, 'listing' | 'defaultRoot' | 'holds'> & {
  refused?: (root: string, id: string) => boolean;
};

export type WriteLocationOutcome =
  { ok: true; location: ResolvedLocation } | { ok: false; refusal: ToolResponse };

function refusalResponse(text: string): ToolResponse {
  return { content: [{ type: 'text', text }], isError: true };
}

/**
 * The folder this call writes to, or the reply that refuses it with nothing written: the refusal
 * `chooseWriteLocation` gives a location the call may not name, or, for an `update` only,
 * {@link describeUnnamedFork}'s for a write that names no location and would copy `id` from the
 * location that serves it. A `create` copies nothing, and an update of a folder holding a refused
 * copy is that copy's repair, so neither is refused for that.
 */
export function resolveWriteLocation(
  source: WriteLocationSource,
  id: string,
  requested: string | undefined,
  action: WriteAction
): WriteLocationOutcome {
  const location = resolveCallLocation({ ...source, id, requested });
  if (!location.ok) {
    return { ok: false, refusal: refusalResponse(location.refusal) };
  }
  const repairs = source.refused?.(location.root, id) === true;
  const unnamedFork = action === 'update' && !repairs ? describeUnnamedFork(location, id) : null;
  if (unnamedFork !== null) {
    return { ok: false, refusal: refusalResponse(unnamedFork) };
  }
  return { ok: true, location };
}

/**
 * The forecast sentence a reply leads with, or null when there is nothing to say: the call named no
 * location and the write edits in place or plainly creates, in a folder that already exists.
 * `copyVerb` names a copy of a type that re-creates its files from a loaded definition: `re-created`.
 */
export function forecastLine(
  location: ResolvedLocation,
  id: string,
  action: WriteAction,
  copyVerb?: 'copied' | 're-created',
  tense?: ForecastTense
): string | null {
  const { forecast } = location;
  const notable =
    location.named ||
    forecast.forksFrom !== null ||
    forecast.outrankedBy !== null ||
    forecast.createsLocation;
  return notable ? describeForecast(forecast, id, { action, copyVerb, tense }) : null;
}

/** `response` with {@link forecastLine} as its first line, or unchanged when that is null. */
export function leadWithForecast(
  response: ToolResponse,
  location: ResolvedLocation,
  id: string,
  action: WriteAction,
  copyVerb?: 'copied' | 're-created',
  tense?: ForecastTense
): ToolResponse {
  return leadWith(response, forecastLine(location, id, action, copyVerb, tense));
}

/** `response` with `line` as its first line, or unchanged when that is null. */
export function leadWith(response: ToolResponse, line: string | null): ToolResponse {
  if (line === null) return response;
  const [first, ...rest] = response.content;
  const lead = first === undefined ? line : `${line}\n\n${first.text}`;
  return { ...response, content: [{ type: 'text', text: lead }, ...rest] };
}

/**
 * The preview of a write, led by the forecast of that write. Unlike {@link leadWithForecast} it
 * always leads: a preview is asked where the write would land, the default folder included.
 */
export function leadWithPreviewForecast(
  preview: ToolResponse,
  location: ResolvedLocation,
  id: string,
  action: WriteAction
): ToolResponse {
  return leadWith(preview, describeForecast(location.forecast, id, { action, tense: 'would' }));
}

/** The refusal the real call gives, as its preview gives it: the same text, then that nothing would be written (or removed). */
export function previewRefusal(
  refusal: ToolResponse,
  nothing: 'written' | 'removed' = 'written'
): ToolResponse {
  const said = refusal.content.map((block) => block.text).join('\n');
  const text = `${said}\n\nThis is a preview: the real call would be refused the same way, so nothing would be ${nothing}.`;
  return { ...refusal, content: [{ type: 'text', text }] };
}

/** Refuses an update whose target holds a copy the loader cannot load and never quarantined. */
export function unloadableCopyRefusal(
  label: 'Prompt' | 'Gate' | 'Framework',
  id: string,
  root: string,
  failure: { reason: string | undefined; file: string | undefined }
): ToolResponse {
  const why = failure.reason === undefined ? '' : ` (the loader's reason: ${failure.reason})`;
  const file = failure.file === undefined ? '' : ` The file it refused: ${failure.file}.`;
  return refusalResponse(
    `${label} "${id}" was not updated. The copy of it held at ${root} could not be loaded${why}.` +
      `${file} Nothing was written. This update edits the copy at ${root}, and the project ` +
      `serves a different copy, so it will not start from the served copy instead. To go on, ` +
      `repair the copy at ${root} by hand, or name a different location.`
  );
}

/** What a version row description ends with: ` (location: <kind>, <root>)` for a named location, else nothing. */
export function locationRowSuffix(location: ResolvedLocation): string {
  return location.named ? ` (location: ${location.kind}, ${location.root})` : '';
}

/** The `resource_manager` version row description for a create or update, naming a named location. */
export function versionRowDescription(action: WriteAction, location: ResolvedLocation): string {
  const row = action === 'create' ? createRowDescription : updateRowDescription;
  return `${row('resource_manager')}${locationRowSuffix(location)}`;
}
