/**
 * MtFinanceService unit + CHARACTERIZATION spec (seam-rewire-DESIGN Step 1). After the rewire the cost reads go
 * through the provider seam (`CostReaderV1`) instead of `CostManagementService` directly. The seam's Azure adapter
 * delegates to the SAME unchanged service, so the OUTCOME is byte-identical — these tests PIN that:
 *  - the ORG total uses `accountTotalForOrgMtd(ref, orgNonce)` (the nonce-scoped subscription total), NOT the
 *    un-scoped `accountTotalMtd` (which would leak other orgs' spend on a shared subscription — BLOCKER #3 / §5.2);
 *  - the managed slice uses `managedSliceMtd(ref, orgNonce)` (managedBy + nonce);
 *  - the SECRETLESS ref handed to the seam is produced by `accountRefFromAccountDoc(ctx, account)` (no secret, the
 *    server-resolved org stamped on `orgScopeId`, the exact `accountRecordId`) — never a decrypted credential;
 *  - per-currency-only rollup, readable/blocked counts, forbidden→blocked, secret-expiry — all preserved;
 *  - a blank/missing org nonce is surfaced as `unavailable` (NOT a leak, NOT $0) by the seam's required-nonce gate.
 */
import { MtFinanceService } from './mt-finance.module';
import { AzureCostReader } from '../../providers/azure/azure-cost-reader';
import type { OrgContext } from '../org.service';
import type { AccountRefV1, BilledResultV1, ContextBoundSeams, CostReaderV1, ProviderSeamFactory } from '../../providers/provider-seam';
import type { BilledResult } from '../../pricing/cost-management.service';
import type { AccountRef } from '../../azure/azure-credential';

const ctx: OrgContext = { userId: 'u', orgId: 'oeng', role: 'org-admin', subtreeIds: ['oeng'] };
const NONCE = 'n' + 'a'.repeat(24);
const acct = (over: Partial<{ _id: string; name: string; subscriptionId: string; source: string; secretExpiresAt: Date | null; orgId: string }> = {}) => ({
  _id: 'a1', orgId: ctx.orgId, name: 'eng-acct', subscriptionId: 'sub-1', azureTenantId: 't', spClientId: 'sp', source: 'sp-secret', spOrgNonce: NONCE, secretExpiresAt: null, ...over,
});

/** A fake CostReaderV1 recording the (ref, scope) each method was called with — the seam surface mt-finance reads. */
class FakeCostReader implements CostReaderV1 {
  calls: Array<{ method: string; ref: AccountRefV1; scope?: string }> = [];
  constructor(private readonly out: { total?: BilledResultV1; managed?: BilledResultV1 } = {}) {}
  async accountTotalMtd(ref: AccountRefV1): Promise<BilledResultV1> {
    this.calls.push({ method: 'accountTotalMtd', ref });
    return this.out.total ?? { status: 'ok', actual: 500, currency: 'USD' };
  }
  async accountTotalForOrgMtd(ref: AccountRefV1, orgScope: string): Promise<BilledResultV1> {
    this.calls.push({ method: 'accountTotalForOrgMtd', ref, scope: orgScope });
    return this.out.total ?? { status: 'ok', actual: 500, currency: 'USD' };
  }
  async managedSliceMtd(ref: AccountRefV1, orgScope: string): Promise<BilledResultV1> {
    this.calls.push({ method: 'managedSliceMtd', ref, scope: orgScope });
    return this.out.managed ?? { status: 'ok', actual: 42, currency: 'USD' };
  }
}

/** A per-context seam factory yielding the fake cost reader; asserts forContext is called with the request ctx. */
function fakeSeams(cost: CostReaderV1): { factory: ProviderSeamFactory<OrgContext>; forContext: jest.Mock } {
  const forContext = jest.fn((c: OrgContext): ContextBoundSeams => {
    expect(c).toBe(ctx); // the seam is bound to the SERVER-RESOLVED ctx (IDOR defense, §1.1.1)
    return { cost } as unknown as ContextBoundSeams;
  });
  return { factory: { forContext } as ProviderSeamFactory<OrgContext>, forContext };
}

function make(over: { accounts?: unknown[]; total?: BilledResultV1; managed?: BilledResultV1 } = {}) {
  const accounts = { list: jest.fn().mockResolvedValue('accounts' in over ? over.accounts : [acct()]) };
  const cost = new FakeCostReader({ total: over.total, managed: over.managed });
  const { factory, forContext } = fakeSeams(cost);
  return { svc: new MtFinanceService(accounts as never, factory), accounts, cost, forContext };
}

describe('MtFinanceService — org-scoped account financials through the provider seam (Step 1 rewire)', () => {
  it('reads the ORG-SCOPED total + managed slice through the seam, forwarding the org nonce to BOTH (no un-scoped leak)', async () => {
    const { svc, accounts, cost, forContext } = make();
    const o = await svc.accountFinancials(ctx);
    expect(accounts.list).toHaveBeenCalledWith(ctx); // org-scoped accounts
    expect(forContext).toHaveBeenCalledWith(ctx); // per-context seam, ctx-bound credential resolver
    // the ORG-SCOPED total variant carries the nonce — NEVER the un-scoped accountTotalMtd (BLOCKER #3 / §5.2)
    const totalCall = cost.calls.find((c) => c.method === 'accountTotalForOrgMtd')!;
    expect(totalCall.scope).toBe(NONCE);
    expect(cost.calls.some((c) => c.method === 'accountTotalMtd')).toBe(false); // the un-scoped leak path is NEVER taken
    const managedCall = cost.calls.find((c) => c.method === 'managedSliceMtd')!;
    expect(managedCall.scope).toBe(NONCE); // managed slice is also nonce-scoped
    expect(o.accounts[0]).toMatchObject({ accountId: 'a1', total: { actual: 500 }, managed: { actual: 42 } });
  });

  it('CHARACTERIZATION: hands the seam a SECRETLESS ref (orgScopeId from ctx, accountRecordId from the doc, NO secret)', async () => {
    const { svc, cost } = make();
    await svc.accountFinancials(ctx);
    const ref = cost.calls.find((c) => c.method === 'accountTotalForOrgMtd')!.ref;
    expect(ref).toMatchObject({
      provider: 'azure',
      accountScopeId: 'sub-1',
      orgScopeId: ctx.orgId, // the SERVER-RESOLVED org, never a caller value
      accountRecordId: 'a1', // the exact AccountDoc row
    });
    // SECRETLESS (§5.3): no decrypted credential material crosses the seam boundary.
    const refBag = ref as unknown as Record<string, unknown>;
    expect(refBag.spSecret).toBeUndefined();
    expect(refBag.spCertPem).toBeUndefined();
    expect(refBag.tokenCredential).toBeUndefined();
    // the SAME secretless ref is used for the managed slice (one ref per account, both reads org-scoped).
    const managedRef = cost.calls.find((c) => c.method === 'managedSliceMtd')!.ref;
    expect(managedRef).toEqual(ref);
  });

  it('totalsByCurrency sums per-currency only (never cross-summed) + counts readable/blocked', async () => {
    const a2 = acct({ _id: 'a2', subscriptionId: 'sub-2' });
    const { svc } = make({
      accounts: [acct(), a2],
      total: { status: 'ok', actual: 500, currency: 'USD' },
    });
    const o = await svc.accountFinancials(ctx);
    expect(o.readable).toBe(2);
    expect(o.blocked).toBe(0);
    expect(o.totalsByCurrency).toEqual([{ currency: 'USD', amount: 1000 }]);
  });

  it('mixed-currency accounts are GROUPED per currency, NEVER cross-summed (cost domain gate), readable counts both', async () => {
    // a per-account cost reader keyed on the subscription so two accounts return DIFFERENT currencies.
    const byScope: Record<string, BilledResultV1> = {
      'sub-1': { status: 'ok', actual: 100, currency: 'USD' },
      'sub-2': { status: 'ok', actual: 70, currency: 'EUR' },
    };
    const cost: CostReaderV1 = {
      accountTotalMtd: async () => { throw new Error('un-scoped path must never be taken'); },
      accountTotalForOrgMtd: async (ref) => byScope[ref.accountScopeId],
      managedSliceMtd: async () => ({ status: 'ok', actual: 1, currency: 'USD' }),
    };
    const accounts = { list: jest.fn().mockResolvedValue([acct(), acct({ _id: 'a2', subscriptionId: 'sub-2' })]) };
    const svc = new MtFinanceService(accounts as never, fakeSeams(cost).factory);
    const o = await svc.accountFinancials(ctx);
    expect(o.readable).toBe(2);
    expect(o.blocked).toBe(0);
    // grouped, not summed: USD and EUR are SEPARATE rows (never 170 of a fabricated single currency).
    expect(o.totalsByCurrency).toEqual([
      { currency: 'USD', amount: 100 },
      { currency: 'EUR', amount: 70 },
    ]);
  });

  it('one account forbidden + one ok → only the ok account rolls up; forbidden is blocked, not summed', async () => {
    const byScope: Record<string, BilledResultV1> = {
      'sub-1': { status: 'ok', actual: 200, currency: 'USD' },
      'sub-2': { status: 'forbidden', actual: null, currency: null },
    };
    const cost: CostReaderV1 = {
      accountTotalMtd: async () => { throw new Error('un-scoped path must never be taken'); },
      accountTotalForOrgMtd: async (ref) => byScope[ref.accountScopeId],
      managedSliceMtd: async () => ({ status: 'ok', actual: 1, currency: 'USD' }),
    };
    const accounts = { list: jest.fn().mockResolvedValue([acct(), acct({ _id: 'a2', subscriptionId: 'sub-2' })]) };
    const svc = new MtFinanceService(accounts as never, fakeSeams(cost).factory);
    const o = await svc.accountFinancials(ctx);
    expect(o.readable).toBe(1);
    expect(o.blocked).toBe(1);
    expect(o.totalsByCurrency).toEqual([{ currency: 'USD', amount: 200 }]); // ONLY the ok account
    expect(o.accounts[1].total).toEqual({ status: 'forbidden' }); // wire shape preserved, not summed
    expect(o.accounts[1].tokenOk).toBe(false);
  });

  it('a forbidden subscription total → counted blocked, tokenOk false, not summed; the WIRE shape stays { status } (byte-identical)', async () => {
    const { svc } = make({ total: { status: 'forbidden', actual: null, currency: null } });
    const o = await svc.accountFinancials(ctx);
    expect(o.readable).toBe(0);
    expect(o.blocked).toBe(1);
    expect(o.accounts[0].tokenOk).toBe(false);
    expect(o.totalsByCurrency).toEqual([]);
    // the rewire maps BilledResultV1 → the api BilledResult: a forbidden total carries NO actual/currency keys.
    expect(o.accounts[0].total).toEqual({ status: 'forbidden' });
  });

  it('flags an expired SP secret (and tokenOk false)', async () => {
    const past = new Date(Date.now() - 86_400_000);
    const { svc } = make({ accounts: [acct({ secretExpiresAt: past })] });
    const o = await svc.accountFinancials(ctx);
    expect(o.accounts[0].secretExpired).toBe(true);
    expect(o.accounts[0].tokenOk).toBe(false);
  });
});

// The rewire's org-scoped isolation is enforced END-TO-END through the REAL AzureCostReader (the seam's Azure body),
// with only the underlying CostManagementService faked. This pins that a blank nonce on a real account is surfaced
// as `unavailable` (couldn't read) — NEVER an un-scoped whole-subscription query that would leak other orgs' spend.
describe('MtFinanceService + the REAL AzureCostReader — a blank org nonce is unavailable, NOT a cross-org leak', () => {
  class FakeCostMgmt {
    calls: Array<{ method: string; scope?: string }> = [];
    async subscriptionTotal(_a: AccountRef, scope?: string): Promise<BilledResult> {
      this.calls.push({ method: 'subscriptionTotal', scope });
      return { status: 'ok', actual: 9999, currency: 'USD' }; // a value that MUST NOT surface on a blank nonce
    }
    async monthToDate(_a: AccountRef, scope?: string): Promise<BilledResult> {
      this.calls.push({ method: 'monthToDate', scope });
      return { status: 'ok', actual: 9999, currency: 'USD' };
    }
  }

  function makeReal(spOrgNonce: string) {
    const accounts = { list: jest.fn().mockResolvedValue([acct({ ...({ spOrgNonce } as object) } as never)]) };
    const costMgmt = new FakeCostMgmt();
    const realReader = new AzureCostReader(costMgmt as never); // the REAL seam body, no credential source (mocked)
    const factory: ProviderSeamFactory<OrgContext> = {
      forContext: () => ({ cost: realReader } as unknown as ContextBoundSeams),
    };
    return { svc: new MtFinanceService(accounts as never, factory), costMgmt };
  }

  it('a blank/whitespace nonce → total + managed are `unavailable`, with ZERO cost query issued (never the un-scoped leak)', async () => {
    for (const blank of ['', '   ']) {
      const { svc, costMgmt } = makeReal(blank);
      const o = await svc.accountFinancials(ctx);
      expect(o.accounts[0].total).toEqual({ status: 'unavailable' });
      expect(o.accounts[0].managed).toEqual({ status: 'unavailable' });
      expect(o.accounts[0].tokenOk).toBe(false);
      expect(o.readable).toBe(0);
      expect(o.blocked).toBe(1);
      expect(costMgmt.calls).toHaveLength(0); // the un-scoped whole-subscription query is NEVER issued on a blank nonce
    }
  });

  it('a real nonce → the seam forwards it to BOTH cost queries (org-scoped), surfacing the org spend', async () => {
    const { svc, costMgmt } = makeReal(NONCE);
    const o = await svc.accountFinancials(ctx);
    // both the org total and the managed slice are nonce-scoped (the org-isolated path), so the value surfaces.
    expect(costMgmt.calls.find((c) => c.method === 'subscriptionTotal')!.scope).toBe(NONCE);
    expect(costMgmt.calls.find((c) => c.method === 'monthToDate')!.scope).toBe(NONCE);
    expect(o.accounts[0].total).toEqual({ status: 'ok', actual: 9999, currency: 'USD' });
  });
});
