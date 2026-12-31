// @lifecycle canonical - The one wording for everything a chain run passes over, in replies and records.
/**
 * A run passes over a step, a review or a check in three ways, and a reader has to be able to tell
 * which one it took. Every sentence that says so is built here, `Skipped <what> (<why>)`, and both
 * the reply and the execution history print it. `tests/unit/shared/utils/skip-sentences.test.ts`
 * fails when a file in `src/` writes such a sentence itself.
 *
 * Lives in shared/utils (Layer 0) because engine/ writes the reply and the record, and mcp/ renders
 * the history. PURE.
 */

import type { EvidencePayload } from '#shared/types/chain-execution.js';

/** By what means something was passed over. */
export type SkipCause =
  /** The client sent `gate_action:"skip"`: the step ran, and its review or check was let go. */
  | { readonly by: 'gate_action' }
  /** The unknown the step was there for was resolved as irrelevant, so the step never runs. */
  | { readonly by: 'irrelevant'; readonly unknownId: string }
  /** A `replace` remainder put other steps in its place, so the step never runs. */
  | { readonly by: 'replaced'; readonly added: readonly string[] };

/** A step as a sentence names it. */
export interface NamedStep {
  readonly stepNumber: number;
  readonly nodeId: string;
}

/** Why an irrelevant unknown skipped nothing. */
export type NoSkipReason = 'target-unnamed' | 'target-absent' | 'target-passed' | 'target-skipped';

const quoted = (names: readonly string[]): string => names.map((name) => `\`${name}\``).join(', ');

/** The means, as every sentence states it. */
export function describeSkipCause(cause: SkipCause): string {
  switch (cause.by) {
    case 'gate_action':
      return 'gate_action "skip"';
    case 'irrelevant':
      return `unknown \`${cause.unknownId}\` is irrelevant`;
    case 'replaced':
      return `replaced by ${quoted(cause.added)}`;
  }
}

/** A step that will not run, and what was set on it and goes with it. */
export function skippedStepSentence(
  step: NamedStep,
  cause: SkipCause,
  lost: { readonly shellCheck?: string; readonly gates?: readonly string[] } = {}
): string {
  const gates = lost.gates ?? [];
  const parts = [
    ...(lost.shellCheck === undefined ? [] : [`its shell check \`${lost.shellCheck}\``]),
    ...(gates.length === 0
      ? []
      : [`its ${gates.length === 1 ? 'gate' : 'gates'} ${quoted(gates)}`]),
  ];
  const lostWithIt = parts.length === 0 ? '' : `, and with it ${parts.join(' and ')}`;
  return `Skipped step ${step.stepNumber} \`${step.nodeId}\` (${describeSkipCause(cause)})${lostWithIt}.`;
}

/** A shell command as sentences quote it. */
export function shellCommandText(command: string | readonly string[]): string {
  return typeof command === 'string' ? command : command.join(' ');
}

/** What a sentence can say was let go. A shell check is named by its command, a gate by its name. */
export type SkippedCheck =
  'gate review' | { readonly gate: string } | { readonly shellCheck: string };

function checkName(check: SkippedCheck): string {
  if (typeof check === 'string') return check;
  return 'gate' in check ? `gate \`${check.gate}\`` : `shell check \`${check.shellCheck}\``;
}

/** The record's line on a check or gate that went with a step that never ran. */
export function skippedWithStepSentence(check: SkippedCheck, cause: SkipCause): string {
  return `Skipped the ${checkName(check)} with its step (${describeSkipCause(cause)}). It did not run.`;
}

/** A review or shell check let go on a step that ran. The record's row names the step itself. */
export function skippedOnStepSentence(
  check: SkippedCheck,
  cause: SkipCause,
  stepNumber?: number
): string {
  const where = stepNumber === undefined ? '' : ` for step ${stepNumber}`;
  return `Skipped the ${checkName(check)}${where} (${describeSkipCause(cause)}). It did not pass.`;
}

/** An irrelevant unknown that left the plan as it was. */
export function noStepSkippedSentence(
  unknownId: string,
  reason: NoSkipReason,
  target?: { readonly nodeId: string; readonly stepNumber?: number }
): string {
  const named = target === undefined ? '' : `\`${target.nodeId}\``;
  const step = target?.stepNumber === undefined ? named : `${target.stepNumber} ${named}`;
  const because: Record<NoSkipReason, string> = {
    'target-unnamed': 'it names no step',
    'target-absent': `the step it names, ${named}, is not in the run`,
    'target-passed': `the run has already reached step ${step}`,
    'target-skipped': `step ${step} was already skipped`,
  };
  return `No step skipped (${describeSkipCause({ by: 'irrelevant', unknownId })}): ${because[reason]}.`;
}

/** What a passed-over step's row says of itself, for {@link skipCauseOf} to read back. */
export function skipEvidence(
  cause: Exclude<SkipCause, { by: 'gate_action' }>,
  unknownId: string,
  reason?: string
): EvidencePayload {
  return {
    skippedBy: cause.by,
    unknownId,
    ...(reason === undefined ? {} : { reason }),
    ...(cause.by === 'replaced' ? { replacedBy: [...cause.added] } : {}),
  };
}

/** By what means a recorded step was passed over, or undefined when its row says none. */
export function skipCauseOf(evidence: EvidencePayload | undefined): SkipCause | undefined {
  if (evidence?.skippedBy === 'irrelevant' && evidence.unknownId !== undefined) {
    return { by: 'irrelevant', unknownId: evidence.unknownId };
  }
  return evidence?.skippedBy === 'replaced'
    ? { by: 'replaced', added: evidence.replacedBy ?? [] }
    : undefined;
}
