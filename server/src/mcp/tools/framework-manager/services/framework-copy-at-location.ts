// @lifecycle canonical - Places a copy of a framework in the location a `copy` call names.
/**
 * Framework copy: `resource_manager(resource_type:"framework", action:"copy", id, location,
 * from_location?)`. Thin over `shared/copy-at-location.ts`, which copies the framework's whole
 * folder `<root>/<lower-cased id>/` in one transaction with its version row. This adds what is the
 * framework type's own: its location source, the snapshot read from the copied framework's files,
 * and the registry following the disk afterwards (the copy that serves is re-registered, as after
 * a named delete).
 */

import { followFrameworkRegistry } from './framework-delete-at-location.js';
import { frameworkSnapshotContract } from './framework-snapshot-contract.js';
import { frameworkDeleteSource } from './framework-write-location.js';
import { copyAtLocation } from '../../shared/copy-at-location.js';

import type { ToolResponse } from '#shared/types/index.js';
import type { CopyRequest } from '../../shared/copy-resource.js';
import type { FrameworkResourceContext } from '../core/context.js';

/** Copy framework `request.id` to `request.location`, reading `request.fromLocation` or the copy that serves. */
export async function copyFrameworkToLocation(
  ctx: FrameworkResourceContext,
  request: CopyRequest,
  skipVersion: boolean
): Promise<ToolResponse> {
  const { id } = request;
  return copyAtLocation(
    frameworkDeleteSource(ctx.configManager, ctx.frameworkManager.getQuarantine()),
    request,
    {
      followRegistry: async (after) => [await followFrameworkRegistry(ctx, id, after)],
      snapshotAt: async (root) => {
        const existing = await ctx.fileService.loadExistingFramework(id, root);
        return existing === null ? undefined : frameworkSnapshotContract.project(id, existing);
      },
    },
    { service: ctx.versionHistoryService, skipVersion }
  );
}
