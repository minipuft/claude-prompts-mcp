---
number: 0007
title: "Framework authors choose section minimums"
status: accepted
date: 2027-01-01
initiative: automatic-chain-input
supersedes:
superseded_by:
---

# ADR 0007: Framework authors choose section minimums

## Context

Removing section minimums from bundled frameworks also caused the loader, creation tool and
rollback checks to refuse custom frameworks that supplied a minimum. A valid personal choice
could keep a framework from loading.

## Decision

Ship frameworks without minimums. Accept an optional positive integer `guards.min_length`
on a section with a heading. Show the limit before grading and use the existing phase guard
mode to determine whether a short section holds the step. Refuse a minimum above the maximum.

For a whole-answer check, authors can attach a gate scoped to the framework and run a
permitted script against the submitted answer. This preserves the operator’s command allowlist.

## Alternatives considered

A universal minimum would penalize concise answers. Accepting a field without evaluating
it would tell authors a rule was active when it had no effect.

## Consequences

A guard-only edit can change the phases file while leaving the framework entry unchanged.
Version history must record those file changes and restores. Saving or restoring the same
bytes again must leave the version number alone.

## Validation

From `server/`, build and run `npm run test:match -- 'refused-framework|gate-shipped-script-source-root|declared-sections'`.
Check the boundary, a correction, gate scope, and repeated saves and restores.

## References

- [Section limits and custom checks](../guides/phase-guards.md#choose-what-to-count)
