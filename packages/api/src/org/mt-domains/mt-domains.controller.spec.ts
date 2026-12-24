import { Reflector } from '@nestjs/core';
import { MtDomainsController } from './mt-domains.controller';
import { ORG_ROLES_KEY } from '../org-roles.guard';
import type { OrgContext } from '../org.service';

const ctx: OrgContext = { userId: 'u1', orgId: 'oeng', role: 'org-admin', subtreeIds: ['oeng'] };

function makeSvc() {
  return {
    list: jest.fn().mockResolvedValue([]),
    register: jest.fn().mockResolvedValue({ id: 'd1', ownership: 'verifying' }),
    issueChallenge: jest.fn().mockResolvedValue({ recordName: '_spot-verify.acme.dev', recordValue: 'spot-verify=x', expiresAt: 'z' }),
    verify: jest.fn().mockResolvedValue({ id: 'd1', ownership: 'verified' }),
    bind: jest.fn().mockResolvedValue({ id: 'd1' }),
    mapBox: jest.fn().mockResolvedValue({ host: 'box.acme.dev', mappingRevision: 1 }),
    unmapBox: jest.fn().mockResolvedValue(undefined),
    dnsCredential: jest.fn().mockResolvedValue({ domain: 'acme.dev' }),
    release: jest.fn().mockResolvedValue(undefined),
  };
}

describe('MtDomainsController — route delegation (ctx from OrgContext, never a request field)', () => {
  it('GET / → service.list(ctx)', async () => {
    const svc = makeSvc();
    await new MtDomainsController(svc as never).list(ctx);
    expect(svc.list).toHaveBeenCalledWith(ctx);
  });
  it('POST / → service.register(ctx, dto)', async () => {
    const svc = makeSvc();
    await new MtDomainsController(svc as never).register(ctx, { domain: 'acme.dev', accountId: 'a1' });
    expect(svc.register).toHaveBeenCalledWith(ctx, { domain: 'acme.dev', accountId: 'a1' });
  });
  it('POST /:id/challenge → service.issueChallenge(ctx, id)', async () => {
    const svc = makeSvc();
    await new MtDomainsController(svc as never).challenge(ctx, 'd1');
    expect(svc.issueChallenge).toHaveBeenCalledWith(ctx, 'd1');
  });
  it('POST /:id/verify → service.verify(ctx, id, correlationId)', async () => {
    const svc = makeSvc();
    await new MtDomainsController(svc as never).verify(ctx, 'd1', 'corr-9');
    expect(svc.verify).toHaveBeenCalledWith(ctx, 'd1', 'corr-9');
  });
  it('POST /:id/verify mints a correlation id when the header is absent', async () => {
    const svc = makeSvc();
    await new MtDomainsController(svc as never).verify(ctx, 'd1', undefined);
    expect(svc.verify).toHaveBeenCalledWith(ctx, 'd1', expect.stringMatching(/^c[0-9a-f]+$/));
  });
  it('POST /:id/bind → service.bind(ctx, id, accountId)', async () => {
    const svc = makeSvc();
    await new MtDomainsController(svc as never).bind(ctx, 'd1', { accountId: 'a2' });
    expect(svc.bind).toHaveBeenCalledWith(ctx, 'd1', 'a2');
  });
  it('POST /:id/boxes → service.mapBox(ctx, id, dto)', async () => {
    const svc = makeSvc();
    await new MtDomainsController(svc as never).mapBox(ctx, 'd1', { sub: 'box', boxAzureId: 'vm-1' });
    expect(svc.mapBox).toHaveBeenCalledWith(ctx, 'd1', { sub: 'box', boxAzureId: 'vm-1' });
  });
  it('DELETE /:id/boxes/:host → service.unmapBox(ctx, id, host)', async () => {
    const svc = makeSvc();
    await new MtDomainsController(svc as never).unmapBox(ctx, 'd1', 'box.acme.dev');
    expect(svc.unmapBox).toHaveBeenCalledWith(ctx, 'd1', 'box.acme.dev');
  });
  it('GET /:id/dns-credential → service.dnsCredential(ctx, id)', async () => {
    const svc = makeSvc();
    await new MtDomainsController(svc as never).dnsCredential(ctx, 'd1');
    expect(svc.dnsCredential).toHaveBeenCalledWith(ctx, 'd1');
  });
  it('DELETE /:id → service.release(ctx, id)', async () => {
    const svc = makeSvc();
    await new MtDomainsController(svc as never).release(ctx, 'd1');
    expect(svc.release).toHaveBeenCalledWith(ctx, 'd1');
  });
});

describe('MtDomainsController — RBAC metadata (re-checked at the service too — §5.2)', () => {
  const reflector = new Reflector();
  const proto = MtDomainsController.prototype;
  const roles = (h: (...a: never[]) => unknown) => reflector.get<string[]>(ORG_ROLES_KEY, h);

  it('list has NO @OrgRoles (any org member may read)', () => {
    expect(roles(proto.list)).toBeUndefined();
  });
  it('register / challenge / verify / bind / dns-credential / release require org-admin', () => {
    for (const h of [proto.register, proto.challenge, proto.verify, proto.bind, proto.dnsCredential, proto.release]) {
      expect(roles(h)).toEqual(['org-admin']);
    }
  });
  it('box map/unmap allow org-admin OR operator (a day-2 box add)', () => {
    expect(roles(proto.mapBox)).toEqual(['org-admin', 'operator']);
    expect(roles(proto.unmapBox)).toEqual(['org-admin', 'operator']);
  });
});
