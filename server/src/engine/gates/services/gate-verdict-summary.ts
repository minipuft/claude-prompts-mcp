// @lifecycle canonical - Projects already-adjudicated gate results and original reviewer claims.
import { resolveFrozenReviewDefinition } from '../../execution/pipeline/decisions/gates/frozen-review-definitions.js';
import { PHASE_GUARD_GATE_ID } from '../../execution/pipeline/decisions/gates/structural-review-composition.js';

import type { GateReview, GateVerdictSummary } from '#shared/types/chain-execution.js';
import type {
  SemanticEvaluationBinding,
  SemanticEvaluationResult,
  ResolvedJudgeConfig,
} from '#shared/types/gate-evaluation.js';
import type { ReviewEvent } from '../../execution/pipeline/decisions/gates/review-lifecycle.js';
import type { ParsedGateVerdict } from '../core/gate-verdict-contract.js';

import { shellCommandText, skippedOnStepSentence } from '#shared/utils/skip-sentences.js';

/**
 * An operational bypass (`gate_action: skip`) recorded for a gate. It carries server facts and
 * never an evaluated PASS or FAIL, so every reader keeps it apart from graded outcomes.
 */
export function isGateBypass(
  summary: Pick<GateVerdictSummary, 'verdict' | 'disposition'>
): boolean {
  return summary.verdict === 'BYPASS' || summary.disposition === 'bypassed';
}

/** What the semantic report contract decided; acceptance is not model accuracy. */
export type SemanticReportAcceptance = 'accepted' | 'rejected' | 'invalid';

export function classifySemanticReportAcceptance(
  result: SemanticEvaluationResult
): SemanticReportAcceptance {
  if (!result.valid) return 'invalid';
  return result.passed ? 'accepted' : 'rejected';
}

/** A recorded grade with no semantic or tool component behind it: the reviewer's word alone. */
export function isLegacyUnverifiedAcceptance(
  summary: Pick<GateVerdictSummary, 'semanticResult' | 'toolChecks'>
): boolean {
  return summary.semanticResult === undefined && (summary.toolChecks?.length ?? 0) === 0;
}

/** Facts retained from the existing kernel call; this projector does not adjudicate. */
export interface SemanticGateSummaryFacts {
  readonly gateId: string;
  readonly result: SemanticEvaluationResult;
  readonly binding: SemanticEvaluationBinding;
  readonly hint?: string;
}

function requestedEvaluation(review: GateReview, gateId: string): ResolvedJudgeConfig | undefined {
  const value =
    review.semanticContext === undefined
      ? undefined
      : resolveFrozenReviewDefinition(review.semanticContext, gateId)?.definition['evaluation'];
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const mode = 'mode' in value ? value['mode'] : undefined;
  const model = 'model' in value ? value['model'] : undefined;
  const strict = 'strict' in value ? value['strict'] : undefined;
  if (
    (mode !== 'self' && mode !== 'judge') ||
    typeof strict !== 'boolean' ||
    (model !== undefined && typeof model !== 'string')
  )
    return undefined;
  // Public snapshot JSON omits an undefined model; preserve its resolved meaning without defaults.
  return { mode, model, strict };
}

function projectGate(input: {
  readonly gateId: string;
  readonly reported: GateVerdictSummary | undefined;
  readonly semantic: SemanticGateSummaryFacts | undefined;
  readonly structuralFailure?: string;
  /** The verdict failed the answer without naming this gate, and the gate was not passed either. */
  readonly leftFailing: boolean;
  readonly review: GateReview;
  readonly original: ParsedGateVerdict;
  readonly disposition: NonNullable<GateVerdictSummary['disposition']>;
  readonly timestamp: number;
}): GateVerdictSummary {
  const { gateId, reported, semantic, review, original, disposition } = input;
  const tools = (review.checkResults ?? []).filter((check) => check.gateId === gateId);
  const failures = [
    semantic?.hint,
    input.structuralFailure,
    ...tools.filter((check) => !check.passed).map((check) => check.summary),
    ...(reported?.verdict === 'FAIL' ? [reported.rationale] : []),
  ].filter((reason): reason is string => reason !== undefined);
  const passed =
    !input.leftFailing &&
    input.structuralFailure === undefined &&
    semantic?.result.passed !== false &&
    tools.every((check) => check.passed) &&
    reported?.verdict !== 'FAIL';
  const requested = requestedEvaluation(review, gateId);
  const claim = reported;
  return {
    ...(reported ?? { gateId, timestamp: input.timestamp, attempt: review.attemptCount }),
    verdict: passed ? 'PASS' : 'FAIL',
    rationale:
      failures.length > 0 ? failures.join('; ') : (reported?.rationale ?? original.rationale),
    ...(claim !== undefined
      ? {
          reportedVerdict: claim.verdict === 'BYPASS' ? undefined : claim.verdict,
          reportedRationale: claim.rationale,
        }
      : {}),
    reportedReview: {
      overall: original.submission.overall,
      rationale: original.submission.rationale,
    },
    ...(semantic !== undefined
      ? { semanticResult: semantic.result, reviewBinding: semantic.binding }
      : {}),
    ...(tools.length > 0 ? { toolChecks: tools } : {}),
    ...(requested !== undefined ? { requestedEvaluation: requested } : {}),
    disposition,
  };
}

/** Failure attribution from validated claims, retained kernel decisions and actual scoped checks. */
export function failedReviewGateIds(
  review: GateReview,
  reported: readonly GateVerdictSummary[],
  semanticFailedIds: readonly string[]
): readonly string[] {
  return [
    ...new Set([
      ...reported.filter((claim) => claim.verdict === 'FAIL').map((claim) => claim.gateId),
      ...semanticFailedIds,
      ...(review.checkResults ?? [])
        .filter((check) => !check.passed && review.gateIds.includes(check.gateId))
        .map((check) => check.gateId),
    ]),
  ];
}

/** `event`, a FAIL carrying the gates it leaves failing so the attempt it spends records them. */
export function withGatesLeftFailing(
  event: ReviewEvent,
  review: Pick<GateReview, 'gateIds'>,
  reported: readonly GateVerdictSummary[],
  failedGateIds: readonly string[]
): ReviewEvent {
  return event.type === 'verdict' && event.verdict.verdict === 'FAIL'
    ? { ...event, failedGateIds: gatesLeftFailing(review, reported, failedGateIds) }
    : event;
}

/**
 * The gates a FAIL leaves failing, for the reader who is told what spent the attempts. The ones it
 * named or the engine recorded, when there are any. An overall FAIL that names none leaves every
 * gate it did not pass: a reminder the same verdict attested is not among them.
 */
function gatesLeftFailing(
  review: Pick<GateReview, 'gateIds'>,
  reported: readonly GateVerdictSummary[],
  failedGateIds: readonly string[]
): readonly string[] {
  if (failedGateIds.length > 0) return failedGateIds;
  const passed = new Set(
    reported.filter((claim) => claim.verdict === 'PASS').map((claim) => claim.gateId)
  );
  return review.gateIds.filter((gateId) => !passed.has(gateId));
}

/** Only accepted transitions publish summaries; original claims never replace canonical facts. */
export function projectGateVerdictSummaries(input: {
  readonly reported: readonly GateVerdictSummary[];
  readonly semantic: readonly SemanticGateSummaryFacts[];
  readonly structuralFailure?: string;
  readonly review: GateReview;
  readonly original: ParsedGateVerdict | undefined;
  readonly outcome: string;
  readonly timestamp: number;
  readonly enforcement: 'blocking' | 'advisory' | 'informational';
  readonly failedGateIds: readonly string[];
}): GateVerdictSummary[] | undefined {
  if (input.original === undefined) return undefined;
  const { reported, semantic, review } = input;
  // A FAIL the run goes on from closes the review, so the gates it leaves failing are recorded here
  // or nowhere. One that holds the step is recorded by the verdict that ends the hold.
  const leftFailing =
    input.outcome === 'cleared' && input.original.verdict === 'FAIL'
      ? gatesLeftFailing(review, reported, input.failedGateIds)
      : [];
  const ids = new Set([
    ...reported.map((entry) => entry.gateId),
    ...semantic.map((entry) => entry.gateId),
    ...leftFailing,
    ...(input.structuralFailure === undefined ? [] : [PHASE_GUARD_GATE_ID]),
    ...(review.checkResults ?? [])
      .filter((check) => review.gateIds.includes(check.gateId))
      .map((check) => check.gateId),
  ]);
  const disposition =
    input.outcome === 'passed'
      ? 'passed'
      : input.outcome === 'cleared'
        ? input.enforcement === 'informational'
          ? 'informational-cleared'
          : 'advisory-cleared'
        : 'held';
  if (ids.size === 0) return undefined;
  const original = input.original;
  return [...ids].map((gateId) =>
    projectGate({
      gateId,
      reported: reported.find((entry) => entry.gateId === gateId),
      semantic: semantic.find((entry) => entry.gateId === gateId),
      structuralFailure: gateId === PHASE_GUARD_GATE_ID ? input.structuralFailure : undefined,
      leftFailing: leftFailing.includes(gateId),
      review,
      original,
      disposition,
      timestamp: input.timestamp,
    })
  );
}

/** Operational clearing is independent of the effective grade, including advisory FAIL. */
export function projectVerdictDetection(
  verdict: ParsedGateVerdict,
  outcome: string,
  nodeId: string
): {
  readonly verdict: 'PASS' | 'FAIL';
  readonly source: ParsedGateVerdict['source'];
  readonly nodeId: string;
  readonly rationale: string;
  readonly pattern?: string;
  readonly outcome: 'cleared' | 'pending';
} {
  return {
    verdict: verdict.verdict,
    source: verdict.source,
    nodeId,
    rationale: verdict.rationale,
    ...(verdict.detectedPattern !== undefined ? { pattern: verdict.detectedPattern } : {}),
    outcome: outcome === 'passed' || outcome === 'cleared' ? 'cleared' : 'pending',
  };
}

/** Only an accepted skip event creates this server-only action receipt, before review clearing. */
export function projectReviewActionDetection(
  review: GateReview,
  event: ReviewEvent,
  stepNumber: number
):
  | {
      readonly action: 'skip';
      readonly source: 'gate_action';
      readonly nodeId: string;
      readonly stepNumber: number;
      readonly at: number;
      readonly review: GateReview;
    }
  | undefined {
  return event.type === 'gate_action' && event.action === 'skip'
    ? {
        action: 'skip',
        source: 'gate_action',
        nodeId: review.nodeId,
        stepNumber,
        at: event.at,
        review: structuredClone(review),
      }
    : undefined;
}

/** An operational bypass carries server facts, never an evaluated PASS or FAIL. */
export function projectBypassSummaries(
  receipt: NonNullable<ReturnType<typeof projectReviewActionDetection>>
): GateVerdictSummary[] {
  const { review } = receipt;
  const {
    nodeId,
    kind,
    phase,
    gateIds,
    structuralGateIds,
    createdAt,
    attemptCount,
    maxAttempts,
    semanticContext,
    checkResults,
    gateTiers,
    reviewedOutput,
    metadata,
  } = review;
  const bypassReview = structuredClone({
    nodeId,
    kind,
    phase,
    gateIds,
    structuralGateIds,
    createdAt,
    attemptCount,
    maxAttempts,
    semanticContext,
    checkResults,
    gateTiers,
    reviewedOutput,
    metadata,
  });
  return gateIds.map((gateId) => {
    const definition =
      semanticContext === undefined
        ? undefined
        : resolveFrozenReviewDefinition(semanticContext, gateId);
    const logicalGateId = definition?.definition['id'];
    const target = semanticContext?.target;
    return {
      gateId,
      verdict: 'BYPASS',
      disposition: 'bypassed',
      source: receipt.source,
      timestamp: receipt.at,
      attempt: attemptCount,
      rationale: skippedOnStepSentence('gate review', { by: 'gate_action' }),
      bypassReview,
      ...(semanticContext !== undefined &&
      definition !== undefined &&
      target !== undefined &&
      typeof logicalGateId === 'string'
        ? {
            reviewBinding: {
              gate_id: logicalGateId,
              node_id: semanticContext.nodeId,
              attempt_id: semanticContext.attemptId,
              definition_digest: definition.definitionDigest,
              target_digest: target.digest,
            },
          }
        : {}),
    };
  });
}

/**
 * The entry for a shell check let go with `gate_action:"skip"`. It carries the command and the runs
 * spent, never a PASS or FAIL: the check did not pass. PURE.
 */
export function projectShellCheckBypass(
  check: {
    readonly gateId: string;
    readonly shellVerify: { readonly command: string | readonly string[] };
    readonly attemptCount: number;
  },
  at: number
): GateVerdictSummary {
  return {
    gateId: check.gateId,
    verdict: 'BYPASS',
    disposition: 'bypassed',
    source: 'gate_action',
    attempt: check.attemptCount,
    timestamp: at,
    rationale: skippedOnStepSentence(
      { shellCheck: shellCommandText(check.shellVerify.command) },
      { by: 'gate_action' }
    ),
  };
}
