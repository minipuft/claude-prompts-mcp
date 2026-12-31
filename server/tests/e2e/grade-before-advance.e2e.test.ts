// @lifecycle test - P6.274 / R170: an answer is graded before the run advances, so a PASS verdict on a step whose answer fails its phase guard holds the run on that step, over Streamable HTTP.
/**
 * MEASURED 2026-09-29 on `23e11f9e5` (P6.274 drive, attempt 1): a run of three default-gated
 * prompts under the shipped CAGEERF, step 1 answered in full with a PASS, step 2 answered with no
 * sections and a PASS. The reply carried step 2's structural review AND step 3's render, and the
 * run stood on `n3` with `{n2: [__phase_guard__]}` open: stage 16 closed the gate review and
 * advanced on the PASS, stage 18 rendered step 3, and only then did stage 19 grade step 2's
 * answer. One retry closed the review and also completed step 3 — two steps for one answer.
 *
 * Now (R170) stage 16 takes the phase guard's grade (`PhaseGuardVerificationStage.gradeAnswer`,
 * wired by the pipeline builder) before it decides the advance. A failing grade holds the run on
 * the answered step whatever the verdict said; stage 19 opens the structural review from the same
 * grade and never grades again. Every leg reads the reply, then the run's own row.
 */
import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { buildServerEnv, createHermeticRoots } from './helpers/child-env.js';
import { cageerfAnswer } from './helpers/cageerf-answer.js';
import {
  getAvailablePort,
  killServer,
  ModernMcpClient,
  startServerWithHttp,
  waitForHealth,
} from './helpers/http-mcp-client.js';

const SERVER_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DIST_ENTRY = path.join(SERVER_ROOT, 'dist', 'index.js');

const PASS = { overall: 'PASS', rationale: 'ok' };
const FAIL = { overall: 'FAIL', rationale: 'Action still needs expansion' };
/** Assembled, so no command literal in this file carries the operator as prose. */
const ARROW = ' -' + '-> ';
const UNGATED = { exclude: ['content-structure'], framework_gates: false };
const SECTIONLESS = 'plain sectionless answer';
const CORRECTION_SAVED = 'Saved the corrected answer for step 1.';
const ANSWER_SEPARATELY = 'Answer step 2 in a separate call.';
const STRUCTURAL = 'Structural Review Required';
/** The line the phase guard's grader logs once per evaluation (R170). */
const GRADED = '[PhaseGuardVerification] Graded the answer';
const SHELL_PASS = ':: verify — PASSED';
const CHAIN_COMPLETE = 'Chain complete (2/2)';
/**
 * A hook's `pending_gate` on every read path for a run on step 2 with no review open (the PASS on
 * step 1 closed its review), measured 2026-10-04 (P6.20).
 */
const HOOK_REVIEW_NONE = { view: null, sessionTable: null, loader: null };
/** The same, once step 2 is held by its structural review. */
const HOOK_REVIEW_HELD = {
  view: '__phase_guard__',
  sessionTable: '__phase_guard__',
  loader: '__phase_guard__',
};

interface RunRow {
  current: string | null;
  reviews: Record<string, string[]>;
}

const withStateDb = <T>(runtimeRoot: string, read: (db: DatabaseSync) => T): T => {
  const db = new DatabaseSync(path.join(runtimeRoot, 'runtime-state', 'state.db'));
  try {
    return read(db);
  } finally {
    db.close();
  }
};

/** The run's current node and its open reviews (gate ids per node), read from its own row. */
const readRun = (runtimeRoot: string, chainId: string): RunRow =>
  withStateDb(runtimeRoot, (db) => {
    const row = db
      .prepare('SELECT state, current_node_id FROM chain_runs WHERE chain_id = ?')
      .get(chainId) as { state: string; current_node_id: string | null } | undefined;
    if (row === undefined) throw new Error(`no run for ${chainId}`);
    const state = JSON.parse(row.state) as { reviews?: Record<string, { gateIds: string[] }> };
    return {
      current: row.current_node_id,
      reviews: Object.fromEntries(
        Object.entries(state.reviews ?? {}).map(([nodeId, review]) => [nodeId, review.gateIds])
      ),
    };
  });

const answeredNodes = (runtimeRoot: string, chainId: string): string[] =>
  withStateDb(runtimeRoot, (db) =>
    db
      .prepare(
        'SELECT n.node_id FROM chain_run_nodes n JOIN chain_runs r USING (session_id) ' +
          'WHERE r.chain_id = ? AND n.responded_at IS NOT NULL ORDER BY n.position'
      )
      .all(chainId)
      .map((row) => String(row['node_id']))
  );

/** The directory the Python hooks import from: `db_reader` is what a hook calls. */
const HOOKS_LIB = path.join(SERVER_ROOT, '..', 'hooks', 'lib');

/** What `db_reader` returns for a held run, by read path (P6.20). */
interface HookView {
  view: Record<string, unknown> | null;
  sessionTable: Record<string, unknown> | null;
  loader: Record<string, unknown> | null;
}

/**
 * The run as a hook sees it (P6.20, R193): `db_reader`'s two read paths, each called on its own,
 * and the public loader over them. Read separately because the loader falls back from the view to
 * the session table, so a view that lost its column would still read correct through the loader.
 * The server process is alive, so its rows pass the loader's owner check.
 */
const readHookView = (runtimeRoot: string, chainId: string): HookView => {
  const script = [
    'import json, sys',
    `sys.path.insert(0, ${JSON.stringify(HOOKS_LIB)})`,
    'import db_reader',
    'chain_id = sys.argv[1]',
    'conn = db_reader._connect_readonly()',
    'view = db_reader._load_from_execution_view(conn, chain_id)',
    'table = db_reader._load_from_session_table(conn, chain_id)',
    'conn.close()',
    'loader = db_reader.load_active_chain_state(chain_id)',
    'print(json.dumps({"view": view, "sessionTable": table, "loader": loader}))',
  ].join('\n');
  const result = spawnSync('python3', ['-c', script, chainId], {
    encoding: 'utf8',
    env: {
      PATH: process.env['PATH'] ?? '',
      MCP_RUNTIME_ROOT: runtimeRoot,
      PYTHONDONTWRITEBYTECODE: '1',
    },
  });
  if (result.status !== 0) throw new Error(`hook read failed: ${result.stderr}`);
  return JSON.parse(result.stdout) as HookView;
};

/** The review-derived fields of each read path, as one value. */
const hookReviews = (view: HookView): Record<keyof HookView, unknown> => ({
  view: view.view?.['pending_gate'],
  sessionTable: view.sessionTable?.['pending_gate'],
  loader: view.loader?.['pending_gate'],
});

/** Whether each of `db_reader`'s read paths returns the run at all (P6.1). */
const hookSees = (view: HookView): Record<keyof HookView, boolean> => ({
  view: view.view !== null,
  sessionTable: view.sessionTable !== null,
  loader: view.loader !== null,
});

/**
 * An unfinished run as its own row and every hook read path see it, then the same run once its
 * last step is answered (P6.1): `isRunComplete` decides "finished" for the projection the hooks
 * read, and `chain_runs.run_status` is NOT NULL, so there is no unset fourth phase to default.
 */
const UNFINISHED_THEN_FINISHED = {
  unfinished: { status: 'working', seen: { view: true, sessionTable: true, loader: true } },
  finished: { status: 'completed', seen: { view: false, sessionTable: false, loader: false } },
};

/** The run's `run_status`, read from its own row. */
const readRunStatus = (runtimeRoot: string, chainId: string): string =>
  withStateDb(runtimeRoot, (db) => {
    const row = db.prepare('SELECT run_status FROM chain_runs WHERE chain_id = ?').get(chainId) as
      { run_status: string } | undefined;
    if (row === undefined) throw new Error(`no run for ${chainId}`);
    return row.run_status;
  });

type CallTool = (
  name: string,
  args: Record<string, unknown>
) => Promise<{ isError: boolean; text: string }>;

/** The fixture every twin shares: three gated steps g1..g3 and three ungated steps u1..u3. */
const authorFixtures = async (tool: CallTool): Promise<void> => {
  const author = async (args: Record<string, unknown>): Promise<void> => {
    const result = await tool('resource_manager', args);
    if (result.isError) throw new Error(result.text);
  };
  for (const id of ['g1', 'g2', 'g3']) {
    await author({
      resource_type: 'prompt',
      action: 'create',
      id,
      category: 'general',
      name: id,
      description: `e2e gated step ${id}`,
      user_message_template: `BODY-${id}`,
    });
  }
  await author({
    resource_type: 'prompt',
    action: 'create',
    id: 'gp',
    category: 'general',
    name: 'gp',
    description: 'e2e gated step quoting the previous answer',
    user_message_template: 'BODY-gp PREV[{{previous_step_result}}]',
  });
  for (const id of ['u1', 'u2', 'u3']) {
    await author({
      resource_type: 'prompt',
      action: 'create',
      id,
      category: 'general',
      name: id,
      description: `e2e ungated step ${id}`,
      user_message_template: `BODY-${id}`,
      gate_configuration: UNGATED,
    });
  }
  await author({
    resource_type: 'gate',
    action: 'create',
    id: 'detached-reminder',
    name: 'Detached reminder',
    description: 'Detached review fixture',
    guidance: 'Review the worker output.',
  });
  await author({
    resource_type: 'prompt',
    action: 'create',
    id: 'drfixchain',
    category: 'general',
    name: 'Detached correction chain',
    description: 'Detached review and inline check fixture',
    user_message_template: 'Chain',
    gate_configuration: UNGATED,
    chain_steps: [
      { promptId: 'u1', stepName: 'First' },
      { promptId: 'u2', stepName: 'A', await: 'run', inlineGateIds: ['detached-reminder'] },
      { promptId: 'u3', stepName: 'C' },
    ],
  });
};

/** What the `says-good` tool gate runs on the answer it is given. */
const SAYS_GOOD = 'sh -c grep -q GOOD';

/** A gate with a tool check: the answer, on stdin, must contain GOOD. */
const writeToolGate = (workspace: string): void => {
  const dir = path.join(workspace, 'resources', 'gates', 'says-good');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, 'gate.yaml'),
    [
      'id: says-good',
      'name: Says Good',
      'description: The answer must contain GOOD',
      'type: validation',
      'enforcement_mode: blocking',
      'pass_criteria:',
      '  - type: shell_verify',
      '    shell_command: ["sh", "-c", "grep -q GOOD"]',
      '    shell_stdin_source: agent_response',
      '',
    ].join('\n')
  );
};

/** A gate whose one criterion needs a written judgment bound to the saved answer. */
const writeJudgedGate = (workspace: string): void => {
  const dir = path.join(workspace, 'resources', 'gates', 'judged');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, 'gate.yaml'),
    [
      'id: judged',
      'name: Judged',
      'description: Judged by report',
      'type: validation',
      'enforcement_mode: blocking',
      'guidance: Judge the answer.',
      'pass_criteria:',
      '  - type: semantic_evaluation',
      '    id: kept',
      '    target: { kind: step_output }',
      '    question: Is it kept?',
      '    evidence_requirements: { min_items: 1 }',
      '    result: { kind: boolean }',
      '    acceptance: { kind: equals, value: true }',
      '    allow_not_applicable: false',
      '',
    ].join('\n')
  );
};

const reactAnswer = (action: string): string =>
  [
    '## Reasoning',
    'The greeting needs to handle leading spaces, missing names and capitalisation. The existing tests give examples of the expected results.',
    '## Action',
    action,
    '## Observation',
    'The greeting changes only the first letter of a supplied name and uses a generic greeting when the name is empty.',
  ].join('\n\n');

/** Every section is there, and Action still holds a placeholder, so the section check holds it. */
const UNFINISHED_REACT = reactAnswer('TODO: update the greeting.');
const FULL_REACT = reactAnswer(
  'Updated the greeting to trim input, capitalise the first letter of a name, and choose a generic greeting when no name is given.'
);
const retryMarker = (runtimeRoot: string): string => path.join(runtimeRoot, 'shell-retry-ready');
const retryCommand = (runtimeRoot: string): string => `test -f ${retryMarker(runtimeRoot)}`;

/** A PASS that also rates the structural review's gate, as an older reply asked for. */
const GUARD_PASS = {
  ...PASS,
  per_gate: [{ index: 1, passed: true, rationale: '__phase_guard__: Action completed' }],
};

async function startReactShellChain(
  tool: CallTool,
  verification: string,
  second = 'g2',
  firstStep = 'g1'
) {
  return startCorrectionRun(
    tool,
    `^ReACT >>${firstStep} :: verify:${verification}`,
    `${second} :: verify:${verification}`
  );
}

const startCorrectionRun = (tool: CallTool, firstStep: string, second: string, gates?: string[]) =>
  openRun(tool, [firstStep, `>>${second}`].join(ARROW), gates);

async function openRun(tool: CallTool, command: string, gates?: string[]) {
  const first = await tool('prompt_engine', {
    command,
    ...(gates === undefined ? {} : { gates }),
  });
  expect(first.isError).toBe(false);
  expect(first.text).not.toContain(SHELL_PASS);
  const chainId = /chain_id[=:] ?"(chain-[A-Za-z0-9_#-]+)"/.exec(first.text)?.[1];
  if (chainId === undefined) throw new Error(`no chain id in: ${first.text}`);
  return {
    chainId,
    resume: (args: Record<string, unknown>) =>
      tool('prompt_engine', { chain_id: chainId, ...args }),
  };
}

function readLoopObligation(runtimeRoot: string, chainId: string) {
  const { sessionId, armed } = withStateDb(runtimeRoot, (db) => {
    const row = db
      .prepare('SELECT session_id, state FROM chain_runs WHERE chain_id = ?')
      .get(chainId);
    if (row === undefined) throw new Error(`no run for ${chainId}`);
    const state = JSON.parse(String(row['state'])) as { pendingShellVerification?: unknown };
    return { sessionId: row['session_id'], armed: state.pendingShellVerification !== undefined };
  });
  const db = new DatabaseSync(path.join(runtimeRoot, 'runtime-state', 'verify-state.db'), {
    readOnly: true,
  });
  try {
    const row = db
      .prepare(
        "SELECT 1 FROM verify_active_state WHERE json_extract(state_json, '$.runSessionId') = ?"
      )
      .get(sessionId ?? null);
    return { armed, hookRow: row !== undefined };
  } finally {
    db.close();
  }
}

function stopWithoutSession(runtimeRoot: string): string {
  const result = spawnSync('python3', [path.join(HOOKS_LIB, '..', 'ralph-stop.py')], {
    input: JSON.stringify({ hook_event_name: 'Stop' }),
    encoding: 'utf8',
    env: {
      PATH: process.env['PATH'] ?? '',
      HOME: runtimeRoot,
      MCP_RUNTIME_ROOT: runtimeRoot,
      PYTHONDONTWRITEBYTECODE: '1',
    },
  });
  if (result.status !== 0) throw new Error(`Stop hook failed: ${result.stderr}`);
  return result.stdout.trim();
}

const SHELL_RETRY_CASES = [
  {
    name: 'a correction after the shell fails must still pass the named blocking gate',
    check: async (tool: CallTool, runtimeRoot: string) => {
      const marker = retryMarker(runtimeRoot);
      writeFileSync(marker, 'ready');
      const { chainId, resume } = await startCorrectionRun(
        tool,
        `^ReACT >>g1 :: verify:"${retryCommand(runtimeRoot)}"`,
        'gp',
        ['says-good']
      );
      const first = await resume({ user_response: `${UNFINISHED_REACT} GOOD` });
      expect(first.text).toContain('Structural + Gate Review Required');
      rmSync(marker);
      const bounced = await resume({ user_response: `${FULL_REACT} GOOD`, gate_verdict: PASS });
      expect(bounced.text).toContain('Shell Verification FAILED');
      writeFileSync(marker, 'ready');
      const correction = await resume({ user_response: FULL_REACT });
      expect(correction.text).toContain(SHELL_PASS);
      expect(correction.text).toMatch(/Says Good[^\n]*FAILED/);
      expect(correction.text).not.toContain('BODY-gp');
      expect(readRun(runtimeRoot, chainId).current).toBe('n1');
      const refused = await resume({ gate_verdict: PASS });
      expect(refused.isError).toBe(true);
      const passed = await resume({
        user_response: `${FULL_REACT} GOOD replacement`,
        gate_verdict: PASS,
      });
      expect(passed.text).toContain('GOOD replacement]');
    },
  },
  {
    name: 'an exhausted current shell check does not refuse a detached verdict',
    check: async (tool: CallTool, runtimeRoot: string) => {
      const marker = retryMarker(runtimeRoot);
      writeFileSync(marker, 'ready');
      const command = `>>drfixchain :: verify:"${retryCommand(runtimeRoot)}" max:1`;
      const opened = await tool('prompt_engine', { command });
      const chainId = /chain_id[=:] ?"(chain-[A-Za-z0-9_#-]+)"/.exec(opened.text)?.[1];
      if (chainId === undefined) throw new Error(opened.text);
      const resume = (args: Record<string, unknown>) =>
        tool('prompt_engine', { chain_id: chainId, ...args });
      await resume({ user_response: 'First answer' });
      await resume({});
      const trailer =
        'HANDOFF RESULT\nnode: a\nProposed Gate Review:\n- detached-reminder: PASS — fine';
      const report = await resume({ user_response: `Worker answer\n\n${trailer}` });
      expect(report.isError).toBe(false);
      rmSync(marker);
      const exhausted = await resume({ user_response: 'Current answer' });
      expect(exhausted.text).toContain('Maximum Attempts Reached');
      const accepted = await resume({ user_response: trailer, gate_verdict: PASS });
      expect(accepted.isError).toBe(false);
      expect(accepted.text).toContain('Gate review of detached node a (step 2) passed');
      const stillExhausted = await resume({
        user_response: 'Unchecked answer',
        gate_verdict: PASS,
      });
      expect(stillExhausted.text).toContain('shell check is out of attempts');
    },
  },
  {
    name: 'an answer-only correction under a reminder is saved before the verdict',
    check: async (tool: CallTool) => {
      const { resume } = await startCorrectionRun(tool, ">>u1 :: 'be kind'", 'gp');
      await resume({ user_response: 'ORIGINAL' });
      const saved = await resume({ user_response: 'CORRECTED' });
      expect(saved.text).toContain(CORRECTION_SAVED);
      expect(saved.text).toContain('attempt 1/');
      expect(saved.text).not.toContain('BODY-gp');
      expect(saved.text).not.toContain('user_response="<your step output>"');
      const passed = await resume({ gate_verdict: PASS });
      expect(passed.text).toContain('BODY-gp PREV[CORRECTED]');
    },
  },
  {
    name: 'a bound judgment says which saved answer it kept when a replacement is declined',
    check: async (tool: CallTool) => {
      const { resume } = await startCorrectionRun(tool, '>>u1', 'gp', ['judged']);
      const first = await resume({ user_response: 'FIRST-CAPTURE' });
      expect(first.text).toContain('FIRST-CAPTURE');
      const replacement = await resume({ user_response: 'SECOND-CAPTURE' });
      expect(replacement.text).toContain('Step 1 kept its saved answer.');
      expect(replacement.text).toContain('FIRST-CAPTURE');
      expect(replacement.text).not.toContain('SECOND-CAPTURE');
      expect(replacement.text).not.toContain('BODY-gp');
    },
  },
  {
    name: 'incomplete corrections submitted with PASS spend the structural retry budget',
    check: async (tool: CallTool, runtimeRoot: string) => {
      const { chainId, resume } = await startCorrectionRun(tool, '^ReACT >>g1', 'gp');
      await resume({ user_response: UNFINISHED_REACT, gate_verdict: PASS });
      const missingObservation = FULL_REACT.split('\n\n## Observation')[0];
      for (const attempt of [1, 2, 3]) {
        const reply = await resume({
          user_response:
            attempt === 3 ? `${missingObservation}\n\nLAST-UNCHECKED` : missingObservation,
          gate_verdict: GUARD_PASS,
        });
        expect(reply.text).not.toContain('BODY-gp');
        if (attempt < 3) expect(reply.text).toContain(`attempt ${attempt + 1}/3`);
        else {
          expect(reply.text).toMatch(/exhaust|max.*attempt|retry limit/i);
          expect(reply.text).toContain('Step 1 kept its saved answer.');
        }
      }
      const refused = await resume({ user_response: FULL_REACT, gate_verdict: GUARD_PASS });
      expect(refused.isError).toBe(true);
      expect(readRun(runtimeRoot, chainId).current).toBe('n1');
      const skipped = await resume({ gate_action: 'skip' });
      expect(skipped.text).toContain('BODY-gp');
      expect(skipped.text).not.toContain('LAST-UNCHECKED');
    },
  },
  ...[undefined, FAIL].map((verdict) => ({
    name: `a complete structural correction ${verdict === undefined ? 'alone' : 'with FAIL'} is available to the later PASS`,
    check: async (tool: CallTool) => {
      const { resume } = await startCorrectionRun(tool, '^ReACT >>g1', 'gp');
      await resume({ user_response: UNFINISHED_REACT, gate_verdict: PASS });
      const saved = await resume({
        user_response: FULL_REACT,
        ...(verdict === undefined ? {} : { gate_verdict: verdict }),
      });
      expect(saved.text).toContain(CORRECTION_SAVED);
      expect(saved.text).toContain('Required sections verified.');
      expect(saved.text).not.toContain('Section "## Action" contains forbidden terms');
      const passed = await resume({ gate_verdict: GUARD_PASS });
      expect(passed.text).toContain('BODY-gp PREV[');
      expect(passed.text).toContain('capitalise the first letter of a name');
    },
  })),
  {
    name: 'a failed shell check preserves the structural review budget',
    check: async (tool: CallTool, runtimeRoot: string) => {
      const marker = retryMarker(runtimeRoot);
      writeFileSync(marker, 'ready');
      const { resume } = await startReactShellChain(tool, `"${retryCommand(runtimeRoot)}"`, 'gp');
      await resume({ user_response: UNFINISHED_REACT, gate_verdict: PASS });
      const failed = await resume({ gate_verdict: FAIL });
      expect(failed.text).toContain('attempt 2/3');
      rmSync(marker);
      const shellFailed = await resume({ user_response: FULL_REACT, gate_verdict: GUARD_PASS });
      expect(shellFailed.text).toContain('**Exit Code:** 1');
      expect(shellFailed.text).toContain(CORRECTION_SAVED);
      writeFileSync(marker, 'ready');
      const stillMissing = await resume({ user_response: `${UNFINISHED_REACT}\n\nChanged` });
      expect(stillMissing.text).toContain(SHELL_PASS);
      expect(stillMissing.text).toContain('attempt 2/3');
      expect(stillMissing.text).not.toContain('BODY-gp');
    },
  },
  ...[PASS, FAIL].map((verdict) => ({
    name: `exhausted shell verification refuses a correction with ${verdict.overall}`,
    check: async (tool: CallTool, runtimeRoot: string) => {
      const marker = retryMarker(runtimeRoot);
      rmSync(marker, { force: true });
      const { resume } = await startCorrectionRun(
        tool,
        `>>u1 :: 'be kind' :: verify:"${retryCommand(runtimeRoot)}" max:1`,
        'gp'
      );
      await resume({ user_response: 'ORIGINAL' });
      writeFileSync(marker, 'ready');
      const refused = await resume({ user_response: 'UNCHECKED', gate_verdict: verdict });
      expect(refused.isError).toBe(true);
      expect(refused.text).toContain('Nothing was recorded');
      expect(refused.text).toContain('gate_action');
      expect(refused.text).not.toContain(SHELL_PASS);
      const skipped = await resume({ gate_action: 'skip' });
      expect(skipped.text).toMatch(
        /^Skipped the shell check `[^`]+` for step 1 \(gate_action "skip"\)\. It did not pass\.$/m
      );
      expect(skipped.text).toContain('Step 1 is still waiting for its review.');
      expect(skipped.text).not.toContain('user_response="<your step output>"');
      expect(skipped.text).toContain('attempt 1/2');
      const passed = await resume({ gate_verdict: PASS });
      expect(passed.text).toContain('BODY-gp PREV[ORIGINAL]');
      expect(passed.text).not.toContain('UNCHECKED');
    },
  })),

  {
    name: 'a passing answer-only shell retry supplies the new text to the next step',
    check: async (tool: CallTool, runtimeRoot: string) => {
      rmSync(retryMarker(runtimeRoot), { force: true });
      const { chainId, resume } = await startReactShellChain(
        tool,
        `"${retryCommand(runtimeRoot)}"`,
        'gp',
        'u1'
      );
      const firstAnswer = `${FULL_REACT}\n\nFIRST-ANSWER`;
      const bounced = await resume({ user_response: firstAnswer });
      expect(bounced.text).toContain('Shell Verification FAILED');
      expect(answeredNodes(runtimeRoot, chainId)).toEqual(['n1']);
      writeFileSync(retryMarker(runtimeRoot), 'ready');

      const corrected = await resume({ user_response: `${FULL_REACT}\n\nCORRECTED-ANSWER` });

      expect(corrected.isError).toBe(false);
      expect(corrected.text).toContain(SHELL_PASS);
      expect(corrected.text).toContain('BODY-gp PREV[');
      expect(corrected.text).toContain('CORRECTED-ANSWER]');
      expect(corrected.text).not.toContain('FIRST-ANSWER');
      expect(readRun(runtimeRoot, chainId).current).toBe('n2');
      expect(answeredNodes(runtimeRoot, chainId)).toEqual(['n1']);
    },
  },
  {
    name: 'a correction sent with a PASS after a failed shell check reaches the next step',
    check: async (tool: CallTool, runtimeRoot: string) => {
      rmSync(retryMarker(runtimeRoot), { force: true });
      const { chainId, resume } = await startReactShellChain(
        tool,
        `"${retryCommand(runtimeRoot)}"`,
        'gp',
        'u1'
      );
      const bounced = await resume({ user_response: `${FULL_REACT}\n\nFIRST-ANSWER` });
      expect(bounced.text).toContain('Shell Verification FAILED');
      writeFileSync(retryMarker(runtimeRoot), 'ready');

      const corrected = await resume({
        user_response: `${FULL_REACT}\n\nCORRECTED-ANSWER`,
        gate_verdict: PASS,
      });

      expect(corrected.isError).toBe(false);
      expect(corrected.text).toContain('BODY-gp PREV[');
      expect(corrected.text).toContain('CORRECTED-ANSWER]');
      expect(corrected.text).not.toContain('FIRST-ANSWER');
      expect(corrected.text).toContain(CORRECTION_SAVED);
      expect(readRun(runtimeRoot, chainId).current).toBe('n2');
      expect(answeredNodes(runtimeRoot, chainId)).toEqual(['n1']);
    },
  },
  {
    name: 'a corrected answer after a failed shell check is the one a judged gate reviews',
    check: async (tool: CallTool, runtimeRoot: string) => {
      rmSync(retryMarker(runtimeRoot), { force: true });
      const first = await tool('prompt_engine', {
        command: [`>>u1 :: verify:"${retryCommand(runtimeRoot)}"`, '>>gp'].join(ARROW),
        gates: ['judged'],
      });
      const chainId = /chain_id[=:] ?"(chain-[A-Za-z0-9_#-]+)"/.exec(first.text)?.[1];
      if (chainId === undefined) throw new Error(`no chain id in: ${first.text}`);
      const resume = (args: Record<string, unknown>) =>
        tool('prompt_engine', { chain_id: chainId, ...args });
      const bounced = await resume({ user_response: 'FIRST-ANSWER' });
      expect(bounced.text).toContain('Shell Verification FAILED');
      writeFileSync(retryMarker(runtimeRoot), 'ready');

      const corrected = await resume({ user_response: 'CORRECTED-ANSWER' });

      expect(corrected.isError).toBe(false);
      expect(corrected.text).toContain('Gate Review Required');
      expect(corrected.text).toContain('attempt 1/');
      expect(readRun(runtimeRoot, chainId).current).toBe('n1');
      const binding = /"binding":(\{"gate_id":"judged"[^}]*\})/.exec(corrected.text)?.[1];
      if (binding === undefined) throw new Error(`no binding in: ${corrected.text}`);
      const bound = JSON.parse(binding) as { target_digest: string };

      // Evidence quotes the corrected text by offset, so a review still bound to the first
      // answer would refuse this report.
      const judged = await resume({
        gate_verdict: {
          overall: 'PASS',
          rationale: 'kept',
          per_gate: [
            {
              index: 1,
              passed: true,
              rationale: 'kept',
              evaluation: {
                binding: bound,
                observations: [
                  {
                    criterion_id: 'kept',
                    state: 'met',
                    value: true,
                    evidence: [
                      { target_digest: bound.target_digest, start: 0, end: 9, quote: 'CORRECTED' },
                    ],
                    rationale: 'kept',
                  },
                ],
              },
            },
          ],
        },
      });

      expect(judged.isError).toBe(false);
      expect(judged.text).toContain('BODY-gp PREV[CORRECTED-ANSWER]');
      expect(readRun(runtimeRoot, chainId).current).toBe('n2');
    },
  },
  {
    name: 'a correction sent with a FAIL keeps the tool check result a later PASS needs',
    check: async (tool: CallTool, runtimeRoot: string) => {
      rmSync(retryMarker(runtimeRoot), { force: true });
      const first = await tool('prompt_engine', {
        command: [`>>u1 :: verify:"${retryCommand(runtimeRoot)}"`, '>>gp'].join(ARROW),
        gates: ['says-good'],
      });
      const chainId = /chain_id[=:] ?"(chain-[A-Za-z0-9_#-]+)"/.exec(first.text)?.[1];
      if (chainId === undefined) throw new Error(`no chain id in: ${first.text}`);
      const resume = (args: Record<string, unknown>) =>
        tool('prompt_engine', { chain_id: chainId, ...args });
      const bounced = await resume({ user_response: 'GOOD-FIRST' });
      expect(bounced.text).toContain('Shell Verification FAILED');
      writeFileSync(retryMarker(runtimeRoot), 'ready');

      const corrected = await resume({ user_response: 'GOOD-SECOND', gate_verdict: FAIL });
      expect(corrected.isError).toBe(false);
      expect(readRun(runtimeRoot, chainId).current).toBe('n1');

      const accepted = await resume({ gate_verdict: PASS });

      expect(accepted.isError).toBe(false);
      expect(accepted.text).not.toContain('missing check results');
      expect(accepted.text).toContain('BODY-gp PREV[GOOD-SECOND]');
      expect(readRun(runtimeRoot, chainId).current).toBe('n2');
    },
  },
  ...[1, 5].map((limit) => ({
    name: `a verdict and shell skip preserve the saved answer at max:${limit}`,
    check: async (tool: CallTool, runtimeRoot: string) => {
      rmSync(retryMarker(runtimeRoot), { force: true });
      const suffix = limit === 1 ? ' max:1' : '';
      const { resume } = await startCorrectionRun(
        tool,
        `>>u1 :: 'be kind' :: verify:"${retryCommand(runtimeRoot)}"${suffix}`,
        'gp'
      );
      const bounced = await resume({ user_response: 'ORIGINAL' });
      expect(bounced.text.toLowerCase()).toContain(`attempt 1/${limit}`);
      const passed = await resume({ gate_verdict: PASS });
      expect(passed.isError).toBe(false);
      if (limit === 1) expect(passed.text).toContain('Gate review accepted PASS for this answer.');
      const skipped = await resume({ gate_action: 'skip' });
      expect(skipped.text).toMatch(
        /^Skipped the shell check `[^`]+` for step 1 \(gate_action "skip"\)\. It did not pass\.$/m
      );
      const reviewed = await resume({ gate_verdict: PASS });
      expect(reviewed.isError).toBe(false);
      expect(reviewed.text).toContain('BODY-gp PREV[ORIGINAL]');
    },
  })),
  {
    name: 'an exhausted shell check reports both gate verdicts and who owns the next action',
    check: async (tool: CallTool, runtimeRoot: string) => {
      rmSync(retryMarker(runtimeRoot), { force: true });
      const { resume } = await startCorrectionRun(
        tool,
        `>>u1 :: 'be kind' :: verify:"${retryCommand(runtimeRoot)}" max:1`,
        'gp'
      );
      await resume({ user_response: 'ORIGINAL' });
      const first = await resume({ gate_verdict: FAIL });
      expect(first.text).toContain('Gate verdict FAIL recorded.');
      expect(first.text).toContain('The gate review is on attempt 2/2.');
      expect(first.text).not.toContain('Gate Review Required');
      expect(first.text).toContain('Bypass this shell check');
      const last = await resume({ gate_verdict: FAIL });
      expect(last.text).toContain('Gate verdict FAIL recorded.');
      expect(last.text).toContain('Review Retry Limit Reached');
      expect(last.text).toContain('resolve the exhausted gate review first');
      expect(last.text).not.toContain('Bypass this shell check');
      const skip = await resume({ gate_action: 'skip' });
      expect(skip.text).toMatch(
        /^Skipped the gate review for step \d+ \(gate_action "skip"\)\. It did not pass\.$/m
      );
      expect(skip.text).toContain('The shell check still holds the step.');
    },
  },
  {
    name: 'an exhausted review asks for an action before another shell attempt',
    check: async (tool: CallTool, runtimeRoot: string) => {
      const marker = retryMarker(runtimeRoot);
      rmSync(marker, { force: true });
      const { resume } = await startCorrectionRun(
        tool,
        `>>u1 :: 'be kind' :: verify:"${retryCommand(runtimeRoot)}"`,
        'gp'
      );
      await resume({ user_response: 'ORIGINAL' });
      await resume({ gate_verdict: FAIL });
      await resume({ gate_verdict: FAIL });

      writeFileSync(marker, 'ready');
      const declined = await resume({ user_response: 'DECLINED' });
      expect(declined.text).toContain('The step kept its saved answer.');
      expect(declined.text).toContain('Review Retry Limit Reached');
      expect(declined.text).toContain('`gate_action: "retry"` or `gate_action: "skip"`');
      expect(declined.text).not.toContain(SHELL_PASS);
      expect(declined.text).not.toContain('user_response');
      expect(declined.text).not.toContain('Please fix the issues');

      const skippedReview = await resume({ gate_action: 'skip' });
      expect(skippedReview.text).toContain('The shell check still holds the step.');
      expect(skippedReview.text.toLowerCase()).toContain('attempt 1/5');
    },
  },
  {
    name: 'a gate PASS followed by shell failure tells the client a resumed review may ask again',
    check: async (tool: CallTool, runtimeRoot: string) => {
      const marker = retryMarker(runtimeRoot);
      rmSync(marker, { force: true });
      const { resume } = await startCorrectionRun(
        tool,
        `>>u1 :: 'be kind' :: verify:"${retryCommand(runtimeRoot)}"`,
        'gp'
      );
      const failed = await resume({ user_response: 'ORIGINAL', gate_verdict: PASS });
      expect(failed.text).toContain('Gate review accepted PASS for this answer.');
      expect(failed.text).toContain('A resumed review may ask for another verdict.');
      expect(failed.text).toContain('Shell Verification FAILED');

      writeFileSync(marker, 'ready');
      const corrected = await resume({ user_response: 'CORRECTED' });
      expect(corrected.text).toContain(SHELL_PASS);
      expect(corrected.text).toContain('Gate Review Required');
      const reviewed = await resume({ gate_verdict: PASS });
      expect(reviewed.text).toContain('BODY-gp PREV[CORRECTED]');
    },
  },
  ...[true, false].map((withReview) => ({
    name: `a default-budget correction is acknowledged after a ${withReview ? 'verdict' : 'bare'} resume`,
    check: async (tool: CallTool, runtimeRoot: string) => {
      const marker = retryMarker(runtimeRoot);
      rmSync(marker, { force: true });
      const reminder = withReview ? " :: 'be kind'" : '';
      const { resume } = await startCorrectionRun(
        tool,
        `>>u1${reminder} :: verify:"${retryCommand(runtimeRoot)}"`,
        'gp'
      );
      const bounced = await resume({ user_response: 'ORIGINAL' });
      expect(bounced.text).toContain('Attempt 1/5');
      await resume(withReview ? { gate_verdict: PASS } : {});
      writeFileSync(marker, 'ready');
      const correction = await resume({ user_response: 'CORRECTION' });
      expect(correction.text).toContain(SHELL_PASS);
      expect(correction.text).toContain(CORRECTION_SAVED);
      const next = withReview ? await resume({ gate_verdict: PASS }) : correction;
      expect(next.text).toContain('BODY-gp PREV[CORRECTION]');
    },
  })),
  ...[
    {
      name: 'a reminder',
      command: ">>u1 :: 'be kind'",
      original: 'ORIGINAL',
      replacement: 'REPLACEMENT',
      attempts: 2,
    },
    {
      name: 'a structural review',
      command: '^ReACT >>g1',
      original: UNFINISHED_REACT,
      replacement: FULL_REACT,
      attempts: 3,
    },
    {
      name: 'a shell-gated review',
      command: '>>u1',
      original: 'ORIGINAL',
      replacement: 'GOOD REPLACEMENT',
      attempts: 2,
      gates: ['says-good'],
    },
  ].map(({ name, command, original, replacement, attempts, gates }) => ({
    name: `a final FAIL in ${name} reports the kept answer`,
    check: async (tool: CallTool) => {
      const { resume } = await startCorrectionRun(tool, command, 'gp', gates);
      const first = await resume({
        user_response: original,
        ...(attempts === 3 ? { gate_verdict: PASS } : {}),
      });
      expect(first.isError).toBe(false);
      for (let i = 1; i < attempts; i++) {
        const review = await resume({ gate_verdict: FAIL });
        expect(review.text).toContain(`attempt ${i + 1}/${attempts}`);
      }
      const last = await resume({ user_response: replacement, gate_verdict: FAIL });
      expect(last.text).toContain('Retry Limit Reached');
      expect(last.text).toContain('Step 1 kept its saved answer.');
      expect(last.text).not.toMatch(/Says Good[^\n]*PASSED/);
      const skipped = await resume({ gate_action: 'skip' });
      expect(skipped.text).toContain(`BODY-gp PREV[${original}`);
    },
  })),
  {
    name: 'an answer after shell exhaustion leaves the saved answer for skip',
    check: async (tool: CallTool, runtimeRoot: string) => {
      rmSync(retryMarker(runtimeRoot), { force: true });
      const { chainId, resume } = await startReactShellChain(
        tool,
        `"${retryCommand(runtimeRoot)}" max:1`,
        'gp',
        'u1'
      );
      const bounced = await resume({
        user_response: `${FULL_REACT}\n\nORIGINAL-ANSWER`,
      });
      expect(bounced.text).toContain('**Exit Code:** 1');
      writeFileSync(retryMarker(runtimeRoot), 'ready');

      const shown = await resume({});
      expect(shown.text).toContain('Maximum Attempts Reached');
      const exhausted = await resume({ user_response: `${FULL_REACT}\n\nUNTESTED-ANSWER` });
      expect(exhausted.text).toContain('**Exit Code:** 1');
      expect(exhausted.text).not.toContain(SHELL_PASS);
      expect(exhausted.text).toContain('The step kept its saved answer.');
      expect(exhausted.text).not.toContain('user_response');
      expect(readRun(runtimeRoot, chainId).current).toBe('n1');

      const skipped = await resume({ gate_action: 'skip', user_response: 'action note' });
      expect(skipped.text).toContain('ORIGINAL-ANSWER]');
      expect(skipped.text).toMatch(
        /^Skipped the shell check `[^`]+` for step 1 \(gate_action "skip"\)\. It did not pass\.$/m
      );
      expect(skipped.text).not.toContain('UNTESTED-ANSWER');
      expect(readRun(runtimeRoot, chainId).current).toBe('n2');
    },
  },
  {
    name: 'a final structural review releases the armed check and its Stop-hook row',
    check: async (tool: CallTool, runtimeRoot: string) => {
      const { chainId, resume } = await startReactShellChain(tool, '"true" loop:true');
      expect(readLoopObligation(runtimeRoot, chainId)).toEqual({ armed: true, hookRow: true });
      expect((await resume({ user_response: FULL_REACT, gate_verdict: PASS })).text).toContain(
        'BODY-g2'
      );
      const held = await resume({ user_response: UNFINISHED_REACT, gate_verdict: PASS });
      expect(held.text).toContain(STRUCTURAL);
      expect(held.text).toContain(SHELL_PASS);
      expect(readRun(runtimeRoot, chainId)).toEqual({
        current: 'n2',
        reviews: { n2: ['__phase_guard__'] },
      });
      expect(stopWithoutSession(runtimeRoot)).toContain(
        'Shell verification could not be attributed'
      );

      const corrected = await resume({ user_response: FULL_REACT, gate_verdict: PASS });

      expect(corrected.isError).toBe(false);
      expect(corrected.text).toContain(CHAIN_COMPLETE);
      expect(readRunStatus(runtimeRoot, chainId)).toBe('completed');
      expect({
        ...readLoopObligation(runtimeRoot, chainId),
        stopReply: stopWithoutSession(runtimeRoot),
      }).toEqual({ armed: false, hookRow: false, stopReply: '' });
    },
  },
  {
    name: 'skipping an exhausted structural review shows the next prompt',
    check: async (tool: CallTool, runtimeRoot: string) => {
      const { chainId, resume } = await startReactShellChain(tool, '"true"');
      expect(
        (await resume({ user_response: UNFINISHED_REACT, gate_verdict: PASS })).text
      ).toContain(STRUCTURAL);
      for (let attempt = 0; attempt < 3; attempt++) {
        await resume({ user_response: UNFINISHED_REACT, gate_verdict: FAIL });
      }

      const skipped = await resume({ gate_action: 'skip' });

      expect(skipped.isError).toBe(false);
      expect(readRun(runtimeRoot, chainId)).toEqual({ current: 'n2', reviews: {} });
      expect(skipped.text).not.toContain('Shell Verification — Still Pending');
      expect(skipped.text).toContain('BODY-g2');
      expect(skipped.text).not.toContain(CHAIN_COMPLETE);
      const final = await resume({ user_response: FULL_REACT, gate_verdict: PASS });
      expect(final.text).toContain(SHELL_PASS);
      expect(final.text).toContain(CHAIN_COMPLETE);
    },
  },
  {
    name: 'a passing shell rerun still checks the structure of its answer',
    check: async (tool: CallTool, runtimeRoot: string) => {
      rmSync(retryMarker(runtimeRoot), { force: true });
      const { chainId, resume } = await startReactShellChain(
        tool,
        `"${retryCommand(runtimeRoot)}"`
      );
      const bounced = await resume({ user_response: FULL_REACT, gate_verdict: PASS });
      expect(bounced.text).toContain('Shell Verification FAILED');
      expect(bounced.text).toContain('**Exit Code:** 1');
      expect(readRun(runtimeRoot, chainId).current).toBe('n1');
      writeFileSync(retryMarker(runtimeRoot), 'ready');

      const rerun = await resume({ user_response: UNFINISHED_REACT, gate_verdict: PASS });

      expect(rerun.isError).toBe(false);
      expect(rerun.text).toContain(SHELL_PASS);
      expect(rerun.text).toContain('Section "## Action" contains forbidden terms');
      expect(rerun.text).not.toContain('BODY-g2');
      expect(readRun(runtimeRoot, chainId)).toEqual({
        current: 'n1',
        reviews: { n1: ['__phase_guard__'] },
      });
      expect((await resume({ user_response: FULL_REACT, gate_verdict: PASS })).text).toContain(
        'BODY-g2'
      );
      expect((await resume({ user_response: FULL_REACT, gate_verdict: PASS })).text).toContain(
        CHAIN_COMPLETE
      );
    },
  },
  {
    name: 'skipping a spent shell check with a short note opens no structural review',
    check: async (tool: CallTool, runtimeRoot: string) => {
      rmSync(retryMarker(runtimeRoot), { force: true });
      const { chainId, resume } = await startReactShellChain(
        tool,
        `"${retryCommand(runtimeRoot)}" max:1`
      );
      const spent = await resume({ user_response: FULL_REACT, gate_verdict: PASS });
      expect(spent.text).toContain('**Exit Code:** 1');
      expect(spent.text).toContain('Resume with:');
      expect(spent.text).toContain('`gate_action: "retry"` or `gate_action: "skip"`');
      expect(spent.text).not.toContain("holding the step's whole corrected answer");
      expect(readRun(runtimeRoot, chainId).current).toBe('n1');

      const skipped = await resume({
        gate_action: 'skip',
        user_response: 'Leaving the check for later.',
        gate_verdict: PASS,
      });

      expect(skipped.isError).toBe(false);
      expect(skipped.text).not.toContain(STRUCTURAL);
      expect(skipped.text).toContain('BODY-g2');
      expect(readRun(runtimeRoot, chainId)).toEqual({ current: 'n2', reviews: {} });
    },
  },
  {
    name: 'a different incomplete correction plus PASS is graded on the held step',
    check: async (tool: CallTool, runtimeRoot: string) => {
      const { chainId, resume } = await startReactShellChain(tool, '"true"', 'gp');
      const held = await resume({ user_response: UNFINISHED_REACT, gate_verdict: PASS });
      expect(held.text).toContain('Section "## Action" contains forbidden terms');
      const failed = await resume({ gate_verdict: FAIL });
      expect(failed.text).toContain('attempt 2/3');
      const incompleteCorrection = FULL_REACT.split('\n\n## Observation')[0];

      const corrected = await resume({
        user_response: incompleteCorrection,
        gate_verdict: GUARD_PASS,
      });

      expect(corrected.isError).toBe(false);
      expect(corrected.text).toContain(STRUCTURAL);
      expect(corrected.text).toMatch(
        /(?:missing|required).*## Observation|## Observation.*(?:missing|required)/i
      );
      expect(corrected.text).toMatch(/attempt 3\/3/i);
      expect(corrected.text).not.toContain('Section "## Action" contains forbidden terms');
      expect(corrected.text).not.toContain('BODY-gp');
      expect(readRun(runtimeRoot, chainId)).toEqual({
        current: 'n1',
        reviews: { n1: ['__phase_guard__'] },
      });
      expect(answeredNodes(runtimeRoot, chainId)).toEqual(['n1']);
    },
  },
  {
    name: 'a correction sent to a structural review is checked again and handed to the next step',
    check: async (tool: CallTool, runtimeRoot: string) => {
      const { chainId, resume } = await startReactShellChain(tool, '"true"', 'gp');
      const rejected = await resume({ user_response: UNFINISHED_REACT, gate_verdict: PASS });
      expect(rejected.text).toContain(STRUCTURAL);

      const corrected = await resume({ user_response: FULL_REACT, gate_verdict: GUARD_PASS });

      expect(corrected.text).toContain(SHELL_PASS);
      expect(corrected.text).toContain('BODY-gp PREV[');
      expect(corrected.text).toContain('capitalise the first letter of a name');
      expect(readRun(runtimeRoot, chainId)).toEqual({ current: 'n2', reviews: {} });
    },
  },
  {
    name: 'a correction sent to a structural review stays held when the command fails on it',
    check: async (tool: CallTool, runtimeRoot: string) => {
      writeFileSync(retryMarker(runtimeRoot), 'ready');
      const { chainId, resume } = await startReactShellChain(
        tool,
        `"${retryCommand(runtimeRoot)}"`,
        'gp'
      );
      const rejected = await resume({ user_response: UNFINISHED_REACT, gate_verdict: PASS });
      expect(rejected.text).toContain(SHELL_PASS);
      expect(rejected.text).toContain(STRUCTURAL);
      rmSync(retryMarker(runtimeRoot), { force: true });

      const corrected = await resume({ user_response: FULL_REACT, gate_verdict: GUARD_PASS });

      expect(corrected.text).toContain('**Exit Code:** 1');
      expect(corrected.text).not.toContain('BODY-gp');
      expect(readRun(runtimeRoot, chainId).current).toBe('n1');
    },
  },
];

/** A step whose sections still fail its framework's check, and what each reply does about it. */
const MISSING_SECTION_CASES = [
  {
    name: 'a PASS alone spends an attempt and never accepts an answer whose sections fail',
    check: async (tool: CallTool, runtimeRoot: string) => {
      const { chainId, resume } = await startCorrectionRun(tool, '^ReACT >>g1', 'gp');
      await resume({ user_response: UNFINISHED_REACT, gate_verdict: PASS });

      for (const next of [2, 3]) {
        const held = await resume({ gate_verdict: PASS });
        expect(held.isError).toBe(false);
        expect(held.text).toContain(`attempt ${next}/3`);
        expect(held.text).toContain('Section "## Action" contains forbidden terms');
        expect(held.text).toContain('<the whole corrected answer>');
        expect(held.text).not.toContain('BODY-gp');
      }
      await resume({ gate_verdict: PASS });
      expect(readRun(runtimeRoot, chainId)).toEqual({
        current: 'n1',
        reviews: { n1: ['__phase_guard__'] },
      });

      const skipped = await resume({ gate_action: 'skip' });
      expect(skipped.text).toContain('BODY-gp PREV[');
      expect(readRun(runtimeRoot, chainId)).toEqual({ current: 'n2', reviews: {} });
    },
  },
  {
    name: 'a judged step takes a corrected answer alone on its last attempt',
    check: async (tool: CallTool, runtimeRoot: string) => {
      const { chainId, resume } = await startCorrectionRun(tool, '^ReACT >>g1 :: judged', 'gp');
      const held = await resume({ user_response: UNFINISHED_REACT });
      expect(held.text).toContain('attempt 1/2');
      expect(held.text).toContain('Section "## Action" contains forbidden terms');
      // No rubric yet: the answer is due again, so nothing is worth judging.
      expect(held.text).not.toContain('"evaluation"');
      expect((await resume({ gate_verdict: FAIL })).text).toContain('attempt 2/2');

      const corrected = await resume({ user_response: FULL_REACT });

      expect(corrected.isError).toBe(false);
      expect(corrected.text).toContain('attempt 2/2');
      expect(corrected.text).toContain('"evaluation"');
      expect(corrected.text).not.toContain('contains forbidden terms');
      expect(readRun(runtimeRoot, chainId).current).toBe('n1');
    },
  },
  {
    name: 'after a retry, only the new answer is described',
    check: async (tool: CallTool) => {
      const { resume } = await startCorrectionRun(tool, '^ReACT >>g1 :: judged', 'gp');
      await resume({ user_response: UNFINISHED_REACT });
      const failed = await resume({ gate_verdict: FAIL });
      expect(failed.text).toContain('<the whole corrected answer>');
      expect(failed.text).not.toContain('Public rubric');
      // A judged step reads a second verdict only after another answer.
      await resume({ user_response: reactAnswer('TODO: change the greeting.') });
      expect((await resume({ gate_verdict: FAIL })).text).toContain('gate_action: "retry"');
      expect((await resume({ gate_action: 'retry' })).isError).toBe(false);

      const other = await resume({ user_response: FULL_REACT.split('\n\n## Observation')[0] });
      expect(other.text).toContain('"## Observation"');
      expect(other.text).not.toContain('"## Action" contains forbidden terms');

      const complete = await resume({ user_response: FULL_REACT });
      expect(complete.text).toContain('"evaluation"');
      expect(complete.text).not.toContain('contains forbidden terms');
      expect(complete.text).not.toContain('Ensure your response includes');
    },
  },
  {
    name: 'a PASS over missing sections is not called a FAIL when the shell check fails too',
    check: async (tool: CallTool, runtimeRoot: string) => {
      const marker = retryMarker(runtimeRoot);
      writeFileSync(marker, 'ready');
      const command = `^ReACT >>g1 :: verify:"${retryCommand(runtimeRoot)}"`;
      const { resume } = await startCorrectionRun(tool, command, 'gp');
      await resume({ user_response: UNFINISHED_REACT, gate_verdict: PASS });

      rmSync(marker);
      const noObservation = FULL_REACT.split('\n\n## Observation')[0];
      const held = await resume({ user_response: noObservation, gate_verdict: PASS });
      expect(held.text).toContain('Shell Verification FAILED');
      expect(held.text).toContain('Your PASS did not settle this step.');
      expect(held.text).toContain('required "## Observation" section');
      expect(held.text).toContain('The gate review is on attempt 2/3.');
      expect(held.text).not.toContain('FAIL recorded');

      writeFileSync(marker, 'ready');
      const passed = await resume({ user_response: FULL_REACT, gate_verdict: PASS });
      expect(passed.text).toContain('BODY-gp PREV[');
    },
  },
  ...[true, false].map((withPass) => ({
    name: `a first answer ${withPass ? 'with PASS' : 'alone'} that fails the shell check still owes its sections after skip`,
    check: async (tool: CallTool, runtimeRoot: string) => {
      rmSync(retryMarker(runtimeRoot), { force: true });
      const command = `^ReACT >>g1 :: verify:"${retryCommand(runtimeRoot)}" max:1`;
      const { chainId, resume } = await startCorrectionRun(tool, command, 'gp');

      const held = await resume({
        user_response: 'done',
        ...(withPass ? { gate_verdict: PASS } : {}),
      });
      expect(held.text).toContain('**Exit Code:** 1');
      expect(held.text).toContain('The saved answer does not pass its section check.');
      expect(held.text).toContain('required "## Observation" section');
      expect(held.text.includes('Your PASS did not settle this step.')).toBe(withPass);
      expect(held.text).not.toContain('accepted PASS');
      const expectOwed = () => {
        const { current, reviews } = readRun(runtimeRoot, chainId);
        expect(current).toBe('n1');
        expect(reviews['n1']).toContain('__phase_guard__');
      };
      expectOwed();

      const skipped = await resume({ gate_action: 'skip' });
      expect(skipped.text).toMatch(
        /^Skipped the shell check `[^`]+` for step 1 \(gate_action "skip"\)\. It did not pass\.$/m
      );
      const passed = await resume({ gate_verdict: PASS });
      expect(passed.text).toContain('required "## Observation" section');
      expect(passed.text).not.toContain('BODY-gp');
      expectOwed();

      // The command would still fail: a skipped check stays skipped for its step.
      const corrected = await resume({ user_response: FULL_REACT, gate_verdict: PASS });
      expect(corrected.text).toContain('BODY-gp PREV[');
    },
  })),
  {
    name: 'a last step whose shell check fails first cannot finish without its sections',
    check: async (tool: CallTool, runtimeRoot: string) => {
      rmSync(retryMarker(runtimeRoot), { force: true });
      const last = `^ReACT >>g1 :: verify:"${retryCommand(runtimeRoot)}" max:1`;
      const { chainId, resume } = await openRun(tool, `>>u1${ARROW}${last}`);
      await resume({ user_response: FULL_REACT, gate_verdict: PASS });
      await resume({ user_response: 'done', gate_verdict: PASS });
      await resume({ gate_action: 'skip' });

      const passed = await resume({ gate_verdict: PASS });

      expect(passed.text).toContain('required "## Observation" section');
      expect(passed.text).not.toContain(CHAIN_COMPLETE);
      expect(readRunStatus(runtimeRoot, chainId)).toBe('working');
    },
  },
  {
    name: 'a judged step refuses a PASS without a report and spends nothing while sections fail',
    check: async (tool: CallTool, runtimeRoot: string) => {
      const { resume } = await startCorrectionRun(tool, '^ReACT >>g1 :: judged', 'gp');
      await resume({ user_response: UNFINISHED_REACT });

      const refused = await resume({ gate_verdict: PASS });
      expect(refused.isError).toBe(true);
      expect(refused.text).toContain('Section "## Action" contains forbidden terms');
      expect(refused.text).toContain('user_response alone, without a verdict');
      expect(refused.text).toContain('No attempt was used.');

      const corrected = await resume({ user_response: FULL_REACT });
      expect(corrected.text).toContain('attempt 1/2');
      expect(corrected.text).toContain('"evaluation"');
    },
  },
  ...['', ' :: judged'].map((gate) => ({
    name: `a held delegated step${gate} asks for the worker's block it requires`,
    check: async (tool: CallTool, runtimeRoot: string) => {
      const command = `^ReACT >>u1 ==> >>g1${gate}${ARROW}>>gp`;
      const { chainId, resume } = await openRun(tool, command);
      await resume({ user_response: FULL_REACT, gate_verdict: PASS });
      const block = 'HANDOFF RESULT\nnode: n2';
      const verdict = gate === '' ? { gate_verdict: PASS } : {};
      const held = await resume({ user_response: `${UNFINISHED_REACT}\n\n${block}`, ...verdict });

      expect(held.text).toContain(`user_response="<the whole corrected answer>\n\n${block}"`);
      expect(held.text).toContain("the answer ends with the worker's block");
      const alone = await resume({ gate_verdict: PASS });
      expect(alone.text).toContain('`node: n2`');

      const corrected = await resume({ user_response: `${FULL_REACT}\n\n${block}`, ...verdict });
      expect(corrected.isError).toBe(false);
      expect(corrected.text).toContain(gate === '' ? 'BODY-gp' : '"evaluation"');
      expect(readRun(runtimeRoot, chainId).current).toBe(gate === '' ? 'n3' : 'n2');
    },
  })),
  {
    name: "a delegated step held by its shell check asks for the worker's block",
    check: async (tool: CallTool, runtimeRoot: string) => {
      rmSync(retryMarker(runtimeRoot), { force: true });
      const command = `>>u1 ==> >>g1 :: verify:"${retryCommand(runtimeRoot)}"`;
      const { resume } = await openRun(tool, command);
      await resume({ user_response: 'ONE' });
      const held = await resume({ user_response: 'TWO\n\nHANDOFF RESULT\nnode: n2' });
      expect(held.text).toContain('**Exit Code:** 1');
      expect(held.text).toContain('`HANDOFF RESULT`, then `node: n2`');
    },
  },
  ...Object.entries({
    CAGEERF: ['## Context', '## Analysis', '## Goals', '## Execution'],
    ReACT: ['## Reasoning', '## Action', '## Observation'],
    '5W1H': ['## Who', '## What', '## When', '## Where', '## Why', '## How'],
    SCAMPER: [
      '## Substitute',
      '## Combine',
      '## Adapt',
      '## Modify',
      '## Put to Other Uses',
      '## Eliminate',
      '## Reverse',
    ],
    FOCUS: ['## Frame', '## Observe', '## Undertake'],
  }).map(([framework, headers]) => ({
    name: `${framework} asks for its sections, never for a length, and an empty section passes`,
    check: async (tool: CallTool, runtimeRoot: string) => {
      const command = `^${framework} >>g1${ARROW}>>gp`;
      const first = await tool('prompt_engine', { command });
      for (const header of headers) expect(first.text).toContain(`- \`${header}\` (required)`);
      expect(first.text).not.toMatch(/at least \d+ characters/);

      const { chainId, resume } = await openRun(tool, command);
      const missing = await resume({ user_response: 'done', gate_verdict: PASS });
      for (const header of headers) {
        expect(missing.text).toContain(
          `Ensure your response includes the required "${header}" section`
        );
      }

      const accepted = await resume({ user_response: headers.join('\n\n'), gate_verdict: PASS });
      expect(accepted.text).toContain('BODY-gp PREV[');
      expect(readRun(runtimeRoot, chainId)).toEqual({ current: 'n2', reviews: {} });
    },
  })),
];

async function verifyMixedPass(tool: CallTool, runtimeRoot: string): Promise<void> {
  const first = await tool('prompt_engine', { command: ['>>g1', '>>gp'].join(ARROW) });
  const chainId = /chain_id[=:] ?"(chain-[A-Za-z0-9_#-]+)"/.exec(first.text)?.[1];
  if (chainId === undefined) throw new Error(`no chain id in: ${first.text}`);
  const initial = await tool('prompt_engine', {
    chain_id: chainId,
    user_response: cageerfAnswer('INITIAL-ANSWER'),
  });
  expect(initial.text).toContain('Gate Review Required');
  expect(readRun(runtimeRoot, chainId).current).toBe('n1');

  const mixed = await tool('prompt_engine', {
    chain_id: chainId,
    user_response: cageerfAnswer('CORRECTED-ANSWER'),
    gate_verdict: PASS,
  });

  expect(mixed.isError).toBe(false);
  expect(mixed.text).toContain('BODY-gp PREV[');
  expect(mixed.text).toContain('CORRECTED-ANSWER');
  expect(mixed.text).not.toContain('INITIAL-ANSWER');
  expect(readRun(runtimeRoot, chainId)).toEqual({ current: 'n2', reviews: {} });
  expect(answeredNodes(runtimeRoot, chainId)).toEqual(['n1']);
  expect(mixed.text).toContain(CORRECTION_SAVED);
  expect(mixed.text).toContain(ANSWER_SEPARATELY);
}

/** The recorded retry sends a completed ReACT section and a verdict for its structural review. */
async function verifyStructuralRetry(tool: CallTool, runtimeRoot: string): Promise<void> {
  const { chainId } = await startReactShellChain(tool, '"true"');

  const rejected = await tool('prompt_engine', {
    chain_id: chainId,
    user_response: UNFINISHED_REACT,
    gate_verdict: PASS,
  });
  expect(rejected.isError).toBe(false);
  expect(rejected.text).toContain(SHELL_PASS);
  expect(rejected.text).toContain('Section "## Action" contains forbidden terms');
  expect(rejected.text).toContain(STRUCTURAL);
  expect(rejected.text).toContain('BODY-g1');
  expect(rejected.text).not.toContain('BODY-g2');
  const held = readRun(runtimeRoot, chainId);

  const retry = await tool('prompt_engine', {
    chain_id: chainId,
    user_response: FULL_REACT,
    gate_verdict: GUARD_PASS,
  });
  expect(retry.isError).toBe(false);
  expect({
    held,
    afterRetry: readRun(runtimeRoot, chainId),
    retryShowsReviewStep: retry.text.includes('BODY-g2'),
    retryReportsComplete: retry.text.includes(CHAIN_COMPLETE),
  }).toEqual({
    held: { current: 'n1', reviews: { n1: ['__phase_guard__'] } },
    afterRetry: { current: 'n2', reviews: {} },
    retryShowsReviewStep: true,
    retryReportsComplete: false,
  });
  // The correction replaced the saved answer, so the command graded it as it did the first one.
  expect(retry.text).toContain(SHELL_PASS);
  expect(readRunStatus(runtimeRoot, chainId)).toBe('working');

  const final = await tool('prompt_engine', {
    chain_id: chainId,
    user_response: reactAnswer(
      'Reviewed the changed greeting and confirmed that normal names, whitespace and missing names each follow the corresponding rule.'
    ),
    gate_verdict: PASS,
  });
  expect(final.isError).toBe(false);
  expect(final.text).toContain(SHELL_PASS);
  expect(final.text).toContain(CHAIN_COMPLETE);
  expect(readRunStatus(runtimeRoot, chainId)).toBe('completed');
}

describe('Streamable HTTP: an answer is graded before the run advances (P6.274, R170)', () => {
  const cleanup: Array<() => void | Promise<void>> = [];
  let client: ModernMcpClient;
  let runtimeRoot: string;
  let nextId = 1;

  const tool = async (name: string, args: Record<string, unknown>) => {
    const outcome = await client.callToolWithNotifications(name, args, nextId++);
    const result = outcome.result as
      { isError?: boolean; content?: Array<{ text?: string }> } | undefined;
    return {
      isError: result?.isError === true,
      text: (result?.content ?? []).map((part) => part.text ?? '').join('\n'),
    };
  };

  const withDb = <T>(read: (db: DatabaseSync) => T): T => withStateDb(runtimeRoot, read);

  const run = (chainId: string): RunRow => readRun(runtimeRoot, chainId);

  /**
   * Each node's answer flags, in run order: responded, completed. `rendered_at` is left out: it is
   * written only by a render that records declared sections, so it is not a render marker.
   */
  const nodes = (chainId: string): Record<string, [number, number]> =>
    withDb((db) => {
      const rows = db
        .prepare(
          'SELECT n.node_id, n.responded_at IS NOT NULL AS a, n.completed_at IS NOT NULL AS d ' +
            'FROM chain_run_nodes n JOIN chain_runs c ON c.session_id = n.session_id ' +
            'WHERE c.chain_id = ? ORDER BY n.position'
        )
        .all(chainId) as Array<{ node_id: string; a: number; d: number }>;
      return Object.fromEntries(rows.map((row) => [row.node_id, [row.a, row.d]]));
    });

  /** The step's ledger rows, oldest first: status and the verdicts it recorded. */
  const records = (chainId: string, nodeId: string) =>
    withDb(
      (db) =>
        db
          .prepare(
            'SELECT status, gate_verdicts_json AS verdicts FROM execution_records ' +
              'WHERE chain_id = ? AND node_id = ? ORDER BY execution_id'
          )
          .all(chainId, nodeId) as Array<{ status: string; verdicts: string }>
    );

  const logPath = () => path.join(runtimeRoot, 'logs', 'mcp-server.log');
  const gradedLines = (): number =>
    existsSync(logPath())
      ? readFileSync(logPath(), 'utf8')
          .split('\n')
          .filter((line) => line.includes(GRADED)).length
      : 0;
  /** Evaluations one call made: the log grows asynchronously, so wait for it to settle. */
  const evaluationsDuring = async (call: () => Promise<unknown>): Promise<number> => {
    const before = gradedLines();
    await call();
    let seen = gradedLines();
    for (let settled = 0; settled < 5;) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const now = gradedLines();
      settled = now === seen ? settled + 1 : 0;
      seen = now;
    }
    return seen - before;
  };

  const start = async (command: string): Promise<{ chainId: string; text: string }> => {
    const result = await tool('prompt_engine', { command });
    const chainId = /chain_id[=:] ?"(chain-[A-Za-z0-9_#-]+)"/.exec(result.text)?.[1];
    if (chainId === undefined) throw new Error(`no chain id in: ${result.text}`);
    return { chainId, text: result.text };
  };
  const answer = (chainId: string, userResponse: string, verdict?: typeof PASS) =>
    tool('prompt_engine', {
      chain_id: chainId,
      user_response: userResponse,
      ...(verdict !== undefined ? { gate_verdict: verdict } : {}),
    });

  /** A gated run standing on step 2, with step 1 answered in full and PASSed. */
  const gatedRunAtStep2 = async (): Promise<string> => {
    const { chainId } = await start(['>>g1', '>>g2', '>>g3'].join(ARROW));
    await answer(chainId, cageerfAnswer('step one'), PASS);
    expect(run(chainId).current).toBe('n2');
    return chainId;
  };

  beforeAll(async () => {
    const roots = createHermeticRoots('grade-before-advance-e2e');
    cleanup.push(roots.cleanup);
    runtimeRoot = roots.runtimeRoot;
    const workspace = path.join(roots.root, 'workspace');
    mkdirSync(workspace, { recursive: true });
    writeJudgedGate(workspace);
    writeToolGate(workspace);
    const port = await getAvailablePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const proc = startServerWithHttp(port, {
      env: {
        HOME: roots.home,
        MCP_WORKSPACE: workspace,
        MCP_RUNTIME_ROOT: runtimeRoot,
        MCP_SHELL_VERIFY_ALLOWLIST: `true\n${retryCommand(runtimeRoot)}\n${SAYS_GOOD}`,
      },
    });
    cleanup.push(() => killServer(proc));
    await waitForHealth(baseUrl, { timeout: 45000, interval: 200 });
    client = new ModernMcpClient(baseUrl, 'grade-before-advance-e2e');

    await authorFixtures(tool);
  }, 90000);

  afterAll(async () => {
    for (const step of cleanup.reverse()) await step();
  });

  test('(a) a PASS on a step whose answer fails its phase guard holds the run on that step', async () => {
    const chainId = await gatedRunAtStep2();

    const reply = await answer(chainId, SECTIONLESS, PASS);

    expect(reply.isError).toBe(false);
    expect(reply.text).toContain(STRUCTURAL);
    expect(reply.text).toContain('BODY-g2');
    expect(reply.text).not.toContain('BODY-g3');
    // The run stands on the answered step, held by its structural review alone: the gate review
    // the PASS closed is not reopened, so the PASS stands.
    expect(run(chainId)).toEqual({ current: 'n2', reviews: { n2: ['__phase_guard__'] } });
    expect(nodes(chainId)).toEqual({ n1: [1, 1], n2: [1, 1], n3: [0, 0] });
    // A held step never reads as done in the history: the answer's row says it waits (sweep 10).
    expect(records(chainId, 'n2').map((row) => row.status)).toEqual(['working', 'input_required']);
  });

  test('(b) the retry closes the structural review and advances exactly one step', async () => {
    const chainId = await gatedRunAtStep2();
    await answer(chainId, SECTIONLESS, PASS);

    const retry = await answer(chainId, cageerfAnswer('step two again'), PASS);

    expect(retry.isError).toBe(false);
    expect(retry.text).toContain('BODY-g3');
    expect(retry.text).not.toContain('BODY-g2');
    expect(retry.text).not.toContain(STRUCTURAL);
    expect(run(chainId)).toEqual({ current: 'n3', reviews: {} });
    // Step 3 is shown, not answered.
    expect(nodes(chainId)).toEqual({ n1: [1, 1], n2: [1, 1], n3: [0, 0] });
  });

  test('a passing shell check leaves a structural retry on its own step', async () => {
    await verifyStructuralRetry(tool, runtimeRoot);
  });

  test.each([...SHELL_RETRY_CASES, ...MISSING_SECTION_CASES])('$name', async ({ check }) => {
    await check(tool, runtimeRoot);
  });

  test('PASS with changed text names the corrected step and asks for a separate answer', async () => {
    await verifyMixedPass(tool, runtimeRoot);
  });

  test('(c) control: a PASS on a conforming answer advances as before', async () => {
    const chainId = await gatedRunAtStep2();

    const reply = await answer(chainId, cageerfAnswer('step two'), PASS);

    expect(reply.text).toContain('BODY-g3');
    expect(reply.text).not.toContain(STRUCTURAL);
    expect(run(chainId)).toEqual({ current: 'n3', reviews: {} });
  });

  test("(e) the held step's review is what a hook reads, on both of db_reader's paths (P6.20)", async () => {
    const chainId = await gatedRunAtStep2();
    // Positive control: the same probe reads no review before the hold, so it can tell them apart.
    const before = hookReviews(readHookView(runtimeRoot, chainId));

    await answer(chainId, SECTIONLESS, PASS);

    expect(before).toEqual(HOOK_REVIEW_NONE);
    expect(hookReviews(readHookView(runtimeRoot, chainId))).toEqual(HOOK_REVIEW_HELD);
    expect(readHookView(runtimeRoot, chainId).loader?.['current_step']).toBe(2);
  });

  test('(g) a hook reads an unfinished run on every path and a finished one on none (P6.1)', async () => {
    const { chainId } = await start(['>>u1', '>>u2'].join(ARROW));
    await answer(chainId, SECTIONLESS);
    const unfinished = {
      status: readRunStatus(runtimeRoot, chainId),
      seen: hookSees(readHookView(runtimeRoot, chainId)),
    };

    await answer(chainId, SECTIONLESS);

    const finished = {
      status: readRunStatus(runtimeRoot, chainId),
      seen: hookSees(readHookView(runtimeRoot, chainId)),
    };
    expect({ unfinished, finished }).toEqual(UNFINISHED_THEN_FINISHED);
  });

  test('(d) control: an ungated step answered with no sections advances as before', async () => {
    const { chainId } = await start(['>>u1', '>>u2', '>>u3'].join(ARROW));
    await answer(chainId, SECTIONLESS);
    expect(run(chainId).current).toBe('n2');

    const reply = await answer(chainId, SECTIONLESS);

    expect(reply.text).toContain('BODY-u3');
    expect(reply.text).not.toContain(STRUCTURAL);
    expect(run(chainId)).toEqual({ current: 'n3', reviews: {} });
  });

  test('(f) the answer is evaluated once per call, and a first render evaluates nothing', async () => {
    let chainId = '';
    const onStart = await evaluationsDuring(async () => {
      chainId = (await start(['>>g1', '>>g2', '>>g3'].join(ARROW))).chainId;
    });
    // Positive control for the probe: an answered call is seen to evaluate.
    const onAnswer = await evaluationsDuring(() => answer(chainId, SECTIONLESS, PASS));

    expect({ onStart, onAnswer }).toEqual({ onStart: 0, onAnswer: 1 });
    expect(run(chainId)).toEqual({ current: 'n1', reviews: { n1: ['__phase_guard__'] } });
  });
});

describe('STDIO: an answer is graded before the run advances (P6.303, R170 transport parity)', () => {
  const cleanup: Array<() => void | Promise<void>> = [];
  let runtimeRoot: string;
  let proc: ChildProcess;
  let nextId = 1;
  let stderr = '';
  const pending = new Map<number, (message: Record<string, unknown>) => void>();

  const request = (method: string, params: Record<string, unknown>): Promise<unknown> => {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`STDIO ${method} (id ${id}) got no answer in 45s\n${stderr}`));
      }, 45000);
      pending.set(id, (message) => {
        clearTimeout(timer);
        pending.delete(id);
        if (message['error'] != null) reject(new Error(JSON.stringify(message['error'])));
        else resolve(message['result']);
      });
      proc.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  };

  const tool = async (name: string, args: Record<string, unknown>) => {
    const result = (await request('tools/call', { name, arguments: args })) as
      { isError?: boolean; content?: Array<{ text?: string }> } | undefined;
    return {
      isError: result?.isError === true,
      text: (result?.content ?? []).map((part) => part.text ?? '').join('\n'),
    };
  };

  const run = (chainId: string): RunRow => readRun(runtimeRoot, chainId);
  const start = async (command: string): Promise<string> => {
    const result = await tool('prompt_engine', { command });
    const chainId = /chain_id[=:] ?"(chain-[A-Za-z0-9_#-]+)"/.exec(result.text)?.[1];
    if (chainId === undefined) throw new Error(`no chain id in: ${result.text}`);
    return chainId;
  };
  const answer = (chainId: string, userResponse: string, verdict?: typeof PASS) =>
    tool('prompt_engine', {
      chain_id: chainId,
      user_response: userResponse,
      ...(verdict !== undefined ? { gate_verdict: verdict } : {}),
    });
  const gatedRunAtStep2 = async (): Promise<string> => {
    const chainId = await start(['>>g1', '>>g2', '>>g3'].join(ARROW));
    await answer(chainId, cageerfAnswer('step one'), PASS);
    expect(run(chainId).current).toBe('n2');
    return chainId;
  };

  beforeAll(async () => {
    const roots = createHermeticRoots('grade-before-advance-stdio-e2e');
    cleanup.push(roots.cleanup);
    runtimeRoot = roots.runtimeRoot;
    const workspace = path.join(roots.root, 'workspace');
    mkdirSync(workspace, { recursive: true });
    writeJudgedGate(workspace);
    writeToolGate(workspace);
    proc = spawn('node', [DIST_ENTRY, '--transport=stdio', '--quiet'], {
      cwd: SERVER_ROOT,
      env: buildServerEnv({
        HOME: roots.home,
        MCP_WORKSPACE: workspace,
        MCP_RUNTIME_ROOT: runtimeRoot,
        MCP_SHELL_VERIFY_ALLOWLIST: `true\n${retryCommand(runtimeRoot)}\n${SAYS_GOOD}`,
      }),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    cleanup.push(() => killServer(proc));
    proc.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    let buffer = '';
    proc.stdout?.on('data', (chunk: Buffer) => {
      buffer += chunk.toString();
      let newline = buffer.indexOf('\n');
      while (newline !== -1) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf('\n');
        if (!line.startsWith('{')) continue;
        const message = JSON.parse(line) as Record<string, unknown>;
        if (typeof message['id'] === 'number') pending.get(message['id'])?.(message);
      }
    });
    await request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'grade-before-advance-stdio-e2e', version: '1.0.0' },
    });
    proc.stdin?.write(
      `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`
    );
    await authorFixtures(tool);
  }, 90000);

  afterAll(async () => {
    for (const step of cleanup.reverse()) await step();
  });

  test('(a) over STDIO a PASS on a step whose answer fails its phase guard holds the run on that step', async () => {
    const chainId = await gatedRunAtStep2();

    const reply = await answer(chainId, SECTIONLESS, PASS);

    expect(reply.isError).toBe(false);
    expect(reply.text).toContain(STRUCTURAL);
    expect(reply.text).toContain('BODY-g2');
    expect(reply.text).not.toContain('BODY-g3');
    expect(run(chainId)).toEqual({ current: 'n2', reviews: { n2: ['__phase_guard__'] } });
  });

  test('(b) over STDIO the retry advances exactly one step', async () => {
    const chainId = await gatedRunAtStep2();
    await answer(chainId, SECTIONLESS, PASS);

    const retry = await answer(chainId, cageerfAnswer('step two again'), PASS);

    expect(retry.isError).toBe(false);
    expect(retry.text).toContain('BODY-g3');
    expect(retry.text).not.toContain('BODY-g2');
    expect(retry.text).not.toContain(STRUCTURAL);
    expect(run(chainId)).toEqual({ current: 'n3', reviews: {} });
  });

  test('over STDIO a passing shell check leaves a structural retry on its own step', async () => {
    await verifyStructuralRetry(tool, runtimeRoot);
  });

  test.each([...SHELL_RETRY_CASES, ...MISSING_SECTION_CASES])('$name', async ({ check }) => {
    await check(tool, runtimeRoot);
  });

  test('PASS with changed text names the corrected step and asks for a separate answer', async () => {
    await verifyMixedPass(tool, runtimeRoot);
  });

  test("(d) over STDIO the held step's review is what a hook reads, on both paths (P6.20)", async () => {
    const chainId = await gatedRunAtStep2();
    const before = hookReviews(readHookView(runtimeRoot, chainId));

    await answer(chainId, SECTIONLESS, PASS);

    expect(before).toEqual(HOOK_REVIEW_NONE);
    expect(hookReviews(readHookView(runtimeRoot, chainId))).toEqual(HOOK_REVIEW_HELD);
    expect(readHookView(runtimeRoot, chainId).loader?.['current_step']).toBe(2);
  });

  test('(e) over STDIO a hook reads an unfinished run on every path and a finished one on none (P6.1)', async () => {
    const chainId = await start(['>>u1', '>>u2'].join(ARROW));
    await answer(chainId, SECTIONLESS);
    const unfinished = {
      status: readRunStatus(runtimeRoot, chainId),
      seen: hookSees(readHookView(runtimeRoot, chainId)),
    };

    await answer(chainId, SECTIONLESS);

    const finished = {
      status: readRunStatus(runtimeRoot, chainId),
      seen: hookSees(readHookView(runtimeRoot, chainId)),
    };
    expect({ unfinished, finished }).toEqual(UNFINISHED_THEN_FINISHED);
  });

  test('(c) control over STDIO: a PASS on a conforming answer advances', async () => {
    const chainId = await gatedRunAtStep2();

    const reply = await answer(chainId, cageerfAnswer('step two'), PASS);

    expect(reply.text).toContain('BODY-g3');
    expect(reply.text).not.toContain(STRUCTURAL);
    expect(run(chainId)).toEqual({ current: 'n3', reviews: {} });
  });
});
