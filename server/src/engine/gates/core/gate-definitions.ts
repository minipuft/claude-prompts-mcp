// @lifecycle canonical - Shared interfaces and types for gate definitions.
/**
 * Gate System - Shared Definitions & Interfaces
 *
 * Centralized type definitions for all gate system components.
 * This enables clean dependencies and consistent interfaces.
 */

/**
 * Context information for gate activation and rendering
 */
export interface GateContext {
  /**
   * Whether this render belongs to the chain criteria pipeline. Single prompts only receive
   * guidance; an absent value must not promise that criteria execute or results are recorded.
   */
  criteriaExecution?: 'guidance-only' | 'pipeline';
  framework?: string;
  category?: string;
  promptId?: string;
  explicitGateIds?: readonly string[];
}

/**
 * Gate selection criteria for intelligent selection
 */
export interface GateSelectionCriteria {
  framework?: string;
  category?: string;
  promptId?: string;
  executionMode?: 'single' | 'prompt' | 'template' | 'chain';
  complexityLevel?: 'low' | 'medium' | 'high';
}
