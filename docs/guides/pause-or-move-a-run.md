<!-- diataxis: how-to -->

# How to pause a run, or move it

Pause a [chain](../concepts/chains-lifecycle.md) when you want to talk a step over, close up for the
day, or carry on in another client. Before you close the client, save the run's recovery token:
without it, a new session cannot find the run.

Each step starts with what you say to Claude. Below it is the call Claude makes. If your client has
you call the tools yourself, send that call.

## Before you start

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
   answer.

2. **Say "Resume the chain."**

   ```text
   prompt_engine(chain_id:"chain-release_note#1", gate_action:"resume")
   ```

   Expected: `Workflow Resumed`, with the same step still waiting for its answer.

The `chain_id` is everything after `Chain:` in a reply, with the number at the end and any folder in
the middle, as in `chain-implementation_plan/plan_table#1`.

## Close the client, or move to another one

Do the first two steps before you leave. A run that was never paused is lost when its server stops.

1. **Say this in the client you are leaving:**

   ```text
   Pause the chain and give me its recovery token, so I can pick it up in a new session.
   ```

   ```text
   prompt_engine(chain_id:"chain-release_note#1", gate_action:"pause")
   ```

2. **Copy the token somewhere you can reach later.** It looks like `hnd_…`. You can close the client
   now.

3. **Say this where you want to go on,** with your own token:

   ```text
   Claim the paused chain with this token: hnd_…
   ```

   ```text
   prompt_engine(claim_token:"hnd_…")
   ```

   The reply says `Paused Run Claimed`. It also holds a new token, because the one you sent is used
   up.

4. **Say "Resume the chain."** Two calls bring the step back, the second with the `chain_id` alone:

   ```text
   prompt_engine(chain_id:"chain-release_note#1", gate_action:"resume")
   prompt_engine(chain_id:"chain-release_note#1")
   ```

   Expected: the waiting step's prompt, with the answers from before the move in it:

   ```text
   Turn this release note into a two-sentence post for the people who use the software:

   - Search results now load 50 at a time, so long lists open faster.
   ```

To move a run without pausing it, see [Claiming a run](../reference/chain-runs.md#claiming-a-run).

## End a run for good

Say "Stop the chain." To run it again, send its first line again.

```text
prompt_engine(chain_id:"chain-release_note#1", gate_action:"abort")
```

## Troubleshooting

| You see                                         | What it means                                                                      | What to do                                                                                   |
| ----------------------------------------------- | ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `This call was refused and nothing changed`     | The run is paused                                                                  | Resume it, then send the answer again                                                        |
| `is a control call: send it with chain_id only` | An answer was sent together with the pause or resume                               | Send the pause or resume alone, then the answer                                              |
| `Claim Refused` and `no run carries this token` | The token was used, replaced by a newer one, or is from a folder with another name | Use the newest token, and start in the folder the run was paused in, or one of the same name |
| `Control Not Applied`                           | The run has ended, or it was paused on a server that has since closed              | Claim it if you have its token. If not, send the chain again                                 |
| `No stored execution blueprint found`           | This server does not hold the run                                                  | Claim it if you have its token. If not, send the chain again                                 |

A claim gives you a newer token, and so does asking a paused run for a `handoff`.

## See also

- [Chains](../concepts/chains-lifecycle.md): a worked example
- [Pausing a run](../reference/chain-runs.md#pausing-a-run) and [Claiming a
  run](../reference/chain-runs.md#claiming-a-run): the exact rules, and what a pause does not stop
- [Pausing a Chain for Conversation](../reference/mcp-tools.md#pausing-a-chain-for-conversation):
  the packet a client or hook can read
- [Identity Scope](identity-scope.md): how a workspace keeps its runs apart
