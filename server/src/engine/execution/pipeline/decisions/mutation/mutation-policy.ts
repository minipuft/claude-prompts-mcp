// @lifecycle canonical - Sole owner of the P4 adaptive chain-mutation decision (insert + skip).

import { MAX_INSERTIONS_PER_RUN } from './types.js';

import type { ChainNode } from '#shared/types/chain-execution.js';
import type { UnknownLedgerEntry } from '#shared/types/chain-session.js';
import type {
  DecideMutationInput,
  InsertionDecision,
  MutationDecision,
  SkipDecision,
} from './types.js';

import { currentOrdinal, ordinalOf } from '#shared/utils/node-order.js';

/**
 * Decide what a step's typed unknown observations change about the run's remaining node list.
 *
 * Pure: no I/O, no mutation of `input`, no pipeline/context dependency, as the sibling decision
 * modules are (`gates/enforcement-mode.ts::resolveEnforcementMode`,
 * `injection/injection-decision-service.ts`). Stage 16 applies the answer; this function never
 * touches storage.
 *
 * The two halves are answered apart. One call inserts at most one investigation step, for the first
 * blocking unknown it declares. Every unknown it resolves as irrelevant gets an answer of its own,
 * a skip or the reason there is none, whatever the insertion half decided: the owner's ruling is
 * that a step marked irrelevant is skipped, and a resolution is sent once, so one left unanswered
 * here is lost for good. That a call may do both, and skip several, is the maker's choice.
 */
export function decideMutation(input: DecideMutationInput): MutationDecision {
  return { insertion: decideInsertion(input), skips: decideSkips(input) };
}

/**
 * The ledger's unknown ids a node of `origin` answers SINCE their current discovery (R127, R133,
 * R136) — the one comparison behind three questions: the per-unknown-id insertion cap and the
 * interrupt's "no investigation step" test (`'inserted'`), and the per-unknown-id remainder cap
 * (`'remainder'`, read by `ChainSessionStore.replaceRemainder`).
 *
 * A re-open is a new declaration (R122), so a node added before the unknown was resolved does
 * not answer it once it is re-opened. A node counts when it was added PAST the entry's
 * `discoveredAtStep` on the ledger's ordinal scale — see {@link addedAtOrdinal} for how each
 * origin states that. A node whose unknown is no longer in the ledger still counts for its id:
 * nothing re-declares an id the ledger does not hold without re-stamping it.
 */
export function investigatedUnknownIds(
  ledger: readonly UnknownLedgerEntry[],
  nodes: readonly ChainNode[],
  origin: 'inserted' | 'remainder'
): ReadonlySet<string> {
  const investigated = new Set<string>();
  nodes.forEach((node, index) => {
    const unknownId = node.originUnknownId;
    if (node.origin !== origin || unknownId === undefined) {
      return;
    }
    const entry = ledger.find((candidate) => candidate.id === unknownId);
    if (entry === undefined || addedAtOrdinal(node, index) > entry.discoveredAtStep) {
      investigated.add(unknownId);
    }
  });
  return investigated;
}

/**
 * When `node` came into the run, on the ordinal scale `discoveredAtStep` uses.
 *
 * An inserted node lands right after the node that declared its unknown, and nothing is ever
 * inserted at or before the node a run stands on, so its own ordinal is its stamp. A remainder is
 * not placed there — `append` adds it at the END of the run — so it carries the ordinal the run
 * stood on when it was accepted (`acceptedAtStep`, persisted as `accepted_at_step`), and it came
 * in at the first ordinal after that. A remainder without a stamp cannot be placed before any
 * discovery, so it reads as added after every one and keeps counting: the cap stays shut rather
 * than opening on a missing fact.
 */
function addedAtOrdinal(node: ChainNode, index: number): number {
  if (node.origin === 'remainder') {
    return node.acceptedAtStep === undefined ? Number.POSITIVE_INFINITY : node.acceptedAtStep + 1;
  }
  return index + 1;
}

/**
 * The run's insertion ceiling: the server cap, narrowed by any cap the submission declared.
 *
 * `Math.min` rather than `input.maxInsertions ?? MAX_INSERTIONS_PER_RUN`, so a declared value
 * larger than the server cap cannot widen it no matter how it got here. The IR validator already
 * rejects a widening `budget.maxInsertions` with `cap-exceeded`, but that validator runs on ONE
 * submission path and this function is the last place the ceiling is applied — a cap enforced
 * only at the door is a cap the next door does not have.
 */
function effectiveInsertionCap(input: DecideMutationInput): number {
  if (input.maxInsertions === undefined) {
    return MAX_INSERTIONS_PER_RUN;
  }
  return Math.min(MAX_INSERTIONS_PER_RUN, Math.max(0, input.maxInsertions));
}

/**
 * The insertion half: the FIRST `unknown_discovered` in `delta` whose ledger entry is blocking and
 * still open. Both are read off the entry, never the observation: the ledger has already resolved
 * the `blocking` default, and an unknown the same call also resolved needs no investigation.
 */
function decideInsertion(input: DecideMutationInput): InsertionDecision {
  if (input.currentNodeId === null) {
    // The run has advanced past its terminal node, so there is no node to insert after.
    return { kind: 'none', reason: 'no-trigger' };
  }

  for (const observation of input.delta) {
    if (observation.type !== 'unknown_discovered') {
      continue;
    }

    const entry = input.ledger.find((candidate) => candidate.id === observation.id);
    if (entry?.blocking !== true || entry.state !== 'active') {
      continue;
    }

    if (input.insertedUnknownIds.includes(observation.id)) {
      return { kind: 'none', reason: 'cap-reached' };
    }
    if (input.insertedCount >= effectiveInsertionCap(input)) {
      return { kind: 'none', reason: 'cap-reached' };
    }

    return {
      kind: 'insert_investigation',
      afterNodeId: input.currentNodeId,
      unknownId: observation.id,
      statement: observation.statement,
    };
  }

  return { kind: 'none', reason: 'no-trigger' };
}

/**
 * The skip half: one answer for each unknown this call resolved as irrelevant, in the order sent.
 *
 * An unknown the same call opened again is not irrelevant any more and is left out. A step two
 * unknowns name is skipped once, and the second answer says it already was.
 */
function decideSkips(input: DecideMutationInput): SkipDecision[] {
  const resolved = input.delta.flatMap((observation) =>
    observation.type === 'unknown_resolved' && observation.resolution === 'irrelevant'
      ? [observation.id]
      : []
  );
  const skipped = new Set(input.skippedNodeIds);
  return [...new Set(resolved)].flatMap((unknownId) => {
    const entry = input.ledger.find((candidate) => candidate.id === unknownId);
    if (entry?.state !== 'resolved' || entry.resolution !== 'irrelevant') return [];
    const decision = decideSkip(input, unknownId, entry.targetStepId, skipped);
    if (decision.kind === 'skip_node') skipped.add(decision.nodeId);
    return [decision];
  });
}

function decideSkip(
  { nodes, currentNodeId }: DecideMutationInput,
  unknownId: string,
  nodeId: string | undefined,
  skipped: ReadonlySet<string>
): SkipDecision {
  if (nodeId === undefined) return { kind: 'none', unknownId, reason: 'target-unnamed' };
  const ordinal = ordinalOf(nodes, nodeId);
  if (ordinal === -1) return { kind: 'none', unknownId, nodeId, reason: 'target-absent' };
  if (skipped.has(nodeId)) return { kind: 'none', unknownId, nodeId, reason: 'target-skipped' };
  // OQ-P4-2: strictly ahead of current. `currentOrdinal` is past the last node once the run has
  // finished, so a finished run answers `target-passed` for every step.
  if (ordinal <= currentOrdinal(nodes, currentNodeId)) {
    return { kind: 'none', unknownId, nodeId, reason: 'target-passed' };
  }
  return { kind: 'skip_node', unknownId, nodeId };
}
