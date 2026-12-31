// @lifecycle canonical - Runtime YAML loading for frameworks (replaces build-time compilation)
/**
 * Runtime Framework Loader
 *
 * Loads framework definitions directly from YAML source files at runtime,
 * eliminating the need for build-time YAML→JSON compilation.
 *
 * Features:
 * - Runtime YAML parsing via shared utilities
 * - Automatic inlining of referenced files (phases.yaml, judge-prompt.md)
 * - Validation of definitions on load
 * - Configurable caching for performance
 * - Multi-location directory resolution
 */

import { existsSync, readdirSync, readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

import {
  validateFrameworkSchema,
  validatePhasesSchema,
  type FrameworkSchemaValidationResult,
  type PhasesFileYaml,
} from './framework-schema.js';
import { isRequiredFrameworkId } from './shipped-frameworks.js';

import type { FrameworkResourceDefinition } from './framework-definition-types.js';

import {
  ResourceQuarantine,
  type QuarantinedResource,
  type QuarantineView,
} from '#shared/utils/resource-quarantine.js';
import {
  deriveLoaderRoots,
  resourceEntryRoots,
  sameLookupOrder,
  type LoaderRootsSource,
} from '#shared/utils/resource-root-lookup.js';
import { loadYamlFileSync, discoverNestedYamlDirectories } from '#shared/utils/yaml/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

/**
 * Configuration for RuntimeFrameworkLoader
 */
export interface RuntimeFrameworkLoaderConfig {
  /** Override default frameworks directory */
  frameworksDir?: string;
  /**
   * The WHOLE lookup order for frameworks, HIGHEST precedence first — `frameworksDir` included.
   *
   * The name says "additional" and the contents are not: since P4.27 the composition root places
   * `frameworksDir` itself inside this list, at its own rank (it outranks the overlays, which
   * outrank the bundled tree), because a list that omitted it could not say where it sits. The
   * accurate name lives at the producing end,
   * `ResourceRoots.lookupDirs`; this key kept its own so the rename would not reach the pipeline's
   * style loader and ~30 test call sites for no behaviour change.
   *
   * A caller configuring the loader by hand may omit `frameworksDir`, in which case it is consulted
   * first — see `resourceLookupOrder`.
   */
  additionalFrameworksDirs?: string[];
  /**
   * Resolves the roots again — see `GateDefinitionLoaderConfig.rootsSource`, which this mirrors.
   */
  rootsSource?: LoaderRootsSource;
  /**
   * The package's own frameworks folder, read for the `REQUIRED_FRAMEWORK_IDS` and nothing
   * else when the lookup order does not hold it.
   *
   * The registry needs these six guides to start. When `paths.resources` omits `"bundled"`,
   * the loader still looks here for the required ids (R3c). Lookup roots retain precedence.
   * When the list includes this folder, its position determines precedence. Without this
   * setting the loader reads its lookup order alone.
   */
  shippedFrameworksDir?: string;
  /** Enable caching of loaded definitions (default: true) */
  enableCache?: boolean;
  /** Validate definitions on load (default: true) */
  validateOnLoad?: boolean;
  /** Log debug information */
  debug?: boolean;
}

// FrameworkSchemaValidationResult is imported from framework-schema.ts
export type { FrameworkSchemaValidationResult } from './framework-schema.js';

/**
 * Runtime Framework Loader
 *
 * Provides runtime loading of framework definitions from YAML source files,
 * replacing the build-time compilation step.
 *
 * @example
 * ```typescript
 * const loader = new RuntimeFrameworkLoader();
 *
 * // Discover available frameworks
 * const ids = loader.discoverFrameworks();
 * // ['cageerf', 'react', '5w1h', 'scamper']
 *
 * // Load a specific framework
 * const definition = loader.loadFramework('cageerf');
 * ```
 */
export class RuntimeFrameworkLoader {
  private cache = new Map<string, FrameworkResourceDefinition>();
  private stats = { cacheHits: 0, cacheMisses: 0, loadErrors: 0 };
  private frameworksDir: string;
  private additionalFrameworksDirs: string[];
  /** Every root this loader consults for an id, highest precedence first. */
  private lookupDirs: string[];
  private readonly rootsSource: LoaderRootsSource | undefined;
  private readonly shippedFrameworksDir: string | undefined;
  private enableCache: boolean;
  private validateOnLoad: boolean;
  private debug: boolean;
  /**
   * Framework files this loader walked, read, and refused. ONE instance for the loader's lifetime,
   * published by reference through {@link getQuarantine} — see the gate loader's twin.
   */
  private readonly quarantine = new ResourceQuarantine();

  constructor(config: RuntimeFrameworkLoaderConfig = {}) {
    this.frameworksDir = config.frameworksDir ?? this.resolveFrameworksDir();
    // Reported and watched, not looked up — absent ones included, as in the gate loader's twin.
    const roots = deriveLoaderRoots(this.frameworksDir, config.additionalFrameworksDirs ?? []);
    this.lookupDirs = roots.lookupDirs;
    this.additionalFrameworksDirs = roots.besideDirs;
    this.rootsSource = config.rootsSource;
    this.shippedFrameworksDir = config.shippedFrameworksDir;
    this.enableCache = config.enableCache ?? true;
    this.validateOnLoad = config.validateOnLoad ?? true;
    this.debug = config.debug ?? false;

    if (this.debug) {
      // Use stderr to avoid corrupting STDIO protocol
      console.error(`[RuntimeFrameworkLoader] Using directory: ${this.frameworksDir}`);
      if (this.additionalFrameworksDirs.length > 0) {
        console.error(
          `[RuntimeFrameworkLoader] Additional directories: ${this.additionalFrameworksDirs.join(', ')}`
        );
      }
    }
  }

  /**
   * Load a framework definition by ID
   *
   * @param id - Framework ID (e.g., 'cageerf', 'react')
   * @returns Loaded definition or undefined if not found
   */
  loadFramework(id: string): FrameworkResourceDefinition | undefined {
    const normalizedId = id.toLowerCase();

    // Check cache first
    if (this.enableCache && this.cache.has(normalizedId)) {
      this.stats.cacheHits++;
      return this.cache.get(normalizedId);
    }

    this.stats.cacheMisses++;

    const definition = this.loadFromLookupOrder(normalizedId);

    if (!definition) {
      return undefined;
    }

    // Cache result
    if (this.enableCache) {
      this.cache.set(normalizedId, definition);
    }

    return definition;
  }

  /**
   * Discover all available framework IDs
   *
   * @returns Array of framework IDs that have valid entry points
   */
  discoverFrameworks(): string[] {
    // One scan shape for every root — see the gate loader's twin. This answers WHICH ids exist;
    // `loadFramework` answers which root serves each.
    const idSet = new Set<string>();
    for (const dir of this.lookupDirs) {
      for (const id of discoverNestedYamlDirectories(dir, 'framework.yaml')) {
        idSet.add(id.toLowerCase());
      }
    }
    const shippedDir = this.shippedDirOutsideLookup();
    if (shippedDir !== undefined) {
      for (const id of discoverNestedYamlDirectories(shippedDir, 'framework.yaml')) {
        if (isRequiredFrameworkId(id)) idSet.add(id.toLowerCase());
      }
    }

    return Array.from(idSet).sort();
  }

  /**
   * Check if a framework exists
   *
   * @param id - Framework ID to check
   * @returns True if the framework has a valid entry point
   */
  frameworkExists(id: string): boolean {
    return this.entryRootsFor(id.toLowerCase()).length > 0;
  }

  /**
   * Clear the cache (all or specific ID)
   *
   * @param id - Optional specific ID to clear; if omitted, clears all
   */
  clearCache(id?: string): void {
    if (id) {
      this.cache.delete(id.toLowerCase());
    } else {
      this.cache.clear();
    }
  }

  /**
   * Live view of the framework files that failed to load, across every root read from so far.
   *
   * Never consulted when resolving an id: `loadFramework` reads the catalog side only, so a broken
   * workspace framework leaves the bundled framework of that id serving, exactly as before.
   */
  getQuarantine(): QuarantineView {
    return this.quarantine;
  }

  /**
   * The refused file that would serve `id` if it loaded: the one in the highest-precedence root that
   * holds the id. While it is refused, another copy of the framework serves, or none does.
   */
  getRefusedTopCopy(id: string): QuarantinedResource | undefined {
    const [top] = this.entryRootsFor(id);
    return this.quarantine.list().find((record) => record.id === id && record.root === top);
  }

  /** Drop the refusals of `id`'s files that are no longer on disk: a deleted file refuses nothing. */
  forgetDeletedFiles(id: string): void {
    for (const { id: recorded, root, path } of this.quarantine.list()) {
      if (recorded === id.toLowerCase() && !existsSync(path)) {
        this.quarantine.sinkFor('framework', root).forget(path);
      }
    }
  }

  /**
   * Get all directories that should be watched for changes (primary + additional)
   */
  getWatchDirectories(): string[] {
    return [this.frameworksDir, ...this.additionalFrameworksDirs];
  }

  /**
   * Take the roots from `rootsSource` again, and drop every cached definition when they differ
   * from the ones held. See `GateDefinitionLoader.refreshRoots`.
   *
   * @returns whether the lookup order changed; `false` for a loader with no source
   */
  refreshRoots(): boolean {
    if (this.rootsSource === undefined) return false;
    const next = this.rootsSource();
    const roots = deriveLoaderRoots(next.primary, next.lookupDirs);
    if (next.primary === this.frameworksDir && sameLookupOrder(roots.lookupDirs, this.lookupDirs)) {
      return false;
    }
    this.frameworksDir = next.primary;
    this.lookupDirs = roots.lookupDirs;
    this.additionalFrameworksDirs = roots.besideDirs;
    this.cache.clear();
    return true;
  }

  // ============================================================================
  // Private Implementation - Overlay Loading
  // ============================================================================

  /**
   * Load a framework from a specific base directory
   */
  private loadFromDir(id: string, baseDir: string): FrameworkResourceDefinition | undefined {
    const frameworkDir = join(baseDir, id);
    const entryPath = join(frameworkDir, 'framework.yaml');
    const sink = this.quarantine.sinkFor('framework', baseDir);

    /**
     * Refuse this file, and RECORD the refusal.
     *
     * One helper rather than four inline `sink.record(...)` calls, mirroring the gate and prompt
     * loaders: every return below is a framework that vanishes from the registry, and a site that
     * forgets to record is indistinguishable from the `console.error`-and-drop this replaces.
     *
     * Diagnostic text only — never `systemPromptGuidance`, `judgePrompt`, `phases` or any other
     * authored body. A framework's guidance is instruction delivered to the client LLM, and this
     * file is the one whose content has not been validated.
     */
    const refuse = (error: string): undefined => {
      this.stats.loadErrors++;
      sink.record({ id, path: entryPath, error });
      return undefined;
    };

    try {
      if (!existsSync(entryPath)) {
        // NOT a refusal: nothing was walked or read. See the gate loader's twin — recording here
        // would quarantine every id a root simply does not hold.
        if (this.debug) {
          console.error(`[RuntimeFrameworkLoader] Entry point not found: ${entryPath}`);
        }
        return undefined;
      }

      // Load main framework.yaml
      const definition = loadYamlFileSync<FrameworkResourceDefinition>(entryPath, {
        required: true,
      });

      if (!definition) {
        return refuse('framework.yaml is empty or does not parse to a YAML mapping');
      }

      // Inline referenced files
      const phasesFile = this.inlineReferencedFiles(definition, frameworkDir);

      const refusal = this.validationRefusal(definition, id, phasesFile);
      if (refusal !== undefined) {
        return refuse(refusal);
      }

      if (this.debug) {
        console.error(`[RuntimeFrameworkLoader] Loaded: ${definition.name} (${id})`);
      }

      // Stamp provenance HERE, where the root is the argument (P4.18, ruling R7) — see the gate
      // loader's twin. Every root reaches this method: the primary from `loadFramework`, each
      // additional one through `loadFromAdditionalDirs`. After validation, so an authored
      // `sourceRoot:` is overwritten rather than believed. For a GROUPED additional directory this
      // is `{dir}/{group}` — the same string this walk's sink stamps on a refusal, which keeps the
      // two sides of a shadow finding comparable.
      definition.sourceRoot = baseDir;

      // The repair side of the record — see the gate loader's twin. This loader is called one id at
      // a time, so a repaired file's record has to be dropped here or it outlives the repair.
      sink.forget(entryPath);
      return definition;
    } catch (error) {
      console.error(`[RuntimeFrameworkLoader] Failed to load '${id}':`, error);
      return refuse(error instanceof Error ? error.message : String(error));
    }
  }

  /**
   * The roots holding this id, highest precedence first: the lookup order, then — for a required id
   * only — the package's folder when the lookup order does not hold it ({@link
   * RuntimeFrameworkLoaderConfig.shippedFrameworksDir}).
   */
  private entryRootsFor(id: string): string[] {
    const roots = resourceEntryRoots(this.lookupDirs, id, 'framework.yaml');
    const shippedDir = this.shippedDirOutsideLookup();
    if (shippedDir === undefined || !isRequiredFrameworkId(id)) return roots;
    return [...roots, ...resourceEntryRoots([shippedDir], id, 'framework.yaml')];
  }

  /** The package's frameworks folder when it must be read apart from the lookup order. */
  private shippedDirOutsideLookup(): string | undefined {
    const dir = this.shippedFrameworksDir;
    return dir !== undefined && !this.lookupDirs.includes(dir) ? dir : undefined;
  }

  /**
   * Load from the highest-precedence root that both holds this id AND yields a valid definition.
   *
   * The fall-through on a refusal is the property `getQuarantine`'s docstring states: a broken
   * workspace framework leaves the bundled framework of that id serving. Here it also keeps the
   * server startable — `FrameworkRegistry.loadBuiltInGuides` throws `FATAL` on an id it cannot
   * resolve, so collapsing this to "first root that HAS the file" would let one malformed overlay
   * refuse the boot.
   *
   * SERVING STOPS AT THE FIRST HIT; READING DOES NOT (P4.35, ruling R17). Every root that holds the
   * id is read, including the ones below the winner, so their refusals reach the quarantine. Under
   * a first-hit-wins walk the silent root was whichever one served LAST — which since P4.27 is the
   * writable one an operator actually edits: a malformed `<ws>/resources/frameworks/foo` behind a
   * legacy `<ws>/frameworks/foo` produced no warning, no `list` entry and no repair target, which
   * is the exact defect the quarantine exists to remove, relocated rather than fixed. The cost is
   * re-reading a root for an id that already served, paid once per id behind `loadFramework`'s
   * cache.
   */
  private loadFromLookupOrder(id: string): FrameworkResourceDefinition | undefined {
    this.forgetDeletedFiles(id);
    let served: FrameworkResourceDefinition | undefined;
    for (const base of this.entryRootsFor(id)) {
      const definition = this.loadFromDir(id, base);
      if (definition !== undefined && served === undefined) served = definition;
    }
    return served;
  }

  // ============================================================================
  // Private Implementation - Directory Resolution
  // ============================================================================

  /**
   * Resolve the frameworks directory from multiple possible locations
   *
   * Priority:
   *   1. Package.json resolution (npm/npx installs)
   *   3. Walk up from module location (development)
   *   4. Common relative paths (resources/frameworks first, then legacy)
   *   5. Fallback
   */
  private resolveFrameworksDir(): string {
    // Standalone fallback — used when PathResolver is not available (tests, standalone).
    // In production, module-initializer passes the resolved dir via config.

    // 1. Find package.json with our package name (works for npx deep cache paths)
    const pkgResolved = this.resolveFromPackageJson();
    if (pkgResolved) {
      return pkgResolved;
    }

    // 2. Walk up from current module location (fallback for development)
    let current = __dirname;
    for (let i = 0; i < 10; i++) {
      const resourcesCandidate = join(current, 'resources', 'frameworks');
      if (existsSync(resourcesCandidate) && this.hasYamlFiles(resourcesCandidate)) {
        return resourcesCandidate;
      }
      current = dirname(current);
    }

    // Fallback
    return join(__dirname, '..', '..', '..', 'resources', 'frameworks');
  }

  /**
   * Resolve frameworks directory by finding our package.json
   * This handles npx installations where the package is deep in the cache
   */
  private resolveFromPackageJson(): string | null {
    let dir = __dirname;
    for (let i = 0; i < 15; i++) {
      const pkgPath = join(dir, 'package.json');
      try {
        if (existsSync(pkgPath)) {
          const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
          if (pkg.name === 'claude-prompts') {
            // Check resources/frameworks first (new structure)
            const resourcesFrameworksPath = join(dir, 'resources', 'frameworks');
            if (existsSync(resourcesFrameworksPath) && this.hasYamlFiles(resourcesFrameworksPath)) {
              return resourcesFrameworksPath;
            }
            // Then check legacy location
            const frameworksPath = join(dir, 'frameworks');
            if (existsSync(frameworksPath) && this.hasYamlFiles(frameworksPath)) {
              return frameworksPath;
            }
          }
        }
      } catch (_error) {
        // Ignore parse errors
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    return null;
  }

  /**
   * Check if a directory contains YAML framework files
   */
  private hasYamlFiles(dirPath: string): boolean {
    try {
      const entries = readdirSync(dirPath, { withFileTypes: true });
      // Check for at least one subdirectory with framework.yaml
      return entries.some((entry) => {
        if (!entry.isDirectory()) return false;
        const entryPath = join(dirPath, entry.name, 'framework.yaml');
        return existsSync(entryPath);
      });
    } catch {
      return false;
    }
  }

  /**
   * Inline referenced files into the definition.
   *
   * @returns the name of the file the phases were written in, for a refusal to point at
   */
  private inlineReferencedFiles(definition: any, frameworkDir: string): string {
    const phasesSource = (definition as { phasesFile?: string }).phasesFile ?? 'framework.yaml';
    // Inline phases.yaml if referenced
    if (definition.phasesFile) {
      const phasesPath = join(frameworkDir, definition.phasesFile);
      if (existsSync(phasesPath)) {
        try {
          const phases = loadYamlFileSync(phasesPath);
          if (phases) {
            definition.phases = phases;
          }
        } catch (error) {
          console.warn(
            `[RuntimeFrameworkLoader] Failed to inline phases from ${phasesPath}:`,
            error
          );
        }
      }
      delete definition.phasesFile;
    }

    // Inline judge-prompt.md if referenced
    if (definition.judgePromptFile) {
      const judgePath = join(frameworkDir, definition.judgePromptFile);
      if (existsSync(judgePath)) {
        try {
          const content = readFileSync(judgePath, 'utf-8');
          definition.judgePrompt = this.parseJudgePrompt(content);
        } catch (error) {
          console.warn(
            `[RuntimeFrameworkLoader] Failed to inline judge prompt from ${judgePath}:`,
            error
          );
        }
      }
      delete definition.judgePromptFile;
    }

    return phasesSource;
  }

  /**
   * Parse judge prompt markdown into structured format
   */
  private parseJudgePrompt(content: string): {
    systemMessage: string;
    userMessageTemplate: string;
    outputFormat: 'json' | 'structured';
  } {
    // Extract ## System Message section
    const systemMatch = content.match(/## System Message\s*\n([\s\S]*?)(?=\n## |$)/);
    // Extract ## User Message Template section
    const userMatch = content.match(/## User Message Template\s*\n([\s\S]*?)(?=\n## |$)/);

    return {
      systemMessage: systemMatch?.[1]?.trim() ?? '',
      userMessageTemplate: userMatch?.[1]?.trim() ?? '',
      outputFormat: 'json',
    };
  }

  /**
   * The refusal reason for a definition that fails validation, or undefined when it passes.
   *
   * Extracted from `loadFromDir` rather than left inline: validate-then-validate-phases is a
   * decision with its own nesting, and folding it into the walk pushed that method further over
   * the cognitive-complexity limit. Mirrors `GateDefinitionLoader.validationRefusal`.
   *
   * NOT side-effect-free on the phases side (P4.51, mirrors P4.49's style-loader fix). On success,
   * `definition.phases` is replaced with `validatePhasesSchema`'s defaulted output —
   * `ExecutionStepSchema.dependencies` is the only `.default(` in `framework-schema.ts`, and it
   * lives here, not on the top-level `FrameworkSchema` (which has none, so `definition` itself is
   * left as the raw parse — nothing there is a schema default to lose). Before this, an execution
   * step that omitted `dependencies:` carried `undefined`, not the schema's own `[]`; validation
   * passed either way, so the only symptom was `step-generator.ts`'s `step.dependencies || []`
   * guard doing quiet work no schema-following author should have needed. Both `FrameworkSchema`
   * and `PhasesFileSchema` are `.passthrough()`, so swapping in the parsed output does not drop an
   * authored field — a per-step object (`ExecutionStepSchema`/`ProcessingStepSchema`) is NOT
   * passthrough and does strip an undeclared key, but `step-generator.ts` only ever reads the
   * declared fields off a step, so nothing downstream observes the difference.
   */
  private validationRefusal(
    definition: FrameworkResourceDefinition,
    id: string,
    phasesFile: string
  ): string | undefined {
    if (!this.validateOnLoad) return undefined;

    const validation = this.validateDefinition(definition, id);
    if (!validation.valid) {
      console.error(
        `[RuntimeFrameworkLoader] Validation failed for '${id}':`,
        validation.errors.join('; ')
      );
      return validation.errors.join('; ');
    }
    if (validation.warnings.length > 0) {
      console.warn(
        `[RuntimeFrameworkLoader] Warnings for '${id}':`,
        validation.warnings.join('; ')
      );
    }

    // Validate the inlined phases.yaml content (F1: previously dead code — validatePhasesSchema had
    // zero callers, so a guards block with no section_header never reached this check despite
    // existing as an ERROR).
    if (!definition.phases) return undefined;

    const phasesValidation = this.validatePhases(definition.phases);
    if (!phasesValidation.valid) {
      console.error(
        `[RuntimeFrameworkLoader] Phases validation failed for '${id}':`,
        phasesValidation.errors.join('; ')
      );
      // The caller records this against framework.yaml, not phases.yaml: the entry point is what
      // the tool repairs and what `resolveExistingFrameworkDir` locates, and `phasesFile` is a
      // reference the entry point owns. The text names the file that holds the failing line.
      return `${phasesFile}: ${phasesValidation.errors.join('; ')}`;
    }
    if (phasesValidation.warnings.length > 0) {
      console.warn(
        `[RuntimeFrameworkLoader] Phases warnings for '${id}':`,
        phasesValidation.warnings.join('; ')
      );
    }
    if (phasesValidation.data) {
      definition.phases = phasesValidation.data as NonNullable<
        FrameworkResourceDefinition['phases']
      >;
    }
    return undefined;
  }

  /**
   * Validate a framework definition using shared Zod schema
   */
  private validateDefinition(
    definition: FrameworkResourceDefinition,
    expectedId: string
  ): FrameworkSchemaValidationResult {
    // Use shared schema validation (SSOT with validate-frameworks.ts)
    return validateFrameworkSchema(definition, expectedId);
  }

  /**
   * Validate the inlined phases.yaml content using the shared Zod schema.
   *
   * Runs the phase-guard coherence checks (guards without section_header,
   * duplicate order) that ship in `validatePhasesSchema` but were never
   * wired to a caller (F1).
   */
  private validatePhases(phases: unknown): FrameworkSchemaValidationResult<PhasesFileYaml> {
    return validatePhasesSchema(phases);
  }
}

/**
 * Factory function with default configuration
 */
export function createRuntimeFrameworkLoader(
  config?: RuntimeFrameworkLoaderConfig
): RuntimeFrameworkLoader {
  return new RuntimeFrameworkLoader(config);
}

// ============================================================================
// Singleton Instance for Convenience
// ============================================================================

let defaultLoader: RuntimeFrameworkLoader | null = null;
/** True once a consumer was handed a loader built with no config: the package's own directories. */
let unconfiguredHandedOut = false;

/**
 * Get the process-default runtime framework loader.
 *
 * A caller that SUPPLIES config is the composition root (`initializeModules`) asserting the
 * resolved directories, and the loader is built from that config. A caller that omits it is a
 * consumer asking for whatever was established; with nothing established it gets a loader over
 * the package's own directories (`resolveFrameworksDir()`), which is what tests and tooling that
 * run no composition root read.
 *
 * Order is enforced, not assumed: configuring after a consumer already took that unconfigured
 * loader throws. That consumer keeps its loader (`FrameworkRegistry` holds the one it finds at
 * construction), so accepting the config would leave it reading the package tree while every
 * later caller read the resolved roots, and a workspace framework would exist for one and not
 * the other.
 */
export function getDefaultRuntimeLoader(
  config?: RuntimeFrameworkLoaderConfig
): RuntimeFrameworkLoader {
  if (config !== undefined) {
    if (unconfiguredHandedOut) {
      throw new Error(
        '[RuntimeFrameworkLoader] Configured after a consumer already took the unconfigured ' +
          'default loader. The composition root must configure it before any consumer asks.'
      );
    }
    defaultLoader = new RuntimeFrameworkLoader(config);
    return defaultLoader;
  }
  if (!defaultLoader) {
    defaultLoader = new RuntimeFrameworkLoader();
    unconfiguredHandedOut = true;
  }
  return defaultLoader;
}

/**
 * Reset the default loader (for testing)
 */
export function resetDefaultRuntimeLoader(): void {
  defaultLoader = null;
  unconfiguredHandedOut = false;
}
