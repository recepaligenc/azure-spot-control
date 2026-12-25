/**
 * Two name generations on real-shaped resources (OSS-P2-005 wave 4a, criteria W4a-1 to W4a-4 and W4a-10).
 * The rule under test: a resource is ours only when EVERY mark on it is of one generation and names this connection.
 * Any mark of the other generation is a second claim and the resource is refused for everybody.
 */
import { creationMarkerTags, isAppDataDisk, provenCreatedByApp } from './creation-provenance';
import { NAME_GENERATIONS, OWNERSHIP_NAMES, otherGeneration, ownKeysOf, type NameGeneration } from './ownership-names';
import {
  claimedByOrg, foreignOwnershipTag, managedByApp, markedCreateId, namesNoOwner, newResourceTags, orgClaimTags, ownerClaim, ownerTagIsOnly,
  selectOrgVms, snapshotSourceTags, strayOwnershipKeys, vmBelongsToOrgAccount, withManagedMark,
} from './spot-org-gate';
import { AzureComputeService } from './azure-compute.service';
import { testOnlyLedgerToken } from '../org/ownership/__test-support__/test-ledger-token';
import { recoveryPatch, recoveryProof } from '../org/ownership/recovery-proof';

const HEX = 'a'.repeat(24);
const CODE: Record<NameGeneration, string> = { 1: `n${HEX}`, 2: `i${HEX}` };
const OTHER_ORG: Record<NameGeneration, string> = { 1: `n${'c'.repeat(24)}`, 2: `i${'c'.repeat(24)}` };
const SUB = '11111111-2222-3333-4444-555555555555';
type Tags = Record<string, string>;

/** Everything a create call writes: the claim, the creator and the reservation. */
const created = (g: NameGeneration): Tags => ({ ...orgClaimTags(CODE[g]), ...creationMarkerTags(CODE[g]), [OWNERSHIP_NAMES[g].createId]: 'res-1' });
const gate = (tags: Tags, code: string) => vmBelongsToOrgAccount({ name: 'box', tags } as never, code);
const refusedForEverybody = (tags: Tags) => {
  for (const code of [CODE[1], CODE[2]]) {
    expect(gate(tags, code).ok).toBe(false);
    expect(claimedByOrg(tags, code)).toBe(false);
    expect(provenCreatedByApp(tags, code).createdByApp).toBe(false);
    expect(foreignOwnershipTag(tags, code)).not.toBeNull();
  }
  expect(managedByApp(tags)).toBe(false);
};

describe.each(NAME_GENERATIONS)('generation %i alone', (g) => {
  const names = OWNERSHIP_NAMES[g];

  it('its created resource carries only its own marks, belongs to it, matches its reservation and may be deleted', () => {
    const tags = created(g);
    expect(tags).toEqual({ managedBy: names.managedValue, [names.owner]: CODE[g], [names.createdBy]: CODE[g], [names.createId]: 'res-1' });
    expect(gate(tags, CODE[g])).toEqual({ ok: true, reason: 'ok' });
    expect(claimedByOrg(tags, CODE[g])).toBe(true);
    expect([ownerClaim(tags), markedCreateId(tags)]).toEqual([CODE[g], 'res-1']);
    expect(provenCreatedByApp(tags, CODE[g], 'res-1')).toEqual({ createdByApp: true });
    expect(provenCreatedByApp(tags, CODE[g], 'res-2').createdByApp).toBe(false);
    expect(isAppDataDisk(tags, `/subscriptions/${SUB}/resourceGroups/rg/providers/Microsoft.Compute/disks/d`, CODE[g], { subscriptionId: SUB, rg: 'rg' })).toBe(true);
    expect(strayOwnershipKeys(tags, CODE[g])).toEqual([]);
  });

  it('is listed once, for its own connection only', () => {
    const vm = { name: 'box', tags: created(g) };
    expect(selectOrgVms([vm] as never, CODE[g]).claimed).toHaveLength(1);
    expect(selectOrgVms([vm] as never, CODE[otherGeneration(g)]).claimed).toHaveLength(0);
    expect(selectOrgVms([vm] as never, OTHER_ORG[g]).claimed).toHaveLength(0);
  });

  it('a new resource, a snapshot and the forced managed mark use one set of names', () => {
    expect(newResourceTags(CODE[g])).toEqual(orgClaimTags(CODE[g]));
    expect(snapshotSourceTags(CODE[g], 'v', 'r', 'd')).toEqual({ [names.snapshotVm]: 'v', [names.snapshotRg]: 'r', [names.snapshotDisk]: 'd' });
    expect(withManagedMark({ [names.owner]: CODE[g], managedBy: 'someone' })).toEqual({ [names.owner]: CODE[g], managedBy: names.managedValue });
  });

  it('an existing resource with no owner may be claimed; its own claim may be confirmed; another org is refused', () => {
    expect(foreignOwnershipTag({ keep: 'me' }, CODE[g])).toBeNull();
    expect(foreignOwnershipTag(orgClaimTags(CODE[g]), CODE[g])).toBeNull();
    expect(foreignOwnershipTag(orgClaimTags(OTHER_ORG[g]), CODE[g])).toBe('spotOrg');
    expect(foreignOwnershipTag({ managedBy: 'another-tool' }, CODE[g])).toBe('managedBy');
  });
});

describe('two claims on one resource are refused for everybody (W4a-2)', () => {
  describe.each(NAME_GENERATIONS)('a complete generation-%i resource plus ONE mark of the other generation', (g) => {
    const other = otherGeneration(g);
    it.each(ownKeysOf(other).flatMap((k) => [k, k.toUpperCase()]))('%s', (key) => {
      refusedForEverybody({ ...created(g), [key]: CODE[other] });
      refusedForEverybody({ ...created(g), [key]: CODE[g] }); // the same owner written under both names is a conflict too
    });
    it('a second managed value under another spelling', () => {
      refusedForEverybody({ ...created(g), ManagedBy: OWNERSHIP_NAMES[other].managedValue });
    });
    it('the managed value of the other generation beside this owner', () => {
      refusedForEverybody({ ...created(g), managedBy: OWNERSHIP_NAMES[other].managedValue });
      refusedForEverybody({ managedBy: OWNERSHIP_NAMES[other].managedValue, [OWNERSHIP_NAMES[g].owner]: CODE[g] });
    });
    it('a snapshot-source mark on a resource that has no managed mark still blocks a claim by the first generation', () => {
      for (const key of ownKeysOf(other).slice(3)) {
        expect(foreignOwnershipTag({ [key]: 'x' }, CODE[g])).toBe('spotOrg');
        expect(ownerTagIsOnly({ [OWNERSHIP_NAMES[g].owner]: CODE[g], [key]: 'x' }, CODE[g])).toBe(false);
      }
    });
    it("a record of the other generation does not fit this resource", () => {
      expect(gate(created(g), CODE[other])).toEqual({ ok: false, reason: 'other-org' });
      expect(provenCreatedByApp(created(g), CODE[other], 'res-1').createdByApp).toBe(false);
    });
    it('names no single owner or reservation to compare with later', () => {
      const both = { ...created(1), ...created(2) };
      expect([ownerClaim(both), markedCreateId(both), namesNoOwner(both)]).toEqual([undefined, undefined, false]);
    });
    it('a leftover key of the other generation, even blank, is reported as stray', () => {
      expect(strayOwnershipKeys({ ...created(g), [OWNERSHIP_NAMES[other].owner]: '' }, CODE[g])).toEqual([OWNERSHIP_NAMES[other].owner]);
    });
  });

  it('a create call never writes both generations', () => {
    expect(() => withManagedMark({ ...orgClaimTags(CODE[1]), ...orgClaimTags(CODE[2]) })).toThrow(/two name generations/);
  });
});

describe('a malformed code is never a connection (W4a-11)', () => {
  it.each(['', 'n', `x${HEX}`, `n${'A'.repeat(24)}`])('%p owns, proves and claims nothing', (bad) => {
    for (const g of NAME_GENERATIONS) {
      const tags = { ...created(g), [OWNERSHIP_NAMES[g].owner]: bad, [OWNERSHIP_NAMES[g].createdBy]: bad };
      expect(gate(tags, bad).ok).toBe(false);
      expect(claimedByOrg(tags, bad)).toBe(false);
      expect(provenCreatedByApp(tags, bad).createdByApp).toBe(false);
    }
    expect(foreignOwnershipTag({}, bad)).toBe('spotOrg');
    expect(() => orgClaimTags(bad)).toThrow(/malformed or missing/);
  });
});

describe('a new managed value gives no more access than the old one did (W4a-10)', () => {
  it('a resource somebody else marked managedBy=idlezero is treated exactly like its managedBy=spot-gatekeeper twin', () => {
    const verdicts = NAME_GENERATIONS.map((g) => {
      const tags = { managedBy: OWNERSHIP_NAMES[g].managedValue };
      return { gate: gate(tags, CODE[g]), claimed: claimedByOrg(tags, CODE[g]), proven: provenCreatedByApp(tags, CODE[g]), owner: ownerClaim(tags) };
    });
    expect(verdicts[1]).toEqual(verdicts[0]);
    expect(verdicts[0]).toMatchObject({ gate: { ok: false, reason: 'no-org-tag' }, claimed: false, proven: { createdByApp: false } });
  });
  it("another organization's generation-2 resource is treated like its generation-1 twin", () => {
    const verdicts = NAME_GENERATIONS.map((g) => {
      const tags = orgClaimTags(OTHER_ORG[g]);
      return { gate: gate(tags, CODE[g]), claimed: claimedByOrg(tags, CODE[g]), proven: provenCreatedByApp(tags, CODE[g]) };
    });
    expect(verdicts[1]).toEqual(verdicts[0]);
    expect(verdicts[0]).toMatchObject({ gate: { ok: false, reason: 'other-org' }, claimed: false, proven: { createdByApp: false } });
  });
});

describe('adoption and recovery in each generation (W4a-4)', () => {
  const saved = process.env.ALLOW_LIVE_TAG_WRITES;
  beforeAll(() => { process.env.ALLOW_LIVE_TAG_WRITES = 'true'; });
  afterAll(() => { if (saved === undefined) delete process.env.ALLOW_LIVE_TAG_WRITES; else process.env.ALLOW_LIVE_TAG_WRITES = saved; });
  afterEach(() => jest.restoreAllMocks());

  const account = { id: 'a1', subscriptionId: 's1', source: 'cli' } as never;
  const service = (...reads: Tags[]) => {
    const svc = new AzureComputeService();
    const get = jest.fn();
    reads.forEach((tags) => get.mockResolvedValueOnce({ tags, priority: 'Spot' }));
    jest.spyOn(svc as never, 'clientFor').mockReturnValue({ virtualMachines: { get } } as never);
    jest.spyOn(svc, 'getManagementToken').mockResolvedValue('tok');
    const sent = jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true, status: 200, text: async () => '' } as never);
    return { svc, sent };
  };

  it.each(NAME_GENERATIONS)('generation %i: adoption writes its own two marks and confirms them', async (g) => {
    const claim = orgClaimTags(CODE[g]);
    const { svc, sent } = service({ keep: 'me' }, { keep: 'me', ...claim });
    await svc.claimUnmanagedVm(account, 'rg', 'box', claim, testOnlyLedgerToken());
    expect(JSON.parse((sent.mock.calls[0][1] as { body: string }).body).properties.tags).toEqual(claim);
  });

  it.each(NAME_GENERATIONS)('generation %i: adoption refuses a machine holding any mark of the other generation, and writes nothing', async (g) => {
    const other = otherGeneration(g);
    for (const tags of [orgClaimTags(CODE[other]), ...ownKeysOf(other).map((k) => ({ [k]: 'x' }))]) {
      const { svc, sent } = service(tags);
      await expect(svc.claimUnmanagedVm(account, 'rg', 'box', orgClaimTags(CODE[g]), testOnlyLedgerToken())).rejects.toThrow();
      expect(sent).not.toHaveBeenCalled();
      jest.restoreAllMocks();
    }
  });

  const ID = `/subscriptions/${SUB}/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/box`;
  const proof = (g: NameGeneration, tags: Tags) => recoveryProof(
    { quarantined: true, accountId: 'a1', azureId: ID, vmId: 'inst-1', priority: 'spot' },
    { azureId: ID, name: 'box', instanceId: 'inst-1', priority: 'spot', tags },
    { requestAccountId: 'a1', accountId: 'a1', subscriptionId: SUB, requestAzureId: ID, scopeRg: null, namePrefix: '', nonce: CODE[g] },
    'none',
  );

  it.each(NAME_GENERATIONS)('generation %i: a stripped owner tag is recovered under its own name', (g) => {
    const names = OWNERSHIP_NAMES[g];
    expect(proof(g, { managedBy: names.managedValue })).toEqual({ ok: true, kind: 'recover-a' });
    expect(recoveryPatch('recover-a', CODE[g])).toEqual({ [names.owner]: CODE[g] });
    expect(recoveryPatch('recover-b', CODE[g])).toEqual(orgClaimTags(CODE[g]));
  });

  it.each(NAME_GENERATIONS)('generation %i: recovery refuses the managed value or any mark of the other generation', (g) => {
    const other = otherGeneration(g);
    expect(proof(g, { managedBy: OWNERSHIP_NAMES[other].managedValue }).ok).toBe(false);
    for (const key of ownKeysOf(other)) {
      expect(proof(g, { managedBy: OWNERSHIP_NAMES[g].managedValue, [key]: CODE[g] })).toMatchObject({ ok: false, condition: 4, reason: 'other-owner' });
    }
  });
});
