// @lifecycle canonical - A framework create or update lands in the location the call names, and the reply says what that did.
/**
 * `resource_manager` framework `create` and `update` take a `location`: a location word (`project`,
 * `profile`) or the absolute path of a `paths.resources` folder. The write lands there, and the
 * reply's first line is the forecast of what that write does (`describeForecast`). An update that
 * names no location and would copy a framework served from another location is refused before
 * anything is written, with the reply `describeUnnamedFork` gives. A call that names no location
 * and edits in place answers as it always did.
 *
 * Every case reads the reply against the disk. Driven through the real `ConfigLoader` and
 * `PathResolver` (project discovery on, a real `paths.resources` list), the real framework loader
 * and manager over every root they resolve, the real `FrameworkFileWriter`, and a real
 * `VersionHistoryService` over SQLite.
 *
 * Classification: Integration (real resolver, real loader, real files, real SQLite).
 */

import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  getDefaultRuntimeLoader,
  resetDefaultRuntimeLoader,
} from '../../../src/engine/frameworks/definitions/runtime-framework-loader.js';
import { createFrameworkManager } from '../../../src/engine/frameworks/framework-manager.js';
import { ConfigLoader } from '../../../src/infra/config/index.js';
import { SqliteEngine } from '../../../src/infra/database/index.js';
import { FrameworkDraftValidator } from '../../../src/mcp/tools/framework-manager/services/framework-draft-validator.js';
import { FrameworkFileWriter } from '../../../src/mcp/tools/framework-manager/services/framework-file-writer.js';
import { FrameworkLifecycleProcessor } from '../../../src/mcp/tools/framework-manager/services/framework-lifecycle-processor.js';
import { frameworkLocationSource } from '../../../src/mcp/tools/framework-manager/services/framework-write-location.js';
import {
  describeUnnamedFork,
  resolveCallLocation,
} from '../../../src/mcp/tools/shared/call-location.js';
import { ObjectDiffGenerator } from '../../../src/mcp/tools/resource-manager/prompt/analysis/object-diff-generator.js';
import { VersionHistoryService } from '../../../src/modules/versioning/version-history-service.js';
import { PathResolver } from '../../../src/runtime/paths.js';
import {
  createResourceFileLocator,
  resolveResourceRoots,
} from '../../../src/runtime/resource-roots.js';
import { describeForecast } from '../../../src/shared/utils/resource-write-location.js';
import type { WriteAction } from '../../../src/shared/utils/resource-write-location.js';
import { parseYamlOrThrow } from '../../../src/shared/utils/yaml/yaml-parser.js';
import { withResourceLocations } from '../../helpers/resource-locations.js';
import { testScratchPath } from '../../helpers/scratch-path.js';

import type { FrameworkManager } from '../../../src/engine/frameworks/framework-manager.js';
import type { FrameworkManagerInput } from '../../../src/mcp/tools/framework-manager/core/types.js';
import type { FrameworkResourceContext } from '../../../src/mcp/tools/framework-manager/core/context.js';
import type { ConfigManager, Logger, ToolResponse } from '../../../src/shared/types/index.js';
import type { ResourceLocationScope } from '../../helpers/resource-locations.js';

/** Every line the writer and loader log at info level, so a copy's old after-the-fact message is observable. */
const infoLines: string[] = [];
const logger: Logger = {
  info: (message: string) => void infoLines.push(message),
  warn: () => {},
  error: () => {},
  debug: () => {},
};

const FRAMEWORK_ID = 'shared_fw';

/** What a create must carry besides `phases` for the draft validator to accept it. */
const PLAN_GATE: NonNullable<FrameworkManagerInput['framework_gates']>[number] = {
  id: 'plan_quality',
  name: 'Plan Quality',
  description: 'The plan names its steps',
  frameworkArea: 'Plan',
  priority: 'high',
  validationCriteria: ['Steps are numbered'],
};

/** The package's own frameworks, which the registry refuses to start without. */
const SHIPPED_FRAMEWORKS = path.resolve(
  path.dirname(new URL(import.meta.url).pathname),
  '..',
  '..',
  '..',
  'resources',
  'frameworks'
);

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

const yamlAt = (file: string): Record<string, unknown> =>
  parseYamlOrThrow<Record<string, unknown>>(readFileSync(file, 'utf8'));

/**
 * A framework directory with every kind of file a copy must carry: `framework.yaml`, its phases
 * file, a judge prompt and a file no writer knows (`notes.md`). `marker` goes into each companion
 * file, so a copy can be traced to the folder it came from.
 */
async function writeFrameworkAt(
  frameworksRoot: string,
  marker: string,
  name = 'Shared Framework'
): Promise<string> {
  const dir = path.join(frameworksRoot, FRAMEWORK_ID);
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, 'framework.yaml'),
    [
      `id: ${FRAMEWORK_ID}`,
      `name: ${name}`,
      'type: SHARED',
      'version: 1.0.0',
      'enabled: true',
      'description: the original description',
      `systemPromptGuidance: ${marker} guidance`,
      'phasesFile: phases.yaml',
      'judgePromptFile: judge-prompt.md',
      '',
    ].join('\n')
  );
  await writeFile(
    path.join(dir, 'phases.yaml'),
    [
      'phases:',
      `  - id: ${marker.toLowerCase()}_step`,
      `    name: ${marker} step`,
      `    description: the step ${marker} lists`,
      '',
    ].join('\n')
  );
  await writeFile(path.join(dir, 'judge-prompt.md'), `${marker} judge\n`);
  await writeFile(path.join(dir, 'notes.md'), `${marker} notes\n`);
  return dir;
}

describe('a framework create or update lands in the location the call names', () => {
  let scratch: string;
  let project: string;
  let workspace: string;
  let shared: string;
  let packageRoot: string;
  let locations: ResourceLocationScope;
  let resolver: PathResolver;
  let configManager: ConfigManager;
  let db: SqliteEngine;
  let versions: VersionHistoryService;
  let frameworkManager: FrameworkManager;
  let lifecycle: FrameworkLifecycleProcessor;

  const projectFrameworks = (): string =>
    path.join(project, '.claude-prompts', 'resources', 'frameworks');
  const profileFrameworks = (): string => path.join(workspace, 'resources', 'frameworks');
  const listedFrameworks = (): string => path.join(shared, 'frameworks');
  const bundledFrameworks = (): string => path.join(packageRoot, 'resources', 'frameworks');
  const frameworkDirUnder = (root: string, id = FRAMEWORK_ID): string => path.join(root, id);

  /** Every location's files, so a refused call is shown to have written nothing anywhere. */
  const everyLocation = (): Record<string, Record<string, string>> => ({
    project: contentsUnder(project),
    profile: contentsUnder(profileFrameworks()),
    listed: contentsUnder(listedFrameworks()),
    bundled: contentsUnder(bundledFrameworks()),
  });

  /** Start the server pieces over the tree as it is now; call after the fixtures are written. */
  async function start(): Promise<void> {
    locations = withResourceLocations({
      workspace,
      projectDir: project,
      list: [shared, 'bundled'],
    });
    resolver = new PathResolver({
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

    const roots = resolveResourceRoots(resolver, 'frameworks', resolver.getFrameworksPath());
    resetDefaultRuntimeLoader();
    getDefaultRuntimeLoader({
      ...(roots.primary !== undefined ? { frameworksDir: roots.primary } : {}),
      additionalFrameworksDirs: [...roots.lookupDirs],
      shippedFrameworksDir: SHIPPED_FRAMEWORKS,
    });
    frameworkManager = await createFrameworkManager(logger);
    const ctx = {
      logger,
      frameworkManager,
      configManager,
      fileService: new FrameworkFileWriter({ logger, configManager }),
      textDiffService: new ObjectDiffGenerator(),
      versionHistoryService: versions,
      onRefresh: async () => {},
    } as FrameworkResourceContext;
    lifecycle = new FrameworkLifecycleProcessor(ctx, new FrameworkDraftValidator());
  }

  const update = (fields: Record<string, unknown>): Promise<ToolResponse> =>
    lifecycle.handleUpdate({ action: 'update', id: FRAMEWORK_ID, ...fields });

  const versionCount = async (id = FRAMEWORK_ID): Promise<number> =>
    (await versions.loadHistory('framework', id))?.versions.length ?? 0;

  const servedFrom = (id = FRAMEWORK_ID): string | undefined =>
    frameworkManager.getFramework(id)?.sourceRoot;

  /** The call's resolved location, read off the same listing the processor reads. */
  function locationOf(id: string, requested: string | undefined) {
    const location = resolveCallLocation({
      ...frameworkLocationSource(configManager, frameworkManager.getQuarantine()),
      id,
      requested,
    });
    if (!location.ok) throw new Error(location.refusal);
    return location;
  }

  /** The forecast the processor should lead with, read off the same listing it reads. */
  const expectedForecast = (
    id: string,
    requested: string | undefined,
    action: WriteAction = 'update'
  ): string => describeForecast(locationOf(id, requested).forecast, id, { action });

  beforeEach(async () => {
    infoLines.length = 0;
    scratch = testScratchPath('resource-write-location-framework');
    project = path.join(scratch, 'project');
    workspace = path.join(scratch, 'profile');
    shared = path.join(scratch, 'shared');
    packageRoot = path.join(scratch, 'package');
    await mkdir(bundledFrameworks(), { recursive: true });
    await mkdir(profileFrameworks(), { recursive: true });
    // A listed folder must exist before the config naming it is read.
    await mkdir(listedFrameworks(), { recursive: true });
    await writeFrameworkAt(bundledFrameworks(), 'BUNDLED');
  });

  afterEach(async () => {
    resetDefaultRuntimeLoader();
    locations.cleanup();
    await db.shutdown();
    await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
  });

  it('refuses an update that names no location and would copy a bundled-only framework into the project', async () => {
    await mkdir(projectFrameworks(), { recursive: true });
    await start();
    expect(configManager.getFrameworksDirectory()).toBe(projectFrameworks());
    expect(servedFrom()).toBe(bundledFrameworks());
    const before = everyLocation();
    const rowsBefore = await versionCount();

    const response = await update({ description: 'meant for every project' });

    expect(response.isError).toBe(true);
    expect(textOf(response)).toBe(
      describeUnnamedFork(locationOf(FRAMEWORK_ID, undefined), FRAMEWORK_ID)
    );
    expect(firstLine(response)).toBe(
      `"${FRAMEWORK_ID}" is served from ${bundledFrameworks()} today. This call names no ` +
        `location, so it would copy it into ${projectFrameworks()} (the default write folder ` +
        `here), and that copy would be what this project serves from then on. Nothing was ` +
        `written. To proceed the call must name one location: name the default location to make ` +
        `the copy at ${projectFrameworks()} on purpose, or name another location to change or ` +
        `create the copy there. The locations you may name:`
    );
    expect(textOf(response)).not.toContain('Copied framework');
    expect(everyLocation()).toEqual(before);
    expect(filesUnder(projectFrameworks())).toEqual([]);
    expect(await versionCount()).toBe(rowsBefore);
  });

  it('copies the whole framework folder into the project when the update names it, and says so first', async () => {
    await mkdir(projectFrameworks(), { recursive: true });
    await start();
    const forecast = expectedForecast(FRAMEWORK_ID, 'project');
    const source = frameworkDirUnder(bundledFrameworks());
    const sourceBefore = contentsUnder(source);

    const response = await update({ description: 'the project description', location: 'project' });

    expect(response.isError).toBe(false);
    expect(firstLine(response)).toBe(forecast);
    expect(forecast).toBe(
      `"${FRAMEWORK_ID}" is copied from ${bundledFrameworks()} into ${projectFrameworks()}. ` +
        `The new copy at ${projectFrameworks()} is what is served from then on.`
    );
    const copy = frameworkDirUnder(projectFrameworks());
    expect(filesUnder(copy)).toEqual(filesUnder(source));
    expect(filesUnder(copy)).toEqual(
      expect.arrayContaining(['framework.yaml', 'judge-prompt.md', 'notes.md', 'phases.yaml'])
    );
    for (const file of filesUnder(source).filter((name) => name !== 'framework.yaml')) {
      expect(readFileSync(path.join(copy, file), 'utf8')).toBe(
        readFileSync(path.join(source, file), 'utf8')
      );
    }
    expect(yamlAt(path.join(copy, 'framework.yaml'))).toEqual({
      ...yamlAt(path.join(source, 'framework.yaml')),
      description: 'the project description',
    });
    // The bundle is never written.
    expect(contentsUnder(source)).toEqual(sourceBefore);

    expect(lastLine(response)).toBe(`saved: ${path.join(copy, 'framework.yaml')}`);
    expect(textOf(response)).not.toContain('Copied framework');
    // A copy happens only because the call named its location, so nothing says "copied" afterwards.
    expect(infoLines.filter((line) => line.includes('Copied framework'))).toEqual([]);
    expect(servedFrom()).toBe(projectFrameworks());
    expect(textOf(response)).toContain('the new content is live in this process');

    // The version row names the location the call named.
    const history = await versions.loadHistory('framework', FRAMEWORK_ID);
    expect(history?.versions[0]?.description).toBe(
      `Update via resource_manager (location: project, ${projectFrameworks()})`
    );
  });

  it('writes to the profile while the project copy keeps being served, as a success', async () => {
    await mkdir(projectFrameworks(), { recursive: true });
    await writeFrameworkAt(projectFrameworks(), 'PROJECT');
    await start();
    const projectBefore = contentsUnder(projectFrameworks());
    const bundledBefore = contentsUnder(bundledFrameworks());
    const forecast = expectedForecast(FRAMEWORK_ID, 'profile');

    const response = await update({ description: 'for every project', location: 'profile' });

    expect(firstLine(response)).toBe(forecast);
    expect(firstLine(response)).toContain(
      `"${FRAMEWORK_ID}" is copied from ${projectFrameworks()} into ${profileFrameworks()}.`
    );
    expect(firstLine(response)).toContain(
      `this project keeps serving the copy at ${projectFrameworks()}`
    );
    expect(response.isError).toBe(false);
    expect(textOf(response)).toContain(`✅ Framework '${FRAMEWORK_ID}' updated successfully`);
    expect(textOf(response)).not.toContain('Failed');
    // The registry still serves the project's copy, unchanged, and the reply does not say the new
    // content is live.
    expect(servedFrom()).toBe(projectFrameworks());
    expect(textOf(response)).not.toContain('the new content is live in this process');
    expect(textOf(response)).toContain(
      `it still serves the copy at ${projectFrameworks()}, which ranks above ${profileFrameworks()}`
    );
    expect(contentsUnder(projectFrameworks())).toEqual(projectBefore);
    expect(contentsUnder(bundledFrameworks())).toEqual(bundledBefore);
    // Copied from the location that serves the id (the project), not from the bundle.
    const written = frameworkDirUnder(profileFrameworks());
    expect(readFileSync(path.join(written, 'judge-prompt.md'), 'utf8')).toBe('PROJECT judge\n');
    expect(readFileSync(path.join(written, 'notes.md'), 'utf8')).toBe('PROJECT notes\n');
    expect(yamlAt(path.join(written, 'framework.yaml'))['description']).toBe('for every project');
    expect(lastLine(response)).toBe(`saved: ${path.join(written, 'framework.yaml')}`);
  });

  it('an update naming a lower location that holds its own copy edits that copy, not the served one', async () => {
    await mkdir(projectFrameworks(), { recursive: true });
    await writeFrameworkAt(projectFrameworks(), 'PROJECT');
    await writeFrameworkAt(profileFrameworks(), 'PROFILE', 'Profile Framework');
    await start();
    const target = frameworkDirUnder(profileFrameworks());
    const targetBefore = contentsUnder(target);
    const yamlBefore = yamlAt(path.join(target, 'framework.yaml'));
    const projectBefore = contentsUnder(projectFrameworks());

    const response = await update({ description: 'profile only', location: 'profile' });

    expect(response.isError).toBe(false);
    expect(firstLine(response)).toBe(expectedForecast(FRAMEWORK_ID, 'profile'));
    // Every other field of the target's copy is unchanged, and nothing of the served copy leaks in.
    const yamlAfter = yamlAt(path.join(target, 'framework.yaml'));
    expect(yamlAfter).toEqual({ ...yamlBefore, description: 'profile only' });
    expect(yamlAfter['name']).toBe('Profile Framework');
    expect(yamlAfter['systemPromptGuidance']).toBe('PROFILE guidance');
    const { ['framework.yaml']: _before, ...otherFilesBefore } = targetBefore;
    const { ['framework.yaml']: _after, ...otherFilesAfter } = contentsUnder(target);
    expect(otherFilesAfter).toEqual(otherFilesBefore);
    expect(contentsUnder(projectFrameworks())).toEqual(projectBefore);
    expect(lastLine(response)).toBe(`saved: ${path.join(target, 'framework.yaml')}`);
    expect(servedFrom()).toBe(projectFrameworks());
  });

  it('copies from the location that serves the id when it names a lower one that holds none, even with a third holder', async () => {
    await mkdir(projectFrameworks(), { recursive: true });
    await writeFrameworkAt(projectFrameworks(), 'PROJECT');
    await start();
    const forecast = locationOf(FRAMEWORK_ID, 'profile').forecast;
    expect(forecast.forksFrom).toBe(projectFrameworks());

    const response = await update({ description: 'from the served copy', location: 'profile' });

    expect(response.isError).toBe(false);
    const written = frameworkDirUnder(profileFrameworks());
    expect(readFileSync(path.join(written, 'phases.yaml'), 'utf8')).toContain('project_step');
    expect(readFileSync(path.join(written, 'phases.yaml'), 'utf8')).not.toContain('bundled_step');
  });

  it('lands in a listed folder named by its absolute path', async () => {
    await mkdir(projectFrameworks(), { recursive: true });
    await start();
    const forecast = expectedForecast(FRAMEWORK_ID, shared);

    const response = await update({ description: 'listed description', location: shared });

    expect(response.isError).toBe(false);
    expect(firstLine(response)).toBe(forecast);
    const written = frameworkDirUnder(listedFrameworks());
    expect(yamlAt(path.join(written, 'framework.yaml'))['description']).toBe('listed description');
    expect(filesUnder(written)).toEqual(filesUnder(frameworkDirUnder(bundledFrameworks())));
    expect(lastLine(response)).toBe(`saved: ${path.join(written, 'framework.yaml')}`);
    expect(filesUnder(projectFrameworks())).toEqual([]);
    expect(filesUnder(profileFrameworks())).toEqual([]);
  });

  it.each([
    ['bundled', 'bundled'],
    ['an unlisted folder', '/nowhere/listed'],
  ])('refuses %s with the values it may name, writing nothing', async (_label, requested) => {
    await mkdir(projectFrameworks(), { recursive: true });
    await start();
    const before = everyLocation();
    const rowsBefore = await versionCount();

    const response = await update({ description: 'never lands', location: requested });

    expect(response.isError).toBe(true);
    expect(firstLine(response)).toBe(
      `Cannot write to location "${requested}": ` +
        (requested === 'bundled'
          ? `${bundledFrameworks()} is the server's own resources folder, which is replaced when ` +
            `the package is upgraded, so it is never a write target by name. To make a copy of a ` +
            `bundled resource, name another location and the write copies it there.`
          : 'that folder is not one of the locations this server serves this type from.')
    );
    expect(textOf(response)).toContain(`- project — ${projectFrameworks()} (default)`);
    expect(textOf(response)).toContain(`- profile — ${profileFrameworks()}`);
    expect(textOf(response)).toContain(`- listed — ${listedFrameworks()}`);
    expect(textOf(response)).not.toContain(`- bundled — `);
    expect(everyLocation()).toEqual(before);
    expect(await versionCount()).toBe(rowsBefore);
  });

  it('creates .claude-prompts/ when the update names the project and it is missing, and says the default changes', async () => {
    await start();
    expect(existsSync(path.join(project, '.claude-prompts'))).toBe(false);
    expect(configManager.getFrameworksDirectory()).toBe(profileFrameworks());

    const response = await update({ description: 'start the project', location: 'project' });

    expect(response.isError).toBe(false);
    expect(firstLine(response)).toBe(
      `"${FRAMEWORK_ID}" is copied from ${bundledFrameworks()} into ${projectFrameworks()}; the ` +
        `folder ${projectFrameworks()} does not exist yet and is created, and from then on a ` +
        `write from this project that names no location lands in the project folder. ` +
        `The new copy at ${projectFrameworks()} is what is served from then on.`
    );
    expect(existsSync(path.join(frameworkDirUnder(projectFrameworks()), 'framework.yaml'))).toBe(
      true
    );
    expect(filesUnder(profileFrameworks())).toEqual([]);
  });

  it('answers an unnamed in-place update exactly as before: no forecast line', async () => {
    await mkdir(projectFrameworks(), { recursive: true });
    await writeFrameworkAt(projectFrameworks(), 'PROJECT');
    await start();

    const response = await update({ description: 'edited in place' });

    expect(response.isError).toBe(false);
    expect(firstLine(response)).toBe(`✅ Framework '${FRAMEWORK_ID}' updated successfully`);
    expect(textOf(response)).not.toContain('is edited in place');
    expect(textOf(response)).toContain(
      '🔄 Re-registered in the framework registry — the new content is live in this process'
    );
    expect(lastLine(response)).toBe(
      `saved: ${path.join(frameworkDirUnder(projectFrameworks()), 'framework.yaml')}`
    );
    const history = await versions.loadHistory('framework', FRAMEWORK_ID);
    expect(history?.versions[0]?.description).toBe('Update via resource_manager');
  });

  it('matches the framework id to its folder in lower case, whatever case the call uses', async () => {
    await mkdir(projectFrameworks(), { recursive: true });
    await writeFrameworkAt(projectFrameworks(), 'PROJECT');
    await start();

    const response = await lifecycle.handleUpdate({
      action: 'update',
      id: 'Shared_FW',
      description: 'upper-case id',
      location: 'project',
    });

    expect(response.isError).toBe(false);
    expect(firstLine(response)).toBe(expectedForecast('Shared_FW', 'project'));
    expect(firstLine(response)).toBe(`"Shared_FW" is edited in place at ${projectFrameworks()}.`);
    expect(
      yamlAt(path.join(frameworkDirUnder(projectFrameworks()), 'framework.yaml'))['description']
    ).toBe('upper-case id');
    expect(existsSync(path.join(projectFrameworks(), 'Shared_FW'))).toBe(false);
  });

  it('creates under the profile when the create names it from a project tree', async () => {
    await mkdir(projectFrameworks(), { recursive: true });
    await start();

    const response = await lifecycle.handleCreate({
      action: 'create',
      id: 'profile_fw',
      name: 'Profile Framework',
      description: 'for every project',
      system_prompt_guidance: 'think in profile steps',
      phases: [{ id: 'plan', name: 'Plan', description: 'Lay out the steps' }],
      framework_gates: [PLAN_GATE],
      location: 'profile',
    } as never);

    const written = path.join(profileFrameworks(), 'profile_fw', 'framework.yaml');
    expect(response.isError).toBe(false);
    expect(firstLine(response)).toBe(`"profile_fw" is created at ${profileFrameworks()}.`);
    expect(existsSync(written)).toBe(true);
    expect(filesUnder(projectFrameworks())).toEqual([]);
    expect(lastLine(response)).toBe(`saved: ${written}`);
    expect(servedFrom('profile_fw')).toBe(profileFrameworks());
    expect((await versions.loadHistory('framework', 'profile_fw'))?.versions[0]?.description).toBe(
      `Created via resource_manager (location: profile, ${profileFrameworks()})`
    );
  });

  it('an unnamed create answers as before: no forecast line, the default folder', async () => {
    await mkdir(projectFrameworks(), { recursive: true });
    await start();

    const response = await lifecycle.handleCreate({
      action: 'create',
      id: 'plain_fw',
      name: 'Plain Framework',
      description: 'no location named',
      system_prompt_guidance: 'think plainly',
      phases: [{ id: 'plan', name: 'Plan', description: 'Lay out the steps' }],
      framework_gates: [PLAN_GATE],
    } as never);

    expect(response.isError).toBe(false);
    expect(textOf(response)).not.toContain('is created at');
    expect(existsSync(path.join(projectFrameworks(), 'plain_fw', 'framework.yaml'))).toBe(true);
    expect((await versions.loadHistory('framework', 'plain_fw'))?.versions[0]?.description).toBe(
      'Created via resource_manager'
    );
  });

  it('a repair of a refused file that names a location writes there and says so first', async () => {
    await mkdir(projectFrameworks(), { recursive: true });
    const brokenDir = path.join(listedFrameworks(), 'broken_fw');
    await mkdir(brokenDir, { recursive: true });
    await writeFile(path.join(brokenDir, 'framework.yaml'), 'id: broken_fw\nname: Broken\n');
    await start();
    expect(frameworkManager.getFramework('broken_fw')).toBeUndefined();
    const listedBefore = contentsUnder(listedFrameworks());

    const response = await lifecycle.handleUpdate({
      action: 'update',
      id: 'broken_fw',
      name: 'Repaired Framework',
      system_prompt_guidance: 'think in repaired steps',
      phases: [{ id: 'plan', name: 'Plan', description: 'Lay out the steps' }],
      framework_gates: [PLAN_GATE],
      location: 'profile',
    });

    const written = path.join(profileFrameworks(), 'broken_fw', 'framework.yaml');
    expect(response.isError).toBe(false);
    expect(firstLine(response)).toBe(expectedForecast('broken_fw', 'profile', 'create'));
    expect(lastLine(response)).toBe(`saved: ${written}`);
    expect(existsSync(written)).toBe(true);
    expect(filesUnder(projectFrameworks())).toEqual([]);
    expect(contentsUnder(listedFrameworks())).toEqual(listedBefore);
    expect(servedFrom('broken_fw')).toBe(profileFrameworks());
    expect((await versions.loadHistory('framework', 'broken_fw'))?.versions[0]?.description).toBe(
      `Repair of quarantined framework via resource_manager (location: profile, ${profileFrameworks()})`
    );
  });

  /**
   * The copy held at the call's location, when the framework is served from another one, has three
   * outcomes, as a prompt's and a gate's do: it loads and the update edits it (the case above), the
   * server quarantined it and the update is that file's repair, or it cannot be loaded and has no
   * quarantine record and the update is refused with nothing written.
   */
  describe('a target copy the loader refuses, the framework served from the project', () => {
    const REFUSED = `id: ${FRAMEWORK_ID}\nname: Broken\n`;
    const targetYaml = (): string =>
      path.join(frameworkDirUnder(profileFrameworks()), 'framework.yaml');

    beforeEach(async () => {
      await mkdir(projectFrameworks(), { recursive: true });
      await writeFrameworkAt(projectFrameworks(), 'PROJECT', 'Project Framework');
      await writeFrameworkAt(profileFrameworks(), 'PROFILE', 'Profile Framework');
    });

    it('a whole-body update naming the location repairs that file, edited in place, with nothing of the served copy', async () => {
      await writeFile(targetYaml(), REFUSED);
      await start();
      expect(frameworkManager.getQuarantine().byId(FRAMEWORK_ID)).toHaveLength(1);
      const projectBefore = contentsUnder(projectFrameworks());

      const response = await update({
        name: 'Repaired Framework',
        system_prompt_guidance: 'think in repaired steps',
        phases: [{ id: 'plan', name: 'Plan', description: 'Lay out the steps' }],
        framework_gates: [PLAN_GATE],
        location: 'profile',
      });

      expect(response.isError).toBe(false);
      expect(firstLine(response)).toBe(
        `"${FRAMEWORK_ID}" is edited in place at ${profileFrameworks()}. The write lands, but ` +
          `this project keeps serving the copy at ${projectFrameworks()}, which ranks above ` +
          `${profileFrameworks()}.`
      );
      expect(textOf(response)).toContain(
        `Repair written for quarantined framework '${FRAMEWORK_ID}'`
      );
      expect(textOf(response)).not.toContain('corrupted');
      expect(yamlAt(targetYaml())).toMatchObject({ name: 'Repaired Framework' });
      expect(readFileSync(targetYaml(), 'utf8')).not.toMatch(/PROJECT|Project Framework/);
      expect(contentsUnder(projectFrameworks())).toEqual(projectBefore);
      expect(
        (await versions.loadHistory('framework', FRAMEWORK_ID))?.versions[0]?.description
      ).toBe(
        `Repair of quarantined framework via resource_manager (location: profile, ${profileFrameworks()})`
      );
    });

    it('a partial update naming the location is the repair, refused whole, writing nothing', async () => {
      await writeFile(targetYaml(), REFUSED);
      await start();
      const before = everyLocation();
      const rowsBefore = await versionCount();

      const response = await update({ description: 'profile only', location: 'profile' });

      expect(response.isError).toBe(true);
      expect(textOf(response)).toContain(
        `Framework '${FRAMEWORK_ID}' is quarantined — the file at ${targetYaml()}`
      );
      expect(textOf(response)).toContain('Missing: name.');
      expect(textOf(response)).not.toMatch(/corrupted|could not be loaded/);
      expect(everyLocation()).toEqual(before);
      expect(await versionCount()).toBe(rowsBefore);
    });

    it('refuses an update whose target copy cannot be loaded and was never quarantined, writing nothing', async () => {
      await start();
      // Broken after the server loaded it, so the server holds no quarantine record of the file.
      await writeFile(targetYaml(), REFUSED);
      const before = everyLocation();
      const rowsBefore = await versionCount();

      const response = await update({ description: 'profile only', location: 'profile' });

      expect(response.isError).toBe(true);
      const text = textOf(response);
      expect(text).toContain(`Framework "${FRAMEWORK_ID}" was not updated.`);
      expect(text).toContain(`held at ${profileFrameworks()} could not be loaded`);
      expect(text).toContain("the loader's reason:");
      expect(text).toContain(
        `repair the copy at ${profileFrameworks()} by hand, or name a different location.`
      );
      expect(text).not.toMatch(/updated successfully|corrupted|saved:/);
      expect(everyLocation()).toEqual(before);
      expect(await versionCount()).toBe(rowsBefore);
    });
  });

  it('refuses a create of an id another location already serves, writing nothing', async () => {
    await mkdir(projectFrameworks(), { recursive: true });
    await start();
    const before = everyLocation();

    const response = await lifecycle.handleCreate({
      action: 'create',
      id: FRAMEWORK_ID,
      name: 'Shadow',
      system_prompt_guidance: 'shadow',
      location: 'profile',
    } as never);

    expect(response.isError).toBe(true);
    expect(textOf(response)).toContain(`Framework '${FRAMEWORK_ID}' already exists in:`);
    expect(everyLocation()).toEqual(before);
  });
});
