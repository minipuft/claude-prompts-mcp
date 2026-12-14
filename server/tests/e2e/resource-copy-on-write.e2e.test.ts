/**
 * Editing a resource that lives in the bundled tree must copy it up LOSSLESSLY, and deleting one
 * must refuse for the reason that is actually true (P1.1–P1.3).
 *
 * This has to drive a real server against a real bundled tree. The defect was invisible to every
 * layer above the filesystem: the tool answered `✅ Prompt Updated`, the write receipt listed
 * files, the version row recorded a diff — and five chain steps had been replaced by scaffold
 * stubs. Only reading the resulting bytes distinguishes the two outcomes.
 *
 * Measured 2026-08-30 against `dist/`, before the fix:
 *
 *   update planning/implementation_plan (description only)
 *     -> 5 chain steps replaced by 42–55 byte stubs; discovery/user-message.md 3852B -> 50B
 *     -> the served `implementation_plan/discovery` then returned the stub's description
 *   update examples/create_framework (description only)
 *     -> all four files under tools/framework_builder/ absent at the destination
 *   update frameworks/cageerf
 *     -> refused outright: "Failed to load framework files ... Files may be corrupted"
 *   delete examples/quick_decision -> "Prompt not found", for a prompt the same server served
 *
 * The assertions read the DESTINATION against the SOURCE rather than pinning byte counts, so they
 * survive edits to the bundled prompts they exercise.
 *
 * The second half drives the same server from a project that has its own `.claude-prompts/` folder,
 * where a write can land in the project or in the profile: what a call that names no location is
 * told, where a call that names one lands, and that `copy` and `delete` act on the named folder only.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildServerEnv, createHermeticRoots } from './helpers/child-env.js';
import { resourceLocationEnv } from '../helpers/resource-locations.js';

import type { ResourceLocationOptions } from '../helpers/resource-locations.js';

const SERVER_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PACKAGE_RESOURCES = path.join(SERVER_ROOT, 'resources');

interface JsonRpcResponse {
  id?: number;
  result?: {
    isError?: boolean;
    content?: Array<{ text?: string }>;
    structuredContent?: Record<string, unknown>;
  };
}

interface ToolResult {
  isError: boolean;
  text: string;
  structured: Record<string, unknown>;
}

class CowServer {
  private proc!: ChildProcess;
  private buffer = '';
  private pending = new Map<number, (m: JsonRpcResponse) => void>();
  private seq = 0;
  private startupFailure: string | null = null;

  /** `locations` replaces the default runtime folder, and may name the project the server runs in. */
  constructor(
    readonly workspace: string,
    private readonly locations: ResourceLocationOptions = {
      runtimeRoot: path.join(workspace, 'runtime'),
    }
  ) {}

  /**
   * This server's own `HOME` and runtime root, separate from `workspace` on purpose: a
   * skills_sync export writes client skill folders under `$HOME`, and folding them into the
   * workspace would put them in the same tree these tests assert about.
   */
  private readonly roots = createHermeticRoots('resource-copy-on-write');

  async start(): Promise<void> {
    this.proc = spawn('node', [path.join(SERVER_ROOT, 'dist', 'index.js'), '--transport=stdio'], {
      env: buildServerEnv({
        ...this.roots.env,
        ...resourceLocationEnv({
          workspace: this.workspace,
          ...this.locations,
        }),
      }),
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    this.proc.on('error', (err) => {
      this.startupFailure = `spawn failed: ${String(err)}`;
    });
    this.proc.on('exit', (code, signal) => {
      if (code !== null && code !== 0) {
        this.startupFailure = `server exited early (code=${code} signal=${String(signal)})`;
      }
    });

    this.proc.stdout?.on('data', (chunk: Buffer) => {
      this.buffer += chunk.toString();
      let idx: number;
      while ((idx = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, idx).trim();
        this.buffer = this.buffer.slice(idx + 1);
        if (!line.startsWith('{')) continue;
        try {
          const message = JSON.parse(line) as JsonRpcResponse;
          if (message.id !== undefined) {
            this.pending.get(message.id)?.(message);
            this.pending.delete(message.id);
          }
        } catch {
          // Non-JSON stdout noise is not a protocol message.
        }
      }
    });

    await this.rpc('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'copy-on-write-e2e', version: '1.0.0' },
    });
    this.proc.stdin?.write(
      `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`
    );
  }

  private rpc(method: string, params: unknown): Promise<JsonRpcResponse> {
    return new Promise((resolve, reject) => {
      const id = ++this.seq;
      this.pending.set(id, resolve);
      this.proc.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      setTimeout(
        () => reject(new Error(this.startupFailure ?? `timeout waiting for ${method}`)),
        60_000
      );
    });
  }

  async call(args: Record<string, unknown>): Promise<ToolResult> {
    const response = await this.rpc('tools/call', { name: 'resource_manager', arguments: args });
    return {
      isError: response.result?.isError === true,
      text: response.result?.content?.[0]?.text ?? '',
      structured: response.result?.structuredContent ?? {},
    };
  }

  /**
   * Awaited, because the workspace is removed straight afterwards.
   *
   * `kill()` only sends the signal. This suite drives many writes, so the server is still
   * flushing `runtime/logs/` when the signal lands, and an immediate `rm` raced it — the suite
   * reported `ENOTEMPTY ... rmdir` as a SUITE failure with every test passing, which reads like a
   * product bug rather than teardown.
   */
  async stop(): Promise<void> {
    try {
      if (this.proc === undefined || this.proc.exitCode !== null) return;
      await new Promise<void>((resolve) => {
        this.proc.once('exit', () => resolve());
        this.proc.kill();
        // The server may already be gone, or may ignore the signal; teardown proceeds either way.
        setTimeout(resolve, 5_000);
      });
    } finally {
      this.roots.cleanup();
    }
  }
}

/** Every file under `dir`, relative and sorted. */
async function filesUnder(dir: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(current: string): Promise<void> {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) await walk(full);
      else out.push(path.relative(dir, full).split(path.sep).join('/'));
    }
  }
  await walk(dir);
  return out.sort();
}

/** Every file under `dir` with the sha256 of its bytes; `{}` when `dir` is absent. */
async function hashesUnder(dir: string): Promise<Record<string, string>> {
  if (!existsSync(dir)) return {};
  const hashes: Record<string, string> = {};
  for (const file of await filesUnder(dir)) {
    const bytes = await readFile(path.join(dir, file));
    hashes[file] = createHash('sha256').update(bytes).digest('hex');
  }
  return hashes;
}

describe('editing a bundled resource copies it up losslessly (P1.1–P1.3)', () => {
  let workspace: string;
  let server: CowServer;
  let wsPrompts: string;

  beforeAll(async () => {
    workspace = await mkdtemp(path.join(tmpdir(), 'copy-on-write-e2e-'));
    wsPrompts = path.join(workspace, 'resources', 'prompts');

    // A personal library holding exactly one prompt, with the bundled tree underneath. This is the
    // shape the defect needed: a writable root that does NOT already contain the prompt.
    const seed = path.join(wsPrompts, 'probecat', 'probe_only');
    await mkdir(seed, { recursive: true });
    await writeFile(
      path.join(seed, 'prompt.yaml'),
      [
        'id: probe_only',
        'name: Probe Only',
        'category: probecat',
        'description: Workspace-resident seed prompt',
        'userMessageTemplate: probe',
        '',
      ].join('\n')
    );
    await mkdir(path.join(workspace, 'resources', 'gates'), { recursive: true });
    await mkdir(path.join(workspace, 'resources', 'frameworks'), { recursive: true });

    server = new CowServer(workspace);
    await server.start();
  }, 120_000);

  afterAll(async () => {
    await server?.stop();
    // `maxRetries` covers the residual race: the log stream can flush after exit on some
    // filesystems, and a teardown failure here would mask a green run.
    if (workspace) await rm(workspace, { recursive: true, force: true, maxRetries: 5 });
  });

  describe('P1.1 — a loaded prompt reports the root it came from', () => {
    it('distinguishes a workspace-resident prompt from a bundled one', async () => {
      const workspaceResident = await server.call({
        resource_type: 'prompt',
        action: 'inspect',
        id: 'probe_only',
      });
      const bundled = await server.call({
        resource_type: 'prompt',
        action: 'inspect',
        id: 'implementation_plan',
      });

      // The falsifier as written in the plan: the overlay one reports the overlay root, the
      // bundled one reports the package root.
      expect(workspaceResident.structured['source_root']).toBe(wsPrompts);
      expect(bundled.structured['source_root']).toBe(path.join(PACKAGE_RESOURCES, 'prompts'));

      // And the consequence is stated rather than left to a comparison of two absolute paths.
      expect(workspaceResident.structured['write_forecast']).toMatchObject({
        root: wsPrompts,
        editsInPlace: true,
        forksFrom: null,
      });
      expect(bundled.structured['write_forecast']).toMatchObject({
        root: wsPrompts,
        editsInPlace: false,
        forksFrom: path.join(PACKAGE_RESOURCES, 'prompts'),
      });
    });
  });

  describe('P1.2 — the copy carries the whole subtree, not just the fields', () => {
    it('preserves nested chain steps byte-for-byte when only `description` changes', async () => {
      const bundledDir = path.join(PACKAGE_RESOURCES, 'prompts', 'planning', 'implementation_plan');
      const copiedDir = path.join(wsPrompts, 'planning', 'implementation_plan');

      const result = await server.call({
        resource_type: 'prompt',
        action: 'update',
        id: 'implementation_plan',
        description: 'copy-on-write probe',
        // A copy from the bundle lands only where the call names it (an unnamed one is refused).
        location: 'profile',
      });
      expect(result.isError).toBe(false);

      // Same file SET, so a step directory cannot be quietly dropped either.
      expect(await filesUnder(copiedDir)).toEqual(await filesUnder(bundledDir));

      // Every file identical except `prompt.yaml`, which is the one the update was asked to
      // change. Comparing content rather than size: a stub happened to be smaller, but the
      // property under test is "unchanged", not "large".
      for (const relative of await filesUnder(bundledDir)) {
        const source = await readFile(path.join(bundledDir, relative), 'utf8');
        const copied = await readFile(path.join(copiedDir, relative), 'utf8');
        if (relative === 'prompt.yaml') {
          expect(copied).toContain('copy-on-write probe');
        } else {
          expect({ relative, copied }).toEqual({ relative, copied: source });
        }
      }
    }, 60_000);

    it('serves the real chain step afterwards, not a scaffolded stub', async () => {
      // The user-visible half. The stub carried `description: 'Step: <name>'` and a three-line
      // body, so the prompt still resolved and still looked healthy in a listing.
      const step = await server.call({
        resource_type: 'prompt',
        action: 'inspect',
        id: 'implementation_plan/discovery',
      });

      expect(step.isError).toBe(false);
      const snapshot = step.structured['prompt'] as Record<string, unknown>;
      expect(snapshot['description']).not.toBe('Step: Discovery & Triage (Step 1)');
    });

    it("preserves a prompt's `tools/` directory, which no field describes", async () => {
      const bundledDir = path.join(PACKAGE_RESOURCES, 'prompts', 'examples', 'create_framework');
      const copiedDir = path.join(wsPrompts, 'examples', 'create_framework');

      await server.call({
        resource_type: 'prompt',
        action: 'update',
        id: 'create_framework',
        description: 'tools copy-on-write probe',
        location: 'profile',
      });

      const toolFiles = (await filesUnder(bundledDir)).filter((f) => f.startsWith('tools/'));
      // Guard the guard: if the bundled prompt ever stops carrying tools, this case would pass
      // while testing nothing.
      expect(toolFiles.length).toBeGreaterThan(0);

      for (const relative of toolFiles) {
        expect(await readFile(path.join(copiedDir, relative), 'utf8')).toBe(
          await readFile(path.join(bundledDir, relative), 'utf8')
        );
      }
    }, 60_000);

    it('says, before writing, that the edit copies the resource, and copies only when named', async () => {
      // Ruled by the owner 2026-08-30: copy-on-write is silent-by-default no longer. Since
      // 2026-12-02 it is said BEFORE the write: an update that names no location is refused,
      // saying where the copy would go, and one that names it leads its reply with the forecast.
      const bundledPrompts = path.join(PACKAGE_RESOURCES, 'prompts');
      const forecast =
        `"triage" is copied from ${bundledPrompts} into ${wsPrompts}. ` +
        `The new copy at ${wsPrompts} is what is served from then on.`;

      const unnamed = await server.call({
        resource_type: 'prompt',
        action: 'update',
        id: 'triage',
        description: 'loud copy-on-write probe',
      });
      expect(unnamed.isError).toBe(true);
      expect(unnamed.text).toContain(
        `"triage" is served from ${bundledPrompts} today. This call names no location, so it ` +
          `would copy it into ${wsPrompts} (the default write folder here), and that copy ` +
          `would be what this project serves from then on. Nothing was written.`
      );
      const triageYaml = expect.stringMatching(/(^|\/)triage\/prompt\.yaml$/);
      expect(await filesUnder(wsPrompts)).not.toContainEqual(triageYaml);

      const named = await server.call({
        resource_type: 'prompt',
        action: 'update',
        id: 'triage',
        description: 'loud copy-on-write probe',
        location: 'profile',
      });
      expect(named.isError).toBe(false);
      expect(named.text.split('\n')[0]).toBe(forecast);
      expect(await filesUnder(wsPrompts)).toContainEqual(triageYaml);
    }, 60_000);

    it('updates a bundled framework instead of calling it corrupted', async () => {
      const result = await server.call({
        resource_type: 'framework',
        action: 'update',
        id: 'cageerf',
        description: 'framework copy-on-write probe',
        location: 'profile',
      });

      expect(result.isError).toBe(false);
      expect(result.text).not.toContain('may be corrupted');

      // `judge-prompt.md` is the file the merge cannot reconstruct — it is not a framework field.
      const bundled = path.join(PACKAGE_RESOURCES, 'frameworks', 'cageerf', 'judge-prompt.md');
      const copied = path.join(workspace, 'resources', 'frameworks', 'cageerf', 'judge-prompt.md');
      expect(existsSync(copied)).toBe(true);
      expect(await readFile(copied, 'utf8')).toBe(await readFile(bundled, 'utf8'));
    }, 60_000);
  });

  describe('P1.3 — a refusal states the reason that is true', () => {
    it.each([
      ['prompt', 'quick_decision'],
      ['gate', 'security-awareness'],
      // Ships, but is absent from the hardcoded built-in list (P4.3) — so before this it fell
      // through to a missing-directory message rather than being refused as bundled.
      ['framework', 'focus'],
    ])(
      'refuses to delete bundled %s/%s, naming where it lives',
      async (type, id) => {
        const result = await server.call({
          resource_type: type,
          action: 'delete',
          id,
          confirm: true,
        });

        expect(result.isError).toBe(true);
        expect(result.text).toContain('ships with the server');
        expect(result.text).toContain('read-only');
        // The old messages claimed absence. That is the specific falsehood under test.
        expect(result.text).not.toContain('not found');
        // A refusal has to leave the caller somewhere to go.
        expect(result.text.toLowerCase()).toContain('update it');
      },
      60_000
    );

    it('deletes your own copy and says the bundled one is served again', async () => {
      // `create_framework` was copied into the workspace by the tools case above.
      const result = await server.call({
        resource_type: 'prompt',
        action: 'delete',
        id: 'create_framework',
        confirm: true,
      });

      expect(result.isError).toBe(false);
      expect(result.text).toContain('is now served from');
      expect(result.text).toContain('the copy that ships with the server');
      expect(existsSync(path.join(wsPrompts, 'examples', 'create_framework'))).toBe(false);
    }, 60_000);

    it('does not claim a fallback for a prompt that has none', async () => {
      // The control for the case above. Without it, a message emitted unconditionally would pass.
      const result = await server.call({
        resource_type: 'prompt',
        action: 'delete',
        id: 'probe_only',
        confirm: true,
      });

      expect(result.isError).toBe(false);
      expect(result.text).not.toContain('is now served from');
      expect(result.text).toContain('Nothing serves "probe_only" any more.');
    }, 60_000);
  });
});

describe('a prompt write from a project with its own folder lands where the call says', () => {
  const ID = 'design_muse';
  const ENTRY = path.join('development', ID);
  const bundledPrompts = path.join(PACKAGE_RESOURCES, 'prompts');

  let scratch: string;
  let project: string;
  let profile: string;
  let projectPrompts: string;
  let profilePrompts: string;
  let server: CowServer;

  const prompt = (action: string, fields: Record<string, unknown>): Promise<ToolResult> =>
    server.call({ resource_type: 'prompt', action, id: ID, ...fields });
  const firstLine = (result: ToolResult): string => result.text.split('\n')[0] ?? '';
  const lastLine = (result: ToolResult): string => result.text.trimEnd().split('\n').at(-1) ?? '';

  // Each case gets its own empty project and profile, so "nothing was written" can be read as "no
  // file exists". The server's runtime state goes to its own hermetic folder, outside both.
  beforeEach(async () => {
    scratch = await mkdtemp(path.join(tmpdir(), 'write-location-e2e-'));
    project = path.join(scratch, 'project');
    profile = path.join(scratch, 'profile');
    projectPrompts = path.join(project, '.claude-prompts', 'resources', 'prompts');
    profilePrompts = path.join(profile, 'resources', 'prompts');
    await mkdir(path.join(project, '.claude-prompts'), { recursive: true });
    await mkdir(profile, { recursive: true });
    server = new CowServer(profile, { projectDir: project });
    await server.start();
  }, 120_000);

  afterEach(async () => {
    await server?.stop();
    if (scratch) await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
  });

  it('refuses an update that would copy and names no location, and its reply says what to send', async () => {
    const description = 'meant for one place, not yet named';
    const refused = await prompt('update', { description });

    expect(refused.isError).toBe(true);
    expect(firstLine(refused)).toContain(
      `"${ID}" is served from ${bundledPrompts} today. This call names no location, so it would ` +
        `copy it into ${projectPrompts} (the default write folder here), and that copy would be ` +
        `what this project serves from then on. Nothing was written.`
    );
    expect(await filesUnder(project)).toEqual([]);
    expect(await filesUnder(profile)).toEqual([]);

    // The reply is enough to go on: the location word it offers, added to the same call, writes to
    // the folder it printed beside that word.
    const choices = [
      ...refused.text.matchAll(/^- (\w+) \((.+?)\)(?: \(default\))?: does not hold/gm),
    ];
    expect(choices.map(([, word, folder]) => [word, folder])).toEqual([
      ['project', projectPrompts],
      ['profile', profilePrompts],
    ]);
    const [, word = '', folder = ''] = choices[0] ?? [];
    const resent = await prompt('update', { description, location: word });
    expect(resent.isError).toBe(false);
    expect(await readFile(path.join(folder, ENTRY, 'prompt.yaml'), 'utf8')).toContain(description);
  }, 60_000);

  it('writes to the profile when the update names it, and every part of the reply says so', async () => {
    const result = await prompt('update', {
      description: 'the profile description',
      location: 'profile',
    });

    const entryFile = path.join(profilePrompts, ENTRY, 'prompt.yaml');
    expect(result.isError).toBe(false);
    expect(firstLine(result)).toContain(
      `"${ID}" is copied from ${bundledPrompts} into ${profilePrompts};`
    );
    expect(firstLine(result)).toContain(
      `The new copy at ${profilePrompts} is what is served from then on.`
    );
    expect(result.text).toContain(`- Resource root: \`${profilePrompts}\``);
    expect(lastLine(result)).toBe(`saved: ${entryFile}`);
    expect(result.text).not.toContain(project);

    expect(await readFile(entryFile, 'utf8')).toContain('the profile description');
    expect(await filesUnder(project)).toEqual([]);
  }, 60_000);

  it('says the profile copy is outranked when the project already holds one', async () => {
    const held = await prompt('update', { description: 'the project copy', location: 'project' });
    expect(held.isError).toBe(false);
    // The control: the copy that is served says so, and says nothing of being outranked.
    expect(firstLine(held)).not.toContain('keeps serving');
    const projectBefore = await hashesUnder(project);

    const result = await prompt('update', {
      description: 'the profile copy',
      location: 'profile',
    });

    expect(result.isError).toBe(false);
    expect(firstLine(result)).toContain(
      `The write lands, but this project keeps serving the copy at ${projectPrompts}, which ` +
        `ranks above ${profilePrompts}.`
    );
    expect(await readFile(path.join(profilePrompts, ENTRY, 'prompt.yaml'), 'utf8')).toContain(
      'the profile copy'
    );
    // And the notice is true: the project's copy is untouched, and it is the one served.
    expect(await hashesUnder(project)).toEqual(projectBefore);
    const served = await prompt('inspect', {});
    expect(served.structured['source_root']).toBe(projectPrompts);
    expect(served.text).toContain('the project copy');
  }, 60_000);

  it('moves a project copy to the profile by copying it there, then deleting the project one', async () => {
    const description = 'written in the project first';
    await prompt('update', { description, location: 'project' });
    const original = await hashesUnder(path.join(projectPrompts, ENTRY));
    expect(Object.keys(original)).toContain('prompt.yaml');

    const copied = await prompt('copy', { location: 'profile' });
    expect(copied.isError).toBe(false);
    const deleted = await prompt('delete', { location: 'project', confirm: true });

    expect(deleted.isError).toBe(false);
    expect(firstLine(deleted)).toBe(
      `Removed the copy of "${ID}" at ${path.join(projectPrompts, ENTRY)}. ` +
        `"${ID}" is now served from ${profilePrompts}.`
    );
    expect(await filesUnder(project)).toEqual([]);
    expect(await hashesUnder(path.join(profilePrompts, ENTRY))).toEqual(original);

    // Served from the profile, carrying the project's words: not the copy the package ships.
    const served = await prompt('inspect', {});
    expect(served.structured['source_root']).toBe(profilePrompts);
    expect(served.text).toContain(description);
    const holders = (
      served.structured['locations'] as Array<{ kind: string; holdsResource: boolean }>
    )
      .filter((location) => location.holdsResource)
      .map((location) => location.kind);
    expect(holders).toEqual(['profile', 'bundled']);
  }, 60_000);

  it('deletes the profile copy the call names, not the copy in the default folder', async () => {
    // The project is the default write folder here, so a delete that ignored its `location` would
    // remove the project's copy instead.
    await prompt('update', { description: 'the project copy', location: 'project' });
    const copied = await prompt('copy', { location: 'profile' });
    expect(copied.isError).toBe(false);
    expect(existsSync(path.join(profilePrompts, ENTRY, 'prompt.yaml'))).toBe(true);
    const projectBefore = await hashesUnder(project);

    const deleted = await prompt('delete', { location: 'profile', confirm: true });

    expect(deleted.isError).toBe(false);
    expect(await filesUnder(profile)).toEqual([]);
    expect(await hashesUnder(project)).toEqual(projectBefore);
    const served = await prompt('inspect', {});
    expect(served.structured['source_root']).toBe(projectPrompts);
  }, 60_000);

  it('refuses to update or delete in the package folder, and leaves it byte-identical', async () => {
    const before = await hashesUnder(PACKAGE_RESOURCES);
    expect(Object.keys(before)).toContain(
      path.posix.join('prompts/development', ID, 'prompt.yaml')
    );

    const updated = await prompt('update', { description: 'never lands', location: 'bundled' });
    const deleted = await prompt('delete', { location: 'bundled', confirm: true });

    const reason =
      `${bundledPrompts} is the server's own resources folder, which is replaced when the ` +
      `package is upgraded, so`;
    expect(updated.isError).toBe(true);
    expect(updated.text).toContain(
      `Cannot write to location "bundled": ${reason} it is never a write target by name.`
    );
    expect(deleted.isError).toBe(true);
    expect(deleted.text).toContain(`Prompt "${ID}" was not deleted: ${reason} nothing in it`);
    expect(deleted.text).toContain('Nothing was deleted.');

    expect(await hashesUnder(PACKAGE_RESOURCES)).toEqual(before);
    // Refused, not redirected to a folder the call did not name.
    expect(await filesUnder(project)).toEqual([]);
    expect(await filesUnder(profile)).toEqual([]);
  }, 60_000);

  it('copies every file of a prompt byte for byte, its script tool included', async () => {
    const id = 'tooled_probe';
    const created = await server.call({
      resource_type: 'prompt',
      action: 'create',
      id,
      name: 'Tooled Probe',
      category: 'development',
      description: 'A prompt with a script tool',
      system_message: 'You are careful.',
      user_message_template: 'Body {{topic}}',
      arguments: [{ name: 'topic', description: 'What to work on' }],
      tools: [
        {
          id: 'helper',
          name: 'Helper',
          description: 'helps',
          runtime: 'python',
          script: "print('hi')\n",
          schema: { type: 'object', properties: {} },
        },
      ],
      location: 'project',
    });
    expect(created.isError).toBe(false);
    const source = path.join(projectPrompts, 'development', id);
    // A file no prompt field describes, and not valid UTF-8: a copy rebuilt from the loaded prompt
    // would drop it, and one that went through text would change it.
    await writeFile(path.join(source, 'palette.bin'), Buffer.from([0, 255, 13, 10, 7, 128]));
    const expected = await hashesUnder(source);
    expect(Object.keys(expected)).toEqual([
      'palette.bin',
      'prompt.yaml',
      'system-message.md',
      'tools/helper/schema.json',
      'tools/helper/script.py',
      'tools/helper/tool.yaml',
      'user-message.md',
    ]);

    const copied = await server.call({
      resource_type: 'prompt',
      action: 'copy',
      id,
      location: 'profile',
    });

    expect(copied.isError).toBe(false);
    expect(await hashesUnder(path.join(profilePrompts, 'development', id))).toEqual(expected);
    expect(await hashesUnder(source)).toEqual(expected);
  }, 60_000);
});
