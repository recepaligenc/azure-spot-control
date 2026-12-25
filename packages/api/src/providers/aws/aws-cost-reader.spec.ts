/**
 * Spec for AwsCostReader (design §3.3) over a MOCKED Cost Explorer port. Covers the whole-account total, the
 * org-nonce-scoped slice, and the cost-honesty degradation (forbidden/unavailable, NEVER $0). PROVES the org slice
 * filters by the required nonce so a shared account never sums another org (the §5.2 cross-org leak).
 */
import { AwsCostReader } from './aws-cost-reader';
import type { AccountRefV1 } from '../provider-seam';
import { type CostExplorerCommand, type CostExplorerPort, type GetCostAndUsageOutput } from './aws-sdk-ports';

const ACCT: AccountRefV1 = { provider: 'aws', accountScopeId: '123456789012', orgScopeId: 'org-1', accountRecordId: 'a-1', region: 'us-east-1' };

class FakeCe implements CostExplorerPort {
  calls: CostExplorerCommand[] = [];
  constructor(private readonly handler: () => GetCostAndUsageOutput) {}
  async send(cmd: CostExplorerCommand): Promise<GetCostAndUsageOutput> {
    this.calls.push(cmd);
    return this.handler();
  }
}

const result = (amount: string, unit = 'USD'): GetCostAndUsageOutput => ({
  ResultsByTime: [{ Total: { UnblendedCost: { Amount: amount, Unit: unit } } }],
});
const awsError = (name: string) => Object.assign(new Error(name), { name });
const reader = (fake: CostExplorerPort) => new AwsCostReader(() => fake, () => new Date('2026-06-15T00:00:00Z'));

describe('AwsCostReader.accountTotalMtd — the WHOLE-account real bill (incl. EBS + Elastic IP — a stopped box is NOT free)', () => {
  it('returns the unblended MTD total for the selected linked account across all services', async () => {
    const fake = new FakeCe(() => result('142.50'));
    const res = await reader(fake).accountTotalMtd(ACCT);
    expect(res).toEqual({ status: 'ok', actual: 142.5, currency: 'USD' });
    expect(fake.calls[0].input.Filter).toEqual({ Dimensions: { Key: 'LINKED_ACCOUNT', Values: [ACCT.accountScopeId] } });
    expect(fake.calls[0].input.Metrics).toEqual(['UnblendedCost']);
  });

  it('uses a month-to-date window with an EXCLUSIVE end (today included)', async () => {
    const fake = new FakeCe(() => result('1'));
    await reader(fake).accountTotalMtd(ACCT);
    expect(fake.calls[0].input.TimePeriod).toEqual({ Start: '2026-06-01', End: '2026-06-16' });
  });
});

describe('AwsCostReader.managedSliceMtd — OUR slice, filtered by the REQUIRED org nonce (no cross-org leak, §5.2)', () => {
  it('filters by managedBy AND the org nonce so a shared account never sums another org', async () => {
    const fake = new FakeCe(() => result('12.00'));
    const res = await reader(fake).managedSliceMtd(ACCT, 'naaaaaaaaaaaaaaaaaaaaaaaa');
    expect(res).toEqual({ status: 'ok', actual: 12, currency: 'USD' });
    const outer = fake.calls[0].input.Filter as { And: [unknown, { And: Array<{ Tags: { Key: string; Values: string[] } }> }] };
    expect(outer.And[0]).toEqual({ Dimensions: { Key: 'LINKED_ACCOUNT', Values: [ACCT.accountScopeId] } });
    const filter = outer.And[1];
    const keys = filter.And.map((t) => t.Tags.Key).sort();
    expect(keys).toEqual(['managedBy', 'spotOrg']);
    expect(filter.And.find((t) => t.Tags.Key === 'spotOrg')!.Tags.Values).toEqual(['naaaaaaaaaaaaaaaaaaaaaaaa']);
  });

  it('REFUSES a blank/whitespace org nonce → unavailable, with ZERO Cost Explorer query (no unscoped cross-org sum)', async () => {
    for (const blank of ['', '   ']) {
      const fake = new FakeCe(() => result('999.99'));
      const res = await reader(fake).managedSliceMtd(ACCT, blank);
      expect(res).toEqual({ status: 'unavailable', actual: null, currency: null }); // never $0, never an unscoped read
      expect(fake.calls).toHaveLength(0); // the slice query is never issued without a real nonce (§5.2)
    }
  });
});

describe('AwsCostReader.accountTotalForOrgMtd — the ORG-SCOPED account total (BLOCKER #3, no shared-account leak)', () => {
  it('filters by the org nonce ONLY (all services for this org — NOT also managedBy, that is the slice)', async () => {
    const fake = new FakeCe(() => result('80.00'));
    const res = await reader(fake).accountTotalForOrgMtd(ACCT, 'naaaaaaaaaaaaaaaaaaaaaaaa');
    expect(res).toEqual({ status: 'ok', actual: 80, currency: 'USD' });
    const outer = fake.calls[0].input.Filter as { And: [unknown, { Tags: { Key: string; Values: string[] } }] };
    expect(outer.And[0]).toEqual({ Dimensions: { Key: 'LINKED_ACCOUNT', Values: [ACCT.accountScopeId] } });
    const filter = outer.And[1];
    expect(filter.Tags.Key).toBe('spotOrg'); // scoped to the org nonce
    expect(filter.Tags.Values).toEqual(['naaaaaaaaaaaaaaaaaaaaaaaa']);
    expect((filter as { And?: unknown }).And).toBeUndefined(); // NOT the 2-key managedBy+spotOrg slice filter
  });

  it('NEGATIVE (no leak): all calls select the account; the org variant additionally requires the nonce', async () => {
    const unscoped = new FakeCe(() => result('200'));
    await reader(unscoped).accountTotalMtd(ACCT);
    expect(unscoped.calls[0].input.Filter).toEqual({ Dimensions: { Key: 'LINKED_ACCOUNT', Values: [ACCT.accountScopeId] } });
    const scoped = new FakeCe(() => result('80'));
    await reader(scoped).accountTotalForOrgMtd(ACCT, 'naaaaaaaaaaaaaaaaaaaaaaaa');
    expect(scoped.calls[0].input.Filter).toEqual({ And: [
      { Dimensions: { Key: 'LINKED_ACCOUNT', Values: [ACCT.accountScopeId] } },
      { Tags: { Key: 'spotOrg', Values: ['naaaaaaaaaaaaaaaaaaaaaaaa'] } },
    ] });
  });

  it('REFUSES a blank org nonce → unavailable with ZERO query (never the un-scoped whole-account leak)', async () => {
    for (const blank of ['', '   ']) {
      const fake = new FakeCe(() => result('999'));
      expect(await reader(fake).accountTotalForOrgMtd(ACCT, blank)).toEqual({ status: 'unavailable', actual: null, currency: null });
      expect(fake.calls).toHaveLength(0);
    }
  });
});

describe('AwsCostReader — cost honesty: forbidden/unavailable, NEVER $0 for "couldn\'t read" (DOMAIN §3)', () => {
  it('maps a role lacking ce:GetCostAndUsage (AccessDenied) → forbidden, actual null', async () => {
    const fake = new FakeCe(() => {
      throw awsError('AccessDeniedException');
    });
    expect(await reader(fake).accountTotalMtd(ACCT)).toEqual({ status: 'forbidden', actual: null, currency: null });
  });

  it('maps a transient/auth/throttle failure → unavailable, actual null (never $0)', async () => {
    const fake = new FakeCe(() => {
      throw awsError('ThrottlingException');
    });
    expect(await reader(fake).accountTotalMtd(ACCT)).toEqual({ status: 'unavailable', actual: null, currency: null });
  });

  it('maps a missing/garbage amount → unavailable, never a fabricated $0', async () => {
    const fake = new FakeCe(() => ({ ResultsByTime: [{ Total: {} }] }));
    expect(await reader(fake).accountTotalMtd(ACCT)).toEqual({ status: 'unavailable', actual: null, currency: null });
  });
});


describe('AwsCostReader — hostile/partial results and unwired ports', () => {
  it.each([' ', '0x10', 'Infinity', 'NaN', '1 USD'])('rejects malformed amount %j rather than inventing a number', async amount => {
    expect(await reader(new FakeCe(() => result(amount))).accountTotalMtd(ACCT)).toEqual({ status: 'unavailable', actual: null, currency: null });
  });
  it.each(['', 'usd', 'not-a-currency'])('rejects invalid currency %j', async currency => {
    expect(await reader(new FakeCe(() => result('1', currency))).accountTotalMtd(ACCT)).toEqual({ status: 'unavailable', actual: null, currency: null });
  });
  it('never reports an unfinished page or multiple monthly totals as the complete MTD amount', async () => {
    for (const output of [ { ...result('1'), NextPageToken: 'more' },
      { ResultsByTime: [...result('1').ResultsByTime!, ...result('2').ResultsByTime!] } ]) {
      expect(await reader(new FakeCe(() => output)).accountTotalMtd(ACCT)).toEqual({ status: 'unavailable', actual: null, currency: null });
    }
  });
  it('unwired client construction degrades truthfully; invalid account makes zero port calls', async () => {
    expect(await new AwsCostReader().accountTotalMtd(ACCT)).toEqual({ status: 'unavailable', actual: null, currency: null });
    const fake = new FakeCe(() => result('100'));
    expect(await reader(fake).accountTotalMtd({ ...ACCT, accountScopeId: '../foreign' })).toEqual({ status: 'unavailable', actual: null, currency: null });
    expect(fake.calls).toHaveLength(0);
  });
  it('preserves real zero and negative credit values with valid currency', async () => {
    expect(await reader(new FakeCe(() => result('0.00'))).accountTotalMtd(ACCT)).toEqual({ status: 'ok', actual: 0, currency: 'USD' });
    expect(await reader(new FakeCe(() => result('-2.50'))).accountTotalMtd(ACCT)).toEqual({ status: 'ok', actual: -2.5, currency: 'USD' });
  });
});
