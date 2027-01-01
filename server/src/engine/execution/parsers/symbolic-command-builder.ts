// @lifecycle canonical - Builds ParsedCommand structures from symbolic operator parse results.

import {
  getExplicitArgumentKeys,
  hasRequestArguments,
  mergeRequestArguments,
} from './argument-parser.js';
import { ArgumentSchemaValidator } from './argument-schema.js';
import { projectChainPromptSteps } from './chain-step-projection.js';
import { namedGateBindingKey } from './symbolic-operator-parser.js';
import { declaredNodesOf } from './workflow-command-builder.js';
import { workflowPromptInfoLookup } from '../workflow-prompt-lookup.js';

import type { Logger } from '#infra/logging/index.js';
import type {
  WorkflowEdge,
  WorkflowIR,
  WorkflowNode,
  WorkflowRejection,
} from '#modules/workflow-ir/types.js';
import type { ArgumentContext, ArgumentParser, RequestArgumentLayers } from './argument-parser.js';
import type { ShellVerifyGate } from '../../gates/shell/types.js';
import type { NamedInlineGate } from '../context/context-types.js';
import type { ParsedCommand } from '../context/index.js';
import type { ConvertedPrompt } from '../types.js';
import type { SymbolicCommandParseResult } from './types/operator-types.js';
import type { WorkflowCommandResult, WorkflowIrPort } from './workflow-command-builder.js';

import { PromptError } from '#shared/utils/index.js';
import { mintSequentialIds } from '#shared/utils/node-order.js';

/** No cap binds the IR a non-IR command declares: its size is the prompt's, not a submission's. */
const UNBOUNDED_CAPS: NonNullable<Parameters<WorkflowIrPort['validate']>[1]['caps']> = {
  maxNodes: Infinity,
  maxFanOut: Infinity,
  maxInsertions: Infinity,
};

type ParsedArgumentsResult = {
  supplied?: readonly string[] | undefined;
  processedArgs: Record<string, any>;
  resolvedPlaceholders: Record<string, any>;
};

/**
 * Named gate collected from gate operators (:: syntax).
 */
export interface CollectedNamedGate {
  gateId: string;
  criteria: string[];
  shellVerify?: ShellVerifyGate;
  /** On a shell check: the 0-based arrow segment it was typed on. */
  segment?: number;
}

/**
 * Result of collecting gate criteria from symbolic operators.
 */
export interface CollectedGateCriteria {
  anonymousCriteria: string[];
  namedGates: CollectedNamedGate[];
}

/**
 * The text a segment's explicit argument keys are read from: the sanitized argument input when it
 * says anything, else the segment's raw args — the same preference `resolveArgumentPayload` takes.
 */
function segmentArgumentText(input: string | undefined, rawArgs: string | undefined): string {
  return input !== undefined && input.trim() !== '' ? input : (rawArgs ?? '');
}

/** The first segment's arguments, as every later segment of the typed line reads them. */
interface RunArguments {
  readonly all: Readonly<Record<string, unknown>>;
  /** Those the author typed, as opposed to the first prompt's defaults and blanks. */
  readonly typed: Readonly<Record<string, unknown>>;
}

function runArgumentsOf(
  args: Readonly<Record<string, unknown>>,
  segmentText: string,
  firstDefaults: Readonly<Record<string, unknown>>
): RunArguments {
  const named = new Set(getExplicitArgumentKeys(segmentText));
  const typed = Object.entries(args).filter(
    ([name, value]) =>
      named.has(name) || (value !== '' && value !== undefined && value !== firstDefaults[name])
  );
  return { all: args, typed: Object.fromEntries(typed) };
}

/** A run value as `name` takes it: a number or a yes/no is written out for a text argument. */
function asDeclaredKind(prompt: ConvertedPrompt, name: string, value: unknown): unknown {
  const declared = prompt.arguments.find((argument) => argument.name === name);
  if (declared === undefined || (declared.type ?? 'string') !== 'string') return value;
  return typeof value === 'number' || typeof value === 'boolean' ? String(value) : value;
}

/** Whether the later prompt's own rule for `name` accepts a value taken from the run. */
function acceptsRunValue(prompt: ConvertedPrompt, name: string, value: unknown): boolean {
  const { issues } = new ArgumentSchemaValidator().validate(prompt, { [name]: value });
  return issues.every((issue) => issue.argument !== name);
}

/**
 * A later segment's arguments, with the ones it did not name taken from the run's: a value typed at
 * the start of the line beats this prompt's default, and anything the run holds fills a blank. A
 * value the segment names, blank included, stays, and so does one the prompt's rule would refuse.
 */
function fillFromRunArguments(
  stepArgs: Record<string, unknown>,
  segmentText: string,
  run: RunArguments | undefined,
  prompt: ConvertedPrompt
): Record<string, unknown> {
  if (run === undefined) return stepArgs;
  const named = new Set(getExplicitArgumentKeys(segmentText));
  // Every declared argument, not only the parsed ones: a blank the prompt's rule refuses is
  // already gone from `stepArgs`, and the run's value still has to reach it.
  const names = new Set([
    ...Object.keys(stepArgs),
    ...prompt.arguments.map((argument) => argument.name),
  ]);
  const filled = { ...stepArgs };
  for (const name of names) {
    if (name === 'input' || named.has(name)) continue;
    const value = stepArgs[name];
    const blank = value === '' || value === undefined;
    const offered = name in run.typed ? run.typed[name] : blank ? run.all[name] : undefined;
    if (offered === undefined) continue;
    const taken = asDeclaredKind(prompt, name, offered);
    if (acceptsRunValue(prompt, name, taken)) filled[name] = taken;
  }
  return filled;
}

/**
 * Prompt lookup function — provided by the stage from its promptsProvider.
 */
export type PromptLookup = (idOrName: string) => ConvertedPrompt | undefined;

/**
 * The prompt-level `subagentModel` / `agentType` an arrow-chain node inherits from its prompt
 * (OQ-A2b). None for a chain prompt: `compileWorkflowIR` expands its node into the prompt's steps
 * (R40), and the projection applies each STEP prompt's fallback, as a bare `>>chain` does.
 */
function promptLevelDelegationFallback(
  prompt: ConvertedPrompt
): Pick<WorkflowNode, 'subagentModel' | 'agentType'> {
  if ((prompt.chainSteps?.length ?? 0) > 0) return {};
  return {
    ...(prompt.subagentModel !== undefined ? { subagentModel: prompt.subagentModel } : {}),
    ...(prompt.agentType !== undefined ? { agentType: prompt.agentType } : {}),
  };
}

/**
 * R37 (P6.78): a command-level `::` gate on a chain prompt binds EVERY projected step.
 *
 * Chain enhancement reads a step's `inlineGateIds` only, so a criterion left at command level
 * registered an execution-scope gate no step reviewed. The anonymous and canonical criteria join
 * each step's `inlineGateCriteria` (stage 05 creates one step gate per step, as it does for an
 * arrow-chain segment's tokens) and leave the command level, as `stepsCarryInlineGates` clears it
 * on the arrow-chain path. A named non-shell gate stays on `namedInlineGates`, which stage 05
 * registers under its own id BEFORE it reads step criteria, so its id on a step resolves to that
 * one gate. A shell verification is not folded into criteria: `withCheckedSteps` binds it.
 */
function foldCommandGatesOntoSteps(
  parsedCommand: ParsedCommand,
  anonymousCriteria: readonly string[],
  namedGates: readonly CollectedNamedGate[]
): void {
  const occurrences = new Map<string, number>();
  const folded = [
    ...anonymousCriteria,
    ...namedGates
      .filter((gate) => gate.shellVerify === undefined)
      .map((gate) => {
        // A name declared twice is two gates (P6.110): each binds under its own key.
        const occurrence = (occurrences.get(gate.gateId) ?? 0) + 1;
        occurrences.set(gate.gateId, occurrence);
        return namedGateBindingKey(gate.gateId, occurrence);
      }),
  ];
  if (folded.length === 0 || parsedCommand.steps === undefined) return;
  parsedCommand.steps = parsedCommand.steps.map((step) => ({
    ...step,
    inlineGateCriteria: Array.from(new Set([...(step.inlineGateCriteria ?? []), ...folded])),
  }));
  delete parsedCommand.inlineGateCriteria;
}

/**
 * The command's named gates, each shell check carrying the steps it grades: the ones it was typed
 * on, as every other `::` gate binds. `stepsOfSegment` answers for one arrow segment, which is
 * several steps when the segment names a chain prompt.
 */
function withCheckedSteps(
  namedGates: readonly CollectedNamedGate[],
  stepsOfSegment: (segment: number) => readonly string[]
): NamedInlineGate[] {
  return namedGates.map(({ segment, ...gate }) =>
    segment === undefined ? gate : { ...gate, nodeIds: [...stepsOfSegment(segment)] }
  );
}

/**
 * Builds structured ParsedCommand from symbolic operator parse results.
 *
 * Handles single-prompt and chain-based symbolic commands, resolving
 * arguments, collecting gate criteria, and linking converted prompts.
 *
 * Extracted from CommandParsingStage.
 */
export class SymbolicCommandBuilder {
  constructor(
    private readonly argumentParser: ArgumentParser,
    private readonly logger: Logger,
    /**
     * The `modules/workflow-ir/` surface, injected by the composition root for the reason
     * `WorkflowIrPort` states. The arrow-chain source validates through it as the workflow
     * source does (P6.105): its nodes are minted by the parser, but a segment naming a chain
     * prompt still expands, so the node cap and the gate retargets are facts of the EXPANDED IR.
     */
    private readonly workflowIr: WorkflowIrPort
  ) {}

  /**
   * Build a ParsedCommand from a symbolic parse result.
   * Dispatches to single-prompt or chain builder based on operator presence.
   *
   * The same result shape the workflow source returns: an arrow-chain the validator refuses is a
   * client error the caller renders before any store is touched, and an unregistered prompt
   * still throws `PromptError`.
   *
   * `requestArguments` (the request's `inputs`) are merged here, onto the
   * arguments of the command's FIRST prompt, before anything is derived from them — a chain
   * prompt's steps, the IR the validator checks, the run-level `promptArgs` — and the merged map
   * is validated once. Merged afterwards, as the stage once did, the values landed on a copy
   * (`compileWorkflowIR` clones step 1's args into `promptArgs`) while the step the run renders
   * kept the map the command string alone produced. A later segment is a different prompt with
   * its own declared arguments and takes none of them: it reads what the first step produced.
   */
  async buildSymbolicCommand(
    parseResult: SymbolicCommandParseResult,
    findPrompt: PromptLookup,
    requestGates: NonNullable<WorkflowIR['gates']> = [],
    requestArguments?: RequestArgumentLayers
  ): Promise<WorkflowCommandResult> {
    const hasChainOperator = this.hasChainOperator(parseResult);
    if (!hasChainOperator) {
      const parsedCommand = await this.buildSingleSymbolicPrompt(
        parseResult,
        findPrompt,
        requestArguments
      );
      const rejections = this.requestGateTargetRejections(parsedCommand, requestGates);
      return rejections.length > 0
        ? { ok: false, rejections }
        : { ok: true, parsedCommand, retargetRequestedGates: (gates) => [...gates] };
    }
    return this.buildSymbolicChain(parseResult, findPrompt, requestGates, requestArguments);
  }

  /**
   * P6.124: a request gate's `target_step_id` checked against the node ids a command that builds
   * no Workflow IR declares (a direct `>>prompt`, a single symbolic command) — one node per parsed
   * step, or `n1` for a single prompt, the id the symbolic parser mints for its one step. The
   * check is the validator's own `gate-target-missing`, reached through the port because `engine/`
   * may not value-import it; unbounded caps and a lookup that resolves every prompt leave the
   * gate targets the only thing this IR can fail on.
   */
  requestGateTargetRejections(
    parsedCommand: ParsedCommand,
    requestGates: NonNullable<WorkflowIR['gates']>,
    addedNodeIds: readonly string[] = []
  ): readonly WorkflowRejection[] {
    if (requestGates.length === 0) return [];
    const steps = parsedCommand.steps ?? [];
    // R58: a run a chain-prompt node expanded is addressed by the ids it DECLARED, as its start
    // call was — its steps carry expanded ids.
    const declared = parsedCommand.declaredNodes?.ids;
    const nodes: WorkflowNode[] =
      declared !== undefined
        ? declared.map((id) => ({ id, promptId: parsedCommand.promptId }))
        : steps.length > 0
          ? steps.map((step) => ({ id: step.nodeId ?? '', promptId: step.promptId }))
          : mintSequentialIds(1).map((id) => ({ id, promptId: parsedCommand.promptId }));
    const added = addedNodeIds.map((id) => ({ id, promptId: parsedCommand.promptId }));
    const validation = this.workflowIr.validate(
      { version: 1, nodes: [...nodes, ...added], gates: requestGates },
      { lookupPrompt: () => ({ requiredArguments: [] }), caps: UNBOUNDED_CAPS }
    );
    return validation.ok ? [] : validation.rejections;
  }

  /**
   * R58: the retarget a resumed run's start call applied to its request gates — a gate naming a
   * node that expanded into a chain prompt's steps points at the node's last step — read from the
   * map the blueprint carries (`declaredNodes`). Identity for a run nothing expanded.
   */
  declaredNodeRetarget(parsedCommand: ParsedCommand): <Gate>(gates: readonly Gate[]) => Gate[] {
    const lastStepOf = parsedCommand.declaredNodes?.lastStepOf ?? {};
    return (gates) => this.workflowIr.retargetGates(gates, lastStepOf);
  }

  /**
   * Separates gate operators into named and anonymous criteria.
   * Named gates (with gateId) are returned separately for explicit ID registration.
   * Anonymous criteria are merged together for backward-compatible temp gate creation.
   * Shell verification gates (with shellVerify) are included for Ralph Wiggum loops.
   */
  collectGateCriteria(parseResult: SymbolicCommandParseResult): CollectedGateCriteria {
    const operators = parseResult.operators?.operators;
    if (!Array.isArray(operators)) {
      return { anonymousCriteria: [], namedGates: [] };
    }

    const anonymousCriteria: string[] = [];
    const namedGates: CollectedNamedGate[] = [];

    for (const op of operators) {
      if (op.type !== 'gate') continue;
      const gate = op;

      this.logger.debug('[collectGateCriteria] Processing gate operator:', {
        gateId: gate.gateId,
        hasShellVerify: Boolean(gate.shellVerify),
        shellVerify: gate.shellVerify,
        criteria: gate.criteria,
        parsedCriteria: gate.parsedCriteria,
      });

      const criteria =
        Array.isArray(gate.parsedCriteria) && gate.parsedCriteria.length
          ? gate.parsedCriteria
          : [gate.criteria];

      const cleanedCriteria = criteria
        .map((item) => item?.trim())
        .filter((item): item is string => Boolean(item));

      if (gate.gateId) {
        const namedGate: CollectedNamedGate = { gateId: gate.gateId, criteria: cleanedCriteria };

        if (gate.shellVerify) {
          namedGate.shellVerify = gate.shellVerify;
          namedGate.segment = gate.segment ?? 0;
        }

        this.logger.debug('[collectGateCriteria] Created namedGate:', {
          gateId: namedGate.gateId,
          hasShellVerify: Boolean(namedGate.shellVerify),
          shellVerifyCommand: namedGate.shellVerify?.command,
          shellVerifyTimeout: namedGate.shellVerify?.timeout,
          criteria: namedGate.criteria,
        });

        namedGates.push(namedGate);
      } else {
        // A blank anonymous criterion (`:: "   "`) is kept as written: filtered here, the command
        // ran with no gate and no warning. Stage 05 refuses it as `gate-criteria-invalid`, quoting
        // it. A named gate's blank text is still filtered: stage 05 refuses the empty list it
        // leaves as "carries no criterion".
        anonymousCriteria.push(
          ...criteria.map((item) => (item.trim().length > 0 ? item.trim() : item))
        );
      }
    }

    return {
      anonymousCriteria: Array.from(new Set(anonymousCriteria)),
      namedGates,
    };
  }

  private async buildSingleSymbolicPrompt(
    parseResult: SymbolicCommandParseResult,
    findPrompt: PromptLookup,
    requestArguments?: RequestArgumentLayers
  ): Promise<ParsedCommand> {
    const baseStep = parseResult.executionPlan.steps[0];
    if (!baseStep?.promptId) {
      throw new PromptError('Symbolic command requires a valid prompt identifier.');
    }

    const convertedPrompt = findPrompt(baseStep.promptId);
    if (!convertedPrompt) {
      throw new PromptError(`Converted prompt data not found for: ${baseStep.promptId}`);
    }

    const argumentInput = this.getStepArgumentInput(parseResult.executionPlan, 0);
    const context = this.createArgumentContext(requestArguments);
    const fallbackArgs =
      baseStep.args && baseStep.args.trim().length > 0
        ? await this.parseArgumentsSafely(baseStep.args, convertedPrompt, context)
        : undefined;

    const resolvedArgs = await this.resolveArgumentPayload(
      convertedPrompt,
      argumentInput,
      baseStep.inlineGateCriteria,
      fallbackArgs?.processedArgs,
      context
    );
    const promptArgs = this.applyRequestArguments(
      convertedPrompt,
      resolvedArgs.processedArgs,
      segmentArgumentText(argumentInput, baseStep.args),
      requestArguments
    );

    const { anonymousCriteria, namedGates } = this.collectGateCriteria(parseResult);

    const inlineCriteria =
      resolvedArgs.inlineCriteria.length > 0 ? resolvedArgs.inlineCriteria : anonymousCriteria;

    const parsedCommand: ParsedCommand = {
      ...parseResult,
      convertedPrompt,
      promptArgs,
      inlineGateCriteria: inlineCriteria,
    };

    // A chain prompt named with an operator (`>>chain :: verify:"…"`, `>>chain :: "criterion"`)
    // runs its declared steps, projected exactly as a bare `>>chain` is (P6.74).
    const projection = projectChainPromptSteps(convertedPrompt, promptArgs, findPrompt);
    if (projection !== undefined) {
      Object.assign(parsedCommand, projection);
      foldCommandGatesOntoSteps(parsedCommand, inlineCriteria, namedGates);
    }

    if (namedGates.length > 0) {
      const nodeIds =
        parsedCommand.steps?.flatMap((step) => step.nodeId ?? []) ?? mintSequentialIds(1);
      parsedCommand.namedInlineGates = withCheckedSteps(namedGates, () => nodeIds);
    }
    if (parseResult.executionPlan.styleSelection !== undefined) {
      parsedCommand.styleSelection = parseResult.executionPlan.styleSelection;
    }

    return parsedCommand;
  }

  /**
   * A `-->` command → Workflow IR nodes → `compileWorkflowIR` (row A.2).
   *
   * The string path no longer builds `ChainStepPrompt[]` itself. It builds the same IR a client
   * could have submitted — frozen `n1..nN` ids straight off the parser, linear edges, per-step
   * resolved args, `==>` on `delegated`, per-step `::` tokens on `inlineGateCriteria` — and hands
   * it to the one compiler YAML (through A.1's derivation) and a submitted IR already reach. One
   * projection rule, three inputs; before this there were two copies of it and nothing failed
   * when they diverged.
   *
   * WHAT STAYS HERE AND WHY. Two things happen before compilation rather than inside it, and both
   * are deliberate:
   *
   *   - ARGUMENT RESOLUTION. A symbolic step's args are a fragment of a command STRING, routinely
   *     partial, and `resolveArgumentPayload` runs them through the full `ArgumentParser` ladder
   *     plus the prompt's declared defaults. An IR node's `args` is a declared object the
   *     validator has already checked, which is why `compileNode` does not re-derive defaults.
   *     Resolving first and putting the RESULT on the node keeps both true.
   *   - THE PROMPT-LEVEL `subagentModel` / `agentType` FALLBACK. It has always been read off the
   *     resolved prompt on this path and has never existed on the IR path. Unifying the two was
   *     priced and KILLED (OQ-A2b): an IR run would gain a fallback it never had. So it is applied
   *     here, onto the node, and `compileNode` still copies no prompt defaults.
   *
   * `findPrompt` is still resolved BEFORE compiling, and still throws `PromptError` for a step
   * whose prompt is unregistered. `compileWorkflowIR` would throw `WorkflowCompileError` for the
   * same miss, but that error means "an unvalidated IR reached the compiler" — a server fault —
   * and a mistyped prompt id in a user's `-->` command is not one.
   */
  private async buildSymbolicChain(
    parseResult: SymbolicCommandParseResult,
    findPrompt: PromptLookup,
    requestGates: NonNullable<WorkflowIR['gates']>,
    requestArguments?: RequestArgumentLayers
  ): Promise<WorkflowCommandResult> {
    const nodes: WorkflowNode[] = [];
    const order: string[] = [];
    const promptsById = new Map<string, ConvertedPrompt>();

    const argumentInputs = parseResult.executionPlan.argumentInputs ?? [];

    const { anonymousCriteria: globalGateCriteria, namedGates } =
      this.collectGateCriteria(parseResult);

    // S9: when the parser attributed inline gate criteria to specific steps, every anonymous
    // token lived inside some segment — seeding the command-level inlineGateCriteria from the
    // whole-command anonymousCriteria as well would double-register the same criteria as an
    // orphan execution-scope gate no step reviews. Named gates keep their global handling.
    const stepsCarryInlineGates = parseResult.executionPlan.steps.some(
      (step) => (step.inlineGateCriteria?.length ?? 0) > 0
    );

    let run: RunArguments | undefined;
    for (const [index, step] of parseResult.executionPlan.steps.entries()) {
      if (!step.promptId) {
        continue;
      }
      const { node, prompt } = await this.toChainNode(
        { ...step, promptId: step.promptId },
        argumentInputs[index],
        findPrompt,
        nodes.length,
        // The first segment only: see `buildSymbolicCommand`.
        nodes.length === 0 ? requestArguments : undefined,
        run
      );
      run ??= runArgumentsOf(
        node.args ?? {},
        segmentArgumentText(argumentInputs[index], step.args),
        this.collectArgumentDefaults(prompt)
      );
      promptsById.set(prompt.id, prompt);
      order.push(node.id);
      nodes.push(node);
    }

    // Linear by construction — a `-->` command declares a sequence, not a dependency graph. The
    // edges are carried on the IR because they are part of the representation this command now
    // HAS; `compileWorkflowIR` consumes `order`, which for a hand-written linear IR is the same
    // list the linearizer would return.
    const edges: WorkflowEdge[] = order
      .slice(1)
      .map((to, index) => ({ from: order[index] as string, to }));

    // A memo over the prompts THIS call already resolved through `findPrompt` above — every
    // node's `promptId` is a `convertedPrompt.id` set in that same loop, so the map always hits
    // and the `??` arm is the shared lookup standing behind it.
    const lookupPrompt = (promptId: string): ConvertedPrompt | undefined =>
      promptsById.get(promptId) ?? findPrompt(promptId);
    const ir = { version: 1 as const, nodes, ...(edges.length > 0 ? { edges } : {}) };

    // P6.105: the same validator, expanding as the workflow source does, so a chain-prompt
    // segment counts its steps against the node cap and a request gate naming the segment's node
    // is retargeted to its last step. A later node's missing input arrives at render time.
    // P6.117: the request's gates ride on the IR the validator checks, so a `target_step_id` no
    // segment declares is refused `gate-target-missing` as on the workflow source. Validation
    // only: they stay request gates, registered from `requestedOverrides` at stage 11.
    const validated = requestGates.length > 0 ? { ...ir, gates: requestGates } : ir;
    const validation = this.workflowIr.validate(validated, {
      lookupPrompt: workflowPromptInfoLookup(lookupPrompt),
      expandWith: lookupPrompt,
    });
    if (!validation.ok) {
      return { ok: false, rejections: validation.rejections };
    }

    const compilation = this.workflowIr.compile(ir, order, { lookupPrompt });

    const parsedCommand: ParsedCommand = {
      ...parseResult,
      steps: compilation.steps,
      promptArgs: compilation.promptArgs,
      inlineGateCriteria:
        !stepsCarryInlineGates && globalGateCriteria.length > 0 ? globalGateCriteria : undefined,
    };

    if (namedGates.length > 0) {
      parsedCommand.namedInlineGates = withCheckedSteps(namedGates, (segment) => {
        const nodeId = nodes[segment]?.id;
        return nodeId === undefined ? [] : (validation.expanded?.stepsOf[nodeId] ?? [nodeId]);
      });
    }
    if (parseResult.executionPlan.styleSelection !== undefined) {
      parsedCommand.styleSelection = parseResult.executionPlan.styleSelection;
    }

    const declaredNodes = declaredNodesOf(validation.order, validation.expanded);
    if (declaredNodes !== undefined) {
      parsedCommand.declaredNodes = declaredNodes;
    }

    const lastStepOf = validation.expanded?.lastStepOf ?? {};
    return {
      ok: true,
      parsedCommand,
      retargetRequestedGates: (gates) => this.workflowIr.retargetGates(gates, lastStepOf),
    };
  }

  /** One arrow-chain segment as an IR node, its args resolved from the command string. */
  private async toChainNode(
    step: SymbolicCommandParseResult['executionPlan']['steps'][number] & { promptId: string },
    stepArgumentInput: string | undefined,
    findPrompt: PromptLookup,
    precedingNodes: number,
    requestArguments?: RequestArgumentLayers,
    run?: RunArguments
  ): Promise<{ node: WorkflowNode; prompt: ConvertedPrompt }> {
    const convertedPrompt = findPrompt(step.promptId);
    if (!convertedPrompt) {
      throw new PromptError(`Converted prompt data not found for chain step: ${step.promptId}`);
    }

    const segmentText = segmentArgumentText(stepArgumentInput, step.args);
    const supplied = new Set(getExplicitArgumentKeys(segmentText));
    const context = this.createArgumentContext(requestArguments, precedingNodes > 0);
    // A later step can override its built-in input without declaring a prompt argument.
    const argumentPrompt =
      precedingNodes > 0 &&
      supplied.has('input') &&
      !convertedPrompt.arguments.some((arg) => arg.name === 'input')
        ? {
            ...convertedPrompt,
            arguments: [
              ...convertedPrompt.arguments,
              { name: 'input', required: false, description: 'Step input' },
            ],
          }
        : convertedPrompt;
    const fallbackArgs =
      step.args && step.args.trim().length > 0
        ? await this.parseArgumentsSafely(step.args, argumentPrompt, context)
        : undefined;

    const stepGateCriteria = step.inlineGateCriteria ?? [];

    const resolvedArgs = await this.resolveArgumentPayload(
      argumentPrompt,
      stepArgumentInput,
      stepGateCriteria,
      fallbackArgs?.processedArgs,
      context
    );
    const stepArgs = fillFromRunArguments(
      this.applyRequestArguments(
        convertedPrompt,
        resolvedArgs.processedArgs,
        segmentText,
        requestArguments
      ),
      segmentText,
      run,
      convertedPrompt
    );

    // Preserve omission through compilation and resume. A default or parser-filled blank
    // is not a local assignment, but positional text and an explicitly empty value are.
    if (precedingNodes > 0) {
      for (const key of resolvedArgs.supplied ?? fallbackArgs?.supplied ?? []) supplied.add(key);
      if (!supplied.has('input')) delete stepArgs['input'];
      if (supplied.size > 0)
        this.argumentParser.validateResolvedArguments(argumentPrompt, stepArgs, supplied);
    }

    // Frozen at mint by `symbolic-operator-parser.generateExecutionPlan`, never re-minted here:
    // a locally derived id would diverge from the `n1..nK` the rest of the run addresses. The
    // fallback covers only a step the parser did not number, which its own chain path cannot
    // produce — it exists so an unnumbered step fails as a duplicate id rather than silently
    // losing its identity.
    const nodeId = step.nodeId ?? `n${precedingNodes + 1}`;
    return {
      node: {
        id: nodeId,
        promptId: convertedPrompt.id,
        args: stepArgs,
        // Written even when empty: this path has always put an `inlineGateCriteria` array on
        // every step, and `compileNode` spreads what it is given. An absent key and an empty
        // array are the same to `InlineGateProcessor` but not to a reader doing `.length`.
        inlineGateCriteria: resolvedArgs.inlineCriteria,
        ...(step.delegated === true ? { delegated: true } : {}),
        // The prompt-level fallback OQ-A2b kept path-local. See `buildSymbolicChain`'s docblock.
        ...promptLevelDelegationFallback(convertedPrompt),
      },
      prompt: convertedPrompt,
    };
  }

  private hasChainOperator(parseResult: SymbolicCommandParseResult): boolean {
    const operators = parseResult.operators?.operators;
    if (!Array.isArray(operators)) {
      return false;
    }
    return operators.some((operator) => operator.type === 'chain');
  }

  private async resolveArgumentPayload(
    prompt: ConvertedPrompt,
    sanitizedArgs?: string,
    inlineCriteriaSeed: string[] = [],
    fallbackArgs?: Record<string, any>,
    context: ArgumentContext = {}
  ): Promise<ParsedArgumentsResult & { inlineCriteria: string[] }> {
    // Blank entries are kept: a step's `:: "   "` reaches stage 05's `gate-criteria-invalid`
    // refusal instead of being dropped here with the step run ungated.
    const seed = Array.isArray(inlineCriteriaSeed)
      ? inlineCriteriaSeed.filter((item): item is string => typeof item === 'string')
      : [];

    const normalizedSeed = Array.from(new Set(seed));

    const defaults = this.collectArgumentDefaults(prompt);

    if (!sanitizedArgs?.trim()) {
      // Empty args resolve through ArgumentParser, not through collectArgumentDefaults alone.
      // That helper reads author-declared `defaultValue` only, while the parser's fallback
      // strategy (`canHandle: () => true`) resolves EVERY declared argument through the full
      // ladder: author default -> promptDefaults -> environment -> `{value:'', empty_fallback}`.
      // The direct command path has always gone through the parser, so returning the narrower
      // set here made one prompt render two ways depending on whether a symbolic operator was
      // present: `>>reference_demo` rendered text="" while `>>reference_demo :: code-quality`
      // dropped `text` and failed its script tool's input validation. The empty-args case is
      // the ONLY one a gate-token-only command produces, which is why attaching a gate to any
      // prompt whose arguments are all optional-or-defaulted was a latent failure.
      const resolved = await this.parseArgumentsSafely('', prompt, context);
      return {
        processedArgs: { ...resolved.processedArgs, ...defaults, ...(fallbackArgs ?? {}) },
        resolvedPlaceholders: resolved.resolvedPlaceholders,
        inlineCriteria: normalizedSeed,
      };
    }

    const parsed = await this.parseArgumentsSafely(sanitizedArgs, prompt, context);

    const processedArgs =
      parsed.processedArgs && Object.keys(parsed.processedArgs).length > 0
        ? { ...defaults, ...parsed.processedArgs }
        : fallbackArgs
          ? { ...defaults, ...fallbackArgs }
          : defaults;

    return {
      processedArgs,
      supplied: parsed.supplied,
      resolvedPlaceholders: parsed.resolvedPlaceholders,
      inlineCriteria: normalizedSeed,
    };
  }

  private async parseArgumentsSafely(
    argsString: string,
    prompt: ConvertedPrompt,
    context: ArgumentContext
  ): Promise<ParsedArgumentsResult> {
    // No empty-string short-circuit. An empty argument string is a REAL case the parser
    // answers (its fallback strategy resolves every declared argument), and returning `{}`
    // here would silently defeat the empty-args path above — the guard stood exactly where
    // the defect was.
    try {
      const argResult = await this.argumentParser.parseArguments(argsString, prompt, context);
      return {
        supplied: Object.entries(argResult.metadata.contextSources)
          .filter(([, source]) => source === 'user_provided')
          .map(([name]) => name),
        processedArgs: argResult.processedArgs ?? {},
        resolvedPlaceholders: argResult.resolvedPlaceholders ?? {},
      };
    } catch (error) {
      this.logger.warn('[SymbolicCommandBuilder] Failed to parse symbolic command arguments', {
        error,
        promptId: prompt.id,
      });
      return {
        processedArgs: {},
        resolvedPlaceholders: {},
      };
    }
  }

  /**
   * Collects default values from prompt argument definitions.
   * Returns a record of { argName: defaultValue } for every argument with a defined default.
   */
  private collectArgumentDefaults(prompt: ConvertedPrompt): Record<string, unknown> {
    const defaults: Record<string, unknown> = {};
    if (prompt.arguments) {
      for (const arg of prompt.arguments) {
        if (arg.defaultValue !== undefined) {
          defaults[arg.name] = arg.defaultValue;
        }
      }
    }
    return defaults;
  }

  /**
   * The request's `inputs` merge AFTER the command text resolves, and the merged map is
   * what `applyRequestArguments` validates; checking the text-only map first refused `''` against
   * a pattern the request's own value satisfies, and `parseArgumentsSafely` turned the refusal
   * into an empty map.
   */
  private createArgumentContext(
    requestArguments?: RequestArgumentLayers,
    laterStep = false
  ): ArgumentContext {
    return {
      environmentVars: process.env as Record<string, string>,
      promptDefaults: {},
      deferSchemaValidation: laterStep || hasRequestArguments(requestArguments),
    };
  }

  /** The request's `inputs` laid under the segment's text, then the merged map validated. */
  private applyRequestArguments(
    prompt: ConvertedPrompt,
    resolved: Record<string, unknown>,
    segmentArgs: string,
    requestArguments?: RequestArgumentLayers
  ): Record<string, unknown> {
    if (!hasRequestArguments(requestArguments)) return resolved;
    const merged = mergeRequestArguments(resolved, segmentArgs, requestArguments);
    this.argumentParser.validateResolvedArguments(prompt, merged);
    return merged;
  }

  private getStepArgumentInput(
    executionPlan: SymbolicCommandParseResult['executionPlan'],
    index: number
  ): string | undefined {
    if (!executionPlan.argumentInputs || index < 0) {
      return undefined;
    }

    return executionPlan.argumentInputs[index];
  }
}
