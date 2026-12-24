import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { OrgService, newOrgId } from './org.service';
import type { ClosureRow } from './org-closure';

// A fake Mongo: registryCollection (refuses o_*) + withTransaction (runs the fn) + per-collection mocks with
// session-tolerant findOne/find/insertOne/insertMany. Records writes.
function fakeMongo() {
  const data: Record<string, Record<string, unknown>[]> = { orgs: [], org_closure: [], memberships: [] };
  const findOneImpl: Record<string, (q: Record<string, unknown>) => unknown> = {};
  // minimal query matcher incl. $in / $ne (enough for the suspended-subtree filter)
  const m = (d: Record<string, unknown>, q: Record<string, unknown>) =>
    Object.entries(q).every(([k, v]) => {
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        if ('$in' in v) return (v as { $in: unknown[] }).$in.includes(d[k]);
        if ('$ne' in v) return d[k] !== (v as { $ne: unknown }).$ne;
      }
      return d[k] === v;
    });
  const registryCollection = (name: string) => {
    if (name.startsWith('o_')) throw new Error('registry path may not access a tenant namespace');
    data[name] ??= [];
    return {
      findOne: async (q: Record<string, unknown>, _opts?: unknown) => (findOneImpl[name] ? findOneImpl[name](q) : (data[name].find((d) => m(d, q)) ?? null)),
      find: (q: Record<string, unknown>, _opts?: unknown) => ({
        toArray: async () => data[name].filter((d) => m(d, q)),
      }),
      insertOne: async (doc: Record<string, unknown>, _opts?: unknown) => { data[name].push(doc); return { insertedId: doc._id }; },
      insertMany: async (docs: Record<string, unknown>[], _opts?: unknown) => { data[name].push(...docs); return { insertedCount: docs.length }; },
    };
  };
  const mongo = {
    registryCollection,
    withTransaction: async <T>(fn: (s: unknown) => Promise<T>) => fn({}),
  } as never;
  return { mongo, data, setFindOne: (name: string, fn: (q: Record<string, unknown>) => unknown) => { findOneImpl[name] = fn; } };
}

describe('newOrgId', () => {
  it('is collection-name-safe (letter-led, lowercase hex — no dashes/path chars)', () => {
    for (let i = 0; i < 50; i++) expect(newOrgId()).toMatch(/^o[0-9a-f]+$/);
  });
});

describe('OrgService.createOrg', () => {
  it('a ROOT org: inserts the org (path /<id>/), a single self closure row, and a creator org-admin membership', async () => {
    const { mongo, data } = fakeMongo();
    const out = await new OrgService(mongo).createOrg({ name: 'Acme' }, 'user1');
    expect(out).toMatchObject({ name: 'Acme', parentId: null, path: `/${out._id}/` });
    expect(data.orgs).toHaveLength(1);
    expect(data.org_closure).toEqual([{ ancestorId: out._id, descendantId: out._id, depth: 0 }]);
    expect(data.memberships[0]).toMatchObject({ userId: 'user1', orgId: out._id, role: 'org-admin' });
  });

  it('a SUB-org: links to every ancestor in the closure + nests the path under the parent', async () => {
    const { mongo, data, setFindOne } = fakeMongo();
    // parent "eng" already exists with its own closure (root → eng); creator org-admins root (an ancestor)
    setFindOne('orgs', () => ({ _id: 'oeng', path: '/oroot/oeng/', suspendedAt: null }));
    (data.org_closure as unknown as ClosureRow[]).push(
      { ancestorId: 'oeng', descendantId: 'oeng', depth: 0 },
      { ancestorId: 'oroot', descendantId: 'oeng', depth: 1 },
    );
    data.memberships.push({ userId: 'user2', orgId: 'oroot', role: 'org-admin' });
    const out = await new OrgService(mongo).createOrg({ name: 'Platform', parentId: 'oeng' }, 'user2');
    expect(out.path).toBe(`/oroot/oeng/${out._id}/`);
    // the NEW closure rows: self(0), eng(1), root(2)
    const newRows = (data.org_closure as unknown as ClosureRow[]).filter((r) => r.descendantId === out._id);
    expect(newRows).toEqual(
      expect.arrayContaining([
        { ancestorId: out._id, descendantId: out._id, depth: 0 },
        { ancestorId: 'oeng', descendantId: out._id, depth: 1 },
        { ancestorId: 'oroot', descendantId: out._id, depth: 2 },
      ]),
    );
    expect(newRows).toHaveLength(3);
  });

  it('REFUSES a sub-org when the creator is NOT an admin of the parent/ancestor (403) — no grafting (codex BLOCKER-2)', async () => {
    const { mongo, data, setFindOne } = fakeMongo();
    setFindOne('orgs', () => ({ _id: 'oeng', path: '/oroot/oeng/', suspendedAt: null }));
    (data.org_closure as unknown as ClosureRow[]).push(
      { ancestorId: 'oeng', descendantId: 'oeng', depth: 0 },
      { ancestorId: 'oroot', descendantId: 'oeng', depth: 1 },
    );
    // attacker is org-admin of a DIFFERENT, unrelated org — must NOT be able to graft under oeng
    data.memberships.push({ userId: 'attacker', orgId: 'ostranger', role: 'org-admin' });
    await expect(new OrgService(mongo).createOrg({ name: 'evil', parentId: 'oeng' }, 'attacker')).rejects.toBeInstanceOf(ForbiddenException);
    expect(data.orgs).toHaveLength(0); // nothing written
  });

  it('REFUSES a sub-org whose parent closure is missing its self-row (400, corrupt registry — codex MAJOR-2)', async () => {
    const { mongo, data, setFindOne } = fakeMongo();
    setFindOne('orgs', () => ({ _id: 'oeng', path: '/oeng/', suspendedAt: null }));
    // closure exists but the parent self-row (oeng,oeng,0) is absent
    (data.org_closure as unknown as ClosureRow[]).push({ ancestorId: 'oroot', descendantId: 'oeng', depth: 1 });
    data.memberships.push({ userId: 'u', orgId: 'oroot', role: 'org-admin' });
    await expect(new OrgService(mongo).createOrg({ name: 'x', parentId: 'oeng' }, 'u')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('REFUSES creating an org once the per-user cap is reached (403, abuse bound — codex)', async () => {
    const prev = process.env.MAX_ORGS_PER_USER;
    process.env.MAX_ORGS_PER_USER = '2';
    try {
      const { mongo, data } = fakeMongo();
      data.memberships.push({ userId: 'u', orgId: 'o1', role: 'org-admin' }, { userId: 'u', orgId: 'o2', role: 'operator' });
      const before = data.orgs.length;
      await expect(new OrgService(mongo).createOrg({ name: 'third' }, 'u')).rejects.toBeInstanceOf(ForbiddenException);
      expect(data.orgs.length).toBe(before);
    } finally {
      process.env.MAX_ORGS_PER_USER = prev;
    }
  });

  it('REFUSES a sub-org under a missing parent (404) — nothing written', async () => {
    const { mongo, data, setFindOne } = fakeMongo();
    setFindOne('orgs', () => null);
    await expect(new OrgService(mongo).createOrg({ name: 'x', parentId: 'ghost' }, 'u')).rejects.toBeInstanceOf(NotFoundException);
    expect(data.orgs).toHaveLength(0);
  });

  it('REFUSES a sub-org under a SUSPENDED parent (400)', async () => {
    const { mongo, setFindOne } = fakeMongo();
    setFindOne('orgs', () => ({ _id: 'oeng', path: '/oeng/', suspendedAt: new Date() }));
    await expect(new OrgService(mongo).createOrg({ name: 'x', parentId: 'oeng' }, 'u')).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('OrgService.subtreeIds / membershipFor', () => {
  it('subtreeIds returns every descendant (ancestor-or-self) of the active org', async () => {
    const { mongo, data } = fakeMongo();
    (data.org_closure as unknown as ClosureRow[]).push(
      { ancestorId: 'oeng', descendantId: 'oeng', depth: 0 },
      { ancestorId: 'oeng', descendantId: 'oplat', depth: 1 },
      { ancestorId: 'oroot', descendantId: 'oeng', depth: 1 }, // root→eng (NOT in eng's subtree)
    );
    expect((await new OrgService(mongo).subtreeIds('oeng')).sort()).toEqual(['oeng', 'oplat']);
  });

  it('subtreeIds EXCLUDES suspended descendants (codex MAJOR — parent never reads a suspended sub-org)', async () => {
    const { mongo, data } = fakeMongo();
    (data.org_closure as unknown as ClosureRow[]).push(
      { ancestorId: 'oeng', descendantId: 'oeng', depth: 0 },
      { ancestorId: 'oeng', descendantId: 'oplat', depth: 1 },
    );
    data.orgs.push({ _id: 'oplat', suspendedAt: new Date() }); // platform suspended
    expect(await new OrgService(mongo).subtreeIds('oeng')).toEqual(['oeng']); // oplat excluded
  });

  it('membershipFor returns the matching membership or null', async () => {
    const { mongo, setFindOne } = fakeMongo();
    setFindOne('memberships', (q) => (q.userId === 'u1' && q.orgId === 'o1' ? { _id: 'm', userId: 'u1', orgId: 'o1', role: 'operator' } : null));
    expect(await new OrgService(mongo).membershipFor('u1', 'o1')).toMatchObject({ role: 'operator' });
    expect(await new OrgService(mongo).membershipFor('u1', 'oX')).toBeNull();
  });
});

describe('OrgService.resolveContext (per-request active-org binding, §7)', () => {
  function setup(over: { membership?: unknown; org?: unknown } = {}) {
    const { mongo, data, setFindOne } = fakeMongo();
    setFindOne('memberships', () => ('membership' in over ? over.membership : { _id: 'm', userId: 'u1', orgId: 'oeng', role: 'operator' }));
    setFindOne('orgs', () => ('org' in over ? over.org : { _id: 'oeng', suspendedAt: null }));
    (data.org_closure as unknown as ClosureRow[]).push(
      { ancestorId: 'oeng', descendantId: 'oeng', depth: 0 },
      { ancestorId: 'oeng', descendantId: 'oplat', depth: 1 },
    );
    return new OrgService(mongo);
  }

  it('resolves { userId, orgId, role (active membership only), subtreeIds }', async () => {
    const ctx = await setup().resolveContext('u1', 'oeng');
    expect(ctx).toMatchObject({ userId: 'u1', orgId: 'oeng', role: 'operator' });
    expect(ctx.subtreeIds.sort()).toEqual(['oeng', 'oplat']);
  });

  it('a NON-member of the active org → 403 (fail closed, no cross-org access)', async () => {
    await expect(setup({ membership: null }).resolveContext('u1', 'oeng')).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('a SUSPENDED org → 403 for members (only platform-operator touches a suspended org)', async () => {
    await expect(setup({ org: { _id: 'oeng', suspendedAt: new Date() } }).resolveContext('u1', 'oeng')).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('a missing active org → 404', async () => {
    await expect(setup({ org: null }).resolveContext('u1', 'oeng')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('no active org selected → 403 (fail closed)', async () => {
    await expect(setup().resolveContext('u1', null)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('the role comes from the ACTIVE membership, not a union across orgs', async () => {
    // active membership in oeng is auditor → ctx.role is auditor regardless of admin elsewhere
    const ctx = await setup({ membership: { _id: 'm', userId: 'u1', orgId: 'oeng', role: 'auditor' } }).resolveContext('u1', 'oeng');
    expect(ctx.role).toBe('auditor');
  });
});

describe('OrgService active-org selection (login default + switch, codex BLOCKER-1)', () => {
  it('defaultOrgIdFor returns the user\'s first membership org, or null if none', async () => {
    const { mongo, data } = fakeMongo();
    data.memberships.push({ _id: 'm', userId: 'u1', orgId: 'oeng', role: 'operator' });
    expect(await new OrgService(mongo).defaultOrgIdFor('u1')).toBe('oeng');
    expect(await new OrgService(mongo).defaultOrgIdFor('nobody')).toBeNull();
  });

  it('assertCanActivate allows a member of a live org; rejects a non-member (403) and a suspended org (403)', async () => {
    const { mongo, data, setFindOne } = fakeMongo();
    data.memberships.push({ _id: 'm', userId: 'u1', orgId: 'oeng', role: 'operator' });
    setFindOne('orgs', () => ({ _id: 'oeng', suspendedAt: null }));
    await expect(new OrgService(mongo).assertCanActivate('u1', 'oeng')).resolves.toBeUndefined();
    await expect(new OrgService(mongo).assertCanActivate('stranger', 'oeng')).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('assertCanActivate rejects switching INTO a suspended org', async () => {
    const { mongo, data, setFindOne } = fakeMongo();
    data.memberships.push({ _id: 'm', userId: 'u1', orgId: 'oeng', role: 'operator' });
    setFindOne('orgs', () => ({ _id: 'oeng', suspendedAt: new Date() }));
    await expect(new OrgService(mongo).assertCanActivate('u1', 'oeng')).rejects.toBeInstanceOf(ForbiddenException);
  });
});
