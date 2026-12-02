// @lifecycle canonical - Where one gate create or update writes, and the copy of the gate held there.
/**
 * Gate write location: the gate manager's glue between a call's `location` and
 * `mcp/tools/shared/call-location.ts`, which owns everything that is not about gates (the refusal,
 * the reply's forecast line, the version row's description).
 *
 * {@link gateLocationSource} names the gate type's location list, default write folder and holds
 * probe; {@link resolveGateWriteLocation} resolves one call through it; {@link loadGateCopyAt}
 * reads the copy one location holds; and {@link gateLeadWithForecast} words a copy as `re-created`,
 * because a gate that is not held at the target is rebuilt from its loaded definition (`gate.yaml`
 * and `guidance.md`), not copied as a folder.
 */

import { existsSync } from 'node:fs';
import * as path from 'node:path';

import {
  leadWithForecast,
  resolveWriteLocation,
  type ResolvedLocation,
  type WriteLocationOutcome,
  type WriteLocationSource,
} from '../../shared/call-location.js';

import type { GateGuide } from '#engine/gates/types.js';
import type { ConfigManager, ToolResponse } from '#shared/types/index.js';
import type { WriteAction } from '#shared/utils/resource-write-location.js';

import { GateDefinitionLoader } from '#engine/gates/core/gate-definition-loader.js';
import { createGenericGateGuide } from '#engine/gates/registry/generic-gate-guide.js';
import { resolveContainedPath } from '#shared/utils/path-containment.js';

/** Whether `root` holds gate `id`: `<root>/<id>/gate.yaml` exists. An id that escapes `root` is held nowhere. */
function holdsGate(root: string, id: string): boolean {
  try {
    return existsSync(path.join(resolveContainedPath(root, id), 'gate.yaml'));
  } catch {
    return false;
  }
}

/** The gate type's location list, default write folder and holds probe. */
export function gateLocationSource(configManager: ConfigManager): WriteLocationSource {
  return {
    listing: configManager.getResourceLocations('gates'),
    defaultRoot: configManager.getGatesDirectory(),
    holds: holdsGate,
  };
}

/** `resolveWriteLocation` for a gate id. */
export function resolveGateWriteLocation(
  configManager: ConfigManager,
  id: string,
  requested: string | undefined,
  action: WriteAction
): WriteLocationOutcome {
  return resolveWriteLocation(gateLocationSource(configManager), id, requested, action);
}

/** The reply led with the forecast, a gate copy worded `re-created`. */
export function gateLeadWithForecast(
  response: ToolResponse,
  location: ResolvedLocation,
  id: string,
  action: WriteAction
): ToolResponse {
  return leadWithForecast(response, location, id, action, 're-created');
}

/**
 * The gate `id` as the loader reads it from `root` alone (no other root consulted, nothing
 * cached), or undefined when that root serves no such gate.
 */
export function loadGateCopyAt(root: string, id: string): GateGuide | undefined {
  const loader = new GateDefinitionLoader({ gatesDir: root, enableCache: false });
  const definition = loader.loadGate(id);
  return definition === undefined ? undefined : createGenericGateGuide(definition);
}

/**
 * The gate an update edits. The location's own copy when it holds one that the registry does not
 * serve (a lower location outranked by a higher one), so a field the call leaves out keeps that
 * copy's value and none of the served copy's; otherwise the served gate.
 */
export function gateToEdit(served: GateGuide, location: ResolvedLocation, id: string): GateGuide {
  const servedFrom = served.getDefinition().sourceRoot;
  const editsAnotherCopy =
    location.forecast.editsInPlace &&
    (servedFrom === undefined || path.resolve(servedFrom) !== path.resolve(location.root));
  return (editsAnotherCopy ? loadGateCopyAt(location.root, id) : undefined) ?? served;
}

/** The version row for a repair of a quarantined gate; a named location is named, as `versionRowDescription` does. */
export function repairRowDescription(location: ResolvedLocation): string {
  const description = 'Repair of quarantined gate via resource_manager';
  return location.named
    ? `${description} (location: ${location.kind}, ${location.root})`
    : description;
}
