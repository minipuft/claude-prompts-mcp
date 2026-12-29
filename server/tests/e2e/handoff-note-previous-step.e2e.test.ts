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

describe('Streamable HTTP: the brief for a handed-off step', () => {
  let teardown: Array<() => void | Promise<void>> = [];
  afterEach(async () => {
    for (const fn of teardown.reverse()) await fn();
    teardown = [];
  });

  test('carries every earlier answer when the template quotes none', async () => {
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
    const call = async (args: Record<string, unknown>): Promise<string> => {
      const outcome = await client.callToolWithNotifications('prompt_engine', args, nextId++);
      const result = outcome.result as { content?: Array<{ text?: string }> } | undefined;
      return (result?.content ?? []).map((part) => part.text ?? '').join('\n');
    };

    const start = await call({
      command:
        "%clean >>initial_scan topic:'why users leave' --> research_synthesis ==> action_plan",
    });
    const chainId = /chain_id="(chain-[A-Za-z0-9_#-]+)"/.exec(start)?.[1];
    if (chainId === undefined) throw new Error(`no chain id in: ${start.slice(0, 400)}`);
    await call({ chain_id: chainId, user_response: 'ALPHA-ONE scan answer.' });
    const third = await call({ chain_id: chainId, user_response: 'BRAVO-TWO synthesis answer.' });

    const brief = third.slice(
      third.indexOf('EXECUTION BRIEF'),
      third.indexOf('END EXECUTION BRIEF')
    );
    expect(brief).toContain('ALPHA-ONE scan answer.');
    expect(brief).toContain('BRAVO-TWO synthesis answer.');
  }, 180000);
});
