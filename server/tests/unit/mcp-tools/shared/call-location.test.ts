/**
 * The caller-side location step, run against real temporary folders: the views it builds, the
 * probes it is allowed to make, and the one message a copy from another location is refused with.
 */

import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import {
  describeUnnamedFork,
  resolveCallLocation,
  type CallLocation,
  type CallLocationInput,
} from '../../../../src/mcp/tools/shared/call-location.js';

type Resolved = Extract<CallLocation, { ok: true }>;

let base: string;

beforeEach(() => {
  base = mkdtempSync(path.join(tmpdir(), 'call-location-'));
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

/** Make a folder, optionally holding `<id>.yaml`. */
function folder(name: string, holdsId?: string): string {
  const dir = path.join(base, name);
  mkdirSync(dir, { recursive: true });
  if (holdsId !== undefined) writeFileSync(path.join(dir, `${holdsId}.yaml`), 'id: x\n');
  return dir;
}

const fileHolds = (root: string, id: string): boolean => existsSync(path.join(root, `${id}.yaml`));

function input(overrides: Partial<CallLocationInput> & Pick<CallLocationInput, 'listing'>) {
  return {
    defaultRoot: path.join(base, 'unused-default'),
    id: 'alpha',
    requested: undefined,
    holds: fileHolds,
    ...overrides,
  } satisfies CallLocationInput;
}

function resolved(result: CallLocation): Resolved {
  if (!result.ok) throw new Error(`expected a location, got a refusal: ${result.refusal}`);
  return result;
}

describe('resolveCallLocation views', () => {
  test('one view per listing entry in listing order, with defaultWrite, exists and holdsResource', () => {
    const project = folder('project', 'alpha');
    const missingProfile = path.join(base, 'profile-not-made');
    const bundled = folder('bundled', 'alpha');
    const listing = {
      locations: [
        { path: project, kind: 'project' as const, source: 'project folder' },
        { path: missingProfile, kind: 'profile' as const, source: 'profile folder' },
        { path: bundled, kind: 'bundled' as const, source: 'package folder' },
      ],
      writeRoot: missingProfile,
    };

    const result = resolved(resolveCallLocation(input({ listing })));

    expect(result.locations.map((view) => view.path)).toEqual([project, missingProfile, bundled]);
    expect(result.locations.map((view) => view.defaultWrite)).toEqual([false, true, false]);
    expect(result.locations.map((view) => view.exists)).toEqual([true, false, true]);
    expect(result.locations.map((view) => view.holdsResource)).toEqual([true, false, true]);
    expect(result.root).toBe(missingProfile);
    expect(result.kind).toBe('profile');
    expect(result.named).toBe(false);
  });

  test('the write root matches an entry by resolved path, not by spelling', () => {
    const project = folder('project');
    const listing = {
      locations: [{ path: project, kind: 'project' as const, source: 'project folder' }],
      writeRoot: `${project}${path.sep}.${path.sep}`,
    };

    const result = resolved(resolveCallLocation(input({ listing })));

    expect(result.locations[0]?.defaultWrite).toBe(true);
  });

  test('holds is never called on a folder that does not exist', () => {
    const present = folder('present');
    const absent = path.join(base, 'absent');
    const holds = jest.fn<CallLocationInput['holds']>().mockReturnValue(false);
    const listing = {
      locations: [
        { path: absent, kind: 'project' as const, source: 'project folder' },
        { path: present, kind: 'profile' as const, source: 'profile folder' },
      ],
      writeRoot: present,
    };

    resolveCallLocation(input({ listing, holds }));

    expect(holds).toHaveBeenCalledTimes(1);
    expect(holds).toHaveBeenCalledWith(present, 'alpha');
  });

  test('an undefined listing is the single default write folder and a successful choice', () => {
    const defaultRoot = folder('default', 'alpha');

    const result = resolved(resolveCallLocation(input({ listing: undefined, defaultRoot })));

    expect(result.locations).toEqual([
      {
        path: defaultRoot,
        kind: 'profile',
        source: 'default write folder',
        defaultWrite: true,
        exists: true,
        holdsResource: true,
      },
    ]);
    expect(result.root).toBe(defaultRoot);
    expect(result.named).toBe(false);
    expect(result.forecast.editsInPlace).toBe(true);
  });

  test('a write root absent from the listing throws, naming the write root and the listed paths', () => {
    const listed = folder('listed');
    const stray = path.join(base, 'stray');
    const listing = {
      locations: [{ path: listed, kind: 'project' as const, source: 'project folder' }],
      writeRoot: stray,
    };

    expect(() => resolveCallLocation(input({ listing }))).toThrow(
      new RegExp(`${stray}.*${listed}`)
    );
  });
});

describe('resolveCallLocation choice', () => {
  test('a refusal from chooseWriteLocation passes through unchanged', () => {
    const project = folder('project');
    const listing = {
      locations: [{ path: project, kind: 'project' as const, source: 'project folder' }],
      writeRoot: project,
    };

    const result = resolveCallLocation(input({ listing, requested: 'nowhere' }));

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.refusal).toContain('Cannot write to location "nowhere"');
      expect(result.refusal).toContain(project);
    }
  });

  test('a project location that does not exist yet is choosable by name and forecasts createsLocation', () => {
    const profile = folder('profile');
    const project = path.join(base, 'project-not-made');
    const listing = {
      locations: [
        { path: project, kind: 'project' as const, source: 'project folder' },
        { path: profile, kind: 'profile' as const, source: 'profile folder' },
      ],
      writeRoot: profile,
    };

    const result = resolved(resolveCallLocation(input({ listing, requested: 'project' })));

    expect(result.root).toBe(project);
    expect(result.kind).toBe('project');
    expect(result.named).toBe(true);
    expect(result.forecast.createsLocation).toBe(true);
  });
});

describe('describeUnnamedFork', () => {
  /** A project tree: the project folder exists and is the default, the id lives only in the bundle. */
  function forkFromProject(requested?: string): {
    result: Resolved;
    project: string;
    bundled: string;
  } {
    const project = folder('project');
    const profile = folder('profile');
    const bundled = folder('bundled', 'alpha');
    const listing = {
      locations: [
        { path: project, kind: 'project' as const, source: 'project folder' },
        { path: profile, kind: 'profile' as const, source: 'profile folder' },
        { path: bundled, kind: 'bundled' as const, source: 'package folder' },
      ],
      writeRoot: project,
    };
    return {
      result: resolved(resolveCallLocation(input({ listing, requested }))),
      project,
      bundled,
    };
  }

  test('an unnamed write that would copy refuses with the forecast, both paths and the choices', () => {
    const { result, project, bundled } = forkFromProject();

    const message = describeUnnamedFork(result, 'alpha');

    expect(message).not.toBeNull();
    expect(message).toContain(`"alpha" is copied from ${bundled} into ${project}.`);
    expect(message).toContain('Nothing was written.');
    expect(message).toContain('must name one');
    expect(message).toContain('- project (' + project + ') (default): does not hold "alpha"');
    expect(message).toContain('- profile (');
    expect(message).toContain('on purpose');
    expect(message).toContain('change or create the copy there');
    expect(message).not.toContain('- bundled');
  });

  test('a listed entry is offered by its absolute path', () => {
    const listed = folder('listed', 'alpha');
    const project = folder('project');
    const listing = {
      locations: [
        { path: project, kind: 'project' as const, source: 'project folder' },
        { path: listed, kind: 'listed' as const, source: 'paths.resources[0]' },
      ],
      writeRoot: project,
    };

    const message = describeUnnamedFork(resolved(resolveCallLocation(input({ listing }))), 'alpha');

    expect(message).toContain(`- ${listed}: already holds "alpha"`);
  });

  test('the bundle is listed when it is the default write folder', () => {
    const bundled = folder('bundled');
    const listed = folder('listed', 'alpha');
    const listing = {
      locations: [
        { path: listed, kind: 'listed' as const, source: 'paths.resources[0]' },
        { path: bundled, kind: 'bundled' as const, source: 'package folder' },
      ],
      writeRoot: bundled,
    };

    const message = describeUnnamedFork(resolved(resolveCallLocation(input({ listing }))), 'alpha');

    expect(message).toContain(`- bundled (${bundled}) (default): does not hold "alpha"`);
  });

  test('returns null when the call named a location', () => {
    const { result } = forkFromProject('project');

    expect(result.named).toBe(true);
    expect(result.forecast.forksFrom).not.toBeNull();
    expect(describeUnnamedFork(result, 'alpha')).toBeNull();
  });

  test('returns null when nothing forks', () => {
    const project = folder('project', 'alpha');
    const listing = {
      locations: [{ path: project, kind: 'project' as const, source: 'project folder' }],
      writeRoot: project,
    };

    const result = resolved(resolveCallLocation(input({ listing })));

    expect(result.forecast.forksFrom).toBeNull();
    expect(describeUnnamedFork(result, 'alpha')).toBeNull();
  });
});
