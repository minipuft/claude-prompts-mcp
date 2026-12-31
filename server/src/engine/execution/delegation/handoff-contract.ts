// @lifecycle canonical - Delegation handoff contract: node token, HANDOFF RESULT trailer parser, evidence decision.
/**
 * The delegation handoff contract: the ONE derivation of a delegated node's token, the ONE
 * parser of the `HANDOFF RESULT` trailer a worker echoes it back in, and the pure decision of
 * whether a resume carries the evidence a configured mode requires. The brief renderer
 * (`brief.ts`) and the resume-side capture path both import from here so the token cannot be
 * derived twice and drift.
 *
 * Pure functions over plain data — no pipeline imports, no state.
 */

/** The literal heading a conforming worker's reply ends its trailer with. */
import type { HandoffEvidenceMode, HandoffEvidenceReason } from '#shared/types/handoff-evidence.js';

import { HANDOFF_EVIDENCE_REASONS } from '#shared/types/handoff-evidence.js';

// The vocabulary lives in shared/types (config and records need it without an engine edge);
// the contract module is where every consumer of the FUNCTIONS finds the names too.
export { HANDOFF_EVIDENCE_REASONS };
export type { HandoffEvidenceMode, HandoffEvidenceReason };

export const HANDOFF_RESULT_HEADING = 'HANDOFF RESULT';

/**
 * The literal heading a conforming worker's proposed self-review opens with, INSIDE the
 * `HANDOFF RESULT` trailer. Exported as the SSOT for that token: {@link buildHandoffResultSection}
 * emits it into the brief and the fake worker in `tests/helpers/delegation/` echoes it back, so
 * one spelling serves both sides. Moved here from `brief.ts` — this module is the one both the
 * render side and the capture side import.
 */
export const PROPOSED_GATE_REVIEW_TOKEN = 'Proposed Gate Review:';

/**
 * Resolve the delegation evidence mode for a resume.
 *
 * A configuration may leave the mode unset — either because `execution.delegation.evidence` was
 * never declared or because no config layer reached the point of assigning one. An unstated mode
 * is `required` (owner ruling R3, 2026-09-08): the contract the brief printed is the floor, and
 * `advisory` is the deliberate opt-out for an operator who wants the reason recorded without the
 * refusal. Mirrors `resolveEnforcementMode`'s style — a pure function over an optional
 * dependency, not a method reached through `context.foo?.`, so no `?.` can silently relax it.
 *
 * @param configured - Mode from config, or undefined when unset
 * @returns The configured mode, or 'required' when none was configured
 */
export function resolveHandoffEvidenceMode(configured?: HandoffEvidenceMode): HandoffEvidenceMode {
  return configured ?? 'required';
}

/** The minimal step shape {@link handoffNodeToken} needs. */
export interface HandoffTokenStep {
  readonly nodeId?: string;
  readonly stepNumber: number;
}

/**
 * The node token a delegated step's brief carries and a worker's `HANDOFF RESULT` trailer must
 * echo back. `nodeId` when the step carries one (parse-time stable identity); otherwise
 * `n<stepNumber>` for a legacy chain with no node ids (P3 D10 keeps `nodeId` optional). ONE
 * exported derivation — every render site and the resume-side capture call this, never
 * recompute the fallback themselves.
 */
export function handoffNodeToken(step: HandoffTokenStep): string {
  return step.nodeId ?? `n${step.stepNumber}`;
}

/** A delegated step as a call answers it: its node, and the token its result must end with. */
export interface DelegatedStep {
  readonly nodeId: string;
  readonly token: string;
}

/** The delegated step the run stands on; undefined on any other step. */
export function delegatedStepOf(
  nodeId: string | null,
  step: (HandoffTokenStep & { readonly delegated?: boolean }) | undefined
): DelegatedStep | undefined {
  return nodeId === null || step?.delegated !== true
    ? undefined
    : { nodeId, token: handoffNodeToken(step) };
}

/** The token a worker's result for `nodeId` must end with, when `delegated` is that step. */
export function workerTokenFor(
  delegated: DelegatedStep | undefined,
  nodeId: string | undefined
): string | undefined {
  return delegated !== undefined && delegated.nodeId === nodeId ? delegated.token : undefined;
}

/** A `user_response` slot as admission takes it: a worker's result ends with its trailer. */
export function withHandoffTrailer(slot: string, token: string | undefined): string {
  return token === undefined ? slot : `${slot}\n\n${HANDOFF_RESULT_HEADING}\nnode: ${token}`;
}

/** The sentence beside a request for a delegated step's answer; empty on any other step. */
export function describeHandoffTrailer(token: string | undefined): string {
  return token === undefined
    ? ''
    : ` This step is delegated, so the answer ends with the worker's block: \`${HANDOFF_RESULT_HEADING}\`, then \`node: ${token}\`.`;
}

/** A verdict trailer that names another node supplies its address. */
export function resolveVerdictTrailerNode(
  reply: string,
  current: HandoffTokenStep | undefined,
  steps: readonly HandoffTokenStep[] | undefined
): string | undefined {
  const named = parseHandoffTrailer(reply).node;
  if (named === null || (current !== undefined && handoffNodeToken(current) === named)) {
    return undefined;
  }
  return steps?.find((step) => handoffNodeToken(step) === named)?.nodeId ?? named;
}

/** The three trailer fields a worker's reply may carry, each null when absent. */
export interface ParsedHandoffTrailer {
  readonly node: string | null;
  readonly proposedGateReview: string | null;
  readonly findingsBlock: string | null;
}

const HEADING_PATTERN = new RegExp(`^#*\\s*${HANDOFF_RESULT_HEADING}\\s*$`);
const NODE_LINE_PATTERN = /^node:\s*(\S+)/m;
const FINDINGS_LINE_PATTERN = /^findings:/;

/** Index of the LAST line whose trimmed text is the (optionally `#`-prefixed) heading, or -1. */
function findLastHeadingIndex(lines: readonly string[]): number {
  let lastIndex = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line !== undefined && HEADING_PATTERN.test(line.trim())) {
      lastIndex = i;
    }
  }
  return lastIndex;
}

function extractNodeToken(trailerLines: readonly string[]): string | null {
  const match = NODE_LINE_PATTERN.exec(trailerLines.join('\n'));
  const token = match?.[1];
  return token !== undefined ? token.trim() : null;
}

function extractProposedGateReview(trailerLines: readonly string[]): string | null {
  const startIndex = trailerLines.findIndex((line) =>
    line.trimStart().startsWith(PROPOSED_GATE_REVIEW_TOKEN)
  );
  if (startIndex === -1) {
    return null;
  }
  const remainder = trailerLines.slice(startIndex + 1);
  const relativeEnd = remainder.findIndex((line) => FINDINGS_LINE_PATTERN.test(line.trim()));
  const endIndex = relativeEnd === -1 ? trailerLines.length : startIndex + 1 + relativeEnd;
  return trailerLines.slice(startIndex, endIndex).join('\n').trim();
}

function extractFindingsBlock(trailerLines: readonly string[]): string | null {
  const startIndex = trailerLines.findIndex((line) => FINDINGS_LINE_PATTERN.test(line.trim()));
  if (startIndex === -1) {
    return null;
  }
  return trailerLines.slice(startIndex).join('\n').trim();
}

/**
 * Parse a worker's reply for the `HANDOFF RESULT` trailer. The trailer starts at the LAST line
 * whose trimmed text equals the heading (a `#`-prefixed markdown heading is accepted). Absent a
 * heading, all three fields are null. `findingsBlock` is reserved — passed through unparsed
 * until contract-layer D5 lands.
 */
export function parseHandoffTrailer(reply: string): ParsedHandoffTrailer {
  const lines = reply.split('\n');
  const headingIndex = findLastHeadingIndex(lines);
  if (headingIndex === -1) {
    return { node: null, proposedGateReview: null, findingsBlock: null };
  }
  // The brief asks the worker to END with a fenced block, so the closing fence is part of a
  // conforming reply and never part of any field.
  const trailerLines = lines.slice(headingIndex + 1).filter((line) => line.trim() !== '```');
  return {
    node: extractNodeToken(trailerLines),
    proposedGateReview: extractProposedGateReview(trailerLines),
    findingsBlock: extractFindingsBlock(trailerLines),
  };
}

/** Half-open UTF-16 offsets into the original reply, never normalized text. */
interface HandoffBodyRange {
  readonly start: number;
  readonly end: number;
}

export interface HandoffBodyClassification {
  readonly kind: 'routing-only' | 'work';
  readonly envelope: HandoffBodyRange | null;
  readonly workRanges: readonly HandoffBodyRange[];
}

const FENCE_MARKER_PATTERN = /^(`{3,}|~{3,})/u;
const PROPOSED_REVIEW_ENTRY_PATTERN =
  /^-[ \t]+\S[^\r\n\u2028\u2029]*:[ \t]+(?:PASS|FAIL)[ \t]+—[ \t]+\S[^\r\n\u2028\u2029]*$/u;

/** Track only the fence containing the chosen heading; arbitrary outside work is not validated. */
function enclosingHandoffFence(lines: readonly string[], headingIndex: number): number | null {
  let opening: { index: number; marker: string } | undefined;
  for (let index = 0; index < headingIndex; index += 1) {
    const text = lines[index]?.trim() ?? '';
    const marker = FENCE_MARKER_PATTERN.exec(text)?.[0];
    if (marker === undefined) continue;
    if (opening === undefined) opening = { index, marker };
    else if (text === opening.marker) opening = undefined;
  }
  return opening?.index ?? null;
}

function handoffEnvelopeBounds(
  lines: readonly string[],
  headingIndex: number
): { firstLine: number; fieldsEnd: number; lastLine: number } | null {
  const opening = enclosingHandoffFence(lines, headingIndex);
  if (opening === null) {
    return { firstLine: headingIndex, fieldsEnd: lines.length, lastLine: lines.length - 1 };
  }
  if (
    lines[opening]?.trim() !== '```' ||
    lines.slice(opening + 1, headingIndex).some((line) => line.trim().length > 0)
  )
    return null;
  const closing = lines.findIndex((line, index) => index > headingIndex && line.trim() === '```');
  return closing === -1 ? null : { firstLine: opening, fieldsEnd: closing, lastLine: closing };
}

function completeHandoffBodyFields(lines: readonly string[]): boolean {
  const fields = lines.map((line) => line.trim()).filter((line) => line.length > 0);
  const nodeLine = fields[0];
  if (nodeLine === undefined || /[\r\u2028\u2029]/u.test(nodeLine)) return false;
  const node = NODE_LINE_PATTERN.exec(nodeLine);
  if (node?.[0] !== nodeLine) return false;
  if (fields.length === 1) return true;
  return (
    fields[1] === PROPOSED_GATE_REVIEW_TOKEN &&
    fields.length > 2 &&
    fields.slice(2).every((line) => PROPOSED_REVIEW_ENTRY_PATTERN.test(line))
  );
}

function originalHandoffLineStarts(lines: readonly string[]): number[] {
  const starts: number[] = [];
  let offset = 0;
  for (const line of lines) {
    starts.push(offset);
    offset += line.length + 1;
  }
  return starts;
}

/** Only a complete metadata envelope with no outside work exempts a supplied string's body. */
export function classifyHandoffBody(reply: string): HandoffBodyClassification {
  const wholeWork: HandoffBodyClassification = {
    kind: 'work',
    envelope: null,
    workRanges: [{ start: 0, end: reply.length }],
  };
  const lines = reply.split('\n');
  const headingIndex = findLastHeadingIndex(lines);
  if (headingIndex === -1) return wholeWork;
  const bounds = handoffEnvelopeBounds(lines, headingIndex);
  if (
    bounds === null ||
    !completeHandoffBodyFields(lines.slice(headingIndex + 1, bounds.fieldsEnd))
  ) {
    return wholeWork;
  }
  const starts = originalHandoffLineStarts(lines);
  const envelope = {
    start: starts[bounds.firstLine] ?? 0,
    end: Math.min(
      (starts[bounds.lastLine] ?? 0) + (lines[bounds.lastLine]?.length ?? 0) + 1,
      reply.length
    ),
  };
  const workRanges = [
    { start: 0, end: envelope.start },
    { start: envelope.end, end: reply.length },
  ].filter((range) => reply.slice(range.start, range.end).trim().length > 0);
  return { kind: workRanges.length === 0 ? 'routing-only' : 'work', envelope, workRanges };
}

/** The single classification both public projections read. */
interface HandoffClassification {
  readonly reason: HandoffEvidenceReason;
  /** The token the reply actually named, when it named one at all. */
  readonly found: string | null;
}

/**
 * Classify a reply against the token the brief printed. ONE parse, ONE ordering of the three
 * failure shapes — {@link resolveHandoffEvidenceReason} and {@link resolveHandoffEvidence} are
 * both projections of this, so the recorded reason and the refusal can never disagree.
 */
function classifyHandoffReply(expectedToken: string, reply: string): HandoffClassification {
  if (findLastHeadingIndex(reply.split('\n')) === -1) {
    return { reason: 'trailer', found: null };
  }
  const trailer = parseHandoffTrailer(reply);
  if (trailer.node === null) {
    return { reason: 'node-line', found: null };
  }
  if (trailer.node !== expectedToken) {
    return { reason: 'node-mismatch', found: trailer.node };
  }
  return { reason: 'ok', found: trailer.node };
}

/**
 * The reason a delegated step's resume was (or was not) acceptable — the value recorded on the
 * step's execution record, independent of the mode in force.
 *
 * `undefined` when the step was not delegated: the fact does not exist, and the writer binds
 * NULL. Every delegated step gets one of the four reasons, including `ok`, which is the half the
 * retired S8 boolean could not express — it was `undefined` for a delegated step with no gates,
 * so "nothing to say" and "nothing observed" shared one spelling.
 */
export function resolveHandoffEvidenceReason(input: {
  delegated: boolean | undefined;
  expectedToken: string;
  reply: string;
}): HandoffEvidenceReason | undefined {
  if (input.delegated !== true) {
    return undefined;
  }
  return classifyHandoffReply(input.expectedToken, input.reply).reason;
}

/** Whether a resume carried the handoff evidence a configured mode requires. */
export type HandoffEvidence =
  | { kind: 'ok' }
  | {
      kind: 'missing';
      expected: string;
      missing: 'trailer' | 'node-line' | 'node-mismatch';
      found: string | null;
    };

/**
 * Decide whether a resume's reply satisfies the handoff contract for a delegated step.
 *
 * The REFUSAL projection of {@link resolveHandoffEvidenceReason}'s classification: not
 * delegated, or mode `advisory`, or reason `ok` → `{ kind: 'ok' }`; any other reason under
 * `required` → `missing`, carrying the reason and the token the reply named (null when it named
 * none). The classification itself is shared, so a run recorded `node-mismatch` is exactly a run
 * that would have been refused under `required`.
 */
export function resolveHandoffEvidence(input: {
  delegated: boolean | undefined;
  mode: HandoffEvidenceMode;
  expectedToken: string;
  reply: string;
}): HandoffEvidence {
  if (input.delegated !== true || input.mode === 'advisory') {
    return { kind: 'ok' };
  }
  const classification = classifyHandoffReply(input.expectedToken, input.reply);
  if (classification.reason === 'ok') {
    return { kind: 'ok' };
  }
  return {
    kind: 'missing',
    expected: input.expectedToken,
    missing: classification.reason,
    found: classification.found,
  };
}

/** What the resume was missing, in the words a client sees. */
const HANDOFF_MISSING_PHRASE: Readonly<
  Record<Extract<HandoffEvidence, { kind: 'missing' }>['missing'], string>
> = {
  trailer: 'trailer',
  'node-line': 'node line',
  'node-mismatch': 'matching node',
};

/**
 * The refusal a client reads when a delegated node's resume carries no acceptable trailer.
 *
 * Presentation only — every fact in it comes from the `missing` verdict this receives. Only a
 * resume that carries a reply reaches it: an empty one is admitted before classification (R19).
 */
export function describeMissingHandoffEvidence(
  evidence: Extract<HandoffEvidence, { kind: 'missing' }>
): string {
  return [
    `❌ Delegated node ${evidence.expected}: the resume carries no ` +
      `${HANDOFF_MISSING_PHRASE[evidence.missing]} (found: ${evidence.found ?? 'nothing'}). ` +
      `End the worker's reply with:`,
    '```',
    HANDOFF_RESULT_HEADING,
    `node: ${evidence.expected}`,
    '```',
    'Resubmit with chain_id and user_response containing that block.',
  ].join('\n');
}

/**
 * Result contract closing section (R-2 continuation — worker proposes, parent ratifies). Carries
 * the plain-text instruction and worker-boundary line `buildResultContractSection` used to own,
 * then instructs the worker to end its reply with a fenced `HANDOFF RESULT` block: the node
 * token is how the server matches a resume back to the node it belongs to
 * ({@link resolveHandoffEvidence} is the reader). Gate lines render inside that same block only
 * when the step carries gates; `findings:` is reserved and never rendered here.
 */
export function buildHandoffResultSection(token: string, hasGates: boolean): string {
  const parts = [
    '### Result Contract',
    '',
    'Return your complete work product as plain text — it becomes the chain’s step output verbatim.',
    '',
    'You are the worker for this one step. Do not call `prompt_engine` or any other chain tool, and do not put chain metadata or tool calls in your reply — the orchestrating agent owns the run and resumes it with your text.',
    '',
    hasGates
      ? 'End your reply with this exact block — `node` is how the server matches your result back to this step, followed by a proposed self-review: PROPOSED only; the orchestrating agent reviews and may override before submitting the actual verdict:'
      : 'End your reply with this exact block — `node` is how the server matches your result back to this step:',
    '',
    '```',
    HANDOFF_RESULT_HEADING,
    `node: ${token}`,
  ];
  if (hasGates) {
    parts.push(
      PROPOSED_GATE_REVIEW_TOKEN,
      '- [gate 1 name]: PASS|FAIL — <one-line rationale>',
      '- [gate 2 name]: PASS|FAIL — <one-line rationale>'
    );
  }
  parts.push('```');
  return parts.join('\n');
}
