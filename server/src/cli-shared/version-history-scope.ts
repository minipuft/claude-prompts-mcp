// @lifecycle canonical - Which workspace this CLI process reads and writes history under.
/**
 * Workspace resolution for `cpm`'s `version_history` access.
 *
 * Kept in its own module deliberately. This is the one region where the CLI and the server can
 * legitimately disagree — the server resolves a workspace the CLI cannot always derive — so the
 * guess, its precedence, and the read-back that corrects it belong together and nowhere else. Every
 * other module here takes the workspace id as a parameter rather than resolving one.
 *
 * `workspace_id` is the column that isolates a history. `tenant_id` names the row's owner, which
 * the CLI always resolves to `resolveTenantId()`'s default — it has no authentication and no
 * organization flag — and which no read filters on.
 *
 * Split out of `version-history.ts` when that file crossed the 1000-line gate; a pure move, with
 * both functions' doc comments carried across unchanged.
 */

import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';

import type { HistoryScope } from './object-store.js';
import type { HistoryRowRequest } from './version-history-types.js';
import type { DatabaseSync } from 'node:sqlite';

import { configFileFormat, parseConfigText } from '#shared/utils/config-file-format.js';
import { selectLaunchConfigFile } from '#shared/utils/config-file-selection.js';
import { deriveProjectScopeId } from '#shared/utils/project-scope.js';
import { resolveContinuityScopeId, resolveTenantId } from '#shared/utils/request-identity-scope.js';

/**
 * What a v38 upgrade-carried workspace id starts with (`durable-migrations.ts`, owner ruling Q5).
 *
 * Those rows are readable only when a caller names the workspace (`source_workspace` on the
 * server); the correction below never selects one, because nothing on this machine can say which
 * project a basename-era id named.
 */
const LEGACY_WORKSPACE_PREFIX = 'legacy:';

/**
 * The scope a `cpm` write binds: the resolved workspace, and the owner this process writes as.
 */
export function cliHistoryScope(workspaceId: string): HistoryScope {
  return { workspaceId, tenantId: resolveTenantId() };
}

/**
 * Guess the workspace this process would write `version_history` under, absent other evidence.
 *
 * Ends in the same `resolveContinuityScopeId(scope)` call `VersionHistoryService` makes on the
 * server, but cannot mirror its INPUT: the server's `scope` there
 * comes from `identity.launchDefaults`, resolved at ITS launch from `--workspace-id`, its
 * config file, or its own `CLAUDE_PROJECT_DIR`/cwd (`applyRuntimeIdentityOverrides`,
 * `runtime/context.ts`) — none of which this process can observe. What it CAN observe: the
 * same `identity.launchDefaults.workspaceId` if the config file the server would read sets it
 * explicitly (`readConfiguredWorkspaceId`, matching rung 2 of the server's precedence), and its
 * own `CLAUDE_PROJECT_DIR`/cwd, which matches the server's only when both processes share an
 * environment (e.g. launched from the same shell/session) or happen to share a cwd.
 *
 * **This is a guess, not the answer, and `runSqlite` does not trust it blindly.** A `--workspace-id`
 * flag, or a server that derived its scope from a launch cwd this process never shares (the
 * common shape for a background daemon: one fixed install path serving many per-project
 * workspaces), both produce a guess that disagrees with the server's actual resolution. Rather
 * than let a wrong guess silently report "no history" or diverge a rollback onto a new workspace,
 * `resolveEffectiveWorkspaceId` (below) corrects it against `workspace_id` values already
 * recorded in this db — the server's resolution is the source of truth, and an existing row
 * already names it. What remains unclosed: a resource with NO history yet, first written by the
 * CLI itself under a guess the server would not have made — there is no prior row to correct
 * against, and closing that needs the server to persist its resolved scope somewhere this
 * process can read before any write happens, which is out of scope here.
 */
export function guessWorkspaceId(dbPath: string): string {
  const configured = readConfiguredWorkspaceId(dbPath);
  const derived = deriveProjectScopeId()?.value;
  return resolveContinuityScopeId({ workspaceId: configured ?? derived });
}

/**
 * Read `identity.launchDefaults.workspaceId` from the config file the server would read from this
 * environment: `MCP_CONFIG_PATH`, then the project's `.claude-prompts/` config, then the one
 * beside runtime-state (`selectLaunchConfigFile`, owner ruling R1).
 *
 * Either config name counts, in the same precedence the server reads them, and the text parses in
 * whichever dialect its extension declares — a workspace id commented around in a `config.jsonc`
 * would otherwise read as absent and silently scope this process's history to `'default'`. A
 * project config that sets the id outranks the workspace's, as it does on the server; reading only
 * the workspace's would scope history to an id the running server never uses.
 */
function readConfiguredWorkspaceId(dbPath: string): string | undefined {
  const configPath = selectLaunchConfigFile(dirname(dirname(dbPath)))?.path;
  try {
    if (configPath === undefined) {
      return undefined;
    }
    const parsed: unknown = parseConfigText(
      readFileSync(configPath, 'utf8'),
      configFileFormat(configPath)
    );
    const workspaceId = (
      parsed as { identity?: { launchDefaults?: { workspaceId?: unknown } } } | null
    )?.identity?.launchDefaults?.workspaceId;
    return typeof workspaceId === 'string' && workspaceId.trim() !== ''
      ? workspaceId.trim()
      : undefined;
  } catch {
    // A malformed config is the server's problem to report, not the CLI's to crash on.
    return undefined;
  }
}

/**
 * Correct `guessWorkspaceId`'s guess against what this db actually holds for this resource.
 *
 * `guessWorkspaceId` derives a scope independently of the server — it cannot see the server's own
 * launch cwd, only `CLAUDE_PROJECT_DIR` (if the CLI process happens to share it) and a configured
 * `identity.launchDefaults.workspaceId`. Neither rung fires for a server that derived its scope
 * from its own launch cwd with nothing configured — a background-daemon deployment where
 * `MCP_WORKSPACE` names a per-project directory but the server binary itself always launches from
 * one fixed install path. In that shape the CLI's guess and the server's resolution are two
 * independent answers to the same question and agree only by accident (measured: `cpm rollback -w
 * <workspace>` from an unrelated cwd reports `Version 1 not found` against history that exists).
 *
 * The correction is not a second guess: `workspace_id` on an existing `version_history` row is not
 * derived, it is what the writer — the server — actually used, so reading it is consulting the
 * SSOT directly instead of re-predicting it. Applied only when unambiguous (the guessed workspace
 * has no rows for this exact resource, and exactly one OTHER workspace does): a shared `state.db` can
 * legitimately hold the same `resource_type`/`resource_id` under two unrelated projects. Two real
 * candidates is reported as `ambiguousCandidateCount`, not silently resolved — picking one would
 * serve the wrong project's history, and returning the guess unlabeled would read exactly like a
 * genuinely empty history, which is the same "nothing found" symptom this fix exists to remove.
 * Zero candidates (nobody, anywhere, has ever recorded this resource) is not ambiguous — there is
 * nothing to be ambiguous BETWEEN — so it returns the guess unlabeled too, and the caller reports
 * an ordinary empty result.
 *
 * `dispatch` calls this for every action whose SQL can only act on rows that already exist —
 * `load_history`, `get_version`, `compare_versions` and `delete_history` (a wrong guess must not leave the server's
 * rows behind as an undeletable orphan — `cpm delete` has the identical shape as `cpm rollback`:
 * both are reached only from `cli/src/commands/*.ts`, never from the server, which always writes
 * through `VersionHistoryService`'s own `this.scope`, not this guess). `save_version` and
 * `record_edit_result` deliberately do NOT go through this: they can legitimately be the
 * first-ever write for a genuinely different, correctly-resolved workspace that happens to share a
 * `resource_type`/`resource_id` with another workspace's resource — "correcting" that write would
 * silently merge two unrelated projects' histories. Measured while writing this fix's own test:
 * an unmodified `saveVersion` under a second real workspace was redirected into the first
 * workspace's existing history instead of starting its own. `rename_history` is left on the uncorrected guess
 * too, but for a different reason: its write path is being edited concurrently elsewhere in this
 * file (row renumbering); correcting it is the same shape and belongs with that change, not this
 * one — tracked as an open gap, not a decision that it should stay uncorrected.
 *
 * `rollbackVersion` calls it directly rather than through `dispatch`, for the same reason and with
 * the same care: it resolves the workspace ONCE, reads its target under it, and hands that same
 * value to both rows of the checkpointed write, so the two halves of one rollback never split
 * across workspaces.
 *
 * **`legacy:` workspaces are never a candidate** (owner ruling Q5). The v38 upgrade keeps every
 * basename-era row under `legacy:<name>` and adopts none of them; correcting onto one would read a
 * pre-upgrade history as this workspace's own, and a rollback would then write its rows there.
 *
 * Only `load_history` currently inspects `ambiguousCandidateCount` and refuses loudly on it
 * (`dispatch`'s other four callers read `.workspaceId` alone) — see that case for why an
 * ambiguous result must not collapse into the same "nothing found" shape a genuinely empty
 * history produces.
 */
export function resolveEffectiveWorkspaceId(
  db: DatabaseSync,
  guessedWorkspaceId: string,
  request: HistoryRowRequest
): { workspaceId: string; ambiguousCandidateCount?: number } {
  // A config row is REFUSED here rather than corrected, and the refusal is the point (P4.109).
  //
  // This correction rests on one premise: that `resource_type` + `resource_id` name ONE resource,
  // so a row carrying them under another workspace is the same resource seen from another scope. That
  // premise is false for config, and only for config — every workspace's config file is keyed
  // `('config','config')`, so "exactly one other workspace holds rows for this resource" reads as a
  // correction when it is in fact ANOTHER PROJECT'S CONFIG HISTORY. Correcting onto it would list,
  // and then roll back to, a file the operator has never seen.
  //
  // Nothing has to correct a config workspace anyway: `configWorkspaceId(configPath)` is exact,
  // derived from the file both processes name rather than guessed from a cwd either happened to
  // have. So a config request arriving here means a new reader resolved it the generic way, and the
  // loud failure belongs at that cause rather than one layer out as a wrong history.
  if (request.resource_type === 'config') {
    throw new Error(
      'config version history is scoped by the config FILE, not by a workspace guess: resolve it ' +
        'with configWorkspaceId(configPath) from #shared/utils/config-scope.js and pass it explicitly. ' +
        'Every workspace keys its config rows under the same resource_type/resource_id, so this ' +
        "correction would silently serve another project's config history."
    );
  }

  const guessHasRows =
    db
      .prepare(
        `SELECT 1 FROM version_history WHERE workspace_id = ? AND resource_type = ? AND resource_id = ? LIMIT 1`
      )
      .get(guessedWorkspaceId, request.resource_type, request.resource_id) !== undefined;
  if (guessHasRows) {
    return { workspaceId: guessedWorkspaceId };
  }

  const candidates = db
    .prepare(
      `SELECT DISTINCT workspace_id FROM version_history
       WHERE resource_type = ? AND resource_id = ? AND substr(workspace_id, 1, ?) <> ?`
    )
    .all(
      request.resource_type,
      request.resource_id,
      LEGACY_WORKSPACE_PREFIX.length,
      LEGACY_WORKSPACE_PREFIX
    ) as { workspace_id: string }[];
  const onlyCandidate = candidates.length === 1 ? candidates[0] : undefined;
  if (onlyCandidate !== undefined) {
    return { workspaceId: onlyCandidate.workspace_id };
  }
  if (candidates.length >= 2) {
    return { workspaceId: guessedWorkspaceId, ambiguousCandidateCount: candidates.length };
  }
  return { workspaceId: guessedWorkspaceId };
}
