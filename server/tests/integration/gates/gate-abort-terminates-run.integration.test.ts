// @lifecycle test - gate_action:"abort" must end the run, not merely annotate it.
/** Real executor cancellation events with SQLite persistence; no transport/native claim. */

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  jest,
  test,
} from '@jest/globals';

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { UNKNOWN_INTERRUPT_GATE_ID } from '../../../src/engine/execution/pipeline/decisions/mutation/types.js';
import { createVerifyActiveStateStore } from '../../../src/engine/gates/shell/verify-active-state-store.js';
import { PromptExecutor } from '../../../src/mcp/tools/prompt-engine/core/prompt-executor.js';
import { HookRegistry } from '../../../src/infra/hooks/hook-registry.js';
import { McpNotificationEmitter } from '../../../src/infra/observability/notifications/mcp-notification-emitter.js';
import { SqliteEngine } from '../../../src/infra/database/index.js';
import { ChainSessionStore } from '../../../src/modules/chains/manager.js';
import { isRunComplete } from '../../../src/shared/types/chain-session.js';

import type { Logger } from '../../../src/infra/logging/index.js';
import type { McpNotificationServer } from '../../../src/infra/observability/notifications/mcp-notification-emitter.js';
import type { ChainSession } from '../../../src/shared/types/chain-session.js';
import type { ChainNode } from '../../../src/shared/types/chain-execution.js';

const createLogger = (): Logger =>
  ({
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  }) as unknown as Logger;

class StubTextReferenceStore {
  storeChainStepResult = jest.fn();
  buildChainVariables = jest.fn().mockReturnValue({});
  clearChainStepResults = jest.fn();
}

let logger: Logger;

const nodes = (...specs: Array<[string, string, string]>): ChainNode[] =>
  specs.map(([id, promptId, stepName]) => ({ id, promptId, stepName }));

describe('gate_action:"abort" terminates the run', () => {
  let tmpDir: string;
  let engine: SqliteEngine;
  const executors: PromptExecutor[] = [];
  const scope = { workspaceId: 'ws-gate-abort', organizationId: 'org-abort' };
  const extras = { _sdkExtra: { http: { authInfo: { extra: scope } } } };
  const newExecutor = async () => {
    const config = {
      // Abort reads request scope under the same identity policy stage 03 resolves runs with.
      getConfig: () => ({
        identity: {
          mode: 'permissive',
          allowPerRequestOverride: true,
          launchDefaults: { workspaceId: scope.workspaceId },
        },
      }),
      getTransportMode: () => 'streamable-http',
      getChainSessionConfig: () => undefined,
      getRuntimeStateDirectory: () => path.join(tmpDir, 'runtime-state'),
    };
    const textStore = new StubTextReferenceStore();
    const executor = new PromptExecutor(
      logger,
      {} as never,
      config as never,
      textStore as never,
      {} as never,
      undefined,
      undefined,
      engine
    );
    executor.setDatabasePort(engine);
    executors.push(executor);
    const store = executor.getChainSessionStore() as ChainSessionStore;
    await (store as unknown as { initPromise: Promise<void> }).initPromise;
    const hooks = new HookRegistry(logger);
    const failed = jest.spyOn(hooks, 'emitChainFailed');
    const emitter = new McpNotificationEmitter(logger);
    const sent = jest
      .fn<McpNotificationServer['notification']>()
      .mockImplementation(async () => {});
    emitter.setServer({ notification: sent });
    executor.setHookRegistry(hooks);
    executor.setNotificationEmitter(emitter);
    const pipeline = jest.spyOn(
      executor as unknown as { getPromptExecutionPipeline: () => unknown },
      'getPromptExecutionPipeline'
    );
    return { executor, store, failed, sent, pipeline, textStore };
  };

  const newStore = (): ChainSessionStore =>
    new ChainSessionStore(
      logger,
      new StubTextReferenceStore() as never,
      { cleanupIntervalMs: 60_000, defaultScope: { workspaceId: 'ws-gate-abort' } },
      engine
    );

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gate-abort-'));
    logger = createLogger();
    engine = await SqliteEngine.getInstance(logger, {
      dbPath: path.join(tmpDir, 'runtime-state', 'state.db'),
    });
    await engine.initialize();
  });

  afterAll(async () => {
    await engine.shutdown();
    try {
      await fs.rm(tmpDir, { recursive: true, force: true });
    } catch {
      // cleanup best-effort
    }
  });

  afterEach(async () => {
    for (const executor of executors.splice(0)) await executor.getChainSessionStore().cleanup();
    jest.restoreAllMocks();
  });

  beforeEach(() => {
    engine.run('DELETE FROM execution_records');
    engine.run('DELETE FROM chain_run_nodes');
    engine.run('DELETE FROM chain_runs');
    engine.run('DELETE FROM chain_sessions');
  });

  test.each(['active', 'blocking-unknown-paused', 'ordinary-review', 'detached-held'] as const)(
    'source fixture %s: canonical abort retains state and ends the run exactly once',
    async (state) => {
      const { executor, store, failed, sent, pipeline, textStore } = await newExecutor();
      const sessionId = `fixture-${state}`;
      const session = await store.createSession(
        sessionId,
        `chain-fixture-${state}#1`,
        3,
        { seededArtifact: `input-${state}` },
        {
          ...scope,
          nodes: nodes(['n1', 'a', 'Captured'], ['n2', 'b', 'Current'], ['n3', 'c', 'Detached']),
          blueprint: {
            parsedCommand: { promptId: 'fixture-owner', budget: { pauseOnBlocking: true } },
            executionPlan: {},
          },
        } as never
      );
      // These are persisted source fixtures, not runs driven through the pipeline.
      await store.updateSessionState(sessionId, 'n1', `fixture-output-${state}`);
      await store.completeStep(sessionId, 'n1');
      await store.advanceStep(sessionId, 'n1');
      if (state === 'blocking-unknown-paused') {
        await store.applyUnknownObservations(sessionId, 'n2', [
          {
            type: 'unknown_discovered',
            id: 'fixture-unknown',
            statement: 'Unresolved fixture',
            blocking: true,
            target_step_id: 'n2',
          },
        ]);
      }
      if (state === 'ordinary-review' || state === 'blocking-unknown-paused') {
        await store.setReview(sessionId, {
          nodeId: 'n2',
          kind: 'gate',
          phase: 'awaiting-verdict',
          combinedPrompt: 'Fixture hold',
          gateIds: [state === 'ordinary-review' ? 'fixture-gate' : UNKNOWN_INTERRUPT_GATE_ID],
          prompts: [],
          createdAt: 1,
          attemptCount: 0,
          maxAttempts: 2,
          previousResponse: `seeded-review-artifact-${state}`,
        });
        expect(store.getReview(sessionId, 'n2')?.attemptCount).toBe(0);
      }
      if (state === 'detached-held') {
        await store.markNodeSpawned(sessionId, 'n3');
        await store.advanceStep(sessionId, 'n2');
        await store.advanceStep(sessionId, 'n3');
        expect(session.state.currentNodeId).toBeNull();
        expect(session.state.stepStates?.get('n3')?.spawnedAt).toBeDefined();
        expect(session.state.stepStates?.get('n3')?.respondedAt).toBeUndefined();
      }
      expect(isRunComplete(session)).toBe(false);
      const preserved = (run: ChainSession) => ({
        nodes: run.state.nodes,
        currentNodeId: run.state.currentNodeId,
        stepStates: [...(run.state.stepStates ?? [])],
        executionOrder: run.executionOrder,
        originalArgs: run.originalArgs,
        reviews: run.reviews,
        unknownsLedger: run.unknownsLedger,
        blueprint: run.blueprint,
      });
      const before = structuredClone(preserved(session));
      const captureWrites = textStore.storeChainStepResult.mock.calls.length;
      const ended = jest.fn();
      store.onRunEnded(ended);
      const call = { chain_id: session.chainId, gate_action: 'abort' as const };
      expect(Object.keys(call).sort()).toEqual(['chain_id', 'gate_action']);
      if (state === 'active') {
        const active = createVerifyActiveStateStore(logger, {
          runtimeStateDir: path.join(tmpDir, 'runtime-state'),
        });
        await active.writeWorkflowState(
          { runSessionId: session.sessionId, scope: {} },
          {
            gateId: 'release',
            shellVerify: { command: 'false', loop: true },
            attemptCount: 1,
            maxAttempts: 5,
            previousResults: [],
          }
        );
        const db = new DatabaseSync(active.stateDbPath);
        const read = db.prepare('SELECT * FROM verify_active_state WHERE session_id = ?');
        try {
          // Re-file the row under the public chain id, as builds before the run-UUID key wrote it:
          // abort must still release a legacy-keyed row that names this run.
          db.prepare(
            "UPDATE verify_active_state SET session_id = ?, state_json = json_set(state_json, '$.sessionId', ?) WHERE session_id = ?"
          ).run(session.chainId, session.chainId, `workflow-run-${session.sessionId}`);
          expect(read.get(`workflow-run-${session.sessionId}`)).toBeUndefined();
          expect(read.get(session.chainId)).toBeDefined();
          db.exec(
            "CREATE TRIGGER deny_release BEFORE DELETE ON verify_active_state BEGIN SELECT RAISE(ABORT, 'release SQL failure'); END"
          );
          const incomplete = await executor.executePromptCommand(call, extras);
          expect(incomplete.isError).toBe(true);
          expect(JSON.stringify(incomplete.content)).toContain('release incomplete');
          expect(logger.warn).toHaveBeenCalledWith(
            '[PromptExecutor] Verify-loop release incomplete',
            expect.objectContaining({
              error: expect.objectContaining({ message: 'release SQL failure' }),
            })
          );
          expect(
            engine.queryOne('SELECT run_status FROM chain_runs WHERE session_id = ?', [sessionId])
          ).toEqual({ run_status: 'cancelled' });
          expect(read.get(session.chainId)).toBeDefined();
          db.exec('DROP TRIGGER deny_release');
          expect((await executor.executePromptCommand(call, extras)).isError).toBe(false);
          expect(read.get(session.chainId)).toBeUndefined();
        } finally {
          db.close();
        }
      }
      const result = await executor.executePromptCommand(call, extras);
      expect(result.isError).toBe(false);
      expect(pipeline).not.toHaveBeenCalled();
      expect(session.runStatus).toBe('cancelled');
      // Everything is kept but the word on a step the run left open, which ends with the run.
      const aborted = structuredClone(preserved(session));
      const { stepStates: keptStates, ...kept } = preserved(session);
      const { stepStates: heldStates, ...held } = before;
      expect(kept).toEqual(held);
      expect(keptStates.map(([id, { state: _state, ...rest }]) => [id, rest])).toEqual(
        heldStates.map(([id, { state: _state, ...rest }]) => [id, rest])
      );
      expect(keptStates.map(([, step]) => step.state)).not.toContain('working');
      expect(keptStates.map(([, step]) => step.state)).not.toContain('input_required');
      expect(
        engine.queryOne('SELECT run_status FROM chain_runs WHERE session_id = ?', [sessionId])
      ).toEqual({ run_status: 'cancelled' });
      expect(ended).toHaveBeenCalledWith(
        sessionId,
        expect.objectContaining({
          status: 'cancelled',
          chainId: session.chainId,
          completedAt: session.runCompletedAt,
          scope: expect.objectContaining(scope),
        })
      );
      expect((await executor.executePromptCommand(call, extras)).isError).toBe(false);
      expect(ended).toHaveBeenCalledTimes(1);
      expect(failed).toHaveBeenCalledTimes(1);
      expect(sent).toHaveBeenCalledTimes(1);
      expect(sent).toHaveBeenCalledWith({
        method: 'notifications/chain/complete',
        params: expect.objectContaining({ status: 'cancelled', chainId: session.chainId }),
      });
      expect(pipeline).not.toHaveBeenCalled();
      expect(textStore.storeChainStepResult).toHaveBeenCalledTimes(captureWrites);
      expect(textStore.clearChainStepResults).not.toHaveBeenCalled();
      expect(executor.getExecutionRecordStore()!.queryBySession(sessionId, scope)).toEqual([
        expect.objectContaining({ status: 'cancelled', chainId: session.chainId }),
      ]);
      const reader = newStore();
      try {
        await (reader as unknown as { initPromise: Promise<void> }).initPromise;
        const reloaded = reader.getSession(sessionId)!;
        expect(reloaded.runStatus).toBe('cancelled');
        expect(isRunComplete(reloaded)).toBe(true);
        expect(preserved(reloaded)).toEqual(aborted);
      } finally {
        await reader.cleanup();
      }
    }
  );

  test("a stopped server's run is recorded as ended by the executor's own port", async () => {
    const earlier = newStore();
    await earlier.createSession(
      'sess-left',
      'chain-left#1',
      2,
      {},
      {
        continuityScopeId: scope.workspaceId,
      }
    );
    await earlier.cleanup();
    // A PID Linux cannot hand out, so the owner reads as gone.
    engine.run("UPDATE chain_runs SET run_owner_pid = '2147483646' WHERE session_id = ?", [
      'sess-left',
    ]);

    // Built with the port and never given one again: the store removes the run while it starts.
    const executor = new PromptExecutor(
      logger,
      {} as never,
      {
        getConfig: () => ({ identity: { launchDefaults: {} } }),
        getTransportMode: () => 'stdio',
        getChainSessionConfig: () => undefined,
        getRuntimeStateDirectory: () => path.join(tmpDir, 'runtime-state'),
      } as never,
      new StubTextReferenceStore() as never,
      {} as never,
      undefined,
      undefined,
      engine
    );
    executors.push(executor);
    const store = executor.getChainSessionStore() as ChainSessionStore;
    await (store as unknown as { initPromise: Promise<void> }).initPromise;

    expect(
      engine.query('SELECT status, evidence_json FROM execution_records WHERE session_id = ?', [
        'sess-left',
      ])
    ).toEqual([{ status: 'cancelled', evidence_json: '{"endedBy":"server-stopped"}' }]);
  });

  test('an aborted run reads as complete, so the resume guard refuses it', async () => {
    const store = newStore();
    await store.createSession('sess-abort', 'chain-abort#1', 3, {}, {
      ...scope,
      blueprint: { parsedCommand: { promptId: 'chain-owner' }, executionPlan: {} },
      nodes: nodes(
        ['n1', 'prompt-a', 'Gather'],
        ['n2', 'prompt-b', 'Analyze'],
        ['n3', 'prompt-c', 'Report']
      ),
    } as never);

    // Mid-run: the guard in 13-session-stage would let this resume.
    expect(isRunComplete(store.getSession('sess-abort')!)).toBe(false);

    await store.cleanup();
    const { executor, store: loaded, failed, sent, pipeline } = await newExecutor();
    const stale = jest.spyOn(executor.getExecutionRecordStore()!, 'append');
    executor.setDatabasePort(engine); // The eager observer must read the current port.
    const result = await executor.executePromptCommand(
      { chain_id: 'chain-abort#1', gate_action: 'abort' },
      extras
    );
    expect(result.isError).toBe(false);
    expect(pipeline).not.toHaveBeenCalled();
    expect(stale).not.toHaveBeenCalled();
    const aborted = loaded.getSession('sess-abort')!;
    expect(aborted.runStatus).toBe('cancelled');
    expect(isRunComplete(aborted)).toBe(true);
    expect(
      engine.queryOne('SELECT run_status FROM chain_runs WHERE session_id = ?', ['sess-abort'])
    ).toEqual({ run_status: 'cancelled' });
    const rows = executor.getExecutionRecordStore()!.queryBySession('sess-abort', scope);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      status: 'cancelled',
      chainId: 'chain-abort#1',
      completedAt: aborted.runCompletedAt,
      startedAt: aborted.runCompletedAt,
      stepsPlanned: 3,
      promptId: 'chain-owner',
    });
    expect(rows[0]!.nodeId).toBeUndefined();
    expect(rows[0]!.stepNumber).toBeUndefined();
    expect(rows[0]!.evidence).toEqual({ endedBy: 'abort' });
    expect(rows[0]!.gateVerdicts).toEqual([]);
    expect(
      engine.queryOne(
        'SELECT tenant_id, workspace_id, node_id, step_number, evidence_json FROM execution_records'
      )
    ).toEqual({
      tenant_id: scope.organizationId,
      workspace_id: scope.workspaceId,
      node_id: null,
      step_number: null,
      evidence_json: JSON.stringify({ endedBy: 'abort' }),
    });
    await executor.executePromptCommand(
      { chain_id: 'chain-abort#1', gate_action: 'abort' },
      extras
    );
    expect(executor.getExecutionRecordStore()!.queryBySession('sess-abort', scope)).toHaveLength(1);
    expect(failed).toHaveBeenCalledTimes(1);
    expect(sent).toHaveBeenCalledTimes(1);
    expect(sent).toHaveBeenCalledWith({
      method: 'notifications/chain/complete',
      params: expect.objectContaining({ status: 'cancelled', chainId: 'chain-abort#1' }),
    });
  });

  test('the cancellation survives a cold load — it is persisted, not in-memory only', async () => {
    const writer = newStore();
    await writer.createSession('sess-cold', 'chain-abort#2', 2, {}, {
      ...scope,
      nodes: nodes(['n1', 'prompt-a', 'Gather'], ['n2', 'prompt-b', 'Report']),
    } as never);

    await writer.cleanup();
    const { executor } = await newExecutor();
    await executor.executePromptCommand({ chain_id: 'chain-abort#2', gate_action: 'abort' }, {});
    const record = executor.getExecutionRecordStore()!.queryBySession('sess-cold', scope)[0];
    expect(record).toMatchObject({ status: 'cancelled', stepsPlanned: 2 });
    expect(engine.queryOne('SELECT tenant_id, workspace_id FROM execution_records')).toEqual({
      // The abort named no organization, so the owner is the local tenant; the run's own
      // workspace isolates the record.
      tenant_id: 'local',
      workspace_id: scope.workspaceId,
    });

    const reader = newStore();
    await (reader as unknown as { initPromise: Promise<void> }).initPromise;

    const reloaded = reader.getSession('sess-cold');
    expect(reloaded).toBeDefined();
    expect(reloaded!.runStatus).toBe('cancelled');
    expect(isRunComplete(reloaded!)).toBe(true);
    await reader.cleanup();
  });

  test('a refused abort records nothing, and a clear records only the run it removed', async () => {
    const { executor, store } = await newExecutor();
    for (const status of ['completed', 'failed'] as const) {
      await store.createSession(status, `chain-${status}#1`, 1, {}, scope);
      await store.transitionRunStatus(status, status, scope);
      expect(
        (
          await executor.executePromptCommand(
            { chain_id: `chain-${status}#1`, gate_action: 'abort' },
            extras
          )
        ).isError
      ).toBe(true);
    }
    await store.createSession('other', 'chain-other#1', 1, {}, { workspaceId: 'other' });
    for (const chainId of ['chain-other#1', 'chain-missing#1']) {
      expect(
        (await executor.executePromptCommand({ chain_id: chainId, gate_action: 'abort' }, extras))
          .isError
      ).toBe(true);
    }
    expect(store.getSession('other', { workspaceId: 'other' })!.runStatus).toBe('working');
    await store.createSession('clear', 'chain-clear#1', 1, {}, scope);
    const ended = jest.fn();
    store.onRunEnded(ended);
    await store.clearSession('clear', scope, 'clear');
    expect(ended).toHaveBeenCalledWith('clear', expect.objectContaining({ status: 'cancelled' }));
    // The completed run has its own row, the cleared one was unfinished and reads cancelled, and
    // no refused abort left a row for the run it named.
    const rows = executor.getExecutionRecordStore()!.queryRecent(100, scope);
    expect(rows.map((row) => [row.sessionId, row.status])).toEqual([
      ['clear', 'cancelled'],
      ['completed', 'completed'],
    ]);
  });

  test.each(['persist', 'record'] as const)(
    '%s failure retains the established mutation policy',
    async (fault) => {
      const { executor, store, failed, sent } = await newExecutor();
      await store.createSession('fault', 'chain-fault#1', 1, {}, scope);
      const run = engine.run.bind(engine);
      const failure = jest.spyOn(engine, 'run').mockImplementation((sql, params) => {
        if (
          sql.includes(
            fault === 'persist' ? 'INSERT INTO chain_runs' : 'INSERT INTO execution_records'
          )
        )
          throw new Error('injected write failure');
        run(sql, params);
      });
      const call = executor.executePromptCommand(
        { chain_id: 'chain-fault#1', gate_action: 'abort' },
        extras
      );
      if (fault === 'persist') {
        await expect(call).rejects.toThrow('injected write failure');
        expect(store.getSession('fault')!.runStatus).toBe('working');
        expect(
          engine.queryOne('SELECT run_status FROM chain_runs WHERE session_id = ?', ['fault'])
        ).toEqual({ run_status: 'working' });
        expect(failed).not.toHaveBeenCalled();
        expect(sent).not.toHaveBeenCalled();
      } else {
        expect((await call).isError).toBe(false);
        expect(store.getSession('fault')!.runStatus).toBe('cancelled');
        expect(failed).toHaveBeenCalledTimes(1);
        expect(sent).toHaveBeenCalledTimes(1);
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining('Failed to append record')
        );
      }
      failure.mockRestore();
      expect(executor.getExecutionRecordStore()!.queryRecent(100, scope)).toEqual([]);
    }
  );
});
