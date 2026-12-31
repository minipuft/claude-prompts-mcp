// @lifecycle canonical - Abstract base class for system_control action handlers.

import type { FrameworkManager } from '#engine/frameworks/framework-manager.js';
import type { FrameworkStateStore } from '#engine/frameworks/framework-state-store.js';
import type { GateStateStore } from '#engine/gates/gate-state-store.js';
import type { ExecutionRecord, GateVerdictSummary } from '#shared/types/chain-execution.js';
import type {
  StateStoreOptions,
  ConfigManager,
  Logger,
  ToolResponse,
} from '#shared/types/index.js';
import type { SystemControlContext } from './types.js';

import {
  classifySemanticReportAcceptance,
  isGateBypass,
  isLegacyUnverifiedAcceptance,
} from '#engine/gates/services/gate-verdict-summary.js';
import { isEndedStanding, runStandingOf } from '#shared/types/chain-session.js';

export interface GateOutcomeTally {
  passed: number;
  failed: number;
  bypassed: number;
  reminderAttestations: number;
  semanticReportAcceptance: { accepted: number; rejected: number; invalid: number };
  recordedToolChecks: { passed: number; notPassed: number };
  legacyUnverifiedAcceptance: { passed: number; failed: number };
  dispositions: { held: number; advisoryCleared: number; informationalCleared: number };
}

/** What one scoped page of the execution ledger says; acceptance is not model accuracy. */
export interface LedgerTally {
  records: number;
  /** Distinct steps that ran; `completed` and `held` count them by latest record. */
  steps: number;
  /** Steps the run passed over. They never ran, so no other figure counts them or their gates. */
  skipped: number;
  completed: number;
  held: number;
  failed: number;
  averageDurationMs: number;
  reviewedRecords: number;
  attestations: number;
  byGate: Map<string, GateOutcomeTally>;
}

function emptyGateTally(): GateOutcomeTally {
  return {
    passed: 0,
    failed: 0,
    bypassed: 0,
    reminderAttestations: 0,
    semanticReportAcceptance: { accepted: 0, rejected: 0, invalid: 0 },
    recordedToolChecks: { passed: 0, notPassed: 0 },
    legacyUnverifiedAcceptance: { passed: 0, failed: 0 },
    dispositions: { held: 0, advisoryCleared: 0, informationalCleared: 0 },
  };
}

function foldGateOutcome(verdict: GateVerdictSummary, gate: GateOutcomeTally): void {
  if (isGateBypass(verdict)) {
    gate.bypassed += 1;
    return; // Contextual bypassReview.checkResults belong to older attempts, never this action.
  }
  foldDisposition(verdict.disposition, gate.dispositions);
  const tools = verdict.toolChecks ?? [];
  const semantic = verdict.semanticResult;
  if (verdict.tier === 'reminder') {
    gate.reminderAttestations += 1;
    if (semantic === undefined && tools.length === 0) return;
  }
  if (verdict.verdict === 'PASS') gate.passed += 1;
  if (verdict.verdict === 'FAIL') gate.failed += 1;
  foldSemanticReport(semantic, gate.semanticReportAcceptance);
  for (const tool of tools) {
    if (tool.passed) gate.recordedToolChecks.passed += 1;
    else gate.recordedToolChecks.notPassed += 1;
  }
  foldLegacyAcceptance(verdict, gate);
}

function foldDisposition(
  disposition: GateVerdictSummary['disposition'],
  tally: GateOutcomeTally['dispositions']
): void {
  if (disposition === 'held') tally.held += 1;
  if (disposition === 'advisory-cleared') tally.advisoryCleared += 1;
  if (disposition === 'informational-cleared') tally.informationalCleared += 1;
}

function foldSemanticReport(
  result: GateVerdictSummary['semanticResult'],
  tally: GateOutcomeTally['semanticReportAcceptance']
): void {
  if (result === undefined) return;
  tally[classifySemanticReportAcceptance(result)] += 1;
}

function foldLegacyAcceptance(verdict: GateVerdictSummary, gate: GateOutcomeTally): void {
  if (!isLegacyUnverifiedAcceptance(verdict)) return;
  if (verdict.verdict === 'PASS') gate.legacyUnverifiedAcceptance.passed += 1;
  if (verdict.verdict === 'FAIL') gate.legacyUnverifiedAcceptance.failed += 1;
}

function foldVerdicts(record: ExecutionRecord, tally: LedgerTally): void {
  if (record.gateVerdicts.length === 0) return;
  tally.reviewedRecords += 1;
  for (const verdict of record.gateVerdicts) {
    const gate = tally.byGate.get(verdict.gateId) ?? emptyGateTally();
    foldGateOutcome(verdict, gate);
    tally.byGate.set(verdict.gateId, gate);
    if (verdict.tier === 'reminder' && !isGateBypass(verdict)) tally.attestations += 1;
  }
}

/**
 * Each step's latest record. A step has several (`working`, then what became of it), so counting
 * records counts one step more than once and counts a step held after its answer as done.
 * `records` is newest first, as `queryRecent` returns it, so the first seen is the latest.
 */
function latestPerStep(records: readonly ExecutionRecord[]): ExecutionRecord[] {
  const latest = new Map<string, ExecutionRecord>();
  for (const record of records) {
    const step = record.nodeId ?? record.stepNumber;
    if (step === undefined) continue; // a record of the whole run
    const key = JSON.stringify([record.sessionId, step]);
    if (!latest.has(key)) latest.set(key, record);
  }
  return [...latest.values()];
}

/** Pure fold over an already-scoped page of records — the whole derivation, in one place. */
function foldLedger(
  page: readonly ExecutionRecord[],
  isOpenRun: (record: ExecutionRecord) => boolean
): LedgerTally {
  const records = page.filter((record) => record.status !== 'skipped');
  const tally: LedgerTally = {
    records: records.length,
    steps: 0,
    skipped: page.length - records.length, // a passed-over step has one row
    completed: 0,
    held: 0,
    failed: 0,
    averageDurationMs: 0,
    reviewedRecords: 0,
    attestations: 0,
    byGate: new Map(),
  };

  const steps = latestPerStep(records);
  tally.steps = steps.length;
  tally.completed = steps.filter((record) => record.status === 'completed').length;
  // A run that was cancelled or cleared holds nothing: there is no call left to release it.
  tally.held = steps.filter(
    (record) => record.status === 'input_required' && isOpenRun(record)
  ).length;

  for (const record of records) foldVerdicts(record, tally);

  tally.failed = countFailures(records, steps);
  tally.averageDurationMs = averageDurationMs(steps);
  return tally;
}

/**
 * Failed steps, plus each failed call whose run has no failed step: a run that failed as it
 * started closes its steps as failed, and that is one failure, not two. PURE.
 */
function countFailures(
  records: readonly ExecutionRecord[],
  steps: readonly ExecutionRecord[]
): number {
  const failedSteps = steps.filter((record) => record.status === 'failed');
  const counted = new Set(failedSteps.map((record) => record.sessionId));
  const calls = records.filter(
    (record) =>
      record.status === 'failed' &&
      record.nodeId === undefined &&
      record.stepNumber === undefined &&
      !counted.has(record.sessionId)
  );
  return failedSteps.length + calls.length;
}

/** How long a completed step took, on average: shown to done. Held and ended steps are not done. */
function averageDurationMs(steps: readonly ExecutionRecord[]): number {
  const durations = steps.flatMap((record) =>
    record.status === 'completed' && record.completedAt !== undefined
      ? [record.completedAt - record.startedAt]
      : []
  );
  if (durations.length === 0) return 0;
  return durations.reduce((total, duration) => total + duration, 0) / durations.length;
}

/**
 * Base class for system_control action handlers.
 *
 * Provides typed access to shared context and formatting helpers.
 */
export abstract class ActionHandler {
  constructor(protected readonly context: SystemControlContext) {}
  abstract execute(args: any): Promise<ToolResponse>;

  // ── Convenience getters ──────────────────────────────────────────────

  protected get logger(): Logger {
    return this.context.logger;
  }
  protected get startTime(): number {
    return this.context.startTime;
  }
  protected get frameworkManager(): FrameworkManager | undefined {
    return this.context.frameworkManager;
  }
  protected get frameworkStateStore(): FrameworkStateStore | undefined {
    return this.context.frameworkStateStore;
  }
  protected get gateStateStore(): GateStateStore | undefined {
    return this.context.gateStateStore;
  }
  protected get configManager(): ConfigManager | undefined {
    return this.context.configManager;
  }
  protected get onRestart(): ((reason: string) => Promise<void>) | undefined {
    return this.context.onRestart;
  }
  protected get requestScope(): StateStoreOptions | undefined {
    return this.context.requestScope;
  }

  // ── Shared response helpers ──────────────────────────────────────────

  protected createMinimalSystemResponse(text: string, action: string): ToolResponse {
    return this.context.createMinimalSystemResponse(text, action);
  }

  // ── Formatting utilities ─────────────────────────────────────────────

  /**
   * Every per-workspace figure `system_control` reports, from one pass over the execution ledger
   * filtered to the request's scope.
   *
   * One derivation and one query on purpose. Before P4.87 the gate tally read the ledger with
   * this scope while every other figure in the same reply read a process-wide in-memory object,
   * so one reply mixed two populations — and Gate Adoption Rate divided one by the other. A
   * second running counter would drift from the ledger on restart anyway: the counter is in
   * memory, the ledger is not.
   *
   * `queryRecent` pages (default 50, hard ceiling 500), so these are counts over the most recent
   * page, not over all time. Callers say so when they render them.
   */
  protected tallyLedger(): LedgerTally {
    const records = this.context.executionRecordStore?.queryRecent(undefined, this.requestScope);
    return foldLedger(records ?? [], (record) => this.isOpenRun(record));
  }

  /** Whether the run that wrote `record` is still kept and not ended. Reads without promoting it. */
  private isOpenRun(record: ExecutionRecord): boolean {
    const store = this.context.chainSessionStore;
    if (store === undefined || record.chainId === undefined) return true;
    const run = store.getSessionByChainIdentifier(record.chainId, {
      ...this.requestScope,
      includeDormant: true,
      promoteDormant: false,
    });
    return run?.sessionId === record.sessionId && !isEndedStanding(runStandingOf(run));
  }

  protected formatUptime(uptime: number): string {
    const seconds = Math.floor(uptime / 1000);
    const minutes = Math.floor(seconds / 60);
    const hours = Math.floor(minutes / 60);
    const days = Math.floor(hours / 24);

    if (days > 0) return `${days}d ${hours % 24}h ${minutes % 60}m`;
    if (hours > 0) return `${hours}h ${minutes % 60}m`;
    if (minutes > 0) return `${minutes}m ${seconds % 60}s`;
    return `${seconds}s`;
  }

  protected formatExecutionTime(time: number): string {
    return `${Math.round(time)}ms`;
  }

  protected formatBytes(bytes: number): string {
    const units = ['B', 'KB', 'MB', 'GB'];
    let value = bytes;
    let unitIndex = 0;
    while (value >= 1024 && unitIndex < units.length - 1) {
      value /= 1024;
      unitIndex++;
    }
    return `${Math.round(value * 100) / 100}${units[unitIndex]}`;
  }
}
