// @lifecycle canonical - The footer lines that ask for a verdict and announce a step's shell check.
import { describe, expect, test } from '@jest/globals';

import {
  stepCheckLine,
  verdictRequestLines,
} from '../../../../src/engine/execution/formatting/step-grading-lines.js';

import type { PromptRequestContext } from '../../../../src/engine/execution/context/index.js';

const NEXT = 'Next: chain_id="c#1", user_response="<your step output>", gate_verdict=';
const PLAIN = '{"overall": "PASS|FAIL", "rationale": "<why>"}';
const WITH_REMINDERS =
  '{"overall": "PASS|FAIL", "rationale": "<why>", "reminders": {"satisfied": [], "not_applicable": []}}';

const call = (
  reminders: ReadonlyArray<{ id: string; name: string }> | undefined,
  gateTiers?: Record<string, string>
): PromptRequestContext =>
  ({
    hasPendingReview: () => gateTiers !== undefined,
    state: { session: {} },
    sessionContext: gateTiers === undefined ? {} : { pendingReview: { gateTiers } },
    executionResults: { metadata: { reminders } },
  }) as unknown as PromptRequestContext;

describe('the lines that say how an answer is graded', () => {
  test('a step with no reminder asks for the plain verdict', () => {
    expect(verdictRequestLines(call(undefined), 'c#1')).toEqual([NEXT + PLAIN]);
  });

  test('a step with reminders asks for them and names each id', () => {
    const lines = verdictRequestLines(call([{ id: 'tone', name: 'Tone' }]), 'c#1');
    expect(lines[0]).toBe(NEXT + WITH_REMINDERS);
    expect(lines[1]).toContain('`tone` (Tone)');
    expect(lines).toHaveLength(2);
  });

  test("an open review asks by its own gates, not by the rendered step's reminders", () => {
    const rendered = [{ id: 'tone', name: 'Tone' }];
    expect(verdictRequestLines(call(rendered, { g: 'judgement' }), 'c#1')).toEqual([NEXT + PLAIN]);
    expect(verdictRequestLines(call(undefined, { g: 'reminder' }), 'c#1')).toEqual([
      NEXT + WITH_REMINDERS,
    ]);
  });

  test("a held delegated step's answer slot ends with its worker's block", () => {
    const held = (nodeId: string): PromptRequestContext =>
      ({
        ...call(undefined, { g: 'judgement' }),
        state: { session: { delegatedStep: { nodeId: 'n2', token: 'n2' } } },
        sessionContext: { pendingReview: { nodeId, gateTiers: { g: 'judgement' } } },
      }) as unknown as PromptRequestContext;

    const [asked] = verdictRequestLines(held('n2'), 'c#1');
    expect(asked).toContain('HANDOFF RESULT');
    expect(asked).toContain('node: n2');
    expect(verdictRequestLines(held('n1'), 'c#1')).toEqual([NEXT + PLAIN]);
  });

  const armed = (
    attemptCount: number,
    maxAttempts: number,
    { chainComplete = false, phase = 'open' } = {}
  ): PromptRequestContext =>
    ({
      state: {
        session: { chainComplete },
        gates: {
          pendingShellVerification: {
            attemptCount,
            maxAttempts,
            shellVerify: { command: 'npm test' },
          },
        },
      },
      sessionContext: { pendingReview: { phase } },
    }) as unknown as PromptRequestContext;

  test('a check is announced until its first run', () => {
    expect(stepCheckLine(armed(0, 1))).toEqual([
      'Check: `npm test` runs on your answer to this step (1 attempt).',
    ]);
    expect(stepCheckLine(armed(0, 5))[0]).toContain('(5 attempts)');
    expect(stepCheckLine(armed(1, 5))).toEqual([]);
  });

  test('a reply that asks for no answer announces no check', () => {
    expect(stepCheckLine(armed(0, 5, { chainComplete: true }))).toEqual([]);
    expect(stepCheckLine(armed(0, 5, { phase: 'exhausted' }))).toEqual([]);
    const saved = (savedResult: string): PromptRequestContext =>
      ({
        ...armed(0, 5),
        executionResults: { metadata: { savedResult } },
      }) as unknown as PromptRequestContext;
    expect(stepCheckLine(saved('unjudged'))).toEqual([]);
    expect(stepCheckLine(saved('correction-due'))).toHaveLength(1);
  });
});
