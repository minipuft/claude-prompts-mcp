// @lifecycle canonical - A gate create or update lands in the location the call names, and the reply says what that did.
/**
 * `resource_manager` gate `create` and `update` take a `location`: a location word (`project`,
 * `profile`) or the absolute path of a `paths.resources` folder. The write lands there, and the
 * reply's first line is the forecast of what that write does (`describeForecast`). An update that
 * names no location and would re-create a gate served from another location is refused before
 * anything is written, with the reply `describeUnnamedFork` gives. A call that names no location
 * and edits in place or plainly creates answers as it always did.
 *
 * A gate served from another location is copied as a whole folder (`gate.yaml`, the guidance file,
 * `examples/` and anything else) into the target, and the update is applied to the copy, as
 * prompts and frameworks are; the forecast says `copied`. A location whose copy the loader refused
 * does not hold the gate, so it is never named as where the gate is served.
 *
 * Every case reads the reply against the disk. Driven through the real `ConfigLoader` and
 * `PathResolver` (project discovery on, a real `paths.resources` list), the real gate loader and
 * registry over every root they resolve (the production `resolveResourceRoots` wiring), the real
 * `GateFileWriter`, and a real `VersionHistoryService` over SQLite.
 *
 * Classification: Integration (real resolver, real loader, real files, real SQLite).
 */

import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { cp, mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  GATE_YAML_PROJECTED_KEYS,
  PRESERVED_GATE_YAML_KEYS,
} from '../../../src/engine/gates/core/gate-yaml-keys.js';
import { GateDefinitionLoader } from '../../../src/engine/gates/core/gate-definition-loader.js';
import { createGateManager } from '../../../src/engine/gates/gate-manager.js';
import { ConfigLoader } from '../../../src/infra/config/index.js';
import { SqliteEngine } from '../../../src/infra/database/index.js';
import { GateToolHandler } from '../../../src/mcp/tools/gate-manager/core/manager.js';
import {
  describeUnnamedFork,
  resolveCallLocation,
} from '../../../src/mcp/tools/shared/call-location.js';
import { VersionHistoryService } from '../../../src/modules/versioning/version-history-service.js';
import { PathResolver } from '../../../src/runtime/paths.js';
import {
  createLoaderRootsSource,
  createResourceFileLocator,
  resolveResourceRoots,
} from '../../../src/runtime/resource-roots.js';
import { setResourceChangeLog } from '../../../src/shared/core/resource-change-log.js';
import { describeForecast } from '../../../src/shared/utils/resource-write-location.js';
import { parseYamlOrThrow, serializeYaml } from '../../../src/shared/utils/yaml/yaml-parser.js';
import { withResourceLocations } from '../../helpers/resource-locations.js';
import { testScratchPath } from '../../helpers/scratch-path.js';

import type { GateManagerInput } from '../../../src/mcp/tools/gate-manager/core/types.js';
import type {
  ConfigManager,
  LogChangeParams,
  Logger,
  ToolResponse,
} from '../../../src/shared/types/index.js';
import type { ResourceLocationScope } from '../../helpers/resource-locations.js';

const logger: Logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

const GATE_ID = 'shared-gate';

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

const yamlOf = (file: string): Record<string, unknown> =>
  parseYamlOrThrow<Record<string, unknown>>(readFileSync(file, 'utf8'));

/**
 * A gate with fields beyond the four a copy always carries (`severity`, a pass criterion), so a
 * write that rebuilt the file from a different gate's fields shows. `marker` goes into the
 * guidance, so a copy can be traced to the folder it came from.
 */
async function writeGateAt(
  gatesRoot: string,
  marker: string,
  fields: { name?: string; severity?: string } = {}
): Promise<string> {
  const dir = path.join(gatesRoot, GATE_ID);
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, 'gate.yaml'),
    [
      `id: ${GATE_ID}`,
      `name: ${fields.name ?? 'Shared Gate'}`,
      'type: validation',
      'description: the original description',
      'guidanceFile: guidance.md',
      `severity: ${fields.severity ?? 'high'}`,
      'pass_criteria:',
      '  - type: inline_guidance',
      `    text: ${marker} reminder`,
      '',
    ].join('\n')
  );
  await writeFile(path.join(dir, 'guidance.md'), `${marker} guidance\n`);
  return dir;
}

/**
 * A gate that declares a non-default value for EVERY key the gate schema declares (bar `guidance`,
 * which lives in `guidance.md`), so a copy that drops or defaults any of them shows.
 */
const EVERY_KEY_GATE: Record<string, unknown> = {
  id: GATE_ID,
  name: 'Every Key Gate',
  type: 'validation',
  description: 'the original description',
  guidanceFile: 'guidance.md',
  subject: 'code-quality',
  severity: 'high',
  enforcementMode: 'advisory',
  gate_type: 'category',
  pass_criteria: [{ type: 'inline_guidance', text: 'BUNDLED reminder' }],
  retry_config: { max_attempts: 4, improvement_hints: false, preserve_context: false },
  activation: { prompt_categories: ['shelf'], explicit_request: true },
  calibration_suite_id: 'suite-7',
  evaluation: { mode: 'judge', model: 'haiku', strict: false },
  blockResponseOnFail: true,
  examples: [{ file: 'examples/pass.md', expect: 'pass' }],
};

/** A `gate.yaml` the loader refuses: its YAML does not parse. */
const REFUSED_GATE_YAML = `id: ${GATE_ID}\nname: [unclosed\n`;

describe('a gate create or update lands in the location the call names', () => {
  let scratch: string;
  let project: string;
  let workspace: string;
  let shared: string;
  let packageRoot: string;
  let locations: ResourceLocationScope;
  let configManager: ConfigManager;
  let db: SqliteEngine;
  let versions: VersionHistoryService;
  let handler: GateToolHandler;
  let resolver: PathResolver;

  const projectGates = (): string => path.join(project, '.claude-prompts', 'resources', 'gates');
  const profileGates = (): string => path.join(workspace, 'resources', 'gates');
  const listedGates = (): string => path.join(shared, 'gates');
  const bundledGates = (): string => path.join(packageRoot, 'resources', 'gates');
  const gateDirUnder = (root: string): string => path.join(root, GATE_ID);

  /** Every location's files, so a refused call is shown to have written nothing anywhere. */
  const everyLocation = (): Record<string, Record<string, string>> => ({
    project: contentsUnder(project),
    profile: contentsUnder(profileGates()),
    listed: contentsUnder(listedGates()),
    bundled: contentsUnder(bundledGates()),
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

    // The production wiring (`module-initializer.ts`): the primary at its own rank inside the
    // whole lookup order, and the roots source for a project folder created late.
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
    handler = new GateToolHandler({
      logger,
      gateManager,
      configManager,
      onRefresh: async () => {},
      resourceFileLocator: createResourceFileLocator(resolver),
    });
    handler.setDatabasePort(db);
  }

  const call = (args: GateManagerInput): Promise<ToolResponse> => handler.handleAction(args, {});
  const update = (fields: Partial<GateManagerInput>): Promise<ToolResponse> =>
    call({ action: 'update', id: GATE_ID, ...fields } as GateManagerInput);

  const versionCount = async (id = GATE_ID): Promise<number> =>
    (await versions.loadHistory('gate', id))?.versions.length ?? 0;

  /** The forecast the handler should lead with, read off the same listing it reads. */
  function expectedForecast(
    id: string,
    requested: string | undefined,
    action: 'create' | 'update' = 'update'
  ): string {
    const location = resolveCallLocation({
      listing: configManager.getResourceLocations('gates'),
      defaultRoot: configManager.getGatesDirectory(),
      id,
      requested,
      holds: (root, gateId) => existsSync(path.join(root, gateId, 'gate.yaml')),
    });
    if (!location.ok) throw new Error(location.refusal);
    return describeForecast(location.forecast, id, { action });
  }

  beforeEach(async () => {
    scratch = testScratchPath('resource-write-location-gate');
    project = path.join(scratch, 'project');
    workspace = path.join(scratch, 'profile');
    shared = path.join(scratch, 'shared');
    packageRoot = path.join(scratch, 'package');
    await mkdir(bundledGates(), { recursive: true });
    await mkdir(profileGates(), { recursive: true });
    // A listed folder must exist before the config naming it is read.
    await mkdir(listedGates(), { recursive: true });
    await writeGateAt(bundledGates(), 'BUNDLED');
  });

  afterEach(async () => {
    locations.cleanup();
    await db.shutdown();
    await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
  });

  it('refuses an update that names no location and would re-create a bundled-only gate in the project', async () => {
    await mkdir(projectGates(), { recursive: true });
    await start();
    expect(configManager.getGatesDirectory()).toBe(projectGates());
    const before = everyLocation();
    const rowsBefore = await versionCount();

    const response = await update({ description: 'meant for every project' });

    const location = resolveCallLocation({
      listing: configManager.getResourceLocations('gates'),
      defaultRoot: projectGates(),
      id: GATE_ID,
      requested: undefined,
      holds: (root, id) => existsSync(path.join(root, id, 'gate.yaml')),
    });
    if (!location.ok) throw new Error(location.refusal);
    expect(response.isError).toBe(true);
    expect(textOf(response)).toBe(describeUnnamedFork(location, GATE_ID));
    expect(firstLine(response)).toBe(
      `"${GATE_ID}" is served from ${bundledGates()} today. This call names no location, so ` +
        `it would copy it into ${projectGates()} (the default write folder here), and that ` +
        `copy would be what this project serves from then on. Nothing was written. To proceed ` +
        `the call must name one location: name the default location to make the copy at ` +
        `${projectGates()} on purpose, or name another location to change or create the copy ` +
        `there. The locations you may name:`
    );
    expect(everyLocation()).toEqual(before);
    expect(filesUnder(projectGates())).toEqual([]);
    expect(await versionCount()).toBe(rowsBefore);
  });

  it('copies the gate folder into the project when the update names it, and says copied first', async () => {
    await mkdir(projectGates(), { recursive: true });
    await start();
    const forecast = expectedForecast(GATE_ID, 'project');
    const bundledBefore = contentsUnder(bundledGates());

    const response = await update({ description: 'the project description', location: 'project' });

    expect(response.isError).toBe(false);
    expect(firstLine(response)).toBe(forecast);
    expect(forecast).toBe(
      `"${GATE_ID}" is copied from ${bundledGates()} into ${projectGates()}. ` +
        `The new copy at ${projectGates()} is what is served from then on.`
    );
    expect(textOf(response)).not.toContain('re-created');
    const written = gateDirUnder(projectGates());
    expect(filesUnder(written)).toEqual(['gate.yaml', 'guidance.md']);
    expect(yamlOf(path.join(written, 'gate.yaml'))).toMatchObject({
      id: GATE_ID,
      name: 'Shared Gate',
      description: 'the project description',
    });
    expect(readFileSync(path.join(written, 'guidance.md'), 'utf8')).toBe('BUNDLED guidance\n');
    // The bundle is never written.
    expect(contentsUnder(bundledGates())).toEqual(bundledBefore);
    expect(lastLine(response)).toBe(`saved: ${path.join(written, 'gate.yaml')}`);
    expect(textOf(response)).toContain(path.join(written, 'guidance.md'));

    const served = await call({ action: 'inspect', id: GATE_ID });
    expect(textOf(served)).toContain('the project description');

    // The version row names the location the call named.
    const history = await versions.loadHistory('gate', GATE_ID);
    expect(history?.versions[0]?.description).toBe(
      `Update via resource_manager (location: project, ${projectGates()})`
    );
  });

  it('writes to the profile while the project copy keeps being served, as a success', async () => {
    await mkdir(projectGates(), { recursive: true });
    await writeGateAt(projectGates(), 'PROJECT');
    await start();
    const projectBefore = contentsUnder(projectGates());
    const bundledBefore = contentsUnder(bundledGates());
    const forecast = expectedForecast(GATE_ID, 'profile');

    const response = await update({ description: 'for every project', location: 'profile' });

    expect(firstLine(response)).toBe(forecast);
    expect(firstLine(response)).toContain(
      `"${GATE_ID}" is copied from ${projectGates()} into ${profileGates()}.`
    );
    expect(firstLine(response)).toContain(
      `this project keeps serving the copy at ${projectGates()}`
    );
    // A write that a higher location outranks is a success, verified against what it wrote.
    expect(response.isError).toBe(false);
    expect(textOf(response)).toContain(`✅ Gate '${GATE_ID}' updated successfully`);
    expect(textOf(response)).not.toMatch(/failed|could not be reloaded|not found/i);
    expect(textOf(response)).toContain('🔄 Gate reloaded');
    // The project copy is still what is served, unchanged, as the forecast said.
    expect(contentsUnder(projectGates())).toEqual(projectBefore);
    expect(contentsUnder(bundledGates())).toEqual(bundledBefore);
    expect(textOf(await call({ action: 'inspect', id: GATE_ID }))).toContain(
      'the original description'
    );
    const written = gateDirUnder(profileGates());
    expect(yamlOf(path.join(written, 'gate.yaml'))['description']).toBe('for every project');
    // Copied from the folder that serves the id (the project's), not the bundle's.
    expect(readFileSync(path.join(written, 'guidance.md'), 'utf8')).toBe('PROJECT guidance\n');
    expect(lastLine(response)).toBe(`saved: ${path.join(written, 'gate.yaml')}`);
    expect((await versions.loadHistory('gate', GATE_ID))?.versions[0]?.description).toBe(
      `Update via resource_manager (location: profile, ${profileGates()})`
    );
  });

  it('an update naming a lower location that holds its own copy edits that copy, with nothing of the served copy', async () => {
    await mkdir(projectGates(), { recursive: true });
    await writeGateAt(projectGates(), 'PROJECT', { name: 'Project Gate', severity: 'critical' });
    await writeGateAt(profileGates(), 'PROFILE', { name: 'Profile Gate', severity: 'low' });
    await start();
    const target = gateDirUnder(profileGates());
    const targetBefore = contentsUnder(target);
    const yamlBefore = yamlOf(path.join(target, 'gate.yaml'));
    const projectBefore = contentsUnder(projectGates());

    const response = await update({ description: 'profile only', location: 'profile' });

    expect(response.isError).toBe(false);
    expect(firstLine(response)).toBe(expectedForecast(GATE_ID, 'profile'));
    expect(yamlOf(path.join(target, 'gate.yaml'))).toEqual({
      ...yamlBefore,
      description: 'profile only',
    });
    const after = contentsUnder(target);
    const { ['gate.yaml']: _yamlBefore, ...otherFilesBefore } = targetBefore;
    const { ['gate.yaml']: yamlText, ...otherFilesAfter } = after;
    expect(otherFilesAfter).toEqual(otherFilesBefore);
    // Nothing of the served (project) copy leaked into the target's.
    expect(yamlText).not.toContain('Project Gate');
    expect(yamlText).not.toContain('critical');
    expect(contentsUnder(projectGates())).toEqual(projectBefore);
  });

  it("a guidance-only update naming a lower location that holds its own copy keeps that copy's gate.yaml byte-identical", async () => {
    await mkdir(projectGates(), { recursive: true });
    await writeGateAt(projectGates(), 'PROJECT', { name: 'Project Gate' });
    await writeGateAt(profileGates(), 'PROFILE', { name: 'Profile Gate', severity: 'low' });
    await start();
    const target = gateDirUnder(profileGates());
    const yamlBefore = readFileSync(path.join(target, 'gate.yaml'), 'utf8');

    const response = await update({ guidance: 'profile guidance, revised', location: 'profile' });

    expect(response.isError).toBe(false);
    expect(readFileSync(path.join(target, 'gate.yaml'), 'utf8')).toBe(yamlBefore);
    expect(readFileSync(path.join(target, 'guidance.md'), 'utf8')).toBe(
      'profile guidance, revised\n'
    );
    expect(lastLine(response)).toBe(`saved: ${path.join(target, 'guidance.md')}`);
  });

  it("logs the change at the file the call wrote, under the call's location", async () => {
    await mkdir(projectGates(), { recursive: true });
    await writeGateAt(projectGates(), 'PROJECT');
    await start();
    const logged: Array<Omit<LogChangeParams, 'source'>> = [];
    setResourceChangeLog({
      logChange: jest.fn(async (params: LogChangeParams) => {
        logged.push(params);
      }),
      getChanges: async () => [],
    });

    try {
      const updated = await update({ description: 'profile copy', location: 'profile' });
      const created = await call({
        action: 'create',
        id: 'profile-note',
        name: 'Profile Note',
        description: 'for every project',
        guidance: 'Check it.',
        location: 'profile',
      } as GateManagerInput);
      await new Promise((resolve) => setImmediate(resolve));

      const updatedFile = path.join(gateDirUnder(profileGates()), 'gate.yaml');
      const createdFile = path.join(profileGates(), 'profile-note', 'gate.yaml');
      expect(updated.isError).toBe(false);
      expect(created.isError).toBe(false);
      expect(logged).toEqual([
        expect.objectContaining({
          operation: 'modified',
          resourceId: GATE_ID,
          filePath: updatedFile,
        }),
        expect.objectContaining({
          operation: 'added',
          resourceId: 'profile-note',
          filePath: createdFile,
        }),
      ]);
    } finally {
      setResourceChangeLog(undefined);
    }
  });

  it('lands in a listed folder named by its absolute path', async () => {
    await mkdir(projectGates(), { recursive: true });
    await start();
    const forecast = expectedForecast(GATE_ID, shared);

    const response = await update({ description: 'listed description', location: shared });

    expect(response.isError).toBe(false);
    expect(firstLine(response)).toBe(forecast);
    const written = gateDirUnder(listedGates());
    expect(yamlOf(path.join(written, 'gate.yaml'))['description']).toBe('listed description');
    expect(lastLine(response)).toBe(`saved: ${path.join(written, 'gate.yaml')}`);
    expect(filesUnder(projectGates())).toEqual([]);
    expect(filesUnder(profileGates())).toEqual([]);
  });

  it.each([
    ['bundled', 'bundled'],
    ['an unlisted folder', '/nowhere/listed'],
  ])('refuses %s with the values it may name, writing nothing', async (_label, requested) => {
    await mkdir(projectGates(), { recursive: true });
    await start();
    const before = everyLocation();
    const rowsBefore = await versionCount();

    const response = await update({ description: 'never lands', location: requested });

    expect(response.isError).toBe(true);
    expect(firstLine(response)).toBe(
      `Cannot write to location "${requested}": ` +
        (requested === 'bundled'
          ? `${bundledGates()} is the server's own resources folder, which is replaced when the ` +
            `package is upgraded, so it is never a write target by name. To make a copy of a ` +
            `bundled resource, name another location and the write copies it there.`
          : 'that folder is not one of the locations this server serves this type from.')
    );
    expect(textOf(response)).toContain(`- project — ${projectGates()} (default)`);
    expect(textOf(response)).toContain(`- profile — ${profileGates()}`);
    expect(textOf(response)).toContain(`- listed — ${listedGates()}`);
    expect(textOf(response)).not.toContain(`- bundled — `);
    expect(everyLocation()).toEqual(before);
    expect(await versionCount()).toBe(rowsBefore);
  });

  it('creates .claude-prompts/ when the update names the project and it is missing, and says the default changes', async () => {
    await start();
    expect(existsSync(path.join(project, '.claude-prompts'))).toBe(false);
    expect(configManager.getGatesDirectory()).toBe(profileGates());

    const response = await update({ description: 'start the project', location: 'project' });

    expect(response.isError).toBe(false);
    expect(firstLine(response)).toBe(
      `"${GATE_ID}" is copied from ${bundledGates()} into ${projectGates()}; the folder ` +
        `${projectGates()} does not exist yet and is created, and from then on a write from ` +
        `this project that names no location lands in the project folder. ` +
        `The new copy at ${projectGates()} is what is served from then on.`
    );
    expect(existsSync(path.join(gateDirUnder(projectGates()), 'gate.yaml'))).toBe(true);
    expect(filesUnder(profileGates())).toEqual([]);
  });

  it('answers an unnamed in-place update exactly as before: no forecast line, no location in the row', async () => {
    await mkdir(projectGates(), { recursive: true });
    await writeGateAt(projectGates(), 'PROJECT');
    await start();

    const response = await update({ description: 'edited in place' });

    expect(response.isError).toBe(false);
    expect(firstLine(response)).toBe(`✅ Gate '${GATE_ID}' updated successfully`);
    expect(textOf(response)).not.toContain('is edited in place');
    expect(lastLine(response)).toBe(
      `saved: ${path.join(gateDirUnder(projectGates()), 'gate.yaml')}`
    );
    const history = await versions.loadHistory('gate', GATE_ID);
    expect(history?.versions[0]?.description).toBe('Update via resource_manager');
  });

  it('creates under the profile when the create names it from a project tree', async () => {
    await mkdir(projectGates(), { recursive: true });
    await start();

    const response = await call({
      action: 'create',
      id: 'profile-note',
      name: 'Profile Note',
      description: 'for every project',
      guidance: 'Check it.',
      location: 'profile',
    } as GateManagerInput);

    const written = path.join(profileGates(), 'profile-note', 'gate.yaml');
    expect(response.isError).toBe(false);
    expect(firstLine(response)).toBe(`"profile-note" is created at ${profileGates()}.`);
    expect(existsSync(written)).toBe(true);
    expect(filesUnder(projectGates())).toEqual([]);
    expect(lastLine(response)).toBe(`saved: ${written}`);
    expect((await versions.loadHistory('gate', 'profile-note'))?.versions[0]?.description).toBe(
      `Created via resource_manager (location: profile, ${profileGates()})`
    );
  });

  it('a plain create that names no location answers as before and writes the default folder', async () => {
    await mkdir(projectGates(), { recursive: true });
    await start();

    const response = await call({
      action: 'create',
      id: 'plain-note',
      name: 'Plain Note',
      description: 'plain',
      guidance: 'Check it.',
    } as GateManagerInput);

    expect(response.isError).toBe(false);
    expect(firstLine(response)).toBe("✅ Gate 'plain-note' created successfully");
    expect(existsSync(path.join(projectGates(), 'plain-note', 'gate.yaml'))).toBe(true);
    expect(lastLine(response)).toBe(
      `saved: ${path.join(projectGates(), 'plain-note', 'gate.yaml')}`
    );
    expect((await versions.loadHistory('gate', 'plain-note'))?.versions[0]?.description).toBe(
      'Created via resource_manager'
    );
  });

  it('copies gate.yaml with every served setting the call did not send, key by key, and every other file byte-equal', async () => {
    // Every schema-declared key bar `guidance`: the projected keys plus the preserved ones, which
    // `gate-yaml-keys.ts` derives from the schema walk. The fixture must cover them all, so a key
    // added to the schema fails here until the fixture declares it and a copy carries it.
    const declared: string[] = [...GATE_YAML_PROJECTED_KEYS, ...PRESERVED_GATE_YAML_KEYS];
    expect(Object.keys(EVERY_KEY_GATE).sort()).toEqual([...declared].sort());
    const servedDir = gateDirUnder(bundledGates());
    await writeFile(path.join(servedDir, 'gate.yaml'), serializeYaml(EVERY_KEY_GATE));
    await mkdir(path.join(servedDir, 'examples'), { recursive: true });
    await writeFile(path.join(servedDir, 'examples', 'pass.md'), 'A passing reply.\n');
    // A file no writer knows about, which only a whole-folder copy carries.
    await writeFile(path.join(servedDir, 'notes.md'), 'BUNDLED notes\n');
    await mkdir(projectGates(), { recursive: true });
    await start();
    const bundledBefore = contentsUnder(bundledGates());

    const response = await update({ description: 'the project description', location: 'project' });

    expect(response.isError).toBe(false);
    const copiedDir = gateDirUnder(projectGates());
    const served = yamlOf(path.join(servedDir, 'gate.yaml'));
    const copied = yamlOf(path.join(copiedDir, 'gate.yaml'));
    for (const key of declared) {
      const expected = key === 'description' ? 'the project description' : served[key];
      expect({ key, value: copied[key] }).toEqual({ key, value: expected });
    }
    expect(copied).toEqual({ ...served, description: 'the project description' });
    // Every other file of the served folder is in the copy, byte for byte.
    const { ['gate.yaml']: _servedYaml, ...servedOthers } = contentsUnder(servedDir);
    const { ['gate.yaml']: _copiedYaml, ...copiedOthers } = contentsUnder(copiedDir);
    expect(Object.keys(copiedOthers).sort()).toEqual([
      path.join('examples', 'pass.md'),
      'guidance.md',
      'notes.md',
    ]);
    expect(copiedOthers).toEqual(servedOthers);
    // The copy loads and is what is served, with no refused file beside it.
    const inspected = textOf(await call({ action: 'inspect', id: GATE_ID }));
    expect(inspected).toContain('the project description');
    expect(inspected).not.toContain('failed to load');
    expect(contentsUnder(bundledGates())).toEqual(bundledBefore);
  });

  it('a gate with an examples folder, copied to a new location, loads there with its example files byte-equal', async () => {
    const servedDir = gateDirUnder(bundledGates());
    await writeFile(
      path.join(servedDir, 'gate.yaml'),
      `${readFileSync(path.join(servedDir, 'gate.yaml'), 'utf8')}examples:\n` +
        '  - file: examples/pass.md\n    expect: pass\n' +
        '  - file: examples/nested/fail.md\n    expect: fail\n'
    );
    await mkdir(path.join(servedDir, 'examples', 'nested'), { recursive: true });
    await writeFile(path.join(servedDir, 'examples', 'pass.md'), 'A passing reply.\n');
    await writeFile(path.join(servedDir, 'examples', 'nested', 'fail.md'), 'A failing reply.\n');
    await start();
    expect(configManager.getGatesDirectory()).toBe(profileGates());

    const response = await update({ description: 'for every project', location: 'profile' });

    expect(response.isError).toBe(false);
    expect(textOf(response)).toContain('🔄 Gate reloaded');
    // The real loader, reading the new location alone, serves the copy and refuses nothing.
    const loader = new GateDefinitionLoader({ gatesDir: profileGates(), enableCache: false });
    const loaded = loader.loadGate(GATE_ID);
    expect(loader.getQuarantine().list()).toEqual([]);
    expect(loaded?.description).toBe('for every project');
    expect(loaded?.examples).toEqual([
      { file: 'examples/pass.md', expect: 'pass' },
      { file: 'examples/nested/fail.md', expect: 'fail' },
    ]);
    const examples = (dir: string): Record<string, string> =>
      contentsUnder(path.join(dir, 'examples'));
    expect(examples(gateDirUnder(profileGates()))).toEqual(examples(servedDir));
    expect(Object.keys(examples(servedDir))).toHaveLength(2);
  });

  it('a write that fails after the copy leaves no copied folder behind, and records nothing', async () => {
    await mkdir(projectGates(), { recursive: true });
    await start();
    const before = everyLocation();
    const rowsBefore = await versionCount();

    // A severity the gate schema refuses: the folder is copied, the edit applied, and the
    // verification of the written gate.yaml fails, so the transaction rolls back.
    const response = await update({ severity: 'not-a-severity', location: 'project' } as never);

    expect(response.isError).toBe(true);
    expect(textOf(response)).toContain('Failed to update gate');
    // Refused by the verification that runs after the copy and the edit, which then rolled back.
    expect(textOf(response)).toContain('restored previous files');
    expect(textOf(response)).toContain('severity');
    expect(existsSync(gateDirUnder(projectGates()))).toBe(false);
    expect(everyLocation()).toEqual(before);
    expect(await versionCount()).toBe(rowsBefore);
  });

  /**
   * An update that names (or defaults to) a location holding a refused `gate.yaml` is the repair of
   * that file, whichever location it is in: it starts from nothing, so a partial body is refused
   * with the quarantine named and the missing fields listed, and nothing is written.
   */
  it.each([
    ['the default folder, the id served from nowhere else', 'default'],
    ['a named location, the id served from the project', 'profile'],
  ])(
    'a partial update of a refused gate.yaml in %s is the repair, refused whole',
    async (_label, at) => {
      await mkdir(projectGates(), { recursive: true });
      await writeGateAt(projectGates(), 'PROJECT');
      const targetRoot = at === 'default' ? projectGates() : profileGates();
      if (at === 'default') await rm(bundledGates(), { recursive: true, force: true });
      else await writeGateAt(profileGates(), 'PROFILE');
      const targetYaml = path.join(gateDirUnder(targetRoot), 'gate.yaml');
      await writeFile(targetYaml, `id: ${GATE_ID}\nname: [unclosed\n`);
      await start();
      const before = everyLocation();
      const rowsBefore = await versionCount();

      const response = await update({
        description: 'profile only',
        ...(at === 'default' ? {} : { location: at }),
      });

      expect(response.isError).toBe(true);
      const text = textOf(response);
      expect(text).toContain(`Gate '${GATE_ID}' is quarantined — the file at ${targetYaml}`);
      expect(text).toContain('Missing: name, guidance.');
      expect(text).not.toContain('could not be loaded');
      expect(text).not.toContain('PROJECT');
      expect(everyLocation()).toEqual(before);
      expect(await versionCount()).toBe(rowsBefore);
    }
  );

  it('a whole-body update naming a location that holds a refused gate.yaml repairs that file, with nothing of the served copy', async () => {
    await mkdir(projectGates(), { recursive: true });
    await writeGateAt(projectGates(), 'PROJECT', { name: 'Project Gate', severity: 'critical' });
    await writeGateAt(profileGates(), 'PROFILE');
    const target = gateDirUnder(profileGates());
    await writeFile(path.join(target, 'gate.yaml'), `id: ${GATE_ID}\nname: [unclosed\n`);
    await start();
    const projectBefore = contentsUnder(projectGates());
    const bundledBefore = contentsUnder(bundledGates());

    const response = await update({
      name: 'Repaired Gate',
      description: 'repaired in the profile',
      guidance: 'Repaired guidance',
      location: 'profile',
    });

    expect(response.isError).toBe(false);
    expect(firstLine(response)).toBe(expectedForecast(GATE_ID, 'profile'));
    expect(textOf(response)).toContain(`Repair written for quarantined gate '${GATE_ID}'`);
    expect(yamlOf(path.join(target, 'gate.yaml'))).toMatchObject({
      name: 'Repaired Gate',
      description: 'repaired in the profile',
    });
    expect(contentsUnder(projectGates())).toEqual(projectBefore);
    expect(contentsUnder(bundledGates())).toEqual(bundledBefore);
    const written = Object.values(contentsUnder(target)).join('\n');
    expect(written).not.toMatch(/PROJECT|Project Gate|critical/);
    expect((await versions.loadHistory('gate', GATE_ID))?.versions[0]?.description).toBe(
      `Repair of quarantined gate via resource_manager (location: profile, ${profileGates()})`
    );
  });

  /**
   * A refused `gate.yaml` serves nothing, so for the forecast its location does not hold the gate:
   * it is never named as where the gate is served, and an update that names it is that file's
   * repair, with the outcome a repair of a refused file in the default folder has.
   */
  describe('a refused copy in the profile, the gate served from the bundle', () => {
    beforeEach(async () => {
      await mkdir(projectGates(), { recursive: true });
      await writeGateAt(profileGates(), 'PROFILE');
      await writeFile(path.join(gateDirUnder(profileGates()), 'gate.yaml'), REFUSED_GATE_YAML);
    });

    it('an unnamed update from the project is refused naming the bundled folder as where the gate is served', async () => {
      await start();
      expect(textOf(await call({ action: 'inspect', id: GATE_ID }))).toContain(
        'the original description'
      );
      const before = everyLocation();
      const rowsBefore = await versionCount();

      const response = await update({ description: 'meant for every project' });

      expect(response.isError).toBe(true);
      expect(firstLine(response)).toBe(
        `"${GATE_ID}" is served from ${bundledGates()} today. This call names no location, so ` +
          `it would copy it into ${projectGates()} (the default write folder here), and that ` +
          `copy would be what this project serves from then on. Nothing was written. To proceed ` +
          `the call must name one location: name the default location to make the copy at ` +
          `${projectGates()} on purpose, or name another location to change or create the copy ` +
          `there. The locations you may name:`
      );
      expect(textOf(response)).toContain(
        `- profile (${profileGates()}): does not hold "${GATE_ID}"`
      );
      expect(textOf(response)).not.toContain(`served from ${profileGates()}`);
      expect(everyLocation()).toEqual(before);
      expect(await versionCount()).toBe(rowsBefore);
    });
  });

  /**
   * The repair of a refused `gate.yaml` has one outcome wherever the file is: the default folder
   * with nothing else serving the gate, or a named location whose gate the bundle serves.
   */
  describe.each([
    ['the default folder, the gate served from nowhere else', 'default', ''],
    ['the profile, named, the gate served from the bundle', 'profile', ''],
    ['a group folder of the default folder, the gate served from nowhere else', 'default', 'team'],
    ['a group folder of the profile, named, the gate served from the bundle', 'profile', 'team'],
  ])('the repair of a refused gate.yaml in %s', (_label, at, group) => {
    const targetRoot = (): string => (at === 'default' ? projectGates() : profileGates());
    // Where the refused file sits: the location itself, or `{location}/{group}`.
    const heldIn = (): string => path.join(targetRoot(), group);
    const targetYaml = (): string => path.join(gateDirUnder(heldIn()), 'gate.yaml');
    const named = at === 'default' ? {} : { location: at };

    beforeEach(async () => {
      await mkdir(projectGates(), { recursive: true });
      if (at === 'default') await rm(bundledGates(), { recursive: true, force: true });
      await writeGateAt(heldIn(), 'TARGET');
      await writeFile(targetYaml(), REFUSED_GATE_YAML);
    });

    it('refuses a partial body whole, naming the quarantined file, writing nothing', async () => {
      await start();
      const before = everyLocation();
      const rowsBefore = await versionCount();

      const response = await update({ description: 'partial', ...named });

      expect(response.isError).toBe(true);
      const text = textOf(response);
      expect(
        text.startsWith(
          `❌ 🚧 Gate '${GATE_ID}' is quarantined — the file at ${targetYaml()} failed to load (`
        )
      ).toBe(true);
      expect(text).toContain('Missing: name, guidance.');
      expect(text).not.toMatch(/could not be loaded|is served from/);
      expect(everyLocation()).toEqual(before);
      expect(await versionCount()).toBe(rowsBefore);
    });

    it('repairs the file from a whole body: it loads, one version row, the bundle untouched', async () => {
      await start();
      const bundledBefore = contentsUnder(bundledGates());

      const response = await update({
        name: 'Repaired Gate',
        description: 'repaired',
        guidance: 'Repaired guidance',
        ...named,
      });

      expect(response.isError).toBe(false);
      const text = textOf(response);
      expect(firstLine(response)).toBe(
        at === 'default'
          ? `🩺 Repair written for quarantined gate '${GATE_ID}'`
          : `"${GATE_ID}" is edited in place at ${heldIn()}.`
      );
      expect(text).toContain(`🩺 Repair written for quarantined gate '${GATE_ID}'`);
      expect(text).toContain(
        `🩹 **Repaired**: \`${targetYaml()}\` now loads and its quarantine record is cleared.`
      );
      const loader = new GateDefinitionLoader({ gatesDir: targetRoot(), enableCache: false });
      expect(loader.loadGate(GATE_ID)?.name).toBe('Repaired Gate');
      // The repair writes the refused file itself, never a second gate beside its group folder.
      expect(filesUnder(targetRoot())).toEqual(
        ['gate.yaml', 'guidance.md'].map((file) => path.join(group, GATE_ID, file))
      );
      expect(contentsUnder(bundledGates())).toEqual(bundledBefore);
      expect(filesUnder(at === 'default' ? profileGates() : projectGates())).toEqual([]);
      const history = await versions.loadHistory('gate', GATE_ID);
      expect(history?.versions).toHaveLength(1);
      expect(history?.versions[0]?.description).toBe(
        `Repair of quarantined gate via resource_manager` +
          (at === 'default' ? '' : ` (location: profile, ${heldIn()})`)
      );
    });
  });

  /**
   * A gate that loads from a group folder (`{location}/{group}/{id}/gate.yaml`) is held by that
   * location as a flat one is: an update there edits it where it sits, and one that would copy it
   * elsewhere names where it is served from.
   */
  describe('a healthy gate in a group folder', () => {
    it.each([
      ['the profile, named, the bundle holding a flat copy', 'profile'],
      ['the default folder, no location named, the bundle holding a flat copy', 'default'],
    ])('in %s, is edited in place, with no flat copy beside it', async (_label, at) => {
      await mkdir(projectGates(), { recursive: true });
      const targetRoot = at === 'default' ? projectGates() : profileGates();
      const group = path.join(targetRoot, 'team');
      await writeGateAt(group, 'GROUPED', { name: 'Grouped Gate' });
      await start();
      const bundledBefore = contentsUnder(bundledGates());

      const response = await update({
        description: 'edited in the group',
        ...(at === 'default' ? {} : { location: at }),
      });

      expect(response.isError).toBe(false);
      expect(firstLine(response)).toBe(
        at === 'default'
          ? `✅ Gate '${GATE_ID}' updated successfully`
          : `"${GATE_ID}" is edited in place at ${group}.`
      );
      expect(filesUnder(targetRoot)).toEqual(
        ['gate.yaml', 'guidance.md'].map((file) => path.join('team', GATE_ID, file))
      );
      expect(yamlOf(path.join(gateDirUnder(group), 'gate.yaml'))).toMatchObject({
        name: 'Grouped Gate',
        description: 'edited in the group',
      });
      expect(contentsUnder(bundledGates())).toEqual(bundledBefore);
      expect(textOf(await call({ action: 'inspect', id: GATE_ID }))).toContain(
        'edited in the group'
      );
    });

    it('that only the bundle holds, is not copied by an update naming no location', async () => {
      await mkdir(projectGates(), { recursive: true });
      await rm(bundledGates(), { recursive: true, force: true });
      await writeGateAt(path.join(bundledGates(), 'team'), 'GROUPED');
      await start();
      const before = everyLocation();

      const response = await update({ description: 'meant for every project' });

      expect(response.isError).toBe(true);
      expect(firstLine(response)).toContain(`"${GATE_ID}" is served from ${bundledGates()} today.`);
      expect(everyLocation()).toEqual(before);
    });

    it('is edited in its flat folder when a refused file of a group folder is no longer what loads', async () => {
      await mkdir(projectGates(), { recursive: true });
      const group = path.join(profileGates(), 'team');
      await writeGateAt(group, 'TARGET');
      await writeFile(path.join(gateDirUnder(group), 'gate.yaml'), REFUSED_GATE_YAML);
      await start();
      // Added after the refusal was recorded: the loader reads the flat file before a group's.
      await writeGateAt(profileGates(), 'FLAT', { name: 'Flat Gate' });
      const groupBefore = contentsUnder(group);

      const response = await update({ description: 'edited flat', location: 'profile' });

      expect(response.isError).toBe(false);
      expect(firstLine(response)).toBe(`"${GATE_ID}" is edited in place at ${profileGates()}.`);
      expect(yamlOf(path.join(gateDirUnder(profileGates()), 'gate.yaml'))).toMatchObject({
        name: 'Flat Gate',
        description: 'edited flat',
      });
      expect(contentsUnder(group)).toEqual(groupBefore);
    });
  });

  /** A copied gate keeps the guidance file name its own `gate.yaml` declares. */
  describe('a gate whose guidance file is not guidance.md', () => {
    const declareGuidanceFile = async (name: string): Promise<void> => {
      const yaml = path.join(gateDirUnder(bundledGates()), 'gate.yaml');
      const text = readFileSync(yaml, 'utf8');
      await writeFile(yaml, text.replace('guidanceFile: guidance.md', `guidanceFile: ${name}`));
    };

    it.each([
      ['a description', { description: 'edited' }, 'BUNDLED guidance\n'],
      ['the guidance', { guidance: 'New guidance' }, 'New guidance\n'],
    ])(
      'copied by an update of %s, loads with the right text under the same file name',
      async (_label, fields, expected) => {
        const source = gateDirUnder(bundledGates());
        await rm(path.join(source, 'guidance.md'));
        await writeFile(path.join(source, 'rules.md'), 'BUNDLED guidance\n');
        await declareGuidanceFile('rules.md');
        await mkdir(projectGates(), { recursive: true });
        await start();

        const response = await update({ ...fields, location: 'project' });

        expect(response.isError).toBe(false);
        const copy = gateDirUnder(projectGates());
        expect(filesUnder(copy)).toEqual(['gate.yaml', 'rules.md']);
        expect(yamlOf(path.join(copy, 'gate.yaml'))['guidanceFile']).toBe('rules.md');
        const loader = new GateDefinitionLoader({ gatesDir: projectGates(), enableCache: false });
        expect(loader.loadGate(GATE_ID)?.guidance).toBe(expected);
      }
    );

    it.each([
      ['the guidance, copied into the project', { guidance: 'New guidance' }, 'bundled'],
      ['the description, edited in place', { description: 'edited' }, 'project'],
    ])(
      'outside the gate folder, refuses an update of %s, naming the gate and the file',
      async (_label, fields, heldBy) => {
        const heldIn = heldBy === 'project' ? projectGates() : bundledGates();
        await mkdir(projectGates(), { recursive: true });
        await declareGuidanceFile('../shared.md');
        if (heldBy === 'project') {
          await cp(bundledGates(), projectGates(), { recursive: true });
        }
        await writeFile(path.join(heldIn, 'shared.md'), 'SHARED guidance\n');
        await start();
        const before = everyLocation();
        const rowsBefore = await versionCount();

        const response = await update({ ...fields, location: 'project' });

        expect(response.isError).toBe(true);
        expect(textOf(response)).toBe(
          `❌ Gate '${GATE_ID}' was not changed: ` +
            `${path.join(gateDirUnder(heldIn), 'gate.yaml')} names '../shared.md' as its ` +
            `guidance file, which is outside the gate's own folder, and a write stays inside ` +
            `that folder. Nothing was written. Move the file into the gate's folder, set ` +
            `\`guidanceFile\` to its name there, then send the call again.`
        );
        expect(everyLocation()).toEqual(before);
        expect(await versionCount()).toBe(rowsBefore);
      }
    );
  });

  it('with nothing serving the gate and a refused file in the bundle, an unnamed whole-body update writes the project and leaves that file untouched', async () => {
    await mkdir(projectGates(), { recursive: true });
    const refusedYaml = path.join(gateDirUnder(bundledGates()), 'gate.yaml');
    await writeFile(refusedYaml, REFUSED_GATE_YAML);
    await start();
    const bundledBefore = contentsUnder(bundledGates());

    const response = await update({
      name: 'Project Gate',
      description: 'written in the project',
      guidance: 'Project guidance',
    });

    const writtenYaml = path.join(gateDirUnder(projectGates()), 'gate.yaml');
    expect(response.isError).toBe(false);
    expect(firstLine(response)).toBe(`🩺 Repair written for quarantined gate '${GATE_ID}'`);
    expect(textOf(response)).toContain(
      `🚧 **The refused file was in another root and was not touched.** This repair wrote ` +
        `\`${writtenYaml}\`; \`${refusedYaml}\` stays quarantined.`
    );
    expect(lastLine(response)).toBe(`saved: ${writtenYaml}`);
    expect(filesUnder(gateDirUnder(projectGates()))).toEqual(['gate.yaml', 'guidance.md']);
    expect(yamlOf(writtenYaml)).toMatchObject({ name: 'Project Gate' });
    expect(contentsUnder(bundledGates())).toEqual(bundledBefore);
    expect(filesUnder(profileGates())).toEqual([]);
    expect(await versionCount()).toBe(1);
  });

  it('refuses an update whose target gate.yaml cannot be loaded and was never quarantined, writing nothing', async () => {
    await mkdir(projectGates(), { recursive: true });
    await writeGateAt(projectGates(), 'PROJECT');
    await writeGateAt(profileGates(), 'PROFILE');
    await start();
    // Broken after the server loaded it, so the server holds no quarantine record of the file.
    const targetYaml = path.join(gateDirUnder(profileGates()), 'gate.yaml');
    await writeFile(targetYaml, `id: ${GATE_ID}\nname: [unclosed\n`);
    const before = everyLocation();
    const rowsBefore = await versionCount();

    const response = await update({ description: 'profile only', location: 'profile' });

    expect(response.isError).toBe(true);
    const text = textOf(response);
    expect(text).toContain(`Gate "${GATE_ID}" was not updated.`);
    expect(text).toContain(`held at ${profileGates()} could not be loaded`);
    expect(text).toContain("the loader's reason:");
    expect(text).toContain(`The file it refused: ${targetYaml}.`);
    expect(text).toContain(
      `repair the copy at ${profileGates()} by hand, or name a different location.`
    );
    expect(text).not.toMatch(/updated successfully|saved:/);
    expect(everyLocation()).toEqual(before);
    expect(await versionCount()).toBe(rowsBefore);
  });
});
