// @lifecycle test - What a handed-off step takes as its result and is given, over Streamable HTTP.
/**
 * A report that is only its `HANDOFF RESULT` block is not a step's result, a chain prompt's
 * `agentType` and `subagentModel` reach its handed-off steps, and a withheld unknowns ledger is
 * not printed by a template either.
 *
 * MEASURED on `bdbb7af9c` (2026-12-30): the two heading lines sent ahead of a detached worker
 * became its result and the real report was refused; sent with a PASS on a blocking step they
 * replaced the saved report; the chain's `agentType: Explore` was handed off as
 * `general-purpose`; `{{unknowns_ledger}}` printed every entry on a step it was withheld from.
 */
import { afterEach, describe, expect, test } from '@jest/globals';

import { createHermeticRoots } from './helpers/child-env.js';
import {
  getAvailablePort,
  killServer,
  ModernMcpClient,
  startServerWithHttp,
  waitForHealth,
} from './helpers/http-mcp-client.js';

type Reply = { text: string; refused: boolean };
type Call = (args: Record<string, unknown>, tool?: string) => Promise<Reply>;

const HEADINGS = 'HANDOFF RESULT\nnode: check';
const REPORT = `THE REAL REPORT\n\n${HEADINGS}`;
const PASS = { overall: 'PASS', rationale: 'reviewed' };
const NOT_WORK = 'holds only its `HANDOFF RESULT` block';

const chainIdOf = (reply: Reply): string => {
  const match = /chain_id="(chain-[A-Za-z0-9_#-]+)"/.exec(reply.text);
  if (match?.[1] === undefined) throw new Error(`no chain id in: ${reply.text.slice(0, 400)}`);
  return match[1];
};

describe('Streamable HTTP: a handed-off step’s result and settings', () => {
  let teardown: Array<() => void | Promise<void>> = [];
  afterEach(async () => {
    for (const fn of teardown.reverse()) await fn();
    teardown = [];
  });

  async function connect(): Promise<Call> {
    const roots = createHermeticRoots('handed-off-results-e2e');
    const port = await getAvailablePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const proc = startServerWithHttp(port, {
      env: { HOME: roots.home, MCP_RUNTIME_ROOT: roots.runtimeRoot, MCP_WORKSPACE: roots.root },
    });
    teardown.push(roots.cleanup, () => killServer(proc));
    await waitForHealth(baseUrl, { timeout: 45000, interval: 200 });
    const client = new ModernMcpClient(baseUrl, 'claude-code');
    let nextId = 1;
    const call: Call = async (args, tool = 'prompt_engine') => {
      const outcome = await client.callToolWithNotifications(tool, args, nextId++);
      const result = outcome.result as
        { content?: Array<{ text?: string }>; isError?: boolean } | undefined;
      return {
        text: (result?.content ?? []).map((part) => part.text ?? '').join('\n'),
        refused: result?.isError === true,
      };
    };
    await author(call, 'hs_say', {});
    await author(call, 'hs_show', {
      user_message_template: 'LEDGER=[{{unknowns_ledger}}] MAPPED=[{{seen}}]',
      arguments: [{ name: 'seen', type: 'string', description: 'seen', required: false }],
    });
    return call;
  }

  async function author(call: Call, id: string, more: Record<string, unknown>): Promise<void> {
    const reply = await call(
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
    if (reply.refused) throw new Error(reply.text);
  }

  const step = (stepName: string, more: Record<string, unknown> = {}) => ({
    promptId: 'hs_say',
    stepName,
    ...more,
  });

  test('a report with no work in it is refused, and the real one is still taken', async () => {
    const call = await connect();
    await author(call, 'hs_detached', {
      chain_steps: [step('gather'), step('check', { delegated: true, await: 'run' }), step('post')],
    });
    await author(call, 'hs_blocking', {
      chain_steps: [step('gather'), step('check', { delegated: true }), step('post')],
    });

    for (const command of ['>>hs_detached', '>>hs_blocking']) {
      const id = chainIdOf(await call({ command: `%clean ${command}` }));
      await call({ chain_id: id, user_response: 'Gathered.' });
      if (command === '>>hs_detached') await call({ chain_id: id });
      for (const extra of [{}, { gate_verdict: PASS }]) {
        const early = await call({ chain_id: id, user_response: HEADINGS, ...extra });
        expect({ command, refused: early.refused }).toEqual({ command, refused: true });
        expect(early.text).toContain(NOT_WORK);
        // A verdict sent alone cannot answer a detached node, so only the waited-for step says so.
        expect(early.text.includes('already saved')).toBe(command === '>>hs_blocking');
      }
      const real = await call({ chain_id: id, user_response: REPORT });
      expect({ command, text: real.text, refused: real.refused }).toMatchObject({
        refused: false,
      });
    }
  });

  test('retry and skip at the limit are taken with the two lines, and keep the report', async () => {
    const call = await connect();
    await author(call, 'hs_blocking', {
      chain_steps: [step('gather'), step('check', { delegated: true }), step('post')],
    });
    const FAIL = { overall: 'FAIL', rationale: 'no' };

    for (const action of ['retry', 'skip']) {
      const id = chainIdOf(await call({ command: '%lean >>hs_blocking', gates: ['code-quality'] }));
      await call({ chain_id: id, user_response: 'Gathered.' });
      await call({ chain_id: id, gate_verdict: PASS });
      await call({ chain_id: id, user_response: REPORT });
      await call({ chain_id: id, gate_verdict: FAIL });
      await call({ chain_id: id, user_response: REPORT, gate_verdict: FAIL });
      const taken = await call({ chain_id: id, gate_action: action, user_response: HEADINGS });
      expect({ action, text: taken.text, refused: taken.refused }).toMatchObject({
        refused: false,
      });
    }
  });

  test('the chain prompt’s agentType and subagentModel reach its handed-off steps', async () => {
    const call = await connect();
    await author(call, 'hs_chain', {
      agent_type: 'Explore',
      subagent_model: 'fast',
      chain_steps: [step('gather'), step('check', { delegated: true })],
    });

    // As a command, and as a segment of a `-->` line, which expands through another path.
    for (const command of ['>>hs_chain', '>>hs_say --> >>hs_chain']) {
      let reply = await call({ command: `%clean ${command}` });
      const id = chainIdOf(reply);
      // The chain's model hands off no step of its own.
      expect(reply.text).not.toContain('subagent_type');
      for (let at = 0; at < (command.includes('-->') ? 2 : 1); at += 1) {
        reply = await call({ chain_id: id, user_response: 'Done.' });
      }
      expect(reply.text).toContain('subagent_type: "Explore"');
      expect(reply.text).toContain('model: "haiku"');
    }
  });

  test('a withheld unknowns ledger is not printed by a template or a mapping', async () => {
    const call = await connect();
    const show = {
      promptId: 'hs_show',
      stepName: 'show',
      inputMapping: { seen: 'unknowns_ledger' },
    };
    await author(call, 'hs_open', { chain_steps: [step('gather'), show] });
    await author(call, 'hs_withheld', {
      chain_steps: [step('gather', { visibility: { withhold: ['unknowns_ledger'] } }), show],
    });

    const second = async (command: string): Promise<string> => {
      const id = chainIdOf(await call({ command: `%clean ${command}` }));
      const observations = [
        { type: 'unknown_discovered', id: 'load-time', statement: 'Nobody has timed it' },
      ];
      return (await call({ chain_id: id, user_response: 'Gathered.', observations })).text;
    };
    expect((await second('>>hs_open')).match(/Nobody has timed it/g)?.length).toBeGreaterThan(1);
    const withheld = await second('>>hs_withheld');
    expect(withheld).toContain('LEDGER=[] MAPPED=[]');
    expect(withheld).not.toContain('Nobody has timed it');
    expect(withheld).not.toContain('CONTEXT MISSING');
  });
});
