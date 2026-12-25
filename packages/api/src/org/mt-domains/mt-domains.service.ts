/**
 * MtDomainsService — the Domains application/orchestration layer (M8). It wires the PURE domain logic (canonicalize,
 * apex detect, challenge gen + verify decision, re-verify hysteresis, CAA, cert SANs, the projection ordering) to the
 * per-org store seam + the two GLOBAL uniqueness registries + the async event bus + the GATE-D ports — all injected so
 * the orchestration is unit-testable with in-memory fakes (§3.6).
 *
 * SAFE SLICE ONLY (design §8): registry + verification + binding + box-mapping + the desired-state computation + the
 * `domain.*.v1` emit + the scoped-cred INSTRUCTION (no secret). Every LIVE customer-DNS change / real cert issuance /
 * data-plane routing apply is a GATE-D port that THROWS `not wired live (GATE-D)` — never invoked on the safe path.
 *
 * Multi-tenant: EVERY read/mutation is via the store seam bound to `ctx.orgId` from OrgContext (never a request
 * field); a cross-org `:id` is simply not in this org's collection → `cross_org` (404). The cross-org one-tenant
 * barrier is the global `domain_registry` unique slot, acquired at VERIFY on proven control (not at register).
 *
 * Diagnosability (§3.7): a `correlationId` threads register→verify→event→audit; errors are the typed `DomainError`
 * taxonomy (sanitized, never swallowed). Deferred (honest STATUS note): the AccountDoc v2 migration + the live
 * cross-module writes into M5/M6 stores + the durable outbox RELAY/sweeper timers — the registry/verify/map/release
 * that stands alone is built here; the durable outbox row is written and the event handed to the in-process diagnostic buffer; there is NO relay yet, so rows stay `pending` (U6).
 */
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import type { OrgContext } from '../org.service';
import { MongoAuditRepo } from '../repos/audit.repo';
import { MongoAccountsRepo } from '../repos/accounts.repo';
import { MongoVmsRepo } from '../repos/vms.repo';
import { HostRegistryRepo } from '../../mt-activator/host-registry.repo';
import {
  DOMAINS_STORE, DOMAIN_REGISTRY, HOST_REGISTRY_GLOBAL,
  type DomainsStore, type DomainRegistry, type HostRegistryGlobal,
  type DomainDoc, type DomainChallengeDoc, type BoxMappingDoc, type CertOrderDoc, type OutboxDoc,
} from './domains-store';
import { DOMAIN_EVENTS, type DomainEvents } from './domain-events';
import { DNS_RESOLVER, type DnsResolver } from './ports';
import { DomainError } from './domain-errors';
import type { BoxAddressOutcome } from './box-address.port';
import type { CreateBoxAddressNotMappedReasonV1 } from '../../../../contracts/src/m12-create-box';
import { CLAIM_LEASE_MS } from './domains-store';
import { LIVE_DOMAIN_OWNERSHIP } from '../../../../contracts/src/m8-domains';
import type { TrustedOrgScope } from '../trusted-org-scope';
import { canonicalizeDomain, canonicalizeHost, detectApexKind, isCanonicalSub, CanonicalError } from './host-canonical';
import { issueChallenge as mintChallenge, decideVerify, reverifyRecordName, NEW_DOMAIN_GENERATION, type ChallengeMaterial } from './challenge';
import { computeSans } from './cert-decision';
import { DnsCheckBudget } from './dns-check-budget';
import { usableGeneration } from '../../azure/ownership-names';
import { allowNames, NewNamesGuard } from '../new-names/new-names.guard';
import type {
  MtDomainV1, DomainChallengeV1, BoxMappingV1, DnsCredentialInstructionV1,
  DomainEventV1, DnsRecordType, DomainBoxHostV1, DomainBoxHostState, DomainCapabilitiesV1,
} from '../../../../contracts/src/m8-domains';

/** Injectable config — the HMAC key for challenge proofs, our ACME CA, a clock + id minter (testable). */
export interface MtDomainsConfig {
  hmacKey: string;
  ourCa: string;
  now: () => number;
  newId: () => string;
  /** The address customers point their domain at (ACTIVATOR_DNS_TARGET). No default: null = this installation has none. */
  activatorTarget: string | null;
}
export const MT_DOMAINS_CONFIG = Symbol('MT_DOMAINS_CONFIG');

const CHALLENGE_TTL_MS = 24 * 60 * 60_000; // 24h (design Q3)

/** Internal signal: the CAS guard lost its race. Thrown to ABORT the transaction, translated to a DomainError outside. */
class CasLostError extends Error {}

/** Internal signal: this call outlived its claim lease, so committing could race the sweeper. See `CLAIM_LEASE_MS`. */
class LeaseExpiredError extends Error {}

function isDuplicateKey(err: unknown): boolean {
  return (err as { code?: number } | null)?.code === 11000;
}

@Injectable()
export class MtDomainsService {
  private readonly log = new Logger(MtDomainsService.name);

  constructor(
    @Inject(DOMAINS_STORE) private readonly store: DomainsStore,
    @Inject(DOMAIN_REGISTRY) private readonly registry: DomainRegistry,
    @Inject(HOST_REGISTRY_GLOBAL) private readonly hosts: HostRegistryGlobal,
    @Inject(DNS_RESOLVER) private readonly resolver: DnsResolver,
    @Inject(DOMAIN_EVENTS) private readonly events: DomainEvents,
    private readonly audit: MongoAuditRepo,
    private readonly accounts: MongoAccountsRepo,
    private readonly vms: MongoVmsRepo,
    @Inject(MT_DOMAINS_CONFIG) private readonly cfg: MtDomainsConfig,
    private readonly routes: HostRegistryRepo,
    /**
     * UI-F-015: the live-check budget (per org, per domain). Used only when the bound resolver is live; @Optional and LAST
     * so hand-built instances keep compiling. The module always provides it (composition root, kept e2e).
     */
    @Optional() private readonly dnsBudget?: DnsCheckBudget,
    @Optional() private readonly newNames?: NewNamesGuard,
  ) {}

  /**
   * The address shown is always the installation's current setting, never the one stored at registration: earlier
   * versions stored a fixed address on a domain name this project does not own.
   */
  private view(doc: DomainDoc): MtDomainV1 {
    return toView(doc, this.cfg.activatorTarget);
  }

  // ── reads ───────────────────────────────────────────────────────────────────────────────────────────────────
  /** UI-F-015: whether a domain can be verified here at all — from the bound resolver, never from a verify result. */
  capabilities(): DomainCapabilitiesV1 {
    return { liveDnsCheck: this.resolver.live === true };
  }

  async list(ctx: OrgContext): Promise<MtDomainV1[]> {
    const repo = this.store.for(ctx.orgId);
    const docs = (await repo.domains().find({}).toArray()).filter((d) => d.ownership !== 'released'); // a released domain disappears from the list
    // UI-F-009: each live domain carries its mapped hosts + whether each one actually routes, so the box page can show
    // a box's REAL address (or none) instead of a made-up one. Both reads stay inside THIS org's collections.
    const byId = new Map(docs.map((d) => [d._id, d]));
    const boxes = new Map<string, DomainBoxHostV1[]>();
    for (const m of await repo.boxMappings().find({}).toArray()) {
      const dom = byId.get(m.domainId);
      if (!dom) continue; // a mapping left under a released domain is inert — never listed as an address
      const row: DomainBoxHostV1 = { host: m._id, boxAzureId: m.boxAzureId, state: await this.routingState(ctx, dom, m) };
      boxes.set(dom._id, [...(boxes.get(dom._id) ?? []), row]);
    }
    // A plain loop, not a `.map` closure: `boxes` stays request-local and is never captured by a function that outlives
    // this call (the u6 unbounded-retention gate, common/u6-static.gates.spec.ts).
    const out: MtDomainV1[] = [];
    for (const d of docs) out.push({ ...this.view(d), boxes: (boxes.get(d._id) ?? []).sort((a, b) => a.host.localeCompare(b.host)) });
    return out;
  }

  /**
   * Whether a mapped host wakes its box — the activator's own condition (`MtActivatorService` resolve-host step): an
   * enabled, signed binding with an upstream, built from THIS domain, for THIS box and account. Anything short of that
   * is `pending` (mapped, not routing); a domain that is no longer verified or a disabled mapping is `inactive`.
   */
  private async routingState(ctx: OrgContext, dom: DomainDoc, m: BoxMappingDoc): Promise<DomainBoxHostState> {
    if (dom.ownership !== 'verified' || !m.enabled) return 'inactive';
    const b = await this.routes.getByHost(ctx, m._id);
    const live = !!b && b.enabled && !!b.upstream && !!b.signatureKid && b.sourceDomainId === dom._id
      && b.boxAzureId === m.boxAzureId && b.accountId === m.accountId;
    return live ? 'active' : 'pending';
  }

  // ── register: a PER-ORG claim, no global lock (design §4.1) ──────────────────────────────────────────────────
  async register(ctx: OrgContext, input: { domain: string; accountId: string }): Promise<MtDomainV1> {
    const domain = this.canonical(domainOf(input), 'register', ctx);
    const apexKind = safeApex(domain);
    // the account MUST belong to THIS org — never bind to a foreign account (cross-org → 404)
    const account = await this.accounts.get(ctx, String(input.accountId));
    if (!account) throw new DomainError('cross_org', 'register', { orgId: ctx.orgId }, 'accountId not in this org');

    const repo = this.store.for(ctx.orgId);
    await this.store.ensureIndexes(ctx.orgId); // the live-domain index must be the one in force — see DomainsStore
    /**
     * Idempotent against the LIVE document only. Release keeps a tombstone with the same `domain`, and this used to
     * take the first match — so with a tombstone listed first, a repeat registration missed the live domain and tried
     * to insert a second one.
     */
    const liveFilter = { domain, ownership: { $in: [...LIVE_DOMAIN_OWNERSHIP] } };
    const existing = await repo.domains().findOne(liveFilter);
    if (existing) return this.view(existing);

    // Without a configured address there is nothing true to tell the customer to point the domain at, so refuse here.
    const target = this.cfg.activatorTarget;
    if (!target) throw new DomainError('activator_target_unset', 'register', { orgId: ctx.orgId }, 'ACTIVATOR_DNS_TARGET is not set');

    const names = await allowNames(this.newNames, NEW_DOMAIN_GENERATION);
    const recordType: DnsRecordType = apexKind === 'apex' ? 'ALIAS' : 'CNAME';
    const doc: DomainDoc = {
      _id: this.cfg.newId(),
      orgId: ctx.orgId,
      domain,
      accountId: account._id,
      ownership: 'verifying',
      ownershipEpoch: 0,
      apexKind,
      dns: { wildcardRecord: 'pending', recordType, target },
      nameGeneration: usableGeneration(names),
      tls: { status: 'none', notAfter: null, renewDueAt: null, lastOrderError: null },
      lastVerifiedAt: null,
      reverifyDueAt: null,
      reverifyEpoch: 0,
      reverifyMode: 'automated',
      reverifyFailureCount: 0,
      reverifyWindowStartedAt: null,
      nextReverifyAt: null,
      correlationId: null,
      createdAt: this.iso(),
    };
    try {
      await repo.domains().insertOne(doc);
    } catch (err) {
      // Two registrations of the same domain at once: the live-domain index lets one insert win. The loser returns the
      // winner's document — the same answer a registration arriving a moment later gets — rather than a 500.
      if (!isDuplicateKey(err)) throw err;
      const winner = await repo.domains().findOne(liveFilter);
      if (!winner) throw err;
      return this.view(winner);
    }
    await this.audit.append(ctx, { actorUserId: ctx.userId, action: 'domain-registered', detail: domain });
    this.log.log(`domain registered org=${ctx.orgId} domain=${domain} apex=${apexKind}`);
    return this.view(doc);
  }

  // ── (re)issue the TXT challenge — raw nonce ONCE, only the HMAC persists (codex-7) ───────────────────────────
  async issueChallenge(ctx: OrgContext, id: string): Promise<DomainChallengeV1> {
    const repo = this.store.for(ctx.orgId);
    const dom = await this.requireDomain(ctx, id);
    const names = dom.nameGeneration ?? 1;
    const minted = mintChallenge({ names, orgId: ctx.orgId, domain: dom.domain, nowMs: this.cfg.now(), ttlMs: CHALLENGE_TTL_MS, hmacKey: this.cfg.hmacKey });
    // invalidate any prior install-time challenge (re-issue replaces it) — then write the fresh HMAC-only doc
    await repo.challenges().deleteMany({ domainId: dom._id, reverifyEpoch: 0 });
    const ch: DomainChallengeDoc = {
      _id: this.cfg.newId(),
      orgId: ctx.orgId,
      domainId: dom._id,
      recordName: minted.recordName,
      nameGeneration: names,
      recordValueHmac: minted.recordValueHmac, // ONLY the HMAC is persisted — no plaintext nonce
      state: 'pending',
      attempts: 0,
      expiresAt: new Date(minted.expiresAtMs).toISOString(),
      reverifyEpoch: 0,
      createdAt: this.iso(),
    };
    await repo.challenges().insertOne(ch);
    await this.audit.append(ctx, { actorUserId: ctx.userId, action: 'domain-verify-issued', detail: dom.domain });
    return { recordName: minted.recordName, recordValue: minted.recordValue, expiresAt: ch.expiresAt };
  }

  // ── verify: on proven control, claim the GLOBAL slot at verify (design §4.1) ─────────────────────────────────
  async verify(ctx: OrgContext, id: string, correlationId: string): Promise<MtDomainV1> {
    const repo = this.store.for(ctx.orgId);
    const dom = await this.requireDomain(ctx, id);
    if (dom.ownership === 'verified') return this.view(dom); // idempotent no-op

    const challenge = (await repo.challenges().find({ domainId: dom._id, reverifyEpoch: 0 }).toArray())[0];
    if (!challenge) throw new DomainError('verify_failed', 'verify', { orgId: ctx.orgId, domainId: id }, 'no active challenge');

    // UI-F-015: a LIVE lookup runs inside the per-org / per-domain budget (429 before any query when over it)
    const lookup = () => this.resolver.resolveTxtAuthoritative(challenge.recordName);
    const answer = this.resolver.live === true && this.dnsBudget ? await this.dnsBudget.run(ctx.orgId, dom._id, lookup) : await lookup();
    // FAIL-CLOSED on an indeterminate authoritative answer (SERVFAIL / timeout / DNSSEC-bogus — ports.ts `ok:false`):
    // a poisoned/indeterminate response that happens to carry a matching TXT must NEVER verify or win the global slot
    // (§5.1 whitelist-over-blacklist / the same hysteresis the re-verify path applies). Stays verifying — caller retries.
    if (!answer.ok) {
      this.log.debug(`verify indeterminate (resolver !ok) org=${ctx.orgId} domain=${dom.domain} corr=${correlationId}`);
      return this.view(dom);
    }
    const material: ChallengeMaterial = { recordValueHmac: challenge.recordValueHmac, expiresAtMs: Date.parse(challenge.expiresAt) };
    const decision = decideVerify({ material, resolvedTxtValues: answer.txt, nowMs: this.cfg.now(), hmacKey: this.cfg.hmacKey });

    if (decision.outcome === 'expired') throw new DomainError('verify_failed', 'verify', { orgId: ctx.orgId, domainId: id }, 'challenge expired — re-issue');
    if (decision.outcome !== 'satisfied') {
      this.log.debug(`verify pending org=${ctx.orgId} domain=${dom.domain} corr=${correlationId}`);
      return this.view(dom); // stays verifying — propagation lag, retry (NOT a failure)
    }

    // proven control — acquire the GLOBAL slot (the cross-org one-tenant barrier, at VERIFY)
    const verifiedAt = this.iso();
    const claim = await this.registry.tryClaim(dom.domain, ctx.orgId, dom.accountId, verifiedAt);
    if (claim.outcome === 'taken') {
      // generic — another org proved control first; NEVER name the owner (no existence leak, design §5)
      throw new DomainError('domain_taken', 'verify', { orgId: ctx.orgId, domainId: id }, 'another org holds the verified slot');
    }

    // CAS-guard the verified-flip on the state we READ (codex): a concurrent release that tombstoned the doc to
    // `released` (and bumped the epoch) must NOT be silently overwritten back to `verified` — that would resurrect a
    // released domain. The filter pins the ownership+epoch we observed; a mismatch means release won the race → we give
    // back the global slot we just claimed (no orphan lock) and reject. Whichever of verify/release the operator
    // intended last is decided by the DB invariant, not a last-writer-wins clobber.
    const epoch = dom.ownershipEpoch + 1;
    /**
     * ATOMIC (U6-O1): the verified-flip, the challenge update and the outbox row commit together or not at all.
     * Previously they were three separate writes, so a crash after the flip lost `domain.verified.v1` OUTRIGHT — and
     * no relay can recover a row that was never inserted, which is why this had to be fixed at the producer.
     *
     * WHAT IS DELIBERATELY OUTSIDE THE TRANSACTION, and why:
     *   · the GLOBAL uniqueness registry — it is the CROSS-TENANT barrier, and pulling it into a per-tenant
     *     transaction would hold a cross-tenant lock for the duration of one tenant's work. It keeps its existing
     *     compensation instead: claimed before, released below if the flip loses its race.
     *   · the audit row — an audit entry for work that rolled back would be wrong;
     *   · the in-process diagnostic buffer — the event is handed to it AFTER the commit, because an aborted or
     *     retried transaction must not publish an event for work that never landed (codex U6-r7 found it running
     *     inside the callback while the comment claimed otherwise).
     * The CAS guard is unchanged and still inside: a mismatch throws, which ABORTS the transaction, so the challenge
     * update and the outbox row roll back with the flip rather than surviving a rejected verify.
     */
    let published: DomainEventV1 | null = null;
    try {
      await this.store.transact(async (session) => {
        published = null; // a retried transaction must not carry a previous attempt's event forward
        const flip = await repo.domains().updateOne(
          { _id: dom._id, ownership: dom.ownership, ownershipEpoch: dom.ownershipEpoch } as never,
          { $set: { ownership: 'verified', ownershipEpoch: epoch, lastVerifiedAt: verifiedAt, reverifyEpoch: 1, correlationId } },
          { session },
        );
        if (flip.matchedCount !== 1) throw new CasLostError();
        await repo.challenges().updateOne({ _id: challenge._id } as never, { $set: { state: 'satisfied' } }, { session });
        published = await this.emit(
          ctx,
          {
            type: 'domain.verified.v1', eventId: this.eventId(), orgId: ctx.orgId, accountId: dom.accountId,
            domainId: dom._id, domain: dom.domain, ownershipEpoch: epoch, apexKind: dom.apexKind, correlationId, at: verifiedAt,
          },
          session,
        );
      });
    } catch (err) {
      /**
       * COMPENSATE ON ANY FAILURE, BUT ONLY FOR A SLOT WE ACQUIRED (codex U6-r7 — both halves were wrong before).
       *
       *  · Only `CasLostError` used to compensate, so a commit failure, a write conflict or a driver error left the
       *    global slot held with no verified domain behind it — a leak that blocks every future verify of that domain.
       *  · And it released unconditionally, while `tryClaim` reports `existing` when the slot was ALREADY ours. Two
       *    concurrent verifies of the same domain therefore had the loser delete the WINNER's valid slot. The claim
       *    result now distinguishes `created` from `existing`, and only `created` is ours to undo.
       */
      /**
       * COMPENSATE ONLY A SLOT WE CREATED, AND ONLY WHILE IT STILL CARRIES OUR TOKEN. Both halves are needed, and each
       * earlier attempt had exactly one of them (codex U6-r7→r9):
       *   · `created` alone — A creates, B ADOPTS the same row and commits on top, A fails and deletes B's slot.
       *   · token alone — B adopts, ROTATES the token, then fails; its release matches and deletes the slot the
       *     mapping A already committed depends on.
       *   · a dependency check ("does anything use it?") — the check and the delete are separate operations, so a
       *     dependent committing in between is still deleted.
       * Together: `created` means nobody held it before us, and the token means nobody has taken it over since. An
       * adopting claimer rotates the token, so a stale holder's release matches nothing and is a silent no-op.
       *
       * A slot reported `existing` is never compensated: someone else's success may rest on it.
       *
       * THAT CHOICE LEAKS, and saying it "costs nothing" was false (codex U6-r10). If A creates `t1`, B adopts and
       * rotates to `t2`, and then BOTH fail, neither can clean up: B may not (it only adopted) and A's `t1` no longer
       * matches. The slot survives with nothing behind it and blocks future claims of that domain/host until the
       * sweeper reclaims it (design §4.6 `reclaimableAfter`). That is the deliberate trade — a leak a sweeper can
       * repair is preferable to a deletion that destroys a live claim, which nothing can repair — but it is a real
       * cost, recorded in PLAN.md as U6-R10-open, not an absent one.
       */
      if (claim.outcome === 'created' && claim.token) {
        await this.safeStep('verify.rollbackGlobalClaim', () => this.registry.release(dom.domain, ctx.orgId, claim.token!));
      }
      if (err instanceof CasLostError) {
        throw new DomainError('not_verified', 'verify', { orgId: ctx.orgId, domainId: id }, 'domain state changed concurrently (released?) — retry');
      }
      throw err;
    }
    // Committed — only now is the event a fact, so only now does the diagnostic buffer hear about it.
    if (published) this.events.emit(published);
    await this.audit.append(ctx, { actorUserId: ctx.userId, action: 'domain-verified', detail: dom.domain });
    this.log.log(`domain verified org=${ctx.orgId} domain=${dom.domain} epoch=${epoch} corr=${correlationId}`);
    return this.view({ ...dom, ownership: 'verified', ownershipEpoch: epoch, lastVerifiedAt: verifiedAt });
  }

  // ── bind: domain ↔ one account (only after verified) ─────────────────────────────────────────────────────────
  async bind(ctx: OrgContext, id: string, accountId: string): Promise<MtDomainV1> {
    const repo = this.store.for(ctx.orgId);
    const dom = await this.requireDomain(ctx, id);
    if (dom.ownership !== 'verified') throw new DomainError('not_verified', 'bind', { orgId: ctx.orgId, domainId: id });
    const account = await this.accounts.get(ctx, String(accountId));
    if (!account) throw new DomainError('cross_org', 'bind', { orgId: ctx.orgId }, 'accountId not in this org');
    if (account._id === dom.accountId) return this.view(dom); // idempotent — re-bind to the same account is a no-op

    // One-domain-one-account is an M8 invariant (design §1 "exactly one account"): each box_mapping + every emitted
    // `domain.box-mapped.v1` carries the domain's accountId. Silently re-pointing accountId while mappings exist under
    // the OLD account would leave box_mappings.accountId + already-projected M6 bindings stale/inconsistent (the live
    // re-projection cascade is a deferred wave). So a re-bind to a DIFFERENT account is REFUSED while any box is mapped —
    // the operator unmaps the boxes first; an unmapped (or never-mapped) verified domain rebinds freely.
    const mapped = (await repo.boxMappings().find({ domainId: dom._id }).toArray()).length;
    if (mapped > 0) {
      throw new DomainError('not_verified', 'bind', { orgId: ctx.orgId, domainId: id }, 'cannot rebind a domain with active box mappings — unmap first');
    }
    // CAS-guard the swap on the domain's CURRENT accountId (optimistic concurrency, the module's tryClaim/lease pattern):
    // the write only lands if no concurrent bind already moved the account since our read — so two racing rebinds can't
    // both win.
    const res = await repo.domains().updateOne(
      { _id: dom._id, accountId: dom.accountId } as never,
      { $set: { accountId: account._id } },
    );
    if (res.matchedCount !== 1) {
      throw new DomainError('not_verified', 'bind', { orgId: ctx.orgId, domainId: id }, 'domain account changed concurrently — retry');
    }
    // Close the bind↔mapBox TOCTOU at the source (codex): a mapBox that passed its own pre-insert account re-assert
    // (account still the OLD value) and committed a mapping AFTER our CAS swap would otherwise leave a mapping stamped
    // with the now-stale account. So AFTER the swap we re-check mappings; if one appeared in the window we ROLL BACK
    // the account (single-doc CAS back to the original) and refuse — the operator unmaps first. Combined with mapBox's
    // pre-insert re-assert, every interleave ends consistent (no mapping ever survives under a different account than
    // the domain holds). The deferred multi-doc txn/sweeper is only the crash-window backstop, not this live race.
    const mappedAfter = (await repo.boxMappings().find({ domainId: dom._id }).toArray()).length;
    if (mappedAfter > 0) {
      await repo.domains().updateOne({ _id: dom._id, accountId: account._id } as never, { $set: { accountId: dom.accountId } });
      throw new DomainError('not_verified', 'bind', { orgId: ctx.orgId, domainId: id }, 'a box was mapped concurrently — unmap first, then rebind');
    }
    await this.audit.append(ctx, { actorUserId: ctx.userId, action: 'domain-bound', detail: dom.domain });
    return this.view({ ...dom, accountId: account._id });
  }

  // ── map a box: <sub> → boxAzureId; global host uniqueness; emit (design §4.2) ────────────────────────────────
  async mapBox(ctx: OrgContext, id: string, input: { sub: string; boxAzureId: string }): Promise<BoxMappingV1> {
    const repo = this.store.for(ctx.orgId);
    const dom = await this.requireDomain(ctx, id);
    if (dom.ownership !== 'verified') throw new DomainError('not_verified', 'mapBox', { orgId: ctx.orgId, domainId: id });
    if (!isCanonicalSub(input.sub)) throw new DomainError('bad_domain', 'mapBox', { orgId: ctx.orgId, domainId: id }, 'sub must be a single LDH label');
    const boxAzureId = String(input.boxAzureId ?? '');
    if (!boxAzureId || /[^A-Za-z0-9._\-/]/.test(boxAzureId)) throw new DomainError('bad_domain', 'mapBox', { orgId: ctx.orgId }, 'invalid boxAzureId');

    // The box MUST resolve in THIS org AND under THIS domain's account (design §4.2 — "boxAzureId must resolve in
    // this org+account"). A forged cross-org / cross-account VM id is simply not in this org's mirror → cross_org
    // (404, IDOR closed) — and never claims a host or writes a mapping. This is org-local (the `vms` mirror), not a
    // deferred M5/M6 call.
    const box = await this.vms.getByAzureId(ctx, boxAzureId);
    if (!box || box.accountId !== dom.accountId) {
      throw new DomainError('cross_org', 'mapBox', { orgId: ctx.orgId, domainId: id }, 'box not in this org+account');
    }

    const host = canonicalizeHost(input.sub, dom.domain);
    // claim the GLOBAL host slot FIRST (the uniqueness gate) — a taken host is generic 409 (design §4.2)
    const claim = await this.hosts.tryClaim(host, ctx.orgId, dom._id);
    if (claim.outcome === 'taken') throw new DomainError('host_taken', 'mapBox', { orgId: ctx.orgId, host });

    // CAS re-assert (closes the bind↔mapBox TOCTOU at the source, not only via the deferred sweeper): re-read the
    // domain and confirm its accountId STILL equals the one we resolved the box against. A concurrent bind that swapped
    // the account between our box-resolve and here would otherwise persist a mapping stamped with a stale accountId.
    // On a mismatch we roll back the just-claimed host slot (no leaked HOST_TAKEN) and reject — the caller retries.
    const fresh = await repo.domains().findOne({ _id: dom._id });
    if (!fresh || fresh.ownership !== 'verified' || fresh.accountId !== dom.accountId) {
      // Same dependency check as the post-transaction path — this one still released unconditionally (codex U6-r8),
      // so a concurrent map that had already committed on this host lost its claim here.
      // Created-and-token, exactly as in `verify` above — see the note there for why either half alone is unsound.
      if (claim.outcome === 'created' && claim.token) {
        await this.safeStep('mapBox.rollbackHostClaim', () => this.hosts.release(host, ctx.orgId, claim.token!));
      }
      throw new DomainError('not_verified', 'mapBox', { orgId: ctx.orgId, domainId: id }, 'domain binding changed concurrently — retry');
    }

    /**
     * ATOMIC, and the mapBox↔release race is now decided by the DATABASE rather than by compensation (U6-O1c, owner
     * decision 2026-07-27 — this replaces a deliberate "without a multi-doc txn" design, so what changed and why is
     * worth stating precisely).
     *
     * THE OLD DEFENSE. Insert the mapping, then RE-READ the domain; if a concurrent `release()` had tombstoned it, undo
     * (delete the mapping, release the host claim) and emit nothing. It worked, but it detected-and-undid rather than
     * prevented, and the mapping insert and the outbox row were separate writes — so a crash between them lost
     * `domain.box-mapped.v1` outright, and no relay can recover a row that was never written.
     *
     * WHY WRAPPING IT NAIVELY WOULD HAVE BROKEN IT. Inside a transaction, reads see a SNAPSHOT: a release committed
     * after our snapshot began is INVISIBLE, so the re-read would report "still verified" and we would keep the orphan.
     * The fix is to stop reading and start WRITING: the guard below is an `updateOne` on the DOMAIN document, asserting
     * the exact `(ownership, ownershipEpoch, accountId)` we resolved the box against. That puts the domain doc in this
     * transaction's write set, so:
     *   · release committed BEFORE our snapshot  → our snapshot sees `released` → `matchedCount === 0` → we abort;
     *   · release commits CONCURRENTLY           → both transactions write the same document → MongoDB raises a write
     *                                              conflict and one of them aborts.
     * So an orphan mapping cannot be created by a mapBox that RACES a release — strictly stronger than the old
     * compensation, which had a real window and relied on the undo itself succeeding.
     *
     * IT IS NOT THE WHOLE PROBLEM, and saying "the race is closed" overstated it (corrected U6-r8). The reverse order
     * survives: mapBox COMMITS, release then tombstones the domain, and the process dies before the release cascade
     * deletes the mapping — leaving a committed mapping under a released domain. The `ownershipEpoch` ordering rule
     * keeps that mapping INERT at the consumer (it can never re-route). Since 2026-09-19 it is also no longer permanent:
     * the cascade stamps the tombstone only when it completes, and `ReleaseResidueSweeperService` re-runs it for any
     * tombstone left unstamped (U6-R7 residue (a), closed).
     *
     * THE PRICE OF THIS WRITE, measured rather than described (U6-R7 residue (b), 2026-09-19): every map on a domain
     * writes this one document, so concurrent maps conflict and the driver re-runs their transactions. On a local
     * single-node replica set, 5 / 20 / 50 concurrent maps on one domain ALL committed, after absorbing roughly 25 /
     * 140 / 460 write conflicts, with p95 latency about 0.45 / 0.6 / 1.3 s (`test/mt-domain-map-contention.e2e-spec.ts`).
     * Conflicts grow roughly with the square of the concurrency. Nothing starved at 50; a shared production cluster
     * is not measured by this.
     *
     * THE GUARD MUST ACTUALLY MODIFY SOMETHING, and this is the part that nearly shipped wrong. Its first version wrote
     * `ownershipEpoch` back to the value it already held, which reads like a CAS and passed every unit test — but a
     * same-value `$set` reports `modifiedCount: 0` and takes NO write lock, so the concurrent writer was NOT refused
     * (measured directly against the replica set: `B_refused=false` for a same-value `$set`, `true` for `$inc`). The
     * guard therefore `$inc`s `mapGuardSeq`, a counter with no domain meaning whose only job is to make this a real
     * write. It changes no state anyone reads, so the emitted epoch is still `dom.ownershipEpoch` — exactly what the
     * old code's `afterInsert` returned on the success path.
     *
     * WHAT STAYS OUTSIDE, unchanged: the GLOBAL host claim. It is the cross-tenant uniqueness barrier and is excluded
     * by the same rule as the domain registry in `verify` — so its compensation on abort is still ours to run below.
     * The `ownershipEpoch` ordering rule at the consumer also stays: it remains the defense against a stale event
     * that was already in flight, which no producer-side transaction can address.
     */
    let revision: number;
    let publishedMap: DomainEventV1 | null = null;
    try {
      revision = await this.store.transact(async (session) => {
        publishedMap = null; // a retry must not carry a previous attempt's event forward
        const guard = await repo.domains().updateOne(
          { _id: dom._id, ownership: 'verified', ownershipEpoch: dom.ownershipEpoch, accountId: dom.accountId } as never,
          { $inc: { mapGuardSeq: 1 } },
          { session },
        );
        if (guard.matchedCount !== 1) throw new CasLostError();

        /**
         * THE PRODUCER HALF OF THE CLAIM LEASE. Commit only while OUR claim generation is still there and still
         * within its lease; anything else aborts.
         *
         * ALL FIVE CONDITIONS ARE LOAD-BEARING, and the first version checked only the last one — which left the
         * hole this fence exists to close (codex): `if (claim?.claimedAt && age > LEASE) throw` is FALSE when the row
         * is GONE, so a request whose claim the sweeper had already reclaimed sailed through and committed a mapping
         * with no global slot. No freeze was needed; deletion alone did it. A replacement row with a fresh timestamp
         * passed too, even under a different token, org or domain.
         *
         *   · present            — the sweeper (or anything else) has not removed it;
         *   · token === ours     — it is OUR generation, not a newcomer's that merely looks healthy;
         *   · orgId / domainId   — it is the claim for THIS tenant and THIS domain;
         *   · claimedAt present  — a row without an age is never swept either, so the two rules stay consistent;
         *   · within the lease   — the sweeper is not yet entitled to reclaim it.
         *
         * Both sides must be fenced: a lease only the sweeper honours leaves exactly the stall-then-resume race it
         * was meant to close. The registry is NOT in this transaction, so this read is not transactional fencing —
         * its value is that throwing here aborts the tenant writes, and the remaining gap is the timing assumption
         * documented on `CLAIM_LEASE_MS`.
         */
        const heldClaim = await this.hosts.findByHost(host);
        const stillOurs =
          heldClaim !== null &&
          heldClaim.token === claim.token && // OUR generation, not a replacement that happens to look fresh
          heldClaim.orgId === ctx.orgId &&
          heldClaim.domainId === dom._id &&
          heldClaim.claimedAt !== undefined &&
          this.cfg.now() - Date.parse(heldClaim.claimedAt) <= CLAIM_LEASE_MS;
        if (!stillOurs) throw new LeaseExpiredError();

        // durable per-host revision that SURVIVES unmap/release (codex-r3) — $inc, never reset
        const rev = await this.bumpHostRevision(ctx, host, session);
        const mapping: BoxMappingDoc = {
          _id: host, orgId: ctx.orgId, domainId: dom._id, sub: input.sub.toLowerCase(),
          boxAzureId, accountId: dom.accountId, enabled: true, mappingRevision: rev, createdAt: this.iso(),
          claimToken: claim.token, // bind the claim GENERATION to the mapping — see BoxMappingDoc.claimToken
        };
        await repo.boxMappings().insertOne(mapping, { session });
        publishedMap = await this.emit(
          ctx,
          {
            type: 'domain.box-mapped.v1', eventId: this.eventId(), orgId: ctx.orgId, accountId: dom.accountId,
            domainId: dom._id, ownershipEpoch: dom.ownershipEpoch, mappingRevision: rev, host,
            boxAzureId, enabled: true, correlationId: dom.correlationId ?? this.eventId(), at: this.iso(),
          },
          session,
        );
        return rev;
      });
    } catch (err) {
      /**
       * The transaction rolled back every tenant write; the GLOBAL host claim was never in it, so it is ours to undo —
       * but ONLY if we CREATED it and it still carries OUR token — see the note in `verify` for why either condition
       * alone is unsound. `tryClaim` reports `existing` when the host was already claimed by this org for this domain,
       * which happens on a duplicate map: releasing then would strip the claim from the mapping that ALREADY
       * succeeded, leaving a live route with no global slot.
       */
      if (claim.outcome === 'created' && claim.token) {
        await this.safeStep('mapBox.rollbackHostClaim', () => this.hosts.release(host, ctx.orgId, claim.token!));
      }
      if (err instanceof CasLostError) {
        throw new DomainError('not_verified', 'mapBox', { orgId: ctx.orgId, domainId: id }, 'domain released or re-bound concurrently — mapping rolled back');
      }
      if (err instanceof LeaseExpiredError) {
        // A DISTINCT, machine-readable category (codex): a caller must be able to tell "retry this, nothing changed"
        // from `not_verified`, which means the domain's state genuinely moved. Both are 409; only one is a retry.
        this.log.warn(`mapBox aborted — its host claim was gone, replaced, or past its lease org=${ctx.orgId} host=${host}`);
        throw new DomainError('claim_lease_expired', 'mapBox', { orgId: ctx.orgId, domainId: id }, 'the host claim was reclaimed or replaced before this request could commit — retry');
      }
      throw err;
    }
    if (publishedMap) this.events.emit(publishedMap); // committed — only now is it a fact
    const mapping: BoxMappingDoc = {
      _id: host, orgId: ctx.orgId, domainId: dom._id, sub: input.sub.toLowerCase(),
      boxAzureId, accountId: dom.accountId, enabled: true, mappingRevision: revision, createdAt: this.iso(),
    };
    await this.audit.append(ctx, { actorUserId: ctx.userId, action: 'box-mapped', detail: host });
    return { host, sub: mapping.sub, boxAzureId, accountId: dom.accountId, enabled: true, mappingRevision: revision };
  }

  /**
   * UI-F-008 — the wake address a create asks for, as ONE idempotent rule over `mapBox` (which stays untouched and keeps every
   * guard: verified domain, box in this org and account, LDH sub, the global host claim, the domain CAS, the transaction, the
   * outbox event, the audit row). Always the CALLER's `ctx`, so the caller's own rights decide.
   *
   *  1. Read the mapping of `<sub>.<domain>` in this org. It already maps THIS box → answered, `mapBox` is not called (a replay,
   *     or a first attempt that crashed after mapping, never makes a second mapping or a false `host-taken` for its own host).
   *  2. Otherwise `mapBox`.
   *  3. On ANY error from `mapBox`, read again before naming a reason: `mapBox` can commit and then fail (its audit append runs
   *     after the commit), and a concurrent replay can win. Maps this box → answered; maps another box → `host-taken`; the read
   *     itself fails → `unconfirmed` (never "not mapped" without having read); otherwise the error's category is named.
   */
  async ensureBoxAddress(ctx: OrgContext, domainId: string, sub: string, boxAzureId: string): Promise<BoxAddressOutcome> {
    const t0 = this.cfg.now();
    const tag = `org=${ctx.orgId} domain=${domainId} sub=${sub}`;
    this.log.debug(`ensureBoxAddress start ${tag} box=${boxAzureId}`);
    try {
      const before = await this.readHostMapping(ctx, domainId, sub);
      if (before?.mapping && before.mapping.domainId === domainId && before.mapping.boxAzureId === boxAzureId) {
        this.log.debug(`ensureBoxAddress already mapped ${tag} host=${before.host} ms=${this.cfg.now() - t0}`);
        return { ok: true, host: before.host };
      }
    } catch (err) {
      // Not a verdict: mapBox below decides, and its failure is re-read before any reason is named.
      this.log.warn(`ensureBoxAddress pre-read failed ${tag}: ${(err as Error).message} — mapping anyway`);
    }
    try {
      const mapped = await this.mapBox(ctx, domainId, { sub, boxAzureId });
      this.log.debug(`ensureBoxAddress mapped ${tag} host=${mapped.host} ms=${this.cfg.now() - t0}`);
      return { ok: true, host: mapped.host };
    } catch (mapErr) {
      const cause = causeOf(mapErr);
      let after: { host: string; mapping: BoxMappingDoc | null } | null;
      try {
        after = await this.readHostMapping(ctx, domainId, sub);
      } catch (readErr) {
        this.log.error(`ensureBoxAddress unconfirmed ${tag}: mapBox failed (${cause}) and the read-back failed (${(readErr as Error).message}) ms=${this.cfg.now() - t0}`);
        return { ok: false, reason: 'unconfirmed' };
      }
      if (after?.mapping && after.mapping.domainId === domainId && after.mapping.boxAzureId === boxAzureId) {
        // committed despite the error (e.g. the audit append after the commit failed, or a concurrent replay won)
        this.log.warn(`ensureBoxAddress mapped despite mapBox error ${tag} host=${after.host} (${cause}) ms=${this.cfg.now() - t0}`);
        return { ok: true, host: after.host };
      }
      const reason = after?.mapping ? 'host-taken' : addressReasonOf(mapErr);
      this.log.error(`ensureBoxAddress not mapped ${tag} reason=${reason} (${cause}) ms=${this.cfg.now() - t0}`);
      return { ok: false, reason };
    }
  }

  /**
   * The mapping of `<sub>.<domain>` in the caller's org, or null when no such host can exist here (a sub that is not one LDH label,
   * a malformed id, a domain not in this org or released). Throws only when the store itself fails.
   */
  private async readHostMapping(ctx: OrgContext, domainId: string, sub: string): Promise<{ host: string; mapping: BoxMappingDoc | null } | null> {
    if (!isCanonicalSub(sub) || !/^[A-Za-z0-9]+$/.test(domainId)) return null;
    const repo = this.store.for(ctx.orgId);
    const dom = await repo.domains().findOne({ _id: domainId });
    if (!dom || dom.ownership === 'released') return null;
    const host = canonicalizeHost(sub, dom.domain);
    return { host, mapping: await repo.boxMappings().findOne({ _id: host }) };
  }

  // ── unmap a box: $inc host-revision + emit box-unmapped (design §4.4) ────────────────────────────────────────
  async unmapBox(ctx: OrgContext, id: string, host: string): Promise<void> {
    const repo = this.store.for(ctx.orgId);
    const dom = await this.requireDomain(ctx, id);
    const canonical = this.canonical(host, 'unmapBox', ctx, /*asHost*/ true);
    const mapping = await repo.boxMappings().findOne({ _id: canonical });
    if (!mapping || mapping.domainId !== dom._id) {
      /**
       * NO IN-BAND ORPHAN RECOVERY (removed U6-r10, and the removal is the point).
       *
       * A claim can outlive its mapping — the claim is released after the tenant commit, so a crash in that window
       * leaves one — and an earlier version repaired it here: read the claim, confirm no mapping, release. That repair
       * CANNOT be made race-free from this side. A concurrent map rotates the claim before our read, so we read the
       * newcomer's token and delete the claim its mapping is about to depend on: the repair destroys live state to fix
       * dead state. Calling it "self-healing" was wrong, and so was reporting "recovered" when compare-and-delete had
       * returned false.
       *
       * Reclaiming an orphan is the SWEEPER's job, and it needs more than age. `claimedAt` alone cannot establish
       * that a claim is dead: a `mapBox` could claim, stall past any threshold, and resume after the sweeper deleted
       * the claim — committing a mapping with no global slot behind it.
       *
       * SO BOTH SIDES ARE FENCED, and both halves now EXIST (built 2026-07-27; this note previously said "neither
       * exists yet", and also claimed they share "one clock" — they do not, which is exactly why the residual on
       * `CLAIM_LEASE_MS` is stated in terms of clock OFFSET): `mapBox` commits only while its claim is present,
       * carries our token, matches this org and domain, and is inside `CLAIM_LEASE_MS`,
       * and `HostClaimSweeperService` reclaims only claims older than `CLAIM_LEASE_MS + CLAIM_LEASE_SKEW_MS` with no
       * mapping behind them, by compare-and-delete. A rule the sweeper alone honoured would leave the identical
       * stall-then-resume race, which is why the producer is fenced too.
       *
       * The residual a lease cannot remove — a producer frozen longer than the SKEW between its check and its commit
       * — is documented on `CLAIM_LEASE_MS`.
       */
      const orphan = await this.hosts.findByHost(canonical);
      if (orphan && orphan.orgId === ctx.orgId && orphan.domainId === dom._id) {
        this.log.warn(`host claim outlives its mapping — left for the sweeper org=${ctx.orgId} host=${canonical}`);
      }
      throw new DomainError('cross_org', 'unmapBox', { orgId: ctx.orgId, host: canonical }, 'host not in this domain');
    }
    const revision = await this.bumpHostRevision(ctx, canonical); // survives the delete (codex-r3)
    /**
     * ATOMIC (U6-O1b): the mapping delete and its `domain.box-unmapped.v1` row commit together, so a crash between
     * them can no longer delete the mapping while losing the event that tells the data plane to stop routing.
     *
     * THE DELETE IS CAS'd ON THE REVISION WE READ (codex U6-r7). Filtering by `_id` alone allowed a STALE unmap to
     * delete a DIFFERENT mapping: read the mapping → another caller unmaps and a fresh `mapBox` recreates the same
     * host → we resume and delete the NEW mapping, then emit an older revision. Pinning `mappingRevision` makes that
     * a no-op instead: `deletedCount === 0` means the mapping we read is no longer the one on disk, so nothing is
     * deleted and no event is emitted. NOT "changes nothing" (the earlier wording, corrected U6-r8): `bumpHostRevision`
     * ran BEFORE the transaction and has already committed, so a rejected unmap still advances that counter. It is a
     * monotonic revision with no meaning beyond ordering — a gap in it is harmless — but the sentence claiming a clean
     * no-op was false.
     *
     * FOUR things stay outside, each for its own reason (the note used to say "two" and list half of them — codex U6-r13):
     *  · the GLOBAL host claim release — the cross-tenant barrier, excluded by the same rule as the domain registry in
     *    `verify`. It runs AFTER the commit so the shared slot is given up only once the tenant state that stopped
     *    using it is durable. That ordering trades one failure window for another rather than removing it: a crash
     *    between them leaves a held claim with no mapping. Calling it "strictly safer" (the previous wording) was
     *    wrong, and so is any suggestion that this path repairs it — the in-band repair was REMOVED (see above),
     *    because it could delete a claim a concurrent map was about to depend on. The orphan is the sweeper's;
     *    `claimedAt` records the age that sweeper will need, though age alone is not enough to reclaim safely (see the
     *    fencing note above).
     *  · the host-revision bump — a monotonic counter that deliberately survives the delete; nothing reads it
     *    transactionally, and including it would buy nothing.
     *  · the diagnostic-buffer publish — it happens AFTER the commit, because an aborted or retried transaction must
     *    not publish an event for work that never landed (U6-O1/r7).
     *  · the audit append — an audit row for work that rolled back would be wrong.
     */
    let publishedUnmap: DomainEventV1 | null = null;
    await this.store.transact(async (session) => {
      publishedUnmap = null; // a retry must not carry a previous attempt's event forward
      const gone = await repo.boxMappings().deleteOne({ _id: canonical, mappingRevision: mapping.mappingRevision } as never, { session });
      if (gone.deletedCount !== 1) throw new CasLostError();
      publishedUnmap = await this.emit(
        ctx,
        {
          type: 'domain.box-unmapped.v1', eventId: this.eventId(), orgId: ctx.orgId, domainId: dom._id,
          ownershipEpoch: dom.ownershipEpoch, mappingRevision: revision, host: canonical,
          correlationId: dom.correlationId ?? this.eventId(), at: this.iso(),
        },
        session,
      );
    }).catch((err) => {
      if (err instanceof CasLostError) {
        throw new DomainError('cross_org', 'unmapBox', { orgId: ctx.orgId, host: canonical }, 'mapping changed concurrently — nothing was unmapped');
      }
      throw err;
    });
    /**
     * Release the claim with the token BOUND TO THE MAPPING WE JUST DELETED (codex U6-r10).
     *
     * The previous version re-read the claim here and released whatever token it found. That is racy in the one way
     * that matters: a concurrent re-map rotates the claim BEFORE this read, so we read the newcomer's token and delete
     * the claim its mapping is about to depend on. The mapping's own `claimToken` is the generation this unmap is
     * entitled to remove; if the claim has moved on, compare-and-delete makes this a silent no-op, which is correct.
     *
     * A mapping written before this field existed has no token; there is nothing safe to release, so it is left for
     * the sweeper rather than guessed at.
     */
    if (mapping.claimToken) {
      await this.hosts.release(canonical, ctx.orgId, mapping.claimToken);
    } else {
      this.log.warn(`unmap left the host claim for the sweeper (no bound claim token) org=${ctx.orgId} host=${canonical}`);
    }
    if (publishedUnmap) this.events.emit(publishedUnmap); // committed — only now is it a fact
    await this.audit.append(ctx, { actorUserId: ctx.userId, action: 'box-unmapped', detail: canonical });
  }

  /**
   * UI-F-011 — a deleted box gives up every host mapped to it in the caller's org, each through `unmapBox` (untouched): the
   * mapping delete and its `domain.box-unmapped.v1` row commit together, the global host claim is released and the unmap is
   * audited, with the CALLER's `ctx` (the delete's). Called only after the box's record is gone, so a re-create of the same name
   * can map the host again instead of meeting `host-taken`.
   *
   * Each host is tried on its own: one failure is logged and answered in `failed`, and the others still go. Never throws for a
   * failed unmap — the delete it follows has already happened. `boxAzureId` is matched exactly, as `mapBox` stored it (the
   * box row's own `azureId`).
   *
   * A box row that still carries this `azureId` in the org means the address belongs to a LIVE box (a live box's ARM id is its
   * name, so a re-create of the same name between the delete and this call, or a Resume of a delete whose row went long ago,
   * reaches the new box's id): nothing is unmapped then, because `mapBox` would accept that mapping today.
   */
  async releaseBoxAddresses(ctx: OrgContext, boxAzureId: string): Promise<{ released: string[]; failed: Array<{ host: string; reason: string }> }> {
    const t0 = this.cfg.now();
    const tag = `org=${ctx.orgId} box=${boxAzureId}`;
    this.log.debug(`releaseBoxAddresses start ${tag}`);
    if (await this.vms.getByAzureId(ctx, boxAzureId)) {
      this.log.warn(`releaseBoxAddresses skipped ${tag}: a box with this id is in the org again, so its addresses are its own ms=${this.cfg.now() - t0}`);
      return { released: [], failed: [] };
    }
    const mappings = await this.store.for(ctx.orgId).boxMappings().find({ boxAzureId }).toArray();
    const released: string[] = [];
    const failed: Array<{ host: string; reason: string }> = [];
    for (const m of mappings) {
      try {
        await this.unmapBox(ctx, m.domainId, m._id);
        released.push(m._id);
      } catch (err) {
        const reason = causeOf(err);
        this.log.error(`releaseBoxAddresses could not unmap ${tag} domain=${m.domainId} host=${m._id}: ${reason}`);
        failed.push({ host: m._id, reason });
      }
    }
    this.log.debug(`releaseBoxAddresses done ${tag} released=${released.length} failed=${failed.length} ms=${this.cfg.now() - t0}`);
    return { released, failed };
  }

  // ── the scoped DNS-credential INSTRUCTION — NO secret echoed (design §5) ──────────────────────────────────────
  async dnsCredential(ctx: OrgContext, id: string): Promise<DnsCredentialInstructionV1> {
    const dom = await this.requireDomain(ctx, id);
    const reverify = reverifyRecordName(dom.domain, dom.nameGeneration ?? 1);
    const routingRecord = dom.apexKind === 'apex' ? dom.domain : `*.${dom.domain}`;
    return {
      domain: dom.domain,
      scopeA: {
        acmeChallengeRecord: `_acme-challenge.${dom.domain}`,
        reverifyRecord: reverify,
        delegationMode: 'cname-delegation',
        note: `Delegate _acme-challenge to a zone your connector controls; publish ${reverify.split('.')[0]} as a DIRECT TXT in this domain's authoritative zone (no off-zone CNAME).`,
      },
      scopeB: {
        routingRecord,
        recordType: dom.dns.recordType,
        target: this.cfg.activatorTarget,
        note: dom.apexKind === 'apex'
          ? 'Apex cannot CNAME — create an ALIAS/A record to the activator (a one-time customer DNS change).'
          : 'Create a CNAME for the wildcard to the activator (a one-time customer DNS change).',
      },
    };
  }

  // ── release: cascade + global release + monotonic kill-switch (design §4.6) ──────────────────────────────────
  async release(ctx: OrgContext, id: string): Promise<void> {
    const repo = this.store.for(ctx.orgId);
    const dom = await this.requireDomain(ctx, id);
    const epoch = dom.ownershipEpoch + 1;
    const at = this.iso();

    // (i) set the per-org doc to the RELEASED tombstone + bump the epoch, (ii) write the release event to the outbox
    // + emit it (the relay is modeled inline) — these two are the security-critical atomic pair (design §4.6 a′).
    // CAS-guard the tombstone on the epoch we READ (codex): if a concurrent verify/release already advanced the doc,
    // our stale-epoch write must NOT clobber it (no contradictory state, no event at a stale epoch). A lost CAS means
    // the other operation won the race — release is idempotent, so we stop here without emitting a stale tombstone.
    // ATOMIC (U6-O1b): the tombstone and its `domain.unverified.v1` row commit together. Structurally the same case as
    // `verify` — a CAS-guarded write on a tenant collection plus the outbox row — so the same treatment applies. The
    // cascade below stays OUTSIDE deliberately: it is best-effort across several stores (§3.2), and a failure there
    // must not roll back a tombstone that is already the correct state.
    let casLost = false;
    let publishedRel: DomainEventV1 | null = null;
    await this.store.transact(async (session) => {
      publishedRel = null; // a retry must not carry a previous attempt's event forward
      const tomb = await repo.domains().updateOne(
        { _id: dom._id, ownershipEpoch: dom.ownershipEpoch } as never,
        { $set: { ownership: 'released', ownershipEpoch: epoch, releasedAt: at } },
        { session },
      );
      if (tomb.matchedCount !== 1) {
        casLost = true;
        return; // nothing was written, so committing an empty transaction is correct — there is nothing to abort
      }
      publishedRel = await this.emit(
        ctx,
        {
          type: 'domain.unverified.v1', eventId: this.eventId(), orgId: ctx.orgId, domainId: dom._id, domain: dom.domain,
          ownershipEpoch: epoch, reason: 'released', correlationId: dom.correlationId ?? this.eventId(), at,
        },
        session,
      );
    });
    if (casLost) {
      this.log.debug(`release no-op (concurrent state change) org=${ctx.orgId} domain=${dom.domain}`);
      return; // a concurrent verify/release advanced the epoch — the winner owns the resulting state
    }
    if (publishedRel) this.events.emit(publishedRel); // committed — only now is it a fact

    // (iii) + (iv) the cascade, as ONE idempotent operation that a sweeper can finish if this process cannot.
    const cleaned = await this.completeRelease(ctx.orgId, dom);
    if (!cleaned) this.log.warn(`release cascade incomplete — left for the release-residue sweeper org=${ctx.orgId} domain=${dom.domain}`);
    await this.audit.append(ctx, { actorUserId: ctx.userId, action: 'domain-claim-released', detail: dom.domain });
    this.log.log(`domain released org=${ctx.orgId} domain=${dom.domain} epoch=${epoch}`);
  }

  /**
   * THE RELEASE CASCADE — everything a released domain leaves in other stores — as ONE idempotent operation.
   *
   * `release` runs it right after the tombstone commits. It is best-effort across several stores (§3.2), and until
   * 2026-09-19 a crash part-way, or one failed step, left the rest behind for good: nothing ever ran it again (U6-R7
   * residue). It is now also run by `ReleaseResidueSweeperService` for any tombstone not yet marked complete, so it
   * must be safe to run twice, concurrently, and after a partial earlier run. Every write below is conditional on
   * the state it read, which is what makes that true.
   *
   * Returns true, and stamps `releaseCleanedAt`, only when EVERY step succeeded.
   */
  async completeRelease(orgId: string, dom: DomainDoc): Promise<boolean> {
    const repo = this.store.for(orgId);
    let ok = true;
    const mappings = await repo.boxMappings().find({ domainId: dom._id }).toArray();
    for (const m of mappings) {
      /**
       * THE MAPPING FIRST, THEN ITS CLAIM — this ran the other way round until 2026-09-19.
       *
       * Claim first meant a crash between the two left a mapping with NO global host claim: invisible to the host
       * sweeper (it looks for claims without mappings, not the reverse), and a free host another org could then map —
       * the conflicting-ownership state `CLAIM_LEASE_MS`'s residual warns about. Mapping first leaves the opposite: a
       * claim with no mapping, which `HostClaimSweeperService` reclaims. So the claim is given up only once the mapping
       * is gone, and never while a failed delete leaves the mapping in place.
       *
       * Both writes are pinned to what we read: the delete to the mapping's revision, the release to the claim
       * generation bound to THAT mapping (codex U6-r10) — a concurrent re-map is neither deleted nor stripped.
       */
      const deleted = await this.safeStep('release.mapping', () => repo.boxMappings().deleteOne({ _id: m._id, mappingRevision: m.mappingRevision } as never));
      if (!deleted) { ok = false; continue; }
      if (m.claimToken) ok = (await this.safeStep('release.host', () => this.hosts.release(m._id, orgId, m.claimToken!))) && ok;
    }
    ok = (await this.safeStep('release.challenges', () => repo.challenges().deleteMany({ domainId: dom._id }))) && ok;
    // EVERY order, not one: this was an `updateOne({ domainId })`, which superseded whichever order it found first and
    // left the rest — an installed certificate and its open renewal, say — still live for a released domain.
    ok = (await this.safeStep('release.certOrders', async () => {
      const orders = await repo.certOrders().find({ domainId: dom._id }).toArray();
      for (const o of orders) {
        if (o.state === 'superseded') continue;
        await repo.certOrders().updateOne({ _id: o._id, state: o.state } as never, { $set: { state: 'superseded' } });
      }
    })) && ok;
    /**
     * The global domain slot LAST, so the freed slot is not re-locked by a sweeper — and only if this org has no newer
     * LIVE document for the same name. The slot carries the org, not the domain document, so without that check a late
     * run of this cascade (the sweeper's, or a slow request's) would free the slot a RE-REGISTERED domain now holds.
     *
     * The read order matters: slot first, then the live check. `verify` claims the slot BEFORE it flips the document,
     * so a newer verify that claimed first is seen here as a live (`verifying`) document and the slot is kept; one that
     * claims after our read rotates the token, and the compare-and-delete below becomes a no-op.
     *
     * Known residue, stated rather than implied away: while this org's only live document for the name is still
     * `verifying`, a slot left from the released one is KEPT. That verify adopts it (same org → `existing`), and that
     * document's own release frees it; if it stays `verifying` forever, the slot stays with it.
     */
    ok = (await this.safeStep('release.globalClaim', async () => {
      const slot = await this.registry.findByDomain(dom.domain);
      if (!slot?.token || slot.orgId !== orgId) return;
      const newer = await repo.domains().findOne({ domain: dom.domain, ownership: { $in: [...LIVE_DOMAIN_OWNERSHIP] } });
      if (newer) return;
      await this.registry.release(dom.domain, orgId, slot.token);
    })) && ok;
    if (!ok) return false;
    return this.safeStep('release.markComplete', () =>
      repo.domains().updateOne({ _id: dom._id, ownership: 'released' } as never, { $set: { releaseCleanedAt: this.iso() } }),
    );
  }

  // ── cert SAN desired-state (the pure decision surfaced for the order; the live order is GATE-D) ──────────────
  async certPlan(ctx: OrgContext, id: string): Promise<{ sans: string[] }> {
    const dom = await this.requireDomain(ctx, id);
    if (dom.ownership !== 'verified') throw new DomainError('not_verified', 'certPlan', { orgId: ctx.orgId, domainId: id });
    return { sans: computeSans(dom.domain, dom.apexKind) };
  }

  // ── helpers ───────────────────────────────────────────────────────────────────────────────────────────────
  /** Resolve a domain WITHIN the caller's org — a cross-org id is simply not here → cross_org (404, IDOR closed). */
  private async requireDomain(ctx: OrgContext, id: string): Promise<DomainDoc> {
    if (typeof id !== 'string' || !/^[A-Za-z0-9]+$/.test(id)) {
      throw new DomainError('cross_org', 'lookup', { orgId: ctx.orgId }, 'malformed id');
    }
    const dom = await this.store.for(ctx.orgId).domains().findOne({ _id: id });
    if (!dom || dom.ownership === 'released') throw new DomainError('cross_org', 'lookup', { orgId: ctx.orgId, domainId: id }, 'not in this org');
    return dom;
  }

  /** Atomically $inc the durable per-host revision counter (survives unmap/release — codex-r3). */
  private async bumpHostRevision(ctx: OrgContext, host: string, session?: unknown): Promise<number> {
    const repo = this.store.for(ctx.orgId);
    const opts = session ? { session } : undefined;
    await repo.hostRevisions().updateOne(
      { _id: host } as never,
      { $inc: { revision: 1 }, $set: { lastTouchedAt: this.iso(), orgId: ctx.orgId } as never, $setOnInsert: { _id: host } as never },
      { upsert: true, ...(session ? { session } : {}) },
    );
    const row = await repo.hostRevisions().findOne({ _id: host }, opts);
    return row?.revision ?? 1;
  }

  /**
   * Write the event to the durable outbox, then hand it to the in-process DIAGNOSTIC buffer.
   *
   * A `session` joins this write to the caller's transaction, which is what makes the state change and its outbox row
   * ATOMIC (U6-O1): without it a crash between the two loses the event outright, and no relay can recover a row that
   * was never inserted. The in-process buffer hand-off deliberately stays OUTSIDE the transaction — it is a diagnostic
   * buffer, and making a commit depend on it would be backwards.
   *
   * U6 (2026-07-27): this used to mark the row `dispatched` right after `events.emit(...)`. Nothing consumes that
   * bus in production — `drain()`/`peek()` have no non-test callers — so the row claimed a delivery that never
   * happened. That is not merely cosmetic: when a REAL relay lands it will scan for `pending`, and every row this
   * code had already marked `dispatched` would be **silently skipped forever**. The row therefore stays `pending`
   * until something actually accepts it; `dispatched` is reserved for a relay acknowledgement (see OutboxDoc).
   */
  private async emit(ctx: OrgContext, event: DomainEventV1, session?: unknown): Promise<DomainEventV1 | null> {
    const row: OutboxDoc = { _id: event.eventId, orgId: ctx.orgId, type: event.type, payload: event, state: 'pending', createdAt: this.iso() };
    try {
      await this.store.for(ctx.orgId).outbox().insertOne(row, session ? { session } : undefined);
    } catch (err) {
      if (!isDuplicateKey(err)) throw err; // a duplicate eventId is a benign at-least-once no-op
      return null; // already recorded by an earlier attempt — nothing new to publish
    }
    // The buffer hand-off is NOT done here (codex U6-r7). It used to run inside the caller's transaction callback, so
    // an ABORTED or RETRIED transaction could publish an event for work that never committed, or publish it twice —
    // and the comment claiming it stayed "outside the transaction" was simply false. The caller now flushes the
    // returned event AFTER the commit, which is the only point at which the event is a fact.
    return event;
  }

  /**
   * The outbox backlog for one org: how many events are waiting, and how old the oldest is.
   *
   * WHY THIS EXISTS (U6/codex-r2). Removing the false `dispatched` write made the state truthful, but it also made
   * a pre-existing gap plain: nothing relays these rows, so every org's outbox grows forever. The wrong fix is a
   * reaper — deleting an unsent event turns a storage problem into silent event loss (§1.1). The right end state is
   * a relay with leases/retries that marks rows `dispatched` on broker acknowledgement, plus ageing out only
   * acknowledged rows; that is a feature, recorded in PLAN.md.
   *
   * What belongs HERE is the part that makes the gap non-silent (§3.7): an unbounded backlog nobody can see is the
   * failure mode, not the backlog itself. `oldestPendingAgeMs` is the number that matters — depth alone looks the
   * same whether events are flowing or the relay died three weeks ago.
   *
   * A PROBE WITH NO CALLER IS NOT OBSERVABILITY. That was the state this method shipped in for one round, and it
   * was the same self-deception as the `dispatched` flag it replaced. `OutboxBacklogWatcherService` is the caller;
   * it sweeps every active org on a timer and logs at warn past an age/depth threshold. It logs — there is no
   * alerting transport in this deployment, and saying "alerting" would be the next overclaim in the sequence.
   */
  async outboxBacklog(scope: TrustedOrgScope): Promise<{ pending: number; oldestPendingAgeMs: number | null }> {
    const outbox = this.store.for(scope.orgId).outbox();
    const pending = await outbox.countDocuments({ state: 'pending' });
    if (pending === 0) return { pending: 0, oldestPendingAgeMs: null };
    const [oldest] = await outbox.find({ state: 'pending' }).sort({ createdAt: 1 }).limit(1).toArray();
    const createdAtMs = oldest ? Date.parse(oldest.createdAt) : NaN;
    return {
      pending,
      // An unparseable timestamp reports `null` (unknown), never 0 — "no backlog age" and "the age is zero" are
      // opposite operational readings and must not collapse into the same number.
      oldestPendingAgeMs: Number.isFinite(createdAtMs) ? Math.max(0, Date.now() - createdAtMs) : null,
    };
  }


  /** A best-effort cascade step — logs its failure, never swallows it silently (§3.2/§1.2). */
  /** Run one best-effort step: a failure is LOGGED, never swallowed silently (§3.2), and reported to the caller. */
  private async safeStep(op: string, fn: () => Promise<unknown>): Promise<boolean> {
    try {
      await fn();
      return true;
    } catch (err) {
      this.log.error(`cascade step failed op=${op}: ${(err as Error).message}`);
      return false;
    }
  }

  private canonical(input: unknown, op: string, ctx: OrgContext, asHost = false): string {
    try {
      return asHost ? canonicalizeDomainAsHost(input) : canonicalizeDomain(input);
    } catch (err) {
      if (err instanceof CanonicalError) throw new DomainError('bad_domain', op, { orgId: ctx.orgId }, err.reason);
      throw err;
    }
  }

  private iso(): string { return new Date(this.cfg.now()).toISOString(); }
  private eventId(): string { return 'ev' + randomBytes(12).toString('hex'); }
}

// ── module-local pure helpers ──────────────────────────────────────────────────────────────────────────────────
/** UI-F-008: the create answer's reason for a `mapBox` error that the read-back did not explain (see `ensureBoxAddress`). */
/** A failure's cause for a log line: a DomainError's message is generic, its category and sanitized `detail` are what the log needs (never a secret). */
function causeOf(err: unknown): string {
  if (err instanceof DomainError) {
    const detail = (err as { detail?: string }).detail;
    return `${err.category}${detail ? `: ${detail}` : ''}`;
  }
  return `${(err as Error).name}: ${(err as Error).message}`;
}

function addressReasonOf(err: unknown): CreateBoxAddressNotMappedReasonV1 {
  if (!(err instanceof DomainError)) return 'failed';
  switch (err.category) {
    case 'bad_domain': return 'name-not-an-address'; // the machine name is not one LDH label (e.g. 64 characters)
    case 'host_taken': return 'host-taken';
    case 'not_verified': case 'cross_org': return 'domain-not-usable'; // not verified, not in this org/account, or not found
    default: return 'failed';
  }
}

function domainOf(input: { domain: string }): string { return input.domain; }

function safeApex(domain: string): 'apex' | 'subdomain' {
  return detectApexKind(domain);
}

/** A host (`<sub>.<domain>`) is canonicalized as a whole dotted name (lower, IDNA, LDH) without the registrable check. */
function canonicalizeDomainAsHost(input: unknown): string {
  // a fully-qualified host passes the same canonical grammar; reuse the domain canonicalizer (it accepts ≥2 labels).
  return canonicalizeDomain(input);
}

function toView(doc: DomainDoc, target: string | null): MtDomainV1 {
  return {
    id: doc._id,
    domain: doc.domain,
    accountId: doc.accountId,
    ownership: doc.ownership,
    apexKind: doc.apexKind,
    dns: { wildcardRecord: doc.dns.wildcardRecord, recordType: doc.dns.recordType, target },
    tls: { status: doc.tls.status, notAfter: doc.tls.notAfter ?? undefined, renewDueAt: doc.tls.renewDueAt ?? undefined },
    lastVerifiedAt: doc.lastVerifiedAt ?? undefined,
    reverifyDueAt: doc.reverifyDueAt ?? undefined,
    reverifyMode: doc.reverifyMode,
    binding: doc.ownership === 'verified' ? doc.accountId : null,
  };
}

// re-export the cert-order shape so the controller/integration can reference it without reaching into the store file
export type { CertOrderDoc };
