import { ForbiddenException } from '@nestjs/common';
import { DefaultWakeStore, WakeOrgRepo, wakeCollectionName } from './wake-store';

function fakeDb() {
  const asked: string[] = [];
  const db = { collection: (name: string) => { asked.push(name); return { name } as never; } };
  return { provider: { tenantDbForOrgStore: () => db } as never, asked };
}

describe('wakeCollectionName (no namespace injection — same guard as org-store)', () => {
  it('builds o_<orgId>_<coll> for a valid id', () => {
    expect(wakeCollectionName('oabc123', 'wake_intents')).toBe('o_oabc123_wake_intents');
    expect(wakeCollectionName('oabc123', 'host_registry')).toBe('o_oabc123_host_registry');
  });
  it('REFUSES an unsafe org id (no path/namespace injection)', () => {
    for (const bad of ['', '../other', 'a b', 'a.b', 'a$b', 'a/b']) {
      expect(() => wakeCollectionName(bad, 'wake_intents')).toThrow(/unsafe org id/i);
    }
  });
  it('REFUSES an unknown collection (a JS/any caller can\'t open an arbitrary same-org collection)', () => {
    expect(() => wakeCollectionName('oabc', 'accounts' as never)).toThrow(/unknown wake collection/i);
  });
});

describe('DefaultWakeStore — the wake choke point', () => {
  it('for(orgId) binds to EXACTLY that org\'s wake collections', () => {
    const { provider, asked } = fakeDb();
    const repo = new DefaultWakeStore(provider).for('oorg1');
    expect(repo).toBeInstanceOf(WakeOrgRepo);
    repo.collection('wake_intents');
    repo.collection('host_registry');
    expect(asked).toEqual(['o_oorg1_wake_intents', 'o_oorg1_host_registry']); // ONLY this org's namespaces
  });

  it('for(null/undefined/empty) FAILS CLOSED — no wake data access without an active org', () => {
    const { provider } = fakeDb();
    const store = new DefaultWakeStore(provider);
    expect(() => store.for(null)).toThrow(ForbiddenException);
    expect(() => store.for(undefined)).toThrow(ForbiddenException);
    expect(() => store.for('')).toThrow(ForbiddenException);
  });

  it('stamp() tags the owning org (defense-in-depth integrity marker)', () => {
    const { provider } = fakeDb();
    expect(new DefaultWakeStore(provider).for('oorg1').stamp({ x: 1 })).toEqual({ x: 1, orgId: 'oorg1' });
  });

  it('ensureProvisioned creates the §4.1 unique partial dedupe index + the lookup indexes (idempotent, memoized)', async () => {
    const created: Array<{ keys: unknown; opts?: unknown }> = [];
    const db = { collection: () => ({ createIndex: (keys: unknown, opts?: unknown) => { created.push({ keys, opts }); return Promise.resolve('ix'); } }) };
    const store = new DefaultWakeStore({ tenantDbForOrgStore: () => db } as never);
    await store.ensureProvisioned('oorg1');
    await store.ensureProvisioned('oorg1'); // memoized → no second round of createIndex
    const unique = created.find((c) => (c.opts as { unique?: boolean })?.unique);
    expect(unique).toBeTruthy();
    expect((unique!.opts as { partialFilterExpression: { state: { $in: string[] } } }).partialFilterExpression.state.$in)
      .toEqual(['requested', 'pending_override', 'override_written', 'starting', 'blocked']); // ACTIVE states only
    // memoized: the 7 indexes were created exactly once, not twice.
    expect(created.length).toBe(7);
  });
});
