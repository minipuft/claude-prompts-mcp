/**
 * Hook-view projection contract.
 *
 * `chain_sessions` is the per-row projection Python hooks read across three repos, and the
 * `state` column's integer keys (`currentStep`, `totalSteps`) are a cross-repo public shape.
 * The store became node-keyed in P3 Tier 2; these tests exist so that change cannot alter a
 * single byte of what a hook observes.
 *
 * Everything here is driven through the PUBLIC store API — no session literal is constructed —
 * because a projection test built on hand-written state would only prove the projection matches
 * the fixture, not that the pipeline's own sessions still project the same way.
 */
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { SqliteEngine } from '../../../src/infra/database/index.js';
import { ChainSessionStore } from '../../../src/modules/chains/manager.js';

import type { Logger } from '../../../src/infra/logging/index.js';
import { DirectChainRunRegistry } from '../../../src/modules/chains/run-registry.js';
import type { ChainRunRegistry, ClaimRunResult } from '../../../src/modules/chains/run-registry.js';
import type { ChainSession } from '../../../src/shared/types/chain-session.js';
import type { DatabasePort } from '../../../src/shared/types/persistence.js';

class StubTextReferenceStore {
  storeChainStepResult = jest.fn();
  buildChainVariables = jest.fn().mockReturnValue({});
  clearChainStepResults = jest.fn();
}

const createLogger = (): Logger =>
  ({
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  }) as unknown as Logger;

/** Records every statement the store issues so the projection can be read back verbatim. */
interface RecordedStatement {
  sql: string;
  params: unknown[];
}

class RecordingDatabasePort implements DatabasePort {
  readonly statements: RecordedStatement[] = [];
  transactions = 0;
  commits = 0;
  rollbacks = 0;

  isInitialized(): boolean {
    return true;
  }
  async initialize(): Promise<void> {}
  query<T>(): T[] {
    return [];
  }
  queryOne<T>(): T | null {
    return null;
  }
  run(sql: string, params: unknown[] = []): void {
    this.statements.push({ sql, params });
  }
  async transaction<T>(fn: () => T | Promise<T>): Promise<T> {
    return fn();
  }
  beginTransaction(): void {
    this.transactions += 1;
  }
  commit(): void {
    this.commits += 1;
  }
  rollback(): void {
    this.rollbacks += 1;
  }
}

/** In-memory stand-in for the run tables, so save/load round-trips without SQLite. */
class InMemoryRunRegistry implements ChainRunRegistry {
  saved: ChainSession[] | undefined;
  async ensureInitialized(): Promise<void> {}
  async load(): Promise<ChainSession[]> {
    return (this.saved ?? []).map(cloneSession);
  }
  async save(sessions: readonly ChainSession[]): Promise<string[]> {
    this.saved = sessions.map(cloneSession);
    return [];
  }
  claimRunByToken(): ClaimRunResult {
    return { status: 'unknown-token' };
  }
  deleteRunsForOwners(): [] {
    return [];
  }
  findRunsOwnedByOthers(): Set<string> {
    return new Set();
  }
  readOwnedControlRun(): never {
    throw new Error('InMemoryRunRegistry does not model selected-control custody');
  }
  saveSelectedControlRun(): never {
    throw new Error('InMemoryRunRegistry does not model selected-control custody');
  }
}

/** Deep copy that survives the `stepStates` Map, which JSON round-tripping does not. */
function cloneSession(session: ChainSession): ChainSession {
  const copy = JSON.parse(
    JSON.stringify({ ...session, state: { ...session.state, stepStates: undefined } })
  ) as ChainSession;
  copy.state.stepStates = new Map(session.state.stepStates ?? []);
  return copy;
}

/** The most recent `chain_sessions` INSERT, decoded into the row a hook would SELECT. */
const latestHookRow = (
  db: RecordingDatabasePort
): { columns: string[]; params: unknown[]; state: Record<string, unknown> } | undefined => {
  const inserts = db.statements.filter((s) => s.sql.includes('INSERT INTO chain_sessions'));
  const last = inserts[inserts.length - 1];
  if (last === undefined) return undefined;
  const columnList = /INSERT INTO chain_sessions \(([^)]*)\)/.exec(last.sql)?.[1] ?? '';
  const columns = columnList.split(',').map((c) => c.trim());
  const state = JSON.parse(String(last.params[columns.indexOf('state')])) as Record<
    string,
    unknown
  >;
  return { columns, params: last.params, state };
};

const countHookRows = (db: RecordingDatabasePort): number =>
  db.statements.filter((s) => s.sql.includes('INSERT INTO chain_sessions')).length;

describe('chain_sessions hook projection — byte parity', () => {
  let manager: ChainSessionStore;
  let db: RecordingDatabasePort;
  let schedulerSpy: ReturnType<typeof jest.spyOn>;

  const newManager = (suffix: string): ChainSessionStore => {
    db = new RecordingDatabasePort();
    const store = new ChainSessionStore(
      createLogger(),
      new StubTextReferenceStore() as any,
      { cleanupIntervalMs: 1000 },
      undefined,
      new InMemoryRunRegistry()
    );
    store.setDatabasePort(db);
    return store;
  };

  beforeEach(() => {
    schedulerSpy = jest
      .spyOn(ChainSessionStore.prototype as any, 'startCleanupScheduler')
      .mockImplementation(() => {});
  });

  afterEach(async () => {
    if (manager) {
      await manager.cleanup();
    }
    schedulerSpy.mockRestore();
  });

  test('an untouched 3-step run projects currentStep 1 / totalSteps 3', async () => {
    manager = newManager('fresh');
    await manager.createSession('s1', 'chain-a', 3);

    const row = latestHookRow(db);
    expect(row).toBeDefined();
    expect(row!.state['currentStep']).toBe(1);
    expect(row!.state['totalSteps']).toBe(3);
  });

  test('the state blob key set is exactly the shape hooks parse', async () => {
    manager = newManager('keys');
    await manager.createSession('s1', 'chain-a', 3);

    const row = latestHookRow(db)!;
    // Order-independent, exhaustive: an ADDED key is as much a contract change as a removed
    // one, because hook code across repos does dict access on this document.
    expect(Object.keys(row.state).sort()).toEqual([
      'chainId',
      'currentStep',
      'currentStepReview',
      'lastActivity',
      'pendingShellVerification',
      'runCompletedAt',
      'runStatus',
      'sessionId',
      'totalSteps',
    ]);
    expect(typeof row.state['currentStep']).toBe('number');
    expect(typeof row.state['totalSteps']).toBe('number');
  });

  test('the chain_sessions column list is unchanged', async () => {
    manager = newManager('columns');
    await manager.createSession('s1', 'chain-a', 3);

    expect(latestHookRow(db)!.columns).toEqual([
      'run_owner_pid',
      'organization_id',
      'workspace_id',
      'continuity_scope_id',
      'chain_id',
      'state',
      'run_status',
      'run_completed_at',
    ]);
  });

  test('after one advance a 3-step run projects currentStep 2 / totalSteps 3', async () => {
    manager = newManager('advanced-one');
    await manager.createSession('s1', 'chain-a', 3);

    await manager.updateSessionState('s1', 'n1', 'step one output');
    await manager.completeStep('s1', 'n1');
    const advanced = await manager.advanceStep('s1', 'n1');

    expect(advanced).toEqual({ nodeId: 'n2', ordinal: 2 });

    const row = latestHookRow(db)!;
    expect(row.state['currentStep']).toBe(2);
    expect(row.state['totalSteps']).toBe(3);
  });

  // OQ-P4-4: hook projection totals reflect the MUTATED node list. `projectToHookView` derives
  // both integers from `session.state.nodes` at write time, so this already falls out — these
  // two assert it stays true by test rather than by accident. P3's byte-parity guarantee was a
  // no-mutation invariant; under P4 the correct behaviour is that the numbers MOVE.
  test('an insertion raises totalSteps in the hook projection (OQ-P4-4)', async () => {
    manager = newManager('mutation-insert');
    await manager.createSession('s1', 'chain-a', 3);
    expect(latestHookRow(db)!.state['totalSteps']).toBe(3);

    const inserted = await manager.insertNodeAfter('s1', 'n1', {
      stepName: 'Investigate: TTL undecided',
      promptId: 'investigate_unknown',
      origin: 'inserted',
      unknownId: 'cache-ttl',
    });
    expect(inserted).not.toBeNull();

    const row = latestHookRow(db)!;
    expect(row.state['totalSteps']).toBe(4);
    // The run has not moved — an insertion lands after the current node, never before it.
    expect(row.state['currentStep']).toBe(1);
    // The shape hooks parse is unchanged; only the numbers moved.
    expect(Object.keys(row.state).sort()).toEqual([
      'chainId',
      'currentStep',
      'currentStepReview',
      'lastActivity',
      'pendingShellVerification',
      'runCompletedAt',
      'runStatus',
      'sessionId',
      'totalSteps',
    ]);
  });

  test('a skip leaves totalSteps alone — the node stays in the list', async () => {
    manager = newManager('mutation-skip');
    await manager.createSession('s1', 'chain-a', 3);

    expect(await manager.markNodeSkipped('s1', 'n2', 'cache-ttl')).toBe(true);

    const row = latestHookRow(db)!;
    // A skipped node is retired, not deleted: ordinals around it must not shift, so the
    // denominator a hook renders is unchanged. Advancing then lands past it.
    expect(row.state['totalSteps']).toBe(3);
    // ...and the run walks straight over it. (The projection is not re-read here: a run standing
    // on its final step with no pending review stops being projected at all — see the test of
    // that rule below — so the store's own answer is the observable one.)
    expect(await manager.advanceStep('s1', 'n1')).toEqual({ nodeId: 'n3', ordinal: 3 });
  });

  test('advancing past a node the run already moved beyond does not walk it backwards', async () => {
    manager = newManager('double-advance');
    await manager.createSession('s1', 'chain-a', 3);
    await manager.advanceStep('s1', 'n1');
    await manager.advanceStep('s1', 'n2');
    expect(manager.getSession('s1')!.state.currentNodeId).toBe('n3');

    // A late or duplicated advance for an earlier node — a retried verdict arriving after the
    // run moved on. Without the position guard `nextAfter('n1')` would reset the run to 'n2',
    // silently re-running a completed step. Re-advancing the CURRENT node is harmless by
    // construction (`nextAfter` is idempotent); only the backwards case needs guarding.
    const late = await manager.advanceStep('s1', 'n1');

    expect(late).toEqual({ nodeId: 'n3', ordinal: 3 });
    expect(manager.getSession('s1')!.state.currentNodeId).toBe('n3');
    expect(manager.getSession('s1')!.executionOrder).toEqual(['n1', 'n2']);
  });

  test('advancing on a node id the run does not contain leaves the run untouched', async () => {
    manager = newManager('unknown-node');
    await manager.createSession('s1', 'chain-a', 3);

    // Callers that cannot resolve a node pass '' rather than guessing; the store must treat
    // that as already-passed, not advance blind off an unknown identity.
    const advanced = await manager.advanceStep('s1', '');

    expect(advanced).toEqual({ nodeId: 'n1', ordinal: 1 });
    expect(manager.getSession('s1')!.state.currentNodeId).toBe('n1');
    expect(manager.getSession('s1')!.executionOrder).toEqual([]);
  });

  test('a run standing on its final step with no pending review stays projected (R30)', async () => {
    manager = newManager('advanced-two');
    await manager.createSession('s1', 'chain-a', 3);
    await manager.advanceStep('s1', 'n1');
    await manager.advanceStep('s1', 'n2');

    // The last step is still owed an answer, so the run is not complete and hooks see it.
    // Before R30 an ordinal rule (`currentStep < totalSteps`) dropped it here.
    const row = latestHookRow(db)!;
    expect(row.state['currentStep']).toBe(3);
    expect(row.state['totalSteps']).toBe(3);
  });

  test('a run past its last node held by a shell verification stays projected (P6.31)', async () => {
    manager = newManager('past-end-shell');
    await manager.createSession('s1', 'chain-a', 2);
    await manager.advanceStep('s1', 'n1');
    await manager.advanceStep('s1', 'n2');
    const rowsBefore = countHookRows(db);
    await manager.setPendingShellVerification('s1', {
      nodeId: 'n2',
      gateId: 'inline-verify',
      shellVerify: { command: 'test -f M' },
      attemptCount: 1,
      maxAttempts: 5,
      previousResults: [],
    } as any);

    const row = latestHookRow(db)!;
    expect(countHookRows(db)).toBe(rowsBefore + 1);
    expect(row.state['currentStep']).toBe(3);
    expect(row.state['totalSteps']).toBe(2);
    expect(row.params[row.columns.indexOf('run_status')]).toBe('working');
  });

  test('a run past its last node owed a detached report stays projected (P6.29)', async () => {
    manager = newManager('past-end-detached');
    await manager.createSession('s1', 'chain-a', 2);
    await manager.markNodeSpawned('s1', 'n2');
    await manager.advanceStep('s1', 'n1');
    const rowsBefore = countHookRows(db);
    await manager.advanceStep('s1', 'n2');

    // No review and no shell check: the owed report is the only hold, and nothing in the row's
    // pending columns shows it — the row's presence at `totalSteps + 1` is the fact.
    const row = latestHookRow(db)!;
    expect(countHookRows(db)).toBe(rowsBefore + 1);
    expect(row.state['currentStep']).toBe(3);
    expect(row.state['currentStepReview']).toBeNull();
    expect(row.state['pendingShellVerification']).toBeNull();
  });

  test('a run advanced past its terminal node stops being projected at all', async () => {
    manager = newManager('complete');
    await manager.createSession('s1', 'chain-a', 3);
    await manager.advanceStep('s1', 'n1');
    await manager.advanceStep('s1', 'n2');

    const rowsBefore = countHookRows(db);
    const advanced = await manager.advanceStep('s1', 'n3');

    // Run complete: no current node, and `isSessionActiveForHooks` filters it out — which is
    // why the `totalSteps + 1` sentinel is never observable to a hook (OQ2 ruling).
    expect(advanced).toEqual({ nodeId: null, ordinal: 4 });
    expect(countHookRows(db)).toBe(rowsBefore);
  });

  test('a run on its final step with a pending review stays projected', async () => {
    manager = newManager('final-pending');
    await manager.createSession('s1', 'chain-a', 2);
    await manager.advanceStep('s1', 'n1');
    await manager.setPendingGateReview('s1', {
      nodeId: 'n2',
      gateIds: ['accuracy'],
      prompts: [],
      attemptCount: 0,
      maxAttempts: 2,
      createdAt: Date.now(),
    } as any);

    const row = latestHookRow(db)!;
    expect(row.state['currentStep']).toBe(2);
    expect(row.state['totalSteps']).toBe(2);
    expect(row.state['currentStepReview']).not.toBeNull();
  });

  test('getSessionStats counts a chain’s steps, not how far along it is', async () => {
    manager = newManager('stats');
    await manager.createSession('s1', 'chain-a', 5);
    await manager.advanceStep('s1', 'n1');
    await manager.advanceStep('s1', 'n2');

    // The run is standing at position 3 of 5. `averageStepsPerChain` asks how many steps the
    // chain HAS; summing the current position (the pre-Tier-2 behaviour) answered 3 and would
    // have kept climbing as the run progressed — a cardinality read off an identity.
    const stats = manager.getSessionStats();
    expect(stats.totalChains).toBe(1);
    expect(stats.averageStepsPerChain).toBe(5);
  });

  test('the projection and the blob save commit together', async () => {
    manager = newManager('atomic');
    await manager.createSession('s1', 'chain-a', 2);

    expect(db.transactions).toBeGreaterThan(0);
    expect(db.commits).toBe(db.transactions);
    expect(db.rollbacks).toBe(0);
    // The DELETE that clears this PID's rows precedes every INSERT in the same transaction.
    const deleteIndex = db.statements.findIndex((s) =>
      s.sql.includes('DELETE FROM chain_sessions')
    );
    const insertIndex = db.statements.findIndex((s) =>
      s.sql.includes('INSERT INTO chain_sessions')
    );
    expect(deleteIndex).toBeGreaterThanOrEqual(0);
    expect(insertIndex).toBeGreaterThan(deleteIndex);
  });
});

/**
 * A port supplied at construction, with no `setDatabasePort` call.
 *
 * The runtime used to build the store portless and late-bind the port, so every start warned
 * "persistence disabled" for a store that went on to persist. These pin the construction path the
 * runtime now takes: the first `initialize()` is the real one, and the executor's later forwarding
 * of the same port stays inert.
 */
describe('chain session store — DatabasePort at construction', () => {
  const NO_PORT_WARNING = 'ChainSessionStore: no DatabasePort provided, persistence disabled';
  let store: ChainSessionStore | undefined;
  let schedulerSpy: ReturnType<typeof jest.spyOn>;
  let loadSpy: ReturnType<typeof jest.spyOn>;

  const internals = (
    s: ChainSessionStore
  ): { initPromise: Promise<void>; runRegistry: ChainRunRegistry | undefined } =>
    s as unknown as { initPromise: Promise<void>; runRegistry: ChainRunRegistry | undefined };

  const constructWithPort = (port: DatabasePort, logger: Logger): ChainSessionStore =>
    new ChainSessionStore(logger, new StubTextReferenceStore() as any, {
      cleanupIntervalMs: 1000,
      databasePort: port,
    });

  beforeEach(() => {
    schedulerSpy = jest
      .spyOn(ChainSessionStore.prototype as any, 'startCleanupScheduler')
      .mockImplementation(() => {});
    loadSpy = jest.spyOn(ChainSessionStore.prototype as any, 'loadSessions');
  });

  afterEach(async () => {
    if (store) {
      await store.cleanup();
      store = undefined;
    }
    loadSpy.mockRestore();
    schedulerSpy.mockRestore();
  });

  test('persists without setDatabasePort and never warns that persistence is disabled', async () => {
    const port = new RecordingDatabasePort();
    const logger = createLogger();
    store = constructWithPort(port, logger);
    await internals(store).initPromise;

    expect(logger.warn).not.toHaveBeenCalledWith(NO_PORT_WARNING);
    expect(internals(store).runRegistry).toBeDefined();

    // Held is not live: the first session has to reach the port, both the run rows and the
    // hook projection.
    await store.createSession('s1', 'chain-a', 3);
    expect(port.statements.some((s) => s.sql.includes('INSERT INTO chain_runs'))).toBe(true);
    expect(countHookRows(port)).toBeGreaterThan(0);
  });

  test('forwarding the same port again adds no second registry and no second load', async () => {
    const port = new RecordingDatabasePort();
    store = constructWithPort(port, createLogger());

    // Once before `initPromise` settles — the earliest the executor could forward it — and once
    // after, which is the order the runtime composition actually produces.
    store.setDatabasePort(port);
    await internals(store).initPromise;
    const registry = internals(store).runRegistry;
    store.setDatabasePort(port);
    await internals(store).initPromise;

    expect(registry).toBeDefined();
    expect(internals(store).runRegistry).toBe(registry);
    expect(loadSpy).toHaveBeenCalledTimes(1);
  });
});

/**
 * A conversation pause in the projection (T3.0), read back from a real `chain_sessions` table:
 * the pause and its obligations appear only while paused, and no credential appears at all.
 */
describe('chain_sessions hook projection — conversation pause', () => {
  const SCOPE = 'scope-hook-pause';
  const HOOK_KEYS = 'chainId currentStep currentStepReview lastActivity pendingShellVerification'
    .concat(' runCompletedAt runStatus sessionId totalSteps')
    .split(' ');
  let tmpRoot: string;
  let engine: SqliteEngine;
  let store: ChainSessionStore;

  const control = () => store.getConversationControlScope(SCOPE);
  const held = (id: string): ChainSession => (store as any).activeSessions.get(id);
  const hookRow = (id: string): string | undefined =>
    engine.queryOne<{ state: string }>(
      `SELECT state FROM chain_sessions WHERE json_extract(state, '$.sessionId') = ?`,
      [id]
    )?.state;
  const seed = async (id: string): Promise<void> => {
    await store.createSession(id, `chain-${id}`, 3, {}, { continuityScopeId: SCOPE });
    await store.setReview(id, { nodeId: 'n1', kind: 'gate', phase: 'awaiting-verdict' } as any);
  };

  beforeEach(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-pause-'));
    const dbPath = path.join(tmpRoot, 'runtime-state', 'state.db');
    engine = await SqliteEngine.getInstance(createLogger() as any, { dbPath });
    await engine.initialize();
    jest
      .spyOn(ChainSessionStore.prototype as any, 'startCleanupScheduler')
      .mockReturnValue(undefined);
    const options = { cleanupIntervalMs: 1000, defaultScope: { continuityScopeId: 'hook-pause' } };
    store = new ChainSessionStore(
      createLogger(),
      new StubTextReferenceStore() as any,
      options,
      engine
    );
    await (store as any).initPromise;
  });

  afterEach(async () => {
    await store.cleanup();
    await engine.shutdown();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  test('a paused row carries the pause and what it owes, never the credential; resume restores it', async () => {
    await seed('p');
    const before = hookRow('p')!;
    expect(Object.keys(JSON.parse(before)).sort()).toEqual(HOOK_KEYS);
    const paused = await store.pauseConversation('p', control());
    if (paused.outcome !== 'paused') throw new Error(`expected paused, got ${paused.outcome}`);

    const wholeTable = JSON.stringify(engine.query('SELECT * FROM chain_sessions'));
    expect(wholeTable).not.toContain(paused.token);
    expect(wholeTable).not.toContain('handoffToken');
    const state = JSON.parse(hookRow('p')!) as Record<string, unknown>;
    expect(Object.keys(state).sort()).toEqual([...HOOK_KEYS, 'conversationPause', 'owed'].sort());
    const { pausedAt } = held('p').conversationPause!;
    expect(state['conversationPause']).toEqual({ kind: 'conversation', nodeId: 'n1', pausedAt });
    expect(state['owed']).toEqual([
      {
        kind: 'review',
        nodeId: 'n1',
        step: 1,
        review: { kind: 'gate', phase: 'awaiting-verdict' },
      },
    ]);

    expect((await store.resumeConversation('p', control())).outcome).toBe('resumed');
    expect(hookRow('p')).toBe(before);
  });

  test('a dormant paused run is projected; a dormant unpaused run stays out', async () => {
    await seed('dormant-paused');
    await seed('dormant-plain');
    held('dormant-paused').lifecycle = 'dormant';
    held('dormant-plain').lifecycle = 'dormant';
    await store.pauseConversation('dormant-paused', control());

    expect(JSON.parse(hookRow('dormant-paused')!)).toHaveProperty('conversationPause.nodeId', 'n1');
    expect(hookRow('dormant-plain')).toBeUndefined();
    expect(held('dormant-paused').lifecycle).toBe('dormant');
  });

  test('a paused claim projects the run under the claimer, writing no run table (T3.0a)', async () => {
    // A claim refuses a run with no blueprint, so this one carries the smallest one.
    const plan = { strategy: 'chain', gates: [], requiresFramework: false, requiresSession: true };
    const blueprint = { parsedCommand: { promptId: 'p1' }, executionPlan: plan } as any;
    await store.createSession('c', 'chain-c', 3, {}, { continuityScopeId: SCOPE, blueprint });
    await store.setReview('c', { nodeId: 'n1', kind: 'gate', phase: 'awaiting-verdict' } as any);
    const paused = await store.pauseConversation('c', control());
    if (paused.outcome !== 'paused') throw new Error(`expected paused, got ${paused.outcome}`);
    const options = {
      cleanupIntervalMs: 1000,
      defaultScope: { continuityScopeId: 'hook-claimer' },
    };
    const refs = new StubTextReferenceStore() as any;
    const claimer = new ChainSessionStore(createLogger(), refs, options, engine);
    await (claimer as any).initPromise;
    // One test process hosts both servers, so the claimer gets its own server PID.
    (claimer as any).serverPid = 'claimer-pid';
    const runRows = () =>
      JSON.stringify([
        engine.query('SELECT * FROM chain_runs WHERE session_id = ?', ['c']),
        engine.query('SELECT * FROM chain_run_nodes WHERE session_id = ? ORDER BY position', ['c']),
      ]);
    // The run tables as the claim's own commit left them, read the moment it returns.
    const claimOriginal = DirectChainRunRegistry.prototype.claimRunByToken;
    let afterClaimCommit = '';
    jest.spyOn(DirectChainRunRegistry.prototype, 'claimRunByToken').mockImplementation(function (
      this: DirectChainRunRegistry,
      ...args
    ) {
      const result = claimOriginal.apply(this, args);
      afterClaimCommit = runRows();
      return result;
    });
    const claimed = await claimer.claimHandoff(paused.token, { continuityScopeId: SCOPE });
    expect(claimed.status).toBe('claimed');
    expect(afterClaimCommit).toContain('"run_owner_pid":"hook-claimer"');
    expect(runRows()).toBe(afterClaimCommit);
    const rows = engine.query<{ run_owner_pid: string; state: string }>(
      `SELECT run_owner_pid, state FROM chain_sessions WHERE json_extract(state, '$.sessionId') = ?`,
      ['c']
    );
    expect(rows.map((row) => row.run_owner_pid)).toEqual(['claimer-pid']);
    const state = JSON.parse(rows[0]!.state) as Record<string, unknown>;
    expect(state).toHaveProperty('conversationPause.nodeId', 'n1');
    expect(state['owed']).toEqual([expect.objectContaining({ kind: 'review', nodeId: 'n1' })]);
    const successor = claimed.status === 'claimed' ? claimed.session.handoffToken : undefined;
    const wholeTable = JSON.stringify(engine.query('SELECT * FROM chain_sessions'));
    for (const token of [paused.token, successor!]) expect(wholeTable).not.toContain(token);
  });
});

// The 'position-keyed session upgrade' suite was deleted at v22 with the compat shim it pinned.
// It loaded a verbatim pre-node-identity blob and asserted the upgraded projection was
// byte-identical. There is no longer a blob to load: chain runs persist as chain_runs +
// chain_run_nodes rows, and the v22 bump drops the old table, so no old-format row can reach a
// v22 server. Its successor is the cold-load round-trip in
// tests/integration/chain/chain-run-storage.integration.test.ts, which reconstructs from real
// rows rather than from a hand-written document.
