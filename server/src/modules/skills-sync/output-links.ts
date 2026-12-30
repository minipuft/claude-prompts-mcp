// @lifecycle canonical - Links on a client's output paths, and what may be done through them.
/**
 * A link below a client's skills directory can put other files at this client's output paths:
 * another client's export, another skill's, or nothing at all. Two rules follow, wherever the link
 * leads and whether or not its target exists, and every command takes them from here:
 *
 * - nothing is written or removed through a link;
 * - a file behind a link is read as this export only when the `SKILL.md` found through the link
 *   carries this export's own marker.
 *
 * The base directory may itself be a link. The collision guard in `export` and `sync` compares the
 * real paths of the base directories, so two clients with distinct bases pass it while one skill
 * folder under them is the same folder (`~/.codex/skills/x -> ~/.claude/skills/x`).
 */
import { existsSync, lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { parseManagedSkillMarker } from './sync-engine.js';

import type { ManagedSkillMarker } from './sync-engine.js';

import { isPathInside } from '#shared/utils/path-containment.js';

/** A link met on an output path below the client's base directory. */
export interface OutputLink {
  /** Where the link sits, relative to the base directory. */
  path: string;
  /** Where it leads; for a dangling link, the path it names. */
  target: string;
  /** What the output path needs at that place, which is what should replace the link. */
  kind: 'file' | 'directory';
}

/** What the managed marker of one export says. */
export type ExportIdentity = Pick<ManagedSkillMarker, 'clientId' | 'scope' | 'resourceKey'>;

/** What a command that reads one skill's output files must leave unread, and why. */
export interface LinkedReadPlan {
  /** Output files behind a link that is not this export's. */
  unread: string[];
  /** The links those files sit behind. */
  links: OutputLink[];
  /** What was found through a linked `SKILL.md`, when that is not this export. */
  finding?: string;
}

function isLink(candidate: string): boolean {
  try {
    return lstatSync(candidate).isSymbolicLink();
  } catch {
    return false;
  }
}

function linksOn(baseDir: string, relativePath: string): OutputLink[] {
  const segments = relativePath.split('/');
  const found: OutputLink[] = [];
  let current = baseDir;
  for (const [index, segment] of segments.entries()) {
    current = path.join(current, segment);
    if (!isLink(current)) continue;
    const target = existsSync(current)
      ? realpathSync(current)
      : path.resolve(path.dirname(current), readlinkSync(current));
    const kind = index < segments.length - 1 ? 'directory' : 'file';
    found.push({ path: path.relative(baseDir, current), target, kind });
  }
  return found;
}

/** The output paths that go through a link, each with the links on it. */
function scanOutputLinks(
  baseDir: string,
  relativePaths: readonly string[]
): Map<string, OutputLink[]> {
  const scanned = new Map<string, OutputLink[]>();
  for (const relativePath of relativePaths) {
    const links = linksOn(baseDir, relativePath);
    if (links.length > 0) scanned.set(relativePath, links);
  }
  return scanned;
}

/** The first link that stops a write or removal at any of `relativePaths`, or `null`. */
export function findOutputLink(
  baseDir: string,
  relativePaths: readonly string[]
): OutputLink | null {
  return scanOutputLinks(baseDir, relativePaths).values().next().value?.[0] ?? null;
}

/** Why the `SKILL.md` found through a link is not this export, or undefined when it is. */
function describeForeignSkill(
  skillText: string | null,
  expected: ExportIdentity
): string | undefined {
  if (skillText === null) return 'there is no SKILL.md to read there';
  const marker = parseManagedSkillMarker(skillText);
  if (marker === null) return 'the SKILL.md there carries no skills-sync marker';
  const own =
    marker.clientId === expected.clientId &&
    marker.scope === expected.scope &&
    marker.resourceKey === expected.resourceKey;
  if (own) return undefined;
  const name = (id: ExportIdentity): string =>
    `client ${id.clientId}, scope ${id.scope}, resource ${id.resourceKey}`;
  return `the SKILL.md there is marked for ${name(marker)}, not for ${name(expected)}`;
}

/**
 * Decide, from what was found on disk, which of one skill's output files a read command leaves
 * alone. A link on the `SKILL.md` path that leads to this export's own marker makes whatever it
 * holds this export's; a file behind any other link is unread.
 */
export function planLinkedRead(found: {
  linksByFile: ReadonlyMap<string, readonly OutputLink[]>;
  skillFile: string;
  /** The text read at `skillFile`, links followed; null when nothing could be read. */
  skillText: string | null;
  expected: ExportIdentity;
}): LinkedReadPlan {
  const skillLinks = found.linksByFile.get(found.skillFile) ?? [];
  const finding =
    skillLinks.length > 0 ? describeForeignSkill(found.skillText, found.expected) : undefined;
  const ownLinks = finding === undefined ? skillLinks : [];

  const unread: string[] = [];
  const links = new Map<string, OutputLink>();
  for (const [file, fileLinks] of found.linksByFile) {
    const foreign = fileLinks.filter(
      (link) => !ownLinks.some((own) => isPathInside(own.target, link.target))
    );
    if (foreign.length === 0) continue;
    unread.push(file);
    for (const link of foreign) links.set(link.path, link);
  }
  return { unread, links: [...links.values()], ...(finding !== undefined && { finding }) };
}

/** Look at one skill's output files on disk and plan what a read command may read. */
export async function inspectLinkedSkill(
  baseDir: string,
  relativePaths: readonly string[],
  expected: ExportIdentity
): Promise<LinkedReadPlan & { exportRefused: boolean }> {
  const linksByFile = scanOutputLinks(baseDir, relativePaths);
  const skillFile = relativePaths.find((file) => file.endsWith('/SKILL.md')) ?? '';
  const skillText = linksByFile.has(skillFile)
    ? await readFile(path.join(baseDir, skillFile), 'utf-8').catch(() => null)
    : null;
  return {
    ...planLinkedRead({ linksByFile, skillFile, skillText, expected }),
    // `export` refuses a skill with any such link, so no manifest row is saved for one on disk.
    exportRefused: linksByFile.size > 0 && existsSync(path.join(baseDir, skillFile)),
  };
}

function describeLink(baseDir: string, link: OutputLink): string {
  return `output ${link.kind} ${path.join(baseDir, link.path)} is a link (→ ${link.target})`;
}

function describeRepair(links: readonly OutputLink[]): string {
  const [first] = links;
  return links.length === 1 && first !== undefined
    ? `Replace the link with a real ${first.kind} and re-run.`
    : 'Replace each link with a real file or directory and re-run.';
}

/** Why `export` and `sync` left a skill alone, or left one of its directories alone. */
export function describeWriteRefusal(baseDir: string, link: OutputLink, outcome: string): string {
  return (
    `${describeLink(baseDir, link)}; ${outcome} — skills-sync does not write or remove through ` +
    `a link. ${describeRepair([link])}`
  );
}

/** Why `diff` or `pull` left some or all of a skill unread. */
export function describeUnreadSkill(
  baseDir: string,
  plan: LinkedReadPlan,
  outputCount: number,
  verb: 'not compared' | 'not pulled'
): string {
  const where = plan.links.map((link) => describeLink(baseDir, link)).join('; ');
  const finding = plan.finding === undefined ? '' : ` — ${plan.finding}`;
  const what =
    plan.unread.length === outputCount
      ? `${verb}${finding}`
      : `${verb}: ${plan.unread.join(', ')}${finding}`;
  return `${where}; ${what}. ${describeRepair(plan.links)}`;
}
