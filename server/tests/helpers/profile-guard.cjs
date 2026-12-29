/**
 * Keeps a test run away from the developer's profile, and fails the run naming a suite that would
 * have reached it.
 *
 * WHY. A developer's shell may export `MCP_WORKSPACE` and `MCP_RUNTIME_ROOT` at the library and
 * database they really use. Code under test resolves its folders from those, so a suite that did
 * not decide where to write wrote there: a live `state.db` held 216 test `version_history` rows
 * (measured 2026-12-29). CI exports none of them, so CI stayed green.
 *
 * WHAT IT DOES. Before each test FILE loads, its environment points every folder variable, `HOME`
 * included, at a stand-in profile that only that file has, and removes the variables that name a
 * file or a plugin root. Nothing a suite does can then reach the developer's folders. When the run
 * ends, each stand-in must still be exactly what it was seeded with: an added, changed or removed
 * entry, or a database opened inside it, fails the run with the file's name.
 *
 * WHY STAND-INS AND NOT UNSET VARIABLES. Unset, a leaking suite falls back to the checkout, where
 * a write to an ignored file is invisible and nothing says which suite did it. A variable that is
 * always set also makes CI and a developer's machine behave the same.
 *
 * WHY THE SEEDED `state.db`. `cpm`'s code opens a database only if the file exists, so a stand-in
 * without one would refuse the very write that reached the live database, and leave no trace. The
 * file is empty; opening it is the finding, whether or not anything is written.
 *
 * WHY AN ENVIRONMENT AND NOT A SETUP FILE. `os.homedir()` reads the process's real environment,
 * which code inside jest's sandbox cannot change. An environment runs outside it.
 *
 * A suite that needs one of these variables sets it itself, to a folder it owns:
 * `tests/helpers/resource-locations.ts`.
 *
 * NOT COVERED. A child process spawned with the inherited environment is seen only by what it
 * changes on disk, not by the databases it merely opens (spawns are held by
 * `validate:hermetic-child-env` and `validate:test-location-env`). A read of any other file in a
 * stand-in leaves nothing to find; the stand-in holds nothing to read. Code that asks the password
 * database for the home directory (`os.userInfo().homedir`) goes around `HOME`.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/** Folder variables, each pointed at its own folder of the suite's stand-in profile. */
const REDIRECTED = Object.freeze({
  HOME: 'home',
  USERPROFILE: 'home',
  MCP_WORKSPACE: 'workspace',
  MCP_RUNTIME_ROOT: 'runtime',
  CLAUDE_PLUGIN_DATA: 'plugin-data',
  CLAUDE_PROJECT_DIR: 'project',
});

/**
 * Variables naming a file or an installed package. A stand-in would be refused at startup or read
 * as a broken install, so a suite sees them unset, as CI does.
 */
const REMOVED = Object.freeze([
  'MCP_CONFIG_PATH',
  'MCP_RESOURCES_PATH',
  'MCP_SERVER_ROOT',
  'MCP_SHELL_PRESETS_PATH',
  'MCP_VERDICT_PATTERNS_PATH',
  'CLAUDE_PLUGIN_ROOT',
  'PLUGIN_ROOT',
  'GEMINI_EXTENSION_PATH',
  'extensionPath',
  'CODEX_HOME',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'XDG_CACHE_HOME',
]);

/** Folders whose `runtime-state/state.db` a leaking suite would open. */
const DATABASE_ROOTS = Object.freeze(['runtime', 'workspace', 'plugin-data']);

/** Names the run's directory, from global setup to every environment and to global teardown. */
const RUN_DIR_VARIABLE = 'CPM_TEST_PROFILE_RUN';

/** Everything a stand-in profile holds before its suite runs, relative and `/`-separated. */
const SEEDED = Object.freeze(
  new Set(
    [
      ...new Set(Object.values(REDIRECTED)),
      ...DATABASE_ROOTS.flatMap((root) => [
        `${root}/runtime-state`,
        `${root}/runtime-state/state.db`,
      ]),
    ].sort()
  )
);

/** The stand-in of the test file this process is running, or `undefined` between files. */
let active;

/** Record a database opened inside the running suite's stand-in. */
function recordDatabaseOpen(location) {
  if (active === undefined || typeof location !== 'string') return;
  const inside = path.relative(active.profile, path.resolve(location));
  if (inside.startsWith('..') || path.isAbsolute(inside)) return;
  fs.appendFileSync(path.join(active.dir, 'opened'), `${inside.split(path.sep).join('/')}\n`);
}

/**
 * Wrap `node:sqlite`'s `DatabaseSync` once per process. Jest's `node:sqlite` shim and its core
 * module loader both hand out this same exports object, so code under test gets the wrapper.
 */
function watchDatabaseOpens() {
  let sqlite;
  try {
    sqlite = require('node:sqlite');
  } catch {
    return; // below the server's Node floor: no code under test can open a database either
  }
  if (sqlite.DatabaseSync.watchesStandInProfile === true) return;
  sqlite.DatabaseSync = class extends sqlite.DatabaseSync {
    static watchesStandInProfile = true;

    constructor(location, ...rest) {
      recordDatabaseOpen(location);
      super(location, ...rest);
    }
  };
}

/** Make the run's directory. Called by global setup. */
function openRun() {
  const runDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-test-profile-')));
  process.env[RUN_DIR_VARIABLE] = runDir;
  return runDir;
}

/**
 * Seed one test file's stand-in profile under the run's directory.
 *
 * Built under another name and renamed into place: with `--workerIdleMemoryLimit`, jest can kill a
 * worker it has already handed the next file to (measured 2026-12-29), and a half-built stand-in
 * would read as a suite having removed what was never written.
 */
function createStandIn(runDir, testPath) {
  const building = fs.mkdtempSync(path.join(runDir, 'building-'));
  for (const root of new Set(Object.values(REDIRECTED))) {
    fs.mkdirSync(path.join(building, 'profile', root), { recursive: true });
  }
  for (const root of DATABASE_ROOTS) {
    fs.mkdirSync(path.join(building, 'profile', root, 'runtime-state'));
    fs.writeFileSync(path.join(building, 'profile', root, 'runtime-state', 'state.db'), '');
  }
  fs.writeFileSync(path.join(building, 'suite'), testPath);

  const dir = path.join(runDir, path.basename(building).replace('building-', 'suite-'));
  fs.renameSync(building, dir);
  return { dir, profile: path.join(dir, 'profile') };
}

/**
 * The folder variables of one stand-in, plus what keeps tools working under a moved `HOME`:
 * `PATH` leads with this Node's own folder (a version manager's shim looks under `HOME`), and npm
 * keeps its cache and logs beside the stand-ins rather than in one.
 */
function standInVariables(standIn) {
  const variables = {};
  for (const [name, folder] of Object.entries(REDIRECTED)) {
    variables[name] = path.join(standIn.profile, folder);
  }
  variables.PATH = [path.dirname(process.execPath), process.env.PATH]
    .filter(Boolean)
    .join(path.delimiter);
  variables.npm_config_cache = path.join(path.dirname(standIn.dir), 'npm-cache');
  variables.npm_config_update_notifier = 'false';
  return variables;
}

/**
 * Point this process's environment at `standIn` until the returned function is called, which puts
 * back every variable as it was.
 */
function enter(standIn) {
  const variables = standInVariables(standIn);
  const names = [...Object.keys(variables), ...REMOVED];
  const before = names.map((name) => [name, process.env[name]]);
  for (const name of REMOVED) delete process.env[name];
  for (const [name, value] of Object.entries(variables)) process.env[name] = value;
  watchDatabaseOpens();
  active = standIn;

  return () => {
    active = undefined;
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
}

function listProfile(profile, relative = '') {
  const found = [];
  for (const entry of fs.readdirSync(path.join(profile, relative), { withFileTypes: true })) {
    const name = relative === '' ? entry.name : `${relative}/${entry.name}`;
    found.push(name);
    if (entry.isDirectory()) found.push(...listProfile(profile, name));
  }
  return found;
}

/** What a stand-in shows its suite did to the profile it inherited. Empty when nothing. */
function inspectStandIn(dir) {
  const profile = path.join(dir, 'profile');
  const present = new Set(listProfile(profile));
  const added = [...present].filter((name) => !SEEDED.has(name)).map((name) => `added ${name}`);
  const removed = [...SEEDED].filter((name) => !present.has(name)).map((name) => `removed ${name}`);
  const changed = [...present]
    .filter((name) => name.endsWith('state.db') && SEEDED.has(name))
    .filter((name) => fs.statSync(path.join(profile, name)).size > 0)
    .map((name) => `changed ${name}`);

  const openedLog = path.join(dir, 'opened');
  const opened = fs.existsSync(openedLog)
    ? [...new Set(fs.readFileSync(openedLog, 'utf8').split('\n').filter(Boolean))].map(
        (name) => `opened the database ${name}`
      )
    : [];

  return [...opened, ...changed, ...added, ...removed];
}

/** Every suite of the run that touched its stand-in, as `{ suite, findings }`, by suite path. */
function inspectRun(runDir) {
  return fs
    .readdirSync(runDir)
    .filter((name) => name.startsWith('suite-'))
    .map((name) => path.join(runDir, name))
    .map((dir) => ({
      suite: fs.readFileSync(path.join(dir, 'suite'), 'utf8'),
      findings: inspectStandIn(dir),
    }))
    .filter((result) => result.findings.length > 0)
    .sort((a, b) => a.suite.localeCompare(b.suite));
}

/** The failure text for `inspectRun`'s result. */
function describeLeaks(leaks) {
  const listed = 12;
  return [
    `${leaks.length} test file(s) resolved a folder from the environment they inherited.`,
    'On a machine that exports these variables that folder is the developer’s own profile;',
    'here it was a stand-in. A test must say where its folders are: isolateResourceLocations()',
    'or withResourceLocations() from tests/helpers/resource-locations.ts, or an explicit HOME.',
    '',
    ...leaks.flatMap(({ suite, findings }) => [
      suite,
      ...findings.slice(0, listed).map((finding) => `    ${finding}`),
      ...(findings.length > listed ? [`    and ${findings.length - listed} more`] : []),
    ]),
  ].join('\n');
}

/** Fail on any leak, then remove the run's directory. Called by global teardown. */
function closeRun() {
  const runDir = process.env[RUN_DIR_VARIABLE];
  if (runDir === undefined) {
    throw new Error('The profile guard has no run directory: global setup did not run.');
  }
  let leaks;
  try {
    leaks = inspectRun(runDir);
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true, maxRetries: 5 });
    delete process.env[RUN_DIR_VARIABLE];
  }
  if (leaks.length > 0) throw new Error(describeLeaks(leaks));
}

/**
 * A jest environment class whose test files each run against their own stand-in profile. Each
 * package hands in its own `jest-environment-node`, so the class matches the runner that loads it.
 */
function withStandInProfile(Environment) {
  return class StandInProfileEnvironment extends Environment {
    constructor(config, context) {
      const runDir = process.env[RUN_DIR_VARIABLE];
      if (runDir === undefined) {
        throw new Error('The profile guard has no run directory: global setup did not run.');
      }
      // Before `super`: the sandbox's `process.env` is a copy taken there.
      const restore = enter(createStandIn(runDir, context.testPath));
      try {
        super(config, context);
      } catch (error) {
        restore();
        throw error;
      }
      this.restoreEnvironment = restore;
    }

    async teardown() {
      try {
        await super.teardown();
      } finally {
        this.restoreEnvironment();
      }
    }
  };
}

module.exports = {
  REDIRECTED,
  REMOVED,
  openRun,
  closeRun,
  withStandInProfile,
};
