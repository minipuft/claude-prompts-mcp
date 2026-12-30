// @lifecycle canonical - The grammar of an `inputMapping` source, shared by the save-time check and the render.
/**
 * A step's `inputMapping` reads `name: source`. This says what a source can be, so that the check
 * at save and the render that delivers it cannot disagree about it.
 */

import { mintNodeIds } from './node-order.js';

export type StepInputSource =
  /** `steps.<stepName or id>.result` — that earlier step's answer. */
  | { readonly kind: 'step-result'; readonly step: string }
  /** `chain_args.<name>` — an argument the run was started with. */
  | { readonly kind: 'chain-arg'; readonly name: string }
  /** `outputs.<key>` — an earlier step's `outputMapping` name. */
  | { readonly kind: 'named-output'; readonly name: string }
  /** Anything else: a variable the step's context already holds, under this name. */
  | { readonly kind: 'variable'; readonly name: string };

export function parseStepInputSource(source: string): StepInputSource {
  const step = /^steps\.(.+)\.result$/.exec(source)?.[1];
  if (step !== undefined) return { kind: 'step-result', step };
  if (source.startsWith('chain_args.')) {
    return { kind: 'chain-arg', name: source.slice('chain_args.'.length) };
  }
  if (source.startsWith('outputs.')) {
    return { kind: 'named-output', name: source.slice('outputs.'.length) };
  }
  return { kind: 'variable', name: source };
}

/** The part of an authored chain step the check reads. */
export interface MappedStep {
  readonly id?: string | undefined;
  readonly stepName?: string | undefined;
  readonly promptId?: string | undefined;
  readonly inputMapping?: Readonly<Record<string, string>> | undefined;
  readonly outputMapping?: Readonly<Record<string, string>> | undefined;
  readonly args?: Readonly<Record<string, unknown>> | undefined;
}

export interface UnreadableStepInput {
  /** `target: source` as authored: what an edit compares, whatever the steps around it are called. */
  readonly mapping: string;
  readonly message: string;
}

/**
 * The arguments each catalog prompt declares a default for, as `findUnreadableStepInputs` asks for
 * them. One without a default holds nothing a mapping could read back.
 */
export function declaredArgumentsIn(
  prompts: ReadonlyArray<{
    id: string;
    arguments?: ReadonlyArray<{ name: string; defaultValue?: unknown }>;
  }>
): (promptId: string) => readonly string[] {
  return (promptId) =>
    prompts
      .find((prompt) => prompt.id === promptId)
      ?.arguments?.filter((argument) => argument.defaultValue !== undefined)
      .map((argument) => argument.name) ?? [];
}

/**
 * Variables every step after the first can read, beside the run's and its own arguments: the
 * answers so far and the run context `ChainSessionStore.getChainContext` publishes.
 */
const BUILT_IN_SOURCES = [
  'previous_step_output',
  'previous_step_result',
  'previous_step_results',
  'step_results',
  'input',
  'chain_id',
  'chain_run_id',
  'current_step',
  'total_steps',
  'current_node_id',
  'execution_order',
  'unknowns_ledger',
];

/** What the step at `index` has in reach. */
interface KnownSources {
  readonly earlierSteps: readonly string[];
  readonly outputs: ReadonlySet<string>;
  readonly names: ReadonlySet<string>;
  readonly runArguments: ReadonlySet<string>;
  readonly index: number;
}

function canRead(parsed: StepInputSource, known: KnownSources): boolean {
  switch (parsed.kind) {
    case 'step-result':
      return known.earlierSteps.includes(parsed.step);
    case 'chain-arg':
      return known.runArguments.has(parsed.name);
    case 'named-output':
      return known.outputs.has(parsed.name);
    case 'variable':
      return canReadVariable(parsed.name, known);
  }
}

/** A run-context name, or one key of the two objects a template can reach into. */
function canReadVariable(name: string, known: KnownSources): boolean {
  const [holder = '', ...rest] = name.split('.');
  const key = rest.join('.');
  if (holder === 'original_args') return known.runArguments.has(key);
  if (holder === 'step_results') {
    const step = Number(key);
    return key === '' || (String(step) === key && step >= 1 && step <= known.index);
  }
  return known.names.has(name);
}

function describeUnreadable({
  step,
  target,
  source,
  parsed,
  stepNames,
  argumentNames,
  catalogKnown,
}: {
  step: string | number;
  target: string;
  source: string;
  parsed: StepInputSource;
  stepNames: readonly string[];
  argumentNames: readonly string[];
  catalogKnown: boolean;
}): string {
  const earlierForms = stepNames.map((name) => `steps.${name}.result`);
  const declared = argumentNames.length > 0 ? argumentNames.join(', ') : 'none';
  return (
    `Chain step '${step}': inputMapping '${target}: ${source}' is not a source this step can read. ` +
    (parsed.kind === 'chain-arg'
      ? `The chain declares no argument '${parsed.name}' (declared: ${declared}). `
      : '') +
    (earlierForms.length > 0
      ? `For an earlier step's answer write ${earlierForms.join(' or ')}; `
      : 'No earlier step has an answer to read; ') +
    `for a run argument write chain_args.<name>; for a fixed value use args: {${target}: ${source}}.` +
    (!catalogKnown && parsed.kind === 'variable'
      ? " An argument the step's own prompt declares a default for is also readable."
      : '')
  );
}

/**
 * One entry per `inputMapping` line that can never deliver anything, naming what to write instead.
 * `argumentNames` are the chain prompt's own declared arguments. `stepArgumentNames` answers what
 * a step's own prompt declares; a caller with no catalog omits it and the message says so.
 */
export function findUnreadableStepInputs(
  steps: readonly MappedStep[],
  argumentNames: readonly string[],
  stepArgumentNames?: (promptId: string) => readonly string[]
): UnreadableStepInput[] {
  const problems: UnreadableStepInput[] = [];
  const earlierSteps: string[] = [];
  const stepNames: string[] = [];
  const outputs = new Set<string>();
  const nodeIds = mintNodeIds(
    steps.map((step, index) => ({
      ...(step.id !== undefined ? { id: step.id } : {}),
      stepName: step.stepName ?? `step_${index + 1}`,
    }))
  );
  const runArguments = new Set([...argumentNames, 'input']);

  steps.forEach((step, index) => {
    const own = step.promptId === undefined ? [] : (stepArgumentNames?.(step.promptId) ?? []);
    const names = new Set([
      ...argumentNames,
      ...own,
      ...Object.keys(step.args ?? {}),
      ...BUILT_IN_SOURCES,
    ]);
    for (let earlier = 1; earlier <= index; earlier++) names.add(`step${earlier}_result`);

    const known: KnownSources = { earlierSteps, outputs, names, runArguments, index };

    for (const [target, source] of Object.entries(step.inputMapping ?? {})) {
      const parsed = parseStepInputSource(source);
      if (!canRead(parsed, known)) {
        problems.push({
          mapping: `${target}: ${source}`,
          message: describeUnreadable({
            step: step.stepName ?? index + 1,
            target,
            source,
            parsed,
            stepNames,
            argumentNames,
            catalogKnown: stepArgumentNames !== undefined,
          }),
        });
      }
      names.add(target);
    }

    if (step.stepName !== undefined) {
      earlierSteps.push(step.stepName);
      stepNames.push(step.stepName);
    }
    earlierSteps.push(nodeIds[index] as string);
    for (const key of Object.keys(step.outputMapping ?? {})) outputs.add(key);
  });

  return problems;
}
