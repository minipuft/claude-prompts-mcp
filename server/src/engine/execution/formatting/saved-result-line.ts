// @lifecycle canonical - The footer's `Next:` line for a handed-off step whose result is saved.
import { savedResultNext } from '../delegation/saved-result.js';
import { semanticResumePointer } from '../pipeline/decisions/gates/describe-review-for-render.js';

import type { PromptRequestContext } from '../context/index.js';
import type { SavedResultStanding } from '../delegation/saved-result.js';

/**
 * What is owed on the saved result, never a new answer. A semantic review's own line stands while
 * the verdict is what is owed, and a run's last step owing only its verdict carries none, as the
 * footer does for any final step. Undefined when no saved result is being reported.
 */
export function buildSavedResultLine(
  context: PromptRequestContext,
  chainIdentifier: string
): string | undefined {
  const standing = context.executionResults?.metadata?.['savedResult'] as
    SavedResultStanding | undefined;
  if (standing === undefined) return undefined;
  if (standing === 'check-failed' || standing === 'check-spent') {
    return savedResultNext(standing, chainIdentifier);
  }
  const { currentStep, totalSteps, pendingReview } = context.sessionContext ?? {};
  const verdictWouldDo = standing === 'unjudged' || standing === 'review-open';
  if (verdictWouldDo && currentStep === totalSteps) return undefined;
  return (
    semanticResumePointer(pendingReview, chainIdentifier) ??
    savedResultNext(standing, chainIdentifier)
  );
}
