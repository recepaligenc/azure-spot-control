import { assessQuotaHeadroom, type QuotaInput, type QuotaAccountInput } from './assess-quota';

// Behavior-named tests (§2 TDD). Model side is SAFE now (quotaBlockedNow from the mirror); the LIVE vCPU
// used/limit read is GATE-D (needs creds) → null + a 'live-unavailable' honesty marker, NEVER a fabricated
// headroom (DOMAIN §3 honesty).

const acct = (over: Partial<QuotaAccountInput> = {}): QuotaAccountInput => ({
  accountId: 'a1',
  region: 'eastus',
  quotaBlockedNow: false,
  families: [{ family: 'standardDSv3Family', cloudQuotaType: 'azure-compute-usage', managedDemand: 8 }],
  live: null, // no live read by default (GATE-D)
  ...over,
});

const input = (over: Partial<QuotaInput> = {}): QuotaInput => ({
  correlationId: 'cid-1',
  accounts: [acct()],
  ...over,
});

describe('assessQuotaHeadroom — model-side headroom, live read GATE-D', () => {
  it('reports live-unavailable with NULL used/limit/headroom when no live read is present (never a fabricated number)', () => {
    const out = assessQuotaHeadroom(input());
    const fam = out.accounts[0].families[0];
    expect(out.accounts[0].liveStatus).toBe('live-unavailable');
    expect(fam.vcpuUsed).toBeNull();
    expect(fam.vcpuLimit).toBeNull();
    expect(fam.headroomPct).toBeNull();
    expect(fam.recommendedAction).toBe('live-unavailable');
    expect(out.accounts[0].readFreshnessSec).toBeNull();
  });

  it('surfaces quotaBlockedNow from the model (SAFE, no live read required)', () => {
    const out = assessQuotaHeadroom(input({ accounts: [acct({ quotaBlockedNow: true })] }));
    expect(out.accounts[0].quotaBlockedNow).toBe(true);
  });

  it('computes headroomPct + an ok recommendation when a live read IS present and there is headroom', () => {
    const out = assessQuotaHeadroom(input({
      accounts: [acct({ live: { status: 'ok', readFreshnessSec: 30, families: { standardDSv3Family: { used: 20, limit: 100 } } } })],
    }));
    const fam = out.accounts[0].families[0];
    expect(fam.vcpuUsed).toBe(20);
    expect(fam.vcpuLimit).toBe(100);
    expect(fam.headroomPct).toBeCloseTo(80, 1);
    expect(fam.recommendedAction).toBe('ok');
    expect(out.accounts[0].liveStatus).toBe('ok');
    expect(out.accounts[0].readFreshnessSec).toBe(30);
  });

  it('recommends request-increase when live headroom is thin', () => {
    const out = assessQuotaHeadroom(input({
      accounts: [acct({ live: { status: 'ok', readFreshnessSec: 10, families: { standardDSv3Family: { used: 96, limit: 100 } } } })],
    }));
    expect(out.accounts[0].families[0].recommendedAction).toBe('request-increase');
  });

  it('a forbidden live read is surfaced as forbidden, not a fabricated headroom', () => {
    const out = assessQuotaHeadroom(input({ accounts: [acct({ live: { status: 'forbidden', readFreshnessSec: null, families: {} } })] }));
    expect(out.accounts[0].liveStatus).toBe('forbidden');
    expect(out.accounts[0].families[0].vcpuLimit).toBeNull();
  });
});
