// @lifecycle canonical - Where one gate create or update writes, and the copy of the gate held there.
/**
 * Gate write location: the gate manager's glue between a call's `location` and
 * `mcp/tools/shared/call-location.ts`, which owns everything that is not about gates (the refusal,
 * the reply's forecast line, the version row's description).
 *
 * `gateLocationSource` names the gate type's location list, default write folder and probes;
 * {@link resolveGateWriteLocation} resolves one call through it; and {@link gateToEdit} decides
 * what an update of a served gate starts from (the target's own copy, a repair of the target's
 * refused file, or a refusal). A gate the target does not hold is copied there as a whole folder
 * by `GateFileWriter` before the edit, as prompts and frameworks are.
 */

import { existsSync } from 'node:fs';
import * as path from 'node:path';

import {
  locationRowSuffix,
  resolveWriteLocation,
  unloadableCopyRefusal,
  type ResolvedLocation,
  type WriteLocationOutcome,
  type WriteLocationSource,
} from '../../shared/call-location.js';

import type { GateGuide } from '#engine/gates/types.js';
import type { ConfigManager, ToolResponse } from '#shared/types/index.js';
import type { QuarantinedResource, QuarantineView } from '#shared/utils/resource-quarantine.js';
import type { WriteAction } from '#shared/utils/resource-write-location.js';
import type { DeleteSource } from '../../shared/delete-at-location.js';

import { GateDefinitionLoader } from '#engine/gates/core/gate-definition-loader.js';
import { createGenericGateGuide } from '#engine/gates/registry/generic-gate-guide.js';
import { resolveContainedPath } from '#shared/utils/path-containment.js';
import { resourceEntryRoots } from '#shared/utils/resource-root-lookup.js';

/**
 * The folder `root`'s copy of gate `id` sits in: `root` itself (`<root>/<id>/gate.yaml`), else its
 * `<root>/<group>`, the order the loader reads them in. Undefined when `root` holds none, and for
 * an id that does not name one folder directly under `root` ("." would match any flat gate).
 */
export function gateFolderAt(root: string, id: string): string | undefined {
  try {
    const dir = path.resolve(resolveContainedPath(root, id));
    if (path.dirname(dir) !== path.resolve(root)) return undefined;
  } catch {
    return undefined;
  }
  return resourceEntryRoots([root], id, 'gate.yaml')[0];
}

/**
 * The quarantine record of the gate file `root` holds for `id`, when the server refused it. Only
 * the file the loader reads there counts, so a refused file in a group folder says nothing of a
 * flat copy beside it. With no file there, a record under `root` itself is one since removed.
 */
function refusedGateAt(
  quarantine: QuarantineView,
  root: string,
  id: string
): QuarantinedResource | undefined {
  const target = path.resolve(gateFolderAt(root, id) ?? root);
  return quarantine.byId(id.toLowerCase()).find((record) => path.resolve(record.root) === target);
}

/**
 * Gate `id`'s folder under `root`: the one holding its `gate.yaml` (`<root>/<id>/`, or that of a
 * group folder), else a `<root>/<id>/` without one, or null when there is neither.
 */
function locateGate(root: string, id: string): string | null {
  const folder = gateFolderAt(root, id);
  if (folder !== undefined) return path.join(folder, id);
  try {
    const dir = resolveContainedPath(root, id);
    return existsSync(dir) ? dir : null;
  } catch {
    return null;
  }
}

/** The gate type's location source for a delete: its folder, its refused file. */
export function gateDeleteSource(
  configManager: ConfigManager,
  quarantine: QuarantineView
): DeleteSource {
  return {
    ...gateLocationSource(configManager, quarantine),
    resourceType: 'gate',
    label: 'Gate',
    locate: locateGate,
    refusedPath: (root, id) => refusedGateAt(quarantine, root, id)?.path,
  };
}

/**
 * The gate type's location list, default write folder and probes. A folder holds a gate when its
 * `gate.yaml` is not one the server quarantined: a refused file serves nothing, so it is never
 * named as where the gate is served, and an update there is that file's repair.
 */
function gateLocationSource(
  configManager: ConfigManager,
  quarantine: QuarantineView
): WriteLocationSource {
  const refused = (root: string, id: string): boolean =>
    refusedGateAt(quarantine, root, id) !== undefined;
  return {
    listing: configManager.getResourceLocations('gates'),
    defaultRoot: configManager.getGatesDirectory(),
    holds: (root, id) => gateFolderAt(root, id) !== undefined && !refused(root, id),
    refused,
  };
}

/**
 * `resolveWriteLocation` for a gate id, the registry's quarantine read for refused copies. When the
 * location holds the gate in a group folder, healthy or refused, the returned `root` and the
 * forecast's are its `{root}/{group}`, so the write edits that copy and never places a flat one
 * beside it, which would be served instead.
 */
export function resolveGateWriteLocation(
  ctx: { configManager: ConfigManager; gateManager: { getQuarantine(): QuarantineView } },
  id: string,
  requested: string | undefined,
  action: WriteAction
): WriteLocationOutcome {
  const quarantine = ctx.gateManager.getQuarantine();
  const source = gateLocationSource(ctx.configManager, quarantine);
  const outcome = resolveWriteLocation(source, id, requested, action);
  if (!outcome.ok) return outcome;
  const { location } = outcome;
  const root = gateFolderAt(location.root, id);
  if (root === undefined || root === location.root) return outcome;
  return { ok: true, location: { ...location, root, forecast: { ...location.forecast, root } } };
}

/** One location's copy of a gate, or why the loader serves none there. */
type GateCopyRead =
  | { ok: true; gate: GateGuide }
  | { ok: false; reason: string | undefined; file: string | undefined };

/**
 * The gate `id` as the loader reads it from `root` alone (no other root consulted, nothing
 * cached), or the loader's own reason when it refused the file there. A copy reads its version
 * snapshot from it (`gate-copy-at-location.ts`).
 */
export function readGateCopyAt(root: string, id: string): GateCopyRead {
  const loader = new GateDefinitionLoader({ gatesDir: root, enableCache: false });
  const definition = loader.loadGate(id);
  if (definition !== undefined) return { ok: true, gate: createGenericGateGuide(definition) };
  const refused = loader.getQuarantine().byId(id.toLowerCase())[0];
  return { ok: false, reason: refused?.error, file: refused?.path };
}

/** What an update of a served gate starts from. */
type GateEditBase =
  | { kind: 'edit'; gate: GateGuide }
  | { kind: 'repair'; target: QuarantinedResource }
  | { kind: 'refused'; refusal: ToolResponse };

/**
 * What an update of a served gate edits.
 *
 * The served gate, unless the target location holds its own copy and the registry serves another
 * one; then that copy. A target copy the loader refused is the repair of that file when the server
 * quarantined it (the same repair an unserved gate gets, so its content never merges onto the
 * served copy), and a refusal when it did not. Never a fallback to the served copy.
 */
export function gateToEdit(
  served: GateGuide,
  location: ResolvedLocation,
  id: string,
  registry: { getQuarantine(): QuarantineView }
): GateEditBase {
  const servedFrom = served.getDefinition().sourceRoot;
  if (servedFrom !== undefined && path.resolve(servedFrom) === path.resolve(location.root)) {
    return { kind: 'edit', gate: served };
  }
  // A refused copy does not hold the gate for the forecast, so its record is read here.
  const target = refusedGateAt(registry.getQuarantine(), location.root, id);
  if (!location.forecast.editsInPlace && target === undefined) {
    return { kind: 'edit', gate: served };
  }
  const read = readGateCopyAt(location.root, id);
  if (read.ok) return { kind: 'edit', gate: read.gate };
  return target !== undefined
    ? { kind: 'repair', target }
    : { kind: 'refused', refusal: unloadableCopyRefusal('Gate', id, location.root, read) };
}

/** The version row for a repair of a quarantined gate; a named location is named, as `versionRowDescription` does. */
export function repairRowDescription(location: ResolvedLocation): string {
  return `Repair of quarantined gate via resource_manager${locationRowSuffix(location)}`;
}
