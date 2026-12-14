// @lifecycle canonical - The location list and write forecast every `resource_manager` inspect returns.
/**
 * Inspect locations: what the prompt, gate, framework and category `inspect` actions say about
 * where a resource is held and where a write that names no `location` would land.
 *
 * Nothing is decided here. Each type's `resolve…WriteLocation` builds the list and the forecast
 * exactly as its `update` does; this module asks it for the unnamed location and shapes the answer.
 * It writes nothing, so the forecast is worded as what a write would do.
 */

import * as path from 'node:path';

import type { QuarantinedResource } from '#shared/utils/resource-quarantine.js';
import type {
  ResourceLocationView,
  WriteAction,
  WriteForecast,
} from '#shared/utils/resource-write-location.js';
import type { WriteLocationOutcome } from './call-location.js';

import { describeForecast, repairLead } from '#shared/utils/resource-write-location.js';

/** One entry of the type's location list, as `inspect` reports it. */
type InspectedLocation = Pick<
  ResourceLocationView,
  'kind' | 'path' | 'source' | 'defaultWrite' | 'holdsResource'
>;

/** The two keys `inspect` adds to its `structuredContent`. */
export interface InspectedLocations {
  /** Highest precedence first. */
  locations: InspectedLocation[];
  /**
   * The forecast for the default write location, and the sentence that words it. `requiresLocation`
   * is true when that write would copy the resource: an update naming no location is then refused.
   */
  write_forecast: WriteForecast & { summary: string; requiresLocation: boolean };
}

export interface InspectLocationsOptions {
  /** The quarantine records for this id; one at the target makes the write that file's repair. */
  refused?: readonly Pick<QuarantinedResource, 'root'>[] | undefined;
  /** `re-created` for a type that re-creates its files at the target instead of copying them. */
  copyVerb?: 're-created';
  /**
   * The sentence saying an update is refused, for a type that can be inspected while no location
   * holds it (a category folder with no `category.yaml`). It leads the summary in that case, and
   * the forecast after it is then what a `create` would do.
   */
  unheldUpdateRefused?: string;
}

/** What the forecast of a copy adds: the write it describes only happens when the call asks for it. */
const UNNAMED_UPDATE_REFUSED =
  'An update that names no location is refused with nothing written: name one of the locations.';

/**
 * The location list and the forecast of a write that names no `location`.
 *
 * `resolve` is the type's own resolver with no location requested. It is asked as a `create`: the
 * one action that is never refused for forking, and the forecast does not depend on the action. An
 * `update` that would fork is the case the forecast exists to show, so it must not come back as a
 * refusal here.
 *
 * @throws when the resolver refuses, which it does not for an unnamed create.
 */
export function inspectLocations(
  resolve: (action: WriteAction) => WriteLocationOutcome,
  id: string,
  options: InspectLocationsOptions = {}
): InspectedLocations {
  const outcome = resolve('create');
  if (!outcome.ok) {
    throw new Error(`The default write location of "${id}" was refused, so inspect has none.`);
  }
  const target = path.resolve(outcome.location.root);
  const repairs = options.refused?.some((record) => path.resolve(record.root) === target) === true;
  const { location, action } = repairs
    ? repairLead(outcome.location, outcome.location.root)
    : { location: outcome.location, action: 'update' as const };
  const requiresLocation = location.forecast.forksFrom !== null;
  const forecast = describeForecast(location.forecast, id, {
    action,
    copyVerb: options.copyVerb,
    tense: 'would',
  });
  const held = location.locations.some((view) => view.holdsResource);
  const summary =
    held || options.unheldUpdateRefused === undefined
      ? forecast
      : `${options.unheldUpdateRefused} ${forecast}`;

  return {
    locations: location.locations.map((view) => ({
      kind: view.kind,
      path: view.path,
      source: view.source,
      defaultWrite: view.defaultWrite,
      holdsResource: view.holdsResource,
    })),
    write_forecast: {
      ...location.forecast,
      summary: requiresLocation ? `${summary} ${UNNAMED_UPDATE_REFUSED}` : summary,
      requiresLocation,
    },
  };
}

/** The forecast as a paragraph of an inspect's readable text. */
export function formatWriteForecast(inspected: InspectedLocations): string {
  return `\n\n📌 Write forecast (default location): ${inspected.write_forecast.summary}`;
}
