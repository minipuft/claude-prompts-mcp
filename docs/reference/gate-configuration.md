# Gate Configuration Reference

Define reusable gates in `resources/gates/{id}/gate.yaml`. A prompt's own
[inline gate definitions](prompt-yaml-schema.md#inline-gate-definitions) accept fewer fields
and apply only to that prompt.

## Root Fields

Save this reminder as `resources/gates/use-units/gate.yaml`.

```yaml
id: use-units
name: Use units
type: guidance
description: Keep measurements clear.
guidance: Give each measurement a unit.
enforcementMode: informational
```

With no `activation` rule, the gate is opt-in. Include it in
[the prompt's gate configuration](prompt-yaml-schema.md#gate-configuration) in `prompt.yaml`.

```yaml
gateConfiguration:
  include: [use-units]
```

For the equivalent gate creation call, see [MCP gates](mcp-tools.md#gates).

| Required field | Value                                            |
| -------------- | ------------------------------------------------ |
| `id`           | Unique gate ID matching the directory name.      |
| `name`         | Display name.                                    |
| `type`         | Gate purpose, either `guidance` or `validation`. |
| `description`  | A short explanation of what the gate asks for.   |

| Optional field         | What it controls                                                                                                                     |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `activation`           | [When the gate applies](#activation-rules).                                                                                          |
| `gate_type`            | Classification for selection. `custom` (default), `category` or `framework`.                                                         |
| `guidance`             | Instructions shown to the reviewer.                                                                                                  |
| `guidanceFile`         | Markdown file relative to the gate directory. Takes precedence over inline `guidance`.                                               |
| `subject`              | [Reminder topic](#subject) in kebab-case.                                                                                            |
| `severity`             | Priority. `critical`, `high`, `medium` (default) or `low`.                                                                           |
| `pass_criteria`        | [Criteria](#pass-criteria--retries) for the review.                                                                                  |
| `evaluation`           | [Review settings](../guides/judge-mode.md) for `self` or `judge`.                                                                    |
| `enforcementMode`      | [Failure behavior](../guides/gates.md#enforcement-modes). `informational` teaches, `advisory` warns and continues, `blocking` holds. |
| `blockResponseOnFail`  | Set `true` to withhold the step output on failure.                                                                                   |
| `retry_config`         | Retry settings for the gate.                                                                                                         |
| `examples`             | [Example files and expected outcomes](../guides/gates.md#gate-examples) for `validate`.                                              |
| `calibration_suite_id` | Nonempty identifier for a calibration suite. The server does no file lookup.                                                         |

Omitting `enforcementMode` leaves the mode undeclared. Gate selection treats it as `blocking`
on chain steps and `advisory` on single prompts. A [single prompt](../guides/gates.md#single-prompts-and-pending-reviews)
can complete without a verdict even when a gate declares `blocking`.

## Tiers

A gate is a `check` when at least one of its `pass_criteria` entries carries a real runtime
evaluator — `shell_verify` (exit-code ground truth) or `script_tool` (structured verdict from a
registered tool). Without tools, a `semantic_evaluation` criterion makes the gate an
`evaluation`; otherwise it is a `reminder`, including a gate with no criteria. Mixed gates
remain `check` and retain both tool and semantic requirements. Tier describes authored
requirements, not whether a check ran or a model judgment is correct.

| Gate           | Criterion type                   | Tier       |
| -------------- | -------------------------------- | ---------- |
| `test-suite`   | `shell_verify` (runs `npm test`) | `check`    |
| `code-quality` | `inline_guidance`                | `reminder` |

The tier decides how a gate renders and enforces: checks contribute one line naming what runs and
are recorded by the engine, and a `PASS` verdict walking past a recorded failure is refused by
gate id; reminders render full guidance, subject to `harnessCovers` and the token
budget below. See [Gates Guide § Verdicts and reminders](../guides/gates.md#verdicts-and-reminders)
for the enforcement side, and the generated
[`resources/gates/_index.md`](../../server/resources/gates/_index.md) for a `Tier` column per gate
so this never has to be derived by hand.

## `subject`

A free kebab-case tag (`^[a-z0-9]+(?:-[a-z0-9]+)*$`, e.g. `code-quality`, `security`) naming what
a gate's reminder is about. It is optional — a reminder with no `subject` names no coverable topic
and can never be suppressed.

`subject` exists for one downstream use: an installation's `gates.harnessCovers` list (below)
leaves out a reminder whose `subject` appears in it, on the theory that the installation's own
rules or hooks already cover that topic. The reminder is not applied at all: its text is not
shown, no verdict is asked for it and no review opens on it, even when a call names the gate.
Checks (`shell_verify` / `script_tool`) are never suppressed by `subject`, regardless of what it
names — a check states a runtime fact, not a reminder an installation could already be giving some
other way.

The generated gate index (`resources/gates/_index.md`) carries a `Subject` column so an operator
can copy the exact spelling into `harnessCovers` rather than guessing at it.

---

## Activation Rules

When does this gate apply automatically?

| Field               | Type             | Description                                                                                             |
| ------------------- | ---------------- | ------------------------------------------------------------------------------------------------------- |
| `prompt_categories` | `string[]`       | Auto-apply to prompts in these folders (e.g., `code`).                                                  |
| `explicit_request`  | `boolean`        | If `true`, only applies when user asks (e.g., `pr-review`).                                             |
| `framework_context` | `string[]`       | Applies only under these frameworks (e.g., `CAGEERF`); no framework in context means it does not apply. |
| `artifacts`         | `ArtifactKind[]` | When present, DECIDES activation alone — see below.                                                     |

### Example

```yaml
activation:
  prompt_categories: ["development", "api"]
  framework_context: ["ReACT"]
```

### Artifacts decide activation when present (ruling B13)

A gate declares the artifact it checks instead of guessing from the prompt category that
invoked it — a `code-quality` gate should attach because source changed, not because the prompt
happened to live under `development/`. `activation.artifacts` names the kinds this gate cares
about:

```yaml
activation:
  artifacts: ["source"]
```

When a gate names `artifacts`, that field decides ALONE: the gate attaches if the run declared
at least one of the named kinds, and `prompt_categories` is not consulted at all — even if the
block still carries one (a gate that names both is stating what it checks twice; the artifact
statement is the specific one and wins). `explicit_request` and, for framework gates,
`framework_context` are independent conditions and still apply alongside `artifacts`.

The kind vocabulary is fixed and lives in one place, `engine/gates/utils/artifact-kinds.ts`:
`source`, `test`, `docs`, `readme`, `plan`, `changelog`, `config`, `prompt`, `gate`, `pr-body`.
`pr-body` is declaration-only — no file path classifies to it, because a PR body is not a file on
disk. A prompt that manufactures one declares it explicitly (`produces: ["pr-body"]`); the kind
exists so that declaration has somewhere to point.

A run declares the artifacts it touches on the **prompt**, not the gate, with a top-level
`artifacts:` block:

```yaml
# prompt.yaml
artifacts:
  produces: ["plan"] # kinds this prompt always produces, whatever it is invoked with
  fromArgument: files # name of a declared argument carrying the paths this run touches
```

`artifacts` is authorable through `resource_manager` on `create` and `update`, and clearable with
`unset: ["artifacts"]` — which declares nothing, and is distinct from declaring some other kind.

`produces` and `fromArgument` union. `fromArgument` must name an argument the prompt actually
declares in its `arguments:` list — the prompt schema refuses to load one that names an
undeclared argument, catching the typo at authoring time instead of at a silent runtime miss.
At execution, the named argument's value is split into candidate paths and each one is
classified into a kind by the same path table `activation.artifacts` reads against; a prompt
declaring neither `produces` nor `fromArgument`, or whose argument carries no paths, simply
declares nothing — every artifact-scoped gate stays off for that run, since "declared nothing"
and "declared some other kind" must stay distinguishable.

In a chain, each step's paths are read from that step's own arguments. A gate they switch on is
shown on that step and grades that step only.

### No Activation Block

Omitting `activation` entirely is opt-in, not always-on: the gate never auto-attaches to any
prompt or chain step. It still activates where something names it directly — a prompt's
`gateConfiguration.include`, or a chain step's `inlineGateIds` — because both of those paths add
the gate id without consulting activation rules at all. To keep the old always-active behavior,
declare an explicit empty block instead of omitting the field:

```yaml
activation: {}
```

A gate with no `activation` block and no `include`/`inlineGateIds` reference anywhere in the
resource tree is unreachable. `npm run validate:prompts` fails on it with `ORPHAN <gate-id>`,
naming the gate that needs either an activation rule or an explicit reference.

---

## Pass Criteria & Retries

Each entry in `pass_criteria` selects a [criterion type](../guides/gates.md#criterion-types).
These determine the [tier](#tiers). Set `enforcementMode` separately to control failure behavior.

| Criterion `type`       | Evidence or instruction                                                |
| ---------------------- | ---------------------------------------------------------------------- |
| `inline_guidance`      | A checklist for self-assessment.                                       |
| `framework_compliance` | Declaration only. Framework section checks come from `phases.yaml`.    |
| `shell_verify`         | `shell_command` as an argument array. Exit code zero passes.           |
| `script_tool`          | A registered `script_tool_id` returning `{passed, reason?, details?}`. |
| `semantic_evaluation`  | A structured report against captured evidence and a review binding.    |

### Semantic evaluation

`semantic_evaluation` declares an `id`, `target`, `question`, `evidence_requirements`,
`result` domain (boolean, category, or anchored score), compatible `acceptance`, and optional
`allow_not_applicable` (default false). Authoring and loading use the same strict criterion
contract. A structured report must address the server-issued frozen review binding and its
actual captured target; a bare PASS or tool sibling does not satisfy this requirement.
Capture the step output before submitting the report. Stale or misaddressed bindings are refused.

A target `{kind: step_output}` uses the server capture. `{kind: artifact, id: opaque-reference}`
is a valid declaration, but the runtime captures no artifacts. The id does
not resolve a filesystem path. Unknown target kinds and malformed domains remain refused.
Report acceptance checks the declared contract and evidence; it does not establish model
accuracy, human approval, or execution by an external reviewer.

### Retry settings

```yaml
retry_config:
  max_attempts: 3
```

| Field               | Description                           |
| ------------------- | ------------------------------------- |
| `max_attempts`      | Positive integer for the retry limit. |
| `improvement_hints` | Request improvement hints on retry.   |
| `preserve_context`  | Keep context across retries.          |

### Reminders and checks

Put a self-assessment prompt in `guidance` or `guidanceFile`. For a minimum on one section,
use `guards.min_length` in the framework. For a custom check, use `shell_verify` with
`shell_stdin_source: agent_response` or a registered `script_tool`. See
[both examples](../guides/phase-guards.md#choose-what-to-count). A bare `min_length` field
inside `pass_criteria` has no evaluator and is refused.

---

## Harness coverage and the reminder budget

Two `gates` config keys (your `config.jsonc`/`config.json`, checked against `server/config.schema.json`) control how many reminders
reach the model and at what length, once [`subject`](#subject) has named what each reminder is
about:

| Key                         | Type       | Default | Description                                                                                                                                                                           |
| --------------------------- | ---------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gates.harnessCovers`       | `string[]` | `[]`    | Reminder subjects this installation's harness already covers (its own rules or hooks). A reminder on a listed `subject` is neither shown nor graded; checks are never suppressed.     |
| `gates.reminderTokenBudget` | `integer`  | `800`   | Estimated tokens of reminder guidance rendered per dispatch. Reminders over the budget render as one line each, in priority order; nothing is dropped. Checks are outside the budget. |

Copy exact subject spellings from the `Subject` column of
[`resources/gates/_index.md`](../../server/resources/gates/_index.md) into `harnessCovers` —
guessing at the spelling means a reminder that was meant to be suppressed keeps rendering.

**Estimator.** Each rendered reminder's size is estimated as `Math.ceil(chars / 4)` — a coarse
constant (`REMINDER_CHARS_PER_TOKEN`) on purpose, since the budget is a ceiling, not a
measurement.

**Degrade rule.** Reminders are ordered explicitly-requested first, then by severity descending
(`critical` > `high` > `medium` > `low`), then by the order they were supplied in. Once the next
reminder in that order would push the running token total past `reminderTokenBudget`, it and every
later reminder collapse to a single line — `- **Name** — description` — instead of full guidance.
Nothing is dropped: a reminder past the budget still appears, just degraded to its one-liner.

**Checks are never suppressed.** `harnessCovers` and `reminderTokenBudget` apply to reminders
only. A `check` (`shell_verify` / `script_tool`) always renders — one line naming the command or
tool it runs — regardless of `subject`, coverage, or budget, because it states what the engine is
about to measure, not guidance the model could self-assess instead.

---

## Executing a prompt's inline gate definitions

A prompt's own `gateConfiguration.inline_gate_definitions` block is displayed and analyzed rather
than executed, unless one more `gates` config key is turned on:

| Key                                  | Type      | Default | Description                                                                 |
| ------------------------------------ | --------- | ------- | --------------------------------------------------------------------------- |
| `gates.executeInlineGateDefinitions` | `boolean` | `false` | Execute a prompt's inline gate definitions instead of only displaying them. |

With the key `false`, a prompt's definitions are loaded, validated and listed by
`resource_manager` `inspect`, and none of them gates a run. With it `true`, every definition that
passes validation is registered as a gate and reviewed. Before turning it on,
check the prompts in your workspace for inline definitions you did not mean to enforce: the server
logs nothing about a well-formed definition while the key is `false`. The
`Dropped inline gate definition` warning is logged under either value and names a malformed
definition that never runs.

An inline definition is scoped to one prompt and accepts fewer fields than the standalone
`gate.yaml` schema this page documents — see
[Prompt YAML Schema § Inline Gate Definitions](prompt-yaml-schema.md#inline-gate-definitions).
