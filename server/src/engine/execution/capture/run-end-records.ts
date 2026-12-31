// @lifecycle canonical - Writes the ledger rows that say a run ended, whichever call or action ended it.

import type { ExecutionRecordStore } from '#modules/chains/execution-record-store.js';
import type { ChainSessionService, RunTerminalFact } from '#shared/types/chain-session.js';
import type { StateStoreOptions } from '#shared/types/persistence.js';

import { buildIdentityScope } from '#shared/utils/request-identity-scope.js';

/**
 * A run that completes, is cancelled, or is removed unfinished tells the session store's
 * `onRunEnded` with the fact of its end, so the run's own row is written from that rather than by a
 * stage: a run finished by a verdict or a skip answers before the formatting stage and was left
 * with no row saying it ended.
 */
export class RunEndRecorder {
  constructor(private readonly records: ExecutionRecordStore) {}

  /**
   * A cancelled or failed run takes no further answer, so a step it left open ends as the run did.
   * A failed run's own row is written by the pipeline's error boundary, with the error.
   */
  record(sessionId: string, terminal: RunTerminalFact): void {
    const { chainId, status, completedAt, promptId, telemetry, endedBy } = terminal;
    const scope = this.scopeOfRun(sessionId, terminal.scope);
    if (status !== 'completed') this.closeOpenSteps(sessionId, status, { completedAt, scope });
    if (status === 'failed') return;
    this.records.append({
      sessionId,
      chainId,
      ...(promptId !== undefined ? { promptId } : {}),
      status,
      startedAt: completedAt,
      completedAt,
      ...(endedBy !== undefined ? { evidence: { endedBy } } : {}),
      ...(scope !== undefined ? { scope } : {}),
      ...telemetry,
    });
  }

  /**
   * Which workspace and organization the run belongs to. Most ends carry only the run's
   * continuity scope (no request scope reaches a completion or a removal), so the rest is read
   * from the rows the run's own requests wrote.
   */
  private scopeOfRun(
    sessionId: string,
    ended: StateStoreOptions | undefined
  ): StateStoreOptions | undefined {
    const earlier = this.records.queryBySession(sessionId, ended);
    const workspaceId =
      ended?.workspaceId ?? earlier.find((row) => row.workspaceId !== undefined)?.workspaceId;
    const organizationId =
      ended?.organizationId ??
      earlier.find((row) => row.organizationId !== undefined)?.organizationId;
    return buildIdentityScope({
      continuityScopeId: ended?.continuityScopeId,
      workspaceId,
      organizationId,
    });
  }

  private closeOpenSteps(
    sessionId: string,
    status: 'cancelled' | 'failed',
    { completedAt, scope }: { completedAt: number; scope: StateStoreOptions | undefined }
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
 * Subscribe the ledger to the store's run-ended event. An event with no terminal fact writes
 * nothing: the run had already ended, or another server claimed it and it lives on there.
 * `records` is read when a run ends, since the ledger can be given its database after the store
 * exists.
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
