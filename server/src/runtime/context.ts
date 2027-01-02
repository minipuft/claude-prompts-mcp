// @lifecycle canonical - Runtime composition root for foundation dependencies.
/**
 * Runtime Context / Foundation Builder
 *
 * Constructs shared runtime dependencies (logger, config, options, transport, service manager)
 * using existing utilities to avoid duplicate initialization logic.
 */

import { promises as fs } from 'node:fs';
import * as path from 'node:path';

import {
  deriveProjectScopeId,
  resolveRuntimeLaunchOptions,
  type ProjectScopeDerivation,
  type RuntimeLaunchOptions,
} from './options.js';
import { discoversProjectOver, PathResolver } from './paths.js';
import { resolvePackageRoot } from './startup.js';

import type { Config, ConfigManager, TransportMode } from '#shared/types/index.js';

import { ConfigLoader, type ProjectConfigScope } from '#infra/config/index.js';
import { TransportRouter } from '#infra/http/index.js';
import { createLogger, EnhancedLoggingConfig, Logger } from '#infra/logging/index.js';
import { findWorkspaceConfigFiles } from '#shared/utils/config-file-format.js';
import { ServiceOrchestrator } from '#shared/utils/service-orchestrator.js';

export interface RuntimeFoundation {
  logger: Logger;
  configManager: ConfigManager;
  serviceOrchestrator: ServiceOrchestrator;
  runtimeOptions: RuntimeLaunchOptions;
  serverRoot: string;
  transport: TransportMode;
  /** Centralized path resolver for all configurable paths */
  pathResolver: PathResolver;
}

export interface RuntimeFoundationDependencies {
  logger?: Logger;
  configManager?: ConfigLoader;
  serviceOrchestrator?: ServiceOrchestrator;
  pathResolver?: PathResolver;
}

export function applyRuntimeIdentityOverrides(
  config: Pick<Config, 'identity'>,
  runtimeOptions: RuntimeLaunchOptions,
  derive: () => ProjectScopeDerivation | undefined = deriveProjectScopeId
): ProjectScopeDerivation | undefined {
  const hasIdentityModeOverride = runtimeOptions.identityMode != null;

  const identityConfig = config.identity;
  const mergedLaunchDefaults = {
    ...identityConfig.launchDefaults,
    ...(runtimeOptions.identityDefaults ?? {}),
  };

  // Precedence: --workspace-id > identity.launchDefaults.workspaceId > derived.
  // Both explicit rungs are already folded into mergedLaunchDefaults, so deriving only
  // when that is empty is what keeps an operator's choice from being overwritten by cwd.
  let derived: ProjectScopeDerivation | undefined;
  if (normalizeWorkspaceId(mergedLaunchDefaults.workspaceId) == null) {
    derived = derive();
    if (derived != null) {
      mergedLaunchDefaults.workspaceId = derived.value;
    }
  }

  if (!hasIdentityModeOverride && Object.keys(mergedLaunchDefaults).length === 0) {
    return undefined;
  }

  config.identity = {
    ...identityConfig,
    ...(hasIdentityModeOverride ? { mode: runtimeOptions.identityMode } : {}),
    ...(Object.keys(mergedLaunchDefaults).length > 0
      ? { launchDefaults: mergedLaunchDefaults }
      : {}),
  };

  return derived;
}

/**
 * The project's `.claude-prompts/` folder and the workspace config that owns `paths.resources`, so
 * the loader can refuse the key in a project file and name where it belongs. Undefined when no
 * project folder applies (HTTP never looks for one).
 */
function projectConfigScopeOf(
  pathResolver: PathResolver,
  packageRoot: string
): ProjectConfigScope | undefined {
  const projectWorkspace = pathResolver.getProjectWorkspace();
  if (projectWorkspace === undefined) return undefined;
  const workspace = pathResolver.getWorkspace();
  return {
    projectWorkspace,
    workspaceConfigPath:
      workspace === packageRoot
        ? undefined
        : (findWorkspaceConfigFiles(workspace)[0] ?? path.join(workspace, 'config.jsonc')),
  };
}

function normalizeWorkspaceId(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export async function createRuntimeFoundation(
  runtimeOptions?: RuntimeLaunchOptions,
  dependencies: RuntimeFoundationDependencies = {}
): Promise<RuntimeFoundation> {
  const options = runtimeOptions ?? resolveRuntimeLaunchOptions();

  // Determine server root (package root) from bundle location
  const serverRoot = await resolvePackageRoot({
    cliOverride: options.serverRoot,
    verbose: options.verbose,
  });

  // Decided before the PathResolver: only a single-project STDIO process looks for the project's
  // own `.claude-prompts/` (R4), and an invalid value falls back to STDIO here, so the resolver
  // reads the transport this process will actually serve.
  const transport = TransportRouter.determineTransport(options.transport);

  // Create PathResolver with pre-parsed CLI path options and package root
  const pathResolver =
    dependencies.pathResolver ??
    new PathResolver({
      cli: options.paths,
      packageRoot: serverRoot,
      debug: options.verbose,
      projectDiscovery: discoversProjectOver(transport),
    });

  // Refuse an unusable workspace, resources path or config before anything below reads, watches or
  // creates one — the logs mkdir would otherwise create a missing workspace. Both transports pass
  // through here, so both refuse identically.
  pathResolver.assertUsablePathSettings();

  // Use PathResolver for config path (supports workspace override)
  const configPath = pathResolver.getConfigPath();

  // PathResolver is passed in so prompt WRITES resolve through the same chain reads do. Without
  // it, `MCP_RESOURCES_PATH` moved reads only and edits landed back in the package (T1.1/D7).
  // The schema is the PACKAGE's own, never the config's `$schema`: that is an editor hint, and a
  // config loaded via `--config`/`MCP_CONFIG_PATH` can sit anywhere while the schema ships here.
  const configManager =
    dependencies.configManager ??
    new ConfigLoader(configPath, pathResolver, {
      schemaPath: path.join(serverRoot, 'config.schema.json'),
      projectConfigScope: projectConfigScopeOf(pathResolver, serverRoot),
    });
  // Derive once per process, even when a later config temporarily names an explicit workspace.
  let derivedProjectScope: ProjectScopeDerivation | undefined;
  const derive = (): ProjectScopeDerivation | undefined =>
    (derivedProjectScope ??= deriveProjectScopeId());
  configManager.setLaunchIdentityResolver((identity) => {
    const config = { identity };
    applyRuntimeIdentityOverrides(config, options, derive);
    return config.identity;
  });
  await configManager.loadConfig();
  // The resolver chose the config file, so it learns that file's `paths.resources` and
  // `paths.writeTarget` only now. The loader has already refused an entry naming no directory and
  // a write target naming no listed folder, on both transports alike.
  pathResolver.readResourceLocationsFrom(() => configManager.getConfig().paths);

  const serviceOrchestrator = dependencies.serviceOrchestrator ?? new ServiceOrchestrator();

  if (!serviceOrchestrator.hasService('config-watcher')) {
    serviceOrchestrator.register({
      name: 'config-watcher',
      start: () => configManager.startWatching(),
      stop: () => configManager.stopWatching(),
    });
  }
  await serviceOrchestrator.startService('config-watcher');

  const loggingConfig = configManager.getLoggingConfig();

  // Log level can be overridden via CLI flag
  const effectiveLogLevel = options.logLevel ?? loggingConfig.level;

  const logDirectory = pathResolver.getLogsPath(loggingConfig.directory);
  const logFile = path.join(logDirectory, 'mcp-server.log');

  await fs.mkdir(logDirectory, { recursive: true });

  const enhancedLoggerConfig: EnhancedLoggingConfig = {
    logFile,
    transport,
    enableDebug: options.verbose,
    configuredLevel: effectiveLogLevel,
  };

  const logger = dependencies.logger ?? createLogger(enhancedLoggerConfig);
  if (typeof (logger as any).initLogFile === 'function') {
    await (logger as any).initLogFile();
  }

  // Log resolved paths if verbose
  if (options.verbose) {
    logger.info('PathResolver resolved paths:', pathResolver.getAllPaths());
  }

  // State isolation depends entirely on this id, and a wrong one fails silently by
  // sharing state between projects — so report it and its source unconditionally.
  const activeScopeId = configManager.getConfig().identity.launchDefaults.workspaceId;
  logger.info(
    `Project scope id: ${activeScopeId ?? 'default'} (source: ${
      derivedProjectScope === undefined
        ? 'explicit configuration'
        : `${derivedProjectScope.source}, hashed from ${derivedProjectScope.idSource}`
    })`
  );

  // Expose resolved prompts path for stateless utilities (jsonUtils template rendering)
  // This bridges PathResolver with utilities that can't receive dependency injection
  process.env['PROMPTS_PATH'] = pathResolver.getPromptsPath();

  return {
    logger,
    configManager,
    serviceOrchestrator,
    runtimeOptions: options,
    serverRoot,
    transport,
    pathResolver,
  };
}
