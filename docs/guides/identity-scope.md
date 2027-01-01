# How to Configure Multi-Tenant Identity Scope

This guide shows you how to isolate state per workspace when deploying the MCP server to multi-user environments. Use this when multiple Claude Code instances, Codex sessions, or API clients share a single server.

## Prerequisites

- Claude Prompts MCP server v1.7+
- Node.js >= 22.13.0 (required for unflagged native SQLite)
- Understanding of your deployment transport (STDIO vs streamable-HTTP)

## How It Works

The server extracts identity from MCP SDK transport metadata and uses it to isolate all persisted state (chain sessions, framework switches, gate system state) per workspace.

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

`organizationId` is not part of that chain. It names the owner and is recorded as `tenant_id`
(`'local'` when no organization is given); no query filters on it, and it never becomes the
workspace. Isolation is by `workspaceId` alone.

Scope parameters are optional. A local server derives its workspace from the project directory.
If multiple organizations share a server, give each workspace a distinct id. An organization
header alone does not isolate state.

## Configure Identity for STDIO (Claude Desktop / CLI)

Use CLI flags to pin identity at launch time:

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

# Record an organization as the owner of every row (the workspace is still derived)
node dist/index.js --transport=stdio --organization-id=my-org

# Pin handoff client profile at launch (recommended for deterministic client routing)
node dist/index.js --transport=stdio --client=codex

# Locked mode: the launch workspace always wins; request claims are ignored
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

## Configure Identity for HTTP (Multi-Tenant Gateway)

When deployed behind an API gateway (Kong, Envoy, NGINX) that injects identity headers:

```bash
# The port comes from the PORT env var or `server.port` in your config file.
# There is no --port flag; the CLI parses with strict:false, so one would be
# accepted silently and ignored.
PORT=3000 node dist/index.js --transport=streamable-http
```

The server reads these headers automatically:

| Header                           | Maps To              | Priority   |
| -------------------------------- | -------------------- | ---------- |
| `x-workspace-id`, `x-project-id` | `workspaceId`        | Highest    |
| `x-organization-id`, `x-org-id`  | `organizationId`     | Owner only |
| `x-actor-id`, `x-user-id`        | `actorId`            | Audit only |
| `mcp-session-id`                 | `transportSessionId` | Audit only |

OAuth token claims (via `authInfo.extra`) take priority over headers when both are present.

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

A request with no identity header, and every STDIO request, keeps the launch workspace's behaviour.
The resource files themselves are one shared tree per server: a prompt created under A exists for
every workspace; only its version history is A's.

Before this was corrected, from 4.0.0 on, no header or token claim reached any per-request state
over HTTP: every request used the launch workspace, so a switch sent under one workspace changed
it for every client.

## Configure via config.jsonc

Add an `identity` section to your config file (`config.jsonc` or `config.json`):

```json
{
  "identity": {
    "mode": "permissive",
    "allowPerRequestOverride": true,
    "launchDefaults": {
      "organizationId": "my-org",
      "workspaceId": "my-workspace"
    }
  }
}
```

CLI launch flags (`--workspace-id`, `--organization-id`, `--client`) override `identity.launchDefaults` in memory for that server process.

### Policy Modes

| Mode                   | Behavior                                                                                                                                     | Use Case                            |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| `permissive` (default) | HTTP: per-request claims override launch defaults. STDIO: launch defaults preferred, overrides allowed if `allowPerRequestOverride: true`    | Multi-tenant gateways, development  |
| `locked`               | The launch value always wins; request values are ignored, and a differing one is recorded as `overrideAttempted` in the identity provenance. | Production single-workspace servers |

In `locked` mode with no launch workspace, every request runs in the `default` workspace. Nothing is
refused and no warning is logged. A launch that names only an organization (`--organization-id`)
still gets a launch workspace derived from the project directory, so that case arises only when no
directory yields a name. The organization only names the owner (`tenant_id`).

### Resolution Priority

The server resolves identity through this hierarchy (first match wins):

| Source                                             | Transport | When Used                       |
| -------------------------------------------------- | --------- | ------------------------------- |
| OAuth token claims (`authInfo.extra`)              | HTTP      | Gateway forwards JWT claims     |
| Request headers (`x-workspace-id`)                 | HTTP      | Gateway injects headers         |
| Launch defaults (`--workspace-id`)                 | Both      | CLI flags or config             |
| Derived project scope (`CLAUDE_PROJECT_DIR` → cwd) | Both      | Nothing explicit was configured |
| Default (`"default"`)                              | Both      | No directory yields a name      |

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

**Check this line before trusting isolation.** Subdirectories and worktrees of one repository report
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

1. **Check which scope a request resolved to** by its effect. No `system_control` action prints
   the resolved identity, so switch the framework under one workspace and read `status` under
   another:

   ```
   system_control(action: "framework", operation: "switch", framework: "react")   # under workspace A
   system_control(action: "status")                                               # under A, then under B
   ```

   `status` names the active framework in its `Framework System` line. Under A it reads the
   switched framework; under B, and under any request that resolved to a different scope, it does
   not. If both read the switch, both requests resolved to the same scope.

2. **Test isolation** by running the same chain from two different workspaces:

   ```bash
   # Terminal 1: workspace-a
   node dist/index.js --transport=stdio --workspace-id=workspace-a

   # Terminal 2: workspace-b
   node dist/index.js --transport=stdio --workspace-id=workspace-b
   ```

   Chain sessions, framework state, and gate state are fully isolated between workspaces.

3. **Run tenant isolation tests**:

   ```bash
   cd server
   NODE_OPTIONS=--experimental-vm-modules npx jest --runInBand tests/integration/tenant
   ```

   Expected: 15 tests passing across two suites, `workspace-continuity.test.ts` and
   `tenant-isolation.test.ts`.

## What Gets Isolated

Rows are isolated by `workspace_id`. Each row also records an owner in `tenant_id`, which nothing
filters on.

| State              | Isolated Per Scope | Notes                                                                                          |
| ------------------ | ------------------ | ---------------------------------------------------------------------------------------------- |
| Chain sessions     | Yes                | Same `chain_id` runs independently across workspaces                                           |
| Framework switches | Yes                | Active framework, enabled flag and switch history, including what `prompt_engine` renders with |
| Gate system state  | Yes                | Enable/disable, health metrics, validation history                                             |
| Version history    | Yes                | Prompt, gate, framework and category versions (`source_workspace` reads across)                |
| Resource index     | No                 | Shared file-based resources (prompts, gates, styles)                                           |
| Config history     | By FILE, not scope | See "Config Version History Is Scoped By the File"                                             |

Resource files use launch-time paths, independently of `workspaceId`. Each type uses
`<workspace>/resources/<type>`, which its first write creates. The type directory need not exist
yet; resolving it creates nothing. This also applies when the workspace is the package
root. The project folder, the `paths.resources` entries and, unless a list leaves `"bundled"` out,
the bundled resources still contribute to reads. A missing workspace refuses startup.

## Troubleshooting

**Issue:** All state lands in `default` scope despite passing `--workspace-id`
**Fix:** Verify the flag format. Both `--workspace-id=value` and `--workspace-id value` are accepted. Then switch the framework under that workspace and read `system_control(action: "status")` under it and under another, as in "Verify Scope Isolation", to see which scope the server resolved.

**Issue:** HTTP gateway headers are not picked up
**Fix:** Header names are case-insensitive, so `X-Workspace-ID` works. Check that the gateway forwards the header on the HTTP request to the `/mcp` endpoint itself, that `identity.mode` is not `locked`, and that `identity.allowPerRequestOverride` is not `false`. Either setting makes the launch workspace win.

**Issue:** Locked mode ignores a request's workspace
**Fix:** In `locked` mode the launch workspace always wins and a request's workspace claim is ignored; nothing is refused. With no launch workspace (none configured and no directory yields a name), every request runs in the `default` workspace and no warning is logged. Set `--workspace-id` or `identity.launchDefaults.workspaceId`.

## See Also

- [Client Integration](client-integration.md) -- per-client install snippets and verification steps
- [Client Capabilities Reference](../reference/client-capabilities.md) -- presets, profile mapping, and limits
- [Injection Control](injection-control.md) -- per-request framework injection
- [Architecture Overview](../architecture/overview.md) -- pipeline stage reference
