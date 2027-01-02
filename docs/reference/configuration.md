# Configuration Reference

The server and the `cpm` CLI both read one file: `config.jsonc` or `config.json` in your
workspace, or the packaged default if you have neither. This page documents that file: which one
gets read, how a single value gets resolved when several sources set it, how an editor validates
it, and how to read or change a setting once the server is running.

For the list of settings itself, see [Where the Settings Live](#where-the-settings-live) below.
This page does not restate it, because a second copy drifts from the first.

## Which File Is Read

The server checks six locations, in order, and stops at the first match:

1. **`--config` / `MCP_CONFIG_PATH`**: an explicit path always wins over anything project-,
   workspace- or package-relative. It is parsed as JSONC if the path ends `.jsonc`, otherwise
   strict JSON.
2. **`<project>/.claude-prompts/config.jsonc`**, when the project directory has a
   `.claude-prompts/` folder (STDIO only; see [Custom Resources](../guides/custom-resources.md)).
   A project's own settings outrank the workspace shared across projects. A project config may not
   set `paths.resources`: the list of resource locations is a machine-level setting, because a
   committed file must not point a collaborator's server at a path on someone else's machine. Put
   the key in the workspace config or the file `MCP_CONFIG_PATH` names; the project folder
   contributes its own `resources/` without listing locations.
3. **`<project>/.claude-prompts/config.json`**, read only if the project's `config.jsonc` is not
   present.
4. **`<workspace>/config.jsonc`**, where the workspace is the first of the four in
   [Where the Workspace Comes From](#where-the-workspace-comes-from) that is set.
5. **`<workspace>/config.json`**, read only if `config.jsonc` is not present.
6. **`<package>/config.json`**: the file that ships with the server, used when no workspace is
   configured or the workspace holds neither file.

### Where the Workspace Comes From

The workspace, which is also the runtime root unless `MCP_RUNTIME_ROOT` names one, is the first of
these that is set to a non-empty value:

1. `--workspace`
2. `MCP_WORKSPACE`
3. `CLAUDE_PLUGIN_DATA`, the data directory Claude Code creates for a plugin and keeps across
   plugin updates. The Claude Code plugin sets no path environment of its own, so a plugin install
   lands here and nothing else needs configuring; set `MCP_WORKSPACE` in Claude Code's settings
   `env` to use a library of your own instead.
4. The package root, which is what a plain `npx claude-prompts` runs on.

A project directory or workspace holding **both** `config.jsonc` and `config.json` is ambiguous,
so the server refuses to start rather than silently preferring `.jsonc`; `cpm config` refuses the
same way for a workspace. The message names both paths. Delete whichever file you are not using.

**What refuses startup, and what falls back:**

| Setting                                                   | Problem                                                                                            | Result                                                                                       |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `--workspace` / `MCP_WORKSPACE` / `CLAUDE_PLUGIN_DATA`    | Not an existing directory                                                                          | Refuses to start                                                                             |
| `--config` / `MCP_CONFIG_PATH`                            | Missing, a directory, unreadable, or invalid for its extension                                     | Refuses to start                                                                             |
| A project or workspace `config.jsonc`/`config.json`       | Unreadable, a directory, or valid JSON that is not an object                                       | Refuses to start                                                                             |
| A workspace holding both `config.jsonc` and `config.json` | Ambiguous                                                                                          | Refuses to start                                                                             |
| A project `.claude-prompts/` holding both files           | Ambiguous                                                                                          | Refuses to start                                                                             |
| A project `.claude-prompts/config.jsonc`/`config.json`    | Sets `paths.resources`, a machine-level setting                                                    | Refuses to start; the message names the file and the config to use                           |
| `paths` in a config file                                  | Not an object                                                                                      | Refuses to start                                                                             |
| `paths.resources`                                         | Not a list                                                                                         | Refuses to start                                                                             |
| `paths.resources`                                         | An empty list, which names no location                                                             | Refuses to start; omit the key, or list at least `"bundled"`                                 |
| A `paths.resources` entry                                 | Not a string, or an empty string                                                                   | Refuses to start; the message names the entry's position                                     |
| A `paths.resources` entry                                 | Names a location an earlier entry names, compared by resolved path (`"lib"` and `"./lib"` are one) | Refuses to start                                                                             |
| A `paths.resources` entry                                 | Does not resolve to an existing directory                                                          | Refuses to start; a missing folder is never skipped                                          |
| `paths.writeTarget`                                       | Not a string, or an empty string                                                                   | Refuses to start; the message names the key and the folders it may name                      |
| `paths.writeTarget`                                       | `"bundled"`: the package's own resources are never written                                         | Refuses to start; the message names the folders it may name                                  |
| `paths.writeTarget`                                       | Resolves to neither a listed `paths.resources` entry nor the profile's own `resources/` folder     | Refuses to start; the message names the value, its resolved path and the folders it may name |
| `paths.writeTarget`                                       | Names a folder that does not exist                                                                 | Refuses to start; create the folder or remove the key                                        |
| A workspace with no config file at all                    | n/a                                                                                                | Falls back to the packaged default                                                           |
| The packaged `config.json`                                | Invalid JSON                                                                                       | Falls back to built-in defaults, logs a warning, does **not** refuse                         |

A name the product no longer accepts is refused the same way; [Upgrading](./upgrading.md) lists
each one with what to use instead.

The refusal only applies to a setting an operator actually named. The one file that still falls
back silently on a parse error is the packaged one nobody configured; refusing there would mean a
plain `npx claude-prompts` with no arguments could fail on a corrupted install.

## Where Resources Come From

`paths.resources` is an ordered list of resource locations, read from the profile's config or the
file `MCP_CONFIG_PATH` names. Setting up a profile, reading a second library and where a created
resource is saved: [Custom Resources](../guides/custom-resources.md).

```jsonc
{
  "paths": {
    "resources": ["../shared/resources", "bundled"],
  },
}
```

Each entry is a resources directory, the folder that holds `prompts/`, `gates/`, `frameworks/` and
`styles/`, written as an absolute path or relative to the config file. `"bundled"` is reserved: it
names the prompts, gates, frameworks and styles the package ships, at the position it is listed.
An earlier entry wins when two locations define the same id. A list that leaves `"bundled"` out
serves no shipped prompt, gate or style; only the six frameworks the server needs to run still
load from the package. With no `paths.resources` key, the shipped resources load last, beneath your
profile.

`system_control(action:"config", operation:"get", config:{key:"paths.resources"})` prints the list
one entry per line, each with the kind and source the resolver gave it, `"bundled"` as the package
folder:

```text
🔎 **paths.resources** = ["../shared/resources","bundled"]
1. /home/you/shared/resources (listed, paths.resources[0])
2. /usr/lib/node_modules/claude-prompts/server/resources (bundled, paths.resources[1] "bundled")

source: file (the config file sets this value)
```

`paths.writeTarget` names the folder `resource_manager` writes land in. It is the one key besides
the list that places files:

```jsonc
{
  "paths": {
    "resources": ["../shared/resources", "bundled"],
    "writeTarget": "../shared/resources",
  },
}
```

The value is a folder written as an absolute path or relative to the config file, and it names
either an entry of `paths.resources` or the profile's own `resources/` folder. Each type is written
to `<writeTarget>/<type>/`; with the key unset, writes land in the profile's own folder. The
refusals are in the table above.

A project's `.claude-prompts/` folder, when it exists (STDIO only), takes the writes ahead of this
key. One `resource_manager` call can also act on a folder it names with `location`, including any
folder in `paths.resources`: [MCP Tools](mcp-tools.md#where-a-call-acts-location). To edit the
shipped resources in a git checkout of the package, see
[Custom Resources](../guides/custom-resources.md#change-a-resource-for-the-package-itself).

## Precedence of a Single Value

Reading down from the built-in default, each layer overrides the one above it, but only for the
handful of keys that a layer actually reaches:

1. **Built-in default**, compiled into the server (`server.port` is `9090`, `logging.level` is
   `info`, and so on).
2. **The config file**, if it sets the key.
3. **An environment variable**, for the two keys that have one: `PORT` overrides `server.port`,
   and `LOG_LEVEL` overrides `logging.level` (accepted values: `debug`, `info`, `warn`, `error`,
   case-insensitive; an unrecognized value is ignored with a warning, not applied).
4. **A command-line flag**, where one exists. `--log-level` overrides everything above it for the
   log level the running process actually uses. `--transport` is the only way to select a
   transport at all; no config key does (see below).

Nothing above is a generic mechanism: `server.port` and `logging.level` are the only two keys
with an environment override, and most keys have no CLI flag. A key with neither reads straight
from the file, or the default if the file doesn't set it.

**Transport is a launch-time-only decision.** `--transport` (`stdio`, `streamable-http`, or
`both`) is the sole selector; no config key selects a transport.

**What `system_control(action:"config", operation:"get")` reports as a value's `source`** follows
this same chain, collapsed to three labels: `file` (the config file set it), `default` (the
built-in default; the file didn't set it), or `environment` (`PORT` or `LOG_LEVEL` is overriding
both). A `--log-level` flag is not reflected in this `source` label; it changes what the running
logger uses without changing what the config layer reports the key as.

## Workspace identity and access

For a local server, you can omit `identity`. The server derives a workspace ID from
the project. Linked Git worktrees share that ID.

| Setting                                  | Launch flag         | What it does                                                                                                                    |
| ---------------------------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `identity.launchDefaults.workspaceId`    | `--workspace-id`    | Selects run state, preferences and resource history. Use `--workspace` for the directory.                                       |
| `identity.launchDefaults.organizationId` | `--organization-id` | Adds an optional owner label to records. Leaving it out grants no extra rights.                                                 |
| `identity.mode`                          | `--identity-mode`   | Defaults to `permissive`. With `locked`, requests use the launch workspace and organization even if they specify different IDs. |

In permissive mode, `identity.allowPerRequestOverride` defaults to `true`. HTTP claims can
override launch values. Set it to `false` to ignore those claims. STDIO uses launch values.

Restart after changing either ID so [file history and new requests use the same values](../guides/identity-scope.md#resolution-priority).

**These settings do not authenticate users or enforce workspace permissions.** Locked mode
leaves the config readable and does not prevent someone who controls the files or launch
command from changing the settings. Keep secrets out of the config and its version history.
See [Before sharing a server](../guides/identity-scope.md#before-sharing-a-server) for deployment
guidance and [a config example](../guides/identity-scope.md#configure-via-configjsonc).

## Editor Validation

A freshly written `config.jsonc` carries a `$schema` line pointing at a fetchable URL:

```jsonc
{
  "$schema": "https://cdn.jsdelivr.net/npm/claude-prompts@6/config.schema.json",
  "version": 5,
  // ...
}
```

An editor with JSON Schema support (VS Code's built-in JSON language service, for example) fetches
that URL and validates your file against it as you type, flagging an unknown key or a value
outside its allowed range before you ever start the server. `cpm init`, the server's `--init`, and
`cpm config reset` all write this line.

**The server and `cpm` never fetch it.** Validation at runtime always checks against the schema
packaged with the running server version, not the file's own `$schema` line. A config loaded from
an unusual path via `--config` or `MCP_CONFIG_PATH` is still checked correctly, and a stale
`$schema` value in an old file has no effect on server behavior. The line exists purely to help
your editor.

**Working offline:** if your editor can't reach the network, point `$schema` at the package's own
copy instead:

```jsonc
"$schema": "./node_modules/claude-prompts/config.schema.json"
```

The server loads the file whatever `$schema` says; the value only matters to your editor.

## Reading and Changing Settings

**From the CLI** (works without a running server):

```bash
cpm config list                    # Full config as formatted JSON
cpm config get <key>                # One value by dot-notation key
cpm config set <key> <value>        # Write one value, editing that key's characters in place
cpm config validate                 # Check the file against the schema
cpm config reset --force            # Restore defaults
cpm config keys                     # List every valid key
cpm config history                  # Every recorded version of this workspace's config
cpm config rollback <version>       # Restore a recorded version's bytes (--preview to dry-run)
```

Every write to the file is recorded as a version carrying its exact bytes, comments included —
including a persisted `gates`/`framework` toggle made over MCP. A write that changes no character
records nothing. A write leaves no `.backup.<timestamp>` file: the recorded versions are how a change
is undone (see [CLI Guide § Config versions](../guides/cli.md#config-versions)).

Full flag reference and subcommand details: [CLI Guide § config](../guides/cli.md#config).

**Over MCP**, `system_control(action:"config", …)` serves reads only: `list`, `keys`, `get`, and
`validate`. There is no `set`, `reset`, `restore`, `history` or `rollback` operation; a request
naming one is refused by name, and config version history is a `cpm` surface only. Change a setting with `cpm config set` instead. Full parameters and examples: [MCP Tools
Reference § Config Operations](mcp-tools.md#config-operations).

This is narrower than "configuration can't be written over MCP." Toggling gates or a framework
with `persist: true` (`system_control(action:"gates"|"framework", operation:"enable"|"disable",
persist:true)`) does write back to your config file, on keys the server itself chooses: a gates
toggle writes `gates.enabled`; a framework toggle writes three keys to the same boolean,
`frameworks.enabled`, `frameworks.dynamicToolDescriptions`, and `gates.frameworkGates`. The
difference from an ordinary write is that the caller names an action, not an arbitrary key or
value; it cannot ask the server to persist anything else. `framework:switch` and
`injection:override` have no `persist` option at all: an injection override lasts for the session
only.

**Every toggle reply says which of the two it was.** Without `persist`, the change is held in
memory for that workspace and the reply says it ends when the server restarts. With `persist`, the
reply names the config version the write recorded and the `cpm config rollback <n>` that puts the
previous file back — or, when the file was already in that state, says that no version was
recorded and why.

**Edits keep your file intact.** `cpm config set` changes only the characters for the one key it's
touching, so comments, key order, and formatting around it survive. A key that exists only as a
commented-out example in the generated template gets inserted live, leaving the example where it
was.

**A saved change reaches a running server through hot reload**, with no restart required for most
settings. The server watches its config file and re-reads it on change.

## Where the Settings Live

This page intentionally does not enumerate every key. Two generated sources do, and both are
derived from the same schema, so they cannot drift from each other or from what the server
actually accepts:

- **`cpm init`** writes a fully commented `config.jsonc` template: every setting, its current
  value, its default, and its permitted values, generated straight from the schema.
- **`cpm config keys`** lists every valid dot-notation key from the same source, for scripting or
  a quick lookup without opening a file.

## Python Hooks Read the Same File

Claude Code hooks under `hooks/` resolve the config file independently of the server process
(hooks don't inherit the server's environment), but land on the same file when both are pointed at
the same workspace. They read the same two variables in the same order the server does after
`--workspace`, which a hook has no flag for:

1. `MCP_WORKSPACE`
2. `CLAUDE_PLUGIN_DATA`
3. The packaged `server/` directory

Within each candidate directory, `config.jsonc` is tried before `config.json`, and the first file
that exists wins. See `hooks/README.md` for the hook-specific setting this covers,
`hooks.expandedOutput`.

## The Version Key

Every config file carries `"version": 5` at its top level: it names the shape the file is written
in. A file without it is refused, by the server at startup and by any `cpm` command that reads or
changes a setting, with a message that names each key to change and what replaces it. Nothing on
disk is rewritten. Every refused setting is listed on [Upgrading](./upgrading.md).
