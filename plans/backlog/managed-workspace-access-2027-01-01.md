---
title: Decide when a shared server needs managed workspace access
date: 2027-01-01
tags: [identity, authorization, deployment]
type: implementation
status: backlog
tracking: none
tracking_reason: local-only
---

# Managed workspace access

## Now (2027-01-01)

No implementation has started. Begin with row 1.1 and a real deployment where two callers need different rights.
Decide whether operating-system isolation and an authenticated gateway already meet that need.
If they do, document the deployment and close the remaining rows with the reason.
Keep local setup free of accounts, policy files and new flags (D1).

## Rulings

- D1 · 2027-01-01 · Keep managed access separate from the workspace history change. A local user can run a chain without configuring an organization.
- D2 · 2027-01-01 · Treat a workspace ID as a state selector and an organization ID as attribution. Neither proves who is calling.

## First decision

Ask the operator for one action a worker must be able to perform and one that must be refused on the same server.
For example, a worker might run an approved prompt while only a maintainer may change its gate or inspect another team's history.
Use the same request as both callers. Record who controls the service account, launch command, config, resource directories and database.
If the worker can replace the server or write those files directly, establish separate operating-system permissions first.
Hiding a setting from a JSON or YAML reader cannot protect the files.

Compare separate processes and storage per trust group with a shared process behind a gateway.
Only pursue server-side authorization if a required distinction cannot be enforced by the chosen deployment alone.
Record the example, decision and rejected alternatives before adding a public setting or dependency.

## Existing systems and consequences

Start with the [scope guide](../../docs/guides/identity-scope.md), [configuration reference](../../docs/reference/configuration.md)
and the [earlier security review's exclusions](../security-review-2026-08-24.md#non-goals).
Recheck these owners on the implementation branch.

| Current owner under `server/src/`                                            | What it does                                                                   | What a managed deployment must decide                                                                                                                                               |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `runtime/cli.ts`, `runtime/context.ts`, `infra/config/index.ts`              | Combine operator and project settings.                                         | Determine who can require enforcement before reading user settings. Keep operator policy and credentials outside user-controlled files, flags, config history and MCP config reads. |
| `shared/utils/request-identity-resolver.ts`, `runtime/serving-unit-scope.ts` | Select workspace and attribution for tools and other requests.                 | Bind a verified caller to permitted workspaces before lookup. Keep delegation profiles independent of authority.                                                                    |
| `mcp/http/api-security.ts`                                                   | Checks credentials on selected REST routes.                                    | Specify who authenticates MCP clients and how the service receives trusted identity on each transport. Preserve existing REST checks.                                               |
| `mcp/tools/`, prompt and resource discovery                                  | Expose content, run prompts, read history and change resources or preferences. | Cover listing, reading, execution, cross-workspace history, run claims, persisted toggles and writes. A shared file change affects every workspace using it.                        |
| `cli-shared/`, hooks and script runners                                      | Access local files, state or executable resources.                             | Separate direct filesystem access from server decisions. Define which account runs scripts and which files it can reach.                                                            |

## Open Questions

1. Which deployment needs this first? If only HTTP is managed, how does the operator prevent direct STDIO or CLI access to the same data?
2. Who establishes caller identity and assigns rights? Which operator-owned source supplies policy, how is it updated, and how quickly must revocation affect a running chain?
3. Which actions are allowed on which resources? Can users see shared prompts, version history or config values? Which gates must remain mandatory?
4. What may an operator audit, who can read those records, and what must stay out of responses and logs?

## Implementation

Rows after 1.1 are conditional. Assign concrete files and estimates after choosing the deployment.

| #   | St                                                                                      | Work                                                                                                                        | Depends | Verify                                                                                                                                           |
| --- | --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1.1 | ☐ (as of 2027-01-01 · flips when the operator records the deployment decision)          | Capture the two-caller example, trust boundaries and a build or deployment-only decision.                                   | —       | Draw the paths to every shared file and listener. Name the control protecting each.                                                              |
| 1.2 | ☐ (as of 2027-01-01 · flips when the access matrix is approved)                         | Resolve the open questions. Specify the issuer, policy owner, caller, workspace, action and resource for each decision.     | 1.1     | Each entry point has a permitted case and a refusal, including missing identity and policy.                                                      |
| 2.1 | ☐ (as of 2027-01-01 · flips when operator control survives restart and reload tests)    | Establish the trusted launch boundary and policy lifecycle.                                                                 | 1.2     | User config, flags and request metadata cannot enable rights or turn off required enforcement. Missing or invalid policy refuses managed access. |
| 2.2 | ☐ (as of 2027-01-01 · flips when the two-caller tests pass on each supported transport) | Apply a shared authorization decision before content lookup, execution or mutation. Preserve existing run ownership checks. | 2.1     | Run the matrix through discovery, tools, hooks and REST. Verify denied calls leave no file or state changes.                                     |
| 3.1 | ☐ (as of 2027-01-01 · flips when deployment and recovery are demonstrated)              | Document setup, revocation, diagnosis and recovery.                                                                         | 2.2     | Demonstrate operator recovery and confirm a fresh local chain needs no new settings.                                                             |

## Validation and recovery

Use disposable storage, two test identities, two workspaces and a shared resource. Exercise a fresh STDIO connection and separate Streamable HTTP requests.
Confirm an allowed action succeeds before testing a refusal. Change only the organization label and confirm rights remain unchanged.
Verify that `source_workspace`, delegated execution and settings persisted by tools follow the same decision as direct requests.
Inspect config list, get, history, errors and logs for test-only secret markers.
Include a control that fails if the authorization decision is removed.

On a failed managed startup or invalid policy update, refuse managed requests and give the operator a diagnostic.
Reapply a known valid policy through the operator-controlled channel and repeat the allow and deny checks.
Recovery must never silently fall back to an unrestricted local launch.
