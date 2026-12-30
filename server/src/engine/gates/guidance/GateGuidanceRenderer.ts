// @lifecycle canonical - Renders gate guidance text for prompts/chains.
/**
 * Gate Guidance Renderer - User-Facing Guidance Generation
 *
 * Single responsibility: Generate and format gate guidance for users.
 */

import { REMINDER_CHARS_PER_TOKEN } from '../constants.js';
import { filterFrameworkGuidance, hasFrameworkSpecificContent } from './FrameworkGuidanceFilter.js';
import { hasGeneratedGateName } from '../../execution/pipeline/criteria-guidance.js';
import {
  deriveGateTier,
  formatCheckLine,
  hasSemanticEvaluation,
  hasToolCheck,
} from '../core/gate-tier.js';
import { DEFAULT_FRAMEWORK_GATE_ID } from '../services/gate-set-resolver.js';

import type { Logger } from '#infra/logging/index.js';
import type { SemanticReviewDefinitionInput } from '../../execution/pipeline/decisions/gates/semantic-review-context.js';
import type { GateContext } from '../core/gate-definitions.js';
import type { GateDefinitionProvider } from '../core/gate-loader.js';
import type { GateTierSource } from '../core/gate-tier.js';
import type { LightweightGateDefinition } from '../types.js';

import { DEFAULT_GATES_CONFIG } from '#shared/types/core-config.js';

/**
 * The slice of `gates` config this renderer reads. Narrower than `GateSystemSettings` on purpose:
 * `ConfigManager.getGatesConfig()` satisfies it structurally, and a test can supply a literal.
 */
export interface GateGuidanceConfig {
  reminderTokenBudget?: number;
}

/**
 * Closing attestation line for chain criteria delivery — the canonical renderer here and the
 * fallback in chain-operator-executor.ts. Guidance-only delivery carries an advisory caveat.
 * Exported so the fallback imports this literal instead of carrying its own copy that can drift.
 */
export const GATE_ATTESTATION_LINE =
  "Attest reminders in the verdict's `reminders` field; checks are recorded by the engine.";

const GATE_ADVISORY_LINE =
  'Use these gates as advisory guidance. Their criteria are not executed for single prompts.';

export interface GateGuidanceRendererOptions {
  gateLoader: GateDefinitionProvider;
  frameworkIdentifierProvider: () => readonly string[] | undefined;
  /**
   * Reads the live `gates` config. A provider, not a snapshot: `system_control` can change
   * `gates.reminderTokenBudget` at runtime, and a value captured at
   * construction would pin the renderer to the config that existed at server start. Same shape
   * as `frameworkIdentifierProvider` above and as `GatesConfigProvider` in the pipeline stages.
   */
  gatesConfigProvider: () => GateGuidanceConfig | undefined;
  /**
   * Whether a `paths.resources` list is in force, read when a gate is missing. A provider for the
   * same reason as `gatesConfigProvider`: a config reload can add or drop the list. Unset reads as
   * no list, which is what a renderer built without a config means.
   */
  resourceListInForce?: () => boolean;
}

/** Severity ordering weights, most severe first. */
const SEVERITY_ORDER: Record<NonNullable<LightweightGateDefinition['severity']>, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
};

/** A reminder gate, ready to be budgeted. */
type GuidanceDefinition = Omit<LightweightGateDefinition, 'pass_criteria'> & GateTierSource;

interface ReminderEntry {
  gate: GuidanceDefinition;
  explicit: boolean;
  /** Full rendered section (`### Name` + guidance) — what a non-degraded reminder emits. */
  rendered: string;
  /** Coarse token estimate of `rendered`; the budget is a ceiling, not a measurement. */
  tokens: number;
  /** Position in the caller's `gateIds`, the final tiebreak so ordering stays stable. */
  inputOrder: number;
}

type GateGuidanceEntry =
  | { kind: 'check'; line: string }
  /** A mixed gate's tool check rides along as `checkLine`, rendered under `### Checks`. */
  | { kind: 'evaluation'; line: string; checkLine?: string }
  | { kind: 'reminder'; reminder: ReminderEntry }
  | { kind: 'skipped' };

/**
 * The warning for a gate the renderer was asked for and no location holds.
 *
 * The default framework gate is the one nobody named: it is appended whenever a framework is
 * active (`DEFAULT_FRAMEWORK_GATE_ID`) and ships only in the package. Under a `paths.resources`
 * list it goes missing when the list leaves `"bundled"` out (R3c), so the warning names that cause
 * and both remedies. With no list the bundle is always served, so its absence means the installed
 * package lacks a file it ships with, and blaming a list the operator never wrote would send them
 * to the wrong fix.
 */
function gateNotFoundMessage(gateId: string, listInForce: boolean): string {
  if (gateId !== DEFAULT_FRAMEWORK_GATE_ID) return `Gate definition not found: ${gateId}`;
  if (listInForce) {
    return (
      `Gate '${gateId}' is not in any listed location; add "bundled" to paths.resources ` +
      'or ship the gate in a listed folder'
    );
  }
  return (
    `Gate '${gateId}' is missing from the package's own resources, which ship it; ` +
    'the installed package is incomplete, reinstall it'
  );
}

/** Ordering weight for a reminder's severity; an unset severity sorts as `medium`. */
function severityWeight(severity: LightweightGateDefinition['severity']): number {
  return SEVERITY_ORDER[severity ?? 'medium'];
}

/**
 * Gate guidance renderer with framework-specific filtering and temporary gate support
 */
export class GateGuidanceRenderer {
  private readonly logger: Logger;
  private readonly gateLoader: GateDefinitionProvider;
  private readonly frameworkIdentifierProvider: () => readonly string[] | undefined;
  private readonly gatesConfigProvider: () => GateGuidanceConfig | undefined;
  private readonly resourceListInForce: () => boolean;

  constructor(logger: Logger, options: GateGuidanceRendererOptions) {
    if (!options?.gateLoader) {
      throw new Error('GateGuidanceRenderer requires a gate loader/provider instance');
    }

    this.logger = logger;
    this.gateLoader = options.gateLoader;
    this.frameworkIdentifierProvider = options.frameworkIdentifierProvider;
    this.gatesConfigProvider = options.gatesConfigProvider;
    this.resourceListInForce = options.resourceListInForce ?? (() => false);

    this.logger.debug('[GATE GUIDANCE RENDERER] Initialized with shared gate provider cache');
  }

  /**
   * Generate formatted gate guidance for display to users
   *
   * Every id is rendered: `GateSetResolver` decided which gates apply, `gates.harnessCovers`
   * included, and a second answer here hides a gate from the reader who is graded on it.
   *
   * @param gateIds - The resolved gates to render
   * @param context - Framework filtering, explicit requests and whether criteria execute
   * @returns Formatted guidance text ready for display
   */
  async renderGuidance(
    gateIds: string[],
    context: GateContext = {},
    frozenDefinitions?: readonly SemanticReviewDefinitionInput[]
  ): Promise<string> {
    this.logger.info('🎨 [GATE GUIDANCE RENDERER] renderGuidance called:', {
      gateIds,
      framework: context.framework,
      category: context.category,
    });

    if (gateIds.length === 0) {
      this.logger.debug('[GATE GUIDANCE RENDERER] No gates provided, returning empty guidance');
      return '';
    }

    const { reminderTokenBudget } = this.resolveGuidanceConfig();
    const criteriaExecute = context.criteriaExecution === 'pipeline';
    const checkLines: string[] = [];
    const evaluationLines: string[] = [];
    const reminders: ReminderEntry[] = [];
    const explicitSet = new Set(context.explicitGateIds ?? []);

    for (const [inputOrder, gateId] of gateIds.entries()) {
      try {
        const entry = await this.collectGateGuidance(
          gateId,
          inputOrder,
          context,
          explicitSet.has(gateId),
          frozenDefinitions
        );
        switch (entry.kind) {
          case 'check':
            checkLines.push(entry.line);
            break;
          case 'evaluation':
            evaluationLines.push(entry.line);
            if (entry.checkLine !== undefined) checkLines.push(entry.checkLine);
            break;
          case 'reminder':
            reminders.push(entry.reminder);
            break;
          case 'skipped':
            break;
        }
      } catch (error) {
        this.logger.warn('[GATE GUIDANCE RENDERER] Failed to load gate:', gateId, error);
      }
    }

    if (checkLines.length === 0 && reminders.length === 0 && evaluationLines.length === 0) {
      this.logger.debug(
        '[GATE GUIDANCE RENDERER] No applicable gates found, returning empty guidance'
      );
      return '';
    }

    const {
      lines: reminderLines,
      fullCount,
      degradedCount,
    } = this.budgetReminders(reminders, reminderTokenBudget);

    const sections: string[] = ['\n\n---\n\n## Inline Gates'];

    // Checks first: they state ground truth the agent cannot argue with.
    if (checkLines.length > 0) {
      sections.push('\n\n### Checks\n\n');
      sections.push([...new Set(checkLines)].join('\n'));
    }

    if (reminderLines.length > 0) {
      sections.push('\n\n### Reminders\n\n');
      sections.push([...new Set(reminderLines)].join('\n\n'));
    }
    if (evaluationLines.length > 0)
      sections.push('\n\n### Evaluations\n\n', evaluationLines.join('\n\n'));

    sections.push('\n\n' + (criteriaExecute ? GATE_ATTESTATION_LINE : GATE_ADVISORY_LINE));

    sections.push('\n\n---');

    const supplementalGuidance = sections.join('');

    this.logger.debug('[GATE GUIDANCE RENDERER] Generated supplemental guidance:', {
      checkCount: checkLines.length,
      reminderFullCount: fullCount,
      reminderDegradedCount: degradedCount,
      guidanceLength: supplementalGuidance.length,
    });

    return supplementalGuidance;
  }

  /** Resolve one gate's delivery without mixing classification with section assembly. */
  private async collectGateGuidance(
    gateId: string,
    inputOrder: number,
    context: GateContext,
    isExplicit: boolean,
    frozenDefinitions?: readonly SemanticReviewDefinitionInput[]
  ): Promise<GateGuidanceEntry> {
    const gate: GuidanceDefinition | null =
      frozenDefinitions === undefined
        ? await this.loadGateDefinition(gateId)
        : (frozenDefinitions.find((definition) => definition.id === gateId) ?? null);
    if (gate === null) {
      this.logger.debug('[GATE GUIDANCE RENDERER] Failed to load gate:', gateId);
      return { kind: 'skipped' };
    }

    // Issued semantic requirements retain full guidance, independently of reminder budgets. A
    // mixed gate's tool check is a check, not part of the rubric: it renders under `### Checks`,
    // the same split the skills export makes for the same gate.
    if (hasSemanticEvaluation(gate))
      return {
        kind: 'evaluation',
        line: [`### ${gate.name}`, gate.guidance ?? ''].filter((part) => part !== '').join('\n'),
        ...(hasToolCheck(gate) ? { checkLine: this.renderCheckLine(gate, context) } : {}),
      };

    // Check lines are never suppressed or budgeted.
    if (deriveGateTier(gate) === 'check') {
      this.logger.debug('[GATE GUIDANCE RENDERER] Added check line for gate:', gateId);
      return { kind: 'check', line: this.renderCheckLine(gate, context) };
    }

    const rendered = this.formatGateGuidance(gate, context);
    this.logger.debug('[GATE GUIDANCE RENDERER] Added guidance for gate:', gateId);
    return {
      kind: 'reminder',
      reminder: {
        gate,
        explicit: isExplicit,
        rendered,
        tokens: Math.ceil(rendered.length / REMINDER_CHARS_PER_TOKEN),
        inputOrder,
      },
    };
  }

  /**
   * One check's line. Its classification does not establish execution: single prompts keep the
   * configured command visible with an explicit caveat.
   */
  private renderCheckLine(gate: GuidanceDefinition, context: GateContext): string {
    const checkLine = formatCheckLine(gate.name, gate.pass_criteria ?? []);
    return context.criteriaExecution === 'pipeline'
      ? checkLine
      : `${checkLine} (not executed here)`;
  }

  /**
   * Resolve the `gates` settings this renderer reads, calling the provider on every render so a
   * runtime `system_control` config change takes effect without rebuilding the renderer.
   */
  private resolveGuidanceConfig(): { reminderTokenBudget: number } {
    const gatesConfig = this.gatesConfigProvider();
    // A provider that returns nothing is not a second opinion about what the defaults are:
    // `DEFAULT_GATES_CONFIG` is the same object `ConfigManager` folds into `getGatesConfig()`,
    // so a provider returning nothing and one backed by an empty config.json render identically.
    return {
      reminderTokenBudget:
        gatesConfig?.reminderTokenBudget ?? DEFAULT_GATES_CONFIG.reminderTokenBudget,
    };
  }

  /**
   * Fit reminders into `reminderTokenBudget` by DEGRADING, never dropping (ruling B10): once the
   * next reminder would push the running total past the budget, it and every later reminder
   * collapse to a one-line name + description. Ordering decides who keeps full guidance —
   * explicitly requested first, then severity descending, then the caller's own order.
   */
  private budgetReminders(
    reminders: ReminderEntry[],
    reminderTokenBudget: number
  ): { lines: string[]; fullCount: number; degradedCount: number } {
    const ordered = [...reminders].sort((a, b) => {
      if (a.explicit !== b.explicit) {
        return a.explicit ? -1 : 1;
      }
      const severityDelta = severityWeight(a.gate.severity) - severityWeight(b.gate.severity);
      if (severityDelta !== 0) {
        return severityDelta;
      }
      return a.inputOrder - b.inputOrder;
    });

    const lines: string[] = [];
    let usedTokens = 0;
    let degrading = false;
    let fullCount = 0;

    for (const entry of ordered) {
      const fits =
        !degrading && reminderTokenBudget > 0 && usedTokens + entry.tokens <= reminderTokenBudget;
      if (fits) {
        usedTokens += entry.tokens;
        fullCount += 1;
        lines.push(entry.rendered);
        continue;
      }
      degrading = true;
      lines.push(`- **${entry.gate.name}** — ${entry.gate.description ?? ''}`.trimEnd());
    }

    return { lines, fullCount, degradedCount: ordered.length - fullCount };
  }

  /**
   * Load gate definition via the shared gate loader
   *
   * Note: GateLoader already checks the temporary registry, so no fallback needed here.
   * This eliminates duplication and trusts the loader to handle all gate sources.
   */
  private async loadGateDefinition(gateId: string): Promise<LightweightGateDefinition | null> {
    const gate = await this.gateLoader.loadGate(gateId);

    if (!gate) {
      this.logger.warn(
        `[GATE GUIDANCE RENDERER] ${gateNotFoundMessage(gateId, this.resourceListInForce())}`
      );
    }

    return gate;
  }

  /**
   * Format gate guidance for display with framework-specific filtering
   */
  private formatGateGuidance(gate: GuidanceDefinition, context: GateContext): string {
    // Trimmed here, not at load: `GateDefinitionLoader` inlines `guidance.md` verbatim (so
    // resource_manager can write it back byte-for-byte), which means a Prettier-formatted file's
    // trailing newline now reaches this method. Rendering is display-only — nothing here feeds a
    // write-back — so trimming for display keeps the section spacing below unchanged from before
    // that fix, one blank line between gates rather than two.
    let guidance = (gate.guidance ?? '').trim();
    const frameworkNames = this.frameworkIdentifierProvider();

    if (context.framework && hasFrameworkSpecificContent(guidance, frameworkNames)) {
      guidance = filterFrameworkGuidance(guidance, context.framework, frameworkNames);
      this.logger.debug(
        '[GATE GUIDANCE RENDERER] Applied framework filtering for:',
        context.framework
      );
    }

    // Skip header for auto-generated inline gates - they're already under the section header
    if (hasGeneratedGateName(gate.name)) {
      return guidance;
    }

    return `### ${gate.name}\n${guidance}`;
  }

  /**
   * Get detailed gate definitions for listing/discovery
   */
  async getAvailableGateDefinitions(): Promise<LightweightGateDefinition[]> {
    return this.gateLoader.listAvailableGateDefinitions();
  }
}

/**
 * Factory function for creating gate guidance renderer
 */
export function createGateGuidanceRenderer(
  logger: Logger,
  options: GateGuidanceRendererOptions
): GateGuidanceRenderer {
  return new GateGuidanceRenderer(logger, options);
}
