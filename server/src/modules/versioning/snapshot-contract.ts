// @lifecycle canonical - What a complete recorded state is, and how it projects from and restores to disk.

import { describeRestorePlan } from './restore-plan.js';

import type { RestorePlan } from './restore-plan.js';
import type { ResourceType } from './types.js';

/**
 * The description a version row carries for the state a write produced, by SURFACE.
 *
 * `version_history` has two accepted writers, and a row's `description` is the only prose an
 * operator reading `cpm history` or `resource_manager history` ever sees about what produced it.
 * `VersionHistoryService` additionally separates eras by description convention — post-fix rows
 * name the action that produced them, bridge rows say so explicitly — so the text is part of the
 * row contract rather than a label each call site is free to phrase.
 *
 * It was a pair of CONSTANTS until 2026-09-21, and `cpm` reused them, so every `cpm`-written row
 * said `Created via resource_manager`. That is a plain untruth in the one sentence a history is
 * consulted for — what changed this, and can I undo it — and the two surfaces undo differently.
 * A function rather than a second pair of constants because the SHAPE of the sentence is what the
 * era convention reads; two pairs would let the shapes drift while each stayed correct alone.
 *
 * Sibling of `BRIDGE_DESCRIPTION` (`cli-shared/version-history-rows.ts`), which already had to be
 * shared for exactly this reason.
 *
 * `filesystem` is a file edited on disk while the server ran, recorded by the hot-reload watcher
 * (`runtime/disk-edit-versioning.ts`) before the reload that serves it.
 */
export type VersionRowSurface = 'resource_manager' | 'cpm' | 'filesystem';

export function createRowDescription(surface: VersionRowSurface): string {
  return `Created via ${surface}`;
}

/** The same, for the state an UPDATE produced. */
export function updateRowDescription(surface: VersionRowSurface): string {
  return `Update via ${surface}`;
}

/**
 * Outcome of reconstructing a write model from a recorded snapshot.
 *
 * The failure case names fields rather than returning a partial model on purpose. The defect this
 * type exists to remove (F2) was `snapshot[k] ?? live.k`: a snapshot missing a field silently
 * borrowed the CURRENT value, so the rollback landed on a state matching neither the target version
 * nor the state before it, under a message telling the operator version N had been restored.
 * Absence must be reportable, and the only honest report names the field.
 */
export type RestoreResult<TWrite> =
  | {
      ok: true;
      writeModel: TWrite;
      /**
       * Projected fields this snapshot does not carry, whose artifacts the writer will therefore
       * leave at their CURRENT content.
       *
       * Only meaningful for a writer that merges rather than rebuilds. A gate write rebuilds
       * `gate.yaml` from the payload, so an absent optional field means the restored gate has no
       * such field — a complete restore. A framework write deep-merges over the existing YAML and
       * cannot remove a key, so an absent field means that part of the resource is NOT rolled
       * back. Reporting the difference is the whole point: a partial restore announced as a full
       * one is the same lie as substituting a live value, just at file granularity instead of
       * field granularity.
       */
      unrecordedFields?: readonly string[];
    }
  | { ok: false; missingFields: string[] };

/**
 * The per-resource-type declaration of what a version record contains.
 *
 * Two directions, deliberately not one reversible mapping: `project` reads a live in-memory
 * resource and `restore` builds the payload a file writer takes, and those two shapes differ
 * (a gate projects `guidance` as a string but its writer takes it as a separate file body).
 *
 * `TLive` and `TWrite` are separate parameters for the same reason.
 */
export interface SnapshotContract<TLive, TWrite> {
  readonly resourceType: ResourceType;

  /**
   * Fields a snapshot must carry before `restore` can reconstruct the resource from it.
   *
   * A snapshot missing one of these is not a restorable record. This set is what makes a refusal
   * possible, so it must list only fields the WRITER genuinely requires — adding a field here that
   * the writer can default turns a working rollback into a refusal.
   */
  readonly requiredFields: readonly string[];

  /**
   * Every key this contract records, required and optional together.
   *
   * Declared so a caller holding a WRITE model rather than a live resource can project it through
   * `projectWriteModel` and get a snapshot comparable to `project`'s output. An update needs
   * exactly that: the state it is about to produce exists only as the writer's payload, and
   * recording it in a different shape than the prior state would make the bridge check —
   * `JSON.stringify` equality against the newest row — differ on every edit.
   */
  readonly projectedFields: readonly string[];

  /** Project the live resource onto exactly the authored state a version row records. */
  project(id: string, live: TLive): Record<string, unknown>;

  /** Rebuild the writer's payload from a recorded snapshot, or refuse and name what is absent. */
  restore(id: string, snapshot: Record<string, unknown>): RestoreResult<TWrite>;
}

/**
 * Which required fields a snapshot does not carry.
 *
 * `null` counts as absent throughout the contract: snapshots round-trip through JSON, which has no
 * `undefined`, so a field that was absent at projection time reads back as `null` rather than as a
 * missing key. Treating only `undefined` as absent would let a `null` reach the writer, which
 * either writes `key: null` into the YAML — failing the loader's schema on the next read — or is
 * silently dropped by a truthiness check further down.
 */
export function missingRequiredFields(
  snapshot: Record<string, unknown>,
  requiredFields: readonly string[]
): string[] {
  return requiredFields.filter((field) => snapshot[field] == null);
}

/**
 * Copy `fields` from `snapshot` onto `target`, skipping absent ones.
 *
 * Absent means "the resource did not have this field at that version", so the writer must see
 * nothing rather than an explicit `undefined` — several writers branch on `!== undefined` and an
 * explicitly-assigned `undefined` reads the same as a supplied value to `Object.keys`.
 */
export function copyPresentFields(
  target: Record<string, unknown>,
  snapshot: Record<string, unknown>,
  fields: readonly string[]
): void {
  for (const field of fields) {
    if (snapshot[field] != null) {
      target[field] = snapshot[field];
    }
  }
}

/**
 * Re-emit a snapshot's keys in the contract's declared order.
 *
 * Every projection MUST end here. Whether a state is already recorded is decided by
 * `hashCanonical` over the snapshot (`snapshotIdentity` in `version-history-service.ts` and
 * `cli-shared/version-history-rows.ts`), which ignores key order but not key SET — so what this
 * function guarantees is that two projections of one state carry the same keys, and that the text
 * a row stores lists them in one order for every writer. When the identity was `JSON.stringify`
 * equality, two projections emitting different orders bridged every edit, two rows per edit (F18).
 *
 * Keys outside `projectedFields` are dropped: a projection has no business carrying them, and one
 * kept by a single writer would make the two writers' snapshots of one state compare unequal.
 */
export function canonicalizeSnapshot(
  record: Record<string, unknown>,
  projectedFields: readonly string[]
): Record<string, unknown> {
  const canonical: Record<string, unknown> = {};
  for (const field of projectedFields) {
    if (record[field] != null) {
      canonical[field] = record[field];
    }
  }
  return canonical;
}

/**
 * Project a writer payload onto the same shape `project` produces from a live resource.
 *
 * Used to record the state an edit is ABOUT to produce, before the file write that produces it.
 * Reading the resource back after the write would be the obvious alternative and is wrong twice
 * over: it inverts the record-before-write ordering that lets a persistence failure abort with
 * nothing on disk, and it reads through a registry that has not reloaded yet.
 *
 * `base` carries the fields the payload does not mention, for writers that merge rather than
 * rebuild — the produced state is the merge, so the record must be too.
 */
export function projectWriteModel(
  id: string,
  writeModel: Record<string, unknown>,
  projectedFields: readonly string[],
  base?: Record<string, unknown>
): Record<string, unknown> {
  const snapshot: Record<string, unknown> = { ...(base ?? {}), id };
  copyPresentFields(snapshot, writeModel, projectedFields);
  return canonicalizeSnapshot(snapshot, projectedFields);
}

/**
 * The refusal an operator reads when a version cannot be restored.
 *
 * Centralised because the sentence has to carry three facts every caller was previously free to
 * omit: which fields are missing, that the resource is unchanged, and that no version row was
 * written. The prompt path already said all three; the gate and framework paths said none of them
 * because they never refused at all.
 */
/**
 * What `action: 'preview'` with `preview_action: 'rollback'` reports instead of rolling back.
 *
 * Stated here beside the refusal message because the two are the operator's whole view of a
 * rollback before it happens, and the guarantee they carry is the same one: nothing was written.
 * A preview that ran after the version row was recorded would be a preview of an action already
 * half-taken, which is why the caller returns from here BEFORE `commitEdit`.
 */
export function describeRollbackPreview(
  resourceType: ResourceType,
  id: string,
  version: number,
  /** The write-model diff. `undefined` only when `filePlan` supersedes it. */
  diff: { hasChanges: boolean; formatted: string } | undefined,
  unrecordedFields?: readonly string[],
  /**
   * The byte-exact plan, when the target version recorded one.
   *
   * The SAME value the apply runs, rendered by the SAME function — not a second description of it.
   * A preview whose text is derived independently can agree with the action today and drift from
   * it at the next edit, and the drift is invisible: both halves keep passing their own tests.
   * `tests/integration/versioning/byte-exact-rollback.test.ts` asserts the two as one value.
   */
  filePlan?: RestorePlan
): string {
  let text =
    `🔍 **Preview** — rollback of ${resourceType} '${id}' to version ${version}\n\n` +
    `Nothing was written: no file changed and no version row was recorded.\n\n`;

  if (filePlan !== undefined) {
    // The file plan REPLACES the write-model diff rather than joining it. The diff renders what a
    // projection-based write would land; on this path that write does not happen, and showing both
    // would describe two different actions in one preview.
    return `${text}${describeRestorePlan(filePlan)}\n\n${ROLLBACK_PREVIEW_FOOTER}`;
  }

  text +=
    diff?.hasChanges === true
      ? `${diff.formatted}\n\n`
      : `Version ${version} matches the current state — this rollback would change nothing.\n\n`;

  if (unrecordedFields !== undefined && unrecordedFields.length > 0) {
    text +=
      `⚠️ Version ${version} recorded no ${unrecordedFields.join(', ')}. ` +
      `Those would keep their current values.\n\n`;
  }

  return `${text}${ROLLBACK_PREVIEW_FOOTER}`;
}

/** One sentence, so the byte branch and the projection branch cannot end differently. */
const ROLLBACK_PREVIEW_FOOTER =
  '💡 Re-send as `action:"rollback"` with `confirm: true` to apply it.';

/**
 * What an update reply says about the version table, told by whether a row was written.
 *
 * Centralised for the same reason `describeIncompleteSnapshot` is: eight call sites each composed
 * their own sentence, and every one of them read only the version NUMBER — which a write that
 * changed nothing still returns, because it is the number that was already there. "Version 7
 * saved" about a row somebody else wrote is the same class of lie as a rollback announcing a
 * version it did not fully restore.
 */
export function describeVersionRecord(result: { version?: number; recorded: boolean }): string {
  const view = ' (use `action:"history"` to view)';
  return result.recorded
    ? `📜 **Version ${result.version}** saved${view}`
    : `📜 No change to record — still at version ${result.version}${view}`;
}

/**
 * The same distinction for a prompt update, plus, when it deleted script tools' folders, whether the
 * version history can bring them back. `result` is absent when the update recorded nothing by
 * choice: `skip_version`, or a removal alone that no version undoes.
 */
export function describeUpdateRecord(
  result: { version?: number; recorded: boolean } | undefined,
  removal: { toolIds: readonly string[]; restoredBy?: number }
): string {
  const record = result === undefined ? 'No version was recorded.' : describeVersionRecord(result);
  if (removal.toolIds.length === 0) return result === undefined ? '' : record;
  const tools = removal.toolIds.map((toolId) => `\`${toolId}\``).join(', ');
  const noun = removal.toolIds.length === 1 ? 'script tool' : 'script tools';
  const undo =
    removal.restoredBy === undefined
      ? `⚠️ Removing ${noun} ${tools} cannot be undone from the version history: no recorded ` +
        `version would put back what was deleted.`
      : `↩️ Rolling back to version ${removal.restoredBy} brings ${noun} ${tools} back, with the ` +
        `rest of the prompt as that version recorded it.`;
  return `${result === undefined ? `📜 ${record}` : record}\n${undo}`;
}

/** The same distinction for a rollback: the restored state got a row, or was already current. */
export function describeRollbackRecord(result: { version?: number; recorded: boolean }): string {
  return result.recorded
    ? `📜 Restored state recorded as version ${result.version}`
    : `📜 Already at version ${result.version} — the restored state was the current one, so no ` +
        `version was recorded`;
}

/** The same distinction for a copy: its content got a row, or the newest row already held it. */
export function describeCopyRecord(result: { version?: number; recorded: boolean }): string {
  return result.recorded
    ? describeVersionRecord(result)
    : `📜 The copy was placed; its content is what version ${result.version} already holds, so the ` +
        `version history is unchanged (use \`action:"history"\` to view)`;
}

export function describeIncompleteSnapshot(
  resourceType: ResourceType,
  id: string,
  version: number,
  missingFields: readonly string[]
): string {
  return (
    `Rollback failed: version ${version} of ${resourceType} '${id}' is not a complete ` +
    `snapshot — missing ${missingFields.join(', ')}.\n\n` +
    `The ${resourceType} was left unchanged and no version was recorded. Substituting the live ` +
    `value for a missing field is what produced rollbacks landing on a state matching neither ` +
    `version.`
  );
}
