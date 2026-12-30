<!-- diataxis: how-to -->

# How to pause a run, or move it

This guide shows you how to pause a [chain](../concepts/chains-lifecycle.md) part-way and go on with
it later, in the same client or another one. Use it when you want to talk a step over, close up for
the day, or carry on somewhere else.

Each step starts with what you say to Claude. Below it is the call Claude makes. If your client has
you call the tools yourself, send that call.

## Before you start

- **To go on in the same conversation,** you need nothing.
- **To go on after closing the client,** start it again in the same folder.
- **To go on in another client,** both clients have to share their saved runs. Set `MCP_WORKSPACE`
  to the same folder in both, and start both in the same project folder. [Where the Workspace Comes
  From](../reference/configuration.md#where-the-workspace-comes-from) says which folder a client
  uses now.

## Talk a step over, then go on

1. **Say "Pause the chain."**

   ```text
   prompt_engine(chain_id:"chain-release_note#1", gate_action:"pause")
   ```

   The reply says `Workflow Paused` and names the step. Until you resume, the server refuses any
   answer, so nothing you or Claude say can be taken for one.

2. **Say "Resume the chain."**

   ```text
   prompt_engine(chain_id:"chain-release_note#1", gate_action:"resume")
   ```

   Expected: `Workflow Resumed`, with the same step still waiting for its answer.

The `chain_id` is the whole name on the `Chain:` line, with the number at the end and any folder in
the middle, as in `chain-implementation_plan/plan_table#1`.

## Close the client, or move to another one

Do the first two steps before you leave. A run that was never paused is lost when its server stops.

1. **Say this in the client you are leaving:**

   ```text
   Pause the chain. Then give me its recovery token and every answer so far, so I can pick it up in a new session.
   ```

   ```text
   prompt_engine(chain_id:"chain-release_note#1", gate_action:"pause")
   ```

2. **Copy both somewhere you can reach later.** The token looks like `hnd_…`, and without it a new
   server cannot find the run. The answers have to come with you, because the server does not show
   them to the next client. For the release-note chain, there is one: the bullet. You can close the
   client now.

3. **Say this where you want to go on,** with your own token and answer:

   ```text
   Claim the paused chain with this token: hnd_…
   The answer to step 1 was: - Search results now load 50 at a time.
   ```

   ```text
   prompt_engine(claim_token:"hnd_…")
   ```

   The reply says `Paused Run Claimed`. It also holds a new token, because the one you sent is used
   up.

4. **Say "Resume the chain."** Two calls bring the step back, the second with the name alone:

   ```text
   prompt_engine(chain_id:"chain-release_note#1", gate_action:"resume")
   prompt_engine(chain_id:"chain-release_note#1")
   ```

   Expected: the waiting step's prompt. Where the bullet would be, it says:

   ```text
   **[CONTEXT INSTRUCTION]**: Use the response you produced for Step 1 (Release Note) wherever {{previous_step_output}} is referenced.
   ```

   That is the answer you brought. Claude writes the step from it, and the run goes on.

To move a run without pausing it, see [Claiming a run](../reference/chain-runs.md#claiming-a-run).

## End a run for good

Say "Stop the chain." This is not a pause: the run cannot be picked up again.

```text
prompt_engine(chain_id:"chain-release_note#1", gate_action:"abort")
```

## Troubleshooting

| You see                                         | What it means                                                                            | What to do                                                                                   |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `This call was refused and nothing changed`     | The run is paused                                                                        | Resume it, then send the answer again                                                        |
| `is a control call: send it with chain_id only` | An answer was sent together with the pause or resume                                     | Send the pause or resume alone, then the answer                                              |
| `Claim Refused` and `no run carries this token` | The token was used, replaced by a newer one, or is from a folder with another name       | Use the newest token, and start in the folder the run was paused in, or one of the same name |
| `Control Not Applied`                           | The run has ended, or it was paused on a server that has since closed                    | Claim it if you have its token. If not, send the chain again                                 |
| Nothing where the last answer should be         | The step has a gate, and was shown together with its review                              | Give Claude the last answer, as in step 3 of moving a run                                    |
| Nothing where an earlier answer should be       | The run was moved, and the prompt asks for that answer by name, as in `{{step2_result}}` | Tell Claude to use the answer you brought where the prompt is empty                          |
| `No stored execution blueprint found`           | This server does not hold the run                                                        | Claim it if you have its token. If not, send the chain again                                 |

## See also

- [Chains](../concepts/chains-lifecycle.md): what a run is
- [Pausing a run](../reference/chain-runs.md#pausing-a-run) and [Claiming a
  run](../reference/chain-runs.md#claiming-a-run): the exact rules, and what a pause does not stop
- [Pausing a Chain for Conversation](../reference/mcp-tools.md#pausing-a-chain-for-conversation):
  the packet a client or hook can read
- [Identity Scope](identity-scope.md): how a workspace keeps its runs apart
