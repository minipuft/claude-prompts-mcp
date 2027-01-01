// @lifecycle test - A framework file the server refuses: what is said, what stands in, what returns.
/**
 * A malformed guard must still report the affected framework and allow recovery.
 *
 * Before 2026-12-30 the saved selection was overwritten by the default at the first start, a chain
 * naming the framework ran under another one without a word, a rollback wrote the refused file back
 * under a reply saying a restart would bring it in, and a refused `frameworks.defaultFramework`
 * stopped the server.
 */

import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  getAvailablePort,
  killServer,
  startServerWithHttp,
  StreamableHttpMcpClient,
  waitForHealth,
} from './helpers/http-mcp-client.js';
import { stdioClient, type ToolReply } from './helpers/stdio-mcp-client.js';

const INVALID_LINE = '      max_length: -1\n';
const REPAIR = 'guards.max_length';
const GUIDANCE = 'GUIDANCE-OF-MINE';
const CPM = path.resolve(process.cwd(), 'dist/cpm.js');

type Call = (name: string, args: Record<string, unknown>) => Promise<string>;

let root = '';
let stop: (() => Promise<void>) | undefined;

const workspace = (): string => path.join(root, 'workspace');
const phasesPath = (id = 'mine'): string =>
  path.join(workspace(), 'resources/frameworks', id, 'phases.yaml');

function writeMine(invalid: boolean, id = 'mine'): void {
  const dir = path.dirname(phasesPath(id));
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, 'framework.yaml'),
    `id: ${id}\nname: Mine\ntype: ${id.toUpperCase()}\nversion: 1.0.0\nenabled: true\ndescription: mine\n` +
      `phasesFile: phases.yaml\nsystemPromptGuidance: ${GUIDANCE}\n`
  );
  writeFileSync(
    phasesPath(id),
    'processingSteps:\n  - id: context\n    name: Context\n    description: d\n' +
      "    frameworkBasis: b\n    order: 1\n    required: true\n    section_header: '## Mine'\n" +
      `    guards:\n      required: true\n${invalid ? INVALID_LINE : ''}`
  );
}

function writePrompt(id: string, extra = ''): void {
  const dir = path.join(workspace(), 'resources/prompts/general', id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, 'prompt.yaml'),
    `id: ${id}\nname: ${id}\ncategory: general\ndescription: fixture\n` +
      `userMessageTemplate: ${id}-body\n${extra}`
  );
}

const textOf = (reply: ToolReply): string =>
  (reply.content ?? []).map((part) => part.text ?? '').join('\n');

async function start(transport: 'stdio' | 'http'): Promise<Call> {
  await stop?.();
  const env = {
    MCP_WORKSPACE: workspace(),
    MCP_RUNTIME_ROOT: path.join(root, 'runtime'),
    HOME: path.join(root, 'home'),
  };
  if (transport === 'stdio') {
    const { proc, call } = stdioClient(env);
    stop = () => killServer(proc);
    return async (name, args) => textOf(await call(name, args));
  }
  const port = await getAvailablePort();
  const proc = startServerWithHttp(port, { transport: 'streamable-http', env });
  stop = () => killServer(proc);
  await waitForHealth(`http://localhost:${port}`, { timeout: 15000, interval: 200 });
  const client = new StreamableHttpMcpClient(`http://localhost:${port}`);
  await client.initialize();
  let id = 1;
  return async (name, args) =>
    textOf((await client.request('tools/call', { name, arguments: args }, ++id)) as ToolReply);
}

const run = (call: Call, command: string): Promise<string> => call('prompt_engine', { command });

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'refused-framework-'));
  mkdirSync(path.join(root, 'runtime'), { recursive: true });
  mkdirSync(path.join(root, 'home'), { recursive: true });
  writePrompt('first');
  writePrompt('second');
});

afterEach(async () => {
  await stop?.();
  stop = undefined;
  rmSync(root, { recursive: true, force: true });
}, 20000);

describe.each(['stdio', 'http'] as const)('custom section checks over %s', (transport) => {
  it('saves, declares and enforces an author-selected minimum, then accepts a correction', async () => {
    const call = await start(transport);
    const saved = await call('resource_manager', {
      resource_type: 'framework',
      action: 'create',
      id: 'mine',
      name: 'Mine',
      description: 'Checks the note',
      system_prompt_guidance: GUIDANCE,
      phases: [{ id: 'context', name: 'Context', description: 'The note' }],
      framework_gates: [
        {
          id: 'mine-gate',
          name: 'Evidence',
          description: 'Check the note',
          frameworkArea: 'context',
          priority: 'high',
          validationCriteria: ['The note gives evidence.'],
        },
      ],
      processing_steps: [
        {
          id: 'context',
          name: 'Context',
          order: 1,
          description: 'The note',
          frameworkBasis: 'Evidence',
          required: true,
          section_header: '## Mine',
          guards: { required: true, min_length: 5 },
        },
      ],
    });
    expect(saved).toContain("Framework 'mine' created");
    expect(readFileSync(phasesPath(), 'utf8')).toContain('min_length: 5');
    const first = await run(call, '^mine >>first --> >>second');
    expect(first).toContain('at least 5 characters');
    const chain_id = /chain_id="(chain-[A-Za-z0-9_#-]+)"/.exec(first)?.[1];
    expect(chain_id).toBeDefined();
    const short = await call('prompt_engine', { chain_id, user_response: '## Mine\nABCD' });
    expect(short).toContain('too short (4 chars)');
    expect(short).not.toContain('second-body');
    const next = await call('prompt_engine', {
      chain_id,
      user_response: '## Mine\nABCDE',
      gate_verdict: { overall: 'PASS', rationale: 'Five characters in the note.' },
    });
    expect(next).toContain('second-body');
  }, 60000);

  it('records a guard-only change and its restore, but not a repeated save', async () => {
    writeMine(false);
    const call = await start(transport);
    const update = (minimum: number) =>
      call('resource_manager', {
        resource_type: 'framework',
        action: 'update',
        id: 'mine',
        processing_steps: [
          {
            id: 'context',
            name: 'Context',
            description: 'd',
            frameworkBasis: 'b',
            order: 1,
            required: true,
            section_header: '## Mine',
            guards: { required: true, min_length: minimum },
          },
        ],
      });
    const newest = async () => {
      const history = await call('resource_manager', {
        resource_type: 'framework',
        action: 'history',
        id: 'mine',
      });
      return Math.max(...Array.from(history.matchAll(/^\| (\d+)/gm), (m) => Number(m[1])));
    };
    await update(5);
    const five = await newest();
    expect(five).toBeGreaterThan(0);
    await update(12);
    const twelve = await newest();
    expect(twelve).toBe(five + 1);
    expect(readFileSync(phasesPath(), 'utf8')).toContain('min_length: 12');
    await update(12);
    expect(await newest()).toBe(twelve);
    const restore = () =>
      call('resource_manager', {
        resource_type: 'framework',
        action: 'rollback',
        id: 'mine',
        version: five,
        confirm: true,
      });
    expect(await restore()).toContain('Restored state recorded');
    expect(readFileSync(phasesPath(), 'utf8')).toContain('min_length: 5');
    expect(await newest()).toBe(twelve + 1);
    await restore();
    expect(await newest()).toBe(twelve + 1);
    await stop?.();
    stop = undefined;
    const fromCli = () =>
      spawnSync(
        process.execPath,
        [CPM, 'rollback', 'framework', 'mine', String(twelve), '-w', workspace()],
        {
          encoding: 'utf8',
          env: {
            PATH: process.env['PATH'],
            HOME: path.join(root, 'home'),
            MCP_RUNTIME_ROOT: path.join(root, 'runtime'),
          },
        }
      );
    const changed = fromCli();
    expect(changed.status).toBe(0);
    expect(changed.stdout).toContain(`saved v${twelve + 2}, restored v${twelve}`);
    expect(readFileSync(phasesPath(), 'utf8')).toContain('min_length: 12');
    expect(fromCli().stdout).toContain('nothing recorded');
  }, 60000);
});

describe.each(['stdio', 'http'] as const)('a refused framework over %s', (transport) => {
  it('stays selected: the default stands in and says so, and the repair brings it back', async () => {
    writeMine(false);
    let call = await start(transport);
    await call('system_control', { action: 'framework', operation: 'switch', framework: 'mine' });
    expect(await run(call, '>>first --> >>second')).toContain(GUIDANCE);

    writeMine(true);
    call = await start(transport);
    const held = await run(call, '>>first --> >>second');
    expect(held).not.toContain(GUIDANCE);
    expect(held).toContain("Framework 'mine' is not in use; CAGEERF is used");
    expect(held).toContain(REPAIR);
    expect(await call('system_control', { action: 'status' })).toContain(
      "Framework 'mine' is not in use"
    );

    // A second start must not turn the stand-in into the selection.
    writeMine(false);
    call = await start(transport);
    const back = await run(call, '>>first --> >>second');
    expect(back).toContain(GUIDANCE);
    expect(back).not.toContain('is not in use');
  }, 120000);

  it('named with ^ is refused with the reason, before a single prompt and in a chain', async () => {
    writeMine(true);
    const call = await start(transport);
    for (const command of [
      '^mine >>first',
      '^mine >>first --> >>second',
      '>>first --> ^mine >>second',
      '>>first ^mine --> >>second',
    ]) {
      const reply = await run(call, command);
      expect(reply).toContain('Refused `^mine`, so nothing ran.');
      expect(reply).toContain('phases.yaml: processingSteps.0.guards.max_length');
      expect(reply).toContain(REPAIR);
    }
    // Control: the same chain under a framework that loads runs.
    expect(await run(call, '^react >>first --> >>second')).toContain('first-body');
  }, 60000);

  it('as a copy of a shipped framework, the shipped one runs and the reply says so', async () => {
    writeMine(true, 'react');
    let call = await start(transport);
    for (const command of ['^react >>first', '^react >>first --> >>second']) {
      const reply = await run(call, command);
      expect(reply).not.toContain(GUIDANCE);
      expect(reply).toContain("Your copy of framework 'react' is not in use");
      expect(reply).toContain(REPAIR);
    }
    // Control: a run under another framework says nothing about it, and nor does the repaired copy.
    expect(await run(call, '^cageerf >>first')).not.toContain('is not in use');
    writeMine(false, 'react');
    call = await start(transport);
    const back = await run(call, '^react >>first');
    expect(back).toContain(GUIDANCE);
    expect(back).not.toContain('is not in use');
  }, 90000);

  it('named by a saved chain step, the run goes ahead and names the step and the reason', async () => {
    writeMine(true);
    writePrompt(
      'saved',
      'chainSteps:\n  - promptId: first\n    stepName: One\n    framework: mine\n' +
        '  - promptId: second\n    stepName: Two\n'
    );
    const reply = await run(await start(transport), '>>saved');
    expect(reply).toContain('first-body');
    expect(reply).toContain('Step `first` runs under CAGEERF, not the framework it names.');
    expect(reply).toContain(REPAIR);
  }, 60000);

  it('as the configured default, the server starts and says what stands in', async () => {
    writeMine(true);
    writeFileSync(
      path.join(workspace(), 'config.jsonc'),
      JSON.stringify({ version: 5, frameworks: { enabled: true, defaultFramework: 'mine' } })
    );
    const reply = await run(await start(transport), '>>first --> >>second');
    expect(reply).toContain('first-body');
    expect(reply).toContain("Framework 'mine' is not in use; CAGEERF is used");
  }, 60000);
});

describe('a refused framework on a running server', () => {
  it('is active again without a restart once the line is deleted', async () => {
    writeMine(false);
    let call = await start('stdio');
    await call('system_control', { action: 'framework', operation: 'switch', framework: 'mine' });
    writeMine(true);
    call = await start('stdio');
    expect(await run(call, '>>first --> >>second')).not.toContain(GUIDANCE);

    // The watcher arms about a second after the start; an edit before that is never reported.
    await new Promise((resolve) => setTimeout(resolve, 2000));
    writeMine(false);
    let reply = '';
    for (let i = 0; i < 40 && !reply.includes(GUIDANCE); i++) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      reply = await run(call, '>>first --> >>second');
    }
    expect(reply).toContain(GUIDANCE);
  }, 90000);

  it('keeps running, and is not called another copy, when the line is added while it is loaded', async () => {
    writeMine(false);
    const call = await start('stdio');
    await call('system_control', { action: 'framework', operation: 'switch', framework: 'mine' });
    // Past the second the watcher takes to arm; see the case above.
    await new Promise((resolve) => setTimeout(resolve, 2000));
    writeMine(true);
    let status = '';
    for (let i = 0; i < 40 && !status.includes(REPAIR); i++) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      status = await call('system_control', { action: 'status' });
    }
    expect(status).toContain(REPAIR);
    const reply = await run(call, '>>first');
    expect(reply).toContain(GUIDANCE);
    expect(reply).not.toContain('is not in use');
  }, 90000);

  it.each(['by hand', 'with resource_manager'])(
    'is forgotten once it is deleted %s, and the default is selected',
    async (how) => {
      writeMine(false);
      let call = await start('stdio');
      await call('system_control', { action: 'framework', operation: 'switch', framework: 'mine' });
      writeMine(true);
      call = await start('stdio');
      expect(await run(call, '>>first')).toContain("Framework 'mine' is not in use");
      if (how === 'by hand') {
        await new Promise((resolve) => setTimeout(resolve, 2000));
        rmSync(path.dirname(phasesPath()), { recursive: true });
      } else {
        await call('resource_manager', {
          resource_type: 'framework',
          action: 'delete',
          id: 'mine',
          confirm: true,
        });
      }
      let status = 'mine';
      for (let i = 0; i < 40 && status.includes('mine'); i++) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        status = await call('system_control', { action: 'status' });
      }
      expect(status).toContain('Enabled (CAGEERF)');
      expect(status).toContain('healthy');
      expect(status).not.toContain('mine');
      expect(await run(call, '>>first')).not.toContain('is not in use');
    },
    90000
  );

  it('with the framework system off, status names the selection; turning it on names the stand-in', async () => {
    writeMine(false);
    let call = await start('stdio');
    await call('system_control', { action: 'framework', operation: 'switch', framework: 'mine' });
    writeMine(true);
    call = await start('stdio');
    await call('system_control', { action: 'framework', operation: 'disable' });
    const status = await call('system_control', { action: 'status' });
    expect(status).toContain('Disabled (mine selected)');
    expect(status).toContain(REPAIR);
    expect(status).not.toContain('CAGEERF is used');
    const enabled = await call('system_control', { action: 'framework', operation: 'enable' });
    expect(enabled).toContain('**Active Framework**: CAGEERF');
  }, 90000);

  it('switching to it names the reason, and another choice made meanwhile is kept', async () => {
    writeMine(false);
    let call = await start('stdio');
    await call('system_control', { action: 'framework', operation: 'switch', framework: 'mine' });
    writeMine(true);
    call = await start('stdio');
    const refused = await call('system_control', {
      action: 'framework',
      operation: 'switch',
      framework: 'mine',
    });
    expect(refused).toContain(REPAIR);

    await call('system_control', {
      action: 'framework',
      operation: 'switch',
      framework: 'cageerf',
    });
    writeMine(false);
    call = await start('stdio');
    const reply = await run(call, '>>first --> >>second');
    expect(reply).toContain('C.A.G.E.E.R.F');
    expect(reply).not.toContain('is not in use');
  }, 90000);

  it('a rollback to a version the server would refuse writes nothing, in a preview and for real', async () => {
    // An update records the framework's whole folder, so one made while the line is on disk leaves a
    // version that holds the invalid guard.
    writeMine(false);
    const call = await start('stdio');
    const update = (description: string): Promise<string> =>
      call('resource_manager', {
        resource_type: 'framework',
        action: 'update',
        id: 'mine',
        description,
      });
    await update('second');
    writeMine(true);
    await update('third');
    writeMine(false);
    await update('fourth');

    const history = await call('resource_manager', {
      resource_type: 'framework',
      action: 'history',
      id: 'mine',
    });
    const versions = [...history.matchAll(/^\| (\d+)/gm)].map((match) => Number(match[1]));
    const before = readFileSync(phasesPath(), 'utf8');
    const replies: string[] = [];
    for (const version of versions) {
      for (const extra of [
        { action: 'preview', preview_action: 'rollback' },
        { action: 'rollback', confirm: true },
      ]) {
        const reply = await call('resource_manager', {
          resource_type: 'framework',
          id: 'mine',
          version,
          ...extra,
        });
        replies.push(reply);
        if (reply.includes('Rollback refused')) {
          expect(reply).toContain(REPAIR);
          expect(readFileSync(phasesPath(), 'utf8')).not.toContain('max_length: -1');
        }
      }
    }
    expect(before).not.toContain('max_length: -1');
    // `cpm` answers the same way over the same versions, in a preview and for real.
    const cpm = (version: number, ...extra: string[]) =>
      spawnSync(
        process.execPath,
        [CPM, 'rollback', 'framework', 'mine', `${version}`, '-w', workspace(), ...extra],
        {
          encoding: 'utf8',
          env: {
            PATH: process.env['PATH'],
            HOME: path.join(root, 'home'),
            MCP_RUNTIME_ROOT: path.join(root, 'runtime'),
          },
        }
      );
    const refusedVersions = versions.filter((_, index) =>
      replies[index * 2]?.includes('Rollback refused')
    );
    expect(refusedVersions.length).toBeGreaterThan(0);
    for (const version of refusedVersions) {
      for (const extra of [['--preview'], []]) {
        const result = cpm(version, ...extra);
        expect(result.stderr).toContain(REPAIR);
        expect(result.stderr).toContain('Nothing was written.');
        expect(result.status).toBe(1);
        expect(readFileSync(phasesPath(), 'utf8')).not.toContain('max_length: -1');
      }
    }
    const good = versions.find((version) => !refusedVersions.includes(version)) ?? 0;
    expect(cpm(good, '--preview').status).toBe(0);
    // Both kinds must occur, or one of the two behaviours was never exercised.
    expect(replies.filter((reply) => reply.includes('Rollback refused')).length).toBeGreaterThan(1);
    expect(replies.some((reply) => reply.includes('rolled back to version'))).toBe(true);
    expect(readFileSync(phasesPath(), 'utf8')).not.toContain('max_length: -1');
  }, 90000);
});
