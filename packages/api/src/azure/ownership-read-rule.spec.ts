import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { AzureComputeService } from './azure-compute.service';
import { AzureDiskService } from './azure-disk.service';
import { AzureNetworkService } from './azure-network.service';
import { provenCreatedByApp } from './creation-provenance';
import { claimedByOrg, managedByApp, tagHoldsExactly, unambiguousTagValue } from './spot-org-gate';
import { MANAGED_BY_VALUE, TAG } from './vm-tags';
import { GcpInventory, type GcpInventoryClient, type GcpNativeInventoryInstance } from '../providers/gcp/gcp-inventory';
import type { AccountRefV1 } from '../providers/provider-seam';

/**
 * THE POSITIVE OWNERSHIP READ RULE (codex 2026-10-21 R4-3, closed 2026-10-23). Azure treats tag names as
 * case-insensitive, so `SpotOrg` and `spotOrg` are ONE tag to it. A read that looked only at the canonical spelling let
 * a conflicting `SpotOrg=<another org>` beside our `spotOrg` pass as ours. Every read that decides ownership from tags
 * now goes through `tagHoldsExactly` (spot-org-gate.ts); these tests pin the rule at each site that decides with it,
 * and a source scan keeps a new exact-key read from appearing beside it. The SDKs are faked; nothing reaches a cloud.
 */
const OURS = 'n' + 'a'.repeat(24);
const THEIRS = 'n' + 'b'.repeat(24);
const ours = { [TAG.managedBy]: MANAGED_BY_VALUE, [TAG.spotOrg]: OURS };
const account = { id: 'a1', subscriptionId: 's1', source: 'sp' } as never;
const spy = (svc: object, client: unknown) => jest.spyOn(svc as never, 'clientFor').mockReturnValue(client as never);

describe('the shared read rule (spot-org-gate tagHoldsExactly and its helpers)', () => {
  it.each([
    ['the canonical spelling holds our value', ours, true],
    ['a blank alias names no one', { ...ours, SpotOrg: '  ', MANAGEDBY: '' }, true],
    ['an alias holding the same value agrees', { ...ours, SpotOrg: OURS }, true],
    ['an alias holding ANOTHER org is a second claim', { ...ours, SpotOrg: THEIRS }, false],
    ['an alias holding another tool\'s marker is a second claim', { ...ours, ManagedBy: 'other-tool' }, false],
    ['an alias alone — the app never writes it — is not our claim', { ManagedBy: MANAGED_BY_VALUE, SpotOrg: OURS }, false],
    ['a non-string alias is an owner we cannot rule out', { ...ours, SPOTORG: 42 as unknown as string }, false],
  ])('%s', (_what, tags, expected) => {
    expect(claimedByOrg(tags, OURS)).toBe(expected);
  });

  it('a blank value matches nothing, even a blank tag (a claim by nobody is not a claim)', () => {
    expect(tagHoldsExactly({ [TAG.spotOrg]: '' }, TAG.spotOrg, '')).toBe(false);
    expect(claimedByOrg(ours, '')).toBe(false);
  });

  it('managedByApp ignores the org claim; claimedByOrg needs both', () => {
    expect(managedByApp({ [TAG.managedBy]: MANAGED_BY_VALUE, SpotOrg: THEIRS })).toBe(true);
    expect(claimedByOrg({ [TAG.managedBy]: MANAGED_BY_VALUE }, OURS)).toBe(false);
    expect(managedByApp(undefined)).toBe(false);
  });

  it('unambiguousTagValue reports a conflicted or blank claim as NO claim, so a later comparison fails closed', () => {
    expect(unambiguousTagValue(ours, TAG.spotOrg)).toBe(OURS);
    expect(unambiguousTagValue({ ...ours, SpotOrg: THEIRS }, TAG.spotOrg)).toBeUndefined();
    expect(unambiguousTagValue({ [TAG.spotOrg]: '' }, TAG.spotOrg)).toBeUndefined();
    expect(unambiguousTagValue({ SpotOrg: OURS }, TAG.spotOrg)).toBeUndefined();
  });
});

describe('creation provenance (the delete-or-keep rule) refuses a resource with two claims', () => {
  it.each([
    ['another org under a second spelling of the creation marker', { ...ours, [TAG.spotCreatedBy]: OURS, SpotCreatedBy: THEIRS }],
    ['another tool under a second spelling of managedBy', { ...ours, [TAG.spotCreatedBy]: OURS, MANAGEDBY: 'other-tool' }],
    ['a second create id under another spelling', { ...ours, [TAG.spotCreateId]: 'box-A', SpotCreateId: 'box-B' }],
    ['another org under a second spelling of spotOrg (create-id marker path)', { ...ours, [TAG.spotCreateId]: 'box-A', SpotOrg: THEIRS }],
  ])('%s → not provably ours, so it is kept', (_what, tags) => {
    expect(provenCreatedByApp(tags, OURS).createdByApp).toBe(false);
  });

  // code review 2026-10-23 OCT-R1-01 / OCT-R1-02 — the reviewer's executed counterexamples, each of which returned
  // createdByApp: true before the conflict check moved in front of BOTH marker branches
  it.each([
    ['a conflicted creation marker cannot be proven by the create-box marker instead', { ...ours, [TAG.spotCreateId]: 'box-A', [TAG.spotCreatedBy]: OURS, SpotCreatedBy: THEIRS }],
    ['a valid creation marker cannot override another organization under a second spelling of spotOrg', { ...ours, [TAG.spotCreatedBy]: OURS, SpotOrg: THEIRS }],
    ['another organization\'s creation marker cannot be overridden by the create-box marker', { ...ours, [TAG.spotCreateId]: 'box-A', [TAG.spotCreatedBy]: THEIRS }],
    ['a blank create id is no marker', { ...ours, [TAG.spotCreateId]: '   ' }],
    ['a numeric create id is no marker', { ...ours, [TAG.spotCreateId]: 42 as unknown as string }],
  ])('%s', (_what, tags) => {
    expect(provenCreatedByApp(tags, OURS).createdByApp).toBe(false);
  });

  it('a snapshot whose provenance is conflicted is refused for delete — and nothing is deleted', async () => {
    const svc = new AzureDiskService();
    const snaps = { get: jest.fn(async () => ({ tags: { ...ours, [TAG.spotCreatedBy]: OURS, SpotOrg: THEIRS } })), beginDeleteAndWait: jest.fn() };
    spy(svc, { snapshots: snaps });
    await expect(svc.deleteSnapshot(account, 'rg', 'snap', OURS)).rejects.toThrow(/not created by the app/);
    expect(snaps.beginDeleteAndWait).not.toHaveBeenCalled();
  });

  it('agreeing or blank aliases do not take away a real marker', () => {
    expect(provenCreatedByApp({ ...ours, [TAG.spotCreatedBy]: OURS, SpotCreatedBy: OURS }, OURS)).toEqual({ createdByApp: true });
    expect(provenCreatedByApp({ ...ours, [TAG.spotCreateId]: 'box-A', SpotCreateId: '' }, OURS, 'box-A')).toEqual({ createdByApp: true });
  });
});

describe('network ownership reads', () => {
  const VNET = '/subscriptions/s1/resourceGroups/net-rg/providers/Microsoft.Network/virtualNetworks/vnet1';
  const NSG = '/subscriptions/s1/resourceGroups/net-rg/providers/Microsoft.Network/networkSecurityGroups/nsg1';
  const nicId = '/subscriptions/s1/resourceGroups/net-rg/providers/Microsoft.Network/networkInterfaces/nic1';
  const nic = { networkSecurityGroup: { id: NSG }, ipConfigurations: [{ primary: true, privateIPAddress: '10.0.0.4', name: 'ipc', subnet: { id: `${VNET}/subnets/default` } }] };

  it('describe(): a conflicted NSG or VNet claim reads as NO claim (the NSG edit and Bastion gates then refuse)', async () => {
    const svc = new AzureNetworkService();
    spy(svc, {
      networkInterfaces: { get: jest.fn().mockResolvedValue(nic) },
      networkSecurityGroups: { get: jest.fn().mockResolvedValue({ tags: { ...ours, SpotOrg: THEIRS }, securityRules: [] }) },
      virtualNetworks: { get: jest.fn().mockResolvedValue({ tags: { [TAG.spotOrg]: OURS, spotorg: THEIRS } }) },
    });
    const { refs } = await svc.describe(account, nicId);
    expect(refs.nsgManaged).toBe(true); // managedBy itself is not in conflict
    expect(refs.nsgOrgNonce).toBeUndefined();
    expect(refs.vnetOrgNonce).toBeUndefined();
  });

  it('describe(): a second spelling of managedBy makes the NSG unmanaged', async () => {
    const svc = new AzureNetworkService();
    spy(svc, {
      networkInterfaces: { get: jest.fn().mockResolvedValue(nic) },
      networkSecurityGroups: { get: jest.fn().mockResolvedValue({ tags: { ...ours, ManagedBy: 'other-tool' }, securityRules: [] }) },
      virtualNetworks: { get: jest.fn().mockResolvedValue({ tags: ours }) },
    });
    expect((await svc.describe(account, nicId)).refs.nsgManaged).toBe(false);
  });

  it('ensureVnetSubnet refuses to reuse a VNet whose org claim is conflicted — and creates nothing', async () => {
    const svc = new AzureNetworkService();
    const client = {
      virtualNetworks: { get: jest.fn().mockResolvedValue({ tags: { ...ours, SpotOrg: THEIRS } }), beginCreateOrUpdateAndWait: jest.fn() },
      subnets: { get: jest.fn(), beginCreateOrUpdateAndWait: jest.fn() },
    };
    spy(svc, client);
    await expect(svc.ensureVnetSubnet(account, 'rg', 'eastus', OURS)).rejects.toThrow(/belongs to another organization/);
    expect(client.subnets.beginCreateOrUpdateAndWait).not.toHaveBeenCalled();
    expect(client.virtualNetworks.beginCreateOrUpdateAndWait).not.toHaveBeenCalled();
  });

  it('attachPublicIp refuses to reuse a same-name public IP whose org claim is conflicted (no upsert)', async () => {
    const svc = new AzureNetworkService();
    const client = {
      networkInterfaces: { get: jest.fn().mockResolvedValue({ ipConfigurations: [{ primary: true, publicIPAddress: undefined }] }) },
      publicIPAddresses: { get: jest.fn().mockResolvedValue({ tags: { ...ours, SpotOrg: THEIRS } }), beginCreateOrUpdateAndWait: jest.fn() },
    };
    spy(svc, client);
    await expect(svc.attachPublicIp(account, 'rg', 'nic1', 'eastus', 'vm1-pip', OURS)).rejects.toThrow(/not owned by this organization/i);
    expect(client.publicIPAddresses.beginCreateOrUpdateAndWait).not.toHaveBeenCalled();
  });
});

describe('listing reads', () => {
  it('listSnapshots drops a snapshot whose org claim is conflicted, keeps a clean one', async () => {
    const svc = new AzureDiskService();
    const snap = (name: string, tags: Record<string, string>) => ({ id: `/x/${name}`, name, tags: { ...tags, 'spot-vm': 'vm1', 'spot-rg': 'rg' } });
    const rows = [snap('clean', ours), snap('conflicted', { ...ours, SpotOrg: THEIRS }), snap('other-tool', { ...ours, MANAGEDBY: 'x' })];
    spy(svc, { snapshots: { list: () => (async function* () { yield* rows; })() } });
    expect((await svc.listSnapshots(account, 'rg', 'vm1', OURS)).map((s) => s.name)).toEqual(['clean']);
  });

  it('getManagedVm treats a VM with a second spelling of managedBy as not managed', async () => {
    const svc = new AzureComputeService();
    const vm = (tags: Record<string, string>) => ({ id: '/vm/1', name: 'vm1', tags, instanceView: { statuses: [{ code: 'PowerState/running' }] } });
    spy(svc, { virtualMachines: { get: jest.fn().mockResolvedValueOnce(vm({ ...ours, ManagedBy: 'other-tool' })).mockResolvedValueOnce(vm(ours)) } });
    expect(await svc.getManagedVm(account, 'rg', 'vm1')).toBeNull();
    expect(await svc.getManagedVm(account, 'rg', 'vm1')).not.toBeNull();
  });

  it('the GCP inventory pre-filter drops an instance whose labels carry a second spelling of managedBy', async () => {
    const acct: AccountRefV1 = { provider: 'gcp', accountScopeId: 'acme-prod', orgScopeId: 'org-1', accountRecordId: 'a-1' };
    const selfLink = (n: string) => `//compute.googleapis.com/projects/acme-prod/zones/us-central1-a/instances/${n}`;
    const rows: GcpNativeInventoryInstance[] = [
      { selfLink: selfLink('clean'), name: 'clean', zone: 'us-central1-a', labels: { managed_by: 'spot-gatekeeper', spot_org: OURS } },
      // GCP label keys are lowercase, so `managedby` (not the mapped `managed_by`) arrives as a second spelling of managedBy
      { selfLink: selfLink('conflicted'), name: 'conflicted', zone: 'us-central1-a', labels: { managed_by: 'spot-gatekeeper', managedby: 'other-tool' } },
    ];
    const client: GcpInventoryClient = { aggregatedList: async () => rows };
    const inv = new GcpInventory(client, async () => ({ accessToken: 't' }));
    expect((await inv.listManagedBoxes(acct)).map((r) => r.name)).toEqual(['clean']);
  });
});

describe('no ownership tag is read by its exact key outside the shared rule (source scan)', () => {
  /**
   * The class this closes is "an ownership decision made from one spelling of a tag". Fixing the sites one by one is
   * how the earlier rounds kept missing the next one, so the scan fails on any NEW indexing read of an ownership tag
   * key. Writes (`{ [TAG.managedBy]: … }`) are object-literal keys and are not matched.
   *
   * ALLOWED, each by evidence: the VM gate reads the canonical spelling and then refuses conflicting aliases itself
   * (spot-org-gate.ts `vmBelongsToOrgAccount`, lines after the read call `foreignOwnershipTag`); the claim reads OUR
   * claim object, not a resource (spot-org-gate.ts `claimTags[…owner]`); provenance reads the canonical
   * create id and refuses a disagreeing alias on the next line (creation-provenance.ts). Each entry must still match,
   * so an allowance cannot outlive the code it excused. Boundary: packages/api/src non-spec .ts; a computed key
   * (`tags[key]`) is not visible to the scan — `tagHoldsExactly` itself is the one intended generic reader.
   *
   * WHAT THE SCAN DOES NOT COVER, deliberately, with the evidence (re-check on any change to these files or a new cloud):
   *  - AWS (`providers/aws/*`, `tags[MANAGED_BY_KEY]` via a local constant): AWS tag keys are CASE-SENSITIVE, so a
   *    differently cased key is a different tag there, not an alias; the AWS inventory is a pre-filter and the final VM
   *    gate (`vmBelongsToOrgAccount`, alias-refusing) still runs on every box before it is acted on.
   *  - The Cost Management query (`pricing/cost-management.service.ts`, `filters.push({ tags: { name: 'managedBy' … } })`):
   *    a server-side filter that ATTRIBUTES billed cost, never a gate on a mutation or a delete.
   *  - Computed or aliased keys and generated code: invisible to any text scan; reviewed by reading, not by this test.
   */
  const ALLOWED: Array<{ file: string; snippet: string }> = [
    { file: 'azure/spot-org-gate.ts', snippet: 'vm.tags[MANAGED_KEY]' },
    { file: 'azure/spot-org-gate.ts', snippet: 't[MANAGED_KEY]' },
    { file: 'azure/spot-org-gate.ts', snippet: 'vm.tags[OWNERSHIP_NAMES[marked].owner]' },
    { file: 'azure/spot-org-gate.ts', snippet: 'claimTags[OWNERSHIP_NAMES[g].owner]' },
    { file: 'azure/creation-provenance.ts', snippet: 't[names.createId]' },
  ];
  const READ = /([\w)\]?.]+)\[TAG\.(managedBy|spotOrg|spotCreatedBy|spotCreateId)\]/g;
  // the same read through the names table (`t[names.owner]`, `t[OWNERSHIP_NAMES[g].owner]`) or the shared managed key
  const NAMED_READ = /[\w)\]?.]+\[(?:MANAGED_KEY|[\w.]+(?:\[\w+\])?\.(?:owner|createId|createdBy|managedBy))\]/g;
  // literal-name reads of a tag map: `tags.managedBy`, `tags?.spotOrg`, `tags['spotOrg']` (no file needs one today)
  const LITERAL = /\b[Tt]ags\??\.(managedBy|(?:spot|idlezero)(?:Org|CreatedBy|CreateId))\b|\[['"](managedBy|(?:spot|idlezero)(?:Org|CreatedBy|CreateId))['"]\]/g;
  const root = join(__dirname, '..');
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (p.endsWith('.ts') && !p.endsWith('.spec.ts')) files.push(p);
    }
  };
  walk(root);

  it('every indexing read of an ownership tag key is an allowed one', () => {
    const found: string[] = [];
    for (const f of files) {
      const rel = relative(root, f);
      for (const m of readFileSync(f, 'utf8').matchAll(READ)) {
        const snippet = `${m[1].split(/[^\w.]/).pop()}[TAG.${m[2]}]`;
        if (!ALLOWED.some((a) => a.file === rel && snippet.endsWith(a.snippet))) found.push(`${rel}: ${m[0]}`);
      }
      for (const m of readFileSync(f, 'utf8').matchAll(NAMED_READ)) {
        if (!ALLOWED.some((a) => a.file === rel && m[0].endsWith(a.snippet))) found.push(`${rel}: ${m[0]}`);
      }
      // comments are prose (one names the old exact read it replaced) — strip them before the literal scan
      const code = readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"])\/\/[^\n]*/g, '$1');
      for (const m of code.matchAll(LITERAL)) found.push(`${rel}: ${m[0]}`);
    }
    expect(files.length).toBeGreaterThan(100); // a scan that found no files would pass vacuously
    expect(found).toEqual([]);
  });

  it('every allowance still matches real code (no stale exemption)', () => {
    for (const a of ALLOWED) expect(readFileSync(join(root, a.file), 'utf8')).toContain(a.snippet);
  });
});
