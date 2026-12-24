/**
 * Spec for AzurePowerControl (the Azure realization of PowerControlV1) — it DELEGATES to the EXISTING
 * AzureComputeService (getManagedVm/start/deallocate/casOverrideTag), with that service MOCKED. ZERO live Azure.
 * Covers getManagedBox normalization, start mapping each failure → a DISTINCT SpotBlockClass (never collapsed),
 * stop → deallocate (retain the managed-disk root), the casOverrideTag pass-through, and the A3 grammar/ARM-id
 * authority cases — each asserting NO side effect (start/deallocate call-count 0 on a refused id).
 */
import { AzurePowerControl, AzurePowerError } from './azure-power-control';
import type { AccountRefV1, VmLocatorV1, TagMap } from '../provider-seam';
import type { ManagedVm } from '../../azure/vm-tags';
import type { AccountRef } from '../../azure/azure-credential';
import { makeDelegatedUserCredential } from '../../auth/obo/delegated-credential';

const SUB = '11111111-1111-1111-1111-111111111111';
const ARM_ID = `/subscriptions/${SUB}/resourceGroups/rg-dev/providers/Microsoft.Compute/virtualMachines/box-1`;
const ACCT: AccountRefV1 = { provider: 'azure', accountScopeId: SUB, orgScopeId: 'org-1', accountRecordId: 'a-1', azureTenantId: 'tenant-abc', azureSpClientId: 'sp-1' };
const LOC: VmLocatorV1 = { resourceId: ARM_ID, name: 'box-1' };

const azError = (message: string, statusCode?: number) => Object.assign(new Error(message), { statusCode });

const managedVm = (over: Partial<ManagedVm> = {}): ManagedVm => ({
  azureId: ARM_ID,
  name: 'box-1',
  resourceGroup: 'rg-dev',
  region: 'uksouth',
  size: 'Standard_D2s_v5',
  priority: 'spot',
  powerState: 'deallocated',
  tags: { managedBy: 'spot-gatekeeper', spotOrg: 'org-nonce-1' },
  ...over,
});

/** A fake AzureComputeService recording every call (so a "no side effect" assertion is call-count-based). It also
 *  captures the `account` arg of each call so the credential-bearing-port test can assert the attached credential. */
class FakeCompute {
  calls: Array<{ method: string; rg: string; name: string; account: AccountRef; args: unknown[] }> = [];
  constructor(
    private readonly handlers: {
      getManagedVm?: () => ManagedVm | null | Promise<ManagedVm | null>;
      start?: () => void | Promise<void>;
      deallocate?: () => void | Promise<void>;
      casOverrideTag?: () => { written: boolean } | Promise<{ written: boolean }>;
      mergeScheduleTags?: () => void | Promise<void>;
    } = {},
  ) {}
  count(method: string): number {
    return this.calls.filter((c) => c.method === method).length;
  }
  async getManagedVm(account: AccountRef, rg: string, name: string): Promise<ManagedVm | null> {
    this.calls.push({ method: 'getManagedVm', rg, name, account, args: [] });
    return this.handlers.getManagedVm ? this.handlers.getManagedVm() : null;
  }
  async start(account: AccountRef, rg: string, name: string): Promise<void> {
    this.calls.push({ method: 'start', rg, name, account, args: [] });
    if (this.handlers.start) await this.handlers.start();
  }
  async deallocate(account: AccountRef, rg: string, name: string): Promise<void> {
    this.calls.push({ method: 'deallocate', rg, name, account, args: [] });
    if (this.handlers.deallocate) await this.handlers.deallocate();
  }
  async casOverrideTag(account: AccountRef, rg: string, name: string, expectActionId: string | null, patch: TagMap) {
    this.calls.push({ method: 'casOverrideTag', rg, name, account, args: [expectActionId, patch] });
    return this.handlers.casOverrideTag ? this.handlers.casOverrideTag() : { written: true };
  }
  async mergeScheduleTags(account: AccountRef, rg: string, name: string, patch: Record<string, string>): Promise<void> {
    this.calls.push({ method: 'mergeScheduleTags', rg, name, account, args: [patch] });
    if (this.handlers.mergeScheduleTags) await this.handlers.mergeScheduleTags();
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const power = (fake: FakeCompute) => new AzurePowerControl(fake as any);

describe('AzurePowerControl.getManagedBox — delegate to AzureComputeService.getManagedVm, normalize → ManagedBoxV1', () => {
  it('maps the managed VM to the canonical box (deallocated, spot, managed-disk root, tags carried)', async () => {
    const fake = new FakeCompute({ getManagedVm: () => managedVm() });
    const box = await power(fake).getManagedBox(ACCT, LOC);
    expect(box).toMatchObject({
      resourceId: ARM_ID,
      powerState: 'deallocated',
      priority: 'spot',
      rootDeviceType: 'managed-disk',
    });
    expect(box!.tags.managedBy).toBe('spot-gatekeeper');
    // delegated with the parsed {rg,name}, never the raw ARM id
    const call = fake.calls.find((c) => c.method === 'getManagedVm')!;
    expect(call).toMatchObject({ rg: 'rg-dev', name: 'box-1' });
  });

  it('LIFE-1 W6: the VM\'s zones pass through ([] = regional); absent when the read did not return them', async () => {
    const zonal = await power(new FakeCompute({ getManagedVm: () => managedVm({ zones: ['3'] }) })).getManagedBox(ACCT, LOC);
    expect(zonal?.zones).toEqual(['3']);
    const regional = await power(new FakeCompute({ getManagedVm: () => managedVm({ zones: [] }) })).getManagedBox(ACCT, LOC);
    expect(regional?.zones).toEqual([]);
    const unread = await power(new FakeCompute({ getManagedVm: () => managedVm() })).getManagedBox(ACCT, LOC);
    expect(unread && 'zones' in unread).toBe(false);
  });

  it('passes an UNKNOWN priority through as unknown — never collapsed to regular (2026-09-19)', async () => {
    const fake = new FakeCompute({ getManagedVm: () => managedVm({ priority: 'unknown' as never, powerState: 'running' }) });
    const box = await power(fake).getManagedBox(ACCT, LOC);
    expect(box?.priority).toBe('unknown');
  });

  it('maps an ondemand priority → regular (the seam vocabulary; eviction is spot-only)', async () => {
    const fake = new FakeCompute({ getManagedVm: () => managedVm({ priority: 'ondemand', powerState: 'running' }) });
    const box = await power(fake).getManagedBox(ACCT, LOC);
    expect(box).toMatchObject({ priority: 'regular', powerState: 'running' });
  });

  // BLOCKER #1 (seam-rewire-DESIGN §2.0): resourceId is the LIVE id from the cloud read, NOT the echoed request id.
  it('returns the LIVE vm.azureId as resourceId (not the echoed request id) — so the consumer guard sees the real id', async () => {
    const fake = new FakeCompute({ getManagedVm: () => managedVm() });
    const box = await power(fake).getManagedBox(ACCT, LOC);
    expect(box!.resourceId).toBe(ARM_ID); // here the live id == the requested id (no reuse) — they agree
  });

  it('NAME-REUSE detected: a delete+recreate at the same RG+name yields a DIFFERENT live id → getManagedBox returns the LIVE id', async () => {
    // The live VM occupying rg-dev/box-1 is a DIFFERENT resource (a recreate) — its azureId differs from the request.
    const RECREATED_ID = `/subscriptions/${SUB}/resourceGroups/rg-dev/providers/Microsoft.Compute/virtualMachines/box-1-RECREATED-GUID`;
    const fake = new FakeCompute({ getManagedVm: () => managedVm({ azureId: RECREATED_ID }) });
    const box = await power(fake).getManagedBox(ACCT, LOC);
    // the seam surfaces the LIVE identity — an echoed request id would have HIDDEN the reuse and defeated the guard.
    expect(box!.resourceId).toBe(RECREATED_ID);
    expect(box!.resourceId).not.toBe(LOC.resourceId);
    // the consumer's guard (managed.resourceId === expected) therefore FIRES (mismatch) instead of being trivially true.
    expect(box!.resourceId === LOC.resourceId).toBe(false);
  });

  it('carries Azure timeCreated as createdAt, and omits it when the read did not return one (disk-ay-basi-hatasi)', async () => {
    const withTime = await power(new FakeCompute({ getManagedVm: () => managedVm({ createdAt: '2026-11-05T20:33:00.000Z' }) })).getManagedBox(ACCT, LOC);
    expect(withTime!.createdAt).toBe('2026-11-05T20:33:00.000Z');
    const without = await power(new FakeCompute({ getManagedVm: () => managedVm() })).getManagedBox(ACCT, LOC);
    expect('createdAt' in without!).toBe(false); // never invented
  });

  it('returns null when the existing service says the VM is unmanaged/vanished (the isolation gate)', async () => {
    const fake = new FakeCompute({ getManagedVm: () => null });
    expect(await power(fake).getManagedBox(ACCT, LOC)).toBeNull();
  });

  it('A3: a malformed/free-form id is REFUSED before any delegation (zero AzureComputeService calls)', async () => {
    const fake = new FakeCompute({ getManagedVm: () => managedVm() });
    await expect(power(fake).getManagedBox(ACCT, { resourceId: '../../etc', name: '' })).rejects.toBeInstanceOf(
      AzurePowerError,
    );
    expect(fake.calls).toHaveLength(0);
  });

  it("A3: an ARM id whose subscription ≠ the account scope is REFUSED (cross-account IDOR, zero calls)", async () => {
    const fake = new FakeCompute({ getManagedVm: () => managedVm() });
    const foreign: VmLocatorV1 = {
      resourceId: `/subscriptions/99999999-9999-9999-9999-999999999999/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/box-1`,
      name: 'box-1',
    };
    await expect(power(fake).getManagedBox(ACCT, foreign)).rejects.toMatchObject({ category: 'cross_account' });
    expect(fake.calls).toHaveLength(0);
  });

  it('A3: a parallel name field that contradicts the ARM id is REFUSED (the ARM id is the authority, zero calls)', async () => {
    const fake = new FakeCompute({ getManagedVm: () => managedVm() });
    const tampered: VmLocatorV1 = { resourceId: ARM_ID, name: 'box-OTHER' };
    await expect(power(fake).getManagedBox(ACCT, tampered)).rejects.toBeInstanceOf(AzurePowerError);
    expect(fake.calls).toHaveLength(0);
  });
});

// seam-rewire-DESIGN open-question 10 — getManagedBox carries the RICH worker fields the reconcile worker needs for
// the org Mongo MIRROR (name/rg/region/size/maxPrice/evictionPolicy), the eviction audit (`${size}@${region}`), and
// external-resize detection (prior.size vs live.size). These are a pure RE-SHAPE of the SAME getManagedVm read.
describe('AzurePowerControl.getManagedBox — RICH worker fields (a re-shape of getManagedVm, NO new live call)', () => {
  it('carries name/resourceGroup/region/size/maxPrice/evictionPolicy + parsed coordinates from getManagedVm', async () => {
    const fake = new FakeCompute({ getManagedVm: () => managedVm({ maxPrice: -1, evictionPolicy: 'Deallocate' }) });
    const box = await power(fake).getManagedBox(ACCT, LOC);
    expect(box).toMatchObject({
      name: 'box-1',
      resourceGroup: 'rg-dev', // Azure-ONLY (AWS/GCP have no resource-group)
      region: 'uksouth',
      size: 'Standard_D2s_v5',
      maxPrice: -1, // `-1` = up to on-demand — passed through verbatim, never $0-faked
      evictionPolicy: 'Deallocate', // DISTINCT spot-taxonomy concept (never collapsed with maxPrice)
      coordinates: { group: 'rg-dev', name: 'box-1' },
    });
    // EXACTLY ONE underlying getManagedVm read — the rich fields are a re-shape, never an extra call.
    expect(fake.count('getManagedVm')).toBe(1);
  });

  it('an on-demand / unset-bid VM leaves maxPrice/evictionPolicy undefined (never faked $0/empty)', async () => {
    const fake = new FakeCompute({ getManagedVm: () => managedVm({ maxPrice: undefined, evictionPolicy: undefined }) });
    const box = await power(fake).getManagedBox(ACCT, LOC);
    expect(box!.maxPrice).toBeUndefined();
    expect(box!.evictionPolicy).toBeUndefined();
    expect(box!.size).toBe('Standard_D2s_v5'); // size still carried
  });
});

describe('AzurePowerControl.start — delegate to deallocate-aware start, map each failure → a DISTINCT SpotBlockClass', () => {
  it('starts a deallocated box (delegates to AzureComputeService.start with the parsed {rg,name})', async () => {
    const fake = new FakeCompute();
    await power(fake).start(ACCT, LOC);
    expect(fake.count('start')).toBe(1);
    expect(fake.calls[0]).toMatchObject({ method: 'start', rg: 'rg-dev', name: 'box-1' });
  });

  it.each([
    ['Allocation failed: zonalAllocationFailed', 'capacity'],
    ['QuotaExceeded: regional cores quota', 'quota'],
    ['OverbudgetException: exceeds the max price you set', 'spot_price_too_low'],
    ['SkuNotAvailable: not available in the location', 'sku_region_unavailable'],
  ])('maps a "%s" start failure → AzurePowerError category %s (reuses the azure-error taxonomy, never diverged)', async (msg, category) => {
    const fake = new FakeCompute({
      start: () => {
        throw azError(msg);
      },
    });
    await expect(power(fake).start(ACCT, LOC)).rejects.toMatchObject({ category, op: 'start' });
  });
});

describe('AzurePowerControl.stop — delegate to deallocate (retain the managed-disk root, never delete)', () => {
  it('maps stop → AzureComputeService.deallocate (Azure roots are managed-disk → always stoppable)', async () => {
    const fake = new FakeCompute();
    await power(fake).stop(ACCT, LOC);
    expect(fake.count('deallocate')).toBe(1);
    expect(fake.calls.map((c) => c.method)).toEqual(['deallocate']);
  });

  it('surfaces a deallocate failure as a typed AzurePowerError (sanitized category, never a raw SDK message)', async () => {
    const fake = new FakeCompute({
      deallocate: () => {
        throw azError('AuthorizationFailed', 403);
      },
    });
    await expect(power(fake).stop(ACCT, LOC)).rejects.toMatchObject({ category: 'forbidden', op: 'stop' });
  });
});

describe('AzurePowerControl.casOverrideTag — pass through to AzureComputeService.casOverrideTag (the CAS lives in the service)', () => {
  const next: TagMap = { manualOverrideMeta: JSON.stringify({ actionId: 'new' }), manualOverride: 'run' };

  it('delegates the expectActionId + patch and returns the {written} result (written:true)', async () => {
    const fake = new FakeCompute({ casOverrideTag: () => ({ written: true }) });
    const res = await power(fake).casOverrideTag(ACCT, LOC, 'expected', next);
    expect(res).toEqual({ written: true });
    const call = fake.calls.find((c) => c.method === 'casOverrideTag')!;
    expect(call).toMatchObject({ rg: 'rg-dev', name: 'box-1', args: ['expected', next] });
  });

  it('propagates a CAS miss ({written:false}) so a lost race is observable (no silent clobber)', async () => {
    const fake = new FakeCompute({ casOverrideTag: () => ({ written: false }) });
    expect(await power(fake).casOverrideTag(ACCT, LOC, 'expected', next)).toEqual({ written: false });
  });

  it('A3: REFUSES a malformed id before delegating the CAS (zero service calls)', async () => {
    const fake = new FakeCompute();
    await expect(power(fake).casOverrideTag(ACCT, { resourceId: 'not-an-arm-id', name: '' }, null, next)).rejects.toBeInstanceOf(
      AzurePowerError,
    );
    expect(fake.calls).toHaveLength(0);
  });
});

describe('AzurePowerControl.setScheduleTag — delegate to AzureComputeService.mergeScheduleTags (Wave 3, safe merge)', () => {
  const SCHEDULE = { enabled: true, openUk: '08:00', closeUk: '18:00', days: [1, 2, 3, 4, 5] };

  it('maps the cloud-neutral schedule → the four TAG.schedule* keys + delegates with the parsed {rg,name}', async () => {
    const fake = new FakeCompute();
    await power(fake).setScheduleTag(ACCT, LOC, SCHEDULE);
    const call = fake.calls.find((c) => c.method === 'mergeScheduleTags')!;
    expect(call).toMatchObject({ rg: 'rg-dev', name: 'box-1' }); // parsed from the canonical ARM id, never the raw id
    expect(call.args[0]).toEqual({ scheduleEnabled: 'true', openUk: '08:00', closeUk: '18:00', days: '1,2,3,4,5' });
  });

  it('a DISABLED schedule writes scheduleEnabled=false + empty window keys (clears the window)', async () => {
    const fake = new FakeCompute();
    await power(fake).setScheduleTag(ACCT, LOC, { enabled: false, openUk: null, closeUk: null, days: [] });
    const call = fake.calls.find((c) => c.method === 'mergeScheduleTags')!;
    expect(call.args[0]).toEqual({ scheduleEnabled: 'false', openUk: '', closeUk: '', days: '' });
  });

  it('A3: a malformed id is REFUSED before any delegation (zero AzureComputeService calls)', async () => {
    const fake = new FakeCompute();
    await expect(power(fake).setScheduleTag(ACCT, { resourceId: 'not-an-arm-id', name: '' }, SCHEDULE)).rejects.toBeInstanceOf(AzurePowerError);
    expect(fake.calls).toHaveLength(0);
  });

  it('A3: a cross-account id (subscription ≠ scope) is REFUSED (cross-account IDOR, zero calls)', async () => {
    const fake = new FakeCompute();
    const foreign: VmLocatorV1 = {
      resourceId: `/subscriptions/99999999-9999-9999-9999-999999999999/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/box-1`,
      name: 'box-1',
    };
    await expect(power(fake).setScheduleTag(ACCT, foreign, SCHEDULE)).rejects.toMatchObject({ category: 'cross_account' });
    expect(fake.calls).toHaveLength(0);
  });

  it('surfaces a delegate failure as a typed AzurePowerError (sanitized category, never a raw SDK message)', async () => {
    const fake = new FakeCompute({ mergeScheduleTags: () => { throw azError('AuthorizationFailed', 403); } });
    await expect(power(fake).setScheduleTag(ACCT, LOC, SCHEDULE)).rejects.toMatchObject({ category: 'forbidden', op: 'setScheduleTag' });
  });
});

describe('AzurePowerControl — DI / wiring guard', () => {
  it('throws a clear not-wired error when no AzureComputeService is injected (live = GATE-D)', async () => {
    const unwired = new AzurePowerControl();
    await expect(unwired.getManagedBox(ACCT, LOC)).rejects.toThrow(/not wired/i);
  });

  it('setScheduleTag also throws not-wired when no AzureComputeService is injected (live = GATE-D)', async () => {
    const unwired = new AzurePowerControl();
    await expect(unwired.setScheduleTag(ACCT, LOC, { enabled: false, openUk: null, closeUk: null, days: [] })).rejects.toThrow(/not wired/i);
  });
});

// The credential-bearing port (seam-rewire-DESIGN §1.3 Option A): when a credential SOURCE is wired, the adapter mints
// internally + attaches the opaque TokenCredential to the Azure-INTERNAL AccountRef BEFORE delegating — so a SECRETLESS
// AccountRefV1 never reaches the live service without its credential. Unwired, the bare ref is delegated exactly as before.
describe('AzurePowerControl — credential-bearing port (mint + attach adapter-side, mocked)', () => {
  const minted = { getToken: jest.fn() } as unknown as import('@azure/identity').TokenCredential;
  const credSource = jest.fn(async (_acct: AccountRefV1) => ({ provider: 'azure' as const, tokenCredential: minted, expiresAt: null }));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const poweredWithCred = (fake: FakeCompute) => new AzurePowerControl(fake as any, credSource);
  beforeEach(() => credSource.mockClear());

  it('start: mints + attaches the credential so the delegated AccountRef carries the TokenCredential (no bare ref to the live service)', async () => {
    const fake = new FakeCompute();
    await poweredWithCred(fake).start(ACCT, LOC);
    expect(credSource).toHaveBeenCalledTimes(1);
    const call = fake.calls.find((c) => c.method === 'start')!;
    // the Azure-internal AccountRef handed to the service carries the minted credential — NOT a bare secretless ref.
    expect((call.account as unknown as { tokenCredential?: unknown }).tokenCredential).toBe(minted);
    // SECRETLESS preserved: no decrypted string secret was introduced on the ref.
    expect((call.account as unknown as Record<string, unknown>).spSecret).toBeUndefined();
  });

  it('getManagedBox: the read also carries the attached credential', async () => {
    const fake = new FakeCompute({ getManagedVm: () => managedVm() });
    await poweredWithCred(fake).getManagedBox(ACCT, LOC);
    const call = fake.calls.find((c) => c.method === 'getManagedVm')!;
    expect((call.account as unknown as { tokenCredential?: unknown }).tokenCredential).toBe(minted);
  });

  it('NEGATIVE: a refused id (malformed) is rejected with NO credential mint (no leak before the id-authority gate)', async () => {
    const fake = new FakeCompute();
    await expect(poweredWithCred(fake).start(ACCT, { resourceId: '../../etc', name: '' })).rejects.toBeInstanceOf(AzurePowerError);
    expect(credSource).not.toHaveBeenCalled(); // the mint happens ONLY after the grammar/IDOR gate passes
    expect(fake.calls).toHaveLength(0);
  });

  it('NEGATIVE: a cross-account id is rejected with NO credential mint (the IDOR gate precedes the mint)', async () => {
    const fake = new FakeCompute();
    const foreign: VmLocatorV1 = {
      resourceId: `/subscriptions/99999999-9999-9999-9999-999999999999/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/box-1`,
      name: 'box-1',
    };
    await expect(poweredWithCred(fake).start(ACCT, foreign)).rejects.toMatchObject({ category: 'cross_account' });
    expect(credSource).not.toHaveBeenCalled();
  });

  it('UNWIRED (no credential source): the bare secretless ref is delegated exactly as before — behavior preserved', async () => {
    const fake = new FakeCompute();
    await power(fake).start(ACCT, LOC); // no credSource injected
    const call = fake.calls.find((c) => c.method === 'start')!;
    expect((call.account as unknown as { tokenCredential?: unknown }).tokenCredential).toBeUndefined();
  });
});

// ── W4 OBO delegated per-user methods (AUTH-ARCHITECTURE §3d) ────────────────────────────────────────────────────
// startAsUser/stopAsUser/casOverrideTagAsUser attach the USER's DELEGATED credential (`cred.tokenCredential`) and DO
// NOT route through the workload credential source — the T4 boundary. The id-authority gates still fire (grammar/IDOR).
describe('AzurePowerControl — OBO delegated per-user methods (attach the USER cred, NOT the workload)', () => {
  const delegatedTokenCredential = { getToken: jest.fn() } as unknown as import('@azure/identity').TokenCredential;
  const delegatedCred = makeDelegatedUserCredential({ token: 'ignored', expiresAt: Date.now() + 60_000, onBehalfOf: { userId: 'u', tid: 'tenant-abc', oid: 'o' } });
  // replace the wrapped credential with our spyable one so we can assert exactly it is attached (not the workload).
  Object.assign(delegatedCred as unknown as { tokenCredential: unknown }, { tokenCredential: delegatedTokenCredential });
  // a workload credential SOURCE that MUST NOT be consulted on the delegated path (proves no workload mint).
  const workloadSource = jest.fn(async () => ({ provider: 'azure' as const, tokenCredential: { getToken: jest.fn() } as unknown as import('@azure/identity').TokenCredential, expiresAt: null }));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const poweredWithWorkload = (fake: FakeCompute) => new AzurePowerControl(fake as any, workloadSource);
  beforeEach(() => workloadSource.mockClear());

  it('startAsUser: delegates to compute.start with the DELEGATED credential attached, WITHOUT calling the workload source', async () => {
    const fake = new FakeCompute();
    await poweredWithWorkload(fake).startAsUser(ACCT, LOC, delegatedCred);
    const call = fake.calls.find((c) => c.method === 'start')!;
    expect(call.rg).toBe('rg-dev');
    expect((call.account as unknown as { tokenCredential?: unknown }).tokenCredential).toBe(delegatedTokenCredential); // the USER's cred
    expect(workloadSource).not.toHaveBeenCalled(); // NEVER mints the workload identity for a delegated op (T4)
  });

  it('stopAsUser: delegates to compute.deallocate with the DELEGATED credential (retain-disk), no workload mint', async () => {
    const fake = new FakeCompute();
    await poweredWithWorkload(fake).stopAsUser(ACCT, LOC, delegatedCred);
    const call = fake.calls.find((c) => c.method === 'deallocate')!;
    expect((call.account as unknown as { tokenCredential?: unknown }).tokenCredential).toBe(delegatedTokenCredential);
    expect(workloadSource).not.toHaveBeenCalled();
  });

  it('casOverrideTagAsUser: delegates to compute.casOverrideTag with the DELEGATED credential + the patch, no workload mint', async () => {
    const fake = new FakeCompute();
    const patch: TagMap = { manualOverride: 'run' };
    const res = await poweredWithWorkload(fake).casOverrideTagAsUser(ACCT, LOC, delegatedCred, null, patch);
    expect(res).toEqual({ written: true });
    const call = fake.calls.find((c) => c.method === 'casOverrideTag')!;
    expect((call.account as unknown as { tokenCredential?: unknown }).tokenCredential).toBe(delegatedTokenCredential);
    expect(call.args).toEqual([null, patch]);
    expect(workloadSource).not.toHaveBeenCalled();
  });

  it('startAsUser fully AWAITS + maps an Azure 403 → a typed forbidden AzurePowerError (throws BEFORE returning, codex R3)', async () => {
    const fake = new FakeCompute({ start: () => { throw azError('AuthorizationFailed: does not have authorization', 403); } });
    await expect(poweredWithWorkload(fake).startAsUser(ACCT, LOC, delegatedCred)).rejects.toMatchObject({ category: 'forbidden' });
  });

  it('startAsUser: a malformed id is REFUSED before any delegation (id-authority gate still fires, zero calls)', async () => {
    const fake = new FakeCompute();
    await expect(poweredWithWorkload(fake).startAsUser(ACCT, { resourceId: '../../etc', name: '' }, delegatedCred)).rejects.toBeInstanceOf(AzurePowerError);
    expect(fake.calls).toHaveLength(0);
  });

  it('startAsUser: a cross-account id is REFUSED (IDOR gate) before any delegation', async () => {
    const fake = new FakeCompute();
    const foreign: VmLocatorV1 = { resourceId: `/subscriptions/99999999-9999-9999-9999-999999999999/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/box-1`, name: 'box-1' };
    await expect(poweredWithWorkload(fake).startAsUser(ACCT, foreign, delegatedCred)).rejects.toMatchObject({ category: 'cross_account' });
    expect(fake.calls).toHaveLength(0);
  });
});
