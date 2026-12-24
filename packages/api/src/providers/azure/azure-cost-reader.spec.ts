/**
 * Spec for AzureCostReader (the Azure realization of CostReaderV1) — it DELEGATES to the EXISTING
 * CostManagementService (subscriptionTotal/monthToDate), with that service MOCKED. ZERO live Azure. Proves
 * cost-honesty (forbidden/unavailable map through, NEVER a fabricated $0) and that the org slice REQUIRES the
 * nonce so a shared subscription never sums another org (the §5.2 cross-org leak the required-nonce signature stops).
 */
import { AzureCostReader } from './azure-cost-reader';
import type { AccountRefV1 } from '../provider-seam';
import type { BilledResult } from '../../pricing/cost-management.service';
import type { AccountRef } from '../../azure/azure-credential';

const SUB = '11111111-1111-1111-1111-111111111111';
const ACCT: AccountRefV1 = { provider: 'azure', accountScopeId: SUB, orgScopeId: 'org-1', accountRecordId: 'a-1', azureTenantId: 'tenant-abc', azureSpClientId: 'sp-1' };

/** A fake CostManagementService recording the (account, scope) it was called with. */
class FakeCost {
  calls: Array<{ method: string; scope?: string; account: AccountRef; opts?: { fresh?: boolean } }> = [];
  constructor(
    private readonly handlers: {
      subscriptionTotal?: () => BilledResult;
      monthToDate?: () => BilledResult;
    } = {},
  ) {}
  count(method: string): number {
    return this.calls.filter((c) => c.method === method).length;
  }
  async subscriptionTotal(account: AccountRef, scope?: string): Promise<BilledResult> {
    this.calls.push({ method: 'subscriptionTotal', scope, account });
    return this.handlers.subscriptionTotal ? this.handlers.subscriptionTotal() : { status: 'ok', actual: 0, currency: '' };
  }
  async monthToDate(account: AccountRef, scope?: string, opts?: { fresh?: boolean }): Promise<BilledResult> {
    this.calls.push({ method: 'monthToDate', scope, account, opts });
    return this.handlers.monthToDate ? this.handlers.monthToDate() : { status: 'ok', actual: 0, currency: '' };
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const reader = (fake: FakeCost) => new AzureCostReader(fake as any);

describe('AzureCostReader.accountTotalMtd — the whole-account real bill (a deallocated box is NOT free — disk/IP still bill)', () => {
  it('delegates to subscriptionTotal and returns the seam BilledResultV1 (ok → number + currency)', async () => {
    const fake = new FakeCost({ subscriptionTotal: () => ({ status: 'ok', actual: 142.5, currency: 'USD' }) });
    const res = await reader(fake).accountTotalMtd(ACCT);
    expect(res).toEqual({ status: 'ok', actual: 142.5, currency: 'USD' });
    expect(fake.count('subscriptionTotal')).toBe(1);
  });

  it('maps a forbidden (account lacks Cost Management Reader) → forbidden with null actual (NEVER $0)', async () => {
    const fake = new FakeCost({ subscriptionTotal: () => ({ status: 'forbidden' }) });
    expect(await reader(fake).accountTotalMtd(ACCT)).toEqual({ status: 'forbidden', actual: null, currency: null });
  });

  it('maps a transient unavailable → unavailable with null actual (never a fabricated $0)', async () => {
    const fake = new FakeCost({ subscriptionTotal: () => ({ status: 'unavailable' }) });
    expect(await reader(fake).accountTotalMtd(ACCT)).toEqual({ status: 'unavailable', actual: null, currency: null });
  });
});

describe('AzureCostReader.managedSliceMtd — OUR slice, filtered by the REQUIRED org nonce (no cross-org leak, §5.2)', () => {
  it('preserves a throttling deadline through the provider seam without inventing an amount', async () => {
    const retryAt = '2026-10-01T16:00:00.000Z';
    const fake = new FakeCost({ monthToDate: () => ({ status: 'unavailable', retryAt }) });
    expect(await reader(fake).managedSliceMtd(ACCT, 'org-nonce-1', { fresh: true }))
      .toEqual({ status: 'unavailable', retryAt, actual: null, currency: null });
  });
  it('delegates to monthToDate passing the org nonce so a shared subscription never sums another org', async () => {
    const fake = new FakeCost({ monthToDate: () => ({ status: 'ok', actual: 12, currency: 'GBP' }) });
    const res = await reader(fake).managedSliceMtd(ACCT, 'org-nonce-1');
    expect(res).toEqual({ status: 'ok', actual: 12, currency: 'GBP' });
    const call = fake.calls.find((c) => c.method === 'monthToDate')!;
    expect(call.scope).toBe('org-nonce-1'); // the nonce is forwarded to the tag-scoped query
  });

  it('REFUSES a blank/whitespace org nonce → unavailable, with ZERO cost query (no unscoped cross-org sum)', async () => {
    for (const blank of ['', '   ']) {
      const fake = new FakeCost({ monthToDate: () => ({ status: 'ok', actual: 999, currency: 'USD' }) });
      const res = await reader(fake).managedSliceMtd(ACCT, blank);
      expect(res).toEqual({ status: 'unavailable', actual: null, currency: null }); // never $0, never an unscoped read
      expect(fake.calls).toHaveLength(0); // the slice query is never issued without a real nonce
    }
  });

  it('maps a $0-but-ok managed slice as a genuine ok 0 (a real "no managed spend yet", NOT "couldn\'t read")', async () => {
    const fake = new FakeCost({ monthToDate: () => ({ status: 'ok', actual: 0, currency: '' }) });
    expect(await reader(fake).managedSliceMtd(ACCT, 'org-nonce-1')).toEqual({ status: 'ok', actual: 0, currency: '' });
  });

  it('passes UNAUTHORIZED through to BilledResultV1 (null actual — the rejected read is never $0) — COST-401', async () => {
    const fake = new FakeCost({ monthToDate: () => ({ status: 'unauthorized' }) });
    expect(await reader(fake).managedSliceMtd(ACCT, 'org-nonce-1')).toEqual({ status: 'unauthorized', actual: null, currency: null });
  });

  it('forwards { fresh: true } to the cost port (the verify probe demands a LIVE read) — COST-401', async () => {
    const fake = new FakeCost({ monthToDate: () => ({ status: 'ok', actual: 1, currency: 'USD' }) });
    await reader(fake).managedSliceMtd(ACCT, 'org-nonce-1', { fresh: true });
    const call = fake.calls.find((c) => c.method === 'monthToDate')!;
    expect(call.opts).toEqual({ fresh: true });
  });
});

describe('AzureCostReader.accountTotalForOrgMtd — the ORG-SCOPED account total (BLOCKER #3, no shared-sub leak)', () => {
  it('forwards the org nonce to subscriptionTotal so a shared subscription returns ONLY this org\'s spend', async () => {
    const fake = new FakeCost({ subscriptionTotal: () => ({ status: 'ok', actual: 50, currency: 'USD' }) });
    const res = await reader(fake).accountTotalForOrgMtd(ACCT, 'org-nonce-1');
    expect(res).toEqual({ status: 'ok', actual: 50, currency: 'USD' });
    const call = fake.calls.find((c) => c.method === 'subscriptionTotal')!;
    expect(call.scope).toBe('org-nonce-1'); // the nonce IS passed → the query FILTERS by spotOrg (org-scoped total)
  });

  it('NEGATIVE (no leak): the org variant ALWAYS passes a scope, whereas accountTotalMtd passes NONE (un-scoped)', async () => {
    const fake = new FakeCost();
    await reader(fake).accountTotalMtd(ACCT); // account-admin path → NO scope (the whole subscription)
    await reader(fake).accountTotalForOrgMtd(ACCT, 'org-nonce-1'); // org path → scope present (filtered)
    const calls = fake.calls.filter((c) => c.method === 'subscriptionTotal');
    expect(calls[0].scope).toBeUndefined(); // un-scoped account total carries no nonce
    expect(calls[1].scope).toBe('org-nonce-1'); // the org total is nonce-scoped — never the un-scoped figure
  });

  it('REFUSES a blank org nonce → unavailable with ZERO query (never falls through to the un-scoped subscription total)', async () => {
    for (const blank of ['', '   ']) {
      const fake = new FakeCost({ subscriptionTotal: () => ({ status: 'ok', actual: 999, currency: 'USD' }) });
      const res = await reader(fake).accountTotalForOrgMtd(ACCT, blank);
      expect(res).toEqual({ status: 'unavailable', actual: null, currency: null }); // never the whole-sub leak, never $0
      expect(fake.calls).toHaveLength(0);
    }
  });

  it('maps forbidden/unavailable through (never a fabricated $0)', async () => {
    const forbidden = new FakeCost({ subscriptionTotal: () => ({ status: 'forbidden' }) });
    expect(await reader(forbidden).accountTotalForOrgMtd(ACCT, 'n1')).toEqual({ status: 'forbidden', actual: null, currency: null });
  });
});

// The credential-bearing port (seam-rewire-DESIGN §1.3): a wired credential SOURCE is minted + attached adapter-side
// BEFORE delegating, and a blank-nonce refusal short-circuits BEFORE any mint (no side effect on a refused read).
describe('AzureCostReader — credential-bearing port (mint + attach adapter-side, mocked)', () => {
  const minted = { getToken: jest.fn() } as unknown as import('@azure/identity').TokenCredential;
  const credSource = jest.fn(async (_acct: AccountRefV1) => ({ provider: 'azure' as const, tokenCredential: minted, expiresAt: null }));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const readerWithCred = (fake: FakeCost) => new AzureCostReader(fake as any, credSource);
  beforeEach(() => credSource.mockClear());

  it('managedSliceMtd: a wired source mints + attaches the TokenCredential to the delegated AccountRef', async () => {
    const fake = new FakeCost({ monthToDate: () => ({ status: 'ok', actual: 5, currency: 'USD' }) });
    await readerWithCred(fake).managedSliceMtd(ACCT, 'org-nonce-1');
    expect(credSource).toHaveBeenCalledTimes(1);
    const call = fake.calls.find((c) => c.method === 'monthToDate')!;
    expect((call.account as unknown as { tokenCredential?: unknown }).tokenCredential).toBe(minted);
  });

  it('NEGATIVE: a blank nonce is refused with ZERO credential mint AND zero query (no side effect before the scope gate)', async () => {
    const fake = new FakeCost();
    const res = await readerWithCred(fake).managedSliceMtd(ACCT, '   ');
    expect(res).toEqual({ status: 'unavailable', actual: null, currency: null });
    expect(credSource).not.toHaveBeenCalled(); // the mint never runs on a refused read
    expect(fake.calls).toHaveLength(0);
  });

  it('NEGATIVE: accountTotalForOrgMtd with a blank nonce — ZERO credential mint, never the un-scoped leak', async () => {
    const fake = new FakeCost();
    const res = await readerWithCred(fake).accountTotalForOrgMtd(ACCT, '');
    expect(res).toEqual({ status: 'unavailable', actual: null, currency: null });
    expect(credSource).not.toHaveBeenCalled();
    expect(fake.calls).toHaveLength(0);
  });
});

describe('AzureCostReader — account mapping + DI guard', () => {
  it('REFUSES a non-azure account (the Azure reader only reads an Azure subscription)', async () => {
    const fake = new FakeCost();
    await expect(reader(fake).accountTotalMtd({ ...ACCT, provider: 'gcp' })).rejects.toThrow(/azure/i);
    expect(fake.calls).toHaveLength(0);
  });

  it('throws a clear not-wired error when no CostManagementService is injected (live = GATE-D)', async () => {
    await expect(new AzureCostReader().accountTotalMtd(ACCT)).rejects.toThrow(/not wired/i);
  });
});
