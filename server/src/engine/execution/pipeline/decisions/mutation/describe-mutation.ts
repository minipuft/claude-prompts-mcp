// @lifecycle canonical - The investigation step a mutation inserts, and the log line of a decision.

import type { ChainMutation } from './types.js';

/**
 * Prompt id of the bundled investigation step the mutation policy inserts (OQ-P4-1).
 *
 * A real registry resource rather than a synthetic promptId: node rendering resolves promptId
 * through the prompt registry, so a synthetic id would need a special case in the render path.
 * Lives under a BUNDLED category (`resources/prompts/workflow/`) — the user-prompt categories
 * are gitignored, so a prompt authored into one of those would exist only on the machine that
 * created it and every other install would insert a node pointing at nothing.
 */
const INVESTIGATION_PROMPT_ID = 'investigate_unknown';

/** Longest statement fragment carried into an inserted node's step name. */
const INSERTED_STEP_NAME_STATEMENT_LIMIT = 60;

/** The node an `insert_investigation` decision adds to the run. PURE. */
export function investigationNode(
  decision: Extract<ChainMutation, { kind: 'insert_investigation' }>
): { stepName: string; promptId: string; origin: 'inserted'; unknownId: string } {
  return {
    stepName: buildInvestigationStepName(decision.statement),
    promptId: INVESTIGATION_PROMPT_ID,
    origin: 'inserted',
    unknownId: decision.unknownId,
  };
}

/** Human-legible step name for an inserted investigation node, statement truncated. */
function buildInvestigationStepName(statement: string): string {
  const trimmed = statement.trim();
  const fragment =
    trimmed.length > INSERTED_STEP_NAME_STATEMENT_LIMIT
      ? `${trimmed.slice(0, INSERTED_STEP_NAME_STATEMENT_LIMIT - 1)}…`
      : trimmed;
  return `Investigate: ${fragment}`;
}

/** One-line description of a decision, including the named reason when nothing fired. */
export function describeMutation(decision: ChainMutation): string {
  if (decision.kind === 'insert_investigation') {
    return `insert_investigation after ${decision.afterNodeId} for unknown ${decision.unknownId}`;
  }
  if (decision.kind === 'skip_node') {
    return `skip_node ${decision.nodeId} for unknown ${decision.unknownId}`;
  }
  return `none (${decision.reason})`;
}
