import { START_OPERATOR_ACTIONS } from '@idlezero/contracts';
import { mockStartBackoff } from '@idlezero/web-mock';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { handle, resetMockState, setScenario, setRole, setPlatformAdmin, setMockIdleFacts, MOCK_UNSAVED_BOX_KEY, SCENARIOS, REFUSAL_WORDS, CONDITION_OF, READOPT_REFUSAL_REASONS, refusalScenarioOf, operatorReleaseVerdict, confirmGoneRefusal, type Scenario } from '@idlezero/web-mock';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { sshPublicKeyFingerprint } from '@idlezero/contracts';
import { DELIVERY_QUERY_REFUSALS, DELIVERY_QUERY_REPEATED_KEYS } from '@idlezero/contracts/testing/delivery-query-cases';

describe('mock handlers', () => {
  beforeEach(() => {
    // codex #5.4: re-seed ALL mutable mock state so tests are order-independent (a prior test that stopped a VM,
    // deleted an account, or flipped a policy must not leak into the next).
    resetMockState();
    setScenario('healthy');
    setRole('admin');
    setPlatformAdmin(false); // the host operator is a GLOBAL role — off unless a test is about the platform console
  });

  it('GET /mt/cost/:vmId answers that box\'s row of /mt/cost/detail (one shared figure); the literal routes still win; role-gated', () => {
    // One frozen instant for both reads: the figures are prorated by elapsed time, so two clock reads could differ by a cent.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-05T12:00:00Z'));
    const detail = handle('GET', '/mt/cost/detail', undefined).body as { vms: Array<{ vmId: string; liveEstimate: number | null }> };
    const one = handle('GET', '/mt/cost/vm1', undefined);
    vi.useRealTimers();
    expect(one.status).toBe(200);
    expect((one.body as { liveEstimate: number | null }).liveEstimate).toBe(detail.vms.find((r) => r.vmId === 'vm1')?.liveEstimate);
    expect(handle('GET', '/mt/cost/nope', undefined).status).toBe(404);
    expect(Array.isArray((handle('GET', '/mt/cost/detail', undefined).body as { vms: unknown[] }).vms)).toBe(true); // literal, not a box id
    setRole('operator');
    expect(handle('GET', '/mt/cost/vm1', undefined).status).toBe(403);
  });

  it('keeps evidence-backed recovery classification consistent with timeline and legacy reports', () => {
    type Notice = { text: string; kind: string; stopCause?: { status: string; classification?: string } };
    const notices = handle('GET', '/mt/notifications', undefined).body as Notice[];
    const corrected = notices.find(n => n.stopCause?.status === 'durable');
    expect(corrected).toMatchObject({ kind: 'health', stopCause: { classification: 'interrupted' } });
    expect(corrected?.text).toContain('recovered after a stop classified as interrupted');
    expect(notices.find(n => n.stopCause?.status === 'legacy')?.text).toContain('unverified');
    const timeline = handle('GET', '/mt/vms/vm5/audit', undefined).body as Array<{ action: string; stopCause?: unknown }>;
    expect(timeline.find(n => n.action === 'stop-cause-corrected')?.stopCause).toEqual(corrected?.stopCause);
  });

  it('interactive mock retains named scopes and removes only one of multiple Azure connections', () => {
    const sub = 'cccccccc-1111-2222-3333-444444444444';
    const initial = handle('GET', '/mt/azure-interactive/status', undefined).body as { connections: Array<{ id: string }> };
    const first = initial.connections[0].id;
    expect(handle('POST', '/mt/azure-interactive/configure', { connection: first, name: '  Development  ', subscriptionId: sub, resourceGroup: 'rg-dev' }).status).toBe(200);
    const started = handle('POST', '/mt/azure-interactive/start', {}).body as { authorizeUrl: string };
    const second = new URL(started.authorizeUrl, 'https://app.test').searchParams.get('azure_connection_id');
    expect(second).toBeTruthy(); expect(second).not.toBe(first);
    expect(handle('POST', '/mt/azure-interactive/configure', { connection: second, name: 'Production', subscriptionId: sub, resourceGroup: 'rg-test' }).status).toBe(200);
    const saved = handle('GET', '/mt/azure-interactive/status', undefined).body as { connections: unknown[] };
    expect(saved.connections).toHaveLength(2);
    expect(saved.connections).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: first, name: 'Development', scope: { subscriptionId: sub, resourceGroup: 'rg-dev' } }),
      expect.objectContaining({ id: second, name: 'Production', scope: { subscriptionId: sub, resourceGroup: 'rg-test' } }),
    ]));
    expect(handle('POST', '/mt/azure-interactive/configure', { connection: second, name: 'Bad', subscriptionId: sub, resourceGroup: 'invisible' }).status).toBe(403);
    handle('POST', '/mt/azure-interactive/disconnect', { connection: second });
    expect((handle('GET', '/mt/azure-interactive/status', undefined).body as { connections: unknown[] }).connections).toEqual([expect.objectContaining({ id: first, name: 'Development' })]);
  });

  it('RE-ADOPT parity (POST /mt/vms/:id/re-adopt, codex 2026-10-21 F8): role guard → lookup → no-op → claim; 201; adopt + re-adopt audit', () => {
    // vm4 is the seeded quarantined box — the list projects WHEN and WHY, as the real toSafe does
    const before = handle('GET', '/mt/vms/vm4', undefined).body as { quarantinedAt: string | null; quarantineReason?: string };
    expect(before.quarantinedAt).toBeTruthy();
    expect(before.quarantineReason).toBe('tag-drift');
    setRole('operator');
    expect(handle('POST', '/mt/vms/vm4/re-adopt', {}).status).toBe(403); // the role guard comes first
    setRole('admin');
    expect(handle('POST', '/mt/vms/nope/re-adopt', {}).status).toBe(404);
    setScenario('error');
    expect(handle('POST', '/mt/vms/vm4/re-adopt', {}).status).toBe(404); // the server's refusal: another org holds it, or it is gone
    setScenario('healthy');
    const r = handle('POST', '/mt/vms/vm4/re-adopt', {});
    expect(r.status).toBe(201); // Nest's POST default — the real route sets no code
    expect((r.body as { quarantinedAt: string | null }).quarantinedAt).toBeNull();
    const actions = (handle('GET', '/mt/vms/vm4/audit', undefined).body as Array<{ action: string }>).map((a) => a.action);
    expect(actions).toEqual(expect.arrayContaining(['adopt', 're-adopt']));
    // a box that is not quarantined comes back unchanged — no claim, no new audit row
    const again = handle('POST', '/mt/vms/vm4/re-adopt', {});
    expect(again.status).toBe(201);
    expect((handle('GET', '/mt/vms/vm4/audit', undefined).body as unknown[]).length).toBe(actions.length);
  });

  it('backoff fields are always projected, and the capacity scenario shows a box waiting for its next attempt (countdown demo)', () => {
    const healthy = handle('GET', '/mt/vms', undefined).body as Array<{ backoffActive: boolean; retryCount: number }>;
    expect(healthy.every((v) => v.backoffActive === false && typeof v.retryCount === 'number')).toBe(true);
    setScenario('capacity');
    const blocked = handle('GET', '/mt/vms', undefined).body as Array<{ lastStartError: string | null; backoffActive: boolean; nextRetryAt: string | null }>;
    const capacity = blocked.filter((v) => v.lastStartError === 'capacity');
    expect(capacity.length).toBeGreaterThan(0);
    expect(capacity.every((v) => v.backoffActive && v.nextRetryAt !== null)).toBe(true);
    // one consistent policy point (R5-2): the same count in both fields, and a deadline that does not move between reads
    const again = handle('GET', '/mt/vms', undefined).body as Array<{ id?: string; lastStartError: string | null; nextRetryAt: string | null; retryCount: number; spotStartFailures: number }>;
    const firstAgain = again.filter((v) => v.lastStartError === 'capacity');
    expect(firstAgain.every((v) => v.retryCount === 4 && v.spotStartFailures === 4)).toBe(true);
    expect(firstAgain.map((v) => v.nextRetryAt)).toEqual(capacity.map((v) => v.nextRetryAt));
    // and with the clock really moving (codex R6 on R5-2): a minute before the deadline it has not slid; at the
    // deadline the window is over, exactly like the real projection
    const ends = Date.parse(capacity[0].nextRetryAt!);
    vi.useFakeTimers();
    try {
      vi.setSystemTime(ends - 60_000);
      const later = (handle('GET', '/mt/vms', undefined).body as Array<{ lastStartError: string | null; nextRetryAt: string | null }>).filter((v) => v.lastStartError === 'capacity');
      expect(later.map((v) => v.nextRetryAt)).toEqual(capacity.map((v) => v.nextRetryAt));
      vi.setSystemTime(ends);
      const over = (handle('GET', '/mt/vms', undefined).body as Array<{ lastStartError: string | null; backoffActive: boolean; nextRetryAt: string | null }>).filter((v) => v.lastStartError === 'capacity');
      expect(over.every((v) => v.backoffActive === false && v.nextRetryAt === null)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
    // a box whose own class is price/quota/SKU keeps that class — it is not shown as capacity backoff
    expect(blocked.filter((v) => v.lastStartError !== 'capacity').every((v) => !v.backoffActive)).toBe(true);
  });

  it('every read of one box agrees with the list under a scenario (the box page, its idle card and its dry-run)', () => {
    // 2026-10-21: the single-box read ignored the scenario, so in `capacity` the list said "Capacity blocked" while
    // the box's own page said "Running" — and the countdown notice above was unreachable on the screen it is for.
    for (const sc of ['capacity', 'quota'] as const) {
      setScenario(sc);
      const list = handle('GET', '/mt/vms', undefined).body as Array<{ id: string; powerState: string; lastStartError: string | null; backoffActive: boolean; nextRetryAt: string | null }>;
      for (const row of list) {
        const one = handle('GET', `/mt/vms/${row.id}`, undefined).body as typeof row;
        expect({ id: one.id, powerState: one.powerState, lastStartError: one.lastStartError, backoffActive: one.backoffActive, nextRetryAt: one.nextRetryAt })
          .toEqual({ id: row.id, powerState: row.powerState, lastStartError: row.lastStartError, backoffActive: row.backoffActive, nextRetryAt: row.nextRetryAt });
      }
    }
    setScenario('capacity');
    const vm1 = handle('GET', '/mt/vms/vm1', undefined).body as { powerState: string; lastStartError: string | null; backoffActive: boolean };
    expect(vm1).toMatchObject({ powerState: 'deallocated', lastStartError: 'capacity', backoffActive: true });
    // the dry-run explains the same blocked box: it wants to start it and will not, because of the block — and it
    // names the SAME failure count as the notice (they once said 0 and 4 side by side)
    const plan = handle('GET', '/mt/vms/vm1/plan', undefined).body as { actual: string; action: string; willAct: boolean; reason: string };
    expect(plan).toMatchObject({ actual: 'deallocated', action: 'start', willAct: false });
    expect(plan.reason).toContain(`after ${(vm1 as unknown as { spotStartFailures: number }).spotStartFailures} failed start(s)`);
    expect((vm1 as unknown as { spotStartFailures: number }).spotStartFailures).toBe(4);
    setScenario('healthy');
    expect((handle('GET', '/mt/vms/vm1', undefined).body as { powerState: string }).powerState).toBe('running');
  });

  it('GET /mt/vms returns the dataset (healthy)', () => {
    const r = handle('GET', '/mt/vms', undefined);
    expect(r.status).toBe(200);
    // 5 since 2026-09-09: the fixtures gained their only on-demand box, because the API operates them
    // (owner decision D10 = ISLET) and a mock showing nothing but spot makes that look unsupported.
    expect((r.body as unknown[]).length).toBe(5);
  });

  it('GET /mt/vms is empty under the empty scenario', () => {
    setScenario('empty');
    expect((handle('GET', '/mt/vms', undefined).body as unknown[]).length).toBe(0);
  });

  it('capacity scenario blocks every SPOT box not already in a different block, and leaves on-demand alone (DOMAIN §4)', () => {
    // The assertion once read `vms.every(v => v.capacityBlocked)` while the name said "every spot VM" — a claim the test
    // did not check; adding one on-demand box exposed it. Re-pointed from the retired legacy `/vms` to the live
    // `/mt/vms` (2026-09-19), which is stricter still: a spot box whose start already fails for ANOTHER reason (vm3,
    // bid below the price) keeps that reason — price ≠ capacity ≠ quota — so the blanket claim was never true there.
    setScenario('capacity');
    const vms = handle('GET', '/mt/vms', undefined).body as { id: string; priority: string; capacityBlocked: boolean; lastStartError: string | null }[];
    const spot = vms.filter((v) => v.priority === 'spot');
    const onDemand = vms.filter((v) => v.priority !== 'spot');
    const otherwiseBlocked = spot.filter((v) => v.lastStartError && v.lastStartError !== 'capacity');
    expect(onDemand.length).toBeGreaterThan(0); // else the on-demand half would pass vacuously
    expect(otherwiseBlocked.map((v) => [v.id, v.lastStartError])).toEqual([['vm3', 'spot_price_too_low']]);
    expect(spot.filter((v) => !otherwiseBlocked.includes(v)).every((v) => v.capacityBlocked)).toBe(true);
    expect(otherwiseBlocked.some((v) => v.capacityBlocked)).toBe(false);
    expect(onDemand.some((v) => v.capacityBlocked)).toBe(false);
  });

  it('RBAC: an auditor cannot stop a VM (403, no mutation)', () => {
    setRole('auditor');
    const before = (handle('GET', '/mt/vms/vm1/audit', undefined).body as unknown[]).length;
    expect(handle('POST', '/mt/vms/vm1/stop', undefined).status).toBe(403);
    expect((handle('GET', '/mt/vms/vm1/audit', undefined).body as unknown[]).length).toBe(before); // no side effect
  });

  it('RBAC: an admin can stop a VM (200) and it is audited — on the box, and in the org activity feed', () => {
    const before = (handle('GET', '/mt/vms/vm1/audit', undefined).body as unknown[]).length;
    const r = handle('POST', '/mt/vms/vm1/stop', undefined);
    expect(r.status).toBe(200);
    expect((r.body as { powerState: string }).powerState).toBe('deallocating');
    const slice = handle('GET', '/mt/vms/vm1/audit', undefined).body as { action: string; createdAt: string }[];
    expect(slice.length).toBe(before + 1); // side-effect: exactly one audit row appended
    expect(slice[0].action).toBe('stop'); // newest first, as the real slice orders it
    // The activity feed is DERIVED from the same log (it used to be four fixed rows no action ever reached).
    const feed = handle('GET', '/mt/activity', undefined).body as { at: string; actor: string; action: string; target: string }[];
    expect(feed[0]).toMatchObject({ actor: 'admin', action: 'stop', target: 'spot-devbox-orion' });
    expect(new Date(feed[0].at).toISOString()).toBe(feed[0].at); // an ISO instant, as the real feed sends
  });

  it('/mt/vms/:id/audit is this box\'s rows only, and 404 for a box that is not in the org (real-route parity)', () => {
    const rows = handle('GET', '/mt/vms/vm1/audit', undefined).body as { id: string }[];
    expect(rows.map((r) => r.id).sort()).toEqual(['ev5', 'ev6']); // vm1's eviction and recovery — no org-wide rows
    expect(handle('GET', '/mt/vms/nope/audit', undefined).status).toBe(404);
  });

  it('/mt/vms/:id/audit names the actor the SAME way the real slice does — a name, or null for a platform actor', () => {
    // Real parity (MtVmsService.audit, 2026-09-19): `actorName` is the display name where the stored id names a
    // user, and null where it does not. Without this the timeline would show a name for every row in mock mode
    // and none against the real server — the mock flattering the app, which §4.0 exists to stop.
    const rows = handle('GET', '/mt/vms/vm1/audit', undefined).body as { actorUserId: string; actorName: string | null }[];
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) {
      expect(r).toHaveProperty('actorName');
      expect(r.actorName).toBe(r.actorUserId.startsWith('user:') ? r.actorUserId.slice('user:'.length) : null);
    }
  });

  it('placement answers in Azure\'s WORDS, and the unscored, restricted and no-quota regions are each their own state', () => {
    const a = handle('GET', '/mt/vms/placement?accountId=acc1&size=Standard_F8s_v2&regions=eastus,westeurope,uksouth,northeurope', undefined).body as {
      scores: { region: string; level: string | null; restricted: boolean; quotaAvailable: boolean | null; available: boolean }[]; best: string | null; note: string;
    };
    const by = Object.fromEntries(a.scores.map((s2) => [s2.region, s2]));
    expect(by.westeurope).toMatchObject({ level: 'high', available: true });
    // Medium capacity but NO quota: likely capacity, and still never available — the start would fail on quota (DA3).
    expect(by.eastus).toMatchObject({ level: 'medium', quotaAvailable: false, available: false });
    // A region Azure did not score is UNKNOWN (null), never Low; a size it does not offer is RESTRICTED.
    expect(by.uksouth).toMatchObject({ level: null, restricted: false, available: false });
    expect(by.northeurope).toMatchObject({ level: null, restricted: true, available: false });
    expect(a.best).toBe('westeurope');
    expect(a.note).toMatch(/capacity only/i);
    expect(a.note).toMatch(/quota/i);
    // Ranked as the real `rankPlacement` does: High > unknown > NO QUOTA > restricted. eastus (Medium, no quota) sits below
    // the unscored uksouth since DA3 — a region where the start would fail on quota is never a recommendation.
    expect(a.scores.map((s2) => s2.region)).toEqual(['westeurope', 'uksouth', 'eastus', 'northeurope']);
  });

  /** DA1 (2026-09-22): this test used to DEMAND the scheduled figure sit below the naive one — the server's
   *  double-counting error, written down as a demo requirement. The projection may sit on either side of the pace. */
  it('the forecast counts compute forward, and its basis follows the server rule (billed only after a week)', () => {
    type F = { projectedTotal: number; naiveProjection: number; spentSoFar: number; basis: string; assumptions: string[] };
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // The 5th: billed covers ~3 days — not yet a basis. DOMAIN §3: on an estimate basis the figure omits egress and
      // snapshots, and the mock must say so too, or it is more flattering than the product.
      vi.setSystemTime(new Date('2026-09-05T12:00:00Z'));
      const early = handle('GET', '/mt/cost/forecast', undefined).body as F;
      expect(early.basis).toBe('estimate');
      expect(early.assumptions.join(' ')).toMatch(/network egress and snapshots are NOT measured/);
      expect(early.projectedTotal).toBeGreaterThanOrEqual(early.spentSoFar);
      expect(early.assumptions.join(' ')).toMatch(/run exactly when their schedule or override says — the figure can be off EITHER way/);
      // The 15th: billed covers ~13 days — the basis, and it says what billed does and does not cover.
      vi.setSystemTime(new Date('2026-09-15T00:00:00Z'));
      const mid = handle('GET', '/mt/cost/forecast', undefined).body as F;
      expect(mid.basis).toBe('billed');
      expect(mid.assumptions.join(' ')).toMatch(/lags ~2 days/);
      expect(mid.assumptions.join(' ')).toMatch(/only the resources this product manages/);
    } finally {
      vi.useRealTimers();
    }
    setRole('operator');
    expect(handle('GET', '/mt/cost/forecast', undefined).status).toBe(403);
    setRole('admin');
  });

  it('the cost export mirrors the real route: role-gated, MTD-only, and it states its row count', () => {
    const mtd = () => {
      const n = new Date();
      return { from: new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), 1)).toISOString(), to: n.toISOString() };
    };
    const csv = handle('POST', '/v1/mt/observability/export', { kind: 'cost', format: 'csv', ...mtd() });
    expect(csv.status).toBe(200);
    expect(csv.headers?.['Content-Type']).toBe('text/csv');
    // The count rides a HEADER, as the real route sends it — the client reads it from there, not from the body.
    expect(Number(csv.headers?.['X-Row-Count'])).toBeGreaterThan(0);
    expect(String(csv.body).split('\n')[0]).toBe('orgId,boxAzureId,name,project,monthToDateUsd');

    const json = handle('POST', '/v1/mt/observability/export', { kind: 'cost', format: 'json', ...mtd() });
    expect((json.body as { v: number }).v).toBe(1);

    // A range that is not the current month-to-date window is REFUSED, not silently relabelled (DOMAIN §3).
    const bad = handle('POST', '/v1/mt/observability/export', { kind: 'cost', format: 'csv', from: '2026-01-01T00:00:00.000Z', to: '2026-01-31T00:00:00.000Z' });
    expect(bad.status).toBe(400);
    expect(String((bad.body as { message: string }).message)).toMatch(/month-to-date only/);

    // Money-viewers only — the same set the real @OrgRoles enforces.
    setRole('operator');
    expect(handle('POST', '/v1/mt/observability/export', { kind: 'cost', format: 'csv', ...mtd() }).status).toBe(403);
    setRole('admin');
  });

  it('the disk fixtures exercise MORE than one encryption state, so the badge is reviewable at all', () => {
    // Every mock disk said `platform` until 2026-09-19. A fixture that can only produce the happy state makes a
    // feature-complete component look trivial — the §4.0 real-ahead trap, where the mock quietly lowers the
    // experience rather than reflecting it.
    const keyOf = (vmId: string) =>
      (handle('GET', `/mt/vms/${vmId}/disks`, undefined).body as { encryption: string }[])[0].encryption;
    expect(keyOf('vm1')).toBe('platform');
    expect(keyOf('vm3')).toBe('customer');
    expect(keyOf('vm5')).toBe('unknown');
    const seen = new Set(['vm1', 'vm2', 'vm3', 'vm4', 'vm5'].map(keyOf));
    expect(seen.size).toBeGreaterThanOrEqual(3);
  });

  it('/mt/vms/:id/plan is the dry-run, and a BLOCKED box still wants to start (real engine parity)', () => {
    // vm1 is running with `manualOverride: 'run'` — already where it belongs, so there is nothing to do.
    const steady = handle('GET', '/mt/vms/vm1/plan', undefined).body as { action: string; willAct: boolean; reason: string; asOf: string };
    expect(steady.action).toBe('none');
    expect(steady.reason).toMatch(/^steady — manual override: run$/);
    expect(Number.isNaN(Date.parse(steady.asOf))).toBe(false); // a real instant, never pre-formatted text

    // vm3 is deallocated, wants to run, and its last start failed on price. In the REAL engine capacity/quota/price
    // are the OUTCOME of a past attempt and not a gate on the next one, so the action stays `start` and is merely
    // held — a mock that answered "nothing to do" here would teach the operator the opposite of the product.
    const blocked = handle('GET', '/mt/vms/vm3/plan', undefined).body as { action: string; willAct: boolean; reason: string };
    expect(blocked.action).toBe('start');
    expect(blocked.willAct).toBe(false);
    // The SAME sentence shape the real engine emits — `backing off after N failed start(s) — <the class's action>`.
    expect(blocked.reason).toMatch(/^backing off after \d+ failed start\(s\) — .+max-price/);

    expect(handle('GET', '/mt/vms/nope/plan', undefined).status).toBe(404);
  });

  /** The seeded org sits exactly at its Standard plan limit (5/5), so a probe box needs one more slot first.
   *  Upgrade is webhook-only in the mock too: the tier lands on the next billing read, which the GET performs. */
  const makeRoomForOneBox = () => {
    expect(handle('POST', '/billing/upgrade', { tier: 'professional' }).status).toBe(200);
    expect(handle('GET', '/billing/me', undefined).status).toBe(200);
  };

  it('removing an account takes its box records with it — and gives back the plan slots they held (2026-09-19)', () => {
    /**
     * RE-POINTED to the live route. This used to exercise `DELETE /accounts/:id`, a legacy mock handler for a route
     * the server no longer serves — and its cascade was the one thing the LIVE removal had lost: the real backend
     * deleted the account row alone, so its boxes' records stayed, were never refreshed (reconcile walks account by
     * account), and kept counting toward the plan's server limit. Both sides now cascade; this pins the mock half.
     */
    makeRoomForOneBox();
    const made = handle('POST', '/mt/vms', { name: 'cascade-probe', accountId: 'ac3' });
    expect(made.status).toBe(200);
    const countBefore = (handle('GET', '/mt/vms', undefined).body as unknown[]).length;

    expect(handle('DELETE', '/mt/accounts/ac3', undefined).status).toBe(204);

    const after = handle('GET', '/mt/vms', undefined).body as { name: string; accountId: string }[];
    expect(after.some((v) => v.accountId === 'ac3')).toBe(false);
    expect(after.length).toBe(countBefore - 1); // the slot it held is free again, not merely hidden
  });

  /**
   * PARITY WITH THE REAL ROUTE for the owner's period rule (2026-09-24). The mock imports the SAME
   * `resolveBillingInterval` the api does, so this cannot drift into teaching a flow the server refuses.
   */
  it('the mock refuses yearly → monthly exactly as the real route does, on both change paths', () => {
    // become a yearly customer the ordinary way: upgrade yearly, then the simulated webhook lands on the next read
    expect(handle('POST', '/billing/upgrade', { tier: 'professional', interval: 'year' }).status).toBe(200);
    expect((handle('GET', '/mt/billing', undefined).body as { billingInterval: string }).billingInterval).toBe('year');

    expect(handle('POST', '/billing/upgrade', { tier: 'enterprise', interval: 'month' }).status).toBe(400);
    expect(handle('POST', '/billing/downgrade', { tier: 'standard', interval: 'month' }).status).toBe(400);
    // …and the moves the owner ALLOWS still work: a higher tier keeps the year, and so does a lower one
    expect(handle('POST', '/billing/upgrade', { tier: 'enterprise' }).status).toBe(200);
    // webhook-only semantics: the parked tier lands on the next READ, so the downgrade below needs it applied first
    expect((handle('GET', '/mt/billing', undefined).body as { planTier: string; billingInterval: string }))
      .toMatchObject({ planTier: 'enterprise', billingInterval: 'year' }); // the year survived the tier change
    expect(handle('POST', '/billing/downgrade', { tier: 'professional' }).status).toBe(200);
    // (cancelling to Free is refused here for an unrelated, correct reason — the fixture's 5 boxes exceed the
    // Free cap — so it is not the assertion to make about the period rule.)
  });

  /**
   * D18 parity: the mock refuses exactly what the server refuses, so the console flow it teaches is the one that
   * actually works. A mock that accepted a blank reason would teach a screen the real route rejects.
   */
  it('terminate for abuse mirrors the real refusals, and refunds nothing', () => {
    setPlatformAdmin(true);
    const url = '/platform/billing/subscriptions/o-mock/terminate';
    expect(handle('POST', url, { reason: 'short' }).status).toBe(400);
    expect(handle('POST', url, { reason: '          ' }).status).toBe(400); // trimmed: whitespace is not a reason
    expect(handle('POST', url, { reason: 'chargeback fraud confirmed', expectedSubscriptionId: 'sub_other' }).status).toBe(409);
    const ok = handle('POST', url, { reason: 'chargeback fraud confirmed', expectedSubscriptionId: 'sub_mock' });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ terminated: true, refunded: false });
    expect((handle('GET', '/mt/billing', undefined).body as { planTier: string }).planTier).toBe('free');
  });

  it('terminate needs the PLATFORM role, not an org admin', () => {
    setPlatformAdmin(false);
    expect(handle('POST', '/platform/billing/subscriptions/o-mock/terminate', { reason: 'chargeback fraud confirmed' }).status).toBe(403);
  });

  it('the yearly-plan scenario makes the locked state demoable, and survives a state reset', () => {
    setScenario('yearly-plan');
    expect((handle('GET', '/mt/billing', undefined).body as { billingInterval: string; planTier: string }))
      .toMatchObject({ planTier: 'professional', billingInterval: 'year' });
    expect(handle('POST', '/billing/upgrade', { tier: 'enterprise', interval: 'month' }).status).toBe(400);
    // a reset that KEEPS the scenario must re-seed it, not leave the mock monthly while the switcher says yearly
    resetMockState();
    expect((handle('GET', '/mt/billing', undefined).body as { billingInterval: string }).billingInterval).toBe('year');
  });

  it('month → year on the SAME tier is an upgrade in the mock too (it was refused before the owner\'s rule)', () => {
    expect((handle('GET', '/mt/billing', undefined).body as { billingInterval: string }).billingInterval).toBe('month');
    expect(handle('POST', '/billing/upgrade', { tier: 'standard', interval: 'year' }).status).toBe(200);
    expect(handle('POST', '/billing/upgrade', { tier: 'standard', interval: 'month' }).status).toBe(400); // no change at all
  });

  it('removing an account REFUSES while one of its boxes is still being created, and removes nothing', () => {
    /**
     * A create still running would land a real, billing VM whose record the removal had just deleted — with no
     * account left through which anything could find it again. So the removal refuses and changes nothing.
     * The pending row comes from a real mock path — the 'create-in-flight' scenario, under which a create stays
     * `creating` — not from reaching into mock state. (It used to come from the retired legacy clone route.)
     */
    makeRoomForOneBox();
    setScenario('create-in-flight');
    const made = handle('POST', '/mt/vms', { name: 'spot-in-flight', accountId: 'ac4' });
    expect(made.status).toBe(200);
    expect(made.body as { powerState: string; accountId: string; azureId: string }).toMatchObject({ powerState: 'creating', accountId: 'ac4' });
    expect((made.body as { azureId: string }).azureId).toMatch(/^pending:/); // the real pending reservation's shape

    const accountsBefore = (handle('GET', '/mt/accounts', undefined).body as { id: string }[]).map((a) => a.id);
    const boxesBefore = (handle('GET', '/mt/vms', undefined).body as unknown[]).length;

    const refused = handle('DELETE', '/mt/accounts/ac4', undefined);
    expect(refused.status).toBe(409);
    expect(String((refused.body as { message?: string; error?: string }).message ?? (refused.body as { error?: string }).error))
      .toMatch(/still being created \(1\)/);
    expect((handle('GET', '/mt/accounts', undefined).body as { id: string }[]).map((a) => a.id)).toEqual(accountsBefore);
    expect((handle('GET', '/mt/vms', undefined).body as unknown[]).length).toBe(boxesBefore);
  });

  it('/mt/eviction-history carries each row\'s box by its AZURE id, as the real route does (2026-09-19)', () => {
    const body = handle('GET', '/mt/eviction-history', undefined).body as { events: { action: string; vmId: string | null; createdAt: string }[]; bySku: unknown[] };
    const vm1 = body.events.filter((e) => e.vmId === '/x/vm1');
    expect(vm1.map((e) => e.action).sort()).toEqual(['evicted', 'recovered']);
    expect(body.events.every((e) => ['evicted', 'recovered', 'capacity-blocked', 'stop-cause-corrected'].includes(e.action))).toBe(true);
    const times = body.events.map((e) => e.createdAt);
    expect(times).toEqual([...times].sort().reverse()); // newest first
    expect(body.bySku.length).toBeGreaterThan(0);
  });

  it('event-source deliveries carry the FULL contract shape, and the tie rows really share a millisecond (2026-09-19)', () => {
    const page = handle('GET', '/mt/event-sources/deliveries?endpointId=es_7f31c0a95e4b', undefined).body as { rows: Record<string, unknown>[] };
    for (const r of page.rows) {
      expect(r).toEqual(expect.objectContaining({ headers: expect.any(Object), body: expect.any(Object), actions: expect.any(Array), durationMs: expect.any(Number) }));
    }
    const tie = page.rows.filter((r) => r._id === 'evt-d7a1560cb98e34f21d05a6c8' || r._id === 'evt-e33b8a0f6d24971c5e83b0a2');
    expect(tie).toHaveLength(2);
    expect(tie[0].receivedAt).toBe(tie[1].receivedAt); // the case the keyset cursor exists for — every run, not sometimes
  });

  it('no Entra event source shows ACCEPTED deliveries — the real build refuses them all (2026-09-19)', () => {
    const sources = handle('GET', '/mt/event-sources', undefined).body as { endpointId: string; authMode: string }[];
    const entra = sources.filter((s) => s.authMode === 'eventgrid-entra').map((s) => s.endpointId);
    expect(entra.length).toBeGreaterThan(0); // the state is demoable
    for (const id of entra) {
      const page = handle('GET', `/mt/event-sources/deliveries?endpointId=${id}`, undefined).body as { rows: { outcome: string }[] };
      expect(page.rows.every((r) => r.outcome !== 'accepted')).toBe(true);
    }
  });

  it('resetMockState re-seeds the SP accounts — a removed account does not leak into the next test (2026-09-19)', () => {
    expect(handle('DELETE', '/mt/accounts/ac4', undefined).status).toBe(204);
    expect((handle('GET', '/mt/accounts', undefined).body as { id: string }[]).some((a) => a.id === 'ac4')).toBe(false);
    resetMockState();
    expect((handle('GET', '/mt/accounts', undefined).body as { id: string }[]).some((a) => a.id === 'ac4')).toBe(true);
  });

  it('event-source routes accept ANY account of the org, as the real ones do — not only the fixture accounts', () => {
    // ac4 has no prerequisite fixture; the real routes resolve it through the org's accounts repo all the same.
    expect((handle('GET', '/mt/event-sources/prerequisites/ac4', undefined).body as { verdict: string }).verdict).toBe('registered');
    expect(handle('POST', '/mt/event-sources', { accountId: 'ac4', authMode: 'eventgrid-secret' }).status).toBe(200);
    // …and refuse, in the route's order, a malformed id, a foreign one, and a missing or unknown mode.
    expect(handle('GET', '/mt/event-sources/prerequisites/bad%20id', undefined).status).toBe(400);
    expect((handle('GET', '/mt/event-sources/prerequisites/nope', undefined).body as { message: string }).message).toMatch(/no such account/);
    expect(handle('POST', '/mt/event-sources', { accountId: 'ac4' }).status).toBe(400);
    expect(handle('POST', '/mt/event-sources', { accountId: 'ac4', authMode: 'carrier-pigeon' }).status).toBe(400);
  });

  it('a created source points at ITS OWN endpoint, and each key is fresh and server-shaped (2026-09-19)', () => {
    const a = handle('POST', '/mt/event-sources', { accountId: 'ac4', authMode: 'eventgrid-secret' }).body as { source: { endpointId: string; webhookPath: string }; oneTimeSecret: string };
    expect(a.source.webhookPath).toBe(`/ingest/azure/${a.source.endpointId}`);
    expect(a.oneTimeSecret).toMatch(/^[A-Za-z0-9_-]{32}$/); // base64url of 24 bytes, no prefix — never a payment-key look-alike
    const rotated = handle('POST', `/mt/event-sources/${a.source.endpointId}/rotate-key`, undefined).body as { oneTimeSecret: string };
    expect(rotated.oneTimeSecret).not.toBe(a.oneTimeSecret); // a rotation that returned the same key would rotate nothing
  });

  it('the org-scoped VM operations keep the REAL routes\' contract — roles, statuses, spot-only refusals (2026-09-19)', () => {
    setRole('operator');
    expect(handle('POST', '/mt/vms/vm1/resize', { size: 'Standard_D4s_v5' }).status).toBe(200); // operators may resize
    expect(handle('POST', '/mt/vms/vm1/run-command', { script: 'id' }).status).toBe(403); // org-admin only
    expect(handle('POST', '/mt/vms/vm1/release', {}).status).toBe(403);
    expect(handle('POST', '/mt/vms/vm1/disks', { sizeGiB: 64, sku: 'Premium_LRS' }).status).toBe(201); // Nest's POST default
    expect(handle('POST', '/mt/vms/vm1/disks', { sizeGiB: 64, sku: 'Gold' }).status).toBe(400);
    expect(handle('POST', '/mt/vms/vm1/snapshots', { source: 'os' }).status).toBe(201);
    // spot-only operations refuse an on-demand box with the real message
    const od = handle('POST', '/mt/vms/vm5/max-price', { maxPrice: -1 });
    expect(od.status).toBe(400);
    expect((od.body as { message: string }).message).toMatch(/spot servers only/);
    setRole('auditor'); // read-only oversight: may look, may not operate
    expect(handle('POST', '/mt/vms/vm1/redeploy', {}).status).toBe(403);
    setRole('admin');
    // At the plan limit a clone is refused like a create (402) — measured, then room is made and it must succeed.
    expect(handle('POST', '/mt/vms/vm4/clone', { name: 'web-clone' }).status).toBe(402);
    makeRoomForOneBox();
    const cloned = handle('POST', '/mt/vms/vm4/clone', { name: 'web-clone' });
    expect(cloned.status).toBe(201);
    // lands `starting`, as the real clone does after it confirms — never `creating` (vms.repo markProvisioned)
    expect((cloned.body as { powerState: string }).powerState).toBe('starting');
    expect(handle('GET', '/mt/vms/vm1/disks', undefined).status).toBe(200);
    expect(handle('GET', '/mt/vms/nope/disks', undefined).status).toBe(404);
  });

  it('RBAC: platform user management follows the PLATFORM role, never the org role (T11)', () => {
    setRole('admin'); // an ORG admin …
    expect(handle('GET', '/users', undefined).status).toBe(403); // … is not the platform admin
    expect(handle('PUT', '/users/u1/role', { role: 'operator' }).status).toBe(403);
    expect(handle('DELETE', '/users/u2', undefined).status).toBe(403);
    setPlatformAdmin(true);
    setRole('auditor'); // the org role does not matter to a platform route
    expect(handle('GET', '/users', undefined).status).toBe(200);
    // 2FA returns the platform role too, exactly as /auth/me does
    expect((handle('POST', '/auth/login/2fa', { code: '123456' }).body as { role: string }).role).toBe('admin');
    setPlatformAdmin(false);
    expect((handle('POST', '/auth/login/2fa', { code: '123456' }).body as { role: string }).role).toBe('operator');
  });

  it('cannot demote the last admin (409)', () => {
    setPlatformAdmin(true);
    const r = handle('PUT', '/users/u1/role', { role: 'operator' }); // u1 is the only admin
    expect(r.status).toBe(409);
  });

  it('RBAC: box create is gated — operator 403 with nothing created, admin 200 (starting)', () => {
    makeRoomForOneBox();
    const before = (handle('GET', '/mt/vms', undefined).body as unknown[]).length;
    setRole('operator');
    expect(handle('POST', '/mt/vms', { name: 'spot-x', accountId: 'ac3' }).status).toBe(403);
    expect((handle('GET', '/mt/vms', undefined).body as unknown[]).length).toBe(before);
    setRole('admin');
    const r = handle('POST', '/mt/vms', { name: 'spot-x', accountId: 'ac3' });
    expect(r.status).toBe(200);
    expect((r.body as { powerState: string }).powerState).toBe('starting'); // a finished create; see 'create-in-flight'
  });

  it('eviction summary excludes legacy and expired reports and does not invent placement history', () => {
    const body = handle('GET', '/mt/eviction', undefined).body as { evictions30d: number; perSku: unknown[]; causeCoverage: { provenance: string; coverage: string; limited: number } };
    expect(body).toMatchObject({ evictions30d: 0, perSku: [], causeCoverage: { provenance: 'durable', coverage: 'partial', limited: 1 } });
  });

  // ── M9 idle / workload + M10 access + schedule (SaasBoxDetail design-conformance endpoints) ──
  describe('per-box detail endpoints (M9/M10/workload/schedule)', () => {
    it('GET /mt/idle/vms/:id returns a contract-faithful VmIdleStatus with cost honesty (never $0)', () => {
      const r = handle('GET', '/mt/idle/vms/vm1', undefined);
      expect(r.status).toBe(200);
      const s = r.body as { workload: string; policy: { idleThresholdMin: number; enabledWorkloads: string[] }; phase: string; costDisclosure: string };
      expect(['interactive', 'serving', 'k8s']).toContain(s.workload);
      expect(s.policy.idleThresholdMin).toBeGreaterThanOrEqual(5);
      expect(s.costDisclosure).toMatch(/disk \+ public IP still bill/i);
      expect(s.costDisclosure).not.toMatch(/\$0|free/i);
    });

    it('idle status keeps spot/power-state DISTINCT from idle (an evicted box → skipped-spot-state, not idle)', () => {
      // vm2 is deallocated + evicted in the seed → an eviction concern, NEVER "idle".
      const s = handle('GET', '/mt/idle/vms/vm2', undefined).body as { phase: string; skipReason: string };
      expect(s.phase).toBe('skipped-spot-state');
      expect(s.skipReason).toBe('evicted-or-recovering');
    });

    it('idle status preserves the DISTINCT spot start-failure class (price-blocked → start-failing, NOT not-running)', () => {
      // codex #4: vm3 is a 'spot_price_too_low' block in the seed — it must surface as a start-failure, never collapse
      // to plain "not running" (price ≠ capacity ≠ quota ≠ sku, DOMAIN §4).
      const s = handle('GET', '/mt/idle/vms/vm3', undefined).body as { phase: string; skipReason: string };
      expect(s.phase).toBe('skipped-spot-state');
      expect(s.skipReason).toBe('start-failing');
    });

    it('idle status under the capacity scenario marks the box capacity-blocked (not idle / not-running)', () => {
      setScenario('capacity');
      const s = handle('GET', '/mt/idle/vms/vm1', undefined).body as { phase: string; skipReason: string };
      expect(s.phase).toBe('skipped-spot-state');
      expect(s.skipReason).toBe('capacity-blocked');
    });

    // ── mock-idle-1: the mock idle phase mirrors the REAL rule (mt-idle.service spotStateOf/phaseOf + decideVmIdle) ──
    // Real rule: only evicted / capacity-blocked / start-failing (quota, price, sku) map to 'skipped-spot-state'. EVERY
    // other power state (deallocated, stopped, starting, stopping, deallocating, unknown) is spot state 'off', which
    // decideVmIdle turns into skipReason 'not-running' and phaseOf into phase 'active' — never 'skipped-spot-state'.
    describe('idle phase parity with the real rule (mock-idle-1)', () => {
      type Idle = { phase: string; skipReason: string | null };
      const idle = (id: string) => handle('GET', `/mt/idle/vms/${id}`, undefined).body as Idle;

      it('a plain STOPPED box (no start error, not evicted) is phase active / not-running — NOT skipped-spot-state', () => {
        // vm4 is the seeded deallocated box with no evictedAt and no lastStartError.
        const vm = handle('GET', '/mt/vms/vm4', undefined).body as { powerState: string };
        expect(vm.powerState).toBe('deallocated');
        const s = idle('vm4');
        expect(s.phase).not.toBe('skipped-spot-state');
        expect(s.phase).toBe('active');
        expect(s.skipReason).toBe('not-running');
      });

      it.each(['deallocating', 'starting'])('a box in the transitional power state %s is "off" in the real rule → active / not-running', (state) => {
        // The mock produces both through its own ops: stop → deallocating, start → starting.
        expect(handle('POST', `/mt/vms/vm1/${state === 'starting' ? 'start' : 'stop'}`, {}).status).toBe(200);
        expect((handle('GET', '/mt/vms/vm1', undefined).body as { powerState: string }).powerState).toBe(state);
        const s = idle('vm1');
        expect(s.phase).toBe('active');
        expect(s.skipReason).toBe('not-running');
      });

      it('price-blocked / quota-blocked / capacity-blocked boxes are skipped-spot-state with their own class', () => {
        expect(idle('vm3')).toMatchObject({ phase: 'skipped-spot-state', skipReason: 'start-failing' }); // spot_price_too_low
        setScenario('quota');
        expect(idle('vm1')).toMatchObject({ phase: 'skipped-spot-state', skipReason: 'start-failing' });
        setScenario('capacity');
        expect(idle('vm1')).toMatchObject({ phase: 'skipped-spot-state', skipReason: 'capacity-blocked' });
      });

      it('under the capacity scenario a price-blocked box keeps ITS class (one recorded class, as the box list resolves it)', () => {
        setScenario('capacity');
        expect(idle('vm3')).toMatchObject({ phase: 'skipped-spot-state', skipReason: 'start-failing' });
        const row = (handle('GET', '/mt/vms', undefined).body as Array<{ id: string; lastStartError: string | null }>).find((v) => v.id === 'vm3');
        expect(row?.lastStartError).toBe('spot_price_too_low');
      });

      it('a start Azure ACCEPTED that has not come up is a PRIOR failure, not a block (real isStartPending): the box reads active / not-running', () => {
        expect(idle('vm3')).toMatchObject({ phase: 'skipped-spot-state', skipReason: 'start-failing' });
        setMockIdleFacts('vm3', { startAcceptedAt: new Date(Date.now() - 60_000).toISOString() });
        expect(idle('vm3')).toMatchObject({ phase: 'active', skipReason: 'not-running' });
        // a box that now wants to be STOPPED is not waiting for anything → the recorded class counts again
        setMockIdleFacts('vm3', { desiredState: 'stopped' });
        expect(idle('vm3')).toMatchObject({ phase: 'skipped-spot-state', skipReason: 'start-failing' });
        // an unparseable instant is not an accepted start (a damaged row)
        setMockIdleFacts('vm3', { desiredState: 'running', startAcceptedAt: 'not-a-date' });
        expect(idle('vm3')).toMatchObject({ phase: 'skipped-spot-state', skipReason: 'start-failing' });
        // …and the evicted box stays evicted whatever was accepted (spotStateOf checks evictedAt first)
        setMockIdleFacts('vm2', { startAcceptedAt: new Date(Date.now() - 60_000).toISOString() });
        expect(idle('vm2')).toMatchObject({ phase: 'skipped-spot-state', skipReason: 'evicted-or-recovering' });
      });

      it('an evicted box is skipped-spot-state / evicted-or-recovering', () => {
        expect(idle('vm2')).toMatchObject({ phase: 'skipped-spot-state', skipReason: 'evicted-or-recovering' });
      });

      it('a running box is evaluated by the idle policy (never a spot skip, never not-running)', () => {
        const s = idle('vm1');
        expect(s.phase).not.toBe('skipped-spot-state');
        expect(s.skipReason).not.toBe('not-running');
        expect(['active', 'idle-candidate', 'grace', 'suppressed', 'boot-grace']).toContain(s.phase);
      });
    });

    // ── mock-idle-2: for a RUNNING box the mock follows the real order of checks (decideVmIdle, idle-decision.ts):
    //   spot guard → policy-disabled → desired≠running (not-running) → manual-override → workload-not-enabled →
    //   coarse-signal-disallowed → boot-grace / post-wake unknown-activity → suppressed → protected-job lease
    //   (active-workload) → non-interactive health → fresh traffic → unknown-activity (no activity) → signal-stale →
    //   within-threshold → grace → stop. phase mapping = mt-idle.service phaseOf. ──
    describe('idle phase parity with the real rule, running boxes (mock-idle-2)', () => {
      type Idle = { phase: string; skipReason: string | null; stopAt: string | null; suppressedUntil: string | null };
      const idle = (id: string) => handle('GET', `/mt/idle/vms/${id}`, undefined).body as Idle;
      const minAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
      const inMin = (m: number) => new Date(Date.now() + m * 60_000).toISOString();
      // vm5 = running on-demand box, no manual override, desiredState running, interactive, default policy (enabled).
      const baseline = () => { expect(idle('vm5').skipReason).not.toBe('not-running'); };

      it('(1) a sticky manual RUN override reads active / manual-override while the policy is enabled; the budget backstop lifts it', () => {
        // vm1 is the seeded running box with manualOverride "run".
        expect(idle('vm1')).toMatchObject({ phase: 'active', skipReason: 'manual-override' });
        // the policy being DISABLED is checked before the override (real order)
        handle('PUT', '/mt/idle/vms/vm1/policy', { enabled: false });
        expect(idle('vm1')).toMatchObject({ phase: 'active', skipReason: 'policy-disabled' });
        // idleOverridesSticky (the budget backstop) makes the idle rule evaluate the box despite the override
        handle('PUT', '/mt/idle/vms/vm1/policy', { enabled: true, idleOverridesSticky: true });
        expect(idle('vm1').skipReason).toBe('within-threshold');
      });

      it('(2) a running box whose intent is "stopped" (no override) reads active / not-running', () => {
        baseline();
        setMockIdleFacts('vm5', { desiredState: 'stopped' });
        expect(idle('vm5')).toMatchObject({ phase: 'active', skipReason: 'not-running' });
      });

      it('(3) boot grace: just-woken box reads boot-grace; after it, a signal that predates the wake is unknown-activity', () => {
        baseline();
        setMockIdleFacts('vm5', { lastBecameRunningAt: minAgo(2) }); // default bootGraceMin is 10
        expect(idle('vm5')).toMatchObject({ phase: 'boot-grace', skipReason: 'boot-grace' });
        setMockIdleFacts('vm5', { lastBecameRunningAt: minAgo(20), lastSignalReceivedAt: minAgo(30), agentLive: false });
        expect(idle('vm5')).toMatchObject({ phase: 'active', skipReason: 'unknown-activity' });
        // past boot grace WITH a post-wake signal the box is evaluated normally again
        setMockIdleFacts('vm5', { lastSignalReceivedAt: minAgo(0.5) });
        expect(['boot-grace', 'unknown-activity']).not.toContain(idle('vm5').skipReason);
      });

      it('(4) an active protected-job lease within its TTL reads active / active-workload; an expired or inactive lease is ignored', () => {
        baseline();
        setMockIdleFacts('vm5', { protectedJob: { active: true, leaseUntil: inMin(30) } });
        expect(idle('vm5')).toMatchObject({ phase: 'active', skipReason: 'active-workload' });
        setMockIdleFacts('vm5', { protectedJob: { active: true, leaseUntil: minAgo(1) } });
        expect(idle('vm5').skipReason).not.toBe('active-workload');
        setMockIdleFacts('vm5', { protectedJob: { active: false, leaseUntil: inMin(30) } });
        expect(idle('vm5').skipReason).not.toBe('active-workload');
      });

      it('(5) signal freshness: a stale or never-received signal reads signal-stale; no activity data at all reads unknown-activity', () => {
        baseline();
        setMockIdleFacts('vm5', { lastSignalReceivedAt: minAgo(60) }); // default signalFreshnessSec is 180
        expect(idle('vm5')).toMatchObject({ phase: 'active', skipReason: 'signal-stale', stopAt: null });
        setMockIdleFacts('vm5', { lastSignalReceivedAt: null });
        expect(idle('vm5')).toMatchObject({ phase: 'active', skipReason: 'signal-stale' });
        setMockIdleFacts('vm5', { lastActiveAt: null });
        expect(idle('vm5')).toMatchObject({ phase: 'active', skipReason: 'unknown-activity' });
      });

      it('(step 10) a non-interactive workload opted in by policy reads active / active-workload unless its health is up; interactive ignores health', () => {
        handle('PUT', '/mt/idle/vms/vm5/workload', { workload: 'serving' });
        handle('PUT', '/mt/idle/vms/vm5/policy', { enabled: true }); // opts serving in
        expect(idle('vm5').skipReason).not.toBe('active-workload'); // seeded health is up → healthy-but-quiet, evaluated
        setMockIdleFacts('vm5', { health: 'down' });
        expect(idle('vm5')).toMatchObject({ phase: 'active', skipReason: 'active-workload' });
        setMockIdleFacts('vm5', { health: 'unknown' });
        expect(idle('vm5')).toMatchObject({ phase: 'active', skipReason: 'active-workload' });
        handle('PUT', '/mt/idle/vms/vm5/workload', { workload: 'interactive' });
        expect(idle('vm5').skipReason).not.toBe('active-workload'); // health is read only for non-interactive boxes
      });

      it('(step 11) fresh traffic reads active / active-workload; stale traffic is ignored (the stale signal itself decides)', () => {
        baseline();
        setMockIdleFacts('vm5', { trafficPresent: true }); // seeded live agent → the signal is fresh
        expect(idle('vm5')).toMatchObject({ phase: 'active', skipReason: 'active-workload' });
        setMockIdleFacts('vm5', { lastSignalReceivedAt: minAgo(60) }); // freshness window is 180 s
        expect(idle('vm5')).toMatchObject({ phase: 'active', skipReason: 'signal-stale' });
        setMockIdleFacts('vm5', { trafficPresent: false, lastSignalReceivedAt: minAgo(0.5) });
        expect(idle('vm5').skipReason).not.toBe('active-workload');
      });

      // The switcher shows each outcome that has no other control: every scenario below is a READ-ONLY overlay on the
      // running build agent (vm5), and leaving it restores the baseline card.
      it.each([
        ['idle-desired-stopped', { phase: 'active', skipReason: 'not-running' }],
        ['idle-boot-grace', { phase: 'boot-grace', skipReason: 'boot-grace' }],
        ['idle-lease', { phase: 'active', skipReason: 'active-workload' }],
        ['idle-stale', { phase: 'active', skipReason: 'signal-stale' }],
        ['idle-grace', { phase: 'grace', skipReason: null }],
      ] as const)('the %s scenario shows its outcome on the running build agent and nothing is stored', (scenario, expected) => {
        const baseline = idle('vm5');
        expect(baseline).toMatchObject({ phase: 'idle-candidate', skipReason: null }); // seed: past threshold + grace → stop
        setScenario(scenario);
        expect(idle('vm5')).toMatchObject(expected);
        // the other boxes' idle cards do not change with these scenarios
        expect(idle('vm1')).toMatchObject({ phase: 'active', skipReason: 'manual-override' });
        expect(idle('vm4')).toMatchObject({ phase: 'active', skipReason: 'not-running' });
        setScenario('healthy');
        expect(idle('vm5')).toMatchObject({ phase: baseline.phase, skipReason: baseline.skipReason });
      });

      it('idle-grace counts down to a future stop time; idle-desired-stopped reaches the box list and the box page as well', () => {
        setScenario('idle-grace');
        expect(Date.parse(idle('vm5').stopAt as string)).toBeGreaterThan(Date.now());
        setScenario('idle-desired-stopped');
        const list = handle('GET', '/mt/vms', undefined).body as Array<{ id: string; powerState: string; desiredState: string }>;
        expect(list.find((v) => v.id === 'vm5')).toMatchObject({ powerState: 'running', desiredState: 'stopped' });
        expect(handle('GET', '/mt/vms/vm5', undefined).body).toMatchObject({ powerState: 'running', desiredState: 'stopped' });
      });

      it('the seeded vm1 card matches the real rule (running + sticky manual run + policy on → active / manual-override, no countdown)', () => {
        const s = handle('GET', '/mt/idle/vms/vm1', undefined).body as Idle & { policy: { enabled: boolean; idleOverridesSticky: boolean } };
        expect(s.policy).toMatchObject({ enabled: true, idleOverridesSticky: false });
        expect(s).toMatchObject({ phase: 'active', skipReason: 'manual-override', stopAt: null, suppressedUntil: null });
      });

      it('past threshold+grace the real rule says stop (phase idle-candidate, no skip reason, no countdown); inside grace it counts down', () => {
        expect(idle('vm5')).toMatchObject({ phase: 'idle-candidate', skipReason: null, stopAt: null }); // seed: 42 min idle > 30+5
        setMockIdleFacts('vm5', { lastActiveAt: minAgo(32) }); // inside the 5-minute grace window
        const g = idle('vm5');
        expect(g).toMatchObject({ phase: 'grace', skipReason: null });
        expect(Date.parse(g.stopAt as string)).toBeGreaterThan(Date.now());
      });
    });

    it('PUT /mt/idle/vms/:id/policy is org-admin only (operator → 403, admin → 200, audited)', () => {
      setRole('operator');
      expect(handle('PUT', '/mt/idle/vms/vm1/policy', { enabled: false }).status).toBe(403);
      setRole('admin');
      const before = (handle('GET', '/mt/vms/vm1/audit', undefined).body as unknown[]).length;
      const r = handle('PUT', '/mt/idle/vms/vm1/policy', { enabled: false });
      expect(r.status).toBe(200);
      expect((r.body as { enabled: boolean }).enabled).toBe(false);
      const after = (handle('GET', '/mt/vms/vm1/audit', undefined).body as unknown[]).length;
      expect(after).toBeGreaterThan(before); // §4.0 audit side-effect
    });

    it('policy validation: idleThresholdMin out of the 5..1440 contract bound → 400', () => {
      expect(handle('PUT', '/mt/idle/vms/vm1/policy', { idleThresholdMin: 2 }).status).toBe(400);
      expect(handle('PUT', '/mt/idle/vms/vm1/policy', { graceMin: 999 }).status).toBe(400);
    });

    it('turning idle ON for a k8s box opts the workload in (workload-aware default-off)', () => {
      handle('PUT', '/mt/idle/vms/vm1/workload', { workload: 'k8s' }); // → k8s: auto-sleep OFF by default
      let s = handle('GET', '/mt/idle/vms/vm1', undefined).body as { workload: string; policy: { enabled: boolean; enabledWorkloads: string[] } };
      expect(s.workload).toBe('k8s');
      expect(s.policy.enabledWorkloads).not.toContain('k8s'); // default-off for k8s
      handle('PUT', '/mt/idle/vms/vm1/policy', { enabled: true }); // turning it on opts k8s in
      s = handle('GET', '/mt/idle/vms/vm1', undefined).body as { workload: string; policy: { enabled: boolean; enabledWorkloads: string[] } };
      expect(s.policy.enabledWorkloads).toContain('k8s');
    });

    it('PUT /mt/idle/vms/:id/workload is org-admin only and validates the enum', () => {
      setRole('operator');
      expect(handle('PUT', '/mt/idle/vms/vm1/workload', { workload: 'serving' }).status).toBe(403);
      setRole('admin');
      expect(handle('PUT', '/mt/idle/vms/vm1/workload', { workload: 'bogus' }).status).toBe(400);
      expect(handle('PUT', '/mt/idle/vms/vm1/workload', { workload: 'serving' }).status).toBe(200);
    });

    it('POST /mt/idle/vms/:id/keep-awake is operator+ and validates minutes (15..1440)', () => {
      setRole('auditor');
      expect(handle('POST', '/mt/idle/vms/vm1/keep-awake', { minutes: 60 }).status).toBe(403);
      setRole('operator');
      expect(handle('POST', '/mt/idle/vms/vm1/keep-awake', { minutes: 5 }).status).toBe(400);
      const r = handle('POST', '/mt/idle/vms/vm1/keep-awake', { minutes: 60 });
      expect(r.status).toBe(200);
      expect((r.body as { suppressedUntil: string }).suppressedUntil).toBeTruthy();
      // vm1 is RUNNING in the fresh seed but holds a sticky manual RUN, which the real rule checks BEFORE keep-awake
      // (mock-idle-2) — so lift the override first; the box then reads as suppressed (idle sleep deferred).
      expect(handle('POST', '/mt/vms/vm1/clear-override', {}).status).toBe(200);
      const s = handle('GET', '/mt/idle/vms/vm1', undefined).body as { phase: string; suppressedUntil: string | null };
      expect(s.phase).toBe('suppressed');
      expect(s.suppressedUntil).toBeTruthy();
    });

    it('GET /mt/vms/:id projects the real maxPrice + the DISTINCT spot start-block class + its action (codex #3/#4)', () => {
      // vm3 is a 'spot_price_too_low' block with a capped bid (0.2) in the seed.
      const v = handle('GET', '/mt/vms/vm3', undefined).body as { maxPrice: number; lastStartError: string; startBlockReason: string; capacityBlocked: boolean; quotaBlocked: boolean };
      expect(v.maxPrice).toBe(0.2); // the real capped bid, NOT a hardcoded "on-demand"
      expect(v.lastStartError).toBe('spot_price_too_low'); // DISTINCT class (not collapsed to capacity)
      expect(v.capacityBlocked).toBe(false); // price ≠ capacity (DOMAIN §4)
      expect(v.quotaBlocked).toBe(false);
      expect(v.startBlockReason).toMatch(/raise the max-price/i); // the RIGHT operator action for THIS class
      // a healthy box has no start-block + an up-to-on-demand bid
      const h = handle('GET', '/mt/vms/vm1', undefined).body as { maxPrice: number; lastStartError: string | null; startBlockReason: string | null };
      expect(h.maxPrice).toBe(-1);
      expect(h.lastStartError).toBeNull();
      expect(h.startBlockReason).toBeNull();
    });

    it('GET /mt/vms list projection carries workload + cost-honest per-box rates (Boxes screen #2/#3)', () => {
      const list = handle('GET', '/mt/vms', undefined).body as Array<{ id: string; workload: string; computeRatePerHr: number | null; idleRatePerHr: number | null; rateCurrency: string }>;
      expect(list.length).toBeGreaterThan(0);
      for (const v of list) {
        // every box carries a workload (operator-set; the SAME value the detail screen uses)
        expect(['interactive', 'serving', 'k8s']).toContain(v.workload);
        // idle (disk + IP) rate is ALWAYS disclosed and POSITIVE — never $0/free (DOMAIN §3)
        expect(v.idleRatePerHr).not.toBeNull();
        expect(v.idleRatePerHr as number).toBeGreaterThan(0);
        expect(v.rateCurrency).toBe('USD');
      }
      // vm1 (interactive, F8) has a known compute rate; the workload matches the seed (vm3 = serving).
      const byId = Object.fromEntries(list.map((v) => [v.id, v]));
      expect(byId.vm1.workload).toBe('interactive');
      expect(byId.vm3.workload).toBe('serving');
      expect(byId.vm1.computeRatePerHr).toBeGreaterThan(0);
    });

    it('GET /mt/vms list reflects an operator-set workload change (consistent with the detail screen)', () => {
      handle('PUT', '/mt/idle/vms/vm1/workload', { workload: 'k8s' });
      const list = handle('GET', '/mt/vms', undefined).body as Array<{ id: string; workload: string }>;
      expect(list.find((v) => v.id === 'vm1')?.workload).toBe('k8s'); // the list + detail agree (shared per-VM map)
    });

    it('GET /v1/mt/vms/:id/access returns a cost-honest AccessViewV1 (public IP still bills)', () => {
      const r = handle('GET', '/v1/mt/vms/vm1/access', undefined);
      expect(r.status).toBe(200);
      const a = r.body as { accessMode: string; cost: { line: string; hasStaticIpCost: boolean }; capabilities: { cloud: string } };
      expect(a.accessMode).toBe('public');
      expect(a.cost.hasStaticIpCost).toBe(true);
      expect(a.cost.line).toMatch(/bill/i);
      expect(a.cost.line).not.toMatch(/free/i);
      expect(a.capabilities.cloud).toBe('azure');
    });

    it('PUT /v1/mt/vms/:id/access-mode is operator+ and flips to private (Bastion mgmt)', () => {
      setRole('auditor');
      expect(handle('PUT', '/v1/mt/vms/vm1/access-mode', { mode: 'private' }).status).toBe(403);
      setRole('operator');
      const r = handle('PUT', '/v1/mt/vms/vm1/access-mode', { mode: 'private' });
      expect(r.status).toBe(200);
      const a = r.body as { accessMode: string; mgmtAccess: string; cost: { hasStaticIpCost: boolean } };
      expect(a.accessMode).toBe('private');
      expect(a.mgmtAccess).toBe('bastion');
      expect(a.cost.hasStaticIpCost).toBe(false); // no public IP, but the Bastion still bills (disclosed in the line)
    });

    it('access-mode under the error scenario returns 503 (→ the UI rolls back)', () => {
      setScenario('error');
      expect(handle('PUT', '/v1/mt/vms/vm1/access-mode', { mode: 'private' }).status).toBe(503);
    });

    it('GET/PUT /mt/vms/:id/schedule: read, edit (operator+), the no-schedule edge + turning OFF', () => {
      const sched = handle('GET', '/mt/vms/vm1/schedule', undefined).body as { enabled: boolean; openUk: string };
      expect(sched.enabled).toBe(true);
      expect(sched.openUk).toBe('08:00');
      // vm4 demos NO schedule (always-on / manual) — the edge state
      expect((handle('GET', '/mt/vms/vm4/schedule', undefined).body as { enabled: boolean }).enabled).toBe(false);
      // RBAC: an auditor cannot edit the schedule
      setRole('auditor');
      expect(handle('PUT', '/mt/vms/vm1/schedule', { enabled: true, openUk: '09:00', closeUk: '18:00', days: [1, 2, 3, 4, 5] }).status).toBe(403);
      // operator can; bad time → 400
      setRole('operator');
      expect(handle('PUT', '/mt/vms/vm1/schedule', { enabled: true, openUk: '25:00', closeUk: '18:00', days: [1] }).status).toBe(400);
      // days are ISO 1..7 (canonical backend): 0 is out of range → 400 (was valid under the old 0..6 encoding)
      expect(handle('PUT', '/mt/vms/vm1/schedule', { enabled: true, openUk: '09:00', closeUk: '18:00', days: [0] }).status).toBe(400);
      expect(handle('PUT', '/mt/vms/vm1/schedule', { enabled: true, openUk: '09:00', closeUk: '18:00', days: [8] }).status).toBe(400);
      const r = handle('PUT', '/mt/vms/vm1/schedule', { enabled: true, openUk: '09:00', closeUk: '18:00', days: [1, 2, 3, 4, 5] });
      expect(r.status).toBe(200);
      expect((r.body as { openUk: string }).openUk).toBe('09:00');
      // ISO Sunday (7) is now accepted and round-trips (was rejected under 0..6)
      const sun = handle('PUT', '/mt/vms/vm1/schedule', { enabled: true, openUk: '09:00', closeUk: '18:00', days: [7] });
      expect(sun.status).toBe(200);
      expect((sun.body as { days: number[] }).days).toEqual([7]);
      // turning it OFF yields the always-on / manual edge state (no window)
      const off = handle('PUT', '/mt/vms/vm1/schedule', { enabled: false }).body as { enabled: boolean; openUk: string | null };
      expect(off.enabled).toBe(false);
      expect(off.openUk).toBeNull();
    });

    /** Same-model falsification T10 (2026-09-22): the plan said "running" for ANY scheduled box at ANY hour, and read
     *  a different copy of the schedule from the one the Schedule card edits. */
    it('the dry-run follows the schedule WINDOW, in its timezone, from the same schedule the card edits', () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        setRole('operator');
        // vm5: managed, no override, running — so the schedule alone decides.
        expect(handle('PUT', '/mt/vms/vm5/schedule', { enabled: true, openUk: '09:00', closeUk: '18:00', days: [1, 2, 3, 4, 5], tz: 'UTC' }).status).toBe(200);
        const plan = () => handle('GET', '/mt/vms/vm5/plan', undefined).body as { desired: string; action: string };
        vi.setSystemTime(new Date('2026-09-23T10:00:00Z')); // a Wednesday, inside the window
        expect(plan()).toMatchObject({ desired: 'running', action: 'none' });
        vi.setSystemTime(new Date('2026-09-23T20:00:00Z')); // same day, after close — was 'running' before the fix
        expect(plan()).toMatchObject({ desired: 'stopped', action: 'stop' });
        vi.setSystemTime(new Date('2026-09-26T10:00:00Z')); // a Saturday — not a listed day
        expect(plan().desired).toBe('stopped');
        // The window is read in ITS timezone: 10:00 UTC is 19:00 in Tokyo, after close.
        handle('PUT', '/mt/vms/vm5/schedule', { enabled: true, openUk: '09:00', closeUk: '18:00', days: [1, 2, 3, 4, 5], tz: 'Asia/Tokyo' });
        vi.setSystemTime(new Date('2026-09-23T10:00:00Z'));
        expect(plan().desired).toBe('stopped');
        // Turning the schedule off returns the box to its scale-to-zero default, even inside the old window.
        handle('PUT', '/mt/vms/vm5/schedule', { enabled: false });
        expect(plan().desired).toBe('stopped');
      } finally {
        vi.useRealTimers();
      }
    });

    it('the dry-run promises nothing for a box the worker never visits (quarantined vm4) — the server\'s F3 states', () => {
      const p = handle('GET', '/mt/vms/vm4/plan', undefined).body as { action: string; willAct: boolean; reason: string };
      expect(p).toMatchObject({ action: 'none', willAct: false });
      expect(p.reason).toMatch(/^not managed/);
    });

    it('the schedule read and write carry the window\'s next change, as the server does', () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(new Date('2026-09-22T10:00:00Z')); // Tue, inside vm1's 08:00–20:00 UTC window
        const s = handle('GET', '/mt/vms/vm1/schedule', undefined).body as { nextTransition: { kind: string; atIso: string } | null };
        expect(s.nextTransition).toEqual({ kind: 'close', atIso: '2026-09-22T20:00:00.000Z' });
        setRole('operator');
        const off = handle('PUT', '/mt/vms/vm1/schedule', { enabled: false }).body as { nextTransition: unknown };
        expect(off.nextTransition).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });

    it('a box created with an active-hours window shows THAT window and timezone on its card, not the default (T10)', () => {
      setRole('admin');
      makeRoomForOneBox();
      const created = handle('POST', '/mt/vms', {
        name: 'scheduled-box', accountId: 'acc1', region: 'eastus', size: 'Standard_D2as_v5',
        schedule: { enabled: true, openUk: '07:30', closeUk: '16:00', days: [1, 2, 3], tz: 'America/New_York' },
      });
      expect(created.status).toBeLessThan(300);
      const id = (created.body as { id?: string; vm?: { id: string } }).id ?? (created.body as { vm: { id: string } }).vm.id;
      expect(handle('GET', `/mt/vms/${id}/schedule`, undefined).body).toMatchObject({ enabled: true, openUk: '07:30', closeUk: '16:00', days: [1, 2, 3], tz: 'America/New_York' });
    });

    it('OVERRIDE=NONE parity: a box created WITH a schedule is held only until its next close; WITHOUT one it is held for good', () => {
      setRole('admin');
      makeRoomForOneBox();
      const plan = (id: string, at: string) => {
        vi.setSystemTime(new Date(at));
        return handle('GET', `/mt/vms/${id}/plan`, undefined).body as { desired: string; reason: string };
      };
      vi.useFakeTimers();
      try {
        // Wed 2026-10-28 10:00 Istanbul (UTC+3) = 07:00Z, inside a 08:00–18:00 Mon–Fri window → bound = 18:00 Istanbul = 15:00Z
        vi.setSystemTime(new Date('2026-10-28T07:00:00Z'));
        const scheduled = handle('POST', '/mt/vms', {
          name: 'bounded-box', accountId: 'acc1', region: 'eastus', size: 'Standard_D2as_v5',
          schedule: { enabled: true, openUk: '08:00', closeUk: '18:00', days: [1, 2, 3, 4, 5], tz: 'Europe/Istanbul' },
        });
        expect(scheduled.status).toBeLessThan(300);
        const sid = (scheduled.body as { id: string }).id;
        expect(plan(sid, '2026-10-28T14:59:00Z')).toMatchObject({ desired: 'running', reason: expect.stringContaining('manual override: run') });
        // one minute past the bound the override has expired → the schedule (closed at 18:00 Istanbul) governs
        expect(plan(sid, '2026-10-28T15:01:00Z')).toMatchObject({ desired: 'stopped', reason: expect.stringContaining('schedule') });

        vi.setSystemTime(new Date('2026-10-28T07:00:00Z'));
        const plain = handle('POST', '/mt/vms', { name: 'sticky-box', accountId: 'acc1', region: 'eastus', size: 'Standard_D2as_v5' });
        expect(plain.status).toBeLessThan(300);
        const pid = (plain.body as { id: string }).id;
        expect(plan(pid, '2026-11-30T03:00:00Z')).toMatchObject({ desired: 'running', reason: expect.stringContaining('manual override: run') });
      } finally {
        vi.useRealTimers();
      }
    });

    it('every per-box detail endpoint returns 404 for an unknown VM', () => {
      expect(handle('GET', '/mt/idle/vms/nope', undefined).status).toBe(404);
      expect(handle('GET', '/v1/mt/vms/nope/access', undefined).status).toBe(404);
      expect(handle('GET', '/mt/vms/nope/schedule', undefined).status).toBe(404);
    });
  });

  // ── GET /mt/cost/trend (90-day cost trend — Cost screen) ──
  describe('cost trend endpoint (Cost screen #cost)', () => {
    type Pt = { date: string; billed: number | null; estimate: number; anomaly?: boolean };
    type Trend = { currency: string; points: Pt[]; anomalyNote: string | null };

    it('GET /mt/cost/trend returns 90 days; the most recent ~2 are billed:null (the lag GAP, NEVER $0)', () => {
      const r = handle('GET', '/mt/cost/trend', undefined);
      expect(r.status).toBe(200);
      const t = r.body as Trend;
      expect(t.currency).toBe('USD');
      expect(t.points.length).toBe(90);
      // the last 2 days have NO billed actual (Cost Management lags ~2d) — null, not 0
      expect(t.points[88].billed).toBeNull();
      expect(t.points[89].billed).toBeNull();
      // earlier days DO have a billed actual, and it is positive (never a zero placeholder)
      const earlier = t.points.slice(0, 88);
      expect(earlier.every((p) => typeof p.billed === 'number' && (p.billed as number) > 0)).toBe(true);
      // every day has an estimate (the estimate continues through the gap)
      expect(t.points.every((p) => typeof p.estimate === 'number')).toBe(true);
      // dates are ascending ISO YYYY-MM-DD
      expect(t.points[0].date < t.points[89].date).toBe(true);
      expect(/^\d{4}-\d{2}-\d{2}$/.test(t.points[0].date)).toBe(true);
    });

    it('flags an anomaly day (a FLAG, not a verdict) + surfaces the anomalyNote', () => {
      const t = handle('GET', '/mt/cost/trend', undefined).body as Trend;
      const flagged = t.points.filter((p) => p.anomaly);
      expect(flagged.length).toBeGreaterThan(0);
      expect(t.anomalyNote).toMatch(/spiked vs the trailing baseline/i);
    });

    it('honors the scenario switcher: empty → no points (+ null note), over-budget → still 90d with a bigger spike', () => {
      setScenario('empty');
      const empty = handle('GET', '/mt/cost/trend', undefined).body as Trend;
      expect(empty.points.length).toBe(0);
      expect(empty.anomalyNote).toBeNull();
      setScenario('over-budget');
      const over = handle('GET', '/mt/cost/trend', undefined).body as Trend;
      expect(over.points.length).toBe(90);
      expect(over.points[88].billed).toBeNull(); // the lag gap holds regardless of scenario
    });

    it('RBAC: cost trend is finance.view only — an operator (no finance.view) is 403', () => {
      setRole('operator');
      expect(handle('GET', '/mt/cost/trend', undefined).status).toBe(403);
      setRole('finops');
      expect(handle('GET', '/mt/cost/trend', undefined).status).toBe(200);
      setRole('auditor');
      expect(handle('GET', '/mt/cost/trend', undefined).status).toBe(200);
    });

    it('is order-independent (resetMockState in beforeEach) — a fresh healthy trend regardless of prior tests', () => {
      // (a prior test set scenario empty/over-budget; beforeEach resets to healthy → 90 points again)
      const t = handle('GET', '/mt/cost/trend', undefined).body as Trend;
      expect(t.points.length).toBe(90);
    });
  });

  // ── GET /mt/cost/history (per-month spend retrospective) ──
  describe('cost history endpoint (Cost screen — monthly retrospective)', () => {
    type History = { currency: string; points: { monthKey: string; estimate: number; billed: number | null }[] };
    const get = (): History => handle('GET', '/mt/cost/history', undefined).body as History;

    it('returns 6 months ASCENDING; the CURRENT month is billed:null (the lag GAP, NEVER $0), earlier months billed', () => {
      const h = get();
      expect(h.points).toHaveLength(6);
      for (let i = 1; i < h.points.length; i++) expect(h.points[i].monthKey > h.points[i - 1].monthKey).toBe(true); // ascending by month
      expect(h.points[h.points.length - 1].billed).toBeNull(); // current month — Cost Management hasn't reported → gap
      expect(h.points.slice(0, -1).every((p) => p.billed != null)).toBe(true); // every earlier month has a billed actual
      expect(h.points.every((p) => p.estimate > 0)).toBe(true);
    });

    it('empty scenario → no months (absent, not fabricated $0 bars)', () => {
      setScenario('empty');
      expect(get().points).toEqual([]);
    });

    it('RBAC: finance.view only — an operator is 403, finops/auditor 200', () => {
      setRole('operator');
      expect(handle('GET', '/mt/cost/history', undefined).status).toBe(403);
      setRole('finops');
      expect(handle('GET', '/mt/cost/history', undefined).status).toBe(200);
      setRole('auditor');
      expect(handle('GET', '/mt/cost/history', undefined).status).toBe(200);
    });
  });

  // ── GET /mt/alerts (SaaS-shell proactive alerts) — mirrors the REAL evaluateAlerts categories/severities ──
  describe('proactive alerts endpoint (SaaS shell banner)', () => {
    type Alert = { id: string; severity: 'info' | 'warning' | 'critical'; category: string; title: string; detail: string; vmId?: string; vmName?: string };
    type AlertsView = { asOf: string; alerts: Alert[]; notCovered: string[] };
    const get = (): AlertsView => handle('GET', '/mt/alerts', undefined).body as AlertsView;

    it('healthy → NO alerts (a quiet org shows an empty banner) + honest notCovered disclosures', () => {
      const v = get();
      expect(v.alerts).toEqual([]);
      // notCovered mirrors the REAL AlertsService disclosures (no stored history; in-app only)
      expect(v.notCovered.length).toBeGreaterThan(0);
      expect(v.notCovered.join(' ')).toMatch(/no stored alert history/i);
      expect(v.notCovered.join(' ')).toMatch(/external delivery.*not wired/i);
      expect(typeof v.asOf).toBe('string'); // as-of disclosed (alerts are DERIVED at read time)
    });

    it('empty → NO alerts', () => {
      setScenario('empty');
      expect(get().alerts).toEqual([]);
    });

    it('over-budget → a CRITICAL budget:breach alert (the comparable breach verdict)', () => {
      setScenario('over-budget');
      const a = get().alerts;
      expect(a).toHaveLength(1);
      expect(a[0]).toMatchObject({ id: 'budget:breach', severity: 'critical', category: 'budget', title: 'Budget exceeded' });
      expect(a[0].detail).toMatch(/target/i);
    });

    it('near-budget → a WARNING budget:warn alert (the comparable near-limit verdict, DISTINCT from breach)', () => {
      setScenario('near-budget');
      const a = get().alerts;
      expect(a).toHaveLength(1);
      expect(a[0]).toMatchObject({ id: 'budget:warn', severity: 'warning', category: 'budget', title: 'Budget nearly spent' });
      expect(a[0].detail).toMatch(/target/i);
    });

    it('capacity → a WARNING capacity alert per spot box, DISTINCT from quota/eviction (DOMAIN §4)', () => {
      setScenario('capacity');
      const a = get().alerts;
      expect(a.length).toBeGreaterThan(0);
      expect(a.every((x) => x.category === 'capacity' && x.severity === 'warning')).toBe(true);
      expect(a.every((x) => x.id.startsWith('capacity:') && x.vmId)).toBe(true); // vm-scoped, stable id
      expect(a.some((x) => x.category === 'quota' || x.category === 'eviction')).toBe(false); // never collapsed
    });

    it('capacity scenario EXCLUDES quarantined + price-too-low boxes (faithful to the real fleet derivation)', () => {
      setScenario('capacity');
      const ids = get().alerts.map((x) => x.vmId);
      // vm4 is quarantined — the real MtAlertsService filters !quarantinedAt, so it never alerts. vm3 is a DISTINCT
      // spot_price_too_low block — the real derives from lastStartError, so it is never mapped to capacity/quota
      // (price ≠ capacity ≠ quota, DOMAIN §4). Neither may surface here even though both are spot.
      expect(ids).not.toContain('vm4'); // quarantined → excluded
      expect(ids).not.toContain('vm3'); // price-too-low → not a capacity alert
    });

    it('quota → a WARNING quota alert per spot box (needs a quota increase, a DISTINCT concern)', () => {
      setScenario('quota');
      const a = get().alerts;
      expect(a.length).toBeGreaterThan(0);
      expect(a.every((x) => x.category === 'quota' && x.severity === 'warning')).toBe(true);
      expect(a.every((x) => x.id.startsWith('quota:'))).toBe(true);
    });

    it('error → a CRITICAL worker:stalled alert AND an INFO eviction alert (the recovering box), distinct categories', () => {
      setScenario('error');
      const a = get().alerts;
      expect(a.some((x) => x.id === 'worker:stalled' && x.severity === 'critical' && x.category === 'worker-stalled')).toBe(true);
      const evi = a.find((x) => x.category === 'eviction');
      expect(evi).toBeDefined();
      expect(evi!.severity).toBe('info'); // eviction is INFO (recovering), NOT collapsed into a warning block
      expect(evi!.id).toMatch(/^eviction:/);
    });

    it('exactly ONE per-VM signal per box (most-actionable first) — a box is never double-counted', () => {
      setScenario('capacity');
      const a = get().alerts.filter((x) => x.vmId);
      const ids = a.map((x) => x.vmId);
      expect(new Set(ids).size).toBe(ids.length); // no vmId appears twice
    });

    it('every category/severity is reachable across scenarios (§4.0 full feature surface, not a thin subset)', () => {
      const seen = new Set<string>();
      for (const s of ['over-budget', 'near-budget', 'error', 'capacity', 'quota'] as const) {
        setScenario(s);
        for (const x of get().alerts) seen.add(`${x.category}:${x.severity}`);
      }
      expect(seen.has('budget:critical')).toBe(true);
      expect(seen.has('budget:warning')).toBe(true); // near-budget → budget:warn (both budget severities reachable)
      expect(seen.has('worker-stalled:critical')).toBe(true);
      expect(seen.has('capacity:warning')).toBe(true);
      expect(seen.has('quota:warning')).toBe(true);
      expect(seen.has('eviction:info')).toBe(true);
    });

    it('RBAC: any member may read the org’s own operational alerts (no role gate) — auditor + operator both 200', () => {
      setRole('auditor');
      expect(handle('GET', '/mt/alerts', undefined).status).toBe(200);
      setRole('operator');
      expect(handle('GET', '/mt/alerts', undefined).status).toBe(200);
      setRole('finops');
      expect(handle('GET', '/mt/alerts', undefined).status).toBe(200);
    });
  });

  describe('M13 saved SSH keys (Settings › SSH Keys + Create-Box picker parity)', () => {
    const VALID_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAbCdEfGhIjKlMnOpQrStUvWxYz dev@laptop';

    it('GET lists seeded personal + org keys; canManageOrg mirrors the role', () => {
      const r = handle('GET', '/mt/ssh-keys', undefined);
      expect(r.status).toBe(200);
      const b = r.body as { personal: unknown[]; org: unknown[]; canManageOrg: boolean };
      expect(b.personal.length).toBe(1);
      expect(b.org.length).toBe(1);
      expect(b.canManageOrg).toBe(true);
      setRole('operator');
      expect((handle('GET', '/mt/ssh-keys', undefined).body as { canManageOrg: boolean }).canManageOrg).toBe(false);
    });

    it('POST saves a valid personal key (201) and re-saving the same key returns the existing row (dedupe)', () => {
      const r1 = handle('POST', '/mt/ssh-keys', { scope: 'user', label: 'work', publicKey: VALID_KEY });
      expect(r1.status).toBe(201);
      const id = (r1.body as { id: string }).id;
      const r2 = handle('POST', '/mt/ssh-keys', { scope: 'user', label: 'work-again', publicKey: VALID_KEY });
      expect(r2.status).toBe(200);
      expect((r2.body as { id: string }).id).toBe(id); // same row, no duplicate
    });

    it('POST rejects an invalid key (400, named error) and an org save by a non-admin (403) — no mutation', () => {
      expect(handle('POST', '/mt/ssh-keys', { scope: 'user', label: 'x', publicKey: 'nope' }).status).toBe(400);
      setRole('operator');
      expect(handle('POST', '/mt/ssh-keys', { scope: 'org', label: 'x', publicKey: VALID_KEY }).status).toBe(403);
      setRole('admin');
      expect((handle('GET', '/mt/ssh-keys', undefined).body as { org: unknown[] }).org.length).toBe(1);
    });

    it('DELETE removes an own-scope key; org delete is admin-only; unknown id → 404', () => {
      expect(handle('DELETE', '/mt/ssh-keys/msk1?scope=user', undefined).status).toBe(200);
      expect((handle('GET', '/mt/ssh-keys', undefined).body as { personal: unknown[] }).personal.length).toBe(0);
      setRole('auditor');
      expect(handle('DELETE', '/mt/ssh-keys/msk2?scope=org', undefined).status).toBe(403);
      setRole('admin');
      expect(handle('DELETE', '/mt/ssh-keys/nope?scope=user', undefined).status).toBe(404);
    });

    it('W2 possession flow: challenge → paste an SSH SIGNATURE block → badge stamped; wrong paste → 400 not consumed; clear removes it', () => {
      const ch = handle('POST', '/mt/ssh-keys/msk1/verify-challenge?scope=user', undefined);
      expect(ch.status).toBe(201);
      const { challengeId, payloadToken, command } = ch.body as { challengeId: string; payloadToken: string; command: string };
      expect(command).toContain(payloadToken);
      // wrong paste → signature-mismatch, challenge NOT consumed
      expect(handle('POST', '/mt/ssh-keys/msk1/verify?scope=user', { challengeId, signature: 'garbage' }).status).toBe(400);
      const okSig = '-----BEGIN SSH SIGNATURE-----\nAAA\n-----END SSH SIGNATURE-----';
      const done = handle('POST', '/mt/ssh-keys/msk1/verify?scope=user', { challengeId, signature: okSig });
      expect(done.status).toBe(201);
      expect((done.body as { verification?: { verifiedAt: string } }).verification?.verifiedAt).toBeDefined();
      // replay of the consumed challenge → 400
      expect(handle('POST', '/mt/ssh-keys/msk1/verify?scope=user', { challengeId, signature: okSig }).status).toBe(400);
      // clear removes the badge
      const cleared = handle('DELETE', '/mt/ssh-keys/msk1/verification?scope=user', undefined);
      expect(cleared.status).toBe(200);
      expect((cleared.body as { verification?: unknown }).verification).toBeUndefined();
    });

    it('W2 RBAC parity: a non-admin cannot challenge/verify/clear an ORG key (403)', () => {
      setRole('operator');
      expect(handle('POST', '/mt/ssh-keys/msk2/verify-challenge?scope=org', undefined).status).toBe(403);
      expect(handle('POST', '/mt/ssh-keys/msk2/verify?scope=org', { challengeId: 'x', signature: 'y' }).status).toBe(403);
      expect(handle('DELETE', '/mt/ssh-keys/msk2/verification?scope=org', undefined).status).toBe(403);
    });
  });
});

describe('event sources — the mock refuses exactly what the real route refuses (§4.0 real-ahead)', () => {
  /**
   * Seeded while GATE B1 is open: the data and the rules are alternative-invariant, so whichever concept the
   * owner picks, it renders against a mock that already behaves like the API.
   *
   * These tests are the point of that claim. A mock that ACCEPTS what the real route rejects teaches a design
   * that breaks the first time it meets the backend — the screen is built against a permissiveness that does not
   * exist, and nobody finds out until the mock layer comes off.
   */
  beforeEach(() => { resetMockState(); setScenario('healthy'); setRole('admin'); });

  it('lists sources including the QUIET one that has never received a delivery', () => {
    // The exact case the per-source query exists for: filtering the newest 50 org-wide rows client-side reported
    // "nothing arrived" for it, which is a confident falsehood rather than a gap.
    const rows = handle('GET', '/mt/event-sources', undefined).body as Array<{ lastDeliveryAt: string | null }>;
    expect(rows.length).toBeGreaterThan(3);
    expect(rows.some((r) => r.lastDeliveryAt === null)).toBe(true);
    expect(rows.some((r) => (r as unknown as { status: string }).status === 'disabled')).toBe(true);
  });

  it('the delivery log is ORG-ADMIN only, unlike the source list beside it', () => {
    // A REAL persona from the role matrix. My first version used 'viewer', which is not one of them — the gate
    // then refused an undefined value rather than a person, so the test could not tell a working gate from a
    // missing one (mutation M54 passed against the gate removed).
    setRole('auditor');
    expect(handle('GET', '/mt/event-sources/deliveries', undefined).status).toBe(403);
    expect(handle('GET', '/mt/event-sources', undefined).status).toBe(200); // any member may read the list
  });

  it('says what the view COVERS and whether it was narrowed — two claims, not one flag', () => {
    const all = handle('GET', '/mt/event-sources/deliveries', undefined).body as { scope: string; sourceFiltered: boolean };
    expect(all).toMatchObject({ scope: 'tenant-attributed', sourceFiltered: false });
    const one = handle('GET', '/mt/event-sources/deliveries?endpointId=es_7f31c0a95e4b', undefined).body as { rows: unknown[]; sourceFiltered: boolean };
    expect(one.sourceFiltered).toBe(true);
    expect(one.rows.length).toBeGreaterThan(0);
  });

  it.each(DELIVERY_QUERY_REFUSALS.map((c) => [c.name, c] as const))(
    '400 on the SHARED case: %s', (_n, c) => {
      /**
       * The SAME table the api route is tested against, imported from `@idlezero/contracts`. Two implementations of
       * one rule is a drift risk, and the point of the table is that neither implementation is the authority:
       * if they disagree, the table says which is wrong (review, 2026-08-31).
       */
      const qs = new URLSearchParams(c.query).toString();
      expect(handle('GET', `/mt/event-sources/deliveries?${qs}`, undefined).status).toBe(400);
    });

  it.each(DELIVERY_QUERY_REPEATED_KEYS.map((c) => [c.name, c] as const))(
    '400 on a REPEATED key: %s', (_n, c) => {
      // `URLSearchParams.get()` silently takes the FIRST value; the real route receives an array and refuses.
      // Both refuse, because guessing which of two conflicting values the caller meant is not a thing to guess.
      const qs = c.pairs.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
      expect(handle('GET', `/mt/event-sources/deliveries?${qs}`, undefined).status).toBe(400);
    });

  it('walks the tie: two rows share a millisecond and paging returns each exactly once', () => {
    const seen: string[] = [];
    let cursor = '';
    for (let page = 0; page < 8; page++) {
      const r = handle('GET', `/mt/event-sources/deliveries?limit=1${cursor}`, undefined).body as
        { rows: Array<{ _id: string; receivedAt: string }>; hasMore: boolean };
      if (!r.rows.length) break;
      seen.push(...r.rows.map((d) => d._id));
      const last = r.rows[r.rows.length - 1];
      if (!r.hasMore) break;
      cursor = `&before=${encodeURIComponent(last.receivedAt)}&beforeId=${last._id}`;
    }
    expect(new Set(seen).size).toBe(seen.length); // nothing twice
    expect(seen.length).toBeGreaterThanOrEqual(8); // …and nothing skipped at the tie
  });

  it('a created source returns its secret ONCE and cascades into the list', () => {
    const before = (handle('GET', '/mt/event-sources', undefined).body as unknown[]).length;
    const r = handle('POST', '/mt/event-sources', { accountId: 'ac1', provider: 'azure', authMode: 'eventgrid-secret' });
    const created = r.body as { oneTimeSecret: string | null; source: { endpointId: string } };
    expect(created.oneTimeSecret).toBeTruthy();
    expect((handle('GET', '/mt/event-sources', undefined).body as unknown[]).length).toBe(before + 1);
    // …and an entra source has NO shared secret at all: the token is the auth.
    const entra = handle('POST', '/mt/event-sources', { accountId: 'ac1', provider: 'azure', authMode: 'eventgrid-entra' });
    expect((entra.body as { oneTimeSecret: string | null }).oneTimeSecret).toBeNull();
  });

  it('a created source retains both pinned Azure subscription names, like the real service', () => {
    const request = { accountId: 'ac1', authMode: 'eventgrid-secret', expectedSubscriptionName: 'spot-operations', expectedSubscriptionNames: ['spot-health'] };
    const r = handle('POST', '/mt/event-sources', request);
    expect(r.status).toBe(200);
    expect((r.body as { source: { expectedSubscriptionName: string; expectedSubscriptionNames: string[] } }).source)
      .toMatchObject({ expectedSubscriptionName: 'spot-operations', expectedSubscriptionNames: ['spot-health'] });
    expect(handle('POST', '/mt/event-sources', { ...request, expectedSubscriptionNames: ['bad name!'] }).status).toBe(400);
  });

  it('disable is a state change, never a removal — you cannot re-enable what you cannot see', () => {
    const id = (handle('GET', '/mt/event-sources', undefined).body as Array<{ endpointId: string }>)[0].endpointId;
    expect(handle('POST', `/mt/event-sources/${id}/disable`, undefined).status).toBe(200);
    const rows = handle('GET', '/mt/event-sources', undefined).body as Array<{ endpointId: string; status: string }>;
    expect(rows.find((r) => r.endpointId === id)?.status).toBe('disabled');
  });

  it('the source list RE-SEEDS between tests — a disabled source must not leak into the next one', () => {
    /**
     * The list is session-mutable so create and disable cascade into it, which is the point (§4.0: the mock
     * produces the enterprise side effects, not a static picture). That makes it state `resetMockState` has to
     * re-seed, exactly like every other mutable store in this file — my first version added the array and not
     * the reset, and these tests passed on ordering luck.
     */
    const seeded = handle('GET', '/mt/event-sources', undefined).body as Array<{ endpointId: string }>;
    const id = seeded[0].endpointId;
    handle('POST', `/mt/event-sources/${id}/disable`, undefined);
    handle('POST', '/mt/event-sources', { accountId: 'ac1', provider: 'azure', authMode: 'eventgrid-secret' });
    resetMockState();
    const rows = handle('GET', '/mt/event-sources', undefined) .body as Array<{ endpointId: string; status: string }>;
    expect(rows).toHaveLength(seeded.length);                            // the created one is gone (measured, not a literal seed size)
    expect(rows.find((r) => r.endpointId === id)?.status).toBe('active'); // …and the disabled one is back
  });

  it('prerequisites are readable by any member, and an `unknown` verdict is never silent', () => {
    setRole('auditor');
    const unknown = handle('GET', '/mt/event-sources/prerequisites/ac3', undefined).body as
      { verdict: string; reason: string | null; failure: string | null };
    expect(unknown.verdict).toBe('unknown');
    // Non-null exactly when the verdict is `unknown` — the contract's own rule.
    expect(unknown.reason).toBeTruthy();
    expect(unknown.failure).toBeTruthy();
  });

  // Owner decision D1 = BYTYPE-HOLD (2026-09-19): the mock carries a held refund with the real row shape, and deciding it
  // pays the amount the hold offered for that choice — then the hold is gone.
  it('platform billing: a HELD refund is listed with both amounts and is decided once (D1)', () => {
    setPlatformAdmin(true);
    const rows = (handle('GET', '/platform/billing/subscriptions', undefined).body as { subscriptions: Array<{ refundHolds?: Array<Record<string, unknown>> }> }).subscriptions;
    const holds = rows.flatMap((r) => r.refundHolds ?? []);
    const hold = holds[0];
    expect(hold).toMatchObject({ subscriptionId: 'sub_mock_held', reason: 'unlabelled-prior-refund', ifService: 3000, ifGoodwill: 5000 });
    // The OTHER hold shape is demoable too, and the service/goodwill question does not apply to it (F02).
    expect(holds[1]).toMatchObject({ subscriptionId: 'sub_mock_oddline', reason: 'unclassified-invoice-line' });
    expect(handle('POST', '/platform/billing/subscriptions/o-mock-left/refund-hold', { subscriptionId: 'sub_mock_oddline', treatAs: 'service' }).status).toBe(409);
    const review = hold.review as { revision: number; snapshotDigest: string; sources: Array<{ refundId: string }> };
    const request = { subscriptionId: hold.subscriptionId, revision: review.revision, snapshotDigest: review.snapshotDigest, decisions: review.sources.map(s => ({ refundId: s.refundId, treatAs: 'service' })) };
    expect(handle('POST', '/platform/billing/subscriptions/o-mock-left/refund-hold-preview', { ...request, decisions: [{ refundId: review.sources[0].refundId, treatAs: 'sometimes' }] }).status).toBe(400);
    expect(handle('POST', '/platform/billing/subscriptions/o-mock-left/refund-hold', request).status).toBe(409);
    const preview = handle('POST', '/platform/billing/subscriptions/o-mock-left/refund-hold-preview', request).body as { preview: { previewDigest: string } };
    const r = handle('POST', '/platform/billing/subscriptions/o-mock-left/refund-hold', { ...request, previewDigest: preview.preview.previewDigest });
    expect((r.body as { refund: { amount: number } }).refund.amount).toBe(3000);
    expect(handle('POST', '/platform/billing/subscriptions/o-mock-left/refund-hold', { subscriptionId: hold.subscriptionId, treatAs: 'service' }).status).toBe(404);
    // Refused by the GLOBAL role, whatever the org role — an org admin is not the host operator.
    setPlatformAdmin(false);
    expect(handle('POST', '/platform/billing/subscriptions/o-mock-left/refund-hold', { subscriptionId: 'x', treatAs: 'service' }).status).toBe(403);
  });

  it('platform refund mock rejects stale preview after refresh and malformed per-refund decisions', () => {
    setPlatformAdmin(true);
    const holds = (handle('GET', '/platform/billing/subscriptions', undefined).body as { subscriptions: Array<{ refundHolds?: Array<Record<string, unknown>> }> }).subscriptions.flatMap(r => r.refundHolds ?? []);
    const review = holds[0].review as { revision: number; snapshotDigest: string; sources: Array<{ refundId: string }> };
    const req = { subscriptionId: holds[0].subscriptionId, revision: review.revision, snapshotDigest: review.snapshotDigest, decisions: review.sources.map(s => ({ refundId: s.refundId, treatAs: 'service' })) };
    const base = '/platform/billing/subscriptions/o-mock-left/refund-hold';
    expect(handle('POST', `${base}-preview`, { ...req, decisions: [null] }).status).toBe(400);
    expect(handle('POST', base.replace('o-mock-left', 'other-root') + '-preview', req).status).toBe(404);
    const proof = (handle('POST', `${base}-preview`, req).body as { preview: { previewDigest: string } }).preview;
    expect(handle('POST', `${base}-refresh`, { subscriptionId: req.subscriptionId }).status).toBe(200);
    expect(handle('POST', base, { ...req, previewDigest: proof.previewDigest }).status).toBe(409);
  });

  // Refund review 2026-09-22 (M7): the holds with no in-system answer are closed on a person's statement — with the
  // real route's refusals, so the demo cannot close a D1 hold the real server would refuse.
  it('platform billing: an unreadable or changed hold is closed as settled outside; a D1 hold is refused', () => {
    setPlatformAdmin(true);
    const holds = (handle('GET', '/platform/billing/subscriptions', undefined).body as { subscriptions: Array<{ refundHolds?: Array<Record<string, unknown>> }> }).subscriptions.flatMap((r) => r.refundHolds ?? []);
    expect(holds.find((h) => h.reason === 'changed-during-refund')).toMatchObject({ subscriptionId: 'sub_mock_changed', refundedSoFar: 3000, plannedTotal: 5000 });
    const url = '/platform/billing/subscriptions/o-mock-left/refund-resolved-outside';
    expect(handle('POST', '/platform/billing/subscriptions/o-mock-left/refund-hold', { subscriptionId: 'sub_mock_changed', treatAs: 'goodwill' }).status).toBe(409);
    expect(handle('POST', url, { subscriptionId: 'sub_mock_held' }).status).toBe(409);
    expect(handle('POST', url, {}).status).toBe(400);
    const review = holds.find(h => h.subscriptionId === 'sub_mock_oddline')!.review as { revision: number; snapshotDigest: string };
    const r = handle('POST', url, { subscriptionId: 'sub_mock_oddline', revision: review.revision, snapshotDigest: review.snapshotDigest });
    expect(r.status).toBe(200);
    expect((r.body as { refund: { settled: boolean; reason: string } }).refund).toMatchObject({ settled: true, reason: 'settled outside this system by a person' });
    expect(handle('POST', url, { subscriptionId: 'sub_mock_oddline' }).status).toBe(404);
    setPlatformAdmin(false);
    expect(handle('POST', url, { subscriptionId: 'sub_mock_changed' }).status).toBe(403);
  });

  /**
   * The platform admin is a GLOBAL role with its own switch (2026-09-22). /auth/me used to return the ORG role, so every
   * mock admin was also the host operator; the platform reads meanwhile refused every role, so the console was
   * neither demoable nor auditable.
   */
  it('platform admin is its own GLOBAL role: /auth/me and the platform reads follow the switch, never the org role', () => {
    expect((handle('GET', '/auth/me', undefined).body as { role: string }).role).toBe('operator'); // org role admin, host role not
    expect(handle('GET', '/mt/platform/orgs', undefined).status).toBe(403);
    expect(handle('GET', '/mt/health/system', undefined).status).toBe(403);
    expect(handle('GET', '/platform/billing/subscriptions', undefined).status).toBe(403);
    setPlatformAdmin(true);
    setRole('auditor'); // the org role does not matter to the host role
    expect((handle('GET', '/auth/me', undefined).body as { role: string }).role).toBe('admin');
    const orgs = handle('GET', '/mt/platform/orgs', undefined).body as Array<{ spend: number | null }>;
    expect(orgs.length).toBeGreaterThan(0);
    expect(orgs.every((o) => o.spend === null)).toBe(true); // the disclosed "not wired", never $0
    expect(handle('GET', '/mt/health/system', undefined).body).toMatchObject({ reconcile: { stale: false }, eventDrain: { verdict: 'running' } });
  });
});

// The REAL projection (`toSafe`, packages/api), loaded at run time through a non-literal specifier on purpose: a static
// import would make the web type-check compile the whole API source tree under the web's compiler settings.
const REAL_TO_SAFE = '../../api/src/org/mt-vms/mt-vms.service';
type RealToSafe = (v: never, nowMs: number) => { startAcceptedAt?: string | null; priorStartError?: string | null; lastStartError: string | null; capacityBlocked: boolean; backoffActive: boolean };
let toSafe: RealToSafe;

describe('start-accepted scenario — parity with the real toSafe pending rule', () => {
  beforeAll(async () => { toSafe = ((await import(/* @vite-ignore */ REAL_TO_SAFE)) as { toSafe: RealToSafe }).toSafe; });
  beforeEach(() => { resetMockState(); setRole('admin'); setPlatformAdmin(false); });
  afterEach(() => { setScenario('healthy'); resetMockState(); });

  const pickFive = (b: { startAcceptedAt?: string | null; priorStartError?: string | null; lastStartError: string | null; capacityBlocked: boolean; backoffActive: boolean }) =>
    ({ hasStartAcceptedAt: typeof b.startAcceptedAt === 'string' && !Number.isNaN(Date.parse(b.startAcceptedAt)), priorStartError: b.priorStartError, lastStartError: b.lastStartError, capacityBlocked: b.capacityBlocked, backoffActive: b.backoffActive });

  it('a spot box with an accepted start, still down and wanted running, shows the old failure as PREVIOUS — the mock and the real toSafe agree on all five values', () => {
    setScenario('start-accepted');
    const mock = handle('GET', '/mt/vms/vm2', undefined).body as Parameters<typeof pickFive>[0] & { powerState: string; desiredState: string };
    expect(mock.powerState).toBe('deallocated');
    expect(mock.desiredState).toBe('running');
    const fromMock = pickFive(mock);
    expect(fromMock).toEqual({ hasStartAcceptedAt: true, priorStartError: 'capacity', lastStartError: null, capacityBlocked: false, backoffActive: false });

    // The SAME fixture, fed to the real projection: capacity on record, 2 failures, last action and the accepted start a minute ago.
    const now = Date.now();
    const oneMinuteAgo = new Date(now - 60_000);
    const real = toSafe({
      _id: 'vm2', azureId: '/x/vm2', accountId: 'acc1', name: 'spot-recovering', region: 'eastus', size: 'Standard_F8s_v2', priority: 'spot',
      powerState: 'deallocated', desiredState: 'running', project: 'orion', maxPrice: -1,
      lastStartError: 'capacity', spotStartFailures: 2, lastActionAt: oneMinuteAgo, startAcceptedAt: oneMinuteAgo,
    } as never, now);
    expect(pickFive(real)).toEqual(fromMock);
  });

  it('a second box shows the TRANSIENT backoff: a countdown, no block class, no reason — the mock and the real toSafe agree', () => {
    setScenario('start-accepted');
    type Row = { lastStartError: string | null; backoffActive: boolean; capacityBlocked: boolean; startBlockReason: string | null; retryCount: number; nextRetryAt: string | null; startAcceptedAt?: string | null };
    const mock = handle('GET', '/mt/vms/vm3', undefined).body as Row;
    expect(mock).toMatchObject({ backoffActive: true, lastStartError: 'transient', startBlockReason: null, capacityBlocked: false, retryCount: 2 });
    expect(typeof mock.nextRetryAt).toBe('string');
    expect(mock.startAcceptedAt).toBeUndefined();

    // The SAME fixture, fed to the real projection: transient on record, 2 failures, last attempt just now.
    const now = Date.now();
    const real = toSafe({
      _id: 'vm3', azureId: '/x/vm3', accountId: 'acc2', name: 'spot-blocked', region: 'eastus', size: 'Standard_F16s_v2', priority: 'spot',
      powerState: 'deallocated', desiredState: 'running', project: 'adl', maxPrice: 0.2,
      lastStartError: 'transient', spotStartFailures: 2, lastActionAt: new Date(now),
    } as never, now) as unknown as Row;
    expect(real).toMatchObject({ backoffActive: true, lastStartError: 'transient', startBlockReason: null, capacityBlocked: false, retryCount: 2 });
  });

  it('the same box wanting to be STOPPED is not pending in either: no accepted-start fields', () => {
    setScenario('start-accepted');
    // the box's desired-power intent flips to stopped (the only route that writes it in the mock)
    setMockIdleFacts('vm2', { desiredState: 'stopped' });
    const mock = handle('GET', '/mt/vms/vm2', undefined).body as { startAcceptedAt?: string | null; priorStartError?: string | null; desiredState: string };
    expect(mock.desiredState).toBe('stopped');
    expect(mock.startAcceptedAt).toBeUndefined();
    expect(mock.priorStartError).toBeUndefined();
    const now = Date.now();
    const real = toSafe({ _id: 'vm2', azureId: '/x/vm2', accountId: 'acc1', name: 'spot-recovering', region: 'eastus', size: 'Standard_F8s_v2', priority: 'spot', powerState: 'deallocated', desiredState: 'stopped', project: null, maxPrice: -1, lastStartError: 'capacity', spotStartFailures: 2, startAcceptedAt: new Date(now - 60_000) } as never, now);
    expect(real.startAcceptedAt).toBeUndefined();
    expect(real.priorStartError).toBeUndefined();
  });

  it('other scenarios never emit the accepted-start fields', () => {
    for (const sc of ['healthy', 'capacity'] as const) {
      setScenario(sc);
      const list = handle('GET', '/mt/vms', undefined).body as Array<{ startAcceptedAt?: unknown; priorStartError?: unknown }>;
      expect(list.every((v) => v.startAcceptedAt === undefined && v.priorStartError === undefined)).toBe(true);
    }
  });
});

// The REAL `boundedOverrideUntil` (packages/api — the next close with the owner FIRSTRUN=MIN-30-MIN floor, 2026-10-27) and
// the mock's `nextCloseIso` over ONE case table: the mock has no luxon, so it re-derives the close by stepping the window
// rule; a table both must satisfy is what stops the two drifting (review P-7). Both modules are loaded at run time through non-literal specifiers, like REAL_TO_SAFE above.
const REAL_SCHEDULE_TIME = '../../api/src/reconcile-shared/schedule-time';
const MOCK_HANDLERS = '../../web-mock/src/handlers';
type CloseCase = { name: string; tz: string; openUk: string; closeUk: string; days: number[]; fromIso: string; wantIso: string };
const CLOSE_CASES: CloseCase[] = [
  { name: 'inside a Mon-Fri window: the same day close (London after the autumn change)', tz: 'Europe/London', openUk: '08:00', closeUk: '18:00', days: [1, 2, 3, 4, 5], fromIso: '2026-10-28T10:00:00Z', wantIso: '2026-10-28T18:00:00Z' },
  { name: 'Friday night: skips the weekend to Monday', tz: 'Europe/London', openUk: '08:00', closeUk: '18:00', days: [1, 2, 3, 4, 5], fromIso: '2026-10-30T20:00:00Z', wantIso: '2026-11-02T18:00:00Z' },
  { name: 'Saturday noon in Istanbul: the next close is Monday 18:00 Istanbul', tz: 'Europe/Istanbul', openUk: '08:00', closeUk: '18:00', days: [1, 2, 3, 4, 5], fromIso: '2026-10-31T09:00:00Z', wantIso: '2026-11-02T15:00:00Z' },
  { name: 'a Friday-only window, Friday evening after close: next Friday', tz: 'Europe/Istanbul', openUk: '08:00', closeUk: '18:00', days: [5], fromIso: '2026-10-30T16:00:00Z', wantIso: '2026-11-06T15:00:00Z' },
  { name: 'a ONE-MINUTE closed gap (00:00-23:59 every day): the close is 23:59', tz: 'UTC', openUk: '00:00', closeUk: '23:59', days: [1, 2, 3, 4, 5, 6, 7], fromIso: '2026-10-28T10:00:00Z', wantIso: '2026-10-28T23:59:00Z' },
  { name: 'spring-forward Sunday (London): 20:00 BST is 19:00Z', tz: 'Europe/London', openUk: '08:00', closeUk: '20:00', days: [7], fromIso: '2026-03-28T22:00:00Z', wantIso: '2026-03-29T19:00:00Z' },
  { name: 'a close inside the spring-forward GAP (London 01:30 on 2026-03-29 does not exist): the first minute that does, 02:00 BST = 01:00Z', tz: 'Europe/London', openUk: '00:30', closeUk: '01:30', days: [7], fromIso: '2026-03-28T22:00:00Z', wantIso: '2026-03-29T01:00:00Z' },
  { name: 'FIRSTRUN: created 17:45 (15 min before the 18:00 close): the NEXT weekday close, not 15 minutes later', tz: 'Europe/London', openUk: '08:00', closeUk: '18:00', days: [1, 2, 3, 4, 5], fromIso: '2026-10-28T17:45:00Z', wantIso: '2026-10-29T18:00:00Z' },
  { name: 'FIRSTRUN: created 17:30 exactly (30 min before the close): still today\'s close (>= 30 min qualifies)', tz: 'Europe/London', openUk: '08:00', closeUk: '18:00', days: [1, 2, 3, 4, 5], fromIso: '2026-10-28T17:30:00Z', wantIso: '2026-10-28T18:00:00Z' },
  { name: 'FIRSTRUN: created 17:29 (31 min before the close): today\'s close', tz: 'Europe/London', openUk: '08:00', closeUk: '18:00', days: [1, 2, 3, 4, 5], fromIso: '2026-10-28T17:29:00Z', wantIso: '2026-10-28T18:00:00Z' },
  { name: 'before the window opens: that day\'s close', tz: 'America/New_York', openUk: '09:00', closeUk: '17:00', days: [1, 2, 3, 4, 5], fromIso: '2026-10-28T08:00:00Z', wantIso: '2026-10-28T21:00:00Z' },
];

describe('next scheduled close — the mock and the real function agree over one case table', () => {
  let boundedOverrideUntil: (tags: Record<string, string>, tz: string, nowMs: number, holidays: ReadonlySet<string>) => string;
  let nextCloseIso: (s: { enabled: boolean; openUk: string; closeUk: string; days: number[]; tz: string }, now: Date) => string | null;
  beforeAll(async () => {
    boundedOverrideUntil = ((await import(/* @vite-ignore */ REAL_SCHEDULE_TIME)) as { boundedOverrideUntil: typeof boundedOverrideUntil }).boundedOverrideUntil;
    nextCloseIso = ((await import(/* @vite-ignore */ MOCK_HANDLERS)) as { nextCloseIso: typeof nextCloseIso }).nextCloseIso;
  });
  const realUntil = (c: { openUk: string; closeUk: string; days: number[]; tz: string }, fromIso: string) =>
    boundedOverrideUntil({ scheduleEnabled: 'true', openUk: c.openUk, closeUk: c.closeUk, days: c.days.join(','), scheduleTz: c.tz }, c.tz, Date.parse(fromIso), new Set());

  it.each(CLOSE_CASES)('$name', (c) => {
    const real = realUntil(c, c.fromIso);
    const mock = nextCloseIso({ enabled: true, openUk: c.openUk, closeUk: c.closeUk, days: c.days, tz: c.tz }, new Date(c.fromIso));
    expect(real).toBe(c.wantIso.replace('Z', '.000Z')); // the table itself is right
    expect(mock && new Date(mock).toISOString()).toBe(c.wantIso.replace('Z', '.000Z')); // the mock lands on the same instant
  });

  it('no active day: the real function and the mock both have no close', () => {
    expect(realUntil({ openUk: '08:00', closeUk: '18:00', days: [], tz: 'UTC' }, '2026-10-28T10:00:00Z')).toBe('');
    expect(nextCloseIso({ enabled: true, openUk: '08:00', closeUk: '18:00', days: [], tz: 'UTC' }, new Date('2026-10-28T10:00:00Z'))).toBeNull();
  });
});

describe('manual power actions replace the bounded birth override (mock parity with the real applyOverride)', () => {
  beforeEach(() => { resetMockState(); setScenario('healthy'); setRole('admin'); setPlatformAdmin(false); });
  afterEach(() => { vi.useRealTimers(); resetMockState(); });

  const born = () => {
    // room under the plan's server cap (the free tier is full): upgrade is webhook-only in the mock, the GET lands the tier
    expect(handle('POST', '/billing/upgrade', { tier: 'professional' }).status).toBe(200);
    expect(handle('GET', '/billing/me', undefined).status).toBe(200);
    vi.useFakeTimers({ now: new Date('2026-10-28T07:00:00Z'), toFake: ['Date'] }); // Wed 10:00 Istanbul — bounded to 18:00 Istanbul (15:00Z)
    const created = handle('POST', '/mt/vms', {
      accountId: 'acc1', name: 'sched-box', region: 'eastus', size: 'Standard_D2as_v5',
      schedule: { enabled: true, openUk: '08:00', closeUk: '18:00', days: [1, 2, 3, 4, 5], tz: 'Europe/Istanbul' },
    });
    expect(created.status).toBe(200);
    return (created.body as { id: string }).id;
  };
  const reasonAt = (id: string, iso: string) => {
    vi.setSystemTime(new Date(iso));
    return (handle('GET', `/mt/vms/${id}/plan`, undefined).body as { reason: string }).reason;
  };

  it('the birth override is bounded: before its close the plan says manual override, on the closed Saturday it says schedule', () => {
    const id = born();
    expect(reasonAt(id, '2026-10-28T08:00:00Z')).toMatch(/manual override: run/);
    const sat = reasonAt(id, '2026-10-31T09:00:00Z');
    expect(sat).toMatch(/schedule/);
    expect(sat).not.toMatch(/manual override/);
  });

  it.each(['start', 'stop', 'clear-override'] as const)('a manual %s replaces the bounded override with a sticky one (real applyOverride writes "")', (op) => {
    const id = born();
    expect(handle('POST', `/mt/vms/${id}/${op}`, {}).status).toBe(200);
    const after = reasonAt(id, '2026-10-31T09:00:00Z'); // long past the old 15:00Z bound
    if (op === 'clear-override') expect(after).not.toMatch(/manual override/); // cleared: nothing held, whatever governs now
    else expect(after).toMatch(op === 'start' ? /manual override: run/ : /manual override: stop/);
  });
});

// ── REQ-BOX-TEMPLATE (design/BOX-TEMPLATES-DESIGN.md §3.2, §5): templates, the delete receipt and the journaled create ──
describe('box templates + the journaled create — mock parity (REQ-BOX-TEMPLATE)', () => {
  type Tpl = import('@idlezero/contracts').BoxTemplateV1;
  const RID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const list = () => handle('GET', '/mt/box-templates', undefined).body as Tpl[];
  const saveFrom = (boxId: string, name: string, n: number, over: Record<string, unknown> = {}) =>
    handle('POST', '/mt/box-templates', { boxId, name, requestId: RID(n), dataDiskChoice: 'none', sshKey: { kind: 'none' }, ...over });
  const boxIds = () => (handle('GET', '/mt/vms', undefined).body as Array<{ id: string }>).map((v) => v.id);

  beforeEach(() => {
    resetMockState();
    setScenario('healthy');
    setRole('admin');
    setPlatformAdmin(false);
    // the seeded org is at its plan's box cap: a create needs room (the parked upgrade lands on the next billing read)
    handle('POST', '/billing/upgrade', { tier: 'professional' });
    handle('GET', '/billing/me', undefined);
  });

  describe('scenarios show what they say', () => {
    it('healthy: three seeded templates, newest first, with an unknown setting and an invisible personal key projected as UNKNOWN', () => {
      expect(list().map((t) => t.name)).toEqual(['old-ci-box', 'build-box', 'legacy-dev']);
      const legacy = list().find((t) => t.name === 'legacy-dev')!;
      expect(legacy.settings.sshKey).toMatchObject({ kind: 'unknown' }); // msk-other-user is not the reader's — never a guess
      expect(legacy.settings.publicIp).toMatchObject({ kind: 'unknown' });
      expect(legacy.source.kind).toBe('real');
    });
    it('templates-empty: no template; templates-two: exactly the pair of the sketch, plus two UNRESOLVED create attempts in the box list', () => {
      setScenario('templates-empty');
      expect(list()).toEqual([]);
      setScenario('templates-two');
      expect(list().map((t) => t.name)).toEqual(['old-ci-box', 'build-box']);
      const rows = (handle('GET', '/mt/vms', undefined).body as Array<{ createState?: string; createLeftovers?: unknown[] }>).filter((v) => v.createState);
      expect(rows.map((r) => r.createState).sort()).toEqual(['compensation-unresolved', 'landed-incomplete']);
      expect(rows.every((r) => (r.createLeftovers ?? []).length > 0)).toBe(true);
      setScenario('healthy');
      expect((handle('GET', '/mt/vms', undefined).body as Array<{ createState?: string }>).some((v) => v.createState)).toBe(false);
    });
    it('a template the person saved stays visible under templates-empty (only the seeds follow the scenario)', () => {
      expect(saveFrom('vm2', 'idle-web', 1).status).toBe(201);
      setScenario('templates-empty');
      expect(list().map((t) => t.name)).toEqual(['idle-web']);
    });
  });

  describe('mt/box-templates', () => {
    it('members read; only an org-admin saves, renames and deletes (403 with the guard words)', () => {
      setRole('operator');
      expect(handle('GET', '/mt/box-templates', undefined).status).toBe(200);
      expect(handle('GET', '/mt/box-templates/tpl_build-box', undefined).status).toBe(200);
      expect(saveFrom('vm2', 'x', 2)).toMatchObject({ status: 403 });
      expect(handle('PATCH', '/mt/box-templates/tpl_build-box', { name: 'renamed' }).status).toBe(403);
      expect(handle('DELETE', '/mt/box-templates/tpl_build-box', undefined).status).toBe(403);
      expect(list()).toHaveLength(3); // no side effect
    });
    it('POST: 400 for a bad name / unknown field / bad choice (no template, no side effect); 404 for no such box', () => {
      for (const body of [
        { boxId: 'vm2', name: 'Bad Name', requestId: RID(3), dataDiskChoice: 'none', sshKey: { kind: 'none' } },
        { boxId: 'vm2', name: 'ok', requestId: 'not-a-uuid', dataDiskChoice: 'none', sshKey: { kind: 'none' } },
        { boxId: 'vm2', name: 'ok', requestId: RID(3), dataDiskChoice: 'maybe', sshKey: { kind: 'none' } },
        { boxId: 'vm2', name: 'ok', requestId: RID(3), dataDiskChoice: 'none', sshKey: { kind: 'none' }, extra: true },
      ]) expect(handle('POST', '/mt/box-templates', body).status).toBe(400);
      expect(saveFrom('no-such', 'ok', 3).status).toBe(404);
      expect(list()).toHaveLength(3);
    });
    it('POST from a real box that KEEPS its data disk: the template holds the exact disk instance and a single-use reference', () => {
      const r = saveFrom('vm1', 'devbox-tpl', 4, { dataDiskChoice: 'keep', sshKey: { kind: 'saved', keyId: 'msk1' } });
      expect(r.status).toBe(201);
      const t = r.body as Tpl;
      expect(t.source).toMatchObject({ boxId: 'vm1', boxName: 'spot-devbox-orion', kind: 'real', deleteOperationIds: [] });
      expect(t.settings.dataDisk).toMatchObject({ kind: 'known', value: { kind: 'kept', sizeGb: 256, sku: 'Premium_LRS' } });
      expect((t.settings.dataDisk as { value: { diskId: string } }).value.diskId).toBe((t.settings.dataDisk as { value: { diskId: string } }).value.diskId.toLowerCase());
      expect(t.reference).toEqual({ kind: 'kept', state: 'available' });
      expect(t.settings.sshKey).toMatchObject({ kind: 'known', value: { kind: 'saved', keyId: 'msk1', scope: 'personal' } });
    });
    it('POST: a mismatched disk choice, a key that is not the box\'s, a taken name and a failed disk read each refuse with nothing saved', () => {
      expect(saveFrom('vm1', 'wrong-choice', 5, { dataDiskChoice: 'none' }).status).toBe(409); // vm1 has an app data disk
      expect(saveFrom('vm2', 'wrong-key', 6, { sshKey: { kind: 'saved', keyId: 'msk2' } }).status).toBe(400); // msk2 is not vm4's key
      expect(saveFrom('vm2', 'build-box', 7)).toMatchObject({ status: 409, body: { code: 'TEMPLATE_NAME_TAKEN' } });
      setScenario('delete-unknown');
      expect(saveFrom('vm1', 'unreadable', 8, { dataDiskChoice: 'keep' }).status).toBe(502); // Azure could not be read
      expect(list().map((t) => t.name).sort()).toEqual(['build-box', 'legacy-dev', 'old-ci-box']);
    });
    it('POST is idempotent on requestId: the same payload answers the same template, a different one is REQUEST_ID_REUSED', () => {
      const a = saveFrom('vm2', 'idle-web', 9).body as Tpl;
      const again = saveFrom('vm2', 'idle-web', 9);
      expect(again.status).toBe(200); // not a second template
      expect((again.body as Tpl).id).toBe(a.id);
      expect(saveFrom('vm2', 'idle-web-2', 9)).toMatchObject({ status: 409, body: { code: 'REQUEST_ID_REUSED' } });
      expect(list().filter((t) => t.name.startsWith('idle-web'))).toHaveLength(1);
    });
    it('PATCH renames the label only (versionId stays); a taken or invalid name is refused; DELETE removes only the template', () => {
      const before = list().find((t) => t.id === 'tpl_build-box')!;
      const r = handle('PATCH', '/mt/box-templates/tpl_build-box', { name: 'ci-box' });
      expect(r.status).toBe(200);
      expect(r.body as Tpl).toMatchObject({ name: 'ci-box', versionId: before.versionId });
      expect(handle('PATCH', '/mt/box-templates/tpl_build-box', { name: 'old-ci-box' })).toMatchObject({ status: 409, body: { code: 'TEMPLATE_NAME_TAKEN' } });
      expect(handle('PATCH', '/mt/box-templates/tpl_build-box', { name: 'BAD' }).status).toBe(400);
      const boxes = boxIds();
      expect(handle('DELETE', '/mt/box-templates/tpl_build-box', undefined).status).toBe(204);
      expect(list().map((t) => t.id)).not.toContain('tpl_build-box');
      expect(boxIds()).toEqual(boxes); // nothing in Azure (the box list) changed
      expect(handle('GET', '/mt/box-templates/tpl_build-box', undefined).status).toBe(404);
    });
  });

  describe('the delete receipt binds a delete to the template saved from THAT box', () => {
    it('a receipt for another machine is refused 409 and nothing is deleted; the right one appends the delete id (real box)', () => {
      const t = saveFrom('vm1', 'devbox-tpl', 10, { dataDiskChoice: 'keep' }).body as Tpl;
      const wrong = handle('DELETE', '/mt/vms/vm3', { dataDisks: 'keep', templateReceipt: { templateId: t.id } });
      expect(wrong.status).toBe(409);
      expect(boxIds()).toContain('vm3');
      const right = handle('DELETE', '/mt/vms/vm1', { dataDisks: 'keep', templateReceipt: { templateId: t.id } });
      expect(right.status).toBe(200);
      const op = right.body as { id: string };
      expect(list().find((x) => x.id === t.id)!.source.deleteOperationIds).toEqual([op.id]);
      expect(boxIds()).not.toContain('vm1');
    });
    it('a mock box: the receipt is checked before the row goes (409), then 204 and the audit id is appended', () => {
      const made = handle('POST', '/mt/vms', { name: 'mock-one', accountId: 'ac1' });
      const id = (made.body as { id: string }).id;
      const t = saveFrom(id, 'mock-one-tpl', 11).body as Tpl;
      expect(t.source.kind).toBe('mock');
      expect(handle('DELETE', `/mt/vms/${id}`, { templateReceipt: { templateId: 'tpl_build-box' } }).status).toBe(409);
      expect(boxIds()).toContain(id);
      expect(handle('DELETE', `/mt/vms/${id}`, { templateReceipt: { templateId: t.id } }).status).toBe(204);
      expect(list().find((x) => x.id === t.id)!.source.deleteOperationIds).toHaveLength(1);
    });
    it('a malformed receipt is a 400; a delete without a receipt is today\'s delete', () => {
      expect(handle('DELETE', '/mt/vms/vm3', { dataDisks: 'keep', templateReceipt: { id: 'x' } }).status).toBe(400);
      expect(handle('DELETE', '/mt/vms/vm3', { dataDisks: 'keep' }).status).toBe(200);
    });
  });

  describe('Start again re-attaches the kept disk once (single-use reference)', () => {
    const attach = (over: Record<string, unknown> = {}) => {
      const kept = (handle('GET', '/mt/disks?state=kept', undefined).body as { disks: Array<{ id: string; name: string }> }).disks.find((d) => d.name === 'old-ci-data-0');
      return handle('POST', '/mt/vms', {
        name: 'old-ci-box-2', accountId: 'ac1', region: 'eastus', size: 'Standard_D2as_v5', provisionMode: 'live', dataDiskGb: 0,
        existingDataDiskId: kept?.id ?? 'x', fromTemplate: { templateId: 'tpl_old-ci', versionId: 'tv_old-ci-1' }, ...over,
      });
    };
    it('healthy: the template\'s disk is NOT in the kept list (the "gone" branch) and the live switches read off', () => {
      expect((handle('GET', '/mt/disks?state=kept', undefined).body as { disks: Array<{ name: string }> }).disks.map((d) => d.name)).not.toContain('old-ci-data-0');
      expect(handle('GET', '/mt/vms/provision-config', undefined).body).toMatchObject({ liveCreateEnabled: false });
      expect(attach({ existingDataDiskId: 'x' }).status).toBe(400);
    });
    it('templates-two: the disk is listed; the create consumes the reference and the disk leaves the list; a second start is refused', () => {
      setScenario('templates-two');
      expect(handle('GET', '/mt/vms/provision-config', undefined).body).toMatchObject({ liveCreateEnabled: true });
      const r = attach();
      expect(r.status).toBe(200);
      const box = r.body as { id: string; azureId: string; fromTemplate?: unknown };
      expect(box.azureId.startsWith('/subscriptions/mock/')).toBe(false); // a live create reads as a real box
      expect(box.fromTemplate).toEqual({ templateId: 'tpl_old-ci', versionId: 'tv_old-ci-1' });
      expect(list().find((t) => t.id === 'tpl_old-ci')!.reference).toMatchObject({ state: 'consumed', consumedBy: box.id });
      expect((handle('GET', '/mt/disks?state=kept', undefined).body as { disks: Array<{ name: string }> }).disks.map((d) => d.name)).not.toContain('old-ci-data-0');
      const second = attach({ name: 'old-ci-box-3', existingDataDiskId: 'x' });
      expect(second).toMatchObject({ status: 409, body: { code: 'TEMPLATE_REFERENCE_CONSUMED' } });
    });
    it('template-reference-consumed: refused TEMPLATE_REFERENCE_CONSUMED with no box created', () => {
      setScenario('template-reference-consumed');
      expect(list().find((t) => t.id === 'tpl_old-ci')!.reference).toMatchObject({ state: 'consumed' });
      const before = boxIds();
      expect(attach()).toMatchObject({ status: 409, body: { code: 'TEMPLATE_REFERENCE_CONSUMED' } });
      expect(boxIds()).toEqual(before);
    });
    it('template-disk-held: the kept list says who holds the disk and since when; a create that still asks for it → 409 DISK_HELD {purpose}, no box, no reservation, the reference stays available', () => {
      setScenario('template-disk-held');
      const listed = (handle('GET', '/mt/disks?state=kept', undefined).body as { disks: Array<{ name: string; heldBy?: { purpose: string; since: string } | null }> }).disks.find((d) => d.name === 'old-ci-data-0')!;
      expect(listed.heldBy).toMatchObject({ purpose: 'attach' });
      expect(Number.isNaN(new Date(listed.heldBy!.since).getTime())).toBe(false);
      const before = boxIds();
      const r = attach({ requestId: '00000000-0000-4000-8000-0000000000f1' });
      expect(r).toMatchObject({ status: 409, body: { code: 'DISK_HELD', purpose: 'attach', attempt: 'none' } }); // the marker ends the browser's journal
      expect(boxIds()).toEqual(before);
      expect(list().find((t) => t.id === 'tpl_old-ci')!.reference).toEqual({ kind: 'kept', state: 'available' });
      expect(handle('GET', '/mt/vms/attempts/00000000-0000-4000-8000-0000000000f1', undefined).status).toBe(404); // nothing was reserved
      setScenario('templates-two');
      expect((handle('GET', '/mt/disks?state=kept', undefined).body as { disks: Array<{ name: string; heldBy?: unknown }> }).disks.find((d) => d.name === 'old-ci-data-0')).not.toHaveProperty('heldBy');
    });
    it('template-disk-replaced: another instance sits at the old address → DISK_REPLACED, no box', () => {
      setScenario('template-disk-replaced');
      const listed = (handle('GET', '/mt/disks?state=kept', undefined).body as { disks: Array<{ name: string; instanceId: string | null }> }).disks.find((d) => d.name === 'old-ci-data-0')!;
      const saved = (list().find((t) => t.id === 'tpl_old-ci')!.settings.dataDisk as { value: { instanceId: string } }).value.instanceId;
      expect(listed.instanceId).not.toBe(saved);
      const before = boxIds();
      expect(attach()).toMatchObject({ status: 409, body: { code: 'DISK_REPLACED' } });
      expect(boxIds()).toEqual(before);
    });
  });

  describe('the stuck-hold way out (POST mt/disks/:id/holds/release | confirm-gone; KeptDiskV1.heldBy.operatorAction) — REQ-BOX-TEMPLATE T6/T7 parity', () => {
    type Held = { id: string; name: string; instanceId: string | null; heldBy?: { purpose: string; since: string; operatorAction?: string | null } | null };
    const keptList = () => (handle('GET', '/mt/disks?state=kept', undefined).body as { disks: Held[] }).disks;
    const diskA = () => keptList().find((d) => d.name === 'old-ci-data-0');
    const holdUrl = (d: Held, action: 'release' | 'confirm-gone') => `/mt/disks/${encodeURIComponent(d.id)}/holds/${action}`;
    const act = (d: Held, action: 'release' | 'confirm-gone', body: unknown = { instanceId: d.instanceId }) => handle('POST', holdUrl(d, action), body);

    it('operatorAction follows the api\'s rule: an unconfirmed attach hold past the abort window → release; an in-flight one → null; a delete hold nobody recorded → confirm-gone', () => {
      setScenario('template-disk-held'); // attach started a minute ago WITH its operation recorded: it clears itself
      expect(diskA()!.heldBy).toMatchObject({ purpose: 'attach', operatorAction: null });
      setScenario('kept-disk-hold-release-offered');
      expect(diskA()!.heldBy).toMatchObject({ purpose: 'attach', operatorAction: 'release' });
      setScenario('kept-disk-hold-confirm-gone');
      expect(diskA()!.heldBy).toMatchObject({ purpose: 'delete', operatorAction: 'confirm-gone' });
      setScenario('templates-two');
      expect(diskA()).not.toHaveProperty('heldBy');
    });

    it('kept-disk-hold-release-offered: the release is accepted with the audited residual sentence, the hold leaves the list, and a second release finds no hold', () => {
      setScenario('kept-disk-hold-release-offered');
      const d = diskA()!;
      const r = act(d, 'release');
      expect(r).toMatchObject({ status: 200, body: { released: true } });
      expect((r.body as { residual: string }).residual).toMatch(/can still end up attached to the box it was aimed at.*no new charge starts/s);
      expect(diskA()).not.toHaveProperty('heldBy');
      expect(act(d, 'release')).toMatchObject({ status: 404, body: { message: 'no such hold on that disk' } });
      expect((handle('GET', '/mt/activity', undefined).body as unknown as Array<{ action: string }>).some((a) => a.action === 'kept-disk-hold-released-by-operator')).toBe(true);
    });

    it('kept-disk-hold-confirm-gone: accepted because Azure reads the disk gone; the disk leaves the list. A delete hold is never RELEASED for reuse', () => {
      setScenario('kept-disk-hold-confirm-gone');
      const d = diskA()!;
      expect(act(d, 'release')).toMatchObject({ status: 409, body: { message: 'a possibly-pending delete is never released for reuse; it clears when Azure reads the disk gone' } });
      expect(diskA()).toBeTruthy(); // the refusal changed nothing
      expect(act(d, 'confirm-gone')).toMatchObject({ status: 200, body: { cleared: true } });
      expect(diskA()).toBeUndefined();
    });

    it('kept-disk-hold-refused: both ways out are offered from the list and both are refused by the fresh read, with the reasons, changing nothing', () => {
      setScenario('kept-disk-hold-refused');
      const a = diskA()!;
      const b = keptList().find((d) => d.name === 'old-ci-scratch-0')!;
      expect(a.heldBy).toMatchObject({ operatorAction: 'release' });
      expect(b.heldBy).toMatchObject({ purpose: 'delete', operatorAction: 'confirm-gone' });
      expect(act(a, 'release')).toMatchObject({ status: 409, body: { message: 'the disk is attached' } });
      expect(act(b, 'confirm-gone')).toMatchObject({ status: 409, body: { message: 'Azure still shows the disk — it is not offered for reuse until it reads gone' } });
      expect(keptList().filter((d) => d.heldBy).map((d) => d.heldBy!.operatorAction)).toEqual(['release', 'confirm-gone']);
    });

    it('confirm-gone on an attach hold is refused "not a delete hold"', () => {
      setScenario('kept-disk-hold-release-offered');
      expect(act(diskA()!, 'confirm-gone')).toMatchObject({ status: 409, body: { message: 'this is not a delete hold' } });
    });

    it('the route\'s guards, in the server\'s order: role 403 → body 400 (every message) → malformed id 400 → outside the org 404 → no hold on that instance 404', () => {
      setScenario('kept-disk-hold-release-offered');
      const d = diskA()!;
      setRole('operator');
      expect(act(d, 'release')).toMatchObject({ status: 403 });
      setRole('admin');
      expect(act(d, 'release', {})).toMatchObject({ status: 400, body: { message: ['instanceId must be shorter than or equal to 64 characters', 'instanceId must be longer than or equal to 1 characters', 'instanceId must be a string'] } });
      expect(act(d, 'release', { instanceId: d.instanceId, extra: 1 })).toMatchObject({ status: 400, body: { message: ['property extra should not exist'] } });
      expect(handle('POST', `/mt/disks/${encodeURIComponent('not-a-disk')}/holds/release`, { instanceId: 'x' })).toMatchObject({ status: 400 });
      expect(handle('POST', `/mt/disks/${encodeURIComponent('/subscriptions/other/resourceGroups/rg/providers/Microsoft.Compute/disks/x')}/holds/release`, { instanceId: 'x' })).toMatchObject({ status: 404, body: { message: 'no such disk' } });
      expect(act(d, 'release', { instanceId: 'a-different-instance' })).toMatchObject({ status: 404, body: { message: 'no such hold on that disk' } });
      expect(diskA()!.heldBy).toMatchObject({ operatorAction: 'release' }); // none of the refusals changed anything
    });

    it('with no hold in the scenario there is nothing to release or confirm (404)', () => {
      setScenario('templates-two');
      const d = diskA()!;
      expect(act(d, 'release')).toMatchObject({ status: 404 });
      expect(act(d, 'confirm-gone')).toMatchObject({ status: 404 });
    });

    it('the refusal reasons of the rule itself (the api\'s operatorReleaseOffer / confirmDeleteGone), one by one', () => {
      const now = new Date('2026-10-28T12:00:00Z');
      const ago = (ms: number) => new Date(now.getTime() - ms);
      const attach = { purpose: 'attach' as const, submittedAt: ago(10 * 60_000), operations: 0, doNotReuse: false };
      const idle = { state: 'present' as const, deleting: false, attachedTo: null };
      expect(operatorReleaseVerdict(attach, now, idle)).toEqual({ offered: true });
      expect(operatorReleaseVerdict({ ...attach, submittedAt: ago(5_000) }, now, idle)).toEqual({ offered: false, reason: 'the request may still be in flight — wait for the abort window to pass' });
      expect(operatorReleaseVerdict({ ...attach, operations: 1 }, now, idle)).toEqual({ offered: false, reason: 'this hold is not unconfirmed' });
      expect(operatorReleaseVerdict({ ...attach, submittedAt: null }, now, idle)).toEqual({ offered: false, reason: 'this hold is not unconfirmed' });
      expect(operatorReleaseVerdict(attach, now, { ...idle, attachedTo: '/vm' })).toEqual({ offered: false, reason: 'the disk is attached' });
      expect(operatorReleaseVerdict(attach, now, { ...idle, deleting: true })).toEqual({ offered: false, reason: 'Azure reports the disk Deleting' });
      expect(operatorReleaseVerdict(attach, now, { state: 'gone' })).toEqual({ offered: false, reason: 'the disk is gone' });
      expect(operatorReleaseVerdict(attach, now, { state: 'unreadable' })).toEqual({ offered: false, reason: 'the disk could not be read' });
      expect(operatorReleaseVerdict({ ...attach, purpose: 'delete' }, now, idle).offered).toBe(false);
      expect(operatorReleaseVerdict({ ...attach, doNotReuse: true }, now, idle).offered).toBe(false);
      const del = { ...attach, purpose: 'delete' as const, doNotReuse: true };
      expect(confirmGoneRefusal(del, { state: 'gone' })).toBeNull();
      expect(confirmGoneRefusal(del, idle)).toBe('Azure still shows the disk — it is not offered for reuse until it reads gone');
      expect(confirmGoneRefusal(del, { state: 'unreadable' })).toBe('the disk could not be read just now, so it is not offered for reuse yet — try again');
      expect(confirmGoneRefusal(attach, { state: 'gone' })).toBe('this is not a delete hold');
    });
  });


  describe('a pasted box key (design §3.3a): vm5 was created with a key nobody saved', () => {
    it('its recorded fingerprint is the REAL OpenSSH fingerprint of MOCK_UNSAVED_BOX_KEY and no saved key holds it; saving the pasted key stamps the SAME fingerprint, so the template save accepts it', () => {
      const assigned = (handle('GET', '/mt/vms', undefined).body as Array<{ id: string; sshKeys?: { assigned: Array<{ fingerprint: string }> } }>).find((v) => v.id === 'vm5')!.sshKeys!.assigned;
      expect(assigned).toHaveLength(1);
      expect(assigned[0].fingerprint).toBe(sshPublicKeyFingerprint(MOCK_UNSAVED_BOX_KEY));
      const before = handle('GET', '/mt/ssh-keys', undefined).body as { personal: Array<{ fingerprint: string }>; org: Array<{ fingerprint: string }> };
      expect([...before.personal, ...before.org].some((k) => k.fingerprint === assigned[0].fingerprint)).toBe(false);
      const saved = handle('POST', '/mt/ssh-keys', { scope: 'user', label: 'build agent', publicKey: MOCK_UNSAVED_BOX_KEY });
      expect(saved.status).toBe(201);
      expect((saved.body as { fingerprint: string }).fingerprint).toBe(assigned[0].fingerprint);
      const t = saveFrom('vm5', 'build-agent-t', 7, { sshKey: { kind: 'saved', keyId: (saved.body as { id: string }).id } });
      expect(t).toMatchObject({ status: 201 });
      expect((t.body as Tpl).settings.sshKey).toMatchObject({ kind: 'known', value: { kind: 'saved', fingerprint: assigned[0].fingerprint } });
    });
    it('a key that is not the box\'s is refused by the template save (the web checks first, the server still re-checks)', () => {
      const other = handle('POST', '/mt/ssh-keys', { scope: 'user', label: 'someone', publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl me@laptop' });
      expect(saveFrom('vm5', 'wrong-key', 8, { sshKey: { kind: 'saved', keyId: (other.body as { id: string }).id } })).toMatchObject({ status: 400 });
    });
  });

  describe('the journaled create (requestId)', () => {
    const create = (n: number, over: Record<string, unknown> = {}) =>
      handle('POST', '/mt/vms', { name: `journal-${n}`, accountId: 'ac1', region: 'eastus', size: 'Standard_D2as_v5', requestId: RID(100 + n), ...over });
    const status = (n: number) => handle('GET', `/mt/vms/attempts/${RID(100 + n)}`, undefined);

    it('a rejection BEFORE the reservation carries attempt:"none" (400 name, 409 name taken, 402 cap) — and only with a requestId', () => {
      expect(create(1, { name: 'Bad Name' })).toMatchObject({ status: 400, body: { attempt: 'none' } });
      expect(create(2, { name: 'spot-devbox-orion' })).toMatchObject({ status: 409, body: { attempt: 'none' } });
      expect(create(3, { accountId: 'nope' })).toMatchObject({ status: 400, body: { attempt: 'none' } });
      expect(handle('POST', '/mt/vms', { name: 'Bad Name', accountId: 'ac1' }).body).not.toHaveProperty('attempt'); // id-less create: today's answer
      expect(status(1).status).toBe(404); // nothing was reserved
    });
    it('success: the status reads succeeded with the box; the same id + payload answers the SAME box (deduplicated); a changed payload is REQUEST_ID_REUSED', () => {
      const r = create(4);
      expect(r.status).toBe(200);
      const box = r.body as { id: string; createRequestId?: string };
      expect(box.createRequestId).toBe(RID(104));
      expect(status(4).body).toMatchObject({ state: 'succeeded', boxId: box.id, leftovers: [] });
      const again = create(4);
      expect(again.status).toBe(200);
      expect(again.body).toMatchObject({ id: box.id, deduplicated: true });
      expect(boxIds().filter((x) => x === box.id)).toHaveLength(1);
      expect(create(4, { size: 'Standard_D4as_v5' })).toMatchObject({ status: 409, body: { code: 'REQUEST_ID_REUSED' } });
    });
    it('create-journal-lost-answer: the box EXISTS but the answer is a marker-less 504; status pending once, then succeeded; the replay finds it, never a second box', () => {
      setScenario('create-journal-lost-answer');
      const lost = create(5);
      expect(lost.status).toBe(504);
      expect(lost.body).not.toHaveProperty('attempt');
      expect(create(5)).toMatchObject({ status: 409, body: { code: 'CREATE_IN_PROGRESS' } }); // still being confirmed: nothing new started
      const first = status(5).body as { state: string; boxId: string };
      expect(first.state).toBe('pending');
      expect(status(5).body).toMatchObject({ state: 'succeeded', boxId: first.boxId });
      expect(create(5)).toMatchObject({ status: 200, body: { id: first.boxId, deduplicated: true } });
      expect(boxIds().filter((id) => id === first.boxId)).toHaveLength(1);
    });
    it('create-failed-safely: a marker-less 500, the status reads failed-safely and a replay creates nothing', () => {
      setScenario('create-failed-safely');
      const before = boxIds();
      const failed = create(6);
      expect(failed.status).toBe(500);
      expect(failed.body).not.toHaveProperty('attempt');
      expect(status(6).body).toMatchObject({ state: 'failed-safely', boxId: null });
      const replay = create(6);
      expect(replay).toMatchObject({ status: 409, body: { state: 'failed-safely' } });
      expect(boxIds()).toEqual(before);
    });
    it('deleting the box a journaled create made turns its attempt into `deleted` (CREATE_DELETED on replay)', () => {
      const box = create(7).body as { id: string };
      expect(handle('DELETE', `/mt/vms/${box.id}`, undefined).status).toBe(204);
      expect(status(7).body).toMatchObject({ state: 'deleted' });
      expect(create(7)).toMatchObject({ status: 409, body: { code: 'CREATE_DELETED' } });
    });
    it('the attempt status is org-admin only; an unknown id is 404 ("not reserved yet"); a malformed requestId is a 400', () => {
      setRole('operator');
      expect(status(8).status).toBe(403);
      setRole('admin');
      expect(status(8).status).toBe(404);
      expect(handle('POST', '/mt/vms', { name: 'x', accountId: 'ac1', requestId: 'nope' }).status).toBe(400);
    });
  });
});

/**
 * OWNERSHIP PROTOCOL parity (design/MULTI-TENANT-DESIGN.md §13.6.1, §13.13 AC12, §14.5): the mock answers re-adopt and release
 * the way the api does — the refusal words and conditions are COPIES, so the first test below reads the api's table and fails
 * on any drift; the rest pin the 409 shapes (`@idlezero/contracts` ownership-operations) and the operation view on the detail read.
 */
describe('ownership protocol — mock parity (re-adopt refusals, operation view, release)', () => {
  beforeEach(() => { resetMockState(); setScenario('healthy'); setRole('admin'); setPlatformAdmin(false); });
  const body = (r: { body: unknown }) => r.body as Record<string, unknown>;
  const auditOf = (id: string) => handle('GET', `/mt/vms/${id}/audit`, undefined).body as Array<{ action: string; detail: string }>;
  const OP_ID = /^[0-9A-HJKMNP-TV-Z]{26}$/;

  it('the refusal words and the condition of every reason are the api\'s own (a kept parity test against recovery-proof.ts)', () => {
    const src = readFileSync(resolve(process.cwd(), '..', 'api', 'src', 'org', 'ownership', 'recovery-proof.ts'), 'utf8') // vitest runs with the package as cwd;
    const block = (name: string): string => {
      const at = src.indexOf(`export const ${name}`);
      expect(at, `${name} not found in the api source`).toBeGreaterThan(-1);
      return src.slice(at, src.indexOf('};', at));
    };
    const words: Record<string, string> = {};
    for (const line of block('REFUSAL_WORDS').split('\n')) {
      const m = /^\s*(?:'([a-z-]+)'|([a-z]+)):\s*(?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)")/.exec(line);
      if (m) words[m[1] ?? m[2]] = m[3] ?? m[4];
    }
    const conditions: Record<string, number> = {};
    for (const m of block('CONDITION_OF').matchAll(/(?:'([a-z-]+)'|\b([a-z]+)):\s*(\d)/g)) conditions[m[1] ?? m[2]] = Number(m[3]);
    expect(Object.keys(words).sort()).toEqual([...Object.keys(REFUSAL_WORDS)].sort());
    expect(words).toEqual(REFUSAL_WORDS);
    expect(conditions).toEqual(CONDITION_OF);
    // …and the mock offers one scenario per reason the contract names, none invented
    expect([...READOPT_REFUSAL_REASONS].sort()).toEqual(Object.keys(REFUSAL_WORDS).filter((k) => k !== 'ambiguous').sort());
    for (const reason of READOPT_REFUSAL_REASONS) expect(SCENARIOS).toContain(refusalScenarioOf(reason));
  });

  it('drift-a: managedBy kept, the missing spotOrg tag written back — one success row, the box is managed again', () => {
    setScenario('drift-a');
    const r = handle('POST', '/mt/vms/vm4/re-adopt', {});
    expect(r.status).toBe(201);
    expect(body(r).quarantinedAt).toBeNull();
    const row = auditOf('vm4').find((a) => a.action === 're-adopt');
    expect(row?.detail).toBe('re-adopted spot-idle-web back into management — the missing spotOrg tag was written back (it had left: its workspace tag changed outside the app)');
  });

  it('drift-b: an on-demand box with no ownership tags — managedBy and spotOrg written back', () => {
    setScenario('drift-b');
    expect((handle('GET', '/mt/vms/vm4', undefined).body as { priority: string }).priority).toBe('on-demand');
    const r = handle('POST', '/mt/vms/vm4/re-adopt', {});
    expect(r.status).toBe(201);
    expect(auditOf('vm4').find((a) => a.action === 're-adopt')?.detail).toContain('— the missing managedBy and spotOrg tags were written back (it had left:');
  });

  it('drift-ambiguous: 409 ownership-ambiguous with the generic words, a re-adopt-refused row, the box stays quarantined', () => {
    setScenario('drift-ambiguous');
    const r = handle('POST', '/mt/vms/vm4/re-adopt', {});
    expect(r.status).toBe(409);
    expect(r.body).toEqual({ statusCode: 409, message: 'the app cannot decide who owns this machine — contact support', code: 'ownership-ambiguous' });
    expect(auditOf('vm4').find((a) => a.action === 're-adopt-refused')?.detail).toBe('re-adopt of spot-idle-web was refused — nothing was changed in Azure (the app cannot decide who owns this machine — contact support [condition 3: ambiguous])');
    expect(body(handle('GET', '/mt/vms/vm4', undefined)).quarantinedAt).toBeTruthy();
  });

  it.each(READOPT_REFUSAL_REASONS.map((r) => [r]))('drift-refused-%s: 409 readopt-refused with that reason and its §14.5 words; nothing changed', (reason) => {
    setScenario(refusalScenarioOf(reason) as Scenario);
    const r = handle('POST', '/mt/vms/vm4/re-adopt', {});
    expect(r.status).toBe(409);
    expect(r.body).toEqual({ statusCode: 409, message: REFUSAL_WORDS[reason], code: 'readopt-refused', reason });
    // none of the words names an organization, a count, an account or a tag value (§13.9)
    expect(JSON.stringify(r.body)).not.toMatch(/\b(org-|acc\d|ac\d|\d+ organi)/i);
    expect(auditOf('vm4').find((a) => a.action === 're-adopt-refused')?.detail).toContain(`[condition ${CONDITION_OF[reason]}: ${reason}]`);
    expect(auditOf('vm4').some((a) => a.action === 're-adopt' || a.action === 'adopt')).toBe(false);
    expect(body(handle('GET', '/mt/vms/vm4', undefined)).quarantinedAt).toBeTruthy();
  });

  it('drift-unknown-write: 409 ownership-write-unconfirmed; the box STAYS quarantined and its detail carries the operation in change-unconfirmed', () => {
    setScenario('drift-unknown-write');
    expect(body(handle('GET', '/mt/vms/vm4', undefined)).ownershipOperation).toBeUndefined();
    const r = handle('POST', '/mt/vms/vm4/re-adopt', {});
    expect(r.status).toBe(409);
    const b = body(r);
    expect(b).toMatchObject({ statusCode: 409, code: 'ownership-write-unconfirmed', request: 'readopt' });
    expect(b.operationId).toMatch(OP_ID);
    expect(Date.parse(b.resolvableAt as string)).toBeGreaterThan(Date.now());
    const detail = body(handle('GET', '/mt/vms/vm4', undefined));
    expect(detail.quarantinedAt).toBeTruthy();
    expect(detail.ownershipOperation).toEqual({ v: 1, operationId: b.operationId, request: 'readopt', state: 'change-unconfirmed', phase: 'tag-issued', resolvableAt: b.resolvableAt });
    // asking again meets the SAME held operation — not a second one
    const again = handle('POST', '/mt/vms/vm4/re-adopt', {});
    expect(again.status).toBe(409);
    expect(body(again).operationId).toBe(b.operationId);
    // the list never carries the view (only the detail read does, as the api's `get`)
    expect((handle('GET', '/mt/vms', undefined).body as Array<Record<string, unknown>>).every((v) => v.ownershipOperation === undefined)).toBe(true);
  });

  it('release answers ReleaseResponseV1 {operationId, outcome}, and a released box leaves the list', () => {
    const r = handle('POST', '/mt/vms/vm1/release', {});
    expect(r.status).toBe(200);
    expect(body(r).operationId).toMatch(OP_ID);
    expect(body(r).outcome).toBe('released');
    expect(handle('GET', '/mt/vms/vm1', undefined).status).toBe(404);
  });

  it('named release refuses unknown and invalid operation IDs before changing the box', () => {
    expect(handle('POST', '/mt/vms/vm1/release', { operationId: 'unknown' }).status).toBe(404);
    for (const operationId of [null, {}, '', 'bad id']) {
      expect(handle('POST', '/mt/vms/vm1/release', { operationId }).status).toBe(400);
    }
    expect(handle('GET', '/mt/vms/vm1', undefined).status).toBe(200);
  });

  it('completed named release replays exactly after removal and stays bound to its box and scenario', () => {
    const first = handle('POST', '/mt/vms/vm1/release', {});
    const operationId = body(first).operationId;
    expect(first.status).toBe(200);
    expect(handle('GET', '/mt/vms/vm1', undefined).status).toBe(404);
    expect(handle('POST', '/mt/vms/vm1/release', { operationId })).toEqual(first);
    expect(handle('POST', '/mt/vms/vm2/release', { operationId }).status).toBe(404);
    expect(handle('GET', '/mt/vms/vm2', undefined).status).toBe(200);
    setRole('operator');
    expect(handle('POST', '/mt/vms/vm1/release', { operationId }).status).toBe(403);
    setRole('admin'); setScenario('empty');
    expect(handle('POST', '/mt/vms/vm1/release', { operationId }).status).toBe(404);
  });

  it('ownership-running: the detail carries a RUNNING release; a second release answers 409 ownership-op-in-progress with that operation id', () => {
    setScenario('ownership-running');
    const view = body(handle('GET', '/mt/vms/vm1', undefined)).ownershipOperation as Record<string, unknown>;
    expect(view).toMatchObject({ v: 1, request: 'release', state: 'running', phase: 'tag-issued', resolvableAt: null });
    expect(view.operationId).toMatch(OP_ID);
    const r = handle('POST', '/mt/vms/vm1/release', {});
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ statusCode: 409, code: 'ownership-op-in-progress', operationId: view.operationId, request: 'release' });
    expect(handle('GET', '/mt/vms/vm1', undefined).status).toBe(200); // nothing was released
    expect(body(handle('GET', '/mt/vms/vm2', undefined)).ownershipOperation).toBeUndefined(); // only the box that holds one
  });

  it('ownership-unconfirmed: the view carries resolvableAt; release answers 409 ownership-write-unconfirmed with it', () => {
    setScenario('ownership-unconfirmed');
    const view = body(handle('GET', '/mt/vms/vm1', undefined)).ownershipOperation as Record<string, unknown>;
    expect(view).toMatchObject({ request: 'release', state: 'change-unconfirmed' });
    expect(Date.parse(view.resolvableAt as string)).toBeGreaterThan(Date.now());
    const r = handle('POST', '/mt/vms/vm1/release', {});
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ code: 'ownership-write-unconfirmed', operationId: view.operationId, resolvableAt: view.resolvableAt });
  });

  it('ownership-unfinished: an unfinished re-adopt is RESUMED by a re-adopt and met by a release as ownership-op-other-kind', () => {
    setScenario('ownership-unfinished');
    const view = body(handle('GET', '/mt/vms/vm4', undefined)).ownershipOperation as Record<string, unknown>;
    expect(view).toMatchObject({ request: 'readopt', state: 'unfinished', phase: 'children', resolvableAt: null });
    const rel = handle('POST', '/mt/vms/vm4/release', {});
    expect(rel.status).toBe(409);
    expect(rel.body).toMatchObject({ code: 'ownership-op-other-kind', operationId: view.operationId, request: 'readopt' });
    const resumed = handle('POST', '/mt/vms/vm4/re-adopt', {});
    expect(resumed.status).toBe(201);
    expect(body(handle('GET', '/mt/vms/vm4', undefined)).ownershipOperation).toBeUndefined(); // the operation ended
  });

  it('named re-adopt resumes the exact operation and replays its receipt without a second mutation', () => {
    setScenario('ownership-unfinished');
    const view = body(handle('GET', '/mt/vms/vm4', undefined)).ownershipOperation as { operationId: string };
    expect(handle('POST', '/mt/vms/vm4/re-adopt', { operationId: 'wrong' }).status).toBe(404);
    expect(handle('POST', '/mt/vms/vm4/re-adopt', { operationId: {} }).status).toBe(400);
    const first = handle('POST', '/mt/vms/vm4/re-adopt', { operationId: view.operationId });
    expect(first).toMatchObject({ status: 201, body: { operationId: view.operationId, request: 'readopt', outcome: 're-adopted' } });
    expect(handle('POST', '/mt/vms/vm4/re-adopt', { operationId: view.operationId })).toEqual(first);
    expect(handle('POST', '/mt/vms/vm1/re-adopt', { operationId: view.operationId }).status).toBe(404);
    setScenario('healthy');
    expect(handle('POST', '/mt/vms/vm4/re-adopt', { operationId: view.operationId }).status).toBe(404);
  });
  it('unknown named adoption is refused before unmanaged inventory is changed', () => {
    setScenario('healthy');
    expect(handle('POST', '/mt/governance/adopt', { accountId: 'a1', azureId: '/missing', operationId: 'unknown' }).status).toBe(404);
    expect(handle('POST', '/mt/governance/adopt', { accountId: 'a1', azureId: '/missing', operationId: {} }).status).toBe(400);
  });

  it('a scenario switch drops the held operation (no leak into the next scenario); no operation under healthy', () => {
    setScenario('ownership-running');
    expect(body(handle('GET', '/mt/vms/vm1', undefined)).ownershipOperation).toBeTruthy();
    setScenario('healthy');
    expect(body(handle('GET', '/mt/vms/vm1', undefined)).ownershipOperation).toBeUndefined();
  });

  it('the old `error` scenario still answers the 404 the server still raises (machine gone / recorded elsewhere)', () => {
    setScenario('error');
    expect(handle('POST', '/mt/vms/vm4/re-adopt', {}).status).toBe(404);
  });
});

describe('POST mt/vms/attempts/:requestId/checked — parity with the api route (REQ-BOX-TEMPLATE T8, "Mark as checked in Azure")', () => {
  const REAPED = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const LOST = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'; // a live attempt (timed out), seeded in every scenario
  const post = (id: string, body: unknown = {}) => handle('POST', `/mt/vms/attempts/${id}/checked`, body);
  const rows = () => (handle('GET', '/mt/activity', undefined).body as unknown as Array<{ action: string; detail?: string }>).filter((a) => a.action === 'create-attempt-checked-by-operator');
  const listed = () => (handle('GET', '/mt/vms', undefined).body as Array<{ id: string; createRequestId?: string }>).filter((v) => v.id.startsWith('reaped:'));

  beforeEach(() => {
    resetMockState();
    setScenario('create-attempt-reaped-unresolved');
    setRole('admin');
    handle('POST', '/billing/upgrade', { tier: 'professional' }); // the seeded org is at its plan's box cap: a create needs room
    handle('GET', '/billing/me', undefined);
  });

  it('the scenario exists and lists the given-up attempt on the box list the way the api does (id `reaped:<requestId>`, parts "unknown")', () => {
    expect(SCENARIOS).toContain('create-attempt-reaped-unresolved');
    expect(listed()).toHaveLength(1);
    expect(listed()[0]).toMatchObject({ id: `reaped:${REAPED}`, createRequestId: REAPED, createState: 'compensation-unresolved', azureId: `pending:reaped:${REAPED}` });
    expect(handle('GET', `/mt/vms/attempts/${REAPED}`, undefined).body).toMatchObject({ state: 'reaped-unresolved' });
    setScenario('healthy');
    expect(listed()).toHaveLength(0);
  });

  it('accepted: { resolved: true, already: false }, ONE audit row, it leaves the list, and the status says who closed it', () => {
    expect(post(REAPED)).toMatchObject({ status: 200, body: { resolved: true, already: false } });
    expect(rows()).toHaveLength(1);
    expect(listed()).toHaveLength(0);
    expect(handle('GET', `/mt/vms/attempts/${REAPED}`, undefined).body).toMatchObject({ state: 'reaped-unresolved', leftovers: [], resolvedBy: 'operator-checked' });
  });

  it('idempotent: a second press answers `already: true` and writes no second audit row', () => {
    post(REAPED);
    expect(post(REAPED)).toMatchObject({ status: 200, body: { resolved: true, already: true } });
    expect(rows()).toHaveLength(1);
  });

  it('a closed record lets its request id proceed (nothing exists that could land): a create with that id is no longer refused CREATE_REAPED', () => {
    const create = () => handle('POST', '/mt/vms', { name: 'build-lost', accountId: 'ac1', region: 'eastus', size: 'Standard_D2as_v5', requestId: REAPED });
    expect(create()).toMatchObject({ status: 409, body: { code: 'CREATE_REAPED' } }); // refused while the record is open
    post(REAPED);
    const proceeded = create();
    expect(proceeded.status).toBeLessThan(300); // closed: the id proceeds as a new create
    expect(proceeded.body).toMatchObject({ name: 'build-lost' });
  });

  it('guard order, as the server runs it: 403 (not an org-admin) → 400 (id / body) → 404 (unknown) → 409 (not a given-up attempt) → accepted', () => {
    setRole('operator');
    expect(post(REAPED)).toMatchObject({ status: 403 }); // before the body is looked at
    expect(post('not-a-uuid', { isAdmin: true })).toMatchObject({ status: 403 });
    setRole('admin');
    expect(rows()).toHaveLength(0);
    expect(post('not-a-uuid')).toMatchObject({ status: 400 });
    expect(post(REAPED, { isAdmin: true })).toMatchObject({ status: 400 });
    expect(post(REAPED, [1, 2, 3])).toMatchObject({ status: 400 });
    expect(post('cccccccc-cccc-4ccc-8ccc-cccccccccccc')).toMatchObject({ status: 404 });
    expect(post(LOST)).toMatchObject({ status: 409 }); // a live attempt, still in progress
    expect(rows()).toHaveLength(0);
    expect(post(REAPED)).toMatchObject({ status: 200 });
  });

  it('a `failed-safely` record (another kind of tombstone) is 409 with the reason; nothing is written', () => {
    setScenario('create-failed-safely');
    const id = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    handle('POST', '/mt/vms', { name: 'safe-one', accountId: 'ac1', region: 'eastus', size: 'Standard_D2as_v5', requestId: id });
    expect(handle('GET', `/mt/vms/attempts/${id}`, undefined).body).toMatchObject({ state: 'failed-safely' });
    expect(post(id)).toMatchObject({ status: 409, body: { message: 'this attempt is not waiting for a check (it is failed-safely)' } });
    expect(rows()).toHaveLength(0);
  });
});

describe('DELETE mt/disks/:id on the template world\'s kept disk — a referenced disk makes the template read `gone` (REQ-BOX-TEMPLATE T8 / R06 parity)', () => {
  type Held = { id: string; name: string; instanceId: string | null };
  const keptList = () => (handle('GET', '/mt/disks?state=kept', undefined).body as { disks: Held[] }).disks;
  const diskA = () => keptList().find((d) => d.name === 'old-ci-data-0');
  const del = (d: Held, over: Record<string, unknown> = {}) => handle('DELETE', `/mt/disks/${encodeURIComponent(d.id)}`, { confirmName: d.name, instanceId: d.instanceId, ...over });
  const refOf = () => (handle('GET', '/mt/box-templates', undefined).body as Array<{ id: string; reference: { state: string } | null }>).find((t) => t.id === 'tpl_old-ci')!.reference;

  beforeEach(() => { resetMockState(); setRole('admin'); });

  it('deleting the disk the template points at (same id + instance): 200 deleted, the disk leaves the list, the `available` reference reads `gone`', () => {
    setScenario('templates-two');
    expect(refOf()).toEqual({ kind: 'kept', state: 'available' });
    const d = diskA()!;
    expect(del(d)).toMatchObject({ status: 200, body: { state: 'deleted' } });
    expect(diskA()).toBeUndefined();
    expect(refOf()).toMatchObject({ kind: 'kept', state: 'gone' });
  });

  it('refusals change nothing, in the api\'s order: wrong name 400 → not the instance you looked at 409 → held 409 DISK_HELD', () => {
    setScenario('templates-two');
    const d = diskA()!;
    expect(del(d, { confirmName: 'nope' })).toMatchObject({ status: 400 });
    expect(del(d, { instanceId: 'another-instance' })).toMatchObject({ status: 409 });
    expect(refOf()).toEqual({ kind: 'kept', state: 'available' });
    setScenario('template-disk-held');
    expect(del(diskA()!)).toMatchObject({ status: 409, body: { code: 'DISK_HELD', purpose: 'attach' } });
    expect(refOf()).toEqual({ kind: 'kept', state: 'available' });
  });

  it('a DIFFERENT instance at the same address is deleted without touching the template (its reference names the OLD instance); a consumed reference stays consumed', () => {
    setScenario('template-disk-replaced');
    expect(del(diskA()!)).toMatchObject({ status: 200 });
    expect(refOf()).toEqual({ kind: 'kept', state: 'available' });
    setScenario('template-reference-consumed');
    expect(del(diskA()!)).toMatchObject({ status: 200 });
    expect(refOf()).toMatchObject({ state: 'consumed' });
  });

  it('a non-admin is refused (403) and nothing is deleted', () => {
    setScenario('templates-two');
    const d = diskA()!;
    setRole('operator');
    expect(del(d)).toMatchObject({ status: 403 });
    setRole('admin');
    expect(diskA()).toBeTruthy();
    expect(refOf()).toEqual({ kind: 'kept', state: 'available' });
  });
});


describe('operator-action countdown parity', () => {
  it.each(Object.keys(START_OPERATOR_ACTIONS))('%s matches real projection with a zero capacity count', async (lastStartError) => {
    const realToSafe = ((await import(/* @vite-ignore */ REAL_TO_SAFE)) as { toSafe: RealToSafe }).toSafe;
    const at = Date.parse('2026-11-01T00:00:00Z');
    for (const minutes of [0, 29, 30, 31]) {
      const now = at + minutes * 60_000;
      const mock = mockStartBackoff(lastStartError, 0, at, now);
      for (const priority of ['spot', 'ondemand']) {
        const real = realToSafe({ _id: 'v', azureId: '/x/v', accountId: 'a', name: 'vm', region: 'eastus', size: 'F8', priority, powerState: 'deallocated', desiredState: 'running', lastStartError, spotStartFailures: 0, lastActionAt: new Date(at) } as never, now);
        expect(mock.backoffActive).toBe(real.backoffActive);
        expect(mock.nextRetryAt).toBe((real as unknown as { nextRetryAt: string | null }).nextRetryAt);
        expect(real.lastStartError).toBe(lastStartError);
      }
    }
  });
});
