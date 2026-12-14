// @lifecycle canonical - Removes the one category declaration a delete call acts on.
/**
 * Category delete: `resource_manager(resource_type:"category", action:"delete", id, location?)`.
 * Thin over `shared/delete-at-location.ts`, which decides and removes the one file
 * `<root>/<id>/category.yaml`: the named location's, or the default write folder's when the call
 * names none. Never the prompts filed in that folder, and the reply says so: the folder is what a
 * caller pictures when they type `delete`. The folder goes too only when the declaration was the
 * last thing in it, since an empty folder still loads as a category, and inside the same
 * transaction, so a failure puts both back. Then the refresh, which is a category's registration.
 */

import { readdir, rmdir } from 'node:fs/promises';
import * as path from 'node:path';

import { categoryDeleteSource, describeMissingDeclaration } from './category-write-location.js';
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
import type {
  DeletePlan,
  DeleteSource,
  UnnamedDeleteWording,
} from '../../shared/delete-at-location.js';
import type { CategoryResourceContext } from '../core/context.js';
import type { CategoryManagerInput } from '../core/types.js';

import { discoverYamlPromptsInCategory } from '#modules/prompts/category-maintenance.js';

/** What removing the planned declaration does to the folder it sits in. */
async function folderOf(
  plan: DeletePlan
): Promise<{ folder: string; promptsHeld: number; emptied: boolean }> {
  const folder = path.dirname(plan.entry);
  return {
    folder,
    promptsHeld: discoverYamlPromptsInCategory(folder).length,
    emptied: (await readdir(folder)).length === 1,
  };
}

/** The reply's wording for a category delete that names no location. */
function unnamedWording(ctx: CategoryResourceContext, id: string): UnnamedDeleteWording {
  return {
    deleted: `✅ Category '${id}' declaration deleted`,
    failed: `❌ Failed to delete category.yaml`,
    notFound: () => {
      const root = ctx.configManager.getResolvedPromptsDirectory();
      return `❌ ${describeMissingDeclaration(ctx.configManager, id, root)}`;
    },
    wouldRemove: async (plan) => {
      const { folder, promptsHeld, emptied } = await folderOf(plan);
      return [
        `📁 Would remove the declaration: ${plan.entry}`,
        `📦 Would NOT remove the ${promptsHeld} prompt(s) in ${folder}; the category keeps ` +
          `serving them under a name and description derived from its directory name`,
        ...(emptied
          ? [`🗂️ The directory would then be empty and is removed with the declaration`]
          : []),
      ];
    },
  };
}

/** Delete the one declaration of category `args.id` the call acts on, and nothing else; a preview removes nothing. */
export async function deleteCategoryAtLocation(
  ctx: CategoryResourceContext,
  args: CategoryManagerInput & { id: string }
): Promise<ToolResponse> {
  const { id } = args;
  const preview = isPreviewRequest(args);
  const source = (): DeleteSource => categoryDeleteSource(ctx.configManager);
  const planned = planDeleteAtLocation(source(), {
    id,
    location: args.location,
    confirm: args.confirm,
    preview,
    unnamed: unnamedWording(ctx, id),
  });
  if (!planned.ok) return planned.refusal;
  const { plan } = planned;

  const { folder, promptsHeld, emptied } = await folderOf(plan);
  if (preview) {
    const folderLine = emptied
      ? `🗂️ The folder ${folder} holds nothing else and would be removed with it`
      : `📦 ${promptsHeld} prompt(s) in ${folder} would NOT be removed`;
    return previewDeletion(source(), plan, [folderLine]);
  }
  const tidied = { folderRemoved: false };
  const removed = await runDeleteAtLocation(plan, 'Category', async () => {
    if ((await readdir(folder)).length === 0) {
      await rmdir(folder);
      tidied.folderRemoved = true;
    }
  });
  if (!removed.ok) return removed.refusal;
  const history = await settleHistory(ctx.versionHistoryService, source(), plan);
  if (!history.ok)
    return { content: [{ type: 'text', text: `❌ ${history.failure}` }], isError: true };

  await ctx.onRefresh?.();
  const folderLine = tidied.folderRemoved
    ? `🗂️ The folder ${folder} held nothing else and was removed with it`
    : `📦 ${promptsHeld} prompt(s) in ${folder} were NOT removed`;
  return deletionReply(plan, servedAfter(source(), id), [
    history.line,
    folderLine,
    `🔄 Prompt data reloaded`,
  ]);
}
