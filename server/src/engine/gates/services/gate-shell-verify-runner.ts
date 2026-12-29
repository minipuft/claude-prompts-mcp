// @lifecycle canonical - Runs shell_verify criteria for gates during gate review.
/**
 * Gate Shell Verify Runner
 *
 * Thin service that loads gate definitions, filters for `shell_verify` criteria,
 * executes each via ShellVerifyExecutor, and returns structured results.
 *
 * Used by GateReviewStage to surface actual command output (test failures,
 * lint errors) in the gate review feedback — instead of generic "review your work".
 */

import { existsSync } from 'node:fs';
import * as path from 'node:path';

import { getShellPreset } from '../config/shell-preset-loader.js';
import {
  SHELL_STDIN_SOURCE_AGENT_RESPONSE,
  SHELL_VERIFY_MAX_RESPONSE_BYTES,
} from '../constants.js';
import {
  formatCommandForDisplay,
  isCommandAllowed,
  loadShellVerifyAllowlist,
} from '../shell/shell-command-allowlist.js';

import type { StateStoreOptions } from '#shared/types/persistence.js';
import type { GateDefinitionProvider } from '../core/gate-loader.js';
import type { ShellVerifyExecutor } from '../shell/shell-verify-executor.js';
import type { GateShellVerifyResult } from '../shell/shell-verify-message-formatter.js';
import type { ShellVerifyGate } from '../shell/types.js';
import type { LightweightGateDefinition } from '../types.js';

import { gateShellScriptReferences } from '#shared/utils/gate-shell-script-reference.js';
import { isPathInside } from '#shared/utils/path-containment.js';

/** Optional context passed to gate shell verification — currently the agent response. */
export interface GateShellVerifyRunContext {
  /** Agent response text from the current execution. Forwarded to scripts that opt in. */
  agentResponse?: string;
}

/**
 * Truncate response text to a byte budget. When over the limit, keeps the head
 * and tail with a marker so scripts can detect truncation explicitly.
 */
function truncateResponse(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.byteLength <= maxBytes) return text;
  const halfBudget = Math.floor((maxBytes - 64) / 2);
  const head = buf.subarray(0, halfBudget).toString('utf8');
  const tail = buf.subarray(buf.byteLength - halfBudget).toString('utf8');
  return `${head}\n\n[...truncated ${buf.byteLength - maxBytes} bytes...]\n\n${tail}`;
}

/** Pass criterion type for shell_verify criteria — narrowed from the broader union. */
type ShellVerifyCriteria = {
  shell_command?: string[];
  shell_timeout?: number;
  shell_working_dir?: string;
  shell_env?: Record<string, string>;
  shell_max_attempts?: number;
  shell_preset?: 'fast' | 'full' | 'extended';
  shell_stdin_source?: 'agent_response';
  shell_response_env_var?: string;
};

/**
 * Absolutise the arguments that name a script the gate itself ships with.
 *
 * The gate directory is `{sourceRoot}/{id}`. An argument recognised by
 * `gateShellScriptReferences` and present there is rewritten to its absolute path; everything
 * else — flags, subcommands, paths naming the operator's own tree — is passed through untouched,
 * so `['npm', 'test']` and a gate with no `sourceRoot` (a temporary, in-memory gate) behave
 * exactly as before.
 *
 * The working directory is deliberately NOT changed. A check script reads the paths a handoff
 * names, relative to where the work happened; pointing the child at the gate directory would make
 * every such path resolve inside the package's own resources.
 */
function resolveGateShippedScripts(command: string[], gateDir: string | undefined): string[] {
  if (gateDir === undefined) return command;
  const shipped = new Set(gateShellScriptReferences(command));
  return command.map((argument) => {
    if (!shipped.has(argument)) return argument;
    const candidate = path.resolve(gateDir, argument);
    if (!isPathInside(gateDir, candidate) || !existsSync(candidate)) return argument;
    return candidate;
  });
}

/** Discovery checks only the command allowlist. Execution also checks scope, cwd and environment. */
export function permissionHint(
  gate: {
    id?: string;
    sourceRoot?: string;
    pass_criteria?: readonly { type?: string; shell_command?: readonly string[] }[];
  },
  prefix = ' · '
): string {
  const commands = gate.pass_criteria?.filter((c) => c.type === 'shell_verify');
  if (commands === undefined || commands.length === 0) return '';
  const allowlist = loadShellVerifyAllowlist();
  const directory =
    gate.id === undefined
      ? undefined
      : gateDirectoryOf({ id: gate.id, sourceRoot: gate.sourceRoot });
  const permitted = commands.every(
    ({ shell_command: argv }) =>
      argv !== undefined &&
      argv.length > 0 &&
      isCommandAllowed(resolveGateShippedScripts([...argv], directory), allowlist).allowed
  );
  return `${prefix}shell allowlist: ${permitted ? 'allowed' : 'blocked'}`;
}

/** Build a ShellVerifyGate from a criterion, applying preset and response injection. */
function buildGateConfig(
  criteria: ShellVerifyCriteria,
  runContext: GateShellVerifyRunContext | undefined,
  gateDir: string | undefined
): ShellVerifyGate | null {
  const declared = criteria.shell_command;
  if (declared == null || declared.length === 0 || (declared[0] ?? '').trim() === '') {
    return null;
  }
  const command = resolveGateShippedScripts(declared, gateDir);

  const presetValues =
    criteria.shell_preset != null ? getShellPreset(criteria.shell_preset) : undefined;

  const { stdin, env } = resolveResponseInjection(criteria, runContext);

  return {
    command,
    timeout: criteria.shell_timeout ?? presetValues?.timeout,
    workingDir: criteria.shell_working_dir,
    env,
    stdin,
    maxIterations: criteria.shell_max_attempts ?? presetValues?.maxIterations,
    preset: criteria.shell_preset,
  };
}

/**
 * Resolve stdin + env for response injection.
 *
 * Opt-in via `shell_stdin_source: 'agent_response'`. Response is truncated to
 * SHELL_VERIFY_MAX_RESPONSE_BYTES before piping. If `shell_response_env_var` is
 * also set, the same (truncated) text is mirrored into the env for scripts that
 * need to re-read without buffering stdin.
 */
function resolveResponseInjection(
  criteria: ShellVerifyCriteria,
  runContext: GateShellVerifyRunContext | undefined
): { stdin: string | undefined; env: Record<string, string> | undefined } {
  const baseEnv = criteria.shell_env;
  if (
    criteria.shell_stdin_source !== SHELL_STDIN_SOURCE_AGENT_RESPONSE ||
    runContext?.agentResponse === undefined
  ) {
    return { stdin: undefined, env: baseEnv };
  }

  const stdin = truncateResponse(runContext.agentResponse, SHELL_VERIFY_MAX_RESPONSE_BYTES);
  const env =
    criteria.shell_response_env_var !== undefined
      ? { ...(baseEnv ?? {}), [criteria.shell_response_env_var]: stdin }
      : baseEnv;
  return { stdin, env };
}

/**
 * Run shell verification for all gates that have `shell_verify` pass criteria.
 *
 * @param gateIds - Gate IDs from the pending review
 * @param gateDefinitionProvider - Provider to load gate definitions
 * @param runContext - Optional context (e.g., agent response for stdin injection)
 * @param executor - The shell verification executor to run criteria through.
 *   Passed in rather than resolved from a module singleton: the executor now
 *   carries the gate master switch and the operator allowlist, and a
 *   process-lifetime instance cannot hold the per-workspace scope those are read
 *   for. Passing it also converges this path and the inline `:: verify:` path on
 *   ONE instance, so a control added to the executor cannot cover one and miss
 *   the other — which is exactly what row 1.5 measured.
 * @param scope - The request's continuity scope, handed to the executor for its gate
 *   master-switch read. Omitted, the switch answers for the launch workspace.
 * @returns Results for each gate that had shell_verify criteria (may be empty)
 */
export async function runGateShellVerifications(
  gateIds: string[],
  gateDefinitionProvider: GateDefinitionProvider,
  runContext: GateShellVerifyRunContext | undefined,
  executor: ShellVerifyExecutor | undefined,
  scope?: StateStoreOptions,
  checkedDefinitions?: readonly LightweightGateDefinition[]
): Promise<GateShellVerifyResult[]> {
  const results: GateShellVerifyResult[] = [];

  const gates = checkedDefinitions ?? (await gateDefinitionProvider.loadGates(gateIds));

  for (const gate of gates) {
    results.push(...(await runGateShellVerification(gate, runContext, executor, scope)));
  }

  return results;
}

/**
 * The directory a loaded gate was served from, `{sourceRoot}/{id}`; undefined for a gate with no
 * `sourceRoot` (a temporary, in-memory gate). The one derivation the shipped-script resolution
 * and the example runner both read.
 */
export function gateDirectoryOf(gate: {
  id: string;
  sourceRoot?: string | undefined;
}): string | undefined {
  return gate.sourceRoot !== undefined ? path.join(gate.sourceRoot, gate.id) : undefined;
}

/**
 * Run one gate's `shell_verify` criteria, exactly as a review runs them: shipped scripts resolved
 * against the gate directory, the reply injected per `shell_stdin_source`, every command through
 * `executor` (its allowlist, allowed directories and refused environment keys). Empty when the
 * gate declares no runnable `shell_verify` criterion.
 *
 * Exported for `runGateExamples`, which hands an example file's content in as `agentResponse` so
 * an example is judged by the same path a real reply is.
 */
export async function runGateShellVerification(
  gate: LightweightGateDefinition,
  runContext: GateShellVerifyRunContext | undefined,
  executor: ShellVerifyExecutor | undefined,
  scope?: StateStoreOptions
): Promise<GateShellVerifyResult[]> {
  const results: GateShellVerifyResult[] = [];
  const shellCriteria = gate.pass_criteria?.filter(
    (
      c
    ): c is Exclude<
      NonNullable<LightweightGateDefinition['pass_criteria']>[number],
      { type: 'semantic_evaluation' }
    > => c.type === 'shell_verify'
  );
  if (shellCriteria === undefined || shellCriteria.length === 0) {
    return results;
  }

  const gateDir = gateDirectoryOf(gate);

  for (const criteria of shellCriteria) {
    const gateConfig = buildGateConfig(criteria, runContext, gateDir);
    if (gateConfig === null) {
      continue;
    }

    // Fail closed when no executor is wired, matching the `script_tool` sibling. A gate
    // declaring ground-truth verification that silently contributes nothing is the defect
    // this criteria type already suffered once; an unmistakable failure is recoverable,
    // a silent pass is not.
    const result =
      executor !== undefined
        ? await executor.execute(gateConfig, scope)
        : {
            passed: false,
            refused: true,
            exitCode: -1,
            stdout: '',
            stderr:
              'shell_verify could not run: no ShellVerifyExecutor is wired into GateReviewStage.',
            durationMs: 0,
            command: formatCommandForDisplay(gateConfig.command),
            timedOut: undefined,
          };

    results.push({
      gateId: gate.id,
      gateName: gate.name,
      command: formatCommandForDisplay(gateConfig.command),
      passed: result.passed,
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
      durationMs: result.durationMs,
      timedOut: result.timedOut,
      refused: result.refused,
    });
  }

  return results;
}
