// @lifecycle canonical - Which `:: verify:` check grades a step, and the pending state it is armed with.
/**
 * A check typed as `:: verify:"…"` grades the steps it was typed on and no other, as every other
 * `::` gate does: an arrow segment's check is that step's, a check on a chain prompt is each of its
 * steps'. Pure apart from reading the shipped preset table.
 */

import { loadShellPresets } from '../config/index.js';
import { SHELL_VERIFY_DEFAULTS } from '../constants.js';

import type { StepReplacement } from '#shared/types/chain-session.js';
import type { PendingShellVerification, ShellVerifyGate } from './types.js';

/** A named gate of the parsed command, as far as its shell check is concerned. */
interface TypedShellCheck {
  readonly gateId: string;
  readonly shellVerify?: ShellVerifyGate;
  /** The steps the check grades. Absent on a run stored before the field existed: every step. */
  readonly nodeIds?: readonly string[];
}

/** A check found for a step. */
export type StepShellCheck = TypedShellCheck & { readonly shellVerify: ShellVerifyGate };

/** Every shell check the command typed. */
export function typedShellChecks(
  gates: readonly TypedShellCheck[] | undefined
): readonly StepShellCheck[] {
  return (gates ?? []).filter((gate): gate is StepShellCheck => gate.shellVerify !== undefined);
}

/** The check that grades `nodeId`'s answer; of two typed on one step, the last. */
export function shellCheckForNode(
  checks: readonly StepShellCheck[],
  nodeId: string
): StepShellCheck | undefined {
  return [...checks]
    .reverse()
    .find((check) => check.nodeIds === undefined || check.nodeIds.includes(nodeId));
}

/**
 * The run's checks after one `replace` remainder. The author typed the check and the client replaced
 * the step, so the check is not the client's to lose: the checks of the removed steps move onto the
 * new steps, in order and counted from the end, so the last one still holds the end of the run. A
 * step holds one check. With fewer new steps than checks, the earliest have no step left and are
 * `dropped`.
 */
function moveOntoReplacement(
  checks: readonly StepShellCheck[],
  { removed, added }: StepReplacement
): { readonly checks: readonly StepShellCheck[]; readonly dropped: readonly StepShellCheck[] } {
  const owed = [...new Set(removed.map((nodeId) => shellCheckForNode(checks, nodeId)))].filter(
    (check): check is StepShellCheck => check?.nodeIds !== undefined
  );
  const firstHeir = added.length - owed.length;
  const heirOf = (check: StepShellCheck): string | undefined => {
    const place = owed.indexOf(check);
    return place === -1 ? undefined : added[firstHeir + place];
  };
  return {
    checks: checks.map((check) => {
      if (check.nodeIds === undefined) return check;
      const heir = heirOf(check);
      const kept = check.nodeIds.filter((nodeId) => !removed.includes(nodeId));
      return { ...check, nodeIds: heir === undefined ? kept : [...kept, heir] };
    }),
    dropped: owed.filter((check) => heirOf(check) === undefined),
  };
}

/** The checks as typed, moved through every replacement the run has taken. */
export function shellChecksInForce(
  typed: readonly StepShellCheck[],
  replacements: readonly StepReplacement[] = []
): readonly StepShellCheck[] {
  return replacements.reduce((checks, each) => moveOntoReplacement(checks, each).checks, typed);
}

/** The checks the run's latest replacement left without a step. */
export function shellChecksJustDropped(
  typed: readonly StepShellCheck[],
  replacements: readonly StepReplacement[] = []
): readonly StepShellCheck[] {
  const latest = replacements.at(-1);
  return latest === undefined
    ? []
    : moveOntoReplacement(shellChecksInForce(typed, replacements.slice(0, -1)), latest).dropped;
}

/** The check a step loses when the run skips it. One stored with no steps still grades the others. */
export function shellCheckOfSkipped(
  typed: readonly StepShellCheck[],
  replacements: readonly StepReplacement[] | undefined,
  nodeId: string
): StepShellCheck | undefined {
  const check = shellCheckForNode(shellChecksInForce(typed, replacements), nodeId);
  return check?.nodeIds === undefined ? undefined : check;
}

/** What the reply says of a check that will not run, so none is lost without a word. */
export function droppedCheckNotice(check: StepShellCheck, because: string): string {
  return `Check dropped: \`${String(check.shellVerify.command)}\` ${because}`;
}

/** `check` with a fresh attempt budget: what the author typed, else its preset, else the default. */
export function armShellCheck(
  check: StepShellCheck,
  originalGoal: string
): PendingShellVerification {
  const { shellVerify } = check;
  const preset =
    shellVerify.preset === undefined ? undefined : loadShellPresets()[shellVerify.preset];
  const maxAttempts =
    shellVerify.maxIterations ?? preset?.maxIterations ?? SHELL_VERIFY_DEFAULTS.maxAttempts;
  return {
    gateId: check.gateId,
    shellVerify: {
      command: shellVerify.command,
      timeout: shellVerify.timeout ?? preset?.timeout ?? SHELL_VERIFY_DEFAULTS.defaultTimeout,
      workingDir: shellVerify.workingDir,
      loop: shellVerify.loop,
      maxIterations: maxAttempts,
      preset: shellVerify.preset,
    },
    attemptCount: 0,
    maxAttempts,
    previousResults: [],
    originalGoal,
  };
}

/** What a loop is told to keep working toward: the command as typed, else the prompt's name. */
export function shellCheckGoal(
  parsedCommand:
    | { readonly promptId?: string; readonly metadata?: { readonly originalCommand?: string } }
    | undefined,
  sentCommand?: string
): string {
  return (
    parsedCommand?.metadata?.originalCommand ??
    sentCommand ??
    parsedCommand?.promptId ??
    'Fix verification failures'
  );
}

/** The budget an armed check resolved to, for the reply. */
export function shellCheckBudget({ maxAttempts, shellVerify }: PendingShellVerification): {
  maxAttempts: number;
  timeoutMs?: number;
  preset?: ShellVerifyGate['preset'];
} {
  return {
    maxAttempts,
    ...(shellVerify.timeout !== undefined ? { timeoutMs: shellVerify.timeout } : {}),
    ...(shellVerify.preset !== undefined ? { preset: shellVerify.preset } : {}),
  };
}
