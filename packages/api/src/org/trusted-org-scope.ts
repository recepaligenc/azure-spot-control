/**
 * TRUSTED ORG SCOPE — the nominal proof that an org id was resolved by the SERVER, not supplied by a request or
 * read off a document.
 *
 * WHY (U1, 2026-07-26): the api's Vault policy `idlezero-api` grants `secret/data/orgs/+/accounts/+`, and `+` matches
 * ANY org. Verified against the running Vault, not just the repo. So Vault is least-privilege for the api's
 * aggregate workload but is **NOT a tenant-isolation control** — one api token may read every org's account
 * secret. Cross-company isolation at that layer is enforced entirely by the application choosing the right org id.
 * This type makes "which org id" an explicit, auditable act instead of an ordinary string parameter.
 *
 * HONEST LIMIT (codex): a TypeScript brand is **accident prevention, not a security boundary** — `as unknown as`
 * defeats it. Its job is to make ordinary unsafe plumbing fail to compile and force a visible, reviewable cast.
 * The RUNTIME equality check at the secret boundary (`AccountSecretStore`) is the control; this is reinforcement.
 * An architecture test asserts no production code outside this module asserts into the brand.
 *
 * Mirrors the pattern already used for `DelegatedUserCredential` (`auth/obo/delegated-credential.ts`): an
 * un-exported unique symbol with a small set of sanctioned producers.
 */
declare const TRUSTED_ORG_SCOPE: unique symbol;

/** An org id proven to come from a server-resolved context. Not constructible outside this module's producers. */
export interface TrustedOrgScope {
  readonly [TRUSTED_ORG_SCOPE]: 'trusted-org-scope';
  readonly orgId: string;
  /** Where the scope came from — carried for audit/diagnostics (§3.7), never for authorization decisions. */
  readonly origin: 'request-context' | 'worker-iteration';
}

/** The org-id grammar, identical to the one `OrgStore` enforces before a value may enter a collection namespace. */
const SAFE_ORG_ID = /^[a-z0-9]+$/i;

function make(orgId: string, origin: TrustedOrgScope['origin']): TrustedOrgScope {
  if (!orgId || !SAFE_ORG_ID.test(orgId)) {
    // Out-of-grammar ids (path separators, encoded separators, empties) never become a scope — so they can never
    // reach a Vault path or a collection namespace through this route.
    throw new Error('refusing to build a trusted org scope from an unsafe org id');
  }
  return { orgId, origin } as unknown as TrustedOrgScope;
}

/**
 * SANCTIONED PRODUCER 1 — a request that already passed the org-context guard (membership + role re-resolved
 * every request). `ctx.orgId` is server-resolved; nothing from the request body reaches it.
 */
export function trustedScopeFromContext(ctx: {
  orgId: string;
  // Requiring more than `orgId` stops the specific mistake `trustedScopeFromContext({ orgId: doc.orgId })` from
  // type-checking. HONEST LIMIT (codex impl-R2-2): these are three structurally forgeable strings, so
  // `{ ...ctx, orgId: doc.orgId }` still compiles and the runtime equality check would then accept a
  // document-derived scope. What this buys is compile-time friction plus correct provenance at the real call sites —
  // NOT a guarantee. The control is that only these producers exist and the architecture test polices casts.
  userId: string;
  role: string;
}): TrustedOrgScope {
  // Origin is a DIAGNOSTIC label, never an authorization input. It is derived from the context's own system-user
  // convention rather than sniffed loosely: both `system` (MtActivator) and `system:<job>` (the reconcile worker and
  // the cost finalizer) are system identities, and an earlier version that matched only the colon form silently
  // mislabelled activator-driven mints as request-context (codex impl-R2-1). A system caller that wants the label to
  // be unambiguous should use `trustedScopeForWorkerIteration` explicitly.
  const systemUser = ctx.userId === 'system' || ctx.userId.startsWith('system:');
  return make(ctx.orgId, systemUser ? 'worker-iteration' : 'request-context');
}

/**
 * SANCTIONED PRODUCER 2 — the 24/7 worker's per-iteration org. The worker has no user, but it DOES have a
 * server-resolved org per iteration (it reconciles org by org from the org registry). That is a trusted execution
 * scope, not a user context — hence the distinct origin so the two can never be confused in an audit trail.
 */
export function trustedScopeForWorkerIteration(orgId: string): TrustedOrgScope {
  return make(orgId, 'worker-iteration');
}
