// @lifecycle canonical - Settles the status of a call's step rows once its checks have said whether the run holds them.

import { holdOn, stepOutcome } from './step-capture-service.js';

import type { Logger } from '#infra/logging/index.js';
import type { ExecutionRecordStore } from '#modules/chains/execution-record-store.js';
import type {
  ExecutionRecord,
  GateVerdictSummary,
  InputRequiredReason,
} from '#shared/types/chain-execution.js';
import type { ChainSession, ChainSessionService } from '#shared/types/chain-session.js';
import type { StateStoreOptions } from '#shared/types/persistence.js';
import type { PromptRequestContext } from '../context/index.js';

/** Whether a step's latest row already says what the run holds now. PURE. */
function agreesWithRun(
  latest: ExecutionRecord,
  hold: InputRequiredReason | undefined,
  session: ChainSession
): boolean {
  if (latest.status === 'completed') return hold === undefined;
  if (latest.status !== 'input_required') return true;
  // A paused run holds its step with no review or check to show for it.
  if (hold === undefined) return session.conversationPause !== undefined;
  // The reason moves too: `retry` gives the attempts back, and a skipped check leaves the review.
  return JSON.stringify(latest.inputRequired) === JSON.stringify(hold);
}

/**
 * A step's answer is captured before the shell check, the gate review and the section check have
 * run on it, so the row written then cannot say whether the step is done. Step-level writers note
 * the row (`state.session.unsettledStepRecords`); the pipeline settles its status here, after
 * its stages. The row is already in place, so a call that never ends still leaves it on record.
 */
export class StepRecordSettlement {
  constructor(
    private readonly records: ExecutionRecordStore,
    private readonly sessions: ChainSessionService,
    private readonly logger: Logger
  ) {}

  /**
   * Best-effort, as every ledger write is: a failure is logged and never replaces the reply (or
   * the error) of the call it follows.
   *
   * A call that failed may have stopped before the check that would hold its step ran, so it can
   * only add a hold, never release one.
   */
  settle(context: PromptRequestContext, call: { readonly failed: boolean }): void {
    try {
      this.settleRows(context, call.failed);
    } catch (error) {
      this.logger.warn(
        `[StepRecordSettlement] Failed to settle step records: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
  }

  private settleRows(context: PromptRequestContext, failed: boolean): void {
    const scope = context.getScopeOptions();
    const written = context.state.session.unsettledStepRecords ?? [];
    context.state.session.unsettledStepRecords = undefined;

    for (const { executionId, sessionId, nodeId, capturedAt } of written) {
      const session = this.sessions.getSession(sessionId, scope);
      if (session === undefined) continue;
      const hold = holdOn(session, nodeId);
      if (failed && hold === undefined) continue;
      this.records.settleOutcome(executionId, stepOutcome(hold, capturedAt));
    }

    const sessionId = context.sessionContext?.sessionId;
    if (sessionId === undefined) return;
    this.recordSkippedCheck(context, sessionId, scope);
    if (!failed) this.correctEarlierRows(context, sessionId, scope);
  }

  /**
   * A skipped shell check gets the bypass entry a skipped review gets, on a row of the step it
   * held, so the history says the step went on without passing it.
   */
  private recordSkippedCheck(
    context: PromptRequestContext,
    sessionId: string,
    scope: StateStoreOptions | undefined
  ): void {
    const skip = context.state.gates.shellVerificationSkip;
    const session = this.sessions.getSession(sessionId, scope);
    if (skip?.bypass === undefined || skip.nodeId === undefined || session === undefined) return;
    const latest = this.records
      .queryLatestPerStep(sessionId, scope)
      .find((row) => row.nodeId === skip.nodeId);
    if (latest === undefined) return;
    this.appendStepRow(context, session, latest, holdOn(session, skip.nodeId), [skip.bypass]);
  }

  /**
   * Bring a step's latest row back in line with the run when this call changed the hold without
   * writing a row for that step: the same answer resent after the checked file was fixed captures
   * nothing, and left alone the step would read as held for good. A cancelled or failed run keeps
   * what it last said — nothing on it was released, it was ended.
   */
  private correctEarlierRows(
    context: PromptRequestContext,
    sessionId: string,
    scope: StateStoreOptions | undefined
  ): void {
    const session = this.sessions.getSession(sessionId, scope);
    if (session === undefined) return;
    if (session.runStatus === 'cancelled' || session.runStatus === 'failed') return;

    for (const latest of this.records.queryLatestPerStep(sessionId, scope)) {
      if (latest.nodeId === undefined) continue;
      const hold = holdOn(session, latest.nodeId);
      if (latest.status === 'working') this.holdShownRow(sessionId, latest, hold, scope);
      else if (!agreesWithRun(latest, hold, session)) {
        this.appendStepRow(context, session, latest, hold);
      }
    }
  }

  /** The row that says what the run holds now, for a step this call wrote no row for. */
  private appendStepRow(
    context: PromptRequestContext,
    session: ChainSession,
    latest: ExecutionRecord,
    hold: InputRequiredReason | undefined,
    gateVerdicts?: GateVerdictSummary[]
  ): void {
    const scope = context.getScopeOptions();
    const released = context.state.session.releasedStep;
    const at = Date.now();
    const shownAt =
      latest.nodeId === undefined
        ? undefined
        : this.records.shownAt(session.sessionId, latest.nodeId, scope);
    this.records.append(
      {
        sessionId: session.sessionId,
        chainId: session.chainId,
        ...(latest.nodeId !== undefined ? { nodeId: latest.nodeId } : {}),
        ...(latest.stepNumber !== undefined ? { stepNumber: latest.stepNumber } : {}),
        ...(latest.promptId !== undefined ? { promptId: latest.promptId } : {}),
        startedAt: shownAt ?? at,
        ...stepOutcome(hold, at),
        ...(gateVerdicts !== undefined ? { gateVerdicts } : {}),
        ...(scope !== undefined ? { scope } : {}),
      },
      released !== undefined && released.nodeId === latest.nodeId ? released.executionId : undefined
    );
  }

  /**
   * A held step shown again (`chain_id` alone, or a `retry`) gets a `working` row. Once the step
   * has been answered that row says it waits, as the rows before it do; a held step nobody has
   * answered yet is being worked on.
   */
  private holdShownRow(
    sessionId: string,
    shown: ExecutionRecord,
    hold: InputRequiredReason | undefined,
    scope: StateStoreOptions | undefined
  ): void {
    if (hold === undefined) return;
    const answered = this.records
      .queryBySession(sessionId, scope)
      .some((row) => row.nodeId === shown.nodeId && row.status !== 'working');
    if (answered) {
      this.records.settleOutcome(shown.executionId, stepOutcome(hold, Date.now()));
    }
  }
}
