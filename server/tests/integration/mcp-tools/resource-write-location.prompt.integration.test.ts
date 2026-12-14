// @lifecycle canonical - A prompt create or update lands in the location the call names, and the reply says what that did.
/**
 * `resource_manager` prompt `create` and `update` take a `location`: a location word (`project`,
 * `profile`) or the absolute path of a `paths.resources` folder. The write lands there, and the
 * reply's first line is the forecast of what that write does (`describeForecast`). An update that
 * names no location and would copy a prompt served from another location is refused before
 * anything is written, with the reply `describeUnnamedFork` gives. A call that names no location
 * and edits in place answers as it always did.
 *
 * Measured 2026-12-02 before this: from a project with a `.claude-prompts/` folder, an update of a
 * prompt served only from the bundled folder copied it into the project folder and edited the
 * copy, and said so only after the write.
 *
 * Every case reads the reply against the disk. Driven through the real `ConfigLoader` and
 * `PathResolver` (project discovery on, a real `paths.resources` list), the real prompt loader over
 * every root they resolve, the real `FileOperations` writer, and a real `VersionHistoryService`
 * over SQLite.
 *
 * Classification: Integration (real resolver, real loader, real files, real SQLite).
 */

import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { cp, mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { ConfigLoader } from '../../../src/infra/config/index.js';
import { SqliteEngine } from '../../../src/infra/database/index.js';
import {
  describeUnnamedFork,
  resolveCallLocation,
} from '../../../src/mcp/tools/shared/call-location.js';
import { createPromptResourceHandler } from '../../../src/mcp/tools/resource-manager/prompt/prompt-resource-handler.js';
import { ComparisonEngine } from '../../../src/mcp/tools/resource-manager/prompt/analysis/comparison-engine.js';
import { GateAnalyzer } from '../../../src/mcp/tools/resource-manager/prompt/analysis/gate-analyzer.js';
import { ObjectDiffGenerator } from '../../../src/mcp/tools/resource-manager/prompt/analysis/object-diff-generator.js';
import { PromptAnalyzer } from '../../../src/mcp/tools/resource-manager/prompt/analysis/prompt-analyzer.js';
import { FileOperations } from '../../../src/mcp/tools/resource-manager/prompt/operations/file-operations.js';
import { PromptLifecycleProcessor } from '../../../src/mcp/tools/resource-manager/prompt/services/prompt-lifecycle-processor.js';
import { PromptAssetManager } from '../../../src/modules/prompts/index.js';
import { reloadPromptData } from '../../../src/modules/prompts/prompt-refresh-service.js';
import { ConversationStore } from '../../../src/modules/text-refs/conversation.js';
import { TextReferenceStore } from '../../../src/modules/text-refs/index.js';
import { VersionHistoryService } from '../../../src/modules/versioning/version-history-service.js';
import { PathResolver } from '../../../src/runtime/paths.js';
import { createResourceFileLocator } from '../../../src/runtime/resource-roots.js';
import { setResourceChangeLog } from '../../../src/shared/core/resource-change-log.js';
import { describeForecast } from '../../../src/shared/utils/resource-write-location.js';
import { parseYamlOrThrow } from '../../../src/shared/utils/yaml/yaml-parser.js';
import { withResourceLocations } from '../../helpers/resource-locations.js';
import { testScratchPath } from '../../helpers/scratch-path.js';

import type { ConvertedPrompt } from '../../../src/engine/execution/types.js';
import type { PromptResourceContext } from '../../../src/mcp/tools/resource-manager/prompt/core/context.js';
import type {
  ConfigManager,
  LogChangeParams,
  Logger,
  ToolResponse,
} from '../../../src/shared/types/index.js';
import type { ResourceLocationScope } from '../../helpers/resource-locations.js';

const logger: Logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

const PROMPT_ID = 'shared_prompt';
const CATEGORY = 'shelf';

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

/**
 * A directory prompt with every kind of file a copy must carry: `prompt.yaml`, both message files,
 * and a script tool under `tools/`. `marker` goes into the user message, so a copy can be traced
 * to the folder it came from.
 */
async function writePromptAt(
  promptsRoot: string,
  marker: string,
  name = 'Shared Prompt'
): Promise<string> {
  const dir = path.join(promptsRoot, CATEGORY, PROMPT_ID);
  await mkdir(path.join(dir, 'tools', 'helper'), { recursive: true });
  await writeFile(
    path.join(dir, 'prompt.yaml'),
    [
      `id: ${PROMPT_ID}`,
      `name: ${name}`,
      `category: ${CATEGORY}`,
      'description: the original description',
      'systemMessageFile: system-message.md',
      'userMessageTemplateFile: user-message.md',
      'tools:',
      '  - helper',
      '',
    ].join('\n')
  );
  await writeFile(path.join(dir, 'system-message.md'), 'You are careful.\n');
  await writeFile(path.join(dir, 'user-message.md'), `${marker} body\n`);
  await writeFile(
    path.join(dir, 'tools', 'helper', 'tool.yaml'),
    [
      'id: helper',
      'name: Helper',
      'description: helps',
      'script: script.py',
      'runtime: python',
      'timeout: 30000',
      'enabled: true',
      '',
    ].join('\n')
  );
  await writeFile(path.join(dir, 'tools', 'helper', 'script.py'), 'print("hi")\n');
  await writeFile(
    path.join(dir, 'tools', 'helper', 'schema.json'),
    '{ "type": "object", "properties": {} }\n'
  );
  return dir;
}

describe('a prompt create or update lands in the location the call names', () => {
  let scratch: string;
  let project: string;
  let workspace: string;
  let shared: string;
  let packageRoot: string;
  let locations: ResourceLocationScope;
  let configManager: ConfigManager;
  let db: SqliteEngine;
  let versions: VersionHistoryService;
  let convertedPrompts: ConvertedPrompt[];
  let lifecycle: PromptLifecycleProcessor;
  let dependencies: PromptResourceContext['dependencies'];

  const projectPrompts = (): string =>
    path.join(project, '.claude-prompts', 'resources', 'prompts');
  const profilePrompts = (): string => path.join(workspace, 'resources', 'prompts');
  const listedPrompts = (): string => path.join(shared, 'prompts');
  const bundledPrompts = (): string => path.join(packageRoot, 'resources', 'prompts');
  const promptDirUnder = (root: string): string => path.join(root, CATEGORY, PROMPT_ID);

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
    convertedPrompts = (await reloadPromptData({ configManager, promptManager })).convertedPrompts;
    // The loader's live quarantine, bound as `PromptResourceHandler.setQuarantine` binds it.
    dependencies.quarantine = promptManager.getQuarantine();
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

    dependencies = { logger, configManager, onRefresh: reload, onRestart: async () => {} };
    lifecycle = new PromptLifecycleProcessor({
      dependencies,
      promptAnalyzer: new PromptAnalyzer(),
      gateAnalyzer: new GateAnalyzer(dependencies as never),
      fileOperations: new FileOperations({ logger, configManager }),
      getData: () => ({ convertedPrompts }),
      versionHistoryService: versions,
      textDiffService: new ObjectDiffGenerator(),
      comparisonEngine: new ComparisonEngine(logger),
    } as unknown as PromptResourceContext);
    await reload();
  }

  const update = (fields: Record<string, unknown>): Promise<ToolResponse> =>
    lifecycle.updatePrompt({ action: 'update', id: PROMPT_ID, ...fields });

  const versionCount = async (id = PROMPT_ID): Promise<number> =>
    (await versions.loadHistory('prompt', id))?.versions.length ?? 0;

  /** The forecast the processor should lead with, read off the same listing it reads. */
  function expectedForecast(
    id: string,
    requested: string | undefined,
    tense: 'done' | 'would' = 'done'
  ): string {
    const fileOperations = new FileOperations({ logger, configManager });
    const location = resolveCallLocation({
      listing: configManager.getResourceLocations('prompts'),
      defaultRoot: configManager.getResolvedPromptsDirectory(),
      id,
      requested,
      holds: (root, promptId) => fileOperations.holdsPrompt(root, promptId),
    });
    if (!location.ok) throw new Error(location.refusal);
    return describeForecast(location.forecast, id, { tense });
  }

  beforeEach(async () => {
    scratch = testScratchPath('resource-write-location-prompt');
    project = path.join(scratch, 'project');
    workspace = path.join(scratch, 'profile');
    shared = path.join(scratch, 'shared');
    packageRoot = path.join(scratch, 'package');
    await mkdir(bundledPrompts(), { recursive: true });
    await mkdir(profilePrompts(), { recursive: true });
    // A listed folder must exist before the config naming it is read.
    await mkdir(listedPrompts(), { recursive: true });
    await writePromptAt(bundledPrompts(), 'BUNDLED');
  });

  afterEach(async () => {
    locations.cleanup();
    await db.shutdown();
    await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
  });

  it('refuses an update that names no location and would copy a bundled-only prompt into the project', async () => {
    await mkdir(projectPrompts(), { recursive: true });
    await start();
    expect(configManager.getResolvedPromptsDirectory()).toBe(projectPrompts());
    const before = everyLocation();
    const rowsBefore = await versionCount();

    const response = await update({ description: 'meant for every project' });

    const location = resolveCallLocation({
      listing: configManager.getResourceLocations('prompts'),
      defaultRoot: projectPrompts(),
      id: PROMPT_ID,
      requested: undefined,
      holds: (root, id) => new FileOperations({ logger, configManager }).holdsPrompt(root, id),
    });
    if (!location.ok) throw new Error(location.refusal);
    expect(response.isError).toBe(true);
    expect(textOf(response)).toBe(describeUnnamedFork(location, PROMPT_ID));
    expect(firstLine(response)).toBe(
      `"${PROMPT_ID}" is served from ${bundledPrompts()} today. This call names no location, so ` +
        `it would copy it into ${projectPrompts()} (the default write folder here), and that ` +
        `copy would be what this project serves from then on. Nothing was written. To proceed ` +
        `the call must name one location: name the default location to make the copy at ` +
        `${projectPrompts()} on purpose, or name another location to change or create the copy ` +
        `there. The locations you may name:`
    );
    expect(textOf(response)).not.toContain('is copied');
    expect(everyLocation()).toEqual(before);
    expect(filesUnder(projectPrompts())).toEqual([]);
    expect(await versionCount()).toBe(rowsBefore);
  });

  it('copies the whole subtree into the project when the update names it, and says so first', async () => {
    await mkdir(projectPrompts(), { recursive: true });
    await start();
    const forecast = expectedForecast(PROMPT_ID, 'project');

    const response = await update({ description: 'the project description', location: 'project' });

    expect(response.isError).toBe(false);
    expect(firstLine(response)).toBe(forecast);
    expect(forecast).toBe(
      `"${PROMPT_ID}" is copied from ${bundledPrompts()} into ${projectPrompts()}. ` +
        `The new copy at ${projectPrompts()} is what is served from then on.`
    );
    const source = promptDirUnder(bundledPrompts());
    const copy = promptDirUnder(projectPrompts());
    expect(filesUnder(copy)).toEqual(filesUnder(source));
    expect(filesUnder(copy)).toEqual(
      expect.arrayContaining(['system-message.md', path.join('tools', 'helper', 'tool.yaml')])
    );
    for (const file of filesUnder(source).filter((name) => name !== 'prompt.yaml')) {
      expect(readFileSync(path.join(copy, file), 'utf8')).toBe(
        readFileSync(path.join(source, file), 'utf8')
      );
    }
    const sourceYaml = parseYamlOrThrow<Record<string, unknown>>(
      readFileSync(path.join(source, 'prompt.yaml'), 'utf8')
    );
    const copyYaml = parseYamlOrThrow<Record<string, unknown>>(
      readFileSync(path.join(copy, 'prompt.yaml'), 'utf8')
    );
    expect(copyYaml).toEqual({ ...sourceYaml, description: 'the project description' });
    // The bundle is never written.
    expect(sourceYaml['description']).toBe('the original description');

    expect(lastLine(response)).toBe(`saved: ${path.join(copy, 'prompt.yaml')}`);
    expect(response.structuredContent?.['receipt']).toMatchObject({
      resource_root: projectPrompts(),
    });
    expect(textOf(response)).toContain(`- Resource root: \`${projectPrompts()}\``);
    expect(textOf(response)).not.toContain('now your own copy');
    expect(convertedPrompts.find((prompt) => prompt.id === PROMPT_ID)?.sourceRoot).toBe(
      projectPrompts()
    );

    // The version row names the location the call named.
    const history = await versions.loadHistory('prompt', PROMPT_ID);
    expect(history?.versions[0]?.description).toBe(
      `Update via resource_manager (location: project, ${projectPrompts()})`
    );
  });

  it('writes to the profile while the project copy keeps being served, and verifies the profile copy', async () => {
    await mkdir(projectPrompts(), { recursive: true });
    await writePromptAt(projectPrompts(), 'PROJECT');
    await start();
    const projectBefore = contentsUnder(projectPrompts());
    const bundledBefore = contentsUnder(bundledPrompts());

    const forecast = expectedForecast(PROMPT_ID, 'profile');

    const response = await update({ description: 'for every project', location: 'profile' });

    expect(firstLine(response)).toBe(forecast);
    // Verified against the copy the write landed in, not the served one it did not change.
    expect(response.isError).toBe(false);
    expect(textOf(response)).not.toContain('FAILED');
    expect(textOf(response)).toContain(`✅ **Prompt Updated**: Shared Prompt (${PROMPT_ID})`);
    expect(response.structuredContent?.['receipt']).toMatchObject({
      refresh_status: 'loaded',
      loaded_after_refresh: true,
    });
    // The served copy is still the project's, unchanged, as the forecast said.
    const served = convertedPrompts.find((prompt) => prompt.id === PROMPT_ID);
    expect(served?.sourceRoot).toBe(projectPrompts());
    expect(served?.description).toBe('the original description');
    expect(firstLine(response)).toContain(
      `"${PROMPT_ID}" is copied from ${projectPrompts()} into ${profilePrompts()}.`
    );
    expect(firstLine(response)).toContain(
      `this project keeps serving the copy at ${projectPrompts()}`
    );
    expect(contentsUnder(projectPrompts())).toEqual(projectBefore);
    expect(contentsUnder(bundledPrompts())).toEqual(bundledBefore);
    // Copied from the location that serves the id (the project), not from the bundle.
    const written = promptDirUnder(profilePrompts());
    expect(readFileSync(path.join(written, 'user-message.md'), 'utf8')).toBe('PROJECT body\n');
    expect(
      parseYamlOrThrow<Record<string, unknown>>(
        readFileSync(path.join(written, 'prompt.yaml'), 'utf8')
      )['description']
    ).toBe('for every project');
    expect(lastLine(response)).toBe(`saved: ${path.join(written, 'prompt.yaml')}`);
    expect(response.structuredContent?.['receipt']).toMatchObject({
      resource_root: profilePrompts(),
    });
  });

  it('an update naming a lower location that holds its own copy edits that copy, not the served one', async () => {
    await mkdir(projectPrompts(), { recursive: true });
    await writePromptAt(projectPrompts(), 'PROJECT');
    await writePromptAt(profilePrompts(), 'PROFILE', 'Profile Prompt');
    await start();
    const target = promptDirUnder(profilePrompts());
    const targetBefore = contentsUnder(target);
    const yamlBefore = parseYamlOrThrow<Record<string, unknown>>(
      readFileSync(path.join(target, 'prompt.yaml'), 'utf8')
    );
    const projectBefore = contentsUnder(projectPrompts());

    const response = await update({ description: 'profile only', location: 'profile' });

    expect(response.isError).toBe(false);
    expect(firstLine(response)).toBe(expectedForecast(PROMPT_ID, 'profile'));
    const yamlAfter = parseYamlOrThrow<Record<string, unknown>>(
      readFileSync(path.join(target, 'prompt.yaml'), 'utf8')
    );
    expect(yamlAfter).toEqual({ ...yamlBefore, description: 'profile only' });
    const { ['prompt.yaml']: _yaml, ...otherFilesBefore } = targetBefore;
    const { ['prompt.yaml']: _after, ...otherFilesAfter } = contentsUnder(target);
    expect(otherFilesAfter).toEqual(otherFilesBefore);
    expect(contentsUnder(projectPrompts())).toEqual(projectBefore);
  });

  /** A `prompt.yaml` the loader refuses (it does not parse), so the server quarantines it. */
  const UNPARSEABLE = `id: ${PROMPT_ID}\nname: [unclosed\n  description: : :\n`;

  /**
   * An update that names (or defaults to) a location holding a refused copy is the repair of that
   * file, whichever location it is in: it starts from nothing, so a partial body is refused as an
   * invalid prompt with the quarantine named, and nothing is written. Measured 2026-12-02 for the
   * default folder (the repair path as it stood) and required identical for a named location
   * whose id is served from another one.
   */
  it.each([
    ['the default folder, the id served from nowhere else', 'default'],
    ['a named location, the id served from the project', 'profile'],
  ])(
    'a partial update of a refused copy in %s is the repair, refused whole',
    async (_label, at) => {
      await mkdir(projectPrompts(), { recursive: true });
      await writePromptAt(projectPrompts(), 'PROJECT');
      const targetRoot = at === 'default' ? projectPrompts() : profilePrompts();
      if (at === 'default') await rm(bundledPrompts(), { recursive: true, force: true });
      else await writePromptAt(profilePrompts(), 'PROFILE', 'Profile Prompt');
      const targetYaml = path.join(promptDirUnder(targetRoot), 'prompt.yaml');
      await writeFile(targetYaml, UNPARSEABLE);
      await start();
      const before = everyLocation();
      const rowsBefore = await versionCount();

      const response = await update({
        description: 'profile only',
        ...(at === 'default' ? {} : { location: at }),
      });

      expect(response.isError).toBe(true);
      const text = textOf(response);
      expect(
        text.startsWith('❌ **Prompt update blocked** — the resulting prompt is invalid:')
      ).toBe(true);
      expect(text).toContain(`🚧 \`${PROMPT_ID}\` is quarantined — the file at \`${targetYaml}\``);
      expect(text).toContain('a repair has to supply the whole prompt');
      expect(text).not.toContain('could not be loaded');
      expect(text).not.toContain('PROJECT');
      expect(everyLocation()).toEqual(before);
      expect(await versionCount()).toBe(rowsBefore);
    }
  );

  it('a whole-body update naming a location that holds a refused copy repairs that file, with nothing of the served copy', async () => {
    await mkdir(projectPrompts(), { recursive: true });
    await writePromptAt(projectPrompts(), 'PROJECT');
    await writePromptAt(profilePrompts(), 'PROFILE', 'Profile Prompt');
    const target = promptDirUnder(profilePrompts());
    await writeFile(path.join(target, 'prompt.yaml'), UNPARSEABLE);
    await start();
    const projectBefore = contentsUnder(projectPrompts());
    const bundledBefore = contentsUnder(bundledPrompts());

    const response = await update({
      name: 'Repaired Prompt',
      description: 'repaired in the profile',
      user_message_template: 'REPAIRED body',
      location: 'profile',
    });

    expect(response.isError).toBe(false);
    expect(firstLine(response)).toBe(expectedForecast(PROMPT_ID, 'profile'));
    expect(textOf(response)).toContain('Repaired');
    const repaired = parseYamlOrThrow<Record<string, unknown>>(
      readFileSync(path.join(target, 'prompt.yaml'), 'utf8')
    );
    expect(repaired).toMatchObject({
      name: 'Repaired Prompt',
      description: 'repaired in the profile',
    });
    // The served copy is untouched, and none of its content reached the repaired file.
    expect(contentsUnder(projectPrompts())).toEqual(projectBefore);
    expect(contentsUnder(bundledPrompts())).toEqual(bundledBefore);
    const written = Object.values(contentsUnder(target)).join('\n');
    expect(written).not.toContain('PROJECT');
    expect(written).not.toContain('the original description');
  });

  /**
   * A refused copy serves nothing, so for the forecast its location does not hold the prompt: it is
   * never named as where the prompt is served, and an update that names it is that file's repair,
   * with the outcome a repair of a refused file in the default folder has.
   */
  it('an unnamed update from the project, with a refused copy in the profile, is refused naming the bundled folder as where the prompt is served', async () => {
    await mkdir(projectPrompts(), { recursive: true });
    await writePromptAt(profilePrompts(), 'PROFILE', 'Profile Prompt');
    await writeFile(path.join(promptDirUnder(profilePrompts()), 'prompt.yaml'), UNPARSEABLE);
    await start();
    expect(convertedPrompts.find((prompt) => prompt.id === PROMPT_ID)?.sourceRoot).toBe(
      bundledPrompts()
    );
    expect(dependencies.quarantine?.byId(PROMPT_ID)).toHaveLength(1);
    const before = everyLocation();
    const rowsBefore = await versionCount();

    const response = await update({ description: 'meant for every project' });

    expect(response.isError).toBe(true);
    expect(firstLine(response)).toBe(
      `"${PROMPT_ID}" is served from ${bundledPrompts()} today. This call names no location, so ` +
        `it would copy it into ${projectPrompts()} (the default write folder here), and that ` +
        `copy would be what this project serves from then on. Nothing was written. To proceed ` +
        `the call must name one location: name the default location to make the copy at ` +
        `${projectPrompts()} on purpose, or name another location to change or create the copy ` +
        `there. The locations you may name:`
    );
    expect(textOf(response)).toContain(
      `- profile (${profilePrompts()}): does not hold "${PROMPT_ID}"`
    );
    expect(textOf(response)).not.toContain(`served from ${profilePrompts()}`);
    expect(everyLocation()).toEqual(before);
    expect(await versionCount()).toBe(rowsBefore);
  });

  /**
   * The repair of a refused copy has one outcome wherever the file is: the default folder with
   * nothing else serving the prompt, or a named location whose prompt the bundle serves.
   */
  describe.each([
    ['the default folder, the prompt served from nowhere else', 'default'],
    ['the profile, named, the prompt served from the bundle', 'profile'],
  ])('the repair of a refused copy in %s', (_label, at) => {
    const targetRoot = (): string => (at === 'default' ? projectPrompts() : profilePrompts());
    const targetYaml = (): string => path.join(promptDirUnder(targetRoot()), 'prompt.yaml');
    const named = at === 'default' ? {} : { location: at };

    beforeEach(async () => {
      await mkdir(projectPrompts(), { recursive: true });
      if (at === 'default') await rm(bundledPrompts(), { recursive: true, force: true });
      await writePromptAt(targetRoot(), 'TARGET', 'Target Prompt');
      await writeFile(targetYaml(), UNPARSEABLE);
    });

    it('refuses a partial body whole, naming the quarantined file, writing nothing', async () => {
      await start();
      const before = everyLocation();
      const rowsBefore = await versionCount();

      const response = await update({ description: 'partial', ...named });

      expect(response.isError).toBe(true);
      const text = textOf(response);
      expect(
        text.startsWith('❌ **Prompt update blocked** — the resulting prompt is invalid:')
      ).toBe(true);
      expect(text).toContain(
        `🚧 \`${PROMPT_ID}\` is quarantined — the file at \`${targetYaml()}\``
      );
      expect(text).toContain('a repair has to supply the whole prompt');
      expect(text).not.toMatch(/could not be loaded|is served from/);
      expect(everyLocation()).toEqual(before);
      expect(await versionCount()).toBe(rowsBefore);
    });

    it('repairs the file from a whole body: it loads, one version row, the bundle untouched', async () => {
      await start();
      const bundledBefore = contentsUnder(bundledPrompts());

      const response = await update({
        name: 'Repaired Prompt',
        description: 'repaired',
        user_message_template: 'REPAIRED body',
        ...named,
      });

      expect(response.isError).toBe(false);
      if (at !== 'default') {
        expect(firstLine(response)).toBe(
          `"${PROMPT_ID}" is edited in place at ${profilePrompts()}.`
        );
      } else {
        expect(firstLine(response)).toBe(`✅ **Prompt Updated**: Repaired Prompt (${PROMPT_ID})`);
      }
      expect(textOf(response)).toContain(
        `🩹 **Repaired**: \`${targetYaml()}\` now loads and its quarantine record is cleared.`
      );
      expect(
        parseYamlOrThrow<Record<string, unknown>>(readFileSync(targetYaml(), 'utf8'))
      ).toMatchObject({ name: 'Repaired Prompt', description: 'repaired' });
      expect(dependencies.quarantine?.byId(PROMPT_ID)).toEqual([]);
      expect(contentsUnder(bundledPrompts())).toEqual(bundledBefore);
      expect(filesUnder(at === 'default' ? profilePrompts() : projectPrompts())).toEqual([]);
      // A prompt repair records no version row on this branch: its update records one only over
      // a loaded prior state (`beforeContent`), and a refused copy has none.
      expect(await versionCount()).toBe(0);
    });
  });

  it('with nothing serving the prompt and a refused copy in a listed folder, an unnamed whole-body update writes the project and leaves that copy untouched', async () => {
    await mkdir(projectPrompts(), { recursive: true });
    await rm(bundledPrompts(), { recursive: true, force: true });
    await writePromptAt(listedPrompts(), 'LISTED', 'Listed Prompt');
    const refusedYaml = path.join(promptDirUnder(listedPrompts()), 'prompt.yaml');
    await writeFile(refusedYaml, UNPARSEABLE);
    await start();
    const listedBefore = contentsUnder(listedPrompts());

    const response = await update({
      name: 'Project Prompt',
      description: 'written in the project',
      user_message_template: 'PROJECT body',
    });

    expect(response.isError).toBe(false);
    // Nothing serves the prompt and the refused copy holds nothing, so the write is a plain create
    // in the default folder, which an unnamed call does not lead with a forecast for.
    expect(firstLine(response)).toBe(`✅ **Prompt Updated**: Project Prompt (${PROMPT_ID})`);
    expect(textOf(response)).toContain(
      `🚧 **The refused file was in another root and was not touched.** This repair wrote your ` +
        `copy under \`${projectPrompts()}\`; \`${refusedYaml}\` stays quarantined.`
    );
    const written = promptDirUnder(projectPrompts());
    expect(lastLine(response)).toBe(`saved: ${path.join(written, 'prompt.yaml')}`);
    expect(
      parseYamlOrThrow<Record<string, unknown>>(
        readFileSync(path.join(written, 'prompt.yaml'), 'utf8')
      )
    ).toMatchObject({ name: 'Project Prompt', description: 'written in the project' });
    expect(contentsUnder(listedPrompts())).toEqual(listedBefore);
    expect(filesUnder(profilePrompts())).toEqual([]);
    // As for every prompt repair on this branch: no version row (see the repair cases above).
    expect(await versionCount()).toBe(0);
  });

  it('refuses an update whose target copy cannot be loaded and was never quarantined, instead of editing the served copy', async () => {
    await mkdir(projectPrompts(), { recursive: true });
    await writePromptAt(projectPrompts(), 'PROJECT');
    await writePromptAt(profilePrompts(), 'PROFILE', 'Profile Prompt');
    const targetYaml = path.join(promptDirUnder(profilePrompts()), 'prompt.yaml');
    await writeFile(targetYaml, UNPARSEABLE);
    await start();
    // A server whose loader holds no record of the file: the refused copy is not a repair target.
    delete dependencies.quarantine;
    const before = everyLocation();
    const rowsBefore = await versionCount();

    const response = await update({ description: 'profile only', location: 'profile' });

    expect(response.isError).toBe(true);
    const text = textOf(response);
    expect(text).toContain(`Prompt "${PROMPT_ID}" was not updated.`);
    expect(text).toContain(`held at ${profilePrompts()} could not be loaded`);
    expect(text).toContain("the loader's reason:");
    expect(text).toContain(`The file it refused: ${targetYaml}.`);
    expect(text).toContain('Nothing was written.');
    expect(text).toContain(
      `repair the copy at ${profilePrompts()} by hand, or name a different location.`
    );
    expect(text).not.toMatch(/Prompt Updated|saved|✅/);
    expect(everyLocation()).toEqual(before);
    expect(await versionCount()).toBe(rowsBefore);
  });

  it("a patch naming a lower location that holds its own copy applies to that copy's text", async () => {
    await mkdir(projectPrompts(), { recursive: true });
    await writePromptAt(projectPrompts(), 'PROJECT');
    await writePromptAt(profilePrompts(), 'PROFILE', 'Profile Prompt');
    await start();
    const target = promptDirUnder(profilePrompts());
    const targetBefore = contentsUnder(target);
    const projectBefore = contentsUnder(projectPrompts());

    const response = await update({
      location: 'profile',
      patch: [{ field: 'user_message_template', old_string: 'PROFILE', new_string: 'TEAM' }],
    });

    expect(response.isError).toBe(false);
    expect(textOf(response)).not.toContain('Prompt update blocked');
    expect(contentsUnder(target)).toEqual({ ...targetBefore, 'user-message.md': 'TEAM body\n' });
    expect(contentsUnder(projectPrompts())).toEqual(projectBefore);
  });

  it('a preview of an update naming a location leads with the forecast and writes nothing', async () => {
    await mkdir(projectPrompts(), { recursive: true });
    await start();
    const before = everyLocation();
    const rowsBefore = await versionCount();

    const response = await lifecycle.updatePrompt({
      action: 'preview',
      preview_action: 'update',
      id: PROMPT_ID,
      description: 'previewed only',
      location: 'profile',
    });

    expect(response.isError).not.toBe(true);
    expect(firstLine(response)).toBe(expectedForecast(PROMPT_ID, 'profile', 'would'));
    expect(textOf(response)).toContain('**Preview** — nothing written');
    expect(everyLocation()).toEqual(before);
    expect(await versionCount()).toBe(rowsBefore);
  });

  it("refuses a preview of an unnamed update that would copy with the real update's text, writing nothing", async () => {
    await mkdir(projectPrompts(), { recursive: true });
    await start();
    const before = everyLocation();
    const rowsBefore = await versionCount();

    const preview = await lifecycle.updatePrompt({
      action: 'preview',
      preview_action: 'update',
      id: PROMPT_ID,
      description: 'meant for every project',
    });
    expect(everyLocation()).toEqual(before);
    const real = await update({ description: 'meant for every project' });

    expect(preview.isError).toBe(true);
    expect(textOf(preview)).toBe(
      `${textOf(real)}\n\nThis is a preview: the real call would be refused the same way, so nothing would be written.`
    );
    expect(textOf(preview)).toContain('Nothing was written.');
    expect(everyLocation()).toEqual(before);
    expect(await versionCount()).toBe(rowsBefore);
  });

  it("logs the change at the file the call wrote, under the call's location", async () => {
    await mkdir(projectPrompts(), { recursive: true });
    await writePromptAt(projectPrompts(), 'PROJECT');
    await start();
    const handler = createPromptResourceHandler(
      logger,
      configManager,
      undefined,
      undefined,
      async () => {
        await reloadPromptData({
          configManager,
          promptManager: new PromptAssetManager(
            logger,
            new TextReferenceStore(logger),
            new ConversationStore(logger),
            configManager
          ),
          mcpToolsManager: handler,
        });
      },
      async () => {}
    );
    handler.setDatabasePort(db);
    handler.updateData([], convertedPrompts, []);
    const logged: Array<Omit<LogChangeParams, 'source'>> = [];
    setResourceChangeLog({
      logChange: jest.fn(async (params: LogChangeParams) => {
        logged.push(params);
      }),
      getChanges: async () => [],
    });

    try {
      const response = await handler.handleAction(
        { action: 'update', id: PROMPT_ID, description: 'profile copy', location: 'profile' },
        {}
      );
      await new Promise((resolve) => setImmediate(resolve));

      const written = path.join(promptDirUnder(profilePrompts()), 'prompt.yaml');
      expect(response.isError).toBe(false);
      expect(response.structuredContent?.['saved']).toBe(written);
      expect(logged).toEqual([
        expect.objectContaining({
          operation: 'modified',
          resourceId: PROMPT_ID,
          filePath: written,
        }),
      ]);
    } finally {
      setResourceChangeLog(undefined);
    }
  });

  it('lands in a listed folder named by its absolute path', async () => {
    await mkdir(projectPrompts(), { recursive: true });
    await start();

    const forecast = expectedForecast(PROMPT_ID, shared);

    const response = await update({ description: 'listed description', location: shared });

    expect(firstLine(response)).toBe(forecast);
    const written = promptDirUnder(listedPrompts());
    expect(
      parseYamlOrThrow<Record<string, unknown>>(
        readFileSync(path.join(written, 'prompt.yaml'), 'utf8')
      )['description']
    ).toBe('listed description');
    expect(lastLine(response)).toBe(`saved: ${path.join(written, 'prompt.yaml')}`);
    expect(filesUnder(projectPrompts())).toEqual([]);
    expect(filesUnder(profilePrompts())).toEqual([]);
  });

  it.each([
    ['bundled', 'bundled'],
    ['an unlisted folder', '/nowhere/listed'],
  ])('refuses %s with the values it may name, writing nothing', async (_label, requested) => {
    await mkdir(projectPrompts(), { recursive: true });
    await start();
    const before = everyLocation();
    const rowsBefore = await versionCount();

    const response = await update({ description: 'never lands', location: requested });

    expect(response.isError).toBe(true);
    expect(firstLine(response)).toBe(
      `Cannot write to location "${requested}": ` +
        (requested === 'bundled'
          ? `${bundledPrompts()} is the server's own resources folder, which is replaced when the ` +
            `package is upgraded, so it is never a write target by name. To make a copy of a ` +
            `bundled resource, name another location and the write copies it there.`
          : 'that folder is not one of the locations this server serves this type from.')
    );
    expect(textOf(response)).toContain(`- project — ${projectPrompts()} (default)`);
    expect(textOf(response)).toContain(`- profile — ${profilePrompts()}`);
    expect(textOf(response)).toContain(`- listed — ${listedPrompts()}`);
    expect(textOf(response)).not.toContain(`- bundled — `);
    expect(everyLocation()).toEqual(before);
    expect(await versionCount()).toBe(rowsBefore);
  });

  it('creates .claude-prompts/ when the update names the project and it is missing, and says the default changes', async () => {
    await start();
    expect(existsSync(path.join(project, '.claude-prompts'))).toBe(false);
    expect(configManager.getResolvedPromptsDirectory()).toBe(profilePrompts());

    const response = await update({ description: 'start the project', location: 'project' });

    expect(response.isError).toBe(false);
    expect(firstLine(response)).toBe(
      `"${PROMPT_ID}" is copied from ${bundledPrompts()} into ${projectPrompts()}; the folder ` +
        `${projectPrompts()} does not exist yet and is created, and from then on a write from ` +
        `this project that names no location lands in the project folder. ` +
        `The new copy at ${projectPrompts()} is what is served from then on.`
    );
    expect(existsSync(path.join(promptDirUnder(projectPrompts()), 'prompt.yaml'))).toBe(true);
    expect(filesUnder(profilePrompts())).toEqual([]);
  });

  it('answers an unnamed in-place update exactly as before: no forecast line', async () => {
    await mkdir(projectPrompts(), { recursive: true });
    await writePromptAt(projectPrompts(), 'PROJECT');
    await start();

    const response = await update({ description: 'edited in place' });

    expect(response.isError).toBe(false);
    expect(firstLine(response)).toBe(`✅ **Prompt Updated**: Shared Prompt (${PROMPT_ID})`);
    expect(textOf(response)).not.toContain('is edited in place');
    expect(lastLine(response)).toBe(
      `saved: ${path.join(promptDirUnder(projectPrompts()), 'prompt.yaml')}`
    );
    const history = await versions.loadHistory('prompt', PROMPT_ID);
    expect(history?.versions[0]?.description).toBe('Update via resource_manager');
  });

  it('creates under the profile when the create names it from a project tree', async () => {
    await mkdir(projectPrompts(), { recursive: true });
    await start();

    const response = await lifecycle.createPrompt({
      action: 'create',
      id: 'profile_note',
      name: 'Profile Note',
      category: CATEGORY,
      description: 'for every project',
      user_message_template: 'note {{x}}',
      location: 'profile',
    } as never);

    const written = path.join(profilePrompts(), CATEGORY, 'profile_note', 'prompt.yaml');
    expect(response.isError).toBe(false);
    expect(firstLine(response)).toBe(`"profile_note" is created at ${profilePrompts()}.`);
    expect(existsSync(written)).toBe(true);
    expect(filesUnder(projectPrompts())).toEqual([]);
    expect(lastLine(response)).toBe(`saved: ${written}`);
    expect((await versions.loadHistory('prompt', 'profile_note'))?.versions[0]?.description).toBe(
      `Created via resource_manager (location: profile, ${profilePrompts()})`
    );
  });

  it('refuses a create of an id another location already serves, writing nothing', async () => {
    await mkdir(projectPrompts(), { recursive: true });
    await start();
    const before = everyLocation();

    const response = await lifecycle.createPrompt({
      action: 'create',
      id: PROMPT_ID,
      name: 'Shadow',
      category: CATEGORY,
      description: 'a second copy',
      user_message_template: 'shadow',
    } as never);

    expect(response.isError).toBe(true);
    expect(textOf(response)).toContain(`A prompt with ID '${PROMPT_ID}' already exists`);
    expect(everyLocation()).toEqual(before);
  });

  /**
   * A prompt `validate` answers where its draft would land, the way a create resolves `location`,
   * and writes nothing: no file in any location, no version row, no folder created.
   */
  describe('a prompt validate reports where the draft would land', () => {
    const DRAFT_ID = 'profile_note';
    const draft = (fields: Record<string, unknown> = {}): never =>
      ({
        action: 'validate',
        id: DRAFT_ID,
        name: 'Profile Note',
        category: CATEGORY,
        description: 'for every project',
        user_message_template: 'note {{x}}',
        ...fields,
      }) as never;

    /** What `validate` replied on HEAD for this draft, before `location` was read. */
    const HEAD_REPLY = {
      text:
        `✅ **Prompt draft valid**: \`${DRAFT_ID}\`\n\n` +
        `Nothing written; no version recorded. Re-send with action:"create" to persist it.`,
      structured: {
        action: 'validate',
        valid: true,
        normalized_id: DRAFT_ID,
        draft: {
          id: DRAFT_ID,
          name: 'Profile Note',
          category: CATEGORY,
          description: 'for every project',
          userMessageTemplate: 'note {{x}}',
          arguments: [],
          chainSteps: [],
          tools: [],
        },
        current_version: 0,
        mutated: false,
      },
    };

    it('says the draft would land under the profile folder, and writes nothing anywhere', async () => {
      await mkdir(projectPrompts(), { recursive: true });
      await start();
      const before = everyLocation();
      const rowsBefore = await versionCount(DRAFT_ID);

      const response = await lifecycle.validatePrompt(draft({ location: 'profile' }));

      expect(response.isError).toBe(false);
      expect(firstLine(response)).toBe(`"${DRAFT_ID}" would be created at ${profilePrompts()}.`);
      // The reply that follows the line is the validate's own, unchanged.
      expect(textOf(response)).toBe(`${firstLine(response)}\n\n${HEAD_REPLY.text}`);
      expect(textOf(response)).not.toContain('is created');
      expect(response.structuredContent).toEqual(HEAD_REPLY.structured);
      expect(everyLocation()).toEqual(before);
      expect(existsSync(path.join(profilePrompts(), CATEGORY, DRAFT_ID))).toBe(false);
      expect(await versionCount(DRAFT_ID)).toBe(rowsBefore);
      expect(rowsBefore).toBe(0);
    });

    it('refuses the bundled folder as a create does, with the location refusal as its reply', async () => {
      await mkdir(projectPrompts(), { recursive: true });
      await start();
      const before = everyLocation();

      const response = await lifecycle.validatePrompt(draft({ location: 'bundled' }));

      const refusal = resolveCallLocation({
        listing: configManager.getResourceLocations('prompts'),
        defaultRoot: configManager.getResolvedPromptsDirectory(),
        id: DRAFT_ID,
        requested: 'bundled',
        holds: (root, id) => new FileOperations({ logger, configManager }).holdsPrompt(root, id),
      });
      if (refusal.ok) throw new Error('the bundled folder was accepted as a write target');
      expect(response.isError).toBe(true);
      expect(textOf(response)).toBe(refusal.refusal);
      expect(textOf(response)).toContain('never a write target by name');
      expect(everyLocation()).toEqual(before);
      expect(await versionCount(DRAFT_ID)).toBe(0);
    });

    it('says the project folder would be created and would become the default, and creates nothing', async () => {
      await start();
      expect(existsSync(path.join(project, '.claude-prompts'))).toBe(false);
      expect(configManager.getResolvedPromptsDirectory()).toBe(profilePrompts());
      const before = everyLocation();

      const response = await lifecycle.validatePrompt(draft({ location: 'project' }));

      expect(response.isError).toBe(false);
      expect(firstLine(response)).toBe(
        `"${DRAFT_ID}" would be created at ${projectPrompts()}; the folder ${projectPrompts()} ` +
          `does not exist yet and would be created, and from then on a write from this project ` +
          `that names no location would land in the project folder.`
      );
      expect(textOf(response)).not.toContain('is created');
      expect(existsSync(path.join(project, '.claude-prompts'))).toBe(false);
      expect(configManager.getResolvedPromptsDirectory()).toBe(profilePrompts());
      expect(everyLocation()).toEqual(before);
      expect(await versionCount(DRAFT_ID)).toBe(0);
    });

    it('answers a validate that names no location exactly as it did before location existed', async () => {
      await mkdir(projectPrompts(), { recursive: true });
      await start();

      const response = await lifecycle.validatePrompt(draft());

      expect(response.isError).toBe(false);
      expect(response.content).toEqual([{ type: 'text', text: HEAD_REPLY.text }]);
      expect(response.structuredContent).toEqual(HEAD_REPLY.structured);
    });
  });
});
