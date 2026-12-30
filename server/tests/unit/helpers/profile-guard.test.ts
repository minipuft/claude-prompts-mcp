// @lifecycle test - Every folder variable the product reads is one the profile guard covers
/**
 * `profile-guard.cjs` protects the variables it lists. A variable the server, the CLI or the
 * skills tooling starts reading tomorrow is not on the list, so this scans their sources for
 * variables that name a folder or a file and fails on one the guard does not cover.
 *
 * That the guard FAILS a run over a leaking suite is
 * `tests/integration/scripts/profile-guard.integration.test.ts`.
 */

import { describe, expect, it } from '@jest/globals';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { REDIRECTED, REMOVED } from '../../helpers/profile-guard.cjs';
import { RESOURCE_LOCATION_ENV_KEYS } from '../../helpers/resource-locations.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');

/** `env['X']`, `env.X` or a quoted `'X'`, where the name says it holds a folder or a file. */
const LOCATION_NAME =
  /(?:env\.|['"])((?:[A-Z]+_)+(?:ROOT|PATH|DIR|DATA|WORKSPACE|HOME)|HOME|USERPROFILE)\b/g;

/** Names the scan matches that are no folder of the developer's, each with what it is. */
const NOT_A_PROFILE_LOCATION = new Map<string, string>([
  ['PROMPTS_PATH', 'written by the server itself; `tests/setup.ts` sets it for every test file'],
  ['NODE_PATH', 'passed through to a child process, never resolved'],
  ['JENKINS_HOME', 'passed through to a child process, never resolved'],
]);

function sources(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
    .map((entry) => path.join(entry.parentPath, entry.name));
}

function namesIn(files: string[]): Set<string> {
  const found = new Set<string>();
  for (const file of files) {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      const code = line.trimStart();
      if (code.startsWith('*') || code.startsWith('//') || code.startsWith('/*')) continue;
      if (!code.includes('env') && !/['"][A-Z_]+['"]/.test(code)) continue;
      for (const match of code.matchAll(LOCATION_NAME)) found.add(match[1]!);
    }
  }
  return found;
}

describe('the profile guard covers every folder variable', () => {
  const covered = new Set([...Object.keys(REDIRECTED), ...REMOVED]);

  it('covers every one a test can set through the location helper', () => {
    expect(RESOURCE_LOCATION_ENV_KEYS.filter((name) => !covered.has(name))).toEqual([]);
  });

  it('covers every one the server, the CLI and the skills tooling read', () => {
    const named = namesIn([
      ...sources(path.join(REPO_ROOT, 'server', 'src')),
      ...sources(path.join(REPO_ROOT, 'cli', 'src')),
    ]);
    // Positive control: the scan sees the two the live database was reached through.
    expect([...named]).toEqual(expect.arrayContaining(['MCP_WORKSPACE', 'MCP_RUNTIME_ROOT']));

    const uncovered = [...named].filter(
      (name) => !covered.has(name) && !NOT_A_PROFILE_LOCATION.has(name)
    );
    expect(uncovered.sort()).toEqual([]);
    // An exemption for a name nothing reads any more is a hole waiting for that name to return.
    expect([...NOT_A_PROFILE_LOCATION.keys()].filter((name) => !named.has(name))).toEqual([]);
  });
});
