import type { Db } from 'mongodb';
import { GatewayError } from './errors';
import { OrgDirectory } from './org-directory';

/** Minimal in-memory stand-in for the registry collections (findOne/find/insertOne/createIndex only). */
class FakeCollection<T extends { [k: string]: unknown }> {
  rows: T[] = [];
  async findOne(q: Partial<T>): Promise<T | null> {
    return this.rows.find((r) => matches(r, q)) ?? null;
  }
  find(q: Record<string, unknown>): { toArray: () => Promise<T[]> } {
    return { toArray: async () => this.rows.filter((r) => matches(r, q)) };
  }
  async insertOne(doc: T): Promise<void> {
    if ('_id' in doc && this.rows.some((r) => r._id === doc._id)) {
      const err = new Error('E11000 duplicate key') as Error & { code: number };
      err.code = 11000;
      throw err;
    }
    this.rows.push(doc);
  }
  async createIndex(): Promise<string> {
    return 'ok';
  }
}
function matches(row: Record<string, unknown>, q: Record<string, unknown>): boolean {
  return Object.entries(q).every(([k, v]) => {
    const val = row[k];
    if (v && typeof v === 'object' && '$in' in (v as Record<string, unknown>)) {
      return ((v as { $in: unknown[] }).$in).includes(val);
    }
    if (v && typeof v === 'object' && '$ne' in (v as Record<string, unknown>)) {
      return val !== (v as { $ne: unknown }).$ne;
    }
    return val === v || (v === null && (val === null || val === undefined));
  });
}

function fakeDb(): { db: Db; cols: Record<string, FakeCollection<Record<string, unknown>>> } {
  const backing: Record<string, FakeCollection<Record<string, unknown>>> = {};
  const get = (name: string) => (backing[name] ??= new FakeCollection());
  const db = { collection: get, client: { startSession: () => ({
    withTransaction: async (work: () => Promise<unknown>) => {
      const before = Object.fromEntries(Object.entries(backing).map(([key, col]) => [key, [...col.rows]]));
      try { return await work(); }
      catch (error) { for (const [key, col] of Object.entries(backing)) col.rows = before[key] ?? []; throw error; }
    },
    endSession: async () => undefined,
  }) } } as unknown as Db;
  // Proxy so test setup touching cols['orgs'] creates the collection exactly like db.collection() does.
  const cols = new Proxy(backing, { get: (_t, name: string) => get(name) }) as Record<string, FakeCollection<Record<string, unknown>>>;
  return { db, cols };
}

describe('OrgDirectory (gateway-owned org resolution — mirrors api semantics)', () => {
  let dir: OrgDirectory;
  let cols: Record<string, FakeCollection<Record<string, unknown>>>;

  beforeEach(async () => {
    const f = fakeDb();
    cols = f.cols;
    dir = new OrgDirectory(f.db);
    await cols['orgs'].insertOne({ _id: 'oaaa', name: 'A', suspendedAt: null, ipAllowlist: [] });
    await cols['orgs'].insertOne({ _id: 'obbb', name: 'B', suspendedAt: new Date() });
    await cols['memberships'].insertOne({ _id: 'm1', userId: 'u1', orgId: 'oaaa', role: 'org-admin' });
    await cols['memberships'].insertOne({ _id: 'm2', userId: 'u1', orgId: 'obbb', role: 'operator' });
    await cols['org_closure'].insertOne({ ancestorId: 'oaaa', descendantId: 'oaaa' });
    await cols['org_closure'].insertOne({ ancestorId: 'oaaa', descendantId: 'obbb' });
  });

  it('refuses any tenant (o_*) namespace outright', () => {
    expect(() => (dir as unknown as { col: (n: string) => unknown })['col']('o_x_vms')).toThrow(/tenant namespace refused/);
  });

  it('resolves a member context with the live subtree (suspended descendants excluded)', async () => {
    const ctx = await dir.resolveContext('u1', 'oaaa');
    expect(ctx).toMatchObject({ userId: 'u1', orgId: 'oaaa', role: 'org-admin' });
    expect(ctx.subtreeIds).toEqual(['oaaa']); // obbb suspended → excluded, mirrors api subtreeIds
  });

  it('fails closed: no active org → 403 no_active_org', async () => {
    await expect(dir.resolveContext('u1', undefined)).rejects.toMatchObject({ code: 'no_active_org', statusCode: 403 });
  });

  it('fails closed: non-member → 403 not_a_member (membership, not existence)', async () => {
    await expect(dir.resolveContext('u2', 'oaaa')).rejects.toMatchObject({ code: 'not_a_member', statusCode: 403 });
  });

  it('fails closed: suspended org → 403 org_suspended', async () => {
    await expect(dir.resolveContext('u1', 'obbb')).rejects.toMatchObject({ code: 'org_suspended', statusCode: 403 });
  });

  it('fails closed: missing org → 404 org_missing', async () => {
    await cols['memberships'].insertOne({ _id: 'm3', userId: 'u1', orgId: 'oghost', role: 'operator' });
    await expect(dir.resolveContext('u1', 'oghost')).rejects.toMatchObject({ code: 'org_missing', statusCode: 404 });
  });

  it('defaultOrgIdFor prefers a LIVE org over a suspended one', async () => {
    expect(await dir.defaultOrgIdFor('u1')).toBe('oaaa');
  });

  it('identity link: (iss,sub) resolves the platform user; unlinked → null', async () => {
    await dir.linkIdentity({ iss: 'https://kc/realms/idlezero', sub: 'kc1' }, 'u1', 'a@b.c');
    expect((await dir.identityFor({ iss: 'https://kc/realms/idlezero', sub: 'kc1' }))?.userId).toBe('u1');
    // bare sub from a DIFFERENT issuer must NOT resolve (§3.2 — (iss,sub) is the key, never sub alone)
    expect(await dir.identityFor({ iss: 'https://evil/realms/idlezero', sub: 'kc1' })).toBeNull();
  });

  it('assertCanActivate: member of a live org ok; suspended refused', async () => {
    await expect(dir.assertCanActivate('u1', 'oaaa')).resolves.toBeUndefined();
    await expect(dir.assertCanActivate('u1', 'obbb')).rejects.toBeInstanceOf(GatewayError);
  });

  describe('JIT first-login provisioning (GW-6)', () => {
    const NEW_IDP = { iss: 'https://kc/realms/idlezero', sub: 'fresh-1' };

    it('provisions user + root org (self-closure) + org-admin membership + link, in that order', async () => {
      const link = await dir.provisionFirstLogin(NEW_IDP, { username: 'newbie', email: 'n@b.c' });
      expect(link.userId).toMatch(/^u[0-9a-f]{24}$/);
      const user = await cols['users'].findOne({ username: 'newbie' });
      expect(user).toMatchObject({ role: 'operator' });
      expect((user as { passwordHash: string }).passwordHash).toMatch(/^\$argon2id\$/); // valid-but-unusable
      const membership = await cols['memberships'].findOne({ userId: link.userId });
      expect(membership).toMatchObject({ role: 'org-admin' });
      const org = await cols['orgs'].findOne({ _id: (membership as { orgId: string }).orgId });
      expect(org).toMatchObject({ suspendedAt: null });
      // and the context resolves end-to-end for the new identity
      const ctx = await dir.resolveContext(link.userId, (membership as { orgId: string }).orgId);
      expect(ctx.role).toBe('org-admin');
    });

    it.each(['operator', 'admin'])('refuses an UNLINKED existing %s account without changing its roles or memberships', async role => {
      await cols['users'].insertOne({ _id: 'uexisting', username: 'halfway', passwordHash: 'x', role });
      await cols['memberships'].insertOne({ _id: 'old', userId: 'uexisting', orgId: 'oaaa', role: 'org-admin' });
      await expect(dir.provisionFirstLogin(NEW_IDP, { username: 'halfway', email: 'different@example.test' }))
        .rejects.toMatchObject({ code: 'identity_not_linked' });
      expect(cols['users'].rows).toEqual([{ _id: 'uexisting', username: 'halfway', passwordHash: 'x', role }]);
      expect(cols['idp_identities'].rows).toHaveLength(0);
      expect(await cols['memberships'].findOne({ _id: 'old' })).toMatchObject({ userId: 'uexisting', role: 'org-admin' });
    });

    it('repeated exact identity returns the same committed account, even if the display username changed', async () => {
      const link = await dir.provisionFirstLogin(NEW_IDP, { username: 'newbie' });
      expect(await dir.provisionFirstLogin(NEW_IDP, { username: 'renamed' })).toEqual(link);
      expect(cols['users'].rows).toHaveLength(1);
    });

    it.each(['users', 'orgs', 'org_closure', 'memberships', 'idp_identities'])('a %s write failure rolls the whole first login back', async collection => {
      const before = Object.fromEntries(['users', 'orgs', 'org_closure', 'memberships', 'idp_identities'].map(key => [key, cols[key].rows.length]));
      jest.spyOn(cols[collection], 'insertOne').mockRejectedValueOnce(new Error('injected database failure'));
      await expect(dir.provisionFirstLogin(NEW_IDP, { username: 'newbie' })).rejects.toThrow('injected database failure');
      for (const [key, count] of Object.entries(before)) expect(cols[key].rows).toHaveLength(count);
    });

    it('a username already LINKED to a DIFFERENT identity is refused (no silent takeover)', async () => {
      await cols['users'].insertOne({ _id: 'uowned', username: 'taken', passwordHash: 'x', role: 'operator' });
      await dir.linkIdentity({ iss: 'https://kc/realms/idlezero', sub: 'owner-1' }, 'uowned');
      await expect(
        dir.provisionFirstLogin({ iss: 'https://kc/realms/idlezero', sub: 'attacker-2' }, { username: 'taken' }),
      ).rejects.toMatchObject({ code: 'identity_not_linked' });
    });


    it('REGRESSION (codex): two DIFFERENT subs under the SAME issuer both link — the _id depends on the whole pair', async () => {
      const iss = 'https://api-local.idlezero.example/auth/realms/idlezero'; // long shared prefix — the old truncated _id collided here
      const l1 = await dir.provisionFirstLogin({ iss, sub: 'user-one' }, { username: 'one' });
      const l2 = await dir.provisionFirstLogin({ iss, sub: 'user-two' }, { username: 'two' });
      expect(l1._id).not.toBe(l2._id);
      expect(l1.userId).not.toBe(l2.userId);
      // and a duplicate re-link of the SAME pair to the SAME user is a clean no-op (concurrent double-login)
      await expect(dir.linkIdentity({ iss, sub: 'user-one' }, l1.userId)).resolves.toBeUndefined();
    });

    it('no username AND no email → refused', async () => {
      await expect(dir.provisionFirstLogin({ iss: 'x', sub: 'y' }, {})).rejects.toMatchObject({ code: 'identity_not_linked' });
    });
  });
});
