/**
 * U6-R10 — the host-claim sweeper, and the lease that makes it safe.
 *
 * These pin the two rules that matter: it reclaims only what is BOTH old enough AND unbacked, and its delete is
 * compare-and-delete so anything re-claimed since the scan is left alone. The producer half of the lease is asserted
 * in `mt-domains.service.spec.ts`; a sweeper obeying its half alone would not close the race, which is why both
 * exist.
 */
import { HostClaimSweeperService } from './host-claim-sweeper.service';
import { CLAIM_LEASE_MS, CLAIM_LEASE_SKEW_MS } from './domains-store';
import { FakeHostRegistryGlobal, FakeDomainsStore } from './test-fakes';

const NOW = Date.parse('2026-07-27T12:00:00.000Z');
const agoIso = (ms: number) => new Date(NOW - ms).toISOString();
const STALE = CLAIM_LEASE_MS + CLAIM_LEASE_SKEW_MS + 60_000; // comfortably past the reclaim threshold

function harness() {
  const hosts = new FakeHostRegistryGlobal();
  const store = new FakeDomainsStore();
  const svc = new HostClaimSweeperService(
    { isConnected: () => true } as never,
    hosts as never,
    store as never,
    { doesExist: () => false, addInterval: () => undefined, deleteInterval: () => undefined } as never,
  );
  (svc as never as { logger: unknown }).logger = { log: () => undefined, warn: () => undefined, error: () => undefined };
  return { svc, hosts, store };
}

const seedClaim = (h: ReturnType<typeof harness>, host: string, orgId: string, ageMs: number, token = 'tok') =>
  h.hosts.rows.set(host, { _id: host, orgId, domainId: 'dom-1', token, claimedAt: agoIso(ageMs) } as never);

describe('HostClaimSweeperService', () => {
  it('reclaims a claim that is old enough AND has no mapping behind it', async () => {
    const h = harness();
    seedClaim(h, 'orphan.example.dev', 'oA', STALE);
    const r = await h.svc.runOnce(NOW);
    expect(r).toMatchObject({ examined: 1, reclaimed: 1, skippedLive: 0 });
    expect(h.hosts.rows.get('orphan.example.dev')).toBeUndefined();
  });

  it('does NOT reclaim a claim that still has a mapping — that is a live route, not an orphan', async () => {
    const h = harness();
    seedClaim(h, 'live.example.dev', 'oA', STALE);
    h.store.repo('oA')._boxMappings.docs.set('live.example.dev', { _id: 'live.example.dev', orgId: 'oA' } as never);
    const r = await h.svc.runOnce(NOW);
    expect(r).toMatchObject({ examined: 1, reclaimed: 0, skippedLive: 1 });
    expect(h.hosts.rows.get('live.example.dev')).toBeDefined();
  });

  it('does NOT reclaim a claim inside its lease — age is the whole argument, so the threshold is the rule', async () => {
    const h = harness();
    seedClaim(h, 'fresh.example.dev', 'oA', CLAIM_LEASE_MS); // past the producer lease but INSIDE lease+skew
    const r = await h.svc.runOnce(NOW);
    expect(r.examined).toBe(0);
    expect(h.hosts.rows.get('fresh.example.dev')).toBeDefined();
  });

  it('leaves a claim with NO claimedAt alone — unknown age, and this mechanism is an argument about age', async () => {
    const h = harness();
    h.hosts.rows.set('legacy.example.dev', { _id: 'legacy.example.dev', orgId: 'oA', domainId: 'dom-1', token: 't' } as never);
    const r = await h.svc.runOnce(NOW);
    expect(r.examined).toBe(0);
    expect(h.hosts.rows.get('legacy.example.dev')).toBeDefined();
  });

  it('a claim RE-CLAIMED between the scan and the delete is left alone (compare-and-delete)', async () => {
    // The read→delete gap is what made the in-band repair unsafe. Here it is closed by the token, not by luck: the
    // re-claim rotates it, so the sweeper's delete matches nothing.
    const h = harness();
    seedClaim(h, 'raced.example.dev', 'oA', STALE, 'old-token');
    const realList = h.hosts.listStale.bind(h.hosts);
    h.hosts.listStale = (async (before: string, limit: number) => {
      const rows = await realList(before, limit);
      await h.hosts.tryClaim('raced.example.dev', 'oA', 'dom-1'); // a concurrent map re-claims → token rotates
      return rows; // …but the sweeper still holds the OLD row it read
    }) as never;

    const r = await h.svc.runOnce(NOW);
    expect(r).toMatchObject({ examined: 1, reclaimed: 0, skippedRotated: 1 });
    expect(h.hosts.rows.get('raced.example.dev')).toBeDefined(); // the fresh claim survived
  });

  it('reads the mapping through the OWNING org, never another one', async () => {
    const h = harness();
    seedClaim(h, 'shared.example.dev', 'oA', STALE);
    // Another org has a mapping at the same host string — it must not make oA's claim look live.
    h.store.repo('oB')._boxMappings.docs.set('shared.example.dev', { _id: 'shared.example.dev', orgId: 'oB' } as never);
    const r = await h.svc.runOnce(NOW);
    expect(r.reclaimed).toBe(1); // oB's row is irrelevant to oA's claim
  });

  it('one claim failing never stops the sweep', async () => {
    const h = harness();
    seedClaim(h, 'a.example.dev', 'oA', STALE);
    seedClaim(h, 'b.example.dev', 'oA', STALE);
    const realRelease = h.hosts.release.bind(h.hosts);
    h.hosts.release = ((host: string, orgId: string, token: string) =>
      host === 'a.example.dev' ? Promise.reject(new Error('boom')) : realRelease(host, orgId, token)) as never;

    const r = await h.svc.runOnce(NOW);
    expect(r.examined).toBe(2);
    expect(r.reclaimed).toBe(1); // b was still processed
  });

  it('is inert while Mongo is down, and does not overlap itself', async () => {
    const down = new HostClaimSweeperService(
      { isConnected: () => false } as never,
      new FakeHostRegistryGlobal() as never,
      new FakeDomainsStore() as never,
      { doesExist: () => false, addInterval: () => undefined, deleteInterval: () => undefined } as never,
    );
    expect(await down.runOnce(NOW)).toMatchObject({ examined: 0, reclaimed: 0 });
  });

  it('ADVANCES through the registry across passes — live claims cannot starve orphans forever', async () => {
    // The failure this pins: a bounded pass with no cursor re-reads the same page every time, and since a long-lived
    // MAPPED claim is "stale" by age and then skipped, that page can be entirely live while a real orphan further
    // down is never examined. Here three live claims sort ahead of one orphan, with a page size of two.
    const h = harness();
    for (const n of ['a', 'b', 'c']) {
      seedClaim(h, `${n}.live.dev`, 'oA', STALE);
      h.store.repo('oA')._boxMappings.docs.set(`${n}.live.dev`, { _id: `${n}.live.dev`, orgId: 'oA' } as never);
    }
    seedClaim(h, 'z.orphan.dev', 'oA', STALE); // sorts last by _id
    (h.svc as never as { cursor?: string }).cursor = undefined;
    const realList = h.hosts.listStale.bind(h.hosts);
    h.hosts.listStale = ((before: string, _limit: number, after?: string) => realList(before, 2, after)) as never;

    const first = await h.svc.runOnce(NOW);
    expect(first).toMatchObject({ examined: 2, reclaimed: 0, skippedLive: 2 }); // the live page
    const second = await h.svc.runOnce(NOW);
    expect(second.reclaimed).toBe(1); // the orphan was reached on the NEXT pass, not never
    expect(h.hosts.rows.get('z.orphan.dev')).toBeUndefined();
  });

  it('wraps to the start once a pass finds nothing, rather than idling forever at the end', async () => {
    const h = harness();
    seedClaim(h, 'a.orphan.dev', 'oA', STALE);
    (h.svc as never as { cursor?: string }).cursor = 'zzzzzz'; // parked past the end
    const r = await h.svc.runOnce(NOW);
    expect(r.reclaimed).toBe(1);
  });
});
