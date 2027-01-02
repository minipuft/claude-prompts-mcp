// @lifecycle canonical - Sole definition of the per-project scope id derivation
/**
 * Derivation of the per-project scope id used for state isolation in `state.db`, and of the
 * project directory it names.
 *
 * The id is `<label>-<8 hex>`: one repository has one id from any of its subdirectories and any
 * of its linked worktrees, and two projects whose folders share a name do not collide. Inside git
 * the hash is taken over the real path of the git common directory (the one place every worktree of
 * a repository shares), found by walking the filesystem — no child process. Outside git it is taken
 * over the real path of the project directory. The label is the main checkout's folder name.
 *
 * Lives in `shared/` (L0) rather than beside its original caller in `runtime/` because
 * two layers need the same answer and cannot reach each other: `runtime/context.ts`
 * resolves it at startup, and `cli-shared/version-history-scope.ts` must resolve the SAME id
 * or the CLI and the server write `version_history` rows under different tenants and
 * stop seeing each other's history. `cli-shared` cannot import `runtime` — `modules/`
 * already imports `cli-shared`, so that edge would close a cycle `no-circular` blocks.
 */

import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import * as path from 'node:path';

/** Where a derived project directory came from. Reported at startup for diagnosis. */
export type ProjectScopeSource = 'CLAUDE_PROJECT_DIR' | 'cwd';

/** What the workspace id was hashed from. */
type WorkspaceIdSource = 'git-common-dir' | 'path';

export interface ProjectDirDerivation {
  value: string;
  source: ProjectScopeSource;
}

export interface ProjectScopeDerivation extends ProjectDirDerivation {
  /** Whether the id was hashed from the git common directory or from the directory's own path. */
  idSource: WorkspaceIdSource;
}

export interface WorkspaceIdDerivation {
  id: string;
  label: string;
  source: WorkspaceIdSource;
}

function normalizeString(value?: string): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Reduce a directory to its folder name for the id's label.
 *
 * Name rather than full path: the id is written to `kv_state.workspace_id` and appears in startup
 * logs, and a raw home-directory path there leaks more than it identifies — the hash that follows
 * the label is one-way, so the id keeps that property. Trailing separators are stripped first so
 * `/a/b/` and `/a/b` agree. Returns undefined for a path with no name (e.g. a filesystem root).
 */
function toScopeBasename(directory: string): string | undefined {
  const withoutTrailingSeparators = directory.replace(/[/\\]+$/, '');
  return normalizeString(path.basename(withoutTrailingSeparators));
}

function realpathOrResolve(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

function isDirectory(target: string): boolean {
  try {
    return statSync(target).isDirectory();
  } catch {
    return false;
  }
}

function readTrimmedFile(target: string): string | undefined {
  try {
    return normalizeString(readFileSync(target, 'utf8'));
  } catch {
    return undefined;
  }
}

/** Common directory a `.git` FILE points at: its `gitdir:`, or that gitdir's `commondir`. */
function commonDirFromGitFile(gitFile: string): string | undefined {
  const content = readTrimmedFile(gitFile);
  const match = content === undefined ? null : /^gitdir:\s*(.+)$/m.exec(content);
  if (match?.[1] == null) {
    return undefined;
  }
  const gitDir = path.resolve(path.dirname(gitFile), match[1].trim());
  const commonDir = readTrimmedFile(path.join(gitDir, 'commondir'));
  const resolved = commonDir === undefined ? gitDir : path.resolve(gitDir, commonDir);
  return isDirectory(resolved) ? realpathSync(resolved) : undefined;
}

/** Common directory for the `.git` entry in `dir`, `null` when there is none to inspect. */
function commonDirAt(dir: string): string | undefined | null {
  const entry = path.join(dir, '.git');
  let stats;
  try {
    stats = statSync(entry);
  } catch {
    return null;
  }
  if (stats.isDirectory()) {
    return realpathSync(entry);
  }
  return stats.isFile() ? commonDirFromGitFile(entry) : undefined;
}

/**
 * Find the git common directory above `start` by walking the filesystem; no child process.
 *
 * At the first `.git` found: a directory is the common directory; a file is a linked worktree or
 * submodule pointer whose `gitdir:` names the git directory, and that directory's `commondir`
 * (when present) names the shared one. A malformed or dangling pointer reads as "not git" —
 * undefined — rather than throwing, so the caller falls back to the directory's own path.
 *
 * @returns The real path of the common directory, or undefined outside git.
 */
export function resolveGitCommonDir(start: string): string | undefined {
  let dir = realpathOrResolve(start);
  for (;;) {
    try {
      const found = commonDirAt(dir);
      if (found !== null) {
        return found;
      }
    } catch {
      return undefined;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return undefined;
    }
    dir = parent;
  }
}

/** Folder name of the main checkout a common directory belongs to (bare: the repo's own name). */
function labelFromCommonDir(commonDir: string): string {
  const name = path.basename(commonDir);
  const raw = name === '.git' ? path.basename(path.dirname(commonDir)) : name.replace(/\.git$/, '');
  return normalizeString(raw) ?? 'workspace';
}

function hash8(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 8);
}

/**
 * Derive the workspace id for a directory: `<label>-<8 hex>`.
 *
 * Inside git the hash covers the real path of the git common directory, so every subdirectory and
 * linked worktree of one repository agrees. Outside git it covers the directory's real path, so a
 * symlinked path and its target agree.
 */
export function deriveWorkspaceId(dir: string): WorkspaceIdDerivation {
  const commonDir = resolveGitCommonDir(dir);
  if (commonDir !== undefined) {
    const label = labelFromCommonDir(commonDir);
    return { id: `${label}-${hash8(commonDir)}`, label, source: 'git-common-dir' };
  }
  const real = realpathOrResolve(dir);
  const label = toScopeBasename(real) ?? 'workspace';
  return { id: `${label}-${hash8(real)}`, label, source: 'path' };
}

/**
 * Derive a per-project scope id from the launch environment.
 *
 * This is only the FALLBACK rung of the precedence chain. An explicit `--workspace-id`
 * or `identity.launchDefaults.workspaceId` outranks it, and applying that precedence is
 * the caller's job — deliberately not done here, because `resolveRuntimeLaunchOptions`
 * must not hydrate identity from the environment (see options.identity.test.ts).
 *
 * @param env - Process environment; injectable for testing.
 * @param cwd - Working directory; injectable for testing.
 * @returns The id (`value`), which rung supplied the directory (`source`) and whether git or the
 *   path produced the hash (`idSource`); undefined if neither rung yields a directory name.
 */
export function deriveProjectScopeId(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd()
): ProjectScopeDerivation | undefined {
  const projectDir = deriveProjectDir(env, cwd);
  if (projectDir == null) {
    return undefined;
  }
  if (toScopeBasename(projectDir.value) == null) {
    // A filesystem root names nothing; the working directory is the remaining rung.
    return projectDir.source === 'CLAUDE_PROJECT_DIR' ? deriveProjectScopeId({}, cwd) : undefined;
  }
  const workspace = deriveWorkspaceId(projectDir.value);
  return { value: workspace.id, source: projectDir.source, idSource: workspace.source };
}

/**
 * Derive the project directory from the launch environment: the FULL path where
 * {@link deriveProjectScopeId} hashes into the id, from the same two rungs in the same order.
 *
 * `CLAUDE_PROJECT_DIR` (trimmed, non-empty) else the working directory. Kept beside the scope id
 * so the two cannot disagree about which directory "the project" is.
 *
 * @param env - Process environment; injectable for testing.
 * @param cwd - Working directory; injectable for testing.
 * @returns The path and which source produced it, or undefined if neither yields one.
 */
export function deriveProjectDir(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd()
): ProjectDirDerivation | undefined {
  const projectDir = normalizeString(env['CLAUDE_PROJECT_DIR']);
  if (projectDir != null) {
    return { value: projectDir, source: 'CLAUDE_PROJECT_DIR' };
  }

  const workingDir = normalizeString(cwd);
  if (workingDir != null) {
    return { value: workingDir, source: 'cwd' };
  }

  return undefined;
}
