---
title: a resource_manager write lands in the location the caller names, and a fork is announced before it happens
date: 2026-12-02
status: active
type: plan
tracking: none
tracking_reason: local-only
initiative_branch: feat/resource-write-location
worker_cap: 3
planner_session: cloudysky-muse
tags: [resources, mcp-tools, contracts, runtime]
---

# Resource write location

## Now (2026-12-02)

Goal: a caller of `resource_manager` chooses which listed location a create, update, copy or delete acts on; a write that would fork a resource served from a lower location says so before any file is written; a copy can be placed in, or removed from, any listed location.
Slice: nothing is built. The plan and its notes file are on `feat/resource-write-location`, cut from `origin/main` at `f89a57ced`.
Next decision: the owner's, four of them (Open Questions D1 to D4); Tier T1 does not depend on any of them and can start.
Constraint: a write that names no location and forks nothing lands where it lands today. The package's own folder is never a per-call target. No precedence changes.

## Intent

Sighted 2026-12-02. From a project that has a `.claude-prompts/` folder, `resource_manager update` on the bundled prompt `design_muse` copied the prompt into the project folder and edited the copy. The caller wanted the change for every project. The only earlier signal was `edit_copies_on_write: true` on an inspect; the fork itself was reported after the write.

Three things are missing:

1. No way to say where a write lands. The server picks one write location per resource type.
2. No notice before a fork. The copy is announced in the reply to the write that made it.
3. No way to act on a copy outside the write location. A project copy cannot be widened to the profile through the tool, and a copy in a second location cannot be removed.

This is the unbuilt half of an earlier ruling. R3j (owner, 2026-11-10, `plans/resource-locations-and-gate-examples-2026-11-05-implementation-notes.md`): "a created resource is written to the main profile, the first location in the list, unless the user specifies otherwise, and every write answers with a small message naming where the file landed." "Specifies otherwise" was built as the config key `paths.writeTarget` only, and a project folder outranks that key.

Non-goals: the order in which locations are read; syncing between machines; skills-sync; a redesign of version history; a move verb.

## Existing systems audit

| What                                                                                                                     | Where                                                                                                                                                                                                                                                                                                                               | State                                                                                                                          |
| ------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| The location list per resource type: `project`, `profile`, `listed`, `bundled`, highest precedence first                 | `server/src/runtime/paths.ts` `getResourceLocations` (line 731), kinds at line 70                                                                                                                                                                                                                                                   | one derivation, read by loaders, the indexer and the writers                                                                   |
| The write location: the project folder when `.claude-prompts/` exists, else `paths.writeTarget`, else the profile folder | `paths.ts` `resourceSubdirPath` (line 891)                                                                                                                                                                                                                                                                                          | per type, not per call                                                                                                         |
| A per-call root on the writers                                                                                           | `prompt/operations/file-operations.ts:345`, `gate-manager/services/gate-file-writer.ts:196`, `framework-manager/services/framework-file-writer.ts:98`                                                                                                                                                                               | exists; used only by a rebuilt rollback. The category writer has none                                                          |
| Copy before edit of a resource served from a lower location                                                              | `file-operations.ts:784`, `framework-file-writer.ts:597`                                                                                                                                                                                                                                                                            | prompts and frameworks copy the whole subtree; a gate is re-created from the loaded definition                                 |
| The fork notice                                                                                                          | `file-operations.ts:518-519`, `framework-file-writer.ts:497`                                                                                                                                                                                                                                                                        | printed after the write                                                                                                        |
| Delete                                                                                                                   | `file-operations.ts:993`                                                                                                                                                                                                                                                                                                            | searches the write location only; refuses a bundled-only prompt with a true reason; says when the bundled version serves again |
| Receipts and the `saved:` line                                                                                           | `prompt-lifecycle-processor.ts:985,1015`, `prompt-mutation-receipt-service.ts:90,126`, `prompt-discovery-processor.ts:440,451`, `gate-lifecycle-processor.ts:482,523,590,765`, `framework-lifecycle-processor.ts:423,463,580`, `framework-file-writer.ts:924`, `category-file-writer.ts:163`, `category-lifecycle-processor.ts:358` | each re-reads the default write location                                                                                       |
| The tool contract                                                                                                        | `server/tooling/contracts/resource-manager.json`, `resource-manager/core/parameter-ownership.ts`, `core/router.ts:144` (the refusal of `source_workspace` outside its actions)                                                                                                                                                      | a new parameter must be classified per type or the router refuses it                                                           |
| Watching and change tracking                                                                                             | `server/src/runtime/resource-change-tracking.ts:105-128`                                                                                                                                                                                                                                                                            | every non-bundled location is watched, so a write to the profile or a listed folder reloads                                    |
| Version history                                                                                                          | `server/src/modules/versioning/version-history-service.ts:243`                                                                                                                                                                                                                                                                      | a row is keyed by type and id inside a workspace; it carries no location                                                       |

## Design decisions

| Decision                                | Chosen                                                                                                                                                                     | Rejected                                                        | Why                                                                                                            |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| How a caller names the target           | `location`: `project`, `profile`, or the absolute path of a `paths.resources` entry, matched against the type's location list; anything else refused with the valid values | a free path; a `user`/`global` enum                             | a folder outside the list is written and never loaded                                                          |
| The package folder as a target          | refused per call, with the reason and the way out (Open Question D2)                                                                                                       | detecting a checkout by `.git` or `src/`                        | a marketplace install is a git clone with `src/`; `paths.writeTarget: "bundled"` is already refused at startup |
| A forking write that names no location  | refused before writing; the reply is the forecast and the exact call to send again (Open Question D1)                                                                      | a silent copy with a notice afterwards                          | only a stop before the write prevents the sighting                                                             |
| Placing a copy elsewhere                | a `copy` action: `location` is the destination, `from_location` is optional; refused when the destination holds the id                                                     | an `update` with no fields; a move verb                         | move is copy then delete, two calls that each verify                                                           |
| Removing a copy                         | `delete` with `location`; the reply names what serves afterwards                                                                                                           | a revert verb                                                   | delete already reports that the bundled version serves again                                                   |
| A write that a higher location outranks | succeeds; the reply says it is not served in this project and names the path that outranks it                                                                              | refuse                                                          | updating the profile copy for other projects is the legitimate case                                            |
| Where the result is reported            | inspect gains `locations[]` and `write_forecast`; preview and every write reply lead with the forecast; `saved:` and receipts name the call's folder                       | a separate `locations` action                                   | inspect is where a caller looks first                                                                          |
| Where the decision lives                | one pure module, called once per call by each type's processor; the result goes to the writer's `root` option                                                              | a resolution inside each processor or inside the config manager | four types and four actions must give one answer; the processors are 800 to 1200 lines                         |

### Interfaces

```ts
// server/src/shared/utils/resource-write-location.ts
export type ResourceLocationKind = 'project' | 'profile' | 'listed' | 'bundled';
export interface ResourceLocationView {
  kind: ResourceLocationKind;
  path: string; // <location>/<type>
  source: string; // the setting or convention that listed it
  defaultWrite: boolean;
  holdsResource: boolean; // this id has files here
}
export type WriteLocationChoice =
  | { ok: true; root: string; kind: ResourceLocationKind; named: boolean }
  | { ok: false; refusal: string };
export function chooseWriteLocation(
  locations: readonly ResourceLocationView[],
  requested: string | undefined
): WriteLocationChoice;
export interface WriteForecast {
  root: string;
  forksFrom: string | null; // lower location holding the id, when the target does not
  outranks: string[]; // lower locations whose copy this write hides
  outrankedBy: string | null; // higher location holding the id: the write is not served here
}
export function forecastWrite(locations: readonly ResourceLocationView[], root: string): WriteForecast;
export function describeForecast(forecast: WriteForecast, id: string): string;

// server/src/infra/config/index.ts: ResourcePathSource gains
getResourceLocations(resourceType: string): {
  locations: Array<{ path: string; kind: ResourceLocationKind; source: string }>;
  writeRoot: string;
};

// server/src/mcp/tools/resource-manager/shared/call-location.ts
export function resolveCallLocation(input: {
  configManager: ConfigManager;
  typeDir: 'prompts' | 'gates' | 'frameworks';
  id: string;
  requested: string | undefined;
  holds: (root: string, id: string) => boolean;
}): { ok: true; root: string; forecast: WriteForecast; locations: ResourceLocationView[] } | { ok: false; refusal: string };
```

Contract additions in `server/tooling/contracts/resource-manager.json`: parameters `location` and `from_location`, command `common:copy`. Inspect returns `locations[]` and `write_forecast`.

## Consequence tracing

| New thing                   | Reads it                                                            | Writes it                | Decides on it                          | Shows it                                      |
| --------------------------- | ------------------------------------------------------------------- | ------------------------ | -------------------------------------- | --------------------------------------------- |
| `location`                  | the router, the four lifecycle processors                           | the caller               | `chooseWriteLocation`                  | the reply's first line, `saved:`, the receipt |
| `write_forecast`            | the caller, the D1 refusal                                          | `forecastWrite`          | each processor, before the writer runs | inspect, preview, every write reply           |
| `copy`                      | the router, the four handlers                                       | the caller               | `copy-resource.ts`                     | its receipt and `saved:` line                 |
| a copy in a second location | the loaders (already), the version history (same id, same sequence) | `copy`, a named `update` | precedence, unchanged                  | inspect `locations[].holdsResource`           |

A version row has no location, so two locations' edits of one id share one sequence inside a workspace. Rows 2.2 to 2.4 put the location in the version description; the store is not changed.

## Tier T1: the decision exists and is reachable; no reply changes

| #   | St                                                                                                                   | File                                                                                                                         | Change                                                                                                                                                                                                                                  | Depends  | Verify                                                                 |
| --- | -------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | ---------------------------------------------------------------------- |
| 1.1 | ☐ (as of 2026-12-02 · flips when the unit test passes and fails on a planted reversed precedence)                    | `server/src/shared/utils/resource-write-location.ts` (new), `server/tests/unit/shared/resource-write-location.test.ts` (new) | `chooseWriteLocation`, `forecastWrite`, `describeForecast`; cases: default, project, profile, listed path, bundled refused, unlisted path refused, a kind the list lacks refused, fork from a lower location, outranked by a higher one | none     | `npm run test:match -- resource-write-location`                        |
| 1.2 | ☐ (as of 2026-12-02 · flips when typecheck passes and the config unit test reads the list through the port)          | `server/src/infra/config/index.ts`, `server/src/shared/types/config-manager.ts`                                              | `ResourcePathSource.getResourceLocations`; the config manager forwards it and answers an empty list with no path source                                                                                                                 | none     | `npm run typecheck`; `npm run test:match -- resource-locations-config` |
| 1.3 | ☐ (as of 2026-12-02 · flips when its unit test resolves a location and a forecast for each type on a temporary tree) | `server/src/mcp/tools/resource-manager/shared/call-location.ts` (new) and its unit test (new)                                | `resolveCallLocation`: probe each location with the type's own `holds`, choose, forecast                                                                                                                                                | 1.1, 1.2 | `npm run test:match -- call-location`                                  |

Tier gate: `cd server && npm run typecheck && npm run lint:ratchet && npm run test:unit`

## Tier T2: a create or update lands where the caller names, and says what that did

| #   | St                                                                                                                                                                     | File                                                                                                                                                                                                             | Change                                                                                                                                                                                                                                                                       | Depends  | Verify                                                                                                                                     |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| 2.1 | ☐ (as of 2026-12-02 · flips when the contract regenerates clean and the router refuses `location` on an action outside its set)                                        | `server/tooling/contracts/resource-manager.json`, the generated schema, `resource-manager/core/router.ts`, `core/parameter-ownership.ts`, `core/types.ts`, `server/tests/snapshots/mcp-input-schemas.json`       | parameter `location` on create, update, copy, delete and preview for all four types, refused elsewhere the way `source_workspace` is; passed through to the four handlers                                                                                                    | none     | `npm run generate:contracts && npm run validate:contracts && npm run validate:tool-parameter-reads && npm run validate:tool-schemas`       |
| 2.2 | ☐ (as of 2026-12-02 · flips when an integration test writes a prompt to the profile from a project tree and the reply's first line and `saved:` name the profile path) | `prompt-lifecycle-processor.ts`, `prompt-mutation-receipt-service.ts`, `operations/file-operations.ts` (call sites only), `server/tests/integration/mcp-tools/resource-write-location.integration.test.ts` (new) | create and update resolve the call's location once and pass it to the writer, the receipt and `saved:`; the reply leads with the forecast; the version description names a named location; the after-write fork notice is deleted; a fork with no location follows ruling D1 | 2.1      | `npm run test:integration -- resource-write-location`; `npm run validate:mutation-atomicity`; `npm run validate:resource-path-containment` |
| 2.3 | ☐ (as of 2026-12-02 · flips when the gate cases of the same file pass)                                                                                                 | `gate-manager/services/gate-lifecycle-processor.ts`, `gate-file-writer.ts`                                                                                                                                       | the same wiring for gates; the forecast says "re-created" where prompts say "copied"                                                                                                                                                                                         | 2.1, 2.2 | `npm run test:integration -- resource-write-location`                                                                                      |
| 2.4 | ☐ (as of 2026-12-02 · flips when the framework cases pass)                                                                                                             | `framework-manager/services/framework-lifecycle-processor.ts`, `framework-file-writer.ts`                                                                                                                        | the same wiring; the after-write copy notice is replaced by the forecast                                                                                                                                                                                                     | 2.1, 2.2 | `npm run test:integration -- resource-write-location`                                                                                      |
| 2.5 | ☐ (as of 2026-12-02 · flips when the category cases pass)                                                                                                              | `category-manager/services/category-file-writer.ts`, `category-lifecycle-processor.ts`                                                                                                                           | the writer gains a `root` option; the processor resolves and passes it                                                                                                                                                                                                       | 2.1, 2.2 | `npm run test:integration -- resource-write-location`                                                                                      |

Tier gate: `cd server && npm run typecheck && npm run lint:ratchet && npm run test:unit && npm run test:integration`

## Tier T3: a fork is visible before a write; a copy can be placed or removed

| #   | St                                                                                                                                      | File                                                                                                                            | Change                                                                                                                                                 | Depends | Verify                                                                                                                                              |
| --- | --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| 3.1 | ☐ (as of 2026-12-02 · flips when inspect on a bundle-served prompt from a project tree returns the list and a forecast naming the fork) | `prompt-discovery-processor.ts` and the gate, framework and category discovery processors                                       | inspect returns `locations[]` and `write_forecast`; `edit_copies_on_write` follows ruling D4                                                           | none    | integration cases; `npm run validate:serving-claims`                                                                                                |
| 3.2 | ☐ (as of 2026-12-02 · flips when a preview of an update that would fork prints the forecast and writes nothing)                         | the prompt preview path, `shared/preview-action.ts`                                                                             | preview update and preview delete lead with the forecast for the named or default location                                                             | 3.1     | `npm run validate:preview-vocabulary`; an integration case                                                                                          |
| 3.3 | ☐ (as of 2026-12-02 · flips when copy places a prompt with its whole subtree in the profile and refuses a second copy)                  | `resource-manager/shared/copy-resource.ts` (new), the contract (`common:copy`, `from_location`), the router, the prompt handler | the `copy` action: whole-subtree copy inside a transaction, refusal when the destination holds the id, a version row, a reload, a receipt and `saved:` | 3.1     | `npm run generate:contracts`; integration cases, including a `tools/` subtree byte-equal after the copy; `npm run validate:documented-tool-actions` |
| 3.4 | ☐ (as of 2026-12-02 · flips when copy passes for gate, framework and category)                                                          | the gate, framework and category handlers                                                                                       | `copy` for the three remaining types through `copy-resource.ts`                                                                                        | 3.3     | integration cases                                                                                                                                   |
| 3.5 | ☐ (as of 2026-12-02 · flips when delete with a location removes only that copy and the reply names what serves next)                    | `file-operations.ts` `deletePromptImplementation`, the gate, framework and category delete paths                                | `delete` with `location` for four types; the bundled folder is still refused; the reply names the path now served, or says nothing serves              | 3.1     | integration cases, including a planted copy in a second location that must survive                                                                  |

Tier gate: `cd server && npm run typecheck && npm run lint:ratchet && npm run test:unit && npm run test:integration && npm run validate:tool-schemas`

## Tier T4: documented, proven end to end, driven live

| #   | St                                                                                                                                                 | File                                                                                                                                                        | Change                                                                                                                                                                                                  | Depends       | Verify                                                                                                       |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- | ------------------------------------------------------------------------------------------------------------ |
| 4.1 | ☐ (as of 2026-12-02 · flips when the docs checks pass)                                                                                             | `docs/reference/mcp-tools.md`, `docs/guides/custom-resources.md`, `docs/reference/configuration.md`, `docs/tutorials/build-first-prompt.md`, `CHANGELOG.md` | the parameter, the forecast, copy, delete with a location, the recipes for widening a project copy and dropping one, the maintainer path from ruling D2                                                 | none          | `npm run validate:documented-tool-actions && npm run validate:documented-options && npm run validate:format` |
| 4.2 | ☐ (as of 2026-12-02 · flips when the file passes against `dist` and fails with the ruling-D1 behaviour disabled)                                   | `server/tests/e2e/resource-copy-on-write.e2e.test.ts`                                                                                                       | real-server cases: a fork with no location answers before writing; a profile write; the outranked notice; copy then delete widens a copy; the bundled folder refused; the subtree byte-equal after copy | none          | `npm run build && npm run test:e2e -- resource-copy-on-write`                                                |
| 4.3 | ☐ (as of 2026-12-02 · flips when a config listing a checkout's resources folder is shown to load and take a named write, or its refusal is quoted) | a probe, then the docs or `server/src/infra/config/resource-location-settings.ts` per ruling D2                                                             | prove the maintainer path the docs describe                                                                                                                                                             | none          | a temporary config and a real server start                                                                   |
| 4.4 | ☐ (as of 2026-12-02 · flips when the drive's transcript shows the success signal)                                                                  | no source                                                                                                                                                   | build; start the server on STDIO from a temporary project with `.claude-prompts/`; run the sighting's call, the named-location call, copy and delete; record the replies and the resulting trees        | 4.1, 4.2, 4.3 | `npm run build`, the drive, `npm run validate:all`                                                           |

Tier gate: `cd server && npm run validate:all`

## Dispatch

| Row           | Worker tier | Effort | Failure shape                                              | Branch          |
| ------------- | ----------- | ------ | ---------------------------------------------------------- | --------------- |
| 1.1           | opus        | high   | wrong approach: what the forecast means                    | own branch      |
| 1.2           | sonnet      | medium | wrong output                                               | own branch      |
| 1.3           | sonnet      | high   | wrong output: the probe per type                           | own branch      |
| 2.1           | opus        | high   | wrong approach: the contract and where the refusal stands  | own branch      |
| 2.2           | opus        | high   | wrong approach: the pattern row, two files over 1000 lines | own branch      |
| 2.3, 2.4, 2.5 | sonnet      | medium | wrong output: copies of 2.2                                | own branch each |
| 3.1           | sonnet      | high   | wrong output: four processors                              | own branch      |
| 3.2           | sonnet      | medium | wrong output                                               | own branch      |
| 3.3           | opus        | high   | wrong approach: a new action that copies files             | own branch      |
| 3.4           | sonnet      | medium | wrong output: copies of 3.3                                | own branch      |
| 3.5           | opus        | high   | wrong output with data loss: deletes in user folders       | own branch      |
| 4.1           | sonnet      | medium | wrong output                                               | own branch      |
| 4.2           | opus        | high   | wrong approach: a test that cannot fail                    | own branch      |
| 4.3           | sonnet      | low    | wrong lookup                                               | own branch      |
| 4.4           | opus        | high   | wrong approach: the live drive                             | own branch      |

One pull request per tier, each cut from `main` after the previous merges. T1 is not breaking. T2 is breaking if D1 takes its default; T3 is breaking if D4 takes its default.

## Completion criteria

| #   | Criterion                                                                                       | Validation                                                              |
| --- | ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| 1   | From a project folder, the sighting's call answers with the forecast before any file is written | row 4.2's first case; row 4.4's transcript                              |
| 2   | A named location is where the files land, and the reply, `saved:` and the receipt name it       | `resource-write-location.integration.test.ts`, four types               |
| 3   | A parameter no type ignores                                                                     | `npm run validate:tool-parameter-reads`                                 |
| 4   | A project copy can be widened to the profile and dropped                                        | row 4.2's copy-then-delete case                                         |
| 5   | The package folder is not written by any call                                                   | the bundled refusal cases; `npm run validate:resource-path-containment` |
| 6   | No reply changes for a call that names no location and forks nothing                            | the existing saved-line and copy-on-write suites, unchanged             |
| 7   | The three files over 1000 lines grow by call sites only                                         | `git diff --stat` per row against the row's stated edits                |

## Sources

- Owner, 2026-12-02: the write-location oversight is to be fixed so the tool "can be used appropriately through all areas for any user that may install our server".
- R3j, `plans/resource-locations-and-gate-examples-2026-11-05-implementation-notes.md`: written to the profile "unless the user specifies otherwise".
- `docs/reference/configuration.md` §`paths.writeTarget`: the package's own resources are never written.
- `docs/guides/mcp-contract-maintenance.md` §Modification Workflow.

## Open Questions

| Id  | Status | Precedes | Question                                                                                  | Default                                                                                  | Alternative                                                                                   |
| --- | ------ | -------- | ----------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| D1  | OPEN   | T2       | An update that names no `location` and would fork a resource served from a lower location | refuse before writing; reply with the forecast and the exact call to send again          | write as today and lead the reply with the forecast                                           |
| D2  | OPEN   | T2       | The package's own folder as a write target                                                | never per call; a maintainer lists the checkout in `paths.resources` and names that path | a config key marks the package folder writable, after which `location: "bundled"` is accepted |
| D3  | OPEN   | T2       | `location: "project"` when `.claude-prompts/` does not exist                              | create it, and say in the reply that it is now this project's default write location     | refuse and tell the caller to create the folder                                               |
| D4  | OPEN   | T3       | The inspect field `edit_copies_on_write` once `write_forecast` exists                     | remove it in the same slice and record it in the retirement ledger                       | keep it one release as a derived field                                                        |

## Risks

| Risk                                                                    | Impact                                                      | Mitigation                                                                                                                                                    | Rollback                                         |
| ----------------------------------------------------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| A wrong root reaches a delete or a copy                                 | files removed or overwritten in the wrong folder            | the root comes only from `chooseWriteLocation`, which answers a listed path or a refusal; `validate:resource-path-containment`; row 3.5's planted second copy | revert the tier's pull request                   |
| A receipt or `saved:` reader still reports the default location         | the reply names a folder the write did not touch            | the twelve readers are enumerated in the audit; the integration file asserts reply against disk for four types                                                | fix forward; the write itself is correct         |
| The D1 refusal breaks an automated caller                               | a script that relied on the silent copy stops               | the refusal carries the exact call; the changelog entry; it ships in a major                                                                                  | ruling D1's alternative is one branch in row 2.2 |
| A second session's uncommitted edits on `main` touch `runtime/paths.ts` | a merge conflict                                            | no row edits `paths.ts`; rows cut from `origin/main`                                                                                                          | none needed                                      |
| History of one id mixes two locations                                   | a rollback restores into a folder the reader did not expect | the version description names the location; the rebuilt rollback already carries its root                                                                     | none needed                                      |
