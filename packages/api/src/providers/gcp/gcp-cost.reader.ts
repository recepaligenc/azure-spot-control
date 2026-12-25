/**
 * `GcpCostReader` — the MOCKED GCP billed-actuals reader (the §3.6 seam #3, design §5.3, threat G8). Implements
 * `CostReaderV1` against the GCP **BigQuery Cloud Billing EXPORT** (the GCP analog of Azure Cost Management
 * `subscriptionTotal`/`monthToDate`), with the BigQuery query MOCKED behind a narrow injected edge (no live read,
 * no money — live = GATE-D). Returns the SAME `BilledResultV1` the finance layer already consumes.
 *
 * G8 — cost cross-org leakage / cache poisoning, the load-bearing rules:
 *   - SCOPE IS EXPLICIT, never an optional flag: `managedSliceMtd(acct, orgScope)` REQUIRES the org nonce and
 *     filters by the `spot_org` label = that nonce (the managed slice ONLY). `accountTotalMtd(acct)` is the SEPARATE
 *     account-admin-only whole-project total — never reachable from an org-scoped request.
 *   - The cache is TENANT-SCOPED, keyed by `(accountScopeId, orgScope)` — two orgs sharing a project NEVER collide;
 *     org A can never read a cache entry written for org B.
 *   - The BigQuery query is PARAMETERIZED — the org nonce is a query PARAMETER, never string-concatenated (no
 *     injection); a malformed/injection nonce is rejected before any query.
 *   - DOMAIN §3 honesty: a missing/forbidden billing-export grant → `forbidden`, a transient/timeout → `unavailable`
 *     — NEVER `$0` for "couldn't read", and NO cache write on a non-ok result.
 */
import { Injectable, Optional } from '@nestjs/common';
import type { AccountRefV1, BilledResultV1, CostReaderV1 } from '../provider-seam';
import { generationOf } from '../../azure/ownership-names';
import { BoundedKeyedCache } from '../../common/bounded-keyed-cache';

/** The onboarding ref to the BigQuery billing export — it may live in a DIFFERENT project than the managed workload
 *  (commonly the billing-admin's), so it is NOT a "billing read on the compute project" (design §4.2/§5.3). */
export interface BillingExportRef {
  projectId: string; // the project that HOSTS the export (often ≠ the managed compute project)
  dataset: string;
  table: string; // e.g. gcp_billing_export_resource_v1_XXXXXX
}

/** The result of a (mocked) BigQuery export query — the billed slice, or a degradation reason. NEVER a fabricated $0. */
export type GcpBillingQueryResult =
  | { status: 'ok'; cost: number; currency: string }
  | { status: 'forbidden' } // the bound SA lacks bigquery.tables.getData / jobs.create on the export ref
  | { status: 'unavailable' }; // transient / timeout / export-lag sign-in failure

/**
 * The narrow BigQuery edge (§3.6) — the ONLY surface the reader calls. MOCKED in tests; the live impl runs a
 * PARAMETERIZED query against the export table. `orgNonce` is passed as a typed PARAM, never concatenated. A
 * null `orgNonce` is the whole-project (account-admin) query; a non-null `orgNonce` is the `spot_org`-filtered slice.
 */
export interface GcpBillingExportClient {
  queryMonthToDate(args: {
    accessToken: string;
    exportRef: BillingExportRef;
    /** null = whole-project total (account-admin path); a nonce = the `spot_org`-label-filtered managed slice. */
    orgNonce: string | null;
  }): Promise<GcpBillingQueryResult>;
}

/** Mints the per-account access token (the IdentityModel seam) — injected so the reader never holds a secret. */
export type GcpTokenMinter = (acct: AccountRefV1) => Promise<{ accessToken: string }>;

/** Resolves the billing-export ref for an account (onboarding config). Returns null when no export is configured
 *  → the reader degrades to `forbidden` (never $0). */
export type BillingExportResolver = (acct: AccountRefV1) => BillingExportRef | null;

const COULD_NOT_READ = (status: 'forbidden' | 'unauthorized' | 'unavailable'): BilledResultV1 => ({ status, actual: null, currency: null });

@Injectable()
export class GcpCostReader implements CostReaderV1 {
  /**
   * Tenant-scoped cache: key = `${accountScopeId}::${orgScope}` (or `::__account__` for the whole-project total).
   * Two orgs sharing a project get DISTINCT keys; an org-scoped key never returns the account-total entry (G8).
   *
   * BOUNDED since 2026-07-27 (U6-MEM-1). It was a plain Map with a TTL checked on read — which decides whether a hit
   * is fresh but never removes the key, so the map grew with every distinct (account, scope) pair ever read. Because
   * the key includes the tenant scope, that growth was proportional to tenant count × their scopes, forever.
   */
  private readonly cache = new BoundedKeyedCache<BilledResultV1>({ maxKeys: 2_000, now: () => this.now() });

  constructor(
    private readonly bq: GcpBillingExportClient,
    private readonly mintToken: GcpTokenMinter,
    private readonly resolveExport: BillingExportResolver,
    @Optional() private readonly ttlMs: number = 60_000,
    @Optional() private readonly now: () => number = () => Date.now(),
  ) {}

  /**
   * Validate the REQUIRED org nonce, returning the cross-cloud-uniform "couldn't read" status when it is unusable, or
   * null when it is a usable nonce. Two DISTINCT failure cases (kept distinct per DOMAIN §3 / §3.7 diagnosability):
   *  - BLANK / whitespace nonce = a MISSING scope (a wiring/programming gap, not hostile) → `unavailable`, matching the
   *    Azure/AWS readers' blank-nonce contract (azure-cost-reader.ts:70, aws-cost-reader.ts:85) so the same
   *    failure mode surfaces the SAME `BilledResultV1.status` cross-cloud (a consumer branches on it — mt-cost.service.ts:304).
   *  - NON-EMPTY but malformed/injection nonce (`__proto__`, a SQL string, wrong charset) = HOSTILE input → `forbidden`,
   *    rejected BEFORE any query or cache read (G8 — no unparameterized query, no leak).
   * Either way ZERO query/cache read runs — never $0, never an unscoped query.
   */
  private rejectBadNonce(orgScope: string): BilledResultV1 | null {
    if (typeof orgScope !== 'string' || orgScope.trim() === '') return COULD_NOT_READ('unavailable'); // missing scope
    if (generationOf(orgScope) === null) return COULD_NOT_READ('forbidden'); // hostile/malformed input
    return null;
  }

  /** OUR managed slice MTD, filtered to the org nonce (REQUIRED) — never sums another org on a shared project (G8). */
  async managedSliceMtd(acct: AccountRefV1, orgScope: string): Promise<BilledResultV1> {
    const bad = this.rejectBadNonce(orgScope);
    if (bad) return bad;
    return this.read(acct, orgScope, orgScope);
  }

  /** Whole-project MTD spend (all services — the real bill incl. disk/IP). Account-ADMIN path; never org-scoped (G8).
   *  DOMAIN §3: a stopped box is NOT free — this number includes the persistent disk + reserved IP. */
  async accountTotalMtd(acct: AccountRefV1): Promise<BilledResultV1> {
    return this.read(acct, '__account__', null);
  }

  /** ORG-SCOPED project total MTD (BLOCKER #3, seam-rewire-DESIGN §2.4) — all services for THIS org, scoped by the
   *  `spot_org` label = the nonce. On a shared project the un-scoped `accountTotalMtd` would leak other orgs' spend,
   *  so an org-scoped request uses THIS. The nonce is REQUIRED + grammar-checked (no injection); the cache key is
   *  org-scoped (G8 — org A never reads org B's entry). NOTE (mock fidelity): the narrow `GcpBillingExportClient`
   *  models only `orgNonce` (the spot_org filter), so in this MOCKED body the org-total and managed-slice share that
   *  same filter; a live impl would add a managedBy-label predicate to narrow the slice — tracked, not silently hidden. */
  async accountTotalForOrgMtd(acct: AccountRefV1, orgScope: string): Promise<BilledResultV1> {
    const bad = this.rejectBadNonce(orgScope);
    if (bad) return bad;
    // distinct cache discriminator (`total:<nonce>`) so the org TOTAL never collides with the managed SLICE entry.
    return this.read(acct, `total:${orgScope}`, orgScope);
  }

  /** Shared read with tenant-scoped caching. `cacheScope` is the cache-key discriminator; `orgNonce` is the query
   *  filter (null = whole project). A non-ok result is NEVER cached (so a transient failure can't pin a bad value). */
  private async read(acct: AccountRefV1, cacheScope: string, orgNonce: string | null): Promise<BilledResultV1> {
    const key = `${acct.accountScopeId}::${cacheScope}`;
    const hit = this.cache.get(key);
    if (hit) return hit;

    const exportRef = this.resolveExport(acct);
    if (!exportRef) return COULD_NOT_READ('forbidden'); // no billing export configured/granted → forbidden, never $0

    let result: GcpBillingQueryResult;
    try {
      const { accessToken } = await this.mintToken(acct);
      result = await this.bq.queryMonthToDate({ accessToken, exportRef, orgNonce });
    } catch {
      return COULD_NOT_READ('unavailable'); // sign-in/transient — never $0, never cached
    }

    if (result.status === 'forbidden') return COULD_NOT_READ('forbidden');
    if (result.status === 'unavailable') return COULD_NOT_READ('unavailable');

    const value: BilledResultV1 = { status: 'ok', actual: result.cost, currency: result.currency };
    this.cache.set(key, value, this.now() + this.ttlMs); // cache ONLY a real, ok read
    return value;
  }
}
