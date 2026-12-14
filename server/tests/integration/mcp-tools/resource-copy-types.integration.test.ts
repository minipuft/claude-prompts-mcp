// @lifecycle canonical - A gate, framework or category copy places the resource in the location the call names, or writes nothing.
/**
 * `resource_manager(resource_type:"gate"|"framework"|"category", action:"copy", id, location,
 * from_location?)` places a copy of the resource in the location `location` names, read from
 * `from_location` or from the location serving the id: a gate's or a framework's whole folder, a
 * category's `category.yaml` alone (never the prompts filed in its folder). The reply leads with
 * the forecast a prompt copy leads with, names the copy the registry serves afterwards, and ends
 * with the write receipt and the `saved:` line. One version row records the copy, and a gate copy
 * writes one change-log row. Every refusal writes nothing, and a failure part-way through the copy
 * leaves nothing behind.
 *
 * Driven through the real router, the type's real handler and loader over every root, the real
 * `ConfigLoader` and `PathResolver` (project discovery on), the real copy transaction, and a real
 * `VersionHistoryService` over SQLite, in a scratch folder holding project, profile and package
 * roots. Every "nothing was written" is asserted on a layout where the same call without the
 * refusal writes into the location it names (the first case of each type).
 *
 * Classification: Integration (real router, real resolver, real loaders, real files, real SQLite).
 */

import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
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
import { setResourceChangeLog } from '../../../src/shared/core/resource-change-log.js';
import { withResourceLocations } from '../../helpers/resource-locations.js';
import { testScratchPath } from '../../helpers/scratch-path.js';

import type { ResourceManagerInput } from '../../../src/mcp/tools/resource-manager/core/types.js';
import type { ConfigManager, Logger, ToolResponse } from '../../../src/shared/types/index.js';
import type { ResourceLocationScope } from '../../helpers/resource-locations.js';

const logger: Logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

const ID = 'foo';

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

async function writeFiles(dir: string, files: Record<string, string | Buffer>): Promise<void> {
  for (const [name, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await writeFile(path.join(dir, name), content);
  }
}

type Call = (args: Record<string, unknown>) => Promise<ToolResponse>;

interface Env {
  configManager: ConfigManager;
  resolver: PathResolver;
  db: SqliteEngine;
}

/** A started type: its calls through the router, and the root its registry serves the id from. */
interface Started {
  call: Call;
  servedFrom: () => string | undefined;
}

type TypeName = 'gate' | 'framework' | 'category';

/** One type: where its copy of an id sits under a type folder, how to plant one, how to start it. */
interface Rig {
  type: TypeName;
  label: string;
  typeDir: 'prompts' | 'gates' | 'frameworks';
  /** The entry a copy places: a folder, or a category's one file. */
  entry: (root: string, id: string) => string;
  /** The file a copy's `saved:` line names. */
  entryFile: (root: string, id: string) => string;
  /** The registry's follow-up line, naming the copy that serves. */
  registryLine: (served: string) => string;
  plant: (root: string, id: string, marker: string) => Promise<void>;
  start: (env: Env) => Promise<Started>;
}

function routerFor(handlers: { gate?: unknown; framework?: unknown; category?: unknown }): Call {
  const router = createResourceManagerRouter({
    logger,
    promptResourceHandler: { handleAction: jest.fn() } as never,
    gateManager: (handlers.gate ?? { handleAction: jest.fn() }) as never,
    frameworkManager: (handlers.framework ?? { handleAction: jest.fn() }) as never,
    categoryManager: (handlers.category ?? { handleAction: jest.fn() }) as never,
  });
  return (args) => router.handleAction(args as ResourceManagerInput, {});
}

const gateRig: Rig = {
  type: 'gate',
  label: 'Gate',
  typeDir: 'gates',
  entry: (root, id) => path.join(root, id),
  entryFile: (root, id) => path.join(root, id, 'gate.yaml'),
  registryLine: (served) => `🔄 Gate reloaded in the registry from ${served}`,
  plant: (root, id, marker) =>
    writeFiles(path.join(root, id), {
      'gate.yaml': [
        `id: ${id}`,
        `name: ${marker} Gate`,
        'type: validation',
        `description: the ${marker} description`,
        'guidanceFile: guidance.md',
        '',
      ].join('\n'),
      'guidance.md': `${marker} guidance\n`,
      'examples/pass.md': `${marker} example\n`,
      'notes/blob.bin': Buffer.from([0, 255, 13, 10, 7, 128]),
    }),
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
    return {
      call: routerFor({ gate: handler }),
      servedFrom: () => gateManager.getGateRegistry().getGuide(ID)?.getDefinition().sourceRoot,
    };
  },
};

const frameworkRig: Rig = {
  type: 'framework',
  label: 'Framework',
  typeDir: 'frameworks',
  entry: (root, id) => path.join(root, id),
  entryFile: (root, id) => path.join(root, id, 'framework.yaml'),
  registryLine: (served) => `🔄 Framework re-registered from ${served}`,
  plant: (root, id, marker) =>
    writeFiles(path.join(root, id), {
      'framework.yaml': [
        `id: ${id}`,
        `name: ${marker} Framework`,
        'type: SHARED',
        'version: 1.0.0',
        'enabled: true',
        `description: the ${marker} description`,
        `systemPromptGuidance: ${marker} guidance`,
        'phasesFile: phases.yaml',
        '',
      ].join('\n'),
      'phases.yaml': `phases:\n  - id: step\n    name: ${marker} step\n    description: a step\n`,
      'notes/readme.md': `${marker} notes\n`,
      'notes/blob.bin': Buffer.from([0, 255, 13, 10, 7, 128]),
    }),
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
    return {
      call: routerFor({ framework: handler }),
      servedFrom: () => frameworkManager.getFramework(ID)?.sourceRoot,
    };
  },
};

const categoryRig: Rig = {
  type: 'category',
  label: 'Category',
  typeDir: 'prompts',
  entry: (root, id) => path.join(root, id, 'category.yaml'),
  entryFile: (root, id) => path.join(root, id, 'category.yaml'),
  registryLine: (served) => `🔄 Prompt data reloaded; "${ID}" is declared from ${served}`,
  plant: (root, id, marker) =>
    writeFiles(path.join(root, id), {
      'category.yaml': `id: ${id}\nname: ${marker} Category\ndescription: the ${marker} shelf\n`,
    }),
  start: async ({ configManager, resolver, db }) => {
    let refreshes = 0;
    const handler = new CategoryToolHandler({
      logger,
      configManager,
      onRefresh: async () => {
        refreshes += 1;
        await reloadPromptData({
          configManager,
          promptManager: new PromptAssetManager(
            logger,
            new TextReferenceStore(logger),
            new ConversationStore(logger),
            configManager
          ),
        });
      },
      resourceFileLocator: createResourceFileLocator(resolver),
    });
    handler.setDatabasePort(db);
    // A category has no per-id registry: the refresh that rebuilds the list is its registration.
    return { call: routerFor({ category: handler }), servedFrom: () => `refreshed ${refreshes}` };
  },
};

const RIGS: readonly Rig[] = [gateRig, frameworkRig, categoryRig];

/** A scratch install: project, profile and package roots for one type, and its started handler. */
function scratchInstall(rig: Rig, name: string) {
  const state = {} as {
    scratch: string;
    project: string;
    workspace: string;
    packageRoot: string;
    locations: ResourceLocationScope;
    env: Env;
    started: Started;
    tracker: ResourceChangeTracker;
  };
  const roots = {
    project: (): string => path.join(state.project, '.claude-prompts', 'resources', rig.typeDir),
    profile: (): string => path.join(state.workspace, 'resources', rig.typeDir),
    bundled: (): string => path.join(state.packageRoot, 'resources', rig.typeDir),
  };

  async function prepare(): Promise<void> {
    state.scratch = testScratchPath(`${name}-${rig.type}`);
    state.project = path.join(state.scratch, 'project');
    state.workspace = path.join(state.scratch, 'profile');
    state.packageRoot = path.join(state.scratch, 'package');
    await mkdir(roots.project(), { recursive: true });
    await mkdir(roots.profile(), { recursive: true });
    await mkdir(roots.bundled(), { recursive: true });
  }

  async function start(): Promise<Started> {
    state.locations = withResourceLocations({
      workspace: state.workspace,
      projectDir: state.project,
    });
    const resolver = new PathResolver({
      cli: {},
      packageRoot: state.packageRoot,
      projectDiscovery: true,
      projectLaunch: { env: { CLAUDE_PROJECT_DIR: state.project }, cwd: state.scratch },
    });
    const loader = new ConfigLoader(resolver.getConfigPath(), resolver);
    await loader.loadConfig();
    resolver.readResourceLocationsFrom(() => loader.getConfig().paths);
    const db = await SqliteEngine.getInstance(logger, {
      dbPath: path.join(state.scratch, 'runtime-state', 'state.db'),
    });
    await db.initialize();
    state.tracker = new ResourceChangeTracker(logger, {
      dbPath: path.join(state.scratch, 'runtime-state', 'state.db'),
    });
    await state.tracker.initialize();
    setResourceChangeLog(state.tracker);
    state.env = { configManager: loader as unknown as ConfigManager, resolver, db };
    state.started = await rig.start(state.env);
    return state.started;
  }

  async function cleanup(): Promise<void> {
    jest.restoreAllMocks();
    setResourceChangeLog(undefined);
    state.locations?.cleanup();
    await state.env?.db.shutdown();
    await rm(state.scratch, { recursive: true, force: true, maxRetries: 5 });
  }

  /** Every location's files with their hashes, so a refused call is shown to have written nothing. */
  const everyLocation = (): Record<string, Record<string, string>> => ({
    project: hashedTree(roots.project()),
    profile: hashedTree(roots.profile()),
    bundled: hashedTree(roots.bundled()),
  });

  /** The type's own history service over the same database, as its handler builds one. */
  const historyOf = async (): Promise<Array<{ description?: string }>> => {
    const service = new VersionHistoryService({
      logger,
      configManager: state.env.configManager,
      resourceFileLocator: createResourceFileLocator(state.env.resolver),
    });
    service.setDatabasePort(state.env.db);
    return ((await service.loadHistory(rig.type, ID))?.versions ?? []) as Array<{
      description?: string;
    }>;
  };

  /** The change log's rows, read back from the store. It is written unawaited, so it gets time to land. */
  const changeRows = async (): Promise<Array<Record<string, unknown>>> => {
    await new Promise((resolve) => setTimeout(resolve, 60));
    return (await state.tracker.getChanges()) as unknown as Array<Record<string, unknown>>;
  };

  return { state, roots, prepare, start, cleanup, everyLocation, historyOf, changeRows };
}

/** Make the next transaction fail once its mutation has run, so the rollback is what is observed. */
function failTransactionAfterMutation(): void {
  const original = ResourceMutationTransaction.prototype.run;
  jest.spyOn(ResourceMutationTransaction.prototype, 'run').mockImplementation(function (
    this: ResourceMutationTransaction,
    options
  ) {
    return original.call(this, {
      ...options,
      mutate: async () => {
        await options.mutate();
        throw new Error('injected failure after the copy');
      },
    }) as never;
  });
}

describe.each(RIGS)('a $type copy to a named location', (rig) => {
  const install = scratchInstall(rig, 'resource-copy-types');
  const { roots, everyLocation, historyOf, changeRows } = install;
  let call: Call;

  const copy = (fields: Record<string, unknown>): Promise<ToolResponse> =>
    call({ resource_type: rig.type, action: 'copy', id: ID, ...fields });

  beforeEach(async () => {
    await install.prepare();
  });

  afterEach(async () => {
    await install.cleanup();
  });

  it('copies the bundled copy to the profile byte for byte, and the profile copy serves', async () => {
    await rig.plant(roots.bundled(), ID, 'BUNDLED');
    ({ call } = await install.start());
    const source = rig.entry(roots.bundled(), ID);
    const bundledBefore = hashedTree(roots.bundled());

    const response = await copy({ location: 'profile' });

    expect(response.isError).toBe(false);
    expect(firstLine(response)).toBe(
      `"${ID}" is copied from ${roots.bundled()} into ${roots.profile()}. ` +
        `The new copy at ${roots.profile()} is what is served from then on.`
    );
    const copied = rig.entry(roots.profile(), ID);
    if (rig.type === 'category') {
      expect(readFileSync(copied)).toEqual(readFileSync(source));
    } else {
      expect(hashedTree(copied)).toEqual(hashedTree(source));
      expect(Object.keys(hashedTree(copied))).toContain(path.join('notes', 'blob.bin'));
    }
    expect(hashedTree(roots.bundled())).toEqual(bundledBefore);
    expect(textOf(response)).toContain(rig.registryLine(roots.profile()));
    if (rig.type !== 'category') expect(install.state.started.servedFrom()).toBe(roots.profile());
    expect(lastLine(response)).toBe(`saved: ${rig.entryFile(roots.profile(), ID)}`);
    expect(response.structuredContent).toMatchObject({
      action: 'copy',
      from: roots.bundled(),
      to: roots.profile(),
      served_from: roots.profile(),
      saved: rig.entryFile(roots.profile(), ID),
      mutated: true,
    });
  });

  it("copies the project's copy to the profile and says the project's copy is still served", async () => {
    await rig.plant(roots.project(), ID, 'PROJECT');
    ({ call } = await install.start());

    const response = await copy({ location: 'profile' });

    expect(response.isError).toBe(false);
    expect(firstLine(response)).toBe(
      `"${ID}" is copied from ${roots.project()} into ${roots.profile()}. ` +
        `The write lands, but this project keeps serving the copy at ${roots.project()}, ` +
        `which ranks above ${roots.profile()}.`
    );
    expect(existsSync(rig.entry(roots.profile(), ID))).toBe(true);
    expect(textOf(response)).toContain(rig.registryLine(roots.project()));
    if (rig.type !== 'category') expect(install.state.started.servedFrom()).toBe(roots.project());
    expect(response.structuredContent).toMatchObject({ served_from: roots.project() });
  });

  it('copies from the location from_location names when another location serves the id', async () => {
    await rig.plant(roots.project(), ID, 'PROJECT');
    await rig.plant(roots.bundled(), ID, 'BUNDLED');
    ({ call } = await install.start());

    const response = await copy({ location: 'profile', from_location: 'bundled' });

    expect(response.isError).toBe(false);
    expect(readFileSync(rig.entryFile(roots.profile(), ID), 'utf8')).toContain('BUNDLED');
  });

  it('records one version row naming the source and the destination', async () => {
    await rig.plant(roots.bundled(), ID, 'BUNDLED');
    ({ call } = await install.start());

    const response = await copy({ location: 'profile' });

    const history = await historyOf();
    expect(history).toHaveLength(1);
    expect(history[0]?.description).toBe(
      `Copied via resource_manager from ${roots.bundled()} (location: profile, ${roots.profile()})`
    );
    expect(textOf(response)).toContain('📜 **Version 1** saved');
  });

  it('answers with the write receipt a prompt copy answers with', async () => {
    await rig.plant(roots.bundled(), ID, 'BUNDLED');
    ({ call } = await install.start());

    const response = await copy({ location: 'profile' });

    const placed = rig.entry(roots.profile(), ID);
    const files =
      rig.type === 'category'
        ? [placed]
        : Object.keys(hashedTree(placed)).map((file) => path.join(placed, file));
    const { receipt } = response.structuredContent as {
      receipt: { affected_files: string[] } & Record<string, unknown>;
    };
    expect({ ...receipt, affected_files: [...receipt.affected_files].sort() }).toEqual({
      resource_type: rig.type,
      action: 'copy',
      id: ID,
      config_path: install.state.env.configManager.getConfigPath(),
      server_root: install.state.env.configManager.getServerRoot(),
      resource_root: roots.profile(),
      affected_files: [...files].sort(),
      refresh_status: 'loaded',
      loaded_after_refresh: true,
      current_version: 1,
    });
    expect(textOf(response)).toContain(
      `📍 **Write Receipt**\n- Resource root: \`${roots.profile()}\`\n- Refresh: \`loaded\`\n` +
        `- Current version: \`1\`\n- Affected files:`
    );
  });

  it('says the copy was placed and the history is unchanged when its content is the newest version', async () => {
    await rig.plant(roots.bundled(), ID, 'BUNDLED');
    ({ call } = await install.start());
    expect((await copy({ location: 'profile' })).isError).toBe(false);

    const response = await copy({ location: 'project' });

    expect(response.isError).toBe(false);
    expect(existsSync(rig.entry(roots.project(), ID))).toBe(true);
    expect(await historyOf()).toHaveLength(1);
    expect(textOf(response)).toContain(
      '📜 The copy was placed; its content is what version 1 already holds, so the version ' +
        'history is unchanged (use `action:"history"` to view)'
    );
    expect(textOf(response)).not.toContain('No change to record');
  });

  // The log holds prompt and gate changes only. The gate case shows the probe sees a copy's row, so
  // the other two types' empty log is an absence and not a probe that cannot see.
  const expectedRows = (): unknown[] =>
    rig.type === 'gate'
      ? [
          expect.objectContaining({
            source: 'mcp-tool',
            operation: 'added',
            resourceType: 'gate',
            resourceId: ID,
            filePath: rig.entryFile(roots.profile(), ID),
            reason: `Copied via resource_manager from ${roots.bundled()} (location: profile, ${roots.profile()})`,
          }),
        ]
      : [];

  it(`writes ${rig.type === 'gate' ? 'one change-log row naming the source and the destination' : 'no change-log row'}, and none when refused`, async () => {
    await rig.plant(roots.bundled(), ID, 'BUNDLED');
    ({ call } = await install.start());
    expect((await copy({ location: 'bundled' })).isError).toBe(true);
    expect(await changeRows()).toEqual([]);

    expect((await copy({ location: 'profile' })).isError).toBe(false);
    expect(existsSync(rig.entryFile(roots.profile(), ID))).toBe(true);
    expect(await changeRows()).toEqual(expectedRows());

    expect((await copy({ location: 'profile' })).isError).toBe(true);
    expect(await changeRows()).toEqual(expectedRows());
  });

  it('records no version row with skip_version', async () => {
    await rig.plant(roots.bundled(), ID, 'BUNDLED');
    ({ call } = await install.start());

    const response = await copy({ location: 'profile', skip_version: true });

    expect(response.isError).toBe(false);
    expect(await historyOf()).toEqual([]);
  });

  it('refuses the same copy sent twice, and the second leaves every location unchanged', async () => {
    await rig.plant(roots.bundled(), ID, 'BUNDLED');
    ({ call } = await install.start());
    expect((await copy({ location: 'profile' })).isError).toBe(false);
    const before = everyLocation();
    const rowsBefore = (await historyOf()).length;

    const second = await copy({ location: 'profile' });

    expect(second.isError).toBe(true);
    expect(textOf(second)).toBe(
      `${rig.label} "${ID}" was not copied: ${roots.profile()} already holds "${ID}". ` +
        `To change that copy, send action:"update" with location:"profile". Nothing was written.`
    );
    expect(everyLocation()).toEqual(before);
    expect((await historyOf()).length).toBe(rowsBefore);
  });

  it.each([
    [
      'from_location names a location that does not hold the id',
      { location: 'project', from_location: 'profile' },
      `LABEL "${ID}" was not copied: PROFILE does not hold "${ID}". Nothing was written.\n` +
        `The locations that hold "${ID}":\n- bundled (BUNDLED)`,
    ],
    [
      'from_location equals location',
      { location: 'profile', from_location: 'profile' },
      `LABEL "${ID}" was not copied: from_location and location both name PROFILE; a ` +
        `copy needs two different locations. Nothing was written.`,
    ],
    [
      'id names more than one folder',
      { location: 'profile', id: `../${ID}` },
      `LABEL "../${ID}" was not copied: an id names one folder, so it cannot be "." or ".." or ` +
        `contain "/" or "\\". Nothing was written.`,
    ],
  ])('refuses a copy whose %s, writing nothing', async (_case, fields, expected) => {
    await rig.plant(roots.bundled(), ID, 'BUNDLED');
    ({ call } = await install.start());
    const before = everyLocation();

    const response = await copy(fields);

    expect(response.isError).toBe(true);
    expect(textOf(response)).toBe(
      expected
        .replaceAll('LABEL', rig.label)
        .replaceAll('PROFILE', roots.profile())
        .replaceAll('BUNDLED', roots.bundled())
    );
    expect(everyLocation()).toEqual(before);
    expect(await historyOf()).toEqual([]);
  });

  it('refuses a copy that names no location, listing the locations it may name', async () => {
    await rig.plant(roots.bundled(), ID, 'BUNDLED');
    ({ call } = await install.start());
    const before = everyLocation();

    const response = await copy({});

    expect(response.isError).toBe(true);
    expect(textOf(response)).toBe(
      `${rig.label} "${ID}" was not copied: a copy names its destination in 'location'. ` +
        `Nothing was written.\nThe locations you may name:\n` +
        `- project (${roots.project()}) (default): does not hold "${ID}"\n` +
        `- profile (${roots.profile()}): does not hold "${ID}"`
    );
    expect(everyLocation()).toEqual(before);
  });

  it.each([
    ['an unlisted folder', '/nowhere/at/all', 'that folder is not one of the locations'],
    ['the package folder, which is not the default', 'bundled', "server's own resources folder"],
  ])('refuses a copy whose location is %s, writing nothing', async (_case, location, reason) => {
    await rig.plant(roots.project(), ID, 'PROJECT');
    ({ call } = await install.start());
    const before = everyLocation();

    const response = await copy({ location });

    expect(response.isError).toBe(true);
    expect(textOf(response)).toContain(`Cannot write to location "${location}"`);
    expect(textOf(response)).toContain(reason);
    expect(everyLocation()).toEqual(before);
  });

  it('refuses from_location on an action other than copy, before the handler runs', async () => {
    await rig.plant(roots.bundled(), ID, 'BUNDLED');
    ({ call } = await install.start());

    const response = await call({
      resource_type: rig.type,
      action: 'inspect',
      id: ID,
      from_location: 'bundled',
    });

    expect(response.isError).toBe(true);
    expect(textOf(response)).toContain(
      `'from_location' is not read by resource_type:"${rig.type}" action:"inspect" — only by action:"copy"`
    );
  });

  it('leaves nothing at the destination when the copy fails part-way', async () => {
    await rig.plant(roots.bundled(), ID, 'BUNDLED');
    ({ call } = await install.start());
    const before = everyLocation();
    failTransactionAfterMutation();

    const response = await copy({ location: 'profile' });

    expect(response.isError).toBe(true);
    expect(textOf(response)).toBe(
      `❌ The copy of "${ID}" failed and was rolled back: injected failure after the copy`
    );
    expect(everyLocation()).toEqual(before);
    expect(existsSync(path.join(roots.profile(), ID))).toBe(false);
    expect(await historyOf()).toEqual([]);
  });

  it('leaves nothing at the destination when the version row cannot be saved', async () => {
    await rig.plant(roots.bundled(), ID, 'BUNDLED');
    ({ call } = await install.start());
    const before = everyLocation();
    jest
      .spyOn(VersionHistoryService.prototype, 'saveVersion')
      .mockRejectedValue(new Error('injected save failure'));

    const response = await copy({ location: 'profile' });

    expect(response.isError).toBe(true);
    expect(firstLine(response)).toBe(
      `❌ **${rig.label} copy aborted**: the version snapshot could not be saved.`
    );
    expect(everyLocation()).toEqual(before);
  });
});

/** Category specifics: the declaration alone, never the prompts filed in either folder. */
describe('a category copy', () => {
  const install = scratchInstall(categoryRig, 'resource-copy-category-prompts');
  const { roots, everyLocation } = install;

  beforeEach(async () => {
    await install.prepare();
  });

  afterEach(async () => {
    await install.cleanup();
  });

  /** A directory prompt filed in `<root>/<category>/<id>/`. */
  const plantPrompt = (root: string, id: string, marker: string): Promise<void> =>
    writeFiles(path.join(root, ID, id), {
      'prompt.yaml': [
        `id: ${id}`,
        `name: ${marker} Prompt`,
        `category: ${ID}`,
        `description: the ${marker} description`,
        'userMessageTemplateFile: user-message.md',
        '',
      ].join('\n'),
      'user-message.md': `${marker} body\n`,
    });

  it('places category.yaml alone, and the prompts in both folders stay byte for byte', async () => {
    await categoryRig.plant(roots.bundled(), ID, 'BUNDLED');
    await plantPrompt(roots.bundled(), 'filed_prompt', 'FILED');
    await plantPrompt(roots.profile(), 'own_prompt', 'OWN');
    const { call } = await install.start();
    const bundledBefore = hashedTree(roots.bundled());
    const profileBefore = hashedTree(roots.profile());

    const response = await call({
      resource_type: 'category',
      action: 'copy',
      id: ID,
      location: 'profile',
    });

    expect(response.isError).toBe(false);
    expect(textOf(response)).toContain('Copied 1 file(s)');
    expect(hashedTree(roots.bundled())).toEqual(bundledBefore);
    expect(hashedTree(roots.profile())).toEqual({
      ...profileBefore,
      [path.join(ID, 'category.yaml')]: bundledBefore[path.join(ID, 'category.yaml')],
    });
    expect(existsSync(path.join(roots.profile(), ID, 'filed_prompt'))).toBe(false);
  });

  it('creates the folder with category.yaml alone when the destination has none', async () => {
    await categoryRig.plant(roots.bundled(), ID, 'BUNDLED');
    await plantPrompt(roots.bundled(), 'filed_prompt', 'FILED');
    const { call } = await install.start();
    const bundledBefore = hashedTree(roots.bundled());
    expect(Object.keys(bundledBefore)).toContain(path.join(ID, 'filed_prompt', 'prompt.yaml'));

    const response = await call({
      resource_type: 'category',
      action: 'copy',
      id: ID,
      location: 'profile',
    });

    expect(response.isError).toBe(false);
    expect(hashedTree(path.join(roots.profile(), ID))).toEqual({
      'category.yaml': bundledBefore[path.join(ID, 'category.yaml')],
    });
    expect(hashedTree(roots.bundled())).toEqual(bundledBefore);
  });

  it('keeps the destination folder and its prompts when the copy fails part-way', async () => {
    await categoryRig.plant(roots.bundled(), ID, 'BUNDLED');
    await plantPrompt(roots.profile(), 'own_prompt', 'OWN');
    const { call } = await install.start();
    const before = everyLocation();
    expect(Object.keys(before.profile).length).toBeGreaterThan(0);
    failTransactionAfterMutation();

    const response = await call({
      resource_type: 'category',
      action: 'copy',
      id: ID,
      location: 'profile',
    });

    expect(response.isError).toBe(true);
    expect(everyLocation()).toEqual(before);
  });
});

/** A grouped gate as the source: where its copy belongs cannot be told, so it is refused. */
describe('a grouped gate copy', () => {
  const install = scratchInstall(gateRig, 'resource-copy-grouped-gate');
  const { roots, everyLocation } = install;

  beforeEach(async () => {
    await install.prepare();
  });

  afterEach(async () => {
    await install.cleanup();
  });

  it('is refused, naming the group folder, and writes nothing', async () => {
    await gateRig.plant(path.join(roots.bundled(), 'quality'), ID, 'GROUPED');
    const { call, servedFrom } = await install.start();
    expect(servedFrom()).toBe(path.join(roots.bundled(), 'quality'));
    const before = everyLocation();

    const response = await call({
      resource_type: 'gate',
      action: 'copy',
      id: ID,
      location: 'profile',
    });

    expect(response.isError).toBe(true);
    expect(textOf(response)).toBe(
      `Gate "${ID}" was not copied: it is held inside a group folder ` +
        `(${path.join(roots.bundled(), 'quality')}), and where a copy of a grouped gate belongs ` +
        `cannot be told exactly. Copy its folder by hand. Nothing was written.`
    );
    expect(everyLocation()).toEqual(before);
  });

  it('copies the flat copy another location holds, when the grouped one is not the source', async () => {
    await gateRig.plant(path.join(roots.bundled(), 'quality'), ID, 'GROUPED');
    await gateRig.plant(roots.project(), ID, 'FLAT');
    const { call } = await install.start();
    const { project, bundled } = everyLocation();

    const response = await call({
      resource_type: 'gate',
      action: 'copy',
      id: ID,
      location: 'profile',
    });

    expect(response.isError).toBe(false);
    expect(everyLocation()).toEqual({ project, bundled, profile: project });
  });

  it('is refused when from_location names the grouped copy, though another location holds a flat one', async () => {
    await gateRig.plant(path.join(roots.profile(), 'quality'), ID, 'GROUPED');
    await gateRig.plant(roots.bundled(), ID, 'FLAT');
    const { call } = await install.start();
    const before = everyLocation();

    const response = await call({
      resource_type: 'gate',
      action: 'copy',
      id: ID,
      location: 'project',
      from_location: 'profile',
    });

    expect(response.isError).toBe(true);
    expect(textOf(response)).toContain(
      `it is held inside a group folder (${path.join(roots.profile(), 'quality')})`
    );
    expect(everyLocation()).toEqual(before);
  });

  it('is refused into a location that already holds the gate in a group folder', async () => {
    await gateRig.plant(path.join(roots.profile(), 'quality'), ID, 'GROUPED');
    await gateRig.plant(roots.bundled(), ID, 'FLAT');
    const { call } = await install.start();
    const before = everyLocation();

    const response = await call({
      resource_type: 'gate',
      action: 'copy',
      id: ID,
      location: 'profile',
      from_location: 'bundled',
    });

    expect(response.isError).toBe(true);
    expect(textOf(response)).toContain(`${roots.profile()} already holds "${ID}".`);
    expect(everyLocation()).toEqual(before);
  });
});
