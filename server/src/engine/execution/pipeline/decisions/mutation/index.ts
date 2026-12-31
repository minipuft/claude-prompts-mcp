// @lifecycle canonical - Public exports for the P4 adaptive chain-mutation decision.

export { decideMutation, investigatedUnknownIds } from './mutation-policy.js';
export { describeMutation, investigationNode } from './describe-mutation.js';
export {
  decideInterrupt,
  isInterruptResolutionAction,
  isUnknownInterruptPending,
} from './interrupt-policy.js';

export { MAX_INSERTIONS_PER_RUN, UNKNOWN_INTERRUPT_GATE_ID } from './types.js';
export type {
  ChainInterrupt,
  DecideInterruptInput,
  DecideMutationInput,
  InterruptResolutionAction,
  InterruptNodeSummary,
  InsertionDecision,
  MutationDecision,
  SkipDecision,
} from './types.js';
