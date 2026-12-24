/**
 * UI-F-015 Part B step 5 — how often a live DNS check may run (plan review round 1, finding 3: a per-domain interval alone
 * does not bound total work, because an org-admin can register many names before proving any).
 *
 * - per org: one live check at a time (in-process — the api runs as ONE instance; a second instance would need a Mongo
 *   lease, recorded as plan risk R5) and at most `perOrgPerHour` checks per clock hour, counted in Mongo so the count holds
 *   across restarts and instances;
 * - per domain: at least `perDomainIntervalMs` between live checks, claimed atomically in Mongo.
 * Over a bound → `DomainError('check_rate_limited')` (HTTP 429). A refused check makes no DNS query.
 *
 * Collection `domain_dns_budget` (global registry namespace; ids carry the org id; rows expire through a TTL index on
 * `exp`). Holds counters and timestamps only — no domain data beyond the opaque domain id.
 */
import { Injectable, Logger } from '@nestjs/common';
import type { Collection } from 'mongodb';
import { MongoService } from '../../mongo/mongo.service';
import { DomainError } from './domain-errors';

export const DNS_BUDGET_COLL = 'domain_dns_budget';

interface BudgetDoc { _id: string; n?: number; last?: Date; exp: Date }

export interface DnsCheckBudgetLimits { perOrgPerHour: number; perDomainIntervalMs: number }
export const DEFAULT_DNS_BUDGET: DnsCheckBudgetLimits = { perOrgPerHour: 30, perDomainIntervalMs: 30_000 };

const HOUR_MS = 3_600_000;

@Injectable()
export class DnsCheckBudget {
  private readonly log = new Logger('DomainsDnsBudget');
  private readonly busy = new Set<string>();
  private indexed: Promise<void> | null = null;
  limits: DnsCheckBudgetLimits = DEFAULT_DNS_BUDGET;
  now: () => number = Date.now;

  constructor(private readonly mongo: MongoService) {}

  private coll(): Collection<BudgetDoc> {
    const c = this.mongo.registryCollection<BudgetDoc>(DNS_BUDGET_COLL);
    this.indexed ??= c.createIndex({ exp: 1 }, { expireAfterSeconds: 0 }).then(
      () => undefined,
      (e: unknown) => { this.indexed = null; this.log.warn(`TTL index on ${DNS_BUDGET_COLL} not created: ${(e as Error).message}`); },
    );
    return c;
  }

  /** Run one live check inside every bound, or refuse with 429 before any DNS query. */
  async run<T>(orgId: string, domainId: string, check: () => Promise<T>): Promise<T> {
    const ids = { orgId, domainId };
    if (this.busy.has(orgId)) throw new DomainError('check_rate_limited', 'verify', ids, 'another live check for this org is running');
    this.busy.add(orgId);
    try {
      const c = this.coll();
      const now = this.now();
      // per domain: the upsert matches only when the last check is old enough; a recent one makes the upsert try to insert
      // a second document with the same _id, and the duplicate-key error IS the "too soon" answer (atomic, no read-then-write)
      try {
        await c.updateOne(
          { _id: `d:${orgId}:${domainId}`, $or: [{ last: { $lt: new Date(now - this.limits.perDomainIntervalMs) } }, { last: { $exists: false } }] },
          { $set: { last: new Date(now), exp: new Date(now + HOUR_MS) } },
          { upsert: true },
        );
      } catch (e) {
        if ((e as { code?: number }).code === 11000) throw new DomainError('check_rate_limited', 'verify', ids, 'checked this domain less than the interval ago');
        throw e;
      }
      // per org per clock hour
      const bucket = Math.floor(now / HOUR_MS);
      const row = await c.findOneAndUpdate(
        { _id: `h:${orgId}:${bucket}` },
        { $inc: { n: 1 }, $setOnInsert: { exp: new Date((bucket + 2) * HOUR_MS) } },
        { upsert: true, returnDocument: 'after' },
      );
      const n = row?.n ?? 1;
      if (n > this.limits.perOrgPerHour) throw new DomainError('check_rate_limited', 'verify', ids, `org over ${this.limits.perOrgPerHour} live checks this hour`);
      return await check();
    } finally {
      this.busy.delete(orgId);
    }
  }
}
