// @lifecycle canonical - Where one category create or update writes, and the declaration an update starts from.
/**
 * Category write location: the category manager's glue between a call's `location` and
 * `mcp/tools/shared/call-location.ts`, which owns everything that is not about categories (the
 * refusal, the reply's forecast line, the version row's description).
 *
 * `categoryLocationSource` names the category type's location list, default write folder
 * and holds probe; {@link resolveCategoryWriteLocation} resolves one call through it;
 * {@link readDeclarationToEdit} reads the declaration an update starts from; and
 * {@link carriedDeclarationKeys} carries the keys the writer preserves across a copy.
 *
 * A category lives under the prompts locations: the folder `<root>/<id>/` holds its `category.yaml`
 * and the prompts filed in it. A location "holds" a category when that file exists, because the
 * file is the declaration this tool writes; a folder of prompts with no declaration is not a
 * holder, and a write there is a plain create.
 */

import { existsSync } from 'node:fs';
import * as path from 'node:path';

import { readCategoryYamlDocument, CATEGORY_YAML_FILENAME } from './category-file-writer.js';
import {
  resolveWriteLocation,
  type ResolvedLocation,
  type WriteLocationOutcome,
  type WriteLocationSource,
} from '../../shared/call-location.js';

import type { ConfigManager, Logger } from '#shared/types/index.js';
import type { WriteAction } from '#shared/utils/resource-write-location.js';
import type { DeleteSource } from '../../shared/delete-at-location.js';
import type { CategoryCreationData } from '../core/types.js';

import { discoverYamlPromptsInCategory } from '#modules/prompts/category-maintenance.js';
import { resolveContainedPath } from '#shared/utils/path-containment.js';

/** The category type's location list, default write folder and holds probe. */
function categoryLocationSource(configManager: ConfigManager): WriteLocationSource {
  return {
    listing: configManager.getResourceLocations('prompts'),
    defaultRoot: configManager.getResolvedPromptsDirectory(),
    holds: (root, id) => {
      // An id that escapes the root holds nothing; the handler's own containment check refuses it.
      try {
        return existsSync(path.join(resolveContainedPath(root, id), CATEGORY_YAML_FILENAME));
      } catch {
        return false;
      }
    },
  };
}

/**
 * The category type's location source for a delete. Its entry is the
 * declaration file `<root>/<id>/category.yaml` alone: the prompts in the folder are not the
 * category's, and a category has no quarantine, so no refused copy is ever located.
 */
export function categoryDeleteSource(configManager: ConfigManager): DeleteSource {
  return {
    ...categoryLocationSource(configManager),
    resourceType: 'category',
    label: 'Category',
    locate: (root, id) => {
      try {
        const yamlPath = path.join(resolveContainedPath(root, id), CATEGORY_YAML_FILENAME);
        return existsSync(yamlPath) ? yamlPath : null;
      } catch {
        return null;
      }
    },
  };
}

/** `resolveWriteLocation` for a category id. */
export function resolveCategoryWriteLocation(
  configManager: ConfigManager,
  id: string,
  requested: string | undefined,
  action: WriteAction
): WriteLocationOutcome {
  return resolveWriteLocation(categoryLocationSource(configManager), id, requested, action);
}

/**
 * The `category.yaml` an update starts from: the one the target location holds, else (when the
 * target holds none and another location serves the category) the served one, so the new
 * declaration is re-created from it. `undefined` when no location declares the category.
 */
export async function readDeclarationToEdit(
  location: ResolvedLocation,
  yamlPath: string,
  id: string,
  logger: Logger
): Promise<Record<string, unknown> | undefined> {
  const own = await readCategoryYamlDocument(yamlPath, logger);
  const { forksFrom } = location.forecast;
  if (own !== undefined || forksFrom === null) return own;
  return readCategoryYamlDocument(path.join(forksFrom, id, CATEGORY_YAML_FILENAME), logger);
}

/**
 * The preserved keys an update supplies. The writer carries them forward from the target's own
 * file, so a write that edits in place supplies only what the caller sent; a write that
 * re-creates the declaration at a location holding none has no file to carry from, so the keys
 * the served declaration held are supplied here.
 */
export function carriedDeclarationKeys(
  location: ResolvedLocation,
  declared: Record<string, unknown>,
  supplied: Pick<CategoryCreationData, 'registerWithMcp' | 'mcpPromptMode'>
): Pick<CategoryCreationData, 'registerWithMcp' | 'mcpPromptMode'> {
  if (location.forecast.forksFrom === null) return supplied;
  const served = declared as Pick<CategoryCreationData, 'registerWithMcp' | 'mcpPromptMode'>;
  return {
    registerWithMcp: supplied.registerWithMcp ?? served.registerWithMcp,
    mcpPromptMode: supplied.mcpPromptMode ?? served.mcpPromptMode,
  };
}

/**
 * Why there is no declaration at `root` to update or delete, naming the state that is true: a folder
 * of prompts that declares no metadata, a category served from the bundled tree, or no category.
 */
export function describeMissingDeclaration(
  configManager: ConfigManager,
  id: string,
  root: string
): string {
  const categoryDir = resolveContainedPath(root, id);
  if (existsSync(categoryDir)) {
    const promptsHeld = discoverYamlPromptsInCategory(categoryDir).length;
    return (
      `Category '${id}' exists as a directory holding ${promptsHeld} prompt(s) but declares no ` +
      `${CATEGORY_YAML_FILENAME}, so there is no metadata to change. Its name and description ` +
      `are derived from the directory name at load. Use action:"create" to author the ` +
      `declaration — it writes ${path.join(categoryDir, CATEGORY_YAML_FILENAME)} and touches no prompt.`
    );
  }

  const bundledRoot = configManager.getBundledResourceDirectory('prompts');
  if (bundledRoot !== undefined && path.resolve(bundledRoot) !== path.resolve(root)) {
    const bundledCategoryDir = path.join(bundledRoot, id);
    if (existsSync(bundledCategoryDir)) {
      return (
        `'${id}' ships with the server and is served from the bundled resources tree ` +
        `(${bundledCategoryDir}), which is read-only. Your resources root is ${root}. ` +
        `Use action:"create" there: your declaration is written to your own root and takes ` +
        `precedence over the bundled one, and the bundled prompts keep loading underneath it.`
      );
    }
  }

  return `Category not found: '${id}'. Nothing was changed.`;
}
