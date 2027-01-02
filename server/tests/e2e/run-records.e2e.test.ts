// @lifecycle test - What the lists, the history and the printed advice say about a run afterwards.
/**
 * Found 2026-12-30 by driving a built server as a first-time client would (sweep entries 10, 11,
 * 12, 13 and 19). A step a shell check was holding read `completed` in the history; a cancelled
 * run and a finished one read `🟢 Active`, the finished one at "Step 3/2"; the `session clear`
 * printed after an abort was refused as printed; `session inspect` did not take the chain id its
 * own list shows; and a `Re-run:` line spelled `"undefined"` for every argument nobody passed.
 * A second reader then found a retried check reading as done, and an ended run's `Run ended`
 * line showing on a new run that had taken its chain id. A third found a held step shown again
 * reading `working`, and a skipped review writing `completed` under a check that still held.
 *
 * What was left that day, about a run that has ended or been cleared: `clear` said the history
 * was removed; the next run took the cleared id and `steps` listed both; a cancelled run's step
 * still read `working`; a skipped check left no note; a run finished by a verdict on a detached
 * step had no `Run ended`; finished steps read `0ms`; `retry` left the old attempt number on the
 * record; and an answer whose call then failed read `completed`, its check never passed.
 */
import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';

import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { createHermeticRoots, type HermeticRoots } from './helpers/child-env.js';
import { killServer } from './helpers/http-mcp-client.js';
import { stdioClient } from './helpers/stdio-mcp-client.js';

describe('the records of a run agree with the run', () => {
  let roots: HermeticRoots;
  let client: ReturnType<typeof stdioClient>;
  let marker: string;
  /** A file nothing writes: the check on it keeps failing. */
  let never: string;

  const text = async (name: string, args: Record<string, unknown>): Promise<string> =>
    ((await client.call(name, args)).content ?? []).map((part) => part.text ?? '').join('\n');
  const engine = (args: Record<string, unknown>) => text('prompt_engine', args);
  const control = (args: Record<string, unknown>) => text('system_control', args);
  const steps = (runId: string) =>
    control({ action: 'execution_history', operation: 'steps', session_id: runId });
  const listed = async (chainId: string): Promise<string> => {
    const list = await control({ action: 'session', operation: 'list' });
    const block = list.split('### ').find((part) => part.includes(`\`${chainId}\``));
    if (block === undefined) throw new Error(`${chainId} is not listed:\n${list}`);
    return block;
  };
  const start = async (command: string): Promise<string> => {
    const reply = await engine({ command });
    const chainId = /chain_id[=:] ?"(chain-[A-Za-z0-9_#-]+)"/.exec(reply)?.[1];
    if (chainId === undefined) throw new Error(`no chain id in: ${reply.slice(0, 400)}`);
    return chainId;
  };

  /** `execution_history list`, newest first, cut to the run `chainId` names. */
  const series = async (chainId: string): Promise<string> => {
    const list = await control({ action: 'execution_history', operation: 'list' });
    return list.split('### ').find((part) => part.includes(`\`${chainId}\``)) ?? '';
  };
  /** The server's own database, for what no reply prints and for the one fault a test forces. */
  const database = <T>(work: (db: DatabaseSync) => T): T => {
    const found = readdirSync(roots.root, { recursive: true, encoding: 'utf8' })
      .filter((file) => path.basename(file) === 'state.db')
      .map((file) => path.join(roots.root, file));
    if (found[0] === undefined || !existsSync(found[0])) throw new Error('no state.db');
    const db = new DatabaseSync(found[0]);
    try {
      db.exec('PRAGMA busy_timeout=3000');
      return work(db);
    } finally {
      db.close();
    }
  };
  /** The statuses a run's steps are left at, each step's newest row. */
  const standing = async (runId: string): Promise<string[]> =>
    [...(await steps(runId)).matchAll(/^- \S+ `(\w+)` step (\d+)/gm)].map(
      (match) => `${match[2]} ${match[1]}`
    );
  const held = async (): Promise<number> =>
    Number(/Held for a review or check: (\d+)/.exec(await control({ action: 'status' }))?.[1]);

  beforeAll(async () => {
    roots = createHermeticRoots('run-records-e2e');
    const workspace = path.join(roots.root, 'workspace');
    mkdirSync(workspace, { recursive: true });
    marker = path.join(roots.root, 'ready');
    never = path.join(roots.root, 'never');
    client = stdioClient({
      HOME: roots.home,
      MCP_WORKSPACE: workspace,
      MCP_RUNTIME_ROOT: roots.runtimeRoot,
      MCP_SHELL_VERIFY_ALLOWLIST: `test -f ${marker}\ntest -f ${never}`,
    });
    for (const id of ['ra', 'rb']) {
      const made = await text('resource_manager', {
        resource_type: 'prompt',
        action: 'create',
        id,
        category: 'general',
        name: id,
        description: 'fixture',
        user_message_template: `BODY-${id}`,
        gate_configuration: { framework_gates: false, exclude: ['content-structure'] },
      });
      expect(made).toContain('Created');
    }
  }, 60000);

  afterAll(async () => {
    await killServer(client.proc);
    roots.cleanup();
  });

  test('a step its check holds reads as held, and as completed once released', async () => {
    const chainId = await start(`>>ra :: verify:"test -f ${marker}" --> >>rb`);
    expect(await engine({ chain_id: chainId, user_response: 'answer' })).toContain('FAILED');

    expect(await steps(chainId)).toContain('`input_required` step 1');
    expect(await steps(chainId)).not.toContain('`completed` step 1');
    expect(await series(chainId)).not.toContain('`completed` step 1');
    const status = await control({ action: 'status' });
    expect(status).toContain('- Completed: 0');
    expect(status).toContain('- Held for a review or check: 1');
    expect(await listed(chainId)).toContain('Held: shell check not passed');

    const inspected = await control({
      action: 'session',
      operation: 'inspect',
      session_id: chainId,
    });
    expect(inspected).toContain(`**Chain ID**: \`${chainId}\``);
    expect(inspected).toContain('Held: shell check not passed');

    // Showing the held step again writes a new row, which says what the answered one said.
    expect(await engine({ chain_id: chainId })).toContain('BODY-ra');
    expect(await steps(chainId)).toContain('`input_required` step 1');
    expect(await steps(chainId)).not.toContain('`working` step 1');
    expect(await held()).toBe(1);

    // The same answer resent captures nothing new; the released step still has to say so.
    writeFileSync(marker, 'ok');
    expect(await engine({ chain_id: chainId, user_response: 'answer' })).toContain('BODY-rb');
    expect(await steps(chainId)).toContain('`completed` step 1');
    // The check is re-armed on step 2, which has no answer yet: nothing is held.
    expect(await listed(chainId)).toContain('🟢 Active');

    await engine({ chain_id: chainId, user_response: 'second' });
    const finished = await listed(chainId);
    expect(finished).toContain('✅ Completed');
    expect(finished).toContain('Step 2/2');
  });

  test('a retried check still holds its step, and a skip records the release in order', async () => {
    const chainId = await start(`>>ra :: verify:"test -f ${never}" max:2 --> >>rb`);
    await engine({ chain_id: chainId, user_response: 'first' });
    await engine({ chain_id: chainId, user_response: 'second' });
    expect(await engine({ chain_id: chainId, gate_action: 'retry' })).toContain('Attempts Reset');

    expect(await steps(chainId)).toContain('`input_required` step 1');
    expect(await steps(chainId)).not.toContain('`completed` step 1');
    expect(await listed(chainId)).toContain('Held: shell check not passed');

    await engine({ chain_id: chainId, gate_action: 'skip' });
    const released = await series(chainId);
    // Newest first: step 2 was rendered after step 1 was let go.
    expect(released.indexOf('`working` step 2')).toBeGreaterThanOrEqual(0);
    expect(released.indexOf('`completed` step 1')).toBeGreaterThan(
      released.indexOf('`working` step 2')
    );
  });

  test('a skipped review does not release a step its check still holds', async () => {
    const chainId = await start(`>>ra :: 'be kind' :: verify:"test -f ${never}" --> >>rb`);
    // Held by its review from the start, but nothing has been answered yet.
    expect(await steps(chainId)).toContain('`working` step 1');

    const failed = { overall: 'FAIL', rationale: 'not kind enough' };
    await engine({ chain_id: chainId, user_response: 'answer' });
    await engine({ chain_id: chainId, gate_verdict: failed });
    await engine({ chain_id: chainId, gate_verdict: failed });
    expect(await engine({ chain_id: chainId, gate_action: 'skip' })).toContain(
      'The shell check still holds the step'
    );

    const rows = await series(chainId);
    expect(rows).toContain('`input_required` step 1');
    expect(rows).not.toContain('`completed` step 1');
  });

  test('a cancelled run is listed as cancelled, and its printed cleanup runs', async () => {
    const chainId = await start('>>ra --> >>rb');
    expect(await listed(chainId)).toContain('🟢 Active');

    const aborted = await engine({ chain_id: chainId, gate_action: 'abort' });
    const cancelled = await listed(chainId);
    expect(cancelled).toContain('🚫 Cancelled');
    expect(cancelled).not.toContain('Active');
    expect(await steps(chainId)).toContain('Run ended: 🚫 `cancelled`');

    const printed = /system_control\(([^)]*)\)/.exec(aborted)?.[1] ?? '';
    const args = Object.fromEntries(
      [...printed.matchAll(/(\w+):"([^"]*)"/g)].map((match) => [match[1], match[2]])
    );
    expect(await control(args)).toContain('Cleared');
    const after = await control({ action: 'session', operation: 'list' });
    expect(after).not.toContain(`\`${chainId}\``);

    // The next run takes the cleared run's chain id, and has not ended.
    expect(await start('>>ra --> >>rb')).toBe(chainId);
    expect(await listed(chainId)).toContain('🟢 Active');
    expect(await steps(chainId)).not.toContain('Run ended');
  });

  test('a cancelled run is no longer counted as held', async () => {
    const before = await held();
    const chainId = await start(`>>ra :: verify:"test -f ${never}" --> >>rb`);
    await engine({ chain_id: chainId, user_response: 'answer' });
    expect(await held()).toBe(before + 1);

    await engine({ chain_id: chainId, gate_action: 'abort' });
    expect(await held()).toBe(before);
  });

  test.each([
    ['aborted', (chainId: string) => engine({ chain_id: chainId, gate_action: 'abort' })],
    [
      'cleared by chain id while unfinished',
      (chainId: string) => control({ action: 'session', operation: 'clear', session_id: chainId }),
    ],
    [
      'cleared by session id while unfinished',
      async (chainId: string) => {
        const sessionId = /Session: `([^`]+)`/.exec(await listed(chainId))?.[1];
        return control({ action: 'session', operation: 'clear', session_id: sessionId });
      },
    ],
  ])('a run %s leaves no step reading unfinished', async (_how, end) => {
    const chainId = await start('>>rb --> >>ra');
    await engine({ chain_id: chainId, user_response: 'one' });
    expect(await standing(chainId)).toEqual(['1 completed', '2 working']);

    await end(chainId);

    expect(await steps(chainId)).toContain('Run ended: 🚫 `cancelled`');
    expect(await standing(chainId)).toEqual(['1 completed', '2 cancelled']);
    // Left for the next case: the run is gone, and its id is free.
    await control({ action: 'session', operation: 'clear', session_id: chainId });
  });

  test('clear keeps the step records and says so, and a reused id lists one run', async () => {
    const chainId = await start('>>ra --> >>ra --> >>rb');
    await engine({ chain_id: chainId, user_response: 'one' });
    const cleared = await control({ action: 'session', operation: 'clear', session_id: chainId });
    expect(cleared).toContain('Its step records stay in `execution_history`');
    expect(cleared).not.toContain('history have been removed');
    expect(await standing(chainId)).toEqual(['1 completed', '2 cancelled']);
    const first = database(
      (db) =>
        db
          .prepare('SELECT session_id FROM execution_records WHERE chain_id = ? LIMIT 1')
          .get(chainId) as { session_id: string }
    ).session_id;

    expect(await start('>>ra --> >>ra --> >>rb')).toBe(chainId);

    const newest = await steps(chainId);
    expect(await standing(chainId)).toEqual(['1 working']);
    expect(newest).toContain('1 earlier run(s) had this id too');
    expect(newest).toContain(`\`${first}\``);
    expect(await standing(first)).toEqual(['1 completed', '2 cancelled']);
  });

  test('a skipped check is noted in the history, as a skipped review is', async () => {
    const chainId = await start(`>>ra :: verify:"test -f ${never}" --> >>ra --> >>ra`);
    await engine({ chain_id: chainId, user_response: 'answer' });
    await engine({ chain_id: chainId, gate_action: 'skip' });

    const rows = await steps(chainId);
    expect(await standing(chainId)).toEqual(['1 completed', '2 working']);
    expect(rows).toContain('BYPASS (after attempt 1)');
    expect(rows).toContain(
      `Skipped the shell check \`test -f ${never}\` (gate_action "skip"). It did not pass.`
    );
    // One note: the release and the skip are one row.
    expect((await series(chainId)).match(/`completed` step 1/g)).toHaveLength(1);
  });

  test('a run finished by a verdict on a detached step says it ended', async () => {
    const gate = await text('resource_manager', {
      resource_type: 'gate',
      action: 'create',
      id: 'records-gate',
      name: 'records-gate',
      description: 'fixture',
      guidance: 'be kind',
    });
    expect(gate).toContain('records-gate');
    await text('resource_manager', {
      resource_type: 'prompt',
      action: 'create',
      id: 'detached_records',
      category: 'general',
      name: 'detached_records',
      description: 'fixture',
      user_message_template: 'chain',
      gate_configuration: { framework_gates: false, exclude: ['content-structure'] },
      chain_steps: [
        { promptId: 'ra', stepName: 'First' },
        { promptId: 'rb', stepName: 'A', await: 'run', inlineGateIds: ['records-gate'] },
        { promptId: 'ra', stepName: 'C' },
      ],
    });
    const chainId = await start('>>detached_records');
    const brief = await engine({ chain_id: chainId, user_response: 'first' });
    const token = /^node:\s*(\S+)\s*$/m.exec(brief)?.[1];
    const trailer = `HANDOFF RESULT\nnode: ${token}`;
    await engine({ chain_id: chainId });
    await engine({ chain_id: chainId, user_response: 'third' });
    await engine({ chain_id: chainId, user_response: `late\n\n${trailer}` });
    expect(await steps(chainId)).not.toContain('Run ended');

    const verdict = { overall: 'PASS', rationale: 'kind' };
    expect(
      await engine({ chain_id: chainId, gate_verdict: verdict, user_response: trailer })
    ).toContain('Chain complete');

    expect(await steps(chainId)).toContain('Run ended: ✅ `completed`');
    expect((await series(chainId)).match(/`completed` chain/g)).toHaveLength(1);
  });

  test("a finished step's duration is the time since it was shown", async () => {
    const chainId = await start('>>ra --> >>rb');
    await new Promise((resolve) => setTimeout(resolve, 400));
    await engine({ chain_id: chainId, user_response: 'one' });
    await new Promise((resolve) => setTimeout(resolve, 400));
    await engine({ chain_id: chainId, user_response: 'two' });

    const rows = await series(chainId);
    for (const step of [1, 2]) {
      const elapsed = new RegExp(`\`completed\` step ${step} .* (\\d+)ms`).exec(rows)?.[1];
      expect(Number(elapsed)).toBeGreaterThanOrEqual(400);
    }
    // The run's own row marks when it ended; it did no work of its own.
    expect(rows).toMatch(/`completed` chain · ra · \S+\n/);
    const analytics = await control({ action: 'analytics' });
    expect(analytics).not.toContain('**Average Step Duration**: 0ms');
  });

  test('the record of a held step follows the attempts retry gives back', async () => {
    const chainId = await start(`>>ra :: 'be brief' --> >>rb`);
    const failed = { overall: 'FAIL', rationale: 'not brief' };
    await engine({ chain_id: chainId, user_response: 'one', gate_verdict: failed });
    await engine({ chain_id: chainId, user_response: 'two', gate_verdict: failed });
    const attempt = (): number =>
      database((db) => {
        const row = db
          .prepare(
            `SELECT input_required_json AS hold FROM execution_records
             WHERE chain_id = ? AND input_required_json IS NOT NULL
             ORDER BY execution_id DESC LIMIT 1`
          )
          .get(chainId) as { hold: string };
        return (JSON.parse(row.hold) as { attempt: number }).attempt;
      });
    expect(attempt()).toBe(2);

    await engine({ chain_id: chainId, gate_action: 'retry' });

    expect(attempt()).toBe(0);
  });

  test('an answer whose call then failed does not read as done', async () => {
    const chainId = await start(`>>ra :: verify:"test -f ${never}" --> >>rb`);
    // The save of the failed check breaks, after the answer and its row were written.
    const fault = `NEW.state LIKE '%"attemptCount":1%' AND NEW.chain_id = '${chainId}'`;
    database((db) => {
      for (const on of ['UPDATE', 'INSERT']) {
        db.exec(
          `CREATE TRIGGER fault_${on} BEFORE ${on} ON chain_runs WHEN ${fault}
           BEGIN SELECT RAISE(ABORT, 'forced fault'); END`
        );
      }
    });
    try {
      expect(await engine({ chain_id: chainId, user_response: 'answer' })).toContain(
        'forced fault'
      );
    } finally {
      database((db) => db.exec('DROP TRIGGER fault_UPDATE; DROP TRIGGER fault_INSERT;'));
    }

    expect(await standing(chainId)).toEqual(['1 input_required']);
  });

  test('each listed row keeps the time it was written', async () => {
    const chainId = await start(`>>ra :: 'be brief' --> >>rb`);
    const wait = () => new Promise((resolve) => setTimeout(resolve, 60));
    await wait();
    const failed = { overall: 'FAIL', rationale: 'not brief' };
    await engine({ chain_id: chainId, user_response: 'one', gate_verdict: failed });
    await wait();
    const passed = { overall: 'PASS', rationale: 'brief' };
    await engine({ chain_id: chainId, user_response: 'two', gate_verdict: passed });

    const times = [...(await series(chainId)).matchAll(/step 1 `n1` · ra · (\S+Z)/g)].map(
      (match) => match[1]
    );
    // Shown, held, done: three moments, newest first.
    expect(times).toHaveLength(3);
    expect(new Set(times).size).toBe(3);
    expect([...times].sort().reverse()).toEqual(times);
  });

  test('a run the limit of runs per chain drops reads cancelled', async () => {
    await text('resource_manager', {
      resource_type: 'prompt',
      action: 'create',
      id: 'rc',
      category: 'general',
      name: 'rc',
      description: 'fixture',
      user_message_template: 'BODY-rc',
      gate_configuration: { framework_gates: false, exclude: ['content-structure'] },
    });
    const first = await start('>>rc --> >>rb');
    for (let run = 0; run < 9; run += 1) await start('>>rc --> >>rb');
    // Ten are kept: the first is still among them.
    expect(await standing(first)).toEqual(['1 working']);

    await start('>>rc --> >>rb');

    expect(await standing(first)).toEqual(['1 cancelled']);
    expect(await steps(first)).toContain('Run ended: 🚫 `cancelled`');
  });

  /** How many shell-check rows the server holds for the Stop hook. */
  const loopRows = (root: string): number => {
    const file = readdirSync(root, { recursive: true, encoding: 'utf8' }).find(
      (name) => path.basename(name) === 'verify-state.db'
    );
    if (file === undefined) return 0;
    const db = new DatabaseSync(path.join(root, file), { readOnly: true });
    try {
      return db.prepare('SELECT session_id FROM verify_active_state').all().length;
    } finally {
      db.close();
    }
  };

  test('clear by chain id takes the shell-check row with the run, as clear by session id does', async () => {
    const before = loopRows(roots.root);
    const chainId = await start(`>>ra :: verify:"test -f ${never}" loop:true --> >>rb`);
    await engine({ chain_id: chainId, user_response: 'answer' });
    expect(loopRows(roots.root)).toBe(before + 1);

    await control({ action: 'session', operation: 'clear', session_id: chainId });

    expect(loopRows(roots.root)).toBe(before);
    expect(await steps(chainId)).toContain('`cancelled`, removed by `session` `clear`');
  });

  test('a run whose server was killed reads cancelled after the next start', async () => {
    const runtimeRoot = path.join(roots.root, 'restart-runtime');
    const boot = () =>
      stdioClient({
        HOME: roots.home,
        MCP_WORKSPACE: path.join(roots.root, 'workspace'),
        MCP_RUNTIME_ROOT: runtimeRoot,
        MCP_SHELL_VERIFY_ALLOWLIST: `test -f ${never}`,
      });
    const reply = async (
      server: ReturnType<typeof stdioClient>,
      name: string,
      args: Record<string, unknown>
    ) => ((await server.call(name, args)).content ?? []).map((part) => part.text ?? '').join('\n');

    const first = boot();
    const started = await reply(first, 'prompt_engine', {
      command: `>>ra --> >>rb :: verify:"test -f ${never}" loop:true`,
    });
    const chainId = /chain_id[=:] ?"(chain-[A-Za-z0-9_#-]+)"/.exec(started)?.[1] ?? '';
    await reply(first, 'prompt_engine', { chain_id: chainId, user_response: 'one' });
    await reply(first, 'prompt_engine', { chain_id: chainId, user_response: 'two' });
    expect(loopRows(runtimeRoot)).toBe(1);
    await killServer(first.proc);

    const second = boot();
    try {
      // The new server's first call: nothing has built the pipeline yet.
      const history = await reply(second, 'system_control', {
        action: 'execution_history',
        operation: 'steps',
        session_id: chainId,
      });
      expect(history).toContain(
        'Run ended: 🚫 `cancelled`, removed at the next server start, its server having stopped'
      );
      expect(history).toContain('`cancelled` step 2');
      expect(history).not.toContain('`working`');
      expect(loopRows(runtimeRoot)).toBe(0);
    } finally {
      await killServer(second.proc);
    }
  }, 60000);

  test('every record names the workspace and local owner of its run', async () => {
    const chainId = await start('>>ra --> >>rb');
    await engine({ chain_id: chainId, user_response: 'one' });
    await engine({ chain_id: chainId, user_response: 'two' });
    expect(await steps(chainId)).toContain('Run ended: ✅ `completed`');

    // Over every run of this file: finished, detached, aborted, cleared and dropped.
    const unscoped = database((db) =>
      db
        .prepare(
          `SELECT chain_id, status, node_id FROM execution_records
           WHERE workspace_id IS NULL OR tenant_id IS NOT 'local'`
        )
        .all()
    );
    expect(unscoped).toEqual([]);
  });

  test('a Re-run line holds only what was passed, and runs as printed', async () => {
    const reply = await engine({ command: '>>create_prompt' });
    const line = /Re-run: `([^`]*)`/.exec(reply)?.[1];
    expect(line).toBe('>>create_prompt');

    const passed = await engine({
      command: '>>create_prompt id:"x" register_with_mcp:"true"',
    });
    const again = /Re-run: `([^`]*)`/.exec(passed)?.[1];
    expect(again).toBe('>>create_prompt id:"x" register_with_mcp:"true"');
    expect(await engine({ command: again })).toContain(`Re-run: \`${again}\``);
  });
});
