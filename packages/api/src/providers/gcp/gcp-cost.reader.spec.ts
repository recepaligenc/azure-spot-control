/**
 * `GcpCostReader` — the MOCKED billed-actuals reader (design §5.3, threat G8). Proves: the org slice REQUIRES a
 * valid nonce and filters by it; the whole-project total is a SEPARATE call (never reachable from an org request);
 * the cache is TENANT-SCOPED (org A never reads org B's entry on a shared project, and the account-total entry is
 * never returned to an org-scoped read); a missing/forbidden billing export → `forbidden` (NEVER $0, NO cache
 * write); a transient failure → `unavailable` (NEVER $0, NO cache write); and an injection nonce is rejected
 * before any query (parameterized, no string-concat).
 */
import type { AccountRefV1 } from '../provider-seam';
import {
  GcpCostReader,
  type BillingExportRef,
  type GcpBillingExportClient,
  type GcpBillingQueryResult,
} from './gcp-cost.reader';

const NONCE_A = 'n0123456789abcdef01234567';
const NONCE_B = 'nffffffffffffffffffffffff';
const acct: AccountRefV1 = { provider: 'gcp', accountScopeId: 'shared-proj', orgScopeId: 'org-1', accountRecordId: 'a-1' };
const EXPORT: BillingExportRef = { projectId: 'billing-admin-proj', dataset: 'billing', table: 'gcp_billing_export_resource_v1_AAAA' };

const minter = async (_a: AccountRefV1) => ({ accessToken: 'mock-wif-token' });
const exportResolver = () => EXPORT;

/** A recording fake BigQuery edge — captures each query's filter so we can assert the org-nonce parameterization. */
function makeBq(reply: GcpBillingQueryResult | ((orgNonce: string | null) => GcpBillingQueryResult)) {
  const queries: Array<{ orgNonce: string | null; exportRef: BillingExportRef }> = [];
  const bq: GcpBillingExportClient = {
    queryMonthToDate: async (a) => {
      queries.push({ orgNonce: a.orgNonce, exportRef: a.exportRef });
      return typeof reply === 'function' ? reply(a.orgNonce) : reply;
    },
  };
  return { bq, queries };
}

describe('GcpCostReader.managedSliceMtd — org-scoped, nonce-filtered (G8)', () => {
  it('filters the BigQuery query by the org nonce and returns the ok BilledResult', async () => {
    const { bq, queries } = makeBq({ status: 'ok', cost: 12.5, currency: 'USD' });
    const r = await new GcpCostReader(bq, minter, exportResolver).managedSliceMtd(acct, NONCE_A);
    expect(r).toEqual({ status: 'ok', actual: 12.5, currency: 'USD' });
    expect(queries).toHaveLength(1);
    expect(queries[0].orgNonce).toBe(NONCE_A); // the nonce is the query FILTER (passed as a param, not concatenated)
    expect(queries[0].exportRef).toEqual(EXPORT); // queries the export ref (may be a DIFFERENT project than acct)
  });

  it('REJECTS a NON-EMPTY injection / malformed nonce as forbidden BEFORE any query (parameterized — no string-concat leak)', async () => {
    const { bq, queries } = makeBq({ status: 'ok', cost: 1, currency: 'USD' });
    const reader = new GcpCostReader(bq, minter, exportResolver);
    for (const bad of ["n' OR '1'='1", '__proto__', 'nABC', 'n0123456789ABCDEF01234567' /* uppercase */]) {
      const r = await reader.managedSliceMtd(acct, bad);
      expect(r).toEqual({ status: 'forbidden', actual: null, currency: null }); // hostile input → forbidden, never $0
    }
    expect(queries).toHaveLength(0); // not one query ran for a malformed nonce
  });

  // Cross-cloud contract uniformity (codex review): a BLANK / whitespace nonce is a MISSING scope (not hostile) → it
  // returns `unavailable`, IDENTICAL to the Azure/AWS readers (azure-cost-reader.ts:70, aws-cost-reader.ts:85) so the
  // same failure mode surfaces the SAME status cross-cloud — a consumer (mt-cost.service.ts:304) branches on it. Never $0.
  it('a BLANK / whitespace nonce → unavailable (missing scope, matching Azure/AWS) BEFORE any query', async () => {
    const { bq, queries } = makeBq({ status: 'ok', cost: 1, currency: 'USD' });
    const reader = new GcpCostReader(bq, minter, exportResolver);
    for (const blank of ['', '   ', '\t']) {
      const r = await reader.managedSliceMtd(acct, blank);
      expect(r).toEqual({ status: 'unavailable', actual: null, currency: null });
    }
    expect(queries).toHaveLength(0); // zero query — never an unscoped read, never $0
  });
});

describe('GcpCostReader.accountTotalMtd — account-admin whole-project total, separate from the org slice (G8)', () => {
  it('queries with NO org filter (orgNonce=null) — the whole-project bill (incl. disk/IP, a stopped box is NOT free)', async () => {
    const { bq, queries } = makeBq({ status: 'ok', cost: 1000, currency: 'USD' });
    const r = await new GcpCostReader(bq, minter, exportResolver).accountTotalMtd(acct);
    expect(r).toEqual({ status: 'ok', actual: 1000, currency: 'USD' });
    expect(queries[0].orgNonce).toBeNull(); // whole project, not an org slice
  });

  it('an org-scoped read and the account total use DISTINCT cache keys — the total NEVER leaks to an org read (G8)', async () => {
    // First the account total caches 1000 under the account key; then an org read must NOT return that cached value.
    const { bq } = makeBq((orgNonce) => (orgNonce === null ? { status: 'ok', cost: 1000, currency: 'USD' } : { status: 'ok', cost: 7, currency: 'USD' }));
    const reader = new GcpCostReader(bq, minter, exportResolver);
    await reader.accountTotalMtd(acct);
    const orgRead = await reader.managedSliceMtd(acct, NONCE_A);
    expect(orgRead.actual).toBe(7); // the org's own slice, NOT the cached 1000 whole-project total
  });
});

describe('GcpCostReader.accountTotalForOrgMtd — the ORG-SCOPED project total (BLOCKER #3, no shared-project leak)', () => {
  it('queries WITH the org nonce filter (the org\'s total, NOT the whole project) and returns ok', async () => {
    const { bq, queries } = makeBq({ status: 'ok', cost: 60, currency: 'USD' });
    const r = await new GcpCostReader(bq, minter, exportResolver).accountTotalForOrgMtd(acct, NONCE_A);
    expect(r).toEqual({ status: 'ok', actual: 60, currency: 'USD' });
    expect(queries[0].orgNonce).toBe(NONCE_A); // the nonce IS the filter (org-scoped, never the whole-project leak)
  });

  it('NEGATIVE (no leak): the org TOTAL never collides with the whole-project total cache (distinct keys)', async () => {
    const { bq } = makeBq((orgNonce) => (orgNonce === null ? { status: 'ok', cost: 1000, currency: 'USD' } : { status: 'ok', cost: 9, currency: 'USD' }));
    const reader = new GcpCostReader(bq, minter, exportResolver);
    await reader.accountTotalMtd(acct); // caches 1000 under the account key
    const orgTotal = await reader.accountTotalForOrgMtd(acct, NONCE_A);
    expect(orgTotal.actual).toBe(9); // the org total, NOT the cached 1000 whole-project figure
  });

  it('REJECTS a NON-EMPTY injection / malformed nonce as forbidden, but a BLANK nonce as unavailable (cross-cloud uniform), BEFORE any query', async () => {
    const { bq, queries } = makeBq({ status: 'ok', cost: 1, currency: 'USD' });
    const reader = new GcpCostReader(bq, minter, exportResolver);
    for (const bad of ["n' OR '1'='1", '__proto__']) {
      expect(await reader.accountTotalForOrgMtd(acct, bad)).toEqual({ status: 'forbidden', actual: null, currency: null });
    }
    // blank/whitespace = missing scope → unavailable (matches Azure/AWS accountTotalForOrgMtd blank-nonce contract).
    for (const blank of ['', '   ']) {
      expect(await reader.accountTotalForOrgMtd(acct, blank)).toEqual({ status: 'unavailable', actual: null, currency: null });
    }
    expect(queries).toHaveLength(0);
  });
});

describe('GcpCostReader — tenant-scoped cache, no cross-org leak (G8)', () => {
  it('org A and org B sharing the SAME project get DISTINCT cached values (never B returned to A)', async () => {
    const { bq, queries } = makeBq((orgNonce) => ({ status: 'ok', cost: orgNonce === NONCE_A ? 11 : 22, currency: 'USD' }));
    const reader = new GcpCostReader(bq, minter, exportResolver);
    const a1 = await reader.managedSliceMtd(acct, NONCE_A);
    const b1 = await reader.managedSliceMtd(acct, NONCE_B);
    const a2 = await reader.managedSliceMtd(acct, NONCE_A); // served from A's cache key
    expect(a1.actual).toBe(11);
    expect(b1.actual).toBe(22);
    expect(a2.actual).toBe(11); // A still sees 11, never B's 22
    expect(queries).toHaveLength(2); // A and B each queried once; A's repeat hit the cache
  });
});

describe('GcpCostReader — cost honesty: never $0 for a failed read, never caches a non-ok result (DOMAIN §3)', () => {
  it('no billing export configured → forbidden, never $0', async () => {
    const { bq, queries } = makeBq({ status: 'ok', cost: 5, currency: 'USD' });
    const r = await new GcpCostReader(bq, minter, () => null).managedSliceMtd(acct, NONCE_A);
    expect(r).toEqual({ status: 'forbidden', actual: null, currency: null });
    expect(queries).toHaveLength(0); // never queried without an export ref
  });

  it('the export grant is missing (BigQuery returns forbidden) → forbidden, never $0, NOT cached', async () => {
    const { bq, queries } = makeBq({ status: 'forbidden' });
    const reader = new GcpCostReader(bq, minter, exportResolver);
    expect(await reader.managedSliceMtd(acct, NONCE_A)).toEqual({ status: 'forbidden', actual: null, currency: null });
    await reader.managedSliceMtd(acct, NONCE_A); // a second call must re-query (a forbidden is never cached)
    expect(queries).toHaveLength(2);
  });

  it('a transient BigQuery failure (throw) → unavailable, never $0, NOT cached', async () => {
    const bq: GcpBillingExportClient = {
      queryMonthToDate: async () => {
        throw new Error('UNAVAILABLE: deadline exceeded');
      },
    };
    const reader = new GcpCostReader(bq, minter, exportResolver);
    expect(await reader.managedSliceMtd(acct, NONCE_A)).toEqual({ status: 'unavailable', actual: null, currency: null });
  });

  it('an ok read IS cached (a repeat within the TTL serves from cache, no second query)', async () => {
    const { bq, queries } = makeBq({ status: 'ok', cost: 9, currency: 'USD' });
    const reader = new GcpCostReader(bq, minter, exportResolver);
    await reader.managedSliceMtd(acct, NONCE_A);
    await reader.managedSliceMtd(acct, NONCE_A);
    expect(queries).toHaveLength(1); // the second call hit the cache
  });

  it('the cache expires after the TTL (a stale entry re-queries — injectable clock)', async () => {
    const { bq, queries } = makeBq({ status: 'ok', cost: 9, currency: 'USD' });
    let t = 1_000;
    const reader = new GcpCostReader(bq, minter, exportResolver, 60_000, () => t);
    await reader.managedSliceMtd(acct, NONCE_A);
    t += 60_001; // advance past the TTL
    await reader.managedSliceMtd(acct, NONCE_A);
    expect(queries).toHaveLength(2);
  });
});
