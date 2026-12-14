// @lifecycle canonical - A delete that names a location removes that location's copy and nothing else.
/**
 * `resource_manager(resource_type, action:"delete", id, location, confirm:true)` removes the one
 * entry the type finds for the id under the named location (a prompt's folder, a gate's or a
 * framework's folder, a category's `category.yaml`), and no other file: not another location's
 * copy, not a sibling id one folder away, not the prompts in a category's folder. The reply's first
 * line names the removed path and what serves the id now, read from the location list after the
 * delete. The one folder that goes with an entry is the category folder a prompt or a declaration
 * leaves with nothing in it. Every refusal removes nothing and ends "Nothing was deleted.", and a failure part-way
 * puts the entry back byte for byte. A delete that names no location is the same operation on the
 * default write folder's copy, and refuses when that folder holds none, naming the copy that serves.
 *
 * Driven, for each of the four types, through the real `ConfigLoader` and `PathResolver` (project
 * discovery on), the type's real handler and loader over every root, the real transaction, and a
 * real `VersionHistoryService` over SQLite, in a scratch folder holding project, profile and
 * package roots.
 *
 * Classification: Integration (real resolver, real loaders, real files, real SQLite).
 */

import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { chmod, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  getDefaultRuntimeLoader,
  resetDefaultRuntimeLoader,
} from '../../../src/engine/frameworks/definitions/runtime-framework-loader.js';
import { createFrameworkManager } from '../../../src/engine/frameworks/framework-manager.js';
import { createGateManager } from '../../../src/engine/gates/gate-manager.js';
import { ConfigLoader } from '../../../src/infra/config/index.js';
import { SqliteEngine } from '../../../src/infra/database/index.js';
import { CategoryToolHandler } from '../../../src/mcp/tools/category-manager/core/manager.js';
import { FrameworkToolHandler } from '../../../src/mcp/tools/framework-manager/core/manager.js';
import { GateToolHandler } from '../../../src/mcp/tools/gate-manager/core/manager.js';
import { createResourceManagerRouter } from '../../../src/mcp/tools/resource-manager/core/router.js';
import { createPromptResourceHandler } from '../../../src/mcp/tools/resource-manager/prompt/prompt-resource-handler.js';
import { ResourceMutationTransaction } from '../../../src/modules/resources/services/index.js';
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
import { withResourceLocations } from '../../helpers/resource-locations.js';
import { testScratchPath } from '../../helpers/scratch-path.js';

import type { ResourceManagerInput } from '../../../src/mcp/tools/resource-manager/core/types.js';
import type { ConfigManager, Logger, ToolResponse } from '../../../src/shared/types/index.js';
import type { ResourceLocationScope } from '../../helpers/resource-locations.js';

const logger: Logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

const ID = 'foo';
const SIBLING = 'foo_bar';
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

type Call = (args: Record<string, unknown>) => Promise<ToolResponse>;

interface Env {
  configManager: ConfigManager;
  resolver: PathResolver;
  db: SqliteEngine;
}

type TypeName = 'prompt' | 'gate' | 'framework' | 'category';

/** One type: where its copy of an id sits under a type folder, how to plant one, its handler. */
interface Rig {
  type: TypeName;
  label: string;
  typeDir: 'prompts' | 'gates' | 'frameworks';
  /** The entry a named delete removes. */
  entry: (root: string, id: string) => string;
  /** The folder whose bytes stand for the id's copy under `root`. */
  copyDir: (root: string, id: string) => string;
  plant: (root: string, id: string, marker: string) => Promise<void>;
  /** A file the loader refuses for the id; absent for a type with no quarantine. */
  plantRefused?: (root: string, id: string) => Promise<void>;
  start: (env: Env) => Promise<Call>;
}

async function writeFiles(dir: string, files: Record<string, string | Buffer>): Promise<void> {
  for (const [name, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await writeFile(path.join(dir, name), content);
  }
}

async function reloadPromptsInto(
  configManager: ConfigManager
): Promise<{ data: Awaited<ReturnType<typeof reloadPromptData>>; manager: PromptAssetManager }> {
  const manager = new PromptAssetManager(
    logger,
    new TextReferenceStore(logger),
    new ConversationStore(logger),
    configManager
  );
  return { data: await reloadPromptData({ configManager, promptManager: manager }), manager };
}

const promptRig: Rig = {
  type: 'prompt',
  label: 'Prompt',
  typeDir: 'prompts',
  entry: (root, id) => path.join(root, CATEGORY, id),
  copyDir: (root, id) => path.join(root, CATEGORY, id),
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
  start: async ({ configManager, db }) => {
    const handler = createPromptResourceHandler(
      logger,
      configManager,
      undefined,
      undefined,
      async () => reload(),
      async () => {}
    );
    async function reload(): Promise<void> {
      const { data, manager } = await reloadPromptsInto(configManager);
      handler.updateData(data.promptsData, data.convertedPrompts, data.categories);
      handler.setQuarantine(manager.getQuarantine());
    }
    handler.setDatabasePort(db);
    await reload();
    return (args) => handler.handleAction(args as never, {});
  },
};

const gateRig: Rig = {
  type: 'gate',
  label: 'Gate',
  typeDir: 'gates',
  entry: (root, id) => path.join(root, id),
  copyDir: (root, id) => path.join(root, id),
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
    return (args) => handler.handleAction(args as never, {});
  },
};

const frameworkRig: Rig = {
  type: 'framework',
  label: 'Framework',
  typeDir: 'frameworks',
  entry: (root, id) => path.join(root, id),
  copyDir: (root, id) => path.join(root, id),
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
  start: async ({ configManager, resolver, db }) => {
    const roots = resolveResourceRoots(resolver, 'frameworks', resolver.getFrameworksPath());
    resetDefaultRuntimeLoader();
    getDefaultRuntimeLoader({
      ...(roots.primary !== undefined ? { frameworksDir: roots.primary } : {}),
      additionalFrameworksDirs: [...roots.lookupDirs],
      shippedFrameworksDir: SHIPPED_FRAMEWORKS,
    });
    const frameworkManager = await createFrameworkManager(logger);
    const handler = new FrameworkToolHandler({
      logger,
      frameworkManager,
      configManager,
      onRefresh: async () => {},
      resourceFileLocator: createResourceFileLocator(resolver),
    });
    handler.setDatabasePort(db);
    return (args) => handler.handleAction(args as never, {});
  },
};

const categoryRig: Rig = {
  type: 'category',
  label: 'Category',
  typeDir: 'prompts',
  entry: (root, id) => path.join(root, id, 'category.yaml'),
  copyDir: (root, id) => path.join(root, id),
  plant: (root, id, marker) =>
    writeFiles(path.join(root, id), {
      'category.yaml': `id: ${id}\nname: ${marker} Category\ndescription: the ${marker} shelf\n`,
    }),
  start: async ({ configManager, resolver, db }) => {
    const handler = new CategoryToolHandler({
      logger,
      configManager,
      onRefresh: async () => {
        await reloadPromptsInto(configManager);
      },
      resourceFileLocator: createResourceFileLocator(resolver),
    });
    handler.setDatabasePort(db);
    return (args) => handler.handleAction(args as never, {});
  },
};

const RIGS: readonly Rig[] = [promptRig, gateRig, frameworkRig, categoryRig];

describe.each(RIGS)('a $type delete', (rig) => {
  let scratch: string;
  let project: string;
  let workspace: string;
  let packageRoot: string;
  let locations: ResourceLocationScope;
  let env: Env;
  let call: Call;

  const projectRoot = (): string => path.join(project, '.claude-prompts', 'resources', rig.typeDir);
  const profileRoot = (): string => path.join(workspace, 'resources', rig.typeDir);
  const bundledRoot = (): string => path.join(packageRoot, 'resources', rig.typeDir);

  /** Every location's files with their hashes, so a refused call is shown to have removed nothing. */
  const everyLocation = (): Record<string, Record<string, string>> => ({
    project: hashedTree(projectRoot()),
    profile: hashedTree(profileRoot()),
    bundled: hashedTree(bundledRoot()),
  });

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
    const db = await SqliteEngine.getInstance(logger, {
      dbPath: path.join(scratch, 'runtime-state', 'state.db'),
    });
    await db.initialize();
    env = { configManager: loader as unknown as ConfigManager, resolver, db };
    call = await rig.start(env);
  }

  const remove = (fields: Record<string, unknown>): Promise<ToolResponse> =>
    call({ action: 'delete', id: ID, confirm: true, ...fields });

  /** The type's own history service over the same database, as its handler builds one. */
  const history = (): VersionHistoryService => {
    const service = new VersionHistoryService({
      logger,
      configManager: env.configManager,
      resourceFileLocator: createResourceFileLocator(env.resolver),
    });
    service.setDatabasePort(env.db);
    return service;
  };

  const inspected = async (): Promise<ToolResponse> => call({ action: 'inspect', id: ID });

  beforeEach(async () => {
    scratch = testScratchPath(`resource-delete-location-${rig.type}`);
    project = path.join(scratch, 'project');
    workspace = path.join(scratch, 'profile');
    packageRoot = path.join(scratch, 'package');
    await mkdir(projectRoot(), { recursive: true });
    await mkdir(profileRoot(), { recursive: true });
    await mkdir(bundledRoot(), { recursive: true });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    locations.cleanup();
    await env.db.shutdown();
    await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
  });

  it('removes the profile copy and leaves the project copy and the package folder byte for byte', async () => {
    await rig.plant(projectRoot(), ID, 'PROJECT');
    await rig.plant(profileRoot(), ID, 'PROFILE');
    await start();
    const projectBefore = hashedTree(projectRoot());
    const bundledBefore = hashedTree(bundledRoot());

    const response = await remove({ location: 'profile' });

    expect(response.isError).toBe(false);
    expect(firstLine(response)).toBe(
      `Removed the copy of "${ID}" at ${rig.entry(profileRoot(), ID)}. This project was ` +
        `serving the copy at ${projectRoot()} and still is.`
    );
    expect(existsSync(rig.entry(profileRoot(), ID))).toBe(false);
    expect(hashedTree(projectRoot())).toEqual(projectBefore);
    expect(hashedTree(bundledRoot())).toEqual(bundledBefore);
    expect(response.structuredContent).toMatchObject({
      action: 'delete',
      removed: rig.entry(profileRoot(), ID),
      served_from: projectRoot(),
    });
  });

  it('says the shipped copy serves again after the project copy is removed, and inspect agrees', async () => {
    await rig.plant(projectRoot(), ID, 'PROJECT');
    await rig.plant(bundledRoot(), ID, 'BUNDLED');
    await start();
    const bundledBefore = hashedTree(bundledRoot());

    const response = await remove({ location: 'project' });

    expect(response.isError).toBe(false);
    expect(firstLine(response)).toBe(
      `Removed the copy of "${ID}" at ${rig.entry(projectRoot(), ID)}. "${ID}" is now served ` +
        `from ${bundledRoot()}, the copy that ships with the server.`
    );
    expect(hashedTree(bundledRoot())).toEqual(bundledBefore);
    const views = (await inspected()).structuredContent as {
      locations: Array<{ kind: string; holdsResource: boolean }>;
    };
    expect(views.locations.filter((view) => view.holdsResource).map((view) => view.kind)).toEqual([
      'bundled',
    ]);
  });

  it('says nothing serves the id once its one copy is removed, and inspect finds no such id', async () => {
    await rig.plant(profileRoot(), ID, 'PROFILE');
    await start();

    const response = await remove({ location: 'profile' });

    expect(response.isError).toBe(false);
    expect(firstLine(response)).toBe(
      `Removed the copy of "${ID}" at ${rig.entry(profileRoot(), ID)}. Nothing serves "${ID}" any more.`
    );
    expect(response.structuredContent).toMatchObject({ served_from: null });
    expect((await inspected()).isError).toBe(true);
  });

  it('refuses a location that does not hold the id, naming the ones that do', async () => {
    await rig.plant(projectRoot(), ID, 'PROJECT');
    await start();
    const before = everyLocation();

    const response = await remove({ location: 'profile' });

    expect(response.isError).toBe(true);
    expect(textOf(response)).toBe(
      `${rig.label} "${ID}" was not deleted: ${profileRoot()} does not hold "${ID}".\n` +
        `The locations that hold "${ID}":\n- project (${projectRoot()})\nNothing was deleted.`
    );
    expect(everyLocation()).toEqual(before);
  });

  it('refuses an id that no location holds', async () => {
    await start();

    const response = await remove({ id: 'ghost', location: 'profile' });

    expect(response.isError).toBe(true);
    expect(textOf(response)).toBe(
      `${rig.label} "ghost" was not deleted: "ghost" is held by no location, so there is ` +
        `nothing to delete. Nothing was deleted.`
    );
  });

  it('refuses the package folder by word and by path, and an unlisted folder', async () => {
    await rig.plant(projectRoot(), ID, 'PROJECT');
    await rig.plant(bundledRoot(), ID, 'BUNDLED');
    await start();
    const before = everyLocation();

    for (const location of ['bundled', bundledRoot()]) {
      const response = await remove({ location });
      expect(response.isError).toBe(true);
      expect(textOf(response)).toBe(
        `${rig.label} "${ID}" was not deleted: ${bundledRoot()} is the server's own resources ` +
          `folder, which is replaced when the package is upgraded, so nothing in it is deleted ` +
          `by name. Nothing was deleted.`
      );
    }
    const unlisted = await remove({ location: '/nowhere/at/all' });
    expect(unlisted.isError).toBe(true);
    expect(firstLine(unlisted)).toBe(
      `${rig.label} "${ID}" was not deleted: "/nowhere/at/all" is not a location this server ` +
        `serves this type from.`
    );
    expect(textOf(unlisted).endsWith('\nNothing was deleted.')).toBe(true);
    expect(everyLocation()).toEqual(before);
  });

  it('leaves a sibling whose id extends the deleted one byte for byte', async () => {
    await rig.plant(profileRoot(), ID, 'PROFILE');
    await rig.plant(profileRoot(), SIBLING, 'SIBLING');
    await start();
    const siblingBefore = hashedTree(rig.copyDir(profileRoot(), SIBLING));
    expect(Object.keys(siblingBefore).length).toBeGreaterThan(0);

    const response = await remove({ location: 'profile' });

    expect(response.isError).toBe(false);
    expect(existsSync(rig.entry(profileRoot(), ID))).toBe(false);
    expect(hashedTree(rig.copyDir(profileRoot(), SIBLING))).toEqual(siblingBefore);
  });

  it('puts the entry back byte for byte when the removal fails part-way', async () => {
    await rig.plant(profileRoot(), ID, 'PROFILE');
    await start();
    const before = everyLocation();
    const original = ResourceMutationTransaction.prototype.run;
    jest.spyOn(ResourceMutationTransaction.prototype, 'run').mockImplementation(function (
      this: ResourceMutationTransaction,
      options
    ) {
      return original.call(this, {
        ...options,
        mutate: async () => {
          await options.mutate();
          throw new Error('injected failure after the removal');
        },
      }) as never;
    });

    const response = await remove({ location: 'profile' });

    expect(response.isError).toBe(true);
    expect(textOf(response)).toBe(
      `${rig.label} "${ID}" was not deleted: the removal of ${rig.entry(profileRoot(), ID)} ` +
        `failed and was rolled back: injected failure after the removal. Nothing was deleted.`
    );
    expect(everyLocation()).toEqual(before);
  });

  it('keeps the version history while another location still holds the id, and purges it after', async () => {
    await rig.plant(projectRoot(), ID, 'PROJECT');
    await rig.plant(profileRoot(), ID, 'PROFILE');
    await start();
    await history().saveVersion(
      rig.type,
      ID,
      { marker: 'a recorded state' },
      {
        description: 'seeded row',
      }
    );
    const rows = async (): Promise<number> =>
      (await history().loadHistory(rig.type, ID))?.versions.length ?? 0;
    expect(await rows()).toBe(1);

    const first = await remove({ location: 'profile' });
    expect(textOf(first)).toContain(
      `📜 Version history kept: another location still has a copy of "${ID}"`
    );
    expect(await rows()).toBe(1);

    const second = await remove({ location: 'project' });
    expect(textOf(second)).toContain('📜 Version history purged: 1 row(s)');
    expect(await rows()).toBe(0);
  });

  it('refuses a named delete sent without confirm, which its preview does not need', async () => {
    await rig.plant(profileRoot(), ID, 'PROFILE');
    await start();
    const before = everyLocation();

    const unconfirmed = await call({ action: 'delete', id: ID, location: 'profile' });
    const preview = await call({
      action: 'preview',
      preview_action: 'delete',
      id: ID,
      location: 'profile',
    });

    expect(unconfirmed.isError).toBe(true);
    expect(textOf(unconfirmed)).toBe(
      `${rig.label} "${ID}" was not deleted: a delete that names a location removes files; ` +
        `re-send it with confirm: true. Nothing was deleted.`
    );
    expect(preview.isError).toBe(false);
    expect(textOf(preview)).toContain('Nothing was removed.');
    expect(everyLocation()).toEqual(before);
  });

  if (rig.plantRefused !== undefined) {
    const plantRefused = rig.plantRefused;
    it('removes a file the loader refused for the id, and only that entry', async () => {
      await rig.plant(projectRoot(), ID, 'PROJECT');
      await plantRefused(profileRoot(), ID);
      await start();
      const projectBefore = hashedTree(projectRoot());

      const response = await remove({ location: 'profile' });

      expect(response.isError).toBe(false);
      expect(firstLine(response)).toBe(
        `Removed the file the server refused to load for "${ID}" at ` +
          `${rig.entry(profileRoot(), ID)}. This project was serving the copy at ` +
          `${projectRoot()} and still is.`
      );
      expect(existsSync(rig.entry(profileRoot(), ID))).toBe(false);
      expect(hashedTree(projectRoot())).toEqual(projectBefore);
    });
  }

  if (rig.type === 'gate') {
    it.each([
      ['named', 'profile'],
      ['the default folder, not named', 'default'],
    ])(
      'removes the copy a location holds in a group folder (%s), and only that entry',
      async (_label, at) => {
        const group = path.join(at === 'default' ? projectRoot() : profileRoot(), 'team');
        await rig.plant(bundledRoot(), ID, 'BUNDLED');
        await rig.plant(group, ID, 'GROUPED');
        await rig.plant(group, SIBLING, 'SIBLING');
        await start();
        const bundledBefore = hashedTree(bundledRoot());
        const siblingBefore = hashedTree(rig.copyDir(group, SIBLING));

        const response = await remove(at === 'default' ? {} : { location: at });

        expect(response.isError).toBe(false);
        expect(firstLine(response)).toContain(
          `Removed the copy of "${ID}" at ${path.join(group, ID)}.`
        );
        expect(existsSync(path.join(group, ID))).toBe(false);
        expect(hashedTree(rig.copyDir(group, SIBLING))).toEqual(siblingBefore);
        expect(hashedTree(bundledRoot())).toEqual(bundledBefore);
      }
    );

    it('finds no copy for the id ".", which would name every flat gate as a grouped one', async () => {
      await rig.plant(profileRoot(), ID, 'PROFILE');
      await start();
      const before = everyLocation();

      const response = await remove({ id: '.', location: 'profile' });

      expect(response.isError).toBe(true);
      expect(textOf(response)).toContain('"." is held by no location');
      expect(everyLocation()).toEqual(before);
    });
  }

  describe('that names no location', () => {
    const seedRow = async (): Promise<void> => {
      const state = { marker: 'a recorded state' };
      await history().saveVersion(rig.type, ID, state, { description: 'seeded row' });
    };
    const rows = async (): Promise<number> =>
      (await history().loadHistory(rig.type, ID))?.versions.length ?? 0;

    it('removes the default copy, serves the next one without a reload and keeps the history', async () => {
      await rig.plant(projectRoot(), ID, 'PROJECT');
      await rig.plant(profileRoot(), ID, 'PROFILE');
      await start();
      await seedRow();
      const profileBefore = hashedTree(profileRoot());

      const response = await remove({});

      expect(response.isError).toBe(false);
      expect(firstLine(response)).toBe(
        `Removed the copy of "${ID}" at ${rig.entry(projectRoot(), ID)}. "${ID}" is now served ` +
          `from ${profileRoot()}.`
      );
      expect(existsSync(rig.entry(projectRoot(), ID))).toBe(false);
      expect(hashedTree(profileRoot())).toEqual(profileBefore);
      const served = await inspected();
      expect(served.isError).toBe(false);
      expect(textOf(served)).toContain('PROFILE');
      expect(textOf(response)).toContain(
        `📜 Version history kept: another location still has a copy of "${ID}"`
      );
      expect(await rows()).toBe(1);

      // The same state again, with the location named: one operation, so one reply.
      await rig.plant(projectRoot(), ID, 'PROJECT');
      expect(textOf(await remove({ location: 'project' }))).toBe(textOf(response));
    });

    const DELETED: Record<TypeName, string> = {
      prompt: `🗑️ **Deleting Prompt**: PROJECT Prompt (${ID})`,
      gate: `✅ Gate '${ID}' deleted successfully`,
      framework: `✅ Framework '${ID}' deleted successfully`,
      category: `✅ Category '${ID}' declaration deleted`,
    };

    it('removes the only copy, unregisters the id and purges its history', async () => {
      await rig.plant(projectRoot(), ID, 'PROJECT');
      await start();
      await seedRow();

      const response = await remove({});

      expect(response.isError).toBe(false);
      expect(firstLine(response)).toBe(DELETED[rig.type]);
      expect(textOf(response)).toContain(`Nothing serves "${ID}" any more.`);
      expect(textOf(response)).toContain('📜 Version history purged: 1 row(s)');
      expect(existsSync(rig.entry(projectRoot(), ID))).toBe(false);
      expect((await inspected()).isError).toBe(true);
      expect(await rows()).toBe(0);
    });

    it('refuses an id only the package holds, naming that folder and why it stays', async () => {
      await rig.plant(bundledRoot(), ID, 'BUNDLED');
      await start();
      await seedRow();
      const before = everyLocation();

      const response = await remove({});

      const shippedEntry = rig.entry(bundledRoot(), ID);
      expect(response.isError).toBe(true);
      expect(textOf(response)).toBe(
        `${rig.label} "${ID}" was not deleted: '${ID}' ships with the server and is served from ` +
          `the bundled resources tree (${shippedEntry}), which is read-only — deleting it is not ` +
          `possible. Your resources root is ${projectRoot()}, which holds no copy of "${ID}". To ` +
          `change how it behaves for you, update it with a \`location\`: the update copies it ` +
          `there first, and a copy in a location that ranks above the bundled one is served ` +
          `instead. Nothing was deleted.`
      );
      expect(everyLocation()).toEqual(before);
      expect((await inspected()).isError).toBe(false);
      expect(await rows()).toBe(1);
    });

    it('refuses an id a profile copy serves over the package, naming the profile copy', async () => {
      await rig.plant(profileRoot(), ID, 'PROFILE');
      await rig.plant(bundledRoot(), ID, 'BUNDLED');
      await start();
      const before = everyLocation();

      const response = await remove({});

      expect(response.isError).toBe(true);
      expect(textOf(response)).toBe(
        `${rig.label} "${ID}" was not deleted: "${ID}" is served from ${profileRoot()}. A delete ` +
          `that names no location acts on ${projectRoot()}, which holds no copy of "${ID}". To ` +
          `remove the copy at ${profileRoot()}, send the same call with location:"profile". ` +
          `Nothing was deleted.`
      );
      expect(everyLocation()).toEqual(before);
    });

    const NOT_FOUND: Record<TypeName, string> = {
      prompt: '❌ Prompt not found: ghost. Nothing was removed.',
      gate: `❌ Gate not found: 'ghost'. Nothing was removed.`,
      framework: `Error: Framework 'ghost' not found. Nothing was removed.`,
      category: `❌ Category not found: 'ghost'. Nothing was changed.`,
    };

    it('refuses an id that no location holds, and one that leaves the folder', async () => {
      await start();

      const ghost = await remove({ id: 'ghost' });
      const escaping = await remove({ id: '../../escape' });

      expect(ghost.isError).toBe(true);
      expect(textOf(ghost)).toBe(NOT_FOUND[rig.type]);
      expect(escaping.isError).toBe(true);
      expect(textOf(escaping)).toContain('Refusing to write outside the resource root');
    });

    if (rig.plantRefused !== undefined) {
      const plantRefused = rig.plantRefused;
      it('removes a file the loader refused in the default folder; the serving copy stays', async () => {
        await plantRefused(projectRoot(), ID);
        await rig.plant(profileRoot(), ID, 'PROFILE');
        await start();

        const response = await remove({});

        expect(response.isError).toBe(false);
        expect(firstLine(response)).toBe(
          `Removed the file the server refused to load for "${ID}" at ` +
            `${rig.entry(projectRoot(), ID)}. This project was serving the copy at ` +
            `${profileRoot()} and still is.`
        );
        expect((await inspected()).isError).toBe(false);
      });
    }
  });

  if (rig.type === 'prompt') {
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
    const BREAKS =
      '⚠️ **Warning**: This prompt is referenced by 1 other prompts:\n- Uses Foo (uses_foo)\n\n' +
      'Deleting will break these chain references.';

    it.each([
      ['a delete that names the location', { location: 'project' }],
      ['a delete that names none', {}],
    ])('lists the chains that run its last copy in %s', async (_case, fields) => {
      await rig.plant(projectRoot(), ID, 'PROJECT');
      await plantChain(projectRoot());
      await start();

      const response = await remove(fields);

      expect(response.isError).toBe(false);
      expect(textOf(response)).toContain(`\n\n${BREAKS}\n\n`);
    });

    it('lists no chain while another location serves the prompt, then lists it for the last copy', async () => {
      await rig.plant(projectRoot(), ID, 'PROJECT');
      await rig.plant(profileRoot(), ID, 'PROFILE');
      await plantChain(projectRoot());
      await start();

      const first = await remove({ location: 'project' });
      const last = await remove({ location: 'profile' });

      expect(first.isError).toBe(false);
      expect(textOf(first)).not.toContain('Uses Foo');
      expect(last.isError).toBe(false);
      expect(textOf(last)).toContain(`\n\n${BREAKS}\n\n`);
    });

    /** A prompt `id` whose chain steps run `steps`, in the category folder under `root`. */
    const plantRunner = (root: string, id: string, steps: readonly string[]): Promise<void> =>
      writeFiles(path.join(root, CATEGORY, id), {
        'prompt.yaml': [
          `id: ${id.split('/').at(-1)}`,
          `name: Runs ${id}`,
          `category: ${CATEGORY}`,
          'description: a chain',
          'userMessageTemplateFile: user-message.md',
          'chainSteps:',
          ...steps.map((step) => `  - promptId: ${step}\n    stepName: ${step}`),
          '',
        ].join('\n'),
        'user-message.md': 'chain body\n',
      });

    /** The chain {@link ID} with its own step `foo/inner`. */
    async function plantTwoLevelChain(root: string): Promise<void> {
      await plantRunner(root, ID, [`${ID}/inner`]);
      await writeFiles(path.join(root, CATEGORY, ID, 'inner'), {
        'prompt.yaml': `id: inner\nname: Inner\ncategory: ${CATEGORY}\ndescription: a step\nuserMessageTemplateFile: user-message.md\n`,
        'user-message.md': 'step body\n',
      });
    }

    it('warns of a prompt that runs a step inside the deleted chain, naming the step', async () => {
      await plantTwoLevelChain(projectRoot());
      await plantRunner(projectRoot(), 'borrower', [`${ID}/inner`]);
      await start();
      const named =
        'reference it and would break:\n- Runs borrower (borrower), which runs foo/inner';

      const previewed = await call({ action: 'preview', preview_action: 'delete', id: ID });
      const refused = await remove({ location: 'project', confirm: undefined });
      const removed = await remove({});

      expect(textOf(previewed)).toContain(`⚠️ 1 prompt(s) ${named}`);
      expect(textOf(refused)).toContain(`⚠️ 1 prompt(s) ${named}`);
      expect(removed.isError).toBe(false);
      // The chain itself runs its own step and goes with it, so it is not one that breaks.
      expect(textOf(removed)).toContain(
        '⚠️ **Warning**: This prompt is referenced by 1 other prompts:\n' +
          '- Runs borrower (borrower), which runs foo/inner\n\n'
      );
    });

    it('warns of it when another location still serves the chain but holds no copy of the step', async () => {
      await plantTwoLevelChain(projectRoot());
      await rig.plant(profileRoot(), ID, 'PROFILE');
      await plantRunner(projectRoot(), 'borrower', [`${ID}/inner`]);
      await plantRunner(projectRoot(), 'uses_chain', [ID]);
      await start();

      const removed = await remove({ location: 'project' });

      expect(removed.isError).toBe(false);
      expect(textOf(removed)).toContain('- Runs borrower (borrower), which runs foo/inner');
      expect(textOf(removed)).not.toContain('uses_chain');
    });

    it('warns of nothing when another location holds the whole chain', async () => {
      await plantTwoLevelChain(projectRoot());
      await plantTwoLevelChain(profileRoot());
      await plantRunner(projectRoot(), 'borrower', [`${ID}/inner`]);
      await start();

      const removed = await remove({ location: 'project' });

      expect(removed.isError).toBe(false);
      expect(textOf(removed)).not.toContain('borrower');
    });

    const shelf = (root: string): string => path.join(root, CATEGORY);
    const FOLDER_GONE = '🗂️ Removed the empty category folder: ';

    describe.each([
      ['names the location', { location: 'project' }],
      ['names none', {}],
    ])('that %s', (_case, fields) => {
      it('removes the category folder it leaves empty and says so, and no folder above it', async () => {
        await rig.plant(projectRoot(), ID, 'PROJECT');
        await rig.plant(profileRoot(), ID, 'PROFILE');
        await start();
        const profileBefore = hashedTree(profileRoot());

        const response = await remove(fields);

        expect(response.isError).toBe(false);
        expect(textOf(response)).toContain(`\n\n${FOLDER_GONE}${shelf(projectRoot())}\n\n`);
        expect(existsSync(shelf(projectRoot()))).toBe(false);
        expect(existsSync(projectRoot())).toBe(true);
        expect(hashedTree(profileRoot())).toEqual(profileBefore);
      });

      it.each([
        ['another prompt', `${SIBLING}/prompt.yaml`],
        ['the category declaration', 'category.yaml'],
        ['a file of no known kind', 'notes.txt'],
        ['a hidden file', '.keep'],
      ])(
        'keeps a category folder that still holds %s, and says nothing of it',
        async (_held, name) => {
          await rig.plant(projectRoot(), ID, 'PROJECT');
          await writeFiles(shelf(projectRoot()), { [name]: 'held back\n' });
          await start();
          const held = { [name]: hashedTree(shelf(projectRoot()))[name] };

          const response = await remove(fields);

          expect(response.isError).toBe(false);
          expect(existsSync(rig.entry(projectRoot(), ID))).toBe(false);
          expect(textOf(response)).not.toContain(FOLDER_GONE);
          expect(hashedTree(shelf(projectRoot()))).toEqual(held);
        }
      );
    });

    it('leaves the folder a chain step sat in, which is no category folder, even when empty', async () => {
      await rig.plant(projectRoot(), `parent/${ID}`, 'PROJECT');
      await start();

      const response = await remove({ id: `parent/${ID}` });

      expect(response.isError).toBe(false);
      expect(readdirSync(path.join(shelf(projectRoot()), 'parent'))).toEqual([]);
      expect(textOf(response)).not.toContain(FOLDER_GONE);
    });

    // Root may remove a folder from a read-only one, so the failure cannot be produced as root.
    const unlessRoot = process.getuid?.() === 0 ? it.skip : it;
    unlessRoot(
      'puts the category folder back with the prompt when removing the folder fails',
      async () => {
        await rig.plant(projectRoot(), ID, 'PROJECT');
        await start();
        const before = everyLocation();
        await chmod(projectRoot(), 0o555);

        const response = await remove({});
        await chmod(projectRoot(), 0o755);

        expect(response.isError).toBe(true);
        expect(textOf(response)).toContain('failed and was rolled back');
        expect(everyLocation()).toEqual(before);
      }
    );

    const UNCONFIRMED =
      `Prompt "${ID}" was not deleted: a delete that names a location removes files; ` +
      `re-send it with confirm: true. Nothing was deleted.`;

    it('names the chains its last copy runs when the delete is refused for want of confirm', async () => {
      await rig.plant(projectRoot(), ID, 'PROJECT');
      await plantChain(projectRoot());
      await start();
      const before = everyLocation();

      const refused = await remove({ location: 'project', confirm: undefined });

      const preview = await call({
        action: 'preview',
        preview_action: 'delete',
        id: ID,
        location: 'project',
      });
      const warning = '⚠️ 1 prompt(s) reference it and would break:\n- Uses Foo (uses_foo)';
      expect(refused.isError).toBe(true);
      expect(textOf(refused)).toBe(`${UNCONFIRMED}\n\n${warning}`);
      expect(textOf(preview)).toContain(warning);
      expect(everyLocation()).toEqual(before);
    });

    it('names no chain in that refusal while another location would still serve the prompt', async () => {
      await rig.plant(projectRoot(), ID, 'PROJECT');
      await rig.plant(profileRoot(), ID, 'PROFILE');
      await plantChain(projectRoot());
      await start();

      for (const location of ['project', 'profile']) {
        const refused = await remove({ location, confirm: undefined });
        expect(refused.isError).toBe(true);
        expect(textOf(refused)).toBe(UNCONFIRMED);
      }
    });
  }
});

describe('a prompt delete that names a location, through the router', () => {
  let scratch: string;
  let locations: ResourceLocationScope;
  let db: SqliteEngine;

  afterEach(async () => {
    locations.cleanup();
    await db.shutdown();
    await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
  });

  it('reaches the prompt handler; a chain step id removes that step alone, as an unnamed delete does', async () => {
    scratch = testScratchPath('resource-delete-location-router');
    const project = path.join(scratch, 'project');
    const workspace = path.join(scratch, 'profile');
    const packageRoot = path.join(scratch, 'package');
    const profileRoot = path.join(workspace, 'resources', 'prompts');
    await mkdir(path.join(project, '.claude-prompts', 'resources', 'prompts'), { recursive: true });
    await mkdir(path.join(packageRoot, 'resources', 'prompts'), { recursive: true });
    await promptRig.plant(profileRoot, ID, 'PROFILE');
    await writeFiles(path.join(profileRoot, CATEGORY, ID, 'step_one'), {
      'prompt.yaml': `id: step_one\nname: Step One\ncategory: ${CATEGORY}\ndescription: a step\nuserMessageTemplateFile: user-message.md\n`,
      'user-message.md': 'step body\n',
    });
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
    db = await SqliteEngine.getInstance(logger, {
      dbPath: path.join(scratch, 'runtime-state', 'state.db'),
    });
    await db.initialize();
    const call = await promptRig.start({
      configManager: loader as unknown as ConfigManager,
      resolver,
      db,
    });
    const router = createResourceManagerRouter({
      logger,
      promptResourceHandler: { handleAction: (args: never) => call(args) } as never,
      gateManager: { handleAction: jest.fn() } as never,
      frameworkManager: { handleAction: jest.fn() } as never,
      categoryManager: { handleAction: jest.fn() } as never,
    });
    const parentFiles = (): Record<string, string> =>
      Object.fromEntries(
        Object.entries(hashedTree(path.join(profileRoot, CATEGORY, ID))).filter(
          ([file]) => !file.startsWith('step_one')
        )
      );
    const parentBefore = parentFiles();

    const step = await router.handleAction(
      {
        resource_type: 'prompt',
        action: 'delete',
        id: `${ID}/step_one`,
        location: 'profile',
        confirm: true,
      } as ResourceManagerInput,
      {}
    );
    expect(step.isError).toBe(false);
    expect(firstLine(step)).toBe(
      `Removed the copy of "${ID}/step_one" at ${path.join(profileRoot, CATEGORY, ID, 'step_one')}. ` +
        `Nothing serves "${ID}/step_one" any more.`
    );
    expect(existsSync(path.join(profileRoot, CATEGORY, ID, 'step_one'))).toBe(false);
    expect(parentFiles()).toEqual(parentBefore);

    const whole = await router.handleAction(
      {
        resource_type: 'prompt',
        action: 'delete',
        id: ID,
        location: 'profile',
        confirm: true,
      } as ResourceManagerInput,
      {}
    );
    expect(whole.isError).toBe(false);
    expect(firstLine(whole)).toBe(
      `Removed the copy of "${ID}" at ${path.join(profileRoot, CATEGORY, ID)}. ` +
        `Nothing serves "${ID}" any more.`
    );
  });
});

/** Category specifics: the declaration alone, never the prompts filed in its folder. */
describe('a category delete that names a location', () => {
  let scratch: string;
  let locations: ResourceLocationScope;
  let db: SqliteEngine;

  afterEach(async () => {
    locations.cleanup();
    await db.shutdown();
    await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
  });

  it("removes only the location's category.yaml and leaves the prompts and the folder", async () => {
    scratch = testScratchPath('resource-delete-location-category-prompts');
    const project = path.join(scratch, 'project');
    const workspace = path.join(scratch, 'profile');
    const packageRoot = path.join(scratch, 'package');
    const projectRoot = path.join(project, '.claude-prompts', 'resources', 'prompts');
    const profileRoot = path.join(workspace, 'resources', 'prompts');
    await mkdir(projectRoot, { recursive: true });
    await mkdir(path.join(packageRoot, 'resources', 'prompts'), { recursive: true });
    await categoryRig.plant(projectRoot, CATEGORY, 'PROJECT');
    await categoryRig.plant(profileRoot, CATEGORY, 'PROFILE');
    await promptRig.plant(profileRoot, 'filed_prompt', 'FILED');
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
    db = await SqliteEngine.getInstance(logger, {
      dbPath: path.join(scratch, 'runtime-state', 'state.db'),
    });
    await db.initialize();
    const call = await categoryRig.start({
      configManager: loader as unknown as ConfigManager,
      resolver,
      db,
    });
    const promptBefore = hashedTree(path.join(profileRoot, CATEGORY, 'filed_prompt'));
    const projectBefore = hashedTree(projectRoot);

    const response = await call({
      action: 'delete',
      id: CATEGORY,
      location: 'profile',
      confirm: true,
    });

    expect(response.isError).toBe(false);
    expect(existsSync(path.join(profileRoot, CATEGORY, 'category.yaml'))).toBe(false);
    expect(hashedTree(path.join(profileRoot, CATEGORY, 'filed_prompt'))).toEqual(promptBefore);
    expect(hashedTree(projectRoot)).toEqual(projectBefore);
    expect(textOf(response)).toContain(
      `📦 1 prompt(s) in ${path.join(profileRoot, CATEGORY)} were NOT removed`
    );
  });
});

/** An entry that is a symbolic link is not "this location's copy": refused, the link and its target kept. */
describe('a gate delete that names a location whose entry is a symbolic link', () => {
  let scratch: string;
  let locations: ResourceLocationScope;
  let db: SqliteEngine;

  afterEach(async () => {
    locations.cleanup();
    await db.shutdown();
    await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
  });

  it('is refused, and neither the link nor the folder it points to is removed', async () => {
    scratch = testScratchPath('resource-delete-location-symlink');
    const project = path.join(scratch, 'project');
    const workspace = path.join(scratch, 'profile');
    const packageRoot = path.join(scratch, 'package');
    const profileRoot = path.join(workspace, 'resources', 'gates');
    const elsewhere = path.join(scratch, 'elsewhere');
    await mkdir(path.join(project, '.claude-prompts', 'resources', 'gates'), { recursive: true });
    await mkdir(path.join(packageRoot, 'resources', 'gates'), { recursive: true });
    await mkdir(profileRoot, { recursive: true });
    await gateRig.plant(elsewhere, ID, 'ELSEWHERE');
    await symlink(path.join(elsewhere, ID), path.join(profileRoot, ID), 'dir');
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
    db = await SqliteEngine.getInstance(logger, {
      dbPath: path.join(scratch, 'runtime-state', 'state.db'),
    });
    await db.initialize();
    const call = await gateRig.start({
      configManager: loader as unknown as ConfigManager,
      resolver,
      db,
    });
    const targetBefore = hashedTree(path.join(elsewhere, ID));

    const response = await call({ action: 'delete', id: ID, location: 'profile', confirm: true });

    expect(response.isError).toBe(true);
    expect(textOf(response)).toBe(
      `Gate "${ID}" was not deleted: ${path.join(profileRoot, ID)} is a symbolic link, so ` +
        `removing it would not remove the copy it points to. Nothing was deleted.`
    );
    expect(existsSync(path.join(profileRoot, ID))).toBe(true);
    expect(hashedTree(path.join(elsewhere, ID))).toEqual(targetBefore);
  });
});

/**
 * A named delete of a framework an unnamed delete protects (shipped, or the configured default):
 * the fork a named location holds is removed while another location still serves the framework,
 * and refused, with nothing removed, when it is the last copy that serves it.
 */
describe('a framework delete, for a shipped or default framework', () => {
  const SHIPPED = 'cageerf';
  let scratch: string;
  let project: string;
  let workspace: string;
  let packageRoot: string;
  let locations: ResourceLocationScope;
  let db: SqliteEngine;
  let configManager: ConfigManager;

  const projectRoot = (): string =>
    path.join(project, '.claude-prompts', 'resources', 'frameworks');
  const profileRoot = (): string => path.join(workspace, 'resources', 'frameworks');
  const bundledRoot = (): string => path.join(packageRoot, 'resources', 'frameworks');
  const everyLocation = (): Record<string, Record<string, string>> => ({
    project: hashedTree(projectRoot()),
    profile: hashedTree(profileRoot()),
    bundled: hashedTree(bundledRoot()),
  });

  beforeEach(async () => {
    scratch = testScratchPath('resource-delete-location-protected-framework');
    project = path.join(scratch, 'project');
    workspace = path.join(scratch, 'profile');
    packageRoot = path.join(scratch, 'package');
    await mkdir(projectRoot(), { recursive: true });
    await mkdir(profileRoot(), { recursive: true });
    await mkdir(bundledRoot(), { recursive: true });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    locations.cleanup();
    await db.shutdown();
    await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
  });

  /** Start the framework handler; `defaultFramework` replaces the configured default when given. */
  async function start(defaultFramework?: string): Promise<Call> {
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
    if (defaultFramework !== undefined) {
      const configured = configManager.getFrameworksConfig();
      jest
        .spyOn(configManager, 'getFrameworksConfig')
        .mockReturnValue({ ...configured, defaultFramework });
    }
    db = await SqliteEngine.getInstance(logger, {
      dbPath: path.join(scratch, 'runtime-state', 'state.db'),
    });
    await db.initialize();
    return frameworkRig.start({ configManager, resolver, db });
  }

  it('removes the profile fork of a shipped framework, and the shipped copy serves again', async () => {
    await frameworkRig.plant(profileRoot(), SHIPPED, 'FORK');
    await frameworkRig.plant(bundledRoot(), SHIPPED, 'SHIPPED');
    const call = await start();
    const bundledBefore = hashedTree(bundledRoot());

    const response = await call({
      action: 'delete',
      id: SHIPPED,
      location: 'profile',
      confirm: true,
    });

    expect(response.isError).toBe(false);
    expect(firstLine(response)).toBe(
      `Removed the copy of "${SHIPPED}" at ${path.join(profileRoot(), SHIPPED)}. "${SHIPPED}" is ` +
        `now served from ${bundledRoot()}, the copy that ships with the server.`
    );
    expect(textOf(response)).toContain(`🔄 Framework re-registered from ${bundledRoot()}`);
    expect(existsSync(path.join(profileRoot(), SHIPPED))).toBe(false);
    expect(hashedTree(bundledRoot())).toEqual(bundledBefore);
  });

  it('refuses to remove the one copy of a shipped framework that is the default, deleting nothing', async () => {
    await frameworkRig.plant(profileRoot(), SHIPPED, 'ONLY');
    const call = await start();
    expect(configManager.getFrameworksConfig().defaultFramework.toLowerCase()).toBe(SHIPPED);
    const before = everyLocation();

    const response = await call({
      action: 'delete',
      id: SHIPPED,
      location: 'profile',
      confirm: true,
    });

    expect(response.isError).toBe(true);
    expect(textOf(response)).toBe(
      `Framework "${SHIPPED}" was not deleted: it ships with the server, and no other location ` +
        `holds a copy of "${SHIPPED}" that would serve it afterwards. Nothing was deleted.`
    );
    expect(everyLocation()).toEqual(before);
  });

  it('refuses to remove the one copy of the configured default framework, deleting nothing', async () => {
    await frameworkRig.plant(profileRoot(), ID, 'ONLY');
    const call = await start(ID);
    const before = everyLocation();

    const response = await call({ action: 'delete', id: ID, location: 'profile', confirm: true });

    expect(response.isError).toBe(true);
    expect(textOf(response)).toBe(
      `Framework "${ID}" was not deleted: it is the configured default framework ` +
        `(frameworks.defaultFramework), which the active framework falls back to when its ` +
        `framework is removed, and no other location holds a copy of "${ID}" that would serve ` +
        `it afterwards. Nothing was deleted.`
    );
    expect(everyLocation()).toEqual(before);
  });

  it('removes the profile fork of the configured default framework while the project serves it', async () => {
    await frameworkRig.plant(projectRoot(), ID, 'PROJECT');
    await frameworkRig.plant(profileRoot(), ID, 'PROFILE');
    const call = await start(ID);
    const projectBefore = hashedTree(projectRoot());

    const response = await call({ action: 'delete', id: ID, location: 'profile', confirm: true });

    expect(response.isError).toBe(false);
    expect(firstLine(response)).toBe(
      `Removed the copy of "${ID}" at ${path.join(profileRoot(), ID)}. This project was serving ` +
        `the copy at ${projectRoot()} and still is.`
    );
    expect(existsSync(path.join(profileRoot(), ID))).toBe(false);
    expect(hashedTree(projectRoot())).toEqual(projectBefore);
  });

  it('refuses an unnamed delete of the one copy of a shipped framework, deleting nothing', async () => {
    await frameworkRig.plant(projectRoot(), SHIPPED, 'FORK');
    const call = await start();
    const before = everyLocation();

    const response = await call({ action: 'delete', id: SHIPPED, confirm: true });

    expect(response.isError).toBe(true);
    expect(textOf(response)).toBe(
      `Error: Cannot delete framework '${SHIPPED}': it ships with the server and is served from ` +
        `${path.join(projectRoot(), SHIPPED)}, which is read-only for deletion: no other location ` +
        `holds a copy that would serve it afterwards. Only frameworks you created can be deleted ` +
        `outright. To change how it behaves, update it instead. Nothing was removed.`
    );
    expect(everyLocation()).toEqual(before);
  });

  it('removes the default fork of a shipped framework when the delete names no location', async () => {
    await frameworkRig.plant(projectRoot(), SHIPPED, 'FORK');
    await frameworkRig.plant(bundledRoot(), SHIPPED, 'SHIPPED');
    const call = await start();
    const bundledBefore = hashedTree(bundledRoot());

    const response = await call({ action: 'delete', id: SHIPPED, confirm: true });

    expect(response.isError).toBe(false);
    expect(textOf(response)).toContain(`🔄 Framework re-registered from ${bundledRoot()}`);
    expect(existsSync(path.join(projectRoot(), SHIPPED))).toBe(false);
    expect(hashedTree(bundledRoot())).toEqual(bundledBefore);
  });
});
