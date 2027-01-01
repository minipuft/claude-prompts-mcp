import { afterAll, beforeAll, describe, expect, jest, test } from '@jest/globals';

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import {
  GateStateStore,
  type PersistedGateSystemState,
} from '../../../src/engine/gates/gate-state-store.js';
import { SqliteEngine, SqliteStateStore } from '../../../src/infra/database/index.js';

import type { Logger } from '../../../src/infra/logging/index.js';

const createLogger = (): Logger =>
  ({
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  }) as unknown as Logger;

function createStateStore(
  dbManager: SqliteEngine,
  logger: Logger
): SqliteStateStore<PersistedGateSystemState> {
  return new SqliteStateStore<PersistedGateSystemState>(
    dbManager,
    {
      tableName: 'kv_state',
      key: 'gates',
      defaultState: () => ({
        enabled: true,
        enabledAt: new Date().toISOString(),
        enableReason: 'System initialization (default enabled)',
        validationMetrics: {
          totalValidations: 0,
          successfulValidations: 0,
          averageValidationTime: 0,
          lastValidationTime: null,
        },
      }),
    },
    logger
  );
}

describe('GateStateStore (persistence)', () => {
  let tmpRoot: string;
  let dbManager: SqliteEngine;

  beforeAll(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-state-'));
    dbManager = await SqliteEngine.getInstance(createLogger() as any, {
      dbPath: path.join(tmpRoot, 'runtime-state', 'state.db'),
    });
    await dbManager.initialize();
  });

  afterAll(async () => {
    if (dbManager) {
      await dbManager.shutdown();
    }
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {}
  });

  test('writes and restores gate state across instances', async () => {
    const logger = createLogger();
    const storeA = createStateStore(dbManager, logger);
    const managerA = new GateStateStore(logger, storeA);
    await managerA.initialize();

    await managerA.disableGateSystem('unit-disable');

    const persisted = await storeA.load();
    expect(persisted.enabled).toBe(false);

    const storeB = createStateStore(dbManager, logger);
    const managerB = new GateStateStore(logger, storeB);
    await managerB.initialize();

    expect(managerB.getCurrentState().enabled).toBe(false);
  });

  test('isolates gate state and metrics by workspace scope key', async () => {
    const logger = createLogger();
    const store = createStateStore(dbManager, logger);
    const manager = new GateStateStore(logger, store);
    await manager.initialize();

    const defaultBefore = manager.getCurrentState();
    const ensureScopedEnabled = async (workspaceId: string, enabled: boolean): Promise<void> => {
      const initialEnabled = manager.getCurrentState({ workspaceId }).enabled;
      if (initialEnabled === enabled) {
        if (enabled) {
          await manager.disableGateSystem(`${workspaceId}-force-disable`, { workspaceId });
        } else {
          await manager.enableGateSystem(`${workspaceId}-force-enable`, { workspaceId });
        }
      }

      if (enabled) {
        await manager.enableGateSystem(`${workspaceId}-enable`, { workspaceId });
      } else {
        await manager.disableGateSystem(`${workspaceId}-disable`, { workspaceId });
      }
    };

    await ensureScopedEnabled('workspace-a', false);
    manager.recordValidation(true, 120, { workspaceId: 'workspace-a' });

    await ensureScopedEnabled('workspace-b', true);
    manager.recordValidation(false, 300, { workspaceId: 'workspace-b' });

    const workspaceAState = manager.getCurrentState({ workspaceId: 'workspace-a' });
    const workspaceBState = manager.getCurrentState({ workspaceId: 'workspace-b' });
    const defaultState = manager.getCurrentState();

    expect(workspaceAState.enabled).toBe(false);
    expect(workspaceAState.validationMetrics.totalValidations).toBe(1);
    expect(workspaceAState.validationMetrics.successfulValidations).toBe(1);

    expect(workspaceBState.enabled).toBe(true);
    expect(workspaceBState.validationMetrics.totalValidations).toBe(1);
    expect(workspaceBState.validationMetrics.successfulValidations).toBe(0);

    expect(defaultState.enabled).toBe(defaultBefore.enabled);
    expect(defaultState.validationMetrics.totalValidations).toBe(
      defaultBefore.validationMetrics.totalValidations
    );

    const healthA = manager.getSystemHealth({ workspaceId: 'workspace-a' });
    const healthB = manager.getSystemHealth({ workspaceId: 'workspace-b' });
    expect(healthA.totalValidations).toBe(1);
    expect(healthB.totalValidations).toBe(1);
    expect(healthA.averageValidationTime).toBe(120);
    expect(healthB.averageValidationTime).toBe(300);

    const persistedWorkspaceA = await store.load({ workspaceId: 'workspace-a' });
    const persistedWorkspaceB = await store.load({ workspaceId: 'workspace-b' });
    expect(persistedWorkspaceA.enabled).toBe(false);
    expect(persistedWorkspaceB.enabled).toBe(true);

    const rowA = dbManager.queryOne<{ tenant_id: string; workspace_id: string | null }>(
      `SELECT tenant_id, workspace_id FROM kv_state WHERE workspace_id = ? AND key = 'gates'`,
      ['workspace-a']
    );
    // The workspace isolates the row; the owner is the unauthenticated default.
    expect(rowA?.tenant_id).toBe('local');
    expect(rowA?.workspace_id).toBe('workspace-a');
  });

  /**
   * A toggle has to be read back by the NEXT process, not only by the instance that wrote it.
   * The case above never restarts, and the unscoped restart case above only covers `default` —
   * which is exactly the one scope that was already loaded at startup, so neither could see a
   * workspace-scoped disable come back enabled after a restart.
   */
  test('a workspace-scoped toggle survives a restart on the same database', async () => {
    const logger = createLogger();
    const project = { workspaceId: 'restart-project' };

    const first = new GateStateStore(logger, createStateStore(dbManager, logger), {
      defaultScope: project,
    });
    await first.initialize();
    await first.disableGateSystem('first-run', project);

    const second = new GateStateStore(logger, createStateStore(dbManager, logger), {
      defaultScope: project,
    });
    await second.initialize();
    expect(second.isGateSystemEnabled(project)).toBe(false);
    // Loaded per scope, so an HTTP identity other than the launch scope is read back too.
    expect(second.isGateSystemEnabled({ workspaceId: 'never-toggled' })).toBe(true);

    await second.enableGateSystem('second-run', project);

    const third = new GateStateStore(logger, createStateStore(dbManager, logger));
    await third.initialize();
    expect(third.isGateSystemEnabled(project)).toBe(true);
  });

  test('adopts a pre-isolation default row into the launch scope once', async () => {
    const logger = createLogger();
    const store = createStateStore(dbManager, logger);
    const legacyDisabled: PersistedGateSystemState = {
      enabled: false,
      enabledAt: new Date().toISOString(),
      enableReason: 'Disabled: before workspace isolation',
      validationMetrics: {
        totalValidations: 0,
        successfulValidations: 0,
        averageValidationTime: 0,
        lastValidationTime: null,
      },
    };
    // Written unscoped, the way every toggle was before 2026-08-27.
    await store.save(legacyDisabled);

    const adopting = { workspaceId: 'adopting-project' };
    const manager = new GateStateStore(logger, store, { defaultScope: adopting });
    await manager.initialize();
    expect(manager.isGateSystemEnabled(adopting)).toBe(false);
    expect(await store.exists(adopting)).toBe(true);
    expect((await store.load(adopting)).enabled).toBe(false);

    // A launch scope that already has its own row keeps it: adoption is not a re-sync.
    const owning = { workspaceId: 'owning-project' };
    await store.save({ ...legacyDisabled, enabled: true, enableReason: 'own row' }, owning);
    const owner = new GateStateStore(logger, store, { defaultScope: owning });
    await owner.initialize();
    expect(owner.isGateSystemEnabled(owning)).toBe(true);
  });

  test('two workspaces in one state.db keep their own enablement across a restart', async () => {
    const logger = createLogger();
    const off = { workspaceId: 'iso-off' };
    const on = { workspaceId: 'iso-on' };

    const first = new GateStateStore(logger, createStateStore(dbManager, logger), {
      defaultScope: off,
    });
    await first.initialize();
    await first.disableGateSystem('off-workspace', off);
    // Disable first: enabling an already-enabled workspace writes nothing, and a workspace with
    // no row of its own would adopt whatever an earlier test left in the default row.
    await first.disableGateSystem('on-workspace-baseline', on);
    await first.enableGateSystem('on-workspace', on);
    // A third owner writing the SAME workspace shares its state rather than splitting it.
    await createStateStore(dbManager, logger).save(
      { ...(await createStateStore(dbManager, logger).load(off)), enabled: false },
      { ...off, organizationId: 'another-owner' }
    );

    const restarted = new GateStateStore(logger, createStateStore(dbManager, logger), {
      defaultScope: on,
    });
    await restarted.initialize();
    expect(restarted.isGateSystemEnabled(off)).toBe(false);
    expect(restarted.isGateSystemEnabled(on)).toBe(true);
  });

  test('the default row is copied into a launch workspace without its own row, and left in place', async () => {
    const logger = createLogger();
    const store = createStateStore(dbManager, logger);
    const disabled: PersistedGateSystemState = {
      enabled: false,
      enabledAt: new Date().toISOString(),
      enableReason: 'legacy default row',
      validationMetrics: {
        totalValidations: 0,
        successfulValidations: 0,
        averageValidationTime: 0,
        lastValidationTime: null,
      },
    };
    await store.save(disabled);

    const launch = { workspaceId: 'copy-once-launch' };
    const manager = new GateStateStore(logger, store, { defaultScope: launch });
    await manager.initialize();
    expect(manager.isGateSystemEnabled(launch)).toBe(false);

    // Copied, not moved: the default row is still there for the next workspace to adopt.
    const rows = dbManager.query<{ workspace_id: string }>(
      `SELECT workspace_id FROM kv_state WHERE key = 'gates' AND workspace_id IN ('default', ?)
       ORDER BY workspace_id`,
      [launch.workspaceId]
    );
    expect(rows.map((row) => row.workspace_id)).toEqual(['copy-once-launch', 'default']);

    // Enabling the workspace afterwards sticks: the next start does not copy over it again.
    await manager.enableGateSystem('own choice', launch);
    const restarted = new GateStateStore(logger, store, { defaultScope: launch });
    await restarted.initialize();
    expect(restarted.isGateSystemEnabled(launch)).toBe(true);
  });
});
