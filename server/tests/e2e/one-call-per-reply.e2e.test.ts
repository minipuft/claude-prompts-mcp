// @lifecycle test - Follows each reply of a gated run as written; it must ask for one call, and the server must take it.
/**
 * The review form, the `Next:` line and the notices above them are printed by different parts of
 * the server. Each run here is followed the way its replies say, filled in every way they allow, two
 * calls deep, with an empty call after each. A reply fails when two places ask for different calls,
 * when none asks for one, when it points at text it does not carry, or when it shows an internal
 * name; a call fails when a reply asked for it and the server refused it. A new kind of gate is one
 * more row in `GATES`.
 *
 * Replies that name what a step owes without showing it are held to the step's own reply: at every
 * stop the run is paused, claimed and resumed, and a verdict, a `resume` and a `skip` no reply asked
 * for are sent. Whichever call those texts name has to be the one the step's reply asks for. Some
 * runs start with their review used up before any answer, where `skip` has nothing to go on with.
 *
 * MEASURED on `17a3285f1` (2026-12-30), by the longer walk this was cut from: of 8,686 calls, 173
 * that a reply asked for were refused, 168 of them a verdict on a step with no answer yet.
 */
import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';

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

type Args = Record<string, unknown>;
interface Reply {
  readonly text: string;
  readonly refused: boolean;
}

const SENTENCE = 'keep it short';
const GATES: Record<string, string> = {
  oc_check: `enforcement_mode: blocking
pass_criteria:
  - type: shell_verify
    shell_command: ["sh", "-c", "grep -q GOOD"]
    shell_stdin_source: agent_response
`,
  oc_judged: `enforcement_mode: blocking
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
const DEPTH = 2;
const HEADERS = ['Context', 'Analysis', 'Goals', 'Execution', 'Evaluation', 'Refinement'];

// ---- reading a reply
const FIELDS = ['user_response', 'gate_verdict', 'gate_action'] as const;
const fieldsIn = (text: string): string =>
  FIELDS.filter((field) => new RegExp(`\\b${field}(=|: |\`)`).test(text)).join('+') || 'chain_id';

/** Every call a reply asks for, by the fields it names, and where. */
function callsAskedFor(text: string): Map<string, string[]> {
  const asked = new Map<string, string[]>();
  const add = (where: string, call: string) => asked.set(call, [...(asked.get(call) ?? []), where]);
  for (const fence of text.matchAll(/```\n(chain_id=[^]*?)\n```/g))
    add('form', fieldsIn(fence[1]!));
  for (const line of text.split('\n')) {
    // The saved answer may be replaced along with the verdict; that is offered, not asked for.
    if (line.startsWith('Next:')) add('Next', fieldsIn(line.replace(/ \(to replace .*$/, '')));
    if (line.startsWith('**Resume with:**')) add('Resume', fieldsIn(line));
    if (line.startsWith('Continue: ')) add('Continue', fieldsIn(line));
    if (/^Your answer to step \d+ is saved, but/.test(line)) {
      add('notice', /gate_action=/.test(line) ? 'gate_action' : 'user_response');
    }
  }
  return asked;
}

/** The fields a sentence asks for, read from its words; a field it rules out does not count. */
const fieldsNamed = (sentence: string): string =>
  FIELDS.filter((field) =>
    new RegExp(`\\b${field}\\b`).test(
      sentence.replace(/with no `gate_verdict`|\(no gate_verdict\)|without a gate_verdict/g, '')
    )
  ).join('+');

const offersSkip = (text: string): boolean => /gate_action(=|: )"skip"/.test(text);

/** The verdict a reply's form asks for, filled in; a judged report quotes the shown answer. */
function filledVerdict(text: string, overall: 'PASS' | 'FAIL'): Args {
  const met = overall === 'PASS';
  const printed = /gate_verdict=(\{\n[^]*?\n\})/.exec(text)?.[1];
  if (printed === undefined) return { overall, rationale: 'reviewed' };
  const form = JSON.parse(printed.replaceAll('true|false', String(met))) as {
    overall: string;
    rationale: string;
    reminders?: unknown;
    per_gate?: Array<{ passed: boolean; rationale: string; evaluation?: any }>;
  };
  Object.assign(form, { overall, rationale: 'reviewed' });
  delete form.reminders;
  const shown = /output under review:\n`+\n([^]*?)\n````/.exec(text)?.[1] ?? '';
  for (const gate of form.per_gate ?? []) {
    Object.assign(gate, { passed: met, rationale: 'reviewed' });
    for (const seen of gate.evaluation?.observations ?? []) {
      const target_digest = gate.evaluation.binding.target_digest;
      const evidence = [{ target_digest, start: 0, end: 4, quote: shown.slice(0, 4) }];
      Object.assign(seen, {
        state: met ? 'met' : 'unmet',
        value: met,
        evidence,
        rationale: 'read',
      });
    }
  }
  return form as unknown as Args;
}

/** What is wrong with a reply, in words; empty when it can be followed. */
function faultsIn(text: string): string[] {
  const faults: string[] = [];
  const asked = callsAskedFor(text);
  if (asked.size > 1) faults.push(`asks for ${asked.size} calls: ${JSON.stringify([...asked])}`);
  if (asked.size === 0) faults.push('asks for no call');
  // The last step's review form is its whole call to action (R96), and so is a single prompt's,
  // which shows no progress line: either may go without the line.
  const line = /^(Next:|Continue: |\*\*Resume with:\*\*)/m.test(text);
  const form = [...asked.values()].some((places) => places.includes('form'));
  const formOnly = text.includes('→ Final step') || !text.includes('→ Progress');
  if (!line && !(formOnly && form)) faults.push('has no Next line');
  // A colon leads into the form, so no other sentence may stand between them.
  if (/(verdict on it|submit both|then submit): \S/.test(text))
    faults.push('runs on after a colon');
  // A form that ends the answer on the worker's block and a line that does not are two answers.
  const block = /^user_response="[^]*?HANDOFF RESULT\nnode: (\S+?)"$/m.exec(text)?.[1];
  const next = text.split('\n').find((row) => row.startsWith('Next:')) ?? '';
  if (block !== undefined && next.includes('user_response=') && !next.includes(`node: ${block}`)) {
    faults.push(`its Next line leaves out the worker's block: ${next}`);
  }
  if (/output above/.test(text)) faults.push('points at an answer it does not carry');
  if (text.includes('__phase_guard__')) faults.push('names __phase_guard__');
  const bare = text.split('\n').find((row) => /temp_\d/.test(row) && !row.includes(SENTENCE));
  if (bare !== undefined) faults.push(`names a typed sentence only by its id: ${bare}`);
  return faults;
}

describe('Streamable HTTP: each reply of a held run asks for one call the server takes', () => {
  const roots = createHermeticRoots('one-call-per-reply-e2e');
  const marker = path.join(roots.root, 'check-passes');
  let server: ReturnType<typeof startServerWithHttp>;
  let client: ModernMcpClient;
  let requestId = 1;

  const call = async (args: Args, tool = 'prompt_engine'): Promise<Reply> => {
    const outcome = await client.callToolWithNotifications(tool, args, requestId++);
    const result = outcome.result as { content?: Array<{ text?: string }>; isError?: boolean };
    const text = (result.content ?? []).map((part) => part.text ?? '').join('\n');
    return { text, refused: result.isError === true };
  };

  beforeAll(async () => {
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
    server = startServerWithHttp(port, {
      env: {
        HOME: roots.home,
        MCP_WORKSPACE: workspace,
        MCP_RUNTIME_ROOT: roots.runtimeRoot,
        MCP_SHELL_VERIFY_ALLOWLIST: `sh -c grep -q GOOD\ntest -f ${marker}`,
      },
    });
    await waitForHealth(`http://127.0.0.1:${port}`, { timeout: 45000, interval: 200 });
    client = new ModernMcpClient(`http://127.0.0.1:${port}`, 'one-call-per-reply-e2e');
    const author = (id: string, more: Args) =>
      call(
        {
          resource_type: 'prompt',
          action: 'create',
          id,
          category: 'general',
          name: id,
          description: `e2e ${id}`,
          user_message_template: `Do ${id}.`,
          ...more,
        },
        'resource_manager'
      );
    await author('oc_say', {});
    await author('oc_after', {});
    // A step no gate grades: a verdict on it is refused, and the refusal has to name the call.
    await author('oc_bare', {
      gate_configuration: { exclude: ['content-structure'], framework_gates: false },
    });
    await author('oc_far', {
      chain_steps: [
        { promptId: 'oc_say', stepName: 'Far', subagentModel: 'standard', await: 'run' },
        { promptId: 'oc_after', stepName: 'End' },
      ],
    });
  }, 60000);
  afterAll(async () => {
    await killServer(server);
    roots.cleanup();
  });

  let written = 0;
  /** What a poor answer lacks: the word its check looks for, or the framework's sections too. */
  let poorLacksSections = false;
  const answer = (good: boolean, reply: string, node: string | undefined): string => {
    // A command check reads GOOD in the answer; a typed one reads the marker file.
    if (good) writeFileSync(marker, '');
    else rmSync(marker, { force: true });
    const tag = `Answer ${++written}.`;
    const said = `${good ? 'GOOD' : 'Poor'} and said plainly here. ${tag} `.repeat(6);
    const body =
      good || !poorLacksSections
        ? HEADERS.map((name) => `## ${name}\n\n${said}`)
        : [`Too thin. ${tag}`];
    // Only a reply that names the worker's block has one to end on.
    const block =
      node !== undefined && reply.includes(`node: ${node}`)
        ? [`HANDOFF RESULT\nnode: ${node}`]
        : [];
    return [...body, ...block].join('\n\n');
  };

  /** What the pause, claim and resume replies ask for, against the call the step's reply asked for. */
  const faultsWhilePaused = async (
    send: (args: Args) => Promise<Reply>,
    asked: string,
    block: string | undefined
  ): Promise<string[]> => {
    const paused = await send({ gate_action: 'pause' });
    const token = /Recovery token: `([^`]+)`/.exec(paused.text)?.[1];
    const claimed = await call({ claim_token: token });
    const resumed = await send({ gate_action: 'resume' });
    const faults: string[] = [];
    for (const [verb, reply] of Object.entries({ paused, claimed, resumed })) {
      if (reply.refused) faults.push(`${verb}: refused: ${reply.text.slice(0, 200)}`);
      const owed = reply.text.split('\n').filter((line) => line.startsWith('- '));
      // A step whose review is not open yet leaves the verdict to its own reply.
      const same = owed.find(
        (line) =>
          fieldsNamed(line) === asked ||
          (asked === 'user_response' && line.includes("if the step's reply asked for one"))
      );
      if (same === undefined) faults.push(`${verb}: does not ask for ${asked}: ${owed.join(' ')}`);
      else if (block !== undefined && !same.includes(`node: ${block}`))
        faults.push(`${verb}: leaves out the worker's block: ${same}`);
    }
    return faults;
  };

  /**
   * What a `resume` no reply asked for is told: refused, and sent to the same call. On a review used
   * up with no answer saved, a `skip` and an answer with its verdict are told the same.
   */
  const faultsInRefusedCalls = async (
    send: (args: Args) => Promise<Reply>,
    asked: string,
    shown: string,
    node: string | undefined
  ): Promise<string[]> => {
    const faults: string[] = [];
    const calls: Array<[string, Args]> = [['resume', { gate_action: 'resume' }]];
    if (asked === 'gate_action' && !offersSkip(shown)) {
      calls.push(
        ['skip', { gate_action: 'skip' }],
        [
          'answer and PASS',
          { user_response: answer(true, `node: ${node}`, node), gate_verdict: PASS },
        ]
      );
    }
    for (const [label, args] of calls) {
      const { text, refused } = await send(args);
      const named = fieldsNamed(/\bSend (.*)$/m.exec(text)?.[1] ?? '');
      if (!refused) faults.push(`${label}: accepted: ${text.slice(0, 200)}`);
      // With no review open, `resume` is told only that nothing here waits for it, and a run held
      // for a worker answers any empty call with that worker's own instructions.
      else if ((label !== 'resume' || text.includes('this run is holding')) && named !== asked)
        faults.push(`${label}: names ${named}, not ${asked}: ${text}`);
    }
    return faults;
  };

  /** Each way to fill in the calls a reply asks for. */
  function movesFrom(reply: string, node: string | undefined): Array<[string, () => Args]> {
    const verdicts = /"overall": "PASS\|FAIL"|"evaluation"/.test(reply)
      ? (['PASS', 'FAIL'] as const)
      : (['FAIL'] as const);
    const moves: Array<[string, () => Args]> = [];
    for (const fields of callsAskedFor(reply).keys()) {
      if (fields === 'gate_action') {
        moves.push(
          [UNASKED, () => ({ gate_verdict: { overall: 'FAIL', rationale: 'poor' } })],
          ['retry', () => ({ gate_action: 'retry' })],
          ...(offersSkip(reply)
            ? [['skip', () => ({ gate_action: 'skip' })] as [string, () => Args]]
            : [])
        );
      } else if (fields === 'chain_id') {
        moves.push(['go on', () => ({})]);
      } else if (fields === 'gate_verdict') {
        for (const v of verdicts)
          moves.push([v, () => ({ gate_verdict: filledVerdict(reply, v) })]);
      } else if (fields === 'user_response') {
        moves.push([UNASKED, () => ({ gate_verdict: { overall: 'FAIL', rationale: 'poor' } })]);
        for (const good of [true, false]) {
          moves.push([
            good ? 'good' : 'poor',
            () => ({ user_response: answer(good, reply, node) }),
          ]);
        }
      } else {
        // An answer with its verdict. A PASS on an answer its check fails is refused, and should be.
        for (const [good, v] of [
          [true, 'PASS'],
          [false, 'FAIL'],
        ] as const) {
          moves.push([
            `${good ? 'good' : 'poor'} and ${v}`,
            () => ({
              user_response: answer(good, reply, node),
              gate_verdict: filledVerdict(reply, v),
            }),
          ]);
        }
      }
    }
    return moves;
  }

  const PASS = { overall: 'PASS', rationale: 'reviewed' };
  const UNASKED = 'a FAIL nobody asked for';
  const FRAMED = '^CAGEERF ';
  const CHECK = ':: verify:"test -f MARKER" max:1';
  // [what holds the step, command, the handed-off node, steps answered before the walk, whether the
  // review is used up before any answer]
  test.each<[string, string, string | undefined, number, boolean?]>([
    ['a typed sentence', `>>oc_say :: "${SENTENCE}" --> oc_after`, undefined, 0],
    ['a typed sentence, last step', `>>oc_after --> oc_say :: "${SENTENCE}"`, undefined, 1],
    ['a typed sentence, single prompt', `>>oc_say :: "${SENTENCE}"`, undefined, 0],
    ['a command gate', '>>oc_say :: oc_check --> oc_after', undefined, 0],
    ['a command gate over sections', '>>oc_say :: oc_check --> oc_after', undefined, 0],
    ['a judged gate', '>>oc_say :: oc_judged --> oc_after', undefined, 0],
    ['a typed check', `>>oc_say ${CHECK} --> oc_after`, undefined, 0],
    ['a typed check on a step with no gate', `>>oc_bare ${CHECK} --> oc_after`, undefined, 0],
    [
      'the same, attempts left',
      `>>oc_bare ${CHECK.replace('max:1', 'max:2')} --> oc_after`,
      undefined,
      0,
    ],
    [
      'a typed sentence and a typed check',
      `>>oc_say :: "${SENTENCE}" ${CHECK} --> oc_after`,
      undefined,
      0,
    ],
    ['a typed check over sections', `${FRAMED}>>oc_say ${CHECK} --> oc_after`, undefined, 0],
    ['sections, handed off', `${FRAMED}>>oc_after ==> oc_say --> oc_after`, 'n2', 1],
    ['a command gate, handed off', '>>oc_after ==> oc_say :: oc_check --> oc_after', 'n2', 1],
    ['a typed check, handed off', `>>oc_after ==> oc_say ${CHECK} --> oc_after`, 'n2', 1],
    ['sections, detached', `${FRAMED}>>oc_far`, 'far', 0],
    ['no answer, review used up', `>>oc_say :: "${SENTENCE}" --> oc_after`, undefined, 0, true],
    [
      'no answer, review used up, last step',
      `>>oc_after --> oc_say :: "${SENTENCE}"`,
      undefined,
      1,
      true,
    ],
    ['no answer, review used up, single prompt', `>>oc_say :: "${SENTENCE}"`, undefined, 0, true],
    [
      'no answer, review used up, handed off',
      `>>oc_after ==> oc_say :: "${SENTENCE}" --> oc_after`,
      'n2',
      1,
      true,
    ],
  ])(
    '%s',
    // The default keeps Jest from passing its `done` callback where a row leaves the flag out.
    async (name, command, node, answered, usedUp = false) => {
      poorLacksSections = name.includes('sections');
      const faults: string[] = [];
      let taken = 0;
      const follow = async (trail: readonly string[]): Promise<void> => {
        let reply = await call({ command: command.replace('MARKER', marker) });
        const id = /chain_id="(chain-[^"]+)"/.exec(reply.text)?.[1];
        const send = async (args: Args) => {
          reply = await call({ chain_id: id, ...args });
        };
        for (let i = 0; i < answered; i++) {
          await send({ user_response: answer(true, '', undefined), gate_verdict: PASS });
        }
        if (usedUp) {
          for (let i = 0; i < 2; i++) await send({ gate_verdict: { ...PASS, overall: 'FAIL' } });
          if (trail.length === 0 && offersSkip(reply.text)) faults.push('offers a refused skip');
        }
        let before = '';
        for (const label of trail) {
          before = [...callsAskedFor(reply.text).keys()].join();
          const move = movesFrom(reply.text, node).find(([name]) => name === label);
          if (move === undefined) throw new Error(`${trail.join(' > ')}: ${label} is gone`);
          await send(move[1]());
          taken++;
        }
        const at = trail.join(' > ') || 'start';
        if (reply.refused && trail.at(-1) === UNASKED) {
          const named = fieldsNamed(/\b[Ss]end (.*)$/m.exec(reply.text)?.[1] ?? '');
          if (named !== before) faults.push(`${at}: names ${named}, not ${before}: ${reply.text}`);
          return;
        }
        if (reply.refused) {
          faults.push(`${at}: refused, though asked for: ${reply.text.slice(0, 200)}`);
          return;
        }
        if (/Chain (run already )?complete|Execution complete\./.test(reply.text)) return;
        faults.push(...faultsIn(reply.text).map((fault) => `${at}: ${fault}`));
        const moves = movesFrom(reply.text, node);
        const shown = reply.text;
        // An empty call shows where the run stands; that reply is held to the same rules.
        if (trail.length > 0 && !callsAskedFor(reply.text).has('chain_id')) {
          await send({});
          // A run held for a worker refuses it (documented); no reply asked for it.
          const seen = reply.refused ? [] : faultsIn(reply.text);
          faults.push(...seen.map((fault) => `${at} > empty call: ${fault}`));
        }
        const [asked] = callsAskedFor(shown).keys();
        if (trail.at(-1)?.endsWith('FAIL') && asked === 'gate_verdict') {
          faults.push(`${at}: asks for a verdict on the answer that was just failed`);
        }
        if (asked !== undefined && asked !== 'chain_id') {
          const block = asked.includes('user_response') && /node: ([\w-]+)>?"$/m.exec(shown)?.[1];
          const sendAside = async (args: Args) => call({ chain_id: id, ...args });
          const wrong = [
            ...(await faultsWhilePaused(sendAside, asked, block || undefined)),
            ...(await faultsInRefusedCalls(sendAside, asked, shown, node)),
          ];
          faults.push(...wrong.map((fault) => `${at} > ${fault}`));
        }
        if (trail.length === DEPTH) return;
        for (const [label] of moves) await follow([...trail, label]);
      };
      await follow([]);
      expect(faults).toEqual([]);
      // A walk that stopped at its first reply would find nothing wrong.
      expect(taken).toBeGreaterThan(4);
    },
    60000
  );

  /** Start a run and return a sender for it, with the first reply. */
  const start = async (command: string) => {
    const first = await call({ command: command.replace('MARKER', marker) });
    const chain_id = /chain_id="(chain-[^"]+)"/.exec(first.text)?.[1];
    return { first, send: (args: Args) => call({ chain_id, ...args }) };
  };
  const only = (reply: Reply): string => {
    const asked = [...callsAskedFor(reply.text).keys()];
    return asked.length === 1 ? asked[0]! : JSON.stringify(asked);
  };
  test('a PASS sent alone says the failed typed check still holds the step', async () => {
    const run = await start(
      `>>oc_say :: "${SENTENCE}" ${CHECK.replace('max:1', 'max:2')} --> oc_after`
    );
    // Every section is there, so the typed check alone holds the step.
    const whole = answer(true, '', undefined);
    rmSync(marker);
    expect(only(await run.send({ user_response: whole }))).toBe('user_response');
    const reply = await run.send({ gate_verdict: PASS });
    expect(reply.refused).toBe(false);
    expect(reply.text).toContain('The shell check still holds the step');
    expect(only(reply)).toBe('user_response');
    const released = await run.send({ user_response: answer(true, '', undefined) });
    expect(released.refused).toBe(false);
  });

  test.each([
    ['oc_judged', "Semantic gate 'oc_judged' needs gate_verdict.per_gate["],
    ['oc_check', 'missing check results for oc_check'],
  ])(
    'a PASS on %s refused over a failed typed check says why, then names the call',
    async (gate, why) => {
      const run = await start(
        `>>oc_say :: ${gate} ${CHECK.replace('max:1', 'max:2')} --> oc_after`
      );
      const whole = answer(true, '', undefined);
      rmSync(marker);
      await run.send({ user_response: whole });
      const reply = await run.send({ gate_verdict: PASS });
      expect(reply.refused).toBe(true);
      expect(reply.text).toContain(why);
      expect(fieldsNamed(/\bSend (.*)$/m.exec(reply.text)?.[1] ?? '')).toBe('user_response');
      // A verdict sent again, with its evidence, would be taken and leave the step held.
      expect(reply.text).not.toContain('Resubmit');
    }
  );

  test('a detached result with missing sections is offered the one verdict it takes', async () => {
    const run = await start(`${FRAMED}>>oc_far`);
    const block = 'HANDOFF RESULT\nnode: far';
    const thin = await run.send({ user_response: `Too thin.\n\n${block}` });
    expect(thin.text).toContain('"overall": "FAIL"');
    expect(thin.text).not.toContain('PASS|FAIL');
    const again = await run.send({
      user_response: block,
      gate_verdict: { overall: 'FAIL', rationale: 'no sections' },
    });
    expect(again.refused).toBe(false);
    const whole = await run.send({ user_response: `${answer(true, '', undefined)}\n\n${block}` });
    expect(whole.refused).toBe(false);
    expect(whole.text).toContain('PASS|FAIL');
    const settled = await run.send({ user_response: block, gate_verdict: PASS });
    expect(settled.text).toMatch(/^Next: chain_id=/m);
  });

  test('a run held open for a detached worker asks for that worker, not for a step', async () => {
    const block = 'HANDOFF RESULT\nnode: far';
    const run = await start('>>oc_far');
    await run.send({});
    const held = await run.send({
      user_response: answer(true, '', undefined),
      gate_verdict: PASS,
    });
    expect(held.text).toContain('Every step has run');
    expect(held.text).toMatch(
      /^Next: .*user_response="<the result of step 1's worker, .*node: far>"$/m
    );
    const thin = await run.send({ user_response: `Too thin.\n\n${block}` });
    expect(thin.text).toContain('Every step has run');
    const failed = await run.send({
      user_response: block,
      gate_verdict: { overall: 'FAIL', rationale: 'no sections' },
    });
    // The failed result is due again: no other line may ask for a verdict on it.
    expect(failed.text).toContain("send each worker's new result as user_response");
    expect(failed.text).not.toContain('answer each with gate_verdict');
    await run.send({ user_response: `${answer(true, '', undefined)}\n\n${block}` });
    const done = await run.send({ user_response: block, gate_verdict: PASS });
    expect(done.text).toContain('Chain complete');
  });
});
