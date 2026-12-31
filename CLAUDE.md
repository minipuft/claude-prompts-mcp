# Claude Prompts MCP -- Operator Handbook

## Core Principles

- **MCP tooling.** Use MCP tools for prompts, templates and chains. Confirm runtime behavior in a fresh `server/dist/` before describing or changing it. Read the relevant guide first and update it with behavior changes.
- **Contract ownership.** Trace the parameter through `server/src/{mcp/tools,modules,engine}` before editing. Keep the router, types, manager and service aligned with runtime validation in `server/src/mcp/tools/schemas/`. Generate descriptions and parameter metadata from `server/tooling/contracts/*.json` with `npm run generate:contracts` in `server/`. Generate `config.schema.json` from `ConfigFile` with `npm run generate:config-schema`. Never hand-edit generated files.
- **Transport Parity.** Verify STDIO and Streamable HTTP. STDIO retains one `McpServer` per connection. HTTP creates one per request, so mutations on a registered instance disappear.
- **Client design.** Design first-party adapters around one read contract for scoped server state. Isolate host identity and capabilities in each adapter. Keep run ownership and recovery on the server, independent of any orchestrator. Never infer a hold from rendered text.
- **Validation.** Run only the check that observes the change. Before pushing, run `npm run typecheck && npm run lint:ratchet && npm run typecheck:tests:ratchet && npm run validate:all` in `server/`. Source typechecking excludes test callers. CI owns the full suite at PR time. Fix failures on the branch. Run `npm run test:all` locally only to reproduce a CI failure or when no PR will carry the change.

### Designing user-facing configuration and resources

Aim for an author to understand a gate in 5 seconds and create a basic one in 3 minutes. Keep simple cases small. Expose only meaningful choices, ask once and skip redundant confirmations. Reject conflicting or ignored options with the exact repair.

- **Activation.** When and where does it apply? Scope determines whether an advisory runs.
- **Evaluation.** What runs, who decides the result and what can the author inspect? Automated checks and semantic evaluation supply evidence. An advisory with no findings does not establish a verified pass.
- **Failure.** Choose among three consequences independently of the evidence source. Informational guidance teaches. An advisory warns and continues. A blocking failure holds for correction. Show how to fix the failure.

On create and inspect, show effective behavior using the same resolver as execution. Keep machine-readable status consistent with the text. Check draft validation, loading the saved definition and executing examples separately.

For a prompt override, show which folder supplied the current prompt, where the edit will land and how to rerun the prompt to verify the change.

## Node.js Support Boundaries

Read `engines.node` in `server/package.json` and `cli/package.json` separately. Keep `manifest.json` → `compatibility.runtimes.node` aligned with the server. The server requires `node:sqlite` without an experimental flag. Preserve standalone CLI compatibility. Use `.node-version` for development and publishing, and check the test matrix in `.github/workflows/ci.yml`.

## Validation Gates (one contract, impact-aware subsets)

Keep CI unconditional and required job names stable. Workflow path filters can strand required checks. Route inside `.github/workflows/ci.yml` through `scripts/classify-validation-scope.js`. Only recognized docs and hooks changes qualify for lighter checks. Default to full validation.

Keep local hooks a subset of CI. Add new checks to CI through `validate:all` first. Reserve whole-project lint ratchets for push and CI so unrelated edits cannot block a commit. Match CI dependencies with `validate:lockfile-sync` and `setup:python`. Format when authoring. Formatting gates must only check files so the validated bytes survive. Document generator exclusions in `.prettierignore`. See `CONTRIBUTING.md` §Testing and §Git Hooks.

Batch accepted work and its plan notes for review or a collaboration need. Each push to an open PR
can start CI. Drafts needing full coverage report a deferred failure in `Test Suite` until marked
ready. Ready, reopened and updated PRs classify the cumulative merge candidate. Use `>>ci_cd`
for changes to validation or delivery. Merge, publish and deploy have separate authorization.

On `main`, `scripts/ci-validation-receipt.js` checks evidence from the same repository's PR.
Reuse requires the exact merge commit, tested base and tree, unchanged CI definitions and a
successful first attempt with matching jobs and runner labels within 24 hours. The classifier's
runner image version and resolved Node version must match. This proves CI coverage for that
tree, without certifying each runner's environment or any release artifact. Direct pushes
and unverified evidence take the normal validation route. Release jobs qualify their own artifacts.

## Pull Request Boundary

Use Conventional Commits. Read allowed scopes from `commitlint.config.mjs` and keep `CONTRIBUTING.md` aligned. From the repository root, generate the body, edit it, then check the exact title and file before `gh pr create --body-file`.

```bash
TITLE="feat(scope): outcome"
npm run pr:body -- --out /tmp/pr-body.md
$EDITOR /tmp/pr-body.md
npm run pr:check -- --body-file /tmp/pr-body.md --title "$TITLE"
```

Follow `.github/pull_request_template.md` and `CONTRIBUTING.md` §Pull Request Process for the word budget, demonstration, verification table and reviewer notes. Show observable changes, baseline, measured result and a mutation that would fail. Mention a plan only in its `Plan:` footer. Close an open row of that plan and retire the plan in the same PR as its last row. A `Decision: ADR-NNNN` must resolve.

Keep `scripts/pr-check.mjs` in parity with `.github/workflows/pr-conventions.yml`. GitHub reflow can make release-please skip a squash commit. Reword or fence the offending example, or use an intentional commit override. Even quoting the override marker activates it. Project scripts managed by `.delivery-contract.json` must change via `delivery-contract update`. Handle lag warnings in an adoption PR.

## Fleet Standards Upstream (`minipuft/repository-standards`)

Consult the upstream standards before adding cross-repo checks or plan and dependency rules. The fleet owns downstream version audits, consumer contracts, plan status and retirement, and Renovate defaults. Check alignment with `validate:standards-pins` and `validate:renovate-preset-agreement`.

## Documentation Map

Start at `docs/README.md`. For tool changes read `docs/guides/mcp-contract-maintenance.md` and `docs/reference/mcp-tools.md`. Check reusable gates in `docs/reference/gate-configuration.md`, inline gates in `docs/reference/prompt-yaml-schema.md` and runtime reviews in `docs/guides/gates.md`. For README edits use `docs/portfolio/readme-charter.md`.

For configuration and resource examples see `docs/reference/configuration.md` and `docs/guides/custom-resources.md`. Verify them against the schema and runtime sources under Key Constraints → Paths. Check host support in `docs/reference/client-capabilities.md` and scope resolution in `docs/guides/identity-scope.md`.

Consult `CLAUDE.md` §Runtime State before changing persistence and §Public API Contract before classifying a breaking change. After editing the handbook or project rules, run `npm run guidance:sync && npm run guidance:check` from the root.

## Command Reference (run inside `server/`)

Read `package.json` → `scripts` for current commands and which tests each alias runs. Use `npm run build && npm run verify:mcp` to probe the built server without restarting the client. Start new features with an integration test. Check MCP changes with `npm run validate:contracts && npm run validate:tool-parameter-reads` so declared fields reach real consumers.

## Domain Ownership Matrix (ENFORCED)

Stages delegate decisions to these owners. Update the matrix and the owning `module.yaml` → `owns` together. Run `npm run validate:domain-ownership` in `server/` to check both directions and locate missing exports.

| Capability                  | Owner                    | Stage call                      |
| --------------------------- | ------------------------ | ------------------------------- |
| Gate normalization          | GateService              | `normalize()`                   |
| Gate enhancement            | GateEnhancementService   | `enhance*()`                    |
| Gate selection              | GateManager              | `selectGates()`                 |
| Gate enforcement mode       | `resolveEnforcementMode` | `resolveEnforcementMode(mode)`  |
| Gate verdict processing     | GateVerdictProcessor     | `handleGateAction()`            |
| Inline gate parsing         | InlineGateProcessor      | `processInlineGates()`          |
| Prompt resolution           | PromptRegistry           | `get()`                         |
| Command parsing             | UnifiedCommandParser     | `parseCommand()`                |
| Step capture                | StepCaptureService       | `captureStep()`                 |
| Response assembly           | ResponseAssembler        | `format*()`                     |
| Framework selection         | FrameworkManager         | `selectFramework()`             |
| Framework validity          | FrameworkManager         | `getFramework(id)`              |
| Injection decisions         | InjectionDecisionService | `decide()`                      |
| Style resolution            | StyleManager             | `getStyle()`                    |
| Step inputs                 | `resolveStepInputs`      | `resolveStepInputs(input)`      |
| Delegation handoff evidence | `resolveHandoffEvidence` | `resolveHandoffEvidence(input)` |
| Detached report routing     | `resolveDetachedReport`  | `resolveDetachedReport(input)`  |

Import pure resolvers directly. Optional chaining through `context.gateEnforcement` can silently relax enforcement. Parse `HANDOFF RESULT` once in its owner and route late results to the node named by the trailer.

## MCP Tool Layer Structure

Trace tools from `server/src/mcp/tools/index.ts` and pipeline construction in `server/src/mcp/tools/prompt-engine/core/pipeline-builder.ts`. Keep resource handlers within 125 lines and delegate CRUD to processors. Category mutations target only `category.yaml`. Preserve surrounding prompts on delete.

## Runtime State (SQLite -- never commit `state.db`)

| Table               | Write boundary                                                                                               |
| ------------------- | ------------------------------------------------------------------------------------------------------------ |
| `kv_state`          | Configure `SqliteStateStoreConfig` with the table name and a discriminator key.                              |
| `chain_runs`        | Authoritative live run header. It replaces the retired `chain_run_registry` blob.                            |
| `chain_run_nodes`   | Write step state alongside the header because together they are what `chain_run_registry` used to serialize. |
| `chain_sessions`    | Rebuild the hook projection in the same transaction.                                                         |
| `execution_records` | Append per-step evidence.                                                                                    |
| `resource_index`    | Rebuild discovery data from resources.                                                                       |

Remove a run only through the store, which records its end and releases its side state. Two other files name runs: `verify-state.db` beside `state.db`, the server's loop state for the Stop hook, and `hooks-state.db` under the workspace's `server/runtime-state/`, which only the Python hooks write.

Use `server/src/infra/database/table-contracts.ts` for each table's writer, durability, scope and retention. Only the engine owns DDL. Follow `.claude/rules/sqlite-persistence.md` and `docs/architecture/sqlite-persistence.md`. Schema bumps rebuild tables. Back up before upgrading, refuse files below `MIGRATION_FLOOR` unchanged and restore durable rows transactionally. For durable changes, bump `SCHEMA_VERSION` and add a step in `durable-migrations.ts` supplying required values and declaring dropped columns. Update `durable-schema.lock.json` with `npm run validate:table-contracts -- --update` in `server/`.

Scope reads and writes together. On shared databases `tenant_id` can denote a PID, workspace or shared default. For version history, execution records and resource changes, use `tenant_id` from `resolveContinuityScopeId` in `server/src/shared/utils/request-identity-scope.ts`. Unscoped processes share the default bucket. Preserve the one-time framework and gate fallback for an empty launch workspace, load persisted gates per scope at startup and use `frameworks.defaultFramework` when no framework row resolves. Pass explicit scope for multi-workspace servers. See `docs/guides/identity-scope.md`.

## Public API Contract (what a major version protects)

Mark breaks per `CONTRIBUTING.md` §Breaking Changes. A major version protects MCP tool names, parameters and responses, `claude-prompts` and `cpm` commands and flags, prompt/gate/framework YAML, `config.json`, symbolic commands and the durable Python hook contract.

- Protect imported `hooks/lib/` APIs and return shapes, `hooks-state.db` schema and Claude Code JSON payloads. Change PID-scoped run and session columns atomically with hook readers. Those columns are internal.
- Judge the union of reachable tool schemas in `server/tooling/contracts/`. Adding or removing a union member breaks the contract. Runtime narrowing within it is allowed. Refuse unavailable declared parameters distinctly from unknown ones and preserve core run control.
- Require a structured `gate_verdict` object. Refuse strings with the object to resend. Keep Stop hook `GATE_REVIEW:` and worker `Proposed Gate Review:` text separate. Whole-run abort needs only `gate_action:"abort"` and `chain_id` before parsing. Repeat abort succeeds for a cancelled run. Report non-applied outcomes for completed, failed, missing or out-of-scope runs.
- This is a binary distribution. Internal TypeScript exports, package metadata and contents, layout, build tooling and CI are outside the API. Introducing a library requires `types`, `exports["."].types`, declarations and shipped `src` together. Check `validate:package-entries`.

## Key Constraints

- **Instruction surface.** Review prompt packs as dependencies. Descriptions, argument descriptions, templates and system messages instruct the client. `prompts/list` and full resource listings can expose instructions before invocation. HTTP catalog credentials do not protect MCP discovery.
- **Shell execution.** Both transports run shell verification through `sh -c` and judge the exit code. Script tools run authored files with a fixed interpreter. Without `MCP_SHELL_VERIFY_ALLOWLIST`, refuse verification and name the missing setting. Never downgrade to advisory. Restrict working directories with `MCP_SHELL_VERIFY_ALLOWED_DIRS` (default server directory). Always reject resource environment keys that alter command resolution. See `docs/guides/gates.md` for refused keys and the unsafe override.
- **HTTP access.** Authenticate before lookup or body parsing. Require `MCP_CATALOG_READ_TOKEN` for executable detail, history and compare, and independent `MCP_CATALOG_WRITE_TOKEN` for preview, apply, rollback and tool mutations. Unset tokens refuse their surface with 503. Equal tokens disable writes. Enforce `MCP_HTTP_ALLOWED_ORIGINS` when an Origin is present. Allow clients without Origin. Keep these controls HTTP-only.
- **Paths.** Trace read precedence in `server/src/runtime/paths.ts` (`getResourceLocations`) and write decisions in `server/src/mcp/tools/shared/call-location.ts`. Preserve project overlays, explicit bundle placement or exclusion, and startup refusal for unusable paths. Keep plugin path variables unset and Codex's `${PLUGIN_ROOT}` intact. Verify options in `server/config.schema.json` and precedence in `server/src/infra/config/index.ts`.
- **Guidance owner.** Extend `PromptGuidanceService` for framework guidance. Resolve validity through `frameworkManager.getFramework(id)`. Never hardcode framework lists.
- **Pipeline state.** Use `context.gates`, `context.frameworkAuthority` and `context.diagnostics`. Do not mutate arrays directly.
- **Module organization.** Import defining modules directly so `validate:arch` sees layer edges. Keep private regions in `internal/`. Forbid compatibility re-export shims.
- **Retired spellings.** Refuse them. Register each once in `server/tooling/contracts/registries/retirements.json`. Use generated notices in TypeScript and register file markers elsewhere. Follow `CONTRIBUTING.md` §Retiring a Spelling and run `validate:retirements`. Only generated `docs/reference/upgrading.md` names retired forms. Keep product copy and docs current. Put proposed changes in plans.
- **Concurrent sessions.** From `server/`, create a linked worktree with `npm run worktree:create -- <path> <branch> --from origin/main` for each independent session. The project bootstrap handles shared dependencies. Avoid client-created worktrees. Use distinct server ports via `PORT`.
