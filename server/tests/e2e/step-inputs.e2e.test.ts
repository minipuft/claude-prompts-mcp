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

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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

  async function connect(seed?: (workspace: string) => void): Promise<{
    call: Call;
    /** Stop this server and start another over the same workspace and state. */
    replaceServer: () => Promise<void>;
    author: (id: string, template: string, more?: Record<string, unknown>) => Promise<string>;
  }> {
    const roots = createHermeticRoots('step-inputs-e2e');
    const workspace = path.join(roots.root, 'workspace');
    mkdirSync(workspace, { recursive: true });
    seed?.(workspace);
    teardown.push(roots.cleanup);
    const start = async () => {
      const port = await getAvailablePort();
      const baseUrl = `http://127.0.0.1:${port}`;
      const proc = startServerWithHttp(port, {
        env: { HOME: roots.home, MCP_WORKSPACE: workspace, MCP_RUNTIME_ROOT: roots.runtimeRoot },
      });
      teardown.push(() => killServer(proc));
      await waitForHealth(baseUrl, { timeout: 45000, interval: 200 });
      return { proc, client: new ModernMcpClient(baseUrl, 'step-inputs-e2e') };
    };
    let { proc, client } = await start();
    const replaceServer = async () => {
      await killServer(proc);
      ({ proc, client } = await start());
    };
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
    return { call, author, replaceServer };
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

  test('a source that cannot be read is refused at save, with what to write', async () => {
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
    ).rejects.toThrow(/is not a source.*steps\.Note\.result/s);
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

  test('an edit elsewhere is saved when the file already carries a source it cannot read', async () => {
    // Written to disk because the save check would refuse it: the file predates the check.
    const { call } = await connect((workspace) => {
      for (const [id, more] of [
        ['sk_note', 'userMessageTemplate: Note it.\n'],
        [
          'sk_chain',
          'userMessageTemplate: chain\nchainSteps:\n  - promptId: sk_note\n    stepName: First\n' +
            '  - promptId: sk_note\n    stepName: Second\n    inputMapping:\n      text: resume\n',
        ],
      ] as const) {
        const dir = path.join(workspace, 'resources', 'prompts', 'general', id);
        mkdirSync(dir, { recursive: true });
        writeFileSync(
          path.join(dir, 'prompt.yaml'),
          `id: ${id}\nname: ${id}\ncategory: general\ndescription: ${id}\n${more}`
        );
      }
    });
    const edit = (step: Record<string, unknown>) =>
      call(
        {
          resource_type: 'prompt',
          action: 'update',
          id: 'sk_chain',
          chain_step_operation: 'add',
          chain_step_index: 0,
          chain_step_data: step,
        },
        'resource_manager'
      );

    // Inserting ahead renames what the refusal message lists; the old problem is still old.
    await expect(edit({ promptId: 'sk_note', stepName: 'Zeroth' })).resolves.toContain('sk_chain');
    await expect(
      edit({ promptId: 'sk_note', stepName: 'New', inputMapping: { text: 'nothing_here' } })
    ).rejects.toThrow(/nothing_here/);
  }, 180000);

  test('a misspelled run argument is refused, and a delivering source is not', async () => {
    const { author } = await connect();
    await author('si_note', 'Note it.');
    await author('si_take', 'TAKE[{{text}}]', { arguments: [optional('text')] });
    await author('si_own', 'OWN[{{note}}]', {
      arguments: [{ ...optional('note'), defaultValue: 'OWN-DEF' }, optional('text')],
    });
    const chain = (id: string, promptId: string, source: string) =>
      author(id, 'chain', {
        arguments: [optional('subject')],
        chain_steps: [
          { promptId: 'si_note', stepName: 'Take Note' },
          { promptId, stepName: 'Use', inputMapping: { text: source } },
        ],
      });

    await expect(chain('si_typo', 'si_take', 'chain_args.typo_here')).rejects.toThrow(
      /declares no argument 'typo_here' \(declared: subject\)/
    );
    const delivering = [
      'chain_id',
      'total_steps',
      'original_args.subject',
      'step_results.1',
      'steps.take-note.result',
    ];
    for (const [index, source] of delivering.entries()) {
      await expect(chain(`si_ok_${index}`, 'si_take', source)).resolves.toContain('si_ok_');
    }
    await expect(chain('si_ok_own', 'si_own', 'note')).resolves.toContain('si_ok_own');
    // Sources that save nothing to read: no default behind the own name, and extra path parts.
    const empty = ['text', 'step_results.1.deep', 'step_results.01', 'original_args.subject.deep'];
    for (const [index, source] of empty.entries()) {
      await expect(chain(`si_no_${index}`, 'si_take', source)).rejects.toThrow(/is not a source/);
    }
  }, 180000);

  test('a pending step read through its named output says it is pending', async () => {
    const { call, author } = await connect();
    await author('si_note', 'Note it.');
    await author('si_named', 'MAPPED[{{m}}] QUOTED[{{outputs.kept}}]', {
      arguments: [optional('m')],
    });
    await author('si_detached', 'chain', {
      chain_steps: [
        {
          promptId: 'si_note',
          stepName: 'Gather',
          subagentModel: 'standard',
          await: 'run',
          outputMapping: { kept: 'output' },
        },
        { promptId: 'si_named', stepName: 'Use', inputMapping: { m: 'outputs.kept' } },
      ],
    });

    const opened = await call({ command: '>>si_detached' });
    const reply = await call({ chain_id: chainIdOf(opened) });

    expect(reply).not.toContain('[CONTEXT MISSING]');
    expect(lineWith(reply, 'MAPPED[')).toMatch(
      /MAPPED\[.*\[CONTEXT PENDING\].*QUOTED\[.*\[CONTEXT PENDING\]/
    );
  }, 180000);

  test('on disk, a chain argument of any kind that nobody typed keeps the default, with no notice', async () => {
    const { call, author } = await connect((workspace) => {
      const write = (id: string, yaml: string) => {
        const dir = path.join(workspace, 'resources', 'prompts', 'general', id);
        mkdirSync(dir, { recursive: true });
        writeFileSync(
          path.join(dir, 'prompt.yaml'),
          `id: ${id}\nname: ${id}\ndescription: e2e ${id}\ngateConfiguration:\n  framework_gates: false\n  exclude: [content-structure]\n${yaml}`
        );
      };
      write(
        'si_keeps',
        'userMessageTemplate: "TAKE[{{text}}]"\narguments:\n  - {name: text, type: string, description: text, defaultValue: OWN-DEF}\n'
      );
      write(
        'si_disk',
        'userMessageTemplate: chain\narguments:\n  - {name: other, type: string, description: other}\nchainSteps:\n  - {promptId: si_keeps, stepName: First}\n  - {promptId: si_keeps, stepName: Use, inputMapping: {text: chain_args.other}}\n  - {promptId: si_keeps, stepName: Typo, inputMapping: {text: chain_args.otehr}}\n'
      );
    });
    const opened = await call({ command: '>>si_disk' });
    const two = await call({ chain_id: chainIdOf(opened), user_response: 'ONE' });
    expect(lineWith(two, 'TAKE[')).toBe('TAKE[OWN-DEF]');
    expect(two).not.toContain('[CONTEXT MISSING]');
    const three = await call({ chain_id: chainIdOf(opened), user_response: 'TWO' });
    expect(lineWith(three, 'TAKE[')).toBe('TAKE[OWN-DEF]');
    expect(three).not.toContain('[CONTEXT MISSING]');

    // An untyped argument that is not text arrives as no value at all, not as a blank.
    for (const type of ['number', 'boolean', 'array', 'object']) {
      await author(`si_${type}`, 'chain', {
        arguments: [{ ...optional('other'), type }],
        chain_steps: [
          { promptId: 'si_keeps', stepName: 'First' },
          { promptId: 'si_keeps', stepName: 'Use', inputMapping: { text: 'chain_args.other' } },
        ],
      });
      const run = await call({ command: `>>si_${type}` });
      const later = await call({ chain_id: chainIdOf(run), user_response: 'ONE' });
      expect([type, lineWith(later, 'TAKE[')]).toEqual([type, 'TAKE[OWN-DEF]']);
      expect(later).not.toContain('[CONTEXT MISSING]');
    }
  }, 180000);

  test("a value typed at the start beats a later prompt's default, as in a saved chain", async () => {
    const { call, author } = await connect();
    await author('si_first', 'FIRST {{topic}}', { arguments: [optional('topic')] });
    await author('si_later', 'LATER topic[{{topic}}]', {
      arguments: [{ ...optional('topic'), defaultValue: 'OWN-DEFAULT' }],
    });
    const second = async (command: string) => {
      const chainId = chainIdOf(await call({ command }));
      return lineWith(await call({ chain_id: chainId, user_response: 'ANSWER' }), 'LATER');
    };

    expect(await second('>>si_first topic:"X" --> si_later')).toContain('topic[X]');
    expect(await second('>>si_first topic:"X" --> si_later topic:"MINE"')).toContain('topic[MINE]');
    expect(await second('>>si_first --> si_later')).toContain('topic[OWN-DEFAULT]');

    // The later prompt's own pattern still decides what it takes.
    await author('si_strict', 'LATER mode[{{topic}}]', {
      arguments: [
        {
          ...optional('topic'),
          defaultValue: 'strict',
          validation: { pattern: '^(strict|loose)$' },
        },
      ],
    });
    expect(await second('>>si_first topic:"fast" --> si_strict')).toContain('mode[strict]');
    expect(await second('>>si_first topic:"loose" --> si_strict')).toContain('mode[loose]');
    expect(await second('>>si_first topic:"" --> si_strict')).toContain('mode[strict]');
  }, 180000);

  test('a run claimed by a new server still quotes its earlier answers', async () => {
    const { call, author, replaceServer } = await connect();
    await author('si_note', 'Note it.');
    await author(
      'si_quote',
      'QUOTE one[{{step1_result}}] two[{{step2_result}}] kept[{{outputs.kept}}] by[{{m}}] topic[{{topic}}]',
      { arguments: [optional('m'), optional('topic')] }
    );
    await author('si_claimed', 'chain', {
      arguments: [optional('topic')],
      chain_steps: [
        { promptId: 'si_note', stepName: 'Gather', outputMapping: { kept: 'output' } },
        { promptId: 'si_note', stepName: 'Second' },
        { promptId: 'si_quote', stepName: 'Use', inputMapping: { m: 'steps.Gather.result' } },
      ],
    });
    const chainId = chainIdOf(await call({ command: '>>si_claimed topic:"T-ONE"' }));
    await call({ chain_id: chainId, user_response: 'ANSWER-ONE' });
    const paused = await call({ chain_id: chainId, gate_action: 'pause' });
    const token = /hnd_[A-Za-z0-9_-]+/.exec(paused)?.[0];

    await replaceServer();
    await call({ claim_token: token });
    await call({ chain_id: chainId, gate_action: 'resume' });
    const three = await call({ chain_id: chainId, user_response: 'ANSWER-TWO' });

    expect(lineWith(three, 'QUOTE ')).toBe(
      'QUOTE one[ANSWER-ONE] two[ANSWER-TWO] kept[ANSWER-ONE] by[ANSWER-ONE] topic[T-ONE]'
    );
  }, 180000);

  test('a whole collection written bare prints as JSON', async () => {
    const { call, author } = await connect();
    await author('si_note', 'Note it.');
    await author('si_bare', 'BARE {{step_results}} AND {{original_args}}', {
      arguments: [optional('topic')],
    });

    const opened = await call({ command: '>>si_note --> si_bare topic:"T"' });
    const two = await call({ chain_id: chainIdOf(opened), user_response: 'ANSWER-ONE' });

    expect(two).not.toContain('[object Object]');
    expect(two).toContain('"1": "ANSWER-ONE"');
  }, 180000);

  test('a typed number or yes/no reaches a later text argument, and a patterned required one is filled', async () => {
    const { call, author } = await connect();
    const typed = (type: string) => ({ arguments: [{ ...optional('v'), type }] });
    await author('si_number', 'FIRST {{v}}', typed('number'));
    await author('si_flag', 'FIRST {{v}}', typed('boolean'));
    await author('si_text', 'LATER[{{v}}]', { arguments: [optional('v')] });
    await author('si_strict', 'LATER[{{v}}]', {
      arguments: [
        { ...optional('v'), required: true, validation: { pattern: '^(loose|strict)$' } },
      ],
    });

    for (const [command, reads] of [
      ['>>si_number v:5 --> si_text', 'LATER[5]'],
      ['>>si_flag v:false --> si_text', 'LATER[false]'],
      ['>>si_text v:"loose" --> si_strict', 'LATER[loose]'],
    ] as const) {
      const opened = await call({ command });
      const two = await call({ chain_id: chainIdOf(opened), user_response: 'ONE' });
      expect([command, lineWith(two, 'LATER[')]).toEqual([command, reads]);
    }
  }, 180000);

  test('a run argument that delivers nothing is refused at save, and says so on disk', async () => {
    const { call, author } = await connect((workspace) => {
      for (const [id, yaml] of [
        [
          'sm_take',
          'userMessageTemplate: "TAKE[{{text}}]"\narguments:\n  - {name: text, type: string, description: t}\n',
        ],
        [
          'sm_chain',
          'userMessageTemplate: chain\narguments:\n  - {name: subject, type: string, description: s}\nchainSteps:\n  - {promptId: sm_take, stepName: First}\n  - {promptId: sm_take, stepName: Typo, inputMapping: {text: chain_args.subjekt}}\n',
        ],
      ] as const) {
        const dir = path.join(workspace, 'resources', 'prompts', 'general', id);
        mkdirSync(dir, { recursive: true });
        writeFileSync(
          path.join(dir, 'prompt.yaml'),
          `id: ${id}\nname: ${id}\ncategory: general\ndescription: ${id}\ngateConfiguration:\n  framework_gates: false\n  exclude: [content-structure]\n${yaml}`
        );
      }
    });

    await expect(
      author('sm_input', 'chain', {
        chain_steps: [
          { promptId: 'sm_take', stepName: 'First' },
          { promptId: 'sm_take', stepName: 'Use', inputMapping: { text: 'chain_args.input' } },
        ],
      })
    ).rejects.toThrow(/declares no argument 'input'/);

    const opened = await call({ command: '>>sm_chain subject:"S"' });
    const two = await call({ chain_id: chainIdOf(opened), user_response: 'ONE' });
    expect(two).toContain('[CONTEXT MISSING]');
    expect(two).toContain('chain_args.subjekt');
  }, 180000);
});
