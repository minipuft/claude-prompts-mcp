/** Stage Codex adapters linked to one verified checkout build. */
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { checkoutBuild } from "./codex-dev-link.mjs";

const MANAGER = "claude-prompts-codex-dev";
const MARKER = ".codex-dev-plugin.json";
const OMIT = new Set([
  ".git",
  "node_modules",
  "runtime-state",
  "logs",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".cache",
  "cache",
  "caches",
  "tests",
]);
const RETIRED_TRACKER = "hooks/ralph-context-tracker.py";

function hash(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function hashEntries(entries) {
  return hash(
    JSON.stringify(
      Object.entries(entries).sort(([a], [b]) => a.localeCompare(b)),
    ),
  );
}

async function optionalStat(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function optionalManifest(root) {
  const path = join(root, MARKER);
  if (!(await optionalStat(path))) return null;
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink())
    throw new Error(`Invalid ownership manifest: ${path}`);
  const manifest = JSON.parse(await readFile(path, "utf8"));
  if (
    manifest.manager !== MANAGER ||
    ![1, 2].includes(manifest.schemaVersion) ||
    !manifest.files
  ) {
    throw new Error(`Unrecognized managed artifact: ${root}`);
  }
  return manifest;
}

function isExcluded(name) {
  return OMIT.has(name) || name.endsWith(".pyc") || name.endsWith(".pyo");
}

async function collectTree(root, prefix, entries) {
  const children = await readdir(root, { withFileTypes: true });
  for (const child of children.sort((a, b) => a.name.localeCompare(b.name))) {
    if (isExcluded(child.name)) continue;
    const path = join(root, child.name);
    const target = `${prefix}${child.name}`;
    if (child.isSymbolicLink())
      throw new Error(`Runtime input must be a real file/directory: ${path}`);
    if (child.isDirectory()) await collectTree(path, `${target}/`, entries);
    else if (child.isFile()) entries.set(target, path);
    else throw new Error(`Unsupported runtime input: ${path}`);
  }
}

async function requireFile(path) {
  const info = await optionalStat(path);
  if (!info?.isFile() || info.isSymbolicLink())
    throw new Error(`Missing regular runtime file: ${path}`);
  return path;
}

function wrapperRuntimePath(path) {
  return (
    path === ".mcp.json" ||
    path === "package.json" ||
    path === "downstream-contract.json" ||
    path.startsWith(".codex-plugin/") ||
    path === "bin/start-mcp.mjs" ||
    (path.startsWith("hooks/") &&
      path !== "hooks/lib" &&
      !path.startsWith("hooks/lib/"))
  );
}

async function wrapperEntries(root) {
  const result = spawnSync("git", ["ls-files", "-z"], {
    cwd: root,
    encoding: "utf8",
  });
  if (result.error || result.status !== 0)
    throw new Error(`Cannot enumerate tracked wrapper runtime: ${root}`);
  const entries = new Map();
  for (const path of result.stdout.split("\0").filter(wrapperRuntimePath)) {
    if (path.split("/").some(isExcluded) || path === RETIRED_TRACKER) continue;
    entries.set(path, await requireFile(join(root, path)));
  }
  for (const path of [
    ".mcp.json",
    ".codex-plugin/plugin.json",
    "package.json",
    "bin/start-mcp.mjs",
    "hooks/hooks.json",
    "hooks/_codex_bootstrap.py",
  ]) {
    if (!entries.has(path))
      throw new Error(`Wrapper runtime is not tracked: ${path}`);
  }
  return entries;
}

function shellArgument(value) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

export function rebuildCommand({ upstreamRoot, wrapperRoot, destination }) {
  const script = join(upstreamRoot, "scripts/codex-server.mjs");
  const config = resolve(destination, "../../..", "config.toml");
  return `node ${shellArgument(script)} dev --wrapper ${shellArgument(wrapperRoot)} --config ${shellArgument(config)}`;
}

async function verifyBuildSources(server, command) {
  const { checkDistFreshness } = await import(
    pathToFileURL(join(server, "scripts/lib/dist-freshness.js")).href
  );
  const fresh = checkDistFreshness(
    join(server, "dist/index.js"),
    join(server, "src"),
  );
  if (!fresh.fresh) throw new Error(`${fresh.reason}\n${command}`);
  // A backdated source edit can predate the bundle. Compare esbuild's embedded
  // sources once before staging; launches only need the verified content pins.
  const map = JSON.parse(
    await readFile(join(server, "dist/index.js.map"), "utf8"),
  );
  if (!map.sources?.includes("../src/index.ts"))
    throw new Error(
      `Missing server entry in build source map. Run:\n${command}`,
    );
  for (const [index, path] of map.sources.entries()) {
    if (!path.startsWith("../src/")) continue;
    const name = path.slice(3);
    assertRelativeArtifactPath(name);
    if (
      map.sourcesContent?.[index] !==
      (await readFile(join(server, name), "utf8"))
    )
      throw new Error(`Stale server build for ${name}. Run:\n${command}`);
  }
}

function devBootstrap(source, upstreamRoot) {
  // Both supported wrappers have different resolvers but the same import and
  // workspace boundaries. Keep the adapter's tool translation and client routing.
  const start = source.indexOf("_HOOKS_DIR = Path(__file__)");
  const end = source.indexOf('os.environ.setdefault("MCP_WORKSPACE"');
  const suffix = source.indexOf("\n", end);
  if (start === -1 || end <= start)
    throw new Error("Unsupported Codex bootstrap layout");
  const imports = source
    .slice(0, start)
    .replace(
      /"""[\s\S]*?"""/,
      '"""Codex adapters using the verified development checkout."""',
    );
  return (
    imports +
    `UPSTREAM_HOOKS_DIR = Path(${JSON.stringify(join(upstreamRoot, "hooks"))})
LIB_DIR = UPSTREAM_HOOKS_DIR / "lib"
if not (LIB_DIR / "workspace.py").is_file():
    raise FileNotFoundError(f"Missing checkout hook library at {LIB_DIR}")
sys.dont_write_bytecode = True
_dev_workspace = Path(tempfile.gettempdir()) / "codex-prompts-dev"
_dev_runtime = Path(os.environ.get("MCP_RUNTIME_ROOT") or _dev_workspace / "server")
_dev_runtime.mkdir(parents=True, exist_ok=True)
os.environ["MCP_RUNTIME_ROOT"] = str(_dev_runtime)
os.environ["MCP_WORKSPACE"] = str(_dev_runtime.parent if _dev_runtime.name == "server" else _dev_runtime)
` +
    (suffix < 0 ? "" : source.slice(suffix))
  );
}

function devHooks(source, entries) {
  const manifest = JSON.parse(source);
  for (const [event, groups] of Object.entries(manifest.hooks)) {
    manifest.hooks[event] = groups.filter((group) => {
      group.hooks = group.hooks.filter((hook) => {
        if (!hook.command?.endsWith("/" + RETIRED_TRACKER)) return true;
        // Running sessions can retain an old command after Codex replaces the
        // same-version cache. Leave an inert target only for those wrappers.
        if (event === "PostToolUse")
          entries.set(
            RETIRED_TRACKER,
            Buffer.from(
              "# Retired event retained by an existing Codex session.\n",
            ),
          );
        return false;
      });
      return group.hooks.length > 0;
    });
  }
  return JSON.stringify(manifest, null, 2) + "\n";
}

async function linkAdapters(entries, pin) {
  const registration = JSON.parse(
    await readFile(entries.get(".mcp.json"), "utf8"),
  ).mcpServers?.["codex-prompts"];
  if (
    registration?.command !== "node" ||
    registration.args?.join(" ") !==
      "./bin/start-mcp.mjs --transport=stdio --client=codex"
  )
    throw new Error(
      "Expected a Codex stdio registration for bin/start-mcp.mjs",
    );
  const bootstrap = "hooks/_codex_bootstrap.py";
  const hooks = "hooks/hooks.json";
  entries.set(
    bootstrap,
    Buffer.from(
      devBootstrap(
        await readFile(entries.get(bootstrap), "utf8"),
        pin.upstreamRoot,
      ),
    ),
  );
  entries.set(
    hooks,
    Buffer.from(devHooks(await readFile(entries.get(hooks), "utf8"), entries)),
  );
  entries.set(
    "bin/codex-dev-link.mjs",
    join(import.meta.dirname, "codex-dev-link.mjs"),
  );
  entries.set(
    "bin/start-mcp.mjs",
    Buffer.from(
      `import { launchCheckout } from "./codex-dev-link.mjs";\nawait launchCheckout(${JSON.stringify(pin, null, 2)});\n`,
    ),
  );
}

async function fileHashes(entries) {
  const files = {};
  for (const [path, input] of entries)
    files[path] = hash(Buffer.isBuffer(input) ? input : await readFile(input));
  return files;
}

async function liveHash(root, prefix, extra = []) {
  const entries = new Map();
  await collectTree(root, prefix, entries);
  entries.delete(RETIRED_TRACKER);
  for (const name of extra)
    entries.set(name, await requireFile(join(root, "..", name)));
  return hashEntries(await fileHashes(entries));
}

async function inventory(
  { upstreamRoot, wrapperRoot, destination },
  verify = false,
) {
  upstreamRoot = await realpath(upstreamRoot);
  wrapperRoot = await realpath(wrapperRoot);
  const server = join(upstreamRoot, "server");
  const command = rebuildCommand({ upstreamRoot, wrapperRoot, destination });
  const build = checkoutBuild(server);
  if (verify) await verifyBuildSources(server, command);
  const entries = await wrapperEntries(wrapperRoot);
  await linkAdapters(entries, {
    upstreamRoot,
    ...build,
    rebuildCommand: command,
  });
  const files = await fileHashes(entries);
  const enginePackage = JSON.parse(
    await readFile(join(server, "package.json"), "utf8"),
  );
  const pluginPackage = JSON.parse(
    await readFile(join(wrapperRoot, ".codex-plugin/plugin.json"), "utf8"),
  );
  if (
    enginePackage.name !== "claude-prompts" ||
    pluginPackage.name !== "codex-prompts" ||
    typeof enginePackage.version !== "string" ||
    typeof pluginPackage.version !== "string"
  )
    throw new Error(
      "Runtime package identities do not match Claude Prompts and Codex Prompts.",
    );
  const metadata = {
    schemaVersion: 2,
    manager: MANAGER,
    mode: "checkout",
    upstreamRoot,
    wrapperRoot,
    engineVersion: enginePackage.version,
    pluginVersion: pluginPackage.version,
    ...build,
    sharedHooksHash: await liveHash(join(upstreamRoot, "hooks"), "hooks/"),
    resourcesHash: await liveHash(join(server, "resources"), "resources/", [
      "config.json",
      "config.schema.json",
    ]),
    adaptersHash: hashEntries(files),
  };
  const sourceHash = hashEntries(metadata);
  return {
    entries,
    provenance: {
      ...metadata,
      sourceHash,
      artifactHash: hashEntries({ ...files, sourceHash }),
      files,
    },
  };
}

function assertRelativeArtifactPath(path) {
  if (
    isAbsolute(path) ||
    path.split(/[\\/]/).some((part) => part === ".." || part === "")
  ) {
    throw new Error(`Unsafe artifact manifest path: ${path}`);
  }
}

async function compareArtifact(root, expected) {
  const missing = [];
  const changed = [];
  if (expected.schemaVersion === 2) {
    const {
      files,
      artifactHash,
      sourceHash,
      stagedAt: _stagedAt,
      ...metadata
    } = expected;
    if (
      sourceHash !== hashEntries(metadata) ||
      artifactHash !== hashEntries({ ...files, sourceHash })
    )
      changed.push(MARKER);
  }
  for (const [path, digest] of Object.entries(expected.files)) {
    assertRelativeArtifactPath(path);
    const candidate = join(root, path);
    const info = await optionalStat(candidate);
    if (!info?.isFile() || info.isSymbolicLink()) missing.push(path);
    else if (hash(await readFile(candidate)) !== digest) changed.push(path);
  }
  // Root hooks/lib changes upstream-hook resolution into adapter recursion.
  if (await optionalStat(join(root, "hooks/lib")))
    changed.push("hooks/lib (must be absent)");
  return {
    matches: missing.length === 0 && changed.length === 0,
    missing,
    changed,
  };
}

async function assertDestinationOwnership(destination, wrapperRoot) {
  const info = await optionalStat(destination);
  if (!info) return false;
  if (info.isSymbolicLink()) {
    const target = resolve(dirname(destination), await readlink(destination));
    if ((await realpath(target)) === (await realpath(wrapperRoot))) return true;
    throw new Error(`Refusing unknown plugin source symlink: ${destination}`);
  }
  if (!info.isDirectory() || !(await optionalManifest(destination))) {
    throw new Error(`Refusing unmanaged plugin source: ${destination}`);
  }
  return true;
}

async function materialize(stage, snapshot) {
  for (const [path, source] of snapshot.entries) {
    const output = join(stage, path);
    await mkdir(dirname(output), { recursive: true });
    if (Buffer.isBuffer(source)) await writeFile(output, source);
    else await copyFile(source, output);
    if (hash(await readFile(output)) !== snapshot.provenance.files[path]) {
      throw new Error(`Runtime input changed during staging: ${source}`);
    }
  }
  const provenance = {
    ...snapshot.provenance,
    stagedAt: new Date().toISOString(),
  };
  await writeFile(
    join(stage, MARKER),
    `${JSON.stringify(provenance, null, 2)}\n`,
    { mode: 0o600 },
  );
  return provenance;
}

function cleanProbeEnvironment(workspace, pluginRoot) {
  const env = { ...process.env };
  for (const key of [
    "MCP_CONFIG_PATH",
    "CODEX_PROMPTS_CONFIG_PATH",
    "CLAUDE_PLUGIN_DATA",
    // The server refuses to start while it is set; an owner's export must not reach the probe.
    "MCP_RESOURCES_PATH",
    "PYTHONPATH",
  ])
    delete env[key];
  return {
    ...env,
    MCP_WORKSPACE: workspace,
    HOME: workspace,
    MCP_RUNTIME_ROOT: join(workspace, "server"),
    CLAUDE_PLUGIN_ROOT: pluginRoot,
    PLUGIN_ROOT: pluginRoot,
    PYTHONDONTWRITEBYTECODE: "1",
  };
}

function verifyInitialize(pluginRoot, env, inspectRouting) {
  return new Promise((fulfill, reject) => {
    const child = spawn(
      process.execPath,
      ["bin/start-mcp.mjs", "--transport=stdio", "--client=codex"],
      {
        cwd: pluginRoot,
        env,
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    const lines = createInterface({ input: child.stdout });
    let stderr = "";
    let initialized;
    let finished = false;
    const finish = (error, value) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      lines.close();
      child.stdin.destroy();
      const forceStop = setTimeout(() => child.kill("SIGKILL"), 2000);
      child.once("close", () => {
        clearTimeout(forceStop);
        if (error) reject(error);
        else fulfill(value);
      });
      child.kill("SIGTERM");
    };
    const timer = setTimeout(
      () =>
        finish(
          new Error(`Staged MCP handshake timed out: ${stderr.slice(-1200)}`),
        ),
      30000,
    );
    child.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-4000);
    });
    child.on("error", (error) => finish(error));
    child.stdin.on("error", (error) => finish(error));
    child.on("exit", (code) =>
      finish(
        new Error(
          `Staged MCP exited (${code}) before verification: ${stderr.slice(-1200)}`,
        ),
      ),
    );
    lines.on("line", (line) => {
      let response;
      try {
        response = JSON.parse(line);
      } catch {
        return;
      }
      if (response.error)
        return finish(
          new Error(
            `Staged MCP request failed: ${JSON.stringify(response.error)}`,
          ),
        );
      if (response.id === 1) {
        initialized = response.result;
        child.stdin.write(
          `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
        );
        child.stdin.write(
          `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })}\n`,
        );
      }
      if (response.id === 2) {
        try {
          inspectRouting();
          finish(null, { initialized, tools: response.result?.tools });
        } catch (error) {
          finish(error);
        }
      }
    });
    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "codex-dev-stage", version: "1" },
        },
      })}\n`,
    );
  });
}

function runPython(pluginRoot, env, args, input = "") {
  const result = spawnSync("python3", args, {
    cwd: pluginRoot,
    env,
    input,
    encoding: "utf8",
    timeout: 30000,
  });
  if (result.error || result.status !== 0) {
    throw new Error(
      `Staged Python verification failed: ${result.error?.message ?? result.stderr.slice(-1200)}`,
    );
  }
  return result.stdout;
}

/** Runtime checks create writable state only in a private temporary workspace. */
export async function verifyDevPlugin({ pluginRoot }) {
  if (await optionalStat(join(pluginRoot, "hooks/lib")))
    throw new Error("Root hooks/lib must be absent; use checkout hooks.");
  const marker = await optionalManifest(pluginRoot);
  if (
    marker?.schemaVersion !== 2 ||
    marker.mode !== "checkout" ||
    !(await compareArtifact(pluginRoot, marker)).matches
  )
    throw new Error(
      "Expected a managed checkout plugin with verified launchers",
    );
  const workspace = await mkdtemp(join(tmpdir(), "codex-dev-probe-"));
  try {
    const env = cleanProbeEnvironment(workspace, pluginRoot);
    const resolved = runPython(pluginRoot, env, [
      "-c",
      'import sys,json; sys.path.insert(0,"hooks"); import _codex_bootstrap as b; print(json.dumps([str(b.LIB_DIR),str(b.UPSTREAM_HOOKS_DIR)]))',
    ]);
    const [lib, hooks] = JSON.parse(resolved);
    const checkoutHooks = join(marker.upstreamRoot, "hooks");
    if (lib !== join(checkoutHooks, "lib") || hooks !== checkoutHooks)
      throw new Error("Codex bootstrap resolved the wrong upstream hook tree.");
    const mcp = await verifyInitialize(pluginRoot, env, () => {
      const output = runPython(
        pluginRoot,
        env,
        ["hooks/prompt-suggest.py"],
        JSON.stringify({
          session_id: "codex-dev-stage",
          cwd: workspace,
          hook_event_name: "UserPromptSubmit",
          prompt: ">>strategic_implement",
        }),
      );
      const routed = output.trim() ? JSON.parse(output) : null;
      if (
        !routed?.hookSpecificOutput?.additionalContext?.includes(
          "prompt_engine",
        )
      ) {
        throw new Error(
          "Symbolic prompt routing did not produce a prompt_engine directive.",
        );
      }
    });
    if (mcp.initialized?.serverInfo?.version !== marker.engineVersion)
      throw new Error("MCP server version does not match the checkout package");
    const tools = mcp.tools?.map((tool) => tool.name).sort();
    if (
      !mcp.initialized?.protocolVersion ||
      !["prompt_engine", "resource_manager", "system_control"].every((name) =>
        tools?.includes(name),
      )
    ) {
      throw new Error(
        "Staged MCP did not advertise the complete tool surface.",
      );
    }
    return {
      bundleHash: marker.bundleHash,
      engineVersion: mcp.initialized.serverInfo.version,
      protocolVersion: mcp.initialized.protocolVersion,
      tools,
      routing: true,
      upstreamHooks: hooks,
    };
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}

async function privateBackupDirectory(destination) {
  const parent = join(
    dirname(destination),
    `.${destination.split(sep).at(-1)}-backups`,
  );
  const info = await optionalStat(parent);
  if (info && (!info.isDirectory() || info.isSymbolicLink()))
    throw new Error(`Invalid private backup directory: ${parent}`);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  await chmod(parent, 0o700);
  const directory = join(parent, randomUUID());
  await mkdir(directory, { mode: 0o700 });
  return directory;
}

/** Build is owned by the caller. A failed stage never replaces the previous source. */
export async function stageDevPlugin({
  upstreamRoot,
  wrapperRoot,
  destination,
}) {
  destination = resolve(destination);
  await mkdir(dirname(destination), { recursive: true });
  const lockPath = `${destination}.stage.lock`;
  const lock = await open(lockPath, "wx", 0o600);
  let stage;
  let backupPath = null;
  try {
    const exists = await assertDestinationOwnership(destination, wrapperRoot);
    const before = exists ? await lstat(destination) : null;
    const snapshot = await inventory(
      { upstreamRoot, wrapperRoot, destination },
      true,
    );
    stage = await mkdtemp(join(dirname(destination), ".codex-dev-stage-"));
    const provenance = await materialize(stage, snapshot);
    const verification = await verifyDevPlugin({ pluginRoot: stage });
    if (
      (await inventory({ upstreamRoot, wrapperRoot, destination })).provenance
        .sourceHash !== provenance.sourceHash
    ) {
      throw new Error("Source changed during verification; retry staging.");
    }
    const after = await optionalStat(destination);
    if (before?.ino !== after?.ino || before?.dev !== after?.dev)
      throw new Error("Plugin destination changed during staging.");
    if (exists) {
      backupPath = join(await privateBackupDirectory(destination), "source");
      await rename(destination, backupPath);
    }
    try {
      await rename(stage, destination);
    } catch (error) {
      if (backupPath) await rename(backupPath, destination);
      throw error;
    }
    stage = null;
    return { destination, backupPath, provenance, verification };
  } finally {
    if (stage) await rm(stage, { recursive: true, force: true });
    await lock.close();
    await unlink(lockPath);
  }
}

/** Preserve the rejected staged source privately, then restore the previous source. */
export async function restoreDevPlugin({
  destination,
  backupPath,
  expectedArtifactHash,
}) {
  const current = await optionalManifest(destination);
  if (
    current?.artifactHash !== expectedArtifactHash ||
    !(await compareArtifact(destination, current)).matches
  ) {
    throw new Error(
      "Managed plugin changed before rollback; refusing to replace it.",
    );
  }
  const rejected = join(await privateBackupDirectory(destination), "rejected");
  await rename(destination, rejected);
  if (backupPath) {
    try {
      await rename(backupPath, destination);
    } catch (error) {
      await rename(rejected, destination);
      throw error;
    }
  }
  return {
    rejected,
    restored: backupPath !== null && backupPath !== undefined,
  };
}

/** Read-only comparison; cache metadata does not prove what a running session loaded. */
export async function readDevPluginStatus({
  upstreamRoot,
  wrapperRoot,
  destination,
  installedRoot,
}) {
  const status = {
    source: null,
    staged: null,
    installed: null,
    sourceDrift: null,
    stagedDrift: null,
    installedDrift: null,
    errors: [],
  };
  try {
    status.source = (
      await inventory({ upstreamRoot, wrapperRoot, destination })
    ).provenance;
  } catch (error) {
    status.errors.push(`Source: ${error.message}`);
  }
  try {
    status.staged = await optionalManifest(destination);
    if (status.staged) {
      status.sourceDrift = status.source
        ? status.source.sourceHash !== status.staged.sourceHash
        : null;
      status.stagedDrift = !(await compareArtifact(destination, status.staged))
        .matches;
    }
  } catch (error) {
    status.errors.push(`Staged: ${error.message}`);
  }
  if (installedRoot) {
    try {
      status.installed = await optionalManifest(installedRoot);
      const expected = status.staged ?? status.source;
      if (expected)
        status.installedDrift =
          JSON.stringify(status.installed) !== JSON.stringify(expected) ||
          !(await compareArtifact(installedRoot, expected)).matches;
    } catch (error) {
      status.errors.push(`Installed: ${error.message}`);
    }
  }
  const selected = installedRoot ? status.installed : status.staged;
  status.buildDrift = null;
  if (selected) {
    if (selected.schemaVersion === 1) status.buildDrift = true;
    else if (status.source)
      status.buildDrift = [
        "upstreamRoot",
        "bundleHash",
        "buildInputsHash",
      ].some((key) => selected[key] !== status.source[key]);
  }
  return status;
}
