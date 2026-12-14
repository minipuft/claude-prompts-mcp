// @lifecycle canonical - Prompt resource orchestration for resource_manager.

import { ComparisonEngine } from './analysis/comparison-engine.js';
import { GateAnalyzer } from './analysis/gate-analyzer.js';
import { ObjectDiffGenerator } from './analysis/object-diff-generator.js';
import { PromptAnalyzer } from './analysis/prompt-analyzer.js';
import { PromptResourceContext } from './core/context.js';
import { PromptResourceDependencies, PromptResourceData } from './core/types.js';
import { FileOperations } from './operations/file-operations.js';
import { FilterParser } from './search/filter-parser.js';
import { PromptMatcher } from './search/prompt-matcher.js';
import { PromptCopyProcessor } from './services/prompt-copy-processor.js';
import { PromptDiscoveryProcessor } from './services/prompt-discovery-processor.js';
import { PromptLifecycleProcessor } from './services/prompt-lifecycle-processor.js';
import { PromptVersioningProcessor } from './services/prompt-versioning-processor.js';
import { promptResourceMetadata } from '../../../metadata/definitions/prompt-resource.js';
import { recordActionInvocation } from '../../../metadata/usage-tracker.js';
import { resolveDispatchAction } from '../../shared/preview-action.js';

import type { ConvertedPrompt } from '#engine/execution/types.js';
import type { PromptData, Category } from '#modules/prompts/types.js';
import type { ResourceFileLocatorPort } from '#shared/utils/resource-file-set.js';
import type { QuarantineView } from '#shared/utils/resource-quarantine.js';
import type { PromptResourceActionId } from '../../../metadata/definitions/prompt-resource.js';
import type { ActionDescriptor } from '../../../metadata/definitions/types.js';
import type { PromptResourceHandlerPort } from '../core/types.js';

import { FrameworkManager } from '#engine/frameworks/framework-manager.js';
import { FrameworkStateStore } from '#engine/frameworks/framework-state-store.js';
import { VersionHistoryService } from '#modules/versioning/index.js';
import { logMcpToolChange } from '#shared/core/resource-change-log.js';
import { type Logger, ToolResponse, ConfigManager } from '#shared/types/index.js';
import { ValidationError, handleError as utilsHandleError } from '#shared/utils/index.js';
import { slugifyCategoryDirectory } from '#shared/utils/resource-ids.js';

const PROMPT_RESOURCE_ACTIONS = promptResourceMetadata.data.actions;
const PROMPT_RESOURCE_ACTION_MAP = new Map<PromptResourceActionId, ActionDescriptor>(
  PROMPT_RESOURCE_ACTIONS.map((action) => [action.id as PromptResourceActionId, action])
);

const LEGACY_ACTION_ALIASES: Record<string, string> = {};

export class PromptResourceHandler implements PromptResourceHandlerPort {
  private readonly logger: Logger;
  private readonly dependencies: PromptResourceDependencies;
  private readonly promptAnalyzer: PromptAnalyzer;
  private readonly comparisonEngine: ComparisonEngine;
  private readonly gateAnalyzer: GateAnalyzer;
  private readonly textDiffService: ObjectDiffGenerator;
  private readonly filterParser: FilterParser;
  private readonly promptMatcher: PromptMatcher;
  private readonly fileOperations: FileOperations;
  private readonly versionHistoryService: VersionHistoryService;
  private readonly lifecycleService: PromptLifecycleProcessor;
  private readonly discoveryService: PromptDiscoveryProcessor;
  private readonly versioningService: PromptVersioningProcessor;
  private readonly copyService: PromptCopyProcessor;

  private promptsData: PromptData[] = [];
  private convertedPrompts: ConvertedPrompt[] = [];
  private categories: Category[] = [];

  constructor(dependencies: PromptResourceDependencies) {
    this.dependencies = dependencies;
    this.logger = dependencies.logger;
    this.promptAnalyzer = new PromptAnalyzer();
    this.comparisonEngine = new ComparisonEngine(this.logger);
    this.gateAnalyzer = new GateAnalyzer(dependencies, this.promptAnalyzer);
    this.textDiffService = new ObjectDiffGenerator();
    this.filterParser = new FilterParser(this.logger);
    this.promptMatcher = new PromptMatcher(this.logger);
    this.fileOperations = new FileOperations(dependencies);
    this.versionHistoryService = new VersionHistoryService({
      logger: this.logger,
      configManager: dependencies.configManager,
      resourceFileLocator: dependencies.resourceFileLocator,
    });

    const context: PromptResourceContext = {
      dependencies: this.dependencies,
      promptAnalyzer: this.promptAnalyzer,
      comparisonEngine: this.comparisonEngine,
      gateAnalyzer: this.gateAnalyzer,
      textDiffService: this.textDiffService,
      filterParser: this.filterParser,
      promptMatcher: this.promptMatcher,
      fileOperations: this.fileOperations,
      versionHistoryService: this.versionHistoryService,
      getData: () => ({
        promptsData: this.promptsData,
        convertedPrompts: this.convertedPrompts,
        categories: this.categories,
      }),
    };

    this.lifecycleService = new PromptLifecycleProcessor(context);
    this.discoveryService = new PromptDiscoveryProcessor(context);
    this.versioningService = new PromptVersioningProcessor(context);
    this.copyService = new PromptCopyProcessor(context);

    this.logger.debug('PromptResourceHandler initialized with modular services');
  }

  updateData(
    promptsData: PromptData[],
    convertedPrompts: ConvertedPrompt[],
    categories: Category[]
  ): void {
    this.promptsData = promptsData;
    this.convertedPrompts = convertedPrompts;
    this.categories = categories;

    const data: PromptResourceData = { promptsData, convertedPrompts, categories };
    this.logger.debug(
      `Updated prompt resource data: ${data.promptsData.length} prompts, ${data.categories.length} categories`
    );
  }

  setDatabasePort(
    db: import('#shared/types/persistence.js').DatabasePort,
    scope?: import('#shared/types/persistence.js').StateStoreOptions
  ): void {
    this.versionHistoryService.setDatabasePort(db, scope);
  }

  setFrameworkStateStore(frameworkStateStore: FrameworkStateStore): void {
    this.dependencies.frameworkStateStore = frameworkStateStore;
    this.logger.debug('Framework state manager set in PromptResourceHandler');
  }

  setFrameworkManager(frameworkManager: FrameworkManager): void {
    this.dependencies.frameworkManager = frameworkManager;
    this.logger.debug('Framework manager set in PromptResourceHandler');
  }

  /**
   * Bind the loader's live quarantine view.
   *
   * A setter rather than an eighth constructor argument: the factory is already at seven, and the
   * value is one live object for the process's lifetime, which is the same reason
   * `setFrameworkManager` exists. Passing it through `updateData` instead would give every reload
   * path its own chance to omit it.
   */
  setQuarantine(quarantine: QuarantineView): void {
    this.dependencies.quarantine = quarantine;
    this.logger.debug('Prompt quarantine view bound to PromptResourceHandler');
  }

  async handleAction(
    args: {
      action: PromptResourceActionId;
      [key: string]: any;
    },
    _extra: any
  ): Promise<ToolResponse> {
    const { action: requestedAction } = args;
    // A preview runs its TARGET's code path — `resolveDispatchAction` says which — so validation,
    // resolution and diffing have exactly one implementation and cannot disagree with the real
    // call. `args.action` itself stays `'preview'` all the way into the processor, which is what
    // each early return reads; there is no second field to keep in lockstep.
    //
    // The resolved value is bound to `action` rather than switched on inline because two gates —
    // `verify:action-metadata` and `validate:registry-coherence` — read this dispatch table by
    // locating the literal `switch (action)`. Switching on the call expression compiled and passed
    // every test while making both gates return zero rows for this file, which each reports as a
    // clean result. Telemetry keeps `requestedAction`: recording a preview as a delete would log a
    // deletion that did not happen.
    const action = resolveDispatchAction(args) as PromptResourceActionId;
    this.logger.info(`📝 Prompt Resource: Executing action "${requestedAction}"`);
    recordActionInvocation('resource_manager', requestedAction, 'received');

    try {
      let response: ToolResponse;

      switch (action) {
        case 'create':
          response = await this.lifecycleService.createPrompt(args);
          break;
        case 'validate':
          response = await this.lifecycleService.validatePrompt(args);
          break;
        case 'analyze_type':
          response = await this.discoveryService.analyzePromptType(args);
          break;
        case 'update':
          response = await this.lifecycleService.updatePrompt(args);
          break;
        case 'delete':
          response = await this.lifecycleService.deletePrompt(args);
          break;
        case 'reload':
          response = await this.reloadPrompts(args);
          break;
        case 'list':
          response = await this.discoveryService.listPrompts(args);
          break;
        case 'inspect':
          response = await this.discoveryService.inspectPrompt(args);
          break;
        case 'analyze_gates':
          response = await this.discoveryService.analyzePromptGates(args);
          break;
        case 'guide':
          response = await this.discoveryService.guidePromptActions(args);
          break;
        case 'history':
          response = await this.versioningService.handleHistory(args);
          break;
        case 'rollback':
          response = await this.versioningService.handleRollback(args);
          break;
        case 'compare':
          response = await this.versioningService.handleCompare(args);
          break;
        case 'copy':
          response = await this.copyService.copyPrompt(args);
          break;
        // Reached only when `preview_action` is absent, which the router refuses ahead of
        // dispatch. Kept because the handler is also called directly, and "Unknown action:
        // preview" would name the wrong problem.
        case 'preview':
          throw new ValidationError(
            'action:"preview" requires \'preview_action\' — a preview of WHAT. ' +
              'Valid values for prompt are: "update", "delete", "rollback", "copy".'
          );
        default:
          recordActionInvocation('resource_manager', requestedAction, 'unknown');
          throw new ValidationError(`Unknown action: ${requestedAction}`);
      }

      response = this.appendActionWarnings(response, requestedAction);
      recordActionInvocation('resource_manager', requestedAction, 'success');

      const resourceId = args['id'] as string | undefined;
      if (
        ['create', 'update', 'delete'].includes(requestedAction) &&
        response.isError !== true &&
        resourceId !== undefined &&
        resourceId !== ''
      ) {
        const operation =
          requestedAction === 'create'
            ? 'added'
            : requestedAction === 'delete'
              ? 'removed'
              : 'modified';
        // A create or update names the file it wrote (`saved`, under the call's location); only a
        // write that wrote nothing, and a delete, fall back to the default write folder's path.
        const saved: unknown = response.structuredContent?.['saved'];
        const promptsDir = this.dependencies.configManager.getResolvedPromptsDirectory();
        const category = (args['category'] as string | undefined) ?? 'general';
        const filePath =
          typeof saved === 'string'
            ? saved
            : `${promptsDir}/${slugifyCategoryDirectory(category)}/${resourceId}/prompt.yaml`;
        void logMcpToolChange(this.logger, {
          operation,
          resourceType: 'prompt',
          resourceId,
          filePath,
        });
      }

      return response;
    } catch (error) {
      recordActionInvocation('resource_manager', action, 'failure', {
        error: error instanceof Error ? error.message : String(error),
      });
      return this.handleError(error, action);
    }
  }

  private async reloadPrompts(args: any): Promise<ToolResponse> {
    const reason = args.reason || 'Manual reload requested';

    let response = `🔄 **Reloading Prompts System**\n\n`;
    response += `**Reason**: ${reason}\n`;
    response += `**Mode**: ${args.full_restart ? 'Full Server Restart' : 'Hot Reload'}\n\n`;

    if (args.full_restart) {
      setTimeout(() => this.dependencies.onRestart(reason), 1000);
      response += `⚡ **Server restart initiated**... Please wait for reconnection.\n`;
    } else {
      await this.dependencies.onRefresh();
      response += `✅ **Hot reload completed** - All prompts refreshed from disk.\n`;
    }

    return { content: [{ type: 'text' as const, text: response }], isError: false };
  }

  private appendActionWarnings(
    response: ToolResponse,
    actionId: PromptResourceActionId
  ): ToolResponse {
    const descriptor = PROMPT_RESOURCE_ACTION_MAP.get(actionId);
    if (!descriptor) {
      return response;
    }

    const warnings: string[] = [];
    if (descriptor.status !== 'working') {
      warnings.push(`Status: ${this.describeActionStatus(descriptor)}`);
    }

    if (descriptor.issues && descriptor.issues.length > 0) {
      descriptor.issues.forEach((issue) => {
        warnings.push(`${issue.severity === 'high' ? '❗' : '⚠️'} ${issue.summary}`);
      });
    }

    if (LEGACY_ACTION_ALIASES[actionId]) {
      warnings.push(`Prefer action="${LEGACY_ACTION_ALIASES[actionId]}" for canonical workflows.`);
    }

    if (warnings.length === 0) {
      return response;
    }

    const originalText = response.content?.[0]?.text ?? '';
    const note = `\n\n---\n⚠️ **Action Notes (${descriptor.displayName})**\n${warnings
      .map((warning) => `- ${warning}`)
      .join('\n')}`;

    return {
      ...response,
      content: [{ type: 'text' as const, text: `${originalText}${note}` }],
      isError: response.isError ?? false,
    };
  }

  private describeActionStatus(action: ActionDescriptor): string {
    switch (action.status) {
      case 'working':
        return '✅ Working';
      case 'planned':
        return '🗺️ Planned';
      case 'untested':
        return '🧪 Untested';
      default:
        return `⚠️ ${action.status}`;
    }
  }

  private handleError(error: unknown, context: string): ToolResponse {
    const { message } = utilsHandleError(error, context, this.logger);
    return { content: [{ type: 'text' as const, text: message }], isError: true };
  }
}

export function createPromptResourceHandler(
  logger: Logger,
  configManager: ConfigManager,
  frameworkStateStore: FrameworkStateStore | undefined,
  frameworkManager: FrameworkManager | undefined,
  onRefresh: () => Promise<void>,
  onRestart: (reason: string) => Promise<void>,
  resourceFileLocator?: ResourceFileLocatorPort,
  isCanonicalGateId?: (gateId: string) => boolean
): PromptResourceHandler {
  const dependencies: PromptResourceDependencies = {
    logger,
    configManager,
    onRefresh,
    onRestart,
    ...(frameworkStateStore ? { frameworkStateStore } : {}),
    ...(frameworkManager ? { frameworkManager } : {}),
    ...(resourceFileLocator !== undefined ? { resourceFileLocator } : {}),
    ...(isCanonicalGateId !== undefined ? { isCanonicalGateId } : {}),
  };

  return new PromptResourceHandler(dependencies);
}
