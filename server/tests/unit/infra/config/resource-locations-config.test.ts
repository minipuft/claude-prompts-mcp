/**
 * `paths.resources` and the retired `prompts.directory`, through a real `ConfigLoader.loadConfig`.
 *
 * Every refusal is a `PathSettingError` thrown out of `loadConfig` (the startup entry point prints
 * it and exits); a load that silently fell back to the defaults would resolve instead, so each
 * refusal case also proves the loader did not swallow it.
 */

import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

import { ConfigLoader, type ResourcePathSource } from '../../../../src/infra/config/index.js';
import type { ResourceLocationListing } from '../../../../src/shared/types/config-manager.js';
import { PathSettingError } from '../../../../src/shared/utils/path-setting.js';

const __filename = fileURLToPath(import.meta.url);
const SERVER_ROOT = path.resolve(path.dirname(__filename), '..', '..', '..', '..');
const SCHEMA_PATH = path.join(SERVER_ROOT, 'config.schema.json');

describe('paths.resources in the config file', () => {
  let tempDir: string;
  let configPath: string;
  let errorSpy: jest.SpiedFunction<typeof console.error>;
  let warnSpy: jest.SpiedFunction<typeof console.warn>;

  beforeEach(async () => {
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    tempDir = await mkdtemp(path.join(tmpdir(), 'cfg-resource-locations-'));
    configPath = path.join(tempDir, 'config.json');
  });

  afterEach(async () => {
    errorSpy.mockRestore();
    warnSpy.mockRestore();
    await rm(tempDir, { recursive: true, force: true });
  });

  async function load(file: Record<string, unknown>): Promise<ConfigLoader> {
    await writeFile(configPath, JSON.stringify(file), 'utf8');
    const loader = new ConfigLoader(configPath, undefined, { schemaPath: SCHEMA_PATH });
    await loader.loadConfig();
    return loader;
  }

  it('accepts an ordered list of paths and "bundled", keeps its order, and passes the schema', async () => {
    const absolute = path.join(tempDir, 'abs-lib');
    await mkdir(absolute);
    await mkdir(path.join(tempDir, 'lib'));
    const loader = await load({ version: 5, paths: { resources: ['bundled', './lib', absolute] } });

    expect(loader.getSchemaValidation()?.status).toBe('valid');
    // The effective value: each path absolute against the config's directory, "bundled" kept.
    expect(loader.getConfigValueWithSource('paths.resources')).toMatchObject({
      value: ['bundled', path.join(tempDir, 'lib'), absolute],
      source: 'file',
    });
    expect(loader.getConfig().paths.resources).toEqual([
      'bundled',
      path.join(tempDir, 'lib'),
      absolute,
    ]);
    // The first entry that is a path feeds the readers `prompts.directory` fed.
    expect(loader.getConfig().prompts.directory).toBe(path.join('lib', 'prompts'));
    expect(loader.getPromptsDirectory()).toBe(path.join(tempDir, 'lib', 'prompts'));
  });

  it('resolves an absolute first entry as itself, not under the config directory', async () => {
    const absolute = path.join(tempDir, 'abs-lib');
    await mkdir(absolute);
    const loader = await load({ version: 5, paths: { resources: [absolute, 'bundled'] } });

    expect(loader.getPromptsDirectory()).toBe(path.join(absolute, 'prompts'));
  });

  it('loads a file with neither key on the default prompts directory', async () => {
    const loader = await load({ version: 5 });

    expect(loader.getConfig().prompts.directory).toBe('resources/prompts');
    expect(loader.getPromptsDirectory()).toBe(path.join(tempDir, 'resources', 'prompts'));
  });

  it('keeps the default when "bundled" is the only entry', async () => {
    const loader = await load({ version: 5, paths: { resources: ['bundled'] } });

    expect(loader.getConfig().prompts.directory).toBe('resources/prompts');
  });

  it.each([
    ['a string', './lib', /a string \("\.\/lib"\)/],
    ['an object', { first: './lib' }, /an object/],
    ['a number', 5, /a number \(5\)/],
  ])('refuses %s as "paths.resources", naming the key and a list', async (_kind, value, shown) => {
    const refusal = load({ version: 5, paths: { resources: value } });

    await expect(refusal).rejects.toBeInstanceOf(PathSettingError);
    await expect(refusal).rejects.toThrow(/sets "paths\.resources" to /);
    await expect(refusal).rejects.toThrow(shown);
    await expect(refusal).rejects.toThrow(/Expected a list of strings/);
    await expect(refusal).rejects.toThrow(configPath);
  });

  it('refuses a "paths" that is not an object', async () => {
    await expect(load({ version: 5, paths: ['./lib'] })).rejects.toThrow(
      /sets "paths" to a list[\s\S]*Expected an object/
    );
  });

  it.each([
    ['a number', ['./lib', 7], /"paths\.resources\[1\]" to a number \(7\)/],
    ['an empty string', ['', 'bundled'], /"paths\.resources\[0\]" to a string \(""\)/],
  ])('refuses %s as an entry, naming its position', async (_kind, value, shown) => {
    const refusal = load({ version: 5, paths: { resources: value } });

    await expect(refusal).rejects.toBeInstanceOf(PathSettingError);
    await expect(refusal).rejects.toThrow(shown);
  });

  it.each([
    [
      'spelled the same',
      ['./lib', 'bundled', './lib'],
      /"\.\/lib" in "paths\.resources" more than once\./,
    ],
    [
      'spelled differently',
      ['lib', './lib/'],
      /"\.\/lib\/" in "paths\.resources" more than once \(also spelled "lib"\)/,
    ],
    ['"bundled" twice', ['bundled', 'bundled'], /"bundled" in "paths\.resources" more than once/],
  ])(
    'refuses a duplicate location %s, naming the key and the entry',
    async (_kind, value, shown) => {
      const refusal = load({ version: 5, paths: { resources: value } });

      await expect(refusal).rejects.toBeInstanceOf(PathSettingError);
      await expect(refusal).rejects.toThrow(shown);
    }
  );

  it('refuses a listed entry naming a missing directory, naming the file, the key, the entry and its resolved path', async () => {
    await mkdir(path.join(tempDir, 'present'));
    const refusal = load({ version: 5, paths: { resources: ['./present', 'bundled', '../gone'] } });

    await expect(refusal).rejects.toBeInstanceOf(PathSettingError);
    await expect(refusal).rejects.toThrow(configPath);
    await expect(refusal).rejects.toThrow(
      `lists "../gone" in "paths.resources[2]", which resolves to ${path.resolve(tempDir, '..', 'gone')}, and that path does not exist`
    );
    await expect(refusal).rejects.toThrow(/Expected an existing directory there/);
  });

  it('refuses a listed entry naming a file (CONTROL: the same list with the directory present loads)', async () => {
    await writeFile(path.join(tempDir, 'a-file'), 'x', 'utf8');
    await expect(load({ version: 5, paths: { resources: ['./a-file'] } })).rejects.toThrow(
      /"paths\.resources\[0\]", which resolves to .*a-file, and that path is not a directory/
    );

    await mkdir(path.join(tempDir, 'a-dir'));
    const loader = await load({ version: 5, paths: { resources: ['./a-dir'] } });
    expect(loader.getConfig().paths.resources).toEqual([path.join(tempDir, 'a-dir')]);
  });

  it('refuses an empty "paths.resources", naming the key and what to write instead', async () => {
    const refusal = load({ version: 5, paths: { resources: [] } });

    await expect(refusal).rejects.toBeInstanceOf(PathSettingError);
    await expect(refusal).rejects.toThrow(/sets "paths\.resources" to an empty list/);
    await expect(refusal).rejects.toThrow(/the key omitted, or a list naming at least "bundled"/);
  });

  it('drops a default-equal "prompts.directory" in a 5.0 file and starts on the default', async () => {
    const loader = await load({
      version: 5,
      prompts: { directory: 'resources/prompts', registerWithMcp: false },
    });

    expect(loader.getConfig().prompts.directory).toBe('resources/prompts');
    expect(loader.getConfig().prompts.registerWithMcp).toBe(false);
    // Dropped, not carried: the file the schema checked no longer holds the key.
    expect(loader.getSchemaValidation()?.status).toBe('valid');
    expect(loader.getConfigValueWithSource('prompts.directory').source).not.toBe('file');
  });

  it.each([
    ['spelled differently', './resources/prompts/'],
    ['as an absolute path', 'ABSOLUTE_DEFAULT'],
  ])('drops a default-equal "prompts.directory" in a 5.0 file %s', async (_kind, directory) => {
    const value =
      directory === 'ABSOLUTE_DEFAULT' ? path.join(tempDir, 'resources', 'prompts') : directory;
    const loader = await load({ version: 5, prompts: { directory: value } });

    expect(loader.getSchemaValidation()?.status).toBe('valid');
    expect(loader.getConfig().prompts.directory).toBe('resources/prompts');
  });

  it('refuses a non-default "prompts.directory" in a 5.0 file, naming the file, the key and paths.resources', async () => {
    const refusal = load({ version: 5, prompts: { directory: 'custom/prompts' } });

    await expect(refusal).rejects.toBeInstanceOf(PathSettingError);
    await expect(refusal).rejects.toThrow(
      new RegExp(
        `^Refusing to start: ${configPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} sets "prompts\\.directory"`
      )
    );
    await expect(refusal).rejects.toThrow(/under "paths\.resources"/);
  });

  // A pre-5.0 file is refused for its missing `version`, and the one refusal also names a
  // non-default `prompts.directory`, so the operator fixes both keys in one pass.
  it('names a non-default "prompts.directory" in the refusal of a file with no version', async () => {
    const refusal = load({ prompts: { directory: './lib/prompts', registerWithMcp: true } });

    await expect(refusal).rejects.toBeInstanceOf(PathSettingError);
    await expect(refusal).rejects.toThrow(
      /"prompts\.directory": remove it; use .*"paths\.resources"/
    );
    await expect(refusal).rejects.toThrow(/Then add "version": 5 at the top level of the file\.$/);
  });

  it('accepts a "prompts" section without "directory" (positive control for the refusal above)', async () => {
    const loader = await load({ version: 5, prompts: { registerWithMcp: false } });

    expect(loader.getConfig().prompts.registerWithMcp).toBe(false);
  });
});

describe('paths.resources in a project config', () => {
  let root: string;
  let projectWorkspace: string;
  let workspaceConfigPath: string;
  let errorSpy: jest.SpiedFunction<typeof console.error>;
  let warnSpy: jest.SpiedFunction<typeof console.warn>;

  beforeEach(async () => {
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    root = await mkdtemp(path.join(tmpdir(), 'cfg-project-locations-'));
    projectWorkspace = path.join(root, 'project', '.claude-prompts');
    workspaceConfigPath = path.join(root, 'workspace', 'config.jsonc');
    await mkdir(path.join(projectWorkspace, 'custom'), { recursive: true });
    await mkdir(path.join(root, 'workspace', 'custom'), { recursive: true });
  });

  afterEach(async () => {
    errorSpy.mockRestore();
    warnSpy.mockRestore();
    await rm(root, { recursive: true, force: true });
  });

  async function loadFile(
    configPath: string,
    file: Record<string, unknown>
  ): Promise<ConfigLoader> {
    await writeFile(configPath, JSON.stringify(file), 'utf8');
    const loader = new ConfigLoader(configPath, undefined, {
      schemaPath: SCHEMA_PATH,
      projectConfigScope: { projectWorkspace, workspaceConfigPath },
    });
    await loader.loadConfig();
    return loader;
  }

  it('refuses a project config that sets "paths.resources", naming the file, the key and the workspace config', async () => {
    const projectConfig = path.join(projectWorkspace, 'config.jsonc');
    const refusal = loadFile(projectConfig, { version: 5, paths: { resources: ['./custom'] } });

    await expect(refusal).rejects.toBeInstanceOf(PathSettingError);
    await expect(refusal).rejects.toThrow(
      `Refusing to start: ${projectConfig} sets "paths.resources", which is a machine-level setting.`
    );
    await expect(refusal).rejects.toThrow(`the workspace config (${workspaceConfigPath})`);
    await expect(refusal).rejects.toThrow(/MCP_CONFIG_PATH/);
  });

  it('names MCP_WORKSPACE instead when the workspace is the package and has no config of its own', async () => {
    const projectConfig = path.join(projectWorkspace, 'config.jsonc');
    await writeFile(
      projectConfig,
      JSON.stringify({ version: 5, paths: { resources: [] } }),
      'utf8'
    );
    const loader = new ConfigLoader(projectConfig, undefined, {
      projectConfigScope: { projectWorkspace, workspaceConfigPath: undefined },
    });

    await expect(loader.loadConfig()).rejects.toThrow(
      /Expected the key in a workspace config \(set MCP_WORKSPACE to a directory holding config\.jsonc\) or MCP_CONFIG_PATH/
    );
  });

  it('refuses the key in a project config.json too, and before it checks the list shape', async () => {
    const projectConfig = path.join(projectWorkspace, 'config.json');
    const refusal = loadFile(projectConfig, { version: 5, paths: { resources: './custom' } });

    await expect(refusal).rejects.toThrow(
      `Refusing to start: ${projectConfig} sets "paths.resources", which is a machine-level setting.`
    );
  });

  it('CONTROL: the same key in the workspace config loads and serves the listed location', async () => {
    const loader = await loadFile(workspaceConfigPath, {
      version: 5,
      paths: { resources: ['./custom'] },
    });

    expect(loader.getConfig().paths.resources).toEqual([path.join(root, 'workspace', 'custom')]);
  });

  it('refuses a project config that sets "paths.writeTarget" alone, in the same terms (R3t)', async () => {
    const projectConfig = path.join(projectWorkspace, 'config.jsonc');
    const refusal = loadFile(projectConfig, { version: 5, paths: { writeTarget: './custom' } });

    await expect(refusal).rejects.toBeInstanceOf(PathSettingError);
    await expect(refusal).rejects.toThrow(
      `Refusing to start: ${projectConfig} sets "paths.writeTarget", which is a machine-level setting.`
    );
    await expect(refusal).rejects.toThrow(`the workspace config (${workspaceConfigPath})`);
  });

  it('CONTROL: writeTarget in the workspace config loads, naming its listed folder', async () => {
    const loader = await loadFile(workspaceConfigPath, {
      version: 5,
      paths: { resources: ['./custom'], writeTarget: './custom' },
    });

    expect(loader.getConfig().paths.writeTarget).toBe(path.join(root, 'workspace', 'custom'));
  });

  it('loads a project config without the key, and one that sets other keys', async () => {
    const loader = await loadFile(path.join(projectWorkspace, 'config.jsonc'), {
      version: 5,
      prompts: { registerWithMcp: false },
    });

    expect(loader.getConfig().prompts.registerWithMcp).toBe(false);
  });
});

describe('paths.writeTarget in the config file', () => {
  let tempDir: string;
  let configPath: string;
  let errorSpy: jest.SpiedFunction<typeof console.error>;

  beforeEach(async () => {
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    tempDir = await mkdtemp(path.join(tmpdir(), 'cfg-write-target-'));
    configPath = path.join(tempDir, 'config.json');
    await mkdir(path.join(tempDir, 'lib'));
    await mkdir(path.join(tempDir, 'lib2'));
  });

  afterEach(async () => {
    errorSpy.mockRestore();
    await rm(tempDir, { recursive: true, force: true });
  });

  /** A port whose profile folder is `profileDir`; only that member is read at load. */
  function profileAt(profileDir: string | undefined): ResourcePathSource {
    const unused = (): string => {
      throw new Error('not read by loadConfig');
    };
    return {
      getPromptsPath: unused,
      getGatesPath: unused,
      getFrameworksPath: unused,
      getScriptsPath: unused,
      getStylesPath: unused,
      getBundledResourceDir: unused,
      getResourceLocations: () => {
        throw new Error('not read by loadConfig');
      },
      getOverlayResourceDirs: () => [],
      getRuntimeStatePath: unused,
      getStateDatabasePath: unused,
      getProfileResourcesDir: () => profileDir,
    };
  }

  async function load(paths: Record<string, unknown>, profileDir?: string): Promise<ConfigLoader> {
    await writeFile(configPath, JSON.stringify({ version: 5, paths }), 'utf8');
    const loader = new ConfigLoader(configPath, profileAt(profileDir), {
      schemaPath: SCHEMA_PATH,
    });
    await loader.loadConfig();
    return loader;
  }

  it('loads a writeTarget naming a listed entry, resolved against the config directory', async () => {
    const loader = await load({ resources: ['./lib', './lib2', 'bundled'], writeTarget: 'lib2' });

    expect(loader.getSchemaValidation()?.status).toBe('valid');
    expect(loader.getConfig().paths.writeTarget).toBe(path.join(tempDir, 'lib2'));
  });

  it("loads a writeTarget naming the profile's own resources folder, listed or not", async () => {
    const profileDir = path.join(tempDir, 'profile-resources');
    await mkdir(profileDir);
    const loader = await load({ resources: ['./lib'], writeTarget: profileDir }, profileDir);

    expect(loader.getConfig().paths.writeTarget).toBe(profileDir);
  });

  it('leaves writeTarget absent when the file names none', async () => {
    const loader = await load({ resources: ['./lib'] });

    expect(loader.getConfig().paths.writeTarget).toBeUndefined();
  });

  it.each([
    [
      '"bundled"',
      'bundled',
      /sets "paths\.writeTarget" to "bundled", and the package's own resources are never written/,
    ],
    [
      'a path outside the list',
      './elsewhere',
      /sets "paths\.writeTarget" to "\.\/elsewhere", which resolves to .*elsewhere, a folder neither "paths\.resources" nor the profile names/,
    ],
    ['an empty string', '', /sets "paths\.writeTarget" to a string \(""\)/],
  ])(
    'refuses %s, naming the key, the value and the folders it may name',
    async (_kind, value, shown) => {
      const refusal = load({ resources: ['./lib', 'bundled'], writeTarget: value });

      await expect(refusal).rejects.toBeInstanceOf(PathSettingError);
      await expect(refusal).rejects.toThrow(shown);
      await expect(refusal).rejects.toThrow(
        `Expected one of these folders there: ${path.join(tempDir, 'lib')}`
      );
    }
  );

  it("refuses a writeTarget naming the profile's folder when that folder does not exist", async () => {
    const missing = path.join(tempDir, 'no-such-profile');
    const refusal = load({ resources: ['./lib'], writeTarget: missing }, missing);

    await expect(refusal).rejects.toBeInstanceOf(PathSettingError);
    await expect(refusal).rejects.toThrow(
      /sets "paths\.writeTarget" to .*no-such-profile.*, and that path/
    );
  });
});

describe('getResourceLocations on the loader', () => {
  const listing: ResourceLocationListing = {
    locations: [
      { path: '/lib/prompts', kind: 'listed', source: 'paths.resources[0]' },
      { path: '/pkg/prompts', kind: 'bundled', source: 'bundled' },
    ],
    writeRoot: '/lib/prompts',
  };

  /** A port whose only member this test reads is `getResourceLocations`. */
  function listingFrom(
    read: (resourceType: string) => ResourceLocationListing
  ): ResourcePathSource {
    const unused = (): never => {
      throw new Error('not read by getResourceLocations');
    };
    return {
      getPromptsPath: unused,
      getGatesPath: unused,
      getFrameworksPath: unused,
      getScriptsPath: unused,
      getStylesPath: unused,
      getBundledResourceDir: unused,
      getResourceLocations: read,
      getOverlayResourceDirs: unused,
      getRuntimeStatePath: unused,
      getStateDatabasePath: unused,
      getProfileResourcesDir: unused,
    };
  }

  it("returns the path source's list and write root for the type asked about", () => {
    const asked: string[] = [];
    const loader = new ConfigLoader(
      '/unused/config.json',
      listingFrom((resourceType) => {
        asked.push(resourceType);
        return listing;
      })
    );

    expect(loader.getResourceLocations('prompts')).toEqual(listing);
    expect(asked).toEqual(['prompts']);
  });

  it('returns undefined, not a guessed list, when no path source is injected', () => {
    const loader = new ConfigLoader('/unused/config.json');

    expect(loader.getResourceLocations('prompts')).toBeUndefined();
  });
});
