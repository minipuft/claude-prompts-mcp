# Chain Schema Reference

Configuration reference for `chainSteps` in `prompt.yaml`.

**One step vocabulary, three inputs.** A YAML `chainSteps[]` entry, a submitted Workflow IR
`nodes[]` entry, and a step of a `-->` symbolic chain all describe the same thing, and since Tier A
they are validated by ONE Zod schema — `workflowNodeSchema` in
`server/src/modules/workflow-ir/node-schema.ts`. `ChainStepSchema` is derived from it, so the table
below is the IR node table with two identity fields swapped in optionality, and a field added to
one input reaches all three. See [Workflow IR](workflow-ir.md).

## Why This Matters

| Problem               | Solution   | Result                                      |
| --------------------- | ---------- | ------------------------------------------- |
| **Passing an answer** | Automatic  | Use `{{input}}` only to choose its position |
| **Fragility**         | `retries`  | Auto-retry failed network calls             |
| **Complexity**        | Step Names | Clear debugging trace                       |

---

## Step Schema

A chain is a list of steps defined in `chainSteps`.

| Field                | Type      | Required | Description                                                                                                                                                                                                                                                                                   |
| -------------------- | --------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `promptId`           | `string`  | **Yes**  | The ID of the prompt to execute.                                                                                                                                                                                                                                                              |
| `stepName`           | `string`  | **Yes**  | Display name for logs and mapping references. Optional on an IR node, which has an explicit `id` instead.                                                                                                                                                                                     |
| `id`                 | `string`  | No       | Stable kebab-case node identity. Auto-minted from `stepName` when omitted; explicit ids must be unique within the chain. Required on an IR node.                                                                                                                                              |
| `args`               | `object`  | No       | Static arguments for this step. OVERRIDE the run's invocation arguments for this step only. See [Step args](#step-args).                                                                                                                                                                      |
| `inputMapping`       | `object`  | No       | Maps previous outputs to this step's arguments.                                                                                                                                                                                                                                               |
| `outputMapping`      | `object`  | No       | Publishes this step's output to later steps under each declared KEY, as `{{outputs.<key>}}`. See [Named outputs](#named-outputs).                                                                                                                                                             |
| `retries`            | `number`  | No       | Retry attempts on failure (default 0).                                                                                                                                                                                                                                                        |
| `subagentModel`      | `enum`    | No       | Model tier for delegation: `heavy`, `standard`, `fast`. Overrides prompt-level hint.                                                                                                                                                                                                          |
| `agentType`          | `string`  | No       | Which agent to spawn for this step. Overrides the prompt-level default.                                                                                                                                                                                                                       |
| `framework`          | `string`  | No       | Framework this step runs under, overriding the run-wide selection. An id the server cannot use falls back to the run-wide framework, and the reply names the step and the reason.                                                                                                             |
| `inlineGateCriteria` | `array`   | No       | RAW `::` gate tokens for this step — ids and free text mixed, resolved per step at review time. A sibling of `inlineGateIds`, not a spelling of it: `inlineGateIds` is already-resolved ids.                                                                                                  |
| `delegated`          | `boolean` | No       | Declared context isolation: this step runs in a sub-agent. What the `==>` operator sets on a symbolic chain, and the only way to ask for isolation in YAML without also naming a model tier.                                                                                                  |
| `await`              | `string`  | No       | `node` (the default: the run waits for this step) or `run` (the step is **detached**: its worker runs in a sub-agent while the run moves on, and its result reports later). `run` implies `delegated`. See [Detached steps](delegated-steps.md#detached-steps-await-run).                     |
| `inlineGateIds`      | `array`   | No       | Gate ids applied to this step. See [Inline gate ids](#inline-gate-ids).                                                                                                                                                                                                                       |
| `visibility`         | `object`  | No       | Per-step policy (`withhold`/`expose`) for which chain-run context items this step's render sees. See [Visibility](#visibility).                                                                                                                                                               |
| `delegation`         | `boolean` | No       | Marks this step for skills-sync export as a delegated skill. Read ONLY by the skills-sync exporter, never by the execution pipeline — so it is not part of the step vocabulary above. It is accepted in YAML and stripped before validation; it does not exist on an IR node or a `-->` step. |

## Chain-Level Fields

Declared beside `chainSteps`, not inside it. Both use the same shape a submitted Workflow IR uses.

| Field    | Type     | Required | Description                                                                                                                  |
| -------- | -------- | -------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `edges`  | `array`  | No       | `{ from, to }` dependency constraints between steps, addressed by node id. See [Edges](#edges).                              |
| `budget` | `object` | No       | Run-level budget: `maxNodes`, `maxFanOut`, `maxInsertions`, `declaredCostCeiling`, `pauseOnBlocking`. See [Budget](#budget). |

### Edges

An edge is a DEPENDENCY, never control flow: `{ from: a, to: b }` means `b` may not run before `a`.
The loader linearizes edges into `chainSteps` order at load time (Kahn's algorithm, ties broken by
declaration order), so a chain with no edges runs exactly as authored and everything downstream of
the loader sees a plain ordered list.

Endpoints are the ids `mintNodeIds` derives — an explicit step `id` when declared, otherwise a slug
of `stepName`. An endpoint naming no step, or a cycle, fails the prompt's load with the offending
id named.

`edges` is authorable through `resource_manager` on `create` and `update`, like `chain_steps`. The
same validation runs on the written file, so a step rewrite that orphans an edge is refused and
rolled back — send the corrected `edges` in the same call, or `unset: ["edges"]` to drop them all.
See [Chain edges](mcp-tools.md#chain-edges).

```yaml
chainSteps:
  - promptId: research
    stepName: Research
  - promptId: draft
    stepName: Draft
edges:
  - from: research
    to: draft
```

### Budget

Persisted YAML and a submitted [Workflow IR](workflow-ir.md#budget) use the same budget field
schema, but structural declarations have different readers:

| Field                 | Saved YAML chain                                                                                                      | Explicit Workflow IR submission                                       |
| --------------------- | --------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `maxNodes`            | Stored in YAML; dropped by loader normalization, so the declared node cap does not constrain the chain's execution    | Compared with the submission's expanded node count before compilation |
| `maxFanOut`           | Stored in YAML; dropped by loader normalization, so the declared fan-out cap does not constrain the chain's execution | Compared with outgoing edge counts before compilation                 |
| `maxInsertions`       | Carried into the run; narrows its adaptive insertion ceiling                                                          | Same runtime policy                                                   |
| `declaredCostCeiling` | Carried into the run as a recorded declaration; not enforced                                                          | Same recorded declaration                                             |
| `pauseOnBlocking`     | Carried into the run; controls blocking-unknown pauses                                                                | Same runtime policy                                                   |

`budget` is authorable through `resource_manager` on `create` and `update`, and clearable with
`unset: ["budget"]`. `workflowBudgetSchema` checks the declaration's shape and rejects unknown
keys or structural cap values above the server defaults. That field validation does not compare
a saved YAML chain's actual node count or fan-out against its declared `maxNodes`/`maxFanOut`.
`normalizeChainBudget` retains only `maxInsertions`, `declaredCostCeiling`, and `pauseOnBlocking`
for execution. Explicit IR submission performs the structural count checks before its compiler
drops those two fields.

`pauseOnBlocking` (default `false`) decides what a blocking unknown does to the run: `false` raises
a soft interrupt beside the inserted investigation step and keeps going, `true` HOLDS the run until
a `gate_action` verb clears it. Declaring it in YAML is what lets a template chain opt into
supervised behaviour — see
[Blocking-unknown interrupt](mcp-tools.md#blocking-unknown-interrupt).

```yaml
budget:
  maxInsertions: 1
  pauseOnBlocking: true
```

### Step args

`args` declared on a step are merged OVER the run's invocation arguments for that step only, so a
constant declared on the step beats whatever the caller passed. The previous step's answer arrives
as [`input`](#the-previous-answer-as-input) on its own, and `inputMapping` names any other.

```yaml
chainSteps:
  - promptId: review
    stepName: Review
    args:
      depth: exhaustive
```

### Subagent Model

Requests a capability tier for a delegated step. The client strategy determines how the hint
affects dispatch:

| Hint       | Claude Code model argument | Codex                             | Others         |
| ---------- | -------------------------- | --------------------------------- | -------------- |
| `heavy`    | opus                       | Advisory tier; inherit host model | Client decides |
| `standard` | sonnet                     | Advisory tier; inherit host model | Client decides |
| `fast`     | haiku                      | Advisory tier; inherit host model | Client decides |

**Hint priority**: the `chainSteps` entry's `subagentModel` > the step prompt's > the chain
prompt's > strategy default. The chain prompt's picks the model for steps that are handed off
some other way and delegates none of its own steps by itself. A chain run as a step of another
chain counts there as the step's prompt, so its model does delegate that step.

Claude Code mappings above describe emitted tool arguments; other clients use their own model
selection behavior.

#### Codex model selection

Codex handoffs inherit the host's current model by default. Declaring `heavy`, `standard`, or
`fast` adds advisory prose outside the invocation parameters, such as
`Capability tier: heavy (advisory only)`. The generated `spawn_agent` instructions omit a
`model` parameter for these hints and when no tier is declared.

The server has no static catalog of the host's callable models. If the client chooses an
override, it must use a model ID supported by its dispatch tool. The tier hint alone does not
select that ID. The [worker response format](delegated-steps.md#worker-response-format)
is independent of model selection.

**Declaring `subagentModel` marks the step delegated on ANY chain invocation**, not only after an
explicit `==>` operator. A plain `>>chain` call renders the same delegation CTA and handoff
envelope for a step carrying `subagentModel` as a command that spells `==>` before it — the
hint priority above is unchanged either way. `agentType` alone does not trigger this;
declaring it without `subagentModel` picks which agent a `==>`-delegated step uses without making
an otherwise-plain step delegated.

### Agent Type

`subagentModel` requests a capability tier; `agentType` picks _which_ agent it is. Set it
when a step needs a specific specialist rather than the host's general executor.

**Resolution priority**: the `chainSteps` entry's `agentType` > the step prompt's > the chain
prompt's > the host's default.
With neither declared, a Claude Code handoff names `general-purpose` (the `Task` tool requires a
`subagent_type`); Codex, Gemini, OpenCode and Cursor handoffs carry no `agent_type` parameter, so
the client's own default agent runs the brief.

Agent names are host-defined — whatever the client exposes (`Explore`, `general-purpose`, an
agent from `~/.claude/agents/`, or a plugin agent written as `plugin:agent`) — and pass through
exactly as written. The server does not validate the name against the host's registry, because it
cannot see one: an unknown agent surfaces as an error from the client, naming the agent it could
not find. The plugin ships no agent of its own: the EXECUTION BRIEF a delegated step renders is
self-contained, so any executor can run it.

### Inline Gate Ids

Gate ids applied to this step alone, in addition to whatever the run already accumulated. They
enter gate resolution at the `inline-operator` rank — the same rank a `::` operator typed in the
command uses — so a step-level binding is not outranked by a caller-supplied gate.

```yaml
chainSteps:
  - promptId: implement
    stepName: Implement
    inlineGateIds:
      - code-quality
```

Gate accumulation is cumulative: step N inherits the gates accumulated by steps 1..N-1, so a gate
bound to an early step continues to apply to later ones.

An id naming no registered gate is not rejected, and produces no guidance text. That matches every
other gate source — an unknown id supplied through the `gates` parameter behaves the same way —
rather than making gate resolution mean different things depending on where an id came from. Use
`resource_manager` gate `list` to check an id before binding it.

### Visibility

Controls which chain-run context items are withheld from or exposed to a step's render, consumed
by `decideVisibility` at the operator render and delegation-envelope chokepoints. An item may
appear in `withhold` or `expose`; the schema does not reject the same item in both — `expose` is
only meaningful against a prior step's `withhold`.

| Item                   | Meaning                                  |
| ---------------------- | ---------------------------------------- |
| `previous_step_output` | The immediately preceding step's result. |
| `chain_history`        | Accumulated history of prior steps.      |
| `unknowns_ledger`      | The run's declared-unknowns ledger.      |

```yaml
chainSteps:
  - promptId: draft_step
    stepName: Draft
    visibility:
      withhold: [chain_history]
```

### Example

```yaml
chainSteps:
  - promptId: fetch_data
    stepName: "Fetch (1/2)"
    retries: 2
    subagentModel: fast # request the fast capability tier

  - promptId: summarize_data
    stepName: "Summarize (2/2)"
    subagentModel: heavy # request the heavy capability tier
    agentType: code-reviewer # a specific host agent instead of the default
    inputMapping:
      content: steps.Fetch (1/2).result
```

---

## Input Mapping

How to pass data between steps.

### The previous answer as `input`

No mapping is needed to pass an answer to the next step. Each step after the first receives the last
available answer as `input`, and `{{input}}` in its template places it. `args.input`, blank
included, or a mapping to `input` replaces it for that step.
[The automatic input](chain-runs.md#the-automatic-input) covers skipped, unreported and withheld
answers.

```yaml
chainSteps:
  - promptId: release_note # a prompt you make
    stepName: Note
  - promptId: announcement # receives the note without a mapping
    stepName: Post
```

**Syntax**: `target_arg: source_path`

### Source Paths

| Source              | Syntax                    | Example                 |
| ------------------- | ------------------------- | ----------------------- |
| **Step Result**     | `steps.{StepName}.result` | `steps.Analysis.result` |
| **Initial Args**    | `chain_args.{ArgName}`    | `chain_args.topic`      |
| **Previous Result** | `previous_step_output`    | `previous_step_output`  |
| **Numbered Result** | `step{N}_result`          | `step1_result`          |
| **Named Output**    | `outputs.{name}`          | `outputs.findings`      |

`{StepName}` is an earlier step's `stepName` (its `id` works too), written as is, spaces included.
`step1_result` is the first step's answer. A bare name such as `topic` renames one of the chain
prompt's own arguments.

A source is never a literal value. To fix a value for one step, use `args`:

```yaml
- promptId: audit
  stepName: Audit
  args:
    type: resume
```

A bare name may also be one of the step prompt's own arguments that declares a default, or a run
value such as `chain_id` or `total_steps`.

Saving a chain through `resource_manager` is refused when a source can never be read, a
`chain_args` name the chain does not declare included, and the reply says what to write. A chain already on disk still loads; the step that was to receive the value
carries a `[CONTEXT MISSING]` line naming it. A `chain_args` source gives that line only when the step
is left with no value and no default of its own. Free text typed after a command is not
`chain_args.input`: name an argument the chain declares.

A template that prints a whole object, such as `{{step_results}}`, shows it as JSON.

A step that has not answered yet, such as a detached step that has not reported, reads as a
`[CONTEXT PENDING]` line.

### Which Value Wins

A later step's arguments come from, in this order:

1. what the step itself sets: `args` or `inputMapping` in a saved chain, or a value named on its
   segment of a typed line, blank included. A mapping that delivers a value wins over `args`;
2. the run's value: the chain prompt's arguments, or the first step's on a `-->` line. A value
   that step takes from its environment counts, and so does a blank typed there (`topic:""`);
3. the step prompt's own default.

`input` after the first step skips 2 and 3: when the step sets nothing, it is the
[previous answer](#the-previous-answer-as-input), ahead of the step prompt's default.

On a typed line the first prompt's default also fills a later argument that has no default of its
own. Where the later argument has a default, a run value that its type, pattern or length rule
refuses is not taken. A number or a yes/no sent on to a text argument is written out as text; a list
or an object is not sent to a text argument.

In a saved chain, a `chain_args` mapping whose argument nobody typed leaves the step's own value.
A mapping beats a run value of the same name. A declared chain argument nobody typed otherwise reaches a step as a blank, in place of the step
prompt's default. A saved chain does not check a run value against the step prompt's rules.

### Chains written before automatic input

A later step no longer takes the run's `input` by name. Where one relies on it, map it back:

```yaml
- promptId: audit
  stepName: Audit
  inputMapping:
    input: chain_args.input # the chain prompt declares `input`
```

On a `-->` line, read `{{original_args.input}}` in the template or type the value on that segment.
A later template that read the step's argument object through `{{input}}`, such as
`{{input.topic}}`, now reads the previous answer. Use `{{topic}}` for the topic.

In templates, [use `{{input}}`](template-syntax.md#input-in-a-chain) for the value the step
receives. If the step overrides `input`, `{{previous_step_output}}` now follows that override.
To read the preceding answer separately, keep `previous_step_output` as a mapping source,
for example `inputMapping: { note: previous_step_output }`, and use `{{note}}` in the template.

Start a new run to use automatic input. A run saved by an older server can already contain a
blank or default value for the step, which the new server treats as a supplied input.

### Example Mapping

```yaml
inputMapping:
  # 'context' arg gets value from 'Research' step
  context: steps.Research.result

  # 'format' arg gets value from initial chain call
  format: chain_args.requested_format
```

## Named Outputs

`outputMapping` publishes a completed step's output to later steps under author-chosen names.
Every name lands in one reserved context object, `outputs`, and is read as `{{outputs.<name>}}`:

```yaml
chainSteps:
  - promptId: analyze
    stepName: Analysis
    outputMapping:
      findings: output # later steps read {{outputs.findings}}
```

**The declared VALUE is not read.** Each key receives the step's _whole_ output, so
`{ findings: output, verdict: output }` publishes the same text twice under two names. Nothing in
the runtime inspects the value. Write the key you want to read and treat the value as
documentation.

**Namespaced, not flat.** A named output is a chain-history value under an author-chosen name, so
it is withheld exactly when the positional history surface is — see
[Visibility](#visibility) and the `chain_history` item. Publishing these names flat (as
`{{findings}}`) made them indistinguishable from an ordinary argument, so a step withholding
`chain_history` still received them. There is no dual read: `{{findings}}` is not published, and a
template written against the bare name renders empty.

`inputMapping` is unaffected and stays flat — it renames values into the step's own context,
whereas `outputMapping` publishes chain-wide.

---

## See Also

- **[Chains: Lifecycle & Concepts](../concepts/chains-lifecycle.md)** — how a chain executes, step
  identity, adaptive mutation, visibility policy, delegation
- **[Workflow IR Reference](./workflow-ir.md)** — submit a structured, node-addressed multi-step
  run via `prompt_engine`'s `workflow` parameter instead of a `chainSteps` YAML block or a command
  string; the same node fields documented above (`id`, `visibility`, `subagentModel`, `agentType`,
  `inputMapping`, `outputMapping`, `inlineGateIds`) as an authoring-time IR
- **[MCP Tools Reference](./mcp-tools.md)** — `prompt_engine` chain parameters, workflow submission
