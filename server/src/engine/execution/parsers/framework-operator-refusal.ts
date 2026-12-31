// @lifecycle canonical - Refuses a `^framework` operator naming a framework the server cannot use.
/**
 * A `^id` the server cannot resolve used to be dropped: in a chain the operator was stripped and the
 * run went ahead under the active framework, and before a single prompt it surfaced as a bare parse
 * error. Neither said which framework was asked for or why it was not used.
 *
 * What counts as naming a framework depends on what is known about the id:
 *   - its file was refused: `^id` anywhere in operator position, because the id is a framework's;
 *   - nothing answers to it: only where an operator opens the command or a step, since elsewhere a
 *     `^word` is ordinary text.
 */

import { FRAMEWORK_SIGIL_SOURCE, OPERATOR_PATTERNS } from './operator-patterns.js';
import { findSigilOperatorsOutsideQuotes } from './parser-utils.js';

import type { FrameworkIdLookup } from './symbolic-operator-parser.js';

import { ValidationError } from '#shared/utils/index.js';

/** Why an id names no usable framework; `FrameworkManager.explainUnavailable` answers it. */
export type UnavailableFrameworkLookup = (id: string) => {
  readonly refused: boolean;
  readonly message: string;
};

/**
 * Whether the operator between `before` and `after` opens the command, a step after `-->` or `==>`, or
 * a parallel prompt after `+`. A `+` is also ordinary arithmetic (`3 + ^2 x`), so there the prompt's own
 * `>>` must follow.
 */
function opensCommandOrStep(before: string, after: string): boolean {
  if (/(?:^|-->|==>)\s*$/.test(before)) return true;
  return /\+\s*$/.test(before) && /^\s*>>/.test(after);
}

/** A `>>` written against the operator (`>>^ReACT >>a`), which the strategies read past too. */
const MARKER_BEFORE_OPERATOR = new RegExp(`>>\\s*(?=${FRAMEWORK_SIGIL_SOURCE})`, 'g');

export function rejectUnavailableFramework(
  typed: string,
  isRegisteredFramework: FrameworkIdLookup | undefined,
  explainUnavailable: UnavailableFrameworkLookup | undefined
): void {
  if (isRegisteredFramework === undefined || explainUnavailable === undefined) return;
  const command = typed.replace(MARKER_BEFORE_OPERATOR, ' ');
  for (const match of findSigilOperatorsOutsideQuotes(
    command,
    OPERATOR_PATTERNS.framework.pattern
  )) {
    if (isRegisteredFramework(match.frameworkId.toUpperCase())) continue;
    const reason = explainUnavailable(match.frameworkId);
    const end = match.position + match.fullMatch.length;
    const opens = opensCommandOrStep(command.slice(0, match.position), command.slice(end));
    if (!reason.refused && !opens) continue;
    throw new ValidationError(
      `Refused \`^${match.frameworkId}\`, so nothing ran. ${reason.message}`
    );
  }
}
