---
number: 0006
title: "Chain steps receive the preceding answer as input"
status: accepted
date: 2027-01-01
initiative: automatic-chain-input
supersedes:
superseded_by:
---

# ADR 0006: Chain steps receive the preceding answer as input

## Context

Connecting two prompts with `-->` used to pass the answer into the template context but leave
it out of an ordinary task unless the template asked for it. A client with the conversation
could mask that omission. A delegated worker already received the answer in its brief.

## Decision

Give each later step the previous unskipped step’s saved answer as `input`. An explicit value
on that step, even a blank, replaces it. A mapping to `input` chooses its source. A prompt
default does not override an answer. A pending or withheld answer yields a notice instead
of silently substituting another step’s work.

Use `{{input}}` for placement. Otherwise attach the answer to the task or supply it in the
worker’s history. The same rule applies when quoting the task for review. The template
aliases `{{previous_step_output}}` and `{{previous_message}}` follow the resolved input.
The visibility key and mapping source named `previous_step_output` retain their meanings.

## Alternatives considered

Requiring a primary argument or a mapping on every step makes authors redesign standalone
prompts before connecting them. Inferring a destination from the first argument can overwrite
unrelated settings such as a topic or language.

## Consequences

A prompt can now receive text it previously omitted. Check existing chains for steps that
should work independently. A local override changes input, while visibility controls which
prior answers a worker can see. Use `{{original_args.input}}` for the initial request and
`{{topic}}` for a named argument previously read as `{{input.topic}}`.

## Validation

From `server/`, build and run `npm run test:match -- 'automatic-chain-input|visibility-policy|chain-operator-executor'`.
The transport tests count copies and compare a missing input with an explicit blank.

## References

- [What a step can read](../reference/chain-runs.md#what-a-step-can-read)
- [Migration examples](../reference/chain-schema.md#chains-written-before-automatic-input)
