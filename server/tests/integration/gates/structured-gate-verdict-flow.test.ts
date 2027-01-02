// @lifecycle test - Registered STDIO/HTTP custody of ordinary verdicts and staged report carriers.
import { spawn, type ChildProcess } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterAll, afterEach, beforeAll, describe, expect, test } from '@jest/globals';

import { buildServerEnv, createHermeticRoots } from '../../../scripts/lib/hermetic-server-env.js';
import { hashBytes } from '../../../src/shared/utils/hash.js';
import { deriveWorkspaceId } from '../../../src/shared/utils/project-scope.js';
import {
  getAvailablePort,
  killServer,
  ModernMcpClient,
  PROJECT_ROOT,
  startServerWithHttp,
  waitForHealth,
} from '../../e2e/helpers/http-mcp-client.js';

import { buildServerEnv as buildFreshServerEnv } from '../../e2e/helpers/child-env.js';

import type { ConversationControlPacket } from '../../../src/engine/execution/formatting/conversation-control-response.js';
import type { GateReview, GateVerdictSummary } from '../../../src/shared/types/chain-execution.js';
import type { SemanticEvaluationReport } from '../../../src/shared/types/gate-evaluation.js';

const SERVER_ROOT = path.join(PROJECT_ROOT, 'server');
const GATE = 'registered-custody-check';
const OUTPUT = 'A😀e\u0301 Z';
/** The client-visible refusal a string `gate_verdict` reads, on either transport. */
const STRING_VERDICT_REFUSAL = 'gate_verdict takes the structured object, not a string';

interface ContextObservation {
  chainId: string | null;
  supplied: boolean;
  userResponse?: string;
}

/** Test-only child preload: observe the real context and always run the original stage. */
function contextObserverOptions(tracePath: string): string {
  const bootstrap = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
  const stage = pathToFileURL(
    path.join(SERVER_ROOT, 'src/engine/execution/pipeline/stages/01-request-normalization-stage.ts')
  ).href;
  const source = `
    await import(${JSON.stringify(bootstrap)});
    const { appendFileSync } = await import('node:fs');
    const { RequestNormalizationStage } = await import(${JSON.stringify(stage)});
    const original = RequestNormalizationStage.prototype.execute;
    RequestNormalizationStage.prototype.execute = async function(context) {
      const request = context.mcpRequest;
      appendFileSync(${JSON.stringify(tracePath)}, JSON.stringify({
        chainId: request.chain_id ?? null,
        supplied: Object.prototype.hasOwnProperty.call(request, 'user_response'),
        userResponse: request.user_response
      }) + String.fromCharCode(10));
      return await original.call(this, context);
    };
  `;
  return `--import=data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
}

function observedContexts(tracePath: string, chainId: string): ContextObservation[] {
  if (!existsSync(tracePath)) return [];
  return readFileSync(tracePath, 'utf8')
    .trim()
    .split(String.fromCharCode(10))
    .filter(Boolean)
    .map((line) => JSON.parse(line) as ContextObservation)
    .filter((entry) => entry.chainId === chainId);
}

interface ToolReply {
  text: string;
  isError: boolean;
  structured?: Record<string, unknown>;
}
class RpcRefusal extends Error {
  constructor(
    readonly code: number,
    message: string
  ) {
    super(message);
  }
}
/** The chain id a start reply names; throws on a reply that started no run. */
function chainIdOf(reply: ToolReply): string {
  const chainId = /chain_id="(chain-[A-Za-z0-9_#-]+)"/.exec(reply.text)?.[1];
  if (chainId === undefined) throw new Error(`No registered chain id: ${reply.text}`);
  return chainId;
}
function toolReply(value: unknown): ToolReply {
  if (typeof value !== 'object' || value === null) throw new Error('No MCP tool result');
  const result = value as {
    content?: Array<{ text?: string }>;
    isError?: boolean;
    structuredContent?: Record<string, unknown>;
  };
  return {
    text: (result.content ?? []).map((part) => part.text ?? '').join('\n'),
    isError: result.isError === true,
    ...(result.structuredContent === undefined ? {} : { structured: result.structuredContent }),
  };
}
/** Signal 0 probes a pid without touching it; ESRCH means it exited and was reaped. */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Real newline-delimited JSON-RPC, including the initialize/initialized exchange. */
class SourceStdioClient {
  private readonly proc: ChildProcess;
  private nextId = 1;
  private buffered = '';
  private stderr = '';
  private readonly pending = new Map<
    number,
    {
      resolve: (value: unknown) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  constructor(env: NodeJS.ProcessEnv, built = false) {
    this.proc = spawn(
      process.execPath,
      built
        ? [path.join(SERVER_ROOT, 'dist/index.js'), '--transport=stdio', '--quiet']
        : [
            '--import',
            'tsx',
            path.join(SERVER_ROOT, 'src/index.ts'),
            `--server-root=${SERVER_ROOT}`,
            '--transport=stdio',
            '--quiet',
          ],
      { cwd: SERVER_ROOT, env, stdio: ['pipe', 'pipe', 'pipe'] }
    );
    this.proc.stderr?.on('data', (chunk: Buffer) => {
      this.stderr = (this.stderr + chunk.toString()).slice(-4000);
    });
    this.proc.stdout?.on('data', (chunk: Buffer) => {
      this.buffered += chunk.toString();
      let boundary: number;
      while ((boundary = this.buffered.indexOf('\n')) >= 0) {
        const line = this.buffered.slice(0, boundary);
        this.buffered = this.buffered.slice(boundary + 1);
        let message: { id?: number; result?: unknown; error?: { code: number; message: string } };
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (message.id === undefined) continue;
        const waiter = this.pending.get(message.id);
        if (waiter === undefined) continue;
        this.pending.delete(message.id);
        clearTimeout(waiter.timer);
        if (message.error !== undefined)
          waiter.reject(new RpcRefusal(message.error.code, message.error.message));
        else waiter.resolve(message.result);
      }
    });
    this.proc.on('error', (error) => this.rejectPending(error));
    this.proc.on('exit', () =>
      this.rejectPending(new Error(`Source STDIO exited: ${this.stderr}`))
    );
  }
  private rejectPending(error: Error): void {
    for (const waiter of this.pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.pending.clear();
  }
  request(method: string, params: Record<string, unknown>): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`STDIO ${method} timed out: ${this.stderr}`));
      }, 30000);
      this.pending.set(id, { resolve, reject, timer });
      this.proc.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }
  async initialize(): Promise<void> {
    await this.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'registered-custody-stdio', version: '1' },
    });
    this.proc.stdin?.write(
      `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`
    );
  }
  get pid(): number {
    if (this.proc.pid === undefined) throw new Error('No spawned server PID');
    return this.proc.pid;
  }
  close(): Promise<void> {
    return killServer(this.proc);
  }
}

/** Private sender falsifier: drop the actual report before registered transport decoding. */
function wireArguments(args: Record<string, unknown>): Record<string, unknown> {
  if (process.env['SEMANTIC_WIRE_DROP_REPORT'] !== '1') return args;
  const copy = structuredClone(args);
  const verdict = copy['gate_verdict'];
  if (
    typeof verdict === 'object' &&
    verdict !== null &&
    'per_gate' in verdict &&
    Array.isArray(verdict.per_gate)
  ) {
    verdict.per_gate = verdict.per_gate.map(({ evaluation: _evaluation, ...entry }) => entry);
  }
  return copy;
}

/** Only read actual server-issued reviews; cold SQLite reads never construct server authority. */
function issuedState(
  runtimeRoot: string,
  chainId: string
): { currentNode: string | null; status: string; reviews: Record<string, GateReview> } {
  const db = new DatabaseSync(path.join(runtimeRoot, 'runtime-state/state.db'), { readOnly: true });
  try {
    const row = db
      .prepare('SELECT current_node_id, run_status, state FROM chain_runs WHERE chain_id = ?')
      .get(chainId) as { current_node_id: string | null; run_status: string; state: string };
    return {
      currentNode: row.current_node_id,
      status: row.run_status,
      reviews: (JSON.parse(row.state) as { reviews?: Record<string, GateReview> }).reviews ?? {},
    };
  } finally {
    db.close();
  }
}
function issuedReport(review: GateReview, passed = true): SemanticEvaluationReport {
  const issued = review.semanticContext;
  if (issued?.target === undefined) throw new Error('No server captured target');
  return {
    binding: {
      gate_id: GATE,
      node_id: issued.nodeId,
      attempt_id: issued.attemptId,
      definition_digest: issued.definitions[GATE]!.definitionDigest,
      target_digest: issued.target.digest,
    },
    observations: [
      {
        criterion_id: 'preserves-contract',
        state: passed ? 'met' : 'unmet',
        value: passed,
        evidence: [
          {
            target_digest: issued.target.digest,
            start: 0,
            end: issued.target.content.length,
            quote: issued.target.content,
          },
        ],
        rationale: 'Synthetic contract observation, not model accuracy.',
      },
    ],
  };
}
function submitted(report?: SemanticEvaluationReport) {
  return {
    overall: 'PASS',
    rationale: 'Client claim',
    per_gate: [
      {
        index: 1,
        passed: true,
        rationale: 'Client entry claim',
        ...(report === undefined ? {} : { evaluation: report }),
      },
    ],
  };
}

/** Hold immutable source/resource bytes through every spawned source or built host in this suite. */
function sourceTreeSnapshot(): Record<string, string> {
  const files: Record<string, string> = {};
  const visit = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(file);
      else files[path.relative(SERVER_ROOT, file)] = hashBytes(readFileSync(file));
    }
  };
  for (const directory of ['src', 'resources']) visit(path.join(SERVER_ROOT, directory));
  return files;
}
let sourceBefore: Record<string, string>;
beforeAll(() => {
  sourceBefore = sourceTreeSnapshot();
});
afterAll(() => {
  expect(sourceTreeSnapshot()).toEqual(sourceBefore);
});

type Call = (name: string, args: Record<string, unknown>) => Promise<ToolReply>;
/** A launch with no `--workspace-id` and no `CLAUDE_PROJECT_DIR`: the scope derives from cwd. */
const CWD_SCOPE = 'derived-from-cwd';
interface Host {
  call: Call;
  close: () => Promise<void>;
  pid: number;
  /** This fixture's earlier server pids still alive when this one was spawned. */
  liveAtLaunch: number[];
}
describe.each(['stdio', 'http'] as const)(
  'registered %s: separate source custody and built semantic acceptance',
  (transport) => {
    const cleanup: Array<() => void | Promise<void>> = [];
    const launched: number[] = [];
    afterEach(async () => {
      for (const dispose of cleanup.splice(0).reverse()) await dispose();
    });
    afterAll(() => {
      expect(launched.filter(isAlive)).toEqual([]);
    });

    async function fixture(
      options: {
        built?: boolean;
        tool?: boolean;
        mode?: 'blocking' | 'advisory';
        detached?: boolean;
        disabled?: boolean;
        /** Start the built workflow node without its gate (a call that requests no gate). */
        ungated?: boolean;
        /** Launch workspace: a `launchDefaults.workspaceId` config, or {@link CWD_SCOPE}. */
        scope?: string;
      } = {}
    ): Promise<{
      call: Call;
      chainId: string;
      started: ToolReply;
      runtimeRoot: string;
      contextTrace: string;
      rollingHandoff: (token: string) => Promise<{ oldPid: number; newPid: number }>;
      /** Stop the owner, then spawn its replacement on the same roots; `live` keeps the old one. */
      replace: (options?: { live?: boolean; scope?: string }) => Promise<{
        oldPid: number;
        newPid: number;
        liveAtLaunch: number[];
        stopOld: () => Promise<void>;
      }>;
      pids: number[];
    }> {
      const roots = createHermeticRoots(`registered-custody-${transport}`);
      const workspace = path.join(roots.root, 'workspace');
      mkdirSync(workspace);
      cleanup.push(roots.cleanup);
      const contextTrace = path.join(roots.root, 'context-custody.jsonl');
      const overrides = {
        ...roots.env,
        MCP_WORKSPACE: workspace,
        ...(options.built === true ? {} : { NODE_OPTIONS: contextObserverOptions(contextTrace) }),
        MCP_SHELL_VERIFY_ALLOWLIST: `${process.execPath} *`,
      };
      if (options.disabled === true) {
        const config = path.join(roots.root, 'disabled.json');
        writeFileSync(config, JSON.stringify({ version: 5, gates: { enabled: false } }));
        Object.assign(overrides, { MCP_CONFIG_PATH: config });
      }
      const scopeEnv = (scope: string | undefined): Record<string, string> => {
        if (scope === undefined) return {};
        if (scope === CWD_SCOPE) return { CLAUDE_PROJECT_DIR: '' };
        const config = path.join(roots.root, `scope-${scope}.json`);
        writeFileSync(
          config,
          JSON.stringify({ version: 5, identity: { launchDefaults: { workspaceId: scope } } })
        );
        return { CLAUDE_PROJECT_DIR: '', MCP_CONFIG_PATH: config };
      };
      Object.assign(overrides, scopeEnv(options.scope));
      const pids: number[] = [];
      async function connect(launchEnv = overrides): Promise<Host> {
        const liveAtLaunch = pids.filter(isAlive);
        const host = await spawnHost(launchEnv);
        pids.push(host.pid);
        launched.push(host.pid);
        return { ...host, liveAtLaunch };
      }
      async function spawnHost(
        launchEnv: Record<string, string>
      ): Promise<{ call: Call; close: () => Promise<void>; pid: number }> {
        let call: Call;
        if (transport === 'stdio') {
          const env =
            options.built === true ? buildFreshServerEnv(launchEnv) : buildServerEnv(launchEnv);
          const client = new SourceStdioClient(env, options.built === true);
          cleanup.push(() => client.close());
          await client.initialize();
          call = async (name, args) => {
            try {
              return toolReply(await client.request('tools/call', { name, arguments: args }));
            } catch (error) {
              if (error instanceof RpcRefusal)
                return { text: `RPC ${error.code}: ${error.message}`, isError: true };
              throw error;
            }
          };
          return { call, close: () => client.close(), pid: client.pid };
        } else {
          const port = await getAvailablePort();
          const baseUrl = `http://127.0.0.1:${port}`;
          const proc = startServerWithHttp(port, {
            source: options.built !== true,
            env: launchEnv,
          });
          cleanup.push(() => killServer(proc));
          await waitForHealth(baseUrl, { timeout: 30000 });
          const client = new ModernMcpClient(baseUrl, 'registered-custody-http');
          let id = 1;
          call = async (name, args) =>
            toolReply(
              await client.request('tools/call', { name, arguments: args }, id++, {
                toolName: name,
              })
            );
          if (proc.pid === undefined) throw new Error('No spawned HTTP PID');
          return { call, close: () => killServer(proc), pid: proc.pid };
        }
      }
      let host = await connect();
      const call: Call = (name, args) =>
        host.call(name, options.built === true ? wireArguments(args) : args);
      expect(
        (await call('system_control', { action: 'framework', operation: 'disable' })).isError
      ).toBe(false);
      const gate = await call('resource_manager', {
        resource_type: 'gate',
        action: 'create',
        id: GATE,
        name: GATE,
        description:
          options.built === true
            ? 'Actual required semantic review'
            : 'Ordinary failing tool check used only as a report carrier',
        guidance: 'Review the captured output.',
        enforcement_mode: options.mode ?? 'blocking',
        retry_config: { max_attempts: 6 },
        ...(options.built === true
          ? {
              calibration_suite_id: '../opaque-public-association',
              evaluation: { mode: 'self', strict: true },
            }
          : {}),
        pass_criteria:
          options.built === true
            ? [
                {
                  type: 'semantic_evaluation',
                  id: 'preserves-contract',
                  target: { kind: 'step_output' },
                  question: 'Does the output preserve the contract?',
                  evidence_requirements: { min_items: 1 },
                  result: { kind: 'boolean' },
                  acceptance: { kind: 'equals', value: true },
                },
                ...(options.tool === true
                  ? [
                      {
                        type: 'shell_verify',
                        shell_command: [process.execPath, '-e', 'process.exit(0)'],
                      },
                    ]
                  : []),
              ]
            : [
                {
                  type: 'shell_verify',
                  shell_command: [process.execPath, '-e', 'process.exit(1)'],
                },
              ],
      });
      expect(gate.isError).toBe(false);
      const prompt = await call('resource_manager', {
        resource_type: 'prompt',
        action: 'create',
        id: 'registered_custody',
        name: 'Registered custody',
        category: 'general',
        description: 'Hermetic ordinary review',
        user_message_template: 'REGISTERED-CUSTODY-OUTPUT',
        gate_configuration: { exclude: ['content-structure'], framework_gates: false },
      });
      expect(prompt.isError).toBe(false);
      const started = await call(
        'prompt_engine',
        options.detached === true
          ? {
              workflow: {
                version: 1,
                nodes: [
                  {
                    id: 'reviewed-worker',
                    promptId: 'registered_custody',
                    delegated: true,
                    await: 'run',
                    inlineGateIds: [GATE],
                  },
                  { id: 'current-parent', promptId: 'registered_custody' },
                ],
              },
            }
          : options.built === true
            ? {
                workflow: {
                  version: 1,
                  nodes: [
                    {
                      id: 'reviewed-node',
                      promptId: 'registered_custody',
                      ...(options.ungated === true ? {} : { inlineGateIds: [GATE] }),
                    },
                  ],
                },
              }
            : { command: '>>registered_custody', gates: [GATE] }
      );
      expect(started.isError).toBe(false);
      const chainId = chainIdOf(started);
      if (process.env['SEMANTIC_WIRE_TRACE'] !== undefined)
        appendFileSync(
          process.env['SEMANTIC_WIRE_TRACE'],
          JSON.stringify({ transport, built: options.built === true, root: roots.root, chainId }) +
            '\n'
        );
      return {
        call,
        chainId,
        started,
        runtimeRoot: roots.runtimeRoot,
        contextTrace,
        rollingHandoff: async (token) => {
          const oldPid = host.pid;
          const fresh = await connect(); // Startup must see a live owner; dead-owner runs are pruned.
          expect(fresh.pid).not.toBe(oldPid);
          await host.close();
          host = fresh;
          expect(
            (await call('system_control', { action: 'framework', operation: 'disable' })).isError
          ).toBe(false);
          expect((await call('prompt_engine', { claim_token: token })).isError).toBe(false);
          return { oldPid, newPid: host.pid };
        },
        replace: async ({ live = false, scope } = {}) => {
          const old = host;
          if (!live) await old.close();
          host = await connect(
            scope === undefined ? overrides : { ...overrides, ...scopeEnv(scope) }
          );
          expect(
            (await call('system_control', { action: 'framework', operation: 'disable' })).isError
          ).toBe(false);
          return {
            oldPid: old.pid,
            newPid: host.pid,
            liveAtLaunch: host.liveAtLaunch,
            stopOld: () => old.close(),
          };
        },
        pids,
      };
    }
    function captured(runtimeRoot: string, chainId: string): GateVerdictSummary[] {
      const db = new DatabaseSync(path.join(runtimeRoot, 'runtime-state/state.db'), {
        readOnly: true,
      });
      try {
        const rows = db
          .prepare(
            'SELECT gate_verdicts_json FROM execution_records WHERE chain_id = ? ORDER BY execution_id'
          )
          .all(chainId) as unknown as Array<{ gate_verdicts_json: string }>;
        return rows.flatMap((row) => JSON.parse(row.gate_verdicts_json) as GateVerdictSummary[]);
      } finally {
        db.close();
      }
    }

    function answeredNodes(
      runtimeRoot: string,
      chainId: string
    ): { nodes: number; answered: number } {
      const db = new DatabaseSync(path.join(runtimeRoot, 'runtime-state/state.db'), {
        readOnly: true,
      });
      try {
        return db
          .prepare(
            'SELECT COUNT(*) AS nodes, COUNT(n.responded_at) AS answered FROM chain_run_nodes n JOIN chain_runs r ON r.session_id = n.session_id WHERE r.chain_id = ?'
          )
          .get(chainId) as unknown as { nodes: number; answered: number };
      } finally {
        db.close();
      }
    }

    test('built server pins survive persisted retry, refuse stale/body changes, then accept a fresh report', async () => {
      const { call, chainId, runtimeRoot } = await fixture({ built: true });
      const resume = (args: Record<string, unknown>) =>
        call('prompt_engine', { chain_id: chainId, ...args });
      const unbound = Object.values(issuedState(runtimeRoot, chainId).reviews)[0]!;
      expect(unbound.semanticContext?.target).toBeUndefined();
      expect((await resume({ gate_verdict: submitted() })).isError).toBe(true);
      expect(issuedState(runtimeRoot, chainId).reviews[unbound.nodeId]).toEqual(unbound);
      expect(captured(runtimeRoot, chainId)).toEqual([]);
      expect((await resume({ user_response: OUTPUT })).isError).toBe(false);
      const reviewA = Object.values(issuedState(runtimeRoot, chainId).reviews)[0]!;
      expect(reviewA.semanticContext?.target?.content).toBe(OUTPUT);
      expect(reviewA.semanticContext?.target?.digest).toBe(hashBytes(OUTPUT));
      expect(reviewA.semanticContext?.nodeId).toBe(reviewA.nodeId);
      const reportA = issuedReport(reviewA);
      expect(reviewA.semanticContext?.definitions[GATE]?.definition).not.toHaveProperty(
        'sourceRoot'
      );
      expect(reviewA.semanticContext?.definitions[GATE]?.definition['calibration_suite_id']).toBe(
        '../opaque-public-association'
      );
      // R11.2: an entry without its report is refused — no attempt, capture kept, nothing recorded.
      expect((await resume({ gate_verdict: submitted() })).isError).toBe(true);
      expect(issuedState(runtimeRoot, chainId).reviews[reviewA.nodeId]).toEqual(reviewA);
      expect(captured(runtimeRoot, chainId)).toEqual([]);
      expect(
        (await resume({ gate_verdict: submitted(issuedReport(reviewA, false)) })).isError
      ).toBe(false);
      const renewed = issuedState(runtimeRoot, chainId).reviews[reviewA.nodeId]!;
      expect(renewed.attemptCount).toBe(1);
      expect(renewed.semanticContext?.attemptId).not.toBe(reportA.binding.attempt_id);
      expect(renewed.semanticContext?.target).toBeUndefined();
      expect(captured(runtimeRoot, chainId).at(-1)).toMatchObject({
        verdict: 'FAIL',
        disposition: 'held',
        reportedVerdict: 'PASS',
      });
      expect((await resume({ user_response: 'Replacement B' })).isError).toBe(false);
      const reviewB = issuedState(runtimeRoot, chainId).reviews[reviewA.nodeId]!;
      expect(reviewB.semanticContext?.target?.content).toBe('Replacement B');
      expect(reviewB.semanticContext?.definitions).toEqual(reviewA.semanticContext?.definitions);
      const before = captured(runtimeRoot, chainId);
      expect((await resume({ gate_verdict: submitted(reportA) })).isError).toBe(true);
      expect(issuedState(runtimeRoot, chainId).reviews[reviewA.nodeId]).toEqual(reviewB);
      expect(captured(runtimeRoot, chainId)).toEqual(before);
      const reportB = issuedReport(reviewB);
      for (const body of ['Different C', ' \t\n ', 'HANDOFF RESULT\nnode: reviewed-node']) {
        for (const overall of ['PASS', 'FAIL']) {
          expect(
            (
              await resume({
                user_response: body,
                gate_verdict: { ...submitted(reportB), overall },
              })
            ).isError
          ).toBe(true);
          expect(issuedState(runtimeRoot, chainId).reviews[reviewA.nodeId]).toEqual(reviewB);
          expect(captured(runtimeRoot, chainId)).toEqual(before);
        }
      }
      const failed = issuedReport(reviewB, false);
      const failReply = await resume({ gate_verdict: submitted(failed) });
      expect(failReply.isError).toBe(false);
      const afterFail = issuedState(runtimeRoot, chainId).reviews[reviewA.nodeId]!;
      expect(afterFail.attemptCount).toBe(2);
      expect(afterFail.phase).toBe('exhausted');
      expect(afterFail.semanticContext).toEqual(reviewB.semanticContext);
      expect((await resume({ gate_action: 'retry' })).isError).toBe(false);
      const retried = issuedState(runtimeRoot, chainId).reviews[reviewA.nodeId]!;
      expect(retried.semanticContext?.attemptId).not.toBe(reportB.binding.attempt_id);
      expect(retried.semanticContext?.target).toBeUndefined();
      expect(captured(runtimeRoot, chainId).at(-1)).toMatchObject({
        verdict: 'FAIL',
        semanticResult: { passed: false },
        evaluation: failed,
        disposition: 'held',
      });
      expect((await resume({ user_response: 'Fresh C' })).isError).toBe(false);
      const finalReview = issuedState(runtimeRoot, chainId).reviews[reviewA.nodeId]!;
      const valid = issuedReport(finalReview);
      expect((await resume({ gate_verdict: submitted(valid) })).isError).toBe(false);
      expect(issuedState(runtimeRoot, chainId).reviews[reviewA.nodeId]).toBeUndefined();
      expect(issuedState(runtimeRoot, chainId).status).toBe('completed');
      expect(captured(runtimeRoot, chainId).at(-1)).toMatchObject({
        verdict: 'PASS',
        semanticResult: { valid: true, passed: true },
        evaluation: valid,
        reviewBinding: valid.binding,
        requestedEvaluation: { mode: 'self', strict: true },
      });
      expect(captured(runtimeRoot, chainId).at(-1)?.evaluation).not.toHaveProperty('reviewer');
    }, 90000);

    test('built rolling cold hydration retains frozen authority after private catalog changes', async () => {
      const { call, chainId, runtimeRoot, rollingHandoff } = await fixture({ built: true });
      await call('prompt_engine', { chain_id: chainId, user_response: OUTPUT });
      const before = Object.values(issuedState(runtimeRoot, chainId).reviews)[0]!;
      const report = issuedReport(before);
      const criteria = before.semanticContext!.definitions[GATE]!.definition['pass_criteria'];
      if (!Array.isArray(criteria)) throw new Error('No actual frozen criteria');
      expect(
        (
          await call('resource_manager', {
            resource_type: 'gate',
            action: 'update',
            id: GATE,
            pass_criteria: criteria.map((criterion) => ({
              ...criterion,
              acceptance: { kind: 'equals', value: false },
            })),
          })
        ).isError
      ).toBe(false);
      expect(
        (await call('resource_manager', { resource_type: 'gate', action: 'inspect', id: GATE }))
          .text
      ).toContain('"value": false');
      const minted = await call('prompt_engine', { chain_id: chainId, handoff: true });
      const token = /Token: `(hnd_[^`]+)`/.exec(minted.text)?.[1];
      if (token === undefined) throw new Error('No server handoff token');
      const pids = await rollingHandoff(token);
      const hydrated = issuedState(runtimeRoot, chainId).reviews[before.nodeId]!;
      expect(hydrated.semanticContext).toEqual(before.semanticContext);
      const db = new DatabaseSync(path.join(runtimeRoot, 'runtime-state/state.db'), {
        readOnly: true,
      });
      try {
        expect(
          db.prepare('SELECT run_owner_pid FROM chain_runs WHERE chain_id = ?').get(chainId)
        ).toEqual({ run_owner_pid: String(pids.newPid) });
      } finally {
        db.close();
      }
      if (process.env['SEMANTIC_WIRE_TRACE'] !== undefined)
        appendFileSync(
          process.env['SEMANTIC_WIRE_TRACE'],
          JSON.stringify({
            transport,
            diagnostic: 'rolling-cold-hydration',
            ...pids,
            before: before.semanticContext,
            after: hydrated.semanticContext,
          }) + '\n'
        );
      expect(
        (await call('resource_manager', { resource_type: 'gate', action: 'inspect', id: GATE }))
          .text
      ).toContain('"value": false');
      expect(
        (await call('prompt_engine', { chain_id: chainId, gate_verdict: submitted(report) }))
          .isError
      ).toBe(false);
      expect(captured(runtimeRoot, chainId).at(-1)).toMatchObject({
        verdict: 'PASS',
        evaluation: report,
        reviewBinding: report.binding,
      });
      expect(issuedState(runtimeRoot, chainId).reviews[before.nodeId]).toBeUndefined();
    }, 90000);

    test('built identical canonical body FAIL renews without old-body recapture', async () => {
      const { call, chainId, runtimeRoot } = await fixture({ built: true });
      await call('prompt_engine', { chain_id: chainId, user_response: OUTPUT });
      const review = Object.values(issuedState(runtimeRoot, chainId).reviews)[0]!;
      const failed = issuedReport(review, false);
      const reply = await call('prompt_engine', {
        chain_id: chainId,
        user_response: `  ${OUTPUT}\n`,
        gate_verdict: submitted(failed),
      });
      expect(reply.isError).toBe(false);
      const renewed = issuedState(runtimeRoot, chainId).reviews[review.nodeId]!;
      if (process.env['SEMANTIC_WIRE_TRACE'] !== undefined)
        appendFileSync(
          process.env['SEMANTIC_WIRE_TRACE'],
          JSON.stringify({
            transport,
            diagnostic: 'same-body-fail',
            before: review,
            after: renewed,
            reply,
            ledger: captured(runtimeRoot, chainId),
          }) + '\n'
        );
      expect(renewed.phase).toBe('awaiting-verdict');
      expect(renewed.attemptCount).toBe(1);
      expect(renewed.semanticContext?.attemptId).not.toBe(failed.binding.attempt_id);
      expect(renewed.semanticContext?.target).toBeUndefined();
      expect(captured(runtimeRoot, chainId).at(-1)).toMatchObject({
        verdict: 'FAIL',
        evaluation: failed,
        semanticResult: { valid: true, passed: false },
      });
    }, 90000);

    test('built equivalent surrounding whitespace preserves canonical report acceptance', async () => {
      const { call, chainId, runtimeRoot } = await fixture({ built: true });
      await call('prompt_engine', { chain_id: chainId, user_response: OUTPUT });
      const review = Object.values(issuedState(runtimeRoot, chainId).reviews)[0]!;
      const report = issuedReport(review);
      const reply = await call('prompt_engine', {
        chain_id: chainId,
        user_response: `  ${OUTPUT}\n`,
        gate_verdict: submitted(report),
      });
      expect(reply.isError).toBe(false);
      expect(captured(runtimeRoot, chainId).at(-1)).toMatchObject({
        verdict: 'PASS',
        evaluation: report,
        reviewBinding: report.binding,
      });
      expect(issuedState(runtimeRoot, chainId).reviews[review.nodeId]).toBeUndefined();
    }, 90000);

    test('built mixed tool success cannot substitute semantic evidence', async () => {
      const { call, chainId, runtimeRoot } = await fixture({ built: true, tool: true });
      expect(
        (await call('prompt_engine', { chain_id: chainId, user_response: OUTPUT })).isError
      ).toBe(false);
      const review = Object.values(issuedState(runtimeRoot, chainId).reviews)[0]!;
      expect(review.checkResults?.some((check) => check.passed)).toBe(true);
      // No report: refused without charge, even beside a passing tool check (R11.2).
      expect(
        (await call('prompt_engine', { chain_id: chainId, gate_verdict: submitted() })).isError
      ).toBe(true);
      expect(issuedState(runtimeRoot, chainId).reviews[review.nodeId]).toEqual(review);
      expect(captured(runtimeRoot, chainId)).toEqual([]);
      const failed = issuedReport(review, false);
      expect(
        (await call('prompt_engine', { chain_id: chainId, gate_verdict: submitted(failed) }))
          .isError
      ).toBe(false);
      const renewed = issuedState(runtimeRoot, chainId).reviews[review.nodeId]!;
      expect(renewed.attemptCount).toBe(1);
      expect(captured(runtimeRoot, chainId).at(-1)).toMatchObject({
        verdict: 'FAIL',
        toolChecks: [expect.objectContaining({ passed: true })],
      });
    }, 90000);

    // R11.2 class closure: a reply about a semantic review never teaches the string a semantic
    // review refuses. Every real render path is driven — the start render (capture-first review,
    // its CTA and footer), the captured review render, both refusals, and the renewed review.
    test('built semantic replies never advertise a string verdict; a string or report-less verdict is refused without charge', async () => {
      const { call, chainId, started, runtimeRoot } = await fixture({ built: true });
      const resume = (args: Record<string, unknown>) =>
        call('prompt_engine', { chain_id: chainId, ...args });
      const replies: Array<[string, ToolReply]> = [['start', started]];
      const preCapture = await resume({ user_response: OUTPUT, gate_verdict: submitted() });
      replies.push(['pre-capture refusal', preCapture]);
      expect(preCapture.isError).toBe(true);
      expect(preCapture.text).toContain('Send user_response alone (no gate_verdict)');
      replies.push(['captured review', await resume({ user_response: OUTPUT })]);
      const held = Object.values(issuedState(runtimeRoot, chainId).reviews)[0]!;
      expect(held.semanticContext?.target?.content).toBe(OUTPUT);
      // A string verdict is refused at the boundary with the object form, before the review is
      // read: nothing is recorded and no attempt is spent.
      const stringRefused = await resume({
        gate_verdict: 'GATE_REVIEW: PASS - The contract holds',
      });
      expect(stringRefused.isError).toBe(true);
      expect(stringRefused.text).toContain(STRING_VERDICT_REFUSAL);
      expect(stringRefused.text).toContain('"overall"');
      expect(issuedState(runtimeRoot, chainId).reviews[held.nodeId]).toEqual(held);
      expect(captured(runtimeRoot, chainId)).toEqual([]);
      for (const [label, verdict] of [['report-less refusal', submitted()]] as const) {
        const refused = await resume({ gate_verdict: verdict });
        replies.push([label, refused]);
        expect(refused.isError).toBe(true);
        expect(refused.text).toContain(
          `Semantic gate '${GATE}' needs gate_verdict.per_gate[1].evaluation`
        );
        expect(refused.text).toContain('No attempt was used. Resubmit:');
        expect(refused.text).toContain(held.semanticContext!.attemptId);
        expect(refused.text).not.toContain('Invalid input');
        expect(issuedState(runtimeRoot, chainId).reviews[held.nodeId]).toEqual(held);
        expect(captured(runtimeRoot, chainId)).toEqual([]);
      }
      const failed = await resume({ gate_verdict: submitted(issuedReport(held, false)) });
      replies.push(['renewed review', failed]);
      expect(failed.isError).toBe(false);
      expect(issuedState(runtimeRoot, chainId).reviews[held.nodeId]?.attemptCount).toBe(1);
      // R11.16: the same gate on a LATER node (`inlineGateIds`). The call answering the plain node
      // advances into the gated one and renders it, so its review must already be open there.
      const nodeRun = await call('prompt_engine', {
        workflow: {
          version: 1,
          nodes: [
            { id: 'plain-node', promptId: 'registered_custody' },
            { id: 'gated-node', promptId: 'registered_custody', inlineGateIds: [GATE] },
          ],
        },
      });
      replies.push(['node-scoped start', nodeRun]);
      expect(nodeRun.isError).toBe(false);
      const nodeChain = chainIdOf(nodeRun);
      expect(issuedState(runtimeRoot, nodeChain).reviews).toEqual({});
      const advanced = await call('prompt_engine', { chain_id: nodeChain, user_response: OUTPUT });
      replies.push(['node-scoped advance render', advanced]);
      expect(advanced.isError).toBe(false);
      const nodeState = issuedState(runtimeRoot, nodeChain);
      expect(nodeState.currentNode).toBe('gated-node');
      expect(nodeState.reviews['gated-node']?.semanticContext?.nodeId).toBe('gated-node');
      replies.push([
        'node-scoped captured review',
        await call('prompt_engine', { chain_id: nodeChain, user_response: OUTPUT }),
      ]);
      const nodeReview = issuedState(runtimeRoot, nodeChain).reviews['gated-node']!;
      expect(nodeReview.semanticContext?.target?.content).toBe(OUTPUT);
      const nodePass = await call('prompt_engine', {
        chain_id: nodeChain,
        gate_verdict: submitted(issuedReport(nodeReview)),
      });
      expect(nodePass.isError).toBe(false);
      expect(captured(runtimeRoot, nodeChain).at(-1)).toMatchObject({ verdict: 'PASS' });
      for (const [label, reply] of replies) {
        expect({ label, leaks: reply.text.includes('GATE_REVIEW') }).toEqual({
          label,
          leaks: false,
        });
      }
      // Control, same server and prompt, one identifier different: a node gated by the bundled
      // reminder gate opens an ordinary review whose reply asks for a verdict — as the object.
      const legacy = await call('prompt_engine', {
        workflow: {
          version: 1,
          nodes: [
            { id: 'legacy-node', promptId: 'registered_custody', inlineGateIds: ['code-quality'] },
          ],
        },
      });
      expect(legacy.isError).toBe(false);
      expect(legacy.text).toContain('Review Required');
      expect(legacy.text).toContain('gate_verdict=');
      expect(legacy.text).toContain('"overall"');
      expect(legacy.text).not.toContain('GATE_REVIEW');
    }, 90000);

    // R11.16 sibling and control: a node-scoped SEMANTIC gate opens its review on the call that
    // advances into its node however the node was declared; a reminder gate keeps its timing.
    test('built node-scoped review timing: a --> segment semantic gate opens on the advance, a reminder gate on capture', async () => {
      const { call, runtimeRoot } = await fixture({ built: true });
      const advanceIntoGatedNode = async (
        start: Record<string, unknown>
      ): Promise<{
        chainId: string;
        reply: ToolReply;
        state: ReturnType<typeof issuedState>;
      }> => {
        const started = await call('prompt_engine', start);
        expect(started.isError).toBe(false);
        const chainId = chainIdOf(started);
        expect(issuedState(runtimeRoot, chainId).reviews).toEqual({});
        const reply = await call('prompt_engine', { chain_id: chainId, user_response: OUTPUT });
        expect(reply.isError).toBe(false);
        return { chainId, reply, state: issuedState(runtimeRoot, chainId) };
      };

      // Reminder tier (no semantic criterion): the review-less render already asks for the
      // verdict its review accepts, so the review still opens on the call capturing the output.
      const reminder = await advanceIntoGatedNode({
        workflow: {
          version: 1,
          nodes: [
            { id: 'plain-node', promptId: 'registered_custody' },
            { id: 'gated-node', promptId: 'registered_custody', inlineGateIds: ['code-quality'] },
          ],
        },
      });
      expect(reminder.state.currentNode).toBe('gated-node');
      expect(reminder.state.reviews).toEqual({});
      expect(reminder.reply.text).toMatch(/gate_verdict=\{"overall"/);
      expect(reminder.reply.text).not.toContain('GATE_REVIEW');
      const reminderCapture = await call('prompt_engine', {
        chain_id: reminder.chainId,
        user_response: OUTPUT,
      });
      expect(reminderCapture.isError).toBe(false);
      expect(issuedState(runtimeRoot, reminder.chainId).reviews['gated-node']?.gateIds).toEqual([
        'code-quality',
      ]);

      // A symbolic `-->` segment's `::` gate lands on that step's inline gates: the same path.
      const segment = await advanceIntoGatedNode({
        command: `>>registered_custody --> >>registered_custody :: ${GATE}`,
      });
      const [segmentReview, ...others] = Object.values(segment.state.reviews);
      expect(others).toEqual([]);
      expect(segmentReview?.nodeId).toBe(segment.state.currentNode);
      expect(segmentReview?.semanticContext?.nodeId).toBe(segment.state.currentNode);
      expect(segment.reply.text).not.toContain('GATE_REVIEW');
    }, 90000);

    test('built advisory acceptance failure advances with recorded FAIL facts', async () => {
      const { call, chainId, runtimeRoot } = await fixture({ built: true, mode: 'advisory' });
      expect(
        (await call('prompt_engine', { chain_id: chainId, user_response: OUTPUT })).isError
      ).toBe(false);
      const review = Object.values(issuedState(runtimeRoot, chainId).reviews)[0]!;
      const failed = issuedReport(review, false);
      expect(
        (await call('prompt_engine', { chain_id: chainId, gate_verdict: submitted(failed) }))
          .isError
      ).toBe(false);
      expect(issuedState(runtimeRoot, chainId).reviews[review.nodeId]).toBeUndefined();
      expect(captured(runtimeRoot, chainId).at(-1)).toMatchObject({
        verdict: 'FAIL',
        disposition: 'advisory-cleared',
        semanticResult: { passed: false },
        evaluation: failed,
      });
    }, 90000);

    test('built detached reports bind the reviewed node and preserve parent capture scope', async () => {
      const { call, chainId, runtimeRoot } = await fixture({ built: true, detached: true });
      const resume = (args: Record<string, unknown>) =>
        call('prompt_engine', { chain_id: chainId, ...args });
      expect((await resume({})).isError).toBe(false);
      expect(issuedState(runtimeRoot, chainId).currentNode).toBe('current-parent');
      const bodyA = `${OUTPUT}\nHANDOFF RESULT\nnode: reviewed-worker`;
      expect((await resume({ user_response: bodyA })).isError).toBe(false);
      const reviewA = issuedState(runtimeRoot, chainId).reviews['reviewed-worker']!;
      expect(reviewA.kind).toBe('detached');
      expect(reviewA.semanticContext?.target?.content).toBe(bodyA);
      expect(reviewA.semanticContext?.nodeId).toBe('reviewed-worker');
      expect(issuedState(runtimeRoot, chainId).currentNode).toBe('current-parent');
      const failed = issuedReport(reviewA, false);
      const trailer = 'HANDOFF RESULT\nnode: reviewed-worker';
      const failedReply = await resume({ user_response: trailer, gate_verdict: submitted(failed) });
      expect(failedReply.isError).toBe(false);
      const waiting = issuedState(runtimeRoot, chainId).reviews['reviewed-worker']!;
      expect(waiting.phase).toBe('awaiting-replacement');
      expect(waiting.semanticContext).toEqual(reviewA.semanticContext);
      expect(captured(runtimeRoot, chainId).at(-1)).toMatchObject({
        verdict: 'FAIL',
        evaluation: failed,
      });
      const bodyB = 'Replacement worker B\nHANDOFF RESULT\nnode: reviewed-worker';
      expect((await resume({ user_response: bodyB })).isError).toBe(false);
      const reviewB = issuedState(runtimeRoot, chainId).reviews['reviewed-worker']!;
      expect(reviewB.semanticContext?.target?.content).toBe(bodyB);
      expect(reviewB.semanticContext?.attemptId).not.toBe(failed.binding.attempt_id);
      expect(reviewB.semanticContext?.definitions).toEqual(reviewA.semanticContext?.definitions);
      const before = captured(runtimeRoot, chainId);
      expect(
        (await resume({ user_response: trailer, gate_verdict: submitted(issuedReport(reviewA)) }))
          .isError
      ).toBe(true);
      expect(issuedState(runtimeRoot, chainId).reviews['reviewed-worker']).toEqual(reviewB);
      expect(captured(runtimeRoot, chainId)).toEqual(before);
      const valid = issuedReport(reviewB);
      expect(
        (
          await resume({
            user_response: `\`\`\`\n${trailer}\n\`\`\``,
            gate_verdict: submitted(valid),
          })
        ).isError
      ).toBe(false);
      expect(issuedState(runtimeRoot, chainId).reviews['reviewed-worker']).toBeUndefined();
      expect(issuedState(runtimeRoot, chainId).currentNode).toBe('current-parent');
      expect(captured(runtimeRoot, chainId).at(-1)).toMatchObject({
        verdict: 'PASS',
        evaluation: valid,
        reviewBinding: valid.binding,
      });
      expect(answeredNodes(runtimeRoot, chainId).answered).toBe(1);
    }, 90000);

    test('built artifact declarations remain unavailable at review rendering', async () => {
      const { call, chainId, runtimeRoot } = await fixture({ built: true });
      const update = await call('resource_manager', {
        resource_type: 'gate',
        action: 'update',
        id: GATE,
        pass_criteria: [
          {
            type: 'semantic_evaluation',
            id: 'artifact-contract',
            target: { kind: 'artifact', id: '../opaque-reference' },
            question: 'Is the artifact supported?',
            evidence_requirements: { min_items: 1 },
            result: { kind: 'boolean' },
            acceptance: { kind: 'equals', value: true },
          },
        ],
      });
      expect(update.isError).toBe(false);
      expect(
        (await call('resource_manager', { resource_type: 'gate', action: 'inspect', id: GATE }))
          .text
      ).toContain('../opaque-reference');
      const refusal = await call('prompt_engine', {
        workflow: {
          version: 1,
          nodes: [{ id: 'artifact-node', promptId: 'registered_custody', inlineGateIds: [GATE] }],
        },
      });
      expect(refusal.isError).toBe(true);
      expect(refusal.text).toContain('Artifact semantic capture is unavailable');
      expect(captured(runtimeRoot, chainId)).toEqual([]);
    }, 90000);

    // R11.8 (row 0D.4): with gates disabled, a call that requests a gate is refused, not run
    // ungated. The original property — ordinary capture survives a disabled gate system — is the
    // ungated case below.
    test('built disabled gates refuse a requested node gate as gate-suppressed', async () => {
      const { call } = await fixture({ built: true, disabled: true, ungated: true });
      const refused = await call('prompt_engine', {
        workflow: {
          version: 1,
          nodes: [{ id: 'reviewed-node', promptId: 'registered_custody', inlineGateIds: [GATE] }],
        },
      });
      expect(refused.isError).toBe(true);
      expect(refused.text).toContain(
        `[gate-suppressed] workflow: gates are disabled by configuration (\`gates.enabled: false\`), but this call requested 1 gate: node "reviewed-node" gate "${GATE}".`
      );
      expect(refused.text).toContain('no run was created.');
    }, 90000);

    test('built disabled gates retain ordinary capture without fabricated semantic acceptance when no gate is requested', async () => {
      const { call, chainId, runtimeRoot } = await fixture({
        built: true,
        disabled: true,
        ungated: true,
      });
      expect(
        (await call('prompt_engine', { chain_id: chainId, user_response: OUTPUT })).isError
      ).toBe(false);
      expect(issuedState(runtimeRoot, chainId).reviews).toEqual({});
      expect(answeredNodes(runtimeRoot, chainId).answered).toBe(1);
      expect(captured(runtimeRoot, chainId)).toEqual([]);
    }, 90000);

    test('supplied whitespace reaches the real context as empty while report-only omission stays absent', async () => {
      const { call, chainId, runtimeRoot, contextTrace } = await fixture();
      const before = answeredNodes(runtimeRoot, chainId);
      expect(before.nodes).toBeGreaterThan(0);
      expect(before.answered).toBe(0);
      const whitespace = await call('prompt_engine', {
        chain_id: chainId,
        user_response: String.fromCharCode(32, 9, 10, 32),
        gate_verdict: { overall: 'FAIL', rationale: 'No replacement output' },
      });
      expect(whitespace.isError).toBe(false);
      const supplied = observedContexts(contextTrace, chainId).at(-1);
      expect(supplied).toMatchObject({ supplied: true, userResponse: '' });
      expect(answeredNodes(runtimeRoot, chainId)).toEqual(before);
      const omitted = await call('prompt_engine', {
        chain_id: chainId,
        gate_verdict: { overall: 'FAIL', rationale: 'Report-only review' },
      });
      expect(omitted.isError).toBe(false);
      const absent = observedContexts(contextTrace, chainId).at(-1);
      expect(absent).toMatchObject({ supplied: false });
      expect(absent).not.toHaveProperty('userResponse');
      expect(answeredNodes(runtimeRoot, chainId)).toEqual(before);
    }, 90000);

    test('the SDK refuses literal empty response before context while nonempty Unicode retains canonical bytes', async () => {
      const { call, chainId, runtimeRoot, contextTrace } = await fixture();
      const before = observedContexts(contextTrace, chainId).length;
      const invalid = {
        chain_id: chainId,
        user_response: '',
        gate_verdict: { overall: 'FAIL', rationale: 'Empty input' },
      };
      const refused = await call('prompt_engine', invalid);
      expect(refused.isError).toBe(true);
      expect(refused.text).toContain('User response cannot be empty');
      expect(observedContexts(contextTrace, chainId)).toHaveLength(before);
      expect(answeredNodes(runtimeRoot, chainId).answered).toBe(0);
      const unicode = String.fromCodePoint(0x41, 0x1f600, 0x65, 0x301, 0x20, 0x5a);
      const accepted = await call('prompt_engine', {
        chain_id: chainId,
        user_response: `  ${unicode}${String.fromCharCode(10)}`,
        gate_verdict: { overall: 'FAIL', rationale: 'Unicode output supplied' },
      });
      expect(accepted.isError).toBe(false);
      expect(observedContexts(contextTrace, chainId).at(-1)).toMatchObject({
        supplied: true,
        userResponse: unicode,
      });
      expect(answeredNodes(runtimeRoot, chainId).answered).toBe(1);
    }, 90000);

    test('rich carrier survives actual registration, capture and persisted history', async () => {
      const { call, chainId, runtimeRoot } = await fixture();
      expect(captured(runtimeRoot, chainId)).toEqual([]);
      const targetDigest = hashBytes(OUTPUT);
      // Client claims for a staged carrier, not server-issued authority or semantic acceptance.
      const evaluation: SemanticEvaluationReport = {
        binding: {
          gate_id: GATE,
          node_id: 'fixture-node',
          attempt_id: 'fixture-attempt',
          definition_digest: hashBytes('ordinary carrier definition'),
          target_digest: targetDigest,
        },
        observations: [
          {
            criterion_id: 'carrier-observation',
            state: 'unmet',
            value: false,
            evidence: [{ target_digest: targetDigest, start: 1, end: 5, quote: '😀e\u0301' }],
            rationale: 'Unicode citation retained.\nMultiline report rationale.',
          },
        ],
        reviewer: {
          provenance: 'client_reported',
          provider: ' claimed-provider ',
          model: 'claimed-model',
          revision: 'claimed-revision',
          context: 'isolated_judge',
        },
      };
      const reply = await call('prompt_engine', {
        chain_id: chainId,
        user_response: OUTPUT,
        gate_verdict: {
          overall: 'FAIL',
          rationale: 'Carrier review failed',
          per_gate: [{ index: 1, passed: false, rationale: 'Carrier criterion unmet', evaluation }],
        },
      });
      expect(reply.isError).toBe(false);
      const entries = captured(runtimeRoot, chainId);
      expect(entries).toHaveLength(1);
      // The review's own check ran against the answer and leads the recorded rationale; the
      // client's words follow it and stay whole under reportedRationale.
      expect(entries[0]).toMatchObject({
        gateId: GATE,
        verdict: 'FAIL',
        rationale: expect.stringMatching(/ exit 1; Carrier criterion unmet$/),
        reportedRationale: 'Carrier criterion unmet',
        toolChecks: [expect.objectContaining({ gateId: GATE, passed: false })],
      });
      expect(entries[0]?.evaluation).toEqual(evaluation);
      const history = await call('system_control', {
        action: 'execution_history',
        operation: 'steps',
        session_id: chainId,
      });
      expect(history.isError).toBe(false);
      expect(history.text).toContain(GATE);
      expect(history.text).toContain('Carrier criterion unmet');
      // Public rich history rendering is later; exact JSON above observes actual persistence.
    }, 90000);

    test('a string verdict on a check-tier review is refused with the object form; the object twin records', async () => {
      const { call, chainId, runtimeRoot } = await fixture();
      const refused = await call('prompt_engine', {
        chain_id: chainId,
        user_response: OUTPUT,
        gate_verdict: 'GATE_REVIEW: FAIL - String carrier\n\nGATE_VERDICTS:\n[1] FAIL - String',
      });
      expect(refused.isError).toBe(true);
      expect(refused.text).toContain(STRING_VERDICT_REFUSAL);
      expect(refused.text).toContain('"per_gate"');
      expect(captured(runtimeRoot, chainId)).toEqual([]);
      expect(answeredNodes(runtimeRoot, chainId).answered).toBe(0);
      // Positive control: the same call with the verdict as an object reaches capture.
      const reply = await call('prompt_engine', {
        chain_id: chainId,
        user_response: OUTPUT,
        gate_verdict: {
          overall: 'FAIL',
          rationale: 'Object carrier',
          per_gate: [{ index: 1, passed: false, rationale: 'Object criterion' }],
        },
      });
      expect(reply.isError).toBe(false);
      const entries = captured(runtimeRoot, chainId);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        gateId: GATE,
        verdict: 'FAIL',
        rationale: expect.stringMatching(/ exit 1; Object criterion$/),
        reportedRationale: 'Object criterion',
      });
      expect(entries[0]).not.toHaveProperty('evaluation');
    }, 90000);

    // ── Conversation pause recovery over real server processes (T4.1) ──────────────────────────
    // Every snapshot below is read from the state.db the spawned processes wrote; no fixture
    // hydrates a session in this process, so a restart here is a process restart.
    const RECOVERY_TOKEN = /Recovery token: `(hnd_[^`]+)`/;
    const NOT_CARRIED = 'no run carries this token';
    function tokenOf(reply: ToolReply): string {
      const token = RECOVERY_TOKEN.exec(reply.text)?.[1];
      if (token === undefined) throw new Error(`No recovery token: ${reply.text}`);
      return token;
    }
    /**
     * The `conversation_control` packet; neither packet ever carries a credential. The token's one
     * structured carrier is `message`, the reply text mirrored for clients that read only JSON.
     */
    function controlPacket(reply: ToolReply): ConversationControlPacket | undefined {
      const { conversation_control: packet, run_control: run, message } = reply.structured ?? {};
      expect(JSON.stringify([packet ?? null, run ?? null])).not.toMatch(/hnd_/);
      if (message !== undefined) expect(message).toBe(reply.text);
      return packet as ConversationControlPacket | undefined;
    }
    /** The whole durable run: owner and credential apart from every domain fact the run holds. */
    function runSnapshot(runtimeRoot: string, chainId: string) {
      const db = new DatabaseSync(path.join(runtimeRoot, 'runtime-state/state.db'), {
        readOnly: true,
      });
      try {
        const row = db
          .prepare(
            'SELECT session_id, current_node_id, run_status, run_owner_pid, handoff_token, state FROM chain_runs WHERE chain_id = ?'
          )
          .get(chainId) as {
          session_id: string;
          current_node_id: string | null;
          run_status: string;
          run_owner_pid: string;
          handoff_token: string | null;
          state: string;
        };
        const nodes = db
          .prepare(
            'SELECT node_id, position, milestone, rendered_at, responded_at, completed_at FROM chain_run_nodes WHERE session_id = ? ORDER BY position'
          )
          .all(row.session_id);
        return {
          owner: row.run_owner_pid,
          token: row.handoff_token,
          facts: {
            runId: row.session_id,
            currentNode: row.current_node_id,
            status: row.run_status,
            state: JSON.parse(row.state) as {
              conversationPause?: unknown;
              reviews?: Record<string, GateReview>;
            },
            nodes,
          },
        };
      } finally {
        db.close();
      }
    }
    function traceRecovery(label: string, pids: number[]): void {
      if (process.env['SEMANTIC_WIRE_TRACE'] !== undefined)
        appendFileSync(
          process.env['SEMANTIC_WIRE_TRACE'],
          JSON.stringify({ transport, recovery: label, pids }) + '\n'
        );
    }
    /** A built single-node run with its semantic review owed, then paused (tokenless before). */
    async function pausedReview(scope: string) {
      const fx = await fixture({ built: true, scope });
      const engine = (args: Record<string, unknown>) =>
        fx.call('prompt_engine', { chain_id: fx.chainId, ...args });
      expect((await engine({ user_response: OUTPUT })).isError).toBe(false);
      const owed = runSnapshot(fx.runtimeRoot, fx.chainId);
      expect(owed.token).toBeNull();
      const paused = await engine({ gate_action: 'pause' });
      expect(paused.isError).toBe(false);
      const packet = controlPacket(paused)!;
      expect(packet.outcome).toBe('paused');
      expect(packet.run?.obligations).toEqual([
        expect.objectContaining({ kind: 'review', nodeId: 'reviewed-node', step: 1 }),
      ]);
      const snapshot = runSnapshot(fx.runtimeRoot, fx.chainId);
      expect(snapshot.facts.state.conversationPause).toMatchObject({ kind: 'conversation' });
      expect(snapshot.facts).toEqual({
        ...owed.facts,
        state: { ...owed.facts.state, conversationPause: packet.run?.pause },
      });
      // Pause is not terminal: no run_control outcome, the run status unchanged.
      expect(paused.structured).not.toHaveProperty('run_control');
      expect(snapshot.facts.status).toBe(owed.facts.status);
      expect(['completed', 'failed', 'cancelled']).not.toContain(snapshot.facts.status);
      expect(snapshot.token).toBe(tokenOf(paused));
      expect(snapshot.owner).toBe(owed.owner);
      return { fx, engine, owed, snapshot, packet, token: tokenOf(paused) };
    }
    /** A paused claim acknowledges custody only: same packet, run held here, a fresh successor. */
    async function claimPaused(
      context: Awaited<ReturnType<typeof pausedReview>>,
      token: string,
      ownerPid: number
    ): Promise<string> {
      const { fx, snapshot, packet } = context;
      const claimed = await fx.call('prompt_engine', { claim_token: token });
      expect(runSnapshot(fx.runtimeRoot, fx.chainId).facts).toEqual(snapshot.facts);
      expect(claimed.isError).toBe(false);
      expect(claimed.text).toContain('Paused Run Claimed');
      expect(controlPacket(claimed)).toEqual({ ...packet, outcome: 'claimed' });
      const successor = tokenOf(claimed);
      expect(successor).not.toBe(token);
      expect(runSnapshot(fx.runtimeRoot, fx.chainId)).toEqual({
        owner: String(ownerPid),
        token: successor,
        facts: snapshot.facts,
      });
      expect(captured(fx.runtimeRoot, fx.chainId)).toEqual([]);
      return successor;
    }

    test('conversation pause, stop-old-first cold load: two recoveries, replay and foreign scope refused, resume returns the owed review unchanged', async () => {
      const context = await pausedReview('pause-proof-a');
      const { fx, engine, owed, snapshot, packet, token } = context;
      const first = await fx.replace();
      expect(first.liveAtLaunch).toEqual([]); // the owner was dead before its replacement spawned
      expect(isAlive(first.oldPid)).toBe(false);
      expect(runSnapshot(fx.runtimeRoot, fx.chainId)).toEqual(snapshot); // survived startup prune
      const successor = await claimPaused(context, token, first.newPid);
      const replay = await fx.call('prompt_engine', { claim_token: token });
      expect(replay.isError).toBe(true);
      expect(replay.text).toContain(NOT_CARRIED);
      const held = runSnapshot(fx.runtimeRoot, fx.chainId);
      expect(held.token).toBe(successor);

      const foreign = await fx.replace({ scope: 'pause-proof-b' });
      expect(foreign.liveAtLaunch).toEqual([]);
      const refused = await fx.call('prompt_engine', { claim_token: successor });
      expect(refused.isError).toBe(true);
      expect(refused.text).toContain(NOT_CARRIED);
      expect(runSnapshot(fx.runtimeRoot, fx.chainId)).toEqual(held);

      const second = await fx.replace({ scope: 'pause-proof-a' });
      expect(second.liveAtLaunch).toEqual([]);
      await claimPaused(context, successor, second.newPid);

      const resumed = await engine({ gate_action: 'resume' });
      expect(resumed.isError).toBe(false);
      const resumedPacket = controlPacket(resumed)!;
      expect(resumedPacket.outcome).toBe('resumed');
      expect(resumedPacket.run?.pause).toBeNull();
      expect(resumedPacket.run?.obligations).toEqual(packet.run?.obligations);
      expect(runSnapshot(fx.runtimeRoot, fx.chainId).facts).toEqual(owed.facts);
      expect(captured(fx.runtimeRoot, fx.chainId)).toEqual([]);

      const review = Object.values(owed.facts.state.reviews ?? {})[0]!;
      const verdict = await engine({ gate_verdict: submitted(issuedReport(review)) });
      expect(verdict.isError).toBe(false);
      controlPacket(verdict);
      expect(issuedState(fx.runtimeRoot, fx.chainId).status).toBe('completed');
      expect(captured(fx.runtimeRoot, fx.chainId).at(-1)).toMatchObject({ verdict: 'PASS' });
      traceRecovery('stop-old-first cold load', fx.pids);
    }, 180000);

    test('a completed run, after the process restarts, refuses pause and resume as a control instead of answering "complete"', async () => {
      const { fx, engine, owed } = await pausedReview('pause-proof-a');
      expect((await engine({ gate_action: 'resume' })).isError).toBe(false);
      const review = Object.values(owed.facts.state.reviews ?? {})[0]!;
      expect((await engine({ gate_verdict: submitted(issuedReport(review)) })).isError).toBe(false);
      expect(issuedState(fx.runtimeRoot, fx.chainId).status).toBe('completed');
      const replaced = await fx.replace();
      expect(replaced.liveAtLaunch).toEqual([]);
      for (const gate_action of ['resume', 'pause'] as const) {
        const reply = await engine({ gate_action });
        if (process.env['PAUSE_PROOF_RECORD'] !== undefined)
          appendFileSync(
            process.env['PAUSE_PROOF_RECORD'],
            JSON.stringify({ transport, gate_action, isError: reply.isError, text: reply.text }) +
              '\n'
          );
        expect(reply.isError).toBe(true);
        expect(reply.text).toContain('Control Not Applied');
        expect(reply.text).not.toContain('already complete');
        expect(controlPacket(reply)?.outcome).toBe('refused');
      }
      traceRecovery('completed run after restart', fx.pids);
    }, 180000);

    test('conversation pause, default launch (scope from cwd), stop-old-first: custody acknowledged, still paused, successor returned', async () => {
      const context = await pausedReview(CWD_SCOPE);
      const { fx, snapshot, packet, token } = context;
      expect(packet.run?.scope.workspaceId).toBe(deriveWorkspaceId(SERVER_ROOT).id);
      const next = await fx.replace();
      expect(next.liveAtLaunch).toEqual([]);
      expect(runSnapshot(fx.runtimeRoot, fx.chainId)).toEqual(snapshot);
      await claimPaused(context, token, next.newPid);
      traceRecovery('default launch stop-old-first', fx.pids);
    }, 120000);

    test('conversation pause, live handoff (old owner still running): custody moves, then abort ends the paused run', async () => {
      const context = await pausedReview('pause-proof-a');
      const { fx, engine, snapshot, token } = context;
      const live = await fx.replace({ live: true });
      expect(live.liveAtLaunch).toEqual([live.oldPid]);
      await claimPaused(context, token, live.newPid);
      await live.stopOld();
      const aborted = await engine({ gate_action: 'abort' });
      expect(aborted.structured).toMatchObject({
        run_control: {
          action: 'abort',
          outcome: 'cancelled',
          chainId: fx.chainId,
          runId: snapshot.facts.runId,
        },
      });
      controlPacket(aborted);
      // A terminal run is refused as a control (`run-terminal`): resume and claim reach no pause record.
      const cancelled = runSnapshot(fx.runtimeRoot, fx.chainId);
      expect(cancelled.facts.status).toBe('cancelled');
      const after = await engine({ gate_action: 'resume' });
      expect(after.isError).toBe(true);
      expect(after.text).toContain('Control Not Applied');
      expect(controlPacket(after)?.refusal?.reason).toBe('run-terminal');
      const reclaim = await fx.call('prompt_engine', { claim_token: cancelled.token });
      expect(reclaim.isError).toBe(true);
      expect(runSnapshot(fx.runtimeRoot, fx.chainId)).toEqual(cancelled);
      traceRecovery('live handoff', fx.pids);
    }, 120000);
  }
);
