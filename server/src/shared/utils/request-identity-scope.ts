// @lifecycle canonical - Shared identity scope resolver for continuity semantics.
import type { ExactControlScope } from '../types/chain-session.js';

const DEFAULT_IDENTITY_SCOPE_ID = 'default';

/** Persisted v38 namespace for histories that require an explicit source_workspace read. */
export const LEGACY_WORKSPACE_PREFIX = 'legacy:';

export interface IdentityScopeInput {
  continuityScopeId?: unknown;
  workspaceId?: unknown;
  organizationId?: unknown;
}

function normalizeScopeValue(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const normalized = value.trim();
  return normalized.length > 0 ? normalized : undefined;
}

/**
 * Owner recorded on rows written while no authentication exists. The `tenant_id` column holds
 * it; nothing filters on it.
 */
export const DEFAULT_TENANT_ID = 'local';

/**
 * Resolve the tenant: the owner of a row ("who"), never the isolation key ("where").
 *
 * The `--organization-id` flag and authentication claims feed `organizationId`; with neither,
 * the tenant is `DEFAULT_TENANT_ID`. `'default'` is the "no scope" sentinel a raw
 * `RequestIdentity.organizationId` carries when unset, so it counts as absent here as it does in
 * `buildIdentityScope`: no identity can write tenant `'default'`. Rows are isolated by `resolveContinuityScopeId`, so two
 * tenants in one workspace share that workspace's state.
 */
export function resolveTenantId(input?: IdentityScopeInput): string {
  return meaningfulScopeValue(input?.organizationId) ?? DEFAULT_TENANT_ID;
}

/**
 * Resolve the canonical continuity scope key for state/session isolation ("where").
 *
 * Precedence:
 * 1) continuityScopeId (an already-resolved key; trusted rather than re-derived)
 * 2) workspaceId (shared continuity across clients in the same workspace)
 * 3) `fallback` ("default" unless the caller names another)
 *
 * `organizationId` takes no part: it names the owner and is read through `resolveTenantId`.
 * Every reader of a scope key resolves it here, because a producer that emits only
 * `continuityScopeId` would otherwise land in the literal `'default'` bucket under any reader
 * that skips it. `validate:scope-producers` fails the build on a hand-rolled producer.
 */
export function resolveContinuityScopeId(
  input?: IdentityScopeInput,
  fallback: string = DEFAULT_IDENTITY_SCOPE_ID
): string {
  return (
    normalizeScopeValue(input?.continuityScopeId) ??
    normalizeScopeValue(input?.workspaceId) ??
    fallback
  );
}

export { DEFAULT_IDENTITY_SCOPE_ID };

/**
 * Match the workspace in `chain_sessions`. The server checks the launch namespace internally,
 * but a single server can project runs for several request workspaces.
 */
export function projectHookScope(scope: ExactControlScope): ExactControlScope {
  return {
    organizationId: scope.organizationId,
    workspaceId: scope.continuityScopeId,
    continuityScopeId: scope.continuityScopeId,
  };
}

/**
 * Build the scope object a state store should be handed, from a resolved identity.
 *
 * THE canonical producer. Every site that turns an identity into `StateStoreOptions` calls
 * this rather than hand-rolling the object, because hand-rolling is what went wrong: four
 * sites each wrote their own version of
 *
 *   return scopeId !== 'default' ? { continuityScopeId: scopeId } : undefined;
 *
 * which emits ONE of the three keys. `sqlite-layer-remediation-2026-08-03` Tier 4.1 fixed that
 * expression at a single site and marked the row done; the other three kept it for four months
 * and were found by an unrelated probe. A site-by-site fix cannot generalize — a shared producer
 * can, and `validate:scope-producers` fails the build on anyone who reintroduces the shape.
 *
 * `'default'` is treated as absent for every field. It is the sentinel for "no scope", and
 * writing it into a column that is supposed to name a workspace trades a visible NULL for an
 * invisible placeholder that reads as a real workspace named "default".
 *
 * Returns undefined when nothing meaningful was resolved, so callers keep the "no scope"
 * signal they already branch on.
 */
export function buildIdentityScope(input?: IdentityScopeInput):
  | {
      continuityScopeId?: string;
      workspaceId?: string;
      organizationId?: string;
    }
  | undefined {
  const continuityScopeId = meaningfulScopeValue(input?.continuityScopeId);
  const workspaceId = meaningfulScopeValue(input?.workspaceId);
  const organizationId = meaningfulScopeValue(input?.organizationId);

  if (
    continuityScopeId === undefined &&
    workspaceId === undefined &&
    organizationId === undefined
  ) {
    return undefined;
  }

  return {
    ...(continuityScopeId !== undefined ? { continuityScopeId } : {}),
    ...(workspaceId !== undefined ? { workspaceId } : {}),
    ...(organizationId !== undefined ? { organizationId } : {}),
  };
}

/** A scope value that names something. `'default'` is the "no scope" sentinel, not a name. */
function meaningfulScopeValue(value: unknown): string | undefined {
  const normalized = normalizeScopeValue(value);
  return normalized === DEFAULT_IDENTITY_SCOPE_ID ? undefined : normalized;
}
