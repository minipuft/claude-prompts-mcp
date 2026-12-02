/**
 * Where resource WRITES land (T1.1, T1.9 / D7, D8 Arc 1).
 *
 * `getResolvedPromptsDirectory()` is the destination every prompt mutation resolves through
 * (`file-operations.ts:248,452`). It used to resolve against the config file alone while READS
 * resolved through `PathResolver`'s full chain (`MCP_RESOURCES_PATH` -> `MCP_WORKSPACE` ->
 * package default). Setting `MCP_RESOURCES_PATH` therefore moved every read and no write:
 * prompts were served from the override while edits landed back in the package's own
 * `resources/prompts`.
 *
 * It failed silently, and worse than silently on this repo's own machine — the shipped
 * `config.prompts.directory` names the same path the default resolution produces, so the two
 * agreed by coincidence and the divergence only appears once someone overrides the resources root.
 *
 * These tests pin the delegation and its fallback. `tsc` cannot see either: both branches return
 * `string` and differ only in which string.
 */

import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import path from 'path';

import { ConfigLoader, type ResourcePathSource } from '../../../../src/infra/config/index.js';
import { PathResolver } from '../../../../src/runtime/paths.js';
import { isolateResourceLocations } from '../../../helpers/resource-locations.js';

/** A resolver whose every member returns a path far from any config directory. */
function resolverAt(root: string): ResourcePathSource {
  return {
    getPromptsPath: () => path.join(root, 'prompts'),
    getGatesPath: () => path.join(root, 'gates'),
    getFrameworksPath: () => path.join(root, 'frameworks'),
    getScriptsPath: () => path.join(root, 'scripts'),
    getStylesPath: () => path.join(root, 'styles'),
    // A bundled root distinct from the writable one, so a test that confuses the two fails.
    getBundledResourceDir: (resourceType: string) => path.join(root, 'bundled', resourceType),
    // This file asserts write destinations, not the location list; the list is one folder.
    getResourceLocations: (resourceType: string) => ({
      locations: [
        { path: path.join(root, resourceType), kind: 'listed', source: 'paths.resources[0]' },
      ],
      writeRoot: path.join(root, resourceType),
    }),
    // Distinct again, for the same reason: a reload that silently used the writable root
    // instead of the overlay set is the defect P6.1 fixed, and a stub returning the same
    // path either way could not tell them apart.
    getOverlayResourceDirs: (resourceType: string) => [path.join(root, 'overlay', resourceType)],
    // Outside `root` entirely: runtime state lives under the runtime root, not beside resources.
    getRuntimeStatePath: () => path.join(root, '..', 'runtime-root', 'runtime-state'),
    // A file name the loader could not produce by joining, so a hand-join is caught.
    getStateDatabasePath: () => path.join(root, '..', 'runtime-root', 'db', 'resolver-state.db'),
    getProfileResourcesDir: () => root,
  };
}

async function loaderWith(resourcePaths?: ResourcePathSource) {
  const dir = await mkdtemp(path.join(tmpdir(), 'cfg-write-dest-'));
  const configPath = path.join(dir, 'config.json');
  await writeFile(
    configPath,
    JSON.stringify({ version: 5, prompts: { directory: 'resources/prompts' } }),
    'utf8'
  );
  const manager = new ConfigLoader(configPath, resourcePaths);
  await manager.loadConfig();
  return { manager, dir, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

describe('prompt write destination', () => {
  it('resolves through the injected path source, so writes follow reads', async () => {
    const { manager, dir, cleanup } = await loaderWith(resolverAt('/somewhere/else/resources'));
    const overrideRoot = '/somewhere/else/resources/prompts';

    try {
      const resolved = manager.getResolvedPromptsDirectory();

      expect(resolved).toBe(overrideRoot);
      // The assertion that actually encodes the bug: the destination must NOT have been derived
      // from the config file's own directory, which is what produced the divergence.
      expect(resolved.startsWith(dir)).toBe(false);
    } finally {
      await cleanup();
    }
  });

  it('falls back to the config-relative directory when constructed without a path source', async () => {
    const { manager, dir, cleanup } = await loaderWith();

    try {
      // Tests and the CLI's throwaway loader construct ConfigLoader with no resolver; their
      // behaviour is deliberately unchanged.
      expect(manager.getResolvedPromptsDirectory()).toBe(path.join(dir, 'resources/prompts'));
    } finally {
      await cleanup();
    }
  });

  it('lets an explicit override outrank the path source', async () => {
    const { manager, dir, cleanup } = await loaderWith(resolverAt('/somewhere/else/resources'));

    try {
      expect(manager.getResolvedPromptsDirectory('/explicit/target')).toBe('/explicit/target');
      // A relative override still anchors to the config directory, not to the path source.
      expect(manager.getResolvedPromptsDirectory('custom/prompts')).toBe(
        path.join(dir, 'custom/prompts')
      );
    } finally {
      await cleanup();
    }
  });

  it('resolves the gates directory through the path source too', async () => {
    const { manager, dir, cleanup } = await loaderWith(resolverAt('/somewhere/else/resources'));

    try {
      // Gates were a degree worse than prompts: `getGatesDirectory` hardcoded `resources/gates`
      // and read neither the config file nor the environment, while gate READS were already
      // overlay-merged through PathResolver (`module-initializer.ts:199`).
      expect(manager.getGatesDirectory()).toBe('/somewhere/else/resources/gates');
      expect(manager.getGatesDirectory().startsWith(dir)).toBe(false);
    } finally {
      await cleanup();
    }
  });

  it('falls back to the hardcoded gates directory without a path source', async () => {
    const { manager, dir, cleanup } = await loaderWith();

    try {
      expect(manager.getGatesDirectory()).toBe(path.join(dir, 'resources', 'gates'));
    } finally {
      await cleanup();
    }
  });

  it('resolves the frameworks directory through the path source too', async () => {
    const { manager, dir, cleanup } = await loaderWith(resolverAt('/somewhere/else/resources'));

    try {
      // Frameworks were the third instance, and the one where getting it wrong is destructive:
      // `FrameworkFileWriter.deleteFramework` does `rm(frameworkDir, {recursive: true})` on
      // whatever this resolves to.
      expect(manager.getFrameworksDirectory()).toBe('/somewhere/else/resources/frameworks');
      expect(manager.getFrameworksDirectory().startsWith(dir)).toBe(false);
    } finally {
      await cleanup();
    }
  });

  it('falls back to the config-relative frameworks directory without a path source', async () => {
    const { manager, dir, cleanup } = await loaderWith();

    try {
      expect(manager.getFrameworksDirectory()).toBe(path.join(dir, 'resources', 'frameworks'));
    } finally {
      await cleanup();
    }
  });

  it('resolves the scripts directory through the path source too', async () => {
    const { manager, dir, cleanup } = await loaderWith(resolverAt('/somewhere/else/resources'));

    try {
      // Same defect as gates and frameworks, on the read side this time: `WorkspaceScriptLoader`
      // built its search directory from `getServerRoot()` directly (`prompt-executor.ts`), so a
      // workspace script was never found regardless of what `MCP_WORKSPACE` named.
      expect(manager.getScriptsDirectory()).toBe('/somewhere/else/resources/scripts');
      expect(manager.getScriptsDirectory().startsWith(dir)).toBe(false);
    } finally {
      await cleanup();
    }
  });

  it('falls back to the config-relative scripts directory without a path source', async () => {
    const { manager, dir, cleanup } = await loaderWith();

    try {
      expect(manager.getScriptsDirectory()).toBe(path.join(dir, 'resources', 'scripts'));
    } finally {
      await cleanup();
    }
  });

  it('resolves the styles directory through the path source too', async () => {
    const { manager, dir, cleanup } = await loaderWith(resolverAt('/somewhere/else/resources'));

    try {
      expect(manager.getStylesDirectory()).toBe('/somewhere/else/resources/styles');
      expect(manager.getStylesDirectory().startsWith(dir)).toBe(false);
    } finally {
      await cleanup();
    }
  });

  it('falls back to the config-relative styles directory without a path source', async () => {
    const { manager, dir, cleanup } = await loaderWith();

    try {
      expect(manager.getStylesDirectory()).toBe(path.join(dir, 'resources', 'styles'));
    } finally {
      await cleanup();
    }
  });

  it('resolves the runtime state directory through the path source', async () => {
    const { manager, dir, cleanup } = await loaderWith(resolverAt('/somewhere/else/resources'));

    try {
      // The sixth instance, and the one B.62 fixed: `verify-state.db` was placed under the
      // config file's directory — the package — and ignored MCP_RUNTIME_ROOT.
      expect(manager.getRuntimeStateDirectory()).toBe(
        path.join('/somewhere/else/runtime-root', 'runtime-state')
      );
      expect(manager.getRuntimeStateDirectory().startsWith(dir)).toBe(false);
    } finally {
      await cleanup();
    }
  });

  it('refuses to guess a runtime state directory without a path source', async () => {
    const { manager, cleanup } = await loaderWith();

    try {
      // Unlike the five resource directories there is no config-relative fallback: the config
      // file's directory is the package for every default install.
      expect(() => manager.getRuntimeStateDirectory()).toThrow(/no path source/);
      expect(() => manager.getStateDatabasePath()).toThrow(/no path source/);
    } finally {
      await cleanup();
    }
  });

  it('reads the state database path from the path source instead of joining it', async () => {
    const { manager, cleanup } = await loaderWith(resolverAt('/somewhere/else/resources'));

    try {
      expect(manager.getStateDatabasePath()).toBe(
        path.join('/somewhere/else/runtime-root', 'db', 'resolver-state.db')
      );
    } finally {
      await cleanup();
    }
  });
});

/**
 * R3 of the project-workspace plan: `resource_manager` writes into the project directory when
 * `.claude-prompts/` exists, and as before when it does not. The resolver here is the real
 * `PathResolver`, not the stub above, because the claim is about what the real one hands the
 * loader: a stub returning a project path would assert the path this file wrote.
 */
describe('project workspace write destination', () => {
  const locations = isolateResourceLocations();
  let root: string;
  let workspace: string;
  let project: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'project-write-dest-'));
    workspace = path.join(root, 'workspace');
    project = path.join(root, 'project');
    await mkdir(workspace);
    await mkdir(project);
    locations.set({ workspace });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function loaderOver(projectDiscovery: boolean) {
    const resolver = new PathResolver({
      cli: {},
      packageRoot: path.join(root, 'package'),
      projectDiscovery,
      projectLaunch: { env: { CLAUDE_PROJECT_DIR: project }, cwd: root },
    });
    const configPath = path.join(root, 'config.json');
    await writeFile(
      configPath,
      JSON.stringify({ version: 5, prompts: { directory: 'resources/prompts' } }),
      'utf8'
    );
    const manager = new ConfigLoader(configPath, resolver);
    await manager.loadConfig();
    return manager;
  }

  it('writes every resource type into <project>/.claude-prompts/resources when that directory exists', async () => {
    await mkdir(path.join(project, '.claude-prompts'));
    const manager = await loaderOver(true);
    const projectResources = path.join(project, '.claude-prompts', 'resources');

    expect(manager.getResolvedPromptsDirectory()).toBe(path.join(projectResources, 'prompts'));
    expect(manager.getGatesDirectory()).toBe(path.join(projectResources, 'gates'));
    expect(manager.getFrameworksDirectory()).toBe(path.join(projectResources, 'frameworks'));
    expect(manager.getStylesDirectory()).toBe(path.join(projectResources, 'styles'));
    expect(manager.getScriptsDirectory()).toBe(path.join(projectResources, 'scripts'));
  });

  it('CONTROL: writes into the workspace as before when there is no .claude-prompts/, or discovery is off', async () => {
    const workspaceGates = path.join(workspace, 'resources', 'gates');

    expect((await loaderOver(true)).getGatesDirectory()).toBe(workspaceGates);

    await mkdir(path.join(project, '.claude-prompts'));
    expect((await loaderOver(false)).getGatesDirectory()).toBe(workspaceGates);
  });
});
