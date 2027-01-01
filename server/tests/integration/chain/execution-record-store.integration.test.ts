// @lifecycle test - ExecutionRecordStore append, query and scope isolation against in-memory SQLite
/**
 * Drives ExecutionRecordStore against a real :memory: node:sqlite database whose table mirrors
 * the one declared in sqlite-engine.ts, so schema drift surfaces as a SQL error.
 */

import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';

import { DatabaseSync } from 'node:sqlite';

import { RunEndRecorder } from '../../../src/engine/execution/capture/run-end-records.js';
import { ExecutionRecordStore } from '../../../src/modules/chains/execution-record-store.js';
import { parseServerCliArgs } from '../../../src/runtime/cli.js';
import { resolveRuntimeLaunchOptions } from '../../../src/runtime/options.js';
import { buildIdentityScope } from '../../../src/shared/utils/request-identity-scope.js';
import { resolveRequestIdentityContext } from '../../../src/shared/utils/request-identity-resolver.js';
import { createMockLogger } from '../../helpers/test-database.js';

import type { RunTerminalFact } from '../../../src/shared/types/chain-session.js';
import type { DatabasePort } from '../../../src/shared/types/persistence.js';

/**
 * Build a DatabasePort-conformant adapter over a real :memory: DatabaseSync.
 * Schema mirrors sqlite-engine.ts:405-423 so drift between this test and the
 * production CREATE TABLE will surface as a SQL error.
 */
const createInMemoryDb = (): { db: DatabaseSync; port: DatabasePort } => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE execution_records (
      execution_id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL DEFAULT 'local',
      workspace_id TEXT,
      session_id TEXT NOT NULL,
      chain_id TEXT,
      step_number INTEGER,
      node_id TEXT,
      prompt_id TEXT,
      status TEXT NOT NULL,
      substate_json TEXT,
      input_required_json TEXT,
      evidence_json TEXT,
      gate_verdicts_json TEXT NOT NULL DEFAULT '[]',
      error_message TEXT,
      started_at INTEGER NOT NULL,
      completed_at INTEGER,
      steps_planned INTEGER,
      gates_fired INTEGER,
      gate_retries INTEGER,
      unknowns_opened INTEGER,
      unknowns_closed INTEGER,
      nodes_inserted INTEGER,
      nodes_skipped INTEGER,
      interrupts_raised INTEGER,
      remainders_accepted INTEGER,
      handoff_evidence TEXT CHECK (
        handoff_evidence IS NULL
        OR handoff_evidence IN ('ok', 'trailer', 'node-line', 'node-mismatch')
      ),
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX idx_execution_records_session ON execution_records(session_id);
    CREATE INDEX idx_execution_records_chain ON execution_records(chain_id);
  `);

  const port: DatabasePort = {
    isInitialized: () => true,
    initialize: async () => undefined,
    query: <T = Record<string, unknown>>(sql: string, params?: unknown[]): T[] => {
      const stmt = db.prepare(sql);
      const rows = stmt.all(...((params ?? []) as never[]));
      return rows as T[];
    },
    queryOne: <T = Record<string, unknown>>(sql: string, params?: unknown[]): T | null => {
      const stmt = db.prepare(sql);
      const row = stmt.get(...((params ?? []) as never[]));
      return (row ?? null) as T | null;
    },
    run: (sql: string, params?: unknown[]): void => {
      const stmt = db.prepare(sql);
      stmt.run(...((params ?? []) as never[]));
    },
    transaction: async <T>(fn: () => T | Promise<T>): Promise<T> => {
      db.exec('BEGIN');
      try {
        const result = await fn();
        db.exec('COMMIT');
        return result;
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },
    beginTransaction: () => db.exec('BEGIN'),
    commit: () => db.exec('COMMIT'),
    rollback: () => db.exec('ROLLBACK'),
  };

  return { db, port };
};

/** For a run end whose counters the case does not read. */
const noTelemetry = {} as RunTerminalFact['telemetry'];

describe('ExecutionRecordStore (integration)', () => {
  let db: DatabaseSync;
  let port: DatabasePort;
  let store: ExecutionRecordStore;

  beforeEach(() => {
    const fixture = createInMemoryDb();
    db = fixture.db;
    port = fixture.port;
    store = new ExecutionRecordStore(port, createMockLogger());
  });

  afterEach(() => {
    try {
      db.close();
    } catch {
      // ignore close errors on teardown
    }
  });

  test('append() persists a step-level record with full field round-trip', () => {
    const renderedAt = Date.now();
    const executionId = store.append({
      sessionId: 'sess-int-1',
      chainId: 'chain-research#1',
      stepNumber: 1,
      promptId: 'analysis_report',
      status: 'working',
      substate: { renderedAt },
      startedAt: renderedAt,
    });

    expect(executionId).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);

    const records = store.queryBySession('sess-int-1');
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      executionId,
      sessionId: 'sess-int-1',
      chainId: 'chain-research#1',
      stepNumber: 1,
      promptId: 'analysis_report',
      status: 'working',
      substate: { renderedAt },
      startedAt: renderedAt,
      gateVerdicts: [],
    });
    expect(records[0].completedAt).toBeUndefined();
    expect(records[0].errorMessage).toBeUndefined();
  });

  test('StepExecutionStage-style per-step and run-level terminal records both persist', () => {
    const t1 = Date.now();
    const t2 = t1 + 10;
    const t3 = t2 + 10;

    // Two step-level records (StepExecutionStage emission shape)
    store.append({
      sessionId: 'sess-multi',
      chainId: 'chain-multi#1',
      stepNumber: 1,
      promptId: 'step-one',
      status: 'working',
      substate: { renderedAt: t1 },
      startedAt: t1,
    });
    store.append({
      sessionId: 'sess-multi',
      chainId: 'chain-multi#1',
      stepNumber: 2,
      promptId: 'step-two',
      status: 'working',
      substate: { renderedAt: t2 },
      startedAt: t2,
    });
    // Chain-terminal record (the RunEndRecorder emission shape — no stepNumber)
    store.append({
      sessionId: 'sess-multi',
      chainId: 'chain-multi#1',
      status: 'completed',
      startedAt: t3,
      completedAt: t3,
    });

    const records = store.queryBySession('sess-multi');
    expect(records).toHaveLength(3);
    expect(records.map((r) => r.status)).toEqual(['working', 'working', 'completed']);
    expect(records.map((r) => r.stepNumber)).toEqual([1, 2, undefined]);

    // Chain-terminal has completedAt set, step-level records do not
    expect(records[2].completedAt).toBe(t3);
    expect(records[0].completedAt).toBeUndefined();
    expect(records[1].completedAt).toBeUndefined();
  });

  test('ULID ordering preserves insertion order via queryBySession', () => {
    const ids: string[] = [];
    for (let i = 1; i <= 5; i++) {
      ids.push(
        store.append({
          sessionId: 'sess-order',
          chainId: 'chain-order#1',
          stepNumber: i,
          status: 'working',
          startedAt: Date.now() + i,
        })
      );
    }

    const records = store.queryBySession('sess-order');
    expect(records.map((r) => r.executionId)).toEqual(ids);
    expect(records.map((r) => r.stepNumber)).toEqual([1, 2, 3, 4, 5]);
  });

  // The pipeline tells a run's earlier records from its own call's by this id.
  test('watermark() sorts after every record appended before it and before every one after', () => {
    const append = (stepNumber: number) =>
      store.append({ sessionId: 'sess-mark', stepNumber, status: 'working' });
    const before = [append(1), append(2)];
    const mark = store.watermark();
    const after = [append(3), append(4)];

    const ids = store.queryBySession('sess-mark').map((record) => record.executionId);
    expect(ids.filter((id) => id < mark)).toEqual(before);
    expect(ids.filter((id) => id > mark)).toEqual(after);
    expect(ids).not.toContain(mark);
  });

  // A start call that throws ends its run `failed`; no reply drives that without a planted fault.
  test.each([
    ['failed', ['working', 'failed']],
    ['cancelled', ['working', 'cancelled', 'cancelled']],
    ['completed', ['working', 'completed']],
  ] as const)(
    'a run that ends %s leaves no step of a failed or cancelled run open',
    (status, rows) => {
      store.append({
        sessionId: 's',
        chainId: 'c#1',
        nodeId: 'n1',
        stepNumber: 1,
        status: 'working',
      });

      new RunEndRecorder(store).record('s', {
        chainId: 'c#1',
        status,
        completedAt: Date.now(),
        telemetry: noTelemetry,
      });

      // A failed run's own row is the pipeline's, with the error; the recorder writes the step's.
      expect(store.queryBySession('s').map((row) => row.status)).toEqual(rows);
    }
  );

  test('queryByChain returns same records as queryBySession via different key', () => {
    store.append({
      sessionId: 'sess-by-chain',
      chainId: 'chain-x#1',
      stepNumber: 1,
      status: 'working',
      startedAt: Date.now(),
    });
    store.append({
      sessionId: 'sess-by-chain',
      chainId: 'chain-x#1',
      status: 'completed',
      startedAt: Date.now() + 1,
      completedAt: Date.now() + 1,
    });

    const bySession = store.queryBySession('sess-by-chain');
    const byChain = store.queryByChain('chain-x#1');

    expect(byChain).toHaveLength(2);
    expect(byChain.map((r) => r.executionId)).toEqual(bySession.map((r) => r.executionId));
  });

  test('shownAt uses the first record for this step in this workspace', () => {
    const step = { sessionId: 'shared', nodeId: 'n1', status: 'working' } as const;
    const scope = { workspaceId: 'ws-a', organizationId: 'owner' };
    const other = { workspaceId: 'ws-b', organizationId: 'ws-a' };
    store.append({ ...step, scope: other, startedAt: 100 });
    store.append({ ...step, scope, startedAt: 200 });
    store.append({ ...step, scope, startedAt: 300 });

    expect(store.shownAt('shared', 'n1', scope)).toBe(200);
    expect(store.shownAt('shared', 'n1', other)).toBe(100);
    expect(store.shownAt('shared', 'n1', { workspaceId: 'elsewhere' })).toBeUndefined();
  });

  test('workspace_id isolates a record and tenant_id names its owner', () => {
    store.append({
      sessionId: 'sess-scoped',
      chainId: 'chain-scoped#1',
      stepNumber: 1,
      status: 'working',
      startedAt: Date.now(),
      scope: { organizationId: 'org-acme', workspaceId: 'workspace-prod' },
    });

    const records = store.queryBySession('sess-scoped', { workspaceId: 'workspace-prod' });

    expect(records).toHaveLength(1);
    expect(records[0].workspaceId).toBe('workspace-prod');
    expect(db.prepare('SELECT * FROM execution_records').all()).toEqual([
      expect.objectContaining({ tenant_id: 'org-acme', workspace_id: 'workspace-prod' }),
    ]);
    // The owner does not isolate: another organization in the same workspace reads the record,
    // and the same organization in another workspace does not.
    expect(
      store.queryBySession('sess-scoped', {
        organizationId: 'org-other',
        workspaceId: 'workspace-prod',
      })
    ).toHaveLength(1);
    expect(
      store.queryBySession('sess-scoped', {
        organizationId: 'org-acme',
        workspaceId: 'workspace-dev',
      })
    ).toHaveLength(0);
  });

  test('a record written with no organization is owned by the local tenant, never the workspace', () => {
    store.append({
      sessionId: 'sess-local',
      status: 'working',
      startedAt: Date.now(),
      scope: { workspaceId: 'workspace-prod' },
    });
    store.append({ sessionId: 'sess-unscoped', status: 'working', startedAt: Date.now() });

    expect(
      db
        .prepare(
          'SELECT session_id, tenant_id, workspace_id FROM execution_records ORDER BY session_id'
        )
        .all()
    ).toEqual([
      { session_id: 'sess-local', tenant_id: 'local', workspace_id: 'workspace-prod' },
      { session_id: 'sess-unscoped', tenant_id: 'local', workspace_id: 'default' },
    ]);
  });

  test.each([
    { flags: ['--organization-id', 'org-cli'], tenant: 'org-cli', workspace: 'default' },
    { flags: ['--workspace-id', 'ws-cli'], tenant: 'local', workspace: 'ws-cli' },
    {
      flags: ['--organization-id', 'org-cli', '--workspace-id', 'ws-cli'],
      tenant: 'org-cli',
      workspace: 'ws-cli',
    },
  ])('launch flags $flags reach tenant_id $tenant and workspace_id $workspace', (testCase) => {
    const options = resolveRuntimeLaunchOptions(parseServerCliArgs(testCase.flags), [
      'node',
      'index.js',
    ]);
    const context = resolveRequestIdentityContext(undefined, {
      mode: 'permissive',
      allowPerRequestOverride: true,
      launchDefaults: options.identityDefaults,
      transportMode: 'stdio',
    });
    store.append({
      sessionId: 'sess-flags',
      status: 'working',
      startedAt: Date.now(),
      scope: buildIdentityScope({
        continuityScopeId: context.continuityScopeId,
        workspaceId: context.workspaceId,
        organizationId: context.organizationId,
      }),
    });

    expect(db.prepare('SELECT tenant_id, workspace_id FROM execution_records').all()).toEqual([
      { tenant_id: testCase.tenant, workspace_id: testCase.workspace },
    ]);
  });

  test('queries isolate sessions by workspace even with the same session and chain ids', () => {
    store.append({
      sessionId: 'sess-shared-id',
      chainId: 'chain-shared#1',
      stepNumber: 1,
      status: 'working',
      startedAt: Date.now(),
      scope: { continuityScopeId: 'workspace-a' },
    });
    store.append({
      sessionId: 'sess-shared-id',
      chainId: 'chain-shared#1',
      stepNumber: 1,
      status: 'working',
      startedAt: Date.now() + 1,
      scope: { continuityScopeId: 'workspace-b' },
    });

    const workspaceA = store.queryBySession('sess-shared-id', { continuityScopeId: 'workspace-a' });
    const workspaceB = store.queryBySession('sess-shared-id', { continuityScopeId: 'workspace-b' });

    expect(workspaceA).toHaveLength(1);
    expect(workspaceB).toHaveLength(1);
    expect(workspaceA[0].executionId).not.toBe(workspaceB[0].executionId);
  });

  test('append is best-effort — SQL failures log warn but do not throw', () => {
    db.close();
    const warnLogger = createMockLogger();
    const resilientStore = new ExecutionRecordStore(port, warnLogger);

    // After closing the underlying DB, run() will throw inside the port; the
    // store must absorb the error so emission cannot break pipeline execution.
    expect(() =>
      resilientStore.append({
        sessionId: 'sess-after-close',
        status: 'working',
        startedAt: Date.now(),
      })
    ).not.toThrow();

    expect(warnLogger.warn).toHaveBeenCalled();
  });

  test("a failed run's open steps end as failed, in the run's workspace", () => {
    const scope = { continuityScopeId: 'ws', workspaceId: 'ws', organizationId: 'org' };
    store.append({
      sessionId: 'sess-failed',
      chainId: 'chain-x#1',
      nodeId: 'n1',
      stepNumber: 1,
      status: 'working',
      startedAt: 10,
      scope,
    });

    // As the store tells it: a continuity scope, and no request's workspace.
    new RunEndRecorder(store).record('sess-failed', {
      chainId: 'chain-x#1',
      status: 'failed',
      completedAt: 20,
      telemetry: noTelemetry,
      scope: { continuityScopeId: 'ws' },
    });

    const rows = store.queryBySession('sess-failed', scope);
    expect(rows.map((row) => row.status)).toEqual(['working', 'failed']);
    expect(rows[1]).toMatchObject({
      nodeId: 'n1',
      startedAt: 10,
      completedAt: 20,
      workspaceId: 'ws',
      organizationId: 'org',
    });
  });

  describe('queryRecent', () => {
    test('returns records newest-first by ULID order', () => {
      store.append({ sessionId: 'sess-a', status: 'working', startedAt: 1 });
      store.append({ sessionId: 'sess-b', status: 'working', startedAt: 2 });
      store.append({ sessionId: 'sess-c', status: 'completed', startedAt: 3 });

      const recent = store.queryRecent();

      expect(recent).toHaveLength(3);
      expect(recent.map((r) => r.sessionId)).toEqual(['sess-c', 'sess-b', 'sess-a']);
    });

    test('orders by execution_id, so records sharing a timestamp still sort deterministically', () => {
      // All three share startedAt — a timestamp sort could return any permutation.
      // ULIDs are monotonic, which is why queryRecent orders by execution_id instead.
      const sharedTs = 42;
      const ids = [
        store.append({ sessionId: 's1', status: 'working', startedAt: sharedTs }),
        store.append({ sessionId: 's2', status: 'working', startedAt: sharedTs }),
        store.append({ sessionId: 's3', status: 'working', startedAt: sharedTs }),
      ];

      const recent = store.queryRecent();

      expect(recent.map((r) => r.executionId)).toEqual([...ids].reverse());
    });

    test('honours an explicit limit', () => {
      for (let i = 0; i < 10; i += 1) {
        store.append({ sessionId: `sess-${i}`, status: 'working', startedAt: i });
      }

      expect(store.queryRecent(3)).toHaveLength(3);
    });

    test('clamps a limit above the ceiling instead of reading the whole ledger', () => {
      // Seeded past MAX_RECENT_LIMIT (500) deliberately: with fewer rows than the
      // ceiling this assertion would pass whether or not the clamp exists, and a
      // test that cannot fail proves nothing. execution_records has no retention
      // policy, so an unbounded read is a real risk rather than a hypothetical.
      for (let i = 0; i < 520; i += 1) {
        store.append({ sessionId: `sess-${i}`, status: 'working', startedAt: i });
      }

      expect(store.queryRecent(10_000)).toHaveLength(500);
    });

    test('coerces a non-positive or non-finite limit rather than emitting invalid SQL', () => {
      store.append({ sessionId: 'sess-only', status: 'completed', startedAt: 1 });

      expect(store.queryRecent(0)).toHaveLength(1);
      expect(store.queryRecent(-5)).toHaveLength(1);
      expect(store.queryRecent(Number.NaN)).toHaveLength(1);
    });

    test('excludes rows belonging to another scope', () => {
      store.append({
        sessionId: 'sess-mine',
        status: 'working',
        startedAt: 1,
        scope: { continuityScopeId: 'workspace-a' },
      });
      store.append({
        sessionId: 'sess-theirs',
        status: 'working',
        startedAt: 2,
        scope: { continuityScopeId: 'workspace-b' },
      });

      const mine = store.queryRecent(50, { continuityScopeId: 'workspace-a' });

      expect(mine).toHaveLength(1);
      expect(mine[0]?.sessionId).toBe('sess-mine');
    });

    test('returns an empty array when the ledger holds nothing for the scope', () => {
      expect(store.queryRecent()).toEqual([]);
    });
  });
});
