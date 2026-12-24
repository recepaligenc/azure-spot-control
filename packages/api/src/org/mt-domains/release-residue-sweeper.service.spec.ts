/**
 * U6-R7 residue — the release-residue sweeper. It decides only WHICH tombstones to finish; how a cascade is finished
 * is `MtDomainsService.completeRelease`, pinned in `mt-domains.service.spec.ts`. So these assert selection, paging and
 * isolation of failures, with the cascade itself stubbed.
 */
import { ReleaseResidueSweeperService, RELEASE_SWEEP_GRACE_MS } from './release-residue-sweeper.service';
import { FakeDomainsStore } from './test-fakes';

const NOW = Date.parse('2026-09-19T12:00:00.000Z');
const agoIso = (ms: number) => new Date(NOW - ms).toISOString();

function harness(orgIds: string[] = ['oA'], pageSize?: number) {
  const store = new FakeDomainsStore();
  const completeRelease = jest.fn().mockResolvedValue(true);
  const sorted = [...orgIds].sort();
  const listOrgIdsPage = jest.fn(async (after: string | undefined, limit: number) =>
    sorted.filter((id) => after === undefined || id > after).slice(0, pageSize ?? limit));
  const svc = new ReleaseResidueSweeperService(
    { isConnected: () => true } as never,
    { listOrgIdsPage } as never,
    store as never,
    { completeRelease } as never,
    { doesExist: () => false, addInterval: () => undefined, deleteInterval: () => undefined } as never,
  );
  (svc as never as { logger: unknown }).logger = { log: () => undefined, warn: () => undefined, error: () => undefined };
  return { svc, store, completeRelease, listOrgIdsPage };
}

const tomb = (id: string, over: Record<string, unknown> = {}) =>
  ({ _id: id, orgId: 'oA', domain: `${id}.dev`, ownership: 'released', ownershipEpoch: 2, releasedAt: agoIso(RELEASE_SWEEP_GRACE_MS + 60_000), ...over });

describe('ReleaseResidueSweeperService', () => {
  it('finishes a tombstone whose cascade never completed, and leaves completed tombstones and live domains alone', async () => {
    const h = harness();
    const doms = h.store.repo('oA')._domains;
    doms.docs.set('d1', tomb('d1') as never);
    doms.docs.set('d2', tomb('d2', { releaseCleanedAt: agoIso(1000) }) as never);
    doms.docs.set('d3', { ...tomb('d3'), ownership: 'verified' } as never);
    const r = await h.svc.runOnce(NOW);
    expect(r).toEqual({ orgsExamined: 1, pending: 1, completed: 1, stillIncomplete: 0 });
    expect(h.completeRelease).toHaveBeenCalledTimes(1);
    expect(h.completeRelease).toHaveBeenCalledWith('oA', expect.objectContaining({ _id: 'd1' }));
  });

  it('leaves a tombstone inside the grace to the request that released it; one written before releasedAt existed is eligible', async () => {
    const h = harness();
    const doms = h.store.repo('oA')._domains;
    doms.docs.set('fresh', tomb('fresh', { releasedAt: agoIso(RELEASE_SWEEP_GRACE_MS - 1000) }) as never);
    doms.docs.set('legacy', tomb('legacy', { releasedAt: undefined }) as never);
    await h.svc.runOnce(NOW);
    expect(h.completeRelease.mock.calls.map((c) => (c[1] as { _id: string })._id)).toEqual(['legacy']);
  });

  it('counts a cascade that still fails as incomplete, so it is tried again next pass', async () => {
    const h = harness();
    h.store.repo('oA')._domains.docs.set('d1', tomb('d1') as never);
    h.completeRelease.mockResolvedValueOnce(false);
    expect(await h.svc.runOnce(NOW)).toMatchObject({ pending: 1, completed: 0, stillIncomplete: 1 });
    expect(await h.svc.runOnce(NOW + 1)).toMatchObject({ pending: 1, completed: 1 }); // still unmarked → picked again
  });

  it('one organization failing does not stop the sweep of the next', async () => {
    const h = harness(['oA', 'oB']);
    h.store.repo('oA')._domains.docs.set('a1', tomb('a1') as never);
    h.store.repo('oB')._domains.docs.set('b1', tomb('b1', { orgId: 'oB' }) as never);
    h.completeRelease.mockRejectedValueOnce(new Error('boom'));
    const r = await h.svc.runOnce(NOW);
    expect(r.orgsExamined).toBe(2);
    expect(h.completeRelease).toHaveBeenLastCalledWith('oB', expect.objectContaining({ _id: 'b1' }));
    expect(r.completed).toBe(1);
  });

  it('pages through organizations with a cursor and wraps to the start, so every org is reached', async () => {
    const h = harness(['o1', 'o2', 'o3'], 2);
    h.store.repo('o3')._domains.docs.set('late', tomb('late', { orgId: 'o3' }) as never);
    expect((await h.svc.runOnce(NOW)).orgsExamined).toBe(2); // o1, o2
    expect(h.completeRelease).not.toHaveBeenCalled();
    expect((await h.svc.runOnce(NOW)).orgsExamined).toBe(1); // o3 — the one a cursor-less pass would never reach
    expect(h.completeRelease).toHaveBeenCalledWith('o3', expect.objectContaining({ _id: 'late' }));
    expect((await h.svc.runOnce(NOW)).orgsExamined).toBe(2); // end reached → wrapped to o1, o2
  });

  it('does nothing without a database', async () => {
    const h = harness();
    (h.svc as never as { mongo: { isConnected: () => boolean } }).mongo = { isConnected: () => false };
    h.store.repo('oA')._domains.docs.set('d1', tomb('d1') as never);
    expect(await h.svc.runOnce(NOW)).toEqual({ orgsExamined: 0, pending: 0, completed: 0, stillIncomplete: 0 });
    expect(h.listOrgIdsPage).not.toHaveBeenCalled();
  });
});
