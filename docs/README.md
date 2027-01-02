# Documentation Index

This is the map for the Claude Prompts MCP server. Canonical operational docs are organized by **user intent** (Diátaxis framework).

## Why This Matters

| Problem               | Solution            | Result                    |
| --------------------- | ------------------- | ------------------------- |
| **Learner Overwhelm** | Dedicated Tutorials | Step-by-step learning     |
| **Expert Friction**   | Pure Reference      | Fast lookup without fluff |
| **Maintenance Drift** | Intent Separation   | Clear home for every doc  |

---

## 1. Tutorials (Learning-Oriented)

_I want to learn by doing._

- **[Build Your First Prompt](tutorials/build-first-prompt.md)**: Create and run a hot-reloadable prompt.

> [!TIP]
> **New here?** Start with [Build Your First Prompt](tutorials/build-first-prompt.md) — you'll have a working prompt in under 5 minutes.

## 2. How-To (Problem-Oriented)

_I have a specific problem to solve._

- **[Add Validation](how-to/add-validation.md)**: Ensure arguments match patterns (e.g., URLs).
- **[Where Your Prompt Lives](guides/prompt-files.md)**: The files the server writes for a prompt, the one-file layout, and how to ask where a prompt is kept.
- **[Frameworks](guides/frameworks.md)**: Reasoning frameworks (CAGEERF, ReACT, etc.) — switch, create, and customize.
- **[Gates](guides/gates.md)**: Quality validation with criteria, shell verification, and canonical gates.
- **[Phase Guards](guides/phase-guards.md)**: Deterministic structural validation of LLM output against framework phases.
- **[Injection Control](guides/injection-control.md)**: Configure frequency, targets, and modifiers for framework, gate, and style injection.
- **[Delegate a Step to a Sub-agent](guides/delegation.md)**: With `==>` or `delegated: true`, and how to go on without waiting for the answer.
- **[Pause a Run, or Move It](guides/pause-or-move-a-run.md)**: What to say, and the token to save before you close the client.
- **[Judge Mode](guides/judge-mode.md)**: Route a gate review to a separate reviewer context.
- **[Ralph Loops](guides/ralph-loops.md)**: Autonomous verification loops until tests pass.
- **[Script Tools](guides/script-tools.md)**: Run Python scripts inside prompts.
- **[Client Integration](guides/client-integration.md)**: Configure per-client MCP installation with `--client` presets.
- **[MCP Contract Maintenance](guides/mcp-contract-maintenance.md)**: Keep schemas, contracts, generated metadata, routers, and services aligned.
- **[Identity Scope](guides/identity-scope.md)**: Choose which state a workspace shares and check access before sharing a server.
- **[Troubleshooting](guides/troubleshooting.md)**: Diagnose common errors.
- **[Release Process](guides/release-process.md)**: How we ship updates.

> [!TIP]
> **Most common tasks:** [Gates](guides/gates.md) for output validation, [Injection Control](guides/injection-control.md) for token management, [Troubleshooting](guides/troubleshooting.md) for quick fixes.

## 3. Reference (Information-Oriented)

_I need to look up syntax or API details._

- **[MCP Tools](reference/mcp-tools.md)**: `prompt_engine`, `resource_manager`, `system_control`.
- **[Configuration](reference/configuration.md)**: `config.jsonc`/`config.json` lookup order, value precedence, and editor validation.
- **[Prompt Schema](reference/prompt-yaml-schema.md)**: `prompt.yaml` configuration.
- **[Chain Schema](reference/chain-schema.md)**: `chainSteps` configuration.
- **[Chain Runs](reference/chain-runs.md)**: Step inputs, held steps, recovery and completion.
- **[Delegated Steps](reference/delegated-steps.md)**: The execution brief, the result block, and what the server refuses.
- **[Workflow IR](reference/workflow-ir.md)**: Node/edge shape, caps, and rejection vocabulary for a submitted workflow.
- **[Semantic Module Catalog](reference/module-catalog.md)**: Generated boundary responsibilities and observed imports.
- **[Gate Configuration](reference/gate-configuration.md)**: `gate.yaml` configuration.
- **[Template Syntax](reference/template-syntax.md)**: Nunjucks + custom extensions.
- **[Client Capabilities](reference/client-capabilities.md)**: Client preset matrix, profile mapping, and integration limits.
- **[Upgrading](reference/upgrading.md)**: Names the product no longer accepts and what to use instead (generated).

> [!TIP]
> **Looking up a parameter?** [MCP Tools](reference/mcp-tools.md) covers all three tools with examples. [Prompt Schema](reference/prompt-yaml-schema.md) covers every `prompt.yaml` field.

## 4. Concepts (Understanding-Oriented)

_I want to understand how it works._

- **[Chains](concepts/chains-lifecycle.md)**: What you can do between two steps, and what the next one gets.
- **[Quality Gates](concepts/quality-gates.md)**: Precedence ladder and verification types.
- **[Architecture Overview](architecture/overview.md)**: Runtime, transports, pipeline.
- **[SQLite Persistence](architecture/sqlite-persistence.md)**: Table contracts, durability, scope, schema bumps, and writer ownership.

> [!TIP]
> **Want the big picture?** [Architecture Overview](architecture/overview.md) maps the full request lifecycle from input to validated output.

---

## Meta & Portfolio

- **Decisions**: `docs/adr/`
- **Portfolio**: `docs/portfolio/`
- **Plans**: `plans/`
- **Changelog**: `CHANGELOG.md`
- **Contributing**: `CONTRIBUTING.md`
