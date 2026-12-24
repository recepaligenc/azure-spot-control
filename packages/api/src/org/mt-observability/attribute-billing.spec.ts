import { attributeBilling, toExportRows, budgetVerdict, type AttributionInput, type AccountAttributionInput, type BudgetInput } from './attribute-billing';

// Behavior-named tests (§2 TDD) — cost honesty is END-TO-END (DOMAIN §3): a failed read is NEVER $0; disk + IP
// disclosed even when stopped; per-currency only (never cross-summed); a partial (undercount) number is flagged
// ON the number, not only nearby metadata.

const acct = (over: Partial<AccountAttributionInput> = {}): AccountAttributionInput => ({
  accountId: 'a1',
  subscriptionId: 'sub-1',
  region: 'eastus',
  accountShared: true, // MVP default — nonce-scoped-always (the un-scoped whole-sub path is GATE-B-gated)
  total: { status: 'ok', actual: 120, currency: 'USD' },
  managed: { status: 'ok', actual: 30, currency: 'USD' },
  secretExpired: false,
  storage: {
    storageSyncedAt: '2026-06-30T00:00:00Z',
    osDiskSku: 'Premium_LRS', osDiskGiB: 128,
    dataDiskSku: 'Premium_LRS', dataDiskGiB: 256, dataDiskMixedSku: false,
    hasStaticIp: true,
  },
  ...over,
});

const input = (over: Partial<AttributionInput> = {}): AttributionInput => ({
  correlationId: 'cid-1',
  accounts: [acct()],
  sharedSubscriptionNote: 'shared note',
  ...over,
});

describe('attributeBilling — cost-honest per-tenant attribution', () => {
  it('an ok read is reflected with its actual + currency and partial:false when storage is fully synced', () => {
    const out = attributeBilling(input());
    expect(out.accounts[0].total).toEqual({ status: 'ok', actual: 120, currency: 'USD', partial: false, partialReason: null });
    expect(out.accounts[0].managed.partial).toBe(false);
    expect(out.readable).toBe(1);
    expect(out.blocked).toBe(0);
  });

  it('a forbidden cost read is NEVER coerced to $0 — actual null, status forbidden, counted blocked', () => {
    const out = attributeBilling(input({ accounts: [acct({ total: { status: 'forbidden' }, managed: { status: 'forbidden' } })] }));
    expect(out.accounts[0].total.actual).toBeNull();
    expect(out.accounts[0].total.status).toBe('forbidden');
    expect(out.blocked).toBe(1);
    expect(out.readable).toBe(0);
    expect(out.totalsByCurrency).toEqual([]); // a blocked read contributes NOTHING (not a 0)
  });

  it('discloses disk + public IP even when a box is stopped (a stopped box is NOT free)', () => {
    const out = attributeBilling(input());
    expect(out.accounts[0].storage.hasStaticIp).toBe(true);
    expect(out.accounts[0].storage.osDiskGiB).toBe(128);
    expect(out.accounts[0].storage.dataDiskGiB).toBe(256);
    expect(out.costHonestyNote).toMatch(/stopped box is NOT free/i);
  });

  it('un-synced storage marks the number PARTIAL with reason storage-unsynced (never a silent complete)', () => {
    const out = attributeBilling(input({
      accounts: [acct({ storage: { storageSyncedAt: null, osDiskSku: null, osDiskGiB: null, dataDiskSku: null, dataDiskGiB: null, dataDiskMixedSku: false, hasStaticIp: null } })],
    }));
    expect(out.accounts[0].storagePartial).toBe(true);
    expect(out.accounts[0].storage.synced).toBe(false);
    expect(out.accounts[0].managed.partial).toBe(true);
    expect(out.accounts[0].managed.partialReason).toBe('storage-unsynced');
    expect(out.accounts[0].total.partial).toBe(true); // mirrored onto the number, not just metadata
  });

  it('mixed-SKU data disks mark the number partial (the single representative SKU under-represents)', () => {
    const out = attributeBilling(input({
      accounts: [acct({ storage: { ...acct().storage, dataDiskMixedSku: true } })],
    }));
    expect(out.accounts[0].storagePartial).toBe(true);
    expect(out.accounts[0].managed.partialReason).toBe('data-disk-mixed-sku');
  });

  it('sums per-currency ONLY, never cross-summing different currencies', () => {
    const out = attributeBilling(input({
      accounts: [
        acct({ accountId: 'a1', total: { status: 'ok', actual: 100, currency: 'USD' } }),
        acct({ accountId: 'a2', total: { status: 'ok', actual: 50, currency: 'EUR' } }),
        acct({ accountId: 'a3', total: { status: 'ok', actual: 25, currency: 'USD' } }),
      ],
    }));
    const usd = out.totalsByCurrency.find((t) => t.currency === 'USD')!;
    const eur = out.totalsByCurrency.find((t) => t.currency === 'EUR')!;
    expect(usd.amount).toBe(125);
    expect(eur.amount).toBe(50);
    expect(out.totalsByCurrency).toHaveLength(2);
  });

  it('a per-currency total carries partial:true when ANY contributing account number was partial', () => {
    const out = attributeBilling(input({
      accounts: [
        acct({ accountId: 'a1', total: { status: 'ok', actual: 100, currency: 'USD' }, storage: { ...acct().storage, storageSyncedAt: null } }),
      ],
    }));
    expect(out.totalsByCurrency[0].partial).toBe(true);
  });

  it('preserves accountShared labelling (MVP nonce-scoped-always: shared total is the org scoped figure)', () => {
    const shared = attributeBilling(input({ accounts: [acct({ accountShared: true })] }));
    const sole = attributeBilling(input({ accounts: [acct({ accountShared: false })] }));
    expect(shared.accounts[0].accountShared).toBe(true);
    expect(sole.accounts[0].accountShared).toBe(false);
  });
});

describe('toExportRows — SIEM/FinOps rows with honesty preserved', () => {
  it('exports a failed read as its STATUS string, NEVER 0', () => {
    const rows = toExportRows('oeng', input({ accounts: [acct({ total: { status: 'unavailable' }, managed: { status: 'forbidden' } })] }));
    expect(rows[0].totalStatus).toBe('unavailable');
    expect(rows[0].totalActual).toBeNull();
    expect(rows[0].managedStatus).toBe('forbidden');
    expect(rows[0].managedActual).toBeNull();
    expect(rows[0].orgId).toBe('oeng');
  });

  it('exports the disk/IP completeness markers + partial flags alongside the actuals', () => {
    const rows = toExportRows('oeng', input({ accounts: [acct({ storage: { ...acct().storage, storageSyncedAt: null } })] }));
    expect(rows[0].storageSynced).toBe(false);
    expect(rows[0].storagePartial).toBe(true);
    expect(rows[0].managedPartial).toBe(true);
    expect(rows[0].partialReason).toBe('storage-unsynced');
    expect(rows[0].hasStaticIp).toBe(true);
    expect(rows[0].dataDiskGiB).toBe(256);
  });

  it('an UNAUTHORIZED read exports its status string and is NEVER a working token (tokenOk false — COST-401 row 17b)', () => {
    const attribution = attributeBilling(input({ accounts: [acct({ total: { status: 'unauthorized' }, managed: { status: 'unauthorized' } })] }));
    expect(attribution.accounts[0].tokenOk).toBe(false);
    expect(attribution.accounts[0].total.status).toBe('unauthorized');
    expect(attribution.accounts[0].total.actual).toBeNull(); // never 0 for a rejected read
    const rows = toExportRows('oeng', input({ accounts: [acct({ total: { status: 'unauthorized' }, managed: { status: 'unauthorized' } })] }));
    expect(rows[0].totalStatus).toBe('unauthorized');
    expect(rows[0].managedActual).toBeNull();
  });

  it('every exported row carries the caller orgId — never another org row', () => {
    const rows = toExportRows('oeng', input({ accounts: [acct({ accountId: 'a1' }), acct({ accountId: 'a2' })] }));
    expect(rows.every((r) => r.orgId === 'oeng')).toBe(true);
  });
});

describe('budgetVerdict — per-org budget isolation, REFUSE a verdict on a non-comparable basis', () => {
  const budget = (over: Partial<BudgetInput> = {}): BudgetInput => ({
    scope: 'all',
    limit: 100,
    currency: 'USD',
    spend: { status: 'ok', actual: 30, currency: 'USD', partial: false, partialReason: null },
    subtreeScoped: false,
    ...over,
  });

  it('under budget when the managed spend is below the limit, same currency, complete', () => {
    const v = budgetVerdict(budget({ spend: { status: 'ok', actual: 30, currency: 'USD', partial: false, partialReason: null } }));
    expect(v.comparable).toBe(true);
    expect(v.verdict).toBe('under');
  });

  it('over budget when the managed spend exceeds the limit', () => {
    const v = budgetVerdict(budget({ limit: 20, spend: { status: 'ok', actual: 30, currency: 'USD', partial: false, partialReason: null } }));
    expect(v.verdict).toBe('over');
  });

  it('REFUSES a verdict (unknown) on a forbidden spend read — never a false "under"', () => {
    const v = budgetVerdict(budget({ spend: { status: 'forbidden', actual: null, currency: null, partial: false, partialReason: null } }));
    expect(v.comparable).toBe(false);
    expect(v.verdict).toBe('unknown');
    expect(v.incomparableReason).toBe('forbidden');
  });

  it('REFUSES a verdict on an UNAUTHORIZED spend read (cost API rejected the subscription) — never a false "under" from actual??0 (COST-401 row 16)', () => {
    const v = budgetVerdict(budget({ spend: { status: 'unauthorized', actual: null, currency: null, partial: false, partialReason: null } }));
    expect(v.comparable).toBe(false);
    expect(v.verdict).toBe('unknown');
    expect(v.incomparableReason).toBe('unauthorized');
  });

  it('REFUSES a verdict on a PARTIAL (undercount) managed spend — never a confident verdict off an under-disclosed number', () => {
    const v = budgetVerdict(budget({ spend: { status: 'ok', actual: 30, currency: 'USD', partial: true, partialReason: 'storage-unsynced' } }));
    expect(v.comparable).toBe(false);
    expect(v.verdict).toBe('unknown');
    expect(v.incomparableReason).toBe('storage-partial');
  });

  it('REFUSES a verdict on a currency mismatch (the spend is in a different currency than the limit)', () => {
    const v = budgetVerdict(budget({ currency: 'USD', spend: { status: 'ok', actual: 30, currency: 'EUR', partial: false, partialReason: null } }));
    expect(v.comparable).toBe(false);
    expect(v.incomparableReason).toBe('currency-mismatch');
  });

  it('a subtree-scoped budget is unknown in active-node-only MVP (never "under" off node-only spend)', () => {
    const v = budgetVerdict(budget({ subtreeScoped: true }));
    expect(v.comparable).toBe(false);
    expect(v.verdict).toBe('unknown');
    expect(v.incomparableReason).toBe('subtree-rollup-not-in-mvp');
  });
});

describe('billing partiality fires on EVERY untrustworthy-disk marker, not just mixed tiers (CMR-06)', () => {
  /**
   * `storagePartiality` tested only `dataDiskMixedSku`, so a synced VM whose data-disk tier or size was UNREADABLE
   * produced `partial: false` — a confident billed figure resting on a disk set we could not read. Same class as
   * the defect that started this work, one consumer further along.
   */
  const withFlags = (flags: Record<string, boolean>) =>
    attributeBilling(input({ accounts: [acct({ storage: { ...acct().storage, ...flags } })] }));

  it.each([
    ['an unreadable tier', { dataDiskTierUnknown: true }],
    ['an unreadable size', { dataDiskSizeUnknown: true }],
    ['mixed tiers', { dataDiskMixedSku: true }],
  ])('%s makes the account figure partial', (_l, flags) => {
    expect(withFlags(flags).accounts[0].total.partial).toBe(true);
  });

  it('a fully readable synced VM is NOT partial — the marker must not fire on healthy data', () => {
    expect(withFlags({}).accounts[0].total.partial).toBe(false);
  });
});
