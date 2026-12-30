<!-- diataxis: how-to -->

# How to hand a step to a sub-agent

This guide shows you how to give one step of a [chain](../concepts/chains-lifecycle.md) to a
separate agent. Use it when a fresh pair of eyes helps, such as a review, or when a long step would
fill up your main conversation.

In an ordinary chain the same Claude writes every answer, and by the second step it has read
everything before it. A handed-off step goes to an agent that gets that step's prompt, the answers
before it, and not your conversation.

## Before you start

- **Two prompts to chain.** The examples use `release_note` and `announcement` from
  [Chains](../concepts/chains-lifecycle.md#make-the-second-prompt).
- **A client that can start a sub-agent,** such as Claude Code. The server writes what the agent is
  told. Your client has to start it.
- **For the last two tasks, a saved chain,** such as `release_post` from [Keep the
  chain](../concepts/chains-lifecycle.md#keep-the-chain). You edit its `prompt.yaml`. Claude gives
  you the path when it saves the prompt.

## Hand over one step

1. **Write `==>` in place of `-->`** before the step you want to hand over, and send the line:

   ```text
   %clean >>release_note change:'Search results now load in pages of 50' ==> >>announcement
   ```

   The first step goes as usual. Where the second prompt would be, the server gives Claude a brief
   to pass on. Shortened:

   ```text
   EXECUTION BRIEF (sub-agent prompt — pass everything between these delimiters)
   ...
   Turn this release note into a two-sentence post for the people who use the software:

   - Search results now load 50 at a time, so long lists open faster.

   ### Result Contract

   Return your complete work product as plain text — it becomes the chain’s step output verbatim.
   ...
   HANDOFF RESULT
   node: n2
   ...
   END EXECUTION BRIEF
   ```

   The agent has your bullet and has never seen your conversation. It replies, and Claude sends the
   reply back to the server.

2. **Check that an agent did the work.** The chain ends with `✓ Chain complete (2/2)` either way,
   because the server cannot see whether your client started one. Look for the agent in the client:
   Claude Code shows an agent call between the two steps.

The bullet reaches the agent even if the prompt never asks for it. See
[Which answers the brief lists](../reference/delegated-steps.md#which-answers-the-brief-lists).

## Hand over a step of a saved chain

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

A chain waits for a handed-off step. With `await: run` it goes on while the agent works in the
background. The server calls this a **detached** step. Use it when the agent's answer can arrive
late. Here an agent checks the bullet while Claude writes the post, and you read the check before
you publish either one.

1. **Make the prompt for the agent.** This one is called `check_note` and takes `change`:

   ```text
   List every claim in the note that the change does not make.

   The change: {{change}}
   The note: {{previous_step_output}}
   ```

2. **Make sure the next step does not need the agent's answer.** `announcement` asks for the answer
   just before it, which would now be the check. Make a copy called `announce_note`, and write
   `{{step2_result}}` where it says `{{previous_step_output}}`. That is the
   [name of the first step's answer](../reference/chain-runs.md#what-a-step-can-read).

3. **Save a new chain called `release_checked`.** It takes `change`, as `release_post` does, and the
   check has `await: run`:

   ```yaml
   chainSteps:
     - promptId: release_note
       stepName: Note
     - promptId: check_note
       stepName: Check
       await: run # the run does not wait for this one
     - promptId: announce_note
       stepName: Post
   ```

4. **Run it by its name:**

   ```text
   %clean >>release_checked change:'Search results now load in pages of 50'
   ```

   Claude starts the agent and writes the post. If the post is done first, the server answers
   `Every step has run, but the run stays open`.

5. **Read what the agent found.** Its report can come after the post is written. For the bullet "so
   long lists open faster", one agent wrote:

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

6. **Say what to do about it.** The report changes nothing by itself. Read the note and the post
   beside it, because either one can still hold the claim. Then tell Claude:

   ```text
   Nobody timed it. Take it out of the note.
   ```

### When the post should wait for the check

If the check has to decide what the post says, let the chain wait. Write `delegated: true` in place
of `await: run`, and let `announce_note` ask for both answers:

```text
Turn this release note into a two-sentence post for the people who use the software. Leave out every claim the check lists.

The note: {{step2_result}}
The check: {{previous_step_output}}
```

Claude then writes the post with the agent's report in front of it.

## Troubleshooting

| You see                                                               | What it means                                                     | What to do                                                                                     |
| --------------------------------------------------------------------- | ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `the resume carries no trailer`                                       | The agent's reply came back without its last two lines            | Add the `HANDOFF RESULT` block shown in the refusal and send the reply again. Nothing was lost |
| `the run stays open until its detached node(s) report`                | Every step has run, and a background agent still owes its result  | Send its result when it finishes, or say "Stop the chain" to end the run without it            |
| A line saying a step was `marked complete`, where an answer should be | The step after a detached one asks for `{{previous_step_output}}` | Ask for an earlier answer by name, as in step 2 above                                          |
| Claude wrote the step itself                                          | The client did not start an agent                                 | Ask Claude to use a sub-agent for that step, or use a client that has them                     |

If you have to close the client while an agent still owes its result,
[pause the run first](pause-or-move-a-run.md#close-the-client-or-move-to-another-one), and take the
bullet with you. The post in `release_checked` asks for it by name, and after the move that place in
its prompt is empty. If the post is not written yet, say this where you go on:

```text
Resume the chain and write the post. Use the bullet I gave you where its prompt is empty.
```

## See also

- [Delegated steps](../reference/delegated-steps.md): what the brief holds, what a reply must
  contain, and every refusal
- [Subagent Model](../reference/chain-schema.md#subagent-model): how each client treats the model
  hint
- [Chains](../concepts/chains-lifecycle.md): what a run is
