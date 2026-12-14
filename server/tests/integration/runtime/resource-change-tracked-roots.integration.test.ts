/**
 * The change tracker records every operator-owned root — primary and overlays — one file per id.
 *
 * WHY THIS TEST EXISTS
 * Hot reload came to watch bundled, primary and overlay roots while the tracker still recorded the
 * primary alone, so an overlay edit changed what the server serves and left no `resource_changes`
 * row. Spanning roots has a consequence the tracker's storage makes sharp: its hash cache is keyed
 * `type/id`, and the overlay contract lets an id live in two roots. Recording both copies would
 * make every comparison alternate between them. So the rule is the loaders' own — the
 * highest-precedence copy is the one tracked — and it must hold in all three places the tracker
 * reads the disk: the baseline walk, the per-file watcher handler, and the reconciliation sweep a
 * late-created folder triggers. The bundled tree stays out (`trackedResourceRoots` records why).
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { createGateManager } from '../../../src/engine/gates/gate-manager.js';
import { ConfigLoader as RealConfigLoader } from '../../../src/infra/config/index.js';
import { SqliteEngine } from '../../../src/infra/database/index.js';
import { createResourceChangeTracker } from '../../../src/infra/observability/tracking/index.js';
import { GateToolHandler } from '../../../src/mcp/tools/gate-manager/core/manager.js';
import { createPromptResourceHandler } from '../../../src/mcp/tools/resource-manager/prompt/prompt-resource-handler.js';
import { PromptAssetManager } from '../../../src/modules/prompts/index.js';
import { reloadPromptData } from '../../../src/modules/prompts/prompt-refresh-service.js';
import { ConversationStore } from '../../../src/modules/text-refs/conversation.js';
import { TextReferenceStore } from '../../../src/modules/text-refs/index.js';
import { PathResolver } from '../../../src/runtime/paths.js';
import {
  buildResourceChangeTrackerAuxiliaryReloadConfig,
  compareResourceBaseline,
  initializeResourceChangeTracker,
  trackedResourceRoots,
} from '../../../src/runtime/resource-change-tracking.js';
import {
  createLoaderRootsSource,
  createResourceFileLocator,
  resolveResourceRoots,
} from '../../../src/runtime/resource-roots.js';
import { withResourceLocations } from '../../helpers/resource-locations.js';
import { testScratchPath } from '../../helpers/scratch-path.js';

import type { ConfigLoader } from '../../../src/infra/config/index.js';
import type { ResourceChangeTracker } from '../../../src/infra/observability/tracking/index.js';
import type { AuxiliaryReloadConfig } from '../../../src/modules/hot-reload/hot-reload-observer.js';
import type { DiskEditVersioning } from '../../../src/runtime/disk-edit-versioning.js';
import type {
  ConfigManager,
  FileChangeOperation,
  Logger,
  ToolResponse,
} from '../../../src/shared/types/index.js';
import type { ResourceLocationScope } from '../../helpers/resource-locations.js';

const logger: Logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
};

const TEST_DIR = testScratchPath('tracked-roots');
const PACKAGE_ROOT = path.join(TEST_DIR, 'package');
const WORKSPACE = path.join(TEST_DIR, 'workspace');
const PRIMARY = path.join(WORKSPACE, 'resources', 'prompts');
/** A `paths.resources` entry: the overlay is its `prompts/` folder. */
const LIBRARY = path.join(TEST_DIR, 'library');
const OVERLAY = path.join(LIBRARY, 'prompts');
const GATES = path.join(WORKSPACE, 'resources', 'gates');
const BUNDLED = path.join(PACKAGE_ROOT, 'resources', 'prompts');
const DB_PATH = path.join(TEST_DIR, 'runtime-state', 'state.db');

/** A resolver whose `paths.resources` lists `LIBRARY` ahead of the bundle. */
function resolverWithLibrary(
  options: Partial<ConstructorParameters<typeof PathResolver>[0]> = {}
): PathResolver {
  const resolver = new PathResolver({ cli: {}, packageRoot: PACKAGE_ROOT, ...options });
  resolver.readResourceLocationsFrom(() => ({ resources: [LIBRARY, 'bundled'] }));
  return resolver;
}

/**
 * This file pins WHICH change is logged under which id; what a disk edit records in
 * `version_history` is `disk-edit-versioning.integration.test.ts`. A recorder that records nothing
 * keeps the two questions apart.
 */
const NO_VERSIONS: DiskEditVersioning = {
  record: () => Promise.resolve({ kind: 'unchanged' }),
  rememberLoadedCategories: () => {},
};

const configManager = {
  getResolvedPromptsDirectory: () => PRIMARY,
  getGatesDirectory: () => GATES,
} as unknown as ConfigLoader;

async function writePrompt(root: string, relativeDir: string, body: string): Promise<string> {
  const dir = path.join(root, relativeDir);
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, 'prompt.yaml');
  await writeFile(
    file,
    [`id: ${path.basename(dir)}`, `name: ${body}`, `userMessageTemplate: "${body}"`, ''].join('\n'),
    'utf-8'
  );
  return file;
}

describe('the change tracker spans operator roots, one file per id', () => {
  let dbManager: SqliteEngine;
  let tracker: ResourceChangeTracker;
  let registration: AuxiliaryReloadConfig;
  let locations: ResourceLocationScope;

  beforeAll(async () => {
    await mkdir(BUNDLED, { recursive: true });
    await mkdir(GATES, { recursive: true });
    locations = withResourceLocations({ workspace: WORKSPACE });
    dbManager = await SqliteEngine.getInstance(logger, { dbPath: DB_PATH });
    await dbManager.initialize();
    tracker = await initializeResourceChangeTracker(logger, DB_PATH, () => rootsNow());
    const built = buildResourceChangeTrackerAuxiliaryReloadConfig(
      logger,
      configManager,
      resolverWithLibrary(),
      NO_VERSIONS
    );
    if (built === undefined) throw new Error('tracker registration was not built');
    registration = built;
  });

  afterAll(async () => {
    locations.cleanup();
    await dbManager.shutdown();
    await rm(TEST_DIR, { recursive: true, force: true, maxRetries: 5 });
  });

  beforeEach(async () => {
    await rm(PRIMARY, { recursive: true, force: true });
    await rm(OVERLAY, { recursive: true, force: true });
    await mkdir(PRIMARY, { recursive: true });
    // Empty the cache and the log for every case: sweeping against nothing present removes every
    // cached key, and the rows that sweep wrote are cleared with the rest.
    await tracker.sweepRemovals([]);
    dbManager.run(`DELETE FROM resource_changes`);
  });

  const roots = () => trackedResourceRoots(configManager, resolverWithLibrary());
  /** The roots the tracker was given; a case that builds its own install points this at them. */
  let rootsNow = roots;

  /** Every `resource_changes` row for one id, oldest first. */
  const rowsFor = (resourceId: string): Array<{ operation: string; file_path: string }> =>
    dbManager.query<{ operation: string; file_path: string }>(
      `SELECT operation, file_path FROM resource_changes WHERE resource_id = ? ORDER BY id ASC`,
      [resourceId]
    );

  const fileEvent = (file: string, changeType: FileChangeOperation) =>
    registration.handler({
      type: 'prompt_changed',
      reason: 'test',
      affectedFiles: [file],
      changeType,
      timestamp: Date.now(),
      requiresFullReload: false,
    });

  it('watches the primary and the overlay, whether or not the overlay exists, and never the bundled tree', () => {
    expect(roots().prompt).toEqual([PRIMARY, OVERLAY]);
    expect(registration.directories).toEqual(expect.arrayContaining([OVERLAY, PRIMARY, GATES]));
    expect(registration.directories).not.toContain(BUNDLED);
  });

  it('tracks the serving copy of a duplicated id, so repeated baselines stay quiet', async () => {
    const primaryFile = await writePrompt(PRIMARY, 'general/dup', 'PRIMARY-COPY');
    await writePrompt(OVERLAY, 'general/dup', 'OVERLAY-COPY');
    await writePrompt(OVERLAY, 'general/solo', 'OVERLAY-ONLY');

    const first = await compareResourceBaseline(tracker, roots(), logger);
    const second = await compareResourceBaseline(tracker, roots(), logger);

    expect(first.added).toBe(2);
    expect(rowsFor('dup')).toEqual([{ operation: 'added', file_path: primaryFile }]);
    expect(rowsFor('solo').map((row) => row.operation)).toEqual(['added']);
    // Two copies, two runs, and no alternation between them.
    expect(second).toEqual({ added: 0, modified: 0, removed: 0, refused: 0 });

    // Positive control for that silence: an edit to the serving copy IS a change.
    await writePrompt(PRIMARY, 'general/dup', 'PRIMARY-COPY-EDITED');
    const third = await compareResourceBaseline(tracker, roots(), logger);
    expect(third.modified).toBe(1);
  });

  it('logs a served change from a file event, and ignores an edit to a shadowed copy', async () => {
    const primaryFile = await writePrompt(PRIMARY, 'general/dup', 'PRIMARY-COPY');
    const overlayFile = await writePrompt(OVERLAY, 'general/dup', 'OVERLAY-COPY');
    await compareResourceBaseline(tracker, roots(), logger);

    // Shadowed: the primary serves, so the overlay copy's edit changes nothing served.
    await writePrompt(OVERLAY, 'general/dup', 'OVERLAY-COPY-EDITED');
    await fileEvent(overlayFile, 'modified');
    expect(rowsFor('dup').map((row) => row.operation)).toEqual(['added']);

    // Removing the serving copy hands the id to the overlay: a content change, not a removal.
    await rm(path.dirname(primaryFile), { recursive: true });
    await fileEvent(primaryFile, 'removed');
    expect(rowsFor('dup').slice(1)).toEqual([{ operation: 'modified', file_path: overlayFile }]);

    // A nested step is keyed as the walk keys it, not by its folder name alone.
    const stepFile = await writePrompt(PRIMARY, 'examples/chain/step_one', 'STEP');
    await fileEvent(stepFile, 'added');
    expect(rowsFor('chain/step_one').map((row) => row.operation)).toEqual(['added']);
    expect(rowsFor('step_one')).toEqual([]);
  });

  it('reads a file event by the walk rules at the prompts root and below it', async () => {
    // Each skipped path has a twin differing in the one name the rule keys on: `tools` is a
    // category at the root and reserved inside one; `backup` is excluded, `backups` is served.
    const cases: Array<[string, string, boolean]> = [
      ['tools/root_tools_leaf', 'root_tools_leaf', true],
      ['general/tools/nested_tools_leaf', 'nested_tools_leaf', false],
      ['backups/kept_copy', 'kept_copy', true],
      ['backup/old_copy', 'old_copy', false],
    ];
    for (const [relativeDir, id, logged] of cases) {
      await fileEvent(await writePrompt(PRIMARY, relativeDir, id), 'added');
      expect([id, rowsFor(id).map((row) => row.operation)]).toEqual([id, logged ? ['added'] : []]);
    }
  });

  it('judges which copy serves by the roots as they are now, after a project .claude-prompts/ appears', async () => {
    const projectDir = path.join(TEST_DIR, 'project');
    const projectPrompts = path.join(projectDir, '.claude-prompts', 'resources', 'prompts');
    const resolver = resolverWithLibrary({
      projectDiscovery: true,
      projectLaunch: { env: { CLAUDE_PROJECT_DIR: projectDir }, cwd: TEST_DIR },
    });
    // Read through the resolver on every call, as the server's config loader does.
    const moving = {
      getResolvedPromptsDirectory: () => resolver.getPromptsPath(),
      getGatesDirectory: () => resolver.getGatesPath(),
    } as unknown as ConfigLoader;
    const built = buildResourceChangeTrackerAuxiliaryReloadConfig(
      logger,
      moving,
      resolver,
      NO_VERSIONS
    );
    if (built === undefined) throw new Error('tracker registration was not built');

    try {
      await writePrompt(PRIMARY, 'general/dup', 'WORKSPACE-COPY');
      // Registered before the project directory exists: the project's folder is a root that does
      // not exist yet, and it already outranks the workspace write root (project first, earlier wins).
      expect(trackedResourceRoots(moving, resolver).prompt).toEqual([
        projectPrompts,
        PRIMARY,
        OVERLAY,
      ]);
      await compareResourceBaseline(tracker, trackedResourceRoots(moving, resolver), logger);

      // The directory appears holding its own copy of the id; its rank is unchanged, but it now
      // holds a copy, so it serves.
      const projectFile = await writePrompt(projectPrompts, 'general/dup', 'PROJECT-COPY');
      expect(trackedResourceRoots(moving, resolver).prompt).toEqual([
        projectPrompts,
        PRIMARY,
        OVERLAY,
      ]);
      await built.handler({
        type: 'prompt_changed',
        reason: 'test',
        affectedFiles: [projectFile],
        changeType: 'added',
        timestamp: Date.now(),
        requiresFullReload: false,
      });

      // Served now, so the id's content changed. Under the order held at registration the project
      // copy ranked below the workspace's and the event was dropped as shadowed.
      expect(rowsFor('dup').slice(1)).toEqual([{ operation: 'modified', file_path: projectFile }]);
    } finally {
      await rm(projectDir, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it('reconciles a removal that no file event reported', async () => {
    const soloFile = await writePrompt(OVERLAY, 'general/solo', 'OVERLAY-ONLY');
    await writePrompt(PRIMARY, 'general/kept', 'KEPT');
    await compareResourceBaseline(tracker, roots(), logger);

    await rm(path.dirname(soloFile), { recursive: true });
    await registration.reconcile(OVERLAY);

    expect(rowsFor('solo').map((row) => row.operation)).toEqual(['added', 'removed']);
    // The control: an id still on disk is not swept.
    expect(rowsFor('kept').map((row) => row.operation)).toEqual(['added']);
  });

  /**
   * The cache the next start compares against holds the hash of the file that SERVES an id, while a
   * `resource_manager` row names the copy the call wrote or removed. Those differ when another
   * location outranks the written copy, and when a delete leaves another copy. Each case makes the
   * call through the type's real handler over a project folder, a profile and a package folder,
   * then starts again: a new tracker over the same database, and its baseline walk.
   */
  describe.each(['prompt', 'gate'] as const)('a %s change resource_manager made', (type) => {
    const INSTALL = path.join(TEST_DIR, 'install');
    const projectDir = path.join(INSTALL, 'project');
    const profileDir = path.join(INSTALL, 'profile');
    const folder = type === 'prompt' ? 'prompts' : 'gates';
    const projectCopies = path.join(projectDir, '.claude-prompts', 'resources', folder);
    const profileCopies = path.join(profileDir, 'resources', folder);
    const ID = 'twice_held';
    let installLocations: ResourceLocationScope;
    let resolver: PathResolver;
    let loader: RealConfigLoader;
    let call: (args: Record<string, unknown>) => Promise<ToolResponse>;

    /** A loadable copy of {@link ID} under `root`, in category `shelf` for a prompt. */
    async function plant(root: string, marker: string, category = 'shelf'): Promise<string> {
      const dir = type === 'prompt' ? path.join(root, category, ID) : path.join(root, ID);
      await mkdir(dir, { recursive: true });
      const companion = type === 'prompt' ? 'user-message.md' : 'guidance.md';
      const pointer =
        type === 'prompt'
          ? `category: ${category}\nuserMessageTemplateFile: ${companion}\n`
          : `type: validation\nguidanceFile: ${companion}\n`;
      const entry = path.join(dir, `${type}.yaml`);
      await writeFile(entry, `id: ${ID}\nname: ${marker}\ndescription: ${marker}\n${pointer}`);
      await writeFile(path.join(dir, companion), `${marker} body\n`);
      return entry;
    }

    const trackedNow = () => trackedResourceRoots(loader, resolver);

    async function startHandler(): Promise<void> {
      if (type === 'gate') {
        const gateRoots = resolveResourceRoots(resolver, 'gates', resolver.getGatesPath());
        const handler = new GateToolHandler({
          logger,
          gateManager: await createGateManager(logger, {
            registryConfig: {
              loaderConfig: {
                ...(gateRoots.primary !== undefined ? { gatesDir: gateRoots.primary } : {}),
                additionalGatesDirs: gateRoots.lookupDirs,
                rootsSource: createLoaderRootsSource(resolver, 'gates'),
              },
            },
          }),
          configManager: loader as unknown as ConfigManager,
          onRefresh: async () => {},
          resourceFileLocator: createResourceFileLocator(resolver),
        });
        handler.setDatabasePort(dbManager);
        call = (args) => handler.handleAction({ id: ID, ...args } as never, {});
        return;
      }
      const reload = async (): Promise<void> => {
        const promptManager = new PromptAssetManager(
          logger,
          new TextReferenceStore(logger),
          new ConversationStore(logger),
          loader as unknown as ConfigManager
        );
        const data = await reloadPromptData({
          configManager: loader as unknown as ConfigManager,
          promptManager,
        });
        handler.updateData(data.promptsData, data.convertedPrompts, data.categories);
        handler.setQuarantine(promptManager.getQuarantine());
      };
      const handler = createPromptResourceHandler(
        logger,
        loader as unknown as ConfigManager,
        undefined,
        undefined,
        reload,
        async () => {}
      );
      handler.setDatabasePort(dbManager);
      await reload();
      call = (args) => handler.handleAction({ id: ID, ...args } as never, {});
    }

    /** Baseline the planted copies, so each is known before the call, then start the handler. */
    async function start(): Promise<void> {
      await compareResourceBaseline(tracker, trackedNow(), logger);
      await startHandler();
    }

    /** Start again: a tracker that knows only what the database holds, and its baseline walk. */
    async function restart(): Promise<Awaited<ReturnType<typeof compareResourceBaseline>>> {
      // The tool's row is written unawaited, so it gets time to land before the server "stops".
      await new Promise((resolve) => setTimeout(resolve, 60));
      const next = createResourceChangeTracker(logger, { dbPath: DB_PATH });
      await next.initialize();
      return compareResourceBaseline(next, trackedNow(), logger);
    }

    const sourcesOf = (): string[] =>
      dbManager
        .query<{ source: string; operation: string }>(
          `SELECT source, operation FROM resource_changes WHERE resource_id = ? ORDER BY id ASC`,
          [ID]
        )
        .map((row) => `${row.source} ${row.operation}`);

    const NOTHING_EXTERNAL = { added: 0, modified: 0, removed: 0, refused: 0 };

    beforeEach(async () => {
      await rm(INSTALL, { recursive: true, force: true, maxRetries: 5 });
      await mkdir(projectCopies, { recursive: true });
      await mkdir(profileCopies, { recursive: true });
      installLocations = withResourceLocations({ workspace: profileDir, projectDir });
      resolver = new PathResolver({
        cli: {},
        packageRoot: path.join(INSTALL, 'package'),
        projectDiscovery: true,
        projectLaunch: { env: { CLAUDE_PROJECT_DIR: projectDir }, cwd: INSTALL },
      });
      loader = new RealConfigLoader(resolver.getConfigPath(), resolver);
      await loader.loadConfig();
      resolver.readResourceLocationsFrom(() => loader.getConfig().paths);
      rootsNow = trackedNow;
    });

    afterEach(() => {
      rootsNow = roots;
      installLocations.cleanup();
    });

    it('in a location another one outranks is not external at the next start', async () => {
      await plant(projectCopies, 'PROJECT');
      await plant(profileCopies, 'PROFILE');
      await start();

      const response = await call({
        action: 'update',
        location: 'profile',
        description: 'edited in the profile',
      });
      expect(response.isError).toBe(false);

      expect(await restart()).toEqual(NOTHING_EXTERNAL);
      expect(sourcesOf()).toEqual(['external added', 'mcp-tool modified']);
    });

    it('that deletes the serving copy and leaves another is not external at the next start', async () => {
      await plant(projectCopies, 'PROJECT');
      await plant(profileCopies, 'PROFILE');
      await start();

      const response = await call({ action: 'delete', location: 'project', confirm: true });
      expect(response.isError).toBe(false);

      expect(await restart()).toEqual(NOTHING_EXTERNAL);
      expect(sourcesOf()).toEqual(['external added', 'mcp-tool removed']);
    });

    it('that deletes an outranked copy is not external at the next start', async () => {
      await plant(projectCopies, 'PROJECT');
      await plant(profileCopies, 'PROFILE');
      await start();

      const response = await call({ action: 'delete', location: 'profile', confirm: true });
      expect(response.isError).toBe(false);

      expect(await restart()).toEqual(NOTHING_EXTERNAL);
      expect(sourcesOf()).toEqual(['external added', 'mcp-tool removed']);
    });

    it('that writes only the message or guidance file is not external at the next start', async () => {
      await plant(projectCopies, 'PROJECT');
      await start();

      const body = type === 'prompt' ? 'user_message_template' : 'guidance';
      const response = await call({ action: 'update', [body]: 'a new body' });
      expect(response.isError).toBe(false);

      expect(await restart()).toEqual(NOTHING_EXTERNAL);
    });

    it('leaves an edit made while the server was down external, the control for the cases above', async () => {
      const projectFile = await plant(projectCopies, 'PROJECT');
      await plant(profileCopies, 'PROFILE');
      await start();
      await call({ action: 'update', location: 'profile', description: 'edited in the profile' });
      await new Promise((resolve) => setTimeout(resolve, 60));
      await writeFile(projectFile, `${readFileSync(projectFile, 'utf8')}# edited by hand\n`);

      expect((await restart()).modified).toBe(1);
      expect(sourcesOf().at(-1)).toBe('external modified');
    });
  });
});
