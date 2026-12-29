# Develop Claude Prompts MCP with Codex hooks active

Use `dev` to run one checkout's built MCP server, shared Python hooks and
resources through Codex. The installed development plugin needs that checkout
at its original path. The published plugin remains self-contained.

## Prerequisites

- Node.js 24, Python 3, Git, and a Codex CLI with native plugin commands.
- Installed, locked `server/` dependencies, including `smol-toml`.
- A `codex-prompts` checkout beside this repository, or `--wrapper PATH` pointing
  to it. The staging input includes tracked wrapper runtime files.
- The three explicit configuration entries below. Keep their table spellings.
  The direct entry's `command` and `args` must each occupy one line.

The operator script uses `$CODEX_HOME/config.toml`, defaulting to
`~/.codex/config.toml`. `--config PATH` selects another configuration and its
adjacent plugin cache. Native `dev` installation requires the basename
`config.toml`, because the Codex installer selects its home directory.

```toml
[mcp_servers.claude_prompts_mcp]
command = "node"
args = ["/absolute/path/to/claude-prompts-mcp/server/dist/index.js", "--client=codex"]
enabled = true

[plugins."codex-prompts@minipuft"]
enabled = false

[plugins."codex-prompts@codex-prompts-dev"]
enabled = false
```

By default the development launcher sets the server's `MCP_WORKSPACE` to the checkout's
`server/` directory and reads `server/resources/`. It ignores the wrapper's
`~/.config/codex-prompts/config.json` and leaves it untouched. Project overlays
still follow [resource resolution](custom-resources.md). Native skills and
generated rules keep their separate sync mechanisms.

### Use a private prompt profile

Once the launcher is installed, put one absolute directory path on a line in
`~/.config/codex-prompts/dev-workspace`. Point to the profile containing
`resources/prompts/`, for example `/home/you/.claude/claude-prompts`.
Set Claude's `MCP_WORKSPACE` to the same directory to share the prompts.
The engine still comes from the verified checkout. The launcher reads this
file on each start, without copying your private prompts into the plugin.
An invalid path stops startup. Remove the file and restart to return to
checkout resources. A project with its own `.claude-prompts/` still takes
precedence and receives tool writes. Edit private files in the profile.

Runtime data defaults to `<OS temp>/codex-prompts-dev/server`. A nonempty
`MCP_RUNTIME_ROOT` overrides it. If you set that variable, give the server and
hooks the same writable directory, separate from other installations.

### Approve individual verification commands

The dev launcher reads `~/.config/codex-prompts/dev-verify` at startup when
`MCP_SHELL_VERIFY_ALLOWLIST` is unset. Use one exact absolute executable path
or `node /absolute/path/to/check.js` per line. Use simple paths without spaces.
Wildcards and additional arguments are rejected. A missing or empty file
approves nothing. An inherited allowlist takes precedence, including an
explicitly empty value.

Keep approvals outside project folders. Approve only reviewed scripts you
control. Reconnect, inspect the gate and validate its examples before use.

## Refresh and activate development mode

From the Claude Prompts MCP checkout, inspect the configuration before and
after running `dev`.

```bash
node scripts/codex-server.mjs status
node scripts/codex-server.mjs dev
node scripts/codex-server.mjs status
```

The script resolves the engine checkout from its own location, so an absolute
script path works from another directory. Use the same options for `status` and
`dev` when selecting a different wrapper or an isolated Codex home.

```bash
node scripts/codex-server.mjs dev --wrapper /path/to/codex-prompts --config /path/to/codex-home/config.toml
```

`dev` runs `npm run build` and `npm run verify:mcp` inside `server/`, then
stages the wrapper's tracked adapters at
`<codex-home>/dev-marketplace/plugins/codex-prompts`. The development launcher
imports this checkout's `server/dist/index.js` with `--client=codex`.
The Python adapters import shared code directly from `hooks/lib/` and
`hooks/` in the same checkout. The dev plugin has no packaged engine fallback.

Some older wrappers register `ralph-context-tracker.py` after tool calls.
The dev plugin drops that registration and leaves a comment-only file so
existing sessions can finish without a missing-file error. Staging a wrapper
that has removed the registration also removes the file.

Both the staged plugin and the installed copy must pass MCP initialization,
server version, tool discovery, shared-hook resolution and symbolic routing checks.
The script registers the managed local `codex-prompts-dev` marketplace, installs
through native Codex plugin commands, and compares installed artifact hashes.
It enables `codex-prompts@codex-prompts-dev`, disables the direct and published
entries, and sets `features.hooks = true`. No plugin publication is needed.

**Run `dev` again after engine or wrapper changes.** Each server launch checks
the content of `server/src/`, the package manifest and lock, the TypeScript
and esbuild configurations, and the built server against the verified build.
If any differ, launch stops and prints the exact refresh command, including
the wrapper and configuration paths. Building alone leaves the old hashes
in the installed launcher. Shared hook edits take effect on the next hook
invocation. Resource edits are read from the checkout on the next server start.

## Reconnect and verify the session

Reconnect or restart Codex after switching or refreshing. Existing MCP processes
keep their loaded code. When Codex reports hooks awaiting review, open `/hooks`
and review the definitions. Codex tracks trust by definition hash. New or changed
definitions require review. This script does not grant or bypass hook trust.
Updating shared hook code does not itself prove a definition's hash changed.

Check `status` for the checkout path and source, staged and installed hashes.
After refresh, each drift field should be `false`. A `null` value means
evidence is unavailable. Investigate errors before relying on the installation.

| Field            | What `true` means                                                                                                     |
| ---------------- | --------------------------------------------------------------------------------------------------------------------- |
| `buildDrift`     | The checked build or checkout differs, or the plugin still uses a packaged snapshot. Run the printed refresh command. |
| `sourceDrift`    | Source inputs differ from the stage. Even live hook or resource edits change this comparison.                         |
| `stagedDrift`    | The managed stage differs from its recorded files.                                                                    |
| `installedDrift` | The installed plugin differs from the expected stage.                                                                 |

In the reconnected session, call `system_control(action:"status")` to confirm the
attached MCP server responds, then invoke a symbolic command such as
`>>strategic_implement` to check routing. Observe the relevant hook and
gate behavior for the workflow you are testing. A configured path, cached version,
or clean hash comparison cannot identify what an already running session loaded.

## Other modes and isolated checks

```bash
node scripts/codex-server.mjs engine-only
node scripts/codex-server.mjs prod
node --test scripts/codex-server.test.mjs scripts/codex-dev-plugin.test.mjs
node scripts/codex-server.mjs status --config /tmp/codex-test/config.toml
```

`engine-only` builds and verifies, enables the direct checkout MCP entry with
`--client=codex`, and disables both wrapper entries for isolated engine testing.
`prod` enables the existing cached `codex-prompts@minipuft` release and disables
direct and dev entries. The published cache must already exist. This command
does not install, update or build it. Reconnect after either switch. `status` is
read-only and reports configuration and provenance, with session identity unknown.

The Node tests use temporary homes and fixture subprocesses. They do not establish
that your current Codex session loaded the plugin or approved its hooks.

## Backups and failed refreshes

Configuration backups named `config.toml.bak.codex-server.*` are private (`0600`).
Artifact backups use private directories. Retain their permissions because the
original configuration may contain credentials. Changes preserve unrelated settings
and comments. Missing entries, invalid TOML, unsupported layouts, linked config
files, conflicting marketplace sources, and unmanaged staging targets are refused.

On installation failure, rollback restores prior managed stage, installed artifact,
and settings when it can safely do so. A newly valid marketplace registration may
remain for retry. Concurrent external edits are preserved. The operator reports
any incomplete rollback. Switching and staging use lock files. Check that no
operation is active before removing a leftover lock.

See [Codex hooks](https://developers.openai.com/codex/hooks) for trust review and
[client integration](client-integration.md) for client-aware handoffs.
