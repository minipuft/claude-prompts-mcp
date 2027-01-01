---
title: Pass the answer to the next prompt
date: 2027-01-01
tags: [chains, prompts, docs, onboarding]
type: implementation
status: active
tracking: none
tracking_reason: local-only
initiative_branch: feat/chain-input
planner_session: chain-input
worker_cap: 8
---

# Automatic chain input

## Now (2027-01-01)

Local commit `a9f750144` implements D1 and D2. The next step is the first-use observation in 4.1. Final design review · pending until the owner has reviewed the choices.

## Rulings

- D1 · 2027-01-01 · Owner chose automatic delivery with optional `{{input}}` placement and no new authoring field.
- D2 · 2027-01-01 · Working decision. Local input including blank wins. A default is not a local assignment. Keep existing mappings and visibility.

## Open Questions

- User timing · open as of 2027-01-01 until a new participant tries the documented path. Do not infer a time from server tests.

## Discovery and design

A user can connect two prompts with `-->`. After the first step, the server supplies the saved answer automatically. A prompt may use `{{input}}` to put the answer between two instructions. Otherwise the server appends an Input section. Delegated workers already have a history section, so their brief uses that space.

### Existing systems and pre-flight

The initial search followed both previous-result names, every `inputMapping` reader, and the literal `input` in the parser, store, renderer and bundled resources. No bundled prompt used the old `{{input.topic}}` form. A fresh build at `695ec9686` passed the 20 MCP surface checks. The first 20 tests for this feature split evenly between passing controls and failures, five failures on each transport.

| Owner                                              | What it decides                          | What to change                                                                                                                                           |
| -------------------------------------------------- | ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Symbolic command builder and saved-step projection | Which arguments the author supplied      | Preserve positional text and explicit blanks. Omit inherited input and parser defaults on later steps.                                                   |
| Workflow validator                                 | Which node needs a starting value        | Use execution order after dependencies. Keep required checks on all other arguments.                                                                     |
| StepCaptureService and the run store               | Which answer is saved                    | Keep persistence and correction handling. Remove the extra publication of step arguments as input.                                                       |
| Step input resolver                                | Which values the template reads          | Use the nearest unskipped result. Apply visibility before mapping. Keep the original request accessible.                                                 |
| Chain operator executor                            | What task the agent or reviewer reads    | Share rendering. Remove repeated context setup and the second stored-answer lookup.                                                                      |
| Delegation brief                                   | Whether an answer is already in the task | Use its source and a marked render. Keep identical text from distinct steps distinct. Remove the previous worker’s reporting block from automatic input. |

The existing executor had 1,368 lines. Keep decisions about values in pure functions and let the executor assemble the reply. Use the existing history placement check, with no new configuration, state, external library or database schema. The principal risk is unintended disclosure, so test the previous answer and older history independently.

### Interfaces and controls

`StepInputs.context` holds the effective input, `mappedFrom` identifies the source and `prior` identifies the preceding step. The normal task and the quoted task in a review both call `renderStepTask`. The caller supplies raw local arguments separately from resolved defaults. No `primary` argument property is needed.

The original integration points were the input resolver, the executor’s review and normal render paths, the delegation brief and the two transport fixtures. See the dated inventory below. Test an explicit blank beside an omitted value, a fresh chain beside a resumed one, and a withheld older answer beside a visible newer one.

<details>
<summary>Path verification before implementation</summary>

## Verified paths

## Context

Verify step-inputs, executor normal and review, types, brief, parsers and all consumers against 695ec9686 plus concurrent documentation and new test edits. Design ranges referred to function bodies, not declaration lines.

## Analysis

```text
### File: server/src/engine/execution/operators/step-inputs.ts
-rw-r--r-- 1 minipuft minipuft 8591 Jan  1 04:43 server/src/engine/execution/operators/step-inputs.ts
210 server/src/engine/execution/operators/step-inputs.ts
26:export function resolveStepInputs({
### File: server/src/engine/execution/operators/chain-operator-executor.ts
-rw-r--r-- 1 minipuft minipuft 58356 Jan  1 04:43 server/src/engine/execution/operators/chain-operator-executor.ts
1368 server/src/engine/execution/operators/chain-operator-executor.ts
882:  private collectBriefHistory({
### File: server/src/engine/execution/operators/types.ts
-rw-r--r-- 1 minipuft minipuft 11130 Jan  1 04:43 server/src/engine/execution/operators/types.ts
229 server/src/engine/execution/operators/types.ts
18:export interface ChainStepPrompt {
### File: server/src/engine/execution/delegation/brief.ts
-rw-r--r-- 1 minipuft minipuft 13465 Jan  1 04:43 server/src/engine/execution/delegation/brief.ts
313 server/src/engine/execution/delegation/brief.ts
124:export function templatePlacedOutput(
### File: server/src/engine/execution/parsers/symbolic-command-builder.ts
-rw-r--r-- 1 minipuft minipuft 34023 Jan  1 04:43 server/src/engine/execution/parsers/symbolic-command-builder.ts
792 server/src/engine/execution/parsers/symbolic-command-builder.ts
109:function fillFromRunArguments(
### File: server/src/engine/execution/parsers/chain-step-projection.ts
-rw-r--r-- 1 minipuft minipuft 9216 Jan  1 04:43 server/src/engine/execution/parsers/chain-step-projection.ts
183 server/src/engine/execution/parsers/chain-step-projection.ts
66:export function projectChainPromptSteps(
### File: server/src/engine/execution/pipeline/stages/18-execution-stage.ts
-rw-r--r-- 1 minipuft minipuft 22887 Jan  1 04:43 server/src/engine/execution/pipeline/stages/18-execution-stage.ts
519 server/src/engine/execution/pipeline/stages/18-execution-stage.ts
271:        currentStepArgs: normalizedStepArgs,
### File: server/src/modules/workflow-ir/validator.ts
-rw-r--r-- 1 minipuft minipuft 12490 Jan  1 04:43 server/src/modules/workflow-ir/validator.ts
345 server/src/modules/workflow-ir/validator.ts
228:function collectNodeRejections(
### File: server/src/modules/chains/manager.ts
-rw-r--r-- 1 minipuft minipuft 158512 Jan  1 04:43 server/src/modules/chains/manager.ts
3831 server/src/modules/chains/manager.ts
2631:    const currentStepArgs = this.getCurrentStepArgs(session);
### File: server/src/modules/prompts/converter.ts
-rw-r--r-- 1 minipuft minipuft 14971 Jan  1 04:43 server/src/modules/prompts/converter.ts
408 server/src/modules/prompts/converter.ts
394:      'input', // Current step's arguments object
### File: server/tests/e2e/step-inputs.e2e.test.ts
-rw-r--r-- 1 minipuft minipuft 20794 Jan  1 04:43 server/tests/e2e/step-inputs.e2e.test.ts
471 server/tests/e2e/step-inputs.e2e.test.ts
115:  test('every source the chain reference teaches delivers', async () => {
### File: server/tests/e2e/automatic-chain-input.e2e.test.ts
-rw-r--r-- 1 minipuft minipuft 9211 Jan  1 04:46 server/tests/e2e/automatic-chain-input.e2e.test.ts
241 server/tests/e2e/automatic-chain-input.e2e.test.ts
128:    test('a prompt with no {{input}} is still given the answer, once', async () => {
### File: server/tests/unit/chain-session/chain-session-store.test.ts
-rw-r--r-- 1 minipuft minipuft 78197 Jan  1 04:43 server/tests/unit/chain-session/chain-session-store.test.ts
1931 server/tests/unit/chain-session/chain-session-store.test.ts
172:    expect(context.input).toEqual({ input: 'alpha' });
### File: README.md
-rwxr-xr-x 1 minipuft minipuft 21093 Jan  1 04:45 README.md
397 README.md
54:## Quick Start
### File: docs/concepts/chains-lifecycle.md
-rw-r--r-- 1 minipuft minipuft 5516 Jan  1 04:45 docs/concepts/chains-lifecycle.md
152 docs/concepts/chains-lifecycle.md
4:# Chains
### File: docs/guides/delegation.md
-rw-r--r-- 1 minipuft minipuft 7815 Jan  1 04:46 docs/guides/delegation.md
190 docs/guides/delegation.md
3:# How to delegate a step to a sub-agent
### File: docs/reference/chain-schema.md
-rw-r--r-- 1 minipuft minipuft 24160 Jan  1 04:45 docs/reference/chain-schema.md
392 docs/reference/chain-schema.md
1:# Chain Schema Reference
### File: docs/reference/chain-runs.md
-rw-r--r-- 1 minipuft minipuft 58348 Jan  1 04:46 docs/reference/chain-runs.md
649 docs/reference/chain-runs.md
3:# Chain runs
### File: docs/reference/delegated-steps.md
-rw-r--r-- 1 minipuft minipuft 19830 Jan  1 04:46 docs/reference/delegated-steps.md
328 docs/reference/delegated-steps.md
3:# Delegated steps
### File: docs/reference/prompt-yaml-schema.md
-rw-r--r-- 1 minipuft minipuft 16212 Jan  1 04:46 docs/reference/prompt-yaml-schema.md
296 docs/reference/prompt-yaml-schema.md
1:# Prompt YAML Schema
### File: docs/reference/template-syntax.md
-rw-r--r-- 1 minipuft minipuft 6599 Jan  1 04:46 docs/reference/template-syntax.md
207 docs/reference/template-syntax.md
1:# Template Syntax Reference
All files exceeded 25 lines. Full heads kept in the local probe log.
```

## Goals

```yaml
verified_paths:
  - file: server/src/engine/execution/operators/step-inputs.ts
    exists: yes
    line_count: 210
    is_shim: no
    target_symbols:
      [
        {
          symbol: "function resolveStepInputs",
          expected_line: unspecified,
          actual_line: 26,
          drift: none,
        },
      ]
    target_fields_exist: []
  - file: server/src/engine/execution/operators/chain-operator-executor.ts
    exists: yes
    line_count: 1368
    is_shim: no
    target_symbols:
      [
        {
          symbol: "private collectBriefHistory",
          expected_line: unspecified,
          actual_line: 882,
          drift: none,
        },
      ]
    target_fields_exist: []
  - file: server/src/engine/execution/operators/types.ts
    exists: yes
    line_count: 229
    is_shim: no
    target_symbols:
      [
        {
          symbol: "interface ChainStepPrompt",
          expected_line: unspecified,
          actual_line: 18,
          drift: none,
        },
      ]
    target_fields_exist: []
  - file: server/src/engine/execution/delegation/brief.ts
    exists: yes
    line_count: 313
    is_shim: no
    target_symbols:
      [
        {
          symbol: "function templatePlacedOutput",
          expected_line: unspecified,
          actual_line: 124,
          drift: none,
        },
      ]
    target_fields_exist: []
  - file: server/src/engine/execution/parsers/symbolic-command-builder.ts
    exists: yes
    line_count: 792
    is_shim: no
    target_symbols:
      [
        {
          symbol: "function fillFromRunArguments",
          expected_line: unspecified,
          actual_line: 109,
          drift: none,
        },
      ]
    target_fields_exist: []
  - file: server/src/engine/execution/parsers/chain-step-projection.ts
    exists: yes
    line_count: 183
    is_shim: no
    target_symbols:
      [
        {
          symbol: "function projectChainPromptSteps",
          expected_line: unspecified,
          actual_line: 66,
          drift: none,
        },
      ]
    target_fields_exist: []
  - file: server/src/engine/execution/pipeline/stages/18-execution-stage.ts
    exists: yes
    line_count: 519
    is_shim: no
    target_symbols:
      [
        {
          symbol: "currentStepArgs:",
          expected_line: unspecified,
          actual_line: 271,
          drift: none,
        },
      ]
    target_fields_exist: []
  - file: server/src/modules/workflow-ir/validator.ts
    exists: yes
    line_count: 345
    is_shim: no
    target_symbols:
      [
        {
          symbol: "function collectNodeRejections",
          expected_line: unspecified,
          actual_line: 228,
          drift: none,
        },
      ]
    target_fields_exist: []
  - file: server/src/modules/chains/manager.ts
    exists: yes
    line_count: 3831
    is_shim: no
    target_symbols:
      [
        {
          symbol: "getCurrentStepArgs\\(session\\);",
          expected_line: unspecified,
          actual_line: 2631,
          drift: none,
        },
      ]
    target_fields_exist: []
  - file: server/src/modules/prompts/converter.ts
    exists: yes
    line_count: 408
    is_shim: no
    target_symbols:
      [
        {
          symbol: "Current step.s arguments object",
          expected_line: unspecified,
          actual_line: 394,
          drift: none,
        },
      ]
    target_fields_exist: []
  - file: server/tests/e2e/step-inputs.e2e.test.ts
    exists: yes
    line_count: 471
    is_shim: no
    target_symbols:
      [
        {
          symbol: "every source",
          expected_line: unspecified,
          actual_line: 115,
          drift: none,
        },
      ]
    target_fields_exist: []
  - file: server/tests/e2e/automatic-chain-input.e2e.test.ts
    exists: yes
    line_count: 241
    is_shim: no
    target_symbols:
      [
        {
          symbol: "a prompt with no",
          expected_line: unspecified,
          actual_line: 128,
          drift: none,
        },
      ]
    target_fields_exist: []
  - file: server/tests/unit/chain-session/chain-session-store.test.ts
    exists: yes
    line_count: 1931
    is_shim: no
    target_symbols:
      [
        {
          symbol: "expect\\(context.input\\)",
          expected_line: unspecified,
          actual_line: 172,
          drift: none,
        },
      ]
    target_fields_exist: []
  - file: README.md
    exists: yes
    line_count: 397
    is_shim: no
    target_symbols:
      [
        {
          symbol: "^## ",
          expected_line: unspecified,
          actual_line: 54,
          drift: none,
        },
      ]
    target_fields_exist: []
  - file: docs/concepts/chains-lifecycle.md
    exists: yes
    line_count: 152
    is_shim: no
    target_symbols:
      [
        {
          symbol: "^# ",
          expected_line: unspecified,
          actual_line: 4,
          drift: none,
        },
      ]
    target_fields_exist: []
  - file: docs/guides/delegation.md
    exists: yes
    line_count: 190
    is_shim: no
    target_symbols:
      [
        {
          symbol: "^# ",
          expected_line: unspecified,
          actual_line: 3,
          drift: none,
        },
      ]
    target_fields_exist: []
  - file: docs/reference/chain-schema.md
    exists: yes
    line_count: 392
    is_shim: no
    target_symbols:
      [
        {
          symbol: "^# ",
          expected_line: unspecified,
          actual_line: 1,
          drift: none,
        },
      ]
    target_fields_exist: []
  - file: docs/reference/chain-runs.md
    exists: yes
    line_count: 649
    is_shim: no
    target_symbols:
      [
        {
          symbol: "^# ",
          expected_line: unspecified,
          actual_line: 3,
          drift: none,
        },
      ]
    target_fields_exist: []
  - file: docs/reference/delegated-steps.md
    exists: yes
    line_count: 328
    is_shim: no
    target_symbols:
      [
        {
          symbol: "^# ",
          expected_line: unspecified,
          actual_line: 3,
          drift: none,
        },
      ]
    target_fields_exist: []
  - file: docs/reference/prompt-yaml-schema.md
    exists: yes
    line_count: 296
    is_shim: no
    target_symbols:
      [
        {
          symbol: "^# ",
          expected_line: unspecified,
          actual_line: 1,
          drift: none,
        },
      ]
    target_fields_exist: []
  - file: docs/reference/template-syntax.md
    exists: yes
    line_count: 207
    is_shim: no
    target_symbols:
      [
        {
          symbol: "^# ",
          expected_line: unspecified,
          actual_line: 1,
          drift: none,
        },
      ]
    target_fields_exist: []
drift_summary:
  files_with_major_drift: 0
  shims_detected: []
  fields_to_add: []
revision_required: no
revised_paths_block: Design paths verified against this worktree. Use the symbols above as edits shift the line numbers.
```

## Execution

Ran ls -la, wc -l, rg -n and head -10 on each named file from the linked checkout. All are readable implementations or documents. The later table can use these names without any path corrections.

</details>

## Implementation

## Context

The verified checkout is based on 695ec9686. The worktree holds the documentation and two-transport tests in parallel with runtime development. The table records the order of acceptance.

## Analysis

The previous implementation copied the first input at parse time and again at presentation time. Presence of an authored value, including blank, has to survive both. Review and delegation must read the same answer.

## Goals

A basic chain delivers one saved answer without extra configuration. Users may choose its location or explicitly supply a replacement. A withheld or pending result cannot expose earlier content.

### Tier 1 · Baseline

| #   | St                                           | File                                               | Change                        | ~Lines | Depends | Verify                            | Justification                   |
| --- | -------------------------------------------- | -------------------------------------------------- | ----------------------------- | ------ | ------- | --------------------------------- | ------------------------------- |
| 1.1 | ✓ (verified 2027-01-01 · local checks below) | server/tests/e2e/automatic-chain-input.e2e.test.ts | Create two-transport coverage | 245    | —       | baseline fails on both transports | Expose lost or repeated answers |

Tier 1 gate in server/ — `npm run test:match -- automatic-chain-input`

### Tier 2 · Delivery

| #   | St                                           | File                                                                                                                                                                                                               | Change                                                         | ~Lines | Depends | Verify                                | Justification               |
| --- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------- | ------ | ------- | ------------------------------------- | --------------------------- |
| 2.1 | ✓ (verified 2027-01-01 · local checks below) | server/src/engine/execution/parsers/symbolic-command-builder.ts, server/src/engine/execution/parsers/chain-step-projection.ts                                                                                      | Keep local input only on later steps                           | 30     | —       | blank, positional and inherited cases | Preserve provenance         |
| 2.2 | ✓ (verified 2027-01-01 · local checks below) | server/src/modules/workflow-ir/validator.ts                                                                                                                                                                        | Resolve required input by execution order                      | 10     | —       | IR first refuses, later accepts       | Permit automatic input      |
| 2.3 | ✓ (verified 2027-01-01 · local checks below) | server/src/engine/execution/operators/step-inputs.ts, server/src/engine/execution/delegation/brief.ts                                                                                                              | Resolve input and select prior text once                       | 55     | 2.1     | mapping and visibility controls       | Share placement and history |
| 2.4 | ✓ (verified 2027-01-01 · local checks below) | server/src/engine/execution/operators/chain-operator-executor.ts, server/src/engine/execution/pipeline/stages/18-execution-stage.ts, server/src/modules/chains/manager.ts, server/src/modules/prompts/converter.ts | Use shared rendering and remove duplicate argument publication | -65    | 2.3     | review and handoff tests              | One delivery rule           |

Tier 2 gate in server/ — `npm run build && npm run test:match -- "automatic-chain-input|step-inputs|chain-operator-executor|workflow-ir"`

### Tier 3 · Reader path

| #   | St                                           | File                                                                                                                                                                 | Change                                          | ~Lines | Depends | Verify                          | Justification                 |
| --- | -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- | ------ | ------- | ------------------------------- | ----------------------------- |
| 3.1 | ✓ (verified 2027-01-01 · local checks below) | README.md, docs/concepts/chains-lifecycle.md                                                                                                                         | Show a chain then optional placement            | 35     | —       | validate:readme and run example | Teach by outcome              |
| 3.2 | ✓ (verified 2027-01-01 · local checks below) | docs/guides/delegation.md, docs/reference/delegated-steps.md                                                                                                         | Show worker history and placement               | 20     | —       | delegation checks               | Match actual brief            |
| 3.3 | ✓ (verified 2027-01-01 · local checks below) | docs/reference/chain-schema.md, docs/reference/chain-runs.md, docs/reference/prompt-yaml-schema.md, docs/reference/template-syntax.md, docs/reference/workflow-ir.md | Explain overrides, migration and withheld input | 92     | —       | check links and mappings        | Keep details out of first run |

Tier 3 gate in server/ — `npm run validate:readme && npm run verify:mcp`

### Tier 4 · First-use observation

| #   | St                                                                                          | File                                         | Change                                       | ~Lines | Depends | Verify                                                              | Justification                                  |
| --- | ------------------------------------------------------------------------------------------- | -------------------------------------------- | -------------------------------------------- | ------ | ------- | ------------------------------------------------------------------- | ---------------------------------------------- |
| 4.1 | ☐ (as of 2027-01-01 · flips when a new participant has attempted setup and the first chain) | README.md, docs/concepts/chains-lifecycle.md | Record time, completion and any intervention | 0      | —       | A new user attempts setup and runs two prompts without mapping help | Separate measured usability from server checks |

Tier 4 gate — report actual elapsed time, whether the answer reached the announcement, and any help needed. A result over five minutes reopens the first point of friction. The checks above cannot satisfy this row.

The new test suite shares one set of cases across both transports. The existing step input suite uses HTTP only.

### Dispatch guidance

The observation in 4.1 belongs to a human participant. No model can supply that measurement.

These are proposed effort levels for anyone repeating the work. The local implementation used a shared checkout.

| Row | Tier   | Effort | Failure shape                                  | branch_mode |
| --- | ------ | ------ | ---------------------------------------------- | ----------- |
| 1.1 | sonnet | medium | wrong output — Expose lost or repeated answers | shared-tree |
| 2.1 | opus   | high   | wrong approach — Preserve provenance           | shared-tree |
| 2.2 | opus   | high   | wrong approach — Permit automatic input        | shared-tree |
| 2.3 | opus   | high   | wrong approach — Share placement and history   | shared-tree |
| 2.4 | opus   | high   | wrong approach — One delivery rule             | shared-tree |
| 3.1 | sonnet | medium | wrong output — Teach by outcome                | shared-tree |
| 3.2 | sonnet | medium | wrong output — Match actual brief              | shared-tree |
| 3.3 | sonnet | medium | wrong output — Keep details out of first run   | shared-tree |

## Acceptance

## Context

The saved answer is the client response. A plain next step should receive it exactly once in its task. A template may place it with {{input}}. Explicit step input wins and the first step retains its original argument handling.

## Analysis

Later {{input.topic}} uses must move to {{topic}}. Use {{original_args.input}} for the original run value. Pending, skipped, withheld and corrected results have different semantics. An earlier intent summary must not contradict the current input.

## Goals

Prove ordinary and delegated delivery, preserve explicit mapping, and show the same worked example in the README and guide. Human timing requires a new participant, independently of test speed.

## Execution

### Testing strategy

| What                                 | Kind                       | Location                                       | Why                                                           |
| ------------------------------------ | -------------------------- | ---------------------------------------------- | ------------------------------------------------------------- |
| Saved, typed and delegated chains    | End to end                 | automatic-chain-input.e2e.test.ts              | Read the real server reply on both transports                 |
| Required input, order and precedence | Workflow and parsing tests | server/tests                                   | Distinguish omission, defaults, explicit blank and first node |
| Visibility, placement, review        | Integration and unit       | step-inputs and chain-operator-executor suites | Detect leaks and repeat rendering                             |

### Done criteria

| Criterion          | Validation                                                   | Pass condition                                                                    |
| ------------------ | ------------------------------------------------------------ | --------------------------------------------------------------------------------- |
| Automatic delivery | Count sentinels in step two                                  | Exactly one in a plain or placed task, zero when withheld                         |
| Correct routing    | Set first and later inputs, named mappings, skip and pending | Expected value and no accidental older answer                                     |
| Docs               | Run walkthrough and README validator                         | Example works on built server and links resolve                                   |
| Onboarding target  | Observe a new user from setup through first chain            | Within five minutes without mapping help. Record separately from technical checks |

### Documentation

| Doc                       | Update                                                         |
| ------------------------- | -------------------------------------------------------------- |
| README and Chains         | Lead with a plain second prompt, then show placement           |
| Delegation and references | Explain history, migration, overrides, visibility and examples |

### Risks

| Risk                          | Impact                            | Mitigation                                                         | Rollback                             |
| ----------------------------- | --------------------------------- | ------------------------------------------------------------------ | ------------------------------------ |
| Old object access             | A field disappears                | Teach named arguments and flag the breaking change                 | Revert runtime and docs together     |
| Disclosure or duplicate input | Unwanted text reaches a step      | Apply visibility before mapping, reuse placement checks            | Restore previous binary for new runs |
| Existing session              | A previous default looks explicit | Do not rewrite saved runs. Start a new chain for the new semantics | Retain previous session data         |

### Local verification on 2027-01-01

On `a9f750144`, 545 tests passed across 22 focused suites, including 26 new end-to-end checks. The README and walkthrough command completed twice using submitted fixture answers, once with a plain prompt and once with `{{input}}`. All 20 MCP surface checks passed. These runs verify server behavior. They do not measure a person's setup time.

### Release

Use `feat(chains)!: pass the previous answer to the next prompt by default`. Batch the engine, tests and docs. No publishing or deployment in this worktree. Before push run the four server checks specified in CLAUDE.md. No dependency or state migration.

### Growth capture

Preserve the blank versus absent control and the real two-transport example in tests. No skill or memory change is needed.
