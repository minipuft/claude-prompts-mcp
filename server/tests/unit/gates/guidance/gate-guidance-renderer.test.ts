import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

import {
  createGateGuidanceRenderer,
  GateGuidanceRenderer,
} from '../../../../src/engine/gates/guidance/GateGuidanceRenderer.js';

const logger = {
  info: jest.fn(),
  debug: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
};

const createMockLoader = () => ({
  loadGate: jest.fn(),
  isGateActive: jest.fn(),
  listAvailableGates: jest.fn(),
});

describe('GateGuidanceRenderer (loader integration)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('renders guidance via the injected GateLoader without hitting the filesystem fallback', async () => {
    const loader = createMockLoader();
    (loader.loadGate as jest.Mock).mockResolvedValue({
      id: 'gate.alpha',
      name: 'Alpha Gate',
      type: 'guidance',
      description: '',
      guidance: '- Alpha instructions',
      activation: {},
    });

    const renderer = new GateGuidanceRenderer(logger as any, {
      gatesConfigProvider: () => undefined,
      frameworkIdentifierProvider: () => undefined,
      gateLoader: loader as any,
    });

    const guidance = await renderer.renderGuidance(['gate.alpha'], {
      framework: 'ReACT',
    });

    expect(loader.loadGate).toHaveBeenCalledWith('gate.alpha');
    expect(guidance).toContain('Alpha Gate');
  });

  test('renders inline guidance sections before framework guidance', async () => {
    const loader = createMockLoader();
    (loader.loadGate as jest.Mock).mockImplementation(async (gateId: string) => {
      if (gateId === 'inline_gate_clarity') {
        return {
          id: gateId,
          name: 'Inline Clarity Gate',
          type: 'guidance',
          guidance: '- Ensure the response is clear and concise.',
          activation: {},
        };
      }

      if (gateId === 'framework_quality') {
        return {
          id: gateId,
          name: 'Framework Excellence',
          type: 'framework',
          guidance: '- Follow framework expectations.',
          activation: { categories: ['analysis'] },
        };
      }

      return null;
    });

    const renderer = new GateGuidanceRenderer(logger as any, {
      gatesConfigProvider: () => undefined,
      frameworkIdentifierProvider: () => undefined,
      gateLoader: loader as any,
    });

    const guidance = await renderer.renderGuidance(['inline_gate_clarity', 'framework_quality'], {
      criteriaExecution: 'pipeline',
      framework: 'CAGEERF',
      category: 'analysis',
    });

    expect(guidance).toContain('## Inline Gates');
    expect(guidance).toContain('Inline Clarity Gate');
    expect(guidance).toContain('Framework Excellence');
    expect(guidance).toContain(
      "Attest reminders in the verdict's `reminders` field; checks are recorded by the engine."
    );
  });

  test('filters framework guidance down to the active framework', async () => {
    const loader = createMockLoader();
    (loader.loadGate as jest.Mock).mockResolvedValue({
      id: 'framework-compliance',
      name: 'Framework Compliance',
      type: 'framework',
      guidance:
        '- CAGEERF: Provide context, analysis, goals, execution, evaluation, refinement\n' +
        '- ReACT: Show reasoning/acting phases clearly',
      activation: { framework_context: ['CAGEERF', 'ReACT'] },
    });

    const renderer = new GateGuidanceRenderer(logger as any, {
      gatesConfigProvider: () => undefined,
      gateLoader: loader as any,
      frameworkIdentifierProvider: () => ['CAGEERF', 'REACT'],
    });

    const guidance = await renderer.renderGuidance(['framework-compliance'], {
      framework: 'CAGEERF',
    });

    expect(guidance).toContain('CAGEERF Framework Guidelines');
    expect(guidance).toContain(
      'Provide context, analysis, goals, execution, evaluation, refinement'
    );
    expect(guidance).not.toContain('ReACT');
  });

  test('loads temporary gates via GateLoader (no direct registry fallback)', async () => {
    const loader = createMockLoader();
    // GateLoader is responsible for checking temporary registry internally
    // So we mock it to return the gate as if it found it in the registry
    (loader.loadGate as jest.Mock).mockResolvedValue({
      id: 'custom_quality_gate',
      name: 'Custom Quality Gate',
      type: 'validation',
      description: 'Custom guidance',
      guidance: '- Ensure custom output guidelines.',
    });

    const renderer = new GateGuidanceRenderer(logger as any, {
      gatesConfigProvider: () => undefined,
      frameworkIdentifierProvider: () => undefined,
      gateLoader: loader as any,
    });

    const guidance = await renderer.renderGuidance(['custom_quality_gate'], {
      framework: 'CAGEERF',
    });

    // Renderer should only call GateLoader, not temporary registry directly
    expect(loader.loadGate).toHaveBeenCalledWith('custom_quality_gate');
    expect(guidance).toContain('Custom Quality Gate');
    expect(guidance).toContain('Ensure custom output guidelines');
  });

  /**
   * Tutorial-rework B.18 follow-up: `GateDefinitionLoader` now inlines
   * `guidance.md` verbatim (no `.trim()`), so `gate.guidance` on a real, Prettier-formatted gate
   * ends with `\n`. This is the ONE reachable render site (`.guidanceText` in `gate-loader.ts`
   * and `gate-provider-adapter.ts` is built but never read by anything — verified via
   * `rg -n "\.guidanceText\b" src` finding only its own definition). Guards that a trailing
   * newline on the loaded value does not widen the blank line between rendered gate sections.
   */
  describe('trailing-newline guidance stays a single blank line between sections', () => {
    function loaderWithTrailingNewlineGuidance() {
      const loader = createMockLoader();
      // `as any`: matches this file's existing untyped-mock pattern (see the other
      // `mockImplementation`/`mockResolvedValue` calls above) — `createMockLoader()` returns
      // bare `jest.fn()`s, so a typed callback is never assignable without it.
      (loader.loadGate as jest.Mock).mockImplementation((async (gateId: string) => {
        if (gateId === 'framework_gate_one') {
          return {
            id: gateId,
            name: 'Framework Gate One',
            type: 'framework',
            // Trailing `\n` — what `GateDefinitionLoader` now returns for a real guidance.md.
            guidance: '- Do the first thing.\n',
            activation: {},
          };
        }
        if (gateId === 'framework_gate_two') {
          return {
            id: gateId,
            name: 'Framework Gate Two',
            type: 'framework',
            guidance: '- Do the second thing.\n',
            activation: {},
          };
        }
        return null;
      }) as any);
      return loader;
    }

    test('two framework gates stay separated by exactly one blank line', async () => {
      const loader = loaderWithTrailingNewlineGuidance();
      const renderer = new GateGuidanceRenderer(logger as any, {
        gatesConfigProvider: () => undefined,
        frameworkIdentifierProvider: () => undefined,
        gateLoader: loader as any,
      });

      const guidance = await renderer.renderGuidance(['framework_gate_one', 'framework_gate_two'], {
        framework: 'CAGEERF',
      });

      // MUTATION KILLED: dropping the `.trim()` in `formatGateGuidance` makes this fail — three
      // gate one's trailing `\n` plus the `\n\n` join separator produce a second blank line.
      // Confirmed by reverting the trim, re-running this file (red), and restoring it.
      expect(guidance).toContain('Do the first thing.\n\n### Framework Gate Two');
      expect(guidance).not.toContain('Do the first thing.\n\n\n');
    });

    test('the closing attestation line stays one blank line after the last gate', async () => {
      const loader = loaderWithTrailingNewlineGuidance();
      const renderer = new GateGuidanceRenderer(logger as any, {
        gatesConfigProvider: () => undefined,
        frameworkIdentifierProvider: () => undefined,
        gateLoader: loader as any,
      });

      const guidance = await renderer.renderGuidance(['framework_gate_two'], {
        criteriaExecution: 'pipeline',
        framework: 'CAGEERF',
      });

      expect(guidance).toContain('Do the second thing.\n\nAttest reminders in the verdict');
      expect(guidance).not.toContain('Do the second thing.\n\n\n');
    });
  });
});

/**
 * Row 0.4 (gate-checks-and-reminders): the renderer partitions loaded gates by
 * `deriveGateTier` — a check gets one line naming what it runs, a reminder gets its guidance,
 * subject to `gates.reminderTokenBudget` degradation (ruling B10, degrade never drop).
 */
describe('GateGuidanceRenderer tier partition and reminder budget', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  /** Fake loader over a fixed map of gate definitions, matching this file's untyped-mock style. */
  const loaderFor = (gates: Record<string, unknown>) => {
    const loader = createMockLoader();
    (loader.loadGate as jest.Mock).mockImplementation((async (gateId: string) => {
      return gates[gateId] ?? null;
    }) as any);
    return loader;
  };

  const reminderGate = (
    id: string,
    overrides: Record<string, unknown> = {}
  ): Record<string, unknown> => ({
    id,
    name: `${id} Gate`,
    type: 'guidance',
    description: `${id} description`,
    guidance: `- ${id} guidance body.`,
    activation: {},
    ...overrides,
  });

  describe('checks render as one line naming what they run, never their guidance', () => {
    test('a shell_verify gate lists its command and drops its guidance', async () => {
      const renderer = new GateGuidanceRenderer(logger as any, {
        frameworkIdentifierProvider: () => undefined,
        gateLoader: loaderFor({
          'suite-check': {
            id: 'suite-check',
            name: 'Test Suite',
            type: 'validation',
            description: 'Runs the suite',
            subject: 'testing',
            guidance: '- SECRET GUIDANCE BODY that must not reach the prompt.',
            pass_criteria: [{ type: 'shell_verify', shell_command: ['npm', 'test'] }],
            activation: {},
          },
        }) as any,
        gatesConfigProvider: () => ({ reminderTokenBudget: 800 }),
      });

      const guidance = await renderer.renderGuidance(['suite-check'], {});

      expect(guidance).toContain('### Checks');
      expect(guidance).toContain('- **Test Suite** — check: runs `npm test`');
      expect(guidance).not.toContain('SECRET GUIDANCE BODY');
      expect(guidance).not.toContain('### Reminders');
    });

    test("a mixed gate's check renders under Checks, its rubric under Evaluations", async () => {
      const renderer = new GateGuidanceRenderer(logger as any, {
        frameworkIdentifierProvider: () => undefined,
        gateLoader: loaderFor({
          'sem-mixed': {
            id: 'sem-mixed',
            name: 'Sem Mixed',
            type: 'validation',
            description: 'mixed',
            guidance: 'MIXED RUBRIC GUIDANCE',
            pass_criteria: [
              { type: 'shell_verify', shell_command: ['true'] },
              { type: 'semantic_evaluation' },
            ],
            activation: {},
          },
          rem: reminderGate('rem'),
        }) as any,
        gatesConfigProvider: () => ({ reminderTokenBudget: 800 }),
      });

      const guidance = await renderer.renderGuidance(['rem', 'sem-mixed'], {
        criteriaExecution: 'pipeline',
      });

      const checkLine = '- **Sem Mixed** — check: runs `true`';
      const headings = guidance
        .split('\n')
        .filter((line) => ['### Checks', '### Reminders', '### Evaluations'].includes(line));
      expect(headings).toEqual(['### Checks', '### Reminders', '### Evaluations']);
      const checks = guidance.slice(
        guidance.indexOf('### Checks'),
        guidance.indexOf('### Reminders')
      );
      const evaluations = guidance.slice(guidance.indexOf('### Evaluations'));
      expect(checks).toContain(checkLine);
      expect(evaluations).toContain('### Sem Mixed\nMIXED RUBRIC GUIDANCE');
      expect(evaluations).not.toContain(checkLine);
      expect(guidance.split(checkLine)).toHaveLength(2);
    });
  });

  describe('reminderTokenBudget degrades, never drops', () => {
    const threeGates = {
      low: reminderGate('low', {
        name: 'Low Gate',
        severity: 'low',
        description: 'low summary',
        guidance: `- ${'l'.repeat(200)}`,
      }),
      high: reminderGate('high', {
        name: 'High Gate',
        severity: 'high',
        description: 'high summary',
        guidance: `- ${'h'.repeat(200)}`,
      }),
      critical: reminderGate('critical', {
        name: 'Critical Gate',
        severity: 'critical',
        description: 'critical summary',
        guidance: `- ${'c'.repeat(200)}`,
      }),
    };

    test('budget 0 renders every reminder as one line', async () => {
      const renderer = new GateGuidanceRenderer(logger as any, {
        frameworkIdentifierProvider: () => undefined,
        gateLoader: loaderFor(threeGates) as any,
        gatesConfigProvider: () => ({ reminderTokenBudget: 0 }),
      });

      const guidance = await renderer.renderGuidance(['low', 'high', 'critical'], {});

      expect(guidance).toContain('- **Low Gate** — low summary');
      expect(guidance).toContain('- **High Gate** — high summary');
      expect(guidance).toContain('- **Critical Gate** — critical summary');
      // Degrade, never drop: all three are still present, none of them in full.
      expect(guidance).not.toContain('lll');
      expect(guidance).not.toContain('hhh');
      expect(guidance).not.toContain('ccc');
    });

    test('a large budget renders every reminder in full', async () => {
      const renderer = new GateGuidanceRenderer(logger as any, {
        frameworkIdentifierProvider: () => undefined,
        gateLoader: loaderFor(threeGates) as any,
        gatesConfigProvider: () => ({ reminderTokenBudget: 100000 }),
      });

      const guidance = await renderer.renderGuidance(['low', 'high', 'critical'], {});

      expect(guidance).toContain('### Low Gate');
      expect(guidance).toContain('lll');
      expect(guidance).toContain('hhh');
      expect(guidance).toContain('ccc');
      expect(guidance).not.toContain('- **Low Gate** — low summary');
    });

    test('severity ordering decides which reminder overflows into one line', async () => {
      // Each rendered section is ~220 chars → ~55 tokens. A 120-token budget fits two.
      const renderer = new GateGuidanceRenderer(logger as any, {
        frameworkIdentifierProvider: () => undefined,
        gateLoader: loaderFor(threeGates) as any,
        gatesConfigProvider: () => ({ reminderTokenBudget: 120 }),
      });

      const guidance = await renderer.renderGuidance(['low', 'high', 'critical'], {});

      // Input order is low, high, critical — severity desc reorders to critical, high, low,
      // so `low` is the one that overflows despite being requested first.
      expect(guidance).toContain('ccc');
      expect(guidance).toContain('hhh');
      expect(guidance).not.toContain('lll');
      expect(guidance).toContain('- **Low Gate** — low summary');
      expect(guidance.indexOf('Critical Gate')).toBeLessThan(guidance.indexOf('High Gate'));
    });

    test('an explicitly requested reminder keeps full guidance ahead of a more severe one', async () => {
      const renderer = new GateGuidanceRenderer(logger as any, {
        frameworkIdentifierProvider: () => undefined,
        gateLoader: loaderFor(threeGates) as any,
        gatesConfigProvider: () => ({ reminderTokenBudget: 60 }),
      });

      const guidance = await renderer.renderGuidance(['low', 'high', 'critical'], {
        explicitGateIds: ['low'],
      });

      expect(guidance).toContain('lll');
      expect(guidance).toContain('- **Critical Gate** — critical summary');
    });

    test('a gatesConfigProvider returning nothing falls back to the config.schema.json defaults', async () => {
      const renderer = new GateGuidanceRenderer(logger as any, {
        gatesConfigProvider: () => undefined,
        frameworkIdentifierProvider: () => undefined,
        gateLoader: loaderFor(threeGates) as any,
      });

      const guidance = await renderer.renderGuidance(['critical'], {});

      // Default budget 800 tokens comfortably fits one ~55-token reminder, and the default
      expect(guidance).toContain('ccc');
    });
  });

  test('the retired Post-Execution Review pair is gone from the rendered output', async () => {
    const renderer = new GateGuidanceRenderer(logger as any, {
      gatesConfigProvider: () => undefined,
      frameworkIdentifierProvider: () => undefined,
      gateLoader: loaderFor({ plain: reminderGate('plain') }) as any,
    });

    const guidance = await renderer.renderGuidance(['plain'], { criteriaExecution: 'pipeline' });

    expect(guidance).not.toContain('Post-Execution Review Guidelines');
    expect(guidance).not.toContain(
      'Review your output against these quality standards before finalizing your response.'
    );
    expect(guidance).toContain(
      "Attest reminders in the verdict's `reminders` field; checks are recorded by the engine."
    );
  });

  test.each([undefined, 'guidance-only'] as const)(
    'delivery policy %s does not promise executed criteria or demand a verdict',
    async (criteriaExecution) => {
      const renderer = new GateGuidanceRenderer(logger as any, {
        gatesConfigProvider: () => undefined,
        frameworkIdentifierProvider: () => undefined,
        gateLoader: loaderFor({
          plain: reminderGate('plain'),
          check: reminderGate('check', {
            pass_criteria: [{ type: 'shell_verify', shell_command: ['node', '--version'] }],
          }),
        }) as any,
      });
      const guidance = await renderer.renderGuidance(
        ['plain', 'check'],
        criteriaExecution === undefined ? {} : { criteriaExecution }
      );
      expect(guidance).toContain('### Checks');
      expect(guidance).toContain('### Reminders');
      expect(guidance).toContain('not executed here');
      expect(guidance).toContain('advisory guidance');
      expect(guidance).not.toContain('verdict');
      expect(guidance).not.toContain('recorded by the engine');
    }
  );
});

/**
 * MEASURED 2026-12-30 on `b4aeaa28b`: `>>pinc`, a `general` prompt whose `include` names
 * `code-quality` (`prompt_categories: [development]`), was graded on that gate and never shown it:
 * the resolver accepts an included gate whatever its category, and the renderer asked activation a
 * second time and dropped it. `GateSetResolver` is the one owner of which gates apply, so whatever
 * reaches the renderer is printed.
 */
describe('GateGuidanceRenderer prints every gate it is handed', () => {
  test('a gate whose own activation would not match is rendered, and activation is not asked', async () => {
    const loader = createMockLoader();
    (loader.loadGate as jest.Mock).mockResolvedValue({
      id: 'code-quality',
      name: 'Code Quality Gate',
      type: 'validation',
      guidance: '- Ensure code passes linting.',
      activation: { prompt_categories: ['development'] },
    } as never);
    (loader.isGateActive as jest.Mock).mockReturnValue(false);
    const renderer = new GateGuidanceRenderer(logger as any, {
      gatesConfigProvider: () => undefined,
      frameworkIdentifierProvider: () => undefined,
      gateLoader: loader as any,
    });

    const guidance = await renderer.renderGuidance(['code-quality'], { category: 'general' });

    expect(guidance).toContain('- Ensure code passes linting.');
    expect(loader.isGateActive).not.toHaveBeenCalled();
  });
});

/**
 * Row 0C1.12: the renderer's construction contract, load-failure handling, semantic-evaluation
 * section, frozen-definition path and auto-generated inline gates. Drives the public methods against a
 * fake `GateDefinitionProvider` and asserts the rendered text.
 */
describe('GateGuidanceRenderer — construction, failure isolation, evaluations, frozen and inline gates', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  const loaderFor = (gates: Record<string, unknown>) => {
    const loader = {
      ...createMockLoader(),
      listAvailableGateDefinitions: jest.fn(),
    };
    (loader.loadGate as jest.Mock).mockImplementation((async (gateId: string) => {
      return gates[gateId] ?? null;
    }) as any);
    return loader;
  };

  const rendererFor = (loader: unknown, extra: Record<string, unknown> = {}) =>
    new GateGuidanceRenderer(logger as any, {
      gatesConfigProvider: () => undefined,
      frameworkIdentifierProvider: () => undefined,
      gateLoader: loader as any,
      ...extra,
    });

  const reminder = (id: string, overrides: Record<string, unknown> = {}) => ({
    id,
    name: `${id} Gate`,
    type: 'guidance',
    description: `${id} description`,
    guidance: `- ${id} guidance body.`,
    activation: {},
    ...overrides,
  });

  const semanticGate = (id: string, overrides: Record<string, unknown> = {}) => ({
    id,
    name: `${id} Gate`,
    type: 'validation',
    description: `${id} description`,
    guidance: `RUBRIC FOR ${id}`,
    pass_criteria: [{ type: 'semantic_evaluation' }],
    activation: {},
    ...overrides,
  });

  describe('construction', () => {
    test('refuses to construct without a gate loader', () => {
      expect(
        () =>
          new GateGuidanceRenderer(
            logger as any,
            {
              gatesConfigProvider: () => undefined,
              frameworkIdentifierProvider: () => undefined,
            } as any
          )
      ).toThrow('GateGuidanceRenderer requires a gate loader/provider instance');
    });

    test('refuses to construct when options are absent altogether', () => {
      expect(() => new GateGuidanceRenderer(logger as any, undefined as any)).toThrow(
        'requires a gate loader'
      );
    });

    test('createGateGuidanceRenderer returns a working renderer', async () => {
      const renderer = createGateGuidanceRenderer(logger as any, {
        gatesConfigProvider: () => undefined,
        frameworkIdentifierProvider: () => undefined,
        gateLoader: loaderFor({ plain: reminder('plain') }) as any,
      });

      expect(await renderer.renderGuidance(['plain'], {})).toContain('plain guidance body.');
    });
  });

  describe('empty and failing loads', () => {
    test('no gate ids renders nothing and never touches the loader', async () => {
      const loader = loaderFor({});
      const guidance = await rendererFor(loader).renderGuidance([], {});

      expect(guidance).toBe('');
      expect(loader.loadGate).not.toHaveBeenCalled();
    });

    test('a gate the loader cannot find warns and renders nothing', async () => {
      const guidance = await rendererFor(loaderFor({})).renderGuidance(['ghost'], {});

      expect(guidance).toBe('');
      expect(logger.warn).toHaveBeenCalledWith(
        '[GATE GUIDANCE RENDERER] Gate definition not found: ghost'
      );
    });

    test('a missing default framework gate under a location list names the list, once', async () => {
      const guidance = await rendererFor(loaderFor({}), {
        resourceListInForce: () => true,
      }).renderGuidance(['framework-compliance'], {});

      expect(guidance).toBe('');
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(
        `[GATE GUIDANCE RENDERER] Gate 'framework-compliance' is not in any listed location; ` +
          'add "bundled" to paths.resources or ship the gate in a listed folder'
      );
    });

    test('a missing default framework gate with no list in force names a broken package', async () => {
      // No list means the bundle is always served, so the list cannot be the cause. Both the
      // explicit `false` and an unwired provider read that way.
      for (const extra of [{ resourceListInForce: () => false }, {}]) {
        logger.warn.mockClear();
        await rendererFor(loaderFor({}), extra).renderGuidance(['framework-compliance'], {});

        expect(logger.warn).toHaveBeenCalledTimes(1);
        expect(logger.warn).toHaveBeenCalledWith(
          `[GATE GUIDANCE RENDERER] Gate 'framework-compliance' is missing from the package's own ` +
            'resources, which ship it; the installed package is incomplete, reinstall it'
        );
        expect(String(logger.warn.mock.calls[0]?.[0])).not.toContain('paths.resources');
      }
    });

    test('a loader that throws for one gate does not lose the others', async () => {
      const loader = loaderFor({ good: reminder('good') });
      const boom = new Error('disk gone');
      (loader.loadGate as jest.Mock).mockImplementation((async (gateId: string) => {
        if (gateId === 'bad') throw boom;
        return gateId === 'good' ? reminder('good') : null;
      }) as any);

      const guidance = await rendererFor(loader).renderGuidance(['bad', 'good'], {});

      expect(guidance).toContain('### good Gate');
      expect(guidance).toContain('good guidance body.');
      expect(logger.warn).toHaveBeenCalledWith(
        '[GATE GUIDANCE RENDERER] Failed to load gate:',
        'bad',
        boom
      );
    });
  });

  describe('Evaluations section', () => {
    test('a semantic-only gate renders under Evaluations with its rubric and no Checks or Reminders', async () => {
      const guidance = await rendererFor(loaderFor({ sem: semanticGate('sem') })).renderGuidance(
        ['sem'],
        { criteriaExecution: 'pipeline' }
      );

      expect(guidance).toContain('### Evaluations\n\n### sem Gate\nRUBRIC FOR sem');
      expect(guidance).not.toContain('### Checks');
      expect(guidance).not.toContain('### Reminders');
      expect(guidance).toContain('Attest reminders');
    });

    test('a semantic gate without guidance renders its heading alone', async () => {
      const guidance = await rendererFor(
        loaderFor({ sem: semanticGate('sem', { guidance: undefined }) })
      ).renderGuidance(['sem'], {});

      expect(guidance).toContain('### Evaluations\n\n### sem Gate\n\n');
      expect(guidance).not.toContain('undefined');
    });

    test('evaluations keep full guidance when the budget is zero', async () => {
      const guidance = await rendererFor(
        loaderFor({ sem: semanticGate('sem', { subject: 'security' }) }),
        { gatesConfigProvider: () => ({ reminderTokenBudget: 0 }) }
      ).renderGuidance(['sem'], {});

      expect(guidance).toContain('RUBRIC FOR sem');
    });

    test('several evaluations are separated by one blank line, in input order', async () => {
      const guidance = await rendererFor(
        loaderFor({ a: semanticGate('a'), b: semanticGate('b') })
      ).renderGuidance(['a', 'b'], {});

      expect(guidance).toContain('### a Gate\nRUBRIC FOR a\n\n### b Gate\nRUBRIC FOR b');
    });

    test('a mixed gate outside pipeline delivery marks its check line as not executed', async () => {
      const mixed = semanticGate('mixed', {
        pass_criteria: [
          { type: 'script_tool', script_tool_id: 'lint-runner' },
          { type: 'semantic_evaluation' },
        ],
      });

      const guidance = await rendererFor(loaderFor({ mixed })).renderGuidance(['mixed'], {});

      expect(guidance).toContain(
        '- **mixed Gate** — check: runs tool `lint-runner` (not executed here)'
      );
      expect(guidance).toContain('### Evaluations\n\n### mixed Gate\nRUBRIC FOR mixed');
    });

    test('a mixed gate listed twice renders its check line once', async () => {
      const mixed = semanticGate('mixed', {
        pass_criteria: [
          { type: 'shell_verify', shell_command: ['npm', 'test'] },
          { type: 'semantic_evaluation' },
        ],
      });

      const guidance = await rendererFor(loaderFor({ mixed })).renderGuidance(['mixed', 'mixed'], {
        criteriaExecution: 'pipeline',
      });

      expect(guidance.split('- **mixed Gate** — check: runs `npm test`')).toHaveLength(2);
    });
  });

  describe('frozen definitions', () => {
    test('issued definitions render without consulting the loader', async () => {
      const loader = loaderFor({ sem: semanticGate('sem', { guidance: 'LIVE RUBRIC' }) });
      const frozen = [semanticGate('sem', { guidance: 'FROZEN RUBRIC' })] as any;

      const guidance = await rendererFor(loader).renderGuidance(['sem'], {}, frozen);

      expect(guidance).toContain('FROZEN RUBRIC');
      expect(guidance).not.toContain('LIVE RUBRIC');
      expect(loader.loadGate).not.toHaveBeenCalled();
    });

    test('an id absent from the frozen set is skipped, not loaded live', async () => {
      const loader = loaderFor({ other: reminder('other') });
      const frozen = [semanticGate('sem')] as any;

      const guidance = await rendererFor(loader).renderGuidance(['other'], {}, frozen);

      expect(guidance).toBe('');
      expect(loader.loadGate).not.toHaveBeenCalled();
    });
  });

  describe('auto-generated inline gates', () => {
    test.each(['Inline Quality Criteria', 'Inline Validation Criteria'])(
      'the auto-generated %s gate renders its guidance without a heading',
      async (name) => {
        const loader = loaderFor({
          inline_gate_x: reminder('inline_gate_x', { name, guidance: '- Be precise.' }),
        });

        const guidance = await rendererFor(loader).renderGuidance(['inline_gate_x'], {});

        expect(guidance).toContain('### Reminders\n\n- Be precise.');
        expect(guidance).not.toContain(`### ${name}`);
      }
    );
  });

  describe('reminder ordering and degradation edges', () => {
    test('a degraded reminder with no description is just its bolded name', async () => {
      const guidance = await rendererFor(
        loaderFor({ bare: reminder('bare', { description: undefined }) }),
        { gatesConfigProvider: () => ({ reminderTokenBudget: 0 }) }
      ).renderGuidance(['bare'], {});

      expect(guidance).toContain('- **bare Gate** —\n');
      expect(guidance).not.toContain('undefined');
    });

    test('equal-severity reminders keep the caller order when the budget fits only one', async () => {
      const big = 'x'.repeat(400);
      const loader = loaderFor({
        first: reminder('first', { guidance: `- ${big}` }),
        second: reminder('second', { guidance: `- ${big}` }),
      });

      const guidance = await rendererFor(loader, {
        gatesConfigProvider: () => ({ reminderTokenBudget: 120 }),
      }).renderGuidance(['first', 'second'], {});

      expect(guidance).toContain('### first Gate');
      expect(guidance).not.toContain('### second Gate');
      expect(guidance).toContain('- **second Gate** — second description');
    });

    test('an unset severity sorts as medium: between high and low', async () => {
      const loader = loaderFor({
        low: reminder('low', { severity: 'low', description: 'low summary' }),
        plain: reminder('plain', { description: 'plain summary' }),
        high: reminder('high', { severity: 'high', description: 'high summary' }),
      });

      const guidance = await rendererFor(loader, {
        gatesConfigProvider: () => ({ reminderTokenBudget: 0 }),
      }).renderGuidance(['low', 'plain', 'high'], {});

      const order = ['high summary', 'plain summary', 'low summary'].map((text) =>
        guidance.indexOf(text)
      );
      expect(order).toEqual([...order].sort((a, b) => a - b));
      expect(order.every((index) => index >= 0)).toBe(true);
    });

    test('two explicit reminders fall back to severity between themselves', async () => {
      const loader = loaderFor({
        lowExplicit: reminder('lowExplicit', { severity: 'low', description: 'low summary' }),
        highExplicit: reminder('highExplicit', { severity: 'high', description: 'high summary' }),
      });

      const guidance = await rendererFor(loader, {
        gatesConfigProvider: () => ({ reminderTokenBudget: 0 }),
      }).renderGuidance(['lowExplicit', 'highExplicit'], {
        explicitGateIds: ['lowExplicit', 'highExplicit'],
      });

      expect(guidance.indexOf('high summary')).toBeLessThan(guidance.indexOf('low summary'));
    });

    test('an identical degraded line is emitted once', async () => {
      const guidance = await rendererFor(loaderFor({ dup: reminder('dup') }), {
        gatesConfigProvider: () => ({ reminderTokenBudget: 0 }),
      }).renderGuidance(['dup', 'dup'], {});

      expect(guidance.split('- **dup Gate** — dup description')).toHaveLength(2);
    });
  });

  describe('defaults and ordering edges', () => {
    test('renderGuidance without a context renders with the advisory delivery line', async () => {
      const guidance = await rendererFor(loaderFor({ plain: reminder('plain') })).renderGuidance([
        'plain',
      ]);

      expect(guidance).toContain('plain guidance body.');
      expect(guidance).toContain('Use these gates as advisory guidance.');
    });

    test('a reminder with no guidance text renders its heading and nothing after it', async () => {
      const guidance = await rendererFor(
        loaderFor({ empty: reminder('empty', { guidance: undefined }) })
      ).renderGuidance(['empty'], {});

      expect(guidance).toContain('### empty Gate\n\n');
      expect(guidance).not.toContain('undefined');
    });

    test.each([
      ['explicit first in the input', ['asked', 'other']],
      ['explicit last in the input', ['other', 'asked']],
    ])('an explicit reminder is ordered ahead of a non-explicit one: %s', async (_label, ids) => {
      const loader = loaderFor({
        asked: reminder('asked', { severity: 'low', description: 'asked summary' }),
        other: reminder('other', { severity: 'critical', description: 'other summary' }),
      });

      const guidance = await rendererFor(loader, {
        gatesConfigProvider: () => ({ reminderTokenBudget: 0 }),
      }).renderGuidance(ids, { explicitGateIds: ['asked'] });

      expect(guidance.indexOf('asked summary')).toBeLessThan(guidance.indexOf('other summary'));
    });
  });

  describe('getAvailableGateDefinitions', () => {
    test('returns exactly what the loader lists', async () => {
      const definitions = [reminder('one'), reminder('two')];
      const loader = loaderFor({});
      (loader.listAvailableGateDefinitions as jest.Mock).mockResolvedValue(definitions as never);

      const listed = await rendererFor(loader).getAvailableGateDefinitions();

      expect(listed).toBe(definitions);
      expect(loader.listAvailableGateDefinitions).toHaveBeenCalledTimes(1);
    });
  });
});
