/**
 * Tests for the declared-sections lookup — the single source `resolveDeclaredSections()` and
 * `resolveGuardedProcessingSteps()` share, extracted from the private
 * `PhaseGuardVerificationStage.getPhasesWithGuards` (Tier 1 of
 * plans/phase-guard-declaration-contract-2026-08-15.md).
 *
 * The fixture has CAGEERF's six headers. Its length limits are the fixture's own.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, jest, test } from '@jest/globals';

import {
  renderRequiredSections,
  resolveDeclaredSections,
  resolveGuardedProcessingSteps,
} from '../../../src/engine/frameworks/declared-sections.js';
import { SHIPPED_FRAMEWORK_IDS } from '../../../src/engine/frameworks/definitions/shipped-frameworks.js';

import type { FrameworkGuideProvider } from '../../../src/engine/frameworks/declared-sections.js';
import type { FrameworkGuide } from '../../../src/engine/frameworks/types/framework-types.js';

function createMockGuide(steps: Array<Record<string, unknown>>): FrameworkGuide {
  return {
    enhanceWithFramework: jest.fn().mockReturnValue({
      processingEnhancements: steps,
    }),
    guidePromptCreation: jest.fn(),
    guideTemplateProcessing: jest.fn(),
    guideExecutionSteps: jest.fn(),
    validateFrameworkCompliance: jest.fn(),
    getSystemPromptGuidance: jest.fn(),
  } as unknown as FrameworkGuide;
}

function createProvider(guide?: FrameworkGuide): FrameworkGuideProvider {
  return () => ({
    getFrameworkGuide: jest.fn<(id: string) => FrameworkGuide | undefined>().mockReturnValue(guide),
  });
}

/** CAGEERF's four required and two optional headers, with length limits added for the test. */
const cageerfSteps = [
  {
    id: 'context_establishment',
    section_header: '## Context',
    guards: { required: true, max_length: 50 },
  },
  {
    id: 'analysis_execution',
    section_header: '## Analysis',
    guards: { required: true, max_length: 50 },
  },
  {
    id: 'goals_definition',
    section_header: '## Goals',
    guards: { required: true, max_length: 20 },
  },
  {
    id: 'execution_planning',
    section_header: '## Execution',
    guards: { required: true, max_length: 100 },
  },
  {
    id: 'evaluation_criteria',
    section_header: '## Evaluation',
    guards: { required: false, max_length: 20 },
  },
  {
    id: 'refinement_notes',
    section_header: '## Refinement',
    guards: { required: false },
  },
];

describe('resolveDeclaredSections', () => {
  test('returns one entry per guarded phase with verbatim headers', () => {
    const provider = createProvider(createMockGuide(cageerfSteps));

    const sections = resolveDeclaredSections(provider, 'cageerf');

    expect(sections).toHaveLength(6);
    expect(sections.map((s) => s.header)).toEqual([
      '## Context',
      '## Analysis',
      '## Goals',
      '## Execution',
      '## Evaluation',
      '## Refinement',
    ]);
  });

  test('required propagates from guards.required', () => {
    const provider = createProvider(createMockGuide(cageerfSteps));

    const sections = resolveDeclaredSections(provider, 'cageerf');
    const byHeader = new Map(sections.map((s) => [s.header, s]));

    // Required: the first four CAGEERF phases.
    expect(byHeader.get('## Context')?.required).toBe(true);
    expect(byHeader.get('## Analysis')?.required).toBe(true);
    expect(byHeader.get('## Goals')?.required).toBe(true);
    expect(byHeader.get('## Execution')?.required).toBe(true);
    // Not required: Evaluation and Refinement.
    expect(byHeader.get('## Evaluation')?.required).toBe(false);
    expect(byHeader.get('## Refinement')?.required).toBe(false);
  });

  test('phaseId matches the phase id, for diagnostics and retry hints', () => {
    const provider = createProvider(createMockGuide(cageerfSteps));

    const sections = resolveDeclaredSections(provider, 'cageerf');

    expect(sections.find((s) => s.header === '## Context')?.phaseId).toBe('context_establishment');
    expect(sections.find((s) => s.header === '## Execution')?.phaseId).toBe('execution_planning');
  });

  test('unguarded framework returns an empty array', () => {
    const provider = createProvider(createMockGuide([{ id: 'plain_step', name: 'Plain Step' }]));

    const sections = resolveDeclaredSections(provider, 'plain-framework');

    expect(sections).toEqual([]);
  });

  test('excludes a phase with guards but no section_header', () => {
    const provider = createProvider(
      createMockGuide([
        { id: 'guarded_no_header', guards: { required: true, max_length: 10 } },
        { id: 'context', section_header: '## Context', guards: { required: true } },
      ])
    );

    const sections = resolveDeclaredSections(provider, 'mixed-framework');

    expect(sections).toHaveLength(1);
    expect(sections[0]?.header).toBe('## Context');
    expect(sections.find((s) => s.phaseId === 'guarded_no_header')).toBeUndefined();
  });

  test('returns [] when the registry provider returns undefined', () => {
    const provider: FrameworkGuideProvider = () => undefined;

    expect(resolveDeclaredSections(provider, 'cageerf')).toEqual([]);
  });

  test('returns [] when the framework guide is not found', () => {
    const provider = createProvider(undefined);

    expect(resolveDeclaredSections(provider, 'unknown')).toEqual([]);
  });

  test('reads through the provider on every call — no cache', () => {
    // First call sees a guarded framework, second call sees it become unguarded (hot-reload).
    const guardedGuide = createMockGuide(cageerfSteps.slice(0, 1));
    const unguardedGuide = createMockGuide([{ id: 'plain', name: 'Plain' }]);
    let callCount = 0;
    const provider: FrameworkGuideProvider = () => ({
      getFrameworkGuide: () => {
        callCount += 1;
        return callCount === 1 ? guardedGuide : unguardedGuide;
      },
    });

    expect(resolveDeclaredSections(provider, 'cageerf')).toHaveLength(1);
    expect(resolveDeclaredSections(provider, 'cageerf')).toEqual([]);
  });
});

describe('resolveGuardedProcessingSteps', () => {
  test('returns the full ProcessingStep objects (including non-required guard fields)', () => {
    const provider = createProvider(createMockGuide(cageerfSteps));

    const steps = resolveGuardedProcessingSteps(provider, 'cageerf');

    expect(steps).toHaveLength(6);
    const execution = steps.find((s) => s.id === 'execution_planning');
    expect(execution?.guards?.max_length).toBe(100);
  });

  test('filters out steps missing section_header or guards', () => {
    const provider = createProvider(
      createMockGuide([
        { id: 'no_header', guards: { required: true } },
        { id: 'no_guards', section_header: '## Something' },
        { id: 'both', section_header: '## Context', guards: { required: true } },
      ])
    );

    const steps = resolveGuardedProcessingSteps(provider, 'mixed-framework');

    expect(steps).toHaveLength(1);
    expect(steps[0]?.id).toBe('both');
  });
});

describe('renderRequiredSections', () => {
  test('states each rule beside its header, and that an optional one applies when included', () => {
    const provider = createProvider(createMockGuide(cageerfSteps.slice(3)));

    expect(
      renderRequiredSections(resolveDeclaredSections(provider, 'cageerf')).split('\n')
    ).toEqual([
      '**Required Sections** — emit these headers verbatim; they are graded structurally:',
      '- `## Execution` (required; at most 100 characters)',
      '- `## Evaluation` (optional; if included, at most 20 characters)',
      '- `## Refinement` (optional)',
    ]);
  });

  test('prints nothing when nothing is declared', () => {
    expect(renderRequiredSections([])).toBe('');
  });
});

describe('shipped frameworks', () => {
  const root = path.join(process.cwd(), 'resources', 'frameworks');
  const minimumLines = (text: string): string[] =>
    text.split('\n').filter((line) => /\bmin_length\b/.test(line));

  // The distribution has no length floor. Additional frameworks are the author's choice.
  test.each(SHIPPED_FRAMEWORK_IDS)('%s sets no minimum section length', (id) => {
    expect(minimumLines(readFileSync(path.join(root, id, 'phases.yaml'), 'utf8'))).toEqual([]);
  });

  test('positive control: the search sees a minimum where there is one', () => {
    expect(minimumLines('guards:\n  min_length: 100\n')).toEqual(['  min_length: 100']);
  });
});
