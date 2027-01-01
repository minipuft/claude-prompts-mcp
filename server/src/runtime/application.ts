// @lifecycle canonical - Bootstraps runtime modules and orchestrates startup lifecycle.
/**
 * Application Runtime Management
 * Manages application lifecycle, module coordination, and system health
 *
 * This is the streamlined version of the original ApplicationOrchestrator,
 * focused on runtime concerns while delegating execution to the execution engine.
 */

import { McpServer } from '@modelcontextprotocol/server';

// Import all module managers
import { CoalescingReloadRunner } from './coalescing-reload-runner.js';
import { createRuntimeFoundation } from './context.js';
import { loadPromptData, loadSkillsSyncExports } from './data-loader.js';
import { buildHealthReport } from './health.js';
import { buildPromptHotReloadOptions } from './hot-reload-auxiliaries.js';
import {
  publishPromptsChanged,
  publishResourcesChanged,
  publishToolsChanged,
} from './list-change-notifier.js';
import { initializeModules, isFrameworkSystemEnabledByConfig } from './module-initializer.js';
import { resolveRuntimeLaunchOptions, RuntimeLaunchOptions } from './options.js';
import { syncResourceIndex } from './resource-index-resync.js';
import { registerMcpResources as registerMcpResourcesOn } from './resource-registration.js';
import { resolveServingUnitScope } from './serving-unit-scope.js';
import { startServerWithManagers } from './startup-server.js';
import { TelemetryLifecycle } from './telemetry-lifecycle.js';

import type { ConvertedPrompt } from '#engine/execution/types.js';
import type { ServerLifecycle, TransportRouter } from '#infra/http/index.js';
import type { ApiRouter } from '#mcp/http/api.js';
import type { McpToolRouter } from '#mcp/tools/index.js';
import type { HotReloadEvent } from '#modules/hot-reload/hot-reload-observer.js';
import type { Category, PromptData } from '#modules/prompts/types.js';
import type { QuarantineView } from '#shared/utils/resource-quarantine.js';
import type { ListChangeTargets } from './list-change-notifier.js';
import type { PathResolver } from './paths.js';
import type { ResourceLocationLedger } from './resource-location-report.js';
import type { McpServerFactory } from '@modelcontextprotocol/server';

import { FrameworkStateStore } from '#engine/frameworks/framework-state-store.js';
import { GateManager } from '#engine/gates/gate-manager.js';
import { ConfigLoader, TransportConfigError } from '#infra/config/index.js';
import { HookRegistry } from '#infra/hooks/index.js';
import { Logger } from '#infra/logging/index.js';
import { McpNotificationEmitter } from '#infra/observability/notifications/index.js';
import { PromptAssetManager } from '#modules/prompts/index.js';
import { reloadPromptData } from '#modules/prompts/prompt-refresh-service.js';
import { ConversationStore, createConversationStore } from '#modules/text-refs/conversation.js';
import { TextReferenceStore } from '#modules/text-refs/index.js';
import { ResolvedFrameworkConfig, TransportMode } from '#shared/types/index.js';
import { PathSettingError } from '#shared/utils/path-setting.js';
import { identityResolverOptions } from '#shared/utils/request-identity-resolver.js';
import { ServiceOrchestrator } from '#shared/utils/service-orchestrator.js';

/**
 * Application Runtime class
 * Coordinates all modules and manages application lifecycle
 */
export class Application {
  private logger!: Logger;
  private configManager!: ConfigLoader;
  private textReferenceStore!: TextReferenceStore;
  private conversationStore!: ConversationStore;
  private promptManager!: PromptAssetManager;
  private mcpToolsManager!: McpToolRouter;
  private frameworkStateStore!: FrameworkStateStore;
  private gateManager?: GateManager;
  /**
   * The merged refusal record the resource index reads, owned by the composition root.
   *
   * Assigned from `initializeModules` and never built here: this class holds the prompt and gate
   * managers and no framework or style loader, so anything it assembled would be a partial view
   * wearing a complete name — which is exactly what the reload path used to pass (P4.25). Live by
   * reference, so a repair between two syncs is reflected without re-registering anything.
   */
  private indexQuarantine?: QuarantineView;
  /** The collector `initializeModules` built; every hot-reload re-sync records into it. */
  private locationLedger?: ResourceLocationLedger;
  private hookRegistry!: HookRegistry;
  private notificationEmitter!: McpNotificationEmitter;
  private telemetryLifecycle?: TelemetryLifecycle;
  private pathResolver!: PathResolver;
  private transportRouter!: TransportRouter;
  private apiRouter: ApiRouter | undefined;
  private serverLifecycle: ServerLifecycle | undefined;

  // MCP Server instance
  private mcpServer!: McpServer;

  // Application data
  private _promptsData: PromptData[] = [];
  private _categories: Category[] = [];
  private _convertedPrompts: ConvertedPrompt[] = [];
  private promptsDirectory?: string;
  /**
   * The `paths.resources` list the last data load ran under; empty when the config names none.
   * With a list in force an empty catalog is the operator's choice, not a broken bundle (R3n).
   */
  private resourceLocationsInForce: readonly string[] = [];
  private hotReloadInitialized = false;
  private promptReloads = new CoalescingReloadRunner((event) => this.reloadPromptsFromDisk(event));
  private promptHotReloadHandler = (event: HotReloadEvent) => this.handlePromptHotReload(event);

  private memoryOptimizationInterval: NodeJS.Timeout | undefined;
  private debugOutput: boolean;
  private runtimeOptions: RuntimeLaunchOptions;
  private serviceOrchestrator: ServiceOrchestrator;
  private serverRoot?: string;
  private transportType?: TransportMode;

  private frameworksConfigListener:
    | ((newConfig: ResolvedFrameworkConfig, previousConfig: ResolvedFrameworkConfig) => void)
    | undefined;
  /**
   * Conditional debug logging to prevent output flood during tests
   */
  private debugLog(message: string, ...args: any[]): void {
    if (this.debugOutput) {
      console.error(`DEBUG: ${message}`, ...args);
    }
  }

  constructor(logger?: Logger, runtimeOptions?: RuntimeLaunchOptions) {
    // Will be initialized in startup() if not provided
    if (logger) {
      this.logger = logger;
    }
    this.runtimeOptions = runtimeOptions ?? resolveRuntimeLaunchOptions();
    this.serviceOrchestrator = new ServiceOrchestrator();

    // Startup trace prints only under --verbose/--debug-startup. This previously
    // gated on `!testEnvironment` (CI/jest/test-arg detection) instead, which is
    // orthogonal to verbosity: a normal operator launch is not a test environment,
    // so `debugOutput` was `true` and every "DEBUG: " line printed to stderr
    // regardless of `--quiet`'s STDIO default. `verbose` already folds in both
    // flags (`resolveRuntimeLaunchOptions`), so no new flag is needed.
    this.debugOutput = this.runtimeOptions.verbose;
  }

  /**
   * Initialize all modules in the correct order
   */
  async startup(): Promise<void> {
    try {
      //  Core Foundation
      this.debugLog('Starting  - Core Foundation...');
      await this.initializeFoundation();
      this.debugLog(' completed successfully');

      // Start telemetry (SDK init + exporter connection, no-ops if disabled)
      if (this.telemetryLifecycle) {
        await this.telemetryLifecycle.start();
      }

      // Data Loading and Processing
      this.debugLog('Starting  - Data Loading and Processing...');
      await this.loadAndProcessData();
      this.debugLog(' completed successfully');

      // Module Initialization
      this.debugLog('Starting - Module Initialization...');
      await this.initializeModulesPrivate();
      this.debugLog('completed successfully');

      // Server Setup and Startup
      this.debugLog('Starting - Server Setup and Startup...');
      await this.startServer();
      this.debugLog('completed successfully');
      this.debugLog('All startup phases completed, server should be running...');

      this.logger.info('Application startup completed successfully');
    } catch (error) {
      // The entry point prints a path-setting or transport-config refusal once; logging it here
      // too repeats it with a stack.
      if (error instanceof PathSettingError) throw error;
      if (error instanceof TransportConfigError) throw error;
      if (this.logger) {
        this.logger.error('Error during application startup:', error);
      } else {
        console.error('Error during application startup:', error);
      }
      throw error;
    }
  }

  // Expose data for testing
  get config() {
    return this.configManager?.getConfig();
  }

  get promptsData() {
    return this._promptsData;
  }

  get convertedPrompts() {
    return this._convertedPrompts;
  }

  get categories() {
    return this._categories;
  }

  /**
   *  Initialize foundation (configuration, logging, basic services)
   */
  private async initializeFoundation(): Promise<void> {
    const foundation = await createRuntimeFoundation(this.runtimeOptions, {
      logger: this.logger,
      configManager: this.configManager,
      serviceOrchestrator: this.serviceOrchestrator,
    });

    this.runtimeOptions = foundation.runtimeOptions;
    this.logger = foundation.logger;
    // Cast safe: runtime/ composition root creates the concrete ConfigManager
    this.configManager = foundation.configManager as ConfigLoader;
    this.serviceOrchestrator = foundation.serviceOrchestrator;
    this.serverRoot = foundation.serverRoot;
    this.transportType = foundation.transport;
    this.pathResolver = foundation.pathResolver;

    // `ConfigLoader#getTransportMode()` no longer scans `process.argv` (row 4.12) — it returns
    // whatever this setter last gave it. Called exactly once, here, with the SAME value
    // `TransportRouter.determineTransport` produced for `this.transportType` (the transport the
    // server is actually serving), so a caller holding only the configManager — the
    // identity-resolution closure in `pipeline-builder.ts` — reads an answer that cannot disagree
    // with what got wired up.
    this.configManager.setTransportMode(foundation.transport);

    const transport = foundation.transport;

    // Check verbosity flags for conditional logging
    const isVerbose = this.runtimeOptions.verbose;
    const isQuiet = this.runtimeOptions.quiet;

    // Monitor framework feature toggles and log state changes
    await this.setupFrameworkConfigListener();

    // Only show startup messages if not in quiet mode
    if (!isQuiet) {
      this.logger.info('Starting MCP Claude Prompts Server...');
      this.logger.info(`Transport: ${transport}`);
    }

    if (isVerbose) {
      this.logger.info(`Server root: ${this.serverRoot}`);
      this.logger.info(`Config file: ${this.configManager.getConfigPath()}`);
      this.logger.debug(`Command line args: ${JSON.stringify(this.runtimeOptions.args)}`);
      this.logger.debug(`Process working directory: ${process.cwd()}`);
    }

    this.textReferenceStore = new TextReferenceStore(this.logger);
    this.conversationStore = createConversationStore(this.logger);

    this.mcpServer = this.constructMcpServer();
    this.debugLog('McpServer created successfully');

    // Initialize hook registry and notification emitter
    this.hookRegistry = new HookRegistry(this.logger);
    this.notificationEmitter = new McpNotificationEmitter(this.logger);
    // `.server`, not the McpServer: SDK v2 moved `notification()` onto the inner `Server`,
    // and the emitter's `canSend()` reads `typeof server.notification === 'function'` — so
    // binding the wrapper made every notification a debug-level skip on both transports
    // (measured 2026-09-20, `Cannot send notification` x5, `Notification sent` x0).
    this.notificationEmitter.setServer(this.mcpServer.server);
    this.debugLog('HookRegistry and McpNotificationEmitter initialized');

    // Initialize telemetry lifecycle (creates runtime + hook observer, does not start SDK yet)
    const serverConfig = this.configManager.getConfig().server;
    const telemetryConfig = this.configManager.getTelemetryConfig();
    this.telemetryLifecycle = new TelemetryLifecycle({
      config: telemetryConfig,
      logger: this.logger,
      hookRegistry: this.hookRegistry,
      serviceName: serverConfig.name,
      serviceVersion: serverConfig.version,
    });
    this.debugLog('TelemetryLifecycle initialized');

    // Only log completion in verbose mode
    if (isVerbose) {
      this.debugLog('About to log foundation initialized');
      this.logger.info('Foundation modules initialized');
      this.debugLog('Foundation initialized log completed');
    }
    this.debugLog('initializeFoundation completed successfully');
  }

  /**
   * Load and process prompt data
   */
  private async loadAndProcessData(): Promise<void> {
    if (!this.promptManager) {
      this.promptManager = new PromptAssetManager(
        this.logger,
        this.textReferenceStore,
        this.conversationStore,
        this.configManager,
        this.mcpServer
      );
    }

    const loadParams = {
      logger: this.logger,
      configManager: this.configManager,
      promptManager: this.promptManager,
      runtimeOptions: this.runtimeOptions,
      pathResolver: this.pathResolver,
    } as const;

    const optionalParams: Partial<Parameters<typeof loadPromptData>[0]> = {};

    if (this.serverRoot !== undefined) {
      optionalParams.serverRoot = this.serverRoot;
    }
    if (this.mcpToolsManager) {
      optionalParams.mcpToolsManager = this.mcpToolsManager;
    }
    if (this.apiRouter) {
      optionalParams.apiRouter = this.apiRouter;
    }

    const result = await loadPromptData({ ...loadParams, ...optionalParams });

    this._promptsData = result.promptsData;
    this._categories = result.categories;
    this._convertedPrompts = result.convertedPrompts;
    this.promptsDirectory = result.promptsDirectory;

    // R3n: with a `paths.resources` list in force the count is always visible, zero included, on
    // one stderr line. WARN because it is the level that reaches stderr on both transports; INFO
    // stays in the log file under STDIO. Read through the resolver, the list's one reader.
    this.resourceLocationsInForce = this.pathResolver.getConfiguredResourceLocations();
    if (this.resourceLocationsInForce.length > 0) {
      this.logger.warn(
        `Resource locations: ${result.promptsData.length} prompts across ` +
          `${this.resourceLocationsInForce.length} locations ` +
          `(${this.resourceLocationsInForce.join(', ')})`
      );
    }
  }

  /**
   * Initialize remaining modules with loaded data
   */
  private async initializeModulesPrivate(): Promise<void> {
    const result = await initializeModules({
      logger: this.logger,
      configManager: this.configManager,
      runtimeOptions: this.runtimeOptions,
      promptsData: this._promptsData,
      categories: this._categories,
      convertedPrompts: this._convertedPrompts,
      promptManager: this.promptManager,
      textReferenceStore: this.textReferenceStore,
      mcpServer: this.mcpServer,
      serverRoot: this.serverRoot,
      pathResolver: this.pathResolver,
      hookRegistry: this.hookRegistry,
      notificationEmitter: this.notificationEmitter,
      callbacks: {
        fullServerRefresh: () => this.fullServerRefresh(),
        restartServer: (reason: string) => this.restartServer(reason),
        handleFrameworkConfigChange: (config, previous) =>
          this.handleFrameworkConfigChange(config, previous),
      },
    });

    this.frameworkStateStore = result.frameworkStateStore;
    this.gateManager = result.gateManager;
    this.mcpToolsManager = result.mcpToolsManager;
    this.indexQuarantine = result.indexQuarantine;
    this.locationLedger = result.locationLedger;

    const currentFrameworkConfig = this.configManager.getFrameworksConfig();
    await this.syncFrameworkSystemStateFromConfig(
      currentFrameworkConfig,
      'Framework configuration synchronized during initialization'
    );

    await this.ensurePromptHotReload();

    // Register MCP resources for token-efficient read-only access
    this.registerMcpResources(this.mcpServer);

    // Route tool-list-changed to whichever transport is serving. HTTP has no
    // long-lived instance to push from, so it publishes through the handler's
    // notifier; STDIO pushes from the instance `serveStdio` pinned.
    // The notifier stays async so the routing can change without rippling into
    // every caller, though both publish paths are synchronous today.
    this.mcpToolsManager.setToolsChangedNotifier(async () => {
      publishToolsChanged(this.listChangeTargets());
    });

    this.logger.info('All modules initialized successfully');
  }

  /**
   * Register MCP resources for prompts, gates, frameworks, and observability.
   * Resources provide 5-16x more token-efficient discovery than tool-based list operations.
   */
  /**
   * Construct an unregistered `McpServer` shell.
   *
   * Capabilities are declared per instance, so every serving unit — the STDIO
   * connection and each HTTP request — advertises the same surface.
   */
  private constructMcpServer(): McpServer {
    const config = this.configManager.getConfig();
    return new McpServer(
      {
        name: config.server.name,
        version: config.server.version,
      },
      {
        capabilities: {
          prompts: { listChanged: true },
          tools: { listChanged: true },
          resources: { listChanged: true },
        },
      }
    );
  }

  /**
   * Build the factory the SDK calls once per serving unit.
   *
   * Protocol revision 2026-07-28 removes protocol sessions: `createMcpHandler`
   * constructs a fresh `McpServer` for each HTTP request, and `serveStdio` one
   * per connection. Only the server shell and its tool/resource bindings are
   * per-unit — the executors, managers, and stores those bindings close over
   * stay the singletons built during module initialization, so this is a
   * binding step rather than a second startup.
   */
  createMcpServerFactory(): McpServerFactory {
    return async (ctx) => {
      const server = this.constructMcpServer();
      // The advertised tool surface is state-dependent, and that state is
      // workspace-scoped. `ctx` is the only scope signal available here: the
      // schema is built now, before any call has been dispatched, so the
      // per-call `extra` the rest of the server reads does not exist yet.
      const scope = resolveServingUnitScope(ctx, identityResolverOptions(this.configManager));
      // `stage` is what the failure names, so a request that cannot be served
      // says which step failed instead of carrying a bare message from
      // somewhere inside it. The error is rethrown, never swallowed: the SDK
      // answers this request with an error and calls this factory again for the
      // next one, which succeeds if the cause was transient. Returning a server
      // whose binding did not finish would advertise a tool surface missing the
      // tools that failed to bind, and every client reads that as success.
      let stage = 'tools';
      try {
        await this.mcpToolsManager.registerAllTools(server, scope);
        stage = 'resources';
        this.registerMcpResources(server);
        // Prompts bind per unit for the same reason tools do. They were the one
        // primitive left on the construction-time shell, so `prompts/list` came
        // back empty on a live connection while startup logged them as
        // registered.
        stage = 'prompts';
        if (this._convertedPrompts.length > 0) {
          await this.promptManager.registerAllPrompts(this._convertedPrompts, server);
        }
      } catch (error) {
        const why = `Failed to bind ${stage} for this request's MCP server: ${String(error)}`;
        throw new Error(why, { cause: error });
      }
      return server;
    };
  }

  /**
   * The same factory, wrapped to capture the instance STDIO pins.
   *
   * `serveStdio` builds exactly one server for the connection's lifetime, and
   * the handle it returns exposes only `close()` — there is no notifier on it.
   * The pinned instance is therefore the only thing that can push a
   * notification over STDIO, so it is recorded as it is built.
   *
   * HTTP needs no equivalent: it has no long-lived instance to record, and
   * publishes through the handler's own `notify` facade instead.
   */
  createStdioServerFactory(): McpServerFactory {
    const build = this.createMcpServerFactory();
    return async (ctx) => {
      const server = (await build(ctx)) as McpServer;
      this.mcpServer = server;
      this.mcpToolsManager.setPinnedServer(server);
      this.notificationEmitter.setServer(server.server);
      return server;
    };
  }

  /**
   * Tell clients the resource list changed, through whichever transport serves.
   *
   * Resources are hot-reloaded, so without this a client holds a stale list
   * until it re-lists on its own. The channel existed but had no producer; the
   * prompt hot-reload completion below is it.
   */
  private notifyResourcesChanged(): void {
    publishResourcesChanged(this.listChangeTargets());
  }

  /** Collaborators the list-change routing picks between. */
  private listChangeTargets(): ListChangeTargets {
    return {
      httpPublisher: this.transportRouter?.getHttpHandler()?.notify,
      pinnedServer: this.mcpServer,
      logger: this.logger,
    };
  }

  private registerMcpResources(target: McpServer): void {
    registerMcpResourcesOn(target, {
      logger: this.logger,
      configManager: this.configManager,
      frameworkStateStore: this.frameworkStateStore,
      mcpToolsManager: this.mcpToolsManager,
      ...(this.gateManager ? { gateManager: this.gateManager } : {}),
      getConvertedPrompts: () => this._convertedPrompts,
    });
  }

  // Workflow registration completely removed - chains handle all multi-step execution

  /**
   * Setup and start the server
   */
  private async startServer(): Promise<void> {
    const startupParams: Parameters<typeof startServerWithManagers>[0] = {
      logger: this.logger,
      configManager: this.configManager,
      promptManager: this.promptManager,
      mcpToolsManager: this.mcpToolsManager,
      mcpServerFactory: this.createMcpServerFactory(),
      stdioServerFactory: this.createStdioServerFactory(),
      runtimeOptions: this.runtimeOptions,
      promptsData: this._promptsData,
      categories: this._categories,
      convertedPrompts: this._convertedPrompts,
    };

    if (this.transportType !== undefined) {
      startupParams.transportType = this.transportType;
    }

    const { transportRouter, apiRouter, serverLifecycle } =
      await startServerWithManagers(startupParams);

    this.transportRouter = transportRouter;
    this.apiRouter = apiRouter;
    this.serverLifecycle = serverLifecycle;
  }

  /**
   * Graceful shutdown
   */
  async shutdown(): Promise<void> {
    try {
      this.logger?.info('Initiating application shutdown...');

      // The order below IS the contract, and no type checker sees it:
      // `tests/unit/runtime/application-shutdown-order.test.ts` records the sequence so a
      // step cannot move silently. Telemetry flushes while the services it instruments are
      // still up, the transport stops before the stores it routes into, background services
      // stop before the surfaces that schedule work on them, and the database closes last.
      await this.shutdownTelemetry();
      await this.shutdownServerLifecycle();
      await this.shutdownIfSupported(this.transportRouter, 'transport manager');
      await this.shutdownIfSupported(this.frameworkStateStore, 'framework state manager');
      await this.shutdownIfSupported(this.promptManager, 'prompt assets');

      // Registered background services (watchers, timers, etc.)
      await this.serviceOrchestrator.stopAll();

      await this.shutdownIfSupported(this.apiRouter, 'API manager');
      await this.shutdownIfSupported(this.mcpToolsManager, 'MCP tools manager');
      await this.shutdownChainSessionStore();
      await this.shutdownMetricsCollector();
      await this.shutdownIfSupported(this.conversationStore, 'conversation manager');
      await this.shutdownIfSupported(this.textReferenceStore, 'text reference manager');

      this.stopConfigWatching();
      this.cleanup();
      await this.closeDatabase();

      this.logger?.info('Application shutdown completed successfully');
    } catch (error) {
      if (this.logger) {
        this.logger.error('Error during shutdown:', error);
      } else {
        console.error('Error during shutdown (logger not available):', error);
      }
      throw error;
    }
  }

  /**
   * Flush telemetry spans before the services they describe are torn down.
   *
   * Guarded like the subsystems below: an exporter that cannot reach its collector must not
   * be the reason a server fails to stop.
   */
  private async shutdownTelemetry(): Promise<void> {
    if (!this.telemetryLifecycle) {
      return;
    }

    try {
      await this.telemetryLifecycle.shutdown();
    } catch (error) {
      this.reportTeardownFailure('telemetry', error);
    }
  }

  /**
   * Stop the server/listener layer.
   *
   * Deliberately NOT routed through `shutdownIfSupported`: this call is unguarded, so a
   * failure here reaches the single outer boundary in `shutdown()` instead of being warned
   * and swallowed.
   */
  private async shutdownServerLifecycle(): Promise<void> {
    if (!this.serverLifecycle) {
      return;
    }

    this.logger?.debug('Shutting down server manager...');
    await this.serverLifecycle.shutdown();
  }

  /**
   * Report a subsystem teardown failure.
   *
   * `this.logger` is guaranteed set on every reachable path to `shutdown()`: `startApplication`
   * only returns an `Application` (so only lets `src/index.ts` obtain one to call `.shutdown()`
   * on) after `startup()` -- and therefore `initializeFoundation()`'s `this.logger =
   * foundation.logger` assignment -- has already resolved; every direct constructor caller in
   * this repo (`tests/unit/runtime/*.test.ts`) passes a logger in; and `createApplication` has
   * no caller anywhere in `src/` or `cli/` besides `startApplication` itself. Measured
   * 2026-09-16 for P4.44 (`plans/technical-debt/resource-surface-consolidation-2026-08-27.md`,
   * ruling R28 amendment) -- a direct stderr write was tried first and reverted once this held:
   * `logger.warn` already reaches stderr under STDIO outside CI (`infra/logging/index.ts`,
   * fixed by #307/e50095ac), so a second, unconditional channel only duplicated every teardown
   * failure on a default deployment for a `this.logger === undefined` case that cannot occur.
   * The `this.logger?.` optional chain stays for the type (`private logger!: Logger` still
   * predates a runtime guarantee), but if a future caller ever reaches this with no logger, the
   * failure silently drops -- the same way `startup()`'s own `catch` treats a pre-foundation
   * failure at present. Falsifies if a new caller obtains an `Application` before `startup()`
   * resolves, or `createApplication` gains an external caller.
   */
  private reportTeardownFailure(label: string, error: unknown): void {
    this.logger?.warn(`Error shutting down ${label}:`, error);
  }

  /**
   * Stop the chain session store's expiry scheduler and persist its last state. The store is
   * owned through the tool router's prompt executor, which nothing else tears down; it runs
   * before the database closes because its final save is a write. The router is unset when
   * startup failed before modules initialized, and the store is unset until the executor is
   * wired.
   */
  private async shutdownChainSessionStore(): Promise<void> {
    const router = this.mcpToolsManager as McpToolRouter | undefined;
    const store = router === undefined ? undefined : router.getChainSessionStore();
    if (store === undefined) {
      return;
    }
    try {
      await store.cleanup();
    } catch (error) {
      this.reportTeardownFailure('chain session store', error);
    }
  }

  /**
   * Stop the metrics collector's memory-sampling interval. The collector is built by the
   * module initializer and owned through the tool router, which has no teardown of it; it
   * stops after the router so nothing records into a collector that is already stopped. The
   * router itself is unset when startup failed before modules initialized.
   */
  private async shutdownMetricsCollector(): Promise<void> {
    if (!this.mcpToolsManager) {
      return;
    }
    await this.shutdownIfSupported(this.mcpToolsManager.getMetricsCollector(), 'metrics collector');
  }

  /**
   * Stop one subsystem that MAY expose `shutdown()`.
   *
   * The duck-typing describes this class's own wiring rather than the collaborators: which
   * of these fields is assigned depends on the transport and on how far startup got, and
   * several of the declared types carry no shutdown method at all. A failure is warned and
   * swallowed on purpose -- one subsystem that cannot stop must not strand the ones after
   * it, and the database close at the end of `shutdown()` is what must always be reached.
   */
  private async shutdownIfSupported(component: unknown, label: string): Promise<void> {
    if (component === null || (typeof component !== 'object' && typeof component !== 'function')) {
      return;
    }

    const candidate = component as { shutdown?: () => unknown };
    if (typeof candidate.shutdown !== 'function') {
      return;
    }

    this.logger?.debug(`Shutting down ${label}...`);
    try {
      await candidate.shutdown();
    } catch (error) {
      this.reportTeardownFailure(label, error);
    }
  }

  /**
   * Detach the framework config listener, then stop the config file watcher.
   */
  private stopConfigWatching(): void {
    if (!this.configManager) {
      return;
    }

    if (this.frameworksConfigListener) {
      this.configManager.removeListener('frameworksConfigChanged', this.frameworksConfigListener);
      this.frameworksConfigListener = undefined;
    }
    this.configManager.stopWatching();
  }

  /**
   * Close the database LAST. Every subsystem above may still write on its way down
   * (state stores flush, the chain manager clears its PID-owned rows), so closing
   * earlier would turn an orderly shutdown into a series of writes against a closed
   * handle. This is also the only place the WAL gets checkpointed: nothing called
   * `SqliteEngine.shutdown()` before, so the log grew unbounded across restarts.
   */
  private async closeDatabase(): Promise<void> {
    const { SqliteEngine } = await import('#infra/database/sqlite-engine.js');
    await SqliteEngine.shutdownInstance();
  }

  /**
   * Perform a full server refresh (hot-reload).
   * This reloads all prompts from disk and updates all relevant modules.
   */
  public async fullServerRefresh(): Promise<void> {
    this.logger.info('🔥 Application: Starting full server refresh (hot-reload)...');
    try {
      // Step 1: Reload all prompt data from disk by re-running the data loading phase.
      // This updates the application's internal state with the latest file contents.
      await this.loadAndProcessData();
      this.logger.info('✅ Data reloaded and processed from disk.');

      // Step 2: Framework hot-reload integration now handled by enhanced base components
      this.logger.info('✅ Framework capabilities integrated into base components');

      // Step 2.5:  - Simple framework switching status check
      const switchingStatus = {
        currentFramework: 'basic',
        currentFrameworkName: 'Basic Framework',
        enabledFrameworks: 1,
        availableFrameworks: 1,
      };
      this.logger.info(
        `✅ Framework switching system ready: ${switchingStatus.currentFrameworkName} active ` +
          `(${switchingStatus.enabledFrameworks}/${switchingStatus.availableFrameworks} frameworks available)`
      );

      // complexity removed - focusing on simple framework switching instead of multi-framework consensus

      // Step 3: Propagate the new data to all dependent modules.
      // This ensures all parts of the application are synchronized with the new state.

      if (this.mcpToolsManager) {
        this.mcpToolsManager.updateData(this._promptsData, this._convertedPrompts, this.categories);
        this.logger.info('✅ McpToolsManager updated with new data.');
      }

      if (this.apiRouter) {
        // The API router only exists on the Streamable HTTP transport.
        this.apiRouter.updateData(this._promptsData, this._categories, this.convertedPrompts);
        this.logger.info('✅ ApiRouter updated with new data.');
      }

      // Step 3.5: Re-sync resource index for hook consumption.
      //
      // Deliberately uncaught. `fullServerRefresh` already has one error boundary at the
      // bottom of this method, which logs and re-throws to the caller; an inner catch
      // meant that boundary never fired while the refresh went on to report
      // "completed successfully" over a stale index.
      if (this.serverRoot) {
        await syncResourceIndex({
          pathResolver: this.pathResolver,
          logger: this.logger,
          indexQuarantine: this.indexQuarantine,
          locationLedger: this.locationLedger,
        });
      }

      // Step 4: Notify MCP clients that the prompt list has changed (proper hot-reload)
      // This follows MCP protocol - clients will re-query the server for the updated list
      publishPromptsChanged(this.listChangeTargets());
      this.logger.info('✅ Prompts list_changed notification sent to MCP clients.');

      // Step 5:  - Workflow registration removed

      this.logger.info('🚀 Full server refresh completed successfully.');
    } catch (error) {
      this.logger.error('❌ Error during full server refresh:', error);
      // Re-throw the error so the caller can handle it appropriately.
      throw error;
    }
  }

  private async ensurePromptHotReload(): Promise<void> {
    if (this.hotReloadInitialized) {
      return;
    }

    if (!this.promptManager || !this.promptsDirectory || !this.mcpToolsManager) {
      return;
    }

    try {
      const serviceName = 'prompt-hot-reload';
      if (!this.serviceOrchestrator.hasService(serviceName)) {
        this.serviceOrchestrator.register({
          name: serviceName,
          start: async () => {
            const hotReloadOptions = await buildPromptHotReloadOptions({
              logger: this.logger,
              mcpToolsManager: this.mcpToolsManager,
              gateManager: this.gateManager,
              scriptLoader: this.promptManager.getModules().converter.getScriptToolLoader(),
              promptsDir: this.promptsDirectory ?? undefined,
              configManager: this.configManager,
              pathResolver: this.pathResolver,
              livePrompts: () => this._convertedPrompts,
            });

            await this.promptManager.startHotReload(
              this.promptsDirectory!,
              this.promptHotReloadHandler,
              hotReloadOptions
            );
          },
          stop: async () => {
            await this.promptManager.stopHotReload();
            this.hotReloadInitialized = false;
          },
        });
      }

      await this.serviceOrchestrator.startService(serviceName);
      this.hotReloadInitialized = true;
      this.logger.info('🔄 Prompt hot reload monitoring activated');
    } catch (error) {
      this.logger.error('Failed to start prompt hot reload monitoring:', error);
    }
  }

  private async handlePromptHotReload(event: HotReloadEvent): Promise<void> {
    if (!this.promptManager || !this.mcpToolsManager) {
      this.logger.warn('Hot reload triggered before prompt systems initialized; ignoring event.');
      return;
    }

    // Never dropped: an event landing while a reload runs is folded into one reload after it.
    // A failure propagates to the observer callback's catch in `PromptAssetManager`.
    await this.promptReloads.submit(event);
  }

  private async reloadPromptsFromDisk(event: HotReloadEvent): Promise<void> {
    this.logger.info(
      `🔥 Hot reload event received (${event.type}): ${
        event.reason
      } [${event.affectedFiles.join(', ')}]`
    );

    const result = await reloadPromptData({
      configManager: this.configManager,
      promptManager: this.promptManager,
      mcpToolsManager: this.mcpToolsManager,
    });

    // Resolve the exported-prompt set from the reloaded content BEFORE publishing
    // anything a per-request shell reads. `createMcpServerFactory` builds a fresh
    // `McpServer` per HTTP request and registers straight from `_convertedPrompts` plus
    // whatever export set is current at that moment; an `await` sitting between those two
    // writes let a request land in between and filter fresh content against the export
    // set the PREVIOUS reload left behind. `loadPromptData` (startup, and the manual
    // `fullServerRefresh` path) never had this gap, because it resolves the export set
    // before returning and the caller only publishes afterward — this path publishes and
    // resolves in the opposite order, which is the defect. Every write below runs
    // synchronously once the export set is known, closing the window.
    const exportedPromptIds = await loadSkillsSyncExports(
      this.pathResolver,
      this.logger,
      result.convertedPrompts.map((prompt) => `${prompt.category}/${prompt.id}`)
    );

    this._promptsData = result.promptsData;
    this._convertedPrompts = result.convertedPrompts;
    this._categories = result.categories;
    this.promptsDirectory = result.promptsDirectory;

    if (this.apiRouter) {
      this.apiRouter.updateData(this._promptsData, this._categories, this._convertedPrompts);
    }

    this.promptManager.setExportedPromptIds(exportedPromptIds);

    // Content refresh alone updates every already-bound handler, on every
    // shell, because handlers resolve through the live map at call time.
    // Re-binding still matters for ids that did not exist when the serving
    // shell was built; the dedup guard makes it a no-op for the rest.
    const count = await this.promptManager.registerAllPrompts(
      this._convertedPrompts,
      this.mcpServer
    );
    this.logger.info(`🔁 Refreshed prompts after hot reload (${count} newly bound).`);
    publishPromptsChanged(this.listChangeTargets());

    // Prompt resources project `_convertedPrompts`, so a reload changes the
    // resource list too. Prompts were already announced above; resources
    // were the half that had no producer.
    this.notifyResourcesChanged();

    this.logger.info('✅ Prompt data refreshed from filesystem changes.');
  }

  /**
   * Restart the application by shutting down and exiting with a restart code.
   * Relies on a process manager (e.g., PM2) to restart the process.
   */
  public async restartServer(reason: string = 'Manual restart'): Promise<void> {
    this.logger.info(`🚨 Initiating server restart. Reason: ${reason}`);
    try {
      // Ensure all current operations are gracefully shut down.
      await this.shutdown();
      this.logger.info('✅ Server gracefully shut down. Exiting with restart code.');
    } catch (error) {
      this.logger.error('❌ Error during pre-restart shutdown:', error);
    } finally {
      // Exit with a specific code that a process manager can detect.
      process.exit(100);
    }
  }

  /**
   * Get application status
   */
  getStatus(): {
    running: boolean;
    transport?: string;
    promptsLoaded: number;
    categoriesLoaded: number;
    serverStatus?: any;
    executionCoordinator?: {
      totalExecutions: number;
      promptExecutions: number;
      chainExecutions: number;
      // workflowExecutions: number; // removed, workflows tracked as advanced chains
      successRate: number;
    };
  } {
    const executionCoordinatorStatus = {
      totalExecutions: 0,
      promptExecutions: 0,
      chainExecutions: 0,
      successRate: 1.0,
    };

    return {
      running: this.serverLifecycle?.isRunning() || false,
      transport: this.transportRouter?.getTransportType(),
      promptsLoaded: this._promptsData.length,
      categoriesLoaded: this._categories.length,
      serverStatus: this.serverLifecycle?.getStatus(),
      executionCoordinator: executionCoordinatorStatus,
    };
  }

  /**
   * Get all module instances (for debugging/testing)
   */
  getModules() {
    return {
      logger: this.logger,
      configManager: this.configManager,
      promptManager: this.promptManager,
      textReferenceStore: this.textReferenceStore,
      conversationStore: this.conversationStore,

      mcpToolsManager: this.mcpToolsManager,
      apiRouter: this.apiRouter,
      serverLifecycle: this.serverLifecycle,
    };
  }

  /**
   * Validate application health - comprehensive health check
   */
  validateHealth(): {
    healthy: boolean;
    modules: {
      foundation: boolean;
      dataLoaded: boolean;
      modulesInitialized: boolean;
      serverRunning: boolean;
    };
    details: {
      promptsLoaded: number;
      categoriesLoaded: number;
      serverStatus?: any;
      moduleStatus: Record<string, boolean>;
    };
    issues: string[];
  } {
    const issues: string[] = [];
    const moduleStatus: Record<string, boolean> = {};

    // Check foundation modules
    const foundationHealthy = !!(this.logger && this.configManager && this.textReferenceStore);
    moduleStatus['foundation'] = foundationHealthy;
    if (!foundationHealthy) {
      issues.push('Foundation modules not properly initialized');
    }

    // Check data loading. Without a `paths.resources` list an empty catalog means the bundle itself
    // is broken and startup refuses. With a list in force, zero prompts is what the operator listed:
    // the server starts and the startup count line reports it (R3n).
    const dataLoaded =
      (this._promptsData.length > 0 && this._categories.length > 0) ||
      this.resourceLocationsInForce.length > 0;
    moduleStatus['dataLoaded'] = dataLoaded;
    if (!dataLoaded) {
      issues.push('Prompt data not loaded or empty');
    }

    // Check module initialization
    const modulesInitialized = !!(this.promptManager && this.mcpToolsManager);
    moduleStatus['modulesInitialized'] = modulesInitialized;
    moduleStatus['serverRunning'] = !!(this.serverLifecycle && this.transportRouter);

    moduleStatus['configManager'] = !!this.configManager;
    moduleStatus['logger'] = !!this.logger;
    moduleStatus['promptManager'] = !!this.promptManager;
    moduleStatus['textReferenceStore'] = !!this.textReferenceStore;
    moduleStatus['conversationStore'] = !!this.conversationStore;

    moduleStatus['mcpToolsManager'] = !!this.mcpToolsManager;
    moduleStatus['transportRouter'] = !!this.transportRouter;
    moduleStatus['apiRouter'] = !!this.apiRouter;
    moduleStatus['serverLifecycle'] = !!this.serverLifecycle;

    // Check overall health
    return buildHealthReport({
      foundation: foundationHealthy,
      dataLoaded,
      modulesInitialized,
      serverRunning: moduleStatus['serverRunning'],
      moduleStatus,
      promptsLoaded: this._promptsData.length,
      categoriesLoaded: this._categories.length,
      serverStatus: this.serverLifecycle?.getStatus(),
      issues,
    });
  }

  /**
   * Get performance metrics for monitoring
   */
  getPerformanceMetrics(): {
    uptime: number;
    memoryUsage: NodeJS.MemoryUsage;
    process: {
      pid: number;
      nodeVersion: string;
      platform: string;
      arch: string;
    };
    application: {
      promptsLoaded: number;
      categoriesLoaded: number;
      serverConnections?: number;
    };
    executionCoordinator?: {
      statistics: any;
    };
  } {
    const executionCoordinatorMetrics = {
      statistics: {
        totalExecutions: 0,
        promptExecutions: 0,
        chainExecutions: 0,
        successRate: 1.0,
        averageExecutionTime: 0,
        failedExecutions: 0,
      },
    };

    return {
      uptime: process.uptime(),
      memoryUsage: process.memoryUsage(),
      process: {
        pid: process.pid,
        nodeVersion: process.version,
        platform: process.platform,
        arch: process.arch,
      },
      application: {
        promptsLoaded: this._promptsData.length,
        categoriesLoaded: this._categories.length,
      },
      executionCoordinator: executionCoordinatorMetrics,
    };
  }

  /**
   * Cleanup resources and stop timers
   */
  cleanup(): void {
    if (this.memoryOptimizationInterval) {
      clearInterval(this.memoryOptimizationInterval);
      this.memoryOptimizationInterval = undefined;
      this.logger.debug('Memory optimization timer stopped');
    }
  }

  private async setupFrameworkConfigListener(): Promise<void> {
    if (!this.configManager || this.frameworksConfigListener) {
      return;
    }

    this.frameworksConfigListener = (
      newConfig: ResolvedFrameworkConfig,
      previousConfig: ResolvedFrameworkConfig
    ) => {
      // The config watcher fires with no caller to return to, so this is the
      // boundary that owns the failure and reports it. Leaving the promise
      // unhandled instead would reach the process-level rejection handler,
      // which shuts the server down over a state write that can be retried.
      void this.handleFrameworkConfigChange(newConfig, previousConfig).catch((error: unknown) =>
        this.logger.error(`Failed to apply a framework configuration change: ${String(error)}`)
      );
    };

    this.configManager.on('frameworksConfigChanged', this.frameworksConfigListener);
    await this.handleFrameworkConfigChange(this.configManager.getFrameworksConfig());
  }

  private async handleFrameworkConfigChange(
    newConfig: ResolvedFrameworkConfig,
    previousConfig?: ResolvedFrameworkConfig
  ): Promise<void> {
    if (!this.logger) {
      return;
    }

    const disabled = this.describeDisabledFrameworkFeatures(newConfig);
    if (disabled.length > 0) {
      this.logger.warn(`⚠️ Framework features disabled via config: ${disabled.join(', ')}`);
    }

    await this.syncFrameworkSystemStateFromConfig(newConfig);

    if (previousConfig) {
      const previouslyDisabled = this.describeDisabledFrameworkFeatures(previousConfig);
      if (previouslyDisabled.length > 0 && disabled.length === 0) {
        this.logger.info('✅ Framework features re-enabled; all toggles active');
      }
    }
  }

  private async syncFrameworkSystemStateFromConfig(
    config: ResolvedFrameworkConfig,
    reason?: string
  ): Promise<void> {
    const shouldEnable = isFrameworkSystemEnabledByConfig(
      config,
      this.configManager.getGatesConfig()
    );

    if (!this.frameworkStateStore) {
      return;
    }

    const resolvedReason =
      reason ??
      (shouldEnable
        ? 'Framework system enabled via configuration toggles'
        : 'Framework system disabled via configuration toggles');
    // Awaited: this writes the toggle to SQLite. Unawaited, a failed save was
    // never reported to anyone and the store's memory disagreed with the
    // database for the rest of the run.
    await this.frameworkStateStore.setFrameworkSystemEnabled(shouldEnable, resolvedReason);
  }

  private describeDisabledFrameworkFeatures(config: ResolvedFrameworkConfig): string[] {
    const gatesConfig = this.configManager.getGatesConfig();
    const disabled: string[] = [];
    const systemPromptEnabled = config.injection?.systemPrompt?.enabled ?? true;
    if (!systemPromptEnabled) {
      disabled.push('system prompt injection');
    }
    if (!gatesConfig.enableFrameworkGates) {
      disabled.push('framework gates');
    }
    if (!config.dynamicToolDescriptions) {
      disabled.push('dynamic tool descriptions');
    }
    return disabled;
  }

  /**
   * Emergency diagnostic information for troubleshooting
   */
  getDiagnosticInfo(): {
    timestamp: string;
    health: ReturnType<Application['validateHealth']>;
    performance: ReturnType<Application['getPerformanceMetrics']>;
    configuration: {
      transport: string;
      configLoaded: boolean;
    };
    errors: string[];
  } {
    const errors: string[] = [];

    try {
      // Collect any recent errors or issues
      if (!this.mcpServer) {
        errors.push('MCP Server instance not available');
      }

      if (this._promptsData.length === 0) {
        errors.push('No prompts loaded');
      }

      if (this._categories.length === 0) {
        errors.push('No categories loaded');
      }

      return {
        timestamp: new Date().toISOString(),
        health: this.validateHealth(),
        performance: this.getPerformanceMetrics(),
        configuration: {
          transport: this.transportRouter?.getTransportType() || 'unknown',
          configLoaded: !!this.configManager,
        },
        errors,
      };
    } catch (error) {
      errors.push(
        `Error collecting diagnostic info: ${
          error instanceof Error ? error.message : String(error)
        }`
      );

      return {
        timestamp: new Date().toISOString(),
        health: {
          healthy: false,
          modules: {
            foundation: false,
            dataLoaded: false,
            modulesInitialized: false,
            serverRunning: false,
          },
          details: { promptsLoaded: 0, categoriesLoaded: 0, moduleStatus: {} },
          issues: ['Failed to collect health information'],
        },
        performance: {
          uptime: process.uptime(),
          memoryUsage: process.memoryUsage(),
          process: {
            pid: process.pid,
            nodeVersion: process.version,
            platform: process.platform,
            arch: process.arch,
          },
          application: { promptsLoaded: 0, categoriesLoaded: 0 },
        },
        configuration: {
          transport: 'unknown',
          configLoaded: false,
        },
        errors,
      };
    }
  }
}

/**
 * Create and configure an application runtime
 */
export function createApplication(
  logger?: Logger,
  runtimeOptions?: RuntimeLaunchOptions
): Application {
  return new Application(logger, runtimeOptions);
}

/**
 * Main application entry point
 */
export async function startApplication(
  runtimeOptions?: RuntimeLaunchOptions
): Promise<Application> {
  const application = createApplication(undefined, runtimeOptions);
  await application.startup();
  return application;
}
