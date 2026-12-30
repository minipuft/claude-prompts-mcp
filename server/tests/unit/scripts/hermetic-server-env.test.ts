/**
 * `buildServerEnv` refuses to build an environment without an isolated HOME.
 *
 * This is the load-bearing half of the HOME contract. `validate:hermetic-child-env` enforces the
 * same rule statically over every call site, but a static check reads spellings — this reads the
 * property, and it is what a spawn site written in a spelling the checker does not recognise
 * still hits.
 *
 * WHY IT MATTERS, measured 2026-09-15 against a temp home: one ordinary
 * `system_control skills_sync export` (`client: claude-code, scope: user`, no preview, refused by
 * nothing) wrote **224 files** into `$HOME/.claude/skills`. Every spawn site in this repository
 * inherited the developer's real `HOME` before this contract existed, so nothing but the absence
 * of such a scenario in the suite stood between a green run and a real `~/.claude/skills`
 * overwrite.
 *
 * WHY HOME CANNOT SIMPLY JOIN THE SCRUB LIST — the case the first three tests below pin: an unset
 * `HOME` does not isolate a child, it only changes which wrong directory it resolves.
 * `os.homedir()` falls back to the passwd entry, and skills-sync's own tilde expansion
 * (`process.env['HOME'] ?? ''`) falls back to the child's cwd.
 */

import { describe, expect, it } from '@jest/globals';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { buildServerEnv, createHermeticRoots } from '../../../scripts/lib/hermetic-server-env.js';

describe('buildServerEnv requires an isolated HOME', () => {
  it('refuses a call that states no HOME at all', () => {
    expect(() => buildServerEnv({ PORT: '1' })).toThrow(/requires an isolated HOME/);
  });

  it('refuses an empty HOME', () => {
    expect(() => buildServerEnv({ HOME: '' })).toThrow(/requires an isolated HOME/);
  });

  it('refuses a relative HOME, which would resolve against the child cwd', () => {
    expect(() => buildServerEnv({ HOME: './scratch-home' })).toThrow(/must be an absolute path/);
  });

  /**
   * The obvious way to satisfy a presence check is to hand back the very value the contract
   * exists to keep out. A token check passes this; a property check does not.
   */
  it("refuses the caller's own HOME", () => {
    expect(() => buildServerEnv({ HOME: os.homedir() })).toThrow(/reaches this process's own home/);
  });

  it('refuses an ANCESTOR of the caller’s home, which is one directory away from it', () => {
    expect(() => buildServerEnv({ HOME: path.dirname(os.homedir()) })).toThrow(
      /reaches this process's own home/
    );
  });

  // Jest moves `HOME` for every test file, so `os.homedir()` no longer names the real home here.
  it('refuses the account’s home even when HOME has been moved away from it', () => {
    expect(os.userInfo().homedir).not.toBe(os.homedir());
    expect(() => buildServerEnv({ HOME: os.userInfo().homedir })).toThrow(
      /reaches this process's own home/
    );
  });

  /**
   * The negative control. Without it, every assertion above is satisfied by a builder that
   * refuses everything, which would be a gate that blocks rather than a gate that discriminates.
   */
  it('accepts a createHermeticRoots pair, and carries both halves through', () => {
    const roots = createHermeticRoots('hermetic-server-env-unit');
    try {
      const env = buildServerEnv({ ...roots.env, PORT: '1' });
      expect(env['HOME']).toBe(roots.home);
      expect(env['MCP_RUNTIME_ROOT']).toBe(roots.runtimeRoot);
      expect(env['PORT']).toBe('1');
    } finally {
      roots.cleanup();
    }
  });

  it('still scrubs the jest markers and the ambient MCP_* overrides', () => {
    const roots = createHermeticRoots('hermetic-server-env-scrub');
    try {
      // Jest sets both of these in this very process, which is what makes the assertion real
      // rather than a fixture: `NODE_ENV=test` is exactly what stops a child running `main()`.
      expect(process.env['NODE_ENV']).toBeDefined();
      const env = buildServerEnv({ ...roots.env });
      expect(env['NODE_ENV']).toBeUndefined();
      expect(env['JEST_WORKER_ID']).toBeUndefined();
      expect(env['MCP_RESOURCES_PATH']).toBeUndefined();
      expect(env['MCP_WORKSPACE']).toBeUndefined();
      expect(env['MCP_CONFIG_PATH']).toBeUndefined();
      // Both are set in this process, to the test file's stand-in profile.
      for (const name of ['CLAUDE_PLUGIN_DATA', 'CLAUDE_PROJECT_DIR'] as const) {
        expect(process.env[name]).toBeDefined();
        expect(env[name]).toBeUndefined();
      }
    } finally {
      roots.cleanup();
    }
  });
});

describe('createHermeticRoots', () => {
  it('creates both directories and removes them together', () => {
    const roots = createHermeticRoots('hermetic-roots-lifecycle');

    expect(existsSync(roots.home)).toBe(true);
    expect(existsSync(roots.runtimeRoot)).toBe(true);
    expect(roots.home.startsWith(roots.root)).toBe(true);
    expect(roots.runtimeRoot.startsWith(roots.root)).toBe(true);

    roots.cleanup();
    expect(existsSync(roots.root)).toBe(false);
    // Idempotent: a caller that cleans up twice (a `finally` plus a teardown) must not throw.
    expect(() => roots.cleanup()).not.toThrow();
  });

  it('hands back both roots as ONE override object', () => {
    const roots = createHermeticRoots('hermetic-roots-pair');
    try {
      // The pair is the point: a caller cannot spread `roots.env` and receive only `HOME`, which
      // is how the `MCP_RUNTIME_ROOT` half stopped being adopted at half the spawn sites.
      expect(Object.keys(roots.env).sort()).toEqual(['HOME', 'MCP_RUNTIME_ROOT']);
    } finally {
      roots.cleanup();
    }
  });
});

/**
 * Removing the roots of a server that is still running races its log flush, so the same teardown
 * passed on some runs and threw `ENOTEMPTY` on others (release PR #232, E2E on Node 22). The order
 * is enforced at `cleanup()`, which reads `/proc` and therefore only exists on Linux.
 */
const describeOnLinux = existsSync('/proc/self/environ') ? describe : describe.skip;

describeOnLinux('createHermeticRoots cleanup kills and reports a server that still runs', () => {
  const startChild = async (roots: ReturnType<typeof createHermeticRoots>) => {
    const child = spawn(
      process.execPath,
      ['-e', "console.log('up'); setInterval(() => {}, 1000);"],
      {
        env: buildServerEnv({ ...roots.env }),
        stdio: ['ignore', 'pipe', 'ignore'],
      }
    );
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.stdout.once('data', () => resolve());
    });
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    return { child, exited };
  };

  it('kills the child, removes the roots, then throws naming the pid', async () => {
    const roots = createHermeticRoots('hermetic-roots-live-child');
    const { child, exited } = await startChild(roots);
    const pid = child.pid;

    // The probe fires: the order the e2e teardown lists once had (remove, then stop).
    expect(() => roots.cleanup()).toThrow(new RegExp(`process ${pid} was still running`));

    // The throw must not leave a server or a directory behind: the reversed teardown list the
    // caller walks is aborted by it, so nothing after this call would stop the child.
    await exited;
    expect(child.signalCode).toBe('SIGKILL');
    expect(existsSync(`/proc/${pid}`)).toBe(false);
    expect(existsSync(roots.root)).toBe(false);
  });

  it('passes once the server has been stopped first', async () => {
    const roots = createHermeticRoots('hermetic-roots-stopped-child');
    const { child, exited } = await startChild(roots);
    child.kill();
    await exited;

    // Negative control: the same call passes once the server is stopped, so the refusal is about
    // the live process and not about every call.
    expect(() => roots.cleanup()).not.toThrow();
    expect(existsSync(roots.root)).toBe(false);
  });

  it('is not tripped by a child that runs against different roots', async () => {
    const mine = createHermeticRoots('hermetic-roots-mine');
    const theirs = createHermeticRoots('hermetic-roots-theirs');
    const { child, exited } = await startChild(theirs);
    try {
      expect(() => mine.cleanup()).not.toThrow();
    } finally {
      child.kill();
      await exited;
      theirs.cleanup();
    }
  });
});
