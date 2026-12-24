import { ForbiddenException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type { OrgContext } from '../org.service';
import { MtObserveService } from './mt-observe.service';
import { ObserveGateDError } from './observe-ports';

const admin = { userId: 'u1', orgId: 'o1', role: 'org-admin' } as OrgContext;
const finops = { userId: 'u2', orgId: 'o1', role: 'finops' } as OrgContext;
const NOW = '2026-07-11T00:00:00.000Z';

function make(overrides: Record<string, unknown> = {}) {
  const repo = {
    listV1: jest.fn().mockResolvedValue([]),
    getV1: jest.fn().mockResolvedValue(null),
    findByInstanceId: jest.fn().mockResolvedValue(null),
    create: jest.fn().mockImplementation((_ctx, row) => Promise.resolve({ v: 1, id: 'obs1', ...row })),
    patch: jest.fn().mockResolvedValue(null),
    reactivate: jest.fn().mockResolvedValue({ v: 1, id: 'obsX', state: 'observed-active' }),
  };
  const accounts = { get: jest.fn().mockResolvedValue({ _id: 'acc1', subscriptionId: 'sub-1', scopeRg: null, observationScope: 'exclusive' }) };
  const audit = { append: jest.fn().mockResolvedValue(undefined) };
  const inventory = {
    listObservableVms: jest.fn().mockResolvedValue({ vms: [] }),
    resolveVm: jest.fn().mockResolvedValue({
      canonicalResourceId: '/subscriptions/sub-1/rg/x/vm/A', vmInstanceId: 'uuid-A', name: 'A', size: 'Standard_B2s',
      region: 'eastus', priorityAsSeen: 'on-demand', attached: [{ resourceId: '/disk/os', kind: 'os-disk' }],
    }),
  };
  const cost = { costFor: jest.fn().mockResolvedValue({ currency: 'USD', components: [{ resourceId: '/disk/os', kind: 'os-disk', monthToDateUsd: 4 }], totalMonthToDate: 4 }) };
  Object.assign(repo, overrides.repo ?? {});
  Object.assign(accounts, overrides.accounts ?? {});
  Object.assign(inventory, overrides.inventory ?? {});
  Object.assign(cost, overrides.cost ?? {});
  const svc = new MtObserveService(repo as never, accounts as never, audit as never, inventory as never, cost as never);
  jest.spyOn(svc as unknown as { nowIso: () => string }, 'nowIso').mockReturnValue(NOW);
  return { svc, repo, accounts, audit, inventory, cost };
}

describe('MtObserveService — exclusive-scope precondition', () => {
  it('REFUSES observe on a shared/undeclared scope (fail closed, codex B1)', async () => {
    const { svc } = make({ accounts: { get: jest.fn().mockResolvedValue({ _id: 'acc1', subscriptionId: 's', observationScope: 'shared' }) } });
    await expect(svc.observe(admin, { accountId: 'acc1', azureVmId: '/vm/A' })).rejects.toBeInstanceOf(ForbiddenException);
  });
  it('REFUSES observe when observationScope is undefined', async () => {
    const { svc } = make({ accounts: { get: jest.fn().mockResolvedValue({ _id: 'acc1', subscriptionId: 's' }) } });
    await expect(svc.observe(admin, { accountId: 'acc1', azureVmId: '/vm/A' })).rejects.toBeInstanceOf(ForbiddenException);
  });
  it('404 when the account is not in the caller org (cross-org id is simply absent)', async () => {
    const { svc } = make({ accounts: { get: jest.fn().mockResolvedValue(null) } });
    await expect(svc.observe(admin, { accountId: 'other', azureVmId: '/vm/A' })).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('MtObserveService — RBAC (writes are org-admin)', () => {
  it('a non-admin (finops) cannot observe', async () => {
    const { svc } = make();
    await expect(svc.observe(finops, { accountId: 'acc1', azureVmId: '/vm/A' })).rejects.toBeInstanceOf(ForbiddenException);
  });
  it('a non-admin (finops) cannot release', async () => {
    const { svc } = make();
    await expect(svc.release(finops, 'obs1')).rejects.toBeInstanceOf(ForbiddenException);
  });
  it('finops CAN read the list (cost viewer)', async () => {
    const { svc } = make();
    const out = await svc.list(finops);
    expect(out.canManage).toBe(false);
  });
  it('a non-admin cannot declare observation scope', async () => {
    const { svc } = make();
    await expect(svc.setScope(finops, 'acc1', 'exclusive')).rejects.toBeInstanceOf(ForbiddenException);
  });
  it('setScope 404 for a foreign account id, else updates + audits', async () => {
    const missing = make({ accounts: { get: jest.fn().mockResolvedValue(null) } });
    await expect(missing.svc.setScope(admin, 'nope', 'exclusive')).rejects.toBeInstanceOf(NotFoundException);
    const ok = make({ accounts: { get: jest.fn().mockResolvedValue({ _id: 'acc1' }), update: jest.fn().mockResolvedValue({}) } });
    const r = await ok.svc.setScope(admin, 'acc1', 'exclusive');
    expect(r).toEqual({ ok: true, scope: 'exclusive' });
    expect((ok.accounts as unknown as { update: jest.Mock }).update).toHaveBeenCalledWith(admin, 'acc1', expect.objectContaining({ observationScope: 'exclusive', observationScopeChangedAt: expect.any(Date) }));
    expect(ok.audit.append).toHaveBeenCalledWith(admin, expect.objectContaining({ action: 'observe.scope' }));
  });
});

describe('MtObserveService — server-resolved identity + idempotency', () => {
  it('404 when the VM does not resolve in the exclusive scope (caller string not trusted)', async () => {
    const { svc } = make({ inventory: { resolveVm: jest.fn().mockResolvedValue(null) } });
    await expect(svc.observe(admin, { accountId: 'acc1', azureVmId: '/vm/nope' })).rejects.toBeInstanceOf(NotFoundException);
  });

  it('stores the SERVER canonical id + immutable UUID; the cost set has VM-COMPUTE first, then attached disks/IPs', async () => {
    const { svc, repo, audit } = make();
    const row = await svc.observe(admin, { accountId: 'acc1', azureVmId: '/caller/path' });
    expect(repo.create).toHaveBeenCalledTimes(1);
    const created = repo.create.mock.calls[0][1];
    expect(created.canonicalResourceId).toBe('/subscriptions/sub-1/rg/x/vm/A'); // server value, not the caller path
    expect(created.vmInstanceId).toBe('uuid-A');
    // codex C2-BLOCKER-1: the dominant cost (VM compute) must be in the priced set, keyed on the canonical id.
    expect(created.attachedResources[0]).toEqual({ resourceId: '/subscriptions/sub-1/rg/x/vm/A', kind: 'vm-compute', attachedFrom: NOW });
    expect(created.attachedResources[1]).toEqual({ resourceId: '/disk/os', kind: 'os-disk', attachedFrom: NOW });
    expect(created.observeStartAt).toBe(NOW);
    expect(created.state).toBe('observed-active');
    expect(audit.append).toHaveBeenCalledWith(admin, expect.objectContaining({ action: 'observe.start' }));
    expect(row.id).toBe('obs1');
  });

  it('atomic dedupe: a duplicate-key race on the unique vmInstanceId index returns the existing row, no throw', async () => {
    let first = true;
    const { svc, repo } = make({ repo: {
      findByInstanceId: jest.fn().mockImplementation(() => Promise.resolve(first ? (first = false, null) : { _id: 'obsRace', state: 'observed-active' })),
      create: jest.fn().mockRejectedValue(Object.assign(new Error('E11000 dup key'), { code: 11000 })),
      getV1: jest.fn().mockResolvedValue({ v: 1, id: 'obsRace', state: 'observed-active' }),
    } });
    const row = await svc.observe(admin, { accountId: 'acc1', azureVmId: '/vm/A' });
    expect(row.id).toBe('obsRace');
    expect(repo.create).toHaveBeenCalledTimes(1);
  });

  it('idempotent: re-observing an ACTIVE vmInstanceId returns the existing row, never a duplicate', async () => {
    const { svc, repo } = make({ repo: {
      findByInstanceId: jest.fn().mockResolvedValue({ _id: 'obsE', state: 'observed-active' }),
      getV1: jest.fn().mockResolvedValue({ v: 1, id: 'obsE', state: 'observed-active' }),
    } });
    const row = await svc.observe(admin, { accountId: 'acc1', azureVmId: '/vm/A' });
    expect(repo.create).not.toHaveBeenCalled();
    expect(row.id).toBe('obsE');
  });

  it('re-observing a FINALIZED (released) vmInstanceId starts a FRESH window (observeStartAt reset, no gap attribution)', async () => {
    const { svc, repo } = make({ repo: {
      findByInstanceId: jest.fn().mockResolvedValue({ _id: 'obsE', state: 'released', finalizedAt: '2026-01-01T00:00:00.000Z' }),
    } });
    await svc.observe(admin, { accountId: 'acc1', azureVmId: '/vm/A' });
    // fresh window: observeStartAt = now (not the old start) + attachments rebuilt + state active; finalizedAt is unset by reactivate
    expect(repo.reactivate).toHaveBeenCalledWith(admin, 'obsE', expect.objectContaining({ state: 'observed-active', observeStartAt: NOW, accountId: 'acc1' }));
    const set = repo.reactivate.mock.calls[0][2];
    expect(set.attachedResources[0]).toMatchObject({ kind: 'vm-compute', attachedFrom: NOW });
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('re-observing a finalized VM under a NEW exclusive account updates the row’s accountId (codex round-3 MAJOR)', async () => {
    const { svc, repo } = make({ repo: {
      findByInstanceId: jest.fn().mockResolvedValue({ _id: 'obsE', state: 'released', finalizedAt: '2026-01-01T00:00:00.000Z' }),
    } });
    await svc.observe(admin, { accountId: 'acc-new', azureVmId: '/vm/A' });
    expect(repo.reactivate).toHaveBeenCalledWith(admin, 'obsE', expect.objectContaining({ accountId: 'acc-new' }));
  });

  it('re-observing a still-OPEN (cost-unavailable, not finalized) row is idempotent — NOT reset', async () => {
    const { svc, repo } = make({ repo: {
      findByInstanceId: jest.fn().mockResolvedValue({ _id: 'obsO', state: 'observed-cost-unavailable' }), // no finalizedAt
      getV1: jest.fn().mockResolvedValue({ v: 1, id: 'obsO', state: 'observed-cost-unavailable' }),
    } });
    const row = await svc.observe(admin, { accountId: 'acc1', azureVmId: '/vm/A' });
    expect(repo.reactivate).not.toHaveBeenCalled();
    expect(repo.create).not.toHaveBeenCalled();
    expect(row.id).toBe('obsO');
  });
});

describe('MtObserveService — release + cost honesty', () => {
  it('release 404 when the id is not in the caller org', async () => {
    const { svc } = make({ repo: { getV1: jest.fn().mockResolvedValue(null) } });
    await expect(svc.release(admin, 'nope')).rejects.toBeInstanceOf(NotFoundException);
  });
  it('release soft-finalizes (state released + finalizedAt) + audits', async () => {
    const { svc, repo, audit } = make({ repo: { getV1: jest.fn().mockResolvedValue({ v: 1, id: 'obs1', canonicalResourceId: '/vm/A' }) } });
    await svc.release(admin, 'obs1');
    expect(repo.patch).toHaveBeenCalledWith(admin, 'obs1', { state: 'released', finalizedAt: NOW });
    expect(audit.append).toHaveBeenCalledWith(admin, expect.objectContaining({ action: 'observe.release' }));
  });

  // A FINALIZED row short-circuits verifyAndReconcile (identity already closed) — the pure cost + honesty path. Its
  // cost set is [vm-compute, os-disk]; a finalized row's state must be PRESERVED (only lastCostAt updates).
  const costSet = [
    { resourceId: '/vm/A', kind: 'vm-compute', attachedFrom: NOW },
    { resourceId: '/disk/os', kind: 'os-disk', attachedFrom: NOW },
  ];
  const finalizedRow = { v: 1, id: 'obs1', accountId: 'acc1', canonicalResourceId: '/vm/A', vmInstanceId: 'uuid-A', attachedResources: costSet, observeStartAt: NOW, finalizedAt: NOW, state: 'released' };
  const bothPriced = { currency: 'USD', components: [{ resourceId: '/vm/A', kind: 'vm-compute', monthToDateUsd: 58.4 }, { resourceId: '/disk/os', kind: 'os-disk', monthToDateUsd: 6.1 }], totalMonthToDate: 64.5 };

  it('cost: GATE-D reader degrades to null total; a FINALIZED row keeps its released state (only lastCostAt updates)', async () => {
    const { svc, repo } = make({
      repo: { getV1: jest.fn().mockResolvedValue({ ...finalizedRow }) },
      cost: { costFor: jest.fn().mockRejectedValue(new ObserveGateDError()) },
    });
    const c = await svc.costOf(admin, 'obs1');
    expect(c.totalMonthToDate).toBeNull();
    expect(c.currency).toBeNull();
    // terminal state PRESERVED (codex round-2 MAJOR): patch must NOT set state on a finalized row
    expect(repo.patch).toHaveBeenCalledWith(admin, 'obs1', { lastCostAt: NOW });
  });

  it('cost: an explicit null component forces total null even if the ADAPTER returns a non-null total (MAJOR-2)', async () => {
    const { svc } = make({
      repo: { getV1: jest.fn().mockResolvedValue({ ...finalizedRow }) },
      cost: { costFor: jest.fn().mockResolvedValue({ currency: 'USD', components: [{ resourceId: '/vm/A', kind: 'vm-compute', monthToDateUsd: 58.4 }, { resourceId: '/disk/os', kind: 'os-disk', monthToDateUsd: null }], totalMonthToDate: 99 }) },
    });
    const c = await svc.costOf(admin, 'obs1');
    expect(c.totalMonthToDate).toBeNull();
  });

  it('cost: an OMITTED component (adapter drops VM-compute) forces total null + synthesizes the missing slice (codex round-2 BLOCKER)', async () => {
    const { svc } = make({
      repo: { getV1: jest.fn().mockResolvedValue({ ...finalizedRow }) },
      // adapter returns ONLY the disk (drops vm-compute) but a plausible total — must NOT laund­er into a short-sum.
      cost: { costFor: jest.fn().mockResolvedValue({ currency: 'USD', components: [{ resourceId: '/disk/os', kind: 'os-disk', monthToDateUsd: 6.1 }], totalMonthToDate: 6.1 }) },
    });
    const c = await svc.costOf(admin, 'obs1');
    expect(c.totalMonthToDate).toBeNull();
    const compute = c.components.find((x) => x.kind === 'vm-compute');
    expect(compute).toMatchObject({ resourceId: '/vm/A', monthToDateUsd: null }); // synthesized as unknown
  });

  it('cost: every sent resource priced → the real total', async () => {
    const { svc } = make({ repo: { getV1: jest.fn().mockResolvedValue({ ...finalizedRow }) }, cost: { costFor: jest.fn().mockResolvedValue(bothPriced) } });
    const c = await svc.costOf(admin, 'obs1');
    expect(c.totalMonthToDate).toBe(64.5);
  });

  it('cost: total is summed from the CANONICAL set — an EXTRA adapter component can never inflate it (codex round-3 BLOCKER)', async () => {
    const { svc } = make({
      repo: { getV1: jest.fn().mockResolvedValue({ ...finalizedRow }) },
      // adapter returns the two sent resources PLUS an unrelated $100 component and a padded aggregate total.
      cost: { costFor: jest.fn().mockResolvedValue({ currency: 'USD', components: [
        { resourceId: '/vm/A', kind: 'vm-compute', monthToDateUsd: 58.4 },
        { resourceId: '/disk/os', kind: 'os-disk', monthToDateUsd: 6.1 },
        { resourceId: '/snapshot/rogue', kind: 'os-disk', monthToDateUsd: 100 },
      ], totalMonthToDate: 164.5 }) },
    });
    const c = await svc.costOf(admin, 'obs1');
    expect(c.totalMonthToDate).toBe(64.5); // NOT 164.5 — the extra component is ignored
    expect(c.components).toHaveLength(2); // only the sent (canonical) set is reported
  });

  it('cost: a resource with MULTIPLE stored intervals (detach→reattach) is priced ONCE, no double-count (codex round-4 MAJOR)', async () => {
    const driftRow = { ...finalizedRow, attachedResources: [
      { resourceId: '/vm/A', kind: 'vm-compute', attachedFrom: NOW },
      { resourceId: '/disk/data', kind: 'data-disk', attachedFrom: '2026-01-01T00:00:00Z', attachedTo: '2026-01-05T00:00:00Z' }, // closed interval
      { resourceId: '/disk/data', kind: 'data-disk', attachedFrom: '2026-01-20T00:00:00Z' }, // reattached, open — SAME key
    ] };
    let sentCount = -1;
    const { svc } = make({
      repo: { getV1: jest.fn().mockResolvedValue(driftRow) },
      cost: { costFor: jest.fn().mockImplementation(({ resources }) => {
        sentCount = resources.length; // must be 2 unique (compute + data-disk), not 3
        return Promise.resolve({ currency: 'USD', components: resources.map((r: { resourceId: string; kind: string }) => ({ resourceId: r.resourceId, kind: r.kind, monthToDateUsd: r.kind === 'vm-compute' ? 58.4 : 12.3 })), totalMonthToDate: 70.7 });
      }) },
    });
    const c = await svc.costOf(admin, 'obs1');
    expect(sentCount).toBe(2); // deduped by (kind,resourceId) — the disk is sent once, not twice
    expect(c.components).toHaveLength(2);
    expect(c.totalMonthToDate).toBe(70.7); // 58.4 + 12.3 — the disk counted ONCE, not 12.3 twice
  });
});

describe('MtObserveService — identity re-verification before cost (codex C2 BLOCKER-2/3)', () => {
  const activeRow = { v: 1, id: 'obs1', accountId: 'acc1', canonicalResourceId: '/vm/A', vmInstanceId: 'uuid-A', attachedResources: [{ resourceId: '/vm/A', kind: 'vm-compute', attachedFrom: NOW }], observeStartAt: NOW, lastVerifiedMatchAt: NOW, state: 'observed-active' };

  it('a same-path RECREATE (different UUID) finalizes the row observed-not-found; cost never crosses identity', async () => {
    const { svc, repo } = make({
      repo: { getV1: jest.fn().mockResolvedValue({ ...activeRow }), patch: jest.fn().mockImplementation((_c, _id, set) => Promise.resolve({ ...activeRow, ...set })) },
      inventory: { resolveVm: jest.fn().mockResolvedValue({ canonicalResourceId: '/vm/A', vmInstanceId: 'uuid-DIFFERENT', name: 'A', size: 's', region: 'r', priorityAsSeen: 'on-demand', attached: [] }) },
    });
    await svc.costOf(admin, 'obs1');
    expect(repo.patch).toHaveBeenCalledWith(admin, 'obs1', { state: 'observed-not-found', finalizedAt: NOW });
  });

  it('a REVOKED exclusive scope finalizes the row at the REVOCATION instant, not the read time (codex round-5 MAJOR)', async () => {
    const REVOKED = '2026-07-10T09:00:00.000Z'; // exclusivity lost 15h before this cost read (NOW)
    const { svc, repo } = make({
      repo: { getV1: jest.fn().mockResolvedValue({ ...activeRow }), patch: jest.fn().mockImplementation((_c, _id, set) => Promise.resolve({ ...activeRow, ...set })) },
      accounts: { get: jest.fn().mockResolvedValue({ _id: 'acc1', subscriptionId: 's', observationScope: 'shared', observationScopeChangedAt: new Date(REVOKED) }) },
    });
    await svc.costOf(admin, 'obs1');
    // finalizedAt = the recorded revocation timestamp, NOT NOW — the shared-scope gap is never attributed
    expect(repo.patch).toHaveBeenCalledWith(admin, 'obs1', { state: 'released', finalizedAt: REVOKED });
  });

  it('GATE-D inventory (cannot verify identity) → cost unavailable, NOT attributed', async () => {
    const { svc } = make({
      repo: { getV1: jest.fn().mockResolvedValue({ ...activeRow }) },
      inventory: { resolveVm: jest.fn().mockRejectedValue(new ObserveGateDError()) },
    });
    const c = await svc.costOf(admin, 'obs1');
    expect(c.totalMonthToDate).toBeNull();
  });

  it('a matched identity with a DETACHED disk closes its interval + opens a NEW attachment (MAJOR-3)', async () => {
    const withDisk = { ...activeRow, attachedResources: [
      { resourceId: '/vm/A', kind: 'vm-compute', attachedFrom: NOW },
      { resourceId: '/disk/old', kind: 'data-disk', attachedFrom: NOW },
    ] };
    let saved: unknown;
    const { svc } = make({
      repo: { getV1: jest.fn().mockResolvedValue(withDisk), patch: jest.fn().mockImplementation((_c, _id, set) => { if (set.attachedResources) saved = set; return Promise.resolve({ ...withDisk, ...set }); }) },
      inventory: { resolveVm: jest.fn().mockResolvedValue({ canonicalResourceId: '/vm/A', vmInstanceId: 'uuid-A', name: 'A', size: 's', region: 'r', priorityAsSeen: 'on-demand', attached: [{ resourceId: '/disk/new', kind: 'data-disk' }] }) },
    });
    await svc.costOf(admin, 'obs1');
    const set = saved as { attachedResources: Array<{ resourceId: string; attachedTo?: string }> };
    const old = set.attachedResources.find((r) => r.resourceId === '/disk/old');
    const neu = set.attachedResources.find((r) => r.resourceId === '/disk/new');
    expect(old?.attachedTo).toBe(NOW); // detached → closed
    expect(neu).toMatchObject({ attachedFrom: NOW }); // newly attached → opened
    expect(neu?.attachedTo).toBeUndefined();
  });
});

describe('MtObserveService — discover', () => {
  it('filters out VMs already managed by this org or another org', async () => {
    const { svc } = make({ inventory: { listObservableVms: jest.fn().mockResolvedValue({ vms: [
      { v: 1, azureVmId: '/vm/A', vmInstanceId: 'a', name: 'A', size: 's', region: 'r', priorityAsSeen: 'on-demand', powerStateAsSeen: 'running', managedByThisOrg: false, managedByOtherOrg: false },
      { v: 1, azureVmId: '/vm/B', vmInstanceId: 'b', name: 'B', size: 's', region: 'r', priorityAsSeen: 'spot', powerStateAsSeen: 'running', managedByThisOrg: true, managedByOtherOrg: false },
      { v: 1, azureVmId: '/vm/C', vmInstanceId: 'c', name: 'C', size: 's', region: 'r', priorityAsSeen: 'on-demand', powerStateAsSeen: 'running', managedByThisOrg: false, managedByOtherOrg: true },
    ] }) } });
    const out = await svc.discover(admin, 'acc1');
    expect(out.candidates.map((c) => c.name)).toEqual(['A']);
  });

  it('GATE-D inventory → 503 (never a fabricated empty list)', async () => {
    const { svc } = make({ inventory: { listObservableVms: jest.fn().mockRejectedValue(new ObserveGateDError()) } });
    await expect(svc.discover(admin, 'acc1')).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});
