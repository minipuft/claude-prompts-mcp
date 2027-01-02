# Prompt YAML Schema

The definitive reference for `prompt.yaml` configuration fields.

## Why This Matters

| Problem             | Solution        | Result                         |
| ------------------- | --------------- | ------------------------------ |
| **Guesswork**       | Strict Schema   | Errors caught at load time     |
| **Silent Failures** | Type Validation | Bad inputs fail fast           |
| **Hidden Features** | Explicit Config | Full control over MCP behavior |

---

## Id Conventions

**Ids that appear in the `>>` / `-->` command grammar are `snake_case`. Every other id is
`kebab-case`.**

| Id                          | Convention                                                             | Example                      |
| --------------------------- | ---------------------------------------------------------------------- | ---------------------------- |
| prompt `id`                 | `snake_case`                                                           | `code_review`                |
| nested chain-step directory | `snake_case` — it is a prompt-id segment, addressed as `>>parent/step` | `deep_analysis/initial_scan` |
| category directory          | `kebab-case`                                                           | `knowledge-capture`          |
| gate id                     | `kebab-case`                                                           | `information-placement`      |
| `chainSteps[].id` (node id) | `kebab-case` — a node id, not a prompt id                              | `jd-analysis`                |

The split is not stylistic. Chains are tokenized by splitting on `-->`, `==>`, `+` and `?`, so a
hyphen inside a prompt id makes `>>a-->b` ambiguous between the prompt `a-->b` and the prompt `a`
chained to `b`. Prompt ids therefore avoid hyphens; a kebab spelling is accepted as an **alias**
and folded to the canonical underscore form, which is why `my-prompt` and `my_prompt` cannot both
exist. No other id enters that grammar, so kebab is free everywhere else.

The two things most easily confused sit inside one chain step: the **directory** is snake because
it names a prompt, while the step's `id:` field is kebab because it names a graph node.

`npm run validate:prompts` enforces this and takes `--root`, so it can check a personal library
outside the repository. `server/src/shared/utils/resource-ids.ts` owns the patterns and the
rationale; the validator reads them rather than restating them.

## Root Fields

Top-level properties for `prompt.yaml`.

| Field                     | Type       | Required | Description                                                       |
| ------------------------- | ---------- | -------- | ----------------------------------------------------------------- |
| `id`                      | `string`   | **Yes**  | Unique identifier (e.g., `code_review`). Used in `>>id`.          |
| `name`                    | `string`   | **Yes**  | Human-readable name for MCP clients.                              |
| `description`             | `string`   | No       | Tooltip description shown in clients.                             |
| `userMessageTemplate`     | `string`   | No\*     | Inline content. _One of `...Template` or `...File` required._     |
| `userMessageTemplateFile` | `string`   | No\*     | Path to external `.md` file.                                      |
| `systemMessageFile`       | `string`   | No       | Path to system prompt file.                                       |
| `registerWithMcp`         | `boolean`  | No       | Show in client lists? Default `true`.                             |
| `tools`                   | `string[]` | No       | Script tools to attach (auto-trigger).                            |
| `gateConfiguration`       | `object`   | No       | Quality gate settings.                                            |
| `injection`               | `object`   | No       | Per-prompt injection control. See [Injection](#injection).        |
| `subagentModel`           | `enum`     | No       | As a chain step: delegate it, to `heavy`, `standard` or `fast`.   |
| `agentType`               | `string`   | No       | As a delegated step: which agent. The step may override it.       |
| `chainSteps`              | `object[]` | No       | Multi-step chain definition. See [Chain Schema](chain-schema.md). |

### Example

```yaml
id: analyze_data
name: Data Analysis
description: Analyzes CSV data using Python
userMessageTemplateFile: user-message.md
registerWithMcp: true
tools: [csv_validator]
subagentModel: fast # as a chain step, runs in a sub-agent on a lightweight model
agentType: Explore # ...and in this agent, unless the step says otherwise
```

---

## Arguments Schema

Defines inputs passed to the prompt (`>>prompt arg='value'`).

| Field          | Type      | Default  | Description                                       |
| -------------- | --------- | -------- | ------------------------------------------------- |
| `name`         | `string`  | —        | Argument name (used in template `{{name}}`).      |
| `type`         | `string`  | `string` | `string`, `number`, `boolean`, `array`, `object`. |
| `required`     | `boolean` | `false`  | If true, execution fails if missing.              |
| `defaultValue` | `any`     | —        | Used if argument is missing.                      |
| `description`  | `string`  | —        | shown in MCP client UI.                           |
| `validation`   | `object`  | —        | Validation rules.                                 |

### Validation Rules

| Rule        | Type     | Description                                 |
| ----------- | -------- | ------------------------------------------- |
| `minLength` | `number` | Minimum string length.                      |
| `maxLength` | `number` | Maximum string length.                      |
| `pattern`   | `string` | Regex pattern to match (e.g., `^https://`). |

### Example

```yaml
arguments:
  - name: url
    type: string
    required: true
    validation:
      pattern: "^https://"
  - name: retries
    type: number
    defaultValue: 3
```

### An argument named `input`

In a chain, steps after the first don't need this argument: the last answer reaches them anyway.
Declare it when the prompt should also work on its own or as the first step. For `announcement`, the
prompt you make in [Chains](../concepts/chains-lifecycle.md):

```yaml
arguments:
  - name: input
    type: string
    description: The release note to announce
```

`>>announcement input:'Search results now load 50 at a time.'` then fills `{{input}}` in its
template. Without the declaration, `{{input}}` is empty there and the text you typed is dropped with
no warning. See [`{{input}}` in a chain](template-syntax.md#input-in-a-chain).

---

## Gate Configuration

Control which quality gates apply to this prompt.

| Field                     | Type       | Description                             |
| ------------------------- | ---------- | --------------------------------------- |
| `include`                 | `string[]` | Canonical gate IDs to enforce.          |
| `exclude`                 | `string[]` | Auto-assigned gates to ignore.          |
| `framework_gates`         | `boolean`  | Enable framework gates? Default `true`. |
| `inline_gate_definitions` | `object[]` | Custom gate rules for this prompt.      |

### Example

```yaml
gateConfiguration:
  include: ["technical-accuracy"]
  exclude: ["creative-writing"]
  framework_gates: false
```

`framework_gates: false` also withholds the framework's required sections: the prompt is still
shown the framework's guidance, but it is never told to emit the section headers and its answer is
not graded for them.

Neither `exclude` nor `framework_gates: false` removes a gate the caller names in the
`prompt_engine` `gates` list.

On a chain prompt, `include` and `exclude` decide the chain's own gates, not its steps': every
step, whether planned or added by a `remainder`, resolves its gates from its own prompt's
`gateConfiguration`. The chain's own gates (what its `include` names and its category activates,
less its `exclude`) are reviewed once, on the run's final step, beside that step's own gates
([Chains Lifecycle](../concepts/chains-lifecycle.md)).

### Inline Gate Definitions

A prompt may define a gate inline rather than referencing a registered one. This is narrower than a
standalone [`gate.yaml`](gate-configuration.md) — it is scoped to this prompt and registered per
execution.

| Field           | Type                                          | Required | Survives normalization         |
| --------------- | --------------------------------------------- | -------- | ------------------------------ |
| `name`          | `string`                                      | **Yes**  | Yes                            |
| `type`          | `validation` \| `guidance`                    | **Yes**  | Yes                            |
| `scope`         | `execution` \| `session` \| `chain` \| `step` | **Yes**  | Yes                            |
| `description`   | `string`                                      | **Yes**  | Yes                            |
| `guidance`      | `string`                                      | **Yes**  | Yes                            |
| `id`            | `string`                                      | No       | Yes — omit and one is assigned |
| `pass_criteria` | `any[]`                                       | No       | Yes — defaults to `[]`         |
| `expires_at`    | `number`                                      | No       | Yes                            |
| `source`        | `manual` \| `automatic` \| `analysis`         | No       | Yes — defaults to `manual`     |
| `context`       | `object`                                      | No       | Yes                            |

**All five required fields must be present and correctly typed, or the definition is dropped.** A
dropped definition does not fail the load — the prompt still loads without that gate — and the
loader logs a warning naming the prompt, the gate, and every offending field. Any field not in the
table above is discarded silently; it is not part of the contract.

`resource_manager` refuses to write such a definition: `validate`, `create`, `update` and an update
`preview` answer with an error naming the definition and each missing or mistyped field, and
nothing is written. A prompt already on disk with a dropped definition can still be edited; only a
write that introduces one is refused.

```yaml
gateConfiguration:
  inline_gate_definitions:
    - id: section-contract
      name: Section Contract
      type: validation
      scope: execution
      description: Every declared section is present
      guidance: Check the output against each section the prompt declares.
      pass_criteria:
        - All declared sections present
```

#### Execution status

Whether inline definitions run is decided by one config key,
[`gates.executeInlineGateDefinitions`](gate-configuration.md#executing-a-prompts-inline-gate-definitions),
which defaults to `false`:

- **`false` (the default):** definitions are loaded, validated and listed by `resource_manager`
  `inspect`, but none is registered as a gate and no step is reviewed against one. Nothing is
  logged for a well-formed definition.
- **`true`:** every definition that passes validation is registered and reviewed as described
  below.

The `Dropped inline gate definition` warning described above is logged under either value. It
names a definition the loader discarded, which never runs whatever the key says.

When they do execute:

- The definition contributes its ID at **rank 60 (`prompt-config`)** — the prompt author's tier. It
  does not outrank a gate supplied by whoever invoked the prompt, and a prompt-level `exclude`
  removes it.
- If the ID matches an already-registered gate, the ID stays a **single entry** and the body is
  resolved field by field: **a declared field replaces, an omitted field inherits.** Arrays
  (`pass_criteria`) replace the whole array rather than appending, and objects (`context`,
  `retry_config`) replace wholesale rather than merging key by key — so a narrowed criteria list
  stays narrowed, and a `retry_config` is never a blend neither source authored.
- A **chain** prompt's definitions register for the steps that name them in `inlineGateIds`, by
  `name` or `id` — the bundled `research_chain` names `Source Citations` on step 2 — and such a step
  reviews the definition exactly as it would a registered gate it names: from that step on, as the
  chain's gates accumulate. A definition with no `id` registers under the slug of its name
  (`source-citations`). This holds whether the chain runs bare, as a workflow or arrow-chain segment,
  or as a remainder. A step prompt's own definitions contribute at rank 60 as above.
- A step prompt's definition with no `id` registers under the slug of its name too, so a run holds
  one gate per definition: a resume, and every step that runs the same prompt, reuse the gate the
  run already holds. Two definitions of one prompt that share a name become `<slug>` and
  `<slug>-2`.
- A definition may not take a **canonical gate's id**, declared or as the slug of its name: `id:
content-structure`, or `name: Content Structure` with no `id`, is refused with a logged warning
  naming the id, and the canonical gate keeps its own criteria. Registered, it would have replaced
  that gate's criteria for every run on the server while it lived. Give the definition another id
  or name. `resource_manager` `validate`, `create` and `update` (and a `preview` of an update)
  refuse such a definition before anything is written, naming the id in `errors`; the logged
  refusal remains for a prompt file written by other means.
- A `scope: chain` definition belongs to the run it registers in, from the call that starts the
  run: the run files it under its own chain id, its chain-scoped gate summary lists it, and it is
  released when that run ends — never with another run's.

## Injection

Control what guidance is injected when this prompt runs. Resolved between step and chain config —
this prompt's declaration outranks the chain and category it runs inside. See
[Injection Control](../guides/injection-control.md) for the full hierarchy.

Each of the three injection types accepts the same three fields:

| Field       | Type      | Description                                                  |
| ----------- | --------- | ------------------------------------------------------------ |
| `enabled`   | `boolean` | Inject this type for this prompt? Omitted means inherit.     |
| `frequency` | `object`  | `{ mode: every \| first-only \| never, interval?: number }`. |
| `target`    | `enum`    | `steps`, `gates`, or `both`.                                 |

Injection types: `system-prompt` (framework), `gate-guidance` (gate criteria),
`style-guidance` (response formatting).

### Fields that survive normalization

Only `enabled`, `frequency`, and `target` are read. Two consequences worth knowing:

- **Unknown fields are rejected at load time**, not silently ignored — a typo fails validation
  instead of producing a rule that never fires.
- **`conditions` is not available here**, unlike category/chain/step configs. Every condition case
  (`chain-position`, `step-number`, `previous-step-result`) describes a position within a chain
  rather than a property of a prompt, so a prompt declaring one would declare a field nothing could
  act on.

A rule declaring no fields normalizes away entirely, so an empty block cannot shadow the tiers
below it.

### Example

```yaml
injection:
  system-prompt:
    enabled: false # no framework for this prompt, under any active framework
  style-guidance:
    frequency:
      mode: first-only
    target: steps
```

**`system-prompt.enabled: false` also withholds framework-scoring gates.** Scoring adherence to a
framework that was never injected is incoherent, so the gates go with the injection
([ADR 0001](../adr/0001-gate-resolution-precedence.md)). Gates unrelated to framework are
unaffected, and `%judge` overrides the opt-out because judge selection requires the framework.
