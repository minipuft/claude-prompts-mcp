<!-- diataxis: reference -->

# Chain runs

For a worked example, see [Chains](../concepts/chains-lifecycle.md). For agent handoff and results,
see [Delegated steps](delegated-steps.md).

| Your question                                          | Section                                                               |
| ------------------------------------------------------ | --------------------------------------------------------------------- |
| Why is an answer missing, or marked `CONTEXT PENDING`? | [What a step can read](#what-a-step-can-read)                         |
| What is `{{input}}` in a later step?                   | [The automatic input](#the-automatic-input)                           |
| Why did the next step get the old answer?              | [After a correction](#after-a-correction)                             |
| Why was my chain refused, or a step not found?         | [Step references](#step-references-must-resolve)                      |
| Which step ID stays the same when steps are added?     | [Step identity](#step-identity)                                       |
| What does a held step want from me?                    | [What a held step needs](#what-a-held-step-needs)                     |
| Why is the run still open after its last step?         | [When a run is finished](#when-a-run-is-finished)                     |
| Why did a step appear or disappear?                    | [Steps added or skipped](#steps-added-or-skipped-during-a-run)        |
| Why did the run stop and ask?                          | [When a blocking unknown comes up](#when-a-blocking-unknown-comes-up) |

## What a step can read

Steps run one at a time, in the order written, unless [edges](chain-schema.md#edges) reorder them.
A prompt's template can use:

| Write                      | You get                                                                                                                                                                                   |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `{{input}}`                | After the first step, [the answer just before](#the-automatic-input), unless the step sets `input` itself                                                                                 |
| `{{previous_step_output}}` | The answer just before this step                                                                                                                                                          |
| `{{step1_result}}`         | The first step's answer. `{{step2_result}}` is the second's, and so on                                                                                                                    |
| `{{step_results}}`         | Every answer so far, as a set. Take one with `{{step_results["1"]}}`                                                                                                                      |
| `{{outputs.bullet}}`       | The answer of the step that declares `outputMapping: { bullet: output }`                                                                                                                  |
| `{{change}}`               | The run's value for that argument, in every step: one the chain takes, or one typed on the first step of a `-->` line. A value typed on a later step wins there. `input` is the exception |
| `{{original_args}}`        | All of the run's arguments, as JSON                                                                                                                                                       |

A [detached step](delegated-steps.md#detached-steps-await-run) that has not reported reads as:

```text
**[CONTEXT PENDING]**: Step 2 has not reported an answer yet. Proceed without it.
```

### The automatic input

Every step after the first is given the last available step's answer as its `input`. Nothing has to
be declared or mapped:

```text
%clean >>release_note change:'Search results now load in pages of 50' --> >>announcement
```

Here `release_note` and `announcement` are prompts you make, as in
[Chains](../concepts/chains-lifecycle.md). Put `{{input}}` in the `announcement` template to choose
where the note goes. Without it, the server still adds the answer to the step.

| The step                                         | Its `input`                                                                                       |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| Is first, or is a prompt run alone               | What you give it. No answer is filled in                                                          |
| Sets nothing                                     | The previous answer, ahead of a prompt default. The server removes a matching worker result block |
| Sets `input` itself, on its segment or in `args` | That value. A blank (`input:""`) counts: no answer is filled in                                   |
| Maps to `input` with `inputMapping`              | What the mapping delivers, which wins over `args`                                                 |
| Follows a skipped step                           | The answer of the nearest step that was not skipped                                               |
| Follows a step that has not reported             | The `[CONTEXT PENDING]` line. The server does not reach further back for an older answer          |
| Has `previous_step_output` withheld              | The `[CONTEXT WITHHELD]` line, never the answer                                                   |

The run's own `input`, typed on the first step or passed to the chain, is kept apart. Read it as
`{{original_args.input}}`, or map it back in a saved chain with `input: chain_args.input`.

Older templates can still place this input with [`{{previous_message}}`](template-syntax.md#input-in-a-chain).
Use `{{input}}` for new work. To quote the previous step even when a different input was supplied,
use `{{previous_step_output}}`.

When the template places the whole answer, the server leaves off the separate Input section.
If you shorten or reformat the answer, the full text can still follow. The server also keeps
the full text for templates with `{{ref:…}}` or `{{script:…}}` because it cannot safely run them
twice to check placement. A [delegated step](delegated-steps.md#which-answers-the-brief-lists)
receives prior answers in its brief. Replacing `input` does not hide history.

If a mapping to `input` cannot deliver a value, the server keeps any input supplied on the step
itself. Otherwise that slot is empty. This prevents another answer from filling in for the one
you chose.

The server can pass on only the answer you send as `user_response`. You choose what goes in it. When
a step advances with no answer on file, `input` reads as an instruction to use the response already
in the conversation.

`inputMapping` gives an earlier answer to an argument with another name, or an answer further back:

```yaml
chainSteps:
  - promptId: release_note
    stepName: Note
  - promptId: shorten # its template reads {{text}}
    stepName: Short
    inputMapping:
      text: step1_result
```

The right-hand side is a name from the table, without the braces, or `steps.Note.result`. Saving
refuses one name from the table, `original_args`: map the argument you need by its own name. Every
source, and which value wins when two apply, is in [Input
Mapping](chain-schema.md#input-mapping).

- **A source the step can never read** is refused when the chain is saved, and the reply names what
  to write. In a chain already on disk, the step reads a `**[CONTEXT MISSING]**` line that names the
  argument and the source.
- **An argument nobody supplies** is left empty, with no warning. `input` after the first step is
  [filled from the previous answer](#the-automatic-input).

### After a correction

A correction is not always saved. The reply says which answer the next step gets:

| The reply says                                                       | The next step gets                   |
| -------------------------------------------------------------------- | ------------------------------------ |
| `Saved the corrected answer for step 1.`                             | The correction                       |
| `Step 1 kept its saved answer.` or `The step kept its saved answer.` | The answer it was meant to replace   |
| `Nothing was recorded.`                                              | The same: the whole call was refused |

The automatic `input` is read from the saved answer, so it follows the same table.

For a step held by its gate review, this saves it: the whole corrected answer and a PASS, in one
call.

```text
prompt_engine(
  chain_id:"chain-release_note#1",
  user_response:"- Search results now load 50 at a time.",
  gate_verdict:{"overall":"PASS", "rationale":"The claim about speed is gone", "reminders":{}}
)
```

A step out of attempts, or with a gate that needs a written report, takes something else first. See
[What a held step needs](#what-a-held-step-needs).

## Visibility policy

`visibility: { withhold?, expose? }` on a chain step names what later steps do or do not see. An
item the server does not know is rejected when the prompt loads, and the message names the allowed
values. Both take a list. Neither has a default.

```yaml
chainSteps:
  - promptId: release_note
    stepName: Note
    visibility:
      withhold: [previous_step_output]
  - promptId: announcement
    stepName: Post
```

Where the bullet would be, the second step reads:

```text
**[CONTEXT WITHHELD]**: Step 1 (Release Note)'s output was withheld by its visibility declaration. Proceed without it.
```

| Item                   | What is withheld                                                                                                                                                                                                                   |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `previous_step_output` | `{{previous_step_output}}`, `{{previous_step_result}}` and the [automatic `input`](#the-automatic-input). The step reads a `**[CONTEXT WITHHELD]**` line in their place, and a delegated step's brief has no entry for that answer |
| `chain_history`        | `step_results`, `previous_step_results`, `step{N}_result` and `outputs.*`. They are removed before `inputMapping` runs, so a mapping cannot bring one back under another name                                                      |
| `unknowns_ledger`      | The [Unknowns Ledger](#unknowns-ledger) section, in ordinary steps and in gate reviews, and `{{unknowns_ledger}}`. Both are left out whole, not summarized                                                                         |

- `withhold` applies to every **later** step. It does not affect the step that declares it.
- `expose` on a later step lifts the withholding for that step alone.
- An `inputMapping` from a withheld `unknowns_ledger` reads empty, with no `[CONTEXT MISSING]` line.
- [Named outputs](chain-schema.md#named-outputs) go with `chain_history`. Withholding
  `previous_step_output` leaves them, and `step{N}_result`, in place.

### What visibility cannot do

It covers only what the server writes into a step. Anything already in the client's conversation
stays readable there. The agent that takes a [delegated step](delegated-steps.md) starts without
that conversation.

## Step references must resolve

Every `chainSteps[].promptId` names a prompt the server can serve, as the server lists it: bare
(`readme_improver`) for a top-level prompt, `parent/step` for a nested one. Three places check it:

| Where                                  | What happens to a bad reference                                                                                                                                                                         |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `resource_manager` `create` / `update` | The write is refused, with one line per bad step (`step 2 references unknown promptId 'run_smoke_tests'`). Nothing is written, no folder is made and no version is used                                 |
| Startup and hot reload                 | One `WARN` per broken chain, carrying `{chainId, unresolvedSteps:[{stepIndex, promptId}]}`. The chain still loads, and a run of it is refused at the bad step                                           |
| `npm run validate:prompts` (CI)        | Fails, naming each chain and step position. It looks in the one folder it is given, so a chain in your own folder that uses a bundled prompt is checked at load instead, where both folders are visible |

One exception, only when writing: a step named `<chainId>/<step>` is accepted before it exists,
because the same call creates it. This goes one level deep. `my_chain/phase/step` is refused.

```yaml
# Accepted: `readme_improver` exists, and this write creates `my_chain/summarize`
id: my_chain
chainSteps:
  - promptId: readme_improver
    stepName: "Improve (1/2)"
  - promptId: my_chain/summarize
    stepName: "Summarize (2/2)"
```

## Step identity

Each step has an id that stays the same when steps are added or skipped.

| Chain                                      | Where the id comes from                                                                         |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| Saved in YAML                              | `id:` on the step, in kebab-case and unique within the chain. Without one, a slug of `stepName` |
| Typed with symbols (`>>step1 --> >>step2`) | `n1`, `n2` and so on, given once when the line is read and never renumbered during the run      |

Step numbers are worked out from these ids. They appear in the `current_step` and `total_steps`
that hooks read, in the `chain_sessions` state and in the `v_execution_status` view.

A gate can name a step by `target_step_id` as well as by `target_step_number`. See
[Chain Step Targeting](mcp-tools.md#chain-step-targeting).

A step added by a [`remainder`](#when-a-blocking-unknown-comes-up) with an id the run already uses
gets a new one, and the reply says so:

```text
Step renamed: `last` is already used in this run, so the new step is `last-2`.
```

## Continuing a run

Send the step's answer as `user_response`, with the run's `chain_id`:

```text
prompt_engine(chain_id:"chain-release_note#1", user_response:"- Search results now load 50 at a time.")
```

The reply is the next prompt, and its last lines are the next call to make:

```text
Turn this release note into a two-sentence post for the people who use the software:

- Search results now load 50 at a time.
...
Chain: chain-release_note#1
→ Progress 2/2
Next: chain_id="chain-release_note#1", user_response="<your step output>"
```

| Question                        | Answer                                                                                                                                                                                                                                                                                                    |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| What if I leave out `chain_id`? | The call is an error                                                                                                                                                                                                                                                                                      |
| Which ID do I send?             | The whole value after `Chain:`, including any folder and the number: `chain-implementation_plan/plan_table#1`. Numbers start at `#1`. A numbered ID that matches no run is an error, and the server does not look for a near match. An ID without a number matches only a stored run with exactly that ID |
| What is open now?               | `system_control(action:"session", operation:"list")`. With [Identity Scope](../guides/identity-scope.md) set up, a workspace sees only its own runs                                                                                                                                                       |
| What if I send the chain again? | A second run starts with the next number, and the first stays where it was. `force_restart` does the same                                                                                                                                                                                                 |
| What if the run is finished?    | The reply says it is already complete, and nothing reopens. A cancelled run says `Chain run was cancelled. Nothing in this call was saved.`                                                                                                                                                               |
| What if the server stops?       | A run that was not paused [usually](#where-a-run-is-kept) cannot be continued, even if a [detached step](delegated-steps.md#detached-steps-await-run) still owes its result, and the next server to start records it as `cancelled`. A [paused](#pausing-a-run) one can                                   |

The parameters this page uses. Each is optional in the schema, and
[MCP Tools](mcp-tools.md) has the full list:

| Parameter       | Type    | What it is for                                                      |
| --------------- | ------- | ------------------------------------------------------------------- |
| `chain_id`      | string  | The run's ID                                                        |
| `user_response` | string  | The step's answer                                                   |
| `gate_verdict`  | object  | The result of a [gate review](#gate-reviews)                        |
| `gate_action`   | enum    | `pause`, `resume`, `abort`, `retry`, `skip` or `accept_alternative` |
| `handoff`       | boolean | Asks for a token that [moves the run](#claiming-a-run)              |
| `claim_token`   | string  | Takes over the run the token belongs to                             |
| `observations`  | array   | Unknowns to add to [the ledger](#unknowns-ledger), or resolve       |
| `remainder`     | object  | New steps [in place of the rest](#when-a-blocking-unknown-comes-up) |

## Where a run is kept

In a SQLite database, `runtime-state/state.db`. A run's rows belong to the server process that owns
it and go when that server is gone. A paused run outlives its server. Python hooks and other outside
readers use the `chain_sessions` table, a copy made in the same transaction as the run itself. The
tables, their owners and their scope are in
[SQLite Persistence](../architecture/sqlite-persistence.md).

A run is removed by `session` `clear`, by the idle cleanup, as the oldest when one server holds
more than 10 runs of a chain for a workspace, or at the first start after its server stopped. Its
records stay in [`execution_history`](mcp-tools.md), which says which of these ended an unfinished
run.

The removal at start knows a stopped server by its process number:

- A server that starts with that same number takes the runs back, and they can be continued.
- While another process holds that number, the run stays in the database: no server lists it or
  takes an answer to it.
- A server that cannot tell whether the process is gone, because the two run in different
  containers or as different users, removes the run without a record.

## Pausing a run

`gate_action:"pause"` stops a run from taking answers. The steps are in
[How to pause a run, or move it](../guides/pause-or-move-a-run.md).

| Rule                 | What the server does                                                                                                                                                                                                                                                                                                                                                                                                |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| What is recorded     | `{kind:"conversation", nodeId, pausedAt}` and a recovery token. The current step, the answers, open reviews and their attempts, a pending `:: verify:` command and an owed detached report stay as they were                                                                                                                                                                                                        |
| Sent alone           | A `pause` or `resume` sent with `user_response`, `gate_verdict`, [`remainder`](#when-a-blocking-unknown-comes-up), `observations`, `command`, `workflow`, `force_restart`, `handoff`, `claim_token`, `inputs` or `gates` is refused, and nothing changes. An empty string or `false` counts as sent                                                                                                                 |
| While paused         | Every other workflow call on the run is refused, with how to resume or abort. One is not: `handoff:true` gives a new token, and the one from the pause stops working. Reading is allowed: `system_control` session list and inspect show the pause and what the run still owes. The session resources, which are off until `resources.registerWithMcp` is on, show the pause and not a detached report that is owed |
| Pausing again        | Keeps the original pause                                                                                                                                                                                                                                                                                                                                                                                            |
| Busy                 | A pause while another request on the run is still being handled is refused. It can be sent again                                                                                                                                                                                                                                                                                                                    |
| Resume               | Clears the pause and names the call the run still waits for. It takes no answer and moves nothing. `chain_id` alone then shows the whole step again. If the run is also held on a [blocking unknown](#when-a-blocking-unknown-comes-up), that hold remains and needs its own answer                                                                                                                                 |
| Abort                | Ends a paused run like any other                                                                                                                                                                                                                                                                                                                                                                                    |
| A run that has ended | Pausing or resuming it is refused as an error (`run-terminal`)                                                                                                                                                                                                                                                                                                                                                      |
| Ending by itself     | Never. A timer, a reconnect, compaction and a restart all leave the pause in place                                                                                                                                                                                                                                                                                                                                  |

**When the server stops.** A paused run is kept through startup cleanup, the inactivity sweep and
history pruning, which all remove ordinary runs. A new server does not take it over by itself:
[claim it](#claiming-a-run) with the recovery token. If the run already had a handoff token when it
was paused, that is the recovery token.

**What a pause does not stop.** A shell command that is already running, a script tool, or an agent
working on a step. A detached step's result that arrives during a pause is still owed, and can be
sent only after the run resumes.

The plugin hooks that act on a pause ([hooks/README.md](../../hooks/README.md)) were measured with
Claude Code only.

## Claiming a run

`claim_token` takes over a run from another server or client. The token comes from a pause, or from
`handoff:true`, which moves a run without pausing it:

```text
prompt_engine(chain_id:"chain-release_note#1", handoff:true)
prompt_engine(claim_token:"hnd_…")
```

The first call goes to the client that has the run, and the second to the one that takes it.

| Rule                    | What the server does                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Token                   | Works once. It is sent without a `chain_id`, because two scopes sharing one database can each hold a `chain-research#1`                                                                                                                                                                                                                                                                                                                   |
| Earlier answers         | Go with the run. The next step gets them as if it had never moved: `{{previous_step_output}}`, `{{step1_result}}`, `{{outputs.bullet}}` and whatever `inputMapping` takes from them                                                                                                                                                                                                                                                       |
| Without a pause         | The token goes when the first client's server is gone and a new one starts. Only a paused run waits for its token                                                                                                                                                                                                                                                                                                                         |
| A running chain         | The new owner is recorded and the token is used up in one step. The same call then returns the current step                                                                                                                                                                                                                                                                                                                               |
| A paused run            | The claim changes the owner and stops there. The run is still paused, and the reply holds a new token, so it can be recovered again after another restart                                                                                                                                                                                                                                                                                 |
| The first client        | Can go on answering until the claim lands. It keeps its copy until the next time it saves. It then finds the run is no longer its own and drops it                                                                                                                                                                                                                                                                                        |
| Refused claims          | A run that has ended, or that this server cannot run, is refused before anything moves. The owner and the token stay as they were                                                                                                                                                                                                                                                                                                         |
| Two claims at once      | Only the one whose change was saved is told it succeeded                                                                                                                                                                                                                                                                                                                                                                                  |
| Scope                   | A request with a scope must match the run's. If it does not, the claim is refused, and the token can be used from the right scope. For a paused run, a claim from another organization, workspace or scope is answered as an unknown token                                                                                                                                                                                                |
| How scope is worked out | As for any request: launch defaults apply when no headers are sent, and always apply where overriding them is locked or disabled. By default the workspace is [the name of the project folder](../guides/identity-scope.md#derived-project-scope), not its path: `CLAUDE_PROJECT_DIR` if it is set, or else the folder the server starts in. A new server matches from any folder of that name, and is refused from one with another name |

A claim never changes the run's workspace. A request with no scope can read runs from every scope,
which does not relax the storage or ownership checks.

## Stopping a run

`prompt_engine(chain_id:"...", gate_action:"abort")` needs nothing else: no command, answer, step or
spent attempts. It works on running and paused runs, and on any review or detached step.

| The run is                                 | Reply to an abort                                                                                                                                                       |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Open                                       | Cancelled. `runStatus` becomes `cancelled`, and its answers and files are kept. The reply to a later answer also names each step that was handed off and never reported |
| Already cancelled                          | Cancelled, as before. Sending it twice does no harm                                                                                                                     |
| Completed, failed, missing or out of scope | Not applied, and nothing changes                                                                                                                                        |

A cancelled run cannot go on, even after a reload.

For a `loop:true` check, an abort also clears the stored check that belongs to this run. If that
cleanup fails, the reply is an error while the run stays cancelled. Send the abort again to retry
the cleanup; it does not record the end of the run twice. An abort does not kill a command that is
already running, and a Stop hook that is mid-check may still write back what it had loaded. See
[live run
ownership](../architecture/sqlite-persistence.md#live-run-ownership-and-fresh-process-handoff) for
moving runs between servers.

## Gate reviews

A gate review judges one step's answer. Each step has its own, so two reviews on one run never mix.
That step is not always the one the run stands on:

| Review                   | Opens when                                                               | What it judges, and how to answer                                                                                                                                                        |
| ------------------------ | ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A chain step's review    | The step is shown, if it has gates                                       | The answer to that step. Send the answer first and the `gate_verdict` on the next call to use the recorded check results. A review without semantic criteria also takes both in one call |
| A structural review      | An answer lacks a section its framework requires, or holds a placeholder | The answer that was sent. The run stays on that step until a corrected answer has the sections, or it is skipped once its attempts are spent                                             |
| A detached step's review | Its late report arrives, not when its brief is shown                     | The report. The verdict is sent with the report's `HANDOFF RESULT` lines as `user_response`. See [Detached steps](delegated-steps.md#detached-steps-await-run)                           |
| The final step's review  | The final step is shown, if it has gates                                 | The last answer. The run stays open past its last step and completes on the call that closes the review                                                                                  |

- **Blocking gates** hold the step when an answer arrives without a verdict, or with a FAIL. A PASS
  that is accepted clears the review, and the run moves on once it has the answer.
- **A structural review** cannot be passed by a PASS alone. Each one uses an attempt. So does a
  corrected answer that is sent with a verdict and still falls short. That one is saved, except on the
  last attempt, where the step keeps the answer it had. Either way the step stays held.
- **Advisory and informational gates** let the run move on after a FAIL, once it has the answer. An
  advisory gate adds a warning (`Gate soft failed`), and an informational one adds nothing. A verdict
  without the answer does not move the run.
- **A single prompt** opens no review when it starts, even if its gate is declared blocking. A FAIL
  can open one later. See [Single prompts and pending
  reviews](../guides/gates.md#single-prompts-and-pending-reviews).
- **The review names its own gates.** The verdict form and the actions follow that list. A gate
  listed there as a check has not necessarily run.
- The server records these moves. It does not read an answer and decide that the work is finished.

### When the attempts run out

Each FAIL on a blocking review uses one attempt, shown as `attempt n/m`. The limit is the gate's
`retry_config.max_attempts`, which is 2 for the default gates. A structural review has the limit of
its [phase guard](../guides/phase-guards.md). The FAIL that uses the last one gets a "Retry Limit
Reached" reply. After that a `gate_verdict` is refused and nothing is recorded. Use `gate_action`:

| `gate_action` | Effect                                                                                                                                                                                                                                                             |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `"retry"`     | Sets the attempts back to the start and opens the review for another verdict                                                                                                                                                                                       |
| `"skip"`      | Closes the review without a verdict. If nothing else holds the run, it shows the next prompt, or finishes at the end. It goes on with the saved answer, so it is refused on a step that has none. A detached step's result stands. Refused while attempts are left |
| `"abort"`     | Stops the whole run. Works at any time, not only here                                                                                                                                                                                                              |

### What a held step needs

Each reply about a held step asks for one call. A `:: verify:` command is a shell check that has to
pass.

| The step                                                                    | Send                                                                                                | What another call does                                                                               |
| --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Has no answer yet                                                           | The answer, with its verdict if the step has gates                                                  | A PASS alone is refused. A FAIL alone uses an attempt if the step has gates                          |
| Has an answer nobody has judged                                             | The `gate_verdict`                                                                                  | A corrected answer sent alone is saved, and the verdict is still due                                 |
| Failed its review, or a check its gate runs (`shell_verify`, `script_tool`) | The whole corrected answer, with its verdict                                                        | The answer alone is saved, and the verdict is still due. A PASS alone over a failed check is refused |
| Lacks a section its framework requires                                      | The whole corrected answer, with a PASS                                                             | The answer alone is saved and uses no attempt. A verdict alone uses one and accepts nothing          |
| Failed its `:: verify:` command, attempts left                              | The whole corrected answer, alone                                                                   | With a PASS it is saved too. With a FAIL it is refused if the step has no gate review                |
| Is out of attempts on its `:: verify:` command or its review                | `gate_action:"retry"`, then the call it was asking for. Or `"skip"`, to go on with the saved answer | If an answer is saved, one sent alone does not replace it. With a verdict it is refused              |
| Waits for a written report (`semantic_evaluation`)                          | A PASS report. To change the answer: a FAIL report, the corrected answer alone, then a PASS report  | An answer and a verdict together are refused. A correction sent before the FAIL is not saved         |

- **When both have run out,** send `retry` twice. The first opens the review, and the second says
  `Attempts Reset`.
- **The FAIL that uses the last attempt** keeps the first answer, even with a correction in the same
  call.
- **A review out of attempts on a step with no answer** takes `retry`, or the answer alone, which is
  saved. `skip` is refused until then, and afterwards goes on with that answer.
- **A step that waits for a written report** also takes a corrected answer alone after a failed
  `:: verify:` command, or while sections are missing. It uses no attempt, and the reply has a fresh
  report form. See [Verdicts and reminders](../guides/gates.md#verdicts-and-reminders).

### Which step a gate reviews

| Where the gate comes from                                                              | Steps it reviews     |
| -------------------------------------------------------------------------------------- | -------------------- |
| Written on a step: `>>a :: "criteria"`, `:: id:"…"`, or a chain step's `inlineGateIds` | That step only       |
| A `:: verify:` command typed on a step                                                 | That step only       |
| The step's own prompt: its `gateConfiguration.include`, or its category                | That step only       |
| The request's `gates` list, by the id of a registered gate                             | Every step           |
| The request's `gates` list, written out there or as a sentence, with no step named     | The first step       |
| A gate with `target_step_id`, `target_step_number` or `apply_to_steps`                 | The steps it names   |
| The framework                                                                          | Every step           |
| The saved chain itself: its `include` and its category, less its `exclude`             | The final step, once |

- **`exclude` on a step** removes a gate for that step alone, wherever the gate came from, except a
  gate the request's `gates` list names or writes out, and one typed on that step with `::`.
- **A registered gate first named on a later call** reviews the step that call answers and no other,
  also when it names a later one. A `target_step_id` or `target_step_number` for the step being
  answered, or for one already passed, is refused. To have a registered gate review later steps, name
  it on the call that starts the run. Naming it again later with another target changes nothing.
- **A position past the end of the run**, in `target_step_number` or `apply_to_steps`, reviews
  nothing, and the reply does not say so: with `apply_to_steps: [2, 9]` in a run of four, only step 2
  is reviewed. A `target_step_id` that names no step of the run is refused. An empty `apply_to_steps`
  counts as naming no step.
- **A saved chain's own gates** judge the finished output, in one review with the final step's
  gates. That step's prompt names them, and so does its review. The bundled
  `implementation_plan` includes `plan-quality`, which is reviewed on its fifth step and not on the
  four before it. A chain typed with symbols has no prompt of its own, so it has no such gates.
- **Which step is final** is decided when the run gets there. Steps added by a
  [`remainder`](#when-a-blocking-unknown-comes-up) take the gates with them to the new last step. An
  investigation step inserted before the final one does not. A chain used as a step inside a saved
  chain counts as one step, and that step holds the inner chain's gates.
- **An [investigation step](#steps-added-or-skipped-during-a-run)** added during the run gets the
  gates of the step its unknown names in `target_step_id`, and every registered gate the `gates` list
  names for every step. A gate with `apply_to_steps` reviews it when it stands at one of those
  positions. The reply that shows the step shows its gates and asks for the answer with its verdict.
  The server does not check its answer for framework sections, but the framework's review asks for
  them if the run's other steps have that review or the `gates` list names it. If the call that
  answers it also replaces the rest of the run, its gates are worked out again from the new steps.
- **When a step is replaced,** the gates and `:: verify:` commands set on it move to the new steps.
  A gate in the `gates` list that was aimed at the old step does not. The line that says the step was
  skipped names it. A later call that aims a gate at a replaced step gets a `Gate dropped:` line. See [Gates on a Replaced Step](../guides/gates.md#gates-on-a-replaced-step).
- **When a step is skipped,** its `:: verify:` command never runs and its own gates grade nothing. The
  line that says the step was skipped names them. See [A Check Belongs to Its
  Step](../guides/ralph-loops.md#a-check-belongs-to-its-step).

## When a run is finished

A run completes once its last answer is in and nothing holds it open: no review on any step, no
`:: verify:` command, and no detached step that still owes its report.

- **Decided once per call,** after the answer in that call is judged. An answer that opens a review
  cannot complete the run.
- **While the last step waits,** the reply says `→ Final step N/N — awaiting gate verdict`, and has
  no `Next:` line. After the PASS it says `✓ Chain complete`.
- **`notifications/chain/complete`** is sent on the call that finishes the run, and not before.
- **A `:: verify:` command that fails on the last step** leaves the run `working`. When a later run
  of the command passes, the chain can complete. A corrected `user_response`, sent alone, runs it
  again while attempts are left.
- **A command that passes on an answer whose sections fall short** does not release the step. The
  reply shows the command's result and asks for a correction, for the first answer and for later
  ones. A corrected answer that has the sections, or `skip` once the attempts are spent, shows the
  next prompt. On the last step it can finish the run and release its `loop:true` check.
- **The first step is recorded when the chain starts,** so
  `system_control(action:"execution_history")` counts it from the first reply.
- **After completion** the reply offers `Re-run`, and asks for no answer or verdict. That line holds
  the arguments, and the gates and checks typed in the command. Gates sent in the `gates` list are not
  on it, so send them again.

## Unknowns ledger

A step can record an open question as an `observation` beside its answer. Every later step is shown
the list:

```text
prompt_engine(
  chain_id:"chain-release_note#1",
  user_response:"- Search results now load 50 at a time, so long lists open faster.",
  observations:[{"type":"unknown_discovered", "id":"load-time", "statement":"Nobody has timed the new pages"}]
)
```

The next step's prompt then has this above it:

```text
### Unknowns Ledger

Unknowns declared so far in this run. Resolve blocking unknowns before proceeding where possible:

- **load-time**: Nobody has timed the new pages
```

"Discover" below is an observation of type `unknown_discovered`, and "resolve" is one of type
`unknown_resolved`.

| Observation                   | Effect                                                                                |
| ----------------------------- | ------------------------------------------------------------------------------------- |
| Discover, new id              | Adds an open entry, marked with the current step                                      |
| Discover, id already open     | Updates the statement and `blocking`. `discoveredAtStep` stays                        |
| Discover, id already resolved | Opens it again, marked with the current step, at the end of the list                  |
| Resolve, open id              | Closes the entry and records `resolution`, `resolutionStatement` and `resolvedAtStep` |
| Resolve, id already resolved  | Updates the entry. `resolvedAtStep` stays                                             |
| Resolve, id not in the ledger | Refused with an error                                                                 |

- **All or nothing.** One invalid observation refuses the whole call, and no entry changes.
- **In order.** A discover followed by a resolve of the same id in one call closes the entry.
- **Limit.** 200 entries per run.
- **What later steps see.** An "Unknowns Ledger" section: open blocking entries, then other open
  ones, then resolved ones in one line each. Templates can read it as `unknowns_ledger`, which is
  there only when the ledger has entries.

The parameter's shape is in [MCP Tools](mcp-tools.md#unknowns-ledger).

## Steps added or skipped during a run

An observation can add a step to a run that has started, or skip one it has not reached. MCP Tools
calls this [adaptive mutation](mcp-tools.md#adaptive-mutation). The server decides, by fixed rules.
The model declares what it found and never edits the steps itself.

| Observation                                                                              | Effect                                                          |
| ---------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `unknown_discovered` with `blocking:true`                                                | Adds one `investigate_unknown` step right after the current one |
| `unknown_resolved` with `resolution:"irrelevant"`, on an entry that has `target_step_id` | Skips that step, if the run has not reached it                  |

- **Where the step goes.** Always right after the step that declared the unknown. `target_step_id`
  does not move it; it only says which step a later skip applies to.
- **What cannot be skipped.** The current step, and any before it.
- **Every `irrelevant` gets a line.** `Skipped step 3 ...`, or `No step skipped (...)` with the reason:
  the unknown names no step, the step is not in the run, the run has already reached it, or it was
  already skipped. One call can skip several steps, and can skip one while a new blocking unknown adds
  another.
- **Limits.** One added step per unknown, and three in the run's plan, those already run included. An
  added step that a `remainder` replaced no longer counts. Past the limit the call still succeeds
  and adds nothing, and a run set to pause does not pause for that unknown. An unknown that is opened
  again counts as new, within the limit per run.
- **Several in one call.** Only the first blocking unknown gets a step. The others stay open, and
  the reply names them. Declaring one again on a later call adds its step.
- **When.** In the same call. The reply already shows the added step.
- **Skipped steps** keep their row, marked `milestone:"skipped"`, so they still count in the step
  total. They are never shown. The next step reads the answer of the last step that ran.
- **Added steps** use only their own definition: their own statement, the default attempt limit and
  no named output. Step totals, gate targets, the footer and what hooks read all follow the changed
  list.

The run's record counts both kinds, as `nodes_inserted` and `nodes_skipped`. See
[What is counted when a run ends](#what-is-counted-when-a-run-ends).

### What a run passes over

Four things let a run go on without a step or without a check. The first three say so in the reply in
one form, `Skipped <what> (<why>)`. `execution_history` records all four.

| What happened                                       | Line in the reply                                                           | In `execution_history`                                                                         |
| --------------------------------------------------- | --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| An unknown resolved `irrelevant` skips its step     | ``Skipped step 3 `review` (unknown `ttl` is irrelevant).``                  | A `skipped` row with the reason, and a `BYPASS` line for each check or gate that went with it  |
| A `remainder` replaces a step not yet run           | ``Skipped step 3 `review` (replaced by `draft`).``                          | The same                                                                                       |
| `gate_action:"skip"` lets go of a review or a check | `Skipped the gate review for step 1 (gate_action "skip"). It did not pass.` | A `BYPASS` line on the step's row. The step did run                                            |
| An advisory or informational gate gets a FAIL       | The review's own text                                                       | A `FAIL` line for each gate, marked `Disposition: advisory-cleared` or `informational-cleared` |

`gate_action:"skip"` skips a check on a step that ran. An `irrelevant` unknown skips the step itself.

A line and its row name the step by number and id. The number is the place it held when it was passed
over. Another step can hold that number later in the run, and the id stays with the step.

**A step stays skipped.** Opening its unknown again does not bring it back. To do
the work after all, send a `remainder`, which needs an open blocking unknown.

**Calls that are refused.** Unknowns are recorded before the rest of the call is judged, so an
`irrelevant` skips its step, and a new blocking unknown adds one, even when the `gate_action`,
`gate_verdict` or `remainder` sent with it is refused. The refusal says so:
`Nothing was recorded except the unknowns you sent and what they skipped.`, or `and the step they added.`
Gates sent with the call can be kept as well, and are then named as `the gates you sent`. A call
refused before its unknowns are read, such as `gate_action:"resume"` on a run that is not paused,
records none of them.

## When a blocking unknown comes up

An unknown sent with `blocking:true` also makes the run say what is blocked, which steps it affects
and what is left. Whether the run stops there depends on `pauseOnBlocking`, a boolean in the saved
chain's [`budget`](chain-schema.md#budget), `false` by default:

| The run declares        | What a blocking unknown does                                                                  |
| ----------------------- | --------------------------------------------------------------------------------------------- |
| Nothing (default)       | The investigation step is added and shown, with the notice beside it. The run keeps going     |
| `pauseOnBlocking: true` | The step is added, and the run holds without showing it until a `gate_action` clears the hold |

An open gate review comes first. While one is open, the hold cannot be cleared.

| To clear the hold | Send                                                  | Effect                       |
| ----------------- | ----------------------------------------------------- | ---------------------------- |
| Go on             | `gate_action:"resume"`                                | Shows the investigation step |
| Change the plan   | `gate_action:"accept_alternative"` with a `remainder` | Replaces the rest of the run |
| Stop              | `gate_action:"abort"`                                 | Ends the run                 |

A `gate_verdict` does not clear it, because no gate caused it. The reply lists the actions the run
accepts. Where the run is not held, answer the step, or send a `remainder` without a `gate_action`.

**Replacing the rest of the run.** `remainder` holds new steps as [Workflow IR](workflow-ir.md)
nodes. The caller writes them, and the server checks them against the same schema and limits as a
submitted workflow. They are recorded with `origin:'remainder'` and the unknown that led to them.
One is accepted per unknown, and an unknown that is opened again can have another. See
[MCP Tools](mcp-tools.md#blocking-unknown-interrupt).

**`affected_step_ids`** lists the steps that ledger entries name in `target_step_id`, and no others.
The server does not search step text for mentions of the unknown.

**Non-blocking unknowns** cause no notice and change no steps. The `Adaptive mutation decision` line
in the diagnostics records what was decided.

**In the run's record,** `interrupts_raised` counts blocking entries in the ledger, not how often
the notice was shown. `remainders_accepted` counts the unknowns that had one.

## What is counted when a run ends

When a run ends, the server writes these to its last row in `execution_records`:

- steps planned: every step the run held, those added, skipped and replaced included
- gate verdicts sent, and how many were FAIL
- unknowns opened and closed
- steps the server added, and steps skipped or replaced (`nodes_inserted`, `nodes_skipped`), over the
  whole run
- `interrupts_raised` and `remainders_accepted`

A run that fails part-way records the same facts as one that completes. The rows for single steps
leave them empty. The run's own rows are removed at the first start after its server stopped, so
this row is the only place these numbers last.

Nothing in the server acts on them, and no score is worked out from them. How they are shown, and
what each one counts, is in [MCP Tools](mcp-tools.md#run-telemetry-line).

## See also

- [Delegated steps](delegated-steps.md): steps given to another agent
- [Chain Schema](chain-schema.md): every field of `chainSteps`
- [Workflow IR](workflow-ir.md): send a multi-step run as structured data; it runs by these same
  rules
- [MCP Tools](mcp-tools.md): every `prompt_engine` parameter
- [How to pause a run, or move it](../guides/pause-or-move-a-run.md)
