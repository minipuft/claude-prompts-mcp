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
import type { GateVerdictSubmission } from '../../src/shared/types/gate-evaluation.js';
import { createHermeticRoots } from './helpers/child-env.js';
import { stdioClient, type ToolReply } from './helpers/stdio-mcp-client.js';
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
const PASS = { gate_verdict: { overall: 'PASS', rationale: 'the check passed' } } as const;
const FAIL = { gate_verdict: { overall: 'FAIL', rationale: 'check needs another review' } };

function semanticVerdict(reply: string, answer: string): GateVerdictSubmission {
  const json = /gate_verdict=(\{[\s\S]*?\n\})/.exec(reply)?.[1];
  if (json === undefined) throw new Error(`Missing verdict template in ${reply}`);
  const template = JSON.parse(json) as GateVerdictSubmission;
  const semantic = template.per_gate?.find((entry) => entry.evaluation !== undefined);
  if (semantic?.evaluation === undefined) throw new Error('Missing binding in verdict template');
  const { binding } = semantic.evaluation;
  return {
    ...PASS.gate_verdict,
    per_gate: [
      {
        index: semantic.index,
        passed: true,
        rationale: 'The captured answer addresses the task.',
        evaluation: {
          binding,
          observations: [
            {
              criterion_id: 'useful-answer',
              state: 'met',
              value: true,
              evidence: [
                {
                  target_digest: binding.target_digest,
                  start: 0,
                  end: answer.length,
                  quote: answer,
                },
              ],
              rationale: 'The captured answer is complete.',
            },
          ],
        },
      },
    ],
  };
}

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

describe.each(['stdio', 'http'] as const)('shipped tool checks over %s (P4.140)', (transport) => {
  let cleanup: Array<() => void | Promise<void>> = [];
  afterEach(async () => {
    for (const fn of cleanup.reverse()) await fn();
    cleanup = [];
  });

  async function startFixture(
    verdictCommand?: string,
    installScriptTool?: (workspace: string) => void
  ) {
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
    installScriptTool?.(workspace);

    const env = {
      HOME: roots.home,
      MCP_WORKSPACE: workspace,
      MCP_RUNTIME_ROOT: roots.runtimeRoot,
      MCP_SHELL_VERIFY_ALLOWLIST: `sh ${script} ${checkedAnswers}\n${inlineCommand}`,
    };
    cleanup.push(roots.cleanup);
    async function connect() {
      if (transport === 'stdio') {
        const { proc, call } = stdioClient(env);
        cleanup.push(() => killServer(proc));
        return call;
      }
      const port = await getAvailablePort();
      const baseUrl = `http://127.0.0.1:${port}`;
      const proc = startServerWithHttp(port, { env });
      cleanup.push(() => killServer(proc));
      await waitForHealth(baseUrl, { timeout: 45000, interval: 200 });
      const client = new ModernMcpClient(baseUrl, 'gate-shipped-script-e2e');
      let nextId = 1;
      return async (name: string, args: Record<string, unknown>) =>
        (await client.callToolWithNotifications(name, args, nextId++)).result as ToolReply;
    }
    const invoke = await connect();
    const call = async (name: string, args: Record<string, unknown>): Promise<string> => {
      const result = await invoke(name, args);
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
    return { start, script, checkedAnswers, marker, inlineCommand, authorReminder, call };
  }

  test('an optional length script only checks answers under its selected framework', async () => {
    const checkLength = `printf '%s' "$answer" | node -e 'process.exitCode = require("node:fs").readFileSync(0, "utf8").trim().length >= 60 ? 0 : 1'`;
    const { call, checkedAnswers } = await startFixture(checkLength, (workspace) => {
      const gate = path.join(workspace, 'resources/gates', GATE_ID, 'gate.yaml');
      writeFileSync(
        gate,
        readFileSync(gate, 'utf8') +
          [
            'gate_type: framework',
            'activation:',
            '  framework_context: [ReACT]',
            '  prompt_categories: [general]',
            '',
          ].join('\n')
      );
    });
    await call('resource_manager', {
      resource_type: 'prompt',
      action: 'create',
      id: 'sv_length',
      name: 'Note',
      category: 'general',
      description: 'Write a note',
      user_message_template: 'Write a note.',
      gate_configuration: { exclude: ['content-structure'] },
    });
    const check = async (framework: string, answer: string) => {
      const opening = await call('prompt_engine', {
        command: `^${framework} >>sv_length --> sv_final`,
      });
      const chain_id = /chain_id="(chain-[A-Za-z0-9_#-]+)"/.exec(opening)?.[1];
      if (chain_id === undefined) throw new Error(opening);
      return call('prompt_engine', { chain_id, user_response: answer, ...PASS });
    };
    const other = await check('focus', '## Frame\na\n## Observe\nb\n## Undertake\nc');
    expect(other).toContain('SV-FINAL-BODY');
    expect(readFileSync(checkedAnswers, 'utf8')).toBe('');
    // More than 60 UTF-8 bytes but only 59 UTF-16 code units.
    const short = '## Reasoning\na\n## Action\nb\n## Observation\nc'.padEnd(59, '漢');
    const held = await check('react', short);
    expect(readFileSync(checkedAnswers, 'utf8')).toBe(short + '\n');
    expect(held).toContain('Shipped Script — FAILED');
    expect(held).not.toContain('SV-FINAL-BODY');
    const enough = short.padEnd(60, 'x');
    expect(await check('react', enough)).toContain('SV-FINAL-BODY');
    expect(readFileSync(checkedAnswers, 'utf8')).toBe(short + '\n' + enough + '\n');
  }, 60000);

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
      expect(await resume(PASS)).toContain('Chain complete');
      expect(readFileSync(checkedAnswers, 'utf8')).toBe(
        globalGate ? `${first}\n${final}\n` : `${final}\n`
      );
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
    expect(await resume(PASS)).toContain('Chain complete');
  }, 120000);

  test('rechecks the held answer when the client resumes with only the chain ID', async () => {
    const { start, checkedAnswers } = await startFixture('test -f "$1.ready"');
    const resume = await start({ command: `>>sv_first --> sv_final :: ${GATE_ID}` });
    expect(await resume({ user_response: 'first answer' })).toContain('SV-FINAL-BODY');
    expect(await resume()).toContain('SV-FINAL-BODY');
    expect(readFileSync(checkedAnswers, 'utf8')).toBe('');
    expect(await resume({ user_response: 'final answer' })).toContain('Shipped Script — FAILED');
    writeFileSync(`${checkedAnswers}.ready`, 'ok');
    expect(await resume()).toContain('Shipped Script — PASSED');
    expect(readFileSync(checkedAnswers, 'utf8')).toBe('final answer\nfinal answer\n');
    expect(await resume(PASS)).toContain('Chain complete');
  }, 120000);

  test('checks a combined answer and verdict and advances with the passing correction', async () => {
    const { start, checkedAnswers } = await startFixture('test "$answer" = "corrected answer"');
    const resume = await start({ command: `>>sv_first :: ${GATE_ID} --> sv_final` });
    expect(await resume({ user_response: 'incorrect answer', ...PASS })).toContain(
      'recorded a failing check'
    );
    expect(await resume({ user_response: 'incorrect answer' })).toContain(
      'Shipped Script — FAILED'
    );
    expect(await resume({ user_response: 'corrected answer', ...PASS })).toContain(
      'SV-FINAL-BODY corrected answer'
    );
    expect(readFileSync(checkedAnswers, 'utf8')).toBe(
      'incorrect answer\nincorrect answer\ncorrected answer\n'
    );
  }, 120000);

  test('uses the verdict already submitted with a FAIL without grading twice', async () => {
    const { start, checkedAnswers } = await startFixture();
    const resume = await start({ command: `>>sv_first :: ${GATE_ID} --> sv_final` });
    const failed = await resume({ user_response: 'answer sent with FAIL', ...FAIL });
    expect(readFileSync(checkedAnswers, 'utf8')).toBe('answer sent with FAIL\n');
    expect(failed).toContain('"passed": true, "rationale": "Shipped Script');
    expect(failed).toContain('<recorded: sh ');
    expect(failed.split('### Shipped Script — PASSED')).toHaveLength(2);
    expect(await resume({ user_response: 'replacement after FAIL' })).toContain(
      'Shipped Script — PASSED'
    );
    expect(await resume(PASS)).toContain('SV-FINAL-BODY replacement after FAIL');
    expect(readFileSync(checkedAnswers, 'utf8')).toBe(
      'answer sent with FAIL\nreplacement after FAIL\n'
    );
  }, 120000);

  test.each([
    ['FAIL', FAIL],
    ['PASS', PASS],
  ])(
    'an answer sent with a %s shows what its failing check printed',
    async (_verdict, verdict) => {
      const { start, checkedAnswers } = await startFixture(
        '{ test "$answer" = "good" || { echo "CHECK-SAID $answer"; false; }; }'
      );
      const resume = await start({ command: `>>sv_first :: ${GATE_ID} --> sv_final` });
      const reply = await resume({ user_response: 'bad', ...verdict });
      expect(reply).toContain('### Shipped Script — FAILED');
      expect(reply).toContain('CHECK-SAID bad');
      expect(readFileSync(checkedAnswers, 'utf8')).toBe('bad\n');
    },
    120000
  );

  test('a newer answer sent with a FAIL replaces the saved one', async () => {
    const { start, checkedAnswers } = await startFixture();
    const resume = await start({ command: `>>sv_first :: ${GATE_ID} --> sv_final` });
    expect(await resume({ user_response: 'older answer' })).toContain('Shipped Script — PASSED');
    await resume({ user_response: 'newer answer', ...FAIL });
    expect(await resume(PASS)).toContain('SV-FINAL-BODY newer answer');
    expect(readFileSync(checkedAnswers, 'utf8')).toBe('older answer\nnewer answer\n');
  }, 120000);

  test('a newer answer sent with a FAIL is the one a later skip hands on', async () => {
    const { start } = await startFixture('test "$answer" = "never"');
    const resume = await start({ command: `>>sv_first :: ${GATE_ID} --> sv_final` });
    expect(await resume({ user_response: 'older answer' })).toContain('Shipped Script — FAILED');
    await resume({ user_response: 'newer answer', ...FAIL });
    expect(await resume(FAIL)).toContain('Retry Limit Reached');
    expect(await resume({ gate_action: 'skip' })).toContain('SV-FINAL-BODY newer answer');
  }, 120000);

  test('a refused combined correction leaves evidence attached to the saved answer', async () => {
    const { start, checkedAnswers } = await startFixture('test "$answer" = "saved answer"');
    const resume = await start({ command: `>>sv_first :: ${GATE_ID} --> sv_final` });
    expect(await resume({ user_response: 'saved answer' })).toContain('Shipped Script — PASSED');
    expect(await resume({ user_response: 'bad correction', ...PASS })).toContain(
      'recorded a failing check'
    );
    expect(await resume(PASS)).toContain('SV-FINAL-BODY saved answer');
    expect(readFileSync(checkedAnswers, 'utf8')).toBe('saved answer\nbad correction\n');
  }, 120000);

  test.each(['FAIL', 'retry'] as const)(
    'checks the saved answer on a plain resume after %s',
    async (action) => {
      const { start, checkedAnswers } = await startFixture('test -f "$1.ready"');
      const ready = `${checkedAnswers}.ready`;
      const resume = await start({ command: `>>sv_first :: ${GATE_ID} --> sv_final` });
      writeFileSync(ready, 'ok');
      expect(await resume({ user_response: 'saved answer' })).toContain('Shipped Script — PASSED');
      await resume(FAIL);
      expect(await resume(PASS)).toContain('missing check results');
      if (action === 'retry') {
        unlinkSync(ready);
        expect(await resume()).toContain('Shipped Script — FAILED');
        expect(await resume(FAIL)).toContain('Retry Limit Reached');
        expect(await resume({ user_response: 'answer while exhausted' })).toContain(
          'Retry Limit Reached'
        );
        expect(await resume({ user_response: 'verdict while exhausted', ...PASS })).toContain(
          'is waiting for gate_action'
        );
        expect(await resume()).toContain('Retry Limit Reached');
        expect(await resume({ gate_action: 'retry' })).not.toContain('Shipped Script — PASSED');
        expect(await resume(PASS)).toContain('missing check results');
        writeFileSync(ready, 'ok');
      }
      const beforeResume = 'saved answer\n'.repeat(action === 'retry' ? 2 : 1);
      expect(readFileSync(checkedAnswers, 'utf8')).toBe(beforeResume);
      expect(await resume()).toContain('Shipped Script — PASSED');
      expect(await resume(PASS)).toContain('SV-FINAL-BODY saved answer');
      expect(readFileSync(checkedAnswers, 'utf8')).toBe(beforeResume + 'saved answer\n');
    },
    120000
  );

  test('a first answer sent at the retry limit is kept and checked once the review reopens', async () => {
    const { start, checkedAnswers } = await startFixture();
    const resume = await start({ command: `>>sv_first :: ${GATE_ID} --> sv_final` });
    await resume(FAIL);
    expect(await resume(FAIL)).toContain('Retry Limit Reached');
    expect(await resume({ user_response: 'answer at the limit' })).toContain('Retry Limit Reached');
    await resume({ gate_action: 'retry' });
    expect(readFileSync(checkedAnswers, 'utf8')).toBe('');
    expect(await resume()).toContain('Shipped Script — PASSED');
    expect(await resume(PASS)).toContain('SV-FINAL-BODY answer at the limit');
    expect(readFileSync(checkedAnswers, 'utf8')).toBe('answer at the limit\n');
  }, 120000);

  test.each([false, true])(
    'checks a mixed semantic review after an answer-only correction (inline verify: %s)',
    async (inline) => {
      const { start, checkedAnswers, marker, inlineCommand, call } = await startFixture();
      await call('resource_manager', {
        resource_type: 'gate',
        action: 'create',
        id: 'meaning',
        name: 'Meaning',
        type: 'validation',
        description: 'Review the meaning of the current answer',
        guidance: 'Review the meaning of this answer.',
        enforcement_mode: 'blocking',
        pass_criteria: [
          {
            type: 'semantic_evaluation',
            id: 'useful-answer',
            target: { kind: 'step_output' },
            question: 'Does the answer address the task?',
            result: { kind: 'boolean' },
            acceptance: { kind: 'equals', value: true },
            evidence_requirements: { min_items: 1 },
            allow_not_applicable: false,
          },
        ],
      });
      const verify = inline ? ` :: verify:"${inlineCommand}"` : '';
      const resume = await start({
        command: `>>sv_first :: ${GATE_ID} :: meaning${verify} --> sv_final`,
      });
      if (inline) writeFileSync(marker, 'ok');
      const first = await resume({ user_response: 'original answer' });
      expect(first).toContain('Shipped Script — PASSED');
      const previousVerdict = semanticVerdict(first, 'original answer');
      if (inline) {
        unlinkSync(marker);
        const held = await resume({ user_response: 'interrupted correction' });
        expect(held).toContain('Shell Verification FAILED');
        await resume();
        expect(readFileSync(checkedAnswers, 'utf8')).toBe('original answer\n');
        writeFileSync(marker, 'ok');
      }
      const corrected = await resume({ user_response: 'corrected answer' });
      expect(corrected).toContain('Shipped Script — PASSED');
      const currentVerdict = semanticVerdict(corrected, 'corrected answer');
      expect(currentVerdict.per_gate?.[0]?.evaluation?.binding.attempt_id).not.toBe(
        previousVerdict.per_gate?.[0]?.evaluation?.binding.attempt_id
      );
      expect(await resume({ gate_verdict: previousVerdict })).toContain(
        "Semantic report for 'meaning' refused"
      );
      expect(await resume(PASS)).toContain("Semantic gate 'meaning' needs");
      expect(await resume({ gate_verdict: currentVerdict })).toContain(
        'SV-FINAL-BODY corrected answer'
      );
      expect(readFileSync(checkedAnswers, 'utf8')).toBe('original answer\ncorrected answer\n');
    },
    120000
  );

  test('checks the resent answer after inline verification releases the step', async () => {
    const { start, checkedAnswers, marker, inlineCommand, authorReminder } = await startFixture(
      'test "$answer" = "corrected answer"'
    );
    await authorReminder();
    const resume = await start({
      command: `>>sv_first :: verify:"${inlineCommand}" --> sv_final`,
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
    // The reason is the script's missing result; the call is the one the typed check takes.
    expect(uncheckedVerdict).toContain('missing check results');
    expect(uncheckedVerdict).toContain('Send the whole corrected answer as `user_response`');
    expect(verdict).toContain('recorded a failing check');
    expect(review).toContain('Shipped Script — FAILED');
    expect(readFileSync(checkedAnswers, 'utf8')).toBe('resent answer\n');

    const corrected = await resume({ user_response: 'corrected answer' });
    expect(corrected).toContain('Shipped Script — PASSED');
    expect(readFileSync(checkedAnswers, 'utf8')).toBe('resent answer\ncorrected answer\n');

    unlinkSync(marker);
    await resume({ user_response: 'answer changed while inline verification is failing' });
    await resume();
    expect(await resume(pass)).toContain('missing check results');
    expect(readFileSync(checkedAnswers, 'utf8')).toBe('resent answer\ncorrected answer\n');

    writeFileSync(marker, 'ok');
    expect(await resume({ user_response: 'corrected answer' })).toContain(
      'Shipped Script — PASSED'
    );
    expect(await resume(pass)).toContain('SV-FINAL-BODY corrected answer');
  }, 120000);

  test('retains results from a registered script_tool for a separate PASS', async () => {
    const scriptId = 'e2e-verdict-check';
    const { start, call } = await startFixture(undefined, (workspace) => {
      const directory = path.join(workspace, 'resources', 'scripts', scriptId);
      mkdirSync(directory, { recursive: true });
      writeFileSync(
        path.join(directory, 'tool.yaml'),
        [
          `id: ${scriptId}`,
          'name: Verdict Check',
          'description: Return a passing tool verdict',
          'script: check.js',
          'runtime: node',
          'execution:',
          '  trigger: explicit',
          '  confirm: false',
          '',
        ].join('\n')
      );
      writeFileSync(
        path.join(directory, 'check.js'),
        "console.log(JSON.stringify({ passed: true, reason: 'script tool ran' }));\n"
      );
    });
    await call('resource_manager', {
      resource_type: 'gate',
      action: 'create',
      id: 'tool-check',
      name: 'Tool Check',
      description: 'Run the registered check',
      guidance: 'Use the tool result.',
      enforcement_mode: 'blocking',
      pass_criteria: [{ type: 'script_tool', script_tool_id: scriptId }],
    });
    const resume = await start({ command: '>>sv_first :: tool-check --> sv_final' });
    expect(await resume({ user_response: 'tool answer' })).toContain('script tool ran');
    expect(await resume(PASS)).toContain('SV-FINAL-BODY tool answer');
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
