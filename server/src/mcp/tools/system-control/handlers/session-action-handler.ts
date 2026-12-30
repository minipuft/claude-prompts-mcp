// @lifecycle canonical - Handler for chain session management operations.

import { ActionHandler } from '../core/action-handler-base.js';

import type { ChainSessionSummary, RunTerminalFact } from '#shared/types/chain-session.js';
import type { ChainSession, ToolResponse } from '#shared/types/index.js';

import { RunEndRecorder } from '#engine/execution/capture/run-end-records.js';
import { describePausedRun } from '#engine/execution/formatting/conversation-control-response.js';
import {
  formatRunStanding,
  isConversationPaused,
  isEndedStanding,
  runStandingOf,
} from '#shared/types/chain-session.js';
import { attemptInHand, formatAttempt } from '#shared/utils/attempt-number.js';
import { currentOrdinal, ordinalOf, totalOf } from '#shared/utils/node-order.js';

/** `clear` removes what a run needs to go on. The ledger is append-only and is not part of that. */
const RECORDS_KEPT = 'Its step records stay in `execution_history`.';

type LiveRun = Pick<ChainSessionSummary, 'sessionId' | 'chainId' | 'promptId'> & {
  readonly telemetry?: RunTerminalFact['telemetry'];
};

export class SessionActionHandler extends ActionHandler {
  async execute(args: any): Promise<ToolResponse> {
    const operation = args.operation || 'list';
    const manager = this.context.chainSessionStore;

    if (!manager) {
      throw new Error('Chain session manager not initialized');
    }

    switch (operation) {
      case 'list':
        return await this.listSessions(args);
      case 'clear':
        return await this.clearSession(args);
      case 'inspect':
        return await this.inspectSession(args);
      default:
        throw new Error(
          `Unknown session operation: ${operation}. Valid operations: list, clear, inspect`
        );
    }
  }

  /**
   * The conversation-paused run behind a session id, read the way a control names a run: no
   * promotion, no `lastActivity` bump. Undefined for any run that is not paused.
   */
  private pausedRun(sessionId: string, chainId: string): ChainSession | undefined {
    const store = this.context.chainSessionStore;
    if (store === undefined) {
      throw new Error('Chain session manager not initialized');
    }
    const run = store.getSessionByChainIdentifier(chainId, {
      ...this.requestScope,
      includeDormant: true,
      promoteDormant: false,
    });
    return run?.sessionId === sessionId && isConversationPaused(run) ? run : undefined;
  }

  private refuseClearOfPaused(id: string, runs: readonly ChainSession[]): ToolResponse {
    return this.createMinimalSystemResponse(
      `⚠️ **Nothing Cleared**: \`${id}\` selects ${runs.length} run(s) paused for conversation. ` +
        `A paused run is never cleared: abort it first, then clear. Nothing was removed.\n\n` +
        runs.map(describePausedRun).join('\n\n'),
      'session_clear'
    );
  }

  private async listSessions(args: any): Promise<ToolResponse> {
    const manager = this.context.chainSessionStore!;
    // Every retained run is listed, ended ones included (`clear` needs them), each under what it
    // is now. The caller's workspace only: a run started under one workspace header is not listed under
    // another (P4.131). `clear` below already reads through this scope.
    const sessions = manager.listActiveSessions(undefined, this.requestScope);

    if (sessions.length === 0) {
      return this.createMinimalSystemResponse(
        '📭 **No Active Sessions**\n\nThere are currently no active chain sessions.',
        'session_list'
      );
    }

    const ended = sessions.filter((session) => isEndedStanding(session.standing)).length;
    let response = `📋 **Sessions** (${sessions.length - ended} live, ${ended} ended)\n\n`;

    sessions.forEach((session) => {
      const startTime = new Date(session.startTime).toLocaleString();
      const lastActivity = new Date(session.lastActivity).toLocaleString();
      const promptInfo = session.promptId ? ` (\`${session.promptId}\`)` : '';

      response += `### Session: \`${session.sessionId}\`\n`;
      response += `**Chain**: \`${session.chainId}\`${promptInfo}\n`;
      response += `**Progress**: Step ${session.currentStep}/${session.totalSteps}\n`;
      const paused = this.pausedRun(session.sessionId, session.chainId);
      response += `**Status**: ${formatRunStanding(session.standing)}\n`;
      if (paused !== undefined) response += `${describePausedRun(paused)}\n`;

      if (args.show_details) {
        response += `**Started**: ${startTime}\n`;
        response += `**Last Activity**: ${lastActivity}\n`;
      }
      response += '\n';
    });

    if (!args.show_details) {
      response += `💡 Use 'show_details: true' for more information about each session.\n`;
    }

    response += `\n🔧 Clear sessions using: action="session", operation="clear", session_id="<id>"`;

    return this.createMinimalSystemResponse(response, 'session_list');
  }

  private async clearSession(args: any): Promise<ToolResponse> {
    const manager = this.context.chainSessionStore!;
    const sessionId = args.session_id;

    if (!sessionId) {
      throw new Error('session_id parameter is required for clear operation');
    }

    // Resolve which namespace the id belongs to BEFORE deleting anything.
    //
    // This used to be a try-then-fall-through: clear as a session id, and if that returned false,
    // clear every session for it as a chain id. A session id that was merely stale, mistyped, or
    // out of scope therefore escalated silently from "one session" to "every run of a chain" —
    // `clearSessionsForChain` additionally strips the run number and walks `getRunHistory`, so the
    // blast radius was every run the chain had ever produced. The handler reported success either
    // way, so nothing distinguished a precise clear from a chain-wide sweep after the fact.
    const sessions = manager.listActiveSessions(undefined, this.requestScope);
    const target = sessions.find((s) => s.sessionId === sessionId);
    const matchesSession = target !== undefined;
    const matchingChain = sessions.filter((s) => s.chainId === sessionId);

    if (matchesSession && matchingChain.length > 0) {
      return this.createMinimalSystemResponse(
        `⚠️ **Ambiguous ID**: \`${sessionId}\` names both a session and a chain.\n\n` +
          `Refusing rather than guessing which one you meant. Use \`operation: "list"\` to find ` +
          `the specific session id.`,
        'session_clear'
      );
    }

    if (target !== undefined) {
      const paused = this.pausedRun(sessionId, target.chainId);
      if (paused !== undefined) return this.refuseClearOfPaused(sessionId, [paused]);
      const live = this.liveRuns([target]);
      if (!(await manager.clearSession(sessionId, this.requestScope))) {
        return this.createMinimalSystemResponse(
          `⚠️ **Nothing Cleared**: the store did not remove \`${sessionId}\`. Nothing was removed.`,
          'session_clear'
        );
      }
      this.recordCleared(live);
      return this.createMinimalSystemResponse(
        `✅ **Session Cleared**: \`${sessionId}\`\n\nRun state and artifacts for this session have been removed. ${RECORDS_KEPT}`,
        'session_clear'
      );
    }

    if (matchingChain.length > 0) {
      const pausedRuns = matchingChain.flatMap((s) => this.pausedRun(s.sessionId, s.chainId) ?? []);
      if (pausedRuns.length > 0) return this.refuseClearOfPaused(sessionId, pausedRuns);
      const live = this.liveRuns(matchingChain);
      await manager.clearSessionsForChain(sessionId, this.requestScope);
      this.recordCleared(live);
      return this.createMinimalSystemResponse(
        `✅ **Chain Sessions Cleared**: \`${sessionId}\`\n\n` +
          `Run state for ${matchingChain.length} session(s) has been removed. ${RECORDS_KEPT}`,
        'session_clear'
      );
    }

    // Neither namespace matched. Previously this branch was unreachable — the chain-wide clear
    // absorbed it and reported success for an id that existed nowhere.
    return this.createMinimalSystemResponse(
      `⚠️ **Nothing Cleared**: \`${sessionId}\` matches no active session or chain in this ` +
        `workspace.\n\nUse \`operation: "list"\` to see what is active. Nothing was removed.`,
      'session_clear'
    );
  }

  /** The runs among `targets` still unfinished, with what their closing record needs. */
  private liveRuns(targets: readonly ChainSessionSummary[]): LiveRun[] {
    const manager = this.context.chainSessionStore;
    if (manager === undefined || this.context.executionRecordStore === undefined) return [];
    return targets
      .filter((run) => !isEndedStanding(run.standing))
      .map(({ sessionId, chainId, promptId }) => {
        const telemetry = manager.getRunTelemetry(sessionId, this.requestScope);
        return {
          sessionId,
          chainId,
          ...(promptId !== undefined ? { promptId } : {}),
          ...(telemetry !== undefined ? { telemetry } : {}),
        };
      });
  }

  /** Clearing an unfinished run ends it: its record says so, as an abort's does. */
  private recordCleared(runs: readonly LiveRun[]): void {
    const records = this.context.executionRecordStore;
    if (records === undefined) return;
    const recorder = new RunEndRecorder(records);
    const completedAt = Date.now();
    for (const { sessionId, ...run } of runs) {
      recorder.record(sessionId, {
        ...run,
        status: 'cancelled',
        completedAt,
        ...(this.requestScope !== undefined ? { scope: this.requestScope } : {}),
      });
    }
  }

  private async inspectSession(args: any): Promise<ToolResponse> {
    const manager = this.context.chainSessionStore!;
    const sessionId = args.session_id;

    if (!sessionId) {
      throw new Error('session_id parameter is required for inspect operation');
    }

    // Either name the list shows: the session id, else the chain id.
    const session =
      manager.getSession(sessionId, this.requestScope) ??
      manager.getSessionByChainIdentifier(sessionId, {
        ...this.requestScope,
        includeDormant: true,
        promoteDormant: false,
      });
    if (!session) {
      throw new Error(`Session not found: ${sessionId}`);
    }

    const context = manager.getChainContext(session.sessionId);

    let response = `🔍 **Session Inspection: \`${session.sessionId}\`**\n\n`;
    response += `**Chain ID**: \`${session.chainId}\`\n`;
    response += `**Prompt**: \`${session.blueprint?.parsedCommand?.promptId || 'unknown'}\`\n`;
    const total = totalOf(session.state.nodes);
    const step = Math.min(currentOrdinal(session.state.nodes, session.state.currentNodeId), total);
    response += `**Step**: ${step} / ${total}\n`;
    response += `**Status**: ${formatRunStanding(runStandingOf(session))}\n`;
    response += `**Started**: ${new Date(session.startTime).toLocaleString()}\n`;
    response += `**Last Activity**: ${new Date(session.lastActivity).toLocaleString()}\n`;
    response += `**Lifecycle**: \`${session.lifecycle}\`\n\n`;
    if (isConversationPaused(session)) response += `${describePausedRun(session)}\n\n`;

    // Every open review, by the node it grades: a run can hold one on the step it stands on, one
    // on a step it already left, and one per reported detached node, all at once.
    const reviews = Object.values(session.reviews ?? {});
    if (reviews.length > 0) {
      response += `### ⚠️ Open Reviews\n`;
      for (const review of reviews) {
        const step = ordinalOf(session.state.nodes, review.nodeId);
        response +=
          `- \`${review.nodeId}\` (step ${step}, ${review.kind}, ${review.phase}): ` +
          `gates ${review.gateIds.join(', ') || 'none'} · ` +
          `${formatAttempt(attemptInHand(review.attemptCount, review.maxAttempts), review.maxAttempts)}\n`;
      }
      response += '\n';
    }

    response += `### 📄 Context Variables\n`;
    const varNames = Object.keys(context).filter(
      (k) =>
        !['chain_run_id', 'chain_id', 'current_step', 'total_steps', 'execution_order'].includes(k)
    );

    if (varNames.length > 0) {
      varNames.forEach((name) => {
        const val = context[name];
        const displayVal =
          typeof val === 'string'
            ? val.substring(0, 100) + (val.length > 100 ? '...' : '')
            : JSON.stringify(val);
        response += `- \`${name}\`: ${displayVal}\n`;
      });
    } else {
      response += '_No custom variables stored._\n';
    }

    return this.createMinimalSystemResponse(response, 'session_inspect');
  }
}
