<!-- diataxis: reference -->

# Delegated steps

What the server writes when a chain step goes to another agent, and what it accepts back. For the
steps to follow, see [How to delegate a step to a sub-agent](../guides/delegation.md).

The server writes the brief and the handoff instructions. It cannot tell whether a client really
started an agent. On this page, the **parent** is the agent running the chain, and the **worker** is
the one a step is given to.

| Your question                                    | Section                                       |
| ------------------------------------------------ | --------------------------------------------- |
| What is the worker told?                         | [The execution brief](#the-execution-brief)   |
| What must the worker's reply end with?           | [The result block](#the-result-block)         |
| Why was the reply refused?                       | [Returning the result](#returning-the-result) |
| Can the run go on while a worker is still going? | [Detached steps](#detached-steps-await-run)   |

## Declaring a delegated step

Any one of these delegates a step:

| Where                                        | Write                                      | The run       |
| -------------------------------------------- | ------------------------------------------ | ------------- |
| Typed chain                                  | `==>` before the step                      | Waits         |
| Saved chain                                  | `delegated: true`                          | Waits         |
| Saved chain                                  | `subagentModel`, on the step or its prompt | Waits         |
| Saved chain, [workflow node](workflow-ir.md) | `await: run`                               | Does not wait |

`agentType` alone does not delegate a step. The fields, all optional on a chain step:

| Field           | Type    | Values                      | Default                                               | Also on the prompt |
| --------------- | ------- | --------------------------- | ----------------------------------------------------- | ------------------ |
| `delegated`     | boolean | `true`, `false`             | Not delegated                                         | No                 |
| `await`         | string  | `node`, `run`               | `node`: the run waits                                 | No                 |
| `subagentModel` | enum    | `heavy`, `standard`, `fast` | `standard`. See [Model selection](#model-selection)   | Yes                |
| `agentType`     | string  | Any agent's name            | The client's. See [Agent selection](#agent-selection) | Yes                |

The step just before a delegated one carries a line saying so (`⚡ Note: Step N ... is delegated`).
The brief comes with the delegated step itself. If steps are added or skipped during the run, the
note and the brief follow the step that will really run next, by its id. Steps without an id are
found by position.

### Model selection

`subagentModel` says how capable the worker should be. It can be set on a chain step or on the
prompt that step runs, and the step wins. The chain's own prompt can set one too (see
[Agent selection](#agent-selection) for the order). It is a hint: each client maps it to its own models.

| Hint       | Meaning                                |
| ---------- | -------------------------------------- |
| `heavy`    | Most capable model (e.g., opus)        |
| `standard` | Balanced model (e.g., sonnet). Default |
| `fast`     | Lightweight model (e.g., haiku)        |

```yaml
- promptId: announcement
  stepName: Post
  subagentModel: fast # this also delegates the step
```

What each client does with it is in [Subagent Model](chain-schema.md#subagent-model). A Codex client
gets `spawn_agent` instructions, and its
[model hints stay advisory](chain-schema.md#codex-model-selection).

### Agent selection

`agentType` says which agent does the work, for a step that needs a specialist. It is a hint too:
any agent can work from the brief.

```yaml
chainSteps:
  - promptId: gather
    stepName: "Gather (1/2)"
  - promptId: check_code
    stepName: "Check (2/2)"
    delegated: true
    agentType: code-reviewer
```

The step's own `agentType` wins, then that of the prompt the step runs (`check_code` here), then the
chain prompt's, then the client's default. `subagentModel` follows the same order. A chain prompt's
`subagentModel` delegates no step by itself: it picks the model for steps delegated some other way.
A chain run as a step of another chain counts there as the prompt the step runs. For Claude Code the default is `general-purpose`. Other clients choose their own. Names are
passed on exactly as written and are not checked. The plugin ships no agent of its own.

## The execution brief

The brief stands between two `EXECUTION BRIEF` lines. Handoff instructions for the parent follow it,
and say which tool to call and what to pass. The parts of the brief, in order:

| Part                                     | What it holds                                                                                       | Left out when             |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------- | ------------------------- |
| System instructions                      | The prompt's own, once. If they already hold framework guidance, no second framework block is added | The prompt has none       |
| The step's prompt                        | The same text and arguments an ordinary step would get                                              | Never                     |
| `**Required Sections**`                  | The headings the result is graded on                                                                | The framework has none    |
| `### Chain History (prior step outputs)` | Earlier answers. See [below](#which-answers-the-brief-lists)                                        | No answer is left to list |
| `### Quality Gates`                      | The step's own gates. Python hooks look for this heading                                            | The step has no gates     |
| `### Result Contract`                    | What to return, and the [result block](#the-result-block) to end with                               | Never                     |

### Which answers the brief lists

- **The previous answer** reaches the worker by default. A prompt
  that places it whole, with `{{input}}`, `{{previous_step_output}}` or another name for it, has it
  there. Any other prompt gets it in this list. A prompt that changes it on the way in, or that uses
  [`{{ref:…}}` or `{{script:…}}`](template-syntax.md), still gets the whole answer here.
- **An `input` the step sets for itself,** with a value, a blank or an `inputMapping`, changes what
  `{{input}}` holds. An answer already delivered as mapped input is omitted from the list.
  To keep the previous answer from the
  worker, [withhold it](chain-runs.md#visibility-policy).
- **A step that has not been answered,** such as a detached step that has not reported, is not
  listed.
- **A worker's result block** is taken off its listed answer when it has the requested shape and
  names that step. A second `node:` line can still appear in a brief: when a worker wrote its block
  another way, when a prompt quotes an answer that has one, or when an answer shows one as an
  example. The block to return is the one under `### Result Contract`, at the end.
- **[Visibility](chain-runs.md#visibility-policy)** applies to the prompt and to this list.
  Withholding `previous_step_output` leaves out the previous answer. Withholding `chain_history`
  leaves out the ones before it. The brief names what is missing, and never its value:

  ```text
  CONTEXT WITHHELD (names only, values not provided): chain_history
  ```

### What the worker can reach

The brief tells the worker not to call `prompt_engine` or any other chain tool. That is an
instruction, and the server does not enforce it. Which tools a worker has is up to the client. The
brief does not add the run ID. A prompt lets it through only by using `{{chain_id}}`.

### When a review asks for another try

The reply holds the review and its feedback. It does not repeat the brief or the system
instructions, or ask for a new worker.

## The result block

The worker's reply ends with this block. `node` is how the server matches the reply to the step:

```text
HANDOFF RESULT
node: <token>
Proposed Gate Review:
- [gate 1 name]: PASS|FAIL — <one-line rationale>
- [gate 2 name]: PASS|FAIL — <one-line rationale>
```

- **`<token>`** is the step's id if it has one, or `n` and its number (`n2` for step 2).
- **`Proposed Gate Review`** is there only when the step has gates. The worker proposes. The parent
  checks each line against the same criteria, can change any of them, and is the only one that sends
  `gate_verdict`.
- **An ordinary step that reads the answer** gets the block with it. Only a brief takes it off.

### Worker response format

`strategic_worker` is a bundled prompt that briefs an agent on one row of a plan. A step that runs
it gets its reply under five headings, in this order: `done`, `concerns`, `deviations`, `findings`,
`feedback`. Other prompts set their own shape. Its `framework_gates: false` means the framework adds
no required sections, though its guidance may apply inside the five.

The result block comes after `feedback`, with the token copied exactly. If another protocol asks for
a verdict line, that line goes before the block. The headings an ordinary reply asks the parent for,
`Summary` and `Gate Coverage`, stand outside the brief and add none here. The end of such a reply:

````markdown
## feedback

Clear brief.

```
HANDOFF RESULT
node: step-review
```
````

## Returning the result

The parent sends the worker's reply as `user_response` on an ordinary `prompt_engine` call:

```text
prompt_engine(
  chain_id:"chain-release_note#1",
  user_response:"Search results now load 50 at a time. That means your long lists open faster.\n\nHANDOFF RESULT\nnode: n2"
)
```

On the last step, the reply to that call ends with `✓ Chain complete (2/2)`.

If the step has gates, the handoff says whether the verdict goes with the result. For most gates it
goes on the same call. A gate that needs a written report (`semantic_evaluation`) refuses the two
together: the result goes alone, and the reply carries the form for the report.

Once the result is saved, the step is not handed off again. A reply that shows it again opens with
that, and asks for the review:

```text
The sub-agent's result for step 2 is saved. Do not hand the step off again; review that result.
```

The server checks the result block first:

| The reply has                      | `handoff_evidence` | With `required` (default) | With `advisory` |
| ---------------------------------- | ------------------ | ------------------------- | --------------- |
| A block naming this step           | `ok`               | Accepted                  | Accepted        |
| No `HANDOFF RESULT` line           | `trailer`          | Refused                   | Accepted        |
| A block with no `node:` line       | `node-line`        | Refused                   | Accepted        |
| A `node:` line naming another step | `node-mismatch`    | Refused                   | Accepted        |

On a step the run waits for, a reply that is only those two lines is refused too, whatever the
setting, unless it goes with `gate_action` `retry` or `skip`, which record no text.

A refusal names the step and what was missing. No answer or verdict is recorded:

````text
❌ Delegated node step-review: the resume carries no trailer (found: nothing). End the worker's reply with:
```
HANDOFF RESULT
node: step-review
```
Resubmit with chain_id and user_response containing that block.
````

The setting is `execution.delegation.evidence`, a string: `required` or `advisory`.
`cpm config set execution.delegation.evidence advisory` writes it to your workspace's configuration,
and `cpm config rollback` undoes it. See [Configuration](configuration.md). The reason in the second
column is kept in the step's execution record in both modes. A step that was never delegated has
none.

These checks apply in every client. In Claude Code, the handoff also says
`run_in_background: false` for a step the run waits for, and the plugin's hook refuses an agent call
for that step without it. Other clients can add checks of their own.

## Detached steps (`await: run`)

The run hands a detached step to a worker and goes on without the result, which is sent later. The
examples here use `release_checked`, the chain built in [Go on without waiting for the
agent](../guides/delegation.md#go-on-without-waiting-for-the-agent). It is declared on a step in
YAML or on a [`workflow` node](workflow-ir.md), and has no symbol.

### What the parent sends

1. It starts the worker in the background. Claude Code's instructions say `run_in_background: true`.
2. It sends `chain_id` at once with no `user_response`, and the run shows the next step. If the
   reply with the brief also asks for a `gate_verdict`, the verdict goes on this same call and
   decides whether the run moves on.
3. When the worker finishes, it sends the reply as `user_response`, whatever step the run is on. The
   `node:` line takes the result to the detached step, and the run stays where it was.

The worker can finish before the parent has sent call 2, the one with no answer. Its reply is sent
in the same way. Call 2 then moves the run past the detached step, and the result is kept.

A step placed right after a detached one is given that step's answer as its `input`. Before the worker has
reported, it gets this in its place:

```text
**[CONTEXT PENDING]**: Step 2 has not reported an answer yet. Proceed without it.
```

To give the step an earlier answer instead, map one to `input`, as `release_checked` does with
`input: step1_result`. See [Input Mapping](chain-schema.md#input-mapping).

### What the server refuses

Each refusal names the step and changes nothing.

| The parent sends                                                       | Reason, or what to send                                                                                                                                   |
| ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A block naming a step that is not detached, or not in this run         | There is nothing to match it to                                                                                                                           |
| A block naming a detached step that has already reported               | The first result stands, unless its review failed                                                                                                         |
| A block naming a detached step the run has not shown yet               | No worker has been given it                                                                                                                               |
| A reply with no block, while the run is on a detached step             | It could be a result without its block, or a note. The refusal gives both fixes. With `execution.delegation.evidence: advisory` it is taken as the result |
| A second report while a verdict is due                                 | Send the `gate_verdict` with the result block only                                                                                                        |
| A verdict while a new result is due                                    | Send the worker's new result, ending with the same block                                                                                                  |
| A verdict for a detached step that has reported and has no open review | There is no review to answer                                                                                                                              |

**The two `HANDOFF RESULT` lines alone are not a result.** Sent before the worker has reported, or
while a new result is due, with or without a `gate_verdict`, they are refused and no result is
recorded. Send the worker's whole reply.

### When the run can finish

A run stays open while a detached step it has shown has not reported, or has an open review. After
the last step, the reply lists each one still owed and its token. A call that reports nothing gets
the same list. The result that fills the last gap completes the run.

- A detached step the run never showed is not waited for.
- If a worker will never report, `prompt_engine(chain_id:"…", gate_action:"abort")` ends the run.
- **If the server stops while a result is owed,** the run is lost with it, unless the run was
  [paused](chain-runs.md#pausing-a-run) first. A paused run remembers what it is owed. After it is
  claimed and resumed on a new server, the result is sent as usual.

### Gates on a detached step

The review opens when the result arrives, not when the brief is shown. The reply to the result holds
the verdict form and the call that answers it. Its `user_response` holds only the `HANDOFF RESULT`
and `node:` lines:

```text
prompt_engine(
  chain_id:"chain-release_checked#1",
  gate_verdict:{"overall":"PASS", "rationale":"Every claim is listed", "reminders":{}},
  user_response:"HANDOFF RESULT\nnode: check"
)
```

A `gate_verdict` without those lines is for the step the run stands on. The reply to a verdict says
how to go on with the run, which has not moved.

| Verdict or action                           | Effect                                                                                                                    |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| PASS                                        | The review closes, and the result stands. Not when sections are missing: see below                                        |
| FAIL                                        | Uses one attempt and asks for a new result, ending with the same block. It replaces the first, and the review opens again |
| `gate_action:"retry"`, with the block       | After the last attempt: allows another new result                                                                         |
| `gate_action:"skip"`, with the block        | After the last attempt: accepts the result as it is                                                                       |
| `gate_action:"abort"`, with `chain_id` only | At any time: stops the whole run                                                                                          |

**Missing sections.** A PASS cannot accept a result that lacks its framework's required sections. It
counts as a failure and uses an attempt. Send FAIL, which asks the worker for a new result.

Shell and script checks (`shell_verify`, `script_tool`) run when the verdict arrives, on the
recorded result and not on the text sent with the verdict. A PASS over a failing check is refused.
The worker's Proposed Gate Review is inside its result, for the parent to read.

## See also

- [How to delegate a step to a sub-agent](../guides/delegation.md): the steps to follow
- [Chain runs](chain-runs.md): the rules for every run
- [Chain Schema](chain-schema.md): every field of `chainSteps`
- [Workflow IR](workflow-ir.md): the same steps sent as structured data
