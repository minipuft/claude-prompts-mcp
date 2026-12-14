// @lifecycle canonical - Removes the copy of a prompt that the location a delete call names holds.
/**
 * Prompt delete at a location: `resource_manager(resource_type:"prompt", action:"delete", id,
 * location)`. Thin over `shared/delete-at-location.ts`, which decides and removes the one entry
 * `FileOperations.locatePrompt` finds under the named root (the prompt's folder, or its one file).
 * This adds what is the prompt type's own: the reload an unnamed delete makes. A nested chain
 * step's qualified id (`chain/step`) removes that step's folder alone, as an unnamed delete does.
 * The category folder the entry sat in is left as it is, even when the entry was its last prompt:
 * it may hold the category's declaration, which is another resource.
 */

import { promptDeleteSource } from './prompt-write-location.js';
import {
  deletionReply,
  planDeleteAtLocation,
  previewDeletion,
  runDeleteAtLocation,
  servedAfter,
  settleHistory,
} from '../../../shared/delete-at-location.js';
import { isPreviewRequest } from '../../../shared/preview-action.js';
import { validateRequiredFields } from '../utils/validation.js';

import type { ToolResponse } from '#shared/types/index.js';
import type { DeleteSource } from '../../../shared/delete-at-location.js';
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
    const planned = planDeleteAtLocation(source(), {
      id,
      location: args.location,
      confirm: args.confirm,
      preview,
    });
    if (!planned.ok) return planned.refusal;
    const { plan } = planned;
    if (preview) return previewDeletion(source(), plan);

    const removed = await runDeleteAtLocation(plan, 'Prompt');
    if (!removed.ok) return removed.refusal;
    const history = await settleHistory(this.context.versionHistoryService, source(), plan);
    if (!history.ok) {
      return { content: [{ type: 'text', text: `❌ ${history.failure}` }], isError: true };
    }

    if (args.full_restart === true) {
      setTimeout(() => void dependencies.onRestart(`Prompt deleted: ${id}`), 1000);
      return deletionReply(plan, servedAfter(source(), id), [history.line, `🔄 Server restarting`]);
    }
    await dependencies.onRefresh();
    return deletionReply(plan, servedAfter(source(), id), [
      history.line,
      `🔄 Prompt data reloaded`,
    ]);
  }
}
