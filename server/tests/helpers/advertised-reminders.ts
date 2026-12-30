// @lifecycle test - Reads the reminder ids a review reply asks its verdict to attest.
/**
 * The ids listed beside a verdict form, in order. The form's own `satisfied` list is empty, so
 * this list is where a caller learns them. Required-section bullets (`- \`## Context\``) carry a
 * heading rather than an id and are not matched.
 */
export function advertisedReminders(text: string): string[] {
  return [...text.matchAll(/^- `([\w-]+)`(?::|$)/gm)].map((match) => match[1]!);
}
