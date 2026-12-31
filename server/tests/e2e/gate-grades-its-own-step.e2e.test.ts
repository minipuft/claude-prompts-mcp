// @lifecycle test - Each step is graded on its own gates and checks, and its reply names what it is graded on, over STDIO.
/**
 * Every case below was driven against the server built from `b4aeaa28b` on 2026-12-30.
 *
 * - Step one's source files switched Code Quality and Security on for every later step, and a later
 *   step's own source files switched on nothing. Owner ruling, 2026-12-30: "The gate grades the
 *   step whose files switched it on and no other."
 * - A reminder `gates.harnessCovers` names was left out of the prompt, and its review still opened.
 * - A prompt whose `include` names a gate of another category was graded on it and never shown it.
 * - A `:: verify:` typed on step one ran again on step two; one typed on step two ran on step one,
 *   in place of step one's own. No reply said which step a check would run on.
 * - A check skipped on a step its review still held ran again on a correction, whether it came
 *   with its verdict or alone.
 * - A step with reminder gates asked for `reminders` in its text and printed a `Next:` line without
 *   the field or the ids it takes.
 * - A `remainder` that replaced a checked step was still checked there. The first cut of the
 *   per-step check lost it, so the run completed with its check never run (reader, 2026-12-30).
 * - A check dropped on a call whose reply reported a failing check went unmentioned, and a step
 *   skipped as irrelevant took its check with it in silence (second reader, 2026-12-30).
 * - A review spent on a step with a typed check named no gate, and said a check that had passed
 *   still held the step (third reader, 2026-12-30).
 * - A step a `remainder` added as the next one was graded on gates its prompt never showed (same).
 * - A spent review listed every gate it held as failed, the ones the verdict passed among them.
 *
 * Driven against `17a3285f1` the same day:
 *
 * - A gate or a quoted sentence typed on a step a `remainder` replaced was gone without a word. The
 *   planner's R71 let it go with its step. It now moves to the new steps as a check does. That is
 *   the maker's choice, read from the owner's R194 ("it should stay in that step only or until it
 *   is able to be answered/fulfilled"), which was given on whether a gate carries to later planned
 *   steps. The owner has not ruled on a step a `remainder` replaces.
 * - A step given an id an earlier `remainder` had removed showed the removed step's prompt.
 * - Skipping a review and then the check on the same answer opened the review again.
 *
 * Found by an independent reader of the first fix, the same day:
 *
 * - The new id of a renamed step was not said, a gate aimed at it was refused, and one aimed at the
 *   old id was accepted and graded nothing.
 * - A registered gate sent as `{ id }` did not reach the steps a `remainder` adds, as the plain id did.
 * - A gate set with `apply_to_steps` was lost with the step it named, without a word.
 * - A registered gate named in `gates` was removed by a prompt's `exclude`, though a gate written
 *   out there was not.
 * - An answer refused with "Nothing was recorded" had opened the skipped review again.
 *
 * Driven against main at `91246a940` the same day:
 *
 * - A registered gate named with a step target reviewed step one, whichever step it named.
 * - The step added for a blocking unknown took no review from a gate named for every step. Once it
 *   did, its reply asked for the answer alone and the review opened after it.
 * - The framework gate typed on step one took the framework's own review off later `general` steps.
 *   `development` steps kept it, so a case written on those passes without the fix.
 * - A gate for steps 1 to 6 reviewed a step added among them; the first cut of this change lost that
 *   without a word (second reader, 2026-12-30).
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from '@jest/globals';

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createHermeticRoots } from './helpers/child-env.js';
import { stdioClient } from './helpers/stdio-mcp-client.js';

const SERVER_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const PASS = { overall: 'PASS', rationale: 'ok' };
const CODE_GATES = ['### Code Quality Standards', '### Security Best Practices'];

type Call = (args: Record<string, unknown>) => Promise<string>;

/** One workspace with small gates and prompts, and the server reading it. */
function openWorkspace(harnessCovers: readonly string[] = []) {
  const roots = createHermeticRoots('gate-own-step-e2e');
  const workspace = path.join(roots.root, 'workspace');
  const put = (file: string, body: string) => {
    const target = path.join(workspace, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, body);
  };
  const gate = (id: string, name: string, extra = '') =>
    put(
      `resources/gates/${id}/gate.yaml`,
      `id: ${id}\nname: ${name}\ndescription: ${name}\ntype: validation\nenforcement_mode: blocking\nguidance: GUIDANCE-${id}\n${extra}`
    );
  gate('tone', 'Kind Tone');
  gate('short', 'Short Answer');
  gate('house-style', 'House Style', 'subject: house\n');
  const prompt = (id: string, include: readonly string[] = [], extra = '') =>
    put(
      `resources/prompts/general/${id}/prompt.yaml`,
      `id: ${id}\nname: ${id}\ndescription: fixture\ncategory: general\nuserMessageTemplate: BODY-${id}\n` +
        'arguments: [{name: files, type: string, description: files, required: false}]\n' +
        `gateConfiguration: { framework_gates: false, include: [${include.join(', ')}], exclude: [content-structure] }\n${extra}`
    );
  for (const category of ['general', 'development']) {
    put(
      `resources/prompts/${category}/simple_${category}/prompt.yaml`,
      `id: simple_${category}\nname: simple\ndescription: fixture\ncategory: ${category}\nuserMessageTemplate: SIMPLE\narguments: []\n`
    );
  }
  prompt('plain_a');
  prompt('plain_b');
  prompt('on_files', [], 'artifacts: { fromArgument: files }\n');
  prompt('includes_code_quality', ['code-quality']);
  prompt('two_reminders', ['tone', 'short']);
  prompt('house', ['house-style']);
  put(
    'resources/prompts/general/refuses_tone/prompt.yaml',
    'id: refuses_tone\nname: refuses_tone\ndescription: fixture\ncategory: general\n' +
      'userMessageTemplate: BODY-refuses_tone\narguments: []\n' +
      'gateConfiguration: { framework_gates: false, exclude: [content-structure, tone] }\n'
  );
  const config = JSON.parse(readFileSync(path.join(SERVER_ROOT, 'config.json'), 'utf8')) as {
    gates?: Record<string, unknown>;
  };
  put('config.json', JSON.stringify({ ...config, gates: { ...config.gates, harnessCovers } }));

  // A check passes once its file exists, which the test controls.
  const checks = ['one', 'two'].map((name) => {
    const file = path.join(roots.root, `${name}-ready`);
    return {
      command: `test -f ${file}`,
      pass: () => writeFileSync(file, ''),
      fail: () => rmSync(file, { force: true }),
    };
  });
  const client = stdioClient({
    ...roots.env,
    MCP_WORKSPACE: workspace,
    MCP_CONFIG_PATH: path.join(workspace, 'config.json'),
    MCP_SHELL_VERIFY_ALLOWLIST: checks.map(({ command }) => command).join('\n'),
    MCP_SHELL_VERIFY_ALLOWED_DIRS: SERVER_ROOT,
  });
  const read = async (tool: string, args: Record<string, unknown>) => {
    const reply = await client.call(tool, args);
    return (reply.content ?? []).map((part) => part.text ?? '').join('\n');
  };
  /** Start a run; the returned call answers it. */
  const start = async (args: Record<string, unknown>) => {
    const first = await read('prompt_engine', args);
    const chainId = /chain_id="(chain-[^"]+)"/.exec(first)?.[1];
    if (chainId === undefined) throw new Error(`No run in: ${first}`);
    const answer: Call = (next) => read('prompt_engine', { chain_id: chainId, ...next });
    const history = () =>
      read('system_control', {
        action: 'execution_history',
        operation: 'steps',
        session_id: chainId,
      });
    return { first, answer, history };
  };
  const close = async () => {
    const exited = new Promise((resolve) => client.proc.once('exit', resolve));
    client.proc.kill();
    await exited;
    roots.cleanup();
  };
  return { read, start, close, stepOne: checks[0]!, stepTwo: checks[1]! };
}

const filesRun = (first?: string, second?: string) => ({
  workflow: {
    version: 1,
    nodes: [
      { id: 'one', promptId: 'on_files', args: first === undefined ? {} : { files: first } },
      { id: 'two', promptId: 'on_files', args: second === undefined ? {} : { files: second } },
      { id: 'three', promptId: 'plain_a' },
    ],
  },
});

describe('a step is graded on its own gates', () => {
  let workspace: ReturnType<typeof openWorkspace>;
  beforeAll(() => {
    workspace = openWorkspace();
  });
  afterEach(() => {
    workspace.stepOne.fail();
    workspace.stepTwo.fail();
  });
  afterAll(() => workspace.close());

  test("step one's source files switch the code gates on for step one only", async () => {
    const { first, answer } = await workspace.start(filesRun('a.ts'));
    for (const heading of CODE_GATES) expect(first).toContain(heading);

    const second = await answer({ user_response: 'ONE', gate_verdict: PASS });
    expect(second).toContain('Progress 2/3');
    for (const heading of CODE_GATES) expect(second).not.toContain(heading);

    // Unasked for a verdict, step two moves on its answer alone.
    expect(await answer({ user_response: 'TWO' })).toContain('Progress 3/3');
  }, 90000);

  test("step two's source files switch the code gates on for step two only", async () => {
    const { first, answer } = await workspace.start(filesRun(undefined, 'b.ts'));
    for (const heading of CODE_GATES) expect(first).not.toContain(heading);

    const second = await answer({ user_response: 'ONE' });
    for (const heading of CODE_GATES) expect(second).toContain(heading);

    const held = await answer({ user_response: 'TWO' });
    expect(held).toContain('Gate Review Required');
    expect(held).toContain('Progress 2/3');
    const third = await answer({ gate_verdict: PASS });
    expect(third).toContain('Progress 3/3');
    for (const heading of CODE_GATES) expect(third).not.toContain(heading);
  }, 90000);

  // ADR 0001: a prompt author's `exclude` does not outrank the person who sent the call.
  test.each([
    { spelled: 'its id', gates: ['tone'], reviewed: true },
    { spelled: 'an object with only its id', gates: [{ id: 'tone' }], reviewed: true },
    { spelled: 'nothing', gates: undefined, reviewed: false },
  ])(
    'a registered gate named by $spelled reviews a step that excludes it: $reviewed',
    async ({ gates, reviewed }) => {
      const { answer } = await workspace.start({
        command: '>>plain_a --> >>refuses_tone --> >>refuses_tone',
        ...(gates === undefined ? {} : { gates }),
      });
      // Both later steps: step two is planned on the first call, step three is reached on resumes.
      for (const progress of ['1/3', '2/3']) {
        const next = await answer({
          user_response: `ANSWER ${progress}`,
          ...(reviewed ? { gate_verdict: PASS } : {}),
        });
        expect(next.includes('Kind Tone')).toBe(reviewed);
      }
      const last = await answer({ user_response: 'LAST' });
      expect(last.includes('Gate Review Required')).toBe(reviewed);
      expect(last.includes('Chain complete')).toBe(!reviewed);
    },
    90000
  );

  test.each([
    { target: { apply_to_steps: [1] }, reviewed: [1] },
    { target: { apply_to_steps: [1, 3] }, reviewed: [1, 3] },
    { target: { target_step_number: 3 }, reviewed: [3] },
    { target: { target_step_id: 'n2' }, reviewed: [2] },
  ])(
    'a registered gate named with $target reviews steps $reviewed, also one that excludes it',
    async ({ target, reviewed }) => {
      const { first, answer } = await workspace.start({
        command: '>>refuses_tone --> >>refuses_tone --> >>refuses_tone',
        gates: [{ id: 'tone', ...target }],
      });
      let shown = first;
      for (const step of [1, 2, 3]) {
        const due = reviewed.includes(step);
        expect({ step, shown: shown.includes('Kind Tone') }).toEqual({ step, shown: due });
        shown = await answer({
          user_response: `ANSWER ${step}`,
          ...(due ? { gate_verdict: PASS } : {}),
        });
      }
      expect(shown).toContain('Chain complete');
    },
    90000
  );

  test('the framework gate typed on step one leaves the later steps their own', async () => {
    const { first, answer } = await workspace.start({
      command: '>>simple_general :: framework-compliance --> >>simple_general',
    });
    expect(first).toContain('### Framework Compliance');
    const sections = ['Context', 'Analysis', 'Goals', 'Execution', 'Evaluation', 'Refinement'];
    const second = await answer({
      user_response: sections.map((name) => `## ${name}\nWhat was found here.`).join('\n\n'),
      gate_verdict: PASS,
    });
    expect(second).toContain('Progress 2/2');
    expect(second).toContain('### Framework Compliance');
  }, 90000);

  test('a workflow aims a registered gate at one of its steps', async () => {
    const { first, answer } = await workspace.start({
      workflow: {
        version: 1,
        nodes: ['one', 'two'].map((id) => ({ id, promptId: 'plain_a' })),
        gates: [{ id: 'tone', target_step_id: 'two' }],
      },
    });
    expect(first).not.toContain('Kind Tone');
    expect(await answer({ user_response: 'ONE' })).toContain('Kind Tone');
  }, 90000);

  test.each([
    { steps: [1, 2, 3, 4, 5, 6], due: true },
    { steps: [1, 2, 3, 4, 5, 6], due: true, registered: true },
    { steps: [2], due: true },
    { steps: [3], due: false },
  ])(
    'a gate for positions $steps reviews a step added at 2: $due (registered: $registered)',
    async ({ steps, due, registered = false }) => {
      const gate = registered
        ? { id: 'tone' }
        : { name: 'Kind Tone', criteria: ['names the deadline'] };
      const { answer } = await workspace.start({
        command: '>>plain_a --> plain_b',
        gates: [{ ...gate, apply_to_steps: steps }],
      });
      const added = await answer({
        user_response: 'ONE',
        ...(steps.includes(1) ? { gate_verdict: PASS } : {}),
        observations: [
          { type: 'unknown_discovered', id: 'u1', statement: 'rest?', blocking: true },
        ],
      });
      expect(added).toContain('Progress 2/3');
      expect(added.includes('Kind Tone')).toBe(due);
      const held = await answer({ user_response: 'FOUND' });
      expect(held.includes('Gate Review Required')).toBe(due);
    },
    90000
  );

  test('the step added for a blocking unknown names its gates and takes answer and verdict together', async () => {
    const { answer } = await workspace.start({
      command: '>>plain_a --> plain_b',
      gates: ['tone'],
    });
    const added = await answer({
      user_response: 'ONE',
      gate_verdict: PASS,
      observations: [{ type: 'unknown_discovered', id: 'u1', statement: 'rest?', blocking: true }],
    });
    expect(added).toContain('Progress 2/3');
    expect(added).toContain('Kind Tone');
    expect(added).toContain('gate_verdict={"overall"');
    expect(await answer({ user_response: 'FOUND', gate_verdict: PASS })).toContain('Progress 3/3');
  }, 90000);

  test('a single prompt that excludes a gate the caller names still shows it', async () => {
    const named = await workspace.read('prompt_engine', {
      command: '>>refuses_tone',
      gates: ['tone'],
    });
    expect(named).toContain('Kind Tone');
    expect(await workspace.read('prompt_engine', { command: '>>refuses_tone' })).not.toContain(
      'Kind Tone'
    );
  }, 90000);

  test('a single prompt shows a gate it includes from another category', async () => {
    const { first } = await workspace.start({ command: '>>includes_code_quality' });
    expect(first).toContain('### Code Quality Standards');
  }, 90000);

  // The framework gate's own `prompt_categories` keep it off simple prompts.
  test.each([
    { prompt: 'minimal_prompt', shown: false },
    { prompt: 'simple_general', shown: false },
    { prompt: 'simple_development', shown: true },
  ])(
    '>>$prompt shows the default framework gate: $shown',
    async ({ prompt, shown }) => {
      const reply = await workspace.read('prompt_engine', { command: `>>${prompt}` });
      expect(reply).toContain('## Task Context');
      expect(reply.includes('### Framework Compliance')).toBe(shown);
    },
    90000
  );

  test('a check typed on step one runs on step one only, and step one says so', async () => {
    const { first, answer } = await workspace.start({
      command: `>>plain_a :: verify:"${workspace.stepOne.command}" --> plain_b`,
    });
    expect(first).toContain(
      `Check: \`${workspace.stepOne.command}\` runs on your answer to this step`
    );
    expect(await answer({ user_response: 'ONE' })).toContain('Shell Verification FAILED');

    workspace.stepOne.pass();
    const second = await answer({ user_response: 'ONE' });
    expect(second).toContain('Progress 2/2');
    expect(second).not.toContain('Check: `');

    workspace.stepOne.fail();
    expect(await answer({ user_response: 'TWO' })).toContain('Chain complete');
  }, 90000);

  test('a check typed on step two leaves step one alone and holds step two', async () => {
    const { first, answer } = await workspace.start({
      command: `>>plain_a --> plain_b :: verify:"${workspace.stepTwo.command}"`,
    });
    expect(first).not.toContain('Check: `');

    const second = await answer({ user_response: 'ONE' });
    expect(second).toContain('Progress 2/2');
    expect(second).toContain(
      `Check: \`${workspace.stepTwo.command}\` runs on your answer to this step`
    );
    expect(await answer({ user_response: 'TWO' })).toContain('Shell Verification FAILED');
  }, 90000);

  test('two steps with a check each run their own', async () => {
    const { answer } = await workspace.start({
      command: `>>plain_a :: verify:"${workspace.stepOne.command}" --> plain_b :: verify:"${workspace.stepTwo.command}"`,
    });
    workspace.stepOne.pass();
    expect(await answer({ user_response: 'ONE' })).toContain('Progress 2/2');
    const failed = await answer({ user_response: 'TWO' });
    expect(failed).toContain(`**Command:** \`${workspace.stepTwo.command}\``);
    workspace.stepTwo.pass();
    expect(await answer({ user_response: 'TWO' })).toContain('Chain complete');
  }, 90000);

  const replaceRest = async (answer: Call, ids: readonly string[]) => {
    await answer({
      user_response: 'ONE',
      observations: [{ type: 'unknown_discovered', id: 'u1', statement: 'rest?', blocking: true }],
    });
    return answer({
      user_response: 'investigated',
      remainder: { mode: 'replace', nodes: ids.map((id) => ({ id, promptId: 'plain_a' })) },
    });
  };

  test.each([
    { added: 'on_files', args: { files: 'src/a.ts' }, gates: CODE_GATES },
    { added: 'two_reminders', args: {}, gates: ['### Kind Tone', '### Short Answer'] },
  ])(
    'a step added as the next one names its gates before its answer: $added',
    async ({ added, args, gates }) => {
      const { answer } = await workspace.start({ command: '>>plain_a --> house' });
      await answer({
        user_response: 'ONE',
        observations: [
          { type: 'unknown_discovered', id: 'u1', statement: 'rest?', blocking: true },
        ],
      });
      const next = await answer({
        user_response: 'investigated',
        remainder: { mode: 'replace', nodes: [{ id: 'added', promptId: added, args }] },
      });
      for (const gate of gates) expect(next).toContain(gate);
      expect(next).toContain('gate_verdict={"overall"');
      // The dropped step's own gate goes with it.
      expect(next).not.toContain('House Style');
      expect(await answer({ user_response: 'ADDED', gate_verdict: PASS })).toContain(
        'Chain complete'
      );
    },
    90000
  );

  test('a step added to a single prompt names its own gates, not the gates of that prompt', async () => {
    const { answer } = await workspace.start({ command: '>>house' });
    await answer({
      user_response: 'ONE',
      observations: [{ type: 'unknown_discovered', id: 'u1', statement: 'rest?', blocking: true }],
    });
    const next = await answer({
      user_response: 'investigated',
      remainder: { mode: 'append', nodes: [{ id: 'added', promptId: 'two_reminders' }] },
    });
    expect(next).toContain('### Kind Tone');
    expect(next).toContain('### Short Answer');
    expect(next).not.toContain('House Style');
  }, 90000);

  test.each([
    { check: 'passed', ready: true, holds: false },
    { check: 'is still failing', ready: false, holds: true },
  ])(
    'a used-up review names the gates that failed when the step check $check',
    async ({ ready, holds }) => {
      const { stepOne } = workspace;
      if (ready) stepOne.pass();
      const { answer } = await workspace.start({
        command: `>>two_reminders :: verify:"${stepOne.command}" --> plain_b`,
      });
      await answer({ user_response: 'ONE' });
      const verdict = {
        gate_verdict: {
          overall: 'FAIL',
          rationale: 'too long',
          per_gate: [
            { index: 1, passed: true, rationale: 'kind' },
            { index: 2, passed: false, rationale: 'too long' },
          ],
        },
      };
      await answer(verdict);
      const spent = await answer(verdict);
      expect(spent).toContain('The following gates failed after 2 attempts: **short**');
      expect(spent.includes('The shell check still holds the step.')).toBe(holds);
      expect(spent).toContain('gate_action');
      // A skip answers the review, and only a check that failed keeps the run on the step.
      expect((await answer({ gate_action: 'skip' })).includes('Progress 2/2')).toBe(!holds);
    },
    90000
  );

  test('the check of a replaced step moves to the last new step and still holds the run', async () => {
    const { answer } = await workspace.start({
      command: `>>plain_a --> plain_b :: verify:"${workspace.stepTwo.command}"`,
    });
    const third = await replaceRest(answer, ['new-one', 'new-two']);
    expect(third).toContain('Progress 3/4');
    expect(third).not.toMatch(/^Check/m);

    const last = await answer({ user_response: 'NEW ONE' });
    expect(last).toContain('Progress 4/4');
    expect(last).toContain(`Check: \`${workspace.stepTwo.command}\``);
    expect(await answer({ user_response: 'NEW TWO' })).toContain('Shell Verification FAILED');
    workspace.stepTwo.pass();
    expect(await answer({ user_response: 'NEW TWO' })).toContain('Chain complete');
  }, 90000);

  test('a replacement with fewer steps than checks keeps the last and names the one it dropped', async () => {
    const { answer } = await workspace.start({
      command: `>>plain_a --> plain_b :: verify:"${workspace.stepOne.command}" --> plain_b :: verify:"${workspace.stepTwo.command}"`,
    });
    const third = await replaceRest(answer, ['only']);
    expect(third).toContain(`Check: \`${workspace.stepTwo.command}\``);
    expect(third).toMatch(
      /^Skipped step 3 `n2` \(replaced by `only`\), and with it its shell check `[^`]+`\.$/m
    );
    expect(third).toMatch(/^Skipped step 4 `n3` \(replaced by `only`\)\.$/m);
    expect(await answer({ user_response: 'ONLY' })).toContain('Shell Verification FAILED');
  }, 90000);

  test.each([
    { budget: 'max:3', heading: 'Attempt 2/3' },
    { budget: 'max:1', heading: 'Maximum Attempts Reached' },
  ])(
    'a dropped check is named on a reply that reports a failing one ($heading)',
    async ({ budget, heading }) => {
      const { stepOne, stepTwo } = workspace;
      const { answer } = await workspace.start({
        command: `>>plain_a :: verify:"${stepOne.command}" ${budget} --> plain_b :: verify:"${stepTwo.command}" --> plain_b :: verify:"${stepOne.command}"`,
      });
      const failed = await replaceRest(answer, ['only']);
      expect(failed).toContain(heading);
      expect(failed).toContain(`and with it its shell check \`${stepTwo.command}\`.`);
      // Said once, on the call that skipped the step.
      expect(await answer({})).not.toContain('Skipped step');
    },
    90000
  );

  /** Send `answered`, raising a blocking unknown, then replace the rest while answering it. */
  const replaceWith = async (
    answer: Call,
    id: string,
    nodes: ReadonlyArray<Record<string, unknown>>,
    answered: Record<string, unknown> = { user_response: 'DONE' }
  ) => {
    await answer({
      ...answered,
      observations: [{ type: 'unknown_discovered', id, statement: 'rest?', blocking: true }],
    });
    return answer({
      user_response: 'investigated',
      gate_verdict: PASS,
      remainder: { mode: 'replace', nodes },
    });
  };
  const plain = (...ids: string[]) => ids.map((id) => ({ id, promptId: 'plain_a' }));

  test.each([
    { typed: 'a gate by name', command: '>>plain_a --> plain_b :: tone', shows: '### Kind Tone' },
    {
      typed: 'a sentence',
      command: '>>plain_a --> plain_b :: "names the deadline"',
      shows: 'names the deadline',
    },
  ])(
    'the gate of a replaced step moves to the last new step and still holds the run: $typed',
    async ({ command, shows }) => {
      const { answer } = await workspace.start({ command });
      const third = await replaceWith(answer, 'u1', plain('new-one', 'new-two'));
      expect(third).toContain('Progress 3/4');
      expect(third).not.toContain(shows);

      const last = await answer({ user_response: 'NEW ONE' });
      expect(last).toContain('Progress 4/4');
      expect(last).toContain(shows);
      expect(await answer({ user_response: 'NEW TWO' })).toContain('Gate Review Required');
      expect(await answer({ gate_verdict: PASS })).toContain('Chain complete');
    },
    90000
  );

  test('two gated steps replaced by one leave both gates on it', async () => {
    const { answer } = await workspace.start({
      command: '>>plain_a --> plain_b :: tone --> plain_b :: short',
    });
    const only = await replaceWith(answer, 'u1', plain('only'));
    expect(only).toContain('### Kind Tone');
    expect(only).toContain('### Short Answer');
  }, 90000);

  test('a gate outlives a second replacement', async () => {
    const { answer } = await workspace.start({
      command: '>>plain_a --> plain_b :: tone',
    });
    await replaceWith(answer, 'u1', plain('first', 'second'));
    const last = await replaceWith(answer, 'u2', plain('third'));
    expect(last).toContain('Progress 5/5');
    expect(last).toContain('### Kind Tone');
  }, 90000);

  test.each([
    { mode: 'replace', gate: 'tone' },
    { mode: 'append', gate: 'tone' },
    { mode: 'replace', gate: { id: 'tone' } },
    { mode: 'append', gate: { id: 'tone' } },
  ])(
    'a gate the call names for every step reaches the steps a remainder adds: $mode, $gate',
    async ({ mode, gate }) => {
      const { answer } = await workspace.start({
        command: '>>plain_a --> plain_b',
        gates: [gate],
      });
      await answer({
        user_response: 'ONE',
        gate_verdict: PASS,
        observations: [
          { type: 'unknown_discovered', id: 'u1', statement: 'rest?', blocking: true },
        ],
      });
      let next = await answer({
        user_response: 'investigated',
        gate_verdict: PASS,
        remainder: { mode, nodes: plain('new-one', 'new-two') },
      });
      const bodies = mode === 'replace' ? ['a', 'a'] : ['b', 'a', 'a'];
      for (const body of bodies) {
        expect(next).toContain(`BODY-plain_${body}`);
        expect(next).toContain('### Kind Tone');
        next = await answer({ user_response: 'DONE', gate_verdict: PASS });
      }
      expect(next).toContain('Chain complete');
    },
    90000
  );

  test.each([
    { target: 'n2', named: true },
    { target: 'n1', named: false },
  ])(
    'a gate aimed at step $target is named when that step is replaced: $named',
    async ({ target, named }) => {
      const { answer } = await workspace.start({
        command: '>>plain_a --> plain_b',
        gates: [{ name: 'Deadline', criteria: ['names the deadline'], target_step_id: target }],
      });
      const next = await replaceWith(answer, 'u1', plain('new-one'), {
        user_response: 'ONE',
        ...(named ? {} : { gate_verdict: PASS }),
      });
      expect(next).toContain('BODY-plain_a');
      expect(next).toContain('Skipped step 3 `n2` (replaced by `new-one`)');
      expect(next.includes('and with it its gate `Deadline`.')).toBe(named);
      expect(next).not.toContain('names the deadline');
    },
    90000
  );

  test('a step given the id an earlier replacement removed shows its own prompt', async () => {
    const { answer } = await workspace.start({ command: '>>plain_a --> plain_b' });
    await replaceWith(answer, 'u1', plain('first', 'second'));
    const last = await replaceWith(answer, 'u2', [{ id: 'n2', promptId: 'house' }]);
    expect(last).toContain('BODY-house');
    expect(last).not.toContain('BODY-plain_b');
    expect(last).toContain(
      'Step renamed: `n2` is already used in this run, so the new step is `n2-2`.'
    );
  }, 90000);

  /** A run standing on `mid`, with the renamed step `n2-2` ahead of it. */
  const renamedStepAhead = async () => {
    const { answer } = await workspace.start({ command: '>>plain_a --> plain_b' });
    await replaceWith(answer, 'u1', plain('first', 'second'));
    const here = await replaceWith(answer, 'u2', [
      { id: 'mid', promptId: 'plain_a' },
      { id: 'n2', promptId: 'plain_b' },
    ]);
    expect(here).toContain('so the new step is `n2-2`.');
    return answer;
  };
  const deadline = (target_step_id: string) => ({
    name: 'Deadline',
    criteria: ['names the deadline'],
    target_step_id,
  });

  test('a later gate aimed at the new id of a renamed step holds that step', async () => {
    const answer = await renamedStepAhead();
    expect(await answer({ gates: [deadline('n2-2')] })).not.toContain('Gate dropped:');
    expect(await answer({ user_response: 'MID' })).toContain('names the deadline');
    expect(await answer({ user_response: 'NEW' })).toContain('Gate Review Required');
    expect(await answer({ gate_verdict: PASS })).toContain('Chain complete');
  }, 90000);

  test('a later call that names a replaced step is told the steps ahead', async () => {
    const answer = await renamedStepAhead();
    const aimed = await answer({ gates: [deadline('n2')] });
    expect(aimed).toContain('Gate dropped: `Deadline` names step `n2` as its target');
    expect(aimed).toContain('The steps ahead are `n2-2`.');

    const asked = await answer({
      user_response: 'MID',
      observations: [
        {
          type: 'unknown_discovered',
          id: 'u3',
          statement: 'needed?',
          blocking: true,
          target_step_id: 'n2',
        },
      ],
    });
    expect(asked).toContain('Step not found: unknown `u3` names step `n2`');
    expect(asked).toContain('The steps ahead are `n2-2`.');
  }, 90000);

  test('a start gate sent again on every call is named once, when its step is replaced', async () => {
    const gates = [deadline('n2')];
    const { answer } = await workspace.start({ command: '>>plain_a --> plain_b', gates });
    const again: Call = (args) => answer({ ...args, gates });
    const next = await replaceWith(again, 'u1', plain('new-one', 'new-two'));
    expect(next.match(/its gate `Deadline`/g)).toHaveLength(1);
    expect(next).not.toContain('Gate dropped:');
    expect(await again({ user_response: 'NEW ONE' })).not.toContain('`Deadline`');
  }, 90000);

  test.each([
    { steps: [2], graded: false },
    { steps: [3], graded: true },
    { steps: [2, 3], graded: true },
    { steps: [2], graded: false, registered: true },
    { steps: [3], graded: true, registered: true },
  ])(
    'a gate for positions $steps, both steps replaced by one at 3, grades it: $graded (registered: $registered)',
    async ({ steps, graded, registered = false }) => {
      const gate = registered
        ? { id: 'tone' }
        : { name: 'Deadline', criteria: ['names the deadline'] };
      const { answer } = await workspace.start({
        command: '>>plain_a --> plain_b --> plain_b',
        gates: [{ ...gate, apply_to_steps: steps }],
      });
      const next = await replaceWith(answer, 'u1', plain('only'));
      const [text, name] = registered ? ['Kind Tone', 'tone'] : ['names the deadline', 'Deadline'];
      expect(next.includes(text)).toBe(graded);
      expect(
        next.includes(`\`n2\` (replaced by \`only\`), and with it its gate \`${name}\`.`)
      ).toBe(!graded);
      expect((await answer({ user_response: 'ONLY' })).includes('Chain complete')).toBe(!graded);
    },
    90000
  );

  test('an answer refused between the two skips leaves the review skipped', async () => {
    const { answer } = await workspace.start({
      command: `>>two_reminders :: verify:"${workspace.stepOne.command}" max:1 --> plain_b`,
    });
    await answer({ user_response: 'ONE' });
    const fail = { gate_verdict: { overall: 'FAIL', rationale: 'not yet' } };
    await answer(fail);
    await answer(fail);
    await answer({ gate_action: 'skip' });
    expect(await answer({ user_response: 'ONE, corrected', gate_verdict: PASS })).toContain(
      'Nothing was recorded'
    );
    const next = await answer({ gate_action: 'skip' });
    expect(next).toContain('Progress 2/2');
    expect(next).not.toContain('Gate Review Required');
  }, 90000);

  test.each([
    { sent: 'stays skipped while the answer stands', calls: [], reviewed: false },
    {
      sent: 'opens again for a corrected answer',
      calls: [{ user_response: 'ONE, corrected' }],
      reviewed: true,
    },
  ])(
    'a review skipped before its check $sent',
    async ({ calls, reviewed }) => {
      const { stepOne } = workspace;
      const { answer } = await workspace.start({
        command: `>>two_reminders :: verify:"${stepOne.command}" max:3 --> plain_b`,
      });
      await answer({ user_response: 'ONE' });
      const verdict = { gate_verdict: { overall: 'FAIL', rationale: 'not yet' } };
      await answer(verdict);
      await answer(verdict);
      expect(await answer({ gate_action: 'skip' })).toContain(
        'The shell check still holds the step.'
      );
      for (const call of calls) await answer(call);
      const next = await answer({ gate_action: 'skip' });
      expect(next.includes('Gate Review Required')).toBe(reviewed);
      expect(next.includes('Progress 2/2')).toBe(!reviewed);
    },
    90000
  );

  test.each([
    { checked: 'the skipped step', skipped: 'n2', named: true },
    { checked: 'another step', skipped: 'n3', named: false },
  ])(
    'a step skipped as irrelevant: its check is named when it is on $checked',
    async ({ skipped, named }) => {
      const { stepTwo } = workspace;
      const { answer } = await workspace.start({
        command: `>>plain_a --> plain_b :: verify:"${stepTwo.command}" --> plain_a`,
      });
      const unknown = { id: 'u1', statement: 'needed?' };
      await answer({
        user_response: 'ONE',
        observations: [
          { type: 'unknown_discovered', ...unknown, blocking: true, target_step_id: skipped },
        ],
      });
      const next = await answer({
        user_response: 'not needed',
        observations: [{ type: 'unknown_resolved', ...unknown, resolution: 'irrelevant' }],
      });
      expect(next).toContain(`\`${skipped}\` (unknown \`u1\` is irrelevant)`);
      expect(next.includes(`, and with it its shell check \`${stepTwo.command}\`.`)).toBe(named);
      expect(next.includes(`Check: \`${stepTwo.command}\``)).toBe(!named);
    },
    90000
  );

  test.each([
    { sent: 'with its verdict', calls: [{ user_response: 'ONE, corrected', gate_verdict: PASS }] },
    {
      sent: 'alone, then the verdict',
      calls: [{ user_response: 'ONE, corrected' }, { gate_verdict: PASS }],
    },
  ])(
    'a skipped check stays skipped while a review holds its step: a correction sent $sent',
    async ({ calls }) => {
      const { answer } = await workspace.start({
        command: `>>two_reminders :: verify:"${workspace.stepOne.command}" max:1 --> plain_b :: verify:"${workspace.stepTwo.command}"`,
      });
      expect(await answer({ user_response: 'ONE' })).toContain('Maximum Attempts Reached');
      expect(await answer({ gate_action: 'skip' })).not.toContain('Check: `');

      // The command would still fail: a corrected answer is not run through it again.
      const replies: string[] = [];
      for (const call of calls) replies.push(await answer(call));
      expect(replies.join('\n')).not.toContain('Shell Verification');
      expect(replies[0]).toContain('Saved the corrected answer for step 1.');
      expect(replies.at(-1)).toContain('Progress 2/2');
      expect(replies.at(-1)).toContain(`Check: \`${workspace.stepTwo.command}\``);
    },
    90000
  );

  test('a later step prints the reminder field and ids, and the form filled in reaches history', async () => {
    const { answer, history } = await workspace.start({
      command: '>>plain_a --> two_reminders',
    });
    const second = await answer({ user_response: 'ONE' });
    const next = /^Next: .*gate_verdict=(\{.*\})$/m.exec(second)?.[1];
    expect(JSON.parse(next ?? '{}')).toEqual({
      overall: 'PASS|FAIL',
      rationale: '<why>',
      reminders: { satisfied: [], not_applicable: [] },
    });
    expect(second).toContain('`tone` (Kind Tone), `short` (Short Answer)');

    const done = await answer({
      user_response: 'TWO',
      gate_verdict: { ...PASS, reminders: { satisfied: ['tone', 'short'], not_applicable: [] } },
    });
    expect(done).toContain('Chain complete');
    const recorded = await history();
    expect(recorded).toContain('`tone` PASS');
    expect(recorded).toContain('`short` PASS');
  }, 90000);

  test.each([
    {
      name: 'the gate the verdict failed',
      verdict: {
        per_gate: [
          { index: 1, passed: true, rationale: 'kind' },
          { index: 2, passed: false, rationale: 'long' },
        ],
      },
      failed: 'short',
    },
    {
      name: 'not the reminder an overall FAIL attested',
      verdict: { reminders: { satisfied: ['tone'], not_applicable: [] } },
      failed: 'short',
    },
    {
      name: 'every gate, when the FAIL says nothing about any',
      verdict: {},
      failed: 'tone, short',
    },
  ])(
    'a spent review names $name',
    async ({ verdict, failed }) => {
      const { answer } = await workspace.start({ command: '>>two_reminders --> plain_a' });
      await answer({ user_response: 'ONE' });
      const fail = { gate_verdict: { overall: 'FAIL', rationale: 'not yet', ...verdict } };
      await answer(fail);
      expect(await answer(fail)).toContain(`failed after 2 attempts: **${failed}**`);
    },
    90000
  );
});

describe('a reminder gates.harnessCovers names is not applied', () => {
  test.each([
    { covered: ['house'], shown: false },
    { covered: [], shown: true },
  ])(
    'covered: $covered',
    async ({ covered, shown }) => {
      const workspace = openWorkspace(covered);
      try {
        const { first, answer } = await workspace.start({ command: '>>house --> plain_a' });
        expect(first.includes('GUIDANCE-house-style')).toBe(shown);
        const next = await answer({ user_response: 'ONE' });
        expect(next.includes('Gate Review Required')).toBe(shown);
        expect(next).toContain(shown ? 'Progress 1/2' : 'Progress 2/2');
      } finally {
        await workspace.close();
      }
    },
    90000
  );
});
