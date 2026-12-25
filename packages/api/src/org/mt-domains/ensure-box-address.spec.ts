import { randomBytes } from 'node:crypto';
import { MtDomainsService } from './mt-domains.service';
import { FakeDomainsStore, FakeDomainRegistry, FakeHostRegistryGlobal, FakeResolver, fakeAudit, fakeAccounts, fakeVms } from './test-fakes';
import { InProcessDomainEvents } from './domain-events';
import { DOMAIN_ID_RE } from './box-address.port';
import type { OrgContext } from '../org.service';
import { updatedInstallationGuard } from '../new-names/test-fakes';

/**
 * UI-F-008 — `ensureBoxAddress`, the one idempotent rule a create maps its wake address through: an existing mapping of THIS box
 * is answered without a second `mapBox`, and a `mapBox` failure is read back before a reason is named.
 */
const ctx: OrgContext = { userId: 'u1', orgId: 'oA', role: 'org-admin', subtreeIds: ['oA'] };

function domainsHarness(boxes: Array<{ azureId: string; accountId: string }>, orgId = 'oA', accountId = 'acctA') {
  const store = new FakeDomainsStore();
  const hosts = new FakeHostRegistryGlobal();
  const resolver = new FakeResolver();
  const audit = fakeAudit();
  const svc = new MtDomainsService(
    store as never, new FakeDomainRegistry() as never, hosts as never, resolver as never, new InProcessDomainEvents() as never,
    audit as never, fakeAccounts({ [orgId]: [accountId] }) as never, fakeVms({ [orgId]: boxes }) as never,
    // the production id format (mt-domains.module.ts makeDomainsConfig), so the create DTO's grammar is what these ids meet
    { hmacKey: 'a-server-side-hmac-key-at-least-32-bytes-long-xx', ourCa: 'letsencrypt.org', activatorTarget: 'activator.example.net', now: () => Date.now(), newId: () => 'd' + randomBytes(12).toString('hex') },
    { getByHost: jest.fn(async () => null) } as never,
    undefined, updatedInstallationGuard(),
  );
  /** Register, publish the TXT and verify a domain bound to the account — the verified, bound domain a create maps under. */
  const verifiedDomain = async (c: OrgContext, domain = 'acme.dev') => {
    const d = await svc.register(c, { domain, accountId });
    const ch = await svc.issueChallenge(c, d.id);
    resolver.txtByName[ch.recordName] = { txt: [ch.recordValue], ok: true };
    return svc.verify(c, d.id, 'corr-1');
  };
  return { svc, store, hosts, audit, verifiedDomain };
}

describe('MtDomainsService.ensureBoxAddress (UI-F-008)', () => {
  it('happy: maps <sub>.<domain> to the box through mapBox with the caller\'s ctx; a second call answers the same host with no second mapBox', async () => {
    const h = domainsHarness([{ azureId: 'vm-1', accountId: 'acctA' }]);
    const d = await h.verifiedDomain(ctx);
    expect(d.id).toMatch(DOMAIN_ID_RE);
    const mapBox = jest.spyOn(h.svc, 'mapBox');

    expect(await h.svc.ensureBoxAddress(ctx, d.id, 'devbox', 'vm-1')).toEqual({ ok: true, host: 'devbox.acme.dev' });
    expect(mapBox).toHaveBeenCalledTimes(1);
    expect(mapBox).toHaveBeenCalledWith(ctx, d.id, { sub: 'devbox', boxAzureId: 'vm-1' });
    expect(await h.store.repo('oA').boxMappings().findOne({ _id: 'devbox.acme.dev' })).toMatchObject({ boxAzureId: 'vm-1', domainId: d.id });

    expect(await h.svc.ensureBoxAddress(ctx, d.id, 'devbox', 'vm-1')).toEqual({ ok: true, host: 'devbox.acme.dev' });
    expect(mapBox).toHaveBeenCalledTimes(1); // the pre-read answered it
  });
});

describe('MtDomainsService.releaseBoxAddresses (UI-F-011)', () => {
  it('happy: a deleted box gives up its host through unmapBox — mapping gone, host claim released, outbox event, audit row; the host maps again', async () => {
    const boxes = [{ azureId: 'vm-1', accountId: 'acctA' }];
    const h = domainsHarness(boxes);
    const d = await h.verifiedDomain(ctx);
    expect(await h.svc.ensureBoxAddress(ctx, d.id, 'devbox', 'vm-1')).toEqual({ ok: true, host: 'devbox.acme.dev' });
    expect(h.hosts.rows.has('devbox.acme.dev')).toBe(true);
    const unmap = jest.spyOn(h.svc, 'unmapBox');

    boxes.splice(0, 1); // the delete removed the box's record first
    expect(await h.svc.releaseBoxAddresses(ctx, 'vm-1')).toEqual({ released: ['devbox.acme.dev'], failed: [] });
    expect(unmap).toHaveBeenCalledWith(ctx, d.id, 'devbox.acme.dev');
    expect(await h.store.repo('oA').boxMappings().findOne({ _id: 'devbox.acme.dev' })).toBeNull();
    expect(h.hosts.rows.has('devbox.acme.dev')).toBe(false); // the global claim is free again
    expect([...h.store.repo('oA')._outbox.docs.values()].filter((r) => r.type === 'domain.box-unmapped.v1')).toHaveLength(1);
    expect(h.audit.append).toHaveBeenCalledWith(ctx, expect.objectContaining({ action: 'box-unmapped', detail: 'devbox.acme.dev' }));

    boxes.push({ azureId: 'vm-2', accountId: 'acctA' }); // a re-create of the same name
    expect(await h.svc.ensureBoxAddress(ctx, d.id, 'devbox', 'vm-2')).toEqual({ ok: true, host: 'devbox.acme.dev' });
  });
});
