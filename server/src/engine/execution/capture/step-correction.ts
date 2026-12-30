// @lifecycle canonical - Admits chain corrections and carries their grades to the step review.
import { buildRetryHints } from '../../frameworks/phase-guards/index.js';
import { hasStructuralFinding } from '../pipeline/decisions/gates/structural-review-composition.js';

import type { ChainSession, ChainSessionService } from '#shared/types/index.js';
import type { StepTarget } from './step-capture-service.js';
import type { AnswerGrade } from '../../frameworks/phase-guards/index.js';
import type { PromptRequestContext } from '../context/index.js';
import type { StructuralGrade } from '../pipeline/decisions/gates/structural-review-composition.js';

type EvaluatedGrade = Extract<AnswerGrade, { kind: 'evaluated' }>;

/** An answer to a missing-sections review, graded before its verdict is read. */
interface StructuralCorrection {
  /** The evaluation the capture and the review reuse; absent when the check graded nothing. */
  readonly grade?: EvaluatedGrade;
  /** What the verdict path reads of it. */
  readonly structuralGrade: StructuralGrade;
}

export interface CorrectionGrading {
  readonly gradeAnswer?: (context: PromptRequestContext) => AnswerGrade;
  readonly gradeCorrection?: (context: PromptRequestContext, target: StepTarget) => AnswerGrade;
  readonly settleCorrectionGrade?: (context: PromptRequestContext) => Promise<void>;
}

/** Refuse before a verdict can change the review of an answer the shell check cannot run on. */
export function exhaustedShellCorrectionRefusal(
  context: PromptRequestContext,
  session: ChainSession
): string | undefined {
  const check = session.pendingShellVerification;
  const nodeId = session.state.currentNodeId;
  const answer = context.mcpRequest.user_response?.trim() ?? '';
  if (
    nodeId === null ||
    check?.nodeId !== nodeId ||
    check.attemptCount < check.maxAttempts ||
    context.mcpRequest.gate_action !== undefined ||
    context.getGateVerdict() === undefined ||
    answer.length === 0
  ) {
    return undefined;
  }
  return 'The shell check is out of attempts. Use gate_action "retry" or "skip" before submitting another answer with a verdict. Nothing was recorded.';
}

/** Evaluate submitted text before a verdict can close its existing structural review. */
export function gradeStructuralCorrection(
  context: PromptRequestContext,
  session: ChainSession,
  ordinal: number,
  gradeCorrection: CorrectionGrading['gradeCorrection']
): StructuralCorrection | undefined {
  const nodeId = session.state.currentNodeId;
  const response = context.mcpRequest.user_response?.trim() ?? '';
  const review = nodeId === null ? undefined : session.reviews?.[nodeId];
  const saved = context.state.session.chainContext?.['step_results'] as
    Record<number, string> | undefined;
  if (
    nodeId === null ||
    response.length === 0 ||
    (response === saved?.[ordinal] && context.getGateVerdict() === undefined) ||
    review?.phase !== 'awaiting-verdict' ||
    !hasStructuralFinding(review) ||
    context.mcpRequest.gate_action !== undefined
  ) {
    return undefined;
  }
  const grade = gradeCorrection?.(context, { nodeId, ordinal });
  if (grade === undefined) return undefined;
  if (grade.kind !== 'evaluated') return { structuralGrade: { nodeId } };
  // A grade that holds nothing (it passed, or the check only warns) settles the finding.
  const failure =
    grade.holdsNodeId === undefined ? {} : { failure: buildRetryHints(grade.result).join(' ') };
  return { grade, structuralGrade: { nodeId, ...failure } };
}

/** A shell reply can end the call, so settle the grade of a captured correction beforehand. */
export async function gradeCapturedAnswer(
  context: PromptRequestContext,
  store: ChainSessionService,
  grading: CorrectionGrading,
  correction: EvaluatedGrade | undefined
): Promise<string | undefined> {
  const captured = context.state.session.capturedStep;
  const grade =
    captured?.replacedResponse === true && correction !== undefined
      ? correction
      : grading.gradeAnswer?.(context);
  if (grade?.kind !== 'evaluated') return undefined;
  if (captured?.replacedResponse === true) {
    context.state.gates.answerGrade = grade;
    const sessionId = context.getSessionId();
    const carried =
      sessionId === undefined
        ? undefined
        : store.getPendingShellVerification(sessionId)?.structuralRetry;
    if (correction !== undefined || carried?.nodeId === captured.nodeId) {
      await grading.settleCorrectionGrade?.(context);
    }
  }
  return grade.holdsNodeId;
}
