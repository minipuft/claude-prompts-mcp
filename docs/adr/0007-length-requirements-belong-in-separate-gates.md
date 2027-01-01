---
number: 0007
title: "Length requirements belong in separate gates"
status: accepted
date: 2027-01-01
initiative: automatic-chain-input
supersedes:
superseded_by:
---

# ADR 0007: Length requirements belong in separate gates

## Context

A short answer can satisfy a framework. Some teams need a minimum for specific prompts.
Refusing an entire framework because an older phase file mentions a minimum prevents the
other checks from running.

## Decision

Frameworks have no minimum length setting. The phase loader treats an old minimum like
any undeclared field and leaves the supported guards in effect. The authoring tool keeps
its normal strict checks for unknown keys.

Authors who need a minimum can attach a gate scoped to a framework and prompt category.
The gate can run an allowed script against the submitted answer.

## Alternatives considered

Adding a phase guard would make a team-specific length policy part of the framework
contract. A separate gate lets authors choose what to count and where to enforce it.

## Consequences

Older files load without enforcing a minimum. Teams that depend on a length check need to
configure a gate. No script runs by default.

## Validation

In `server/`, run `npm run build` and `npm run test:match -- 'refused-framework|gate-shipped-script-source-root'`.
Check that a short section passes without a gate and a scoped script holds only answers in scope.

## References

- [Check answer length for one framework](../guides/gates.md#check-answer-length-for-one-framework)
