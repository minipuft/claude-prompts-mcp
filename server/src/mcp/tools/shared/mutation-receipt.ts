// @lifecycle canonical - The addressable receipt a resource write answers with, and how a reply prints it.
/**
 * Mutation receipt: where a write landed, which files it wrote, whether what it wrote was loaded
 * afterwards, and the version the history is at. A prompt create or update carries one, and a copy
 * of any resource type does, so the four copies answer in one shape.
 */

import type { ConfigManager } from '#shared/types/index.js';

export interface MutationReceipt {
  resource_type: 'prompt' | 'gate' | 'framework' | 'category';
  action: 'create' | 'update' | 'copy';
  id: string;
  config_path: string;
  server_root: string;
  /**
   * The type folder the write landed in — `affected_files` are all beneath it.
   *
   * With a workspace overlaying the bundled tree, "where resources come from" and "where a write
   * goes" stopped being one place, so the receipt has to say which. It is the root the call
   * resolved and handed the writer, which is what keeps the two from drifting; a test binds the
   * receipt's value to the actual file paths rather than trusting that they agree.
   */
  resource_root: string;
  affected_files: string[];
  refresh_status: 'loaded' | 'verification_failed' | 'restart_pending';
  loaded_after_refresh: boolean | null;
  current_version: number;
}

/** The receipt's two server fields, read off the config the process runs with. */
export function receiptServerFields(
  config: Pick<ConfigManager, 'getConfigPath' | 'getServerRoot'>
): Pick<MutationReceipt, 'config_path' | 'server_root'> {
  return { config_path: config.getConfigPath(), server_root: config.getServerRoot() };
}

/** The write receipt block, as every reply that carries a receipt prints it. */
export function formatMutationReceipt(receipt: MutationReceipt): string {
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
