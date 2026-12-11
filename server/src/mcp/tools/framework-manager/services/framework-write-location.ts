// @lifecycle canonical - Where one framework create or update writes, and which copy the update reads.
/**
 * Framework write location: the framework manager's glue between a call's `location` and
 * `mcp/tools/shared/call-location.ts`, which owns everything that is not about frameworks (the
 * refusal, the reply's forecast line, the version row's description).
 *
 * {@link frameworkLocationSource} names the framework type's location list, default write folder
 * and probes; {@link resolveFrameworkWriteLocation} resolves one call through it;
 * {@link frameworkUpdateBase} decides what an update of a served framework starts from (the files
 * of the copy it edits, a repair of the target's refused file, or a refusal); and
 * {@link describeRegistration} words what re-registering did, because a write that a higher
 * location outranks does not change what is served.
 */

import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

import {
  locationRowSuffix,
  resolveWriteLocation,
  unloadableCopyRefusal,
  type ResolvedLocation,
  type WriteLocationOutcome,
  type WriteLocationSource,
} from '../../shared/call-location.js';

import type { ConfigManager, ToolResponse } from '#shared/types/index.js';
import type { QuarantinedResource, QuarantineView } from '#shared/utils/resource-quarantine.js';
import type { WriteAction } from '#shared/utils/resource-write-location.js';
import type { ExistingFrameworkData } from './framework-file-writer.js';
import type { DeleteSource } from '../../shared/delete-at-location.js';
import type { FrameworkResourceContext } from '../core/context.js';

import { RuntimeFrameworkLoader } from '#engine/frameworks/definitions/runtime-framework-loader.js';
import { resolveContainedPath } from '#shared/utils/path-containment.js';

/** The quarantine record of the framework file `root` holds for `id`, when the server refused it. */
function refusedFrameworkAt(
  quarantine: QuarantineView,
  root: string,
  id: string
): QuarantinedResource | undefined {
  return quarantine.byId(id.toLowerCase()).find((record) => resolve(record.root) === resolve(root));
}

/**
 * The framework type's location list, default write folder and probes. A folder holds a framework
 * when its `framework.yaml` is not one the server quarantined: a refused file serves nothing, so it
 * is never named as where the framework is served, and an update there is that file's repair.
 */
export function frameworkLocationSource(
  configManager: ConfigManager,
  quarantine: QuarantineView
): WriteLocationSource {
  const refused = (root: string, id: string): boolean =>
    refusedFrameworkAt(quarantine, root, id) !== undefined;
  return {
    listing: configManager.getResourceLocations('frameworks'),
    defaultRoot: configManager.getFrameworksDirectory(),
    // The layout `FrameworkFileWriter.getFrameworkDir` writes: `<root>/<lower-cased id>/framework.yaml`.
    holds: (root, id) =>
      existsSync(join(resolveContainedPath(root, id.toLowerCase()), 'framework.yaml')) &&
      !refused(root, id),
    refused,
  };
}

/** Framework `id`'s folder under `root` (`<root>/<lower-cased id>/`), or null when there is none. */
function locateFramework(root: string, id: string): string | null {
  try {
    const dir = resolveContainedPath(root, id.toLowerCase());
    return existsSync(dir) ? dir : null;
  } catch {
    return null;
  }
}

/** The framework type's location source for a delete that names a location. */
export function frameworkDeleteSource(
  configManager: ConfigManager,
  quarantine: QuarantineView
): DeleteSource {
  return {
    ...frameworkLocationSource(configManager, quarantine),
    resourceType: 'framework',
    label: 'Framework',
    locate: locateFramework,
    refusedPath: (root, id) => refusedFrameworkAt(quarantine, root, id)?.path,
  };
}

/** `resolveWriteLocation` for a framework id, reading the source off the framework context. */
export function resolveFrameworkWriteLocation(
  context: Pick<FrameworkResourceContext, 'configManager' | 'frameworkManager'>,
  id: string,
  requested: string | undefined,
  action: WriteAction
): WriteLocationOutcome {
  const quarantine = context.frameworkManager.getQuarantine();
  return resolveWriteLocation(
    frameworkLocationSource(context.configManager, quarantine),
    id,
    requested,
    action
  );
}

/** What an update of a served framework starts from. */
export type FrameworkUpdateBase =
  | { kind: 'edit'; servedRoot: string | undefined; existingData: ExistingFrameworkData }
  | { kind: 'repair'; target: QuarantinedResource }
  | { kind: 'refused'; refusal: ToolResponse };

/**
 * Why the loader serves no framework `id` from `root` alone (no other root consulted, nothing
 * cached), or undefined when it serves one there.
 */
function frameworkCopyFailure(
  root: string,
  id: string
): { reason: string | undefined; file: string | undefined } | undefined {
  const loader = new RuntimeFrameworkLoader({ frameworksDir: root, enableCache: false });
  if (loader.loadFramework(id) !== undefined) return undefined;
  const refused = loader.getQuarantine().byId(id.toLowerCase())[0];
  return { reason: refused?.error, file: refused?.path };
}

/**
 * What an update of a served framework edits, and the folder its files are read from.
 *
 * The served framework, read from the location that serves it (`forksFrom`, else the root the
 * registry stamped), unless the target location holds its own copy and the registry serves
 * another one; then that copy. A target copy the loader refuses is the repair of that file when
 * the server quarantined it, and refused with nothing written when it did not, as for prompts and
 * gates: never a fallback to the served copy. The folder read is also the one the writer copies
 * from when the target holds no copy.
 */
export async function frameworkUpdateBase(
  context: Pick<FrameworkResourceContext, 'fileService' | 'frameworkManager'>,
  location: ResolvedLocation,
  id: string,
  stampedRoot: string | undefined
): Promise<FrameworkUpdateBase> {
  const { forecast, root } = location;
  // A refused copy does not hold the framework for the forecast, so its record is read here.
  const target = refusedFrameworkAt(context.frameworkManager.getQuarantine(), root, id);
  const heldHere = forecast.editsInPlace || target !== undefined;
  if (heldHere && (stampedRoot === undefined || resolve(stampedRoot) !== resolve(root))) {
    const failure = frameworkCopyFailure(root, id);
    if (failure !== undefined && target !== undefined) return { kind: 'repair', target };
    if (failure !== undefined) {
      return { kind: 'refused', refusal: unloadableCopyRefusal('Framework', id, root, failure) };
    }
  }
  const servedRoot = heldHere ? root : (forecast.forksFrom ?? stampedRoot);
  const existingData = await context.fileService.loadExistingFramework(id, servedRoot);
  if (existingData !== null) return { kind: 'edit', servedRoot, existingData };
  const corrupted = `❌ Failed to load framework files for '${id}'. Files may be corrupted.`;
  return {
    kind: 'refused',
    refusal: { content: [{ type: 'text', text: corrupted }], isError: true },
  };
}

/**
 * What re-registering a just-written framework did. A write that a higher location outranks leaves
 * the registry serving that location's copy, so the written content is not live even though the
 * registration succeeded.
 */
export function describeRegistration(registered: boolean, location: ResolvedLocation): string {
  const { outrankedBy } = location.forecast;
  if (registered && outrankedBy !== null) {
    return (
      `🔄 Re-registered in the framework registry — it still serves the copy at ${outrankedBy}, ` +
      `which ranks above ${location.root}, so the new content is not live in this process`
    );
  }
  return registered
    ? `🔄 Re-registered in the framework registry — the new content is live in this process`
    : `⚠️ Written to disk but NOT re-registered in this server process. The files on disk are ` +
        `what you asked for; until this resolves, the framework serves its previous content. ` +
        `\`action: "reload"\` retries the same registration and will fail the same way unless the ` +
        `cause was transient — check the server log for the reason, then restart.`;
}

/** The version row description of a repair of a quarantined framework, naming a named location. */
export function repairRowDescription(location: ResolvedLocation): string {
  return `Repair of quarantined framework via resource_manager${locationRowSuffix(location)}`;
}
