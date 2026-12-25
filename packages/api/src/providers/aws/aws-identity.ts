/**
 * The AWS IdentityModel adapter (design §3.4 / §5) — implements the shared `IdentityModelV1` seam over STS
 * AssumeRole, SDK MOCKED behind the `StsPort` edge (every `.send()` is a fixture; zero live AWS — GATE-D). It mints
 * a SHORT-LIVED, customer-scoped credential carrying USABLE STS material (NOT a phantom marker — codex F2). The
 * vendor holds NO long-lived AWS key — only two NON-secret identifiers (`assumeRoleArn`, `externalId`).
 *
 * CONFUSED-DEPUTY DEFENSE (A1, design §5): the assume passes `acct.externalId` — the per-customer nonce the role's
 * trust policy enforces (`sts:ExternalId`). A missing ExternalId, or a role/STS denial, throws `auth_failed` with
 * ZERO downstream effect (no EC2 client is ever constructed from a failed mint). The minted secret material is
 * NEVER logged or returned by any API (§5.3) — it lives only inside the adapter while it builds SDK clients.
 *
 * CACHING (A6 DoS bound): a minted credential is cached per account until ~5 min before its expiry, so a burst of
 * wakes issues ONE AssumeRole per account per hour — not one per call (design §6 A6, Q7).
 */
import { Injectable, Optional } from '@nestjs/common';
import type { AccountRefV1, IdentityModelV1, ProviderCredentialV1 } from '../provider-seam';
import { classifyAwsError } from './aws-error';
import { sts, type AssumeRoleOutput, type StsPort } from './aws-sdk-ports';
import { BoundedKeyedCache } from '../../common/bounded-keyed-cache';
import { INSTALLED_NAMES } from '../../azure/ownership-names';

/** The session name follows the brand of the role being assumed; any role not of the newer brand keeps the first one. */
const sessionPrefix = (roleArn: string): string =>
  INSTALLED_NAMES[roleArn.split('/').pop()!.startsWith(INSTALLED_NAMES[2].awsSession) ? 2 : 1].awsSession;

/** A typed identity error carrying a SAFE category — never a raw STS message (which can echo ARNs/creds; §5.3). */
export class AwsIdentityError extends Error {
  constructor(
    readonly category: string,
    safeMessage: string,
  ) {
    super(safeMessage);
    this.name = 'AwsIdentityError';
  }
}

const DEFAULT_SESSION_SECONDS = 3600; // ≤1h (design §5 / Q7) — a short-lived, customer-revocable session
const REFRESH_SKEW_MS = 5 * 60 * 1000; // re-mint 5 min before expiry so an in-flight call never uses a dead cred

/** An IAM role ARN: `arn:aws:iam::<12-digit-account>:role/<path/name>`. The account segment binds the role's owner. */
const IAM_ROLE_ARN = /^arn:aws:iam::(\d{12}):role\/.+$/;

/** Extract the 12-digit account id embedded in an IAM role ARN, or null when the ARN is malformed. */
function accountOfRoleArn(arn: string): string | null {
  const m = IAM_ROLE_ARN.exec(arn);
  return m ? m[1] : null;
}

@Injectable()
export class AwsIdentityModel implements IdentityModelV1 {
  /**
   * Per-account credential cache (A6) — keyed by the assume-role ARN + ExternalId so two accounts never share.
   *
   * BOUNDED since 2026-07-27 (U6-MEM-1). It was a plain Map: a credential's own expiry decided whether a HIT was
   * reusable, but no key was ever removed, so the map grew with every account ever minted for. The stored expiry is
   * the credential's expiry MINUS the refresh skew, so a `get()` hit means "still usable for a while", exactly as
   * the old inline check did.
   */
  private readonly cache = new BoundedKeyedCache<Extract<ProviderCredentialV1, { provider: 'aws' }>>({
    maxKeys: 1_000,
    now: () => this.now(),
  });

  /**
   * @param stsClient the injected, MOCKED STS client. In tests a fake returning a fixture; at GATE-D a real
   *        `STSClient` (the vendor's OWN privileged identity, the only party that may assume the customer role).
   * @param now injectable clock for deterministic cache/expiry (Optional default — @Optional per the DI rule).
   */
  constructor(
    @Optional()
    private readonly stsClient: StsPort = {
      send: () => {
        throw new AwsIdentityError('not_wired', 'AWS STS client not wired (mocked seam — inject stsClient; live = GATE-D)');
      },
    },
    @Optional() private readonly now: () => number = () => Date.now(),
  ) {}

  async credentialFor(acct: AccountRefV1): Promise<ProviderCredentialV1> {
    if (acct.provider !== 'aws') {
      throw new AwsIdentityError('wrong_provider', 'AwsIdentityModel can only mint for an AWS account');
    }
    // A1 confused-deputy: the ExternalId is MANDATORY — without it the trust policy cannot bind this customer.
    if (!acct.assumeRoleArn || !acct.externalId) {
      throw new AwsIdentityError('auth_failed', 'AWS account missing assume-role ARN or ExternalId');
    }
    // A1/A4 defense in depth: the role ARN's embedded account MUST equal the (12-digit) account this credential is
    // labeled for. A mislabeled/misrouted record (role of account B under acct.accountScopeId=A), a non-IAM-role
    // ARN, OR a blank/non-12-digit accountScopeId is refused BEFORE any STS call — we never mint for a different (or
    // unscopeable) account than the seam thinks it is acting on (zero call). The match is REQUIRED, never skipped.
    const roleAccount = accountOfRoleArn(acct.assumeRoleArn);
    if (!roleAccount || !/^\d{12}$/.test(acct.accountScopeId) || roleAccount !== acct.accountScopeId) {
      throw new AwsIdentityError('auth_failed', 'AWS assume-role ARN account does not match the account scope');
    }
    const cacheKey = `${acct.assumeRoleArn}|${acct.externalId}`;
    const cached = this.cache.get(cacheKey);
    if (cached) return cached; // reuse the live cred (A6 — one AssumeRole per account per ~hour)

    let out: AssumeRoleOutput;
    try {
      out = await this.stsClient.send(
        sts.assumeRole({
          RoleArn: acct.assumeRoleArn,
          ExternalId: acct.externalId, // the per-customer nonce the role's trust policy enforces (A1)
          RoleSessionName: `${sessionPrefix(acct.assumeRoleArn)}${acct.accountScopeId}`.slice(0, 64),
          DurationSeconds: DEFAULT_SESSION_SECONDS,
        }),
      );
    } catch (err) {
      // a not-wired (mocked seam) error is already typed — surface it as-is, don't mask it as an STS denial.
      if (err instanceof AwsIdentityError) throw err;
      // any STS denial (wrong/absent ExternalId, role not assumable, expired vendor identity) → a SAFE category; NO
      // EC2/CE client is ever built from a failed mint (zero downstream effect — A1). The message is sanitized
      // (never the raw STS text, which can echo ARNs/creds — §5.3).
      throw new AwsIdentityError(classifyAwsError(err), 'AWS AssumeRole failed');
    }

    const c = out?.Credentials;
    if (!c?.AccessKeyId || !c.SecretAccessKey || !c.SessionToken) {
      throw new AwsIdentityError('auth_failed', 'AWS AssumeRole returned no usable credentials');
    }
    const expiresAtIso =
      c.Expiration instanceof Date
        ? c.Expiration.toISOString()
        : typeof c.Expiration === 'string'
          ? c.Expiration
          : new Date(this.now() + DEFAULT_SESSION_SECONDS * 1000).toISOString();
    const cred: Extract<ProviderCredentialV1, { provider: 'aws' }> = {
      provider: 'aws',
      accessKeyId: c.AccessKeyId,
      secretAccessKey: c.SecretAccessKey, // NEVER logged or returned by any API (§5.3)
      sessionToken: c.SessionToken,
      expiresAt: expiresAtIso,
    };
    const parsed = Date.parse(expiresAtIso);
    const expiresAtMs = Number.isFinite(parsed) ? parsed : this.now() + DEFAULT_SESSION_SECONDS * 1000;
    // Store the SKEW-ADJUSTED expiry so a cache hit already means "usable for at least the skew" — the same rule the
    // old inline `expiresAtMs - REFRESH_SKEW_MS > now` check applied, moved into the entry.
    this.cache.set(cacheKey, cred, expiresAtMs - REFRESH_SKEW_MS);
    return cred;
  }

  /** Cheap session health probe (BLOCKER, seam-rewire-DESIGN §2.2) — "try to mint, catch", folded behind the seam.
   *  NEVER throws and NEVER returns the credential; on failure a SANITIZED reason only (no raw STS text — §5.3). A
   *  cache hit means the prior AssumeRole is still live → ok without a fresh STS call (A6 DoS bound preserved). */
  async checkSession(acct: AccountRefV1): Promise<{ ok: boolean; reason?: string }> {
    try {
      await this.credentialFor(acct);
      return { ok: true };
    } catch (err) {
      const reason = err instanceof AwsIdentityError ? err.message : 'AWS session check failed';
      return { ok: false, reason };
    }
  }
}
