// @lifecycle test - Pins the workspace and owner each scoped writer stores for one identity input
/**
 * Two questions, two resolvers. "Where do these rows belong?" is `resolveContinuityScopeId`, and
 * its answer is the `workspace_id` every read filters on. "Who owns them?" is `resolveTenantId`
 * (`organizationId ?? 'local'`), stored in `tenant_id` and filtered on by nothing. An organization
 * is an owner, never a workspace, so an organization alone leaves the workspace at the default.
 *
 * Three callers write these: the execution-record ledger, the version-history service, and the
 * CLI's guess in `cli-shared/version-history-scope.ts`. Each case reads the values back out of the
 * real table the caller wrote, so the assertion is on what is stored, not on what a helper
 * returned.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

import { createTestDatabaseManager } from '../../helpers/test-database.js';
import { isolateResourceLocations } from '../../helpers/resource-locations.js';
import { deriveWorkspaceId } from '../../../src/shared/utils/project-scope.js';
import { guessWorkspaceId } from '../../../src/cli-shared/version-history-scope.js';
import { ExecutionRecordStore } from '../../../src/modules/chains/execution-record-store.js';
import { VersionHistoryService } from '../../../src/modules/versioning/version-history-service.js';

import type { TestDatabaseContext } from '../../helpers/test-database.js';
import type { StateStoreOptions } from '../../../src/shared/types/persistence.js';

const SCOPE_CASES: ReadonlyArray<{
  label: string;
  scope: StateStoreOptions;
  workspace: string;
  owner: string;
}> = [
  {
    label: 'workspace set',
    scope: { workspaceId: 'ws-a', organizationId: 'org-a' },
    workspace: 'ws-a',
    owner: 'org-a',
  },
  {
    label: 'organization only',
    scope: { organizationId: 'org-a' },
    workspace: 'default',
    owner: 'org-a',
  },
  { label: 'neither', scope: {}, workspace: 'default', owner: 'local' },
  {
    label: 'an already-resolved continuity scope wins',
    scope: { continuityScopeId: 'resolved-x', workspaceId: 'ws-a' },
    workspace: 'resolved-x',
    owner: 'local',
  },
  {
    label: 'a blank continuity scope falls through to the workspace',
    scope: { continuityScopeId: '   ', workspaceId: 'ws-a' },
    workspace: 'ws-a',
    owner: 'local',
  },
];

describe('workspace and owner per caller', () => {
  let dbCtx: TestDatabaseContext;

  beforeEach(async () => {
    dbCtx = await createTestDatabaseManager('tenant-scope-callers');
  });

  afterEach(async () => {
    await dbCtx.cleanup();
  });

  describe('execution-record ledger', () => {
    // The ledger writes the owner (`tenant_id`) and the location (`workspace_id`) separately:
    // an organization never stands in for the workspace.
    const LEDGER_CASES: ReadonlyArray<{
      label: string;
      scope: StateStoreOptions;
      tenant: string;
      workspace: string;
    }> = [
      {
        label: 'workspace and organization set',
        scope: { workspaceId: 'ws-a', organizationId: 'org-a' },
        tenant: 'org-a',
        workspace: 'ws-a',
      },
      {
        label: 'organization only',
        scope: { organizationId: 'org-a' },
        tenant: 'org-a',
        workspace: 'default',
      },
      {
        label: 'workspace only',
        scope: { workspaceId: 'ws-a' },
        tenant: 'local',
        workspace: 'ws-a',
      },
      { label: 'neither', scope: {}, tenant: 'local', workspace: 'default' },
      {
        label: 'an already-resolved continuity scope wins',
        scope: { continuityScopeId: 'resolved-x', workspaceId: 'ws-a' },
        tenant: 'local',
        workspace: 'resolved-x',
      },
      {
        label: 'a blank continuity scope falls through to the workspace',
        scope: { continuityScopeId: '   ', workspaceId: 'ws-a' },
        tenant: 'local',
        workspace: 'ws-a',
      },
    ];

    it.each(LEDGER_CASES)('$label -> tenant $tenant, workspace $workspace', (testCase) => {
      const store = new ExecutionRecordStore(dbCtx.dbManager, dbCtx.logger);
      const executionId = store.append({
        sessionId: 'sess-tenant',
        status: 'working',
        startedAt: Date.now(),
        scope: testCase.scope,
      });

      const row = dbCtx.dbManager.queryOne<{ tenant_id: string; workspace_id: string }>(
        'SELECT tenant_id, workspace_id FROM execution_records WHERE execution_id = ?',
        [executionId]
      );
      expect(row).toEqual({ tenant_id: testCase.tenant, workspace_id: testCase.workspace });
    });
  });

  describe('version-history service', () => {
    it.each(SCOPE_CASES)(
      '$label -> $workspace, owner $owner',
      async ({ scope, workspace, owner }) => {
        const service = new VersionHistoryService({
          logger: dbCtx.logger,
          configManager: {
            getVersioningConfig: () => ({ enabled: true, maxVersions: 5, autoVersion: true }),
            getServerRoot: () => dbCtx.testDir,
          },
          dbManager: dbCtx.dbManager,
          scope,
        });

        await service.saveVersion('prompt', 'tenant-probe', { a: 1 });

        const row = dbCtx.dbManager.queryOne<{ tenant_id: string; workspace_id: string }>(
          `SELECT tenant_id, workspace_id FROM version_history
         WHERE resource_type = 'prompt' AND resource_id = 'tenant-probe'`
        );
        expect(row).toEqual({ tenant_id: owner, workspace_id: workspace });
      }
    );
  });

  describe('cli guess (workspace id or launch directory only; it has no organization input)', () => {
    let workDir: string;
    let dbPath: string;
    const locations = isolateResourceLocations();

    beforeEach(() => {
      workDir = mkdtempSync(path.join(tmpdir(), 'tenant-cli-guess-'));
      mkdirSync(path.join(workDir, 'runtime-state'));
      dbPath = path.join(workDir, 'runtime-state', 'state.db');
    });

    afterEach(() => {
      jest.restoreAllMocks();
      rmSync(workDir, { recursive: true, force: true });
    });

    it('a configured workspace id wins over the launch directory', () => {
      writeFileSync(
        path.join(workDir, 'config.json'),
        JSON.stringify({ identity: { launchDefaults: { workspaceId: 'ws-configured' } } })
      );
      locations.set({ projectDir: '/srv/launch-dir' });

      expect(guessWorkspaceId(dbPath)).toBe('ws-configured');
    });

    it('with no configured id, the launch directory names the workspace', () => {
      locations.set({ projectDir: '/srv/launch-dir' });

      expect(guessWorkspaceId(dbPath)).toBe(deriveWorkspaceId('/srv/launch-dir').id);
    });

    it('with neither a configured id nor a launch directory name, the workspace is the shared default', () => {
      locations.reset();
      jest.spyOn(process, 'cwd').mockReturnValue('/');

      expect(guessWorkspaceId(dbPath)).toBe('default');
    });
  });
});
