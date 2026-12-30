// @lifecycle test - What a later step is given, read from its prompt over Streamable HTTP.
/**
 * MEASURED on `a485cfea9` (2026-12-29): `steps.Note.result` delivered nothing, `{{step2_result}}`
 * held the first step's answer, a typed `topic` was blank from step two on, and a detached step was
 * quoted as the server's stored placeholder sentence.
 *
 * The source forms are read from the reference page's own table, so a form taught there without a
 * case here fails.
 */
import { afterEach, describe, expect, test } from '@jest/globals';

import { mkdirSync, readFileSync } from 'node:fs';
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

/** One case per row of the reference table: the source written, and what step two must read. */
const CASES: Record<string, { source: string; reads: string }> = {
  'steps.{StepName}.result': { source: 'steps.Take Note.result', reads: 'THE-NOTE' },
  'chain_args.{ArgName}': { source: 'chain_args.subject', reads: 'THE-SUBJECT' },
  previous_step_output: { source: 'previous_step_output', reads: 'THE-NOTE' },
  'step{N}_result': { source: 'step1_result', reads: 'THE-NOTE' },
  'outputs.{name}': { source: 'outputs.kept', reads: 'THE-NOTE' },
};

function taughtSources(): string[] {
  const page = readFileSync(
    path.resolve(process.cwd(), '../docs/reference/chain-schema.md'),
    'utf8'
  );
  const table = page.split('### Source Paths')[1]?.split('\n\n')[1] ?? '';
  return [...table.matchAll(/^\| \*\*[^|]+\| `([^`]+)`/gm)].map((row) => row[1] as string);
}

const chainIdOf = (text: string): string => {
  const match = /chain_id="(chain-[A-Za-z0-9_#-]+)"/.exec(text);
  if (match?.[1] === undefined) throw new Error(`no chain id in: ${text.slice(0, 400)}`);
  return match[1];
};

const lineWith = (text: string, tag: string): string =>
  text.split('\n').find((line) => line.includes(tag)) ?? `(no line with ${tag})`;

describe('Streamable HTTP: what a later chain step is given', () => {
  let teardown: Array<() => void | Promise<void>> = [];
  afterEach(async () => {
    for (const fn of teardown.reverse()) await fn();
    teardown = [];
  });

  async function connect(): Promise<{
    call: Call;
    author: (id: string, template: string, more?: Record<string, unknown>) => Promise<string>;
  }> {
    const roots = createHermeticRoots('step-inputs-e2e');
    const workspace = path.join(roots.root, 'workspace');
    mkdirSync(workspace, { recursive: true });
    const port = await getAvailablePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const proc = startServerWithHttp(port, {
      env: { HOME: roots.home, MCP_WORKSPACE: workspace, MCP_RUNTIME_ROOT: roots.runtimeRoot },
    });
    teardown.push(roots.cleanup, () => killServer(proc));
    await waitForHealth(baseUrl, { timeout: 45000, interval: 200 });
    const client = new ModernMcpClient(baseUrl, 'step-inputs-e2e');
    let nextId = 1;
    const call: Call = async (args, tool = 'prompt_engine') => {
      const outcome = await client.callToolWithNotifications(tool, args, nextId++);
      const result = outcome.result as
        { content?: Array<{ text?: string }>; isError?: boolean } | undefined;
      const text = (result?.content ?? []).map((part) => part.text ?? '').join('\n');
      if (result?.isError === true) throw new Error(text);
      return text;
    };
    const author = (id: string, template: string, more: Record<string, unknown> = {}) =>
      call(
        {
          resource_type: 'prompt',
          action: 'create',
          id,
          category: 'general',
          name: id,
          description: `e2e ${id}`,
          user_message_template: template,
          gate_configuration: { framework_gates: false, exclude: ['content-structure'] },
          ...more,
        },
        'resource_manager'
      );
    return { call, author };
  }

  const optional = (name: string) => ({ name, type: 'string', required: false, description: name });

  test('every source the chain reference teaches delivers', async () => {
    expect(taughtSources().sort()).toEqual(Object.keys(CASES).sort());
    const { call, author } = await connect();
    await author('si_note', 'Note it.');
    await author('si_take', 'TAKE[{{text}}]', { arguments: [optional('text')] });

    for (const [index, [form, { source, reads }]] of Object.entries(CASES).entries()) {
      const id = `si_chain_${index}`;
      await author(id, 'chain', {
        arguments: [optional('subject')],
        chain_steps: [
          { promptId: 'si_note', stepName: 'Take Note', outputMapping: { kept: 'output' } },
          { promptId: 'si_take', stepName: 'Use', inputMapping: { text: source } },
        ],
      });
      const chainId = chainIdOf(await call({ command: `>>${id} subject:"THE-SUBJECT"` }));
      const two = await call({ chain_id: chainId, user_response: 'THE-NOTE' });
      expect([form, lineWith(two, 'TAKE[')]).toEqual([form, `TAKE[${reads}]`]);
      expect(two).not.toContain('[CONTEXT MISSING]');
    }
  }, 180000);

  test('a source that reads nothing is refused at save, with what to write', async () => {
    const { author } = await connect();
    await author('si_note', 'Note it.');
    await author('si_take', 'TAKE[{{text}}]', { arguments: [optional('text')] });

    await expect(
      author('si_bad', 'chain', {
        chain_steps: [
          { promptId: 'si_note', stepName: 'Note' },
          { promptId: 'si_take', stepName: 'Use', inputMapping: { text: 'no_such_name' } },
        ],
      })
    ).rejects.toThrow(/reads nothing.*steps\.Note\.result/s);
  }, 180000);

  test('a typed line hands its argument on and numbers earlier answers from one', async () => {
    const { call, author } = await connect();
    const body = 'topic[{{topic}}] one[{{step1_result}}] two[{{step2_result}}]';
    for (const id of ['si_a', 'si_b', 'si_c']) {
      await author(id, `${id.toUpperCase()} ${body}`, { arguments: [optional('topic')] });
    }

    const chainId = chainIdOf(await call({ command: '>>si_a topic:"T-ONE" --> si_b --> si_c' }));
    const two = await call({ chain_id: chainId, user_response: 'ANSWER-ONE' });
    const three = await call({ chain_id: chainId, user_response: 'ANSWER-TWO' });

    expect(lineWith(two, 'SI_B')).toBe('SI_B topic[T-ONE] one[ANSWER-ONE] two[]');
    expect(lineWith(three, 'SI_C')).toBe('SI_C topic[T-ONE] one[ANSWER-ONE] two[ANSWER-TWO]');
    expect(two).toContain('- **topic**: T-ONE');

    const own = chainIdOf(await call({ command: '>>si_a topic:"T-ONE" --> si_b topic:""' }));
    const blank = await call({ chain_id: own, user_response: 'ANSWER-ONE' });
    expect(lineWith(blank, 'SI_B')).toContain('topic[]');
  }, 180000);

  test('a detached step that has not reported is not quoted as a placeholder', async () => {
    const { call, author } = await connect();
    await author('si_note', 'Note it.');
    await author('si_quote', 'QUOTE[{{step1_result}}]');
    await author('si_detached', 'chain', {
      chain_steps: [
        { promptId: 'si_note', stepName: 'Gather', subagentModel: 'standard', await: 'run' },
        { promptId: 'si_quote', stepName: 'Use' },
      ],
    });

    const opened = await call({ command: '>>si_detached' });
    // Moving on from a detached step takes the chain id alone.
    const reply = await call({ chain_id: chainIdOf(opened) });

    expect(lineWith(reply, 'QUOTE[')).toContain('[CONTEXT PENDING]');
    expect(reply).not.toContain('STDIO transport');
  }, 180000);
});
