// @lifecycle canonical - Handler for reading the append-only execution ledger.

import { ActionHandler } from '../core/action-handler-base.js';

import type { ExecutionRecordStore } from '#modules/chains/execution-record-store.js';
import type {
  ExecutionRecord,
  GateVerdictSummary,
  RunEndCause,
} from '#shared/types/chain-execution.js';
import type { ToolResponse } from '#shared/types/index.js';

import { resolveFrozenReviewDefinition } from '#engine/execution/pipeline/decisions/gates/frozen-review-definitions.js';
import {
  classifySemanticReportAcceptance,
  isGateBypass,
  isLegacyUnverifiedAcceptance,
} from '#engine/gates/services/gate-verdict-summary.js';
import { formatAttempt } from '#shared/utils/attempt-number.js';
import { describeSkipCause, skipCauseOf } from '#shared/utils/skip-sentences.js';

/**
 * The record of how one run ended. A `failed` run-level record is a call that failed, and the run
 * may go on, so only completion and cancellation count.
 */
function endOfRun(historical: readonly ExecutionRecord[]): ExecutionRecord | undefined {
  return historical
    .filter(
      (record) =>
        record.nodeId === undefined &&
        record.stepNumber === undefined &&
        (record.status === 'completed' || record.status === 'cancelled')
    )
    .at(-1);
}

/**
 * The rows of one run among those a chain id has named (ids are used again after `clear` or a
 * restart), the newest by what it last recorded, and the session ids of the others. A session id
 * names one run already. PURE.
 */
function newestRun(latest: readonly ExecutionRecord[]): {
  readonly sessionId: string;
  readonly records: readonly ExecutionRecord[];
  readonly others: readonly string[];
} {
  const newest = latest.reduce((a, b) => (b.executionId > a.executionId ? b : a));
  const { sessionId } = newest;
  return {
    sessionId,
    records: latest.filter((record) => record.sessionId === sessionId),
    others: [...new Set(latest.map((record) => record.sessionId))].filter((id) => id !== sessionId),
  };
}

/** A `Record`, so a new way for a run to end does not compile until it has words. */
const END_CAUSE_WORDS: Record<RunEndCause, string> = {
  abort: 'stopped by `gate_action:"abort"`',
  clear: 'removed by `session` `clear`',
  idle: 'removed by the idle cleanup',
  'run-limit': 'removed as the oldest run over the limit kept per chain',
  'server-stopped': 'removed at the next server start, its server having stopped',
};

/**
 * `, <what ended it>` for a row that says so; a row written before causes were kept says nothing.
 * A row a later release wrote may carry a cause with no words here, printed as stored.
 */
function describeEndCause(record: ExecutionRecord): string {
  const cause = record.evidence?.endedBy;
  if (cause === undefined) return '';
  const words: Partial<Record<string, string>> = END_CAUSE_WORDS;
  return `, ${words[cause] ?? cause}`;
}

/**
 * Reader for `execution_records`, the append-only chain execution ledger.
 *
 * The ledger is written by pipeline stages 18 and 21. The `v_execution_status` view cannot
 * serve as its reader: it selects FROM `chain_sessions`, which is deleted per-PID at cleanup.
 */
export class ExecutionHistoryActionHandler extends ActionHandler {
  async execute(args: Record<string, unknown>): Promise<ToolResponse> {
    const store = this.context.executionRecordStore;

    if (store === undefined) {
      return this.createMinimalSystemResponse(
        '⚠️ **Execution Ledger Not Available**\n\n' +
          'The execution record store is not wired. This occurs when the server started without a database.',
        'execution_history_error'
      );
    }

    const operation = (args['operation'] as string | undefined) ?? 'list';

    switch (operation) {
      case 'list':
        return this.listRecent(store, args);
      case 'steps':
        return this.listLatestPerStep(store, args);
      default:
        throw new Error(
          `Unknown execution_history operation: ${operation}. Valid operations: list, steps`
        );
    }
  }

  /**
   * One run's steps, each at its LATEST record (P4.118).
   *
   * `list` renders the whole series, so a step answered on one call and graded on the next
   * shows `completed` above its verdict and a reader has to know which row wins. This resolves
   * it: one line per step, the newest row's status and gate verdicts.
   */
  private listLatestPerStep(
    store: ExecutionRecordStore,
    args: Record<string, unknown>
  ): ToolResponse {
    const runId = args['session_id'];
    if (typeof runId !== 'string' || runId.trim() === '') {
      throw new Error(
        'execution_history operation "steps" needs session_id: the session id or chain id of one run'
      );
    }

    const found = store.queryLatestPerStep(runId, this.context.requestScope);
    if (found.length === 0) {
      return this.createMinimalSystemResponse(
        `📭 **No Step Records**\n\nNo step of \`${runId}\` has been recorded for this scope.`,
        'execution_history_steps'
      );
    }

    const { sessionId, records, others } = newestRun(found);
    const lines = [`📜 **Steps of \`${runId}\`** (latest record per step)`, ''];
    if (others.length > 0) {
      lines.push(
        `${others.length} earlier run(s) had this id too. This is the newest; ask for another by its session id: ${others.map((id) => `\`${id}\``).join(', ')}.`,
        ''
      );
    }
    const historical = store.queryBySession(sessionId, this.context.requestScope);
    const latestGates = latestGateFacts(historical);
    const ended = endOfRun(historical);
    if (ended !== undefined) {
      const cause = describeEndCause(ended);
      lines.push(`Run ended: ${statusIcon(ended.status)} \`${ended.status}\`${cause}`, '');
    }
    for (const record of records) {
      const step = stepName(record) ?? 'step ?';
      const prompt = record.promptId !== undefined ? ` · ${record.promptId}` : '';
      lines.push(
        `- ${statusIcon(record.status)} \`${record.status}\` ${step}${prompt}${skipNote(record)}`
      );
      lines.push(...formatLatestGateFacts(record, latestGates));
    }
    return this.createMinimalSystemResponse(lines.join('\n'), 'execution_history_steps');
  }

  /**
   * Most recent ledger entries for the caller's scope, newest first.
   *
   * `limit` is passed through to `queryRecent`, which clamps it — the ledger has no
   * retention policy yet, so an unbounded read is a real possibility to guard against.
   */
  private listRecent(store: ExecutionRecordStore, args: Record<string, unknown>): ToolResponse {
    const limit = typeof args['limit'] === 'number' ? args['limit'] : undefined;
    const records = store.queryRecent(limit, this.context.requestScope);

    if (records.length === 0) {
      return this.createMinimalSystemResponse(
        '📭 **No Execution History**\n\nNo chain executions have been recorded for this scope yet.',
        'execution_history_list'
      );
    }

    return this.createMinimalSystemResponse(formatRecords(records), 'execution_history_list');
  }
}

/** Terminal statuses, listed so the summary can separate finished runs from live ones. */
const TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled', 'skipped']);

/** Render the ledger page as markdown, grouped by session, newest session first. */
function formatRecords(records: readonly ExecutionRecord[]): string {
  const bySession = new Map<string, ExecutionRecord[]>();
  for (const record of records) {
    const existing = bySession.get(record.sessionId);
    if (existing === undefined) {
      bySession.set(record.sessionId, [record]);
    } else {
      existing.push(record);
    }
  }

  const unterminated = records.filter((r) => !TERMINAL_STATUSES.has(r.status)).length;

  const lines: string[] = [
    `📜 **Execution History** (${records.length} record(s) across ${bySession.size} session(s))`,
    '',
  ];

  if (unterminated > 0) {
    lines.push(
      `_${unterminated} record(s) are not in a terminal state: a step rendered or held for a review or check, a run in flight, or a run from before terminal records._`,
      ''
    );
  }

  for (const [sessionId, sessionRecords] of bySession) {
    lines.push(...formatSessionRecords(sessionId, sessionRecords));
  }

  return lines.join('\n');
}

function formatSessionRecords(sessionId: string, records: readonly ExecutionRecord[]): string[] {
  const newest = records[0];
  if (newest === undefined) return [];
  const chainLabel = newest.chainId !== undefined ? ` \`${newest.chainId}\`` : '';
  const lines = [`### ${statusIcon(newest.status)} ${sessionId}${chainLabel}`];
  // Telemetry rides the run-level record, which a step's later record can follow.
  const measured = records.find((record) => record.stepsPlanned !== undefined) ?? newest;
  const telemetry = formatTelemetryLine(measured, records);
  if (telemetry !== undefined) lines.push(telemetry);
  for (const record of records) lines.push(...formatRecordLines(record));
  lines.push('');
  return lines;
}

function formatRecordLines(record: ExecutionRecord): string[] {
  const step = stepName(record) ?? 'chain';
  const prompt = record.promptId !== undefined ? ` · ${record.promptId}` : '';
  // A run's own row marks a moment, not a stretch of work.
  const elapsed =
    record.completedAt !== undefined &&
    record.stepNumber !== undefined &&
    record.status !== 'skipped'
      ? ` · ${record.completedAt - record.startedAt}ms`
      : '';
  const error = record.errorMessage !== undefined ? ` · ⚠️ ${record.errorMessage}` : '';
  const cause = describeEndCause(record);
  return [
    `- \`${record.status}\` ${step}${prompt} · ${new Date(record.recordedAt).toISOString()}${elapsed}${skipNote(record)}${error}${cause}`,
    ...formatGateVerdictLines(record),
  ];
}

/**
 * A step as the replies name it, by number and id. The number is the place it held when the row was
 * written, which another step can hold later in the run; the id stays its own.
 */
function stepName({ stepNumber, nodeId }: ExecutionRecord): string | undefined {
  if (stepNumber === undefined) return undefined;
  return `step ${stepNumber}${nodeId === undefined ? '' : ` \`${nodeId}\``}`;
}

/** By what means a step was passed over, and what the client said, on the row that records it. */
function skipNote({ evidence }: ExecutionRecord): string {
  const cause = skipCauseOf(evidence);
  if (cause === undefined) return '';
  const said = evidence?.reason === undefined ? '' : `: ${evidence.reason}`;
  return ` · ${describeSkipCause(cause)}${said}`;
}

interface RecordedGateFact {
  readonly record: ExecutionRecord;
  readonly summary: GateVerdictSummary;
}

function gateFactKey(record: ExecutionRecord, gateId: string): string {
  return JSON.stringify([record.sessionId, record.nodeId ?? record.stepNumber, gateId]);
}

/** Creation order, not an old target's timestamp, selects the latest known gate fact. */
function latestGateFacts(
  records: readonly ExecutionRecord[]
): ReadonlyMap<string, RecordedGateFact> {
  const latest = new Map<string, RecordedGateFact>();
  for (const record of records) {
    for (const summary of record.gateVerdicts) {
      const key = gateFactKey(record, summary.gateId);
      const previous = latest.get(key);
      if (previous === undefined || previous.record.executionId < record.executionId)
        latest.set(key, { record, summary });
    }
  }
  return latest;
}

function formatLatestGateFacts(
  record: ExecutionRecord,
  latest: ReadonlyMap<string, RecordedGateFact>
): string[] {
  const facts = [...latest.values()].filter(
    (fact) =>
      fact.record.sessionId === record.sessionId &&
      (fact.record.nodeId ?? fact.record.stepNumber) === (record.nodeId ?? record.stepNumber)
  );
  if (facts.length === 0) return [];
  const lines = [
    '  Latest-known gate facts (historical; not a grade of a newer empty row or target):',
  ];
  for (const fact of facts) {
    lines.push(...formatGateSummaryLines(fact.summary));
    lines.push(
      `    Recorded at ${new Date(fact.summary.timestamp).toISOString()} · record \`${fact.record.executionId}\``
    );
  }
  return lines;
}

/**
 * One indented line per gate the reviewer graded on this record, or nothing at all.
 *
 * Empty for every record whose `gateVerdicts` is `[]` — which until P4.76 was every record
 * ever written, so an existing ledger reads byte-identical and a new one gains the detail.
 * The gate id is what makes a row actionable: `gates fired 3 (retries 1)` on the summary line
 * says a review happened, never which gate held the run up.
 */
function formatGateVerdictLines(record: ExecutionRecord): string[] {
  return record.gateVerdicts.flatMap(formatGateSummaryLines);
}

function formatGateSummaryLines(summary: GateVerdictSummary): string[] {
  const bypass = isGateBypass(summary);
  const icon = bypass
    ? '↪'
    : summary.tier === 'reminder'
      ? '≡'
      : summary.verdict === 'PASS'
        ? '✓'
        : '✗';
  const attempt = formatLedgerAttempt(summary, bypass);
  const rationale =
    summary.rationale !== undefined && summary.rationale.length > 0
      ? ` — ${summary.rationale}`
      : '';
  return [
    `  - ${icon} \`${summary.gateId}\` ${bypass ? 'BYPASS' : summary.verdict}${attempt}${rationale}`,
    ...formatAcceptanceFacts(summary),
    ...formatReviewClaims(summary),
  ];
}

/**
 * The attempt a ledger line names, 1-based like every other attempt render. A PASS/FAIL
 * summary stores the review's CONSUMED count at grading, so the graded attempt is one more; a
 * BYPASS stores the exhausted review's spent count, which is the last attempt the skip followed.
 */
function formatLedgerAttempt(summary: GateVerdictSummary, bypass: boolean): string {
  if (summary.attempt === undefined) return '';
  return bypass
    ? ` (after ${formatAttempt(summary.attempt, summary.bypassReview?.maxAttempts)})`
    : ` (${formatAttempt(summary.attempt + 1)})`;
}

function formatAcceptanceFacts(summary: GateVerdictSummary): string[] {
  const lines: string[] = [];
  if (summary.disposition !== undefined) lines.push(`    Disposition: ${summary.disposition}`);
  if (isGateBypass(summary)) return lines;
  if (summary.tier === 'reminder')
    lines.push('    Reminder attestation: self-declared, not graded.');
  else if (isLegacyUnverifiedAcceptance(summary)) {
    lines.push('    Verdict-only acceptance: no recorded semantic or tool component.');
  }
  const semantic = summary.semanticResult;
  if (semantic !== undefined) {
    const acceptance = classifySemanticReportAcceptance(semantic);
    lines.push(`    Semantic report contract: ${acceptance} (not model accuracy)`);
    lines.push(
      `    Criterion states: ${semantic.criteria.map((criterion) => `${criterion.criterion_id}: ${criterion.state}`).join('; ')}`
    );
  }
  if (summary.toolChecks !== undefined) {
    lines.push(
      `    Recorded tool checks: ${summary.toolChecks.map((check) => `${check.passed ? 'passed' : 'not passed'} — ${check.summary}`).join('; ')}`
    );
    lines.push(
      '    Attempted execution and exit status: unavailable; not-passed may include did-not-run.'
    );
  }
  return lines;
}

function formatReviewClaims(summary: GateVerdictSummary): string[] {
  const lines: string[] = [];
  if (summary.reportedVerdict !== undefined)
    lines.push(
      `    Reported verdict: ${summary.reportedVerdict} — ${summary.reportedRationale ?? ''}`
    );
  if (summary.reportedReview !== undefined)
    lines.push(
      `    Reported group: ${summary.reportedReview.overall} — ${summary.reportedReview.rationale}`
    );
  if (summary.reviewBinding !== undefined)
    lines.push(`    Server review binding: ${JSON.stringify(summary.reviewBinding)}`);
  if (summary.evaluation !== undefined)
    lines.push(`    Reported binding: ${JSON.stringify(summary.evaluation.binding)}`);
  const requested =
    summary.requestedEvaluation ??
    (summary.bypassReview?.semanticContext === undefined
      ? undefined
      : resolveFrozenReviewDefinition(summary.bypassReview.semanticContext, summary.gateId)
          ?.definition['evaluation']);
  if (requested !== undefined) lines.push(`    Requested evaluation: ${JSON.stringify(requested)}`);
  if (
    summary.semanticResult !== undefined ||
    summary.evaluation !== undefined ||
    requested !== undefined
  ) {
    lines.push(
      `    Client reviewer claim: ${JSON.stringify(summary.evaluation?.reviewer ?? { provenance: 'unknown' })}`
    );
    lines.push('    Host-observed reviewer: unknown; human verification: unknown.');
  }
  return lines;
}

/**
 * Render the run's record-only telemetry for one session group, or `undefined` when the
 * newest record carries none — non-terminal runs and rows written before these columns
 * existed both land there, and both should degrade to the previous output rather than to a
 * line of zeroes.
 *
 * `executed` is counted here rather than read from a column or from `v_execution_history`:
 * it is fully reconstructible from the rows already returned, and that view has no code
 * readers, so a column on it would be a second implementation nothing consumes. The count is
 * over the page `queryRecent` returned, so a truncated page reports what it can see.
 *
 * Display formatting only — no weighting, no score, nothing downstream branches on
 * these numbers (master decision D4).
 */
function formatTelemetryLine(
  newest: ExecutionRecord,
  sessionRecords: readonly ExecutionRecord[]
): string | undefined {
  const { stepsPlanned, gatesFired, gateRetries, unknownsOpened, unknownsClosed } = newest;
  if (
    stepsPlanned === undefined &&
    gatesFired === undefined &&
    gateRetries === undefined &&
    unknownsOpened === undefined &&
    unknownsClosed === undefined
  ) {
    return undefined;
  }

  const stepsExecuted = new Set(
    sessionRecords
      .filter((record) => record.stepNumber !== undefined && record.status !== 'skipped')
      .map((record) => record.nodeId ?? record.stepNumber)
  ).size;

  // Mutation counters render only when a mutation happened: an unmutated run's line stays
  // byte-identical to its pre-P4 shape, and zeroes are not reported as if they were news.
  const mutations =
    (newest.nodesInserted ?? 0) > 0 || (newest.nodesSkipped ?? 0) > 0
      ? ` · nodes inserted ${newest.nodesInserted ?? 0} / skipped ${newest.nodesSkipped ?? 0}`
      : '';

  // Same conditional shape as the line above, and for the same reason: an uninterrupted run's
  // summary stays byte-identical to its pre-D-8 form rather than gaining two zeroes.
  const interrupts =
    (newest.interruptsRaised ?? 0) > 0 || (newest.remaindersAccepted ?? 0) > 0
      ? ` · interrupts ${newest.interruptsRaised ?? 0} / remainders ${newest.remaindersAccepted ?? 0}`
      : '';

  return (
    `_planned ${stepsPlanned ?? 0} / executed ${stepsExecuted}` +
    ` · gates fired ${gatesFired ?? 0} (retries ${gateRetries ?? 0})` +
    ` · unknowns opened ${unknownsOpened ?? 0} / closed ${unknownsClosed ?? 0}` +
    `${mutations}${interrupts}_`
  );
}

function statusIcon(status: string): string {
  switch (status) {
    case 'completed':
      return '✅';
    case 'failed':
      return '❌';
    case 'cancelled':
      return '🚫';
    case 'input_required':
      return '⏸️';
    case 'skipped':
      return '⏭️';
    default:
      return '⏳';
  }
}
