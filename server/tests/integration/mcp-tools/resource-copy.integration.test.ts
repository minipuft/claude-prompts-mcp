// @lifecycle canonical - A prompt copy places the whole prompt in the location the call names, or writes nothing.
/**
 * `resource_manager(resource_type:"prompt", action:"copy", id, location, from_location?)` places a
 * copy of a prompt's whole folder in the location `location` names, read from `from_location` or
 * from the location serving the id. The reply leads with the forecast an update that copies leads
 * with, carries the receipt, and ends with the `saved:` line; one version row and one change-log
 * row record the copy.
 * Every refusal writes nothing, and a failure part-way through the copy leaves nothing behind.
 *
 * Driven through the real `ConfigLoader` and `PathResolver` (project discovery on), the real prompt
 * loader over every root, the real `FileOperations`, the real copy transaction, and a real
 * `VersionHistoryService` over SQLite. Gate, framework and category copy are covered in
 * `resource-copy-types.integration.test.ts`.
 *
 * Classification: Integration (real resolver, real loader, real files, real SQLite).
 */

import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { ConfigLoader } from '../../../src/infra/config/index.js';
import { SqliteEngine } from '../../../src/infra/database/index.js';
import { ResourceChangeTracker } from '../../../src/infra/observability/tracking/resource-change-tracker.js';
import { createResourceManagerRouter } from '../../../src/mcp/tools/resource-manager/core/router.js';
import { ComparisonEngine } from '../../../src/mcp/tools/resource-manager/prompt/analysis/comparison-engine.js';
import { GateAnalyzer } from '../../../src/mcp/tools/resource-manager/prompt/analysis/gate-analyzer.js';
import { ObjectDiffGenerator } from '../../../src/mcp/tools/resource-manager/prompt/analysis/object-diff-generator.js';
import { PromptAnalyzer } from '../../../src/mcp/tools/resource-manager/prompt/analysis/prompt-analyzer.js';
import { FileOperations } from '../../../src/mcp/tools/resource-manager/prompt/operations/file-operations.js';
import { createPromptResourceHandler } from '../../../src/mcp/tools/resource-manager/prompt/prompt-resource-handler.js';
import { PromptCopyProcessor } from '../../../src/mcp/tools/resource-manager/prompt/services/prompt-copy-processor.js';
import { PromptDiscoveryProcessor } from '../../../src/mcp/tools/resource-manager/prompt/services/prompt-discovery-processor.js';
import { PromptAssetManager } from '../../../src/modules/prompts/index.js';
import { reloadPromptData } from '../../../src/modules/prompts/prompt-refresh-service.js';
import { ConversationStore } from '../../../src/modules/text-refs/conversation.js';
import { TextReferenceStore } from '../../../src/modules/text-refs/index.js';
import { VersionHistoryService } from '../../../src/modules/versioning/version-history-service.js';
import { PathResolver } from '../../../src/runtime/paths.js';
import { createResourceFileLocator } from '../../../src/runtime/resource-roots.js';
import { setResourceChangeLog } from '../../../src/shared/core/resource-change-log.js';
import { withResourceLocations } from '../../helpers/resource-locations.js';
import { testScratchPath } from '../../helpers/scratch-path.js';

import type { ConvertedPrompt } from '../../../src/engine/execution/types.js';
import type { ResourceManagerInput } from '../../../src/mcp/tools/resource-manager/core/types.js';
import type { PromptResourceContext } from '../../../src/mcp/tools/resource-manager/prompt/core/context.js';
import type { ConfigManager, Logger, ToolResponse } from '../../../src/shared/types/index.js';
import type { ResourceLocationScope } from '../../helpers/resource-locations.js';

const logger: Logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

const PROMPT_ID = 'shared_prompt';
const CATEGORY = 'shelf';

const textOf = (response: ToolResponse): string =>
  response.content.map((block) => block.text).join('\n');
const firstLine = (response: ToolResponse): string => textOf(response).split('\n')[0] ?? '';
const lastLine = (response: ToolResponse): string =>
  textOf(response).trimEnd().split('\n').at(-1) ?? '';

/** Every file under `dir`, relative and sorted, each with the sha256 of its bytes; `{}` when absent. */
function hashedTree(dir: string): Record<string, string> {
  if (!existsSync(dir)) return {};
  return Object.fromEntries(
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => path.join(entry.parentPath, entry.name))
      .sort()
      .map((file) => [
        path.relative(dir, file),
        createHash('sha256').update(readFileSync(file)).digest('hex'),
      ])
  );
}

/**
 * A directory prompt with every kind of file a copy must carry: `prompt.yaml`, both message files,
 * a script tool under `tools/`, and files no loader reads (a note and raw bytes).
 */
async function writePromptAt(promptsRoot: string, marker: string): Promise<string> {
  const dir = path.join(promptsRoot, CATEGORY, PROMPT_ID);
  await mkdir(path.join(dir, 'tools', 'helper'), { recursive: true });
  await mkdir(path.join(dir, 'notes'), { recursive: true });
  await writeFile(
    path.join(dir, 'prompt.yaml'),
    [
      `id: ${PROMPT_ID}`,
      'name: Shared Prompt',
      `category: ${CATEGORY}`,
      `description: the ${marker} description`,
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
    'id: helper\nname: Helper\ndescription: helps\nscript: script.py\nruntime: python\ntimeout: 30000\nenabled: true\n'
  );
  await writeFile(path.join(dir, 'tools', 'helper', 'script.py'), 'print("hi")\n');
  await writeFile(path.join(dir, 'notes', 'readme.txt'), `${marker} notes\n`);
  await writeFile(path.join(dir, 'notes', 'blob.bin'), Buffer.from([0, 255, 13, 10, 7, 128]));
  return dir;
}

describe('a prompt copy places the whole prompt in the location the call names', () => {
  let scratch: string;
  let project: string;
  let workspace: string;
  let packageRoot: string;
  let locations: ResourceLocationScope;
  let configManager: ConfigManager;
  let db: SqliteEngine;
  let versions: VersionHistoryService;
  let convertedPrompts: ConvertedPrompt[];
  let context: PromptResourceContext;
  let copier: PromptCopyProcessor;
  let tracker: ResourceChangeTracker;

  const projectPrompts = (): string =>
    path.join(project, '.claude-prompts', 'resources', 'prompts');
  const profilePrompts = (): string => path.join(workspace, 'resources', 'prompts');
  const bundledPrompts = (): string => path.join(packageRoot, 'resources', 'prompts');
  const promptDirUnder = (root: string): string => path.join(root, CATEGORY, PROMPT_ID);

  /** Every location's files with their hashes, so a refused call is shown to have written nothing. */
  const everyLocation = (): Record<string, Record<string, string>> => ({
    project: hashedTree(projectPrompts()),
    profile: hashedTree(profilePrompts()),
    bundled: hashedTree(bundledPrompts()),
  });

  async function reload(): Promise<void> {
    const promptManager = new PromptAssetManager(
      logger,
      new TextReferenceStore(logger),
      new ConversationStore(logger),
      configManager
    );
    convertedPrompts = (await reloadPromptData({ configManager, promptManager })).convertedPrompts;
    context.dependencies.quarantine = promptManager.getQuarantine();
  }

  /** Start the server pieces over the tree as it is now; call after the fixtures are written. */
  async function start(): Promise<void> {
    locations = withResourceLocations({ workspace, projectDir: project });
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
    tracker = new ResourceChangeTracker(logger, {
      dbPath: path.join(scratch, 'runtime-state', 'state.db'),
    });
    await tracker.initialize();
    setResourceChangeLog(tracker);

    const dependencies = { logger, configManager, onRefresh: reload, onRestart: async () => {} };
    context = {
      dependencies,
      promptAnalyzer: new PromptAnalyzer(),
      gateAnalyzer: new GateAnalyzer(dependencies as never),
      fileOperations: new FileOperations({ logger, configManager }),
      getData: () => ({ convertedPrompts }),
      versionHistoryService: versions,
      textDiffService: new ObjectDiffGenerator(),
      comparisonEngine: new ComparisonEngine(logger),
    } as unknown as PromptResourceContext;
    copier = new PromptCopyProcessor(context);
    await reload();
  }

  const copy = (fields: Record<string, unknown>): Promise<ToolResponse> =>
    copier.copyPrompt({ action: 'copy', id: PROMPT_ID, ...fields } as never);

  const historyOf = async (): Promise<Array<{ description?: string }>> =>
    ((await versions.loadHistory('prompt', PROMPT_ID))?.versions ?? []) as Array<{
      description?: string;
    }>;

  /** The change log's rows, read back from the store. It is written unawaited, so it gets time to land. */
  const changeRows = async (): Promise<Array<Record<string, unknown>>> => {
    await new Promise((resolve) => setTimeout(resolve, 60));
    return (await tracker.getChanges()) as unknown as Array<Record<string, unknown>>;
  };

  beforeEach(async () => {
    scratch = testScratchPath('resource-copy');
    project = path.join(scratch, 'project');
    workspace = path.join(scratch, 'profile');
    packageRoot = path.join(scratch, 'package');
    await mkdir(projectPrompts(), { recursive: true });
    await mkdir(profilePrompts(), { recursive: true });
    await mkdir(bundledPrompts(), { recursive: true });
    await writePromptAt(bundledPrompts(), 'BUNDLED');
  });

  afterEach(async () => {
    setResourceChangeLog(undefined);
    locations.cleanup();
    await db.shutdown();
    await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
  });

  it('copies a bundled prompt to the profile byte for byte, leaving the source unchanged', async () => {
    await start();
    const source = promptDirUnder(bundledPrompts());
    const sourceBefore = hashedTree(source);

    const response = await copy({ location: 'profile' });

    expect(response.isError).toBe(false);
    const copied = promptDirUnder(profilePrompts());
    expect(hashedTree(copied)).toEqual(sourceBefore);
    expect(Object.keys(sourceBefore)).toEqual(
      expect.arrayContaining([
        path.join('tools', 'helper', 'script.py'),
        path.join('notes', 'blob.bin'),
      ])
    );
    expect(hashedTree(source)).toEqual(sourceBefore);
    // The project ranks above the profile and holds nothing, so the profile copy is served.
    expect(firstLine(response)).toBe(
      `"${PROMPT_ID}" is copied from ${bundledPrompts()} into ${profilePrompts()}. ` +
        `The new copy at ${profilePrompts()} is what is served from then on.`
    );
    expect(convertedPrompts.find((prompt) => prompt.id === PROMPT_ID)?.sourceRoot).toBe(
      profilePrompts()
    );
  });

  it('refuses the same copy sent twice, and the second leaves the destination unchanged', async () => {
    await start();
    expect((await copy({ location: 'profile' })).isError).toBe(false);
    const before = everyLocation();
    const rowsBefore = (await historyOf()).length;

    const second = await copy({ location: 'profile' });

    expect(second.isError).toBe(true);
    expect(textOf(second)).toBe(
      `Prompt "${PROMPT_ID}" was not copied: ${profilePrompts()} already holds "${PROMPT_ID}". ` +
        `To change that copy, send action:"update" with location:"profile". Nothing was written.`
    );
    expect(everyLocation()).toEqual(before);
    expect((await historyOf()).length).toBe(rowsBefore);
  });

  it('copies to the project, after which inspect shows the project holding and serving it', async () => {
    await start();

    const response = await copy({ location: 'project' });

    expect(response.isError).toBe(false);
    const inspected = await new PromptDiscoveryProcessor(context).inspectPrompt({
      action: 'inspect',
      id: PROMPT_ID,
    } as never);
    const structured = inspected.structuredContent as {
      locations: Array<{ kind: string; holdsResource: boolean }>;
      write_forecast: { editsInPlace: boolean; root: string };
    };
    expect(structured.locations.find((view) => view.kind === 'project')?.holdsResource).toBe(true);
    expect(structured.write_forecast).toMatchObject({ editsInPlace: true, root: projectPrompts() });
    expect(convertedPrompts.find((prompt) => prompt.id === PROMPT_ID)?.sourceRoot).toBe(
      projectPrompts()
    );
  });

  it("copies the project's prompt to the profile and says the project's copy is still served", async () => {
    await writePromptAt(projectPrompts(), 'PROJECT');
    await start();

    const response = await copy({ location: 'profile' });

    expect(response.isError).toBe(false);
    expect(firstLine(response)).toBe(
      `"${PROMPT_ID}" is copied from ${projectPrompts()} into ${profilePrompts()}. ` +
        `The write lands, but this project keeps serving the copy at ${projectPrompts()}, ` +
        `which ranks above ${profilePrompts()}.`
    );
    expect(hashedTree(promptDirUnder(profilePrompts()))).toEqual(
      hashedTree(promptDirUnder(projectPrompts()))
    );
    expect(convertedPrompts.find((prompt) => prompt.id === PROMPT_ID)?.sourceRoot).toBe(
      projectPrompts()
    );
  });

  it('copies from the location from_location names when another location serves the id', async () => {
    await writePromptAt(projectPrompts(), 'PROJECT');
    await start();

    const response = await copy({ location: 'profile', from_location: 'bundled' });

    expect(response.isError).toBe(false);
    expect(hashedTree(promptDirUnder(profilePrompts()))).toEqual(
      hashedTree(promptDirUnder(bundledPrompts()))
    );
  });

  it.each([
    [
      'from_location names a location that does not hold the id',
      { location: 'project', from_location: 'profile' },
      `Prompt "${PROMPT_ID}" was not copied: PROFILE does not hold "${PROMPT_ID}". Nothing was written.\n` +
        `The locations that hold "${PROMPT_ID}":\n- bundled (BUNDLED)`,
    ],
    [
      'from_location equals location',
      { location: 'profile', from_location: 'profile' },
      `Prompt "${PROMPT_ID}" was not copied: from_location and location both name PROFILE; a ` +
        `copy needs two different locations. Nothing was written.`,
    ],
    [
      'from_location is no listed location',
      { location: 'profile', from_location: '/nowhere/at/all' },
      `Prompt "${PROMPT_ID}" was not copied: "/nowhere/at/all" is not a location this server ` +
        `serves this type from. Nothing was written.\n` +
        `The locations that hold "${PROMPT_ID}":\n- bundled (BUNDLED)`,
    ],
  ])('refuses a copy whose %s, writing nothing', async (_case, fields, expected) => {
    await start();
    const before = everyLocation();

    const response = await copy(fields);

    expect(response.isError).toBe(true);
    expect(textOf(response)).toBe(
      expected.replaceAll('PROFILE', profilePrompts()).replaceAll('BUNDLED', bundledPrompts())
    );
    expect(everyLocation()).toEqual(before);
    expect(await historyOf()).toEqual([]);
  });

  it('refuses a copy that names no location, listing the locations it may name', async () => {
    await start();
    const before = everyLocation();

    const response = await copy({});

    expect(response.isError).toBe(true);
    expect(textOf(response)).toBe(
      `Prompt "${PROMPT_ID}" was not copied: a copy names its destination in 'location'. ` +
        `Nothing was written.\nThe locations you may name:\n` +
        `- project (${projectPrompts()}) (default): does not hold "${PROMPT_ID}"\n` +
        `- profile (${profilePrompts()}): does not hold "${PROMPT_ID}"`
    );
    expect(everyLocation()).toEqual(before);
  });

  it.each([
    ['an unlisted folder', '/nowhere/at/all', 'that folder is not one of the locations'],
    ['the package folder, which is not the default', 'bundled', "server's own resources folder"],
  ])('refuses a copy whose location is %s, writing nothing', async (_case, location, reason) => {
    await start();
    const before = everyLocation();

    const response = await copy({ location });

    expect(response.isError).toBe(true);
    expect(textOf(response)).toContain(`Cannot write to location "${location}"`);
    expect(textOf(response)).toContain(reason);
    expect(everyLocation()).toEqual(before);
  });

  it('refuses a destination holding a file the loader refused for the id', async () => {
    await mkdir(promptDirUnder(profilePrompts()), { recursive: true });
    await writeFile(
      path.join(promptDirUnder(profilePrompts()), 'prompt.yaml'),
      `id: ${PROMPT_ID}\nname: [unclosed\n`
    );
    await start();
    const before = everyLocation();

    const response = await copy({ location: 'profile' });

    expect(response.isError).toBe(true);
    expect(textOf(response)).toBe(
      `Prompt "${PROMPT_ID}" was not copied: ${profilePrompts()} holds a file for "${PROMPT_ID}" ` +
        `that the server refused to load. Repair or remove that file first, then copy again. ` +
        `Nothing was written.`
    );
    expect(everyLocation()).toEqual(before);
  });

  it('records one version row and replies with the receipt and the saved line', async () => {
    await start();

    const response = await copy({ location: 'profile' });

    const history = await historyOf();
    expect(history).toHaveLength(1);
    expect(history[0]?.description).toBe(
      `Copied via resource_manager from ${bundledPrompts()} (location: profile, ${profilePrompts()})`
    );
    const savedPath = path.join(promptDirUnder(profilePrompts()), 'prompt.yaml');
    expect(lastLine(response)).toBe(`saved: ${savedPath}`);
    expect(response.structuredContent).toMatchObject({
      action: 'copy',
      from: bundledPrompts(),
      to: profilePrompts(),
      served_from: profilePrompts(),
      saved: savedPath,
      mutated: true,
      receipt: {
        resource_type: 'prompt',
        action: 'copy',
        id: PROMPT_ID,
        resource_root: profilePrompts(),
        refresh_status: 'loaded',
        loaded_after_refresh: true,
        current_version: 1,
      },
    });
    expect(textOf(response)).toContain('📍 **Write Receipt**');
    expect(textOf(response)).toContain('📜 **Version 1** saved');
    expect(textOf(response)).toContain(`✅ **Prompt Copied**: Shared Prompt (${PROMPT_ID})`);
  });

  it('says the copy was placed and the history is unchanged when its content is the newest version', async () => {
    await start();
    expect((await copy({ location: 'profile' })).isError).toBe(false);

    const response = await copy({ location: 'project' });

    expect(response.isError).toBe(false);
    expect(existsSync(promptDirUnder(projectPrompts()))).toBe(true);
    expect(await historyOf()).toHaveLength(1);
    expect(textOf(response)).toContain(
      '📜 The copy was placed; its content is what version 1 already holds, so the version ' +
        'history is unchanged (use `action:"history"` to view)'
    );
    expect(textOf(response)).not.toContain('No change to record');
  });

  it('writes one change-log row naming the source and the destination, and none when refused', async () => {
    await start();
    expect((await copy({ location: 'bundled' })).isError).toBe(true);
    expect(await changeRows()).toEqual([]);

    expect((await copy({ location: 'profile' })).isError).toBe(false);
    const rows = await changeRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      source: 'mcp-tool',
      operation: 'added',
      resourceType: 'prompt',
      resourceId: PROMPT_ID,
      filePath: path.join(promptDirUnder(profilePrompts()), 'prompt.yaml'),
      reason: `Copied via resource_manager from ${bundledPrompts()} (location: profile, ${profilePrompts()})`,
    });

    expect((await copy({ location: 'profile' })).isError).toBe(true);
    expect(await changeRows()).toEqual(rows);
  });

  const runsAsRoot = typeof process.getuid === 'function' && process.getuid() === 0;
  (runsAsRoot ? it.skip : it)(
    'leaves no folder for the id at the destination when the copy fails part-way',
    async () => {
      await start();
      // Read only after the copy starts: the loader already served the prompt, and an unreadable
      // file it never reads fails the copy's own read of the subtree.
      const unreadable = path.join(promptDirUnder(bundledPrompts()), 'notes', 'readme.txt');
      await chmod(unreadable, 0o000);
      try {
        await expect(copy({ location: 'profile' })).rejects.toThrow(/rolled back/);
      } finally {
        await chmod(unreadable, 0o644);
      }

      expect(existsSync(promptDirUnder(profilePrompts()))).toBe(false);
      expect(existsSync(path.join(profilePrompts(), CATEGORY))).toBe(false);
      expect(await historyOf()).toEqual([]);
    }
  );

  it('dispatches a copy through the router to the prompt handler', async () => {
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
    const router = createResourceManagerRouter({
      logger,
      promptResourceHandler: handler,
      gateManager: { handleAction: jest.fn() } as never,
      frameworkManager: { handleAction: jest.fn() } as never,
      categoryManager: { handleAction: jest.fn() } as never,
    });

    const response = await router.handleAction(
      {
        resource_type: 'prompt',
        action: 'copy',
        id: PROMPT_ID,
        location: 'profile',
      } as ResourceManagerInput,
      {}
    );

    expect(response.isError).toBe(false);
    expect(lastLine(response)).toBe(
      `saved: ${path.join(promptDirUnder(profilePrompts()), 'prompt.yaml')}`
    );
    // The handler logs creates, updates and deletes itself; a copy is logged where it is made.
    expect(await changeRows()).toHaveLength(1);
  });
});
