// @lifecycle test - A handed-off step's brief carries the previous step's answer, over Streamable HTTP.
/**
 * `>>analysis/action_plan` never names `{{previous_step_output}}`, so the brief for it carried the
 * first step's answer and dropped the one the step follows.
 *
 * MEASURED on `0eebc18f` (2026-12-29): step 3's brief held `ALPHA-ONE` and not `BRAVO-TWO`.
 */
import { afterEach, describe, expect, test } from '@jest/globals';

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

type Call = (args: Record<string, unknown>, tool?: string) => Promise<string>;

const chainIdOf = (text: string): string => {
  const match = /chain_id="(chain-[A-Za-z0-9_#-]+)"/.exec(text);
  if (match?.[1] === undefined) throw new Error(`no chain id in: ${text.slice(0, 400)}`);
  return match[1];
};

const briefOf = (text: string): string => {
  const start = text.indexOf('EXECUTION BRIEF');
  if (start === -1) throw new Error(`no brief in: ${text.slice(0, 400)}`);
  return text.slice(start, text.indexOf('END EXECUTION BRIEF'));
};

const copies = (text: string, part: string): number => text.split(part).length - 1;

describe('Streamable HTTP: the brief for a handed-off step', () => {
  let teardown: Array<() => void | Promise<void>> = [];
  afterEach(async () => {
    for (const fn of teardown.reverse()) await fn();
    teardown = [];
  });

  async function connect(): Promise<Call> {
    const roots = createHermeticRoots('handoff-note-e2e');
    const workspace = path.join(roots.root, 'workspace');
    mkdirSync(workspace, { recursive: true });
    const port = await getAvailablePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const proc = startServerWithHttp(port, {
      env: { HOME: roots.home, MCP_WORKSPACE: workspace, MCP_RUNTIME_ROOT: roots.runtimeRoot },
    });
    teardown.push(roots.cleanup, () => killServer(proc));
    await waitForHealth(baseUrl, { timeout: 45000, interval: 200 });
    const client = new ModernMcpClient(baseUrl, 'handoff-note-e2e');
    let nextId = 1;
    return async (args, tool = 'prompt_engine') => {
      const outcome = await client.callToolWithNotifications(tool, args, nextId++);
      const result = outcome.result as
        { content?: Array<{ text?: string }>; isError?: boolean } | undefined;
      const text = (result?.content ?? []).map((part) => part.text ?? '').join('\n');
      if (result?.isError === true) throw new Error(text);
      return text;
    };
  }

  test('carries every earlier answer when the template quotes none', async () => {
    const call = await connect();
    const start = await call({
      command:
        "%clean >>initial_scan topic:'why users leave' --> research_synthesis ==> action_plan",
    });
    const chainId = chainIdOf(start);
    await call({ chain_id: chainId, user_response: 'ALPHA-ONE scan answer.' });
    const third = await call({ chain_id: chainId, user_response: 'BRAVO-TWO synthesis answer.' });

    const brief = briefOf(third);
    expect(brief).toContain('ALPHA-ONE scan answer.');
    expect(brief).toContain('BRAVO-TWO synthesis answer.');
  }, 180000);

  test('each name the server publishes the previous answer under places it once', async () => {
    const call = await connect();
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
    await author('hn_say', 'Say it.');
    const names = {
      hn_by_index: '{{step_results[2]}}',
      hn_by_number: '{{step2_result}}',
      hn_last: '{{previous_step_result}}',
    };
    for (const [id, template] of Object.entries(names)) await author(id, `Use: ${template}`);

    for (const id of Object.keys(names)) {
      // Both earlier steps answer the same words, so only the place tells them apart.
      const chainId = chainIdOf(await call({ command: `>>hn_say --> hn_say ==> ${id}` }));
      await call({ chain_id: chainId, user_response: 'approved ECHO.' });
      const brief = briefOf(await call({ chain_id: chainId, user_response: 'approved ECHO.' }));
      expect([id, copies(brief, 'approved ECHO.')]).toEqual([id, 2]);
      expect(brief).not.toContain('#### Step 2');
    }

    await author('hn_older', 'Use: {{step_results[1]}}');
    // An argument by any name must not pose as the server's list of unanswered steps.
    await author('hn_run', 'chain', {
      arguments: [{ name: 'placeholder_step_numbers', type: 'string', required: false }],
      chain_steps: [
        { promptId: 'hn_say', stepName: 'One' },
        { promptId: 'hn_say', stepName: 'Two' },
        { promptId: 'hn_older', stepName: 'Three', subagentModel: 'standard' },
      ],
    });
    const command = ">>hn_run placeholder_step_numbers:'2'";
    const chainId = chainIdOf(await call({ command }));
    await call({ chain_id: chainId, user_response: 'approved ECHO.' });
    const brief = briefOf(await call({ chain_id: chainId, user_response: 'approved ECHO.' }));
    expect(brief).toContain('#### Step 2');
  }, 180000);

  test('a quoted answer appears once; a detached step leaves no placeholder behind', async () => {
    const call = await connect();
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
    await author('hn_first', 'Gather.');
    await author('hn_quotes', 'Build on: {{previous_step_output}}');
    await author('hn_plain', 'Summarize.');
    await author('hn_chain', 'chain', {
      chain_steps: [
        { promptId: 'hn_first', stepName: 'First' },
        { promptId: 'hn_quotes', stepName: 'Quotes', subagentModel: 'standard' },
        { promptId: 'hn_plain', stepName: 'Detached', await: 'run' },
        { promptId: 'hn_plain', stepName: 'Last', subagentModel: 'standard' },
      ],
    });

    const chainId = chainIdOf(await call({ command: '>>hn_chain' }));
    const quoted = briefOf(await call({ chain_id: chainId, user_response: 'CHARLIE answer.' }));
    expect(copies(quoted, 'CHARLIE answer.')).toBe(1);

    await call({
      chain_id: chainId,
      user_response: 'DELTA answer.\n\nHANDOFF RESULT\nnode: quotes',
    });
    const last = briefOf(await call({ chain_id: chainId }));
    expect(last).toContain('DELTA answer.');
    expect(last).not.toContain('node: quotes');
    expect(last).not.toContain('marked complete');
    expect(last).not.toContain(chainId);
  }, 180000);
});
