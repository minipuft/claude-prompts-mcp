# Chains: Lifecycle & Concepts

Chains break complex workflows into steps that run one at a time, threading context from each step to the next.

## Why This Matters

| Problem                | Solution         | Result                                |
| ---------------------- | ---------------- | ------------------------------------- |
| **Cognitive Overload** | Discrete Steps   | Higher accuracy on complex tasks      |
| **Lost Context**       | State Management | Data flows cleanly from A to B        |
| **Black Box**          | Visible Progress | User sees/verifies intermediate steps |

> [!TIP]
> **Want to build one?** The [Chain Authoring Example](../guides/chain-authoring-example.md) walks through a real 4-step docs-to-skills pipeline.

---

## How a Chain Executes

The server tracks your workflow across steps — saving results, checking dependencies, and advancing to the next step automatically.

### 1. Create Session

User invokes a chain (`>>research_chain`). The server creates a session ID (`chain-research#123`) to track progress.

### 2. Resolve Step Order

Steps execute sequentially in the order defined.

- Step A: Runs first.
- Step B: Receives A's output via `inputMapping`.
- Step C: Receives B's output via `inputMapping`.

### 3. Run Step

The server tells the client: "Run Step A".
Client runs the prompt → returns output.

### 4. Save & Advance

Server saves the output to the session. Checks dependencies: "Step B is now unblocked."

### 5. Repeat

Repeat until all steps complete.

---

## Step References Must Resolve

Every `chainSteps[].promptId` names a prompt the server can serve, in the form the registry serves
it under: bare (`readme_improver`) for a top-level prompt, `parent/step` for a nested one.

Three boundaries check that, and they answer the same way:

| Boundary                               | Behaviour                                                                                                                                                                                        |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `resource_manager` `create` / `update` | **Refuses the write**, one addressed line per bad step (`step 2 references unknown promptId 'run_smoke_tests'`). Nothing is written, nothing is scaffolded, and no version is consumed           |
| Startup and hot reload                 | One `WARN` per broken chain, carrying `{chainId, unresolvedSteps:[{stepIndex, promptId}]}`. The chain still loads and is still served — the run refuses at the step, not the whole catalog       |
| `npm run validate:prompts` (CI)        | Fails, naming each chain and step position. It resolves against the ONE root it is pointed at, so an overlay chain referencing a bundled prompt is checked at load, where both roots are visible |

One exemption, and only at the write: a step named `<chainId>/<step>` is accepted even when nothing
is registered under it, because the same call scaffolds that directory. The exemption is exactly one
level deep — `my_chain/phase/step` is refused, because the scaffold does not create that either.

```yaml
# Accepted: `readme_improver` exists; `my_chain/summarize` is scaffolded by this write
id: my_chain
chainSteps:
  - promptId: readme_improver
    stepName: "Improve (1/2)"
  - promptId: my_chain/summarize
    stepName: "Summarize (2/2)"
```

---

## Session Management

Chains persist across messages. You don't need to feed the entire history back to the model.

- **Storage**: SQLite database (`runtime-state/state.db`) — a per-run row in `chain_runs` (header
  facts: chain id, run owner, status, current node) plus one row per step in `chain_run_nodes`
  (position, prompt, step lifecycle), both PID-scoped to the owning server process. `chain_sessions`
  is a derived read-projection of those two tables, rebuilt in the same transaction — the row
  Python hooks and cross-language consumers actually read.
  `workspace_id` on these storage rows is the server's launch namespace;
  `continuity_scope_id` identifies the request's run scope. Neither replaces process ownership
  in `run_owner_pid`. A request with no scope reads runs unfiltered by scope.
  A run paused for conversation is the one exception to PID scoping: it outlives its owner
  ([Pausing a Run for Conversation](#pausing-a-run-for-conversation)).
- **Resume**: Just provide `chain_id` + `user_response`.
  Preserve the full returned token, such as `chain-implementation_plan/plan_table#1`,
  including namespace segments and the run suffix. Reference admission does not normalize
  existing stored tokens; new-run reservation chooses its own number, starting at `#1`.
  A numbered token that names no run does not fall back to another run or to the id without
  its number. A token without a run number addresses only a stored row with exactly that id.
- **Debug**: Use `system_control(action: "status")` to inspect active sessions.

### Automatic Resume

The MCP server recognizes active sessions. If you reply to a chain step, it automatically routes your response to the running session, restoring the execution context.

Resuming a run that already completed returns an "already complete" notice instead of re-opening
it. An answer sent to a run that was cancelled is told so, with the number of steps the run had
moved past and any handed-off step whose worker never reported (not counted), and nothing in the call is saved. A run that failed on its start call answers with a
refusal that carries the failure. Resuming a run parked on its final step without an explicit `chain_id` does not restart it
from step 1 — only an explicit `force_restart` does.

A run is not complete while a gate review on it is outstanding. When the final step's answer fails
its section check, the reply says `→ Final step N/N — awaiting gate verdict` and carries the review;
the run accepts the verdict on the next call, and the reply to a PASS says `✓ Chain complete`. A
completed run's reply, and a final step awaiting its verdict, carry no `Next:` line: there the review form
is the whole call to action.

A reply about a held step asks for one call, and its review form, its `Next:` line and any notice
above them name the same fields. Which call it is depends on where the step stands:

| The step                                               | The reply asks for                                                        |
| ------------------------------------------------------ | ------------------------------------------------------------------------- |
| has no answer yet                                      | the answer, with its verdict when the step has gates                      |
| failed its `:: verify:` check, attempts left           | the whole corrected answer, alone                                         |
| failed its `:: verify:` check, none left               | `gate_action: "retry"` or `"skip"`                                        |
| failed its review or a gate's check, or lacks sections | the whole corrected answer, with its verdict                              |
| has used every attempt of its review                   | `gate_action: "retry"` or `"skip"`; with no answer saved, `"retry"` alone |
| holds an answer nobody has judged                      | the verdict                                                               |

A gate judged by quoted evidence takes the answer and the verdict on separate calls, so there the
corrected answer is asked for alone. The replies to `pause`, `resume` and a claimed run name the
same call in words, one line for each step or worker that still owes something. Where a step has been
shown and has no review open yet, the line leaves the verdict to the step's own reply, which a call with
`chain_id` alone shows again. Replies name a sentence typed after `::` by the sentence. Its
generated `temp_…` id appears only in the list of ids `reminders` takes, beside the sentence.

> [!NOTE]
> Chain sessions are scoped per workspace when [Identity Scope](../guides/identity-scope.md) is configured. Each workspace sees only its own active chains.

---

### Handing a Run to Another Client

A run is owned by the conversation that started it and the server process serving that
conversation; nothing crosses clients implicitly. To continue a run from another client
(Codex, OpenCode, a different Claude Code conversation), the owner exports it and the
other side claims it:

```
prompt_engine(chain_id:"chain-research#1", handoff:true)   # owner: mints hnd_… token
prompt_engine(claim_token:"hnd_…")                         # other client: claims + resumes
```

The token is single-use and is the only key the claimer sends — run numbers are counted
per request continuity scope, so different scopes sharing one `state.db` can both hold
`chain-research#1`, and a claim by name could pick the wrong one. The claim rewrites the
row's owner and burns the token in one statement, then resumes the run in the same call so
the claimer receives the current step immediately. The donor keeps its copy until its next
persist, where it notices the row is no longer its own and retires it. A claim never
rewrites workspace scope. Terminal runs and runs without a compatible blueprint are refused
before transfer. A refused claim preserves the owner and token.
Only the committed transfer winner is acknowledged.

The claim uses the same identity policy as ordinary requests: launch defaults apply when
headers are absent, and locked or override-disabled configurations retain those defaults.
A meaningful request scope must match the run before its token is used; a scope refusal retains
the token and owner, so the original request scope can claim it. Request continuity is
separate from the launch storage namespace and process owner. An unfiltered scope reads runs
unfiltered by scope; it does not replace either storage or ownership checks.
A paused run is the exception to resuming in the same call: its claim stops at custody (below).

### Pausing a Run for Conversation

Sometimes the right next move is to talk a step through with the user rather than answer it.
Without a separate state, anything the model sends during that discussion would be captured as the
step's answer, graded, or used to advance the run. A conversation pause holds the run where it
stands. Both calls are control calls that carry `chain_id` and nothing else:

```
prompt_engine(chain_id:"chain-research#1", gate_action:"pause")    # hold the run
prompt_engine(chain_id:"chain-research#1", gate_action:"resume")   # end the hold
```

A pause changes none of the run's facts: the current step, captured answers, open reviews and
their attempt counts, a pending shell verification and an owed detached report all stay as they
were. It records `{kind:"conversation", nodeId, pausedAt}` beside them, plus a recovery token.

- **Control calls only.** A `pause` or `resume` sent with `user_response`, `gate_verdict`,
  `remainder`, `observations`, `command`, `workflow`, `force_restart`, `handoff`, `claim_token`,
  `inputs` or `gates` is refused before anything changes. Presence decides, so an empty
  string or `false` still counts as sent.
- **While paused**, every other workflow call on the run is refused with the resume-or-abort
  instruction, and nothing changes. Reads are allowed: `system_control` session list and inspect,
  and the session resources, show the pause and what the run still owes, and reading does not
  touch the run. Pausing again is idempotent and keeps the original pause.
- **Busy.** A pause while a request on the run is still in flight is refused as retryable.
- **Resume** clears only the pause and returns the step or review the run already owed,
  unchanged. It captures, grades and advances nothing; answer the owed step in a separate call.
  When the run is also held on a [blocking unknown](#blocking-unknown-interrupt), the first
  resume clears the conversation pause and the unknown hold remains.
- **Abort** ends a paused run like any other. Pausing or resuming a completed, failed or
  cancelled run is refused as an error (`run-terminal`). Nothing resumes a pause implicitly: not
  a timer, a reconnect, compaction or a restart.

**Recovery when the server stops.** The pause reply's text carries a single-use recovery token
(`Recovery token: hnd_…`). Pausing keeps a handoff token the run already has, or mints one. A
paused run outlives its server: startup cleanup of a dead owner, the inactivity sweep and run
history pruning all keep a nonterminal paused run, though they still remove an ordinary one. A new
server does not take the run over by itself. Claim it from the scope it was paused in:

```
prompt_engine(claim_token:"hnd_…")
```

The claim stops at custody. The claiming server now holds the run, still paused, with nothing
rendered or advanced, and the reply carries a fresh successor token, so the run stays recoverable
through a second restart. The token you sent is spent. A claim from another organization,
workspace or continuity scope is answered as an unknown token and changes nothing. Scope resolves
the way run creation resolves it: a default launch derives its workspace from the working
directory, so a replacement started in the same directory matches. Then resume or abort as usual.

**Limits.** A pause changes server state only. It does not stop a shell command already running
(a `shell_verify` check or a script tool) or an external or detached worker. A late detached
result stays owed and can be submitted only after resume. The plugin hooks that act on a pause
([hooks/README.md](../../hooks/README.md)) were measured against the payload Claude Code hands a
PostToolUse hook; no other client behavior is claimed.

Evidence: real STDIO and HTTP processes in
[`structured-gate-verdict-flow.test.ts`](../../server/tests/integration/gates/structured-gate-verdict-flow.test.ts)
and the `conversation-pause-*` cases in
[`chain-lifecycle.yaml`](../../server/tests/e2e/conformance/chain-lifecycle.yaml).

## Step Identity

Each step in a chain has a stable node id, not just a position. Internally, steps are addressed by
this id — integer step numbers (`current_step`/`total_steps` in the hook dict, `chain_sessions`
state-blob keys, the `v_execution_status` view) are a **derived projection** computed from the node
id at those three boundaries.

- **YAML chains**: a step may declare `id:` explicitly (kebab-case, unique within the chain). When
  omitted, the id defaults to a slug of `stepName`.
- **Symbolic chains** (`>>step1 --> >>step2`, no YAML): the parser mints frozen `n1`, `n2`, …
  ids once at parse time. These never renumber for the life of the run.

Gates may target a step by `target_step_id` in addition to `target_step_number` — see
[MCP Tools Reference](../reference/mcp-tools.md#chain-step-targeting).

> [!NOTE]
> `{{step1_result}}` is the first step's answer, `{{step2_result}}` the second's. A step with no
> answer yet reads as a `[CONTEXT PENDING]` line. `inputMapping` sources are listed in the
> [chain schema](../reference/chain-schema.md#input-mapping).

---

## Gate Reviews

A gate review is a record of one node's output. It is keyed by the node whose answer it grades,
and that node is not always the one the run stands on. Each open review of a run is kept per
node, so a detached step's review and the current step's review never share a slot.

- **A chain step's review** opens when the step renders with gates, and grades the answer that comes
  back for that step. Send the answer first and the `gate_verdict` on the next call to use the
  recorded check results. A review without semantic criteria also accepts the answer and verdict
  together.
- **A structural review** opens when an answer is missing its framework's required sections. The
  capture may already have moved the run onto the next step. The review still grades the step
  that produced the answer. A `gate_verdict` on the next call answers that review, and the run
  stays on the step it moved to, still owing that step's answer.
- **A detached step's review** opens when its late report lands, not when its brief renders. It
  is answered by a verdict whose `user_response` is the report's `HANDOFF RESULT` trailer (see
  [Detached steps](#detached-steps-await-run)).
- **The final step's review** holds the run open past its last node. The run completes on the
  call that closes it.

A single prompt's initial gate guidance is advisory and opens no gate review, even when a gate
declares blocking enforcement. A submitted FAIL can open a deferred review; see
[Single prompts and pending reviews](../guides/gates.md#single-prompts-and-pending-reviews).
Required review actions and verdict templates follow the actual pending review's own gate list.
Its check/reminder classifications come from loaded definitions; classification alone is not
evidence that a criterion ran.

An explicitly blocking chain review holds its node when the answer arrives without a verdict
or with a FAIL. An accepted PASS clears the review and advances once the answer is captured.
The server records these transitions; it does not decide from prose whether repository work is
finished.

**Retry budget.** Each FAIL on a blocking review spends one attempt of the review's budget, shown
as `attempt n/m` (a gate's `retry_config.max_attempts`, 2 for the default gates; a structural
review has the phase guard's own). The FAIL that spends the last attempt answers with a "Retry
Limit Reached" block. From then on the review is exhausted: a further `gate_verdict` is refused,
and nothing is recorded. Resolve it with `gate_action`:

| `gate_action` | Effect                                                                                                                                                                                                                                   |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `"retry"`     | Resets the attempt counter and reopens the review for another verdict.                                                                                                                                                                   |
| `"skip"`      | Closes the review without a verdict. If the review was the only hold, the run shows the next prompt or finishes at the end. A detached step's result stands. It goes on with the saved answer, so it is refused on a step that has none. |
| `"abort"`     | Stops the whole run at any time, independently of the review phase or detached routing.                                                                                                                                                  |

Abort is run control, so it is admitted before command parsing, report routing and review
selection. `prompt_engine(chain_id:"...", gate_action:"abort")` needs no node, trailer, report,
retry exhaustion or command. It works for active runs, blocking-unknown pauses, ordinary reviews
and detached holds. The scoped transition persists `runStatus:"cancelled"` while retaining state
and artifacts. Repeated abort is idempotent; completed, failed, missing or out-of-scope runs return
non-applied results without mutation. Later progression is blocked, including after reload.

For `loop:true` checks, abort also releases stored active verification bound to the run's
internal identity; foreign or unbound rows are retained. Incomplete cleanup returns
`isError:true` while cancellation remains durable and artifacts are retained. Repeating the
same abort retries cleanup without duplicating the terminal event or history record.
Clearing stored verification does not kill an external command already running; a concurrent
Stop hook may finish its command and rewrite state it loaded before abort. Run continuity
still follows the [live-owner rolling-handoff boundary](../architecture/sqlite-persistence.md#live-run-ownership-and-fresh-process-handoff).
Dead-owner restart does not recover an operational run.

With a captured answer, an advisory gate's FAIL advances with a warning, and an informational
gate's FAIL advances without one.
A verdict without the step's answer does not advance it.

---

## Completion Semantics

A run completes after its final answer is captured and no review, verification, or owed detached
result holds it open. A blocking final review therefore requires acceptance; an ungated chain
can complete without a verdict. Concretely:

- The footer on a final step held for review states the run is awaiting its
  verdict — it does not claim completion early.
- The run's status transitions to `completed` only once no review is open on any of its nodes
  and every detached step it rendered has reported. Completion is decided once per call, after
  the call's answer is graded, so an answer that opens a review cannot complete the run.
- `notifications/chain/complete` is sent on the call that finishes the run, after the answer and
  applicable verdict are processed. It is not sent while a final review still holds the run open.
- A pending inline shell verification (`:: verify:`) holds the run like an open review. When it
  fails on the last step, the run stays `working`. A passing rerun can complete the chain and
  send `chain/complete` once no other work holds the run open. Send a corrected `user_response`
  on its own while check attempts remain and any open review accepts corrections. If the gate review
  is exhausted, answer it first with `gate_action`. The reply names the step where it saved the
  correction. The next prompt receives that answer when the run advances. Once the check is
  out of attempts, use `retry` to reopen it or `skip` to continue with the saved answer.
- When the shell check passes and the answer fails an enforced structural check, the reply shows
  the shell result and asks for a correction on that step. This applies to the first answer and
  to answers sent after a failed shell check. A changed answer sent with PASS to a structural
  review is checked for the required sections again. A PASS never accepts missing sections: the
  step stays. A correction that passes the check, or `skip` at the retry limit, shows the
  next prompt, which needs its own answer. On the last step, the run
  can finish and release its armed verification loop.
- The first step is ledgered in `execution_records` on the chain-start call, so
  `system_control(action: "execution_history")` reports the step as planned and executed from the
  first response onward rather than undercounting by one.

Completed single prompts and chains offer Re-run to start fresh. The line carries the arguments
and the inline gates and checks written in the command, and runs as printed; gates passed in the
`gates` list are not on it. They do not request Continue,
another step output, or a gate verdict. A genuine pending review still shows its accepted next
action, including on a final step that has not completed.

---

## Unknowns Ledger

Steps declare typed unknowns via the `observations` parameter on `prompt_engine`. The server
accumulates them into a per-run ledger — a two-state machine (`active` <-> `resolved`) keyed by
a stable `id` — and surfaces it back into every later step's rendered context.

| Transition                       | Effect                                                                           |
| -------------------------------- | -------------------------------------------------------------------------------- |
| Discover, new id                 | Appends an active entry stamped at the current step                              |
| Discover, active id              | Idempotent refresh — statement/blocking update, `discoveredAtStep` unchanged     |
| Discover, resolved id            | **Re-open** — re-stamps `discoveredAtStep`, moves to the end (declared now)      |
| Resolve, active id               | Closes the entry — records `resolution`, `resolutionStatement`, `resolvedAtStep` |
| Resolve, resolved id             | Idempotent refresh — original `resolvedAtStep` is kept, not overwritten          |
| Resolve, id with no ledger entry | Rejected — surfaces as a tool-result error, not a thrown exception               |

A batch is all-or-nothing: the first invalid observation rejects the whole call before any entry
is mutated. Observations within one batch apply in order, so a discover immediately followed by a
resolve for the same `id` in a single call closes that entry right away. The ledger is capped at
200 entries per run.

**Context surfacing**: the ledger is exposed to templates as `unknowns_ledger` on the chain
context — present only while non-empty. Each subsequent step's rendered instructions include an
"Unknowns Ledger" section (blocking-active entries first, then active, then resolved in compact
one-line form), so later steps see what remains open without re-reading prior step output.

See the [MCP Tools Reference](../reference/mcp-tools.md#unknowns-ledger) for the `observations`
parameter shape and validation rules.

---

## Adaptive Mutation

A blocking unknown or an irrelevant resolution can change the run's remaining node list — the
server decides, deterministically, whether and how. The model never edits the graph itself; it
only ever declares typed observations, and the effect on the run is advisory by construction: a
mutation is a reaction to what was declared, never a prediction of what should happen next.

**Flow**: observation (via `observations`) -> ledger entry (open/close) -> policy decision ->
insert or skip -> rendering follows the mutated node list.

| Trigger                                                                                        | Effect                                                                                                   |
| ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `unknown_discovered` with `blocking:true`                                                      | Inserts exactly ONE investigation node (prompt `investigate_unknown`) immediately after the current node |
| `unknown_resolved` with `resolution:"irrelevant"` and a ledger entry carrying `target_step_id` | Skips that target node — but only if it is still strictly ahead of the current step                      |

- **Insertion target is fixed**: the investigation step always lands right after the node where
  the unknown was declared, regardless of what (if anything) `target_step_id` names — a discovered
  entry's `target_step_id` only ever feeds the skip side, later, on resolution.
- **The current node can never be skipped.** A target at or behind the current step is rejected
  (`target-passed`); this keeps the client's already-rendered view from silently going stale with
  no way to signal it.
- **Caps**: 1 insertion per unknown id, 3 insertions per run. A capped or non-qualifying
  observation mutates nothing — the call still succeeds, it just has no side effect on the graph.
  The per-id cap counts per declaration: a re-opened unknown is a new declaration, so the step
  it got before it was resolved no longer counts, and it can get a new one within the per-run cap.
- **One insertion per call**: a call declaring several blocking unknowns inserts a step for the
  first only, and the interrupt is about that same first one. The rest stay open, and the
  interrupt names them as open with no investigation step;
  declaring one again on a later call inserts its step, within the caps.
- **Skipped nodes are retired, not deleted**: the row stays (`milestone:"skipped"`), so the
  footer's step count and the ledger's row count share one ordinal scale across the whole run.
- **Same call, no extra round-trip**: the policy fires inside the observation-carrying call, right
  after the ledger is updated — an inserted node is already the run's next `chain_id` resume
  target and next CTA by the time the response goes out.

**What a client sees**: after an insertion, the CTA and rendered body name the new
`investigate_unknown` step, not whatever previously sat at that position. After a skip, the
skipped node never renders — the run proceeds straight to the next live node. Rendering, gate
targeting, step totals, the CTA footer, and the Python hook projection all re-derive from the
run's current (possibly mutated) node list rather than the original parse-time step list.
An inserted step reads only its own definition: its review quotes its own statement and ledger
id, its retry limit is the default, and it publishes no named output. No lookup takes the planned
step at the inserted step's position (`validate:step-lookup-by-node` refuses one).

**A gate written on a step stays on that step.** An inline gate on one step (`>>a :: "criteria"`, a
named `:: id:"…"` on a segment, or a chain prompt step's `inlineGateIds`) renders in that step's
Inline Gates and is reviewed in that step's review only; it does not appear in a later step's
render or review. So does a gate a step's own prompt supplies: one its `gateConfiguration.include`
names, or one its category activates. In `>>a --> >>b --> >>c` where `b`'s prompt includes
`code-quality` and the other two do not, `code-quality` renders and is reviewed on `b` only, and a
step whose own prompt also supplies it holds it on that step too. A registered gate the request
names in `gates` with no step target and a framework gate reach every step; a gate with
`target_step_id`, `target_step_number` or `apply_to_steps` reaches the steps it names.

**A chain prompt's own gates are reviewed once, on its final step.** The gates the chain prompt
itself declares (the prompt that owns `chainSteps`: what its `gateConfiguration.include` names and
what its category activates, less its `exclude`) grade the chain's finished output. They are held
in the final step's review together with that step's own gates, in one review, and appear on no
other step. The bundled `implementation_plan` includes `plan-quality`: its fifth
step's review holds it beside its own gates, and its first four steps do not review it. The final
step is the run's last node when it is reached: a `remainder` that appends nodes moves them to the
new last node, an investigation step inserted before the final step does not take them, and a step
whose prompt is itself a chain inside a chain prompt is one step that holds that chain's gates. The
final step's first render names them, and so does its review. Framework gates still come from each
step, and an arrow chain (`>>a --> >>b`) has no chain prompt, so its first step's gates stay on that
step.

**A step's own gate declarations bind its own set.** A chain walks its steps in run order, and
step N is offered the run-wide gates (anything the caller supplied, and framework gates) beside
the gates its own resolution accepts; a gate an earlier step wrote or its prompt supplied stays on
that earlier step. The set a step is actually given is filtered through that step's own
`gateConfiguration` before it renders.
So `exclude` on one step removes a gate for that step alone, whatever put it in the run, while a
sibling that did not exclude it keeps it. The one thing `exclude` cannot remove is a gate the
CALLER named in the `gates` parameter, by a registered gate's id or written out there: that
outranks a prompt author's preference, exactly as it does outside a chain.

**Gates under mutation**: a gate whose `target_step_id` resolves to a node that later gets
skipped never fires. When a `replace` remainder removes that node, the reply names the gate on a
`Gate dropped:` line; a gate set on the step itself moves to the new steps instead (see
[Gates on a Replaced Step](../guides/gates.md#gates-on-a-replaced-step)). A step-targeted gate also enters gate REVIEW only on the step it targets —
an untargeted gate reviews every step. A mutation-inserted node standing as the current step
matches no parse-time step, so its review uses the run-wide gates. So an inserted investigation node inherits the run-wide gates, plus
the gates written on, or supplied by the prompt of, the step its unknown names in `target_step_id`;
an unknown that names no step passes on no step's own gates. A FAIL on it opens a review as on any step that carries a gate. What
it is spared is structural friction: it
declares no framework sections and no phase guard binds it, because its only output is
observations, and grading their shape would work against the point of inserting one. When the call
that answers it also replaces the remainder, its unanswered review is re-derived against the run
that remainder leaves (see [Replacing the remainder](#blocking-unknown-interrupt)), so the node
inherits what the next call would compute: when the remainder dropped the step its unknown
targeted, that is the run-wide gates alone, since that step's gates went to the new steps.

**Audit trail**: a run's terminal `execution_records` row also carries `nodes_inserted` and
`nodes_skipped` — how many mutations of each kind happened over the life of the run. See
[Run Telemetry](#run-telemetry-record-only) below and the
[MCP Tools Reference](../reference/mcp-tools.md#run-telemetry-line).

---

## Blocking-Unknown Interrupt

Insertion and skip change the plan quietly. A **blocking** unknown also says so: the run reports
what is blocked, what the unknown affects, and what remains — and, if the run asked for it, stops
until you answer.

| Run declared             | What a blocking discovery does                                                                                                |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| nothing (default)        | **Soft interrupt.** The investigation node is inserted and the interrupt rides on its response. The run keeps going.          |
| `budget.pauseOnBlocking` | **Pause.** The insertion still happens, and the run then HOLDS on a synthetic review, issuing no step until a verb clears it. |

The inserted investigation node IS the pause point in both variants — the model that declared
`blocking:true` already knows it is blocked, so the default costs no extra round trip. The knob is
a legitimate dial rather than a defect toggle: an autonomous run wants to keep moving, a supervised
one wants to stop. Template chains get the default.

**Resolving a pause** uses `gate_action`, not `gate_verdict`: no gate produced this hold, so no
verdict clears it. `resume` clears the hold and issues the investigation step as written;
`accept_alternative` (carrying a `remainder` in the same call) replaces the rest of the plan;
`abort` ends the run. The verb list a run prints is the list that run accepts — a paused
run never offers "answer the step", because it issued no step.

**Replacing the remainder.** The insert/skip policy makes two local edits and cannot express "this
discovery invalidated the shape of the plan". `remainder` can: the caller authors the alternative
as Workflow IR nodes and the server validates it against the same schema, validator and caps a
`workflow` submission meets. The server never authors step content — the posture is unchanged, the
model declares and the server validates. Accepted nodes are recorded with `origin:'remainder'` and
the id of the unknown that motivated them. One remainder is accepted per unknown id, counted per
declaration like the insertion cap: a re-opened unknown can get a new one, because a remainder
accepted before it was resolved does not count, even while that remainder is still ahead of the
run. Each remainder node records the step the run stood on when it was accepted, and the cap reads
that rather than the node's position, since an `append` lands at the end of the run. A remainder sent on the call that answers an inserted
investigation node is applied before that node's review is settled: a review the call opened, and
not yet answered, is re-derived against the run the remainder leaves, so it never names a gate of a
step a `replace` dropped. See
[MCP Tools](../reference/mcp-tools.md#blocking-unknown-interrupt).

**`affected_step_ids` is derived from DECLARED LINKS ONLY.** It lists exactly the steps some
ledger entry named through `target_step_id`. The server does not scan step text for references to
the unknown: a textual match is a guess about your plan, and every other part of this policy reacts
only to what was declared. A step that is genuinely affected but was never linked will not appear —
declare the link.

**Scope is blocking-only.** A non-blocking unknown raises no interrupt and changes no step; the
`Adaptive mutation decision` diagnostics line records the policy's decision for it.

**Audit trail**: `interrupts_raised` and `remainders_accepted` on the run's terminal
`execution_records` row. `interrupts_raised` counts blocking LEDGER ENTRIES rather than raise
events — the interrupt re-raises on every call while the unknown stays open — and
`remainders_accepted` counts distinct unknown ids.

---

## Run Telemetry (record-only)

When a run reaches a terminal state, the server stamps complexity facts onto that run's terminal
`execution_records` row: steps planned, steps executed, gate verdict submissions, the FAIL subset
of those submissions, unknowns opened / closed, and how many nodes the adaptive mutation policy
inserted and skipped over the run's life (`nodes_inserted`,
`nodes_skipped`; see [Adaptive Mutation](#adaptive-mutation) above).

They are written at the moment they are true because the state they come from does not survive:
`chain_sessions`, `chain_runs`, and `chain_run_nodes` are PID-scoped and deleted when the owning
server exits, and a review's `attemptCount` is destroyed the moment a PASS clears the
review. The ledger row is the only place these numbers persist.

**Recorded, never modeled.** No coefficient, score, threshold, or routing decision is derived from
any of them, and nothing in the runtime branches on their values. That is a deliberate constraint:
a scoring model with no named consumer is a guess that ossifies.

Both terminal paths carry them — a run that fails mid-chain records the same facts as one that
completes. Non-terminal per-step rows leave them empty by design.

See [MCP Tools Reference → Run telemetry line](../reference/mcp-tools.md#run-telemetry-line) for
how they render and exactly what each one counts.

---

## Visibility Policy

A chain step may declare `visibility: { withhold?, expose? }` in `prompt.yaml`, naming which
chain-run context items later steps do or don't see by default. The vocabulary is fixed —
`previous_step_output | chain_history | unknowns_ledger` (`VisibilityItem`) — and an unrecognized
item is rejected when the prompt loads, naming the allowed values.

| Item                   | Governs                                                                                                                                                                                                    |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `previous_step_output` | The `{{previous_step_output}}` / `{{previous_step_result}}` template context. Withheld → a neutral `**[CONTEXT WITHHELD]**` instruction takes its place, and a handed-off step's brief has no entry for it |
| `chain_history`        | The `step_results`, `previous_step_results`, `step{N}_result` and `outputs.*` template context — stripped before `inputMapping` runs, so an alias can't re-publish a withheld entry under a new name       |
| `unknowns_ledger`      | The [Unknowns Ledger](#unknowns-ledger) section rendered into a step's instructions — suppressed entirely, not summarized, on both the normal render and the gate-review render                            |

**Semantics**: a step's `withhold` withholds those items from every LATER step's default render;
a later step's own `expose` overrides that withhold for itself only — a step's own `withhold`
never affects its own render, and `expose`-ing an item nobody withheld is a harmless no-op. A
chain that declares no `visibility` anywhere withholds nothing.

**Named outputs are covered.** `outputMapping` names are published under the reserved `outputs`
object (`{{outputs.findings}}`, never `{{findings}}`), so withholding `chain_history` removes them
with the rest of the history. They are deliberately NOT removed by `previous_step_output`: a named
output is the same content `step{N}_result` publishes positionally, and that item leaves the
positional keys in place — withholding the alias but not the thing it aliases would make the rule
depend on which name the author chose. See
[Named outputs](../reference/chain-schema.md#named-outputs).

### What Visibility Cannot Do

The server cannot unsee the client's own conversation. Withholding applies only to the context
items the server itself renders into a step (the table above) — anything already sitting in the
client's context window from an earlier turn stays visible to whatever model reads it there.
True isolation is the `==>` delegation operator below, which builds the sub-agent a fresh
context rather than filtering an existing one.

See [MCP Tools Reference](../reference/mcp-tools.md#visibility-policy) for the YAML schema.

---

## Delegation

Steps can be handed off to sub-agents using the `==>` operator. A delegated step renders a
self-contained **EXECUTION BRIEF** in its own response at resume time — the same moment an
inline step renders, so template content, per-step gate text, prior-step output, and chain
history are all available together in one block, instead of being split across two responses.

**Why delegate.** The worker gets a context the parent's own history and accumulated priors
cannot degrade — a clean slate for the step's own work — and the parent, typically the larger
and costlier model, is freed from carrying that step's token cost itself. It is not a
concurrency mechanic: the run pauses at the delegated step and only resumes once the worker's
result comes back as `user_response`.

```bash
# Step 2 runs in a sub-agent
prompt_engine(command:">>research ==> >>analyze --> >>summarize")
```

**A step-level `subagentModel` also marks its step delegated on ANY chain invocation**, not only
after `==>` — a plain `>>chain` call renders the same execution brief for a step declaring
`subagentModel` in `prompt.yaml` as a command that spells `==>` before it. `agentType` alone does
not have this effect — see [Subagent Model](../reference/chain-schema.md#subagent-model).

### The Execution Brief

The brief renders between `══...EXECUTION BRIEF...══` delimiters, followed by HANDOFF
INSTRUCTIONS that point the parent at the delimited block as the sub-agent's prompt. It carries:

- **Authored system instructions** — included once in an initial delegated gate-review brief
  and in a normal delegated brief. If they already contain framework guidance, that render
  omits a second framework block.
- **Template content** — the step's rendered prompt and args, identical to what an inline step
  would render.
- **`### Chain History (prior step outputs)`** — the earlier steps' outputs. The previous step's
  is listed here unless the step's template already placed it whole and unchanged
  (`{{previous_step_output}}`, or another name for the same result), so a prompt needs no change
  to hand off its context. A template that reshapes that output, or that uses `{{ref:…}}` or
  `{{script:…}}`, gets the whole of it here as well. A step that has not been answered, such as a
  detached step that has not reported, has no entry.

  The closing `HANDOFF RESULT` block of a handed-off step is left off its entry when it has the
  shape the brief asks for and names that step. A brief can still hold a second `node:` line: when
  the worker wrote its block another way, when a template quotes an answer that carries one, or
  when an answer shows such a block as an example. The one to return is the one under
  `### Result Contract`, which closes the brief.

- **Required Sections** — the section headers the result is graded on, when the step's framework
  declares any.
- **`### Quality Gates`** — the step's own gate text. The heading is load-bearing: Python hooks
  key on it. Omitted when the step declares no gates.
- **Visibility** — the template content and Chain History both follow the
  [visibility policy](#visibility-policy). In Chain History, withholding `previous_step_output`
  leaves out the previous step's entry, and withholding `chain_history` leaves out the ones before
  it. The withheld item names are listed rather than their values —
  ```
  CONTEXT WITHHELD (names only, values not provided): chain_history
  ```
  — names only, never the withheld values, across every client profile.
- **`### Result Contract`** — instructs the worker to return its work product plus, when the step
  carries gates, a **Proposed Gate Review** (per-gate pass/fail and a one-line rationale, the
  same shape as `gate_verdict.per_gate`). The worker proposes; it never submits — the parent
  reviews the proposal against the same criteria, may override any entry, and is the only party
  that submits `gate_verdict`. The section's last element is a fenced block the worker's reply
  must echo back; for a step with gates it renders:
  ```
  HANDOFF RESULT
  node: <token>
  Proposed Gate Review:
  - [gate 1 name]: PASS|FAIL — <one-line rationale>
  - [gate 2 name]: PASS|FAIL — <one-line rationale>
  ```
  A step with no gates gets the same block without the `Proposed Gate Review:` lines. `<token>`
  is the step's node id when the chain declares one, otherwise `n` followed by the step's number
  (`n2` for step 2 in a chain with no node ids) — one derivation, shared by the brief and the
  resume-side check below.

The initial gated brief uses the current request's resolved client identity, just as a normal
delegated brief does. A resolved Codex profile receives native `spawn_agent` guidance on both paths; its
[model tier hints remain advisory](../reference/chain-schema.md#codex-model-selection).
The handoff instructions say how to send the result back. For most gates it travels with your
`gate_verdict` on one call. A gate judged by quoted evidence refuses the two together, so there the
instructions ask for the result alone, and the reply to it carries the report to fill in.

Once the worker's result is saved, no reply carries a second EXECUTION BRIEF or handoff instructions.
A reply that shows the step again opens by saying the result is saved and naming a call the server
accepts next: the verdict; the whole corrected result, after a failed typed check, missing sections
or a failed review; or `gate_action: "retry"` or `"skip"`, once that check has no attempts left. It
says whether the corrected result goes alone or with its verdict. `Next:` asks for the same call; a
last step under review has no `Next:` line, and a review at its retry limit lists its
own moves instead. Review retries also leave out
the step's authored system message, and abbreviate the task to Review Context and feedback.

#### Worker response format

For `strategic_worker`, the authored work product has five headings, in order: `done`,
`concerns`, `deviations`, `findings`, `feedback`. Apply framework reasoning within those
headings. The prompt's `framework_gates: false` prevents additional required framework
sections; it still allows framework guidance.

A requested fenced `HANDOFF RESULT` block is a separate, mandatory transport envelope. Append
it after `feedback`, echo the supplied `node:` token exactly, and include a proposed gate review
when the brief requests one. If a separate protocol demands a verdict line, put it before the
final envelope. Summary and Gate Coverage instructions outside the delimited brief belong to
the parent and add no worker headings.

The end of a reply looks like this, using the node token from its own brief:

````markdown
## feedback

Clear brief.

```
HANDOFF RESULT
node: step-review
```
````

**The step immediately before a delegated step gets a one-line advisory**
(`⚡ Note: Step N ... is delegated`) instead of a full handoff — everything the worker needs is
in the brief the delegated step renders for itself.

The worker carries no `mcp__` tools by design, and the chain resume token is meant to stay with
the parent. The brief's own sections do not add it, but a step's template can, by naming
`{{chain_id}}`. Chain state flows brief → worker (per visibility), and the worker's result and proposed review
flow worker → parent → `user_response`, which the parent submits. Delegation is advisory — the
server renders the brief and handoff instructions but cannot verify that a client actually
spawned a sub-agent to run it.

**The handoff target is resolved by node id, not by position.** After an [adaptive
mutation](#adaptive-mutation) inserts or skips a node, the step a positional offset would name is
no longer the step the run actually hands off to next; the run's live next-node id is asked for
directly and matched back to the step it names, so the advisory note and the brief itself both
point at the step that will really execute. Chains whose steps carry no `id` (and calls made with
no active run to ask) are answered by position.

### Resuming a delegated step

The parent resumes the run with an ordinary `prompt_engine` call carrying the worker's reply as
`user_response`; the server checks that reply for the trailer before anything else runs for the
step. With the default `execution.delegation.evidence: required`, a reply with no `HANDOFF
RESULT` heading at all, a heading with no `node:` line, or a `node:` line naming a different node
is refused — the response names the node and what was missing, nothing is captured, and no
verdict is recorded:

````
❌ Delegated node step-review: the resume carries no trailer (found: nothing). End the worker's reply with:
```
HANDOFF RESULT
node: step-review
```
Resubmit with chain_id and user_response containing that block.
````

Setting `execution.delegation.evidence: advisory` accepts the same reply instead of refusing it.
It is an ordinary settable config key — `cpm config set execution.delegation.evidence advisory`
writes it into your workspace config file, and that write is recorded as a config version like any
other, so `cpm config rollback` can undo it. See the
[configuration reference](../reference/configuration.md).
In both modes, every delegated step's execution record carries a `handoff_evidence` reason: `ok`
(the trailer named this node), `trailer` (no `HANDOFF RESULT` heading), `node-line` (a heading
with no `node:` line), or `node-mismatch` (a `node:` line naming some other node). A step that
was never delegated records none of these.

The brief's trailer contract and this resume-side check are the server's own floor, and they
hold on every client regardless of hooks. Claude Code additionally renders `run_in_background:
false` in a blocking delegated node's handoff, and its delegation hook denies a `Task`/`Agent`
call for a pending delegated step that does not carry that value — a client-side tightening on
top of the server floor, never a substitute for it. Other clients may tighten the same way in
their own hooks.

### Detached steps (`await: run`)

A delegated step blocks by default: the run pauses at it until the worker's result comes back. A
chain step that declares `await: run` is **detached** — the run hands it to a worker and keeps
going without the result, which reports later. Detached is opt-in per step, never the default,
and it has no symbolic spelling: declare it on the step in YAML or on a `workflow` node.

```yaml
chainSteps:
  - promptId: gather
    stepName: Gather
  - promptId: audit
    stepName: Audit
    await: run # detached: the run does not wait for this worker
  - promptId: summarize
    stepName: Summarize
```

`await: run` implies delegation, so the step needs no `==>` or `subagentModel` beside it. `await:
node` is the explicit spelling of the default.

**What the parent does.** The detached step renders its EXECUTION BRIEF like any delegated step,
with its node token in the `HANDOFF RESULT` block. The handoff instructions differ:

1. Spawn the worker **in the background** — Claude Code's handoff renders
   `run_in_background: true` for a detached step (and `false` for a blocking one).
2. Resume **at once** with `chain_id` and no `user_response`, as the reply's `Next:` line shows. The run moves past the detached step
   and renders the next one. If the response that carried the brief also asks for a
   `gate_verdict` (a gate review holding the run), send the verdict on that same call: the review
   decides the advance, exactly as it does for any step, and the detached step is still owed its
   result.
3. When the worker finishes, resume with its reply as `user_response`, whatever step the run is on
   by then. The reply's `node: <token>` line routes it to the detached step, not to the step the
   run is standing on; the response acknowledges it, and the run is where it was.

A worker that finishes before the parent has moved on reports the same way. Its result lands on the
detached step, and the run stays where it is. The parent's empty resume then moves past the step
and keeps the recorded result.

**What the server refuses.** Each refusal names the node and changes nothing:

- a trailer naming a node that is not a detached step of this run;
- a trailer naming a detached step that has already reported. Its first result stands, unless its
  gate review failed (below);
- a trailer naming a detached step the run has not rendered yet;
- at a detached step, a non-empty reply with no trailer — it is either a worker result missing its
  trailer or a note that would otherwise be captured as the step's output. The refusal offers both
  fixes. Under `execution.delegation.evidence: advisory` the reply is captured as the result
  instead.

**A run cannot complete while a detached step it spawned has not reported, or while its gate
review is open.** If the parent moves
past the last step while a result is outstanding, the run stays open: the response names each
outstanding step and its token, and until one reports, a resume that reports nothing is refused
with the same list. The result that closes the last gap completes the run. A step the run never
reached (never rendered) is owed nothing and never holds a run open. A worker that will never
report does not trap the run: `prompt_engine(chain_id:"…", gate_action:"abort")` ends it without a trailer or report.

The obligation survives a restart. The run records when each detached step was spawned
(`chain_run_nodes.spawned_at`, [schema v31](../architecture/sqlite-persistence.md)), and a step
has reported exactly when it holds a real captured output, so a result can land after the server
that rendered the brief has gone.

**Gates on a detached step review its reported result, not its spawn.** A detached step opens no
gate review when its brief renders, because nothing it produced exists yet. The run moves past it,
and a review of the step the run moves to is unaffected. When the worker's result lands, and gates
apply to the step, the acknowledgement opens that step's own review. The acknowledgement carries:

- the verdict template;
- the exact call that answers it: `chain_id`, `gate_verdict`, and `user_response` set to just the
  `HANDOFF RESULT` / `node: <token>` trailer.

The trailer routes the verdict to that step's review. It is never applied to the review of the
step the run stands on, and each review is answered separately. A `gate_verdict` without a
trailer is the current step's verdict.

- **PASS:** the review closes, and the recorded result stands.
- **FAIL:** asks for a replacement. Re-run the worker and resume with its new result, ending with
  the same trailer. It replaces the first result, and the review opens again for another verdict.
  Each FAIL counts one attempt against the step's retry limit. Once the limit is reached, resume
  with the trailer and `gate_action: "retry"` (another replacement) or `"skip"` (accept the
  recorded result). Independently, `gate_action:"abort"` with `chain_id` stops the whole run
  without the trailer, report or retry exhaustion.
- **Missing sections:** a PASS cannot accept a result that lacks its framework's required sections,
  so the review offers only the FAIL that asks the worker for a replacement.
- **Shell and script checks** (`shell_verify`, `script_tool`) run when the verdict arrives, against
  the step's recorded result, never against the text of the call that carries the verdict. A PASS
  over a failing check is refused, exactly as on any review.

A call that does not match what the review is waiting for is refused by name, and the refusal names
the call it is waiting for. That covers a second report while a verdict is due, a verdict while a
replacement is due, and a verdict for a detached step with no open review.

The worker's Proposed Gate Review still arrives inside its result for the parent to read.

### Model Selection

Each prompt (or individual chain step) can declare a `subagentModel` to control which model tier the sub-agent uses. The hint is client-agnostic — each client maps it to its own models.

| Hint       | Meaning                                 |
| ---------- | --------------------------------------- |
| `heavy`    | Most capable model (e.g., opus)         |
| `standard` | Balanced model (e.g., sonnet) — default |
| `fast`     | Lightweight model (e.g., haiku)         |

Set in `prompt.yaml` at the prompt level or per chain step. See the [Chain Schema Reference](../reference/chain-schema.md) for details.

### Agent Selection

`subagentModel` chooses how capable the sub-agent is. `agentType` chooses which agent it is —
useful when a step wants a specialist rather than the host's general executor. Both are advisory
hints: any executor can run the brief that gets rendered. The plugin ships no agent of its own —
with nothing more specific set, a Claude Code handoff names the host's `general-purpose` agent,
and other clients' handoffs leave the agent to the client's default.

```yaml
agentType: Explore # every delegated step in this prompt
chainSteps:
  - promptId: gather
    stepName: "Gather (1/2)"
  - promptId: review
    stepName: "Review (2/2)"
    agentType: code-reviewer # ...except this one
```

**Resolution priority**: step-level `agentType` > prompt-level `agentType` > the host's default.
Names are host-defined, pass through exactly as written, and are not validated by the server.

---

## See Also

- **[Chain Authoring Example](../guides/chain-authoring-example.md)** — Build a real multi-step pipeline
- **[Chain Schema Reference](../reference/chain-schema.md)** — `chainSteps` configuration, input mapping, retries
- **[Workflow IR Reference](../reference/workflow-ir.md)** — submit a structured, node-addressed multi-step run through `prompt_engine`'s `workflow` parameter; compiles to an ordinary chain run through this same lifecycle
- **[MCP Tools Reference](../reference/mcp-tools.md)** — `prompt_engine` chain parameters, [Visibility Policy schema](../reference/mcp-tools.md#visibility-policy)
- **[Gates Guide](../guides/gates.md)** — Add validation between chain steps
