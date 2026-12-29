// @lifecycle test - P4.140: a workspace gate's shipped shell_verify script runs from the gate's directory on the live path.
/**
 * A `shell_verify` criterion may name a script that ships beside `gate.yaml` (`sh check.sh`). The
 * runner resolves such an argument against `{sourceRoot}/{id}`, so the definition the pipeline
 * reads must carry `sourceRoot`. The live server reads gates through `GateManagerProvider`, not
 * `GateLoader`; before the converters became one function the provider dropped `sourceRoot`, and
 * the script resolved against the server's working directory (`server/`), where it does not exist.
 *
 * A spawned server runs the workspace check for a final-step gate and for a gate that applies
 * across the run. The script logs the answer from stdin on each invocation.
 * MEASURED on `1161853f` before the fix: `sh check.sh`, exit 2, "cannot open check.sh".
 * Twin: the same gate directory loaded through `GateLoader` and run through the same runner
 * in-process — the path that always carried `sourceRoot`.
 *
 * Classification: E2E (live case) + integration twin. Real executor, real shell, no mocks.
 */

import { afterEach, describe, expect, jest, test } from '@jest/globals';

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { GateLoader } from '../../src/engine/gates/core/gate-loader.js';
import { runGateShellVerifications } from '../../src/engine/gates/services/gate-shell-verify-runner.js';
import { createShellVerifyExecutor } from '../../src/engine/gates/shell/shell-verify-executor.js';
import { createHermeticRoots } from './helpers/child-env.js';
import {
  getAvailablePort,
  killServer,
  ModernMcpClient,
  startServerWithHttp,
  waitForHealth,
} from './helpers/http-mcp-client.js';

const GATE_ID = 'shipped-script';
/** Only the shipped script prints this; the in-process twin reads it from the result's stdout. */
const SCRIPT_MARKER = 'SHIPPED-SCRIPT-RAN';
const OPT_OUT = { exclude: ['content-structure'], framework_gates: false };

/** Write `<workspace>/resources/gates/<id>/{gate.yaml,check.sh}` and return the gates root. */
function writeWorkspaceGate(workspace: string, checkedAnswers?: string): string {
  const gatesRoot = path.join(workspace, 'resources', 'gates');
  const gateDir = path.join(gatesRoot, GATE_ID);
  mkdirSync(gateDir, { recursive: true });
  writeFileSync(
    path.join(gateDir, 'gate.yaml'),
    [
      `id: ${GATE_ID}`,
      'name: Shipped Script',
      'type: validation',
      'description: runs a script that ships beside gate.yaml',
      'pass_criteria:',
      '  - type: shell_verify',
      `    shell_command: ${JSON.stringify(['sh', 'check.sh', ...(checkedAnswers === undefined ? [] : [checkedAnswers])])}`,
      ...(checkedAnswers === undefined ? [] : ['    shell_stdin_source: agent_response']),
      '',
    ].join('\n'),
    'utf8'
  );
  writeFileSync(
    path.join(gateDir, 'check.sh'),
    [
      ...(checkedAnswers === undefined
        ? []
        : ['answer=$(cat)', 'printf "%s\\n" "$answer" >> "$1"', 'test -n "$answer" || exit 1']),
      `echo ${SCRIPT_MARKER}`,
      '',
    ].join('\n'),
    'utf8'
  );
  return gatesRoot;
}

describe('a gate-shipped shell_verify script resolves from the gate directory (P4.140)', () => {
  let cleanup: Array<() => void | Promise<void>> = [];
  afterEach(async () => {
    for (const fn of cleanup.reverse()) await fn();
    cleanup = [];
  });

  test.each(['typed on the final step', 'sent in the gates list'] as const)(
    'live provider path: checks only the answers in scope when %s',
    async (placement) => {
      const roots = createHermeticRoots('gate-shipped-script-e2e');
      const workspace = path.join(roots.root, 'workspace');
      const checkedAnswers = path.join(roots.root, 'checked-answers.txt');
      writeFileSync(checkedAnswers, '');
      const script = path.join(writeWorkspaceGate(workspace, checkedAnswers), GATE_ID, 'check.sh');

      const port = await getAvailablePort();
      const baseUrl = `http://127.0.0.1:${port}`;
      const proc = startServerWithHttp(port, {
        env: {
          HOME: roots.home,
          MCP_WORKSPACE: workspace,
          MCP_RUNTIME_ROOT: roots.runtimeRoot,
          MCP_SHELL_VERIFY_ALLOWLIST: `sh ${script} ${checkedAnswers}`,
        },
      });
      cleanup.push(roots.cleanup, () => killServer(proc));
      await waitForHealth(baseUrl, { timeout: 45000, interval: 200 });

      const client = new ModernMcpClient(baseUrl, 'gate-shipped-script-e2e');
      let nextId = 1;
      const call = async (name: string, args: Record<string, unknown>): Promise<string> => {
        const outcome = await client.callToolWithNotifications(name, args, nextId++);
        const result = outcome.result as { content?: Array<{ text?: string }> } | undefined;
        return (result?.content ?? []).map((part) => part.text ?? '').join('\n');
      };

      for (const [id, template] of [
        ['sv_first', 'SV-FIRST-BODY'],
        ['sv_final', 'SV-FINAL-BODY'],
      ] as const) {
        await call('resource_manager', {
          resource_type: 'prompt',
          action: 'create',
          id,
          category: 'general',
          name: id,
          description: `e2e ${id}`,
          user_message_template: template,
          gate_configuration: OPT_OUT,
        });
      }

      const globalGate = placement === 'sent in the gates list';
      const command = '>>sv_first --> sv_final';
      const start = await call(
        'prompt_engine',
        globalGate ? { command, gates: [GATE_ID] } : { command: `${command} :: ${GATE_ID}` }
      );
      expect(start).toContain('SV-FIRST-BODY');
      expect(readFileSync(checkedAnswers, 'utf8')).toBe('');
      expect(start).not.toContain('Shell Verification Results');
      const chainId = /chain_id="(chain-[A-Za-z0-9_#-]+)"/.exec(start)?.[1];
      expect(chainId).toBeDefined();

      const first = 'step A output';
      const next = await call('prompt_engine', {
        chain_id: chainId,
        user_response: first,
        ...(globalGate ? { gate_verdict: { overall: 'PASS', rationale: 'the check passed' } } : {}),
      });
      expect(next).toContain('SV-FINAL-BODY');
      expect(readFileSync(checkedAnswers, 'utf8')).toBe(globalGate ? `${first}\n` : '');
      expect(next).not.toContain('Shell Verification Results');

      const final = 'step B output';
      const review = await call('prompt_engine', {
        chain_id: chainId,
        user_response: final,
      });

      expect(readFileSync(checkedAnswers, 'utf8')).toBe(
        globalGate ? `${first}\n${final}\n` : `${final}\n`
      );
      expect(review).toContain('## Shell Verification Results');
      expect(review).toContain(`**Command:** \`sh ${script} ${checkedAnswers}\``);
      expect(review).toContain('### Shipped Script — PASSED');
    },
    120000
  );

  test('twin: the same gate through GateLoader resolves the same script', async () => {
    const roots = createHermeticRoots('gate-shipped-script-twin');
    cleanup.push(roots.cleanup);
    const gatesRoot = writeWorkspaceGate(path.join(roots.root, 'workspace'));
    const logger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };

    const results = await runGateShellVerifications(
      [GATE_ID],
      new GateLoader(logger as never, gatesRoot),
      undefined,
      createShellVerifyExecutor({ gateSystemEnabled: () => true, allowlist: ['sh *'] })
    );

    expect(results).toHaveLength(1);
    expect(results[0]?.stdout).toContain(SCRIPT_MARKER);
    expect(results[0]?.passed).toBe(true);
  }, 30000);
});
