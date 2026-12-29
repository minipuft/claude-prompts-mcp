// @lifecycle test - What a read command may read behind a link, decided from what was found on disk.
import { describe, expect, it } from '@jest/globals';

import { planLinkedRead, type OutsideLink } from '../../../src/modules/skills-sync/output-links.js';
import { injectManagedSkillMarker } from '../../../src/modules/skills-sync/sync-engine.js';

const expected = {
  clientId: 'codex',
  scope: 'user' as const,
  resourceKey: 'prompt:general/review',
};

const skillMd = (
  marker: typeof expected | { clientId: string; scope: 'user' | 'project'; resourceKey: string }
) => injectManagedSkillMarker('---\nname: review\ndescription: review\n---\n\nBody.\n', marker);

const folderLink: OutsideLink = { path: 'review', target: '/dot/review', kind: 'directory' };
const gatesLink: OutsideLink = { path: 'review/gates', target: '/other/gates', kind: 'directory' };

const SKILL = 'review/SKILL.md';
const GATE = 'review/gates/g1/gate.yaml';

describe('planLinkedRead', () => {
  const wholeFolderLinked = new Map([
    [SKILL, [folderLink]],
    [GATE, [folderLink]],
  ]);

  it('reads everything behind a link whose SKILL.md carries this export marker', () => {
    const plan = planLinkedRead({
      linksByFile: wholeFolderLinked,
      skillFile: SKILL,
      skillText: skillMd(expected),
      expected,
    });

    expect(plan).toEqual({ unread: [], links: [] });
  });

  it.each([
    ['client', { ...expected, clientId: 'claude-code' }, 'client claude-code'],
    ['scope', { ...expected, scope: 'project' as const }, 'scope project'],
    ['resource', { ...expected, resourceKey: 'prompt:general/other' }, 'prompt:general/other'],
  ])('leaves a skill unread when its marker names another %s', (_field, marker, named) => {
    const plan = planLinkedRead({
      linksByFile: wholeFolderLinked,
      skillFile: SKILL,
      skillText: skillMd(marker),
      expected,
    });

    expect(plan.unread).toEqual([SKILL, GATE]);
    expect(plan.links).toEqual([folderLink]);
    expect(plan.finding).toContain(`is marked for`);
    expect(plan.finding).toContain(named);
  });

  it.each([
    ['text with no marker', '---\nname: review\n---\nBody.\n', 'carries no skills-sync marker'],
    ['nothing to read', null, 'no SKILL.md to read'],
  ])('says what it found: %s', (_label, skillText, finding) => {
    const plan = planLinkedRead({
      linksByFile: wholeFolderLinked,
      skillFile: SKILL,
      skillText,
      expected,
    });

    expect(plan.unread).toEqual([SKILL, GATE]);
    expect(plan.finding).toContain(finding);
  });

  it('leaves only the files behind an inner link unread when SKILL.md is not linked', () => {
    const plan = planLinkedRead({
      linksByFile: new Map([[GATE, [gatesLink]]]),
      skillFile: SKILL,
      skillText: null,
      expected,
    });

    expect(plan).toEqual({ unread: [GATE], links: [gatesLink] });
  });

  it('does not extend an owned folder to a further link that leads elsewhere', () => {
    const plan = planLinkedRead({
      linksByFile: new Map([
        [SKILL, [folderLink]],
        [GATE, [folderLink, gatesLink]],
      ]),
      skillFile: SKILL,
      skillText: skillMd(expected),
      expected,
    });

    expect(plan).toEqual({ unread: [GATE], links: [gatesLink] });
  });
});
