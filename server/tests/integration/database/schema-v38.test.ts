// @lifecycle test - Upgrade every supported schema through the shipped v38 workspace migration
/**
 * The v35 fixture is a dump of the engine's sqlite_master. The two later releases added disk
 * edit evidence (v36) and removed unused manifest version stamps (v37). Exercise each starting
 * schema with the same rows, including stale workspace columns and a hash shared across projects.
 * Only a config location retains its key. All other old tenant ids require explicit legacy reads.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';

import { SqliteEngine } from '../../../src/infra/database/sqlite-engine.js';
import { testScratchPath } from '../../helpers/scratch-path.js';
import { readOnly, readShape } from '../../helpers/state-db-shape.js';
import { createMockLogger } from '../../helpers/test-database.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const V35_SCHEMA = fs.readFileSync(path.join(here, 'fixtures', 'schema-v35.sql'), 'utf8');

const logger = createMockLogger();

const REPO = 'claude-prompts-mcp';
const WORKTREE = 'claude-prompts-mcp-ws-3.2';
const CONFIG = 'config:0123456789abcdef';
const CREATED = '2026-08-01T00:00:00.000Z';
const H1 = `sha256:${'1'.repeat(64)}`;
const H2 = `sha256:${'2'.repeat(64)}`;
const T1 = `sha256:${'a'.repeat(64)}`;
const T2 = `sha256:${'b'.repeat(64)}`;
/** A NUL, a BOM and a non-ASCII byte: what a lossy BLOB round trip would mangle. */
const BYTES_1 = new Uint8Array([0xef, 0xbb, 0xbf, 0x69, 0x64, 0x00, 0xc3, 0xa9]);
const BYTES_2 = new Uint8Array([0x23, 0x20, 0x6e, 0x6f, 0x74, 0x65, 0x0a]);

/**
 * Pre-upgrade `version_history` rows: [id, tenant_id, workspace_id, organization_id, resource_type,
 * resource_id, version, tree_hash, tree_origin]. Row 3's workspace differs from its tenant and
 * row 5 has none, so a step that kept the old `workspace_id` would be visible.
 */
const HISTORY: ReadonlyArray<
  readonly [
    number,
    string,
    string | null,
    string | null,
    string,
    string,
    number,
    string | null,
    string | null,
  ]
> = [
  [1, REPO, REPO, null, 'prompt', 'alpha', 1, null, null],
  [2, REPO, REPO, null, 'prompt', 'alpha', 2, T1, 'primary'],
  [3, REPO, 'stale-workspace', 'org-x', 'gate', 'review', 1, null, null],
  [4, 'server', 'server', null, 'prompt', 'alpha', 1, null, null],
  [5, 'default', null, null, 'prompt', 'strategicImplement', 1, null, null],
  [6, CONFIG, CONFIG, null, 'config', 'config', 1, null, null],
  [7, WORKTREE, WORKTREE, null, 'prompt', 'alpha', 1, T2, 'overlay'],
];

/** The v38 `workspace_id` each row must carry, by id. */
const EXPECTED_WORKSPACE: Readonly<Record<number, string>> = {
  1: `legacy:${REPO}`,
  2: `legacy:${REPO}`,
  3: `legacy:${REPO}`,
  4: 'legacy:server',
  5: 'legacy:default',
  6: CONFIG,
  7: `legacy:${WORKTREE}`,
};

type Row = Record<string, unknown>;

type SourceVersion = 35 | 36 | 37;

function seed(file: string, from: SourceVersion, history = HISTORY): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA foreign_keys = ON');
    db.exec(V35_SCHEMA);
    if (from >= 36) {
      db.exec('ALTER TABLE resource_changes ADD COLUMN version_recorded INTEGER');
      db.exec('ALTER TABLE resource_changes ADD COLUMN reason TEXT');
    }
    if (from >= 37) {
      db.exec('ALTER TABLE skills_sync_manifests DROP COLUMN version');
      db.exec('ALTER TABLE skills_sync_manifests DROP COLUMN version_date');
    }
    db.prepare('UPDATE schema_version SET version = ?').run(from);
    db.exec("INSERT INTO kv_state (tenant_id, key, state) VALUES ('ws', 'arg_history', '{}')");
    const insertHistory = db.prepare(
      `INSERT INTO version_history
         (id, tenant_id, workspace_id, organization_id, resource_type, resource_id, version,
          snapshot, diff_summary, description, created_at, tree_hash, tree_origin)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?)`
    );
    for (const [id, tenant, workspace, org, type, resourceId, version, tree, origin] of history) {
      const snapshot = JSON.stringify({ id: resourceId, version, tenant });
      insertHistory.run(
        id,
        tenant,
        workspace,
        org,
        type,
        resourceId,
        version,
        snapshot,
        `v${version}`,
        CREATED,
        tree,
        origin
      );
    }
    const insertObject = db.prepare(
      'INSERT INTO objects (tenant_id, hash, bytes, size, created_at) VALUES (?, ?, ?, ?, ?)'
    );
    insertObject.run(REPO, H1, BYTES_1, BYTES_1.length, CREATED);
    insertObject.run(REPO, H2, BYTES_2, BYTES_2.length, CREATED);
    insertObject.run(WORKTREE, H1, BYTES_1, BYTES_1.length, CREATED);
    const insertEntry = db.prepare(
      'INSERT INTO version_entries (version_row_id, tenant_id, path, object_hash) VALUES (?, ?, ?, ?)'
    );
    insertEntry.run(2, REPO, 'prompt.yaml', H1);
    insertEntry.run(2, REPO, 'notes.md', H2);
    insertEntry.run(7, WORKTREE, 'prompt.yaml', H1);
    db.prepare(
      `INSERT INTO skills_sync_manifests
         (client, scope, resource_key, resource_id, resource_type, source_hash, output_hash,
          output_files, exported_at, config_hash)
       VALUES ('claude', 'project', 'prompt:alpha', 'alpha', 'prompt', 'src', 'out', '[]', ?, 'cfg')`
    ).run(CREATED);
    if (from < 37) {
      db.exec("UPDATE skills_sync_manifests SET version = 3, version_date = '2026-01-01'");
    }
  } finally {
    db.close();
  }
}

/** Every row of `table`, ordered by `order`, with BLOBs as hex so rows compare with `toEqual`. */
function readRows(file: string, table: string, order: string): Row[] {
  return readOnly(file, (db) =>
    (db.prepare(`SELECT * FROM "${table}" ORDER BY ${order}`).all() as Row[]).map((row) =>
      Object.fromEntries(
        Object.entries(row).map(([key, value]) => [
          key,
          value instanceof Uint8Array ? Buffer.from(value).toString('hex') : value,
        ])
      )
    )
  );
}

function readVersion(file: string): unknown {
  return readOnly(
    file,
    (db) => (db.prepare('SELECT version FROM schema_version').get() as { version: unknown }).version
  );
}

/** What a pre-upgrade row must become: owner `'local'`, `workspace` as given, `organization_id` gone. */
function rekeyed(row: Row, workspace: string): Row {
  const { organization_id: _dropped, ...rest } = row;
  return { ...rest, tenant_id: 'local', workspace_id: workspace };
}

/** The v38 location of an old tenant, as the plan specifies it. */
function locationOf(tenant: unknown): string {
  return String(tenant).startsWith('config:') ? String(tenant) : `legacy:${String(tenant)}`;
}

describe.each([35, 36, 37] as const)('schema v%i → v38', (from) => {
  let testDir: string;
  let dbPath: string;

  beforeEach(() => {
    testDir = testScratchPath('schema-v38');
    dbPath = path.join(testDir, 'runtime-state', 'state.db');
  });

  afterEach(async () => {
    await SqliteEngine.shutdownInstance();
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  /** Open `dbPath` with the production engine: target v38, the shipped registry. */
  async function upgrade(): Promise<void> {
    const engine = await SqliteEngine.getInstance(logger, { dbPath });
    await engine.initialize();
    expect(engine.getSchemaVersion()).toBe(38);
    await engine.shutdown();
  }

  it('carries every durable row with exactly its specified owner and workspace', async () => {
    seed(dbPath, from);
    const history = readRows(dbPath, 'version_history', 'id');
    const objects = readRows(dbPath, 'objects', 'tenant_id, hash');
    const entries = readRows(dbPath, 'version_entries', 'version_row_id, path');
    const manifests = readRows(dbPath, 'skills_sync_manifests', 'resource_key');
    expect(history).toHaveLength(HISTORY.length);
    expect(manifests).toHaveLength(1);
    expect(readRows(dbPath, 'kv_state', 'key')).toHaveLength(1);

    await upgrade();

    expect(readVersion(dbPath)).toBe(38);
    expect(readRows(dbPath, 'version_history', 'id')).toEqual(
      history.map((row) => rekeyed(row, EXPECTED_WORKSPACE[Number(row['id'])] ?? '<unmapped>'))
    );
    const order = (rows: Row[]): Row[] =>
      [...rows].sort((a, b) =>
        `${String(a['workspace_id'])} ${String(a['hash'])}`.localeCompare(
          `${String(b['workspace_id'])} ${String(b['hash'])}`
        )
      );
    expect(order(readRows(dbPath, 'objects', 'hash'))).toEqual(
      order(objects.map((row) => rekeyed(row, locationOf(row['tenant_id']))))
    );
    expect(readRows(dbPath, 'version_entries', 'version_row_id, path')).toEqual(
      entries.map((row) => rekeyed(row, locationOf(row['tenant_id'])))
    );
    expect(readRows(dbPath, 'skills_sync_manifests', 'resource_key')).toEqual(
      manifests.map(({ version: _version, version_date: _date, ...retained }) => retained)
    );
    expect(readRows(dbPath, 'kv_state', 'key')).toEqual([]);
    const changes = readOnly(dbPath, (db) =>
      db
        .prepare('PRAGMA table_info(resource_changes)')
        .all()
        .map((row) => row['name'])
    );
    expect(changes).toEqual(expect.arrayContaining(['version_recorded', 'reason']));

    // The one hash two old tenants held is still two objects, one per location.
    expect(
      readOnly(dbPath, (db) =>
        db.prepare('SELECT workspace_id FROM objects WHERE hash = ? ORDER BY workspace_id').all(H1)
      )
    ).toEqual([{ workspace_id: `legacy:${REPO}` }, { workspace_id: `legacy:${WORKTREE}` }]);

    for (const table of [
      'version_history',
      'resource_changes',
      'kv_state',
      'chain_sessions',
      'chain_runs',
      'execution_records',
    ]) {
      const columns = readOnly(dbPath, (db) =>
        (db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>).map(
          (column) => column.name
        )
      );
      expect(columns).not.toContain('organization_id');
      expect(columns).toContain('workspace_id');
    }
  });

  it('leaves every entry resolving its object and its version row', async () => {
    seed(dbPath, from);
    await upgrade();

    const joined = readOnly(dbPath, (db) =>
      db
        .prepare(
          `SELECT ve.version_row_id, ve.path, vh.workspace_id AS row_workspace, o.size
           FROM version_entries ve
           JOIN version_history vh
             ON vh.id = ve.version_row_id
            AND vh.tenant_id = ve.tenant_id AND vh.workspace_id = ve.workspace_id
           JOIN objects o
             ON o.tenant_id = ve.tenant_id AND o.workspace_id = ve.workspace_id
            AND o.hash = ve.object_hash
           ORDER BY ve.version_row_id, ve.path`
        )
        .all()
    );
    expect(joined).toEqual([
      { version_row_id: 2, path: 'notes.md', row_workspace: `legacy:${REPO}`, size: 7 },
      { version_row_id: 2, path: 'prompt.yaml', row_workspace: `legacy:${REPO}`, size: 8 },
      { version_row_id: 7, path: 'prompt.yaml', row_workspace: `legacy:${WORKTREE}`, size: 8 },
    ]);

    const foreignKeyCheck = (): unknown[] =>
      readOnly(dbPath, (db) => db.prepare('PRAGMA foreign_key_check').all());
    expect(foreignKeyCheck()).toEqual([]);

    // Positive control: an entry naming a location that holds no such object must be reported.
    const raw = new DatabaseSync(dbPath);
    raw.exec('PRAGMA foreign_keys = OFF');
    raw
      .prepare(
        `INSERT INTO version_entries (version_row_id, tenant_id, workspace_id, path, object_hash)
         VALUES (4, 'local', 'legacy:server', 'orphan.yaml', ?)`
      )
      .run(H1);
    raw.close();
    expect(foreignKeyCheck()).toHaveLength(1);
  });

  it('backs up the original version, history and manifest before upgrading', async () => {
    seed(dbPath, from);
    const before = readRows(dbPath, 'version_history', 'id');

    await upgrade();

    const backup = `${dbPath}.v${from}.bak`;
    expect(fs.existsSync(backup)).toBe(true);
    expect(readVersion(backup)).toBe(from);
    expect(readRows(backup, 'version_history', 'id')).toEqual(before);
    const [manifest] = readRows(backup, 'skills_sync_manifests', 'resource_key');
    if (from < 37) {
      expect(manifest).toMatchObject({ version: 3, version_date: '2026-01-01' });
    } else {
      expect(manifest).not.toHaveProperty('version');
      expect(manifest).not.toHaveProperty('version_date');
    }
  });

  it('leaves a migrated file with the same schema shape as a fresh v38 one', async () => {
    seed(dbPath, from);
    await upgrade();
    const migrated = readShape(dbPath);

    const freshPath = path.join(testDir, 'fresh', 'state.db');
    const fresh = await SqliteEngine.getInstance(logger, { dbPath: freshPath });
    await fresh.initialize();
    await fresh.shutdown();
    const created = readShape(freshPath);

    expect(Object.keys(migrated.tables).length).toBeGreaterThan(0);
    expect(migrated.views.length).toBeGreaterThan(0);
    expect(migrated).toEqual(created);

    // Positive control: one extra index must make the shapes differ.
    const raw = new DatabaseSync(dbPath);
    raw.exec('CREATE INDEX control_extra ON objects(created_at)');
    raw.close();
    expect(readShape(dbPath)).not.toEqual(created);
  });

  it('refuses a row with no tenant and leaves the source unchanged', async () => {
    seed(dbPath, from, [...HISTORY, [8, '', '', null, 'prompt', 'nameless', 1, null, null]]);
    const before = readRows(dbPath, 'version_history', 'id');

    const error: unknown = await (async () => {
      const engine = await SqliteEngine.getInstance(logger, { dbPath });
      await engine.initialize();
    })().catch((failure: unknown) => failure);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/version_history: a row has no tenant_id/);
    await SqliteEngine.shutdownInstance();
    expect(readVersion(dbPath)).toBe(from);
    expect(readRows(dbPath, 'version_history', 'id')).toEqual(before);
  });
});
