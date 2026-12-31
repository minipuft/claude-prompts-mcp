// @lifecycle canonical - Coordinates framework selection and framework execution contexts.
/**
 * Framework Manager
 *
 * Orchestration layer for the framework system.
 * Extends BaseResourceHandler to provide unified resource management patterns.
 *
 * Coordinates between:
 * - FrameworkRegistry: Manages framework guides (source of truth)
 * - FrameworkDefinitions: Generated from framework guides
 * - FrameworkStateStore: Runtime enable/disable state
 */

import { dirname } from 'node:path';

import { FrameworkRegistry, createFrameworkRegistry } from './definitions/index.js';
import { isShippedFrameworkId } from './definitions/shipped-frameworks.js';
import { substituteTemplateVariables } from './prompt-guidance/template-variables.js';
import {
  FrameworkDefinition,
  FrameworkExecutionContext,
  FrameworkSelectionCriteria,
  FrameworkGuide,
} from './types/index.js';

import type { StateStoreOptions } from '#infra/database/stores/interface.js';
import type { ConvertedPrompt } from '../execution/types.js';

import { Logger } from '#infra/logging/index.js';
import { BaseResourceHandler } from '#shared/core/resource-manager/index.js';
import { DEFAULT_FRAMEWORK_ID } from '#shared/utils/constants.js';
import { frameworkLabel } from '#shared/utils/framework-label.js';
import {
  lazyQuarantineView,
  type QuarantinedResource,
  type QuarantineView,
} from '#shared/utils/resource-quarantine.js';

/**
 * Framework switch request (matches FrameworkStateStore interface)
 */
interface FrameworkSwitchRequest {
  targetFramework: string;
  reason?: string;
}

/**
 * Framework state accessor interface
 */
interface FrameworkStateAccessor {
  isFrameworkSystemEnabled(scope?: StateStoreOptions): boolean;
  getActiveFramework(scope?: StateStoreOptions): { id: string; type: string } | null | undefined;
  switchFramework(request: FrameworkSwitchRequest, scope?: StateStoreOptions): Promise<boolean>;
  selectDefaultForRemovedFrameworks(): Promise<void>;
  announceLoadedSelection(frameworkId: string): void;
  getCurrentState(scope?: StateStoreOptions): { selectionNotice?: string };
}

/** Why an id names no usable framework, for the caller that was asked to use it. */
export interface UnavailableFramework {
  /** True when a file for the id is on disk and was refused; false when nothing answers to it. */
  readonly refused: boolean;
  readonly message: string;
}

/**
 * Configuration for FrameworkManager
 */
export interface FrameworkManagerConfig {
  /**
   * Reads the default framework each time one is needed, so a change to
   * `frameworks.defaultFramework` while the server runs reaches the fallback without a restart.
   * Absent means {@link DEFAULT_FRAMEWORK_ID}.
   */
  defaultFramework?: () => string;
  /** Enable debug logging */
  debug?: boolean;
}

/**
 * Statistics for FrameworkManager
 */
export interface FrameworkManagerStats {
  /** Total number of registered frameworks */
  totalFrameworks: number;
  /** Number of enabled frameworks */
  enabledFrameworks: number;
  /** Total guides loaded — counts guides, not frameworks, so it may differ from totalFrameworks */
  totalGuides: number;
  /** Currently active framework */
  activeFramework: string | null;
}

/**
 * Registry entry for frameworks (minimal wrapper since we use direct Map)
 */
export interface FrameworkEntry {
  framework: FrameworkDefinition;
  enabled: boolean;
  registeredAt: Date;
  source: 'builtin' | 'custom';
}

/**
 * Framework Manager
 *
 * Provides framework selection and system prompt generation.
 * Generates FrameworkDefinitions from FrameworkGuides.
 *
 * @example
 * ```typescript
 * const manager = await createFrameworkManager(logger);
 *
 * // Select framework based on criteria
 * const framework = manager.selectFramework({ userPreference: 'CAGEERF' });
 *
 * // Generate execution context
 * const context = manager.generateExecutionContext(prompt);
 * ```
 */
export class FrameworkManager extends BaseResourceHandler<
  FrameworkDefinition,
  FrameworkEntry,
  FrameworkManagerConfig,
  FrameworkManagerStats
> {
  private frameworks: Map<string, FrameworkDefinition> = new Map();
  private frameworkRegistry: FrameworkRegistry | null = null;
  private readonly readDefaultFramework: () => string;
  private frameworkStateStore?: FrameworkStateAccessor;

  constructor(logger: Logger, config: FrameworkManagerConfig = {}) {
    super(logger, config);
    this.readDefaultFramework = config.defaultFramework ?? (() => DEFAULT_FRAMEWORK_ID);
  }

  // ============================================================================
  // BaseResourceHandler Abstract Method Implementations
  // ============================================================================

  protected get managerName(): string {
    return 'FrameworkManager';
  }

  protected async initializeRegistry(): Promise<void> {
    // Initialize framework registry
    this.frameworkRegistry = await createFrameworkRegistry(this.logger);
    this.logger.debug('FrameworkRegistry initialized');
  }

  protected override async postRegistryInit(): Promise<void> {
    // Generate framework definitions from framework guides
    await this.generateFrameworkDefinitions();
    this.logger.info(`Generated ${this.frameworks.size} framework definitions`);
  }

  protected applyDefaultConfig(config: FrameworkManagerConfig): FrameworkManagerConfig {
    return {
      defaultFramework: config.defaultFramework ?? (() => DEFAULT_FRAMEWORK_ID),
      debug: config.debug ?? false,
    };
  }

  protected getResource(id: string): FrameworkDefinition | undefined {
    // Normalize to lowercase - all keys are stored lowercase
    const framework = this.frameworks.get(id.toLowerCase());
    return framework?.enabled ? framework : undefined;
  }

  protected hasResource(id: string): boolean {
    // All keys are stored lowercase
    return this.frameworks.has(id.toLowerCase());
  }

  protected listResources(enabledOnly: boolean): FrameworkDefinition[] {
    const frameworks = Array.from(this.frameworks.values());
    return enabledOnly ? frameworks.filter((f) => f.enabled) : frameworks;
  }

  protected getResourceEntries(enabledOnly: boolean): FrameworkEntry[] {
    const entries: FrameworkEntry[] = [];
    for (const [, framework] of this.frameworks) {
      if (!enabledOnly || framework.enabled) {
        entries.push({
          framework,
          enabled: framework.enabled,
          registeredAt: new Date(),
          source: 'builtin',
        });
      }
    }
    return entries;
  }

  protected setResourceEnabled(id: string, enabled: boolean): boolean {
    const framework = this.getFrameworkById(id);
    if (framework) {
      framework.enabled = enabled;
      this.logger.info(`Framework ${id} ${enabled ? 'enabled' : 'disabled'}`);
      return true;
    }
    return false;
  }

  protected async reloadResource(id: string): Promise<boolean> {
    // For frameworks, reloading means regenerating from framework guide
    const guide = this.frameworkRegistry?.getGuide(id.toLowerCase());
    if (!guide) return false;

    const definition = this.generateSingleFrameworkDefinition(guide);
    if (definition) {
      // Store with lowercase key for consistent lookup
      this.storeLoaded(definition.id.toLowerCase(), definition);
      this.logger.debug(`Reloaded framework: ${definition.id}`);
      return true;
    }
    return false;
  }

  protected unregisterResource(id: string): boolean {
    const lowerId = id.toLowerCase();
    let removed = false;

    // All keys are stored lowercase
    if (this.frameworks.has(lowerId)) {
      this.frameworks.delete(lowerId);
      removed = true;
    }

    if (this.frameworkRegistry) {
      const guideRemoved = this.frameworkRegistry.unregisterGuide(lowerId);
      if (guideRemoved) removed = true;
    }

    if (removed) {
      this.logger.info(`Framework '${id}' unregistered`);
    }
    return removed;
  }

  protected clearResourceCache(_id?: string): void {
    // FrameworkRegistry manages its own cache internally
    // Cache is cleared automatically on loadAndRegisterById()
  }

  protected getResourceStats(): FrameworkManagerStats {
    const frameworks = Array.from(this.frameworks.values());
    const enabled = frameworks.filter((f) => f.enabled);

    let activeFramework: string | null = null;
    if (this.frameworkStateStore?.isFrameworkSystemEnabled()) {
      const active = this.frameworkStateStore.getActiveFramework();
      if (active) activeFramework = active.id;
    }

    return {
      totalFrameworks: frameworks.length,
      enabledFrameworks: enabled.length,
      totalGuides: this.frameworkRegistry?.getAllGuides(false).length ?? 0,
      activeFramework,
    };
  }

  protected override isSystemEnabled(): boolean {
    if (!this.frameworkStateStore) return true;
    return this.frameworkStateStore.isFrameworkSystemEnabled();
  }

  // ============================================================================
  // Domain-Specific Methods
  // ============================================================================

  /**
   * Set the framework state manager for synchronization
   */
  setFrameworkStateStore(frameworkStateStore: FrameworkStateAccessor): void {
    this.frameworkStateStore = frameworkStateStore;
    this.logger.debug('Framework State Manager synchronized with Framework Manager');
  }

  /**
   * Switch to a new framework. Single authority for framework switching.
   * Handles normalization, validation, and delegates persistence to FrameworkStateStore.
   *
   * @param frameworkId - Framework identifier (case-insensitive)
   * @param reason - Optional reason for the switch
   * @returns Result object with success status, framework definition, or error message
   */
  /**
   * Switch the active framework.
   *
   * @param frameworkId - Target framework; normalized to lowercase at this boundary.
   * @param reason - Audit-friendly explanation recorded with the switch.
   * @param scope - Continuity scope to persist under. Omit to use the store's process
   *   default (the project this server serves); supply it to honour a caller's explicit
   *   scope, which is what keeps concurrent workspaces from overwriting each other.
   */
  async switchFramework(
    frameworkId: string,
    reason?: string,
    scope?: StateStoreOptions
  ): Promise<{ success: boolean; framework?: FrameworkDefinition; error?: string }> {
    this.ensureInitialized();

    // 1. Normalize ID once at the boundary
    const normalizedId = frameworkId.toLowerCase();

    // 2. Validate framework exists and is enabled
    const framework = this.getFramework(normalizedId);
    if (!framework) {
      return { success: false, error: this.explainUnavailable(frameworkId).message };
    }

    if (!framework.enabled) {
      return { success: false, error: `Framework '${frameworkId}' is disabled` };
    }

    // 3. Delegate persistence to state manager
    if (!this.frameworkStateStore) {
      return { success: false, error: 'Framework state manager not initialized' };
    }

    try {
      const success = await this.frameworkStateStore.switchFramework(
        {
          targetFramework: normalizedId,
          reason: reason || `Switched to ${framework.name}`,
        },
        scope
      );

      if (success) {
        this.logger.info(`Framework switched to '${framework.name}' (${framework.id})`);
        return { success: true, framework };
      }

      return { success: false, error: 'Framework switch failed in state manager' };
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      this.logger.error(`Framework switch failed: ${errorMsg}`);
      return { success: false, error: errorMsg };
    }
  }

  /**
   * Remove a framework from this process, and move any selection that named it.
   *
   * Every path that takes a framework away calls this: `resource_manager` delete, and hot reload
   * of a deleted framework folder. `unregister` alone is synchronous and cannot wait for the state
   * store, and a selection left naming a removed framework cannot be resolved — every later
   * `getActiveFramework()` throws, which over Streamable HTTP fails each request's tool
   * registration. A manager with no state store holds no selection to move.
   *
   * @returns whether the framework was registered.
   * @throws when a moved selection fails to persist, or the configured default framework is not
   *   registered either.
   */
  async removeFramework(frameworkId: string): Promise<boolean> {
    const removed = this.unregister(frameworkId);
    // First, so a selection waiting for this file to be repaired moves to the default with the rest.
    this.frameworkRegistry?.getRuntimeLoader().forgetDeletedFiles(frameworkId);
    if (this.frameworkStateStore !== undefined) {
      await this.frameworkStateStore.selectDefaultForRemovedFrameworks();
    }
    return removed;
  }

  /**
   * Select appropriate framework based on criteria
   */
  selectFramework(criteria: FrameworkSelectionCriteria = {}): FrameworkDefinition {
    this.ensureInitialized();

    // User preference takes priority
    if (criteria.userPreference && criteria.userPreference !== 'AUTO') {
      const preferred = this.getFramework(criteria.userPreference);
      if (preferred?.enabled) {
        this.logger.debug(`Framework selected by user preference: ${preferred.name}`);
        return preferred;
      } else {
        this.logger.warn(
          `Requested framework ${criteria.userPreference} not found or disabled, using default`
        );
      }
    }

    // The requesting scope's selection: under Streamable HTTP each workspace header is its own
    // tenant, so the launch workspace's selection is only the answer when no scope is given.
    if (this.frameworkStateStore?.isFrameworkSystemEnabled(criteria.scope)) {
      const activeFramework = this.frameworkStateStore.getActiveFramework(criteria.scope);
      if (activeFramework) {
        const framework = this.getFramework(activeFramework.id);
        if (framework?.enabled) {
          this.logger.debug(`Framework selected: ${framework.name} (from active state manager)`);
          return framework;
        }
      }
    }

    // Fallback to default framework
    const defaultFw = this.getDefaultFramework();
    if (!defaultFw) {
      throw new Error(`Default framework ${this.readDefaultFramework()} not found`);
    }

    this.logger.debug(`Framework selected: ${defaultFw.name} (default fallback)`);
    return defaultFw;
  }

  /**
   * The configured default framework. When its file was refused, the shipped default instead, so one
   * refused file does not stop the server; undefined when the configured id names nothing at all,
   * which is a configuration error the caller reports.
   */
  getDefaultFramework(): FrameworkDefinition | undefined {
    const configured = this.readDefaultFramework();
    return (
      this.getFramework(configured) ??
      (this.isRefused(configured) ? this.getFramework(DEFAULT_FRAMEWORK_ID) : undefined)
    );
  }

  /** Whether a file for this id was refused and nothing else serves the id. */
  isRefused(id: string): boolean {
    return !this.has(id) && this.refusedFile(id) !== undefined;
  }

  /**
   * Why `id` cannot be used: its file was refused (with the reason, which names the repair), or no
   * framework has that id. For an id {@link getFramework} did not resolve.
   */
  explainUnavailable(id: string): UnavailableFramework {
    const file = this.refusedFile(id);
    if (file !== undefined) {
      return {
        refused: true,
        message: `Framework '${id}' did not load from ${dirname(file.path)}: ${file.error}`,
      };
    }
    return {
      refused: false,
      message: `Framework '${id}' not found. Available: ${this.getFrameworkIds(true).join(', ')}`,
    };
  }

  /**
   * The sentence a reply carries when `id` runs from another copy because the person's own was
   * refused: a workspace copy of a shipped framework that does not load leaves the shipped one.
   * Nothing is said when the served copy came from that same folder: a loaded framework stays in
   * use when a later edit breaks its file, so there the person's own copy is the one running.
   */
  getPassedOverCopyNotice(id: string): string | undefined {
    const file = this.frameworkRegistry?.getRuntimeLoader().getRefusedTopCopy(id.toLowerCase());
    const served = this.frameworks.get(id.toLowerCase());
    if (file === undefined || served === undefined || served.sourceRoot === file.root) {
      return undefined;
    }
    return (
      `⚠️ Your copy of framework '${file.id}' is not in use; another copy of it is used until yours ` +
      `loads. It did not load from ${dirname(file.path)}: ${file.error}`
    );
  }

  /** The sentence a reply carries while the scope's selected framework is refused; else undefined. */
  getSelectionNotice(scope?: StateStoreOptions): string | undefined {
    return this.frameworkStateStore?.isFrameworkSystemEnabled(scope) === true
      ? this.frameworkStateStore.getCurrentState(scope).selectionNotice
      : undefined;
  }

  /**
   * Generate execution context with system prompts and guidelines
   */
  generateExecutionContext(
    prompt: ConvertedPrompt,
    criteria: FrameworkSelectionCriteria = {}
  ): FrameworkExecutionContext {
    const selectedFramework = this.selectFramework(criteria);
    const systemPrompt = this.generateSystemPrompt(selectedFramework, prompt);

    return {
      selectedFramework,
      systemPrompt,
      executionGuidelines: [...selectedFramework.executionGuidelines],
      metadata: {
        confidence: 1.0,
        appliedAt: new Date(),
      },
    };
  }

  /**
   * Get framework by framework type (case-insensitive)
   */
  getFramework(framework: string): FrameworkDefinition | undefined {
    return this.get(framework);
  }

  /**
   * List available frameworks
   */
  listFrameworks(enabledOnly: boolean = false): FrameworkDefinition[] {
    return this.list(enabledOnly);
  }

  /**
   * Get list of framework IDs
   *
   * @param enabledOnly - Only return enabled frameworks (default: false)
   * @returns Array of framework IDs in uppercase
   */
  getFrameworkIds(enabledOnly: boolean = false): string[] {
    return this.listFrameworks(enabledOnly).map((f) => f.id);
  }

  /**
   * Whether this framework ships inside the package, and therefore may not be deleted.
   *
   * The question every caller actually has is "may I remove this", and the honest discriminator is
   * provenance, not location: in a default install the bundled resources directory and the
   * configured frameworks directory are the SAME path, so "is it on disk under the resources root"
   * would also answer yes for a framework the operator created. `SHIPPED_FRAMEWORK_IDS` is the one
   * declared answer, and `validate:shipped-frameworks` keeps it matched to the tree.
   *
   * Exposed here because this manager owns framework validity (project CLAUDE.md, Domain Ownership
   * Matrix): before 2026-09-07 the deletion guard carried its own stale copy of the list, which is
   * exactly the hardcoding that matrix forbids.
   */
  isShippedFramework(id: string): boolean {
    return isShippedFrameworkId(id);
  }

  /**
   * Validate framework identifier and return normalized ID or error details
   *
   * @param id - Framework identifier to validate
   * @returns Validation result with normalized ID or error message
   */
  validateIdentifier(id: string): {
    valid: boolean;
    normalizedId?: string;
    error?: string;
    suggestions?: string[];
  } {
    if (id === '' || typeof id !== 'string') {
      return {
        valid: false,
        error: 'Framework identifier is required',
        suggestions: this.getFrameworkIds(false),
      };
    }

    const trimmed = id.trim();
    if (trimmed === '') {
      return {
        valid: false,
        error: 'Framework identifier cannot be empty',
        suggestions: this.getFrameworkIds(false),
      };
    }

    const normalizedId = trimmed.toUpperCase();
    const framework = this.getFramework(normalizedId);

    if (framework !== undefined) {
      return {
        valid: true,
        normalizedId: framework.id,
      };
    }

    return {
      valid: false,
      error: `Framework '${id}' not found`,
      suggestions: this.getFrameworkIds(false),
    };
  }

  /**
   * Get framework guide by framework ID
   */
  getFrameworkGuide(frameworkId: string): FrameworkGuide | undefined {
    this.ensureInitialized();
    return this.frameworkRegistry!.getGuide(frameworkId.toLowerCase());
  }

  /**
   * Live view of the framework files the loader refused.
   *
   * Resolved on every call rather than bound once — the registry, and with it the loader that owns
   * the collection, is built inside `initialize()`. See the gate manager's twin.
   */
  getQuarantine(): QuarantineView {
    return lazyQuarantineView(() => this.frameworkRegistry?.getRuntimeLoader().getQuarantine());
  }

  /**
   * Expose the framework registry for integrations
   */
  getFrameworkRegistry(): FrameworkRegistry {
    this.ensureInitialized();
    if (!this.frameworkRegistry) {
      throw new Error('Framework registry not initialized');
    }
    return this.frameworkRegistry;
  }

  /**
   * Register a new framework by loading from disk
   */
  async registerFramework(frameworkId: string): Promise<boolean> {
    this.ensureInitialized();

    const normalizedId = frameworkId.toLowerCase();

    try {
      if (!this.frameworkRegistry) {
        this.logger.error('FrameworkRegistry not available');
        return false;
      }

      const guideLoaded = await this.frameworkRegistry.loadAndRegisterById(normalizedId);
      if (!guideLoaded) {
        this.logger.warn(`Failed to load framework guide for '${frameworkId}'`);
        return false;
      }

      const guide = this.frameworkRegistry.getGuide(normalizedId);
      if (!guide) {
        this.logger.error(`Guide loaded but cannot be retrieved: ${frameworkId}`);
        return false;
      }

      const definition = this.generateSingleFrameworkDefinition(guide);
      if (definition) {
        // Store with lowercase key for consistent lookup
        this.storeLoaded(normalizedId, definition);
        this.logger.info(`Framework '${frameworkId}' registered`);
        return true;
      }

      return false;
    } catch (error) {
      this.logger.error(`Failed to register framework '${frameworkId}':`, error);
      return false;
    }
  }

  // ============================================================================
  // Private Helper Methods
  // ============================================================================

  /** Store a definition read from disk; one that was missing may be a selection waiting for it. */
  private storeLoaded(key: string, definition: FrameworkDefinition): void {
    const wasMissing = !this.frameworks.has(key);
    this.frameworks.set(key, definition);
    if (wasMissing) this.frameworkStateStore?.announceLoadedSelection(key);
  }

  private refusedFile(id: string): QuarantinedResource | undefined {
    const key = id.toLowerCase();
    return this.getQuarantine()
      .list()
      .find((record) => record.id.toLowerCase() === key);
  }

  /**
   * Get framework by ID (all keys are stored lowercase)
   */
  private getFrameworkById(id: string): FrameworkDefinition | undefined {
    return this.frameworks.get(id.toLowerCase());
  }

  /**
   * Generate framework definitions from framework guides
   */
  private async generateFrameworkDefinitions(): Promise<void> {
    try {
      const guides = this.frameworkRegistry!.getAllGuides(true);

      for (const guide of guides) {
        const definition = this.generateSingleFrameworkDefinition(guide);
        if (definition) {
          // Store with lowercase key for consistent lookup
          this.frameworks.set(definition.id.toLowerCase(), definition);
          this.logger.debug(`Generated framework definition for ${guide.frameworkName}`);
        }
      }

      this.logger.info(
        `Generated ${this.frameworks.size} framework definitions from framework guides`
      );
    } catch (error) {
      this.logger.error('Failed to generate framework definitions:', error);
      throw error;
    }
  }

  /**
   * Generate a single framework definition from a framework guide
   */
  private generateSingleFrameworkDefinition(guide: FrameworkGuide): FrameworkDefinition | null {
    try {
      const systemPromptTemplate = this.generateSystemPromptTemplate(guide);

      return {
        id: guide.frameworkId.toUpperCase(),
        name: guide.frameworkName,
        description: this.getFrameworkDescription(guide),
        type: guide.type,
        systemPromptTemplate,
        executionGuidelines: this.getExecutionGuidelines(guide),
        priority: this.getFrameworkPriority(guide),
        enabled: true,
        // Carried, not re-derived (P4.18, ruling R7): the loader stamped the root it read the
        // definition from, and this projection is the only thing standing between that stamp and
        // the served catalog. Anything else asking "which root serves this id" would have to
        // resolve the roots a second time and could disagree with the loader.
        sourceRoot: guide.sourceRoot,
      };
    } catch (error) {
      this.logger.error(`Failed to generate definition for ${guide.frameworkId}:`, error);
      return null;
    }
  }

  /**
   * Generate system prompt template wrapper
   */
  private generateSystemPromptTemplate(guide: FrameworkGuide): string {
    return `You are operating under the ${frameworkLabel(guide.frameworkName)} for {PROMPT_NAME}.

{FRAMEWORK_GUIDANCE}

Apply this framework systematically to ensure comprehensive and structured responses.`;
  }

  /**
   * Get framework description
   */
  private getFrameworkDescription(guide: FrameworkGuide): string {
    switch (guide.type) {
      case 'CAGEERF':
        return 'Comprehensive structured approach: Context, Analysis, Goals, Execution, Evaluation, Refinement, Framework';
      case 'ReACT':
        return 'Reasoning and Acting pattern for systematic problem-solving';
      case '5W1H':
        return 'Who, What, When, Where, Why, How systematic analysis';
      case 'SCAMPER':
        return 'Creative problem-solving: Substitute, Combine, Adapt, Modify, Put to other uses, Eliminate, Reverse';
      default:
        return `${guide.type} framework for systematic approach`;
    }
  }

  /**
   * Get execution guidelines from framework guide
   */
  private getExecutionGuidelines(guide: FrameworkGuide): string[] {
    const processingGuidance = guide.guideTemplateProcessing('', 'single');
    return processingGuidance.templateEnhancements.systemPromptAdditions;
  }

  /**
   * Get framework priority
   */
  private getFrameworkPriority(guide: FrameworkGuide): number {
    switch (guide.type) {
      case 'CAGEERF':
        return 10;
      case 'ReACT':
        return 8;
      case '5W1H':
        return 7;
      case 'SCAMPER':
        return 6;
      default:
        return 5;
    }
  }

  /**
   * Generate framework-specific system prompt
   */
  private generateSystemPrompt(framework: FrameworkDefinition, prompt: ConvertedPrompt): string {
    // Shares the substituter with PromptGuidanceService. Before extraction this path handled
    // only three of the five placeholders, so a template using `{FRAMEWORK_TYPE}` or
    // `{PROMPT_TYPE}` rendered the literal braces through here while rendering correctly
    // through the guidance service.
    let systemPrompt = substituteTemplateVariables(framework.systemPromptTemplate, {
      promptName: prompt.name || 'Prompt',
      promptCategory: prompt.category || 'general',
      frameworkName: framework.name,
      frameworkType: framework.type,
      promptType: prompt.chainSteps?.length ? 'chain' : 'single',
    });

    const guide = this.getFrameworkGuide(framework.id);
    if (guide) {
      const guidance = guide.getSystemPromptGuidance({
        promptName: prompt.name,
        promptCategory: prompt.category,
      });
      systemPrompt = systemPrompt.replace(/\{FRAMEWORK_GUIDANCE\}/g, guidance);
    }

    return systemPrompt;
  }
}

/**
 * Create and initialize a FrameworkManager instance
 */
export async function createFrameworkManager(
  logger: Logger,
  config?: FrameworkManagerConfig
): Promise<FrameworkManager> {
  const manager = new FrameworkManager(logger, config);
  await manager.initialize();
  return manager;
}

// Export types
export type { FrameworkDefinition, FrameworkExecutionContext, FrameworkSelectionCriteria };
