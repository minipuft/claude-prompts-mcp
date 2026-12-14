// @lifecycle canonical - Removes the copy of a framework that the location a delete call names holds.
/**
 * Framework delete at a location: `resource_manager(resource_type:"framework", action:"delete",
 * id, location)`. Thin over `shared/delete-at-location.ts`, which decides and removes the one
 * folder `<root>/<lower-cased id>/`. This adds what is the framework type's own: the registry
 * follows the disk (the next location's copy is re-registered when one still holds the framework,
 * else it is removed and a selection naming it moves to the default), and the refresh an unnamed
 * delete makes. A shipped or default framework, which an unnamed delete refuses outright, is
 * refused here only when the named copy is the last one that serves it: removing a fork of it is
 * what a named delete exists for.
 */

import { reregisterFramework } from './framework-reregistration.js';
import { frameworkDeleteSource } from './framework-write-location.js';
import {
  deletionReply,
  locationViews,
  notDeleted,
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
import type { DeletePlan, DeleteSource } from '../../shared/delete-at-location.js';
import type { FrameworkResourceContext } from '../core/context.js';
import type { FrameworkManagerInput } from '../core/types.js';

/**
 * Why a delete must not leave framework `id` unserved, or undefined when nothing protects it: it
 * ships with the package, or it is the configured default framework (where the active framework
 * goes when its own is removed). Ids compare case-insensitively, as the framework state store
 * compares them. An unnamed delete refuses a protected id outright; a named delete refuses it only
 * when no other location would serve it afterwards.
 */
export function frameworkProtection(
  ctx: Pick<FrameworkResourceContext, 'frameworkManager' | 'configManager'>,
  id: string
): 'shipped' | 'default' | undefined {
  if (ctx.frameworkManager.isShippedFramework(id)) return 'shipped';
  const configuredDefault = ctx.configManager.getFrameworksConfig().defaultFramework;
  return id.toLowerCase() === configuredDefault.toLowerCase() ? 'default' : undefined;
}

/**
 * The refusal of a named delete that would leave a protected framework served from nowhere, or
 * null when another location still holds a copy that serves (that copy serves once this one goes).
 */
function lastCopyRefusal(
  ctx: FrameworkResourceContext,
  source: DeleteSource,
  plan: DeletePlan
): ToolResponse | null {
  const { id } = plan;
  const protection = frameworkProtection(ctx, id);
  if (protection === undefined) return null;
  const servedElsewhere = locationViews(source, id).some(
    (view) => view.holdsResource && view.path !== plan.root
  );
  if (servedElsewhere) return null;
  const what =
    protection === 'shipped'
      ? `it ships with the server`
      : `it is the configured default framework (frameworks.defaultFramework), which the active ` +
        `framework falls back to when its framework is removed`;
  return notDeleted(
    'Framework',
    id,
    `${what}, and no other location holds a copy of "${id}" that would serve it afterwards.`
  );
}

/**
 * Re-register the copy that serves now, or remove the framework when none does; the reply's
 * line. A copy (`framework-copy-at-location.ts`) follows the disk through it too.
 */
export async function followFrameworkRegistry(
  ctx: FrameworkResourceContext,
  id: string,
  after: ResourceLocationView | undefined
): Promise<RegistryOutcome> {
  if (after !== undefined) {
    const loaded = await reregisterFramework(ctx, id);
    const line = loaded
      ? `🔄 Framework re-registered from ${after.path}`
      : `⚠️ The registry could not load the copy at ${after.path}; \`action: "reload"\` retries it`;
    return { loaded, line };
  }
  const line = (await ctx.frameworkManager.removeFramework(id))
    ? `🔄 Framework unregistered from the registry`
    : `ℹ️ It was not in the framework registry, so only the files were removed`;
  return { loaded: false, line };
}

/** Delete the copy of framework `args.id` held at `args.location`, and nothing else; a preview removes nothing. */
export async function deleteFrameworkAtLocation(
  ctx: FrameworkResourceContext,
  args: FrameworkManagerInput & { id: string; location: string }
): Promise<ToolResponse> {
  const { id } = args;
  const preview = isPreviewRequest(args);
  const source = (): DeleteSource =>
    frameworkDeleteSource(ctx.configManager, ctx.frameworkManager.getQuarantine());
  const planned = planDeleteAtLocation(source(), {
    id,
    location: args.location,
    confirm: args.confirm,
    preview,
  });
  if (!planned.ok) return planned.refusal;
  const { plan } = planned;
  const lastCopy = lastCopyRefusal(ctx, source(), plan);
  if (lastCopy !== null) return lastCopy;
  if (preview) return previewDeletion(source(), plan);

  const removed = await runDeleteAtLocation(plan, 'Framework');
  if (!removed.ok) return removed.refusal;
  const history = await settleHistory(ctx.versionHistoryService, source(), plan);
  if (!history.ok)
    return { content: [{ type: 'text', text: `❌ ${history.failure}` }], isError: true };

  const registry = await followFrameworkRegistry(ctx, id, servedAfter(source(), id));
  await ctx.onRefresh?.();
  return deletionReply(plan, servedAfter(source(), id), [history.line, registry.line]);
}
