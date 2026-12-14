// @lifecycle canonical - A preview says where the call would act and what would serve afterwards, and writes nothing.
/**
 * `resource_manager(action:"preview", preview_action:"update"|"delete"|"copy")` leads with what the
 * real call would do at the location it names (or at the default when it names none) and which copy
 * would be served afterwards, gives the real call's refusals, and changes nothing.
 *
 * "Changes nothing" is measured: every file and folder under the scratch install (project, profile
 * and package roots) is hashed, and the version history and the change log are read row by row,
 * before and after. Each such case then sends the REAL call and requires the same measurement to
 * differ, so an unchanged measurement after a preview is not a measurement that cannot change.
 * The preview's predicted server is compared with the one the real call reports.
 *
 * Driven through the real router, each type's real handler and loader over every root, the real
 * `ConfigLoader` and `PathResolver` (project discovery on), a real `VersionHistoryService` and the
 * real change tracker over one SQLite file.
 *
 * Classification: Integration (real router, real resolver, real loaders, real files, real SQLite).
 */

import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  getDefaultRuntimeLoader,
  resetDefaultRuntimeLoader,
} from '../../../src/engine/frameworks/definitions/runtime-framework-loader.js';
import { createFrameworkManager } from '../../../src/engine/frameworks/framework-manager.js';
import { createGateManager } from '../../../src/engine/gates/gate-manager.js';
import { ConfigLoader } from '../../../src/infra/config/index.js';
import { SqliteEngine } from '../../../src/infra/database/index.js';
import { ResourceChangeTracker } from '../../../src/infra/observability/tracking/resource-change-tracker.js';
import { CategoryToolHandler } from '../../../src/mcp/tools/category-manager/core/manager.js';
import { FrameworkToolHandler } from '../../../src/mcp/tools/framework-manager/core/manager.js';
import { GateToolHandler } from '../../../src/mcp/tools/gate-manager/core/manager.js';
import { createResourceManagerRouter } from '../../../src/mcp/tools/resource-manager/core/router.js';
import { createPromptResourceHandler } from '../../../src/mcp/tools/resource-manager/prompt/prompt-resource-handler.js';
import { PromptAssetManager } from '../../../src/modules/prompts/index.js';
import { reloadPromptData } from '../../../src/modules/prompts/prompt-refresh-service.js';
import { ConversationStore } from '../../../src/modules/text-refs/conversation.js';
import { TextReferenceStore } from '../../../src/modules/text-refs/index.js';
import { VersionHistoryService } from '../../../src/modules/versioning/version-history-service.js';
import { PathResolver } from '../../../src/runtime/paths.js';
import {
  createLoaderRootsSource,
  createResourceFileLocator,
  resolveResourceRoots,
} from '../../../src/runtime/resource-roots.js';
import { setResourceChangeLog } from '../../../src/shared/core/resource-change-log.js';
import { withResourceLocations } from '../../helpers/resource-locations.js';
import { testScratchPath } from '../../helpers/scratch-path.js';

import type { ResourceManagerInput } from '../../../src/mcp/tools/resource-manager/core/types.js';
import type { ConfigManager, Logger, ToolResponse } from '../../../src/shared/types/index.js';
import type { ResourceLocationScope } from '../../helpers/resource-locations.js';

const logger: Logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

const ID = 'foo';
const CATEGORY = 'shelf';

/** The package's own frameworks, which the framework registry refuses to start without (read only). */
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

async function writeFiles(dir: string, files: Record<string, string | Buffer>): Promise<void> {
  for (const [name, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await writeFile(path.join(dir, name), content);
  }
}

interface Env {
  configManager: ConfigManager;
  resolver: PathResolver;
  db: SqliteEngine;
}

type TypeName = 'prompt' | 'gate' | 'framework' | 'category';
type Handler = { handleAction: (args: never, extra: never) => Promise<ToolResponse> };

/** One type: where its copy of an id sits under a type folder, how to plant one, its handler. */
interface Rig {
  type: TypeName;
  label: string;
  typeDir: 'prompts' | 'gates' | 'frameworks';
  /** The entry a delete removes and a copy places. */
  entry: (root: string, id: string) => string;
  /** How many files a copy of the planted entry places. */
  files: number;
  plant: (root: string, id: string, marker: string) => Promise<void>;
  /** A file the loader refuses for the id; absent for a type with no quarantine. */
  plantRefused?: (root: string, id: string) => Promise<void>;
  /** The whole text of an unnamed delete's preview of the copy planted as `marker` under `root`. */
  unnamedPreview: (root: string, marker: string) => string;
  /** Whether a real delete or copy writes a change-log row (one of a framework or category writes none). */
  logsChanges: boolean;
  start: (env: Env) => Promise<Handler>;
}

const PURGES = '📜 Would also purge its `version_history` rows — a preview purges nothing\n';
const RESEND = '💡 Re-send as `action:"delete"` with `confirm: true` to apply it.';

const promptRig: Rig = {
  type: 'prompt',
  label: 'Prompt',
  typeDir: 'prompts',
  entry: (root, id) => path.join(root, CATEGORY, id),
  files: 3,
  plant: (root, id, marker) =>
    writeFiles(path.join(root, CATEGORY, id), {
      'prompt.yaml': [
        `id: ${id}`,
        `name: ${marker} Prompt`,
        `category: ${CATEGORY}`,
        `description: the ${marker} description`,
        'userMessageTemplateFile: user-message.md',
        '',
      ].join('\n'),
      'user-message.md': `${marker} body\n`,
      'notes/blob.bin': Buffer.from([0, 255, 13, 10, 7, 128]),
    }),
  plantRefused: (root, id) =>
    writeFiles(path.join(root, CATEGORY, id), { 'prompt.yaml': `id: ${id}\nname: [unclosed\n` }),
  unnamedPreview: (root, marker) =>
    `🔍 **Preview** — deletion of prompt '${ID}' (${marker} Prompt)\n\n` +
    `Nothing was removed.\n\n` +
    `🗂️ Would also remove its category folder, left empty: ${path.join(root, CATEGORY)}\n\n` +
    `${PURGES}\n` +
    `⚠️ Deletion cannot be undone — rollback cannot restore a deleted prompt.\n\n${RESEND}`,
  logsChanges: true,
  start: async ({ configManager, resolver, db }) => {
    const handler = createPromptResourceHandler(
      logger,
      configManager,
      undefined,
      undefined,
      async () => reload(),
      async () => {},
      createResourceFileLocator(resolver)
    );
    async function reload(): Promise<void> {
      const promptManager = new PromptAssetManager(
        logger,
        new TextReferenceStore(logger),
        new ConversationStore(logger),
        configManager
      );
      const data = await reloadPromptData({ configManager, promptManager });
      handler.updateData(data.promptsData, data.convertedPrompts, data.categories);
      handler.setQuarantine(promptManager.getQuarantine());
    }
    handler.setDatabasePort(db);
    await reload();
    return handler as unknown as Handler;
  },
};

const gateRig: Rig = {
  type: 'gate',
  label: 'Gate',
  typeDir: 'gates',
  entry: (root, id) => path.join(root, id),
  files: 3,
  plant: (root, id, marker) =>
    writeFiles(path.join(root, id), {
      'gate.yaml': [
        `id: ${id}`,
        `name: ${marker} Gate`,
        'type: validation',
        'description: the original description',
        'guidanceFile: guidance.md',
        '',
      ].join('\n'),
      'guidance.md': `${marker} guidance\n`,
      'examples/pass.md': `${marker} example\n`,
    }),
  plantRefused: (root, id) =>
    writeFiles(path.join(root, id), { 'gate.yaml': `id: ${id}\nname: [unclosed\n` }),
  unnamedPreview: (root) =>
    `🔍 **Preview** — deletion of gate '${ID}'\n\nNothing was removed.\n\n` +
    `📁 Would remove the directory: ${path.join(root, ID)}\n${PURGES}` +
    `⚠️ Deletion cannot be undone — rollback cannot restore a deleted gate.\n\n${RESEND}`,
  logsChanges: true,
  start: async ({ configManager, resolver, db }) => {
    const roots = resolveResourceRoots(resolver, 'gates', resolver.getGatesPath());
    const gateManager = await createGateManager(logger, {
      registryConfig: {
        loaderConfig: {
          ...(roots.primary !== undefined ? { gatesDir: roots.primary } : {}),
          additionalGatesDirs: roots.lookupDirs,
          rootsSource: createLoaderRootsSource(resolver, 'gates'),
        },
      },
    });
    const handler = new GateToolHandler({
      logger,
      gateManager,
      configManager,
      onRefresh: async () => {},
      resourceFileLocator: createResourceFileLocator(resolver),
    });
    handler.setDatabasePort(db);
    return handler as unknown as Handler;
  },
};

const frameworkRig: Rig = {
  type: 'framework',
  label: 'Framework',
  typeDir: 'frameworks',
  entry: (root, id) => path.join(root, id),
  files: 3,
  plant: (root, id, marker) =>
    writeFiles(path.join(root, id), {
      'framework.yaml': [
        `id: ${id}`,
        `name: ${marker} Framework`,
        'type: SHARED',
        'version: 1.0.0',
        'enabled: true',
        'description: the original description',
        `systemPromptGuidance: ${marker} guidance`,
        'phasesFile: phases.yaml',
        '',
      ].join('\n'),
      'phases.yaml': `phases:\n  - id: step\n    name: ${marker} step\n    description: a step\n`,
      'notes.md': `${marker} notes\n`,
    }),
  plantRefused: (root, id) =>
    writeFiles(path.join(root, id), { 'framework.yaml': `id: ${id}\nname: [unclosed\n` }),
  unnamedPreview: (root) =>
    `🔍 **Preview** — deletion of framework '${ID}'\n\nNothing was removed.\n\n` +
    `📁 Would remove the directory: ${path.join(root, ID)}\n${PURGES}` +
    `⚠️ Deletion cannot be undone — rollback cannot restore a deleted framework.\n\n${RESEND}`,
  logsChanges: false,
  start: async ({ configManager, resolver, db }) => {
    const roots = resolveResourceRoots(resolver, 'frameworks', resolver.getFrameworksPath());
    resetDefaultRuntimeLoader();
    getDefaultRuntimeLoader({
      ...(roots.primary !== undefined ? { frameworksDir: roots.primary } : {}),
      additionalFrameworksDirs: [...roots.lookupDirs],
      shippedFrameworksDir: SHIPPED_FRAMEWORKS,
    });
    const handler = new FrameworkToolHandler({
      logger,
      frameworkManager: await createFrameworkManager(logger),
      configManager,
      onRefresh: async () => {},
      resourceFileLocator: createResourceFileLocator(resolver),
    });
    handler.setDatabasePort(db);
    return handler as unknown as Handler;
  },
};

const categoryRig: Rig = {
  type: 'category',
  label: 'Category',
  typeDir: 'prompts',
  entry: (root, id) => path.join(root, id, 'category.yaml'),
  files: 1,
  plant: (root, id, marker) =>
    writeFiles(path.join(root, id), {
      'category.yaml': `id: ${id}\nname: ${marker} Category\ndescription: the ${marker} shelf\n`,
    }),
  unnamedPreview: (root) =>
    `🔍 **Preview** — deletion of category '${ID}'\n\nNothing was removed.\n\n` +
    `📁 Would remove the declaration: ${path.join(root, ID, 'category.yaml')}\n` +
    `📦 Would NOT remove the 0 prompt(s) in ${path.join(root, ID)}; the category keeps serving ` +
    `them under a name and description derived from its directory name\n` +
    `🗂️ The directory would then be empty and is removed with the declaration\n${PURGES}` +
    `⚠️ Deletion cannot be undone — rollback cannot restore a deleted category.\n\n${RESEND}`,
  logsChanges: false,
  start: async ({ configManager, resolver, db }) => {
    const handler = new CategoryToolHandler({
      logger,
      configManager,
      onRefresh: async () => {},
      resourceFileLocator: createResourceFileLocator(resolver),
    });
    handler.setDatabasePort(db);
    return handler as unknown as Handler;
  },
};

/** A chain whose one step runs the prompt {@link ID}, so a delete of it has something to break. */
const plantChain = (root: string): Promise<void> =>
  writeFiles(path.join(root, CATEGORY, 'uses_foo'), {
    'prompt.yaml': [
      'id: uses_foo',
      'name: Uses Foo',
      `category: ${CATEGORY}`,
      'description: a chain',
      'userMessageTemplateFile: user-message.md',
      'chainSteps:',
      `  - promptId: ${ID}`,
      '    stepName: Run foo',
      '',
    ].join('\n'),
    'user-message.md': 'chain body\n',
  });

const WOULD_BREAK = '⚠️ 1 prompt(s) reference it and would break:\n- Uses Foo (uses_foo)';

const RIGS: readonly Rig[] = [promptRig, gateRig, frameworkRig, categoryRig];

/** Every folder, link and file under `dir`, files with the sha256 of their bytes. */
function hashedTree(dir: string): Record<string, string> {
  return Object.fromEntries(
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .map((entry): [string, string] => {
        const file = path.join(entry.parentPath, entry.name);
        const content = entry.isFile()
          ? createHash('sha256').update(readFileSync(file)).digest('hex')
          : 'not a file';
        return [path.relative(dir, file), content];
      })
      .sort(([a], [b]) => a.localeCompare(b))
  );
}

/** Everything a preview must leave as it was. */
interface Measured {
  files: Record<string, string>;
  history: unknown[];
  changes: unknown[];
}

describe.each(RIGS)('a $type preview', (rig) => {
  let scratch: string;
  let installDir: string;
  let locations: ResourceLocationScope;
  let env: Env;
  let call: (args: Record<string, unknown>) => Promise<ToolResponse>;

  const projectRoot = (): string =>
    path.join(installDir, 'project', '.claude-prompts', 'resources', rig.typeDir);
  const profileRoot = (): string => path.join(installDir, 'profile', 'resources', rig.typeDir);
  const bundledRoot = (): string => path.join(installDir, 'package', 'resources', rig.typeDir);

  async function start(): Promise<void> {
    const projectDir = path.join(installDir, 'project');
    locations = withResourceLocations({ workspace: path.join(installDir, 'profile'), projectDir });
    const resolver = new PathResolver({
      cli: {},
      packageRoot: path.join(installDir, 'package'),
      projectDiscovery: true,
      projectLaunch: { env: { CLAUDE_PROJECT_DIR: projectDir }, cwd: scratch },
    });
    const loader = new ConfigLoader(resolver.getConfigPath(), resolver);
    await loader.loadConfig();
    resolver.readResourceLocationsFrom(() => loader.getConfig().paths);
    const dbPath = path.join(scratch, 'runtime-state', 'state.db');
    const db = await SqliteEngine.getInstance(logger, { dbPath });
    await db.initialize();
    const tracker = new ResourceChangeTracker(logger, { dbPath });
    await tracker.initialize();
    setResourceChangeLog(tracker);
    env = { configManager: loader as unknown as ConfigManager, resolver, db };
    const unused = { handleAction: jest.fn() };
    const handler = await rig.start(env);
    const router = createResourceManagerRouter({
      logger,
      promptResourceHandler: (rig.type === 'prompt' ? handler : unused) as never,
      gateManager: (rig.type === 'gate' ? handler : unused) as never,
      frameworkManager: (rig.type === 'framework' ? handler : unused) as never,
      categoryManager: (rig.type === 'category' ? handler : unused) as never,
    });
    call = (args) =>
      router.handleAction({ resource_type: rig.type, id: ID, ...args } as ResourceManagerInput, {});
  }

  /** One recorded version, so a delete of the last copy has a history row to purge. */
  async function seedHistory(): Promise<void> {
    const service = new VersionHistoryService({
      logger,
      configManager: env.configManager,
      resourceFileLocator: createResourceFileLocator(env.resolver),
    });
    service.setDatabasePort(env.db);
    await service.saveVersion(rig.type, ID, { marker: 'seeded' }, { description: 'seeded row' });
  }

  /** The install's files and both logs. The change log is written unawaited, so it gets time to land. */
  async function measure(): Promise<Measured> {
    await new Promise((resolve) => setTimeout(resolve, 60));
    return {
      files: hashedTree(installDir),
      history: env.db.query('SELECT * FROM version_history'),
      changes: env.db.query('SELECT * FROM resource_changes'),
    };
  }

  const preview = (
    action: 'update' | 'delete' | 'copy',
    fields: Record<string, unknown> = {}
  ): Promise<ToolResponse> => call({ action: 'preview', preview_action: action, ...fields });

  /**
   * Preview `action`, prove it changed nothing, then send the real call and prove the same
   * measurement sees it. `moves` names the logs the real call writes to; the files always move.
   */
  async function previewThenRun(
    action: 'update' | 'delete' | 'copy',
    fields: Record<string, unknown>,
    moves: { history: boolean; changes: boolean }
  ): Promise<{ previewed: ToolResponse; real: ToolResponse }> {
    const before = await measure();
    const previewed = await preview(action, fields);
    expect(await measure()).toEqual(before);
    expect(previewed.isError).toBe(false);

    const confirm = action === 'delete' ? { confirm: true } : {};
    const real = await call({ action, ...fields, ...confirm });
    expect(real.isError).toBe(false);
    const after = await measure();
    expect(after.files).not.toEqual(before.files);
    expect({
      history: JSON.stringify(after.history) !== JSON.stringify(before.history),
      changes: JSON.stringify(after.changes) !== JSON.stringify(before.changes),
    }).toEqual(moves);
    return { previewed, real };
  }

  /** The preview and the real call both refuse, with `same` relating their texts, and change nothing. */
  async function refusedAlike(
    action: 'update' | 'delete' | 'copy',
    fields: Record<string, unknown>
  ): Promise<{ previewed: string; real: string }> {
    const before = await measure();
    const previewed = await preview(action, fields);
    expect(await measure()).toEqual(before);
    const confirm = action === 'delete' ? { confirm: true } : {};
    const real = await call({ action, ...fields, ...confirm });
    expect(await measure()).toEqual(before);
    expect({ previewed: previewed.isError, real: real.isError }).toEqual({
      previewed: true,
      real: true,
    });
    return { previewed: textOf(previewed), real: textOf(real) };
  }

  beforeEach(async () => {
    scratch = testScratchPath(`resource-preview-location-${rig.type}`);
    installDir = path.join(scratch, 'install');
    await mkdir(projectRoot(), { recursive: true });
    await mkdir(profileRoot(), { recursive: true });
    await mkdir(bundledRoot(), { recursive: true });
  });

  afterEach(async () => {
    setResourceChangeLog(undefined);
    locations.cleanup();
    await env.db.shutdown();
    await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
  });

  describe('of a delete that names a location', () => {
    it('leads with the copy it would remove and the copy that still serves, and removes nothing', async () => {
      await rig.plant(projectRoot(), ID, 'PROJECT');
      await rig.plant(profileRoot(), ID, 'PROFILE');
      await start();
      await seedHistory();

      const { previewed, real } = await previewThenRun(
        'delete',
        { location: 'profile' },
        { history: false, changes: rig.logsChanges }
      );

      expect(firstLine(previewed)).toBe(
        `Would remove the copy of "${ID}" at ${rig.entry(profileRoot(), ID)}. This project is ` +
          `serving the copy at ${projectRoot()} and still would be.`
      );
      expect(textOf(previewed)).toContain('Nothing was removed.');
      expect(textOf(previewed)).toContain('📜 Would keep its version history');
      expect(textOf(previewed)).toContain(
        '💡 Re-send as `action:"delete"` with `location:"profile"` and `confirm: true` to apply it.'
      );
      expect(previewed.structuredContent).toEqual({
        action: 'preview',
        preview_action: 'delete',
        location: profileRoot(),
        would_remove: rig.entry(profileRoot(), ID),
        served_from: projectRoot(),
        mutated: false,
      });
      expect(real.structuredContent).toMatchObject({
        removed: rig.entry(profileRoot(), ID),
        served_from: projectRoot(),
      });
    });

    it('names the shipped copy that would serve next', async () => {
      await rig.plant(projectRoot(), ID, 'PROJECT');
      await rig.plant(bundledRoot(), ID, 'BUNDLED');
      await start();
      await seedHistory();

      const { previewed, real } = await previewThenRun(
        'delete',
        { location: 'project' },
        { history: false, changes: rig.logsChanges }
      );

      expect(firstLine(previewed)).toBe(
        `Would remove the copy of "${ID}" at ${rig.entry(projectRoot(), ID)}. "${ID}" would then ` +
          `be served from ${bundledRoot()}, the copy that ships with the server.`
      );
      expect(real.structuredContent).toMatchObject({ served_from: bundledRoot() });
    });

    it('says nothing would serve the id after its one copy, and that its history would go', async () => {
      await rig.plant(profileRoot(), ID, 'PROFILE');
      await start();
      await seedHistory();

      const { previewed, real } = await previewThenRun(
        'delete',
        { location: 'profile' },
        { history: true, changes: rig.logsChanges }
      );

      expect(firstLine(previewed)).toBe(
        `Would remove the copy of "${ID}" at ${rig.entry(profileRoot(), ID)}. Nothing would ` +
          `serve "${ID}" any more.`
      );
      expect(textOf(previewed)).toContain('📜 Would also purge its `version_history` rows');
      expect(previewed.structuredContent).toMatchObject({ served_from: null });
      expect(real.structuredContent).toMatchObject({ served_from: null });
      expect(textOf(real)).toContain('📜 Version history purged: 1 row(s)');
    });

    it('gives the refusal the real delete gives, word for word', async () => {
      await rig.plant(projectRoot(), ID, 'PROJECT');
      await rig.plant(bundledRoot(), ID, 'BUNDLED');
      await start();

      const calls = [
        { location: 'profile' },
        { location: 'bundled' },
        { location: bundledRoot() },
        { location: '/nowhere/at/all' },
        { id: 'ghost', location: 'profile' },
      ];
      for (const fields of calls) {
        const { previewed, real } = await refusedAlike('delete', fields);
        expect(previewed).toBe(real);
        expect(previewed).toMatch(new RegExp(`^${rig.label} ".*" was not deleted: `));
        expect(previewed.endsWith('Nothing was deleted.')).toBe(true);
      }
    });

    it('refuses an entry that is a symbolic link, as the real delete does', async () => {
      const elsewhere = path.join(installDir, 'elsewhere');
      await rig.plant(elsewhere, ID, 'ELSEWHERE');
      await mkdir(path.dirname(rig.entry(profileRoot(), ID)), { recursive: true });
      await symlink(rig.entry(elsewhere, ID), rig.entry(profileRoot(), ID));
      await start();

      const { previewed, real } = await refusedAlike('delete', { location: 'profile' });

      expect(previewed).toBe(real);
      expect(previewed.endsWith('Nothing was deleted.')).toBe(true);
    });

    it('leaves the real delete refused without confirm, which the preview does not need', async () => {
      await rig.plant(profileRoot(), ID, 'PROFILE');
      await start();
      const before = await measure();

      const unconfirmed = await call({ action: 'delete', location: 'profile' });

      expect(unconfirmed.isError).toBe(true);
      expect(textOf(unconfirmed)).toContain('confirm: true');
      expect(await measure()).toEqual(before);
      expect((await preview('delete', { location: 'profile' })).isError).toBe(false);
    });

    if (rig.plantRefused !== undefined) {
      const plantRefused = rig.plantRefused;
      it('says when the entry it would remove is a file the server refused to load', async () => {
        await rig.plant(projectRoot(), ID, 'PROJECT');
        await plantRefused(profileRoot(), ID);
        await start();

        const { previewed } = await previewThenRun(
          'delete',
          { location: 'profile' },
          { history: false, changes: rig.logsChanges }
        );

        expect(firstLine(previewed)).toBe(
          `Would remove the file the server refused to load for "${ID}" at ` +
            `${rig.entry(profileRoot(), ID)}. This project is serving the copy at ` +
            `${projectRoot()} and still would be.`
        );
      });
    }
  });

  describe('of a delete that names no location', () => {
    it("gives the type's own text when one location holds the id", async () => {
      await rig.plant(projectRoot(), ID, 'PROJECT');
      await start();
      await seedHistory();

      const { previewed } = await previewThenRun(
        'delete',
        {},
        { history: true, changes: rig.logsChanges }
      );

      expect(textOf(previewed)).toBe(rig.unnamedPreview(projectRoot(), 'PROJECT'));
    });

    it('says which copy would go and which would serve, as the real delete then does', async () => {
      await rig.plant(projectRoot(), ID, 'PROJECT');
      await rig.plant(profileRoot(), ID, 'PROFILE');
      await start();
      await seedHistory();

      const named = textOf(await preview('delete', { location: 'project' }));
      const { previewed, real } = await previewThenRun(
        'delete',
        {},
        { history: false, changes: rig.logsChanges }
      );

      const entry = rig.entry(projectRoot(), ID);
      expect(firstLine(previewed)).toBe(
        `Would remove the copy of "${ID}" at ${entry}. "${ID}" would then be served from ` +
          `${profileRoot()}.`
      );
      expect(firstLine(real)).toBe(
        `Removed the copy of "${ID}" at ${entry}. "${ID}" is now served from ${profileRoot()}.`
      );
      expect(textOf(previewed)).toContain(
        `📜 Would keep its version history: another location still has a copy of "${ID}"`
      );
      expect(textOf(real)).toContain('📜 Version history kept');
      // The preview of the same delete with its location named differs only in what to re-send.
      expect(textOf(previewed)).toBe(named.replace('`location:"project"` and ', ''));
      expect(named).toContain('`location:"project"` and ');
      // What it forecasts is what happens, in this process and with no reload.
      const inspected = await call({ action: 'inspect' });
      expect(inspected.isError).toBe(false);
      expect(textOf(inspected)).toContain('PROFILE');
    });

    it.each([
      ['profile and the package', ['profile', 'bundled']],
      ['the profile alone', ['profile']],
      ['the package alone', ['bundled']],
    ] as const)(
      'gives the real refusal of an id held by %s, naming the copy that serves',
      async (_case, holders) => {
        const rootOf = { profile: profileRoot, bundled: bundledRoot };
        for (const holder of holders) await rig.plant(rootOf[holder](), ID, holder);
        if (rig.type === 'prompt') await plantChain(projectRoot());
        await start();

        const { previewed, real } = await refusedAlike('delete', {});

        expect(real).toContain(
          holders[0] === 'bundled'
            ? `is served from the bundled resources tree (${rig.entry(bundledRoot(), ID)}), ` +
                `which is read-only`
            : `"${ID}" is served from ${profileRoot()}.`
        );
        expect(previewed).toBe(
          `${real}\n\nThis is a preview: the real call would be refused the same way, so nothing ` +
            `would be removed.`
        );
      }
    );

    const UNCONFIRMED =
      rig.type === 'prompt'
        ? `⚠️ Deletion requires confirmation.\n\nTo delete prompt '${ID}', set confirm: true.\n` +
          `This cannot be undone — rollback cannot restore a deleted prompt.`
        : `❌ ⚠️ 'delete' is destructive and requires confirmation.\n\nTo delete ${rig.type} ` +
          `'${ID}', re-send the same call with confirm: true.\n\nDeletion cannot be undone — ` +
          `rollback cannot restore a deleted ${rig.type}.`;

    it.each([
      ['one location holds', ['project']],
      ['two locations hold', ['project', 'profile']],
      ['only another location holds', ['profile']],
    ] as const)('needs confirm: true for an id %s, and its preview does not', async (_c, held) => {
      const rootOf = { project: projectRoot, profile: profileRoot };
      for (const holder of held) await rig.plant(rootOf[holder](), ID, holder);
      await start();
      const before = await measure();

      const unconfirmed = await call({ action: 'delete' });

      expect(unconfirmed.isError).toBe(true);
      expect(textOf(unconfirmed)).toBe(UNCONFIRMED);
      expect(await measure()).toEqual(before);
      expect(textOf(await preview('delete'))).not.toContain('confirmation');
    });
  });

  describe('of a copy', () => {
    it('leads with the copy forecast and the files it would place, and places nothing', async () => {
      await rig.plant(bundledRoot(), ID, 'BUNDLED');
      await start();

      const { previewed, real } = await previewThenRun(
        'copy',
        { location: 'profile' },
        { history: true, changes: rig.logsChanges }
      );

      expect(firstLine(previewed)).toBe(
        `"${ID}" would be copied from ${bundledRoot()} into ${profileRoot()}. The new copy at ` +
          `${profileRoot()} would be what is served from then on.`
      );
      const moved = `${rig.files} file(s) from ${rig.entry(bundledRoot(), ID)} to ${rig.entry(profileRoot(), ID)}.`;
      expect(textOf(previewed)).toContain(`📁 Would copy ${moved}`);
      expect(textOf(previewed)).toContain('Nothing was written and no version was recorded.');
      expect(textOf(real)).toContain(`Copied ${moved}`);
      expect(previewed.structuredContent).toEqual({
        action: 'preview',
        preview_action: 'copy',
        from: bundledRoot(),
        to: profileRoot(),
        served_from: profileRoot(),
        mutated: false,
      });
    });

    it('reads from_location, and says a higher copy would keep serving', async () => {
      await rig.plant(projectRoot(), ID, 'PROJECT');
      await rig.plant(bundledRoot(), ID, 'BUNDLED');
      await start();

      const { previewed } = await previewThenRun(
        'copy',
        { location: 'profile', from_location: 'bundled' },
        { history: true, changes: rig.logsChanges }
      );

      expect(firstLine(previewed)).toBe(
        `"${ID}" would be copied from ${bundledRoot()} into ${profileRoot()}. The write would ` +
          `land there, but this project would keep serving the copy at ${projectRoot()}, which ` +
          `ranks above ${profileRoot()}.`
      );
      expect(previewed.structuredContent).toMatchObject({ served_from: projectRoot() });
    });

    it('gives the refusal the real copy gives, word for word', async () => {
      await rig.plant(projectRoot(), ID, 'PROJECT');
      await start();

      const calls = [
        {},
        { location: 'project' },
        { location: 'bundled' },
        { location: '/nowhere/at/all' },
        { id: 'ghost', location: 'profile' },
        { location: 'profile', from_location: 'bundled' },
      ];
      for (const fields of calls) {
        const { previewed, real } = await refusedAlike('copy', fields);
        expect(previewed).toBe(real);
      }
    });
  });

  if (rig.type === 'prompt') {
    describe('of an update', () => {
      const DESCRIPTION = { description: 'previewed only' };

      it('leads with the copy a named update would make, and writes nothing', async () => {
        await rig.plant(bundledRoot(), ID, 'BUNDLED');
        await start();

        const { previewed } = await previewThenRun(
          'update',
          { ...DESCRIPTION, location: 'profile' },
          { history: true, changes: true }
        );

        expect(firstLine(previewed)).toBe(
          `"${ID}" would be copied from ${bundledRoot()} into ${profileRoot()}. The new copy at ` +
            `${profileRoot()} would be what is served from then on.`
        );
      });

      it('leads with the default location when the update names none and copies nothing', async () => {
        await rig.plant(projectRoot(), ID, 'PROJECT');
        await start();

        const { previewed } = await previewThenRun('update', DESCRIPTION, {
          history: true,
          changes: true,
        });

        expect(firstLine(previewed)).toBe(`"${ID}" would be edited in place at ${projectRoot()}.`);
      });

      it('refuses an unnamed update that would copy, with the real refusal, and says nothing would be written', async () => {
        await rig.plant(bundledRoot(), ID, 'BUNDLED');
        await start();

        const { previewed, real } = await refusedAlike('update', DESCRIPTION);

        expect(real).toContain(
          `"${ID}" is served from ${bundledRoot()} today. This call names no location, so it ` +
            `would copy it into ${projectRoot()}`
        );
        expect(previewed).toBe(
          `${real}\n\nThis is a preview: the real call would be refused the same way, so nothing ` +
            `would be written.`
        );
      });

      it.each(['bundled', '/nowhere/at/all'])(
        'refuses location %s with the real refusal, and says nothing would be written',
        async (location) => {
          await rig.plant(projectRoot(), ID, 'PROJECT');
          await start();

          const { previewed, real } = await refusedAlike('update', { ...DESCRIPTION, location });

          expect(real).toContain(`Cannot write to location "${location}"`);
          expect(previewed).toBe(
            `${real}\n\nThis is a preview: the real call would be refused the same way, so ` +
              `nothing would be written.`
          );
        }
      );
    });

    it('lists the chains a named delete of the last copy would break, as the unnamed one does', async () => {
      await rig.plant(projectRoot(), ID, 'PROJECT');
      await plantChain(projectRoot());
      await start();

      const named = textOf(await preview('delete', { location: 'project' }));
      const unnamed = textOf(await preview('delete'));

      expect(named).toContain(`\n\n${WOULD_BREAK}\n\n`);
      expect(unnamed).toContain(`\n\n${WOULD_BREAK}\n\n`);
    });

    it('lists no chain in a named delete while another location would still serve the prompt', async () => {
      await rig.plant(projectRoot(), ID, 'PROJECT');
      await rig.plant(profileRoot(), ID, 'PROFILE');
      await plantChain(projectRoot());
      await start();

      for (const location of ['project', 'profile']) {
        const previewed = await preview('delete', { location });
        expect(previewed.isError).toBe(false);
        expect(textOf(previewed)).not.toContain('would break');
      }
    });

    it.each([
      ['names the location', { location: 'project' }],
      ['names none', {}],
    ])(
      'that %s says whether its category folder would go, as the real delete then does',
      async (_case, fields) => {
        await rig.plant(projectRoot(), ID, 'PROJECT');
        await rig.plant(projectRoot(), 'second', 'SECOND');
        await start();
        const folder = path.join(projectRoot(), CATEGORY);
        const moves = { history: false, changes: rig.logsChanges };

        const held = await previewThenRun('delete', fields, moves);
        const last = await previewThenRun('delete', { ...fields, id: 'second' }, moves);

        expect(textOf(held.previewed)).not.toContain('category folder');
        expect(textOf(held.real)).not.toContain('category folder');
        expect(textOf(last.previewed)).toContain(
          `🗂️ Would also remove its category folder, left empty: ${folder}`
        );
        expect(textOf(last.real)).toContain(`🗂️ Removed the empty category folder: ${folder}`);
      }
    );

    /** The prompt {@link ID} in the project, with a script tool `helper` it binds. */
    async function plantPromptWithTool(): Promise<string> {
      await rig.plant(projectRoot(), ID, 'PROJECT');
      const folder = rig.entry(projectRoot(), ID);
      await writeFiles(folder, {
        'prompt.yaml':
          readFileSync(path.join(folder, 'prompt.yaml'), 'utf8') + 'tools:\n  - helper\n',
        'tools/helper/tool.yaml':
          'id: helper\nname: Helper\ndescription: helps\nscript: script.py\nruntime: python\n' +
          'timeout: 30000\nenabled: true\n',
        'tools/helper/script.py': 'print("hi")\n',
      });
      return folder;
    }

    describe('removing a script tool', () => {
      const REMOVAL = { tool_operation: 'remove', tool_ids: ['helper'], confirm: true };
      const CANNOT_UNDO =
        '⚠️ Removing script tool `helper` cannot be undone from the version history: no recorded ' +
        'version would put back what was deleted.';
      const versions = (): number[] =>
        env.db
          .query<{ version: number }>('SELECT version FROM version_history ORDER BY version')
          .map((row) => row.version);
      const toolState = (folder: string): Record<string, string | boolean> => ({
        ...hashedTree(path.join(folder, 'tools')),
        bound: readFileSync(path.join(folder, 'prompt.yaml'), 'utf8').includes('- helper'),
      });

      it('records a version, and names the one that brings the tool back, when a rollback does', async () => {
        const folder = await plantPromptWithTool();
        await start();
        await call({ action: 'update', description: 'a recorded description' });
        const whole = toolState(folder);
        expect(versions()).toEqual([1, 2]);

        const removed = await call({ action: 'update', ...REMOVAL });

        expect(removed.isError).toBe(false);
        expect(existsSync(path.join(folder, 'tools', 'helper'))).toBe(false);
        expect(versions()).toEqual([1, 2, 3]);
        expect(textOf(removed)).toContain(
          `✅ **Prompt Updated, script tool \`helper\` removed**: PROJECT Prompt (${ID})`
        );
        expect(textOf(removed)).toContain('📜 **Version 3** saved');
        expect(textOf(removed)).toContain(
          '↩️ Rolling back to version 2 brings script tool `helper` back'
        );

        const back = await call({ action: 'rollback', version: 2, confirm: true });

        expect(toolState(folder)).toEqual(whole);
        expect(textOf(back)).toContain('📜 Restored state recorded as version 4');

        // The state that came back is the newest version, so a second removal can be undone too.
        const again = await call({ action: 'update', ...REMOVAL });
        expect(textOf(again)).toContain(
          '↩️ Rolling back to version 4 brings script tool `helper` back'
        );
      });

      it.each([
        ['no version exists', undefined],
        ['the tool arrived after the last version', 'late'],
        ['a tool file was edited since the last version', 'tools/helper/script.py'],
        ['the tool holds a file no version records', 'tools/helper/lib.py'],
        ['the version holds the tool without binding it', 'unbound'],
      ])('records no version and says it cannot be undone when %s', async (_case, change) => {
        const folder = rig.entry(projectRoot(), ID);
        if (change === 'late') await rig.plant(projectRoot(), ID, 'PROJECT');
        else await plantPromptWithTool();
        if (change === 'unbound') await rig.plant(projectRoot(), ID, 'PROJECT');
        await start();
        if (change !== undefined) {
          await call({ action: 'update', description: 'a recorded description' });
        }
        if (change === 'late' || change === 'unbound') {
          await plantPromptWithTool();
          await call({ action: 'reload' });
        } else if (change !== undefined) {
          await writeFiles(folder, { [change]: 'print("changed")\n' });
        }
        const before = versions();

        const removed = await call({ action: 'update', ...REMOVAL });

        expect(removed.isError).toBe(false);
        expect(existsSync(path.join(folder, 'tools', 'helper'))).toBe(false);
        expect(versions()).toEqual(before);
        expect(textOf(removed)).toContain(`📜 No version was recorded.\n${CANNOT_UNDO}`);
        expect(textOf(removed)).not.toContain('Rolling back');
      });

      it('still records what else the update changed, with the same warning', async () => {
        await plantPromptWithTool();
        await start();

        const removed = await call({ action: 'update', ...REMOVAL, description: 'changed too' });

        expect(versions()).toEqual([1, 2]);
        expect(textOf(removed)).toContain('📜 **Version 2** saved');
        expect(textOf(removed)).toContain(CANNOT_UNDO);
      });

      it('names no version that recording the removal pruned', async () => {
        await plantPromptWithTool();
        await start();
        jest
          .spyOn(env.configManager, 'getVersioningConfig')
          .mockReturnValue({ enabled: true, maxVersions: 1, autoVersion: true });
        await call({ action: 'update', description: 'a recorded description' });

        const removed = await call({ action: 'update', ...REMOVAL });

        expect(versions()).toEqual([3]);
        expect(textOf(removed)).toContain(CANNOT_UNDO);
        expect(textOf(removed)).not.toContain('Rolling back');
      });

      it('claims no removal when nothing was left to delete', async () => {
        const toolFolder = path.join(await plantPromptWithTool(), 'tools', 'helper');
        await start();
        await call({ action: 'update', description: 'a recorded description' });
        await call({ action: 'update', ...REMOVAL });

        const again = await call({ action: 'update', ...REMOVAL });

        expect(again.isError).toBe(false);
        expect(versions()).toEqual([1, 2, 3]);
        expect(textOf(again)).toContain(
          `⚠️ Tool 'helper' had no folder to delete at ${toolFolder}`
        );
        expect(textOf(again)).toContain('No change to record');
        expect(textOf(again)).not.toContain('script tool `helper`');
      });
    });

    it('previews the removal of a script tool without confirm, which the real update still needs', async () => {
      await plantPromptWithTool();
      await start();
      const removal = { tool_operation: 'remove', tool_ids: ['helper'] };
      const before = await measure();

      const previewed = await preview('update', removal);
      const unconfirmed = await call({ action: 'update', ...removal });

      expect(await measure()).toEqual(before);
      expect(previewed.isError).toBe(false);
      expect(textOf(previewed)).toContain('--- a/shelf/foo/tools/helper/script.py\n+++ /dev/null');
      expect(textOf(previewed)).toContain(
        '💡 Re-send as `action:"update"` with `confirm: true` to apply it.'
      );
      expect(unconfirmed.isError).toBe(true);
      expect(textOf(unconfirmed)).toContain('Re-send the same call with `confirm: true`.');

      expect((await call({ action: 'update', ...removal, confirm: true })).isError).toBe(false);
      expect((await measure()).files).not.toEqual(before.files);
    });

    it('refuses a copy of a chain step, as the real copy does', async () => {
      await rig.plant(projectRoot(), ID, 'PROJECT');
      await start();

      const { previewed, real } = await refusedAlike('copy', {
        id: `${ID}/step_one`,
        location: 'profile',
      });

      expect(previewed).toBe(real);
      expect(previewed).toContain('a step is copied with its chain. Nothing was written.');
    });
  }

  if (rig.type === 'gate') {
    it('refuses a copy of a gate held in a group folder, as the real copy does', async () => {
      await rig.plant(path.join(projectRoot(), 'group'), ID, 'GROUPED');
      await start();

      const { previewed, real } = await refusedAlike('copy', { location: 'profile' });

      expect(previewed).toBe(real);
      expect(previewed).toContain('held inside a group folder');
    });
  }

  if (rig.type === 'framework') {
    it('refuses a named delete of the last copy of a shipped framework, as the real delete does', async () => {
      await rig.plant(profileRoot(), 'cageerf', 'ONLY');
      await start();

      const { previewed, real } = await refusedAlike('delete', {
        id: 'cageerf',
        location: 'profile',
      });

      expect(previewed).toBe(real);
      expect(previewed).toContain('it ships with the server, and no other location');
    });
  }

  if (rig.type === 'category') {
    it('says whether the folder would go with the declaration, as the real delete then does', async () => {
      await rig.plant(profileRoot(), ID, 'PROFILE');
      await rig.plant(projectRoot(), ID, 'PROJECT');
      await writeFiles(path.join(projectRoot(), ID, 'filed'), {
        'prompt.yaml': `id: filed\nname: Filed\ncategory: ${ID}\ndescription: filed\nuserMessageTemplateFile: user-message.md\n`,
        'user-message.md': 'filed body\n',
      });
      await start();

      const moves = { history: false, changes: false };
      const alone = await previewThenRun('delete', { location: 'profile' }, moves);
      const filed = await previewThenRun('delete', { location: 'project' }, moves);

      const profileFolder = path.join(profileRoot(), ID);
      const projectFolder = path.join(projectRoot(), ID);
      expect(textOf(alone.previewed)).toContain(
        `🗂️ The folder ${profileFolder} holds nothing else and would be removed with it`
      );
      expect(textOf(alone.real)).toContain(
        `🗂️ The folder ${profileFolder} held nothing else and was removed with it`
      );
      expect(textOf(filed.previewed)).toContain(
        `📦 1 prompt(s) in ${projectFolder} would NOT be removed`
      );
      expect(textOf(filed.real)).toContain(`📦 1 prompt(s) in ${projectFolder} were NOT removed`);
    });
  }
});
