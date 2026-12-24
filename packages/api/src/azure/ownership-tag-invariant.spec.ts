/**
 * THE OWNERSHIP-TAG INVARIANT (codex 2026-10-21, F1 + F3 — one defect shape, closed in one rule): a write onto an
 * EXISTING resource may add this org's claim or confirm it, never replace another owner's. Pinned on the pure rule and
 * on every path that writes ownership tags onto an existing resource — the adoption claim, the disk stamp and the
 * public-IP stamp. (Create paths tag only resources the app just made; `ensureVnetSubnet` already refuses a foreign
 * network.) Recorded search: `\[TAG.spotOrg\]:|\[TAG.managedBy\]:|orgClaimTags\(` over packages/api/src, non-spec.
 */
import { AzureComputeService } from './azure-compute.service';
import { AzureDiskService } from './azure-disk.service';
import { AzureNetworkService } from './azure-network.service';
import { foreignOwnershipTag, vmBelongsToOrgAccount } from './spot-org-gate';
import { ClaimRefusedBeforeWriteError, SafeAzureError } from './azure-error';
import { LiveTagWriteGatedError } from './live-tag-write-gate';
import { MANAGED_BY_VALUE, TAG } from './vm-tags';
import { testOnlyLedgerToken } from '../org/ownership/__test-support__/test-ledger-token';

/** A done long-running-update poller — the shape `disks.beginUpdate` returns for a synchronous 200. */
const donePoller = () => ({ isDone: () => true, toString: () => '{}', getOperationState: () => ({ status: 'succeeded' }), pollUntilDone: async () => ({}) });
/** A fake `disks` collection whose tags CHANGE when an update lands, so the post-write verification read sees the write. */
const fakeDisks = (tagsByName: Record<string, Record<string, string>>, update: jest.Mock) => ({
  get: async (_rg: string, name: string) => ({ tags: tagsByName[name] }),
  beginUpdate: async (rg: string, name: string, body: { tags: Record<string, string> }) => { update(rg, name, body); tagsByName[name] = body.tags; return donePoller(); },
});
/** A fake `publicIPAddresses` collection with the same property for `updateTags`. */
const fakeIps = (initial: Record<string, string>, write: jest.Mock) => {
  let tags = initial;
  return {
    get: async () => ({ tags }),
    updateTags: async (rg: string, name: string, body: { tags: Record<string, string> }) => { write(rg, name, body); tags = body.tags; return {}; },
  };
};

const OURS = 'n' + 'a'.repeat(24);
const THEIRS = 'n' + 'f'.repeat(24);

describe('foreignOwnershipTag — the canonical rule (hostile table)', () => {
  it.each([
    ['no tags at all', {}, null],
    ['managedBy ours, no spotOrg (not yet claimed by any org)', { [TAG.managedBy]: MANAGED_BY_VALUE }, null],
    ['fully ours', { [TAG.managedBy]: MANAGED_BY_VALUE, [TAG.spotOrg]: OURS }, null],
    ['managedBy stripped, OUR nonce survives', { [TAG.spotOrg]: OURS }, null],
    ['blank spotOrg is no owner', { [TAG.spotOrg]: '' }, null],
    ['whitespace spotOrg is no owner', { [TAG.spotOrg]: '   ' }, null],
    ['blank managedBy is no owner', { [TAG.managedBy]: '' }, null],
    ['explicit undefined values', { [TAG.managedBy]: undefined, [TAG.spotOrg]: undefined }, null],
    ['another tool\'s marker', { [TAG.managedBy]: 'other-tool' }, 'managedBy'],
    ['managedBy stripped, ANOTHER org\'s nonce survives', { [TAG.spotOrg]: THEIRS }, 'spotOrg'],
    ['managed by us but claimed by another org', { [TAG.managedBy]: MANAGED_BY_VALUE, [TAG.spotOrg]: THEIRS }, 'spotOrg'],
    ['the same nonce under different case is a different owner', { [TAG.spotOrg]: OURS.toUpperCase() }, 'spotOrg'],
    ['null is no owner (absent)', { [TAG.managedBy]: null, [TAG.spotOrg]: null }, null],
    ['a NON-STRING managedBy from a malformed tag map is an owner we cannot rule out (R2-2)', { [TAG.managedBy]: 7 }, 'managedBy'],
    ['a NON-STRING spotOrg is an owner we cannot rule out (R2-2)', { [TAG.spotOrg]: { org: 'x' } }, 'spotOrg'],
    // R3-1 — Azure tag NAMES are case-insensitive: another actor's casing is the same tag
    ['another org\'s nonce under a different key casing (SpotOrg)', { SpotOrg: THEIRS }, 'spotOrg'],
    ['another tool\'s marker under a different key casing (ManagedBy)', { ManagedBy: 'other-tool' }, 'managedBy'],
    ['OUR nonce under a different key casing is still ours', { SPOTORG: OURS, MANAGEDBY: MANAGED_BY_VALUE }, null],
    ['a conflicting alias cannot hide behind a matching one', { [TAG.spotOrg]: OURS, SpotOrg: THEIRS }, 'spotOrg'],
  ])('%s', (_label, tags, expected) => {
    expect(foreignOwnershipTag(tags as Record<string, unknown>, OURS)).toBe(expected);
  });
});

describe('the adoption claim honours the invariant', () => {
  const ORIGINAL = process.env.ALLOW_LIVE_TAG_WRITES;
  beforeAll(() => { process.env.ALLOW_LIVE_TAG_WRITES = 'true'; });
  afterAll(() => { if (ORIGINAL === undefined) delete process.env.ALLOW_LIVE_TAG_WRITES; else process.env.ALLOW_LIVE_TAG_WRITES = ORIGINAL; });
  afterEach(() => jest.restoreAllMocks());
  const account = { id: 'a1', subscriptionId: 's1', source: 'cli' } as never;
  const CLAIM = { [TAG.managedBy]: MANAGED_BY_VALUE, [TAG.spotOrg]: OURS };
  const svcWith = (gets: Array<Record<string, unknown>>) => {
    const svc = new AzureComputeService();
    const get = jest.fn();
    for (const g of gets) get.mockResolvedValueOnce(g);
    get.mockResolvedValue(gets[gets.length - 1]);
    jest.spyOn(svc as never, 'clientFor').mockReturnValue({ virtualMachines: { get } } as never);
    jest.spyOn(svc, 'getManagementToken').mockResolvedValue('tok');
    const tagFetch = jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true, status: 200, text: async () => '' } as never);
    return { svc, tagFetch };
  };

  it('REFUSES an unmanaged VM that still carries ANOTHER org\'s spotOrg — no tag write (F1)', async () => {
    const { svc, tagFetch } = svcWith([{ tags: { [TAG.spotOrg]: THEIRS }, priority: 'Spot' }]);
    await expect(svc.claimUnmanagedVm(account, 'rg', 'box', CLAIM, testOnlyLedgerToken())).rejects.toThrow(/another organization's ownership tag/);
    expect(tagFetch).not.toHaveBeenCalled();
  });

  it('every refusal BEFORE the write is a ClaimRefusedBeforeWriteError — proof nothing was created (R2-1)', async () => {
    for (const tags of [{ [TAG.spotOrg]: THEIRS }, { [TAG.managedBy]: MANAGED_BY_VALUE }, { [TAG.managedBy]: 'other-tool' }]) {
      const { svc } = svcWith([{ tags, priority: 'Spot' }]);
      await expect(svc.claimUnmanagedVm(account, 'rg', 'box', CLAIM, testOnlyLedgerToken())).rejects.toBeInstanceOf(ClaimRefusedBeforeWriteError);
    }
    const regular = svcWith([{ tags: {}, priority: 'Regular' }]);
    await expect(regular.svc.claimUnmanagedVm(account, 'rg', 'box', CLAIM, testOnlyLedgerToken())).rejects.toBeInstanceOf(ClaimRefusedBeforeWriteError);
  });

  it('a refusal AFTER the write (post-write verify lost to a concurrent claim) is NOT one — the outcome is ambiguous', async () => {
    const { svc, tagFetch } = svcWith([{ tags: {}, priority: 'Spot' }, { tags: { [TAG.managedBy]: MANAGED_BY_VALUE, [TAG.spotOrg]: THEIRS } }]);
    const err = await svc.claimUnmanagedVm(account, 'rg', 'box', CLAIM, testOnlyLedgerToken()).catch((e: unknown) => e);
    expect(tagFetch).toHaveBeenCalledTimes(1); // the write happened
    expect(err).toBeInstanceOf(SafeAzureError);
    expect(err).not.toBeInstanceOf(ClaimRefusedBeforeWriteError);
  });

  it('REFUSES ownership tags under a different key CASING — the claim sees them as Azure does (R3-1)', async () => {
    for (const tags of [{ SpotOrg: THEIRS }, { ManagedBy: 'other-tool' }, { MANAGEDBY: MANAGED_BY_VALUE }]) {
      const { svc, tagFetch } = svcWith([{ tags, priority: 'Spot' }]);
      await expect(svc.claimUnmanagedVm(account, 'rg', 'box', CLAIM, testOnlyLedgerToken())).rejects.toBeInstanceOf(ClaimRefusedBeforeWriteError);
      expect(tagFetch).not.toHaveBeenCalled();
    }
  });

  it('the live-write switch being OFF throws before any network call (the claim\'s only write goes through it)', async () => {
    const saved = process.env.ALLOW_LIVE_TAG_WRITES;
    delete process.env.ALLOW_LIVE_TAG_WRITES;
    try {
      const { svc, tagFetch } = svcWith([{ tags: {}, priority: 'Spot' }]);
      await expect(svc.claimUnmanagedVm(account, 'rg', 'box', CLAIM, testOnlyLedgerToken())).rejects.toBeInstanceOf(LiveTagWriteGatedError);
      expect(tagFetch).not.toHaveBeenCalled();
    } finally {
      process.env.ALLOW_LIVE_TAG_WRITES = saved;
    }
  });

  it('discovery never lists a VM whose managedBy is spelled in another casing as adoptable (R3-1)', async () => {
    const svc = new AzureComputeService();
    const vms = [
      { id: '/subscriptions/s1/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/a', name: 'a', priority: 'Spot', tags: { ManagedBy: 'other-tool' } },
      { id: '/subscriptions/s1/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/b', name: 'b', priority: 'Spot', tags: {} },
    ];
    jest.spyOn(svc as never, 'vmIterFor').mockReturnValue((async function* () { yield* vms; })() as never);
    const out = await svc.listUnmanagedVms(account);
    expect(out.map((v) => v.name)).toEqual(['b']);
  });

  it('the generic intent seams refuse ownership keys — only the claim writes them (R2-3)', async () => {
    const { svc, tagFetch } = svcWith([{ tags: {}, priority: 'Spot' }]);
    await expect(svc.mergeTags(account, 'rg', 'box', { [TAG.spotOrg]: THEIRS })).rejects.toThrow(/only the adoption claim/);
    await expect(svc.mergeTags(account, 'rg', 'box', { [TAG.managedBy]: MANAGED_BY_VALUE })).rejects.toThrow(/only the adoption claim/);
    await expect(svc.casOverrideTag(account, 'rg', 'box', null, { [TAG.spotOrg]: THEIRS })).rejects.toThrow(/only the adoption claim/);
    await expect(svc.mergeTags(account, 'rg', 'box', { SPOTORG: THEIRS })).rejects.toThrow(/only the adoption claim/); // any casing
    await expect(svc.casOverrideTag(account, 'rg', 'box', null, { MANAGEDBY: 'x' })).rejects.toThrow(/only the adoption claim/);
    expect(tagFetch).not.toHaveBeenCalled();
  });

  it('claims a VM whose managedBy was stripped but whose spotOrg is still OURS (the tag-drift recovery case)', async () => {
    const { svc, tagFetch } = svcWith([{ tags: { [TAG.spotOrg]: OURS }, priority: 'Spot' }, { tags: { ...CLAIM } }]);
    await svc.claimUnmanagedVm(account, 'rg', 'box', CLAIM, testOnlyLedgerToken());
    expect(tagFetch).toHaveBeenCalledTimes(1);
  });
});

describe('casing-safe reads that gate writes (codex 2026-10-21 R4-2 / R4-3)', () => {
  const ORIGINAL = process.env.ALLOW_LIVE_TAG_WRITES;
  beforeAll(() => { process.env.ALLOW_LIVE_TAG_WRITES = 'true'; });
  afterAll(() => { if (ORIGINAL === undefined) delete process.env.ALLOW_LIVE_TAG_WRITES; else process.env.ALLOW_LIVE_TAG_WRITES = ORIGINAL; });
  afterEach(() => jest.restoreAllMocks());
  const account = { id: 'a1', subscriptionId: 's1', source: 'cli' } as never;
  const svcWith = (gets: Array<Record<string, unknown>>) => {
    const svc = new AzureComputeService();
    const get = jest.fn();
    for (const g of gets) get.mockResolvedValueOnce(g);
    get.mockResolvedValue(gets[gets.length - 1]);
    jest.spyOn(svc as never, 'clientFor').mockReturnValue({ virtualMachines: { get } } as never);
    jest.spyOn(svc, 'getManagementToken').mockResolvedValue('tok');
    const tagFetch = jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true, status: 200, text: async () => '' } as never);
    return { svc, tagFetch };
  };

  it('removeTags removes EVERY spelling of the key — a release leaves no ManagedBy alias behind', async () => {
    const { svc, tagFetch } = svcWith([{ tags: { ManagedBy: MANAGED_BY_VALUE, managedBy: MANAGED_BY_VALUE, keep: 'me' } }, { tags: { keep: 'me' } }]); // 2nd read: the post-removal verification
    await svc.removeTags(account, 'rg', 'box', [TAG.managedBy], testOnlyLedgerToken());
    const body = JSON.parse((tagFetch.mock.calls[0][1] as { body: string }).body) as { operation: string; properties: { tags: Record<string, string> } };
    expect(body.operation).toBe('Delete');
    expect(Object.keys(body.properties.tags).sort()).toEqual(['ManagedBy', 'managedBy']);
  });

  // REPLACED 2026-10-23 (code pre-review P-4): this used to ACCEPT our nonce read back under a non-canonical spelling,
  // while every ownership read requires the canonical one — such a claim passed here and then read as unclaimed.
  it('the claim refuses a VM with an ownership tag under another spelling — blank or even ours — before any write', async () => {
    const CLAIM = { [TAG.managedBy]: MANAGED_BY_VALUE, [TAG.spotOrg]: OURS };
    for (const stray of [{ SpotOrg: '' }, { SpotOrg: OURS }, { SPOTORG: '  ' }]) {
      const { svc, tagFetch } = svcWith([{ tags: stray, priority: 'Spot' }]);
      await expect(svc.claimUnmanagedVm(account, 'rg', 'box', CLAIM, testOnlyLedgerToken())).rejects.toThrow(/spelled differently/);
      expect(tagFetch).not.toHaveBeenCalled();
      jest.restoreAllMocks();
    }
  });

  it('the claim\'s post-write verify refuses our nonce read back only under a non-canonical spelling', async () => {
    const CLAIM = { [TAG.managedBy]: MANAGED_BY_VALUE, [TAG.spotOrg]: OURS };
    const { svc } = svcWith([{ tags: {}, priority: 'Spot' }, { tags: { managedBy: MANAGED_BY_VALUE, SpotOrg: OURS } }]);
    await expect(svc.claimUnmanagedVm(account, 'rg', 'box', CLAIM, testOnlyLedgerToken())).rejects.toBeInstanceOf(SafeAzureError);
  });

  it('the claim\'s post-write verify accepts our claim read back under the canonical spellings', async () => {
    const CLAIM = { [TAG.managedBy]: MANAGED_BY_VALUE, [TAG.spotOrg]: OURS };
    const { svc } = svcWith([{ tags: {}, priority: 'Spot' }, { tags: { ...CLAIM } }]);
    await expect(svc.claimUnmanagedVm(account, 'rg', 'box', CLAIM, testOnlyLedgerToken())).resolves.toBeUndefined();
  });

  it('the read gate refuses a VM whose canonical spotOrg is ours but an ALIAS names another org (two claims on one VM)', () => {
    expect(vmBelongsToOrgAccount({ name: 'box', tags: { [TAG.managedBy]: MANAGED_BY_VALUE, [TAG.spotOrg]: OURS, SpotOrg: THEIRS } }, OURS)).toEqual({ ok: false, reason: 'other-org' });
    expect(vmBelongsToOrgAccount({ name: 'box', tags: { [TAG.managedBy]: MANAGED_BY_VALUE, [TAG.spotOrg]: OURS, ManagedBy: 'other-tool' } }, OURS)).toEqual({ ok: false, reason: 'not-managed' });
    expect(vmBelongsToOrgAccount({ name: 'box', tags: { [TAG.managedBy]: MANAGED_BY_VALUE, [TAG.spotOrg]: OURS } }, OURS)).toEqual({ ok: true, reason: 'ok' });
  });
});

describe('the child stamps honour the invariant (F3)', () => {
  const REF = { subscriptionId: 's1' } as never;
  const SCOPE = { subscriptionId: 's1', resourceGroup: 'rg' };
  const ORIGINAL = process.env.ALLOW_LIVE_TAG_WRITES;
  beforeAll(() => { process.env.ALLOW_LIVE_TAG_WRITES = 'true'; });
  afterAll(() => { if (ORIGINAL === undefined) delete process.env.ALLOW_LIVE_TAG_WRITES; else process.env.ALLOW_LIVE_TAG_WRITES = ORIGINAL; });

  it('a disk carrying another org\'s nonce keeps its tags; the box\'s other disks are still stamped; the refusal names it', async () => {
    const tagsById: Record<string, Record<string, string>> = { mine: {}, theirs: { [TAG.managedBy]: MANAGED_BY_VALUE, [TAG.spotOrg]: THEIRS } };
    const update = jest.fn();
    const svc = new AzureDiskService();
    (svc as never as { clientFor: unknown }).clientFor = () => ({ disks: fakeDisks(tagsById, update) });
    (svc as never as { listDisks: unknown }).listDisks = async () => ['mine', 'theirs'].map((n, i) => ({
      id: `/subscriptions/s1/resourceGroups/rg/providers/Microsoft.Compute/disks/${n}`, name: n, role: 'data', sizeGiB: 64, sku: 'Premium_LRS', lun: i, monthlyCost: null, currency: 'USD',
    }));
    await expect(svc.stampOrgOnVmDisks(REF, 'rg', 'box', OURS, SCOPE, testOnlyLedgerToken())).rejects.toThrow(/another owner's tag is on disk theirs/);
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith('rg', 'mine', { tags: { [TAG.managedBy]: MANAGED_BY_VALUE, [TAG.spotOrg]: OURS } });
  });

  it('a disk carrying another TOOL\'s marker keeps its tags too', async () => {
    const update = jest.fn();
    const svc = new AzureDiskService();
    (svc as never as { clientFor: unknown }).clientFor = () => ({ disks: fakeDisks({ d0: { [TAG.managedBy]: 'other-tool' } }, update) });
    (svc as never as { listDisks: unknown }).listDisks = async () => [{ id: '/subscriptions/s1/resourceGroups/rg/providers/Microsoft.Compute/disks/d0', name: 'd0', role: 'data', sizeGiB: 64, sku: 'Premium_LRS', lun: 0, monthlyCost: null, currency: 'USD' }];
    await expect(svc.stampOrgOnVmDisks(REF, 'rg', 'box', OURS, SCOPE, testOnlyLedgerToken())).rejects.toThrow(/another owner's tag/);
    expect(update).not.toHaveBeenCalled();
  });

  it('a disk with another org\'s nonce under a different key casing keeps its tags (R3-1)', async () => {
    const update = jest.fn();
    const svc = new AzureDiskService();
    (svc as never as { clientFor: unknown }).clientFor = () => ({ disks: fakeDisks({ d0: { SpotOrg: THEIRS } }, update) });
    (svc as never as { listDisks: unknown }).listDisks = async () => [{ id: '/subscriptions/s1/resourceGroups/rg/providers/Microsoft.Compute/disks/d0', name: 'd0', role: 'data', sizeGiB: 64, sku: 'Premium_LRS', lun: 0, monthlyCost: null, currency: 'USD' }];
    await expect(svc.stampOrgOnVmDisks(REF, 'rg', 'box', OURS, SCOPE, testOnlyLedgerToken())).rejects.toThrow(/another owner's tag/);
    expect(update).not.toHaveBeenCalled();
  });

  it('a disk already carrying OUR claim in another casing is left alone (no duplicate tag names)', async () => {
    const update = jest.fn();
    const svc = new AzureDiskService();
    (svc as never as { clientFor: unknown }).clientFor = () => ({ disks: fakeDisks({ d0: { ManagedBy: MANAGED_BY_VALUE, SpotOrg: OURS } }, update) });
    (svc as never as { listDisks: unknown }).listDisks = async () => [{ id: '/subscriptions/s1/resourceGroups/rg/providers/Microsoft.Compute/disks/d0', name: 'd0', role: 'data', sizeGiB: 64, sku: 'Premium_LRS', lun: 0, monthlyCost: null, currency: 'USD' }];
    await svc.stampOrgOnVmDisks(REF, 'rg', 'box', OURS, SCOPE, testOnlyLedgerToken());
    expect(update).not.toHaveBeenCalled();
  });

  it('a disk with OUR nonce but no managedBy is stamped with ONE canonical pair (the alias is replaced, not duplicated)', async () => {
    const update = jest.fn();
    const svc = new AzureDiskService();
    (svc as never as { clientFor: unknown }).clientFor = () => ({ disks: fakeDisks({ d0: { SpotOrg: OURS, keep: 'me' } }, update) });
    (svc as never as { listDisks: unknown }).listDisks = async () => [{ id: '/subscriptions/s1/resourceGroups/rg/providers/Microsoft.Compute/disks/d0', name: 'd0', role: 'data', sizeGiB: 64, sku: 'Premium_LRS', lun: 0, monthlyCost: null, currency: 'USD' }];
    await svc.stampOrgOnVmDisks(REF, 'rg', 'box', OURS, SCOPE, testOnlyLedgerToken());
    expect(update).toHaveBeenCalledWith('rg', 'd0', { tags: { keep: 'me', [TAG.managedBy]: MANAGED_BY_VALUE, [TAG.spotOrg]: OURS } });
  });

  it('a public IP carrying another org\'s nonce is not re-tagged', async () => {
    const write = jest.fn();
    const svc = new AzureNetworkService();
    (svc as never as { describe: unknown }).describe = async () => ({ refs: { publicIpName: 'pip', publicIpRg: 'rg' } });
    (svc as never as { clientFor: unknown }).clientFor = () => ({ publicIPAddresses: fakeIps({ [TAG.spotOrg]: THEIRS }, write) });
    await expect(svc.stampOrgOnPublicIp(REF, '/nic', OURS, SCOPE, testOnlyLedgerToken())).rejects.toThrow(/another owner's tag is on public IP pip/);
    expect(write).not.toHaveBeenCalled();
  });

  it('a public IP with no owner yet IS stamped (the rule refuses only a conflict)', async () => {
    const write = jest.fn();
    const svc = new AzureNetworkService();
    (svc as never as { describe: unknown }).describe = async () => ({ refs: { publicIpName: 'pip', publicIpRg: 'rg' } });
    (svc as never as { clientFor: unknown }).clientFor = () => ({ publicIPAddresses: fakeIps({}, write) });
    await svc.stampOrgOnPublicIp(REF, '/nic', OURS, SCOPE, testOnlyLedgerToken());
    expect(write).toHaveBeenCalledWith('rg', 'pip', expect.objectContaining({ tags: { [TAG.managedBy]: MANAGED_BY_VALUE, [TAG.spotOrg]: OURS } }));
  });
});
