// @lifecycle canonical - Hand-written Zod schema for resource_manager MCP tool (SSOT for validation).
/**
 * Resource Manager Input Schema
 *
 * Hand-written replacement for the generated resourceManagerSchema in mcp-schemas.ts.
 *
 * `.passthrough()` at the bottom of this object is DELIBERATE and load-bearing, and no longer for
 * the reason it was added. It arrived so eleven framework advanced fields could reach the writer
 * while the published schema named none of them; that ended at P4.1/P4.5, when all eleven were
 * declared. It stays because `describeParameterRefusal` (R46) has to SEE an undeclared key in
 * order to refuse it by name, before dispatch, saying which tool it is not a parameter of. A
 * `.strict()` object here would reject the same key one layer earlier with a zod message that
 * names neither — and would put a second refusal path above the one that owns this class.
 *
 * Descriptions come from `tooling/contracts/resource-manager.json`, the same way
 * `system-control.schema.ts` reads its own: each top-level field is described by its generated
 * contract parameter name, so a field the contract does not list is a type error here. Before
 * this the schema was registered bare, and a client reading `tools/list` saw a name and a type
 * per parameter while the contract held a description for every one.
 */

import { z } from 'zod/v4';

import { workflowBudgetSchema, workflowEdgeSchema } from './workflow-ir.schema.js';
import {
  resource_managerParameters,
  type resource_managerParamName,
} from '../../contracts/schemas/_generated/resource_manager.generated.js';
import { PATCH_TARGET_FIELDS } from '../resource-manager/prompt/operations/template-patch.js';
import { PREVIEWABLE_ACTIONS } from '../shared/preview-action.js';

import type { JudgeEvaluationConfig } from '#engine/gates/judge/types.js';

import { SemanticCriterionSchema } from '#engine/gates/core/gate-schema.js';
import { ARTIFACT_KINDS } from '#engine/gates/utils/artifact-kinds.js';
import {
  ArgumentValidationSchema,
  ChainStepSchema,
  PromptArtifactsSchema,
  PromptComposerMetadataSchema,
  PromptInjectionConfigSchema,
} from '#modules/prompts/prompt-schema.js';
import { SUPPORTED_RUNTIMES } from '#shared/types/automation.js';
import * as retirementNotices from '#shared/utils/_generated/retirement-notices.js';
import {
  formatKeyPath,
  refuseUndeclaredKey,
  refuseUnionMismatch,
} from '#shared/utils/nested-key-refusal.js';
import { retiredSpellingRefusal } from '#shared/utils/retirement-notice.js';

/**
 * Contract description per parameter. `includeInDescription: false` governs a different surface,
 * the tool's top-level prose (`tool-descriptions.contracts.json`); every parameter publishes its
 * own description here regardless of it. No framework overlays a resource_manager parameter
 * description, so this is a plain lookup rather than prompt_engine's `DescriptionResolver`.
 */
const CONTRACT_DESCRIPTIONS = Object.fromEntries(
  resource_managerParameters.map((parameter) => [parameter.name, parameter.description])
) as Record<resource_managerParamName, string>;

const describe = (name: resource_managerParamName): string => CONTRACT_DESCRIPTIONS[name];

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

/**
 * One argument definition/overlay — shared by `arguments` (full replace) and `argument_updates`
 * (Fix D per-field overlay by `name`, tier-b-settability-proposal §2). `name` is required in both
 * uses (authored identity for `arguments`, the match key for `argument_updates`); every other
 * field is optional in both — a full `arguments` entry may omit a field just as an overlay may.
 * Mirrors `PromptArgumentSchema` (prompt-schema.ts) field for field, deliberately — see the
 * `arguments` parameter comment below for why every field stays optional rather than defaulted.
 */
const promptArgumentSchema = z.strictObject(
  {
    name: z.string(),
    type: z.enum(['string', 'number', 'boolean', 'object', 'array']).optional(),
    description: z.string().optional(),
    required: z.boolean().optional(),
    defaultValue: z.unknown().optional(),
    /**
     * Also the switch that arms required-enforcement: `ArgumentParser.enrichResult` runs schema
     * validation (which is what throws on a missing required argument) only when some argument
     * declares `minLength`/`maxLength`/`pattern`. Unsettable through the tool until now, so a
     * tool-authored `required: true` had no reachable enforcement path.
     */
    validation: ArgumentValidationSchema.optional(),
  },
  { error: refuseUndeclaredKey }
);

// ── Framework advanced-field element shapes (P4.1 / P4.5) ──────────────────
//
// These eleven fields were settable long before they were declared: `FrameworkManagerInput`
// carried every one of them, the router forwarded them, and the writer persisted them — but the
// published schema named none, so they rode the outer `.passthrough()` and no client reading the
// contract could discover one. `framework_gates` was the sharpest case: `FrameworkDraftValidator`
// HARD-REQUIRES it, so its only published shape was an example inside the error you got for
// omitting it. A caller had to provoke a failure to learn the surface.
//
// Each shape below mirrors its loader schema field for field, for the same reason the prompt
// shapes do: the value goes straight into the YAML the loader reads back, so a wider shape here
// is accepted at the call and rejected at load. Where the loader accepts a field only via
// `.passthrough()` (`frameworkElements`, `argumentSuggestions` — both read by
// `generic-framework-guide.ts`), the shape mirrors that engine reader instead.

/** Mirrors `FrameworkGateSchema` (framework-schema.ts:18). Only `id` and `name` are required. */
const frameworkGateSchema = z.strictObject(
  {
    id: z.string().min(1),
    name: z.string().min(1),
    description: z.string().optional(),
    frameworkArea: z.string().optional(),
    priority: z.enum(['critical', 'high', 'medium', 'low']).optional(),
    validationCriteria: z.array(z.string()).optional(),
    criteria: z.array(z.string()).optional(),
    severity: z.enum(['critical', 'high', 'medium', 'low']).optional(),
  },
  { error: refuseUndeclaredKey }
);

/** Mirrors `TemplateSuggestionSchema` (framework-schema.ts:34). */
const templateSuggestionSchema = z.strictObject(
  {
    section: z.enum(['system', 'user']),
    type: z.enum(['addition', 'structure', 'modification']),
    description: z.string().optional(),
    content: z.string().optional(),
    frameworkJustification: z.string().optional(),
    impact: z.enum(['high', 'medium', 'low']).optional(),
  },
  { error: refuseUndeclaredKey }
);

/**
 * `refuseUndeclaredKey`, except that the retired `min_length` is answered with its repair. The
 * plain adapter would suggest `max_length`, two letters away and the opposite rule.
 */
function refuseUndeclaredGuardKey(
  issue: Parameters<typeof refuseUndeclaredKey>[0]
): string | undefined {
  const keys = issue.keys ?? [];
  if (issue.code !== 'unrecognized_keys' || !keys.includes('min_length')) {
    return refuseUndeclaredKey(issue);
  }
  const path = (issue.path ?? []).filter((segment) => typeof segment !== 'symbol');
  const retired =
    `'${formatKeyPath([...path, 'min_length'])}': ` +
    retiredSpellingRefusal(retirementNotices.frameworkGuardMinLength);
  const others = keys.filter((key) => key !== 'min_length');
  return others.length === 0
    ? retired
    : `${retired}\n${refuseUndeclaredKey({ ...issue, keys: others })}`;
}

/** Mirrors `PhaseGuardSchema` (framework-schema.ts) — deterministic per-section checks. */
const phaseGuardSchema = z.strictObject(
  {
    required: z.boolean().optional(),
    max_length: z.number().int().positive().optional(),
    contains_any: z.array(z.string().min(1)).optional(),
    contains_all: z.array(z.string().min(1)).optional(),
    matches_pattern: z.string().optional(),
    forbidden_terms: z.array(z.string().min(1)).optional(),
  },
  { error: refuseUndeclaredGuardKey }
);

/** Mirrors `ProcessingStepSchema` (framework-schema.ts:63), a `phases.yaml` member. */
const processingStepSchema = z.strictObject(
  {
    id: z.string().min(1),
    name: z.string().min(1),
    description: z.string().min(1),
    frameworkBasis: z.string().min(1),
    order: z.number().int().positive(),
    required: z.boolean(),
    section_header: z.string().optional(),
    guards: phaseGuardSchema.optional(),
  },
  { error: refuseUndeclaredKey }
);

/** Mirrors `ExecutionStepSchema` (framework-schema.ts:79), a `phases.yaml` member. */
const executionStepSchema = z.strictObject(
  {
    id: z.string().min(1),
    name: z.string().min(1),
    action: z.string().min(1),
    frameworkPhase: z.string().min(1),
    dependencies: z.array(z.string()).optional(),
    expected_output: z.string().min(1),
  },
  { error: refuseUndeclaredKey }
);

/**
 * Mirrors `GatePassCriteriaSchema` (gate-schema.ts) field for field, minus the six
 * pattern/length fields (`min_length`, `max_length`, `required_patterns`,
 * `forbidden_patterns`, `regex_patterns`, `keyword_count`) — they never had an evaluator
 * (B9) and `validateGateSchema` refuses them at load, so this write surface no longer
 * offers them either. A bare string is no longer accepted here: it only ever existed to
 * populate `required_patterns`. Author a reminder sentence into `guidance` instead, or use
 * `shell_verify`/`script_tool` for a real check.
 *
 * `description` is NOT declared, and that is a ruling rather than an omission (P4.103). Two
 * fixtures sent one and believed they had written it; the strip default meant neither the write
 * nor the read said otherwise. Searched before deciding, with a positive control — `shell_command`
 * has 18 reader sites under `engine/gates/`, a per-criterion `description` has zero, no bundled
 * `gate.yaml` declares one, and the per-gate `description` in the skills-sync manifest is a
 * different field. Nothing consumes it, so declaring it would publish a key that goes nowhere.
 * A criterion's prose belongs in the gate's `guidance`, which IS rendered to the reviewer.
 * *(as of 2026-09-21 · flips when something READS a per-criterion description — the engine's
 * criteria summary, a manifest, or a renderer — at which point declare it here and in
 * `gate-schema.ts` together.)*
 */
/**
 * A gate's `evaluation` block — who reviews it (P4.121, owner ruling R90).
 *
 * Mirrors `GateJudgeEvaluationSchema` (gate-schema.ts) key for key and type for type. The three
 * keys are exactly what the runtime reads: `resolveJudgeConfig` (`judge-prompt-builder.ts`) reads
 * `mode` and `strict`, and `composeJudgeReviewPrompt` (`review-utils.ts`) reads `model` as the
 * judge's model hint. Nothing else is read, and no bundled `gate.yaml` declares the block at all,
 * so nothing is published beyond those three. A retired exemption once described the block as
 * "mode, model hint, rubric" — there is no rubric key, in the schema or in any reader.
 *
 * Strict, not the loader's strip default: at the tool boundary an unrecognized inner key is
 * refused by path (`evaluation.modle`) with the nearest declared key, where the loader would drop
 * it and the gate would fall back to self-review silently. `mode` is required because a block
 * without it does not load. Not exported: nothing outside this file parses the block on its own;
 * `gate-pass-criteria-key-parity.test.ts` reaches it through `resourceManagerInputSchema.shape`.
 */
const gateEvaluationSchema: z.ZodType<JudgeEvaluationConfig> = z.strictObject(
  {
    mode: z.enum(['self', 'judge']),
    model: z.string().optional(),
    strict: z.boolean().optional(),
  },
  { error: refuseUndeclaredKey }
);

/**
 * One phase's compliance indicators: the shape `detectPhase` (compliance-validator.ts) reads, and
 * the one both `pass_criteria[].quality_indicators` and the framework `quality_indicators`
 * parameter carry. Both keys stay optional because the reader treats an absent list as empty.
 */
const qualityIndicatorSchema = z.strictObject(
  {
    keywords: z.array(z.string()).optional(),
    patterns: z.array(z.string()).optional(),
  },
  { error: refuseUndeclaredKey }
);

export const gatePassCriteriaSchema = z.strictObject(
  {
    type: z
      .enum(['inline_guidance', 'framework_compliance', 'shell_verify', 'script_tool'])
      .optional(),

    // Framework compliance options
    framework: z.string().optional(),
    min_compliance_score: z.number().min(0).max(1).optional(),
    severity: z.enum(['warn', 'fail']).optional(),
    quality_indicators: z.record(z.string(), qualityIndicatorSchema).optional(),

    // Shell verification options (ground-truth validation via exit code)
    shell_command: z.array(z.string()).nonempty().optional(),
    shell_timeout: z.number().int().positive().optional(),
    shell_working_dir: z.string().optional(),
    shell_env: z.record(z.string(), z.string()).optional(),
    shell_max_attempts: z.number().int().positive().optional(),
    shell_preset: z.enum(['fast', 'full', 'extended']).optional(),
    shell_stdin_source: z.enum(['agent_response']).optional(),
    shell_response_env_var: z.string().optional(),

    // Script tool verification options (structured JSON pass/fail)
    script_tool_id: z.string().optional(),
    script_tool_input: z.record(z.string(), z.unknown()).optional(),
    script_tool_timeout: z.number().int().positive().optional(),
    script_tool_working_dir: z.string().optional(),
  },
  { error: refuseUndeclaredKey }
);

// ── Shapes the router reads as typed ────────────────────────────────────────
//
// Each of these parameters was published as `unknown[]` or `Record<string, unknown>` while the
// router and processors read it as a typed shape, so a wrongly shaped value got through
// unchecked: `improvement_hints: 5` was coerced to `false`, a phase with no `name` was dropped
// without a word, and `activation.frameworks`, a key no reader looks up, was written to disk.
// Each shape mirrors the reader that consumes the value. `gate_configuration` is not here: the
// prompt write path already refuses a wrongly shaped one by name before anything is written.
//
// Each shape is also what `tools/list` publishes, so a client reads the same keys a call is
// checked against.

/** One script tool, written to `tools/{id}/`; the fields `planToolFiles` reads. */
const scriptToolDefinitionSchema = z.strictObject(
  {
    id: z.string(),
    name: z.string(),
    description: z.string().optional(),
    script: z.string(),
    runtime: z.enum(SUPPORTED_RUNTIMES).optional(),
    schema: z.record(z.string(), z.unknown()).optional(),
    trigger: z.enum(['schema_match', 'explicit', 'always', 'never']).optional(),
    confirm: z.boolean().optional(),
    strict: z.boolean().optional(),
    timeout: z.number().positive().optional(),
  },
  { error: refuseUndeclaredKey }
);

/**
 * Mirrors `GateActivationSchema` (gate-schema.ts), the keys `gate-activation.ts` reads. A
 * framework restriction is `framework_context`; the `frameworks` key the contract once named
 * had no reader, and the loader dropped it.
 */
const gateActivationSchema = z.strictObject(
  {
    prompt_categories: z.array(z.string()).optional(),
    explicit_request: z.boolean().optional(),
    framework_context: z.array(z.string()).optional(),
    artifacts: z.array(z.enum(ARTIFACT_KINDS)).min(1).optional(),
  },
  { error: refuseUndeclaredKey }
);

/**
 * Mirrors `GateRetryConfigSchema` (gate-schema.ts) without its defaults: a default here would be
 * written into `gate.yaml` on every call that sent the block.
 */
const gateRetryConfigSchema = z.strictObject(
  {
    max_attempts: z.number().int().positive().optional(),
    improvement_hints: z.boolean().optional(),
    preserve_context: z.boolean().optional(),
  },
  { error: refuseUndeclaredKey }
);

/** One `phases.yaml` phase. The router writes an absent `description` as an empty string. */
const frameworkPhaseSchema = z.strictObject(
  {
    id: z.string().min(1),
    name: z.string().min(1),
    description: z.string().optional(),
    prompts: z.array(z.string()).optional(),
  },
  { error: refuseUndeclaredKey }
);

/** Mirrors `FrameworkSchema.gates` (framework-schema.ts). */
const frameworkGateFilterSchema = z.strictObject(
  {
    include: z.array(z.string()).optional(),
    exclude: z.array(z.string()).optional(),
  },
  { error: refuseUndeclaredKey }
);

/** One tool's description overlay; a bare string is shorthand for `{ description }`. */
const toolDescriptionOverlaySchema = z.union(
  [
    z.string(),
    z.strictObject(
      {
        description: z.string().optional(),
        parameters: z.record(z.string(), z.string()).optional(),
      },
      { error: refuseUndeclaredKey }
    ),
  ],
  { error: refuseUnionMismatch }
);

/** Mirrors `ExecutionTypeEnhancements` (step-generator.ts): step lines keyed by step name. */
const executionTypeEnhancementsSchema = z.strictObject(
  {
    chain: z
      .strictObject(
        {
          advancedChain: z.record(z.string(), z.array(z.string())).optional(),
          simpleChain: z.record(z.string(), z.array(z.string())).optional(),
        },
        { error: refuseUndeclaredKey }
      )
      .optional(),
  },
  { error: refuseUndeclaredKey }
);

/**
 * Resource Manager input schema.
 *
 * Every top-level field carries `.describe(describe('<name>'))` from `CONTRACT_DESCRIPTIONS`.
 * Unlike prompt_engine, the schema is not rebuilt per framework at registration time; the
 * ToolDescriptionLoader handles framework overlay for the tool-level description.
 */
export const resourceManagerInputSchema = z
  .object({
    // ── Core parameters ──────────────────────────────────────────────────
    /**
     * Type of resource to manage. Routes to appropriate handler.
     *
     * `category` (P4.7) is an ADDED union member, which is the breaking half of
     * CLAUDE.md §Public API Contract — the contract is the union of every reachable shape, and
     * adding a member widens it.
     */
    resource_type: z
      .enum(['prompt', 'gate', 'framework', 'category'])
      .describe(describe('resource_type')),
    /** Operation to perform. */
    action: z
      .enum([
        'create',
        'update',
        'delete',
        'reload',
        'list',
        'inspect',
        'validate',
        'preview',
        'analyze_type',
        'analyze_gates',
        'guide',
        'switch',
        'history',
        'rollback',
        'compare',
        'copy',
      ])
      .describe(describe('action')),
    /** Resource identifier. Required for create, update, delete, inspect, reload, switch. */
    id: z.string().optional().describe(describe('id')),
    /** Human-friendly name for the resource (create/update). */
    name: z.string().optional().describe(describe('name')),
    /** Resource description explaining its purpose (create/update). */
    description: z.string().optional().describe(describe('description')),
    /** Filter list to enabled resources only. Default: true. */
    enabled_only: z.boolean().optional().describe(describe('enabled_only')),
    /**
     * Required `true` for destructive actions: `delete` and `rollback`. Both refuse without it.
     * Delete cannot be undone — rollback cannot restore a deleted prompt.
     */
    confirm: z.boolean().optional().describe(describe('confirm')),
    /** Audit reason for reload/delete/switch operations. */
    reason: z.string().trim().optional().describe(describe('reason')),
    /** [Prompt] reload, create, update and delete restart the server instead of hot-reloading. */
    full_restart: z.boolean().optional().describe(describe('full_restart')),
    /** [Prompt guide] What the caller is trying to do; ranks the suggested actions. */
    goal: z.string().optional().describe(describe('goal')),
    /** [Prompt guide] Include full details for actions that are not marked working. */
    include_legacy: z.boolean().optional().describe(describe('include_legacy')),

    // ── Prompt parameters ────────────────────────────────────────────────
    /** [Prompt] Category tag for the prompt. */
    category: z.string().optional().describe(describe('category')),
    /** [Prompt] Prompt body/template with Nunjucks placeholders. */
    user_message_template: z.string().optional().describe(describe('user_message_template')),
    /** [Prompt] Optional system message for the prompt. */
    system_message: z.string().optional().describe(describe('system_message')),
    /**
     * [Prompt] Argument definitions for the prompt.
     *
     * Mirrors `PromptArgumentSchema` (prompt-schema.ts) field for field, deliberately. Until
     * 2026-08-12 this accepted only `{name, type, description}`, all three required, with `type`
     * as a free `z.string()`. Zod strips unknown keys, so `required`, `defaultValue` and
     * `validation` were discarded at the FIRST boundary — before the router, the processor or the
     * writer ever saw them. The contract (`resource-manager.json`), `core/types.ts` and the loader
     * all already declared `required`; this schema was the one layer that did not, which is why a
     * prompt authored through the tool could never carry it (P7-D1).
     *
     * Every field stays OPTIONAL rather than mirroring the loader's `required: z.boolean()
     * .default(false)`. A default here would materialise `required: false` into the YAML of every
     * argument on every update — writing a default is the failure mode the widening exists to
     * avoid. The loader applies the default at load time, where it belongs.
     *
     * Explicit fields, not `.passthrough()` (OQ-P7-2). The sibling `chain_steps` ten lines below
     * IS passthrough because a step is an opaque object; an argument is a typed contract, and
     * passthrough would admit arbitrary keys into persisted YAML.
     *
     * The element shape is shared with `argument_updates` below (Fix D,
     * tier-b-settability-proposal §2) via `promptArgumentSchema` — `name` is required in both
     * uses (authored identity here, match key there) and every other field is optional in both.
     */
    arguments: z.array(promptArgumentSchema).optional().describe(describe('arguments')),
    /** [Prompt] Explicit mapping from a client composer draft to a declared text argument. */
    composer: PromptComposerMetadataSchema.optional().describe(describe('composer')),
    /**
     * [Prompt] Update-only structured per-field overlay onto EXISTING arguments, addressed by
     * `name` (Fix D, tier-b-settability-proposal §2 / P6-F16). `name` must match an argument this
     * prompt already declares — there is no upsert, so adding/removing/renaming an argument still
     * requires the full `arguments` array. Every other field overlays onto the matched entry only
     * when supplied; an omitted field leaves that entry's existing value untouched. Mutually
     * exclusive with `arguments` in the same call — both would make the result depend on an
     * evaluation order the caller cannot see. Rejected on `create` (nothing exists yet to overlay
     * onto). `action:"preview"` with `preview_action:"update"` previews it like any other update.
     */
    argument_updates: z
      .array(promptArgumentSchema)
      .optional()
      .describe(describe('argument_updates')),
    /**
     * [Prompt] Anchored replacements applied server-side to a prompt's text bodies (P7 Tier 3).
     *
     * Additive union member — a caller that never sends `patch` sees the previous behaviour
     * unchanged. Operations apply IN ORDER, each against the previous one's output. `old_string`
     * must match exactly and (without `replace_all`) uniquely; an ambiguous anchor is a typed
     * rejection rather than a best-effort edit. `field` names a tool parameter, and the vocabulary
     * comes from `PATCH_TARGET_FIELDS` so the schema cannot drift from the applier.
     */
    patch: z
      .array(
        z.strictObject(
          {
            field: z.enum(PATCH_TARGET_FIELDS),
            old_string: z.string().min(1),
            new_string: z.string(),
            replace_all: z.boolean().optional(),
          },
          { error: refuseUndeclaredKey }
        )
      )
      .optional()
      .describe(describe('patch')),
    /**
     * What `action: 'preview'` would do — required with that action, and refused without it.
     *
     * Preview replaced the `dry_run` boolean (P2.2, owner ruling D-P2a). As a flag it was a
     * modifier on three actions, and the pre-dispatch confirmation guard reads `action`: previewing
     * a deletion therefore demanded `confirm: true`, so an operator had to confirm the deletion in
     * order to be shown what it would cost. As an action it is simply not a member of
     * `DESTRUCTIVE_ACTIONS`, which is a membership test rather than a polarity anyone can invert.
     *
     * Which pairs are previewable is PER RESOURCE TYPE and `PREVIEWABLE_ACTIONS_BY_TYPE` owns it:
     * every type previews `delete`, `rollback` and `copy`, and only prompt previews `update`. The
     * router refuses the rest by name rather than accepting a preview that would write.
     */
    preview_action: z.enum(PREVIEWABLE_ACTIONS).optional().describe(describe('preview_action')),
    /**
     * [Prompt] Update-only: CLEAR these fields, naming them as the tool parameters you would use
     * to set them. The missing "remove" verb (P2.1, owner ruling D1).
     *
     * The tool had two write intents and needed three. Supplying a value SETS it and omitting it
     * PRESERVES it — so for `system_message`, `tools`, and the six fields the writer carries
     * forward off disk, there was no way to say REMOVE at all. `system_message: ''` set an empty
     * body rather than dropping the key, and omission was already taken.
     *
     * Vocabulary is `UNSETTABLE_FIELDS`, so the schema cannot drift from the resolver. `name`,
     * `category`, `description` and `user_message_template` are refused BY NAME: they stay
     * settable, but a prompt missing one does not load, so clearing them is not offered.
     * A field both supplied and unset in the same call is refused rather than resolved in an
     * order the caller cannot see.
     */
    unset: z.array(z.string().min(1)).optional().describe(describe('unset')),
    /**
     * Read version history belonging to a DIFFERENT workspace.
     *
     * `state.db` is one file shared by every project on the machine, isolated by workspace id
     * alone — so another checkout's history is already present and merely filtered out. Valid on
     * `history` and `compare` only. `rollback` REJECTS it rather than ignoring it: a snapshot from
     * another workspace describes files that may not exist here, and silently scoping the
     * parameter back to local would leave the caller believing they had restored it.
     */
    source_workspace: z.string().min(1).optional().describe(describe('source_workspace')),
    /**
     * Which listed location a `create`, `update`, `delete` or `copy` acts on: a location word or the
     * absolute path of a listed folder. `chooseWriteLocation` (`resource-write-location.ts`) owns
     * which values resolve; the router refuses it on every other action.
     */
    location: z.string().min(1).optional().describe(describe('location')),
    /**
     * The location a `copy` reads from, named as `location` is; omitted, the location serving the
     * id. The router refuses it on every other action.
     */
    from_location: z.string().min(1).optional().describe(describe('from_location')),
    /** [Prompt] Chain steps definition for multi-step prompts. */
    chain_steps: z
      .array(ChainStepSchema.passthrough())
      .optional()
      .describe(describe('chain_steps')),
    /**
     * [Prompt] Step-level operation for chain updates. Omit it to replace the entire array —
     * which is what the removed `'replace'` member spelled as a second way of saying the same
     * thing (P2.4). `'update'` overlays `chain_step_data` onto the step at `chain_step_index`,
     * the per-step analogue of `argument_updates`.
     */
    chain_step_operation: z
      .enum(['add', 'remove', 'reorder', 'update'])
      .optional()
      .describe(describe('chain_step_operation')),
    /** [Prompt] Target index for add (insertion point), remove, or update (step to edit). */
    chain_step_index: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe(describe('chain_step_index')),
    /** [Prompt] Step definition for add (whole step) or update (fields to overlay). */
    chain_step_data: ChainStepSchema.passthrough().optional().describe(describe('chain_step_data')),
    /** [Prompt] New index order for reorder operation (permutation of [0..n-1]). */
    chain_step_order: z
      .array(z.number().int().nonnegative())
      .optional()
      .describe(describe('chain_step_order')),
    /**
     * [Prompt] Dependency edges between this chain's steps, addressed by minted node id.
     *
     * Same shape and same meaning `PromptYamlSchema.edges` carries (prompt-schema.ts) — ordering
     * constraints the loader linearizes into `chainSteps` order, never control flow — because the
     * value goes verbatim into `prompt.yaml`. Reusing `workflowEdgeSchema` rather than restating
     * `{from, to}` is what keeps a value accepted here from being rejected at load.
     *
     * The parameter exists because the validation already did (P4.65): a `chain_steps` rewrite
     * dropping a step an edge still names is refused and rolled back, and until this parameter
     * there was no way to correct the edge through the tool at all — the only remedy was a hand
     * edit of the YAML, which this project forbids. An update carrying both is validated as ONE
     * state by the post-write verification, which reads the file the write produced.
     */
    edges: z.array(workflowEdgeSchema).optional().describe(describe('edges')),
    /**
     * [Prompt] Run-level budget for a chain (P4.82).
     *
     * `workflowBudgetSchema` itself, not a restatement of it — so the `.max()` bound that makes a
     * declared cap NARROW-ONLY is the same bound the loader applies, enforced by the same
     * validator. A copy here would be a second place for the cap to drift from
     * `DEFAULT_WORKFLOW_CAPS`, which is the drift the Workflow IR path already pins a test against.
     * It is `.strict()`, so a misspelled budget key is refused at the boundary rather than dropped
     * into a declaration that then silently does nothing.
     */
    budget: workflowBudgetSchema.optional().describe(describe('budget')),
    /**
     * [Prompt] What this prompt's run touches, in the fixed `ArtifactKind` vocabulary (P4.82).
     *
     * `PromptArtifactsSchema` itself, for the same reason `budget` above is `workflowBudgetSchema`:
     * the value goes verbatim into `prompt.yaml`. Its `.strict()` is load-bearing — a misspelled
     * key here fails in the worst way, by leaving the artifact-scoped gate the author was aiming at
     * simply unattached with nothing said. The cross-field rule (`fromArgument` must name a
     * declared argument) is not expressible at this boundary, because an update need not carry
     * `arguments`; the post-write verification reads the produced FILE and refuses there.
     */
    artifacts: PromptArtifactsSchema.optional().describe(describe('artifacts')),
    /** [Prompt] Script tools to create with the prompt — see `scriptToolDefinitionSchema`. */
    tools: z.array(scriptToolDefinitionSchema).optional().describe(describe('tools')),
    /**
     * [Prompt] Update-only: how a `tools` change relates to the current binding (P2.3).
     *
     * Omit it and a supplied `tools` array REPLACES the binding — a narrowed array therefore
     * unbinds the dropped ids and leaves their `tools/{id}/` files on disk, which is the
     * non-destructive default. `'add'` unions instead of replacing. `'remove'` names ids in
     * `tool_ids` and DELETES their directories, so it requires `confirm: true`: it is the only
     * `update` that destroys a file the caller did not send a replacement for.
     */
    tool_operation: z.enum(['add', 'remove']).optional().describe(describe('tool_operation')),
    /** [Prompt] Tool ids to unbind and delete. Required by `tool_operation: 'remove'`. */
    tool_ids: z.array(z.string().min(1)).optional().describe(describe('tool_ids')),
    /** [Prompt] Gate configuration: include, exclude, framework_gates. */
    gate_configuration: z
      .record(z.string(), z.unknown())
      .optional()
      .describe(describe('gate_configuration')),
    // ── Prompt parameters the writer preserves rather than builds (OQ-P7-8) ─────
    //
    // Tier 1 made these five SURVIVE an update by reading them off the on-disk `prompt.yaml`
    // (`PRESERVED_PROMPT_YAML_KEYS`), which left them authorable only by hand — a state the
    // project's MCP-tooling-only constraint forbids (P7-F7). Owner ruling 2026-08-13: all five
    // become settable. Additive union members, non-breaking per the Public API Contract.
    //
    // Every shape here mirrors `PromptYamlSchema` (prompt-schema.ts:465-487) exactly — same
    // optionality, same enum members — because the value goes straight into the YAML the loader
    // reads back. A wider shape tool-side would be accepted at the call and rejected at load.
    //
    // Parameter names are the snake_case form of the YAML keys, matching the 70/70 snake_case
    // convention across every tool contract; `UPDATE_FIELDS` owns the one mapping, exactly as it
    // already does for `gate_configuration` → `gateConfiguration`.
    /**
     * [Prompt] Prompt-level injection control. Resolved between step and chain config: a prompt's
     * declaration about itself outranks the chain or category it runs inside. Omitting this leaves
     * whatever the file declares untouched.
     */
    injection: PromptInjectionConfigSchema.optional().describe(describe('injection')),
    /**
     * [Prompt | Category] Whether prompts register as native MCP prompts.
     *
     * ON `resource_type: 'prompt'` — FREEZE HAZARD: this value is resolved through
     * prompt → category → global → default `true`, and setting it writes an explicit
     * prompt-level value that outranks all three PERMANENTLY — the prompt stops following any
     * later change to the category or global default. Omit it unless this prompt specifically
     * needs to differ from its category.
     *
     * ON `resource_type: 'category'` (P4.7) — no freeze hazard, because this IS the category
     * level: it writes `registerWithMcp` into `category.yaml`, which every prompt in the
     * category inherits unless it declares its own. `loader.ts` has read that key since long
     * before anything could write it.
     */
    register_with_mcp: z.boolean().optional().describe(describe('register_with_mcp')),
    /**
     * [Prompt | Category] Native MCP prompt behaviour: 'expand' (plain template text) or
     * 'launch' (route through prompt_engine).
     *
     * ON `resource_type: 'prompt'` — FREEZE HAZARD: resolved through prompt → category →
     * default `'expand'`; an explicit value outranks both PERMANENTLY and the prompt stops
     * following any later change to the category default. Omit it unless this prompt
     * specifically needs to differ from its category.
     *
     * ON `resource_type: 'category'` (P4.7) — writes `mcpPromptMode` into `category.yaml`, the
     * default every prompt in the category inherits.
     */
    mcp_prompt_mode: z.enum(['expand', 'launch']).optional().describe(describe('mcp_prompt_mode')),
    /** [Prompt] Client-agnostic capability hint for `==>` delegated steps. */
    subagent_model: z
      .enum(['heavy', 'standard', 'fast'])
      .optional()
      .describe(describe('subagent_model')),
    /** [Prompt] Default host agent for this prompt's `==>` delegated steps (a step may override). */
    agent_type: z.string().min(1).optional().describe(describe('agent_type')),

    /** [Prompt] Hint for execution type on creation. */
    /** [Prompt] List filter query. */
    filter: z.string().optional().describe(describe('filter')),
    /** [Prompt] Detail level for list/inspect. */
    detail: z.enum(['summary', 'full']).optional().describe(describe('detail')),
    /** [Prompt] Search query for filtering (list action). */
    search_query: z.string().optional().describe(describe('search_query')),

    // ── Gate parameters ──────────────────────────────────────────────────
    /**
     * [Gate] Gate type: validation (pass/fail) or guidance (advisory). Writes the gate.yaml
     * key `type`.
     *
     * Named `type` since P4.10. It was published as `gate_type` until then, which took the name
     * of a DIFFERENT gate.yaml key and left that one unauthorable — every tool parameter is the
     * snake_case spelling of the gate.yaml key it writes, and these two were the only pair where
     * that was false.
     */
    type: z.enum(['validation', 'guidance']).optional().describe(describe('type')),
    /**
     * [Gate] Gate classification, writing the gate.yaml key `gate_type`. `framework` is the
     * load-bearing value: `gate-loader.ts` filters those gates out when framework gates are
     * disabled, and `isGateActiveForContext` requires BOTH category and framework to match for
     * them. Absent, the loader defaults to `custom`.
     */
    gate_type: z
      .enum(['framework', 'category', 'custom'])
      .optional()
      .describe(describe('gate_type')),
    /**
     * [Gate] Free kebab-case tag naming what this gate reminds about (e.g. `code-quality`).
     * An installation's `gates.harnessCovers` (config.jsonc, or config.json) suppresses
     * reminders whose subject it lists; checks (`shell_verify`/`script_tool`) are never
     * suppressed.
     */
    subject: z
      .string()
      .regex(
        /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
        'subject must be kebab-case: lowercase letters, digits, and hyphens only, e.g. "code-quality"'
      )
      .optional()
      .describe(describe('subject')),
    /**
     * [Gate] Severity for prioritization. Omitting it leaves an existing gate's value
     * untouched; a new gate takes the loader default `medium`.
     */
    severity: z
      .enum(['critical', 'high', 'medium', 'low'])
      .optional()
      .describe(describe('severity')),
    /**
     * [Gate] What a FAIL does: `blocking` holds the chain step, `advisory` advances and names the
     * failure, `informational` advances silently. Absent, the gate holds. A FAIL naming gates in
     * `per_gate` is decided by those gates, otherwise by the strictest gate on the step
     * (`resolveEnforcementMode`).
     */
    enforcement_mode: z
      .enum(['blocking', 'advisory', 'informational'])
      .optional()
      .describe(describe('enforcement_mode')),
    /**
     * [Gate] Withhold the step output when this gate is marked FAIL, returning the gate review
     * in its place. Same preservation class as `severity`/`enforcement_mode`: omitted on update
     * the existing value is carried forward, and an explicit `false` clears it.
     */
    block_response_on_fail: z.boolean().optional().describe(describe('block_response_on_fail')),
    /**
     * [Gate] Who reviews this gate — see `gateEvaluationSchema` above. Written to `gate.yaml`
     * whole: a supplied block replaces the existing one, an omitted one is carried forward.
     */
    evaluation: gateEvaluationSchema.optional().describe(describe('evaluation')),
    /** [Gate] Opaque evaluation-suite association; never resolved as a path or archive. */
    calibration_suite_id: z
      .string()
      .refine(
        (value) => value.trim() !== '',
        'calibration_suite_id must be a nonempty opaque identifier'
      )
      .optional()
      .describe(describe('calibration_suite_id')),
    /** [Gate] Gate guidance content. */
    guidance: z.string().optional().describe(describe('guidance')),
    /** [Gate] Structured pass criteria definitions — see `gatePassCriteriaSchema` above. */
    pass_criteria: z
      .array(z.discriminatedUnion('type', [gatePassCriteriaSchema, SemanticCriterionSchema]))
      .optional()
      .describe(describe('pass_criteria')),
    /** [Gate] Activation rules — see `gateActivationSchema`. */
    activation: gateActivationSchema.optional().describe(describe('activation')),
    /** [Gate] Retry configuration — see `gateRetryConfigSchema`. */
    retry_config: gateRetryConfigSchema.optional().describe(describe('retry_config')),

    // ── Framework parameters ─────────────────────────────────────────────
    /** [Framework] Framework type identifier (e.g. 'CAGEERF', 'ReACT'). */
    framework: z.string().optional().describe(describe('framework')),
    /** [Framework] System prompt guidance injected when active. */
    system_prompt_guidance: z.string().optional().describe(describe('system_prompt_guidance')),
    /** [Framework] Phase definitions → `phases.yaml`. */
    phases: z.array(frameworkPhaseSchema).optional().describe(describe('phases')),
    /** [Framework] Gate configuration: include, exclude arrays. */
    gates: frameworkGateFilterSchema.optional().describe(describe('gates')),
    /** [Framework] Tool description overlays when active, keyed by tool name. */
    tool_descriptions: z
      .record(z.string(), toolDescriptionOverlaySchema)
      .optional()
      .describe(describe('tool_descriptions')),
    /** [Framework] Whether the framework is enabled. */
    enabled: z.boolean().optional().describe(describe('enabled')),

    // ── Framework advanced parameters (P4.1 / P4.5) ──────────────────────
    // Settable before they were declared; see the element-shape block above for why.
    // Six land in `framework.yaml`, five in `phases.yaml` — noted per field, because a
    // caller reasoning about a partial write needs to know which file a value reaches.
    /**
     * [Framework] Quality gates specific to this framework → `framework.yaml`.
     *
     * REQUIRED to create a framework: `FrameworkDraftValidator` refuses a draft without it,
     * and element shape is checked at the same time, so `[{id, description}]` is rejected for
     * missing `name` rather than written and rolled back at load.
     */
    framework_gates: z.array(frameworkGateSchema).optional().describe(describe('framework_gates')),
    /** [Framework] Prompt-enhancement suggestions surfaced when active → `framework.yaml`. */
    template_suggestions: z
      .array(templateSuggestionSchema)
      .optional()
      .describe(describe('template_suggestions')),
    /**
     * [Framework] Section structure this framework expects of a prompt → `framework.yaml`
     * (as `frameworkElements`). Read by `generic-framework-guide.ts` to build creation guidance.
     */
    framework_elements: z
      .strictObject(
        {
          requiredSections: z.array(z.string()),
          optionalSections: z.array(z.string()).optional(),
          sectionDescriptions: z.record(z.string(), z.string()),
        },
        { error: refuseUndeclaredKey }
      )
      .optional()
      .describe(describe('framework_elements')),
    /**
     * [Framework] Arguments this framework suggests a prompt declare → `framework.yaml`
     * (as `argumentSuggestions`).
     */
    argument_suggestions: z
      .array(
        z.strictObject(
          {
            name: z.string().min(1),
            type: z.enum(['string', 'array', 'object', 'boolean', 'number']),
            description: z.string(),
            frameworkReason: z.string().optional(),
            examples: z.array(z.string()).optional(),
          },
          { error: refuseUndeclaredKey }
        )
      )
      .optional()
      .describe(describe('argument_suggestions')),
    /** [Framework] Judge-prompt body, written to the file `judgePromptFile` names. */
    judge_prompt: z.string().optional().describe(describe('judge_prompt')),
    /** [Framework] Ordered template-processing steps → `phases.yaml`. */
    processing_steps: z
      .array(processingStepSchema)
      .optional()
      .describe(describe('processing_steps')),
    /** [Framework] Execution steps with dependencies → `phases.yaml`. */
    execution_steps: z.array(executionStepSchema).optional().describe(describe('execution_steps')),
    /** [Framework] Per-execution-type step overlays → `phases.yaml`. */
    execution_type_enhancements: executionTypeEnhancementsSchema
      .optional()
      .describe(describe('execution_type_enhancements')),
    /** [Framework] System/user prompt additions and contextual hints → `phases.yaml`. */
    template_enhancements: z
      .strictObject(
        {
          systemPromptAdditions: z.array(z.string()).optional(),
          userPromptModifications: z.array(z.string()).optional(),
          contextualHints: z.array(z.string()).optional(),
        },
        { error: refuseUndeclaredKey }
      )
      .optional()
      .describe(describe('template_enhancements')),
    /** [Framework] Pre/post/validation hooks around execution → `phases.yaml`. */
    execution_flow: z
      .strictObject(
        {
          preProcessingSteps: z.array(z.string()).optional(),
          postProcessingSteps: z.array(z.string()).optional(),
          validationSteps: z.array(z.string()).optional(),
        },
        { error: refuseUndeclaredKey }
      )
      .optional()
      .describe(describe('execution_flow')),
    /** [Framework] Per-phase keywords and patterns for compliance scoring → `phases.yaml`. */
    quality_indicators: z
      .record(z.string(), qualityIndicatorSchema)
      .optional()
      .describe(describe('quality_indicators')),

    // ── Versioning parameters ────────────────────────────────────────────
    /** [Versioning] Target version number for rollback action. */
    version: z.number().optional().describe(describe('version')),
    /** [Versioning] Starting version number for compare action. */
    from_version: z.number().optional().describe(describe('from_version')),
    /** [Versioning] Ending version number for compare action. */
    to_version: z.number().optional().describe(describe('to_version')),
    /** [Versioning] Max versions to return in history. */
    limit: z.number().optional().describe(describe('limit')),
    /** [Versioning] Skip auto-versioning on update. */
    skip_version: z.boolean().optional().describe(describe('skip_version')),
    /** [Prompt update] Refuse a stale write unless the current version matches. */
    expected_version: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe(describe('expected_version')),
  })
  .passthrough();

/**
 * The declared keys of an object type, without the `[key: string]: unknown` index signature that
 * `z.infer` adds for a `.passthrough()` object. Kept, that signature turns every `Omit<…>` over the
 * type into `{ [key: string]: unknown }` and every declared field it omits into a guess.
 */
type DeclaredFields<T> = {
  [K in keyof T as string extends K ? never : number extends K ? never : K]: T[K];
};

/**
 * A parsed `resource_manager` call: the type the router, its handlers and processors receive.
 *
 * Both entry points parse before the router sees a call (the MCP SDK for a registered call,
 * `getResourceManagerHandler` for the in-process and HTTP callers), so this is the only shape
 * that reaches it. The undeclared keys `.passthrough()` lets through are refused by name before
 * dispatch (`describeParameterRefusal`), so no reader is meant to see one.
 */
export type ResourceManagerInput = DeclaredFields<z.infer<typeof resourceManagerInputSchema>>;

/** A `resource_manager` call as a caller sends it, before the schema parses it. */
export type UnparsedResourceManagerInput = z.input<typeof resourceManagerInputSchema>;
