import { OrgStore } from './org-store';

/**
 * The ambiguity scan of design §13.9 / AC8: which organizations' mirrors are read, in what pages, under what limits, and
 * what the answer discloses. The filters are asserted as DATA (the two keys, case-insensitive); that they match real
 * documents is exercised against Mongo in `test/ownership-operations.e2e-spec.ts`.
 */
const ID = '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/Box';

function harness(holders: Record<string, boolean | Error>, orgs: string[]) {
  const reads: Array<{ org: string; filter: Record<string, unknown> }> = [];
  const db = {
    collection: (name: string) => ({
      countDocuments: async (filter: Record<string, unknown>) => {
        const org = name.replace(/^o_/, '').replace(/_vms$/, '');
        reads.push({ org, filter });
        const v = holders[org];
        if (v instanceof Error) throw v;
        return v ? 1 : 0;
      },
    }),
  };
  const store = new OrgStore({ tenantDbForOrgStore: () => db } as never);
  const pages: Array<[string | undefined, number]> = [];
  const pager = async (after: string | undefined, limit: number) => { pages.push([after, limit]); const i = after === undefined ? 0 : orgs.indexOf(after) + 1; return orgs.slice(i, i + limit); };
  return { store, reads, pager, pages };
}
const orgsN = (n: number) => Array.from({ length: n }, (_, i) => `org${String(i).padStart(4, '0')}`);

describe('OrgStore.scanMirrorsFor (§13.9)', () => {
  it('none: every other organization is read, 50 per page, and the caller\'s own mirror is skipped', async () => {
    const orgs = orgsN(120);
    const h = harness({}, orgs);
    const r = await h.store.scanMirrorsFor(ID, 'inst-1', orgs[3], h.pager);
    expect(r).toMatchObject({ result: 'none', instanceIdKnown: true, orgsScanned: 120 });
    expect(h.reads.map((x) => x.org)).not.toContain(orgs[3]);
    expect(h.reads).toHaveLength(119);
    expect(h.pages.map(([, l]) => l)).toEqual([50, 50, 50]); // the last page is short (20): it ends the scan
  });
  it('found: another organization\'s row for the resource id (any casing) or the instance id → found, and the scan stops at the first', async () => {
    const orgs = orgsN(10);
    const h = harness({ [orgs[4]]: true }, orgs);
    const r = await h.store.scanMirrorsFor(ID, 'INST-1', orgs[0], h.pager);
    expect(r.result).toBe('found');
    expect(h.reads.at(-1)!.org).toBe(orgs[4]);
    const f = JSON.stringify(h.reads[0].filter);
    expect(f).toContain('"$options":"i"'); // case-insensitive on BOTH keys
    expect(f).toContain('"azureId"');
    expect(f).toContain('"vmId"');
    expect(f).not.toContain('Box}'); // regex metacharacters are escaped, never interpolated raw
  });
  it('a hostile id is matched literally: regex metacharacters cannot widen the match', async () => {
    const h = harness({}, orgsN(1));
    await h.store.scanMirrorsFor('/subscriptions/s/(.*)+/x', null, 'me', h.pager);
    expect(JSON.stringify(h.reads[0].filter)).toContain('\\\\(\\\\.\\\\*\\\\)\\\\+');
  });
  it('unknown instance id (the row or the live VM lacks one): matches on the resource id ONLY and says so', async () => {
    const h = harness({}, orgsN(2));
    for (const id of [undefined, null, '']) {
      const r = await h.store.scanMirrorsFor(ID, id as never, 'me', h.pager);
      expect(r.instanceIdKnown).toBe(false);
    }
    expect(JSON.stringify(h.reads[0].filter)).not.toContain('vmId');
  });
  it('a failed page (the pager throws) → unknown, with the reason for the LOG — fail closed', async () => {
    const h = harness({}, orgsN(3));
    const r = await h.store.scanMirrorsFor(ID, 'i', 'me', async () => { throw new Error('registry down'); });
    expect(r).toMatchObject({ result: 'unknown', failure: 'registry down' });
  });
  it('a failed read of one organization\'s mirror → unknown — fail closed, never "none"', async () => {
    const orgs = orgsN(3);
    const h = harness({ [orgs[1]]: new Error('collection unavailable') }, orgs);
    expect(await h.store.scanMirrorsFor(ID, 'i', 'me', h.pager)).toMatchObject({ result: 'unknown', failure: 'collection unavailable' });
  });
  it('the 10 s deadline: past it → unknown, with the clock injected (no sleeping)', async () => {
    const orgs = orgsN(5);
    let t = 0;
    const h = harness({}, orgs);
    const pager = async (a: string | undefined, l: number) => { t += 6_000; return h.pager(a, l); };
    const r = await h.store.scanMirrorsFor(ID, 'i', 'me', pager, { pageSize: 2, now: () => t });
    expect(r.result).toBe('unknown');
  });
  it('a final empty page arriving at the deadline cannot authorize adoption', async () => {
    const h = harness({}, []);
    let t = 0;
    const r = await h.store.scanMirrorsFor(ID, 'i', 'me', async () => { t = 10_000; return []; }, { now: () => t });
    expect(r.result).toBe('unknown');
  });
  it.each([0, 1])('a final mirror answer arriving after the deadline is unknown (hit=%s)', async (hit) => {
    let t = 0;
    const db = { collection: () => ({ countDocuments: async () => { t = 10_001; return hit; } }) };
    const store = new OrgStore({ tenantDbForOrgStore: () => db } as never);
    const r = await store.scanMirrorsFor(ID, 'i', 'me', async () => ['other'], { now: () => t });
    expect(r.result).toBe('unknown');
  });
  it('passes a shrinking positive server query budget to each awaited read', async () => {
    let t = 0;
    const budgets: number[] = [];
    const db = { collection: () => ({ countDocuments: async (_f: unknown, opts: { maxTimeMS: number }) => {
      budgets.push(opts.maxTimeMS); t += 2_000; return 0;
    } }) };
    const store = new OrgStore({ tenantDbForOrgStore: () => db } as never);
    const pageBudgets: number[] = [];
    const r = await store.scanMirrorsFor(ID, 'i', 'me', async (_a, _l, budget) => {
      pageBudgets.push(budget); t += 1_000; return ['one', 'two'];
    }, { now: () => t });
    expect(r.result).toBe('none');
    expect(pageBudgets).toEqual([10_000]);
    expect(budgets).toEqual([9_000, 7_000]);
  });
  it('above 2 000 organizations → unknown (fail closed), and the caller never learns more', async () => {
    const orgs = orgsN(2_100);
    const h = harness({}, orgs);
    const r = await h.store.scanMirrorsFor(ID, 'i', 'me', h.pager);
    expect(r.result).toBe('unknown');
    expect(r.orgsScanned).toBe(2_001);
  });
  it('the answer carries no organization id, name or account — only the bit, the instance-id flag and a count', async () => {
    const orgs = orgsN(2);
    const h = harness({ [orgs[1]]: true }, orgs);
    const r = await h.store.scanMirrorsFor(ID, 'i', 'me', h.pager);
    expect(Object.keys(r).sort()).toEqual(['instanceIdKnown', 'orgsScanned', 'result']);
    expect(JSON.stringify(r)).not.toContain('org0');
  });
});
