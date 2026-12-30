// @lifecycle test - What the lists, the history and the printed advice say about a run afterwards.
/**
 * Found 2026-12-30 by driving a built server as a first-time client would (sweep entries 10, 11,
 * 12, 13 and 19). A step a shell check was holding read `completed` in the history; a cancelled
 * run and a finished one read `🟢 Active`, the finished one at "Step 3/2"; the `session clear`
 * printed after an abort was refused as printed; `session inspect` did not take the chain id its
 * own list shows; and a `Re-run:` line spelled `"undefined"` for every argument nobody passed.
 */
import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';

import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { createHermeticRoots, type HermeticRoots } from './helpers/child-env.js';
import { killServer } from './helpers/http-mcp-client.js';
import { stdioClient } from './helpers/stdio-mcp-client.js';

describe('the records of a run agree with the run', () => {
  let roots: HermeticRoots;
  let client: ReturnType<typeof stdioClient>;
  let marker: string;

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

  beforeAll(async () => {
    roots = createHermeticRoots('run-records-e2e');
    const workspace = path.join(roots.root, 'workspace');
    mkdirSync(workspace, { recursive: true });
    marker = path.join(roots.root, 'ready');
    client = stdioClient({
      HOME: roots.home,
      MCP_WORKSPACE: workspace,
      MCP_RUNTIME_ROOT: roots.runtimeRoot,
      MCP_SHELL_VERIFY_ALLOWLIST: `test -f ${marker}`,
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
    const series = await control({ action: 'execution_history', operation: 'list' });
    expect(series).not.toContain('`completed` step 1');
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
