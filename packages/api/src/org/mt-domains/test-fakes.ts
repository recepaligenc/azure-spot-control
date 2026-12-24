/**
 * In-memory fakes for the Domains store seam + the two global registries + the resolver + a recording event sink —
 * so MtDomainsService is unit-testable WITHOUT standing Mongo (the mt-events / mt-idle spec pattern). NOT a spec file
 * (no `.spec.ts`) so jest doesn't run it as an empty suite; imported by the service/controller specs.
 *
 * The fakes model the SAME isolation the real seams enforce: a per-org collection map keyed by orgId (a foreign org
 * id reaches a DIFFERENT map — cross-org reads are impossible), and the globals are a single shared map keyed by the
 * unique `_id` (the cross-org barrier).
 */
import type {
  DomainsCollection,
  DomainsFilter,
  DomainsOrgRepo,
  DomainsStore,
  DomainRegistry,
  DomainRegistryDoc,
  HostRegistryGlobal,
  HostRegistryGlobalDoc,
  DomainDoc,
  DomainChallengeDoc,
  BoxMappingDoc,
  HostRevisionDoc,
  CertOrderDoc,
  OutboxDoc,
  ClaimResult,
} from './domains-store';
import type { DnsResolver, ResolverAnswer } from './ports';
import type { CaaRecord } from './cert-decision';
import { ForbiddenException } from '@nestjs/common';

/** A tiny in-memory collection that supports the narrow operator subset the repos use ($ne / equality on _id+fields). */
export class FakeCollection<T extends { _id: string }> implements DomainsCollection<T> {
  readonly docs = new Map<string, T>();

  private match(doc: T, filter: DomainsFilter<T>): boolean {
    for (const [k, cond] of Object.entries(filter)) {
      const v = (doc as Record<string, unknown>)[k];
      if (cond && typeof cond === 'object' && !Array.isArray(cond)) {
        const c = cond as Record<string, unknown>;
        if ('$ne' in c && v === c.$ne) return false;
        if ('$lt' in c && !(typeof v === 'number' && typeof c.$lt === 'number' && v < c.$lt)) return false;
        if ('$in' in c && Array.isArray(c.$in) && !c.$in.includes(v)) return false;
        if (!('$ne' in c) && !('$lt' in c) && !('$in' in c)) {
          // unknown operator object — treat as no-match guard
          return false;
        }
      } else if (v !== cond) {
        return false;
      }
    }
    return true;
  }

  // The fake ignores `options.session`: it has no transaction semantics to model, and pretending otherwise would be
  // worse than not modelling it — a unit test would then "prove" an atomicity the fake invented. Atomicity is proven
  // against a real replica set in the e2e suite instead.
  findOne(filter: DomainsFilter<T>, _options?: unknown): Promise<T | null> {
    for (const doc of this.docs.values()) if (this.match(doc, filter)) return Promise.resolve(doc);
    return Promise.resolve(null);
  }
  find(filter: DomainsFilter<T>) {
    const out = [...this.docs.values()].filter((d) => this.match(d, filter));
    // Faithful enough for the outbox backlog probe: a real `sort().limit()` over the matched set, so a test that
    // asserts "the OLDEST pending row" is actually exercising ordering rather than insertion order (which would
    // pass by accident and hide an inverted sort).
    const sort = (spec: Record<string, 1 | -1>) => {
      const [key, dir] = Object.entries(spec)[0] ?? ['_id', 1];
      const sorted = [...out].sort((a, b) => {
        const av = (a as Record<string, unknown>)[key];
        const bv = (b as Record<string, unknown>)[key];
        if (av === bv) return 0;
        return ((av as never) < (bv as never) ? -1 : 1) * dir;
      });
      return { limit: (n: number) => ({ toArray: () => Promise.resolve(sorted.slice(0, n)) }), toArray: () => Promise.resolve(sorted) };
    };
    return { toArray: () => Promise.resolve(out), sort };
  }
  countDocuments(filter: DomainsFilter<T>): Promise<number> {
    return Promise.resolve([...this.docs.values()].filter((d) => this.match(d, filter)).length);
  }
  insertOne(doc: T, _options?: unknown): Promise<unknown> {
    if (this.docs.has(doc._id)) {
      const err = new Error('E11000 duplicate key') as Error & { code: number };
      err.code = 11000;
      return Promise.reject(err);
    }
    this.docs.set(doc._id, { ...doc });
    return Promise.resolve({});
  }
  updateOne(filter: DomainsFilter<T>, update: Record<string, unknown>, options?: { upsert?: boolean; session?: unknown }) {
    let target: T | undefined;
    for (const doc of this.docs.values()) if (this.match(doc, filter)) { target = doc; break; }
    const set = (update.$set ?? {}) as Partial<T>;
    const inc = (update.$inc ?? {}) as Record<string, number>;
    if (!target) {
      if (options?.upsert) {
        const id = (filter._id as string) ?? 'gen' + this.docs.size;
        const created = { _id: id, ...(update.$setOnInsert ?? {}), ...set } as T;
        this.docs.set(created._id, created);
        return Promise.resolve({ matchedCount: 0, upsertedCount: 1 });
      }
      return Promise.resolve({ matchedCount: 0 });
    }
    Object.assign(target, set);
    const rec = target as unknown as Record<string, number>;
    for (const [k, n] of Object.entries(inc)) rec[k] = (rec[k] ?? 0) + n;
    return Promise.resolve({ matchedCount: 1, modifiedCount: 1 });
  }
  deleteOne(filter: DomainsFilter<T>, _options?: unknown) {
    for (const doc of this.docs.values()) if (this.match(doc, filter)) { this.docs.delete(doc._id); return Promise.resolve({ deletedCount: 1 }); }
    return Promise.resolve({ deletedCount: 0 });
  }
  deleteMany(filter: DomainsFilter<T>) {
    let n = 0;
    for (const doc of [...this.docs.values()]) if (this.match(doc, filter)) { this.docs.delete(doc._id); n++; }
    return Promise.resolve({ deletedCount: n });
  }
}

class FakeOrgRepo implements DomainsOrgRepo {
  readonly _domains = new FakeCollection<DomainDoc>();
  readonly _challenges = new FakeCollection<DomainChallengeDoc>();
  readonly _boxMappings = new FakeCollection<BoxMappingDoc>();
  readonly _hostRevisions = new FakeCollection<HostRevisionDoc>();
  readonly _certOrders = new FakeCollection<CertOrderDoc>();
  readonly _outbox = new FakeCollection<OutboxDoc>();
  constructor(readonly orgId: string) {}
  domains() { return this._domains; }
  challenges() { return this._challenges; }
  boxMappings() { return this._boxMappings; }
  hostRevisions() { return this._hostRevisions; }
  certOrders() { return this._certOrders; }
  outbox() { return this._outbox; }
}

export class FakeDomainsStore implements DomainsStore {
  /**
   * When set, the NEXT `transact` runs its callback and THEN throws — the "callback finished, commit failed" shape.
   *
   * This is NOT modelling transactions. It exists for exactly one assertion the fake can otherwise not reach: that an
   * event is handed to the diagnostic buffer only AFTER the commit. Every failure a fake can produce naturally happens
   * BEFORE the emit (it is the last statement in each callback), so a test built on those passes whether the ordering
   * is right or wrong — which is precisely what happened before this hook existed. Nothing here claims rollback.
   */
  failCommitOnce = false;

  /**
   * NO atomicity — the fn simply runs. Modelling transactions in an in-memory fake would let a unit test "prove" an
   * atomicity the fake invented; the real guarantee is proven against a replica set in the e2e suite instead.
   */
  /** The fake has no indexes to build; a test spies on this to assert registration asks first. */
  ensureIndexes(_orgId: string): Promise<void> {
    return Promise.resolve();
  }
  async transact<T>(fn: (session: unknown) => Promise<T>): Promise<T> {
    const out = await fn(undefined);
    if (this.failCommitOnce) {
      this.failCommitOnce = false;
      throw new Error('fake: commit failed after the callback completed');
    }
    return out;
  }

  readonly repos = new Map<string, FakeOrgRepo>();
  for(orgId: string | null | undefined): DomainsOrgRepo {
    if (!orgId) throw new ForbiddenException('no active org context — tenant data access refused');
    let repo = this.repos.get(orgId);
    if (!repo) { repo = new FakeOrgRepo(orgId); this.repos.set(orgId, repo); }
    return repo;
  }
  /** Test helper: the per-org repo (creating it if absent) for assertions. */
  repo(orgId: string): FakeOrgRepo { return this.for(orgId) as FakeOrgRepo; }
}

export class FakeDomainRegistry implements DomainRegistry {
  readonly rows = new Map<string, DomainRegistryDoc>();
  private seq = 0;
  tryClaim(domain: string, orgId: string, accountId: string, verifiedAt: string): Promise<ClaimResult> {
    const existing = this.rows.get(domain);
    if (existing && existing.orgId !== orgId) return Promise.resolve({ outcome: 'taken' });
    // The token ROTATES on every successful claim, exactly as the Mongo implementation does — that rotation is what
    // makes a stale holder's release a no-op, so a fake that kept the token fixed would grade the wrong behaviour.
    const token = `dtok-${(this.seq += 1)}`;
    const wasOurs = existing !== undefined;
    this.rows.set(domain, { _id: domain, orgId, accountId, state: 'verified', verifiedAt, reclaimableAfter: null, token });
    return Promise.resolve({ outcome: wasOurs ? 'existing' : 'created', token });
  }
  findByDomain(domain: string): Promise<DomainRegistryDoc | null> { return Promise.resolve(this.rows.get(domain) ?? null); }
  setReclaimable(domain: string, orgId: string, reclaimableAfter: string): Promise<boolean> {
    const r = this.rows.get(domain);
    if (!r || r.orgId !== orgId) return Promise.resolve(false);
    r.state = 'reclaimable'; r.reclaimableAfter = reclaimableAfter; return Promise.resolve(true);
  }
  clearReclaimable(domain: string, orgId: string): Promise<boolean> {
    const r = this.rows.get(domain);
    if (!r || r.orgId !== orgId) return Promise.resolve(false);
    r.state = 'verified'; r.reclaimableAfter = null; return Promise.resolve(true);
  }
  release(domain: string, orgId: string, token: string): Promise<boolean> {
    const r = this.rows.get(domain);
    if (!r || r.orgId !== orgId || r.token !== token) return Promise.resolve(false); // stale token → silent no-op
    this.rows.delete(domain); return Promise.resolve(true);
  }
}

export class FakeHostRegistryGlobal implements HostRegistryGlobal {
  readonly rows = new Map<string, HostRegistryGlobalDoc>();
  private seq = 0;
  tryClaim(host: string, orgId: string, domainId: string): Promise<ClaimResult> {
    const existing = this.rows.get(host);
    // Matches the Mongo implementation exactly (codex U6-r8/r9): a host held by this org for a DIFFERENT domain is
    // `taken`, not ours to reuse; and every successful claim ROTATES the token. The fake used to overwrite `domainId`
    // and had no token at all, so the two disagreed about the cases that matter most.
    const token = `htok-${(this.seq += 1)}`;
    if (existing) {
      if (existing.orgId !== orgId || existing.domainId !== domainId) return Promise.resolve({ outcome: 'taken' });
      this.rows.set(host, { ...existing, token, claimedAt: new Date().toISOString() });
      return Promise.resolve({ outcome: 'existing', token });
    }
    this.rows.set(host, { _id: host, orgId, domainId, token, claimedAt: new Date().toISOString() });
    return Promise.resolve({ outcome: 'created', token });
  }
  findByHost(host: string): Promise<HostRegistryGlobalDoc | null> { return Promise.resolve(this.rows.get(host) ?? null); }
  release(host: string, orgId: string, token: string): Promise<boolean> {
    const r = this.rows.get(host);
    if (!r || r.orgId !== orgId || r.token !== token) return Promise.resolve(false); // stale token → silent no-op
    this.rows.delete(host); return Promise.resolve(true);
  }
  listStale(claimedBeforeIso: string, limit: number, afterId?: string): Promise<HostRegistryGlobalDoc[]> {
    // Mirrors the Mongo query exactly: age filter, `_id` order, cursor, limit. A fake that ignored the ordering would
    // let a starvation bug pass its own regression test.
    return Promise.resolve(
      [...this.rows.values()]
        .filter((r) => r.claimedAt !== undefined && r.claimedAt < claimedBeforeIso && (afterId === undefined || r._id > afterId))
        .sort((a, b) => (a._id < b._id ? -1 : a._id > b._id ? 1 : 0))
        .slice(0, limit),
    );
  }
}

/** A scriptable resolver fake — the test sets the TXT/CAA/NS answers per name. */
export class FakeResolver implements DnsResolver {
  txtByName: Record<string, ResolverAnswer> = {};
  caaTree: { chain: Record<string, CaaRecord[]>; ok: boolean } = { chain: {}, ok: true };
  nsAnswer: { ns: string[]; ok: boolean } = { ns: ['ns1.example'], ok: true };
  resolveTxtAuthoritative(name: string): Promise<ResolverAnswer> {
    return Promise.resolve(this.txtByName[name] ?? { txt: [], ok: true });
  }
  resolveCaaTree(): Promise<{ chain: Record<string, CaaRecord[]>; ok: boolean }> { return Promise.resolve(this.caaTree); }
  resolveNs(): Promise<{ ns: string[]; ok: boolean }> { return Promise.resolve(this.nsAnswer); }
}

/** A recording audit fake (matches MongoAuditRepo.append's shape used by the service). */
export function fakeAudit() {
  return { append: jest.fn().mockResolvedValue(undefined) };
}

/** A recording accounts fake — `get(ctx, id)` returns an account in the org or null (cross-org → null). */
export function fakeAccounts(accountsByOrg: Record<string, string[]>) {
  return {
    get: jest.fn().mockImplementation((ctx: { orgId: string }, id: string) =>
      Promise.resolve((accountsByOrg[ctx.orgId] ?? []).includes(id) ? { _id: id, orgId: ctx.orgId, name: id } : null),
    ),
  };
}

/**
 * A VMs-mirror fake — `getByAzureId(ctx, azureId)` returns a VM in the caller's org or null (cross-org → null),
 * carrying its `accountId` so mapBox can assert the box belongs to the domain's account (design §4.2). `vmsByOrg`
 * maps orgId → list of `{ azureId, accountId }` the org owns in its mirror.
 */
export function fakeVms(vmsByOrg: Record<string, Array<{ azureId: string; accountId: string }>>) {
  return {
    getByAzureId: jest.fn().mockImplementation((ctx: { orgId: string }, azureId: string) => {
      const hit = (vmsByOrg[ctx.orgId] ?? []).find((v) => v.azureId === azureId);
      return Promise.resolve(hit ? { _id: azureId, orgId: ctx.orgId, azureId, accountId: hit.accountId } : null);
    }),
  };
}
