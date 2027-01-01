// @lifecycle canonical - The one owner of what a chain step is given from the steps before it.
import { templatePlacedOutput, withoutHandoffEnvelope } from '../delegation/brief.js';
import { handoffNodeToken } from '../delegation/handoff-contract.js';

import type { VisibilityItem } from '#shared/types/chain-execution.js';
import type { ChainStepPrompt } from './types.js';
import type { TemplateRender } from '../delegation/brief.js';

import {
  NAMED_OUTPUT_NAMESPACE,
  SKIPPED_STEPS,
  UNANSWERED_STEPS,
} from '#shared/utils/constants.js';
import { parseStepInputSource } from '#shared/utils/step-input-sources.js';

export interface StepInputs {
  readonly prior: ChainStepPrompt | undefined;
  /** The context the step's template renders against. */
  readonly context: Record<string, unknown>;
  /** Each mapped name, with the context path its value was read from. */
  readonly mappedFrom: Readonly<Record<string, string>>;
  /** Says which mapped names got nothing; absent when every one was filled. */
  readonly missingNotice?: string;
}

/**
 * Give the step at `stepIndex` what earlier steps and the run owe it: the previous answer, then
 * every `inputMapping` name. `context` already holds the run's and the step's own arguments, with
 * withheld history removed. Every render of a step's template goes through here.
 */
export function resolveStepInputs({
  stepPrompts,
  stepIndex,
  context: given,
  ownArgs,
  run,
  withheld,
}: {
  stepPrompts: readonly ChainStepPrompt[];
  stepIndex: number;
  context: Readonly<Record<string, unknown>>;
  ownArgs: Readonly<Record<string, unknown>>;
  /** The run's context as stored: withholding history does not withhold the previous answer. */
  run: Readonly<Record<string, unknown>>;
  withheld: ReadonlySet<VisibilityItem>;
}): StepInputs {
  const context: Record<string, unknown> = { ...given };
  const prior = stepPrompts[previousStepIndex(stepPrompts, stepIndex, run)];
  const previous = previousAnswer(prior, run, withheld);
  context['previous_step_result'] = previous;

  const automatic = supplyInput(
    context,
    ownArgs,
    prior,
    previous,
    stepPrompts[stepIndex]?.inputMapping?.['input']
  );

  if (!withheld.has('chain_history')) publishPendingOutputs(context, stepPrompts, stepIndex, run);

  const { mappedFrom, unfilled } = fillMappedNames(context, stepPrompts, stepIndex, withheld);

  if (automatic) {
    mappedFrom['input'] = 'previous_step_output';
    for (const [name, source] of Object.entries(mappedFrom)) {
      if (source === 'input') mappedFrom[name] = 'previous_step_output';
    }
  }
  return {
    prior,
    context,
    mappedFrom,
    ...(unfilled.length > 0
      ? {
          missingNotice: `**[CONTEXT MISSING]**: This step was to be given ${unfilled.join(', ')}, and there is no such value. Do not assume one.`,
        }
      : {}),
  };
}

/** Returns true only when the input came from the preceding answer. */
function supplyInput(
  context: Record<string, unknown>,
  ownArgs: Readonly<Record<string, unknown>>,
  prior: ChainStepPrompt | undefined,
  previous: string,
  source: string | undefined
): boolean {
  if (prior === undefined) {
    if (!Object.hasOwn(context, 'input') && Object.keys(ownArgs).length > 0)
      context['input'] = ownArgs;
    return false;
  }
  if (Object.hasOwn(ownArgs, 'input')) return false;
  if (source !== undefined && source !== 'input') {
    // A missing mapping must not silently substitute a different answer.
    delete context['input'];
    return false;
  }
  context['input'] =
    prior.delegated === true ? withoutHandoffEnvelope(previous, handoffNodeToken(prior)) : previous;
  return true;
}

/** Ordinary steps need the answer in the task. A worker already gets it in history. */
export function inputSection(
  render: TemplateRender,
  prior: ChainStepPrompt | undefined,
  workerOwed: boolean
): string | undefined {
  if (prior === undefined) return undefined;
  const input = render.context['input'];
  if (input == null || input === '') return undefined;
  const automatic = render.inputMapping?.['input'] === 'previous_step_output';
  if (workerOwed && automatic) return undefined;
  const value = typeof input === 'string' ? input : JSON.stringify(input);
  const raw = render.context['previous_step_result'];
  if (
    automatic &&
    raw !== value &&
    typeof raw === 'string' &&
    templatePlacedOutput(render, raw, prior)
  )
    return undefined;
  if (templatePlacedOutput(render, value, automatic ? prior : undefined)) return undefined;
  return `### Input\n\n${value}`;
}

/** Publish each `inputMapping` name into `context`; say where each was read and which got nothing. */
function fillMappedNames(
  context: Record<string, unknown>,
  stepPrompts: readonly ChainStepPrompt[],
  stepIndex: number,
  withheld: ReadonlySet<VisibilityItem>
): { mappedFrom: Record<string, string>; unfilled: string[] } {
  const mappedFrom: Record<string, string> = {};
  const unfilled: string[] = [];
  // Capture once so an earlier mapping cannot replace the source for a later one.
  const previous = context['previous_step_result'];
  for (const [name, source] of Object.entries(stepPrompts[stepIndex]?.inputMapping ?? {})) {
    const fromChain = parseStepInputSource(source).kind === 'chain-arg';
    const path = contextPathOf(source, stepPrompts.slice(0, stepIndex));
    const value = path === 'previous_step_output' ? previous : valueAt(context, path);
    // A chain argument nobody typed arrives as a blank, which leaves what the step already has.
    if (fromChain && value === '') continue;
    if (value !== undefined) {
      context[name] = value;
      if (path !== undefined) mappedFrom[name] = path;
      // A withheld history or ledger is empty on purpose. A chain argument is missing only when the step is
      // left with nothing: its own value or default is something to work from.
    } else if (fromChain ? isBlank(context[name]) : !isEmptiedByWithholding(path, withheld)) {
      unfilled.push(`\`${name}\` from \`${source}\``);
    }
  }
  return { mappedFrom, unfilled };
}

/** Whether a mapped source reads nothing because this step's visibility withholds it. */
function isEmptiedByWithholding(
  path: string | undefined,
  withheld: ReadonlySet<VisibilityItem>
): boolean {
  return (
    withheld.has('chain_history') || (path === 'unknowns_ledger' && withheld.has('unknowns_ledger'))
  );
}

function isBlank(value: unknown): boolean {
  return value === undefined || value === '';
}

/**
 * A step that has not reported has published no named output yet. Each name it will publish reads
 * as its pending line, the one its number and name already read, rather than as no such value.
 */
function publishPendingOutputs(
  context: Record<string, unknown>,
  stepPrompts: readonly ChainStepPrompt[],
  stepIndex: number,
  run: Readonly<Record<string, unknown>>
): void {
  const unanswered = (Reflect.get(run, UNANSWERED_STEPS) ?? []) as readonly number[];
  const results = run['step_results'] as Record<string, unknown> | undefined;
  for (const step of stepPrompts.slice(0, stepIndex)) {
    if (!unanswered.includes(step.stepNumber)) continue;
    for (const name of Object.keys(step.outputMapping ?? {})) {
      const outputs = context[NAMED_OUTPUT_NAMESPACE] as Record<string, unknown> | undefined;
      context[NAMED_OUTPUT_NAMESPACE] = {
        [name]: results?.[String(step.stepNumber)],
        ...outputs,
      };
    }
  }
}

/** Where `source` lives in a render context, or `undefined` when it names no earlier step. */
function contextPathOf(source: string, earlier: readonly ChainStepPrompt[]): string | undefined {
  const parsed = parseStepInputSource(source);
  switch (parsed.kind) {
    case 'step-result': {
      // The nearest earlier step of that name, so a repeated name reads the latest one.
      const step = [...earlier]
        .reverse()
        .find((prior) => prior.variableName === parsed.step || prior.nodeId === parsed.step);
      return step === undefined ? undefined : `step_results.${step.stepNumber}`;
    }
    case 'chain-arg':
      return `original_args.${parsed.name}`;
    case 'named-output':
      return `${NAMED_OUTPUT_NAMESPACE}.${parsed.name}`;
    case 'variable':
      return parsed.name;
  }
}

function valueAt(context: Readonly<Record<string, unknown>>, path: string | undefined): unknown {
  if (path === undefined) return undefined;
  if (path in context) return context[path];
  const dot = path.indexOf('.');
  if (dot === -1) return undefined;
  const holder = context[path.slice(0, dot)];
  return holder !== null && typeof holder === 'object'
    ? (holder as Record<string, unknown>)[path.slice(dot + 1)]
    : undefined;
}

/**
 * The nearest step before `stepIndex` that the run did not skip: the one whose answer the step
 * works from. A skipped step stays in the plan and never answers.
 */
export function previousStepIndex(
  stepPrompts: readonly Pick<ChainStepPrompt, 'stepNumber'>[],
  stepIndex: number,
  run: Readonly<Record<string, unknown>>
): number {
  const skipped = (Reflect.get(run, SKIPPED_STEPS) ?? []) as readonly number[];
  let index = stepIndex - 1;
  while (index > 0 && skipped.includes(stepPrompts[index]?.stepNumber ?? 0)) index -= 1;
  return index;
}

function previousAnswer(
  previous: ChainStepPrompt | undefined,
  context: Readonly<Record<string, unknown>>,
  withheld: ReadonlySet<VisibilityItem>
): string {
  if (previous === undefined) {
    return '**[CONTEXT INSTRUCTION]**: This is the first step. Begin the workflow here.';
  }
  const name = previous.convertedPrompt?.name ?? previous.promptId;
  // A prior step withheld its output from this one. The stored result is never read, so it never
  // enters the template context — this is the withhold, not a formatting choice.
  if (withheld.has('previous_step_output')) {
    return `**[CONTEXT WITHHELD]**: Step ${previous.stepNumber} (${name})'s output was withheld by its visibility declaration. Proceed without it.`;
  }
  const stored = storedAnswer(context, previous.stepNumber);
  return (
    stored ??
    `**[CONTEXT INSTRUCTION]**: Use the response you produced for Step ${previous.stepNumber} (${name}) as input.`
  );
}

/** The answer on file for a step, the server's "not reported" line included. */
export function storedAnswer(
  context: Readonly<Record<string, unknown>>,
  stepNumber: number
): string | undefined {
  const results = context['step_results'] as Record<string, unknown> | undefined;
  const unanswered = (Reflect.get(context, UNANSWERED_STEPS) ?? []) as readonly number[];
  for (const candidate of [
    results?.[String(stepNumber)],
    // A caller with no stored results may still hand the previous answer over directly; an
    // unanswered step has none to hand.
    unanswered.includes(stepNumber) ? undefined : context['previous_step_output'],
    context[`step${stepNumber}_result`],
  ]) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) return candidate;
  }
  return undefined;
}
