// @lifecycle canonical - Removes the category declaration that the location a delete call names holds.
/**
 * Category delete at a location: `resource_manager(resource_type:"category", action:"delete", id,
 * location)`. Thin over `shared/delete-at-location.ts`, which decides and removes the one file
 * `<root>/<id>/category.yaml`. Never the prompts filed in that folder: as an unnamed delete does,
 * the folder goes too only when the declaration was the last thing in it, inside the same
 * transaction, so a failure puts both back. Then the refresh an unnamed delete makes.
 */

import { readdir, rmdir } from 'node:fs/promises';
import * as path from 'node:path';

import { categoryDeleteSource } from './category-write-location.js';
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
import type { DeleteSource } from '../../shared/delete-at-location.js';
import type { CategoryResourceContext } from '../core/context.js';
import type { CategoryManagerInput } from '../core/types.js';

import { discoverYamlPromptsInCategory } from '#modules/prompts/category-maintenance.js';

/** Delete the declaration of category `args.id` held at `args.location`, and nothing else; a preview removes nothing. */
export async function deleteCategoryAtLocation(
  ctx: CategoryResourceContext,
  args: CategoryManagerInput & { id: string; location: string }
): Promise<ToolResponse> {
  const { id } = args;
  const preview = isPreviewRequest(args);
  const source = (): DeleteSource => categoryDeleteSource(ctx.configManager);
  const planned = planDeleteAtLocation(source(), {
    id,
    location: args.location,
    confirm: args.confirm,
    preview,
  });
  if (!planned.ok) return planned.refusal;
  const { plan } = planned;

  const folder = path.dirname(plan.entry);
  const promptsHeld = discoverYamlPromptsInCategory(folder).length;
  if (preview) {
    const emptied = (await readdir(folder)).length === 1;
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
