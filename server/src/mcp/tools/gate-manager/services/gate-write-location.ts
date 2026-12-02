// @lifecycle canonical - Where one gate create or update writes, and the copy of the gate held there.
/**
 * Gate write location: the gate manager's glue between a call's `location` and
 * `mcp/tools/shared/call-location.ts`, which owns everything that is not about gates (the refusal,
 * the reply's forecast line, the version row's description).
 *
 * `gateLocationSource` names the gate type's location list, default write folder and holds probe;
 * {@link resolveGateWriteLocation} resolves one call through it; {@link gateToEdit} decides what an
 * update of a served gate starts from (the target's own copy, a repair of the target's refused
 * file, or a refusal); {@link carriedServedGateKeys} carries the served `gate.yaml`'s settings into a
 * re-created copy; and {@link gateLeadWithForecast} words a copy as `re-created`, because a gate
 * that is not held at the target is rebuilt from its loaded definition (`gate.yaml` and
 * `guidance.md`), not copied as a folder.
 */

import { existsSync, readFileSync } from 'node:fs';
import * as path from 'node:path';

import {
  leadWithForecast,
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

import { GateDefinitionLoader } from '#engine/gates/core/gate-definition-loader.js';
import { PRESERVED_GATE_YAML_KEYS } from '#engine/gates/core/gate-yaml-keys.js';
import { createGenericGateGuide } from '#engine/gates/registry/generic-gate-guide.js';
import { resolveContainedPath } from '#shared/utils/path-containment.js';
import { parseYamlOrThrow } from '#shared/utils/yaml/yaml-parser.js';

/** Whether `root` holds gate `id`: `<root>/<id>/gate.yaml` exists. An id that escapes `root` is held nowhere. */
function holdsGate(root: string, id: string): boolean {
  try {
    return existsSync(path.join(resolveContainedPath(root, id), 'gate.yaml'));
  } catch {
    return false;
  }
}

/** The gate type's location list, default write folder and holds probe. */
function gateLocationSource(configManager: ConfigManager): WriteLocationSource {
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

/** One location's copy of a gate, or why the loader serves none there. */
type GateCopyRead =
  | { ok: true; gate: GateGuide }
  | { ok: false; reason: string | undefined; file: string | undefined };

/**
 * The gate `id` as the loader reads it from `root` alone (no other root consulted, nothing
 * cached), or the loader's own reason when it refused the file there.
 */
function readGateCopyAt(root: string, id: string): GateCopyRead {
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
  const editsAnotherCopy =
    location.forecast.editsInPlace &&
    (servedFrom === undefined || path.resolve(servedFrom) !== path.resolve(location.root));
  if (!editsAnotherCopy) return { kind: 'edit', gate: served };
  const read = readGateCopyAt(location.root, id);
  if (read.ok) return { kind: 'edit', gate: read.gate };
  const target = registry
    .getQuarantine()
    .byId(id.toLowerCase())
    .find((record) => path.resolve(record.root) === path.resolve(location.root));
  return target !== undefined
    ? { kind: 'repair', target }
    : { kind: 'refused', refusal: unloadableCopyRefusal('Gate', id, location.root, read) };
}

/**
 * Preserved keys a re-created copy leaves out. `examples` names files beside the served
 * `gate.yaml` that a re-create does not copy, and the loader refuses a gate whose example file is
 * missing, so carrying it would write a copy that never loads.
 */
const NOT_RE_CREATED_KEYS: ReadonlySet<string> = new Set(['examples']);

/**
 * The served `gate.yaml`'s settings a re-created copy carries.
 *
 * An update that edits in place leaves a key the call did not send to the writer, which carries it
 * from the target's own file. A target that holds no copy has no file to carry from, so every
 * preserved key (`PRESERVED_GATE_YAML_KEYS`, derived from the gate schema) the served file declares
 * and `gateData` does not set is returned here, read raw so a loader default is never written;
 * {@link NOT_RE_CREATED_KEYS} excepted.
 */
export function carriedServedGateKeys(
  location: ResolvedLocation,
  served: GateGuide,
  id: string,
  gateData: object
): Record<string, unknown> {
  const servedFrom = served.getDefinition().sourceRoot;
  if (location.forecast.editsInPlace || servedFrom === undefined) return {};
  // The loader reads `{sourceRoot}/{lower-cased id}/gate.yaml` (`loadFromYamlDir`).
  const file = path.join(resolveContainedPath(servedFrom, id.toLowerCase()), 'gate.yaml');
  const declared = parseYamlOrThrow<Record<string, unknown>>(readFileSync(file, 'utf8'), {
    filename: file,
  });
  const supplied = gateData as Record<string, unknown>;
  return Object.fromEntries(
    PRESERVED_GATE_YAML_KEYS.filter(
      (key) =>
        !NOT_RE_CREATED_KEYS.has(key) && supplied[key] === undefined && declared[key] !== undefined
    ).map((key) => [key, declared[key]])
  );
}

/** The version row for a repair of a quarantined gate; a named location is named, as `versionRowDescription` does. */
export function repairRowDescription(location: ResolvedLocation): string {
  return `Repair of quarantined gate via resource_manager${locationRowSuffix(location)}`;
}
