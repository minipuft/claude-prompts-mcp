// @lifecycle canonical - Settles the status of a call's step rows once its checks have said whether the run holds them.

import { holdOn, stepOutcome } from './step-capture-service.js';

import type { Logger } from '#infra/logging/index.js';
import type { ExecutionRecordStore } from '#modules/chains/execution-record-store.js';
import type { ExecutionRecord, InputRequiredReason } from '#shared/types/chain-execution.js';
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
  return hold !== undefined || session.conversationPause !== undefined;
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
   */
  settle(context: PromptRequestContext): void {
    try {
      this.settleRows(context);
    } catch (error) {
      this.logger.warn(
        `[StepRecordSettlement] Failed to settle step records: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
  }

  private settleRows(context: PromptRequestContext): void {
    const scope = context.getScopeOptions();
    const written = context.state.session.unsettledStepRecords ?? [];
    context.state.session.unsettledStepRecords = undefined;

    for (const { executionId, sessionId, nodeId, capturedAt } of written) {
      const session = this.sessions.getSession(sessionId, scope);
      if (session === undefined) continue;
      this.records.settleOutcome(executionId, stepOutcome(holdOn(session, nodeId), capturedAt));
    }

    const sessionId = context.sessionContext?.sessionId;
    if (sessionId !== undefined) this.correctEarlierRows(context, sessionId, scope);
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
        this.appendCorrection(context, session, latest, hold);
      }
    }
  }

  /** The row that says what the run holds now, for a step this call wrote no row for. */
  private appendCorrection(
    context: PromptRequestContext,
    session: ChainSession,
    latest: ExecutionRecord,
    hold: InputRequiredReason | undefined
  ): void {
    const scope = context.getScopeOptions();
    const released = context.state.session.releasedStep;
    const at = Date.now();
    this.records.append(
      {
        sessionId: session.sessionId,
        chainId: session.chainId,
        ...(latest.nodeId !== undefined ? { nodeId: latest.nodeId } : {}),
        ...(latest.stepNumber !== undefined ? { stepNumber: latest.stepNumber } : {}),
        ...(latest.promptId !== undefined ? { promptId: latest.promptId } : {}),
        startedAt: at,
        ...stepOutcome(hold, at),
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
