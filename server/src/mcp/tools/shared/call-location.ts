// @lifecycle canonical - The one caller-side step that resolves where a resource tool call writes and what that write does.
/**
 * Call location: the single wrapper the prompt, gate, framework and category managers each call
 * once per call, so the four cannot drift on where a write lands or how a copy is announced.
 *
 * `resource-write-location.ts` holds the pure decisions over a list of {@link ResourceLocationView}
 * (which folder, what the write does). This module builds that list from what a manager is handed
 * (the type's location listing, its default write folder, the id, the call's `location`, a probe
 * for "does this folder hold this id") and asks those decisions. It does filesystem probes (does a
 * folder exist, does it hold the id) and nothing else: no writes, no logging, no config reads.
 */

import { existsSync } from 'node:fs';
import * as path from 'node:path';

import type { ResourceLocationListing } from '#shared/types/config-manager.js';
import type {
  ResourceLocationKind,
  ResourceLocationView,
  WriteForecast,
} from '#shared/utils/resource-write-location.js';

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

type ResolvedLocation = Extract<CallLocation, { ok: true }>;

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

/** How a call names a view: its word, or its absolute path for a `listed` entry. */
function nameOf(view: ResourceLocationView): string {
  return view.kind === 'listed' ? view.path : view.kind;
}

/** One line per location a call may name; the bundle only when it is the default write folder. */
function choiceLines(locations: readonly ResourceLocationView[], id: string): string {
  return locations
    .filter((view) => view.kind !== 'bundled' || view.defaultWrite)
    .map((view) => {
      const where = view.kind === 'listed' ? '' : ` (${view.path})`;
      const marker = view.defaultWrite ? ' (default)' : '';
      const holding = view.holdsResource ? `already holds "${id}"` : `does not hold "${id}"`;
      return `- ${nameOf(view)}${where}${marker}: ${holding}`;
    })
    .join('\n');
}

/**
 * The refusal for a write that names no location and would copy a resource served from another
 * location, or null when the call named one or nothing is copied.
 *
 * Copying a resource into a folder nobody asked for is the one write whose destination the caller
 * may not intend, so it stops here, writes nothing, and lists the two real choices.
 */
export function describeUnnamedFork(location: ResolvedLocation, id: string): string | null {
  if (location.named || location.forecast.forksFrom === null) {
    return null;
  }
  return (
    `${describeForecast(location.forecast, id)} Nothing was written. ` +
    `This call named no location, so it must name one to proceed. ` +
    `Name the default location to make the copy at ${location.forecast.root} on purpose, ` +
    `or name another location to change or create the copy there. The locations you may name:\n` +
    choiceLines(location.locations, id)
  );
}
