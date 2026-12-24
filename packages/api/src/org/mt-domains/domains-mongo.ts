/**
 * Thin Mongo implementations of the two GLOBAL uniqueness registries (design §2) — the cross-org barriers. They are
 * injected with the NARROW `GlobalRegistryProvider` (G2, 2026-07-26): `registryCollection` refuses an `o_*` namespace,
 * so these registries cannot reach tenant data even by mistake. The global registries sit OUTSIDE per-org
 * isolation by design (cross-org uniqueness is their whole job), exactly like M5's `event_sources`/`event_dedupe`. The
 * uniqueness is a DATABASE INVARIANT (a unique `_id` index = the cross-process barrier), not an application scan.
 *
 * These are thin infra (the seams the service + unit tests depend on are the interfaces in `domains-store.ts`); the
 * GATE-C e2e exercises them against the real test DB. No secrets / no Azure data live here.
 */
import { Injectable } from '@nestjs/common';
import type { Collection } from 'mongodb';
import { type GlobalRegistryProvider } from '../org-store';
import { randomUUID } from 'node:crypto';
import {
  assertGlobalCollectionName,
  type DomainRegistry, type DomainRegistryDoc,
  type HostRegistryGlobal, type HostRegistryGlobalDoc,
  type ClaimResult, type ClaimToken,
} from './domains-store';

const DOMAIN_REGISTRY_COLL = assertGlobalCollectionName('domain_registry');
const HOST_REGISTRY_COLL = assertGlobalCollectionName('host_registry_global');

function isDuplicateKey(err: unknown): boolean {
  return (err as { code?: number } | null)?.code === 11000;
}

@Injectable()
export class MongoDomainRegistry implements DomainRegistry {
  constructor(private readonly mongo: GlobalRegistryProvider) {}
  private coll(): Collection<DomainRegistryDoc> {
    return this.mongo.registryCollection<DomainRegistryDoc>(DOMAIN_REGISTRY_COLL);
  }
  async tryClaim(domain: string, orgId: string, accountId: string, verifiedAt: string): Promise<ClaimResult> {
    // the unique `_id` insert is the cross-org barrier (acquired at VERIFY on proven control — design §4.1)
    const token = randomUUID();
    try {
      await this.coll().insertOne({ _id: domain, orgId, accountId, state: 'verified', verifiedAt, reclaimableAfter: null, token } as never);
      return { outcome: 'created', token };
    } catch (err) {
      if (!isDuplicateKey(err)) throw err;
      /**
       * ONE atomic conditional write — no read-then-decide (codex U6-r9). The previous version read the row, saw it
       * was ours, and then wrote: between those two round-trips this org can release the slot and ANOTHER org can
       * claim it, so the decision was made on a stale snapshot. A filtered `updateOne` cannot be fooled that way:
       * `matchedCount` is the answer, and the rotated token is what the caller may later release.
       */
      const refreshed = await this.coll().updateOne(
        { _id: domain, orgId } as never,
        { $set: { state: 'verified', accountId, verifiedAt, reclaimableAfter: null, token } } as never,
      );
      // a foreign-owned (or past-grace reclaimable) slot is NOT claimed here — the sweeper releases it first (§4.6)
      return refreshed.matchedCount === 1 ? { outcome: 'existing', token } : { outcome: 'taken' };
    }
  }
  findByDomain(domain: string): Promise<DomainRegistryDoc | null> {
    return this.coll().findOne({ _id: domain } as never) as Promise<DomainRegistryDoc | null>;
  }
  async setReclaimable(domain: string, orgId: string, reclaimableAfter: string): Promise<boolean> {
    const r = await this.coll().updateOne({ _id: domain, orgId } as never, { $set: { state: 'reclaimable', reclaimableAfter } } as never);
    return r.matchedCount === 1;
  }
  async clearReclaimable(domain: string, orgId: string): Promise<boolean> {
    const r = await this.coll().updateOne({ _id: domain, orgId } as never, { $set: { state: 'verified', reclaimableAfter: null } } as never);
    return r.matchedCount === 1;
  }
  async release(domain: string, orgId: string, token: ClaimToken): Promise<boolean> {
    // COMPARE-AND-DELETE: a stale holder's token no longer matches, so its release is a silent no-op (codex U6-r9).
    const r = await this.coll().deleteOne({ _id: domain, orgId, token } as never);
    return r.deletedCount === 1;
  }
}

@Injectable()
export class MongoHostRegistryGlobal implements HostRegistryGlobal {
  constructor(private readonly mongo: GlobalRegistryProvider) {}
  private coll(): Collection<HostRegistryGlobalDoc> {
    return this.mongo.registryCollection<HostRegistryGlobalDoc>(HOST_REGISTRY_COLL);
  }
  async tryClaim(host: string, orgId: string, domainId: string): Promise<ClaimResult> {
    const token = randomUUID();
    try {
      await this.coll().insertOne({ _id: host, orgId, domainId, token, claimedAt: new Date().toISOString() } as never);
      return { outcome: 'created', token };
    } catch (err) {
      if (!isDuplicateKey(err)) throw err;
      /**
       * Idempotent for the same org AND the same domain, decided by ONE conditional write (codex U6-r9). Reading the
       * row first and reporting `existing` from that snapshot was an ABA: the row could be released and re-claimed by
       * a FOREIGN org in between, and the caller would then commit believing it held the slot.
       *
       * The `domainId` filter is part of the identity: a host claimed by this org for a DIFFERENT domain is not ours
       * to reuse — letting one domain ride another's claim would make an unmap of the first pull the slot out from
       * under the second's live route.
       */
      const rotated = await this.coll().updateOne({ _id: host, orgId, domainId } as never, { $set: { token, claimedAt: new Date().toISOString() } } as never);
      return rotated.matchedCount === 1 ? { outcome: 'existing', token } : { outcome: 'taken' };
    }
  }
  findByHost(host: string): Promise<HostRegistryGlobalDoc | null> {
    return this.coll().findOne({ _id: host } as never) as Promise<HostRegistryGlobalDoc | null>;
  }
  async release(host: string, orgId: string, token: ClaimToken): Promise<boolean> {
    // COMPARE-AND-DELETE: a stale holder's token no longer matches, so its release is a silent no-op (codex U6-r9).
    const r = await this.coll().deleteOne({ _id: host, orgId, token } as never);
    return r.deletedCount === 1;
  }
  listStale(claimedBeforeIso: string, limit: number, afterId?: string): Promise<HostRegistryGlobalDoc[]> {
    // `$lt` on a string ISO-8601 timestamp is a correct chronological compare (fixed-width, UTC, zero-padded), and a
    // claim with NO `claimedAt` is excluded by the operator itself — which is the required behaviour, not an accident.
    // Sorted by `_id` and resumed after the caller's cursor, so a bounded pass cannot revisit the same page forever.
    const filter: Record<string, unknown> = { claimedAt: { $lt: claimedBeforeIso } };
    if (afterId !== undefined) filter._id = { $gt: afterId };
    return this.coll()
      .find(filter as never)
      .sort({ _id: 1 } as never)
      .limit(limit)
      .toArray() as Promise<HostRegistryGlobalDoc[]>;
  }
}
