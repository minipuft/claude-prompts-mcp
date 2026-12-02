// @lifecycle canonical - A category create or update lands in the location the call names, and the reply says what that did.
/**
 * `resource_manager` category `create` and `update` take a `location`: a location word (`project`,
 * `profile`) or the absolute path of a `paths.resources` folder. The `category.yaml` lands there,
 * and the reply's first line is the forecast of what that write does (`describeForecast`). An
 * update that names no location and would write a declaration into the default folder for a
 * category declared elsewhere is refused before anything is written, with the reply
 * `describeUnnamedFork` gives. A call that names no location and edits in place answers as it
 * always did.
 *
 * A category's declaration is the only thing a category write touches: the prompts filed in the
 * folder are never copied, so every case also reads the disk for prompt files.
 *
 * Every case reads the reply against the disk. Driven through the real `ConfigLoader` and
 * `PathResolver` (project discovery on, a real `paths.resources` list), the real prompt loader
 * over every root they resolve, the real `CategoryFileWriter`, and a real `VersionHistoryService`
 * over SQLite.
 *
 * Classification: Integration (real resolver, real loader, real files, real SQLite).
 */

import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { ConfigLoader } from '../../../src/infra/config/index.js';
import { SqliteEngine } from '../../../src/infra/database/index.js';
import { CategoryFileWriter } from '../../../src/mcp/tools/category-manager/services/category-file-writer.js';
import { CategoryLifecycleProcessor } from '../../../src/mcp/tools/category-manager/services/category-lifecycle-processor.js';
import { resolveCallLocation } from '../../../src/mcp/tools/shared/call-location.js';
import { ObjectDiffGenerator } from '../../../src/mcp/tools/resource-manager/prompt/analysis/object-diff-generator.js';
import { PromptAssetManager } from '../../../src/modules/prompts/index.js';
import { reloadPromptData } from '../../../src/modules/prompts/prompt-refresh-service.js';
import { ConversationStore } from '../../../src/modules/text-refs/conversation.js';
import { TextReferenceStore } from '../../../src/modules/text-refs/index.js';
import { VersionHistoryService } from '../../../src/modules/versioning/version-history-service.js';
import { PathResolver } from '../../../src/runtime/paths.js';
import { createResourceFileLocator } from '../../../src/runtime/resource-roots.js';
import { describeForecast } from '../../../src/shared/utils/resource-write-location.js';
import { parseYamlOrThrow } from '../../../src/shared/utils/yaml/yaml-parser.js';
import { withResourceLocations } from '../../helpers/resource-locations.js';
import { testScratchPath } from '../../helpers/scratch-path.js';

import type { Category } from '../../../src/modules/prompts/types.js';
import type { CategoryResourceContext } from '../../../src/mcp/tools/category-manager/core/context.js';
import type { CategoryManagerInput } from '../../../src/mcp/tools/category-manager/core/types.js';
import type { ConfigManager, Logger, ToolResponse } from '../../../src/shared/types/index.js';
import type { ResourceLocationScope } from '../../helpers/resource-locations.js';

const logger: Logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

const CATEGORY = 'shelf';
const PROMPT_ID = 'shelved_prompt';

const textOf = (response: ToolResponse): string =>
  response.content.map((block) => block.text).join('\n');
const firstLine = (response: ToolResponse): string => textOf(response).split('\n')[0] ?? '';
const lastLine = (response: ToolResponse): string =>
  textOf(response).trimEnd().split('\n').at(-1) ?? '';

/** Every file under `dir`, relative to it and sorted; `[]` when `dir` is absent. */
function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)))
    .sort();
}

/** Every file under `dir` with its bytes, so a call that wrote nothing leaves the map equal. */
function contentsUnder(dir: string): Record<string, string> {
  return Object.fromEntries(
    filesUnder(dir).map((file) => [file, readFileSync(path.join(dir, file), 'utf8')])
  );
}

const readYaml = (file: string): Record<string, unknown> =>
  parseYamlOrThrow<Record<string, unknown>>(readFileSync(file, 'utf8'));

/** A category folder under `promptsRoot` that declares `fields` in its `category.yaml`. */
async function declareCategoryAt(
  promptsRoot: string,
  fields: Record<string, string | boolean>
): Promise<string> {
  const dir = path.join(promptsRoot, CATEGORY);
  await mkdir(dir, { recursive: true });
  const lines = Object.entries(fields).map(([key, value]) => `${key}: ${String(value)}`);
  await writeFile(path.join(dir, 'category.yaml'), [`id: ${CATEGORY}`, ...lines, ''].join('\n'));
  return path.join(dir, 'category.yaml');
}

/** A prompt filed in the category folder: the thing a category write must never copy. */
async function filePromptAt(promptsRoot: string): Promise<void> {
  const dir = path.join(promptsRoot, CATEGORY, PROMPT_ID);
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, 'prompt.yaml'),
    [
      `id: ${PROMPT_ID}`,
      'name: Shelved Prompt',
      `category: ${CATEGORY}`,
      'description: filed in the category',
      'userMessageTemplateFile: user-message.md',
      '',
    ].join('\n')
  );
  await writeFile(path.join(dir, 'user-message.md'), 'shelved body\n');
}

describe('a category create or update lands in the location the call names', () => {
  let scratch: string;
  let project: string;
  let workspace: string;
  let shared: string;
  let packageRoot: string;
  let locations: ResourceLocationScope;
  let configManager: ConfigManager;
  let db: SqliteEngine;
  let versions: VersionHistoryService;
  let servedCategories: Category[];
  let lifecycle: CategoryLifecycleProcessor;

  const projectPrompts = (): string =>
    path.join(project, '.claude-prompts', 'resources', 'prompts');
  const profilePrompts = (): string => path.join(workspace, 'resources', 'prompts');
  const listedPrompts = (): string => path.join(shared, 'prompts');
  const bundledPrompts = (): string => path.join(packageRoot, 'resources', 'prompts');
  const yamlUnder = (root: string, id = CATEGORY): string => path.join(root, id, 'category.yaml');

  /** Every location's files, so a refused call is shown to have written nothing anywhere. */
  const everyLocation = (): Record<string, Record<string, string>> => ({
    project: contentsUnder(project),
    profile: contentsUnder(profilePrompts()),
    listed: contentsUnder(listedPrompts()),
    bundled: contentsUnder(bundledPrompts()),
  });

  async function reload(): Promise<void> {
    const promptManager = new PromptAssetManager(
      logger,
      new TextReferenceStore(logger),
      new ConversationStore(logger),
      configManager
    );
    servedCategories = (await reloadPromptData({ configManager, promptManager })).categories;
  }

  /** Start the server pieces over the tree as it is now; call after the fixtures are written. */
  async function start(): Promise<void> {
    locations = withResourceLocations({
      workspace,
      projectDir: project,
      list: [shared, 'bundled'],
    });
    const resolver = new PathResolver({
      cli: {},
      packageRoot,
      projectDiscovery: true,
      projectLaunch: { env: { CLAUDE_PROJECT_DIR: project }, cwd: scratch },
    });
    const loader = new ConfigLoader(resolver.getConfigPath(), resolver);
    await loader.loadConfig();
    resolver.readResourceLocationsFrom(() => loader.getConfig().paths);
    configManager = loader as unknown as ConfigManager;
    db = await SqliteEngine.getInstance(logger, {
      dbPath: path.join(scratch, 'runtime-state', 'state.db'),
    });
    await db.initialize();
    versions = new VersionHistoryService({
      logger,
      configManager: {
        getVersioningConfig: () => ({ enabled: true, autoVersion: true, maxVersions: 50 }),
        getServerRoot: () => scratch,
      } as unknown as ConfigManager,
      resourceFileLocator: createResourceFileLocator(resolver),
    });
    versions.setDatabasePort(db);

    lifecycle = new CategoryLifecycleProcessor({
      logger,
      configManager,
      textDiffService: new ObjectDiffGenerator(),
      versionHistoryService: versions,
      categoryFileService: new CategoryFileWriter({ logger, configManager }),
      onRefresh: reload,
    } as unknown as CategoryResourceContext);
    await reload();
  }

  const update = (fields: Partial<CategoryManagerInput>): Promise<ToolResponse> =>
    lifecycle.handleUpdate({ action: 'update', id: CATEGORY, ...fields });

  const versionRows = async (id = CATEGORY): Promise<string[]> =>
    ((await versions.loadHistory('category', id))?.versions ?? []).map(
      (row) => row.description ?? ''
    );

  const served = (): Category | undefined => servedCategories.find((c) => c.id === CATEGORY);

  /** The forecast the processor should lead with, read off the same listing it reads. */
  function expectedForecast(
    id: string,
    requested: string | undefined,
    action: 'create' | 'update' = 'update'
  ): string {
    const location = resolveCallLocation({
      listing: configManager.getResourceLocations('prompts'),
      defaultRoot: configManager.getResolvedPromptsDirectory(),
      id,
      requested,
      holds: (root, categoryId) => existsSync(yamlUnder(root, categoryId)),
    });
    if (!location.ok) throw new Error(location.refusal);
    return describeForecast(location.forecast, id, { action, copyVerb: 're-created' });
  }

  beforeEach(async () => {
    scratch = testScratchPath('resource-write-location-category');
    project = path.join(scratch, 'project');
    workspace = path.join(scratch, 'profile');
    shared = path.join(scratch, 'shared');
    packageRoot = path.join(scratch, 'package');
    await mkdir(bundledPrompts(), { recursive: true });
    await mkdir(profilePrompts(), { recursive: true });
    // A listed folder must exist before the config naming it is read.
    await mkdir(listedPrompts(), { recursive: true });
    await declareCategoryAt(bundledPrompts(), {
      name: 'Bundled Shelf',
      description: 'the bundled description',
      mcpPromptMode: 'launch',
    });
    await filePromptAt(bundledPrompts());
  });

  afterEach(async () => {
    locations.cleanup();
    await db.shutdown();
    await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
  });

  it('refuses an update that names no location and would write a declaration into the project for a bundled-only category', async () => {
    await mkdir(projectPrompts(), { recursive: true });
    await start();
    expect(configManager.getResolvedPromptsDirectory()).toBe(projectPrompts());
    const before = everyLocation();
    const rowsBefore = await versionRows();

    const response = await update({ description: 'meant for every project' });

    expect(response.isError).toBe(true);
    expect(firstLine(response)).toBe(
      `"${CATEGORY}" is served from ${bundledPrompts()} today. This call names no location, so ` +
        `it would copy it into ${projectPrompts()} (the default write folder here), and that ` +
        `copy would be what this project serves from then on. Nothing was written. To proceed ` +
        `the call must name one location: name the default location to make the copy at ` +
        `${projectPrompts()} on purpose, or name another location to change or create the copy ` +
        `there. The locations you may name:`
    );
    expect(textOf(response)).toContain(`- project (${projectPrompts()}) (default): does not hold`);
    expect(everyLocation()).toEqual(before);
    expect(existsSync(yamlUnder(projectPrompts()))).toBe(false);
    expect(await versionRows()).toEqual(rowsBefore);
  });

  it('writes the declaration into the project when the update names it, leads with the forecast, and copies no prompt', async () => {
    await mkdir(projectPrompts(), { recursive: true });
    await start();
    const forecast = expectedForecast(CATEGORY, 'project');
    const bundledBefore = contentsUnder(bundledPrompts());

    const response = await update({ description: 'the project description', location: 'project' });

    expect(response.isError).toBe(false);
    expect(firstLine(response)).toBe(forecast);
    expect(forecast).toBe(
      `"${CATEGORY}" is re-created from ${bundledPrompts()} into ${projectPrompts()}. ` +
        `The new copy at ${projectPrompts()} is what is served from then on.`
    );
    const written = yamlUnder(projectPrompts());
    expect(existsSync(written)).toBe(true);
    // The declaration is rebuilt from the one the project served, with the caller's field changed.
    expect(readYaml(written)).toEqual({
      id: CATEGORY,
      name: 'Bundled Shelf',
      description: 'the project description',
      mcpPromptMode: 'launch',
    });
    // Only the declaration: the prompt filed in the bundled folder is not copied.
    expect(filesUnder(projectPrompts())).toEqual([path.join(CATEGORY, 'category.yaml')]);
    expect(contentsUnder(bundledPrompts())).toEqual(bundledBefore);
    expect(lastLine(response)).toBe(`saved: ${written}`);
    expect(textOf(response)).toContain(`  - ${written}`);
    expect(served()?.description).toBe('the project description');
    expect((await versionRows())[0]).toBe(
      `Update via resource_manager (location: project, ${projectPrompts()})`
    );
  });

  it('writes to the profile while the project declaration keeps being served, as a success', async () => {
    await mkdir(projectPrompts(), { recursive: true });
    await declareCategoryAt(projectPrompts(), {
      name: 'Project Shelf',
      description: 'the project description',
    });
    await start();
    const projectBefore = contentsUnder(projectPrompts());
    const bundledBefore = contentsUnder(bundledPrompts());
    const forecast = expectedForecast(CATEGORY, 'profile');

    const response = await update({ description: 'for every project', location: 'profile' });

    // Verified against the file the write landed in, not the declaration the project serves.
    expect(response.isError).toBe(false);
    expect(textOf(response)).not.toContain('FAILED');
    expect(firstLine(response)).toBe(forecast);
    expect(forecast).toBe(
      `"${CATEGORY}" is re-created from ${projectPrompts()} into ${profilePrompts()}. ` +
        `The write lands, but this project keeps serving the copy at ${projectPrompts()}, ` +
        `which ranks above ${profilePrompts()}.`
    );
    expect(readYaml(yamlUnder(profilePrompts()))).toEqual({
      id: CATEGORY,
      name: 'Project Shelf',
      description: 'for every project',
    });
    expect(filesUnder(profilePrompts())).toEqual([path.join(CATEGORY, 'category.yaml')]);
    expect(contentsUnder(projectPrompts())).toEqual(projectBefore);
    expect(contentsUnder(bundledPrompts())).toEqual(bundledBefore);
    expect(served()?.description).toBe('the project description');
    expect(lastLine(response)).toBe(`saved: ${yamlUnder(profilePrompts())}`);
  });

  it('an update naming a lower location that holds its own declaration edits that file only, with nothing of the served one', async () => {
    await mkdir(projectPrompts(), { recursive: true });
    await declareCategoryAt(projectPrompts(), {
      name: 'Project Shelf',
      description: 'the project description',
      mcpPromptMode: 'expand',
    });
    await declareCategoryAt(profilePrompts(), {
      name: 'Profile Shelf',
      description: 'the profile description',
      registerWithMcp: false,
    });
    await start();
    const profileBefore = readYaml(yamlUnder(profilePrompts()));
    const projectBefore = contentsUnder(projectPrompts());

    const response = await update({ description: 'profile only', location: 'profile' });

    expect(response.isError).toBe(false);
    expect(firstLine(response)).toBe(expectedForecast(CATEGORY, 'profile'));
    expect(firstLine(response)).toBe(
      `"${CATEGORY}" is edited in place at ${profilePrompts()}. ` +
        `The write lands, but this project keeps serving the copy at ${projectPrompts()}, ` +
        `which ranks above ${profilePrompts()}.`
    );
    const profileAfter = readYaml(yamlUnder(profilePrompts()));
    expect(profileAfter).toEqual({ ...profileBefore, description: 'profile only' });
    // Nothing of the served declaration leaked into the target's file.
    expect(profileAfter).not.toHaveProperty('mcpPromptMode');
    expect(profileAfter['name']).toBe('Profile Shelf');
    expect(contentsUnder(projectPrompts())).toEqual(projectBefore);
  });

  it('lands in a listed folder named by its absolute path', async () => {
    await mkdir(projectPrompts(), { recursive: true });
    await start();
    const forecast = expectedForecast(CATEGORY, shared);

    const response = await update({ description: 'listed description', location: shared });

    expect(response.isError).toBe(false);
    expect(firstLine(response)).toBe(forecast);
    expect(readYaml(yamlUnder(listedPrompts()))['description']).toBe('listed description');
    expect(lastLine(response)).toBe(`saved: ${yamlUnder(listedPrompts())}`);
    expect(filesUnder(projectPrompts())).toEqual([]);
    expect(filesUnder(profilePrompts())).toEqual([]);
    expect(filesUnder(listedPrompts())).toEqual([path.join(CATEGORY, 'category.yaml')]);
  });

  it.each([
    ['bundled', 'bundled'],
    ['an unlisted folder', '/nowhere/listed'],
  ])('refuses %s with the values it may name, writing nothing', async (_label, requested) => {
    await mkdir(projectPrompts(), { recursive: true });
    await start();
    const before = everyLocation();
    const rowsBefore = await versionRows();

    const response = await update({ description: 'never lands', location: requested });

    expect(response.isError).toBe(true);
    expect(textOf(response)).toContain(`Cannot write to location "${requested}": `);
    expect(textOf(response)).toContain(`- project — ${projectPrompts()} (default)`);
    expect(textOf(response)).toContain(`- profile — ${profilePrompts()}`);
    expect(textOf(response)).not.toContain(`- bundled — `);
    expect(everyLocation()).toEqual(before);
    expect(await versionRows()).toEqual(rowsBefore);
  });

  it('creates .claude-prompts/ when the update names the project and it is missing, and says the default changes', async () => {
    await start();
    expect(existsSync(path.join(project, '.claude-prompts'))).toBe(false);
    expect(configManager.getResolvedPromptsDirectory()).toBe(profilePrompts());

    const response = await update({ description: 'start the project', location: 'project' });

    expect(response.isError).toBe(false);
    expect(firstLine(response)).toBe(
      `"${CATEGORY}" is re-created from ${bundledPrompts()} into ${projectPrompts()}; the ` +
        `folder ${projectPrompts()} does not exist yet and is created, and from then on a write ` +
        `from this project that names no location lands in the project folder. ` +
        `The new copy at ${projectPrompts()} is what is served from then on.`
    );
    expect(readYaml(yamlUnder(projectPrompts()))['description']).toBe('start the project');
    expect(filesUnder(profilePrompts())).toEqual([]);
  });

  it('answers an unnamed in-place update exactly as before: no forecast line', async () => {
    await mkdir(projectPrompts(), { recursive: true });
    await declareCategoryAt(projectPrompts(), {
      name: 'Project Shelf',
      description: 'the project description',
    });
    await start();

    const response = await update({ description: 'edited in place' });

    expect(response.isError).toBe(false);
    expect(firstLine(response)).toBe(`✅ Category '${CATEGORY}' updated successfully`);
    expect(textOf(response)).not.toContain('is edited in place');
    expect(lastLine(response)).toBe(`saved: ${yamlUnder(projectPrompts())}`);
    expect((await versionRows())[0]).toBe('Update via resource_manager');
  });

  it('answers an unnamed create of a new category exactly as before: no forecast line', async () => {
    await mkdir(projectPrompts(), { recursive: true });
    await start();

    const response = await lifecycle.handleCreate({
      action: 'create',
      id: 'fresh',
      name: 'Fresh',
      description: 'a new category',
    });

    expect(response.isError).toBe(false);
    expect(firstLine(response)).toBe(`✅ Category 'fresh' created successfully`);
    expect(lastLine(response)).toBe(`saved: ${yamlUnder(projectPrompts(), 'fresh')}`);
    expect((await versionRows('fresh'))[0]).toBe('Created via resource_manager');
  });

  it('creates under the profile when the create names it from a project tree', async () => {
    await mkdir(projectPrompts(), { recursive: true });
    await start();

    const response = await lifecycle.handleCreate({
      action: 'create',
      id: 'profile_note',
      name: 'Profile Note',
      description: 'for every project',
      location: 'profile',
    });

    const written = yamlUnder(profilePrompts(), 'profile_note');
    expect(response.isError).toBe(false);
    expect(firstLine(response)).toBe(`"profile_note" is created at ${profilePrompts()}.`);
    expect(existsSync(written)).toBe(true);
    expect(filesUnder(projectPrompts())).toEqual([]);
    expect(lastLine(response)).toBe(`saved: ${written}`);
    expect((await versionRows('profile_note'))[0]).toBe(
      `Created via resource_manager (location: profile, ${profilePrompts()})`
    );
  });

  it('a create of a category a higher location declares lands, and says the project keeps serving its own', async () => {
    await mkdir(projectPrompts(), { recursive: true });
    await declareCategoryAt(projectPrompts(), {
      name: 'Project Shelf',
      description: 'the project description',
    });
    await start();

    const response = await lifecycle.handleCreate({
      action: 'create',
      id: CATEGORY,
      name: 'Profile Shelf',
      description: 'the profile description',
      location: 'profile',
    });

    expect(response.isError).toBe(false);
    expect(firstLine(response)).toBe(
      `"${CATEGORY}" is created at ${profilePrompts()}. The write lands, but this project ` +
        `keeps serving the copy at ${projectPrompts()}, which ranks above ${profilePrompts()}.`
    );
    expect(readYaml(yamlUnder(profilePrompts()))['name']).toBe('Profile Shelf');
    expect(served()?.name).toBe('Project Shelf');
  });
});
