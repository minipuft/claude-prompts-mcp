import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ResourceVerificationService } from '../../../src/modules/resources/services/index.js';
import { exemptPreExistingUnloadableGates } from '../../../src/modules/resources/services/resource-verification-service.js';

describe('ResourceVerificationService', () => {
  const service = new ResourceVerificationService();
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'cpm-rvs-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('validates style documents with normalized issue metadata', () => {
    const result = service.validateDocument('styles', 'analytical', '/tmp/style.yaml', {
      id: 'analytical',
      name: 'Analytical',
      description: 'Structured style',
      enabled: true,
    });

    expect(result.valid).toBe(true);
    expect(result.resourceType).toBe('styles');
    expect(result.resourceId).toBe('analytical');
  });

  it('reports an error in the phases file a framework names, only for a caller that asks', () => {
    const entry = join(tempDir, 'framework.yaml');
    writeFileSync(
      entry,
      'id: probe\nname: Probe\ntype: PROBE\nversion: 1.0.0\nenabled: true\nphasesFile: steps.yaml\n'
    );
    const phases = (extra: string): void =>
      writeFileSync(
        join(tempDir, 'steps.yaml'),
        'processingSteps:\n  - id: context\n    name: Context\n    description: d\n' +
          "    frameworkBasis: b\n    order: 1\n    required: true\n    section_header: '## A'\n" +
          `    guards:\n      required: true\n${extra}`
      );
    const check = () =>
      service.validateFile('frameworks', 'probe', entry, { frameworkPhases: true });

    phases('');
    expect(check()).toMatchObject({ valid: true, errors: [] });
    phases('      min_length: 50\n');
    expect(check()).toMatchObject({ valid: true, errors: [] });
    phases('      max_length: -1\n');
    expect(check().valid).toBe(false);
    expect(check().errors).toHaveLength(1);
    expect(check().errors[0]).toMatchObject({ path: 'steps.yaml' });
    expect(check().errors[0]?.message).toContain('guards.max_length');
    expect(service.validateFile('frameworks', 'probe', entry).valid).toBe(true);
    // The server loads a framework whose phases file does not parse, so this is said, not failed.
    writeFileSync(join(tempDir, 'steps.yaml'), 'processingSteps:\n  - id: a\n   name: [\n');
    expect(check()).toMatchObject({ valid: true, errors: [] });
    expect(check().warnings.map((issue) => issue.path)).toContain('steps.yaml');
    phases('      max_length: -1\n');
    // A write that found the error already there is told, not stopped.
    expect(exemptPreExistingUnloadableGates(check(), check())).toMatchObject({ valid: true });
  });

  it('returns yaml_load_failed when a file cannot be parsed', () => {
    const malformedPath = join(tempDir, 'broken.yaml');
    writeFileSync(malformedPath, 'id: [\n', 'utf8');

    const result = service.validateFile('prompts', 'broken', malformedPath);

    expect(result.valid).toBe(false);
    expect(result.errors[0]?.code).toBe('yaml_load_failed');
  });

  it('validates tool sidecar definitions', () => {
    const result = service.validateDocument('tools', 'triage_tool', '/tmp/tool.yaml', {
      id: 'triage_tool',
      name: 'Triage Tool',
      runtime: 'python',
      timeout: 1000,
      enabled: true,
      execution: {
        trigger: 'schema_match',
        confirm: false,
        strict: false,
      },
    });

    expect(result.valid).toBe(false);
    expect(result.errors.some((issue) => issue.path.includes('script'))).toBe(true);
  });
});
