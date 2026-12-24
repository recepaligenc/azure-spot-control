import { ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { OrgController } from './org.controller';

function make(connected = true) {
  const orgs = {
    createOrg: jest.fn().mockResolvedValue({ _id: 'onew', name: 'Acme' }),
    listOrgsFor: jest.fn().mockResolvedValue([{ orgId: 'oeng', name: 'Eng', role: 'operator', suspended: false }]),
    assertCanActivate: jest.fn().mockResolvedValue(undefined),
  };
  const mongo = { isConnected: () => connected };
  const orgStore = { provision: jest.fn().mockResolvedValue(undefined) };
  return { ctrl: new OrgController(orgs as never, mongo as never, orgStore as never), orgs, orgStore };
}
const reqWith = (session: Record<string, unknown>) => ({ session }) as never;

describe('OrgController', () => {
  it('503 when the Mongo store is not enabled', async () => {
    const { ctrl } = make(false);
    await expect(ctrl.create({ name: 'x' }, reqWith({ userId: 'u1' }))).rejects.toBeInstanceOf(ServiceUnavailableException);
    await expect(ctrl.list(reqWith({ userId: 'u1' }))).rejects.toBeInstanceOf(ServiceUnavailableException);
    await expect(ctrl.switchActive({ orgId: 'oeng' }, reqWith({ userId: 'u1' }))).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('create: creates the org, provisions its tenant indexes, and makes it active when the user had no active org', async () => {
    const { ctrl, orgs, orgStore } = make();
    const session = { userId: 'u1' } as Record<string, unknown>;
    const out = await ctrl.create({ name: 'Acme' }, reqWith(session));
    expect(orgs.createOrg).toHaveBeenCalledWith({ name: 'Acme', parentId: null }, 'u1');
    expect(orgStore.provision).toHaveBeenCalledWith('onew'); // tenant-collection indexes provisioned
    expect(out).toEqual({ orgId: 'onew', name: 'Acme' });
    expect(session.activeOrgId).toBe('onew'); // first org → active
  });

  it('create: does NOT override an existing active org', async () => {
    const { ctrl } = make();
    const session = { userId: 'u1', activeOrgId: 'oexisting' } as Record<string, unknown>;
    await ctrl.create({ name: 'Acme' }, reqWith(session));
    expect(session.activeOrgId).toBe('oexisting');
  });

  it('switchActive: verifies membership then sets the active org', async () => {
    const { ctrl, orgs } = make();
    const session = { userId: 'u1', activeOrgId: 'oold' } as Record<string, unknown>;
    const out = await ctrl.switchActive({ orgId: 'oeng' }, reqWith(session));
    expect(orgs.assertCanActivate).toHaveBeenCalledWith('u1', 'oeng');
    expect(out).toEqual({ activeOrgId: 'oeng' });
    expect(session.activeOrgId).toBe('oeng');
  });

  it('switchActive: a rejected membership (403) does NOT change the active org', async () => {
    const { ctrl, orgs } = make();
    orgs.assertCanActivate.mockRejectedValue(new ForbiddenException());
    const session = { userId: 'u1', activeOrgId: 'oold' } as Record<string, unknown>;
    await expect(ctrl.switchActive({ orgId: 'oforbidden' }, reqWith(session))).rejects.toBeInstanceOf(ForbiddenException);
    expect(session.activeOrgId).toBe('oold'); // unchanged
  });

  it('switchActive: with a gateway login, the GATEWAY person is authorized — never a co-present cookie\'s person', async () => {
    // Review of decision D14 reproduced this: a valid gateway login plus an unrelated API cookie was authorized as the
    // COOKIE's user. `create` and `list` beside it already used the canonical resolver; this handler read the session.
    const { ctrl, orgs } = make();
    const session = { userId: 'cookie-person', activeOrgId: 'oold' } as Record<string, unknown>;
    const req = { session, gatewayContext: { userId: 'gateway-person' } } as never;
    await ctrl.switchActive({ orgId: 'oeng' }, req);
    expect(orgs.assertCanActivate).toHaveBeenCalledWith('gateway-person', 'oeng');
    expect(orgs.assertCanActivate).not.toHaveBeenCalledWith('cookie-person', expect.anything());
  });

  it('switchActive: no identity at all is refused, not passed through as undefined', async () => {
    const { ctrl, orgs } = make();
    await expect(ctrl.switchActive({ orgId: 'oeng' }, reqWith({}))).rejects.toThrow(/Authentication required/);
    expect(orgs.assertCanActivate).not.toHaveBeenCalled();
  });

  it('list: returns the caller\'s orgs', async () => {
    const { ctrl } = make();
    expect(await ctrl.list(reqWith({ userId: 'u1' }))).toEqual([{ orgId: 'oeng', name: 'Eng', role: 'operator', suspended: false }]);
  });
});

it('gateway org handlers never require or mutate a legacy API session', async () => {
  const { ctrl, orgs } = make();
  const req = { gatewayContext: { userId: 'gateway-person' } } as never;
  await expect(ctrl.create({ name: 'New' }, req)).resolves.toEqual({ orgId: 'onew', name: 'Acme' });
  await expect(ctrl.switchActive({ orgId: 'oeng' }, req)).resolves.toEqual({ activeOrgId: 'oeng' });
  expect(orgs.assertCanActivate).toHaveBeenCalledWith('gateway-person', 'oeng');
  expect((req as { session?: unknown }).session).toBeUndefined();
});
