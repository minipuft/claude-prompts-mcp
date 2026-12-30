// @lifecycle canonical - Plans operator execution order and dependencies.
import { CategoryExtractor } from './category-extractor.js';
import { GateSetResolver } from '../../gates/services/gate-set-resolver.js';
import { declaredStepGateCount } from '../../gates/services/gate-suppression-refusal.js';
import { resolveDeclaredArtifacts } from '../../gates/utils/artifact-kinds.js';
import { isFrameworkInjected } from '../pipeline/decisions/injection/index.js';

import type { Logger } from '#infra/logging/index.js';
import type { GateDefinitionProvider } from '../../gates/core/gate-loader.js';
import type { GateManager } from '../../gates/gate-manager.js';
import type { ParsedCommand } from '../context/index.js';
import type { ChainStepPrompt } from '../operators/types.js';
import type {
  ConvertedPrompt,
  ExecutionModifier,
  ExecutionModifiers,
  ExecutionPlan,
  ExecutionStrategyType,
} from '../types.js';

type GateOverrideOptions = {
  gates?: import('#shared/types/execution.js').GateSpecification[];
};

export interface ExecutionPlannerOptions {
  parsedCommand?: ParsedCommand;
  convertedPrompt: ConvertedPrompt;
  /**
   * The arguments this prompt is rendered with. A chain passes each step's own, because
   * `parsedCommand.promptArgs` holds the first step's. Omitted, the run's arguments are read.
   */
  promptArgs?: Record<string, unknown>;
  frameworkEnabled?: boolean;
  gateOverrides?: GateOverrideOptions;
  /** Whether the call itself requested a gate, in any spelling (`callerRequestedGates`). */
  gatesRequested?: boolean;
}

export interface ChainExecutionPlannerOptions {
  parsedCommand: ParsedCommand;
  steps: readonly ChainStepPrompt[];
  frameworkEnabled?: boolean;
  gateOverrides?: GateOverrideOptions;
  gatesRequested?: boolean;
}

export interface ChainExecutionPlanResult {
  chainPlan: ExecutionPlan;
  stepPlans: ExecutionPlan[];
}

type StrategyResolution = {
  strategy: ExecutionStrategyType;
};

/**
 * Determines execution strategy, complexity, and gate requirements for a command.
 * Extracted from PromptExecutor to make planning reusable across the pipeline.
 */
export class ExecutionPlanner {
  private gateLoader: GateDefinitionProvider | undefined;
  private gateManager: GateManager | undefined;
  private readonly categoryExtractor: CategoryExtractor;

  constructor(private readonly logger: Logger) {
    this.categoryExtractor = new CategoryExtractor(logger);
  }

  setGateLoader(loader?: GateDefinitionProvider): void {
    this.gateLoader = loader;
  }

  /**
   * Set the GateManager for category-based gate selection.
   * Used by autoAssignGates to dynamically select gates based on YAML activation rules.
   */
  setGateManager(manager?: GateManager): void {
    this.gateManager = manager;
  }

  /**
   * Build the gate-set resolver for this call. Stateless and cheap to construct, so it is
   * built per call rather than cached — that removes any need to invalidate it when
   * `setGateManager` / `setGateLoader` arrive in either order.
   */
  private buildGateSetResolver(): GateSetResolver {
    return new GateSetResolver(this.logger, this.gateManager, this.gateLoader);
  }

  async createPlan(options: ExecutionPlannerOptions): Promise<ExecutionPlan> {
    const {
      parsedCommand,
      convertedPrompt,
      promptArgs = parsedCommand?.promptArgs,
      frameworkEnabled = false,
      gateOverrides,
      gatesRequested = false,
    } = options;

    const categoryInfo = this.categoryExtractor.extractCategory(convertedPrompt);
    const strategyInput: Parameters<typeof this.resolveStrategy>[0] = { convertedPrompt };
    if (parsedCommand !== undefined) {
      strategyInput.parsedCommand = parsedCommand;
    }
    const strategyInfo = this.resolveStrategy(strategyInput);

    const modifierResolution = this.normalizeModifiers(parsedCommand?.modifiers);

    // Apply script-tools default: clean mode if prompt has script tools and no explicit overrides
    this.applyScriptToolDefaults(
      modifierResolution,
      convertedPrompt,
      parsedCommand,
      gatesRequested
    );

    // Gate resolution is owned by GateSetResolver (ADR 0001) — this stage only supplies inputs
    // and reads the result. Do not reintroduce gate logic here.
    // B13: what this prompt says it touches. `produces` comes from the prompt, the rest is
    // classified out of the argument the prompt's `fromArgument` names — so the author declares
    // the shape and the invocation supplies the paths. Empty when the prompt declares nothing,
    // which leaves every artifact-scoped gate off and every category gate untouched.
    const declaredArtifacts = resolveDeclaredArtifacts(convertedPrompt.artifacts, promptArgs);

    const callerGateIds = collectStringGateIds(gateOverrides);
    const resolution = await this.buildGateSetResolver().resolve({
      prompt: convertedPrompt,
      category: categoryInfo.category,
      categoryGateConfig: categoryInfo.gateConfiguration,
      modifiers: modifierResolution.modifiers,
      frameworkInjected: isFrameworkInjected({
        modifiers: modifierResolution.modifiers,
        promptInjection: convertedPrompt.injection,
      }),
      callerGateIds,
      declaredArtifacts,
    });

    // A `^Framework` operator. Only the override itself: a symbolic command carries an
    // `executionPlan` whether or not it names a framework, and counting that made every symbolic
    // run require a framework with the framework system disabled (R158).
    const hasFrameworkOverride = Boolean(parsedCommand?.executionPlan?.frameworkOverride);

    const baseRequiresFramework = this.requiresFramework(frameworkEnabled, hasFrameworkOverride);
    const requiresFramework = resolveFrameworkRequirement(
      modifierResolution.modifiers,
      baseRequiresFramework
    );

    if (resolution.vetoed.size > 0) {
      this.logger.debug('[ExecutionPlanner] Gates removed by veto', {
        promptId: convertedPrompt.id,
        vetoed: Object.fromEntries(resolution.vetoed),
      });
    }

    const plan: ExecutionPlan = {
      strategy: strategyInfo.strategy,
      gates: [...resolution.gateIds],
      requiresFramework,
      requiresSession: this.requiresSession(
        parsedCommand,
        convertedPrompt,
        strategyInfo.strategy,
        new Set(resolution.gateIds)
      ),
    };
    const requestedGates = resolution.gateIds.filter((gateId) => callerGateIds.includes(gateId));
    if (requestedGates.length > 0) {
      plan.requestedGates = requestedGates;
    }
    if (categoryInfo.category !== undefined) {
      plan.category = categoryInfo.category;
    }
    if (modifierResolution.modifiers !== undefined) {
      plan.modifiers = modifierResolution.modifiers;
    }
    return plan;
  }

  async createChainPlan(options: ChainExecutionPlannerOptions): Promise<ChainExecutionPlanResult> {
    const {
      parsedCommand,
      steps,
      frameworkEnabled = false,
      gateOverrides,
      gatesRequested = false,
    } = options;

    if (!Array.isArray(steps) || steps.length === 0) {
      throw new Error('Chain planning requires at least one step with a converted prompt');
    }

    const chainPrompt = parsedCommand.convertedPrompt ?? steps[0]?.convertedPrompt;
    if (!chainPrompt) {
      throw new Error('Chain planning requires a converted prompt on the command or first step');
    }

    const chainPlanOptions: ExecutionPlannerOptions = {
      convertedPrompt: chainPrompt,
    };
    if (parsedCommand !== undefined) {
      chainPlanOptions.parsedCommand = parsedCommand;
    }
    if (frameworkEnabled !== undefined) {
      chainPlanOptions.frameworkEnabled = frameworkEnabled;
    }
    if (gateOverrides !== undefined) {
      chainPlanOptions.gateOverrides = gateOverrides;
    }
    chainPlanOptions.gatesRequested = gatesRequested;

    const chainPlan = await this.createPlan(chainPlanOptions);

    const stepPlans: ExecutionPlan[] = [];
    // Read off `options`: the array check above narrows `steps` to `any[]`.
    for (const step of options.steps) {
      if (step.convertedPrompt === undefined) {
        throw new Error(`Chain step ${step.promptId} missing converted prompt for planning`);
      }

      const stepPlanOptions: ExecutionPlannerOptions = {
        convertedPrompt: step.convertedPrompt,
        // The step's own arguments, so a gate its files switch on is planned on this step alone.
        promptArgs: step.args ?? {},
      };
      if (parsedCommand !== undefined) {
        stepPlanOptions.parsedCommand = parsedCommand;
      }
      if (frameworkEnabled !== undefined) {
        stepPlanOptions.frameworkEnabled = frameworkEnabled;
      }
      if (gateOverrides !== undefined) {
        stepPlanOptions.gateOverrides = gateOverrides;
      }
      // A step that declares gates asked for them whatever the call said: the call-level flag
      // alone let the script-tool default set `clean` on a gated step, which stage 11 then skipped.
      stepPlanOptions.gatesRequested = gatesRequested || declaredStepGateCount(step) > 0;

      const stepPlan = await this.createPlan(stepPlanOptions);
      stepPlans.push(stepPlan);
    }

    return {
      chainPlan,
      stepPlans,
    };
  }

  private resolveStrategy(params: {
    convertedPrompt: ConvertedPrompt;
    parsedCommand?: ParsedCommand;
  }): StrategyResolution {
    const { convertedPrompt, parsedCommand } = params;
    return {
      strategy: this.hasChainIndicators(parsedCommand, convertedPrompt) ? 'chain' : 'single',
    };
  }

  private hasChainIndicators(parsedCommand?: ParsedCommand, prompt?: ConvertedPrompt): boolean {
    if (prompt?.chainSteps?.length) {
      return true;
    }

    if (parsedCommand?.commandType === 'chain') {
      return true;
    }

    const hasChainOperator = parsedCommand?.operators?.operators?.some((op) => op.type === 'chain');
    return hasChainOperator === true;
  }

  private normalizeModifiers(modifiers?: ExecutionModifiers): { modifiers?: ExecutionModifiers } {
    const normalizedModifier = this.extractModifierFromFlags(modifiers);
    const normalizedModifiers =
      normalizedModifier !== undefined
        ? this.buildModifiers(normalizedModifier)
        : modifiers
          ? this.stripModifierFlags(modifiers)
          : undefined;

    return { modifiers: normalizedModifiers };
  }

  private buildModifiers(modifier: ExecutionModifier): ExecutionModifiers {
    return {
      clean: modifier === 'clean',
      judge: modifier === 'judge',
      lean: modifier === 'lean',
      framework: modifier === 'framework',
    };
  }

  private stripModifierFlags(modifiers: ExecutionModifiers): ExecutionModifiers {
    return {
      clean: modifiers.clean === true,
      judge: modifiers.judge === true,
      lean: modifiers.lean === true,
      framework: modifiers.framework === true,
    };
  }

  private extractModifierFromFlags(modifiers?: ExecutionModifiers): ExecutionModifier | undefined {
    if (!modifiers) {
      return undefined;
    }

    const enabled: ExecutionModifier[] = [];
    if (modifiers.clean) enabled.push('clean');
    if (modifiers.judge) enabled.push('judge');
    if (modifiers.lean) enabled.push('lean');
    if (modifiers.framework) enabled.push('framework');

    if (enabled.length > 1) {
      this.logger.warn(
        '[ExecutionPlanner] Multiple execution modifiers detected; using the first match',
        {
          modifiers: enabled,
        }
      );
    }

    return enabled[0];
  }

  /**
   * Apply script-tools default: clean mode for prompts with script tools.
   *
   * Script tool prompts default to %clean to focus output on tool results.
   * This default is overridden if the user explicitly provides:
   * - Any modifier flag (%judge, %lean, %framework, or even %clean)
   * - A gate in any spelling: `gates`, a `::` operator, a workflow `gates` or node gate. The
   *   default exists to keep ungated calls lean, and `%clean` would withhold the requested gate.
   *
   * @param modifierResolution - Current modifier resolution (mutated in place)
   * @param convertedPrompt - The prompt being executed
   * @param parsedCommand - User's parsed command (to detect explicit modifiers)
   * @param gatesRequested - Whether the call, or for a chain step the step itself, requested a gate
   */
  private applyScriptToolDefaults(
    modifierResolution: { modifiers?: ExecutionModifiers },
    convertedPrompt: ConvertedPrompt,
    parsedCommand: ParsedCommand | undefined,
    gatesRequested: boolean
  ): void {
    // Only apply to prompts with script tools
    if (!convertedPrompt.scriptTools || convertedPrompt.scriptTools.length === 0) {
      return;
    }

    // Don't override if user explicitly provided modifier flags via command
    const userModifiers = parsedCommand?.modifiers;
    if (userModifiers) {
      const hasExplicitModifier =
        userModifiers.clean === true ||
        userModifiers.judge === true ||
        userModifiers.lean === true ||
        userModifiers.framework === true;
      if (hasExplicitModifier) {
        return;
      }
    }

    const hasExistingModifier =
      modifierResolution.modifiers?.clean === true ||
      modifierResolution.modifiers?.judge === true ||
      modifierResolution.modifiers?.lean === true ||
      modifierResolution.modifiers?.framework === true;
    if (hasExistingModifier) {
      return;
    }

    if (gatesRequested) {
      return;
    }

    // Apply clean mode as default for script-tool prompts
    if (!modifierResolution.modifiers) {
      modifierResolution.modifiers = { clean: true };
    } else if (!modifierResolution.modifiers.clean) {
      modifierResolution.modifiers = { ...modifierResolution.modifiers, clean: true };
    }

    this.logger.debug('[ExecutionPlanner] Applied clean mode default for script-tool prompt', {
      promptId: convertedPrompt.id,
      scriptToolCount: convertedPrompt.scriptTools.length,
    });
  }

  /**
   * The base framework requirement, before execution modifiers are applied.
   *
   * This took `strategy`, `prompt`, `analysis` and `gates` and read none of
   * them — a signature advertising four dependencies the body did not have.
   * That is worse than noise: it invites a caller to believe the answer varies
   * with the prompt or the gate set, and it made the function look expensive to
   * move. It depends on exactly two things, so it now says so.
   *
   * `resolveFrameworkRequirement` layers `%clean`/`%lean`/`%framework`/`%judge`
   * on top of this; the two together are one derivation in two steps, not the
   * duplicate pair that `a25aaf25` removed from the stage.
   */
  private requiresFramework(frameworkEnabled: boolean, hasFrameworkOverride: boolean): boolean {
    // Framework context required when enabled in config (normal resolution), or
    // when a symbolic `^` override was detected. This supports BOTH system
    // prompt injection AND gate filtering.
    return frameworkEnabled || hasFrameworkOverride;
  }

  private requiresSession(
    parsedCommand: ParsedCommand | undefined,
    prompt: ConvertedPrompt,
    strategy: ExecutionStrategyType,
    gates: Set<string>
  ): boolean {
    if (strategy === 'chain') {
      return true;
    }

    if (prompt.chainSteps?.length) {
      return true;
    }

    // Explicit gates (from MCP gates parameter or prompt config) require a session
    // for gate verdict tracking and review submission
    if (gates.size > 0) {
      return true;
    }

    // Check for any operator that requires session state (chain, gate)
    const hasSessionOperator =
      parsedCommand?.operators?.operators?.some(
        (op) => op.type === 'chain' || op.type === 'gate'
      ) ?? false;

    if (hasSessionOperator) {
      return true;
    }

    return false;
  }
}

// ============================================================================
// Pure helpers
// ============================================================================

/**
 * Resolve whether a framework system prompt is required, from the execution modifiers.
 *
 * This is the half of the former `applyModifierOverrides` that belongs to planning. The other
 * half — what those modifiers do to the gate set — moved to `GateSetResolver`, because gates
 * are owned by `engine/gates`. Splitting the method was deliberate: leaving it whole would have
 * put a framework decision inside the gates domain, which `no-frameworks-in-gates` exists to
 * prevent.
 *
 * `%clean` and `%lean` both suppress the framework; `%framework` and `%judge` both force it.
 */
function resolveFrameworkRequirement(
  modifiers: ExecutionModifiers | undefined,
  requiresFramework: boolean
): boolean {
  if (!modifiers) {
    return requiresFramework;
  }

  if (modifiers.clean === true || modifiers.lean === true) {
    return false;
  }

  if (modifiers.framework === true || modifiers.judge === true) {
    return true;
  }

  return requiresFramework;
}

/**
 * Extract plain gate ids from the unified `gates` parameter, discarding inline definition
 * objects — those are registered separately by the temporary-gate registrar.
 */
function collectStringGateIds(gateOverrides: GateOverrideOptions | undefined): string[] {
  return (gateOverrides?.gates ?? []).filter((gate): gate is string => typeof gate === 'string');
}
