// @lifecycle canonical - Type definitions for chain operator execution
import type { GateReview, StepAwaitMode, VisibilityItem } from '#shared/types/chain-execution.js';
import type { StateStoreOptions } from '#shared/types/persistence.js';
import type { ScriptReferenceResolverPort } from '#shared/utils/jsonUtils.js';
import type { DeclaredSection } from '../../frameworks/declared-sections.js';
import type { FrameworkExecutionContext } from '../../frameworks/types/index.js';
import type { PendingCheckFacts, SavedResultStanding } from '../delegation/saved-result.js';
import type { NamedReminder } from '../pipeline/decisions/gates/describe-review-for-render.js';
import type { PromptReferenceResolver } from '../reference/index.js';
import type { ConvertedPrompt, ExecutionModifiers, ExecutionPlan } from '../types.js';

/**
 * Represents a single step in a chain execution workflow.
 *
 * This interface captures all metadata needed to render and execute a chain step,
 * including prompt identification, arguments, gate criteria, and execution context.
 */
export interface ChainStepPrompt {
  readonly stepNumber: number;
  /**
   * Stable node identity, minted at parse time and frozen for the run.
   *
   * Still optional (P3 D10): making it required reddened 40 duck-typed fixture literals across
   * 7 test files, past the tier's escape-hatch threshold. Every production construction site
   * sets it; `SessionManagementStage.buildChainNodes` warns and falls back to sequential ids
   * when a parsed chain reaches the store without one, which is the detector this type-level
   * requirement would otherwise have been.
   */
  readonly nodeId?: string;
  readonly promptId: string;
  readonly args: Record<string, unknown>;
  readonly inlineGateCriteria?: readonly string[];
  inlineGateIds?: string[];
  convertedPrompt?: ConvertedPrompt; // Optional - looked up if not provided
  metadata?: Record<string, unknown>; // For storing step-specific data like gate instructions
  /** The reminder gates among those instructions, written with them by gate enhancement. */
  reminders?: readonly NamedReminder[];
  executionPlan?: ExecutionPlan;
  frameworkContext?: FrameworkExecutionContext;
  /** The authored `stepName`, which a later step's `steps.<name>.result` reads this one by. */
  readonly variableName?: string | undefined;
  /** Map step results to semantic names (e.g., { "research": "step1_result" }) */
  inputMapping?: Record<string, string>;
  /** Name this step's output for downstream steps */
  outputMapping?: Record<string, string>;
  /** Number of retry attempts on failure (default: 0) */
  retries?: number;
  /** True if this step should be delegated to a sub-agent via Task tool */
  delegated?: boolean;
  /**
   * True on a step a `remainder` contributed (`origin: 'remainder'`), set where the step is built
   * from its node (`node-step-projection.synthesizeStep`). Such a step has no plan and no framework
   * context of its own, so its render reads the run's modifiers and resolves its framework as its
   * guidance does (R79).
   */
  readonly contributed?: true;
  /**
   * True on a step the adaptive mutation policy inserted (`origin: 'inserted'`), set where the step
   * is built from its node. It has no framework context of its own either: its guidance resolves
   * the run's framework decision as a contributed step's does (R92), while it declares no sections
   * and opens no phase guard (R83).
   */
  readonly inserted?: true;
  /**
   * Whether the run waits for this step's worker (`node`, the default) or continues past it
   * (`run`, detached delegation — Tier 4). A DECLARATION: `markDelegatedStepPrompts` (stage 06)
   * marks an `await: run` step delegated, and the run's node lifecycle (spawned at render,
   * reported when the worker's result lands) is what the run-completion guard reads.
   */
  readonly await?: StepAwaitMode;
  /** Host agent for delegation; undefined leaves the choice to the host strategy */
  agentType?: string;
  /** Capability hint for delegation model selection (step-level override) */
  subagentModel?: 'heavy' | 'standard' | 'fast';
  /**
   * Declared per-step framework id from the chain YAML.
   *
   * Distinct from `frameworkContext` above: this is the author's REQUEST, a bare id carried from
   * the resource; `frameworkContext` is the RESOLVED context that `12-framework-stage.ts` builds
   * from it. Keeping both is what lets the stage fall back to the run-wide framework when the
   * requested id is unknown — collapsing them would leave nothing to fall back from.
   */
  framework?: string;
  /**
   * Per-step visibility policy (P5 Tier 1): which chain-run context items to withhold from or
   * expose to this step's render. Mirrors `ChainStep.visibility` / `ChainStepSchema.visibility`.
   * Additive only — nothing downstream consumes it yet (Tier 2-3).
   */
  visibility?: { withhold?: VisibilityItem[]; expose?: VisibilityItem[] };
}

/** The framework a chain step renders under, as the executor's fallback resolver reports it. */
export interface StepFrameworkContext {
  /** `id` is what a framework guide is keyed by; `type` is its display discriminator. */
  selectedFramework?: { id?: string; type: string; name: string };
  category?: string;
  systemPrompt?: string;
}

/**
 * Base interface for all chain step execution inputs.
 *
 * Provides common fields shared across different execution types (normal vs gate review).
 */
interface BaseChainStepExecutionInput {
  readonly stepPrompts: readonly ChainStepPrompt[];
  readonly chainContext?: Record<string, unknown>;
  readonly additionalGateIds?: readonly string[];
  readonly inlineGuidanceText?: string;
  /**
   * The request's scope. A step with no resolved framework context falls back to the active
   * framework, and this decides whose — omitted, the launch workspace's.
   */
  readonly scope?: StateStoreOptions;
  /**
   * The run's modifiers (`%clean`, `%lean`, …), read for a step that carries no plan of its own:
   * a step a remainder contributed, or an inserted one. A planned step's plan holds the same
   * command modifiers, so both answer "did this step decline the framework" alike (R79).
   */
  readonly runModifiers?: ExecutionModifiers;
  /**
   * The run's framework decision (`frameworkAuthority`), read for a step that carries no framework
   * context of its own: a step a remainder contributed resolves its guidance and its declared
   * sections from it, as stage 19 grades it (R88). Absent when the run applies no framework.
   * The framework toggle was read when the run decided (R158), so a step added after the toggle
   * changed renders this framework as the run's planned steps do.
   */
  readonly runFrameworkId?: string;
  /** The run's typed `:: verify` check, read for whether it holds a delegated step's saved result. */
  readonly pendingCheck?: PendingCheckFacts;
}

/**
 * Normal step execution input (non-review).
 *
 * Used when executing a standard chain step with template rendering and context injection.
 */
export interface NormalStepInput extends BaseChainStepExecutionInput {
  readonly executionType: 'normal';
  readonly currentStepIndex: number;
}

/**
 * Gate review step execution input.
 *
 * Used when rendering a synthetic quality gate validation step with review guidance.
 */
export interface GateReviewInput extends BaseChainStepExecutionInput {
  readonly executionType: 'gate_review';
  /** The review rendered, as `ChainSession.reviews` stores it under the node it grades. */
  readonly review: GateReview;
}

/**
 * Discriminated union for chain step execution inputs.
 *
 * Enables type-safe handling of both normal execution and gate review scenarios
 * using the `executionType` discriminator field.
 */
export type ChainStepExecutionInput = NormalStepInput | GateReviewInput;

/**
 * Result of rendering a chain step for execution.
 *
 * Contains all information needed to present the step to the user or LLM,
 * including the rendered content and step metadata.
 */
export interface ChainStepRenderResult {
  stepNumber: number;
  totalSteps: number;
  promptId: string;
  promptName: string;
  content: string;
  /** True when the next step in the chain is delegated to a sub-agent */
  nextStepDelegated?: boolean;
  /**
   * True when THIS rendered step is delegated: its content is an EXECUTION BRIEF plus handoff
   * instructions (R-1), and the footer should direct the parent to spawn-then-resume rather
   * than answer inline.
   */
  currentStepDelegated?: boolean;
  /** True when that delegated step is detached (`await: run`): the footer must not ask to wait. */
  currentStepDetached?: boolean;
  /** Where a delegated step's saved result stands; the footer's `Next:` asks for what it owes. */
  savedResult?: SavedResultStanding;
  /**
   * True when THIS rendered step carries gates, so the render named them and asked for the step's
   * verdict (R171). Read by the footer, whose `Next:` line then names `gate_verdict` too.
   */
  asksVerdict?: boolean;
  /** The reminder gates that verdict attests, so the footer can give the ids `reminders` takes. */
  reminders?: readonly NamedReminder[];
  /**
   * Phase-guard section headers this render actually declared to the model, verbatim. Recorded
   * into the run so `19-phase-guard-verification-stage` can tell a header the prompt asked for
   * from one it never mentioned — the two are indistinguishable if both sides re-read
   * `phases.yaml`.
   */
  declaredSections?: string[];
  /**
   * The node `declaredSections` belongs to, when the render is not the run's current step: a gate
   * review declares the REVIEWED node's headers. Absent on a normal render, whose node the caller
   * already holds.
   */
  declaredNodeId?: string;
}

/**
 * Optional collaborators for {@link ChainOperatorExecutor}. Grouped rather than positional:
 * `declaredSectionsProvider` would otherwise be a seventh constructor parameter, breaching the
 * max-params limit. No test constructs the executor with more than four positional arguments, so
 * grouping the two pre-existing resolvers here costs one production call site and nothing else.
 *
 * NAMED rather than an inline type literal so `validate:state-field-writers` can watch it: every
 * field here is an optional dependency seam that defaults to no-op, which means a seam declared
 * and never wired compiles, passes every test, and silently keeps the old behavior. That class is
 * only visible to a gate if the type has a name to resolve.
 */
export interface ChainOperatorCollaborators {
  referenceResolver?: PromptReferenceResolver;
  scriptReferenceResolver?: ScriptReferenceResolverPort;
  /**
   * Phase-guard section headers a framework declares, from `declared-sections.ts` — the same
   * source `19-phase-guard-verification-stage` grades the response against. A function type, not
   * a registry: this executor needs one derived fact, not framework-manager access. Absent means
   * "declare nothing", which is the pre-Tier-2 behavior.
   */
  declaredSectionsProvider?: (frameworkId: string) => DeclaredSection[];
}
