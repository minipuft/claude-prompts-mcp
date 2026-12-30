import { describe, expect, test } from '@jest/globals';

import { DelegationRenderer } from '../../../src/engine/execution/delegation/renderer.js';
import {
  CLAUDE_CODE_DEFAULT_AGENT_TYPE,
  ClaudeCodeStrategy,
  CodexStrategy,
  CursorStrategy,
  GeminiStrategy,
  NeutralStrategy,
  OpenCodeStrategy,
  getHandoffFooterInstruction,
  getHandoffFooterPrefix,
  getHandoffProfileStatus,
  resolveDelegationStrategy,
} from '../../../src/engine/execution/delegation/strategy.js';

import type { DelegationPayload } from '../../../src/engine/execution/delegation/types.js';
import type { DelegationStrategy } from '../../../src/engine/execution/delegation/strategy.js';

/**
 * R-1/S7 retarget (2026-08-18): `render()` and the ExecutionEnvelope were the retired handoff
 * path (envelope content now travels in the operator-rendered EXECUTION BRIEF). These tests
 * exercise the two surviving render modes: the current-step handoff that points at the brief,
 * and the next-step one-line advisory.
 */
describe('DelegationRenderer', () => {
  const basePayload: DelegationPayload = {
    stepNumber: 2,
    totalSteps: 3,
    promptName: 'research',
    gateCount: 0,
    hasGates: false,
    nodeToken: 'n2',
    mode: 'blocking',
  };

  test('current-step handoff renders header, instructions, and the brief pointer', () => {
    const renderer = new DelegationRenderer();
    const result = renderer.renderCurrentStepHandoff(basePayload);

    expect(result).toContain('HANDOFF: Execute Step 2 ("research")');
    expect(result).toContain('subagent_type: "general-purpose"');
    expect(result).toContain('HANDOFF INSTRUCTIONS');
    expect(result).toContain('Pass the EXECUTION BRIEF above');
    expect(result).not.toContain('Pass ALL content above');
    expect(result).toContain('CONSTRAINT');
    expect(result).toContain('BLOCKED');
  });

  test('a detached handoff tells the parent not to wait and to report later by its token', () => {
    const renderer = new DelegationRenderer();
    const detached = renderer.renderCurrentStepHandoff({ ...basePayload, mode: 'detached' });
    expect(detached).toContain('Do NOT wait for the sub-agent');
    expect(detached).toContain('"node: n2" line routes it back to this step');
    expect(detached).toContain('The run cannot complete until this step has reported');
    expect(detached).not.toContain('to continue the chain');

    // Control: the blocking handoff keeps its one result line and none of the detached ones.
    const blocking = renderer.renderCurrentStepHandoff(basePayload);
    expect(blocking).toContain("Include the sub-agent's result in user_response");
    expect(blocking).not.toContain('Do NOT wait');
  });

  test('a step judged after its result is saved is not told to send both', () => {
    const renderer = new DelegationRenderer();
    const gated = { ...basePayload, gateCount: 1, hasGates: true };
    for (const gateGuidanceEnabled of [true, false]) {
      const hints = { gateGuidanceEnabled, frameworkInjectionEnabled: false };
      const after = renderer.renderCurrentStepHandoff(
        { ...gated, verdictAfterResult: true },
        hints
      );
      expect(after).toContain('in user_response alone, with no gate_verdict');
      expect(after).not.toContain('along with your ratified gate_verdict');
    }
  });

  test.each([
    'task_tool_v1',
    'spawn_agent_v1',
    'gemini_subagent_v1',
    'opencode_agent_v1',
    'cursor_agent_v1',
    'neutral_v1',
  ] as const)(
    '%s: no line of a detached handoff asks for the result first',
    (delegationProfile) => {
      const clientProfile = {
        clientFamily: 'unknown' as const,
        clientId: 'any',
        clientVersion: 'test',
        delegationProfile,
      };
      const render = (mode: 'blocking' | 'detached') =>
        new DelegationRenderer().renderCurrentStepHandoff({ ...basePayload, clientProfile, mode });
      const asksFirst = /before resuming|and then resume the chain|to continue the chain/;
      expect(render('detached')).not.toMatch(asksFirst);
      // Control: the same probe finds the wait in the blocking handoff of every host.
      expect(render('blocking')).toMatch(asksFirst);
    }
  );

  test('includes model from strategy in tool call', () => {
    const renderer = new DelegationRenderer();
    const result = renderer.renderCurrentStepHandoff({ ...basePayload, subagentModel: 'heavy' });

    expect(result).toContain('model: "opus"');
  });

  test('subagentModel fast renders model haiku in the handoff', () => {
    const renderer = new DelegationRenderer();
    const result = renderer.renderCurrentStepHandoff({ ...basePayload, subagentModel: 'fast' });

    expect(result).toContain('model: "haiku"');
    expect(result).not.toContain('model: "sonnet"');
    expect(result).not.toContain('model: "opus"');
  });

  test('verdict review line renders only when the brief carries gates (R-2)', () => {
    const renderer = new DelegationRenderer();
    const gated = renderer.renderCurrentStepHandoff({
      ...basePayload,
      gateCount: 2,
      hasGates: true,
    });
    const ungated = renderer.renderCurrentStepHandoff(basePayload);

    expect(gated).toContain('Proposed Gate Review');
    expect(gated).toContain('INPUT to your gate_verdict');
    expect(ungated).not.toContain('Proposed Gate Review');
  });

  test('ratified gate_verdict hint renders when gateGuidanceEnabled and hasGates', () => {
    const renderer = new DelegationRenderer();
    const result = renderer.renderCurrentStepHandoff(
      { ...basePayload, gateCount: 1, hasGates: true },
      { gateGuidanceEnabled: true, frameworkInjectionEnabled: false }
    );

    expect(result).toContain('ratified gate_verdict');
  });

  test('selects codex strategy from payload client profile', () => {
    const renderer = new DelegationRenderer();
    const result = renderer.renderCurrentStepHandoff({
      ...basePayload,
      clientProfile: {
        clientFamily: 'codex',
        clientId: 'codex-cli',
        clientVersion: '1.0.0',
        delegationProfile: 'spawn_agent_v1',
      },
    });

    expect(result).toContain('Tool: spawn_agent');
    expect(result).not.toContain('Tool: Task');
  });

  test('selects neutral strategy from payload client profile', () => {
    const renderer = new DelegationRenderer();
    const result = renderer.renderCurrentStepHandoff({
      ...basePayload,
      clientProfile: {
        clientFamily: 'unknown',
        clientId: 'mystery-client',
        clientVersion: 'unknown',
        delegationProfile: 'neutral_v1',
      },
    });

    expect(result).toContain('Handoff: Use your client');
    expect(result).not.toContain('Tool: Task');
  });

  test('next-step advisory is one line naming the delegated step, never instructions', () => {
    const renderer = new DelegationRenderer();
    const result = renderer.renderNextStepAdvisory(basePayload);

    expect(result).toContain('Note: Step 2 ("research")');
    expect(result).toContain('EXECUTION BRIEF');
    expect(result).not.toContain('HANDOFF INSTRUCTIONS');
    expect(result.split('\n')).toHaveLength(1);
  });
});

const basePayloadForStrategy: DelegationPayload = {
  stepNumber: 2,
  totalSteps: 3,
  promptName: 'research',
  agentType: 'worker',
  gateCount: 0,
  hasGates: false,
  nodeToken: 'n2',
  mode: 'blocking',
};

describe('ClaudeCodeStrategy', () => {
  const strategy = new ClaudeCodeStrategy();

  test('resolves heavy to opus', () => {
    const payload: DelegationPayload = {
      stepNumber: 2,
      totalSteps: 3,
      promptName: 'test',
      subagentModel: 'heavy',
      gateCount: 0,
      hasGates: false,
      nodeToken: 'n2',
      mode: 'blocking',
    };
    expect(strategy.resolveModel(payload)).toBe('opus');
  });

  test('resolves standard to sonnet', () => {
    const payload: DelegationPayload = {
      stepNumber: 2,
      totalSteps: 3,
      promptName: 'test',
      subagentModel: 'standard',
      gateCount: 0,
      hasGates: false,
      nodeToken: 'n2',
      mode: 'blocking',
    };
    expect(strategy.resolveModel(payload)).toBe('sonnet');
  });

  test('resolves fast to haiku', () => {
    const payload: DelegationPayload = {
      stepNumber: 2,
      totalSteps: 3,
      promptName: 'test',
      subagentModel: 'fast',
      gateCount: 0,
      hasGates: false,
      nodeToken: 'n2',
      mode: 'blocking',
    };
    expect(strategy.resolveModel(payload)).toBe('haiku');
  });

  test('falls back to opus when gateCount >= 3', () => {
    const payload: DelegationPayload = {
      stepNumber: 2,
      totalSteps: 3,
      promptName: 'test',
      gateCount: 3,
      hasGates: true,
      nodeToken: 'n2',
      mode: 'blocking',
    };
    expect(strategy.resolveModel(payload)).toBe('opus');
  });

  test('defaults to sonnet without capability hint or high gate count', () => {
    const payload: DelegationPayload = {
      stepNumber: 2,
      totalSteps: 3,
      promptName: 'test',
      gateCount: 1,
      hasGates: true,
      nodeToken: 'n2',
      mode: 'blocking',
    };
    expect(strategy.resolveModel(payload)).toBe('sonnet');
  });

  test('formatToolCall passes a bare host-catalog agent through unchanged', () => {
    // Built-ins and ~/.claude/agents/* carry no namespace. Prefixing them with the plugin
    // namespace (the pre-2026-08-27 behaviour) named agents no Task registry had.
    const result = strategy.formatToolCall('Explore', 'sonnet', 'blocking');
    expect(result).toContain('Tool: Task');
    expect(result).toContain('subagent_type: "Explore"');
    expect(result).not.toContain('claude-prompts:');
    expect(result).toContain('model: "sonnet"');
  });

  test('formatToolCall preserves an author-namespaced plugin agent', () => {
    const result = strategy.formatToolCall('custom-plugin:my-agent', 'sonnet', 'blocking');
    expect(result).toContain('subagent_type: "custom-plugin:my-agent"');
  });

  test('formatToolCall names the host general-purpose agent when none was declared', () => {
    const result = strategy.formatToolCall(undefined, undefined, 'blocking');
    expect(result).toContain(`subagent_type: "${CLAUDE_CODE_DEFAULT_AGENT_TYPE}"`);
    expect(result).toContain('subagent_type: "general-purpose"');
    expect(result).not.toContain('model:');
  });

  test('formatConstraints includes DO NOT and BLOCKED warnings', () => {
    const result = strategy.formatConstraints('blocking');
    expect(result).toContain('DO NOT');
    expect(result).toContain('BLOCKED');
  });

  test('formatToolCall pins run_in_background: false for a blocking node', () => {
    const result = strategy.formatToolCall('worker', 'sonnet', 'blocking');
    expect(result).toContain('run_in_background: false');
  });

  test('formatToolCall pins run_in_background: true for a detached node (Tier 4)', () => {
    // Explicit both ways: the client's delegation hook tells a detached spawn from a blocking one
    // by this rendered value, so leaving it to the host default would make the two unreadable.
    const result = strategy.formatToolCall('worker', 'sonnet', 'detached');
    expect(result).toContain('run_in_background: true');
    expect(result).not.toContain('run_in_background: false');
  });

  test('accepts custom strategy via constructor', () => {
    const customStrategy: DelegationStrategy = {
      clientId: 'test-client',
      resolveModel: () => 'custom-model',
      formatToolCall: (agentType, model) => `custom: ${agentType} ${model}`,
      formatConstraints: () => 'custom constraints',
    };
    const renderer = new DelegationRenderer(customStrategy);
    const result = renderer.renderCurrentStepHandoff(basePayloadForStrategy); // (S7) render() retired with the envelope path

    expect(result).toContain('custom: worker custom-model');
    expect(result).toContain('custom constraints');
  });
});

describe('additional delegation strategies', () => {
  test('CodexStrategy formats spawn_agent call', () => {
    const strategy = new CodexStrategy();
    const result = strategy.formatToolCall('worker', 'codex-standard', 'blocking');
    expect(result).toContain('Tool: spawn_agent (preferred)');
    expect(result).toContain('agent_type: "worker"');
  });

  test('CodexStrategy includes fallback guidance when spawn_agent is unavailable', () => {
    const strategy = new CodexStrategy();
    const result = strategy.formatConstraints('blocking');
    expect(result).toContain('FALLBACK');
    expect(result).toContain('spawn_agent is unavailable');
  });

  test('NeutralStrategy omits fixed tool name and model', () => {
    const strategy = new NeutralStrategy();
    const result = strategy.formatToolCall('worker', undefined, 'blocking');
    expect(result).toContain('Handoff: Use your client');
    expect(result).toContain('agent_type: "worker"');
  });

  test('GeminiStrategy renders Gemini-specific delegation guidance', () => {
    const strategy = new GeminiStrategy();
    const result = strategy.formatToolCall('worker', undefined, 'blocking');
    expect(result).toContain("Gemini's sub-agent/handoff");
    expect(result).toContain('agent_type: "worker"');
  });

  test('OpenCodeStrategy renders OpenCode-specific delegation guidance', () => {
    const strategy = new OpenCodeStrategy();
    const result = strategy.formatToolCall('worker', undefined, 'blocking');
    expect(result).toContain("OpenCode's agent");
    expect(result).toContain('Handoff:');
    expect(result).toContain('agent_type: "worker"');
  });

  test('CursorStrategy renders Cursor-specific delegation guidance', () => {
    const strategy = new CursorStrategy();
    const result = strategy.formatToolCall('worker', undefined, 'blocking');
    expect(result).toContain("Cursor's agent");
    expect(result).toContain('Handoff (experimental/testing)');
    expect(result).toContain('experimental/testing');
    expect(result).toContain('agent_type: "worker"');
  });

  test('non-Claude strategies omit agent_type when the author declared none', () => {
    // Those hosts have a default agent of their own; asserting a Claude name at them would be
    // a guess. With nothing to list, the Parameters header goes too.
    for (const strategy of [
      new CodexStrategy(),
      new GeminiStrategy(),
      new OpenCodeStrategy(),
      new CursorStrategy(),
      new NeutralStrategy(),
    ]) {
      const result = strategy.formatToolCall(undefined, undefined, 'blocking');
      expect(result).not.toContain('agent_type');
      expect(result).not.toContain('Parameters:');
    }
    const withModel = new CodexStrategy().formatToolCall(undefined, 'codex-high', 'blocking');
    expect(withModel).not.toContain('Parameters:');
    expect(withModel).not.toContain('model:');
    expect(withModel).not.toContain('agent_type');
  });

  test.each([undefined, 'heavy', 'standard', 'fast'] as const)(
    'Codex tier %s remains advisory and omits an executable model override',
    (subagentModel) => {
      const result = new DelegationRenderer().renderCurrentStepHandoff({
        stepNumber: 1,
        totalSteps: 2,
        promptName: 'worker',
        gateCount: 0,
        hasGates: false,
        mode: 'blocking',
        nodeToken: 'worker',
        ...(subagentModel === undefined ? {} : { subagentModel }),
        clientProfile: {
          clientFamily: 'codex',
          clientId: 'codex-cli',
          clientVersion: 'test',
          delegationProfile: 'spawn_agent_v1',
        },
      });
      expect(result).toContain('Tool: spawn_agent');
      expect(result).toContain('Inherit the current model by default');
      expect(result).not.toMatch(/model:\s*"|codex-(high|standard|fast)/);
      if (subagentModel !== undefined)
        expect(result).toContain(`Capability tier: ${subagentModel} (advisory only)`);
    }
  );

  test('delegation profile metadata reports footer prefixes + experimental cursor status', () => {
    expect(getHandoffFooterPrefix('spawn_agent_v1')).toContain('Codex agent capability');
    expect(getHandoffFooterInstruction('spawn_agent_v1')).toContain('Codex agent capability');
    expect(getHandoffProfileStatus('spawn_agent_v1')).toBe('canonical');
    expect(getHandoffFooterPrefix('cursor_agent_v1')).toBe('Handoff via Cursor agent capability');
    expect(getHandoffFooterInstruction('cursor_agent_v1')).toContain('experimental/testing');
    expect(getHandoffProfileStatus('cursor_agent_v1')).toBe('experimental');
  });

  test('non-Claude strategies ignore mode: blocking and detached render identically', () => {
    for (const strategy of [
      new CodexStrategy(),
      new GeminiStrategy(),
      new OpenCodeStrategy(),
      new CursorStrategy(),
      new NeutralStrategy(),
    ]) {
      expect(strategy.formatToolCall('worker', 'model-x', 'blocking')).toBe(
        strategy.formatToolCall('worker', 'model-x', 'detached')
      );
    }
  });

  test('resolveDelegationStrategy routes by delegation profile', () => {
    expect(
      resolveDelegationStrategy({
        clientFamily: 'claude-code',
        clientId: 'claude-code',
        clientVersion: '1.0.0',
        delegationProfile: 'task_tool_v1',
      }).clientId
    ).toBe('claude-code');
    expect(
      resolveDelegationStrategy({
        clientFamily: 'codex',
        clientId: 'codex',
        clientVersion: '1.0.0',
        delegationProfile: 'spawn_agent_v1',
      }).clientId
    ).toBe('codex');
    expect(
      resolveDelegationStrategy({
        clientFamily: 'gemini',
        clientId: 'gemini',
        clientVersion: '1.0.0',
        delegationProfile: 'gemini_subagent_v1',
      }).clientId
    ).toBe('gemini');
    expect(
      resolveDelegationStrategy({
        clientFamily: 'opencode',
        clientId: 'opencode',
        clientVersion: '1.0.0',
        delegationProfile: 'opencode_agent_v1',
      }).clientId
    ).toBe('opencode');
    expect(
      resolveDelegationStrategy({
        clientFamily: 'cursor',
        clientId: 'cursor',
        clientVersion: '1.0.0',
        delegationProfile: 'cursor_agent_v1',
      }).clientId
    ).toBe('cursor');
    expect(
      resolveDelegationStrategy({
        clientFamily: 'unknown',
        clientId: 'unknown',
        clientVersion: 'unknown',
        delegationProfile: 'neutral_v1',
      }).clientId
    ).toBe('unknown');
  });
});
