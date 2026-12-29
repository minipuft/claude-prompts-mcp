# Client Capabilities Reference

Lookup table for client presets, handoff profiles, and integration limits.

## Gate review across clients

Use `resource_manager(resource_type:"gate", action:"list")` for the connected registry. Filter
for `[check]` and inspect the criteria with `action:"inspect"`. A registered shell check still
requires a permitted command. The [gates guide](../guides/gates.md) explains how to verify execution.

The shared Python hooks distinguish an answer awaiting capture from an answer ready for review.
Send the output first when requested, then the structured report against that capture. An inline
guidance heading alone requires no verdict. Packaged adapters need an updated hook library.
OpenCode has its own response parser.

## Client Presets

| `--client` value | Handoff profile      | Status               | Primary behavior                                       |
| ---------------- | -------------------- | -------------------- | ------------------------------------------------------ |
| `claude-code`    | `task_tool_v1`       | canonical            | Task tool style guidance                               |
| `codex`          | `spawn_agent_v1`     | canonical            | `spawn_agent`-oriented handoff guidance                |
| `gemini`         | `gemini_subagent_v1` | canonical            | Gemini sub-agent guidance                              |
| `opencode`       | `opencode_agent_v1`  | canonical            | OpenCode agent guidance                                |
| `cursor`         | `cursor_agent_v1`    | experimental/testing | Cursor-specific handoff wording with fallback guidance |
| `unknown`        | `neutral_v1`         | canonical            | Client-neutral fallback guidance                       |

## Config Shape by Client

<!-- BEGIN GENERATED: client-matrix:config (generated from docs/reference/clients.json: edit that file, run npm --prefix server run generate:client-matrix) -->

| Client                       | Typical config file                                                       | Config format                  |
| ---------------------------- | ------------------------------------------------------------------------- | ------------------------------ |
| OpenCode                     | `~/.config/opencode/opencode.json`                                        | JSON (`mcp`)                   |
| Codex                        | `~/.codex/config.toml`                                                    | TOML (`[mcp_servers.*]`)       |
| Gemini CLI                   | extension-managed                                                         | Extension or manual CLI launch |
| Claude Desktop               | `~/Library/Application Support/Claude/claude_desktop_config.json` (macOS) | JSON (`mcpServers`)            |
| Cursor                       | `~/.cursor/mcp.json`                                                      | JSON (`mcpServers`)            |
| VS Code                      | `.vscode/mcp.json` or your user profile's `mcp.json`                      | JSON (`servers`)               |
| Windsurf (now Devin Desktop) | `~/.config/devin/mcp_config.json`                                         | JSON (`mcpServers`)            |

<!-- END GENERATED: client-matrix:config -->

## Hooks / Companion Integration Coverage

<!-- BEGIN GENERATED: client-matrix:hooks (generated from docs/reference/clients.json: edit that file, run npm --prefix server run generate:client-matrix) -->

| Client                       | Companion package in ecosystem                                            | Coverage       | Notes                                                                                                                                |
| ---------------------------- | ------------------------------------------------------------------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Claude Code                  | `claude-prompts` plugin hooks                                             | Full           | Hooks ship in this repo's plugin.                                                                                                    |
| OpenCode                     | [`opencode-prompts` hooks](https://github.com/minipuft/opencode-prompts)  | Full           | Installed by the opencode-prompts companion.                                                                                         |
| Codex                        | [`codex-prompts` plugin hooks](https://github.com/minipuft/codex-prompts) | Experimental   | Codex hooks are off by default and need a one-time `/hooks` trust review. Requires Codex CLI 0.117 or later; unavailable on Windows. |
| Gemini CLI                   | [`gemini-prompts` hooks](https://github.com/minipuft/gemini-prompts)      | Partial        | Installed by the gemini-prompts extension.                                                                                           |
| Claude Desktop               | none                                                                      | MCP tools only |                                                                                                                                      |
| Cursor                       | none                                                                      | MCP tools only |                                                                                                                                      |
| VS Code                      | none                                                                      | MCP tools only |                                                                                                                                      |
| Windsurf (now Devin Desktop) | none                                                                      | MCP tools only |                                                                                                                                      |

<!-- END GENERATED: client-matrix:hooks -->

## Client Profile Resolution Order

The runtime resolves client profile with this precedence (first match wins):

1. Launch defaults (`--client` / `identity.launchDefaults.client*`)
2. Trusted request metadata (`authInfo.extra`, `x-client-*` headers)
3. SDK heuristic (`clientInfo.name/version`)
4. `unknown` fallback (`neutral_v1`)

## Protocol Limits (Important)

- STDIO transports generally do not provide stable client-identifying headers.
- MCP metadata exposure may vary by client version and host environment.
- For deterministic behavior, launch-time `--client` is the authoritative signal.
- Header-based routing is most useful in controlled HTTP gateway deployments.

## Related

- [How to Configure Client-Aware Handoff Presets](../guides/client-integration.md)
- [Identity Scope](../guides/identity-scope.md)
