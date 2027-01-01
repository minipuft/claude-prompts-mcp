// @lifecycle test - Two workspaces on one state.db, same resource id and same bytes, stay apart
/**
 * Since schema v38 `workspace_id` is the one column that isolates a history, and every row's owner
 * (`tenant_id`) is `'local'`. So two workspaces holding the SAME resource id with the SAME file
 * bytes differ in exactly one column, and that column has to carry the whole separation:
 *
 *   1. each workspace reads only its own history, through every read the service exposes;
 *   2. a delete in one workspace sweeps that workspace's objects, although the other workspace
 *      still references the same hash under the same owner, and leaves the other's objects alone;
 *   3. a prune in one workspace keeps an object its own remaining row references and touches
 *      nothing in the other;
 *   4. the startup referential check finds an entry whose object exists only in the OTHER
 *      workspace, rather than treating that copy as this entry's object.
 *
 * Every absence carries a positive control: the other workspace's rows and objects are asserted
 * present first, so "A does not see B" cannot pass against a reader that sees nothing.
 */

import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { DANGLING_ENTRY_SQL } from '../../../src/infra/database/version-tree-fsck.js';
import { VersionHistoryService } from '../../../src/modules/versioning/version-history-service.js';
import { createTestDatabaseManager } from '../../helpers/test-database.js';

import type { TestDatabaseContext } from '../../helpers/test-database.js';
import type { ResourceFileLocatorPort } from '../../../src/shared/utils/resource-file-set.js';

const WORKSPACE_A = 'isolation-a-0000aaaa';
const WORKSPACE_B = 'isolation-b-0000bbbb';
const GUIDANCE = '# guidance both workspaces hold, byte for byte\n';

let ctx: TestDatabaseContext;
let gatesRoot: string;

function locator(): ResourceFileLocatorPort {
  return {
    locate: async (resourceType, resourceId) => {
      const entryPath = path.join(gatesRoot, resourceId, 'gate.yaml');
      try {
        await readFile(entryPath);
      } catch {
        return { located: false, reason: `no gate.yaml for ${resourceType} '${resourceId}'` };
      }
      return { located: true, entryPath, roots: { primary: gatesRoot } };
    },
  };
}

function serviceIn(workspaceId: string, maxVersions = 10): VersionHistoryService {
  return new VersionHistoryService({
    logger: ctx.logger,
    configManager: {
      getVersioningConfig: () => ({ enabled: true, maxVersions, autoVersion: true }),
      getServerRoot: () => ctx.testDir,
    },
    dbManager: ctx.dbManager,
    scope: { workspaceId },
    resourceFileLocator: locator(),
  });
}

async function writeGate(body: string): Promise<void> {
  const dir = path.join(gatesRoot, 'alpha');
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'gate.yaml'), `id: alpha\nguidanceFile: guidance.md\n${body}`);
  await writeFile(path.join(dir, 'guidance.md'), GUIDANCE);
}

function objectsIn(workspaceId: string): Array<{ tenant_id: string; hash: string }> {
  return ctx.dbManager.query(
    'SELECT tenant_id, hash FROM objects WHERE workspace_id = ? ORDER BY hash',
    [workspaceId]
  );
}

function guidanceHash(): string {
  const row = ctx.dbManager.queryOne<{ object_hash: string }>(
    `SELECT DISTINCT object_hash FROM version_entries WHERE path = 'guidance.md'`
  );
  return row?.object_hash ?? '';
}

describe('two workspaces on one state.db, same resource id and same bytes', () => {
  beforeEach(async () => {
    ctx = await createTestDatabaseManager('workspace-isolation');
    gatesRoot = path.join(ctx.testDir, 'resources', 'gates');
  });

  afterEach(async () => {
    await ctx.cleanup();
  });

  it('each workspace reads only its own history, through every read', async () => {
    await writeGate('name: One\n');
    await serviceIn(WORKSPACE_A).saveVersion('gate', 'alpha', { v: 'a1' }, { description: 'a1' });
    await serviceIn(WORKSPACE_A).saveVersion('gate', 'alpha', { v: 'a2' }, { description: 'a2' });
    await serviceIn(WORKSPACE_B).saveVersion('gate', 'alpha', { v: 'b1' }, { description: 'b1' });

    // Positive control: both histories are in the file, under one owner.
    expect(
      ctx.dbManager.query<{ workspace_id: string; tenant_id: string }>(
        'SELECT DISTINCT workspace_id, tenant_id FROM version_history ORDER BY workspace_id'
      )
    ).toEqual([
      { workspace_id: WORKSPACE_A, tenant_id: 'local' },
      { workspace_id: WORKSPACE_B, tenant_id: 'local' },
    ]);

    const a = serviceIn(WORKSPACE_A);
    const b = serviceIn(WORKSPACE_B);
    expect((await a.loadHistory('gate', 'alpha'))?.versions.map((v) => v.description)).toEqual([
      'a2',
      'a1',
    ]);
    expect((await b.loadHistory('gate', 'alpha'))?.versions.map((v) => v.description)).toEqual([
      'b1',
    ]);
    expect(await b.getVersion('gate', 'alpha', 2)).toBeNull();
    expect((await b.compareVersions('gate', 'alpha', 1, 2)).success).toBe(false);

    // A watcher deciding whether to bridge an edit must ignore snapshots in other workspaces.
    expect(await a.compareWithLatest('gate', 'alpha', { v: 'a2' })).toBe('same');
    expect(await b.compareWithLatest('gate', 'alpha', { v: 'a2' })).toBe('different');
    expect(await a.holdsSnapshot('gate', 'alpha', { v: 'a1' })).toBe(true);
    expect(await b.holdsSnapshot('gate', 'alpha', { v: 'a1' })).toBe(false);

    expect(await a.findRestoringVersion('gate', 'alpha', () => true)).toBe(2);
    expect(await b.findRestoringVersion('gate', 'alpha', () => true)).toBe(1);

    // Byte restore reads its own workspace's tree: B's version 1 restores B's recorded bytes.
    const plan = await b.planByteRestore('gate', 'alpha', 1);
    expect(plan.status).toBe('ready');
  });

  it('a delete sweeps its own objects though the other workspace references the same hash', async () => {
    await writeGate('name: One\n');
    await serviceIn(WORKSPACE_A).saveVersion('gate', 'alpha', { v: 'a1' }, {});
    await serviceIn(WORKSPACE_B).saveVersion('gate', 'alpha', { v: 'b1' }, {});

    const shared = guidanceHash();
    // Positive control: each workspace holds its own copy of the same hash, under the same owner.
    expect(objectsIn(WORKSPACE_A)).toContainEqual({ tenant_id: 'local', hash: shared });
    expect(objectsIn(WORKSPACE_B)).toContainEqual({ tenant_id: 'local', hash: shared });
    const bBefore = objectsIn(WORKSPACE_B);

    const removed = await serviceIn(WORKSPACE_A).deleteHistory('gate', 'alpha');
    expect(removed).toBe(1);

    expect(objectsIn(WORKSPACE_A)).toEqual([]);
    expect(objectsIn(WORKSPACE_B)).toEqual(bBefore);
    expect((await serviceIn(WORKSPACE_B).loadHistory('gate', 'alpha'))?.versions).toHaveLength(1);
  });

  it('a prune keeps what its own remaining row references and touches nothing next door', async () => {
    await writeGate('name: One\n');
    await serviceIn(WORKSPACE_B).saveVersion('gate', 'alpha', { v: 'b1' }, {});
    const bBefore = objectsIn(WORKSPACE_B);

    const a = serviceIn(WORKSPACE_A, 1);
    await a.saveVersion('gate', 'alpha', { v: 'a1' }, {});
    await writeGate('name: Two\n');
    await a.saveVersion('gate', 'alpha', { v: 'a2' }, {});

    // A kept one row; its guidance object is still referenced by that row, so it stays, and the
    // first gate.yaml object (referenced only by the pruned row) went.
    expect((await a.loadHistory('gate', 'alpha'))?.versions.map((v) => v.version)).toEqual([2]);
    expect(objectsIn(WORKSPACE_A).map((row) => row.hash)).toContain(guidanceHash());
    expect(objectsIn(WORKSPACE_A)).toHaveLength(2);
    expect(objectsIn(WORKSPACE_B)).toEqual(bBefore);
  });

  it('the referential check reports an entry whose object exists only in the other workspace', async () => {
    await writeGate('name: One\n');
    await serviceIn(WORKSPACE_A).saveVersion('gate', 'alpha', { v: 'a1' }, {});
    await serviceIn(WORKSPACE_B).saveVersion('gate', 'alpha', { v: 'b1' }, {});
    expect(ctx.dbManager.query(DANGLING_ENTRY_SQL)).toEqual([]);

    // A third opener without constraints removed A's copy; B's copy of the same hash remains.
    ctx.dbManager.run('PRAGMA foreign_keys = OFF');
    ctx.dbManager.run('DELETE FROM objects WHERE workspace_id = ? AND hash = ?', [
      WORKSPACE_A,
      guidanceHash(),
    ]);
    ctx.dbManager.run('PRAGMA foreign_keys = ON');
    expect(objectsIn(WORKSPACE_B).map((row) => row.hash)).toContain(guidanceHash());

    const aRow = ctx.dbManager.queryOne<{ id: number }>(
      'SELECT id FROM version_history WHERE workspace_id = ?',
      [WORKSPACE_A]
    );
    expect(ctx.dbManager.query(DANGLING_ENTRY_SQL)).toEqual([{ version_row_id: aRow?.id }]);
    expect((await serviceIn(WORKSPACE_A).planByteRestore('gate', 'alpha', 1)).status).toBe(
      'refused'
    );
  });
});
