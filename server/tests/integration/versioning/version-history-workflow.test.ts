/**
 * Version History Workflow Integration Test
 *
 * Tests the complete versioning workflow through resource managers:
 * - Version history tracking through update cycles
 * - History retrieval, rollback, and comparison operations
 * - Config hot-reload behavior
 *
 * Uses real:
 * - VersionHistoryService (real version management)
 * - Real temp filesystem for sidecar files
 *
 * Mocks:
 * - Logger (capture output)
 * - ConfigManager (controlled config)
 *
 * Classification: Integration (real modules, real temp filesystem)
 */

import { readFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import os from 'node:os';

import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';

import { MockLogger } from '../../helpers/test-helpers.js';
import { FileOperations } from '../../../src/mcp/tools/resource-manager/prompt/operations/file-operations.js';
import { PromptVersioningProcessor } from '../../../src/mcp/tools/resource-manager/prompt/services/prompt-versioning-processor.js';
import { VersionHistoryService } from '../../../src/modules/versioning/version-history-service.js';
import { runWithRequestStateScope } from '../../../src/shared/utils/request-state-scope.js';
import { parseYamlOrThrow } from '../../../src/shared/utils/yaml/yaml-parser.js';

import type { VersioningConfig, HistoryFile } from '../../../src/modules/versioning/types.js';
import { SqliteEngine } from '../../../src/infra/database/index.js';

/** Subset of the versioning `ResourceType` union that this workflow versions. */
type VersionedResourceType = 'prompt' | 'gate' | 'framework';
import type { VersioningConfigProvider } from '../../../src/modules/versioning/version-history-service.js';
import type { PromptResourceContext } from '../../../src/mcp/tools/resource-manager/prompt/core/context.js';
import type { ConfigManager, Logger } from '../../../src/shared/types/index.js';

/**
 * Mock ConfigManager implementing VersioningConfigProvider
 */
class MockVersioningConfigProvider implements VersioningConfigProvider {
  private config: VersioningConfig;

  constructor(config: VersioningConfig) {
    this.config = config;
  }

  getVersioningConfig(): VersioningConfig {
    return this.config;
  }

  /**
   * Required by VersioningConfigProvider. Absent since this file was written, which left three
   * standing type errors in the ratchet baseline; every new construction surfaced the same one.
   */
  getServerRoot(): string {
    return process.cwd();
  }

  setConfig(config: Partial<VersioningConfig>): void {
    this.config = { ...this.config, ...config };
  }
}

/**
 * Simulates a resource manager that uses VersionHistoryService
 * to track version history during CRUD operations.
 */
class SimulatedResourceManager {
  private versionHistoryService: VersionHistoryService;
  private resourceType: VersionedResourceType;
  private resourceId: string;
  private currentState: Record<string, unknown>;

  constructor(deps: {
    versionHistoryService: VersionHistoryService;
    resourceType: VersionedResourceType;
    resourceId: string;
  }) {
    this.versionHistoryService = deps.versionHistoryService;
    this.resourceType = deps.resourceType;
    this.resourceId = deps.resourceId;
    this.currentState = {};
  }

  async create(data: Record<string, unknown>): Promise<{ success: boolean }> {
    this.currentState = { ...data, id: this.resourceId };

    // Save initial version
    await this.versionHistoryService.saveVersion(
      this.resourceType,
      this.resourceId,
      this.currentState,
      { description: 'Initial creation' }
    );

    return { success: true };
  }

  async update(
    data: Record<string, unknown>,
    options?: { skipVersion?: boolean }
  ): Promise<{ success: boolean }> {
    // Apply the update, THEN record the state it produced.
    //
    // Go-forward numbering (P7): version N holds what edit N produced, which is what every real
    // processor does via `recordEditResult`. This simulator recorded the PRE-update state instead,
    // a pre-P7 shape that never matched production and is now visibly wrong: the first such
    // snapshot is byte-identical to the one `create` just wrote, and an unchanged write no longer
    // spends a version. The old shape also never recorded the final state at all.
    this.currentState = { ...this.currentState, ...data };

    if (
      !options?.skipVersion &&
      this.versionHistoryService.isAutoVersionEnabled() &&
      Object.keys(this.currentState).length > 0
    ) {
      await this.versionHistoryService.saveVersion(
        this.resourceType,
        this.resourceId,
        this.currentState,
        { description: 'Post-update snapshot' }
      );
    }

    return { success: true };
  }

  async history(limit?: number): Promise<HistoryFile | null> {
    const history = await this.versionHistoryService.loadHistory(
      this.resourceType,
      this.resourceId
    );
    if (!history) return null;

    if (limit && history.versions.length > limit) {
      history.versions = history.versions.slice(0, limit);
    }

    return history;
  }

  async compare(fromVersion: number, toVersion: number) {
    const result = await this.versionHistoryService.compareVersions(
      this.resourceType,
      this.resourceId,
      fromVersion,
      toVersion
    );

    if (!result.success) {
      return { success: false, error: result.error };
    }

    // Compute changes from the two snapshots
    const from = result.from!.snapshot;
    const to = result.to!.snapshot;

    const added = Object.keys(to).filter((k) => !(k in from));
    const removed = Object.keys(from).filter((k) => !(k in to));
    const modified = Object.keys(from).filter(
      (k) => k in to && JSON.stringify(from[k]) !== JSON.stringify(to[k])
    );

    return {
      success: true,
      from_version: fromVersion,
      to_version: toVersion,
      changes: { added, removed, modified },
    };
  }

  getCurrentState(): Record<string, unknown> {
    return this.currentState;
  }
}

describe('Version History Workflow Integration', () => {
  let versionHistoryService: VersionHistoryService;
  let mockLogger: MockLogger;
  let mockConfigProvider: MockVersioningConfigProvider;
  let tempDir: string;
  let dbManager: SqliteEngine;

  beforeEach(async () => {
    mockLogger = new MockLogger();
    mockConfigProvider = new MockVersioningConfigProvider({
      enabled: true,
      maxVersions: 10,
      autoVersion: true,
    });

    // Temp dir first: the SQLite engine is created inside it so teardown removes both.
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'version-workflow-test-'));

    dbManager = await SqliteEngine.getInstance(mockLogger as unknown as Logger, {
      dbPath: path.join(tempDir, 'runtime-state', 'state.db'),
    });
    await dbManager.initialize();

    versionHistoryService = new VersionHistoryService({
      logger: mockLogger as unknown as Logger,
      configManager: mockConfigProvider,
      dbManager,
    });
  });

  afterEach(async () => {
    try {
      await dbManager.shutdown();
      await fs.rm(tempDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  });

  describe('Complete CRUD → Version Lifecycle', () => {
    it('should track versions through create → update → update workflow', async () => {
      const manager = new SimulatedResourceManager({
        versionHistoryService,
        resourceType: 'prompt',
        resourceId: 'my-prompt',
      });

      // Create
      await manager.create({ name: 'My Prompt', template: 'Hello {{name}}' });

      // Update 1
      await manager.update({ template: 'Hello {{name}}! Welcome.' });

      // Update 2
      await manager.update({ template: 'Greetings {{name}}! How are you?' });

      // Check history
      const history = await manager.history();
      expect(history).not.toBeNull();
      expect(history!.versions).toHaveLength(3);
      expect(history!.current_version).toBe(3);

      // Verify version ordering (newest first)
      expect(history!.versions[0].version).toBe(3);
      expect(history!.versions[2].version).toBe(1);
    });

    it('should allow skipping version on minor updates', async () => {
      const manager = new SimulatedResourceManager({
        versionHistoryService,
        resourceType: 'gate',
        resourceId: 'quality',
      });

      await manager.create({ name: 'Quality Gate', type: 'validation' });
      await manager.update({ description: 'Added description' }); // Creates version
      await manager.update({ typo: 'fixed' }, { skipVersion: true }); // Skipped
      await manager.update({ enhanced: true }); // Creates version

      const history = await manager.history();
      // Should have 3 versions: initial + 2 updates (one skipped)
      expect(history!.versions).toHaveLength(3);
    });
  });

  describe('History Retrieval with Limits', () => {
    it('should limit history results when requested', async () => {
      const manager = new SimulatedResourceManager({
        versionHistoryService,
        resourceType: 'prompt',
        resourceId: 'versioned',
      });

      // Create many versions
      await manager.create({ name: 'v1' });
      for (let i = 2; i <= 6; i++) {
        await manager.update({ name: `v${i}` });
      }

      // Get full history
      const fullHistory = await manager.history();
      expect(fullHistory!.versions).toHaveLength(6);

      // Get limited history
      const limitedHistory = await manager.history(3);
      expect(limitedHistory!.versions).toHaveLength(3);
      expect(limitedHistory!.versions[0].version).toBe(6); // Still newest first
    });
  });

  /**
   * Tier 4 — version_history workspace scoping.
   *
   * Every query site filters on `workspace_id`; `tenant_id` names the owner and isolates nothing.
   * One state.db serves every project, so a missed filter reads, writes or prunes another
   * project's rollback history. These read the table directly: `getHistory()` projects rows
   * without the scope columns, so asserting through it would pass whatever those columns held.
   */
  describe('workspace scoping', () => {
    it('stamps the configured workspace and owner on rows it writes', async () => {
      const scoped = new VersionHistoryService({
        logger: mockLogger as unknown as Logger,
        configManager: mockConfigProvider,
        dbManager,
        scope: { workspaceId: 'ws-alpha', organizationId: 'org-alpha' },
      });

      await scoped.saveVersion(
        'prompt',
        'scoped-resource',
        { id: 'scoped-resource' },
        {
          description: 'scoped write',
        }
      );

      const rows = dbManager.query<{
        tenant_id: string;
        workspace_id: string;
      }>(`SELECT tenant_id, workspace_id FROM version_history`);

      expect(rows).toHaveLength(1);
      // The workspace is where the row belongs; the organization is who owns it.
      expect(rows[0]?.workspace_id).toBe('ws-alpha');
      expect(rows[0]?.tenant_id).toBe('org-alpha');
    });

    it.each([
      [{ organizationId: 'request-owner' }, 'launch-scope', 'request-owner'],
      [{ workspaceId: 'request-workspace' }, 'request-workspace', 'launch-owner'],
    ] as const)(
      'inherits the missing launch dimension for %j',
      async (request, workspace, owner) => {
        const service = new VersionHistoryService({
          logger: mockLogger as unknown as Logger,
          configManager: mockConfigProvider,
          dbManager,
          scope: {
            continuityScopeId: 'launch-scope',
            workspaceId: 'launch-workspace',
            organizationId: 'launch-owner',
          },
        });
        await service.saveVersion('prompt', 'partial', { v: 'launch' });
        await runWithRequestStateScope(request, async () => {
          const inLaunch = workspace === 'launch-scope';
          expect(await service.compareWithLatest('prompt', 'partial', { v: 'launch' })).toBe(
            inLaunch ? 'same' : 'none'
          );
          await service.saveVersion('prompt', 'partial', { v: 'request' });
          expect((await service.loadHistory('prompt', 'partial'))?.current_version).toBe(
            inLaunch ? 2 : 1
          );
        });
        expect(
          dbManager.query('SELECT workspace_id, tenant_id FROM version_history ORDER BY id')
        ).toEqual([
          { workspace_id: 'launch-scope', tenant_id: 'launch-owner' },
          { workspace_id: workspace, tenant_id: owner },
        ]);
      }
    );

    it('does not let one workspace read or version over another', async () => {
      const alpha = new VersionHistoryService({
        logger: mockLogger as unknown as Logger,
        configManager: mockConfigProvider,
        dbManager,
        scope: { workspaceId: 'ws-alpha' },
      });
      const beta = new VersionHistoryService({
        logger: mockLogger as unknown as Logger,
        configManager: mockConfigProvider,
        dbManager,
        scope: { workspaceId: 'ws-beta' },
      });

      await alpha.saveVersion('prompt', 'shared-id', { v: 'a1' }, { description: 'a1' });
      await alpha.saveVersion('prompt', 'shared-id', { v: 'a2' }, { description: 'a2' });

      // Same resource id in another workspace must start at version 1, not continue alpha's
      // sequence — MAX(version) is scoped, which is why writes and reads had to move together.
      await beta.saveVersion('prompt', 'shared-id', { v: 'b1' }, { description: 'b1' });

      const betaRows = dbManager.query<{ version: number }>(
        `SELECT version FROM version_history WHERE workspace_id = 'ws-beta' ORDER BY version`
      );
      const alphaRows = dbManager.query<{ version: number }>(
        `SELECT version FROM version_history WHERE workspace_id = 'ws-alpha' ORDER BY version`
      );

      expect(betaRows.map((r) => r.version)).toEqual([1]);
      expect(alphaRows.map((r) => r.version)).toEqual([1, 2]);

      // Reads are scoped too, not just writes: alpha sees its own two versions and none of beta's.
      expect((await alpha.loadHistory('prompt', 'shared-id'))?.current_version).toBe(2);
      expect((await beta.loadHistory('prompt', 'shared-id'))?.current_version).toBe(1);
    });

    /**
     * Tier 6 — a READ may deliberately cross the workspace boundary. Writes may not.
     *
     * `state.db` is one shared file, so the other workspace's rows are already present and merely
     * filtered out; reading them is legitimate debugging. The write side is asymmetric on purpose
     * and the asymmetry is enforced one layer up, in the router, because a snapshot from another
     * workspace describes files that may not exist here.
     */
    it('reads another workspace history with an explicit override, without moving the write scope', async () => {
      const alpha = new VersionHistoryService({
        logger: mockLogger as unknown as Logger,
        configManager: mockConfigProvider,
        dbManager,
        scope: { workspaceId: 'ws-alpha' },
      });
      const beta = new VersionHistoryService({
        logger: mockLogger as unknown as Logger,
        configManager: mockConfigProvider,
        dbManager,
        scope: { workspaceId: 'ws-beta' },
      });

      await alpha.saveVersion('prompt', 'cross-id', { v: 'a1' }, { description: 'alpha v1' });
      await alpha.saveVersion('prompt', 'cross-id', { v: 'a2' }, { description: 'alpha v2' });
      await beta.saveVersion('prompt', 'cross-id', { v: 'b1' }, { description: 'beta v1' });

      // Without the override beta sees only its own row — the guard against a vacuous pass below.
      const own = await beta.loadHistory('prompt', 'cross-id');
      expect(own!.versions.map((v) => v.description)).toEqual(['beta v1']);

      const across = await beta.loadHistory('prompt', 'cross-id', 'ws-alpha');
      expect(across!.versions.map((v) => v.description)).toEqual(['alpha v2', 'alpha v1']);

      expect(await beta.getVersion('prompt', 'cross-id', 2, 'ws-alpha')).not.toBeNull();
      const compared = await beta.compareVersions('prompt', 'cross-id', 1, 2, 'ws-alpha');
      expect(compared.success).toBe(true);
      expect(compared.from!.snapshot['v']).toBe('a1');
      expect(compared.to!.snapshot['v']).toBe('a2');

      // The override is read-only: beta's next write still lands in beta and continues ITS
      // sequence, not alpha's. If the override leaked into the write scope this would be 3.
      const saved = await beta.saveVersion('prompt', 'cross-id', { v: 'b2' }, {});
      expect(saved.version).toBe(2);
      const betaAfter = dbManager.query<{ version: number }>(
        `SELECT version FROM version_history WHERE workspace_id = 'ws-beta' AND resource_id = 'cross-id' ORDER BY version`
      );
      expect(betaAfter.map((r) => r.version)).toEqual([1, 2]);
    });
  });

  describe('Version Comparison', () => {
    it('should compare two versions and identify changes', async () => {
      const manager = new SimulatedResourceManager({
        versionHistoryService,
        resourceType: 'prompt',
        resourceId: 'compare-test',
      });

      await manager.create({ name: 'Original', field1: 'value1', removed: 'will be removed' });
      await manager.update({ name: 'Changed', field1: 'value1' }); // removed 'removed', changed 'name'
      await manager.update({ name: 'Changed', field1: 'modified', added: 'new' }); // modified field1, added 'added'

      const diff = await manager.compare(1, 3);

      expect(diff.success).toBe(true);
      expect(diff.from_version).toBe(1);
      expect(diff.to_version).toBe(3);

      // Should detect changes
      expect(diff.changes).toBeDefined();
    });

    it('should handle comparison with invalid version', async () => {
      const manager = new SimulatedResourceManager({
        versionHistoryService,
        resourceType: 'prompt',
        resourceId: 'invalid',
      });

      await manager.create({ name: 'Test' });

      const diff = await manager.compare(1, 999);
      expect(diff.success).toBe(false);
      expect(diff.error).toBeDefined();
    });
  });

  describe('Config Hot-Reload Behavior', () => {
    it('should respect config changes during session', async () => {
      const manager = new SimulatedResourceManager({
        versionHistoryService,
        resourceType: 'prompt',
        resourceId: 'config-test',
      });

      // Start enabled
      await manager.create({ name: 'v1' });
      await manager.update({ name: 'v2' });

      let history = await manager.history();
      expect(history!.versions).toHaveLength(2);

      // Disable auto-versioning mid-session
      mockConfigProvider.setConfig({ autoVersion: false });

      // This update should NOT create a version
      await manager.update({ name: 'v3' });

      history = await manager.history();
      expect(history!.versions).toHaveLength(2); // No new version

      // Re-enable
      mockConfigProvider.setConfig({ autoVersion: true });

      await manager.update({ name: 'v4' });

      history = await manager.history();
      expect(history!.versions).toHaveLength(3); // New version created
    });

    it('should apply maxVersions limit dynamically', async () => {
      // Start with high limit
      mockConfigProvider.setConfig({ maxVersions: 100 });

      const manager = new SimulatedResourceManager({
        versionHistoryService,
        resourceType: 'prompt',
        resourceId: 'limit-test',
      });

      // Create 5 versions
      await manager.create({ name: 'v1' });
      for (let i = 2; i <= 5; i++) {
        await manager.update({ name: `v${i}` });
      }

      let history = await manager.history();
      expect(history!.versions).toHaveLength(5);

      // Reduce limit to 3
      mockConfigProvider.setConfig({ maxVersions: 3 });

      // Next update should trigger pruning
      await manager.update({ name: 'v6' });

      history = await manager.history();
      expect(history!.versions).toHaveLength(3);
      expect(history!.versions[0].version).toBe(6); // Newest
    });
  });

  /**
   * P7-D2 mechanisms 2 and 3, driven through the REAL `PromptVersioningProcessor` and the REAL
   * prompt writer against a temp prompts directory and the real `version_history` table.
   *
   * The simulated manager above cannot observe either defect: both live in how the processor
   * projects a snapshot onto the write model, and neither reaches the service. What the live
   * incident looked like — `action:"history" id:"implementation_plan"`, v4 "Pre-rollback snapshot"
   * — was a restored prompt matching neither the target version nor the current state.
   */
  describe('Prompt rollback through the real write path', () => {
    let promptsDir: string;
    let fileOperations: FileOperations;
    let processor: PromptVersioningProcessor;
    let convertedPrompts: Array<Record<string, unknown>>;
    let onRefreshCalls: number;

    const PROMPT_ID = 'rollback_target';
    const CATEGORY = 'general';

    /** Fields the writer builds no value for; only an authored file can carry them. */
    const ON_DISK_ONLY_FIELDS = [
      'injection:',
      '  system-prompt:',
      '    enabled: false',
      'registerWithMcp: false',
      "mcpPromptMode: 'launch'",
      "subagentModel: 'heavy'",
      "agentType: 'current-agent'",
    ].join('\n');

    function readPromptYaml(): Record<string, unknown> {
      return parseYamlOrThrow<Record<string, unknown>>(
        readFileSync(path.join(promptsDir, CATEGORY, PROMPT_ID, 'prompt.yaml'), 'utf8')
      );
    }

    beforeEach(async () => {
      promptsDir = path.join(tempDir, 'prompts');
      onRefreshCalls = 0;
      convertedPrompts = [];
      // One double for both readers: the writer asks where to write, and the rollback asks for the
      // bundled root to tell a bundled prompt from one served elsewhere (`rebuildRoot`).
      const configManager = {
        getResolvedPromptsDirectory: () => promptsDir,
        getBundledResourceDirectory: () => undefined,
      } as unknown as ConfigManager;
      fileOperations = new FileOperations({
        logger: mockLogger as unknown as Logger,
        configManager,
      });
      processor = new PromptVersioningProcessor({
        dependencies: {
          logger: mockLogger as unknown as Logger,
          configManager,
          onRefresh: async () => {
            onRefreshCalls += 1;
          },
        },
        fileOperations,
        versionHistoryService,
        getData: () => ({ convertedPrompts }),
      } as unknown as PromptResourceContext);
    });

    /**
     * Seeds a prompt whose LIVE state (v2) differs from its recorded snapshot (v1) in four ways
     * that separate an exact restore from a merge:
     *   - `description` and `userMessageTemplate` differ (both states have them)
     *   - `systemMessage` exists live and is ABSENT from the snapshot
     *   - `agentType` is authored on disk as 'current-agent' and recorded as 'snapshot-agent'
     */
    async function seedDivergedPrompt(
      snapshotOverrides: Record<string, unknown> = {}
    ): Promise<void> {
      await fileOperations.updatePromptImplementation({
        id: PROMPT_ID,
        name: 'Rollback Target',
        category: CATEGORY,
        description: 'v1 description',
        userMessageTemplate: 'v1 template',
        arguments: [],
      });

      await versionHistoryService.saveVersion(
        'prompt',
        PROMPT_ID,
        {
          id: PROMPT_ID,
          name: 'Rollback Target',
          category: CATEGORY,
          description: 'v1 description',
          userMessageTemplate: 'v1 template',
          arguments: [],
          // No `systemMessage` key at all — v1 had none.
          agentType: 'snapshot-agent',
          // A ConvertedPrompt always carries these two, RESOLVED rather than authored.
          registerWithMcp: true,
          mcpPromptMode: 'expand',
          ...snapshotOverrides,
        },
        { description: 'v1' }
      );

      // Live edit to v2, then author on disk the fields no tool parameter can set.
      await fileOperations.updatePromptImplementation({
        id: PROMPT_ID,
        name: 'Rollback Target',
        category: CATEGORY,
        description: 'v2 description',
        userMessageTemplate: 'v2 template',
        systemMessage: 'v2 system message',
        arguments: [],
      });
      const yamlPath = path.join(promptsDir, CATEGORY, PROMPT_ID, 'prompt.yaml');
      await fs.writeFile(
        yamlPath,
        `${await fs.readFile(yamlPath, 'utf8')}\n${ON_DISK_ONLY_FIELDS}\n`,
        'utf8'
      );

      convertedPrompts = [
        {
          id: PROMPT_ID,
          name: 'Rollback Target',
          category: CATEGORY,
          description: 'v2 description',
          userMessageTemplate: 'v2 template',
          systemMessage: 'v2 system message',
          arguments: [],
          registerWithMcp: false,
          mcpPromptMode: 'launch',
          subagentModel: 'heavy',
          agentType: 'current-agent',
        },
      ];
    }

    it('restores the recorded content rather than a hybrid of snapshot and live values', async () => {
      await seedDivergedPrompt();

      const response = await processor.handleRollback({
        action: 'rollback',
        id: PROMPT_ID,
        version: 1,
        confirm: true,
      });

      expect(response.isError).toBe(false);
      const written = readPromptYaml();
      expect(written['description']).toBe('v1 description');

      // THE MECHANISM-2 REPRODUCTION. `snapshot['systemMessage'] ?? currentPrompt.systemMessage`
      // kept the LIVE system message for a version that never had one, so the restored prompt was
      // v1's description beside v2's system message — a state that had never existed. An absent key
      // in the snapshot now means absent, and the YAML stops referencing the file.
      expect(written).not.toHaveProperty('systemMessageFile');

      expect(onRefreshCalls).toBe(1);
    });

    /**
     * P4.83 — `budget` and `artifacts` are recorded and restored, through the writer that keeps
     * the file's comments.
     *
     * Before this row the snapshot omitted both, so the writer's on-disk preservation carried the
     * CURRENT value forward on every rollback: a chain rolled back to a version with a different
     * budget silently kept today's, under a message saying version 1 had been restored. The
     * authored comment is asserted alongside, because a restore that put the declaration back
     * while stripping the file's comments trades one loss for another.
     */
    it('restores the recorded budget and artifacts, keeping the file comments', async () => {
      await seedDivergedPrompt({
        budget: { maxInsertions: 3 },
        artifacts: { produces: ['plan'] },
      });

      // The CURRENT on-disk declaration differs from the recorded one, and carries a comment the
      // writer never produced — so a passing assertion cannot be the writer agreeing with itself.
      const yamlPath = path.join(promptsDir, CATEGORY, PROMPT_ID, 'prompt.yaml');
      await fs.writeFile(
        yamlPath,
        `${await fs.readFile(yamlPath, 'utf8')}\n# authored by hand, must survive a rollback\n` +
          `budget:\n  maxInsertions: 1\nartifacts:\n  produces:\n    - docs\n`,
        'utf8'
      );
      convertedPrompts[0]!['budget'] = { maxInsertions: 1 };
      convertedPrompts[0]!['artifacts'] = { produces: ['docs'] };

      // Positive control: the probe reads a file that really does hold the live values first.
      expect(readPromptYaml()['budget']).toEqual({ maxInsertions: 1 });

      const response = await processor.handleRollback({
        action: 'rollback',
        id: PROMPT_ID,
        version: 1,
        confirm: true,
      });
      expect(response.isError).toBe(false);

      const written = readPromptYaml();
      expect(written['budget']).toEqual({ maxInsertions: 3 });
      expect(written['artifacts']).toEqual({ produces: ['plan'] });
      expect(await fs.readFile(yamlPath, 'utf8')).toContain(
        '# authored by hand, must survive a rollback'
      );
    });

    it('restores an authored field the live prompt overwrote', async () => {
      await seedDivergedPrompt();

      await processor.handleRollback({
        action: 'rollback',
        id: PROMPT_ID,
        version: 1,
        confirm: true,
      });

      // Mechanism 3: rollback wrote a private 8-key object, so a field outside that set could only
      // ever keep its live value. Routed through the same write model, the snapshot's value wins.
      expect(readPromptYaml()['agentType']).toBe('snapshot-agent');
    });

    /**
     * Rollback now shares `update`'s single writer, so it inherits Tier 1.4's on-disk preservation.
     * One assertion per field: a writer that drops exactly one produces exactly one failure.
     */
    describe('preserves the fields the writer builds no value for', () => {
      const preserved = {
        injection: { 'system-prompt': { enabled: false } },
        registerWithMcp: false,
        mcpPromptMode: 'launch',
        subagentModel: 'heavy',
      } as const;

      for (const [field, value] of Object.entries(preserved)) {
        it(`preserves ${field} across a rollback`, async () => {
          await seedDivergedPrompt();

          await processor.handleRollback({
            action: 'rollback',
            id: PROMPT_ID,
            version: 1,
            confirm: true,
          });

          expect(readPromptYaml()[field]).toEqual(value);
        });
      }

      it("does not let the snapshot's RESOLVED registerWithMcp overwrite the authored one", async () => {
        // The snapshot records `registerWithMcp: true` because the converter resolves it through
        // prompt → category → global → default for every prompt. Restoring that value would bake an
        // inherited default into a file that authored `false` — DEV-T1-3's hazard, reached from the
        // rollback side. These two fields are deliberately left to on-disk preservation.
        await seedDivergedPrompt();

        await processor.handleRollback({
          action: 'rollback',
          id: PROMPT_ID,
          version: 1,
          confirm: true,
        });

        expect(readPromptYaml()['registerWithMcp']).toBe(false);
      });

      /**
       * OQ-P7-8 moved `injection` from `SNAPSHOT_FIELDS_LEFT_TO_THE_WRITER` into
       * `RESTORED_OPTIONAL_SNAPSHOT_FIELDS`. It is settable through the tool now, and
       * `canonicalPromptSnapshot` projects it, so a recorded value is a DECLARED value — the
       * caller's own object, or a load-normalised copy of one the file declared — never an
       * inherited default. Restoring it is what makes a rollback restore the block the target
       * version actually had, instead of whatever on-disk preservation happens to be holding.
       *
       * The `preserves injection across a rollback` case above is the complement: a snapshot that
       * records nothing leaves the file's block untouched.
       */
      it('restores an injection block the snapshot recorded, overriding the authored one', async () => {
        await seedDivergedPrompt({
          injection: { 'style-guidance': { enabled: true, target: 'both' } },
        });

        await processor.handleRollback({
          action: 'rollback',
          id: PROMPT_ID,
          version: 1,
          confirm: true,
        });

        expect(readPromptYaml()['injection']).toEqual({
          'style-guidance': { enabled: true, target: 'both' },
        });
      });
    });

    it('refuses a snapshot missing a required field instead of merging the live value', async () => {
      // Snapshots are durable rows written by older code and by a second, CLI-side writer, so an
      // incomplete one is reachable. `description: null` is the JSON form of "absent".
      await seedDivergedPrompt({ description: null });

      const response = await processor.handleRollback({
        action: 'rollback',
        id: PROMPT_ID,
        version: 1,
        confirm: true,
      });

      expect(response.isError).toBe(true);
      const text = response.content.map((part) => part.text ?? '').join('');
      expect(text).toContain('not a complete snapshot');
      expect(text).toContain('description');

      // The prompt is untouched — the old code would have written v1's template beside v2's
      // description and reported success.
      const written = readPromptYaml();
      expect(written['description']).toBe('v2 description');
      expect(onRefreshCalls).toBe(0);
    });
  });

  describe('Cross-Resource Type Isolation', () => {
    it('should maintain separate version histories per resource', async () => {
      const promptManager = new SimulatedResourceManager({
        versionHistoryService,
        resourceType: 'prompt',
        resourceId: 'shared-name',
      });

      const gateManager = new SimulatedResourceManager({
        versionHistoryService,
        resourceType: 'gate',
        resourceId: 'shared-name',
      });

      // Create and update prompt
      await promptManager.create({ type: 'prompt', name: 'Prompt v1' });
      await promptManager.update({ name: 'Prompt v2' });
      await promptManager.update({ name: 'Prompt v3' });

      // Create gate (fewer updates)
      await gateManager.create({ type: 'gate', name: 'Gate v1' });

      // Verify isolation
      const promptHistory = await promptManager.history();
      const gateHistory = await gateManager.history();

      expect(promptHistory!.resource_type).toBe('prompt');
      expect(promptHistory!.versions).toHaveLength(3);

      expect(gateHistory!.resource_type).toBe('gate');
      expect(gateHistory!.versions).toHaveLength(1);
    });
  });
});
