/**
 * Cross-client chain handoff (plan 2A, T1).
 *
 * Two server processes sharing one state.db are modelled as two registries over one engine
 * with different run-owner scopes. The registry owns the transfer semantics (token is the key,
 * claim rewrites owner and burns the token in one statement, the donor's next save reports
 * the run as claimed elsewhere); the manager owns what happens in memory around them (mint,
 * load-on-claim, refuse-without-blueprint, evict-on-save). Cross-PROCESS coverage is row 2.2.
 */
import { afterAll, beforeAll, describe, expect, jest, test } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DatabaseSync } from 'node:sqlite';

import { UNKNOWN_INTERRUPT_GATE_ID } from '../../../src/engine/execution/pipeline/decisions/index.js';
import { SqliteEngine } from '../../../src/infra/database/index.js';
import type { Logger } from '../../../src/infra/logging/index.js';
import { ChainSessionStore } from '../../../src/modules/chains/manager.js';
import {
  DirectChainRunRegistry,
  type ChainRunRegistry,
  type ClaimRunResult,
} from '../../../src/modules/chains/run-registry.js';
import { buildIdentityScope } from '../../../src/shared/utils/request-identity-scope.js';
import type { ChainSession } from '../../../src/shared/types/chain-session.js';
import type { StateStoreOptions } from '../../../src/shared/types/persistence.js';

const createLogger = (): Logger =>
  ({ debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }) as unknown as Logger;

class StubTextReferenceStore {
  storeChainStepResult = jest.fn();
  buildChainVariables = jest.fn().mockReturnValue({});
  clearChainStepResults = jest.fn();
}

const DONOR: StateStoreOptions = { continuityScopeId: 'pid-donor', workspaceId: 'ws-a' };
const CLAIMER: StateStoreOptions = { continuityScopeId: 'pid-claimer', workspaceId: 'ws-a' };
const FOREIGN_WS: StateStoreOptions = { continuityScopeId: 'pid-other', workspaceId: 'ws-b' };

function makeSession(sessionId: string, token?: string): ChainSession {
  return {
    sessionId,
    chainId: 'chain-demo#1',
    state: {
      currentNodeId: 'n1',
      nodes: [
        { id: 'n1', promptId: 'p1', stepName: 'one' },
        { id: 'n2', promptId: 'p2', stepName: 'two' },
      ] as ChainSession['state']['nodes'],
      lastUpdated: 1,
      stepStates: new Map(),
    },
    executionOrder: [],
    startTime: 1,
    lastActivity: 1,
    originalArgs: {},
    lifecycle: 'canonical',
    runStatus: 'working',
    blueprint: {
      parsedCommand: { promptId: 'p1' },
      executionPlan: {
        strategy: 'chain',
        gates: [],
        requiresFramework: false,
        requiresSession: true,
      },
    },
    ...(token !== undefined && { handoffToken: token }),
  };
}

describe('DirectChainRunRegistry handoff transfer', () => {
  let tmpRoot: string;
  let engine: SqliteEngine;
  let donor: DirectChainRunRegistry;
  let claimer: DirectChainRunRegistry;

  const snapshot = () => ({
    runs: engine.query('SELECT * FROM chain_runs ORDER BY session_id'),
    nodes: engine.query('SELECT * FROM chain_run_nodes ORDER BY session_id, position'),
  });

  beforeAll(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-'));
    engine = await SqliteEngine.getInstance(createLogger() as any, {
      dbPath: path.join(tmpRoot, 'runtime-state', 'state.db'),
    });
    await engine.initialize();
    donor = new DirectChainRunRegistry(engine);
    claimer = new DirectChainRunRegistry(engine);
  });

  afterAll(async () => {
    await engine.shutdown();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  test('the token is persisted on the row and comes back on load', async () => {
    await donor.save([makeSession('s-mint', 'hnd_token-1')], DONOR);

    const [loaded] = await donor.load(DONOR);

    expect(loaded?.handoffToken).toBe('hnd_token-1');
  });

  test('a claim transfers ownership, burns the token, and the donor evicts on its next save', async () => {
    const session = makeSession('s-claim', 'hnd_token-2');
    await donor.save([session], DONOR);

    const result = claimer.claimRunByToken('hnd_token-2', CLAIMER);

    expect(result.status).toBe('claimed');
    if (result.status !== 'claimed') return;
    expect(result.session.sessionId).toBe('s-claim');
    expect(result.session.handoffToken).toBeUndefined();
    expect(result.session.blueprint).toBeDefined();
    expect(result.session.state.nodes.map((n) => n.id)).toEqual(['n1', 'n2']);

    // The row now belongs to the claimer: its load sees it, the donor's does not.
    expect((await claimer.load(CLAIMER)).map((s) => s.sessionId)).toContain('s-claim');
    expect((await donor.load(DONOR)).map((s) => s.sessionId)).not.toContain('s-claim');

    // The donor still holds the run in memory; its next save must neither collide nor revive it.
    const evicted = await donor.save([session], DONOR);
    expect(evicted).toEqual(['s-claim']);
    expect((await claimer.load(CLAIMER)).map((s) => s.sessionId)).toContain('s-claim');
  });

  test('a run HOLDING on the unknown interrupt hands the hold to the claimer (D-9, row 4.2)', async () => {
    // The claimer must receive the INTERRUPT, not the next step. The mechanism the ruling bets on
    // is that `__unknown_interrupt__` is an ordinary gate review riding the run's residual
    // document (`reviews`), so ownership transfer carries it like any other pending state —
    // "expected free". Free is a prediction about a path nobody drove, which is why D-9 asks for
    // a test.
    const held = makeSession('s-held', 'hnd_token-held');
    held.reviews = {
      n1: {
        nodeId: 'n1',
        kind: 'gate',
        phase: 'awaiting-verdict',
        combinedPrompt: 'A blocking unknown stopped this plan.',
        gateIds: [UNKNOWN_INTERRUPT_GATE_ID],
        prompts: [],
        createdAt: 1,
        attemptCount: 0,
        maxAttempts: 1,
        metadata: { unknownId: 'plan-shape' },
      },
    };
    held.unknownsLedger = [
      {
        id: 'plan-shape',
        statement: 'the rest of the plan may be wrong',
        state: 'active',
        blocking: true,
        openedAt: 1,
        updatedAt: 1,
      },
    ] as unknown as ChainSession['unknownsLedger'];
    await donor.save([held], DONOR);

    const result = claimer.claimRunByToken('hnd_token-held', CLAIMER);

    expect(result.status).toBe('claimed');
    if (result.status !== 'claimed') return;
    expect(result.session.reviews?.['n1']?.gateIds).toEqual([UNKNOWN_INTERRUPT_GATE_ID]);
    // The hold alone is not enough to re-raise the interrupt on the claimer's side — the OPEN
    // blocking entry is what `decideInterrupt` reads, and it has to survive the transfer too.
    expect(result.session.unknownsLedger?.[0]).toMatchObject({
      id: 'plan-shape',
      blocking: true,
      state: 'active',
    });
  });

  test('a raw qualified claim transfers blueprint, node capture and report attempts exactly (R7)', async () => {
    const session = makeSession('r7-claim', 'hnd_r7-qualified');
    session.chainId = 'chain-plan/table/detail#01';
    session.continuityScopeId = 'r7-request-identity';
    session.blueprint!.parsedCommand.promptId = 'plan/table/detail';
    session.state.currentNodeId = 'n2';
    session.state.nodes[0]!.promptId = 'plan/table/collect';
    session.state.nodes[1]!.promptId = 'plan/table/report';
    session.state.nodes.forEach((node) => {
      node.origin = 'planned';
    });
    session.state.stepStates!.set('n1', {
      state: 'completed',
      isPlaceholder: false,
      respondedAt: 17,
      completedAt: 18,
    });
    session.executionOrder = ['n1'];
    session.reviews = {
      n2: {
        nodeId: 'n2',
        kind: 'detached',
        phase: 'awaiting-verdict',
        combinedPrompt: '',
        gateIds: ['quality'],
        prompts: [],
        createdAt: 19,
        attemptCount: 1,
        maxAttempts: 2,
        reviewedOutput: 'qualified report bytes',
      },
    };
    await donor.save([session], DONOR);
    const result = claimer.claimRunByToken('hnd_r7-qualified', CLAIMER);
    expect(result.status).toBe('claimed');
    if (result.status !== 'claimed') throw new Error(`Unexpected claim status: ${result.status}`);
    expect(result.session.chainId).toBe('chain-plan/table/detail#01');
    expect(result.session.continuityScopeId).toBe('r7-request-identity');
    expect(result.session.blueprint).toEqual(session.blueprint);
    expect(result.session.state.nodes).toEqual(session.state.nodes);
    expect(result.session.state.currentNodeId).toBe('n2');
    expect(result.session.state.stepStates?.get('n1')).toEqual(session.state.stepStates!.get('n1'));
    expect(result.session.executionOrder).toEqual(['n1']);
    expect(result.session.reviews?.['n2']).toEqual(session.reviews['n2']);
    expect(result.session.handoffToken).toBeUndefined();
    expect((await donor.load(DONOR)).find((run) => run.sessionId === 'r7-claim')).toBeUndefined();
    expect((await claimer.load(CLAIMER)).find((run) => run.sessionId === 'r7-claim')?.chainId).toBe(
      'chain-plan/table/detail#01'
    );
  });

  test('foreign launch storage namespace refusal retains a qualified token and its report (R7)', async () => {
    const session = makeSession('r7-storage-refusal', 'hnd_r7-storage-refusal');
    session.chainId = 'chain-plan/table#1';
    session.continuityScopeId = 'request-a';
    session.reviews = {
      n1: {
        nodeId: 'n1',
        kind: 'gate',
        phase: 'awaiting-verdict',
        combinedPrompt: '',
        gateIds: ['quality'],
        prompts: [],
        createdAt: 1,
        attemptCount: 1,
        maxAttempts: 2,
        previousResponse: 'retained capture',
      },
    };
    await donor.save([session], DONOR);
    expect(claimer.claimRunByToken('hnd_r7-storage-refusal', FOREIGN_WS)).toEqual({
      status: 'workspace-mismatch',
      rowWorkspaceId: 'ws-a',
      claimantWorkspaceId: 'ws-b',
    });
    const retained = (await donor.load(DONOR)).find((run) => run.sessionId === session.sessionId);
    expect(retained?.chainId).toBe(session.chainId);
    expect(retained?.continuityScopeId).toBe('request-a');
    expect(retained?.handoffToken).toBe('hnd_r7-storage-refusal');
    expect(retained?.state.currentNodeId).toBe('n1');
    expect(retained?.reviews?.['n1']).toEqual(session.reviews['n1']);
    expect(claimer.claimRunByToken('hnd_r7-storage-refusal', CLAIMER).status).toBe('claimed');
  });

  test('a spent token is refused', async () => {
    await donor.save([makeSession('s-spent', 'hnd_token-3')], DONOR);
    expect(claimer.claimRunByToken('hnd_token-3', CLAIMER).status).toBe('claimed');

    expect(claimer.claimRunByToken('hnd_token-3', CLAIMER)).toEqual({ status: 'unknown-token' });
    expect(claimer.claimRunByToken('never-minted', CLAIMER)).toEqual({ status: 'unknown-token' });
  });

  test('F20 requester mismatch preserves token, actor, storage and logical state before a matching claim', async () => {
    const session = makeSession('f20-retention', 'hnd_f20-retention');
    session.chainId = 'chain-plan/table#01';
    session.continuityScopeId = 'request-original';
    session.state.nodes.forEach((node) => {
      node.origin = 'planned';
    });
    session.state.currentNodeId = 'n2';
    session.state.stepStates!.set('n1', {
      state: 'completed',
      isPlaceholder: false,
      respondedAt: 17,
      completedAt: 18,
    });
    session.executionOrder = ['n1'];
    session.reviews = {
      n2: {
        nodeId: 'n2',
        kind: 'gate',
        phase: 'awaiting-verdict',
        combinedPrompt: '',
        gateIds: ['quality'],
        prompts: [],
        createdAt: 19,
        attemptCount: 1,
        maxAttempts: 2,
        previousResponse: 'retained capture',
        reviewedOutput: 'retained report',
      },
    };
    await donor.save([session], { ...DONOR, organizationId: 'storage-org' });
    const store = new ChainSessionStore(
      createLogger(),
      new StubTextReferenceStore() as any,
      {
        cleanupIntervalMs: 1000,
        defaultScope: { workspaceId: 'ws-a', organizationId: 'storage-org' },
      },
      engine,
      claimer
    );
    try {
      const refused = await store.claimHandoff('hnd_f20-retention', {
        continuityScopeId: 'foreign',
      });
      expect(
        engine.queryOne(
          'SELECT run_owner_pid, workspace_id, handoff_token FROM chain_runs WHERE session_id = ?',
          [session.sessionId]
        )
      ).toEqual({
        run_owner_pid: 'pid-donor',
        workspace_id: 'ws-a',
        handoff_token: 'hnd_f20-retention',
      });
      expect(refused).toEqual({
        status: 'request-continuity-mismatch',
        runContinuityScopeId: 'request-original',
        requestContinuityScopeId: 'foreign',
      });
      expect(store.hasActiveSession(session.sessionId)).toBe(false);
      const retained = (await donor.load(DONOR)).find(
        (run) => run.sessionId === session.sessionId
      )!;
      expect(retained.continuityScopeId).toBe('request-original');
      expect(retained.chainId).toBe('chain-plan/table#01');
      expect(retained.blueprint).toEqual(session.blueprint);
      expect(retained.state.nodes).toEqual(session.state.nodes);
      expect(retained.state.currentNodeId).toBe('n2');
      expect(retained.state.stepStates?.get('n1')).toEqual(session.state.stepStates!.get('n1'));
      expect(retained.executionOrder).toEqual(['n1']);
      expect(retained.reviews?.['n2']).toEqual(session.reviews['n2']);
      expect(
        await store.claimHandoff('hnd_f20-retention', { continuityScopeId: 'request-original' })
      ).toMatchObject({ status: 'claimed', session: { continuityScopeId: 'request-original' } });
      expect(
        engine.queryOne(
          'SELECT run_owner_pid, workspace_id, handoff_token FROM chain_runs WHERE session_id = ?',
          [session.sessionId]
        )
      ).toEqual({
        run_owner_pid: String(process.pid),
        workspace_id: 'ws-a',
        handoff_token: null,
      });
      expect(store.hasActiveSession(session.sessionId)).toBe(true);
    } finally {
      await store.cleanup();
    }
  });

  test.each([undefined, 'default'])(
    'F20 meaningful requester refuses stored continuity %s without burning',
    async (continuity) => {
      const id = `f20-missing-${String(continuity)}`;
      const token = `hnd_${id}`;
      const session = makeSession(id, token);
      session.continuityScopeId = continuity;
      await donor.save([session], DONOR);
      expect(claimer.claimRunByToken(token, CLAIMER, 'request-original')).toEqual({
        status: 'request-continuity-mismatch',
        runContinuityScopeId: continuity,
        requestContinuityScopeId: 'request-original',
      });
      expect((await donor.load(DONOR)).find((run) => run.sessionId === id)?.handoffToken).toBe(
        token
      );
      expect(claimer.claimRunByToken(token, CLAIMER).status).toBe('claimed');
    }
  );

  test.each([
    ['absent', undefined, 'foreign', 'claimed'],
    ['default', { continuityScopeId: 'default', workspaceId: 'default' }, 'foreign', 'claimed'],
    // An organization owns workspaces and is not one: a requester naming only an organization
    // names no workspace, so it is unscoped like the two cases above. It is refused for nothing
    // an organization could claim; a requester naming a different WORKSPACE still is (below).
    [
      'organization only',
      buildIdentityScope({ workspaceId: 'default', organizationId: 'org-request' }),
      'foreign',
      'claimed',
    ],
    [
      'foreign workspace',
      buildIdentityScope({ workspaceId: 'ws-requested', organizationId: 'org-request' }),
      'foreign',
      'request-continuity-mismatch',
    ],
  ] as const)(
    'F20 manager preserves %s requester normalization and PID storage ownership',
    async (label, requestScope, continuity, status) => {
      const session = makeSession(`f20-normalize-${label}`, `hnd_f20-${label}`);
      session.chainId = `chain-f20-normalize-${label.replace(/ /g, '-')}#0`;
      session.continuityScopeId = continuity;
      await donor.save([session], DONOR);
      const store = new ChainSessionStore(
        createLogger(),
        new StubTextReferenceStore() as any,
        { cleanupIntervalMs: 1000, defaultScope: { workspaceId: 'ws-a' } },
        engine,
        claimer
      );
      try {
        const result = await store.claimHandoff(`hnd_f20-${label}`, requestScope);
        expect(result.status).toBe(status);
        if (status === 'request-continuity-mismatch') {
          expect(result).toEqual({
            status,
            runContinuityScopeId: 'foreign',
            requestContinuityScopeId: 'ws-requested',
          });
          expect(store.hasActiveSession(session.sessionId)).toBe(false);
          expect(
            (await donor.load(DONOR)).find((run) => run.sessionId === session.sessionId)
              ?.handoffToken
          ).toBe(`hnd_f20-${label}`);
        } else {
          expect(
            engine.queryOne(
              'SELECT run_owner_pid, workspace_id FROM chain_runs WHERE session_id = ?',
              [session.sessionId]
            )
          ).toEqual({ run_owner_pid: String(process.pid), workspace_id: 'ws-a' });
        }
      } finally {
        await store.cleanup();
      }
    }
  );

  test('a claim from another workspace is refused and leaves the row untouched', async () => {
    await donor.save([makeSession('s-ws', 'hnd_token-4')], DONOR);

    const result = claimer.claimRunByToken('hnd_token-4', FOREIGN_WS);

    expect(result).toEqual({
      status: 'workspace-mismatch',
      rowWorkspaceId: 'ws-a',
      claimantWorkspaceId: 'ws-b',
    });
    expect((await donor.load(DONOR)).find((s) => s.sessionId === 's-ws')?.handoffToken).toBe(
      'hnd_token-4'
    );
  });
  test.each([
    undefined,
    null,
    {},
    [],
    'bad',
    { parsedCommand: {} },
    { parsedCommand: { promptId: 'p1' }, executionPlan: null },
  ])('C1 incompatible blueprint %j refuses without changing rows', async (blueprint) => {
    const session = makeSession('c1-invalid', 'hnd_c1-invalid');
    await donor.save([session], DONOR);
    const state = engine.queryOne<{ state: string }>(
      'SELECT state FROM chain_runs WHERE session_id = ?',
      [session.sessionId]
    )!.state;
    engine.run('UPDATE chain_runs SET state = ? WHERE session_id = ?', [
      JSON.stringify({ ...JSON.parse(state), blueprint }),
      session.sessionId,
    ]);
    const before = snapshot();
    expect(claimer.claimRunByToken('hnd_c1-invalid', CLAIMER)).toEqual({
      status: 'no-blueprint',
      chainId: session.chainId,
    });
    expect(snapshot()).toEqual(before);
  });

  test.each(['completed', 'failed', 'cancelled', 'workspace', 'continuity'] as const)(
    'C1 %s refusal preserves every row',
    async (kind) => {
      const session = makeSession('c1-refusal', 'hnd_c1-refusal');
      if (kind !== 'workspace' && kind !== 'continuity') session.runStatus = kind;
      await donor.save([session], DONOR);
      const before = snapshot();
      const result = claimer.claimRunByToken(
        'hnd_c1-refusal',
        kind === 'workspace' ? FOREIGN_WS : CLAIMER,
        kind === 'continuity' ? 'foreign' : undefined
      );
      expect(result.status).toBe(
        kind === 'workspace'
          ? 'workspace-mismatch'
          : kind === 'continuity'
            ? 'request-continuity-mismatch'
            : 'unknown-token'
      );
      expect(snapshot()).toEqual(before);
    }
  );

  test.each(['inserted', 'remainder'] as const)(
    'C1 compatible %s nodes and null pointer claim',
    async (origin) => {
      const session = makeSession(`c1-compatible-${origin}`, 'hnd_c1-compatible');
      session.state.nodes[1]!.origin = origin;
      session.state.currentNodeId = null;
      session.runStatus = 'working';
      await donor.save([session], DONOR);
      expect(claimer.claimRunByToken('hnd_c1-compatible', CLAIMER)).toMatchObject({
        status: 'claimed',
        session: { state: { currentNodeId: null, nodes: [{}, { origin }] } },
      });
    }
  );

  test.each(['nested', 'busy', 'locked', 'zero', 'throw'])(
    'C1 %s transfer boundary',
    async (kind) => {
      const session = makeSession(`c1-boundary-${kind}`, 'hnd_c1-boundary');
      await donor.save([session], DONOR);
      const before = snapshot(),
        query = engine.queryOne.bind(engine);
      const sibling = new DatabaseSync(path.join(tmpRoot, 'runtime-state', 'state.db'));
      sibling.exec('PRAGMA busy_timeout=0');
      engine.run('PRAGMA busy_timeout=0');
      if (kind === 'busy') sibling.exec('BEGIN IMMEDIATE');
      let callerCommitted = false,
        updateSeen = false;
      const spy = jest.spyOn(engine, 'queryOne').mockImplementation((sql, params) => {
        if (sql.includes('UPDATE chain_runs')) {
          updateSeen = true;
          if (kind === 'zero') return null;
          if (kind === 'locked')
            expect(() =>
              sibling
                .prepare('UPDATE chain_runs SET state = ? WHERE session_id = ?')
                .run('{"blueprint":null}', session.sessionId)
            ).toThrow(/locked|busy/);
          const result = query(sql, params);
          if (kind === 'throw') throw new Error('C1 after transfer');
          return result;
        }
        return query(sql, params);
      });
      try {
        if (kind === 'nested') {
          engine.beginTransaction('immediate');
          engine.run('UPDATE chain_runs SET last_activity = 7 WHERE session_id = ?', [
            session.sessionId,
          ]);
          const caller = snapshot();
          expect(() => claimer.claimRunByToken('hnd_c1-boundary', CLAIMER)).toThrow(/transaction/);
          expect(snapshot()).toEqual(caller);
          expect(
            sibling
              .prepare('SELECT last_activity FROM chain_runs WHERE session_id = ?')
              .get(session.sessionId)
          ).toEqual({ last_activity: 1 });
          engine.commit();
          callerCommitted = true;
          expect(
            sibling
              .prepare('SELECT last_activity FROM chain_runs WHERE session_id = ?')
              .get(session.sessionId)
          ).toEqual({ last_activity: 7 });
        } else if (kind === 'throw' || kind === 'busy')
          expect(() => claimer.claimRunByToken('hnd_c1-boundary', CLAIMER)).toThrow(
            kind === 'busy' ? /locked|busy/ : 'C1 after transfer'
          );
        else
          expect(claimer.claimRunByToken('hnd_c1-boundary', CLAIMER).status).toBe(
            kind === 'zero' ? 'unknown-token' : 'claimed'
          );
        if (kind === 'throw' || kind === 'zero' || kind === 'busy')
          expect(snapshot()).toEqual(before);
        if (kind !== 'nested' && kind !== 'busy') expect(updateSeen).toBe(true);
      } finally {
        spy.mockRestore();
        sibling.close();
        if (kind === 'nested' && !callerCommitted) {
          try {
            engine.rollback();
          } catch {
            /* A failing claim may have ended the caller transaction. */
          }
        }
      }
    }
  );
  const realStore = () =>
    new ChainSessionStore(
      createLogger(),
      new StubTextReferenceStore() as any,
      { cleanupIntervalMs: 100000, defaultScope: { workspaceId: 'ws-a' } },
      engine
    );
  test.each([
    'absent',
    'incompatible',
    'legacy',
    'chain',
    'inserted',
    'remainder',
    'detached',
  ] as const)('C2 real-store %s custody', async (kind) => {
    const session = makeSession(`c2-${kind}`, `hnd_c2-${kind}`);
    session.chainId = `chain-c2-${kind}#1`;
    session.state.nodes.forEach((node) => {
      node.origin = 'planned';
    });
    if (kind === 'absent') delete session.blueprint;
    if (kind === 'incompatible')
      session.blueprint = { parsedCommand: {} } as ChainSession['blueprint'];
    if (kind === 'chain')
      session.blueprint!.parsedCommand.steps = [{ nodeId: 'n1' }, { nodeId: 'n2' }];
    if (kind === 'inserted' || kind === 'remainder') session.state.nodes[1]!.origin = kind;
    if (kind === 'detached') {
      session.state.currentNodeId = null;
      session.runStatus = 'working';
      session.reviews = {
        n2: {
          nodeId: 'n2',
          kind: 'detached',
          phase: 'awaiting-verdict',
          combinedPrompt: '',
          gateIds: ['quality'],
          prompts: [],
          createdAt: 1,
          attemptCount: 1,
          maxAttempts: 2,
          reviewedOutput: 'retained report',
        },
      };
    }
    await donor.save([session], DONOR);
    const before = snapshot(),
      store = realStore();
    try {
      const result = await store.claimHandoff(`hnd_c2-${kind}`);
      if (kind === 'absent' || kind === 'incompatible') {
        expect(result.status).toBe('no-blueprint');
        expect(snapshot()).toEqual(before);
        expect(store.hasActiveSession(session.sessionId)).toBe(false);
      } else {
        expect(result).toMatchObject({
          status: 'claimed',
          session: {
            sessionId: session.sessionId,
            lifecycle: 'dormant',
            blueprint: session.blueprint,
            ...(session.reviews ? { reviews: session.reviews } : {}),
            state: { nodes: session.state.nodes, currentNodeId: session.state.currentNodeId },
          },
        });
        expect(
          engine.queryOne(
            'SELECT run_owner_pid, handoff_token FROM chain_runs WHERE session_id = ?',
            [session.sessionId]
          )
        ).toEqual({ run_owner_pid: String(process.pid), handoff_token: null });
        expect(
          store.getSessionByChainIdentifier(session.chainId, { includeDormant: true })?.lifecycle
        ).toBe('canonical');
      }
    } finally {
      await store.cleanup();
    }
  });
  test('C2 queued claim waits for an actual open save transaction', async () => {
    const session = makeSession('c2-wait', 'hnd_c2-wait');
    session.chainId = 'chain-c2-wait#1';
    await donor.save([session], DONOR);
    const store = realStore();
    await store.createSession('c2-local', 'chain-c2-local#1', 1);
    let release!: () => void, entered!: () => void;
    const hold = new Promise<void>((resolve) => {
        release = resolve;
      }),
      ready = new Promise<void>((resolve) => {
        entered = resolve;
      });
    const registry = (store as unknown as { runRegistry: ChainRunRegistry }).runRegistry;
    const save = registry.save.bind(registry),
      transfer = jest.spyOn(registry, 'claimRunByToken');
    const blockedSave = jest.spyOn(registry, 'save').mockImplementationOnce(async (...args) => {
      const result = await save(...args);
      entered();
      await hold;
      return result;
    });
    const pending = store.mintHandoffToken('c2-local');
    await ready;
    const observer = new DatabaseSync(path.join(tmpRoot, 'runtime-state', 'state.db'));
    observer.exec('PRAGMA busy_timeout=0');
    const claim = store
      .claimHandoff('hnd_c2-wait')
      .catch((error) => ({ status: 'claim-error', error }));
    try {
      expect(() => observer.exec('BEGIN IMMEDIATE')).toThrow(/locked|busy/);
      await Promise.resolve();
      await Promise.resolve();
      expect(transfer).not.toHaveBeenCalled();
      release();
      await pending;
      expect(await claim).toMatchObject({
        status: 'claimed',
        session: { sessionId: session.sessionId },
      });
      expect(transfer).toHaveBeenCalledTimes(1);
    } finally {
      release();
      await pending;
      await claim;
      observer.close();
      blockedSave.mockRestore();
      transfer.mockRestore();
      await store.cleanup();
    }
  });
});

describe('ChainSessionStore handoff verbs', () => {
  /** A registry double whose claim result the test chooses. */
  function fakeRegistry(claim: ClaimRunResult, evictOnSave: string[] = []): ChainRunRegistry {
    return {
      ensureInitialized: jest.fn(async () => {}),
      load: jest.fn(async () => []),
      save: jest.fn(async () => evictOnSave),
      claimRunByToken: jest.fn(() => claim),
      deleteRunsForOwners: jest.fn(() => []),
      findRunsOwnedByOthers: jest.fn(() => new Set<string>()),
      readOwnedControlRun: jest.fn(() => {
        throw new Error('fakeRegistry does not model selected-control custody');
      }),
      saveSelectedControlRun: jest.fn(() => {
        throw new Error('fakeRegistry does not model selected-control custody');
      }),
    };
  }

  function makeStore(registry: ChainRunRegistry): ChainSessionStore {
    jest
      .spyOn(ChainSessionStore.prototype as any, 'startCleanupScheduler')
      .mockImplementation(() => {});
    return new ChainSessionStore(
      createLogger(),
      new StubTextReferenceStore() as any,
      { cleanupIntervalMs: 1000 },
      undefined,
      registry
    );
  }

  test('mint returns a token, stores it on the session, and refuses terminal runs', async () => {
    const store = makeStore(fakeRegistry({ status: 'unknown-token' }));
    await store.createSession('s1', 'chain-demo#1', 2);

    const minted = await store.mintHandoffToken('s1');

    expect(minted?.chainId).toBe('chain-demo#1');
    expect(minted?.token).toMatch(/^hnd_/);
    expect(store.getSession('s1')?.handoffToken).toBe(minted?.token);

    await store.cancelChain('s1');
    expect(await store.mintHandoffToken('s1')).toBeUndefined();
    await store.cleanup();
  });

  test('claim loads the transferred run into memory as dormant', async () => {
    const store = makeStore(fakeRegistry({ status: 'claimed', session: makeSession('s-in') }));

    const result = await store.claimHandoff('hnd_x');

    expect(result.status).toBe('claimed');
    // Parked dormant on arrival, like every persisted run on load… (read the map directly:
    // every public accessor promotes a dormant run, which is the behavior under test next)
    const activeSessions = (store as any).activeSessions as Map<string, ChainSession>;
    expect(activeSessions.get('s-in')?.lifecycle).toBe('dormant');
    // …and promoted by the explicit resume the claimer issues next.
    const loaded = store.getSessionByChainIdentifier('chain-demo#1', { includeDormant: true });
    expect(loaded?.sessionId).toBe('s-in');
    expect(loaded?.lifecycle).toBe('canonical');
    await store.cleanup();
  });

  test('claim refuses a run with no blueprint and does not load it', async () => {
    const bare = makeSession('s-bare');
    delete bare.blueprint;
    const store = makeStore(fakeRegistry({ status: 'no-blueprint', chainId: bare.chainId }));

    const result = await store.claimHandoff('hnd_y');

    expect(result).toEqual({ status: 'no-blueprint', chainId: 'chain-demo#1' });
    expect(store.hasActiveSession('s-bare')).toBe(false);
    await store.cleanup();
  });

  test('a run the registry reports as claimed elsewhere is evicted on save', async () => {
    const store = makeStore(fakeRegistry({ status: 'unknown-token' }, ['s-gone']));
    await store.createSession('s-gone', 'chain-demo#1', 2);
    // createSession already persisted once; the fake reports the eviction on that save.

    expect(store.hasActiveSession('s-gone')).toBe(false);
    await store.cleanup();
  });
});

/**
 * The manager-level refusals that only exist over a REAL shared database: `claimHandoff` reads the
 * token's row before the registry transfers it (`findHeldChainIdForToken`), and a registry double
 * gives the store no engine to read it from. Two servers on one state.db are modelled as a donor
 * registry and a claiming store over one engine, each with its own run-owner scope.
 */
describe('ChainSessionStore handoff refusals over a shared database', () => {
  let tmpRoot: string;
  let engine: SqliteEngine;
  let donor: DirectChainRunRegistry;
  const stores: ChainSessionStore[] = [];

  /** A claiming server: its own run owner, the donor's workspace, the shared engine. */
  async function makeClaimer(owner: string): Promise<ChainSessionStore> {
    jest
      .spyOn(ChainSessionStore.prototype as any, 'startCleanupScheduler')
      .mockImplementation(() => {});
    const store = new ChainSessionStore(
      createLogger(),
      new StubTextReferenceStore() as any,
      { cleanupIntervalMs: 1000, defaultScope: { continuityScopeId: owner, workspaceId: 'ws-a' } },
      engine
    );
    await (store as any).initPromise;
    stores.push(store);
    return store;
  }

  /** A donor-owned row carrying `token`, for `chainId`, in continuity scope `scope`. */
  async function seedDonorRow(
    sessionId: string,
    chainId: string,
    scope: string,
    token: string,
    owner: StateStoreOptions = DONOR
  ): Promise<void> {
    await donor.save(
      [{ ...makeSession(sessionId, token), chainId, continuityScopeId: scope }],
      owner
    );
  }

  function rowOf(
    sessionId: string
  ): { run_owner_pid: string; handoff_token: string | null } | null {
    return engine.queryOne<{ run_owner_pid: string; handoff_token: string | null }>(
      'SELECT run_owner_pid, handoff_token FROM chain_runs WHERE session_id = ?',
      [sessionId]
    );
  }

  beforeAll(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-refusal-'));
    engine = await SqliteEngine.getInstance(createLogger() as any, {
      dbPath: path.join(tmpRoot, 'runtime-state', 'state.db'),
    });
    await engine.initialize();
    donor = new DirectChainRunRegistry(engine);
  });

  afterAll(async () => {
    for (const store of stores) await store.cleanup();
    await engine.shutdown();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  test('a claim whose chain id names a different run held here in the same scope is refused, and the run stays with its owner (R62)', async () => {
    const claimer = await makeClaimer('pid-claimer-held');
    // The claimer's run is persisted first, so its number is reserved before the donor row exists;
    // the donor then writes the same chain id straight through its registry — a pre-R62 pair.
    await claimer.createSession(
      's-local-held',
      'chain-held#1',
      2,
      {},
      { continuityScopeId: 'scope-a' }
    );
    await seedDonorRow('s-donor-held', 'chain-held#1', 'scope-a', 'hnd_held');
    const transfer = jest.spyOn(DirectChainRunRegistry.prototype, 'claimRunByToken');

    const result = await claimer.claimHandoff('hnd_held');

    expect(result).toEqual({ status: 'chain-id-held', chainId: 'chain-held#1' });
    // Refused before the transfer: the registry was never asked, so the row is still the donor's.
    expect(transfer).not.toHaveBeenCalled();
    expect(rowOf('s-donor-held')).toEqual({
      run_owner_pid: 'pid-donor',
      handoff_token: 'hnd_held',
    });
    expect(claimer.hasActiveSession('s-donor-held')).toBe(false);
    transfer.mockRestore();
  });

  test('control: the same chain id held here under ANOTHER scope does not block the claim', async () => {
    const claimer = await makeClaimer('pid-claimer-free');
    await claimer.createSession(
      's-local-free',
      'chain-free#1',
      2,
      {},
      { continuityScopeId: 'scope-b' }
    );
    await seedDonorRow('s-donor-free', 'chain-free#1', 'scope-a', 'hnd_free');

    const result = await claimer.claimHandoff('hnd_free');

    expect(result.status).toBe('claimed');
    expect(rowOf('s-donor-free')).toEqual({
      run_owner_pid: 'pid-claimer-free',
      handoff_token: null,
    });
    expect(claimer.hasActiveSession('s-donor-free')).toBe(true);
  });

  test('a registry refusal other than claimed is returned unchanged and loads nothing', async () => {
    const claimer = await makeClaimer('pid-claimer-ws');
    await seedDonorRow('s-donor-ws', 'chain-ws#1', 'scope-a', 'hnd_ws', FOREIGN_WS);

    const result = await claimer.claimHandoff('hnd_ws');

    expect(result).toEqual({
      status: 'workspace-mismatch',
      rowWorkspaceId: 'ws-b',
      claimantWorkspaceId: 'ws-a',
    });
    expect(rowOf('s-donor-ws')).toEqual({ run_owner_pid: 'pid-other', handoff_token: 'hnd_ws' });
    expect(claimer.hasActiveSession('s-donor-ws')).toBe(false);
  });

  test('a token no row carries falls through the held-chain check to the registry, which refuses it', async () => {
    const claimer = await makeClaimer('pid-claimer-unknown');
    const transfer = jest.spyOn(DirectChainRunRegistry.prototype, 'claimRunByToken');

    const result = await claimer.claimHandoff('hnd_never-minted');

    expect(result).toEqual({ status: 'unknown-token' });
    // Positive control for the fall-through: the registry WAS asked, once, with this token, the
    // claimer's own run scope as the new owner, and no request-continuity filter (none was given).
    expect(transfer).toHaveBeenCalledTimes(1);
    expect(transfer).toHaveBeenCalledWith(
      'hnd_never-minted',
      { continuityScopeId: 'pid-claimer-unknown', workspaceId: 'ws-a' },
      undefined,
      expect.any(Function)
    );
    expect((claimer as any).activeSessions.size).toBe(0);
    transfer.mockRestore();
  });

  test('a mint from a foreign scope returns undefined and writes no token; the owning scope mints', async () => {
    const store = await makeClaimer('pid-minter');
    await store.createSession(
      's-mint-scope',
      'chain-mint#1',
      2,
      {},
      { continuityScopeId: 'scope-a' }
    );

    expect(
      await store.mintHandoffToken('s-mint-scope', { continuityScopeId: 'scope-b' })
    ).toBeUndefined();
    expect(store.getSession('s-mint-scope')?.handoffToken).toBeUndefined();
    expect(rowOf('s-mint-scope')?.handoff_token).toBeNull();

    const minted = await store.mintHandoffToken('s-mint-scope', { continuityScopeId: 'scope-a' });
    expect(minted?.token).toMatch(/^hnd_/);
    expect(rowOf('s-mint-scope')?.handoff_token).toBe(minted?.token);
  });

  describe('paused custody (R-T1.3-CUSTODY)', () => {
    const PAUSE = { kind: 'conversation' as const, nodeId: 'n1', pausedAt: 5 };
    const P = { continuityScopeId: 'scope-p' };
    const raw = (id: string) => ({
      run: engine.queryOne<Record<string, unknown>>(
        'SELECT * FROM chain_runs WHERE session_id = ?',
        [id]
      ),
      nodes: engine.query('SELECT * FROM chain_run_nodes WHERE session_id = ? ORDER BY position', [
        id,
      ]),
    });
    /** A donor-owned paused row carrying a review, a node milestone and its own credential. */
    async function seedPaused(id: string, edit?: (s: ChainSession) => void): Promise<string> {
      const session = { ...makeSession(id, `hnd_${id}`), chainId: `chain-${id}#1`, ...P };
      session.conversationPause = PAUSE;
      session.state.stepStates!.set('n1', {
        state: 'working',
        isPlaceholder: false,
        renderedAt: 3,
      });
      session.reviews = {
        n1: {
          nodeId: 'n1',
          kind: 'gate',
          phase: 'awaiting-verdict',
          combinedPrompt: '',
          gateIds: ['quality'],
          prompts: [],
          createdAt: 4,
          attemptCount: 1,
          maxAttempts: 2,
        },
      };
      edit?.(session);
      await donor.save([session], DONOR);
      return `hnd_${id}`;
    }

    test('two successive claims each return a fresh successor and change only owner + credential', async () => {
      const token = await seedPaused('p-twice');
      const original = raw('p-twice');
      const [first, second] = [await makeClaimer('pid-first'), await makeClaimer('pid-second')];
      const one = await first.claimHandoff(token, P);
      const successor1 = (one.status === 'claimed' && one.session.handoffToken) || '';
      expect(successor1).toMatch(/^hnd_/);
      expect(successor1).not.toBe(token);
      expect(raw('p-twice')).toEqual({
        run: { ...original.run, run_owner_pid: 'pid-first', handoff_token: successor1 },
        nodes: original.nodes,
      });
      expect(first.getSession('p-twice')).toMatchObject({
        handoffToken: successor1,
        conversationPause: PAUSE,
      });
      expect(await second.claimHandoff(token, P)).toEqual({ status: 'unknown-token' });

      const two = await second.claimHandoff(successor1, P);
      const successor2 = (two.status === 'claimed' && two.session.handoffToken) || '';
      expect(successor2).toMatch(/^hnd_/);
      expect([token, successor1]).not.toContain(successor2);
      const claimed = raw('p-twice');
      expect(claimed).toEqual({
        run: { ...original.run, run_owner_pid: 'pid-second', handoff_token: successor2 },
        nodes: original.nodes,
      });
      expect(await first.claimHandoff(successor1, P)).toEqual({ status: 'unknown-token' });

      // The displaced owner can neither control nor bulk-overwrite the claimed row.
      expect(
        await first.resumeConversation('p-twice', first.getConversationControlScope('scope-p'))
      ).toMatchObject({ outcome: 'refused', reason: 'ownership-lost' });
      expect(first.hasActiveSession('p-twice')).toBe(false);
      expect(await donor.save([makeSession('p-twice', token)], DONOR)).toEqual(['p-twice']);
      expect(raw('p-twice')).toEqual(claimed);
    });

    test.each([
      ['foreign continuity', { continuityScopeId: 'scope-other' }],
      ['default continuity', undefined],
    ] as const)('%s refuses as unknown-token without consuming', async (label, request) => {
      const id = `p-${label.replace(/ /g, '-')}`;
      const token = await seedPaused(id);
      const before = raw(id);
      const claimer = await makeClaimer(`pid-${id}`);
      expect(await claimer.claimHandoff(token, request)).toEqual({ status: 'unknown-token' });
      expect(raw(id)).toEqual(before);
      expect(claimer.hasActiveSession(id)).toBe(false);
    });

    test('exact namespace only: no NULL-as-unknown, no factory throws, then the exact claim lands', async () => {
      const token = await seedPaused('p-namespace');
      const before = raw('p-namespace');
      const registry = new DirectChainRunRegistry(engine);
      const mint = () => 'hnd_successor';
      for (const scope of [
        { continuityScopeId: 'pid-x' },
        { continuityScopeId: 'pid-x', workspaceId: 'ws-b' },
      ])
        expect(registry.claimRunByToken(token, scope, 'scope-p', mint)).toEqual({
          status: 'unknown-token',
        });
      // An organization is the owner, not part of the namespace: naming one changes nothing.
      const exact = { continuityScopeId: 'pid-x', workspaceId: 'ws-a', organizationId: 'org' };
      expect(() => registry.claimRunByToken(token, exact, 'scope-p')).toThrow('factory');
      expect(raw('p-namespace')).toEqual(before);
      expect(registry.claimRunByToken(token, exact, 'scope-p', mint).status).toBe('claimed');
    });

    test('no-blueprint and terminal paused rows refuse with owner and token unchanged', async () => {
      const bare = await seedPaused('p-bare', (s) => delete s.blueprint);
      const ended = await seedPaused('p-ended', (s) => (s.runStatus = 'cancelled'));
      const before = [raw('p-bare'), raw('p-ended')];
      const claimer = await makeClaimer('pid-refuse');
      expect(await claimer.claimHandoff(bare, P)).toEqual({
        status: 'no-blueprint',
        chainId: 'chain-p-bare#1',
      });
      expect(await claimer.claimHandoff(ended, P)).toEqual({ status: 'unknown-token' });
      expect([raw('p-bare'), raw('p-ended')]).toEqual(before);
    });

    test('standalone handoff while paused rotates through the selected commit and keeps the pause', async () => {
      const store = await makeClaimer('pid-paused-minter');
      await store.createSession(
        'p-mint',
        'chain-p-mint#1',
        2,
        {},
        { continuityScopeId: 'scope-m' }
      );
      const paused = await store.pauseConversation(
        'p-mint',
        store.getConversationControlScope('scope-m')
      );
      const before = raw('p-mint');
      const clockless = (nodes: unknown[]) =>
        nodes.map((node) => ({ ...(node as object), updated_at: 0 }));
      expect(await store.mintHandoffToken('p-mint', { continuityScopeId: 'x' })).toBeUndefined();
      expect(raw('p-mint')).toEqual(before);

      const minted = await store.mintHandoffToken('p-mint', { continuityScopeId: 'scope-m' });
      expect(minted?.token).toMatch(/^hnd_/);
      expect(minted?.token).not.toBe(paused.outcome === 'paused' && paused.token);
      const after = raw('p-mint');
      expect(after.run).toEqual({ ...before.run, handoff_token: minted?.token });
      expect(clockless(after.nodes)).toEqual(clockless(before.nodes));
      expect(store.getSession('p-mint')?.conversationPause).toMatchObject({ kind: 'conversation' });

      // Malformed paused-without-token refuses and mints nothing.
      engine.run('UPDATE chain_runs SET handoff_token = NULL WHERE session_id = ?', ['p-mint']);
      delete store.getSession('p-mint')!.handoffToken;
      expect(await store.mintHandoffToken('p-mint', { continuityScopeId: 'scope-m' })).toBe(
        undefined
      );
      expect(raw('p-mint').run?.['handoff_token']).toBeNull();
    });
  });
});
