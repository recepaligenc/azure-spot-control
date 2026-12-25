import { randomBytes } from 'node:crypto';
import { OwnershipAdminService } from './ownership-admin.service';
import { opsFakeRepo } from './__test-support__/ops-fake-repo';
import { normalizeClaim } from './ownership-record';
import { MtDomainsService } from '../mt-domains/mt-domains.service';
import { FakeDomainsStore, FakeDomainRegistry, FakeHostRegistryGlobal, FakeResolver, fakeAudit, fakeAccounts, fakeVms } from '../mt-domains/test-fakes';
import { InProcessDomainEvents } from '../mt-domains/domain-events';
import type { BoxAddressPort } from '../mt-domains/box-address.port';
import type { OrgContext } from '../org.service';
import { updatedInstallationGuard } from '../new-names/test-fakes';

/**
 * UI-F-012 — an abandon that finishes a release takes the box out of management (its mirror row goes in the terminal step), so
 * the box's wake addresses go too, through the same port a delete uses. The Domains side is the REAL MtDomainsService over the
 * in-memory fakes behind the adapter MtBoxAddressModule provides, so unmapBox's own claim release runs.
 */
const ctx: OrgContext = { userId: 'u', orgId: 'oeng', role: 'org-admin', subtreeIds: ['oeng'] };
const NONCE = 'n' + 'a'.repeat(24);
const AZ_ID = '/subscriptions/sub/resourceGroups/spot-rg/providers/Microsoft.Compute/virtualMachines/box';
const KEY = AZ_ID.toLowerCase();

describe('OwnershipAdminService.abandon — a release it finishes gives up the box\'s wake address (UI-F-012)', () => {
  it('happy: the managedBy tag is gone, the release finishes, the mirror row goes, then the mapping and the host claim are gone', async () => {
    const mirror = [{ azureId: AZ_ID, accountId: 'a1' }];
    const store = new FakeDomainsStore();
    const hosts = new FakeHostRegistryGlobal();
    const resolver = new FakeResolver();
    const domains = new MtDomainsService(
      store as never, new FakeDomainRegistry() as never, hosts as never, resolver as never, new InProcessDomainEvents() as never,
      fakeAudit() as never, fakeAccounts({ oeng: ['a1'] }) as never, fakeVms({ oeng: mirror }) as never,
      { hmacKey: 'a-server-side-hmac-key-at-least-32-bytes-long-xx', ourCa: 'letsencrypt.org', activatorTarget: 'activator.example.net', now: () => Date.now(), newId: () => 'd' + randomBytes(12).toString('hex') },
      { getByHost: jest.fn(async () => null) } as never,
      undefined, updatedInstallationGuard(),
    );
    const d = await domains.register(ctx, { domain: 'acme.dev', accountId: 'a1' });
    const ch = await domains.issueChallenge(ctx, d.id);
    resolver.txtByName[ch.recordName] = { txt: [ch.recordValue], ok: true };
    await domains.verify(ctx, d.id, 'corr-1');
    expect(await domains.ensureBoxAddress(ctx, d.id, 'box', AZ_ID)).toEqual({ ok: true, host: 'box.acme.dev' });
    const port: BoxAddressPort = {
      ensure: (c, id, sub, boxAzureId) => domains.ensureBoxAddress(c, id, sub, boxAzureId),
      release: (c, boxAzureId) => domains.releaseBoxAddresses(c, boxAzureId),
    };
    const release = jest.spyOn(port, 'release');

    // an unfinished release whose attempt ended (no live lease, no unresolved write): abandonable
    const registry = opsFakeRepo({
      _id: KEY, orgId: 'oeng', accountId: 'a1', state: 'op', gen: 4, nonce: 'att-held', claimedAt: new Date(), receipts: [],
      azure: { resourceId: KEY, subscriptionId: 'sub', resourceGroup: 'spot-rg', name: 'box', instanceId: 'inst-1' },
      op: {
        id: 'op-rel', request: 'release', attempt: 'none', step: 2, phase: 'requested-recorded', startedAt: new Date(), renewedAt: new Date(), maxAgeAt: new Date(Date.now() + 1_800_000),
        actor: 'user:u', target: { mirrorId: 'v1' }, prior: { state: 'confirmed', orgId: 'oeng', nonce: 'n-prior', claimedAt: new Date() }, writes: [],
      },
    });
    // the fake leaves takeover to the spec: this request takes the attempt, as the real repository does
    registry.repo.takeover = jest.fn(async (who: { attempt: string }) => {
      const doc = registry.doc()!;
      doc.op.attempt = who.attempt;
      registry.put(doc);
      return normalizeClaim(registry.doc());
    });
    const vms = {
      getByAzureIdAnyCase: jest.fn(async () => (mirror.length ? { _id: 'v1', azureId: AZ_ID } : null)),
      removeInSession: jest.fn(async () => { mirror.splice(0, 1); return true; }),
    };
    const audit = { prepare: jest.fn(async () => undefined), append: jest.fn(async () => ({})) };
    const compute = { getVmIdentityTags: jest.fn(async () => ({ azureId: AZ_ID, tags: { spotOrg: NONCE }, instanceId: 'inst-1' })) }; // managedBy gone
    const svc = new OwnershipAdminService(
      registry.repo as never, {} as never, { get: jest.fn(async () => ({ _id: 'a1', spOrgNonce: NONCE })) } as never,
      { toAccountRef: jest.fn(async () => ({ subscriptionId: 'sub' })) } as never, compute as never, vms as never, audit as never,
      { prepare: jest.fn(async () => 'root') } as never, {} as never, port,
    );

    expect(await svc.abandon(ctx, AZ_ID, 'user:u')).toEqual({ operationId: 'op-rel', settledTo: 'released' });
    expect(registry.doc()).toMatchObject({ state: 'released' });
    expect(vms.removeInSession).toHaveBeenCalledWith(ctx, 'v1', expect.anything());
    expect(release).toHaveBeenCalledWith(ctx, AZ_ID); // the abandon's ctx, the id as the box row spells it
    expect(release.mock.invocationCallOrder[0]).toBeGreaterThan(vms.removeInSession.mock.invocationCallOrder[0]); // after the row is gone
    expect(await store.repo('oeng').boxMappings().findOne({ _id: 'box.acme.dev' })).toBeNull();
    expect(hosts.rows.has('box.acme.dev')).toBe(false);
  });
});
