// @lifecycle canonical - Section builders for the self-contained delegation brief (R-1).
/**
 * The brief is the delegation contract: everything a spawned executor needs, rendered as text in
 * the SAME response as the delegated step (R-1, delegation plan implementation notes §Rulings).
 * Text is the only channel by design — the executor has no `mcp__` tools, and no builder here
 * adds the chain resume token (a step's own template still can); these builders produce
 * worker-facing sections the operator embeds between {@link BRIEF_START} / {@link BRIEF_END}.
 *
 * Pure functions over plain data: `delegation/` is a rendering module and takes no pipeline
 * imports.
 */

import {
  buildHandoffResultSection,
  classifyHandoffBody,
  handoffNodeToken,
  parseHandoffTrailer,
} from './handoff-contract.js';
import { renderDelegatedStepHandoff } from './renderer.js';

import type { RequestClientProfile } from '#shared/types/request-identity.js';

import { processTemplate } from '#shared/utils/jsonUtils.js';

const BRIEF_DELIMITER = '═'.repeat(65);

export const BRIEF_START = `${BRIEF_DELIMITER}\nEXECUTION BRIEF (sub-agent prompt — pass everything between these delimiters)\n${BRIEF_DELIMITER}`;
export const BRIEF_END = `${BRIEF_DELIMITER}\nEND EXECUTION BRIEF\n${BRIEF_DELIMITER}`;

/**
 * `### Quality Gates` is load-bearing, not decoration: `hooks/lib/ralph_subagent_contract.py`
 * parses worker prompts for exactly this heading (S2 — the Python module API is the published
 * contract, so the TS side emits the heading that module already requires). Renaming it breaks
 * the published Python module contract.
 */
export const QUALITY_GATES_HEADING = '### Quality Gates';

/**
 * Gate section for the brief. Uses the PER-STEP gate text stage 11 already writes
 * (`step.metadata['gateInstructions']`) — S4's whole fix is reading the per-step field instead
 * of the run-scoped one that is never assigned for chains.
 *
 * Rendered independently of the gate-guidance injection toggle: the toggle governs inline
 * guidance verbosity for the parent, while this section is the delegation contract the worker
 * reviews against (R-2). A step with no gate text gets no section.
 */
export function buildQualityGatesSection(gateInstructions: string | undefined): string | null {
  if (gateInstructions === undefined || gateInstructions.trim().length === 0) {
    return null;
  }
  return `${QUALITY_GATES_HEADING}\n\n${gateInstructions.trim()}`;
}

/** One prior step's captured output, as the history section consumes it. */
export interface BriefHistoryEntry {
  readonly stepNumber: number;
  readonly stepName: string;
  readonly output: string;
}

/** Stands for the previous answer in the probe render. Two lines, so indent or cut breaks it. */
const PLACEMENT_MARKER = '\u27e6previous-step\u27e7\n\u27e6answer\u27e7';

/** One render of a step's own template, as far as placement is concerned. */
export interface TemplateRender {
  readonly source: string;
  readonly context: Record<string, unknown>;
  readonly rendered: string;
  /** The step's `inputMapping`, which republishes results under the author's own names. */
  readonly inputMapping?: Readonly<Record<string, string>> | undefined;
}

/** The step a brief follows, as far as finding its answer in a render context is concerned. */
export interface PreviousStep {
  readonly stepNumber: number;
  readonly outputMapping?: Readonly<Record<string, string>> | undefined;
}

/**
 * Where a render context publishes the previous step's answer. A place missing here costs a
 * repeated answer, never a lost one.
 */
function previousAnswerPaths({ stepNumber, outputMapping }: PreviousStep): readonly string[] {
  return [
    'previous_step_output',
    'previous_step_result',
    `step_results.${stepNumber}`,
    `previous_step_results.${stepNumber}`,
    `step${stepNumber}_result`,
    ...Object.keys(outputMapping ?? {}).map((name) => `outputs.${name}`),
  ];
}

/** Explicitly routed input is already in the task, either placed or attached. */
export function deliveredInTask(
  render: TemplateRender | undefined,
  prior: PreviousStep,
  isPrevious: boolean,
  output: string,
  work: string
): boolean {
  if (render === undefined) return false;
  const source = render.inputMapping?.['input'];
  if (
    source !== undefined &&
    source !== 'previous_step_output' &&
    (isPrevious || source !== 'previous_step_result') &&
    previousAnswerPaths(prior).includes(source) &&
    render.context['input'] === output
  )
    return true;
  return (
    isPrevious &&
    (templatePlacedOutput(render, output, prior) ||
      (work !== output && templatePlacedOutput(render, work, prior)))
  );
}

/** `value`, found at `path`, with `output` swapped for the marker wherever `paths` reach it. */
function markPreviousAnswer(
  value: unknown,
  path: string,
  paths: readonly string[],
  output: unknown
): unknown {
  if (paths.includes(path)) return value === output ? PLACEMENT_MARKER : value;
  const holdsOne = paths.some((known) => known.startsWith(`${path}.`));
  if (!holdsOne || value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      key,
      markPreviousAnswer(entry, `${path}.${key}`, paths, output),
    ])
  );
}

/**
 * Whether the step's own template put the previous step's answer, `output`, into its rendered
 * text. Rendered a second time with a marker wherever the context publishes that step's answer:
 * it is placed only when putting the answer back over the marker gives the real render exactly.
 * The marker goes by place, not by text, so the same words from the author, from an earlier
 * step's answer or from an argument under a name of its own are not taken for it. One case still
 * is: an argument that a caller passes under a name the previous answer is also published under
 * (an `inputMapping` name the server did not apply, or a result key itself) and that holds exactly
 * the answer's words. The template then prints those words, and the step is not listed again.
 * Any doubt (a reshaped answer, a `{{ref:}}` or `{{script:}}` template, which is not run twice)
 * reads as not placed, and the worker gets the whole answer in the history section.
 */
export function templatePlacedOutput(
  render: TemplateRender,
  output: string,
  previous: PreviousStep | undefined
): boolean {
  if (/\{\{\s*(ref|script):/.test(render.source)) return false;
  // A local override or mapping has its own source. Only its own placement counts.
  const paths =
    previous !== undefined
      ? previousAnswerPaths(previous)
      : [render.inputMapping?.['input'] ?? 'input'];
  // Match a typed override before formatting it. A template can print a list as "a,b"
  // while an attached input section would carry the same list as JSON.
  const target = previous === undefined ? render.context['input'] : output;
  const context = Object.fromEntries(
    Object.entries(render.context).map(([key, value]) => [
      key,
      // An `inputMapping` name holds what its source holds, so it is read at the source's place.
      markPreviousAnswer(value, render.inputMapping?.[key] ?? key, paths, target),
    ])
  );
  try {
    const probe = processTemplate(render.source, context, {});
    if (!probe.includes(PLACEMENT_MARKER)) return false;
    const printed =
      typeof target === 'string' ? target : processTemplate('{{input}}', { input: target });
    return probe.split(PLACEMENT_MARKER).join(printed) === render.rendered;
  } catch {
    return false;
  }
}

/**
 * `output` without the `HANDOFF RESULT` block that the worker of node `token` closed it with,
 * which in a later brief is a second `node:` line. Only a complete block naming that node is
 * taken: anything else in an answer is the answer. Call only for a step that was handed off.
 */
export function withoutHandoffEnvelope(output: string, token: string): string {
  const { envelope } = classifyHandoffBody(output);
  if (envelope === null) return output;
  const block = output.slice(envelope.start, envelope.end);
  if (parseHandoffTrailer(block).node !== token) return output;
  return `${output.slice(0, envelope.start)}${output.slice(envelope.end)}`.trim();
}

/**
 * Chain-history section (S1): the outputs of earlier steps. The previous step's is among them
 * unless the step's template already placed it ({@link templatePlacedOutput}).
 *
 * Caller applies the P5 visibility decision BEFORE calling: `previous_step_output` governs the
 * previous step's entry and `chain_history` the ones before it, so an author can withhold one
 * without the other.
 */
export function buildChainHistorySection(entries: readonly BriefHistoryEntry[]): string | null {
  if (entries.length === 0) {
    return null;
  }
  const parts = ['### Chain History (prior step outputs)'];
  for (const entry of entries) {
    parts.push('', `#### Step ${entry.stepNumber}: ${entry.stepName}`, '', entry.output.trim());
  }
  return parts.join('\n');
}

/**
 * Withheld-context manifest line for the brief (names only, never values — P5 OQ-P5-3).
 * Same wording as the envelope renderer used, so hooks or readers keying on the phrase see one
 * spelling.
 */
export function buildWithheldManifestLine(manifest: readonly string[]): string | null {
  if (manifest.length === 0) {
    return null;
  }
  return `CONTEXT WITHHELD (names only, values not provided): ${manifest.join(', ')}`;
}

/** Inputs for {@link assembleBriefBody}; the caller applies visibility BEFORE building these. */
export interface BriefBodyInputs {
  /** Already-rendered worker-facing sections (intent, framework, system message, template). */
  readonly workerLines: readonly string[];
  /** The delegated step's OWN gate text (stage 11's per-step field) — S4. */
  readonly stepGateText: string | undefined;
  /** Prior outputs that visibility admits and the template did not place (S1). */
  readonly historyEntries: readonly BriefHistoryEntry[];
  /** Withheld item names for the manifest line. */
  readonly manifest: readonly string[];
  /** The delegated node's handoff token — the closing section's `HANDOFF RESULT` trailer. */
  readonly nodeToken: string;
}

/**
 * Compose the full worker-facing brief body: worker lines, then history, gates, manifest, and
 * the result contract. Section ORDER is part of the contract — the result contract closes the
 * brief so the worker's last instruction is what to return.
 */
export function assembleBriefBody(inputs: BriefBodyInputs): string {
  const parts: string[] = [...inputs.workerLines];

  const history = buildChainHistorySection(inputs.historyEntries);
  if (history !== null) parts.push(history);

  const gates = buildQualityGatesSection(inputs.stepGateText);
  if (gates !== null) parts.push(gates);

  const manifestLine = buildWithheldManifestLine(inputs.manifest);
  if (manifestLine !== null) parts.push(manifestLine);

  parts.push(buildHandoffResultSection(inputs.nodeToken, gates !== null));
  return parts.filter(Boolean).join('\n\n');
}

/**
 * The step fields a delegated payload reads, structurally — so this module keeps taking plain
 * data and takes no operator import. `ChainStepPrompt` satisfies it as written.
 */
interface DelegatedStepFacts {
  readonly stepNumber: number;
  readonly nodeId?: string;
  readonly agentType?: string;
  readonly subagentModel?: 'heavy' | 'standard' | 'fast';
  readonly inlineGateIds?: readonly string[];
  /** `run` makes the step detached (Tier 4): the handoff tells the parent not to wait. */
  readonly await?: 'node' | 'run';
  readonly metadata?: Record<string, unknown>;
  readonly convertedPrompt?: {
    readonly agentType?: string;
    readonly subagentModel?: 'heavy' | 'standard' | 'fast';
  };
}

/** Inputs for {@link buildDelegatedStepLines}; the caller applies visibility BEFORE building. */
export interface DelegatedStepPayloadInputs {
  readonly step: DelegatedStepFacts;
  readonly totalSteps: number;
  readonly promptName: string;
  readonly clientProfile: RequestClientProfile | undefined;
  readonly historyEntries: readonly BriefHistoryEntry[];
  readonly manifest: readonly string[];
  /** Already-rendered worker-facing sections — what belongs to the worker on THIS render path. */
  readonly workerLines: readonly string[];
  readonly gateGuidanceEnabled: boolean;
  /**
   * The step's verdict is refused on the call that carries the worker's result. The open review
   * decides it (its `submission`); a step rendered with no review open takes both on one call.
   */
  readonly verdictAfterResult: boolean;
}

/**
 * The whole worker-facing payload of a delegated step: the brief between its delimiters, then
 * the handoff instructions that point at it.
 *
 * ONE assembly, TWO render paths. `renderNormalStep` composes it on a delegated step's ordinary
 * render; `renderGateReviewStep` composes it when the step under review IS the delegated one and
 * this is its first attempt — that render replaces the normal one (stage 18 skips on a pending
 * review, and stage 20 overwrites `executionResults` when the review is raised the same turn), so
 * without it the parent was handed a delegated step with nothing to hand a worker. Only the
 * worker lines differ between the two; everything after them is identical and lives here.
 *
 * The handoff's gate wording reads `buildQualityGatesSection`'s own verdict, the same one
 * {@link assembleBriefBody} renders the section on, so the two cannot disagree.
 */
export function buildDelegatedStepLines(inputs: DelegatedStepPayloadInputs): readonly string[] {
  const { step } = inputs;
  const stepGateText =
    typeof step.metadata?.['gateInstructions'] === 'string'
      ? step.metadata['gateInstructions']
      : undefined;
  const hasGates = buildQualityGatesSection(stepGateText) !== null;
  const nodeToken = handoffNodeToken(step);
  return [
    BRIEF_START,
    assembleBriefBody({
      workerLines: inputs.workerLines,
      stepGateText,
      historyEntries: inputs.historyEntries,
      manifest: inputs.manifest,
      nodeToken,
    }),
    BRIEF_END,
    renderDelegatedStepHandoff({
      stepNumber: step.stepNumber,
      totalSteps: inputs.totalSteps,
      promptName: inputs.promptName,
      agentType: step.agentType ?? step.convertedPrompt?.agentType,
      subagentModel: step.subagentModel ?? step.convertedPrompt?.subagentModel,
      clientProfile: inputs.clientProfile,
      inlineGateCount: step.inlineGateIds?.length,
      hasGates,
      gateGuidanceEnabled: inputs.gateGuidanceEnabled,
      nodeToken,
      mode: step.await === 'run' ? 'detached' : 'blocking',
      verdictAfterResult: inputs.verdictAfterResult,
    }),
  ];
}
