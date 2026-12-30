# Skills Sync CLI

Define prompts once as YAML. Export as native skills to Claude Code, Cursor, Codex, and OpenCode.

## Why

Each AI coding tool expects a different skill format. MCP prompts live as YAML in
`server/resources/` — the source of truth for repository-compiled prompt skills. Skills Sync
compiles them into each client's native format so you author once and distribute everywhere.

Each client's skills directory belongs to that client: Skills Sync writes exported prompts into it and takes no position on how you keep hand-authored skills in step between clients.

| Problem                            | Solution                                                        | Result                                                    |
| ---------------------------------- | --------------------------------------------------------------- | --------------------------------------------------------- |
| Prompts locked inside MCP server   | `skills-sync export` compiles to native format                  | `/review` works as a Claude Code skill, Cursor rule, etc. |
| Exported prompts duplicated in MCP | Auto-deregistration via `registrations`                         | Single source, no duplication                             |
| Drift between source and exports   | `skills-sync diff`, against the manifest or the would-be export | Know when skills are stale                                |

## Quick Start

```bash
cd server

# Copy the example config and customize your registrations
cp skills-sync.example.yaml skills-sync.yaml

# Export prompts to every client registered in skills-sync.yaml
npm run skills:export

# Check for drift between source and exported skills
npm run skills:diff

# Merge prose you edited in an exported skill back into the canonical YAML
npm run skills:pull

# Machine-readable summary for scripts and agents
npm run skills:export -- --json
```

## Configuration

`skills-sync.yaml` is your personal config. Copy from `skills-sync.example.yaml` to get started. Client knowledge (adapters, output directories, capabilities) is built into the CLI — you only configure **what** to export:

> [!NOTE]
> `skills-sync.yaml` is git-ignored by default — it contains user-specific output paths and export selections. Commit `skills-sync.example.yaml` as a team template instead.

```yaml
# Opt-in selection per client. Only listed resources are exported, and only for the scope
# (user or project) they are listed under. A client set to `all` exports every resource.
registrations:
  claude-code:
    user:
      - prompt:development/validate_work
      - prompt:development/review

# Optional: override default output directories per client
# overrides:
#   claude-code:
#     outputDir:
#       user: ~/custom/claude-skills
```

### Where Sources and Config Are Read From

Skills Sync reads the resources the server serves. Without a `paths.resources` list, the package's
bundled `server/resources/` contributes beneath everything else. A workspace set with `MCP_WORKSPACE` (or, for a running server, `--workspace`)
layers its `resources/` over it, and a workspace entry replaces a bundled one with the same
identity: `{category}/{id}` for a prompt, the id for a gate, framework or style.
The `system_control skills_sync` route below resolves through the same
running server the rest of MCP reads from, so it follows `--workspace` even when `MCP_WORKSPACE`
is unset, and it reads the `paths.resources` list and `paths.writeTarget` in your config: the
listed folders contribute sources in the order [Custom Resources](custom-resources.md#read-from-a-second-library)
gives, and `"bundled"` contributes where the list puts it, or nowhere when the list leaves it out.
The standalone CLI (`npm run skills:export` and friends) has no running server to read from, so it
resolves from `MCP_WORKSPACE` and the other environment variables only: it does not read the
list or `paths.writeTarget`, so it sees your workspace over the bundled tree and writes to the
workspace's own `resources/` folder.

`skills-sync.yaml` is read from the workspace when the workspace holds one, and from the package
otherwise. `sync` writes the registrations it adds back to the file that was read; `export` only reads them.
Neither file is created for you.

Writes follow the same roots:

- `clone` creates the resource under the workspace's `resources/` when a workspace is set (under
  `paths.writeTarget` when the server route reads one), and under the package's otherwise. It refuses an imported prompt, or a companion step's `prompt.yaml`, whose
  `gateConfiguration.inline_gate_definitions` carries an entry the loader would drop, naming the
  definition and the field, and restores what was there before. With `--force`, a definition the
  replaced file already carried is printed as a warning and does not block the import.
- `pull` writes an edit back to the resource's own source files. It refuses a resource whose source
  is in the bundled package tree while a workspace is set, because a package
  update replaces that tree. Copy the resource into your workspace and pull again.
- `patch` writes to `runtime-state/patches` under `MCP_RUNTIME_ROOT` when it is set, and under the
  workspace otherwise.

### Export Format

Only prompts are exported as standalone skills. Format is `prompt:{category}/{id}`:

```yaml
registrations:
  claude-code:
    user:
      - prompt:development/validate_work # → resources/prompts/development/validate_work/
      - prompt:development/review # → resources/prompts/development/review/
```

**Gate bundling**: Prompts that declare `gateConfiguration.include` in their `prompt.yaml` get referenced gates bundled into the skill directory as `gates/{id}/gate.yaml` + `guidance.md`, with an inline `## Quality Gates` section in the SKILL.md split into `### Checks` and `### Reminders` — see [Which Gates an Exported Skill Carries](#which-gates-an-exported-skill-carries) for how each tier renders.

**Doc bundling**: Prompts with a `docs/` subdirectory get all `.md` files bundled into `docs/` in the exported skill directory. Use this for templates, reference material, and supporting documentation that supplements the main SKILL.md. Doc files are included in the content hash for drift detection.

**Frameworks and styles** are MCP pipeline-injected context — they are not exported as skills. They operate at runtime through the prompt engine and framework system.

<details>
<summary><strong>Built-in Client Defaults</strong></summary>

The CLI knows how to target each client without configuration:

| Client      | Output Dir (user)            | Output Dir (project) | Adapter                       |
| ----------- | ---------------------------- | -------------------- | ----------------------------- |
| claude-code | `~/.claude/skills/`          | `.claude/skills/`    | Claude Code frontmatter       |
| cursor      | `~/.cursor/skills/`          | `.cursor/skills/`    | Agent Skills (Cursor variant) |
| codex       | `~/.codex/skills/`           | `.codex/skills/`     | Agent Skills (standard)       |
| opencode    | `~/.config/opencode/skills/` | `.opencode/skills/`  | Agent Skills (strict subset)  |

Override any output directory via the `overrides` key in `skills-sync.yaml`.

</details>

## Auto-Deregistration

A prompt exported as a skill is served by that client's native harness, so listing it again under MCP `prompts/list` offers the same prompt twice. The server reads `skills-sync.yaml` during prompt registration and skips any prompt whose `{category}/{id}` is registered for export. It reads the same `skills-sync.yaml` Skills Sync does: the workspace's when the workspace holds one, else the package's.

```
skills-sync.yaml registrations → prompt registration reads it → registry skips prompts/list registration
```

The exported set is recomputed at startup and on every prompt hot reload, not read once and cached — editing `skills-sync.yaml` and then editing (or re-saving) a prompt file is enough to pick up a new export or an unregistration without a restart. Editing `skills-sync.yaml` alone does not trigger a reload; it takes effect the next time a prompt file changes or the server restarts.

- Reads `registrations` (every client and every scope, unioned)
- A client set to `'all'` deregisters every prompt
- No manual `registerWithMcp: false` flags needed

**`>>` is unaffected.** Deregistration removes only the MCP prompts-protocol listing. `prompt_engine` resolves `>>id` against its own prompt set, which this never touches — so an exported prompt keeps its full gate, chain, and framework machinery when you invoke it symbolically. That is the intended split:

| Path                          | What you get                                                                                         |
| ----------------------------- | ---------------------------------------------------------------------------------------------------- |
| Skill (native client harness) | Prose, arguments as a hint, bundled gate guidance, gate-review hook (Claude Code, opt-in per prompt) |
| `>>id` (MCP)                  | Full pipeline — runtime gate enforcement, chain sessions, framework injection, argument substitution |

## Adapters

### Claude Code Adapter

Generates `SKILL.md` files with YAML frontmatter:

```markdown
---
name: review
description: Comprehensive code review...
arguments:
  - name: target
    type: string
    required: true
---

[compiled prompt content with $0, $1 argument syntax]
```

### Agent Skills Adapter

Generates plain markdown for Cursor, Codex, and OpenCode:

```markdown
# Review

Comprehensive code review...

[compiled prompt content with plain argument references]
```

Client variants control minor format differences (e.g., Cursor's `alwaysApply` frontmatter).

### Gate Enforcement in Exported Skills

For **Claude Code only**, a prompt can export a `Stop` hook that makes the Enforcement Protocol
real rather than advisory — but only when the prompt opts in with `enforceGateHooks: true` in its
`prompt.yaml`. The key is exporter-only, not part of the canonical prompt schema, and only the
`claude-code` export client can carry hooks at all; Cursor, Codex, and OpenCode never get one
regardless of the setting. Without `enforceGateHooks: true`, an exported skill's gates still
render — as the prose `## Quality Gates` section described below, with no hook attached.

With `enforceGateHooks: true`:

```
strategic_implement/
  SKILL.md              # frontmatter `hooks:` block → Stop → gate-review.py
  hooks/gate-review.py  # self-contained; no plugin required
  gates/<id>/guidance.md
```

The hook reads `last_assistant_message` for a `GATE_REVIEW: PASS|FAIL` verdict and exits 2 to block the end of the turn until PASS is emitted. It is declared `once: true` — skill frontmatter is the only place that flag is honored — so it fires exactly once per session and cannot block later, unrelated turns.

Two constraints shape the emitted command path. A hook command runs in the session's current directory, and `${CLAUDE_SKILL_DIR}` is **not** substituted inside a `hooks` block, so a relative path would resolve against the wrong root. Therefore:

| Scope     | Emitted command                                                                       |
| --------- | ------------------------------------------------------------------------------------- |
| `user`    | `$HOME/...` when the output directory is configured under `~`, else its absolute path |
| `project` | `${CLAUDE_PROJECT_DIR}/...` — portable across checkouts                               |

Clients on the Agent Skills adapter (Cursor, Codex, OpenCode, Agent Plugins) assign no meaning to a frontmatter `hooks` key, so they receive the prose protocol and their gate section says so explicitly rather than claiming enforcement that is not there.

**OpenCode enforcement via plugin.** Every gated export also ships a machine-readable `gates/index.json` manifest (skill id + per-gate id/name/type/description/pass_criteria) beside the per-gate artifacts. The [opencode-prompts](https://github.com/minipuft/opencode-prompts) plugin reads that manifest: when the agent reads a skill whose folder carries it, the session's gates arm, further tool calls are blocked until a `GATE_REVIEW: PASS|FAIL` verdict clears them, and armed state persists across restarts. This restores mechanical review for OpenCode without a Stop event — blocking the next tool call instead of the turn's end.

### Template Compilation Fidelity

Export compiles `{% if %}` chains — including `{% elif %}` ladders, nested chains, and complex expressions (`==`, `or`, `not`) — for every client. At export time no argument values exist, so every condition is falsy: an else branch wins, an elif/expression chain without else renders empty, and a lone bare-word `{% if %}` keeps its content (that block is usually the primary instruction path). The exporter warns by name when a source uses elif or expression conditions, because their non-fallback branches will not appear in the skill.

> [!NOTE]
> Beyond this gate hook, Skills Sync exports **prompt content** only. Runtime features like chain tracking, session state, and argument substitution require a **client plugin** installed separately — e.g., [opencode-prompts](https://github.com/minipuft/opencode-prompts) for OpenCode, [gemini-prompts](https://github.com/minipuft/gemini-prompts) for Gemini. Each plugin layers on top of the base installation to add client-specific hooks.

> [!IMPORTANT]
> Skill arguments are **not** substituted. `argument-hint` is a hint for the caller; the invoking client appends arguments as free text and the body keeps its `{name}` placeholders. A prompt whose value depends on argument interpolation — or on `{{ref:...}}` / `{{script:...}}` — should be invoked with `>>` instead of exported.

> [!TIP]
> For per-client setup and MCP configuration, see the [Client Integration Guide](./client-integration.md).

## Writing Prompts That Export Well

A skill has no runtime: the client hands your prose to the model and appends whatever the user
typed as trailing text. Nothing substitutes `{{ argument }}`. That shapes how a prompt should be
written if it is also going to ship as a skill.

**Write the `{% else %}` branch for the skill reader.** Export compiles
`{% if work_type %}{{ work_type }}{% else %}[bug_fix | feature | refactor]{% endif %}` down to
`[bug_fix | feature | refactor]`, because the if-branch is the case where the argument was
supplied and in a skill it never is. The fallback is the only branch a reader ever sees, so it is
worth making it say something useful — an enumeration, a default, an example value.

**A bare `{{ argument }}` with no fallback stays literal.** It reaches the reader as `{argument}`.
When that happens, export adds one line under `## Arguments` telling the reader to state the value
in their message instead. That note appears only when a placeholder actually survives the compile —
declaring arguments you never interpolate produces no note, and neither does a prompt whose
branches all have fallbacks.

Run `npm run skills:export` and read the warnings: they name every placeholder that stayed literal,
per prompt, before you ship it.

**A re-export that would take something away says so, too.** Before overwriting a SKILL.md this
tool already manages, export (and sync, the same way) compares it against what it is about to write
and warns on anything the new version drops — a frontmatter `hooks` block (for example, a prompt
that lost its `enforceGateHooks: true`) or a `## ` section present on disk and absent from the new
content. Only removals are reported; an added or reworded section is ordinary sync output. The same
managed-skill check also prunes `gates/<id>/` directories a prior run wrote for a gate that has
since dropped out of the skill's set — left behind, they would keep advertising a gate
`gates/index.json` no longer lists — and the run log names each one it removes.

## Which Gates an Exported Skill Carries

A skill does not bundle every gate in the registry, and it does not bundle only the ones a prompt
names. Export resolves gates through the **same activation rules the engine uses at runtime**, so
the guidance in a skill matches what `>>id` would enforce:

| Source                                                                    | Included                                          |
| ------------------------------------------------------------------------- | ------------------------------------------------- |
| Named in the prompt's `gates.include`                                     | Always                                            |
| Named in `gates.exclude`                                                  | Never                                             |
| Declares `prompt_categories` matching the prompt                          | Yes — activation is by category, not by naming it |
| Declares no activation rules at all                                       | Never — opt-in only, same as at runtime           |
| Requires a framework (`gate_type: framework`, or any `framework_context`) | **Never**                                         |

The engine reads an absent framework as a mismatch for any gate that declares `framework_context`,
so a runtime selection already withholds such a gate when no framework applies. Export never
builds that context at all, and an exported skill has no framework, so it decides for itself: a
gate that only makes sense under one would ship guidance the reader cannot act on.

**How a carried gate renders.** Once a gate is included, export splits it the same way the runtime
does: a **check** (a gate with a `shell_verify` or `script_tool` pass criterion) renders under
`### Checks` as a single command or tool line — for example, a line naming `npm test` — never its
guidance, since a check is settled by rerunning that command rather than by the reader
self-attesting it. Every other gate is a **reminder**, and renders under `### Reminders` as the
criteria table. An installation's `gates.harnessCovers`, read from the config file
the server reads (`config.jsonc` or `config.json`, the workspace's when it holds one, else the
package's), shapes the
export exactly as it shapes the runtime: a reminder whose `subject` is listed is left
out of the exported skill entirely — no `### Reminders` row, no `gates/{gateId}/gate.yaml` or
`guidance.md`, and no entry in `gates/index.json` — and the SKILL.md notes how many were omitted
and which gates (id and subject) covered them. Checks are never suppressed. See
[gate-configuration.md](../reference/gate-configuration.md#tiers) for the full tier and
`harnessCovers` reference — this export path reads the same config field, just once per run
instead of once per dispatch.

## Drift Detection

Each export records a manifest in the `skills_sync_manifests` table of `server/runtime-state/state.db`, holding SHA-256 hashes per resource. The `diff` command compares current source against that manifest to detect:

- Modified source YAML (content changed since last export)
- Missing exports (resource in manifest but not on disk)
- New resources (in `registrations` but not yet exported)

**With no saved manifest, `diff` compares against the would-be export instead.** An export run
without a database writes every skill file and saves no manifest row, so a manifest is missing far
more often than it looks. Rather than report nothing — which reads exactly like a clean tree —
`diff` renders each registered resource the way an export would, writes nothing, and compares that
against the output directory: a resource with no skill directory is `new`, files on disk that
differ from the render (or that the render would add) are `output` drift, and a directory carrying
the managed marker whose resource is no longer registered is an `orphan`. Source drift is the one
finding this mode cannot make — only the manifest holds the snapshot of what the source said at
export time. The report prints under the same header either way, and says which comparison it ran.

**Nothing is written or removed through a link.** This covers every link on an output path below
the client's skills directory: the skill folder, a folder inside it or a single file such as
`SKILL.md`, wherever it leads and whether or not its target exists. The skills directory itself may
be a link, with one case to avoid: a skills directory that leads to another client's, such as
`~/.codex/skills -> ~/.claude/skills`. A run over every client writes the shared folder once, for
the first client, and skips the second. A run for the second client alone (`--client codex`) is not
stopped: `export` and `sync` replace the first client's files, and `diff` and `pull` read them as
its own. When an output path goes through a link, `export` and `sync` skip the whole skill, report
it as a failure naming the link and its target, and go on to the next one. A stale `gates/{id}/`
folder behind a link is not removed, `sync` does not stamp a marker onto a linked `SKILL.md`, and it
does not take that file's marker as a reason to prune the folder. (Pruning a stale skill whose
folder is itself a link removes the link and leaves what it pointed at.) The measured case is
`~/.codex/skills/dev-workflow -> ~/.claude/skills/dev-workflow`: writing there replaces one
client's render with another's. The refusal applies whoever's export is behind the link, including
this client's own export moved to a dotfiles folder. Each client needs its own real directory; if
two clients should share one, register the resource for only one of them.

**`diff` and `pull` ask whose export is behind the link.** When `SKILL.md` is reached through a
link, they read the managed marker in the file found there.

- **It names this client, this scope and this resource.** The file is this client's export, so
  `diff` compares it and `pull` pulls it, as they do for a real folder (but see the warning about
  `pull` below).
- **It names another export, or there is no marker or no file.** The files behind the link are left
  unread: comparing them would report another export's text as your edit, and pulling them would
  merge it into your source files.

Files behind any other link, such as a linked `gates/` folder beside a real `SKILL.md`, are also
left unread by `diff`. The rest of the skill is still compared, and `pull`, which reads only
`SKILL.md`, still pulls it. Whatever is left unread is listed under `failures` with the link, its
target, the marker found and the repair. `diff` ends the client's report with the skills it did not
fully compare, and `--output` lists them under `notCompared` in `manifest.json` and under
`## Not compared` in `drift-report.md`.

**A refused skill loses its manifest row.** The next unfiltered `export` or `sync` saves no row for
it, so `diff` can no longer report source drift for it: only the manifest holds what the source said
at export time. `diff` then compares the files it can read with what an export would write now, and
says so for that skill, so a source change and a local edit both show as output drift. For source
drift again, replace the link with a real directory or file and export.

**`pull` can put older text back over a newer source for your own linked export.** `export` cannot
refresh a file behind a link, so after you change a resource's source, the linked `SKILL.md` still
holds the earlier text, and `pull` reads it as your edit and writes it over the newer source. This
repeats after every source change. (A real folder behaves the same way only until the next export.)
Before you change the source, replace the link with a real directory and export; or make your
changes to the text on the linked side and `pull` them. `pull --preview` shows what would be
written.

### Consuming exports from automation

The exporter runs no command after an export and writes no catalog of its own. Tooling that
indexes or drift-checks exported skills is a consumer of two contracts that already exist, never
something `export` or `sync` depends on, so removing or ignoring it changes nothing the exporter
does.

- **The managed marker.** Every `SKILL.md` the exporter writes carries the frontmatter key
  `managed-by` set to `claude-prompts-skills-sync`, with `managed-client`, `managed-scope` and
  `managed-resource-key` recording which client, scope and resource produced it. `sync` prunes a
  directory only when the saved manifest lists it or its `SKILL.md` carries this marker, so a
  directory with neither is never touched.
- **`diff --json`.** The machine-readable drift surface is the `drift` array described under
  [Commands](#commands): one element per client and scope examined, empty when everything compared
  is in step. Read it together with `failures`, which names the resources that could not be
  compared.

## Commands

| Command  | NPM Script              | Purpose                                                                                                                                       |
| -------- | ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `export` | `npm run skills:export` | Write skill packages to the output directories of registered clients; never changes `registrations`                                           |
| `sync`   | —                       | Export, then prune managed skills whose resource is no longer registered                                                                      |
| `diff`   | `npm run skills:diff`   | Compare exported skills against the saved manifest, or against the would-be export when none is saved; `--output <dir>` writes `.patch` files |
| `pull`   | `npm run skills:pull`   | Merge prose edited in an exported skill back into the canonical YAML                                                                          |
| `clone`  | —                       | Create a canonical resource from an external `SKILL.md`                                                                                       |

**`export` reads registrations and never writes them.** `--client all` (and no `--client` at all)
means every client `skills-sync.yaml` registers, in any mode, so a client you left out of
`registrations` is never exported to by accident, whatever `--id` says. When no client is registered,
`--client all` refuses with a usage error rather than exporting to nothing. Naming one client with
`--id` still exports to it, since `--id` names the resource outright; when that client does not
register the resource, export writes the skill, prints
`not registered: <client>; the skill is exported but not registered (run skills-sync sync --client <client> --id <id>)`
and leaves `skills-sync.yaml` untouched. `export --preview` lists the skill files it would write and
ends with `[preview] registrations unchanged`. Registering is `sync`'s job (or an edit to
`registrations:` by hand), because a registration is a decision about what an operator wants served
natively, and a writer that makes it silently also changes which prompts the MCP server stops
listing (see [Auto-Deregistration](#auto-deregistration)).

Every command accepts `--json`, which suppresses the progress log and writes a single
machine-readable run summary to stdout — counts plus a `failures` array naming each resource
that did not export, compare or pull cleanly, and why. A `diff` run adds `drift`: one element per client and scope
it examined, each with `client`, `scope`, and an `entries` array of `{ type, id, files }`. The
element is present with `entries: []` when that client and scope are clean, because "examined and
in step" and "never looked at" are different answers and only a present element says the first.

The CLI exits 2 on a usage error (an unknown command or client, a flag the command does not take,
a `clone` source or target it cannot use) and 1 on any other failure.

The same operations are reachable over MCP as `system_control` with
`action: "skills_sync"` and `operation: "status" | "export" | "sync" | "diff" | "pull" | "clone"`.
Prefer that path when a database is attached: it is the route that persists manifests. Without one,
prune cannot see what was exported at all, and `diff` falls back to the would-be-export comparison
above — which still finds drift, but cannot tell you the source changed since the last export.

The MCP response leads with the same counts `--json` reports, rendered as text rather than parsed
from the progress log below them: resources loaded, files written for `export`/`sync` (`0` and
labeled `preview` when `preview: true`, plus a per-client breakdown), directories pruned, a
drifted-resource count for `diff`, and a failure count when any command reports one. `clone` gets
no counts line — it parses one external file rather than the canonical resource set, so it has
none of these to report — and its own log output already states what it created.

## See Also

- **[Build Your First Prompt](../tutorials/build-first-prompt.md)** — Create YAML prompts that Skills Sync can export
- **[Client Integration Guide](./client-integration.md)** — Per-client MCP setup and configuration
- **[Architecture Overview](../architecture/overview.md)** — System design, registration flow, and auto-deregistration
- **[MCP Tools Reference](../reference/mcp-tools.md)** — `system_control` `skills_sync` actions, and `resource_manager inspect` for the canonical resource behind a skill
