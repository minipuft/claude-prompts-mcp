// @lifecycle test - A suite that reaches the profile it inherited fails the run, by name
/**
 * Runs a real jest over planted suites with the real `profile-guard` environment, setup and
 * teardown, from a shell whose folder variables name a "developer's" profile:
 *
 *   - a suite that writes under `os.homedir()`, one that writes a resource into `MCP_WORKSPACE`
 *     and one that only opens the database under `MCP_RUNTIME_ROOT` fail the run, each by name;
 *   - a suite that sets its own folder is not named;
 *   - the developer's profile is byte-identical afterwards.
 *
 * The last block holds the wiring: both packages' jest configs load the guard.
 */

import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const HELPERS = path.join(SERVER_ROOT, 'tests', 'helpers');
const requireFromServer = createRequire(path.join(SERVER_ROOT, 'package.json'));
const JEST = path.join(SERVER_ROOT, 'node_modules', 'jest', 'bin', 'jest.js');

const PLANTS: Record<string, string> = {
  'writes-under-home.test.js': `
    const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
    test('plant', () => fs.writeFileSync(path.join(os.homedir(), 'planted'), 'x'));`,
  'writes-into-workspace.test.js': `
    const fs = require('node:fs'), path = require('node:path');
    test('plant', () => {
      const dir = path.join(process.env.MCP_WORKSPACE, 'resources');
      fs.mkdirSync(dir, { recursive: true });
    });`,
  'only-opens-the-database.test.js': `
    const path = require('node:path');
    const { DatabaseSync } = require('node:sqlite');
    test('plant', () => {
      const root = process.env.MCP_RUNTIME_ROOT;
      new DatabaseSync(path.join(root, 'runtime-state', 'state.db')).close();
    });`,
  'names-its-own-folder.test.js': `
    const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
    test('clean', () => {
      process.env.MCP_WORKSPACE = fs.mkdtempSync(path.join(os.tmpdir(), 'plant-own-'));
      fs.writeFileSync(path.join(process.env.MCP_WORKSPACE, 'mine'), 'x');
      fs.rmSync(process.env.MCP_WORKSPACE, { recursive: true });
    });`,
};

let scratch: string;

beforeEach(() => {
  scratch = mkdtempSync(path.join(tmpdir(), 'profile-guard-run-'));
});

afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

function runJest(plants: string[]): { status: number | null; output: string; developer: string } {
  const project = path.join(scratch, 'project');
  const developer = path.join(scratch, 'developer');
  mkdirSync(project);
  mkdirSync(path.join(developer, 'runtime-state'), { recursive: true });
  writeFileSync(path.join(developer, 'runtime-state', 'state.db'), '');
  for (const name of plants) writeFileSync(path.join(project, name), PLANTS[name]!);
  const config = {
    rootDir: project,
    testMatch: ['<rootDir>/*.test.js'],
    transform: {},
    testEnvironment: path.join(HELPERS, 'profile-guard.environment.cjs'),
    globalSetup: path.join(HELPERS, 'profile-guard.setup.cjs'),
    globalTeardown: path.join(HELPERS, 'profile-guard.teardown.cjs'),
    moduleNameMapper: { '^node:sqlite$': path.join(HELPERS, 'node-sqlite-shim.cjs') },
  };

  const run = spawnSync(
    process.execPath,
    [JEST, '--runInBand', '--config', JSON.stringify(config)],
    {
      cwd: project,
      encoding: 'utf8',
      env: {
        PATH: process.env['PATH'],
        HOME: developer,
        MCP_WORKSPACE: developer,
        MCP_RUNTIME_ROOT: developer,
      },
    }
  );
  return { status: run.status, output: `${run.stdout}${run.stderr}`, developer };
}

const everythingUnder = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, encoding: 'utf8' }).sort();

describe('the profile guard over a real jest run', () => {
  it('fails the run naming each leaking suite, and leaves the developer’s profile alone', () => {
    const { status, output, developer } = runJest(Object.keys(PLANTS));

    // Every test passed: the guard alone fails the run.
    expect(output).toContain('Tests:       4 passed, 4 total');
    expect(status).not.toBe(0);
    expect(output).toContain('3 test file(s) resolved a folder from the environment');
    expect(output).toMatch(/writes-under-home\.test\.js\n\s+added home\/planted/);
    expect(output).toMatch(/writes-into-workspace\.test\.js\n\s+added workspace\/resources/);
    expect(output).toMatch(
      /only-opens-the-database\.test\.js\n\s+opened the database runtime\/runtime-state\/state\.db/
    );
    expect(output).not.toContain('names-its-own-folder.test.js\n    ');
    expect(everythingUnder(developer)).toEqual([
      'runtime-state',
      path.join('runtime-state', 'state.db'),
    ]);
  }, 60_000);

  it('passes a run whose suites name their own folders', () => {
    const { status, output } = runJest(['names-its-own-folder.test.js']);

    expect(output).toContain('Tests:       1 passed, 1 total');
    expect(status).toBe(0);
  }, 60_000);
});

describe('both packages load the guard', () => {
  it.each([
    ['server', SERVER_ROOT, 'run-guards'],
    ['cli', path.join(SERVER_ROOT, '..', 'cli'), 'profile-guard'],
  ])('%s', (_package, root, hooks) => {
    const config = requireFromServer(path.join(root, 'jest.config.cjs')) as Record<string, string>;

    expect(config['testEnvironment']).toContain('profile-guard.environment.cjs');
    expect(config['globalSetup']).toContain(`${hooks}.setup.cjs`);
    expect(config['globalTeardown']).toContain(`${hooks}.teardown.cjs`);
  });
});
