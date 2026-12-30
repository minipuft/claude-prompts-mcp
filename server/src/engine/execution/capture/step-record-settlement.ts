// @lifecycle canonical - Writes a step's ledger row once the call's checks have said whether the run holds it.

import { reviewHolding } from './step-capture-service.js';

import type { Logger } from '#infra/logging/index.js';
import type { ExecutionRecordStore } from '#modules/chains/execution-record-store.js';
import type { InputRequiredReason } from '#shared/types/chain-execution.js';
import type { ChainSession, ChainSessionService } from '#shared/types/chain-session.js';
import type { StateStoreOptions } from '#shared/types/persistence.js';
import type { PromptRequestContext } from '../context/index.js';

/**
 * Whether the run holds step `nodeId`: an open review of it (or of an earlier step, which holds
 * the advance — {@link reviewHolding}), or a shell check that ran on it and has not passed (one
 * that has not run is only armed for the step's next answer). PURE.
 */
function holdOn(session: ChainSession, nodeId: string): InputRequiredReason | undefined {
  const review = session.reviews?.[nodeId] ?? reviewHolding(session, nodeId);
  if (review !== undefined) {
    const gateId = review.gateIds[0];
    return gateId === undefined
      ? { kind: 'awaiting_response' }
      : { kind: 'gate_review', gateId, attempt: review.attemptCount };
  }
  const check = session.pendingShellVerification;
  if (check?.nodeId !== nodeId || check.attemptCount === 0) return undefined;
  const { command } = check.shellVerify;
  return {
    kind: 'shell_verification',
    commands: [typeof command === 'string' ? command : command.join(' ')],
  };
}

/**
 * A step's answer is captured before the shell check, the gate review and the section check have
 * run on it, so the capture cannot say whether the step is done. Step-level writers queue their
 * row (`state.session.unsettledStepRecords`); the pipeline settles it here,
 * after its stages, under the id reserved when it was queued, so the ledger keeps the order in
 * which things happened.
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
    const queued = context.state.session.unsettledStepRecords ?? [];
    context.state.session.unsettledStepRecords = undefined;

    for (const { executionId, record } of queued) {
      const session = this.sessions.getSession(record.sessionId, scope);
      const hold =
        session === undefined || record.nodeId === undefined
          ? undefined
          : holdOn(session, record.nodeId);
      const { completedAt, ...base } = record;
      this.records.append(
        hold === undefined
          ? { ...base, status: 'completed', completedAt: completedAt ?? record.startedAt }
          : { ...base, status: 'input_required', inputRequired: hold },
        executionId
      );
    }

    const sessionId = context.sessionContext?.sessionId;
    if (sessionId !== undefined) this.correctEarlierRows(sessionId, scope);
  }

  /**
   * Bring a step's latest row back in line with the run when this call changed the hold without
   * writing a row for that step: the same answer resent after the checked file was fixed captures
   * nothing, and left alone the step would read as held for good. A cancelled or failed run keeps
   * what it last said — nothing on it was released, it was ended.
   */
  private correctEarlierRows(sessionId: string, scope: StateStoreOptions | undefined): void {
    const session = this.sessions.getSession(sessionId, scope);
    if (session === undefined) return;
    if (session.runStatus === 'cancelled' || session.runStatus === 'failed') return;

    for (const latest of this.records.queryLatestPerStep(sessionId, scope)) {
      if (latest.nodeId === undefined) continue;
      const hold = holdOn(session, latest.nodeId);
      const wronglyDone = latest.status === 'completed' && hold !== undefined;
      const wronglyHeld =
        latest.status === 'input_required' &&
        hold === undefined &&
        session.conversationPause === undefined;
      if (!wronglyDone && !wronglyHeld) continue;

      const at = Date.now();
      this.records.append({
        sessionId,
        chainId: session.chainId,
        nodeId: latest.nodeId,
        ...(latest.stepNumber !== undefined ? { stepNumber: latest.stepNumber } : {}),
        ...(latest.promptId !== undefined ? { promptId: latest.promptId } : {}),
        startedAt: at,
        ...(hold === undefined
          ? { status: 'completed', completedAt: at }
          : { status: 'input_required', inputRequired: hold }),
        ...(scope !== undefined ? { scope } : {}),
      });
    }
  }
}
