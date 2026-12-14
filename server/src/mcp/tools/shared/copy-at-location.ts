// @lifecycle canonical - Places a copy of a gate, framework or category in the location a `copy` call names.
/**
 * Copy at location: the runner the gate, framework and category copies share. `copy-resource.ts`
 * decides the source, the destination and every refusal, and copies the entry in one transaction;
 * this adds the half that is the same for those three types: the id check, the version row
 * recorded as that transaction's `commit` (so a failed record removes the copy), the type's
 * registry follow-up once the files are in place, and the reply.
 *
 * The reply leads with the forecast sentence a prompt copy leads with (which location now serves
 * the id), says how many files went where, adds the version line, the type's registry line (naming
 * the copy that serves, read from the location list AFTER the copy) and the write receipt, and ends
 * with the `saved:` line. A gate copy writes one change-log row.
 */

import {
  copyRowDescription,
  describeCopy,
  logCopy,
  planResourceCopy,
  previewCopy,
  runResourceCopy,
  type CopyPlan,
  type CopyRequest,
  type CopySource,
  type CopyWriteResult,
} from './copy-resource.js';
import { servedAfter } from './delete-at-location.js';
import {
  formatMutationReceipt,
  receiptServerFields,
  type MutationReceipt,
} from './mutation-receipt.js';
import { withSavedLine } from './saved-line.js';

import type { VersionHistoryService } from '#modules/versioning/index.js';
import type { ConfigManager, Logger, ToolResponse } from '#shared/types/index.js';
import type { ResourceLocationView } from '#shared/utils/resource-write-location.js';

import { describeCopyRecord } from '#modules/versioning/index.js';

/**
 * Bring the type's registry in line with the disk after a copy, given the copy that serves now
 * (read from the location list after the copy): whether that copy loaded, and the reply's line.
 */
type FollowRegistry = (after: ResourceLocationView | undefined) => Promise<RegistryOutcome>;

/** What a type's registry did about the copy that serves now, and the reply's line saying so. */
export interface RegistryOutcome {
  loaded: boolean;
  line: string;
}

/** What a type adds to a copy. */
export interface TypeCopyHooks {
  followRegistry: FollowRegistry;
  /** The version snapshot of the copy at `sourceRoot`, or undefined when it does not load there. */
  snapshotAt: (sourceRoot: string) => Promise<Record<string, unknown> | undefined>;
  /** The type's own reason not to copy from the chosen source location; null to go on. */
  refuseSource?: (sourceRoot: string) => string | null;
}

/** The version history a copy records its row in, and whether the call asked for none. */
export interface CopyVersioning {
  service: VersionHistoryService;
  skipVersion: boolean;
}

/** The parts of a type manager's context a copy reads. */
export interface CopyContext {
  logger: Logger;
  configManager: ConfigManager;
}

type VersionRecord = { version?: number; recorded: boolean };

type CopyWrite =
  | { ok: true; result: CopyWriteResult; version: VersionRecord | undefined }
  | { ok: false; refusal: ToolResponse };

function refusal(text: string): ToolResponse {
  return { content: [{ type: 'text', text }], isError: true };
}

/** Why `id` cannot name one entry folder, or null when it can. */
function idRefusal(label: string, id: string): string | null {
  if (!/[\\/]/.test(id) && id !== '.' && id !== '..') return null;
  return (
    `${label} "${id}" was not copied: an id names one folder, so it cannot be "." or ".." or ` +
    `contain "/" or "\\". Nothing was written.`
  );
}

/**
 * The copy, with its version row as the transaction's `commit`: a failed copy records nothing,
 * and a failed record removes the copy. A failure part-way is answered as an error, rolled back.
 */
async function write(
  source: CopySource,
  plan: CopyPlan,
  snapshot: Record<string, unknown>,
  versioning: CopyVersioning
): Promise<CopyWrite> {
  let version: VersionRecord | undefined;
  let versionFailure: string | undefined;
  const commitOptions =
    versioning.service.isAutoVersionEnabled() && !versioning.skipVersion
      ? {
          commit: async (): Promise<void> => {
            try {
              const saved = await versioning.service.saveVersion(
                source.resourceType,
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
    return { ok: true, result: await runResourceCopy(plan, commitOptions), version };
  } catch (error) {
    if (versionFailure === undefined) {
      return { ok: false, refusal: refusal(`❌ ${(error as Error).message}`) };
    }
    return {
      ok: false,
      refusal: refusal(
        `❌ **${source.label} copy aborted**: the version snapshot could not be saved.\n\n` +
          `${versionFailure}\n\n` +
          `💡 Nothing was written for '${plan.id}'. Retry, or pass \`skip_version: true\` to ` +
          `copy without recording a version.`
      ),
    };
  }
}

/** The copy's receipt: the same fields a prompt copy's receipt has. */
async function copyReceipt(
  ctx: CopyContext,
  source: CopySource,
  plan: CopyPlan,
  writtenFiles: string[],
  loaded: boolean,
  history: VersionHistoryService
): Promise<MutationReceipt> {
  return {
    resource_type: source.resourceType,
    action: 'copy',
    id: plan.id,
    ...receiptServerFields(ctx.configManager),
    resource_root: plan.destination.root,
    affected_files: writtenFiles,
    refresh_status: loaded ? 'loaded' : 'verification_failed',
    loaded_after_refresh: loaded,
    current_version:
      (await history.loadHistory(source.resourceType, plan.id))?.current_version ?? 0,
  };
}

/**
 * Copy the entry `request` names, follow the registry, and answer. Every refusal writes nothing; a
 * failure part-way through the copy or its version row is rolled back and answered as an error.
 * A preview gives every refusal the copy gives, then answers here, before the write.
 */
export async function copyAtLocation(
  ctx: CopyContext,
  source: CopySource,
  request: CopyRequest,
  hooks: TypeCopyHooks,
  versioning: CopyVersioning
): Promise<ToolResponse> {
  const { id } = request;
  const badId = idRefusal(source.label, id);
  if (badId !== null) return refusal(badId);
  const planned = planResourceCopy(source, request);
  if (!planned.ok) return planned.refusal;
  const { plan } = planned;
  const badSource = hooks.refuseSource?.(plan.sourceRoot) ?? null;
  if (badSource !== null) return refusal(badSource);

  const snapshot = await hooks.snapshotAt(plan.sourceRoot);
  if (snapshot === undefined) {
    return refusal(
      `${source.label} "${id}" was not copied: its copy at ${plan.sourceRoot} does not load. ` +
        `Nothing was written.`
    );
  }
  if (request.preview) return previewCopy(source, plan);
  const written = await write(source, plan, snapshot, versioning);
  if (!written.ok) return written.refusal;
  const { writtenFiles, savedPath } = written.result;

  logCopy(ctx.logger, source, plan);

  const after = servedAfter(source, id);
  const registry = await hooks.followRegistry(after);
  const receipt = await copyReceipt(
    ctx,
    source,
    plan,
    writtenFiles,
    registry.loaded,
    versioning.service
  );
  const text = [
    describeCopy(plan),
    `✅ **${source.label} Copied**: ${id}`,
    `Copied ${writtenFiles.length} file(s) from ${plan.sourceEntry} to ${plan.destinationEntry}.`,
    ...(written.version !== undefined ? [describeCopyRecord(written.version)] : []),
    `${registry.line}\n${formatMutationReceipt(receipt)}`,
  ].join('\n\n');
  const response: ToolResponse = {
    content: [{ type: 'text', text }],
    structuredContent: {
      action: 'copy',
      from: plan.sourceRoot,
      to: plan.destination.root,
      served_from: after?.path ?? null,
      receipt,
      mutated: true,
    },
    isError: false,
  };
  return withSavedLine(response, savedPath, writtenFiles);
}
