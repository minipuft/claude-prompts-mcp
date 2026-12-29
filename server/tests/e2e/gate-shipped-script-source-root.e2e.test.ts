// @lifecycle test - A built server checks the reviewed answer with a script from the workspace gate directory.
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

import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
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
function writeWorkspaceGate(
  workspace: string,
  checkedAnswers?: string,
  verdictCommand = 'test -n "$answer"'
): string {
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
      'enforcement_mode: blocking',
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
        : ['answer=$(cat)', 'printf "%s\\n" "$answer" >> "$1"', `${verdictCommand} || exit 1`]),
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

  async function startFixture(verdictCommand?: string) {
    const roots = createHermeticRoots('gate-shipped-script-e2e');
    const workspace = path.join(roots.root, 'workspace');
    const checkedAnswers = path.join(roots.root, 'checked-answers.txt');
    writeFileSync(checkedAnswers, '');
    const script = path.join(
      writeWorkspaceGate(workspace, checkedAnswers, verdictCommand),
      GATE_ID,
      'check.sh'
    );
    const marker = path.join(roots.root, 'verified');
    const inlineCommand = `test -f ${marker}`;

    const port = await getAvailablePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const proc = startServerWithHttp(port, {
      env: {
        HOME: roots.home,
        MCP_WORKSPACE: workspace,
        MCP_RUNTIME_ROOT: roots.runtimeRoot,
        MCP_SHELL_VERIFY_ALLOWLIST: `sh ${script} ${checkedAnswers}\n${inlineCommand}`,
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
    const authorReminder = () =>
      call('resource_manager', {
        resource_type: 'gate',
        action: 'create',
        id: 'review-note',
        name: 'Review note',
        description: 'Review the answer after the script runs',
        guidance: 'Review the answer after the script runs.',
        enforcement_mode: 'blocking',
      });

    for (const [id, template] of [
      ['sv_first', 'SV-FIRST-BODY'],
      ['sv_final', 'SV-FINAL-BODY {{previous_step_result}}'],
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

    const start = async (args: Record<string, unknown>) => {
      const opening = await call('prompt_engine', args);
      expect(opening).toContain('SV-FIRST-BODY');
      expect(readFileSync(checkedAnswers, 'utf8')).toBe('');
      expect(opening).not.toContain('Shell Verification Results');
      const chainId = /chain_id="(chain-[A-Za-z0-9_#-]+)"/.exec(opening)?.[1];
      if (chainId === undefined) throw new Error(`Missing chain ID in ${opening}`);
      return (resume: Record<string, unknown> = {}) =>
        call('prompt_engine', { chain_id: chainId, ...resume });
    };
    return { start, script, checkedAnswers, marker, inlineCommand, authorReminder };
  }

  test.each(['typed on the final step', 'sent in the gates list'] as const)(
    'live provider path: checks only the answers in scope when %s',
    async (placement) => {
      const { start, script, checkedAnswers } = await startFixture();
      const globalGate = placement === 'sent in the gates list';
      const command = '>>sv_first --> sv_final';
      const resume = await start(
        globalGate ? { command, gates: [GATE_ID] } : { command: `${command} :: ${GATE_ID}` }
      );

      const first = 'step A output';
      const next = await resume({
        user_response: first,
        ...(globalGate ? { gate_verdict: { overall: 'PASS', rationale: 'the check passed' } } : {}),
      });
      expect(next).toContain('SV-FINAL-BODY');
      expect(readFileSync(checkedAnswers, 'utf8')).toBe(globalGate ? `${first}\n` : '');
      expect(next).not.toContain('Shell Verification Results');

      const final = 'step B output';
      const review = await resume({ user_response: final });

      expect(readFileSync(checkedAnswers, 'utf8')).toBe(
        globalGate ? `${first}\n${final}\n` : `${final}\n`
      );
      expect(review).toContain('## Shell Verification Results');
      expect(review).toContain(`**Command:** \`sh ${script} ${checkedAnswers}\``);
      expect(review).toContain('### Shipped Script — PASSED');
    },
    120000
  );

  test('rechecks a corrected answer sent without a verdict on the final step', async () => {
    const { start, checkedAnswers } = await startFixture('test "$answer" = "corrected answer"');
    const resume = await start({ command: `>>sv_first --> sv_final :: ${GATE_ID}` });
    expect(await resume({ user_response: 'first answer' })).toContain('SV-FINAL-BODY');
    expect(await resume({ user_response: 'incorrect answer' })).toContain(
      'Shipped Script — FAILED'
    );
    expect(await resume({ user_response: 'corrected answer' })).toContain(
      'Shipped Script — PASSED'
    );
    expect(readFileSync(checkedAnswers, 'utf8')).toBe('incorrect answer\ncorrected answer\n');
  }, 120000);

  test('rechecks the held answer when the client resumes with only the chain ID', async () => {
    const { start, checkedAnswers } = await startFixture('test -f "$1.ready"');
    const resume = await start({ command: `>>sv_first --> sv_final :: ${GATE_ID}` });
    expect(await resume({ user_response: 'first answer' })).toContain('SV-FINAL-BODY');
    expect(await resume({ user_response: 'final answer' })).toContain('Shipped Script — FAILED');
    writeFileSync(`${checkedAnswers}.ready`, 'ok');
    expect(await resume()).toContain('Shipped Script — PASSED');
    expect(readFileSync(checkedAnswers, 'utf8')).toBe('final answer\nfinal answer\n');
  }, 120000);

  test('checks the resent answer after inline verification releases the step', async () => {
    const { start, checkedAnswers, marker, inlineCommand, authorReminder } = await startFixture(
      'test "$answer" = "corrected answer"'
    );
    await authorReminder();
    const resume = await start({
      command: `>>sv_first --> sv_final :: verify:"${inlineCommand}"`,
      gates: [GATE_ID, 'review-note'],
    });
    const pass = {
      gate_verdict: {
        overall: 'PASS',
        rationale: 'looks good',
        reminders: { satisfied: ['review-note'], not_applicable: [] },
      },
    };
    await resume({ user_response: 'first answer' });
    expect(readFileSync(checkedAnswers, 'utf8')).toBe('');
    const uncheckedVerdict = await resume(pass);
    writeFileSync(marker, 'ok');
    const review = await resume({ user_response: 'resent answer' });
    const verdict = await resume(pass);
    expect(uncheckedVerdict).toContain('missing check results');
    expect(verdict).toContain('recorded a failing check');
    expect(review).toContain('Shipped Script — FAILED');
    expect(readFileSync(checkedAnswers, 'utf8')).toBe('resent answer\n');

    const corrected = await resume({ user_response: 'corrected answer' });
    expect(corrected).toContain('Shipped Script — PASSED');
    expect(readFileSync(checkedAnswers, 'utf8')).toBe('resent answer\ncorrected answer\n');

    unlinkSync(marker);
    await resume({ user_response: 'answer changed while inline verification is failing' });
    expect(await resume(pass)).toContain('missing check results');
    expect(readFileSync(checkedAnswers, 'utf8')).toBe('resent answer\ncorrected answer\n');

    writeFileSync(marker, 'ok');
    expect(await resume({ user_response: 'corrected answer' })).toContain(
      'Shipped Script — PASSED'
    );
    expect(await resume(pass)).toContain('SV-FINAL-BODY corrected answer');
  }, 120000);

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
