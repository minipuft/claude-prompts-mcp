<!-- diataxis: how-to -->

# How to delegate a step to a sub-agent

Delegate a [chain](../concepts/chains-lifecycle.md) step when it needs a fresh pair of eyes, such as
a review, or when it is long enough to fill up your main conversation. The agent gets the step's
prompt and the earlier answers, and not your conversation. As in any chain, the prompt does not have
to ask for the answer before it.

## Before you start

- **Two prompts to chain.** The examples use `release_note` and `announcement` from
  [Chains](../concepts/chains-lifecycle.md#make-the-second-prompt).
- **A client that can start a sub-agent,** such as Claude Code. The server writes what the agent is
  told. Your client has to start it.
- **For the last two tasks, a saved chain,** such as `release_post` from [Keep the
  chain](../concepts/chains-lifecycle.md#keep-the-chain). You edit its `prompt.yaml`. Claude gives
  you the path when it saves the prompt.

## Delegate one step

1. **Write `==>` in place of `-->`** before the step you want to delegate, and send the line:

   ```text
   %clean >>release_note change:'Search results now load in pages of 50' ==> >>announcement
   ```

   The first step goes as usual. Where the second prompt would be, the server gives Claude a brief
   to pass on. Shortened:

   ```text
   EXECUTION BRIEF (sub-agent prompt — pass everything between these delimiters)
   ...
   Turn this release note into a two-sentence post for the people who use the software.

   ### Chain History (prior step outputs)

   #### Step 1: release_note

   - Search results now load 50 at a time, so long lists open faster.

   ### Result Contract

   Return your complete work product as plain text — it becomes the chain’s step output verbatim.
   ...
   HANDOFF RESULT
   node: n2
   ...
   END EXECUTION BRIEF
   ```

   Claude sends the agent's reply back to the server, with the `HANDOFF RESULT` lines at its end.

2. **Check that an agent did the work.** The chain ends with `✓ Chain complete (2/2)` either way,
   because the server cannot see whether your client started one. Look for the agent in the client:
   Claude Code shows an agent call between the two steps.

To choose where the bullet goes, write `{{input}}` in the prompt. It then stands there, and the brief
does not list it a second time. See
[Which answers the brief lists](../reference/delegated-steps.md#which-answers-the-brief-lists).

## Delegate a step of a saved chain

1. **Set `delegated: true` on the step** in the chain's `prompt.yaml`:

   ```yaml
   chainSteps:
     - promptId: release_note
       stepName: Note
     - promptId: announcement
       stepName: Post
       delegated: true
   ```

2. **Run the chain by its name:**

   ```text
   %clean >>release_post change:'Search results now load in pages of 50'
   ```

3. **Look for the agent call** between the two steps, as before.

To choose the model or the agent, see [Model
selection](../reference/delegated-steps.md#model-selection) and [Agent
selection](../reference/delegated-steps.md#agent-selection).

## Go on without waiting for the agent

A chain waits for a delegated step. With `await: run` it goes on while the agent works in the
background. The server calls this a **detached** step. Here an agent checks the bullet while Claude
writes the post, and you read the check before you publish either one.

1. **Make the prompt for the agent.** This one is called `check_note` and takes `change`. It has two
   texts to compare, so `{{input}}` marks which one is the note:

   ```text
   List every claim in the note that the change does not make.

   The change: {{change}}
   The note: {{input}}
   ```

2. **Save a new chain called `release_checked`.** It takes `change`, as `release_post` does. The check
   has `await: run`, and the post is given the note:

   ```yaml
   chainSteps:
     - promptId: release_note
       stepName: Note
     - promptId: check_note
       stepName: Check
       await: run # the run does not wait for this one
     - promptId: announcement
       stepName: Post
       inputMapping:
         input: step1_result # the note, not the check
   ```

   Without the last two lines, the post would be given the answer just before it. That is the check,
   which may not be back yet.

3. **Run it by its name:**

   ```text
   %clean >>release_checked change:'Search results now load in pages of 50'
   ```

   Claude starts the agent and writes the post. If the post is done first, the server answers
   `Every step has run, but the run stays open`.

4. **Read what the agent found.** For the bullet "so long lists open faster", one agent wrote:

   ```text
   The note makes one claim that the change does not make:

   - "so long lists open faster": The change says only that search results now load in pages of 50.
     It says nothing about speed, about opening lists, or about long lists benefiting.
   ...
   HANDOFF RESULT
   node: check
   ```

   Claude sends that to the server, which closes the run:

   ```text
   ✅ Chain complete — every step, including the detached ones, has reported.
   ```

5. **Say what to do about it.** The report changes nothing by itself, and the note and the post can
   both still hold the claim. Tell Claude:

   ```text
   Nobody timed it. Take it out of the note and the post.
   ```

### When the post should wait for the check

If the check has to decide what the post says, let the chain wait. Write `delegated: true` in place
of `await: run`. The post now needs both answers, so make it a prompt of its own, `announce_checked`:

```text
Turn this release note into a two-sentence post for the people who use the software. Leave out every claim the check lists.

The note: {{step1_result}}
The check: {{input}}
```

Use it for the last step, and leave out `inputMapping`. `{{input}}` is then the check, the answer just
before it.

## Troubleshooting

| You see                                                | What it means                                                             | What to do                                                                                     |
| ------------------------------------------------------ | ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `the resume carries no trailer`                        | The agent's reply came back without its last two lines                    | Add the `HANDOFF RESULT` block shown in the refusal and send the reply again. Nothing was lost |
| `the run stays open until its detached node(s) report` | Every step has run, and a background agent still owes its result          | Send its result when it finishes, or say "Stop the chain" to end the run without it            |
| `[CONTEXT PENDING]` where an answer should be          | The step was given the answer of a background agent that has not reported | Give it an earlier answer with `inputMapping`, as in step 2 above, or let the chain wait       |
| Claude wrote the step itself                           | The client did not start an agent                                         | Ask Claude to use a sub-agent for that step, or use a client that has them                     |

If you have to close the client while an agent still owes its result,
[pause the run first](pause-or-move-a-run.md#close-the-client-or-move-to-another-one) and keep its
token. After you resume, send the agent's result as usual.

## See also

- [Delegated steps](../reference/delegated-steps.md): what the brief holds, what a reply must
  contain, and every refusal
- [Subagent Model](../reference/chain-schema.md#subagent-model): how each client treats the model
  hint
- [Chains](../concepts/chains-lifecycle.md): a worked example
