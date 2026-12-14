import { afterEach, describe, expect, jest, test } from '@jest/globals';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { GateAnalyzer } from '../../../../../src/mcp/tools/resource-manager/prompt/analysis/gate-analyzer.js';
import { PromptAnalyzer } from '../../../../../src/mcp/tools/resource-manager/prompt/analysis/prompt-analyzer.js';
import { ComparisonEngine } from '../../../../../src/mcp/tools/resource-manager/prompt/analysis/comparison-engine.js';
import { ObjectDiffGenerator } from '../../../../../src/mcp/tools/resource-manager/prompt/analysis/object-diff-generator.js';
import { FileOperations } from '../../../../../src/mcp/tools/resource-manager/prompt/operations/file-operations.js';
import { PromptLifecycleProcessor } from '../../../../../src/mcp/tools/resource-manager/prompt/services/prompt-lifecycle-processor.js';

import type { PromptResourceContext } from '../../../../../src/mcp/tools/resource-manager/prompt/core/context.js';
import type { PromptDraftInput } from '../../../../../src/mcp/tools/resource-manager/prompt/services/prompt-draft-service.js';
import type { ConfigManager, Logger } from '../../../../../src/shared/types/index.js';

const createLogger = () =>
  ({
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  }) as unknown as Logger;

const createTestConfigManager = (promptsDir = '/test/prompts') =>
  ({
    getConfigPath: () => '/test/config.yaml',
    getServerRoot: () => '/test',
    getResolvedPromptsDirectory: () => promptsDir,
    getResourceLocations: () => undefined,
  }) as unknown as ConfigManager;

const createTestVersionHistory = (autoVersion = false) => ({
  isAutoVersionEnabled: () => autoVersion,
  loadHistory: jest.fn(async () => null),
});

/**
 * Builds the processor with real analysis collaborators and exactly one stub.
 *
 * `createPrompt` reaches `dependencies`, `promptAnalyzer`, `gateAnalyzer`, `fileOperations` and
 * `getData` — five of `PromptResourceContext`'s nine fields, plus `dependencies.onRefresh` via
 * `handleSystemRefresh`. The rest are never read on this path and are omitted rather than faked.
 * The single stub is
 * `fileOperations.updatePromptImplementation` — the only disk write. `PromptAnalyzer` and
 * `GateAnalyzer` are both real, deliberately: the branch under test renders
 * `GateAnalyzer`'s output, so stubbing it would assert nothing but the stub's own return value.
 */
function createProcessor() {
  const logger = createLogger();
  const convertedPrompts: Record<string, unknown>[] = [];
  let writtenPrompt: Record<string, unknown> | undefined;
  const onRefresh = jest.fn(async () => {
    if (writtenPrompt !== undefined)
      convertedPrompts.splice(0, convertedPrompts.length, writtenPrompt);
  });
  // `onRefresh` is reached via handleSystemRefresh after the response is assembled, so it is a
  // required collaborator even though it contributes nothing to the text under test.
  const dependencies = {
    logger,
    configManager: createTestConfigManager(),
    onRefresh,
    onRestart: jest.fn(async () => {}),
  };
  // Typed argument so `mock.calls[0][0]` is reachable — an untyped jest.fn() infers a
  // zero-length tuple and indexing it is a type error, not just a lint nit.
  // Models the real writer's transaction, which runs the caller's `commit` step after the write
  // and rolls the files back if it throws (P4.2). A double that ignored `options` would leave
  // every version assertion below measuring a writer that no longer exists.
  const updatePromptImplementation = jest.fn(
    async (
      promptData: Record<string, unknown>,
      _suppliedKeys?: unknown,
      _sourceRoot?: unknown,
      _writeIntent?: unknown,
      options?: { commit?: () => Promise<void> }
    ) => {
      const previous = writtenPrompt;
      writtenPrompt = promptData;
      try {
        await options?.commit?.();
      } catch (error) {
        writtenPrompt = previous;
        throw new Error(`Prompt write failed and was rolled back: ${String(error)}`);
      }
      return {
        message: 'written',
        affectedFiles: ['/test/prompts/general/review_code/prompt.yaml'],
        deletedToolIds: [],
        savedPath: '/test/prompts/general/review_code/prompt.yaml',
        writtenFiles: ['/test/prompts/general/review_code/prompt.yaml'],
      };
    }
  );

  const context = {
    dependencies,
    promptAnalyzer: new PromptAnalyzer(),
    gateAnalyzer: new GateAnalyzer(dependencies as never),
    fileOperations: { updatePromptImplementation, projectPromptWrite: jest.fn(async () => []) },
    getData: () => ({ convertedPrompts }),
    versionHistoryService: createTestVersionHistory(),
  } as unknown as PromptResourceContext;

  return {
    processor: new PromptLifecycleProcessor(context),
    updatePromptImplementation,
    onRefresh,
    logger,
  };
}

/**
 * `GateAnalyzer.analyzePromptContent` matches /code|programming|function|class|method|variable/
 * against the template, which is what produces the `code-quality` recommendation. A neutral
 * fixture yields an empty list, the `recommendedGates.length > 0` guard short-circuits, and an
 * assertion on absence would pass while proving nothing — so the wording here is load-bearing.
 */
const codePromptArgs = {
  id: 'review_code',
  name: 'Review Code',
  description: 'Reviews a code function for defects',
  category: 'general',
  user_message_template: 'Review this code function and report any defects: {{snippet}}',
  arguments: [{ name: 'snippet', type: 'string', required: true }],
} satisfies PromptDraftInput;

function textOf(response: { content: Array<{ text?: string }> }): string {
  return response.content.map((part) => part.text ?? '').join('');
}

describe('PromptLifecycleProcessor.createPrompt gate recommendations', () => {
  test('suggests rule-based gates when no gate_configuration is supplied', async () => {
    const { processor } = createProcessor();

    const text = textOf((await processor.createPrompt({ ...codePromptArgs })) as never);

    expect(text).toContain('💡 **Suggested Gates**');
    // Asserted against what the real GateAnalyzer derives from the template, not a constant the
    // test supplied — a stubbed analyzer would make this assertion meaningless.
    expect(text).toContain('code-quality');
    expect(text).toContain('Use `update` action with `gate_configuration`');
  });

  test('reports the applied configuration instead of suggestions when one is supplied', async () => {
    const { processor } = createProcessor();

    const text = textOf(
      (await processor.createPrompt({
        ...codePromptArgs,
        gate_configuration: { include: ['code-quality'] },
      })) as never
    );

    expect(text).toContain('🔒 **Gate Configuration Applied**');
    expect(text).toContain('Include Gates: code-quality');
    // The branch is exclusive: an explicit configuration suppresses the suggestions entirely.
    expect(text).not.toContain('💡 **Suggested Gates**');
  });

  test('writes the prompt through the file boundary exactly once and touches no disk directly', async () => {
    const { processor, updatePromptImplementation } = createProcessor();

    await processor.createPrompt({ ...codePromptArgs });

    expect(updatePromptImplementation).toHaveBeenCalledTimes(1);
    expect(updatePromptImplementation.mock.calls[0]?.[0]).toMatchObject({
      id: 'review_code',
      category: 'general',
    });
  });

  test('reports success with the created prompt identity', async () => {
    const { processor } = createProcessor();

    const text = textOf((await processor.createPrompt({ ...codePromptArgs })) as never);

    expect(text).toContain('✅ **Prompt Created**');
    expect(text).toContain('review_code');
  });
});

/**
 * Row 1.6: `gate_configuration` moved out of a hand-written special case in `updatePrompt` and into
 * `UPDATE_FIELDS`. The special case existed only to fold the [Framework] `gates` parameter in as an
 * alias, which was accepted on update but silently ignored on create.
 *
 * Two behaviours, so two tests. The first is the regression risk of the change — moving the field
 * into the map must not stop it updating. The second is the change itself.
 *
 * Both assert on what reaches the file boundary rather than on response prose, because the prose
 * for these fields is rendered from `promptData` and would pass on a value that never persisted.
 */
describe('PromptLifecycleProcessor.updatePrompt gate_configuration handling', () => {
  const existingPrompt = {
    id: 'review_code',
    name: 'Review Code',
    category: 'general',
    description: 'Reviews a code function for defects',
    userMessageTemplate: 'Review: {{snippet}}',
    arguments: [{ name: 'task', required: false }],
    chainSteps: [],
    gateConfiguration: { include: ['pre-existing'] },
  };

  /**
   * The update path reaches four collaborators the create path does not: `getData` must return the
   * stored prompt, `versionHistoryService.isAutoVersionEnabled()` gates the versioning branch, and
   * `textDiffService` / `comparisonEngine` render the change summary. Versioning is stubbed to
   * `false` so the assertions stay on field mapping; the diff generator and comparison engine are
   * real, since stubbing them would assert only their own return values.
   */
  function createUpdateProcessor() {
    const logger = createLogger();
    let currentPrompt: Record<string, unknown> = existingPrompt;
    const dependencies = {
      logger,
      configManager: createTestConfigManager(),
      onRefresh: jest.fn(async () => {}),
      onRestart: jest.fn(async () => {}),
    };
    // Models the real writer's transaction: the caller's `commit` step runs after the write and a
    // throw rolls the files back (P4.2). A double ignoring `options` measures a writer that no
    // longer exists.
    const updatePromptImplementation = jest.fn(
      async (
        promptData: Record<string, unknown>,
        _suppliedKeys?: unknown,
        _sourceRoot?: unknown,
        _writeIntent?: unknown,
        options?: { commit?: () => Promise<void> }
      ) => {
        const previous = currentPrompt;
        currentPrompt = promptData;
        try {
          await options?.commit?.();
        } catch (error) {
          currentPrompt = previous;
          throw new Error(`Prompt write failed and was rolled back: ${String(error)}`);
        }
        return {
          message: 'written',
          deletedToolIds: [],
          savedPath: `/test/prompts/${String(promptData['category'])}/${String(promptData['id'])}/prompt.yaml`,
          writtenFiles: [
            `/test/prompts/${String(promptData['category'])}/${String(promptData['id'])}/prompt.yaml`,
          ],
        };
      }
    );

    const context = {
      dependencies,
      promptAnalyzer: new PromptAnalyzer(),
      gateAnalyzer: new GateAnalyzer(dependencies as never),
      fileOperations: { updatePromptImplementation, projectPromptWrite: jest.fn(async () => []) },
      getData: () => ({ convertedPrompts: [currentPrompt] }),
      versionHistoryService: createTestVersionHistory(),
      textDiffService: new ObjectDiffGenerator(),
      comparisonEngine: new ComparisonEngine(logger),
    } as unknown as PromptResourceContext;

    return { processor: new PromptLifecycleProcessor(context), updatePromptImplementation };
  }

  test('gate_configuration still updates through UPDATE_FIELDS', async () => {
    const { processor, updatePromptImplementation } = createUpdateProcessor();

    await processor.updatePrompt({
      id: 'review_code',
      gate_configuration: { include: ['code-quality'] },
    } as never);

    const written = updatePromptImplementation.mock.calls[0][0];
    expect(written.gateConfiguration).toEqual({ include: ['code-quality'] });
  });

  test('the [Framework] gates parameter is no longer accepted on a prompt update', async () => {
    const { processor, updatePromptImplementation } = createUpdateProcessor();

    await processor.updatePrompt({
      id: 'review_code',
      gates: { include: ['smuggled-via-framework-param'] },
    } as never);

    const written = updatePromptImplementation.mock.calls[0][0];
    // Falls back to the stored configuration, exactly as `create` has always behaved when handed
    // `gates`. Asserting the fallback rather than `toBeUndefined()` distinguishes "alias ignored"
    // from "field wiped", which are different defects.
    expect(written.gateConfiguration).toEqual({ include: ['pre-existing'] });
  });
});

/**
 * OQ-P7-8 (owner ruling 2026-08-13). The fields the YAML writer preserves rather than builds
 * are now settable through `create` and `update`.
 *
 * These assert on the payload handed to `updatePromptImplementation` rather than on written YAML:
 * this is the layer that decides WHICH keys reach the writer, and it is also the payload recorded
 * as the version snapshot. The writer's own precedence (supplied beats on-disk) is pinned in
 * `file-operations.validation.test.ts` against real files.
 */
describe('PromptLifecycleProcessor preserved-field parameters (OQ-P7-8)', () => {
  /**
   * A live prompt as the LOADER produces one: `registerWithMcp` and `mcpPromptMode` are always
   * populated because `PromptConverter` RESOLVES them through prompt → category → global →
   * default, while `composer`, `subagentModel`, `agentType` and `injection` appear only when the
   * file declared them. That asymmetry is why the canonical snapshot projects the authored fields and
   * refuses the other two — a fixture carrying only the authored three would make the refusal
   * untestable.
   */
  const livePrompt = {
    id: 'review_code',
    name: 'Review Code',
    category: 'general',
    description: 'Reviews a code function for defects',
    userMessageTemplate: 'Review: {{snippet}}',
    arguments: [{ name: 'task', required: false }],
    composer: { inputArgument: 'task' },
    chainSteps: [],
    registerWithMcp: true,
    mcpPromptMode: 'expand',
    subagentModel: 'heavy',
    agentType: 'code-lifecycle-auditor',
    injection: { 'system-prompt': { enabled: false } },
  };

  function createUpdateProcessor(prompt: Record<string, unknown> = livePrompt) {
    const logger = createLogger();
    let currentPrompt = prompt;
    const dependencies = {
      logger,
      configManager: createTestConfigManager(),
      onRefresh: jest.fn(async () => {}),
      onRestart: jest.fn(async () => {}),
    };
    // Models the real writer's transaction: the caller's `commit` step runs after the write and a
    // throw rolls the files back (P4.2). A double ignoring `options` measures a writer that no
    // longer exists.
    const updatePromptImplementation = jest.fn(
      async (
        promptData: Record<string, unknown>,
        _suppliedKeys?: unknown,
        _sourceRoot?: unknown,
        _writeIntent?: unknown,
        options?: { commit?: () => Promise<void> }
      ) => {
        const previous = currentPrompt;
        currentPrompt = promptData;
        try {
          await options?.commit?.();
        } catch (error) {
          currentPrompt = previous;
          throw new Error(`Prompt write failed and was rolled back: ${String(error)}`);
        }
        return {
          message: 'written',
          deletedToolIds: [],
          savedPath: `/test/prompts/${String(promptData['category'])}/${String(promptData['id'])}/prompt.yaml`,
          writtenFiles: [
            `/test/prompts/${String(promptData['category'])}/${String(promptData['id'])}/prompt.yaml`,
          ],
        };
      }
    );

    const context = {
      dependencies,
      promptAnalyzer: new PromptAnalyzer(),
      gateAnalyzer: new GateAnalyzer(dependencies as never),
      fileOperations: { updatePromptImplementation, projectPromptWrite: jest.fn(async () => []) },
      getData: () => ({ convertedPrompts: [currentPrompt] }),
      versionHistoryService: createTestVersionHistory(),
      textDiffService: new ObjectDiffGenerator(),
      comparisonEngine: new ComparisonEngine(logger),
    } as unknown as PromptResourceContext;

    return { processor: new PromptLifecycleProcessor(context), updatePromptImplementation };
  }

  const cases = [
    ['composer', { inputArgument: 'task' }],
    ['injection', { 'gate-guidance': { enabled: true, target: 'gates' } }],
    ['register_with_mcp', false, 'registerWithMcp'],
    ['mcp_prompt_mode', 'launch', 'mcpPromptMode'],
    ['subagent_model', 'fast', 'subagentModel'],
    ['agent_type', 'general-purpose', 'agentType'],
  ] as const;

  // One case per field. A merge map missing exactly one entry fails exactly one test, naming the
  // parameter — the property DEV-T1-4's inert-entry reasoning depended on and never had.
  for (const [parameter, value, dataKey = parameter] of cases) {
    test(`update sets ${parameter}`, async () => {
      const { processor, updatePromptImplementation } = createUpdateProcessor();

      await processor.updatePrompt({ id: 'review_code', [parameter]: value } as never);

      expect(updatePromptImplementation.mock.calls[0][0][dataKey]).toEqual(value);
    });

    test(`create sets ${parameter}`, async () => {
      const { processor, updatePromptImplementation } = createUpdateProcessor();

      await processor.createPrompt({
        id: 'brand_new',
        name: 'Brand New',
        description: 'A new prompt',
        category: 'general',
        user_message_template: 'Do {{task}}',
        arguments: [{ name: 'task' }],
        [parameter]: value,
      } as never);

      expect(updatePromptImplementation.mock.calls[0][0][dataKey]).toEqual(value);
    });
  }

  test('create writes no key for a preserved field the caller omitted', async () => {
    const { processor, updatePromptImplementation } = createUpdateProcessor();

    await processor.createPrompt({
      id: 'brand_new',
      name: 'Brand New',
      description: 'A new prompt',
      category: 'general',
      user_message_template: 'Do {{task}}',
    } as never);

    const written = updatePromptImplementation.mock.calls[0][0];
    for (const key of [
      'composer',
      'injection',
      'registerWithMcp',
      'mcpPromptMode',
      'subagentModel',
      'agentType',
    ]) {
      expect(written).not.toHaveProperty(key);
    }
  });

  /**
   * THE regression guard for the canonical-snapshot decision.
   *
   * `promptData` outranks the writer's on-disk preservation, so any resolved value the projection
   * lets through is written into the file as an explicit prompt-level override — freezing the
   * prompt against its category and global default, on every unrelated edit, without a caller
   * asking. `canonicalPromptSnapshot` must therefore NOT project these two, even though the live
   * prompt always carries them.
   */
  test('an unrelated update carries neither resolved registerWithMcp nor mcpPromptMode', async () => {
    const { processor, updatePromptImplementation } = createUpdateProcessor();

    await processor.updatePrompt({ id: 'review_code', description: 'Updated' } as never);

    const written = updatePromptImplementation.mock.calls[0][0];
    expect(written).not.toHaveProperty('registerWithMcp');
    expect(written).not.toHaveProperty('mcpPromptMode');
  });

  /**
   * The other half: the fields whose live value IS the authored one are projected, so the
   * snapshot this payload becomes describes the prompt's whole state. Without this, a rollback to
   * a version recorded by an unrelated edit restores a prompt that version never described — it
   * lands on whatever on-disk preservation happens to be holding at rollback time.
   */
  test('an unrelated update carries the authored preserved fields forward', async () => {
    const { processor, updatePromptImplementation } = createUpdateProcessor();

    await processor.updatePrompt({ id: 'review_code', description: 'Updated' } as never);

    const written = updatePromptImplementation.mock.calls[0][0];
    expect(written.composer).toEqual({ inputArgument: 'task' });
    expect(written.subagentModel).toBe('heavy');
    expect(written.agentType).toBe('code-lifecycle-auditor');
    expect(written.injection).toEqual({ 'system-prompt': { enabled: false } });
  });

  test('projects no key for an authored field the live prompt never declared', async () => {
    // Preserve-if-present, never defaulted: a prompt with no `subagentModel` must not acquire one
    // from the projection, or the writer would materialise it into the YAML.
    const { processor, updatePromptImplementation } = createUpdateProcessor({
      id: 'review_code',
      name: 'Review Code',
      category: 'general',
      description: 'Reviews a code function for defects',
      userMessageTemplate: 'Review: {{snippet}}',
      arguments: [],
      chainSteps: [],
      registerWithMcp: true,
      mcpPromptMode: 'expand',
    });

    await processor.updatePrompt({ id: 'review_code', description: 'Updated' } as never);

    const written = updatePromptImplementation.mock.calls[0][0];
    expect(written).not.toHaveProperty('subagentModel');
    expect(written).not.toHaveProperty('agentType');
    expect(written).not.toHaveProperty('injection');
  });

  test('an explicit value outranks the projected live value', async () => {
    const { processor, updatePromptImplementation } = createUpdateProcessor();

    await processor.updatePrompt({ id: 'review_code', subagent_model: 'fast' } as never);

    expect(updatePromptImplementation.mock.calls[0][0].subagentModel).toBe('fast');
  });
});

/**
 * Row 2.3 / OQ-P7-6. `saveVersion` used to return `{success:false}` on a persistence failure and
 * this caller logged a warning and PROCEEDED — so the new content was written, the operator was
 * told the update succeeded, and `version_history` (a DURABLE table nothing regenerates) carried a
 * silent gap where the pre-edit state should have been.
 *
 * The discriminating assertion is the ABSENCE of the write, not the error text: a version-save
 * failure that still reports an error while writing the file leaves exactly the same gap.
 */
describe('PromptLifecycleProcessor.updatePrompt version-save failure', () => {
  const existingPrompt = {
    id: 'review_code',
    name: 'Review Code',
    category: 'general',
    description: 'Reviews a code function for defects',
    userMessageTemplate: 'Review: {{snippet}}',
    arguments: [],
    chainSteps: [],
  };

  function createFailingVersionProcessor() {
    const logger = createLogger();
    let currentPrompt: Record<string, unknown> = existingPrompt;
    const dependencies = {
      logger,
      configManager: createTestConfigManager(),
      onRefresh: jest.fn(async () => {}),
      onRestart: jest.fn(async () => {}),
    };
    // Models the real writer's transaction: the caller's `commit` step runs after the write and a
    // throw rolls the files back (P4.2). A double ignoring `options` measures a writer that no
    // longer exists.
    const updatePromptImplementation = jest.fn(
      async (
        promptData: Record<string, unknown>,
        _suppliedKeys?: unknown,
        _sourceRoot?: unknown,
        _writeIntent?: unknown,
        options?: { commit?: () => Promise<void> }
      ) => {
        const previous = currentPrompt;
        currentPrompt = promptData;
        try {
          await options?.commit?.();
        } catch (error) {
          currentPrompt = previous;
          throw new Error(`Prompt write failed and was rolled back: ${String(error)}`);
        }
        return {
          message: 'written',
          deletedToolIds: [],
          savedPath: `/test/prompts/${String(promptData['category'])}/${String(promptData['id'])}/prompt.yaml`,
          writtenFiles: [
            `/test/prompts/${String(promptData['category'])}/${String(promptData['id'])}/prompt.yaml`,
          ],
        };
      }
    );
    // P7 row 2.4: the update path records through `recordEditResult` (go-forward numbering);
    // the abort posture is asserted against that seam.
    const recordEditResult = jest.fn(async () => {
      throw new Error('Failed to persist version snapshot for prompt/review_code: disk I/O error');
    });

    const context = {
      dependencies,
      promptAnalyzer: new PromptAnalyzer(),
      gateAnalyzer: new GateAnalyzer(dependencies as never),
      fileOperations: { updatePromptImplementation, projectPromptWrite: jest.fn(async () => []) },
      getData: () => ({ convertedPrompts: [currentPrompt] }),
      versionHistoryService: {
        ...createTestVersionHistory(true),
        recordEditResult,
      },
      textDiffService: new ObjectDiffGenerator(),
      comparisonEngine: new ComparisonEngine(logger),
    } as unknown as PromptResourceContext;

    return {
      processor: new PromptLifecycleProcessor(context),
      updatePromptImplementation,
      recordEditResult,
    };
  }

  test('aborts the update without writing when the snapshot cannot be saved', async () => {
    const { processor, updatePromptImplementation, recordEditResult } =
      createFailingVersionProcessor();

    const response = (await processor.updatePrompt({
      id: 'review_code',
      description: 'A description that must not reach disk',
    } as never)) as { isError: boolean; content: Array<{ text?: string }> };

    expect(recordEditResult).toHaveBeenCalledTimes(1);
    // Was `expect(updatePromptImplementation).not.toHaveBeenCalled()`, which measured the ORDER —
    // true only while the record ran ahead of the write. P4.2 replaced that ordering with one
    // transaction spanning both, so the writer is now entered and rolls back. The property is
    // unchanged and still asserted: nothing survives the failed update. Where that property is
    // proved on real bytes is `gate-framework-versioning.integration.test.ts` §'a persistence
    // failure leaves the file unmodified'; a mocked writer cannot observe a file.
    expect(updatePromptImplementation).toHaveBeenCalledTimes(1);
    expect(response.isError).toBe(true);
    expect(textOf(response)).toContain('No changes were written');
  });

  // P7 row 2.4 discriminating test: the recorded snapshot is the state the edit PRODUCES.
  // Recording `beforeContent` instead (the pre-fix semantics) fails the produced-state assertion.
  test('records the produced state, with the prior live state as the bridge input', async () => {
    const logger = createLogger();
    const dependencies = {
      logger,
      configManager: createTestConfigManager(),
      onRefresh: jest.fn(async () => {}),
      onRestart: jest.fn(async () => {}),
    };
    let currentPrompt: Record<string, unknown> = existingPrompt;
    // Models the real writer's transaction: the caller's `commit` step runs after the write and a
    // throw rolls the files back (P4.2). A double ignoring `options` measures a writer that no
    // longer exists.
    const updatePromptImplementation = jest.fn(
      async (
        promptData: Record<string, unknown>,
        _suppliedKeys?: unknown,
        _sourceRoot?: unknown,
        _writeIntent?: unknown,
        options?: { commit?: () => Promise<void> }
      ) => {
        const previous = currentPrompt;
        currentPrompt = promptData;
        try {
          await options?.commit?.();
        } catch (error) {
          currentPrompt = previous;
          throw new Error(`Prompt write failed and was rolled back: ${String(error)}`);
        }
        return {
          message: 'written',
          deletedToolIds: [],
          savedPath: `/test/prompts/${String(promptData['category'])}/${String(promptData['id'])}/prompt.yaml`,
          writtenFiles: [
            `/test/prompts/${String(promptData['category'])}/${String(promptData['id'])}/prompt.yaml`,
          ],
        };
      }
    );
    const recordEditResult = jest.fn(async () => ({ success: true, version: 7, bridged: false }));
    const context = {
      dependencies,
      promptAnalyzer: new PromptAnalyzer(),
      gateAnalyzer: new GateAnalyzer(dependencies as never),
      fileOperations: { updatePromptImplementation, projectPromptWrite: jest.fn(async () => []) },
      getData: () => ({ convertedPrompts: [currentPrompt] }),
      versionHistoryService: {
        ...createTestVersionHistory(true),
        recordEditResult,
      },
      textDiffService: new ObjectDiffGenerator(),
      comparisonEngine: new ComparisonEngine(logger),
    } as unknown as PromptResourceContext;
    const processor = new PromptLifecycleProcessor(context);

    await processor.updatePrompt({
      id: 'review_code',
      description: 'The produced description',
    } as never);

    expect(recordEditResult).toHaveBeenCalledTimes(1);
    const [, , prior, produced] = recordEditResult.mock.calls[0] as unknown as [
      string,
      string,
      Record<string, unknown>,
      Record<string, unknown>,
    ];
    expect(prior['description']).toBe(existingPrompt.description);
    expect(produced['description']).toBe('The produced description');
  });

  test('skip_version bypasses the snapshot entirely and still writes', async () => {
    const { processor, updatePromptImplementation, recordEditResult } =
      createFailingVersionProcessor();

    const response = (await processor.updatePrompt({
      id: 'review_code',
      description: 'Updated without a version',
      skip_version: true,
    } as never)) as { isError: boolean };

    // The escape hatch the abort message names has to actually work, or the failure is a deadlock.
    expect(recordEditResult).not.toHaveBeenCalled();
    expect(updatePromptImplementation).toHaveBeenCalledTimes(1);
    expect(response.isError).toBe(false);
  });
});

/**
 * OQ-P7-9: `patch` and `preview_action` do not belong on `create` — the schema accepts both on
 * every action, so `create` has to reject them itself. `updatePromptImplementation` not being called
 * is the discriminating assertion: a rejection that still wrote would be the same
 * accepted-here/ignored-there asymmetry P7-D4 exists to kill, just moved one level down.
 */
describe('PromptLifecycleProcessor.createPrompt rejects update-only verbs (OQ-P7-9)', () => {
  test('rejects patch on create before any side effect', async () => {
    const { processor, updatePromptImplementation } = createProcessor();

    const response = await processor.createPrompt({
      ...codePromptArgs,
      patch: [{ field: 'description', old_string: 'x', new_string: 'y' }],
    } as never);

    expect(response.isError).toBe(true);
    expect(textOf(response)).toMatch(/patch.*update-only/i);
    expect(updatePromptImplementation).not.toHaveBeenCalled();
  });

  test('rejects preview_action on create before any side effect', async () => {
    const { processor, updatePromptImplementation } = createProcessor();

    const response = await processor.createPrompt({
      ...codePromptArgs,
      preview_action: 'update',
    } as never);

    expect(response.isError).toBe(true);
    expect(textOf(response)).toMatch(/preview_action.*action:"preview"/i);
    expect(updatePromptImplementation).not.toHaveBeenCalled();
  });

  /**
   * Fix D (tier-b-settability-proposal §2 / P6-F16): `argument_updates` overlays fields onto an
   * EXISTING argument by name — a `create` has no prior argument to overlay onto, the same
   * "no referent on create" reasoning as `patch`/`preview_action` above.
   */
  test('rejects argument_updates on create before any side effect', async () => {
    const { processor, updatePromptImplementation } = createProcessor();

    const response = await processor.createPrompt({
      ...codePromptArgs,
      argument_updates: [{ name: 'snippet', description: 'y' }],
    } as never);

    expect(response.isError).toBe(true);
    expect(textOf(response)).toMatch(/argument_updates.*update-only/i);
    expect(updatePromptImplementation).not.toHaveBeenCalled();
  });
});

/**
 * DEV-T1-3 — the handler-level half of the confirmation guard.
 *
 * `HANDLER_OWNED_CONFIRMATION` is a bypass list: the router's `DESTRUCTIVE_ACTIONS` check stands
 * down for `prompt:delete` so the handler can refuse instead. That constant's own doc comment
 * asserts "Every entry is covered by a handler-level test asserting the guard still refuses" —
 * and until this block, it was not. `router.test.ts` covers the router STANDING DOWN, which is
 * the opposite obligation: together they say the guard moved, but only this one says it landed.
 *
 * The blast-radius assertion is the load-bearing one. A bypass entry is only justified when the
 * handler's refusal tells the caller something the router cannot, and here that is the list of
 * chains whose steps would break. A test that asserted refusal alone would pass just as well
 * against a generic message — which is the case where the entry should be deleted and the router
 * left to do the job.
 */
describe('deletePrompt confirmation (HANDLER_OWNED_CONFIRMATION)', () => {
  const TARGET = 'shared_step';
  let promptsDir: string;

  afterEach(() => rmSync(promptsDir, { recursive: true, force: true }));

  /**
   * `deletePrompt` reads `promptsData` (existence) and `convertedPrompts` (dependencies) — two
   * different collections off `getData()`, so both must be populated or the dependency list is
   * empty for the wrong reason and the blast-radius assertion goes vacuous.
   */
  function createDeleteProcessor() {
    const logger = createLogger();
    promptsDir = mkdtempSync(join(tmpdir(), 'cpm-delete-confirm-'));
    const entry = join(promptsDir, 'general', TARGET);
    mkdirSync(entry, { recursive: true });
    const context = {
      dependencies: {
        logger,
        onRefresh: jest.fn(async () => {}),
        onRestart: jest.fn(async () => {}),
        configManager: createTestConfigManager(promptsDir),
      },
      fileOperations: { holdsPrompt: () => true, locatePrompt: () => entry },
      versionHistoryService: { deleteHistory: jest.fn(async () => 0) },
      getData: () => ({
        promptsData: [{ id: TARGET, name: 'Shared Step', category: 'general' }],
        convertedPrompts: [
          {
            id: 'review_chain',
            name: 'Review Chain',
            chainSteps: [{ promptId: TARGET }],
          },
          {
            id: 'release_chain',
            name: 'Release Chain',
            chainSteps: [{ promptId: TARGET }],
          },
          // A chain that does NOT reference the target, so the count below is a filter result
          // rather than "every chain in the fixture".
          { id: 'unrelated_chain', name: 'Unrelated Chain', chainSteps: [{ promptId: 'other' }] },
        ],
      }),
    } as unknown as PromptResourceContext;

    return { processor: new PromptLifecycleProcessor(context), entry };
  }

  test('refuses without confirm, and names what the deletion would break', async () => {
    const { processor } = createDeleteProcessor();

    const response = await processor.deletePrompt({ id: TARGET } as never);

    expect(response.isError).toBe(true);
    const text = textOf(response as never);
    expect(text).toContain('confirm: true');
    // Delete has no undo through the tool surface — the refusal has to say so.
    expect(text).toContain('cannot be undone');

    // The blast radius: this is what the router's generic refusal cannot produce, and therefore
    // the entire justification for the bypass-list entry.
    expect(text).toContain('2 prompt(s) reference it');
    expect(text).toContain('Review Chain');
    expect(text).toContain('Release Chain');
    expect(text).not.toContain('Unrelated Chain');
  });

  test('refuses before touching the filesystem, and the same call with confirm removes the folder', async () => {
    const { processor, entry } = createDeleteProcessor();

    await processor.deletePrompt({ id: TARGET } as never);
    expect(existsSync(entry)).toBe(true);

    // The control: the folder a refusal leaves is the one a confirmed delete removes.
    const confirmed = await processor.deletePrompt({ id: TARGET, confirm: true } as never);
    expect(confirmed.isError).toBe(false);
    expect(existsSync(entry)).toBe(false);
  });
});

/**
 * P4.39 — the prompt repair response says WHICH root serves, and stops reporting a served prompt
 * as absent from the catalog.
 *
 * TWO DEFECTS, ONE BRANCH TABLE. The gate and framework repair paths split into three outcomes at
 * P4.34 — repaired, refused-file-in-another-root, still-refused — and this one kept two. A prompt
 * write always lands under `getResolvedPromptsDirectory()`: `planPromptWrite` composes `promptDir`
 * from it, and `sourceRoot` only selects a subtree to copy IN. So a refused file in the BUNDLED
 * tree is left exactly as broken while a working copy appears in the primary, and the two-outcome
 * renderer reported that as `Still quarantined … the prompt remains absent from the catalog` —
 * false in its second clause, because the prompt was in the catalog, served from the copy the same
 * call had just written. Reachable today: the repair path is entered when nothing in the catalog
 * answers the id, and a malformed bundled prompt nothing else claims is exactly that.
 *
 * The second defect is the one P4.34 fixed on the two twins and left here: `<id> is served again`
 * asserted a serving outcome from the fact of writing. It is now `formatRepairServingLine` over the
 * `sourceRoot` the reloaded catalog entry carries — the same renderer, so the three surfaces
 * cannot drift.
 *
 * WHY A STUBBED QUARANTINE AND CATALOG. Both inputs are post-refresh observations, and the point
 * of each case is what the renderer does with a given pair. Driving them from a real loader would
 * make the fixture the subject. The pairs themselves are not invented: each is a state the loader
 * produces, named in the case.
 */
describe('PromptLifecycleProcessor.updatePrompt repair outcome (P4.39)', () => {
  const PRIMARY = '/test/prompts';
  const BUNDLED = '/pkg/resources/prompts';
  const OVERLAY = '/ws/prompts';

  interface RepairScenario {
    /** Root the quarantine record was stamped with — where the refused file actually lives. */
    readonly recordRoot: string;
    /** Whether that same file is STILL refused after the write and reload. */
    readonly stillRefused: boolean;
    /** `sourceRoot` on the catalog entry after the reload, or undefined when nothing serves it. */
    readonly servedFrom: string | undefined;
  }

  async function repair(scenario: RepairScenario): Promise<string> {
    const logger = createLogger();
    const record = {
      type: 'prompt' as const,
      id: 'broken_prompt',
      category: 'probecat',
      root: scenario.recordRoot,
      path: `${scenario.recordRoot}/probecat/broken_prompt/prompt.yaml`,
      error: 'arguments: expected array, received string',
    };
    // Empty BEFORE the write — that emptiness is what routes `updatePrompt` into its repair
    // branch at all (`currentPrompt === undefined`). `onRefresh` then publishes the served state
    // the scenario describes, which is what the outcome line reads.
    const convertedPrompts: Record<string, unknown>[] = [];
    // Stateful on purpose, because the two readings are DIFFERENT observations and conflating
    // them silently skips the branch under test: `resolveRepairTarget` reads the quarantine
    // BEFORE the write (the file is refused, or there is no repair to do at all), and
    // `formatRepairOutcome` reads it again AFTER the reload. A stub that answered "not refused"
    // to both left `repairTarget` undefined and sent the call down the ordinary update path,
    // where no outcome line is rendered at all — measured while writing these cases.
    let reloaded = false;
    const onRefresh = jest.fn(async () => {
      reloaded = true;
      convertedPrompts.splice(0, convertedPrompts.length);
      if (scenario.servedFrom !== undefined) {
        convertedPrompts.push({ id: 'broken_prompt', sourceRoot: scenario.servedFrom });
      }
    });
    const refusedNow = (): boolean => !reloaded || scenario.stillRefused;
    const quarantine = {
      list: () => (refusedNow() ? [record] : []),
      byId: (id: string) => (refusedNow() && id === record.id ? [record] : []),
      isRefused: (filePath: string) => refusedNow() && filePath === record.path,
      get size() {
        return refusedNow() ? 1 : 0;
      },
    };
    const dependencies = {
      logger,
      configManager: createTestConfigManager(PRIMARY),
      quarantine,
      onRefresh,
      onRestart: jest.fn(async () => {}),
    };
    const context = {
      dependencies,
      promptAnalyzer: new PromptAnalyzer(),
      gateAnalyzer: new GateAnalyzer(dependencies as never),
      fileOperations: {
        updatePromptImplementation: jest.fn(async () => ({
          message: 'written',
          affectedFiles: [`${PRIMARY}/probecat/broken_prompt/prompt.yaml`],
          deletedToolIds: [],
          savedPath: `${PRIMARY}/probecat/broken_prompt/prompt.yaml`,
          writtenFiles: [`${PRIMARY}/probecat/broken_prompt/prompt.yaml`],
        })),
        projectPromptWrite: jest.fn(async () => []),
      },
      getData: () => ({ convertedPrompts }),
      versionHistoryService: createTestVersionHistory(),
      textDiffService: new ObjectDiffGenerator(),
      comparisonEngine: new ComparisonEngine(logger),
    } as unknown as PromptResourceContext;

    const response = await new PromptLifecycleProcessor(context).updatePrompt({
      id: 'broken_prompt',
      name: 'Broken Prompt',
      description: 'repaired through the tool',
      user_message_template: 'Repaired body',
    });
    return textOf(response);
  }

  test('FALSIFIER — a refused file in another root is not reported as an absent prompt', async () => {
    // The state a malformed BUNDLED prompt produces: the write lands in the primary, that copy
    // serves, and the bundled file is untouched and still refused.
    const text = await repair({
      recordRoot: BUNDLED,
      stillRefused: true,
      servedFrom: PRIMARY,
    });

    expect(text).toContain('was in another root and was not touched');
    expect(text).toContain(`${BUNDLED}/probecat/broken_prompt/prompt.yaml`);
    expect(text).toContain('`broken_prompt` is served from your copy in /test/prompts');
    // The false clause this case exists to remove — the prompt IS in the catalog.
    expect(text).not.toContain('remains absent from the catalog');
  });

  test('a repair of the file in the writable root reports it repaired, and which root serves', async () => {
    const text = await repair({ recordRoot: PRIMARY, stillRefused: false, servedFrom: PRIMARY });

    expect(text).toContain('**Repaired**');
    expect(text).toContain('`broken_prompt` is served from your copy in /test/prompts');
    // P4.34's claim, asserted from the fact of writing rather than measured.
    expect(text).not.toContain('is served again');
  });

  test('FALSIFIER — a root that outranks the write is named, and the copy called inert', async () => {
    // The repaired file loads, and an overlay outranks the root it was written to — so the copy
    // is not what answers. Unreachable from `updatePrompt` today (a valid overlay prompt would
    // have filled the catalog and skipped the repair branch), and asserted anyway: the renderer
    // must be correct on the branch before the entry condition moves, not after.
    const text = await repair({ recordRoot: PRIMARY, stillRefused: false, servedFrom: OVERLAY });

    expect(text).toContain('**Repaired**');
    expect(text).toContain(`still served from ${OVERLAY}, which outranks ${PRIMARY}`);
    expect(text).toContain('is NOT what answers');
    expect(text).not.toContain('served from your copy');
  });

  test('POSITIVE CONTROL — a file that did not load is still reported as still quarantined', async () => {
    // The third branch, unchanged by this row. Without it the two assertions above would be
    // satisfied by a renderer that never says "still quarantined" at all.
    const text = await repair({ recordRoot: PRIMARY, stillRefused: true, servedFrom: undefined });

    expect(text).toContain('**Still quarantined**');
    expect(text).toContain('remains absent from the catalog');
    expect(text).not.toContain('was in another root');
  });
});
