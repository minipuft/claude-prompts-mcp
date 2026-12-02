// @lifecycle canonical - Where one prompt create or update writes, and what its reply and version row say about that.
/**
 * Prompt write location: the prompt manager's glue between a call's `location` and
 * `mcp/tools/shared/call-location.ts`.
 *
 * Only {@link promptLocationSource} and {@link resolvePromptWriteLocation} know they are about
 * prompts: they name the type's location list, its default write folder and the probe for "does
 * this folder hold this id". Everything else here takes a {@link WriteLocationSource}, so a gate,
 * framework or category processor copies this file by swapping those two functions.
 *
 * Used once per create or update, before anything is written:
 *   1. {@link resolveWriteLocation} — the folder the write lands in, or the refusal that is the
 *      whole reply (a location the call may not name, or a write that names no location and would
 *      copy a resource served from another one);
 *   2. {@link leadWithForecast} — the reply's first line, when the call named a location or the
 *      write copies, is outranked, or creates its folder; any other reply is left as it was;
 *   3. {@link versionRowDescription} — the version row's description, naming a location the call
 *      named.
 */

import {
  describeUnnamedFork,
  resolveCallLocation,
  type CallLocation,
  type CallLocationInput,
} from '../../../shared/call-location.js';

import type { ConfigManager, ToolResponse } from '#shared/types/index.js';
import type { PromptResourceContext } from '../core/context.js';
import type { FileOperations } from '../operations/file-operations.js';

import { createRowDescription, updateRowDescription } from '#modules/versioning/index.js';
import { describeForecast } from '#shared/utils/resource-write-location.js';

/** Where one call writes: its root, the location kind, whether the call named it, the forecast. */
export type ResolvedWriteLocation = Extract<CallLocation, { ok: true }>;

/** The type-specific half of a call's location: its listing, default folder and holds probe. */
export type WriteLocationSource = Pick<CallLocationInput, 'listing' | 'defaultRoot' | 'holds'>;

export type WriteLocationOutcome =
  { ok: true; location: ResolvedWriteLocation } | { ok: false; refusal: ToolResponse };

/** The prompt type's location list, default write folder and holds probe. */
export function promptLocationSource(
  configManager: ConfigManager,
  fileOperations: Pick<FileOperations, 'holdsPrompt'>
): WriteLocationSource {
  return {
    listing: configManager.getResourceLocations('prompts'),
    defaultRoot: configManager.getResolvedPromptsDirectory(),
    holds: (root, id) => fileOperations.holdsPrompt(root, id),
  };
}

/** {@link resolveWriteLocation} for a prompt id, reading the source off the prompt context. */
export function resolvePromptWriteLocation(
  context: Pick<PromptResourceContext, 'dependencies' | 'fileOperations'>,
  id: string,
  requested: string | undefined
): WriteLocationOutcome {
  const source = promptLocationSource(context.dependencies.configManager, context.fileOperations);
  return resolveWriteLocation(source, id, requested);
}

function refusalResponse(text: string): ToolResponse {
  return { content: [{ type: 'text', text }], isError: true };
}

/**
 * The folder this call writes to, or the reply that refuses it with nothing written: the refusal
 * `chooseWriteLocation` gives a location the call may not name, or `describeUnnamedFork`'s for a
 * write that names no location and would copy `id` from the location that serves it.
 */
export function resolveWriteLocation(
  source: WriteLocationSource,
  id: string,
  requested: string | undefined
): WriteLocationOutcome {
  const location = resolveCallLocation({ ...source, id, requested });
  if (!location.ok) {
    return { ok: false, refusal: refusalResponse(location.refusal) };
  }
  const unnamedFork = describeUnnamedFork(location, id);
  if (unnamedFork !== null) {
    return { ok: false, refusal: refusalResponse(unnamedFork) };
  }
  return { ok: true, location };
}

/**
 * The forecast sentence a reply leads with, or null when there is nothing to say: the call named no
 * location and the write edits in place or plainly creates, in a folder that already exists.
 */
export function forecastLine(location: ResolvedWriteLocation, id: string): string | null {
  const { forecast } = location;
  const notable =
    location.named ||
    forecast.forksFrom !== null ||
    forecast.outrankedBy !== null ||
    forecast.createsLocation;
  return notable ? describeForecast(forecast, id) : null;
}

/** `response` with {@link forecastLine} as its first line, or unchanged when that is null. */
export function leadWithForecast(
  response: ToolResponse,
  location: ResolvedWriteLocation,
  id: string
): ToolResponse {
  const line = forecastLine(location, id);
  if (line === null) return response;
  const [first, ...rest] = response.content;
  const lead = first === undefined ? line : `${line}\n\n${first.text}`;
  return { ...response, content: [{ type: 'text', text: lead }, ...rest] };
}

/** The `resource_manager` version row description for a create or update, naming a named location. */
export function versionRowDescription(
  action: 'create' | 'update',
  location: ResolvedWriteLocation
): string {
  const description =
    action === 'create'
      ? createRowDescription('resource_manager')
      : updateRowDescription('resource_manager');
  return location.named
    ? `${description} (location: ${location.kind}, ${location.root})`
    : description;
}
