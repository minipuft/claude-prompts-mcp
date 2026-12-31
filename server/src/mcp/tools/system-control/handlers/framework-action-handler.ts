// @lifecycle canonical - Handler for framework management operations.

import { ActionHandler } from '../core/action-handler-base.js';
import { describeTogglePersistence } from '../core/response-utils.js';

import type { ToolResponse } from '#shared/types/index.js';

import { getDefaultRuntimeLoader } from '#engine/frameworks/definitions/index.js';
import { DEFAULT_FRAMEWORK_ID } from '#shared/utils/constants.js';

export class FrameworkActionHandler extends ActionHandler {
  async execute(args: any): Promise<ToolResponse> {
    const operation = args.operation || 'default';

    switch (operation) {
      case 'switch':
        return await this.switchFramework({
          framework: args.framework,
          reason: args.reason,
        });
      case 'list':
        return await this.listFrameworks({
          show_details: args.show_details,
        });
      // `persist` is forwarded here, as the gate handler already did. It was dropped on the way
      // in until P4.114, so `operation:"enable", persist:true` answered with a plain success and
      // wrote nothing to config.json — the flag was declared, accepted, and read by nobody.
      case 'enable':
        return await this.enableFrameworkSystem({
          reason: args.reason,
          persist: (args as { persist?: boolean }).persist,
        });
      case 'disable':
        return await this.disableFrameworkSystem({
          reason: args.reason,
          persist: (args as { persist?: boolean }).persist,
        });
      case 'inspect':
        return await this.inspectFramework({ framework: args.framework });
      case 'list_frameworks':
        return await this.listFrameworksAction({
          show_details: args.show_details,
        });
      default:
        throw new Error(
          `Unknown framework operation: ${operation}. Valid operations: switch, list, enable, disable, inspect, list_frameworks`
        );
    }
  }

  private async switchFramework(args: {
    framework?: string;
    reason?: string;
  }): Promise<ToolResponse> {
    if (!this.frameworkManager) {
      throw new Error('Framework manager not initialized');
    }

    if (!args.framework) {
      throw new Error('Framework parameter is required for switch operation');
    }

    // Scope the write to the caller's workspace. Without it every project's switch
    // landed on one shared row, so switching here changed the framework everywhere.
    const result = await this.frameworkManager.switchFramework(
      args.framework,
      args.reason || `User requested switch to ${args.framework}`,
      this.requestScope
    );

    if (!result.success) {
      throw new Error(result.error || 'Framework switch failed');
    }
    await this.refreshToolSurface();

    const framework = result.framework!;
    let response = `🔄 **Framework Switch Successful**\n\n`;
    response += `**Current**: ${framework.name} (${framework.id})\n`;
    response += `**Description**: ${framework.description}\n`;
    response += `**Type**: ${framework.type}\n\n`;
    response += `**Guidelines**: ${framework.executionGuidelines.join(' • ')}\n\n`;
    response += `✅ All future prompt executions will now use the ${framework.id} framework.`;

    return this.createMinimalSystemResponse(response, 'switch_framework');
  }

  private async listFrameworks(args: { show_details?: boolean }): Promise<ToolResponse> {
    if (!this.frameworkManager) {
      throw new Error('Framework manager not initialized');
    }

    const frameworks = this.frameworkManager.listFrameworks();
    const currentState = this.frameworkStateStore?.getCurrentState(this.requestScope);
    const activeFramework = currentState?.activeFramework || DEFAULT_FRAMEWORK_ID;

    const runtimeLoader = getDefaultRuntimeLoader();
    const frameworkIds = runtimeLoader.discoverFrameworks();

    let response = `📋 **Available Frameworks**\n\n`;
    if (currentState?.selectionNotice !== undefined) {
      response += `${currentState.selectionNotice}\n\n`;
    }

    frameworks.forEach((framework: any) => {
      const isActive = framework.id.toUpperCase() === activeFramework.toUpperCase();
      const status = isActive ? '🟢 ACTIVE' : '⚪ Available';
      const frameworkDef = runtimeLoader.loadFramework(framework.id.toLowerCase());

      response += `**${framework.name}** ${status}\n`;

      if (args.show_details) {
        response += `   📝 ${framework.description}\n`;
        response += `   🎯 Type: ${framework.type}\n`;

        if (frameworkDef) {
          if (frameworkDef.frameworkGates?.length) {
            response += `   🚧 Framework Gates: ${frameworkDef.frameworkGates.length}\n`;
          }
          if (frameworkDef.phases?.processingSteps?.length) {
            response += `   📊 Processing Steps: ${frameworkDef.phases.processingSteps.length}\n`;
          }
          if (frameworkDef.phases?.qualityIndicators) {
            const indicatorCount = Object.keys(frameworkDef.phases.qualityIndicators).length;
            response += `   ✅ Quality Indicators: ${indicatorCount} categories\n`;
          }
        }

        if (framework.executionGuidelines && framework.executionGuidelines.length > 0) {
          response += `   📋 Guidelines: ${framework.executionGuidelines
            .slice(0, 2)
            .join(' • ')}\n`;
        }
        response += `\n`;
      }
    });

    if (!args.show_details) {
      response += `\n💡 Use 'show_details: true' for more information about each framework.\n`;
    }

    if (frameworkIds.length > 0) {
      response += `\n📦 Data-driven frameworks: ${frameworkIds.length} available`;
      response += `\n🔍 Use \`operation:"list_frameworks"\` for framework-specific details`;
    }

    response += `\n🔄 Switch frameworks using: action="framework", operation="switch", framework="<name>"`;

    return this.createMinimalSystemResponse(response, 'list_frameworks');
  }

  private async inspectFramework(args: { framework?: string }): Promise<ToolResponse> {
    const frameworkId = args.framework?.toLowerCase();
    const runtimeLoader = getDefaultRuntimeLoader();

    if (!frameworkId) {
      const available = runtimeLoader.discoverFrameworks();
      return this.createMinimalSystemResponse(
        `📋 **Available Frameworks**\n\n` +
          `Use \`operation:"inspect" framework:"<id>"\` to inspect a specific framework.\n\n` +
          `Available: ${available.join(', ')}`,
        'inspect_framework'
      );
    }

    const definition = runtimeLoader.loadFramework(frameworkId);

    if (!definition) {
      const available = runtimeLoader.discoverFrameworks();
      return this.createMinimalSystemResponse(
        `❌ **Framework Not Found**: \`${frameworkId}\`\n\n` +
          `Available frameworks: ${available.join(', ')}`,
        'inspect_framework'
      );
    }

    let response = `🔍 **Framework: ${definition.name}**\n\n`;
    response += `**ID**: ${definition.id}\n`;
    response += `**Version**: ${definition.version || '1.0.0'}\n`;
    response += `**Type**: ${definition.type}\n`;
    response += `**Status**: ${definition.enabled !== false ? '✅ Enabled' : '❌ Disabled'}\n\n`;

    if (definition.systemPromptGuidance) {
      response += `**System Guidance**:\n${definition.systemPromptGuidance.slice(0, 500)}${
        definition.systemPromptGuidance.length > 500 ? '...' : ''
      }\n\n`;
    }

    if (definition.gates?.include?.length) {
      response += `**Included Gates**: ${definition.gates.include.join(', ')}\n`;
    }
    if (definition.frameworkGates?.length) {
      response += `**Framework Gates** (${definition.frameworkGates.length}):\n`;
      definition.frameworkGates.slice(0, 3).forEach((gate: any) => {
        response += `  • ${gate.name} (${gate.priority || 'medium'})\n`;
      });
      if (definition.frameworkGates.length > 3) {
        response += `  ... and ${definition.frameworkGates.length - 3} more\n`;
      }
      response += '\n';
    }

    if (definition.frameworkElements?.requiredSections?.length) {
      response += `**Required Sections**: ${definition.frameworkElements.requiredSections.join(
        ', '
      )}\n\n`;
    }

    if (definition.phases) {
      const processingSteps = definition.phases.processingSteps?.length || 0;
      const executionSteps = definition.phases.executionSteps?.length || 0;
      response += `**Processing Steps**: ${processingSteps}\n`;
      response += `**Execution Steps**: ${executionSteps}\n`;

      if (definition.phases.qualityIndicators) {
        const indicatorCount = Object.keys(definition.phases.qualityIndicators).length;
        response += `**Quality Indicators**: ${indicatorCount} categories\n`;
      }
      response += '\n';
    }

    if (definition.toolDescriptions) {
      response += `**Tool Description Overrides**: ${Object.keys(definition.toolDescriptions).join(
        ', '
      )}\n\n`;
    }

    response += `💡 Use \`action:"framework" operation:"switch" framework:"${definition.id}"\` to activate this framework.`;

    return this.createMinimalSystemResponse(response, 'inspect_framework');
  }

  private async listFrameworksAction(args: { show_details?: boolean }): Promise<ToolResponse> {
    const runtimeLoader = getDefaultRuntimeLoader();
    const frameworkIds = runtimeLoader.discoverFrameworks();

    if (frameworkIds.length === 0) {
      return this.createMinimalSystemResponse(
        `📋 **No Frameworks Found**\n\n` +
          `Ensure YAML files exist in \`resources/frameworks/<id>/framework.yaml\`.`,
        'list_frameworks'
      );
    }

    let response = `📋 **Available Frameworks** (${frameworkIds.length})\n\n`;

    for (const id of frameworkIds) {
      const definition = runtimeLoader.loadFramework(id);
      if (!definition) continue;

      const status = definition.enabled !== false ? '✅' : '⚪';
      response += `${status} **${definition.name}** (\`${definition.id}\`)\n`;

      if (args.show_details) {
        response += `   Type: ${definition.type}\n`;
        if (definition.frameworkGates?.length) {
          response += `   Gates: ${definition.frameworkGates.length} framework-specific\n`;
        }
        if (definition.phases?.processingSteps?.length) {
          response += `   Processing Steps: ${definition.phases.processingSteps.length}\n`;
        }
        response += '\n';
      }
    }

    if (!args.show_details) {
      response += `\n💡 Use \`show_details:true\` for more information.`;
    }

    response += `\n🔍 Use \`operation:"inspect" framework:"<id>"\` for full details.`;

    return this.createMinimalSystemResponse(response, 'list_frameworks');
  }

  /**
   * Re-advertise the tool surface after the active framework or the framework system moved.
   *
   * Every tool's description, and some parameter descriptions, carry the active framework's
   * guidance. Over STDIO one server instance serves the whole connection, so without this the
   * next `tools/list` still shows the previous framework's text until the client reconnects.
   * The refresh is best-effort by construction (it logs and never throws), so a switch that took
   * effect is never reported as failed because the surface could not be redrawn.
   */
  private async refreshToolSurface(): Promise<void> {
    await this.context.onToolSurfaceChanged?.();
  }

  private async enableFrameworkSystem(args: {
    reason?: string;
    persist?: boolean;
  }): Promise<ToolResponse> {
    if (!this.frameworkStateStore) {
      throw new Error('Framework state manager not initialized');
    }

    const currentState = this.frameworkStateStore.getCurrentState(this.requestScope);
    if (currentState.frameworkSystemEnabled) {
      return this.createMinimalSystemResponse(
        `ℹ️ Framework system is already enabled.\n\n${describeTogglePersistence({
          persist: args.persist,
          note: args.persist === true ? await this.context.persistFrameworkConfig(true) : undefined,
          setting: '`frameworks.enabled` and its companion toggles',
          changed: false,
        })}`,
        'enable_framework_system'
      );
    }

    // Not caught here: a toggle that failed to save must not be answered with the
    // success message below. `system_control` catches at the tool boundary and
    // returns the error to the caller.
    // Scoped to the caller's workspace, matching the guard read above. Unscoped, the toggle
    // landed on the launch workspace's row: the caller's own scope stayed disabled and an
    // unrelated project's flipped.
    await this.frameworkStateStore.enableFrameworkSystem(
      args.reason || 'User requested to enable framework system',
      this.requestScope
    );
    await this.refreshToolSurface();
    // Read again: with the system on, a refused selection is answered by its stand-in.
    const { activeFramework } = this.frameworkStateStore.getCurrentState(this.requestScope);

    const persistence = describeTogglePersistence({
      persist: args.persist,
      note: args.persist === true ? await this.context.persistFrameworkConfig(true) : undefined,
      setting: '`frameworks.enabled` and its companion toggles',
    });

    const response =
      `✅ **Framework System Enabled**\n\n` +
      `**Reason**: ${args.reason || 'User requested to enable framework system'}\n` +
      `**Status**: Framework system is now active\n` +
      `**Active Framework**: ${activeFramework}\n\n` +
      `🎯 All prompt executions will now use framework-guided processing.` +
      `\n\n${persistence}`;

    return this.createMinimalSystemResponse(response, 'enable_framework_system');
  }

  private async disableFrameworkSystem(args: {
    reason?: string;
    persist?: boolean;
  }): Promise<ToolResponse> {
    if (!this.frameworkStateStore) {
      throw new Error('Framework state manager not initialized');
    }

    const currentState = this.frameworkStateStore.getCurrentState(this.requestScope);
    if (!currentState.frameworkSystemEnabled) {
      return this.createMinimalSystemResponse(
        `ℹ️ Framework system is already disabled.\n\n${describeTogglePersistence({
          persist: args.persist,
          note:
            args.persist === true ? await this.context.persistFrameworkConfig(false) : undefined,
          setting: '`frameworks.enabled` and its companion toggles',
          changed: false,
        })}`,
        'disable_framework_system'
      );
    }

    // Not caught here, for the reason the enable path above gives.
    // Scoped for the reason the enable path above gives.
    await this.frameworkStateStore.disableFrameworkSystem(
      args.reason || 'User requested to disable framework system',
      this.requestScope
    );
    await this.refreshToolSurface();

    const persistence = describeTogglePersistence({
      persist: args.persist,
      note: args.persist === true ? await this.context.persistFrameworkConfig(false) : undefined,
      setting: '`frameworks.enabled` and its companion toggles',
    });

    const response =
      `⚠️ **Framework System Disabled**\n\n` +
      `**Reason**: ${args.reason || 'User requested to disable framework system'}\n` +
      `**Status**: Framework system is now inactive\n` +
      `**Previous Framework**: ${currentState.activeFramework}\n\n` +
      `📝 Prompt executions will now use basic processing without framework guidance.` +
      `\n\n${persistence}`;

    return this.createMinimalSystemResponse(response, 'disable_framework_system');
  }
}
