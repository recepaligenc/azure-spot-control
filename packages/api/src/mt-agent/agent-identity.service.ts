import { Inject, Injectable } from '@nestjs/common';
import { MongoService } from '../mongo/mongo.service';
import { AGENT_KEYS_REGISTRY, AgentVerifierCrypto, type AgentKeysRegistry } from './agent-keys.repo';
import { AGENT_REPORT_TOKEN_MAX_TTL_SEC } from '../../../contracts/src/m9-1-devbox-agent';
import { MongoAccountsRepo } from '../org/repos/accounts.repo';
import type { OrgContext } from '../org/org.service';
import type { AgentVerifierKey } from './agent-token';

/** The system actor context for a tenant account read (mirrors the activator's systemCtx — never a user). */
function agentSystemCtx(orgId: string): OrgContext {
  return { userId: 'system:agent-ingest', orgId, role: 'system:agent-ingest', subtreeIds: [orgId] };
}

/**
 * The agent identity provider (design §2.2 / §2.3) — backs the session-less agent boundary's NON-session
 * authority. Mirrors `mt-activator/activator-identity.service.ts`:
 *  - resolves a `kid` → the per-box `AgentVerifierKey` from the GLOBAL `agent_keys` registry (the only global read
 *    on the hot path), DECRYPTING `verifierMaterial` in-process (the plaintext verifier never lands in a DTO/log);
 *  - a bounded in-memory jti replay cache (TTL-pruned) enforces the replay window for BOTH the report token and the
 *    PoP assertion (single-use). Single-process (the §3.8 monolith stand-in); a multi-instance gateway swaps this
 *    for a shared store behind the same seam.
 *
 * MOCKED BUILD: reads Mongo registry collections (no live cloud); the live cloud-attested credential issuance is
 * GATE-D (`gated-live.ts`). The org/account-active + claim-cross-check checks layer ON TOP in the service.
 */
@Injectable()
export class AgentIdentityService {
  private readonly seen = new Map<string, number>(); // jti → unix-second expiry
  // The jti replay cache MUST outlive a report token (codex MAJOR-8): a captured token re-sent after the cache
  // expired but BEFORE the token's exp would otherwise be re-accepted with a fresh body nonce. Retain past the
  // token TTL + a skew margin so a replayed jti is always caught for the token's whole life.
  private readonly REPLAY_TTL_SEC = AGENT_REPORT_TOKEN_MAX_TTL_SEC + 120;
  // Hard upper bound on the in-memory replay cache (codex MAJOR-2 defense-in-depth). Since the MAJOR-2 fix records a
  // jti ONLY after a token passes every other check, growth is already bounded by the (rate-limited) valid-token
  // rate; this cap is the last backstop against pathological growth — at the cap the soonest-to-expire entry is
  // dropped (its window is nearly over, so eviction can't let a still-live replay through in practice).
  private readonly MAX_SEEN = 100_000;

  constructor(
    @Inject(AGENT_KEYS_REGISTRY) private readonly registry: AgentKeysRegistry,
    private readonly verifierCrypto: AgentVerifierCrypto,
    private readonly mongo: MongoService,
    private readonly accounts: MongoAccountsRepo,
  ) {}

  /**
   * Resolve a kid → the verifier key the token/assertion verifier needs. Carries the row's AUTHORITY BINDING
   * ({orgId, accountId, vmResourceId, spotOrgNonce}) so the report-token verifier can REBIND claims to the row
   * (the scope-widen defense, codex BLOCKER-1) and the service derives the claim from the ROW, never the token.
   * Decrypts the at-rest verifier in-process (the plaintext never lands in a DTO/log).
   */
  async keyForKid(kid: string): Promise<AgentVerifierKey | null> {
    if (!kid) return null;
    const doc = await this.registry.findByKid(kid);
    if (!doc) return null;
    return {
      kid: doc.kid,
      verifier: this.verifierCrypto.decrypt(doc.verifierMaterialEnc),
      enabled: doc.status === 'active',
      revocationEpoch: doc.revocationEpoch,
      orgId: doc.orgId,
      accountId: doc.accountId,
      vmResourceId: doc.vmResourceId,
      spotOrgNonce: doc.spotOrgNonce,
    };
  }

  /**
   * Is the org active (not platform-suspended)? Checked BEFORE any tenant entry (§2.2 step 4) — a suspended org's
   * agent cannot report. Mirrors `ActivatorIdentityService.orgActive`: reads the GLOBAL `orgs` registry (the
   * registry path refuses any tenant namespace). Fail-closed: a missing org → not active.
   */
  async orgActive(orgId: string): Promise<boolean> {
    if (!orgId) return false;
    const org = (await this.mongo.registryCollection('orgs').findOne({ _id: orgId } as never)) as { suspendedAt?: Date | null } | null;
    return !!org && org.suspendedAt == null;
  }

  /**
   * Is the credential's ACCOUNT active? Checked BEFORE any tenant fact write (§2.2 step 5) — mirrors the activator's
   * `accountCredentialActive` (mt-activator.service.ts): the account must (a) exist in the verified org's subtree
   * AND (b) belong to the claim's account AND (c) have a non-expired runtime credential. Org-active alone is NOT
   * enough — a still-active org with a DISABLED / credential-EXPIRED account must not keep writing agent facts.
   * Fail-closed: a missing account → not active. The account read goes through the VERIFIED org's tenant collection.
   */
  async accountActive(orgId: string, accountId: string, nowMs: number): Promise<boolean> {
    if (!orgId || !accountId) return false;
    const account = await this.accounts.get(agentSystemCtx(orgId), accountId);
    if (!account) return false;
    const exp = account.secretExpiresAt ? new Date(account.secretExpiresAt).getTime() : null;
    return exp === null || exp > nowMs; // no expiry recorded (WIF / cert) ⇒ active; an expired secret ⇒ inactive
  }

  /** Record-and-test a jti within the replay window: true if ALREADY seen (a replay). Prunes lazily. */
  seenJti(jti: string): boolean {
    const nowSec = Math.floor(Date.now() / 1000);
    this.prune(nowSec);
    if (this.seen.has(jti)) return true;
    if (this.seen.size >= this.MAX_SEEN) this.evictSoonestExpiring();
    this.seen.set(jti, nowSec + this.REPLAY_TTL_SEC);
    return false;
  }

  private prune(nowSec: number): void {
    for (const [jti, exp] of this.seen) {
      if (exp <= nowSec) this.seen.delete(jti);
    }
  }

  /** At the cap, drop the entry closest to expiry (its replay window is nearly closed) — the memory backstop. */
  private evictSoonestExpiring(): void {
    let soonestJti: string | undefined;
    let soonestExp = Infinity;
    for (const [jti, exp] of this.seen) {
      if (exp < soonestExp) { soonestExp = exp; soonestJti = jti; }
    }
    if (soonestJti !== undefined) this.seen.delete(soonestJti);
  }
}
