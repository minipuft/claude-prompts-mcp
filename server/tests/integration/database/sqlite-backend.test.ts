// @lifecycle test - Integration test for SQLite state backend
/**
 * SQLite Backend Integration Test
 *
 * Verifies that the SQLite state backend:
 * 1. Initializes correctly
 * 2. Creates state.db file
 * 3. Can perform basic operations
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  jest,
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
  afterEach,
} from '@jest/globals';

import { SqliteEngine, SqliteStateStore } from '../../../src/infra/database/index.js';
import { testScratchPath } from '../../helpers/scratch-path.js';

// Mock logger
const mockLogger = {
  info: jest.fn() as jest.Mock,
  warn: jest.fn() as jest.Mock,
  error: jest.fn() as jest.Mock,
  debug: jest.fn() as jest.Mock,
};

describe('SQLite State Backend', () => {
  const testDir = testScratchPath('sqlite-test');
  let dbManager: SqliteEngine;

  beforeAll(async () => {
    // Clean up and create test directory
    await fs.rm(testDir, { recursive: true, force: true });
    await fs.mkdir(testDir, { recursive: true });
    dbManager = await SqliteEngine.getInstance(mockLogger as any, {
      dbPath: path.join(testDir, 'runtime-state', 'state.db'),
    });
    await dbManager.initialize();
  });

  afterAll(async () => {
    if (dbManager) {
      await dbManager.shutdown();
    }
    await fs.rm(testDir, { recursive: true, force: true });
  });

  describe('SqliteEngine', () => {
    it('should initialize and create state.db', async () => {
      // Verify state.db was created (node:sqlite writes directly to disk)
      const dbPath = path.join(testDir, 'runtime-state', 'state.db');
      const stat = await fs.stat(dbPath);
      expect(stat.isFile()).toBe(true);
    });

    it('should have correct schema version', async () => {
      const version = dbManager.getSchemaVersion();
      expect(version).toBe(38);
    });

    // These exercise run/queryOne/transaction, not any particular table. They used `tenants`,
    // which Tier 6.3 deleted; `resource_index` is a live table with a real writer.
    it('should execute queries', async () => {
      dbManager.run(
        `INSERT OR IGNORE INTO resource_index (id, type, name, file_path, content_hash, indexed_at)
         VALUES (?, 'prompt', ?, ?, ?, ?)`,
        ['query-probe', 'Query Probe', '/tmp/query-probe.md', 'hash-q', 1]
      );

      const result = dbManager.queryOne<{ id: string; name: string }>(
        `SELECT id, name FROM resource_index WHERE id = ?`,
        ['query-probe']
      );

      expect(result).toEqual({ id: 'query-probe', name: 'Query Probe' });
    });

    it('should support transactions', async () => {
      await dbManager.transaction(async () => {
        dbManager.run(
          `INSERT OR IGNORE INTO resource_index (id, type, name, file_path, content_hash, indexed_at)
           VALUES (?, 'prompt', ?, ?, ?, ?)`,
          ['tx-probe', 'Transaction Probe', '/tmp/tx-probe.md', 'hash-tx', 1]
        );
      });

      const result = dbManager.queryOne<{ id: string }>(
        `SELECT id FROM resource_index WHERE id = ?`,
        ['tx-probe']
      );
      expect(result?.id).toBe('tx-probe');
    });
  });

  describe('SqliteStateStore', () => {
    interface TestState {
      version: number;
      data: string;
    }

    it('should save and load state', async () => {
      const store = new SqliteStateStore<TestState>(
        dbManager,
        {
          tableName: 'kv_state',
          key: 'framework',
          defaultState: () => ({ version: 1, data: 'default' }),
        },
        mockLogger as any
      );

      await store.ensureInitialized();

      // No row exists initially (schema creates table, not default row)
      const existsBefore = await store.exists();
      expect(existsBefore).toBe(false);

      // Load returns default state when no row exists
      const defaultState = await store.load();
      expect(defaultState).toEqual({ version: 1, data: 'default' });

      // Save state
      await store.save({ version: 2, data: 'updated' });

      // Verify exists after save
      const existsAfter = await store.exists();
      expect(existsAfter).toBe(true);

      // Load returns saved state
      const loaded = await store.load();
      expect(loaded).toEqual({ version: 2, data: 'updated' });
    });

    const createStore = (): SqliteStateStore<TestState> =>
      new SqliteStateStore<TestState>(
        dbManager,
        {
          tableName: 'kv_state',
          key: 'framework',
          defaultState: () => ({ version: 1, data: 'default' }),
        },
        mockLogger as any
      );

    it('should read a row by its workspace_id whatever tenant owns it', async () => {
      const store = createStore();

      dbManager.run(`DELETE FROM kv_state WHERE key = 'framework'`);
      dbManager.run(
        `INSERT INTO kv_state (tenant_id, workspace_id, key, state, updated_at)
         VALUES (?, ?, ?, ?, datetime('now'))`,
        [
          'some-owner',
          'owned-workspace',
          'framework',
          JSON.stringify({ version: 9, data: 'owned' }),
        ]
      );

      expect(await store.load({ workspaceId: 'owned-workspace' })).toEqual({
        version: 9,
        data: 'owned',
      });
      // The owner's name is not a scope: asking for a workspace called after it finds nothing.
      expect(await store.exists({ workspaceId: 'some-owner' })).toBe(false);
    });

    it('should write workspace_id as the scope and tenant_id as the owner during save', async () => {
      const store = createStore();

      dbManager.run(`DELETE FROM kv_state WHERE key = 'framework'`);
      await store.save({ version: 5, data: 'canonical' }, { workspaceId: 'workspace-canonical' });
      await store.save(
        { version: 6, data: 'owned' },
        { workspaceId: 'workspace-owned', organizationId: 'org-canonical' }
      );

      const rows = dbManager.query<{ tenant_id: string; workspace_id: string }>(
        `SELECT tenant_id, workspace_id FROM kv_state WHERE key = 'framework' ORDER BY workspace_id`
      );
      expect(rows).toEqual([
        { tenant_id: 'local', workspace_id: 'workspace-canonical' },
        { tenant_id: 'org-canonical', workspace_id: 'workspace-owned' },
      ]);
      const columns = dbManager.query<{ name: string }>(`PRAGMA table_info(kv_state)`);
      expect(columns.map((column) => column.name)).not.toContain('organization_id');
    });

    it('should keep two workspaces apart and let a second owner share one workspace', async () => {
      const store = createStore();
      dbManager.run(`DELETE FROM kv_state WHERE key = 'framework'`);

      await store.save({ version: 1, data: 'alpha' }, { workspaceId: 'ws-alpha' });
      await store.save({ version: 2, data: 'beta' }, { workspaceId: 'ws-beta' });
      expect((await store.load({ workspaceId: 'ws-alpha' })).data).toBe('alpha');
      expect((await store.load({ workspaceId: 'ws-beta' })).data).toBe('beta');
      expect((await store.load({ workspaceId: 'ws-unseen' })).data).toBe('default');

      // Same workspace, another owner: one shared state, the later write wins the read.
      await store.save(
        { version: 3, data: 'alpha-by-org' },
        {
          workspaceId: 'ws-alpha',
          organizationId: 'org-x',
        }
      );
      expect(
        dbManager.query(
          "SELECT tenant_id FROM kv_state WHERE workspace_id = 'ws-alpha' AND key = 'framework'"
        )
      ).toEqual([{ tenant_id: 'org-x' }]);
      expect((await store.load({ workspaceId: 'ws-alpha' })).data).toBe('alpha-by-org');
      expect((await store.load({ workspaceId: 'ws-alpha', organizationId: 'org-y' })).data).toBe(
        'alpha-by-org'
      );

      // Delete is scoped to the workspace and slot, not to the owner or to other workspaces.
      await store.delete({ workspaceId: 'ws-alpha' });
      expect(await store.exists({ workspaceId: 'ws-alpha' })).toBe(false);
      expect((await store.load({ workspaceId: 'ws-beta' })).data).toBe('beta');
    });
  });
});

describe('Schema authority refusal', () => {
  let testDir: string;
  let supportedVersion: number;
  beforeEach(async () => {
    testDir = testScratchPath('sqlite-schema-refusal');
    await fs.mkdir(testDir, { recursive: true });
    const fresh = await SqliteEngine.getInstance(mockLogger as never, {
      dbPath: path.join(testDir, 'supported.db'),
    });
    await fresh.initialize();
    supportedVersion = fresh.getSchemaVersion();
    await fresh.shutdown();
  });
  afterEach(async () => {
    await SqliteEngine.shutdownInstance();
    await fs.rm(testDir, { recursive: true, force: true });
  });

  it('refuses malformed authority without writes and closes the real failed connection', async () => {
    const fixtures = [
      ['empty', 'CREATE TABLE schema_version(version);', /positive safe integer/],
      [
        'multiple',
        'CREATE TABLE schema_version(version); INSERT INTO schema_version VALUES(32),(33);',
        /positive safe integer/,
      ],
      ['wrong-object', 'CREATE VIEW schema_version AS SELECT 33 AS version;', /must be a table/],
      [
        'wrong-column',
        'CREATE TABLE schema_version(other); INSERT INTO schema_version VALUES(33);',
        /no such column/,
      ],
      ['missing', '', /schema_version is absent but application schema exists/],
      [
        'unsafe-integer',
        'CREATE TABLE schema_version(version); INSERT INTO schema_version VALUES(9007199254740992);',
        /too large to be represented as a JavaScript number/,
      ],
      ...['NULL', "'invalid'", '0', '-1', '1.5'].map<[string, string, RegExp]>((value) => [
        value,
        `CREATE TABLE schema_version(version); INSERT INTO schema_version VALUES(${value});`,
        /positive safe integer/,
      ]),
    ] satisfies Array<[string, string, RegExp]>;
    for (const [name, sql, reason] of fixtures) {
      const dbPath = path.join(testDir, `${encodeURIComponent(name)}.db`);
      const seed = new DatabaseSync(dbPath);
      try {
        seed.exec(
          `${sql} CREATE TABLE sentinel(payload BLOB); INSERT INTO sentinel VALUES(x'00ff');`
        );
      } finally {
        seed.close();
      }
      const before = await fs.readFile(dbPath);
      const engine = await SqliteEngine.getInstance(mockLogger as never, { dbPath });
      const close = jest.spyOn(DatabaseSync.prototype, 'close');
      try {
        await expect(engine.initialize()).rejects.toThrow(reason);
        expect(engine.isInitialized()).toBe(false);
        expect(() => engine.getDb()).toThrow('Database not initialized');
        expect(close).toHaveBeenCalledTimes(1);
        const closed = close.mock.contexts[0];
        if (!(closed instanceof DatabaseSync))
          throw new Error(`No native close observed for ${name}`);
        expect(() => closed.prepare('SELECT 1')).toThrow();
        expect(await fs.readFile(dbPath)).toEqual(before);
      } finally {
        close.mockRestore();
        await engine.shutdown();
      }
    }
  });

  it('refuses unreadable authority without overwriting a corrupt database', async () => {
    const dbPath = path.join(testDir, 'corrupt.db');
    const before = Buffer.from('not a sqlite database');
    await fs.writeFile(dbPath, before);
    const engine = await SqliteEngine.getInstance(mockLogger as never, { dbPath });
    await expect(engine.initialize()).rejects.toThrow(`Cannot read schema authority at ${dbPath}`);
    expect(engine.isInitialized()).toBe(false);
    expect(() => engine.getDb()).toThrow('Database not initialized');
    expect(await fs.readFile(dbPath)).toEqual(before);
  });

  it('preserves the schema refusal when closing its failed connection also throws', async () => {
    const dbPath = path.join(testDir, 'close-error.db');
    const seed = new DatabaseSync(dbPath);
    seed.exec('CREATE TABLE schema_version(version);');
    seed.prepare('INSERT INTO schema_version VALUES(?)').run(supportedVersion + 1);
    seed.close();
    const before = await fs.readFile(dbPath);
    const engine = await SqliteEngine.getInstance(mockLogger as never, { dbPath });
    const nativeClose = DatabaseSync.prototype.close;
    let failedHandle: DatabaseSync | undefined;
    const close = jest.spyOn(DatabaseSync.prototype, 'close').mockImplementationOnce(function (
      this: DatabaseSync
    ) {
      failedHandle = this;
      throw new Error('injected close failure');
    });
    try {
      await expect(engine.initialize()).rejects.toThrow(
        `has schema ${supportedVersion + 1}, newer than supported schema ${supportedVersion}`
      );
      expect(engine.isInitialized()).toBe(false);
      expect(() => engine.getDb()).toThrow('Database not initialized');
      expect(await fs.readFile(dbPath)).toEqual(before);
    } finally {
      close.mockRestore();
      if (failedHandle !== undefined) nativeClose.call(failedHandle);
    }
  });

  it('creates the current schema in an existing empty database', async () => {
    const dbPath = path.join(testDir, 'empty.db');
    new DatabaseSync(dbPath).close();
    const engine = await SqliteEngine.getInstance(mockLogger as never, { dbPath });
    await engine.initialize();
    expect(engine.getSchemaVersion()).toBe(supportedVersion);
    expect(engine.query(`SELECT * FROM version_history`)).toEqual([]);
    engine.run(`INSERT INTO resource_index (id, type, name) VALUES ('fresh', 'prompt', 'Fresh')`);
    expect(engine.queryOne<{ id: string }>(`SELECT id FROM resource_index`)).toEqual({
      id: 'fresh',
    });
  });
});

describe('Schema version bump', () => {
  const testDir = testScratchPath('sqlite-schema-bump');
  const dbPath = path.join(testDir, 'runtime-state', 'state.db');
  let engine: SqliteEngine;
  let targetVersion: number;
  let restoredHistoryId: number;

  beforeAll(async () => {
    await fs.rm(testDir, { recursive: true, force: true });
    await fs.mkdir(testDir, { recursive: true });

    engine = await SqliteEngine.getInstance(mockLogger as any, {
      dbPath: path.join(testDir, 'runtime-state', 'state.db'),
    });
    await engine.initialize();
    targetVersion = engine.getSchemaVersion() + 1;

    // A durable row: a resource snapshot backing rollback. Exists nowhere else.
    engine.run(
      `INSERT INTO version_history
         (tenant_id, workspace_id, resource_type, resource_id, version, snapshot, diff_summary,
          description, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        'local',
        'default',
        'prompt',
        'survives-bump',
        1,
        JSON.stringify({ content: 'original' }),
        'initial',
        'pre-bump snapshot',
        new Date().toISOString(),
      ]
    );

    // A durable row: the record of files exported to a client's filesystem.
    engine.run(
      `INSERT INTO skills_sync_manifests
         (client, scope, resource_key, resource_id, resource_type, source_hash, output_hash,
          output_files, exported_at, config_hash)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        'claude',
        'project',
        'prompt:survives-bump',
        'survives-bump',
        'prompt',
        'src-hash',
        'out-hash',
        JSON.stringify(['skills/survives-bump/SKILL.md']),
        new Date().toISOString(),
        'cfg-hash',
      ]
    );

    // A derived row: rebuilt from YAML on startup, so it is expected NOT to survive.
    engine.run(`INSERT INTO resource_index (id, type, name) VALUES (?, ?, ?)`, [
      'discarded-on-bump',
      'prompt',
      'Discarded',
    ]);

    restoredHistoryId = Number(
      engine.queryOne<{ id: number }>(
        `SELECT id FROM version_history WHERE resource_id = 'survives-bump'`
      )?.id
    );
    await engine.shutdown();

    // Reopen with an engine one version ahead and no migration steps, so ensureSchema takes the
    // upgrade branch against today's DDL exactly as the next real bump would.
    engine = await SqliteEngine.getInstance(mockLogger as any, {
      dbPath: path.join(testDir, 'runtime-state', 'state.db'),
      schemaVersion: targetVersion,
      durableMigrations: [],
    });
    await engine.initialize();
  });

  afterAll(async () => {
    if (engine) {
      await engine.shutdown();
    }
    await fs.rm(testDir, { recursive: true, force: true });
  });

  it('recreates the schema at the target version', () => {
    expect(engine.getSchemaVersion()).toBe(targetVersion);
  });

  it('preserves version_history rows across the recreate', () => {
    // version_history is durable: its rows back rollback and exist nowhere else, so the upgrade
    // carries them by snapshot/restore rather than letting the recreate drop them.
    const row = engine.queryOne<{ resource_id: string }>(
      `SELECT resource_id FROM version_history WHERE resource_id = ?`,
      ['survives-bump']
    );

    expect(row?.resource_id).toBe('survives-bump');
  });

  it('preserves skills_sync_manifests rows across the recreate', () => {
    const row = engine.queryOne<{ resource_key: string; output_files: string }>(
      `SELECT resource_key, output_files FROM skills_sync_manifests WHERE client = ? AND scope = ?`,
      ['claude', 'project']
    );

    expect(row?.resource_key).toBe('prompt:survives-bump');
    expect(JSON.parse(row?.output_files ?? '[]')).toEqual(['skills/survives-bump/SKILL.md']);
  });

  it('discards derived tables so they rebuild from YAML', () => {
    const row = engine.queryOne<{ id: string }>(`SELECT id FROM resource_index WHERE id = ?`, [
      'discarded-on-bump',
    ]);

    expect(row).toBeNull();
  });

  it('leaves AUTOINCREMENT able to allocate past the restored ids', () => {
    // The restore carries explicit ids, so the next allocated id must land past them or the
    // next insert collides on the primary key. version_history is the carried table with an
    // AUTOINCREMENT key; skills_sync_manifests (a composite key) must also accept a new row.
    engine.run(
      `INSERT INTO version_history
         (tenant_id, workspace_id, resource_type, resource_id, version, snapshot, created_at)
       VALUES ('local', 'default', 'prompt', 'after-bump', 1, '{}', ?)`,
      [new Date().toISOString()]
    );
    const allocated = engine.queryOne<{ id: number }>(
      `SELECT id FROM version_history WHERE resource_id = 'after-bump'`
    );
    expect(Number(allocated?.id)).toBeGreaterThan(restoredHistoryId);

    engine.run(
      `INSERT INTO skills_sync_manifests
         (client, scope, resource_key, resource_id, resource_type, source_hash, output_hash,
          output_files, exported_at, config_hash)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        'claude',
        'project',
        'prompt:second-entry',
        'second-entry',
        'prompt',
        'h1',
        'h2',
        JSON.stringify(['skills/second-entry/SKILL.md']),
        new Date().toISOString(),
        'cfg-hash',
      ]
    );

    const count = engine.queryOne<{ n: number }>(
      `SELECT COUNT(*) as n FROM skills_sync_manifests WHERE client = ?`,
      ['claude']
    );
    expect(count?.n).toBe(2);
  });

  it('writes the db file to the expected path', async () => {
    const stat = await fs.stat(dbPath);
    expect(stat.isFile()).toBe(true);
  });

  /**
   * Tier 3.3 — v_execution_history reads execution_records directly.
   *
   * v_execution_status selects FROM chain_sessions, which is deleted per-PID at cleanup,
   * so it reports 0 rows for a run that finished. These assert the new view does not
   * inherit that blindness.
   */
  describe('v_execution_history', () => {
    const seed = (sessionId: string, status: string, startedAt: number, step: number | null) => {
      engine.run(
        `INSERT INTO execution_records
           (execution_id, tenant_id, session_id, chain_id, step_number, status, gate_verdicts_json, started_at, completed_at)
         VALUES (?, 'default', ?, 'chain-hist', ?, ?, '[]', ?, ?)`,
        [
          `${sessionId}-${String(startedAt).padStart(6, '0')}`,
          sessionId,
          step,
          status,
          startedAt,
          status === 'working' ? null : startedAt + 5,
        ]
      );
    };

    it('exists after the schema recreate', () => {
      const view = engine.queryOne<{ name: string }>(
        `SELECT name FROM sqlite_master WHERE type = 'view' AND name = 'v_execution_history'`
      );
      expect(view?.name).toBe('v_execution_history');
    });

    it('reports a completed run that v_execution_status cannot see', () => {
      seed('sess-done', 'working', 100, 1);
      seed('sess-done', 'completed', 200, null);

      // chain_sessions is empty here, exactly as it is after PID cleanup in production.
      const oldView = engine.queryOne<{ n: number }>(`SELECT COUNT(*) n FROM v_execution_status`);
      expect(oldView?.n).toBe(0);

      const row = engine.queryOne<{ current_status: string; record_count: number }>(
        `SELECT current_status, record_count FROM v_execution_history WHERE session_id = ?`,
        ['sess-done']
      );
      expect(row?.current_status).toBe('completed');
      expect(row?.record_count).toBe(2);
    });

    it('collapses a session to its newest record by ULID order, not by timestamp', () => {
      // Both rows share started_at; only execution_id disambiguates them.
      engine.run(
        `INSERT INTO execution_records
           (execution_id, tenant_id, session_id, step_number, status, gate_verdicts_json, started_at)
         VALUES ('tie-000001', 'default', 'sess-tie', 1, 'working', '[]', 500)`
      );
      engine.run(
        `INSERT INTO execution_records
           (execution_id, tenant_id, session_id, step_number, status, gate_verdicts_json, started_at, completed_at)
         VALUES ('tie-000002', 'default', 'sess-tie', 2, 'failed', '[]', 500, 505)`
      );

      const row = engine.queryOne<{ current_status: string; current_step: number }>(
        `SELECT current_status, current_step FROM v_execution_history WHERE session_id = ?`,
        ['sess-tie']
      );
      expect(row?.current_status).toBe('failed');
      expect(row?.current_step).toBe(2);
    });

    it('covers every record — the per-session counts sum to the table count', () => {
      const total = engine.queryOne<{ n: number }>(`SELECT COUNT(*) n FROM execution_records`);
      const covered = engine.queryOne<{ n: number }>(
        `SELECT SUM(record_count) n FROM v_execution_history`
      );
      expect(covered?.n).toBe(total?.n);
    });

    describe('identity scope migration removal (Tier 4.5)', () => {
      /**
       * `applyIdentityScopeMigration` did three jobs and was deleted once all three became dead:
       * ALTER TABLE ADD COLUMN (applySchema declares both columns), a NULL backfill (every writer
       * now emits scope), and CREATE INDEX (duplicated in applySchema).
       *
       * The backfill's death is proven by the per-writer tests in Tiers 4.1/4.3/4.6 and the
       * version_history scoping tests. What no other test observes is the *indexes* — they existed
       * in two places, and deleting one copy is only safe because the other covers it. These read
       * sqlite_master directly, so they fail if applySchema's copy is ever removed or renamed.
       */
      const SCOPE_INDEXES = [
        'idx_chain_sessions_workspace',
        'idx_kv_state_workspace',
        'idx_version_history_workspace',
        'idx_resource_changes_workspace',
      ];

      it('creates every scope index from applySchema alone, with no migration running', () => {
        const present = engine
          .query<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'index'`)
          .map((row) => row.name);

        for (const indexName of SCOPE_INDEXES) {
          expect(present).toContain(indexName);
        }
      });

      it('declares workspace_id, and no organization_id, on every table the migration used to ALTER', () => {
        // The ALTER was the compatibility path for databases predating these columns. It is dead
        // only because applySchema declares them and any older database is recreated through it.
        for (const table of [
          'chain_sessions',
          'kv_state',
          'chain_runs',
          'version_history',
          'resource_changes',
        ]) {
          const columns = engine
            .query<{ name: string }>(`PRAGMA table_info(${table})`)
            .map((row) => row.name);

          // v38 dropped organization_id: workspace_id is the one isolating column.
          expect(columns).not.toContain('organization_id');
          expect(columns).toContain('workspace_id');
        }
      });
    });
  });
});
