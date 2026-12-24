import { MtCostFinalizerService, isMonthClosedPastLag } from './mt-cost-finalizer.service';
import type { OrgContext } from '../org.service';

// A fixed UTC clock: 2026-07-06T00:00:00Z. June (2026-06) closed 06-30, +3d lag = 07-03 → PAST lag; May long past;
// July (current) is NOT closed. So of candidate months {2026-05,2026-06,2026-07}, only 05 + 06 are eligible.
const NOW = Date.UTC(2026, 6, 6);

// A default account-rollup for a month, membership-stable at [a1] (matching the default single account).
const rollup = (over: Partial<{ asOf: string; liveEstimate: number; liveEstimatePartial: boolean; currency: string; accountIds: string[] | undefined; finalized: boolean }> = {}) =>
  ({ scope: 'account', azureId: null, asOf: new Date(over.asOf ?? '2026-06-15T00:00:00Z'), liveEstimate: over.liveEstimate ?? 111, liveEstimatePartial: over.liveEstimatePartial, currency: over.currency ?? 'USD', accountIds: 'accountIds' in over ? over.accountIds : ['a1'], finalized: over.finalized ?? false });

function make(over: {
  orgIds?: string[];
  candidateMonths?: string[];
  accounts?: Array<{ orgId: string; _id: string; spOrgNonce: string }>;
  rollupsByMonth?: Record<string, unknown[]>;
  finalizedMonths?: string[];
  settleThrows?: boolean;
  billed?: (acctId: string, monthKey: string) => unknown;
  recordThrows?: unknown;
} = {}) {
  const orgs = { listActiveOrgIds: jest.fn().mockResolvedValue(over.orgIds ?? ['oeng']) };
  const accounts = { list: jest.fn().mockResolvedValue(over.accounts ?? [{ orgId: 'oeng', _id: 'a1', spOrgNonce: 'n1' }]) };
  const creds = { toAccountRef: jest.fn().mockImplementation((_scope: unknown, a: { _id: string }) => Promise.resolve({ subscriptionId: 's', tenantId: 't', _acct: a._id })) };
  const costMgmt = {
    billedForMonth: jest.fn().mockImplementation((ref: { _acct: string }, monthKey: string) =>
      Promise.resolve(over.billed ? over.billed(ref._acct, monthKey) : { status: 'ok', actual: 42, currency: 'USD' })),
  };
  const recorded: Array<{ orgId: string; snap: Record<string, unknown> }> = [];
  const costRepo = {
    distinctAccountMonths: jest.fn().mockResolvedValue(over.candidateMonths ?? ['2026-05', '2026-06', '2026-07']),
    hasFinalizedForMonth: jest.fn().mockImplementation((ctx: OrgContext, m: string) => Promise.resolve((over.finalizedMonths ?? []).includes(m))),
    // The incomplete-stamp seam. Its ABSENCE was not harmless: `finalizeOrg` calls it per month with no per-month
    // catch, so a missing method threw and silently dropped the org's REMAINING months — which is how two
    // unrelated tests started failing when the stamp landed.
    markMonthIncomplete: jest.fn().mockResolvedValue(undefined),
    clearMonthIncomplete: jest.fn().mockResolvedValue(undefined),
    // The MONTH-level verdict, written after the finalized row lands (2026-08-30).
    settleMonth: over.settleThrows ? jest.fn().mockRejectedValue(new Error("network")) : jest.fn().mockResolvedValue(undefined),
    forMonth: jest.fn().mockImplementation((ctx: OrgContext, m: string) =>
      Promise.resolve('rollupsByMonth' in over ? ((over.rollupsByMonth ?? {})[m] ?? []) : [rollup()])),
    record: jest.fn().mockImplementation((ctx: OrgContext, snap: Record<string, unknown>) => {
      if ('recordThrows' in over) return Promise.reject(over.recordThrows);
      recorded.push({ orgId: ctx.orgId, snap });
      return Promise.resolve({ orgId: 'oeng', _id: 'c', ...snap });
    }),
  };
  const scheduler = { doesExist: jest.fn(), addInterval: jest.fn(), deleteInterval: jest.fn() };
  const svc = new MtCostFinalizerService(orgs as never, accounts as never, creds as never, costMgmt as never, costRepo as never, scheduler as never);
  jest.spyOn(svc as unknown as { nowMs: () => number }, 'nowMs').mockReturnValue(NOW);
  return { svc, orgs, accounts, creds, costMgmt, costRepo, recorded };
}

const ctx: OrgContext = { userId: 'system:cost-finalizer', orgId: 'oeng', role: 'system:cost-finalizer', subtreeIds: ['oeng'] };

describe('isMonthClosedPastLag (pure — is a month closed AND past the Cost-Management lag)', () => {
  it('the previous month is eligible only once past month-end + LAG_DAYS; the current month never is', () => {
    expect(isMonthClosedPastLag('2026-06', Date.UTC(2026, 6, 6))).toBe(true); // 07-06 ≥ June-end + 3d (07-03)
    expect(isMonthClosedPastLag('2026-06', Date.UTC(2026, 6, 1))).toBe(false); // 07-01 < 07-03 lag → not yet
    expect(isMonthClosedPastLag('2026-07', Date.UTC(2026, 6, 6))).toBe(false); // current month is not closed
  });
  it('handles a year boundary + rejects a malformed month', () => {
    expect(isMonthClosedPastLag('2025-12', Date.UTC(2026, 0, 10))).toBe(true);
    expect(isMonthClosedPastLag('nope', Date.UTC(2026, 0, 10))).toBe(false);
  });
});

describe('MtCostFinalizerService.finalizeMonth', () => {
  it('finalizes: sums every account\'s billed for the month + writes a finalized row carrying the baseline estimate', async () => {
    const { svc, costRepo, recorded } = make({
      accounts: [{ orgId: 'oeng', _id: 'a1', spOrgNonce: 'n1' }, { orgId: 'oeng', _id: 'a2', spOrgNonce: 'n2' }],
      rollupsByMonth: { '2026-06': [rollup({ liveEstimate: 150, accountIds: ['a1', 'a2'] })] },
      billed: (acct) => ({ status: 'ok', actual: acct === 'a1' ? 60 : 40, currency: 'USD' }),
    });
    expect(await svc.finalizeMonth(ctx, '2026-06')).toBe('finalized');
    expect(recorded[0].snap).toMatchObject({ scope: 'account', azureId: null, monthKey: '2026-06', liveEstimate: 150, billedActual: 100, currency: 'USD', accountIds: ['a1', 'a2'], finalized: true });
    expect(costRepo.record).toHaveBeenCalledTimes(1);
  });

  it('picks the LATEST rollup for the baseline estimate (end-of-month state)', async () => {
    const { svc, recorded } = make({
      rollupsByMonth: { '2026-06': [rollup({ asOf: '2026-06-10T00:00:00Z', liveEstimate: 80 }), rollup({ asOf: '2026-06-30T20:00:00Z', liveEstimate: 130 })] },
    });
    await svc.finalizeMonth(ctx, '2026-06');
    expect(recorded[0].snap.liveEstimate).toBe(130);
  });

  it('is org-isolated: the per-account read passes the account spotOrg nonce + the target month (fresh)', async () => {
    const { svc, costMgmt } = make({ accounts: [{ orgId: 'oeng', _id: 'a1', spOrgNonce: 'nonceX' }] });
    await svc.finalizeMonth(ctx, '2026-05');
    expect(costMgmt.billedForMonth).toHaveBeenCalledWith(expect.anything(), '2026-05', 'nonceX', { fresh: true });
  });

  it('ALREADY: a month with an existing finalized row is skipped (idempotent — never double-finalized)', async () => {
    const { svc, costRepo } = make({ finalizedMonths: ['2026-06'] });
    expect(await svc.finalizeMonth(ctx, '2026-06')).toBe('already');
    expect(costRepo.record).not.toHaveBeenCalled();
  });

  it('NO-BASELINE: a month with no account snapshots is not fabricated ($0), it is skipped', async () => {
    const { svc, costRepo } = make({ rollupsByMonth: {} }); // forMonth → []
    expect(await svc.finalizeMonth(ctx, '2026-06')).toBe('no-baseline');
    expect(costRepo.record).not.toHaveBeenCalled();
  });

  it('INCOMPLETE: any non-ok account read skips the month (whole-cost-or-skip — never a wrong final number)', async () => {
    const { svc, costRepo } = make({
      accounts: [{ orgId: 'oeng', _id: 'a1', spOrgNonce: 'n1' }, { orgId: 'oeng', _id: 'a2', spOrgNonce: 'n2' }],
      billed: (acct) => (acct === 'a2' ? { status: 'forbidden' } : { status: 'ok', actual: 60, currency: 'USD' }),
    });
    expect(await svc.finalizeMonth(ctx, '2026-06')).toBe('incomplete');
    expect(costRepo.record).not.toHaveBeenCalled();
  });

  it('INCOMPLETE: a read that THROWS skips the month (retry next run), never aborts', async () => {
    const { svc } = make({});
    (svc as unknown as { creds: { toAccountRef: jest.Mock } }).creds.toAccountRef = jest.fn().mockRejectedValue(new Error('decrypt down'));
    expect(await svc.finalizeMonth(ctx, '2026-06')).toBe('incomplete');
  });

  it('INCOMPLETE: mixed currencies across accounts cannot be summed → skipped', async () => {
    const { svc } = make({
      accounts: [{ orgId: 'oeng', _id: 'a1', spOrgNonce: 'n1' }, { orgId: 'oeng', _id: 'a2', spOrgNonce: 'n2' }],
      billed: (acct) => ({ status: 'ok', actual: 10, currency: acct === 'a1' ? 'USD' : 'EUR' }),
    });
    expect(await svc.finalizeMonth(ctx, '2026-06')).toBe('incomplete');
  });

  it('INCOMPLETE: a NEGATIVE credit in a different currency is caught (currency check is not gated on actual>0)', async () => {
    const { svc } = make({
      accounts: [{ orgId: 'oeng', _id: 'a1', spOrgNonce: 'n1' }, { orgId: 'oeng', _id: 'a2', spOrgNonce: 'n2' }],
      billed: (acct) => (acct === 'a1' ? { status: 'ok', actual: 10, currency: 'USD' } : { status: 'ok', actual: -5, currency: 'EUR' }),
    });
    expect(await svc.finalizeMonth(ctx, '2026-06')).toBe('incomplete'); // 10 USD + (−5 EUR) must never become 5 USD
  });

  it('INCOMPLETE: the account SET changed AFTER the month (current ≠ the month\'s recorded set) → defer', async () => {
    const { svc, costRepo } = make({
      accounts: [{ orgId: 'oeng', _id: 'a1', spOrgNonce: 'n1' }], // one account now…
      rollupsByMonth: { '2026-06': [rollup({ accountIds: ['a1', 'a2'] })] }, // …but the month was measured over two
    });
    expect(await svc.finalizeMonth(ctx, '2026-06')).toBe('incomplete');
    expect(costRepo.record).not.toHaveBeenCalled();
  });

  it('INCOMPLETE: a delete+add that PRESERVES the count is still caught (set differs, not just the count)', async () => {
    const { svc } = make({
      accounts: [{ orgId: 'oeng', _id: 'aB', spOrgNonce: 'nB' }], // A was replaced by B (count still 1)…
      rollupsByMonth: { '2026-06': [rollup({ accountIds: ['aA'] })] }, // …but the month was A's
    });
    expect(await svc.finalizeMonth(ctx, '2026-06')).toBe('incomplete');
  });

  it('INCOMPLETE: membership changed DURING the month (two rollups disagree on the set) → never finalized', async () => {
    const { svc } = make({
      accounts: [{ orgId: 'oeng', _id: 'a1', spOrgNonce: 'n1' }],
      rollupsByMonth: { '2026-06': [rollup({ asOf: '2026-06-05T00:00:00Z', accountIds: ['a1', 'a2'] }), rollup({ asOf: '2026-06-25T00:00:00Z', accountIds: ['a1'] })] },
    });
    expect(await svc.finalizeMonth(ctx, '2026-06')).toBe('incomplete'); // A was deleted mid-month → its early spend is unrecoverable
  });

  it('INCOMPLETE: a LEGACY rollup without accountIds cannot be membership-verified → not finalized', async () => {
    const { svc } = make({ rollupsByMonth: { '2026-06': [rollup({ accountIds: undefined })] } });
    expect(await svc.finalizeMonth(ctx, '2026-06')).toBe('incomplete');
  });

  it('finalizes when the account SET is stable all month AND still matches + stamps accountIds', async () => {
    const { svc, recorded } = make({
      accounts: [{ orgId: 'oeng', _id: 'a1', spOrgNonce: 'n1' }, { orgId: 'oeng', _id: 'a2', spOrgNonce: 'n2' }],
      rollupsByMonth: { '2026-06': [rollup({ asOf: '2026-06-10T00:00:00Z', accountIds: ['a1', 'a2'] }), rollup({ asOf: '2026-06-30T00:00:00Z', accountIds: ['a2', 'a1'] })] }, // same set, order-insensitive
      billed: () => ({ status: 'ok', actual: 25, currency: 'USD' }),
    });
    expect(await svc.finalizeMonth(ctx, '2026-06')).toBe('finalized');
    expect(recorded[0].snap).toMatchObject({ billedActual: 50, accountIds: ['a1', 'a2'], finalized: true });
  });

  it('ALREADY (cross-instance): a duplicate-key on insert (another replica won the race) is treated as already finalized', async () => {
    const { svc } = make({ recordThrows: Object.assign(new Error('E11000 duplicate key'), { code: 11000 }) });
    expect(await svc.finalizeMonth(ctx, '2026-06')).toBe('already');
  });

  it('a NON-duplicate record error propagates (never silently swallowed)', async () => {
    const { svc } = make({ recordThrows: new Error('mongo down') });
    await expect(svc.finalizeMonth(ctx, '2026-06')).rejects.toThrow(/mongo down/i);
  });

  it('a genuine $0 month (empty currency) still finalizes (a closed month with no spend is a real 0, not unknown)', async () => {
    const { svc, recorded } = make({ billed: () => ({ status: 'ok', actual: 0, currency: '' }) });
    expect(await svc.finalizeMonth(ctx, '2026-06')).toBe('finalized');
    expect(recorded[0].snap).toMatchObject({ billedActual: 0, finalized: true, currency: 'USD' }); // falls back to baseline currency
  });
});

describe('MtCostFinalizerService.runOnce', () => {
  it('finalizes every eligible closed month for every active org (per-org context)', async () => {
    const { svc, recorded } = make({ orgIds: ['o1', 'o2'] });
    await svc.runOnce();
    // 2 orgs × 2 eligible months (2026-06, 2026-05) = 4 finalized rows
    expect(recorded.map((r) => `${r.orgId}:${r.snap.monthKey}`).sort()).toEqual(['o1:2026-05', 'o1:2026-06', 'o2:2026-05', 'o2:2026-06']);
  });

  it('per-org isolation: one org throwing never aborts the others', async () => {
    const { svc, recorded } = make({ orgIds: ['obad', 'ogood'] });
    (svc as unknown as { accounts: { list: jest.Mock } }).accounts.list = jest
      .fn()
      .mockImplementation((c: OrgContext) => (c.orgId === 'obad' ? Promise.reject(new Error('boom')) : Promise.resolve([{ orgId: 'oeng', _id: 'a1', spOrgNonce: 'n1' }])));
    await svc.runOnce();
    expect(recorded.every((r) => r.orgId === 'ogood')).toBe(true);
    expect(recorded.length).toBe(2); // ogood's two months
  });

  it('non-overlapping: a second concurrent pass is a no-op', async () => {
    const { svc, orgs } = make({});
    (svc as unknown as { running: boolean }).running = true;
    await svc.runOnce();
    expect(orgs.listActiveOrgIds).not.toHaveBeenCalled();
  });
});

describe('MtCostFinalizerService.onApplicationBootstrap (lifecycle guards)', () => {
  const build = () => {
    const s = { doesExist: jest.fn().mockReturnValue(false), addInterval: jest.fn(), deleteInterval: jest.fn() };
    const svc = new MtCostFinalizerService({} as never, {} as never, {} as never, {} as never, {} as never, s as never);
    return { svc, s };
  };
  it('NODE_ENV=test → never registers an interval', () => {
    const prev = process.env.NODE_ENV; process.env.NODE_ENV = 'test';
    const { svc, s } = build(); svc.onApplicationBootstrap();
    expect(s.addInterval).not.toHaveBeenCalled();
    process.env.NODE_ENV = prev;
  });
  it('MT_COST_FINALIZER_DISABLED=1 → never registers an interval', () => {
    const prevEnv = process.env.NODE_ENV; const prevDis = process.env.MT_COST_FINALIZER_DISABLED;
    process.env.NODE_ENV = 'production'; process.env.MT_COST_FINALIZER_DISABLED = '1';
    const { svc, s } = build(); svc.onApplicationBootstrap();
    expect(s.addInterval).not.toHaveBeenCalled();
    process.env.NODE_ENV = prevEnv; process.env.MT_COST_FINALIZER_DISABLED = prevDis;
  });
});
describe('B1 — a closed month that could NOT be settled says so, and says WHY', () => {
  it('records the reason instead of discarding it — the failure was invisible where the number looked most final', async () => {
    // Before this the outcome was dropped on the floor: an unsettled closed month rendered exactly like a settled
    // one, so the figure read as authoritative while still being month-to-date.
    const { svc, costRepo } = make({ candidateMonths: ['2026-06'], billed: () => ({ status: 'forbidden' }) });
    await svc.runOnce();
    expect(costRepo.markMonthIncomplete).toHaveBeenCalledWith(expect.anything(), '2026-06', 'forbidden');
  });

  it.each([
    ['forbidden', 'forbidden'],
    ['unauthorized', 'unauthorized'],
    ['unavailable', 'provider-unavailable'],
  ])('keeps %s DISTINCT — three different operator actions must not collapse into one reason', async (status, reason) => {
    const { svc, costRepo } = make({ candidateMonths: ['2026-06'], billed: () => ({ status }) });
    await svc.runOnce();
    expect(costRepo.markMonthIncomplete).toHaveBeenCalledWith(expect.anything(), '2026-06', reason);
  });

  it('a month that finalizes CLEARS a stale reason — an old explanation must not outlive the problem', async () => {
    const { svc, costRepo } = make({ candidateMonths: ['2026-06'] });
    await svc.runOnce();
    expect(costRepo.clearMonthIncomplete).toHaveBeenCalledWith(expect.anything(), '2026-06');
    expect(costRepo.markMonthIncomplete).not.toHaveBeenCalled();
  });
});


describe('finalization carries the baseline estimate\'s PARTIALITY, not just its number (review 2026-08-30)', () => {
  /**
   * `history()` prefers a FINALIZED row over any snapshot. So copying `liveEstimate` without
   * `liveEstimatePartial` let a correctly-marked snapshot be replaced by an unmarked copy — the marker survived
   * being written, survived every read path, and then died at the one boundary that outranks all of them.
   */
  it('a PARTIAL baseline finalizes as partial', async () => {
    const { svc, recorded } = make({
      accounts: [{ orgId: 'oeng', _id: 'a1', spOrgNonce: 'n1' }],
      rollupsByMonth: { '2026-06': [rollup({ liveEstimate: 150, accountIds: ['a1'], liveEstimatePartial: true })] },
      billed: () => ({ status: 'ok', actual: 100, currency: 'USD' }),
    });
    expect(await svc.finalizeMonth(ctx, '2026-06')).toBe('finalized');
    expect(recorded[0].snap).toMatchObject({ liveEstimate: 150, liveEstimatePartial: true });
  });

  it('a COMPLETE baseline finalizes as complete — the marker must not appear from nowhere', async () => {
    const { svc, recorded } = make({
      accounts: [{ orgId: 'oeng', _id: 'a1', spOrgNonce: 'n1' }],
      rollupsByMonth: { '2026-06': [rollup({ liveEstimate: 150, accountIds: ['a1'], liveEstimatePartial: false })] },
      billed: () => ({ status: 'ok', actual: 100, currency: 'USD' }),
    });
    await svc.finalizeMonth(ctx, '2026-06');
    expect(recorded[0].snap).toMatchObject({ liveEstimatePartial: false });
  });
});

describe('a finalized month RE-ASSERTS its verdict — a lost write is recoverable, not permanent (review 2026-08-30)', () => {
  /**
   * Throwing from `settleMonth` stopped the failure being silent, but the month still returned `finalized` and
   * every later pass short-circuited on the finalized-row gate — so an earlier `unsettled` document could stay
   * authoritative for good, which is the outcome the throw was meant to prevent, one step further out. The
   * finalized row PROVES the month settled, so re-asserting is safe and idempotent.
   */
  it('re-asserts on a month that is already finalized', async () => {
    const { svc, costRepo } = make({ finalizedMonths: ['2026-06'], candidateMonths: ['2026-06'] });
    expect(await svc.finalizeMonth(ctx, '2026-06')).toBe('already');
    expect(costRepo.settleMonth).toHaveBeenCalledWith(expect.anything(), '2026-06');
  });

  it('a re-assertion that fails does not break the pass — a later one tries again', async () => {
    const { svc, costRepo } = make({ finalizedMonths: ['2026-06'], candidateMonths: ['2026-06'] });
    costRepo.settleMonth.mockRejectedValueOnce(new Error('network'));
    await expect(svc.finalizeMonth(ctx, '2026-06')).resolves.toBe('already');
  });

  it('a FIRST finalize whose verdict write fails still reports finalized — the row landed', async () => {
    // The row is the durable fact; the verdict is re-asserted by the gate above on any later pass.
    const { svc } = make({
      accounts: [{ orgId: 'oeng', _id: 'a1', spOrgNonce: 'n1' }],
      rollupsByMonth: { '2026-06': [rollup({ liveEstimate: 150, accountIds: ['a1'] })] },
      billed: () => ({ status: 'ok', actual: 100, currency: 'USD' }),
      settleThrows: true,
    });
    await expect(svc.finalizeMonth(ctx, '2026-06')).resolves.toBe('finalized');
  });
});
