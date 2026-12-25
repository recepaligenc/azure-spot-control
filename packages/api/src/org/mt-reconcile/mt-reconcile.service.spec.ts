import { START_OPERATOR_ACTIONS } from '@idlezero/contracts';
import { BoxActivityRegistry } from '../mt-vms/box-activity-registry';
import { MtReconcileService } from './mt-reconcile.service';
import { ACTION_COOLDOWN_MS } from '../../reconcile-shared/reconcile-backoff';
import { MANAGED_BY_VALUE, TAG, type ManagedVm, type PowerState } from '../../azure/vm-tags';
import type { AccountDoc } from '../repos/accounts.repo';
import type { AccountRefV1, ManagedBoxV1, ManagedBoxRefV1, ProviderSeamFactory, VmLocatorV1, WorkerPowerPort } from '../../providers/provider-seam';
import { AzurePowerError } from '../../providers/azure/azure-power-control';
import type { OrgContext } from '../org.service';

const NONCE_A = 'n' + 'a'.repeat(24);
const NONCE_B = 'n' + 'b'.repeat(24);

function account(orgId: string, nonce: string, name = 'acct'): AccountDoc {
  return {
    _id: 'a-' + name, orgId, name, subscriptionId: 'sub-' + orgId, azureTenantId: 't', source: 'sp-secret',
    spClientId: 'c', spSecretEnc: 'enc', isDefault: true, spOrgNonce: nonce, createdAt: new Date(),
  } as AccountDoc;
}
const managed = (extra: Record<string, string> = {}) => ({ [TAG.managedBy]: MANAGED_BY_VALUE, ...extra });
function vm(name: string, tags: Record<string, string>, powerState: PowerState, priority: 'spot' | 'ondemand' | 'unknown' = 'spot'): ManagedVm {
  return { azureId: `/sub/rg/${name}`, name, resourceGroup: 'rg', region: 'eastus', size: 'D2s_v5', priority, powerState, tags };
}

/** Map the fake's `ManagedVm` → the rich `ManagedBoxV1` EXACTLY as the Azure adapter does (a behavior-preserving
 *  re-shape of the SAME read): `resourceId = vm.azureId` (the LIVE id, BLOCKER #1), `priority` mapped to the seam's
 *  spot/regular taxonomy, and the rich worker columns (name/rg/region/size/maxPrice/evictionPolicy) carried through.
 *  Returns null for a vanished/unmanaged VM (parity with `getManagedVm` returning null). */
function vmToBox(v: ManagedVm | null): ManagedBoxV1 | null {
  if (!v) return null;
  return {
    resourceId: v.azureId,
    powerState: v.powerState === 'deallocating' ? 'stopping' : v.powerState,
    priority: v.priority === 'spot' ? 'spot' : v.priority === 'ondemand' ? 'regular' : 'unknown', // exactly as the Azure adapter maps it
    rootDeviceType: 'managed-disk',
    tags: v.tags,
    name: v.name,
    resourceGroup: v.resourceGroup,
    region: v.region,
    size: v.size,
    maxPrice: v.maxPrice,
    evictionPolicy: v.evictionPolicy,
    coordinates: { group: v.resourceGroup, name: v.name },
    ...(v.vmId ? { instanceId: v.vmId } : {}), // exactly as the Azure adapter: absent when Azure returned none
    ...(v.zones ? { zones: v.zones } : {}),
    ...(v.createdAt ? { createdAt: v.createdAt } : {}),
  };
}

/** Build the worker with fakes; `world` maps subscriptionId → the VMs that account's Azure client lists. */
function harness(opts: {
  orgIds: string[];
  accountsByOrg: Record<string, AccountDoc[]>;
  vmsBySub: Record<string, ManagedVm[]>;
  // pre-existing mirror state by azureId (cooldown/backoff/eviction/quarantine + accountId for the quarantine sweep,
  // plus the storage/IP cost metadata the best-effort projection pass reads for idleRatePerHr)
  // `_id` is the MIRROR ROW id (distinct from the ARM azureId for a SaaS-created VM); the projection pass must key on
  // it (re-review MAJOR). When omitted the fixture defaults `_id = azureId` (the worker-discovered case).
  mirrors?: Record<string, { _id?: string; accountId?: string; size?: string; lastAction?: string | null; lastActionAt?: Date; startAcceptedAt?: Date | null; powerState?: string; spotStartFailures?: number; lastStartError?: string; evictedAt?: Date | null; quarantinedAt?: Date | null; quarantineReason?: string | null; quarantineVersion?: number; storageSyncedAt?: Date | null; osDiskSku?: string | null; osDiskGiB?: number | null; dataDiskSku?: string | null; dataDiskGiB?: number | null; dataDiskMixedSku?: boolean | null; dataDiskTierUnknown?: boolean | null; dataDiskSizeUnknown?: boolean | null; hasStaticIp?: boolean | null; name?: string; resourceGroup?: string; lastSeenAt?: Date; tagsJson?: Record<string, unknown>; deleting?: string; vmId?: string }>;
  /** F04-B: does the CONDITIONAL delete actually remove the row, or did its owner reclaim it first? */
  pendingDeleteWins?: boolean;
  sessionOk?: (ref: { subscriptionId: string }) => boolean;
  startThrows?: unknown; // make azure.start throw this (capacity/quota/forbidden) to exercise failure handling
  // ── best-effort projection-pass fakes (Wave 1) ──
  effectiveWorkload?: (vmId: string) => Promise<'interactive' | 'serving' | 'k8s'>; // the Wave-0 mt-idle port (or hang/throw)
  hourlyRate?: () => Promise<{ rate: number; currency: string } | null>; // Retail compute $/hr (or hang/throw)
  diskMonthly?: () => Promise<{ rate: number; currency: string } | null>; // Retail disk $/mo
  publicIpHourly?: () => Promise<{ rate: number; currency: string } | null>; // Retail static-IP $/hr
}) {
  // like the real upsert, the mirror CREATES a row the first time it sees a box (minimal: what the later fresh read needs)
  const sync = jest.fn(async (_ctx: { orgId: string }, azureId: string, doc: Record<string, unknown>) => {
    if (!mirrors[azureId]) mirrors[azureId] = { accountId: doc.accountId as string };
  });
  const start = jest.fn(async (_ref: unknown, _rg: string, _name: string) => undefined);
  const deallocate = jest.fn(async (_ref: unknown, _rg: string, _name: string) => undefined);
  const recordAction = jest.fn(async (_ctx: { orgId: string }, _azureId: string, _action: string, _at: Date) => undefined);
  const setEvicted = jest.fn(async (_ctx: { orgId: string }, _azureId: string, _at: Date | null) => undefined);
  // The quarantine writers behave like the real repo against the in-memory mirror: every marker write bumps the row's
  // `quarantineVersion`, and the worker's mark/clear are compare-and-set against the baseline version it was handed.
  // (A fake that ignored the version could not tell a guarded write from an unguarded one.)
  const bumpMarker = (m: { quarantinedAt?: Date | null; quarantineReason?: string | null; quarantineVersion?: number }, reason: string | null) => {
    m.quarantinedAt = reason === null ? null : new Date();
    m.quarantineReason = reason;
    m.quarantineVersion = (m.quarantineVersion ?? 0) + 1;
  };
  const snapshotQuarantineVersions = jest.fn(async (_ctx: { orgId: string }, accountId: string) =>
    new Map(Object.entries(mirrors).filter(([, m]) => m.accountId === accountId).map(([azureId, m]) => [azureId, m.quarantineVersion ?? 0] as [string, number])),
  );
  const markQuarantinedIfUnchanged = jest.fn(async (_ctx: { orgId: string }, azureId: string, reason: string, baseline: number) => {
    const m = mirrors[azureId];
    if (!m || m.quarantinedAt || (m.quarantineVersion ?? 0) !== baseline) return false;
    bumpMarker(m, reason);
    return true;
  });
  const clearQuarantineIfUnchanged = jest.fn(async (_ctx: { orgId: string }, azureId: string, baseline: number) => {
    const m = mirrors[azureId];
    if (!m || !m.quarantinedAt || (m.quarantineVersion ?? 0) !== baseline) return false;
    bumpMarker(m, null);
    return true;
  });
  const recordStartFailure = jest.fn(async (_ctx: { orgId: string }, _azureId: string, _cls: string, _failures: number, _at: Date) => undefined);
  const clearStartFailures = jest.fn(async (_ctx: { orgId: string }, _azureId: string) => undefined);
  const recordStartAccepted = jest.fn(async (_ctx: { orgId: string }, _azureId: string, _at: Date) => undefined);
  const clearStartAccepted = jest.fn(async (_ctx: { orgId: string }, _azureId: string) => undefined);
  const append = jest.fn(async (_ctx: { orgId: string }, _entry: { action: string; detail?: string; vmAzureId?: string }) => ({}));

  const startImpl = opts.startThrows ? async () => { throw opts.startThrows; } : start;
  // The underlying Azure-service spies the seam adapter delegates to (the SAME calls as the direct path). They key on
  // `subscriptionId` — the seam fake translates the secretless `AccountRefV1.accountScopeId` → `{subscriptionId}`
  // exactly as the real `accountRefV1ToAzureAccountRef` does, so the call-equivalence assertions stay faithful.
  const azure = {
    checkSession: jest.fn(async (ref: { subscriptionId: string }) => ({ ok: opts.sessionOk ? opts.sessionOk(ref) : true, error: 'token-error' })),
    listManagedVmRefsWithTags: jest.fn(async (ref: { subscriptionId: string }) =>
      (opts.vmsBySub[ref.subscriptionId] ?? []).map((v) => ({ azureId: v.azureId, name: v.name, resourceGroup: v.resourceGroup, tags: v.tags })),
    ),
    getManagedVm: jest.fn(async (ref: { subscriptionId: string }, _rg: string, name: string) =>
      (opts.vmsBySub[ref.subscriptionId] ?? []).find((v) => v.name === name) ?? null,
    ),
    start: jest.fn(startImpl), deallocate,
  };

  // ── THE FAKE PROVIDER SEAM (Step-5 rewire) ──────────────────────────────────────────────────────────────────
  // `forContext(ctx)` returns the ctx-bound seam set the real AzureSeamFactory does, but each method DELEGATES to the
  // `azure` spies above — so the existing assertions (the live re-gate reads, the start/deallocate power calls, the
  // session probe, the list+isolation gate) pin the SAME underlying Azure calls through the seam path (the
  // call-equivalence characterization). The credential mint/resolver is the adapter's internal concern — the fake
  // simply translates the secretless ref → the `{subscriptionId}` the spies key on (no decrypt in a unit fake).
  const sub = (ref: AccountRefV1) => ({ subscriptionId: ref.accountScopeId });
  // A spy on the INTENT-WRITE method the worker must NEVER call. The fake's `power` is a FULL `PowerControlV1`
  // (so it satisfies `ContextBoundSeams`), but the worker is injected only the narrow `WorkerPowerPort` which lacks
  // `casOverrideTag` — so this spy MUST record ZERO calls across a full pass (the read-only-on-intent evidence test).
  const casOverrideTag = jest.fn(async () => ({ written: true }));
  // a spy on the SCHEDULE intent-write the worker must NEVER call either (Wave 3) — records ZERO calls across a pass.
  const setScheduleTag = jest.fn(async () => undefined);
  const seams: ProviderSeamFactory<OrgContext> = {
    forContext: () => ({
      power: {
        async getManagedBox(ref: AccountRefV1, loc: VmLocatorV1): Promise<ManagedBoxV1 | null> {
          // delegate to the SAME getManagedVm spy keyed by the locator name (Azure's native (rg,name) call) — record
          // the identical [ref, rg, name] call the direct path made, then re-shape ManagedVm → the rich ManagedBoxV1.
          return vmToBox(await azure.getManagedVm(sub(ref), loc.groupOrName ?? 'rg', loc.name));
        },
        start: (ref: AccountRefV1, loc: VmLocatorV1) => azure.start(sub(ref), loc.groupOrName ?? 'rg', loc.name),
        stop: (ref: AccountRefV1, loc: VmLocatorV1) => deallocate(sub(ref), loc.groupOrName ?? 'rg', loc.name),
        casOverrideTag,
        // Wave 3 intent-write the worker must NEVER call either — the full PowerControlV1 carries it (so it satisfies
        // ContextBoundSeams), but the worker is injected only the narrow WorkerPowerPort which structurally lacks it.
        setScheduleTag,
        // W4 OBO delegated per-user methods — present on the full PowerControlV1 (satisfies ContextBoundSeams) but
        // ABSENT from the worker's WorkerPowerPort; they THROW so any accidental worker use fails loudly (T7).
        startAsUser: async () => { throw new Error('the worker must NEVER perform a delegated user op (T7)'); },
        stopAsUser: async () => { throw new Error('the worker must NEVER perform a delegated user op (T7)'); },
        casOverrideTagAsUser: async () => { throw new Error('the worker must NEVER perform a delegated user tag write (T7)'); },
      },
      inventory: {
        async listManagedBoxes(ref: AccountRefV1): Promise<ManagedBoxRefV1[]> {
          const refs = await azure.listManagedVmRefsWithTags(sub(ref));
          return refs.map((r) => ({ loc: { resourceId: r.azureId, name: r.name, groupOrName: r.resourceGroup }, name: r.name, tags: r.tags }));
        },
      },
      identity: {
        credentialFor: jest.fn(),
        async checkSession(ref: AccountRefV1): Promise<{ ok: boolean; reason?: string }> {
          const r = await azure.checkSession(sub(ref));
          return { ok: r.ok, reason: r.error };
        },
      },
      cost: { managedSliceMtd: jest.fn(), accountTotalMtd: jest.fn(), accountTotalForOrgMtd: jest.fn() },
    }),
  };

  const removeUnconditional = jest.fn(async () => true);
  const removeIfStillPendingCreate = jest.fn(async () => opts.pendingDeleteWins ?? true);
  const orgs = { listActiveOrgIds: jest.fn(async () => opts.orgIds) };
  const accountsRepo = { list: jest.fn(async (ctx: { orgId: string }) => opts.accountsByOrg[ctx.orgId] ?? []) };
  const mirrors = opts.mirrors ?? {};
  const vmsRepo = {
    // default `_id = azureId` (worker-discovered row) unless the fixture overrides it (the SaaS-created `_id='v…'` case).
    getByAzureId: jest.fn(async (_ctx: unknown, azureId: string) => (mirrors[azureId] ? { _id: mirrors[azureId]._id ?? azureId, azureId, ...mirrors[azureId] } : null)),
    listByAccount: jest.fn(async (_ctx: unknown, accountId: string) =>
      Object.entries(mirrors).filter(([, m]) => m.accountId === accountId).map(([azureId, m]) => ({ _id: m._id ?? azureId, azureId, ...m })),
    ),
    recordAction, setEvicted, snapshotQuarantineVersions, beginQuarantineObservation: jest.fn(async (ctx: { orgId: string }, accountId: string) => ({ token: 'test-observation', versions: await snapshotQuarantineVersions(ctx, accountId) })), markQuarantinedIfUnchanged, clearQuarantineIfUnchanged, recordStartFailure, clearStartFailures, recordStartAccepted, clearStartAccepted,
    // F04-B: both spellings are on the fake so a test can prove WHICH one the reaper reaches for. A gate outside
    // the path it claims to guard is not a gate, and the unconditional `remove` is exactly what must not be used.
    remove: removeUnconditional,
    removeIfStillPendingCreate,
    // LIFE-1: the worker reads the row FRESH (its delete fence) right before converging, and records the instance id
    get: jest.fn(async (_ctx: unknown, id: string) => {
      const hit = Object.entries(mirrors).find(([azureId, m]) => (m._id ?? azureId) === id);
      return hit ? { _id: id, azureId: hit[0], ...hit[1] } : null;
    }),
    recordInstanceId: jest.fn(async () => 'unchanged'),
    transferCreateIdentity: jest.fn(async () => true),
  };
  const auditRepo = { append };
  // The worker's two mirror paths (design §13.7): an existing row is UPDATED, a missing row is created by the fenced
  // insert. Both record on `sync` with the legacy (ctx, azureId, doc) shape so the assertions below read the same.
  const updateFromAzure = jest.fn(async (...a: unknown[]) => { await (sync as unknown as (...x: unknown[]) => unknown)(...a); return true; });
  const insertDiscoveredFromAzure = jest.fn(async (ctx: unknown, azureId: string, doc: unknown) => { await (sync as unknown as (...x: unknown[]) => unknown)(ctx, azureId, doc); return 'written' as const; });
  const vms = { syncFromAzure: sync, updateFromAzure, insertDiscoveredFromAzure };
  const ownership = { get: jest.fn(async () => null), sweepStale: jest.fn(async () => 0) };
  // withTransaction runs the body inline (the real atomicity is pinned against Mongo in box-operations-repo.e2e-spec.ts)
  const mongo = { isConnected: () => true, withTransaction: jest.fn(async (fn: (s: unknown) => Promise<unknown>) => fn('session-1')) };
  const scheduler = { doesExist: () => false, addInterval: jest.fn(), deleteInterval: jest.fn() };

  // ── best-effort projection-pass spies (Wave 1) — wired so a hang/throw in EITHER source is exercised ──
  const setProjectionMirror = jest.fn(async (_ctx: { orgId: string }, _id: string, _patch: Record<string, unknown>) => undefined);
  (vmsRepo as Record<string, unknown>).setProjectionMirror = setProjectionMirror;
  const getEffectiveWorkloadForMirror = jest.fn(opts.effectiveWorkload ?? (async () => 'interactive' as const));
  const idle = { getEffectiveWorkloadForMirror };
  const getHourlyRate = jest.fn(opts.hourlyRate ?? (async () => ({ rate: 0.5, currency: 'USD' })));
  const getDiskMonthly = jest.fn(opts.diskMonthly ?? (async () => ({ rate: 14.6, currency: 'USD' }))); // 14.6/mo ≈ $0.02/hr
  const getPublicIpHourly = jest.fn(opts.publicIpHourly ?? (async () => ({ rate: 0.005, currency: 'USD' })));
  const rates = { getHourlyRate, getDiskMonthly, getPublicIpHourly };

  const settingsRepo = { get: jest.fn(async () => null), set: jest.fn() };
  const connectionMetrics = { recordExpressInventory: jest.fn().mockResolvedValue(true) };
  const registry = new BoxActivityRegistry();
  const boxOps = { vmWasDeletedByApp: jest.fn(async () => false) };
  const heartbeatRepo = { getAll: jest.fn(async () => []), upsert: jest.fn(async () => undefined) };
  const svc = new MtReconcileService(mongo as never, orgs as never, accountsRepo as never, vmsRepo as never, auditRepo as never, vms as never, seams as never, scheduler as never, idle as never, rates as never, settingsRepo as never, { discovered: jest.fn() } as never, registry, boxOps as never, heartbeatRepo as never, ownership as never, connectionMetrics as never);
  return { svc, scheduler, registry, boxOps, heartbeatRepo, ownership, updateFromAzure, insertDiscoveredFromAzure, removeUnconditional, removeIfStillPendingCreate, sync, start: azure.start, deallocate, recordAction, setEvicted, snapshotQuarantineVersions, markQuarantinedIfUnchanged, clearQuarantineIfUnchanged, recordStartFailure, clearStartFailures, recordStartAccepted, clearStartAccepted, append, azure, seams, casOverrideTag, setScheduleTag, orgs, accountsRepo, vmsRepo, setProjectionMirror, getEffectiveWorkloadForMirror, getHourlyRate, getDiskMonthly, getPublicIpHourly, connectionMetrics };
}

describe('MtReconcileService — multi-tenant worker cut-over (per-org isolation + converge)', () => {
  it('records complete empty runtime inventory with the worker context and exact stored account', async () => {
    const acct = { ...account('oA', NONCE_A), source: 'express-app', credentialGeneration: 4, scopeRg: 'limited-rg' } as AccountDoc;
    const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: {} });
    h.azure.listManagedVmRefsWithTags.mockImplementation(async () => {
      expect(h.connectionMetrics.recordExpressInventory).not.toHaveBeenCalled();
      return [];
    });

    await h.svc.runOnce();

    expect(h.azure.listManagedVmRefsWithTags).toHaveBeenCalledTimes(1);
    expect(h.connectionMetrics.recordExpressInventory).toHaveBeenCalledTimes(1);
    expect(h.connectionMetrics.recordExpressInventory).toHaveBeenCalledWith({ userId: 'system:reconcile', orgId: 'oA', role: 'system:reconcile', subtreeIds: ['oA'] }, acct);
    expect(h.connectionMetrics.recordExpressInventory.mock.calls[0][1]).toBe(acct);
    expect(h.sync).not.toHaveBeenCalled();
    expect(h.svc.getStatus()).toMatchObject({ lastRunOk: true, accounts: 1, vms: 0 });
  });

  it('does not mark runtime inventory if enumeration rejects before completing', async () => {
    const acct = { ...account('oA', NONCE_A), source: 'express-app', credentialGeneration: 4 } as AccountDoc;
    const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: {} });
    h.azure.listManagedVmRefsWithTags.mockRejectedValueOnce(Object.assign(new Error('later page unavailable'), { statusCode: 503 }));

    await h.svc.runOnce();

    expect(h.azure.listManagedVmRefsWithTags).toHaveBeenCalledTimes(1);
    expect(h.connectionMetrics.recordExpressInventory).not.toHaveBeenCalled();
    expect(h.sync).not.toHaveBeenCalled();
    expect(h.svc.getStatus().lastRunOk).toBe(false);
  });

  it('mirrors a CLAIMED VM into the OWNING org and starts it per intent', async () => {
    const acct = account('oA', NONCE_A);
    const v = vm('spot-1', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'deallocated');
    const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] } });

    await h.svc.runOnce();

    // mirrored into org A's context (ctx.orgId derived from the iterated org, never a request — codex)
    expect(h.sync).toHaveBeenCalledTimes(1);
    const [ctx, azureId, doc] = h.sync.mock.calls[0];
    expect((ctx as { orgId: string }).orgId).toBe('oA');
    expect(azureId).toBe(v.azureId);
    expect(doc).toMatchObject({ accountId: acct._id, desiredState: 'running', powerState: 'deallocated' });
    // converged
    expect(h.start).toHaveBeenCalledTimes(1);
    expect(h.recordStartAccepted).toHaveBeenCalledWith(expect.objectContaining({ orgId: 'oA' }), v.azureId, expect.any(Date));
    expect(h.svc.getStatus()).toMatchObject({ lastRunOk: true, orgs: 1, accounts: 1, vms: 1 });
  });

  it('CAPABILITY §6: power DISABLED by admin → the VM is MIRRORED but NOT converged (worker enforcement)', async () => {
    const acct = { ...account('oA', NONCE_A), capabilityIntent: { power: false } } as AccountDoc;
    const v = vm('spot-1', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'deallocated');
    const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] } });

    await h.svc.runOnce();

    // visibility preserved — the VM is still mirrored (the disable stops POWER, not observation)
    expect(h.sync).toHaveBeenCalledTimes(1);
    // but the start/stop action is skipped — "disable power" actually stops the worker, not just a UI button
    expect(h.start).not.toHaveBeenCalled();
    expect(h.deallocate).not.toHaveBeenCalled();
    expect(h.recordAction).not.toHaveBeenCalled();
  });

  it('ISOLATION: a foreign-org VM in a shared subscription is NEVER mirrored or powered', async () => {
    const acct = account('oA', NONCE_A); // org A's worker
    const mine = vm('spot-mine', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'deallocated');
    const theirs = vm('spot-theirs', managed({ [TAG.spotOrg]: NONCE_B, [TAG.manualOverride]: 'run' }), 'deallocated'); // org B's VM, same sub
    const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [mine, theirs] } });

    await h.svc.runOnce();

    expect(h.sync).toHaveBeenCalledTimes(1); // only MINE
    expect(h.sync.mock.calls[0][1]).toBe(mine.azureId);
    expect(h.start).toHaveBeenCalledTimes(1);
    // the foreign VM was never even fresh-read for a power decision
    const reads = h.azure.getManagedVm.mock.calls.map((c) => c[2]);
    expect(reads).toContain('spot-mine');
    expect(reads).not.toContain('spot-theirs');
  });

  it('ISOLATION re-gate: a VM whose spotOrg tag CHANGED to another org between list and fresh read is dropped', async () => {
    const acct = account('oA', NONCE_A);
    // list snapshot tags it for A; the fresh getManagedVm returns it tagged for B → fail closed.
    const listSnapshot = vm('drift', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'deallocated');
    const fresh = vm('drift', managed({ [TAG.spotOrg]: NONCE_B, [TAG.manualOverride]: 'run' }), 'deallocated');
    const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [listSnapshot] } });
    h.azure.getManagedVm.mockResolvedValueOnce(fresh as never);

    await h.svc.runOnce();
    expect(h.sync).not.toHaveBeenCalled();
    expect(h.start).not.toHaveBeenCalled();
  });

  it('default intent (no override/schedule) deallocates a running VM', async () => {
    const acct = account('oA', NONCE_A);
    const v = vm('spot-run', managed({ [TAG.spotOrg]: NONCE_A }), 'running');
    const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] } });
    await h.svc.runOnce();
    expect(h.deallocate).toHaveBeenCalledTimes(1);
    expect(h.start).not.toHaveBeenCalled();
  });

  it('cooldown: does NOT re-issue the same action while it is still settling', async () => {
    const acct = account('oA', NONCE_A);
    const v = vm('spot-1', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'deallocated');
    const h = harness({
      orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] },
      mirrors: { [v.azureId]: { lastAction: 'start', lastActionAt: new Date(Date.now() - ACTION_COOLDOWN_MS / 2) } },
    });
    await h.svc.runOnce();
    expect(h.sync).toHaveBeenCalledTimes(1); // still mirrored
    expect(h.start).not.toHaveBeenCalled(); // but not re-issued
  });

  it('cooldown EXPIRED: re-issues the action', async () => {
    const acct = account('oA', NONCE_A);
    const v = vm('spot-1', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'deallocated');
    const h = harness({
      orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] },
      mirrors: { [v.azureId]: { lastAction: 'start', lastActionAt: new Date(Date.now() - ACTION_COOLDOWN_MS * 2) } },
    });
    await h.svc.runOnce();
    expect(h.start).toHaveBeenCalledTimes(1);
  });

  it('a session failure skips that account, surfaces a SAFE error, and keeps processing other orgs', async () => {
    const badAcct = account('oA', NONCE_A);
    const goodAcct = account('oB', NONCE_B);
    const vB = vm('spot-b', managed({ [TAG.spotOrg]: NONCE_B, [TAG.manualOverride]: 'run' }), 'deallocated');
    const h = harness({
      orgIds: ['oA', 'oB'],
      accountsByOrg: { oA: [badAcct], oB: [goodAcct] },
      vmsBySub: { 'sub-oB': [vB] },
      sessionOk: (ref) => ref.subscriptionId === 'sub-oB',
    });
    await h.svc.runOnce();
    const st = h.svc.getStatus();
    expect(st.lastRunOk).toBe(false);
    expect(st.errors).toEqual([expect.stringContaining('oA/acct')]);
    expect(st.errors[0]).not.toContain('enc'); // never leaks credential material
    expect(h.start).toHaveBeenCalledTimes(1); // org B still converged
  });

  it('BEYOND-SPOT C1: a managed ON-DEMAND VM IS now converged (scale-to-zero applies), just never evicted', async () => {
    // owner GATE-A 2026-07-10 relaxed spot-only: on-demand is a legitimate managed VM — the worker powers it
    // (manualOverride:run on a deallocated box → start), while eviction/maxPrice/capacity stay spot-only.
    const acct = account('oA', NONCE_A);
    const ondemand = vm('ondemand-1', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'deallocated', 'ondemand');
    const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [ondemand] } });
    await h.svc.runOnce();
    expect(h.sync).toHaveBeenCalledTimes(1); // mirrored for visibility
    expect(h.start).toHaveBeenCalledTimes(1); // AND converged — on-demand scales to zero like spot (C1)
    expect(h.setEvicted).not.toHaveBeenCalled(); // but eviction is spot-only — never tracked for on-demand
  });

  it('per-VM resilience: one VM failing does NOT skip the rest of the account', async () => {
    const acct = account('oA', NONCE_A);
    const bad = vm('bad', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'deallocated');
    const good = vm('good', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'deallocated');
    const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [bad, good] } });
    h.azure.getManagedVm.mockImplementationOnce(async () => { throw new Error('transient azure read'); }); // 'bad' fails first
    await h.svc.runOnce();
    expect(h.start).toHaveBeenCalledTimes(1); // 'good' still converged despite 'bad' throwing
    expect(h.svc.getStatus().lastRunOk).toBe(true); // a per-VM error is logged, not surfaced as an account failure
  });

  it('an ACCOUNT-WIDE auth failure (forbidden) aborts the account and surfaces ONCE, not per-VM', async () => {
    const acct = account('oA', NONCE_A);
    const v1 = vm('a1', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'deallocated');
    const v2 = vm('a2', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'deallocated');
    const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v1, v2] } });
    // session passes, but the per-VM read is forbidden (RBAC lost after checkSession) — same creds fail for every VM
    h.azure.getManagedVm.mockImplementation(async () => { throw Object.assign(new Error('AuthorizationFailed'), { statusCode: 403 }); });
    await h.svc.runOnce();
    const st = h.svc.getStatus();
    expect(st.errors).toHaveLength(1); // ONE account error, not one per VM
    expect(st.errors[0]).toContain('oA/acct');
    expect(h.start).not.toHaveBeenCalled();
  });

  // MID-PASS RBAC LOSS (codex review — behavior-preservation parity with the direct path). The seam's Azure adapter
  // maps a forbidden/auth_failed scoped READ → null (the per-request-consumer "not managed here" contract, NOT changed
  // here). For the WORKER that makes a null read of a JUST-CLAIMED box ambiguous: a genuine vanish (creds+role good) vs
  // an account-wide auth/AUTHZ loss after the list (creds revoked OR the role removed). The direct single-tenant worker
  // threw the raw 403 → account abort; the swallowing adapter does not. The worker re-probes with an AUTHORIZED re-list
  // (which does NOT swallow forbidden, so it exercises real RBAC, not just credential mint) on a null read.
  it('MID-PASS RBAC LOSS: a null fresh read + a forbidden AUTHORIZED re-list aborts the account ONCE (not a silent skip)', async () => {
    const acct = account('oA', NONCE_A);
    const v1 = vm('a1', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'deallocated');
    const v2 = vm('a2', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'deallocated');
    // session mints fine (the credential is valid); the up-front list succeeds; then the per-box read returns null (the
    // adapter swallowed a forbidden) and the AUTHORIZED re-list probe now throws 403 (the RBAC role was removed mid-pass
    // — a pure AUTHZ loss that a credential-mint checkSession would MISS, so the re-probe is the real-RBAC list, codex).
    let listCalls = 0;
    const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v1, v2] }, sessionOk: () => true });
    h.azure.getManagedVm.mockResolvedValue(null); // every fresh read swallowed to null (forbidden)
    h.azure.listManagedVmRefsWithTags.mockImplementation(async (_ref: { subscriptionId: string }) => {
      listCalls += 1;
      if (listCalls === 1) return [v1, v2].map((v) => ({ azureId: v.azureId, name: v.name, resourceGroup: v.resourceGroup, tags: v.tags })); // up-front list OK
      throw Object.assign(new Error('AuthorizationFailed'), { statusCode: 403 }); // the re-list probe sees the role removed
    });
    await h.svc.runOnce();
    const st = h.svc.getStatus();
    expect(st.errors).toHaveLength(1); // ONE account-abort error (auth_failed via the typed re-probe), not one-per-VM
    expect(st.errors[0]).toContain('oA/acct');
    expect(h.start).not.toHaveBeenCalled(); // no VM powered after the abort
    expect(h.sync).not.toHaveBeenCalled(); // nothing mirrored — the account aborted on the first null+forbidden-relist read
  });

  it('GENUINE VANISH: a null fresh read while the AUTHORIZED re-list still succeeds is skipped per-VM, NOT an account abort', async () => {
    const acct = account('oA', NONCE_A);
    const gone = vm('gone', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'deallocated'); // deleted between list+read
    const live = vm('live', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'deallocated');
    // The re-list probe still succeeds (creds+role valid) → the null read is a genuine vanish, a per-VM skip only.
    const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [gone, live] }, sessionOk: () => true });
    h.azure.getManagedVm.mockImplementation(async (_ref: unknown, _rg: string, name: string) => (name === 'gone' ? null : live)); // 'gone' vanished
    await h.svc.runOnce();
    expect(h.start).toHaveBeenCalledTimes(1); // 'live' still converged — a genuine vanish is a per-VM skip, not an abort
    expect(h.svc.getStatus().lastRunOk).toBe(true); // re-list succeeded ⇒ no account error
  });

  it('GENUINE VANISH (transient probe blip): a null read + a NON-AUTH re-list error is a per-VM skip, not a false abort', async () => {
    const acct = account('oA', NONCE_A);
    const gone = vm('gone', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'deallocated');
    const live = vm('live', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'deallocated');
    let listCalls = 0;
    const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [gone, live] }, sessionOk: () => true });
    h.azure.getManagedVm.mockImplementation(async (_ref: unknown, _rg: string, name: string) => (name === 'gone' ? null : live));
    h.azure.listManagedVmRefsWithTags.mockImplementation(async (_ref: { subscriptionId: string }) => {
      listCalls += 1;
      if (listCalls === 1) return [gone, live].map((v) => ({ azureId: v.azureId, name: v.name, resourceGroup: v.resourceGroup, tags: v.tags }));
      throw Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' }); // a NON-auth transient on the probe → NOT an authz signal
    });
    await h.svc.runOnce();
    expect(h.start).toHaveBeenCalledTimes(1); // a transient probe blip does NOT falsely abort — 'live' still converges
    expect(h.svc.getStatus().lastRunOk).toBe(true); // network ≠ forbidden/auth_failed ⇒ no account abort
  });

  it('defense-in-depth: an account whose orgId stamp disagrees with the iterated org is refused', async () => {
    const misrouted = account('oWRONG', NONCE_A); // physically in oA's collection but stamped oWRONG
    const v = vm('x', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'deallocated');
    const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [misrouted] }, vmsBySub: { 'sub-oWRONG': [v] } });
    await h.svc.runOnce();
    expect(h.sync).not.toHaveBeenCalled();
    expect(h.start).not.toHaveBeenCalled();
    expect(h.svc.getStatus().errors[0]).toContain('mismatch');
  });

  it('routes each org VM into its OWN collection (orgId derived from the iterated org, not a request)', async () => {
    const h = harness({
      orgIds: ['oA', 'oB'],
      accountsByOrg: { oA: [account('oA', NONCE_A)], oB: [account('oB', NONCE_B)] },
      vmsBySub: {
        'sub-oA': [vm('a1', managed({ [TAG.spotOrg]: NONCE_A }), 'deallocated')],
        'sub-oB': [vm('b1', managed({ [TAG.spotOrg]: NONCE_B }), 'deallocated')],
      },
    });
    await h.svc.runOnce();
    const routed = h.sync.mock.calls.map((c) => ({ orgId: (c[0] as { orgId: string }).orgId, azureId: c[1] }));
    expect(routed).toEqual(
      expect.arrayContaining([
        { orgId: 'oA', azureId: '/sub/rg/a1' },
        { orgId: 'oB', azureId: '/sub/rg/b1' },
      ]),
    );
  });

  describe('heartbeat / stall (§3.7 — is the loop advancing, not just last-run-ok)', () => {
    it('a clean pass sets lastSuccessAt and is not stalled', async () => {
      const acct = account('oA', NONCE_A);
      const v = vm('h1', managed({ [TAG.spotOrg]: NONCE_A }), 'deallocated');
      const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] } });
      await h.svc.runOnce();
      const st = h.svc.getStatus();
      expect(st.lastRunOk).toBe(true);
      expect(st.lastSuccessAt).not.toBeNull();
      expect(st.stalled).toBe(false); // a pass just completed
    });

    it('a failing pass leaves lastSuccessAt null (alive-but-failing is distinguishable from converging)', async () => {
      const acct = account('oA', NONCE_A);
      const v = vm('h2', managed({ [TAG.spotOrg]: NONCE_A }), 'deallocated');
      const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] }, sessionOk: () => false });
      await h.svc.runOnce();
      const st = h.svc.getStatus();
      expect(st.lastRunOk).toBe(false);
      expect(st.lastSuccessAt).toBeNull(); // no error-free pass yet
    });
  });

  describe('eviction tracking + capacity/quota backoff + quarantine (the ported follow-on)', () => {
    const capacityErr = new Error('AllocationFailed: capacity');
    const quotaErr = Object.assign(new Error('QuotaExceeded'), { code: 'QuotaExceeded' });

    it.each(['deallocated', 'stopped'] as const)(
      'does not infer eviction from running → %s without positive preemption evidence',
      async (powerState) => {
        const acct = account('oA', NONCE_A);
        const v = vm('e1', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), powerState);
        const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] }, mirrors: { [v.azureId]: { powerState: 'running' } } });
        await h.svc.runOnce();
        // External/tool stops, maintenance and host failures have the same power transition. Only the event
        // ingestion path can distinguish positive preemption evidence; the worker must still converge power.
        expect(h.setEvicted).not.toHaveBeenCalled();
        expect(h.append).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'evicted' }));
        expect(h.start).toHaveBeenCalled();
      },
    );

    /**
     * The worker's half of the ordering contract: the instant it hands the mirror must be WHEN IT READ the box,
     * not when it got round to writing. `expect.any(Date)` alone cannot tell those apart, and the difference is
     * the whole defect — a pass does real work between the read and the write, so stamping the write time claims
     * an observation is fresher than it is and lets it overwrite a fact recorded in that gap.
     *
     * Measured rather than asserted: a deliberate delay is introduced AFTER the live read, and the stamp must sit
     * on the read side of it.
     */
    it('orders eviction recovery by the instant it READ the running box (L04/ordering)', async () => {
      const acct = account('oA', NONCE_A);
      const v = vm('e9', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'running');
      const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] }, mirrors: { [v.azureId]: { powerState: 'deallocated', evictedAt: new Date('2026-06-20') } } });

      // The mirror update ALWAYS runs after the live read and before recovery. Delay that seam, rather than
      // a second mirror read (which a running/no-op pass never performs), and prove the delay really ran.
      const realUpdate = h.updateFromAzure.getMockImplementation()!;
      let updateFinishedAt = 0;
      h.updateFromAzure.mockImplementation(async (...args) => {
        await new Promise((resolve) => setTimeout(resolve, 60));
        const result = await realUpdate(...args);
        updateFinishedAt = Date.now();
        return result;
      });

      await h.svc.runOnce();

      expect(h.updateFromAzure).toHaveBeenCalledTimes(1);
      expect(updateFinishedAt).toBeGreaterThan(0);
      expect(h.setEvicted).toHaveBeenCalledWith(expect.anything(), v.azureId, null, expect.any(Date));
      const stamp = (h.setEvicted.mock.calls.at(-1) as unknown[])[3] as Date;
      // A write-time timestamp would be at or AFTER updateFinishedAt; the observation must precede it.
      expect(stamp.getTime()).toBeLessThan(updateFinishedAt);

    });

    it('preserves an event-confirmed eviction while the VM remains down, without another eviction audit', async () => {
      // M5's real-signal ingestion already stamped evictedAt while the mirror's last power read was `running`.
      // The worker does not own eviction detection: it must neither replace nor clear this confirmed marker
      // while the VM remains down, and must not append another eviction audit row.
      const acct = account('oA', NONCE_A);
      const v = vm('e3', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'deallocated');
      const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] }, mirrors: { [v.azureId]: { powerState: 'running', evictedAt: new Date('2026-06-29') } } });
      await h.svc.runOnce();
      expect(h.append).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'evicted' }));
      expect(h.setEvicted).not.toHaveBeenCalled();
    });

    it('RECOVERY: an open eviction clears + audits "recovered" when the VM is seen running again', async () => {
      const acct = account('oA', NONCE_A);
      const v = vm('e2', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'running');
      const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] }, mirrors: { [v.azureId]: { powerState: 'deallocated', evictedAt: new Date('2026-06-20'), spotStartFailures: 2, lastStartError: 'capacity' } } });
      await h.svc.runOnce();
      expect(h.setEvicted).toHaveBeenCalledWith(expect.anything(), v.azureId, null, expect.any(Date));
      expect(h.append).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'recovered' }));
      expect(h.clearStartFailures).toHaveBeenCalledWith(expect.anything(), v.azureId); // running ⇒ clear any stale streak
    });

    it('CAPACITY: a failed spot start bumps the streak (distinct from quota); blocks at threshold', async () => {
      const acct = account('oA', NONCE_A);
      const v = vm('c1', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'deallocated');
      // already 4 failures; threshold default 5 → this 5th failure audits 'capacity-blocked'
      const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] }, mirrors: { [v.azureId]: { spotStartFailures: 4 } }, startThrows: capacityErr });
      await h.svc.runOnce();
      expect(h.recordStartFailure).toHaveBeenCalledWith(expect.anything(), v.azureId, 'capacity', 5, expect.any(Date));
      expect(h.append).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'capacity-blocked' }));
      expect(h.recordAction).not.toHaveBeenCalled(); // a failed start does not arm the cooldown
    });

    it('QUOTA: a quota-blocked start is flagged immediately + DISTINCT from capacity (no streak bump)', async () => {
      const acct = account('oA', NONCE_A);
      const v = vm('q1', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'deallocated');
      const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] }, startThrows: quotaErr });
      await h.svc.runOnce();
      expect(h.recordStartFailure).toHaveBeenCalledWith(expect.anything(), v.azureId, 'quota', 0, expect.any(Date)); // streak NOT bumped
      expect(h.append).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'quota-blocked' }));
    });

    it('an ACCEPTED start keeps the prior failure on record as pending (recordStartAccepted), not cleared', async () => {
      const acct = account('oA', NONCE_A);
      const v = vm('s1', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'deallocated');
      // 5 prior capacity failures but the backoff window has elapsed (lastActionAt 1h ago) → start proceeds + succeeds
      const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] }, mirrors: { [v.azureId]: { spotStartFailures: 5, lastStartError: 'capacity', lastActionAt: new Date(Date.now() - 3_600_000) } } });
      await h.svc.runOnce();
      expect(h.start).toHaveBeenCalledTimes(1);
      expect(h.recordStartAccepted).toHaveBeenCalledWith(expect.anything(), v.azureId, expect.any(Date)); // accepted, outcome unknown
      expect(h.clearStartFailures).not.toHaveBeenCalled(); // the failure is NOT erased before the box is observed running
      expect(h.recordAction).not.toHaveBeenCalledWith(expect.anything(), v.azureId, 'start', expect.anything());
    });

    it('an accepted start that left the box down (cooldown over) is counted as a FAILED start under the class on record — no new start this pass', async () => {
      const acct = account('oA', NONCE_A);
      const v = vm('s2', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'deallocated');
      const fourMinutesAgo = new Date(Date.now() - 4 * 60_000); // outside the 3-minute cooldown
      const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] }, mirrors: { [v.azureId]: { lastStartError: 'capacity', spotStartFailures: 3, lastAction: 'start', lastActionAt: fourMinutesAgo, startAcceptedAt: fourMinutesAgo } } });
      await h.svc.runOnce();
      expect(h.recordStartFailure).toHaveBeenCalledWith(expect.anything(), v.azureId, 'capacity', 4, expect.any(Date));
      expect(h.append).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'power-failed', detail: 'start:accepted-not-running' }));
      expect(h.start).not.toHaveBeenCalled(); // the next tick runs the normal backoff gate on the new count
    });

    it("an accepted start that left the box down with NO class on record is counted as 'transient'", async () => {
      const acct = account('oA', NONCE_A);
      const v = vm('s2b', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'deallocated');
      const fourMinutesAgo = new Date(Date.now() - 4 * 60_000);
      const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] }, mirrors: { [v.azureId]: { spotStartFailures: 0, lastAction: 'start', lastActionAt: fourMinutesAgo, startAcceptedAt: fourMinutesAgo } } });
      await h.svc.runOnce();
      expect(h.recordStartFailure).toHaveBeenCalledWith(expect.anything(), v.azureId, 'transient', 1, expect.any(Date));
      expect(h.start).not.toHaveBeenCalled();
    });

    it('an accepted start still inside the cooldown is left alone (neither failed nor re-issued)', async () => {
      const acct = account('oA', NONCE_A);
      const v = vm('s2c', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'deallocated');
      const oneMinuteAgo = new Date(Date.now() - 60_000);
      const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] }, mirrors: { [v.azureId]: { lastStartError: 'capacity', spotStartFailures: 3, lastAction: 'start', lastActionAt: oneMinuteAgo, startAcceptedAt: oneMinuteAgo } } });
      await h.svc.runOnce();
      expect(h.recordStartFailure).not.toHaveBeenCalled();
      expect(h.start).not.toHaveBeenCalled();
    });

    it('accepted start then manual stop: the stop is recorded as a deallocate action (which nulls startAcceptedAt in the repo)', async () => {
      const acct = account('oA', NONCE_A);
      const v = vm('s2d', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'stop' }), 'running');
      const fourMinutesAgo = new Date(Date.now() - 4 * 60_000);
      const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] }, mirrors: { [v.azureId]: { lastAction: 'start', lastActionAt: fourMinutesAgo, startAcceptedAt: fourMinutesAgo } } });
      await h.svc.runOnce();
      expect(h.deallocate).toHaveBeenCalledTimes(1);
      expect(h.recordAction).toHaveBeenCalledWith(expect.anything(), v.azureId, 'deallocate', expect.any(Date));
      expect(h.recordStartFailure).not.toHaveBeenCalled();
    });

    it('an observed running clears a pending accepted start with no prior failure', async () => {
      const acct = account('oA', NONCE_A);
      const v = vm('s3', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'running');
      const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] }, mirrors: { [v.azureId]: { powerState: 'deallocated', startAcceptedAt: new Date(), spotStartFailures: 0 } } });
      await h.svc.runOnce();
      expect(h.clearStartFailures).toHaveBeenCalledWith(expect.anything(), v.azureId);
    });

    it('a stale accepted-start marker is cleared when the box no longer wants to run (desired stopped while still down)', async () => {
      const acct = account('oA', NONCE_A);
      const v = vm('s2e', managed({ [TAG.spotOrg]: NONCE_A }), 'deallocated'); // no override, no schedule ⇒ desired stopped
      const now = new Date();
      const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] }, mirrors: { [v.azureId]: { startAcceptedAt: now, lastAction: 'start', lastActionAt: now } } });
      await h.svc.runOnce();
      expect(h.clearStartAccepted).toHaveBeenCalledWith(expect.anything(), v.azureId);
      expect(h.recordStartFailure).not.toHaveBeenCalled();
      expect(h.start).not.toHaveBeenCalled();
    });

    it('5 transient bumps then a capacity failure audits capacity-blocked on entering the state', async () => {
      const acct = account('oA', NONCE_A);
      const v = vm('s5a', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'deallocated');
      const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] }, mirrors: { [v.azureId]: { lastStartError: 'transient', spotStartFailures: 5, lastActionAt: new Date(Date.now() - 3_600_000) } }, startThrows: capacityErr });
      await h.svc.runOnce();
      expect(h.recordStartFailure).toHaveBeenCalledWith(expect.anything(), v.azureId, 'capacity', 6, expect.any(Date));
      expect(h.append).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'capacity-blocked' }));
    });

    it('accepted-not-running with capacity on record goes through the threshold audit at the 5th count', async () => {
      const acct = account('oA', NONCE_A);
      const v = vm('s5b', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'deallocated');
      const fourMinutesAgo = new Date(Date.now() - 4 * 60_000);
      const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] }, mirrors: { [v.azureId]: { lastStartError: 'capacity', spotStartFailures: 4, lastAction: 'start', lastActionAt: fourMinutesAgo, startAcceptedAt: fourMinutesAgo } } });
      await h.svc.runOnce();
      expect(h.recordStartFailure).toHaveBeenCalledWith(expect.anything(), v.azureId, 'capacity', 5, expect.any(Date));
      expect(h.append).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'capacity-blocked' }));
      expect(h.append).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'power-failed', detail: 'start:accepted-not-running' }));
      expect(h.start).not.toHaveBeenCalled();
    });

    it('a NETWORK start failure keeps an operator-action class already on record (quota) and bumps the count', async () => {
      const acct = account('oA', NONCE_A);
      const v = vm('s4', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'deallocated');
      const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] }, mirrors: { [v.azureId]: { lastStartError: 'quota', spotStartFailures: 0 } }, startThrows: new AzurePowerError('network', 'start', 'Azure operation failed') });
      await h.svc.runOnce();
      // a network blip must not hide an operator-action reason already on record
      expect(h.recordStartFailure).toHaveBeenCalledWith(expect.anything(), v.azureId, 'quota', 1, expect.any(Date));
    });

    it('a NETWORK start failure on a SPOT box also keeps a recorded capacity class (count bumped)', async () => {
      const acct = account('oA', NONCE_A);
      const v = vm('s4b', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'deallocated');
      const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] }, mirrors: { [v.azureId]: { lastStartError: 'capacity', spotStartFailures: 2, lastActionAt: new Date(Date.now() - 3_600_000) } }, startThrows: new AzurePowerError('network', 'start', 'Azure operation failed') });
      await h.svc.runOnce();
      expect(h.recordStartFailure).toHaveBeenCalledWith(expect.anything(), v.azureId, 'capacity', 3, expect.any(Date));
    });

    it("a NETWORK start failure on an ON-DEMAND box drops a spot-only class (spot_price_too_low) and records 'transient'", async () => {
      const acct = account('oA', NONCE_A);
      const v = vm('s4c', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'deallocated', 'ondemand');
      const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] }, mirrors: { [v.azureId]: { lastStartError: 'spot_price_too_low', spotStartFailures: 0, lastActionAt: new Date(Date.now() - 3_600_000) } }, startThrows: new AzurePowerError('network', 'start', 'Azure operation failed') });
      await h.svc.runOnce();
      expect(h.recordStartFailure).toHaveBeenCalledWith(expect.anything(), v.azureId, 'transient', 1, expect.any(Date));
    });

    it.each(Object.keys(START_OPERATOR_ACTIONS).flatMap(cls => ['spot', 'ondemand'].map(priority => [cls, priority] as const)))('records %s for %s without increasing capacity failures, then suppresses fast retries', async (cls, priority) => {
      const acct = account('oA', NONCE_A);
      const v = vm('operator', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'deallocated', priority as 'spot' | 'ondemand');
      const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] }, startThrows: new AzurePowerError(cls as never, 'start', 'safe') });
      await h.svc.runOnce();
      expect(h.recordStartFailure).toHaveBeenCalledWith(expect.anything(), v.azureId, cls, 0, expect.any(Date));
      const blocked = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] }, mirrors: { [v.azureId]: { lastStartError: cls, spotStartFailures: 0, lastActionAt: new Date() } } });
      await blocked.svc.runOnce();
      expect(blocked.start).not.toHaveBeenCalled();
    });

    it('BACKOFF: a VM inside its capacity backoff window is NOT re-tried this pass', async () => {
      const acct = account('oA', NONCE_A);
      const v = vm('b1', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'deallocated');
      // 2 capacity failures, last attempt just now → inside the (2m) window → skip the start
      const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] }, mirrors: { [v.azureId]: { lastStartError: 'capacity', spotStartFailures: 2, lastActionAt: new Date() } } });
      await h.svc.runOnce();
      expect(h.start).not.toHaveBeenCalled();
    });

    it('EXTERNAL-RESIZE: a live SKU differing from the mirror is audited (read-only), not on first sighting', async () => {
      const acct = account('oA', NONCE_A);
      const v = vm('r1', managed({ [TAG.spotOrg]: NONCE_A }), 'running'); // running, default intent stopped → deallocate
      // mirror has the OLD size → an external resize happened outside the tool
      const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] }, mirrors: { [v.azureId]: { accountId: acct._id, size: 'D2s_v5_OLD', powerState: 'running' } } });
      await h.svc.runOnce();
      expect(h.append).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'external-resize', vmAzureId: v.azureId }));
      expect(h.deallocate).toHaveBeenCalledTimes(1); // read-only detection: power still converges per intent, the resize is NOT undone
    });

    it('EXTERNAL-RESIZE: NOT flagged on the first sighting (no prior mirror) or when the SKU is unchanged', async () => {
      const acct = account('oA', NONCE_A);
      const fresh = vm('r2', managed({ [TAG.spotOrg]: NONCE_A }), 'deallocated'); // no prior mirror
      const same = vm('r3', managed({ [TAG.spotOrg]: NONCE_A }), 'deallocated');
      const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [fresh, same] }, mirrors: { [same.azureId]: { accountId: acct._id, size: 'D2s_v5' } } });
      await h.svc.runOnce();
      expect(h.append).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'external-resize' }));
    });

    it('QUARANTINE: a mirrored VM no longer in the org claimed set is flagged + audited (pending rows excluded)', async () => {
      const acct = account('oA', NONCE_A);
      const live = vm('live', managed({ [TAG.spotOrg]: NONCE_A }), 'deallocated');
      const goneId = '/sub/rg/gone';
      const pendingId = 'pending:v123';
      const h = harness({
        orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [live] },
        mirrors: {
          [live.azureId]: { accountId: acct._id, powerState: 'deallocated' }, // still live → not quarantined
          [goneId]: { accountId: acct._id, powerState: 'deallocated' }, // left the set → quarantine
          [pendingId]: { accountId: acct._id, powerState: 'creating' }, // a reservation → NOT a candidate
        },
      });
      await h.svc.runOnce();
      expect(h.markQuarantinedIfUnchanged).toHaveBeenCalledTimes(1);
      expect(h.markQuarantinedIfUnchanged).toHaveBeenCalledWith(expect.anything(), goneId, expect.any(String), 0, 'test-observation');
      // (the repo has no unconditional marker writer any more, so the type system guarantees the worker cannot write one)
      expect(h.append).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'vm-left-management', vmAzureId: goneId }));
    });

    describe('QUARANTINE REASON — what the operator is told about a box that left the claimed set', () => {
      const acct = account('oA', NONCE_A);
      const goneId = '/sub/rg/gone';
      const setup = () => harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [] }, mirrors: { [goneId]: { accountId: acct._id, powerState: 'deallocated', name: 'gone', resourceGroup: 'rg' } } });

      it('the read finds no managed VM → not-found, never "deleted" (deleted, untagged and unreadable look the same to it)', async () => {
        const h = setup(); // the default probe finds nothing for `gone`
        await h.svc.runOnce();
        expect(h.markQuarantinedIfUnchanged).toHaveBeenCalledWith(expect.anything(), goneId, 'not-found', 0, 'test-observation');
        // the audit row — what the box Timeline shows — says it in words, never the code (R3-2)
        expect(h.append).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'vm-left-management', detail: 'left management: not found — deleted, untagged or no longer readable' }));
      });

      it('the VM is still marked by the app but outside this org\'s claim → tag-drift', async () => {
        const h = setup();
        h.azure.getManagedVm.mockResolvedValueOnce(vm('gone', managed({}), 'deallocated'));
        await h.svc.runOnce();
        expect(h.markQuarantinedIfUnchanged).toHaveBeenCalledWith(expect.anything(), goneId, 'tag-drift', 0, 'test-observation');
      });

      it('the probe reads with the MIRROR ROW\'s name and resource group — a full ARM id is never re-parsed', async () => {
        const armId = '/subscriptions/sub-oA/resourceGroups/Box-RG/providers/Microsoft.Compute/virtualMachines/gone';
        const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [] }, mirrors: { [armId]: { accountId: acct._id, powerState: 'deallocated', name: 'gone', resourceGroup: 'Box-RG' } } });
        await h.svc.runOnce();
        expect(h.azure.getManagedVm).toHaveBeenCalledWith(expect.anything(), 'Box-RG', 'gone'); // not 'Microsoft.Compute'
      });

      it('a mirror row with no name cannot be probed → unknown, never a guess', async () => {
        const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [] }, mirrors: { [goneId]: { accountId: acct._id, powerState: 'deallocated' } } });
        await h.svc.runOnce();
        expect(h.markQuarantinedIfUnchanged).toHaveBeenCalledWith(expect.anything(), goneId, 'unknown', 0, 'test-observation');
        expect(h.azure.getManagedVm).not.toHaveBeenCalled();
      });

      it('the probe itself FAILS → unknown, never a guessed tag-drift', async () => {
        const h = setup();
        h.azure.getManagedVm.mockRejectedValueOnce(new Error('ARM throttled'));
        await h.svc.runOnce();
        expect(h.markQuarantinedIfUnchanged).toHaveBeenCalledWith(expect.anything(), goneId, 'unknown', 0, 'test-observation');
      });
    });

    describe('QUARANTINE CAS — a decision is applied only if no one changed the marker since the observation it rests on', () => {
      const acct = account('oA', NONCE_A);
      const goneId = '/sub/rg/gone';
      type MirrorRow = { accountId: string; powerState: string; name: string; resourceGroup: string; quarantinedAt?: Date | null; quarantineReason?: string | null; quarantineVersion?: number };
      const row = (extra: Partial<MirrorRow> = {}): MirrorRow => ({ accountId: acct._id, powerState: 'deallocated', name: 'gone', resourceGroup: 'rg', ...extra });
      /** Run `afterList` at the moment the provider list resolves: i.e. AFTER the baseline was read, BEFORE detectQuarantine. */
      const withListHook = (h: ReturnType<typeof harness>, vmsInList: ManagedVm[], afterList: () => void) => {
        h.azure.listManagedVmRefsWithTags.mockImplementation(async () => {
          const refs = vmsInList.map((v) => ({ azureId: v.azureId, name: v.name, resourceGroup: v.resourceGroup, tags: v.tags }));
          afterList();
          return refs;
        });
      };

      it('(i) a RE-ADOPT landing between the baseline and detectQuarantine is NOT re-quarantined, and no false "left management" is audited', async () => {
        const mirrors = { [goneId]: row({ quarantinedAt: new Date('2026-10-20T10:00:00Z'), quarantineReason: 'tag-drift', quarantineVersion: 1 }) };
        const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [] }, mirrors });
        // the list (taken while the box was still quarantined) does not contain the box; the admin re-adopts right after it
        // production's concurrent writer is version-checked: the admin's clear carries the row's then-current version (1)
        let readopt: Promise<boolean> | undefined;
        withListHook(h, [], () => { readopt = h.clearQuarantineIfUnchanged({ orgId: 'oA' }, goneId, mirrors[goneId].quarantineVersion ?? 0); });
        await h.svc.runOnce();
        expect(await readopt).toBe(true); // the concurrent clear really applied (row version moved 1 -> 2)
        expect(mirrors[goneId].quarantineVersion).toBe(2);
        expect(h.markQuarantinedIfUnchanged).toHaveBeenCalledWith(expect.anything(), goneId, expect.any(String), 1, 'test-observation'); // it tried, with the baseline it read
        expect(mirrors[goneId].quarantinedAt).toBeNull(); // the repaired box stays repaired
        expect(h.append).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'vm-left-management' }));
      });

      it('(ii) ordinary drift still marks the box and audits it exactly once', async () => {
        const mirrors = { [goneId]: row() };
        const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [] }, mirrors });
        await h.svc.runOnce();
        expect(mirrors[goneId].quarantinedAt).toBeInstanceOf(Date);
        expect(mirrors[goneId].quarantineVersion).toBe(1); // the CAS write bumped the version like any marker write
        expect(h.append.mock.calls.filter(([, e]) => (e as { action: string }).action === 'vm-left-management')).toHaveLength(1);
      });

      it('(iii) a row created AFTER the snapshot is not judged this pass', async () => {
        const mirrors: Record<string, MirrorRow> = {};
        const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [] }, mirrors });
        withListHook(h, [], () => { mirrors[goneId] = row(); }); // appears after the baseline was read, absent from the list
        await h.svc.runOnce();
        expect(h.markQuarantinedIfUnchanged).not.toHaveBeenCalled();
        expect(mirrors[goneId].quarantinedAt ?? null).toBeNull();
        expect(h.append).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'vm-left-management' }));
      });

      it('(iv) a stale "live" observation does not clear a marker set AFTER the snapshot, and audits nothing', async () => {
        const v = vm('live', managed({ [TAG.spotOrg]: NONCE_A }), 'deallocated');
        const mirrors = { [v.azureId]: row({ name: 'live' }) };
        const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] }, mirrors });
        // the list sees the box as claimed; before the sweep runs, someone else quarantines it
        // production's concurrent writer is version-checked: the other quarantine carries the row's then-current version (0)
        let concurrentMark: Promise<boolean> | undefined;
        withListHook(h, [v], () => { concurrentMark = h.markQuarantinedIfUnchanged({ orgId: 'oA' }, v.azureId, 'tag-drift', mirrors[v.azureId].quarantineVersion ?? 0); });
        await h.svc.runOnce();
        expect(await concurrentMark).toBe(true); // the concurrent mark really applied (row version moved 0 -> 1)
        expect(mirrors[v.azureId].quarantineVersion).toBe(1);
        expect(h.clearQuarantineIfUnchanged).toHaveBeenCalledWith(expect.anything(), v.azureId, 0, undefined, 'test-observation');
        expect(mirrors[v.azureId].quarantinedAt).toBeInstanceOf(Date); // the newer marker survives the stale observation
        expect(h.append).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'unquarantined' }));
      });

      it('(v) the baseline is read BEFORE the provider list is taken', async () => {
        const order: string[] = [];
        const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [] }, mirrors: { [goneId]: row() } });
        h.snapshotQuarantineVersions.mockImplementationOnce(async () => { order.push('baseline'); return new Map([[goneId, 0]]); });
        withListHook(h, [], () => { order.push('list'); });
        await h.svc.runOnce();
        expect(order).toEqual(['baseline', 'list']);
      });
    });
  });

  // ── STEP-5 SEAM-REWIRE GUARANTEES (seam-rewire-DESIGN §3, §4) ───────────────────────────────────────────────
  describe('READ-ONLY ON INTENT (§4 — the tsc TYPE boundary + the call-count evidence)', () => {
    it('the worker NEVER calls casOverrideTag across a full pass (start, stop, recovery, quarantine)', async () => {
      // a pass that exercises EVERY mutation branch: a start (run intent), a deallocate (default intent), an
      // confirmed-eviction recovery and a quarantine — none of which may EVER write the intent override tag.
      const acct = account('oA', NONCE_A);
      const toStart = vm('s', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'deallocated');
      const toStop = vm('d', managed({ [TAG.spotOrg]: NONCE_A }), 'running'); // default intent → deallocate
      const recovering = vm('e', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'running');
      const h = harness({
        orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [toStart, toStop, recovering] },
        mirrors: {
          [recovering.azureId]: { accountId: acct._id, powerState: 'deallocated', evictedAt: new Date('2026-06-20') },
          ['/sub/rg/gone']: { accountId: acct._id, powerState: 'deallocated' }, // left the set ⇒ quarantine
        },
      });
      await h.svc.runOnce();
      // the converge ran (mutating power) AND recovery/quarantine bookkeeping fired — yet ZERO intent-tag writes.
      expect(h.start).toHaveBeenCalled();
      expect(h.deallocate).toHaveBeenCalled();
      expect(h.setEvicted).toHaveBeenCalled();
      expect(h.markQuarantinedIfUnchanged).toHaveBeenCalled();
      expect(h.casOverrideTag).toHaveBeenCalledTimes(0); // the §4 invariant: never a worker intent write
      expect(h.setScheduleTag).toHaveBeenCalledTimes(0); // Wave 3: nor the schedule intent write — both are excluded
    });

    it('W4 CORE INVARIANT (§1, T7): the worker reconciles IDENTICALLY with AUTH_OBO_ENABLED on OR off — it never sees OBO', async () => {
      // The 24/7 autonomous worker uses the WORKLOAD identity and must be ENTIRELY UNAFFECTED whether OBO is available
      // or not. It is not even injected the OBO service (MtReconcileService's ctor takes no OBO dep — the module never
      // imports OboModule), so the flag cannot change its behavior. Prove it: the SAME pass, flag on vs off, converges
      // the SAME power with ZERO intent writes either way (a background op never touches a user-delegated path, T7).
      const runPass = async () => {
        const acct = account('oA', NONCE_A);
        const toStart = vm('s', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'deallocated');
        const toStop = vm('d', managed({ [TAG.spotOrg]: NONCE_A }), 'running');
        const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [toStart, toStop] } });
        await h.svc.runOnce();
        return { started: h.start.mock.calls.length, stopped: h.deallocate.mock.calls.length, intentWrites: h.casOverrideTag.mock.calls.length };
      };
      delete process.env.AUTH_OBO_ENABLED;
      const off = await runPass();
      process.env.AUTH_OBO_ENABLED = '1';
      try {
        const on = await runPass();
        expect(on).toEqual(off); // byte-identical converge — OBO does not touch the worker
        expect(on.intentWrites).toBe(0); // and still read-only on intent regardless of the flag
        expect(on.started).toBeGreaterThan(0); // the worker DID converge (started the run-intent box) with OBO on
      } finally {
        delete process.env.AUTH_OBO_ENABLED;
      }
    });

    it('the worker dependency TYPE (WorkerPowerPort) structurally lacks casOverrideTag AND setScheduleTag (compile-time gate)', () => {
      // The durable gate is the TYPE, not this assertion: `WorkerPowerPort = Pick<PowerControlV1,'getManagedBox'|
      // 'start'|'stop'> & InventoryV1` has NO `casOverrideTag`/`setScheduleTag` key, so a worker line calling either
      // fails `tsc`. This characterization pins that structurally — neither intent write is a WorkerPowerPort key.
      type HasCas = 'casOverrideTag' extends keyof WorkerPowerPort ? true : false;
      const casIsAbsent: HasCas extends false ? true : false = true;
      expect(casIsAbsent).toBe(true);
      type HasSetSchedule = 'setScheduleTag' extends keyof WorkerPowerPort ? true : false;
      const setScheduleIsAbsent: HasSetSchedule extends false ? true : false = true;
      expect(setScheduleIsAbsent).toBe(true);
      // the composed port carries exactly the four read/converge/list methods.
      const keys: Array<keyof WorkerPowerPort> = ['getManagedBox', 'start', 'stop', 'listManagedBoxes'];
      expect(keys).not.toContain('casOverrideTag' as never);
      expect(keys).not.toContain('setScheduleTag' as never);
      // tsc-ENFORCED: accessing EITHER intent write on a WorkerPowerPort is a COMPILE error. Each `@ts-expect-error`
      // below FAILS the build if its error ever disappears (i.e. someone widened the worker port to expose the
      // write). They live in NEVER-INVOKED closures so tsc still checks the body, but nothing is dereferenced at run.
      const _compileGate = (port: WorkerPowerPort): unknown =>
        // @ts-expect-error casOverrideTag is structurally absent from WorkerPowerPort — a worker intent write cannot compile
        port.casOverrideTag;
      const _compileGateSchedule = (port: WorkerPowerPort): unknown =>
        // @ts-expect-error setScheduleTag is structurally absent from WorkerPowerPort — a worker schedule write cannot compile
        port.setScheduleTag;
      // W4 OBO (T7): the delegated per-user methods MUST be structurally absent too — a background/worker op accepting
      // a user-delegated credential is the exact T7 breach. tsc-ENFORCED: accessing them on a WorkerPowerPort fails.
      type HasStartAsUser = 'startAsUser' extends keyof WorkerPowerPort ? true : false;
      const startAsUserAbsent: HasStartAsUser extends false ? true : false = true;
      expect(startAsUserAbsent).toBe(true);
      const _compileGateAsUser = (port: WorkerPowerPort): unknown =>
        // @ts-expect-error startAsUser is structurally absent from WorkerPowerPort — a worker delegated user op cannot compile
        port.startAsUser;
      expect(typeof _compileGate).toBe('function'); // referenced so it isn't an unused-var lint error
      expect(typeof _compileGateSchedule).toBe('function');
      expect(typeof _compileGateAsUser).toBe('function');
    });

    it('W4 T7 (codex): the worker is injected a WorkerSeamFactory whose .power lacks EVERY delegated user op — a tsc gate on the WHOLE seam, not just a narrowing convention', () => {
      // The worker injects `WorkerSeamFactory` (not `ProviderSeamFactory`), so `forContext(ctx).power` is a
      // `WorkerPowerPort` — the full `PowerControlV1` (with the *-AsUser methods) is NEVER bound to a worker-reachable
      // name. Pin it: a WorkerContextBoundSeams.power has no delegated methods, and no `cost` seam either.
      type WorkerPower = import('../../providers/provider-seam').WorkerContextBoundSeams['power'];
      type PowerHasStartAsUser = 'startAsUser' extends keyof WorkerPower ? true : false;
      const noDelegatedOnWorkerSeam: PowerHasStartAsUser extends false ? true : false = true;
      expect(noDelegatedOnWorkerSeam).toBe(true);
      type HasCost = 'cost' extends keyof import('../../providers/provider-seam').WorkerContextBoundSeams ? true : false;
      const noCostOnWorkerSeam: HasCost extends false ? true : false = true;
      expect(noCostOnWorkerSeam).toBe(true);
      const _seamGate = (s: import('../../providers/provider-seam').WorkerContextBoundSeams): unknown =>
        // @ts-expect-error the worker's seam .power is a WorkerPowerPort — startAsUser is absent (a delegated user op cannot compile)
        s.power.startAsUser;
      expect(typeof _seamGate).toBe('function');
    });

    it('W4 T7: MtReconcileService\'s constructor injects NO OBO service (a background op cannot obtain a user token by DI)', () => {
      // The worker never DEPENDS on OBO. Reflect the DI param-types Nest wired for the ctor: none is the OboService /
      // the DelegatedTokenCache (module-graph availability is not dependency — the ctor is the real boundary).
      const params: Array<{ name?: string }> = (Reflect.getMetadata('design:paramtypes', MtReconcileService) ?? []) as Array<{ name?: string }>;
      const names = params.map((p) => p?.name ?? '');
      expect(names).not.toContain('OboService');
      expect(names).not.toContain('DelegatedTokenCache');
    });
  });

  describe('BYTE-IDENTICAL Azure calls through the seam (call-equivalence characterization)', () => {
    it('issues the IDENTICAL session→list→read→power calls with the SAME args the direct path made', async () => {
      const acct = account('oA', NONCE_A);
      const v = vm('spot-1', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'deallocated');
      const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] } });
      await h.svc.runOnce();

      // checkSession: once, on the account's subscription (the secretless ref → {subscriptionId} mapping the adapter does)
      expect(h.azure.checkSession).toHaveBeenCalledTimes(1);
      expect(h.azure.checkSession).toHaveBeenCalledWith({ subscriptionId: 'sub-oA' });
      // list: once, the account-wide managed enumeration (the worker's loop start)
      expect(h.azure.listManagedVmRefsWithTags).toHaveBeenCalledTimes(1);
      expect(h.azure.listManagedVmRefsWithTags).toHaveBeenCalledWith({ subscriptionId: 'sub-oA' });
      // fresh per-box read: the SAME (ref, rg, name) the direct getManagedVm took — rg from the list row, name the display name
      expect(h.azure.getManagedVm).toHaveBeenCalledTimes(1);
      expect(h.azure.getManagedVm).toHaveBeenCalledWith({ subscriptionId: 'sub-oA' }, 'rg', 'spot-1');
      // power: start on the SAME (ref, rg, name) — deallocate untouched (run intent)
      expect(h.start).toHaveBeenCalledTimes(1);
      expect(h.start).toHaveBeenCalledWith({ subscriptionId: 'sub-oA' }, 'rg', 'spot-1');
      expect(h.deallocate).not.toHaveBeenCalled();
    });

    it('a default-intent running box deallocates via the seam with the SAME (ref, rg, name)', async () => {
      const acct = account('oA', NONCE_A);
      const v = vm('idle', managed({ [TAG.spotOrg]: NONCE_A }), 'running'); // default intent → deallocate
      const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] } });
      await h.svc.runOnce();
      expect(h.deallocate).toHaveBeenCalledTimes(1);
      expect(h.deallocate).toHaveBeenCalledWith({ subscriptionId: 'sub-oA' }, 'rg', 'idle');
      expect(h.start).not.toHaveBeenCalled();
    });

    it('converges on the FRESH box coordinates, not the stale list row (codex review MAJOR — act on what we just read)', async () => {
      // The direct path converged on the FRESH `getManagedVm` result, not the list snapshot. Here the fresh read
      // returns a DIFFERENT resourceGroup than the list row — the power op MUST target the fresh rg (the live box we
      // just read), never the stale list coordinate. This also strengthens the name-reuse defense.
      const acct = account('oA', NONCE_A);
      const listRow = vm('fresh-1', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'deallocated');
      const freshRead: ManagedVm = { ...listRow, resourceGroup: 'fresh-rg' }; // moved/recreated rg since the list
      const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [listRow] } });
      h.azure.getManagedVm.mockResolvedValueOnce(freshRead as never);
      await h.svc.runOnce();
      expect(h.start).toHaveBeenCalledTimes(1);
      expect(h.start).toHaveBeenCalledWith({ subscriptionId: 'sub-oA' }, 'fresh-rg', 'fresh-1'); // FRESH rg, not 'rg'
    });
  });

  describe('ERROR-CATEGORY PRESERVATION across the adapter boundary (§3 — classifyProviderError reads the TYPED category)', () => {
    // The seam adapter throws a TYPED *PowerError whose MESSAGE is SANITIZED. The worker MUST branch on the typed
    // `err.category`, NOT a re-parse of the message — else an account-wide auth failure degrades to a per-VM
    // `unknown`, and capacity/quota/price/sku collapse. Each case throws a typed error with a sanitized message that
    // would re-classify to `unknown` if re-parsed; the assertion proves the worker took the right branch anyway.
    const typed = (category: string) => new AzurePowerError(category, 'start', 'Azure operation failed'); // sanitized msg ⇒ re-parse = unknown

    it.each(['forbidden', 'auth_failed'])('a typed %s start error ABORTS the account (surfaced ONCE), not a per-VM unknown', async (category) => {
      const acct = account('oA', NONCE_A);
      const v1 = vm('a1', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'deallocated');
      const v2 = vm('a2', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'deallocated');
      const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v1, v2] }, startThrows: typed(category) });
      await h.svc.runOnce();
      const st = h.svc.getStatus();
      expect(st.errors).toHaveLength(1); // ONE account-abort error, not one-per-VM (the typed category drove the abort)
      expect(st.errors[0]).toContain('oA/acct');
    });

    it('a typed CAPACITY start error bumps the capacity streak (DISTINCT from quota), per-VM — not unknown', async () => {
      const acct = account('oA', NONCE_A);
      const v = vm('c', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'deallocated');
      const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] }, mirrors: { [v.azureId]: { spotStartFailures: 4 } }, startThrows: typed('capacity') });
      await h.svc.runOnce();
      expect(h.recordStartFailure).toHaveBeenCalledWith(expect.anything(), v.azureId, 'capacity', 5, expect.any(Date));
      expect(h.append).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'capacity-blocked' }));
      expect(h.svc.getStatus().lastRunOk).toBe(true); // a per-VM block is NOT an account failure
    });

    it('a typed QUOTA start error flags quota immediately + DISTINCT from capacity (no streak bump)', async () => {
      const acct = account('oA', NONCE_A);
      const v = vm('q', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'deallocated');
      const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] }, startThrows: typed('quota') });
      await h.svc.runOnce();
      expect(h.recordStartFailure).toHaveBeenCalledWith(expect.anything(), v.azureId, 'quota', 0, expect.any(Date));
      expect(h.append).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'quota-blocked' }));
    });

    it.each(['spot_price_too_low', 'sku_region_unavailable'])('a typed %s start error records the DISTINCT reason per-VM (not collapsed to capacity)', async (category) => {
      const acct = account('oA', NONCE_A);
      const v = vm('p', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'deallocated');
      const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] }, startThrows: typed(category) });
      await h.svc.runOnce();
      // the DISTINCT class is recorded verbatim (NOT bumped as capacity) — proving the typed category survived the seam
      expect(h.recordStartFailure).toHaveBeenCalledWith(expect.anything(), v.azureId, category, 0, expect.any(Date));
      expect(h.append).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'power-failed', detail: `start:${category}` }));
    });

    it("a typed NETWORK start error is recorded as 'transient' with a bumped count (not dropped)", async () => {
      const acct = account('oA', NONCE_A);
      const v = vm('n', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'deallocated');
      const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] }, startThrows: typed('network') });
      await h.svc.runOnce();
      // a timeout / DNS / throttling failure backs off exponentially (count 0 → 1) instead of being retried every tick
      expect(h.recordStartFailure).toHaveBeenCalledWith(expect.anything(), v.azureId, 'transient', 1, expect.any(Date));
      expect(h.append).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'power-failed', detail: 'start:network' }));
      expect(h.append).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'capacity-blocked' })); // not a block class
      expect(h.recordAction).not.toHaveBeenCalled(); // a failed start does not arm the cooldown
    });

    it("a typed UNKNOWN start error backs off like transient (count bumped, class 'transient')", async () => {
      const acct = account('oA', NONCE_A);
      const v = vm('u', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'deallocated');
      const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] }, startThrows: typed('unknown') });
      await h.svc.runOnce();
      // an unclassified failure is no longer retried every tick: count 0 → 1 under the generic class
      expect(h.recordStartFailure).toHaveBeenCalledWith(expect.anything(), v.azureId, 'transient', 1, expect.any(Date));
      expect(h.append).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'power-failed', detail: 'start:unknown' }));
      expect(h.append).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'capacity-blocked' }));
      expect(h.recordAction).not.toHaveBeenCalled();
    });

    it('an UNKNOWN failure keeps a quota class already on record (count bumped)', async () => {
      const acct = account('oA', NONCE_A);
      const v = vm('u2', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'deallocated');
      const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] }, mirrors: { [v.azureId]: { lastStartError: 'quota', spotStartFailures: 1, lastActionAt: new Date(Date.now() - 3_600_000) } }, startThrows: typed('unknown') });
      await h.svc.runOnce();
      expect(h.recordStartFailure).toHaveBeenCalledWith(expect.anything(), v.azureId, 'quota', 2, expect.any(Date));
    });

    it('a box inside its TRANSIENT backoff window is NOT re-tried this pass', async () => {
      const acct = account('oA', NONCE_A);
      const v = vm('tb', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'deallocated');
      // 2 transient failures, last attempt just now → inside the window → skip the start
      const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] }, mirrors: { [v.azureId]: { lastStartError: 'transient', spotStartFailures: 2, lastActionAt: new Date() } } });
      await h.svc.runOnce();
      expect(h.start).not.toHaveBeenCalled();
    });

    it('a box whose live priority is UNKNOWN is mirrored for visibility and NEVER powered (2026-09-19)', async () => {
      // The guard for this existed and was unreachable: the adapter collapsed every non-spot value to 'regular' and
      // this worker turned 'regular' into 'ondemand', so a box whose type nobody could read got powered on schedule.
      const v = vm('mystery', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'deallocated', 'unknown');
      const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [account('oA', NONCE_A)] }, vmsBySub: { 'sub-oA': [v] } });
      await h.svc.runOnce();
      expect(h.start).not.toHaveBeenCalled();
      expect(h.sync).toHaveBeenCalled(); // still mirrored, so the operator sees it
    });

    describe('an ON-DEMAND box\'s failed start is recorded too (ISLET (c), 2026-09-19)', () => {
      const onDemand = () => vm('od', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'deallocated', 'ondemand');

      it.each(['capacity', 'quota', 'sku_region_unavailable'])('%s is recorded with the count rising — and no spot follow-up row', async (category) => {
        const v = onDemand();
        const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [account('oA', NONCE_A)] }, vmsBySub: { 'sub-oA': [v] }, mirrors: { [v.azureId]: { spotStartFailures: 4 } }, startThrows: typed(category) });
        await h.svc.runOnce();
        expect(h.recordStartFailure).toHaveBeenCalledWith(expect.anything(), v.azureId, category, 5, expect.any(Date));
        // the eviction history and its counters are about spot: nothing lands there for an on-demand box
        expect(h.append).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'capacity-blocked' }));
        expect(h.append).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'quota-blocked' }));
        expect(h.append).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'power-failed', detail: `start:${category}` }));
      });

      it("a NETWORK start failure is recorded as 'transient' too, with the count rising", async () => {
        const v = onDemand();
        const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [account('oA', NONCE_A)] }, vmsBySub: { 'sub-oA': [v] }, mirrors: { [v.azureId]: { spotStartFailures: 2 } }, startThrows: typed('network') });
        await h.svc.runOnce();
        expect(h.recordStartFailure).toHaveBeenCalledWith(expect.anything(), v.azureId, 'transient', 3, expect.any(Date));
        expect(h.append).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'power-failed', detail: 'start:network' }));
        expect(h.append).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'capacity-blocked' }));
      });

      it("an UNKNOWN start failure is recorded as 'transient' too, with the count rising", async () => {
        const v = onDemand();
        const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [account('oA', NONCE_A)] }, vmsBySub: { 'sub-oA': [v] }, mirrors: { [v.azureId]: { spotStartFailures: 2 } }, startThrows: typed('unknown') });
        await h.svc.runOnce();
        expect(h.recordStartFailure).toHaveBeenCalledWith(expect.anything(), v.azureId, 'transient', 3, expect.any(Date));
        expect(h.append).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'capacity-blocked' }));
      });

      it('a spot-only class is NOT recorded on an on-demand box — it has no bid for the price to be above', async () => {
        const v = onDemand();
        const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [account('oA', NONCE_A)] }, vmsBySub: { 'sub-oA': [v] }, startThrows: typed('spot_price_too_low') });
        await h.svc.runOnce();
        expect(h.recordStartFailure).not.toHaveBeenCalled();
      });
    });
  });

  // ── Wave 1: the DISPLAY-ONLY workload + $/hr projection (design Decision A) — converge FIRST, then best-effort ──
  describe('Wave 1 — workload + $/hr projection mirror (converge-first, best-effort)', () => {
    /** A synced mirror row (storage metadata present) so the idle-rate (disk+IP) can be computed. */
    const synced = { storageSyncedAt: new Date(), osDiskSku: 'Premium_LRS', osDiskGiB: 128, hasStaticIp: true };

    it('READ-ONLY ON INTENT: the projection pass writes NO intent tag — only mirror facts', async () => {
      const acct = account('oA', NONCE_A);
      const v = vm('spot-1', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'deallocated');
      const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] }, mirrors: { [v.azureId]: { ...synced } } });
      await h.svc.runOnce();
      // the projection ran and stamped the display-only mirror …
      expect(h.setProjectionMirror).toHaveBeenCalledTimes(1);
      // … but the worker NEVER wrote an intent tag (casOverrideTag is structurally absent from WorkerPowerPort).
      expect(h.casOverrideTag).not.toHaveBeenCalled();
    });

    it('CARRIES ALL THREE disk-trust markers into the projection — dropping one restores a confident wrong number', async () => {
      /**
       * THE DEFECT THIS LOCKS OUT (review CMR-04, 2026-08-30). This rebuild carried `dataDiskMixedSku` and not the
       * two newer markers, so the projection saw them as ABSENT and could persist a confident idle rate for a VM
       * whose disks it could not price — which the Boxes UI then displayed. A rebuild that drops a field is the
       * same silent completeness as never writing it, and nothing here would have caught it.
       */
      const acct = account('oA', NONCE_A);
      const v = vm('spot-1', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'deallocated');
      const h = harness({
        orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] },
        mirrors: { [v.azureId]: { ...synced, dataDiskSku: 'Premium_LRS', dataDiskGiB: 256,
          dataDiskMixedSku: false, dataDiskTierUnknown: true, dataDiskSizeUnknown: true } },
      });
      await h.svc.runOnce();
      const patch = h.setProjectionMirror.mock.calls[0][2] as Record<string, unknown>;
      // The markers reach the projection, so it refuses to state an idle rate it cannot stand behind.
      expect(patch.idleRatePerHr).toBeNull();
    });

    it('stamps the EFFECTIVE workload (Wave-0 port, operator-set wins) + the *MirroredAt timestamps', async () => {
      const acct = account('oA', NONCE_A);
      const v = vm('spot-1', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'deallocated');
      const h = harness({
        orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] }, mirrors: { [v.azureId]: { ...synced } },
        effectiveWorkload: async () => 'k8s', // the operator set this on the box (the port returns the effective value)
      });
      await h.svc.runOnce();
      // the worker consumes the Wave-0 port (it never duplicates raw-store/default logic) — in THIS org's ctx, by id.
      expect(h.getEffectiveWorkloadForMirror).toHaveBeenCalledWith(expect.objectContaining({ orgId: 'oA' }), v.azureId);
      const patch = h.setProjectionMirror.mock.calls[0][2] as Record<string, unknown>;
      expect(patch.workload).toBe('k8s'); // operator-set wins
      expect(patch.workloadMirroredAt).toBeInstanceOf(Date);
      expect(patch.ratesMirroredAt).toBeInstanceOf(Date);
    });

    it('ID FIX (re-review MAJOR): a SaaS-created VM (_id="v…" ≠ azureId) projects by the MIRROR ROW _id, not the ARM id', async () => {
      // mt-idle.getEffectiveWorkloadForMirror REJECTS an id containing `/` and resolves by `_id`; setProjectionMirror
      // matches `{_id}`. A SaaS-created VM has `_id='v…'` but an ARM `azureId`, so keying on azureId would error the
      // workload read AND match ZERO rows. The projection must use the row `_id`.
      const acct = account('oA', NONCE_A);
      const v = vm('spot-saas', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'deallocated');
      const ROW_ID = 'v0123456789abcdef'; // the SaaS-create `_id` form (no `/`), distinct from v.azureId
      // matchedCount=1 simulation: the fake "matches" a row ONLY when the id equals the stored `_id` (`v…`), so an
      // azureId-keyed call would match 0 — the assertion below proves the fix uses the row id.
      const matched: string[] = [];
      const h = harness({
        orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] },
        mirrors: { [v.azureId]: { _id: ROW_ID, ...synced } },
        effectiveWorkload: async () => 'serving',
      });
      h.setProjectionMirror.mockImplementation(async (_ctx: unknown, id: string) => { if (id === ROW_ID) matched.push(id); });
      await h.svc.runOnce();
      // the workload port received the ROW _id (no `/`) — never the ARM azureId (which it would reject).
      expect(h.getEffectiveWorkloadForMirror).toHaveBeenCalledWith(expect.objectContaining({ orgId: 'oA' }), ROW_ID);
      expect(h.getEffectiveWorkloadForMirror).not.toHaveBeenCalledWith(expect.anything(), v.azureId);
      // setProjectionMirror was called with the ROW _id → it matched exactly the one existing row (matchedCount 1).
      expect(h.setProjectionMirror).toHaveBeenCalledWith(expect.objectContaining({ orgId: 'oA' }), ROW_ID, expect.any(Object));
      expect(matched).toEqual([ROW_ID]); // exactly one row matched on the row id (zero on azureId)
    });

    it('COST-HONESTY ok: a synced box mirrors compute $/hr + the disk+IP idle $/hr that keeps billing while asleep', async () => {
      const acct = account('oA', NONCE_A);
      const v = vm('spot-1', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'deallocated');
      const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] }, mirrors: { [v.azureId]: { ...synced } } });
      await h.svc.runOnce();
      const patch = h.setProjectionMirror.mock.calls[0][2] as Record<string, unknown>;
      expect(patch.computeRatePerHr).toBe(0.5); // the running compute $/hr
      expect(patch.idleRatePerHr as number).toBeGreaterThan(0); // disk ($14.6/mo÷730) + IP ($0.005/hr) — bills while down
      expect(patch.rateStatus).toBe('ok');
      expect(patch.rateCurrency).toBe('USD');
    });

    it('COST-HONESTY unknown: an unpriced compute rate → null, NEVER $0 (the UI degrades to "—")', async () => {
      const acct = account('oA', NONCE_A);
      const v = vm('spot-1', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'deallocated');
      const h = harness({
        orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] }, mirrors: { [v.azureId]: { ...synced } },
        hourlyRate: async () => null, // Retail-Prices rate unknown
      });
      await h.svc.runOnce();
      const patch = h.setProjectionMirror.mock.calls[0][2] as Record<string, unknown>;
      expect(patch.computeRatePerHr).toBeNull(); // unknown → null, never 0
    });

    it('COST-HONESTY partial: an un-synced box → idleRatePerHr null + rateStatus partial (never a falsely-complete idle rate)', async () => {
      const acct = account('oA', NONCE_A);
      const v = vm('spot-1', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'deallocated');
      // NO storage metadata on the mirror → storageSyncedAt absent → we don't know the disk/IP.
      const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] }, mirrors: { [v.azureId]: {} } });
      await h.svc.runOnce();
      const patch = h.setProjectionMirror.mock.calls[0][2] as Record<string, unknown>;
      expect(patch.idleRatePerHr).toBeNull(); // partial → null, NEVER a half-figure
      expect(patch.rateStatus).toBe('partial');
    });

    it('HUNG rate source (codex MAJOR-5) does NOT delay or block start/stop — converge happens FIRST', async () => {
      const acct = account('oA', NONCE_A);
      const v = vm('spot-1', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'deallocated');
      let resolveRate: (() => void) | null = null;
      const h = harness({
        orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] }, mirrors: { [v.azureId]: { ...synced } },
        // a pricing source that HANGS forever — the projection is best-effort and must not stall the safety path.
        hourlyRate: () => new Promise((res) => { resolveRate = () => res({ rate: 0.5, currency: 'USD' }); }),
      });
      // shorten the projection timeout so the test doesn't wait the 5s default; the converge below is independent of it.
      (h.svc as unknown as { projectionTimeoutMs: number }).projectionTimeoutMs = 50;
      await h.svc.runOnce();
      // the VM was STARTED (power converged) even though the rate source never resolved on its own.
      expect(h.start).toHaveBeenCalledTimes(1);
      expect(h.recordStartAccepted).toHaveBeenCalledWith(expect.objectContaining({ orgId: 'oA' }), v.azureId, expect.any(Date));
      expect(resolveRate).not.toBeNull(); // the hung source WAS invoked (after converge), then timed out
    });

    it('HUNG idle source does NOT delay or block start/stop (best-effort workload leg)', async () => {
      const acct = account('oA', NONCE_A);
      const v = vm('spot-run', managed({ [TAG.spotOrg]: NONCE_A }), 'running'); // default intent → deallocate
      const h = harness({
        orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] }, mirrors: { [v.azureId]: { ...synced } },
        effectiveWorkload: () => new Promise<'interactive'>(() => { /* never resolves */ }),
      });
      (h.svc as unknown as { projectionTimeoutMs: number }).projectionTimeoutMs = 50;
      await h.svc.runOnce();
      expect(h.deallocate).toHaveBeenCalledTimes(1); // power converged despite the hung idle source
    });

    it('a THROWING idle source skips the workload field but still mirrors the rates (independent legs)', async () => {
      const acct = account('oA', NONCE_A);
      const v = vm('spot-1', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'deallocated');
      const h = harness({
        orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] }, mirrors: { [v.azureId]: { ...synced } },
        effectiveWorkload: async () => { throw new Error('idle store down'); },
      });
      await h.svc.runOnce();
      const patch = h.setProjectionMirror.mock.calls[0][2] as Record<string, unknown>;
      expect(patch.workload).toBeUndefined(); // workload leg missed → left at its prior value (omitted)
      expect(patch.computeRatePerHr).toBe(0.5); // the rate leg still mirrored
      expect(h.start).toHaveBeenCalledTimes(1); // and power still converged
    });

    it('the projection is stamped only AFTER power converges (order: mirror+converge first, projection last)', async () => {
      const acct = account('oA', NONCE_A);
      const v = vm('spot-1', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'deallocated');
      const order: string[] = [];
      const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] }, mirrors: { [v.azureId]: { ...synced } } });
      (h.start as jest.Mock).mockImplementation(async () => { order.push('start'); });
      h.setProjectionMirror.mockImplementation(async () => { order.push('projection'); });
      await h.svc.runOnce();
      expect(order).toEqual(['start', 'projection']); // converge BEFORE the best-effort projection
    });

    it('CROSS-ACCOUNT (re-review BLOCKER): a hung source in org A\'s projection does NOT delay org B\'s converge', async () => {
      // Org A's box starts; org B's box deallocates. The projection runs ONCE at the END of the WHOLE tick — so even
      // with a HUNG idle/rate source, BOTH accounts' power ops complete BEFORE any projection runs. The ordering must
      // be ['A-converge','B-converge','projection'] — NEVER ['A-converge','A-projection','B-converge'].
      const acctA = account('oA', NONCE_A);
      const acctB = account('oB', NONCE_B);
      const vA = vm('a-start', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'deallocated'); // → start
      const vB = vm('b-stop', managed({ [TAG.spotOrg]: NONCE_B }), 'running'); // default intent → deallocate
      const order: string[] = [];
      const h = harness({
        orgIds: ['oA', 'oB'],
        accountsByOrg: { oA: [acctA], oB: [acctB] },
        vmsBySub: { 'sub-oA': [vA], 'sub-oB': [vB] },
        mirrors: { [vA.azureId]: { ...synced }, [vB.azureId]: { ...synced } },
        // org A's box has a HANGING rate source; the timeout below bounds it. Org B's converge must NOT wait on it.
        hourlyRate: () => new Promise<{ rate: number; currency: string }>(() => { /* never resolves */ }),
      });
      (h.start as jest.Mock).mockImplementation(async () => { order.push('A-converge'); }); // only A starts
      (h.deallocate as jest.Mock).mockImplementation(async () => { order.push('B-converge'); }); // only B deallocates
      h.setProjectionMirror.mockImplementation(async () => { order.push('projection'); });
      (h.svc as unknown as { projectionTimeoutMs: number }).projectionTimeoutMs = 50;
      await h.svc.runOnce();
      // BOTH accounts converged power BEFORE any projection — the hung A-projection never sat between them.
      const firstProjection = order.indexOf('projection');
      expect(order.indexOf('A-converge')).toBeLessThan(firstProjection);
      expect(order.indexOf('B-converge')).toBeLessThan(firstProjection); // ← the BLOCKER: B not delayed by A's projection
      expect(order.slice(0, 2).sort()).toEqual(['A-converge', 'B-converge']); // both converges precede all projections
      expect(h.start).toHaveBeenCalledTimes(1);
      expect(h.deallocate).toHaveBeenCalledTimes(1);
    });
  });

  describe('U6-MEM-2 — a deleted org\'s status slice does not survive forever', () => {
    it('prunes the slice of an org that is no longer active, and keeps the active ones', async () => {
      const h = harness({ orgIds: ['oA', 'oB'], accountsByOrg: {}, vmsBySub: {} });
      await h.svc.runOnce();
      // Both orgs were seen, so both have an ANCHORED slice.
      expect(h.svc.getOrgStatus('oA').anchored).toBe(true);
      expect(h.svc.getOrgStatus('oB').anchored).toBe(true);

      // oB is deleted: the next pass's authoritative list no longer contains it.
      h.orgs.listActiveOrgIds.mockResolvedValue(['oA']);
      await h.svc.runOnce();

      expect(h.svc.getOrgStatus('oA').anchored).toBe(true); // still tracked
      expect(h.svc.getOrgStatus('oB').anchored).toBe(false); // slice gone — reports `unknown`, not a stale `healthy`
    });

    it('the prune runs BEFORE the pass, so a deleted org can never read back as current status', async () => {
      const h = harness({ orgIds: ['oA'], accountsByOrg: {}, vmsBySub: {} });
      await h.svc.runOnce();
      h.orgs.listActiveOrgIds.mockResolvedValue([]);
      await h.svc.runOnce();
      const s = h.svc.getOrgStatus('oA');
      expect(s.anchored).toBe(false);
      expect(s.lastRunAt).toBeNull(); // no leftover timestamp to mistake for a live pass
    });
  });
});

describe('F04-B — the reaper deletes a reservation only while it IS one (2026-09-08)', () => {
  const staleReservation = (over: Record<string, unknown> = {}) => ({
    'pending:res-1': {
      _id: 'v-res-1', accountId: 'a-acct', name: 'box-1', powerState: 'creating',
      lastActionAt: new Date(Date.now() - 45 * 60_000), // past the 30-minute window → verdict `stale`
      ...over,
    },
  });

  it('WIRING: the reap goes through the CONDITIONAL delete, never the unconditional one', async () => {
    // F04 corrected the DECISION and left the WRITE unconditional. `row` is a snapshot, and `markProvisioned`
    // updates the SAME `_id` to `starting` with a real azureId — so a create completing between the two lines had
    // its just-provisioned row deleted while the VM existed and BILLED. A gate outside the path it claims to
    // guard is not a gate, so this pins WHICH call the reaper makes.
    const h = harness({
      orgIds: ['oA'], accountsByOrg: { oA: [account('oA', NONCE_A)] }, vmsBySub: { 'sub-oA': [] },
      mirrors: staleReservation(),
    });
    await h.svc.runOnce();
    expect(h.removeIfStillPendingCreate).toHaveBeenCalledTimes(1);
    expect(h.removeIfStillPendingCreate).toHaveBeenCalledWith(
      expect.objectContaining({ orgId: 'oA' }), 'v-res-1', ['creating', 'create-timeout'],
    );
    expect(h.removeUnconditional).not.toHaveBeenCalled();
  });

  it('NO AUDIT FOR A REMOVAL THAT DID NOT HAPPEN: the owner reclaimed the row, so nothing is logged as reaped', async () => {
    // A row reading "reaped … cap slot freed" about a reservation whose saga just confirmed it is precisely the
    // confidently-wrong log F04's own `create-resolved` already was.
    const h = harness({
      orgIds: ['oA'], accountsByOrg: { oA: [account('oA', NONCE_A)] }, vmsBySub: { 'sub-oA': [] },
      mirrors: staleReservation(), pendingDeleteWins: false,
    });
    await h.svc.runOnce();
    expect(h.removeIfStillPendingCreate).toHaveBeenCalledTimes(1);
    const reapAudits = h.append.mock.calls.filter((c) => /create-reaped|create-resolved/.test(String((c[1] as { action?: string })?.action)));
    expect(reapAudits).toEqual([]);
  });

  it('a reservation that is NOT stale is never even offered to the delete', async () => {
    const h = harness({
      orgIds: ['oA'], accountsByOrg: { oA: [account('oA', NONCE_A)] }, vmsBySub: { 'sub-oA': [] },
      mirrors: staleReservation({ lastActionAt: new Date(Date.now() - 60_000) }),
    });
    await h.svc.runOnce();
    expect(h.removeIfStillPendingCreate).not.toHaveBeenCalled();
  });
});

describe('MtReconcileService — LIFE-1: the worker respects a delete (plan Part 2 A2/A4/B6)', () => {
  const runBox = () => vm('spot-del', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'deallocated');

  it('a box FENCED by a delete is still mirrored but never powered', async () => {
    const acct = account('oA', NONCE_A);
    const v = runBox();
    const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] }, mirrors: { [v.azureId]: { accountId: acct._id, deleting: 'op_1' } } });
    await h.svc.runOnce();
    expect(h.sync).toHaveBeenCalledTimes(1);
    expect(h.start).not.toHaveBeenCalled();
  });

  it('TAG DRIFT: a box still marked QUARANTINED is never powered, even when its claim tags are back', async () => {
    const acct = account('oA', NONCE_A);
    const v = runBox();
    const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] } });
    (h.vmsRepo.get as jest.Mock).mockImplementation(async (_c: unknown, id: string) => ({ _id: id, azureId: v.azureId, quarantinedAt: new Date('2026-10-20T10:00:00Z'), quarantineReason: 'tag-drift' }));
    await h.svc.runOnce();
    expect(h.start).not.toHaveBeenCalled();
    expect(h.registry.tryBeginDelete(v.azureId)).toBe(true); // released even on the early exit
  });

  it('TAG DRIFT: a quarantined box whose claim came back is RELEASED by a completed pass and converged on the next', async () => {
    const acct = account('oA', NONCE_A);
    const v = runBox();
    const quarantined = { accountId: acct._id, powerState: 'deallocated', quarantinedAt: new Date('2026-10-20T10:00:00Z') as Date | null };
    const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] }, mirrors: { [v.azureId]: quarantined } });
    // the fresh read follows the mirror row (the fake clear mutates it), so a release by detectQuarantine is what the next pass sees
    (h.vmsRepo.get as jest.Mock).mockImplementation(async (_c: unknown, id: string) => ({ _id: id, azureId: v.azureId, quarantinedAt: quarantined.quarantinedAt }));
    await h.svc.runOnce();
    expect(h.start).not.toHaveBeenCalled(); // pass 1: still marked → skipped …
    expect(h.clearQuarantineIfUnchanged).toHaveBeenCalledWith(expect.anything(), v.azureId, 0, undefined, 'test-observation'); // … and released at its end
    await h.svc.runOnce();
    expect(h.start).toHaveBeenCalledTimes(1); // pass 2: converged
  });

  it('a box whose delete runs in THIS process is not powered (the shared registry), and the action is released', async () => {
    const acct = account('oA', NONCE_A);
    const v = runBox();
    const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] } });
    h.registry.tryBeginDelete(v.azureId);
    await h.svc.runOnce();
    expect(h.start).not.toHaveBeenCalled();
    h.registry.endDelete(v.azureId);
    expect(h.registry.tryBeginDelete(v.azureId)).toBe(true); // the worker left no registration behind
  });

  it('the fence is read FRESH after registering: a delete accepted after the row was read still stops the start', async () => {
    const acct = account('oA', NONCE_A);
    const v = runBox();
    const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] } });
    (h.vmsRepo.get as jest.Mock).mockImplementation(async (_c: unknown, id: string) => ({ _id: id, azureId: v.azureId, deleting: 'op_late' }));
    await h.svc.runOnce();
    expect(h.start).not.toHaveBeenCalled();
    expect(h.registry.tryBeginDelete(v.azureId)).toBe(true); // released even on the early exit
  });

  it('DISCOVERY TOMBSTONE: a VM instance the app already deleted is not brought back as a new row', async () => {
    const acct = account('oA', NONCE_A);
    const v = { ...runBox(), vmId: 'vm-deleted' };
    const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] } });
    h.boxOps.vmWasDeletedByApp.mockResolvedValue(true);
    await h.svc.runOnce();
    expect(h.boxOps.vmWasDeletedByApp).toHaveBeenCalledWith(expect.objectContaining({ orgId: 'oA' }), 'vm-deleted');
    expect(h.sync).not.toHaveBeenCalled();
    expect(h.start).not.toHaveBeenCalled();
  });

  it('LIFE-1 W6: the mirror records the box\'s zones as read, and null (not "regional") when the read had none', async () => {
    const acct = account('oA', NONCE_A);
    const zonal = { ...runBox(), zones: ['2'] };
    const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [zonal] } });
    await h.svc.runOnce();
    expect(h.sync).toHaveBeenCalledWith(expect.anything(), zonal.azureId, expect.objectContaining({ zones: ['2'] }));
    const unread = runBox();
    const h2 = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [unread] } });
    await h2.svc.runOnce();
    expect(h2.sync).toHaveBeenCalledWith(expect.anything(), unread.azureId, expect.objectContaining({ zones: null }));
  });

  it('the mirror records the cloud creation time when read, and never writes the field when it was not (disk-ay-basi-hatasi)', async () => {
    const acct = account('oA', NONCE_A);
    const created = { ...runBox(), createdAt: '2026-11-05T20:33:00.000Z' };
    const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [created] } });
    await h.svc.runOnce();
    expect(h.sync).toHaveBeenCalledWith(expect.anything(), created.azureId, expect.objectContaining({ cloudCreatedAt: new Date('2026-11-05T20:33:00.000Z') }));
    const unread = runBox();
    const h2 = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [unread] } });
    await h2.svc.runOnce();
    expect(h2.sync).toHaveBeenCalledWith(expect.anything(), unread.azureId, expect.not.objectContaining({ cloudCreatedAt: expect.anything() }));
  });

  it('the tombstone never hides a box that already has a row', async () => {
    const acct = account('oA', NONCE_A);
    const v = { ...runBox(), vmId: 'vm-1' };
    const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] }, mirrors: { [v.azureId]: { accountId: acct._id } } });
    h.boxOps.vmWasDeletedByApp.mockResolvedValue(true);
    await h.svc.runOnce();
    expect(h.sync).toHaveBeenCalledTimes(1);
    expect(h.boxOps.vmWasDeletedByApp).not.toHaveBeenCalled();
  });

  it('records the instance id on the row, and audits a REPLACEMENT at the same address', async () => {
    const acct = account('oA', NONCE_A);
    const v = { ...runBox(), vmId: 'vm-new' };
    const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] }, mirrors: { [v.azureId]: { accountId: acct._id, vmId: 'vm-old' } } });
    (h.vmsRepo.recordInstanceId as jest.Mock).mockResolvedValue('replaced');
    await h.svc.runOnce();
    expect(h.vmsRepo.recordInstanceId).toHaveBeenCalledWith(expect.objectContaining({ orgId: 'oA' }), v.azureId, 'vm-new', expect.any(Date));
    expect(h.append).toHaveBeenCalledWith(expect.objectContaining({ orgId: 'oA' }), expect.objectContaining({ action: 'box-replaced', vmAzureId: v.azureId }));
  });
});

describe('LIFE-1 P1 — a create that landed late keeps its create identity when the reservation is reaped', () => {
  const landedAndReservation = (reservationOver: Record<string, unknown> = {}) => ({
    'pending:res-9': {
      _id: 'v-res-9', accountId: 'a-acct', name: 'box-9', powerState: 'create-timeout',
      lastActionAt: new Date(Date.now() - 45 * 60_000), lastSeenAt: new Date(Date.now() - 45 * 60_000), ...reservationOver,
    },
    '/sub/rg/box-9': { accountId: 'a-acct', name: 'box-9', vmId: 'vm-9', tagsJson: { [TAG.spotCreateId]: 'v-res-9' } },
  });

  it('the transfer and the reservation removal run in ONE transaction, in that order', async () => {
    const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [account('oA', NONCE_A)] }, vmsBySub: { 'sub-oA': [] }, mirrors: landedAndReservation() });
    await h.svc.runOnce();
    expect(h.vmsRepo.transferCreateIdentity).toHaveBeenCalledWith(
      expect.objectContaining({ orgId: 'oA' }), expect.objectContaining({ _id: 'v-res-9' }), expect.objectContaining({ _id: '/sub/rg/box-9', vmId: 'vm-9' }), 'session-1');
    expect(h.removeIfStillPendingCreate).toHaveBeenCalledWith(expect.objectContaining({ orgId: 'oA' }), 'v-res-9', ['creating', 'create-timeout'], 'session-1', expect.objectContaining({ _id: 'v-res-9' }));
    expect((h.vmsRepo.transferCreateIdentity as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(h.removeIfStillPendingCreate.mock.invocationCallOrder[0]);
  });

  it('a reservation the saga reclaimed is not removed — the transfer is rolled back with it, and nothing is audited', async () => {
    const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [account('oA', NONCE_A)] }, vmsBySub: { 'sub-oA': [] }, mirrors: landedAndReservation(), pendingDeleteWins: false });
    await h.svc.runOnce();
    expect(h.removeIfStillPendingCreate).toHaveBeenCalledTimes(1);
    const reapAudits = h.append.mock.calls.filter((c) => /create-reaped|create-resolved/.test(String((c[1] as { action?: string })?.action)));
    expect(reapAudits).toEqual([]);
  });
});

describe('W4B review round 1 — the worker side', () => {
  it('W4B-C2: a destination that changed since it was judged keeps the reservation (nothing removed, nothing audited)', async () => {
    const h = harness({
      orgIds: ['oA'], accountsByOrg: { oA: [account('oA', NONCE_A)] }, vmsBySub: { 'sub-oA': [] },
      mirrors: {
        'pending:res-9': { _id: 'v-res-9', accountId: 'a-acct', name: 'box-9', powerState: 'create-timeout', lastActionAt: new Date(Date.now() - 45 * 60_000), lastSeenAt: new Date(Date.now() - 45 * 60_000) },
        '/sub/rg/box-9': { accountId: 'a-acct', name: 'box-9', vmId: 'vm-9', tagsJson: { [TAG.spotCreateId]: 'v-res-9' } },
      },
    });
    (h.vmsRepo.transferCreateIdentity as jest.Mock).mockResolvedValue(false);
    await h.svc.runOnce();
    expect(h.removeIfStillPendingCreate).not.toHaveBeenCalled();
    expect(h.append.mock.calls.filter((c) => /create-reaped|create-resolved/.test(String((c[1] as { action?: string })?.action)))).toEqual([]);
  });

  it('a row GONE between the mirror and the power step is never acted on (a delete removed it)', async () => {
    const acct = account('oA', NONCE_A);
    const v = vm('spot-gone', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'deallocated');
    const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] } });
    (h.vmsRepo.get as jest.Mock).mockResolvedValue(null);
    await h.svc.runOnce();
    expect(h.start).not.toHaveBeenCalled();
  });

  it('W4B-C3: the instance id is recorded with the moment its read BEGAN (taken before the Azure read)', async () => {
    const acct = account('oA', NONCE_A);
    const v = { ...vm('spot-t', managed({ [TAG.spotOrg]: NONCE_A }), 'deallocated'), vmId: 'vm-t' };
    const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] } });
    let readAt = 0;
    const orig = h.azure.getManagedVm.getMockImplementation()!;
    h.azure.getManagedVm.mockImplementation(async (...a: Parameters<typeof orig>) => { readAt = Date.now(); return orig(...a); });
    await h.svc.runOnce();
    const started = ((h.vmsRepo.recordInstanceId as jest.Mock).mock.calls[0] as unknown[])[3] as Date;
    expect(started.getTime()).toBeLessThanOrEqual(readAt);
  });
});

describe('heartbeat persistence', () => {
  it('loadPersistedHeartbeats() seeds perOrg map on bootstrap', async () => {
    const persistedHeartbeats = [
      { _id: 'oA', orgId: 'oA', lastRunAt: '2026-01-01T00:00:00Z', lastSuccessAt: '2026-01-01T00:00:00Z', consecutiveFailures: 2, updatedAt: '2026-01-01T00:00:00Z' },
      { _id: 'oB', orgId: 'oB', lastRunAt: '2026-01-01T01:00:00Z', lastSuccessAt: null, consecutiveFailures: 5, updatedAt: '2026-01-01T01:00:00Z' },
    ];
    const h = harness({ orgIds: [], accountsByOrg: {}, vmsBySub: {} });
    (h.heartbeatRepo.getAll as jest.Mock).mockResolvedValueOnce(persistedHeartbeats);

    // Call the private method via type assertion for testing
    await (h.svc as unknown as { loadPersistedHeartbeats: () => Promise<void> }).loadPersistedHeartbeats();

    expect(h.svc.getOrgStatus('oA').consecutiveFailures).toBe(2);
    expect(h.svc.getOrgStatus('oB').consecutiveFailures).toBe(5);
  });

  it('persistHeartbeat() is called after each org pass with correct data', async () => {
    const acct = account('oA', NONCE_A);
    const v = vm('v1', managed({ [TAG.spotOrg]: NONCE_A }), 'deallocated');
    const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] } });

    await h.svc.runOnce();

    expect(h.heartbeatRepo.upsert).toHaveBeenCalledWith('oA', {
      lastRunAt: expect.any(String),
      lastSuccessAt: expect.any(String), // orgOk = true
      consecutiveFailures: 0,
    });
  });

  it('heartbeat write failure does not abort reconcile pass', async () => {
    const acct = account('oA', NONCE_A);
    const v = vm('v1', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'deallocated');
    const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] } });
    (h.heartbeatRepo.upsert as jest.Mock).mockRejectedValueOnce(new Error('DB connection lost'));

    await h.svc.runOnce();

    // Reconcile still completed despite heartbeat write failure
    expect(h.svc.getStatus().lastRunOk).toBe(true);
    expect(h.start).toHaveBeenCalledTimes(1);
  });

  it('heartbeat read failure on bootstrap is logged and continues', async () => {
    const h = harness({ orgIds: [], accountsByOrg: {}, vmsBySub: {} });
    (h.heartbeatRepo.getAll as jest.Mock).mockRejectedValueOnce(new Error('DB unavailable'));

    await expect((h.svc as unknown as { loadPersistedHeartbeats: () => Promise<void> }).loadPersistedHeartbeats()).resolves.not.toThrow();
    // Worker continues with empty perOrg state
  });

  it('consecutiveFailures increments on failing pass and persists', async () => {
    const acct = account('oA', NONCE_A);
    const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: {}, sessionOk: () => false });

    await h.svc.runOnce();

    expect(h.heartbeatRepo.upsert).toHaveBeenCalledWith('oA', expect.objectContaining({
      consecutiveFailures: 1,
      lastSuccessAt: null,
    }));
  });

  it('lastSuccessAt tracks successes across passes', async () => {
    const acct = account('oA', NONCE_A);
    const v = vm('v1', managed({ [TAG.spotOrg]: NONCE_A }), 'deallocated');
    const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] } });

    await h.svc.runOnce();

    const calls = (h.heartbeatRepo.upsert as jest.Mock).mock.calls;
    expect(calls[0][1].lastSuccessAt).toBe(calls[0][1].lastRunAt); // orgOk = true, so lastSuccessAt = lastRunAt
  });
});

describe('MtReconcileService — graceful stop on shutdown', () => {
  it('onModuleDestroy WAITS for the in-flight pass before resolving, and no pass starts after it', async () => {
    const h = harness({ orgIds: [], accountsByOrg: {}, vmsBySub: {} });
    let release!: (ids: string[]) => void;
    let entered!: () => void;
    const insidePass = new Promise<void>(r => { entered = r; });
    h.orgs.listActiveOrgIds.mockImplementationOnce(() => new Promise<string[]>((r) => { release = r; entered(); }));
    const pass = h.svc.runOnce();
    await insidePass; // hydration is complete and the actual pass is parked on its org read
    let destroyed = false;
    const destroy = h.svc.onModuleDestroy().then(() => { destroyed = true; });
    await new Promise((r) => setImmediate(r));
    expect(destroyed).toBe(false); // the pass is still running, so shutdown has not finished
    release([]);
    await destroy;
    expect(destroyed).toBe(true);
    await pass;
    h.orgs.listActiveOrgIds.mockClear();
    await h.svc.runOnce(); // an interval tick that fires during shutdown
    expect(h.orgs.listActiveOrgIds).not.toHaveBeenCalled();
  });
});

describe('MtReconcileService — observation generation (design §13.7, AC6)', () => {
  const claimed = () => {
    const acct = account('oA', NONCE_A);
    const v = vm('spot-1', managed({ [TAG.spotOrg]: NONCE_A, [TAG.manualOverride]: 'run' }), 'deallocated');
    return { acct, v };
  };

  it('an existing row is UPDATED: no registry read, no insert', async () => {
    const { acct, v } = claimed();
    const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] }, mirrors: { [v.azureId]: { accountId: acct._id } } });

    await h.svc.runOnce();

    expect(h.updateFromAzure).toHaveBeenCalledTimes(1);
    expect(h.insertDiscoveredFromAzure).not.toHaveBeenCalled();
    expect(h.ownership.get).not.toHaveBeenCalled(); // an existing row costs no registry read (OP-23)
  });

  it('a VM with NO row: the registry document is read BEFORE the fresh Azure read, then the fenced insert gets that observation', async () => {
    const { acct, v } = claimed();
    const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] } });
    const claim = { _id: v.azureId.toLowerCase(), gen: 3, state: 'released' };
    h.ownership.get.mockImplementation((async () => claim) as never);

    await h.svc.runOnce();

    expect(h.ownership.get).toHaveBeenCalledTimes(1);
    expect(h.ownership.get).toHaveBeenCalledWith(v.azureId);
    expect(h.ownership.get.mock.invocationCallOrder[0]).toBeLessThan(h.azure.getManagedVm.mock.invocationCallOrder[0]);
    expect(h.updateFromAzure).not.toHaveBeenCalled();
    expect(h.insertDiscoveredFromAzure).toHaveBeenCalledTimes(1);
    const [ctx, azureId, , registry, observed] = h.insertDiscoveredFromAzure.mock.calls[0] as unknown as [{ orgId: string }, string, unknown, unknown, { claim: unknown; readAt: Date }];
    expect(ctx.orgId).toBe('oA');
    expect(azureId).toBe(v.azureId);
    expect(registry).toBe(h.ownership); // the fence is the registry repository the worker was given
    expect(observed.claim).toBe(claim);
    expect(observed.readAt).toBeInstanceOf(Date);
    expect(h.start).toHaveBeenCalledTimes(1); // a written row converges as before
  });

  it('an update that matches nothing (the row was released meanwhile) is NOT recreated and the VM is left alone this pass', async () => {
    const { acct, v } = claimed();
    const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] }, mirrors: { [v.azureId]: { accountId: acct._id } } });
    h.updateFromAzure.mockImplementation((async () => false) as never);

    await h.svc.runOnce();

    expect(h.insertDiscoveredFromAzure).not.toHaveBeenCalled(); // never a fallback to an insert
    expect(h.vmsRepo.recordInstanceId).not.toHaveBeenCalled();
    expect(h.start).not.toHaveBeenCalled();
    expect(h.deallocate).not.toHaveBeenCalled();
    expect(h.svc.getStatus()).toMatchObject({ lastRunOk: true, vms: 0 });
  });

  it.each(['refused', 'raced'] as const)('a fenced insert that is %s creates no row and leaves the VM alone this pass', async (outcome) => {
    const { acct, v } = claimed();
    const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] } });
    h.insertDiscoveredFromAzure.mockImplementation((async () => outcome) as never);

    await h.svc.runOnce();

    expect(h.vmsRepo.recordInstanceId).not.toHaveBeenCalled();
    expect(h.start).not.toHaveBeenCalled();
    expect(h.setProjectionMirror).not.toHaveBeenCalled();
    expect(h.svc.getStatus()).toMatchObject({ lastRunOk: true, vms: 0 });
  });

  it('a registry read that fails is a per-VM failure: no row, no power action, the pass goes on', async () => {
    const { acct, v } = claimed();
    const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] } });
    h.ownership.get.mockRejectedValueOnce(new Error('vm_claims document x is malformed: gen'));

    await h.svc.runOnce();

    expect(h.insertDiscoveredFromAzure).not.toHaveBeenCalled();
    expect(h.start).not.toHaveBeenCalled();
    expect(h.svc.getStatus().lastRunOk).toBe(true); // a per-VM failure is logged, like any other per-VM failure
  });

  describe('registry retention sweep (design §13.3)', () => {
    it('runs once per organization per pass with every VM id the organization listed (lowercase, claimed or not)', async () => {
      const a1 = account('oA', NONCE_A, 'one');
      const a2 = account('oA', NONCE_A, 'two');
      const mine = vm('Spot-Mine', managed({ [TAG.spotOrg]: NONCE_A }), 'running');
      const other = vm('Foreign', managed({ [TAG.spotOrg]: NONCE_B }), 'running');
      const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [{ ...a1, subscriptionId: 'sub-1' }, { ...a2, subscriptionId: 'sub-2' }] }, vmsBySub: { 'sub-1': [mine], 'sub-2': [other] } });

      await h.svc.runOnce();

      expect(h.ownership.sweepStale).toHaveBeenCalledTimes(1);
      const [orgId, ids] = h.ownership.sweepStale.mock.calls[0] as unknown as [string, Set<string>];
      expect(orgId).toBe('oA');
      expect([...ids].sort()).toEqual([mine.azureId.toLowerCase(), other.azureId.toLowerCase()].sort());
    });

    it('does NOT run when one of the organization\'s accounts failed to list (a VM on it would look unlisted)', async () => {
      const a1 = { ...account('oA', NONCE_A, 'one'), subscriptionId: 'sub-1' };
      const a2 = { ...account('oA', NONCE_A, 'two'), subscriptionId: 'sub-2' };
      const h = harness({
        orgIds: ['oA'], accountsByOrg: { oA: [a1, a2] }, vmsBySub: { 'sub-1': [], 'sub-2': [] },
        sessionOk: (ref) => ref.subscriptionId !== 'sub-2',
      });

      await h.svc.runOnce();

      expect(h.ownership.sweepStale).not.toHaveBeenCalled();
    });

    it('does NOT run when the organization\'s accounts could not be read', async () => {
      const h = harness({ orgIds: ['oA'], accountsByOrg: {}, vmsBySub: {} });
      h.accountsRepo.list.mockRejectedValueOnce(new Error('db down'));

      await h.svc.runOnce();

      expect(h.ownership.sweepStale).not.toHaveBeenCalled();
    });

    it('a failing sweep is logged and never fails the pass', async () => {
      const { acct, v } = claimed();
      const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [acct] }, vmsBySub: { 'sub-oA': [v] } });
      h.ownership.sweepStale.mockRejectedValueOnce(new Error('boom'));

      await h.svc.runOnce();

      expect(h.svc.getStatus()).toMatchObject({ lastRunOk: true, vms: 1 });
    });
  });
});


describe('LIV-P1-001 heartbeat startup ordering', () => {
  const persisted = { _id: 'oA', orgId: 'oA', lastRunAt: '2026-11-01T00:00:00.000Z', lastSuccessAt: '2026-10-31T23:00:00.000Z', consecutiveFailures: 5, updatedAt: '2026-11-01T00:00:00.000Z' };
  const deferred = <T>() => {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(r => { resolve = r; });
    return { promise, resolve };
  };
  const bootstrap = (svc: MtReconcileService) => {
    const prior = process.env.NODE_ENV;
    process.env.NODE_ENV = 'development';
    try { return Promise.resolve(svc.onApplicationBootstrap()); }
    finally { if (prior === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prior; }
  };
  beforeEach(() => { jest.useFakeTimers(); });
  afterEach(() => { jest.clearAllTimers(); jest.useRealTimers(); });

  it('does not start a pass or register an interval before heartbeat hydration resolves', async () => {
    const h = harness({ orgIds: [], accountsByOrg: {}, vmsBySub: {} });
    const read = deferred<typeof persisted[]>();
    (h.heartbeatRepo.getAll as jest.Mock).mockReturnValueOnce(read.promise);
    const boot = bootstrap(h.svc);
    expect(h.orgs.listActiveOrgIds).not.toHaveBeenCalled();
    expect(h.scheduler.addInterval).not.toHaveBeenCalled();
    read.resolve([]);
    await boot;
    expect(h.scheduler.addInterval).toHaveBeenCalledTimes(1);
    await h.svc.onModuleDestroy();
  });

  it('a manual pass concurrent with bootstrap shares the hydration gate and cannot overwrite it', async () => {
    const h = harness({ orgIds: [], accountsByOrg: {}, vmsBySub: {} });
    const read = deferred<typeof persisted[]>();
    (h.heartbeatRepo.getAll as jest.Mock).mockReturnValueOnce(read.promise);
    const boot = bootstrap(h.svc);
    const run = h.svc.runOnce();
    expect(h.orgs.listActiveOrgIds).not.toHaveBeenCalled();
    read.resolve([]);
    await Promise.all([boot, run]);
    expect(h.heartbeatRepo.getAll).toHaveBeenCalledTimes(1);
    await h.svc.onModuleDestroy();
  });

  it('a recovered failure remains a failed last observation until a fresh pass replaces it', async () => {
    const h = harness({ orgIds: [], accountsByOrg: {}, vmsBySub: {} });
    const pass = deferred<string[]>();
    (h.orgs.listActiveOrgIds as jest.Mock).mockReturnValueOnce(pass.promise);
    (h.heartbeatRepo.getAll as jest.Mock).mockResolvedValueOnce([persisted]);
    await bootstrap(h.svc);
    expect(h.svc.getOrgStatus('oA')).toMatchObject({ ok: false, consecutiveFailures: 5, lastRunAt: persisted.lastRunAt, anchored: true });
    expect(h.svc.getOrgStatus('oB').anchored).toBe(false);
    pass.resolve([]);
    await h.svc.onModuleDestroy();
  });

  it('bounds hydration at five seconds and never applies a late read over a fresh pass', async () => {
    const h = harness({ orgIds: ['oA'], accountsByOrg: { oA: [] }, vmsBySub: {} });
    const read = deferred<typeof persisted[]>();
    (h.heartbeatRepo.getAll as jest.Mock).mockReturnValueOnce(read.promise);
    const run = h.svc.runOnce();
    expect(h.orgs.listActiveOrgIds).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(5000);
    await run;
    expect(h.svc.getOrgStatus('oA')).toMatchObject({ ok: true, consecutiveFailures: 0 });
    read.resolve([persisted]);
    await jest.advanceTimersByTimeAsync(0);
    expect(h.svc.getOrgStatus('oA')).toMatchObject({ ok: true, consecutiveFailures: 0 });
    expect(h.heartbeatRepo.getAll).toHaveBeenCalledTimes(1);
  });

  it('shutdown during hydration prevents both interval registration and a first pass', async () => {
    const h = harness({ orgIds: [], accountsByOrg: {}, vmsBySub: {} });
    const read = deferred<typeof persisted[]>();
    (h.heartbeatRepo.getAll as jest.Mock).mockReturnValueOnce(read.promise);
    const boot = bootstrap(h.svc);
    await h.svc.onModuleDestroy();
    read.resolve([persisted]);
    await boot;
    expect(h.scheduler.addInterval).not.toHaveBeenCalled();
    expect(h.orgs.listActiveOrgIds).not.toHaveBeenCalled();
  });

  it('duplicate bootstrap calls share one hydration and register one loop', async () => {
    const h = harness({ orgIds: [], accountsByOrg: {}, vmsBySub: {} });
    const read = deferred<typeof persisted[]>();
    (h.heartbeatRepo.getAll as jest.Mock).mockReturnValueOnce(read.promise);
    const first = bootstrap(h.svc);
    const second = bootstrap(h.svc);
    read.resolve([]);
    await Promise.all([first, second]);
    expect(h.heartbeatRepo.getAll).toHaveBeenCalledTimes(1);
    expect(h.scheduler.addInterval).toHaveBeenCalledTimes(1);
    await h.svc.onModuleDestroy();
  });
});
