// @lifecycle canonical - What a reply says of a typed shell check the run will no longer run.
/**
 * A run can lose a step that carries a `:: verify:` check: a `replace` remainder removes it, or the
 * mutation policy skips it. Each lost check is named in the reply, so none goes without a word. PURE.
 */

import {
  shellCheckOfSkipped,
  shellChecksJustDropped,
  typedShellChecks,
  type StepShellCheck,
} from './step-shell-check.js';

import type { StepReplacement } from '#shared/types/chain-session.js';

type TypedGates = Parameters<typeof typedShellChecks>[0];

/** The checks the run's latest `replace` left without a step. */
export function replacedCheckNotices(
  gates: TypedGates,
  replacements: readonly StepReplacement[] | undefined
): string[] {
  return shellChecksJustDropped(typedShellChecks(gates), replacements).map((check) =>
    droppedCheckNotice(
      check,
      'was typed on a step you replaced, and the new steps leave no step for it. It will not run.'
    )
  );
}

/** The check of a step the run skipped as not needed. */
export function skippedCheckNotices(
  gates: TypedGates,
  replacements: readonly StepReplacement[] | undefined,
  nodeId: string
): string[] {
  const check = shellCheckOfSkipped(typedShellChecks(gates), replacements, nodeId);
  return check === undefined
    ? []
    : [
        droppedCheckNotice(
          check,
          `was the check for step \`${nodeId}\`, which is now skipped as not needed. It will not run on that step.`
        ),
      ];
}

function droppedCheckNotice(check: StepShellCheck, because: string): string {
  return `Check dropped: \`${String(check.shellVerify.command)}\` ${because}`;
}
