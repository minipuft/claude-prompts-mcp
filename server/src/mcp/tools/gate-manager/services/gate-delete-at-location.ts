// @lifecycle canonical - Removes the copy of a gate that the location a delete call names holds.
/**
 * Gate delete at a location: `resource_manager(resource_type:"gate", action:"delete", id,
 * location)`. Thin over `shared/delete-at-location.ts`, which decides and removes the one folder
 * `<root>/<id>/`. This adds what is the gate type's own: the registry follows the disk (the next
 * location's copy is loaded when one still holds the gate, else the gate is unregistered), the
 * refresh and the change-log entry an unnamed delete makes.
 */

import { gateDeleteSource } from './gate-write-location.js';
import {
  deletionReply,
  planDeleteAtLocation,
  previewDeletion,
  runDeleteAtLocation,
  servedAfter,
  settleHistory,
} from '../../shared/delete-at-location.js';
import { isPreviewRequest } from '../../shared/preview-action.js';

import type { ToolResponse } from '#shared/types/index.js';
import type { ResourceLocationView } from '#shared/utils/resource-write-location.js';
import type { RegistryOutcome } from '../../shared/copy-at-location.js';
import type { DeleteSource } from '../../shared/delete-at-location.js';
import type { GateResourceContext } from '../core/context.js';
import type { GateManagerInput } from '../core/types.js';

import { logMcpToolChange } from '#shared/core/resource-change-log.js';

/**
 * Load the copy that serves now, or unregister the gate when none does; the reply's line. A copy
 * (`gate-copy-at-location.ts`) follows the disk through it too.
 */
export async function followGateRegistry(
  ctx: GateResourceContext,
  id: string,
  after: ResourceLocationView | undefined
): Promise<RegistryOutcome> {
  if (after !== undefined) {
    const loaded = await ctx.gateManager.reload(id);
    const line = loaded
      ? `🔄 Gate reloaded in the registry from ${after.path}`
      : `⚠️ The registry could not load the copy at ${after.path}; \`action: "reload"\` retries it`;
    return { loaded, line };
  }
  const line = ctx.gateManager.unregister(id)
    ? `🔄 Gate unregistered from registry`
    : `ℹ️ It was not in the gate registry, so only the files were removed`;
  return { loaded: false, line };
}

/** Delete the copy of gate `args.id` held at `args.location`, and nothing else; a preview removes nothing. */
export async function deleteGateAtLocation(
  ctx: GateResourceContext,
  args: GateManagerInput & { id: string; location: string }
): Promise<ToolResponse> {
  const { id } = args;
  const preview = isPreviewRequest(args);
  const source = (): DeleteSource =>
    gateDeleteSource(ctx.configManager, ctx.gateManager.getQuarantine());
  const planned = planDeleteAtLocation(source(), {
    id,
    location: args.location,
    confirm: args.confirm,
    preview,
  });
  if (!planned.ok) return planned.refusal;
  const { plan } = planned;
  if (preview) return previewDeletion(source(), plan);

  const removed = await runDeleteAtLocation(plan, 'Gate');
  if (!removed.ok) return removed.refusal;
  const history = await settleHistory(ctx.versionHistoryService, source(), plan);
  if (!history.ok)
    return { content: [{ type: 'text', text: `❌ ${history.failure}` }], isError: true };

  const registry = await followGateRegistry(ctx, id, servedAfter(source(), id));
  await ctx.onRefresh?.();
  void logMcpToolChange(ctx.logger, {
    operation: 'removed',
    resourceType: 'gate',
    resourceId: id,
    filePath: `${plan.entry}/gate.yaml`,
  });
  return deletionReply(plan, servedAfter(source(), id), [history.line, registry.line]);
}
