// @lifecycle canonical - What a step of a saved run owes, for a reply that does not render the step.
/**
 * A pause, a claim, a run held past its last step and a refused verdict all say what a step owes
 * without showing it. They read the run here, so they ask for the call the step's own reply asks
 * for. A handed-off step's answer is asked for with the block the server requires on it.
 *
 * Pure functions over plain data.
 */

import { describeOpenReview } from './describe-review-for-render.js';
import { nextCallOf, resolveStepStanding, spentReviewTakesSkip } from './step-standing.js';
import { HANDOFF_RESULT_HEADING } from '../../../delegation/handoff-contract.js';

import type { GateReview } from '#shared/types/chain-execution.js';
import type { ChainSession } from '#shared/types/chain-session.js';
import type { OpenReviewFacts, StepStanding } from './step-standing.js';
import type { RunHolds } from '../../../delegation/detached.js';

import { ordinalOf } from '#shared/utils/node-order.js';

/** The part of a saved run this module reads. */
interface SavedRun {
  readonly state: Pick<ChainSession['state'], 'nodes'> &
    Partial<Pick<ChainSession['state'], 'stepStates'>>;
  readonly reviews?: ChainSession['reviews'];
  readonly pendingShellVerification?: ChainSession['pendingShellVerification'];
  readonly blueprint?: ChainSession['blueprint'];
}

/** What a step owes, and the call that answers it. */
interface SavedStep {
  readonly nodeId: string;
  readonly stepNumber: number;
  readonly standing: StepStanding;
  /** An exhausted review comes before every other hold: only its `gate_action` moves the step. */
  readonly reviewSpent: boolean;
  /** The fields the call carries beside `chain_id`, in words, to follow "send". */
  readonly call: string;
}

/** Whether the run hands `nodeId` to a worker, read off its plan or, for an added step, its node. */
function isDelegated(run: SavedRun, nodeId: string): boolean {
  const planned = run.blueprint?.parsedCommand.steps?.find(
    (step, index) => (step.nodeId ?? run.state.nodes[index]?.id) === nodeId
  );
  return (planned ?? run.state.nodes.find(({ id }) => id === nodeId))?.delegated === true;
}

/**
 * What an answer's call says about the verdict. Where no review is open yet, the run does not record
 * whether the step's reply asked for a verdict, so the words leave it to that reply, and say how to
 * see it: a client that claimed the run never received it.
 */
function describeVerdictSlot(asked: boolean, open: OpenReviewFacts | undefined): string {
  if (asked && open === undefined) {
    return (
      ", with your `gate_verdict` on it if the step's reply asked for one " +
      '(a call with `chain_id` alone shows that reply again)'
    );
  }
  return !asked || open?.oneAtATime === true
    ? ', with no `gate_verdict`'
    : ', with your `gate_verdict` on it in the same call';
}

/** Read what `nodeId` owes off the saved run. PURE. */
export function readSavedStep(run: SavedRun, nodeId: string): SavedStep {
  const review = run.reviews?.[nodeId];
  const open = review === undefined ? undefined : describeOpenReview(review);
  const saved = run.state.stepStates?.get(nodeId);
  const standing = resolveStepStanding({
    nodeId,
    // A check holds a step only over an answer it ran on.
    answered:
      run.pendingShellVerification?.nodeId === nodeId ||
      (saved?.state === 'completed' && !saved.isPlaceholder),
    pendingCheck: run.pendingShellVerification,
    review: open,
  });
  const { answer, verdict, action } = nextCallOf(standing);
  const reviewSpent = open?.exhausted === true;
  const block = isDelegated(run, nodeId)
    ? `, ending with its \`${HANDOFF_RESULT_HEADING}\` block (\`node: ${nodeId}\`)`
    : '';
  const answerCall =
    `${answer === 'new' ? 'its answer' : 'the whole corrected answer'} as \`user_response\`${block}` +
    describeVerdictSlot(verdict === true, open);
  const moves = spentReviewTakesSkip(standing)
    ? '`gate_action:"retry"` or `gate_action:"skip"`'
    : '`gate_action:"retry"`, then answer the step';
  const call =
    action === true || reviewSpent
      ? moves
      : answer === undefined
        ? 'your `gate_verdict` on the saved answer'
        : answerCall;
  return { nodeId, stepNumber: ordinalOf(run.state.nodes, nodeId), standing, reviewSpent, call };
}

/** Why the step still holds the run, for a sentence that goes on with {@link SavedStep.call}. PURE. */
export function describeSavedStep({ standing, reviewSpent }: SavedStep): string {
  if (reviewSpent) {
    const spent = 'its gate review has no attempts left';
    return standing === 'answer-due' ? `it has no answer, and ${spent}` : spent;
  }
  switch (standing) {
    case 'answer-due':
      return 'it still needs its answer';
    case 'check-failed':
      return 'its answer is saved, but its shell check has not passed';
    case 'check-spent':
      return 'its answer is saved, but its shell check has not passed and has no attempts left';
    case 'correction-due':
      return 'its saved answer has not passed its review';
    case 'sections-missing':
      return 'its saved answer lacks required sections';
    case 'review-open':
    case 'unjudged':
      return 'its saved answer awaits a `gate_verdict`';
  }
}

const heldByOwnReview = (review: GateReview): boolean => review.kind !== 'detached';

/**
 * The steps that hold a run open besides its detached nodes, read off the facts
 * `nodesHoldingRunOpen` reads, one entry per step. PURE.
 */
export function collectRunHolds(run: SavedRun): RunHolds {
  const reviews = Object.values(run.reviews ?? {}).filter(heldByOwnReview);
  const verifying = run.pendingShellVerification?.nodeId;
  const nodeIds = new Set([
    ...reviews.map((review) => review.nodeId),
    ...(verifying === undefined ? [] : [verifying]),
  ]);
  return [...nodeIds].map((nodeId) => {
    const step = readSavedStep(run, nodeId);
    const review = reviews.find((candidate) => candidate.nodeId === nodeId);
    return {
      stepNumber: step.stepNumber,
      ...(review === undefined
        ? {}
        : { review: review.kind === 'structural' ? ('structural' as const) : ('gate' as const) }),
      shellCheck: nodeId === verifying,
      why: describeSavedStep(step),
      call: step.call,
    };
  });
}

/** The step's saved answer waits for a verdict and nothing else comes first. PURE. */
export function isSavedAnswerOwedVerdict({ standing, reviewSpent }: SavedStep): boolean {
  return !reviewSpent && (standing === 'unjudged' || standing === 'review-open');
}
