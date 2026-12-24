import { UsersController } from './users.controller';

/**
 * Who an admin action is ATTRIBUTED to in the audit log.
 *
 * Found in review of decision D14 (round 4): `actorOf` read `req.session.username` alone, so a gateway-authenticated
 * admin who also carried an unrelated API cookie — another person's, or a personal-Microsoft login that had just been
 * turned off — was recorded as the COOKIE's owner. An audit row naming the wrong person is worse than none: it is
 * believed. It now takes the canonical principal first, the same idiom roles.guard uses for the role.
 */
function make() {
  const users = { setRole: jest.fn().mockResolvedValue({}), remove: jest.fn().mockResolvedValue(undefined) };
  return { ctrl: new UsersController(users as never), users };
}

describe('UsersController — the audit actor is the person who actually acted', () => {
  it('a gateway admin is recorded by THEIR name, never a co-present cookie owner\'s', async () => {
    const { ctrl, users } = make();
    const req = { gatewayPrincipal: true, authUsername: 'gateway-admin', session: { username: 'microsoft-stale' } } as never;
    await ctrl.remove('u2', req);
    expect(users.remove).toHaveBeenCalledWith('u2', 'user:gateway-admin');
    await ctrl.setRole('u2', { role: 'finops' } as never, req);
    expect(users.setRole).toHaveBeenCalledWith('u2', 'finops', 'user:gateway-admin');
  });

  it('a plain session user is recorded by the session name, exactly as before', async () => {
    const { ctrl, users } = make();
    await ctrl.remove('u2', { session: { username: 'admin' } } as never);
    expect(users.remove).toHaveBeenCalledWith('u2', 'user:admin');
  });

  it('a gateway principal with no resolvable record is "unknown" — never borrowed from the cookie', async () => {
    const { ctrl, users } = make();
    await ctrl.remove('u2', { gatewayPrincipal: true, authUsername: null, session: { username: 'microsoft-stale' } } as never);
    expect(users.remove).toHaveBeenCalledWith('u2', 'user:unknown');
  });
});
