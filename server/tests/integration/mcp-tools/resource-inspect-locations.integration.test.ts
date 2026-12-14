// @lifecycle canonical - inspect says where a resource is held and what a write naming no location would do.
/**
 * `resource_manager` `inspect` returns, for prompts, gates, frameworks and categories, the type's
 * location list (`locations[]`, highest precedence first) and `write_forecast`: what an update that
 * names no `location` would do now, worded as a write that has not run.
 *
 * Measured before this: the only sign that an update would copy a resource into the project folder
 * was the prompt inspect's `edit_copies_on_write: true`, and the other three types said nothing.
 *
 * Driven through the real `ConfigLoader` and `PathResolver` (project discovery on) and each type's
 * real loader and discovery processor, over real files.
 *
 * Classification: Integration (real resolver, real loaders, real files).
 */

import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  getDefaultRuntimeLoader,
  resetDefaultRuntimeLoader,
} from '../../../src/engine/frameworks/definitions/runtime-framework-loader.js';
import { createFrameworkManager } from '../../../src/engine/frameworks/framework-manager.js';
import { createGateManager } from '../../../src/engine/gates/gate-manager.js';
import { ConfigLoader } from '../../../src/infra/config/index.js';
import { CategoryToolHandler } from '../../../src/mcp/tools/category-manager/core/manager.js';
import { CategoryDiscoveryProcessor } from '../../../src/mcp/tools/category-manager/services/category-discovery-processor.js';
import { FrameworkDiscoveryProcessor } from '../../../src/mcp/tools/framework-manager/services/framework-discovery-processor.js';
import { FrameworkDraftValidator } from '../../../src/mcp/tools/framework-manager/services/framework-draft-validator.js';
import { FrameworkFileWriter } from '../../../src/mcp/tools/framework-manager/services/framework-file-writer.js';
import { GateDiscoveryProcessor } from '../../../src/mcp/tools/gate-manager/services/gate-discovery-processor.js';
import { PromptAnalyzer } from '../../../src/mcp/tools/resource-manager/prompt/analysis/prompt-analyzer.js';
import { FileOperations } from '../../../src/mcp/tools/resource-manager/prompt/operations/file-operations.js';
import { PromptDiscoveryProcessor } from '../../../src/mcp/tools/resource-manager/prompt/services/prompt-discovery-processor.js';
import { PromptAssetManager } from '../../../src/modules/prompts/index.js';
import { reloadPromptData } from '../../../src/modules/prompts/prompt-refresh-service.js';
import { ConversationStore } from '../../../src/modules/text-refs/conversation.js';
import { TextReferenceStore } from '../../../src/modules/text-refs/index.js';
import { PathResolver } from '../../../src/runtime/paths.js';
import {
  createLoaderRootsSource,
  resolveResourceRoots,
} from '../../../src/runtime/resource-roots.js';
import { withResourceLocations } from '../../helpers/resource-locations.js';
import { testScratchPath } from '../../helpers/scratch-path.js';

import type { FrameworkResourceContext } from '../../../src/mcp/tools/framework-manager/core/context.js';
import type { CategoryResourceContext } from '../../../src/mcp/tools/category-manager/core/context.js';
import type { GateResourceContext } from '../../../src/mcp/tools/gate-manager/core/context.js';
import type { PromptResourceContext } from '../../../src/mcp/tools/resource-manager/prompt/core/context.js';
import type { ConfigManager, Logger, ToolResponse } from '../../../src/shared/types/index.js';
import type { ResourceLocationScope } from '../../helpers/resource-locations.js';

const logger: Logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

/** The package's own frameworks, which the registry refuses to start without. */
const SHIPPED_FRAMEWORKS = path.resolve(
  path.dirname(new URL(import.meta.url).pathname),
  '..',
  '..',
  '..',
  'resources',
  'frameworks'
);

interface Server {
  resolver: PathResolver;
  configManager: ConfigManager;
}

interface ResourceKind {
  type: 'prompt' | 'gate' | 'framework' | 'category';
  folder: 'prompts' | 'gates' | 'frameworks';
  id: string;
  copyVerb: 'copied' | 're-created';
  /** Write a loadable copy of the resource under `root`. */
  write: (root: string) => Promise<void>;
  /** Write a copy under `root` that the loader refuses; absent for a type with no quarantine. */
  writeRefused?: (root: string) => Promise<void>;
  /** Start the type's loader over the tree as it is now and return its `inspect`. */
  start: (server: Server) => Promise<() => Promise<ToolResponse>>;
}

async function writeFiles(dir: string, files: Record<string, string>): Promise<void> {
  await mkdir(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    await writeFile(path.join(dir, name), content);
  }
}

const ITEM = 'shared_item';
const SHELF = 'shelf';

const promptKind: ResourceKind = {
  type: 'prompt',
  folder: 'prompts',
  id: ITEM,
  copyVerb: 'copied',
  write: (root) =>
    writeFiles(path.join(root, SHELF, ITEM), {
      'prompt.yaml': `id: ${ITEM}\nname: Shared Item\ncategory: ${SHELF}\ndescription: a prompt\nuserMessageTemplateFile: user-message.md\n`,
      'user-message.md': 'body\n',
    }),
  writeRefused: (root) =>
    writeFiles(path.join(root, SHELF, ITEM), {
      'prompt.yaml': `id: ${ITEM}\nname: [unclosed\n`,
    }),
  start: async ({ configManager }) => {
    const promptManager = new PromptAssetManager(
      logger,
      new TextReferenceStore(logger),
      new ConversationStore(logger),
      configManager
    );
    const { convertedPrompts } = await reloadPromptData({ configManager, promptManager });
    const processor = new PromptDiscoveryProcessor({
      dependencies: { logger, configManager, quarantine: promptManager.getQuarantine() },
      fileOperations: new FileOperations({ logger, configManager }),
      promptAnalyzer: new PromptAnalyzer(),
      versionHistoryService: { loadHistory: async () => null },
      getData: () => ({ convertedPrompts }),
    } as unknown as PromptResourceContext);
    return () => processor.inspectPrompt({ action: 'inspect', id: ITEM });
  },
};

const gateYaml = `id: ${ITEM}\nname: Shared Item\ntype: validation\ndescription: a gate\nguidanceFile: guidance.md\n`;

const gateKind: ResourceKind = {
  type: 'gate',
  folder: 'gates',
  id: ITEM,
  copyVerb: 'copied',
  write: (root) =>
    writeFiles(path.join(root, ITEM), { 'gate.yaml': gateYaml, 'guidance.md': 'guidance\n' }),
  writeRefused: (root) =>
    writeFiles(path.join(root, ITEM), { 'gate.yaml': `id: ${ITEM}\nname: [unclosed\n` }),
  start: async ({ resolver, configManager }) => {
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
    const processor = new GateDiscoveryProcessor({
      logger,
      gateManager,
      configManager,
    } as unknown as GateResourceContext);
    return () => processor.handleInspect({ action: 'inspect', id: ITEM });
  },
};

const frameworkKind: ResourceKind = {
  type: 'framework',
  folder: 'frameworks',
  id: ITEM,
  copyVerb: 'copied',
  write: (root) =>
    writeFiles(path.join(root, ITEM), {
      'framework.yaml': `id: ${ITEM}\nname: Shared Item\ntype: SHARED\nversion: 1.0.0\nenabled: true\ndescription: a framework\nsystemPromptGuidance: guidance\nphasesFile: phases.yaml\n`,
      'phases.yaml': 'phases:\n  - id: step\n    name: Step\n    description: the step\n',
    }),
  writeRefused: (root) =>
    writeFiles(path.join(root, ITEM), { 'framework.yaml': `id: ${ITEM}\nname: [unclosed\n` }),
  start: async ({ resolver, configManager }) => {
    const roots = resolveResourceRoots(resolver, 'frameworks', resolver.getFrameworksPath());
    resetDefaultRuntimeLoader();
    getDefaultRuntimeLoader({
      ...(roots.primary !== undefined ? { frameworksDir: roots.primary } : {}),
      additionalFrameworksDirs: [...roots.lookupDirs],
      shippedFrameworksDir: SHIPPED_FRAMEWORKS,
    });
    const processor = new FrameworkDiscoveryProcessor(
      {
        logger,
        configManager,
        frameworkManager: await createFrameworkManager(logger),
        fileService: new FrameworkFileWriter({ logger, configManager }),
      } as unknown as FrameworkResourceContext,
      new FrameworkDraftValidator()
    );
    return () => processor.handleInspect({ action: 'inspect', id: ITEM });
  },
};

const categoryKind: ResourceKind = {
  type: 'category',
  folder: 'prompts',
  id: SHELF,
  copyVerb: 're-created',
  write: (root) =>
    writeFiles(path.join(root, SHELF), {
      'category.yaml': `id: ${SHELF}\nname: Shelf\ndescription: a category\n`,
    }),
  start: async ({ configManager }) => {
    const processor = new CategoryDiscoveryProcessor({
      logger,
      configManager,
    } as unknown as CategoryResourceContext);
    return () => processor.handleInspect({ action: 'inspect', id: SHELF });
  },
};

describe.each([promptKind, gateKind, frameworkKind, categoryKind])(
  'inspect of a $type reports the location list and the write forecast',
  (kind) => {
    let scratch: string;
    let project: string;
    let workspace: string;
    let packageRoot: string;
    let locations: ResourceLocationScope;

    const projectRoot = (): string =>
      path.join(project, '.claude-prompts', 'resources', kind.folder);
    const profileRoot = (): string => path.join(workspace, 'resources', kind.folder);
    const bundledRoot = (): string => path.join(packageRoot, 'resources', kind.folder);

    let configManager: ConfigManager;

    /** Send a category write that names no location, over the tree `inspect` read; it keeps no versions. */
    function send(action: 'create' | 'update'): Promise<ToolResponse> {
      const unversioned = Object.assign(Object.create(configManager) as ConfigManager, {
        getVersioningConfig: () => ({ enabled: false, autoVersion: false, maxVersions: 1 }),
      });
      return new CategoryToolHandler({
        logger,
        configManager: unversioned,
        onRefresh: async () => {},
      }).handleAction({ action, id: SHELF, name: 'Shelf', description: 'a description' }, {});
    }

    /** Start the server pieces over the tree as it is now and run `inspect`. */
    async function inspect(): Promise<ToolResponse> {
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
      const run = await kind.start({ resolver, configManager });
      return run();
    }

    /** The three entries, highest precedence first, with who holds the id. */
    const expectedLocations = (held: [boolean, boolean, boolean]): unknown[] => [
      expect.objectContaining({
        kind: 'project',
        path: projectRoot(),
        defaultWrite: true,
        holdsResource: held[0],
      }),
      expect.objectContaining({
        kind: 'profile',
        path: profileRoot(),
        defaultWrite: false,
        holdsResource: held[1],
      }),
      expect.objectContaining({
        kind: 'bundled',
        path: bundledRoot(),
        defaultWrite: false,
        holdsResource: held[2],
      }),
    ];

    /** The response's structured content, its forecast sentence checked to be in the text too. */
    function structuredOf(response: ToolResponse): Record<string, unknown> {
      expect(response.isError).toBe(false);
      const structured = response.structuredContent as Record<string, unknown>;
      const forecast = structured['write_forecast'] as { summary: string };
      expect(response.content[0]?.text).toContain(forecast.summary);
      return structured;
    }

    beforeEach(async () => {
      scratch = testScratchPath(`resource-inspect-locations-${kind.type}`);
      project = path.join(scratch, 'project');
      workspace = path.join(scratch, 'profile');
      packageRoot = path.join(scratch, 'package');
      await mkdir(projectRoot(), { recursive: true });
      await mkdir(profileRoot(), { recursive: true });
      await mkdir(bundledRoot(), { recursive: true });
    });

    afterEach(async () => {
      resetDefaultRuntimeLoader();
      locations.cleanup();
      await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
    });

    it('names the fork for an id served from the bundled folder only', async () => {
      await kind.write(bundledRoot());

      const structured = structuredOf(await inspect());

      expect(structured['locations']).toEqual(expectedLocations([false, false, true]));
      expect(structured['write_forecast']).toEqual({
        root: projectRoot(),
        kind: 'project',
        editsInPlace: false,
        forksFrom: bundledRoot(),
        outranks: [bundledRoot()],
        outrankedBy: null,
        createsLocation: false,
        summary:
          `"${kind.id}" would be ${kind.copyVerb} from ${bundledRoot()} into ${projectRoot()}. ` +
          `The new copy at ${projectRoot()} would be what is served from then on. ` +
          'An update that names no location is refused with nothing written: name one of the locations.',
        requiresLocation: true,
      });
    });

    it('edits in place an id the project holds', async () => {
      await kind.write(bundledRoot());
      await kind.write(projectRoot());

      const structured = structuredOf(await inspect());

      expect(structured['locations']).toEqual(expectedLocations([true, false, true]));
      expect(structured['write_forecast']).toMatchObject({
        root: projectRoot(),
        editsInPlace: true,
        forksFrom: null,
        outranks: [bundledRoot()],
        outrankedBy: null,
        summary: `"${kind.id}" would be edited in place at ${projectRoot()}.`,
        requiresLocation: false,
      });
    });

    it('edits the project copy, which outranks the profile copy, when both hold the id', async () => {
      await kind.write(profileRoot());
      await kind.write(projectRoot());

      const structured = structuredOf(await inspect());

      expect(structured['locations']).toEqual(expectedLocations([true, true, false]));
      expect(structured['write_forecast']).toMatchObject({
        root: projectRoot(),
        editsInPlace: true,
        forksFrom: null,
        outranks: [profileRoot()],
        summary: `"${kind.id}" would be edited in place at ${projectRoot()}.`,
        requiresLocation: false,
      });
    });

    const { writeRefused } = kind;
    if (writeRefused !== undefined) {
      it('forecasts the repair of a project copy the loader refused, not a copy over it', async () => {
        await kind.write(bundledRoot());
        await writeRefused(projectRoot());

        const structured = structuredOf(await inspect());

        // The refused file serves nothing, so the project is not a holder.
        expect(structured['locations']).toEqual(expectedLocations([false, false, true]));
        expect(structured['write_forecast']).toMatchObject({
          root: projectRoot(),
          editsInPlace: true,
          forksFrom: null,
          summary: `"${kind.id}" would be edited in place at ${projectRoot()}.`,
          requiresLocation: false,
        });
      });
    }

    if (kind.type === 'category') {
      it.each([
        ['the project', () => [projectRoot()]],
        ['the profile', () => [profileRoot()]],
        ['the bundled folder', () => [bundledRoot()]],
      ])(
        'says an update is refused for a folder of prompts in %s that no location declares, as the update then is',
        async (_where, roots) => {
          for (const root of roots()) await promptKind.write(root);

          const structured = structuredOf(await inspect());

          expect(structured['locations']).toEqual(expectedLocations([false, false, false]));
          expect(structured['write_forecast']).toMatchObject({
            root: projectRoot(),
            editsInPlace: false,
            forksFrom: null,
            summary:
              `An update is refused with nothing written, because no location declares "${SHELF}" ` +
              `in a category.yaml; use action:"create", and then "${SHELF}" would be created at ` +
              `${projectRoot()}.`,
          });
          const declaration = path.join(projectRoot(), SHELF, 'category.yaml');
          expect((await send('update')).isError).toBe(true);
          expect(existsSync(declaration)).toBe(false);
          expect((await send('create')).isError).toBe(false);
          expect(existsSync(declaration)).toBe(true);
        }
      );
    }

    it('carries no edit_copies_on_write field', async () => {
      await kind.write(bundledRoot());

      expect(structuredOf(await inspect())).not.toHaveProperty('edit_copies_on_write');
    });
  }
);
