#!/usr/bin/env node
// validate-readme.js — enforce docs/portfolio/readme-charter.md rules on README.md, check that the
// prompt ids named by commands on the pages where ids must be real resolve to shipped prompts, and
// check that on the README and every docs page each relative link names a file that exists and
// each code fence closes where it looks closed
// Usage: node server/scripts/validate-readme.js [--mode=block|warn] [--path=README.md] [--docs-dir=docs]
// Scope: the charter checks and the shipped-prompt count read README.md only. The prompt-operand
//   check reads README.md, every `*.md` under docs/tutorials/, and docs/reference/mcp-tools.md;
//   the guides keep illustrative ids and are out of scope. The tutorial pages are measured from
//   disk, so a new tutorial is covered the day it is added. The relative-link check and the
//   fence check also read every `*.md` under docs/ (`--docs-dir=<dir>` reads that folder in its
//   place). `--path=<file>` runs every check on that one file and no other page.
// Exit: 0 = clean (or warn-only mode), 1 = block-mode violations, 2 = invalid args

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const DEFAULT_README = path.join(REPO_ROOT, 'README.md');
const CHARTER_PATH = path.join(REPO_ROOT, 'docs/portfolio/readme-charter.md');
const DOCS_DIR = path.join(REPO_ROOT, 'docs');
const TUTORIALS_DIR = path.join(DOCS_DIR, 'tutorials');
const TOOLS_REFERENCE = path.join(REPO_ROOT, 'docs/reference/mcp-tools.md');

// Budgets — charter §4 (sync manually when charter changes)
const MAX_LINES = 400;
const MAX_TAGLINE_TO_QUICKSTART = 45;
const MAX_SECTION_LINES = 100;

// Voice — charter §5 (sync manually when charter changes)
const FORBIDDEN_WORDS = [
  'seamlessly',
  'revolutionary',
  'powerful',
  'robust',
  'comprehensive',
  'cutting-edge',
  'delight',
  'unleash',
  'next-generation',
  'simply',
  'just',
  'effortless',
  'magical',
];

const DIATAXIS_MARKER = /<!--\s*diataxis:\s*(tutorial|how-to|reference|explanation)\s*-->/;
const ALLOW_COMMENT = /<!--\s*charter-allow:\s*([^>]+?)\s*-->/g;
const LINK_PATTERN = /\[[^\]]+\]\(([^)]+)\)/g;
// An <img> or <video> names its file in src="…", which the markdown-link pattern never reads. A
// local one that is missing renders as a broken frame on GitHub.
const MEDIA_SRC_PATTERN = /\bsrc="([^"]+)"/g;
const HEADING_H2 = /^## /;

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function parseArgs(argv) {
  const args = { mode: 'block', readme: DEFAULT_README, singleFile: false, docsDir: DOCS_DIR };
  for (const a of argv.slice(2)) {
    if (a.startsWith('--mode=')) args.mode = a.slice(7);
    else if (a.startsWith('--docs-dir=')) args.docsDir = path.resolve(a.slice(11));
    else if (a.startsWith('--path=')) {
      args.readme = path.resolve(a.slice(7));
      args.singleFile = true;
    }
  }
  return args;
}

function checkLineBudget(lines) {
  if (lines.length <= MAX_LINES) return [];
  return [
    {
      line: lines.length,
      category: 'budget',
      detail: `README is ${lines.length} lines; charter §4 budget is ${MAX_LINES}`,
    },
  ];
}

function checkFlowBudget(lines) {
  // Tagline = first bold line after the H1; Quick Start = its H2 heading (charter §4)
  const taglineIdx = lines.findIndex((l) => /^\*\*.+\*\*/.test(l));
  const quickStartIdx = lines.findIndex((l) => /^## Quick Start\b/.test(l));
  if (taglineIdx === -1 || quickStartIdx === -1) {
    return [
      {
        line: 1,
        category: 'budget',
        detail: `could not locate ${taglineIdx === -1 ? 'tagline (bold line)' : '"## Quick Start" heading'} — flow budget unmeasurable (charter §4)`,
      },
    ];
  }
  const distance = quickStartIdx - taglineIdx;
  if (distance <= MAX_TAGLINE_TO_QUICKSTART) return [];
  return [
    {
      line: quickStartIdx + 1,
      category: 'budget',
      detail: `tagline → Quick Start is ${distance} lines; charter §4 budget is ${MAX_TAGLINE_TO_QUICKSTART}`,
    },
  ];
}

function checkSectionBudgets(lines) {
  // Section = H2 heading to the next H2, minus trailing blank/separator/comment furniture (charter §4)
  const violations = [];
  const headings = [];
  for (let i = 0; i < lines.length; i++) {
    if (HEADING_H2.test(lines[i])) headings.push(i);
  }
  for (let h = 0; h < headings.length; h++) {
    const start = headings[h];
    let end = (h + 1 < headings.length ? headings[h + 1] : lines.length) - 1;
    while (end > start && /^(\s*|---|<!--.*-->)$/.test(lines[end])) end--;
    const length = end - start + 1;
    if (length > MAX_SECTION_LINES) {
      violations.push({
        line: start + 1,
        category: 'budget',
        detail: `section "${lines[start].slice(3).trim()}" is ${length} lines; charter §4 per-section budget is ${MAX_SECTION_LINES}`,
      });
    }
  }
  return violations;
}

function collectAllowlist(lines) {
  // <!-- charter-allow: word --> applies to the line it appears on AND the next line
  const allowed = new Set();
  for (let i = 0; i < lines.length; i++) {
    ALLOW_COMMENT.lastIndex = 0;
    let m;
    while ((m = ALLOW_COMMENT.exec(lines[i])) !== null) {
      const word = m[1].trim().toLowerCase();
      allowed.add(`${i}:${word}`);
      allowed.add(`${i + 1}:${word}`);
    }
  }
  return allowed;
}

function checkForbiddenWords(lines) {
  const allowed = collectAllowlist(lines);
  const violations = [];
  for (let i = 0; i < lines.length; i++) {
    // Skip HTML comments (allowlist meta lives there)
    if (/^\s*<!--/.test(lines[i])) continue;
    for (const word of FORBIDDEN_WORDS) {
      const escaped = word.replace('-', '\\-');
      const re = new RegExp(`\\b${escaped}\\b`, 'i');
      if (re.test(lines[i]) && !allowed.has(`${i}:${word}`)) {
        violations.push({
          line: i + 1,
          category: 'voice',
          detail: `forbidden word "${word}" (charter §5) — add <!-- charter-allow: ${word} --> on the line above if justified`,
        });
      }
    }
  }
  return violations;
}

function checkDiataxisMarkers(lines) {
  const violations = [];
  for (let i = 0; i < lines.length; i++) {
    if (!HEADING_H2.test(lines[i])) continue;
    let hasMarker = false;
    for (let j = Math.max(0, i - 3); j < i; j++) {
      if (DIATAXIS_MARKER.test(lines[j])) {
        hasMarker = true;
        break;
      }
    }
    if (!hasMarker) {
      violations.push({
        line: i + 1,
        category: 'quadrant',
        detail: `section "${lines[i].slice(3).trim()}" lacks <!-- diataxis: tutorial|how-to|reference|explanation --> within 3 lines above (charter §6)`,
      });
    }
  }
  return violations;
}

function checkReaderFacingTerminology(lines) {
  const violations = [];
  let inComment = false;

  for (let i = 0; i < lines.length; i++) {
    let remaining = lines[i];
    let visible = '';

    while (remaining.length > 0) {
      if (inComment) {
        const end = remaining.indexOf('-->');
        if (end === -1) {
          remaining = '';
          continue;
        }
        remaining = remaining.slice(end + 3);
        inComment = false;
        continue;
      }

      const start = remaining.indexOf('<!--');
      if (start === -1) {
        visible += remaining;
        remaining = '';
        continue;
      }

      visible += remaining.slice(0, start);
      remaining = remaining.slice(start + 4);
      inComment = true;
    }

    if (/\bdi[aá]taxis\b/i.test(visible)) {
      violations.push({
        line: i + 1,
        category: 'terminology',
        detail:
          'Diátaxis is maintainer metadata, not reader-facing terminology (charter §6) — ' +
          'describe the reader task instead',
      });
    }
  }

  return violations;
}

const FENCE_LINE = /^\s*(`{3,}|~{3,})(.*)$/;

/**
 * How each line of a page stands to its code fences: 'text', 'fence' (a line that opens or closes
 * one) or 'code' (a line inside one), and the fences that close later than they look.
 *
 * A fence closes only on a line of the same mark, at least as long as its opener, with nothing
 * after it (CommonMark §4.5). Inside a four-backtick fence a three-backtick line is code.
 *
 * WHY one reader: two checks here used to flip between code and text on every fence line. From
 * 2026-02-02 to 2026-12-30 docs/reference/mcp-tools.md opened a fence with four backticks and
 * closed it with three. GitHub rendered the 41 lines up to the next four-backtick line as one
 * block of code, and from that line to the end of the page the operand check took code for text
 * and text for code, and passed.
 *
 * `suspect` holds a fence that never closes, and a fence that holds an odd number of other fence
 * lines of its own mark. A block that shows Markdown on purpose holds whole fences, an even number.
 */
function readFences(lines) {
  const kinds = new Array(lines.length).fill('text');
  const suspect = [];
  let open = null;
  lines.forEach((line, index) => {
    const found = line.match(FENCE_LINE);
    const mark = found ? found[1] : '';
    if (open === null) {
      // The info string of a backtick fence holds no backtick: "```a```" is inline code.
      if (!found || (mark[0] === '`' && found[2].includes('`'))) return;
      open = { line: index + 1, mark, inner: [] };
      kinds[index] = 'fence';
      return;
    }
    kinds[index] = 'code';
    if (!found || mark[0] !== open.mark[0]) return;
    if (mark.length >= open.mark.length && found[2].trim() === '') {
      kinds[index] = 'fence';
      if (open.inner.length % 2 === 1) suspect.push({ ...open, closedAt: index + 1 });
      open = null;
      return;
    }
    open.inner.push(index + 1);
  });
  if (open !== null) suspect.push({ ...open, closedAt: null });
  return { kinds, suspect };
}

/** A fence that swallows the lines after it: the page renders them as one block of code. */
function checkFences(lines) {
  return readFences(lines).suspect.map((fence) => ({
    line: fence.line,
    category: 'fence',
    detail:
      fence.closedAt === null
        ? `the code fence opened here with ${fence.mark} never closes, so the rest of the page renders as code`
        : `the code fence opened here with ${fence.mark} closes at line ${fence.closedAt} and holds ` +
          `${fence.inner.length} other fence line(s) (${fence.inner.join(', ')}), so everything between ` +
          'renders as one block of code. Open and close a block with the same number of marks',
  }));
}

function checkInternalLinks(lines, pageDir) {
  const violations = [];
  for (let i = 0; i < lines.length; i++) {
    const targets = [
      ...lines[i].matchAll(LINK_PATTERN),
      ...lines[i].matchAll(MEDIA_SRC_PATTERN),
    ].map((m) => m[1]);
    for (const target of targets) {
      if (/^(https?:|mailto:|#|tel:)/.test(target)) continue;
      const cleanPath = target.split('#')[0];
      if (!cleanPath) continue;
      const resolved = path.resolve(pageDir, cleanPath);
      if (!fs.existsSync(resolved)) {
        violations.push({
          line: i + 1,
          category: 'link',
          detail: `internal link "${target}" → ${path.relative(pageDir, resolved)} not found`,
        });
      }
    }
  }
  return violations;
}

/**
 * Every symbolic construct the README advertises must have at least one conformance scenario.
 *
 * WHY: Tier 3a found 9 overstated README claims by hand — `%guided` threw a parse error for
 * anyone who typed it. The conformance suite makes that class mechanically detectable, but only
 * for constructs someone remembered to add. This closes the loop from the other side: documenting
 * a NEW construct without a scenario fails here, so the corpus cannot silently fall behind the
 * README.
 *
 * Scope is deliberately the CONSTRUCT, not the fenced block. Blocks are prose-shaped and
 * arbitrary — two examples of `-->` are one claim, and a per-block rule would demand duplicate
 * scenarios while still missing a construct mentioned only in a sentence.
 *
 * TWO DEFECTS FIXED 2026-08-11, both of which let advertised constructs ship unexercised:
 *
 * 1. The operator set was a hardcoded `['-->', '==>', '::']` plus `%modifiers`. It never checked
 *    `#` style, `*` repetition, `^`/`@` framework, or `>>` — so `#` (one of the FOUR primitives
 *    in the README's own table) and `*` both had ZERO scenarios while this check passed. The set
 *    now comes from operators.json, the same registry the parser loads, so a symbol cannot be
 *    advertised-and-unchecked unless it is absent from the SSOT too.
 * 2. Matching was `corpus.includes(construct)` against every byte of every corpus file, so a
 *    construct named in a YAML COMMENT satisfied it. Comments are stripped and only the `command:`
 *    values are searched — the strings a scenario actually sends to the server.
 */
function checkClaimCoverage(lines) {
  const corpusDir = path.join(__dirname, '..', 'tests', 'e2e', 'conformance');
  if (!fs.existsSync(corpusDir)) return [];

  // Only what scenarios SEND. A comment mentioning a symbol is not coverage of it.
  const commands = fs
    .readdirSync(corpusDir)
    .filter((f) => f.endsWith('.yaml'))
    .flatMap((f) =>
      fs
        .readFileSync(path.join(corpusDir, f), 'utf8')
        .split('\n')
        .filter((l) => !l.trim().startsWith('#'))
        .flatMap((l) => [...l.matchAll(/command:\s*'([^']*)'/g)].map((m) => m[1]))
    )
    .join('\n');

  // Symbols come from the registry the parser itself loads, not a list maintained here.
  const registryPath = path.join(
    __dirname,
    '..',
    'tooling',
    'contracts',
    'registries',
    'operators.json'
  );
  const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
  // Detection runs on CODE SPANS only, and prefix operators require a following identifier.
  // `#` and `*` are also markdown heading and emphasis syntax, so bare presence matched every
  // heading in the file — the first run of this rewrite flagged `#` on the README's own H1.
  // A symbol advertised in prose but never shown in code is not a syntax claim a user can type.
  const detector = (symbol) => {
    if (/^[A-Za-z]*[-=]|:/.test(symbol) || symbol.length > 1) {
      return new RegExp(escapeRegExp(symbol));
    }
    if (symbol === '*') return /\*\s*\d/; // repetition takes a count
    return new RegExp(`${escapeRegExp(symbol)}[A-Za-z_]`); // #style, ^Framework
  };

  const symbols = registry.operators
    .filter((op) => op.status === 'implemented')
    .map((op) => op.symbol)
    .filter(Boolean);

  const codeSpans = lines.map((line) =>
    [...line.matchAll(/`([^`]+)`/g)].map((m) => m[1]).join(' ')
  );
  readFences(lines).kinds.forEach((kind, i) => {
    if (kind === 'code') codeSpans[i] = lines[i];
  });

  const advertised = new Set();
  for (const code of codeSpans) {
    if (!code) continue;
    for (const m of code.matchAll(/%[a-z]+/g)) advertised.add(m[0]);
    for (const op of symbols) if (detector(op).test(code)) advertised.add(op);
  }

  const violations = [];
  for (const construct of [...advertised].sort()) {
    if (commands.includes(construct)) continue;
    // Report where the construct is ADVERTISED (a code span), not the first line containing the
    // character — `#` would otherwise always point at the README's H1.
    const detect = construct.startsWith('%')
      ? new RegExp(escapeRegExp(construct))
      : detector(construct);
    const line = Math.max(1, codeSpans.findIndex((c) => c && detect.test(c)) + 1);
    violations.push({
      line,
      category: 'claim-coverage',
      detail:
        `README advertises "${construct}" but no conformance scenario exercises it — ` +
        'add one to server/tests/e2e/conformance/ so the claim is mechanically checked ' +
        '(plan Tier 0.5)',
    });
  }
  return violations;
}

/**
 * Every path under `server/resources/prompts/` that npm would package, or `null` outside a git
 * checkout. Shared by the count check and the operand check so both read one set; why this git
 * call equals what npm packs is recorded on `checkShippedPromptCount`.
 */
function shippedPromptPaths() {
  try {
    return execFileSync(
      'git',
      ['ls-files', '--cached', '--others', '--exclude-standard', '--', 'server/resources/prompts/'],
      { cwd: REPO_ROOT, encoding: 'utf8' }
    )
      .split('\n')
      .filter(Boolean);
  } catch {
    return null;
  }
}

/**
 * The README's "ships N prompts across M categories" must match what npm actually packages.
 *
 * WHY: it read "120+ prompts across 17 categories" until 2026-08-11, when the tarball held 27
 * across 4. Both numbers were real — 117/17 is what sits on the AUTHOR's machine, and
 * `resources/prompts/.gitignore` whitelists four directories while no `.npmignore` exists, so npm
 * falls back to it and ships only the whitelist. A hand-maintained count cannot survive that split,
 * because the author's own checkout is the one place the inflated number looks correct.
 *
 * `git ls-files --cached --others --exclude-standard` is the same set npm resolves: tracked files
 * plus untracked ones that .gitignore does not exclude. Verified equal to `npm pack --dry-run`
 * (27 / 4) rather than assumed, and it costs a git call instead of a pack.
 */
function checkShippedPromptCount(lines) {
  const claim = lines.findIndex((l) => /ships \d+ prompts across \d+ categor/.test(l));
  if (claim === -1) return [];

  const match = lines[claim].match(/ships (\d+) prompts across (\d+) categor/);
  const claimedPrompts = Number(match[1]);
  const claimedCategories = Number(match[2]);

  const paths = shippedPromptPaths();
  // Outside a git checkout (a published tarball, say) there is nothing to compare against, and
  // a lint that fails for lack of git would block work it cannot inform.
  if (paths === null) return [];
  const actualPrompts = paths.filter((p) => p.endsWith('/prompt.yaml')).length;
  const actualCategories = new Set(
    paths
      .map((p) => p.replace('server/resources/prompts/', '').split('/')[0])
      .filter((c) => c && !c.startsWith('.'))
  ).size;

  if (actualPrompts === claimedPrompts && actualCategories === claimedCategories) return [];

  return [
    {
      line: claim + 1,
      category: 'claim-coverage',
      detail:
        `README claims ${claimedPrompts} prompts across ${claimedCategories} categories; ` +
        `the package ships ${actualPrompts} across ${actualCategories}. Update the sentence`,
    },
  ];
}

/**
 * Every prompt a command names on the README, the tutorials or the tools reference must be one the
 * package ships.
 *
 * WHY: until 2026-09-13 all three install paths ended with a command naming a prompt that lived
 * only in the author's personal store. The author's shell pointed the server at that store, so
 * every local run of the quick start passed, and every installer got prompt-not-found.
 * This is the same author-machine blind spot `checkShippedPromptCount` closes for the count.
 *
 * A reader cannot tell a grammar illustration from a command, so neither can this check unless the
 * page says which is which: `<!-- illustrative-prompts: a b -->` declares named placeholders for
 * the section it sits in, heading to heading. A declared id the section no longer names, or one
 * that now ships, is reported — a declaration that has stopped being true reads as coverage.
 *
 * Operands come from code only, and each inline span is matched on its own: joining a line's spans
 * turns a table cell holding `>>` and the next cell's text into an operand nobody wrote. Ids are
 * normalised as `normalizePromptId` (src/shared/utils/resource-ids.ts) does, keeping `/` for nested
 * steps, and a shipped id drops its category directory — `examples/deep_analysis/initial_scan`
 * serves as `deep_analysis/initial_scan`. Built-in command words (`>>help`, `>>gates`) are skipped:
 * see `builtinCommandWords`. A built-in word declared illustrative is reported stale, since the
 * section no longer names it as an operand the check examines.
 */
const PROMPT_OPERAND = /(?:>>|-->|==>)\s*([a-zA-Z][a-zA-Z0-9_/-]*)/g;
const ILLUSTRATIVE_PROMPTS = /<!--\s*illustrative-prompts:\s*([^>]*?)\s*-->/;
const HEADING = /^#{1,6}\s/;

/** Mirror of normalizePromptId in src/shared/utils/resource-ids.ts — scripts cannot import src. */
function normalizePromptId(id) {
  return id
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '');
}

const COMMAND_PARSER_SOURCE = path.join(
  REPO_ROOT,
  'server/src/engine/execution/parsers/command-parser.ts'
);
const TOOL_ROUTING_SOURCE = path.join(
  REPO_ROOT,
  'server/src/engine/execution/pipeline/routing/tool-routing.ts'
);

/**
 * The words the server answers itself, which are neither shipped prompts nor placeholders.
 *
 * Read from the two source files that decide them on every run, so the set cannot drift from the
 * server: the `builtinCommands` array in `isBuiltinCommand` (command-parser.ts) and the leading
 * word of every `*_PATTERN` routing regex that opens with `(>>|\/)?` (tool-routing.ts), where a
 * trailing `?` makes the final letter optional (`gates?` names `gate` and `gates`). Either source
 * yielding nothing throws: an empty set would turn every built-in on the page into a violation, or
 * worse, hide that the parse stopped matching.
 */
function builtinCommandWords() {
  const parser = fs.readFileSync(COMMAND_PARSER_SOURCE, 'utf8');
  const routing = fs.readFileSync(TOOL_ROUTING_SOURCE, 'utf8');

  const list = parser.match(/const builtinCommands = \[([^\]]*)\]/);
  const parserWords = list ? [...list[1].matchAll(/'([^']+)'/g)].map((m) => m[1]) : [];
  const routingWords = [
    ...routing.matchAll(/^const \w+_PATTERN = \/\^\(>>\|\\\/\)\?([a-z]+)(\??)/gm),
  ].flatMap((m) => (m[2] ? [m[1], m[1].slice(0, -1)] : [m[1]]));

  if (parserWords.length === 0 || routingWords.length === 0) {
    throw new Error(
      `built-in command words could not be read: ${parserWords.length} from ${COMMAND_PARSER_SOURCE}, ` +
        `${routingWords.length} from ${TOOL_ROUTING_SOURCE}`
    );
  }
  return new Set([...parserWords, ...routingWords].map(normalizePromptId));
}

function shippedPromptIds(paths) {
  return new Set(
    paths
      .filter((p) => p.endsWith('/prompt.yaml'))
      .map((p) => p.replace('server/resources/prompts/', '').split('/').slice(1, -1).join('/'))
      .map(normalizePromptId)
  );
}

/** The whole line inside a fence; otherwise each inline code span, separately. */
function codeSegments(line, inFence) {
  return inFence ? [line] : [...line.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
}

function scanPromptOperands(lines) {
  const operands = [];
  const declarations = [];
  const { kinds } = readFences(lines);
  let section = 0;
  lines.forEach((line, index) => {
    if (kinds[index] === 'fence') return;
    const inFence = kinds[index] === 'code';
    if (!inFence && HEADING.test(line)) section += 1;
    const marker = inFence ? null : line.match(ILLUSTRATIVE_PROMPTS);
    for (const raw of marker ? marker[1].split(/\s+/).filter(Boolean) : []) {
      declarations.push({ id: normalizePromptId(raw), line: index + 1, section });
    }
    for (const segment of codeSegments(line, inFence)) {
      for (const match of segment.matchAll(PROMPT_OPERAND)) {
        operands.push({ id: normalizePromptId(match[1]), raw: match[1], line: index + 1, section });
      }
    }
  });
  return { operands, declarations };
}

function checkPromptOperands(lines) {
  const paths = shippedPromptPaths();
  if (paths === null) return [];
  const shipped = shippedPromptIds(paths);
  const builtins = builtinCommandWords();
  const { operands: allOperands, declarations } = scanPromptOperands(lines);
  const operands = allOperands.filter((op) => !builtins.has(op.id) || shipped.has(op.id));
  const sameSection = (a, b) => a.section === b.section && a.id === b.id;

  const unresolved = operands
    .filter((op) => !shipped.has(op.id) && !declarations.some((d) => sameSection(d, op)))
    .map((op) => ({
      line: op.line,
      category: 'prompt-operand',
      detail:
        `\`${op.raw}\` names no prompt the package ships. Name a shipped prompt, or declare it ` +
        `with <!-- illustrative-prompts: ${op.raw} --> in this section and tell the reader it is a placeholder`,
    }));

  const stale = declarations
    .filter((d) => shipped.has(d.id) || !operands.some((op) => sameSection(op, d)))
    .map((d) => ({
      line: d.line,
      category: 'prompt-operand',
      detail: shipped.has(d.id)
        ? `\`${d.id}\` is declared illustrative but ships; remove it from the declaration`
        : `\`${d.id}\` is declared illustrative but its section no longer names it; remove the declaration`,
    }));

  return [...unresolved, ...stale];
}

/** Every `*.md` under `dir`, recursively, sorted so reports are stable. */
function markdownFilesUnder(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return markdownFilesUnder(full);
      return entry.name.endsWith('.md') ? [full] : [];
    })
    .sort();
}

/** The pages whose prompt operands are checked; the README is always first. */
function operandPages(readme, singleFile) {
  if (singleFile) return [readme];
  return [readme, ...markdownFilesUnder(TUTORIALS_DIR), TOOLS_REFERENCE];
}

/** Dead relative links and swallowing fences on each of `pages`, labelled by the page that holds them. */
function checkDocsPages(pages) {
  return pages.flatMap((page) => {
    const lines = fs.readFileSync(page, 'utf8').split('\n');
    return [...checkInternalLinks(lines, path.dirname(page)), ...checkFences(lines)].map((v) => ({
      ...v,
      file: path.relative(REPO_ROOT, page),
    }));
  });
}

function main() {
  const { mode, readme, singleFile, docsDir } = parseArgs(process.argv);
  if (!['block', 'warn'].includes(mode)) {
    process.stderr.write(`Unknown mode "${mode}". Use --mode=block or --mode=warn.\n`);
    process.exit(2);
  }
  if (!fs.existsSync(readme)) {
    process.stderr.write(`README not found at ${readme}\n`);
    process.exit(1);
  }
  if (!fs.existsSync(CHARTER_PATH)) {
    process.stderr.write(`Charter not found at ${CHARTER_PATH} — required for rule definitions\n`);
    process.exit(1);
  }

  const lines = fs.readFileSync(readme, 'utf8').split('\n');
  const readmeDir = path.dirname(readme);
  const pages = operandPages(readme, singleFile);
  const missingPage = pages.find((page) => !fs.existsSync(page));
  if (missingPage) {
    process.stderr.write(`Operand page not found at ${missingPage}\n`);
    process.exit(1);
  }

  const violations = [
    ...checkLineBudget(lines),
    ...checkFlowBudget(lines),
    ...checkSectionBudgets(lines),
    ...checkForbiddenWords(lines),
    ...checkDiataxisMarkers(lines),
    ...checkReaderFacingTerminology(lines),
    ...checkInternalLinks(lines, readmeDir),
    ...checkFences(lines),
    ...checkClaimCoverage(lines),
    ...checkShippedPromptCount(lines),
  ].map((v) => ({ ...v, file: 'README.md' }));

  const docPages = singleFile ? [] : markdownFilesUnder(docsDir);
  violations.push(...checkDocsPages(docPages));

  let operandCount = 0;
  let declaredCount = 0;
  for (const page of pages) {
    const pageLines = page === readme ? lines : fs.readFileSync(page, 'utf8').split('\n');
    const label = page === readme ? 'README.md' : path.relative(REPO_ROOT, page);
    const scan = scanPromptOperands(pageLines);
    operandCount += scan.operands.length;
    declaredCount += scan.declarations.length;
    violations.push(...checkPromptOperands(pageLines).map((v) => ({ ...v, file: label })));
  }

  if (violations.length === 0) {
    process.stdout.write(
      `README.md: charter checks passed (${lines.length} lines); prompt operands: ` +
        `${pages.length} page(s), ${operandCount} operand(s), ${declaredCount} declared illustrative prompt(s); ` +
        `links and fences: ${docPages.length} docs page(s)\n`
    );
    process.exit(0);
  }

  for (const v of violations) {
    process.stderr.write(`${v.file}:${v.line}: ${v.category}: ${v.detail}\n`);
  }
  process.stderr.write(`\n${violations.length} charter violation(s) found (mode=${mode})\n`);
  process.stderr.write(`Charter: docs/portfolio/readme-charter.md\n`);

  if (mode === 'warn') {
    process.stderr.write('Warn-only mode — exit 0\n');
    process.exit(0);
  }
  process.exit(1);
}

main();
