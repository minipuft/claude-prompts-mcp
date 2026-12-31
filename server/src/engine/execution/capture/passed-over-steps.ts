// @lifecycle canonical - Passes over steps of a run, and says so in the reply and the run's records.
/**
 * A step that never runs is passed over in one of two ways: an unknown it was there for is resolved
 * as irrelevant, or a `replace` remainder puts other steps in its place. Both end here, so both give
 * the reply one line for each step and the ledger one `skipped` row, naming the means, the unknown,
 * and the shell check and gates that went with the step. (The third means, `gate_action:"skip"`,
 * lets a check go on a step that did run; it uses the same wording, `skip-sentences.ts`.)
 */

import { addStepNotices } from './replaced-step-notices.js';
import {
  shellCheckOfSkipped,
  shellChecksJustDropped,
  typedShellChecks,
  type StepShellCheck,
} from '../../gates/shell/index.js';

import type { ExecutionRecordStore } from '#modules/chains/execution-record-store.js';
import type { GateVerdictSummary } from '#shared/types/chain-execution.js';
import type {
  ChainSession,
  ChainSessionService,
  UnknownLedgerEntry,
} from '#shared/types/chain-session.js';
import type { GateStepTarget } from '#shared/types/index.js';
import type { RemainderApplication } from './remainder-processor.js';
import type { TemporaryGateRegistry } from '../../gates/core/temporary-gate-registry.js';
import type { PromptRequestContext } from '../context/index.js';
import type { SkipDecision } from '../pipeline/decisions/index.js';

import { currentOrdinal, ordinalOf } from '#shared/utils/node-order.js';
import {
  noStepSkippedSentence,
  shellCommandText,
  skipEvidence,
  skippedStepSentence,
  skippedWithStepSentence,
  type NamedStep,
  type SkipCause,
  type SkippedCheck,
} from '#shared/utils/skip-sentences.js';

/** A step the run will not run, and what was set on it. */
interface PassedOverStep extends NamedStep {
  readonly promptId: string | undefined;
  readonly cause: Exclude<SkipCause, { by: 'gate_action' }>;
  readonly unknownId: string;
  /** What the client said when it resolved the unknown. */
  readonly reason?: string;
  readonly shellCheck: StepShellCheck | undefined;
  readonly gates: readonly LostGate[];
}

interface LostGate {
  readonly gateId: string;
  readonly name: string;
}

type AppliedRemainder = Extract<RemainderApplication, { kind: 'applied' }>;

export class PassedOverSteps {
  constructor(
    private readonly sessions: Pick<
      ChainSessionService,
      'getSession' | 'getStepState' | 'markNodeSkipped'
    >,
    /** Names a gate the call wrote out. Absent, a gate is named by its id. */
    private readonly temporaryGates: Pick<TemporaryGateRegistry, 'getTemporaryGate'> | undefined,
    /** Absent when the server has no database: the reply still says what was passed over. */
    private readonly records: Pick<ExecutionRecordStore, 'append'> | undefined
  ) {}

  /** The steps of the run already skipped. */
  skippedNodeIds(session: ChainSession): string[] {
    return session.state.nodes.flatMap(({ id }) =>
      this.sessions.getStepState(session.sessionId, id)?.state === 'skipped' ? [id] : []
    );
  }

  /**
   * Carry out the skip half of a mutation decision. A resolution that skips nothing gets a line
   * too, with the reason, so it never reads as one that did.
   *
   * @returns whether any step was skipped.
   */
  async skipIrrelevant(
    context: PromptRequestContext,
    sessionId: string,
    decisions: readonly SkipDecision[],
    ledger: readonly UnknownLedgerEntry[]
  ): Promise<boolean> {
    let skippedAny = false;
    for (const decision of decisions) {
      const applied =
        decision.kind === 'skip_node' &&
        (await this.sessions.markNodeSkipped(sessionId, decision.nodeId, decision.unknownId));
      const session = this.sessions.getSession(sessionId, context.getScopeOptions());
      if (session === undefined) return skippedAny;
      if (applied) {
        skippedAny = true;
        const reason = ledger.find(({ id }) => id === decision.unknownId)?.resolutionStatement;
        this.reportIrrelevant(context, session, decision, reason);
      } else {
        addStepNotices(context, [noSkipNotice(session, decision)]);
      }
    }
    return skippedAny;
  }

  private reportIrrelevant(
    context: PromptRequestContext,
    session: ChainSession,
    { nodeId, unknownId }: Extract<SkipDecision, { kind: 'skip_node' }>,
    reason: string | undefined
  ): void {
    const { nodes } = session.state;
    const stepNumber = ordinalOf(nodes, nodeId);
    this.report(context, session, {
      nodeId,
      stepNumber,
      promptId: nodes[stepNumber - 1]?.promptId,
      cause: { by: 'irrelevant', unknownId },
      unknownId,
      ...(reason === undefined ? {} : { reason }),
      ...this.setOnSkippedStep(context, session, nodeId),
    });
  }

  /** Report the steps an accepted `replace` took out of the run. An `append` takes out none. */
  recordReplaced(
    context: PromptRequestContext,
    session: ChainSession,
    remainder: AppliedRemainder
  ): void {
    const replacement = session.replacedSteps?.at(-1);
    if (remainder.mode !== 'replace' || replacement === undefined) return;
    const cause = { by: 'replaced', added: replacement.added } as const;
    const typed = typedShellChecks(context.parsedCommand?.namedInlineGates);
    const dropped = shellChecksJustDropped(typed, session.replacedSteps);

    for (const { id: nodeId, stepNumber, promptId, skipped } of replacement.steps ?? []) {
      if (skipped === true) continue; // reported when it was skipped
      this.report(context, session, {
        nodeId,
        stepNumber,
        promptId,
        cause,
        unknownId: remainder.unknownId,
        shellCheck: dropped.find((check) => check.nodeIds?.includes(nodeId) === true),
        gates: this.gatesLostToReplace(context, session, nodeId, remainder),
      });
    }
  }

  /** One line for the reply and one row for the ledger, from the same facts. */
  private report(context: PromptRequestContext, session: ChainSession, step: PassedOverStep): void {
    const { nodeId, stepNumber, promptId, cause, shellCheck, gates } = step;
    addStepNotices(context, [
      skippedStepSentence(step, cause, {
        ...(shellCheck === undefined ? {} : { shellCheck: commandOf(shellCheck) }),
        gates: gates.map(({ name }) => name),
      }),
    ]);
    const at = Date.now();
    const scope = context.getScopeOptions();
    const bypass = (gateId: string, check: SkippedCheck): GateVerdictSummary => ({
      gateId,
      verdict: 'BYPASS',
      disposition: 'bypassed',
      source: 'step_skip',
      timestamp: at,
      rationale: skippedWithStepSentence(check, cause),
    });
    this.records?.append({
      sessionId: session.sessionId,
      chainId: session.chainId,
      nodeId,
      stepNumber,
      ...(promptId === undefined ? {} : { promptId }),
      status: 'skipped',
      startedAt: at,
      completedAt: at,
      evidence: skipEvidence(cause, step.unknownId, step.reason),
      gateVerdicts: [
        ...(shellCheck === undefined
          ? []
          : [bypass(shellCheck.gateId, { shellCheck: commandOf(shellCheck) })]),
        ...gates.map(({ gateId, name }) => bypass(gateId, { gate: name })),
      ],
      ...(scope === undefined ? {} : { scope }),
    });
  }

  private setOnSkippedStep(
    context: PromptRequestContext,
    session: ChainSession,
    nodeId: string
  ): Pick<PassedOverStep, 'shellCheck' | 'gates'> {
    const typed = typedShellChecks(context.parsedCommand?.namedInlineGates);
    const shellCheck = shellCheckOfSkipped(typed, session.replacedSteps, nodeId);
    const planned = plannedNodeIds(context);
    const targeting = this.callGateAims(context).flatMap(({ gateId, aim }) =>
      targetsOf(aim, planned).includes(nodeId) ? [gateId] : []
    );
    const chainGatesMove = !this.leavesNoStepToGate(context, session);
    const gateIds = [...gatesBoundTo(context, nodeId, { chainGatesMove }), ...targeting];
    return { shellCheck, gates: this.named(gateIds, shellCheck?.gateId) };
  }

  /**
   * The gates a removed step takes with it: those its own prompt brought and those the call aimed at
   * it. The rest are still in the run. A gate set on the step moved to a new one, the chain prompt's
   * own gates grade the new last step, and a gate given by position grades the step now standing there.
   */
  private gatesLostToReplace(
    context: PromptRequestContext,
    session: ChainSession,
    nodeId: string,
    { nodes: added }: AppliedRemainder
  ): LostGate[] {
    const moved = new Set(added.flatMap((node) => node.inlineGateIds ?? []));
    const bound = gatesBoundTo(context, nodeId, { chainGatesMove: true });
    const planned = plannedNodeIds(context);
    const targeting = this.callGateAims(context).flatMap(({ gateId, aim }) =>
      !gradesStepAhead(aim, session) && targetsOf(aim, planned).includes(nodeId) ? [gateId] : []
    );
    return this.named([...bound, ...targeting].filter((gateId) => !moved.has(gateId)));
  }

  /**
   * Whether the run has no step left for the chain prompt's own gates, which grade its last live
   * step. They move to an earlier step when the last one is skipped, except when this call answers
   * that earlier step: its answer was given, and its gates decided, before the skip.
   */
  private leavesNoStepToGate(context: PromptRequestContext, session: ChainSession): boolean {
    if ((context.mcpRequest.user_response?.trim() ?? '') === '') return false;
    const { nodes, currentNodeId } = session.state;
    const skipped = new Set(this.skippedNodeIds(session));
    return nodes.slice(currentOrdinal(nodes, currentNodeId)).every(({ id }) => skipped.has(id));
  }

  /**
   * Each step target the call or its run gave a gate. A gate written out carries its own; the run's
   * plan keeps those of a registered one, which can have several.
   */
  private callGateAims(
    context: PromptRequestContext
  ): { readonly gateId: string; readonly aim: GateStepTarget }[] {
    const { seedGateIds = [], aims } = context.state.gates.chainWalkSettings ?? {};
    return seedGateIds.flatMap((gateId) => {
      const gate = this.temporaryGates?.getTemporaryGate(gateId);
      const targets = gate === undefined ? (aims?.get(gateId) ?? []) : [gate];
      return targets.map((aim) => ({ gateId, aim }));
    });
  }

  /** A gate the client sends again on each call is registered again each time, and is one gate. */
  private named(gateIds: readonly string[], shellCheckId?: string): LostGate[] {
    const byContent = new Map<string, LostGate>();
    for (const gateId of gateIds) {
      if (gateId === shellCheckId) continue;
      const gate = this.temporaryGates?.getTemporaryGate(gateId);
      const content =
        gate === undefined
          ? gateId
          : JSON.stringify([gate.name, gate.guidance, gate.pass_criteria ?? []]);
      if (!byContent.has(content)) byContent.set(content, { gateId, name: gate?.name ?? gateId });
    }
    return [...byContent.values()];
  }
}

/** Why a resolution skipped nothing. The store refuses only a step the run has reached. */
function noSkipNotice({ state }: ChainSession, decision: SkipDecision): string {
  const { nodeId, unknownId } = decision;
  const why = decision.kind === 'none' ? decision.reason : 'target-passed';
  if (nodeId === undefined) return noStepSkippedSentence(unknownId, why);
  const stepNumber = ordinalOf(state.nodes, nodeId);
  return noStepSkippedSentence(unknownId, why, {
    nodeId,
    ...(stepNumber === -1 ? {} : { stepNumber }),
  });
}

const commandOf = ({ shellVerify }: StepShellCheck): string =>
  shellCommandText(shellVerify.command);

/** The steps the command wrote, in its order, which `apply_to_steps` counts by. */
function plannedNodeIds({ parsedCommand }: PromptRequestContext): (string | undefined)[] {
  return (parsedCommand?.steps ?? []).map(({ nodeId }) => nodeId);
}

/** The gates only this step holds: written on it, or brought by its own prompt. */
function gatesBoundTo(
  context: PromptRequestContext,
  nodeId: string,
  { chainGatesMove }: { readonly chainGatesMove: boolean }
): string[] {
  const { stepBindings, chainPromptGateIds = [] } = context.state.gates.chainWalkSettings ?? {};
  return [...(stepBindings ?? [])].flatMap(([gateId, steps]) => {
    const bindings = steps.filter((step) => step.nodeId === nodeId).length;
    // The chain prompt binds each of its gates once, to the last step; a second is the step's own.
    const own = bindings - (chainGatesMove && chainPromptGateIds.includes(gateId) ? 1 : 0);
    return own > 0 ? [gateId] : [];
  });
}

/** The steps a gate of the call was aimed at. */
function targetsOf(gate: GateStepTarget, planned: ReadonlyArray<string | undefined>): string[] {
  return gate.target_step_id !== undefined
    ? [gate.target_step_id]
    : (gate.apply_to_steps ?? []).flatMap((position) => planned[position - 1] ?? []);
}

/** `apply_to_steps` counts positions, so a new step standing at one of them is graded by it. */
function gradesStepAhead(gate: GateStepTarget, { state }: ChainSession): boolean {
  if (gate.target_step_id !== undefined) return false;
  const here = currentOrdinal(state.nodes, state.currentNodeId);
  return (gate.apply_to_steps ?? []).some(
    (position) => position > here && position <= state.nodes.length
  );
}
