import type { AuditDoc } from '../repos/audit.repo';
import { MtSaasFeedService } from './mt-saas-feed.module';
import type { OrgContext } from '../org.service';

const ctx: OrgContext = { userId: 'u', orgId: 'oeng', role: 'org-admin', subtreeIds: ['oeng'] };
const auditRow = (over: Partial<AuditDoc>) =>
  ({ _id: 'e1', actorUserId: 'system', action: 'evicted', vmAzureId: '/sub/x/vm-a', createdAt: new Date('2026-06-28T00:00:00Z'), ...over });
const vm = (over: Partial<{ azureId: string; size: string; region: string; priority: string; spotStartFailures: number; maxPrice: number | null; evictedAt: Date | null; lastStartError: string | null; quarantinedAt: Date | null; startAcceptedAt: Date | null; powerState: string; desiredState: string }>) =>
  ({ _id: 'v', azureId: '/sub/x/vm-a', size: 'Standard_F4s_v2', region: 'eastus', priority: 'spot', spotStartFailures: 0, maxPrice: -1, evictedAt: null, lastStartError: null, quarantinedAt: null, ...over });

function make(over: { recent?: unknown[]; byAction?: unknown[]; recentByActions?: unknown[]; vms?: unknown[]; usernames?: Record<string, string> } = {}) {
  const audit = {
    recent: jest.fn().mockResolvedValue('recent' in over ? over.recent : []),
    listByActionsSince: jest.fn().mockResolvedValue('byAction' in over ? over.byAction : []),
    listRecentByActions: jest.fn().mockResolvedValue('recentByActions' in over ? over.recentByActions : []),
  };
  const vms = { list: jest.fn().mockResolvedValue('vms' in over ? over.vms : []) };
  const users = { usernamesByIds: jest.fn().mockResolvedValue(new Map(Object.entries(over.usernames ?? {}))) };
  return { svc: new MtSaasFeedService(audit as never, vms as never, users as never), audit, vms, users };
}

describe('MtSaasFeedService — org-scoped SaaS dashboard feeds (Wave 3 wiring)', () => {
  it('activity maps audit rows to {id,at,actor,action,target}, target = the VM short name', async () => {
    const { svc, audit } = make({ recent: [auditRow({ _id: 'a1', actorUserId: 'user:u', action: 'start', vmAzureId: '/sub/x/vm-box' })] });
    const out = await svc.activity(ctx);
    expect(audit.recent).toHaveBeenCalledWith(ctx, 50); // org-scoped
    expect(out[0]).toMatchObject({ id: 'a1', actor: 'user:u', action: 'start', target: 'vm-box' });
    expect(typeof out[0].at).toBe('string');
  });

  it('activity names the PERSON behind a user actor, in one lookup, and leaves non-user actors as recorded (2026-09-19)', async () => {
    // The screen used to print the stored user id ("u3f9c…") as "who did this". A system actor, an activator, and a
    // user who no longer exists have no name to resolve, so they keep their stored value rather than a guess.
    const { svc, users } = make({
      recent: [
        auditRow({ _id: 'a1', actorUserId: 'u0123456789abcdef01234567', action: 'stop' }),
        auditRow({ _id: 'a2', actorUserId: 'system:reconcile', action: 'start' }),
        auditRow({ _id: 'a3', actorUserId: 'u0123456789abcdef01234567', action: 'start' }),
        auditRow({ _id: 'a4', actorUserId: 'uffffffffffffffffffffffff', action: 'stop' }), // a removed user
        auditRow({ _id: 'a5', actorUserId: 'activator:ac1', action: 'wake-started' }),
        // the budget and adopt routes store the SAME user as `user:<id>` — it must resolve to the same name
        auditRow({ _id: 'a6', actorUserId: 'user:u0123456789abcdef01234567', action: 'budget-set' }),
      ],
      usernames: { u0123456789abcdef01234567: 'deniz' },
    });
    const out = await svc.activity(ctx);
    expect(users.usernamesByIds).toHaveBeenCalledTimes(1); // one query for the page, not one per row
    expect(users.usernamesByIds.mock.calls[0][0]).not.toContain('user:u0123456789abcdef01234567'); // looked up by the id, not the stored form
    expect(out.map((r) => r.actor)).toEqual(['deniz', 'system:reconcile', 'deniz', 'uffffffffffffffffffffffff', 'activator:ac1', 'deniz']);
    expect(out[0].at).toBe('2026-06-28T00:00:00.000Z'); // an ISO instant — the screen renders it relative
  });

  it('activity target is — when the row has no VM', async () => {
    const { svc } = make({ recent: [auditRow({ action: 'budget-set', vmAzureId: undefined })] });
    expect((await svc.activity(ctx))[0].target).toBe('—');
  });

  it('eviction: 30d count + capacity/quota-blocked-now (DISTINCT) + per-SKU tally joined to the VM mirror', async () => {
    const { svc } = make({
      byAction: [auditRow({ _id: 'e1', vmAzureId: '/sub/x/vm-a' }), auditRow({ _id: 'e2', vmAzureId: '/sub/x/vm-a' }), auditRow({ _id: 'e3', vmAzureId: '/sub/x/gone' })],
      vms: [vm({ azureId: '/sub/x/vm-a', size: 'Standard_F4s_v2', region: 'eastus' }), vm({ azureId: '/sub/x/vm-b', lastStartError: 'capacity' }), vm({ azureId: '/sub/x/vm-c', lastStartError: 'quota' })],
    });
    const e = await svc.eviction(ctx);
    expect(e.evictions30d).toBe(3); // all evicted events counted
    expect(e.capacityBlockedNow).toBe(1); // distinct from quota
    expect(e.quotaBlockedNow).toBe(1);
    // vm-a's 2 + the gone VM's 1 → a '(removed)' bucket so Σ perSku === evictions30d (no silent undercount)
    expect(e.perSku).toEqual([
      { sku: 'Standard_F4s_v2', region: 'eastus', evictions: 2, advisory: 'within normal spot variance' },
      { sku: '(removed)', region: '—', evictions: 1, advisory: 'these VMs no longer exist' },
    ]);
    expect(e.perSku.reduce((s, r) => s + r.evictions, 0)).toBe(e.evictions30d); // reconciles
  });

  it('eviction: a quarantined VM does NOT count as currently blocked (stale failure state excluded)', async () => {
    const { svc } = make({ vms: [vm({ azureId: '/sub/x/vm-q', lastStartError: 'capacity', quarantinedAt: new Date() })] });
    expect((await svc.eviction(ctx)).capacityBlockedNow).toBe(0);
  });

  it('eviction: a box with a start Azure ACCEPTED (pending) is NOT listed as currently blocked — its class is a prior failure', async () => {
    const pending = { startAcceptedAt: new Date('2026-10-27T10:00:00Z'), powerState: 'deallocated', desiredState: 'running' };
    const { svc } = make({ vms: [vm({ azureId: '/sub/x/vm-p1', lastStartError: 'capacity', ...pending }), vm({ azureId: '/sub/x/vm-p2', lastStartError: 'quota', ...pending })] });
    const e = await svc.eviction(ctx);
    expect(e.capacityBlockedNow).toBe(0);
    expect(e.quotaBlockedNow).toBe(0);
  });

  it('evictionHistory: a pending box does not count toward capacityBlocked per SKU', async () => {
    const pending = { startAcceptedAt: new Date('2026-10-27T10:00:00Z'), powerState: 'deallocated', desiredState: 'running' };
    const { svc } = make({ vms: [vm({ azureId: '/sub/x/vm-p1', lastStartError: 'capacity', spotStartFailures: 5, evictedAt: new Date(), ...pending })] });
    expect((await svc.evictionHistory(ctx)).bySku[0]).toMatchObject({ evictions: 1, capacityBlocked: 0 });
  });

  it('eviction: a SKU with ≥5 evictions gets the high-eviction advisory', async () => {
    const byAction = Array.from({ length: 5 }, (_, i) => auditRow({ _id: 'e' + i, vmAzureId: '/sub/x/vm-a' }));
    const { svc } = make({ byAction, vms: [vm({ azureId: '/sub/x/vm-a' })] });
    expect((await svc.eviction(ctx)).perSku[0].advisory).toMatch(/high eviction/i);
  });

  it('notifications maps recent eviction/capacity/quota events to honest, distinct messages', async () => {
    const { svc } = make({ byAction: [
      auditRow({ _id: 'n1', action: 'evicted', vmAzureId: '/sub/x/ci-runner' }),
      auditRow({ _id: 'n2', action: 'quota-blocked', vmAzureId: '/sub/x/ml-train' }),
    ] });
    const n = await svc.notifications(ctx);
    expect(n[0]).toMatchObject({ id: 'n1', kind: 'eviction' });
    expect(n[0].text).toMatch(/ci-runner.*evicted/i);
    expect(n[1]).toMatchObject({ id: 'n2', kind: 'health' }); // quota → health, not collapsed into eviction
    expect(n[1].text).toMatch(/quota-blocked|raise the quota/i);
  });

  it('notifications name the machine a machine event is about from the org\'s own mirror (UI-F-010)', async () => {
    const { svc, vms } = make({
      byAction: [
        auditRow({ _id: 'm1', action: 'capacity-blocked', vmAzureId: '/sub/x/CI-Runner' }),
        auditRow({ _id: 'm2', action: 'evicted', vmAzureId: '/sub/x/old-box' }),
        auditRow({ _id: 'm3', action: 'budget-over', vmAzureId: undefined, detail: 'spend is 120 of the 100 USD target.' }),
      ],
      vms: [{ ...vm({ azureId: '/sub/x/ci-runner' }), _id: 'v-ci', name: 'CI runner' }],
    });
    const n = await svc.notifications(ctx);
    expect(vms.list).toHaveBeenCalledWith(ctx); // the caller's own org mirror
    expect(n[0]).toMatchObject({ id: 'm1', vmId: 'v-ci', vmName: 'CI runner' }); // mirrored: platform id + its name
    expect(n[1]).toMatchObject({ id: 'm2', vmName: 'old-box' }); // no longer mirrored: the name the event carries
    expect(n[1]).not.toHaveProperty('vmId');
    expect(n[2]).not.toHaveProperty('vmName'); // an organisation notice concerns no machine
  });

  it('notifications surface an ACCESS change the watch found (D2 = SELF) as a health notice with its own sentence', async () => {
    const detail = 'acme-prod: Azure access changed — no longer permitted: starting and stopping machines';
    const { svc, audit } = make({ byAction: [auditRow({ _id: 'x1', action: 'account-access-changed', vmAzureId: undefined, detail })] });
    const n = await svc.notifications(ctx);
    expect(audit.listByActionsSince.mock.calls[0][1]).toContain('account-access-changed'); // the feed ASKS for it
    expect(n[0]).toMatchObject({ id: 'x1', kind: 'health', text: detail });
  });

  it('notifications surface a proactive BUDGET crossing (kind budget, distinct from eviction/health) with the verdict detail', async () => {
    const { svc, audit } = make({ byAction: [
      auditRow({ _id: 'b1', action: 'budget-over', vmAzureId: undefined, detail: 'spend is 120 of the 100 USD target.' }),
      auditRow({ _id: 'b2', action: 'budget-near', vmAzureId: undefined, detail: 'spend is 85 of the 100 USD target.' }),
    ] });
    const n = await svc.notifications(ctx);
    // the notification query must ASK for the budget actions (else the push never surfaces)
    expect(audit.listByActionsSince).toHaveBeenCalledWith(ctx, expect.arrayContaining(['budget-over', 'budget-near']), expect.any(Date));
    expect(n[0]).toMatchObject({ id: 'b1', kind: 'budget' });
    expect(n[0].text).toMatch(/exceeded.*120 of the 100 USD/i);
    expect(n[1]).toMatchObject({ id: 'b2', kind: 'budget' });
    expect(n[1].text).toMatch(/nearing.*85 of the 100 USD/i);
  });

  it('a budget row with no detail still renders a safe fallback message', async () => {
    const { svc } = make({ byAction: [auditRow({ _id: 'b3', action: 'budget-over', vmAzureId: undefined, detail: undefined })] });
    const n = await svc.notifications(ctx);
    expect(n[0]).toMatchObject({ kind: 'budget' });
    expect(n[0].text).toMatch(/budget exceeded/i);
  });

  it('notifications surface a proactive COST-SPIKE (kind cost, distinct from budget) with the day detail', async () => {
    const { svc, audit } = make({ byAction: [auditRow({ _id: 'c1', action: 'cost-anomaly', vmAzureId: undefined, detail: '2026-07-09: daily spend spiked vs the trailing baseline (est 40 USD)' })] });
    const n = await svc.notifications(ctx);
    expect(audit.listByActionsSince).toHaveBeenCalledWith(ctx, expect.arrayContaining(['cost-anomaly']), expect.any(Date));
    expect(n[0]).toMatchObject({ id: 'c1', kind: 'cost' }); // distinct from 'budget'
    expect(n[0].text).toMatch(/cost spike.*2026-07-09.*40 USD/i);
  });

  // --- evictionHistory: the legacy EvictionHistory contract twin (BLOCKER-2) ------------------------------------
  describe('evictionHistory — the legacy EvictionHistory contract twin', () => {
    it('events: maps the recent evicted/recovered/capacity-blocked audit rows to AuditEntry (org-scoped, capped 200)', async () => {
      const { svc, audit } = make({
        recentByActions: [
          auditRow({ _id: 'h1', actorUserId: 'system', action: 'evicted', vmAzureId: '/sub/x/vm-box', detail: 'spot reclaimed', createdAt: new Date('2026-06-29T10:00:00Z') }),
          auditRow({ _id: 'h2', action: 'recovered', vmAzureId: undefined }),
        ],
      });
      const out = await svc.evictionHistory(ctx);
      expect(audit.listRecentByActions).toHaveBeenCalledWith(ctx, ['evicted', 'recovered', 'capacity-blocked', 'stop-cause-corrected'], 200);
      expect(out.events[0]).toEqual({ id: 'h1', actor: 'system', action: 'evicted', detail: 'spot reclaimed', createdAt: '2026-06-29T10:00:00.000Z', vmId: '/sub/x/vm-box', stopCause: { status: 'legacy' } });
      expect(out.events[1]).toMatchObject({ id: 'h2', action: 'recovered', detail: null, vmId: null }); // absent detail/vm → null
    });

    it('events: an M5 fact row orders by occurredAt (the real event time), not the ingestion createdAt', async () => {
      const { svc } = make({
        recentByActions: [auditRow({ _id: 'h3', occurredAt: new Date('2026-06-25T00:00:00Z'), createdAt: new Date('2026-06-29T00:00:00Z') } as never)],
      });
      expect((await svc.evictionHistory(ctx)).events[0].createdAt).toBe('2026-06-25T00:00:00.000Z');
    });

    it('bySku: evictions (open evictedAt) and capacityBlocked (≥threshold, class capacity) stay DISTINCT per SKU/region', async () => {
      const { svc } = make({
        vms: [
          vm({ azureId: '/sub/x/a', size: 'Standard_F4s_v2', region: 'eastus', evictedAt: new Date() }), // an eviction
          vm({ azureId: '/sub/x/b', size: 'Standard_F4s_v2', region: 'eastus', lastStartError: 'capacity', spotStartFailures: 5 }), // capacity-blocked
          vm({ azureId: '/sub/x/c', size: 'Standard_F8s_v2', region: 'westus', evictedAt: new Date(), lastStartError: 'capacity', spotStartFailures: 5 }), // both on one VM
        ],
      });
      const { bySku } = await svc.evictionHistory(ctx);
      const eastus = bySku.find((r) => r.sku === 'Standard_F4s_v2')!;
      expect(eastus).toMatchObject({ evictions: 1, capacityBlocked: 1 }); // never collapsed
      const westus = bySku.find((r) => r.sku === 'Standard_F8s_v2')!;
      expect(westus).toMatchObject({ evictions: 1, capacityBlocked: 1 });
      // sorted by (evictions + capacityBlocked) desc — westus (2) before eastus (2 too, stable) — both non-zero
      expect(bySku.every((r) => r.evictions + r.capacityBlocked > 0)).toBe(true);
    });

    it('bySku: quota-blocked is NEVER counted as capacity (distinct failure class)', async () => {
      const { svc } = make({ vms: [vm({ lastStartError: 'quota', spotStartFailures: 5 })] });
      expect((await svc.evictionHistory(ctx)).bySku[0].capacityBlocked).toBe(0);
    });

    it('bySku: capacity streak below the threshold does NOT count as blocked (spot gate parity)', async () => {
      const { svc } = make({ vms: [vm({ lastStartError: 'capacity', spotStartFailures: 4 })] });
      expect((await svc.evictionHistory(ctx)).bySku[0].capacityBlocked).toBe(0);
    });

    it('bySku: maxPrice is null unless the whole SKU/region group agrees on one value', async () => {
      const { svc } = make({
        vms: [
          vm({ azureId: '/sub/x/a', size: 'Standard_F4s_v2', region: 'eastus', maxPrice: 0.5, evictedAt: new Date() }),
          vm({ azureId: '/sub/x/b', size: 'Standard_F4s_v2', region: 'eastus', maxPrice: 0.9, evictedAt: new Date() }), // disagrees
          vm({ azureId: '/sub/x/c', size: 'Standard_F8s_v2', region: 'westus', maxPrice: -1, evictedAt: new Date() }),
        ],
      });
      const { bySku } = await svc.evictionHistory(ctx);
      expect(bySku.find((r) => r.sku === 'Standard_F4s_v2')!.maxPrice).toBeNull(); // group disagrees → null
      expect(bySku.find((r) => r.sku === 'Standard_F8s_v2')!.maxPrice).toBe(-1); // single agreeing value
    });

    it('bySku: a quarantined VM contributes NOTHING (stale state excluded, parity with /mt/eviction)', async () => {
      const { svc } = make({
        vms: [vm({ evictedAt: new Date(), lastStartError: 'capacity', spotStartFailures: 5, quarantinedAt: new Date() })],
      });
      expect((await svc.evictionHistory(ctx)).bySku).toEqual([]);
    });

    it('empty org → empty history (no events, no bySku)', async () => {
      expect(await make().svc.evictionHistory(ctx)).toEqual({ events: [], bySku: [] });
    });
  });
  it('correction notices preserve receipt time, report the actual recovery class, and never echo arbitrary detail', async () => {
    const proof = { stopRevisionId: 'a'.repeat(64), stopGroupId: 'b'.repeat(64), stopDigest: 'c'.repeat(64),
      stopClass: 'interrupted', stopState: 'final' as const, stopRetired: false,
      stopRecoveredAt: new Date('2026-06-28T00:01:00Z') };
    const { svc, audit } = make({ byAction: [auditRow({ action: 'stop-cause-corrected', ...proof,
      detail: 'never expose raw private detail', occurredAt: new Date('2026-06-27T00:00:00Z') })] });
    const notices = await svc.notifications(ctx);
    expect(audit.listByActionsSince.mock.calls[0][1]).toContain('stop-cause-corrected');
    expect(notices[0]).toMatchObject({ kind: 'health', at: '2026-06-28T00:00:00.000Z', stopCause: { status: 'durable', classification: 'interrupted' } });
    expect(notices[0].text).toMatch(/classified as interrupted/);
    expect(notices[0].text).not.toMatch(/eviction|private detail/);
  });
  it('a retracted classification is a health correction, not a fresh confirmed eviction', async () => {
    const { svc } = make({ byAction: [auditRow({ action: 'stop-cause-corrected', stopRevisionId: 'a'.repeat(64),
      stopGroupId: 'b'.repeat(64), stopDigest: 'c'.repeat(64), stopClass: 'evicted', stopState: 'final', stopRetired: true })] });
    const [notice] = await svc.notifications(ctx);
    expect(notice.kind).toBe('health'); expect(notice.text).toMatch(/retracted/);
  });

});
