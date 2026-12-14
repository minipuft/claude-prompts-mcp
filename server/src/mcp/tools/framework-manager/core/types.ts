// @lifecycle canonical - Types for framework manager MCP tool.
/**
 * Framework Manager Types
 */

import type {
  FrameworkGate,
  TemplateSuggestion,
} from '#engine/frameworks/definitions/framework-schema.js';
import type { FrameworkManager } from '#engine/frameworks/framework-manager.js';
import type { FrameworkStateStore } from '#engine/frameworks/framework-state-store.js';
import type {
  FrameworkExecutionStep,
  ProcessingStep,
} from '#engine/frameworks/types/framework-types.js';
import type { ExecutionTypeEnhancements } from '#engine/frameworks/utils/step-generator.js';
import type { ConfigManager, Logger } from '#shared/types/index.js';
import type { ResourceFileLocatorPort } from '#shared/utils/resource-file-set.js';

/**
 * Framework manager action identifiers
 */
export type FrameworkManagerActionId =
  | 'create'
  | 'update'
  | 'delete'
  | 'list'
  | 'inspect'
  | 'preview'
  | 'reload'
  | 'switch'
  | 'history'
  | 'rollback'
  | 'compare'
  | 'copy';

/**
 * Phase definition for framework
 */
export interface PhaseDefinition {
  id: string;
  name: string;
  description: string;
  prompts?: string[];
}

// ============================================================================
// Advanced Framework Types (for CAGEERF-quality frameworks)
// ============================================================================

/**
 * Framework elements for prompt creation guidance
 */
export interface FrameworkElements {
  requiredSections: string[];
  optionalSections?: string[];
  sectionDescriptions: Record<string, string>;
}

/**
 * Argument suggestion for prompt creation
 */
export interface ArgumentSuggestion {
  name: string;
  type: 'string' | 'array' | 'object' | 'boolean' | 'number';
  description: string;
  /** Optional, as in the `argument_suggestions` tool schema. */
  frameworkReason?: string;
  examples?: string[];
}

/**
 * Template enhancements for processing guidance
 */
export interface TemplateEnhancements {
  systemPromptAdditions?: string[];
  userPromptModifications?: string[];
  contextualHints?: string[];
}

/**
 * Execution flow hooks
 */
export interface ExecutionFlow {
  preProcessingSteps?: string[];
  postProcessingSteps?: string[];
  validationSteps?: string[];
}

/**
 * Quality indicators for compliance validation
 */
export interface QualityIndicatorPhase {
  /** Both optional, as in the tool schema: the compliance reader treats an absent list as empty. */
  keywords?: string[];
  patterns?: string[];
}

export type QualityIndicators = Record<string, QualityIndicatorPhase>;

/**
 * Framework manager input parameters
 */
export interface FrameworkManagerInput {
  action: FrameworkManagerActionId;
  id?: string;
  name?: string;
  framework?: string;
  description?: string;
  system_prompt_guidance?: string;
  phases?: PhaseDefinition[];
  gates?: {
    include?: string[];
    exclude?: string[];
  };
  tool_descriptions?: Record<
    string,
    {
      description?: string;
      parameters?: Record<string, string>;
    }
  >;
  enabled?: boolean;
  enabled_only?: boolean;
  confirm?: boolean;
  /**
   * What `action: 'preview'` would do.
   *
   * A framework preview targets `delete`, `rollback` or `copy`, whose paths each stop before they
   * write. `update` is deliberately not previewable here: no framework update path ever read the
   * old `dry_run`, so accepting it would perform the update. The router refuses it by name.
   */
  preview_action?: 'delete' | 'rollback' | 'copy';
  /** Workspace whose version history to READ. Honoured by `history`/`compare`; the router
   * refuses it on `rollback`. */
  source_workspace?: string;
  /** The location a `create`, `update` or `delete` acts on, or a `copy` places its copy in, as the caller named it. */
  location?: string;
  /** The location a `copy` reads from; absent, the location serving the id. */
  from_location?: string;
  reason?: string;

  // Advanced framework fields (not advertised in tool description for token efficiency)
  framework_gates?: FrameworkGate[];
  template_suggestions?: TemplateSuggestion[];
  framework_elements?: FrameworkElements;
  argument_suggestions?: ArgumentSuggestion[];
  judge_prompt?: string;

  // Advanced phases fields
  processing_steps?: ProcessingStep[];
  execution_steps?: FrameworkExecutionStep[];
  execution_type_enhancements?: ExecutionTypeEnhancements;
  template_enhancements?: TemplateEnhancements;
  execution_flow?: ExecutionFlow;
  quality_indicators?: QualityIndicators;

  // Versioning fields
  /** Skip automatic version saving for this update */
  skip_version?: boolean;
  /** Optional description for the version entry */
  /** Target version for rollback action */
  version?: number;
  /** Starting version for compare action */
  from_version?: number;
  /** Ending version for compare action */
  to_version?: number;
  /** Maximum number of versions to show in history */
  limit?: number;
}

/**
 * Dependencies for framework manager
 */
export interface FrameworkManagerDependencies {
  logger: Logger;
  frameworkManager: FrameworkManager;
  frameworkStateStore?: FrameworkStateStore;
  configManager: ConfigManager;
  onRefresh?: () => Promise<void>;
  onToolsUpdate?: () => Promise<void>;
  /**
   * How a checkpoint finds the files it is recording (owner ruling R65).
   *
   * Threaded from the composition root rather than built here: it wraps `resolveResourceRoots`,
   * which lives in `runtime/` and which `mcp/` may not import (`no-imports-into-runtime`).
   * Absent, a version row is recorded without a file tree — today's behaviour.
   */
  resourceFileLocator?: ResourceFileLocatorPort;
}

/**
 * Framework validation result with structured error handling
 */
export interface FrameworkDraftValidationResult {
  /** Whether the framework passes validation (all required fields present) */
  valid: boolean;
  /** Quality level based on field coverage */
  level: 'incomplete' | 'standard' | 'full';
  /** Score from 0-100 based on field coverage */
  score: number;
  /** Blocking errors that prevent creation */
  errors: string[];
  /** Non-blocking recommendations for improvement */
  warnings: string[];
  /** Single focused next action for the user */
  nextStep?: string;
}

/**
 * Framework creation data
 */
export interface FrameworkCreationData {
  id: string;
  name: string;
  /** The framework type discriminator (e.g., 'CAGEERF', 'ReACT') */
  type: string;
  description?: string;
  system_prompt_guidance: string;
  phases?: PhaseDefinition[];
  gates?: {
    include?: string[];
    exclude?: string[];
  };
  tool_descriptions?: FrameworkManagerInput['tool_descriptions'];
  enabled?: boolean;

  // Advanced framework fields (for CAGEERF-quality frameworks)
  framework_gates?: FrameworkGate[];
  template_suggestions?: TemplateSuggestion[];
  framework_elements?: FrameworkElements;
  argument_suggestions?: ArgumentSuggestion[];
  judge_prompt?: string;

  // Advanced phases fields
  processing_steps?: ProcessingStep[];
  execution_steps?: FrameworkExecutionStep[];
  execution_type_enhancements?: ExecutionTypeEnhancements;
  template_enhancements?: TemplateEnhancements;
  execution_flow?: ExecutionFlow;
  quality_indicators?: QualityIndicators;
}
