// @lifecycle test - A basename-era history is readable after the v38 upgrade only by naming it
/**
 * The v38 upgrade keeps every basename-era row under `workspace_id = 'legacy:<old id>'` and adopts
 * none of them (owner ruling Q5). What this pins, over a real v35 file built from
 * `tests/integration/database/fixtures/schema-v35.sql` and upgraded by the production engine:
 *
 *   1. a server running in its new workspace sees no history for the resource — the legacy rows
 *      are not its own (positive control: the rows are in the file);
 *   2. naming the legacy workspace (`source_workspace` on `resource_manager history`/`compare`,
 *      the `readScopeOverride` argument here) reads them, snapshots and version numbers intact;
 *   3. the carried object store still resolves under the new key, byte for byte;
 *   4. reading is read-only: the next write lands in the server's own workspace at version 1 and
 *      the legacy rows are unchanged.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';

import { recordConfigWrite } from '../../../src/cli-shared/config-checkpoint.js';
import {
  loadConfigHistory,
  rollbackConfigVersion,
} from '../../../src/cli-shared/config-restore.js';
import {
  checkRenameHistorySchema,
  deleteVersionRows,
  loadHistory,
  recordResourceWrite,
} from '../../../src/cli-shared/version-history.js';
import { isolateResourceLocations } from '../../helpers/resource-locations.js';
import { loadVersionTree } from '../../../src/cli-shared/object-store.js';
import { SqliteEngine } from '../../../src/infra/database/sqlite-engine.js';
import { VersionHistoryService } from '../../../src/modules/versioning/version-history-service.js';
import { testScratchPath } from '../../helpers/scratch-path.js';
import { createMockLogger } from '../../helpers/test-database.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const V35_SCHEMA = fs.readFileSync(
  path.join(here, '..', 'database', 'fixtures', 'schema-v35.sql'),
  'utf8'
);

const BASENAME_ID = 'claude-prompts-mcp';
const LEGACY = `legacy:${BASENAME_ID}`;
const NEW_WORKSPACE = 'claude-prompts-mcp-901d3b81';
const HASH = `sha256:${'1'.repeat(64)}`;
const BYTES = new Uint8Array([0xef, 0xbb, 0xbf, 0x69, 0x64, 0x00, 0xc3, 0xa9]);
const CREATED = '2026-08-01T00:00:00.000Z';

function seedV35(file: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  try {
    db.exec(V35_SCHEMA);
    const insert = db.prepare(
      `INSERT INTO version_history
         (id, tenant_id, workspace_id, organization_id, resource_type, resource_id, version,
          snapshot, diff_summary, description, created_at, tree_hash, tree_origin)
       VALUES (?, ?, ?, NULL, 'prompt', 'alpha', ?, ?, '', ?, ?, ?, ?)`
    );
    insert.run(1, BASENAME_ID, BASENAME_ID, 1, '{"body":"one"}', 'v1', CREATED, null, null);
    insert.run(
      2,
      BASENAME_ID,
      BASENAME_ID,
      2,
      '{"body":"two"}',
      'v2',
      CREATED,
      'sha256:t',
      'primary'
    );
    db.prepare(
      'INSERT INTO objects (tenant_id, hash, bytes, size, created_at) VALUES (?, ?, ?, ?, ?)'
    ).run(BASENAME_ID, HASH, BYTES, BYTES.length, CREATED);
    db.prepare(
      'INSERT INTO version_entries (version_row_id, tenant_id, path, object_hash) VALUES (?, ?, ?, ?)'
    ).run(2, BASENAME_ID, 'prompt.yaml', HASH);
  } finally {
    db.close();
  }
}

describe('CLI access before the server upgrades a basename-era history', () => {
  const locations = isolateResourceLocations();
  const root = testScratchPath('cli-before-workspace-upgrade');
  const dbPath = path.join(root, 'runtime-state', 'state.db');
  const configPath = path.join(root, 'config.json');
  const ref = { resourceType: 'prompt', resourceId: 'alpha' } as const;
  const repair = /start the MCP server.*upgrade/i;

  beforeEach(() => {
    locations.set({ runtimeRoot: root, projectDir: root });
    seedV35(dbPath);
    fs.writeFileSync(configPath, '{"version":5}');
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('refuses reads, deletes and config rollback while leaving the old database intact', async () => {
    const before = fs.readFileSync(dbPath);
    expect(() => loadHistory(root, ref)).toThrow(repair);
    expect(() => loadConfigHistory(root)).toThrow(repair);
    expect(() => deleteVersionRows(root, ref)).toThrow(repair);
    expect(await rollbackConfigVersion(root, 1)).toMatchObject({
      ok: false,
      refusal: expect.stringMatching(repair),
    });
    expect(fs.readFileSync(dbPath)).toEqual(before);
  });

  it('allows renaming only after the server upgrades an existing history', async () => {
    const before = fs.readFileSync(dbPath);
    expect(() => checkRenameHistorySchema(root)).toThrow(repair);
    expect(fs.readFileSync(dbPath)).toEqual(before);
    const engine = await SqliteEngine.getInstance(createMockLogger(), { dbPath });
    try {
      await engine.initialize();
      expect(() => checkRenameHistorySchema(root)).not.toThrow();
    } finally {
      await SqliteEngine.shutdownInstance();
    }
  });

  it('refuses resource and config edits before either callback can touch a file', async () => {
    const before = fs.readFileSync(dbPath);
    const writes: string[] = [];
    const resource = recordResourceWrite(root, ref, {
      description: 'edit',
      enumerate: () => Promise.reject(new Error('unexpected enumeration')),
      targets: [],
      write: async () => {
        writes.push('resource');
        return { body: 'changed' };
      },
    });
    await expect(resource).rejects.toThrow(repair);
    const config = await recordConfigWrite(configPath, 'edit', () => writes.push('config'));
    expect(writes).toEqual([]);
    expect(config).toMatchObject({ written: false, error: expect.stringMatching(repair) });
    expect(fs.readFileSync(dbPath)).toEqual(before);
  });
});

describe('a basename-era history after the v38 upgrade', () => {
  let testDir: string;
  let engine: SqliteEngine;

  beforeEach(async () => {
    testDir = testScratchPath('legacy-workspace-read');
    const dbPath = path.join(testDir, 'runtime-state', 'state.db');
    seedV35(dbPath);
    engine = await SqliteEngine.getInstance(createMockLogger(), { dbPath });
    await engine.initialize();
    expect(engine.getSchemaVersion()).toBe(38);
  });

  afterEach(async () => {
    await SqliteEngine.shutdownInstance();
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  function service(): VersionHistoryService {
    return new VersionHistoryService({
      logger: createMockLogger(),
      configManager: {
        getVersioningConfig: () => ({ enabled: true, maxVersions: 50, autoVersion: true }),
        getServerRoot: () => testDir,
      },
      dbManager: engine,
      scope: { workspaceId: NEW_WORKSPACE },
    });
  }

  it('is not the new workspace history, and is readable by naming the legacy workspace', async () => {
    // Positive control: the upgrade carried both rows under the legacy workspace.
    expect(
      engine.query<{ workspace_id: string; tenant_id: string; version: number }>(
        'SELECT workspace_id, tenant_id, version FROM version_history ORDER BY version'
      )
    ).toEqual([
      { workspace_id: LEGACY, tenant_id: 'local', version: 1 },
      { workspace_id: LEGACY, tenant_id: 'local', version: 2 },
    ]);

    const svc = service();
    expect(await svc.loadHistory('prompt', 'alpha')).toBeNull();
    // The basename itself is not the legacy workspace either: nothing guesses the prefix.
    expect(await svc.loadHistory('prompt', 'alpha', BASENAME_ID)).toBeNull();

    const legacy = await svc.loadHistory('prompt', 'alpha', LEGACY);
    expect(legacy?.versions.map((entry) => [entry.version, entry.snapshot])).toEqual([
      [2, { body: 'two' }],
      [1, { body: 'one' }],
    ]);
    expect((await svc.getVersion('prompt', 'alpha', 1, LEGACY))?.snapshot).toEqual({
      body: 'one',
    });
    const compared = await svc.compareVersions('prompt', 'alpha', 1, 2, LEGACY);
    expect(compared.success).toBe(true);
  });

  it('keeps its object store readable under the new key', () => {
    const tree = loadVersionTree(engine, { workspaceId: LEGACY, versionRowId: 2 });
    expect(tree.status).toBe('loaded');
    if (tree.status !== 'loaded') throw new Error('unreachable');
    expect(tree.files.map((file) => [file.path, Buffer.from(file.bytes)])).toEqual([
      ['prompt.yaml', Buffer.from(BYTES)],
    ]);
    // Control: the same row id under the new workspace reads nothing.
    expect(loadVersionTree(engine, { workspaceId: NEW_WORKSPACE, versionRowId: 2 }).status).toBe(
      'absent'
    );
  });

  it('a read leaves the legacy rows alone, and the next write starts the new history at 1', async () => {
    const svc = service();
    await svc.loadHistory('prompt', 'alpha', LEGACY);
    const saved = await svc.saveVersion('prompt', 'alpha', { body: 'new' });
    expect(saved.version).toBe(1);

    expect(
      engine.query<{ workspace_id: string; version: number }>(
        'SELECT workspace_id, version FROM version_history ORDER BY workspace_id, version'
      )
    ).toEqual([
      { workspace_id: NEW_WORKSPACE, version: 1 },
      { workspace_id: LEGACY, version: 1 },
      { workspace_id: LEGACY, version: 2 },
    ]);
  });
});
