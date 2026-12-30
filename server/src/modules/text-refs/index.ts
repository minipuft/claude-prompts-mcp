// @lifecycle canonical - Barrel exports for text reference utilities.
/**
 * Text Reference System (Canonical Chain Step Store)
 *
 * Provides a single source of truth for chain step results so every pipeline
 * stage, session manager, and template renderer reads from the same snapshot.
 */

import type { Logger } from '#shared/types/index.js';

import { NAMED_OUTPUT_NAMESPACE, UNANSWERED_STEPS } from '#shared/utils/constants.js';

type StoredStepResult = {
  content: string;
  timestamp: number;
  /**
   * Position the step held when its result was stored.
   *
   * Kept alongside the node-id key rather than used as the key: identity is what survives a
   * reordered or extended chain, but the *rendered* contract (`stepN_result`,
   * `previous_step_results`) is positional and templates already depend on those names.
   */
  ordinal: number;
  metadata?: Record<string, any>;
};

/** What a template reads for a step that has no answer, such as a detached one not yet reported. */
function unansweredStepNotice(stepNumber: number): string {
  return `**[CONTEXT PENDING]**: Step ${stepNumber} has not reported an answer yet. Proceed without it.`;
}

export class TextReferenceStore {
  private readonly logger: Logger;
  /**
   * sessionId -> nodeId -> result. Node-keyed since P3 Tier 2; was step-number-keyed.
   *
   * Keyed by the run's SESSION id, never its chain id (R107): two scopes can each hold a session
   * on one run chain id, and a chain-id key let them read and overwrite each other's
   * `stepN_result`. In memory only; nothing persists or restores it.
   */
  private readonly chainStepResults: Record<string, Record<string, StoredStepResult>> = {};
  /**
   * sessionId -> outputMapping key -> the publishing step's whole content.
   *
   * Rendered under the reserved {@link NAMED_OUTPUT_NAMESPACE} object, never spread flat —
   * see {@link buildChainVariables}.
   */
  private readonly namedOutputs: Record<string, Record<string, string>> = {};

  constructor(logger: Logger) {
    this.logger = logger;
  }

  /**
   * Store a chain step result.
   * Canonical entrypoint for pipeline stages to persist user or placeholder output.
   *
   * If metadata.outputMapping is provided (e.g., { "findings": "output" }), the result is also
   * stored under those named keys, published to templates as `{{outputs.findings}}`.
   *
   * **The mapping's VALUES are not read** (P6-F2). Every key receives this step's whole
   * content, so `{ findings: 'output', verdict: 'output' }` publishes the same string twice
   * under two names. The value slot is reserved for a future sub-content selector; until a
   * selector exists, reading it would mean inventing semantics no author has written against.
   * The unread value is named in the debug line below rather than dropped silently.
   */
  storeChainStepResult(
    sessionId: string,
    nodeId: string,
    content: string,
    metadata?: Record<string, any>,
    ordinal?: number
  ): void {
    if (!this.chainStepResults[sessionId]) {
      this.chainStepResults[sessionId] = {};
    }

    const chainResults = this.chainStepResults[sessionId];
    const stepResult: StoredStepResult = {
      content,
      timestamp: Date.now(),
      // No ordinal supplied (callers with no node list) falls back to insertion order, counted
      // from 1 like every ordinal: it is the only position information available at that point.
      ordinal: ordinal ?? chainResults[nodeId]?.ordinal ?? Object.keys(chainResults).length + 1,
    };
    if (metadata) {
      stepResult.metadata = metadata;
    }
    chainResults[nodeId] = stepResult;

    this.logger.debug(
      `[TextReferenceStore] Stored node ${nodeId} result for session ${sessionId} (${content.length} chars)`
    );

    // Store under named outputs if outputMapping is provided
    const outputMapping = metadata?.['outputMapping'] as Record<string, string> | undefined;
    if (outputMapping) {
      if (!this.namedOutputs[sessionId]) {
        this.namedOutputs[sessionId] = {};
      }
      for (const [outputName, selector] of Object.entries(outputMapping)) {
        this.namedOutputs[sessionId][outputName] = content;
        this.logger.debug(
          `[TextReferenceStore] Stored named output '${NAMED_OUTPUT_NAMESPACE}.${outputName}' for session ${sessionId} ` +
            `(whole step content; declared selector '${selector}' is not read — P6-F2)`
        );
      }
    }
  }

  /**
   * Retrieve all step results for a run's session as a map of position -> content.
   *
   * Position-keyed on purpose: this is the read shape the rendering context and its consumers
   * already expect. The single-node lookups that once sat beside it are both gone: the content
   * one (`getChainStepResult`) had no caller, and the metadata one (`getChainStepMetadata`) went
   * with `ChainSessionStore.updateStepResult`, its only caller, in P4.91.
   */
  getChainStepResults(sessionId: string): Record<number, string> {
    const chainResults = this.chainStepResults[sessionId] || {};
    const results: Record<number, string> = {};

    Object.values(chainResults).forEach((stepData) => {
      results[stepData.ordinal] = stepData.content;
    });

    return results;
  }

  /**
   * Build template variables for downstream execution ({{stepN_result}}, {{previous_step_result}}, etc.).
   *
   * Named outputs from `outputMapping` are published under the reserved
   * {@link NAMED_OUTPUT_NAMESPACE} object — `{{outputs.findings}}`, never `{{findings}}`.
   * The flat spread they used to get made them indistinguishable from an ordinary argument,
   * which is what let a withheld `chain_history` leak through an alias (P5-F2). There is no
   * dual read: the bare name is not published, so a template written against `{{findings}}`
   * renders empty and must migrate.
   *
   * Omitted entirely while empty, matching `previous_step_results` / `unknowns_ledger`, so a
   * template can branch on presence. A chain declaring no `outputMapping` therefore renders
   * byte-identically to a build without this namespace.
   *
   * Results are read under `sessionId`; `chainId` is only published as `{{chain_id}}` (R107).
   */
  buildChainVariables(sessionId: string, chainId: string): Record<string, any> {
    const stepResults = this.getChainStepResults(sessionId);
    const variables: Record<string, any> = {};

    // Which positions hold the server's placeholder instead of an answer. Omitted while none do.
    const placeholders = Object.values(this.chainStepResults[sessionId] ?? {})
      .filter((stored) => stored.metadata?.['isPlaceholder'] === true)
      .map((stored) => stored.ordinal);
    // The placeholder is the server's own line, chain id included. A template is told the answer
    // is missing instead: it must never read that line as what the step said.
    for (const ordinal of placeholders) {
      stepResults[ordinal] = unansweredStepNotice(ordinal);
    }

    Object.entries(stepResults).forEach(([stepNum, content]) => {
      // The key already IS the step's 1-based number.
      variables[`step${stepNum}_result`] = content;
      variables[`previous_step_result`] = content;
    });

    variables['chain_id'] = chainId;
    variables['step_results'] = stepResults;

    if (placeholders.length > 0) {
      Object.assign(variables, { [UNANSWERED_STEPS]: placeholders });
    }

    // Named outputs land in their own namespace object, never spread flat.
    const namedOutputs = this.namedOutputs[sessionId];
    if (namedOutputs && Object.keys(namedOutputs).length > 0) {
      variables[NAMED_OUTPUT_NAMESPACE] = { ...namedOutputs };
    }

    return variables;
  }

  /**
   * Clear all stored step results for one run's session (used when the session is removed).
   */
  clearChainStepResults(sessionId: string): void {
    delete this.chainStepResults[sessionId];
    delete this.namedOutputs[sessionId];
    this.logger.debug(`[TextReferenceStore] Cleared all step results for session ${sessionId}`);
  }
}

export { ArgumentHistoryTracker } from './argument-history-tracker.js';
export type { ArgumentHistoryEntry, ReviewContext, PersistedArgumentHistory } from './types.js';
