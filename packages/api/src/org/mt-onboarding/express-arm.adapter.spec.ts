import { EntraExpressArmPort } from './express-arm.adapter';
import { ExpressGrantError } from './express-grant-error';
import {
  ExpressScopeRefused, expressCostRoleDefinition, expressCostRoleDefinitionV1, expressRoleDefinition, expressRoleDefinitionV1,
  type RoleDefinitionSpec,
} from './express-role-definition';
import { assignmentIdFor } from './express-grant-writer';
import type { ExpressProviderJournalEntryV1 } from '../../../../contracts/src/m7-express-connect';
import type { ExpressProviderStep } from './express-connect.service';
import { ProviderCheckpointUncertain, ProviderStepDeadline, providerEvidenceOf } from './express-provider-registration';
import { providerUncertain } from '../../../../contracts/src/express-provider-readiness';

/**
 * The real ARM adapter's decisions, exercised against a stubbed `fetch`.
 *
 * NOT A CLAIM THAT IT WORKS AGAINST AZURE. This workspace has no Azure credential, so what is verified here is
 * the SHAPE — which request is built, how each answer is read, and how every failure is classified. The live
 * exercise is the owner's to run on their own tenant, and saying so is the point: a test double cannot tell you
 * that Microsoft agrees with your URL.
 */
const TOKEN = 'the-bearer-token';
const SUB = 'aaaaaaaa-1111-2222-3333-444444444444';

function stubFetch(routes: Array<{ match: string; status?: number; body?: unknown; throws?: Error; retryAfter?: string }>) {
  const calls: Array<{ url: string; auth: string | undefined; method?: string; body?: unknown }> = [];
  const impl = jest.fn(async (url: string | URL, init?: { headers?: unknown; method?: string; body?: string }) => {
    const u = String(url);
    /**
     * The header is read through `Headers`, because the adapter no longer attaches it — `armFetch` does, and it
     * hands `fetch` a real `Headers` instance. That indirection is the point of the sink: the destination check
     * and the header are one decision. Reading it here proves the token still arrives, THROUGH that sink rather
     * than around it.
     */
    const h = init?.headers;
    const auth = h instanceof Headers ? h.get('authorization') ?? undefined
      : (h as Record<string, string> | undefined)?.authorization;
    calls.push({ url: u, auth, method: init?.method, body: init?.body ? JSON.parse(init.body) : undefined });
    const route = routes.find((r) => u.includes(r.match));
    if (!route) throw new Error(`unstubbed URL in test: ${u}`);
    if (route.throws) throw route.throws;
    return {
      ok: (route.status ?? 200) < 400,
      status: route.status ?? 200,
      json: async () => route.body,
      headers: new Headers(route.retryAfter ? { 'retry-after': route.retryAfter } : {}),
    } as unknown as Response;
  });
  (globalThis as { fetch: unknown }).fetch = impl;
  return { calls, impl };
}

const PRINCIPAL = 'bbbbbbbb-2222-3333-4444-555555555555';
const port = () => new EntraExpressArmPort(async () => TOKEN, async () => PRINCIPAL);
const realFetch = globalThis.fetch;
afterEach(() => { (globalThis as { fetch: unknown }).fetch = realFetch; });

it.each(['dataActions','notDataActions'])('refuses existing roles with unreviewed %s without issuing a PUT',async(field)=>{
  const old=process.env.ALLOW_LIVE_ROLE_GRANT;process.env.ALLOW_LIVE_ROLE_GRANT='true';
  const scope=`/subscriptions/${SUB}/resourceGroups/rg-prod`,spec=expressRoleDefinition(scope, 1);
  try {
    const {calls}=stubFetch([{match:'roleAssignments/',status:404,body:{}},{match:'roleDefinitions/',body:{properties:{permissions:[{actions:spec.actions,notActions:spec.notActions,[field]:['Microsoft.Storage/storageAccounts/blobServices/containers/blobs/read']}],assignableScopes:spec.assignableScopes}}}]);
    await expect(port().grant('o','a',scope)).rejects.toThrow(/differs from the approved preview/);
    expect(calls.filter(c=>c.method==='PUT')).toHaveLength(0);
  } finally {if(old===undefined)delete process.env.ALLOW_LIVE_ROLE_GRANT;else process.env.ALLOW_LIVE_ROLE_GRANT=old;}
});

describe('discovery reads what the administrator can already see', () => {
  it('returns the subscription and its resource groups, and carries the bearer on every call', async () => {
    const { calls } = stubFetch([
      { match: '/subscriptions?', body: { value: [{ subscriptionId: SUB, state: 'Enabled' }] } },
      { match: '/resourcegroups?', body: { value: [{ name: 'rg-prod' }, { name: 'rg-dev' }] } },
      { match: '/permissions?', body: { value: [{ actions: ['*'] }] } },
    ]);

    const out = await port().discover('oeng', 'acc-1');

    expect(out.subscriptionId).toBe(SUB);
    expect(out.visibleResourceGroups).toEqual(['rg-prod', 'rg-dev']);
    expect(out.signerCanAssignRoles).toBe(true);
    // Every call carries it — a read that silently went unauthenticated would come back empty and look like a
    // customer with nothing in their cloud.
    for (const c of calls) expect(c.auth).toBe(`Bearer ${TOKEN}`);
  });

  it('ignores DISABLED subscriptions rather than offering one that cannot be used', async () => {
    stubFetch([
      { match: '/subscriptions?', body: { value: [
        { subscriptionId: 'dead-one', state: 'Disabled' },
        { subscriptionId: SUB, state: 'Enabled' },
      ] } },
      { match: '/resourcegroups?', body: { value: [] } },
      { match: '/permissions?', body: { value: [] } },
    ]);
    expect((await port().discover('oeng', 'acc-1')).subscriptionId).toBe(SUB);
  });

  it('refuses when the administrator can see no enabled subscription', async () => {
    stubFetch([{ match: '/subscriptions?', body: { value: [{ subscriptionId: 'x', state: 'Disabled' }] } }]);
    await expect(port().discover('oeng', 'acc-1')).rejects.toThrow(/no enabled subscription/);
  });

  it('refuses malformed pages instead of recording an empty inventory', async () => {
    stubFetch([
      { match: '/subscriptions?', body: { value: [{ subscriptionId: SUB, state: 'Enabled' }] } },
      { match: '/resourcegroups?', body: {} },
      { match: '/permissions?', body: {} },
    ]);
    await expect(port().discover('oeng', 'acc-1')).rejects.toThrow(/invalid page/);
  });
});

describe('whether the signer can assign roles is ASKED, and an unanswerable question means no', () => {
  const withPermissions = (route: { status?: number; body?: unknown; throws?: Error }) => stubFetch([
    { match: '/subscriptions?', body: { value: [{ subscriptionId: SUB, state: 'Enabled' }] } },
    { match: '/resourcegroups?', body: { value: [] } },
    { match: '/permissions?', ...route },
  ]);

  it('requires definition and assignment writes for the custom-role flow', async () => {
    withPermissions({ body: { value: [{ actions: ['Microsoft.Authorization/roleAssignments/write', 'Microsoft.Authorization/roleDefinitions/write'] }] } });
    expect((await port().discover('o', 'a')).signerCanAssignRoles).toBe(true);
  });

  it.each(['roleAssignments', 'roleDefinitions'])('does not promise a custom-role grant with only %s/write', async resource => {
    withPermissions({ body: { value: [{ actions: [`Microsoft.Authorization/${resource}/write`] }] } });
    expect((await port().discover('o', 'a')).signerCanAssignRoles).toBe(false);
  });

  it('rejects Contributor-style wildcard grants that exclude Authorization writes', async () => {
    withPermissions({ body: { value: [{ actions: ['*'], notActions: ['Microsoft.Authorization/*/Write'] }] } });
    expect(await port().discover('o', 'a')).toMatchObject({ signerCanAssignRoles: false, grantPermissionStatus: 'admin-required' });
  });

  it('combines independent roles without treating NotActions as a global deny', async () => {
    withPermissions({ body: { value: [
      { actions: ['*'], notActions: ['Microsoft.Authorization/*/Write'] },
      { actions: ['microsoft.authorization/roledefinitions/WRITE'] },
      { actions: ['Microsoft.Authorization/roleAssignments/write'] },
    ] } });
    expect((await port().discover('o', 'a')).signerCanAssignRoles).toBe(true);
  });

  it('reads all permission pages before resolving the required grant actions', async () => {
    stubFetch([
      { match: '/subscriptions?', body: { value: [{ subscriptionId: SUB, state: 'Enabled' }] } },
      { match: '/resourcegroups?', body: { value: [] } },
      { match: '/permissions?api-version', body: { value: [{ actions: ['Microsoft.Authorization/roleDefinitions/write'] }],
        nextLink: `https://management.azure.com/subscriptions/${SUB}/providers/Microsoft.Authorization/permissions?next=2` } },
      { match: '/permissions?next=2', body: { value: [{ actions: ['Microsoft.Authorization/roleAssignments/write'] }] } },
    ]);
    expect((await port().discover('o', 'a')).signerCanAssignRoles).toBe(true);
  });

  it('does not infer grant rights from data-plane actions', async () => {
    withPermissions({ body: { value: [{ dataActions: ['*'] }] } });
    expect((await port().discover('o', 'a')).signerCanAssignRoles).toBe(false);
  });

  it('recognises a wildcard that contains it', async () => {
    withPermissions({ body: { value: [{ actions: ['Microsoft.Authorization/*'] }] } });
    expect((await port().discover('o', 'a')).signerCanAssignRoles).toBe(true);
  });

  it('says NO for a reader, rather than promising a grant that would be refused', async () => {
    withPermissions({ body: { value: [{ actions: ['Microsoft.Compute/*/read'] }] } });
    expect((await port().discover('o', 'a')).signerCanAssignRoles).toBe(false);
  });

  it('says NO when the question itself fails — the handoff is longer, a dead end is worse', async () => {
    withPermissions({ throws: new Error('network down') });
    expect(await port().discover('o', 'a')).toMatchObject({ signerCanAssignRoles: false, grantPermissionStatus: 'unknown' });
    withPermissions({ status: 403 });
    expect((await port().discover('o', 'a')).signerCanAssignRoles).toBe(false);
  });

  it.each([[], [null], [{ actions: '*', notActions: [] }], [{ actions: ['*'], notActions: [null] }]].map(value => ({ value })))('leaves empty or malformed permissions unknown: $value', async ({ value }) => {
    withPermissions({ body: { value } });
    expect(await port().discover('o', 'a')).toMatchObject({ signerCanAssignRoles: false, grantPermissionStatus: 'unknown' });
  });
});

describe('failures are classified, never echoed', () => {
  it('names an EXPIRED authorisation distinctly — it is recoverable, not a broken setup', async () => {
    stubFetch([{ match: '/subscriptions?', status: 401, body: { error: { message: 'token expired' } } }]);
    await expect(port().discover('o', 'a')).rejects.toThrow(/authorisation has expired/);
  });

  it('names a permission problem distinctly from a server problem', async () => {
    stubFetch([{ match: '/subscriptions?', status: 403, body: {} }]);
    await expect(port().discover('o', 'a')).rejects.toThrow(/does not have permission/);
    stubFetch([{ match: '/subscriptions?', status: 500, body: {} }]);
    await expect(port().discover('o', 'a')).rejects.toThrow(/refused the read \(500\)/);
  });

  it('reports a transport failure by KIND, never by message', async () => {
    // A fetch error's text carries the URL and whatever the far end put in it, and this string reaches a log a
    // token must never reach.
    stubFetch([{ match: '/subscriptions?', throws: Object.assign(new Error('connect ECONNREFUSED 1.2.3.4:443'), { name: 'TypeError' }) }]);
    const err = await port().discover('o', 'a').catch((e: Error) => e);
    expect((err as Error).message).toBe('could not reach Azure (failed)');
    expect((err as Error).message).not.toContain('1.2.3.4');
  });

  it('distinguishes a timeout, which is what an operator most often needs to know', async () => {
    stubFetch([{ match: '/subscriptions?', throws: Object.assign(new Error('x'), { name: 'TimeoutError' }) }]);
    await expect(port().discover('o', 'a')).rejects.toThrow(/timed out/);
  });
});

describe('GRANT-1 W3 — provider registration: a short, fenced, reconciled step after the roles', () => {
  const RG = `/subscriptions/${SUB}/resourceGroups/rg-prod`;
  beforeEach(() => { process.env.ALLOW_LIVE_ROLE_GRANT = 'true'; });
  afterEach(() => { delete process.env.ALLOW_LIVE_ROLE_GRANT; });
  const step = (over: Partial<ExpressProviderStep> = {}) => {
    const journal: Array<{ entry: ExpressProviderJournalEntryV1; before: boolean }> = [];
    return { journal, step: { namespaces: ['Microsoft.Compute', 'Microsoft.Network'], leaseUntil: new Date(Date.now() + 120_000), prior: {},
      checkpoint: async (entry: ExpressProviderJournalEntryV1, before: boolean) => { journal.push({ entry, before }); }, ...over } as ExpressProviderStep };
  };
  const posts = (calls: Array<{ url: string; method?: string }>) => calls.filter(c => c.method === 'POST').map(c => c.url.split('/providers/')[1].split('/')[0]);

  it('registers a NotRegistered namespace with the administrator token, after a fenced checkpoint; skips a Registered one', async () => {
    const { calls } = stubFetchForGrant(RG, { providers: { 'Microsoft.Compute': {}, 'Microsoft.Network': { state: 'Registered' } } });
    const { journal, step: s } = step();
    const ev = await port().grant('o1', 'a1', RG, undefined, s);
    expect(posts(calls)).toEqual(['Microsoft.Compute']);
    expect(calls.find(c => c.method === 'POST')!.auth).toBe(`Bearer ${TOKEN}`);
    // the checkpoint BEFORE the dispatch is the fenced one
    const computeEntries = journal.filter(j => j.entry.namespace === 'Microsoft.Compute');
    expect(computeEntries.map(j => [j.before, j.entry.dispatch])).toEqual([[true, 'none'], [false, 'sent']]);
    // R7A-B3: the fenced step says a request is about to go out, so a history that ends there reads "may have been sent"
    expect(computeEntries.map(j => j.entry.stage)).toEqual(['before-dispatch', undefined]);
    expect(ev.providers).toEqual(expect.arrayContaining([
      expect.objectContaining({ namespace: 'Microsoft.Compute', outcome: 'registering', dispatch: 'sent' }),
      expect.objectContaining({ namespace: 'Microsoft.Network', outcome: 'registered', dispatch: 'none' }),
    ]));
  });

  it('an unreadable state (403 on the read) sends nothing and reads "status unavailable", never "not registered"', async () => {
    const { calls } = stubFetchForGrant(RG, { providers: { 'Microsoft.Compute': { readStatus: 403 }, 'Microsoft.Network': { state: 'Registered' } } });
    const ev = await port().grant('o1', 'a1', RG, undefined, step().step);
    expect(posts(calls)).toEqual([]);
    expect(ev.providers!.find(p => p.namespace === 'Microsoft.Compute')).toMatchObject({ observedState: 'unreadable', outcome: 'unavailable', dispatch: 'none' });
  });

  it.each([
    [403, 'refused-forbidden'], [401, 'refused-unauthorized'], [409, 'conflict'], [503, 'unavailable'],
  ] as const)('a register answer %i is recorded as %s', async (status, outcome) => {
    stubFetchForGrant(RG, { providers: { 'Microsoft.Compute': { postStatus: status, postBody: {} }, 'Microsoft.Network': { state: 'Registered' } } });
    const ev = await port().grant('o1', 'a1', RG, undefined, step().step);
    expect(ev.providers!.find(p => p.namespace === 'Microsoft.Compute')).toMatchObject({ outcome, dispatch: 'sent' });
  });

  it('a 429 keeps the provider deadline, as an absolute time and unshortened (HTTP-date form)', async () => {
    stubFetchForGrant(RG, { providers: { 'Microsoft.Compute': { postStatus: 429, postBody: {}, postRetryAfter: 'Fri, 09 Oct 2026 09:00:00 GMT' }, 'Microsoft.Network': { state: 'Registered' } } });
    const ev = await port().grant('o1', 'a1', RG, undefined, step().step);
    expect(ev.providers!.find(p => p.namespace === 'Microsoft.Compute')).toMatchObject({ outcome: 'throttled', retryNotBefore: '2026-10-09T09:00:00.000Z' });
  });

  it('a lost answer is "sent, outcome unknown" — it may have been accepted', async () => {
    stubFetchForGrant(RG, { providers: { 'Microsoft.Compute': { postThrows: true }, 'Microsoft.Network': { state: 'Registered' } } });
    const ev = await port().grant('o1', 'a1', RG, undefined, step().step);
    expect(ev.providers!.find(p => p.namespace === 'Microsoft.Compute')).toMatchObject({ dispatch: 'sent-outcome-unknown', outcome: 'unknown' });
  });

  it('honours an unexpired retryNotBefore from an earlier attempt: no POST', async () => {
    const { calls } = stubFetchForGrant(RG, { providers: { 'Microsoft.Compute': {}, 'Microsoft.Network': { state: 'Registered' } } });
    const later = new Date(Date.now() + 3_600_000).toISOString();
    const ev = await port().grant('o1', 'a1', RG, undefined, step({ prior: { 'Microsoft.Compute': { namespace: 'Microsoft.Compute', subscriptionId: SUB,
      observedState: 'NotRegistered', outcome: 'throttled', dispatch: 'sent', observedAt: '', observedBy: 'administrator', retryNotBefore: later } } }).step);
    expect(posts(calls)).toEqual([]);
    expect(ev.providers!.find(p => p.namespace === 'Microsoft.Compute')).toMatchObject({ outcome: 'throttled', retryNotBefore: later });
  });

  it('with too little lease left, defers instead of starting work that cannot finish', async () => {
    const { calls } = stubFetchForGrant(RG, { providers: { 'Microsoft.Compute': {}, 'Microsoft.Network': {} } });
    const ev = await port().grant('o1', 'a1', RG, undefined, step({ leaseUntil: new Date(Date.now() + 20_000) }).step);
    expect(posts(calls)).toEqual([]);
    expect(ev.providers!.map(p => p.outcome)).toEqual(['deferred', 'deferred']);
  });

  it('a SLOW fenced checkpoint cannot carry the POST past the absolute deadline (remainder re-derived after it)', async () => {
    const { calls } = stubFetchForGrant(RG, { providers: { 'Microsoft.Compute': {}, 'Microsoft.Network': { state: 'Registered' } } });
    const realNow = Date.now; let skew = 0;
    const spy = jest.spyOn(Date, 'now').mockImplementation(() => realNow() + skew);
    try {
      const { journal, step: s } = step({ checkpoint: async (entry, before) => { if (before) skew = 21_000; journal.push({ entry, before }); } });
      const ev = await port().grant('o1', 'a1', RG, undefined, s);
      expect(posts(calls)).toEqual([]);
      expect(ev.providers!.find(p => p.namespace === 'Microsoft.Compute')).toMatchObject({ outcome: 'deferred', dispatch: 'none' });
      // R19A-B1: past the deadline, the known-not-sent record still gets its floor, so the fenced step is settled
      const compute = journal.filter(j => j.entry.namespace === 'Microsoft.Compute').map(j => j.entry);
      expect(compute.map(e => e.stage)).toEqual(['before-dispatch', 'not-dispatched']);
      expect(providerUncertain(providerEvidenceOf(null, compute)[0])).toBe(false);
    } finally { spy.mockRestore(); }
  });

  it('R19A-B1: a fenced checkpoint that TIMES OUT (it may have landed) is settled as known-not-sent; nothing is sent', async () => {
    const { calls } = stubFetchForGrant(RG, { providers: { 'Microsoft.Compute': {}, 'Microsoft.Network': {} } });
    const landed: ExpressProviderJournalEntryV1[] = [];
    const s = step({ checkpoint: async (entry, before) => {
      landed.push(entry); // the write lands …
      if (before) throw new ProviderStepDeadline(); // … but its answer comes too late
    } }).step;
    const ev = await port().grant('o1', 'a1', RG, undefined, s);
    expect(posts(calls)).toEqual([]);
    expect(ev.providers!.map(p => p.outcome)).toEqual(['deferred', 'deferred']);
    const compute = landed.filter(e => e.namespace === 'Microsoft.Compute');
    expect(compute.map(e => e.stage)).toEqual(['before-dispatch', 'not-dispatched']);
    expect(providerUncertain(providerEvidenceOf(null, compute)[0])).toBe(false);
  });

  it('R21A-D2: a fenced write SENT and failed otherwise (it may have landed) is settled too; nothing is sent', async () => {
    const { calls } = stubFetchForGrant(RG, { providers: { 'Microsoft.Compute': {}, 'Microsoft.Network': {} } });
    const landed: ExpressProviderJournalEntryV1[] = [];
    const s = step({ checkpoint: async (entry, before) => {
      landed.push(entry);
      if (before) throw new ProviderCheckpointUncertain('MongoNetworkError'); // the write went out; its answer did not come back
    } }).step;
    await port().grant('o1', 'a1', RG, undefined, s);
    expect(posts(calls)).toEqual([]);
    const compute = landed.filter(e => e.namespace === 'Microsoft.Compute');
    expect(compute.map(e => e.stage)).toEqual(['before-dispatch', 'not-dispatched']);
  });

  it('... while a fenced step that was never attempted (no time left) writes no settling record', async () => {
    const { calls } = stubFetchForGrant(RG, { providers: { 'Microsoft.Compute': {}, 'Microsoft.Network': {} } });
    const landed: ExpressProviderJournalEntryV1[] = [];
    const ev = await port().grant('o1', 'a1', RG, undefined, step({ leaseUntil: new Date(Date.now() + 20_000), checkpoint: async (e) => { landed.push(e); } }).step);
    expect(posts(calls)).toEqual([]);
    expect(ev.providers!.map(p => p.outcome)).toEqual(['deferred', 'deferred']);
    expect(landed.some(e => e.stage)).toBe(false);
  });

  describe('build review R6A1-B3 — the deadline bounds the CHECKPOINTS, not only the reads and the POST', () => {
    /** A checkpoint that takes `ms`, enforced the way the service does it: past its budget it ends with ProviderStepDeadline. */
    const slowCheckpoint = (ms: number, advance: (by: number) => void, budgets: Array<{ before: boolean; budget: number | undefined; dispatch: string }>) =>
      async (entry: ExpressProviderJournalEntryV1, before: boolean, budget?: number) => {
        budgets.push({ before, budget, dispatch: entry.dispatch });
        if (budget === undefined) throw new Error('every checkpoint must be given a budget');
        if (ms > budget) { advance(budget); throw new ProviderStepDeadline(); }
        advance(ms);
      };

    it('30-second checkpoints cannot hold the step past its 20-second deadline: the journal closes and nothing is sent', async () => {
      const { calls } = stubFetchForGrant(RG, { providers: { 'Microsoft.Compute': {}, 'Microsoft.Network': {} } });
      const realNow = Date.now; let skew = 0;
      const spy = jest.spyOn(Date, 'now').mockImplementation(() => realNow() + skew);
      try {
        const budgets: Array<{ before: boolean; budget: number | undefined; dispatch: string }> = [];
        const ev = await port().grant('o1', 'a1', RG, undefined, step({ checkpoint: slowCheckpoint(30_000, (by) => { skew += by; }, budgets) }).step);
        expect(posts(calls)).toEqual([]);
        expect(ev.providers!.map(p => p.outcome)).toEqual(['deferred', 'deferred']);
        // the reviewer's run consumed 90 s against a 20 s budget; now at most the deadline plus one settling floor
        expect(skew).toBeLessThanOrEqual(20_000 + 3_000);
        expect(budgets.every(b => b.budget! <= 20_000)).toBe(true);
        // once a record missed its budget, the only further write is the settling record for that same fenced step
        // (R19A-B1: it may have landed, so it is settled as known-not-sent); the next namespace is not even attempted
        expect(budgets.map(b => b.before)).toEqual([true, false]);
      } finally { spy.mockRestore(); }
    });

    it('the record of a request ALREADY SENT gets its own small floor past the deadline, so a dispatch is never hidden', async () => {
      const { calls, impl } = stubFetchForGrant(RG, { providers: { 'Microsoft.Compute': {}, 'Microsoft.Network': {} } });
      const realNow = Date.now; let skew = 0;
      const spy = jest.spyOn(Date, 'now').mockImplementation(() => realNow() + skew);
      const original = impl.getMockImplementation()!;
      // a slow answer, 1 s past the deadline (the real request carries an abort at the time left, so it cannot run far past)
      impl.mockImplementation(async (u, init) => { if (init?.method === 'POST') skew += 7_000; return original(u, init); });
      try {
        const budgets: Array<{ before: boolean; budget: number | undefined; dispatch: string }> = [];
        const ev = await port().grant('o1', 'a1', RG, undefined, step({ checkpoint: async (entry, before, budget) => {
          budgets.push({ before, budget, dispatch: entry.dispatch });
          if (before) skew = 14_000; // the fenced checkpoint leaves 6 s: enough to start the POST
        } }).step);
        expect(posts(calls)).toEqual(['Microsoft.Compute']);
        const sent = budgets.find(b => b.dispatch === 'sent')!;
        // past the deadline, but within the ABSOLUTE floor (deadline + 3 s, review R21A-D1) — and recorded. The test
        // runs on the real clock plus a skew, so a millisecond may pass between the deadline and the record: assert the
        // bound, not an exact value.
        expect(sent.budget).toBeGreaterThan(1_900);
        expect(sent.budget).toBeLessThanOrEqual(2_000);
        expect(ev.providers!.map(p => p.outcome)).toEqual(['registering', 'deferred']);
        // after the deadline, the deferral of the next namespace is not journaled at all
        expect(budgets.filter(b => b.dispatch === 'none' && !b.before)).toHaveLength(0);
      } finally { spy.mockRestore(); }
    });

    it('a fence refusal inside a budgeted checkpoint still stops the grant (it is not mistaken for a deadline)', async () => {
      const { calls } = stubFetchForGrant(RG, { providers: { 'Microsoft.Compute': {}, 'Microsoft.Network': {} } });
      await expect(port().grant('o1', 'a1', RG, undefined, step({ checkpoint: async (_e, before) => { if (before) throw new Error('another setup took over'); } }).step))
        .rejects.toThrow('another setup took over');
      expect(posts(calls)).toEqual([]);
    });
  });

  it('an unreadable 2xx answer keeps the READ as the last observation, with the read\'s own time', async () => {
    stubFetchForGrant(RG, { providers: { 'Microsoft.Compute': { postStatus: 202, postBody: {} }, 'Microsoft.Network': { state: 'Registered' } } });
    const { journal, step: s } = step();
    const ev = await port().grant('o1', 'a1', RG, undefined, s);
    const compute = ev.providers!.find(p => p.namespace === 'Microsoft.Compute')!;
    expect(compute).toMatchObject({ observedState: 'NotRegistered', outcome: 'malformed', dispatch: 'sent' });
    const planned = journal.find(j => j.entry.namespace === 'Microsoft.Compute' && j.before)!;
    expect(compute.observedAt).toBe(planned.entry.observedAt);
  });

  it('a 401 on the READ is the administrator sign-in expiring, with nothing sent', async () => {
    const { calls } = stubFetchForGrant(RG, { providers: { 'Microsoft.Compute': { readStatus: 401 }, 'Microsoft.Network': { state: 'Registered' } } });
    const ev = await port().grant('o1', 'a1', RG, undefined, step().step);
    expect(posts(calls)).toEqual([]);
    expect(ev.providers!.find(p => p.namespace === 'Microsoft.Compute')).toMatchObject({ outcome: 'refused-unauthorized', dispatch: 'none' });
  });

  it('a failed fenced checkpoint (cancellation, lost lease, superseded target) stops the dispatch', async () => {
    const { calls } = stubFetchForGrant(RG, { providers: { 'Microsoft.Compute': {}, 'Microsoft.Network': {} } });
    const { step: s } = step({ checkpoint: async (_e, before) => { if (before) throw new Error('another setup took over'); } });
    await expect(port().grant('o1', 'a1', RG, undefined, s)).rejects.toThrow('another setup took over');
    expect(posts(calls)).toEqual([]);
  });

  it('the gate closing mid-run refuses the register POST itself, and records that it was NOT sent', async () => {
    const { calls } = stubFetchForGrant(RG, { providers: { 'Microsoft.Compute': {}, 'Microsoft.Network': {} } });
    const { journal, step: s } = step({ checkpoint: async (entry, before) => { journal.push({ entry, before }); if (before) delete process.env.ALLOW_LIVE_ROLE_GRANT; } });
    await expect(port().grant('o1', 'a1', RG, undefined, s)).rejects.toThrow(/ALLOW_LIVE_ROLE_GRANT/);
    expect(posts(calls)).toEqual([]);
    // R18A1-B1: the fenced step is settled by a not-dispatched record, so recovery does not read "may have been sent"
    const entries = journal.map((j) => j.entry);
    expect(entries.map((e) => e.stage)).toEqual(['before-dispatch', 'not-dispatched']);
    const [folded] = providerEvidenceOf(null, entries);
    expect(providerUncertain(folded)).toBe(false);
  });

  it('never dispatches a register request with the gate off (the entry gate refuses the whole grant)', async () => {
    delete process.env.ALLOW_LIVE_ROLE_GRANT;
    const { impl } = stubFetchForGrant(RG, { providers: { 'Microsoft.Compute': {}, 'Microsoft.Network': {} } });
    await expect(port().grant('o1', 'a1', RG, undefined, step().step)).rejects.toThrow(/ALLOW_LIVE_ROLE_GRANT/);
    expect(impl).not.toHaveBeenCalled();
  });
});

describe('GRANT-1 W3 — discovery adds a provider ADVISORY that never blocks the grant', () => {
  it('reports each provider state and whether the signer may register it, separately from role rights', async () => {
    stubFetch([
      { match: '/subscriptions?', body: { value: [{ subscriptionId: SUB, state: 'Enabled' }] } },
      { match: '/resourcegroups?', body: { value: [{ name: 'rg-prod' }] } },
      { match: '/permissions?', body: { value: [{ actions: ['Microsoft.Authorization/roleAssignments/write', 'Microsoft.Authorization/roleDefinitions/write'] }] } },
      { match: '/providers/Microsoft.Compute?', body: { registrationState: 'NotRegistered' } },
      { match: '/providers/Microsoft.Network?', status: 403, body: {} },
    ]);
    const out = await port().discover('o', 'a');
    // may write roles, may NOT register — the grant is still allowed, and the advisory says so
    expect(out.grantPermissionStatus).toBe('ready');
    expect(out.providerRegistration).toEqual([
      { namespace: 'Microsoft.Compute', observedState: 'NotRegistered', mayRegister: 'no' },
      { namespace: 'Microsoft.Network', observedState: 'unreadable', mayRegister: 'no' },
    ]);
  });

  it('a Contributor-style wildcard may register (register/action is not an Authorization write)', async () => {
    stubFetch([
      { match: '/subscriptions?', body: { value: [{ subscriptionId: SUB, state: 'Enabled' }] } },
      { match: '/resourcegroups?', body: { value: [] } },
      { match: '/permissions?', body: { value: [{ actions: ['*'], notActions: ['Microsoft.Authorization/*/Write'] }] } },
      { match: '/providers/Microsoft.Compute?', body: { registrationState: 'NotRegistered' } },
      { match: '/providers/Microsoft.Network?', body: { registrationState: 'Registered' } },
    ]);
    const out = await port().discover('o', 'a');
    expect(out.grantPermissionStatus).toBe('admin-required');
    expect(out.providerRegistration!.map(p => p.mayRegister)).toEqual(['yes', 'yes']);
  });

  it('an unreadable permission list makes the advisory unknown, not "no"', async () => {
    stubFetch([
      { match: '/subscriptions?', body: { value: [{ subscriptionId: SUB, state: 'Enabled' }] } },
      { match: '/resourcegroups?', body: { value: [] } },
      { match: '/permissions?', status: 500, body: {} },
      { match: '/providers/Microsoft.', body: { registrationState: 'NotRegistered' } },
    ]);
    expect((await port().discover('o', 'a')).providerRegistration!.map(p => p.mayRegister)).toEqual(['unknown', 'unknown']);
  });
});

describe('the destination is validated, which this adapter did not do on its own', () => {
  /**
   * The repository's gate refused the first version of this file — "ARM bearer tokens are BUILT and SENT in
   * exactly one place" — and it was right about more than tidiness: that version attached the header itself and
   * validated nothing, so a URL pointing anywhere would have carried a customer administrator's token there.
   * Going through `armFetch` makes the destination check and the header one decision.
   */
  it('refuses to send the token to a non-ARM destination', async () => {
    stubFetch([{ match: 'evil.example', body: {} }]);
    const rogue = new EntraExpressArmPort(async () => TOKEN, async () => PRINCIPAL);
    // Reaching a non-ARM host is impossible through the sink; the call fails before any request is made.
    await expect(
      (rogue as unknown as { get: (u: string, t: string) => Promise<unknown> })
        .get('https://evil.example/subscriptions', TOKEN),
    ).rejects.toThrow();
  });
});

describe('the WRITE is built, and gated', () => {
  const RG_SCOPE = `/subscriptions/${SUB}/resourceGroups/rg-prod`;

  /**
   * The gate is env-driven and default OFF. Each test says explicitly which side of it it is on, because a test
   * that silently inherited an enabled gate would be writing to Azure on somebody's laptop.
   */
  afterEach(() => { delete process.env.ALLOW_LIVE_ROLE_GRANT; });

  it('REFUSES to write anything with the gate off — and reaches the network zero times', async () => {
    const { impl } = stubFetch([{ match: 'management.azure.com', body: {} }]);
    await expect(port().grant('o1', 'a1', RG_SCOPE)).rejects.toThrow(/ALLOW_LIVE_ROLE_GRANT/);
    // The checkpoint sits immediately before dispatch, so a refusal means nothing was sent — not that something
    // was sent and then regretted.
    expect(impl).not.toHaveBeenCalled();
  });

  it('the gate is not satisfied by a truthy-looking value', async () => {
    for (const v of ['1', 'yes', 'TRUE', 'true ']) {
      process.env.ALLOW_LIVE_ROLE_GRANT = v;
      const { impl } = stubFetch([{ match: 'management.azure.com', body: {} }]);
      await expect(port().grant('o1', 'a1', RG_SCOPE)).rejects.toThrow(/ALLOW_LIVE_ROLE_GRANT/);
      expect(impl).not.toHaveBeenCalled();
    }
  });

  describe('with the owner\'s per-run consent', () => {
    beforeEach(() => { process.env.ALLOW_LIVE_ROLE_GRANT = 'true'; });

    it.each([
      ['machine', 1, 'cancellation'], ['machine', 1, 'lease loss'],
      ['cost', 2, 'cancellation'], ['cost', 2, 'lease loss'],
    ] as const)('rechecks %s definition dispatch after %s lookup: %s', async (_role, target, reason) => {
      let missingDefinitions = 0;
      let fenced = false;
      const { calls } = stubFetchForGrant(RG_SCOPE, { onMissingDefinition: async () => {
        if (++missingDefinitions === target) fenced = true;
      } });
      await expect(port().grant('o1', 'a1', RG_SCOPE, async (_entry, beforeWrite) => {
        if (beforeWrite && fenced) throw new Error(reason);
      })).rejects.toThrow(reason);
      expect(calls.filter(c => c.method === 'PUT')).toHaveLength((target - 1) * 2);
    });

    it('writes the machine role at the chosen scope AND a cost role at the subscription', async () => {
      const { calls } = stubFetchForGrant(RG_SCOPE);
      const ev = await port().grant('o1', 'a1', RG_SCOPE);

      expect(ev.scope).toBe(RG_SCOPE);
      // The owner's `SCOPE=RG+SUB` answer, visible in the evidence rather than folded away: the cost grant is
      // wider, and the record says so.
      expect(ev.cost?.scope).toBe(`/subscriptions/${SUB}`);
      expect(ev.cost?.scope).not.toBe(RG_SCOPE);

      const puts = calls.filter((c) => c.method === 'PUT').map((c) => c.url);
      expect(puts.filter((u) => u.includes(`${RG_SCOPE}/providers`))).toHaveLength(2); // definition + assignment
      expect(puts.filter((u) => /\/subscriptions\/[^/]+\/providers/.test(u))).toHaveLength(2);
    });

    it('REFUSES a whole-subscription machine grant (owner answer SCOPE=RG) before any request', async () => {
      const subScope = `/subscriptions/${SUB}`;
      const { calls } = stubFetchForGrant(subScope);
      await expect(port().grant('o1', 'a1', subScope)).rejects.toBeInstanceOf(ExpressScopeRefused);
      expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(0);
    });

    it('names OUR principal, as a service principal — never the administrator doing the writing', async () => {
      // The administrator's token does the write; the access belongs to us. Confusing the two would grant the
      // customer's own administrator a role in their own subscription and authorise us nothing.
      const { calls } = stubFetchForGrant(RG_SCOPE);
      await port().grant('o1', 'a1', RG_SCOPE);
      const assignment = calls.find((c) => c.method === 'PUT' && c.url.includes('roleAssignments/'))!;
      const props = (assignment.body as { properties: Record<string, unknown> }).properties;
      expect(props.principalId).toBe(PRINCIPAL);
      expect(props.principalType).toBe('ServicePrincipal');
    });

    it('the role it authors carries no way to run code inside a machine', async () => {
      // `RUNCOMMAND=HAYIR` reaching the actual wire, not just the definition module's unit test.
      const { calls } = stubFetchForGrant(RG_SCOPE);
      await port().grant('o1', 'a1', RG_SCOPE);
      const actions = calls
        .filter((c) => c.method === 'PUT' && c.url.includes('roleDefinitions/'))
        .flatMap((c) => (c.body as { properties: { permissions: Array<{ actions: string[] }> } }).properties.permissions[0].actions);
      expect(actions).not.toContain('Microsoft.Compute/virtualMachines/runCommand/action');
      expect(actions.filter((a) => /extensions|runCommand/i.test(a))).toEqual([]);
    });

    it('never gives the role DEFINITION and the role ASSIGNMENT the same name', async () => {
      /**
       * Both ids come from the same digest helper, so this is worth pinning rather than reasoning about. The
       * definition's is derived with a fixed literal where a principal id would go, and a principal id is always
       * a GUID — but "always" is the kind of claim that stops being true quietly. If these ever collided, one PUT
       * would overwrite the other's object at the same ARM path.
       */
      const { calls } = stubFetchForGrant(RG_SCOPE);
      await port().grant('o1', 'a1', RG_SCOPE);
      const names = calls
        .filter((c) => c.method === 'PUT')
        .map((c) => c.url.split('?')[0].split('/').pop()!);
      expect(new Set(names).size).toBe(names.length); // four writes, four distinct names
    });

    it('is IDEMPOTENT: the same grant derives the same names, so a retry rewrites rather than duplicates', async () => {
      const a = stubFetchForGrant(RG_SCOPE);
      const first = await port().grant('o1', 'a1', RG_SCOPE);
      const b = stubFetchForGrant(RG_SCOPE);
      const second = await port().grant('o1', 'a1', RG_SCOPE);
      expect(second.assignmentId).toBe(first.assignmentId);
      expect(second.roleDefinitionId).toBe(first.roleDefinitionId);
      expect(b.calls.map((c) => c.url)).toEqual(a.calls.map((c) => c.url));
    });

    it('UPGRADE (AC4): keeps the v1 machine role and both older cost roles, writes ONLY v2 machine + v3 reader, retries read-only', async () => {
      const { calls, resources, protectedSnapshot, snapshotProtected } = stubStoredLegacyGrants();
      const adapter = port();
      const first = await adapter.grant('o1', 'a1', RG_SCOPE);
      expect(first).toMatchObject({
        roleDefinitionId: NEW_GRANT_IDS.machineDefinition,
        assignmentId: NEW_GRANT_IDS.machineAssignment.split('/').pop(),
        cost: { roleDefinitionId: NEW_GRANT_IDS.readerDefinition, assignmentId: NEW_GRANT_IDS.readerAssignment.split('/').pop(), scope: `/subscriptions/${SUB}` },
      });
      const writes = calls.filter(c => c.method !== 'GET');
      expect(writes.map(c => [c.method, c.path])).toEqual([
        ['PUT', NEW_GRANT_IDS.machineDefinition], ['PUT', NEW_GRANT_IDS.machineAssignment],
        ['PUT', NEW_GRANT_IDS.readerDefinition], ['PUT', NEW_GRANT_IDS.readerAssignment],
      ]);
      expect(writes[0].body).toMatchObject({ properties: { roleName: expressRoleDefinition(RG_SCOPE, 1).roleName,
        permissions: [{ actions: [...expressRoleDefinition(RG_SCOPE, 1).actions], notActions: [] }], assignableScopes: [RG_SCOPE] } });
      expect(writes[2].body).toMatchObject({ properties: { roleName: expressCostRoleDefinition(SUB, 1).roleName,
        permissions: [{ actions: [...expressCostRoleDefinition(SUB, 1).actions], notActions: [] }], assignableScopes: [`/subscriptions/${SUB}`] } });
      // Every new object is read after its write; a successful PUT alone cannot prove the grant.
      for (const write of writes) {
        expect(calls.slice(calls.indexOf(write) + 1).some(c => c.method === 'GET' && c.path === write.path)).toBe(true);
      }
      expect(snapshotProtected()).toEqual(protectedSnapshot); // v1 machine, legacy cost and cost reader v2 untouched
      expect(resources.size).toBe(10);

      const firstCallCount = calls.length;
      const second = await adapter.grant('o1', 'a1', RG_SCOPE);
      expect(second).toMatchObject({ roleDefinitionId: first.roleDefinitionId, assignmentId: first.assignmentId, cost: first.cost });
      const retryCalls = calls.slice(firstCallCount);
      expect(retryCalls.length).toBeGreaterThan(0);
      expect(retryCalls.every(c => c.method === 'GET')).toBe(true);
      expect(snapshotProtected()).toEqual(protectedSnapshot);
      expect(resources.size).toBe(10);
    });

    it('refuses a conflicting v3 reader definition without changing any existing grant', async () => {
      const { calls, resources, protectedSnapshot, snapshotProtected } = stubStoredLegacyGrants();
      const reader = expressCostRoleDefinition(SUB, 1);
      resources.set(NEW_GRANT_IDS.readerDefinition, storedDefinition({ ...reader, actions: [...reader.actions, 'Microsoft.Compute/virtualMachines/read'] }));
      await expect(port().grant('o1', 'a1', RG_SCOPE)).rejects.toMatchObject({ kind: 'refused', stage: 'role-definition' });
      expect(calls.filter(c => c.method !== 'GET').map(c => c.path)).toEqual([NEW_GRANT_IDS.machineDefinition, NEW_GRANT_IDS.machineAssignment]);
      expect(snapshotProtected()).toEqual(protectedSnapshot);
      expect(resources.has(NEW_GRANT_IDS.readerAssignment)).toBe(false);
    });

    it('refuses a v3 reader assignment belonging to another principal without overwriting it', async () => {
      const { resources, protectedSnapshot, snapshotProtected } = stubStoredLegacyGrants();
      const conflictingAssignment = { properties: { scope: `/subscriptions/${SUB}`,
        principalId: 'cccccccc-9999-9999-9999-999999999999', roleDefinitionId: NEW_GRANT_IDS.readerDefinition } };
      resources.set(NEW_GRANT_IDS.readerDefinition, storedDefinition(expressCostRoleDefinition(SUB, 1)));
      resources.set(NEW_GRANT_IDS.readerAssignment, conflictingAssignment);
      await expect(port().grant('o1', 'a1', RG_SCOPE)).rejects.toMatchObject({ kind: 'refused', stage: 'role-assignment' });
      expect(resources.get(NEW_GRANT_IDS.readerAssignment)).toEqual(conflictingAssignment);
      expect(snapshotProtected()).toEqual(protectedSnapshot);
    });

    it('treats "already exists" as SUCCESS — our own retry and a twice-run wizard produce it', async () => {
      const { calls } = stubFetchForGrant(RG_SCOPE, { assignmentStatus: 409, assignmentBody: { error: { code: 'RoleAssignmentExists' } } });
      await expect(port().grant('o1', 'a1', RG_SCOPE)).resolves.toMatchObject({ scope: RG_SCOPE });
      expect(calls.some((c) => c.method !== 'PUT')).toBe(true); // it still read the assignment back
    });

    it('REFUSES to report success when the read-back is a DIFFERENT assignment', async () => {
      // The dangerous shape: something else holds that name. Overwriting it would change a customer's access on a
      // guess, so the adapter stops instead.
      stubFetchForGrant(RG_SCOPE, { readBackPrincipal: 'cccccccc-9999-9999-9999-999999999999' });
      await expect(port().grant('o1', 'a1', RG_SCOPE)).rejects.toThrow(/did not match/);
    });

    it('REFUSES to report success when the read-back is empty', async () => {
      stubFetchForGrant(RG_SCOPE, { readBackEmpty: true });
      await expect(port().grant('o1', 'a1', RG_SCOPE)).rejects.toThrow(/did not match/);
    });

    it('names a permission failure as a REFUSAL, by kind — not by how the sentence is phrased', async () => {
      // The kind is what the caller classifies on. Asserting the prose is what let the old substring-matching
      // classifier be wrong: the message read fine and the customer was told the opposite of the truth.
      stubFetchForGrant(RG_SCOPE, { definitionStatus: 403 });
      const err = await port().grant('o1', 'a1', RG_SCOPE).then(() => null, (e: ExpressGrantError) => e);
      expect(err).toBeInstanceOf(ExpressGrantError);
      expect(err!.kind).toBe('refused');
      expect(err!.stage).toBe('role-definition'); // which step failed decides which remedy the customer is offered
    });

    it('carries Azure\'s own wait when it throttles, and says throttled rather than refused', async () => {
      stubFetchForGrant(RG_SCOPE, { definitionStatus: 429, retryAfter: '30' });
      const err = await port().grant('o1', 'a1', RG_SCOPE).then(() => null, (e: ExpressGrantError) => e);
      expect(err!.kind).toBe('throttled'); // a wait is not a no — reporting it as a refusal sends them nowhere useful
      expect(err!.message).toMatch(/slow down.*30s/); // Azure's own number, not one we invented
    });

    it('reports a transport failure by KIND, never echoing a message that quotes the URL', async () => {
      stubFetch([{ match: 'management.azure.com', throws: Object.assign(new Error(`refused ${TOKEN}`), { name: 'TimeoutError' }) }]);
      const err = await port().grant('o1', 'a1', RG_SCOPE).then(() => null, (e: Error) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err!.message).toMatch(/timed out/);
      expect(err!.message).not.toContain(TOKEN);
      expect((err as ExpressGrantError).kind).toBe('unreachable'); // nothing is known — never reported as a refusal
    });

  });
});

// Literal pre-upgrade identities prevent a production naming change from silently changing the seeded grants.
const NEW_GRANT_IDS = (() => {
  const rg = `/subscriptions/${SUB}/resourceGroups/rg-prod`, sub = `/subscriptions/${SUB}`;
  const machineDefinition = `${rg}/providers/Microsoft.Authorization/roleDefinitions/${assignmentIdFor(rg, 'role-definition', expressRoleDefinition(rg, 1).roleName)}`;
  const readerDefinition = `${sub}/providers/Microsoft.Authorization/roleDefinitions/${assignmentIdFor(sub, 'role-definition', expressCostRoleDefinition(SUB, 1).roleName)}`;
  return {
    machineDefinition, readerDefinition,
    machineAssignment: `${rg}/providers/Microsoft.Authorization/roleAssignments/${assignmentIdFor(rg, PRINCIPAL, machineDefinition)}`,
    readerAssignment: `${sub}/providers/Microsoft.Authorization/roleAssignments/${assignmentIdFor(sub, PRINCIPAL, readerDefinition)}`,
  };
})();

const LEGACY_GRANT_IDS = {
  machineDefinition: `/subscriptions/${SUB}/resourceGroups/rg-prod/providers/Microsoft.Authorization/roleDefinitions/4126ca6a-6441-de90-83bc-cdfbacc27d23`,
  machineAssignment: `/subscriptions/${SUB}/resourceGroups/rg-prod/providers/Microsoft.Authorization/roleAssignments/c6a3a748-fcf4-e672-f477-42041006ad62`,
  costDefinition: `/subscriptions/${SUB}/providers/Microsoft.Authorization/roleDefinitions/5dd673e9-eec9-d195-6c8f-5a163738ca5b`,
  costAssignment: `/subscriptions/${SUB}/providers/Microsoft.Authorization/roleAssignments/34804e33-d151-e66a-d060-28bdcd6cf336`,
  v2Definition: `/subscriptions/${SUB}/providers/Microsoft.Authorization/roleDefinitions/6761fd2b-4938-8674-3057-5820be784dca`,
  v2Assignment: `/subscriptions/${SUB}/providers/Microsoft.Authorization/roleAssignments/11925708-9352-18f7-4f34-c17b71be770f`,
};

function storedDefinition(spec: RoleDefinitionSpec) {
  return { properties: {
    roleName: spec.roleName,
    permissions: [{ actions: [...spec.actions], notActions: [...spec.notActions] }],
    assignableScopes: [...spec.assignableScopes],
  } };
}

/** Persistent fake ARM storage: preexisting objects survive both an upgrade and its retry. */
function stubStoredLegacyGrants() {
  const subScope = `/subscriptions/${SUB}`;
  const machineScope = `${subScope}/resourceGroups/rg-prod`;
  const resources = new Map<string, unknown>([
    [LEGACY_GRANT_IDS.machineDefinition, storedDefinition(expressRoleDefinitionV1(machineScope))],
    [LEGACY_GRANT_IDS.machineAssignment, { properties: {
      scope: machineScope, principalId: PRINCIPAL,
      // ARM canonicalizes RG-scoped custom-role IDs on assignment reads.
      roleDefinitionId: `${subScope}/providers/Microsoft.Authorization/roleDefinitions/4126ca6a-6441-de90-83bc-cdfbacc27d23`,
    } }],
    [LEGACY_GRANT_IDS.costDefinition, storedDefinition({
      roleName: 'Spot Gatekeeper cost reader 5a6a2e44', description: 'Legacy cost role',
      actions: ['Microsoft.CostManagement/query/action', 'Microsoft.Consumption/usageDetails/read', 'Microsoft.Compute/locations/usages/read'],
      notActions: [], assignableScopes: [subScope],
    })],
    [LEGACY_GRANT_IDS.costAssignment, { properties: {
      scope: subScope, principalId: PRINCIPAL, roleDefinitionId: LEGACY_GRANT_IDS.costDefinition,
    } }],
    // Manifest v1's cost reader v2 role, as an account connected before GRANT-1 holds it.
    [LEGACY_GRANT_IDS.v2Definition, storedDefinition(expressCostRoleDefinitionV1(SUB))],
    [LEGACY_GRANT_IDS.v2Assignment, { properties: { scope: subScope, principalId: PRINCIPAL, roleDefinitionId: LEGACY_GRANT_IDS.v2Definition } }],
  ]);
  const protectedPaths = [...resources.keys()];
  const snapshotProtected = () => JSON.stringify(protectedPaths.map(path => [path, resources.get(path)]));
  const protectedSnapshot = snapshotProtected();
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  const impl = jest.fn(async (url: string | URL, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ method, path, body });
    const reply = (status: number, payload: unknown) => ({
      ok: status < 400, status, headers: new Headers(), json: async () => JSON.parse(JSON.stringify(payload)),
    } as unknown as Response);
    if (method === 'GET') return resources.has(path) ? reply(200, resources.get(path)) : reply(404, {});
    if (method === 'PUT') {
      const stored = JSON.parse(JSON.stringify(body));
      if (path.includes('/roleAssignments/')) stored.properties.scope = path.split('/providers/')[0];
      resources.set(path, stored);
      return reply(201, {});
    }
    throw new Error(`unexpected test ARM method: ${method}`);
  });
  (globalThis as { fetch: unknown }).fetch = impl;
  return { calls, resources, protectedSnapshot, snapshotProtected };
}

/**
 * A stub covering every route one grant touches, with single knobs for the failure each test is about. Written as
 * one helper because the alternative — a bespoke route list per test — is where a stub quietly stops resembling
 * the real sequence.
 */
function stubFetchForGrant(scope: string, opts: {
  definitionStatus?: number;
  assignmentStatus?: number;
  assignmentBody?: unknown;
  readBackPrincipal?: string;
  readBackEmpty?: boolean;
  retryAfter?: string;
  onMissingDefinition?: () => Promise<void>;
  /** GRANT-1 W3: per-namespace provider behaviour. Absent = the provider route is unstubbed (throws). */
  providers?: Record<string, { state?: string; readStatus?: number; postStatus?: number; postBody?: unknown; postThrows?: boolean; postRetryAfter?: string }>;
} = {}) {
  const calls: Array<{ url: string; auth: string | undefined; method?: string; body?: unknown }> = [];
  const impl = jest.fn(async (url: string | URL, init?: { headers?: unknown; method?: string; body?: string }) => {
    const u = String(url);
    const h = init?.headers;
    const auth = h instanceof Headers ? h.get('authorization') ?? undefined : (h as Record<string, string> | undefined)?.authorization;
    const body = init?.body ? JSON.parse(init.body) : undefined;
    calls.push({ url: u, auth, method: init?.method, body });

    const respond = (status: number, payload: unknown) => ({
      ok: status < 400,
      status,
      json: async () => payload,
      headers: new Headers(opts.retryAfter ? { 'retry-after': opts.retryAfter } : {}),
    } as unknown as Response);

    if (u.includes('roleDefinitions/')) {
      if(init?.method === 'PUT')return respond(opts.definitionStatus??201,{});
      const put=calls.find(c=>c.method==='PUT'&&c.url===u);
      if (!put) await opts.onMissingDefinition?.();
      return put?respond(200,put.body):respond(404,{});
    }
    if (u.includes('roleAssignments/')) {
      if (init?.method === 'PUT') return respond(opts.assignmentStatus ?? 201, opts.assignmentBody ?? {});
      if(!calls.some(c=>c.method==='PUT'&&c.url===u))return respond(404,{});
      // ARM canonicalizes custom role-definition IDs to subscription scope, even for RG grants.
      if (opts.readBackEmpty) return respond(200, {});
      const put = calls.find((c) => c.method === 'PUT' && c.url.split('?')[0] === u.split('?')[0]);
      const props = (put?.body as { properties?: Record<string, unknown> } | undefined)?.properties ?? {};
      return respond(200, {
        properties: {
          scope: u.split('/providers/')[0].replace('https://management.azure.com', ''),
          principalId: opts.readBackPrincipal ?? props.principalId,
          roleDefinitionId: typeof props.roleDefinitionId === 'string'
            ? props.roleDefinitionId.replace(/\/resourceGroups\/[^/]+(?=\/providers\/Microsoft\.Authorization\/roleDefinitions\/)/i, '')
            : props.roleDefinitionId,
        },
      });
    }
    const provider = /\/providers\/(Microsoft\.[A-Za-z]+)(\/register)?\?/.exec(u);
    if (provider && opts.providers?.[provider[1]]) {
      const p = opts.providers[provider[1]];
      if (provider[2]) {
        if (p.postThrows) throw Object.assign(new Error('socket hang up'), { name: 'TimeoutError' });
        return { ok: (p.postStatus ?? 200) < 400, status: p.postStatus ?? 200, json: async () => p.postBody ?? { registrationState: 'Registering' },
          headers: new Headers(p.postRetryAfter ? { 'retry-after': p.postRetryAfter } : {}) } as unknown as Response;
      }
      return respond(p.readStatus ?? 200, { registrationState: p.state ?? 'NotRegistered' });
    }
    throw new Error(`unstubbed URL in test: ${u}`);
  });
  (globalThis as { fetch: unknown }).fetch = impl;
  return { calls, impl };
}
