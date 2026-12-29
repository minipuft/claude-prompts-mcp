// @lifecycle test - A sentence typed after `::` is judged by the caller, never by the form it gets.
/**
 * `>>prompt :: "sentence"` over a real server.
 *
 * Nothing runs for a typed sentence: the model that wrote the answer judges it. MEASURED
 * 2026-12-29 on main 0eebc18f7: the review's form arrived reading `"overall": "PASS"` with the
 * sentence's id already under `satisfied`, and sending that form back untouched, placeholder
 * rationale included, passed the step.
 */

import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';

import { advertisedReminders } from '../helpers/advertised-reminders.js';
import { cageerfAnswer } from './helpers/cageerf-answer.js';
import {
  getAvailablePort,
  killServer,
  ModernMcpClient,
  startServerWithHttp,
  waitForHealth,
} from './helpers/http-mcp-client.js';

/** The comma splits it into two criteria of one gate; the form must still show both halves. */
const SENTENCE = 'reads well for any real name, not only the ones in the tests';
const REASON = 'j.r.r. tolkien comes out as J.r.r. Tolkien';
const FAIL = { overall: 'FAIL', rationale: REASON };

describe('a sentence typed after ::', () => {
  let proc: ReturnType<typeof startServerWithHttp>;
  let client: ModernMcpClient;
  let nextId = 1;

  beforeAll(async () => {
    const port = await getAvailablePort();
    proc = startServerWithHttp(port);
    await waitForHealth(`http://127.0.0.1:${port}`, { timeout: 45000, interval: 200 });
    client = new ModernMcpClient(`http://127.0.0.1:${port}`, 'typed-sentence-e2e');
  }, 60000);

  afterAll(async () => killServer(proc));

  const call = async (args: Record<string, unknown>): Promise<string> => {
    const { result } = await client.callToolWithNotifications('prompt_engine', args, nextId++);
    return ((result as { content?: Array<{ text?: string }> } | undefined)?.content ?? [])
      .map((part) => part.text ?? '')
      .join('\n');
  };

  const start = async (tail = ` --> >>review target:'src/b.js'`) => {
    const text = await call({ command: `>>review target:'src/a.js' :: "${SENTENCE}"${tail}` });
    const chainId = /chain-[\w-]+#\d+/.exec(text)?.[0];
    if (chainId === undefined) throw new Error(`no chain id in:\n${text}`);
    return { text, chainId };
  };

  test('the form names the sentence beside its id and answers nothing itself', async () => {
    const { text } = await start();
    expect(text).toContain('gate_verdict={\n  "overall": "PASS|FAIL"');
    expect(text).toContain('"reminders": {"satisfied": [], "not_applicable": []}');
    const [typed] = advertisedReminders(text);
    expect(typed).toMatch(/^temp_/);
    expect(text).toContain(
      `- \`${typed}\`: reads well for any real name; not only the ones in the tests`
    );
  }, 60000);

  test('a sentence typed with a name, or over two lines, is still shown whole', async () => {
    const next = ` --> >>review target:'src/b.js'`;
    const named = await call({
      command: `>>review target:'src/a.js' :: security:"no secrets in logs"${next}`,
    });
    expect(named).toContain('- `security`: no secrets in logs');

    const twoLines = await call({
      command: `>>review target:'src/a.js' :: "names the file\nand the line it changed"${next}`,
    });
    const [typed] = advertisedReminders(twoLines);
    expect(twoLines).toContain(`- \`${typed}\`: names the file and the line it changed`);
  }, 60000);

  test('the form sent back untouched does not pass the step; a filled-in one does', async () => {
    const { text, chainId } = await start();
    const form = JSON.parse(/gate_verdict=(\{\n[\s\S]*?\n\})/.exec(text)?.[1] ?? 'null');
    expect(form).toMatchObject({ rationale: '<overall assessment>' });

    // Sectioned, so the only thing that can hold the step is the verdict.
    const answer = cageerfAnswer('A review of src/a.js');
    const untouched = await call({ chain_id: chainId, user_response: answer, gate_verdict: form });
    expect(untouched).toContain('gate_verdict.overall: Invalid option');
    expect(untouched).not.toContain('Progress 2/2');

    const judged = await call({
      chain_id: chainId,
      user_response: answer,
      gate_verdict: {
        overall: 'PASS',
        rationale: 'Read against ten names',
        reminders: { satisfied: advertisedReminders(text), not_applicable: [] },
      },
    });
    expect(judged).toContain('Progress 2/2');
  }, 60000);

  test('a FAIL holds the chain step with its reason, and the second one asks what to do', async () => {
    const { chainId } = await start();
    const first = await call({ chain_id: chainId, user_response: 'ONE', gate_verdict: FAIL });
    expect(first).toContain('Progress 1/2');
    expect(first).toContain('(attempt 2/2)');
    expect(first).toContain(`**Last Review:** ${REASON}`);
    expect(first).toContain('reads well for any real name');

    const second = await call({ chain_id: chainId, user_response: 'TWO', gate_verdict: FAIL });
    expect(second).toContain('Progress 1/2');
    expect(second).toContain('gate_action="retry" | gate_action="skip"');
  }, 60000);

  test('on a prompt run alone a FAIL is a warning, and the run completes', async () => {
    const { chainId } = await start('');
    const failed = await call({ chain_id: chainId, user_response: 'ONE', gate_verdict: FAIL });
    expect(failed).toContain('Execution complete.');
    expect(failed).toContain('Advisory Gate Warnings');
    expect(failed).toContain(REASON);
  }, 60000);
});
