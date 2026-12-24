/**
 * D2 = SELF (2026-09-19): which accounts a pass checks, in what order, and that one failure does not stop the rest.
 * What a check REPORTS is `MtAccountsService.watchAccess` (mt-accounts.service.spec) and `access-watch.spec`.
 */
import { AccountAccessWatchService, ACCESS_WATCH_ACTOR, ACCESS_WATCH_EVERY_MS } from './account-access-watch.service';

const NOW = Date.parse('2026-09-19T12:00:00Z');
const acct = (id: string, watchedAgoMs?: number) => ({ _id: id, ...(watchedAgoMs === undefined ? {} : { accessWatch: { at: new Date(NOW - watchedAgoMs), state: {}, generation: null } }) });

function harness(accountsByOrg: Record<string, unknown[]>, activeOrgs = Object.keys(accountsByOrg)) {
  const watchAccess = jest.fn().mockResolvedValue({ changes: [], recorded: true });
  const svc = new AccountAccessWatchService(
    { isConnected: () => true } as never,
    { listActiveOrgIds: jest.fn().mockResolvedValue(activeOrgs) } as never,
    { list: jest.fn(async (ctx: { orgId: string }) => accountsByOrg[ctx.orgId] ?? []) } as never,
    { watchAccess } as never,
    { doesExist: () => false, addInterval: () => undefined, deleteInterval: () => undefined } as never,
  );
  (svc as never as { logger: unknown }).logger = { log: () => undefined, warn: () => undefined, error: () => undefined };
  return { svc, watchAccess };
}

describe('AccountAccessWatchService', () => {
  it('checks accounts never watched or watched longer ago than the period — and skips a recently watched one', async () => {
    const h = harness({ oA: [acct('never'), acct('old', ACCESS_WATCH_EVERY_MS + 1), acct('recent', 60_000)] });
    const r = await h.svc.runOnce(NOW);
    expect(r).toEqual({ due: 2, checked: 2, changed: 0, failed: 0 });
    expect(h.watchAccess.mock.calls.map((c) => c[1])).toEqual(['never', 'old']); // never-watched first
  });

  it('acts as the platform inside ONE org at a time — never as a person, never across orgs', async () => {
    const h = harness({ oA: [acct('a1')], oB: [acct('b1')] });
    await h.svc.runOnce(NOW);
    for (const [ctx, id] of h.watchAccess.mock.calls) {
      expect(ctx).toEqual({ userId: ACCESS_WATCH_ACTOR, orgId: id === 'a1' ? 'oA' : 'oB', role: 'org-admin', subtreeIds: [id === 'a1' ? 'oA' : 'oB'] });
    }
  });

  it('only ACTIVE orgs are watched — a suspended org\'s accounts are not touched', async () => {
    const h = harness({ oA: [acct('a1')], oSusp: [acct('s1')] }, ['oA']);
    await h.svc.runOnce(NOW);
    expect(h.watchAccess.mock.calls.map((c) => c[1])).toEqual(['a1']);
  });

  it('is bounded per pass, longest-unchecked first, so a big backlog spreads out', async () => {
    const many = Array.from({ length: 40 }, (_, i) => acct(`x${String(i).padStart(2, '0')}`, ACCESS_WATCH_EVERY_MS + i * 1000));
    const h = harness({ oA: many });
    const r = await h.svc.runOnce(NOW);
    expect(r.due).toBe(40);
    expect(r.checked).toBe(25);
    expect(h.watchAccess.mock.calls[0][1]).toBe('x39'); // watched longest ago
  });

  it('one account failing does not stop the pass; a change is counted', async () => {
    const h = harness({ oA: [acct('bad'), acct('good'), acct('changed')] });
    h.watchAccess
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce({ changes: [], recorded: true })
      .mockResolvedValueOnce({ changes: [{ dimension: 'write:power', from: 'ok', to: 'refused' }], recorded: true });
    expect(await h.svc.runOnce(NOW)).toEqual({ due: 3, checked: 2, changed: 1, failed: 1 });
  });

  it('a competing replica that misses the durable claim is not counted as checked', async () => {
    const h = harness({ oA: [acct('busy')] });
    h.watchAccess.mockResolvedValue({ changes: [], recorded: false });
    expect(await h.svc.runOnce(NOW)).toEqual({ due: 1, checked: 0, changed: 0, failed: 0 });
    expect(h.watchAccess).toHaveBeenCalledWith(expect.any(Object), 'busy', new Date(NOW), new Date(NOW - ACCESS_WATCH_EVERY_MS));
  });

  it('does nothing without a database', async () => {
    const h = harness({ oA: [acct('a1')] });
    (h.svc as never as { mongo: { isConnected: () => boolean } }).mongo = { isConnected: () => false };
    expect(await h.svc.runOnce(NOW)).toEqual({ due: 0, checked: 0, changed: 0, failed: 0 });
    expect(h.watchAccess).not.toHaveBeenCalled();
  });
});
