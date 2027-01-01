/**
 * Workspace id derivation: one repository, one id, from any subdirectory or linked worktree.
 *
 * Fixtures are hand-built `.git` layouts in a temp directory — the derivation reads the
 * filesystem and spawns no `git`, so real git is not needed to drive it.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';

import {
  deriveProjectScopeId,
  deriveWorkspaceId,
  resolveGitCommonDir,
} from '../../../src/shared/utils/project-scope.js';

const hash8 = (value: string): string =>
  createHash('sha256').update(value).digest('hex').slice(0, 8);

describe('project scope: git common dir and workspace id', () => {
  let root: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), 'project-scope-')));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  /** A main checkout `<root>/<name>` with a `.git` directory and a `server/` subdirectory. */
  function makeRepo(name: string): { checkout: string; commonDir: string } {
    const checkout = path.join(root, name);
    const commonDir = path.join(checkout, '.git');
    mkdirSync(path.join(commonDir, 'worktrees'), { recursive: true });
    mkdirSync(path.join(checkout, 'server', 'src'), { recursive: true });
    return { checkout, commonDir };
  }

  /** A linked worktree whose `.git` FILE names `<commonDir>/worktrees/<id>`, as `git worktree add` writes. */
  function makeWorktree(commonDir: string, name: string): string {
    const worktree = path.join(root, name);
    const gitDir = path.join(commonDir, 'worktrees', name);
    mkdirSync(path.join(worktree, 'server'), { recursive: true });
    mkdirSync(gitDir, { recursive: true });
    writeFileSync(path.join(gitDir, 'commondir'), '../..\n');
    writeFileSync(path.join(worktree, '.git'), `gitdir: ${gitDir}\n`);
    return worktree;
  }

  describe('resolveGitCommonDir', () => {
    it('is the .git directory when walking up from the repo root and from a subdirectory', () => {
      const { checkout, commonDir } = makeRepo('repo');

      expect(resolveGitCommonDir(checkout)).toBe(commonDir);
      expect(resolveGitCommonDir(path.join(checkout, 'server', 'src'))).toBe(commonDir);
    });

    it('follows a linked worktree .git file through its commondir to the main repo', () => {
      const { commonDir } = makeRepo('repo');
      const worktree = makeWorktree(commonDir, 'repo-ws-1');

      expect(resolveGitCommonDir(worktree)).toBe(commonDir);
      expect(resolveGitCommonDir(path.join(worktree, 'server'))).toBe(commonDir);
    });

    it('resolves a relative gitdir against the directory holding the .git file', () => {
      const { commonDir } = makeRepo('repo');
      const worktree = makeWorktree(commonDir, 'repo-rel');
      writeFileSync(
        path.join(worktree, '.git'),
        `gitdir: ${path.relative(worktree, path.join(commonDir, 'worktrees', 'repo-rel'))}\n`
      );

      expect(resolveGitCommonDir(worktree)).toBe(commonDir);
    });

    it('takes the gitdir itself as the common dir when it has no commondir file (submodule)', () => {
      const gitDir = path.join(root, 'super', '.git', 'modules', 'sub');
      const sub = path.join(root, 'super', 'sub');
      mkdirSync(gitDir, { recursive: true });
      mkdirSync(sub, { recursive: true });
      writeFileSync(path.join(sub, '.git'), `gitdir: ${gitDir}\n`);

      expect(resolveGitCommonDir(sub)).toBe(gitDir);
    });

    it('is undefined outside git', () => {
      const plain = path.join(root, 'plain');
      mkdirSync(plain);

      expect(resolveGitCommonDir(plain)).toBeUndefined();
    });

    it.each([
      ['has no gitdir line', 'not a pointer\n'],
      ['is empty', ''],
      ['names a gitdir that does not exist', `gitdir: ${'/nonexistent/elsewhere'}\n`],
    ])('reads a .git file that %s as not-git, without throwing', (_label, body) => {
      const broken = path.join(root, 'broken');
      mkdirSync(broken);
      writeFileSync(path.join(broken, '.git'), body);

      expect(resolveGitCommonDir(broken)).toBeUndefined();
    });
  });

  describe('deriveWorkspaceId', () => {
    it('gives the repo root, a subdirectory and every linked worktree one id', () => {
      const { checkout, commonDir } = makeRepo('repo');
      const worktreeA = makeWorktree(commonDir, 'repo-ws-a');
      const worktreeB = makeWorktree(commonDir, 'repo-ws-b');

      const expected = { id: `repo-${hash8(commonDir)}`, label: 'repo', source: 'git-common-dir' };
      expect(deriveWorkspaceId(checkout)).toEqual(expected);
      expect(deriveWorkspaceId(path.join(checkout, 'server'))).toEqual(expected);
      expect(deriveWorkspaceId(worktreeA)).toEqual(expected);
      expect(deriveWorkspaceId(path.join(worktreeB, 'server'))).toEqual(expected);
    });

    it('does not collide two repositories whose folders share a name', () => {
      mkdirSync(path.join(root, 'one'));
      mkdirSync(path.join(root, 'two'));
      const first = makeRepoAt(path.join(root, 'one', 'app'));
      const second = makeRepoAt(path.join(root, 'two', 'app'));

      const a = deriveWorkspaceId(first);
      const b = deriveWorkspaceId(second);
      expect(a.label).toBe('app');
      expect(b.label).toBe('app');
      expect(a.id).not.toBe(b.id);
    });

    it('labels a bare repository by its folder name without the .git suffix', () => {
      const bare = path.join(root, 'bare-repo.git');
      mkdirSync(path.join(bare, 'worktrees'), { recursive: true });
      const worktree = makeWorktree(bare, 'bare-ws');

      expect(deriveWorkspaceId(worktree)).toEqual({
        id: `bare-repo-${hash8(bare)}`,
        label: 'bare-repo',
        source: 'git-common-dir',
      });
    });

    it('hashes the real path of a directory outside git, labelled by its name', () => {
      const plain = path.join(root, 'plain-dir');
      mkdirSync(plain);

      expect(deriveWorkspaceId(plain)).toEqual({
        id: `plain-dir-${hash8(plain)}`,
        label: 'plain-dir',
        source: 'path',
      });
    });

    it('gives a symlinked path the same id as its target, in git and out of it', () => {
      const { checkout } = makeRepo('repo');
      const plain = path.join(root, 'plain-dir');
      mkdirSync(plain);
      const repoLink = path.join(root, 'repo-link');
      const plainLink = path.join(root, 'plain-link');
      symlinkSync(checkout, repoLink);
      symlinkSync(plain, plainLink);

      expect(deriveWorkspaceId(repoLink)).toEqual(deriveWorkspaceId(checkout));
      expect(deriveWorkspaceId(plainLink).id).toBe(deriveWorkspaceId(plain).id);
    });

    it('falls back to the directory path for a malformed .git file', () => {
      const broken = path.join(root, 'broken');
      mkdirSync(broken);
      writeFileSync(path.join(broken, '.git'), 'garbage');

      expect(deriveWorkspaceId(broken)).toEqual({
        id: `broken-${hash8(broken)}`,
        label: 'broken',
        source: 'path',
      });
    });

    it('never puts the directory path in the id', () => {
      const plain = path.join(root, 'plain-dir');
      mkdirSync(plain);

      expect(deriveWorkspaceId(plain).id).toMatch(/^plain-dir-[0-9a-f]{8}$/);
    });
  });

  describe('deriveProjectScopeId', () => {
    it('reports the rung that supplied the directory and what the hash came from', () => {
      const { checkout, commonDir } = makeRepo('repo');

      expect(deriveProjectScopeId({ CLAUDE_PROJECT_DIR: checkout }, '/elsewhere')).toEqual({
        value: `repo-${hash8(commonDir)}`,
        source: 'CLAUDE_PROJECT_DIR',
        idSource: 'git-common-dir',
      });
      expect(deriveProjectScopeId({}, path.join(checkout, 'server'))).toEqual({
        value: `repo-${hash8(commonDir)}`,
        source: 'cwd',
        idSource: 'git-common-dir',
      });
    });
  });

  function makeRepoAt(checkout: string): string {
    mkdirSync(path.join(checkout, '.git'), { recursive: true });
    return checkout;
  }
});
