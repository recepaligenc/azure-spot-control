import { BoxActivityRegistry } from '../org/mt-vms/box-activity-registry';
import { WakeExpiryService } from './wake-expiry.service';
import { TAG } from '../azure/vm-tags';
import type { OrgContext } from '../org/org.service';
import type { ManagedBoxV1, PowerControlV1, ProviderSeamFactory } from '../providers/provider-seam';
import { armIdToLocator } from '../providers/azure/azure-locator';

const ctx: OrgContext = { userId: 'system', orgId: 'oeng', role: 'operator', subtreeIds: ['oeng'] };
const NONCE = 'n' + 'a'.repeat(24);
const NOW = 2_000_000;
// A well-formed ARM VM id (sub `s1` = account scope, rg `spot-rg`, name `box`) so the Step-4 seam fake parses {rg,name}
// from it with the SAME grammar the real Azure adapter uses, and the `compute.casOverrideTag('spot-rg','box',…)` holds.
const VM = { _id: 'vm-1', accountId: 'a1', azureId: '/subscriptions/s1/resourceGroups/spot-rg/providers/Microsoft.Compute/virtualMachines/box', name: 'box', resourceGroup: 'spot-rg' };
const ACCOUNT = { _id: 'a1', orgId: 'oeng', spOrgNonce: NONCE, source: 'sp-secret', subscriptionId: 's1', azureTenantId: 't1', spClientId: 'c', spSecretEnc: 'e' };
// The SECRETLESS seam ref the expiry clear mints (`accountRefFromAccountDoc(ctx, ACCOUNT)`) — what the seam forwards to
// the unchanged `compute.casOverrideTag` (the credential is minted+attached INSIDE the real adapter). Non-secret only.
const SEAM_REF = { provider: 'azure', accountScopeId: 's1', orgScopeId: 'oeng', accountRecordId: 'a1', azureTenantId: 't1', azureSpClientId: 'c', azureScopeRg: null, secretExpiresAt: null };

/**
 * The fake provider seam (Step-4 rewire): `forContext(ctx).power.casOverrideTag` DELEGATES to the test's `compute`
 * spy with the ARM-parsed {rg,name} — so the existing CAS assertions (the conditional `expectActionId` precondition +
 * the `{written}` lost-race signal) pin the SAME underlying Azure call through the seam path. The override-clear is the
 * only seam method WakeExpiryService calls.
 */
function makeSeams(compute: { casOverrideTag: jest.Mock }): ProviderSeamFactory<OrgContext> {
  const power: PowerControlV1 = {
    async getManagedBox(): Promise<ManagedBoxV1 | null> { throw new Error('WakeExpiryService never reads through the seam'); },
    async start(): Promise<void> { throw new Error('WakeExpiryService never starts through the seam'); },
    async stop(): Promise<void> { throw new Error('WakeExpiryService never stops through the seam'); },
    async casOverrideTag(ref, loc, expectActionId, next): Promise<{ written: boolean }> {
      const parsed = armIdToLocator(loc.resourceId)!;
      return compute.casOverrideTag(ref, parsed.resourceGroup, parsed.name, expectActionId, next);
    },
    async setScheduleTag(): Promise<void> { throw new Error('WakeExpiryService never sets a schedule through the seam'); },
    // W4 OBO delegated per-user methods — WakeExpiryService is a background path, never a user-delegated op (T7).
    async startAsUser(): Promise<void> { throw new Error('WakeExpiryService never performs a delegated user op'); },
    async stopAsUser(): Promise<void> { throw new Error('WakeExpiryService never performs a delegated user op'); },
    async casOverrideTagAsUser(): Promise<{ written: boolean }> { throw new Error('WakeExpiryService never performs a delegated user tag write'); },
  };
  return {
    forContext: () => ({
      power,
      cost: { managedSliceMtd: jest.fn(), accountTotalMtd: jest.fn(), accountTotalForOrgMtd: jest.fn() },
      identity: { credentialFor: jest.fn(), checkSession: jest.fn() },
      inventory: { listManagedBoxes: jest.fn() },
    }),
  };
}

function harness(over: { expired?: unknown[]; casWritten?: boolean; vm?: unknown; account?: unknown } = {}) {
  const auditRows: Array<{ action: string }> = [];
  const intents = {
    listExpired: jest.fn().mockResolvedValue('expired' in over ? over.expired : []),
    transition: jest.fn(),
  };
  const vms = {
    getByAzureId: jest.fn().mockResolvedValue('vm' in over ? over.vm : VM),
    get: jest.fn().mockResolvedValue('vm' in over ? over.vm : VM), // LIFE-1: the fresh fence read
  };
  const accounts = { get: jest.fn().mockResolvedValue('account' in over ? over.account : ACCOUNT) };
  const audit = { append: jest.fn(async (_c, e) => { auditRows.push(e); return e; }) };
  const compute = { casOverrideTag: jest.fn().mockResolvedValue({ written: over.casWritten ?? true }) };
  const seams = makeSeams(compute);
  const boxActivity = new BoxActivityRegistry();
  const svc = new WakeExpiryService(intents as never, vms as never, accounts as never, audit as never, seams, boxActivity);
  return { svc, intents, vms, accounts, audit, auditRows, compute, seams, boxActivity };
}

const expiredIntent = (over: Record<string, unknown> = {}) => ({ _id: 'i1', boxAzureId: VM.azureId, actionId: 'k-mine', state: 'starting', ...over });

describe('WakeExpiryService.sweepOrg (§2.1 — the SOLE override-tag clearer; CAS on the live actionId)', () => {
  it('clears the override via a CONDITIONAL CAS on the wake\'s OWN actionId, marks the intent expired, audits', async () => {
    const h = harness({ expired: [expiredIntent()], casWritten: true });
    const r = await h.svc.sweepOrg(ctx, NOW);
    expect(r).toEqual({ cleared: 1, skipped: 0 });
    expect(h.compute.casOverrideTag).toHaveBeenCalledWith(SEAM_REF, 'spot-rg', 'box', 'k-mine', expect.objectContaining({ [TAG.manualOverride]: 'none' }));
    expect(h.intents.transition).toHaveBeenCalledWith(ctx, 'i1', { state: 'expired' });
    expect(h.auditRows.map((a) => a.action)).toContain('wake-expired');
  });

  it('a CAS CONFLICT (a fresher wake/manual action re-stamped the tag) → NO-OP: the override is NOT cleared, never clobbered', async () => {
    const h = harness({ expired: [expiredIntent()], casWritten: false });
    const r = await h.svc.sweepOrg(ctx, NOW);
    expect(r).toEqual({ cleared: 0, skipped: 1 });
    // the intent is retired but the audit is NOT a clear-success, and the tag write returned written:false (no clobber).
    expect(h.auditRows.map((a) => a.action)).not.toContain('wake-expired');
    expect(h.intents.transition).toHaveBeenCalledWith(ctx, 'i1', { state: 'expired' });
  });

  it('the conditional CAS keys on the EXPIRING wake\'s actionId — never wakeRequestId (the §2.1 concurrency authority)', async () => {
    const h = harness({ expired: [expiredIntent({ actionId: 'k-2', wakeRequestId: 'w-other' })], casWritten: true });
    await h.svc.sweepOrg(ctx, NOW);
    expect(h.compute.casOverrideTag.mock.calls[0][3]).toBe('k-2'); // the 4th arg (expectActionId) is the actionId
  });

  it('a vanished box/account → the orphaned intent is marked expired WITHOUT any tag write (no clobber, no crash)', async () => {
    const h = harness({ expired: [expiredIntent()], vm: null });
    const r = await h.svc.sweepOrg(ctx, NOW);
    expect(r).toEqual({ cleared: 0, skipped: 1 });
    expect(h.compute.casOverrideTag).not.toHaveBeenCalled();
    expect(h.intents.transition).toHaveBeenCalledWith(ctx, 'i1', { state: 'expired' });
  });

  it('no expired wakes → no-op (cleared 0, skipped 0), zero tag writes', async () => {
    const h = harness({ expired: [] });
    const r = await h.svc.sweepOrg(ctx, NOW);
    expect(r).toEqual({ cleared: 0, skipped: 0 });
    expect(h.compute.casOverrideTag).not.toHaveBeenCalled();
  });
});

describe('WakeExpiryService — LIFE-1: no tag write on a box being deleted, and the wake is NOT retired', () => {
  it('a FENCED box: no CAS, the intent stays open for a later sweep (if the delete fails, the override must still go)', async () => {
    const h = harness({ expired: [expiredIntent()], vm: { ...VM, deleting: 'op_1' } });
    const r = await h.svc.sweepOrg(ctx, NOW);
    expect(r).toEqual({ cleared: 0, skipped: 1 });
    expect(h.compute.casOverrideTag).not.toHaveBeenCalled();
    expect(h.intents.transition).not.toHaveBeenCalled();
  });

  it('a delete RUNNING in this process: skipped the same way, and the registry is left clean', async () => {
    const h = harness({ expired: [expiredIntent()] });
    h.boxActivity.tryBeginDelete(VM._id);
    const r = await h.svc.sweepOrg(ctx, NOW);
    expect(r).toEqual({ cleared: 0, skipped: 1 });
    expect(h.compute.casOverrideTag).not.toHaveBeenCalled();
    h.boxActivity.endDelete(VM._id);
    expect(h.boxActivity.tryBeginAction(VM._id)).toBe(true);
  });
});

describe('W4B review round 1 — expiry', () => {
  it('a row GONE since the sweep read it gets no tag write', async () => {
    const h = harness({ expired: [expiredIntent()] });
    h.vms.get.mockResolvedValue(null);
    const r = await h.svc.sweepOrg(ctx, NOW);
    expect(r).toEqual({ cleared: 0, skipped: 1 });
    expect(h.compute.casOverrideTag).not.toHaveBeenCalled();
  });
});
