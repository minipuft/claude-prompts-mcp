// @lifecycle canonical - Removes the copy of a prompt that the location a delete call names holds.
/**
 * Prompt delete at a location: `resource_manager(resource_type:"prompt", action:"delete", id,
 * location)`. Thin over `shared/delete-at-location.ts`, which decides and removes the one entry
 * `FileOperations.locatePrompt` finds under the named root (the prompt's folder, or its one file).
 * This adds what is the prompt type's own: the reload an unnamed delete makes, and its warning that
 * names the chains a removal of the last serving copy breaks, which the refusal of an unconfirmed
 * call carries too: that reply is where the caller decides. A nested chain step's qualified id
 * (`chain/step`) removes that step's folder alone, as an unnamed delete does. The category folder the
 * entry sat in is left as it is, even when the entry was its last prompt: it may hold the
 * category's declaration, which is another resource.
 */

import { describePromptDependents, findPromptDependents } from './prompt-dependents.js';
import { promptDeleteSource } from './prompt-write-location.js';
import {
  deletionReply,
  planDeleteAtLocation,
  previewDeletion,
  runDeleteAtLocation,
  servedAfter,
  servedWithout,
  settleHistory,
} from '../../../shared/delete-at-location.js';
import { isPreviewRequest } from '../../../shared/preview-action.js';
import { validateRequiredFields } from '../utils/validation.js';

import type { ToolResponse } from '#shared/types/index.js';
import type { ForecastTense } from '#shared/utils/resource-write-location.js';
import type {
  DeletePlan,
  DeleteRequest,
  DeleteSource,
} from '../../../shared/delete-at-location.js';
import type { PromptResourceInput } from '../../core/types.js';
import type { PromptResourceContext } from '../core/context.js';

export class PromptDeleteAtLocationProcessor {
  constructor(private readonly context: PromptResourceContext) {}

  /** Delete the copy of prompt `args.id` held at `args.location`, and nothing else; a preview removes nothing. */
  async deletePrompt(args: PromptResourceInput & { location: string }): Promise<ToolResponse> {
    validateRequiredFields(args, ['id']);
    const id = String(args.id);
    const { dependencies, fileOperations } = this.context;
    const preview = isPreviewRequest(args);
    const source = (): DeleteSource => promptDeleteSource(dependencies, fileOperations);
    const request = { id, location: args.location, confirm: args.confirm, preview };
    const planned = planDeleteAtLocation(source(), request);
    if (!planned.ok) {
      const unconfirmed = !preview && args.confirm !== true;
      return unconfirmed
        ? this.withBrokenChains(planned.refusal, source(), request)
        : planned.refusal;
    }
    const { plan } = planned;
    const warning = this.brokenChains(source(), plan, preview ? 'would' : 'done');
    if (preview) return previewDeletion(source(), plan, warning);

    const removed = await runDeleteAtLocation(plan, 'Prompt');
    if (!removed.ok) return removed.refusal;
    const history = await settleHistory(this.context.versionHistoryService, source(), plan);
    if (!history.ok) {
      return { content: [{ type: 'text', text: `❌ ${history.failure}` }], isError: true };
    }

    if (args.full_restart === true) {
      setTimeout(() => void dependencies.onRestart(`Prompt deleted: ${id}`), 1000);
      return deletionReply(plan, servedAfter(source(), id), [
        ...warning,
        history.line,
        `🔄 Server restarting`,
      ]);
    }
    await dependencies.onRefresh();
    return deletionReply(plan, servedAfter(source(), id), [
      ...warning,
      history.line,
      `🔄 Prompt data reloaded`,
    ]);
  }

  /**
   * The refusal of an unconfirmed delete, followed by the warning its preview would print. The call
   * was refused before any location was read, so it is planned here as that preview is; one the
   * preview refuses too has nothing to warn of.
   */
  private withBrokenChains(
    refusal: ToolResponse,
    source: DeleteSource,
    request: DeleteRequest
  ): ToolResponse {
    const planned = planDeleteAtLocation(source, { ...request, preview: true });
    if (!planned.ok) return refusal;
    const said = refusal.content.map((block) => block.text);
    const text = [...said, ...this.brokenChains(source, planned.plan, 'would')].join('\n\n');
    return { ...refusal, content: [{ type: 'text', text }] };
  }

  /**
   * The warning naming the chains that run this prompt, when the planned removal leaves nothing to
   * serve it; no line otherwise, since another copy keeps them working. Read before the removal. A
   * copy the loader refused served nothing, so removing it breaks no chain that worked.
   */
  private brokenChains(source: DeleteSource, plan: DeletePlan, tense: ForecastTense): string[] {
    if (plan.servedBefore === null || servedWithout(source, plan) !== undefined) return [];
    const dependents = findPromptDependents(this.context.getData().convertedPrompts, plan.id);
    return dependents.length === 0 ? [] : [describePromptDependents(dependents, tense)];
  }
}
