/**
 * ACCOUNT SECRET STORE — the ONE seam through which a per-account cloud credential may be read from Vault.
 *
 * WHY (U1, 2026-07-26). The `idlezero-api` Vault policy allows `secret/data/orgs/+/accounts/+`; `+` matches ANY org
 * (verified against the running Vault). So Vault will happily serve org B's secret to a process acting for org A —
 * the policy is least-privilege for the api's aggregate workload, but it is **not a tenant boundary**. The boundary
 * has to be here.
 *
 * THE CHAIN THIS CLOSES. `MtAzureCredentialFactory` previously built the Vault path from `account.orgId`, i.e. from
 * the DOCUMENT. `OrgScopedRepo.assertOrgStamp` already warned that a misfiled doc "would resolve ANOTHER tenant's
 * secret" — but that tripwire only runs on `get`/`list` of `OrgScopedRepo` subclasses, so an update/delete by id or
 * a repo using `OrgStore.collection()` directly bypasses it (ORG-DATA-SINK-INVENTORY §2).
 *
 * THE RULE (codex): **the document stamp is EVIDENCE to check, never AUTHORITY to derive from.** So this store
 *   1. compares the doc's `orgId` against the caller's trusted scope and throws on mismatch — BEFORE any I/O, and
 *   2. builds the path from the TRUSTED SCOPE, never from the document.
 * Validating equality and then still deriving from `account.orgId` would leave the same confused-deputy bug in a
 * shape that merely looks checked.
 */
import { Injectable, Logger, Optional } from '@nestjs/common';
import type { TrustedOrgScope } from '../org/trusted-org-scope';
import { VaultClient, accountSecretPath } from './vault-client.service';
import { currentRequestId } from '../common/request-context';

/**
 * The account-id grammar. Real ids are `'a' + randomBytes(12).toString('hex')` (`accounts.repo.ts:98`); this
 * alphanumeric rule is a deliberate SUPERSET of that generator (codex impl-R2-3) — narrow enough to make traversal
 * impossible, wide enough not to reject a legitimate id or an older format. Validated here because the id is a PATH SEGMENT: an id like `../../orgb/accounts/victim`
 * (or its percent-encoded form) would normalise inside the Vault URL and redirect the read to another tenant, even
 * though the org stamp matched. Generator safety is NOT sufficient — the threat model this store exists for is a
 * corrupted migration/import/restore document (codex impl-R1-1).
 */
const SAFE_ACCOUNT_ID = /^[a-z0-9]+$/i;

/** Thrown when an account id is not a bare cuid — it must never reach a Vault path. */
export class UnsafeAccountIdError extends Error {
  constructor() {
    super('refusing to build an account secret path from an unsafe account id'); // no id echoed
    this.name = 'UnsafeAccountIdError';
  }
}

/**
 * Thrown when a document's org stamp disagrees with the scope the caller was executing under. Fail-closed.
 *
 * THE MESSAGE CARRIES NO IDENTIFIERS — deliberately (U3, 2026-07-26). The first version embedded both org ids "for
 * the operator", reasoning that `AllExceptionsFilter` collapses a non-HttpException to a generic 500 so it could
 * never reach a client. That is true today, and it is the wrong thing to rely on: the filter echoes an error marked
 * `expose === true` **that also carries a numeric `status`/`statusCode`** (codex U3-R1-4 — the earlier note said one
 * flag, which overstated it), and a probe confirmed that combination publishes the FOREIGN org id into the response
 * body. A message that is safe only because of flags elsewhere is a leak waiting for an edit.
 *
 * So the ids live in structured PROPERTIES and are written to the operator log at the throw site (§3.7
 * diagnosability is preserved — the operator still gets them, correlated by request id). The message itself is
 * safe to expose by construction, whatever any future flag says.
 */
export class OrgIsolationError extends Error {
  readonly scopeOrgId: string;
  readonly docOrgId: string;
  readonly accountId: string;

  constructor(scopeOrgId: string, docOrgId: string, accountId: string) {
    super('org-isolation invariant violated'); // no ids, no path, no secret
    this.name = 'OrgIsolationError';
    this.scopeOrgId = scopeOrgId;
    this.docOrgId = docOrgId;
    this.accountId = accountId;
    // NON-ENUMERABLE (codex U3-R1-5): nothing today serialises the error object, but ordinary enumerable props
    // would ride along in any future spread/JSON of it. Keep them reachable for an operator, invisible to a dump.
    for (const k of ['scopeOrgId', 'docOrgId', 'accountId']) Object.defineProperty(this, k, { enumerable: false });
  }
}

/** The minimum an account document must expose for a scoped secret read. */
export interface ScopedAccountRef {
  readonly _id: string;
  readonly orgId: string;
}

@Injectable()
export class AccountSecretStore {
  private readonly logger = new Logger(AccountSecretStore.name);

  // @Optional mirrors the factory: a direct-construction test may omit Vault, and callers then fall back to their
  // prior at-rest path. `configured` is the same signal the factory already branches on.
  constructor(@Optional() private readonly vault?: VaultClient) {}

  get configured(): boolean {
    return !!this.vault?.configured;
  }

  /**
   * Read ONE credential field for an account, under a trusted org scope.
   *
   * Order matters and is asserted by the §5.5 negatives: the mismatch check runs BEFORE any Vault call, so a
   * misfiled document produces ZERO requests — we never ask Vault for another org's path and rely on it to say no
   * (it would say yes; see the policy note above).
   */
  async readField(
    scope: TrustedOrgScope,
    account: ScopedAccountRef,
    field: 'clientSecret' | 'clientCertificatePem',
  ): Promise<string | undefined> {
    this.assertScope(scope, account);
    if (!this.vault?.configured) return undefined;
    // Path from the SCOPE, not the document (codex: the stamp is evidence, not authority).
    const data = await this.vault.read(accountSecretPath(scope.orgId, account._id));
    const v = data?.[field];
    return typeof v === 'string' && v.length > 0 ? v : undefined;
  }

  /**
   * Write an account's credential material. Used at create/rotate time, when no stored document exists yet — so
   * there is no stamp to check and the scope is the ONLY authority, which is exactly the invariant we want.
   */
  async writeFields(scope: TrustedOrgScope, accountId: string, data: Record<string, string | undefined>): Promise<void> {
    this.assertAccountId(accountId);
    if (!this.vault) throw new Error('vault not configured');
    await this.vault.write(accountSecretPath(scope.orgId, accountId), data);
  }

  /** Destroy all versions of an account's credential material (offboard / create-rollback). */
  async destroy(scope: TrustedOrgScope, accountId: string): Promise<void> {
    this.assertAccountId(accountId);
    if (!this.vault) throw new Error('vault not configured');
    await this.vault.destroy(accountSecretPath(scope.orgId, accountId));
  }

  /** The scope-derived path, for diagnostics ONLY (e.g. an orphan-credential operator log). Never for a read. */
  pathFor(scope: TrustedOrgScope, accountId: string): string {
    this.assertAccountId(accountId);
    return accountSecretPath(scope.orgId, accountId);
  }

  /** The evidence check. Exposed so non-secret callers can enforce the same invariant without a Vault round-trip. */
  assertScope(scope: TrustedOrgScope, account: ScopedAccountRef): void {
    if (account.orgId !== scope.orgId) {
      // The detail goes to the OPERATOR log here, where the request correlation id is in scope — not into the
      // error message, which any `expose` flag would publish to the caller (U3).
      // Include the correlation id so the operator gets ONE line carrying both the request and the identifiers —
      // the filter's own line has the request id but only the now-generic message (codex U3-R1-3).
      const rid = currentRequestId() ?? `scope:${scope.origin}`; // a worker iteration has no request id
      this.logger.error(
        `[${rid}] org-isolation invariant violated: account ${account._id} carries orgId ${account.orgId} but was read under scope ${scope.orgId}`,
      );
      throw new OrgIsolationError(scope.orgId, account.orgId, account._id);
    }
    this.assertAccountId(account._id);
  }

  /** Every path-building entry point runs this — the id is a path segment, not an opaque value. */
  assertAccountId(accountId: string): void {
    if (!accountId || !SAFE_ACCOUNT_ID.test(accountId)) throw new UnsafeAccountIdError();
  }
}
