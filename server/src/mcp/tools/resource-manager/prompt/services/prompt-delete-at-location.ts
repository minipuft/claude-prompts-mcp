// @lifecycle canonical - Removes the one copy of a prompt a delete call acts on.
/**
 * Prompt delete: `resource_manager(resource_type:"prompt", action:"delete", id, location?)`. Thin
 * over `shared/delete-at-location.ts`, which decides and removes the one entry
 * `FileOperations.locatePrompt` finds under the root (the prompt's folder, or its one file): the
 * named location's, or the default write folder's when the call names none. This adds what is the
 * prompt type's own: the reload, the reply's wording for a call that names no location, and the
 * warning that names the chains a removal of the last serving copy breaks, of the prompt or of a step
 * inside its folder, which the refusal of an unconfirmed call carries too: that reply is where the
 * caller decides. A nested chain step's
 * qualified id (`chain/step`) removes that step's folder alone. The category folder the entry sat in
 * goes with it when nothing at all is left in it, and the reply says so; one that still holds
 * anything stays, the category's declaration included, which is another resource.
 *
 * `confirm` is asked for here, not by the router, because this refusal can say which chains break.
 * A deleted prompt has no undo: its version history goes with its last copy, and rollback finds no
 * prompt to restore.
 */

import * as path from 'node:path';

import { describePromptDependents, findPromptDependents } from './prompt-dependents.js';
import { promptDeleteSource } from './prompt-write-location.js';
import {
  deletionReply,
  emptiedFolder,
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
  UnnamedDeleteWording,
} from '../../../shared/delete-at-location.js';
import type { PromptResourceInput } from '../../core/types.js';
import type { PromptResourceContext } from '../core/context.js';

export class PromptDeleteAtLocationProcessor {
  constructor(private readonly context: PromptResourceContext) {}

  /** Delete the one copy of prompt `args.id` the call acts on, and nothing else; a preview removes nothing. */
  async deletePrompt(args: PromptResourceInput): Promise<ToolResponse> {
    validateRequiredFields(args, ['id']);
    const id = String(args.id);
    const { dependencies, fileOperations } = this.context;
    const preview = isPreviewRequest(args);
    const source = (): DeleteSource => promptDeleteSource(dependencies, fileOperations);
    const request: DeleteRequest = {
      id,
      location: args.location,
      confirm: args.confirm,
      preview,
      unnamed: this.unnamedWording(id),
    };
    const planned = planDeleteAtLocation(source(), request);
    if (!planned.ok) {
      const unconfirmed = !preview && args.confirm !== true;
      return unconfirmed
        ? this.withBrokenChains(planned.refusal, source(), request)
        : planned.refusal;
    }
    const { plan } = planned;
    const warning = this.brokenChains(source(), plan, preview ? 'would' : 'done');
    const folder = emptiedFolder(plan);
    if (preview) {
      const folderLine =
        folder === undefined
          ? []
          : [`🗂️ Would also remove its category folder, left empty: ${folder}`];
      return previewDeletion(source(), plan, [...warning, ...folderLine]);
    }

    const removed = await runDeleteAtLocation(plan, 'Prompt', folder);
    if (!removed.ok) return removed.refusal;
    const history = await settleHistory(this.context.versionHistoryService, source(), plan);
    if (!history.ok) {
      return { content: [{ type: 'text', text: `❌ ${history.failure}` }], isError: true };
    }

    const said = [...warning, history.line];
    if (removed.folderRemoved) said.push(`🗂️ Removed the empty category folder: ${folder}`);
    if (args.full_restart === true) {
      setTimeout(() => void dependencies.onRestart(`Prompt deleted: ${id}`), 1000);
      return deletionReply(plan, servedAfter(source(), id), [...said, `🔄 Server restarting`]);
    }
    await dependencies.onRefresh();
    return deletionReply(plan, servedAfter(source(), id), [...said, `🔄 Prompt data reloaded`]);
  }

  /** The reply's wording for a delete that names no location; the name is read while the prompt is loaded. */
  private unnamedWording(id: string): UnnamedDeleteWording {
    const loaded = this.context.getData().promptsData.find((prompt) => prompt.id === id);
    return {
      deleted: `🗑️ **Deleting Prompt**: ${loaded?.name ?? id} (${id})`,
      failed: `❌ Failed to delete prompt '${id}'`,
      notFound: () => `❌ Prompt not found: ${id}. Nothing was removed.`,
      title: loaded === undefined ? '' : ` (${loaded.name})`,
      unconfirmed:
        `⚠️ Deletion requires confirmation.\n\n` +
        `To delete prompt '${id}', set confirm: true.\n` +
        `This cannot be undone — rollback cannot restore a deleted prompt.`,
    };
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

  /** The warning naming the prompts whose chain steps run what the planned removal takes away. */
  private brokenChains(source: DeleteSource, plan: DeletePlan, tense: ForecastTense): string[] {
    const { convertedPrompts } = this.context.getData();
    const dependents = findPromptDependents(convertedPrompts, this.unserved(source, plan));
    return dependents.length === 0 ? [] : [describePromptDependents(dependents, plan.id, tense)];
  }

  /**
   * The ids the planned removal leaves nothing to serve: the prompt's own, and those of the steps
   * whose files lie inside the removed folder. An id another location holds is not among them, since
   * that copy keeps its callers working. Read before the removal. A copy the loader refused served
   * nothing, so removing it breaks no chain that worked.
   */
  private unserved(source: DeleteSource, plan: DeletePlan): string[] {
    const inside = this.context
      .getData()
      .convertedPrompts.map((prompt) => prompt.id)
      .filter((id) => id.startsWith(`${plan.id}/`))
      .filter((id) => source.locate(plan.root, id)?.startsWith(plan.entry + path.sep) === true);
    const served = plan.servedBefore === null ? inside : [plan.id, ...inside];
    return served.filter((id) => servedWithout(source, { id, root: plan.root }) === undefined);
  }
}
