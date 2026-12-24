import { OidcIdentityMapper } from './oidc-identity-mapper.service';
import { OidcError } from './oidc-provider.port';
import type { VerifiedIdentity } from './id-token-validator';
import type { ResolvedTenant } from './tenant-allowlist';
import type { UserStore } from '../../users/user-store.service';
import type { OrgService } from '../../org/org.service';
import type { OidcIdentityStore, OidcIdentityDoc } from './oidc-identity.store';

/**
 * Identity-mapping unit tests (§4.3, T5) with in-memory fakes for the three stores. The load-bearing assertion:
 * linking is ALWAYS on (tid,oid), NEVER an email auto-link to an existing local user (the account-takeover hole).
 */

type UserRow = { _id: string; username: string; passwordHash: string; role: string };

function makeFakes() {
  const users: UserRow[] = [];
  const links: OidcIdentityDoc[] = [];
  const memberships: Array<{ orgId: string; userId: string; role: string }> = [];

  const userStore = {
    findById: async (id: string) => users.find((u) => u._id === id) ?? null,
    findByUsername: async (username: string) => users.find((u) => u.username === username) ?? null,
    create: async (input: { username: string; passwordHash: string; role?: string }) => {
      if (users.some((u) => u.username === input.username)) return null; // unique index
      const row: UserRow = { _id: 'u' + (users.length + 1), username: input.username, passwordHash: input.passwordHash, role: input.role ?? 'operator' };
      users.push(row);
      return row;
    },
    remove: async (id: string) => {
      const i = users.findIndex((u) => u._id === id);
      if (i >= 0) users.splice(i, 1);
      return i >= 0;
    },
  } as unknown as UserStore;

  const orgService = {
    addMember: async (orgId: string, userId: string, role: string) => {
      if (memberships.some((m) => m.orgId === orgId && m.userId === userId)) return false;
      memberships.push({ orgId, userId, role });
      return true;
    },
    removeMember: async (orgId: string, userId: string) => {
      const i = memberships.findIndex((m) => m.orgId === orgId && m.userId === userId);
      if (i >= 0) memberships.splice(i, 1);
      return i >= 0;
    },
  } as unknown as OrgService;

  const linkStore = {
    findByTidOid: async (tid: string, oid: string) => links.find((l) => l.tid === tid && l.oid === oid) ?? null,
    findByUserId: async (userId: string) => links.filter((l) => l.userId === userId),
    link: async (input: { tid: string; oid: string; userId: string; email?: string }) => {
      if (links.some((l) => l.tid === input.tid && l.oid === input.oid)) return null; // unique (tid,oid)
      const doc = { _id: 'oi' + (links.length + 1), ...input, linkedAt: new Date() } as OidcIdentityDoc;
      links.push(doc);
      return doc;
    },
    unlink: async (tid: string, oid: string) => {
      const i = links.findIndex((l) => l.tid === tid && l.oid === oid);
      if (i >= 0) links.splice(i, 1);
      return i >= 0;
    },
  } as unknown as OidcIdentityStore;

  return { users, links, memberships, userStore, orgService, linkStore };
}

const identity = (over: Partial<VerifiedIdentity> = {}): VerifiedIdentity => ({ tid: 't-eng', oid: 'oid-alice', email: 'alice@eng.example', ...over });
const tenant = (over: Partial<ResolvedTenant> = {}): ResolvedTenant => ({ tid: 't-eng', orgId: 'o-eng', jitPolicy: 'jit', jitRole: 'operator', ...over });

describe('OidcIdentityMapper.resolve (§4.3, T5)', () => {
  it('EXISTING (tid,oid) link → that user + the tenant active org, WITHOUT re-adding membership (codex HIGH)', async () => {
    const f = makeFakes();
    f.users.push({ _id: 'u-existing', username: 'alice-local', passwordHash: 'x', role: 'operator' });
    f.links.push({ _id: 'oi0', tid: 't-eng', oid: 'oid-alice', userId: 'u-existing', linkedAt: new Date() } as OidcIdentityDoc);
    const mapper = new OidcIdentityMapper(f.userStore, f.orgService, f.linkStore);

    const p = await mapper.resolve(identity(), tenant());
    expect(p).toMatchObject({ userId: 'u-existing', username: 'alice-local', orgId: 'o-eng', jitProvisioned: false });
    // A removed member must NOT be silently re-granted membership by an SSO login — the login sets the active org
    // and OrgContextGuard re-checks membership live (403 if removed). So resolve() adds NO membership here.
    expect(f.memberships).toHaveLength(0);
  });

  it('a REMOVED existing-link member is NOT re-granted membership on SSO login (fail-closed to OrgContextGuard)', async () => {
    const f = makeFakes();
    f.users.push({ _id: 'u-removed', username: 'bob-local', passwordHash: 'x', role: 'operator' });
    f.links.push({ _id: 'oi0', tid: 't-eng', oid: 'oid-bob', userId: 'u-removed', linkedAt: new Date() } as OidcIdentityDoc);
    // NOTE: no membership row for u-removed in o-eng (admin removed them)
    const mapper = new OidcIdentityMapper(f.userStore, f.orgService, f.linkStore);
    await mapper.resolve(identity({ oid: 'oid-bob' }), tenant());
    expect(f.memberships.find((m) => m.userId === 'u-removed')).toBeUndefined(); // still not a member — no back-door
  });

  it('NO link + policy JIT → provisions a NEW user (least-priv), org member, and the (tid,oid) link', async () => {
    const f = makeFakes();
    const mapper = new OidcIdentityMapper(f.userStore, f.orgService, f.linkStore);
    const p = await mapper.resolve(identity(), tenant({ jitPolicy: 'jit' }));
    expect(p.jitProvisioned).toBe(true);
    expect(p.role).toBe('operator'); // never admin (§5 fail-safe)
    expect(p.orgId).toBe('o-eng');
    // a link keyed on (tid,oid) exists
    expect(f.links).toHaveLength(1);
    expect(f.links[0]).toMatchObject({ tid: 't-eng', oid: 'oid-alice', userId: p.userId });
    // the SSO user has an unusable password (no local login)
    expect(f.users.find((u) => u._id === p.userId)!.passwordHash).toMatch(/^sso-only:/);
  });

  it('NO link + policy DENY → refuses with oidc-no-account (ask an admin) — no user, no link', async () => {
    const f = makeFakes();
    const mapper = new OidcIdentityMapper(f.userStore, f.orgService, f.linkStore);
    await expect(mapper.resolve(identity(), tenant({ jitPolicy: 'deny' }))).rejects.toMatchObject({ code: 'oidc-no-account' });
    expect(f.users).toHaveLength(0);
    expect(f.links).toHaveLength(0);
  });

  it('T5: an existing LOCAL user with the SAME email is NEVER auto-linked — JIT makes a distinct account', async () => {
    const f = makeFakes();
    // a pre-existing local user whose username equals the Entra email local-part
    f.users.push({ _id: 'u-victim', username: 'alice@eng.example', passwordHash: 'real-hash', role: 'admin' });
    const mapper = new OidcIdentityMapper(f.userStore, f.orgService, f.linkStore);

    const p = await mapper.resolve(identity({ email: 'alice@eng.example' }), tenant({ jitPolicy: 'jit' }));
    // the Entra login did NOT resolve to the victim admin account (no email auto-link)
    expect(p.userId).not.toBe('u-victim');
    expect(p.role).toBe('operator'); // the new SSO account is least-priv, NOT the victim's admin
    // the victim's account is untouched (still admin, still its own password)
    expect(f.users.find((u) => u._id === 'u-victim')).toMatchObject({ role: 'admin', passwordHash: 'real-hash' });
    // the link points at the NEW account, not the victim
    expect(f.links[0].userId).toBe(p.userId);
  });

  it('an existing link whose app user was DELETED → refuses (no silent re-provision)', async () => {
    const f = makeFakes();
    f.links.push({ _id: 'oi0', tid: 't-eng', oid: 'oid-alice', userId: 'u-gone', linkedAt: new Date() } as OidcIdentityDoc);
    const mapper = new OidcIdentityMapper(f.userStore, f.orgService, f.linkStore);
    await expect(mapper.resolve(identity(), tenant())).rejects.toBeInstanceOf(OidcError);
  });

  it('ROLLBACK: if addMember INSERTS then THROWS, the failed JIT leaves NO user, NO membership, NO link (codex R2)', async () => {
    const f = makeFakes();
    // addMember inserts the row and THEN throws (the exact partial-write codex flagged) — compensation must clean it.
    (f.orgService as unknown as { addMember: (o: string, u: string, r: string) => Promise<boolean> }).addMember = async (orgId, userId, role) => {
      f.memberships.push({ orgId, userId, role });
      throw new Error('membership write failed after insert');
    };
    const mapper = new OidcIdentityMapper(f.userStore, f.orgService, f.linkStore);
    await expect(mapper.resolve(identity(), tenant({ jitPolicy: 'jit' }))).rejects.toThrow();
    expect(f.users).toHaveLength(0); // user rolled back
    expect(f.links).toHaveLength(0); // link rolled back
    expect(f.memberships).toHaveLength(0); // the inserted-then-thrown membership removed by (orgId,userId)
  });

  it('ROLLBACK: if link insert throws (DB error, not a race), the user is removed (no orphan)', async () => {
    const f = makeFakes();
    (f.linkStore as unknown as { link: () => Promise<never> }).link = async () => { throw new Error('link write failed'); };
    const mapper = new OidcIdentityMapper(f.userStore, f.orgService, f.linkStore);
    await expect(mapper.resolve(identity(), tenant({ jitPolicy: 'jit' }))).rejects.toThrow();
    expect(f.users).toHaveLength(0);
    expect(f.memberships).toHaveLength(0);
  });

  it('two different (tid,oid) from the SAME email → two DISTINCT accounts (identity is (tid,oid), not email)', async () => {
    const f = makeFakes();
    const mapper = new OidcIdentityMapper(f.userStore, f.orgService, f.linkStore);
    const p1 = await mapper.resolve(identity({ tid: 't-a', oid: 'oid-1', email: 'same@x.example' }), tenant({ tid: 't-a', orgId: 'o-a' }));
    const p2 = await mapper.resolve(identity({ tid: 't-b', oid: 'oid-2', email: 'same@x.example' }), tenant({ tid: 't-b', orgId: 'o-b' }));
    expect(p1.userId).not.toBe(p2.userId);
    expect(f.links).toHaveLength(2);
  });
});
