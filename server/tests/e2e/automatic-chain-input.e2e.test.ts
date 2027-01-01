// @lifecycle test - A later chain step receives the previous answer as `input`, on both transports.
/**
 * A step after the first is given the last answer without being written for it: `{{input}}` places
 * it, and a value set on that step (blank included) or an `inputMapping` to `input` replaces it.
 * Every reply is read from the built server, and every prompt is saved through `resource_manager`.
 */
import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';

import { mkdirSync } from 'node:fs';
import path from 'node:path';

import { createHermeticRoots } from './helpers/child-env.js';
import {
  getAvailablePort,
  killServer,
  ModernMcpClient,
  startServerWithHttp,
  waitForHealth,
} from './helpers/http-mcp-client.js';
import { stdioClient, type ToolReply } from './helpers/stdio-mcp-client.js';

type Transport = 'stdio' | 'streamable-http';

const BRIEF = /EXECUTION BRIEF[^\n]*\n([\s\S]*?)END EXECUTION BRIEF/;

const chainIdOf = (text: string): string => {
  const match = /chain_id="(chain-[A-Za-z0-9_#-]+)"/.exec(text);
  if (match?.[1] === undefined) throw new Error(`no chain id in: ${text.slice(0, 400)}`);
  return match[1];
};

const lineWith = (text: string, tag: string): string =>
  text.split('\n').find((line) => line.includes(tag)) ?? `(no line with ${tag})`;

const times = (text: string, token: string): number => text.split(token).length - 1;

describe.each<Transport>(['stdio', 'streamable-http'])(
  '%s: a later step receives the previous answer',
  (transport) => {
    const teardown: Array<() => void | Promise<void>> = [];
    let rawCall: (tool: string, args: Record<string, unknown>) => Promise<ToolReply>;

    beforeAll(async () => {
      const roots = createHermeticRoots(`auto-input-${transport}`);
      const workspace = path.join(roots.root, 'workspace');
      mkdirSync(workspace, { recursive: true });
      const env = {
        HOME: roots.home,
        MCP_WORKSPACE: workspace,
        MCP_RUNTIME_ROOT: roots.runtimeRoot,
      };
      teardown.push(roots.cleanup);

      if (transport === 'stdio') {
        const { proc, call } = stdioClient(env);
        teardown.push(
          () =>
            new Promise<void>((resolve) => {
              if (proc.exitCode !== null || proc.signalCode !== null) return resolve();
              proc.once('exit', () => resolve());
              proc.kill('SIGTERM');
            })
        );
        rawCall = call;
      } else {
        const port = await getAvailablePort();
        const baseUrl = `http://127.0.0.1:${port}`;
        const proc = startServerWithHttp(port, { env });
        teardown.push(() => killServer(proc));
        await waitForHealth(baseUrl, { timeout: 45000, interval: 200 });
        const client = new ModernMcpClient(baseUrl, 'codex-cli');
        let nextId = 1;
        rawCall = async (tool, args) =>
          (await client.callToolWithNotifications(tool, args, nextId++)).result as ToolReply;
      }

      await author('ai_first', 'FIRST[{{input}}]', { arguments: [optional('input')] });
      await author('ai_plain', 'PLAIN: work from what came before.');
      await author('ai_placed', 'PLACED[{{input}}]', {
        arguments: [{ ...optional('input'), defaultValue: 'OWN-DEFAULT' }],
      });
    }, 90000);

    afterAll(async () => {
      for (const fn of [...teardown].reverse()) await fn();
    });

    async function call(args: Record<string, unknown>, tool = 'prompt_engine'): Promise<string> {
      const result = await rawCall(tool, args);
      const text = (result.content ?? []).map((part) => part.text ?? '').join('\n');
      if (result.isError === true) throw new Error(text);
      return text;
    }

    const optional = (name: string) => ({
      name,
      type: 'string',
      required: false,
      description: name,
    });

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

    /** Start `command`, answer each step in turn, and return every reply. */
    async function run(command: string, ...answers: string[]): Promise<string[]> {
      const replies = [await call({ command: `%clean ${command}` })];
      const chainId = answers.length > 0 ? chainIdOf(replies[0] as string) : '';
      for (const answer of answers) {
        replies.push(await call({ chain_id: chainId, user_response: answer }));
      }
      return replies;
    }

    test.each(['previous_message', 'previous_step_output'])(
      '%s places the resolved input once, even in a worker brief',
      async (alias) => {
        const id = `ai_${alias}`;
        await author(id, `LEGACY[{{${alias}}}]`, { arguments: [optional('input')] });
        const [single] = await run(`>>${id} input:"STANDALONE"`);
        expect(single).toContain('LEGACY[STANDALONE]');
        for (const arrow of ['-->', '==>']) {
          const [, next] = await run(`>>ai_first ${arrow} >>${id}`, 'OLD-NAME');
          expect(next).toContain('LEGACY[OLD-NAME]');
          expect(times(next!, 'OLD-NAME')).toBe(1);
        }
        const [, override] = await run(`>>ai_first --> >>${id} input:"OTHER"`, 'NOT-SENT');
        expect(override).toContain('LEGACY[OTHER]');
        expect(override).not.toContain('NOT-SENT');
        expect(times(override!, 'OTHER')).toBe(1);
        const [, blank] = await run(`>>ai_first --> >>${id} input:""`, 'UNUSED');
        expect(blank).toContain('LEGACY[]');
        expect(blank).not.toContain('UNUSED');
        await author(`${id}_route`, 'chain', {
          chain_steps: [
            { promptId: 'ai_first', stepName: 'Original' },
            { promptId: 'ai_plain', stepName: 'Review' },
            {
              promptId: id,
              stepName: 'Use',
              inputMapping: { input: 'steps.Original.result' },
            },
          ],
        });
        const [, , routed] = await run(`>>${id}_route`, 'EARLIER', 'LATER');
        expect(routed).toContain('LEGACY[EARLIER]');
        expect(times(routed!, 'EARLIER')).toBe(1);
        expect(routed).not.toContain('LATER');
        await author(`${id}_private`, 'chain', {
          chain_steps: [
            {
              promptId: 'ai_first',
              stepName: 'One',
              visibility: { withhold: ['previous_step_output'] },
            },
            { promptId: id, stepName: 'Two' },
          ],
        });
        const [, withheld] = await run(`>>${id}_private`, 'PRIVATE-ANSWER');
        expect(withheld).toContain('LEGACY[**[CONTEXT WITHHELD]');
        expect(withheld).not.toContain('PRIVATE-ANSWER');
      },
      60000
    );

    test('template aliases follow the local input while a mapping can request the prior answer', async () => {
      await author(
        'ai_both',
        'SLOTS[{{input}}|{{previous_message}}|{{previous_step_output}}] PRIOR[{{note}}]'
      );
      await author('ai_both_chain', 'chain', {
        chain_steps: [
          { promptId: 'ai_first', stepName: 'First' },
          {
            promptId: 'ai_both',
            stepName: 'Second',
            args: { input: 'LOCAL' },
            inputMapping: { note: 'previous_step_output' },
          },
        ],
      });
      const [, reply] = await run('>>ai_both_chain', 'PRIOR-ANSWER');
      expect(reply).toContain('SLOTS[LOCAL|LOCAL|LOCAL] PRIOR[PRIOR-ANSWER]');
      expect(times(reply!, 'PRIOR-ANSWER')).toBe(1);
      expect(reply).not.toContain('### Input');
    }, 60000);

    test('a saved step preserves explicit arguments that share the alias names', async () => {
      await author(
        'ai_owned',
        'OWN[{{previous_step_output}}|{{previous_message}}] INPUT[{{input}}]',
        {
          arguments: [
            { ...optional('previous_step_output'), defaultValue: 'A' },
            { ...optional('previous_message'), defaultValue: 'B' },
          ],
        }
      );
      await author('ai_owned_chain', 'chain', {
        chain_steps: [
          { promptId: 'ai_first', stepName: 'First' },
          { promptId: 'ai_owned', stepName: 'Second' },
        ],
      });
      const [, reply] = await run('>>ai_owned_chain', 'ANSWER');
      expect(reply).toContain('OWN[A|B] INPUT[ANSWER]');
    }, 60000);

    test('an omitted validated input preserves sibling arguments and an invalid override fails', async () => {
      await author('ai_validated', 'RESULT[{{input}}|{{tone}}]', {
        arguments: [{ ...optional('input'), validation: { minLength: 4 } }, optional('tone')],
      });
      const command = '>>ai_first --> >>ai_validated tone:"POLITE"';
      const [, automatic] = await run(command, 'ANSWER');
      expect(automatic).toContain('RESULT[ANSWER|POLITE]');
      const [, override] = await run(`${command} input:"LONG"`, 'UNUSED');
      expect(override).toContain('RESULT[LONG|POLITE]');
      for (const value of ['', 'abc']) {
        const response = await rawCall('prompt_engine', { command: `${command} input:"${value}"` });
        expect(response.content?.map((part) => part.text).join('\n')).toContain(
          'Value must contain at least 4 characters'
        );
      }
    }, 60000);

    test('a prompt with no {{input}} is still given the answer, once', async () => {
      const [, two] = await run('>>ai_first --> >>ai_plain', 'ANSWER-PLAIN');

      expect(two).toContain('PLAIN: work from what came before.');
      expect(times(two as string, 'ANSWER-PLAIN')).toBe(1);
    }, 60000);

    test('{{input}} places the answer, over the prompt default, once', async () => {
      const [, two] = await run('>>ai_first --> >>ai_placed', 'ANSWER-PLACED');

      expect(lineWith(two as string, 'PLACED[')).toBe('PLACED[ANSWER-PLACED]');
      expect(times(two as string, 'ANSWER-PLACED')).toBe(1);
    }, 60000);

    test("the first step reads what was typed; the next reads that step's answer", async () => {
      const [one, two, three] = await run(
        '>>ai_first input:"TYPED-FIRST" --> >>ai_placed --> >>ai_placed',
        'ANSWER-ONE',
        'ANSWER-TWO'
      );

      expect(lineWith(one as string, 'FIRST[')).toBe('FIRST[TYPED-FIRST]');
      expect(lineWith(two as string, 'PLACED[')).toBe('PLACED[ANSWER-ONE]');
      expect(lineWith(three as string, 'PLACED[')).toBe('PLACED[ANSWER-TWO]');
    }, 60000);

    test('control: a prompt run alone keeps its typed value and its default', async () => {
      const [typed] = await run('>>ai_placed input:"ALONE"');
      const [bare] = await run('>>ai_placed');

      expect(lineWith(typed as string, 'PLACED[')).toBe('PLACED[ALONE]');
      expect(lineWith(bare as string, 'PLACED[')).toBe('PLACED[OWN-DEFAULT]');
    }, 60000);

    test('an input set on the later step replaces the answer', async () => {
      const [, two] = await run(
        '>>ai_first input:"TYPED-FIRST" --> >>ai_placed input:"MINE"',
        'ANSWER-UNUSED'
      );

      expect(lineWith(two as string, 'PLACED[')).toBe('PLACED[MINE]');
      expect(two).not.toContain('ANSWER-UNUSED');
    }, 60000);

    test('a blank input set on the later step replaces the answer too', async () => {
      const [, two] = await run(
        '>>ai_first input:"TYPED-FIRST" --> >>ai_placed input:""',
        'ANSWER-UNUSED'
      );

      expect(lineWith(two as string, 'PLACED[')).toBe('PLACED[]');
      expect(two).not.toContain('ANSWER-UNUSED');
    }, 60000);

    test('an undeclared input can be placed or replaced, and positional text stays local', async () => {
      await author('ai_slot', 'SLOT[{{input}}]');
      const [, placed, replaced, positional, next] = await run(
        '>>ai_first --> >>ai_slot --> >>ai_slot input:"REPLACED" --> >>ai_placed my words --> >>ai_plain',
        'PLACED-ONCE',
        'DROPPED',
        'ALSO-DROPPED',
        'LAST-ANSWER'
      );
      expect(placed).toContain('SLOT[PLACED-ONCE]');
      expect(times(placed!, 'PLACED-ONCE')).toBe(1);
      expect(replaced).toContain('SLOT[REPLACED]');
      expect(replaced).not.toContain('DROPPED');
      expect(positional).toContain('PLACED[my words]');
      expect(positional).not.toContain('ALSO-DROPPED');
      expect(next).toContain('### Input\n\nLAST-ANSWER');
    }, 60000);

    test('a workflow can supply required input only after its first node in execution order', async () => {
      await author('ai_required', 'READ[{{input}}]', {
        arguments: [{ ...optional('input'), required: true }],
      });
      const nodes = [
        { id: 'read', promptId: 'ai_required' },
        { id: 'write', promptId: 'ai_first' },
      ];
      const first = await call({
        workflow: { version: 1, nodes, edges: [{ from: 'write', to: 'read' }] },
      });
      const second = await call({ chain_id: chainIdOf(first), user_response: 'WORKFLOW-ANSWER' });
      expect(second).toContain('READ[WORKFLOW-ANSWER]');
      const refusal = await rawCall('prompt_engine', { workflow: { version: 1, nodes } });
      expect(JSON.stringify(refusal.content)).toContain('required-argument-missing');
    }, 60000);

    test('a mapped input reaches a plain prompt even when it chooses a different answer', async () => {
      await author('ai_route', 'chain', {
        chain_steps: [
          { promptId: 'ai_first', stepName: 'Note' },
          { promptId: 'ai_plain', stepName: 'Check' },
          { promptId: 'ai_plain', stepName: 'Post', inputMapping: { input: 'step1_result' } },
        ],
      });
      const [, , post] = await run('>>ai_route', 'NOTE-BODY', 'CHECK-BODY');
      expect(times(post!, 'NOTE-BODY')).toBe(1);
      expect(post).not.toContain('CHECK-BODY');
    }, 60000);

    test('a saved chain delivers the answer, and a mapping to input wins over it', async () => {
      await author('ai_mapped', 'MAPPED[{{input}}] RUN[{{original}}]', {
        arguments: [optional('input'), optional('original')],
      });
      await author('ai_saved', 'chain', {
        arguments: [optional('input')],
        chain_steps: [
          { promptId: 'ai_first', stepName: 'Draft' },
          { promptId: 'ai_placed', stepName: 'Next' },
          {
            promptId: 'ai_mapped',
            stepName: 'Back',
            inputMapping: { input: 'steps.Draft.result', original: 'chain_args.input' },
          },
        ],
      });

      const [, two, three] = await run('>>ai_saved input:"RUN-INPUT"', 'ANSWER-ONE', 'ANSWER-TWO');

      expect(lineWith(two as string, 'PLACED[')).toBe('PLACED[ANSWER-ONE]');
      expect(lineWith(three as string, 'MAPPED[')).toBe('MAPPED[ANSWER-ONE] RUN[RUN-INPUT]');
      expect(three).not.toContain('ANSWER-TWO');
      expect(times(three!, 'ANSWER-ONE')).toBe(1);
    }, 60000);

    test.each([
      ['ai_plain', 'PLAIN: work from what came before.'],
      ['ai_placed', 'PLACED[ANSWER-HANDED]'],
    ])(
      'the brief for a delegated %s carries the answer, once',
      async (promptId, taskLine) => {
        const [, two] = await run(`>>ai_first ==> >>${promptId}`, 'ANSWER-HANDED');
        const brief = BRIEF.exec(two as string)?.[1] ?? '(no brief)';

        expect(brief).toContain(taskLine);
        expect(times(brief, 'ANSWER-HANDED')).toBe(1);
      },
      60000
    );

    test('an answer the earlier step withholds is not delivered, placed or not', async () => {
      await author('ai_withheld', 'chain', {
        chain_steps: [
          {
            promptId: 'ai_first',
            stepName: 'Private',
            visibility: { withhold: ['previous_step_output'] },
          },
          { promptId: 'ai_placed', stepName: 'Placed' },
          { promptId: 'ai_plain', stepName: 'Plain' },
        ],
      });

      const [, two, three] = await run('>>ai_withheld', 'SECRET-ONE', 'SECRET-TWO');

      expect(two).toContain('PLACED[');
      expect(two).not.toContain('SECRET-ONE');
      expect(three).toContain('PLAIN: work from what came before.');
      expect(three).not.toContain('SECRET-TWO');
    }, 60000);
  }
);
