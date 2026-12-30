// @lifecycle test - Each reply about a handed-off step can be obeyed as written, over Streamable HTTP.
/**
 * The handoff instructions and the review below them are written by different parts of the server.
 * These tests do what the handoff says, then what the reply to the saved result says, for each kind
 * of gate, and fail when the server refuses it. A judged step's report is sent as the failing form the
 * reply prints; no passing one is filled in. A new kind of gate is one more row in `GATES`.
 *
 * MEASURED on `05da2c0a3` (2026-12-30): a step judged by quoted evidence was told to send its
 * result "along with your ratified gate_verdict" and, lower down, "without a verdict"; sending
 * both was refused. After the result was saved, the reply handed the same step off again.
 */
import { afterEach, describe, expect, test } from '@jest/globals';

import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { createHermeticRoots } from './helpers/child-env.js';
import {
  getAvailablePort,
  killServer,
  ModernMcpClient,
  startServerWithHttp,
  waitForHealth,
} from './helpers/http-mcp-client.js';

type Call = (args: Record<string, unknown>, tool?: string) => Promise<string>;

const CHECK = 'sh -c grep -q GOOD';
const GATES: Record<string, string> = {
  hr_reminder: 'guidance: Keep it kind.\n',
  hr_check: `enforcement_mode: blocking
pass_criteria:
  - type: shell_verify
    shell_command: ["sh", "-c", "grep -q GOOD"]
    shell_stdin_source: agent_response
`,
  hr_judged: `enforcement_mode: blocking
guidance: Judge the answer.
pass_criteria:
  - type: semantic_evaluation
    id: kept
    target: { kind: step_output }
    question: Is it kept?
    evidence_requirements: { min_items: 1 }
    result: { kind: boolean }
    acceptance: { kind: equals, value: true }
    allow_not_applicable: false
`,
};
const PASS = { overall: 'PASS', rationale: 'reviewed' };
const RESULT_ALONE = 'in user_response alone, with no gate_verdict';
const CHECK_NOT_PASSED =
  "The sub-agent's result for step 2 is saved, but a check on it has not passed";
const RESULT_WITH_VERDICT = 'along with your ratified gate_verdict';

const chainIdOf = (text: string): string => {
  const match = /chain_id="(chain-[A-Za-z0-9_#-]+)"/.exec(text);
  if (match?.[1] === undefined) throw new Error(`no chain id in: ${text.slice(0, 400)}`);
  return match[1];
};
/** The headers a reply says an answer is graded on. */
const headersIn = (text: string): string[] =>
  [...text.matchAll(/^- `(## [^`]+)` \(/gm)].map((match) => match[1] ?? '');
const nextOf = (text: string): string =>
  text.split('\n').find((line) => line.startsWith('Next:')) ?? '';
const workerResult = (node: string, work = 'GOOD work.'): string =>
  `${work}\n\nHANDOFF RESULT\nnode: ${node}`;
/** The first sentence of a reply about a saved result. */
const savedLineOf = (text: string): string =>
  text.split('\n').find((line) => /^The sub-agent's result for step \d+ is saved/.test(line)) ?? '';
/** The verdict form a reply prints, sent back as a FAIL. */
const failingForm = (text: string): Record<string, unknown> => {
  const form = /gate_verdict=(\{\n[^]*?\n\})/.exec(text)?.[1];
  if (form === undefined) throw new Error(`no verdict form in: ${text.slice(0, 400)}`);
  return JSON.parse(form.replaceAll('true|false', 'false').replace('"PASS|FAIL"', '"FAIL"'));
};
const FRAMED = ['Context', 'Analysis', 'Goals', 'Execution', 'Evaluation', 'Refinement']
  .map((name) => `## ${name}\n\n${'GOOD and said plainly, at some length, here. '.repeat(6)}`)
  .join('\n\n');

describe('Streamable HTTP: replies about a handed-off step', () => {
  let teardown: Array<() => void | Promise<void>> = [];
  afterEach(async () => {
    for (const fn of teardown.reverse()) await fn();
    teardown = [];
  });

  /** `:: verify` command that passes while `marker` exists. */
  let marker = '';

  async function connect(): Promise<Call> {
    const roots = createHermeticRoots('handed-off-replies-e2e');
    marker = path.join(roots.root, 'check-passes');
    const workspace = path.join(roots.root, 'workspace');
    for (const [id, body] of Object.entries(GATES)) {
      const folder = path.join(workspace, 'resources/gates', id);
      mkdirSync(folder, { recursive: true });
      writeFileSync(
        path.join(folder, 'gate.yaml'),
        `id: ${id}\nname: ${id}\ndescription: e2e ${id}\ntype: validation\n${body}`
      );
    }
    const port = await getAvailablePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const proc = startServerWithHttp(port, {
      env: {
        HOME: roots.home,
        MCP_WORKSPACE: workspace,
        MCP_RUNTIME_ROOT: roots.runtimeRoot,
        MCP_SHELL_VERIFY_ALLOWLIST: `${CHECK}\ntest -f ${marker}`,
      },
    });
    teardown.push(roots.cleanup, () => killServer(proc));
    await waitForHealth(baseUrl, { timeout: 45000, interval: 200 });
    const client = new ModernMcpClient(baseUrl, 'handed-off-replies-e2e');
    let nextId = 1;
    const call: Call = async (args, tool = 'prompt_engine') => {
      const outcome = await client.callToolWithNotifications(tool, args, nextId++);
      const result = outcome.result as
        { content?: Array<{ text?: string }>; isError?: boolean } | undefined;
      const text = (result?.content ?? []).map((part) => part.text ?? '').join('\n');
      if (result?.isError === true) throw new Error(text);
      return text;
    };
    await author(call, 'hr_say', {});
    await author(call, 'hr_after', {
      user_message_template: 'After it: {{previous_step_output}}',
    });
    return call;
  }

  const author = (call: Call, id: string, more: Record<string, unknown>) =>
    call(
      {
        resource_type: 'prompt',
        action: 'create',
        id,
        category: 'general',
        name: id,
        description: `e2e ${id}`,
        user_message_template: 'Say it.',
        gate_configuration: { framework_gates: false, exclude: ['content-structure'] },
        ...more,
      },
      'resource_manager'
    );
  const handed = (gate: string) => ({
    promptId: 'hr_say',
    stepName: 'Handed',
    subagentModel: 'standard',
    inlineGateIds: [gate],
  });
  const plain = (stepName: string) => ({ promptId: 'hr_say', stepName });

  test('the result is accepted the way the handoff says to send it, for every kind of gate', async () => {
    const call = await connect();
    writeFileSync(marker, '');
    for (const gate of Object.keys(GATES)) {
      await author(call, `${gate}_first`, { chain_steps: [handed(gate), plain('After')] });
      await author(call, `${gate}_later`, {
        chain_steps: [plain('Before'), handed(gate), plain('After')],
      });
      const commands: Record<string, string> = {
        first: `>>${gate}_first`,
        later: `>>${gate}_later`,
        // The check typed on step one holds the run until it passes, so its release opens step two.
        checked: `>>hr_say :: verify:"test -f ${marker}" ==> hr_say :: ${gate} --> hr_say`,
      };
      for (const [place, command] of Object.entries(commands)) {
        const open = async (): Promise<string> => {
          const start = await call({ command });
          return place === 'first'
            ? start
            : await call({ chain_id: chainIdOf(start), user_response: 'Before is done.' });
        };
        const render = await open();
        const alone = render.includes(RESULT_ALONE);
        expect([gate, place, alone]).toEqual([gate, place, gate === 'hr_judged']);
        expect(render.includes(RESULT_WITH_VERDICT)).toBe(!alone);
        expect([gate, place, nextOf(render).includes('gate_verdict=')]).toEqual([
          gate,
          place,
          !alone,
        ]);
        // A reminder gate's verdict takes ids, so the handoff asks for them and names each one
        // once: under `Next:`, or in the review's own form when the step opens on its review.
        const reminded = gate === 'hr_reminder';
        expect([gate, place, nextOf(render).includes('"reminders"')]).toEqual([
          gate,
          place,
          reminded,
        ]);
        const inReview = render.includes('**Gate Review Required**');
        expect([gate, place, /^Reminders: .*`hr_reminder`/m.test(render)]).toEqual([
          gate,
          place,
          reminded && !inReview,
        ]);
        expect([gate, place, /^- `hr_reminder`: /m.test(render)]).toEqual([
          gate,
          place,
          reminded && inReview,
        ]);

        const node = place === 'checked' ? 'n2' : 'handed';
        const sent = { chain_id: chainIdOf(render), user_response: workerResult(node) };
        // `call` throws on a refusal, so obeying the instruction is the assertion.
        if (!alone) {
          expect(await call({ ...sent, gate_verdict: PASS })).not.toContain('HANDOFF:');
          continue;
        }
        // Control: the other way is refused, so the instruction had to choose.
        await expect(call({ ...sent, gate_verdict: PASS })).rejects.toThrow(/user_response alone/);
        expect(await call(sent)).toContain('gate_verdict={');
      }
    }
  }, 180000);

  test('a step you answer yourself is asked for the answer alone too, once a typed check passed', async () => {
    const call = await connect();
    writeFileSync(marker, '');
    const start = await call({
      command: `>>hr_say :: verify:"test -f ${marker}" --> hr_say :: hr_judged --> hr_say`,
    });
    const chain_id = chainIdOf(start);
    const render = await call({ chain_id, user_response: 'Said.' });
    expect(nextOf(render)).toContain('user_response=');
    expect(nextOf(render)).not.toContain('gate_verdict=');
    expect(await call({ chain_id, user_response: 'GOOD work.' })).toContain('gate_verdict={');
  }, 180000);

  test('a step whose result is saved asks for the verdict on it, not another handoff', async () => {
    const call = await connect();
    for (const gate of Object.keys(GATES)) {
      await author(call, `${gate}_saved`, { chain_steps: [handed(gate), plain('After')] });
      const render = await call({ command: `>>${gate}_saved` });
      // Control: the same words are in the reply that does hand the step off.
      expect(render).toContain('HANDOFF:');
      const review = await call({
        chain_id: chainIdOf(render),
        user_response: workerResult('handed'),
      });
      expect(review).toContain('gate_verdict={');
      expect([gate, review.includes('HANDOFF:'), review.includes('EXECUTION BRIEF')]).toEqual([
        gate,
        false,
        false,
      ]);
      expect([gate, /gate_verdict=/.test(nextOf(review)), nextOf(review)]).toEqual([
        gate,
        true,
        expect.not.stringContaining('user_response'),
      ]);
      expect(nextOf(review).includes('"reminders"')).toBe(gate === 'hr_reminder');
      // Obeying that line moves the run on. A judged step's line points at a report to fill in.
      if (gate !== 'hr_judged') {
        const moved = await call({ chain_id: chainIdOf(render), gate_verdict: PASS });
        expect([gate, moved.includes('Progress 2/2')]).toEqual([gate, true]);
      }
    }
  }, 180000);

  test('a saved result whose typed check fails is corrected, whatever else grades the step', async () => {
    const call = await connect();
    for (const gate of ['', ...Object.keys(GATES)]) {
      writeFileSync(marker, '');
      const typed = gate === '' ? '' : ` :: ${gate}`;
      const start = await call({
        command: `>>hr_say ==> hr_say${typed} :: verify:"test -f ${marker}" --> hr_say`,
      });
      const chain_id = chainIdOf(start);
      const render = await call({ chain_id, user_response: 'Said.' });
      expect(render).toContain('HANDOFF:');
      expect(render).toContain(`Check: \`test -f ${marker}\` runs on`);
      rmSync(marker);
      expect(await call({ chain_id, user_response: workerResult('n2') })).toContain('FAILED');

      // Asking where the run stands renders the step again.
      const again = await call({ chain_id });
      expect([gate, again]).toEqual([gate, expect.stringContaining(CHECK_NOT_PASSED)]);
      expect(again).not.toMatch(/HANDOFF:|EXECUTION BRIEF|Handoff via|subagent_type/);
      expect(nextOf(again)).toContain(
        'user_response="<the whole corrected answer, ending with HANDOFF RESULT and node: n2>"'
      );
      expect(nextOf(again)).not.toContain('gate_verdict');

      writeFileSync(marker, '');
      const corrected = await call({ chain_id, user_response: workerResult('n2') });
      expect([gate, corrected.includes(CHECK_NOT_PASSED)]).toEqual([gate, false]);
      // It passed, and what is owed now is a verdict or the next step: nothing for it to run on.
      expect([gate, corrected.includes('Check: `')]).toEqual([gate, false]);
      expect([gate, corrected.includes(gate === '' ? 'Progress 3/3' : 'gate_verdict={')]).toEqual([
        gate,
        true,
      ]);
    }
  }, 180000);

  test('a typed check with no attempts left is answered with one of the two moves it names', async () => {
    const call = await connect();
    for (const gate of ['', 'hr_reminder', 'hr_check']) {
      for (const action of ['retry', 'skip']) {
        writeFileSync(marker, '');
        const typed = gate === '' ? '' : ` :: ${gate}`;
        const start = await call({
          command: `>>hr_say ==> hr_say${typed} :: verify:"test -f ${marker}" max:1 --> hr_say`,
        });
        const chain_id = chainIdOf(start);
        await call({ chain_id, user_response: 'Said.' });
        rmSync(marker);
        const failed = await call({ chain_id, user_response: workerResult('n2') });
        expect(failed).toContain('Maximum Attempts Reached');

        // Asking where the run stands shows the check again, never a second handoff.
        const again = await call({ chain_id });
        expect(again).toContain('Maximum Attempts Reached');
        expect(again).toContain('`gate_action: "retry"` or `gate_action: "skip"`');
        expect(again).not.toMatch(/HANDOFF:|EXECUTION BRIEF|Handoff via|`user_response`/);

        writeFileSync(marker, '');
        const moved = await call({ chain_id, gate_action: action });
        // Retry reopens the check for a corrected result; skip goes on without it.
        const reply =
          action === 'retry' ? await call({ chain_id, user_response: workerResult('n2') }) : moved;
        expect([gate, action, reply.includes('Maximum Attempts Reached')]).toEqual([
          gate,
          action,
          false,
        ]);
        expect([gate, action, reply]).toEqual([
          gate,
          action,
          expect.stringContaining(gate === '' ? 'Progress 3/3' : 'review that result'),
        ]);
        if (gate === '') continue;
        // Obeying the `Next:` line of that reply: the verdict alone moves the run on.
        expect(nextOf(reply)).not.toContain('user_response');
        const passed = await call({ chain_id, gate_verdict: PASS });
        expect([gate, action, passed.includes('Progress 3/3')]).toEqual([gate, action, true]);
      }
    }
  }, 180000);

  test('a review reopened over a check with no attempts left says the check comes first', async () => {
    const call = await connect();
    writeFileSync(marker, '');
    const start = await call({
      command: `>>hr_say ==> hr_say :: hr_reminder :: verify:"test -f ${marker}" max:1 --> hr_say`,
    });
    const chain_id = chainIdOf(start);
    await call({ chain_id, user_response: 'Said.' });
    rmSync(marker);
    const poor = { overall: 'FAIL', rationale: 'poor' };
    await call({ chain_id, user_response: workerResult('n2'), gate_verdict: poor });
    let spent = '';
    for (let i = 0; i < 5 && !spent.includes('Review Retry Limit Reached'); i++) {
      spent = await call({ chain_id, gate_verdict: poor });
    }
    expect(spent).toContain('Maximum Attempts Reached');

    const reopened = await call({ chain_id, gate_action: 'retry' });
    expect(savedLineOf(reopened)).toContain('has no attempts left');
    expect(savedLineOf(reopened)).not.toContain('user_response');
    expect(nextOf(reopened)).toContain('gate_action="retry" | gate_action="skip"');
    // Obeying it: the second retry is the check's, which then takes a corrected result.
    expect(await call({ chain_id, gate_action: 'retry' })).toContain('Attempts Reset');
    writeFileSync(marker, '');
    const corrected = await call({ chain_id, user_response: workerResult('n2') });
    expect(corrected).not.toContain('Verification FAILED');
    const moved = await call({ chain_id, gate_verdict: PASS });
    expect(moved).toContain('Progress 3/3');
  }, 180000);

  /** Run to step 2, handed off with `gate`, and save `result` for it. */
  const saveResult = async (call: Call, command: string, result: string) => {
    const chain_id = chainIdOf(await call({ command }));
    await call({ chain_id, user_response: FRAMED });
    return { chain_id, saved: await call({ chain_id, user_response: workerResult('n2', result) }) };
  };

  test('after a FAIL and a correction, the reply asks for nothing the review would drop', async () => {
    const call = await connect();
    for (const gate of Object.keys(GATES)) {
      const command = `>>hr_say ==> hr_say :: ${gate} --> hr_after`;
      const { chain_id, saved } = await saveResult(call, command, 'GOOD but poor.');
      const failed = await call({ chain_id, gate_verdict: failingForm(saved) });
      expect([gate, savedLineOf(failed)]).toEqual([gate, expect.stringContaining('did not pass')]);
      const first = { chain_id, user_response: workerResult('n2', 'GOOD FIRST-FIX.') };
      const corrected = await call(first);

      const asked = savedLineOf(corrected);
      expect([gate, asked]).toEqual([gate, expect.not.stringContaining('did not pass')]);
      expect(nextOf(corrected)).toContain('gate_verdict=');
      expect(nextOf(corrected).includes('user_response')).toBe(asked.includes('user_response'));
      expect([gate, asked.includes('user_response')]).toEqual([gate, gate !== 'hr_judged']);
      if (gate === 'hr_judged') continue;
      // Obeying it with a second correction: that one, not the first, reaches the next step.
      expect(asked).toContain('in the same call');
      const second = { chain_id, user_response: workerResult('n2', 'GOOD SECOND-FIX.') };
      const moved = await call({ ...second, gate_verdict: PASS });
      expect([gate, moved]).toEqual([gate, expect.stringContaining('After it: GOOD SECOND-FIX.')]);
    }
  }, 180000);

  test('a result with missing sections is corrected the way its first sentence says', async () => {
    const call = await connect();
    await author(call, 'hr_framed', {
      gate_configuration: { exclude: ['content-structure', 'framework-compliance'] },
    });
    for (const gate of Object.keys(GATES)) {
      const command = `^CAGEERF >>hr_say ==> hr_framed :: ${gate} --> hr_after`;
      const { chain_id, saved } = await saveResult(call, command, 'GOOD but short.');
      const asked = savedLineOf(saved);
      expect([gate, asked]).toEqual([gate, expect.stringContaining('lists missing sections')]);
      const fixed = { chain_id, user_response: workerResult('n2', FRAMED) };
      if (gate !== 'hr_judged') {
        expect(asked).toContain('in the same call');
        const moved = await call({ ...fixed, gate_verdict: PASS });
        expect([gate, moved]).toEqual([gate, expect.stringContaining('After it: ## Context')]);
        continue;
      }
      // A judged step takes the corrected result alone; the report on it follows.
      expect(asked).toContain('with no gate_verdict');
      expect(nextOf(saved)).toContain('ending with HANDOFF RESULT and node: n2>"');
      expect(nextOf(saved)).not.toContain('gate_verdict');
      const kept = await call(fixed);
      expect(kept).toMatch(/output under review:\n`+\n## Context/);
      expect(savedLineOf(kept)).not.toContain('user_response');
    }
  }, 180000);

  test('a review reopened with retry asks for a call it accepts, for every kind of gate', async () => {
    const call = await connect();
    for (const gate of ['hr_reminder', 'hr_check']) {
      const command = `>>hr_say ==> hr_say :: ${gate} --> hr_after`;
      const { chain_id } = await saveResult(call, command, 'GOOD but poor.');
      const poor = { chain_id, user_response: workerResult('n2', 'GOOD but poor.') };
      let reply = '';
      for (let i = 0; i < 5 && !reply.includes('Retry Limit Reached'); i++) {
        reply = await call({ ...poor, gate_verdict: { overall: 'FAIL', rationale: 'poor' } });
      }
      const reopened = await call({ chain_id, gate_action: 'retry' });
      expect(nextOf(reopened)).toContain('gate_verdict=');
      expect(nextOf(reopened).includes('user_response')).toBe(
        savedLineOf(reopened).includes('user_response')
      );
      const next = nextOf(reopened).includes('user_response')
        ? { user_response: workerResult('n2', 'GOOD at last.') }
        : {};
      const moved = await call({ chain_id, ...next, gate_verdict: PASS });
      expect([gate, moved.includes('Progress 3/3')]).toEqual([gate, true]);
    }
  }, 180000);

  test('the brief lists the headers the result is graded on, and a result without them is not redone', async () => {
    const call = await connect();
    // The first step opts out of the framework; the handed-off one keeps it and has no other gate.
    await author(call, 'hr_framed', {
      gate_configuration: { exclude: ['content-structure', 'framework-compliance'] },
    });
    const start = await call({ command: '^CAGEERF >>hr_say ==> hr_framed' });
    const render = await call({ chain_id: chainIdOf(start), user_response: 'Said.' });
    expect(render).toContain('HANDOFF:');
    // A step with a gate opens on its review, which is a second place the brief is put together.
    await author(call, 'hr_framed_gated', {
      chain_steps: [{ ...handed('hr_check'), promptId: 'hr_framed' }, plain('After')],
    });
    const gated = await call({ command: '^CAGEERF >>hr_framed_gated' });
    for (const reply of [render, gated]) {
      const [brief, outside] = reply.split('END EXECUTION BRIEF');
      expect(headersIn(brief ?? '').length).toBeGreaterThan(0);
      expect(headersIn(outside ?? '')).toEqual([]);
    }

    const held = await call({ chain_id: chainIdOf(render), user_response: workerResult('n2') });
    expect(held).toContain('Structural Review Required');
    expect(held).toContain('result for step 2 is saved, but its review lists missing sections.');
    // The last step's review form is its whole call to action, so it has no `Next:` line (R96).
    expect(held).toMatch(
      /^user_response="<the whole corrected answer>\s+HANDOFF RESULT\nnode: n2"$/m
    );
    expect(nextOf(held)).toBe('');
    expect(held).not.toContain('HANDOFF:');
    expect(held).not.toContain('EXECUTION BRIEF');
  }, 180000);

  test('a cancelled run does not count a handed-off step whose worker never reported', async () => {
    const call = await connect();
    await author(call, 'hr_cancelled', {
      chain_steps: [
        { promptId: 'hr_say', stepName: 'Handed', await: 'run' },
        plain('Middle'),
        plain('Last'),
      ],
    });
    const neverReported = 'Step 1 was handed off and its worker never reported.';
    for (const reported of [false, true]) {
      const chain_id = chainIdOf(await call({ command: '>>hr_cancelled' }));
      await call({ chain_id });
      if (reported) await call({ chain_id, user_response: workerResult('handed') });
      await call({ chain_id, user_response: 'Middle is done.' });
      await call({ chain_id, gate_action: 'abort' });

      const reply = await call({ chain_id, user_response: 'A late answer.' });
      expect(reply).toContain('Chain run was cancelled.');
      expect(reply).toContain(reported ? 'Steps: 2/3' : 'Steps: 1/3');
      expect(reply.includes(neverReported)).toBe(!reported);
    }
  }, 180000);

  test('the resume line of a detached step does not ask for the result first', async () => {
    const call = await connect();
    await author(call, 'hr_detached', {
      chain_steps: [{ promptId: 'hr_say', stepName: 'Handed', await: 'run' }, plain('After')],
    });
    const render = await call({ command: '>>hr_detached' });
    expect(render).toContain('Do NOT wait for the sub-agent');
    const next = nextOf(render);
    expect(next).toContain('without waiting for it');
    expect(next).not.toContain('user_response');
    // Obeying that line moves the run on.
    expect(await call({ chain_id: chainIdOf(render) })).toContain('Progress 2/2');
  }, 180000);
});
