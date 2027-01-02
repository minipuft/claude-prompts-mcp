// @lifecycle canonical - Derives the workspace scope for one serving unit from its request context.
/**
 * Resolving the workspace scope a serving unit is built for.
 *
 * Most state in this server is read per *call*, from the handler's `extra`.
 * The advertised tool surface cannot be: `prompt_engine` builds its schema
 * when the server instance is constructed, which under `createMcpHandler` is
 * once per HTTP request and under `serveStdio` is once per connection. So the
 * scope has to be derived from what the factory receives — `McpRequestContext`
 * — rather than from a call that has not been dispatched yet.
 *
 * Reading the surface unscoped is the bug this exists to prevent: a client
 * toggling the gate system writes to *its* workspace row, so a schema built
 * from the process-default row would never narrow for that client, and a
 * toggle of the default row would reshape the surface for everyone.
 *
 * The derivation is deliberately the same one the per-call path uses
 * (`resolveRequestStateScope`), fed the context
 * re-shaped into the handler's `http` form. Duplicating the claim and header
 * precedence here instead would let the surface and the state it describes
 * drift apart.
 */

import type { StateStoreOptions } from '#shared/types/index.js';

import {
  resolveRequestStateScope,
  type RequestIdentityResolverOptions,
} from '#shared/utils/request-identity-resolver.js';

/**
 * The subset of the SDK's `McpRequestContext` this needs.
 *
 * Declared structurally rather than imported so the resolver stays testable
 * without constructing an SDK context, and so an SDK shape change surfaces
 * here as a type error at the call site rather than silently widening.
 */
export interface ServingUnitContext {
  /**
   * Validated auth info; HTTP only — `serveStdio` never sets it.
   *
   * Typed without an index signature so the SDK's `AuthInfo` is assignable:
   * only the two fields the identity resolver reads are named here.
   */
  authInfo?: { extra?: Record<string, unknown> | undefined; sub?: string } | undefined;
  /** The originating HTTP request; HTTP only. Headers carry workspace ids too. */
  requestInfo?: { headers?: unknown } | undefined;
}

/** Translate the serving context to the same header and claim shape a tool receives. */
export function resolveServingUnitScope(
  ctx?: ServingUnitContext,
  policy?: RequestIdentityResolverOptions
): StateStoreOptions | undefined {
  return resolveRequestStateScope(
    { http: { req: ctx?.requestInfo, authInfo: ctx?.authInfo } },
    policy
  );
}
