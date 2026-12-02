// @lifecycle canonical - Where one framework create or update writes, and which copy the update reads.
/**
 * Framework write location: the framework manager's glue between a call's `location` and
 * `mcp/tools/shared/call-location.ts`, which owns everything that is not about frameworks (the
 * refusal, the reply's forecast line, the version row's description).
 *
 * {@link frameworkLocationSource} names the framework type's location list, default write folder
 * and holds probe; {@link resolveFrameworkWriteLocation} resolves one call through it;
 * {@link frameworkCopyRoot} says which folder an update reads the framework's files from; and
 * {@link describeRegistration} words what re-registering did, because a write that a higher
 * location outranks does not change what is served.
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';

import {
  resolveWriteLocation,
  type ResolvedLocation,
  type WriteLocationOutcome,
  type WriteLocationSource,
} from '../../shared/call-location.js';

import type { ConfigManager } from '#shared/types/index.js';
import type { WriteAction } from '#shared/utils/resource-write-location.js';
import type { FrameworkResourceContext } from '../core/context.js';

import { resolveContainedPath } from '#shared/utils/path-containment.js';

/** The framework type's location list, default write folder and holds probe. */
export function frameworkLocationSource(configManager: ConfigManager): WriteLocationSource {
  return {
    listing: configManager.getResourceLocations('frameworks'),
    defaultRoot: configManager.getFrameworksDirectory(),
    // The layout `FrameworkFileWriter.getFrameworkDir` writes: `<root>/<lower-cased id>/framework.yaml`.
    holds: (root, id) =>
      existsSync(join(resolveContainedPath(root, id.toLowerCase()), 'framework.yaml')),
  };
}

/** `resolveWriteLocation` for a framework id, reading the source off the config manager. */
export function resolveFrameworkWriteLocation(
  context: Pick<FrameworkResourceContext, 'configManager'>,
  id: string,
  requested: string | undefined,
  action: WriteAction
): WriteLocationOutcome {
  return resolveWriteLocation(
    frameworkLocationSource(context.configManager),
    id,
    requested,
    action
  );
}

/**
 * The folder an update reads the framework's files from, and copies from when the target does not
 * hold it: the target's own copy when it holds one, else the location that serves the id
 * (`forksFrom`), else the root the registry stamped (nothing listed holds it).
 */
export function frameworkCopyRoot(
  location: ResolvedLocation,
  stampedRoot: string | undefined
): string | undefined {
  const { forecast } = location;
  return forecast.editsInPlace ? location.root : (forecast.forksFrom ?? stampedRoot);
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
  const description = 'Repair of quarantined framework via resource_manager';
  return location.named
    ? `${description} (location: ${location.kind}, ${location.root})`
    : description;
}
