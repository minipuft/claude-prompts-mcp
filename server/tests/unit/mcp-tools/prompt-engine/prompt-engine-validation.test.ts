import { describe, test, expect, beforeEach, jest } from '@jest/globals';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { StepCaptureService } from '../../../../src/engine/execution/capture/step-capture-service.js';
import { PromptRequestContext } from '../../../../src/engine/execution/context/prompt-request-context.js';
import { UNKNOWN_INTERRUPT_GATE_ID } from '../../../../src/engine/execution/pipeline/decisions/index.js';
import { SqliteEngine } from '../../../../src/infra/database/sqlite-engine.js';

import { PromptExecutor } from '../../../../src/mcp/tools/prompt-engine/core/prompt-executor.js';
import { RunOperationRefusedError } from '../../../../src/shared/types/chain-session.js';
import { hashBytes } from '../../../../src/shared/utils/hash.js';

import type { ConfigManager } from '../../../../src/shared/types/config-manager.js';
import type { Logger } from '../../../../src/infra/logging/index.js';
import type { ChainSessionStore } from '../../../../src/modules/chains/manager.js';
import type { PromptAssetManager } from '../../../../src/modules/prompts/index.js';
import type { TextReferenceStore } from '../../../../src/modules/text-refs/index.js';
import type { McpToolRequest } from '../../../../src/shared/types/execution.js';
import type { GateVerdictSubmission } from '../../../../src/shared/types/gate-evaluation.js';

const mockLogger: Logger = {
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
} as any;

const mockPromptAssetManager: PromptAssetManager = {
  loadAndConvertPrompts: jest.fn().mockResolvedValue([]),
  processTemplateAsync: jest.fn().mockResolvedValue('mocked result'),
  convertedPrompts: [],
  promptsData: [],
} as any;

const mockConfigManager: ConfigManager = {
  getConfig: jest.fn().mockReturnValue({
    server: { name: 'test', version: '1.0.0' },
    gates: {},
    frameworks: {},
    identity: { mode: 'permissive', allowPerRequestOverride: true, launchDefaults: {} },
  }),
  getFrameworksConfig: jest.fn().mockReturnValue({}),
  getTransportMode: jest.fn().mockReturnValue('streamable-http'),
  getChainSessionConfig: jest.fn().mockReturnValue(undefined),
  getServerRoot: jest.fn().mockReturnValue(process.cwd()),
  // Never the package directory: an unwritable path makes any unexpected write fail loudly.
  getRuntimeStateDirectory: jest.fn().mockReturnValue('/nonexistent-runtime-root/runtime-state'),
  getSchemaValidation: () => undefined,
  getConfigValueWithSource: jest.fn().mockReturnValue({
    key: 'server.port',
    value: undefined,
    source: 'default',
  }),
  listConfigKeys: jest.fn().mockResolvedValue([]),
  on: jest.fn(),
  off: jest.fn(),
} as any;

const mockTextReferenceStore: TextReferenceStore = {
  storeChainStepResult: jest.fn(),
  getChainStepResults: jest.fn().mockReturnValue({}),
  buildChainVariables: jest.fn().mockReturnValue({}),
  clearChainStepResults: jest.fn(),
  getChainStats: jest.fn().mockReturnValue({ totalChains: 0, totalSteps: 0, chainsWithSteps: [] }),
  getStats: jest.fn().mockReturnValue({ totalChains: 0, totalSteps: 0, chainsWithSteps: [] }),
} as any;

const mockFrameworkManager = {
  generateExecutionContext: jest.fn().mockReturnValue({
    selectedFramework: { framework: 'CAGEERF', name: 'CAGEERF' },
    systemPrompt: 'Use the CAGEERF framework',
  }),
  listFrameworks: jest.fn().mockReturnValue([]),
} as any;

const mockFrameworkStateStore = {
  isFrameworkSystemEnabled: jest.fn().mockReturnValue(false),
  getActiveFramework: jest.fn().mockReturnValue({
    framework: 'CAGEERF',
    name: 'CAGEERF',
  }),
  shutdown: jest.fn(),
} as any;

describe('PromptEngine Validation', () => {
  let engine: PromptExecutor;
  let abortRuntimeDir: string | undefined;
  let abortDatabase: SqliteEngine | undefined;

  beforeEach(async () => {
    jest.clearAllMocks();
    jest.mocked(mockConfigManager.getTransportMode).mockReturnValue('streamable-http');
    jest.mocked(mockConfigManager.getConfig).mockReturnValue({
      server: { name: 'test', version: '1.0.0' },
      gates: {},
      frameworks: {},
      identity: { mode: 'permissive', allowPerRequestOverride: true, launchDefaults: {} },
    } as ReturnType<ConfigManager['getConfig']>);
    const testName = expect.getState().currentTestName ?? '';
    if (
      testName.startsWith('PromptEngine Validation abort') ||
      testName.startsWith('PromptEngine Validation conversation pause')
    ) {
      abortRuntimeDir = mkdtempSync(join(tmpdir(), 'prompt-validation-abort-'));
      abortDatabase = await SqliteEngine.getInstance(mockLogger, {
        dbPath: join(abortRuntimeDir, 'state.db'),
      });
      await abortDatabase.initialize();
      jest.mocked(mockConfigManager.getRuntimeStateDirectory).mockReturnValue(abortRuntimeDir);
    }
    engine = new PromptExecutor(
      mockLogger,
      mockPromptAssetManager,
      mockConfigManager,
      mockTextReferenceStore,
      undefined, // gateManager
      undefined,
      undefined,
      abortDatabase
    );
  });

  afterEach(async () => {
    try {
      if (engine) await engine.getChainSessionStore().cleanup();
    } finally {
      await abortDatabase?.shutdown();
      abortDatabase = undefined;
      if (abortRuntimeDir !== undefined) {
        rmSync(abortRuntimeDir, { recursive: true, force: true });
        abortRuntimeDir = undefined;
        jest
          .mocked(mockConfigManager.getRuntimeStateDirectory)
          .mockReturnValue('/nonexistent-runtime-root/runtime-state');
      }
    }
  });

  describe('Parameter Validation', () => {
    test('should reject conflicting force_restart and chain_id parameters', async () => {
      const result = await engine.executePromptCommand(
        {
          command: '>>analyze_code test code',
          force_restart: true,
          chain_id: 'chain-analyze_code',
        },
        {}
      );

      expect(result.isError).toBe(true);
      expect(result.content).toHaveLength(1);
      const message = result.content[0];
      expect(message.type).toBe('text');
      expect(message.text).toContain('Conflicting parameters detected');
      expect(message.text).toContain('force_restart=true');
      expect(message.text).toContain('chain_id');
      expect(message.text).toContain('cannot be used together');
    });

    // Note: Positive cases (force_restart alone, chain_id alone, neither)
    // are tested in integration tests via Node.js scripts.
    // These unit tests require extensive mocking that is brittle and low value.
  });

  test('forwards structured inputs to the pipeline without command-string serialization', async () => {
    const execute = jest.fn(async (_request?: unknown) => ({
      content: [{ type: 'text' as const, text: 'ok' }],
      isError: false,
    }));
    jest
      .spyOn(
        engine as unknown as { getPromptExecutionPipeline: () => unknown },
        'getPromptExecutionPipeline'
      )
      .mockReturnValue({ execute });
    const inputs = {
      palette: ['ochre', 'ultramarine'],
      composition: { weights: { edge: 0.7 }, references: [{ id: 'r1' }] },
      note: String.raw`C:\art\refs and "quotes"`,
    };

    await engine.executePromptCommand({ command: '>>art_prompt mode="inline"', inputs }, {});

    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({
        command: '>>art_prompt mode="inline"',
        inputs,
      })
    );
    const forwardedRequest = execute.mock.calls[0]?.[0] as { command: string } | undefined;
    expect(forwardedRequest?.command).not.toContain('[object Object]');
  });

  describe('gate verdict custody at the executor pipeline boundary', () => {
    function stubPipeline() {
      const execute = jest.fn(async (_request: McpToolRequest) => ({
        content: [{ type: 'text' as const, text: 'ok' }],
        isError: false,
      }));
      jest
        .spyOn(
          engine as unknown as { getPromptExecutionPipeline: () => unknown },
          'getPromptExecutionPipeline'
        )
        .mockReturnValue({ execute });
      return execute;
    }

    test.each(['chain_id', 'command'] as const)(
      'forwards a rich report intact for a %s resume without serializing it',
      async (source) => {
        const execute = stubPipeline();
        const target = 'A😀e\u0301 Z';
        const targetDigest = hashBytes(target);
        const verdict: GateVerdictSubmission = {
          overall: 'PASS',
          rationale: 'Criterion reviewed',
          per_gate: [
            {
              index: 1,
              passed: true,
              rationale: 'Target evidence supplied',
              evaluation: {
                binding: {
                  gate_id: 'contract-gate',
                  node_id: 'n1',
                  attempt_id: 'attempt-1',
                  definition_digest: hashBytes('frozen definition'),
                  target_digest: targetDigest,
                },
                observations: [
                  {
                    criterion_id: 'preserves-contract',
                    state: 'met',
                    value: true,
                    evidence: [
                      { target_digest: targetDigest, start: 1, end: 5, quote: '😀e\u0301' },
                    ],
                    rationale: 'Unicode evidence retained.\nThis report rationale is multiline.',
                  },
                ],
                reviewer: {
                  provenance: 'client_reported',
                  provider: 'claimed-provider',
                  model: 'claimed-model',
                  revision: 'claimed-revision',
                  context: 'isolated_judge',
                },
              },
            },
          ],
          reminders: { satisfied: ['review-notes'], not_applicable: [] },
        };
        const original = structuredClone(verdict);

        await engine.executePromptCommand(
          { [source]: 'chain-contract#4', gate_verdict: verdict },
          {}
        );

        expect(execute).toHaveBeenCalledTimes(1);
        const request = execute.mock.calls[0]?.[0];
        expect(request?.chain_id).toBe('chain-contract#4');
        expect(request?.command).toBeUndefined();
        expect(request?.gate_verdict).toBe(verdict);
        expect(request?.gate_verdict).toEqual(original);
        expect(typeof request?.gate_verdict).toBe('object');
        expect(verdict).toEqual(original);
      }
    );

    test('an absent verdict does not trigger a command resume', async () => {
      const execute = stubPipeline();

      await engine.executePromptCommand({ command: 'chain-contract#4' }, {});

      const request = execute.mock.calls[0]?.[0];
      expect(request?.command).toBe('chain-contract#4');
      expect(request?.chain_id).toBeUndefined();
      expect(request).not.toHaveProperty('gate_verdict');
    });
  });

  /**
   * The APPEND hop (row A.3, OQ-A1).
   *
   * This is the hop the plan's own record says gets forgotten: `remainder` was typechecked at
   * every layer and dead twice — once at the argument allowlist, once at THIS request build
   * (DEV-T2-4). A string append that never reaches `request.remainder` would look exactly like a
   * silent resume, so the assertions below read the forwarded request rather than the response.
   */
  describe('a leading `-->` command with chain_id becomes an append remainder', () => {
    function stubPipeline(): jest.Mock<(request?: unknown) => Promise<unknown>> {
      const execute = jest.fn(async (_request?: unknown) => ({
        content: [{ type: 'text' as const, text: 'ok' }],
        isError: false,
      }));
      jest
        .spyOn(
          engine as unknown as { getPromptExecutionPipeline: () => unknown },
          'getPromptExecutionPipeline'
        )
        .mockReturnValue({ execute });
      return execute as never;
    }

    test('reaches request.remainder, and the command is dropped so the call is a plain resume', async () => {
      const execute = stubPipeline();

      await engine.executePromptCommand(
        { chain_id: 'chain-demo#1', command: '--> >>write_summary' },
        {}
      );

      const request = execute.mock.calls[0]?.[0] as {
        command?: string;
        chain_id?: string;
        remainder?: unknown;
      };
      expect(request.chain_id).toBe('chain-demo#1');
      expect(request.command).toBeUndefined();
      expect(request.remainder).toEqual({
        mode: 'append',
        nodes: [{ id: 'write-summary', promptId: 'write_summary' }],
      });
    });

    test('OQ-A1: both spellings of one append forward an IDENTICAL remainder', async () => {
      const execute = stubPipeline();

      await engine.executePromptCommand(
        { chain_id: 'chain-demo#1', command: '--> >>write_summary' },
        {}
      );
      await engine.executePromptCommand(
        {
          chain_id: 'chain-demo#1',
          remainder: {
            mode: 'append',
            nodes: [{ id: 'write-summary', promptId: 'write_summary' }],
          },
        },
        {}
      );

      const stringForm = (execute.mock.calls[0]?.[0] as { remainder?: unknown }).remainder;
      const structuredForm = (execute.mock.calls[1]?.[0] as { remainder?: unknown }).remainder;
      expect(stringForm).toEqual(structuredForm);
    });

    test('a `-->` command WITHOUT chain_id is left alone — that is a new symbolic chain', async () => {
      const execute = stubPipeline();

      await engine.executePromptCommand({ command: '>>a --> >>b' }, {});

      const request = execute.mock.calls[0]?.[0] as { command?: string; remainder?: unknown };
      expect(request.command).toBe('>>a --> >>b');
      expect(request.remainder).toBeUndefined();
    });

    test('sending both spellings in one call is refused rather than silently preferring one', async () => {
      stubPipeline();

      const result = await engine.executePromptCommand(
        {
          chain_id: 'chain-demo#1',
          command: '--> >>write_summary',
          remainder: { mode: 'append', nodes: [{ id: 'other', promptId: 'review' }] },
        },
        {}
      );

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('two spellings of one append');
    });

    test('an unparseable append is refused before the pipeline is reached', async () => {
      const execute = stubPipeline();

      // `::` rather than `==>`: row A.5 maps the delegation operator onto the node's `delegated`
      // declaration, so it is no longer a parse refusal. A raw gate token still is — its meaning
      // comes from a registry resolution that an appended node has already passed.
      const result = await engine.executePromptCommand(
        { chain_id: 'chain-demo#1', command: '--> >>a :: "cite sources"' },
        {}
      );

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('raw "::" gate token');
      expect(execute).not.toHaveBeenCalled();
    });
  });

  /**
   * Abort is a run-level action, independent of review admission.
   *
   * It belongs on this tool because of which id the caller holds: a `chain_id` is held BECAUSE
   * you are running the chain, so ending that run is part of running it. `system_control session`
   * keeps `list`/`inspect`/`clear`, which are keyed on a `session_id` read from a listing.
   */
  describe('abort', () => {
    async function seedAbortRun(sessionId: string): Promise<void> {
      await engine.getChainSessionStore().createSession(sessionId, 'chain-demo#1', 1);
    }

    test.each([undefined, '', '  '])(
      'requires a named run, including for standalone shell prompts (%p)',
      async (chainId) => {
        const store = engine.getChainSessionStore();
        const cancelChain = jest.spyOn(store, 'cancelChain');
        const pipeline = jest.spyOn(
          engine as unknown as { getPromptExecutionPipeline: () => unknown },
          'getPromptExecutionPipeline'
        );
        const result = await engine.executePromptCommand(
          { gate_action: 'abort', chain_id: chainId, command: '>>demo :: verify:"exit 0"' },
          {}
        );

        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain('gate_action:"abort"');
        expect(result.content[0].text).toContain('requires `chain_id`');
        expect(result.structuredContent).toEqual({
          run_control: { action: 'abort', outcome: 'not-applied', chainId: null },
        });
        expect(cancelChain).not.toHaveBeenCalled();
        expect(pipeline).not.toHaveBeenCalled();
        expect(mockTextReferenceStore.clearChainStepResults).not.toHaveBeenCalled();
      }
    );

    test('resolves chain_id to the internal session id before aborting', async () => {
      // The substance of the relocation. `cancelChain` is keyed on the internal session id
      // (`review-demo-1786998494932`), while the caller holds the resume token
      // (`chain-demo#1`) — the old `system_control` operation took the internal one, so stopping
      // your own run meant listing sessions to look up an id you never chose. A live drive is
      // what caught this: with a mock store, passing the chain id straight through "works".
      const store = engine.getChainSessionStore();
      await seedAbortRun('review-demo-1786998494932');
      jest.spyOn(store, 'getSessionByChainIdentifier');
      const cancelChain = jest.spyOn(store, 'cancelChain');

      const result = await engine.executePromptCommand(
        { gate_action: 'abort', chain_id: ' chain-demo#1 ' },
        {}
      );

      expect(store.getSessionByChainIdentifier).toHaveBeenCalledWith('chain-demo#1', {
        includeDormant: true,
      });
      expect(cancelChain).toHaveBeenCalledWith('review-demo-1786998494932', undefined);
      expect(result.isError).toBe(false);
      expect(result.content[0].text).toBe(
        '🛑 **Chain Cancelled**: ` chain-demo#1 `\n\n' +
          'Further progression is blocked. Session state and artifacts are retained — remove ' +
          'them with `system_control(action:"session", operation:"clear", session_id:"chain-demo#1")`.'
      );
      expect(result.structuredContent).toEqual({
        run_control: {
          action: 'abort',
          outcome: 'cancelled',
          chainId: 'chain-demo#1',
          runId: 'review-demo-1786998494932',
        },
      });
    });

    test('reports a run the store could not abort rather than claiming success', async () => {
      const store = engine.getChainSessionStore();
      jest.spyOn(store, 'cancelChain').mockResolvedValue(false as unknown as never);

      const result = await engine.executePromptCommand(
        { gate_action: 'abort', chain_id: 'chain-demo#9' },
        {}
      );

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Abort Not Applied');
      expect(result.content[0].text).not.toContain('Chain Cancelled');
      expect(result.structuredContent).toEqual({
        run_control: { action: 'abort', outcome: 'not-applied', chainId: 'chain-demo#9' },
      });
      expect(mockTextReferenceStore.clearChainStepResults).not.toHaveBeenCalled();
    });

    test.each(['completed', 'failed', 'missing'] as const)(
      'a %s run reports not-applied in run_control, never cancelled',
      async (state) => {
        const store = engine.getChainSessionStore();
        if (state !== 'missing') {
          await seedAbortRun('chain-demo#1');
          await store.transitionRunStatus('chain-demo#1', state);
        }

        const result = await engine.executePromptCommand(
          { gate_action: 'abort', chain_id: 'chain-demo#1' },
          {}
        );

        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain('Abort Not Applied');
        expect(result.structuredContent?.['run_control']).toMatchObject({
          action: 'abort',
          outcome: 'not-applied',
          chainId: 'chain-demo#1',
        });
      }
    );

    test('a failed verify-loop release is release-incomplete, not cancelled, and keeps its text', async () => {
      // The host hands a PostToolUse hook the structuredContent and never `isError`, and this
      // reply's text header is the applied one's: run_control is the only way to tell them apart.
      await seedAbortRun('chain-demo#1');
      const target = engine as unknown as { getVerifyActiveStateStore: () => unknown };
      jest.spyOn(target, 'getVerifyActiveStateStore').mockReturnValue({
        releaseRunState: jest.fn(async () => 'foreign'),
      });

      const result = await engine.executePromptCommand(
        { gate_action: 'abort', chain_id: 'chain-demo#1' },
        {}
      );

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe(
        '🛑 **Chain Cancelled**: `chain-demo#1`\n\n' +
          'Verify-loop release incomplete. Cancellation and artifacts are retained; ' +
          'retry `gate_action:"abort"` with the same `chain_id` to retry release.'
      );
      expect(result.structuredContent).toEqual({
        run_control: {
          action: 'abort',
          outcome: 'release-incomplete',
          chainId: 'chain-demo#1',
          runId: 'chain-demo#1',
        },
      });
    });

    test('short-circuits before companion parsing, handoff, claim and report consumption', async () => {
      const store = engine.getChainSessionStore();
      await seedAbortRun('chain-demo#1');
      const cancelChain = jest.spyOn(store, 'cancelChain');

      const pipeline = jest.spyOn(
        engine as unknown as { getPromptExecutionPipeline: () => unknown },
        'getPromptExecutionPipeline'
      );
      const mint = jest.spyOn(store, 'mintHandoffToken').mockResolvedValue(undefined);
      const claim = jest.spyOn(store, 'claimHandoff');
      // Direct executor boundary only: the public schema still refuses mixed command sources.
      const result = await engine.executePromptCommand(
        {
          gate_action: 'abort',
          chain_id: 'chain-demo#1',
          command: '--> malformed',
          handoff: true,
          claim_token: 'unused-token',
          force_restart: true,
          user_response: 'HANDOFF RESULT: unused report',
          gate_verdict: { overall: 'PASS', rationale: 'Unused companion verdict' },
        },
        {}
      );

      expect(cancelChain).toHaveBeenCalledWith('chain-demo#1', undefined);
      expect(result.isError).toBe(false);
      expect(result.content[0].text).toContain('Chain Cancelled');
      expect(pipeline).not.toHaveBeenCalled();
      expect(mint).not.toHaveBeenCalled();
      expect(claim).not.toHaveBeenCalled();
      expect(mockTextReferenceStore.storeChainStepResult).not.toHaveBeenCalled();
    });

    test('passes no scope when the request carries none, so the store skips the scope check', async () => {
      // `undefined`, not a substituted default: `getSessionForMutation` SKIPS the scope check on
      // undefined and ENFORCES it on a value, so substituting the process workspace scope made
      // every abort of a session without a continuityScopeId return "not applied". Found live.
      const store = engine.getChainSessionStore();
      const cancelChain = jest
        .spyOn(store, 'cancelChain')
        .mockResolvedValue(true as unknown as never);

      await engine.executePromptCommand({ gate_action: 'abort', chain_id: 'chain-demo#1' }, {});

      expect(cancelChain.mock.calls[0]?.[1]).toBeUndefined();
    });

    test('returns success again when the durable owner reports an already-cancelled run', async () => {
      const store = engine.getChainSessionStore();
      await seedAbortRun('chain-demo#1');
      jest.spyOn(store, 'cancelChain');
      const args = { gate_action: 'abort' as const, chain_id: 'chain-demo#1' };

      const first = await engine.executePromptCommand(args, {});
      const repeated = await engine.executePromptCommand(args, {});

      expect(first.isError).toBe(false);
      expect(repeated.isError).toBe(false);
      expect(repeated.content[0].text).toContain('Chain Cancelled');
      expect(repeated.structuredContent?.['run_control']).toMatchObject({ outcome: 'cancelled' });
    });
  });

  describe('F20 claim request identity', () => {
    const launch = { workspaceId: 'launch', organizationId: 'org-launch' };
    const launchScope = {
      continuityScopeId: 'launch',
      workspaceId: 'launch',
      organizationId: 'org-launch',
    };
    const foreignSdk = {
      http: { req: { headers: { 'x-workspace-id': 'other', 'x-organization-id': 'org-other' } } },
    };
    test.each([
      {
        name: 'launch with empty SDK',
        sdk: {},
        mode: 'permissive',
        override: true,
        transport: 'streamable-http',
        defaults: launch,
        expected: launchScope,
      },
      {
        name: 'launch with no identity headers',
        sdk: { http: { req: { headers: {} } } },
        mode: 'permissive',
        override: true,
        transport: 'streamable-http',
        defaults: launch,
        expected: launchScope,
      },
      {
        name: 'explicit nondefault request',
        sdk: foreignSdk,
        mode: 'permissive',
        override: true,
        transport: 'streamable-http',
        defaults: launch,
        expected: { continuityScopeId: 'other', workspaceId: 'other', organizationId: 'org-other' },
      },
      {
        name: 'locked ignores foreign request',
        sdk: foreignSdk,
        mode: 'locked',
        override: true,
        transport: 'streamable-http',
        defaults: launch,
        expected: launchScope,
      },
      {
        name: 'disabled override ignores foreign request',
        sdk: foreignSdk,
        mode: 'permissive',
        override: false,
        transport: 'streamable-http',
        defaults: launch,
        expected: launchScope,
      },
      {
        name: 'STDIO launch precedes foreign request',
        sdk: foreignSdk,
        mode: 'permissive',
        override: true,
        transport: 'stdio',
        defaults: launch,
        expected: launchScope,
      },
      {
        name: 'default workspace retains only the explicit owner',
        sdk: {},
        mode: 'permissive',
        override: true,
        transport: 'streamable-http',
        defaults: { workspaceId: 'default', organizationId: 'org-launch' },
        expected: { organizationId: 'org-launch' },
      },
      {
        name: 'all default normalizes unfiltered',
        sdk: {},
        mode: 'permissive',
        override: true,
        transport: 'streamable-http',
        defaults: {},
        expected: undefined,
      },
    ] as const)(
      'forwards canonical policy: $name',
      async ({ sdk, mode, override, transport, defaults, expected }) => {
        jest.mocked(mockConfigManager.getConfig).mockReturnValue({
          ...mockConfigManager.getConfig(),
          identity: { mode, allowPerRequestOverride: override, launchDefaults: defaults },
        });
        jest.mocked(mockConfigManager.getTransportMode).mockReturnValue(transport);
        const claim = jest
          .spyOn(engine.getChainSessionStore(), 'claimHandoff')
          .mockResolvedValue({ status: 'unknown-token' });
        const pipeline = jest.spyOn(
          engine as unknown as { getPromptExecutionPipeline: () => unknown },
          'getPromptExecutionPipeline'
        );

        const result = await engine.executePromptCommand(
          { claim_token: 'hnd_scope' },
          { _sdkExtra: sdk }
        );

        expect(claim).toHaveBeenCalledWith('hnd_scope', expected);
        expect(result.isError).toBe(true);
        expect(result.content[0]!.text).toContain('Claim Refused');
        expect(pipeline).not.toHaveBeenCalled();
      }
    );

    test.each([undefined, null, 'not-sdk'])(
      'keeps absent/nonobject SDK %s on the legacy request dimension',
      async (sdk) => {
        jest.mocked(mockConfigManager.getConfig).mockReturnValue({
          ...mockConfigManager.getConfig(),
          identity: { mode: 'locked', allowPerRequestOverride: false, launchDefaults: launch },
        });
        const claim = jest
          .spyOn(engine.getChainSessionStore(), 'claimHandoff')
          .mockResolvedValue({ status: 'unknown-token' });
        await engine.executePromptCommand({ claim_token: 'hnd_legacy' }, { _sdkExtra: sdk });
        expect(claim).toHaveBeenCalledWith('hnd_legacy', undefined);
        expect(mockConfigManager.getTransportMode).not.toHaveBeenCalled();
      }
    );

    test('renders request continuity refusal before parsing or pipeline resume', async () => {
      jest.spyOn(engine.getChainSessionStore(), 'claimHandoff').mockResolvedValue({
        status: 'request-continuity-mismatch',
        runContinuityScopeId: undefined,
        requestContinuityScopeId: 'other',
      });
      const pipeline = jest.spyOn(
        engine as unknown as { getPromptExecutionPipeline: () => unknown },
        'getPromptExecutionPipeline'
      );
      const result = await engine.executePromptCommand(
        { claim_token: 'hnd_refused' },
        { _sdkExtra: foreignSdk }
      );
      expect(result.isError).toBe(true);
      expect(result.content[0]!.text).toContain('request continuity `other`');
      expect(result.content[0]!.text).toContain('run continuity `absent`');
      expect(result.content[0]!.text).toContain('token and run stay with their owner');
      expect(pipeline).not.toHaveBeenCalled();
    });
  });

  describe('conversation pause', () => {
    const RUN = 'pause-run';
    const CHAIN = 'chain-demo#1';
    const store = (): ChainSessionStore => engine.getChainSessionStore() as ChainSessionStore;
    const controlScope = () => store().getConversationControlScope('default');
    const hookScope = {
      organizationId: null,
      workspaceId: 'default',
      continuityScopeId: 'default',
    };
    /** The run as storage holds it, plus the live copy: both must stay put across a refusal. */
    const snapshot = () => ({
      durable: store().inspectConversationControl(RUN, controlScope()),
      held: structuredClone(store().getSession(RUN)),
    });
    function stubPipeline() {
      const execute = jest.fn(async (_request: McpToolRequest) => ({
        content: [{ type: 'text' as const, text: 'rendered' }],
        isError: false,
      }));
      const target = engine as unknown as { getPromptExecutionPipeline: () => unknown };
      jest.spyOn(target, 'getPromptExecutionPipeline').mockReturnValue({ execute });
      return execute;
    }
    const control = (gate_action: 'pause' | 'resume' | 'abort') =>
      engine.executePromptCommand({ chain_id: CHAIN, gate_action }, {});
    async function pausedRun() {
      await store().createSession(RUN, CHAIN, 2);
      const paused = await control('pause');
      expect(paused.isError).toBe(false);
      return paused.content[0]!.text;
    }

    test('pause persists, acknowledges the retained step with its token, and repeats idempotently', async () => {
      const text = await pausedRun();
      const first = store().inspectConversationControl(RUN, controlScope())?.session;
      const again = await control('pause');
      expect(text).toContain('Workflow Paused');
      expect(text).toContain('step 1 of 2');
      expect(text).toContain(`Recovery token: \`${store().getSession(RUN)?.handoffToken}\``);
      expect(first?.conversationPause).toMatchObject({ kind: 'conversation', nodeId: 'n1' });
      expect(again.content[0]!.text).toContain('Workflow Paused');
      expect(store().inspectConversationControl(RUN, controlScope())?.session).toEqual(first);
    });

    test.each([
      { name: 'chain_id resume', args: { chain_id: CHAIN, user_response: 'answer' } },
      { name: 'command resume', args: { command: CHAIN, user_response: 'answer' } },
      { name: 'bare continuation', args: { chain_id: CHAIN } },
      { name: 'bare command id', args: { command: CHAIN } },
      { name: 'report', args: { chain_id: CHAIN, user_response: 'HANDOFF RESULT: done' } },
      {
        name: 'verdict',
        args: { chain_id: CHAIN, gate_verdict: { overall: 'PASS' as const, rationale: 'ok' } },
      },
      { name: 'remainder', args: { chain_id: CHAIN, command: '--> >>write_summary' } },
      { name: 'retry', args: { chain_id: CHAIN, gate_action: 'retry' as const } },
      { name: 'restart', args: { command: CHAIN, force_restart: true } },
    ])('$name on a paused run is refused before any parse, script or capture', async ({ args }) => {
      await pausedRun();
      const execute = stubPipeline();
      const before = snapshot();
      const result = await engine.executePromptCommand(args, {});
      expect(result.isError).toBe(true);
      expect(result.content[0]!.text).toContain('paused for conversation at step 1 of 2');
      expect(result.content[0]!.text).toContain('gate_action:"resume"');
      expect(JSON.stringify(result)).not.toContain(store().getSession(RUN)!.handoffToken!);
      expect(result.structuredContent?.['conversation_control']).toMatchObject({
        refusal: { reason: 'conversation-paused' },
        run: { runId: RUN, chainId: CHAIN, scope: hookScope, currentNodeId: 'n1' },
      });
      if ('force_restart' in args) expect(result.content[0]!.text).toContain('force_restart');
      expect(execute).not.toHaveBeenCalled();
      expect(mockTextReferenceStore.storeChainStepResult).not.toHaveBeenCalled();
      expect(snapshot()).toEqual(before);
    });

    test('independent new work is not refused by another run being paused', async () => {
      await pausedRun();
      const execute = stubPipeline();
      await engine.executePromptCommand({ command: '>>other_prompt' }, {});
      expect(execute).toHaveBeenCalledTimes(1);
    });

    test.each([
      ['user_response', 'x'],
      ['gate_verdict', { overall: 'PASS', rationale: 'r' }],
      ['remainder', { mode: 'append', nodes: [] }],
      ['observations', []],
      ['command', '>>x'],
      ['workflow', { version: 1, nodes: [] }],
      ['force_restart', false],
      ['handoff', false],
      ['claim_token', 't'],
      ['inputs', {}],
      ['gates', []],
    ] as const)('in process, pause or resume with %s is refused unchanged', async (key, value) => {
      await store().createSession(RUN, CHAIN, 2);
      const pause = jest.spyOn(store(), 'pauseConversation');
      const resume = jest.spyOn(store(), 'resumeConversation');
      const execute = stubPipeline();
      for (const action of ['pause', 'resume'] as const) {
        const result = await engine.executePromptCommand(
          { chain_id: CHAIN, gate_action: action, [key]: value } as never,
          {}
        );
        expect(result.isError).toBe(true);
        expect(result.content[0]!.text).toContain(`Remove '${key}'`);
      }
      expect(pause).not.toHaveBeenCalled();
      expect(resume).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
    });

    test('a pause arriving while work persists is refused as retryable and pauses nothing', async () => {
      await store().createSession(RUN, CHAIN, 2);
      const inFlight = store().updateSessionState(RUN, 'n1', 'draft', { isPlaceholder: true });
      const result = await control('pause');
      await inFlight;
      expect(result.isError).toBe(true);
      expect(result.content[0]!.text).toContain('Retry the same call');
      expect(store().getSession(RUN)?.conversationPause).toBeUndefined();
    });

    test('a pause arriving while a request holds the run is busy; once it settles the pause lands', async () => {
      await store().createSession(RUN, CHAIN, 2);
      const capture = jest.spyOn(StepCaptureService.prototype, 'captureStep');
      const execute = stubPipeline();
      let duringRequest: Awaited<ReturnType<typeof control>> | undefined;
      execute.mockImplementationOnce(async () => {
        // The pipeline awaits before its stages act; the hold must outlive that first await.
        await new Promise((resolve) => setImmediate(resolve));
        duringRequest = await control('pause');
        return { content: [{ type: 'text' as const, text: 'rendered' }], isError: false };
      });
      const request = await engine.executePromptCommand(
        { chain_id: CHAIN, user_response: 'answer' },
        {}
      );
      expect(request.isError).toBe(false);
      expect(duringRequest?.isError).toBe(true);
      expect(duringRequest?.content[0]!.text).toContain('Retry the same call');
      expect(store().getSession(RUN)?.conversationPause).toBeUndefined();
      expect(capture).not.toHaveBeenCalled();
      expect(mockTextReferenceStore.storeChainStepResult).not.toHaveBeenCalled();
      expect(execute).toHaveBeenCalledTimes(1);
      expect((await control('pause')).isError).toBe(false);
    });

    test('a request whose pipeline throws releases its hold', async () => {
      await store().createSession(RUN, CHAIN, 2);
      stubPipeline().mockRejectedValueOnce(new Error('planted pipeline failure'));
      await expect(
        engine.executePromptCommand({ chain_id: CHAIN, user_response: 'answer' }, {})
      ).rejects.toThrow('planted pipeline failure');
      expect((await control('pause')).isError).toBe(false);
    });

    test('pause names a dormant run without promoting it, in memory or in storage', async () => {
      await store().createSession(RUN, CHAIN, 2);
      const held = (store() as unknown as { activeSessions: Map<string, { lifecycle?: string }> })
        .activeSessions;
      held.get(RUN)!.lifecycle = 'dormant';
      expect((await control('pause')).isError).toBe(false);
      const row = abortDatabase!.queryOne<{ state: string }>(
        'SELECT state FROM chain_runs WHERE session_id = ?',
        [RUN]
      );
      expect(held.get(RUN)?.lifecycle).toBe('dormant');
      expect(JSON.parse(row!.state).lifecycle).toBe('dormant');
    });

    test('resume clears only the pause and returns the owed action without moving the run', async () => {
      await store().createSession(RUN, CHAIN, 2);
      await store().mintHandoffToken(RUN);
      const before = store().inspectConversationControl(RUN, controlScope())?.session;
      await control('pause');
      const execute = stubPipeline();
      const result = await control('resume');
      expect(result.isError).toBe(false);
      expect(result.content[0]!.text).toContain('Workflow Resumed');
      expect(result.content[0]!.text).toContain('Nothing was captured, graded or advanced');
      expect(result.content[0]!.text).toContain(
        'step 1 (node `n1`) is not finished: it still needs its answer'
      );
      expect(JSON.stringify(result)).not.toContain(store().getSession(RUN)!.handoffToken!);
      expect(result.structuredContent?.['conversation_control']).toMatchObject({
        outcome: 'resumed',
        run: { runId: RUN, scope: hookScope, step: { current: 1, total: 2 }, pause: null },
      });
      expect(execute).not.toHaveBeenCalled();
      expect(store().inspectConversationControl(RUN, controlScope())?.session).toEqual(before);
    });

    test('with both holds, the first resume clears the conversation pause only', async () => {
      await store().createSession(RUN, CHAIN, 2);
      await store().setReview(RUN, {
        nodeId: 'n1',
        kind: 'gate',
        phase: 'awaiting-verdict',
        combinedPrompt: 'A blocking unknown stopped this plan.',
        gateIds: [UNKNOWN_INTERRUPT_GATE_ID],
        prompts: [],
        createdAt: 1,
        attemptCount: 0,
        maxAttempts: 1,
      });
      await control('pause');
      const execute = stubPipeline();
      const first = await control('resume');
      expect(first.content[0]!.text).toContain('blocking-unknown hold is still pending');
      expect(first.structuredContent?.['conversation_control'].run.obligations).toEqual([
        { kind: 'blocking-unknown', nodeId: 'n1', step: 1, review: expect.anything() },
      ]);
      expect(store().getSession(RUN)?.reviews?.['n1']?.gateIds).toEqual([
        UNKNOWN_INTERRUPT_GATE_ID,
      ]);
      expect(execute).not.toHaveBeenCalled();
      // F24: with no conversation pause left, `resume` keeps its blocking-unknown path.
      await control('resume');
      expect(execute).toHaveBeenCalledWith(expect.objectContaining({ gate_action: 'resume' }));
    });

    test('abort ends a paused run, after which ordinary terminal guards answer', async () => {
      await pausedRun();
      const token = store().getSession(RUN)!.handoffToken!;
      const abort = await control('abort');
      expect(abort.content[0]!.text).toContain('Chain Cancelled');
      expect(abort.structuredContent?.['run_control']).toMatchObject({ outcome: 'cancelled' });
      expect(token.length).toBeGreaterThan(0);
      expect(JSON.stringify(abort.structuredContent)).not.toContain(token);
      expect(store().getSession(RUN)?.runStatus).toBe('cancelled');
      const execute = stubPipeline();
      await engine.executePromptCommand({ chain_id: CHAIN, user_response: 'late' }, {});
      expect(execute).toHaveBeenCalledTimes(1);
    });

    test.each(
      (['pause', 'resume'] as const).flatMap((action) =>
        (['completed', 'failed', 'cancelled'] as const).map((status) => [action, status] as const)
      )
    )(
      '%s on a %s run is refused as a control, not answered as a finished run',
      async (action, status) => {
        await store().createSession(RUN, CHAIN, 2);
        expect(await store().transitionRunStatus(RUN, status)).toBe(true);
        const execute = stubPipeline();
        // Durable row as storage holds it, serialized: `snapshot()`'s clone defeats `toEqual` on a
        // terminal run, and `getSession` itself stamps `lastActivity` on the held copy.
        const frozen = () => {
          const { runStatus, conversationPause, handoffToken } = store().getSession(RUN)!;
          return JSON.stringify({
            durable: store().inspectConversationControl(RUN, controlScope()),
            held: { runStatus, conversationPause, handoffToken },
          });
        };
        const before = frozen();
        const result = await control(action);
        expect(result.isError).toBe(true);
        expect(result.content[0]!.text).toContain('Control Not Applied');
        expect(result.content[0]!.text).not.toContain('already complete');
        expect(result.structuredContent?.['conversation_control']).toMatchObject({
          outcome: 'refused',
          refusal: { reason: 'run-terminal', retryable: false },
          run: { runId: RUN },
        });
        expect(execute).not.toHaveBeenCalled();
        expect(frozen()).toBe(before);
        expect(store().getSession(RUN)).toMatchObject({ runStatus: status });
        expect(store().getSession(RUN)?.conversationPause).toBeUndefined();
      }
    );

    test.each(['pause', 'resume'] as const)(
      '%s of a chain id no run holds is refused as unknown-session, never answered by the pipeline',
      async (action) => {
        const execute = stubPipeline();
        const result = await control(action);
        expect(result.isError).toBe(true);
        expect(result.content[0]!.text).toContain('Control Not Applied');
        expect(result.content[0]!.text).not.toContain('already complete');
        expect(result.structuredContent?.['conversation_control']).toMatchObject({
          outcome: 'refused',
          refusal: { reason: 'unknown-session' },
        });
        expect(execute).not.toHaveBeenCalled();
      }
    );

    test('a bare resume with no chain id still reaches the pipeline', async () => {
      const execute = stubPipeline();
      const resume = jest.spyOn(store(), 'resumeConversation');
      await engine.executePromptCommand({ gate_action: 'resume' }, {});
      expect(execute).toHaveBeenCalledWith(expect.objectContaining({ gate_action: 'resume' }));
      expect(resume).not.toHaveBeenCalled();
    });

    test('resume of a live run that is not paused still reaches the pipeline', async () => {
      await store().createSession(RUN, CHAIN, 2);
      const execute = stubPipeline();
      const resume = jest.spyOn(store(), 'resumeConversation');
      await control('resume');
      expect(execute).toHaveBeenCalledWith(expect.objectContaining({ gate_action: 'resume' }));
      expect(resume).not.toHaveBeenCalled();
    });

    test('a claimed paused run stops at custody: nothing resumes, renders or advances', async () => {
      await pausedRun();
      const execute = stubPipeline();
      const advance = jest.spyOn(store(), 'advanceStep');
      const resume = jest.spyOn(store(), 'resumeConversation');
      const claimed = store().getSession(RUN)!;
      jest
        .spyOn(store(), 'claimHandoff')
        .mockResolvedValue({ status: 'claimed', session: claimed });
      const result = await engine.executePromptCommand({ claim_token: 'hnd_paused' }, {});
      expect(result.isError).toBe(false);
      expect(result.content[0]!.text).toContain('Paused Run Claimed');
      expect(result.content[0]!.text).toContain(`\`${claimed.handoffToken}\``);
      expect(execute).not.toHaveBeenCalled();
      expect(advance).not.toHaveBeenCalled();
      expect(resume).not.toHaveBeenCalled();
      expect(store().getSession(RUN)?.conversationPause).toBeDefined();
    });

    test('a paused mint that did not apply says so, not that the run is missing or ended', async () => {
      await pausedRun();
      jest.spyOn(store(), 'mintHandoffToken').mockResolvedValue(undefined);
      const result = await engine.executePromptCommand({ chain_id: CHAIN, handoff: true }, {});
      expect(result.isError).toBe(true);
      expect(result.content[0]!.text).toContain('is paused for conversation');
      expect(result.content[0]!.text).toContain('Retry the same call, or resume');
      expect(result.content[0]!.text).not.toContain('terminal state');
    });

    test('an admission refusal raised inside the pipeline reaches the client as a refusal', async () => {
      const execute = stubPipeline();
      execute.mockRejectedValue(new RunOperationRefusedError(RUN, 'control-in-progress'));
      const result = await engine.executePromptCommand({ command: '>>other_prompt' }, {});
      expect(result.isError).toBe(true);
      expect(result.content[0]!.text).toContain('retry once it settles');
    });

    test('direct capture refuses a paused run before any output or record write', async () => {
      await pausedRun();
      const append = jest.fn();
      const service = new StepCaptureService(store(), mockLogger, { append } as never);
      const session = store().getSession(RUN)!;
      const context = new PromptRequestContext({ chain_id: CHAIN }, mockLogger);
      context.state.gates.verdictDetection = {
        verdict: 'PASS',
        source: 'gate_verdict',
        nodeId: 'n1',
      };
      const before = snapshot();
      expect(() => service.ledgerSubmittedVerdict(context, RUN, session)).toThrow(
        RunOperationRefusedError
      );
      await expect(
        service.captureStep(context, RUN, session, {} as never, 1, {
          userResponse: 'answer',
          passClearedThisCall: false,
        })
      ).rejects.toThrow(RunOperationRefusedError);
      expect(append).not.toHaveBeenCalled();
      expect(mockTextReferenceStore.storeChainStepResult).not.toHaveBeenCalled();
      expect(snapshot()).toEqual(before);
    });
  });

  // Framework manager integration behavior (validation + executor) now covered by dedicated
  // FrameworkValidator/FrameworkResolutionStage tests and future pipeline coverage.
});
