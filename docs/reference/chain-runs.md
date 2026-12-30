<!-- diataxis: reference -->

# Chain runs

What the server does with a run, rule by rule. For what a chain is, see
[Chains](../concepts/chains-lifecycle.md). For steps given to another agent, see
[Delegated steps](delegated-steps.md).

| Your question                                      | Section                                                               |
| -------------------------------------------------- | --------------------------------------------------------------------- |
| How does a prompt read an earlier answer?          | [What a step can read](#what-a-step-can-read)                         |
| Why did the next step get the old answer?          | [After a correction](#which-answer-is-carried-after-a-correction)     |
| How do I hide an earlier answer from a later step? | [Visibility](#visibility-policy)                                      |
| Why was my chain refused, or a step not found?     | [Step references](#step-references-must-resolve)                      |
| How do I name a step so that it stays named?       | [Step identity](#step-identity)                                       |
| How do I continue a run, or find one?              | [Continuing a run](#continuing-a-run)                                 |
| Where is a run stored?                             | [Where a run is kept](#where-a-run-is-kept)                           |
| What exactly do a pause and a claim do?            | [Pausing](#pausing-a-run), [Claiming](#claiming-a-run)                |
| How do I stop a run for good?                      | [Stopping a run](#stopping-a-run)                                     |
| When does a gate hold a step, and what clears it?  | [Gate reviews](#gate-reviews)                                         |
| What does each way of correcting an answer do?     | [Corrections, case by case](#corrections-case-by-case)                |
| Which steps does a gate apply to?                  | [Which step a gate reviews](#which-step-a-gate-reviews)               |
| When is a run finished?                            | [When a run is finished](#when-a-run-is-finished)                     |
| How does a step record something it does not know? | [What a run does not know yet](#what-a-run-does-not-know-yet)         |
| Why did a step appear or disappear?                | [Steps added or skipped](#steps-added-or-skipped-during-a-run)        |
| Why did the run stop and ask?                      | [When a blocking unknown comes up](#when-a-blocking-unknown-comes-up) |
| What is counted when a run ends?                   | [What is counted](#what-is-counted-when-a-run-ends)                   |

## What a step can read

Steps run one at a time, in the order written, unless [edges](chain-schema.md#edges) reorder them.
A prompt's template can use:

| Write                              | You get                                                                      |
| ---------------------------------- | ---------------------------------------------------------------------------- |
| `{{previous_step_output}}`         | The answer just before this step                                             |
| `{{step2_result}}`                 | The **first** step's answer. The number is one more than the step's position |
| `{{step_results}}`                 | Every answer so far, as a set. Take one with `{{step_results["1"]}}`         |
| `{{outputs.bullet}}`               | The answer of the step that declares `outputMapping: { bullet: output }`     |
| An argument the chain itself takes | Its value, in every step                                                     |

`{{step1_result}}` is always empty. The first answer is `{{step2_result}}`.

`{{previous_step_output}}` is blank when a step is shown together with its own
[gate review](#gate-reviews): when you ask for the step again with `chain_id` alone, when its answer
opens the review, and from the start if a gate on it needs a written report. `{{step2_result}}` is
filled in there too.

`inputMapping` on a step gives an earlier answer to an ordinary argument:

```yaml
chainSteps:
  - promptId: release_note
    stepName: Note
  - promptId: shorten # its template reads {{text}}
    stepName: Short
    inputMapping:
      text: step2_result
```

The right-hand side is a name from the table, without the braces. `previous_step_output` does not
work there, because it is filled in after the mapping. A name the server does not find leaves the
argument empty, with no warning. So does an argument that the step needs and neither the chain nor
the step's own [`args`](chain-schema.md#step-args) supplies.

### Which answer is carried after a correction

The next step reads the correction only if the server saved it. Otherwise it reads the first answer,
and the server may not warn you. To have it saved, send the whole corrected answer and a PASS in one
call:

```text
prompt_engine(
  chain_id:"chain-release_note#1",
  user_response:"- Search results now load 50 at a time.",
  gate_verdict:{"overall":"PASS", "rationale":"The claim about speed is gone", "reminders":{}}
)
```

Two replies ask for something else first:

| The reply says                                                  | Send this first                                                                                                                |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `Retry Limit Reached` or `Maximum Attempts Reached`             | `gate_action:"retry"`, alone. A step can run out of both. Send it once for each: the second reply says `Attempts Reset`        |
| `To change work, submit FAIL against the captured output first` | The FAIL it asks for, then the corrected answer alone. See [Verdicts and reminders](../guides/gates.md#verdicts-and-reminders) |

What happens when a correction is sent another way is under
[Corrections, case by case](#corrections-case-by-case).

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

| Item                   | What is withheld                                                                                                                                                                    |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `previous_step_output` | `{{previous_step_output}}` and `{{previous_step_result}}`. The step reads a `**[CONTEXT WITHHELD]**` line in their place, and a delegated step's brief has no entry for that answer |
| `chain_history`        | `step_results`, `previous_step_results`, `step{N}_result` and `outputs.*`. They are removed before `inputMapping` runs, so a mapping cannot bring one back under another name       |
| `unknowns_ledger`      | The [Unknowns Ledger](#what-a-run-does-not-know-yet) section, in ordinary steps and in gate reviews. It is left out whole, not summarized                                           |

- `withhold` applies to every **later** step. It does not affect the step that declares it.
- `expose` on a later step lifts the withholding for that step alone. Exposing an item nobody
  withheld does nothing.
- A chain with no `visibility` withholds nothing.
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

## Continuing a run

A run goes on when its answer is sent with its name:

```text
prompt_engine(chain_id:"chain-release_note#1", user_response:"- Search results now load 50 at a time.")
```

The reply holds the next prompt, and ends with the run's name, its place and the next call:

```text
Turn this release note into a two-sentence post for the people who use the software:

- Search results now load 50 at a time.
...
Chain: chain-release_note#1
→ Progress 2/2
Next: chain_id="chain-release_note#1", user_response="<your step output>"
```

| Question                        | Answer                                                                                                                                                                                                                                                                                        |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| How do I continue a run?        | Send `chain_id` and `user_response`. Without `chain_id` the call is an error                                                                                                                                                                                                                  |
| Which name do I send?           | The whole one, including any folder and the number: `chain-implementation_plan/plan_table#1`. Numbers start at `#1`. A numbered name that matches no run is an error, and the server does not look for a near match. A name without a number matches only a stored run with exactly that name |
| What is open now?               | `system_control(action:"session", operation:"list")`. With [Identity Scope](../guides/identity-scope.md) set up, a workspace sees only its own runs                                                                                                                                           |
| What if I send the chain again? | A second run starts with the next number, and the first stays where it was. `force_restart` does the same                                                                                                                                                                                     |
| What if the run is finished?    | The reply says it is already complete, and nothing reopens. A cancelled run says `Chain run was cancelled. Nothing in this call was saved.`                                                                                                                                                   |
| What if the server stops?       | A run that was not paused cannot be continued, even if a [detached step](delegated-steps.md#detached-steps-await-run) still owes its result. A [paused](#pausing-a-run) one can                                                                                                               |

The parameters this page uses. Each is optional in the schema, and
[MCP Tools](mcp-tools.md) has the full list:

| Parameter       | Type    | What it is for                                                      |
| --------------- | ------- | ------------------------------------------------------------------- |
| `chain_id`      | string  | Names the run                                                       |
| `user_response` | string  | The step's answer                                                   |
| `gate_verdict`  | object  | The result of a [gate review](#gate-reviews)                        |
| `gate_action`   | enum    | `pause`, `resume`, `abort`, `retry`, `skip` or `accept_alternative` |
| `handoff`       | boolean | Asks for a token that [moves the run](#claiming-a-run)              |
| `claim_token`   | string  | Takes over the run the token belongs to                             |
| `observations`  | array   | [What the step does not know](#what-a-run-does-not-know-yet)        |
| `remainder`     | object  | New steps [in place of the rest](#when-a-blocking-unknown-comes-up) |

## Where a run is kept

In a SQLite database, `runtime-state/state.db`. A run's rows belong to the server process that owns
it and go when that server is gone. A paused run outlives its server. Python hooks and other outside
readers use the `chain_sessions` table, a copy made in the same transaction as the run itself. The
tables, their owners and their scope are in
[SQLite Persistence](../architecture/sqlite-persistence.md).

## Pausing a run

`gate_action:"pause"` stops a run from taking answers. The steps are in
[How to pause a run, or move it](../guides/pause-or-move-a-run.md).

| Rule                 | What the server does                                                                                                                                                                                                                                                                                |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| What is recorded     | `{kind:"conversation", nodeId, pausedAt}` and a recovery token. The current step, the answers, open reviews and their attempts, a pending `:: verify:` command and an owed detached report stay as they were                                                                                        |
| Sent alone           | A `pause` or `resume` sent with `user_response`, `gate_verdict`, [`remainder`](#when-a-blocking-unknown-comes-up), `observations`, `command`, `workflow`, `force_restart`, `handoff`, `claim_token`, `inputs` or `gates` is refused, and nothing changes. An empty string or `false` counts as sent |
| While paused         | Every other workflow call on the run is refused, with how to resume or abort. Reading is allowed: `system_control` session list and inspect, and the session resources, show the pause and what the run still owes                                                                                  |
| Pausing again        | Keeps the original pause                                                                                                                                                                                                                                                                            |
| Busy                 | A pause while another request on the run is still being handled is refused. It can be sent again                                                                                                                                                                                                    |
| Resume               | Clears the pause and returns the step or review the run already owed. It takes no answer and moves nothing. If the run is also held on a [blocking unknown](#when-a-blocking-unknown-comes-up), that hold remains and needs its own answer                                                          |
| Abort                | Ends a paused run like any other                                                                                                                                                                                                                                                                    |
| A run that has ended | Pausing or resuming it is refused as an error (`run-terminal`)                                                                                                                                                                                                                                      |
| Ending by itself     | Never. A timer, a reconnect, compaction and a restart all leave the pause in place                                                                                                                                                                                                                  |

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

| Rule                      | What the server does                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Token                     | Works once. It is sent without a run name, because two scopes sharing one database can each hold a `chain-research#1`                                                                                                                                                                                                                                                                                                                     |
| The last answer           | Is not shown to the new client, so whoever claims the run has to bring it. Where the step's prompt has `{{previous_step_output}}`, the server writes `Use the response you produced for Step 1`                                                                                                                                                                                                                                           |
| Answers asked for by name | Are left empty, with no warning, if they were given before the claim: `{{step2_result}}`, `{{outputs.bullet}}` and whatever `inputMapping` takes from them. Answers given after the claim are filled in                                                                                                                                                                                                                                   |
| Without a pause           | The token goes when the first client's server is gone and a new one starts. Only a paused run waits for its token                                                                                                                                                                                                                                                                                                                         |
| A running chain           | The new owner is recorded and the token is used up in one step. The same call then returns the current step                                                                                                                                                                                                                                                                                                                               |
| A paused run              | The claim changes the owner and stops there. The run is still paused, and the reply holds a new token, so it can be recovered again after another restart                                                                                                                                                                                                                                                                                 |
| The first client          | Can go on answering until the claim lands. It keeps its copy until the next time it saves. It then finds the run is no longer its own and drops it                                                                                                                                                                                                                                                                                        |
| Refused claims            | A run that has ended, or that this server cannot run, is refused before anything moves. The owner and the token stay as they were                                                                                                                                                                                                                                                                                                         |
| Two claims at once        | Only the one whose change was saved is told it succeeded                                                                                                                                                                                                                                                                                                                                                                                  |
| Scope                     | A request with a scope must match the run's. If it does not, the claim is refused, and the token can be used from the right scope. For a paused run, a claim from another organization, workspace or scope is answered as an unknown token                                                                                                                                                                                                |
| How scope is worked out   | As for any request: launch defaults apply when no headers are sent, and always apply where overriding them is locked or disabled. By default the workspace is [the name of the project folder](../guides/identity-scope.md#derived-project-scope), not its path: `CLAUDE_PROJECT_DIR` if it is set, or else the folder the server starts in. A new server matches from any folder of that name, and is refused from one with another name |

A claim never changes the run's workspace. A request with no scope can read runs from every scope,
which does not relax the storage or ownership checks.

## Stopping a run

`prompt_engine(chain_id:"...", gate_action:"abort")` needs nothing else: no command, answer, step or
spent attempts. It works on running and paused runs, and on any review or detached step.

| The run is                                 | Reply to an abort                                                              |
| ------------------------------------------ | ------------------------------------------------------------------------------ |
| Open                                       | Cancelled. `runStatus` becomes `cancelled`, and its answers and files are kept |
| Already cancelled                          | Cancelled, as before. Sending it twice does no harm                            |
| Completed, failed, missing or out of scope | Not applied, and nothing changes                                               |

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

| Review                   | Opens when                                                                  | What it judges, and how to answer                                                                                                                                                        |
| ------------------------ | --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A chain step's review    | The step is shown, if it has gates                                          | The answer to that step. Send the answer first and the `gate_verdict` on the next call to use the recorded check results. A review without semantic criteria also takes both in one call |
| A structural review      | An answer lacks a section its framework requires, or a section is too short | The answer that was sent. The run stays on that step until a `gate_verdict` passes the review, or it is skipped once its attempts are spent.                                             |
| A detached step's review | Its late report arrives, not when its brief is shown                        | The report. The verdict is sent with the report's `HANDOFF RESULT` lines as `user_response`. See [Detached steps](delegated-steps.md#detached-steps-await-run)                           |
| The final step's review  | The final step is shown, if it has gates                                    | The last answer. The run stays open past its last step and completes on the call that closes the review                                                                                  |

- **Blocking gates** hold the step when an answer arrives without a verdict, or with a FAIL. A PASS
  that is accepted clears the review, and the run moves on once it has the answer.
- **A structural review** accepts the answer as it is on a PASS sent alone. A changed answer sent
  with a PASS has its sections graded again. If they still fall short, the step stays held and no
  attempt is used.
- **Advisory and informational gates** let the run move on after a FAIL, with a warning, once it has
  the answer. A verdict without the answer does not move it.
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

| `gate_action` | Effect                                                                                                                                                                                 |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `"retry"`     | Sets the attempts back to the start and opens the review for another verdict                                                                                                           |
| `"skip"`      | Closes the review without a verdict. If nothing else holds the run, it shows the next prompt, or finishes at the end. A detached step's result stands. Refused while attempts are left |
| `"abort"`     | Stops the whole run. Works at any time, not only here                                                                                                                                  |

### Corrections, case by case

[Which answer is carried after a correction](#which-answer-is-carried-after-a-correction) has the
call that works. This is what the other calls do. "Saved" means the later steps read the correction.
"First kept" means they read the answer it was meant to replace. A `:: verify:` command is a shell
check that has to pass.

| What holds the step                                                        | Sent alone                                                      | Sent with a PASS                                | Sent with a FAIL                                  |
| -------------------------------------------------------------------------- | --------------------------------------------------------------- | ----------------------------------------------- | ------------------------------------------------- |
| A failed `:: verify:` command with attempts left                           | Saved                                                           | Saved                                           | Saved if the step has a gate review, else refused |
| A gate review with a check the server runs (`shell_verify`, `script_tool`) | Saved                                                           | Saved                                           | Saved                                             |
| A gate review with reminders only                                          | First kept, unless a FAIL was sent on its own after that answer | Saved                                           | Saved                                             |
| A structural review, with no gate review                                   | First kept                                                      | Saved, and its sections are graded again        | First kept                                        |
| A review with no attempts left                                             | First kept                                                      | Refused                                         | Refused                                           |
| A `:: verify:` command with no attempts left                               | First kept                                                      | First kept. Saved if the step has a gate review | Refused. Saved if the step has a gate review      |

- **When a step has run out of both,** a correction sent with a verdict is refused, as for the
  review alone. After one `gate_action:"retry"` the review is open again and the command is not.
- **The FAIL that uses a review's last attempt** keeps the first answer, even with a correction in
  the same call. `gate_action:"retry"` opens the review again, and it then takes one.
- **A correction sent alone** to a step with a gate review leaves the review open. The
  `gate_verdict` goes on the next call.
- **The reply to a correction sent with a PASS** to an open review names the step it was saved for:
  `Saved the corrected answer for step 1.` The next step is answered in a separate call. A step with
  no review saves the correction without that line.
- **When a `:: verify:` command is out of attempts and the step also has a gate review,** a
  correction sent with a verdict is saved, but the command does not run on it.
- **A gate that needs a written report** (`semantic_evaluation`) refuses a changed answer sent with
  a verdict. After a failed `:: verify:` command, a correction sent alone is saved and gets a fresh
  report form. The other cases are in [Verdicts and
  reminders](../guides/gates.md#verdicts-and-reminders).

### Which step a gate reviews

| Where the gate comes from                                                              | Steps it reviews     |
| -------------------------------------------------------------------------------------- | -------------------- |
| Written on a step: `>>a :: "criteria"`, `:: id:"…"`, or a chain step's `inlineGateIds` | That step only       |
| The step's own prompt: its `gateConfiguration.include`, or its category                | That step only       |
| The request's `gates` list, with no step named                                         | Every step           |
| A gate with `target_step_id`, `target_step_number` or `apply_to_steps`                 | The steps it names   |
| The framework                                                                          | Every step           |
| The saved chain itself: its `include` and its category, less its `exclude`             | The final step, once |

- **Example.** In `>>a --> >>b --> >>c`, where only `b`'s prompt includes `code-quality`, that gate
  is shown and reviewed on `b` alone. Another step has it too if its own prompt supplies it.
- **`exclude` on a step** removes a gate for that step alone, wherever the gate came from, except a
  gate the caller named in `gates`.
- **A saved chain's own gates** judge the finished output, in one review with the final step's
  gates. That step's prompt names them, and so does its review. The bundled
  `implementation_plan` includes `plan-quality`, which is reviewed on its fifth step and not on the
  four before it. A chain typed with symbols has no prompt of its own, so it has no such gates.
- **Which step is final** is decided when the run gets there. Steps added by a
  [`remainder`](#when-a-blocking-unknown-comes-up) take the gates with them to the new last step. An
  investigation step inserted before the final one does not. A chain used as a step inside a saved
  chain counts as one step, and that step holds the inner chain's gates.
- **An [investigation step](#steps-added-or-skipped-during-a-run)** added during the run gets the
  gates that reach every step, and those of the step its unknown names in `target_step_id`. It is
  not checked for framework sections. If the call that answers it also replaces the rest of the run,
  its gates are worked out again from the new steps.
- **A gate on a step that is skipped** never runs.

## When a run is finished

A run completes once its last answer is in and nothing holds it open: no review on any step, no
`:: verify:` command, and no detached step that still owes its report. A chain with no gates
completes without a verdict.

- **Decided once per call,** after the answer in that call is judged. An answer that opens a review
  cannot complete the run.
- **While the last step waits,** the reply says `→ Final step N/N — awaiting gate verdict`, and has
  no `Next:` line. After the PASS it says `✓ Chain complete`.
- **`notifications/chain/complete`** is sent on the call that finishes the run, and not before.
- **A `:: verify:` command that fails on the last step** leaves the run `working`. When a later run
  of the command passes, the chain can complete. A corrected `user_response`, sent alone, runs it
  again.
- **A command that passes on an answer whose sections fall short** does not release the step. The
  reply shows the command's result and asks for a correction, for the first answer and for later
  ones. Passing that review, or skipping it once its attempts are spent, shows the next prompt. On
  the last step it can finish the run and release its `loop:true` check.
- **The first step is recorded when the chain starts,** so
  `system_control(action:"execution_history")` counts it from the first reply.
- **After completion** the reply offers `Re-run`, and asks for no answer or verdict.

## What a run does not know yet

A step can answer and still leave something open, such as a claim nobody has checked. Sent as
`observations` beside the answer, it goes on a list called the **unknowns ledger**, and every later
step is shown that list:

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
- **What cannot be skipped.** The current step, and any before it (`target-passed`).
- **Limits.** One added step per unknown and three per run. Past the limit the call still succeeds
  and adds nothing. An unknown that is opened again counts as new, within the limit per run.
- **Several in one call.** Only the first blocking unknown gets a step. The others stay open, and
  the reply names them. Declaring one again on a later call adds its step.
- **When.** In the same call. The reply already shows the added step.
- **Skipped steps** keep their row, marked `milestone:"skipped"`, so they still count in the step
  total. They are never shown.
- **Added steps** use only their own definition: their own statement, the default attempt limit and
  no named output. Step totals, gate targets, the footer and what hooks read all follow the changed
  list.

The run's record counts both kinds, as `nodes_inserted` and `nodes_skipped`. See
[What is counted when a run ends](#what-is-counted-when-a-run-ends).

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

- steps planned and steps executed
- gate verdicts sent, and how many were FAIL
- unknowns opened and closed
- steps added and skipped (`nodes_inserted`, `nodes_skipped`)
- `interrupts_raised` and `remainders_accepted`

A run that fails part-way records the same facts as one that completes. The rows for single steps
leave them empty. The run's own tables are deleted when its server exits, so this row is the only
place these numbers last.

Nothing in the server acts on them, and no score is worked out from them. How they are shown, and
what each one counts, is in [MCP Tools](mcp-tools.md#run-telemetry-line).

## See also

- [Delegated steps](delegated-steps.md): steps given to another agent
- [Chain Schema](chain-schema.md): every field of `chainSteps`
- [Workflow IR](workflow-ir.md): send a multi-step run as structured data; it runs by these same
  rules
- [MCP Tools](mcp-tools.md): every `prompt_engine` parameter
- [How to pause a run, or move it](../guides/pause-or-move-a-run.md)
