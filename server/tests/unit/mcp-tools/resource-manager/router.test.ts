// Unit tests for ResourceManagerRouter
import { beforeEach, describe, expect, jest, test } from '@jest/globals';

import {
  resource_managerCommands,
  resource_managerParameters,
} from '../../../../src/mcp/contracts/schemas/_generated/resource_manager.generated.js';
import { resourceManagerInputSchema } from '../../../../src/mcp/tools/schemas/resource-manager.schema.js';
import {
  ResourceManagerRouter,
  createResourceManagerRouter,
} from '../../../../src/mcp/tools/resource-manager/core/router.js';
import { MockLogger } from '../../../helpers/test-helpers.js';

import {
  COPY_RESOURCE_TYPES,
  DESTRUCTIVE_ACTIONS,
  HANDLER_OWNED_CONFIRMATION,
  LOCATION_ACTIONS_BY_TYPE,
} from '../../../../src/mcp/tools/resource-manager/core/types.js';

import type { ResourceManagerInput } from '../../../../src/mcp/tools/resource-manager/core/types.js';
import type { ToolResponse } from '../../../../src/shared/types/index.js';

describe('ResourceManagerRouter', () => {
  let router: ResourceManagerRouter;
  let logger: MockLogger;
  let mockPromptResourceHandler: {
    handleAction: jest.MockedFunction<
      (args: Record<string, unknown>, context: Record<string, unknown>) => Promise<ToolResponse>
    >;
  };
  let mockGateManager: {
    handleAction: jest.MockedFunction<
      (args: Record<string, unknown>, context: Record<string, unknown>) => Promise<ToolResponse>
    >;
  };
  let mockFrameworkManager: {
    handleAction: jest.MockedFunction<
      (args: Record<string, unknown>, context: Record<string, unknown>) => Promise<ToolResponse>
    >;
  };
  let mockCategoryManager: {
    handleAction: jest.MockedFunction<
      (args: Record<string, unknown>, context: Record<string, unknown>) => Promise<ToolResponse>
    >;
  };

  const successResponse: ToolResponse = {
    content: [{ type: 'text', text: 'Success' }],
    isError: false,
  };

  beforeEach(() => {
    jest.clearAllMocks();
    logger = new MockLogger();

    mockPromptResourceHandler = {
      handleAction: jest.fn<
        (args: Record<string, unknown>, context: Record<string, unknown>) => Promise<ToolResponse>
      >(() => Promise.resolve(successResponse)),
    };

    mockGateManager = {
      handleAction: jest.fn<
        (args: Record<string, unknown>, context: Record<string, unknown>) => Promise<ToolResponse>
      >(() => Promise.resolve(successResponse)),
    };

    mockFrameworkManager = {
      handleAction: jest.fn<
        (args: Record<string, unknown>, context: Record<string, unknown>) => Promise<ToolResponse>
      >(() => Promise.resolve(successResponse)),
    };

    mockCategoryManager = {
      handleAction: jest.fn<
        (args: Record<string, unknown>, context: Record<string, unknown>) => Promise<ToolResponse>
      >(() => Promise.resolve(successResponse)),
    };

    router = createResourceManagerRouter({
      logger: logger as unknown as Parameters<typeof createResourceManagerRouter>[0]['logger'],
      promptResourceHandler: mockPromptResourceHandler as unknown as Parameters<
        typeof createResourceManagerRouter
      >[0]['promptResourceHandler'],
      gateManager: mockGateManager as unknown as Parameters<
        typeof createResourceManagerRouter
      >[0]['gateManager'],
      frameworkManager: mockFrameworkManager as unknown as Parameters<
        typeof createResourceManagerRouter
      >[0]['frameworkManager'],
      categoryManager: mockCategoryManager as unknown as Parameters<
        typeof createResourceManagerRouter
      >[0]['categoryManager'],
    });
  });

  describe('opaque gate calibration association boundary and custody', () => {
    // Model the declared schema -> router boundary with the real validators and router.
    // The downstream mock observes arguments only; these controls make no writer/SDK claim.
    async function dispatch(raw: unknown): Promise<ToolResponse> {
      const parsed = resourceManagerInputSchema.parse(raw);
      return await router.handleAction(parsed as ResourceManagerInput, {});
    }

    test('publishes one optional string parameter for gate create/update only', () => {
      const parameter = resource_managerParameters.filter(
        (entry) => entry.name === 'calibration_suite_id'
      );
      expect(parameter).toHaveLength(1);
      expect(parameter[0].type).toBe('string');
      expect(resourceManagerInputSchema.shape.calibration_suite_id.isOptional()).toBe(true);
      expect(resourceManagerInputSchema.shape.calibration_suite_id.description).toBe(
        parameter[0].description
      );
      expect(
        resource_managerCommands
          .filter((command) => command.parameters?.includes('calibration_suite_id'))
          .map((command) => command.id)
      ).toEqual(['gate:create', 'gate:update']);
    });

    for (const action of ['create', 'update'] as const) {
      test.each(['suite-opaque', '  suite:../c01.json #opaque  ', 'Ω\nidentifier'])(
        `${action} forwards the exact opaque string %j`,
        async (value) => {
          const response = await dispatch({
            resource_type: 'gate',
            action,
            id: 'target',
            calibration_suite_id: value,
            evaluation: { mode: 'self' },
          });
          expect(response.isError).toBe(false);
          expect(mockGateManager.handleAction).toHaveBeenCalledTimes(1);
          expect(mockGateManager.handleAction).toHaveBeenCalledWith(
            { action, id: 'target', calibration_suite_id: value, evaluation: { mode: 'self' } },
            {}
          );
        }
      );

      test(`${action} omission adds no association field to the gate handler payload`, async () => {
        const response = await dispatch({ resource_type: 'gate', action, id: 'target' });
        expect(response.isError).toBe(false);
        expect(mockGateManager.handleAction).toHaveBeenCalledWith({ action, id: 'target' }, {});
      });

      test.each(['', ' \t\r\n', null, false, 42, {}, []])(
        `${action} refuses blank or nonstring association %j before handler dispatch`,
        async (value) => {
          const raw = { resource_type: 'gate', action, id: 'target', calibration_suite_id: value };
          const parsed = resourceManagerInputSchema.safeParse(raw);
          expect(parsed.success).toBe(false);
          if (parsed.success) throw new Error('Malformed association passed the public boundary');
          expect(parsed.error.issues.map((issue) => issue.path)).toContainEqual([
            'calibration_suite_id',
          ]);
          await expect(dispatch(raw)).rejects.toThrow(/calibration_suite_id/);
          expect(mockGateManager.handleAction).not.toHaveBeenCalled();
        }
      );
    }

    test.each(['prompt', 'framework', 'category'] as const)(
      'refuses the gate-only association for %s before any handler',
      async (resource_type) => {
        const response = await dispatch({
          resource_type,
          action: 'create',
          id: 'target',
          calibration_suite_id: 'opaque',
        });
        expect(response.isError).toBe(true);
        expect(response.content[0]?.text).toContain('calibration_suite_id');
        expect(mockPromptResourceHandler.handleAction).not.toHaveBeenCalled();
        expect(mockFrameworkManager.handleAction).not.toHaveBeenCalled();
        expect(mockCategoryManager.handleAction).not.toHaveBeenCalled();
        expect(mockGateManager.handleAction).not.toHaveBeenCalled();
      }
    );

    test.each(['inspect', 'list'] as const)(
      'refuses an association ignored by gate %s before dispatch',
      async (action) => {
        const response = await dispatch({
          resource_type: 'gate',
          action,
          id: 'target',
          calibration_suite_id: 'opaque',
        });
        expect(response.isError).toBe(true);
        expect(response.content[0]?.text).toContain('calibration_suite_id');
        expect(response.content[0]?.text).toContain('not read');
        expect(mockGateManager.handleAction).not.toHaveBeenCalled();
      }
    );
  });

  describe('destructive-action guard', () => {
    // `category` joined at P4.7. Listed here rather than left out, because the guard this
    // describe block exercises is PRE-DISPATCH and generic: a new resource type is exactly the
    // thing that silently escapes a per-handler check, which is why the router owns it.
    const RESOURCE_TYPES = ['prompt', 'gate', 'framework', 'category'] as const;
    const handlerFor = (type: (typeof RESOURCE_TYPES)[number]) =>
      type === 'prompt'
        ? mockPromptResourceHandler
        : type === 'gate'
          ? mockGateManager
          : type === 'framework'
            ? mockFrameworkManager
            : mockCategoryManager;

    // Every member of DESTRUCTIVE_ACTIONS, on every resource type. A new destructive action added
    // to the registry without a guard shows up here rather than in production.
    for (const action of [...DESTRUCTIVE_ACTIONS]) {
      for (const resource_type of RESOURCE_TYPES) {
        // Pairs the handler guards itself because its refusal carries information the router does
        // not have. Driven from the same constant the router reads, so adding an entry there
        // moves this test with it rather than leaving a stale expectation behind.
        const handlerOwned = HANDLER_OWNED_CONFIRMATION.has(`${resource_type}:${action}`);

        (handlerOwned ? test.skip : test)(
          `refuses ${resource_type} ${action} without confirm and never dispatches`,
          async () => {
            const result = await router.handleAction(
              { resource_type, action, id: 'target' } as ResourceManagerInput,
              {}
            );

            expect(result.isError).toBe(true);
            expect(result.content[0]?.text).toContain('requires confirmation');
            // The guard must sit AHEAD of dispatch — a handler that is reached has already had
            // the chance to mutate, which is the whole failure this replaces.
            expect(handlerFor(resource_type).handleAction).not.toHaveBeenCalled();
          }
        );

        test(`dispatches ${resource_type} ${action} when confirm is true`, async () => {
          const result = await router.handleAction(
            { resource_type, action, id: 'target', confirm: true } as ResourceManagerInput,
            {}
          );

          expect(result.isError).toBe(false);
          expect(handlerFor(resource_type).handleAction).toHaveBeenCalled();
        });
      }
    }

    test('leaves non-destructive actions unguarded', async () => {
      // Guarding a read would be its own defect: `confirm` on `list` trains callers to send it
      // reflexively, which is how a confirmation stops meaning anything.
      for (const action of ['list', 'inspect', 'history', 'compare', 'reload'] as const) {
        jest.clearAllMocks();
        const result = await router.handleAction(
          { resource_type: 'gate', action, id: 'target' } as ResourceManagerInput,
          {}
        );
        expect(result.isError).toBe(false);
        expect(mockGateManager.handleAction).toHaveBeenCalled();
      }
    });

    test('stands down for handler-owned pairs so the richer refusal survives', async () => {
      // The exemption must be observable, not just declared. A HANDLER_OWNED_CONFIRMATION entry
      // whose handler quietly stopped guarding would otherwise look identical to a guarded pair.
      for (const pair of HANDLER_OWNED_CONFIRMATION) {
        const [resource_type, action] = pair.split(':') as [
          (typeof RESOURCE_TYPES)[number],
          ResourceManagerInput['action'],
        ];
        jest.clearAllMocks();

        await router.handleAction(
          { resource_type, action, id: 'target' } as ResourceManagerInput,
          {}
        );

        // Dispatched despite the missing `confirm` — the handler, not the router, decides.
        expect(handlerFor(resource_type).handleAction).toHaveBeenCalled();
      }
    });

    test('confirm: false is refused exactly as an omitted confirm is', async () => {
      const result = await router.handleAction(
        {
          resource_type: 'gate',
          action: 'delete',
          id: 'target',
          confirm: false,
        } as ResourceManagerInput,
        {}
      );
      expect(result.isError).toBe(true);
      expect(mockGateManager.handleAction).not.toHaveBeenCalled();
    });
  });

  describe('routing', () => {
    test('routes prompt resources to prompt handler', async () => {
      const args: ResourceManagerInput = {
        resource_type: 'prompt',
        action: 'list',
      };

      const result = await router.handleAction(args, {});

      expect(mockPromptResourceHandler.handleAction).toHaveBeenCalledTimes(1);
      expect(mockGateManager.handleAction).not.toHaveBeenCalled();
      expect(mockFrameworkManager.handleAction).not.toHaveBeenCalled();
      expect(result.isError).toBeFalsy();
    });

    test('routes gate resources to gate handler', async () => {
      const args: ResourceManagerInput = {
        resource_type: 'gate',
        action: 'list',
      };

      const result = await router.handleAction(args, {});

      expect(mockGateManager.handleAction).toHaveBeenCalledTimes(1);
      expect(mockPromptResourceHandler.handleAction).not.toHaveBeenCalled();
      expect(mockFrameworkManager.handleAction).not.toHaveBeenCalled();
      expect(result.isError).toBeFalsy();
    });

    test('routes framework resources to framework handler', async () => {
      const args: ResourceManagerInput = {
        resource_type: 'framework',
        action: 'list',
      };

      const result = await router.handleAction(args, {});

      expect(mockFrameworkManager.handleAction).toHaveBeenCalledTimes(1);
      expect(mockPromptResourceHandler.handleAction).not.toHaveBeenCalled();
      expect(mockGateManager.handleAction).not.toHaveBeenCalled();
      expect(result.isError).toBeFalsy();
    });

    /**
     * OQ-P7-8. `routeToPromptResource` builds an explicit key whitelist, so a parameter left out of
     * it is dropped SILENTLY — the schema still accepts the call, the processor still runs, and the
     * field simply never arrives. Nothing downstream can detect that: every processor test calls
     * `updatePrompt` directly and never crosses this boundary. This is the only assertion in the
     * suite that would fail on a forgotten pass-through.
     */
    test('passes preserved-field parameters through to the prompt handler', async () => {
      const args = {
        resource_type: 'prompt',
        action: 'update',
        id: 'review_code',
        composer: { inputArgument: 'task' },
        injection: { 'system-prompt': { enabled: false } },
        register_with_mcp: false,
        mcp_prompt_mode: 'launch',
        subagent_model: 'heavy',
        agent_type: 'code-lifecycle-auditor',
      } as unknown as ResourceManagerInput;

      await router.handleAction(args, {});

      const forwarded = mockPromptResourceHandler.handleAction.mock.calls[0]?.[0] as Record<
        string,
        unknown
      >;
      expect(forwarded['composer']).toEqual({ inputArgument: 'task' });
      expect(forwarded['injection']).toEqual({ 'system-prompt': { enabled: false } });
      expect(forwarded['register_with_mcp']).toBe(false);
      expect(forwarded['mcp_prompt_mode']).toBe('launch');
      expect(forwarded['subagent_model']).toBe('heavy');
      expect(forwarded['agent_type']).toBe('code-lifecycle-auditor');
    });

    test('passes prompt validation and concurrency parameters through without coercion', async () => {
      // One call per action that reads them (P4.134): `validate` reads none of
      // `expected_version`, `full_restart`, `goal` or `include_legacy`, and is refused them now.
      const calls: Array<Record<string, unknown>> = [
        {
          action: 'validate',
          id: 'draft_prompt',
          name: 'Draft Prompt',
          description: 'Draft description',
          system_message: 'System-only prompt',
        },
        { action: 'update', id: 'draft_prompt', expected_version: 12, full_restart: true },
        { action: 'guide', goal: 'gate config', include_legacy: true },
      ];

      for (const call of calls) {
        await router.handleAction(
          { resource_type: 'prompt', ...call } as unknown as ResourceManagerInput,
          {}
        );
        expect(mockPromptResourceHandler.handleAction).toHaveBeenLastCalledWith(
          expect.objectContaining(call),
          {}
        );
      }
    });
  });

  describe('action validation', () => {
    test('rejects switch action for non-framework resources', async () => {
      const args: ResourceManagerInput = {
        resource_type: 'prompt',
        action: 'switch',
      };

      const result = await router.handleAction(args, {});

      expect(result.isError).toBe(true);
      expect((result.content[0] as { text: string }).text).toContain(
        'only valid for resource_type: "framework"'
      );
      expect(mockPromptResourceHandler.handleAction).not.toHaveBeenCalled();
    });

    test('rejects analyze_type action for non-prompt resources', async () => {
      const args: ResourceManagerInput = {
        resource_type: 'gate',
        action: 'analyze_type',
      };

      const result = await router.handleAction(args, {});

      expect(result.isError).toBe(true);
      expect((result.content[0] as { text: string }).text).toContain(
        'only valid for resource_type: "prompt"'
      );
      expect(mockGateManager.handleAction).not.toHaveBeenCalled();
    });

    test('rejects analyze_gates action for framework resources', async () => {
      const args: ResourceManagerInput = {
        resource_type: 'framework',
        action: 'analyze_gates',
      };

      const result = await router.handleAction(args, {});

      expect(result.isError).toBe(true);
      expect((result.content[0] as { text: string }).text).toContain(
        'only valid for resource_type: "prompt"'
      );
      expect(mockFrameworkManager.handleAction).not.toHaveBeenCalled();
    });

    test('rejects guide action for gate resources', async () => {
      const args: ResourceManagerInput = {
        resource_type: 'gate',
        action: 'guide',
      };

      const result = await router.handleAction(args, {});

      expect(result.isError).toBe(true);
      expect((result.content[0] as { text: string }).text).toContain(
        'only valid for resource_type: "prompt"'
      );
    });

    test('allows switch action for framework resources', async () => {
      const args: ResourceManagerInput = {
        resource_type: 'framework',
        action: 'switch',
        id: 'cageerf',
      };

      const result = await router.handleAction(args, {});

      expect(result.isError).toBeFalsy();
      expect(mockFrameworkManager.handleAction).toHaveBeenCalledTimes(1);
    });

    test('allows analyze_type action for prompt resources', async () => {
      const args: ResourceManagerInput = {
        resource_type: 'prompt',
        action: 'analyze_type',
        id: 'test-prompt',
      };

      const result = await router.handleAction(args, {});

      expect(result.isError).toBeFalsy();
      expect(mockPromptResourceHandler.handleAction).toHaveBeenCalledTimes(1);
    });

    test('allows validate action for gate resources and forwards it to the gate handler', async () => {
      const result = await router.handleAction(
        { resource_type: 'gate', action: 'validate', id: 'handoff-artifacts' },
        {}
      );

      expect(result.isError).toBeFalsy();
      expect(mockGateManager.handleAction).toHaveBeenCalledTimes(1);
      expect(mockGateManager.handleAction).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'validate', id: 'handoff-artifacts' }),
        {}
      );
    });

    test.each(['framework', 'category'] as const)(
      'rejects validate action for %s resources and names the types that take it',
      async (resource_type) => {
        const result = await router.handleAction(
          { resource_type, action: 'validate', id: 'some-id' },
          {}
        );

        expect(result.isError).toBe(true);
        expect((result.content[0] as { text: string }).text).toContain(
          'Action "validate" is only valid for resource_type: "prompt" or "gate"'
        );
        expect(mockFrameworkManager.handleAction).not.toHaveBeenCalled();
        expect(mockCategoryManager.handleAction).not.toHaveBeenCalled();
      }
    );
  });

  describe('common actions', () => {
    test('allows create action for all resource types', async () => {
      const resourceTypes: ResourceManagerInput['resource_type'][] = [
        'prompt',
        'gate',
        'framework',
      ];

      for (const resource_type of resourceTypes) {
        jest.clearAllMocks();

        const args: ResourceManagerInput = {
          resource_type,
          action: 'create',
          id: 'test-resource',
          name: 'Test Resource',
        };

        const result = await router.handleAction(args, {});

        expect(result.isError).toBeFalsy();
      }
    });

    test('allows list action for all resource types', async () => {
      const resourceTypes: ResourceManagerInput['resource_type'][] = [
        'prompt',
        'gate',
        'framework',
      ];

      for (const resource_type of resourceTypes) {
        jest.clearAllMocks();

        const args: ResourceManagerInput = {
          resource_type,
          action: 'list',
        };

        const result = await router.handleAction(args, {});

        expect(result.isError).toBeFalsy();
      }
    });

    test('allows delete action for all resource types', async () => {
      const resourceTypes: ResourceManagerInput['resource_type'][] = [
        'prompt',
        'gate',
        'framework',
      ];

      for (const resource_type of resourceTypes) {
        jest.clearAllMocks();

        const args: ResourceManagerInput = {
          resource_type,
          action: 'delete',
          id: 'test-resource',
          confirm: true,
        };

        const result = await router.handleAction(args, {});

        expect(result.isError).toBeFalsy();
      }
    });
  });

  describe('parameter transformation', () => {
    test('transforms prompt parameters correctly', async () => {
      const args: ResourceManagerInput = {
        resource_type: 'prompt',
        action: 'create',
        id: 'test-prompt',
        name: 'Test Prompt',
        category: 'testing',
        user_message_template: 'Hello {{name}}',
        arguments: [{ name: 'name', required: true }],
      };

      await router.handleAction(args, {});

      expect(mockPromptResourceHandler.handleAction).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'create',
          id: 'test-prompt',
          name: 'Test Prompt',
          category: 'testing',
          user_message_template: 'Hello {{name}}',
          arguments: [{ name: 'name', required: true }],
        }),
        {}
      );
    });

    // P4.10. `type` and `gate_type` are two different gate.yaml keys, and the router used to
    // rewrite the parameter `gate_type` into `type` — which is why the real `gate_type` key had
    // no parameter at all. Both now pass through under their own names.
    //
    // KILLED BY: restoring `if (args.gate_type) gateArgs.type = args.gate_type;` in
    // `routeToGateManager` — the handler then receives `type: 'framework'` and no `gate_type`.
    test('forwards type and gate_type to the gate handler under their own names', async () => {
      const args: ResourceManagerInput = {
        resource_type: 'gate',
        action: 'create',
        id: 'test-gate',
        type: 'validation',
        gate_type: 'framework',
        guidance: 'Test guidance',
      };

      await router.handleAction(args, {});

      expect(mockGateManager.handleAction).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'create',
          id: 'test-gate',
          type: 'validation',
          gate_type: 'framework',
          guidance: 'Test guidance',
        }),
        {}
      );
    });

    test('transforms framework parameters correctly', async () => {
      const args: ResourceManagerInput = {
        resource_type: 'framework',
        action: 'switch',
        id: 'react',
        reason: 'Testing switch',
      };

      await router.handleAction(args, {});

      expect(mockFrameworkManager.handleAction).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'switch',
          id: 'react',
          reason: 'Testing switch',
        }),
        {}
      );
    });

    /**
     * `preview_action` reaches the gate and framework handlers.
     *
     * Both routes build their payload from an explicit allowlist rather than spreading the input,
     * so a parameter that exists in the schema, in the manager's input type, and in the handler
     * can still be structurally dead — that is exactly how `version_description` came to be typed,
     * read, and unreachable (F6), and how `dry_run` reached these same two routes before it was
     * removed. Typechecking cannot see it: every layer compiles fine while the router quietly
     * drops the field.
     */
    test.each([
      ['gate' as const, () => mockGateManager.handleAction],
      ['framework' as const, () => mockFrameworkManager.handleAction],
    ])('forwards preview_action to the %s handler', async (resourceType, handler) => {
      await router.handleAction(
        {
          resource_type: resourceType,
          action: 'preview',
          preview_action: 'rollback',
          id: `test-${resourceType}`,
          version: 1,
        } as ResourceManagerInput,
        {}
      );

      expect(handler()).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'preview', preview_action: 'rollback' }),
        {}
      );
    });

    /**
     * A preview needs no `confirm`, and that is the point of the whole change.
     *
     * The pre-dispatch guard keys on `action`, so while previewing was `dry_run: true` on
     * `action:"delete"` the guard saw `delete` and refused — an operator had to confirm the
     * deletion in order to be shown what it would cost. `preview` is simply not a member of
     * `DESTRUCTIVE_ACTIONS`, so there is no condition to get backwards.
     */
    test.each([
      ['gate' as const, () => mockGateManager.handleAction],
      ['framework' as const, () => mockFrameworkManager.handleAction],
    ])('a %s delete preview reaches dispatch with no confirm', async (resourceType, handler) => {
      const response = await router.handleAction(
        {
          resource_type: resourceType,
          action: 'preview',
          preview_action: 'delete',
          id: `test-${resourceType}`,
        } as ResourceManagerInput,
        {}
      );

      expect(response.isError).not.toBe(true);
      expect(handler()).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'preview', preview_action: 'delete' }),
        {}
      );
    });

    /**
     * Positive control for the two refusals below: without it, "the handler was not called" is
     * evidence about nothing, since a typo in the fixture produces the same silence.
     */
    test('a well-formed prompt update preview reaches the prompt handler', async () => {
      await router.handleAction(
        {
          resource_type: 'prompt',
          action: 'preview',
          preview_action: 'update',
          id: 'test-prompt',
        } as ResourceManagerInput,
        {}
      );

      expect(mockPromptResourceHandler.handleAction).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'preview', preview_action: 'update' }),
        expect.anything()
      );
    });

    /**
     * The refusal that carries the real defect.
     *
     * `dry_run` was forwarded to every manager for every action, but only seven of the nine
     * (type × action) pairs read it — gate and framework `update` accepted the parameter and wrote
     * anyway, so a preview of those two performed the mutation and reported success. A flat
     * previewable-action list would have carried that into the new vocabulary under a better name.
     */
    test.each([['gate' as const], ['framework' as const]])(
      'refuses preview_action:"update" for %s, which has no update preview path',
      async (resourceType) => {
        const response = await router.handleAction(
          {
            resource_type: resourceType,
            action: 'preview',
            preview_action: 'update',
            id: `test-${resourceType}`,
          } as ResourceManagerInput,
          {}
        );

        expect(response.isError).toBe(true);
        expect(response.content[0]?.text).toContain('not supported for resource_type');
        expect(
          resourceType === 'gate' ? mockGateManager.handleAction : mockFrameworkManager.handleAction
        ).not.toHaveBeenCalled();
      }
    );

    test('refuses action:"preview" with no preview_action', async () => {
      const response = await router.handleAction(
        { resource_type: 'prompt', action: 'preview', id: 'test-prompt' } as ResourceManagerInput,
        {}
      );

      expect(response.isError).toBe(true);
      expect(response.content[0]?.text).toContain("requires 'preview_action'");
      expect(mockPromptResourceHandler.handleAction).not.toHaveBeenCalled();
    });

    /**
     * A parameter that silently does nothing reads as a preview that ran. Refused rather than
     * ignored — the same reason the cross-workspace guard below refuses `source_workspace`.
     */
    test('refuses preview_action without action:"preview"', async () => {
      const response = await router.handleAction(
        {
          resource_type: 'prompt',
          action: 'update',
          preview_action: 'update',
          id: 'test-prompt',
        } as ResourceManagerInput,
        {}
      );

      expect(response.isError).toBe(true);
      expect(response.content[0]?.text).toContain('only meaningful with action:"preview"');
      expect(mockPromptResourceHandler.handleAction).not.toHaveBeenCalled();
    });

    test.each([
      ['gate' as const, () => mockGateManager.handleAction],
      ['framework' as const, () => mockFrameworkManager.handleAction],
    ])('forwards source_workspace to the %s handler on history', async (resourceType, handler) => {
      await router.handleAction(
        {
          resource_type: resourceType,
          action: 'history',
          id: `test-${resourceType}`,
          source_workspace: 'other-checkout',
        } as ResourceManagerInput,
        {}
      );

      expect(handler()).toHaveBeenCalledWith(
        expect.objectContaining({ source_workspace: 'other-checkout' }),
        {}
      );
    });
  });

  /**
   * `source_workspace` is read-only, and the refusal must be a refusal.
   *
   * Ignoring it and scoping back to local would be the worse failure: the caller would be told the
   * rollback succeeded and would believe they had restored the OTHER workspace's version, when they
   * had restored their own. Version numbering is per-workspace, so there is no coherent way to
   * write across the boundary either.
   */
  describe('cross-workspace read guard', () => {
    test.each(['rollback', 'update', 'delete', 'create'] as const)(
      'refuses source_workspace on %s',
      async (action) => {
        const response = await router.handleAction(
          {
            resource_type: 'gate',
            action,
            id: 'test-gate',
            // Only the actions that declare `confirm` may send it; the guard under test is the
            // source_workspace one, which sits behind the parameter refusal.
            ...(action === 'rollback' || action === 'delete' ? { confirm: true } : {}),
            source_workspace: 'other-checkout',
          } as ResourceManagerInput,
          {}
        );

        expect(response.isError).toBe(true);
        expect(response.content[0]!.text).toContain('source_workspace');
        expect(response.content[0]!.text).toContain('read-only');
        expect(mockGateManager.handleAction).not.toHaveBeenCalled();
      }
    );

    test('allows the action through when source_workspace is absent', async () => {
      const response = await router.handleAction(
        {
          resource_type: 'gate',
          action: 'rollback',
          id: 'test-gate',
          version: 1,
          confirm: true,
        } as ResourceManagerInput,
        {}
      );

      expect(response.isError).not.toBe(true);
      expect(mockGateManager.handleAction).toHaveBeenCalled();
    });
  });

  /**
   * `location` names the folder a create or update acts on, the one copy a delete removes, and a
   * prompt `validate` reports where its draft would land. On any other action nothing reads it, so
   * it is refused by name rather than accepted and ignored; on the actions of the type's row it
   * reaches the handler under its own name, value untouched.
   */
  describe('location action scope and pass-through', () => {
    const handlerFor = (
      resourceType: 'prompt' | 'gate' | 'framework' | 'category'
    ): (typeof mockGateManager)['handleAction'] =>
      ({
        prompt: mockPromptResourceHandler.handleAction,
        gate: mockGateManager.handleAction,
        framework: mockFrameworkManager.handleAction,
        category: mockCategoryManager.handleAction,
      })[resourceType];

    const RESOURCE_TYPES = ['prompt', 'gate', 'framework', 'category'] as const;

    test.each(
      RESOURCE_TYPES.flatMap((resourceType) =>
        (['list', 'inspect', 'history'] as const).map((action) => [resourceType, action] as const)
      )
    )('refuses location on %s %s and never dispatches', async (resourceType, action) => {
      const response = await router.handleAction(
        {
          resource_type: resourceType,
          action,
          ...(action === 'list' ? {} : { id: 'target' }),
          location: 'project',
        } as ResourceManagerInput,
        {}
      );

      expect(response.isError).toBe(true);
      const text = response.content[0]!.text;
      expect(text).toContain("'location'");
      expect(text).toContain(`'${action}'`);
      expect(text).toContain(
        resourceType === 'prompt'
          ? 'for prompt it is valid on create, update, delete, validate, copy, and on preview with preview_action'
          : `for ${resourceType} it is valid on create, update, delete.`
      );
      expect(handlerFor(resourceType)).not.toHaveBeenCalled();
    });

    // The location a prompt `validate` reports on is the one a create would write to, so the draft
    // the prepared call carries (the `>>create_prompt` builder's shape) reaches the handler whole.
    test('forwards location unchanged to the prompt handler on validate, with the whole draft', async () => {
      const draft = {
        resource_type: 'prompt',
        action: 'validate',
        id: 'target',
        name: 'Target',
        category: 'shelf',
        description: 'a draft',
        user_message_template: 'hello {{x}}',
        location: 'profile',
      } as ResourceManagerInput;

      const response = await router.handleAction(draft, {});

      expect(response.isError).toBe(false);
      expect(mockPromptResourceHandler.handleAction).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'validate', id: 'target', location: 'profile' }),
        {}
      );
    });

    // A gate `validate` runs example files: no draft, no destination. The contract declares
    // `location` on `prompt:validate` and not `gate:validate`, so the parameter-ownership refusal
    // (which reads the contract) answers it, naming the one type that does read it.
    test('refuses location on a gate validate, which runs examples and has no destination', async () => {
      const response = await router.handleAction(
        {
          resource_type: 'gate',
          action: 'validate',
          id: 'target',
          location: 'profile',
        } as ResourceManagerInput,
        {}
      );

      expect(response.isError).toBe(true);
      const text = response.content[0]!.text;
      expect(text).toContain('\'location\' is not read by resource_type:"gate" action:"validate"');
      expect(mockGateManager.handleAction).not.toHaveBeenCalled();
    });

    // The router's own message, for a gate: only what is valid for gates (no validate, no preview).
    test('the refusal text for a gate names only what is valid for gates', async () => {
      const response = await router.handleAction(
        { resource_type: 'gate', action: 'list', location: 'profile' } as ResourceManagerInput,
        {}
      );

      expect(response.isError).toBe(true);
      const text = response.content[0]!.text;
      expect(text).toContain('for gate it is valid on create, update, delete.');
      expect(text).not.toContain('validate');
      expect(text).not.toContain('preview_action');
      expect(mockGateManager.handleAction).not.toHaveBeenCalled();
    });

    // The scope table and the published contract are two views of one fact: a (type, action) pair
    // that may carry `location` is declared on its command, and no other command declares it. A
    // `common:` command declares it for every type the router lets run that action: `copy` runs
    // for the types in COPY_RESOURCE_TYPES and is refused as not available for the rest.
    test('LOCATION_ACTIONS_BY_TYPE is exactly the commands whose contract declares location', () => {
      const declared = resource_managerCommands
        .filter((command) => command.parameters?.includes('location'))
        .flatMap((command) => {
          const [scope, action] = command.id.split(':') as [string, string];
          if (scope !== 'common') return [command.id];
          return RESOURCE_TYPES.filter(
            (type) => action !== 'copy' || COPY_RESOURCE_TYPES.includes(type)
          ).map((type) => `${type}:${action}`);
        })
        .sort();
      const scoped = Object.entries(LOCATION_ACTIONS_BY_TYPE)
        .flatMap(([type, actions]) => actions.map((action) => `${type}:${action}`))
        .sort();
      expect(declared).toEqual(scoped);
    });

    test.each(
      (['framework', 'category'] as const).flatMap((resourceType) =>
        (['rollback', 'history', 'compare'] as const).map(
          (action) => [resourceType, action] as const
        )
      )
    )('refuses location on %s %s', async (resourceType, action) => {
      const response = await router.handleAction(
        {
          resource_type: resourceType,
          action,
          id: 'target',
          location: 'project',
          confirm: true,
          version: 1,
          from_version: 1,
          to_version: 2,
        } as ResourceManagerInput,
        {}
      );

      expect(response.isError).toBe(true);
      expect(response.content[0]!.text).toContain(
        `for ${resourceType} it is valid on create, update, delete.`
      );
      expect(handlerFor(resourceType)).not.toHaveBeenCalled();
    });

    test.each(
      RESOURCE_TYPES.flatMap((resourceType) =>
        (['create', 'update', 'delete'] as const).map((action) => [resourceType, action] as const)
      )
    )('forwards location unchanged to the %s handler on %s', async (resourceType, action) => {
      const location = '/home/someone/shared-resources';
      const response = await router.handleAction(
        {
          resource_type: resourceType,
          action,
          id: 'target',
          ...(action === 'delete' ? { confirm: true } : {}),
          location,
        } as ResourceManagerInput,
        {}
      );

      expect(response.isError).toBe(false);
      expect(handlerFor(resourceType)).toHaveBeenCalledWith(
        expect.objectContaining({ action, location }),
        {}
      );
    });

    test.each(
      RESOURCE_TYPES.flatMap((resourceType) =>
        (['rollback', 'delete'] as const).map(
          (previewAction) => [resourceType, previewAction] as const
        )
      )
    )('refuses location on %s preview of %s', async (resourceType, previewAction) => {
      const response = await router.handleAction(
        {
          resource_type: resourceType,
          action: 'preview',
          preview_action: previewAction,
          id: 'target',
          ...(previewAction === 'rollback' ? { version: 1 } : {}),
          location: 'profile',
        } as ResourceManagerInput,
        {}
      );

      expect(response.isError).toBe(true);
      const text = response.content[0]!.text;
      expect(text).toContain("'location'");
      expect(text).toContain(`preview with preview_action '${previewAction}'`);
      // A delete reads `location`, its preview does not yet: the refusal says so, not "acts on none".
      if (previewAction === 'delete') {
        expect(text).toContain("A preview of 'delete' does not read it yet.");
      }
      // Only a prompt previews an update; the others name no preview that reads `location`.
      if (resourceType === 'prompt') {
        expect(text).toContain("on preview with preview_action 'update'.");
      } else {
        expect(text).not.toContain("preview_action 'update'");
        expect(text).not.toContain("preview_action 'delete'.");
        expect(text).toContain(`for ${resourceType} it is valid on create, update, delete.`);
      }
      expect(handlerFor(resourceType)).not.toHaveBeenCalled();
    });

    // The control for the refusal above: a preview of an action that reads `location` carries it.
    // Only a prompt previews an update; the other types preview delete and rollback alone.
    test.each([['prompt', 'update']] as const)(
      'forwards location on %s preview of %s',
      async (resourceType, previewAction) => {
        const response = await router.handleAction(
          {
            resource_type: resourceType,
            action: 'preview',
            preview_action: previewAction,
            id: 'target',
            location: 'profile',
          } as ResourceManagerInput,
          {}
        );

        expect(response.isError).toBe(false);
        expect(handlerFor(resourceType)).toHaveBeenCalledWith(
          expect.objectContaining({ action: 'preview', location: 'profile' }),
          {}
        );
      }
    );
  });

  /**
   * `copy` places a copy of a prompt in the location `location` names, read from `from_location`
   * or the location serving it. `from_location` is read by prompt `copy` alone, so every other
   * action and type refuses it by name through the ownership table. Gate, framework and category
   * have no copy yet, and say so before dispatch.
   */
  describe('copy and from_location', () => {
    const RESOURCE_TYPES = ['prompt', 'gate', 'framework', 'category'] as const;
    const handlerFor = (
      resourceType: (typeof RESOURCE_TYPES)[number]
    ): (typeof mockGateManager)['handleAction'] =>
      ({
        prompt: mockPromptResourceHandler.handleAction,
        gate: mockGateManager.handleAction,
        framework: mockFrameworkManager.handleAction,
        category: mockCategoryManager.handleAction,
      })[resourceType];

    test('forwards location and from_location unchanged to the prompt handler on copy', async () => {
      const response = await router.handleAction(
        {
          resource_type: 'prompt',
          action: 'copy',
          id: 'target',
          location: 'profile',
          from_location: 'project',
        } as ResourceManagerInput,
        {}
      );

      expect(response.isError).toBe(false);
      expect(mockPromptResourceHandler.handleAction).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'copy',
          id: 'target',
          location: 'profile',
          from_location: 'project',
        }),
        {}
      );
    });

    test.each(
      RESOURCE_TYPES.flatMap((resourceType) =>
        (
          [
            'create',
            'update',
            'delete',
            'list',
            'inspect',
            'history',
            'rollback',
            'compare',
          ] as const
        ).map((action) => [resourceType, action] as const)
      )
    )('refuses from_location on %s %s and never dispatches', async (resourceType, action) => {
      const response = await router.handleAction(
        {
          resource_type: resourceType,
          action,
          ...(action === 'list' ? {} : { id: 'target' }),
          confirm: true,
          ...(action === 'rollback' ? { version: 1 } : {}),
          ...(action === 'compare' ? { from_version: 1, to_version: 2 } : {}),
          from_location: 'project',
        } as ResourceManagerInput,
        {}
      );

      expect(response.isError).toBe(true);
      const text = response.content[0]!.text;
      expect(text).toContain(
        resourceType === 'prompt'
          ? `'from_location' is not read by resource_type:"prompt" action:"${action}" — only by action:"copy"`
          : `'from_location' is not a parameter of resource_type:"${resourceType}" — it is read only by resource_type:"prompt"`
      );
      expect(handlerFor(resourceType)).not.toHaveBeenCalled();
    });

    test.each(['gate', 'framework', 'category'] as const)(
      'refuses copy on a %s as not available yet and never dispatches',
      async (resourceType) => {
        const response = await router.handleAction(
          {
            resource_type: resourceType,
            action: 'copy',
            id: 'target',
            location: 'profile',
          } as ResourceManagerInput,
          {}
        );

        expect(response.isError).toBe(true);
        expect(response.content[0]!.text).toBe(
          `❌ Action "copy" is not available for resource_type: "${resourceType}" yet.`
        );
        expect(handlerFor(resourceType)).not.toHaveBeenCalled();
      }
    );
  });

  describe('error handling', () => {
    test('catches and formats handler errors', async () => {
      mockPromptResourceHandler.handleAction.mockRejectedValueOnce(new Error('Handler error'));

      const args: ResourceManagerInput = {
        resource_type: 'prompt',
        action: 'list',
      };

      const result = await router.handleAction(args, {});

      expect(result.isError).toBe(true);
      expect((result.content[0] as { text: string }).text).toContain('Handler error');
    });

    test('handles non-Error exceptions', async () => {
      mockGateManager.handleAction.mockRejectedValueOnce('String error');

      const args: ResourceManagerInput = {
        resource_type: 'gate',
        action: 'list',
      };

      const result = await router.handleAction(args, {});

      expect(result.isError).toBe(true);
      expect((result.content[0] as { text: string }).text).toContain('String error');
    });
  });

  describe('context passthrough', () => {
    test('passes context to handlers', async () => {
      const context = { user: 'test-user', session: 'abc123' };
      const args: ResourceManagerInput = {
        resource_type: 'prompt',
        action: 'list',
      };

      await router.handleAction(args, context);

      expect(mockPromptResourceHandler.handleAction).toHaveBeenCalledWith(
        expect.any(Object),
        context
      );
    });
  });
});
