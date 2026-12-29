import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import type { ChildProcess } from 'node:child_process';

import {
  getAvailablePort,
  killServer,
  ModernMcpClient,
  startServerWithHttp,
  waitForHealth,
} from './helpers/http-mcp-client.js';

describe('bundled CI/CD guidance', () => {
  let server: ChildProcess;
  let client: ModernMcpClient;
  let id = 0;

  beforeAll(async () => {
    const port = await getAvailablePort();
    const url = `http://localhost:${port}`;
    server = startServerWithHttp(port);
    await waitForHealth(url, { timeout: 20000, interval: 200 });
    client = new ModernMcpClient(url);
  }, 30000);

  afterAll(async () => {
    if (server) await killServer(server);
  });

  async function render(command: string, expectError = false) {
    const result = (await client.callTool('prompt_engine', { command }, ++id)) as {
      isError?: boolean;
      content: Array<{ text?: string }>;
    };
    expect(result.isError ?? false).toBe(expectError);
    return result.content.map((item) => item.text).join('\n');
  }

  it('advertises CI/CD and defaults to a read-only audit', async () => {
    const { prompts } = (await client.request('prompts/list', {}, ++id)) as {
      prompts: Array<{ name: string; description: string }>;
    };
    expect(prompts.find((entry) => entry.name === 'ci_cd')?.description).toContain('CI/CD');
    const audit = await render('>>ci_cd');
    expect(audit).toContain('Read-only audit');
    expect(audit).toContain('Scope — current repository');
    expect(audit).toContain('runner-minutes');
    expect(audit).not.toContain('Implementation guide');
  });

  it('refuses a deployment mode at the argument boundary', async () => {
    const error = await render('>>ci_cd mode:"deploy"', true);
    expect(error).toMatch(/mode: .*pattern/);
    expect(error).not.toContain('Implementation guide');
  });

  it('scopes the implementation guide to the requested change and retains the release boundary', async () => {
    const guide = await render('>>ci_cd mode:"implement" target:"docs on a code PR"');
    expect(guide).toContain('Implementation guide');
    expect(guide).toContain('docs on a code PR');
    expect(guide).toContain('publish or deploy');
    expect(guide).not.toContain('Read-only audit');
  });
});
