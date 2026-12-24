/**
 * The handoff store. The pure logic is tested separately; these cover what only the STORE can get wrong —
 * per-org isolation and single-use under a race.
 */
import { ExpressHandoffRepo } from './express-handoff.repo';

/** A minimal in-memory stand-in for the org-scoped collection, keyed by org so isolation is observable. */
function fakeStore() {
  const byOrg = new Map<string, Map<string, Record<string, unknown>>>();
  const coll = (orgId: string) => {
    if (!byOrg.has(orgId)) byOrg.set(orgId, new Map());
    const docs = byOrg.get(orgId)!;
    return {
      insertOne: async (d: Record<string, unknown>) => { docs.set(String(d._id), { ...d }); return {}; },
      findOne: async (f: { _id: string }) => docs.get(f._id) ?? null,
      updateOne: async (f: Record<string, unknown>, u: { $set: Record<string, unknown> }) => {
        const d = docs.get(String(f._id));
        // Honour the CONDITIONAL filter — a fake that ignores it would hide the very race this store exists to close.
        if (!d) return { matchedCount: 0 };
        for (const [k, v] of Object.entries(f)) if (k !== '_id' && d[k] !== v) return { matchedCount: 0 };
        docs.set(String(f._id), { ...d, ...u.$set });
        return { matchedCount: 1 };
      },
    };
  };
  return { byOrg, coll };
}

function repo() {
  const store = fakeStore();
  const r = new ExpressHandoffRepo(undefined as never);
  (r as never as { coll: unknown }).coll = (ctx: { orgId: string }) => store.coll(ctx.orgId);
  (r as never as { ensureProvisioned: unknown }).ensureProvisioned = async () => undefined;
  return { r, store };
}

const CTX_A = { orgId: 'oa', userId: 'u1', role: 'org-admin' } as never;
const CTX_B = { orgId: 'ob', userId: 'u2', role: 'org-admin' } as never;
const INPUT = { handoffId: 'h1', accountId: 'acc1', attemptId: 'a1' };

describe('ExpressHandoffRepo', () => {
  it('issues a usable link and never persists the raw token', async () => {
    const { r, store } = repo();
    const { rawToken } = await r.issue(CTX_A, INPUT);
    expect(await r.check(CTX_A, 'h1', rawToken, 'acc1')).toEqual({ ok: true });
    expect(JSON.stringify([...store.byOrg.get('oa')!.values()])).not.toContain(rawToken);
  });

  it('a link issued by one org is NOT FOUND in another — physical per-org isolation', async () => {
    // The collection NAME is the boundary, so org B's lookup cannot even reach org A's document.
    const { r } = repo();
    const { rawToken } = await r.issue(CTX_A, INPUT);
    expect(await r.check(CTX_B, 'h1', rawToken, 'acc1')).toEqual({ ok: false, reason: 'not-found' });
  });

  it('consume succeeds once, then reports already-consumed', async () => {
    const { r } = repo();
    const { rawToken } = await r.issue(CTX_A, INPUT);
    expect(await r.consume(CTX_A, 'h1', rawToken, 'acc1')).toEqual({ ok: true });
    expect(await r.consume(CTX_A, 'h1', rawToken, 'acc1')).toEqual({ ok: false, reason: 'already-consumed' });
  });

  it('CONCURRENT consumption lets exactly ONE win — two admins opening the same emailed link', async () => {
    // A read-then-write store would let both pass their check and both proceed. The conditional update is what
    // makes "single-use" true rather than likely.
    const { r } = repo();
    const { rawToken } = await r.issue(CTX_A, INPUT);
    const results = await Promise.all([
      r.consume(CTX_A, 'h1', rawToken, 'acc1'),
      r.consume(CTX_A, 'h1', rawToken, 'acc1'),
      r.consume(CTX_A, 'h1', rawToken, 'acc1'),
    ]);
    expect(results.filter((x) => x.ok)).toHaveLength(1);
    for (const r2 of results.filter((x) => !x.ok)) expect(r2).toEqual({ ok: false, reason: 'already-consumed' });
  });

  it('check() does NOT spend the link — the resume page must be viewable twice', async () => {
    const { r } = repo();
    const { rawToken } = await r.issue(CTX_A, INPUT);
    expect(await r.check(CTX_A, 'h1', rawToken, 'acc1')).toEqual({ ok: true });
    expect(await r.check(CTX_A, 'h1', rawToken, 'acc1')).toEqual({ ok: true });
    expect(await r.consume(CTX_A, 'h1', rawToken, 'acc1')).toEqual({ ok: true });
  });

  it('refuses a link presented against a DIFFERENT account in the same org', async () => {
    const { r } = repo();
    const { rawToken } = await r.issue(CTX_A, INPUT);
    expect(await r.consume(CTX_A, 'h1', rawToken, 'acc2')).toEqual({ ok: false, reason: 'wrong-target' });
  });

  it('refuses a wrong token without spending the link', async () => {
    const { r } = repo();
    await r.issue(CTX_A, INPUT);
    expect(await r.consume(CTX_A, 'h1', 'not-the-token', 'acc1')).toEqual({ ok: false, reason: 'token-mismatch' });
  });
});
