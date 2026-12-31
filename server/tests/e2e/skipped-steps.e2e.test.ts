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

  // First, because the figures cover the newest 50 rows: once that page is full, old rows leave it.
  test('the figures over all runs leave a passed-over step and its gate out', async () => {
    const figures = async () => {
      const view = await text('system_control', { action: 'analytics', operation: 'view' });
      const read = (label: string) =>
        Number(new RegExp(`${label}\\*\\*: (\\d+)`).exec(view)?.[1] ?? 0);
      return {
        recorded: read('Steps Recorded'),
        ended: read('Completed') + read('Held for a review or check') + read('Failed'),
        skipped: read('Skipped or replaced, never run'),
        bypassedTone: Number(/`tone`:[^\n]*\n {2}- Bypassed: (\d+)/.exec(view)?.[1] ?? 0),
      };
    };
    const before = await figures();
    const { send } = await run('>>pa --> toned');
    const reply = await send({
      user_response: 'ONE',
      observations: [opens('u1', { target_step_id: 'n2' }), irrelevant('u1')],
    });
    expect(reply).toContain('its gate `tone`');
    const after = await figures();
    expect(after).toEqual({
      ...before,
      recorded: before.recorded + 1,
      ended: before.ended + 1,
      skipped: before.skipped + 1,
    });
  }, 60000);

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
    expect(rows).toContain(
      '`skipped` step 3 `n3` · toned · unknown `u1` is irrelevant: out of scope'
    );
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
    expect(rows).toContain('`skipped` step 4 `n3` · pb · unknown `u1` is irrelevant: out of scope');
    expect(rows).toContain('`skipped` step 5 `n4` · toned · replaced by `fresh`');

    expect(await send({ user_response: 'FRESH' })).toContain('Chain complete');
    // Six steps in all: four written, one inserted, one put in by the remainder. Four ran.
    const line = await summary();
    expect(line).toContain('planned 6 / executed 4');
    expect(line).toContain('nodes inserted 1 / skipped 2 · interrupts 1 / remainders 1');
  }, 60000);

  test('an inserted step that was replaced gives its place back, so the run pauses again', async () => {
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
    expect(next).toContain('Chain Paused');
    expect(next).not.toContain('BODY-pb');
    await send({ gate_action: 'resume' });
    // `inv-u2` is still in the plan, so the limit of one is spent and a third is not given a step.
    const third = await send({
      user_response: 'looked',
      observations: [opens('u3', { blocking: true })],
    });
    expect(third).toContain('BODY-pb');
    expect(await send({ user_response: 'LAST' })).toContain('Chain complete');
    const rows = await steps();
    expect(rows).toContain('`skipped` step 2 `inv-u1` · investigate_unknown · replaced by');
    expect(rows).toContain('`completed` step 2 `fresh` · pa');
    // Every step the run held is in one count or the other.
    const line = await summary();
    expect(line).toContain('planned 6 / executed 4');
    expect(line).toContain('nodes inserted 2 / skipped 2');
  }, 60000);

  // The two outcomes below are how it works today. The owner has been asked which is right.
  test('the line names a chain gate only when no step is left for it to review', async () => {
    await make('prompt', 'whole', {
      category: 'general',
      user_message_template: 'WHOLE',
      gate_configuration: {
        framework_gates: false,
        exclude: ['content-structure'],
        include: ['tone'],
      },
      chain_steps: ['pa', 'pb'].map((promptId) => ({ promptId, stepName: promptId })),
    });
    const about = { observations: [opens('u1', { target_step_id: 'pb' })] };

    // Skipped before the step ahead of it is answered: the gate moves to that step.
    const before = await run('>>whole');
    await before.send(about);
    expect(await before.send({ observations: [irrelevant('u1')] })).toContain(
      'Skipped step 2 `pb` (unknown `u1` is irrelevant).'
    );
    expect(await before.send({ user_response: 'ONE' })).toContain('Gate Review Required');

    // Skipped by the call that answers it: the run ends there and the gate reviews nothing.
    const beside = await run('>>whole');
    await beside.send(about);
    const last = await beside.send({ user_response: 'ONE', observations: [irrelevant('u1')] });
    expect(last).toContain(
      'Skipped step 2 `pb` (unknown `u1` is irrelevant), and with it its gate `tone`.'
    );
    expect(last).toContain('Chain complete');
  }, 60000);

  test('a gate typed on a replaced step moves to the new one, so the line does not name it', async () => {
    const { send } = await run('>>pa --> pb :: tone');
    await send({ user_response: 'ONE', observations: [opens('u1', { blocking: true })] });
    const reply = await send({
      user_response: 'looked',
      remainder: { mode: 'replace', nodes: [{ id: 'fresh', promptId: 'pa' }] },
    });
    expect(reply).toContain('Skipped step 3 `n2` (replaced by `fresh`).');
  }, 60000);

  // A registered gate keeps its target on the run's plan, a written-out one on the gate itself.
  test.each([
    { how: 'by step id', aim: { target_step_id: 'n3' } },
    { how: 'by step number', aim: { target_step_number: 3 } },
    { how: 'by position', aim: { apply_to_steps: [3] } },
  ])(
    'a registered gate aimed $how at a skipped or replaced step is named with it',
    async ({ aim }) => {
      const gates = [{ id: 'tone', ...aim }];
      const start = () => run('>>pa --> pb --> pb', { gates });
      const skipped = await start();
      const reply = await skipped.send({
        user_response: 'ONE',
        observations: [opens('u1', { target_step_id: 'n3' }), irrelevant('u1')],
      });
      expect(reply).toContain(
        'Skipped step 3 `n3` (unknown `u1` is irrelevant), and with it its gate `tone`.'
      );
      expect(await skipped.steps()).toMatch(/↪ `tone` BYPASS — Skipped the gate `tone` with its/);

      const replaced = await start();
      await replaced.send({
        user_response: 'ONE',
        observations: [opens('u1', { blocking: true })],
      });
      const next = await replaced.send({
        user_response: 'looked',
        remainder: { mode: 'replace', nodes: [{ id: 'fresh', promptId: 'pa' }] },
      });
      expect(next).toContain('`n2` (replaced by `fresh`).');
      // A position counts the run's steps, so the new step 3 takes a gate aimed by position.
      const moves = 'apply_to_steps' in aim;
      expect(next).toContain(
        `\`n3\` (replaced by \`fresh\`)${moves ? '.' : ', and with it its gate `tone`.'}`
      );
      const ended = await replaced.send({ user_response: 'FRESH' });
      expect(ended).toContain(moves ? 'Gate Review Required' : 'Chain complete');
    },
    60000
  );

  test('a gate both typed on a replaced step and aimed at it moves, so the line leaves it out', async () => {
    const { send } = await run('>>pa --> pb :: tone', {
      gates: [{ id: 'tone', target_step_id: 'n2' }],
    });
    await send({ user_response: 'ONE', observations: [opens('u1', { blocking: true })] });
    const reply = await send({
      user_response: 'looked',
      remainder: { mode: 'replace', nodes: [{ id: 'fresh', promptId: 'pa' }] },
    });
    expect(reply).toContain('Skipped step 3 `n2` (replaced by `fresh`).');
    expect(await send({ user_response: 'FRESH' })).toContain('Gate Review Required');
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

  test.each([
    { sent: 'gate_action "skip" with nothing to skip', more: { gate_action: 'skip' } },
    {
      sent: 'a remainder with no blocking unknown open',
      more: { remainder: { mode: 'replace', nodes: [{ id: 'fresh', promptId: 'pa' }] } },
    },
  ])(
    'a refused call names what it did record: $sent',
    async ({ more }) => {
      const { send, steps } = await run('>>pa --> pb --> toned --> pb');
      await send({ user_response: 'ONE', observations: [opens('u1', { target_step_id: 'n3' })] });
      const refused = await send({ ...more, observations: [irrelevant('u1')] });
      expect(refused).toContain(
        'Nothing was recorded except the unknowns you sent and what they skipped.'
      );
      expect(refused).not.toContain('Nothing was recorded.');
      expect(refused).toContain('Skipped step 3 `n3` (unknown `u1` is irrelevant)');
      expect(await steps()).toContain('`skipped` step 3 `n3`');
      // Control: the same call without the unknown records nothing, and says so.
      expect(await send(more)).toContain('Nothing was recorded.');
    },
    60000
  );

  test('a refused call says whether the unknowns it kept added a step', async () => {
    const { send } = await run('>>pa --> pb --> toned --> pb');
    await send({ user_response: 'ONE' });
    const skip = { gate_action: 'skip' };
    expect(await send({ ...skip, observations: [opens('u1')] })).toContain(
      'Nothing was recorded except the unknowns you sent.'
    );
    expect(await send({ ...skip, observations: [opens('u2', { blocking: true })] })).toContain(
      'Nothing was recorded except the unknowns you sent and the step they added.'
    );
    expect(await send({ user_response: 'TWO' })).toContain('is u2 needed?');
  }, 60000);

  test.each([
    { sent: 'by name, for this step', gate: 'tone', graded: 'n2' },
    {
      sent: 'written out, for a later step',
      gate: { name: 'Aim', criteria: ['Names the aim'], target_step_id: 'n3' },
      graded: 'n3',
    },
  ])(
    'a refused call names the gates it kept: $sent',
    async ({ gate, graded }) => {
      const { send } = await run('%lean >>pa --> pb --> pa --> pb');
      await send({ user_response: 'ONE' });
      const refused = await send({ gate_action: 'skip', gates: [gate] });
      expect(refused).toContain('Nothing was recorded except the gates you sent.');
      // The gate was kept: it reviews the step it was sent for.
      let answered = await send({ user_response: 'TWO' });
      if (graded === 'n3') answered = await send({ user_response: 'THREE' });
      expect(answered).toContain('Gate Review Required');
      // Control: a refused call that sends no gates names none, though the review is open.
      expect(await send({ gate_action: 'skip' })).toContain('Nothing was recorded.');
    },
    60000
  );

  test('a verdict refused after its remainder was taken names the remainder', async () => {
    const { send } = await run('>>pa --> pb');
    await send({ user_response: 'ONE', observations: [opens('u1', { blocking: true })] });
    const refused = await send({
      gate_verdict: FAIL,
      remainder: { mode: 'append', nodes: [{ id: 'more', promptId: 'pa' }] },
    });
    expect(refused).toContain('Nothing was recorded except the remainder you sent.');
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
