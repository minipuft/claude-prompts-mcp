import { afterAll, beforeAll, describe, expect, jest, test } from '@jest/globals';

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { PromptRequestContext } from '../../../../src/engine/execution/context/prompt-request-context.js';
import { ShellVerificationStage } from '../../../../src/engine/execution/pipeline/stages/17-shell-verification-stage.js';
import { SqliteEngine } from '../../../../src/infra/database/index.js';
import { ChainSessionStore } from '../../../../src/modules/chains/manager.js';

import type {
  ShellVerifyExecutor,
  VerifyActiveStateStore,
} from '../../../../src/engine/gates/shell/index.js';
import type { GateEnhancementService } from '../../../../src/engine/gates/services/gate-enhancement-service.js';
import type { GateVerdictProcessor } from '../../../../src/engine/gates/services/gate-verdict-processor.js';
import type { ChainSessionService } from '../../../../src/shared/types/chain-session.js';
import type { Logger } from '../../../../src/infra/logging/index.js';

const createLogger = (): Logger => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
});

const createMockExecutor = (passed = true): ShellVerifyExecutor =>
  ({
    execute: jest.fn().mockResolvedValue({
      passed,
      exitCode: passed ? 0 : 1,
      stdout: passed ? 'ok' : '',
      stderr: passed ? '' : 'FAIL',
      timedOut: false,
      durationMs: 100,
    }),
  }) as unknown as ShellVerifyExecutor;

/**
 * Overrides take an already-configured mock (rather than a plain
 * return value) so a caller that needs `mockRejectedValue` can type it explicitly via
 * `jest.fn<VerifyActiveStateStore['releaseRunState']>()` — the bare `jest.fn()` calls below infer
 * `never` for their argument in this Jest/TS combination (pre-existing, not fixed here).
 */
const createMockStateManager = (
  overrides: Partial<Pick<VerifyActiveStateStore, 'writeWorkflowState' | 'releaseRunState'>> = {}
): VerifyActiveStateStore =>
  ({
    writeWorkflowState: overrides.writeWorkflowState ?? jest.fn().mockResolvedValue(undefined),
    releaseRunState: overrides.releaseRunState ?? jest.fn().mockResolvedValue('released'),
  }) as unknown as VerifyActiveStateStore;

const createMockSessionService = (): ChainSessionService =>
  ({
    setPendingShellVerification: jest.fn().mockResolvedValue(undefined),
    getPendingShellVerification: jest.fn().mockReturnValue(undefined),
    clearPendingShellVerification: jest.fn().mockResolvedValue(undefined),
    getSession: jest.fn().mockReturnValue(undefined),
    isStepComplete: jest.fn().mockReturnValue(false),
    // The store's namespace is unscoped here, so a run's stored scope is its continuity alone.
    getConversationControlScope: (continuityScopeId: string) => ({
      organizationId: null,
      workspaceId: null,
      continuityScopeId,
    }),
  }) as unknown as ChainSessionService;

/** The advance owner a released hold moves the run through (`GateVerdictProcessor`). */
const createAdvanceOwner = () => ({
  applyDeferredAdvance: jest
    .fn<GateVerdictProcessor['applyDeferredAdvance']>()
    .mockResolvedValue(undefined),
});

/** Opens the review of the step a release reaches (`GateEnhancementService`). */
const createReviewOpener = () => ({
  ensurePostAdvanceReview: jest
    .fn<GateEnhancementService['ensurePostAdvanceReview']>()
    .mockResolvedValue(undefined),
});

describe('ShellVerificationStage', () => {
  test('sets shellVerifyPassedForGates when verification passes with sourceGateIds', async () => {
    const executor = createMockExecutor(true);
    const stateManager = createMockStateManager();
    const stage = new ShellVerificationStage(
      executor,
      stateManager,
      createMockSessionService(),
      createAdvanceOwner(),
      createReviewOpener(),
      createLogger()
    );

    const context = new PromptRequestContext({ command: '>>chain', user_response: 'fixed code' });

    context.state.gates.pendingShellVerification = {
      gateId: 'gate-shell-test-suite',
      shellVerify: { command: 'npm test' },
      attemptCount: 1,
      maxAttempts: 5,
      previousResults: [],
      sourceGateIds: ['test-suite'],
    };

    await stage.execute(context);

    // Verification passed → shellVerifyPassedForGates should be set
    expect(context.state.gates.shellVerifyPassedForGates).toEqual(['test-suite']);
    // Pending verification should be cleared
    expect(context.state.gates.pendingShellVerification).toBeUndefined();
  });

  test('does NOT set shellVerifyPassedForGates for standalone :: verify (no sourceGateIds)', async () => {
    const executor = createMockExecutor(true);
    const stateManager = createMockStateManager();
    const stage = new ShellVerificationStage(
      executor,
      stateManager,
      createMockSessionService(),
      createAdvanceOwner(),
      createReviewOpener(),
      createLogger()
    );

    const context = new PromptRequestContext({ command: '>>chain', user_response: 'fixed code' });

    context.state.gates.pendingShellVerification = {
      gateId: 'shell-verify-inline',
      shellVerify: { command: 'echo ok' },
      attemptCount: 1,
      maxAttempts: 1,
      previousResults: [],
      // No sourceGateIds — standalone :: verify
    };

    await stage.execute(context);

    // No sourceGateIds → shellVerifyPassedForGates should NOT be set
    expect(context.state.gates.shellVerifyPassedForGates).toBeUndefined();
    expect(context.state.gates.pendingShellVerification).toBeUndefined();
  });

  test('does NOT set shellVerifyPassedForGates when verification fails', async () => {
    const executor = createMockExecutor(false);
    const stateManager = createMockStateManager();
    const stage = new ShellVerificationStage(
      executor,
      stateManager,
      createMockSessionService(),
      createAdvanceOwner(),
      createReviewOpener(),
      createLogger()
    );

    const context = new PromptRequestContext({ command: '>>chain', user_response: 'attempt fix' });

    context.state.gates.pendingShellVerification = {
      gateId: 'gate-shell-test-suite',
      shellVerify: { command: 'npm test' },
      attemptCount: 1,
      maxAttempts: 5,
      previousResults: [],
      sourceGateIds: ['test-suite'],
    };

    await stage.execute(context);

    // Failed → should NOT signal pass
    expect(context.state.gates.shellVerifyPassedForGates).toBeUndefined();
    // Pending verification should still exist (bounce-back)
    expect(context.state.gates.pendingShellVerification).toBeDefined();
  });

  test('skips when no pending shell verification exists', async () => {
    const executor = createMockExecutor(true);
    const stateManager = createMockStateManager();
    const stage = new ShellVerificationStage(
      executor,
      stateManager,
      createMockSessionService(),
      createAdvanceOwner(),
      createReviewOpener(),
      createLogger()
    );

    const context = new PromptRequestContext({ command: '>>chain' });
    // No pendingShellVerification set

    await stage.execute(context);

    expect(executor.execute as jest.Mock).not.toHaveBeenCalled();
    expect(context.state.gates.shellVerifyPassedForGates).toBeUndefined();
  });

  // P6.27: the command checks an answer, so it never runs on the render call, which carries none.
  describe('the render call runs nothing (P6.27)', () => {
    const inlineCheck = () => ({
      gateId: 'shell-verify-inline',
      shellVerify: { command: 'npm test' },
      attemptCount: 0,
      maxAttempts: 5,
      previousResults: [],
    });

    test('the render call runs no command, spends no attempt, and saves the check with no node', async () => {
      const executor = createMockExecutor(false);
      const sessionService = createMockSessionService();
      const stage = new ShellVerificationStage(
        executor,
        createMockStateManager(),
        sessionService,
        createAdvanceOwner(),
        createReviewOpener(),
        createLogger()
      );
      const context = new PromptRequestContext({ command: '>>chain :: verify:"npm test"' });
      context.state.session.resumeSessionId = 'test-session';
      context.state.gates.pendingShellVerification = inlineCheck();

      await stage.execute(context);

      expect(executor.execute).not.toHaveBeenCalled();
      expect(context.response).toBeUndefined();
      expect(context.state.gates.pendingShellVerification?.attemptCount).toBe(0);
      expect(sessionService.setPendingShellVerification).toHaveBeenCalledTimes(1);
      const [sessionId, saved] = (sessionService.setPendingShellVerification as jest.Mock).mock
        .calls[0] as [string, { attemptCount: number; nodeId?: string }];
      expect(sessionId).toBe('test-session');
      expect(saved.attemptCount).toBe(0);
      // No answer captured yet: the node is named by the call that captures one (P6.44's refusal)
      expect(saved.nodeId).toBeUndefined();
    });

    test('a loop arms under the run identity and scope; with no run it is refused', async () => {
      const stateManager = createMockStateManager();
      const stage = new ShellVerificationStage(
        createMockExecutor(false),
        stateManager,
        createMockSessionService(),
        createAdvanceOwner(),
        createReviewOpener(),
        createLogger()
      );
      const armed = new PromptRequestContext({ chain_id: 'chain-x#1' });
      armed.state.session.resumeSessionId = 'uuid-a';
      armed.state.identity.continuityScopeId = 'scope-a';
      const loopCheck = { ...inlineCheck(), shellVerify: { command: 'npm test', loop: true } };
      armed.state.gates.pendingShellVerification = loopCheck;
      await stage.execute(armed);
      expect(stateManager.writeWorkflowState).toHaveBeenCalledWith(
        { runSessionId: 'uuid-a', chainId: 'chain-x#1', scope: { continuityScopeId: 'scope-a' } },
        loopCheck
      );
      const orphan = new PromptRequestContext({ chain_id: 'chain-x#1' });
      orphan.state.gates.pendingShellVerification = loopCheck;
      await expect(stage.execute(orphan)).rejects.toThrow('no workflow run identity');
      expect(stateManager.writeWorkflowState).toHaveBeenCalledTimes(1);
    });

    test('control: the reply call restores the saved check and runs it once', async () => {
      const executor = createMockExecutor(false);
      const sessionService = createMockSessionService();
      (sessionService.getPendingShellVerification as jest.Mock).mockReturnValue(inlineCheck());
      const stage = new ShellVerificationStage(
        executor,
        createMockStateManager(),
        sessionService,
        createAdvanceOwner(),
        createReviewOpener(),
        createLogger()
      );
      const context = new PromptRequestContext({ chain_id: 'chain-test#1', user_response: 'done' });
      context.state.session.resumeSessionId = 'test-session';
      // The run captured this call's answer, so there is a step to grade
      context.state.session.capturedStep = { nodeId: 'node-1', ordinal: 1 };

      await stage.execute(context);

      expect(executor.execute).toHaveBeenCalledTimes(1);
      expect(context.state.gates.pendingShellVerification?.attemptCount).toBe(1);
      expect(JSON.stringify(context.response)).toContain('Attempt 1/5');
    });
  });

  // P6.57: a render call spends no attempt even when a `user_response` rides along.
  describe('a render call carrying an answer runs nothing (P6.57)', () => {
    const renderWithAnswer = () => {
      const executor = createMockExecutor(false);
      const sessionService = createMockSessionService();
      const stage = new ShellVerificationStage(
        executor,
        createMockStateManager(),
        sessionService,
        createAdvanceOwner(),
        createReviewOpener(),
        createLogger()
      );
      const context = new PromptRequestContext({
        command: '>>chain :: verify:"npm test"',
        user_response: 'an answer sent with the command',
      });
      context.state.session.resumeSessionId = 'test-session';
      context.state.gates.pendingShellVerification = {
        gateId: 'shell-verify-inline',
        shellVerify: { command: 'npm test' },
        attemptCount: 0,
        maxAttempts: 5,
        previousResults: [],
      };
      return { stage, context, executor, sessionService };
    };

    test('the run captured nothing: no command runs, the check is saved at attempt 0', async () => {
      const { stage, context, executor, sessionService } = renderWithAnswer();

      await stage.execute(context);

      expect(executor.execute).not.toHaveBeenCalled();
      expect(context.response).toBeUndefined();
      const [, saved] = (sessionService.setPendingShellVerification as jest.Mock).mock.calls[0] as [
        string,
        { attemptCount: number; nodeId?: string },
      ];
      expect(saved.attemptCount).toBe(0);
      expect(saved.nodeId).toBeUndefined();
    });

    test('control: the same call with a captured step runs the check once', async () => {
      const { stage, context, executor } = renderWithAnswer();
      context.state.session.capturedStep = { nodeId: 'node-1', ordinal: 1 };

      await stage.execute(context);

      expect(executor.execute).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(context.response)).toContain('Attempt 1/5');
    });
  });

  // P6.32: only a gate_action moves a spent check, and a gate_action acts at any attempt count.
  describe('the attempt limit holds without gate_action (P6.32)', () => {
    const failed = {
      passed: false,
      exitCode: 1,
      stdout: '',
      stderr: 'FAIL',
      timedOut: false,
      durationMs: 50,
      command: 'npm test',
    };
    const replyCall = (args: Record<string, unknown>) => {
      const context = new PromptRequestContext({ chain_id: 'chain-test#1', ...args });
      context.state.session.resumeSessionId = 'test-session';
      return context;
    };

    test('an answer after the attempts are spent re-renders the escalation and runs nothing', async () => {
      const executor = createMockExecutor(false);
      const sessionService = createMockSessionService();
      (sessionService.getPendingShellVerification as jest.Mock).mockReturnValue({
        gateId: 'shell-verify-inline',
        shellVerify: { command: 'npm test' },
        attemptCount: 2,
        maxAttempts: 2,
        previousResults: [failed, failed],
        nodeId: 'node-1',
      });
      const stage = new ShellVerificationStage(
        executor,
        createMockStateManager(),
        sessionService,
        createAdvanceOwner(),
        createReviewOpener(),
        createLogger()
      );
      const context = replyCall({ user_response: 'one more try' });

      await stage.execute(context);

      expect(executor.execute).not.toHaveBeenCalled();
      const text = JSON.stringify(context.response);
      expect(text).toContain('Maximum Attempts Reached');
      expect(text).toContain('**Last run:** attempt 2/2');
      expect(context.state.gates.pendingShellVerification?.attemptCount).toBe(2);
      expect(context.state.gates.pendingShellVerification?.previousResults).toHaveLength(2);
    });

    // P6.59: the re-render ran nothing, so it logs no failure and leaves the loop state alone.
    const spentLoopCheck = (attemptCount: number, previousResults: (typeof failed)[]) => {
      const executor = createMockExecutor(false);
      const sessionService = createMockSessionService();
      (sessionService.getPendingShellVerification as jest.Mock).mockReturnValue({
        gateId: 'shell-verify-inline',
        shellVerify: { command: 'npm test', loop: true },
        attemptCount,
        maxAttempts: 2,
        previousResults,
        nodeId: 'node-1',
      });
      const stateManager = createMockStateManager();
      const stage = new ShellVerificationStage(
        executor,
        stateManager,
        sessionService,
        createAdvanceOwner(),
        createReviewOpener(),
        createLogger()
      );
      const context = replyCall({ user_response: 'one more try' });
      const warn = jest.spyOn(context.diagnostics, 'warn');
      return { stage, context, executor, stateManager, warn };
    };
    const loggedFailure = (warn: { mock: { calls: unknown[][] } }): boolean =>
      warn.mock.calls.some((call) => call[1] === 'Shell verification FAILED');

    test('the escalation re-render logs no failure and keeps the loop state', async () => {
      const { stage, context, executor, stateManager, warn } = spentLoopCheck(2, [failed, failed]);

      await stage.execute(context);

      expect(executor.execute).not.toHaveBeenCalled();
      expect(JSON.stringify(context.response)).toContain('Maximum Attempts Reached');
      expect(context.state.gates.awaitingUserChoice).toBe(true);
      expect(loggedFailure(warn)).toBe(false);
      expect(stateManager.releaseRunState).not.toHaveBeenCalled();
    });

    test('control: the failing run that spends the last attempt logs the failure and clears the loop state', async () => {
      const { stage, context, executor, stateManager, warn } = spentLoopCheck(1, [failed]);

      await stage.execute(context);

      expect(executor.execute).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(context.response)).toContain('Maximum Attempts Reached');
      expect(loggedFailure(warn)).toBe(true);
      expect(stateManager.releaseRunState).toHaveBeenCalledWith('chain-test#1', 'test-session');
    });

    test('control: retry resets to 0/N, and the next answer runs the check', async () => {
      const executor = createMockExecutor(false);
      const sessionService = createMockSessionService();
      (sessionService.getPendingShellVerification as jest.Mock).mockReturnValue({
        gateId: 'shell-verify-inline',
        shellVerify: { command: 'npm test' },
        attemptCount: 2,
        maxAttempts: 2,
        previousResults: [failed, failed],
        nodeId: 'node-1',
      });
      const stage = new ShellVerificationStage(
        executor,
        createMockStateManager(),
        sessionService,
        createAdvanceOwner(),
        createReviewOpener(),
        createLogger()
      );

      const retried = replyCall({ gate_action: 'retry' });
      await stage.execute(retried);
      expect(JSON.stringify(retried.response)).toContain('**Next run:** attempt 1/2');
      const [, saved] = (sessionService.setPendingShellVerification as jest.Mock).mock.calls[0];
      (sessionService.getPendingShellVerification as jest.Mock).mockReturnValue(saved);

      const answered = replyCall({ user_response: 'fixed' });
      await stage.execute(answered);
      expect(executor.execute).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(answered.response)).toContain('Attempt 1/2');
    });

    test('skip sent with an answer before the attempts are spent acts on it and runs nothing', async () => {
      const executor = createMockExecutor(false);
      const sessionService = createMockSessionService();
      (sessionService.getPendingShellVerification as jest.Mock).mockReturnValue({
        gateId: 'shell-verify-inline',
        shellVerify: { command: 'npm test' },
        attemptCount: 1,
        maxAttempts: 3,
        previousResults: [failed],
        nodeId: 'node-1',
      });
      const advanceOwner = createAdvanceOwner();
      const stage = new ShellVerificationStage(
        executor,
        createMockStateManager(),
        sessionService,
        advanceOwner,
        createReviewOpener(),
        createLogger()
      );
      const context = replyCall({ user_response: 'my answer', gate_action: 'skip' });

      await stage.execute(context);

      expect(executor.execute).not.toHaveBeenCalled();
      expect(sessionService.clearPendingShellVerification).toHaveBeenCalled();
      const advanceCall = advanceOwner.applyDeferredAdvance.mock.calls[0];
      expect(advanceCall?.[0]).toBe(context);
      expect(advanceCall?.[1]).toEqual({
        sessionId: 'test-session',
        nodeId: 'node-1',
        reason: 'gate-skip',
      });
    });
  });

  // A check grades each step it was typed on: every step of a chain prompt, one step of an arrow
  // chain. A command that lists no check (these first cases) keeps the saved one.
  describe('the check stands again for the next step (P6.52)', () => {
    const passingRun = (standsOn: string | null) => {
      const sessionService = createMockSessionService();
      (sessionService.getPendingShellVerification as jest.Mock).mockReturnValue({
        nodeId: 'node-1',
      });
      (sessionService.getSession as jest.Mock).mockReturnValue({
        state: { currentNodeId: standsOn, nodes: [{ id: 'node-1' }, { id: 'node-2' }] },
      });
      const stateManager = createMockStateManager();
      const stage = new ShellVerificationStage(
        createMockExecutor(true),
        stateManager,
        sessionService,
        createAdvanceOwner(),
        createReviewOpener(),
        createLogger()
      );
      const context = new PromptRequestContext({
        chain_id: 'chain-test#1',
        user_response: 'fixed',
      });
      context.state.session.resumeSessionId = 'test-session';
      context.state.gates.pendingShellVerification = {
        gateId: 'shell-verify-inline',
        shellVerify: { command: 'npm test', loop: true },
        attemptCount: 2,
        maxAttempts: 5,
        previousResults: [],
        originalGoal: '>>chain',
      };
      return { stage, context, sessionService, stateManager };
    };

    test('a pass that moves the run to a later step re-arms it with a fresh budget and no node', async () => {
      const { stage, context, sessionService, stateManager } = passingRun('node-2');

      await stage.execute(context);

      const saves = (sessionService.setPendingShellVerification as jest.Mock).mock.calls;
      expect(saves).toHaveLength(1);
      const [, saved] = saves[0] as [string, Record<string, unknown>];
      expect(saved).toMatchObject({
        gateId: 'shell-verify-inline',
        attemptCount: 0,
        previousResults: [],
        maxAttempts: 5,
        originalGoal: '>>chain',
      });
      expect(saved['nodeId']).toBeUndefined();
      // The loop's Stop-hook state stands again rather than being cleared
      expect(stateManager.writeWorkflowState).toHaveBeenLastCalledWith(
        { runSessionId: 'test-session', chainId: 'chain-test#1', scope: {} },
        expect.objectContaining({ attemptCount: 0 })
      );
      expect(stateManager.releaseRunState).not.toHaveBeenCalled();
    });

    const typedOn = (gateId: string, command: string, ...nodeIds: string[]) => ({
      gateId,
      criteria: [],
      nodeIds,
      shellVerify: { command },
    });
    const withChecks = (context: PromptRequestContext, ...checks: unknown[]) => {
      context.parsedCommand = {
        promptId: 'chain',
        namedInlineGates: checks,
      } as unknown as PromptRequestContext['parsedCommand'];
    };

    test('a check typed on step one is cleared once the run stands on step two', async () => {
      const { stage, context, sessionService, stateManager } = passingRun('node-2');
      withChecks(context, typedOn('shell-verify-inline', 'npm test', 'node-1'));

      await stage.execute(context);

      expect(sessionService.clearPendingShellVerification).toHaveBeenCalled();
      expect(sessionService.setPendingShellVerification).not.toHaveBeenCalled();
      expect(stateManager.releaseRunState).toHaveBeenCalledWith('chain-test#1', 'test-session');
    });

    test('step two is armed with the check typed on it, not the one step one passed', async () => {
      const { stage, context, sessionService } = passingRun('node-2');
      withChecks(
        context,
        typedOn('shell-verify-inline', 'npm test', 'node-1'),
        typedOn('shell-verify-second', 'npm run lint', 'node-2')
      );

      await stage.execute(context);

      const saves = (sessionService.setPendingShellVerification as jest.Mock).mock.calls;
      expect(saves).toHaveLength(1);
      expect(saves[0]?.[1]).toMatchObject({
        gateId: 'shell-verify-second',
        shellVerify: { command: 'npm run lint' },
        attemptCount: 0,
      });
    });

    test('control: the pass that completes the run leaves the check cleared', async () => {
      const { stage, context, sessionService, stateManager } = passingRun(null);

      await stage.execute(context);

      expect(sessionService.clearPendingShellVerification).toHaveBeenCalled();
      expect(sessionService.setPendingShellVerification).not.toHaveBeenCalled();
      expect(stateManager.releaseRunState).toHaveBeenCalledWith('chain-test#1', 'test-session');
    });
  });

  /**
   * P6.53: the release asks the one hold derivation (`reviewHolding`, R14): an open review of an
   * EARLIER node holds the step the check passed, as it holds that step's capture. The check is
   * re-armed for the next answer instead of cleared, so the review's verdict moves the run and the
   * next answer is still checked.
   */
  describe('a passed check leaves its step to any review that holds it (P6.53)', () => {
    const passingOnStep2 = (reviews: Record<string, unknown>) => {
      const sessionService = createMockSessionService();
      (sessionService.getSession as jest.Mock).mockReturnValue({
        reviews,
        state: { currentNodeId: 'node-2', nodes: [{ id: 'node-1' }, { id: 'node-2' }] },
      });
      const advanceOwner = createAdvanceOwner();
      const stage = new ShellVerificationStage(
        createMockExecutor(true),
        createMockStateManager(),
        sessionService,
        advanceOwner,
        createReviewOpener(),
        createLogger()
      );
      const context = new PromptRequestContext({
        chain_id: 'chain-test#1',
        user_response: 'step 2',
      });
      context.state.session.resumeSessionId = 'test-session';
      context.state.session.capturedStep = { nodeId: 'node-2', ordinal: 2 };
      context.state.gates.pendingShellVerification = {
        gateId: 'shell-verify-inline',
        shellVerify: { command: 'npm test' },
        attemptCount: 0,
        maxAttempts: 5,
        previousResults: [],
      };
      return { stage, context, sessionService, advanceOwner };
    };

    test("step 1's open review holds step 2: nothing advances, the check stands for the next answer", async () => {
      const { stage, context, sessionService, advanceOwner } = passingOnStep2({
        'node-1': { nodeId: 'node-1', kind: 'gate', phase: 'awaiting-verdict' },
      });

      await stage.execute(context);

      expect(advanceOwner.applyDeferredAdvance).not.toHaveBeenCalled();
      const saves = (sessionService.setPendingShellVerification as jest.Mock).mock.calls;
      expect(saves).toHaveLength(1);
      const [, saved] = saves[0] as [string, Record<string, unknown>];
      expect(saved).toMatchObject({ attemptCount: 0, previousResults: [] });
      expect(saved['nodeId']).toBeUndefined();
    });

    test('control: with no review open the pass releases step 2', async () => {
      const { stage, context, advanceOwner } = passingOnStep2({});

      await stage.execute(context);

      const advanceCall = advanceOwner.applyDeferredAdvance.mock.calls[0];
      expect(advanceCall?.[0]).toBe(context);
      expect(advanceCall?.[1]).toEqual({
        sessionId: 'test-session',
        nodeId: 'node-2',
        reason: 'captured',
      });
    });
  });

  /**
   * P6.54: a review skipped while the check held its step decided a `gate-skip` advance that the
   * hold kept on the check (`heldAdvance`). The pass that releases the step applies that reason,
   * so the step is announced as skipped rather than `captured`/`passed`.
   */
  describe('the release applies the reason the hold kept (P6.54)', () => {
    const passingHeld = (heldAdvance?: { nodeId: string; reason: string }) => {
      const sessionService = createMockSessionService();
      (sessionService.getPendingShellVerification as jest.Mock).mockReturnValue({
        nodeId: 'node-1',
        ...(heldAdvance !== undefined ? { heldAdvance } : {}),
      });
      (sessionService.getSession as jest.Mock).mockReturnValue({
        state: { currentNodeId: 'node-1', nodes: [{ id: 'node-1' }, { id: 'node-2' }] },
      });
      const advanceOwner = createAdvanceOwner();
      const stage = new ShellVerificationStage(
        createMockExecutor(true),
        createMockStateManager(),
        sessionService,
        advanceOwner,
        createReviewOpener(),
        createLogger()
      );
      const context = new PromptRequestContext({
        chain_id: 'chain-test#1',
        user_response: 'fixed',
      });
      context.state.session.resumeSessionId = 'test-session';
      context.state.gates.pendingShellVerification = {
        gateId: 'shell-verify-inline',
        shellVerify: { command: 'npm test' },
        attemptCount: 1,
        maxAttempts: 5,
        previousResults: [],
      };
      return { stage, context, advanceOwner };
    };

    test('a held gate-skip is released as gate-skip', async () => {
      const { stage, context, advanceOwner } = passingHeld({
        nodeId: 'node-1',
        reason: 'gate-skip',
      });

      await stage.execute(context);

      const advanceCall = advanceOwner.applyDeferredAdvance.mock.calls[0];
      expect(advanceCall?.[0]).toBe(context);
      expect(advanceCall?.[1]).toEqual({
        sessionId: 'test-session',
        nodeId: 'node-1',
        reason: 'gate-skip',
      });
    });

    test('control: with no held reason the release is the capture', async () => {
      const { stage, context, advanceOwner } = passingHeld();

      await stage.execute(context);

      const advanceCall = advanceOwner.applyDeferredAdvance.mock.calls[0];
      expect(advanceCall?.[0]).toBe(context);
      expect(advanceCall?.[1]).toEqual({
        sessionId: 'test-session',
        nodeId: 'node-1',
        reason: 'captured',
      });
    });

    test('a failing re-run keeps the held reason on the re-saved check', async () => {
      const { context } = passingHeld({ nodeId: 'node-1', reason: 'gate-skip' });
      const sessionService = createMockSessionService();
      (sessionService.getPendingShellVerification as jest.Mock).mockReturnValue({
        nodeId: 'node-1',
        heldAdvance: { nodeId: 'node-1', reason: 'gate-skip' },
      });
      const stage = new ShellVerificationStage(
        createMockExecutor(false),
        createMockStateManager(),
        sessionService,
        createAdvanceOwner(),
        createReviewOpener(),
        createLogger()
      );

      await stage.execute(context);

      const [, saved] = (sessionService.setPendingShellVerification as jest.Mock).mock.calls[0] as [
        string,
        Record<string, unknown>,
      ];
      expect(saved).toMatchObject({
        nodeId: 'node-1',
        attemptCount: 2,
        heldAdvance: { nodeId: 'node-1', reason: 'gate-skip' },
      });
    });
  });

  describe('gate_action handling', () => {
    const createEscalatedContext = (gateAction: 'retry' | 'skip') => {
      const context = new PromptRequestContext({
        command: '>>chain',
        chain_id: 'chain-test#1',
        gate_action: gateAction,
      });

      // Set session ID so saveToSession/clearFromSession don't bail out
      context.state.session.resumeSessionId = 'test-session';

      context.state.gates.pendingShellVerification = {
        gateId: 'shell-verify-inline',
        shellVerify: { command: 'npm test' },
        attemptCount: 1,
        maxAttempts: 1, // Already at max
        previousResults: [
          {
            passed: false,
            exitCode: 1,
            stdout: '',
            stderr: 'FAIL',
            timedOut: false,
            durationMs: 50,
            command: 'npm test',
          },
        ],
      };

      return context;
    };

    test('gate_action: retry sets response with reset confirmation', async () => {
      const executor = createMockExecutor(true);
      const sessionService = createMockSessionService();
      const stage = new ShellVerificationStage(
        executor,
        createMockStateManager(),
        sessionService,
        createAdvanceOwner(),
        createReviewOpener(),
        createLogger()
      );

      const context = createEscalatedContext('retry');
      await stage.execute(context);

      // Should set a response (pipeline terminates)
      expect(context.response).toBeDefined();
      const text = context.response!.content[0].text;
      expect(text).toContain('Attempts Reset');
      expect(text).toContain('npm test');
      expect(text).toContain('**Next run:** attempt 1/1');

      // Should save reset state to session
      expect(sessionService.setPendingShellVerification).toHaveBeenCalled();

      // Should NOT execute the verification command
      expect(executor.execute).not.toHaveBeenCalled();
    });

    test('gate_action: skip releases the held step through the advance owner (R24)', async () => {
      const executor = createMockExecutor(true);
      const sessionService = createMockSessionService();
      (sessionService.getPendingShellVerification as jest.Mock).mockReturnValue({
        nodeId: 'node-1',
      });
      const advanceOwner = createAdvanceOwner();
      const stage = new ShellVerificationStage(
        executor,
        createMockStateManager(),
        sessionService,
        advanceOwner,
        createReviewOpener(),
        createLogger()
      );

      const context = createEscalatedContext('skip');
      await stage.execute(context);

      // No response: the pipeline continues and renders the step the run moved to
      expect(context.response).toBeUndefined();
      expect(context.state.gates.pendingShellVerification).toBeUndefined();
      expect(sessionService.clearPendingShellVerification).toHaveBeenCalled();
      const advanceCall = advanceOwner.applyDeferredAdvance.mock.calls[0];
      expect(advanceCall?.[0]).toBe(context);
      expect(advanceCall?.[1]).toEqual({
        sessionId: 'test-session',
        nodeId: 'node-1',
        reason: 'gate-skip',
      });
      expect(executor.execute).not.toHaveBeenCalled();
    });

    /**
     * Stage 16 opens the next step's review after its own advances; the advance a check held back
     * lands here, so this stage opens it. Without it a step judged by quoted evidence rendered with
     * no review and asked for the result and the verdict together, which is refused.
     */
    test.each([
      ['moves the run', 'node-2', 1],
      ['leaves it where it stood', 'node-1', 0],
    ])('a release that %s opens the review of the step it reached', async (_, reached, opened) => {
      const sessionService = createMockSessionService();
      (sessionService.getPendingShellVerification as jest.Mock).mockReturnValue({
        nodeId: 'node-1',
      });
      const advanceOwner = createAdvanceOwner();
      advanceOwner.applyDeferredAdvance.mockImplementation(async (moved) => {
        moved.sessionContext = { ...moved.sessionContext!, currentNodeId: reached };
      });
      const reviewOpener = createReviewOpener();
      const stage = new ShellVerificationStage(
        createMockExecutor(true),
        createMockStateManager(),
        sessionService,
        advanceOwner,
        reviewOpener,
        createLogger()
      );
      const context = createEscalatedContext('skip');
      context.sessionContext = {
        sessionId: 'test-session',
        isChainExecution: true,
        currentStep: 1,
        currentNodeId: 'node-1',
        totalSteps: 2,
      };

      await stage.execute(context);

      expect(reviewOpener.ensurePostAdvanceReview).toHaveBeenCalledTimes(opened);
    });

    /**
     * P6.56: one call acts once. When the step's exhausted review already answered this call's
     * `gate_action` (stage 16), the check does not act on it too: it keeps holding the step.
     */
    test('P6.56: a skip the step review answered leaves the check holding the step, named', async () => {
      const sessionService = createMockSessionService();
      (sessionService.getPendingShellVerification as jest.Mock).mockReturnValue({
        nodeId: 'node-1',
      });
      const advanceOwner = createAdvanceOwner();
      const stage = new ShellVerificationStage(
        createMockExecutor(true),
        createMockStateManager(),
        sessionService,
        advanceOwner,
        createReviewOpener(),
        createLogger()
      );
      const context = createEscalatedContext('skip');
      context.state.gates.gateActionAnsweredReview = true;

      await stage.execute(context);

      expect(advanceOwner.applyDeferredAdvance).not.toHaveBeenCalled();
      expect(sessionService.clearPendingShellVerification).not.toHaveBeenCalled();
      expect(context.state.gates.pendingShellVerification).toBeDefined();
      expect(JSON.stringify(context.response)).toContain('Shell Verification — Still Pending');
    });

    test('P6.56: a retry the step review answered resets nothing on the check', async () => {
      const sessionService = createMockSessionService();
      const stage = new ShellVerificationStage(
        createMockExecutor(true),
        createMockStateManager(),
        sessionService,
        createAdvanceOwner(),
        createReviewOpener(),
        createLogger()
      );
      const context = createEscalatedContext('retry');
      context.state.gates.gateActionAnsweredReview = true;

      await stage.execute(context);

      expect(context.state.gates.pendingShellVerification?.attemptCount).toBe(1);
      expect(sessionService.setPendingShellVerification).not.toHaveBeenCalled();
      expect(context.response).toBeUndefined();
    });

    test('gate_action: skip with no captured answer is refused by name and keeps the check', async () => {
      const executor = createMockExecutor(true);
      const sessionService = createMockSessionService();
      const advanceOwner = createAdvanceOwner();
      const stage = new ShellVerificationStage(
        executor,
        createMockStateManager(),
        sessionService,
        advanceOwner,
        createReviewOpener(),
        createLogger()
      );

      const context = createEscalatedContext('skip');
      await stage.execute(context);

      expect(JSON.stringify(context.response)).toContain(
        'nothing to skip past on step 1; answer it first'
      );
      expect(sessionService.clearPendingShellVerification).not.toHaveBeenCalled();
      expect(sessionService.setPendingShellVerification).toHaveBeenCalled();
      expect(advanceOwner.applyDeferredAdvance).not.toHaveBeenCalled();
      expect(executor.execute).not.toHaveBeenCalled();
    });
  });

  // OQ-10: VerifyActiveStateStore.writeWorkflowState/releaseRunState throw on a persistence failure
  // instead of logging and swallowing it. These tests prove the stage is not a second place
  // that catches — the failure must reach whatever awaits `stage.execute()` (in production,
  // the pipeline's single error boundary), not be absorbed here and reported as a pass.
  describe('verify-loop persistence failures propagate, not get swallowed', () => {
    test('a writeWorkflowState failure while arming the loop propagates out of execute()', async () => {
      const executor = createMockExecutor(true);
      const stateManager = createMockStateManager({
        writeWorkflowState: jest
          .fn<VerifyActiveStateStore['writeWorkflowState']>()
          .mockRejectedValue(
            new Error('Failed to arm verify-loop state for session test-session: disk full')
          ),
      });
      const stage = new ShellVerificationStage(
        executor,
        stateManager,
        createMockSessionService(),
        createAdvanceOwner(),
        createReviewOpener(),
        createLogger()
      );

      const context = new PromptRequestContext({ command: '>>chain', user_response: 'fixed code' });
      context.state.session.resumeSessionId = 'test-session';
      context.state.gates.pendingShellVerification = {
        gateId: 'shell-verify-inline',
        shellVerify: { command: 'npm test', loop: true },
        attemptCount: 1,
        maxAttempts: 5,
        previousResults: [],
      };

      // The caller (here, the test itself standing in for the pipeline) receives the
      // failure as a rejection rather than the stage returning a normal (misleading) result.
      await expect(stage.execute(context)).rejects.toThrow(/could not be armed|Failed to arm/);

      // Not run: the write failure happens before the command executes.
      expect(executor.execute).not.toHaveBeenCalled();
    });

    test('a clearState failure on verification pass propagates out of execute()', async () => {
      const executor = createMockExecutor(true);
      const stateManager = createMockStateManager({
        releaseRunState: jest
          .fn<VerifyActiveStateStore['releaseRunState']>()
          .mockRejectedValue(
            new Error('Failed to clear verify-loop state for session test-session: disk full')
          ),
      });
      const stage = new ShellVerificationStage(
        executor,
        stateManager,
        createMockSessionService(),
        createAdvanceOwner(),
        createReviewOpener(),
        createLogger()
      );

      const context = new PromptRequestContext({ command: '>>chain', user_response: 'fixed code' });
      context.state.session.resumeSessionId = 'test-session';
      context.state.session.capturedStep = { nodeId: 'node-1', ordinal: 1 };
      context.state.gates.pendingShellVerification = {
        gateId: 'shell-verify-inline',
        shellVerify: { command: 'npm test', loop: true },
        attemptCount: 1,
        maxAttempts: 5,
        previousResults: [],
      };

      // The stage must not report the pass while the loop record is left stale — the
      // rejection is what tells the caller the clear did not happen.
      await expect(stage.execute(context)).rejects.toThrow(/could not be cleared|Failed to clear/);
    });

    test('a clearState failure on escalation propagates instead of returning the escalation reply', async () => {
      const executor = createMockExecutor(false);
      const stateManager = createMockStateManager({
        releaseRunState: jest
          .fn<VerifyActiveStateStore['releaseRunState']>()
          .mockRejectedValue(
            new Error('Failed to clear verify-loop state for session test-session: disk full')
          ),
      });
      const stage = new ShellVerificationStage(
        executor,
        stateManager,
        createMockSessionService(),
        createAdvanceOwner(),
        createReviewOpener(),
        createLogger()
      );

      const context = new PromptRequestContext({
        command: '>>chain',
        user_response: 'attempt fix',
      });
      context.state.session.resumeSessionId = 'test-session';
      context.state.session.capturedStep = { nodeId: 'node-1', ordinal: 1 };
      context.state.gates.pendingShellVerification = {
        gateId: 'shell-verify-inline',
        shellVerify: { command: 'npm test', loop: true },
        attemptCount: 4, // next failure reaches maxAttempts → escalation path
        maxAttempts: 5,
        previousResults: [],
      };

      // Before this fix, the escalation reply below would have been returned to the
      // caller — claiming the loop was handled — while verify-state.db still said
      // otherwise. Now the reply never forms; the failure does instead.
      await expect(stage.execute(context)).rejects.toThrow(/could not be cleared|Failed to clear/);
      expect(context.response).toBeUndefined();
    });
  });

  // R-V3: one run has one scope. The request's organization falls back to its workspace, while the
  // run is stored with the organization the store was given (none), and the Stop hook compares the
  // loop row's scope to the run's exactly. Real store, real schema: the row must carry the scope
  // the registry wrote to `chain_runs` and projected to `chain_sessions`, not the request's.
  describe("the loop row records the run's stored scope, not the request's (R-V3)", () => {
    let tmpDir: string;
    let engine: SqliteEngine;
    let store: ChainSessionStore;

    beforeAll(async () => {
      tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'verify-loop-scope-'));
      engine = await SqliteEngine.getInstance(createLogger(), {
        dbPath: path.join(tmpDir, 'runtime-state', 'state.db'),
      });
      await engine.initialize();
      store = new ChainSessionStore(
        createLogger(),
        { buildChainVariables: jest.fn().mockReturnValue({}) } as never,
        { cleanupIntervalMs: 60_000, defaultScope: { workspaceId: 'cwd' } },
        engine
      );
    });

    afterAll(async () => {
      await store.cleanup();
      await engine.shutdown();
      await fs.rm(tmpDir, { recursive: true, force: true });
    });

    test('a request scoped with an organization arms the row under the stored run scope', async () => {
      const requestScope = { continuityScopeId: 'cwd', workspaceId: 'cwd', organizationId: 'cwd' };
      const run = await store.createSession(
        'uuid-live',
        'chain-live#1',
        2,
        {},
        {
          ...requestScope,
          nodes: [
            { id: 'n1', promptId: 'p', stepName: 'One' },
            { id: 'n2', promptId: 'p', stepName: 'Two' },
          ],
        }
      );
      const stateManager = createMockStateManager();
      const stage = new ShellVerificationStage(
        createMockExecutor(false),
        stateManager,
        store,
        createAdvanceOwner(),
        createReviewOpener(),
        createLogger()
      );
      const context = new PromptRequestContext({ chain_id: run.chainId });
      context.state.session.resumeSessionId = 'uuid-live';
      context.state.identity.continuityScopeId = 'cwd';
      context.state.identity.context = { organizationId: 'cwd', workspaceId: 'cwd' } as never;
      context.state.gates.pendingShellVerification = {
        gateId: 'shell-verify-inline',
        shellVerify: { command: 'false', loop: true },
        attemptCount: 0,
        maxAttempts: 5,
        previousResults: [],
      };
      // Precondition: the request scope carries the organization the run is stored without.
      expect(context.getScopeOptions()).toEqual(requestScope);

      await stage.execute(context);

      const [identity] = (stateManager.writeWorkflowState as jest.Mock).mock.calls[0] as [
        { runSessionId: string; scope: Record<string, unknown> },
      ];
      const [stored] = engine.query<{
        organization_id: string | null;
        workspace_id: string | null;
      }>('SELECT organization_id, workspace_id FROM chain_runs WHERE session_id = ?', [
        'uuid-live',
      ]);
      const [projected] = engine.query<{
        organization_id: string | null;
        workspace_id: string | null;
        continuity_scope_id: string;
      }>(
        'SELECT organization_id, workspace_id, continuity_scope_id FROM chain_sessions WHERE chain_id = ?',
        [run.chainId]
      );
      expect(stored).toEqual({ organization_id: null, workspace_id: 'cwd' });
      expect(projected).toEqual({ ...stored, continuity_scope_id: 'cwd' });
      expect(identity.runSessionId).toBe('uuid-live');
      expect(identity.scope).toEqual({
        continuityScopeId: projected?.continuity_scope_id,
        workspaceId: projected?.workspace_id,
      });
    });
  });
});
