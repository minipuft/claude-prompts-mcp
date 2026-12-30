// @lifecycle test - State rows nothing reads any more are removed when the database opens.
/**
 * `kv_state` key `arg_history` held runs' arguments and answers. Its writer and reader are gone, so
 * `session clear` cannot reach it: a database an older server wrote would keep those answers.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { SqliteEngine } from '../../../src/infra/database/sqlite-engine.js';
import { testScratchPath } from '../../helpers/scratch-path.js';

const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };

describe('retired state rows', () => {
  let testDir: string;
  let dbPath: string;

  const open = async (): Promise<SqliteEngine> => {
    const engine = await SqliteEngine.getInstance(logger as never, { dbPath });
    await engine.initialize();
    return engine;
  };

  beforeEach(async () => {
    testDir = testScratchPath('retired-state-rows');
    dbPath = path.join(testDir, 'runtime-state', 'state.db');
    await fs.mkdir(path.dirname(dbPath), { recursive: true });
    await (await open()).shutdown();
  });

  afterEach(async () => {
    await SqliteEngine.shutdownInstance();
    await fs.rm(testDir, { recursive: true, force: true });
  });

  it('removes the argument history of every workspace and keeps the other state', async () => {
    const seed = new DatabaseSync(dbPath);
    const insert = seed.prepare('INSERT INTO kv_state (tenant_id, key, state) VALUES (?, ?, ?)');
    insert.run('ws-a', 'arg_history', '{"chains":{"s":[{"stepResult":"SECRET"}]}}');
    insert.run('ws-b', 'arg_history', '{"chains":{}}');
    insert.run('ws-a', 'gates', '{}');
    seed.close();

    const engine = await open();

    expect(engine.query('SELECT tenant_id, key FROM kv_state ORDER BY tenant_id, key')).toEqual([
      { tenant_id: 'ws-a', key: 'gates' },
    ]);
  });
});
