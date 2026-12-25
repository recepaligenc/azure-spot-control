/**
 * U6 — the outbox row's LIFECYCLE, pinned.
 *
 * THE DEFECT THIS LOCKS OUT. `emit()` used to write the row `pending`, hand the event to the in-process bus, and
 * immediately mark it `dispatched`. Nothing consumes that bus in production, so the row asserted a delivery that
 * never happened. The cost is not cosmetic and it is not today's: when a real relay lands it will scan for
 * `pending`, and every row already stamped `dispatched` would be **skipped forever** — a silent, permanent loss of
 * exactly the events the outbox exists to guarantee. A comment cannot hold that line; these tests can.
 *
 * They also pin the backlog probe, because the honest consequence of the fix is that rows now accumulate. The
 * answer to an unbounded backlog is a relay (PLAN.md), never a reaper — deleting an unsent event converts a
 * storage problem into event loss (§1.1). What must exist NOW is the ability to SEE it (§3.7).
 */
import { MtDomainsService } from './mt-domains.service';
import {
  FakeDomainsStore, FakeDomainRegistry, FakeHostRegistryGlobal, FakeResolver, fakeAudit, fakeAccounts, fakeVms,
} from './test-fakes';
import { InProcessDomainEvents } from './domain-events';
import { trustedScopeForWorkerIteration } from '../trusted-org-scope';
import type { OrgContext } from '../org.service';
import { updatedInstallationGuard } from '../new-names/test-fakes';

const HMAC_KEY = 'a-server-side-hmac-key-at-least-32-bytes-long-xx';
const ctxA: OrgContext = { userId: 'uA', orgId: 'oA', role: 'org-admin', subtreeIds: ['oA'] };
const ctxB: OrgContext = { userId: 'uB', orgId: 'oB', role: 'org-admin', subtreeIds: ['oB'] };

function harness(now = 1_000) {
  const store = new FakeDomainsStore();
  const events = new InProcessDomainEvents();
  const svc = new MtDomainsService(
    store as never,
    new FakeDomainRegistry() as never,
    new FakeHostRegistryGlobal() as never,
    new FakeResolver() as never,
    events as never,
    fakeAudit() as never,
    fakeAccounts({ oA: ['acctA'], oB: ['acctB'] }) as never,
    fakeVms({ oA: [{ azureId: 'vm-1', accountId: 'acctA' }], oB: [{ azureId: 'vm-2', accountId: 'acctB' }] }) as never,
    { hmacKey: HMAC_KEY, ourCa: 'letsencrypt.org', activatorTarget: 'activator.example.net', now: () => now, newId: () => 'id' + Math.random().toString(36).slice(2, 10) },
    { getByHost: () => Promise.resolve(null) } as never, // HostRegistryRepo — only the list read uses it
    undefined, updatedInstallationGuard(),
  );
  return { svc, store, events };
}

/** Drive one real emit through the service's own path (register → challenge → verify emits `domain.verified.v1`). */
async function emitOne(h: ReturnType<typeof harness>, ctx: OrgContext, account: string, domain: string) {
  const d = await h.svc.register(ctx, { domain, accountId: account });
  const ch = await h.svc.issueChallenge(ctx, d.id);
  (h.svc as never as { resolver: FakeResolver }).resolver.txtByName[ch.recordName] = { txt: [ch.recordValue], ok: true };
  await h.svc.verify(ctx, d.id, 'corr-1');
  return d;
}

const outboxOf = (h: ReturnType<typeof harness>, orgId: string) => h.store.for(orgId).outbox().find({}).toArray();

describe('U6 — an in-process emit NEVER marks the outbox row dispatched', () => {
  it('writes the row `pending` and leaves it pending — nothing has accepted the event', async () => {
    const h = harness();
    await emitOne(h, ctxA, 'acctA', 'acme.dev');
    const rows = await outboxOf(h, 'oA');
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) expect(r.state).toBe('pending');
    // and it really was emitted — this is not passing because nothing happened
    expect(h.events.peek().length).toBe(rows.length);
  });

  it('`dispatched` appears NOWHERE in the collection after normal operation (the relay is the only writer)', async () => {
    const h = harness();
    await emitOne(h, ctxA, 'acctA', 'acme.dev');
    const rows = await outboxOf(h, 'oA');
    expect(rows.filter((r) => r.state === 'dispatched')).toEqual([]);
  });

  it('a re-emitted eventId writes ONE row and reaches the bus ONCE — the insert is the dedupe point', async () => {
    const h = harness();
    await emitOne(h, ctxA, 'acctA', 'acme.dev');
    const [row] = await outboxOf(h, 'oA');
    const rowsBefore = (await outboxOf(h, 'oA')).length;
    const busBefore = h.events.peek().length;

    // Replay the SAME event through the service's own emit path (at-least-once is the contract the eventId exists
    // for). The duplicate-key short-circuit must return BEFORE the bus, or a retry would double-apply downstream.
    const emit = (h.svc as never as { emit(ctx: OrgContext, e: unknown): Promise<void> }).emit.bind(h.svc);
    await emit(ctxA, row.payload);

    expect((await outboxOf(h, 'oA')).length).toBe(rowsBefore);
    expect(h.events.peek().length).toBe(busBefore);
  });
});

describe('U6 — the backlog probe makes the (now permanent) pending growth visible', () => {
  it('reports zero and a NULL age on an empty outbox — "no backlog" must not read as "age 0"', async () => {
    const h = harness();
    const b = await h.svc.outboxBacklog(trustedScopeForWorkerIteration('oA'));
    expect(b).toEqual({ pending: 0, oldestPendingAgeMs: null });
  });

  it('counts the pending rows and ages the OLDEST one', async () => {
    const h = harness();
    await emitOne(h, ctxA, 'acctA', 'acme.dev');
    const b = await h.svc.outboxBacklog(trustedScopeForWorkerIteration('oA'));
    expect(b.pending).toBeGreaterThan(0);
    expect(b.oldestPendingAgeMs).not.toBeNull();
    expect(b.oldestPendingAgeMs!).toBeGreaterThanOrEqual(0);
  });

  it('ages the OLDEST, not the newest — an inverted sort would report a near-zero age on a stale backlog', async () => {
    const h = harness();
    const repo = h.store.for('oA').outbox();
    await repo.insertOne({ _id: 'new', orgId: 'oA', type: 'domain.verified.v1', payload: {} as never, state: 'pending', createdAt: '2026-07-27T00:00:00.000Z' });
    await repo.insertOne({ _id: 'old', orgId: 'oA', type: 'domain.verified.v1', payload: {} as never, state: 'pending', createdAt: '2020-01-01T00:00:00.000Z' });
    const b = await h.svc.outboxBacklog(trustedScopeForWorkerIteration('oA'));
    expect(b.pending).toBe(2);
    // the 2020 row, not the 2026 one — anything under a year proves it read the wrong end
    expect(b.oldestPendingAgeMs!).toBeGreaterThan(365 * 24 * 3_600_000);
  });

  it('ignores rows a relay HAS acknowledged — the backlog is what is still owed, not the history', async () => {
    const h = harness();
    const repo = h.store.for('oA').outbox();
    await repo.insertOne({ _id: 'done', orgId: 'oA', type: 'domain.verified.v1', payload: {} as never, state: 'dispatched', createdAt: '2020-01-01T00:00:00.000Z' });
    expect(await h.svc.outboxBacklog(trustedScopeForWorkerIteration('oA'))).toEqual({ pending: 0, oldestPendingAgeMs: null });
  });

  it('is PER-ORG — one org’s backlog never counts another’s rows', async () => {
    const h = harness();
    await emitOne(h, ctxA, 'acctA', 'acme.dev');
    await emitOne(h, ctxB, 'acctB', 'beta.dev');
    const a = await h.svc.outboxBacklog(trustedScopeForWorkerIteration('oA'));
    const b = await h.svc.outboxBacklog(trustedScopeForWorkerIteration('oB'));
    const all = [...(await outboxOf(h, 'oA')), ...(await outboxOf(h, 'oB'))];
    expect(a.pending + b.pending).toBe(all.length);
    expect(a.pending).toBeGreaterThan(0);
    expect(b.pending).toBeGreaterThan(0);
    for (const r of await outboxOf(h, 'oA')) expect(r.orgId).toBe('oA');
    for (const r of await outboxOf(h, 'oB')) expect(r.orgId).toBe('oB');
  });
});
