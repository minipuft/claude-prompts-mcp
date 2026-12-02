// @lifecycle test - Unit test for the write-location choice and its forecast of what gets served
/**
 * Which folder a resource write lands in, and what that write does to what is served.
 *
 * The subject is pure: every case hands it a small location list, highest precedence first, built
 * by {@link view}. Refusals are checked for the three things the caller needs from them — what was
 * asked, why not, and what may be named instead — and every refusal case sits beside an acceptance
 * case for the same word or path, so a chooser that refused everything would fail half the file.
 *
 * Classification: Unit. No filesystem: the views carry `exists` / `holdsResource` as given.
 */

import { describe, expect, it } from '@jest/globals';

import {
  chooseWriteLocation,
  describeForecast,
  forecastWrite,
} from '../../../src/shared/utils/resource-write-location.js';

import type {
  ResourceLocationKind,
  ResourceLocationView,
  WriteForecast,
} from '../../../src/shared/utils/resource-write-location.js';

const PROJECT = '/work/app/.claude-prompts/resources/prompts';
const PROFILE = '/home/me/.cpm/default/resources/prompts';
const LISTED_ENTRY = '/shared/team-resources';
const LISTED = `${LISTED_ENTRY}/prompts`;
const BUNDLED = '/opt/cpm/resources/prompts';

/** One view; folders exist, hold nothing and are not the default unless the case says so. */
function view(
  kind: ResourceLocationKind,
  folder: string,
  overrides: Partial<ResourceLocationView> = {}
): ResourceLocationView {
  return {
    path: folder,
    kind,
    source: `${kind} source`,
    defaultWrite: false,
    exists: true,
    holdsResource: false,
    ...overrides,
  };
}

/** The four kinds in the order `getResourceLocations` reports them, the project as default. */
function standardList(
  holders: readonly string[] = [],
  overrides: Partial<Record<string, Partial<ResourceLocationView>>> = {}
): ResourceLocationView[] {
  const build = (kind: ResourceLocationKind, folder: string, isDefault = false) =>
    view(kind, folder, {
      defaultWrite: isDefault,
      holdsResource: holders.includes(folder),
      ...overrides[folder],
    });
  return [
    build('project', PROJECT, true),
    build('profile', PROFILE),
    build('listed', LISTED),
    build('bundled', BUNDLED),
  ];
}

function refusalOf(locations: readonly ResourceLocationView[], requested: string): string {
  const choice = chooseWriteLocation(locations, requested);
  if (choice.ok) throw new Error(`expected "${requested}" to be refused, got ${choice.root}`);
  return choice.refusal;
}

describe('chooseWriteLocation — accepted requests', () => {
  it('writes to the default location when the call names none', () => {
    expect(chooseWriteLocation(standardList(), undefined)).toEqual({
      ok: true,
      root: PROJECT,
      kind: 'project',
      named: false,
    });
  });

  it('writes to the project folder when the call names project', () => {
    expect(chooseWriteLocation(standardList(), 'project')).toEqual({
      ok: true,
      root: PROJECT,
      kind: 'project',
      named: true,
    });
  });

  it('writes to the profile folder when the call names profile', () => {
    expect(chooseWriteLocation(standardList(), 'profile')).toEqual({
      ok: true,
      root: PROFILE,
      kind: 'profile',
      named: true,
    });
  });

  it('accepts the absolute path of a listed <entry>/<type> folder', () => {
    expect(chooseWriteLocation(standardList(), LISTED)).toEqual({
      ok: true,
      root: LISTED,
      kind: 'listed',
      named: true,
    });
  });

  it('accepts the absolute path of the paths.resources <entry> itself', () => {
    expect(chooseWriteLocation(standardList(), LISTED_ENTRY)).toEqual({
      ok: true,
      root: LISTED,
      kind: 'listed',
      named: true,
    });
    expect(chooseWriteLocation(standardList(), `${LISTED_ENTRY}/`)).toMatchObject({
      ok: true,
      root: LISTED,
    });
  });

  it('accepts bundled when the bundle IS the default (package as its own workspace)', () => {
    const locations = [view('bundled', BUNDLED, { defaultWrite: true })];
    expect(chooseWriteLocation(locations, undefined)).toEqual({
      ok: true,
      root: BUNDLED,
      kind: 'bundled',
      named: false,
    });
    expect(chooseWriteLocation(locations, 'bundled')).toEqual({
      ok: true,
      root: BUNDLED,
      kind: 'bundled',
      named: true,
    });
  });
});

describe('chooseWriteLocation — refused requests', () => {
  it('refuses bundled when the bundle is not the default', () => {
    const refusal = refusalOf(standardList(), 'bundled');
    expect(refusal).toContain('"bundled"');
    expect(refusal).toContain('replaced when the package is upgraded');
    expect(refusal).toContain('name another location');
  });

  it('refuses the bundle by absolute path when it is not the default', () => {
    expect(refusalOf(standardList(), BUNDLED)).toContain('replaced when the package is upgraded');
  });

  it('refuses listed, because several folders can be listed', () => {
    const refusal = refusalOf(standardList(), 'listed');
    expect(refusal).toContain('"listed"');
    expect(refusal).toContain('absolute path');
  });

  it('refuses an absolute path that is not in the list', () => {
    const refusal = refusalOf(standardList(), '/elsewhere/prompts');
    expect(refusal).toContain('"/elsewhere/prompts"');
    expect(refusal).toContain('not one of the locations');
  });

  it('refuses a relative path, even one that ends like a listed folder', () => {
    const refusal = refusalOf(standardList(), 'team-resources/prompts');
    expect(refusal).toContain('"team-resources/prompts"');
    expect(refusal).toContain('neither');
  });

  it('refuses an unknown word', () => {
    expect(refusalOf(standardList(), 'workspace')).toContain('"workspace"');
  });

  it('refuses a kind the list does not carry', () => {
    const locations = [view('profile', PROFILE, { defaultWrite: true }), view('bundled', BUNDLED)];
    const refusal = refusalOf(locations, 'project');
    expect(refusal).toContain('"project"');
    expect(refusal).toContain('no project location');
  });

  it('lists every writable location as `kind — path`, marks the default, and leaves the bundle out', () => {
    const refusal = refusalOf(standardList(), 'listed');
    expect(refusal).toContain(`project — ${PROJECT} (default)`);
    expect(refusal).toContain(`profile — ${PROFILE}`);
    expect(refusal).toContain(`listed — ${LISTED}`);
    expect(refusal).not.toContain(`profile — ${PROFILE} (default)`);
    expect(refusal).not.toContain(`bundled — ${BUNDLED}`);
  });

  it('lists the bundle as a valid value when it is the default', () => {
    const locations = [view('bundled', BUNDLED, { defaultWrite: true })];
    expect(refusalOf(locations, 'project')).toContain(`bundled — ${BUNDLED} (default)`);
  });
});

describe('chooseWriteLocation — the one-default precondition', () => {
  it('throws when no view is the default', () => {
    const locations = standardList([], { [PROJECT]: { defaultWrite: false } });
    expect(() => chooseWriteLocation(locations, undefined)).toThrow('exactly one default');
    expect(() => chooseWriteLocation(locations, 'profile')).toThrow('exactly one default');
  });

  it('throws when two views are the default', () => {
    const locations = standardList([], { [PROFILE]: { defaultWrite: true } });
    expect(() => chooseWriteLocation(locations, undefined)).toThrow('marks 2');
  });
});

describe('forecastWrite', () => {
  it('edits in place when the target holds the id', () => {
    expect(forecastWrite(standardList([PROJECT]), PROJECT)).toEqual({
      root: PROJECT,
      kind: 'project',
      editsInPlace: true,
      forksFrom: null,
      outranks: [],
      outrankedBy: null,
      createsLocation: false,
    });
  });

  it('is a plain create when no location holds the id', () => {
    expect(forecastWrite(standardList(), PROJECT)).toMatchObject({
      editsInPlace: false,
      forksFrom: null,
      outranks: [],
      outrankedBy: null,
    });
  });

  it('forks from a lower location, which the target then outranks', () => {
    expect(forecastWrite(standardList([BUNDLED]), PROJECT)).toMatchObject({
      editsInPlace: false,
      forksFrom: BUNDLED,
      outranks: [BUNDLED],
      outrankedBy: null,
    });
  });

  it('is outranked when a higher location holds the id, and forks from it when the target lacks it', () => {
    expect(forecastWrite(standardList([PROJECT]), LISTED)).toMatchObject({
      editsInPlace: false,
      forksFrom: PROJECT,
      outranks: [],
      outrankedBy: PROJECT,
    });
  });

  it('names the HIGHEST higher holder as outrankedBy, the copy that is served, not the nearest', () => {
    const forecast = forecastWrite(standardList([PROJECT, PROFILE]), LISTED);
    expect(forecast.outrankedBy).toBe(PROJECT);
    expect(forecast.outrankedBy).not.toBe(PROFILE);
    expect(forecast.forksFrom).toBe(PROJECT);
  });

  it('is outranked while editing in place when a higher location also holds the id', () => {
    expect(forecastWrite(standardList([PROFILE, LISTED]), LISTED)).toMatchObject({
      editsInPlace: true,
      forksFrom: null,
      outrankedBy: PROFILE,
    });
  });

  it('lists every lower holder in outranks, in precedence order, and no higher one', () => {
    expect(forecastWrite(standardList([PROJECT, LISTED, BUNDLED]), PROFILE).outranks).toEqual([
      LISTED,
      BUNDLED,
    ]);
  });

  it('creates the location when the target folder does not exist', () => {
    const locations = standardList([], { [PROJECT]: { exists: false } });
    expect(forecastWrite(locations, PROJECT).createsLocation).toBe(true);
    expect(forecastWrite(locations, PROFILE).createsLocation).toBe(false);
  });

  it('throws on a root that is not in the list', () => {
    expect(() => forecastWrite(standardList(), '/elsewhere/prompts')).toThrow(
      'not one of the locations'
    );
  });
});

describe('describeForecast', () => {
  const forecast = (overrides: Partial<WriteForecast>): WriteForecast => ({
    root: PROJECT,
    kind: 'project',
    editsInPlace: false,
    forksFrom: null,
    outranks: [],
    outrankedBy: null,
    createsLocation: false,
    ...overrides,
  });

  it('says an in-place edit, naming the folder', () => {
    const text = describeForecast(forecast({ editsInPlace: true }), 'review');
    expect(text).toBe(`"review" is edited in place at ${PROJECT}.`);
  });

  it('says a plain create, naming the folder', () => {
    expect(describeForecast(forecast({}), 'review')).toBe(`"review" is created at ${PROJECT}.`);
  });

  it('says a copy from the serving location and that the new copy is served from then on', () => {
    const text = describeForecast(forecast({ forksFrom: BUNDLED, outranks: [BUNDLED] }), 'review');
    expect(text).toContain(`copied from ${BUNDLED} into ${PROJECT}`);
    expect(text).toContain('served from then on');
  });

  it('uses the re-created verb when asked', () => {
    const text = describeForecast(forecast({ forksFrom: BUNDLED }), 'review', {
      copyVerb: 're-created',
    });
    expect(text).toContain(`re-created from ${BUNDLED} into ${PROJECT}`);
    expect(text).not.toContain('copied');
  });

  it('says the write lands but a higher copy keeps this one from being served', () => {
    const text = describeForecast(
      forecast({ root: LISTED, kind: 'listed', forksFrom: PROJECT, outrankedBy: PROJECT }),
      'review'
    );
    expect(text).toContain(`copied from ${PROJECT} into ${LISTED}`);
    expect(text).toContain('The write lands');
    expect(text).toContain(`this project keeps serving the copy at ${PROJECT}`);
    expect(text).toContain(`which ranks above ${LISTED}`);
    expect(text).not.toContain('served from then on');
  });

  it('says an in-place edit that a higher copy outranks', () => {
    const text = describeForecast(
      forecast({ root: LISTED, kind: 'listed', editsInPlace: true, outrankedBy: PROFILE }),
      'review'
    );
    expect(text).toContain(`edited in place at ${LISTED}`);
    expect(text).toContain(`keeps serving the copy at ${PROFILE}, which ranks above ${LISTED}`);
  });

  it('says a created project folder becomes where a write naming no location lands', () => {
    const text = describeForecast(forecast({ createsLocation: true }), 'review');
    expect(text).toContain(`created at ${PROJECT}`);
    expect(text).toContain(`the folder ${PROJECT} does not exist yet and is created`);
    expect(text).toContain(
      'from then on a write from this project that names no location lands in the project folder'
    );
  });

  it('says only that a created non-project folder is created', () => {
    const text = describeForecast(
      forecast({ root: PROFILE, kind: 'profile', createsLocation: true }),
      'review'
    );
    expect(text).toContain(`created at ${PROFILE}`);
    expect(text).toContain(`the folder ${PROFILE} does not exist yet and is created`);
    expect(text).not.toContain('names no location');
    expect(text).not.toContain('from then on');
  });
});

describe('describeForecast — a create', () => {
  const forecast = (overrides: Partial<WriteForecast>): WriteForecast => ({
    root: PROJECT,
    kind: 'project',
    editsInPlace: false,
    forksFrom: null,
    outranks: [],
    outrankedBy: null,
    createsLocation: false,
    ...overrides,
  });
  const create = { action: 'create' } as const;

  it('says created at the folder when nothing else holds the id', () => {
    expect(describeForecast(forecast({}), 'review', create)).toBe(
      `"review" is created at ${PROJECT}.`
    );
  });

  it('never says copied, even beside a lower copy, and says the new one is served', () => {
    const text = describeForecast(
      forecast({ forksFrom: BUNDLED, outranks: [BUNDLED] }),
      'review',
      create
    );
    expect(text).toBe(
      `"review" is created at ${PROJECT}. The new copy at ${PROJECT} is what is served from then on.`
    );
    expect(text).not.toContain('copied');
  });

  it('says a higher copy keeps the created one from being served', () => {
    const text = describeForecast(
      forecast({ root: PROFILE, kind: 'profile', forksFrom: PROJECT, outrankedBy: PROJECT }),
      'review',
      create
    );
    expect(text).toBe(
      `"review" is created at ${PROFILE}. The write lands, but this project keeps serving the ` +
        `copy at ${PROJECT}, which ranks above ${PROFILE}.`
    );
  });

  it('says a created project folder becomes the default, without a copy', () => {
    const text = describeForecast(forecast({ createsLocation: true }), 'review', create);
    expect(text).toBe(
      `"review" is created at ${PROJECT}; the folder ${PROJECT} does not exist yet and is ` +
        `created, and from then on a write from this project that names no location lands in ` +
        `the project folder.`
    );
  });

  it('is the update wording when no action is given', () => {
    const forked = forecast({ forksFrom: BUNDLED, outranks: [BUNDLED] });
    expect(describeForecast(forked, 'review')).toBe(
      describeForecast(forked, 'review', { action: 'update' })
    );
    expect(describeForecast(forked, 'review')).toContain(`copied from ${BUNDLED}`);
  });
});

describe("describeForecast — tense: 'would', for a call that writes nothing", () => {
  const forecast = (overrides: Partial<WriteForecast>): WriteForecast => ({
    root: PROJECT,
    kind: 'project',
    editsInPlace: false,
    forksFrom: null,
    outranks: [],
    outrankedBy: null,
    createsLocation: false,
    ...overrides,
  });
  const would = { action: 'create', tense: 'would' } as const;
  /** Every phrase a sentence about a write that ran would use. */
  const DONE_PHRASES = [
    ' is created',
    ' is edited',
    ' is copied',
    'The write lands',
    ' keeps serving',
  ];

  it('says would be created at the folder', () => {
    expect(describeForecast(forecast({}), 'review', would)).toBe(
      `"review" would be created at ${PROJECT}.`
    );
  });

  it('says the new copy would be served beside a lower copy', () => {
    expect(
      describeForecast(forecast({ forksFrom: BUNDLED, outranks: [BUNDLED] }), 'review', would)
    ).toBe(
      `"review" would be created at ${PROJECT}. The new copy at ${PROJECT} would be what is ` +
        `served from then on.`
    );
  });

  it('says a higher copy would keep being served, without saying the write landed', () => {
    const text = describeForecast(
      forecast({ root: PROFILE, kind: 'profile', forksFrom: PROJECT, outrankedBy: PROJECT }),
      'review',
      would
    );
    expect(text).toBe(
      `"review" would be created at ${PROFILE}. The draft would land there, but this project ` +
        `would keep serving the copy at ${PROJECT}, which ranks above ${PROFILE}.`
    );
  });

  it('says a missing project folder would be created and would become the default', () => {
    const text = describeForecast(forecast({ createsLocation: true }), 'review', would);
    expect(text).toBe(
      `"review" would be created at ${PROJECT}; the folder ${PROJECT} does not exist yet and ` +
        `would be created, and from then on a write from this project that names no location ` +
        `would land in the project folder.`
    );
  });

  it('words an update the same way: would be edited in place, would be copied', () => {
    expect(describeForecast(forecast({ editsInPlace: true }), 'review', { tense: 'would' })).toBe(
      `"review" would be edited in place at ${PROJECT}.`
    );
    expect(describeForecast(forecast({ forksFrom: BUNDLED }), 'review', { tense: 'would' })).toBe(
      `"review" would be copied from ${BUNDLED} into ${PROJECT}. The new copy at ${PROJECT} ` +
        `would be what is served from then on.`
    );
  });

  it.each([
    ['plain create', forecast({})],
    ['create beside a lower copy', forecast({ forksFrom: BUNDLED, outranks: [BUNDLED] })],
    ['outranked create', forecast({ outrankedBy: PROFILE })],
    ['new folder', forecast({ createsLocation: true })],
  ])('uses none of the past-write phrases for a %s', (_name, shape) => {
    const text = describeForecast(shape, 'review', would);
    for (const phrase of DONE_PHRASES) expect(text).not.toContain(phrase);
  });

  it("leaves the default tense ('done') byte-identical to the wording without the option", () => {
    const shape = forecast({ createsLocation: true, outranks: [BUNDLED] });
    expect(describeForecast(shape, 'review', { action: 'create', tense: 'done' })).toBe(
      describeForecast(shape, 'review', { action: 'create' })
    );
  });
});
