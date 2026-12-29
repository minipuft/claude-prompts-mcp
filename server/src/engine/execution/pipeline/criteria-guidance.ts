// @lifecycle canonical - Shared gate criteria guidance formatter for pipeline stages.
/**
 * Format an array of criteria strings into structured guidance text.
 *
 * Each criterion takes one line: a line break typed inside one becomes a space, because
 * {@link summarizeCriteriaGuidance} reads the list back a line at a time and would otherwise keep
 * only the first line of what the caller typed.
 *
 * @param criteria - Array of criteria strings to format
 * @returns Formatted guidance text with numbered list
 */
export function formatCriteriaAsGuidance(criteria: readonly string[]): string {
  if (criteria.length === 0) {
    return '';
  }

  return criteria
    .map((item, index) => `${index + 1}. ${item.replace(/\s*\n\s*/g, ' ')}`)
    .join('\n');
}

const NUMBERED_CRITERION = /^\d+\. /;

/**
 * The criteria {@link formatCriteriaAsGuidance} numbered, on one line and without the numbers.
 * Undefined for any other guidance, whose lines are prose rather than one criterion each.
 */
export function summarizeCriteriaGuidance(guidance: string): string | undefined {
  const lines = guidance.trim().split('\n');
  return lines.every((line) => NUMBERED_CRITERION.test(line))
    ? lines.map((line) => line.replace(NUMBERED_CRITERION, '')).join('; ')
    : undefined;
}
