// @lifecycle test - Every way a run ends cancelled or is removed leaves the same account.
/**
 * A real `ChainSessionStore` on the real `SqliteEngine` schema, with the ledger subscribed as the
 * server subscribes it. One case per {@link RunEndCause}: the run's own history row names the
 * cause, its open step ends with it, and a removed run is reported to the removed-run listeners.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { recordRunEnds } from '../../../src/engine/execution/capture/run-end-records.js';
import { SqliteEngine } from '../../../src/infra/database/index.js';
import { ExecutionRecordStore } from '../../../src/modules/chains/execution-record-store.js';
import { ChainSessionStore } from '../../../src/modules/chains/manager.js';
import { isOwnerKnownGone, PROCESS_SPACE } from '../../../src/modules/chains/owner-liveness.js';

import type { Logger } from '../../../src/infra/logging/index.js';
import type { RunEndCause } from '../../../src/shared/types/chain-execution.js';

const SCOPE = { continuityScopeId: 'alpha' };
/** A PID Linux cannot hand out (above `pid_max`), so `process.kill(pid, 0)` answers ESRCH. */
const DEAD_PID = '2147483646';

const logger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() } as Logger;

describe('a run that ends cancelled or is removed', () => {
  let tmpDir: string;
  let engine: SqliteEngine;
  let records: ExecutionRecordStore;
  let store: ChainSessionStore;
  let removed: string[];
  const stores: ChainSessionStore[] = [];

  /** A store wired as the server wires one: the ledger subscribed before initialization ends. */
  const newStore = async (): Promise<ChainSessionStore> => {
    const made = new ChainSessionStore(
      logger,
      { clearChainStepResults: jest.fn() } as never,
      { cleanupIntervalMs: 60_000 },
      engine
    );
    recordRunEnds(made, () => records);
    made.onSessionCleared((sessionId) => {
      removed.push(sessionId);
    });
    stores.push(made);
    await (made as unknown as { initPromise: Promise<void> }).initPromise;
    return made;
  };

  /** A two-step run standing on step 1, shown and unanswered. */
  const startRun = async (sessionId: string, chainId: string, scope = SCOPE): Promise<void> => {
    await store.createSession(sessionId, chainId, 2, {}, scope);
    await store.setStepState(sessionId, 'n1', 'rendered');
    records.append({ sessionId, chainId, nodeId: 'n1', stepNumber: 1, status: 'working', scope });
  };

  const endRows = (sessionId: string) =>
    records
      .queryBySession(sessionId, SCOPE)
      .filter((row) => row.nodeId === undefined)
      .map((row) => [row.status, row.evidence?.endedBy]);
  const openStep = (sessionId: string) =>
    records.queryLatestPerStep(sessionId, SCOPE).map((row) => row.status);
  const nodeRows = (sessionId: string) =>
    engine
      .query<{ milestone: string | null }>(
        'SELECT milestone FROM chain_run_nodes WHERE session_id = ? ORDER BY position',
        [sessionId]
      )
      .map((row) => row.milestone);

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'run-removal-'));
    engine = await SqliteEngine.getInstance(logger, {
      dbPath: path.join(tmpDir, 'runtime-state', 'state.db'),
    });
    await engine.initialize();
    records = new ExecutionRecordStore(engine, logger);
  });

  beforeEach(async () => {
    for (const made of stores.splice(0)) await made.cleanup();
    for (const table of ['chain_run_nodes', 'chain_runs', 'chain_sessions', 'execution_records']) {
      engine.run(`DELETE FROM ${table}`);
    }
    removed = [];
    store = await newStore();
  });

  afterAll(async () => {
    for (const made of stores.splice(0)) await made.cleanup();
    await engine.shutdown();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  /** A `Record`, so a new cause does not typecheck until it has a case here. */
  const END_A_RUN: Record<RunEndCause, (sessionId: string) => Promise<unknown>> = {
    abort: (sessionId) => store.cancelChain(sessionId, SCOPE),
    clear: () => store.clearSessionsForChain('chain-end#1', SCOPE),
    idle: async (sessionId) => {
      store.getSession(sessionId, SCOPE)!.lastActivity = 0;
      await store.cleanupStaleSessions();
    },
    'run-limit': async () => {
      for (let run = 2; run <= 11; run += 1) await startRun(`sess-${run}`, `chain-end#${run}`);
    },
    'server-stopped': async () => {
      engine.run('UPDATE chain_runs SET run_owner_pid = ?', [DEAD_PID]);
      await newStore();
    },
  };

  test.each(Object.keys(END_A_RUN) as RunEndCause[])('by %s says so', async (cause) => {
    await startRun('sess-1', 'chain-end#1');
    expect(endRows('sess-1')).toEqual([]);

    await END_A_RUN[cause]('sess-1');

    expect(endRows('sess-1')).toEqual([['cancelled', cause]]);
    expect(openStep('sess-1')).toEqual(['cancelled']);
    // Abort keeps the run and its rows; every other way removes them, and says it did.
    expect(nodeRows('sess-1')).toEqual(cause === 'abort' ? ['cancelled', null] : []);
    expect(removed).toEqual(cause === 'abort' ? [] : ['sess-1']);
  });

  test('a run that had ended is removed without a second end row', async () => {
    await startRun('sess-1', 'chain-end#1');
    await store.cancelChain('sess-1', SCOPE);

    await store.clearSession('sess-1', SCOPE, 'clear');

    expect(endRows('sess-1')).toEqual([['cancelled', 'abort']]);
    expect(removed).toEqual(['sess-1']);
  });

  test('a run that fails ends its open step as failed, in the run table and the history', async () => {
    await startRun('sess-1', 'chain-end#1');

    await store.transitionRunStatus('sess-1', 'failed', SCOPE);

    expect(nodeRows('sess-1')).toEqual(['failed', null]);
    expect(openStep('sess-1')).toEqual(['failed']);
  });

  test('abort ends a step whose answer a review still holds', async () => {
    await startRun('sess-1', 'chain-end#1');
    await store.setStepState('sess-1', 'n1', 'completed');
    await store.setPendingGateReview('sess-1', {
      nodeId: 'n1',
      combinedPrompt: 'review it',
      gateIds: ['code-quality'],
      prompts: [],
      createdAt: Date.now(),
      attemptCount: 0,
      maxAttempts: 2,
    });

    await store.cancelChain('sess-1', SCOPE);

    expect(nodeRows('sess-1')).toEqual(['cancelled', null]);
  });

  test('the limit of runs per chain is counted per workspace', async () => {
    const other = { continuityScopeId: 'beta' };
    await startRun('sess-alpha', 'chain-end#1');
    for (let run = 2; run <= 13; run += 1) {
      await startRun(`sess-beta-${run}`, `chain-end#${run}`, other);
    }

    expect(store.getSession('sess-alpha', SCOPE)).toBeDefined();
    expect(removed).toEqual(['sess-beta-2', 'sess-beta-3']);
  });

  test('two servers starting over the same leftovers report each run once', async () => {
    await startRun('sess-1', 'chain-end#1');
    engine.run('UPDATE chain_runs SET run_owner_pid = ?', [DEAD_PID]);

    await newStore();
    await newStore();

    expect(endRows('sess-1')).toEqual([['cancelled', 'server-stopped']]);
  });

  /**
   * A run owned by a dead number, written somewhere this server cannot look: the run's row goes, as
   * any stopped server's does, but nothing says it ended.
   */
  const leftBy = async (space: (mine: string) => string): Promise<void> => {
    await startRun('sess-1', 'chain-end#1');
    engine.run(
      `UPDATE chain_runs SET run_owner_pid = ?, state = json_set(state, '$.ownerSpace', ?)`,
      [DEAD_PID, space(PROCESS_SPACE ?? '')]
    );
    removed = [];
    await newStore();
  };
  const onLinux = PROCESS_SPACE === undefined ? test.skip : test;

  onLinux('a run from another process-number space of this boot gets no end', async () => {
    await leftBy((mine) => `${mine.split('|')[0]}|pid:[1]`);

    expect(engine.query('SELECT session_id FROM chain_runs', [])).toEqual([]);
    expect(endRows('sess-1')).toEqual([]);
    expect(removed).toEqual([]);
  });

  onLinux('a run from an earlier boot is recorded, whatever its space', async () => {
    await leftBy(() => 'an-earlier-boot|pid:[1]');

    expect(endRows('sess-1')).toEqual([['cancelled', 'server-stopped']]);
    expect(removed).toEqual(['sess-1']);
  });

  test('a run whose owner refuses the signal is not recorded as stopped', async () => {
    const kill = jest.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('not permitted'), { code: 'EPERM' });
    });
    try {
      expect(isOwnerKnownGone(DEAD_PID, PROCESS_SPACE)).toBe(false);
    } finally {
      kill.mockRestore();
    }
    expect(isOwnerKnownGone(DEAD_PID, PROCESS_SPACE)).toBe(true);
  });

  test.each([
    ['by session id', () => store.clearSession('sess-1', SCOPE, 'clear')],
    ['by chain id', () => store.clearSessionsForChain('chain-end#1', SCOPE)],
  ])('a clear %s keeps the side state of a run another server claimed', async (_form, clear) => {
    await startRun('sess-1', 'chain-end#1');
    engine.run('UPDATE chain_runs SET run_owner_pid = ?', ['another-server']);

    await clear();

    expect(removed).toEqual([]);
    expect(engine.query('SELECT session_id FROM chain_runs', [])).toHaveLength(1);
  });

  test('memory and the run table drop a run only through the paths that report it', async () => {
    const read = (file: string): Promise<string> =>
      fs.readFile(new URL(`../../../src/modules/chains/${file}`, import.meta.url), 'utf8');
    const manager = await read('manager.ts');
    const registry = await read('run-registry.ts');
    /** The method or function each match of `call` sits in. */
    const owners = (source: string, call: RegExp): string[] =>
      [...source.matchAll(call)].map((match) => {
        const before = source.slice(0, match.index);
        const methods = [
          ...before.matchAll(/^(?: {2}(?:private |public )?(?:async )?|function )(\w+)\(/gm),
        ];
        return methods.at(-1)?.[1] ?? '';
      });

    expect(owners(manager, /activeSessions\.delete\(/g)).toEqual([
      'evictClaimedSessions',
      'discardSession',
    ]);
    // Shutdown empties memory and keeps the rows.
    expect(owners(manager, /activeSessions\.clear\(|activeSessions = /g)).toEqual(['cleanup']);
    expect(owners(manager, /\.deleteRunsForOwners\(/g)).toEqual(['cleanupStalePidRows']);
    expect(owners(manager, /DELETE FROM chain_run(s|_nodes)\b/g)).toEqual([]);
    expect(owners(registry, /DELETE FROM chain_runs\b/g)).toEqual([
      'saveSelectedControlRun',
      'deleteUnprotectedRuns',
    ]);
    expect(owners(registry, /\.deleteUnprotectedRuns\(/g)).toEqual(['save', 'deleteRunsForOwners']);
  });
});
