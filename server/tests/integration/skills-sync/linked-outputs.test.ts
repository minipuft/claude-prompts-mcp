// @lifecycle test - Every command against a skills directory holding links.
/**
 * Real links on disk and the real database engine, because both halves of the question are on
 * disk: where a path leads, and whether a manifest row survives the export that refused it.
 */
import { existsSync, mkdtempSync } from 'node:fs';
import { mkdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import * as yaml from 'js-yaml';

import { SqliteEngine } from '../../../src/infra/database/sqlite-engine.js';
import {
  runSkillsSyncCommand,
  type SkillsSyncOptions,
  type SkillsSyncOutput,
} from '../../../src/modules/skills-sync/service.js';
import { resolveSkillsSyncPaths } from '../../../src/runtime/skills-sync-paths.js';
import { withResourceLocations } from '../../helpers/resource-locations.js';
import { createMockLogger } from '../../helpers/test-database.js';

import type { ResourceLocationScope } from '../../helpers/resource-locations.js';

describe('links below a client skills directory', () => {
  let tmpDir: string;
  let serverRoot: string;
  let claudeDir: string;
  let codexDir: string;
  let elsewhere: string;
  let db: SqliteEngine;
  let locations: ResourceLocationScope;

  beforeEach(async () => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'skills-sync-links-'));
    serverRoot = path.join(tmpDir, 'server');
    claudeDir = path.join(tmpDir, 'claude');
    codexDir = path.join(tmpDir, 'codex');
    elsewhere = path.join(tmpDir, 'elsewhere');
    await mkdir(serverRoot, { recursive: true });
    locations = withResourceLocations({ serverRoot });

    await writePrompt('linked', ['g1']);
    await writePrompt('plain');
    const gateDir = path.join(serverRoot, 'resources', 'gates', 'g1');
    await mkdir(gateDir, { recursive: true });
    await writeFile(
      path.join(gateDir, 'gate.yaml'),
      yaml.dump({ id: 'g1', name: 'G1', type: 'validation', description: 'G1 gate' })
    );
    await writeFile(path.join(gateDir, 'guidance.md'), 'Guidance for g1.');
    const dirs = (dir: string) => ({ outputDir: { user: dir, project: dir } });
    await writeFile(
      path.join(serverRoot, 'skills-sync.yaml'),
      yaml.dump({
        registrations: { 'claude-code': 'all', codex: 'all' },
        overrides: { 'claude-code': dirs(claudeDir), codex: dirs(codexDir) },
      })
    );
    db = await SqliteEngine.getInstance(createMockLogger(), {
      dbPath: path.join(serverRoot, 'runtime-state', 'state.db'),
    });
    await db.initialize();
  });

  afterEach(async () => {
    await SqliteEngine.shutdownInstance();
    locations.cleanup();
    await rm(tmpDir, { recursive: true, force: true });
  });

  async function writePrompt(id: string, gates: string[] = []): Promise<void> {
    const dir = path.join(serverRoot, 'resources', 'prompts', 'general', id);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'user-message.md'), 'Original wording.');
    await writeFile(
      path.join(dir, 'prompt.yaml'),
      yaml.dump({
        id,
        name: id,
        description: `${id} description`,
        category: 'general',
        userMessageTemplateFile: 'user-message.md',
        ...(gates.length > 0 && { gateConfiguration: { include: gates } }),
      })
    );
  }

  async function run(command: SkillsSyncOptions['command'], opts: Partial<SkillsSyncOptions> = {}) {
    const logs: string[] = [];
    const output: SkillsSyncOutput = {
      log: (...args) => logs.push(args.map(String).join(' ')),
      warn: () => {},
      error: () => {},
    };
    const report = await runSkillsSyncCommand(
      { command, client: 'codex', scope: 'user', dbManager: db, ...opts } as SkillsSyncOptions,
      output,
      resolveSkillsSyncPaths()
    );
    const drift = report.drift?.[0]?.entries.map((e) => `${e.type}:${e.id}`);
    return { report, drift, log: logs.join('\n') };
  }

  const codexSkill = () => path.join(codexDir, 'linked', 'SKILL.md');
  const source = () =>
    readFile(
      path.join(serverRoot, 'resources', 'prompts', 'general', 'linked', 'user-message.md'),
      'utf-8'
    );

  async function reword(file: string, wording: string): Promise<void> {
    const before = await readFile(file, 'utf-8');
    expect(before).toContain('Original wording.');
    await writeFile(file, before.replace('Original wording.', wording));
  }

  /** Move `relative` out of the codex skills directory and leave a link where it was. */
  async function moveBehindLink(relative: string): Promise<string> {
    const to = path.join(elsewhere, relative);
    await mkdir(path.dirname(to), { recursive: true });
    await rename(path.join(codexDir, relative), to);
    await symlink(to, path.join(codexDir, relative));
    return to;
  }

  /** The codex SKILL.md becomes a link to the file claude-code exported. */
  async function linkSkillFileToClaude(): Promise<string> {
    await run('sync', { client: 'claude-code' });
    await run('sync');
    const claudeSkill = path.join(claudeDir, 'linked', 'SKILL.md');
    await rm(codexSkill());
    await symlink(claudeSkill, codexSkill());
    return claudeSkill;
  }

  describe.each(['linked', 'linked/SKILL.md'])(
    'this client own export behind a link at %s',
    (relative) => {
      beforeEach(async () => {
        await run('sync');
        await moveBehindLink(relative);
        await reword(codexSkill(), 'Edited wording.');
      });

      it('is compared by diff', async () => {
        const { report, drift } = await run('diff');

        expect(drift).toEqual(['output:linked']);
        expect(report.failures).toEqual([]);
      });

      it('is pulled', async () => {
        const { report } = await run('pull');

        expect(await source()).toBe('Edited wording.');
        expect(report.failures).toEqual([]);
      });

      it.each(['export', 'sync'] as const)(
        'is not written by %s, which claims nothing about whose it is',
        async (command) => {
          const before = await readFile(codexSkill(), 'utf-8');

          const { report } = await run(command);

          expect(await readFile(codexSkill(), 'utf-8')).toBe(before);
          expect(report.failures.map((f) => f.id)).toEqual(['linked']);
          expect(report.failures[0]?.reason).toContain('does not write or remove through a link');
          expect(report.failures[0]?.reason).not.toContain('another client');
        }
      );

      it('is still compared once a sync has refused it and dropped its row', async () => {
        await run('sync');

        const { drift, log } = await run('diff');

        expect(drift).toEqual(['output:linked']);
        expect(log).toContain('files differ from what an export would write now');
      });
    }
  );

  describe('a real folder whose SKILL.md is a link to the claude-code file', () => {
    it.each(['export', 'sync'] as const)(
      '%s leaves the claude-code file alone',
      async (command) => {
        const claudeSkill = await linkSkillFileToClaude();
        const before = await readFile(claudeSkill, 'utf-8');

        const { report } = await run(command);

        expect(await readFile(claudeSkill, 'utf-8')).toBe(before);
        expect(report.failures).toEqual([
          {
            id: 'linked',
            reason: expect.stringContaining(`output file ${codexSkill()} is a link`),
          },
        ]);
      }
    );

    it('diff does not compare the file, and says which client marked it', async () => {
      await reword(await linkSkillFileToClaude(), 'Claude wording.');

      const { report, drift, log } = await run('diff');

      expect(drift).toEqual([]);
      expect(report.failures[0]?.reason).toContain('not compared: linked/SKILL.md');
      expect(report.failures[0]?.reason).toContain('marked for client claude-code');
      expect(log).not.toContain('Claude wording.');
    });

    it('pull leaves the source alone', async () => {
      await reword(await linkSkillFileToClaude(), 'Claude wording.');

      const { report } = await run('pull');

      expect(await source()).toBe('Original wording.');
      expect(report.failures[0]?.reason).toContain('not pulled');
      expect(report.failures[0]?.reason).toContain('marked for client claude-code');
    });
  });

  it('export does not create the target of a dangling SKILL.md link', async () => {
    await run('sync');
    await mkdir(elsewhere, { recursive: true });
    await rm(codexSkill());
    await symlink(path.join(elsewhere, 'SKILL.md'), codexSkill());

    const { report } = await run('export');

    expect(existsSync(path.join(elsewhere, 'SKILL.md'))).toBe(false);
    expect(report.failures.map((f) => f.id)).toEqual(['linked']);
  });

  describe('only gates/ linked', () => {
    beforeEach(async () => {
      await run('sync');
      const gates = await moveBehindLink('linked/gates');
      await writeFile(path.join(gates, 'g1', 'guidance.md'), 'Behind the link.');
      await reword(codexSkill(), 'Edited wording.');
    });

    it.each([
      ['with its manifest row', false],
      ['after a sync refused it and dropped the row', true],
    ])('diff shows the SKILL.md edit and names the unread files, %s', async (_label, resync) => {
      if (resync) await run('sync');

      const { report, drift, log } = await run('diff');

      expect(drift).toEqual(['output:linked']);
      expect(report.failures).toEqual([
        {
          id: 'linked',
          reason: expect.stringContaining('not compared: linked/gates/g1/gate.yaml'),
        },
      ]);
      expect(log).toContain('Edited wording.');
      expect(log).not.toContain('Behind the link.');
      expect(log).toContain('1 not compared: linked');
    });

    it('pull still pulls the SKILL.md edit', async () => {
      const { report } = await run('pull');

      expect(await source()).toBe('Edited wording.');
      expect(report.failures).toEqual([]);
    });
  });

  it('diff --output names what it did not compare, even with no other drift', async () => {
    await run('sync', { client: 'claude-code' });
    await run('sync');
    await rm(path.join(codexDir, 'linked'), { recursive: true });
    await symlink(path.join(claudeDir, 'linked'), path.join(codexDir, 'linked'), 'dir');
    const patches = path.join(tmpDir, 'patches');

    const { drift } = await run('diff', { output: patches });

    expect(drift).toEqual([]);
    const clientDir = path.join(patches, 'codex.user');
    const manifest = JSON.parse(await readFile(path.join(clientDir, 'manifest.json'), 'utf-8')) as {
      notCompared: Array<{ id: string; files: string[]; reason: string }>;
    };
    expect(manifest.notCompared.map((s) => s.id)).toEqual(['linked']);
    expect(manifest.notCompared[0]?.files).toContain('linked/SKILL.md');
    const report = await readFile(path.join(clientDir, 'drift-report.md'), 'utf-8');
    expect(report).toContain('## Not compared');
    expect(report).toContain(
      `- linked: output directory ${path.join(codexDir, 'linked')} is a link`
    );
  });

  describe.each([
    ['outside the skills directory', () => path.join(elsewhere, 'gates')],
    ['inside the skills directory', () => path.join(codexDir, '.store', 'gates')],
  ])('gates/ linked to a folder %s, then dropped from the prompt', (_label, target) => {
    it.each(['export', 'sync'] as const)(
      '%s does not remove the gate behind it',
      async (command) => {
        await run('sync');
        await mkdir(path.dirname(target()), { recursive: true });
        await rename(path.join(codexDir, 'linked', 'gates'), target());
        await symlink(target(), path.join(codexDir, 'linked', 'gates'), 'dir');
        await writePrompt('linked');

        const { report } = await run(command);

        expect(existsSync(path.join(target(), 'g1', 'gate.yaml'))).toBe(true);
        expect(report.pruned).toBe(0);
        expect(report.failures).toEqual([
          { id: 'linked', reason: expect.stringContaining('stale gates not removed: g1') },
        ]);
      }
    );
  });

  describe.each([
    ['SKILL.md linked to the neighbouring skill file', 'linked/SKILL.md', '../plain/SKILL.md'],
    ['its folder linked to the neighbouring skill folder', 'linked', 'plain'],
  ])('a skill with %s', (_label, relative, to) => {
    const plainSkill = () => path.join(codexDir, 'plain', 'SKILL.md');
    const sourceFiles = () =>
      Promise.all(
        ['prompt.yaml', 'user-message.md'].map((file) =>
          readFile(
            path.join(serverRoot, 'resources', 'prompts', 'general', 'linked', file),
            'utf-8'
          )
        )
      );

    beforeEach(async () => {
      await run('sync');
      await rm(path.join(codexDir, relative), { recursive: true });
      await symlink(to, path.join(codexDir, relative));
    });

    it.each(['export', 'sync'] as const)(
      '%s leaves the neighbour byte-identical',
      async (command) => {
        const before = await readFile(plainSkill(), 'utf-8');

        const { report } = await run(command, command === 'export' ? { id: 'linked' } : {});

        expect(await readFile(plainSkill(), 'utf-8')).toBe(before);
        expect(report.failures.map((f) => f.id)).toEqual(['linked']);
      }
    );

    it('pull leaves the source byte-identical', async () => {
      const before = await sourceFiles();

      const { report } = await run('pull');

      expect(await sourceFiles()).toEqual(before);
      expect(report.failures[0]?.reason).toContain('resource prompt:general/plain');
    });
  });

  describe.each([
    ['gates/ folder', 'linked/gates'],
    ['skill folder', 'linked'],
  ])('a dangling link for the %s', (_label, relative) => {
    beforeEach(async () => {
      await mkdir(path.dirname(path.join(codexDir, relative)), { recursive: true });
      await symlink(path.join(elsewhere, 'gone'), path.join(codexDir, relative));
    });

    it.each(['export', 'sync'] as const)(
      '%s reports the skill and goes on to the next one',
      async (command) => {
        const { report } = await run(command);

        expect(report.failures).toEqual([
          { id: 'linked', reason: expect.stringContaining('is a link') },
        ]);
        expect(existsSync(path.join(codexDir, 'plain', 'SKILL.md'))).toBe(true);
        expect(existsSync(path.join(elsewhere, 'gone'))).toBe(false);
      }
    );

    it('diff names the link and reports no edit', async () => {
      const { report, log } = await run('diff', { dbManager: undefined });

      expect(report.failures).toEqual([
        { id: 'linked', reason: expect.stringContaining(path.join(codexDir, relative)) },
      ]);
      expect(log).not.toContain('exported files modified locally');
    });
  });

  it.each([
    ['with no edit', false],
    ['with an edit', true],
  ])('diff says which comparison it ran for a linked skill with no row, %s', async (_l, edited) => {
    await run('sync');
    await moveBehindLink('linked');
    await run('sync');
    if (edited) await reword(codexSkill(), 'Edited wording.');

    const { drift, log } = await run('diff');

    expect(drift).toEqual(edited ? ['output:linked'] : []);
    expect(log).toContain(
      'linked: no manifest row is saved for a linked skill — compared with what an export would write now'
    );
  });

  it('sync does not prune a folder for the marker it reads through a linked SKILL.md', async () => {
    await run('sync');
    const notes = path.join(codexDir, 'linked', 'notes.md');
    await writeFile(notes, 'kept by hand');
    await rm(codexSkill());
    await symlink('../plain/SKILL.md', codexSkill());
    await rm(path.join(serverRoot, 'resources', 'prompts', 'general', 'plain'), {
      recursive: true,
    });

    const { report } = await run('sync');

    // Control: the removed skill's own folder is pruned.
    expect(report.pruned).toBe(1);
    expect(existsSync(path.join(codexDir, 'plain'))).toBe(false);
    expect(await readFile(notes, 'utf-8')).toBe('kept by hand');
  });

  it('sync does not stamp a marker through a linked SKILL.md', async () => {
    const mine = path.join(elsewhere, 'SKILL.md');
    const unmarked = '---\nname: mine\ndescription: mine\n---\n\n## Instructions\n\nHand kept.\n';
    await mkdir(elsewhere, { recursive: true });
    await writeFile(mine, unmarked);
    for (const dir of ['mine', 'control'])
      await mkdir(path.join(codexDir, dir), { recursive: true });
    await symlink(mine, path.join(codexDir, 'mine', 'SKILL.md'));
    // Control: the same text in a real file is adopted, so the text is adoptable.
    await writeFile(path.join(codexDir, 'control', 'SKILL.md'), unmarked);

    const { log } = await run('sync');

    expect(log).toContain(
      'adopted 1 unmarked skill dir(s) emitted before markers existed: control'
    );
    expect(await readFile(mine, 'utf-8')).toBe(unmarked);
  });
});
