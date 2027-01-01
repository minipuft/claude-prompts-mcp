# Phase Guards Guide

Phase guards provide deterministic structural validation of LLM output against framework phase definitions. They run at zero LLM cost and compose with gate reviews for comprehensive quality assurance.

## How Phase Guards Work

When a framework defines `processingSteps` with `section_header` and `guards` fields in `phases.yaml`, Pipeline Stage 19 (`19-phase-guard-verification-stage.ts`) automatically checks the LLM's response after execution.

```
LLM Output → Section Splitter → Phase Guard Evaluator → Result
                   │                      │
             Finds sections by         Checks each phase:
             section_header            required, contains_any,
             (e.g., "## Context")      forbidden_terms, etc.
```

### Requirements

Phase guards activate when ALL of these are true:

1. A framework is active (via `^CAGEERF`, `^5W1H`, etc.)
2. The framework's `phases.yaml` has processing steps with `section_header` + `guards`
3. Phase guards mode is not `off` in config
4. The execution carries a session — a chain step, or a single prompt with explicit `gates`, a `gate` operator, or `chainSteps` (any of which sets `executionPlan.requiresSession`). Phase guards are not chain-exclusive: a gated single prompt reaches Stage 19 the same way a chain step does

## Defining Phase Guards

Phase guards are defined per processing step in `phases.yaml`:

```yaml
processingSteps:
  - id: context_establishment
    name: Context Establishment
    description: Establish clear situational context
    frameworkBasis: CAGEERF Context phase
    order: 1
    required: true
    section_header: "## Context" # Required for phase guard detection
    guards: # Optional — defines structural rules
      required: true # Section must exist
      forbidden_terms: # Terms that must NOT appear
        - "TODO"
        - "TBD"
        - "placeholder"
```

### Available Guard Rules

| Rule              | Type     | Description                                                         |
| ----------------- | -------- | ------------------------------------------------------------------- |
| `required`        | boolean  | Section must exist in the output                                    |
| `min_length`      | number   | Optional minimum character count for the section                    |
| `max_length`      | number   | Maximum character count for the section                             |
| `contains_any`    | string[] | Section must include at least one of these terms (case-insensitive) |
| `contains_all`    | string[] | Section must include ALL of these terms (case-insensitive)          |
| `matches_pattern` | string   | Section must match this regex pattern                               |
| `forbidden_terms` | string[] | Section must NOT contain any of these terms (word-boundary match)   |

### Choose what to count

**One section.** Bundled frameworks set no minimum. In your own framework, put the following
under the processing step for the section you want to check.

```yaml
section_header: "## Evidence"
guards:
  required: true
  min_length: 60
```

The prompt shows “at least 60 characters” beside the heading. The check counts the text below
that heading up to the next recognized section, after trimming outer whitespace. It uses
JavaScript string length, so some emoji count as two. Limits are positive integers. If you set
both, the minimum must be no higher than the maximum. [Enforcement mode](#enforcement-modes)
determines whether a short answer holds the step.

**A custom check.** To check the entire answer only for `general` prompts under ReACT, save
this as a separate `gate.yaml` in a gate folder named `note-length`.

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

Save `check.mjs` beside it. This example uses the same length units and includes headings in the count.

```js
import { readFileSync } from "node:fs";

const answer = readFileSync(0, "utf8").trim();
process.exitCode = answer.length >= 60 ? 0 : 1;
```

Review the script and [allow its exact command](gates.md#allowlist-entry-format) with the
resolved script path. The gate checks the answer sent on stdin and holds the step on a nonzero
exit. No shell permission is needed for the built-in section guard.

### Coherence Requirements

- A step with `guards` **must** also have a `section_header` (validation error otherwise)
- A step with `section_header` but no `guards` triggers a warning (the header serves no purpose without guards)

## Declared Sections

A phase guard grades a response against the headers the prompt told the model to produce.
`server/src/engine/frameworks/declared-sections.ts` is the single source both the render path and
the grading path read, so a guard cannot block on a header the model was never told to produce.

```
phases.yaml (section_header + guards)
            │
            └── declared-sections.ts
                        │
                        ├─> resolveDeclaredSections() ──> rendered into the prompt
                        │                                  • chain-operator-executor.ts
                        │                                    (every chain step's Required
                        │                                    Response Format block)
                        │                                  • response-assembler
                        │                                    .formatSinglePromptResponse
                        │                                    (gated single prompts — see below)
                        │
                        └─> resolveGuardedProcessingSteps() ──> Stage 19 evaluation
```

### Gated single prompts declare too

A single (non-chain) prompt reaches Stage 19 whenever it carries an explicit `gates` parameter, a
`gate` operator, or `chainSteps` — any of those sets `executionPlan.requiresSession`, which grants a
session. Before this contract, that path rendered no header vocabulary at all, so a gated single
prompt was graded against headers it was never given. `response-assembler.formatSinglePromptResponse`
now renders the same declared-header block the chain path renders, gated on session presence; an
ungated single prompt still renders nothing.

### Which guard rules the model is told about

Not every `guards` field is safe to declare. `phase-guards/criteria.ts` is a registry that owns both
evaluation and declarability per criterion:

| Criterion         | Declared to the model? | Why                                                                         |
| ----------------- | ---------------------- | --------------------------------------------------------------------------- |
| `contains_any`    | yes                    | An unguessable keyword list — discovering it by trial costs a retry         |
| `contains_all`    | yes                    | Same                                                                        |
| `min_length`      | yes                    | The author’s minimum is visible before the first answer                     |
| `max_length`      | yes                    | An unstated ceiling is invisible until breached and cannot be fixed in-turn |
| `forbidden_terms` | **never**              | Declaring what is rejected hands over the evasion target                    |
| `matches_pattern` | **never**              | Same                                                                        |

An optional section's line reads `(optional; if included, mentions one of "risk", "cost")`: its rules
apply only when the answer contains the section.

A heading alone satisfies `required`. Add `min_length` to check its body or use a
[gate](./gates.md) to judge what the section says.

`required` is not in this table: it addresses _which_ header must be present, not what its content
must satisfy, so it is not a criterion. The two negative criteria carry `declare?: never` in their
type — a criterion that tries to declare itself is a compile error, not a review comment that can be
missed.

### A guard may only block on a header the render actually declared

This is the load-bearing rule the rest of the contract exists to support:

- What a chain step or gated single prompt actually rendered is recorded per run-node, in
  `chain_run_nodes.declared_sections_json` (schema v24) — a durable fact, not a re-derivation from
  `phases.yaml`. Re-deriving would make "declared" and "guarded" identical by construction, which
  would make the advisory branch below unreachable by design.
- Stage 19 reads that record back and partitions a phase's guarded sections into two groups: headers
  the render declared (still block on absence, per the existing `required` rule) and headers it did
  not (advisory only — a warning is logged, the run is not blocked).
- A run with no recorded declaration at all is treated as having declared nothing, never as having
  declared everything. This direction is deliberate: the contract can only make blocking **rarer**
  than before, never stricter.

### Guarded-but-unaddressable frameworks are refused at load

A `guards` block with no `section_header` was always a schema error, but the validator that catches
it had no production caller. Framework load now calls it: a framework that declares `guards` on a
phase with no `section_header` is refused at load, and the logged error names the offending phase.

### Drift between the prompt copy and `phases.yaml` is a CI gate

A handful of prompts (the `implementation_plan` chain and `examples/create_framework`) restate the
header vocabulary in hand-written pedagogy — the tables carry per-header guidance that generation
would lose, so they are kept rather than derived. `server/scripts/validate-phase-header-drift.js`
catches the failure mode that motivated this contract: a prompt file that restates a `section_header`
no `phases.yaml` declares. It distinguishes a genuine declaration (named inside a phase-guard table,
or a fenced example corroborated elsewhere in the same file) from an ordinary Markdown heading, so
unrelated prompts using a heading like `## Context` for their own purposes do not false-positive.
Registered in `validate:all`.

## Enforcement Modes

Phase guard behavior is controlled by the `phaseGuards.mode` config setting:

| Mode      | Behavior                                                                           | When to Use                            |
| --------- | ---------------------------------------------------------------------------------- | -------------------------------------- |
| `enforce` | Creates a pending gate review on failure — blocks chain advancement until resolved | Production quality enforcement         |
| `warn`    | Logs a warning but does not block                                                  | Development, exploration               |
| `off`     | Phase guards are completely skipped                                                | When structural checks are not desired |

### Configuration

In your config file (`config.jsonc` or `config.json`):

```json
{
  "phaseGuards": {
    "mode": "enforce",
    "maxRetries": 2
  }
}
```

### Enforce Mode Flow

```
Phase guards fail
  → merged into the step's open gate review, or a PendingGateReview created with retry feedback
  → Stage 20 lists every failed section and asks for the whole corrected answer
  → LLM sends the corrected answer, alone or with a verdict
  → The sections are checked again; a verdict that leaves them missing spends an attempt
  → After maxRetries: user gets gate_action prompt (retry/skip/abort)
```

### Which Step the Review Is About

A phase-guard review grades the `user_response` of the step that was just **captured**, and it
names that step: stage 19 stamps the captured node's id and ordinal into the review's metadata, and
the review render re-renders **that** step's template under `## Original Task Instructions`
alongside its own missing sections.

The distinction is load-bearing because stage 19 runs after stage 16 has already advanced the run.
Without the stamp, the render resolved the reviewed step from the run's current position, so the
review quoted the NEXT step's task above the previous step's missing sections. The graded step is
never derived by subtracting one from the current position: advancement does not happen on every
call (the final step, or an advance a pending review blocked), so that arithmetic is wrong exactly
when it matters.

One consequence for chains with a [delegated](../reference/delegated-steps.md) step: when the
review is about step N and the run now stands on step N+1, the response carries **both** — the
review of step N, then the render of N+1 that the client still has to act on (for a delegated N+1,
that render is its execution brief, and its handoff token is only available there).

### Warn Mode Flow

```
Phase guards fail
  → Warning logged to diagnostics
  → Advisory warning added to context
  → Chain proceeds normally (no blocking)
```

## Phase Guard + Gate Composition

Phase guards and LLM gates validate **orthogonal dimensions** — structure vs content quality. They compose rather than replace each other.

### When Phase Guards Pass

The phase guard pass summary is prepended to the gate review prompt:

```markdown
## Structural Verification: PASS

Deterministic phase guard checks passed (4/4 phases verified):

- **context_establishment**: found, 2/2 checks passed
- **systematic_analysis**: found, 2/2 checks passed
- **goal_definition**: found, 2/2 checks passed
- **execution_planning**: found, 2/2 checks passed

Structure is verified. Focus your review on **content quality** — depth of analysis,
actionability, and adherence to gate criteria below.
```

This tells the gate reviewer: "Structure is solid — focus on substance."

### When Phase Guards Fail

When a gate review is already open for the graded step, the structural findings join it: one review names the gate, its criteria, the missing sections and one attempt counter on the gate's own `retry_config`, headed **Structural + Gate Review Required**. One `gate_verdict` answers it. Replacing the gate's review instead would drop the gate from the reply and restart its retry budget at the phase guard's.

With no gate review open, the phase guard opens its own review with the structural feedback (`maxRetries + 1` attempts).

A verdict cannot accept missing sections. While the saved answer fails its section check, a PASS counts as a FAIL and spends one attempt, whether it comes alone or with a correction that still fails. Two cases refuse the PASS and spend nothing: a shell or script check of the step's gates fails as well, or a gate needs a written judgment and the PASS brought none. To move on, send a corrected answer that passes, or use `gate_action:"skip"` at the retry limit. When an inline `:: verify:` command fails on the same answer, the missing sections are recorded too, so skipping the command does not skip them, and the same review budget carries across it.

A corrected answer sent alone spends no attempt. It replaces the saved text, its sections are checked again, and the review then waits for a verdict. This includes a step whose gate needs a written judgment: the reply asks for the corrected answer first, and shows the rubric once the sections are in order. A complete correction sent with a PASS passes in that call, except on a step that needs a written judgment, where the two are separate calls. After a FAIL, such a step refuses another verdict until it has a new answer.

### Composition Matrix

| Phase Guards | Gates     | Result                                |
| ------------ | --------- | ------------------------------------- |
| Pass         | Pass      | Clean pass — highest quality          |
| Pass         | Fail      | Structure OK, content needs revision  |
| Fail         | Open      | One merged review: structure + gate   |
| Fail         | None      | Structural review only                |
| Off          | Pass/Fail | Gates only — no structural validation |

## JSON Schema

IDE-friendly JSON Schemas for `phases.yaml` and `framework.yaml` are generated from the Zod SSOT:

```bash
npm run generate:schemas
```

Output: `resources/schemas/phases.schema.json` and `resources/schemas/framework.schema.json`

These enable autocomplete and inline validation in editors that support YAML Language Server.

## See Also

- [Gates Guide](./gates.md) — LLM-based quality validation
- [Judge Mode Guide](./judge-mode.md) — Context-isolated gate evaluation
- [Architecture Overview](../architecture/overview.md) — Pipeline stage details
