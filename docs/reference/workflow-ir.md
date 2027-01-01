# Workflow IR Reference

Schema reference for a planner-submitted workflow: a node-addressed description of a multi-step
run that the server validates and compiles into an ordinary chain run.

## Why This Matters

| Problem                                                            | Solution                   | Result                                              |
| ------------------------------------------------------------------ | -------------------------- | --------------------------------------------------- |
| **String grammar** — `>>a --> >>b` cannot express per-step fields  | Structured `nodes[]`       | Visibility, gates, delegation, mappings per step    |
| **Positional addressing** — "step 3" moves when a step is inserted | Stable kebab-case node ids | Gates and skips keep addressing the right step      |
| **Unbounded submissions**                                          | Structural caps, enforced  | A malformed or oversized workflow is refused, typed |

An accepted IR runs through the same machinery a YAML chain does. There is **no IR-specific
execution path**: `chain_runs` and `chain_run_nodes` rows are structurally identical to a YAML
chain's, and the same writers populate terminal telemetry.

---

## Top-Level Shape

| Field     | Type     | Required | Description                                                           |
| --------- | -------- | -------- | --------------------------------------------------------------------- |
| `version` | `number` | **Yes**  | Literal `1`.                                                          |
| `nodes`   | `array`  | **Yes**  | The steps, in declaration order. At least one, at most 32.            |
| `edges`   | `array`  | No       | Dependency assertions. See [Edges and ordering](#edges-and-ordering). |
| `gates`   | `array`  | No       | Run-level gate bindings, reusing the `prompt_engine` gate union.      |
| `budget`  | `object` | No       | Declared budget. See [Budget](#budget).                               |

Unknown keys are rejected, at both the top level and inside a node. A key the schema does not
declare cannot take effect, and silently stripping it is how a typo (`framwork: ReACT`) becomes a
run under the wrong framework with no signal.

## Node Schema

Every field mirrors a `chainSteps` field the runtime consumes — see
[Chain Schema Reference](chain-schema.md) for the semantics each one carries.

The mirroring is not a convention anyone maintains by hand. `workflowNodeSchema`
(`server/src/modules/workflow-ir/node-schema.ts`) is the ONE Zod source for a step, and
`ChainStepSchema` is derived from it, so a field added here reaches YAML automatically. The two
schemas differ only in the optionality of `id` and `stepName`, and
`tests/unit/workflow-ir/chain-node-parity.test.ts` fails on any other divergence. A YAML chain is
therefore a **stored** IR: it may also declare chain-level `edges` and `budget` using the shapes
below, which is what lets an IR-declared knob apply to a template chain.

| Field                | Type      | Required | Description                                                                                                                                       |
| -------------------- | --------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                 | `string`  | **Yes**  | Stable kebab-case identity, unique in the workflow. Edges and gates address it.                                                                   |
| `promptId`           | `string`  | **Yes**  | Prompt this node executes. Must be registered.                                                                                                    |
| `stepName`           | `string`  | No       | Display name. Defaults to `promptId`.                                                                                                             |
| `args`               | `object`  | No       | Supply required arguments. After the first node in execution order, [input](chain-runs.md#the-automatic-input) can come from the previous answer. |
| `inputMapping`       | `object`  | No       | Maps upstream outputs into this node's arguments.                                                                                                 |
| `outputMapping`      | `object`  | No       | Publishes this node's output as `{{outputs.<key>}}`.                                                                                              |
| `visibility`         | `object`  | No       | `withhold` / `expose` over `previous_step_output`, `chain_history`, `unknowns_ledger`.                                                            |
| `subagentModel`      | `enum`    | No       | `heavy`, `standard`, `fast`.                                                                                                                      |
| `agentType`          | `string`  | No       | Which agent to spawn for this node.                                                                                                               |
| `framework`          | `string`  | No       | Framework for this node, overriding the run-wide selection.                                                                                       |
| `retries`            | `number`  | No       | Retry attempts on failure.                                                                                                                        |
| `inlineGateIds`      | `array`   | No       | Gate ids applied to this node, at the `inline-operator` rank.                                                                                     |
| `inlineGateCriteria` | `array`   | No       | RAW `::` gate tokens for this node, ids and free text mixed, resolved per step at stage 11.                                                       |
| `delegated`          | `boolean` | No       | Declared context isolation — this node runs in a sub-agent. The `==>` operator's field.                                                           |
| `await`              | `string`  | No       | `node` (default, the run waits) or `run` (detached — the run moves on; implies delegated).                                                        |

`inlineGateCriteria` and `inlineGateIds` are **siblings, not spellings of one another**.
`inlineGateIds` carries already-resolved gate ids; `inlineGateCriteria` carries the unresolved
tokens a `>>a :: code-quality` command writes, which nothing can partition into "registered id"
and "free-text criterion" until the gate registry is in hand. `InlineGateProcessor` does that per
step, which is why the tokens are a node field rather than a run-level `gates[]` entry: the
run-level channel resolves at a point where a per-step binding cannot survive.

`delegated` is a DECLARATION, and `subagentModel` is a different question. `delegated: true` asks
for context isolation; `subagentModel` names a model tier. A step may want either without the
other, so the operator that means isolation (`==>`) lands here rather than being spelled as a
model hint. Declaring `subagentModel` still marks a step delegated — see
[Chain Schema](chain-schema.md#subagent-model) — but the reverse is not true.

`delegation` is deliberately absent. Its only reader is the skills-sync exporter, which reads
prompt YAML directly, so an IR node carrying it would be a field with no reader on this path.

`id` is required here, unlike `chainSteps.id`, which is optional: a YAML step has a `stepName` to
slug an id from, and a submitted node has no such fallback that edges could address.

### A node naming a chain prompt

A node whose prompt declares steps is **expanded in place** at validation into those steps, with
ids `<node>-<step>` (`x-a`, `x-b`, …). A chain prompt means one thing in every source: without the
expansion the node ran as one step rendering the chain prompt's own template, with none of its
steps and none of their gates, while a bare `>>chain` ran the steps.

- The node's `args` are the run arguments of every expanded step; its gates (`inlineGateIds`,
  `inlineGateCriteria`) are added to each step's own; its `delegated`, `subagentModel`,
  `agentType`, `framework`, `retries`, `await` and `visibility` override each step's. The node is
  the caller's statement about the whole segment.
- `inputMapping` lands on the first expanded step and `outputMapping` on the last.
- Edges into the node re-attach to its first step, edges out of it to its last; the expanded steps
  run in the prompt's declared order.
- A gate whose `target_step_id` names the node addresses its **last** step: the node's id means
  "when this node is done". An expanded id (`x-b`) is not a declared id and is refused
  `gate-target-missing`.
- The node cap counts expanded steps (see [Budget](#budget)).

---

## Edges and Ordering

An edge is a **dependency assertion**, not control flow:

```json
{ "from": "gather", "to": "synthesize" }
```

means `synthesize` may not run before `gather`. There is no branching runtime — a run is a total
order of nodes, and no step type carries a condition, a `next`, or a `goto`. Edges therefore
compile to an order and nothing downstream ever sees an edge.

### The linearization rule

> Kahn's algorithm over the dependency edges, where the ready set is drained in **declaration
> order** — at every step the runnable node that appears earliest in `nodes[]` is emitted next.
> Declaration order is a total order on the nodes, so the tiebreak is total, so the algorithm is a
> function: one IR has exactly one linearization. Two nodes can never "tie".

Three consequences worth relying on:

- **With no edges, the order is `nodes[]` unchanged.** A client that wants a specific order writes
  it. Edges are for expressing a constraint you want checked, not for expressing an order.
- **Reordering happens only where an edge demands it.** A node with no incoming edge keeps its
  declared place relative to everything it has no path from.
- **The result does not depend on the order of the `edges` array.** The tiebreak reads `nodes[]`,
  never the edge list.

There is no "ambiguous order" rejection, because under a total tiebreak there is no ambiguous
case. The only ordering failure is a cycle.

### Worked example

```json
{
  "version": 1,
  "nodes": [
    {
      "id": "gather",
      "promptId": "research_docs",
      "args": { "topic": "sqlite wal" }
    },
    {
      "id": "review",
      "promptId": "code_review",
      "inlineGateIds": ["code-quality"]
    },
    {
      "id": "synthesize",
      "promptId": "research_synthesis",
      "visibility": { "withhold": ["chain_history"] }
    }
  ],
  "edges": [
    { "from": "gather", "to": "synthesize" },
    { "from": "review", "to": "synthesize" }
  ],
  "gates": [{ "id": "test-coverage", "target_step_id": "review" }],
  "budget": { "maxNodes": 8, "declaredCostCeiling": 40000 }
}
```

Linearizes to `gather, review, synthesize`. `gather` and `review` are both runnable at the start,
and `gather` is declared first, so it goes first. Reversing the two edges changes nothing.

---

## Budget

The table describes an explicit `prompt_engine(workflow:...)` submission. A saved YAML chain
accepts the same declaration schema, but its loader drops `maxNodes` and `maxFanOut` without
checking the chain's counts against those declared limits. See
[saved-chain budget semantics](chain-schema.md#budget).

| Field                 | Posture      | Default | Behavior                                                                     |
| --------------------- | ------------ | ------- | ---------------------------------------------------------------------------- |
| `maxNodes`            | **Enforced** | 32      | Node count, chain prompts counted as their steps, above the cap is rejected. |
| `maxFanOut`           | **Enforced** | 8       | Outgoing edges from one node above the effective cap is rejected.            |
| `maxInsertions`       | **Enforced** | 3       | Narrows the adaptive-mutation insertion ceiling for the run.                 |
| `declaredCostCeiling` | Recorded     | —       | Recorded on the run. Never enforced, never compared.                         |
| `pauseOnBlocking`     | **Enforced** | `false` | Hard-pauses the run when a blocking unknown lands. See below.                |

`pauseOnBlocking` is the supervised-run dial. With it `false` (the default), a blocking unknown
raises a **soft interrupt**: the investigation step is inserted, the response carries the
interrupt beside it, and the run continues when you answer that step. With it `true` the run
**holds** on a synthetic gate review and issues no step at all until you clear it with a
`gate_action` verb. Template chains get the default, and a YAML chain may declare it in its own
chain-level `budget:` — see [Blocking-unknown interrupt](mcp-tools.md#blocking-unknown-interrupt).

It is read back off the run's stored blueprint on every later step, like `maxInsertions`: each
step is its own call, so a knob declared once has to outlive the call that declared it.

A declared cap may only **narrow** the server default. Asking for a wider one is rejected, not
silently clamped — a clamped run is a run you did not author. The rejection happens at the `workflow`
parameter's Zod schema (`.max(DEFAULT_WORKFLOW_CAPS.*)`), before the validator ever runs, so it
surfaces as a schema validation error (e.g. `Too big: expected number to be <=32`) rather than a
`cap-exceeded` rejection — no real submission can reach the validator with a wider cap to reject
(MEASURED 2026-08-17).

`declaredCostCeiling` is denominated in tokens the server never observes: the client meters those.
Enforcing it would mean enforcing against a server-side estimate, which is a number precise enough
to be trusted and wrong often enough to be harmful. It is recorded so a run's declared intent is
auditable beside its measured telemetry, and nothing routes on it.

**Fields retained after submission.** `maxInsertions`, `declaredCostCeiling`, and
`pauseOnBlocking` are carried on the run's stored blueprint, which survives a restart and a cold
load from rows. `maxNodes` and `maxFanOut` are checked against the submitted structure before
compilation and are then dropped; later steps do not read them. YAML normalization retains the
same three runtime fields, but does not perform those submission-specific structural comparisons.
`maxInsertions` and `pauseOnBlocking` are read on later calls; `declaredCostCeiling` remains a
recorded declaration.

`maxInsertions: 0` is a real value and is not the same as omitting the field: `0` opts the run out
of adaptive insertion entirely, while omission means "server default".

---

## Submitting a Workflow

A workflow is submitted through the `workflow` parameter of `prompt_engine`. There is no separate
tool and no `workflow` resource type — an accepted workflow becomes an ordinary chain run, and a
durable workflow is authored as a chain resource through `resource_manager` instead.

```bash
prompt_engine(workflow:{
  version: 1,
  nodes: [
    { id: "research", promptId: "research_docs", args: { topic: "caching" } },
    { id: "draft",    promptId: "write_summary", visibility: { withhold: ["chain_history"] } }
  ],
  edges: [{ from: "research", to: "draft" }]
})
```

The run then resumes exactly like any other chain — `prompt_engine(chain_id:"…", user_response:"…")`.
The workflow is submitted once, on the first call.

### Extending or replacing a running plan

A run's remaining nodes are not frozen. When a blocking unknown invalidates the plan's shape, the
`remainder` parameter replaces or extends everything strictly after the current node, in the same
node vocabulary:

```bash
prompt_engine(chain_id:"chain-draft#4", remainder:{
  mode: "replace",
  nodes: [
    { id: "confirm-ttl", promptId: "investigate_unknown" },
    { id: "redraft",     promptId: "write_summary", args: { brief: "…" } }
  ]
})
```

`mode:"append"` keeps the existing remainder and adds after it; `mode:"replace"` discards every
node strictly after the current one. The current node is never touched by either — it has already
been shown to you and cannot be un-shown.

**The string spelling of an append is a leading `-->` command.**
`prompt_engine(chain_id:"…", command:"--> >>write_summary")` is the same append, parsed to the
same structure and taking the same path — same admissibility, same validation, same caps, same
recorded provenance. It is the only command form that may be sent together with `chain_id`;
`chain_id` + `>>x` is still two command sources and still rejected. `==>` inside the fragment
delegates the step that follows it, exactly as in a full chain.

The string form is **narrower, not different**: it derives each node id from the prompt id, carries
no edges, and refuses a raw `::` token (see below).

**A contributed node carries `{id, promptId, stepName, args, delegated, inlineGateIds}` and nothing
else.** It has no parse-time step for the rest of the vocabulary to live on — the renderer builds
its step from the node — so every other node field is **refused by name** rather than accepted and
dropped: `inputMapping`, `outputMapping`, `visibility`, `subagentModel`, `agentType`, `framework`,
`retries`, `inlineGateCriteria`, `await`. `inlineGateIds` travels with the node and its step is
gated, enhanced and reviewed exactly as a planned step is — declared gates or none, it carries the
category and framework defaults a planned step does. Under an active framework its render declares
the framework's section headers as a planned step's does, so the phase guard grades its answer
against them; the framework is the run's own decision, so under an operator override (`^ReACT`) a
contributed step is shown and graded on ReACT, not the active framework. An investigation step a
blocking unknown inserted is shown the run's framework too, and still declares no sections, so no
phase guard binds it. Gate
enhancement walks the run's steps in the
run's node order, so a contributed step accumulates only the gates of the steps before it in the run
(the gates set on a planned step a `replace` removed move to the
[new steps](../guides/gates.md#gates-on-a-replaced-step)), and a run that began as one gated prompt is
walked the same way — and, once an insertion or a remainder has grown it past its one node, rendered
the same way: each node renders its own prompt. A contributed node always blocks: which
nodes a run does not wait on is decided when the run starts. Ask for isolation with `delegated: true`, and
bind a gate with the node's `inlineGateIds`, or on a later call with the `gates` parameter and its
`target_step_id`.

A contributed node naming a chain prompt is expanded in place exactly as a submitted one is
([above](#a-node-naming-a-chain-prompt)): `r1` becomes `r1-a`, `r1-b`, each rendering its own
template with the node's `args` and its own `inlineGateIds` — so the bundled `research_chain` runs as
a remainder with its step gates. When an expanded step declares a field a contributed node cannot
carry — an `inputMapping`, for one — the remainder is **refused by name**, per step, and nothing is
written, rather than running the steps without it.

Caps carry over: one accepted remainder per unknown id, a per-run ceiling in the shape of
`maxInsertions`, and `maxNodes` counted as the run's nodes after the write (a `replace` counts
executed nodes PLUS the submission, an `append` every node the run holds PLUS the submission), with
a chain prompt counted as its steps, so rewriting the tail repeatedly cannot buy back budget the run
has already spent.

### Mutual exclusivity

`command`, `chain_id` and `workflow` are three different command sources and exactly one may be
present. The single exception is the leading-`-->` append above, which is a `chain_id` call whose
command extends the run it names rather than starting a new one. A call carrying two is **rejected**, not resolved by precedence: the three mean three
different runs — parse this string, resume that run, execute this graph — and picking one silently
would execute something you did not ask for.

The rule is enforced twice, deliberately: by the tool schema (which guards the MCP boundary) and by
the parsing stage (which guards in-process callers that never pass through the schema).

`gates` is **not** mutually exclusive with `workflow`. A workflow's own `gates` and the `gates`
parameter reach the same run-level channel and are concatenated, so a client supplying both keeps
both.

---

## Rejections

A malformed submission is rejected with a list of **typed, addressed** rejections. Every rejection
carries a `reason` from the vocabulary below, a `detail` naming the offending value and the rule
it violated, and the `nodeId` or `edge` it is about. All rejections are reported at once, so a
submission is fixed in one pass rather than one error per round trip.

**Nothing is written on rejection** — no run row, no session, no version.

| Reason                      | Fires when                                                                                                                                                                                                                                                                                              |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `empty-workflow`            | `nodes` is empty.                                                                                                                                                                                                                                                                                       |
| `invalid-node-id`           | A node id is not kebab-case.                                                                                                                                                                                                                                                                            |
| `duplicate-node-id`         | Two nodes declare the same id.                                                                                                                                                                                                                                                                          |
| `unknown-prompt`            | A node's `promptId` is not registered.                                                                                                                                                                                                                                                                  |
| `required-argument-missing` | A node omits an argument its prompt declares required.                                                                                                                                                                                                                                                  |
| `unknown-visibility-item`   | A `visibility` entry is outside the item vocabulary.                                                                                                                                                                                                                                                    |
| `edge-endpoint-missing`     | An edge's `from` or `to` names no declared node.                                                                                                                                                                                                                                                        |
| `cycle`                     | Edges form a cycle. The detail names every node in the stuck set.                                                                                                                                                                                                                                       |
| `cap-exceeded`              | The submission's node count or fan-out breaches the effective cap. A node naming a chain prompt counts as its steps: `Expanding chain prompt "…" yields N nodes; the expanded workflow has M nodes, exceeding the effective maxNodes cap of 32`.                                                        |
| `gate-target-missing`       | A gate's `target_step_id` names no declared node, or an inline gate id is empty.                                                                                                                                                                                                                        |
| `mutually-exclusive-source` | The call carried a workflow **and** a `command` or `chain_id`.                                                                                                                                                                                                                                          |
| `gate-target-passed`        | A resume's `gates` entry targets a node the run has already passed, or the node the call answers. Not refused when the call re-renders that node: a FAIL, or no verdict while its gate review is open, joins the gate to that review.                                                                   |
| `gate-id-canonical`         | A `gates` entry carrying criteria or guidance, or a named inline gate, takes a canonical gate's id.                                                                                                                                                                                                     |
| `gate-criteria-invalid`     | An inline gate criterion (`inlineGateCriteria`, `:: "…"`) is empty or blank, or a named inline gate (`:: id:"…"`) has no criterion; or a `gates` entry is blank, holds a blank criterion, or is a bare id naming no gate. The detail quotes the criterion and the accepted forms.                       |
| `gate-suppressed`           | A node's gate (`inlineGateIds`, `inlineGateCriteria`) or a `gates` entry is sent while `gates.enabled: false` or the runtime gate switch withholds every gate, or a command's `::` gate or `gates` entry beside `%clean` / `%framework`. The detail names the switch and every gate the call requested. |

Every reason but the last five is produced by validating one workflow in isolation.
`mutually-exclusive-source` is about the shape of the whole request, so it is raised by the parsing
stage rather than the validator; `gate-target-passed` needs the running run's position, so the gate
registrar raises it on a resume; `gate-id-canonical` needs the server's canonical gates, so the
stage that would register the gate raises it before anything registers; `gate-criteria-invalid`
covers command-string gates and chain prompt steps as well as workflow nodes, so the inline gate
stage raises it, and for a `gates` entry the gate registrar does, before anything registers, rather
than a gate the client asked for being left out of the run; `gate-suppressed` needs the server's
gate switches and the call's modifier, so the inline gate stage raises it too. The last four are
raised before a prompt's script tools run, so a refused call has run no script. A script-tool
prompt sent with no modifier and no gate runs under a default `%clean`; a call that requests a gate
(`gates`, a `::` operator, a workflow `gates` entry or a node gate) gets no default, so its gate is
enforced rather than refused. All five reach you through the same addressed-rejection channel.

Id problems short-circuit the rest. With duplicate ids, "the node named X" is not a well-formed
address, so every later rejection would be ambiguous about which node it meant.

---

## Where This Lives

| Concern                      | Location                                                          |
| ---------------------------- | ----------------------------------------------------------------- |
| Validation SSOT (Zod)        | `server/src/mcp/tools/schemas/workflow-ir.schema.ts`              |
| Types + rejection vocabulary | `server/src/modules/workflow-ir/types.ts`                         |
| Validator (pure)             | `server/src/modules/workflow-ir/validator.ts`                     |
| Linearizer (pure)            | `server/src/modules/workflow-ir/linearizer.ts`                    |
| Compiler (pure)              | `server/src/modules/workflow-ir/compiler.ts`                      |
| IR → `ParsedCommand`         | `server/src/engine/execution/parsers/workflow-command-builder.ts` |
| Third command source         | `server/src/engine/execution/pipeline/stages/04-parsing-stage.ts` |
| Description / metadata SSOT  | `server/tooling/contracts/workflow-ir.json`                       |

The compiler emits the runtime's own `ChainStepPrompt[]` and nothing IR-shaped survives past it.
It deliberately does **not** emit `ChainNode[]`: node rows are built once, by the session stage,
from `steps[].nodeId` — a second producer of that projection would drift from the first.

`workflow-ir.json` is the first **resource-shape** contract: it describes the shape of one
parameter's value rather than an MCP tool's parameter list. It therefore declares no
`toolDescription`, `generate:contracts` emits its parameter metadata to
`_generated/workflow_ir.generated.ts`, and it is excluded from `tool-descriptions.contracts.json`
so no phantom tool reaches the tool-description loader. Hand-written Zod remains the validation
authority — the same split every MCP tool uses.

---

## See Also

- [Chain Schema Reference](chain-schema.md) — the YAML form of the same step vocabulary
- [MCP Tools](mcp-tools.md) — the tool surface a workflow is submitted through
- [Gates](../guides/gates.md) — gate resolution ranks and enforcement modes
- [Chain Runs](chain-runs.md) — how a run advances
