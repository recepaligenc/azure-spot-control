/**
 * M7 owned-data repositories (design §2) — TWO GLOBAL-registry collections. The onboarding flow is PRE-account
 * (it cannot yet live in `o_<orgId>_*`), so these sit in the global registry alongside `orgs`/`users`/
 * `activator_keys` (MULTI-TENANT §4). They hold NO cloud-tenant data — only onboarding routing + NON-SECRET binds.
 *
 *  - `onboarding_binds` → the per-customer in-flight onboarding record. `orgId` is the SOLE authority for which org
 *                          a completed install registers into (the install-hijack / confused-deputy defense, A3).
 *                          `externalId` has a UNIQUE index (A1 — never derived, never logged). TTL via `expiresAt`.
 *  - `iac_artifacts`    → the published, SIGNED, immutable IaC bundles + the golden role JSON. A change = a new
 *                          monotonic `version` (design §4.4). Only the current, non-superseded version is served.
 *
 * The interfaces are the narrow seams the service depends on (unit-testable with fakes); the Mongo impls are thin
 * infrastructure (the GATE-C e2e exercises them on the test DB). M7 WRITES the per-org `accounts` doc ONLY through
 * the org's published repo seam (MongoAccountsRepo) — never a raw per-org handle (§2.2).
 */
import { Injectable } from '@nestjs/common';
import type { Collection, Document } from 'mongodb';
import type {
  BindState, IacForm, OnboardingProvider, OnboardingTier,
} from '../../../../contracts/src/m7-onboarding';

/**
 * The narrow GLOBAL-registry seam (codex MINOR): both M7 GLOBAL stores (`onboarding_binds`, `iac_artifacts`) reach
 * their collections through `registryCollection()`, which REFUSES any `o_*` tenant namespace — honoring the same
 * structural invariant the `activator_keys` / `agent_keys` registries use, rather than the raw `tenantDbForOrgStore()`
 * Db. The onboarding flow is PRE-account (it cannot live in `o_<orgId>_*`), so these are correctly global; routing
 * them through the refusal seam keeps the "registry path may not touch a tenant namespace" invariant uniform.
 */
export interface RegistryDbProvider {
  registryCollection<T extends Document = Document>(name: string): Collection<T>;
}

// DI tokens for the narrow seams (TS interfaces have no runtime identity) — bound to the Mongo impls in the module.
export const ONBOARDING_BINDS = Symbol('ONBOARDING_BINDS');
export const IAC_ARTIFACTS = Symbol('IAC_ARTIFACTS');

// ── Global: the in-flight onboarding bind ───────────────────────────────────────────────────────────────────────
export interface OnboardingBindDoc {
  _id: string; // = bindId (opaque, unguessable)
  orgId: string; // the ONLY org this install may register into (§5 A3) — the sole registration authority
  provider: OnboardingProvider;
  requestedTier: OnboardingTier;
  externalId?: string; // AWS — the per-customer confused-deputy nonce (≥128-bit CSPRNG, never derived/logged, A1)
  wifStsAudience?: string; // GCP — the STS exchange target (the provider resource name)
  wifOidcAudience?: string; // GCP — the tenant-specific OIDC `aud` (DISTINCT from the STS audience, A2)
  entraConsentStateNonce?: string; // Azure — the OAuth `state` anti-CSRF nonce (single-use, A4)
  expectedAzureTenantId?: string; // Azure — the tenant the bind is pinned to (the A4 callback tenant check)
  expectedAccountScopeId?: string; // the cloud account the customer CLAIMS (subscriptionId | aws acct | gcp project)
  state: BindState;
  createdBy: string; // org-admin userId
  expiresAt: Date; // TTL — a stale bind can never complete (A3)
  createdAt: Date;
  // set on completion — the registered account (idempotency: a duplicate complete returns the same account)
  registeredAccountId?: string | null;
  // the in-flight completion mutex (A3 single-use): a CONCURRENT second complete loses the atomic claim. Stale
  // after COMPLETION_CLAIM_TTL_MS so a crashed completion self-releases (a later re-complete can re-claim). NOT the
  // bind `state` — re-completing a `needs-attention` bind (design §6 re-apply) must still be allowed.
  completionClaimAt?: Date | null;
}

/** A completion claim older than this is considered stale (a crashed completer) and may be re-claimed. */
export const COMPLETION_CLAIM_TTL_MS = 2 * 60 * 1000;

export interface OnboardingBindsRegistry {
  insert(doc: OnboardingBindDoc): Promise<OnboardingBindDoc>;
  /** Resolve a bind by id (or null). The caller asserts orgId match — a cross-org bind is treated as not-found. */
  findById(bindId: string): Promise<OnboardingBindDoc | null>;
  /** Azure: resolve the bind a consent callback's single-use state nonce belongs to (or null). */
  findByStateNonce(stateNonce: string): Promise<OnboardingBindDoc | null>;
  /** Advance the bind's state (the FSM transition is validated by the pure machine BEFORE this is called). */
  setState(bindId: string, state: BindState, patch?: Partial<OnboardingBindDoc>): Promise<OnboardingBindDoc | null>;
  /**
   * Atomically CLAIM a bind for completion via a compare-and-set MUTEX on `completionClaimAt`, guarded by `orgId` +
   * the un-expired TTL + a completable state (`pending|installed|needs-attention`) + no LIVE claim already held.
   * Returns the claimed doc, or null if a CONCURRENT complete already holds a fresh claim / it expired / it is
   * terminal (single-use, A3 — a double-complete or hijack-replay can never both register). A crashed completer's
   * claim self-releases after `COMPLETION_CLAIM_TTL_MS`. The pure FSM still validates the legal transition.
   */
  claimForCompletion(bindId: string, orgId: string, nowMs: number): Promise<OnboardingBindDoc | null>;
  listByOrg(orgId: string): Promise<OnboardingBindDoc[]>;
}

// ── Global: the published, signed, immutable IaC artifact ───────────────────────────────────────────────────────
export interface IacArtifactDoc {
  _id: string; // = artifactId
  provider: OnboardingProvider;
  tier: OnboardingTier;
  form: IacForm;
  version: number; // monotonic — a change is a NEW version (immutable once published, design §4.4)
  templateRef: string; // the signed bundle storage pointer
  templateContent: string; // the IaC text (authored, inert — applying it is the customer's GATE-D)
  rolePolicyJson: unknown; // the golden-pinned least-priv role document (the reviewer artifact)
  signatureKid: string; // the signing key id (A11)
  signature: string; // hex HMAC over the digest (A11)
  digest: string; // sha-256 of templateContent (A11)
  publishedAt: Date;
  supersededAt?: Date | null;
}

export interface IacArtifactsRegistry {
  insert(doc: IacArtifactDoc): Promise<IacArtifactDoc>;
  /** The CURRENT (non-superseded, highest-version) artifact for (provider, tier, form), or null. */
  current(provider: OnboardingProvider, tier: OnboardingTier, form: IacForm): Promise<IacArtifactDoc | null>;
  findByRef(templateRef: string): Promise<IacArtifactDoc | null>;
}

// ── Mongo implementations (thin infra; the seams above are what the service + unit tests depend on) ──────────────

@Injectable()
export class MongoOnboardingBindsRegistry implements OnboardingBindsRegistry {
  constructor(private readonly mongo: RegistryDbProvider) {}
  private coll(): Collection<OnboardingBindDoc> {
    // GLOBAL registry → through the `o_*`-refusing registry seam (codex MINOR), never the raw tenant Db.
    return this.mongo.registryCollection<OnboardingBindDoc>('onboarding_binds');
  }
  async insert(doc: OnboardingBindDoc): Promise<OnboardingBindDoc> {
    await this.coll().insertOne(doc as never);
    return doc;
  }
  findById(bindId: string): Promise<OnboardingBindDoc | null> {
    return this.coll().findOne({ _id: bindId } as never) as Promise<OnboardingBindDoc | null>;
  }
  findByStateNonce(stateNonce: string): Promise<OnboardingBindDoc | null> {
    return this.coll().findOne({ entraConsentStateNonce: stateNonce } as never) as Promise<OnboardingBindDoc | null>;
  }
  async setState(bindId: string, state: BindState, patch: Partial<OnboardingBindDoc> = {}): Promise<OnboardingBindDoc | null> {
    const r = await this.coll().updateOne({ _id: bindId } as never, { $set: { state, ...patch } } as never);
    if (r.matchedCount !== 1) return null;
    return this.findById(bindId);
  }
  async claimForCompletion(bindId: string, orgId: string, nowMs: number): Promise<OnboardingBindDoc | null> {
    // A single atomic compare-and-set MUTEX on `completionClaimAt`: the bind must be this org's, completable
    // (pending|installed|needs-attention — `needs-attention` re-completion is allowed, design §6), un-expired, and
    // NOT currently claimed by a live (non-stale) completion. A second CONCURRENT complete finds the claim fresh →
    // matches nothing → null. A crashed completer's claim goes stale after the TTL and may be re-claimed. The claim
    // is keyed on `completionClaimAt`, NOT the bind `state` or `registeredAccountId`, so a re-apply of a partial
    // (which already carries a `registeredAccountId`) can still re-probe (fixes the re-complete dead-end).
    const staleBefore = new Date(nowMs - COMPLETION_CLAIM_TTL_MS);
    const filter = {
      _id: bindId, orgId,
      state: { $in: ['pending', 'installed', 'needs-attention'] },
      expiresAt: { $gt: new Date(nowMs) },
      $or: [
        { completionClaimAt: null },
        { completionClaimAt: { $exists: false } },
        { completionClaimAt: { $lt: staleBefore } }, // a stale (crashed) claim is re-claimable
      ],
    };
    const r = await this.coll().findOneAndUpdate(
      filter as never,
      { $set: { completionClaimAt: new Date(nowMs) } } as never,
      { returnDocument: 'after' } as never,
    );
    // driver returns the doc (or {value} on older drivers) — normalize to the doc | null
    const doc = (r as unknown as { value?: OnboardingBindDoc } | OnboardingBindDoc | null);
    if (doc && typeof doc === 'object' && 'value' in doc) return (doc.value as OnboardingBindDoc) ?? null;
    return (doc as OnboardingBindDoc | null) ?? null;
  }
  listByOrg(orgId: string): Promise<OnboardingBindDoc[]> {
    return this.coll().find({ orgId } as never).toArray() as Promise<OnboardingBindDoc[]>;
  }
}

@Injectable()
export class MongoIacArtifactsRegistry implements IacArtifactsRegistry {
  constructor(private readonly mongo: RegistryDbProvider) {}
  private coll(): Collection<IacArtifactDoc> {
    // GLOBAL registry → through the `o_*`-refusing registry seam (codex MINOR), never the raw tenant Db.
    return this.mongo.registryCollection<IacArtifactDoc>('iac_artifacts');
  }
  async insert(doc: IacArtifactDoc): Promise<IacArtifactDoc> {
    await this.coll().insertOne(doc as never);
    return doc;
  }
  current(provider: OnboardingProvider, tier: OnboardingTier, form: IacForm): Promise<IacArtifactDoc | null> {
    return this.coll()
      .find({ provider, tier, form, supersededAt: null } as never)
      .sort({ version: -1 } as never)
      .limit(1)
      .toArray()
      .then((rows) => (rows[0] as IacArtifactDoc) ?? null);
  }
  findByRef(templateRef: string): Promise<IacArtifactDoc | null> {
    return this.coll().findOne({ templateRef } as never) as Promise<IacArtifactDoc | null>;
  }
}
