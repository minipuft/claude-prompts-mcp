// @lifecycle canonical - Type definitions for execution context structures.
/**
 * Execution Context Type Definitions
 *
 * Contains interfaces used by PromptRequestContext for pipeline state management.
 * Separated from the class implementation to enable clean imports without
 * circular dependencies.
 */

import type { PendingGateReview } from '#shared/types/chain-execution.js';
import type { DeclaredRunBudget } from '#shared/types/chain-session.js';
import type { GateSpecification } from '#shared/types/execution.js';
import type { ChainStepPrompt } from '../operators/types.js';
import type { CommandParseResult } from '../parsers/command-parser.js';
import type { ConvertedPrompt, ExecutionModifiers } from '../types.js';

/**
 * Named inline gate from symbolic syntax (e.g., `:: security:"no secrets"`)
 * Also supports shell verification gates (e.g., `:: verify:"npm test"`)
 */
export interface NamedInlineGate {
  /** Explicit gate ID from symbolic syntax */
  gateId: string;
  /** Criteria associated with this named gate */
  criteria: string[];
  /** Shell verification config for Ralph Wiggum loops (when using `:: verify:"command"`) */
  shellVerify?: {
    command: string | string[];
    timeout?: number;
    workingDir?: string;
  };
  /**
   * The steps a shell check grades, by node id: the arrow segment it was typed on, or every step of
   * the chain prompt it was typed on. Absent on a run stored before the field existed, whose check
   * grades every step. Other named gates bind through `ChainStepPrompt.inlineGateCriteria`.
   */
  nodeIds?: string[];
}

/**
 * Parsed command representation shared between parsing and planning stages.
 */
export interface ParsedCommand extends CommandParseResult {
  commandType?: 'single' | 'chain';
  convertedPrompt?: ConvertedPrompt;
  promptArgs?: Record<string, unknown>;
  /** Anonymous inline criteria (merged from `:: "criteria"` without explicit ID) */
  inlineGateCriteria?: string[];
  inlineGateIds?: string[];
  /** Named inline gates with explicit IDs from symbolic syntax (e.g., `:: id:"criteria"`) */
  namedInlineGates?: NamedInlineGate[];
  chainId?: string;
  steps?: ChainStepPrompt[];
  modifiers?: ExecutionModifiers;
  styleSelection?: string;
  /**
   * Run-level budget declared by a submitted Workflow IR (P6 Tier 5). Rides the parsed command
   * because that is what `SessionManagementStage.buildSessionBlueprint` clones into the run's
   * residual document — so the cap survives the call that declared it and is readable on every
   * later step of the run without a column, a `createSession` parameter, or a second store.
   *
   * Absent on every other submission path. Absence means "server defaults", never "zero".
   */
  budget?: DeclaredRunBudget;
  /**
   * The start call's request gates that registered as temporary gates (R54), written by
   * `SessionManagementStage.buildSessionBlueprint` onto the blueprint's clone only — the same ride
   * `budget` takes. A resume carries no `gates`, and the registry holding the registered ones is in
   * memory, so a run claimed by another server re-registers them from here
   * (`InlineGateProcessor.restoreRunGates`). Absent when the start call sent none.
   */
  requestGates?: GateSpecification[];
  /**
   * The node ids the run DECLARED, and each expanded node's last expanded step (R58). Written by
   * the IR-building command sources (workflow, arrow-chain) only when a node named a chain prompt
   * and expanded, and carried to the blueprint by the same clone as `budget`. The run's steps then
   * carry expanded ids (`x-a`, `x-b`), so a resume reads this to check a request gate's
   * `target_step_id` against the declared ids and retarget it to the last step, exactly as the
   * start call did. Absent when nothing expanded: every step id is then a declared id.
   */
  declaredNodes?: {
    /** The declared node ids, in declared run order. */
    ids: string[];
    /** Each expanded node's id -> the id of its last expanded step. */
    lastStepOf: Record<string, string>;
  };
}

/**
 * Session state propagated through the pipeline.
 */
export interface SessionContext {
  sessionId: string;
  chainId?: string;
  isChainExecution: boolean;
  /**
   * Derived 1-based position of the run. Kept as an integer because rendering, injection
   * targeting and the completion latch are all positional; `currentNodeId` is the identity
   * the store actually addresses by.
   */
  currentStep?: number;
  /** Stable node id the run is standing at. `null` once the run passed its terminal node. */
  currentNodeId?: string | null;
  totalSteps?: number;
  pendingReview?: PendingGateReview;
  /** Result status from the previous step (for injection condition evaluation) */
  previousStepResult?: 'success' | 'failure' | 'skipped';
  /** Quality score from the previous step (0-100, if gate evaluation provided one) */
  previousStepQualityScore?: number;
}

/**
 * Holds raw execution results before formatting into ToolResponse objects.
 */
export interface ExecutionResults {
  content: unknown;
  metadata?: Record<string, unknown>;
  generatedAt?: number;
}
