import { randomBytes } from 'node:crypto';
import { MtAccountsService } from './mt-accounts.service';
import { MtDomainsService } from '../mt-domains/mt-domains.service';
import { FakeDomainsStore, FakeDomainRegistry, FakeHostRegistryGlobal, FakeResolver, fakeAudit, fakeAccounts, fakeVms } from '../mt-domains/test-fakes';
import { InProcessDomainEvents } from '../mt-domains/domain-events';
import type { BoxAddressPort } from '../mt-domains/box-address.port';
import type { OrgContext } from '../org.service';
import { updatedInstallationGuard } from '../new-names/test-fakes';

/**
 * UI-F-013 (owner decision HESAP-ADRES=BIRAK) — removing an account removes its boxes' rows, so the boxes' wake addresses go
 * too, through the same port a delete (UI-F-011) and an ownership release (UI-F-012) use. The Domains side is the REAL
 * MtDomainsService over the in-memory fakes behind the adapter MtBoxAddressModule provides, so unmapBox's own claim release runs.
 */
const ctx: OrgContext = { userId: 'u', orgId: 'oeng', role: 'org-admin', subtreeIds: ['oeng'] };
const AZ_ID = '/subscriptions/sub/resourceGroups/spot-rg/providers/Microsoft.Compute/virtualMachines/box';

describe('MtAccountsService.remove — the removed boxes give up their wake addresses (UI-F-013)', () => {
  it('happy: the account and its box row go in the transaction, then the mapping and the host claim are gone', async () => {
    const accountIds = ['a1'];
    const mirror = [{ azureId: AZ_ID, accountId: 'a1' }];
    const store = new FakeDomainsStore();
    const hosts = new FakeHostRegistryGlobal();
    const resolver = new FakeResolver();
    const domains = new MtDomainsService(
      store as never, new FakeDomainRegistry() as never, hosts as never, resolver as never, new InProcessDomainEvents() as never,
      fakeAudit() as never, fakeAccounts({ oeng: accountIds }) as never, fakeVms({ oeng: mirror }) as never,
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

    // the repository's transaction step: the account row and its box row go together, and the removed ids come back
    const repo = {
      get: jest.fn(async () => ({ _id: 'a1', orgId: 'oeng', name: 'acc', source: 'sp-secret' })),
      removeWithBoxRecords: jest.fn(async () => {
        accountIds.splice(0, 1);
        mirror.splice(0, 1);
        return { kind: 'removed', boxRecords: 1, boxAzureIds: [AZ_ID] };
      }),
    };
    const audit = { append: jest.fn(async () => undefined) };
    const session = { transaction: 'account-remove-unit' };
    const mongo = { withTransaction: jest.fn(async (fn: (s: unknown) => unknown) => fn(session)) };
    const svc = new MtAccountsService(
      repo as never, audit as never, {} as never, { configured: false } as never, undefined, undefined, mongo as never,
      undefined, undefined, port,
      updatedInstallationGuard(),
    );

    expect(await svc.remove(ctx, 'a1')).toEqual({ boxRecordsRemoved: 1 });
    expect(repo.removeWithBoxRecords).toHaveBeenCalledWith(ctx, 'a1', session);
    expect(release).toHaveBeenCalledWith(ctx, AZ_ID); // the remover's ctx, the id as the box row spells it
    expect(release.mock.invocationCallOrder[0]).toBeGreaterThan(repo.removeWithBoxRecords.mock.invocationCallOrder[0]); // after the row is gone
    await expect(release.mock.results[0].value).resolves.toEqual({ released: ['box.acme.dev'], failed: [] });
    expect(await store.repo('oeng').boxMappings().findOne({ _id: 'box.acme.dev' })).toBeNull();
    expect(hosts.rows.has('box.acme.dev')).toBe(false);
    expect(audit.append).toHaveBeenCalledWith(ctx, expect.objectContaining({ action: 'account-removed' }));
  });
});
