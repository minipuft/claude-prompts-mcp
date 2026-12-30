// @lifecycle test - P6.26 / R29 and P6.44 / R24: a step under a pending shell check is held until the check passes or is skipped, over Streamable HTTP.
/**
 * MEASURED 2026-09-24 on `04b11390`: `>>quick_decision … :: verify:"test -f M"` with M absent.
 * Stage 16 captured the step's answer and advanced the run before stage 17 ran the check, so
 * each bounced reply still moved the chain and announced `step_complete`, and the reply that
 * finally passed landed on a later step than the one it fixed.
 *
 * Now (R29) the pending check holds its step as an open gate review does: the capture records
 * the answer and moves nothing, a bounce announces nothing, and the call whose check passes
 * moves the run past the held step with one `step_complete`. `gate_action: "skip"` on an
 * exhausted check releases the same hold (R24), and is refused by name with no answer to skip
 * past (P6.44).
 *
 * MEASURED 2026-09-25 on `5c6027f3`: an inline `:: verify:` was armed once, when the run was
 * created, and cleared on its first pass, so every step after the first held one ran unchecked —
 * step 2 answered with the marker deleted advanced with the command never run.
 *
 * Now a check typed on a prompt that is itself a chain grades EVERY step's answer: once a pass or a
 * skip releases step N and the run stands on a later step, the check is pending again for it with
 * a fresh attempt budget, and the run completes only when the last step's check passes (P6.52).
 * One typed after an arrow step grades that step only (`gate-grades-its-own-step.e2e.test.ts`).
 *
 * MEASURED 2026-09-25 on `253f91a5` (authored chain, one blocking gate per step): a check that
 * passed while the step's own review was open left the step to that review and was cleared, not
 * re-armed, so the review's PASS moved the run onto step 3 and step 3's answer completed the run
 * with the marker deleted and the command never run. The release also read only the step's own
 * review, while R14 lets an EARLIER node's open review hold a step.
 *
 * Now (P6.53) the release asks the one hold derivation the capture asks (`reviewHolding`), and a
 * step left to a review keeps the check armed for the next answer: an armed check holds only the
 * answer captured on the call, so the review's verdict moves the step and the next answer is
 * checked.
 *
 * MEASURED 2026-09-25 on `92d21842` (authored chain): with step 1's review exhausted and its check
 * at 2/5, one `gate_action: "skip"` skipped the review in stage 16 and then released the check in
 * stage 17 — one call, two actions, and the check skipped with attempts left.
 *
 * Now (P6.56) one call acts once: a `gate_action` the step's exhausted review answered is not
 * applied to the check too. The check keeps holding the step and the reply names it; the pass
 * that later releases the step announces it `failed`, the skip the review recorded (P6.54).
 *
 * MEASURED 2026-09-25 on `8b78f196` (authored chain): the call on which step 2's FAIL opened its
 * review while the check passed replied `Error: Execution results missing before formatting`.
 * `>>sv_chain :: verify:"…"` parses as a single command with no chain steps (the symbolic
 * builder does not expand a chain prompt's steps), so stage 18 skipped its render for the open
 * review and stage 20, which renders a review only as a chain step, had none to render.
 *
 * Now (P6.69) stage 18 leaves a pending review to stage 20 only when there are chain steps for it
 * to render, and otherwise renders the command itself, which the formatter closes with the
 * review's verdict request.
 *
 * MEASURED 2026-09-25 on `7b066e58`: the same call's run state held `commandType "single"`, no
 * `steps`, and a review of `n2` with `gateIds: []`; step 2 rendered `chain` (the chain prompt's
 * own template), not `BODY-sv_b`, and `>>sv_chain :: "extra criterion"` did the same.
 *
 * Now (P6.74) a chain prompt named with an operator runs its declared steps through the one
 * projection a bare `>>sv_chain` uses: step 2 renders its own template and its FAIL opens a review
 * of the step's `sv-block` gate. Every `quick_decision` case above now runs quick_decision's three
 * step prompts rather than its own template three times.
 *
 * MEASURED 2026-10-21 (README hero take, `>>implement_feature … :: verify:"npm test" --> >>review`):
 * a step whose request gate targets it, answered with `user_response` and `gate_verdict` in one
 * call, ran the check, passed it, and replied with the review of the SAME step. The verdict
 * cleared the review the step rendered with, the pending check held the advance, and the capture
 * then opened a second review on the node it had not left; the next call spent a second verdict.
 *
 * Now (chain-step-gates row 2.3) a verdict that graded a step the check holds leaves that step
 * with no review of its own: the one call advances once, and a failing check still refuses.
 */
import { afterEach, describe, expect, test } from '@jest/globals';

import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { createHermeticRoots } from './helpers/child-env.js';
import { cageerfAnswer } from './helpers/cageerf-answer.js';
import {
  getAvailablePort,
  killServer,
  ModernMcpClient,
  startServerWithHttp,
  waitForHealth,
  type StreamNotification,
} from './helpers/http-mcp-client.js';

const STEP_COMPLETE = 'notifications/chain/step_complete';
const CHAIN_COMPLETE = 'notifications/chain/complete';
const PASS = { overall: 'PASS', rationale: 'three options with tradeoffs' };
const FAIL = { overall: 'FAIL', rationale: 'the step misses its gate' };
/** Opted out of the default gates, so each step carries exactly the one blocking gate below. */
const OPT_OUT = { exclude: ['content-structure'], framework_gates: false };

interface ToolOutcome {
  text: string;
  methods: string[];
  /** The `status` of each `step_complete` on this call, in order. */
  stepStatuses: unknown[];
}

type Call = (args: Record<string, unknown>) => Promise<ToolOutcome>;

const count = (outcome: ToolOutcome, method: string): number =>
  outcome.methods.filter((m) => m === method).length;

describe('Streamable HTTP: a step under a pending shell check is held', () => {
  let teardown: Array<() => void | Promise<void>> = [];
  afterEach(async () => {
    for (const fn of teardown.reverse()) await fn();
    teardown = [];
  });

  /** Start `quick_decision` with an inline verification of `marker`, which the caller controls. */
  async function startVerifiedChain(
    markerPresent: boolean,
    verifyOptions = '',
    opening: {
      prompt?: string;
      user_response?: string;
      authored?: boolean;
      /** Request gates sent with the opening call, e.g. one targeting step 1. */
      gates?: Array<Record<string, unknown>>;
    } = {}
  ): Promise<{
    call: Call;
    raw: Call;
    start: ToolOutcome;
    marker: string;
    command: string;
    runs: () => number;
  }> {
    const roots = createHermeticRoots('shell-hold-e2e');
    teardown.push(roots.cleanup);
    const workspace = path.join(roots.root, 'workspace');
    mkdirSync(workspace, { recursive: true });
    const marker = path.join(roots.root, 'verified');
    if (markerPresent) writeFileSync(marker, 'ok');
    // The check logs one line per run, so a test can count how often the command ran
    const runLog = path.join(roots.root, 'runs.log');
    const script = path.join(roots.root, 'check.sh');
    writeFileSync(script, `echo run >> "${runLog}"\ntest -f "${marker}"\n`);
    const runs = (): number =>
      existsSync(runLog) ? readFileSync(runLog, 'utf8').split('\n').filter(Boolean).length : 0;
    const port = await getAvailablePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const proc = startServerWithHttp(port, {
      env: {
        HOME: roots.home,
        MCP_WORKSPACE: workspace,
        MCP_RUNTIME_ROOT: roots.runtimeRoot,
        MCP_SHELL_VERIFY_ALLOWLIST: 'UNSAFE_ALLOW_ALL',
      },
    });
    teardown.push(() => killServer(proc));
    await waitForHealth(baseUrl, { timeout: 45000, interval: 200 });
    const client = new ModernMcpClient(baseUrl, 'shell-hold-e2e');
    let nextId = 1;
    const raw: Call = async (args) => {
      const outcome = await client.callToolWithNotifications('prompt_engine', args, nextId++);
      const result = outcome.result as { content?: Array<{ text?: string }> } | undefined;
      return {
        text: (result?.content ?? []).map((part) => part.text ?? '').join('\n'),
        methods: outcome.notifications.map((n: StreamNotification) => n.method),
        stepStatuses: outcome.notifications
          .filter((n: StreamNotification) => n.method === STEP_COMPLETE)
          .map((n: StreamNotification) => n.params['status']),
      };
    };
    if (opening.authored === true) await authorBlockingChain(client, () => nextId++);
    const prompt =
      opening.prompt ??
      (opening.authored === true ? 'sv_chain' : 'quick_decision topic:"pick a database"');
    const command = `>>${prompt} :: verify:"sh ${script}"${verifyOptions}`;
    const start = await raw({
      command,
      ...(opening.user_response === undefined ? {} : { user_response: opening.user_response }),
      ...(opening.gates === undefined ? {} : { gates: opening.gates }),
    });
    const chainId = /chain_id[=:] ?"(chain-[A-Za-z0-9_#-]+)"/.exec(start.text)?.[1];
    if (chainId === undefined) throw new Error(`no chain id in: ${start.text.slice(0, 400)}`);
    return {
      call: (args) => raw({ chain_id: chainId, ...args }),
      raw,
      start,
      marker,
      command,
      runs,
    };
  }

  /**
   * `sv_chain`: three authored steps, each carrying one gate declared `enforcement_mode:
   * blocking`, so a FAIL opens a review that holds the step. `quick_decision`'s steps carry only
   * the defaults (`content-structure`, `framework-compliance`, measured 2026-09-25 under P6.74).
   */
  async function authorBlockingChain(client: ModernMcpClient, id: () => number): Promise<void> {
    const author = async (args: Record<string, unknown>): Promise<void> => {
      const outcome = await client.callToolWithNotifications('resource_manager', args, id());
      const result = outcome.result as { isError?: boolean; content?: unknown } | undefined;
      if (result?.isError === true) throw new Error(JSON.stringify(result.content));
    };
    await author({
      resource_type: 'gate',
      action: 'create',
      id: 'sv-block',
      name: 'sv-block',
      description: 'blocking e2e gate',
      guidance: 'GUIDANCE-sv-block',
      enforcement_mode: 'blocking',
    });
    for (const id of ['sv_a', 'sv_b']) {
      await author({
        resource_type: 'prompt',
        action: 'create',
        id,
        category: 'general',
        name: id,
        description: `e2e step ${id}`,
        user_message_template: `BODY-${id}`,
        gate_configuration: OPT_OUT,
      });
    }
    await author({
      resource_type: 'prompt',
      action: 'create',
      id: 'sv_chain',
      category: 'general',
      name: 'sv_chain',
      description: 'e2e chain with a blocking gate on every step',
      user_message_template: 'chain',
      gate_configuration: OPT_OUT,
      chain_steps: [
        { promptId: 'sv_a', stepName: 'A', inlineGateIds: ['sv-block'] },
        { promptId: 'sv_b', stepName: 'B', inlineGateIds: ['sv-block'] },
        { promptId: 'sv_a', stepName: 'C', inlineGateIds: ['sv-block'] },
      ],
    });
  }

  const answer = (call: Call, label: string): Promise<ToolOutcome> =>
    call({ user_response: cageerfAnswer(label), gate_verdict: PASS });

  /**
   * MEASURED 2026-09-25 (P6.74): the steps now run, and each carries its own review gates
   * (quick_decision's steps inherit the defaults; `sv_chain`'s carry `sv-block`), so an answer the
   * check releases still needs its verdict, and a skip that releases the check leaves the step's
   * review open for one. Under the single-prompt shape nothing reviewed a verdict-less answer.
   */
  const fixedAnswer = (call: Call, text: string): Promise<ToolOutcome> =>
    call({ user_response: text, gate_verdict: PASS });

  /** A skip released the check; the step's review takes the verdict that moves it. */
  async function skipThenPass(call: Call, skipArgs: Record<string, unknown> = {}) {
    const skipped = await call({ gate_action: 'skip', ...skipArgs });
    expect(skipped.text).toContain('Gate Review Required');
    expect(skipped.text).not.toContain('Shell Verification');
    expect(count(skipped, STEP_COMPLETE)).toBe(0);
    const passed = await call({ gate_verdict: PASS });
    return { skipped, passed };
  }

  test('P6.26 (a): a bounced step stays put; the passing call moves it once', async () => {
    const { call, marker } = await startVerifiedChain(false);

    const bounced = await answer(call, 'Step 1');
    expect(bounced.text).toContain('Shell Verification FAILED');
    expect(count(bounced, STEP_COMPLETE)).toBe(0);

    const stillFailing = await call({ user_response: 'not fixed yet' });
    expect(stillFailing.text).toContain('Shell Verification FAILED');
    expect(count(stillFailing, STEP_COMPLETE)).toBe(0);

    writeFileSync(marker, 'ok');
    const fixed = await answer(call, 'fixed');
    expect(fixed.text).not.toContain('Shell Verification FAILED');
    expect(fixed.text).toContain('Progress 2/3');
    expect(count(fixed, STEP_COMPLETE)).toBe(1);
  }, 180000);

  test('P6.26 (b) control: with the check passing, each step advances with one step_complete', async () => {
    const { call } = await startVerifiedChain(true);
    const seen: number[] = [];
    for (const step of [1, 2]) {
      const answered = await answer(call, `Step ${step}`);
      expect(answered.text).not.toContain('Shell Verification FAILED');
      expect(answered.text).toContain(`Progress ${step + 1}/3`);
      seen.push(count(answered, STEP_COMPLETE));
    }
    expect(seen).toEqual([1, 1]);
  }, 180000);

  test('P6.26 (c): once the held step is released, each later answer is checked and the last completes the run once', async () => {
    const { call, marker, runs } = await startVerifiedChain(false);
    const first = await answer(call, 'Step 1');
    expect(first.text).toContain('Shell Verification FAILED');
    writeFileSync(marker, 'ok');
    expect(count(await answer(call, 'fixed'), STEP_COMPLETE)).toBe(1);
    await answer(call, 'Step 2');
    const last = await answer(call, 'Step 3');
    expect(last.text).toContain('Chain complete');
    expect(count(last, CHAIN_COMPLETE)).toBe(1);
    // Two runs on step 1, then one per later step (R32)
    expect(runs()).toBe(4);
  }, 180000);

  test('P6.52 (a): the check stands again for step 2, and a failing step-2 answer bounces', async () => {
    const { call, marker, runs } = await startVerifiedChain(false);
    expect((await answer(call, 'Step 1')).text).toContain('Shell Verification FAILED');
    expect(runs()).toBe(1);

    writeFileSync(marker, 'ok');
    const released = await answer(call, 'fixed');
    expect(released.text).toContain('Progress 2/3');
    expect(count(released, STEP_COMPLETE)).toBe(1);
    expect(runs()).toBe(2);

    unlinkSync(marker);
    const bounced = await answer(call, 'Step 2');
    expect(bounced.text).toContain('Shell Verification FAILED (Attempt 1/5)');
    expect(count(bounced, STEP_COMPLETE)).toBe(0);
    expect(count(bounced, CHAIN_COMPLETE)).toBe(0);
    expect(runs()).toBe(3);

    writeFileSync(marker, 'ok');
    const passed = await answer(call, 'fixed step 2');
    expect(passed.text).toContain('Progress 3/3');
    expect(count(passed, STEP_COMPLETE)).toBe(1);
    expect(runs()).toBe(4);

    const last = await answer(call, 'Step 3');
    expect(last.text).toContain('Chain complete');
    expect(count(last, CHAIN_COMPLETE)).toBe(1);
    expect(runs()).toBe(5);
  }, 180000);

  test('P6.52 (b) control: with the check passing, each answer runs it once and advances', async () => {
    const { call, runs } = await startVerifiedChain(true);
    const completions: number[] = [];
    for (const step of [1, 2, 3]) {
      const answered = await answer(call, `Step ${step}`);
      expect(answered.text).not.toContain('Shell Verification FAILED');
      expect(runs()).toBe(step);
      completions.push(count(answered, CHAIN_COMPLETE));
    }
    expect(completions).toEqual([0, 0, 1]);
  }, 180000);

  test('P6.52 (c): skip on an exhausted step-1 check arms step 2 with a fresh budget', async () => {
    const { call, runs } = await startVerifiedChain(false, ' max:2');
    await answer(call, 'Step 1');
    const spent = await call({ user_response: cageerfAnswer('Step 1 again') });
    expect(spent.text).toContain('Maximum Attempts Reached');
    expect((await skipThenPass(call)).passed.text).toContain('Progress 2/3');
    expect(runs()).toBe(2);

    const step2 = await answer(call, 'Step 2');
    expect(step2.text).toContain('Shell Verification FAILED (Attempt 1/2)');
    expect(step2.text).not.toContain('Maximum Attempts Reached');
    expect(count(step2, STEP_COMPLETE)).toBe(0);
    expect(runs()).toBe(3);
  }, 180000);

  test('P6.44 (a): skip on an exhausted check accepts the captured answer and advances', async () => {
    const { call } = await startVerifiedChain(false, ' max:2');
    await answer(call, 'Step 1');
    const escalated = await call({ user_response: cageerfAnswer('Step 1 again') });
    expect(escalated.text).toContain('Maximum Attempts Reached');
    expect(count(escalated, STEP_COMPLETE)).toBe(0);

    const { passed } = await skipThenPass(call);
    expect(passed.text).toContain('Progress 2/3');
    expect(count(passed, STEP_COMPLETE)).toBe(1);
  }, 180000);

  test('P6.44 (b) control: retry on an exhausted check resets attempts and keeps the step', async () => {
    const { call } = await startVerifiedChain(false, ' max:2');
    await answer(call, 'Step 1');
    await call({ user_response: 'still missing' });

    const retried = await call({ gate_action: 'retry' });
    expect(retried.text).toContain('Next run:** attempt 1/2');
    expect(count(retried, STEP_COMPLETE)).toBe(0);
  }, 180000);

  test('P6.44 (c): skip with no captured answer is refused by name', async () => {
    const { raw, command } = await startVerifiedChain(false);
    const refused = await raw({ command, gate_action: 'skip' });
    expect(refused.text).toContain('nothing to skip past on step 1; answer it first');
    expect(count(refused, STEP_COMPLETE)).toBe(0);
  }, 180000);

  test('P6.27 (a): the render call runs no command and spends no attempt', async () => {
    const { start, call, runs } = await startVerifiedChain(false);
    expect(start.text).not.toContain('Shell Verification FAILED');
    expect(start.text).toContain('Progress 1/3');
    expect(runs()).toBe(0);

    // The check the render saved survives to the first answer, which runs it as attempt 1/5
    const bounced = await answer(call, 'Step 1');
    expect(bounced.text).toContain('Shell Verification FAILED (Attempt 1/5)');
    expect(count(bounced, STEP_COMPLETE)).toBe(0);
  }, 180000);

  test('P6.27 (b) control: the reply call runs the check once', async () => {
    const { call, runs } = await startVerifiedChain(true);
    const answered = await answer(call, 'Step 1');
    expect(answered.text).toContain('Progress 2/3');
    expect(runs()).toBe(1);
  }, 180000);

  test('P6.57 (a): a render call carrying an answer runs no command and holds step 1', async () => {
    const { start, call, runs } = await startVerifiedChain(false, '', {
      user_response: cageerfAnswer('Step 1'),
    });
    expect(start.text).not.toContain('Shell Verification FAILED');
    expect(start.text).toContain('Progress 1/3');
    expect(count(start, STEP_COMPLETE)).toBe(0);
    expect(runs()).toBe(0);

    // Control: the next answering resume runs the check once, at the first attempt
    const answered = await answer(call, 'Step 1');
    expect(answered.text).toContain('Shell Verification FAILED (Attempt 1/5)');
    expect(runs()).toBe(1);
  }, 180000);

  test('P6.57 (b): a passing check is not spent on the render; the first answer runs it', async () => {
    const { start, call, runs } = await startVerifiedChain(true, '', {
      user_response: cageerfAnswer('Step 1'),
    });
    expect(start.text).toContain('Progress 1/3');
    expect(runs()).toBe(0);

    const answered = await answer(call, 'Step 1');
    expect(answered.text).toContain('Progress 2/3');
    expect(runs()).toBe(1);
  }, 180000);

  test('P6.57 (c): a single prompt opens a run too, so its render with an answer runs nothing', async () => {
    const { start, call, runs } = await startVerifiedChain(false, '', {
      prompt: 'minimal_prompt',
      user_response: 'my answer',
    });
    expect(start.text).not.toContain('Shell Verification FAILED');
    expect(runs()).toBe(0);

    const answered = await call({ user_response: 'my answer' });
    expect(answered.text).toContain('Shell Verification FAILED (Attempt 1/5)');
    expect(runs()).toBe(1);
  }, 180000);

  test('P6.32 (a): an answer after the attempts are spent re-renders the escalation, runs nothing', async () => {
    const { call, runs } = await startVerifiedChain(false, ' max:2');
    await answer(call, 'Step 1');
    await call({ user_response: 'still missing' });
    expect(runs()).toBe(2);

    const again = await call({ user_response: 'one more try' });
    expect(again.text).toContain('Maximum Attempts Reached');
    expect(again.text).toContain('**Last run:** attempt 2/2');
    expect(count(again, STEP_COMPLETE)).toBe(0);
    expect(runs()).toBe(2);
  }, 180000);

  test('P6.32 (b) control: retry resets to 0/N and the next answer runs the check', async () => {
    const { call, runs } = await startVerifiedChain(false, ' max:2');
    await answer(call, 'Step 1');
    await call({ user_response: 'still missing' });
    expect((await call({ gate_action: 'retry' })).text).toContain('Next run:** attempt 1/2');

    const rerun = await call({ user_response: 'fixed now' });
    expect(rerun.text).toContain('Shell Verification FAILED (Attempt 1/2)');
    expect(runs()).toBe(3);
  }, 180000);

  test('P6.32 (c): skip sent with an answer before the attempts are spent acts, runs nothing', async () => {
    const { call, runs } = await startVerifiedChain(false, ' max:3');
    await answer(call, 'Step 1');
    expect(runs()).toBe(1);

    const { passed } = await skipThenPass(call, { user_response: 'my answer' });
    expect(passed.text).toContain('Progress 2/3');
    expect(count(passed, STEP_COMPLETE)).toBe(1);
    expect(runs()).toBe(1);
  }, 180000);

  test('P6.53 (a): a check passed under its step review stands again, so the next step is checked', async () => {
    const { call, marker, runs } = await startVerifiedChain(true, '', { authored: true });
    expect(
      (await call({ user_response: 'A out', gate_verdict: { overall: 'PASS', rationale: 'ok' } }))
        .text
    ).toContain('Progress 2/3');

    // Step 2's FAIL opens its review; the same call's check passes and leaves the step to it
    const held = await call({ user_response: 'B out', gate_verdict: FAIL });
    expect(count(held, STEP_COMPLETE)).toBe(0);
    expect(runs()).toBe(2);

    // The review's PASS moves the run: an armed check holds only a capture
    const passed = await call({ gate_verdict: { overall: 'PASS', rationale: 'ok' } });
    expect(passed.text).toContain('Progress 3/3');
    expect(count(passed, STEP_COMPLETE)).toBe(1);
    expect(runs()).toBe(2);

    // The check stood again, so step 3's answer is checked and bounces
    unlinkSync(marker);
    const bounced = await call({
      user_response: 'C out',
      gate_verdict: { overall: 'PASS', rationale: 'ok' },
    });
    expect(bounced.text).toContain('Shell Verification FAILED (Attempt 1/5)');
    expect(count(bounced, CHAIN_COMPLETE)).toBe(0);
    expect(runs()).toBe(3);

    // Control: fixed, the same answer passes and completes the run once
    writeFileSync(marker, 'ok');
    const last = await fixedAnswer(call, 'C fixed');
    expect(count(last, CHAIN_COMPLETE)).toBe(1);
    expect(runs()).toBe(4);
  }, 180000);

  test('P6.56 (a): a skip that answers an exhausted review acts once; the check still holds the step', async () => {
    const { call, marker, runs } = await startVerifiedChain(false, '', { authored: true });
    const first = await call({ user_response: 'A out', gate_verdict: FAIL });
    expect(first.text).toContain('Shell Verification FAILED (Attempt 1/5)');
    expect(runs()).toBe(1);

    // The last FAIL exhausts the review. The declined answer leaves the check's count alone.
    const exhausted = await call({ user_response: 'A out again', gate_verdict: FAIL });
    expect(exhausted.text).toContain('Review Retry Limit Reached');
    expect(exhausted.text).toContain('The step kept its saved answer.');
    expect(runs()).toBe(1);

    // The skip answers the exhausted review only: nothing moves, the check is named as pending
    const skipped = await call({ gate_action: 'skip' });
    expect(skipped.text).toContain('Shell Verification — Still Pending');
    expect(skipped.text).toContain('**Last run:** attempt 1/5');
    expect(skipped.text).not.toContain('Progress 2/3');
    expect(count(skipped, STEP_COMPLETE)).toBe(0);
    expect(runs()).toBe(1);

    // The pass moves the step once. MEASURED 2026-09-25 (P6.74): with the steps running, the
    // fixed answer is a new capture that step A's `sv-block` review grades afresh, so the step is
    // announced by that verdict (`passed`), not by the skip the earlier review recorded (P6.54).
    writeFileSync(marker, 'ok');
    const passed = await fixedAnswer(call, 'A fixed');
    expect(passed.text).toContain('Progress 2/3');
    expect(passed.stepStatuses).toEqual(['passed']);
    expect(runs()).toBe(2);
  }, 180000);

  test('P6.56 (b) control: skip with only the check pending releases the step, as today', async () => {
    const { call, runs } = await startVerifiedChain(false, '', { authored: true });
    const bounced = await call({
      user_response: 'A out',
      gate_verdict: { overall: 'PASS', rationale: 'ok' },
    });
    expect(bounced.text).toContain('Shell Verification FAILED (Attempt 1/5)');

    // MEASURED 2026-09-25 (P6.74): the skip releases the check and step A's review then takes
    // the verdict; the step is announced `passed` by that verdict, and the skipped check leaves no
    // mark on the status (returned to the planner as a finding, not ruled here).
    const { passed } = await skipThenPass(call);
    expect(passed.text).toContain('Progress 2/3');
    expect(passed.stepStatuses).toEqual(['passed']);
    expect(runs()).toBe(1);
  }, 180000);

  test('P6.69: the FAIL that opens a review beside a passing check replies with the review', async () => {
    const { call, runs } = await startVerifiedChain(true, '', { authored: true });
    await call({ user_response: 'A out', gate_verdict: { overall: 'PASS', rationale: 'ok' } });

    const opened = await call({ user_response: 'B out', gate_verdict: FAIL });
    expect(opened.text).not.toContain('Execution results missing');
    expect(opened.text).toContain('Gate Review Required');
    expect(opened.text).toContain('gate_verdict=');
    expect(opened.text).toContain('Progress 2/3');
    expect(count(opened, STEP_COMPLETE)).toBe(0);
    expect(runs()).toBe(2);
  }, 180000);

  test('P6.69 control: the same FAIL with no check already replies with the review', async () => {
    const { raw } = await startVerifiedChain(true, '', { authored: true });
    const start = await raw({ command: '>>sv_chain' });
    const chainId = /chain_id[=:] ?"(chain-[A-Za-z0-9_#-]+)"/.exec(start.text)?.[1];
    const call: Call = (args) => raw({ chain_id: chainId, ...args });
    await call({ user_response: 'A out', gate_verdict: { overall: 'PASS', rationale: 'ok' } });

    const opened = await call({ user_response: 'B out', gate_verdict: FAIL });
    expect(opened.text).toContain('Gate Review Required');
    expect(opened.text).toContain('gate_verdict=');
    expect(opened.text).toContain('Progress 2/3');
    expect(count(opened, STEP_COMPLETE)).toBe(0);
  }, 180000);

  /** Answer step 1, then FAIL step 2: the two replies a chain's step 2 is judged by. */
  async function failStepTwo(call: Call): Promise<{ second: ToolOutcome; failed: ToolOutcome }> {
    const second = await call({
      user_response: 'A out',
      gate_verdict: { overall: 'PASS', rationale: 'ok' },
    });
    const failed = await call({ user_response: 'B out', gate_verdict: FAIL });
    return { second, failed };
  }

  const expectStepTwoReview = ({ second, failed }: Awaited<ReturnType<typeof failStepTwo>>) => {
    // Step 2 renders its own prompt, not the chain prompt's template
    expect(second.text).toContain('BODY-sv_b');
    expect(second.text).toContain('Progress 2/3');
    // Its FAIL opens a review of the step's own gate
    expect(failed.text).toContain('Gate Review Required');
    expect(failed.text).toContain('### sv-block');
    expect(failed.text).toContain('GUIDANCE-sv-block');
    expect(count(failed, STEP_COMPLETE)).toBe(0);
  };

  test('P6.74 (a): a chain prompt under a check runs its steps and reviews their gates', async () => {
    const { call, runs } = await startVerifiedChain(true, '', { authored: true });
    expectStepTwoReview(await failStepTwo(call));
    expect(runs()).toBe(2);
  }, 180000);

  test('P6.74 (b) control: the bare chain renders and reviews step 2 the same way', async () => {
    const { raw } = await startVerifiedChain(true, '', { authored: true });
    const start = await raw({ command: '>>sv_chain' });
    const chainId = /chain_id[=:] ?"(chain-[A-Za-z0-9_#-]+)"/.exec(start.text)?.[1];
    expectStepTwoReview(await failStepTwo((args) => raw({ chain_id: chainId, ...args })));
  }, 180000);

  test('P6.74 (c): a chain prompt with an anonymous gate criterion runs its steps too', async () => {
    const { raw } = await startVerifiedChain(true, '', { authored: true });
    const start = await raw({ command: '>>sv_chain :: "extra criterion"' });
    const chainId = /chain_id[=:] ?"(chain-[A-Za-z0-9_#-]+)"/.exec(start.text)?.[1];
    expectStepTwoReview(await failStepTwo((args) => raw({ chain_id: chainId, ...args })));
  }, 180000);

  /** A request gate that names step 1, so the capture has a review to open for it. */
  const STEP_ONE_GATE = [
    { id: 'row-2-3-step-one', name: 'step one', criteria: ['CRIT-2-3'], target_step_number: 1 },
  ];

  test('row 2.3 (a): answer + PASS in one call on a gate-targeted step advances once, asking no second verdict', async () => {
    const { call, runs } = await startVerifiedChain(true, '', { gates: STEP_ONE_GATE });

    const answered = await answer(call, 'Step 1');
    expect(answered.text).not.toContain('Gate Review Required');
    expect(answered.text).not.toContain('Shell Verification FAILED');
    expect(answered.text).toContain('Progress 2/3');
    expect(answered.stepStatuses).toEqual(['passed']);
    expect(runs()).toBe(1);

    // The passing result is in the reply, not only in the server log
    expect(answered.text).toContain('## Shell Verification Results');
    expect(answered.text).toContain(':: verify — PASSED');
    expect(answered.text).toContain('check.sh');
    expect(answered.text).toContain('**Exit Code:** 0');
  }, 180000);

  test('row 2.3 (b): the same one-call form over a failing check is refused and holds the step', async () => {
    const { call, marker, runs } = await startVerifiedChain(false, '', { gates: STEP_ONE_GATE });

    const bounced = await answer(call, 'Step 1');
    expect(bounced.text).toContain('Shell Verification FAILED (Attempt 1/5)');
    expect(bounced.text).not.toContain('Progress 2/3');
    expect(bounced.text).not.toContain('Shell Verification Results');
    expect(count(bounced, STEP_COMPLETE)).toBe(0);
    expect(runs()).toBe(1);

    // Control: fixed, the next one-call answer passes the check and moves the step once
    writeFileSync(marker, 'ok');
    const fixed = await answer(call, 'fixed');
    expect(fixed.text).toContain('Progress 2/3');
    expect(count(fixed, STEP_COMPLETE)).toBe(1);
    expect(runs()).toBe(2);
  }, 180000);
});
