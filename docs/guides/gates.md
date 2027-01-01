# Gates Guide

A gate can give guidance, run a check or require evidence. Start with
[a reusable gate](../reference/gate-configuration.md#root-fields). Use `activation` to choose
when it applies, `pass_criteria` to specify what to evaluate and `enforcementMode` to decide
what happens on failure.

## Enforcement Modes

Set `enforcementMode` in `gate.yaml` or `enforcement_mode` in
[`resource_manager`](../reference/mcp-tools.md#gates). When a review grades an answer, the
three modes handle a `FAIL` differently.

| Mode            | What happens                                              |
| --------------- | --------------------------------------------------------- |
| `informational` | Show guidance. Continue without a failure warning.        |
| `advisory`      | Warn and continue. No separate acknowledgement is needed. |
| `blocking`      | Hold the step for correction or a review action.          |

A step still needs an answer. If the verdict identifies failed gates, the strictest of those
gates decides. An overall-only failure uses the step's strictest mode. During gate selection,
an omitted mode counts as `blocking` for a chain step and `advisory` for a single prompt.
Set the mode explicitly when the distinction matters.

### Criterion types

Each optional `pass_criteria` entry has its own `type`. The five choices determine what evidence
a review can use. The [tier](../reference/gate-configuration.md#tiers) summarizes those requirements.

| Criterion              | What the review uses                                                                                      |
| ---------------------- | --------------------------------------------------------------------------------------------------------- |
| `inline_guidance`      | A checklist for self-assessment. The server runs no check.                                                |
| `framework_compliance` | A declaration only. [Phase guards](./phase-guards.md) in `phases.yaml` control section checks separately. |
| `shell_verify`         | The exit code of `shell_command`. Zero passes. The command can read the response on stdin.                |
| `script_tool`          | A registered tool's JSON result `{passed, reason?, details?}`. A tool that cannot run fails the check.    |
| `semantic_evaluation`  | A structured report with evidence for the captured output.                                                |

Semantic criteria use the strict public definition contract described in
[Semantic evaluation](../reference/gate-configuration.md#semantic-evaluation). Submit a structured
report against the captured output and server-issued review binding. Bare PASS, stop-hook
attestation, and passing tool siblings do not substitute for a semantic report. Requested reviewer
configuration remains distinct from client-reported identity; report acceptance is not accuracy
or human approval. Artifact targets may be authored as opaque references, but their runtime
capture is unavailable; no path lookup or invented binding is performed.

The loader refuses `shell_verify` without `shell_command` and `script_tool` without
`script_tool_id`. A gate can use both checks.

### Single prompts and pending reviews

A single prompt starts with guidance, even with `enforcementMode: blocking`. Its first response
does not require `gate_verdict`. Sending `chain_id` and `user_response` alone can complete the run.

Submitting a verdict with the answer can trigger a review and run checks against that answer.
Check the recorded results. For example, a missing shell allowlist records a refusal before
the command runs. A blocking `FAIL` holds the node for another verdict or, after retries run
out, a review action. An advisory `FAIL` can advance with a warning.

For mandatory review from the first response, attach a blocking gate to a
[chain step](../reference/chain-runs.md#gate-reviews).

### Declared Headers — A Guard Cannot Block on What the Prompt Never Said

Stage 19's structural checks grade a response against the headers the prompt told the model to
produce. `server/src/engine/frameworks/declared-sections.ts` is the single source both the render path (chain steps, and gated single prompts carrying
explicit `gates`) and the grading path read; a header the prompt never named is advisory only — it
warns, it never blocks. See the [Phase Guards Guide](./phase-guards.md#declared-sections) for the
full mechanism, including which guard criteria (`contains_any`, `max_length`, …) are safe to declare
to the model and which never are.

## Criteria Gates (LLM Self-Evaluation)

A sentence typed after `::` is a reminder. The model that wrote the answer judges it against the
sentence and reports PASS or FAIL. The server runs no check and cannot tell a careful PASS from a
careless one. To hold a step on more than the model's word, use
[`:: verify:"command"`](#shell-verification-gates-ground-truth) or a gate with a `shell_verify`,
`script_tool` or `semantic_evaluation` [criterion](#criterion-types).

### Syntax

```bash
# Single criterion
>>prompt :: "criteria text"

# Multiple criteria
>>prompt :: "criterion 1" :: "criterion 2"

# Named gate reference
>>prompt :: code-quality
```

A comma, semicolon or `|` inside the quotes splits the sentence into separate criteria.

### Examples

```bash
# Conciseness check
>>summarize :: "under 200 words"

# Content requirements
>>analyze :: "include statistics" :: "cite sources"

# Style enforcement
>>write-docs :: "use active voice" :: "include code examples"
```

### How It Works in a Chain

1. Claude executes the prompt
2. Gate criteria are injected into the response context
3. The reply ends on a form with the verdict left open, and lists each reminder's id beside what
   it asks. Sent back unfilled, the form is refused
4. Claude submits a `gate_verdict` in that structured form — the only shape the parameter
   accepts; a string is refused — see [Gate Responses](#gate-responses)
5. A blocking FAIL holds the step for correction within its retry budget. The next reply repeats
   the sentence and the reason given for the FAIL
6. After retry exhaustion, resolve the review with an accepted `gate_action`

On a prompt run alone, a typed sentence is guidance: a FAIL adds a warning and the run completes.
See [Single prompts and pending reviews](#single-prompts-and-pending-reviews).

A step's own inline gates (`inlineGateIds`, `inlineGateCriteria`) run whether or not its prompt
binds a script tool. The `%clean` default that script-tool prompts get is applied only to a step
that declares no gate, and a step plan that carries both a declared gate and `clean` fails by name
instead of running the step ungated.

## Shell Verification Gates (Ground Truth)

Shell verification uses actual command execution for validation—exit code 0 = PASS, non-zero = FAIL.

The first reply for a step presents its task and gate instructions. Shell and script checks
wait for that step's answer, including when the previous answer opened the step.

Send `user_response` alone to see the result under `Shell Verification Results`, then submit
`gate_verdict`. The review keeps the result for that verdict, including when every check passes.
For a review without semantic criteria you can send the answer and verdict together. The check
runs on the submitted answer before the verdict lands. A failed check holds the step and the
server refuses `PASS`.

An inline `:: verify:"command"` check works the same way on a chain step: the command runs on the
call that answers the step, and a `PASS` sent with the answer grades the step once. A passing command
releases its hold in that call and appears under `Shell Verification Results`. An enforced
structural failure can still hold the answer for review, including after a shell retry.

### Syntax

```bash
# Basic
:: verify:"command"

# With options
:: verify:"command" max:N timeout:N

# With presets
:: verify:"command" :fast|:full|:extended
```

### Presets

| Preset      | Max Attempts | Timeout | Use Case       |
| ----------- | ------------ | ------- | -------------- |
| `:fast`     | 1            | 30s     | Quick feedback |
| `:full`     | 5            | 300s    | CI validation  |
| `:extended` | 10           | 600s    | Long tests     |

### Examples

```bash
# Run tests after implementation
>>implement-feature :: verify:"npm test"

# Quick lint check
>>cleanup :: verify:"npm run lint" :fast

# Full test suite
>>refactor :: verify:"npm test" :full

# Combined with criteria
>>implement :: verify:"npm test" :: "follows coding standards"
```

### Options

| Option      | Default | Description           |
| ----------- | ------- | --------------------- |
| `max:N`     | 5       | Maximum attempts      |
| `timeout:N` | 300     | Timeout in seconds    |
| `loop:true` | false   | Stop hook integration |

See [Ralph Loops Guide](./ralph-loops.md) for comprehensive shell verification documentation.

### What a Gate Author May and May Not Control

A `shell_verify` criterion carries three author-supplied values, and the operator holds a
different kind of control over each. The split is by MECHANISM, not by how dangerous the
field sounds.

| Field               | Author may set | Operator control                                                         | Why this shape                                                                         |
| ------------------- | -------------- | ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| `shell_command`     | argv only      | `MCP_SHELL_VERIFY_ALLOWLIST` — unset refuses everything                  | The command is the capability; the operator decides which ones exist                   |
| `shell_working_dir` | yes            | `MCP_SHELL_VERIFY_ALLOWED_DIRS` — defaults to the server's own directory | A directory only WIDENS reach; the command is still one the operator allowed           |
| `shell_env`         | mostly         | resolution-affecting keys are **refused outright, no opt-out**           | These decide what the allowed command MEANS, so allowing them would void the allowlist |

### `shell_command` is argv, not a string

```yaml
pass_criteria:
  - type: shell_verify
    shell_command: ["npm", "test"] # argv
```

A bare string **fails to load**, with a message naming the fix. A string would be handed to
`sh -c`, so the shell would parse whatever the gate author wrote — and a gate file is exactly
what an attacker drops into a workspace. An allowlist over a string checks TEXT rather than a
command: a prefix entry like `npm *` could only be defended by enumerating shell
metacharacters. Argv is the structural version of the same guarantee, and it is the move this codebase already made for resource writes — assert
the property rather than enumerate the vectors. `["npm", "test"]` cannot become two commands,
so a prefix entry is sound and the metacharacter rule does not apply to this shape.

**It does not put a shell out of reach**, and pretending otherwise would be the more
dangerous claim. `["sh", "-c", "..."]` is still expressible — it simply has to appear in
`MCP_SHELL_VERIFY_ALLOWLIST`, where the operator can read it and has to have chosen it.
Measured 2026-08-29 against a running server: with `echo *` allowlisted,
`["echo", "ok; touch /tmp/marker"]` printed the semicolon and created nothing.

The inline `:: verify:"npm test"` operator is unchanged and still takes a string. That
channel is typed into the invocation by whoever is driving the server, not carried in a
file, so it keeps the metacharacter rule instead.

Refused environment keys: `PATH`, anything starting `LD_` or `DYLD_`, `NODE_OPTIONS`,
`PYTHONPATH`, `PYTHONHOME`, `PYTHONSTARTUP`, `BASH_ENV`, `ENV`, `IFS`, `SHELLOPTS`,
`BASHOPTS`, `PERL5LIB`, `PERL5OPT`, `RUBYLIB`, `RUBYOPT`. Ordinary variables — including
anything your own scripts read — pass through untouched.

### Check permissions before running a gate

Read `resource://gate/` when enabled, or list gates with `resource_manager`.
Shell checks show `shell allowlist: allowed` when every declared command
matches after resolving scripts shipped with the gate. A single missing
permission shows `blocked`. Only the command policy is checked here.
Directory, environment, runtime switch and execution checks still apply.
Use `validate` on a gate with examples to confirm its behavior, then check
the actual review result. Reconnect after changing the server environment.

### Allowlist entry format

Both `MCP_SHELL_VERIFY_ALLOWLIST` and `MCP_SHELL_VERIFY_ALLOWED_DIRS` take **newline-separated**
entries, not comma-separated: commands contain commas. An entry ending in `*` is a prefix. A command
carrying shell control characters (`;`, `&`, `|`, a backtick, `<`, `>`, `$(` or a newline) must match
an entry exactly, because a prefix cannot bound what follows a `;`. The single entry
`UNSAFE_ALLOW_ALL` permits everything, for an operator who authors all their own gates and accepts
the risk. The two variables are deliberately separate declarations: accepting arbitrary commands is
not accepting arbitrary directories. There is no third variable for the environment, by design: with
`git status` allowlisted and `PATH` author-supplied, the gate author's `git` would run (measured
2026-08-29), so the resolution-affecting keys above are refused without an opt-out.

Why the third row has no dial: measured 2026-08-29 against a running server, an operator
who allowlisted exactly `git status` and a gate that set
`PATH: /gate-author/bin:/usr/bin:/bin` ran the gate author's `git`. A dial that can be
turned to "yes" here is a dial that turns the command allowlist off without saying so.

The same rules reach script tools. `tool.env` is screened identically, and `tool.workingDir`
is contained to the tool's own installed directory — a relative `../..` in either field
resolves before it is checked, not after.

`shell_response_env_var` names an environment key too, so it is screened by the same rule:
a gate cannot smuggle `PATH` in by asking for the agent response to be mirrored into it.

### Response Injection (Agent-Output Verification)

A `shell_verify` gate can pipe the agent's response into the shell command's stdin, enabling ground-truth checks against what the agent actually claimed.

```yaml
pass_criteria:
  - type: shell_verify
    shell_command: ["node", "scripts/verify-path-claims.mjs"]
    shell_stdin_source: agent_response # pipe response to stdin
    shell_response_env_var: AGENT_RESPONSE # optional mirror via env var
    shell_timeout: 10000
```

| Field                                | Description                                                                                                                             |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| `shell_stdin_source: agent_response` | Pipes the agent response to the script's stdin. Truncated to `SHELL_VERIFY_MAX_RESPONSE_BYTES` (default 256 KB) with head/tail markers. |
| `shell_response_env_var`             | Optional env var that mirrors stdin. Useful for scripts that re-read the response without buffering stdin.                              |

#### Check answer length for one framework

Frameworks set no minimum length. If your team needs one, a separate gate can run a script
on the submitted answer. This example applies only to `general` prompts under ReACT.
Save it as `gate.yaml` in a gate folder named `note-length`.

```yaml
id: note-length
name: Note length
type: validation
gate_type: framework
description: Write at least 60 characters across the whole answer.
activation:
  framework_context: [ReACT]
  prompt_categories: [general]
enforcement_mode: blocking
pass_criteria:
  - type: shell_verify
    shell_command: ["node", "check.mjs"]
    shell_stdin_source: agent_response
```

Save `check.mjs` beside it. The script trims the answer and counts UTF-16 code units, including headings.

```js
import { readFileSync } from "node:fs";

const answer = readFileSync(0, "utf8").trim();
process.exitCode = answer.length >= 60 ? 0 : 1;
```

Review the script and [allow its exact command](#allowlist-entry-format) with the
resolved script path. The gate checks the answer sent on stdin and holds the step on a nonzero
exit. Remove the gate to stop checking length.

#### Worked Example: `path-verification`

The shipped `path-verification` gate (`resources/gates/path-verification/`) is the canonical consumer of response injection. It catches plan-author drift — fabricated file paths, wrong line counts, missing symbols — by inspecting a structured block emitted by the agent.

**Agent emits a verification block** inside its response:

```yaml
verified_paths:
  - file: server/src/engine/gates/core/gate-schema.ts
    exists: yes
    line_count: 142
    target_symbols:
      - symbol: GatePassCriteriaSchema
        actual_line: 23
```

**Gate config** pipes the response into the verification script:

```yaml
# resources/gates/path-verification/gate.yaml
pass_criteria:
  - type: shell_verify
    shell_command: ["node", "scripts/verify-path-claims.mjs"]
    shell_stdin_source: agent_response
    shell_timeout: 10000
activation:
  prompt_categories: [planning]
  explicit_request: true
```

**The script** (`server/scripts/verify-path-claims.mjs`) parses the YAML block, walks up to the repo root if needed, then runs `statSync` / `wc -l` / `rg` against the filesystem. Exit 0 = all claims verified clean; exit 1 = at least one mismatch (with the diagnostic on stderr); exit 2 = malformed input.

**Integration tests** (`server/tests/integration/gates/path-verification.test.ts`) cover ten scenarios: truthful claims pass, fabricated line counts fail with `line_count=99999 actual=…`, missing files fail with `exists=yes/false`, symbol verification catches both wrong-line and absent-symbol claims.

The end-to-end shape is: **agent response → injected stdin → script verification → exit code → gate verdict**. The gate is the only mechanism in this codebase that can verify the _content_ of an agent's response against external ground truth.

## Canonical Gates

Browse the [generated gate index](../../server/resources/gates/_index.md) for shipped IDs,
tiers, severity and activation rules. The index describes each definition. The review records
what actually ran.

### Usage

```bash
# Reference by ID
>>code_review :: code-quality :: security-awareness

# Combine with inline criteria
>>implement :: code-quality :: "under 500 lines"
```

<details>
<summary><strong>User Gates (Workspace Overlays)</strong></summary>

When `MCP_WORKSPACE` points to a directory outside the package root, the server automatically discovers additional gates from the workspace. This allows users to define custom gates alongside shipped defaults.

### Directory Structure

User gates support both flat and grouped layouts:

```
${MCP_WORKSPACE}/resources/gates/  # Workspace gates directory
├── my-custom-gate/                # Flat: directly under gates/
│   ├── gate.yaml
│   └── guidance.md
└── workflow/                      # Grouped: category → gate
    ├── pre-flight-completion/
    │   ├── gate.yaml
    │   └── guidance.md
    └── growth-capture/
        ├── gate.yaml
        └── guidance.md
```

### Conflict Resolution

When a user gate has the same ID as a shipped gate, **your gate wins**. Give it a new ID to keep the shipped one as well.

### Example: Claude Code Integration

When using the Claude Code plugin with `MCP_WORKSPACE=~/.claude/`:

```
~/.claude/resources/gates/
└── workflow/
    ├── pre-flight-completion/
    │   ├── gate.yaml
    │   └── guidance.md
    └── diagnosis-card/
        ├── gate.yaml
        └── guidance.md
```

These gates appear in `system_control(action:"gates", operation:"list")` alongside shipped gates.

### Hot Reload

User gates are hot-reloaded. Editing `gate.yaml` or `guidance.md` in workspace gates directories updates the gate without server restart.

</details>

## Gate Examples

**A gate ships the replies that prove its check.** Each example is a file beside `gate.yaml` and
the outcome the gate should give it. `resource_manager` `validate` runs them through the gate's own
check; a review never reads them.

```yaml
id: reply-cites-a-ticket
name: Reply Cites a Ticket
type: validation
description: Fails a reply that names no ticket id
guidance: Name the ticket the change belongs to, as `TICKET-<number>`.
pass_criteria:
  - type: shell_verify
    shell_command: ["node", "check-ticket.js"]
    shell_stdin_source: agent_response
examples:
  - file: examples/pass.md
    expect: pass
  - file: examples/fail-no-ticket.md
    expect: fail
```

```
reply-cites-a-ticket/
├── gate.yaml
├── check-ticket.js
└── examples/
    ├── pass.md
    └── fail-no-ticket.md
```

`file` is relative to the gate's directory and `expect` is `pass` or `fail`. The gate does not load,
and its file is quarantined like any other refused gate, when an example:

- is an absolute path, contains a `..` segment, or is empty;
- names a file that does not exist in the gate directory;
- expects anything other than `pass` or `fail`.

The refusal names the gate, the example's index, the path and the rule, for example
`examples.1.file: example file 'examples/fail-no-ticket.md' does not exist in the gate directory
(<gate dir>/examples/fail-no-ticket.md)`. A gate without `examples:` has nothing to check here.

### What `validate` runs, and what it does not

| The gate's check                                                               | What `validate` does with each example                                                                                                                                                                                                                                                           |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `shell_verify`                                                                 | Runs the example as the reply, on the path a review takes: a script the gate ships resolved to its absolute path, the reply on stdin under `shell_stdin_source: agent_response` (and in `shell_response_env_var` when set), the same allowlist, allowed directories and refused environment keys |
| `script_tool` only                                                             | Not executed: examples run only for `shell_verify` gates                                                                                                                                                                                                                                         |
| None (criteria or `semantic_evaluation`, judged by the client model)           | Not executed: there is no command to run                                                                                                                                                                                                                                                         |
| Any command, with `MCP_SHELL_VERIFY_ALLOWLIST` unset or the command outside it | Refused, every example. A refusal never counts as a pass                                                                                                                                                                                                                                         |

The reply reaches the command only through `shell_stdin_source: agent_response`. A command that
does not read it still runs, but its outcome cannot depend on the example, and the line says so.
That is why the shipped `test-suite` gate, whose `npm test` reads no reply, declares no examples.
The working directory is not changed, so a path an example names is read where the check runs.

```text
resource_manager(resource_type:"gate", action:"validate", id:"reply-cites-a-ticket")

✅ **Gate loads**: `reply-cites-a-ticket`

Nothing written; no version recorded.

Examples (2)
✓ examples/pass.md — expected pass, got pass
✓ examples/fail-no-ticket.md — expected fail, got fail
```

| Line | Meaning                                                                                                             |
| ---- | ------------------------------------------------------------------------------------------------------------------- |
| `✓`  | The gate gave the expected outcome                                                                                  |
| `✗`  | `✗ <file> — expected pass, got fail (mismatch): <command> exited N`, with the command's stderr when it wrote any    |
| `⛔` | `⛔ <file> — expected pass, refused: <reason>`: the executor would not run the command, so nothing was compared     |
| `·`  | `· <file> — expected pass, not executed: <reason>`, under a header reading `Examples (N) — executed: no (<reason>)` |

A `✗` or `⛔` line replaces the headline with `❌ **Gate examples not confirmed**`, naming how many
examples missed and how many of those were refused, and makes the reply an error.
`structuredContent.examples` carries the same report: `executed`, `mismatches`, `reason` when nothing
ran, and one `{file, expect, outcome, detail}` per example. A gate that declares no examples answers
with the headline alone. `validate` writes nothing and records no version.

### Testing a gate you author

1. Write the check so it reads the reply on stdin and exits 0 to pass, non-zero to fail.
2. Write at least one reply it must pass and one it must fail, under `examples/` in the gate
   directory, and declare them under `examples:`.
3. Allow the command the server will actually run. The allowlist is matched after a script the gate
   ships is resolved to its absolute path, so the entry names that path
   (`node /abs/path/to/gates/reply-cites-a-ticket/check-ticket.js`) or a prefix covering it
   (`node /abs/path/to/gates/*`). See [Allowlist entry format](#allowlist-entry-format).
4. Run `resource_manager(resource_type:"gate", action:"validate", id:"<gate id>")` and read the lines.
   Every line `✓` is the bar. A `⛔` line reading `no shell-verification allowlist is configured`
   means step 3 is missing; one reading `command is not in MCP_SHELL_VERIFY_ALLOWLIST` means the
   entry does not match the resolved command.

**Examples are not versioned.** No `resource_manager` parameter writes `examples:` or the files
beside the gate: an update carries the declaration forward unchanged, a gate's version snapshot
holds neither the key nor the files, and a rollback leaves both as they are on disk. Edit them in
the gate directory.

### Worked example: `handoff-artifacts`

The shipped `handoff-artifacts` gate fails a delegated step whose handoff names no artifacts, or
names one that does not exist where the check runs. Its definition, without comments:

```yaml
id: handoff-artifacts
name: Handoff Artifacts Exist
type: validation
description: Fails a delegated step whose handoff names no artifacts, or names one that does not exist where the check runs
subject: evidence
severity: high
gate_type: custom
guidanceFile: guidance.md

pass_criteria:
  - type: shell_verify
    shell_command: ["node", "check-artifacts.js"]
    shell_stdin_source: agent_response
    shell_timeout: 10000

examples:
  - file: examples/pass.md
    expect: pass
  - file: examples/fail-missing-artifact.md
    expect: fail
  - file: examples/fail-no-artifacts-line.md
    expect: fail

retry_config:
  max_attempts: 2
  improvement_hints: true
  preserve_context: true

activation:
  explicit_request: true
```

`pass.md` is a handoff whose `artifacts:` line names `./`, the directory the check runs in, so it
passes wherever the gate is installed. `fail-missing-artifact.md` names a file no worker wrote, and
`fail-no-artifacts-line.md` has a `done` heading with no `artifacts:` line at all.

## Gate Responses

> [!WARNING]
> Follow the action shown for the pending review. `gate_verdict` takes only the structured object
> below; a string (including `GATE_REVIEW: PASS - reason`, which earlier majors accepted) is
> refused with the object to resend. Initial advisory single-prompt guidance does not require a
> verdict.

A review with a semantic gate takes two calls, and no string answers it:

1. Send `user_response` alone, with no `gate_verdict`, to capture the step output. The reply
   carries the server-issued binding for the captured output.
2. Send the structured `gate_verdict` with that gate's report in its `per_gate` entry under
   `evaluation`, copying the binding unchanged.

An object whose entry for the semantic gate has no `evaluation` is refused as an error: no attempt is used, the captured output stays, nothing is recorded, and the reply
ends with the template to resubmit. While the step's required sections still fail, a `PASS` is refused
the same way but the reply asks for the corrected answer instead, and a `FAIL` needs no `evaluation`
and spends an attempt. A verdict sent before the output is captured is refused the
same way, with the two-call order.

The examples below answer a review of one check-tier gate.

### Pass Response

```json
{
  "overall": "PASS",
  "rationale": "All criteria met.",
  "per_gate": [
    {
      "index": 1,
      "passed": true,
      "rationale": "Error handling and naming conventions in place."
    }
  ]
}
```

### Fail Response (Retry Available)

```json
{
  "overall": "FAIL",
  "rationale": "Missing error handling for edge case X.",
  "per_gate": [
    { "index": 1, "passed": false, "rationale": "Edge case X is unhandled." }
  ]
}
```

A blocking FAIL holds the step; Claude retries with this feedback.

### Escalation (Max Retries)

After max attempts, resolve the exhausted review with `gate_action`:

- `retry` - Reset attempts and try again
- `skip` - Continue without validation, with the answer already saved; refused when there is none

```bash
prompt_engine(chain_id:"chain-abc", gate_action:"retry")
```

To stop the whole run at any time, send `prompt_engine(chain_id:"...", gate_action:"abort")`.
It works during active execution, a blocking-unknown pause, an ordinary review or a detached hold.
No node, trailer, report, retry exhaustion or command is required. The run moves durably to
`cancelled`, retaining its state and artifacts; a later resume answers "Chain run was
cancelled. Nothing in this call was saved." with the number of steps the run had moved past.
Repeated abort succeeds for an already-cancelled run. Completed, failed, missing or out-of-scope
runs return a non-applied refusal. To run the chain again, send its
command without `chain_id`.

## Verdicts and reminders

The review template includes the check results recorded for the saved answer. A blocking FAIL
sent alone discards them, so the template that follows shows none until the check runs again. A
gate's tier alone does not prove that a check ran. The server refuses a verdict-only `PASS` when a required tool check has no recorded
result or recorded a failure. It names the gate that needs attention.

```
Gate verdict refused: <gate-id[, gate-id...]> recorded a failing check (<summary[; summary...]>).
Fix the cause, then resubmit the step's answer.
```

When the `PASS` came with the answer the check failed, the refusal also shows what the check printed.

For a tool check held in a chain review, send a corrected `user_response` to check the replacement
answer. A corrected answer sent alone to a review with both tool and semantic criteria also
issues a fresh semantic binding. Use that binding when you submit the new report.

For a held tool check without semantic criteria, you can resume with `chain_id` alone to rerun
the check on the saved answer after fixing an external cause. This also works after a blocking
FAIL or after the retry action reopens an exhausted review. An answer sent together with a FAIL
replaces the saved one. The check runs once on it: the reply to that call shows what the check
printed under `Shell Verification Results`, and the result fills the next verdict template. Submit a new answer first if an inline `verify:` check is
holding the step.

Use `per_gate` for indexed checks and [semantic reports](../reference/mcp-tools.md#bound-semantic-report-acceptance).
Attest reminders once for the whole review through `reminders`. For a reminder-only review
advertising these two IDs, send this `gate_verdict` object.

```json
{
  "overall": "PASS",
  "rationale": "Required review completed.",
  "reminders": {
    "satisfied": ["code-quality"],
    "not_applicable": [
      { "id": "security-awareness", "reason": "no network code touched" }
    ]
  }
}
```

Use only reminder IDs advertised by that review. `satisfied` is an array of IDs;
`not_applicable` is an array of `{id, reason}` objects, with a reason for each exemption.
Neither field is a map keyed by gate ID. Reminder attestations are distinct from executed checks.
The form arrives with both arrays empty. If the output misses a reminder, the verdict is `FAIL`:
leave that ID out of both arrays and name it in the rationale.

When the review advertised reminders but nothing is being attested or excused, send
`"reminders": {}` — present and empty, which says something an absent field does not.

### Evidence for delegated work

A delegated step reports back in prose, and prose is easy to write and hard to check. The
convention that makes it checkable is one line under the handoff's `done` heading:

```
done — artifacts: src/engine/gates/core/gate-schema.ts, tests/unit/gates/core/gate-schema.test.ts
```

The `handoff-artifacts` gate reads that line and confirms every path on it exists. It is a
check-tier gate, so a review cannot walk past its failure with a `PASS`.

It is opt-in: its `activation` block is `explicit_request: true`, the same form `math-fidelity`
uses, so it never auto-attaches by category and attaches only where you name it — in a prompt's
`gateConfiguration.include`, or in a chain step's `inlineGateIds`. Two things have to be true for
it to run. The operator's `MCP_SHELL_VERIFY_ALLOWLIST` has to include `node`, or the executor
refuses the command and records a failure. And the paths have to exist relative to the server's
working directory — for a server installed somewhere other than the repository under review, they
will not, so leave the gate off there rather than reading its failures as missing work.

## Combining Gates

Gates can be combined with other operators:

```bash
# Framework + Gate
^CAGEERF >>analyze :: "comprehensive analysis"

# Chain + Gate (gate applies to final step)
>>research --> >>analyze :: "cite sources"

# Style + Gate
#analytical >>report :: "include data visualizations"

# Multiple gate types
>>implement :: verify:"npm test" :: code-quality :: "follows DRY principle"
```

In an arrow chain, a gate reference such as `:: code-quality` applies to the step it follows.
Write the reference after each step you want checked, or pass the registered gate in the
`prompt_engine` `gates` list to check every step. The Claude Code plugin sends the typed command
with its gates in place.

### Gates on a Replaced Step

When a `remainder` replaces a step, the gates set on that step (typed after `::`, or declared on it
by its chain prompt) move to the new steps. The gates of the last gated step go to the last new
step, those of the one before it to the step before. A step holds any number of gates, so with too
few new steps the first one takes the rest. A gate the replaced step's own prompt includes leaves
with that prompt.

A registered gate in the `gates` list, sent as `"my-gate"` or `{"id": "my-gate"}`, reaches every
step you add, in either mode. A gate in that list aimed at a replaced step, by `target_step_id`,
`target_step_number` or `apply_to_steps`, does not move. The reply names it on the line that says the
step was skipped, and a gate aimed at that step on a later call gets a `Gate dropped:` line.
`apply_to_steps` counts positions in the run, so it still grades a new step that stands at one
of them.

To aim a gate at a step you added, list it in the step's `inlineGateIds` when you add the step. A
gate with its own criteria or guidance can also name the step in `target_step_id` on a later call.

## Assertion + Gate Composition

Gates validate **content quality** (subjective, LLM-evaluated). Assertions validate **structure** (deterministic, zero-cost). They compose orthogonally:

| Layer         | Validates                           | Cost     | Method                  |
| ------------- | ----------------------------------- | -------- | ----------------------- |
| Assertions    | Structure (sections, length, terms) | Zero     | Deterministic checks    |
| Gates (self)  | Content quality                     | LLM cost | Self-review             |
| Gates (judge) | Content quality                     | LLM cost | Context-isolated review |

When assertions pass, the gate reviewer is told: "Structure is verified — focus on content quality." When assertions fail, the LLM must fix structural issues before content quality is evaluated.

See [Phase Guards](./phase-guards.md#phase-guard--gate-composition) for full details.

## Judge Mode

By default, the same LLM evaluates its own gate criteria (self mode). Judge mode sends output + criteria to a context-isolated sub-agent that cannot see generation reasoning:

```yaml
# In gate.yaml
evaluation:
  mode: judge # Context-isolated evaluation
  strict: true # Evidence-based: list failures first
```

See [Judge Mode Guide](./judge-mode.md) for configuration and usage.

## Choosing an Enforcement Mode

Use [`informational`](#enforcement-modes) to teach a convention, `advisory` when a finding
should be visible but work can proceed, and `blocking` when the answer needs correction first.
Choose the evidence separately.

| Goal                                | Use                                                                  |
| ----------------------------------- | -------------------------------------------------------------------- |
| Display a self-assessment checklist | `inline_guidance`                                                    |
| Require framework sections          | [Phase guards](./phase-guards.md#declared-sections) in `phases.yaml` |
| Check claims in the answer          | `shell_verify` with `shell_stdin_source: agent_response`             |
| Run tests against files on disk     | `shell_verify` without `shell_stdin_source`                          |
| Get a structured result and reason  | `script_tool` with a registered `script_tool_id`                     |
| Require evidence for a judgment     | `semantic_evaluation`                                                |

### Anti-patterns

- **Using `inline_guidance` for a check the runtime could verify cheaply** — the checklist is display-only, and a `PASS` verdict from a fabricated self-assessment is indistinguishable from a real one. If a 3-line shell script can confirm the claim, prefer `shell_verify`.
- **Using `shell_verify` for section-structure enforcement** — phase guards in `phases.yaml` are faster (no subprocess), produce clearer per-section feedback, and integrate with the phase-guards UI. Reserve `shell_verify` for checks that genuinely need to run a command.
- **Mixing `shell_stdin_source: agent_response` with commands that don't read stdin** — the response is discarded silently and the gate becomes a plain exit-code check with extra overhead. The receiving script must `readFileSync(0)` (or equivalent) to consume the response.
- **Declaring `type: llm_self_check`** — it is not a valid `type` and never had a runner. Schema validation rejects it at load, naming the replacement: `inline_guidance` (reminder) or `shell_verify` / `script_tool` (check). Use [`%judge`](./judge-mode.md) / `gates.evaluation.defaultMode` when you want a model to grade the output instead — that path runs in the client's own subagent and returns through `gate_verdict`.

## Turning the Gate System Off

`system_control(action:"gates", operation:"disable")` turns the runtime gate switch off, and
`operation:"enable"` turns it back on. `gates` and `gate_verdict` are runtime-feature-gated;
`gate_action` remains a core field with its full enum. `abort`, `resume` and `accept_alternative`
remain available while the switch is off; `retry` and `skip` receive a named unavailable-action
refusal. Keeping run control available lets you stop a run or resolve a blocking unknown without
turning gate review back on.

`operation:"status"` separates the runtime switch from `Configuration Enabled` and effective
`Effective Review/Guidance`, which requires both runtime and configuration enablement. Health metrics label
the runtime switch. Configuration disablement does not itself specify schema withdrawal.

**A toggle persists across restarts.** It is saved in `state.db` (`kv_state`, key `gates`) under the workspace the call resolves to: the request's own identity, or, when the request carries none, the launch workspace (`--workspace-id`, then `identity.launchDefaults.workspaceId` in your config file, then the id derived from `CLAUDE_PROJECT_DIR`, else from the working directory: `<label>-<8 hex>`, one per repository). A server started later with the same runtime root and workspace reads the saved switch at startup. The narrower gate-parameter surface saves listing tokens while core run control stays available.

What that does not cover:

- **Servers already running.** Saved toggles are read at startup, so another process on the same `state.db` sees a toggle only after it restarts.
- **A schema upgrade.** `kv_state` is dropped and recreated when the database schema version changes, and every workspace returns to gates enabled.
- **Your config file.** A toggle does not edit it unless the call passes `persist: true`; when it does, the edit lands in whichever of `config.jsonc`/`config.json` your workspace already has, in place, comments preserved.

A toggle saved before workspace isolation (2026-08-27) was written under no workspace. It is adopted into the launch workspace the first time a server starts there, provided that workspace has no toggle of its own.

## Best Practices

1. **Use shell verification for objective criteria** (tests, linting, builds)
2. **Use criteria gates for subjective quality** (style, completeness)
3. **Use assertions for structural compliance** (framework phases, required sections)
4. **Use judge mode for high-stakes evaluation** (prevents self-confirmation bias)
5. **Combine layers for comprehensive validation**:
   ```bash
   >>implement :: verify:"npm test" :: "readable code" :: "documented functions"
   ```
6. **Use presets** for consistent verification across projects
7. **Reference canonical gates** for team-wide standards

> [!TIP]
> **Too many gates firing?** [Injection Control](./injection-control.md) lets you tune how often gate guidance injects — from every step to first-step-only.
> For the full `gate.yaml` schema, see [Gate Configuration Reference](../reference/gate-configuration.md).

## See Also

- [Phase Guards Guide](./phase-guards.md) - `phases.yaml` guard rules, declared headers, and enforcement modes
- [Judge Mode Guide](./judge-mode.md) - Context-isolated gate evaluation
- [Ralph Loops Guide](./ralph-loops.md) - Detailed shell verification documentation
- [Chains Lifecycle](../concepts/chains-lifecycle.md) - Multi-step execution
- [MCP Tools Reference](../reference/mcp-tools.md) - Full parameter documentation
