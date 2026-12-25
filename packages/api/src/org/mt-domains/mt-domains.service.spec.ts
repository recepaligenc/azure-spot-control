import { BadRequestException, ConflictException } from '@nestjs/common';
import { MtDomainsService } from './mt-domains.service';
import { DomainError } from './domain-errors';
import {
  FakeDomainsStore,
  FakeDomainRegistry,
  FakeHostRegistryGlobal,
  FakeResolver,
  fakeAudit,
  fakeAccounts,
  fakeVms,
} from './test-fakes';
import { InProcessDomainEvents } from './domain-events';
import { CLAIM_LEASE_MS } from './domains-store';
import { issueChallenge } from './challenge';
import type { OrgContext } from '../org.service';
import { updatedInstallationGuard } from '../new-names/test-fakes';

const HMAC_KEY = 'a-server-side-hmac-key-at-least-32-bytes-long-xx';
const ctxA: OrgContext = { userId: 'uA', orgId: 'oA', role: 'org-admin', subtreeIds: ['oA'] };
const ctxB: OrgContext = { userId: 'uB', orgId: 'oB', role: 'org-admin', subtreeIds: ['oB'] };

function harness(activatorTarget: string | null = 'activator.example.net') {
  const store = new FakeDomainsStore();
  const registry = new FakeDomainRegistry();
  const hosts = new FakeHostRegistryGlobal();
  const resolver = new FakeResolver();
  const events = new InProcessDomainEvents();
  const audit = fakeAudit();
  const accounts = fakeAccounts({ oA: ['acctA', 'acctA2'], oB: ['acctB'] });
  // seed each org's VM mirror so mapBox's box-resolution (design §4.2) finds the boxes the tests map, under the
  // matching account — a box absent / under a foreign account → cross_org (the new IDOR guard).
  const vms = fakeVms({
    oA: [{ azureId: 'vm-123', accountId: 'acctA' }, { azureId: 'vm-1', accountId: 'acctA' }, { azureId: 'vm', accountId: 'acctA' }],
    oB: [{ azureId: 'vmB', accountId: 'acctB' }, { azureId: 'vm-2', accountId: 'acctB' }],
  });
  // The M6 wake-binding projection (HostRegistryRepo.getByHost) — keyed by org + host, so a lookup stays in its org.
  const bindings = new Map<string, Record<string, unknown>>();
  const routes = { getByHost: jest.fn((ctx: OrgContext, host: string) => Promise.resolve(bindings.get(`${ctx.orgId}|${host}`) ?? null)) };
  let now = 1_000;
  const svc = new MtDomainsService(
    store as never,
    registry as never,
    hosts as never,
    resolver as never,
    events as never,
    audit as never,
    accounts as never,
    vms as never,
    { hmacKey: HMAC_KEY, ourCa: 'letsencrypt.org', activatorTarget, now: () => now, newId: () => 'id' + Math.random().toString(36).slice(2, 10) },
    routes as never,
    undefined, updatedInstallationGuard(),
  );
  return { svc, store, registry, hosts, resolver, events, audit, accounts, vms, bindings, setNow: (n: number) => (now = n) };
}

/** Register + publish the TXT + verify a domain for an org (the happy path used as a fixture). */
async function registerAndVerify(h: ReturnType<typeof harness>, ctx: OrgContext, account: string, domain = 'acme.dev') {
  const d = await h.svc.register(ctx, { domain, accountId: account });
  const ch = await h.svc.issueChallenge(ctx, d.id);
  h.resolver.txtByName[ch.recordName] = { txt: [ch.recordValue], ok: true };
  return h.svc.verify(ctx, d.id, 'corr-1');
}

describe('MtDomainsService.register — a PER-ORG claim, no global lock (design §4.1)', () => {
  it('creates a verifying domain with apexKind detected (apex → ALIAS), bound to an account in THIS org', async () => {
    const h = harness();
    const d = await h.svc.register(ctxA, { domain: 'ACME.dev.', accountId: 'acctA' });
    expect(d.domain).toBe('acme.dev'); // canonicalized
    expect(d.ownership).toBe('verifying');
    expect(d.apexKind).toBe('apex');
    expect(d.dns.recordType).toBe('ALIAS'); // apex cannot CNAME
    expect(h.audit.append).toHaveBeenCalledWith(ctxA, expect.objectContaining({ action: 'domain-registered' }));
  });

  it('rejects an account NOT in this org → 404 cross_org (no side effect, IDOR closed)', async () => {
    const h = harness();
    await expect(h.svc.register(ctxA, { domain: 'acme.dev', accountId: 'acctB' }))
      .rejects.toMatchObject({ category: 'cross_org' });
    expect(h.store.repo('oA')._domains.docs.size).toBe(0);
  });

  it('rejects a malformed / wildcard / injection domain → 400 bad_domain, NO doc, no prototype pollution', async () => {
    const h = harness();
    for (const bad of ['*.acme.dev', '__proto__.dev', 'co.uk', 'no-tld', 'a a.dev']) {
      await expect(h.svc.register(ctxA, { domain: bad, accountId: 'acctA' })).rejects.toBeInstanceOf(DomainError);
    }
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(h.store.repo('oA')._domains.docs.size).toBe(0);
  });

  it('is IDEMPOTENT — re-registering a live verifying claim returns the existing domain (no duplicate)', async () => {
    const h = harness();
    const a = await h.svc.register(ctxA, { domain: 'acme.dev', accountId: 'acctA' });
    const b = await h.svc.register(ctxA, { domain: 'acme.dev', accountId: 'acctA' });
    expect(b.id).toBe(a.id);
    expect(h.store.repo('oA')._domains.docs.size).toBe(1);
  });

  it('re-registering a RELEASED domain creates a new live one, and a repeat returns it even with the tombstone listed first (2026-09-19)', async () => {
    const h = harness();
    const first = await h.svc.register(ctxA, { domain: 'acme.dev', accountId: 'acctA' });
    await h.svc.release(ctxA, first.id); // the tombstone stays, first in insertion order
    const second = await h.svc.register(ctxA, { domain: 'acme.dev', accountId: 'acctA' });
    expect(second.id).not.toBe(first.id);
    const third = await h.svc.register(ctxA, { domain: 'acme.dev', accountId: 'acctA' });
    expect(third.id).toBe(second.id); // took the first match before, which was the tombstone → a second live insert
    expect(h.store.repo('oA')._domains.docs.size).toBe(2); // one tombstone + one live
  });

  it('registration makes sure the org\'s indexes are current BEFORE it writes (an existing org may still carry the old one)', async () => {
    const h = harness();
    const ensure = jest.spyOn(h.store, 'ensureIndexes');
    const insert = jest.spyOn(h.store.repo('oA')._domains, 'insertOne');
    await h.svc.register(ctxA, { domain: 'idx.dev', accountId: 'acctA' });
    expect(ensure).toHaveBeenCalledWith('oA');
    expect(ensure.mock.invocationCallOrder[0]).toBeLessThan(insert.mock.invocationCallOrder[0]);
  });

  it('a registration that loses the insert race returns the winner instead of failing (the live-domain index refused it)', async () => {
    const h = harness();
    const winner = await h.svc.register(ctxA, { domain: 'race.dev', accountId: 'acctA' });
    const coll = h.store.repo('oA')._domains;
    // The loser read "no live domain" before the winner inserted: replay that by answering its first lookup with null.
    const realFindOne = coll.findOne.bind(coll);
    let first = true;
    jest.spyOn(coll, 'findOne').mockImplementation((f) => (first ? ((first = false), Promise.resolve(null)) : realFindOne(f)));
    jest.spyOn(coll, 'insertOne').mockRejectedValueOnce(Object.assign(new Error('E11000 duplicate key'), { code: 11000 }));
    const loser = await h.svc.register(ctxA, { domain: 'race.dev', accountId: 'acctA' });
    expect(loser.id).toBe(winner.id);
  });

  it('a non-duplicate insert failure is not mistaken for a lost race, even when a live domain exists', async () => {
    // Same shape as the race above — a live document IS there to return — so only the error's kind separates them.
    const h = harness();
    await h.svc.register(ctxA, { domain: 'boom.dev', accountId: 'acctA' });
    const coll = h.store.repo('oA')._domains;
    const realFindOne = coll.findOne.bind(coll);
    let first = true;
    jest.spyOn(coll, 'findOne').mockImplementation((f) => (first ? ((first = false), Promise.resolve(null)) : realFindOne(f)));
    jest.spyOn(coll, 'insertOne').mockRejectedValueOnce(new Error('connection reset'));
    await expect(h.svc.register(ctxA, { domain: 'boom.dev', accountId: 'acctA' })).rejects.toThrow('connection reset');
  });

  it('takes NO global lock at register — two orgs may both claim the same name with no cross-org signal (anti-leak)', async () => {
    const h = harness();
    const a = await h.svc.register(ctxA, { domain: 'acme.dev', accountId: 'acctA' });
    const b = await h.svc.register(ctxB, { domain: 'acme.dev', accountId: 'acctB' }); // 201, identical to a fresh claim
    expect(a.ownership).toBe('verifying');
    expect(b.ownership).toBe('verifying');
    expect(h.registry.rows.size).toBe(0); // NO global row exists until a verify succeeds
  });
});

describe('MtDomainsService.issueChallenge — raw nonce ONCE, only the HMAC persists (codex-7)', () => {
  it('returns the recordValue once; the stored challenge doc holds ONLY the HMAC (no plaintext nonce)', async () => {
    const h = harness();
    const d = await h.svc.register(ctxA, { domain: 'acme.dev', accountId: 'acctA' });
    const ch = await h.svc.issueChallenge(ctxA, d.id);
    expect(ch.recordName).toBe('_idlezero-verify.acme.dev');
    const stored = [...h.store.repo('oA')._challenges.docs.values()];
    expect(stored.length).toBeGreaterThan(0);
    for (const doc of stored) {
      expect(JSON.stringify(doc)).not.toContain(ch.recordValue); // no plaintext nonce persisted
      expect(doc.recordValueHmac).toBeTruthy();
    }
  });

  it('a RE-ISSUE mints a fresh nonce and invalidates the prior value (no read of stored plaintext)', async () => {
    const h = harness();
    const d = await h.svc.register(ctxA, { domain: 'acme.dev', accountId: 'acctA' });
    const first = await h.svc.issueChallenge(ctxA, d.id);
    const second = await h.svc.issueChallenge(ctxA, d.id);
    expect(second.recordValue).not.toBe(first.recordValue);
  });

  it('a cross-org domain id → 404 cross_org, no challenge minted', async () => {
    const h = harness();
    const d = await h.svc.register(ctxA, { domain: 'acme.dev', accountId: 'acctA' });
    await expect(h.svc.issueChallenge(ctxB, d.id)).rejects.toMatchObject({ category: 'cross_org' });
  });
});

describe('MtDomainsService.verify — proven control claims the GLOBAL slot at verify (design §4.1)', () => {
  it('on a matching TXT → verified + the global domain_registry slot is won + domain.verified.v1 emitted', async () => {
    const h = harness();
    const d = await registerAndVerify(h, ctxA, 'acctA');
    expect(d.ownership).toBe('verified');
    expect(h.registry.rows.get('acme.dev')?.orgId).toBe('oA');
    const ev = h.events.peek().find((e) => e.type === 'domain.verified.v1');
    expect(ev).toBeTruthy();
    expect((ev as { ownershipEpoch: number }).ownershipEpoch).toBeGreaterThan(0);
    expect(h.audit.append).toHaveBeenCalledWith(ctxA, expect.objectContaining({ action: 'domain-verified' }));
  });

  it('stays verifying (no event, no global row) when the TXT is absent — propagation lag, retry (design §4.2)', async () => {
    const h = harness();
    const d = await h.svc.register(ctxA, { domain: 'acme.dev', accountId: 'acctA' });
    await h.svc.issueChallenge(ctxA, d.id);
    const r = await h.svc.verify(ctxA, d.id, 'c');
    expect(r.ownership).toBe('verifying');
    expect(h.registry.rows.size).toBe(0);
    expect(h.events.peek().length).toBe(0);
  });

  // ── Threat A1: domain-verification bypass / forge ──
  it('FAIL-CLOSED on an indeterminate resolver answer (ok:false) — a matching TXT in a SERVFAIL/poisoned response does NOT verify or win the slot', async () => {
    const h = harness();
    const d = await h.svc.register(ctxA, { domain: 'acme.dev', accountId: 'acctA' });
    const ch = await h.svc.issueChallenge(ctxA, d.id);
    // the CORRECT value is present, but the authoritative answer is indeterminate (SERVFAIL / DNSSEC-bogus)
    h.resolver.txtByName[ch.recordName] = { txt: [ch.recordValue], ok: false };
    const view = await h.svc.verify(ctxA, d.id, 'c');
    expect(view.ownership).toBe('verifying'); // never verified on an indeterminate answer
    expect(h.registry.rows.get('acme.dev')).toBeUndefined(); // the global slot is NOT won
    expect(h.events.peek().find((e) => e.type === 'domain.verified.v1')).toBeUndefined(); // no event
  });

  it('NEVER verifies with a WRONG / another-tenant TXT value — stays verifying, no global row, no event', async () => {
    const h = harness();
    const d = await h.svc.register(ctxA, { domain: 'acme.dev', accountId: 'acctA' });
    const ch = await h.svc.issueChallenge(ctxA, d.id);
    h.resolver.txtByName[ch.recordName] = { txt: ['idlezero-verify=ATTACKER-GUESS'], ok: true };
    const r = await h.svc.verify(ctxA, d.id, 'c');
    expect(r.ownership).toBe('verifying');
    expect(h.registry.rows.size).toBe(0);
    expect(h.events.peek().length).toBe(0);
  });

  it('NEVER verifies by replaying ANOTHER org\'s published TXT value (tenant-bound nonce — A1)', async () => {
    const h = harness();
    // org B registers + gets its own nonce, publishes it
    const dB = await h.svc.register(ctxB, { domain: 'acme.dev', accountId: 'acctB' });
    const chB = await h.svc.issueChallenge(ctxB, dB.id);
    // org A registers the same name, then publishes B's value at A's record name (a replay attempt)
    const dA = await h.svc.register(ctxA, { domain: 'acme.dev', accountId: 'acctA' });
    const chA = await h.svc.issueChallenge(ctxA, dA.id);
    h.resolver.txtByName[chA.recordName] = { txt: [chB.recordValue], ok: true }; // B's value at A's name
    const r = await h.svc.verify(ctxA, dA.id, 'c');
    expect(r.ownership).toBe('verifying'); // B's value can't verify A's claim
    expect(h.registry.rows.get('acme.dev')).toBeFalsy();
  });

  // ── Threat: cross-org claim / DOMAIN_TAKEN at verify (generic, no owner leak) ──
  it('a second org that proves control AFTER another won the slot → 409 domain_taken (generic, no owner name)', async () => {
    const h = harness();
    await registerAndVerify(h, ctxA, 'acctA'); // A wins the global slot
    const dB = await h.svc.register(ctxB, { domain: 'acme.dev', accountId: 'acctB' });
    const chB = await h.svc.issueChallenge(ctxB, dB.id);
    h.resolver.txtByName[chB.recordName] = { txt: [chB.recordValue], ok: true }; // B genuinely controls its TXT
    await expect(h.svc.verify(ctxB, dB.id, 'c')).rejects.toMatchObject({ category: 'domain_taken' });
    // generic — the error body must not name org A
    try { await h.svc.verify(ctxB, dB.id, 'c'); } catch (e) {
      expect(JSON.stringify((e as DomainError).getResponse())).not.toContain('oA');
    }
  });

  it('verify of a cross-org domain id → 404 cross_org', async () => {
    const h = harness();
    const d = await h.svc.register(ctxA, { domain: 'acme.dev', accountId: 'acctA' });
    await expect(h.svc.verify(ctxB, d.id, 'c')).rejects.toMatchObject({ category: 'cross_org' });
  });

  it('CAS: a verify that races a concurrent RELEASE does NOT resurrect the released domain (rolls back the global claim)', async () => {
    const h = harness();
    const d = await h.svc.register(ctxA, { domain: 'acme.dev', accountId: 'acctA' });
    const ch = await h.svc.issueChallenge(ctxA, d.id);
    h.resolver.txtByName[ch.recordName] = { txt: [ch.recordValue], ok: true };
    // simulate a concurrent release landing AFTER verify read the doc but BEFORE its CAS flip: the resolver side-effect
    // replaces the STORED doc with a tombstone (released + epoch bumped). We replace the map entry with a NEW object so
    // verify's already-captured `dom` reference keeps its original `verifying`/epoch (the real Mongo returns a copy, so
    // the captured snapshot is stale by design) — verify's CAS pins that stale (ownership,epoch) and must MISS, refuse,
    // and roll back the global claim rather than clobber the tombstone back to verified.
    const realResolve = h.resolver.resolveTxtAuthoritative.bind(h.resolver);
    h.resolver.resolveTxtAuthoritative = (name: string) => {
      const map = h.store.repo('oA')._domains.docs;
      const [key, cur] = [...map.entries()][0];
      map.set(key, { ...cur, ownership: 'released', ownershipEpoch: cur.ownershipEpoch + 1 }); // a racing release won
      return realResolve(name);
    };
    await expect(h.svc.verify(ctxA, d.id, 'c')).rejects.toMatchObject({ category: 'not_verified' });
    expect([...h.store.repo('oA')._domains.docs.values()][0].ownership).toBe('released'); // NOT resurrected
    expect(h.registry.rows.get('acme.dev')).toBeUndefined(); // the global slot claimed mid-verify was rolled back
  });

  it('CAS: release is single-tombstone — a second release of an already-released domain emits NO duplicate event', async () => {
    const h = harness();
    await registerAndVerify(h, ctxA, 'acctA');
    const d = (await h.svc.list(ctxA))[0];
    await h.svc.release(ctxA, d.id); // clean tombstone + the single domain.unverified.v1
    expect([...h.store.repo('oA')._domains.docs.values()][0].ownership).toBe('released');
    const before = h.events.peek().filter((e) => e.type === 'domain.unverified.v1').length;
    // the released doc is a terminal tombstone — a re-release is rejected at requireDomain (cross_org), never a second
    // tombstone event at a stale epoch (the CAS-guarded path; the verify↔release race test covers the interleave).
    await expect(h.svc.release(ctxA, d.id)).rejects.toMatchObject({ category: 'cross_org' });
    const after = h.events.peek().filter((e) => e.type === 'domain.unverified.v1').length;
    expect(after).toBe(before);
  });
});

describe('MtDomainsService.mapBox — host mapping, global uniqueness, SSRF guard (design §4.2 / §5)', () => {
  it('maps <sub>→boxAzureId, claims the global host slot, emits domain.box-mapped.v1 with mappingRevision', async () => {
    const h = harness();
    await registerAndVerify(h, ctxA, 'acctA');
    const d = (await h.svc.list(ctxA))[0];
    const m = await h.svc.mapBox(ctxA, d.id, { sub: 'box', boxAzureId: 'vm-123' });
    expect(m.host).toBe('box.acme.dev');
    expect(m.boxAzureId).toBe('vm-123');
    expect(m.mappingRevision).toBe(1);
    expect(h.hosts.rows.get('box.acme.dev')?.orgId).toBe('oA');
    const ev = h.events.peek().find((e) => e.type === 'domain.box-mapped.v1');
    expect(ev).toBeTruthy();
  });

  it('the list carries each mapped host with its routing state: pending until the wake binding is live, then active (UI-F-009)', async () => {
    const h = harness();
    await registerAndVerify(h, ctxA, 'acctA');
    const d = (await h.svc.list(ctxA))[0];
    expect(d.boxes).toEqual([]);
    await h.svc.mapBox(ctxA, d.id, { sub: 'box', boxAzureId: 'vm-123' });
    expect((await h.svc.list(ctxA))[0].boxes).toEqual([{ host: 'box.acme.dev', boxAzureId: 'vm-123', state: 'pending' }]);

    h.bindings.set('oA|box.acme.dev', {
      _id: 'box.acme.dev', orgId: 'oA', boxAzureId: 'vm-123', accountId: 'acctA', sourceDomainId: d.id, enabled: true,
      upstream: { scheme: 'https', addr: '10.0.0.4', port: 443 }, signatureKid: 'kid-1', registryVersion: 1,
    });
    const listed = (await h.svc.list(ctxA))[0].boxes;
    expect(listed).toEqual([{ host: 'box.acme.dev', boxAzureId: 'vm-123', state: 'active' }]);
    expect(JSON.stringify(listed)).not.toMatch(/10\.0\.0\.4|kid-1/); // host + state only — no upstream, no signing material
  });

  it('refuses mapping a box on a NOT-verified domain → 409 not_verified (no host claim, no event)', async () => {
    const h = harness();
    const d = await h.svc.register(ctxA, { domain: 'acme.dev', accountId: 'acctA' });
    await expect(h.svc.mapBox(ctxA, d.id, { sub: 'box', boxAzureId: 'vm-1' }))
      .rejects.toMatchObject({ category: 'not_verified' });
    expect(h.hosts.rows.size).toBe(0);
  });

  it('a host taken by ANOTHER org → 409 host_taken (generic), no per-org mapping written (real cross-org rejection)', async () => {
    const h = harness();
    // B verifies its OWN domain and maps host `box.shared.dev` (claiming the GLOBAL host slot).
    await registerAndVerify(h, ctxB, 'acctB', 'shared.dev');
    const dB = (await h.svc.list(ctxB))[0];
    await h.svc.mapBox(ctxB, dB.id, { sub: 'box', boxAzureId: 'vmB' });
    expect(h.hosts.rows.get('box.shared.dev')?.orgId).toBe('oB');

    // A verifies a DIFFERENT domain it legitimately owns; the GLOBAL host registry already holds `box.a-owned.dev`
    // for a foreign org, so A's mapBox of the same FQDN must be rejected generic-409 host_taken (no per-org write).
    const dA = await h.svc.register(ctxA, { domain: 'a-owned.dev', accountId: 'acctA' });
    const chA = await h.svc.issueChallenge(ctxA, dA.id);
    h.resolver.txtByName[chA.recordName] = { txt: [chA.recordValue], ok: true };
    await h.svc.verify(ctxA, dA.id, 'c');
    // pre-seed the GLOBAL host registry with a foreign-org claim on the exact host A is about to map
    await h.hosts.tryClaim('box.a-owned.dev', 'oB', 'someBDomain');
    await expect(h.svc.mapBox(ctxA, dA.id, { sub: 'box', boxAzureId: 'vm-1' }))
      .rejects.toMatchObject({ category: 'host_taken' });
    // no per-org mapping written for A on a taken host
    expect([...h.store.repo('oA')._boxMappings.docs.values()].find((m) => m._id === 'box.a-owned.dev')).toBeUndefined();
  });

  it('refuses a FORGED box id not in this org+account → 404 cross_org (no host claim, no mapping — IDOR closed)', async () => {
    const h = harness();
    await registerAndVerify(h, ctxA, 'acctA');
    const d = (await h.svc.list(ctxA))[0];
    // 'vmB' belongs to org B (and account acctB) — A must NOT be able to map another org's box.
    await expect(h.svc.mapBox(ctxA, d.id, { sub: 'box', boxAzureId: 'vmB' }))
      .rejects.toMatchObject({ category: 'cross_org' });
    expect(h.hosts.rows.size).toBe(0); // no global host slot claimed on the forged id
    expect(h.store.repo('oA')._boxMappings.docs.size).toBe(0);
  });

  it('refuses a box in this org but under a DIFFERENT account than the domain → 404 cross_org', async () => {
    const h = harness();
    // domain bound to acctA; seed a box in org A but under a foreign account id
    h.vms.getByAzureId.mockImplementationOnce((ctx: { orgId: string }, azureId: string) =>
      Promise.resolve({ _id: azureId, orgId: ctx.orgId, azureId, accountId: 'OTHER-ACCT' }),
    );
    await registerAndVerify(h, ctxA, 'acctA');
    const d = (await h.svc.list(ctxA))[0];
    await expect(h.svc.mapBox(ctxA, d.id, { sub: 'box', boxAzureId: 'vm-123' }))
      .rejects.toMatchObject({ category: 'cross_org' });
    expect(h.hosts.rows.size).toBe(0);
  });

  it('CAS re-assert: a concurrent bind that swaps the account mid-mapBox is caught — no stale-account mapping, host slot rolled back', async () => {
    const h = harness();
    await registerAndVerify(h, ctxA, 'acctA');
    const d = (await h.svc.list(ctxA))[0];
    // simulate a concurrent bind landing DURING the box-resolve: the resolver side-effect swaps the domain's account
    // (the TOCTOU window between resolve and the post-host-claim re-read) — the re-assert must catch it and reject.
    h.vms.getByAzureId.mockImplementationOnce((ctx: { orgId: string }, azureId: string) => {
      const dom = [...h.store.repo('oA')._domains.docs.values()][0];
      dom.accountId = 'acctA2'; // a racing bind moved the account
      return Promise.resolve({ _id: azureId, orgId: ctx.orgId, azureId, accountId: 'acctA' }); // box still resolves under the OLD account
    });
    await expect(h.svc.mapBox(ctxA, d.id, { sub: 'box', boxAzureId: 'vm-123' }))
      .rejects.toBeInstanceOf(DomainError);
    expect(h.store.repo('oA')._boxMappings.docs.size).toBe(0); // no mapping with a stale accountId persisted
    expect(h.hosts.rows.size).toBe(0); // the prematurely-claimed host slot was rolled back (no leaked HOST_TAKEN)
  });

  it('a LOST CAS inside the transaction leaves NO orphan mapping/host and emits nothing', async () => {
    // WHAT THIS USED TO TEST, and why it changed (U6-O1c). The old defense inserted the mapping, RE-READ the domain,
    // and undid the insert if a release had won — so a fake could simulate the race by tombstoning the domain between
    // the two steps. The defense is now the DATABASE's: the domain document is WRITTEN inside the transaction, so
    // either our snapshot already sees `released` (matchedCount 0) or MongoDB raises a write conflict and one side
    // aborts. An in-memory fake has neither snapshots nor conflict detection, so it CANNOT model that — pretending
    // otherwise would make this test prove a guarantee the fake invented.
    //
    // So the coverage is split honestly: this asserts the code's RESPONSE to a lost CAS (reject, roll back the mapping,
    // give back the global host claim, emit nothing), and the concurrent case that decides WHEN the CAS loses is proven
    // against a real replica set in `test/outbox-atomicity.e2e-spec.ts`.
    const h = harness();
    await registerAndVerify(h, ctxA, 'acctA');
    const d = (await h.svc.list(ctxA))[0];

    // Make the guard's conditional write miss, exactly as a released or re-bound domain would.
    const real = h.store.repo('oA')._domains.updateOne.bind(h.store.repo('oA')._domains);
    h.store.repo('oA')._domains.updateOne = ((filter: Record<string, unknown>, update: unknown, opts: unknown) => {
      if (filter.ownership === 'verified' && filter.accountId !== undefined) return Promise.resolve({ matchedCount: 0 });
      return real(filter as never, update as never, opts as never);
    }) as never;

    await expect(h.svc.mapBox(ctxA, d.id, { sub: 'box', boxAzureId: 'vm-123' }))
      .rejects.toMatchObject({ category: 'not_verified' });
    expect(h.store.repo('oA')._boxMappings.docs.size).toBe(0); // no mapping
    expect(h.hosts.rows.get('box.acme.dev')).toBeUndefined(); // the global host claim was given back
    expect(h.events.peek().find((e) => e.type === 'domain.box-mapped.v1')).toBeUndefined(); // no stale routing event
  });

  it('rejects a deep/multi-label sub (NOT covered by the single-label wildcard — §6) → 400 bad_domain', async () => {
    const h = harness();
    await registerAndVerify(h, ctxA, 'acctA');
    const d = (await h.svc.list(ctxA))[0];
    await expect(h.svc.mapBox(ctxA, d.id, { sub: 'y.x', boxAzureId: 'vm' })).rejects.toBeInstanceOf(DomainError);
  });

  it('the mapping stores boxAzureId ONLY — an addr/upstream is never accepted (SSRF/rebinding guard)', async () => {
    const h = harness();
    await registerAndVerify(h, ctxA, 'acctA');
    const d = (await h.svc.list(ctxA))[0];
    await h.svc.mapBox(ctxA, d.id, { sub: 'box', boxAzureId: 'vm-1', addr: '169.254.169.254' } as never);
    const stored = [...h.store.repo('oA')._boxMappings.docs.values()][0];
    expect(JSON.stringify(stored)).not.toContain('169.254.169.254'); // no address leaked into the mapping
  });
});

describe('MtDomainsService.bind — one-domain-one-account invariant (design §1)', () => {
  it('rebinds a verified domain with NO box mappings to another in-org account (happy path)', async () => {
    const h = harness();
    await registerAndVerify(h, ctxA, 'acctA');
    const d = (await h.svc.list(ctxA))[0];
    const out = await h.svc.bind(ctxA, d.id, 'acctA2');
    expect(out.accountId).toBe('acctA2');
    expect(out.binding).toBe('acctA2');
  });

  it('is IDEMPOTENT — re-binding to the SAME account is a no-op (no audit churn, accountId unchanged)', async () => {
    const h = harness();
    await registerAndVerify(h, ctxA, 'acctA');
    const d = (await h.svc.list(ctxA))[0];
    const out = await h.svc.bind(ctxA, d.id, 'acctA');
    expect(out.accountId).toBe('acctA');
  });

  it('REFUSES a rebind to a DIFFERENT account while box mappings exist — prevents stale box_mappings/projections', async () => {
    const h = harness();
    await registerAndVerify(h, ctxA, 'acctA');
    const d = (await h.svc.list(ctxA))[0];
    await h.svc.mapBox(ctxA, d.id, { sub: 'box', boxAzureId: 'vm-123' }); // a mapping now exists under acctA
    await expect(h.svc.bind(ctxA, d.id, 'acctA2')).rejects.toBeInstanceOf(DomainError);
    // the domain's account is UNCHANGED (no half-rebind)
    expect([...h.store.repo('oA')._domains.docs.values()][0].accountId).toBe('acctA');
  });

  it('rejects binding to an account NOT in this org → 404 cross_org', async () => {
    const h = harness();
    await registerAndVerify(h, ctxA, 'acctA');
    const d = (await h.svc.list(ctxA))[0];
    await expect(h.svc.bind(ctxA, d.id, 'acctB')).rejects.toMatchObject({ category: 'cross_org' });
  });

  it('refuses bind on a NOT-verified domain → 409 not_verified', async () => {
    const h = harness();
    const d = await h.svc.register(ctxA, { domain: 'acme.dev', accountId: 'acctA' });
    await expect(h.svc.bind(ctxA, d.id, 'acctA2')).rejects.toMatchObject({ category: 'not_verified' });
  });
});

describe('MtDomainsService.dnsCredential — the scoped delegation instruction (NO secret echoed, design §5)', () => {
  it('returns scope-A (challenge TXT) + scope-B (routing record) instructions, NEVER a secret or TLS key', async () => {
    const h = harness();
    await registerAndVerify(h, ctxA, 'acctA');
    const d = (await h.svc.list(ctxA))[0];
    const cred = await h.svc.dnsCredential(ctxA, d.id);
    expect(cred.scopeA.acmeChallengeRecord).toBe('_acme-challenge.acme.dev');
    expect(cred.scopeA.reverifyRecord).toBe('_idlezero-reverify.acme.dev');
    expect(cred.scopeB.routingRecord).toBe('acme.dev'); // apex routing record (ALIAS)
    const blob = JSON.stringify(cred).toLowerCase();
    for (const forbidden of ['secret', 'token=', 'privatekey', 'private_key', 'apikey']) {
      expect(blob).not.toContain(forbidden);
    }
  });
});

describe('MtDomainsService.release — cascade + global release + monotonic kill-switch (design §4.6)', () => {
  it('tombstones the doc (released), bumps the epoch, emits domain.unverified.v1{released}, frees the global slot + hosts', async () => {
    const h = harness();
    await registerAndVerify(h, ctxA, 'acctA');
    const d = (await h.svc.list(ctxA))[0];
    await h.svc.mapBox(ctxA, d.id, { sub: 'box', boxAzureId: 'vm-1' });
    const epochBefore = h.store.repo('oA')._domains.docs.get(d.id)!.ownershipEpoch;
    await h.svc.release(ctxA, d.id);
    const doc = h.store.repo('oA')._domains.docs.get(d.id)!;
    expect(doc.ownership).toBe('released');
    expect(doc.ownershipEpoch).toBeGreaterThan(epochBefore);
    expect(h.registry.rows.get('acme.dev')).toBeUndefined(); // global slot freed
    expect(h.hosts.rows.get('box.acme.dev')).toBeUndefined(); // global host freed
    const ev = h.events.peek().find((e) => e.type === 'domain.unverified.v1' && (e as { reason: string }).reason === 'released');
    expect(ev).toBeTruthy();
    // a released domain disappears from the active list
    expect(await h.svc.list(ctxA)).toHaveLength(0);
  });

  it('release of a cross-org domain id → 404 cross_org (no cascade on B\'s data)', async () => {
    const h = harness();
    await registerAndVerify(h, ctxA, 'acctA');
    const d = (await h.svc.list(ctxA))[0];
    await expect(h.svc.release(ctxB, d.id)).rejects.toMatchObject({ category: 'cross_org' });
    expect(h.registry.rows.get('acme.dev')?.orgId).toBe('oA'); // untouched
  });
});

describe('MtDomainsService.completeRelease — the cascade a sweeper can finish (U6-R7 residue, 2026-09-19)', () => {
  const order = (id: string, state: string) => ({ _id: id, orgId: 'oA', domainId: '', accountId: 'acctA', certName: 'c', sans: [], state, attempts: 0, createdAt: 'x' });

  async function releasedWithMapping() {
    const h = harness();
    await registerAndVerify(h, ctxA, 'acctA');
    const d = (await h.svc.list(ctxA))[0];
    await h.svc.mapBox(ctxA, d.id, { sub: 'box', boxAzureId: 'vm-1' });
    return { h, d };
  }

  it('release stamps releasedAt on the tombstone and marks the cascade complete when every step succeeded', async () => {
    const { h, d } = await releasedWithMapping();
    h.setNow(Date.parse('2026-09-19T10:00:00.000Z'));
    await h.svc.release(ctxA, d.id);
    const tomb = h.store.repo('oA')._domains.docs.get(d.id)!;
    expect(tomb.releasedAt).toBe('2026-09-19T10:00:00.000Z');
    expect(tomb.releaseCleanedAt).toBeTruthy();
  });

  it('a mapping that could not be deleted KEEPS its host claim, and the tombstone stays unmarked for the sweeper', async () => {
    // The order used to be claim-then-mapping: a failure (or crash) between them left a mapping with no global claim —
    // invisible to the host sweeper and free for another org to map. Now the claim goes only once the mapping has.
    const { h, d } = await releasedWithMapping();
    const maps = h.store.repo('oA')._boxMappings;
    jest.spyOn(maps, 'deleteOne').mockRejectedValueOnce(new Error('connection reset'));
    await h.svc.release(ctxA, d.id);
    expect(maps.docs.get('box.acme.dev')).toBeDefined();
    expect(h.hosts.rows.get('box.acme.dev')).toBeDefined(); // still protecting the mapping that still exists
    const tomb = h.store.repo('oA')._domains.docs.get(d.id)!;
    expect(tomb.ownership).toBe('released');
    expect(tomb.releaseCleanedAt).toBeUndefined();

    // A later run — the sweeper's — finishes it, and the claim goes with the mapping.
    expect(await h.svc.completeRelease('oA', tomb)).toBe(true);
    expect(maps.docs.get('box.acme.dev')).toBeUndefined();
    expect(h.hosts.rows.get('box.acme.dev')).toBeUndefined();
    expect(h.store.repo('oA')._domains.docs.get(d.id)!.releaseCleanedAt).toBeTruthy();
  });

  it('supersedes EVERY certificate order of the released domain, not the first one found', async () => {
    const { h, d } = await releasedWithMapping();
    const orders = h.store.repo('oA')._certOrders;
    for (const [id, state] of [['o1', 'installed'], ['o2', 'dns01_pending'], ['o3', 'superseded']] as const) {
      orders.docs.set(id, { ...order(id, state), domainId: d.id } as never);
    }
    orders.docs.set('other', { ...order('other', 'installed'), domainId: 'some-other-domain' } as never);
    await h.svc.release(ctxA, d.id);
    expect(['o1', 'o2', 'o3'].map((id) => orders.docs.get(id)!.state)).toEqual(['superseded', 'superseded', 'superseded']);
    expect(orders.docs.get('other')!.state).toBe('installed'); // another domain's order is not this cascade's
  });

  it('does NOT free the global slot when the org has already registered the name again — that slot is the new one\'s', async () => {
    const { h, d } = await releasedWithMapping();
    const regFind = jest.spyOn(h.registry, 'findByDomain');
    regFind.mockResolvedValueOnce(null); // the releasing request's own step finds nothing to free (a crash, in effect)
    await h.svc.release(ctxA, d.id);
    // The org registers and verifies acme.dev again; verify claims the slot as the SAME org (`existing`).
    const again = await registerAndVerify(h, ctxA, 'acctA');
    const tomb = h.store.repo('oA')._domains.docs.get(d.id)!;
    await h.svc.completeRelease('oA', tomb); // a late run of the OLD cascade
    expect(h.registry.rows.get('acme.dev')?.orgId).toBe('oA'); // kept — it belongs to the re-registered domain
    expect(again.ownership).toBe('verified');
  });

  it('frees a slot the old cascade left behind when no newer document holds the name', async () => {
    const { h, d } = await releasedWithMapping();
    jest.spyOn(h.registry, 'findByDomain').mockResolvedValueOnce(null); // the first run misses the slot
    await h.svc.release(ctxA, d.id);
    expect(h.registry.rows.get('acme.dev')).toBeDefined(); // residue: blocks every other org
    await h.svc.completeRelease('oA', h.store.repo('oA')._domains.docs.get(d.id)!);
    expect(h.registry.rows.get('acme.dev')).toBeUndefined();
  });
});

describe('MtDomainsService — list isolation (cross-org reads impossible)', () => {
  it('each org sees ONLY its own domains', async () => {
    const h = harness();
    await h.svc.register(ctxA, { domain: 'a-one.dev', accountId: 'acctA' });
    await h.svc.register(ctxB, { domain: 'b-one.dev', accountId: 'acctB' });
    expect((await h.svc.list(ctxA)).map((d) => d.domain)).toEqual(['a-one.dev']);
    expect((await h.svc.list(ctxB)).map((d) => d.domain)).toEqual(['b-one.dev']);
  });
});
describe('U6-r7 — compensation and publish-after-commit (codex round 7)', () => {
  it('a failing verify does NOT delete a slot a CONCURRENT verify is now relying on', async () => {
    // The exact interleaving the reviewer named (U6-r8): A reads the domain as `verifying`; B verifies it and takes
    // the slot; A's CAS then loses. Ownership ("did I create the slot?") cannot distinguish this — A may well have
    // created it — but DEPENDENCY ("is a verified domain behind it now?") can.
    const h = harness();
    const d = await h.svc.register(ctxA, { domain: 'acme.dev', accountId: 'acctA' });
    const ch = await h.svc.issueChallenge(ctxA, d.id);
    h.resolver.txtByName[ch.recordName] = { txt: [ch.recordValue], ok: true };

    // B wins in the window: it ADOPTS the same global slot (which ROTATES the token — the rotation is the whole
    // mechanism), verifies the domain, and A's CAS-guard write then misses.
    const real = h.store.repo('oA')._domains.updateOne.bind(h.store.repo('oA')._domains);
    h.store.repo('oA')._domains.updateOne = (async (f: Record<string, unknown>, u: unknown, o: unknown) => {
      if (f.ownership === undefined) return real(f as never, u as never, o as never);
      await h.registry.tryClaim('acme.dev', 'oA', 'acctA', 'later'); // B's claim rotates the token
      const docs = h.store.repo('oA')._domains.docs;
      const [key, cur] = [...docs.entries()][0];
      docs.set(key, { ...cur, ownership: 'verified', ownershipEpoch: (cur as { ownershipEpoch: number }).ownershipEpoch + 1 });
      return { matchedCount: 0 }; // A lost the race to B
    }) as never;

    await expect(h.svc.verify(ctxA, d.id, 'corr-2')).rejects.toBeInstanceOf(DomainError);
    expect(h.registry.rows.get('acme.dev')).toBeDefined(); // B's slot survived A's failure
  });

  it('a failing verify does NOT release a slot it merely ADOPTED (outcome `existing`)', async () => {
    // The other half of the predicate. An adopting claimer rotates the token, so a token check alone would let it
    // delete a slot an earlier success depends on — `created` is what stops that.
    const h = harness();
    h.registry.rows.set('adopted.dev', { _id: 'adopted.dev', orgId: 'oA', accountId: 'acctA', state: 'verified', verifiedAt: 'x', reclaimableAfter: null, token: 'pre-existing' } as never);
    const d = await h.svc.register(ctxA, { domain: 'adopted.dev', accountId: 'acctA' });
    const ch = await h.svc.issueChallenge(ctxA, d.id);
    h.resolver.txtByName[ch.recordName] = { txt: [ch.recordValue], ok: true };
    h.store.repo('oA')._domains.updateOne = (() => Promise.reject(new Error('flip exploded'))) as never;

    await expect(h.svc.verify(ctxA, d.id, 'corr-1')).rejects.toThrow('flip exploded');
    expect(h.registry.rows.get('adopted.dev')).toBeDefined(); // adopted, so never ours to delete
  });

  it('mapBox REFUSES to commit once its claim lease has expired — the producer half of the fencing protocol', async () => {
    // Without this, a stalled request could commit a mapping after the sweeper had already reclaimed its claim,
    // leaving a mapping with no global slot. A lease only the sweeper honours leaves exactly that race, which is why
    // the producer is bound by the same clock.
    const h = harness();
    await registerAndVerify(h, ctxA, 'acctA');
    const d = (await h.svc.list(ctxA))[0];

    // The claim this call will take is stamped long ago — i.e. this request outlived its lease.
    const realClaim = h.hosts.tryClaim.bind(h.hosts);
    h.hosts.tryClaim = (async (host: string, orgId: string, domainId: string) => {
      const r = await realClaim(host, orgId, domainId);
      const row = h.hosts.rows.get(host) as { claimedAt?: string };
      h.hosts.rows.set(host, { ...row, claimedAt: new Date(1_000 - (CLAIM_LEASE_MS + 60_000)).toISOString() } as never);
      return r;
    }) as never;

    await expect(h.svc.mapBox(ctxA, d.id, { sub: 'box', boxAzureId: 'vm-123' })).rejects.toBeInstanceOf(DomainError);
    expect(h.store.repo('oA')._boxMappings.docs.get('box.acme.dev')).toBeUndefined(); // nothing committed
  });

  it('mapBox REFUSES to commit when its claim is GONE — the hole an age-only check left open', async () => {
    // The age check alone reads `if (claim?.claimedAt && expired) throw`, which is FALSE when the row has been
    // DELETED — so a request whose claim the sweeper already reclaimed sailed through and committed a mapping with no
    // global slot. No freeze required; deletion alone did it (codex).
    const h = harness();
    await registerAndVerify(h, ctxA, 'acctA');
    const d = (await h.svc.list(ctxA))[0];
    const realClaim = h.hosts.tryClaim.bind(h.hosts);
    h.hosts.tryClaim = (async (host: string, orgId: string, domainId: string) => {
      const r = await realClaim(host, orgId, domainId);
      h.hosts.rows.delete(host); // the sweeper got there first
      return r;
    }) as never;

    await expect(h.svc.mapBox(ctxA, d.id, { sub: 'box', boxAzureId: 'vm-123' }))
      .rejects.toMatchObject({ category: 'claim_lease_expired' });
    expect(h.store.repo('oA')._boxMappings.docs.get('box.acme.dev')).toBeUndefined();
  });

  it('mapBox REFUSES to commit when its claim was REPLACED — a fresh timestamp is not enough', async () => {
    // A replacement row looks perfectly healthy by age. Only the token says it is not ours.
    const h = harness();
    await registerAndVerify(h, ctxA, 'acctA');
    const d = (await h.svc.list(ctxA))[0];
    const realClaim = h.hosts.tryClaim.bind(h.hosts);
    h.hosts.tryClaim = (async (host: string, orgId: string, domainId: string) => {
      const r = await realClaim(host, orgId, domainId);
      const row = h.hosts.rows.get(host)!;
      h.hosts.rows.set(host, { ...row, token: 'someone-elses-generation' }); // rotated by another caller
      return r;
    }) as never;

    await expect(h.svc.mapBox(ctxA, d.id, { sub: 'box', boxAzureId: 'vm-123' }))
      .rejects.toMatchObject({ category: 'claim_lease_expired' });
    expect(h.store.repo('oA')._boxMappings.docs.get('box.acme.dev')).toBeUndefined();
  });

  it('a claim INSIDE its lease commits normally — the fence must not reject legitimate work', async () => {
    const h = harness();
    await registerAndVerify(h, ctxA, 'acctA');
    const d = (await h.svc.list(ctxA))[0];
    await h.svc.mapBox(ctxA, d.id, { sub: 'box', boxAzureId: 'vm-123' });
    expect(h.store.repo('oA')._boxMappings.docs.get('box.acme.dev')).toBeDefined();
  });

  describe('claim tokens — rotation and compare-and-delete, on both registries', () => {
    it('rotates the token on every successful claim, so a stale holder cannot release', async () => {
      const h = harness();
      const first = await h.hosts.tryClaim('h.example.dev', 'oA', 'dom-1');
      expect(first.outcome).toBe('created');
      const second = await h.hosts.tryClaim('h.example.dev', 'oA', 'dom-1'); // an adopting claimer
      expect(second.outcome).toBe('existing');
      expect(second.token).not.toBe(first.token); // ROTATED — this is the whole mechanism

      expect(await h.hosts.release('h.example.dev', 'oA', first.token!)).toBe(false); // stale → silent no-op
      expect(h.hosts.rows.get('h.example.dev')).toBeDefined();
      expect(await h.hosts.release('h.example.dev', 'oA', second.token!)).toBe(true); // current → releases
    });

    it('the domain registry behaves identically', async () => {
      const h = harness();
      const first = await h.registry.tryClaim('tok.dev', 'oA', 'acctA', 'now');
      const second = await h.registry.tryClaim('tok.dev', 'oA', 'acctA', 'later');
      expect(second.token).not.toBe(first.token);
      expect(await h.registry.release('tok.dev', 'oA', first.token!)).toBe(false);
      expect(h.registry.rows.get('tok.dev')).toBeDefined();
      expect(await h.registry.release('tok.dev', 'oA', second.token!)).toBe(true);
    });

    it('stamps claimedAt on create AND on every adopting claim — the age a sweeper will need', async () => {
      // Recorded now because it cannot be recovered later: a claim written without a timestamp is one no sweeper
      // could ever age-qualify, so the deferral would be unhonourable for every claim made in the meantime.
      const h = harness();
      const first = await h.hosts.tryClaim('aged.example.dev', 'oA', 'dom-1');
      const created = (h.hosts.rows.get('aged.example.dev') as { claimedAt?: string }).claimedAt;
      expect(created).toBeTruthy();
      expect(Number.isFinite(Date.parse(created!))).toBe(true);

      await new Promise((r) => setTimeout(r, 5));
      const second = await h.hosts.tryClaim('aged.example.dev', 'oA', 'dom-1');
      expect(second.token).not.toBe(first.token);
      const readopted = (h.hosts.rows.get('aged.example.dev') as { claimedAt?: string }).claimedAt;
      expect(Date.parse(readopted!)).toBeGreaterThanOrEqual(Date.parse(created!)); // the GENERATION's age, not the row's
    });

    it('a foreign org can neither adopt nor release', async () => {
      const h = harness();
      const mine = await h.hosts.tryClaim('h2.example.dev', 'oA', 'dom-1');
      expect((await h.hosts.tryClaim('h2.example.dev', 'oB', 'dom-9')).outcome).toBe('taken');
      expect(await h.hosts.release('h2.example.dev', 'oB', mine.token!)).toBe(false); // even WITH the token
      expect(h.hosts.rows.get('h2.example.dev')).toBeDefined();
    });
  });

  it('a failing verify DOES give back a slot nothing depends on', async () => {
    // No verified domain behind it: the slot is genuinely orphaned, and leaving it would block every future verify of
    // that domain — including by another org.
    const h = harness();
    const d = await h.svc.register(ctxA, { domain: 'fresh.dev', accountId: 'acctA' });
    const ch = await h.svc.issueChallenge(ctxA, d.id);
    h.resolver.txtByName[ch.recordName] = { txt: [ch.recordValue], ok: true };
    // Fail the flip itself, so no verified domain doc is ever written (the fake has no rollback, so the failure has to
    // land BEFORE the write — with a real transaction the rollback would produce the same state).
    h.store.repo('oA')._domains.updateOne = (() => Promise.reject(new Error('flip exploded'))) as never;

    await expect(h.svc.verify(ctxA, d.id, 'corr-1')).rejects.toThrow('flip exploded');
    expect(h.registry.rows.get('fresh.dev')).toBeUndefined(); // no leaked slot
  });

  it('a failing mapBox does NOT delete a host claim a committed mapping depends on', async () => {
    const h = harness();
    await registerAndVerify(h, ctxA, 'acctA');
    const d = (await h.svc.list(ctxA))[0];
    await h.svc.mapBox(ctxA, d.id, { sub: 'box', boxAzureId: 'vm-123' }); // the committed mapping + its claim

    // A second map of the SAME host now fails. The claim is `existing`, and a mapping depends on it.
    const real = h.store.repo('oA')._domains.updateOne.bind(h.store.repo('oA')._domains);
    h.store.repo('oA')._domains.updateOne = ((f: Record<string, unknown>, u: unknown, o: unknown) =>
      f.ownership === 'verified' && f.accountId !== undefined ? Promise.resolve({ matchedCount: 0 }) : real(f as never, u as never, o as never)) as never;

    await expect(h.svc.mapBox(ctxA, d.id, { sub: 'box', boxAzureId: 'vm-1' })).rejects.toBeInstanceOf(DomainError);
    expect(h.hosts.rows.get('box.acme.dev')).toBeDefined(); // the live mapping kept its claim
    expect(h.store.repo('oA')._boxMappings.docs.get('box.acme.dev')).toBeDefined();
  });

  it('the PRE-transaction failure path also respects the dependency check', async () => {
    // mapBox can fail BEFORE its transaction (the accountId re-read mismatch). That path released the host claim
    // unconditionally (codex U6-r8), so a mapping that had already committed on that host lost its global slot.
    const h = harness();
    await registerAndVerify(h, ctxA, 'acctA');
    const d = (await h.svc.list(ctxA))[0];
    await h.svc.mapBox(ctxA, d.id, { sub: 'box', boxAzureId: 'vm-123' }); // committed mapping + claim

    // Only the SECOND read (the pre-transaction `fresh` re-read) reports a changed binding. Mutating the FIRST one
    // too would make the box-resolve reject earlier and the rollback path would never run — the version of this test
    // that did that passed with the fix reverted.
    const realFind = h.store.repo('oA')._domains.findOne.bind(h.store.repo('oA')._domains);
    let reads = 0;
    h.store.repo('oA')._domains.findOne = (async (f: never) => {
      const doc = await realFind(f);
      reads += 1;
      return doc && reads > 1 ? { ...doc, accountId: 'someone-else' } : doc;
    }) as never;

    await expect(h.svc.mapBox(ctxA, d.id, { sub: 'box', boxAzureId: 'vm-1' })).rejects.toBeInstanceOf(DomainError);
    expect(h.hosts.rows.get('box.acme.dev')).toBeDefined(); // the committed mapping kept its claim
  });

  it('a host claimed by this org for ANOTHER domain is TAKEN, not silently reusable', async () => {
    // The fake used to overwrite `domainId` and report the claim as ours, while the Mongo implementation did not —
    // so every unit test was grading behaviour the real registry never had (codex U6-r8). One domain riding another's
    // host claim would let an unmap of D1 pull the global slot out from under D2's live route.
    const h = harness();
    await registerAndVerify(h, ctxA, 'acctA', 'acme.dev');
    const d1 = (await h.svc.list(ctxA)).find((x) => x.domain === 'acme.dev')!;
    await h.svc.mapBox(ctxA, d1.id, { sub: 'box', boxAzureId: 'vm-123' });
    const claimed = h.hosts.rows.get('box.acme.dev') as { domainId: string };

    // A second domain in the SAME org claims the identical host string.
    h.hosts.rows.set('box.acme.dev', { _id: 'box.acme.dev', orgId: 'oA', domainId: 'a-different-domain' } as never);
    await expect(h.svc.mapBox(ctxA, d1.id, { sub: 'box', boxAzureId: 'vm-1' }))
      .rejects.toMatchObject({ category: 'host_taken' });
    // …and the other domain's claim was neither overwritten nor released.
    expect((h.hosts.rows.get('box.acme.dev') as { domainId: string }).domainId).toBe('a-different-domain');
    expect(claimed.domainId).not.toBe('a-different-domain');
  });

  it('a STALE unmap cannot delete a mapping that was recreated in the meantime', async () => {
    const h = harness();
    await registerAndVerify(h, ctxA, 'acctA');
    const d = (await h.svc.list(ctxA))[0];
    await h.svc.mapBox(ctxA, d.id, { sub: 'box', boxAzureId: 'vm-123' });

    // Simulate the recreated mapping: same _id, a NEWER revision than the one a stale caller read.
    const row = h.store.repo('oA')._boxMappings.docs.get('box.acme.dev') as { mappingRevision: number };
    h.store.repo('oA')._boxMappings.docs.set('box.acme.dev', { ...row, mappingRevision: row.mappingRevision + 5 } as never);

    // The service re-reads inside unmapBox, so drive the stale case by pinning the OLD revision on the read.
    const realFind = h.store.repo('oA')._boxMappings.findOne.bind(h.store.repo('oA')._boxMappings);
    h.store.repo('oA')._boxMappings.findOne = (async (f: never) => {
      const found = await realFind(f);
      return found ? { ...found, mappingRevision: row.mappingRevision } : found; // a stale snapshot
    }) as never;

    await expect(h.svc.unmapBox(ctxA, d.id, 'box.acme.dev')).rejects.toBeInstanceOf(DomainError);
    expect(h.store.repo('oA')._boxMappings.docs.get('box.acme.dev')).toBeDefined(); // the NEW mapping survived
  });

  it('unmapBox does NOT repair an orphan host claim in band — it leaves it for the sweeper', async () => {
    // BEHAVIOUR CHANGE, deliberate (codex U6-r10). An earlier version repaired the orphan here: read the claim,
    // confirm no mapping, release. That repair cannot be made race-free from this side — a concurrent map rotates the
    // claim before the read, so the "repair" deletes a claim the incoming mapping is about to depend on. Destroying
    // live state to tidy dead state is the wrong trade, so the claim is left for the sweeper (design §4.6) and the
    // caller still gets an honest rejection.
    const h = harness();
    await registerAndVerify(h, ctxA, 'acctA');
    const d = (await h.svc.list(ctxA))[0];
    await h.svc.mapBox(ctxA, d.id, { sub: 'box', boxAzureId: 'vm-123' });
    h.store.repo('oA')._boxMappings.docs.delete('box.acme.dev'); // the crash window: mapping gone, claim held

    await expect(h.svc.unmapBox(ctxA, d.id, 'box.acme.dev')).rejects.toBeInstanceOf(DomainError);
    expect(h.hosts.rows.get('box.acme.dev')).toBeDefined(); // untouched — the sweeper owns it now
  });

  it('unmapBox releases the claim GENERATION bound to the mapping, not one read afterwards', async () => {
    // The token stored on the mapping is what this unmap is entitled to remove. If a concurrent re-map has rotated the
    // claim since, compare-and-delete makes the release a silent no-op — whereas a token read at unmap time would be
    // the NEWCOMER's, and deleting it would strip the claim from a mapping about to commit.
    const h = harness();
    await registerAndVerify(h, ctxA, 'acctA');
    const d = (await h.svc.list(ctxA))[0];
    await h.svc.mapBox(ctxA, d.id, { sub: 'box', boxAzureId: 'vm-123' });

    // A concurrent re-map rotates the claim while our unmap is in flight.
    await h.hosts.tryClaim('box.acme.dev', 'oA', d.id);
    await h.svc.unmapBox(ctxA, d.id, 'box.acme.dev');

    expect(h.hosts.rows.get('box.acme.dev')).toBeDefined(); // the rotated claim survived our stale release
  });

  it('a normal unmap DOES release the claim it created', async () => {
    const h = harness();
    await registerAndVerify(h, ctxA, 'acctA');
    const d = (await h.svc.list(ctxA))[0];
    await h.svc.mapBox(ctxA, d.id, { sub: 'box', boxAzureId: 'vm-123' });
    await h.svc.unmapBox(ctxA, d.id, 'box.acme.dev');
    expect(h.hosts.rows.get('box.acme.dev')).toBeUndefined(); // no orphan left behind on the happy path
  });


  it('the diagnostic buffer hears an event only AFTER the transaction commits', async () => {
    // The failure must land AFTER the emit, or the test proves nothing: every failure a fake produces naturally
    // happens BEFORE it (the emit is the last statement in each callback), so an earlier version of this test passed
    // with the ordering mutated back. `failCommitOnce` is the "callback finished, commit failed" shape — the only
    // interleaving that distinguishes publishing inside the transaction from publishing after it.
    const h = harness();
    const d = await h.svc.register(ctxA, { domain: 'nofire.dev', accountId: 'acctA' });
    const ch = await h.svc.issueChallenge(ctxA, d.id);
    h.resolver.txtByName[ch.recordName] = { txt: [ch.recordValue], ok: true };
    h.store.failCommitOnce = true;

    await expect(h.svc.verify(ctxA, d.id, 'corr-1')).rejects.toThrow('commit failed');
    // Before the fix `emit` published inside the callback, so a failed commit still reached the buffer.
    expect(h.events.peek().find((e) => e.type === 'domain.verified.v1')).toBeUndefined();
    // Deliberately asserts ONLY the publish ordering. Compensation is covered by its own tests above; asserting it
    // here would depend on the fake's lack of rollback (the flip persists), i.e. on an artefact, not on behaviour.
  });
});


// Reference the unused imports so eslint --max-warnings 0 is satisfied if a refactor drops a case.
void BadRequestException;
void ConflictException;
void issueChallenge;

describe('MtDomainsService — name generations and the configured address (OSS-P2-005 wave 4a, W4a-9, W4a-12)', () => {
  type Stored = { nameGeneration?: 1 | 2; dns: { target: string } };
  const stored = (h: ReturnType<typeof harness>, id: string) => h.store.repo('oA')._domains.docs.get(id) as unknown as Stored;

  it('without a configured address registering is refused and nothing is stored', async () => {
    const h = harness(null);
    await expect(h.svc.register(ctxA, { domain: 'acme.dev', accountId: 'acctA' })).rejects.toMatchObject({ category: 'activator_target_unset' });
    expect(h.store.repo('oA')._domains.docs.size).toBe(0);
  });

  it('an address stored earlier is never shown: the configured one is, or none', async () => {
    for (const target of ['activator.example.net', null]) {
      const h = harness(target);
      const source = harness();
      const d = await source.svc.register(ctxA, { domain: 'acme.dev', accountId: 'acctA' });
      const doc = { ...stored(source, d.id), dns: { ...stored(source, d.id).dns, target: 'activator.earlier.example' } };
      h.store.repo('oA')._domains.docs.set(d.id, doc as never);
      expect((await h.svc.list(ctxA)).map((x) => x.dns.target)).toEqual([target]);
      expect(JSON.stringify(await h.svc.dnsCredential(ctxA, d.id))).not.toContain('activator.earlier.example');
    }
  });

  it('a new domain is generation 2', async () => {
    const h = harness();
    const d = await h.svc.register(ctxA, { domain: 'acme.dev', accountId: 'acctA' });
    expect(stored(h, d.id).nameGeneration).toBe(2);
  });

  it.each([
    ['no stored generation', undefined, 'spot'],
    ['generation 1', 1 as const, 'spot'],
    ['generation 2', 2 as const, 'idlezero'],
  ])('a domain with %s is proved, and proved again, under its own names', async (_label, generation, prefix) => {
    const h = harness();
    const d = await h.svc.register(ctxA, { domain: 'acme.dev', accountId: 'acctA' });
    if (generation === undefined) delete stored(h, d.id).nameGeneration;
    else stored(h, d.id).nameGeneration = generation;
    const ch = await h.svc.issueChallenge(ctxA, d.id);
    expect(ch.recordName).toBe(`_${prefix}-verify.acme.dev`);
    h.resolver.txtByName[ch.recordName] = { txt: [ch.recordValue], ok: true };
    expect((await h.svc.verify(ctxA, d.id, 'corr-1')).ownership).toBe('verified');
    expect((await h.svc.dnsCredential(ctxA, d.id)).scopeA.reverifyRecord).toBe(`_${prefix}-reverify.acme.dev`);
  });
});
