# Choose which workspace state a server uses

**For local use, leave `identity` out.** The server derives a workspace ID from the project.
Linked Git worktrees share history. Set `--workspace-id` if you want to keep their state separate.

| Question                                                        | What controls it                                                                                                                                  |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Which runs, preferences and version history does a request use? | The resolved workspace ID.                                                                                                                        |
| Whose name goes on a record?                                    | The optional organization ID. Records with a `tenant_id` use `local` when no organization is supplied.                                            |
| Who can use the server or change a resource?                    | The access controls around the server, the operations it exposes and its filesystem permissions. Neither ID grants rights or verifies membership. |

Two callers using the same workspace see the same framework selection even if their
organization IDs differ. Omitting the organization grants no special privileges. The server
has no workspace membership check.

## Before sharing a server

Treat clients with access to the server as trusted to use the tools it exposes. **Locked mode
selects the launch workspace even when a caller requests another one.** The request can
still run there. Resource files are shared, and `history` and `compare` can explicitly read
another workspace through `source_workspace`.

For clients that must be kept apart, use separate server processes with separate resource
directories, runtime roots and operating-system permissions. Protect the launch command
and config from changes by those clients. A flag cannot enforce a restriction on someone
who controls the process or can edit the same files directly.

For shared HTTP access, authenticate callers and authorize their operations at a trusted
gateway. Restrict direct access to the server and have the gateway replace client-supplied
identity headers with values it controls. The [catalog tokens](../architecture/overview.md#transports-srcinfrahttptransport)
protect specific REST routes. They do not authenticate calls to `/mcp`.

## How It Works

```
MCP SDK handler ctx ──► RequestIdentityResolver ──► continuityScopeId ──► SQLite scoped queries
   │                                                    │
   ├─ http.authInfo.extra (OAuth claims)                ├─ workspaceId
   ├─ http.req headers (gateway headers)                └─ "default" (no workspace resolved)
   └─ launch defaults (CLI flags)

Client signals ──────► RequestIdentityResolver ──► clientProfile ──► handoff strategy
   │                                                │
   ├─ launch defaults (--client)                    ├─ task_tool_v1 (Claude Code)
   ├─ trusted metadata (authInfo, x-client-*)       ├─ spawn_agent_v1 (Codex)
   └─ SDK clientInfo (heuristic)                    ├─ gemini_subagent_v1 (Gemini)
                                                    ├─ opencode_agent_v1 (OpenCode)
                                                    ├─ cursor_agent_v1 (Cursor)
                                                    └─ neutral_v1 (unknown fallback)
```

## Configure Identity for STDIO (Claude Desktop / CLI)

Run these examples from `server/` after building. The `--workspace` flag selects a directory.
The `--workspace-id` flag selects stored state. Setting one does not set the other.

Client presets: `claude-code`, `codex`, `gemini`, `opencode`, `cursor`, `unknown`.

| Client preset | Handoff profile      | Status               | Handoff note                                                 |
| ------------- | -------------------- | -------------------- | ------------------------------------------------------------ |
| `claude-code` | `task_tool_v1`       | canonical            | Task tool flow                                               |
| `codex`       | `spawn_agent_v1`     | canonical            | `spawn_agent` preferred with runtime fallback guidance       |
| `gemini`      | `gemini_subagent_v1` | canonical            | Gemini sub-agent capability guidance                         |
| `opencode`    | `opencode_agent_v1`  | canonical            | OpenCode agent capability guidance                           |
| `cursor`      | `cursor_agent_v1`    | experimental/testing | Cursor handoff strategy is enabled but explicitly in testing |
| `unknown`     | `neutral_v1`         | canonical            | Neutral fallback instructions                                |

```bash
# Pin to a specific workspace
node dist/index.js --transport=stdio --workspace-id=my-workspace

# Add an optional owner label and keep the derived workspace
node dist/index.js --transport=stdio --organization-id=my-org

# Pin handoff client profile at launch (recommended for deterministic client routing)
node dist/index.js --transport=stdio --client=codex

# Ignore workspace and organization claims supplied by the request
node dist/index.js --transport=stdio --workspace-id=my-workspace --identity-mode=locked
```

For Claude Desktop, add the flags to your MCP server configuration:

```json
{
  "mcpServers": {
    "claude-prompts": {
      "command": "node",
      "args": [
        "/path/to/dist/index.js",
        "--transport=stdio",
        "--workspace-id=team-alpha",
        "--client=claude-code"
      ]
    }
  }
}
```

## Configure Identity for HTTP

The listener binds to loopback by default. For a gateway on the same host, start the server as follows.

```bash
# The port comes from the PORT env var or `server.port` in your config file.
# There is no --port flag; the CLI parses with strict:false, so one would be
# accepted silently and ignored.
PORT=3000 node dist/index.js --transport=streamable-http
```

With the default HTTP settings, the server reads these headers. If the host supplies
authenticated claims in `authInfo.extra`, those claims take priority over matching headers.

| Header                                          | Maps to              | Purpose                                            |
| ----------------------------------------------- | -------------------- | -------------------------------------------------- |
| `x-workspace-id`, `x-workspace`, `x-project-id` | `workspaceId`        | Select workspace state                             |
| `x-organization-id`, `x-org-id`                 | `organizationId`     | Attribute records                                  |
| `x-actor-id`, `x-user-id`, `x-user-sub`         | `actorId`            | Identify the actor in request metadata             |
| `mcp-session-id`, `x-session-id`                | `transportSessionId` | Identify the transport session in request metadata |

### What a Header Does Over HTTP

Streamable HTTP builds a fresh server for every request, and the identity headers are read on
every request, so one server can serve several workspaces at once. With the default
`mode: permissive` and `allowPerRequestOverride: true`, a request carrying `x-workspace-id: A`
reads and writes workspace A's state, a request carrying `x-workspace-id: B` reads and writes B's,
and a request with no identity header uses the server's launch workspace. A
`system_control framework switch` sent under A is reported by `system_control status` under A and
by nothing else. Header names are case-insensitive.

A header workspace keeps its own state. Under A, a request reads and writes A's:

- **framework selection** — which framework `prompt_engine` renders with, and the framework the
  advertised `prompt_engine` description names;
- **framework system flag** — a workspace the server has never seen starts from the configured
  enabled flag and `frameworks.defaultFramework`, exactly as the launch workspace does, and keeps
  its own value once toggled;
- **framework switch history** — `system_control analytics history` lists A's switches only;
- **version history** — a prompt, gate, framework or category changed under A records its
  versions under A, and `resource_manager … history` under B does not list them (`source_workspace`
  reads another workspace's history on purpose);
- **chain sessions** — `system_control session list` and `inspect` show A's runs only.

The resource files themselves are shared across workspace IDs. A prompt created under A
is available to other workspaces on the same HTTP server. Its versions are recorded under A.

## Configure via config.jsonc

To have one server use a single workspace for requests, set the following in
[the selected config file](../reference/configuration.md#which-file-is-read).
The example works as either `config.jsonc` or `config.json`.

```json
{
  "version": 5,
  "identity": {
    "mode": "locked",
    "launchDefaults": {
      "workspaceId": "team-alpha"
    }
  }
}
```

For attribution, you can also set `identity.launchDefaults.organizationId` to a label such as
`"design"`. Keep credentials out of these settings. Clients can read them with
`system_control(action:"config", operation:"list")`.

### Policy Modes

The server resolves workspace and organization independently. For example, an HTTP request
that supplies only an organization keeps the launch workspace.

| Setting                                                      | HTTP                                               | STDIO                                            |
| ------------------------------------------------------------ | -------------------------------------------------- | ------------------------------------------------ |
| `permissive` with `allowPerRequestOverride: true` (defaults) | Request claims take precedence over launch values. | Use launch values. STDIO carries no HTTP claims. |
| `permissive` with `allowPerRequestOverride: false`           | Use launch values.                                 | Use launch values.                               |
| `locked`                                                     | Ignore request claims for these two fields.        | Ignore request claims for these two fields.      |

### Resolution Priority

At startup and on config reload, `--identity-mode`, `--workspace-id` and `--organization-id` take precedence over
their corresponding config values. With no workspace ID configured, the server derives one
from the project. If the directory has no usable name and no other workspace is selected,
the request uses the shared `default` workspace. An organization ID never fills that gap.

If a running server cannot read or parse an edited file, it keeps the previous identity settings.
After a successful reload, new requests use the edited values unless a launch flag overrides them.
**Restart after changing the workspace or organization ID** so services that record file edits
use the same IDs as new requests. Those services read the IDs at startup.

### Derived Project Scope

When neither a CLI flag nor `identity.launchDefaults.workspaceId` supplies a workspace, the server
derives one from its launch environment: `CLAUDE_PROJECT_DIR` if set, otherwise the working
directory. The id is `<label>-<8 hex>`, for example `spicetify-theme-3fa9c1d2`:

- Inside a git repository the hash is taken over the real path of the git common directory, so the
  repository's root, its subdirectories and its linked worktrees all resolve to one id, and the
  label is the main checkout's folder name.
- Outside git the hash is taken over the real path of the directory, and the label is its name.

The label and a one-way hash, rather than the path, keep a full home-directory path out of
`kv_state.workspace_id` and out of logs, and two projects whose folders share a name get different
ids.

Explicit configuration always outranks derivation, so setting `--workspace-id` cannot be
overwritten by the directory the server happens to start in.

Under STDIO the same directory is where the server looks for a project's own resources in
`.claude-prompts/` (see [Custom Resources](custom-resources.md#a-projects-own-resources)).
HTTP serves many projects from one process, so it does not read the project directory and never
loads `.claude-prompts/`.

The resolved value and its source are reported once at startup:

```
[INFO] Project scope id: spicetify-theme-3fa9c1d2 (source: CLAUDE_PROJECT_DIR, hashed from git-common-dir)
[INFO] Project scope id: scratch-91b04e7a (source: cwd, hashed from path)
[INFO] Project scope id: workspace-a (source: explicit configuration)
```

**Check this line when projects unexpectedly share state.** Subdirectories and worktrees of one repository report
the same id on purpose. If two unrelated projects report the same scope id, they share one row and
a framework switch in either is visible to both. That happens when the launcher gives
every server the same working directory and does not set `CLAUDE_PROJECT_DIR` — the fix is to pass
`--workspace-id` explicitly in the MCP server registration.

Scopes that have never been written adopt the configured `frameworks.defaultFramework`, not
whatever another workspace is currently using. One exception covers upgrades: the first scoped load
adopts a pre-scoping `default` row if one exists, so an existing install does not appear to reset.

### Config Version History Is Scoped By the File, Not By the Workspace

One exception to everything above, and it is deliberate: the `version_history` rows recording
changes to a **config file** are keyed by that file's own directory, not by the resolved workspace
id. A config file is a location, so its `workspace_id` is the file's `config:<digest>`.

Config is the only checkpointed thing written by processes that do not share a working directory.
`cpm config set`, `cpm enable`/`cpm disable` and `cpm config rollback` run from wherever the
operator is; `system_control gates`/`framework` with `persist: true` writes the same file from
wherever the server was launched — typically a fixed install path serving many workspaces. Under a
cwd-derived workspace id those were two histories for one config file, each numbered from 1, and
`cpm config history` listed only the last writer's.

The `workspace_id` is therefore `config:` plus 16 hex characters of a SHA-256 over the config
file's symlink-resolved **directory** (`shared/utils/config-scope.ts`). What follows:

- Two workspaces sharing one `state.db` keep two config histories, because they are two
  directories. Neither can list or roll back the other's.
- One config file reached from two working directories — with or without `--workspace-id`, by the
  CLI or over MCP — is one history.
- The directory rather than the filename, because a directory holds at most one config (both names
  present is refused everywhere as ambiguous) and renaming `config.jsonc` to `config.json` must not
  orphan the history of the same settings.
- A workspace with no config of its own: the server writes the packaged `config.json`, and that
  file's history keys off ITS directory like any other.

Config rows recorded before this rule carry only a basename, so they sit under `legacy:<name>`
(next section) and `cpm config history` does not list them. Nothing is lost in practice: the next
config write records the current file as a fresh version 1 before changing it.

### History Recorded Before Schema v38

**Upgrade every writer that shares this database together.** Finish active chains, stop the
servers and update all server and `cpm` installations that use the same runtime root. An old
CLI can treat several workspaces as one and remove their history when you delete a resource.

Start one updated server to upgrade the database before using `cpm` to edit resources.
The updated CLI leaves an older history database alone and asks you to start the server.

The v38 upgrade keeps every version-history row written under a directory-name scope, under
`workspace_id = 'legacy:<name>'` with `tenant_id = 'local'`. Nothing adopts these rows, because the
upgrade cannot know which project root a name referred to, so a repository starts a fresh history
under its new id. Name the prior scope explicitly to read its history.

```
resource_manager(resource_type: "prompt", action: "history", id: "my_prompt", source_workspace: "legacy:my-project")
resource_manager(resource_type: "prompt", action: "compare", id: "my_prompt", from_version: 1, to_version: 3, source_workspace: "legacy:my-project")
```

`source_workspace` is read-only: it is valid on `history` and `compare` and refused on every other
action. The read looks the prompt up in the current catalog first, so the history of a prompt that
was renamed or deleted stays in `state.db` and is not reachable through the tool. The upgrade also
leaves `state.db.v<previous-version>.bak` beside the database.

The upgrade recreates temporary state, including runs and
execution records. Framework selection and gate enablement start from configuration.

### Client Profile Resolution Priority (Handoff Routing)

The server resolves handoff client profile through this hierarchy (first match wins):

| Source                                                            | Transport   | When Used                                        |
| ----------------------------------------------------------------- | ----------- | ------------------------------------------------ |
| Launch defaults (`identity.launchDefaults.client*`)               | Both        | Authoritative deployment default                 |
| Trusted request metadata (`authInfo.extra`, `x-client-*` headers) | Mostly HTTP | Gateway/auth integration provides client profile |
| SDK heuristic (`clientInfo.name/version`)                         | Both        | MCP SDK exposes client metadata                  |
| Unknown fallback                                                  | Both        | No profile signal available (`neutral_v1`)       |

### Why Launch Flags Are Authoritative on STDIO

Most STDIO launches provide limited transport metadata, and clients may not expose stable identity fields to MCP servers consistently across versions.

In practice:

- `--client` at launch time is the most deterministic signal for handoff profile selection.
- HTTP header signals (`x-client-*`) are stronger in managed gateway deployments than in local desktop/CLI STDIO sessions.
- SDK heuristics are fallback only and should not be treated as a strict contract.

## Verify Scope Isolation

Use two clients connected to a disposable HTTP server with the default identity settings.
Start with a workspace where ReACT is not already selected.

1. Send `system_control(action:"framework", operation:"switch", framework:"react")` under workspace A.
2. Read `system_control(action:"status")` under A and B. A should show ReACT and B should keep its previous setting.
3. Change only the organization label under A. The selected framework should stay the same.
4. Repeat with `locked` and a launch workspace. Both requests should use that workspace.

This checks which state the server selects. To verify access restrictions, check the
permissions enforced by your gateway or operating system separately.

## What Gets Isolated

| State                          | How the server selects it                                                                |
| ------------------------------ | ---------------------------------------------------------------------------------------- |
| Chain sessions                 | The run's workspace and the server's run ownership and handoff rules                     |
| Framework and gate preferences | The resolved workspace                                                                   |
| Resource version history       | The resolved workspace by default. `source_workspace` selects another history for reads. |
| Resource files and index       | The server's resource locations, shared across workspace IDs                             |
| Config history                 | The directory containing the config file                                                 |

Resource files use launch-time paths, independently of `workspaceId`. Each type uses
`<workspace>/resources/<type>`, which its first write creates. The type directory need not exist
yet; resolving it creates nothing. This also applies when the workspace is the package
root. The project folder, the `paths.resources` entries and, unless a list leaves `"bundled"` out,
the bundled resources still contribute to reads. A missing workspace refuses startup.

## Troubleshooting

**Issue:** All workspace preferences land in `default` scope despite passing `--workspace-id`
**Fix:** Verify the flag format. Both `--workspace-id=value` and `--workspace-id value` are accepted. Then switch the framework under that workspace and read `system_control(action: "status")` under it and under another, as in "Verify Scope Isolation", to see which scope the server resolved.

**Issue:** HTTP gateway headers are not picked up
**Fix:** Header names are case-insensitive, so `X-Workspace-ID` works. Check that the gateway forwards the header on the HTTP request to the `/mcp` endpoint itself, that `identity.mode` is not `locked`, and that `identity.allowPerRequestOverride` is not `false`. Either setting makes the launch workspace win.

**Issue:** Locked mode ignores a request's workspace
**Fix:** In `locked` mode the launch workspace always wins and a request's workspace claim is ignored. The mismatch alone does not cause a refusal. With no launch workspace (none configured and no directory yields a name), the server falls back to `default`. Set `--workspace-id` or `identity.launchDefaults.workspaceId`.

## See Also

- [Client Integration](client-integration.md) -- per-client install snippets and verification steps
- [Client Capabilities Reference](../reference/client-capabilities.md) -- presets, profile mapping, and limits
- [Injection Control](injection-control.md) -- per-request framework injection
- [Architecture Overview](../architecture/overview.md) -- pipeline stage reference
