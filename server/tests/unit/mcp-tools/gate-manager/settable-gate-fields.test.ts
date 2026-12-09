/**
 * Gate fields authored through the tool (`severity`, `enforcementMode`, `subject`,
 * `blockResponseOnFail`, `evaluation`) reach `gate.yaml`.
 *
 * WHY THIS MEASURES THE FILE, NOT A TOOL RESPONSE. The natural home for this proof is the
 * conformance corpus, which drives a real server and asserts on what comes back. It cannot cover
 * these two: no `inspect` path surfaces either field, so the strongest available assertion would
 * be that the call returned ok — which is true of a create that wrote loader defaults. Asserting
 * the YAML is what distinguishes "the parameter was accepted" from "the parameter was written",
 * and those two came apart in this exact subsystem before (a gate created successfully, written
 * durably to disk, and unknown to every read path until restart).
 *
 * The gap is P4.6's: `format: 'json'` is declared, routed, and read by nothing, so there is no
 * lossless projection to assert through. When P4.6 lands, this belongs in the corpus.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { load as parseYaml } from 'js-yaml';

import { createGateManager } from '../../../../src/engine/gates/gate-manager.js';
import { GateToolHandler } from '../../../../src/mcp/tools/gate-manager/core/manager.js';
import { GateLifecycleProcessor } from '../../../../src/mcp/tools/gate-manager/services/gate-lifecycle-processor.js';
import { ObjectDiffGenerator } from '../../../../src/mcp/tools/resource-manager/prompt/analysis/object-diff-generator.js';
import { createResourceManagerRouter } from '../../../../src/mcp/tools/resource-manager/core/router.js';
import { resourceManagerInputSchema } from '../../../../src/mcp/tools/schemas/resource-manager.schema.js';
import { SemanticCriterionSchema } from '../../../../src/engine/gates/core/gate-schema.js';
import {
  resource_managerCommands,
  resource_managerParameters,
} from '../../../../src/mcp/contracts/schemas/_generated/resource_manager.generated.js';

import {
  ALL_GATE_DATA_KEYS,
  callerSuppliedGateKeys,
  GateFileWriter,
} from '../../../../src/mcp/tools/gate-manager/services/index.js';

import type { GateManagerInput } from '../../../../src/mcp/tools/gate-manager/core/types.js';
import type { GateResourceContext } from '../../../../src/mcp/tools/gate-manager/core/context.js';
import type {
  ResourceManagerInput,
  ResourceManagerDependencies,
} from '../../../../src/mcp/tools/resource-manager/core/types.js';
import type { SemanticCriterionInput } from '../../../../src/shared/types/gate-evaluation.js';
import type { ConfigManager, Logger } from '../../../../src/shared/types/index.js';

describe('settable gate fields (P4.4)', () => {
  let workspaceDir: string;
  let gatesDir: string;
  let logger: Logger;
  let configManager: ConfigManager;

  const baseGate = {
    id: 'settable-fields-gate',
    name: 'Settable Fields Gate',
    type: 'validation' as const,
    description: 'proves severity and enforcementMode reach gate.yaml',
    guidance: 'Guidance text',
  };

  const readGateYaml = (): Record<string, unknown> =>
    parseYaml(readFileSync(join(gatesDir, baseGate.id, 'gate.yaml'), 'utf8')) as Record<
      string,
      unknown
    >;

  beforeEach(() => {
    workspaceDir = mkdtempSync(join(tmpdir(), 'cpm-settable-gate-'));
    gatesDir = join(workspaceDir, 'gates');
    logger = {
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
    } as unknown as Logger;
    configManager = {
      getGatesDirectory: () => gatesDir,
      getResourceLocations: () => undefined,
      getBundledResourceDirectory: () => undefined,
      getVersioningConfig: () => ({ enabled: false, autoVersion: false, maxVersions: 1 }),
    } as unknown as ConfigManager;
  });

  afterEach(() => {
    rmSync(workspaceDir, { recursive: true, force: true });
  });

  describe('staged resource authoring boundary reaches real gate writes', () => {
    // The schema/router/dispatcher/lifecycle/verifier stay real. Only unused resource ports
    // refuse calls; versioning is disabled so this fixture establishes YAML/registry custody.
    async function routedGate() {
      const gateManager = await createGateManager(logger, {
        registryConfig: { loaderConfig: { gatesDir, enableCache: false } },
      });
      const handler = new GateToolHandler({ logger, gateManager, configManager });
      const unusedPort = {
        handleAction: async () => {
          throw new Error('Unexpected non-gate route');
        },
      };
      const router = createResourceManagerRouter({
        logger,
        gateManager: handler,
        promptResourceHandler: unusedPort,
        frameworkManager: unusedPort as unknown as ResourceManagerDependencies['frameworkManager'],
        categoryManager: unusedPort as unknown as ResourceManagerDependencies['categoryManager'],
      });
      async function dispatch(raw: unknown) {
        const parsed = resourceManagerInputSchema.parse(raw);
        return await router.handleAction(parsed as ResourceManagerInput, {});
      }
      return { gateManager, handler, dispatch };
    }

    const criteria = [
      {
        type: 'shell_verify' as const,
        shell_command: ['node', '--version'],
        shell_timeout: 1000,
        shell_env: { PUBLIC_FLAG: 'public Ω value' },
        shell_stdin_source: 'agent_response' as const,
      },
    ];
    const evaluation = { mode: 'judge' as const, model: '  declared "Ω" model  ', strict: false };
    const association = '  suite:../opaque.json#Ω  ';
    const createInput = {
      resource_type: 'gate',
      action: 'create',
      ...baseGate,
      skip_version: true,
      pass_criteria: criteria,
      evaluation,
      calibration_suite_id: association,
    };

    it('routed create preserves complete supported criteria and exact review metadata bytes', async () => {
      const { gateManager, dispatch } = await routedGate();
      const result = await dispatch(createInput);
      expect(result.isError).not.toBe(true);
      expect(readGateYaml()['pass_criteria']).toEqual(criteria);
      expect(readGateYaml()['evaluation']).toEqual(evaluation);
      expect(readGateYaml()['calibration_suite_id']).toBe(association);
      const definition = gateManager.get(baseGate.id)?.getDefinition();
      expect(definition?.pass_criteria).toEqual(criteria);
      expect(definition?.evaluation).toEqual(evaluation);
      expect(definition?.calibration_suite_id).toBe(association);
      expect(readFileSync(join(gatesDir, baseGate.id, 'guidance.md'), 'utf8')).toBe(
        `${baseGate.guidance}\n`
      );
    });

    it('routed update omission preserves criteria and complete review metadata', async () => {
      const { gateManager, dispatch } = await routedGate();
      expect((await dispatch(createInput)).isError).not.toBe(true);
      const result = await dispatch({
        resource_type: 'gate',
        action: 'update',
        id: baseGate.id,
        description: 'New routed description',
        skip_version: true,
      });
      expect(result.isError).not.toBe(true);
      expect(readGateYaml()['description']).toBe('New routed description');
      expect(readGateYaml()['pass_criteria']).toEqual(criteria);
      expect(readGateYaml()['evaluation']).toEqual(evaluation);
      expect(readGateYaml()['calibration_suite_id']).toBe(association);
      expect(gateManager.get(baseGate.id)?.getDefinition().evaluation).toEqual(evaluation);
    });

    it('routed update replaces complete criteria and evaluation instead of merging old fields', async () => {
      const { gateManager, dispatch } = await routedGate();
      expect((await dispatch(createInput)).isError).not.toBe(true);
      const replacement = [{ type: 'inline_guidance' as const }];
      const result = await dispatch({
        resource_type: 'gate',
        action: 'update',
        id: baseGate.id,
        skip_version: true,
        pass_criteria: replacement,
        evaluation: { mode: 'self' },
        calibration_suite_id: 'new:opaque#Ω',
      });
      expect(result.isError).not.toBe(true);
      expect(readGateYaml()['pass_criteria']).toEqual(replacement);
      expect(readGateYaml()['evaluation']).toEqual({ mode: 'self' });
      expect(readGateYaml()['calibration_suite_id']).toBe('new:opaque#Ω');
      expect(gateManager.get(baseGate.id)?.getDefinition().pass_criteria).toEqual(replacement);
      expect(gateManager.get(baseGate.id)?.getDefinition().evaluation).toEqual({ mode: 'self' });
    });

    it('routed empty criteria replacement removes the prior declaration', async () => {
      const { dispatch } = await routedGate();
      expect((await dispatch(createInput)).isError).not.toBe(true);
      expect(
        (
          await dispatch({
            resource_type: 'gate',
            action: 'update',
            id: baseGate.id,
            skip_version: true,
            pass_criteria: [],
          })
        ).isError
      ).not.toBe(true);
      expect(readGateYaml()).not.toHaveProperty('pass_criteria');
      expect(readGateYaml()['evaluation']).toEqual(evaluation);
    });

    it.each(['step_output', 'artifact'] as const)(
      'canonical %s semantic input creates a gate without resolving artifact references',
      async (kind) => {
        const { handler, dispatch } = await routedGate();
        const observedDispatch = jest.spyOn(handler, 'handleAction'); // observes original method
        const criterion: SemanticCriterionInput = {
          type: 'semantic_evaluation',
          id: 'public-staged-criterion',
          target: kind === 'artifact' ? { kind, id: '../opaque-reference-not-a-path' } : { kind },
          question: 'Does the output meet this public criterion?',
          result: { kind: 'boolean' },
          acceptance: { kind: 'equals', value: true },
          evidence_requirements: { min_items: 1 },
        };
        expect(SemanticCriterionSchema.safeParse(criterion).success).toBe(true);
        expect(
          (await dispatch({ ...createInput, id: 'semantic-supported', pass_criteria: [criterion] }))
            .isError
        ).not.toBe(true);
        expect(observedDispatch).toHaveBeenCalled();
        expect(existsSync(join(gatesDir, 'semantic-supported'))).toBe(true);
        expect(existsSync(join(workspaceDir, 'opaque-reference-not-a-path'))).toBe(false);
        observedDispatch.mockRestore();
      }
    );

    it('canonical semantic update retains the public criterion and guidance', async () => {
      const { handler, dispatch } = await routedGate();
      expect((await dispatch(createInput)).isError).not.toBe(true);
      const observedDispatch = jest.spyOn(handler, 'handleAction');
      const yamlBefore = readFileSync(join(gatesDir, baseGate.id, 'gate.yaml'));
      const guidanceBefore = readFileSync(join(gatesDir, baseGate.id, 'guidance.md'));
      const criterion: SemanticCriterionInput = {
        type: 'semantic_evaluation',
        id: 'public-staged-update',
        target: { kind: 'artifact', id: 'opaque' },
        question: 'Does the output preserve evidence?',
        result: { kind: 'boolean' },
        acceptance: { kind: 'equals', value: true },
        evidence_requirements: { min_items: 1 },
      };
      expect(SemanticCriterionSchema.safeParse(criterion).success).toBe(true);
      expect(
        (
          await dispatch({
            resource_type: 'gate',
            action: 'update',
            id: baseGate.id,
            pass_criteria: [criterion],
          })
        ).isError
      ).not.toBe(true);
      expect(observedDispatch).toHaveBeenCalled();
      expect(readGateYaml()['pass_criteria']).toEqual([SemanticCriterionSchema.parse(criterion)]);
      expect(readFileSync(join(gatesDir, baseGate.id, 'gate.yaml'))).not.toEqual(yamlBefore);
      expect(readFileSync(join(gatesDir, baseGate.id, 'guidance.md'))).toEqual(guidanceBefore);
      observedDispatch.mockRestore();
    });

    it('published authoring metadata agrees with the current staged boundary', () => {
      for (const key of ['evaluation', 'pass_criteria', 'calibration_suite_id'] as const) {
        const metadata = resource_managerParameters.filter((parameter) => parameter.name === key);
        expect(metadata).toHaveLength(1);
        expect(resourceManagerInputSchema.shape[key].description).toBe(metadata[0].description);
        expect(
          resource_managerCommands
            .filter((command) => command.parameters?.includes(key))
            .map((command) => command.id)
        ).toEqual(['gate:create', 'gate:update']);
      }
      expect(resourceManagerInputSchema.safeParse(createInput).success).toBe(true);
    });
  });

  describe('internal lifecycle authored gate producers', () => {
    async function lifecycle() {
      const gateManager = await createGateManager(logger, {
        registryConfig: { loaderConfig: { gatesDir, enableCache: false } },
      });
      const context = {
        logger,
        configManager,
        gateManager,
        gateFileService: new GateFileWriter({ logger, configManager }),
        textDiffService: new ObjectDiffGenerator(),
        versionHistoryService: { isAutoVersionEnabled: () => false },
      } as unknown as GateResourceContext;
      return { gateManager, processor: new GateLifecycleProcessor(context) };
    }

    it('authored evaluation create writes the exact block through the real lifecycle', async () => {
      const { processor, gateManager } = await lifecycle();
      const evaluation = { mode: 'judge' as const, model: 'declared-model', strict: false };
      const result = await processor.handleCreate({ action: 'create', ...baseGate, evaluation });
      expect(result.isError).not.toBe(true);
      expect(readGateYaml()['evaluation']).toEqual(evaluation);
      expect(gateManager.get(baseGate.id)?.getDefinition().evaluation).toEqual(evaluation);
    });

    it('authored evaluation update omission retains the complete issued block', async () => {
      const { processor, gateManager } = await lifecycle();
      const evaluation = { mode: 'judge' as const, model: 'declared-model', strict: false };
      expect(
        (await processor.handleCreate({ action: 'create', ...baseGate, evaluation })).isError
      ).not.toBe(true);
      const result = await processor.handleUpdate({
        action: 'update',
        id: baseGate.id,
        description: 'New description',
      });
      expect(result.isError).not.toBe(true);
      expect(readGateYaml()['evaluation']).toEqual(evaluation);
      expect(gateManager.get(baseGate.id)?.getDefinition().evaluation).toEqual(evaluation);
    });

    it('authored evaluation replacement replaces the whole block through the real lifecycle', async () => {
      const { processor, gateManager } = await lifecycle();
      expect(
        (
          await processor.handleCreate({
            action: 'create',
            ...baseGate,
            evaluation: { mode: 'judge', model: 'old-model', strict: true },
          })
        ).isError
      ).not.toBe(true);
      const result = await processor.handleUpdate({
        action: 'update',
        id: baseGate.id,
        evaluation: { mode: 'self' },
      });
      expect(result.isError).not.toBe(true);
      expect(readGateYaml()['evaluation']).toEqual({ mode: 'self' });
      expect(gateManager.get(baseGate.id)?.getDefinition().evaluation).toEqual({ mode: 'self' });
    });

    it('create carries opaque bytes into actual YAML and the real registry definition', async () => {
      const { processor, gateManager } = await lifecycle();
      const opaque = '  suite:opaque/id?revision=1  ';
      const result = await processor.handleCreate({
        action: 'create',
        ...baseGate,
        calibration_suite_id: opaque,
      });
      expect(result.isError).not.toBe(true);
      expect(readGateYaml()['calibration_suite_id']).toBe(opaque);
      expect(gateManager.get(baseGate.id)?.getDefinition().calibration_suite_id).toBe(opaque);
    });

    it('metadata-only update replaces the association on disk', async () => {
      const { processor } = await lifecycle();
      await processor.handleCreate({
        action: 'create',
        ...baseGate,
        calibration_suite_id: 'suite:old',
      });
      const result = await processor.handleUpdate({
        action: 'update',
        id: baseGate.id,
        calibration_suite_id: '../opaque/new',
      });
      expect(result.isError).not.toBe(true);
      expect(readGateYaml()['calibration_suite_id']).toBe('../opaque/new');
    });

    it('description-only update preserves the omitted association', async () => {
      const { processor } = await lifecycle();
      await processor.handleCreate({
        action: 'create',
        ...baseGate,
        calibration_suite_id: 'suite:keep',
      });
      const result = await processor.handleUpdate({
        action: 'update',
        id: baseGate.id,
        description: 'Changed.',
      });
      expect(result.isError).not.toBe(true);
      expect(readGateYaml()['description']).toBe('Changed.');
      expect(readGateYaml()['calibration_suite_id']).toBe('suite:keep');
    });

    it('blank create is refused by engine verification with no YAML published', async () => {
      const { processor } = await lifecycle();
      const result = await processor.handleCreate({
        action: 'create',
        ...baseGate,
        calibration_suite_id: ' ',
      });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).toContain('calibration_suite_id');
      expect(existsSync(join(gatesDir, baseGate.id, 'gate.yaml'))).toBe(false);
    });

    it('blank replacement is refused and existing YAML remains byte-identical', async () => {
      const { processor } = await lifecycle();
      await processor.handleCreate({
        action: 'create',
        ...baseGate,
        calibration_suite_id: 'suite:keep',
      });
      const file = join(gatesDir, baseGate.id, 'gate.yaml');
      const before = readFileSync(file);
      const result = await processor.handleUpdate({
        action: 'update',
        id: baseGate.id,
        calibration_suite_id: '',
      });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).toContain('calibration_suite_id');
      expect(readFileSync(file)).toEqual(before);
    });

    it('quarantined repair receives the supplied association instead of retaining invalid bytes', async () => {
      mkdirSync(join(gatesDir, baseGate.id), { recursive: true });
      writeFileSync(
        join(gatesDir, baseGate.id, 'gate.yaml'),
        [
          `id: ${baseGate.id}`,
          `name: ${baseGate.name}`,
          'type: validation',
          'description: Quarantined association',
          'calibration_suite_id: ""',
          'guidanceFile: guidance.md',
          '',
        ].join('\n')
      );
      writeFileSync(join(gatesDir, baseGate.id, 'guidance.md'), 'Old guidance.\n');
      const { processor, gateManager } = await lifecycle();
      expect(gateManager.has(baseGate.id)).toBe(false);
      expect(gateManager.getQuarantine().byId(baseGate.id)).toHaveLength(1);
      const result = await processor.handleUpdate({
        action: 'update',
        ...baseGate,
        calibration_suite_id: 'suite:repaired',
      });
      expect(result.isError).not.toBe(true);
      expect(readGateYaml()['calibration_suite_id']).toBe('suite:repaired');
      expect(gateManager.has(baseGate.id)).toBe(true);
    });
  });

  it('writes a caller-supplied severity and enforcementMode into gate.yaml', async () => {
    const service = new GateFileWriter({ logger, configManager });

    const result = await service.writeGateFiles({
      ...baseGate,
      severity: 'critical',
      enforcementMode: 'blocking',
    });

    expect(result.success).toBe(true);
    const yaml = readGateYaml();
    // `critical` and `blocking` are both NON-DEFAULT: the loader defaults severity to `medium`
    // and derives enforcementMode from severity when absent. Asserting a default value here
    // would pass against a writer that dropped the parameter entirely.
    expect(yaml['severity']).toBe('critical');
    expect(yaml['enforcementMode']).toBe('blocking');
  });

  it('omitting them writes neither key, leaving the loader defaults to apply', async () => {
    const service = new GateFileWriter({ logger, configManager });

    const result = await service.writeGateFiles(baseGate);

    expect(result.success).toBe(true);
    const yaml = readGateYaml();
    // The converse of the test above. Without it, a writer that hardcoded `critical` would pass
    // the first assertion, and settability would be indistinguishable from a new default.
    expect(yaml).not.toHaveProperty('severity');
    expect(yaml).not.toHaveProperty('enforcementMode');
  });

  it('preserves an existing value when a later update omits the field', async () => {
    const service = new GateFileWriter({ logger, configManager });

    await service.writeGateFiles({ ...baseGate, severity: 'critical' });
    // The update path rebuilds gate.yaml from scratch; `PRESERVED_GATE_YAML_KEYS` is what stops
    // that rebuild from silently resetting a value the caller is not touching. Settability must
    // not cost the carry-forward — that is why these two fields are preserved rather than
    // projected keys.
    const result = await service.writeGateFiles({
      ...baseGate,
      description: 'updated, saying nothing about severity',
    });

    expect(result.success).toBe(true);
    expect(readGateYaml()['severity']).toBe('critical');
  });

  // `subject` joins this class via `PRESERVED_GATE_YAML_KEYS`'s schema-driven derivation
  // (`GATE_YAML_DECLARED_KEYS = Object.keys(GateDefinitionSchema.shape)`) rather than a
  // hand-added entry — see the constant's own comment in gate-file-writer.ts. This proves the
  // derivation actually reaches disk, not just that the constant contains the key.
  it('writes a caller-supplied subject into gate.yaml', async () => {
    const service = new GateFileWriter({ logger, configManager });

    const result = await service.writeGateFiles({
      ...baseGate,
      subject: 'code-quality',
    });

    expect(result.success).toBe(true);
    expect(readGateYaml()['subject']).toBe('code-quality');
  });

  it('preserves an existing subject when a later update omits the field', async () => {
    const service = new GateFileWriter({ logger, configManager });

    await service.writeGateFiles({ ...baseGate, subject: 'code-quality' });
    const result = await service.writeGateFiles({
      ...baseGate,
      description: 'updated, saying nothing about subject',
    });

    expect(result.success).toBe(true);
    expect(readGateYaml()['subject']).toBe('code-quality');
  });

  // ── P4.100: `blockResponseOnFail`, the same class again ────────────────────
  //
  // It was preserved on update from the day `PRESERVED_GATE_YAML_KEYS` derived itself from the
  // schema, and unauthorable the whole time: no tool parameter carried it, so the only way to
  // declare a blocking gate was a hand edit of `gate.yaml`, which this repo forbids.

  it('writes a caller-supplied blockResponseOnFail into gate.yaml', async () => {
    const service = new GateFileWriter({ logger, configManager });

    const result = await service.writeGateFiles({ ...baseGate, blockResponseOnFail: true });

    expect(result.success).toBe(true);
    expect(readGateYaml()['blockResponseOnFail']).toBe(true);
  });

  it('writes an explicit blockResponseOnFail: false rather than treating it as absent', async () => {
    const service = new GateFileWriter({ logger, configManager });

    await service.writeGateFiles({ ...baseGate, blockResponseOnFail: true });
    const result = await service.writeGateFiles({ ...baseGate, blockResponseOnFail: false });

    expect(result.success).toBe(true);
    // The distinction the whole parameter turns on: `false` is how a caller CLEARS a blocking
    // gate. A truthiness test anywhere on the path would read it as an omission and carry the
    // `true` forward — the gate would be unclearable through the tool that set it.
    expect(readGateYaml()['blockResponseOnFail']).toBe(false);
  });

  it('preserves an existing blockResponseOnFail when a later update omits the field', async () => {
    const service = new GateFileWriter({ logger, configManager });

    await service.writeGateFiles({ ...baseGate, blockResponseOnFail: true });
    const result = await service.writeGateFiles({
      ...baseGate,
      description: 'updated, saying nothing about blocking',
    });

    expect(result.success).toBe(true);
    expect(readGateYaml()['blockResponseOnFail']).toBe(true);
  });

  // ── P4.121: `evaluation`, the last key of the class ───────────────────────
  //
  // The authored judge-routing block is projected and written whole. Ordinary update omission
  // is retained by the lifecycle above; a supplied block replaces rather than merges, so returning
  // a gate to `{mode: 'self'}` does not leave a judge's `model` behind.

  it('writes a caller-supplied evaluation block into gate.yaml', async () => {
    const service = new GateFileWriter({ logger, configManager });

    const result = await service.writeGateFiles({
      ...baseGate,
      evaluation: { mode: 'judge', model: 'haiku', strict: false },
    });

    expect(result.success).toBe(true);
    expect(readGateYaml()['evaluation']).toEqual({ mode: 'judge', model: 'haiku', strict: false });
  });

  it('replaces the whole evaluation block rather than merging into it', async () => {
    const service = new GateFileWriter({ logger, configManager });

    await service.writeGateFiles({
      ...baseGate,
      evaluation: { mode: 'judge', model: 'haiku', strict: true },
    });
    const result = await service.writeGateFiles({ ...baseGate, evaluation: { mode: 'self' } });

    expect(result.success).toBe(true);
    // `toEqual` on the whole block: a key-by-key merge would leave `model` and `strict` behind.
    expect(readGateYaml()['evaluation']).toEqual({ mode: 'self' });
  });

  it('preserves a re-supplied evaluation block in a scoped writer update', async () => {
    const service = new GateFileWriter({ logger, configManager });

    await service.writeGateFiles({ ...baseGate, evaluation: { mode: 'judge', model: 'haiku' } });
    const result = await service.writeGateFiles(
      {
        ...baseGate,
        description: 'updated, re-supplying the evaluation retained by the lifecycle',
        evaluation: { mode: 'judge', model: 'haiku' },
      },
      new Set(['description'])
    );

    expect(result.success).toBe(true);
    expect(readGateYaml()['evaluation']).toEqual({ mode: 'judge', model: 'haiku' });
  });
});

/**
 * The write-scope key set, bounded against the writer's own partition.
 *
 * `GateLifecycleProcessor.handleUpdate` narrows which files a write touches by the keys THIS call
 * supplied. That set used to be a hand-written literal and had already drifted: `gate_type` was
 * missing, so an update supplying only `gate_type` planned no `gate.yaml` write and still answered
 * `✅ Gate 'x' updated successfully / 📁 Files updated` over a byte-identical file (driven against
 * `dist/` on 2026-09-21, before P4.100). A settable key missing from this set is a silent no-op
 * under a success reply — the class this file's own subject belongs to.
 *
 * Both directions, so neither a new gate-data key nor a stale mapping entry can pass.
 */
describe('callerSuppliedGateKeys covers every settable gate-data key (P4.100)', () => {
  /**
   * Gate-data keys no caller addresses, each with why and what flips it. `evaluation` was the last
   * key without a parameter until P4.121 declared it; `examples` is the one exception since.
   */
  const NOT_CALLER_SETTABLE: ReadonlyMap<string, string> = new Map([
    [
      'examples',
      'data an author places beside a gate; resource_manager validates and runs examples but ' +
        'does not write them (ruling R3x) · flips when a writer writes example files',
    ],
  ]);

  /** Every gate-data key a caller can address. */
  const settableKeys = (): string[] =>
    [...ALL_GATE_DATA_KEYS].filter((key) => !NOT_CALLER_SETTABLE.has(key)).sort();

  it('names only exceptions that are gate-data keys', () => {
    // An exception for a key the schema no longer declares would read as coverage for nothing.
    for (const key of NOT_CALLER_SETTABLE.keys()) {
      expect(ALL_GATE_DATA_KEYS.has(key)).toBe(true);
    }
  });

  /** One value per key, under the TOOL's spelling of it. */
  const everyKeySupplied: GateManagerInput = {
    action: 'update',
    id: 'covered',
    name: 'covered',
    type: 'validation',
    description: 'd',
    guidance: 'g',
    pass_criteria: [],
    activation: {},
    retry_config: {},
    severity: 'high',
    enforcementMode: 'blocking',
    gate_type: 'framework',
    subject: 'code-quality',
    calibration_suite_id: 'suite:covered',
    blockResponseOnFail: true,
    evaluation: { mode: 'judge' },
  };

  it('reports every gate-data key when the caller supplies every one of them', () => {
    expect([...callerSuppliedGateKeys(everyKeySupplied)].sort()).toEqual(settableKeys());
  });

  it('reports nothing a write path does not narrow by', () => {
    // The other direction: a mapping entry naming a key the writer has no scope for would make
    // `writesYaml` true for a field that lives nowhere, re-serializing a file nobody edited.
    for (const key of callerSuppliedGateKeys(everyKeySupplied)) {
      expect(ALL_GATE_DATA_KEYS.has(key)).toBe(true);
    }
  });

  it('reports gate_type on a gate_type-only update — the drifted entry', () => {
    expect([
      ...callerSuppliedGateKeys({ action: 'update', id: 'covered', gate_type: 'custom' }),
    ]).toEqual(['gate_type']);
  });

  it('reports blockResponseOnFail when it is false', () => {
    expect([
      ...callerSuppliedGateKeys({ action: 'update', id: 'covered', blockResponseOnFail: false }),
    ]).toEqual(['blockResponseOnFail']);
  });

  it('reports evaluation on an evaluation-only update (P4.121)', () => {
    // Without this the block would be accepted by the schema, carried to `GateCreationData`, and
    // then dropped by the write-scope narrowing: `writesYaml === false`, success reply, file
    // unchanged — the `gate_type` defect again, one key later.
    expect([
      ...callerSuppliedGateKeys({ action: 'update', id: 'covered', evaluation: { mode: 'self' } }),
    ]).toEqual(['evaluation']);
  });

  it('reports nothing when the call supplies nothing — the positive control for the four above', () => {
    // Without this, every assertion above would pass against a function that returned every key
    // unconditionally.
    expect([...callerSuppliedGateKeys({ action: 'update', id: 'covered' })]).toEqual([]);
  });
});
