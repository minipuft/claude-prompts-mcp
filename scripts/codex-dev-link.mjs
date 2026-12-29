/** Copied only into managed development plugins. Never resolve an installed engine. */
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";

function digest(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function inputDigest(path) {
  if (!lstatSync(path).isFile())
    throw new Error(`Expected a regular build input at ${path}`);
  return digest(readFileSync(path));
}

function sourceFiles(root, folder) {
  const directory = join(root, folder);
  if (!lstatSync(directory).isDirectory())
    throw new Error(`Expected a source directory at ${directory}`);
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(folder, entry.name);
    return entry.isDirectory() ? sourceFiles(root, path) : [path];
  });
}

// Hash names as well as bytes so additions, renames and deletions all invalidate
// a verified build. Hooks and resources are read live, outside the esbuild graph.
export function checkoutBuild(server) {
  const inputs = [
    "package.json",
    "package-lock.json",
    "esbuild.config.mjs",
    "tsconfig.json",
    ...sourceFiles(server, "src"),
  ].sort();
  const hashes = inputs.map((name) => [name, inputDigest(join(server, name))]);
  return {
    buildInputsHash: digest(JSON.stringify(hashes)),
    bundleHash: inputDigest(join(server, "dist/index.js")),
  };
}

// Keep the engine pinned to the checkout. Only the user, outside the
// staged plugin and any project, chooses another prompt profile.
export function developmentWorkspace(server) {
  const file = join(homedir(), ".config", "codex-prompts", "dev-workspace");
  let profile;
  try {
    profile = readFileSync(file, "utf8").trim();
  } catch (error) {
    if (error.code === "ENOENT") return server;
    throw error;
  }
  if (!isAbsolute(profile) || /[\r\n\0]/.test(profile))
    throw new Error(`Expected one absolute profile directory in ${file}`);
  if (!statSync(profile, { throwIfNoEntry: false })?.isDirectory())
    throw new Error(`Missing profile directory ${profile} selected by ${file}`);
  return profile;
}

// Operator policy belongs to the user, outside every project and resource root.
export function developmentCommands() {
  const file = join(homedir(), ".config", "codex-prompts", "dev-verify");
  let commands;
  try {
    commands = readFileSync(file, "utf8").trim();
  } catch (error) {
    if (error.code === "ENOENT") return "";
    throw error;
  }
  if (!commands) return "";
  for (const line of commands.split("\n")) {
    if (!/^(?:node )?\/[\w./-]+$/.test(line))
      throw new Error(
        "Expected one absolute executable or node script per line in " + file,
      );
  }
  return commands;
}

export async function launchCheckout(pin) {
  const server = join(pin.upstreamRoot, "server");
  try {
    const actual = checkoutBuild(server);
    if (actual.buildInputsHash !== pin.buildInputsHash)
      throw new Error("server build inputs changed");
    if (actual.bundleHash !== pin.bundleHash)
      throw new Error("server bundle changed");
    if (!lstatSync(join(server, "resources")).isDirectory())
      throw new Error("missing checkout resources");
  } catch (error) {
    throw new Error(
      `Stale or unavailable Codex development build (${error.message}). Rebuild and refresh with:\n${pin.rebuildCommand}`,
      { cause: error },
    );
  }
  if (process.argv.slice(2).join(" ") !== "--transport=stdio --client=codex")
    throw new Error("Expected --transport=stdio --client=codex");
  process.env.MCP_SHELL_VERIFY_ALLOWLIST ??= developmentCommands();
  process.env.MCP_WORKSPACE = developmentWorkspace(server);
  process.env.MCP_RUNTIME_ROOT ||= join(
    tmpdir(),
    "codex-prompts-dev",
    "server",
  );
  delete process.env.MCP_CONFIG_PATH;
  delete process.env.MCP_RESOURCES_PATH;
  await import(pathToFileURL(join(server, "dist/index.js")).href);
}
