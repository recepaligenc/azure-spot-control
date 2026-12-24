import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError, _resetCsrf, type MtVm } from './api';
import { ownershipRefusalOf } from './lib/ownershipOperation';

function res(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: `s${status}`,
    text: async () => JSON.stringify(body),
  } as Response;
}

const VM: MtVm = {
  id: 'v1', azureId: '/sub/x/vm', accountId: 'ac1', name: 'box', region: 'eastus', size: 'F8',
  priority: 'spot', powerState: 'running', desiredState: 'running', project: null,
};

describe('mt-* API client (rank-3 UI migration — additive, behind the mock)', () => {
  afterEach(() => { _resetCsrf(); vi.restoreAllMocks(); });

  it('list hits the org-scoped /api/mt/vms and parses', async () => {
    const fetchMock = vi.spyOn(global, 'fetch').mockResolvedValue(res(200, [VM]));
    const out = await api.mt.vms.list();
    expect(fetchMock).toHaveBeenCalledWith('/api/mt/vms', expect.objectContaining({ credentials: 'include' }));
    expect(out).toEqual([VM]);
  });

  it('get hits /api/mt/vms/:id', async () => {
    const fetchMock = vi.spyOn(global, 'fetch').mockResolvedValue(res(200, VM));
    await api.mt.vms.get('v1');
    expect(fetchMock).toHaveBeenCalledWith('/api/mt/vms/v1', expect.objectContaining({ credentials: 'include' }));
  });

  it('start POSTs /api/mt/vms/:id/start (mutating → fetches CSRF first)', async () => {
    const fetchMock = vi.spyOn(global, 'fetch')
      .mockResolvedValueOnce(res(200, { csrfToken: 't' })) // CSRF prefetch
      .mockResolvedValueOnce(res(200, { ...VM, powerState: 'starting' }));
    await api.mt.vms.start('v1');
    const call = fetchMock.mock.calls.find((c) => String(c[0]).endsWith('/mt/vms/v1/start'));
    expect(call).toBeTruthy();
    expect((call![1] as RequestInit).method).toBe('POST');
  });

  it('clearOverride POSTs /api/mt/vms/:id/clear-override', async () => {
    const fetchMock = vi.spyOn(global, 'fetch')
      .mockResolvedValueOnce(res(200, { csrfToken: 't' }))
      .mockResolvedValueOnce(res(200, VM));
    await api.mt.vms.clearOverride('v1');
    expect(fetchMock.mock.calls.some((c) => String(c[0]).endsWith('/mt/vms/v1/clear-override'))).toBe(true);
  });

  it('the single-tenant client is GONE — it pointed at routes the server no longer serves (2026-09-19)', () => {
    /**
     * RE-PINNED, not loosened. This test used to assert the legacy client still existed "so nothing breaks
     * mid-migration" — true while the migration ran. It finished: the legacy pages were retired and the server
     * serves none of /vms, /cost, /budget, /accounts, /finance, /settings, /audit, /alerts, /metrics or
     * /eviction-history any more, so those client entries could only ever 404. Pinning their ABSENCE stops them
     * coming back as dead code that looks like a working API.
     */
    const legacy = api as unknown as Record<string, unknown>;
    for (const gone of ['vms', 'cost', 'budget', 'accounts', 'finance', 'settings', 'audit', 'alerts', 'metrics', 'evictionHistory']) {
      expect(legacy[gone]).toBeUndefined();
    }
    // …while the live families beside them are untouched.
    expect(typeof api.users.list).toBe('function');
    expect(typeof api.provision.policy).toBe('function');
    expect(typeof api.mt.vms.list).toBe('function');
    expect(typeof api.mt.vms.network).toBe('function');
  });

  // /mt/budgets + /mt/financials are served by the mt-dashboard presentation adapter (flattened MtBudgetRow[]/
  // MtFinanceRow[]); the client consumes them directly — one round-trip, no client-side re-flattening.
  it('budgets() hits /api/mt/budgets and returns the flattened MtBudgetRow[] as-is', async () => {
    const rows = [
      { scope: 'Project: ml', budgetUsd: 800, spentUsd: 540, thresholdPct: 90, currency: 'USD', spentBasis: 'estimate', comparable: false },
      { scope: 'Unallocated (untagged)', budgetUsd: 0, spentUsd: 96, thresholdPct: 0, currency: 'USD', spentBasis: 'estimate', comparable: false, unbudgeted: true },
    ];
    const fetchMock = vi.spyOn(global, 'fetch').mockResolvedValue(res(200, rows));
    const out = await api.mt.budgets();
    expect(fetchMock).toHaveBeenCalledWith('/api/mt/budgets', expect.objectContaining({ credentials: 'include' }));
    expect(out).toEqual(rows);
  });

  it('connector() hits the server\'s /api/v1/mt/connector and returns the MtConnectorHealthV1 view as-is (UI-F-001)', async () => {
    const view = { asOf: '2026-12-05T10:00:00.000Z', components: [{ kind: 'worker', status: 'healthy', detail: 'reconcile worker converging · 1m ago' }] };
    const fetchMock = vi.spyOn(global, 'fetch').mockResolvedValue(res(200, view));
    expect(await api.mt.connector()).toEqual(view);
    expect(fetchMock).toHaveBeenCalledWith('/api/v1/mt/connector', expect.objectContaining({ credentials: 'include' }));
  });

  it('financials() hits /api/mt/financials and returns the flattened MtFinanceRow[] as-is', async () => {
    const rows = [
      { account: 'acme-prod', cloud: 'azure', wholeSubMtdUsd: 4910, managedSliceUsd: 1284, currency: 'USD', access: 'ok' },
      { account: 'acme-eu', cloud: 'azure', wholeSubMtdUsd: null, managedSliceUsd: null, currency: 'USD', access: 'forbidden' },
    ];
    const fetchMock = vi.spyOn(global, 'fetch').mockResolvedValue(res(200, rows));
    const out = await api.mt.financials();
    expect(fetchMock).toHaveBeenCalledWith('/api/mt/financials', expect.objectContaining({ credentials: 'include' }));
    expect(out).toEqual(rows);
  });

  // ── the SafeMtAccount→MtAccount projection — the REAL backend returns structured health + no display fields;
  // before the projection existed the Manage screen rendered "· undefined" and an empty healthDetail (the bug). ──
  describe('accounts projection (real SafeMtAccount rows → display rows)', () => {
    it('retains a provider retry deadline independently of the preserved cost denial', async () => {
      const retry = '2026-10-01T18:00:00Z';
      vi.spyOn(global, 'fetch').mockResolvedValue(res(200, [{ id: 'cost1', name: 'Cost account', subscriptionId: 's1', source: 'express-app', isDefault: false,
        createdAt: '2026-10-01T08:00:00Z', lastTokenOkAt: '2026-10-01T08:00:00Z', lastError: null,
        health: { status: 'cost-blocked', detail: 'Cost check waiting', secretDaysLeft: null },
        lastCostError: 'Azure denied cost access', lastCostErrorCategory: 'forbidden', lastCostRetryAt: retry }]));
      expect((await api.mt.accounts())[0]).toMatchObject({ lastCostError: 'Azure denied cost access', lastCostErrorCategory: 'forbidden', lastCostRetryAt: retry });
    });
    const safeRow = (over: Record<string, unknown> = {}) => ({
      id: 'a1', name: 'azure-fabrikam', subscriptionId: '11111111-2222-3333-4444-555555555555',
      source: 'sp-secret', isDefault: false, createdAt: '2026-07-01T00:00:00.000Z',
      lastTokenOkAt: null, lastError: null,
      health: { status: 'unchecked', detail: 'Not checked yet — run a recheck', secretDaysLeft: 180 },
      ...over,
    });

    it('a REAL row gains cloud/identity/healthDetail — never "undefined" in the Manage banner', async () => {
      vi.spyOn(global, 'fetch').mockResolvedValue(res(200, [safeRow()]));
      const [row] = await api.mt.accounts();
      expect(row.cloud).toBe('azure');
      expect(row.identity).toBe('SP · client secret (vaulted)');
      expect(row.health).toBe('degraded'); // unchecked → actionable yellow "Fix"
      expect(row.healthDetail).toBe('Not checked yet — run a recheck');
      expect(row.tier).toBe('—'); // honest: an SP registration has no verified access tier
      expect(row.currentTier).toBeUndefined(); // upgrade panel fails closed
      expect(row.subscriptionId).toBe('11111111-2222-3333-4444-555555555555');
    });

    it('maps every health status honestly: ok→healthy · expiring→degraded · token-error/expired→down', async () => {
      const cases: Array<[string, string]> = [
        ['ok', 'healthy'], ['secret-expiring', 'degraded'], ['token-error', 'down'], ['secret-expired', 'down'],
      ];
      for (const [status, display] of cases) {
        vi.spyOn(global, 'fetch').mockResolvedValue(res(200, [safeRow({ health: { status, detail: `d-${status}`, secretDaysLeft: null } })]));
        const [row] = await api.mt.accounts();
        expect(row.health).toBe(display);
        expect(row.healthDetail).toBe(`d-${status}`);
        vi.restoreAllMocks();
      }
    });

    it('preserves the account directory hint and tolerates older API rows without one', async () => {
      vi.spyOn(global, 'fetch').mockResolvedValue(res(200, [safeRow({ azureTenantId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' }), safeRow()]));
      const rows = await api.mt.accounts();
      expect(rows.map(row => row.azureTenantId)).toEqual(['aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', null]);
    });

    it('a MOCK display row (string health) passes through unchanged', async () => {
      const mockRow = { id: 'ac1', cloud: 'azure', name: 'acme-prod', identity: 'Federated (secret-less)', health: 'healthy', healthDetail: 'Healthy', tier: 'power + wake', currentTier: 'activator', source: 'wif' };
      vi.spyOn(global, 'fetch').mockResolvedValue(res(200, [mockRow]));
      expect((await api.mt.accounts())[0]).toEqual(mockRow);
    });

    it('update() PATCHes /api/mt/accounts/:id (mutating → CSRF first) and projects the response', async () => {
      const fetchMock = vi.spyOn(global, 'fetch')
        .mockResolvedValueOnce(res(200, { csrfToken: 't' }))
        .mockResolvedValueOnce(res(200, safeRow({ name: 'fixed-name' })));
      const out = await api.mt.accounts.update('a1', { name: 'fixed-name' });
      const call = fetchMock.mock.calls.find((c) => String(c[0]).endsWith('/mt/accounts/a1'));
      expect(call).toBeTruthy();
      expect((call![1] as RequestInit).method).toBe('PATCH');
      expect(out.name).toBe('fixed-name');
      expect(out.cloud).toBe('azure'); // projected, not raw
    });

    it('createSp/recheck responses are projected too (real rows never reach the UI raw)', async () => {
      vi.spyOn(global, 'fetch')
        .mockResolvedValueOnce(res(200, { csrfToken: 't' }))
        .mockResolvedValueOnce(res(201, safeRow()));
      const created = await api.mt.accounts.createSp({ name: 'x', subscriptionId: 's', azureTenantId: 't', clientId: 'c', clientSecret: 'sek', secretExpiresAt: '2030-01-01' });
      expect(created.healthDetail).toBe('Not checked yet — run a recheck');
      expect(created.cloud).toBe('azure');
    });
  });

  it('release returns the typed ReleaseResponseV1 (operationId + outcome); the detail read keeps ownershipOperation', async () => {
    vi.spyOn(global, 'fetch')
      .mockResolvedValueOnce(res(200, { csrfToken: 't' }))
      .mockResolvedValueOnce(res(200, { operationId: '01HZX3K9R5WQ4T8V2B6N7M0P1D', outcome: 'released' }));
    const out = await api.mt.vms.release('v1');
    expect(out).toEqual({ operationId: '01HZX3K9R5WQ4T8V2B6N7M0P1D', outcome: 'released' });
    const op = { v: 1, operationId: '01HZX3K9R5WQ4T8V2B6N7M0P1D', request: 'release', state: 'running', phase: 'tag-issued', resolvableAt: null };
    vi.spyOn(global, 'fetch').mockResolvedValue(res(200, { ...VM, ownershipOperation: op }));
    expect((await api.mt.vms.get('v1')).ownershipOperation).toEqual(op);
  });

  it('a re-adopt 409 arrives as an ApiError whose body is the typed refusal the screen reads', async () => {
    const body = { statusCode: 409, message: 'a different machine now lives at this address — the record follows the new one', code: 'readopt-refused', reason: 'machine-replaced' };
    vi.spyOn(global, 'fetch').mockResolvedValueOnce(res(200, { csrfToken: 't' })).mockResolvedValueOnce(res(409, body));
    const err = await api.mt.vms.readopt('v1').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(409);
    expect((err as ApiError).code).toBe('readopt-refused');
    expect((err as ApiError).body).toEqual(body);
    expect(ownershipRefusalOf(err)).toEqual({ code: 'readopt-refused', message: body.message, reason: 'machine-replaced' });
  });
});
