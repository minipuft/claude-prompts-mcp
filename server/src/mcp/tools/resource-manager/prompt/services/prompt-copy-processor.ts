// @lifecycle canonical - Places a copy of a prompt in the location a `copy` call names.
/**
 * Prompt copy: `resource_manager(resource_type:"prompt", action:"copy", id, location, from_location?)`.
 *
 * Thin over `shared/copy-resource.ts`, which decides the source, the destination and every
 * refusal, and copies the prompt's whole entry in one transaction. This processor adds what is
 * the prompt type's own: its location source and entry lookup, the version row recorded as that
 * transaction's `commit`, the reload and its receipt, and the reply, which leads with the same
 * forecast sentence an `update` that copies leads with and ends with the `saved:` line.
 */

import {
  PromptMutationReceiptService,
  normalizeReloadShape,
} from './prompt-mutation-receipt-service.js';
import { loadPromptCopyAt, promptLocationSource } from './prompt-write-location.js';
import {
  copyRowDescription,
  describeCopy,
  planResourceCopy,
  previewCopy,
  runResourceCopy,
  type CopyPlan,
  type CopySource,
  type CopyWriteResult,
} from '../../../shared/copy-resource.js';
import { isPreviewRequest } from '../../../shared/preview-action.js';
import { withSavedLine } from '../../../shared/saved-line.js';
import { validateRequiredFields } from '../utils/validation.js';

import type { ConvertedPrompt } from '#engine/execution/types.js';
import type { ToolResponse } from '#shared/types/index.js';
import type {
  PromptMutationReceipt,
  PromptMutationVerification,
} from './prompt-mutation-receipt-service.js';
import type { PromptResourceInput } from '../../core/types.js';
import type { PromptResourceContext } from '../core/context.js';

import { canonicalPromptSnapshot, describeVersionRecord } from '#modules/versioning/index.js';

type VersionRecord = { version?: number; recorded: boolean };

type CopyWrite =
  | { ok: true; result: CopyWriteResult; version: VersionRecord | undefined }
  | { ok: false; refusal: ToolResponse };

function refusal(text: string): ToolResponse {
  return { content: [{ type: 'text', text }], isError: true };
}

/** The opening line: the outcome `isError` carries, as `mutationHeadline` words a create or update. */
function copyHeadline(
  name: string,
  id: string,
  verification: Pick<PromptMutationVerification, 'verified' | 'error'>
): string {
  if (verification.verified) return `✅ **Prompt Copied**: ${name} (${id})\n\n`;
  return (
    `❌ **Prompt Copied, but post-write verification FAILED**: ${name} (${id})\n` +
    `${verification.error ?? 'No reason reported.'}\n\n`
  );
}

/** The write receipt block, as a create or update reply prints it. */
function formatReceipt(receipt: PromptMutationReceipt): string {
  const files =
    receipt.affected_files.length > 0
      ? receipt.affected_files.map((file) => `\n- ${file}`).join('')
      : '\n- (none reported)';
  return (
    `\n📍 **Write Receipt**\n` +
    `- Resource root: \`${receipt.resource_root}\`\n` +
    `- Refresh: \`${receipt.refresh_status}\`\n` +
    `- Current version: \`${receipt.current_version}\`\n` +
    `- Affected files:${files}\n`
  );
}

export class PromptCopyProcessor {
  private readonly receiptService: PromptMutationReceiptService;

  constructor(private readonly context: PromptResourceContext) {
    this.receiptService = new PromptMutationReceiptService(context);
  }

  async copyPrompt(args: PromptResourceInput): Promise<ToolResponse> {
    validateRequiredFields(args, ['id']);
    const id = String(args.id);
    if (id.includes('/')) {
      return refusal(
        `Prompt "${id}" was not copied: it is a step of the chain "${id.split('/')[0]}", and a ` +
          `step is copied with its chain. Nothing was written.`
      );
    }
    const preview = isPreviewRequest(args);
    const source = this.copySource();
    const planned = planResourceCopy(source, {
      id,
      location: args.location,
      fromLocation: args.from_location,
      preview,
    });
    if (!planned.ok) return planned.refusal;
    const { plan } = planned;

    const copied = await loadPromptCopyAt(plan.sourceRoot, id, this.context.dependencies.logger);
    if (copied === undefined) {
      return refusal(
        `Prompt "${id}" was not copied: its copy at ${plan.sourceRoot} does not load. Nothing was written.`
      );
    }
    if (preview) return previewCopy(source, plan);
    const written = await this.write(plan, copied, args.skip_version === true);
    if (!written.ok) return written.refusal;
    return this.reply(plan, copied, written);
  }

  /** The prompt type's location source, with where its entry for an id sits under a root. */
  private copySource(): CopySource {
    const { fileOperations } = this.context;
    return {
      ...promptLocationSource(this.context.dependencies, fileOperations),
      resourceType: 'prompt',
      label: 'Prompt',
      locate: (root, id) => fileOperations.locatePrompt(root, id),
    };
  }

  /**
   * The copy, with its version row as the transaction's `commit`: a failed copy records nothing,
   * and a failed record removes the copy.
   */
  private async write(
    plan: CopyPlan,
    copied: ConvertedPrompt,
    skipVersion: boolean
  ): Promise<CopyWrite> {
    const snapshot = normalizeReloadShape(canonicalPromptSnapshot(plan.id, copied));
    let version: VersionRecord | undefined;
    let versionFailure: string | undefined;
    const commitOptions =
      this.context.versionHistoryService.isAutoVersionEnabled() && !skipVersion
        ? {
            commit: async (): Promise<void> => {
              try {
                const saved = await this.context.versionHistoryService.saveVersion(
                  'prompt',
                  plan.id,
                  snapshot,
                  { description: copyRowDescription(plan), diff_summary: '' }
                );
                version = { version: saved.version, recorded: saved.recorded };
              } catch (error) {
                versionFailure = error instanceof Error ? error.message : String(error);
                throw error;
              }
            },
          }
        : {};

    try {
      const result = await runResourceCopy(plan, commitOptions);
      return { ok: true, result, version };
    } catch (error) {
      if (versionFailure === undefined) throw error;
      this.context.dependencies.logger.error(
        `Aborting copy of prompt ${plan.id}: ${versionFailure}`
      );
      return {
        ok: false,
        refusal: refusal(
          `❌ **Prompt copy aborted**: the version snapshot could not be saved.\n\n` +
            `${versionFailure}\n\n` +
            `💡 Nothing was written for '${plan.id}'. Retry, or pass \`skip_version: true\` to ` +
            `copy without recording a version.`
        ),
      };
    }
  }

  /** Reload, verify the copy, and answer: forecast first, then headline and receipt, `saved:` last. */
  private async reply(
    plan: CopyPlan,
    copied: ConvertedPrompt,
    written: Extract<CopyWrite, { ok: true }>
  ): Promise<ToolResponse> {
    const { writtenFiles, savedPath } = written.result;
    const verification = await this.receiptService.complete({
      action: 'create',
      id: plan.id,
      expectedPrompt: copied as unknown as Record<string, unknown>,
      operation: { message: '', affectedFiles: writtenFiles },
      fullRestart: false,
      refresh: () => this.context.dependencies.onRefresh(),
      reason: `Prompt copied: ${plan.id}`,
      root: plan.destination.root,
      outranked: plan.forecast.outrankedBy !== null,
    });

    let body = `Copied ${writtenFiles.length} file(s) from ${plan.sourceEntry} to ${plan.destinationEntry}.\n\n`;
    if (written.version !== undefined) body += `${describeVersionRecord(written.version)}\n`;
    body += formatReceipt(verification.receipt);

    const response: ToolResponse = {
      content: [
        {
          type: 'text',
          text: `${describeCopy(plan)}\n\n${copyHeadline(copied.name, plan.id, verification)}${body}`,
        },
      ],
      structuredContent: {
        action: 'copy',
        from: plan.sourceRoot,
        to: plan.destination.root,
        receipt: verification.receipt,
        mutated: true,
      },
      isError: !verification.verified,
    };
    return withSavedLine(response, savedPath, writtenFiles);
  }
}
