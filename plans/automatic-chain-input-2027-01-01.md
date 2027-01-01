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

The server and documentation changes are implemented. The first-use observation in 4.1 remains open. The five-minute goal has no measured result yet.

## Rulings

- D1 · 2027-01-01 · Connect prompts with `-->`. Make `{{input}}` optional for placement. → [ADR-0006](../docs/adr/0006-chain-steps-receive-the-preceding-answer-as-input.md)
- D2 · 2027-01-01 · An explicit local input wins, including blank. Keep mapping and visibility controls. Both previous-answer template names follow the resolved value. → ADR-0006
- D3 · 2027-01-01 · Leave bundled frameworks free of minimums and let authors choose their own section checks. → [ADR-0007](../docs/adr/0007-framework-authors-choose-section-minimums.md)

## Open Questions

How long does a new user take to set up the server and run a first chain without help? Observe an actual attempt before making a timing claim.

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

## Implementation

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

| #   | St                                                | File                                                  | Change                                                         | Verify                                                                                        |
| --- | ------------------------------------------------- | ----------------------------------------------------- | -------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| 3.4 | ✓ (verified 2027-01-01 · both transports)         | server/src/shared/utils/jsonUtils.ts                  | Resolve both previous-answer names through input               | Check local overrides, withheld answers, references and worker briefs                         |
| 3.5 | ✓ (verified 2027-01-01 · both transports and CLI) | server/src/engine/frameworks/phase-guards/criteria.ts | Restore optional section limits and retain guard-only versions | Hold four characters at a five-character minimum, accept five, then restore the earlier limit |

### Tier 4 · First-use observation

| #   | St                                                                                          | File                                         | Change                                       | ~Lines | Depends | Verify                                                              | Justification                                  |
| --- | ------------------------------------------------------------------------------------------- | -------------------------------------------- | -------------------------------------------- | ------ | ------- | ------------------------------------------------------------------- | ---------------------------------------------- |
| 4.1 | ☐ (as of 2027-01-01 · flips when a new participant has attempted setup and the first chain) | README.md, docs/concepts/chains-lifecycle.md | Record time, completion and any intervention | 0      | —       | A new user attempts setup and runs two prompts without mapping help | Separate measured usability from server checks |

Tier 4 gate — report actual elapsed time, whether the answer reached the announcement, and any help needed. A result over five minutes reopens the first point of friction. The checks above cannot satisfy this row.

## Acceptance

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
