import { parseCostQuery, buildQueryBody, monthWindow, CostManagementService } from './cost-management.service';

describe('buildQueryBody — managedBy + per-org spotOrg filter (multi-tenant billed isolation)', () => {
  const filterOf = (b: ReturnType<typeof buildQueryBody>) => (b.dataset as { filter?: unknown }).filter;
  it('managed-only (no org nonce) filters by managedBy alone — single-tenant behavior preserved', () => {
    expect(filterOf(buildQueryBody(true))).toEqual({ tags: { name: 'managedBy', operator: 'In', values: ['spot-gatekeeper', 'idlezero'] } });
  });
  it('with an org nonce, ANDs managedBy + spotOrg so a shared subscription is restricted to this org', () => {
    const f = filterOf(buildQueryBody(true, 'naaaaaaaaaaaaaaaaaaaaaaaa')) as { and: unknown[] };
    expect(f.and).toEqual([
      { tags: { name: 'managedBy', operator: 'In', values: ['spot-gatekeeper'] } },
      { tags: { name: 'spotOrg', operator: 'In', values: ['naaaaaaaaaaaaaaaaaaaaaaaa'] } },
    ]);
  });
  it('whole-subscription total (managedOnly=false, no nonce) has no tag filter', () => {
    expect(filterOf(buildQueryBody(false))).toBeUndefined();
  });
  it('MonthToDate by default (no month) — the current-month partial figure', () => {
    const b = buildQueryBody(true) as { timeframe: string; timePeriod?: unknown };
    expect(b.timeframe).toBe('MonthToDate');
    expect(b.timePeriod).toBeUndefined();
  });
  it('a month switches to a Custom timeframe bounded to that COMPLETE month (the closed-month finalizer path)', () => {
    const b = buildQueryBody(true, 'naaaaaaaaaaaaaaaaaaaaaaaa', '2026-06') as { timeframe: string; timePeriod: { from: string; to: string } };
    expect(b.timeframe).toBe('Custom');
    expect(b.timePeriod).toEqual({ from: '2026-06-01T00:00:00.000Z', to: '2026-06-30T23:59:59.999Z' });
    // isolation is preserved: the managedBy + spotOrg filter still applies to the custom-window query
    expect(filterOf(b as ReturnType<typeof buildQueryBody>)).toMatchObject({ and: expect.any(Array) });
  });
});

describe('monthWindow (pure UTC month bounds)', () => {
  it('bounds a normal month first→last instant', () => {
    expect(monthWindow('2026-02')).toEqual({ from: '2026-02-01T00:00:00.000Z', to: '2026-02-28T23:59:59.999Z' }); // 2026 not a leap year
  });
  it('handles a 31-day month and December (year end)', () => {
    expect(monthWindow('2026-12')).toEqual({ from: '2026-12-01T00:00:00.000Z', to: '2026-12-31T23:59:59.999Z' });
  });
});

describe('parseCostQuery', () => {
  it('parses cost + currency from a granularity:None response', () => {
    const body = {
      properties: {
        columns: [{ name: 'Cost' }, { name: 'Currency' }],
        rows: [[48.1234, 'USD']],
      },
    };
    expect(parseCostQuery(body)).toEqual({ actual: 48.12, currency: 'USD' });
  });

  it('handles PreTaxCost column naming and column reordering', () => {
    const body = {
      properties: {
        columns: [{ name: 'Currency' }, { name: 'PreTaxCost' }],
        rows: [['EUR', 10.5]],
      },
    };
    expect(parseCostQuery(body)).toEqual({ actual: 10.5, currency: 'EUR' });
  });

  it('returns null on empty rows or a missing cost column', () => {
    expect(parseCostQuery({ properties: { columns: [{ name: 'Cost' }], rows: [] } })).toBeNull();
    expect(parseCostQuery({ properties: { columns: [{ name: 'Currency' }], rows: [['USD']] } })).toBeNull();
    expect(parseCostQuery({})).toBeNull();
  });

  it('defaults currency to USD when no currency column', () => {
    const body = { properties: { columns: [{ name: 'Cost' }], rows: [[5]] } };
    expect(parseCostQuery(body)).toEqual({ actual: 5, currency: 'USD' });
  });

  it('handles a CostUSD-named column', () => {
    const body = { properties: { columns: [{ name: 'CostUSD' }, { name: 'Currency' }], rows: [[7.5, 'USD']] } };
    expect(parseCostQuery(body)).toEqual({ actual: 7.5, currency: 'USD' });
  });

  it('falls back to the first Number column when the name is unrecognised', () => {
    const body = {
      properties: { columns: [{ name: 'Weird', type: 'Number' }, { name: 'Currency', type: 'String' }], rows: [[3.25, 'GBP']] },
    };
    expect(parseCostQuery(body)).toEqual({ actual: 3.25, currency: 'GBP' });
  });
});

describe('CostManagementService', () => {
  function svcWith(token: () => Promise<string>, fetchImpl: jest.Mock) {
    const azure = { getManagementToken: jest.fn(token) };
    global.fetch = fetchImpl as never;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { svc: new CostManagementService(azure as any), azure };
  }
  const ref = { subscriptionId: 'sub-1', tenantId: 't', source: 'sp' as const };

  afterEach(() => jest.restoreAllMocks());

  it('fetches + parses + caches (one call for repeated reads)', async () => {
    const fetchMock = jest.fn(async () => ({
      ok: true,
      json: async () => ({ properties: { columns: [{ name: 'Cost' }, { name: 'Currency' }], rows: [[12.5, 'USD']] } }),
    })) as jest.Mock;
    const { svc } = svcWith(async () => 'tok', fetchMock);

    expect(await svc.monthToDate(ref)).toEqual({ status: 'ok', actual: 12.5, currency: 'USD' });
    expect(await svc.monthToDate(ref)).toEqual({ status: 'ok', actual: 12.5, currency: 'USD' });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const init = fetchMock.mock.calls[0][1] as RequestInit;
    // The token is attached by `armFetch` now (2026-08-29), so it arrives as a `Headers` instance rather than a
    // plain object. Same fact asserted: this query carries the caller's token.
    expect(new Headers(init.headers as never).get('authorization')).toBe('Bearer tok');
    expect(init.body).toContain('spot-gatekeeper');
  });

  it('billedForMonth: a Custom-timeframe query for a closed month, cached SEPARATELY from that month\'s MonthToDate', async () => {
    const okRes = { ok: true, json: async () => ({ properties: { columns: [{ name: 'Cost' }, { name: 'Currency' }], rows: [[321.0, 'USD']] } }) };
    const fetchMock = jest.fn(async () => okRes) as jest.Mock;
    const { svc } = svcWith(async () => 'tok', fetchMock);

    expect(await svc.billedForMonth(ref, '2026-06', 'n0123456789abcdef01234567')).toEqual({ status: 'ok', actual: 321, currency: 'USD' });
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.timeframe).toBe('Custom');
    expect(body.timePeriod).toEqual({ from: '2026-06-01T00:00:00.000Z', to: '2026-06-30T23:59:59.999Z' });
    expect(fetchMock.mock.calls[0][1].body).toContain('n0123456789abcdef01234567'); // org-isolated

    // a MonthToDate read of the SAME month must NOT be served from the finalizer cache entry (distinct key → refetch)
    await svc.monthToDate(ref, 'n0123456789abcdef01234567');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).timeframe).toBe('MonthToDate');

    // fresh:true bypasses the cache (a finalization must reflect the live truth)
    await svc.billedForMonth(ref, '2026-06', 'n0123456789abcdef01234567', { fresh: true });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('empty rows → a genuine $0 (status ok, not unavailable)', async () => {
    const fetchMock = jest.fn(async () => ({ ok: true, json: async () => ({ properties: { columns: [], rows: [] } }) })) as jest.Mock;
    const { svc } = svcWith(async () => 'tok', fetchMock);
    expect(await svc.monthToDate(ref)).toEqual({ status: 'ok', actual: 0, currency: '' });
  });

  it('403 → forbidden (distinct from a transient failure)', async () => {
    const fetchMock = jest.fn(async () => ({ ok: false, status: 403, json: async () => ({}) })) as jest.Mock;
    const { svc } = svcWith(async () => 'tok', fetchMock);
    expect(await svc.monthToDate(ref)).toEqual({ status: 'forbidden' });
  });

  it('token failure → unavailable (no throw)', async () => {
    const { svc } = svcWith(async () => {
      throw new Error('az login required');
    }, jest.fn());
    expect(await svc.monthToDate(ref)).toEqual({ status: 'unavailable' });
  });

  it('non-2xx (500) → unavailable', async () => {
    const fetchMock = jest.fn(async () => ({ ok: false, status: 500, json: async () => ({}) })) as jest.Mock;
    const { svc } = svcWith(async () => 'tok', fetchMock);
    expect(await svc.monthToDate(ref)).toEqual({ status: 'unavailable' });
  });

  it('subscriptionTotal omits the managedBy filter (whole-subscription real spend)', async () => {
    const fetchMock = jest.fn(async () => ({
      ok: true,
      json: async () => ({ properties: { columns: [{ name: 'Cost' }, { name: 'Currency' }], rows: [[99.9, 'USD']] } }),
    })) as jest.Mock;
    const { svc } = svcWith(async () => 'tok', fetchMock);
    expect(await svc.subscriptionTotal(ref)).toEqual({ status: 'ok', actual: 99.9, currency: 'USD' });
    const init = fetchMock.mock.calls[0][1];
    expect(init.body).not.toContain('spot-gatekeeper');
    expect(init.body).not.toContain('managedBy');
  });

  it('subscriptionTotal and monthToDate cache separately (distinct keys → two fetches)', async () => {
    const fetchMock = jest.fn(async () => ({
      ok: true,
      json: async () => ({ properties: { columns: [{ name: 'Cost' }, { name: 'Currency' }], rows: [[1, 'USD']] } }),
    })) as jest.Mock;
    const { svc } = svcWith(async () => 'tok', fetchMock);
    await svc.monthToDate(ref);
    await svc.subscriptionTotal(ref);
    await svc.monthToDate(ref); // cached
    await svc.subscriptionTotal(ref); // cached
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('401 → unauthorized (Cost Management rejected the subscription/credential — NOT transient, NOT forbidden)', async () => {
    const fetchMock = jest.fn(async () => ({ ok: false, status: 401, text: async () => '', json: async () => ({}) })) as jest.Mock;
    const { svc } = svcWith(async () => 'tok', fetchMock);
    expect(await svc.monthToDate(ref)).toEqual({ status: 'unauthorized' });
  });

  // Cost Management reports a MISSING RBAC role as HTTP 401 + error.code RBACAccessDenied (NOT 403 — observed
  // live 2026-07-04). That sub-case IS fixable by a role grant, so it must join 403's 'forbidden' bucket;
  // every other 401 code stays 'unauthorized' (exact-code mapping, codex round 2026-07-04 — no string sniffing).
  describe('401 error.code classification (grantable RBAC denial vs genuine rejection)', () => {
    const fail401 = (body: string) =>
      jest.fn(async () => ({ ok: false, status: 401, text: async () => body, json: async () => ({}) })) as jest.Mock;
    const bodyWith = (code: string) => JSON.stringify({ error: { code, message: 'The client does not have authorization to perform action.' } });

    it('401 + RBACAccessDenied → forbidden (the missing-role case — a grant fixes it)', async () => {
      const { svc } = svcWith(async () => 'tok', fail401(bodyWith('RBACAccessDenied')));
      expect(await svc.monthToDate(ref)).toEqual({ status: 'forbidden' });
    });
    it('401 + AuthorizationFailed → forbidden (same RBAC-denial family)', async () => {
      const { svc } = svcWith(async () => 'tok', fail401(bodyWith('AuthorizationFailed')));
      expect(await svc.monthToDate(ref)).toEqual({ status: 'forbidden' });
    });
    it('401 + Unauthorized → unauthorized (credential/subscription rejection — not grantable)', async () => {
      const { svc } = svcWith(async () => 'tok', fail401(bodyWith('Unauthorized')));
      expect(await svc.monthToDate(ref)).toEqual({ status: 'unauthorized' });
    });
    it('401 + SubscriptionTypeNotSupported → unauthorized (unsupported offer — a grant will not fix it)', async () => {
      const { svc } = svcWith(async () => 'tok', fail401(bodyWith('SubscriptionTypeNotSupported')));
      expect(await svc.monthToDate(ref)).toEqual({ status: 'unauthorized' });
    });
    it('401 with a malformed (non-JSON) body → unauthorized (no code = no grantable claim)', async () => {
      const { svc } = svcWith(async () => 'tok', fail401('<html>gateway said no</html>'));
      expect(await svc.monthToDate(ref)).toEqual({ status: 'unauthorized' });
    });
    it('a 401 RBAC denial still logs the code/detail server-side (§3.7 diagnosability)', async () => {
      const { svc } = svcWith(async () => 'tok', fail401(bodyWith('RBACAccessDenied')));
      const warns: string[] = [];
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      jest.spyOn((svc as any).logger, 'warn').mockImplementation((...args: unknown[]) => warns.push(String(args[0])));
      await svc.monthToDate(ref);
      expect(warns.find((w) => w.includes('HTTP 401') && w.includes('RBACAccessDenied'))).toBeDefined();
    });
  });

  it('logs the error body code/message on a non-ok status, truncated and without token-like material', async () => {
    const longTok = 'A'.repeat(80);
    const fetchMock = jest.fn(async () => ({
      ok: false,
      status: 401,
      text: async () => JSON.stringify({ error: { code: 'NotSupported', message: `offer MS-AZR-0036P is not supported ${longTok} ${'x'.repeat(400)}` } }),
    })) as jest.Mock;
    const { svc } = svcWith(async () => 'tok', fetchMock);
    const warns: string[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    jest.spyOn((svc as any).logger, 'warn').mockImplementation((...args: unknown[]) => warns.push(String(args[0])));
    await svc.monthToDate(ref);
    const line = warns.find((w) => w.includes('HTTP 401'));
    expect(line).toBeDefined();
    expect(line).toContain('NotSupported');
    expect(line).not.toContain(longTok); // token-like runs stripped
    expect(line!.length).toBeLessThan(500); // truncated detail
  });

  describe('cache semantics (per-entry TTL + merge — the 30s-poller storm fix)', () => {
    beforeEach(() => jest.useFakeTimers({ now: new Date('2026-07-04T10:00:00Z') }));
    afterEach(() => jest.useRealTimers());

    const okBody = { ok: true, json: async () => ({ properties: { columns: [{ name: 'Cost' }, { name: 'Currency' }], rows: [[5, 'USD']] } }) };
    const failBody = (status: number) => ({ ok: false, status, text: async () => '', json: async () => ({}) });

    it('an EXPIRED unavailable result is RE-CACHED on refetch — a 30s poller can no longer trigger a live call per request (the storm regression)', async () => {
      const fetchMock = jest.fn(async () => failBody(500)) as jest.Mock;
      const { svc } = svcWith(async () => 'tok', fetchMock);
      await svc.monthToDate(ref); // live #1, negative-cached
      jest.advanceTimersByTime(6 * 60_000); // past the 5-min negative TTL
      await svc.monthToDate(ref); // live #2 — and MUST re-cache
      await svc.monthToDate(ref); // 30s poller shape: immediately again
      await svc.monthToDate(ref);
      expect(fetchMock).toHaveBeenCalledTimes(2); // old bug: 4
    });

    it('a transient failure after a cached ok serves the stale-good value (never erases a good number with a blip)', async () => {
      let mode: 'ok' | 'fail' = 'ok';
      const fetchMock = jest.fn(async () => (mode === 'ok' ? okBody : failBody(500))) as jest.Mock;
      const { svc } = svcWith(async () => 'tok', fetchMock);
      expect(await svc.monthToDate(ref)).toEqual({ status: 'ok', actual: 5, currency: 'USD' });
      mode = 'fail';
      jest.advanceTimersByTime(61 * 60_000); // ok TTL expired (same month)
      expect(await svc.monthToDate(ref)).toEqual({ status: 'ok', actual: 5, currency: 'USD' }); // stale-good served
      expect(await svc.monthToDate(ref)).toEqual({ status: 'ok', actual: 5, currency: 'USD' }); // absorbed by retry TTL
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('unauthorized OVERWRITES a cached ok — a rejected credential may not keep rendering green numbers', async () => {
      let mode: 'ok' | 'fail' = 'ok';
      const fetchMock = jest.fn(async () => (mode === 'ok' ? okBody : failBody(401))) as jest.Mock;
      const { svc } = svcWith(async () => 'tok', fetchMock);
      await svc.monthToDate(ref);
      mode = 'fail';
      jest.advanceTimersByTime(61 * 60_000);
      expect(await svc.monthToDate(ref)).toEqual({ status: 'unauthorized' });
      expect(await svc.monthToDate(ref)).toEqual({ status: 'unauthorized' }); // negative-cached, no extra fetch
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('fresh:true is never served from cache (positive OR negative) and writes back for the pollers', async () => {
      const fetchMock = jest.fn(async () => failBody(401)) as jest.Mock;
      const { svc } = svcWith(async () => 'tok', fetchMock);
      await svc.monthToDate(ref); // negative-cached (15 min)
      expect(await svc.monthToDate(ref, undefined, { fresh: true })).toEqual({ status: 'unauthorized' }); // live despite fresh negative cache
      expect(fetchMock).toHaveBeenCalledTimes(2);
      await svc.monthToDate(ref); // poller absorbed by the re-written negative entry
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('a fresh-probe TRANSIENT failure returns the live failure to the probe but does NOT erase the cached ok for passive readers', async () => {
      let mode: 'ok' | 'fail' = 'ok';
      const fetchMock = jest.fn(async () => (mode === 'ok' ? okBody : failBody(503))) as jest.Mock;
      const { svc } = svcWith(async () => 'tok', fetchMock);
      await svc.monthToDate(ref); // cached ok
      mode = 'fail';
      expect(await svc.monthToDate(ref, undefined, { fresh: true })).toEqual({ status: 'unavailable' }); // probe sees truth
      mode = 'ok';
      expect(await svc.monthToDate(ref)).toEqual({ status: 'ok', actual: 5, currency: 'USD' }); // passive still last-known-good
      expect(fetchMock).toHaveBeenCalledTimes(2); // the passive read came from cache
    });

    it('month rollover never serves the prior month’s value', async () => {
      const fetchMock = jest.fn(async () => okBody) as jest.Mock;
      const { svc } = svcWith(async () => 'tok', fetchMock);
      await svc.monthToDate(ref);
      jest.setSystemTime(new Date('2026-08-01T00:05:00Z'));
      await svc.monthToDate(ref);
      expect(fetchMock).toHaveBeenCalledTimes(2); // new month key → live fetch
    });

    it('a 429 with Retry-After extends the negative window to the server-requested delay (bounded)', async () => {
      const fetchMock = jest.fn(async () => ({
        ok: false, status: 429, text: async () => '', json: async () => ({}),
        headers: { get: (h: string) => (h.toLowerCase() === 'retry-after' ? '600' : null) },
      })) as jest.Mock;
      const { svc } = svcWith(async () => 'tok', fetchMock);
      await svc.monthToDate(ref); // negative-cached with the 600s Retry-After window
      jest.advanceTimersByTime(6 * 60_000); // past the default 5-min negative TTL, inside the 10-min Retry-After
      await svc.monthToDate(ref);
      expect(fetchMock).toHaveBeenCalledTimes(1); // still absorbed — the server's delay is honored
      jest.advanceTimersByTime(5 * 60_000); // past the 600s window
      await svc.monthToDate(ref);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("Cost Management's own throttle header (x-ms-ratelimit-microsoft.consumption-retry-after) is honored over the default TTL", async () => {
      const fetchMock = jest.fn(async () => ({
        ok: false, status: 429, text: async () => '', json: async () => ({}),
        headers: { get: (h: string) => (h.toLowerCase() === 'x-ms-ratelimit-microsoft.consumption-retry-after' ? '600' : null) },
      })) as jest.Mock;
      const { svc } = svcWith(async () => 'tok', fetchMock);
      await svc.monthToDate(ref);
      jest.advanceTimersByTime(6 * 60_000); // past the 5-min default, inside the 10-min service-requested window
      await svc.monthToDate(ref);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('does not shorten a valid provider wait longer than thirty minutes', async () => {
      const fetchMock = jest.fn(async () => ({
        ok: false, status: 429, text: async () => '', json: async () => ({}),
        headers: { get: (h: string) => (h.toLowerCase() === 'retry-after' ? '86400' : null) },
      })) as jest.Mock;
      const { svc } = svcWith(async () => 'tok', fetchMock);
      await svc.monthToDate(ref);
      jest.advanceTimersByTime(31 * 60_000);
      await svc.monthToDate(ref);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      jest.advanceTimersByTime(24 * 60 * 60_000);
      await svc.monthToDate(ref);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    const throttledResponse = (headers: Record<string, string> = {}) => ({
      ...failBody(429), headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
    });

    it('fresh verification respects 429 across filters and billing months, then makes a real recovery probe', async () => {
      const fetchMock = jest.fn().mockResolvedValueOnce(throttledResponse({ 'retry-after': '600' })).mockResolvedValue(okBody);
      const { svc, azure } = svcWith(async () => 'tok', fetchMock);
      const expected = { status: 'unavailable', retryAt: '2026-07-04T10:10:00.000Z' };
      expect(await svc.monthToDate(ref, 'naaaaaaaaaaaaaaaaaaaaaaaa', { fresh: true })).toEqual(expected);
      expect(await svc.subscriptionTotal(ref, 'naaaaaaaaaaaaaaaaaaaaaaaa', { fresh: true })).toEqual(expected);
      expect(await svc.billedForMonth(ref, '2026-06', 'nbbbbbbbbbbbbbbbbbbbbbbbb', { fresh: true })).toEqual(expected);
      expect(await svc.monthToDate({ ...ref, costCacheIdentity: 'another-account' }, 'another-org', { fresh: true })).toEqual(expected);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(azure.getManagementToken).toHaveBeenCalledTimes(1);
      jest.advanceTimersByTime(600_000);
      expect(await svc.monthToDate(ref, 'naaaaaaaaaaaaaaaaaaaaaaaa', { fresh: true })).toEqual({ status: 'ok', actual: 5, currency: 'USD' });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('serializes different simultaneous subscription queries so a first 429 stops the queued requests', async () => {
      const fetchMock = jest.fn().mockResolvedValue(throttledResponse({ 'retry-after': '600' }));
      const { svc } = svcWith(async () => 'tok', fetchMock);
      const results = await Promise.all([
        svc.monthToDate(ref, 'naaaaaaaaaaaaaaaaaaaaaaaa', { fresh: true }),
        svc.subscriptionTotal(ref, 'naaaaaaaaaaaaaaaaaaaaaaaa', { fresh: true }),
        svc.billedForMonth(ref, '2026-06', 'naaaaaaaaaaaaaaaaaaaaaaaa', { fresh: true }),
      ]);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(results.every(r => r.status === 'unavailable' && r.retryAt === '2026-07-04T10:10:00.000Z')).toBe(true);
    });

    it('coalesces identical concurrent live probes, but never a different credential, org slice or generation', async () => {
      let amount = 0;
      const fetchMock = jest.fn(async () => ({ ok: true, json: async () => ({ properties: {
        columns: [{ name: 'Cost' }, { name: 'Currency' }], rows: [[++amount, 'USD']],
      } }) }));
      const { svc } = svcWith(async () => 'tok', fetchMock);
      const a = { ...ref, costCacheIdentity: 'org-A:account-A:generation-1' };
      const same = await Promise.all([svc.monthToDate(a, 'naaaaaaaaaaaaaaaaaaaaaaaa', { fresh: true }), svc.monthToDate({ ...a }, 'naaaaaaaaaaaaaaaaaaaaaaaa', { fresh: true })]);
      expect(same).toEqual([{ status: 'ok', actual: 1, currency: 'USD' }, { status: 'ok', actual: 1, currency: 'USD' }]);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await Promise.all([
        svc.monthToDate({ ...a, costCacheIdentity: 'org-A:account-A:generation-2' }, 'naaaaaaaaaaaaaaaaaaaaaaaa'),
        svc.monthToDate({ ...a, costCacheIdentity: 'org-A:account-B:generation-1' }, 'naaaaaaaaaaaaaaaaaaaaaaaa'),
        svc.monthToDate(a, 'nbbbbbbbbbbbbbbbbbbbbbbbb'),
      ]);
      expect(fetchMock).toHaveBeenCalledTimes(4);
    });

    it('never shares legacy explicit credentials or different opaque credential handles', async () => {
      const fetchMock = jest.fn().mockResolvedValue(okBody);
      const { svc } = svcWith(async () => 'tok', fetchMock);
      await svc.monthToDate({ ...ref, spClientId: 'client', spSecret: 'one' });
      await svc.monthToDate({ ...ref, spClientId: 'client', spSecret: 'two' });
      await svc.monthToDate({ ...ref, tokenCredential: { getToken: async () => null } });
      await svc.monthToDate({ ...ref, tokenCredential: { getToken: async () => null } });
      expect(fetchMock).toHaveBeenCalledTimes(4);
    });

    it('uses an HTTP-date Retry-After and falls back from a malformed service header', async () => {
      const fetchMock = jest.fn().mockResolvedValue(throttledResponse({
        'x-ms-ratelimit-microsoft.consumption-retry-after': 'garbage',
        'retry-after': 'Sat, 04 Jul 2026 10:12:00 GMT',
      }));
      const { svc } = svcWith(async () => 'tok', fetchMock);
      expect(await svc.monthToDate(ref)).toEqual({ status: 'unavailable', retryAt: '2026-07-04T10:12:00.000Z' });
    });

    it('uses a bounded default wait for absent or invalid retry headers and leaves other subscriptions independent', async () => {
      const fetchMock = jest.fn().mockResolvedValueOnce(throttledResponse({ 'retry-after': '-1' })).mockResolvedValue(okBody);
      const { svc } = svcWith(async () => 'tok', fetchMock);
      expect(await svc.monthToDate(ref)).toEqual({ status: 'unavailable', retryAt: '2026-07-04T10:05:00.000Z' });
      expect(await svc.monthToDate({ ...ref, subscriptionId: 'different-sub' })).toMatchObject({ status: 'ok' });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('does not turn a cached success into verified access during a throttle', async () => {
      const fetchMock = jest.fn().mockResolvedValueOnce(okBody).mockResolvedValue(throttledResponse({ 'retry-after': '600' }));
      const { svc } = svcWith(async () => 'tok', fetchMock);
      await svc.monthToDate(ref);
      expect(await svc.monthToDate(ref, undefined, { fresh: true })).toMatchObject({ status: 'unavailable', retryAt: expect.any(String) });
      expect(await svc.monthToDate(ref, undefined, { fresh: true })).toMatchObject({ status: 'unavailable', retryAt: expect.any(String) });
      expect(await svc.monthToDate(ref)).toEqual({ status: 'ok', actual: 5, currency: 'USD' });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('forbidden is negative-cached BRIEFLY (5m), never with the 1h ok TTL — a just-granted role recovers without waiting an hour', async () => {
      const fetchMock = jest.fn(async () => failBody(403)) as jest.Mock;
      const { svc } = svcWith(async () => 'tok', fetchMock);
      expect(await svc.monthToDate(ref)).toEqual({ status: 'forbidden' });
      jest.advanceTimersByTime(4 * 60_000); // inside the 5-min negative window
      await svc.monthToDate(ref);
      expect(fetchMock).toHaveBeenCalledTimes(1); // poller absorbed
      jest.advanceTimersByTime(2 * 60_000); // past the window (6 min total)
      await svc.monthToDate(ref);
      expect(fetchMock).toHaveBeenCalledTimes(2); // re-probed — a grant becomes visible in minutes, not an hour
    });

    it('the cache map stays bounded', async () => {
      const fetchMock = jest.fn(async () => okBody) as jest.Mock;
      const { svc } = svcWith(async () => 'tok', fetchMock);
      for (let i = 0; i < 600; i += 1) {
        await svc.monthToDate({ subscriptionId: `sub-${i}`, tenantId: 't', source: 'sp' as const });
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect((svc as any).cache.size).toBeLessThanOrEqual(500);
    });
  });

  it('does NOT serve one account’s spend to another sharing a subscriptionId under a different tenant', async () => {
    let n = 0;
    const fetchMock = jest.fn(async () => {
      n += 1;
      return { ok: true, json: async () => ({ properties: { columns: [{ name: 'Cost' }, { name: 'Currency' }], rows: [[n * 10, 'USD']] } }) };
    }) as jest.Mock;
    const { svc } = svcWith(async () => 'tok', fetchMock);
    const a = { subscriptionId: 'shared', tenantId: 'tenant-A', source: 'sp' as const };
    const b = { subscriptionId: 'shared', tenantId: 'tenant-B', source: 'sp' as const };
    const ra = await svc.monthToDate(a);
    const rb = await svc.monthToDate(b);
    expect(ra).toEqual({ status: 'ok', actual: 10, currency: 'USD' });
    expect(rb).toEqual({ status: 'ok', actual: 20, currency: 'USD' }); // its own fetch, not A's cached 10
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
