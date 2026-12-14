// @lifecycle canonical - Types for gate manager MCP tool.
/**
 * Gate Manager Types
 */

import type { GatePassCriteriaYaml } from '#engine/gates/core/gate-schema.js';
import type { GateManager } from '#engine/gates/gate-manager.js';
import type { JudgeEvaluationConfig } from '#engine/gates/judge/types.js';
import type { ShellVerifyExecutor } from '#engine/gates/shell/shell-verify-executor.js';
import type { SemanticCriterionInput } from '#shared/types/gate-evaluation.js';
import type { ConfigManager, Logger } from '#shared/types/index.js';
import type { ResourceFileLocatorPort } from '#shared/utils/resource-file-set.js';
import type { ResourceManagerInput } from '../../schemas/resource-manager.schema.js';

/**
 * Gate manager action identifiers
 */
export type GateManagerActionId =
  | 'create'
  | 'update'
  | 'delete'
  | 'list'
  | 'inspect'
  | 'validate'
  | 'preview'
  | 'reload'
  | 'history'
  | 'rollback'
  | 'compare'
  | 'copy';

/**
 * Gate manager input parameters
 */
export interface GateManagerInput {
  action: GateManagerActionId;
  id?: string;
  name?: string;
  type?: 'validation' | 'guidance';
  /**
   * Gate classification, written to the gate.yaml key of the same name. Reaches `gate.yaml`
   * through `PRESERVED_GATE_YAML_KEYS`, like `severity`/`enforcementMode`: supplied it is
   * written, omitted it is carried forward from the existing file.
   */
  gate_type?: 'framework' | 'category' | 'custom';
  /**
   * Severity for prioritization. Reaches `gate.yaml` through `PRESERVED_GATE_YAML_KEYS`:
   * supplied here it is written, omitted it is carried forward from the existing file, so an
   * update never silently resets a hand-authored value to the loader default.
   */
  severity?: 'critical' | 'high' | 'medium' | 'low';
  /** Enforcement mode override; absent, the loader derives it from `severity`. */
  enforcementMode?: 'blocking' | 'advisory' | 'informational';
  /**
   * Withhold the step output when this gate is marked FAIL, returning the gate review in its
   * place. Same `PRESERVED_GATE_YAML_KEYS` route as `severity`/`enforcementMode`: supplied it is
   * written, omitted it is carried forward. An explicit `false` is a value, not an omission.
   */
  blockResponseOnFail?: boolean;
  /**
   * Who reviews this gate — self-review or a context-isolated judge — plus the judge's model hint
   * and strict framing. Authored projected content, written whole: a supplied block replaces
   * the existing one; the lifecycle retains an omitted block on an ordinary update.
   */
  evaluation?: JudgeEvaluationConfig;
  description?: string;
  /**
   * Free kebab-case tag naming what this gate reminds about (e.g. `code-quality`). An
   * installation's `gates.harnessCovers` (config.json) suppresses reminders whose subject
   * it lists; checks (`shell_verify`/`script_tool`) are never suppressed.
   */
  subject?: string;
  /** Opaque suite association; supplied replaces the value, omission preserves the YAML. */
  calibration_suite_id?: string;
  guidance?: string;
  /**
   * The gate file's criterion shapes, plus what the tool schema accepts: the tool schema leaves a
   * legacy criterion's `type` optional where the loader requires it, so a criterion without one
   * is refused only when the written `gate.yaml` is read back.
   */
  pass_criteria?: Array<
    | GatePassCriteriaYaml
    | SemanticCriterionInput
    | NonNullable<ResourceManagerInput['pass_criteria']>[number]
  >;
  /** The keys gate activation reads; `framework_context` restricts a gate to frameworks. */
  activation?: ResourceManagerInput['activation'];
  retry_config?: {
    max_attempts?: number;
    improvement_hints?: boolean;
    preserve_context?: boolean;
  };
  enabled_only?: boolean;
  confirm?: boolean;
  /**
   * What `action: 'preview'` would do.
   *
   * A gate preview targets `delete`, `rollback` or `copy`, whose paths each stop before they write.
   * `update` is deliberately not previewable here: no gate update path ever read the old `dry_run`,
   * so accepting it would perform the update. The router refuses it by name.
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
 * Dependencies for gate manager
 */
export interface GateManagerDependencies {
  logger: Logger;
  gateManager: GateManager;
  configManager: ConfigManager;
  onRefresh?: () => Promise<void>;
  /**
   * How a checkpoint finds the files it is recording (owner ruling R65).
   *
   * Threaded from the composition root rather than built here: it wraps `resolveResourceRoots`,
   * which lives in `runtime/` and which `mcp/` may not import (`no-imports-into-runtime`).
   * Absent, a version row is recorded without a file tree — today's behaviour.
   */
  resourceFileLocator?: ResourceFileLocatorPort;
  /**
   * The executor `validate` runs a gate's examples through. Absent, every example is refused, as a
   * review without an executor is.
   */
  shellVerifyExecutor?: ShellVerifyExecutor;
}

/**
 * Gate creation data
 */
export interface GateCreationData {
  id: string;
  name: string;
  type: 'validation' | 'guidance';
  description: string;
  guidance: string;
  pass_criteria?: GateManagerInput['pass_criteria'];
  activation?: GateManagerInput['activation'];
  retry_config?: GateManagerInput['retry_config'];
  /**
   * Keys `GateFileWriter` builds no value for, carried here under their gate.yaml spelling so
   * `resolvePreservedGateYamlFields` finds a supplied value by the same name it preserves.
   * Until P4.4 nothing populated these, and that resolver's supplied-value branch was
   * unreachable — it is the settable half of a preservation mechanism that already existed.
   * `gate_type` joined them at P4.10, once the tool parameter holding its name was renamed.
   */
  severity?: GateManagerInput['severity'];
  enforcementMode?: GateManagerInput['enforcementMode'];
  gate_type?: GateManagerInput['gate_type'];
  /** Same class as `severity`/`enforcementMode` above — settable half of `PRESERVED_GATE_YAML_KEYS`. */
  subject?: GateManagerInput['subject'];
  /** Preserved gate.yaml metadata only; never resolved as an archive or private path. */
  calibration_suite_id?: GateManagerInput['calibration_suite_id'];
  /** Same class again (P4.100): the key that makes a gate withhold the step output on a FAIL. */
  blockResponseOnFail?: GateManagerInput['blockResponseOnFail'];
  /** Authored judge-routing block; absent from a whole-state write means remove it. */
  evaluation?: GateManagerInput['evaluation'];
}
