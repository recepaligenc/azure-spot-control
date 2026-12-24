import { NotFoundException } from '@nestjs/common';
import { MtCostService, observedUntilMs, existedFromMs } from './mt-cost.service';
import type { OrgContext } from '../org.service';
import type { BilledResultV1, ManagedBoxV1, ProviderSeamFactory } from '../../providers/provider-seam';
import { armIdToLocator } from '../../providers/azure/azure-locator';

const ctx: OrgContext = { userId: 'u', orgId: 'oeng', role: 'org-admin', subtreeIds: ['oeng'] };
// A VALID ARM VM id whose subscription EQUALS the account scope (`SUB`) — so the seam fake parses {rg,name} from it
// with the SAME grammar (`armIdToLocator`) the real Azure adapter uses, instead of trusting a free-form id (codex).
const SUB = 'sub';
const VM = { _id: 'v1', accountId: 'a1', resourceGroup: 'spot-rg', azureId: `/subscriptions/${SUB}/resourceGroups/spot-rg/providers/Microsoft.Compute/virtualMachines/box`, name: 'box', region: 'eastus', size: 'Standard_F4s_v2', priority: 'spot', powerState: 'running', tagsJson: null };
const NONCE = 'n' + 'a'.repeat(24);
const ACCT = { _id: 'a1', orgId: 'oeng', subscriptionId: SUB, spOrgNonce: NONCE };

/**
 * The fake provider seam (Step-2 rewire): `forContext(ctx)` returns the same ctx-bound `power`/`cost` slice the real
 * AzureSeamFactory does, but each method DELEGATES to the test's `compute.getManagedVm` / `costMgmt.monthToDate`
 * spies — so the existing assertions (the live re-gate value, the org-isolated billed call args) pin the SAME
 * underlying Azure calls through the seam path (the call-equivalence characterization). `getManagedBox` maps the
 * `ManagedVm` → `ManagedBoxV1` exactly as the Azure adapter does: `resourceId = vm.azureId` (the LIVE id per
 * BLOCKER #1), `priority = spot|regular`, `tags`. `managedSliceMtd` forwards the nonce to `monthToDate` and maps the
 * api `BilledResult` → `BilledResultV1` (null actual/currency on a non-`ok` read).
 */
function makeSeams(
  compute: { getManagedVm: jest.Mock },
  costMgmt: { monthToDate: jest.Mock },
): ProviderSeamFactory<OrgContext> {
  return {
    forContext: () => ({
      power: {
        async getManagedBox(ref, loc): Promise<ManagedBoxV1 | null> {
          // mirror the REAL Azure adapter (AzurePowerControl.resolve): the canonical ARM `loc.resourceId` is the
          // authority — parse {rg,name} from it with the SAME grammar, refuse a malformed id, and refuse a parallel
          // `loc.name` that contradicts the ARM-derived name. So the fake delegates to `getManagedVm` with the
          // ARM-PARSED coordinates (not a free-form id / a ref-carried rg), making the characterization faithful.
          const parsed = armIdToLocator(loc.resourceId);
          if (!parsed) throw new Error('Box id is not a well-formed Azure VM resource id');
          if (loc.name && loc.name !== parsed.name) throw new Error('Locator name contradicts the canonical ARM id');
          const vm = await compute.getManagedVm(ref, parsed.resourceGroup, parsed.name);
          if (!vm) return null;
          return {
            resourceId: vm.azureId, // the LIVE box's own id (BLOCKER #1) — NOT the echoed loc.resourceId
            powerState: vm.powerState ?? 'unknown',
            priority: vm.priority === 'spot' ? 'spot' : 'regular',
            rootDeviceType: 'managed-disk',
            tags: vm.tags,
          };
        },
        start: jest.fn(),
        stop: jest.fn(),
        casOverrideTag: jest.fn(),
        setScheduleTag: jest.fn(),
        // W4 OBO delegated per-user methods — mt-cost reads only; it never performs a delegated user power op.
        startAsUser: jest.fn(),
        stopAsUser: jest.fn(),
        casOverrideTagAsUser: jest.fn(),
      },
      cost: {
        async managedSliceMtd(ref, orgScope): Promise<BilledResultV1> {
          // the Azure adapter forwards the nonce to the SAME spotOrg-scoped monthToDate; pin the org-isolation args.
          const r = await costMgmt.monthToDate({ subscriptionId: (ref as { accountScopeId: string }).accountScopeId }, orgScope);
          if (r.status === 'ok') return { status: 'ok', actual: r.actual, currency: r.currency };
          return { status: r.status, actual: null, currency: null };
        },
        accountTotalMtd: jest.fn(),
        accountTotalForOrgMtd: jest.fn(),
      },
      identity: { credentialFor: jest.fn(), checkSession: jest.fn() },
      inventory: { listManagedBoxes: jest.fn() },
    }),
  };
}

function make(over: { vms?: unknown[]; rate?: unknown; billed?: unknown; events?: unknown[]; accounts?: unknown[]; snapshots?: unknown[]; disks?: unknown[]; managed?: unknown } = {}) {
  const vms = {
    list: jest.fn().mockResolvedValue('vms' in over ? over.vms : [VM]),
    get: jest.fn().mockResolvedValue(VM),
  };
  const audit = { powerEventsForVm: jest.fn().mockResolvedValue('events' in over ? over.events : []) };
  const accounts = {
    list: jest.fn().mockResolvedValue('accounts' in over ? over.accounts : [ACCT]),
    get: jest.fn().mockResolvedValue(ACCT),
  };
  const rates = {
    getHourlyRate: jest.fn().mockResolvedValue('rate' in over ? over.rate : { rate: 0.5, currency: 'USD' }),
    getDiskMonthly: jest.fn().mockResolvedValue({ rate: 19.71, currency: 'USD' }),
    getPublicIpHourly: jest.fn().mockResolvedValue({ rate: 0.005, currency: 'USD' }),
  };
  const costMgmt = { monthToDate: jest.fn().mockResolvedValue('billed' in over ? over.billed : { status: 'ok', actual: 12.34, currency: 'USD' }) };
  const costRepo = {
    list: jest.fn().mockResolvedValue([]), forMonth: jest.fn().mockResolvedValue([]), record: jest.fn(),
    // The MONTH's settlement is read by history(); empty means 'no document', which the caller reports as unknown.
    settlementsFor: jest.fn().mockResolvedValue({ status: 'read', months: new Map() }), settleMonth: jest.fn(), markMonthUnsettled: jest.fn(),
    listAccountSnapshotsSince: jest.fn().mockResolvedValue('snapshots' in over ? over.snapshots : []), pruneOlderThan: jest.fn(),
  };
  const disk = { listDisks: jest.fn().mockResolvedValue('disks' in over ? over.disks : []) };
  // getManagedVm passes the syncStorage re-gate by default: managed by this org's nonce, matching azureId, spot
  const compute = {
    getPrimaryNicId: jest.fn().mockResolvedValue(null),
    getManagedVm: jest.fn().mockResolvedValue('managed' in over ? over.managed : { tags: { managedBy: 'spot-gatekeeper', spotOrg: NONCE }, azureId: VM.azureId, priority: 'spot', powerState: 'running' }),
  };
  const network = { describe: jest.fn().mockResolvedValue({ network: { publicIp: null } }) };
  // HYBRID: disk/network stay on direct Azure → the module still decrypts a credential-bearing AccountRef for them.
  const creds = { toAccountRef: jest.fn().mockReturnValue({ subscriptionId: 'sub', tenantId: 't', source: 'sp-secret' }) };
  const setStorageMetaSpy = jest.fn();
  (vms as Record<string, unknown>).setStorageMeta = setStorageMetaSpy;
  const seams = makeSeams(compute, costMgmt);
  return { svc: new MtCostService(vms as never, audit as never, accounts as never, creds as never, rates as never, seams as never, costRepo as never, disk as never, compute as never, network as never), vms, audit, accounts, creds, rates, costMgmt, costRepo, disk, compute, network, seams, setStorageMetaSpy };
}

describe('MtCostService — org-scoped cost (Wave 3 port)', () => {
  it('summary aggregates the org VMs\' compute estimate + billed actuals, DISCLOSING the storage exclusion', async () => {
    const { svc, vms, audit } = make();
    const s = await svc.summary(ctx);
    expect(vms.list).toHaveBeenCalledWith(ctx); // org-scoped
    expect(audit.powerEventsForVm).toHaveBeenCalledWith(ctx, VM.azureId, expect.any(Number));
    expect(s.excludesIdleStorage).toBe(true); // compute-only — disk/IP not synced on the MT mirror (disclosed, never $0)
    expect(s.billed).toBe(12.34);
    expect(s.vms[0]).toMatchObject({ vmId: 'v1', diskEstimate: null, ipEstimate: null, storageSynced: false });
  });

  it('summary marks partial + omits an unpriced VM from the total (rate unavailable)', async () => {
    const { svc } = make({ rate: null });
    const s = await svc.summary(ctx);
    expect(s.partial).toBe(true);
    expect(s.vms[0].computeEstimate).toBeNull();
    expect(s.total).toBe(0); // nothing priced to add
  });

  it('billed actuals are queried ORG-ISOLATED — the account spotOrg nonce is passed to Cost Management (codex)', async () => {
    const { svc, costMgmt } = make();
    await svc.summary(ctx);
    expect(costMgmt.monthToDate).toHaveBeenCalledWith({ subscriptionId: 'sub' }, 'n' + 'a'.repeat(24));
  });

  it('billed actuals: a forbidden account → billed null/partial with reason forbidden', async () => {
    const { svc } = make({ billed: { status: 'forbidden' } });
    const s = await svc.summary(ctx);
    expect(s.billed).toBeNull();
    expect(s.billedReason).toBe('forbidden');
  });

  it('the single-VM ESTIMATE carries its own reliability marker — it used to be computed and thrown away', async () => {
    /**
     * THE DEFECT THIS LOCKS OUT (review CMR-05, 2026-08-30). `computeForVm` has always derived `storageIncomplete`,
     * and `estimate()` returns `.view` alone — so the marker was discarded before the caller ever saw it, and a VM
     * whose disks could not be priced honestly reached the API as a confident number. `storageSynced` does not
     * cover this: a VM can be fully synced and still carry a disk set no single tier can price.
     */
    const untrustworthy = {
      ...VM, storageSyncedAt: new Date(), osDiskSku: 'Premium_LRS', osDiskGiB: 30,
      dataDiskSku: 'Premium_LRS', dataDiskGiB: 256, dataDiskMixedSku: true, hasStaticIp: false,
    };
    const { svc, vms } = make();
    vms.get.mockResolvedValueOnce(untrustworthy);
    const view = await svc.estimate(ctx, 'v1');
    expect(view.storageSynced).toBe(true); // synced — which is exactly why that flag could not carry this
    expect(view.storageIncomplete).toBe(true);
  });

  it('a fully readable VM reports the marker FALSE — it must not fire on healthy data', async () => {
    const clean = {
      ...VM, storageSyncedAt: new Date(), osDiskSku: 'Premium_LRS', osDiskGiB: 30,
      dataDiskSku: 'Premium_LRS', dataDiskGiB: 256, dataDiskMixedSku: false,
      dataDiskTierUnknown: false, dataDiskSizeUnknown: false, hasStaticIp: false,
    };
    const { svc, vms } = make();
    vms.get.mockResolvedValueOnce(clean);
    expect((await svc.estimate(ctx, 'v1')).storageIncomplete).toBe(false);
  });

  it('estimate 404s for a VM not in the caller org', async () => {
    const { svc, vms } = make();
    vms.get.mockResolvedValueOnce(null);
    await expect(svc.estimate(ctx, 'v-other')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('forecast returns a schedule-aware projection from the org MTD basis', async () => {
    // The billed basis needs at least seven covered days after the two-day billing lag.
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'queueMicrotask', 'hrtime', 'performance'] });
    jest.setSystemTime(new Date('2026-09-10T12:00:00Z'));
    try {
      const { svc } = make();
      const f = await svc.forecast(ctx);
      expect(f.scheduleAware).toBe(true);
      expect(f.basis).toBe('billed'); // complete billed data covers 7.5 days
      expect(typeof f.projectedTotal).toBe('number');
    } finally { jest.useRealTimers(); }
  });

  it('trend: collapses snapshots to one point/day and PRESERVES null billed (a gap, never $0)', async () => {
    const d = (day: string) => new Date(`2026-06-${day}T08:00:00Z`);
    const { svc } = make({ snapshots: [
      { asOf: d('20'), liveEstimate: 10, billedActual: 8, currency: 'USD' },
      { asOf: new Date('2026-06-20T20:00:00Z'), liveEstimate: 11, billedActual: 9, currency: 'USD' }, // same day → last wins
      { asOf: d('21'), liveEstimate: 12, billedActual: null, currency: 'USD' }, // billed not yet known → null kept
    ] });
    const t = await svc.trend(ctx);
    expect(t.points).toHaveLength(2);
    expect(t.points[0]).toMatchObject({ date: '2026-06-20', estimate: 11, billed: 9 }); // last snapshot of the day
    expect(t.points[1]).toMatchObject({ date: '2026-06-21', estimate: 12, billed: null }); // gap, not $0
  });

  it('history: the FINAL rollup per month (latest snapshot wins) + null billed preserved as a gap, ascending', async () => {
    const snap = (monthKey: string, asOf: string, liveEstimate: number, billedActual: number | null) => ({ monthKey, asOf: new Date(asOf), liveEstimate, billedActual, currency: 'USD' });
    const { svc } = make({ snapshots: [
      snap('2026-04', '2026-04-15T08:00:00Z', 100, 95),
      snap('2026-04', '2026-04-30T20:00:00Z', 120, 118), // later in April → April's FINAL rollup (not the 15th's 100)
      snap('2026-05', '2026-05-31T20:00:00Z', 200, 190),
      snap('2026-06', '2026-06-10T08:00:00Z', 80, null), // current month, billed not yet reported → gap, never $0
    ] });
    const h = await svc.history(ctx, 6);
    expect(h.currency).toBe('USD');
    // `toMatchObject` on each point: the shape gained `completeness`, `incompleteReason` and `estimatePartial`
    // (2026-08-30), and pinning the WHOLE object here would fail on every honesty field added later while proving
    // nothing about the ordering and per-month reduction this test exists for.
    expect(h.points).toHaveLength(3);
    expect(h.points[0]).toMatchObject({ monthKey: '2026-04', estimate: 120, billed: 118 });
    expect(h.points[1]).toMatchObject({ monthKey: '2026-05', estimate: 200, billed: 190 });
    expect(h.points[2]).toMatchObject({ monthKey: '2026-06', estimate: 80, billed: null });
  });

  it('trend: anomaly runs on the per-DAY increment — a normally-growing MTD estimate is NOT a spike (codex)', async () => {
    const snap = (day: string, est: number) => ({ monthKey: '2026-07', asOf: new Date(`2026-07-${day}T08:00:00Z`), liveEstimate: est, billedActual: null, currency: 'USD' });
    // cumulative MTD 10,20,30,40,50 = a steady 10/day — must NOT flag any day (the old code flagged the late days)
    const steady = make({ snapshots: [snap('01', 10), snap('02', 20), snap('03', 30), snap('04', 40), snap('05', 50)] });
    const t1 = await steady.svc.trend(ctx, 14);
    expect(t1.points.some((p) => p.anomaly)).toBe(false);
    expect(t1.anomalyNote).toBeNull();
    // a genuine daily spike (…30,40, then +60 → 100) DOES flag the spike day
    const spike = make({ snapshots: [snap('01', 10), snap('02', 20), snap('03', 30), snap('04', 40), snap('05', 100)] });
    const t2 = await spike.svc.trend(ctx, 14);
    expect(t2.points.find((p) => p.date === '2026-07-05')?.anomaly).toBe(true);
    expect(t2.anomalyNote).toMatch(/spiked/i);
  });

  it('history: a FINALIZED row wins its month over a later non-finalized snapshot + drops the under-report caveat', async () => {
    const row = (monthKey: string, asOf: string, liveEstimate: number, billedActual: number | null, finalized = false) =>
      ({ monthKey, asOf: new Date(asOf), liveEstimate, billedActual, currency: 'USD', finalized });
    const { svc } = make({ snapshots: [
      row('2026-05', '2026-05-31T20:00:00Z', 200, 190), // the mid-month snapshot (under-reports)
      row('2026-05', '2026-06-03T02:00:00Z', 200, 214, true), // the finalizer's true total (written next month)
    ] });
    const h = await svc.history(ctx, 1);
    // toMatchObject: the point shape gained honesty fields (2026-08-30); this test is about WHICH row wins.
    expect(h.points).toHaveLength(1);
    expect(h.points[0]).toMatchObject({ monthKey: '2026-05', estimate: 200, billed: 214 }); // finalized billed wins, not 190
    expect(h.note).toMatch(/finalized Cost Management total/i); // caveat dropped — the month is exact now
    expect(h.note).not.toMatch(/may under-report/i);
  });

  it('history: a MIX of a finalized and an unfinalized closed month keeps the caveat AND notes the finalized exactness', async () => {
    const row = (monthKey: string, asOf: string, billedActual: number | null, finalized = false) =>
      ({ monthKey, asOf: new Date(asOf), liveEstimate: 100, billedActual, currency: 'USD', finalized });
    const { svc } = make({ snapshots: [
      row('2026-04', '2026-05-03T02:00:00Z', 118, true), // finalized
      row('2026-05', '2026-05-31T20:00:00Z', 190), // still unfinalized
    ] });
    const h = await svc.history(ctx, 2);
    expect(h.note).toMatch(/may under-report/i); // an unfinalized closed month remains → caveat stays
    expect(h.note).toMatch(/Finalized months show the exact billed total/i);
  });

  it('history: slices to the most recent N months (a month with no snapshots is simply absent, not a $0 bar)', async () => {
    const snap = (monthKey: string, day: string) => ({ monthKey, asOf: new Date(`${monthKey}-${day}T08:00:00Z`), liveEstimate: 10, billedActual: 5, currency: 'USD' });
    // Feb has NO snapshot → it must be ABSENT (not a fabricated $0); months=2 keeps only the most recent two present.
    const { svc } = make({ snapshots: [snap('2026-01', '15'), snap('2026-03', '15'), snap('2026-04', '15')] });
    const h = await svc.history(ctx, 2);
    expect(h.points.map((p) => p.monthKey)).toEqual(['2026-03', '2026-04']); // no '2026-02' fabricated
    expect(h.note).toMatch(/last-recorded month-to-date/i); // DOMAIN §3: the billed-undercount + retention limits are DISCLOSED
  });

  it('history: clamps a bad ?months= — 0/0.5 → 1 (not the default), NaN → default 6, never an unbounded read (codex)', async () => {
    const snap = (mk: string) => ({ monthKey: mk, asOf: new Date(`${mk}-15T08:00:00Z`), liveEstimate: 10, billedActual: 5, currency: 'USD' });
    const { svc } = make({ snapshots: [snap('2026-05'), snap('2026-06')] });
    expect((await svc.history(ctx, 0)).points.map((p) => p.monthKey)).toEqual(['2026-06']); // 0 → clamped to 1 (most recent month)
    expect((await svc.history(ctx, 0.5)).points.map((p) => p.monthKey)).toEqual(['2026-06']); // 0.5 → floor 0 → clamp 1
    expect((await svc.history(ctx, Number.NaN)).points).toHaveLength(2); // NaN → default 6 → both retained months
  });

  it('dashboard: MtCost = MTD billed + savings + the disk+IP idle floor (storage-synced boxes), honesty note', async () => {
    const synced = { ...VM, storageSyncedAt: new Date(), osDiskSku: 'Premium_LRS', osDiskGiB: 64, dataDiskSku: null, dataDiskGiB: 0, hasStaticIp: true };
    const { svc } = make({ vms: [synced], billed: { status: 'ok', actual: 100, currency: 'USD' } });
    const d = await svc.dashboard(ctx);
    expect(d.mtdBilledUsd).toBe(100); // authoritative billed
    expect(d.idlePerMonthUsd).toBeCloseTo(19.71 + 0.005 * 730, 2); // full-month disk ($19.71) + IP ($0.005×730)
    expect(d.savedUsd).toBeGreaterThanOrEqual(0); // compute not spent while asleep
    expect(d.currency).toBe('USD');
    expect(d.note).toMatch(/disk \+ IP/i); // discloses idle = disk + IP (not free)
    expect(d.note).toMatch(/snapshot storage and network egress are not estimated/i); // DOMAIN honesty: every billable component handled-or-disclosed
  });

  it('summary: a synced EPHEMERAL-OS box with no managed disk + confirmed no IP is NOT excludesIdleStorage (no false partial-floor)', async () => {
    const ephemeral = { ...VM, storageSyncedAt: new Date(), osDiskSku: null, osDiskGiB: null, dataDiskSku: null, dataDiskGiB: null, hasStaticIp: false };
    const { svc } = make({ vms: [ephemeral] });
    const s = await svc.summary(ctx);
    expect(s.vms[0].storageSynced).toBe(true);
    expect(s.vms[0].diskEstimate).toBeNull(); // genuinely no managed disk (ephemeral) — not a gap
    expect(s.vms[0].ipEstimate).toBe(0); // confirmed no IP → $0
    expect(s.excludesIdleStorage).toBe(false); // fully accounted → no false partial-floor disclosure
  });

  it('snapshotOnce: a DIFFERENT-currency billed is NOT recorded under the estimate currency (records null)', async () => {
    const { svc, costRepo } = make({ billed: { status: 'ok', actual: 900, currency: 'EUR' } }); // estimate currency is USD
    await svc.snapshotOnce(ctx);
    expect(costRepo.record).toHaveBeenCalledWith(ctx, expect.objectContaining({ currency: 'USD', billedActual: null }));
  });

  it('dashboard: idle floor EXCLUDES not-yet-synced boxes and the note discloses the partial floor', async () => {
    const { svc } = make({ vms: [VM], billed: { status: 'ok', actual: 50, currency: 'USD' } }); // VM has no osDiskSku
    const d = await svc.dashboard(ctx);
    expect(d.idlePerMonthUsd).toBe(0); // unsynced → not counted (never invented)
    // Wording changed 2026-08-30 (review CMR-07): "partial floor" claimed the figure can only be LOW, and a
    // representative disk tier can overstate as easily as understate. The assertion follows the honest claim.
    expect(d.note).toMatch(/approximate and may be high or low/i);
  });

  it('syncStorage: mirrors OS-disk SKU/size + total data GiB + public-IP presence onto the VM (best-effort)', async () => {
    const { svc, setStorageMetaSpy, compute, network } = make({
      disks: [{ role: 'os', sku: 'Premium_LRS', sizeGiB: 64, ephemeral: false }, { role: 'data', sku: 'StandardSSD_LRS', sizeGiB: 128 }],
    });
    compute.getPrimaryNicId.mockResolvedValue('/sub/x/nics/nic-1');
    network.describe.mockResolvedValue({ network: { publicIp: '1.2.3.4' } });
    await svc.syncStorage(ctx);
    // `dataDiskMixedSku` joined this write on 2026-08-29. The assertion below used to omit it — which is exactly how
    // a field that a consumer READS stayed unwritten without a single test going red.
    expect(setStorageMetaSpy).toHaveBeenCalledWith(ctx, 'v1', { osDiskSku: 'Premium_LRS', osDiskGiB: 64, dataDiskSku: 'StandardSSD_LRS', dataDiskGiB: 128, dataDiskMixedSku: false, dataDiskTierUnknown: false, dataDiskSizeUnknown: false, hasStaticIp: true });
  });

  it('syncStorage: a VM whose data disks span TIERS is written as mixed, so the billed figure can disclose it', async () => {
    /**
     * The regression this locks out, end to end through the sync. `dataDiskSku` prices the whole box from the FIRST
     * data disk's tier; when the tiers differ that under-prices it. `storagePartiality` exists to say so — and it
     * read a field the sync never wrote, so the surface reported a quietly-low number as complete.
     */
    const { svc, setStorageMetaSpy, compute, network } = make({
      disks: [
        { role: 'os', sku: 'StandardSSD_LRS', sizeGiB: 30, ephemeral: false },
        { role: 'data', sku: 'Premium_LRS', sizeGiB: 512 },
        { role: 'data', sku: 'Standard_LRS', sizeGiB: 1024 },
      ],
    });
    compute.getPrimaryNicId.mockResolvedValue('/sub/x/nics/nic-1');
    network.describe.mockResolvedValue({ network: { publicIp: '1.2.3.4' } });
    await svc.syncStorage(ctx);
    expect(setStorageMetaSpy).toHaveBeenCalledWith(ctx, 'v1', expect.objectContaining({
      dataDiskMixedSku: true,
      dataDiskSku: 'Premium_LRS', // representative — and now labelled as representative
      dataDiskGiB: 1536,          // the SIZE is complete; only the per-GiB tier is representative
    }));
  });

  it('syncStorage RE-GATES: a VM whose live spotOrg tag is ANOTHER org is skipped — no foreign disk read, no write (codex)', async () => {
    const { svc, setStorageMetaSpy, disk } = make({ managed: { tags: { managedBy: 'spot-gatekeeper', spotOrg: 'n' + 'b'.repeat(24) }, azureId: VM.azureId, priority: 'spot' } });
    await svc.syncStorage(ctx);
    expect(disk.listDisks).not.toHaveBeenCalled(); // never read a VM that isn't this org's
    expect(setStorageMetaSpy).not.toHaveBeenCalled();
  });

  it('syncStorage RE-GATES: a live on-demand VM whose record says spot is skipped (drift)', async () => {
    const { svc, setStorageMetaSpy } = make({ managed: { tags: { managedBy: 'spot-gatekeeper', spotOrg: 'n' + 'a'.repeat(24) }, azureId: VM.azureId, priority: 'ondemand' } });
    await svc.syncStorage(ctx);
    expect(setStorageMetaSpy).not.toHaveBeenCalled();
  });

  /**
   * D10 = `ISLET` (2026-09-09). docs/DOMAIN.md already said a non-spot VM MAY be observed for cost, and the clause
   * removed here refused exactly that. CONSEQUENCE THE OWNER SHOULD EXPECT: an on-demand box now contributes its
   * disk and public IP, so the cost picture moves upward — because it is becoming complete, not because prices rose.
   */
  it('ISLET — an on-demand VM whose record AGREES is synced, so its disk and IP stop being silently omitted', async () => {
    const { svc, setStorageMetaSpy } = make({
      vms: [{ ...VM, priority: 'on-demand' }],
      managed: { tags: { managedBy: 'spot-gatekeeper', spotOrg: 'n' + 'a'.repeat(24) }, azureId: VM.azureId, priority: 'regular' },
    });
    await svc.syncStorage(ctx);
    expect(setStorageMetaSpy).toHaveBeenCalled();
  });

  // Step-2 SEAM characterization: the NAME-REUSE / IDOR guard still fires THROUGH the seam path. A delete+recreate at
  // the same RG+name carries a VALID org tag + spot priority but a DIFFERENT live id; the seam returns the LIVE box's
  // own id (`getManagedBox().resourceId`, the live `vm.azureId` per BLOCKER #1), so `managed.resourceId !== vm.azureId`
  // is TRUE → the VM is skipped. This proves the guard is NOT defeated by an echoed request id through the seam.
  it('syncStorage RE-GATES THROUGH THE SEAM: a name-reused VM (same RG+name, DIFFERENT live id, valid org tag, spot) is skipped — no foreign disk read, no write', async () => {
    const { svc, setStorageMetaSpy, disk, compute, network } = make({
      // valid org nonce + spot, but the LIVE box read back has a DIFFERENT canonical ARM id than the mirror's
      // vm.azureId (a delete+recreate at the SAME rg+name yields a new VM with a different resource id).
      managed: { tags: { managedBy: 'spot-gatekeeper', spotOrg: NONCE }, azureId: `/subscriptions/${SUB}/resourceGroups/spot-rg/providers/Microsoft.Compute/virtualMachines/box-RECREATED`, priority: 'spot', powerState: 'running' },
      disks: [{ role: 'os', sku: 'Premium_LRS', sizeGiB: 64, ephemeral: false }],
    });
    compute.getPrimaryNicId.mockResolvedValue('/sub/x/nics/nic-1');
    network.describe.mockResolvedValue({ network: { publicIp: '1.2.3.4' } });
    await svc.syncStorage(ctx);
    expect(disk.listDisks).not.toHaveBeenCalled(); // the name-reuse guard fired BEFORE any live disk read
    expect(setStorageMetaSpy).not.toHaveBeenCalled(); // and no cost metadata persisted for the wrong live VM
  });

  it('summary: a STORAGE-SYNCED VM includes disk + IP estimate and is NOT excludesIdleStorage', async () => {
    const synced = { ...VM, storageSyncedAt: new Date(), osDiskSku: 'Premium_LRS', osDiskGiB: 64, dataDiskSku: null, dataDiskGiB: 0, hasStaticIp: true };
    const { svc } = make({ vms: [synced] });
    const s = await svc.summary(ctx);
    expect(s.vms[0].storageSynced).toBe(true);
    expect(s.vms[0].diskEstimate).not.toBeNull(); // disk priced (prorated MTD)
    expect(s.vms[0].ipEstimate).not.toBeNull(); // public IP priced
    expect(s.excludesIdleStorage).toBe(false); // fully accounted → no undercount disclosure needed
  });

  it('snapshotOnce: records an org-rollup snapshot (null billed when unknown) + prunes old rows', async () => {
    const { svc, costRepo } = make({ billed: { status: 'forbidden' } }); // billed unavailable → null in the snapshot
    await svc.snapshotOnce(ctx);
    expect(costRepo.record).toHaveBeenCalledWith(ctx, expect.objectContaining({ scope: 'account', azureId: null, billedActual: null }));
    expect(costRepo.pruneOlderThan).toHaveBeenCalledWith(ctx, expect.any(Date));
  });
});

describe('a stored snapshot keeps its partiality — a disclosed estimate must stay disclosed (review 2026-08-30)', () => {
  /**
   * `snapshotOnce` recorded `summary.total` and dropped `excludesIdleStorage`, so trend and history later showed
   * the number as a plain value. The honesty marker was computed and then LOST AT A BOUNDARY — the same defect
   * this whole line of work exists to end, one storage layer further out.
   */
  it('records liveEstimatePartial TRUE when the estimate could not price every component', async () => {
    const unpriceable = {
      ...VM, storageSyncedAt: new Date(), osDiskSku: 'Premium_LRS', osDiskGiB: 30,
      dataDiskSku: 'Premium_LRS', dataDiskGiB: 256, dataDiskMixedSku: true, hasStaticIp: false,
    };
    const { svc, costRepo } = make({ vms: [unpriceable], billed: { status: 'ok', actual: 50, currency: 'USD' } });
    await svc.snapshotOnce(ctx);
    expect(costRepo.record).toHaveBeenCalledWith(ctx, expect.objectContaining({ liveEstimatePartial: true }));
  });

  it('records it FALSE for a fully priceable fleet — the marker must not fire on healthy data', async () => {
    const clean = {
      ...VM, storageSyncedAt: new Date(), osDiskSku: 'Premium_LRS', osDiskGiB: 30,
      dataDiskSku: 'Premium_LRS', dataDiskGiB: 256, dataDiskMixedSku: false,
      dataDiskTierUnknown: false, dataDiskSizeUnknown: false, hasStaticIp: false,
    };
    const { svc, costRepo } = make({ vms: [clean], billed: { status: 'ok', actual: 50, currency: 'USD' } });
    await svc.snapshotOnce(ctx);
    expect(costRepo.record).toHaveBeenCalledWith(ctx, expect.objectContaining({ liveEstimatePartial: false }));
  });
});

describe('the headline number says WHICH number it is (review 2026-08-30)', () => {
  /**
   * `mtdBilledUsd` silently changes meaning — Azure's authoritative billed figure, or our own estimate when billed
   * is unavailable or in another currency — and the UI labelled it "MTD billed" either way. So a partial estimate
   * could be presented to an operator as the bill. The old note only fired on a CURRENCY mismatch; an unavailable
   * billed figure was substituted with no disclosure at all.
   */
  it('billed UNAVAILABLE: flags the fallback and says so in the note', async () => {
    const { svc } = make({ billed: { status: 'unavailable' } });
    const d = await svc.dashboard(ctx);
    expect(d.mtdBilledIsEstimate).toBe(true);
    expect(d.note).toMatch(/billed is not available yet — showing our estimate/i);
  });

  it('billed in ANOTHER currency: also a fallback, with its own reason', async () => {
    const { svc } = make({ billed: { status: 'ok', actual: 50, currency: 'EUR' } });
    const d = await svc.dashboard(ctx);
    expect(d.mtdBilledIsEstimate).toBe(true);
    expect(d.note).toMatch(/different currency/i);
  });

  it('billed available and comparable: NOT a fallback, and no substitution note', async () => {
    const { svc } = make({ billed: { status: 'ok', actual: 50, currency: 'USD' } });
    const d = await svc.dashboard(ctx);
    expect(d.mtdBilledIsEstimate).toBe(false);
    expect(d.note).not.toMatch(/showing our estimate/i);
  });
});

describe('the partiality marker survives every READ path (review 2026-08-30)', () => {
  /**
   * The snapshot recorded it and toCostView, trend() and history() each dropped it, so a disclosed estimate became
   * an undisclosed one the moment anyone looked. Writing a marker nobody reads is the same defect as never writing
   * it — this was the fifth appearance of that pattern in one line of work, which is why all three are pinned here.
   */
  const partialRow = { _id: 'c1', azureId: null, scope: 'account', monthKey: '2026-08', liveEstimate: 100,
    liveEstimatePartial: true, billedActual: null, currency: 'USD', asOf: new Date('2026-08-30T00:00:00Z') };

  it('listSnapshots carries it', async () => {
    const { svc, costRepo } = make();
    costRepo.list.mockResolvedValueOnce([partialRow]);
    expect((await svc.listSnapshots(ctx))[0].liveEstimatePartial).toBe(true);
  });

  it('trend carries it onto the day point', async () => {
    const { svc, costRepo } = make();
    costRepo.listAccountSnapshotsSince.mockResolvedValueOnce([partialRow]);
    expect((await svc.trend(ctx)).points[0].estimatePartial).toBe(true);
  });

  it('history carries it onto the month point', async () => {
    const { svc, costRepo } = make();
    // history() reads the ACCOUNT-snapshot window, not list() — the same source trend() uses.
    costRepo.listAccountSnapshotsSince.mockResolvedValueOnce([partialRow]);
    expect((await svc.history(ctx)).points[0].estimatePartial).toBe(true);
  });
});

describe('a PARTIAL billed sum is not the authoritative bill (review 2026-08-30)', () => {
  /**
   * `billedActuals` already returned `billedPartial` when some accounts could not be read, and the dashboard
   * checked only non-null plus currency. So one readable account beside one unavailable one was summed and shown
   * as "MTD billed" — the marker existed and the consumer ignored it, which is the same pattern as the storage
   * markers, on the other side of the number.
   */
  it('one account readable and one not: the headline is an ESTIMATE, and says so', async () => {
    const { svc, costMgmt } = make({ accounts: [ACCT, { ...ACCT, _id: 'a2', spOrgNonce: 'n2' }] });
    // One account answers, the other cannot be read → a PARTIAL sum, which is not the bill.
    costMgmt.monthToDate
      .mockResolvedValueOnce({ status: 'ok', actual: 50, currency: 'USD' })
      .mockResolvedValueOnce({ status: 'unavailable', actual: null, currency: null });
    const d = await svc.dashboard(ctx);
    expect(d.mtdBilledIsEstimate).toBe(true);
  });

  it('every account readable: the headline IS the bill', async () => {
    const { svc } = make({ accounts: [ACCT], billed: { status: 'ok', actual: 50, currency: 'USD' } });
    expect((await svc.dashboard(ctx)).mtdBilledIsEstimate).toBe(false);
  });
});

describe('every reason a figure is partial reaches the record and the copy (review CMR-H1/H2, 2026-08-30)', () => {
  /**
   * TWO partiality signals existed and only one was ever listened to. `summary.partial` is raised for a missing
   * compute rate or a cross-currency VM; the snapshot recorded only `excludesIdleStorage`, so a fully
   * storage-synced fleet whose compute rate could not be fetched was stored — and rendered — as COMPLETE.
   */
  it('an unpriceable COMPUTE rate makes the stored snapshot partial, even with storage fully synced', async () => {
    const synced = { ...VM, storageSyncedAt: new Date(), osDiskSku: 'Premium_LRS', osDiskGiB: 30,
      dataDiskSku: 'Premium_LRS', dataDiskGiB: 128, dataDiskMixedSku: false,
      dataDiskTierUnknown: false, dataDiskSizeUnknown: false, hasStaticIp: false };
    const { svc, costRepo } = make({ vms: [synced], rate: null }); // no compute rate → summary.partial
    await svc.snapshotOnce(ctx);
    expect(costRepo.record).toHaveBeenCalledWith(ctx, expect.objectContaining({ liveEstimatePartial: true }));
  });

  it('and the dashboard copy says so even when STORAGE is fine — the compute reason used to be silent', async () => {
    // The storage-synced VM is the point: with `excludesIdleStorage` false, the old copy had nothing to trigger on
    // and reported a clean note over a fleet whose compute rate could not be priced.
    const synced = { ...VM, storageSyncedAt: new Date(), osDiskSku: 'Premium_LRS', osDiskGiB: 30,
      dataDiskSku: 'Premium_LRS', dataDiskGiB: 128, dataDiskMixedSku: false,
      dataDiskTierUnknown: false, dataDiskSizeUnknown: false, hasStaticIp: false };
    const { svc } = make({ vms: [synced], rate: null });
    const d = await svc.dashboard(ctx);
    expect(d.note).toMatch(/approximate and may be high or low/i);
  });

  it('history reports the finalizer VERDICT per month — final, in-progress, or incomplete with its reason', async () => {
    /**
     * The finalizer stamps `incompleteReason` when a CLOSED month cannot be settled, and this mapper dropped both
     * that and the derived `completeness`, so an unsettled closed month was indistinguishable from a settled one.
     */
    const snap = (monthKey: string, over: Record<string, unknown> = {}) =>
      ({ monthKey, asOf: new Date(`${monthKey}-15T08:00:00Z`), liveEstimate: 100, billedActual: 90, currency: 'USD', ...over });
    const thisMonth = new Date().toISOString().slice(0, 7);
    const { svc } = make({ snapshots: [
      snap('2026-01', { finalized: true, settlement: 'settled' }),
      snap('2026-02', { finalized: true, settlement: 'unsettled', incompleteReason: 'membership-witness-mismatch' }),
      snap('2026-03', { finalized: true }), // written before the verdict existed — no evidence either way
      snap(thisMonth),
    ] });
    const h = await svc.history(ctx, 24);
    const by = Object.fromEntries(h.points.map((p) => [p.monthKey, p]));
    expect(by['2026-01']).toMatchObject({ completeness: 'final' });
    expect(by['2026-02']).toMatchObject({ completeness: 'incomplete', incompleteReason: 'membership-witness-mismatch' });
    /**
     * The legacy row is the case that decides whether this field is honest. `final` would claim a clean settlement
     * we have no evidence for; `incomplete` would raise a false alarm about a month that may be perfectly fine.
     * It is neither — and the derivation this replaced would have said `final`.
     */
    expect(by['2026-03']).toMatchObject({ completeness: 'unknown' });
    expect(by[thisMonth]).toMatchObject({ completeness: 'in-progress' }); // month-to-date is not a defect
  });

  it('a FORBIDDEN billed read names the missing ROLE — not a generic "not available yet"', async () => {
    // forbidden, unauthorized and unavailable need completely different actions from an operator: grant a role,
    // fix a credential, or wait. Collapsing them told the operator nothing they could act on.
    const { svc } = make({ billed: { status: 'forbidden' } });
    expect((await svc.dashboard(ctx)).note).toMatch(/Cost Management Reader/i);
  });

  it('an UNAUTHORIZED billed read names the credential instead', async () => {
    const { svc } = make({ billed: { status: 'unauthorized' } });
    expect((await svc.dashboard(ctx)).note).toMatch(/credential could not read billing/i);
  });
});

describe('the billed side keeps its partiality too (review CMR-H3/H4, 2026-08-30)', () => {
  /** Both are the same defect as the estimate's, one field along: a partial billed sum stored and used as an actual. */
  const twoAccounts = { accounts: [ACCT, { ...ACCT, _id: 'a2', spOrgNonce: 'n2' }] };
  const oneFails = (costMgmt: { monthToDate: jest.Mock }) => costMgmt.monthToDate
    .mockResolvedValueOnce({ status: 'ok', actual: 50, currency: 'USD' })
    .mockResolvedValueOnce({ status: 'unavailable', actual: null, currency: null });

  it('the SNAPSHOT records that the billed sum was partial', async () => {
    const { svc, costRepo, costMgmt } = make(twoAccounts);
    oneFails(costMgmt);
    await svc.snapshotOnce(ctx);
    expect(costRepo.record).toHaveBeenCalledWith(ctx, expect.objectContaining({ billedActualPartial: true }));
  });

  it('the FORECAST refuses a partial sum as its basis and says why', async () => {
    const { svc, costMgmt } = make(twoAccounts);
    oneFails(costMgmt);
    const f = await svc.forecast(ctx);
    expect(f.assumptions.join(' ')).toMatch(/billed could not be read for every account/i);
    expect(f.assumptions.join(' ')).toMatch(/from MTD estimate/i); // not "from MTD billed"
  });

  it('a COMPLETE billed sum is still used as the basis — the guard must not reject healthy data', async () => {
    // Pinned mid-month: from 2026-09-22 billed is only a basis once it covers a whole day, so on the 1st-3rd this test
    // would have failed for the right reason. A test must not depend on the date it happens to run on.
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'queueMicrotask', 'hrtime', 'performance'] });
    jest.setSystemTime(new Date('2026-09-10T12:00:00Z'));
    try {
      const { svc } = make({ billed: { status: 'ok', actual: 50, currency: 'USD' } });
      expect((await svc.forecast(ctx)).assumptions.join(' ')).toMatch(/from MTD billed/i);
    } finally { jest.useRealTimers(); }
  });

  /**
   * Same-model falsification S4/S7 (2026-09-22). The true rate here is $10/day in a 30-day month: $300 at month end.
   * Counting today as a whole day, and spreading ~2-day-lagged billed data over every day so far, both under-projected.
   */
  /**
   * Domain adversarial pass DA1 (2026-09-22), end to end through forecast(): spend so far is rate × ACTUAL running
   * hours, so the schedule is already in it; compute ahead is counted from the box's own schedule. One box at $1/h on
   * 08:00–20:00 Mon–Fri UTC ran its ten September weekdays (120h) by the 15th; twelve weekdays remain (144h): $264.
   */
  it('the forecast counts the schedule ONCE: $264 for the month, not the $169 the duty-cycle discount gave', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'queueMicrotask', 'hrtime', 'performance'] });
    jest.setSystemTime(new Date('2026-09-15T00:00:00Z'));
    const saved = process.env.SCHEDULE_TZ;
    process.env.SCHEDULE_TZ = 'UTC';
    try {
      const weekdays = [1, 2, 3, 4, 7, 8, 9, 10, 11, 14];
      const events = weekdays.flatMap((d) => {
        const day = String(d).padStart(2, '0');
        return [{ action: 'start', createdAt: new Date(`2026-09-${day}T08:00:00Z`) }, { action: 'stop', createdAt: new Date(`2026-09-${day}T20:00:00Z`) }];
      });
      const box = { ...VM, powerState: 'deallocated', tagsJson: { scheduleEnabled: 'true', openUk: '08:00', closeUk: '20:00', days: '1,2,3,4,5', scheduleTz: 'UTC' } };
      // Power control ON for the account — the worker WILL follow the schedule, so it is counted by intent.
      const { svc } = make({ vms: [box], events, accounts: [{ ...ACCT, capabilityIntent: { power: true } }], rate: { rate: 1, currency: 'USD' }, billed: { status: 'unavailable', actual: null, currency: null } });
      const f = await svc.forecast(ctx);
      expect(f.basis).toBe('estimate');
      expect(f.spentSoFar).toBe(120);
      expect(f.projectedTotal).toBe(264);
      expect(f.naiveProjection).toBeCloseTo(257.14, 2);
    } finally {
      jest.useRealTimers();
      if (saved === undefined) delete process.env.SCHEDULE_TZ; else process.env.SCHEDULE_TZ = saved;
    }
  });

  /** Falsification F2: the worker does not power a box whose account's power control is off — its schedule is a
   *  promise nobody keeps, so the box continues at its own pace; and the disclosure says the error can go either way. */
  it('a box on an account whose power control is OFF is projected at its own pace, not by its schedule', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'queueMicrotask', 'hrtime', 'performance'] });
    jest.setSystemTime(new Date('2026-09-15T00:00:00Z'));
    try {
      // Started in the portal on the 1st and left running: 336h so far at $1/h; its tags claim a weekday window.
      const box = { ...VM, powerState: 'running', tagsJson: { scheduleEnabled: 'true', openUk: '08:00', closeUk: '20:00', days: '1,2,3,4,5', scheduleTz: 'UTC' } };
      const events = [{ action: 'start', createdAt: new Date('2026-09-01T00:00:00Z') }];
      const { svc } = make({ vms: [box], events, accounts: [{ ...ACCT, capabilityIntent: { power: false } }], rate: { rate: 1, currency: 'USD' }, billed: { status: 'unavailable', actual: null, currency: null } });
      const f = await svc.forecast(ctx);
      expect(f.spentSoFar).toBe(336);
      expect(f.projectedTotal).toBe(720); // 24/7 all month — by the schedule it would have said 480
      expect(f.assumptions.join(' ')).toMatch(/1 box whose power this product does not control .* own pace/);
      expect(f.assumptions.join(' ')).toMatch(/off EITHER way/);
    } finally { jest.useRealTimers(); }
  });

  /** Falsification F7: billed in another currency is not "spent so far" beside a USD estimate — the dashboard's rule. */
  it('billed in a different currency is NOT the basis', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'queueMicrotask', 'hrtime', 'performance'] });
    jest.setSystemTime(new Date('2026-09-20T00:00:00Z'));
    try {
      const { svc } = make({ billed: { status: 'ok', actual: 900, currency: 'EUR' } });
      const f = await svc.forecast(ctx);
      expect(f.basis).toBe('estimate');
      expect(f.currency).toBe('USD');
      expect(f.spentSoFar).not.toBe(900);
    } finally { jest.useRealTimers(); }
  });

  /** Falsification F1: billed includes what the estimate never measures (snapshots, egress). That money continues at its
   *  pace; it must NOT become a multiplier on future running hours. */
  it('on the billed basis, unmeasured spend neither inflates the compute ahead (F1) nor disappears', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'queueMicrotask', 'hrtime', 'performance'] });
    jest.setSystemTime(new Date('2026-09-15T00:00:00Z'));
    try {
      const box = { ...VM, powerState: 'deallocated', tagsJson: { scheduleEnabled: 'true', openUk: '08:00', closeUk: '20:00', days: '1,2,3,4,5', scheduleTz: 'UTC' } };
      // It ran one hour on the 2nd ($1 of compute); the bill is $260 over the 12 days it covers — nearly all of it money
      // the estimate never measures (snapshots, egress).
      const events = [{ action: 'start', createdAt: new Date('2026-09-02T08:00:00Z') }, { action: 'stop', createdAt: new Date('2026-09-02T09:00:00Z') }];
      const { svc } = make({ vms: [box], events, accounts: [{ ...ACCT, capabilityIntent: { power: true } }], rate: { rate: 1, currency: 'USD' }, billed: { status: 'ok', actual: 260, currency: 'USD' } });
      const f = await svc.forecast(ctx);
      expect(f.basis).toBe('billed');
      // compute in the window ≈ $1 × 12/14; the rest ($259.14) continues for 18 more days; 156 scheduled hours from the
      // 13th (13 weekdays × 12h) at $1. The old billed÷estimate scale multiplied those 156 hours by ~180.
      expect(f.projectedTotal).toBeCloseTo(260 + ((260 - 12 / 14) / 12) * 18 + 156, 1);
    } finally { jest.useRealTimers(); }
  });

  it('a box the worker would never power (quarantined, or of unreadable priority) adds no compute ahead', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'queueMicrotask', 'hrtime', 'performance'] });
    jest.setSystemTime(new Date('2026-09-15T00:00:00Z'));
    try {
      const tags = { scheduleEnabled: 'true', openUk: '08:00', closeUk: '20:00', days: '1,2,3,4,5', scheduleTz: 'UTC' };
      const unmanaged = [{ ...VM, powerState: 'deallocated', tagsJson: tags, quarantinedAt: new Date() }, { ...VM, _id: 'v2', powerState: 'deallocated', tagsJson: tags, priority: 'mystery' }];
      const { svc } = make({ vms: unmanaged, events: [], rate: { rate: 1, currency: 'USD' }, billed: { status: 'unavailable', actual: null, currency: null } });
      const f = await svc.forecast(ctx);
      expect(f.projectedTotal).toBe(f.spentSoFar); // nothing will be started by the worker
    } finally { jest.useRealTimers(); }
  });

  it('billed that covers under a week is not the basis (it lags unevenly — early-month pace would run up to ~2× high)', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'queueMicrotask', 'hrtime', 'performance'] });
    jest.setSystemTime(new Date('2026-09-06T12:00:00Z')); // billed covers 3.5 days
    try {
      const { svc } = make({ billed: { status: 'ok', actual: 35, currency: 'USD' } });
      const f = await svc.forecast(ctx);
      expect(f.basis).toBe('estimate');
      expect(f.assumptions.join(' ')).toMatch(/billed data covers fewer than 7 days/);
    } finally { jest.useRealTimers(); }
  });

  describe('the projection divides by the days each basis ACTUALLY covers', () => {
    afterEach(() => jest.useRealTimers());
    const at = (iso: string) => { jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'queueMicrotask', 'hrtime', 'performance'] }); jest.setSystemTime(new Date(iso)); };

    it('billed on the 10th at noon covers 7.5 days (lag ~2), not 10: $75 billed → $300, not $225', async () => {
      at('2026-09-10T12:00:00Z');
      const { svc } = make({ billed: { status: 'ok', actual: 75, currency: 'USD' } });
      const f = await svc.forecast(ctx);
      expect(f.basis).toBe('billed');
      expect(f.naiveProjection).toBeCloseTo(300, 0);
      expect(f.assumptions.join(' ')).toMatch(/lags ~2 days — so over the 7\.5 of 30 days/);
    });

    it('billed that does not cover a whole day yet (the 3rd, 00:00) is NOT the basis — the estimate is, and it says why', async () => {
      at('2026-09-03T00:00:00Z');
      const { svc } = make({ billed: { status: 'ok', actual: 10, currency: 'USD' } });
      const f = await svc.forecast(ctx);
      expect(f.basis).toBe('estimate');
      expect(f.assumptions.join(' ')).toMatch(/billed data covers fewer than 7 days/);
    });

    it('the month has its UTC length whatever the server zone (September is 30 days)', async () => {
      at('2026-09-30T23:00:00Z');
      const { svc } = make({ billed: { status: 'ok', actual: 50, currency: 'USD' } });
      expect((await svc.forecast(ctx)).assumptions.join(' ')).toMatch(/of 30 days/);
    });
  });

  /**
   * DOMAIN §3: the estimate is compute + disk + public IP. Network egress and snapshots are NOT in it, and any
   * total built on those fields must say so. The forecast IS such a total when it falls back to the estimate,
   * and it said nothing until 2026-09-19 — invisible because no screen had ever rendered a forecast.
   */
  it('an ESTIMATE-based projection names what it never measured', async () => {
    const { svc, costMgmt } = make(twoAccounts);
    oneFails(costMgmt);
    const said = (await svc.forecast(ctx)).assumptions.join(' ');
    expect(said).toMatch(/network egress and snapshots are NOT measured/i);
    expect(said).toMatch(/compute \+ disk \+ public IP/i);
  });

  it('a BILLED projection does NOT carry that disclosure — the billed figure really is all-in', async () => {
    // Cost Management bills the whole subscription, egress included, so repeating the estimate's omission there
    // would be a false warning — and a warning that is wrong half the time is one people learn to ignore.
    // Pin a usable billed basis; early-month forecasts correctly fall back to the estimate.
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'queueMicrotask', 'hrtime', 'performance'] });
    jest.setSystemTime(new Date('2026-09-10T12:00:00Z'));
    try {
      const { svc } = make({ billed: { status: 'ok', actual: 50, currency: 'USD' } });
      const f = await svc.forecast(ctx);
      expect(f.basis).toBe('billed');
      expect(f.assumptions.join(' ')).not.toMatch(/network egress/i);
    } finally { jest.useRealTimers(); }
  });
});

describe('the billed partiality travels the same chain as the estimate\'s (review 2026-08-30)', () => {
  /** Persisted and then dropped by CostView, trend and history — the estimate's defect, one field along. */
  const row = { _id: 'c1', azureId: null, scope: 'account', monthKey: '2026-08', liveEstimate: 100,
    billedActual: 90, billedActualPartial: true, currency: 'USD', asOf: new Date('2026-08-30T00:00:00Z') };

  it('listSnapshots carries it', async () => {
    const { svc, costRepo } = make();
    costRepo.list.mockResolvedValueOnce([row]);
    expect((await svc.listSnapshots(ctx))[0].billedActualPartial).toBe(true);
  });

  it('trend carries it', async () => {
    const { svc, costRepo } = make();
    costRepo.listAccountSnapshotsSince.mockResolvedValueOnce([row]);
    expect((await svc.trend(ctx)).points[0].billedPartial).toBe(true);
  });

  it('history carries it', async () => {
    const { svc, costRepo } = make();
    costRepo.listAccountSnapshotsSince.mockResolvedValueOnce([row]);
    expect((await svc.history(ctx)).points[0].billedPartial).toBe(true);
  });
});

describe('a mixed billed failure says BOTH what happened and what to do (review 2026-08-30)', () => {
  /**
   * With several accounts failing for different reasons the scalar `billedReason` cannot describe them all, so the
   * generic partial statement is right — but the partial branch won outright and threw away the dominant reason,
   * which was the only actionable half. Both now appear, with the reason QUALIFIED to exactly the strength the
   * data supports: "at least one".
   */
  it('a partial sum where one account is FORBIDDEN names the role, qualified', async () => {
    const { svc, costMgmt } = make({ accounts: [ACCT, { ...ACCT, _id: 'a2', spOrgNonce: 'n2' }] });
    costMgmt.monthToDate
      .mockResolvedValueOnce({ status: 'ok', actual: 50, currency: 'USD' })
      .mockResolvedValueOnce({ status: 'forbidden', actual: null, currency: null });
    const note = (await svc.dashboard(ctx)).note;
    expect(note).toMatch(/could not be read for every account/i);      // what happened
    expect(note).toMatch(/at least one account needs the "Cost Management Reader" role/i); // what to do
  });

  it('a partial sum with no actionable reason says only what happened', async () => {
    const { svc, costMgmt } = make({ accounts: [ACCT, { ...ACCT, _id: 'a2', spOrgNonce: 'n2' }] });
    costMgmt.monthToDate
      .mockResolvedValueOnce({ status: 'ok', actual: 50, currency: 'USD' })
      .mockResolvedValueOnce({ status: 'unavailable', actual: null, currency: null });
    const note = (await svc.dashboard(ctx)).note;
    expect(note).toMatch(/could not be read for every account/i);
    expect(note).not.toMatch(/at least one/i); // nothing to act on — do not invent an action
  });
});

describe('the MONTH settlement outranks the row it is written beside (2026-08-30)', () => {
  /**
   * The per-row verdict was correct per row and still lost the month, because marking a failure needed a READ then
   * a WRITE and a stamp could land between them. The month document removes that window — so history must read IT,
   * and the row only survives as a fallback for months settled before the document existed.
   */
  const closedRow = { _id: 'c', azureId: null, scope: 'account', monthKey: '2026-01', liveEstimate: 100,
    billedActual: 90, currency: 'USD', asOf: new Date('2026-01-31T00:00:00Z'), finalized: true };

  it('the month document WINS over a contradicting row', async () => {
    const { svc, costRepo } = make();
    // The row says settled; the month says it was not. The month is the authority.
    costRepo.listAccountSnapshotsSince.mockResolvedValueOnce([{ ...closedRow, settlement: 'settled' }]);
    costRepo.settlementsFor.mockResolvedValueOnce({ status: 'read', months: new Map([['2026-01', { state: 'unsettled', reason: 'currency-mismatch' }]]) });
    const p = (await svc.history(ctx, 24)).points[0];
    expect(p).toMatchObject({ completeness: 'incomplete', incompleteReason: 'currency-mismatch' });
  });

  it('with NO month document a legacy row still carries its verdict — not reported as unknown', async () => {
    const { svc, costRepo } = make();
    costRepo.listAccountSnapshotsSince.mockResolvedValueOnce([{ ...closedRow, settlement: 'settled' }]);
    costRepo.settlementsFor.mockResolvedValueOnce({ status: 'read', months: new Map() });
    expect((await svc.history(ctx, 24)).points[0]).toMatchObject({ completeness: 'final' });
  });

  it('neither document nor row is UNKNOWN — never `final` on no evidence', async () => {
    const { svc, costRepo } = make();
    costRepo.listAccountSnapshotsSince.mockResolvedValueOnce([closedRow]);
    costRepo.settlementsFor.mockResolvedValueOnce({ status: 'read', months: new Map() });
    expect((await svc.history(ctx, 24)).points[0]).toMatchObject({ completeness: 'unknown' });
  });
});

describe('an UNREADABLE settlement store is unknown — never a stale row verdict (review 2026-08-30)', () => {
  /**
   * `settlementsFor` used to answer an empty map for BOTH "no document" and "could not look", so the caller fell
   * back to the ROW in a case where the honest answer is that we do not know — and the row is precisely the value
   * the document exists to override. Two different states must not collapse into one answer.
   */
  const closedRow = { _id: 'c', azureId: null, scope: 'account', monthKey: '2026-01', liveEstimate: 100,
    billedActual: 90, currency: 'USD', asOf: new Date('2026-01-31T00:00:00Z'), finalized: true, settlement: 'settled' };

  it('reports unknown rather than trusting the row it cannot check against', async () => {
    const { svc, costRepo } = make();
    costRepo.listAccountSnapshotsSince.mockResolvedValueOnce([closedRow]);
    costRepo.settlementsFor.mockResolvedValueOnce({ status: 'unavailable' });
    expect((await svc.history(ctx, 24)).points[0]).toMatchObject({ completeness: 'unknown' });
  });

  it('a CONFIRMED absence still permits the legacy row — the distinction is the whole point', async () => {
    const { svc, costRepo } = make();
    costRepo.listAccountSnapshotsSince.mockResolvedValueOnce([closedRow]);
    costRepo.settlementsFor.mockResolvedValueOnce({ status: 'read', months: new Map() });
    expect((await svc.history(ctx, 24)).points[0]).toMatchObject({ completeness: 'final' });
  });
});

describe('an unreadable settlement withholds the REASON too, not just the verdict (review 2026-08-30)', () => {
  /**
   * The reason fell back to the row even when the canonical read had failed, so a month could be reported
   * `unknown` while carrying a stale reason from the very row the document exists to override — a contradiction
   * inside one point. The reason obeys the same rule as the verdict.
   */
  it('reports unknown with NO reason when the canonical store could not be read', async () => {
    const { svc, costRepo } = make();
    costRepo.listAccountSnapshotsSince.mockResolvedValueOnce([{
      _id: 'c', azureId: null, scope: 'account', monthKey: '2026-01', liveEstimate: 100, billedActual: 90,
      currency: 'USD', asOf: new Date('2026-01-31T00:00:00Z'), finalized: true,
      settlement: 'unsettled', incompleteReason: 'currency-mismatch',
    }]);
    costRepo.settlementsFor.mockResolvedValueOnce({ status: 'unavailable' });
    const p = (await svc.history(ctx, 24)).points[0];
    expect(p.completeness).toBe('unknown');
    expect(p.incompleteReason).toBeUndefined();
  });
});

describe('the verdict, the reason and the timestamp come from ONE decision (review 2026-08-30)', () => {
  /**
   * They are three faces of one answer, and assembling them from different places is how they contradicted each
   * other: a canonical `settled` document reported `final` while the reason still fell back to the row's stale
   * failure, and a canonical reason could be paired with another attempt's timestamp from the row.
   */
  const row = (over: Record<string, unknown> = {}) => ({
    _id: 'c', azureId: null, scope: 'account', monthKey: '2026-01', liveEstimate: 100, billedActual: 90,
    currency: 'USD', asOf: new Date('2026-01-31T00:00:00Z'), finalized: true,
    settlement: 'unsettled', incompleteReason: 'currency-mismatch', incompleteAt: new Date('2026-02-01T00:00:00Z'),
    ...over,
  });

  it('a canonical SETTLED month carries NO reason — even though the row still has one', async () => {
    const { svc, costRepo } = make();
    costRepo.listAccountSnapshotsSince.mockResolvedValueOnce([row()]);
    costRepo.settlementsFor.mockResolvedValueOnce({ status: 'read', months: new Map([['2026-01', { state: 'settled' }]]) });
    const p = (await svc.history(ctx, 24)).points[0];
    expect(p.completeness).toBe('final');
    expect(p.incompleteReason).toBeUndefined(); // "final, because currency-mismatch" is a contradiction
    expect(p.incompleteAt).toBeUndefined();
  });

  it('a canonical UNSETTLED month uses the canonical TIMESTAMP, not the row\'s', async () => {
    const canonicalAt = new Date('2026-03-09T00:00:00Z');
    const { svc, costRepo } = make();
    costRepo.listAccountSnapshotsSince.mockResolvedValueOnce([row()]);
    costRepo.settlementsFor.mockResolvedValueOnce({
      status: 'read', months: new Map([['2026-01', { state: 'unsettled', reason: 'forbidden', at: canonicalAt }]]),
    });
    const p = (await svc.history(ctx, 24)).points[0];
    expect(p.incompleteReason).toBe('forbidden');
    expect(p.incompleteAt).toBe(canonicalAt.toISOString()); // not the row's 2026-02-01
  });

  it('a legacy SETTLED row also carries no reason', async () => {
    const { svc, costRepo } = make();
    costRepo.listAccountSnapshotsSince.mockResolvedValueOnce([row({ settlement: 'settled' })]);
    costRepo.settlementsFor.mockResolvedValueOnce({ status: 'read', months: new Map() });
    const p = (await svc.history(ctx, 24)).points[0];
    expect(p.completeness).toBe('final');
    expect(p.incompleteReason).toBeUndefined();
  });
});

describe('LIVE-F3 review (2026-10-23): a disk that cannot be priced never vanishes into a complete-looking figure', () => {
  const synced = {
    ...VM, storageSyncedAt: new Date(), osDiskSku: 'Premium_LRS', osDiskGiB: 32,
    dataDiskSku: 'PremiumV2_LRS', dataDiskGiB: 128, dataDiskMixedSku: false,
    dataDiskTierUnknown: false, dataDiskSizeUnknown: false, hasStaticIp: false,
  };

  it('a priced OS disk beside an UNPRICED data disk → the estimate is marked incomplete, not complete', async () => {
    const { svc, vms, rates } = make();
    vms.get.mockResolvedValueOnce(synced);
    rates.getDiskMonthly.mockImplementation(async (sku: string) => (sku === 'Premium_LRS' ? { rate: 5.2795, currency: 'USD' } : null));
    const view = await svc.estimate(ctx, 'v1');
    expect(view.diskEstimate).not.toBeNull(); // the OS disk did price…
    expect(view.storageIncomplete).toBe(true); // …but the figure is not the whole disk cost, and says so
  });

  it('the summary and the dashboard note carry the same partiality', async () => {
    const { svc, rates } = make({ vms: [synced] });
    rates.getDiskMonthly.mockImplementation(async (sku: string) => (sku === 'Premium_LRS' ? { rate: 5.2795, currency: 'USD' } : null));
    expect((await svc.summary(ctx)).excludesIdleStorage).toBe(true);
    expect((await svc.dashboard(ctx)).note).toMatch(/approximate/i);
  });

  it('a disk priced in ANOTHER currency is not in the figure either → incomplete', async () => {
    const { svc, vms, rates } = make();
    vms.get.mockResolvedValueOnce({ ...synced, dataDiskSku: 'Premium_LRS' });
    rates.getDiskMonthly
      .mockResolvedValueOnce({ rate: 5.2795, currency: 'USD' })
      .mockResolvedValueOnce({ rate: 9.9, currency: 'EUR' });
    expect((await svc.estimate(ctx, 'v1')).storageIncomplete).toBe(true);
  });

  it.each([
    ['a SKU and no size', { osDiskSku: 'Premium_LRS', osDiskGiB: null }],
    ['a size and no SKU', { osDiskSku: null, osDiskGiB: 32 }],
    ['a zero size', { osDiskSku: 'Premium_LRS', osDiskGiB: 0 }],
  ])('an OS disk with %s beside a priced data disk → incomplete (R2-01)', async (_label, os) => {
    const { svc, vms } = make();
    vms.get.mockResolvedValueOnce({ ...synced, dataDiskSku: 'Premium_LRS', ...os });
    const view = await svc.estimate(ctx, 'v1');
    expect(view.diskEstimate).not.toBeNull(); // the data disk priced…
    expect(view.storageIncomplete).toBe(true); // …and the OS disk that could not is not hidden behind it
  });

  it('a record the shared rule calls "no disk" is not a gap here either: whitespace SKU + size 0, no data disk, no IP (R3-02)', async () => {
    const { svc, vms } = make();
    vms.get.mockResolvedValueOnce({ ...synced, osDiskSku: '   ', osDiskGiB: 0, dataDiskSku: null, dataDiskGiB: 0 });
    expect((await svc.estimate(ctx, 'v1')).storageIncomplete).toBe(false);
  });

  it('an ephemeral OS (no SKU AND no size) beside a priced data disk is NOT a gap', async () => {
    const { svc, vms } = make();
    vms.get.mockResolvedValueOnce({ ...synced, dataDiskSku: 'Premium_LRS', osDiskSku: null, osDiskGiB: null });
    expect((await svc.estimate(ctx, 'v1')).storageIncomplete).toBe(false);
  });

  it('every disk priced → the marker stays FALSE (it must not fire on healthy data)', async () => {
    const { svc, vms } = make();
    vms.get.mockResolvedValueOnce({ ...synced, dataDiskSku: 'Premium_LRS' });
    expect((await svc.estimate(ctx, 'v1')).storageIncomplete).toBe(false);
  });

  it('the dashboard note says what "disk" covers and what it leaves out', async () => {
    const { svc } = make({ vms: [{ ...synced, dataDiskSku: 'Premium_LRS' }] });
    const note = (await svc.dashboard(ctx)).note;
    expect(note).toMatch(/several data disks on one box are priced as one disk of their combined size/i);
    expect(note).toMatch(/Standard SSD\/HDD transaction charges/i);
    expect(note).toMatch(/performance tier set higher than the size/i);
  });
});

describe('LIVE-F3 round 4 (R4-01): the dashboard idle floor records its OWN gaps — never a silent $0', () => {
  const box = {
    ...VM, storageSyncedAt: new Date(), osDiskSku: 'Premium_LRS', osDiskGiB: 32, dataDiskSku: null, dataDiskGiB: null,
    dataDiskMixedSku: false, dataDiskTierUnknown: false, dataDiskSizeUnknown: false, hasStaticIp: false,
  };

  it('a disk price that fails in the floor\'s own lookup → the note says approximate (the summary\'s lookup had priced it)', async () => {
    const { svc, rates } = make({ vms: [box] });
    rates.getDiskMonthly
      .mockResolvedValueOnce({ rate: 5.2795, currency: 'USD' }) // summary → computeForVm
      .mockResolvedValueOnce(null); // dashboard's own floor
    const d = await svc.dashboard(ctx);
    expect(d.idlePerMonthUsd).toBe(0);
    expect(d.note).toMatch(/approximate/i);
  });

  // There is ONE read since 2026-11-14 (summaryWithRows), so a record can no longer change between two reads; the
  // floor still records its own gap for a disk it cannot price.
  it('a disk whose size is unknown → approximate, not a complete $0', async () => {
    const { svc } = make({ vms: [{ ...box, osDiskGiB: null }] });
    const d = await svc.dashboard(ctx);
    expect(d.idlePerMonthUsd).toBe(0);
    expect(d.note).toMatch(/approximate/i);
  });

  it('an IP that bills but cannot be priced in the floor → approximate', async () => {
    const { svc, rates } = make({ vms: [{ ...box, hasStaticIp: true }] });
    rates.getPublicIpHourly.mockResolvedValueOnce({ rate: 0.005, currency: 'USD' }).mockResolvedValueOnce(null);
    expect((await svc.dashboard(ctx)).note).toMatch(/approximate/i);
  });

  it('everything priced in both reads → the note does NOT say approximate (no false alarm)', async () => {
    const { svc } = make({ vms: [box] });
    const d = await svc.dashboard(ctx);
    expect(d.idlePerMonthUsd).toBeCloseTo(19.71, 2); // the make() default disk price
    expect(d.note).not.toMatch(/approximate/i);
  });
});

/**
 * A box that LEFT management (quarantined — most often deleted in Azure) keeps its last mirrored powerState, which
 * is usually 'running'. Observed 2026-11-14: three test boxes deleted on Nov 3–6 still read 'running' and the panel
 * showed $16.25 "spent so far" plus a month-end projection, while Cost Management billed ~0 for them. The estimate
 * may only count what was OBSERVED: the window ends at the last time the worker saw the box, and nothing is
 * projected forward for it.
 */
/**
 * A box created mid-month was charged compute, disk and IP from the 1st (disk-ay-basi-hatasi, 2026-11-14: a test box
 * that lived minutes on Nov 5 showed ~$0.85 of disk). The window now starts at the cloud's creation time.
 */
describe('MtCostService — a box is costed only from when the cloud created it', () => {
  const NOW = new Date('2026-11-14T12:00:00Z');
  const CREATED = new Date('2026-11-11T12:00:00Z'); // 72 h before NOW
  const fake = () => jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'queueMicrotask', 'hrtime', 'performance'] });
  const synced = { ...VM, cloudCreatedAt: CREATED, storageSyncedAt: new Date(), osDiskSku: 'Premium_LRS', osDiskGiB: 64, dataDiskSku: null, dataDiskGiB: 0, hasStaticIp: true };

  it('compute, disk and IP all start at creation, not at the month start', async () => {
    fake(); jest.setSystemTime(NOW);
    try {
      const s = await make({ vms: [synced] }).svc.summary(ctx);
      expect(s.vms[0].runningHours).toBe(72); // not 324
      expect(s.vms[0].computeEstimate).toBe(36);
      expect(s.vms[0].ipEstimate).toBe(0.36); // 72 h × $0.005
      expect(s.vms[0].diskEstimate).toBeCloseTo(19.71 * (72 / 720), 2);
    } finally { jest.useRealTimers(); }
  });

  it('a creation time before this month, or none, keeps the month start (never under-counts)', async () => {
    fake(); jest.setSystemTime(NOW);
    try {
      const before = await make({ vms: [{ ...synced, cloudCreatedAt: new Date('2026-10-01T00:00:00Z') }] }).svc.summary(ctx);
      expect(before.vms[0].runningHours).toBe(324);
      const none = await make({ vms: [{ ...synced, cloudCreatedAt: null }] }).svc.summary(ctx);
      expect(none.vms[0].runningHours).toBe(324);
      const bad = await make({ vms: [{ ...synced, cloudCreatedAt: 'nonsense' }] }).svc.summary(ctx);
      expect(bad.vms[0].runningHours).toBe(324);
    } finally { jest.useRealTimers(); }
  });

  it('savings count only hours the box existed', async () => {
    fake(); jest.setSystemTime(NOW);
    try {
      const d = await make({ vms: [{ ...synced, powerState: 'deallocated' }], billed: { status: 'forbidden' } }).svc.dashboard(ctx);
      expect(d.savedUsd).toBe(36); // 72 existed hours × $0.5, not 324 h
    } finally { jest.useRealTimers(); }
  });

  it('a box that left management is costed from creation to last seen', async () => {
    fake(); jest.setSystemTime(NOW);
    try {
      const gone = { ...VM, cloudCreatedAt: new Date('2026-11-05T12:00:00Z'), lastSeenAt: new Date('2026-11-06T12:00:00Z'), quarantinedAt: new Date('2026-11-06T12:01:00Z') };
      const s = await make({ vms: [gone] }).svc.summary(ctx);
      expect(s.vms[0].runningHours).toBe(24);
    } finally { jest.useRealTimers(); }
  });

  it('own-pace forecast: pace is compute over the hours the box EXISTED (codex 2026-11-14)', async () => {
    fake(); jest.setSystemTime(NOW);
    try {
      // a failing account → the worker does not power it → the box is projected at its own pace: $36 over 72 h = $0.5/h for the 396 h left
      const { svc } = make({ vms: [{ ...VM, cloudCreatedAt: CREATED }], billed: { status: 'forbidden' }, accounts: [{ ...ACCT, lastError: 'failing' }] });
      const f = await svc.forecast(ctx);
      expect(f.assumptions.join(' ')).toMatch(/projected at (its|their) own pace/);
      expect(f.projectedTotal).toBeCloseTo(36 + 0.5 * 396, 0); // was 36 + 44 (dividing by 324 h)
    } finally { jest.useRealTimers(); }
  });

  it('power history from before this instance was created is ignored (a re-created box at the same name)', async () => {
    fake(); jest.setSystemTime(NOW);
    try {
      const events = [{ action: 'deallocate', createdAt: new Date('2026-11-05T00:00:00Z') }]; // the OLD instance stopping
      const s = await make({ vms: [{ ...VM, cloudCreatedAt: CREATED }], events }).svc.summary(ctx);
      expect(s.vms[0].runningHours).toBe(72); // was 0: the old stop made the new running box read as stopped
    } finally { jest.useRealTimers(); }
  });

  it('a start stamped a few ms BEFORE timeCreated still belongs to this instance (clock skew, codex round 2 F4)', async () => {
    fake(); jest.setSystemTime(NOW);
    try {
      const events = [
        { action: 'start', createdAt: new Date(CREATED.getTime() - 5) },
        { action: 'deallocate', createdAt: new Date(CREATED.getTime() + 24 * 3_600_000) },
      ];
      const s = await make({ vms: [{ ...VM, powerState: 'deallocated', cloudCreatedAt: CREATED }], events }).svc.summary(ctx);
      expect(s.vms[0].runningHours).toBe(24); // was 0: the start was dropped, the stop kept
    } finally { jest.useRealTimers(); }
  });

  it('forecast: a new box\'s disk + IP continue at ITS pace, not spread over the whole month so far (codex round 2 F5)', async () => {
    fake(); jest.setSystemTime(NOW);
    try {
      const stopped = { ...synced, powerState: 'deallocated' };
      const f = await make({ vms: [stopped], billed: { status: 'forbidden' } }).svc.forecast(ctx);
      const perHour = 19.71 / 720 + 0.005;
      expect(f.spentSoFar).toBeCloseTo(perHour * 72, 1);
      expect(f.projectedTotal).toBeCloseTo(perHour * (72 + 396), 1); // was ~5.18: MTD paced over 324 h
    } finally { jest.useRealTimers(); }
  });

  it('an OLD instance stop one minute before the re-create is still ignored (codex round 3)', async () => {
    fake(); jest.setSystemTime(NOW);
    try {
      const events = [{ action: 'deallocate', createdAt: new Date(CREATED.getTime() - 60_000) }];
      const s = await make({ vms: [{ ...VM, cloudCreatedAt: CREATED }], events }).svc.summary(ctx);
      expect(s.vms[0].runningHours).toBe(72);
    } finally { jest.useRealTimers(); }
  });

  it('billed basis: a new box\'s storage is split at the cut-off from ITS creation, and continues from the later of the two (codex round 3)', async () => {
    fake(); jest.setSystemTime(NOW);
    try {
      // billed covers to Nov 12 noon (2-day lag); the box (created Nov 11 noon) has 72 h of storage, 24 h of it before the cut-off
      const stopped = { ...synced, powerState: 'deallocated' };
      const perHour = 19.71 / 720 + 0.005;
      const billedAmount = Math.round(perHour * 24 * 100) / 100;
      const f = await make({ vms: [stopped], billed: { status: 'ok', actual: billedAmount, currency: 'USD' } }).svc.forecast(ctx);
      expect(f.basis).toBe('billed');
      expect(f.projectedTotal).toBeCloseTo(billedAmount + perHour * (396 + 48), 1); // billed + its storage from the cut-off on
      expect(f.assumptions.join(' ')).toMatch(/disk and public IP continue at each box's own pace since it was created/);
    } finally { jest.useRealTimers(); }
  });

  it('billed basis: a box created AFTER the cut-off adds no pre-creation compute (codex round 4)', async () => {
    fake(); jest.setSystemTime(NOW);
    try {
      const late = { ...VM, cloudCreatedAt: new Date('2026-11-13T12:00:00Z') }; // cut-off is Nov 12 noon
      const f = await make({ vms: [late], billed: { status: 'ok', actual: 0, currency: 'USD' }, accounts: [{ ...ACCT, lastError: 'failing' }] }).svc.forecast(ctx);
      expect(f.basis).toBe('billed');
      expect(f.projectedTotal).toBeCloseTo(0.5 * 420, 0); // its 24 h so far + 396 h ahead; was 222 (counted from the cut-off)
    } finally { jest.useRealTimers(); }
  });

  it('forecast and dashboard read the mirror ONCE, so a replacement between reads cannot pair old spend with a new window (codex rounds 5-6)', async () => {
    fake(); jest.setSystemTime(NOW);
    try {
      const old = { ...VM, cloudCreatedAt: new Date('2026-11-01T00:00:00Z') };
      const replacement = { ...VM, cloudCreatedAt: new Date(NOW.getTime() - 60_000) }; // re-created a minute ago, same row id
      const { svc, vms } = make({ vms: [old], billed: { status: 'forbidden' }, accounts: [{ ...ACCT, lastError: 'failing' }] });
      vms.list.mockResolvedValueOnce([old]).mockResolvedValue([replacement]);
      const f = await svc.forecast(ctx);
      expect(vms.list).toHaveBeenCalledTimes(1);
      expect(f.projectedTotal).toBeLessThan(1000); // was ~$3.8M: $162 divided by one minute of life
      vms.list.mockClear();
      await svc.dashboard(ctx);
      expect(vms.list).toHaveBeenCalledTimes(1);
    } finally { jest.useRealTimers(); }
  });

  it('a box seconds old still projects its month: the forecast uses unrounded spend (codex round 7)', async () => {
    fake(); jest.setSystemTime(NOW);
    try {
      const young = { ...VM, cloudCreatedAt: new Date(NOW.getTime() - 10_000) }; // $0.0014 so far, rounds to $0.00
      const f = await make({ vms: [young], billed: { status: 'forbidden' }, accounts: [{ ...ACCT, lastError: 'failing' }] }).svc.forecast(ctx);
      expect(f.projectedTotal).toBeCloseTo(0.5 * 396, 0); // was 0: extrapolated from a rounded $0
    } finally { jest.useRealTimers(); }
  });

  it('forecast uses the instant the summary was costed at, not a later one (codex round 8)', async () => {
    fake(); jest.setSystemTime(NOW);
    try {
      const young = { ...VM, cloudCreatedAt: new Date(NOW.getTime() - 10_000) };
      const { svc, costMgmt } = make({ vms: [young], accounts: [{ ...ACCT, lastError: 'failing' }] });
      costMgmt.monthToDate.mockImplementation(async () => { jest.setSystemTime(NOW.getTime() + 10_000); return { status: 'forbidden' }; }); // a slow billing read
      const f = await svc.forecast(ctx);
      expect(f.projectedTotal).toBeCloseTo(0.5 * 396, 0); // was ~99: ten seconds of latency in the denominator
    } finally { jest.useRealTimers(); }
  });

  it('billed basis: a gone box last seen AFTER the cut-off adds its observed post-cut spend once (codex round 9)', async () => {
    fake(); jest.setSystemTime(NOW);
    try {
      // created Nov 11 noon, last seen Nov 13 noon, running at $0.5/h; billed $12 covers to Nov 12 noon
      const gone = { ...VM, cloudCreatedAt: CREATED, lastSeenAt: new Date('2026-11-13T12:00:00Z'), quarantinedAt: new Date('2026-11-13T12:01:00Z') };
      const f = await make({ vms: [gone], billed: { status: 'ok', actual: 12, currency: 'USD' } }).svc.forecast(ctx);
      expect(f.basis).toBe('billed');
      expect(f.projectedTotal).toBeCloseTo(24, 1); // was 12: the Nov 12-13 day was dropped
      expect(f.naiveProjection).toBeCloseTo(24, 1);
    } finally { jest.useRealTimers(); }
  });

  it('existedFromMs clamps into [month start, until]', () => {
    const start = Date.UTC(2026, 10, 1); const until = NOW.getTime();
    expect(existedFromMs({ cloudCreatedAt: CREATED }, start, until)).toBe(CREATED.getTime());
    expect(existedFromMs({ cloudCreatedAt: '2026-12-01T00:00:00Z' }, start, until)).toBe(until); // after "until": empty window
    expect(existedFromMs({}, start, until)).toBe(start);
  });
});

describe('MtCostService — a box that left management is costed only up to when it was last seen', () => {
  const NOW = new Date('2026-11-14T12:00:00Z');
  const SEEN = new Date('2026-11-03T12:00:00Z'); // 2.5 days into the month
  const gone = { ...VM, powerState: 'running', lastSeenAt: SEEN, quarantinedAt: new Date('2026-11-03T12:01:00Z') };
  const fake = () => jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'queueMicrotask', 'hrtime', 'performance'] });

  it('stops the running window at lastSeenAt instead of extending it to now', async () => {
    fake(); jest.setSystemTime(NOW);
    try {
      const { svc } = make({ vms: [gone] });
      const s = await svc.summary(ctx);
      expect(s.vms[0].runningHours).toBe(60); // Nov 1 00:00 → Nov 3 12:00, not → Nov 14 12:00 (324 h)
      expect(s.vms[0].computeEstimate).toBe(30); // 60 h × $0.5
    } finally { jest.useRealTimers(); }
  });

  it('prorates disk + IP only to lastSeenAt as well', async () => {
    fake(); jest.setSystemTime(NOW);
    try {
      const synced = { ...gone, storageSyncedAt: new Date(), osDiskSku: 'Premium_LRS', osDiskGiB: 64, dataDiskSku: null, dataDiskGiB: 0, hasStaticIp: true };
      const { svc } = make({ vms: [synced] });
      const s = await svc.summary(ctx);
      expect(s.vms[0].ipEstimate).toBe(0.3); // 60 h × $0.005, not 324 h
      expect(s.vms[0].diskEstimate).toBeCloseTo(19.71 * (60 / 720), 2);
    } finally { jest.useRealTimers(); }
  });

  it('a box last seen before this month costs nothing this month', async () => {
    fake(); jest.setSystemTime(NOW);
    try {
      const old = { ...gone, lastSeenAt: new Date('2026-10-20T00:00:00Z'), quarantinedAt: new Date('2026-10-20T00:01:00Z') };
      const { svc } = make({ vms: [old] });
      const s = await svc.summary(ctx);
      expect(s.vms[0].runningHours).toBe(0);
      expect(s.vms[0].computeEstimate).toBe(0);
    } finally { jest.useRealTimers(); }
  });

  it('projects nothing forward for it — a box that left management adds no month-end compute', async () => {
    fake(); jest.setSystemTime(NOW);
    try {
      const { svc } = make({ vms: [gone], billed: { status: 'forbidden' } });
      const f = await svc.forecast(ctx);
      expect(f.spentSoFar).toBe(30);
      expect(f.assumptions.join(' ')).not.toMatch(/projected at (its|their) own pace/);
    } finally { jest.useRealTimers(); }
  });

  it('dashboard: a box that left management adds nothing to savings or to the idle floor', async () => {
    fake(); jest.setSystemTime(NOW);
    try {
      const synced = { ...gone, storageSyncedAt: new Date(), osDiskSku: 'Premium_LRS', osDiskGiB: 64, dataDiskSku: null, dataDiskGiB: 0, hasStaticIp: true };
      const { svc } = make({ vms: [synced], billed: { status: 'forbidden' } });
      const d = await svc.dashboard(ctx);
      expect(d.savedUsd).toBe(0); // its 264 unseen hours are not "slept" hours
      expect(d.idlePerMonthUsd).toBe(0); // its disk + IP are not an ongoing floor
    } finally { jest.useRealTimers(); }
  });

  it('forecast: a gone box\'s disk + IP is not extrapolated to month end (codex F1)', async () => {
    fake(); jest.setSystemTime(NOW);
    try {
      const synced = { ...gone, storageSyncedAt: new Date(), osDiskSku: 'Premium_LRS', osDiskGiB: 64, dataDiskSku: null, dataDiskGiB: 0, hasStaticIp: true };
      const { svc } = make({ vms: [synced], billed: { status: 'forbidden' } });
      const f = await svc.forecast(ctx);
      expect(f.spentSoFar).toBeCloseTo(31.94, 2);
      expect(f.projectedTotal).toBeCloseTo(f.spentSoFar, 2); // it stopped accruing; nothing continues (was 34.31)
      expect(f.naiveProjection).toBeCloseTo(f.spentSoFar, 2); // the pace figure shown beside it too (codex round 3)
    } finally { jest.useRealTimers(); }
  });

  it('dashboard: a stopped gone box\'s unseen hours are not savings', async () => {
    fake(); jest.setSystemTime(NOW);
    try {
      const { svc } = make({ vms: [{ ...gone, powerState: 'deallocated' }], billed: { status: 'forbidden' } });
      const d = await svc.dashboard(ctx);
      expect(d.savedUsd).toBe(0); // without the exclusion: $0.5 × 60 observed idle hours or more
    } finally { jest.useRealTimers(); }
  });

  it('discloses the exclusion in the forecast assumptions and the dashboard note (codex F2)', async () => {
    fake(); jest.setSystemTime(NOW);
    try {
      const { svc } = make({ vms: [gone], billed: { status: 'forbidden' } });
      const words = /1 box left management .* our estimate counts it only until last seen; anything it may still bill in Azure is not in this figure/;
      expect((await svc.forecast(ctx)).assumptions.join(' ')).toMatch(words);
      expect((await svc.dashboard(ctx)).note).toMatch(words);
    } finally { jest.useRealTimers(); }
  });

  it('forecast on the BILLED basis: a gone box last seen before the cut-off projects nothing forward (codex round 2)', async () => {
    fake(); jest.setSystemTime(NOW);
    try {
      const synced = { ...gone, storageSyncedAt: new Date(), osDiskSku: 'Premium_LRS', osDiskGiB: 64, dataDiskSku: null, dataDiskGiB: 0, hasStaticIp: true };
      const { svc } = make({ vms: [synced], billed: { status: 'ok', actual: 31.94, currency: 'USD' } });
      const f = await svc.forecast(ctx);
      expect(f.basis).toBe('billed');
      expect(f.projectedTotal).toBeCloseTo(31.94, 1); // was 39.55: historical spend extrapolated as a pace
      expect(f.assumptions.join(' ')).toMatch(/billed charges cannot be split per box, so any they still incur stay in the billed total/);
    } finally { jest.useRealTimers(); }
  });

  it('every figure carries the exclusion: the VM view, the summary and the stored snapshot (codex round 2)', async () => {
    fake(); jest.setSystemTime(NOW);
    try {
      const { svc, costRepo } = make({ vms: [gone], billed: { status: 'forbidden' } });
      const s = await svc.summary(ctx);
      expect(s.vms[0].leftManagementAt).toBe(SEEN.toISOString());
      expect(s.leftManagementCount).toBe(1);
      await svc.snapshotOnce(ctx);
      expect(costRepo.record).toHaveBeenCalledWith(ctx, expect.objectContaining({ liveEstimatePartial: true }));
      const managed = await make({ vms: [VM], billed: { status: 'forbidden' } }).svc.summary(ctx);
      expect(managed.vms[0].leftManagementAt).toBeUndefined();
      expect(managed.leftManagementCount).toBe(0);
    } finally { jest.useRealTimers(); }
  });

  it('observedUntilMs: string stamps, a missing lastSeenAt and an unreadable one fall back to quarantinedAt', () => {
    const start = Date.UTC(2026, 10, 1); const now = NOW.getTime(); const q = '2026-11-03T12:00:00Z';
    expect(observedUntilMs({ quarantinedAt: q, lastSeenAt: '2026-11-02T00:00:00Z' }, now, start)).toBe(Date.UTC(2026, 10, 2));
    expect(observedUntilMs({ quarantinedAt: q }, now, start)).toBe(Date.parse(q));
    expect(observedUntilMs({ quarantinedAt: q, lastSeenAt: 'not-a-date' }, now, start)).toBe(Date.parse(q));
    expect(observedUntilMs({ quarantinedAt: null, lastSeenAt: '2026-11-02T00:00:00Z' }, now, start)).toBe(now); // managed: to now
  });

  it('a managed box still running is unchanged — the window runs to now (control)', async () => {
    fake(); jest.setSystemTime(NOW);
    try {
      const { svc } = make({ vms: [{ ...VM, lastSeenAt: SEEN }] });
      const s = await svc.summary(ctx);
      expect(s.vms[0].runningHours).toBe(324);
    } finally { jest.useRealTimers(); }
  });
});
