// @lifecycle canonical - What a gate review's render reads off the review record.
/**
 * Review render facts.
 *
 * A gate review re-renders the step it grades, and that render reads the review in two places:
 * which step it grades and which gates it names (before the body), and what the attempts so far
 * left behind — retry hints, the last recorded reasoning, the retry budget (after it). Both reads
 * are decided here, from the record `ChainSession.reviews[nodeId]` holds, so the executor that
 * renders the template owns no review semantics of its own.
 *
 * The same module projects the frozen semantic protocol of a review (judge review, action,
 * resume), the structured verdict template and the fallback gate guidance. A semantic review's
 * instructions render once per reply, in the review call to action; the step render and the
 * chain footer carry a one-line pointer to them instead.
 *
 * Pure: reads the review it is given, writes nothing.
 */

import { missingReviewCheckEvidence } from './ground-truth-coverage.js';
import { projectFrozenReview } from './semantic-review-context.js';
import { spentReviewTakesSkip } from './step-standing.js';
import {
  PHASE_GUARD_GATE_ID,
  standingStructuralFailures,
} from './structural-review-composition.js';
import {
  composeJudgeReviewPrompt,
  JUDGE_OUTPUT_PLACEHOLDER,
} from '../../../../gates/core/review-utils.js';
import { GATE_ATTESTATION_LINE } from '../../../../gates/guidance/GateGuidanceRenderer.js';
import { renderSemanticReviewPrompt } from '../../../../gates/judge/judge-prompt-builder.js';
import {
  describeHandoffTrailer,
  HANDOFF_RESULT_HEADING,
  withHandoffTrailer,
} from '../../../delegation/handoff-contract.js';

import type {
  GateReview,
  GateCheckResult,
  GateReviewPrompt,
  PendingGateReview,
} from '#shared/types/chain-execution.js';
import type { FrozenReviewProjection } from './semantic-review-context.js';
import type { OpenReviewFacts, StepStanding } from './step-standing.js';
import type { GateTier } from '../../../../gates/core/gate-tier.js';
import type { JudgeReviewMetadata } from '../../../../gates/core/review-utils.js';

/** What a gate review's render reads off the review. */
export interface ReviewRenderFacts {
  readonly protocol: FrozenReviewProjection;
  /** The node the review grades — the step whose template the review re-renders. */
  readonly nodeId: string;
  /**
   * The graded step's position, recorded on the review or on one of its prompts. Only a step
   * list that carries no node ids is resolved by it.
   */
  readonly stepIndex?: number;
  /** The review's own gate ids, in recorded order. */
  readonly gateIds: readonly string[];
  /** Gate ids the review's prompts or metadata name explicitly (inline gates). */
  readonly explicitGateIds: readonly string[];
  /** A previous attempt was graded: the render abbreviates the task it already showed. */
  readonly isRetry: boolean;
  /** Every section the saved answer still fails, else at most three retry hints, in order. */
  readonly retryHints: readonly string[];
  /** The last recorded reasoning, when it is short enough to quote. */
  readonly lastReasoning?: string;
  /** Present once the attempts are spent: what spent them. */
  readonly exhausted?: { readonly summary: string };
}

/** Why a review asks for the answer again, shared by every reply that does. */
export const SECTION_CHECK_FAILED = 'The saved answer does not pass its section check.';
/** What a PASS over missing sections is told, since the review counts it as a FAIL. */
export const PASS_NOT_SETTLED = 'Your PASS did not settle this step.';
/**
 * What a render after a FAIL carries in place of the task it already showed. It says where both
 * are, because neither the task nor the answer is in that reply.
 */
export const RETRY_TASK_POINTER =
  '## Review Context\n\nThe task has not changed. Its text is in the reply that first showed this ' +
  'step, and the answer under review is the last one you sent for it.';
/** The slot a resume fence shows where that answer goes. */
export const CORRECTED_ANSWER_SLOT = '<the whole corrected answer>';

const MAX_RENDERED_HINTS = 3;
const MAX_QUOTED_REASONING = 200;

/** Read what a gate review's render needs off `review`. PURE. */
export function describeReviewForRender(review: GateReview): ReviewRenderFacts {
  const stepIndex =
    stepIndexOf(review.metadata) ??
    review.prompts.map((prompt) => stepIndexOf(prompt.metadata)).find((i) => i !== undefined);
  const latest = review.history?.[review.history.length - 1];
  return {
    nodeId: review.nodeId,
    protocol: projectFrozenReview(review),
    ...(stepIndex !== undefined ? { stepIndex } : {}),
    gateIds: review.gateIds,
    explicitGateIds: [
      ...review.prompts.flatMap((prompt) => [prompt.gateId, ...inlineGateIdsOf(prompt.metadata)]),
      ...inlineGateIdsOf(review.metadata),
    ].filter(isGateId),
    isRetry: review.attemptCount > 0,
    retryHints: (review.retryHints ?? []).slice(
      0,
      Math.max(MAX_RENDERED_HINTS, standingStructuralFailures(review).length)
    ),
    ...(latest?.reasoning !== undefined &&
    latest.reasoning.length > 0 &&
    latest.reasoning.length < MAX_QUOTED_REASONING
      ? { lastReasoning: latest.reasoning }
      : {}),
    ...(review.attemptCount >= review.maxAttempts
      ? { exhausted: { summary: describeSpentAttempts(review) } }
      : {}),
  };
}

/**
 * What `review` takes next about an answer the run already saved. Capture and the review lifecycle
 * decide by the same fields: `semanticContext.target` is the answer a review holds, and a PASS
 * sent alone needs a passing recorded result for every check. PURE.
 */
export function describeOpenReview(review: PendingGateReview): OpenReviewFacts {
  const issued = review.semanticContext;
  const oneAtATime =
    review.kind === 'detached' || projectFrozenReview(review).submission !== 'verdict-only';
  // A review opened over an answer saved before it, as a skipped check leaves it, holds no target
  // either. Nothing failed there: a verdict alone settles it unless the review must capture first.
  const failedBefore = (review.history?.length ?? 0) > 0 || review.attemptCount > 0;
  const holdsNoAnswer = issued !== undefined && issued.target === undefined;
  return {
    exhausted: review.phase === 'exhausted',
    attempted: review.attemptCount > 0,
    answerDue:
      review.phase === 'awaiting-replacement' ||
      (holdsNoAnswer && (failedBefore || oneAtATime)) ||
      issued?.target?.failed === true ||
      missingReviewCheckEvidence(review).length > 0 ||
      (review.checkResults ?? []).some((result) => !result.passed),
    oneAtATime,
    sectionsMissing: standingStructuralFailures(review).length > 0,
  };
}

/**
 * What spent a review's attempts: the gates its last FAIL left failing. A review stored before the
 * verdict recorded them names every gate it holds. PURE.
 */
export function describeSpentAttempts(
  review: Pick<GateReview, 'gateIds' | 'history' | 'maxAttempts' | 'prompts'>
): string {
  const lastFail = review.history?.filter((entry) => entry.status === 'fail').at(-1);
  const failed = gateLabels(lastFail?.failedGateIds ?? review.gateIds, review.prompts);
  return failed.length > 0
    ? `The following gates failed after ${review.maxAttempts} attempts: **${failed.join(', ')}**`
    : `The review failed after ${review.maxAttempts} attempts. Its last verdict was FAIL and named no gate that failed.`;
}

/**
 * The sections a review's render appends after the gate guidance, in render order. PURE.
 *
 * @param inlineGateFocus an inline gate triggered the review, so its fix comes first
 * @param standing where the reviewed step stands: with no answer saved, `skip` is not offered
 */
export function renderReviewSupplements(
  facts: ReviewRenderFacts,
  inlineGateFocus: boolean,
  standing: StepStanding
): string[] {
  // An exhausted review takes only a `gate_action` and lists no criteria (P6.45), so it carries
  // no fix line, no hint and no quoted review that could name a criterion it dropped (R165).
  if (facts.exhausted !== undefined) {
    const skippable = spentReviewTakesSkip(standing);
    return [
      `\n## ⚠️ Retry Limit Reached\n\n` +
        `${facts.exhausted.summary}\n\n` +
        `### Choose an action:\n\n` +
        `| Action | Description |\n` +
        `|--------|-------------|\n` +
        `| \`gate_action: "retry"\` | Reset retry count and ${skippable ? 'try again with improvements' : 'answer the step; no answer is saved yet'} |\n` +
        (skippable
          ? `| \`gate_action: "skip"\` | Skip this gate check and continue the chain |\n`
          : '') +
        `| \`gate_action: "abort"\` | Stop chain execution entirely |\n\n` +
        `**To continue**, include one of the above in your next call.`,
    ];
  }
  const sections: string[] = [];
  const pointer = semanticReviewPointer(facts.protocol);
  if (pointer !== undefined) sections.push(pointer);
  if (inlineGateFocus) {
    sections.push(
      '**Inline Gate Priority:** These inline gates triggered the review. Fix them before checking framework standards.'
    );
  }
  if (facts.retryHints.length > 0) {
    const heading = inlineGateFocus ? '**Inline Fix Guidance:**' : '**Improvements Needed:**';
    sections.push(`${heading}\n` + facts.retryHints.map((hint) => `- ${hint}`).join('\n'));
  }
  // A semantic failure records the same sentence as its hint and its reasoning; quote it once.
  if (facts.lastReasoning !== undefined && !facts.retryHints.includes(facts.lastReasoning)) {
    sections.push(`**Last Review:** ${facts.lastReasoning}`);
  }
  return sections;
}

/**
 * What a reply calls each gate: the section check by what it checks, a typed sentence by the
 * sentence, and any other gate by its id, which is the name its author gave it. The generated id of
 * a typed sentence is shown only where a call has to send it back. PURE.
 */
export function gateLabels(
  gateIds: readonly string[],
  prompts: readonly GateReviewPrompt[] = []
): string[] {
  const byId = buildPromptLookup(prompts);
  return gateIds.map((id) => {
    if (id === PHASE_GUARD_GATE_ID) return 'required sections';
    const sentence = id.startsWith('temp_') ? byId.get(id)?.criteriaSummary : undefined;
    return sentence === undefined || sentence === '' ? id : `"${sentence}"`;
  });
}

/** A 0-based step index recorded as `stepIndex`/`step_index`, or 1-based as `stepNumber`. */
function stepIndexOf(metadata: Record<string, unknown> | undefined): number | undefined {
  if (metadata === undefined) return undefined;
  const directIndex = metadata['stepIndex'] ?? metadata['step_index'];
  if (typeof directIndex === 'number' && Number.isFinite(directIndex)) return directIndex;
  const stepNumber = metadata['stepNumber'] ?? metadata['step_number'];
  if (typeof stepNumber === 'number' && Number.isFinite(stepNumber)) {
    return stepNumber > 0 ? stepNumber - 1 : 0;
  }
  return undefined;
}

/** The gate ids a metadata record lists as `inlineGateIds`/`inline_gate_ids`. */
function inlineGateIdsOf(metadata: Record<string, unknown> | undefined): string[] {
  const value = metadata?.['inlineGateIds'] ?? metadata?.['inline_gate_ids'];
  return Array.isArray(value) ? value.filter(isGateId) : [];
}

function isGateId(entry: unknown): entry is string {
  return typeof entry === 'string' && entry.trim().length > 0;
}

/** Frozen routing only; requested configuration supplies no observed model identity. */
export function describeFrozenJudgeReview(
  protocol: FrozenReviewProjection
): JudgeReviewMetadata | undefined {
  if (protocol.exhausted === true) return undefined;
  if (
    protocol.definitions === undefined ||
    protocol.submission === 'unavailable' ||
    protocol.submission === 'capture-first' ||
    protocol.submission === 'correct-first'
  )
    return undefined;
  const gates = protocol.definitions
    .filter((gate) => gate.evaluation?.mode === 'judge')
    .map((gate) => ({
      id: gate.id,
      name: gate.name,
      type: gate.type,
      description: gate.description,
      guidance: gate.guidance,
      evaluation: gate.evaluation,
    }));
  if (gates.length === 0) return undefined;
  const composed = composeJudgeReviewPrompt(
    gates,
    protocol.capturedOutput ?? JUDGE_OUTPUT_PLACEHOLDER,
    protocol.semanticReviews
  );
  return {
    judgePrompt: composed.judgePrompt,
    judgeGateIds: composed.judgeGateIds,
    ...(composed.modelHint === undefined ? {} : { modelHint: composed.modelHint }),
  };
}

/** The admitted next action, separate from the report grade and from new work. */
function semanticReviewAction(protocol: FrozenReviewProjection): string | undefined {
  if (protocol.exhausted === true && protocol.submission !== 'verdict-only')
    return 'The retry limit is reached. Choose gate_action: retry, skip or abort; no verdict is accepted.';
  switch (protocol.submission) {
    case 'verdict-only':
      return undefined;
    case 'unavailable':
      return `Semantic review unavailable: ${protocol.reason ?? 'issued authority unavailable'}. No verdict can be accepted. Restore valid server review authority.`;
    case 'capture-first':
      return 'Capture the node output with user_response alone, without a verdict. Then submit the report against the server-issued captured binding.';
    case 'correct-first':
      return `${SECTION_CHECK_FAILED} Send the whole corrected answer as user_response alone, without a verdict. It replaces the saved answer and spends no attempt; its content is reviewed once the sections pass.`;
    case 'report':
      return 'Submit the structured gate_verdict report only. Omit user_response, or repeat identical canonical whole bytes. To change work, submit FAIL against the captured output first, then capture the replacement in a separate call after renewal.';
  }
}

/**
 * The line a review's step render carries in place of the semantic instructions, which the
 * review call to action renders after it. An exhausted review has no call to action, so its own
 * one-line action stands in. PURE.
 */
function semanticReviewPointer(protocol: FrozenReviewProjection): string | undefined {
  const action = semanticReviewAction(protocol);
  if (action === undefined) return undefined;
  if (protocol.exhausted === true) return action;
  return '**Semantic review:** its instructions and resume call are in the review section below.';
}

/** An answer slot on the footer's one line, where a delegated step's block cannot be shown whole. */
export function answerSlotLine(slot: string, workerToken: string | undefined): string {
  return workerToken === undefined
    ? slot
    : slot.replace(/>$/, `, ending with ${HANDOFF_RESULT_HEADING} and node: ${workerToken}>`);
}

/**
 * The chain footer's resume line for a semantic review: one line, because the review call to
 * action in the same reply carries the instructions and the full resume fence. PURE.
 */
export function semanticResumePointer(
  review: PendingGateReview | undefined,
  chainId: string,
  workerToken?: string
): string | undefined {
  if (review === undefined) return undefined;
  const protocol = projectFrozenReview(review);
  const action = semanticReviewAction(protocol);
  if (action === undefined) return undefined;
  if (protocol.exhausted === true) return action;
  switch (protocol.submission) {
    case 'capture-first':
      return `Next: chain_id=${JSON.stringify(chainId)}, user_response="<complete node output>"`;
    case 'correct-first':
      return `Next: chain_id=${JSON.stringify(chainId)}, user_response="${answerSlotLine(CORRECTED_ANSWER_SLOT, workerToken)}"`;
    case 'report':
      return `Next: chain_id=${JSON.stringify(chainId)}, gate_verdict=<the structured report from the Resume block above>`;
    default:
      return 'Next: no verdict can be accepted until the semantic review above is available.';
  }
}

/**
 * How a resume call reaches a review that is not the run's current step. A detached node's
 * verdict is routed by the trailer it carries as user_response, so the ordinary "omit
 * user_response" action would route it nowhere; the route supplies each call's user_response and
 * the sentence that replaces the ordinary action.
 */
export interface ReviewResumeRoute {
  /** The user_response of a verdict call. */
  readonly verdictResponse: string;
  /** The user_response of a call that captures the output under review. */
  readonly captureResponse: string;
  /** Replaces the ordinary action while a report is admitted. */
  readonly reportAction: string;
  /** Replaces the ordinary action while the output under review is not yet captured. */
  readonly captureAction: string;
}

/** The admitted next action, worded for `route` or a delegated step's worker. PURE. */
function routedReviewAction(
  protocol: FrozenReviewProjection,
  route: ReviewResumeRoute | undefined,
  workerToken: string | undefined
): string | undefined {
  const action = semanticReviewAction(protocol);
  if (action === undefined || protocol.exhausted === true) return action;
  if (route === undefined) {
    const asksForAnswer =
      protocol.submission === 'correct-first' || protocol.submission === 'capture-first';
    return asksForAnswer ? `${action}${describeHandoffTrailer(workerToken)}` : action;
  }
  if (protocol.submission === 'report') return route.reportAction;
  if (protocol.submission === 'capture-first') return route.captureAction;
  return action;
}

function renderFrozenReviewInstructions(
  protocol: FrozenReviewProjection,
  action = semanticReviewAction(protocol)
): string {
  if (action === undefined) return '';
  // Nothing is judged until the sections are there, so the rubric waits for the corrected answer.
  if (protocol.exhausted === true || protocol.submission === 'correct-first') return action;
  const requested =
    protocol.definitions?.map((gate) => ({ gate_id: gate.id, evaluation: gate.evaluation })) ?? [];
  return [
    renderSemanticReviewPrompt(protocol.semanticReviews),
    requested.length === 0
      ? ''
      : `Requested evaluator configuration (not observed reviewer identity):\n${JSON.stringify(requested, null, 2)}`,
    protocol.capturedOutput === undefined
      ? ''
      : `Server-captured output under review:\n\`\`\`\`\n${protocol.capturedOutput}\n\`\`\`\``,
    action,
  ]
    .filter((part) => part !== '')
    .join('\n\n');
}

/**
 * A semantic review's instructions and resume fence, for the one review call to action a reply
 * carries: the ordinary review, the blocked reply, the single-prompt gate action, or a detached
 * node's reply. A detached node passes its `route`, so its one fence carries the routing trailer;
 * a delegated step the run waits on passes its `workerToken`, so a request for its answer names the
 * block that answer ends with. The capture slot itself stays bare: `hooks/lib/session_state.py`
 * matches it to tell that a capture is due.
 */
export function semanticReviewResume(
  review: PendingGateReview | undefined,
  chainId: string,
  route?: ReviewResumeRoute,
  workerToken?: string
): string | undefined {
  if (review === undefined) return undefined;
  const protocol = projectFrozenReview(review);
  const action = routedReviewAction(protocol, route, workerToken);
  if (action === undefined) return undefined;
  if (protocol.exhausted === true) return action;
  if (protocol.submission === 'unavailable') return action;
  const form = buildVerdictForm(
    review.gateIds,
    review.prompts,
    new Map(Object.entries(review.gateTiers ?? {})),
    new Map((review.checkResults ?? []).map((result) => [result.gateId, result])),
    protocol
  );
  const args =
    protocol.submission === 'correct-first'
      ? `user_response="${withHandoffTrailer(CORRECTED_ANSWER_SLOT, workerToken)}"`
      : protocol.submission === 'capture-first'
        ? `user_response="${route?.captureResponse ?? '<complete node output>'}"`
        : [
            `gate_verdict=${form.template}`,
            ...(route === undefined ? [] : [`user_response="${route.verdictResponse}"`]),
          ].join('\n');
  return `${renderFrozenReviewInstructions(protocol, action)}\n\nResume:\n\n\`\`\`\nchain_id=${JSON.stringify(chainId)}\n${args}\n\`\`\`${afterForm(form)}`;
}

/**
 * Max check-tier gates given a `per_gate` slot in the verdict template.
 *
 * Bounds the collected CHECK entries only — reminder-tier gates never count against this cap,
 * since they render once in the `reminders` field rather than one `per_gate` entry each. The full
 * `gateIds` list is still walked in original order so a run of leading reminders cannot push a
 * later check off the template before it is even considered.
 */
const MAX_GATE_VERDICT_ENTRIES = 10;

/**
 * Builds the structured `gate_verdict` template keyed to actual gate names.
 *
 * Offered ahead of the string template because a structured submission is
 * validated by the tool schema and cannot be malformed, whereas the string
 * form is a format the model has to reproduce and the server then reads back
 * with five fallback regexes. Advertising the fragile form first would keep
 * steering clients into the path that can fail.
 *
 * Laid out as the call's own object. Rationale placeholders are single-line,
 * which is what the schema requires.
 *
 * The judgment is left open: `overall`, an unrecorded check's `passed` and `satisfied` carry
 * no answer, so the form sent back untouched is refused by the schema. A form that arrived
 * reading PASS, every reminder already satisfied, was accepted as sent (measured 2026-12-29).
 *
 * A module function, not a method: a detached node's review renders the same template from
 * `StepResponseCaptureStage`, which holds no assembler.
 */
export function buildVerdictForm(
  gateIds: readonly string[],
  prompts: readonly GateReviewPrompt[],
  tiers: ReadonlyMap<string, GateTier>,
  checkResults: ReadonlyMap<string, GateCheckResult>,
  protocol?: FrozenReviewProjection
): VerdictForm {
  if (
    protocol?.exhausted === true ||
    protocol?.submission === 'capture-first' ||
    protocol?.submission === 'correct-first' ||
    protocol?.submission === 'unavailable'
  ) {
    return { template: '', gates: [], reminderGuide: '' };
  }
  const promptMap = buildPromptLookup(prompts);

  const entries: string[] = [];
  const reminderIds: string[] = [];

  // Walk the FULL advertised list, not a pre-sliced prefix: slicing before the walk let a run
  // of leading reminders push a later check off the template before it was ever considered.
  // The cap binds only the collected check entries (below); reminders are never counted against
  // it because they render once in the `reminders` field rather than one `per_gate` slot each.
  gateIds.forEach((gateId, position) => {
    const semantic = protocol?.semanticReviews.find((review) => review.gateId === gateId);
    // The index is the gate's place in the ORIGINAL list, not its place among the entries:
    // `parseGateVerdicts` matches `[n]` back to the advertised gate list, so renumbering the
    // survivors after reminders are dropped (or a check is capped out) would point every
    // verdict at the wrong gate.
    const index = position + 1;
    if (semantic === undefined && (tiers.get(gateId) ?? 'check') === 'reminder') {
      reminderIds.push(gateId);
      return;
    }
    if (semantic === undefined && entries.length >= MAX_GATE_VERDICT_ENTRIES) {
      return;
    }
    // The server grades the section check; the reviewer has nothing to answer for it.
    if (gateId === PHASE_GUARD_GATE_ID && semantic === undefined && !promptMap.has(gateId)) return;

    const prompt = promptMap.get(gateId);
    const label = prompt?.gateName ?? gateId;
    // Criteria carry the reviewer's actual checklist; dropping them would
    // make the structured form less informative than the string form it
    // replaces. Quotes are escaped because this lands inside a JSON string.
    const criteria = prompt?.criteriaSummary;
    const suffix = criteria != null && criteria.length > 0 ? ` — ${criteria}` : '';
    // A recorded result is the engine's, so the template states it rather than asking for it
    // — a slot the model fills is a slot it can fill wrongly, and the processor refuses a PASS
    // over a recorded failure anyway. `<why>` survives only where nothing ran yet.
    const recorded = checkResults.get(gateId);
    const slot = recorded !== undefined ? `<recorded: ${recorded.summary}>` : '<why>';
    const rationale = `${label}${suffix}: ${slot}`.replace(/"/g, '\\"');
    const passed = recorded?.passed ?? 'true|false';
    if (semantic?.binding !== undefined) {
      entries.push(
        '    ' +
          JSON.stringify({
            index,
            passed: false,
            rationale: '<evidence-grounded assessment>',
            evaluation: {
              binding: semantic.binding,
              observations: semantic.criteria.map((criterion) => ({
                criterion_id: criterion.id,
                state: 'insufficient_evidence',
                evidence: [],
                rationale: '<assessment with captured evidence>',
              })),
            },
          })
      );
    } else {
      entries.push(`    {"index": ${index}, "passed": ${passed}, "rationale": "${rationale}"}`);
    }
  });

  const perGate = entries.length > 0 ? `,\n  "per_gate": [\n${entries.join(',\n')}\n  ]` : '';
  // One field for every reminder, never one entry each. The ids are listed beside the form, with
  // what each one asks, rather than inside `satisfied`: that list is the reviewer's to fill.
  const reminders =
    reminderIds.length > 0 ? `,\n  "reminders": {"satisfied": [], "not_applicable": []}` : '';
  // A semantic report starts at FAIL and `insufficient_evidence`: its default refuses, not passes.
  const overall = protocol?.submission === 'report' ? 'FAIL' : 'PASS|FAIL';
  return {
    template: `{\n  "overall": "${overall}",\n  "rationale": "<overall assessment>"${perGate}${reminders}\n}`,
    gates: gateLabels(
      gateIds.filter((id) => id !== PHASE_GUARD_GATE_ID),
      prompts
    ),
    reminderGuide: renderReminderGuide(reminderIds, promptMap),
  };
}

/** The reminder guide as its own paragraph below the form, or nothing. */
export function afterForm(form: VerdictForm): string {
  return form.reminderGuide === '' ? '' : `\n\n${form.reminderGuide}`;
}

/**
 * The one-line form for a `Next:` line, asking for the same fields as the full form. A step with
 * reminder gates asks for `reminders` too: a line without it was sent as printed and history held
 * nothing about them.
 */
export function inlineVerdictForm(asksReminders: boolean): string {
  const reminders = asksReminders ? ', "reminders": {"satisfied": [], "not_applicable": []}' : '';
  return `{"overall": "PASS|FAIL", "rationale": "<why>"${reminders}}`;
}

/** The ids `reminders` takes, each beside the name the step's guidance prints it under. */
export function reminderIdLine(reminders: readonly NamedReminder[]): string {
  const ids = reminders.map(({ id, name }) =>
    name === '' || name === id ? `\`${id}\`` : `\`${id}\` (${name})`
  );
  return (
    'Reminders: add an id to `satisfied` only if your output meets it, or to `not_applicable` ' +
    `as \`{"id", "reason"}\`: ${ids.join(', ')}`
  );
}

/** A reminder gate as a step's reply names it. */
export interface NamedReminder {
  readonly id: string;
  readonly name: string;
}

/** The verdict object to fill in, and the text that goes with it wherever it is shown. */
export interface VerdictForm {
  readonly template: string;
  /** The gates it grades, as a reply names them; not the section check, which the server runs. */
  readonly gates: readonly string[];
  /** What each reminder id asks and how to answer it; empty when the review has no reminder. */
  readonly reminderGuide: string;
}

/** How to answer `overall`, for a reply that ends on the form. */
export const OVERALL_VERDICT_GUIDE =
  'PASS only if every gate is met. Otherwise set `"overall": "FAIL"` and say what needs ' +
  'improvement. Rationales are single-line.';

/**
 * Pairs each reminder id with what it asks. A typed sentence has no name of its own: it registers
 * under a generated `temp_…` id, or under the id the caller typed before it, which is its name
 * again. Neither says what it asks, so its label is the sentence; every other gate has a name.
 */
function renderReminderGuide(
  reminderIds: readonly string[],
  prompts: ReadonlyMap<string, GateReviewPrompt>
): string {
  if (reminderIds.length === 0) return '';
  const lines = reminderIds.map((id) => {
    const prompt = prompts.get(id);
    const name = prompt?.gateName;
    const unnamed = id.startsWith('temp_') || name === undefined || name === '' || name === id;
    const label = unnamed ? prompt?.criteriaSummary : name;
    return label === undefined || label === '' || label === id
      ? `- \`${id}\``
      : `- \`${id}\`: ${label}`;
  });
  return [
    'Nothing but your own reading checks these reminders. Add an id to `satisfied` only if the ' +
      'output meets it, or to `not_applicable` as `{"id", "reason"}`. If the output misses one, ' +
      'the verdict is FAIL: leave its id out and name it in the rationale.',
    '',
    ...lines,
  ].join('\n');
}

/**
 * Builds a lookup map from gate ID to its review prompt.
 */
function buildPromptLookup(prompts: readonly GateReviewPrompt[]): Map<string, GateReviewPrompt> {
  const map = new Map<string, GateReviewPrompt>();
  for (const prompt of prompts) {
    if (prompt.gateId != null && prompt.gateId.length > 0) {
      map.set(prompt.gateId, prompt);
    }
  }
  return map;
}

/** Existing fallback wording consumes classification facts without loading a catalog. */
export function renderFallbackGateGuidance(
  inlineGateIds: readonly string[],
  frameworkGateIds: readonly string[],
  inlineGuidanceText?: string
): string {
  const hasInlineGuidance =
    inlineGateIds.length > 0 || Boolean(inlineGuidanceText && inlineGuidanceText.trim().length > 0);
  const filteredFrameworkGateIds = hasInlineGuidance
    ? frameworkGateIds.filter((id) => id === 'framework-compliance')
    : frameworkGateIds;
  const sections: string[] = ['\n\n---\n\n##  Quality Enhancement Gates'];

  if (inlineGateIds.length > 0 || (inlineGuidanceText && inlineGuidanceText.trim().length > 0)) {
    sections.push('\n\n###  Inline Gates (PRIMARY)\n');
    if (inlineGuidanceText && inlineGuidanceText.trim().length > 0) {
      sections.push(inlineGuidanceText.trim());
    }
    if (inlineGateIds.length > 0) {
      sections.push('\n\n' + inlineGateIds.map((id) => `- ${id}`).join('\n'));
    }
  }

  if (filteredFrameworkGateIds.length > 0) {
    sections.push('\n\n---\n\n###  Framework Standards');
    sections.push('\n\n' + filteredFrameworkGateIds.map((id) => `- ${id}`).join('\n'));
  }

  sections.push('\n\n' + GATE_ATTESTATION_LINE);
  sections.push('---');

  return sections.join('');
}
