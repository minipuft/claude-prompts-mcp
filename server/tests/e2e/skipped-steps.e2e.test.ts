// @lifecycle test - Whatever way a run passes something over, its reply and its history say the same.
/**
 * Owner, 2026-12-30: a step marked irrelevant is skipped, through "the same slip functionality/tooling
 * we have", so a person can tell which path a run took. Before this a built server skipped the step
 * without a word about it, lost its gates in silence, recorded no reason, and named three other ways
 * of passing something over in three other wordings, one of them not recorded at all.
 *
 * Each case drives one way through the built server, reads the line in the reply, then the row in
 * `execution_history`.
 */
import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';

import { mkdirSync } from 'node:fs';
import path from 'node:path';

import { createHermeticRoots, type HermeticRoots } from './helpers/child-env.js';
import { killServer } from './helpers/http-mcp-client.js';
import { stdioClient } from './helpers/stdio-mcp-client.js';

type Args = Record<string, unknown>;

const PASS = { overall: 'PASS', rationale: 'ok' };
const FAIL = { overall: 'FAIL', rationale: 'needs work' };
const opens = (id: string, more: Args = {}) => ({
  type: 'unknown_discovered',
  id,
  statement: `is ${id} needed?`,
  ...more,
});
const irrelevant = (id: string) => ({
  type: 'unknown_resolved',
  id,
  statement: 'out of scope',
  resolution: 'irrelevant',
});

describe('what a run passes over is told the same way in the reply and the history', () => {
  let roots: HermeticRoots;
  let client: ReturnType<typeof stdioClient>;
  let never: string;

  const text = async (name: string, args: Args): Promise<string> =>
    ((await client.call(name, args)).content ?? []).map((part) => part.text ?? '').join('\n');
  const history = (operation: 'steps' | 'list', runId: string) =>
    text('system_control', { action: 'execution_history', operation, session_id: runId });
  const run = async (command: string | undefined, more: Args = {}) => {
    const first = await text('prompt_engine', {
      ...(command === undefined ? {} : { command }),
      ...more,
    });
    const chainId = /chain_id[=:] ?"(chain-[A-Za-z0-9_#-]+)"/.exec(first)?.[1];
    if (chainId === undefined) throw new Error(`no chain id in: ${first.slice(0, 400)}`);
    return {
      first,
      send: (args: Args) => text('prompt_engine', { chain_id: chainId, ...args }),
      steps: () => history('steps', chainId),
      summary: async () =>
        (await history('list', chainId))
          .split('### ')
          .find((part) => part.includes(`\`${chainId}\``)) ?? '',
    };
  };
  const make = async (resource_type: string, id: string, more: Args) => {
    const made = await text('resource_manager', {
      resource_type,
      action: 'create',
      id,
      name: id,
      description: 'fixture',
      ...more,
    });
    if (!made.includes('Created') && !made.includes('created')) throw new Error(made);
  };

  beforeAll(async () => {
    roots = createHermeticRoots('skipped-steps-e2e');
    const workspace = path.join(roots.root, 'workspace');
    mkdirSync(workspace, { recursive: true });
    never = `test -f ${path.join(roots.root, 'never')}`;
    client = stdioClient({
      HOME: roots.home,
      MCP_WORKSPACE: workspace,
      MCP_RUNTIME_ROOT: roots.runtimeRoot,
      MCP_SHELL_VERIFY_ALLOWLIST: never,
    });
    for (const [id, mode] of [
      ['tone', undefined],
      ['soft', 'advisory'],
      ['quiet', 'informational'],
    ] as const) {
      await make('gate', id, {
        guidance: `keep ${id}`,
        ...(mode === undefined ? {} : { enforcement_mode: mode }),
      });
    }
    const bare = { framework_gates: false, exclude: ['content-structure'] };
    for (const [id, gate_configuration] of [
      ['pa', bare],
      ['pb', bare],
      ['toned', { ...bare, include: ['tone'] }],
    ] as const) {
      await make('prompt', id, {
        category: 'general',
        user_message_template: `BODY-${id} prev[{{previous_step_output}}]`,
        gate_configuration,
      });
    }
  }, 90000);

  afterAll(async () => {
    await killServer(client.proc);
    roots.cleanup();
  });

  test('a step marked irrelevant takes its check and its gate with it', async () => {
    const { send, steps, summary } = await run(`>>pa --> pb --> toned :: verify:"${never}" --> pb`);
    await send({ user_response: 'ONE', observations: [opens('u1', { target_step_id: 'n3' })] });
    const reply = await send({ user_response: 'TWO', observations: [irrelevant('u1')] });

    expect(reply).toContain(
      `Skipped step 3 \`n3\` (unknown \`u1\` is irrelevant), and with it its shell check \`${never}\` and its gate \`tone\`.`
    );
    // The step after it works from the last step that ran.
    expect(reply).toContain('BODY-pb prev[TWO]');

    const rows = await steps();
    expect(rows).toContain('`skipped` step 3 · toned · unknown `u1` is irrelevant: out of scope');
    expect(rows).toContain(
      `Skipped the shell check \`${never}\` with its step (unknown \`u1\` is irrelevant). It did not run.`
    );
    expect(rows).toMatch(/↪ `tone` BYPASS — Skipped the gate `tone` with its step/);

    expect(await send({ user_response: 'FOUR' })).toContain('Chain complete');
    expect(await summary()).toContain('planned 4 / executed 3');
    expect(await summary()).toContain('nodes inserted 0 / skipped 1');
  }, 60000);

  test('an irrelevant unknown that skips nothing says so, and why', async () => {
    const { send, steps } = await run('>>pa --> pb --> pb');
    const named = [opens('none'), opens('gone', { target_step_id: 'nowhere' })];
    await send({ observations: [...named, opens('here', { target_step_id: 'n1' })] });
    const reply = await send({
      observations: [irrelevant('none'), irrelevant('gone'), irrelevant('here')],
    });
    for (const why of [
      '(unknown `none` is irrelevant): it names no step.',
      '(unknown `gone` is irrelevant): the step it names, `nowhere`, is not in the run.',
      '(unknown `here` is irrelevant): the run has already reached step 1 `n1`.',
    ]) {
      expect(reply).toContain(`No step skipped ${why}`);
    }
    expect(reply).not.toContain('Skipped step');
    expect(await steps()).not.toContain('`skipped`');
  }, 60000);

  test('a skip sent beside a new blocking unknown is not lost, and is told once', async () => {
    const { send, steps } = await run('>>pa --> pb --> pb');
    await send({ user_response: 'ONE', observations: [opens('u1', { target_step_id: 'n3' })] });
    const both = await send({
      observations: [irrelevant('u1'), opens('u2', { blocking: true })],
    });
    // Numbered as the reply numbers it: the investigation step has already gone in.
    expect(both).toContain('Skipped step 4 `n3` (unknown `u1` is irrelevant).');
    const again = await send({ observations: [irrelevant('u1')] });
    expect(again).toContain('step 4 `n3` was already skipped.');
    expect((await steps()).match(/`skipped` step/g)).toHaveLength(1);
  }, 60000);

  test('steps replaced are recorded too, and still counted when the run ends', async () => {
    const { send, steps, summary } = await run('>>pa --> pb --> pb --> toned');
    await send({ user_response: 'ONE', observations: [opens('u1', { target_step_id: 'n3' })] });
    await send({
      user_response: 'TWO',
      observations: [irrelevant('u1'), opens('u2', { blocking: true })],
    });
    const reply = await send({
      user_response: 'looked',
      remainder: { mode: 'replace', nodes: [{ id: 'fresh', promptId: 'pa' }] },
    });
    // Step `n3` was skipped before the replace: a step nobody was shown does not refuse it.
    expect(reply).toContain('BODY-pa');
    expect(reply).toContain(
      'Skipped step 5 `n4` (replaced by `fresh`), and with it its gate `tone`.'
    );
    expect(reply).not.toContain('`n3` (replaced');

    const rows = await steps();
    expect(rows).toContain('`skipped` step 4 · pb · unknown `u1` is irrelevant: out of scope');
    expect(rows).toContain('`skipped` step 5 · toned · replaced by `fresh`');

    expect(await send({ user_response: 'FRESH' })).toContain('Chain complete');
    expect(await summary()).toContain('nodes inserted 1 / skipped 2 · interrupts 1 / remainders 1');
  }, 60000);

  test('an inserted step that was replaced still counts toward the limit', async () => {
    const { send, steps, summary } = await run(undefined, {
      workflow: {
        version: 1,
        budget: { maxInsertions: 1, pauseOnBlocking: true },
        nodes: [
          { id: 'one', promptId: 'pa' },
          { id: 'two', promptId: 'pb' },
        ],
      },
    });
    await send({ user_response: 'ONE', observations: [opens('u1', { blocking: true })] });
    // The run holds before the inserted step, so replacing the rest removes that step too.
    const replaced = await send({
      gate_action: 'accept_alternative',
      remainder: {
        mode: 'replace',
        nodes: [
          { id: 'fresh', promptId: 'pa' },
          { id: 'last', promptId: 'pb' },
        ],
      },
    });
    expect(replaced).toContain('Skipped step 2 `inv-u1` (replaced by `fresh`, `last`).');
    const next = await send({
      user_response: 'FRESH',
      observations: [opens('u2', { blocking: true })],
    });
    expect(next).toContain('BODY-pb');
    expect(await send({ user_response: 'LAST' })).toContain('Chain complete');
    expect((await steps()).match(/investigate_unknown/g)).toHaveLength(1);
    expect(await summary()).toContain('nodes inserted 1 / skipped 2');
  }, 60000);

  test('gate_action "skip" uses the same words for a check and a review of a step that ran', async () => {
    const checked = await run(`>>pa :: verify:"${never}" max:1 --> pb`);
    await checked.send({ user_response: 'ONE' });
    const check = `Skipped the shell check \`${never}\``;
    expect(await checked.send({ gate_action: 'skip' })).toContain(
      `${check} for step 1 (gate_action "skip"). It did not pass.`
    );
    expect(await checked.steps()).toContain(`${check} (gate_action "skip"). It did not pass.`);

    const reviewed = await run('>>toned --> pb');
    await reviewed.send({ user_response: 'ONE', gate_verdict: FAIL });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const held = await reviewed.send({ user_response: `ONE ${attempt}`, gate_verdict: FAIL });
      if (held.includes('Review Retry Limit Reached')) break;
    }
    expect(await reviewed.send({ gate_action: 'skip' })).toContain(
      'Skipped the gate review for step 1 (gate_action "skip"). It did not pass.'
    );
    expect(await reviewed.steps()).toMatch(
      /↪ `tone` BYPASS.* — Skipped the gate review \(gate_action "skip"\)\. It did not pass\./
    );
  }, 60000);

  test.each([
    { gate: 'soft', disposition: 'advisory-cleared' },
    { gate: 'quiet', disposition: 'informational-cleared' },
  ])(
    'a FAIL that $gate lets by is recorded on its step',
    async ({ gate, disposition }) => {
      const { send, steps } = await run(`>>pa --> pb`, { gates: [gate] });
      await send({ user_response: 'ONE', gate_verdict: FAIL });
      const rows = await steps();
      expect(rows).toMatch(new RegExp(`✗ \`${gate}\` FAIL \\(attempt 1\\) — needs work`));
      expect(rows).toContain(`Disposition: ${disposition}`);
    },
    60000
  );

  test('a verb the run cannot take changes nothing', async () => {
    const { send } = await run('>>pa --> pb');
    await send({ user_response: 'ONE', observations: [opens('u1', { blocking: true })] });
    const refused = await send({
      gate_action: 'accept_alternative',
      remainder: { mode: 'replace', nodes: [{ id: 'fresh', promptId: 'pa' }] },
    });
    expect(refused).toContain('gate_action:"accept_alternative" refused');
    expect(refused).toContain('Nothing was recorded.');
    expect(await send({ user_response: 'looked' })).toContain('BODY-pb');
  }, 60000);

  test('a gate the request names for every step reviews the step an unknown inserted', async () => {
    const { send } = await run('>>pa --> pb', { gates: ['tone'] });
    await send({
      user_response: 'ONE',
      gate_verdict: PASS,
      observations: [opens('u1', { blocking: true })],
    });
    const answered = await send({ user_response: 'looked' });
    expect(answered).toContain('Gate Review Required');
    expect(await send({ gate_verdict: PASS })).toContain('BODY-pb');
  }, 60000);
});
