# MCP Tooling Guide

Execute prompts, build workflows, and manage your resource library — all through MCP tool calls. The server hot-reloads everything automatically, so you never touch files directly.

---

## Quick Start

<!-- illustrative-prompts: summary -->

```bash
# Discover prompts
resource_manager(resource_type:"prompt", action:"list")

# Execute a prompt with arguments
prompt_engine(command:"^CAGEERF analysis_report content:'Q4 metrics'")

# Chain two prompts together
prompt_engine(command:"research topic:'AI safety' --> summary")

# Check server status
system_control(action:"status")

# Inspect a shipped gate
resource_manager(resource_type:"gate", action:"inspect", id:"code-quality")

# Switch framework
resource_manager(resource_type:"framework", action:"switch", id:"cageerf")
```

**That's it.** Everything below is details.

---

## The Three Tools

| I want to...                                      | Tool               | Example                                                          |
| ------------------------------------------------- | ------------------ | ---------------------------------------------------------------- |
| **Run a prompt** or chain                         | `prompt_engine`    | `prompt_engine(command:">>review file:'api.ts'")`                |
| **Create, edit, or delete** a resource            | `resource_manager` | `resource_manager(resource_type:"prompt", action:"create", ...)` |
| **Check status**, switch frameworks, view metrics | `system_control`   | `system_control(action:"status")`                                |

---

## MCP Resources — Token-Efficient Discovery

> **Off by default.** `resources.registerWithMcp` ships as `false`, because the tools cover the same
> discovery more cheaply. Until you enable it, `resources/list` returns an empty list and every URI
> below answers `Resource not found`. Turn it on with `cpm enable resources`, or set
> `resources.registerWithMcp: true` in your config file (`config.jsonc` or `config.json`), then restart the server.

MCP Resources provide a **read-only, token-efficient** alternative to tool-based list/inspect operations. Use resources when you need to:

- **Discover** available prompts, gates, and frameworks without consuming execution tokens
- **Read** prompt templates, gate guidance, or framework configs in a structured format
- **Monitor** active chain sessions and pipeline metrics for observability
- **Recover context** after compaction or long tasks via session resources

### Resource URIs

<details>
<summary><strong>Content Resources (Prompts, Gates, Frameworks)</strong></summary>

| URI Pattern                       | Returns                              | Use Case                           |
| --------------------------------- | ------------------------------------ | ---------------------------------- |
| `resource://prompt/`              | All prompts (minimal metadata)       | Discovery - find available prompts |
| `resource://prompt/{id}`          | Full prompt with metadata + template | Inspect a specific prompt          |
| `resource://prompt/{id}/template` | Raw template content only            | Minimal token usage                |
| `resource://gate/`                | All gates (minimal metadata)         | Discovery - find available gates   |
| `resource://gate/{id}`            | Gate definition + guidance           | Inspect a specific gate            |
| `resource://gate/{id}/guidance`   | Raw guidance content only            | Minimal token usage                |
| `resource://framework/`           | All frameworks (name, enabled)       | Discovery - find frameworks        |
| `resource://framework/{id}`       | Framework config + system prompt     | Inspect framework details          |

</details>

<details>
<summary><strong>Observability Resources (Sessions, Metrics, Logs)</strong></summary>

| URI Pattern                    | Returns                                                            | Use Case                                    |
| ------------------------------ | ------------------------------------------------------------------ | ------------------------------------------- |
| `resource://session/`          | Active chain sessions                                              | Context recovery - what chains are running? |
| `resource://session/{chainId}` | Session state + progress                                           | Inspect chain for resumption                |
| `resource://metrics/pipeline`  | Execution analytics (lean)                                         | Observability - system health               |
| `resource://logs/`             | Latest 100 server log entries, newest first, with buffer stats     | Debugging - what did the server just do?    |
| `resource://logs/{level}`      | Latest 100 entries at one level (`error`, `warn`, `info`, `debug`) | Debugging - find recent errors              |
| `resource://logs/entry/{id}`   | One log entry with full details                                    | Inspect a single entry                      |

> **Settings:** these URIs follow `resources.registerWithMcp` and
> `resources.observability.enabled`; turning either off removes the logs URIs along with the
> sessions and metrics ones. The server keeps the most recent 500 log entries in memory.

> **Note:** Use the returned session URI: its final component percent-encodes the full chain ID,
> such as `resource://session/chain-implementation_plan%2Fplan_table%231`. Reads decode that
> component once and validate the whole ID. Tool parameters and stored IDs keep the raw
> `chain-implementation_plan/plan_table#1` token.

</details>

<details>
<summary><strong>Token Efficiency</strong></summary>

Resources are **4-30x more token efficient** than equivalent tool calls:

| Operation         | Tool Call           | Resource    | Savings |
| ----------------- | ------------------- | ----------- | ------- |
| List 52 prompts   | ~4500 chars         | ~2800 chars | **38%** |
| List 26 gates     | ~600 chars          | ~400 chars  | **33%** |
| List 6 frameworks | ~350 chars          | ~200 chars  | **43%** |
| Pipeline metrics  | ~15KB (raw samples) | ~500 bytes  | **97%** |

</details>

### Session Resources — Context Recovery

After compaction or long tasks, use session resources to recover chain context:

```bash
# List active chains (what am I working on?)
ReadMcpResourceTool uri="resource://session/"

# Response shows chainId for direct resumption:
# [{ "uri": "resource://session/chain-quick_decision#1", "name": "chain-quick_decision#1", ... }]

# Get details for a specific chain
ReadMcpResourceTool uri="resource://session/chain-quick_decision#1"

# Resume the chain directly using the chainId
prompt_engine(chain_id:"chain-quick_decision#1", user_response:"your output here")
```

Keep the returned `chain_id` exactly, including every `/` segment and the `#` suffix.
For example, `chain-implementation_plan/plan_table#1` identifies a different run from
`chain-implementation_plan#1`. Prompt references accept nonempty ASCII letter, digit,
underscore or hyphen segments separated by `/`; loaded reference spelling is preserved.
Canonical prompt authoring uses lowercase snake_case segments.

<details>
<summary><strong>Example Usage (MCP Protocol)</strong></summary>

```json
// List all prompts
{"method": "resources/list"}

// Read a specific prompt
{"method": "resources/read", "params": {"uri": "resource://prompt/code_review"}}

// Read just the template
{"method": "resources/read", "params": {"uri": "resource://prompt/code_review/template"}}

// Check active sessions (context recovery)
{"method": "resources/read", "params": {"uri": "resource://session/"}}

// Get pipeline metrics
{"method": "resources/read", "params": {"uri": "resource://metrics/pipeline"}}
```

</details>

### Resources vs Tools — When to Use What

Both MCP Resources and `resource_manager` tool can list/inspect content. Use the right one:

| Need                               | Use       | Why                                    |
| ---------------------------------- | --------- | -------------------------------------- |
| **Discovery** (list, browse)       | Resources | 4-30x fewer tokens                     |
| **Inspection** (read details)      | Resources | Direct URI, no params needed           |
| **Context recovery**               | Resources | Sessions use `chainId` directly        |
| **Create/Update/Delete**           | Tools     | Resources are read-only                |
| **Filtered search**                | Tools     | `filter:"category:analysis"` supported |
| **Client lacks resources support** | Tools     | Fallback compatibility                 |

**Default rule: Resources for READ, Tools for WRITE.**

```bash
# ✅ Preferred: Use resources for discovery
ReadMcpResourceTool uri="resource://prompt/"

# ⚠️ Fallback: Use tools only if resources unavailable or need filtering
resource_manager(resource_type:"prompt", action:"list", filter:"category:analysis")

# ✅ Required: Use tools for mutations
resource_manager(resource_type:"prompt", action:"create", id:"my-prompt", ...)
```

### Hot-Reload Notifications

When prompts or gates are modified (via `resource_manager` or file changes), connected clients receive a `notifications/resources/list_changed` event. Use this to refresh cached resource lists.

---

## `prompt_engine` — Execute Prompts

The workhorse. Takes a command, resolves the prompt, applies frameworks/gates, returns structured instructions.

### Command Syntax

<!-- illustrative-prompts: synthesis report -->

```bash
prompt_engine(command:"[modifiers] [framework] prompt_id [args] [gates]")
```

**Real examples:**

```bash
# Simple prompt execution
prompt_engine(command:"code_review file:'api.ts'")

# With framework
prompt_engine(command:"^CAGEERF security_audit target:'auth module'")

# With inline quality gates
prompt_engine(command:"research topic:'LLMs' :: 'cite sources, note confidence'")

# Full chain with everything
prompt_engine(command:"^ReACT analysis --> synthesis --> report :: 'include data'")
```

#### JSON command form

<!-- illustrative-prompts: a b -->

`command` also accepts a JSON object, `{"command": "<command>", "args": {…}}`: the inner
`command` runs exactly as it would typed directly, operators included. The outer `args` fill the
**first step only**: on an arrow-chain, `{"command": ">>a --> >>b", "args": {"topic": "x"}}`
hands `topic` to `a` and leaves `b` with the arguments written on it in the inner command.
A run started this way completes with the inner command on its `Re-run:` line, as the typed
command does. A run started with outer `args` completes with no `Re-run:` line: they filled the
first step, and the inner command alone would start a different run.

#### Quoting and escapes in argument values

Quoted values are unescaped when parsed, so **a backslash inside a quoted value is an escape
character, not a literal backslash**:

| You write               | The prompt receives | Note                                               |
| ----------------------- | ------------------- | -------------------------------------------------- |
| `path:'C:\Users\dev'`   | `C:Usersdev`        | ⚠️ each `\` is consumed                            |
| `path:'C:\\Users\\dev'` | `C:\Users\dev`      | escape it to keep it                               |
| `sep:'a\nb'`            | `a`, newline, `b`   | `\n` `\t` `\r` `\b` `\f` and `\uXXXX` are honoured |
| `note:'it\'s fine'`     | `it's fine`         | escaping a quote works                             |
| `note:"it's fine"`      | `it's fine`         | or just use the other quote                        |

**Double any backslash you mean literally** — Windows paths and regexes are the common cases.

This applies only to values typed into `command`. Values passed through `inputs` bypass the
command grammar and retain their original JSON types, so paths, regular expressions, nested
objects, and arrays arrive exactly as sent. Resolution precedence is: explicit inline argument →
`inputs` → prompt default. On a
`-->` chain command `inputs` apply to the first segment's prompt; later segments take their
arguments from the command text and the previous step's output.

### Operators Quick Reference

<!-- illustrative-prompts: step2 prompt brainstorm analyze summarize research compare validate synthesize p -->

| Operator     | Syntax         | Example                    | Purpose                                 |
| ------------ | -------------- | -------------------------- | --------------------------------------- |
| Framework    | `^NAME`        | `^CAGEERF prompt`          | Apply framework                         |
| Chain        | `-->`          | `step1 --> step2`          | Sequential execution                    |
| Delegation   | `==>`          | `step1 ==> step2`          | Hand off step to sub-agent              |
| Repetition   | `* N`          | `>>prompt * 3`             | Repeat with same args (chain shorthand) |
| Gate (anon)  | `:: "text"`    | `:: 'cite sources'`        | Anonymous quality criteria              |
| Gate (named) | `:: id:"text"` | `:: security:"no secrets"` | Named gate with trackable ID            |
| Style        | `#id`          | `#analytical`              | Response formatting                     |

**A delegated step can be detached.** `==>` always blocks: the run waits at the step until the
worker's result comes back as `user_response`. A chain step (YAML `chainSteps[]` or a `workflow`
node) that declares `await: run` is **detached** instead — its brief renders the same way, the
parent spawns the worker in the background and resumes with `chain_id` and no `user_response` to
move on, and the worker's result reports later on any resume whose `HANDOFF RESULT` trailer names
the step's node token. A run cannot complete while a detached step it spawned has not reported.
There is no symbolic spelling for it. See [Detached
steps](delegated-steps.md#detached-steps-await-run).

**Repetition (`* N`) - Same Arguments:**

The `* N` operator unfolds to a chain with **identical arguments** on each step:

```bash
# Expansion: >>brainstorm topic:'ideas' --> >>brainstorm topic:'ideas' --> ...
prompt_engine(command:">>brainstorm * 5 topic:'startup ideas'")

# Mid-chain repetition: >>analyze --> >>analyze --> >>summarize
prompt_engine(command:">>analyze * 2 --> >>summarize")

# Each iteration uses the same plan_path
prompt_engine(command:">>strategic_implement * 3 plan_path:'./plan.md'")
```

**Varied Arguments per Step (use explicit chain):**

For **different arguments** on each step, use explicit `-->` chain syntax instead:

```bash
# Different topics per research step
prompt_engine(command:">>research topic:'A' --> >>research topic:'B' --> >>compare")

# Different inputs per validation step
prompt_engine(command:">>validate input:'step1' --> >>validate input:'step2' --> >>synthesize")
```

**Repetition vs Chain Decision:**

| Pattern     | Syntax                  | Use When                                                   |
| ----------- | ----------------------- | ---------------------------------------------------------- |
| Same-args   | `>>p * N`               | Same task repeated for variety (brainstorming, validation) |
| Varied-args | `>>p arg1 --> >>p arg2` | Different inputs per step                                  |

> **Context propagation:** Each chain step receives the previous step's output automatically, regardless of whether you use `* N` or explicit chains.

**Style examples:**

```bash
# Apply analytical style to a report
prompt_engine(command:"#analytical report topic:'Q4 metrics'")

# Combine style with framework
prompt_engine(command:"#procedural ^CAGEERF tutorial subject:'React hooks'")

# Available styles: analytical, procedural, creative, reasoning
```

### Modifiers (Put First)

| Modifier     | Effect                            |
| ------------ | --------------------------------- |
| `%clean`     | No framework/gate injection       |
| `%lean`      | Gates only, skip framework        |
| `%judge`     | Show guidance menu, don't execute |
| `%framework` | Framework only, skip gates        |

**`%clean` and `%framework` withhold every gate, so a call that also asks for one is refused.** A
`gates` entry, a `::` operator (`:: "criterion"`, `:: id:"criterion"`, a canonical id), or a gate
on a submitted workflow node, sent together with `%clean` or `%framework`, refuses the whole call
before any gate registers, with a `[gate-suppressed]` line naming the modifier and every gate the
call requested. `gates.enabled: false` in config and the runtime switch (`system_control`
`action:"gates", operation:"disable"`) are refused the same way. Drop the modifier, or the gates;
`%lean` keeps your gates without the framework. Gates a prompt's author configured are not your
request: `%clean >>research_chain` still runs, without them. A `:: verify:"command"` gate is not refused,
because shell verification runs whatever the modifier. Before this, each of these ran the prompt
with no gate and no warning.

```bash
# Skip all injection for quick iteration
prompt_engine(command:"%clean my_prompt input:'test'")

# Get framework/gate recommendations without executing
prompt_engine(command:"%judge analysis_report")
```

<details>
<summary><strong>Parameters</strong></summary>

| Parameter       | Type    | Purpose                                                                                                                                                                                                                                                                                        |
| --------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `command`       | string  | Prompt ID with operators and arguments                                                                                                                                                                                                                                                         |
| `chain_id`      | string  | Resume token for continuing chains                                                                                                                                                                                                                                                             |
| `user_response` | string  | Your output from previous step (for chain resume)                                                                                                                                                                                                                                              |
| `gate_verdict`  | object  | Structured review object; a string is refused. Required semantic criteria use `per_gate[].evaluation` with server-issued binding and captured evidence. See [Gate Verdict Formats](#gate-verdict-formats). Rationale required.                                                                 |
| `gate_action`   | enum    | Core run control: `abort` stops any nonterminal run; `pause` and `resume` hold it for [conversation](#pausing-a-chain-for-conversation); `resume`/`accept_alternative` also resolve a blocking-unknown hold. `retry`/`skip` resolve exhausted reviews and are unavailable while gates are off. |
| `gates`         | array   | Quality gates (IDs, quick checks, or full definitions)                                                                                                                                                                                                                                         |
| `force_restart` | boolean | Restart chain from step 1                                                                                                                                                                                                                                                                      |
| `inputs`        | object  | Typed prompt arguments. Nested objects and arrays stay structured; explicit inline arguments win on key conflicts.                                                                                                                                                                             |
| `observations`  | array   | Typed unknowns discovered/resolved this step, feeding the per-run unknowns ledger. See [Unknowns Ledger](#unknowns-ledger).                                                                                                                                                                    |
| `workflow`      | object  | A structured multi-step run submitted instead of a command string. Mutually exclusive with `command` and `chain_id`. See [Workflow Submission](#workflow-submission).                                                                                                                          |
| `remainder`     | object  | Rewrite the rest of a running chain after a blocking unknown invalidated its shape. `{mode:'replace'\|'append', nodes:[…], edges?:[…]}`, requires `chain_id`. See [Blocking-unknown interrupt](#blocking-unknown-interrupt).                                                                   |

</details>

### Chain Execution

<!-- illustrative-prompts: step1 step2 analysis recommendations -->

For step schemas, input mapping, and retries, see the [Chain Schema Reference](./chain-schema.md).

Each step is addressed internally by a stable node id, not by its position. A YAML step may set
`id:` explicitly (kebab-case, unique within the chain); when omitted, the id defaults to a slug of
`stepName`. Symbolic chains (`>>step1 --> >>step2`, no YAML) have no step names to slug, so the
parser mints frozen `n1`, `n2`, … ids once at parse time instead. Either form is a stable node id
you can hand to `target_step_id` — see [Chain Step Targeting](#chain-step-targeting) below. Client
integrations that only track position are unaffected: `chain_id`, resume, and every response shape
still speak integer step numbers.

**Start a chain:**

```bash
prompt_engine(command:"research topic:'security' --> analysis --> recommendations")
```

**Resume a chain** (after completing a step):

```bash
prompt_engine(
  chain_id:"chain-research#2",
  user_response:"Step 1 complete. Key findings: ..."
)
```

**Handle gate reviews:**

```bash
prompt_engine(
  chain_id:"chain-research#2",
  gate_verdict:{overall:"PASS", rationale:"All sources cited"}
)
```

**Combined resume for ordinary reviews:**

```bash
prompt_engine(
  chain_id:"chain-research#2",
  user_response:"Step 2 output...",
  gate_verdict:{overall:"PASS", rationale:"criteria met"}
)
```

Notes:

- Verdicts are only read from `gate_verdict`; they are not parsed from `user_response`.
- A verdict answers the review of one node. When `user_response` ends with a `HANDOFF RESULT`
  trailer, the verdict goes to the review of the node its `node: <token>` line names, and is
  refused by name when that node does not exist or has no open review. Without a trailer it
  answers the review of the step the run stands on, or else the run's open review of a step it
  already left (a structural review opened after the capture moved on). That review closes, and
  the run stays on the step it moved to.
- While the run stands on a step awaiting review, send `PASS` alone to accept its saved answer.
  A `PASS` does not accept an answer whose [required sections](../guides/phase-guards.md#phase-guard--gate-composition)
  are missing or break a section rule: the step stays, and the `PASS` spends an attempt unless it is refused
  (a gate's shell or script check fails too, or a gate needs a written judgment it did not bring).
  For a reminder or missing-sections review, send the whole corrected `user_response` on its
  own to save it for the next verdict. Where the review accepts a combined call, sending
  `PASS` with changed text submits a correction to that step. The reply names the saved
  correction and asks for the next step's answer in a separate call once the run advances.
  [Bound semantic reviews](#bound-semantic-report-acceptance) require their own submission sequence.
  When a bound review keeps its saved answer, the reply tells you which step kept it.
- On PASS without an existing review, the chain continues; on FAIL, a review screen is created
  with context.
- The FAIL that spends a review's last attempt answers with a "Retry Limit Reached" block
  offering `gate_action`. The review is then exhausted: a further `gate_verdict` is refused and
  records nothing. `gate_action:"retry"` resets the counter and reopens the review;
  `gate_action:"skip"` closes it without a verdict and goes on with the saved answer, so it is
  offered and taken only when there is one. Independently, `gate_action:"abort"` stops
  the whole run before review admission, including before retry exhaustion.

### Pausing a Chain for Conversation

To discuss a step with the user before answering it, pause the run. Both calls carry `chain_id`
and nothing else; any other parameter beside them is refused before anything changes.

```bash
prompt_engine(chain_id:"chain-research#2", gate_action:"pause")
prompt_engine(chain_id:"chain-research#2", gate_action:"resume")
```

While paused, every other workflow call on the run is refused; `abort` still ends it, and reads
show the pause without touching the run. `handoff:true` is taken: it issues a new token for the
paused run, and the one the pause reply printed stops working. `resume` returns the step or review the run already owed,
unchanged; answer it in a separate call. The pause reply's text carries a single-use recovery
token: after the server stops, `prompt_engine(claim_token:"hnd_…")` from the same scope holds the
run, still paused, and returns a successor token. This is not the
[blocking-unknown interrupt](#blocking-unknown-interrupt) pause that `budget.pauseOnBlocking`
raises. Behavior, recovery and limits:
[Pausing a Run for Conversation](chain-runs.md#pausing-a-run).

A pause, a resume, a call refused because the run is paused, and a paused claim each carry
`structuredContent.conversation_control`, so a client or hook can act without parsing text:

```text
{kind:"conversation_control", outcome, refusal?:{reason, retryable},
 run?:{runId, chainId, scope:{organizationId, workspaceId, continuityScopeId}, currentNodeId,
       step:{current, total}, pause:{kind:"conversation", nodeId, pausedAt} | null,
       obligations:[{kind, nodeId, step, review?:{kind, phase}}]}}
```

`scope.organizationId` is an optional owner label, or `null` when omitted. It grants no permissions.
[`scope.workspaceId` selects the workspace](../guides/identity-scope.md).

| `outcome`        | Meaning                                                                             |
| ---------------- | ----------------------------------------------------------------------------------- |
| `paused`         | The pause was recorded.                                                             |
| `already-paused` | The run was already paused; the original pause is kept.                             |
| `resumed`        | The pause was cleared; `obligations` is what the run owes now.                      |
| `claimed`        | A paused run was claimed by this server and is still paused.                        |
| `refused`        | Nothing changed. `refusal: {reason, retryable}` says why; only `busy` is retryable. |

`refusal.reason` is `conversation-paused` (a workflow call on a paused run), `unknown-session`,
`scope-mismatch`, `ownership-lost`, `run-terminal` (the run completed, failed or was cancelled),
`recovery-credential-missing` or `busy` (a request on the run was still in flight). `run` is absent
when the run could not be identified. An obligation's `kind` is `step`, `review`,
`blocking-unknown`, `exhausted-retry`, `shell-verification` or `detached-report`; the list may be
empty for a run past its last step with nothing held.

**The recovery token is never inside the packet.** It is in the reply text of a pause or a paused
claim, and therefore in `structuredContent.message`, the text mirror some clients hand the model.
Anything that stores structured content should store the packet, not `message`.

### Gates: Four Ways to Validate

For gate configuration, enforcement modes, and custom definitions, see the [Gate Configuration Reference](./gate-configuration.md).

```bash
# 1. Anonymous inline criteria (simplest)
prompt_engine(command:"report :: 'cite sources, include confidence levels'")

# 2. Named inline gates (with trackable IDs)
prompt_engine(command:"code_review :: security:'no secrets' :: perf:'O(n) or better'")
# Creates gates with IDs "security" and "perf" for tracking in output

# 3. Registered gate IDs
prompt_engine(command:"analysis", gates:["technical-accuracy", "research-quality"])

# 4. Quick gates (recommended for dynamic validation)
prompt_engine(command:"code_review", gates:[
  {"name": "Test Coverage", "description": "All functions have unit tests"},
  {"name": "Error Handling", "description": "Proper try/catch patterns"}
])
```

**A criterion or a `verify:` command cannot contain a quote character.** The text is delimited by
`"` or `'`, and there is no escape, so `:: "it's fine"` is refused at parse, naming `::` and the
quote. Reword the text without it: `:: "it is fine"`.

**One quoted text can hold several criteria.** `,`, `;` and `|` separate them, so
`:: 'cite sources, note confidence'` is two criteria, each listed as its own item in the response.
The word `and` does not: `:: "errors and warnings are logged"` is one criterion.

**A criterion cannot be empty or blank.** `:: ""`, `:: "   "`, `:: security:"  "`, or a step's
`inlineGateCriteria` holding `""` or `"   "`, refuses the whole call before any gate registers,
with a `[gate-criteria-invalid]` line quoting the criterion and the accepted forms
(`:: "criterion"`, `:: id:"criterion"`, `:: verify:"command"`). A gate with no criterion could
neither pass nor fail, so the call is refused rather than run without the gate you asked for.

**Named inline gates** (`:: id:"criteria"`) are useful when you want:

- Trackable gate IDs in output (shows as "security" not "Inline Validation Criteria")
- Multiple distinct validation criteria in one command
- Self-documenting commands that LLMs can parse unambiguously

A named inline gate, a full gate definition in `gates`, or a prompt's inline gate definition may
not take a canonical gate's id (`:: content-structure:"…"`, `gates:[{id:"content-structure",
criteria:[…]}]`). Registered, it would replace that gate's criteria for every run on the server.
A named inline gate or request gate under a canonical id refuses the whole call, before any run
starts or advances, with a `[gate-id-canonical]` line naming the gate in the addressed rejection
([Workflow IR](workflow-ir.md)); `gates:[{id:"content-structure"}]` alone is a reference to the
canonical gate and is not refused. A prompt's inline gate definition under a canonical id is
skipped with a logged warning naming the id, and the run keeps the canonical gate.

**A `gates` entry the server cannot register refuses the call.** A blank string (`"   "`), a
blank `criteria` or `pass_criteria` entry, an object whose every criterion, guidance and
description is blank (`{name:"Tone", description:"  "}`), an `id` or `name` sent blank
(`{name:"  ", description:"Plain and direct"}`), or a bare `{id:"…"}` naming neither a
registered gate nor one the run already holds is refused before any gate registers, with a
`[gate-criteria-invalid]` line naming the entry by position (counted across `gates`, then
`workflow.gates`) and its id or name, and the accepted forms. An entry whose id the run holds is
that gate, so a resume may re-send `{id:"cites"}` alone. A run resumed in another server process
re-registers the gates it recorded when it started and is never refused for them. None of these
starts the run without the gate.

**A full temporary gate registry releases idle runs, then refuses.** The server keeps up to 100
temporary gates. At that limit it drops expired gates, then releases the gates of runs that have
gone an hour without a call, oldest first, until there is room. A released run loses nothing: its
next call re-registers its gates, and they render and review as before. A gate
of a run used within the hour, or of a call in progress, is never evicted. When that frees no
room, the registration fails the call with a message saying so: complete an open run, or send
fewer gates, and retry.

### Chain Step Targeting

<!-- illustrative-prompts: draft polish -->

A full gate definition may target one chain step by 1-based position (`target_step_number`) or by
its stable node id (`target_step_id`) — supply whichever you have. A position target is
cross-resolved to a node id once, at gate registration, against the node list as it exists at
that moment; from then on the gate is bound to that node id, and selection matches on node id
first, falling back to the ordinal only for gates or chains carrying no node id. This matters once
a run can mutate (see [Adaptive Mutation](#adaptive-mutation)): binding by node id means an
insertion ahead of the gate's target cannot silently retarget it to whatever step now sits at that
ordinal. A gate whose target node is later skipped never fires — see below.

A registered gate sent as `{"id": "my-gate"}` takes the same targets on the call that starts the run.
First named on a later call, it reviews only the step that call answers. See
[Which step a gate reviews](chain-runs.md#which-step-a-gate-reviews).

```bash
# Target by position
prompt_engine(command:"draft-outline --> draft --> polish", gates:[
  {
    "name": "Outline covers required sections",
    "description": "Every required section is listed before drafting begins",
    "target_step_number": 1
  }
])

# Same target, addressed by the step's node id instead
prompt_engine(command:"draft-outline --> draft --> polish", gates:[
  {
    "name": "Outline covers required sections",
    "description": "Every required section is listed before drafting begins",
    "target_step_id": "draft-outline"
  }
])
```

A request gate's `target_step_id` must name a node the run declared; any other id is refused
`gate-target-missing` before anything runs, never widened to every step. A node that named a chain
prompt is addressed by its declared id, and the gate reviews that node's last step; its expanded
step ids (`x-b`) are not addressable. On a resume (`chain_id`), a gate in either form targeting a
step the run has already passed, or the step the call answers, could never fire: it is refused by
name as `gate-target-passed` (`target_step_id "b" names the step this call answers; target "c" or
later`) and the run stays where it was. A gate re-sent under an `id` the run already holds is that
same gate, so a client re-sending its gates on every call is accepted after their step. A target
later retired by the adaptive mutation policy (`milestone:"skipped"`) selects nothing — checked
per call against the run's live node list, not just once at registration.

### Visibility Policy

A `chainSteps` entry in `prompt.yaml` may declare `visibility`, withholding or exposing named
chain-run context items from later steps' default render:

```yaml
chainSteps:
  - promptId: analyze
    stepName: Analyze (step 1)
    visibility:
      withhold: [previous_step_output]
```

`withhold` and `expose` each take zero or more items from the fixed vocabulary
`previous_step_output | chain_history | unknowns_ledger`. An unrecognized item fails the prompt's
load, naming the allowed values. A step's `withhold` affects every LATER step's default render,
never its own; a later step's `expose` overrides that withhold for itself only. A chain that
declares no `visibility` anywhere withholds nothing.

A delegated (`==>`) step's envelope excludes withheld items and reports their names on one
manifest line so the sub-agent knows what it does not have. See [Visibility
Policy](chain-runs.md#visibility-policy) for full semantics, the per-item
meaning, and its honest ceiling.

### Workflow Submission

`prompt_engine` accepts a **third command source** beside a command string and a chain resume: a
structured Workflow IR on the `workflow` parameter. It expresses what the string grammar cannot —
stable node ids, per-step visibility, gate bindings, delegation hints, input/output mappings and a
declared budget.

```bash
prompt_engine(workflow:{
  version: 1,
  nodes: [
    { id: "research", promptId: "research_docs", args: { topic: "caching" } },
    { id: "review",   promptId: "code_review",   subagentModel: "fast",
      visibility: { withhold: ["chain_history"] } }
  ],
  edges: [{ from: "research", to: "review" }],
  gates: [{ id: "source-quality", target_step_id: "research" }],
  budget: { maxInsertions: 1, declaredCostCeiling: 50000 }
})
```

The call returns the run's first step and a `chain_id`; resume it like any other chain. An accepted
workflow **is** an ordinary chain run — the `chain_runs` and `chain_run_nodes` rows are
structurally identical to an equivalent prompt-backed chain run, and node ids are the same id space
`target_step_id` addresses (see [Chain Step Targeting](#chain-step-targeting)).

| Rule                         | Behavior                                                                                                                                                    |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Exactly one source**       | `command`, `chain_id` and `workflow` are mutually exclusive. Two of them is a rejection, never a precedence decision.                                       |
| **Edges are order**          | Edges are dependencies, linearized into one run order (ties broken by declaration order). There is no branching. With no edges the order is `nodes[]`.      |
| **Caps narrow only**         | `maxNodes` (32), `maxFanOut` (8), `maxInsertions` (3) are enforced; a budget asking for more is rejected, never clamped. `declaredCostCeiling` is recorded. |
| **Rejection writes nothing** | An invalid workflow returns one addressed line per problem and creates no run, no session, no version.                                                      |
| **`gates` combine**          | A workflow's own `gates` and the `gates` parameter are concatenated, not exclusive.                                                                         |

A rejection names its subject and its rule:

```
❌ Workflow rejected — 2 problems found. Nothing was executed and no run was created.

• [unknown-prompt] node "draft": Node "draft" references prompt "write_summry", which is not registered
• [cap-exceeded] workflow: budget.maxNodes of 64 exceeds the server cap of 32; a declared budget may only narrow a cap, never widen it
```

A resume refused in the same shape (a request gate targeting a step the run has already passed)
names its run instead: `Nothing was executed and run \`chain-…#1\` was not moved: its state is
what it was before this call.` The run is still open, and the next call resumes it as before.

Full field reference, the linearization rule, and the complete rejection vocabulary:
[Workflow IR Reference](./workflow-ir.md).

#### Compiling a plan tier into a submission

You rarely hand-write a submission. `>>strategic_implement` compiles one from a tier-gated plan
file — the table `>>implementation_plan` emits — one tier per submission:

| Plan artifact                   | Compiles to                                                               |
| ------------------------------- | ------------------------------------------------------------------------- |
| Row id `1.2` in tier T1         | Node id `t1-2` (kebab slug; edges and gates address it)                   |
| The row's Change text           | `stepName`                                                                |
| The row's Depends column        | `edges` — `{ "from": "t1-1", "to": "t1-2" }`                              |
| `gates: <id>` in a row's Verify | That node's `inlineGateIds`, so review fires ON the row                   |
| The tier's gate criterion       | A run-level gate whose `target_step_id` is the tier's LAST node id        |
| `execution_dispatch` Agent cell | `subagentModel` (`heavy`/`standard`/`fast`); `main thread` emits no field |
| A delegated row                 | A node whose `promptId` is `strategic_worker` — the worker brief          |

A row with no Depends keeps its declared place, which is what the linearization does with it
anyway. Rows already marked ✓ are skipped. Gate verdicts, tier acceptance, open-question rulings,
handoff acceptance, branch merges, and the scope check are never compiled into a node — they stay
with the calling planner session, which dispatches rows rather than editing source. `subagentModel`
is a hint and binds nothing; the `Agent` tool binds a model per spawn and `Workflow` `agent()` binds
model plus effort.

### Shell Verification Gates (Ralph Mode)

<!-- illustrative-prompts: implement fix-bug refactor feature bugfix -->

Ground-truth validation via shell command exit codes. Exit 0 = PASS, non-zero = FAIL.

```bash
# Basic verification
prompt_engine(command:">>implement :: verify:'npm test'")

# With preset (controls retry limits)
prompt_engine(command:">>fix-bug :: verify:'pytest' :full")

# Presets: :fast (1 attempt), :full (5), :extended (10)
prompt_engine(command:">>refactor :: verify:'cargo test' :extended")

# Explicit options override presets
prompt_engine(command:">>feature :: verify:'npm test' max:8 timeout:120")

# Autonomous loop (Stop hook integration)
prompt_engine(command:">>bugfix :: verify:'npm test' :full loop:true")
```

**How it works:**

1. The command runs after the step accepts an answer. The call that renders the prompt has no accepted answer to check, even when that call carries a `user_response`. On an arrow chain the check belongs to the step it is typed after: that step's reply names it on a `Check:` line, and no other step runs it. Typed on a prompt that is itself a chain, it checks each of that prompt's steps, each with its own attempt budget (`max:N` bounds each step).
2. A chain step is held while its check is pending: the run stays on that step until the check passes or a `gate_action` moves it.
   A `gate_verdict` sent in the same call as the answer grades the step once: when the check passes, the step advances in that call and the reply shows the result under `Shell Verification Results`; when it fails, the reply shows the failure and the step stays held. A resumed gate review may ask for another verdict.
   While shell attempts remain and any open review accepts corrections, send the whole corrected `user_response` on its own to save it and rerun the command. If the gate review is exhausted, answer it first with `gate_action`. Where the review accepts a combined call, the same answer can carry a verdict. The reply names the step that saved it. A gate needing a written judgment takes the correction on its own and opens a fresh review attempt on the new text without spending an attempt.
   A passing check can still leave a missing-sections review open. Its counter survives a shell failure. A changed answer submitted with a `PASS` spends one review attempt if it still misses the required sections.
3. If the check fails with attempts remaining and the review accepts a correction, the reply asks for a corrected answer.
4. If FAIL + max reached → escalation (user chooses `retry`/`skip` via `gate_action`; `abort` stops the whole run at any time). The exhausted reply asks for a `gate_action`. `retry` reopens the check for a corrected answer. `skip` answers with a line naming the check and the step, says that it did not pass, and says when the step still awaits its gate review. A replacement sent with a verdict for that step is refused while the check is exhausted. A verdict for a detached step still goes to that step’s review.
5. When a step has both an exhausted gate review and a pending check, a `retry` or `skip` action answers the review only. After a review skip, the check still holds the step. If it has attempts left, a corrected answer reruns it. If it is exhausted, send `retry` to reset the shell check or `skip` to bypass it. Skipping the review and then the check moves the run on. If you sent a new answer after skipping the review, that answer gets a review of its own.
6. With `loop:true` → Stop hook blocks completion until tests pass

**Presets:**

| Preset      | Attempts | Timeout |
| ----------- | -------- | ------- |
| `:fast`     | 1        | 30s     |
| `:full`     | 5        | 5 min   |
| `:extended` | 10       | 10 min  |

**Options:**

| Option      | Description                             |
| ----------- | --------------------------------------- |
| `max:N`     | Override max attempts                   |
| `timeout:N` | Override timeout in seconds             |
| `loop:true` | Enable autonomous Stop hook integration |

See [Ralph Loops Guide](../guides/ralph-loops.md) for advanced patterns including context isolation and checkpoints.

### Built-in Commands

These work without defining prompts:

```bash
prompt_engine(command:">>listprompts")     # List all prompts
prompt_engine(command:">>help")            # Show help
prompt_engine(command:">>status")          # Server status
prompt_engine(command:">>gates")           # List canonical gates
prompt_engine(command:">>gates security")  # Search gates by keyword
prompt_engine(command:">>guide gates")     # Gate syntax reference
```

### Script Tool Execution

Prompts can include script tools that auto-trigger when user args match the tool's JSON schema. This enables wizard-style meta-prompts.

**Bundled creation lifecycle:**

| Phase       | What happens                                                                                 | Example                                                                                                                            |
| ----------- | -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| **Design**  | Partial inputs render guidance and the supported fields                                      | `>>create_gate name:"Code Quality"`                                                                                                |
| **Prepare** | Inputs match the builder schema; its script maps supplied fields into a draft                | `>>create_gate id:"code-quality" name:"Code Quality" description:"Checks code quality" guidance:"Check naming, errors, and tests"` |
| **Create**  | The client submits the reviewed draft through `resource_manager` when creation is authorized | `resource_manager(resource_type:"gate", action:"create", ...)`                                                                     |

The three bundled authoring prompts differ at preparation:

| Prompt               | Builder result                                                      | Server validation                                                                              |
| -------------------- | ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `>>create_prompt`    | `auto_execute` calls `resource_manager` with `action:"validate"`    | Validates the complete prompt draft without files or versions; create separately after success |
| `>>create_gate`      | Non-executing `draft` containing a gate `action:"create"` call      | Validates when the client submits creation                                                     |
| `>>create_framework` | Non-executing `draft` containing a framework `action:"create"` call | Validates when the client submits creation                                                     |

Builder `valid:true` means adapter readiness, not resource validity. Gate/framework creation has
no `validate` action or creation preview. Review the concrete draft, reuse existing task
authorization, and inspect the successful write receipt and loaded resource before reporting
creation. Existing prompts use `inspect(detail:"full") → preview(preview_action:"update") → update`
with the inspected `expected_version`; this maintenance preview is separate from new-resource
validation.

Builders expose current canonical creation fields and preserve nested definitions. Framework type
and version are server-derived.

### Reusable Workflow Authoring

`>>create_prompt prompt_type:"workflow"` designs a persistent prompt with `chain_steps`, optional
`edges` and `budget`, and applicable `artifacts`, gates, injection and delegation defaults.
Saved-chain `maxNodes`/`maxFanOut` declarations are persisted but do not enforce narrowed execution
limits; see [budget semantics](chain-schema.md#budget). Steps
carry stable `id`s, `args`, input/output mappings, retries, framework, inline gates, visibility,
model/agent settings, `delegated`, and `await`. See the [chain schema](chain-schema.md) for fields.

Existing external `promptId` references must resolve. A new owned reference
`<chain_id>/<child>` with one child segment scaffolds a placeholder child when the parent is
created. Inspect the loaded child ID, fill its content and settings through MCP, and reload/render
the assembled workflow before treating the scaffold as complete. See
[step reference resolution](chain-runs.md#step-references-must-resolve).

Dependency edges compile into an ordered chain; they supply neither conditional branching nor a
parallel DAG scheduler. `prompt_engine(workflow:{version:1,nodes:...,edges:...,budget:...})`
submits a runtime run rather than creating a catalog resource. The client spawns delegated or
detached workers using its agent capabilities. See [Workflow IR](workflow-ir.md).

See [Script Tools Guide](../guides/script-tools.md) for building your own.

> [!TIP]
> **New to prompts?** The [Build Your First Prompt](../tutorials/build-first-prompt.md) tutorial gets you from zero to a working prompt in under 5 minutes.

---

## `resource_manager` — Unified Resource Management

Create, update, delete, and manage prompts, gates, frameworks, and prompt categories through a single unified interface.

### Basic Syntax

```bash
resource_manager(resource_type:"prompt|gate|framework|category", action:"...", ...)
```

### Resource Types

| Type        | Description                     | Specific Actions                         |
| ----------- | ------------------------------- | ---------------------------------------- |
| `prompt`    | Template and chain management   | `analyze_type`, `analyze_gates`, `guide` |
| `gate`      | Quality validation criteria     | —                                        |
| `framework` | Execution frameworks            | `switch`                                 |
| `category`  | A prompt category's declaration | —                                        |

**`category` manages a `category.yaml`, not the directory of prompts around it.** A category
exists because a directory exists under the prompts root; `category.yaml` is the optional document
that gives it a name, a description, and the two MCP defaults its prompts inherit. So `create`
succeeds on a directory that already holds prompts — that is the first declaration, not a
duplicate — and `delete` removes the declaration and leaves every prompt in place, falling the
category back to a name and description derived from its directory name. The directory is removed
only when the declaration was the last thing in it.

`reload` takes no `id` for this type. There is no per-category registry entry; the whole category
set is rebuilt by the same walk that loads prompts.

### Common Actions

All resource types support these actions:

| Action     | Purpose                  | Required Params                      | Note                                   |
| ---------- | ------------------------ | ------------------------------------ | -------------------------------------- |
| `list`     | List all resources       | —                                    | _Prefer `resource://` URIs_            |
| `inspect`  | Get resource details     | `id`                                 | _Prefer `resource://` URIs_            |
| `validate` | Check without writing    | `id`; a prompt adds its draft fields | Prompt and gate; never writes          |
| `preview`  | Render a mutation        | `id`, `preview_action`               | Never writes; takes no `confirm`       |
| `create`   | Create new resource      | `id`, type-specific                  |                                        |
| `update`   | Modify existing resource | `id`, fields to update               |                                        |
| `delete`   | Remove resource          | `id`, `confirm:true`                 | `preview_action:"delete"` to preview   |
| `copy`     | Copy to another folder   | `id`, `location`                     | `preview_action:"copy"` to preview     |
| `reload`   | Hot-reload from disk     | `id` (optional)                      |                                        |
| `history`  | View version history     | `id`                                 |                                        |
| `rollback` | Restore previous version | `id`, `version`, `confirm:true`      | `preview_action:"rollback"` to preview |
| `compare`  | Compare two versions     | `id`, `from_version`, `to_version`   |                                        |

> **`confirm` rule:** `confirm:true` is declared exactly where a call deletes something you sent no replacement for: `delete`, `rollback`, and a prompt `update` with `tool_operation:"remove"`. Everywhere else, including gate, framework and category `update`, which delete nothing, `confirm` is refused by name.

> **Saved line:** a `create`, `update`, `copy` or `rollback` of a prompt, gate, framework or category ends its result with one last line, `saved: <absolute path of the file written>` (the resource's own YAML, or the one file an update or rollback rewrote alone, such as a prompt's `user-message.md`), and carries the path in `structuredContent.saved` where the result has structured content. An `update` that changes no file (it supplies no field, or repeats what is already on disk), or a `rollback` to a version every file already matches, succeeds with `nothing written: the request changed no file` as its last line instead; such an update records no new version. A `delete`, a refusal and a preview write no file and have no such line. Where the file lands: [Custom Resources](../guides/custom-resources.md#where-a-new-resource-is-saved).

> **Note:** For `list` and `inspect`, prefer [MCP Resources](#mcp-resources--token-efficient-discovery) (4-30x more token efficient). Use tool actions as fallback when filtering is needed or client doesn't support resources.

### Where a Call Acts: `location`

`create`, `update`, `delete`, `copy` and a prompt `validate` take `location`, the folder the call
acts on. `preview` takes it when its `preview_action` is `update`, `delete` or `copy`. Every other
action refuses it by name.

| Value            | Folder                                                                                    |
| ---------------- | ----------------------------------------------------------------------------------------- |
| `"project"`      | The project's `.claude-prompts/` (STDIO only)                                             |
| `"profile"`      | Your profile's resources folder                                                           |
| An absolute path | A folder listed in `paths.resources`, written as listed or as its `<type>/` subfolder     |
| `"bundled"`      | The package's own folder. Never deleted from; written only when it is already the default |

With no `location`, the call acts on the default write folder: the project's `.claude-prompts/`
when it exists, else `paths.writeTarget`, else your profile. Naming `project` when
`.claude-prompts/` does not exist creates it, and it becomes the default for that project. The
reply says so:

```text
"design_muse" is copied from ~/prompts/dev/resources/prompts into <project>/.claude-prompts/resources/prompts; the folder <project>/.claude-prompts/resources/prompts does not exist yet and is created, and from then on a write from this project that names no location lands in the project folder. The new copy at <project>/.claude-prompts/resources/prompts is what is served from then on.
```

A write that lands below a folder that already holds the id says so: that higher copy is still the
one served.

#### An update that would copy needs a named location

An `update` that names no `location`, for a resource served from a folder other than the default
write folder, is refused before anything is written. The reply lists what you may name, and the same
call sent again with one of them goes through:

```text
"design_muse" is served from /usr/lib/node_modules/claude-prompts/server/resources/prompts today. This call names no location, so it would copy it into <project>/.claude-prompts/resources/prompts (the default write folder here), and that copy would be what this project serves from then on. Nothing was written. To proceed the call must name one location: name the default location to make the copy at <project>/.claude-prompts/resources/prompts on purpose, or name another location to change or create the copy there. The locations you may name:
- project (<project>/.claude-prompts/resources/prompts) (default): does not hold "design_muse"
- profile (~/prompts/dev/resources/prompts): does not hold "design_muse"
```

#### What `inspect` says about locations

`inspect` of a prompt, gate, framework or category adds two keys to `structuredContent`:

- `locations`: each folder the type loads from, highest precedence first, with `kind`, `path`,
  `source`, `holdsResource` (this folder has the id) and `defaultWrite` (a call naming no location
  writes here).
- `write_forecast`: what a write naming no location would do, with `summary` in words and
  `requiresLocation: true` when an `update` would copy and so must name a location.

The text reply ends with the same forecast:

```text
📌 Write forecast (default location): "design_muse" would be edited in place at <project>/.claude-prompts/resources/prompts.
```

#### Copy a resource

`copy` places a copy of the resource in `location`, which is required. The source is the folder that
serves the id; when more than one holds it, `from_location` picks another. A category copies its
`category.yaml` only. A copy is refused, with nothing written, when the destination already holds
the id (use `update` with that `location`) or when both names point at the same folder.

```bash
resource_manager(resource_type:"prompt", action:"copy", id:"design_muse", location:"profile")
```

The reply is a write receipt:

```text
✅ **Prompt Copied**: Design Muse (design_muse)

Copied 3 file(s) from /usr/lib/node_modules/claude-prompts/server/resources/prompts/development/design_muse to ~/prompts/dev/resources/prompts/development/design_muse.

📜 **Version 1** saved (use `action:"history"` to view)

📍 **Write Receipt**
- Resource root: `~/prompts/dev/resources/prompts`
- Refresh: `loaded`
- Current version: `1`
- Affected files:
- ~/prompts/dev/resources/prompts/development/design_muse/prompt.yaml
- ~/prompts/dev/resources/prompts/development/design_muse/system-message.md
- ~/prompts/dev/resources/prompts/development/design_muse/user-message.md
```

To see what would happen first, send `action:"preview"` with `preview_action:"copy"` and the same
`location`. It names the files and folders and writes nothing.

### Prompts

```bash
# List all prompts (prefer resources)
ReadMcpResourceTool uri="resource://prompt/"

# Filter by category (use tools when filtering needed)
resource_manager(resource_type:"prompt", action:"list", filter:"category:analysis")

# Get prompt details (prefer resources)
ReadMcpResourceTool uri="resource://prompt/security_audit"

# Create a prompt
resource_manager(
  resource_type:"prompt",
  action:"validate",
  id:"weekly_report",
  name:"Weekly Report Generator",
  category:"reporting",
  description:"Generates formatted weekly status report",
  user_message_template:"Generate a weekly report for {{team}} covering {{date_range}}",
  arguments:[
    {"name":"team", "type":"string", "required":true},
    {"name":"date_range", "type":"string", "required":true, "defaultValue":"this_week"}
  ]
)

# After reviewing the normalized draft, repeat the same call with action:"create".

# Update a prompt
resource_manager(resource_type:"prompt", action:"update", id:"weekly_report", description:"Updated")

# Delete a prompt
resource_manager(resource_type:"prompt", action:"delete", id:"old_prompt", confirm:true)

# Get execution type recommendation
resource_manager(resource_type:"prompt", action:"analyze_type", id:"my_prompt")

# Get gate suggestions
resource_manager(resource_type:"prompt", action:"analyze_gates", id:"my_prompt")
```

#### Prompt Authoring and Maintenance

`action:"validate"` runs the same prompt-ID, content-union, template, reference, argument, chain,
gate, and complete script-tool checks as `create`, but writes no file, records no version, and does
not refresh the registry. Creation accepts inline content only: `user_message_template`, non-empty
`chain_steps`, or `system_message`. Author-provided file paths are not part of the tool contract.
Script tools must be complete definitions containing at least `id`, `name`, and executable
`script`; an array of tool IDs is not a creation payload.

Successful prompt writes return a machine-readable receipt with `config_path`, `server_root`,
`resource_root`, `affected_files`, category ship status, refresh status, whether the expected state
loaded after refresh, and the current version. A write whose refreshed registry does not match the
produced prompt is reported as an error, even when the filesystem transaction itself succeeded.

Any `resource_manager` result that carries both readable `content` text and `structuredContent` —
`validate`, `create`, `preview`, `update`, and `inspect` all do — also carries the same text in
`structuredContent.message`. Some MCP clients hand the model only `structuredContent` when a
result carries both, so a client reading solely the JSON half still receives the write receipt,
preview notice, or validation outcome. A result with `content` text only is unaffected.

Maintain an existing prompt through one bounded sequence:

```text
inspect(detail:"full")
→ preview(preview_action:"update", expected_version:<current_version>)
→ approval
→ update(expected_version:<current_version>)
→ reload
→ prompt_engine render smoke test
→ retain the write receipt
```

`expected_version` is an optimistic-concurrency token. A stale value returns the current version
and writes nothing; it cannot be combined with `skip_version:true`, because then the token would
not advance.

#### Patch Mode (Partial Update)

`action:"update"` accepts a `patch` array instead of (or alongside) full-body parameters — edit
one anchor in a text field without retransmitting the whole template:

```bash
resource_manager(
  resource_type:"prompt",
  action:"update",
  id:"weekly_report",
  patch:[
    {"field":"user_message_template", "old_string":"{{team}}", "new_string":"{{team_name}}"}
  ]
)
```

Send the identical payload with `action:"preview"` and `preview_action:"update"` to see the result
first:

```bash
resource_manager(
  resource_type:"prompt",
  action:"preview",
  preview_action:"update",
  id:"weekly_report",
  patch:[
    {"field":"user_message_template", "old_string":"{{team}}", "new_string":"{{team_name}}"}
  ]
)
```

Each operation is `{field, old_string, new_string, replace_all?}`:

| Field         | Type                                                               | Notes                                                                    |
| ------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------ |
| `field`       | enum: `user_message_template` \| `system_message` \| `description` | which text body to edit                                                  |
| `old_string`  | string, min length 1                                               | must match the current text exactly and (without `replace_all`) uniquely |
| `new_string`  | string                                                             | replacement text — empty string deletes the anchor                       |
| `replace_all` | boolean, optional                                                  | replace every occurrence instead of rejecting an ambiguous anchor        |

Operations apply in order, each against the previous one's output. A patch that cannot be applied
is rejected as a whole — nothing is written and no version is consumed:

| Rejection reason   | Cause                                                          |
| ------------------ | -------------------------------------------------------------- |
| `empty_old_string` | `old_string` was empty                                         |
| `target_absent`    | the prompt has no text for that field                          |
| `anchor_not_found` | the anchor does not occur in the field's current text          |
| `anchor_ambiguous` | the anchor occurs more than once and `replace_all` was not set |

`patch` cannot be combined with the full-body parameter it targets in the same call: sending
`user_message_template` or `system_message` alongside any `patch` operation is rejected, and
sending `description` alongside a patch that targets `description` is rejected the same way — send
one or the other. `action:"preview"` with `preview_action:"update"` renders the produced text and a
diff without writing anything or consuming a version; resend as `action:"update"` to apply it.
`patch` is update-only, and `action:"create"` rejects both it and `preview_action` explicitly,
since there is no existing prompt to patch or diff against.

#### Argument Updates (Partial Argument Edit)

`action:"update"` also accepts `argument_updates` — a structured, per-field overlay onto
**existing** arguments, addressed by `name`, for when only one argument's `description`, `type`,
`required`, `defaultValue`, or `validation` needs to change and resending the whole `arguments`
array would be wasteful:

```bash
resource_manager(
  resource_type:"prompt",
  action:"update",
  id:"weekly_report",
  argument_updates:[
    {"name":"team", "description":"Team or org name to summarize"}
  ]
)
```

Each entry is `{name, description?, type?, required?, defaultValue?, validation?}` — the same
shape as an `arguments` entry. `name` must match an argument the prompt already declares; there is
no upsert, so adding, removing, or renaming an argument still requires the full `arguments` array.
Every other field overlays onto the matched entry only when supplied — an omitted field leaves
that entry's current value untouched, and every argument not named by an update is unchanged.

`argument_updates` is mutually exclusive with `arguments` in the same call (send one or the
other), update-only like `patch` — `action:"create"` rejects it explicitly, since there is no
existing argument to overlay updates onto. Send the same payload as `action:"preview"` with
`preview_action:"update"` to see the merge before spending a version.

### Removing a field (`unset`)

Supplying a value SETS it; omitting it PRESERVES it. Neither says REMOVE, so clearing a field has
its own parameter:

```bash
resource_manager(
  resource_type:"prompt", action:"update", id:"my_prompt",
  unset:["system_message", "gate_configuration"]
)
```

This matters more than it looks. `system_message:""` writes an _empty_ system message rather than
dropping the key, and for the fields the writer carries forward off disk — `tools`, `injection`,
`register_with_mcp`, `mcp_prompt_mode`, `subagent_model`, `agent_type`, `composer` — omission is
already the signal to keep the current value, so before `unset` they could not be cleared at all.

Unsetting `system_message` also deletes `system-message.md`, so no orphan file is left pointing at
nothing.

**Prompts only.** `unset` is a prompt parameter, and sending it with `resource_type:"gate"`,
`"framework"` or `"category"` is refused by name before anything is written — removing a field
from those resources is not implemented. That refusal is not special to `unset`: every parameter the
tool publishes names the resource types that read it, and sending one to a type that does not read
it is refused rather than ignored.

**Refused by name:** `name`, `category`, `description`, `user_message_template`. They stay fully
settable — send a new value to change one — but a prompt missing any of them does not load, so
clearing them is not offered. Sending a field and unsetting it in the same call is also refused,
rather than resolved in an order you cannot see.

**Script tools have their own remove verb**, because unbinding and deleting are different acts:

| Call                                                          | Binding    | `tools/{id}/` on disk |
| ------------------------------------------------------------- | ---------- | --------------------- |
| `tools:[...]` (narrowed array)                                | replaced   | **kept**              |
| `unset:["tools"]`                                             | cleared    | **kept**              |
| `tool_operation:"add"` + `tools:[...]`                        | unioned    | written               |
| `tool_operation:"remove"` + `tool_ids:[...]` + `confirm:true` | subtracted | **deleted**           |

Only the last row destroys a file you sent no replacement for, which is why it is the only
`update` that requires `confirm:true`.

The reply to a `remove` says whether the version history can undo it. When a recorded version holds
the tool as it is now (every file in its folder, and the binding), the removal is recorded as a new
version and the reply names the version a `rollback` brings the tool back from. When none does,
because the tool was added or edited since the last version or its folder holds a file no version
records, the removal adds no version of its own and the reply says it cannot be undone.

### Undeclared parameters

**All three tools refuse an argument key their contract does not declare, naming the key.** This is
a security property, not a tidiness one — see [Why this is a security
property](#why-this-is-a-security-property) below.

```
'chain_step' is not a parameter of resource_manager.
'force_restrt' is not a parameter of prompt_engine.  Did you mean 'force_restart'?
'previw' and 'confirmed' are not parameters of system_control.
```

One refusal serves all three (`server/src/mcp/tools/shared/undeclared-parameters.ts`). It reads the
declared key set from the tool's **contract** (`server/tooling/contracts/*.json`) — the same set
`tools/list` publishes and a client validates against — names **every** undeclared key in one
message, and suggests the nearest declared name when the spelling is close (`enforcementMode` →
`enforcement_mode`). The refusal happens before dispatch, so nothing is written and no version is
spent.

`resource_manager` has a second, narrower refusal beside it: a parameter that IS declared but
belongs to another `resource_type` is refused naming the types that read it (see the per-type
refusal above). That one names only the first offender, because the owner list is the same
correction for all of them.

The same refusal also checks the **action**: a parameter its resource type owns is still refused on
an action that does not read it, naming the actions that do —
`'severity' is not read by resource_type:"gate" action:"inspect" — only by action:"create" and
"update".` Which actions read a parameter is the contract's own `commands[].parameters`
(`<type>:<action>`, and `common:<action>` for every type), so the declaration a reader consults and
the rule the router enforces are one list. `action:"preview"` reads what its `preview_action` reads.

#### A declared parameter the current state does not advertise

`prompt_engine` publishes a **union** of its reachable input shapes. `gates` and `gate_verdict`
are runtime-feature-gated. `gate_action` is a core field with its full enum: `retry`, `skip`,
`abort`, `pause`, `resume`, `accept_alternative`. With the runtime gate switch off, `abort`,
`pause`, `resume` and `accept_alternative` remain available; `retry` and `skip` receive a named
unavailable-action refusal before execution. A withdrawn parameter receives a declared-but-unavailable message:

```
'gate_verdict' is a parameter of prompt_engine, but not one this server is advertising right now:
the gate system is disabled, so nothing reads a gate parameter. Enable it with
`system_control action:"gates", operation:"enable"`, or drop it from this call.
```

#### Why this is a security property

Without this refusal, an undeclared key would be accepted, read by nobody, and the call would
answer **success**: `prompt_engine {command, force_restrt}` would return a normal prompt list, and
`system_control {action:"status", previw:true}` a normal status overview, both `isError: false`.

The cost is not a dropped convenience flag. A caller — or a model following a prompt-injected
instruction — that sends a **safety** flag under a slightly wrong name would get a success reply
while the server did the unguarded thing: a `preview` / `confirm` / `persist` typo would run the
guarded action unguarded. Refusing by name turns the whole class into a loud error at the
boundary.

#### Scope

- **Top-level `arguments` keys only.** `_meta` is a client-protocol field carried on `params`,
  beside `arguments`, never inside it, so it is out of reach and needs no exemption.
- **Nested object keys are covered too, by a different mechanism.** Every object schema reachable
  from a tool's parameters refuses an unknown key by its full path, with the nearest declared key:
  `'arguments[0].requred' is not a declared key — did you mean 'required'?`. The key is rejected
  during validation, so the message comes from each object's own zod `error` option
  (`shared/utils/nested-key-refusal.ts`) rather than from a handler, and the published JSON Schema
  is unchanged. A union reports the same way from the member the value's type selects, so a
  misspelled key inside an inline gate reads `'gates[0].descripton' is not a declared key — did
you mean 'description'?` rather than `gates.0: Invalid input`. The loader shares several of these
  objects (`injection`, `composer`, `artifacts`, argument `validation`, a step's `visibility`), so a
  YAML load error names the key the same way. `tests/unit/mcp-tools/nested-object-strictness.test.ts`
  walks the whole reachable graph and fails on any object that is neither closed nor listed below,
  on any closed object or union without that adapter, and plants a misspelling in every closed
  object to check the message a client reads.
- **Deliberately open, with reasons** — the only objects where an unknown key still survives:
  - the three tools' top-level parameters, so the refusal above can name the key and suggest a fix;
  - `chain_steps[]` and `chain_step_data`, because a chain step is an opaque object by decision
    (contrast the sibling `arguments`, which is a typed contract).
- **`gate_verdict` names the full path and the nearest declared key.** It is one strict object,
  so a misspelled nested key answers
  `'gate_verdict.per_gate[0].pased' is not a declared key — did you mean 'passed'?`. A value that
  is not an object — a string included — answers
  `gate_verdict takes the structured object, not a string.` followed by the object to resend.
- **A criterion has no `description`.** `pass_criteria[]` declares the fields each `type` reads and
  nothing else; a `description` on a criterion is refused. Nothing reads one — the reviewer-facing
  prose is the gate's own `guidance`, which is what the criteria summary renders.
- **Published schemas stay open at the top level.** `additionalProperties` is not set to `false` on
  a tool's own parameters, deliberately: the key has to ARRIVE for the server to name it and suggest
  a correction. Nested objects DO publish `additionalProperties: false`, which is what lets a client
  catch a nested typo before it sends.
- **Script tools are covered too** — see
  [script-tools.md § Security Model](../guides/script-tools.md#security-model).

### Chain edges

A chain may declare `edges` beside its steps — `{from, to}` dependency constraints naming step ids
(an explicit step `id`, or the kebab slug minted from `stepName`). They are ordering constraints,
never control flow; see [chain-schema.md](chain-schema.md#edges) for what the loader does with them.

**Edges and steps are one state.** An edge naming a step the chain does not declare, or a cycle, is
refused and the whole write is rolled back. So a `chain_steps` rewrite that drops a step an edge
still names must send the corrected `edges` in the same call:

```bash
resource_manager(
  resource_type:"prompt", action:"update", id:"my_chain",
  chain_steps:[{promptId:"research", stepName:"Research"}, {promptId:"draft", stepName:"Draft"}],
  edges:[{from:"research", to:"draft"}]
)
```

To drop every edge and keep the authored step order instead, send `unset:["edges"]`. Omitting
`edges` PRESERVES whatever the prompt already declares, like every other carried-forward field.

### Gates

To create the [use-units reminder](./gate-configuration.md#root-fields), send these
`resource_manager` arguments. Choose either the tool or the file to create the gate.

```json
{
  "resource_type": "gate",
  "action": "create",
  "id": "use-units",
  "name": "Use units",
  "type": "guidance",
  "description": "Keep measurements clear.",
  "guidance": "Give each measurement a unit.",
  "enforcement_mode": "informational"
}
```

Gate creation requires `id`, `name`, `description` and `guidance`. Omitting `type` on create
writes `validation`. The tool saves `guidance` in `guidance.md` and sets `guidanceFile` in
`gate.yaml`. To use this opt-in gate, include `use-units` in a prompt's `gateConfiguration.include`.

```bash
# Inspect the saved definition
resource_manager(resource_type:"gate", action:"inspect", id:"use-units")

# Read the gate catalog and guidance when MCP resources are enabled
ReadMcpResourceTool uri="resource://gate/"
ReadMcpResourceTool uri="resource://gate/use-units"
ReadMcpResourceTool uri="resource://gate/use-units/guidance"

# Warn and continue if a review fails
resource_manager(resource_type:"gate", action:"update", id:"use-units", enforcement_mode:"advisory")

# Delete a gate
resource_manager(resource_type:"gate", action:"delete", id:"old-gate", confirm:true)
```

Gate list and inspect show `[check]` for tool checks, `[evaluation]` for
evidence review and `[reminder]` for guidance. Mixed gates show
`[check + evaluation]`. Only shell checks add a command allowlist status.
The compact `resource://gate/` and individual gate resources use the same
labels. Permission describes the current server process. The result of a
check appears when it runs.

`validate` on a gate runs the examples its author placed beside `gate.yaml` (`examples:`, each a
file and the outcome it should get) through the gate's own check, with the same allowlist, allowed
directories and refused environment keys a review uses, and appends one line per example. It
writes nothing and records no version. A gate that declares no examples answers with its header
alone; a `✗` or `⛔` line makes the reply an error, and `structuredContent.examples` carries the
whole report.

```text
resource_manager(resource_type:"gate", action:"validate", id:"handoff-artifacts")

✅ **Gate loads**: `handoff-artifacts`

Nothing written; no version recorded.

Examples (2)
✓ examples/pass.md — expected pass, got pass
✓ examples/fail-missing-artifact.md — expected fail, got fail
```

The other three line shapes: `✗ <file> — expected pass, got fail (mismatch): <exit status>`;
`⛔ <file> — expected pass, refused: <reason>` when the executor would not run the command (an
unset `MCP_SHELL_VERIFY_ALLOWLIST` refuses every example); and, for a gate judged by the client
model, a header reading `Examples (2) — executed: no (judged by the client model; examples are not
executed)` over `· <file> — expected pass, not executed: <reason>` lines.

### Frameworks

```bash
# List all frameworks (prefer resources for discovery)
ReadMcpResourceTool uri="resource://framework/"

# Inspect framework (prefer resources — full content)
ReadMcpResourceTool uri="resource://framework/cageerf"

# Switch active framework (tools required)
resource_manager(resource_type:"framework", action:"switch", id:"react")

# Create a custom framework
resource_manager(
  resource_type:"framework",
  action:"create",
  id:"my-method",
  name:"My Custom Framework",
  description:"A custom problem-solving framework",
  system_prompt_guidance:"Apply my framework systematically...",
  phases:[
    {"id":"phase1", "name":"Define", "description":"Define the problem"},
    {"id":"phase2", "name":"Solve", "description":"Implement solution"}
  ]
)
```

### Categories

```bash
# List every category across the bundled, primary and overlay prompt roots
resource_manager(resource_type:"category", action:"list")

# Inspect one — renders only what category.yaml declares
resource_manager(resource_type:"category", action:"inspect", id:"analysis")

# Author the declaration a directory of prompts never had
resource_manager(
  resource_type:"category",
  action:"create",
  id:"analysis",
  name:"Analysis",
  description:"Analytical and research prompts",
  mcp_prompt_mode:"launch"
)

# Change one field; the rest is carried forward from the file
resource_manager(resource_type:"category", action:"update", id:"analysis", description:"Updated")

# Remove the declaration. Prompts in the directory are NOT removed.
resource_manager(resource_type:"category", action:"delete", id:"analysis", confirm:true)
```

<details>
<summary><strong>Key Parameters by Resource Type</strong></summary>

**Prompt Parameters:**

| Parameter               | Purpose                                                                                                                                                                           |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `category`              | Prompt category tag                                                                                                                                                               |
| `user_message_template` | Prompt body with `{{variables}}`                                                                                                                                                  |
| `system_message`        | Optional system message                                                                                                                                                           |
| `arguments`             | Array of `{name, type?, required?, description?, defaultValue?, validation?}`                                                                                                     |
| `composer`              | `{inputArgument}` mapping a client composer draft into a declared text argument                                                                                                   |
| `argument_updates`      | Update-only per-field overlay onto existing arguments by `name` — see [Argument Updates](#argument-updates-partial-argument-edit)                                                 |
| `patch`                 | Anchored replacements for `update` — see [Patch Mode](#patch-mode-partial-update)                                                                                                 |
| `preview_action`        | With `action:"preview"`: which mutation to render — `update` (prompt only), `rollback`, `delete` or `copy`. Writes nothing, consumes no version                                   |
| `expected_version`      | Prompt update concurrency token from `inspect`; stale values refuse before versioning or writing                                                                                  |
| `unset`                 | Update-only: CLEAR the named fields — see [Removing a field](#removing-a-field-unset)                                                                                             |
| `chain_steps`           | Chain steps; external `promptId`s must resolve, while owned one-level child references scaffold stubs                                                                             |
| `chain_step_operation`  | `add \| remove \| reorder \| update` — omit it to replace the whole array                                                                                                         |
| `budget`                | Stored chain budget; `maxInsertions`/`pauseOnBlocking` affect execution, cost is recorded, and `maxNodes`/`maxFanOut` are declarations only. See [Budget](chain-schema.md#budget) |
| `artifacts`             | What this run touches — `produces` (artifact kinds) and `fromArgument` (a declared argument carrying paths). Artifact-scoped gates attach from it                                 |
| `edges`                 | Chain dependency edges — `{from, to}` naming step ids. Send with `chain_steps` when a rewrite invalidates one; see [Chain edges](#chain-edges)                                    |
| `tool_operation`        | Update-only: `add` unions with the current tool binding, `remove` unbinds AND deletes — see [Removing a field](#removing-a-field-unset)                                           |
| `tool_ids`              | Tool ids for `tool_operation:"remove"`; refused without it                                                                                                                        |
| `gate_configuration`    | Gate include/exclude lists                                                                                                                                                        |
| `injection`             | Prompt-level injection control — `system-prompt`, `gate-guidance`, `style-guidance`                                                                                               |
| `register_with_mcp`     | Register as a native MCP prompt — **freezes the prompt against its category/global default**                                                                                      |
| `mcp_prompt_mode`       | `expand` (plain text) or `launch` (route through `prompt_engine`) — **same freeze**                                                                                               |
| `subagent_model`        | `heavy \| standard \| fast` capability hint for `==>` delegated steps                                                                                                             |
| `agent_type`            | Default host agent for this prompt's `==>` delegated steps                                                                                                                        |

`type` accepts `string \| number \| boolean \| object \| array`. `required:true` alone does not
block execution — enforcement only arms when the argument also declares a `validation` block
(`pattern`, `minLength`, `maxLength`).

A chain step naming a prompt that does not exist refuses the whole call, with one addressed line
per step (`step 2 references unknown promptId 'run_smoke_tests'`) — nothing is written, nothing is
scaffolded, and no version is consumed. The one exemption is a step named `<promptId>/<step>`, one
level deep, which this same call scaffolds into a sub-prompt directory. See
[Step References Must Resolve](chain-runs.md#step-references-must-resolve).

The last five are written into `prompt.yaml` verbatim and are otherwise carried forward untouched:
supply one and it is set, omit it and the prompt keeps whatever it already declared. Two of them
carry a one-way cost. `register_with_mcp` and `mcp_prompt_mode` are normally **resolved** through
prompt → category → global → built-in default, and setting either writes an explicit prompt-level
value that outranks all of them permanently — the prompt stops following any later change to its
category or global default, and only another explicit call moves it again. Set them when this
prompt must differ from its category; leave them out when it should follow along.

In `launch` mode the native MCP prompt returns a message that routes the call through
`prompt_engine`, listing the prompt's arguments and, for a single prompt, the gates it includes. A
chain prompt's launch message names no gates: a chain's gates belong to its steps and are resolved
when each step renders, so each step's own render names the gates that step enforces, and a list at
launch would be a second answer that can drift from the first.

Rollback restores `injection`, `subagent_model`, `agent_type`, `budget` and `artifacts` from the
target version's snapshot. `register_with_mcp` and `mcp_prompt_mode` keep their current on-disk
value across a rollback — a recorded value for those two cannot be distinguished from an inherited
default in older history rows, so restoring one could silently freeze a prompt that never declared
it.

**A chain's `edges` and its `tools` id list are recorded by no version, and a rollback leaves both
at their current on-disk value.** Neither survives loading — the loader linearises `edges` into
step order and drops them, and `tools` survives only as loaded definitions, not as the authored
ids — so the only source for either is the file itself, which four of the seven places that build
a prompt snapshot cannot read. Recording them at some of those places and not the others would
make every prompt edit write a duplicate history row and every prompt write report a false
post-write verification failure, so they are left out rather than half-recorded. ☐ open as of
2026-09-20 · closes when a loaded prompt carries the path to its own entry file. Until then, a
rollback of a chain whose edges have changed restores everything else and leaves the edges alone —
re-send them with `edges:` on an `update`.

**Gate Parameters:**

| Parameter                | Purpose                                                                                              |
| ------------------------ | ---------------------------------------------------------------------------------------------------- |
| `type`                   | Gate purpose. `validation` (default on create) or `guidance`.                                        |
| `gate_type`              | Classification. `custom` (default), `category` or `framework`.                                       |
| `activation`             | Select by artifact, category, framework or explicit request.                                         |
| `guidance`               | Reviewer instructions, required on create.                                                           |
| `subject`                | Reminder topic in kebab-case for `gates.harnessCovers`.                                              |
| `severity`               | Priority. `critical`, `high`, `medium` (default) or `low`.                                           |
| `pass_criteria`          | Array of criteria. Each entry has its own `type`.                                                    |
| `enforcement_mode`       | Writes `enforcementMode`. `informational` teaches, `advisory` warns and continues, `blocking` holds. |
| `block_response_on_fail` | Writes `blockResponseOnFail`. Set `true` to withhold step output on failure.                         |
| `retry_config`           | Retry settings (`max_attempts`, `improvement_hints`, `preserve_context`).                            |
| `evaluation`             | Reviewer settings `{mode, model?, strict?}` for `self` or `judge`.                                   |
| `calibration_suite_id`   | Opaque suite identifier. No path or private-case lookup.                                             |

See [enforcement modes](../guides/gates.md#enforcement-modes) for omitted modes and
[single prompts](../guides/gates.md#single-prompts-and-pending-reviews) for when review runs.

`pass_criteria` supports `inline_guidance` (declarative client assessment),
`framework_compliance`, `shell_verify` (command exit-status verification under operator allowlists),
and `script_tool` (registered script execution), plus `semantic_evaluation` for bound report
acceptance. Semantic criteria declare `id`, `target`, `question`, `evidence_requirements`, `result`
(boolean, category or anchored score), compatible `acceptance`, and optional `allow_not_applicable`
(default false). A `step_output` target uses server capture. An `artifact` target with opaque `id`
is a valid declaration, but runtime artifact capture is unavailable; it does not resolve a path.
Any other criterion type or field is refused. See
[Gate Definitions](../guides/gates.md) for execution controls and examples.

On update, omitted `gate_type`, `severity`, `enforcement_mode` and `block_response_on_fail`
retain their values. Setting `block_response_on_fail: false` clears the saved flag.

`evaluation` writes the `gate.yaml` block of the same name, the one
[judge mode](../guides/judge-mode.md) reads: `mode` is `self` or `judge` (required), `model` is
a model hint for the judge, and `strict` asks for failures first (under `judge` it defaults to
`true`). The block is written whole, so a supplied block replaces the gate's existing one rather
than merging into it. Omitted on update, the existing block is kept. `{"mode": "self"}` returns a
gate to self-review, but it is not the same as removing the block: a gate that declares no block
follows `gates.evaluation.defaultMode`, and no parameter removes the block. A key
the block does not declare is refused by path with the nearest declared key
(`'evaluation.stirct' is not a declared key — did you mean 'strict'?`).

**Category Parameters:**

| Parameter           | Purpose                                                                              |
| ------------------- | ------------------------------------------------------------------------------------ |
| `id`                | The category **directory name** under the prompts root — what the loader names it by |
| `name`              | Display name. Absent, the loader derives one from the id                             |
| `description`       | Description. Absent, the loader derives `Prompts in the <id> category`               |
| `register_with_mcp` | The category-level MCP-registration default every prompt in it inherits              |
| `mcp_prompt_mode`   | `expand` or `launch` — the category-level default every prompt in it inherits        |

`id`, `name` and `description` are all required to `create`; `CategorySchema` requires all three
and the write is refused without them. The two inheritance defaults are carried forward on an
update that omits them, the way gate `severity` is — supply one and it is set, omit it and the
file keeps what it declared.

Unlike the prompt-level versions of the same two parameters, these carry **no freeze hazard**:
this IS the middle level of the `prompt → category → global` chain, so a prompt that declares
nothing keeps following whatever the category says.

`inspect` renders a field only when `category.yaml` declares it, and says so plainly when the file
is absent. Nothing validates a `category.yaml` on load — the loader casts the parsed document — so
the write-time check is the only one there is, and a document whose `id` disagrees with its
directory is refused rather than silently served under the directory's name.

**Framework Parameters:**

| Parameter                | Purpose                            |
| ------------------------ | ---------------------------------- |
| `system_prompt_guidance` | Injected guidance content          |
| `phases`                 | Array of phase definitions         |
| `gates`                  | Gate include/exclude configuration |

**Framework advanced parameters.** All eleven were accepted before they were documented; they are
now declared in the tool schema, so a client can read each one's shape from the contract. Four land
in `framework.yaml`, six in `phases.yaml` and one in its own file, which matters when reasoning
about a partial write.

| Parameter                     | Lands in         | Purpose                                                                             |
| ----------------------------- | ---------------- | ----------------------------------------------------------------------------------- |
| `framework_gates`             | `framework.yaml` | **Required to create a framework.** Quality gates; each entry needs `id` and `name` |
| `template_suggestions`        | `framework.yaml` | Prompt-enhancement suggestions surfaced when active                                 |
| `framework_elements`          | `framework.yaml` | Section structure expected of a prompt                                              |
| `argument_suggestions`        | `framework.yaml` | Arguments the framework suggests a prompt declare                                   |
| `judge_prompt`                | own file         | Judge-prompt body, written where `judgePromptFile` points                           |
| `processing_steps`            | `phases.yaml`    | Ordered template-processing steps, with optional guards                             |
| `execution_steps`             | `phases.yaml`    | Execution steps with dependencies and expected output                               |
| `execution_type_enhancements` | `phases.yaml`    | Per-execution-type step overlays (chain vs single)                                  |
| `template_enhancements`       | `phases.yaml`    | System/user prompt additions and contextual hints                                   |
| `execution_flow`              | `phases.yaml`    | Pre/post/validation hooks around execution                                          |
| `quality_indicators`          | `phases.yaml`    | Per-phase keywords and patterns for compliance scoring                              |

**What a framework `update` keeps.** Everything the call does not change. A field you omit keeps
its stored value, and so does `version`: no parameter sets it, and only `create` writes `1.0.0`. A
file whose content the update does not change is not written at all, so its comments and
formatting survive. An edit to `quality_indicators` rewrites `phases.yaml` and leaves
`framework.yaml` byte-identical.

A file the update _does_ change is edited rather than re-rendered. Where every change replaces a
plain value or adds or removes a list item, only those lines move: comments, blank lines, key
order, quoting style and the wrapping of untouched values are left exactly as authored. A comment
between two list items belongs to the item below it and is removed with that item; a comment above
the first item belongs to the list and stays. Any other change to the file's structure — adding or
removing a key, or a value changing kind — still re-renders the document, which keeps the comments
but may re-wrap a long value.

</details>

> [!TIP]
> **Full schema reference:** [Prompt Schema](prompt-yaml-schema.md) · [Chain Schema](chain-schema.md) · [Gate Configuration](gate-configuration.md)

---

## `system_control` — Admin Operations

Runtime configuration and monitoring.

```bash
# Server health check
system_control(action:"status")

# List available frameworks
system_control(action:"framework", operation:"list")

# Switch active framework
system_control(action:"framework", operation:"switch", framework:"ReACT")

# View execution analytics
system_control(action:"analytics")

# List available gates
system_control(action:"gates", operation:"list")
```

### Actions

| Action              | Operations                                          | Parameters                                                                                                            | Purpose                                                                                                                                  |
| ------------------- | --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `status`            | —                                                   | `include_metrics`                                                                                                     | Runtime overview                                                                                                                         |
| `framework`         | `list`, `switch`, `enable`, `disable`               | `framework`, `reason`, `persist`, `show_details`                                                                      | Framework management                                                                                                                     |
| `gates`             | `list`, `enable`, `disable`, `status`, `health`     | `search_query`, `reason`, `persist`                                                                                   | Gate management                                                                                                                          |
| `analytics`         | `view`, `history`, `reset`                          | `limit` for history; `confirm: true` for reset                                                                        | Execution metrics                                                                                                                        |
| `config`            | `list`, `keys`, `get`, `validate`                   | `config: { key, value?, operation }` for `get` (one key's value + source) or `validate` (a per-key candidate check)   | Read-only: whole configuration, declared schema keys, one key's value, or a validity check — see [Config Operations](#config-operations) |
| `maintenance`       | `restart`                                           | `confirm: true`, `reason`                                                                                             | Server restart                                                                                                                           |
| `guide`             | —                                                   | `topic`, `include_planned`                                                                                            | Operation overview                                                                                                                       |
| `injection`         | `status`, `override`, `reset`                       | `type`, `enabled`, `scope`, `scope_id`, `expires_in_ms` for override                                                  | Session injection overrides                                                                                                              |
| `changes`           | `list`                                              | `source`, `resource_type`, `since`, `limit`                                                                           | Resource change audit log                                                                                                                |
| `session`           | `list`, `inspect`, `clear`                          | `session_id`, `show_details`                                                                                          | Chain session lifecycle                                                                                                                  |
| `execution_history` | `list`, `steps`                                     | `limit` for list; `session_id` for steps                                                                              | Chain execution ledger                                                                                                                   |
| `skills_sync`       | `status`, `export`, `sync`, `diff`, `pull`, `clone` | `client`, `scope`, `resource_type`, `id`, `preview`, `preview_detail`, `prune`, `output`, `file`, `category`, `force` | Export canonical resources as client skills — [Skills Sync](../guides/skills-sync.md)                                                    |

Every parameter is declared in the tool's input schema, which drops any field it does not declare
before the action runs. Two names are shared across actions with different values: `scope` is
`user` or `project` for `skills_sync` and `session`, `chain` or `step` for an injection override,
and `resource_type` takes `prompt`, `gate`, `framework` or `style` for `skills_sync` while the
change log records only `prompt` and `gate`. Each action refuses a value that belongs to the other.

### Status: Resource Locations

`system_control(action:"status")` includes a **Resource locations** section: every location of the
prompt type in precedence order with what it serves, the state of the bundle, a `profile:` line when
a `workspaces.jsonc` sits in the folder holding your workspace, and the ids one location hides
behind another.

```text
**Resource locations**
1. /home/you/shared/resources (listed) — 2 prompts, 0 gates, 0 frameworks, 0 styles
2. /usr/lib/node_modules/claude-prompts/server/resources (bundled) — 119 prompts, 12 gates, 6 frameworks, 9 styles
bundled (listed)
profile: work (siblings: personal, scratch)
Shadowed:
- review (prompt): served from /home/you/shared/resources/prompts/review/prompt.yaml, hidden copy in /usr/lib/node_modules/claude-prompts/server/resources/prompts/review/prompt.yaml
```

`bundled (...)` is `listed`, `implicit` (no `paths.resources` list, so the shipped resources load
last) or `absent` (a list that leaves `"bundled"` out). With nothing hidden the last line is
`Shadowed: none`. Reading the list is
[Where Resources Come From](configuration.md#where-resources-come-from).

A **Refused files** section follows it: every resource file a loader will not load, with the
loader's reason and the time it was first refused for that reason. The previous definition of that
id keeps serving until the file loads again. With nothing refused it reads `**Refused files**: none`.

```text
**Refused files**
- /home/you/shared/resources/gates/review/gate.yaml — gate `review` (since 2026-11-13T10:02:11.402Z): Nested mappings are not allowed in compact mappings at line 2, column 7
```

### Config Operations

Read-only over MCP: `list` (the whole loaded configuration), `keys` (the dot-path keys the
packaged `config.schema.json` declares), `get` (one key's effective value and where it came from),
and `validate` (the load-time schema check, or a per-key candidate check via the nested `config`
object).

```bash
# The whole loaded configuration
system_control(action:"config", operation:"list")

# Every dot-path key the schema declares
system_control(action:"config", operation:"keys")

# One key's effective value and source
system_control(action:"config", operation:"get", config:{key:"server.name", operation:"get"})

# The check the server already ran against your config file at load time
system_control(action:"config", operation:"validate")

# Whether a value would be valid for a key, without writing it
system_control(action:"config", operation:"validate", config:{key:"logging.level", value:"debug", operation:"validate"})
```

`get` of `paths.resources` adds one numbered line per entry, `<n>. <absolute path> (<kind>, <source>)`:

```bash
system_control(action:"config", operation:"get", config:{key:"paths.resources", operation:"get"})
# 🔎 paths.resources = ["../shared/resources","bundled"]
# 1. /home/you/shared/resources (listed, paths.resources[0])
# 2. /usr/lib/node_modules/claude-prompts/server/resources (bundled, paths.resources[1] "bundled")
#
# source: file (the config file sets this value)
```

`get` answers with the key, its effective value as JSON, and a `source` — `file` (the config file
sets it), `default` (the built-in default; the file does not set it and the loader resolves every
section at load time, so this is the value the server actually uses), or `environment` (an
environment variable overrides the file and default). There is no fourth label: a key with no
default in any layer still answers `default` with an `undefined` value, rather than an unresolved
state. A key `keys` does not list is refused, naming `keys` as the way to see what is declared; a
`get` with no key is refused the same way.

`set`, `reset`, and `restore` are not served here. Any other operation — or a request naming none
at all — is refused by name rather than answered with a listing. Change a value with `cpm config set <key> <value>` or reset with
`cpm config reset --force`.

This is not "configuration cannot be written over MCP": `system_control(action:"gates"|"framework",
operation:"enable"|"disable", persist:true)` still records that one setting in your config file
(`config.jsonc`, or `config.json`). The
boundary is narrower than a blanket read-only surface — a caller cannot name an arbitrary key or
value to write, or restore a backup; an action can only ask the server to persist its own one
setting, under a key the server itself chooses and validates.

### Execution History

Reads the append-only `execution_records` ledger, newest first, grouped by session.

```bash
# Most recent executions for the current workspace (default 50)
system_control(action:"execution_history", operation:"list")

# Narrow the page (clamped to 500)
system_control(action:"execution_history", operation:"list", limit:10)

# One run, one line per step: each step at its LATEST record (session id or chain id)
system_control(action:"execution_history", operation:"steps", session_id:"chain-quick_decision#1")
```

A step's records are appended: `working` when it renders, then one row for each call that answers
it, grades it or releases it. A row is written when the call takes the answer or verdict, its
status is settled before the call returns, and no later call changes it. It says what the call left
behind:
`input_required` while the run holds the step for a review, a missing section or a shell check,
and `completed` once nothing does. A held step shown again after it was answered reads
`input_required` too. A call that fails never marks a step `completed`. A shell check you skip is
noted on the step it held as a `BYPASS`, as a skipped review is. A step the run skipped, as irrelevant
or because a `remainder` replaced it, has one `skipped` row that says why. When a run is cancelled or ended by
a failed start, or removed before it finished, its unfinished steps read `cancelled` or `failed`.

A run ends `cancelled` in one of five ways, and `Run ended` and the run's own row name it:

| Way                          | What happens to the run's state                                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `gate_action:"abort"`        | Kept, marked `cancelled`, until it is removed by one of the ways below                                                  |
| `session` `clear`            | Removed, by session id or chain id                                                                                      |
| Idle cleanup                 | Removed after the session timeout (24 hours by default)                                                                 |
| Limit of runs kept per chain | The oldest goes when one server holds more than 10 of a chain for a workspace                                           |
| Its server stopped           | Removed by the next server to start on the same database, which [usually](chain-runs.md#where-a-run-is-kept) records it |

Each removal also removes the run's `:: verify:` loop state. A run paused for conversation is
removed by none of them.

`list` shows that whole series; `steps` shows each step's latest row, and marks a run that completed
or was cancelled with `Run ended`. A chain id can be used again once the run that had it is removed
or its server has stopped: given one, `steps` shows the newest run that had it and names the session
ids of the others. `status` and `analytics` count
each step once, by its latest row, and report held steps apart from completed ones. Steps skipped or
replaced get a line of their own when there are any; they and their gates are in no other figure,
because they never ran. The held count
covers the runs the server you ask keeps: a step another server on the same workspace holds is in
`steps`, not in that count.

Each row in `list` is stamped with the time it was written. The number after a finished step is the
time from when the step was first shown to when it was done, waiting included: a pause or a stopped
server between the two is counted. A `failed` row that names no step records a call that failed;
the run may go on.

Distinct from `session`, which reports the runs whose state this server still **retains**: chain
sessions are deleted per server PID at cleanup, so a finished run leaves `session` then but stays
in `execution_history`.

Records that never reached a terminal state are called out in the output. Terminal records are
emitted on completion, on user abort, on removal of an unfinished run, and on failure — a run that
predates that emission may show as `working` permanently. A run whose server stopped gets its record
when the next server starts on the same database, with the
[exceptions](chain-runs.md#where-a-run-is-kept) there; until then its step reads as it last did.

#### Run telemetry line

A session whose newest record is terminal also renders one line of run-level facts:

```
planned 3 / executed 3 · gates fired 2 (retries 1) · unknowns opened 1 / closed 1
```

| Fact              | Means                                                                                             |
| ----------------- | ------------------------------------------------------------------------------------------------- |
| `planned`         | Every step the run held: written at the start, added later, skipped or replaced                   |
| `executed`        | Steps that ran, in the returned page: a skipped step is not one, and a clamped page reports fewer |
| `gates fired`     | **Gate verdict submissions**, not distinct gate ids: two verdicts on one gate is 2                |
| `retries`         | The subset of those submissions whose verdict was `FAIL`                                          |
| `unknowns opened` | Entries in the run's unknowns ledger (cumulative — resolving does not decrement)                  |
| `unknowns closed` | Ledger entries in state `resolved`                                                                |

A run whose plan changed also shows `nodes inserted 1 / skipped 2`, the
[adaptive mutation](#adaptive-mutation) counters: steps the server inserted, and steps skipped or
replaced, over the run's life. In a run that finished, `planned` is `executed` plus `skipped`. A run that an
older server began has no rows for the steps that server skipped or replaced. The line still counts
them, but an inserted step it replaced is not counted as inserted. A run that raised an interrupt or took a `remainder` shows
`interrupts 1 / remainders 1`. Each pair is left out when both of its counts are zero.

**These are recorded, never modeled.** Nothing in the server scores, weights, ranks, or routes on
them; they exist so history is available to reason about later. The line is omitted entirely for a
session with no terminal record yet, and for records written before these fields existed — an
absent line means "not measured", never "zero".

#### Per-gate verdict lines

`gates fired` counts submissions and never says which gate held the run up. A record whose step
was reviewed with a `per_gate` list now renders one indented line per graded gate under it:

```
- `completed` step 1 `n1` · draft · 2026-09-20T12:00:00.000Z · 41ms
  - ✓ `api-documentation` PASS — contract annotated
  - ✗ `test-coverage` FAIL (attempt 2) — error path untested
  - ≡ `style-guide` PASS — attested satisfied
```

The attempt is 1-based and is the number the review showed when it was graded (`attempt 2/2` in
the footer reads `(attempt 2)` here). A `↪` BYPASS line names the attempt the skip followed
instead: `(after attempt 2/2)`.

`≡` marks a **reminder-tier** gate: one with no evaluator, which the reviewer attested to via the
verdict's `reminders` field rather than being graded against. It is recorded because the
attestation is a fact worth auditing, and marked differently because it is not a check that
passed.

The gate id is the one the review advertised, resolved from the submitted `[n]` position at the
parse boundary; an index naming no advertised gate is dropped rather than guessed, so it appears
nowhere. A record whose review carried no `per_gate` list renders its summary line with no gate
lines under it.

`system_control(action:"analytics")` reads the same rows: **Gate Validations** is the number of
ledger records carrying at least one verdict, and a **Per-Gate Outcomes** list breaks it into
passed/failed per gate id. Reminder attestations are counted separately, as **Reminder
Attestations**, and never inside a gate's pass rate. Both sections are omitted when no record
carries what they report.

Every figure the report labels **(this workspace)** — recorded steps, completed, failed, average
step duration, and the gate section above — comes from that one scoped ledger read, so one reply
describes one workspace and **Gate Review Coverage** divides two counts from the same population.
Uptime and memory sit under **This Server Process (all workspaces)** because they belong to the
process, which may serve several workspaces; nothing in the report presents a process fact as a
workspace one. Both are read when the report is built.

The ledger records **chain steps**. A single-prompt run opens no session and writes no row, so it
is counted nowhere in this report, and the report says so when a workspace has no rows. The counts
cover the most recent ledger page (50 rows by default, 500 at most), not all time.

`operation:"reset"` clears the framework switch metrics for the calling workspace. It does not
touch the execution ledger, which is append-only — the report says that too.

### Session Operations

Each listed run carries its status: Active, Awaiting Review, Held (shell check not passed),
Waiting on a detached step, Paused, Completed, Cancelled or Failed. Ended runs stay listed until
they are cleared, and are not offered for resume. `inspect` and `clear` take a session id or a
chain id.

```bash
# List retained chain sessions, live and ended
system_control(action:"session", operation:"list", show_details:true)

# Inspect a specific session (state, step, pending gates, context variables)
system_control(action:"session", operation:"inspect", session_id:"chain-research#1")

# Clear a session — removes run state and artifacts (irreversible). Its step records stay.
system_control(action:"session", operation:"clear", session_id:"chain-research#1")

# Stopping a run lives on the other tool — see "Which tool stops a run" below.
prompt_engine(chain_id:"chain-research#1", gate_action:"abort")
```

### Which tool stops a run

**The id you hold decides the tool.** A `chain_id` is held _because you are running the chain_, and
stopping the run you are in is part of running it, so `gate_action:"abort"` is on `prompt_engine`. A
`session_id` comes from a listing, and acting on runs you are not in is operator work — so `list`,
`inspect` and `clear` stay on `system_control`. Without that rule the split re-forms the first time
someone adds a verb.

| Verb            | Tool                                                  | Effect                                                                                                                                                                                                                                                     |
| --------------- | ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `abort`         | `prompt_engine(chain_id, gate_action:"abort")`        | Terminal stop. `runStatus` becomes `cancelled`; progression is blocked and the session and artifacts are **retained**. Idempotent on an already-cancelled run; completed, failed, missing or out-of-scope runs return a non-applied refusal.               |
| `handoff`       | `prompt_engine(chain_id, handoff:true)`               | Mint a single-use token that exports the run to another client (Codex, OpenCode, another Claude Code conversation). The run stays yours until the claim lands; minting again rotates the token. Your copy is retired on the next persist after a claim.    |
| `claim_token`   | `prompt_engine(claim_token:"hnd_…")`                  | Claim a run minted elsewhere and resume it in the same call — send the token alone. Refused by name when the token is unknown, spent, or rotated, when the run is from another workspace (scope is never rewritten), or when the run carries no blueprint. |
| `clear`         | `system_control(action:"session", operation:"clear")` | Removes the run's state and artifacts. Irreversible. Its records stay in `execution_history`.                                                                                                                                                              |
| `force_restart` | `prompt_engine(command, force_restart:true)`          | Starts a new run and leaves the current one as it is: unfinished, listed and still answerable. Use `abort` to stop a run.                                                                                                                                  |

Handoff claims apply the configured request identity policy before using the token. A
meaningful request continuity mismatch retains the token and owner for a matching claim;
launch defaults, locked mode and disabled overrides apply as on ordinary requests. The
launch storage namespace and process ownership remain separate checks. Claiming a run paused for
conversation does not resume it: the run stays paused, the reply carries a successor token, and a
claim from any other scope is answered as an unknown token.

Abort applies to active runs, blocking-unknown pauses, ordinary reviews and detached holds.
Send only `chain_id` and `gate_action:"abort"`: no node, trailer, report, retry exhaustion or
command is required. The scoped cancellation transition persists `cancelled`, retaining
state and artifacts across reloads; later progression is refused. Clear removes them during cleanup.
A run paused for conversation is aborted the same way; a clear refuses a paused run until it is
aborted.

An abort reply carries `structuredContent.run_control`:
`{action:"abort", outcome, chainId, runId?}`. A failed and an applied abort can share their
leading text, and some clients hand a hook the structured content without `isError`, so the
outcome is the signal:

| `outcome`            | Meaning                                                                                  |
| -------------------- | ---------------------------------------------------------------------------------------- |
| `cancelled`          | The run is cancelled and released, by this call or an earlier one.                       |
| `release-incomplete` | The run is cancelled, but releasing its shell-verification loop failed; retry the abort. |
| `not-applied`        | Nothing changed: no `chain_id`, a completed or failed run, or no such run in this scope. |

`chainId` is `null` when the call named none; `runId` is present when the run was found. No token.

Abort is the only call that cancels a run. A key `prompt_engine` does not declare is refused
before execution, without changing the run ([Undeclared parameters](#undeclared-parameters)).

### Resource Change Tracking

Know what changed, when, and how. The server logs every prompt and gate modification—whether from MCP tools, filesystem edits, or external processes.

```bash
# View recent changes
system_control(action:"changes", operation:"list")

# Filter by source (who made the change)
system_control(action:"changes", operation:"list", source:"filesystem")
system_control(action:"changes", operation:"list", source:"mcp-tool")

# Filter by resource type
system_control(action:"changes", operation:"list", resource_type:"prompt")
system_control(action:"changes", operation:"list", resource_type:"gate")

# Filter by time
system_control(action:"changes", operation:"list", since:"2026-01-20T00:00:00Z")

# Limit results
system_control(action:"changes", operation:"list", limit:10)
```

**Change Sources:**

| Source       | Meaning                                                                                                       |
| ------------ | ------------------------------------------------------------------------------------------------------------- |
| `filesystem` | Hot-reload detected file change                                                                               |
| `mcp-tool`   | Created/updated via `resource_manager`                                                                        |
| `external`   | Changed while server was down (on startup), or removed before a folder created while it ran was first watched |

A file edited on disk records a version before the change is logged, exactly as a
`resource_manager` write does, so `resource_manager(action:"history")` lists it and `rollback`
restores the state before it. Its row in this list says `Version recorded: yes` or `no`, with the
reason when the database refused the write. A file its loader refuses records no version and is
listed with `Operation: refused` and the loader's reason; the previous definition keeps serving.

**Which folders are tracked:** your primary prompts and gates folders, and every overlay folder (each `paths.resources` entry and the project's `.claude-prompts/`) — including one created while the server runs. A resource that exists in more than one of them is recorded once, for the copy that is served, so editing a copy another folder overrides records nothing. The bundled catalog is tracked only when it is your primary folder (no workspace configured): it changes only when the package is updated.

**Why this matters:** Debug sync issues between your editor and the server. Track which prompts changed during a session. Audit who modified what before a deploy.

---

## Injection Control

The server injects guidance into prompts. Control this per-execution or globally.

### Three Injection Types

| Type             | What It Adds        | Default         |
| ---------------- | ------------------- | --------------- |
| `system-prompt`  | Framework           | Every 2 steps   |
| `gate-guidance`  | Quality criteria    | First step only |
| `style-guidance` | Response formatting | First step only |

### Quick Control with Modifiers

```bash
# Force framework injection
prompt_engine(command:"%framework ^CAGEERF audit_plan topic:'security'")

# No injection (follow-up in same context)
prompt_engine(command:"%clean next_step input:'data'")

# Gates only (skip framework reminder)
prompt_engine(command:"%lean code_review file:'api.ts'")
```

### Config-Based Control

```json
{
  "injection": {
    "system-prompt": {
      "enabled": true,
      "frequency": { "mode": "every", "interval": 2 }
    },
    "gate-guidance": {
      "enabled": true,
      "frequency": { "mode": "every", "interval": 1 }
    }
  }
}
```

---

## Gate Verdict Formats

When a chain pauses for gate review, answer with the structured verdict — the only shape
`gate_verdict` accepts:

```bash
prompt_engine(
  chain_id:"chain-analysis#2",
  gate_verdict:{
    overall:"PASS",
    rationale:"All recorded checks passed",
    per_gate:[{index:1, passed:true, rationale:"Check passed"}]
  }
)
```

`overall` and `rationale` are required. `per_gate` is optional; each ordinary entry carries a
1-based `index`, boolean `passed` and rationale for a check-tier gate advertised by the review.
Reminder-tier gates are attested once through optional
`reminders:{satisfied:["id"],not_applicable:[{id:"id",reason:"..."}]}` rather than per-gate entries.
Both reminder arrays default to empty when omitted inside a supplied `reminders` object. See
[Verdicts and reminders](../guides/gates.md#verdicts-and-reminders) for attestation rules.

Overall and per-gate rationales are trimmed, nonempty and single-line. A string verdict
(including `GATE_REVIEW: PASS - reason`, which earlier majors accepted) is refused at the schema
with a message showing the object form; nothing is recorded and no attempt is spent.

**Requirements:**

- Rationale is always required
- Verdicts are read only from `gate_verdict`; `user_response` carries the actual step output.

### Bound semantic report acceptance

The enabled boundary retains `per_gate[i].evaluation` through registration, parsing, adjudication
and the persisted ledger. Required `semantic_evaluation` criteria need a structured report tied to
server-issued frozen definitions, node, attempt and captured target. Report-supplied pins cannot
replace that authority. Capture the output **alone first**, then prefer a report-only verdict.
If resending work for the same reviewed node, send its identical canonical whole `user_response.trim()`
bytes. The server does not normalize Unicode or strip metadata from ordinary work. Different or
supplied-empty canonical work paired with PASS or FAIL is refused before grading or capture.
Another known node's body remains scoped to that node. Routing-only handoff metadata is exempt
only on the actual addressed detached review-verdict route.

An attributable failed/missing report derives FAIL despite a client PASS. A renewing FAIL clears
the server target and consumes the old same-node response; send replacement output in a separate
capture call before its new report. Exhausted FAIL waits for `gate_action:retry` rather than
renewing immediately. Stale/misaddressed bindings refuse without charging or replacing fresh pins.
Tool siblings do not substitute for required semantic evidence. Advisory/informational clearing
preserves failed evaluation facts, and records each gate the run went on without; skip is an operational BYPASS, not an evaluated PASS or FAIL.

This example illustrates the shape only: copy the actual server-issued binding and captured-target span; never invent pins from its placeholders.

```json
{
  "index": 1,
  "passed": true,
  "rationale": "Criterion reviewed",
  "evaluation": {
    "binding": {
      "gate_id": "contract-gate",
      "node_id": "n1",
      "attempt_id": "attempt-1",
      "definition_digest": "sha256:<pinned definition digest>",
      "target_digest": "sha256:<captured target digest>"
    },
    "observations": [
      {
        "criterion_id": "preserves-contract",
        "state": "met",
        "value": true,
        "evidence": [
          {
            "target_digest": "sha256:<captured target digest>",
            "start": 0,
            "end": 3,
            "quote": "The"
          }
        ],
        "rationale": "The cited target supports this observation."
      }
    ],
    "reviewer": {
      "provenance": "client_reported",
      "provider": "claimed-provider",
      "model": "claimed-model",
      "revision": "claimed-revision",
      "context": "separate_pass"
    }
  }
}
```

| Report field                | Boundary contract                                                                                                                                                                                                                                                                           |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `binding`                   | Required object with nonempty string `gate_id`, `node_id`, `attempt_id`, `definition_digest` and `target_digest`.                                                                                                                                                                           |
| `observations`              | Required array. Each entry requires nonempty string `criterion_id`, `state`, `evidence` array and string `rationale`. States are `met`, `unmet`, `insufficient_evidence` and `not_applicable`; optional `value` is boolean, string or finite number. Observation rationales may span lines. |
| `observations[].evidence[]` | Nonempty string `target_digest`, integer `start` and `end` >=0, and optional string `quote`.                                                                                                                                                                                                |
| `reviewer`                  | Optional object. Required `provenance` is `client_reported` or `unknown`; optional `provider`, `model` and `revision` are nonempty strings. Optional `context` is `self`, `separate_pass`, `isolated_judge` or `unknown`.                                                                   |

All nested report objects reject undeclared keys. Identity strings are retained verbatim;
whitespace-only identities are refused. Absent `reviewer` means unknown provenance. Submitted
`host_verified` provenance is rejected; provider/model/revision/context are client claims, separate
from the frozen requested `evaluation` configuration, and do not establish host/native identity
or model accuracy. Absent observed reviewer identity remains unknown. Semantic contract acceptance
checks the submitted evidence and predicates; it is not human approval or verified model quality.

The standalone acceptance kernel validates reports against independently pinned execution and
definition identities. `target_digest` uses `hashBytes` over the actual captured UTF-8 content,
with the `sha256:<hex>` prefix. Evidence uses half-open JavaScript UTF-16 spans `[start,end)`,
not UTF-8 byte offsets. The kernel checks span bounds, target digest, optional quote and criterion
predicates; schema validation alone does not establish acceptance. The enabled processor applies
that kernel to the frozen server review and retains its derived result alongside the original report.

---

## Unknowns Ledger

Chain steps declare typed unknowns via the `observations` parameter. The server accumulates
them into a per-run ledger and surfaces it back into every subsequent step's context — see
[Unknowns Ledger lifecycle](chain-runs.md#unknowns-ledger) for the full
transition table.

```bash
prompt_engine(
  chain_id:"chain-research#2",
  user_response:"Step 2 output...",
  observations:[
    {"type":"unknown_discovered", "id":"cache-ttl-unknown", "statement":"TTL for the new cache layer is undecided", "blocking":true}
  ]
)
```

**Observation shapes:**

| Type                 | Required fields                 | Optional fields              | Effect                             |
| -------------------- | ------------------------------- | ---------------------------- | ---------------------------------- |
| `unknown_discovered` | `id`, `statement`               | `blocking`, `target_step_id` | Opens (or re-opens) a ledger entry |
| `unknown_resolved`   | `id`, `statement`, `resolution` | —                            | Closes a ledger entry              |

- `id` — stable **kebab-case** slug, unique within the run (e.g. `cache-ttl-unknown`).
- `resolution` — `"answered"` or `"irrelevant"`, required when `type` is `unknown_resolved`.
- `blocking` — discovered-only, defaults to `false`; blocking entries render first.
- `target_step_id` — discovered-only, optional. A stable node id (see
  [Chain Step Targeting](#chain-step-targeting)) naming the downstream step the adaptive mutation
  policy skips if this unknown later resolves `"irrelevant"`. Does not affect insertion — see
  below.
- **Cap:** 200 entries per run. A batch that would open a 201st unknown is rejected — an
  observation on an unknown id that doesn't exist in the ledger, or resolving without
  `resolution`, is a validation error surfaced as a tool-result error (`isError: true`), never a
  thrown exception. A rejected batch is all-or-nothing: nothing in it is applied.

### Adaptive Mutation

Two observation shapes drive a deterministic server-side policy that can insert or skip a node in
the run's remaining step list. The model only ever declares typed observations (D2); the server
owns every graph edit, and only ever makes one in reaction to a declared observation — never
predictively (D6, advisory by construction). Full lifecycle:
[Adaptive Mutation](chain-runs.md#steps-added-or-skipped-during-a-run).

**Insert** — a blocking discovery inserts one investigation step (prompt `investigate_unknown`)
immediately after the current node, regardless of whether `target_step_id` was supplied:

```bash
prompt_engine(
  chain_id:"chain-draft#4",
  user_response:"Step 1 output...",
  observations:[
    {"type":"unknown_discovered", "id":"cache-ttl-unknown", "statement":"TTL for the new cache layer is undecided", "blocking":true, "target_step_id":"review"}
  ]
)
# -> response's CTA now names the inserted `investigate_unknown` step, not whatever
#    would otherwise have run next.
```

**Skip** — resolving that same unknown `"irrelevant"` skips the node its ledger entry's
`target_step_id` named, provided that node is still strictly ahead of the current step:

```bash
prompt_engine(
  chain_id:"chain-draft#4",
  user_response:"Investigation output...",
  observations:[
    {"type":"unknown_resolved", "id":"cache-ttl-unknown", "statement":"Caching is out of scope for this draft", "resolution":"irrelevant"}
  ]
)
# -> the `review` node named by the discovery's target_step_id is retired
#    (never rendered); the run proceeds past it.
```

The reply names the step, the reason, and any `:: verify:` check or gate that went with it:

```
Skipped step 3 `review` (unknown `cache-ttl-unknown` is irrelevant), and with it its shell check `npm test` and its gate `tone`.
```

An `irrelevant` that skips nothing gets a line too: ``No step skipped (unknown `x` is irrelevant):``
followed by the reason. `execution_history` keeps a `skipped` row for the step with the same reason
and the statement you sent. See
[what a run passes over](chain-runs.md#what-a-run-passes-over) for how this differs from
`gate_action:"skip"`.

- **Caps**: 1 insertion per unknown id, and 3 inserted steps in the run's plan, those already run
  included. One a `remainder` has since replaced no longer counts. A capped or non-qualifying
  observation still applies to the ledger — it just mutates nothing in the node list. The per-id
  cap counts steps inserted since the unknown's current discovery: a re-opened unknown's step from
  before it was resolved does not count, so it can get a new one within the per-run cap.
- **One insertion per call.** A call that declares several blocking unknowns inserts a step for
  the first one only; the others stay open in the ledger with no step. The interrupt is about that
  same first one, and its section names the others on an `Open with no investigation step` line, and `structuredContent.chain_interrupt`
  lists them in `open_blocking_unknowns` and names them in `uninvestigated_unknown_ids`. Declare one again on a later call to insert its step
  (within the caps), resolve it, or cover it in a `remainder`.
- The current node can never be a skip target — only strictly-ahead, not-yet-executed nodes.
- A run's terminal `execution_records` row carries two more terminal-row facts for this: how many
  nodes were inserted and how many were skipped or replaced over the run's life (`nodes_inserted`,
  `nodes_skipped` — same terminal-row-only pattern as the [run telemetry line](#run-telemetry-line)
  facts). `execution_history` shows them in that line when either is above zero.

### Blocking-unknown interrupt

<!-- illustrative-prompts: write_summary -->

A `blocking:true` discovery does more than insert an investigation step: the response carries a
structured account of what the unknown affects and what you may do about it. Two variants, chosen
by the run's `budget.pauseOnBlocking` (Workflow IR budget, or a YAML chain's chain-level
`budget:` — default `false`).

**Soft (default).** The interrupt rides on the inserted investigation step. The run is not held:
answer that step and it continues.

**Paused (`pauseOnBlocking: true`).** The run holds on a synthetic gate review with the reserved
id `__unknown_interrupt__`, issues no step at all, and the response is the interrupt alone. Only a
`gate_action` verb clears it — no `gate_verdict` does, because no gate produced this hold.

When discovery accompanies a real answer, the pause retains that answer and its current step;
resume moves to the investigation without capturing the answer again. With no captured answer,
resume issues the current step and leaves the investigation next.

An ordinary review takes priority: its verdict, attempts and captured output stay intact, and
synthetic pausing waits until that review settles. Retry reopens the ordinary review. Skip keeps
its failed completion notification, then pauses the unanswered investigation before issuing work;
resume issues that investigation without advancing past it.

Either variant carries `structuredContent.chain_interrupt`:

```jsonc
{
  "kind": "chain_interrupt",
  "reason": "blocking_unknown",
  "unknown": {
    "id": "cache-ttl",
    "statement": "TTL for the new cache layer is undecided",
  },
  "open_blocking_unknowns": [
    // every open blocking unknown, in ledger order
    {
      "id": "cache-ttl",
      "statement": "TTL for the new cache layer is undecided",
    },
  ],
  "uninvestigated_unknown_ids": [], // open blocking ids no inserted step investigates
  "affected_step_ids": ["review"], // declared target_step_id links only
  "remaining_nodes": [{ "id": "…", "promptId": "…", "stepName": "…" }], // after the rendered step
  "paused": false,
  "resume": {
    "chain_id": "chain-draft#4",
    "verbs": ["answer the step", "remainder", "gate_action:abort"],
  },
}
```

**`remaining_nodes` and `affected_step_ids` start after the step this reply renders.** On a soft
interrupt that is the step the call advanced to (the inserted investigation step, on the call that
inserts it), so the step you are handed now is never listed as still to come.

**`resume.verbs` is state-dependent, not additive.** A PAUSED run lists a different set, and the
two are not subsets of one another in either direction:

| Run state | Verbs                                                                                          |
| --------- | ---------------------------------------------------------------------------------------------- |
| Soft      | `answer the step`, `remainder`, `gate_action:abort`                                            |
| Paused    | `gate_action:resume`, `gate_action:accept_alternative` (with `remainder`), `gate_action:abort` |

Abort stops the whole run in either state, with no node, trailer, report or retry exhaustion.

A run that completes with a blocking unknown still open renders no interrupt section: its reply
says the run completed and names every blocking unknown still open as unresolved, and
`resume.verbs` is empty, because nothing is left to resume. `structuredContent.chain_interrupt`
lists every one in `open_blocking_unknowns`, as every interrupt payload does, and carries an
empty `uninvestigated_unknown_ids`: no step will investigate any of them now.

**`unknown` is the one this interrupt is about; `open_blocking_unknowns` is all of them.**
`unknown` names an open blocking unknown from the most recent call that declared one, and of
that call's blocking unknowns, the FIRST it declared: the same unknown the inserted investigation
step investigates, and the one the text section names. A re-opened unknown counts as declared by
the call that re-opens it, at its place in that call's order. `open_blocking_unknowns` lists every
blocking unknown still open, in the order the run discovered them, so a run holding two reports
both on the machine half as well as the text. `uninvestigated_unknown_ids` is the subset no
inserted step investigates since its current discovery (a re-opened unknown's earlier step does
not count), in the same order: the ids the text's `Open with no investigation
step` line names, empty when every open one has its step or the run has completed.

A paused run never offers "answer the step" — it issued no step. It never offers a bare
`remainder` either: a remainder alone does not clear the hold, so the caller must spell it
`gate_action:"accept_alternative"` and carry the remainder in the same call. On a soft interrupt
the remainder alone IS the acceptance.

**`affected_step_ids` is derived from declared links only.** It lists the steps a ledger entry
named with `target_step_id`, and nothing else — the server never scans step text for mentions of
the unknown. A heuristic here would be a server-authored claim about your plan, and the whole
policy is advisory by construction: you declare, the server reacts.

**Rewriting the rest of the plan.** `remainder` replaces (`mode:"replace"`) or extends
(`mode:"append"`) every node strictly after the current one; the current node is never touched.
The nodes are Workflow IR nodes and are held to the same schema, the same validator and the same
caps as a `workflow` submission — including `maxNodes` counted as executed PLUS submitted, so
rewriting the tail repeatedly cannot buy back spent budget. One accepted remainder per unknown id,
counted per declaration like the insertion cap: a remainder accepted before the unknown was
resolved does not count once it is re-opened, even while that remainder is still ahead of the run
(each remainder node records the step it was accepted on). And a ceiling of 3 per run, counted from
the steps in the plan now: a remainder whose steps were all replaced no longer counts.

A `replace` that removes a step with a `:: verify:` check moves the check to the new steps; see
[A Check Belongs to Its Step](../guides/ralph-loops.md#a-check-belongs-to-its-step). A gate set on a
removed step moves too; see [Gates on a Replaced Step](../guides/gates.md#gates-on-a-replaced-step).

A new step never takes the id of a removed one: asked for `draft` again, it
becomes `draft-2`, and the reply says so on a `Step renamed:` line. A later call that still names a
removed step is told which steps are ahead.

An accepted remainder updates progress to count the full plan immediately. An append without
an answer keeps the current investigation and previously captured work.

```bash
# soft interrupt: the remainder alone is the acceptance
prompt_engine(chain_id:"chain-draft#4", remainder:{
  mode:"replace",
  nodes:[{ id:"confirm-ttl", promptId:"investigate_unknown" }]
})

# paused run: the verb and the remainder travel together
prompt_engine(chain_id:"chain-draft#4", gate_action:"accept_alternative", remainder:{
  mode:"replace",
  nodes:[{ id:"confirm-ttl", promptId:"investigate_unknown" }]
})

# the string spelling of an append — the only command form allowed beside chain_id
prompt_engine(chain_id:"chain-draft#4", command:"--> >>write_summary")
```

Refusals are named, never silent: a remainder on a run with no open blocking unknown, an
`accept_alternative` with no remainder, an exhausted cap, a node whose prompt is not registered,
and a node declaring a field a contributed node cannot carry (see
[Extending or replacing a running plan](workflow-ir.md#extending-or-replacing-a-running-plan)) each
come back with the reason. The refusal also says what the call did record, if anything:
`Nothing was recorded except the unknowns you sent.` It also says when they added or skipped a step.

**Audit trail.** A run's terminal `execution_records` row carries `interrupts_raised` and
`remainders_accepted`. The units are not what the names suggest: `interrupts_raised` counts
BLOCKING LEDGER ENTRIES (the interrupt re-raises on every call while an unknown stays open, so
counting raise events would count calls), and `remainders_accepted` counts DISTINCT unknown ids —
one accepted remainder of four nodes is one remainder. Both are the only surviving record once the
run's ephemeral rows are gone.

---

## Troubleshooting

| Problem                 | Fix                                                                                |
| ----------------------- | ---------------------------------------------------------------------------------- |
| Prompt not found        | Run `resource_manager(resource_type:"prompt", action:"list")` to see available IDs |
| Edits not showing       | Run `resource_manager(resource_type:"prompt", action:"reload")`                    |
| Chain stuck             | Use `force_restart:true` or check `system_control(action:"status")`                |
| Framework not switching | Use `resource_manager(resource_type:"framework", action:"switch")`                 |
| Gate keeps failing      | Use `gate_action:"skip"` to bypass, or `gate_action:"retry"`                       |

---

## Common Workflows

### Create and Test a New Prompt

```bash
# 1. Create
resource_manager(resource_type:"prompt", action:"create", id:"my_prompt", ...)

# 2. Reload
resource_manager(resource_type:"prompt", action:"reload")

# 3. Test
prompt_engine(command:"my_prompt arg:'value'")

# 4. Iterate
resource_manager(resource_type:"prompt", action:"update", id:"my_prompt", ...)
```

### Run a Multi-Step Analysis

<!-- illustrative-prompts: analysis report -->

```bash
# 1. Start chain with framework
prompt_engine(command:"^CAGEERF research topic:'X' --> analysis --> report")

# 2. Complete step 1, resume
prompt_engine(chain_id:"chain-research#1", user_response:"Research complete: ...")

# 3. Handle gate review if needed
prompt_engine(chain_id:"chain-research#2", gate_verdict:{overall:"PASS", rationale:"Sources verified"})

# 4. Continue to completion
prompt_engine(chain_id:"chain-research#3", user_response:"Analysis complete: ...")
```

### Switch Frameworks Mid-Session

```bash
# Check current
system_control(action:"status")

# Switch
system_control(action:"framework", operation:"switch", framework:"5W1H")

# Execute with new framework
prompt_engine(command:"investigation target:'incident'")
```

---

<details>
<summary><strong>Version History</strong></summary>

All resources (prompts, gates, frameworks) automatically track version history. Each edit records
the state it _produces_ — version N holds what edit N produced, so the newest version always
equals what `inspect` shows (go-forward numbering). If the latest stored snapshot doesn't match
the resource's live state before the edit (the first edit after this behavior shipped, or an
out-of-band file change), a self-healing "Bridge" row is recorded first so no state becomes
unreachable.

**An edit that changes nothing records nothing.** Both writers — `resource_manager` and `cpm` —
compare the incoming snapshot against the newest recorded one, inside the same transaction that
assigns the version number, and skip the insert when they match. The reply says so rather than
naming a version it did not write: `📜 No change to record — still at version N`. Key ORDER is not
a difference (two records holding the same data compare equal however their keys were emitted);
array order is, because the order of `chain_steps` or `arguments` is part of the state.

### Configuration

Enable/disable in your config file (`config.jsonc` or `config.json`):

```json
{
  "versioning": {
    "enabled": true,
    "maxVersions": 50,
    "autoVersion": true
  }
}
```

| Setting       | Default | Purpose                                  |
| ------------- | ------- | ---------------------------------------- |
| `enabled`     | `true`  | Enable version tracking globally         |
| `maxVersions` | `50`    | Maximum versions retained (FIFO pruning) |
| `autoVersion` | `true`  | Auto-save on updates (can skip per-call) |

### View History

```bash
# View version history for a prompt
resource_manager(resource_type:"prompt", action:"history", id:"my_prompt")

# View with limit
resource_manager(resource_type:"prompt", action:"history", id:"my_prompt", limit:10)

# Same for gates and frameworks
resource_manager(resource_type:"gate", action:"history", id:"code-quality")
resource_manager(resource_type:"framework", action:"history", id:"cageerf")
```

**Output:** Table showing version number, date, changes summary, and description.

### Rollback to Previous Version

```bash
# Rollback a prompt to version 3
resource_manager(
  resource_type:"prompt",
  action:"rollback",
  id:"my_prompt",
  version:3,
  confirm:true
)
```

**Safety:** A rollback runs in three phases — validate, record, write — and a refusal at any point
before the write leaves both the files and `version_history` untouched. The target version is
resolved and checked for completeness first; only then is the restored state recorded (described as
`Rollback to vN`), and only then is the file written. Recording precedes the write on purpose, so a
persistence failure aborts with nothing on disk. There is no separate "pre-rollback snapshot" —
under go-forward numbering the live state before the rollback is already the previous version. You
can always rollback-from-rollback.

**Incomplete snapshots are refused, not merged.** A version whose snapshot is missing a field the
resource cannot be rebuilt without is not restorable, and the rollback is refused naming the
missing fields. Substituting the current value for a missing one would land the resource on a state
matching neither the target version nor the state before it — under a message saying version N had
been restored.

**Preview any of it.** `action:"preview"` with `preview_action:"rollback"` returns the diff between
the current state and the version you would restore, writing no file and recording no version; it
still refuses an incomplete snapshot, so the preview and the real call agree. With
`preview_action:"delete"` it reports what would be removed — for a prompt, that includes the prompts
that reference it — and it purges nothing. With `preview_action:"copy"` it reports where the copy
would land and what would serve. With `location`, a `delete` or `copy` preview answers for that
folder. None needs `confirm`: `preview` is not a destructive action, so there is nothing to confirm.

**A `delete` removes one location's copy**, for all four resource types: the one `location` names, or
the default write location's when it names none, which is the copy an `update` without a `location`
edits. When another location still holds the id, that copy is served from then on, without a reload,
and the reply names it. When the default location holds no copy, a delete that names none is refused,
and the refusal names the copy that is serving. A prompt's category folder is removed with it when nothing at
all is left in that folder, and the reply says so; a folder that still holds anything, a
`category.yaml` included, stays.

**A named `delete` needs `confirm:true`** like any other, and removes only the copy in that folder.
The package's own folder is never deleted from: `location:"bundled"` is refused with nothing
deleted. Deleting a chain warns about the prompts whose chain steps run it or one of its nested
steps.

```bash
resource_manager(resource_type:"prompt", action:"delete", id:"design_muse", location:"project", confirm:true)
```

```text
Removed the copy of "design_muse" at <project>/.claude-prompts/resources/prompts/development/design_muse. "design_muse" is now served from ~/prompts/dev/resources/prompts.
```

**Deleting the last copy purges the resource's version history with it**, and the reply says how many
rows it removed; while another location still holds the id, its history is kept. Deleting a chain takes its steps' history too, since a step
is recorded under the composite id `chain/step`. `cpm delete` does the same. History left behind
would be unreachable, because rollback resolves the resource first, and would be inherited by
whatever is created under that id next. One caveat: rows `cpm` wrote are keyed by the tenant id
the CLI resolved, which is not always the one the server resolves for the same workspace, so an MCP
delete purges what the MCP surface wrote.

Preview is an action rather than a flag on `delete` because the confirmation guard reads the
action: a flag on `delete` would make previewing a deletion demand that the deletion be confirmed
first.

### What a rollback restores

**A version recorded since schema v29 restores its files byte for byte.** Those rows carry the
resource's actual bytes in the object store, so a rollback writes them back verbatim — comments,
key order, flow style, line endings, a BOM, a chain's `edges`, a prompt's `tools/{id}/` scripts.
Nothing is re-rendered from a projection, which is why nothing is lost in the round trip. The reply
names every file it wrote.

**A rollback never deletes a file.** A file the resource has now that the target version did not
record stays on disk, and the reply lists it by path as left in place. The honest consequence: the
resource is then not byte-identical to that version, and `compare` against it shows the extra
files. Delete them yourself if that is what you meant.

A rollback of a resource served from the bundled package tree writes a workspace override; the
bundled tree is not written to.

Two states refuse rather than restore something else, because both mean the database disagrees with
itself: a row that advertises a file tree whose recorded bytes are missing from the store, and a
recorded path that resolves outside the resource's own directory. Both write nothing at all.

### What a rollback does not restore

Rows written before schema v29, bridge rows, and rows degraded to projection-only (an over-limit
file, a resource whose files could not be located) have no recorded bytes and restore the older
way: the version snapshot records the resource's authored surface, not every byte in its directory,
and what falls outside it is left to the file writers, which carry it forward from disk:

| Resource  | Not in the snapshot                                                             | What happens on rollback                                                                                                                                      |
| --------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| prompt    | `register_with_mcp`, `mcp_prompt_mode` (resolved through the category chain)    | keep their current on-disk values                                                                                                                             |
| prompt    | script tools under `tools/{id}/`                                                | left unchanged — **the response says so**. A v29-era row restores them byte for byte instead, and then says nothing, because there is nothing left unrestored |
| gate      | `severity`, `enforcementMode`, `gate_type`, `evaluation`, `blockResponseOnFail` | carried forward from `gate.yaml` — still true after all five became settable, since they are preserved keys rather than projected ones                        |
| framework | `phases` and the advanced authoring fields                                      | carried forward by the writer's merge                                                                                                                         |

Where a rollback restores only part of a resource, the response names what it did not restore.
Frameworks additionally report any projected field the target version never recorded, because the
framework writer merges rather than rebuilds and so cannot remove a key.

### Compare Versions

```bash
# Compare version 1 to version 5
resource_manager(
  resource_type:"prompt",
  action:"compare",
  id:"my_prompt",
  from_version:1,
  to_version:5
)
```

**Output:** Unified diff showing additions (+) and removals (-) between versions.

### Skip Auto-Versioning

For bulk updates or minor edits, skip automatic version save:

```bash
resource_manager(
  resource_type:"prompt",
  action:"update",
  id:"my_prompt",
  description:"Minor typo fix",
  skip_version:true
)
```

### Version Storage

Version history lives in SQLite (`state.db`), not on disk beside the resource. Resource
directories hold only the definition itself:

```
resources/prompts/
├── development/
│   └── my_prompt/
│       └── prompt.yaml
resources/gates/
├── code-quality/
│   └── gate.yaml
```

`state.db` is ephemeral and never committed. Versions live there; `.gitignore` carries a rule for
per-resource JSON version sidecars so a stray one cannot be committed.

</details>

---

<details>
<summary><strong>CLI Configuration</strong></summary>

Override resource paths via CLI flags or environment variables.

### CLI Flags

All flags accept both `--flag=value` and `--flag value` formats.

```bash
node dist/index.js --transport stdio \
  --workspace /path/to/workspace \
  --config /path/to/config.jsonc
```

A path setting the server cannot use stops it before it serves anything, on every transport,
exiting non-zero with the reason on stderr: the variable or flag, the value, the resolved path,
what is wrong, and what removing the setting would fall back to. `--config` and `MCP_CONFIG_PATH`
must name a readable config file, parsed strictly as JSON unless the path ends `.jsonc`, in which
case comments and a trailing comma are accepted; `--workspace` and `MCP_WORKSPACE`
must name an existing directory; and a workspace config, when one exists, must
be a readable JSON object. A workspace naming both `config.jsonc` and `config.json` also refuses to
start, naming both paths — keep one. None of these starts a server on something else — ignored
settings, a freshly created empty workspace, the bundled catalog in place of yours. A workspace with no config file uses the packaged one, and an empty value
counts as unset.

There are no per-resource-type flags. `--prompts`, `--gates`, `--frameworks`, `--styles` and
`--scripts` were documented here but are parsed nowhere in the server; point `--workspace` at a
profile folder instead. The full parsed set (17, from `server/src/runtime/cli.ts`) is `--client`, `--config`,
`--debug-startup`, `--help`, `--identity-mode`, `--init`, `--log-level`,
`--organization-id`, `--quiet`, `--server-root`, `--startup-test`, `--suppress-debug`,
`--test-mode`, `--transport`, `--verbose`, `--workspace`, `--workspace-id`.

### Transport Options

| Transport       | Flag                          | Use Case                               |
| --------------- | ----------------------------- | -------------------------------------- |
| STDIO           | `--transport=stdio`           | Claude Desktop, Claude Code            |
| Streamable HTTP | `--transport=streamable-http` | Web dashboards, remote APIs            |
| Dual mode       | `--transport=both`            | STDIO + Streamable HTTP simultaneously |

A `--transport` value outside this table **exits with an error** naming the accepted values. It
never falls back to another transport: a silent fallback would start the server on a transport
nobody asked for and report success.

### Environment Variables

| Variable                    | Description                                                                                                                                                                              |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MCP_WORKSPACE`             | Workspace root for config resolution; must be an existing directory, or the server refuses to start. When unset, `CLAUDE_PLUGIN_DATA` (set by Claude Code for a plugin) is the workspace |
| `MCP_RUNTIME_ROOT`          | Root for runtime state (`state.db` and the files beside it); defaults to the workspace                                                                                                   |
| `MCP_CONFIG_PATH`           | Override the config file path (`.jsonc` or `.json`); must name a readable file, or the server refuses to start                                                                           |
| `MCP_SERVER_ROOT`           | Server package root, used by skills export                                                                                                                                               |
| `MCP_SHELL_PRESETS_PATH`    | Override the gate shell-preset definitions file                                                                                                                                          |
| `MCP_VERDICT_PATTERNS_PATH` | Override the gate verdict validation settings file (rationale requirements)                                                                                                              |

Which folders serve resources, in what order, and where a created resource is saved:
[Custom Resources](../guides/custom-resources.md). A path that does not exist refuses startup.

**Example: MCP config with a profile**

```json
{
  "mcpServers": {
    "claude-prompts": {
      "command": "npx",
      "args": ["-y", "claude-prompts@latest"],
      "env": {
        "MCP_WORKSPACE": "/home/user/my-workspace"
      }
    }
  }
}
```

</details>

> [!TIP]
> **Something not working?** The [Troubleshooting Guide](../guides/troubleshooting.md) covers common issues with server startup, client connections, chains, and gates.

---

## Reference

| Component               | Location                                                                                                                                                             |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Prompt definitions      | `server/resources/prompts/{category}/{id}/prompt.yaml`                                                                                                               |
| Gate definitions        | `server/resources/gates/{id}/gate.yaml`                                                                                                                              |
| Style definitions       | `server/resources/styles/{id}/style.yaml` (package default; a workspace `resources/styles/{id}/` overlays it, same as prompts/gates/frameworks)                      |
| Script tool definitions | `server/resources/scripts/{id}/tool.yaml` (workspace `resources/scripts/{id}/` when a custom workspace is configured; see [Script Tools](../guides/script-tools.md)) |
| Frameworks              | `server/resources/frameworks/{id}/framework.yaml`                                                                                                                    |
| Chain sessions          | SQLite (`runtime-state/state.db`, table `chain_sessions`)                                                                                                            |
| Resource changes        | `runtime-state/resource-changes.jsonl`                                                                                                                               |
| Server config           | `server/config.json`                                                                                                                                                 |

**Related docs:**

- [Prompt Authoring](../tutorials/build-first-prompt.md) — Tutorial
- [Prompt Schema](./prompt-yaml-schema.md) — Configuration reference
- [Chain Schema](./chain-schema.md) — Chain configuration
- [Gate Configuration](./gate-configuration.md) — Gate configuration
- [Architecture](../architecture/overview.md) — System internals
- [Script Tools](../guides/script-tools.md) — Prompt-scoped script tool configuration
