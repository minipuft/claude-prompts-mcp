// @lifecycle canonical - Writes the ledger rows that say a run ended, whichever call or action ended it.

import type { ExecutionRecordStore } from '#modules/chains/execution-record-store.js';
import type { ChainSessionService, RunTerminalFact } from '#shared/types/chain-session.js';

/** A run's end as its row needs it. A cleared run may have no telemetry to stamp. */
export type RunEnd = Omit<RunTerminalFact, 'telemetry'> & {
  readonly telemetry?: RunTerminalFact['telemetry'];
};

/**
 * Every run ends through one event of the session store (`onRunEnded`), or through `clear`, so the
 * run's own row is written from that fact rather than by a stage: a run finished by a verdict or a
 * skip answers before the formatting stage and was left with no row saying it ended.
 */
export class RunEndRecorder {
  constructor(private readonly records: ExecutionRecordStore) {}

  /**
   * A cancelled or failed run takes no further answer, so a step it left open ends as the run did.
   * A failed run's own row is written by the pipeline's error boundary, with the error.
   */
  record(sessionId: string, terminal: RunEnd): void {
    const { chainId, status, completedAt, promptId, scope, telemetry } = terminal;
    if (status !== 'completed') this.closeOpenSteps(sessionId, status, terminal);
    if (status === 'failed') return;
    this.records.append({
      sessionId,
      chainId,
      ...(promptId !== undefined ? { promptId } : {}),
      status,
      startedAt: completedAt,
      completedAt,
      ...(scope !== undefined ? { scope } : {}),
      ...telemetry,
    });
  }

  private closeOpenSteps(
    sessionId: string,
    status: 'cancelled' | 'failed',
    { completedAt, scope }: RunEnd
  ): void {
    const open = this.records
      .queryLatestPerStep(sessionId, scope)
      .filter((row) => row.status === 'working' || row.status === 'input_required');
    for (const { chainId, nodeId, stepNumber, promptId } of open) {
      const shownAt =
        nodeId === undefined ? undefined : this.records.shownAt(sessionId, nodeId, scope);
      this.records.append({
        sessionId,
        ...(chainId !== undefined ? { chainId } : {}),
        ...(nodeId !== undefined ? { nodeId } : {}),
        ...(stepNumber !== undefined ? { stepNumber } : {}),
        ...(promptId !== undefined ? { promptId } : {}),
        status,
        startedAt: shownAt ?? completedAt,
        completedAt,
        ...(scope !== undefined ? { scope } : {}),
      });
    }
  }
}

/**
 * Subscribe the ledger to the store's run-ended event. A removal carries no terminal fact and
 * writes nothing: a claimed run lives on elsewhere. `records` is read when a run ends, since the
 * ledger can be given its database after the store exists.
 */
export function recordRunEnds(
  sessions: Pick<ChainSessionService, 'onRunEnded'>,
  records: () => ExecutionRecordStore | null | undefined
): void {
  sessions.onRunEnded((sessionId, terminal) => {
    const store = records();
    if (terminal === undefined || store === null || store === undefined) return;
    new RunEndRecorder(store).record(sessionId, terminal);
  });
}
