// @lifecycle test - Shared database helpers for SQLite-backed tests
/**
 * Test Database Helpers
 *
 * Reduces boilerplate for tests that need a real SqliteEngine.
 * Each helper creates isolated temp directories with automatic cleanup.
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { jest } from '@jest/globals';

import { SqliteEngine } from '../../src/infra/database/index.js';

import type { Logger } from '../../src/shared/types/index.js';
import { testScratchPath } from './scratch-path.js';

/**
 * Create a mock logger with jest.fn() spies.
 */
export function createMockLogger(): Logger {
  return {
    info: jest.fn() as jest.Mock,
    warn: jest.fn() as jest.Mock,
    error: jest.fn() as jest.Mock,
    debug: jest.fn() as jest.Mock,
  } as unknown as Logger;
}

export interface TestDatabaseContext {
  dbManager: SqliteEngine;
  testDir: string;
  logger: Logger;
  /** Shut down the SqliteEngine and remove the temp directory */
  cleanup: () => Promise<void>;
}

/**
 * Create a SqliteEngine backed by a temp directory.
 * Call `cleanup()` in afterAll/afterEach to tear down.
 *
 * @param suffix - Optional suffix for the temp dir name (avoids collisions in parallel tests)
 */
export async function createTestDatabaseManager(
  suffix: string = 'default'
): Promise<TestDatabaseContext> {
  const testDir = testScratchPath(`db-test-${suffix}`);
  await fs.rm(testDir, { recursive: true, force: true });
  await fs.mkdir(testDir, { recursive: true });

  const logger = createMockLogger();
  const dbManager = await SqliteEngine.getInstance(logger, {
    dbPath: path.join(testDir, 'runtime-state', 'state.db'),
  });
  await dbManager.initialize();

  return {
    dbManager,
    testDir,
    logger,
    cleanup: async () => {
      try {
        await dbManager.shutdown();
      } catch {
        // Ignore shutdown errors in cleanup
      }
      await fs.rm(testDir, { recursive: true, force: true });
    },
  };
}

/**
 * Create `<serverRoot>/runtime-state/state.db` with the real engine schema, then close it.
 *
 * For consumers that open `state.db` themselves and must NOT own its DDL — currently
 * `cli-shared/version-history.ts`. That module used to carry its own `ensure_schema()`,
 * so tests only had to `mkdir runtime-state` and the CLI would invent the table. It no
 * longer does: a second DDL whose shape predated the scope columns left the server unable
 * to boot. Tests now bootstrap through the one owner, which also means they exercise the
 * schema the server actually creates rather than a test-only approximation.
 *
 * The engine is shut down before returning so the caller can open its own handle, and so
 * the `SqliteEngine` singleton does not leak into the next test.
 */
export async function seedStateDbSchema(serverRoot: string): Promise<void> {
  const engine = await SqliteEngine.getInstance(createMockLogger(), {
    dbPath: path.join(serverRoot, 'runtime-state', 'state.db'),
  });
  await engine.initialize();
  await engine.shutdown();
}
