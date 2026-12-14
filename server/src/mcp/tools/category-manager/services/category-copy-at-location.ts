// @lifecycle canonical - Places a copy of a category's declaration in the location a `copy` call names.
/**
 * Category copy: `resource_manager(resource_type:"category", action:"copy", id, location,
 * from_location?)`. Thin over `shared/copy-at-location.ts`. The category's entry is its declaration
 * `<root>/<id>/category.yaml` alone (`categoryDeleteSource`), so the copy places that one file and
 * never the prompts filed in the folder, the way an update that forks a category re-creates only
 * the declaration. The folder is created when the destination has none, and removed again by the
 * transaction when the copy fails. Then the refresh that rebuilds the category list.
 */

import * as path from 'node:path';

import { readCategoryYamlDocument, CATEGORY_YAML_FILENAME } from './category-file-writer.js';
import { categorySnapshotContract } from './category-snapshot-contract.js';
import { categoryDeleteSource } from './category-write-location.js';
import { copyAtLocation } from '../../shared/copy-at-location.js';

import type { ToolResponse } from '#shared/types/index.js';
import type { CopyRequest } from '../../shared/copy-resource.js';
import type { CategoryResourceContext } from '../core/context.js';

/** Copy category `request.id`'s declaration to `request.location`, never the prompts in its folder. */
export async function copyCategoryToLocation(
  ctx: CategoryResourceContext,
  request: CopyRequest,
  skipVersion: boolean
): Promise<ToolResponse> {
  const { id } = request;
  return copyAtLocation(
    ctx,
    categoryDeleteSource(ctx.configManager),
    request,
    {
      followRegistry: async (after) => {
        await ctx.onRefresh?.();
        return {
          loaded: after !== undefined,
          line: `🔄 Prompt data reloaded; "${id}" is declared from ${after?.path ?? 'no location'}`,
        };
      },
      snapshotAt: async (root) => {
        const yamlPath = path.join(root, id, CATEGORY_YAML_FILENAME);
        const declared = await readCategoryYamlDocument(yamlPath, ctx.logger);
        return declared === undefined ? undefined : categorySnapshotContract.project(id, declared);
      },
    },
    { service: ctx.versionHistoryService, skipVersion }
  );
}
