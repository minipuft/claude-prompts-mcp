// @lifecycle canonical - Links that lead out of a client's skills directory, and what may be done through them.
/**
 * A link under a client's skills directory can put another location's files at this client's
 * output paths. Two rules follow, and every command takes them from here:
 *
 * - nothing is written or removed through a link that leaves the base directory;
 * - a file behind such a link is read as this client's export only when the `SKILL.md` found
 *   through the link carries this export's own marker.
 *
 * The base-directory collision guard in `export` and `sync` does not cover this: it compares the
 * real paths of the base directories, so two clients with distinct bases pass it while one skill
 * folder under them is the same folder (`~/.codex/skills/x -> ~/.claude/skills/x`).
 */
import { existsSync, lstatSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { parseManagedSkillMarker } from './sync-engine.js';

import type { ManagedSkillMarker } from './sync-engine.js';

import { isPathInside } from '#shared/utils/path-containment.js';

/** A link on an output path that resolves outside the client's base directory. */
export interface OutsideLink {
  /** Where the link sits, relative to the base directory. */
  path: string;
  /** Where it leads; for a dangling link, the path a write through it would create. */
  target: string;
  kind: 'file' | 'directory';
}

/** What the managed marker of one export says. */
export type ExportIdentity = Pick<ManagedSkillMarker, 'clientId' | 'scope' | 'resourceKey'>;

/** What a command that reads one skill's output files must leave unread, and why. */
export interface LinkedReadPlan {
  /** Output files behind a link that is not this export's. */
  unread: string[];
  /** The links those files sit behind. */
  links: OutsideLink[];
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

/** Where a read or write through `link` lands, following a dangling chain to the path it names. */
function linkTarget(link: string, hops = 0): string {
  if (existsSync(link)) return realpathSync(link);
  const next = path.resolve(realpathSync(path.dirname(link)), readlinkSync(link));
  // 40 is the hop limit Linux applies before it reports a loop.
  if (hops < 40 && isLink(next)) return linkTarget(next, hops + 1);
  const parent = path.dirname(next);
  return existsSync(parent) ? path.join(realpathSync(parent), path.basename(next)) : next;
}

function outsideLinksOn(baseDir: string, baseReal: string, relativePath: string): OutsideLink[] {
  const segments = relativePath.split('/');
  const found: OutsideLink[] = [];
  let current = baseDir;
  for (const [index, segment] of segments.entries()) {
    current = path.join(current, segment);
    if (!isLink(current)) continue;
    // A dangling folder link is left to `mkdir`, which fails on it; a dangling file link is
    // different, because a write through it creates the target.
    if (index < segments.length - 1 && !existsSync(current)) break;
    const target = linkTarget(current);
    if (isPathInside(baseReal, target)) continue;
    const kind = existsSync(target) && statSync(target).isDirectory() ? 'directory' : 'file';
    found.push({ path: path.relative(baseDir, current), target, kind });
  }
  return found;
}

/** The output paths that go through a link out of `baseDir`, each with those links. */
function scanOutsideLinks(
  baseDir: string,
  relativePaths: readonly string[]
): Map<string, OutsideLink[]> {
  const scanned = new Map<string, OutsideLink[]>();
  if (!existsSync(baseDir)) return scanned;
  const baseReal = realpathSync(baseDir);
  for (const relativePath of relativePaths) {
    const links = outsideLinksOn(baseDir, baseReal, relativePath);
    if (links.length > 0) scanned.set(relativePath, links);
  }
  return scanned;
}

/** The first link that stops a write or removal at any of `relativePaths`, or `null`. */
export function findOutsideLink(
  baseDir: string,
  relativePaths: readonly string[]
): OutsideLink | null {
  return scanOutsideLinks(baseDir, relativePaths).values().next().value?.[0] ?? null;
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
 * holds this export's; a file behind any other link that leaves the base directory is unread.
 */
export function planLinkedRead(found: {
  linksByFile: ReadonlyMap<string, readonly OutsideLink[]>;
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
  const links = new Map<string, OutsideLink>();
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
  const linksByFile = scanOutsideLinks(baseDir, relativePaths);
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

function describeLink(baseDir: string, link: OutsideLink): string {
  return `output ${link.kind} ${link.path} resolves outside ${baseDir} (→ ${link.target})`;
}

function describeRepair(links: readonly OutsideLink[]): string {
  const [first] = links;
  return links.length === 1 && first !== undefined
    ? `Replace the link with a real ${first.kind} and re-run.`
    : 'Replace each link with a real file or directory and re-run.';
}

/** Why `export` and `sync` left a skill alone, or left one of its directories alone. */
export function describeWriteRefusal(baseDir: string, link: OutsideLink, outcome: string): string {
  return (
    `${describeLink(baseDir, link)}; ${outcome} — skills-sync does not write or remove through ` +
    `a link that leaves that directory. ${describeRepair([link])}`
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
