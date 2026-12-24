import { ObservabilityService, ObservabilityError, storagePerAccount } from './observability.service';
import type { VmDoc } from '../repos/vms.repo';
import type { OrgContext } from '../org.service';

// Behavior-named tests (§2 TDD) for the ORCHESTRATION + the §5 negative-security surface that lives in the
// service: org-scoping (O1), export-audit-before-egress fail-closed (O13), SLO-target validation (O11), injection
// clamps (O8), and cost-$0 honesty pass-through (O4). Cloud reads are MOCKED; every read is org-scoped via ctx.

const ctx = (over: Partial<OrgContext> = {}): OrgContext => ({ userId: 'u1', orgId: 'oeng', role: 'org-admin', subtreeIds: ['oeng'], ...over });

function make(over: Record<string, unknown> = {}) {
  const calls: Record<string, unknown[]> = { audit: [], exportAudit: [], slo: [] };
  const audit = {
    countByActionSince: jest.fn().mockResolvedValue((over.auditCounts as Record<string, number>) ?? {}),
    listByActionsSince: jest.fn().mockResolvedValue((over.auditRows as unknown[]) ?? []),
    listSince: jest.fn().mockResolvedValue((over.auditRows as unknown[]) ?? []),
    append: jest.fn().mockImplementation((c, e) => { calls.audit.push({ orgId: c.orgId, ...e }); return Promise.resolve({}); }),
  };
  const vms = { list: jest.fn().mockResolvedValue((over.mirror as unknown[]) ?? []) };
  const budget = { list: jest.fn().mockResolvedValue((over.budgets as unknown[]) ?? []) };
  const finance = { accountFinancials: jest.fn().mockResolvedValue((over.finance as unknown) ?? { accounts: [], sharedSubscriptionNote: 'note' }) };
  const sloTargets = {
    setTarget: jest.fn().mockImplementation((c, kind, target, unit) => { calls.slo.push({ orgId: c.orgId, kind, target }); return Promise.resolve({ target, enabled: true, unit, updatedAt: new Date() }); }),
    effectiveTargets: jest.fn().mockResolvedValue((over.targets as unknown) ?? {
      'reconcile-liveness': { v: 1, kind: 'reconcile-liveness', target: 1, enabled: true, unit: 'bool', updatedAt: '' },
      'wake-success': { v: 1, kind: 'wake-success', target: 95, enabled: true, unit: 'pct', updatedAt: '' },
      'wake-latency': { v: 1, kind: 'wake-latency', target: 90, enabled: true, unit: 'seconds', updatedAt: '' },
      'eviction-rate': { v: 1, kind: 'eviction-rate', target: 0.5, enabled: true, unit: 'per-running-vm-day', updatedAt: '' },
    }),
  };
  const exportAudit = {
    record: over.exportAuditThrows
      ? jest.fn().mockRejectedValue(new Error('mongo down'))
      : jest.fn().mockImplementation((c, e) => { calls.exportAudit.push({ orgId: c.orgId, ...e }); return Promise.resolve({}); }),
  };
  const liveness = { getOrgStatus: jest.fn().mockReturnValue({ stalled: false, ok: true, consecutiveFailures: 0, lastRunAt: 'x', anchored: true }) };
  const wakeTiming = { wakeFactsSince: jest.fn().mockResolvedValue((over.wakeFacts as unknown[]) ?? []) };
  const liveDrift = { readCloud: jest.fn().mockRejectedValue(new Error('GATE-D')) };
  const liveQuota = { readQuota: jest.fn().mockRejectedValue(new Error('GATE-D')) };
  const svc = new ObservabilityService(
    audit as never, vms as never, budget as never, finance as never, sloTargets as never, exportAudit as never,
    liveness as never, wakeTiming as never, liveDrift as never, liveQuota as never,
  );
  return { svc, audit, vms, budget, finance, sloTargets, exportAudit, liveness, wakeTiming, liveDrift, liveQuota, calls };
}

describe('ObservabilityService — orchestration over the org\'s own data (O1 org-scoping)', () => {
  it('every read passes the caller ctx (org-scoped) — metrics reads only this org\'s collections', async () => {
    const { svc, audit, vms, wakeTiming } = make();
    const c = ctx();
    await svc.metrics(c, '7');
    expect(audit.countByActionSince).toHaveBeenCalledWith(c, expect.any(Date));
    expect(vms.list).toHaveBeenCalledWith(c);
    expect(wakeTiming.wakeFactsSince).toHaveBeenCalledWith(c, expect.any(Number));
  });

  it('clamps the window days (?days=abc → default; ?days=1e9 → 90) — no injection, no crash (O8)', async () => {
    const { svc } = make();
    expect((await svc.metrics(ctx(), 'abc')).windowDays).toBe(7);
    expect((await svc.metrics(ctx(), '1000000000')).windowDays).toBe(90);
    expect((await svc.metrics(ctx(), '-5')).windowDays).toBe(1);
  });

  it('mints a per-request correlation id on every response (§3.7)', async () => {
    const { svc } = make();
    const m = await svc.metrics(ctx(), '7');
    expect(m.correlationId).toMatch(/^obs-/);
    const s = await svc.slo(ctx(), '7');
    expect(s.correlationId).toMatch(/^obs-/);
  });

  it('the SLO report uses the per-org reconcile-liveness seam (this org only)', async () => {
    const { svc, liveness } = make();
    await svc.slo(ctx({ orgId: 'oeng' }), '7');
    expect(liveness.getOrgStatus).toHaveBeenCalledWith('oeng');
  });
});

describe('ObservabilityService.setSloTarget — O11 RBAC-adjacent validation', () => {
  it('rejects an out-of-range target (no write, no audit-of-success)', async () => {
    const { svc, sloTargets, audit } = make();
    await expect(svc.setSloTarget(ctx(), 'wake-success', 150)).rejects.toBeInstanceOf(ObservabilityError);
    expect(sloTargets.setTarget).not.toHaveBeenCalled();
    expect(audit.append).not.toHaveBeenCalled();
  });

  it('writes a valid target + audits the config change (org-scoped)', async () => {
    const { svc, sloTargets, calls } = make();
    await svc.setSloTarget(ctx({ orgId: 'oeng' }), 'wake-latency', 60);
    expect(sloTargets.setTarget).toHaveBeenCalled();
    expect((calls.slo[0] as { orgId: string }).orgId).toBe('oeng');
    expect((calls.audit[0] as { action: string; orgId: string }).action).toBe('slo-target-changed');
    expect((calls.audit[0] as { orgId: string }).orgId).toBe('oeng');
  });
});

describe('ObservabilityService.exportData — O13 audit-before-egress, fail-closed', () => {
  const okFinance = { accounts: [{ accountId: 'a1', subscriptionId: 's1', total: { status: 'ok', actual: 10, currency: 'USD' }, managed: { status: 'ok', actual: 3, currency: 'USD' }, secretExpired: false }], sharedSubscriptionNote: 'note' };
  // The cost reader serves MONTH-TO-DATE figures only, so a `cost` export's range MUST be the current MTD window
  // (computed here so the test is not pinned to a single month — see isCurrentMtdRange in the service).
  const mtd = (): { from: string; to: string } => {
    const now = new Date();
    const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
    const to = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();
    return { from, to };
  };

  it('commits the export-audit row BEFORE returning the page, with the exact rowCount', async () => {
    const { svc, exportAudit, calls } = make({ finance: okFinance });
    const out = await svc.exportData(ctx(), { kind: 'cost', ...mtd(), format: 'json' });
    expect(exportAudit.record).toHaveBeenCalled();
    expect((calls.exportAudit[0] as { rowCount: number; orgId: string; status: string }).rowCount).toBe(out.rowCount);
    expect((calls.exportAudit[0] as { orgId: string }).orgId).toBe('oeng');
    expect((calls.exportAudit[0] as { status: string }).status).toBe('completed');
  });

  it.each(['json', 'csv'] as const)('preserves verified correction provenance and legacy status in %s exports', async format => {
    const row = { _id: 'correction', orgId: 'oeng', actorUserId: 'system:stop-cause', action: 'stop-cause-corrected',
      createdAt: new Date('2026-02-02T00:00:00Z'), detail: '=untrusted', stopRevisionId: 'a'.repeat(64),
      stopGroupId: 'b'.repeat(64), stopDigest: 'c'.repeat(64), stopClass: 'interrupted', stopState: 'final', stopRetired: false };
    const { svc, exportAudit } = make({ auditRows: [row, { ...row, _id: 'old', action: 'evicted' }] });
    const out = await svc.exportData(ctx(), { kind: 'audit', from: '2026-02-01T00:00:00Z', to: '2026-02-28T00:00:00Z', format });
    if (format === 'json') {
      const rows = JSON.parse(out.body).rows;
      expect(rows[0].stopCause).toMatchObject({ status: 'durable', classification: 'interrupted', revisionId: row.stopRevisionId });
      expect(rows[1].stopCause).toEqual({ status: 'legacy' });
    } else {
      expect(out.body).toContain('id,at,actor,action,detail,vmId,causeProvenance');
      expect(out.body).toContain("'=untrusted");
      expect(out.body).toContain(',durable,' + row.stopRevisionId + ',interrupted,final,false');
      expect(out.body).toContain(',legacy,,,,');
    }
    expect(out.rowCount).toBe(2);
    expect(exportAudit.record).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ rowCount: 2, status: 'completed' }));
  });

  it('a FAILED audit write FAILS the export — ZERO rows returned (no un-audited dump)', async () => {
    const { svc } = make({ finance: okFinance, exportAuditThrows: true });
    await expect(svc.exportData(ctx(), { kind: 'cost', ...mtd(), format: 'csv' }))
      .rejects.toMatchObject({ code: 'export_audit_failed' });
  });

  it('rejects an inverted (400) / oversized (413) range (O3) — no egress', async () => {
    const { svc, exportAudit } = make({ finance: okFinance });
    await expect(svc.exportData(ctx(), { kind: 'cost', from: '2026-06-30', to: '2026-06-01', format: 'json' })).rejects.toMatchObject({ code: 'export_range_invalid' });
    await expect(svc.exportData(ctx(), { kind: 'cost', from: '2020-01-01', to: '2026-06-30', format: 'json' })).rejects.toMatchObject({ code: 'export_range_too_large' });
    expect(exportAudit.record).not.toHaveBeenCalled();
  });

  it('a forbidden cost read exports as its STATUS, never $0 (O4)', async () => {
    const finance = { accounts: [{ accountId: 'a1', subscriptionId: 's1', total: { status: 'forbidden' }, managed: { status: 'forbidden' }, secretExpired: false }], sharedSubscriptionNote: 'note' };
    const { svc } = make({ finance });
    const out = await svc.exportData(ctx(), { kind: 'cost', ...mtd(), format: 'csv' });
    expect(out.body).toContain('forbidden');
    expect(out.body).not.toMatch(/,0,/); // the actual columns are blank, not 0
  });

  it('a COST export of a non-MTD historical range is REFUSED (cost honesty — MTD figures never mislabelled, O4)', async () => {
    const { svc, exportAudit } = make({ finance: okFinance });
    // a valid, in-bounds range that is NOT the current month-to-date window (a prior month)
    await expect(svc.exportData(ctx(), { kind: 'cost', from: '2026-02-01T00:00:00.000Z', to: '2026-02-28T00:00:00.000Z', format: 'json' }))
      .rejects.toMatchObject({ code: 'export_range_not_mtd' });
    expect(exportAudit.record).not.toHaveBeenCalled(); // refused before any egress / audit
  });

  it('a COST export of a TRUNCATED same-month sub-window is REFUSED — MTD figure never labelled as a shorter window (O4)', async () => {
    const { svc, exportAudit } = make({ finance: okFinance });
    const now = new Date();
    const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
    // a `to` strictly BEFORE today: the MTD figure covers through now, so labelling it as ending mid-month is a lie.
    // (Only meaningful when today is not the 1st; if today IS the 1st this still must not pass as a truncated window.)
    const to = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0)).toISOString();
    if (now.getUTCDate() > 1) {
      await expect(svc.exportData(ctx(), { kind: 'cost', from, to, format: 'json' }))
        .rejects.toMatchObject({ code: 'export_range_not_mtd' });
      expect(exportAudit.record).not.toHaveBeenCalled();
    }
  });

  /** Same-model falsification S6 (2026-09-22): a browser a moment behind the server's day change was refused. */
  it('a COST export whose `to` is a few minutes behind the server\'s day change is accepted; one far behind is not', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'queueMicrotask', 'hrtime', 'performance'] });
    jest.setSystemTime(new Date('2026-09-10T00:00:00.200Z'));
    try {
      const from = '2026-09-01T00:00:00.000Z';
      const a = make({ finance: okFinance });
      await expect(a.svc.exportData(ctx(), { kind: 'cost', from, to: '2026-09-09T23:59:59.900Z', format: 'json' })).resolves.toBeDefined();
      const b = make({ finance: okFinance });
      await expect(b.svc.exportData(ctx(), { kind: 'cost', from, to: '2026-09-09T23:40:00.000Z', format: 'json' }))
        .rejects.toMatchObject({ code: 'export_range_not_mtd' });
      expect(b.exportAudit.record).not.toHaveBeenCalled();
    } finally { jest.useRealTimers(); }
  });

  it('an AUDIT export honours an arbitrary historical range (it reads the real time-windowed rows, not MTD)', async () => {
    const { svc, exportAudit } = make({ finance: okFinance });
    const auditRepo = (svc as unknown as { audit: { listSince: jest.Mock } }).audit;
    auditRepo.listSince = jest.fn().mockResolvedValue([]);
    await expect(svc.exportData(ctx(), { kind: 'audit', from: '2026-02-01T00:00:00.000Z', to: '2026-02-28T00:00:00.000Z', format: 'json' }))
      .resolves.toBeDefined(); // NOT refused — audit is genuinely time-windowed
    expect(exportAudit.record).toHaveBeenCalled();
  });

  it('a COST export whose `to` is the first instant of NEXT month is REFUSED (exclusive upper bound, no future-month leak)', async () => {
    const { svc, exportAudit } = make({ finance: okFinance });
    const now = new Date();
    const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
    const nextMonthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString();
    await expect(svc.exportData(ctx(), { kind: 'cost', from, to: nextMonthStart, format: 'json' }))
      .rejects.toMatchObject({ code: 'export_range_not_mtd' });
    expect(exportAudit.record).not.toHaveBeenCalled();
  });

  it('rejects a non-finite / Infinity page cursor (1e309 → Infinity) — never reaches skip/slice (O8)', async () => {
    const { svc, exportAudit } = make({ finance: okFinance });
    await expect(svc.exportData(ctx(), { kind: 'cost', ...mtd(), format: 'json', cursor: '1e309' }))
      .rejects.toMatchObject({ code: 'export_cursor_invalid' });
    await expect(svc.exportData(ctx(), { kind: 'cost', ...mtd(), format: 'json', cursor: '-5' }))
      .rejects.toMatchObject({ code: 'export_cursor_invalid' });
    await expect(svc.exportData(ctx(), { kind: 'cost', ...mtd(), format: 'json', cursor: 'abc' }))
      .rejects.toMatchObject({ code: 'export_cursor_invalid' });
    expect(exportAudit.record).not.toHaveBeenCalled(); // rejected before any egress / audit
  });
});

describe('ObservabilityService.drift — model-only default, live read GATE-D', () => {
  const mirror = [{ azureId: '/sub/x/vm-a', accountId: 'a1', powerState: 'running', desiredState: 'running', quarantinedAt: null, tagsJson: {}, region: 'eastus', size: 'Standard_F4s_v2' }];

  it('the default is model-only — no live cloud read, cloudReadOk null', async () => {
    const { svc, liveDrift } = make({ mirror });
    const r = await svc.drift(ctx(), false);
    expect(r.live).toBe(false);
    expect(r.cloudReadOk).toBeNull();
    expect(liveDrift.readCloud).not.toHaveBeenCalled();
    expect(r.items[0].cloud).toBe('not-read');
  });

  it('a live read that throws (GATE-D port) → cloud:unread, cloudReadOk:false, NEVER kind none (O5)', async () => {
    const { svc, liveDrift } = make({ mirror });
    const r = await svc.drift(ctx(), true);
    expect(liveDrift.readCloud).toHaveBeenCalled();
    expect(r.cloudReadOk).toBe(false);
    expect(r.items[0].cloud).toBe('unread');
    expect(r.items[0].kind).not.toBe('none');
  });
});

describe('ObservabilityService.budgetAttribution — a forbidden account never masks into a confident verdict (codex BLOCKER #2)', () => {
  it('a forbidden managed account makes the budget basis non-comparable even when another account is OK', async () => {
    const finance = { accounts: [
      { accountId: 'a1', subscriptionId: 's1', total: { status: 'ok', actual: 30, currency: 'USD' }, managed: { status: 'ok', actual: 30, currency: 'USD' }, secretExpired: false },
      { accountId: 'a2', subscriptionId: 's2', total: { status: 'forbidden' }, managed: { status: 'forbidden' }, secretExpired: false },
    ], sharedSubscriptionNote: 'note' };
    const budgets = [{ scope: 'all', target: 100, currency: 'USD' }];
    const { svc } = make({ finance, budgets });
    const out = await svc.budgetAttribution(ctx());
    expect(out.budgets[0].comparable).toBe(false);
    expect(out.budgets[0].verdict).toBe('unknown'); // NOT a false "under" off the readable account's $30 alone
    expect(out.budgets[0].incomparableReason).toBe('forbidden');
  });

  it('an UNAUTHORIZED managed account (cost API rejected the subscription) also makes the basis non-comparable — never skipped into a $0/under-budget basis (COST-401 row 18)', async () => {
    const finance = { accounts: [
      { accountId: 'a1', subscriptionId: 's1', total: { status: 'ok', actual: 30, currency: 'USD' }, managed: { status: 'ok', actual: 30, currency: 'USD' }, secretExpired: false },
      { accountId: 'a2', subscriptionId: 's2', total: { status: 'unauthorized' }, managed: { status: 'unauthorized' }, secretExpired: false },
    ], sharedSubscriptionNote: 'note' };
    const { svc } = make({ finance, budgets: [{ scope: 'all', target: 100, currency: 'USD' }] });
    const out = await svc.budgetAttribution(ctx());
    expect(out.budgets[0].comparable).toBe(false);
    expect(out.budgets[0].verdict).toBe('unknown');
    expect(out.budgets[0].incomparableReason).toBe('unauthorized');
  });

  it('forbidden DOMINATES unauthorized (grantable beats non-grantable in the reported reason)', async () => {
    const finance = { accounts: [
      { accountId: 'a1', subscriptionId: 's1', total: { status: 'unauthorized' }, managed: { status: 'unauthorized' }, secretExpired: false },
      { accountId: 'a2', subscriptionId: 's2', total: { status: 'forbidden' }, managed: { status: 'forbidden' }, secretExpired: false },
    ], sharedSubscriptionNote: 'note' };
    const { svc } = make({ finance, budgets: [{ scope: 'all', target: 100, currency: 'USD' }] });
    const out = await svc.budgetAttribution(ctx());
    expect(out.budgets[0].incomparableReason).toBe('forbidden');
  });

  it('forbidden DOMINATES the budget reason regardless of account order (not masked by a currency mismatch earlier in the list)', async () => {
    const finance = { accounts: [
      { accountId: 'a1', subscriptionId: 's1', total: { status: 'ok', actual: 30, currency: 'EUR' }, managed: { status: 'ok', actual: 30, currency: 'EUR' }, secretExpired: false }, // wrong currency, listed FIRST
      { accountId: 'a2', subscriptionId: 's2', total: { status: 'forbidden' }, managed: { status: 'forbidden' }, secretExpired: false },
    ], sharedSubscriptionNote: 'note' };
    const { svc } = make({ finance, budgets: [{ scope: 'all', target: 100, currency: 'USD' }] });
    const out = await svc.budgetAttribution(ctx());
    expect(out.budgets[0].comparable).toBe(false);
    expect(out.budgets[0].incomparableReason).toBe('forbidden'); // NOT 'currency-mismatch' from the earlier account
  });

  it('the budget spend preserves the REAL partial reason (data-disk-mixed-sku, not a rewrite to storage-unsynced) — codex r3', async () => {
    const finance = { accounts: [{ accountId: 'a1', subscriptionId: 's1', total: { status: 'ok', actual: 50, currency: 'USD' }, managed: { status: 'ok', actual: 20, currency: 'USD' }, secretExpired: false }], sharedSubscriptionNote: 'note' };
    const mirror = [{ azureId: '/sub/x/vm-1', accountId: 'a1', powerState: 'running', region: 'eastus', size: 'F4s', storageSyncedAt: new Date(), osDiskSku: 'Premium_LRS', osDiskGiB: 128, dataDiskSku: 'Premium_LRS', dataDiskGiB: 512, dataDiskMixedSku: true, hasStaticIp: false, tagsJson: {} }];
    const { svc } = make({ finance, mirror, budgets: [{ scope: 'all', target: 100, currency: 'USD' }] });
    const out = await svc.budgetAttribution(ctx());
    expect(out.budgets[0].comparable).toBe(false);
    expect(out.budgets[0].incomparableReason).toBe('storage-partial'); // a partial spend → storage-partial verdict reason
    expect(out.budgets[0].spend.partialReason).toBe('data-disk-mixed-sku'); // the REAL reason preserved on the spend
  });

  it('all-OK managed accounts in the budget currency (storage synced) yield a comparable verdict', async () => {
    const finance = { accounts: [
      { accountId: 'a1', subscriptionId: 's1', total: { status: 'ok', actual: 30, currency: 'USD' }, managed: { status: 'ok', actual: 30, currency: 'USD' }, secretExpired: false },
      { accountId: 'a2', subscriptionId: 's2', total: { status: 'ok', actual: 40, currency: 'USD' }, managed: { status: 'ok', actual: 40, currency: 'USD' }, secretExpired: false },
    ], sharedSubscriptionNote: 'note' };
    // synced storage on each account's box so the managed figure is COMPLETE (not partial → not 'unknown')
    const mirror = [
      { azureId: '/sub/x/vm-1', accountId: 'a1', powerState: 'running', region: 'eastus', size: 'F4s', storageSyncedAt: new Date(), osDiskSku: 'Premium_LRS', osDiskGiB: 128, dataDiskSku: null, dataDiskGiB: null, hasStaticIp: false, tagsJson: {} },
      { azureId: '/sub/x/vm-2', accountId: 'a2', powerState: 'running', region: 'eastus', size: 'F4s', storageSyncedAt: new Date(), osDiskSku: 'Premium_LRS', osDiskGiB: 128, dataDiskSku: null, dataDiskGiB: null, hasStaticIp: false, tagsJson: {} },
    ];
    const { svc } = make({ finance, mirror, budgets: [{ scope: 'all', target: 100, currency: 'USD' }] });
    const out = await svc.budgetAttribution(ctx());
    expect(out.budgets[0].comparable).toBe(true);
    expect(out.budgets[0].verdict).toBe('under'); // 70 < 100
  });
});

describe('ObservabilityService.billing — per-VM mixed-SKU data disks mark the number partial (codex r2)', () => {
  it('a single VM whose data disks span tiers (dataDiskMixedSku) makes the account storage partial', async () => {
    const finance = { accounts: [{ accountId: 'a1', subscriptionId: 's1', total: { status: 'ok', actual: 50, currency: 'USD' }, managed: { status: 'ok', actual: 20, currency: 'USD' }, secretExpired: false }], sharedSubscriptionNote: 'note' };
    const mirror = [{ azureId: '/sub/x/vm-1', accountId: 'a1', powerState: 'running', region: 'eastus', size: 'F4s', storageSyncedAt: new Date(), osDiskSku: 'Premium_LRS', osDiskGiB: 128, dataDiskSku: 'Premium_LRS', dataDiskGiB: 512, dataDiskMixedSku: true, hasStaticIp: false, tagsJson: {} }];
    const { svc } = make({ finance, mirror });
    const out = await svc.billing(ctx());
    expect(out.accounts[0].storage.dataDiskMixedSku).toBe(true);
    expect(out.accounts[0].storagePartial).toBe(true);
    expect(out.accounts[0].managed.partial).toBe(true);
    expect(out.accounts[0].managed.partialReason).toBe('data-disk-mixed-sku');
  });
});

describe('ObservabilityService.drift — recorded external-resize fact is surfaced (codex BLOCKER #4)', () => {
  it('a box with an external-resize audit row is surfaced as drift, NOT model-clean, on the model-only default', async () => {
    const mirror = [{ azureId: '/sub/x/vm-a', accountId: 'a1', powerState: 'running', desiredState: 'running', quarantinedAt: null, tagsJson: {}, region: 'eastus', size: 'Standard_F4s_v2' }];
    const { svc, audit } = make({ mirror });
    audit.listByActionsSince.mockResolvedValue([{ vmAzureId: '/sub/x/vm-a', action: 'external-resize' }]);
    const r = await svc.drift(ctx(), false);
    expect(r.items[0].kind).toBe('external-resize');
    expect(r.items[0].trust).toBe('external-mutation');
    expect(audit.listByActionsSince).toHaveBeenCalledWith(ctx(), ['external-resize'], expect.any(Date));
  });
});

describe('ObservabilityService.quota — model-side SAFE, live GATE-D', () => {
  it('a live quota read that throws degrades to live-unavailable (never a fabricated headroom)', async () => {
    const mirror = [{ azureId: '/sub/x/vm-a', accountId: 'a1', powerState: 'deallocated', desiredState: 'running', quarantinedAt: null, lastStartError: 'quota', region: 'eastus', size: 'Standard_F4s_v2', tagsJson: {} }];
    const { svc } = make({ mirror });
    const r = await svc.quota(ctx(), true);
    expect(r.accounts[0].quotaBlockedNow).toBe(true);
    expect(r.accounts[0].liveStatus).toBe('live-unavailable');
  });
});

describe('ObservabilityService.quota — a pending start is not a live quota block', () => {
  it('a box whose accepted start is still pending does not set quotaBlockedNow (its recorded quota class is a prior failure)', async () => {
    const mirror = [{ azureId: '/sub/x/vm-a', accountId: 'a1', powerState: 'deallocated', desiredState: 'running', quarantinedAt: null, lastStartError: 'quota', startAcceptedAt: new Date('2026-10-27T10:00:00Z'), region: 'eastus', size: 'Standard_F4s_v2', tagsJson: {} }];
    const { svc } = make({ mirror });
    const r = await svc.quota(ctx(), true);
    expect(r.accounts[0].quotaBlockedNow).toBe(false);
  });
});

describe('fleet mixed-tier warning compares tiers case-INSENSITIVELY (review 2026-08-30)', () => {
  /**
   * The per-VM reader normalises casing; this aggregation did not, so two VMs reporting `Premium_LRS` and
   * `premium_lrs` raised a FALSE mixed-tier warning across the fleet. A §1.4 consumer sweep should have caught it
   * when the per-VM rule was written — one rule, two comparison sites — and a marker that cries wolf gets ignored
   * exactly when it is real.
   */
  const box = (dataDiskSku: string): VmDoc => ({
    _id: `vm-${dataDiskSku}`, orgId: 'o', accountId: 'acct-1', azureId: `/subscriptions/s/vm-${dataDiskSku}`,
    name: 'b', resourceGroup: 'rg', region: 'westeurope', powerState: 'running',
    storageSyncedAt: new Date(), osDiskSku: 'Premium_LRS', osDiskGiB: 30,
    dataDiskSku, dataDiskGiB: 128, dataDiskMixedSku: false, hasStaticIp: false,
  } as unknown as VmDoc);

  const mixedFor = (skus: string[]) =>
    storagePerAccount(skus.map(box)).get('acct-1')!.storage.dataDiskMixedSku;

  it('the SAME tier in different casing across two VMs is ONE tier, not a mixed fleet', () => {
    expect(mixedFor(['Premium_LRS', 'premium_lrs'])).toBe(false);
  });

  it('genuinely different tiers across two VMs still read as mixed', () => {
    expect(mixedFor(['Premium_LRS', 'Standard_LRS'])).toBe(true);
  });

  it('one VM alone is never mixed', () => {
    expect(mixedFor(['Premium_LRS'])).toBe(false);
  });

  it('running-VM-days skip a row that left management, whatever powerState it last carried (eski-kayit-sayim-hatasi)', () => {
    const { svc } = make();
    const days = (svc as unknown as { estimateRunningVmDays(m: unknown[], w: number): number }).estimateRunningVmDays(
      [{ powerState: 'running' }, { powerState: 'running', quarantinedAt: new Date() }], 7);
    expect(days).toBe(7);
  });
});
