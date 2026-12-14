// @lifecycle canonical - Places a copy of a gate in the location a `copy` call names.
/**
 * Gate copy: `resource_manager(resource_type:"gate", action:"copy", id, location, from_location?)`.
 * Thin over `shared/copy-at-location.ts`, which copies the gate's whole folder `<root>/<id>/` in one
 * transaction with its version row. This adds what is the gate type's own: its location source,
 * the snapshot read from the copied gate, the registry following the disk afterwards (the copy
 * that serves is reloaded), and the refusal of a grouped gate.
 *
 * A grouped gate (`<root>/<group>/<id>/gate.yaml`) is refused: the gate source's `locate` finds
 * only `<root>/<id>/`, so where the copy belongs (which group, or none) cannot be told exactly,
 * and a copy read from a flat holder below it would not be the copy the loader serves.
 */

import { followGateRegistry } from './gate-delete-at-location.js';
import { gateSnapshotContract } from './gate-snapshot-contract.js';
import { gateDeleteSource, readGateCopyAt } from './gate-write-location.js';
import { copyAtLocation } from '../../shared/copy-at-location.js';
import { locationViews } from '../../shared/delete-at-location.js';

import type { ToolResponse } from '#shared/types/index.js';
import type { CopyRequest, CopySource } from '../../shared/copy-resource.js';
import type { GateResourceContext } from '../core/context.js';

import { resourceEntryRoots } from '#shared/utils/resource-root-lookup.js';

/** The group folders (`<root>/<group>`) that hold gate `id` in a location with no flat copy. */
function groupedCopies(source: CopySource, id: string): string[] {
  return locationViews(source, id).flatMap((view) => {
    const base = resourceEntryRoots([view.path], id.toLowerCase(), 'gate.yaml')[0];
    return base !== undefined && base !== view.path ? [base] : [];
  });
}

/** The refusal of a gate some location holds only inside a group folder, or null. */
function groupedRefusal(source: CopySource, id: string): string | null {
  const grouped = groupedCopies(source, id);
  if (grouped.length === 0) return null;
  return (
    `Gate "${id}" was not copied: it is held inside a group folder (${grouped.join(', ')}), ` +
    `and where a copy of a grouped gate belongs cannot be told exactly. Copy its folder by ` +
    `hand. Nothing was written.`
  );
}

/** Copy gate `request.id` to `request.location`, reading `request.fromLocation` or the copy that serves. */
export async function copyGateToLocation(
  ctx: GateResourceContext,
  request: CopyRequest,
  skipVersion: boolean
): Promise<ToolResponse> {
  const { id } = request;
  const source = gateDeleteSource(ctx.configManager, ctx.gateManager.getQuarantine());
  return copyAtLocation(
    source,
    request,
    {
      followRegistry: async (after) => [await followGateRegistry(ctx, id, after)],
      snapshotAt: async (root) => {
        const read = readGateCopyAt(root, id);
        return read.ok ? gateSnapshotContract.project(id, read.gate) : undefined;
      },
      refuseFirst: () => groupedRefusal(source, id),
    },
    { service: ctx.versionHistoryService, skipVersion }
  );
}
