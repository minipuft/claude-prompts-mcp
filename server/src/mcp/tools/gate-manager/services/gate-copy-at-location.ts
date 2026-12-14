// @lifecycle canonical - Places a copy of a gate in the location a `copy` call names.
/**
 * Gate copy: `resource_manager(resource_type:"gate", action:"copy", id, location, from_location?)`.
 * Thin over `shared/copy-at-location.ts`, which copies the gate's whole folder `<root>/<id>/` in one
 * transaction with its version row. This adds what is the gate type's own: its location source,
 * the snapshot read from the copied gate, the registry following the disk afterwards (the copy
 * that serves is reloaded), and the refusal of a grouped source.
 *
 * A copy whose source is grouped (`<root>/<group>/<id>/gate.yaml`) is refused: whether it belongs
 * in the same group at the destination or beside its flat gates cannot be told from the call. A
 * grouped copy in a location that is not the source refuses nothing.
 */

import { followGateRegistry } from './gate-delete-at-location.js';
import { gateSnapshotContract } from './gate-snapshot-contract.js';
import { gateDeleteSource, gateFolderAt, readGateCopyAt } from './gate-write-location.js';
import { copyAtLocation } from '../../shared/copy-at-location.js';

import type { ToolResponse } from '#shared/types/index.js';
import type { CopyRequest } from '../../shared/copy-resource.js';
import type { GateResourceContext } from '../core/context.js';

/** The refusal of a source that holds gate `id` inside a group folder, or null. */
function groupedRefusal(sourceRoot: string, id: string): string | null {
  const folder = gateFolderAt(sourceRoot, id);
  if (folder === undefined || folder === sourceRoot) return null;
  return (
    `Gate "${id}" was not copied: it is held inside a group folder (${folder}), ` +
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
    ctx,
    source,
    request,
    {
      followRegistry: (after) => followGateRegistry(ctx, id, after),
      snapshotAt: async (root) => {
        const read = readGateCopyAt(root, id);
        return read.ok ? gateSnapshotContract.project(id, read.gate) : undefined;
      },
      refuseSource: (root) => groupedRefusal(root, id),
    },
    { service: ctx.versionHistoryService, skipVersion }
  );
}
