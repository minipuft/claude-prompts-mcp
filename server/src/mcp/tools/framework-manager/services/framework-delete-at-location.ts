// @lifecycle canonical - Removes the copy of a framework that the location a delete call names holds.
/**
 * Framework delete at a location: `resource_manager(resource_type:"framework", action:"delete",
 * id, location)`. Thin over `shared/delete-at-location.ts`, which decides and removes the one
 * folder `<root>/<lower-cased id>/`. This adds what is the framework type's own: the registry
 * follows the disk (the next location's copy is re-registered when one still holds the framework,
 * else it is removed and a selection naming it moves to the default), and the refresh an unnamed
 * delete makes. The refusals an unnamed delete gives a shipped or default framework run first, in
 * the lifecycle processor.
 */

import { reregisterFramework } from './framework-reregistration.js';
import { frameworkDeleteSource } from './framework-write-location.js';
import {
  deletionReply,
  planDeleteAtLocation,
  runDeleteAtLocation,
  servedAfter,
  settleHistory,
} from '../../shared/delete-at-location.js';
import { isPreviewRequest } from '../../shared/preview-action.js';

import type { ToolResponse } from '#shared/types/index.js';
import type { ResourceLocationView } from '#shared/utils/resource-write-location.js';
import type { DeleteSource } from '../../shared/delete-at-location.js';
import type { FrameworkResourceContext } from '../core/context.js';
import type { FrameworkManagerInput } from '../core/types.js';

/** Re-register the copy that serves now, or remove the framework when none does; the reply's line. */
async function followRegistry(
  ctx: FrameworkResourceContext,
  id: string,
  after: ResourceLocationView | undefined
): Promise<string> {
  if (after !== undefined) {
    return (await reregisterFramework(ctx, id))
      ? `🔄 Framework re-registered from ${after.path}`
      : `⚠️ The registry could not load the copy at ${after.path}; \`action: "reload"\` retries it`;
  }
  return (await ctx.frameworkManager.removeFramework(id))
    ? `🔄 Framework unregistered from the registry`
    : `ℹ️ It was not in the framework registry, so only the files were removed`;
}

/** Delete the copy of framework `args.id` held at `args.location`, and nothing else. */
export async function deleteFrameworkAtLocation(
  ctx: FrameworkResourceContext,
  args: FrameworkManagerInput & { id: string; location: string }
): Promise<ToolResponse> {
  const { id } = args;
  const source = (): DeleteSource =>
    frameworkDeleteSource(ctx.configManager, ctx.frameworkManager.getQuarantine());
  const planned = planDeleteAtLocation(source(), {
    id,
    location: args.location,
    confirm: args.confirm,
    preview: isPreviewRequest(args),
  });
  if (!planned.ok) return planned.refusal;
  const { plan } = planned;

  const removed = await runDeleteAtLocation(plan, 'Framework');
  if (!removed.ok) return removed.refusal;
  const history = await settleHistory(ctx.versionHistoryService, source(), plan);
  if (!history.ok)
    return { content: [{ type: 'text', text: `❌ ${history.failure}` }], isError: true };

  const registry = await followRegistry(ctx, id, servedAfter(source(), id));
  await ctx.onRefresh?.();
  return deletionReply(plan, servedAfter(source(), id), [history.line, registry]);
}
