// @lifecycle canonical - The grammar of an `inputMapping` source, shared by the save-time check and the render.
/**
 * A step's `inputMapping` reads `name: source`. This says what a source can be, so that the check
 * at save and the render that delivers it cannot disagree about it.
 */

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
  readonly inputMapping?: Readonly<Record<string, string>> | undefined;
  readonly outputMapping?: Readonly<Record<string, string>> | undefined;
  readonly args?: Readonly<Record<string, unknown>> | undefined;
}

/** Variables every step after the first can read, beside the run's and its own arguments. */
const BUILT_IN_SOURCES = ['previous_step_output', 'previous_step_result', 'step_results', 'input'];

/**
 * One line per `inputMapping` entry that can never deliver anything, naming what to write instead.
 * `argumentNames` are the chain prompt's own declared arguments.
 */
export function findUnreadableStepInputs(
  steps: readonly MappedStep[],
  argumentNames: readonly string[]
): string[] {
  const problems: string[] = [];
  const earlierSteps: string[] = [];
  const stepNames: string[] = [];
  const outputs = new Set<string>();

  steps.forEach((step, index) => {
    const names = new Set([...argumentNames, ...Object.keys(step.args ?? {}), ...BUILT_IN_SOURCES]);
    for (let earlier = 1; earlier <= index; earlier++) names.add(`step${earlier}_result`);

    for (const [target, source] of Object.entries(step.inputMapping ?? {})) {
      const parsed = parseStepInputSource(source);
      const readable =
        (parsed.kind === 'step-result' && earlierSteps.includes(parsed.step)) ||
        (parsed.kind === 'chain-arg' && parsed.name.length > 0) ||
        (parsed.kind === 'named-output' && outputs.has(parsed.name)) ||
        (parsed.kind === 'variable' && names.has(parsed.name));
      if (!readable) {
        const earlierForms = stepNames.map((name) => `steps.${name}.result`);
        problems.push(
          `Chain step '${step.stepName ?? index + 1}': inputMapping '${target}: ${source}' reads nothing. ` +
            (earlierForms.length > 0
              ? `For an earlier step's answer write ${earlierForms.join(' or ')}; `
              : 'No earlier step has an answer to read; ') +
            `for a run argument write chain_args.<name>; for a fixed value use args: {${target}: ${source}}.`
        );
      }
      names.add(target);
    }

    if (step.stepName !== undefined) {
      earlierSteps.push(step.stepName);
      stepNames.push(step.stepName);
    }
    if (step.id !== undefined) earlierSteps.push(step.id);
    for (const key of Object.keys(step.outputMapping ?? {})) outputs.add(key);
  });

  return problems;
}
