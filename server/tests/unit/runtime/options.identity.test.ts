import { afterEach, describe, expect, test } from '@jest/globals';

import { parseServerCliArgs } from '../../../src/runtime/cli.js';
import { deriveProjectScopeId, resolveRuntimeLaunchOptions } from '../../../src/runtime/options.js';
import { deriveWorkspaceId } from '../../../src/shared/utils/project-scope.js';

describe('runtime identity launch options', () => {
  const originalWorkspaceId = process.env['MCP_WORKSPACE_ID'];
  const originalOrganizationId = process.env['MCP_ORGANIZATION_ID'];
  const originalIdentityMode = process.env['MCP_IDENTITY_MODE'];

  afterEach(() => {
    process.env['MCP_WORKSPACE_ID'] = originalWorkspaceId;
    process.env['MCP_ORGANIZATION_ID'] = originalOrganizationId;
    process.env['MCP_IDENTITY_MODE'] = originalIdentityMode;
  });

  test('parses identity CLI flags', () => {
    const cli = parseServerCliArgs([
      '--client',
      'codex',
      '--workspace-id',
      'workspace-cli',
      '--organization-id',
      'org-cli',
      '--identity-mode',
      'locked',
    ]);

    expect(cli.workspaceId).toBe('workspace-cli');
    expect(cli.organizationId).toBe('org-cli');
    expect(cli.identityMode).toBe('locked');
    expect(cli.client).toBe('codex');
  });

  test('--organization-id becomes the organization launch default and names no workspace', () => {
    const options = resolveRuntimeLaunchOptions(
      parseServerCliArgs(['--transport', 'stdio', '--organization-id', 'org-cli']),
      ['node', 'index.js']
    );

    expect(options.identityDefaults).toEqual({ organizationId: 'org-cli' });
  });

  test('uses CLI identity defaults and does not hydrate from environment variables', () => {
    process.env['MCP_WORKSPACE_ID'] = 'workspace-env';
    process.env['MCP_ORGANIZATION_ID'] = 'org-env';
    process.env['MCP_IDENTITY_MODE'] = 'strict';

    const options = resolveRuntimeLaunchOptions(
      parseServerCliArgs([
        '--transport',
        'stdio',
        '--identity-mode',
        'locked',
        '--client',
        'codex',
      ]),
      ['node', 'index.js']
    );

    expect(options.identityMode).toBe('locked');
    expect(options.identityDefaults).toEqual({
      clientFamily: 'codex',
      clientId: 'codex',
      delegationProfile: 'spawn_agent_v1',
    });
  });

  test('maps --client preset to client launch defaults', () => {
    const options = resolveRuntimeLaunchOptions(
      parseServerCliArgs(['--transport', 'stdio', '--client', 'codex']),
      ['node', 'index.js']
    );

    expect(options.identityDefaults).toEqual({
      clientFamily: 'codex',
      clientId: 'codex',
      delegationProfile: 'spawn_agent_v1',
    });
  });

  test('maps additional client presets to launch defaults', () => {
    const gemini = resolveRuntimeLaunchOptions(
      parseServerCliArgs(['--transport', 'stdio', '--client', 'gemini']),
      ['node', 'index.js']
    );
    expect(gemini.identityDefaults).toEqual({
      clientFamily: 'gemini',
      clientId: 'gemini',
      delegationProfile: 'gemini_subagent_v1',
    });

    const opencode = resolveRuntimeLaunchOptions(
      parseServerCliArgs(['--transport', 'stdio', '--client', 'opencode']),
      ['node', 'index.js']
    );
    expect(opencode.identityDefaults).toEqual({
      clientFamily: 'opencode',
      clientId: 'opencode',
      delegationProfile: 'opencode_agent_v1',
    });

    const cursor = resolveRuntimeLaunchOptions(
      parseServerCliArgs(['--transport', 'stdio', '--client', 'cursor']),
      ['node', 'index.js']
    );
    expect(cursor.identityDefaults).toEqual({
      clientFamily: 'cursor',
      clientId: 'cursor',
      delegationProfile: 'cursor_agent_v1',
    });
  });

  test('ignores invalid --client preset values', () => {
    const options = resolveRuntimeLaunchOptions(
      parseServerCliArgs(['--transport', 'stdio', '--client', 'not-a-client']),
      ['node', 'index.js']
    );

    expect(options.identityDefaults).toBeUndefined();
  });
});

/**
 * Row 4.12: `RuntimeLaunchOptions.transport` exposes the `--transport` value
 * `resolveRuntimeLaunchOptions` already computed locally for its auto-quiet decision, so a
 * downstream reader can use the SAME resolution instead of re-parsing. `parseServerCliArgs` (built
 * on node:util `parseArgs`) accepts both the `--transport=value` and space `--transport value`
 * forms; this pins that `.transport` reflects either form identically, plus the no-flag default.
 */
describe('RuntimeLaunchOptions.transport', () => {
  test('space form --transport streamable-http', () => {
    const options = resolveRuntimeLaunchOptions(
      parseServerCliArgs(['--transport', 'streamable-http']),
      ['node', 'index.js']
    );

    expect(options.transport).toBe('streamable-http');
  });

  // CONTROL — the `=` form resolves to the identical value.
  test('CONTROL — = form --transport=streamable-http', () => {
    const options = resolveRuntimeLaunchOptions(
      parseServerCliArgs(['--transport=streamable-http']),
      ['node', 'index.js']
    );

    expect(options.transport).toBe('streamable-http');
  });

  // CONTROL — no flag at all defaults to stdio, not streamable-http.
  test('CONTROL — no --transport flag defaults to stdio', () => {
    const options = resolveRuntimeLaunchOptions(parseServerCliArgs([]), ['node', 'index.js']);

    expect(options.transport).toBe('stdio');
  });
});

describe('deriveProjectScopeId', () => {
  const idOf = (dir: string): string => deriveWorkspaceId(dir).id;

  test('prefers CLAUDE_PROJECT_DIR over the working directory', () => {
    const derived = deriveProjectScopeId(
      { CLAUDE_PROJECT_DIR: '/home/dev/spicetify-theme' },
      '/home/dev/some-other-place'
    );

    expect(derived).toEqual({
      value: idOf('/home/dev/spicetify-theme'),
      source: 'CLAUDE_PROJECT_DIR',
      idSource: 'path',
    });
    expect(derived?.value).toMatch(/^spicetify-theme-[0-9a-f]{8}$/);
  });

  test('falls back to the working directory when CLAUDE_PROJECT_DIR is absent', () => {
    const derived = deriveProjectScopeId({}, '/home/dev/claude-prompts-mcp');

    expect(derived).toEqual({
      value: idOf('/home/dev/claude-prompts-mcp'),
      source: 'cwd',
      idSource: 'path',
    });
  });

  test('keeps raw paths out of state and logs: the id is a label plus a one-way hash', () => {
    const derived = deriveProjectScopeId({ CLAUDE_PROJECT_DIR: '/a/deeply/nested/project' }, '/x');

    expect(derived?.value).toMatch(/^project-[0-9a-f]{8}$/);
    expect(derived?.value).not.toContain('deeply');
  });

  test('treats trailing separators as equivalent to none', () => {
    const withSlash = deriveProjectScopeId({ CLAUDE_PROJECT_DIR: '/home/dev/theme/' }, '/x');
    const withoutSlash = deriveProjectScopeId({ CLAUDE_PROJECT_DIR: '/home/dev/theme' }, '/x');

    expect(withSlash).toEqual(withoutSlash);
  });

  test('ignores a blank CLAUDE_PROJECT_DIR rather than deriving an empty id', () => {
    const derived = deriveProjectScopeId({ CLAUDE_PROJECT_DIR: '   ' }, '/home/dev/fallback');

    expect(derived).toEqual({
      value: idOf('/home/dev/fallback'),
      source: 'cwd',
      idSource: 'path',
    });
  });

  test('returns undefined when no directory yields a name', () => {
    expect(deriveProjectScopeId({}, '/')).toBeUndefined();
  });

  test('distinguishes two different project directories', () => {
    const a = deriveProjectScopeId({ CLAUDE_PROJECT_DIR: '/home/dev/claude-prompts-mcp' }, '/x');
    const b = deriveProjectScopeId({ CLAUDE_PROJECT_DIR: '/home/dev/spicetify-theme' }, '/x');

    expect(a?.value).not.toBe(b?.value);
  });
});
