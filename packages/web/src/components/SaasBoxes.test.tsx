import { START_OPERATOR_ACTIONS } from '@idlezero/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';

vi.mock('../api', () => ({
  api: {
    mt: {
      vms: { list: vi.fn(), start: vi.fn(), stop: vi.fn(), attempts: { markChecked: vi.fn() } },
      // LIFE-1 W6 cards (org-admin): nothing unfinished, no kept disks — they render nothing (tested in lifecycle/)
      boxOperations: { list: async () => [] },
      disks: { kept: async () => ({ disks: [], unavailable: [] }) },
    },
  },
}));
import { api } from '../api';
import { SaasBoxes, boxStatus, fleetCounts } from './SaasBoxes';
import type { MtVm } from '../api';

const mt = api.mt.vms as unknown as { list: ReturnType<typeof vi.fn>; start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn>; attempts: { markChecked: ReturnType<typeof vi.fn> } };

function vm(over: Partial<MtVm> = {}): MtVm {
  return { id: 'v1', azureId: '/x/v1', accountId: 'ac1', name: 'web-eu', region: 'eastus', size: 'F8', priority: 'spot', powerState: 'running', desiredState: 'running', project: null, ...over };
}
function renderBoxes(role: 'admin' | 'operator' | 'finops' | 'auditor' | 'platform' = 'admin') {
  return render(<MantineProvider><SaasBoxes role={role} /></MantineProvider>);
}

// resetAllMocks (not just clearAllMocks) so a persistent mockResolvedValue from one test never leaks into the next.
afterEach(() => vi.resetAllMocks());

describe('SaasBoxes (new SaaS screen on the mt-* client)', () => {
  it('renders boxes from api.mt.vms.list', async () => {
    mt.list.mockResolvedValueOnce([vm({ name: 'web-eu' }), vm({ id: 'v2', name: 'ml-train', powerState: 'deallocated' })]);
    renderBoxes();
    expect(await screen.findByText('web-eu')).toBeTruthy();
    expect(screen.getByText('ml-train')).toBeTruthy();
  });

  it('is COST-HONEST: an asleep box is never shown as free (disk + IP still bill)', async () => {
    mt.list.mockResolvedValueOnce([vm({ powerState: 'deallocated' })]);
    renderBoxes();
    expect(await screen.findByText(/disk \+ IP still bill — not free/i)).toBeTruthy();
  });

  it('empty workspace → friendly empty state', async () => {
    mt.list.mockResolvedValueOnce([]);
    renderBoxes();
    expect(await screen.findByText(/No boxes yet/i)).toBeTruthy();
  });

  it('load failure → error alert (no crash)', async () => {
    mt.list.mockRejectedValueOnce(new Error('reconcile_unavailable'));
    renderBoxes();
    expect(await screen.findByText(/Couldn’t load boxes/i)).toBeTruthy();
  });

  it('admin can Wake an asleep box → calls api.mt.vms.start', async () => {
    mt.list.mockResolvedValue([vm({ powerState: 'deallocated' })]);
    mt.start.mockResolvedValueOnce(vm({ powerState: 'starting' }));
    renderBoxes('admin');
    await userEvent.click(await screen.findByRole('button', { name: /wake/i }));
    await waitFor(() => expect(mt.start).toHaveBeenCalledWith('v1'));
  });

  it('auditor sees view-only (no power buttons — RBAC-shaped)', async () => {
    mt.list.mockResolvedValueOnce([vm({ powerState: 'deallocated' })]);
    renderBoxes('auditor');
    expect(await screen.findByText(/view only/i)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /wake/i })).toBeNull();
  });

  it('shows an accepted start and its previous failure without offering Wake or Retry', async () => {
    mt.list.mockResolvedValue([vm({ powerState: 'deallocated', startAcceptedAt: '2026-11-01T12:00:00Z', priorStartError: 'capacity' })]);
    renderBoxes('admin');
    expect(await screen.findByText('Start accepted')).toBeTruthy();
    expect(screen.getByText('Previous failure: capacity')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /wake|retry/i })).toBeNull();
    expect(mt.start).not.toHaveBeenCalled();
  });

  it('shows the previous failure to read-only roles too', async () => {
    mt.list.mockResolvedValue([vm({ powerState: 'deallocated', startAcceptedAt: '2026-11-01T12:00:00Z', priorStartError: 'quota' })]);
    renderBoxes('finops');
    expect(await screen.findByText('Start accepted')).toBeTruthy();
    expect(screen.getByText('Previous failure: quota')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /wake|retry/i })).toBeNull();
  });

  it('counts a pending start as transitioning, not healthy asleep or a live failure', () => {
    const pending = vm({ powerState: 'deallocated', startAcceptedAt: '2026-11-01T12:00:00Z', priorStartError: 'capacity', evictedAt: '2026-11-01T11:00:00Z' });
    expect(fleetCounts([pending])).toEqual({ running: 0, asleep: 0, attention: 0, transitioning: 1, other: 0 });
  });

  it('leaves pending when running is observed or a final start failure is returned', () => {
    const pending = vm({ powerState: 'deallocated', startAcceptedAt: '2026-11-01T12:00:00Z' });
    expect(boxStatus(pending)).toMatchObject({ label: 'Start accepted', action: 'none' });
    expect(boxStatus({ ...pending, powerState: 'running' })).toMatchObject({ label: 'Running', action: 'stop' });
    expect(boxStatus({ ...pending, startAcceptedAt: null, lastStartError: 'capacity' })).toMatchObject({ label: 'Capacity blocked', action: 'retry' });
  });

  it('does not show pending for a cancelled start, a malformed timestamp or a quarantined VM', () => {
    const pending = vm({ powerState: 'deallocated', startAcceptedAt: '2026-11-01T12:00:00Z' });
    expect(boxStatus({ ...pending, desiredState: 'stopped' })).toMatchObject({ label: 'Asleep', action: 'wake' });
    expect(boxStatus({ ...pending, startAcceptedAt: 'not-an-instant' })).toMatchObject({ label: 'Asleep', action: 'wake' });
    expect(boxStatus({ ...pending, quarantinedAt: '2026-11-01T11:00:00Z' })).toMatchObject({ label: 'Quarantined', action: 'none' });
  });

  it('keeps spot states DISTINCT: capacity-blocked shows its own state + a Retry (not a generic Wake)', async () => {
    mt.list.mockResolvedValue([vm({ powerState: 'deallocated', capacityBlocked: true })]);
    renderBoxes('admin');
    expect(await screen.findByText('Capacity blocked')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /wake/i })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: /retry/i }));
    await waitFor(() => expect(mt.start).toHaveBeenCalledWith('v1'));
  });

  it('quota-blocked offers NO power button (needs a quota increase, not a retry) — even for admin, still not free', async () => {
    mt.list.mockResolvedValueOnce([vm({ powerState: 'deallocated', quotaBlocked: true })]);
    renderBoxes('admin');
    expect(await screen.findByText('Quota blocked')).toBeTruthy();
    expect(screen.getByText(/needs quota increase/i)).toBeTruthy();
    expect(within(screen.getByRole('table')).queryByRole('button')).toBeNull(); // the row offers no button (filter chips sit above the table)
    // cost honesty appears in BOTH the state-cell note and the $/hr cell (both never "$0") — at least one present.
    expect(screen.getAllByText(/disk \+ IP still bill/i).length).toBeGreaterThan(0);
  });

  it('unknown power state never offers Wake (safe default — no inferred action)', async () => {
    mt.list.mockResolvedValueOnce([vm({ powerState: 'reconfiguring' })]);
    renderBoxes('admin');
    expect(await screen.findByText('reconfiguring')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /wake/i })).toBeNull();
  });

  // ── #1 fleet stat-cards (§4.0 #boxes) ──
  // A mixed fleet covering EVERY state: 2 running · 1 healthy asleep · 4 attention (capacity · evicted ·
  // price-too-low · sku-unavailable) · 1 transitional (waking). (No unknown here — the partition test below adds one.)
  const mixedFleet = (): MtVm[] => [
    vm({ id: 'r1', name: 'run-a', powerState: 'running', workload: 'serving', computeRatePerHr: 0.34, idleRatePerHr: 0.006 }),
    vm({ id: 'r2', name: 'run-b', powerState: 'running', workload: 'interactive', computeRatePerHr: 0.34, idleRatePerHr: 0.006 }),
    vm({ id: 's1', name: 'sleep-a', powerState: 'deallocated', workload: 'k8s', computeRatePerHr: 0.34, idleRatePerHr: 0.006 }),
    vm({ id: 'c1', name: 'cap-blocked', powerState: 'deallocated', capacityBlocked: true, workload: 'interactive', idleRatePerHr: 0.006 }),
    vm({ id: 'e1', name: 'evicted', powerState: 'deallocated', evictedAt: new Date().toISOString(), workload: 'interactive', idleRatePerHr: 0.006 }),
    vm({ id: 'p1', name: 'price-low', powerState: 'deallocated', lastStartError: 'spot_price_too_low', maxPrice: 0.2, workload: 'interactive', idleRatePerHr: 0.006 }),
    vm({ id: 'k1', name: 'sku-gone', powerState: 'deallocated', lastStartError: 'sku_region_unavailable', workload: 'interactive', idleRatePerHr: 0.006 }),
    vm({ id: 'w1', name: 'waking', powerState: 'starting', workload: 'interactive' }),
  ];

  it('#1: renders 3 fleet stat-cards with the correct counts from a mixed fleet', async () => {
    mt.list.mockResolvedValueOnce(mixedFleet());
    renderBoxes('admin');
    // accessible names read "N <label>" — assert each stat region by its name.
    expect(await screen.findByLabelText('2 running')).toBeTruthy();
    expect(screen.getByLabelText('1 asleep')).toBeTruthy(); // only the HEALTHY-down box (sleep-a), not the blocked/evicted
    expect(screen.getByLabelText('4 needs attention')).toBeTruthy(); // capacity + evicted + price + sku (DISTINCT spot concerns)
  });

  it('#1: the asleep stat-card is cost-honest (still bill disk + IP), never $0/free', async () => {
    mt.list.mockResolvedValueOnce(mixedFleet());
    renderBoxes('admin');
    await screen.findByLabelText('1 asleep');
    expect(screen.getByText(/still bill disk \+ IP — not free/i)).toBeTruthy();
    // a ZERO hourly rate ("$0/hr", "$0.00/hr") must never appear, and "free" only ever as "not free" (negated).
    expect(screen.queryByText(/\$0(?:\.0+)?\/hr/)).toBeNull();
    expect(screen.queryByText(/(?<!not )\bfree\b/i)).toBeNull();
  });

  it('#1: spot classes stay DISTINCT in the counts — capacity / evicted / price / sku are attention, NOT asleep', async () => {
    mt.list.mockResolvedValueOnce(mixedFleet());
    renderBoxes('admin');
    await screen.findByLabelText('1 asleep'); // the blocked/evicted/price/sku boxes did NOT inflate "asleep"
    expect(screen.getByLabelText('4 needs attention')).toBeTruthy();
    // and each keeps its DISTINCT state label in the table (DOMAIN §4 — never collapsed to one "down")
    expect(screen.getByText('Capacity blocked')).toBeTruthy();
    expect(screen.getByText('Evicted')).toBeTruthy();
    expect(screen.getByText('Price too low')).toBeTruthy();
    expect(screen.getByText('SKU unavailable')).toBeTruthy();
  });

  // ── #1 BLOCKER: a price/sku-blocked box is NOT offered a Wake (Wake can't fix it) — an operator note instead ──
  it('#1: a price-too-low box offers an operator note (raise max-price), NEVER a Wake/Retry', async () => {
    mt.list.mockResolvedValueOnce([vm({ powerState: 'deallocated', lastStartError: 'spot_price_too_low', maxPrice: 0.2 })]);
    renderBoxes('admin');
    expect(await screen.findByText('Price too low')).toBeTruthy();
    expect(screen.getByText(/raise max-price/i)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /wake/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /retry/i })).toBeNull();
    // cost honesty still holds (disk + IP)
    expect(screen.getAllByText(/disk \+ IP still bill/i).length).toBeGreaterThan(0);
  });

  it('#1: an sku-unavailable box offers an operator note (change SKU/region), NEVER a Wake/Retry', async () => {
    mt.list.mockResolvedValueOnce([vm({ powerState: 'deallocated', lastStartError: 'sku_region_unavailable' })]);
    renderBoxes('admin');
    expect(await screen.findByText('SKU unavailable')).toBeTruthy();
    expect(screen.getByText(/change SKU \/ region/i)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /wake|retry/i })).toBeNull();
  });

  // ── #2 partition: the stat-cards + remainder EXACTLY account for the whole fleet (pure fleetCounts) ──
  it('#2: fleetCounts partitions every box — counts sum to vms.length for a fleet with every state', () => {
    const fleet = [
      vm({ id: 'a', powerState: 'running' }),
      vm({ id: 'b', powerState: 'stopped' }),
      vm({ id: 'c', powerState: 'deallocated', capacityBlocked: true }),
      vm({ id: 'd', powerState: 'deallocated', quotaBlocked: true }),
      vm({ id: 'e', powerState: 'deallocated', evictedAt: new Date().toISOString() }),
      vm({ id: 'f', powerState: 'deallocated', lastStartError: 'spot_price_too_low' }),
      vm({ id: 'g', powerState: 'deallocated', lastStartError: 'sku_region_unavailable' }),
      vm({ id: 'h', powerState: 'starting' }),
      vm({ id: 'i', powerState: 'reconfiguring' }), // unknown — must NOT be counted as asleep
    ];
    const f = fleetCounts(fleet);
    expect(f.running).toBe(1);
    expect(f.asleep).toBe(1); // ONLY the genuinely-stopped healthy box (b)
    expect(f.attention).toBe(5); // capacity + quota + evicted + price + sku
    expect(f.transitioning).toBe(1); // starting
    expect(f.other).toBe(1); // the unknown 'reconfiguring' — counted honestly, NOT as asleep
    // EXACT partition: every box lands in exactly one bucket
    expect(f.running + f.asleep + f.attention + f.transitioning + f.other).toBe(fleet.length);
  });

  it('#2: an unknown powerState is NOT miscounted as asleep (billing:unknown)', () => {
    expect(boxStatus(vm({ powerState: 'reconfiguring' })).billing).toBe('unknown');
    const f = fleetCounts([vm({ powerState: 'reconfiguring' })]);
    expect(f.asleep).toBe(0);
    expect(f.other).toBe(1);
  });

  it('capacity on an ON-DEMAND box says "no capacity for this size", never "no spot capacity" (2026-09-19)', () => {
    expect(boxStatus(vm({ priority: 'on-demand', powerState: 'deallocated', lastStartError: 'capacity' })).note).toBe('no capacity for this size — retrying');
    expect(boxStatus(vm({ priority: 'spot', powerState: 'deallocated', lastStartError: 'capacity' })).note).toBe('no spot capacity — retrying');
  });

  it('#2: a transitioning box shows the "+ N transitioning" sub-note on the running card', async () => {
    mt.list.mockResolvedValueOnce(mixedFleet()); // contains 1 starting box
    renderBoxes('admin');
    await screen.findByLabelText('2 running');
    expect(screen.getByText(/\+ 1 transitioning/i)).toBeTruthy();
  });

  // ── #2 Type (workload) column ──
  it('#2: the Type column shows each box’s workload (dev box / serving / k8s)', async () => {
    mt.list.mockResolvedValueOnce(mixedFleet());
    renderBoxes('admin');
    await screen.findByText('run-a');
    expect(screen.getByText('serving')).toBeTruthy(); // run-a
    expect(screen.getByText('k8s')).toBeTruthy(); // sleep-a
    expect(screen.getAllByText('dev box').length).toBeGreaterThan(0); // the interactive boxes
  });

  it('#2: a box with no workload renders a placeholder, not a crash', async () => {
    mt.list.mockResolvedValueOnce([vm({ workload: undefined })]);
    renderBoxes('admin');
    expect(await screen.findByText('web-eu')).toBeTruthy(); // page still renders
  });

  // ── #3 $/hr column (cost-honest) ──
  it('#3: $/hr shows compute for running, disk+IP (never $0) for asleep, and "—" for unknown', async () => {
    mt.list.mockResolvedValueOnce([
      vm({ id: 'r', name: 'runner', powerState: 'running', computeRatePerHr: 0.34, idleRatePerHr: 0.006 }),
      vm({ id: 's', name: 'sleeper', powerState: 'deallocated', computeRatePerHr: 0.34, idleRatePerHr: 0.006 }),
      vm({ id: 'u', name: 'unknown-rate', powerState: 'running', computeRatePerHr: null, idleRatePerHr: 0.006 }),
    ]);
    renderBoxes('admin');
    await screen.findByText('runner');
    expect(screen.getByText(/\$0\.34\/hr compute/i)).toBeTruthy(); // running → compute rate
    expect(screen.getByText(/\$0\.006\/hr disk\+IP/i)).toBeTruthy(); // asleep → disk+IP, NOT $0
    // an unknown compute rate shows "—", never $0
    expect(screen.queryByText(/\$0(?:\.0+)?\/hr/)).toBeNull();
  });

  it('#3: an asleep box with an unknown idle rate still discloses billing (never $0)', async () => {
    mt.list.mockResolvedValueOnce([vm({ powerState: 'deallocated', idleRatePerHr: null })]);
    renderBoxes('admin');
    // both the state note and the rate cell disclose billing; neither says a $0 rate or claims "free"
    expect((await screen.findAllByText(/disk \+ IP still bill/i)).length).toBeGreaterThan(0);
    expect(screen.queryByText(/\$0(?:\.0+)?\/hr/)).toBeNull();
    expect(screen.queryByText(/(?<!not )\bfree\b/i)).toBeNull();
  });

  // ── #3: a NUMERIC ZERO rate must NEVER render "$0.xxx/hr" (the guard is finite-AND-positive, not just non-null) ──
  it('#3: a 0 compute rate (running) renders "—", never "$0.000/hr"', async () => {
    mt.list.mockResolvedValueOnce([vm({ id: 'z', name: 'zero-compute', powerState: 'running', workload: 'interactive', computeRatePerHr: 0, idleRatePerHr: 0.006 })]);
    renderBoxes('admin');
    await screen.findByText('zero-compute');
    expect(screen.queryByText(/\$0(?:\.0+)?\/hr/)).toBeNull(); // NOT "$0.000/hr"
    // the Now cell (4th column) shows the unknown placeholder above its "compute running" note
    expect(within(screen.getByRole('row', { name: /zero-compute/ })).getAllByRole('cell')[3].textContent).toBe('—compute running');
  });

  it('#3: a 0 idle rate (asleep) renders the cost-honest text, never "$0.000/hr disk+IP"', async () => {
    mt.list.mockResolvedValueOnce([vm({ id: 'z', name: 'zero-idle', powerState: 'deallocated', idleRatePerHr: 0 })]);
    renderBoxes('admin');
    await screen.findByText('zero-idle');
    expect(screen.queryByText(/\$0(?:\.0+)?\/hr/)).toBeNull(); // NOT "$0.000/hr disk+IP"
    expect(screen.getAllByText(/disk \+ IP still bill/i).length).toBeGreaterThan(0); // cost-honest text instead
  });

  // ── #4: against the REAL API the workload/rate fields are absent (mock-ahead) — the columns DEGRADE to "—", no crash ──
  it('#4: when workload + rate fields are ABSENT (real-API shape), the Type/$ columns degrade to "—" (no crash)', async () => {
    // a bare MtVm with NONE of the mock-projected fields (workload/computeRatePerHr/idleRatePerHr undefined)
    mt.list.mockResolvedValueOnce([vm({ id: 'real', name: 'real-box', powerState: 'running' })]);
    renderBoxes('admin');
    expect(await screen.findByText('real-box')).toBeTruthy(); // page renders
    // Type column → "—" (no workload); $/hr running with no compute rate → "—"; neither crashes, neither shows $0
    expect(screen.getAllByText('—').length).toBeGreaterThan(0);
    expect(screen.queryByText(/\$0(?:\.0+)?\/hr/)).toBeNull();
  });

  it('#4: an ABSENT-rate asleep box (real-API shape) still discloses billing, never $0/free', async () => {
    mt.list.mockResolvedValueOnce([vm({ id: 'real', name: 'real-sleep', powerState: 'deallocated' })]); // no idleRatePerHr field
    renderBoxes('admin');
    await screen.findByText('real-sleep');
    expect(screen.getAllByText(/disk \+ IP still bill/i).length).toBeGreaterThan(0);
    expect(screen.queryByText(/\$0(?:\.0+)?\/hr/)).toBeNull();
  });

  // ── §4.5 a11y ──
  it('a11y: the table has column headers with scope, and the stat-cards have accessible text', async () => {
    mt.list.mockResolvedValueOnce(mixedFleet());
    renderBoxes('admin');
    await screen.findByText('run-a');
    // the merged list's columns (Mock 2) are real <th scope="col"> headers; the workload type sits in the Machine cell
    for (const name of ['Machine', 'Cloud', 'State', 'Now']) {
      expect(screen.getByRole('columnheader', { name }).getAttribute('scope')).toBe('col');
    }
    // the stat-cards expose their count+label as one accessible phrase
    expect(screen.getByLabelText('2 running')).toBeTruthy();
  });
});

describe('boxStatus — a QUARANTINED box (left management)', () => {
  const q = (over: Partial<MtVm> = {}) => vm({ powerState: 'deallocated', quarantinedAt: '2026-10-20T10:00:00Z', quarantineReason: 'tag-drift', idleRatePerHr: 0.006, ...over });

  it('needs attention, offers no power action, and its billing is UNKNOWN — its power state is no longer observed', () => {
    const s = boxStatus(q());
    expect(s).toMatchObject({ label: 'Quarantined', action: 'none', attention: true, billing: 'unknown' });
    // even a box last seen RUNNING is not shown as running: the mirror stopped watching it
    expect(boxStatus(q({ powerState: 'running' })).billing).toBe('unknown');
  });

  it('says WHY in plain words and never echoes the worker\'s reason code', () => {
    expect(boxStatus(q()).note).toBe('its workspace tag changed outside the app');
    expect(boxStatus(q({ quarantineReason: 'not-found' })).note).toBe('not found — deleted, untagged or no longer readable');
    // legacy codes written before 2026-10-21 still sit on stored rows
    expect(boxStatus(q({ quarantineReason: 'vm-deleted' })).note).toBe('not found — deleted, untagged or no longer readable');
    expect(boxStatus(q({ quarantineReason: 'spotOrg-removed' })).note).toBe('its workspace tag changed outside the app');
    expect(boxStatus(q({ quarantineReason: 'something-else' })).note).toBe('reason unknown'); // an unknown code is never echoed
    expect(boxStatus(q({ quarantineReason: 'unknown' })).note).toBe('reason unknown');
    expect(boxStatus(q({ quarantineReason: null })).note).toBe('reason unknown');
  });

  it('every role reads WHY it left management in the list — a viewer (auditor) included (codex R5-3)', async () => {
    mt.list.mockResolvedValueOnce([q()]);
    renderBoxes('auditor');
    expect(await screen.findByText('Quarantined')).toBeTruthy();
    expect(screen.getByText('its workspace tag changed outside the app')).toBeTruthy();
  });

  it('the list shows no hourly rate for it (never a "disk+IP" figure that assumes compute is off)', async () => {
    mt.list.mockResolvedValueOnce([q()]);
    renderBoxes();
    expect(await screen.findByText('Quarantined')).toBeTruthy();
    expect(screen.queryByText(/disk\+IP/)).toBeNull();
    expect(fleetCounts([q()])).toMatchObject({ attention: 1, asleep: 0 });
  });
});

describe('a given-up create attempt on the Boxes page — "Mark as checked in Azure…" is org-admin only (T8)', () => {
  const REQ = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const reaped = (): MtVm => vm({
    id: `reaped:${REQ}`, azureId: `pending:reaped:${REQ}`, name: 'build-lost', powerState: 'creating', createRequestId: REQ, createState: 'compensation-unresolved',
    createLeftovers: [{ kind: 'data-disk', id: '/d/1', name: 'build-lost-data-0', status: 'unknown' }],
  } as Partial<MtVm>);
  const unresolvedRow = (): MtVm => vm({ id: 'v-real', name: 'build-retry', powerState: 'creating', createRequestId: '8a1c6f0e-2b35-4d9e-9a41-0c7e1b2d3f40', createState: 'compensation-unresolved', createLeftovers: [] } as Partial<MtVm>);

  it('admin: the button is on the given-up line ONLY (not on a live unresolved create); marking it calls the route, re-reads the list and says so', async () => {
    mt.list.mockResolvedValueOnce([vm(), reaped(), unresolvedRow()]).mockResolvedValue([vm(), unresolvedRow()]);
    mt.attempts.markChecked.mockResolvedValue({ resolved: true, already: false });
    renderBoxes('admin');
    expect(await screen.findByText('Create of build-lost left parts in Azure')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /as checked in Azure/ })).toHaveLength(1);
    await userEvent.click(screen.getByRole('button', { name: 'Mark the create of build-lost as checked in Azure' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Mark as checked' }));
    await waitFor(() => expect(mt.attempts.markChecked).toHaveBeenCalledWith(REQ));
    await waitFor(() => expect(screen.queryByText('Create of build-lost left parts in Azure')).toBeNull());
    expect(await screen.findByText(/You marked the attempt of build-lost as checked in Azure/)).toBeInTheDocument();
    expect(screen.getByText('Create of build-retry left parts in Azure')).toBeInTheDocument(); // the live one stays
    expect(mt.list.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('operator: the line is listed, but there is NO button and the route is never called', async () => {
    mt.list.mockResolvedValue([vm(), reaped()]);
    renderBoxes('operator');
    expect(await screen.findByText('Create of build-lost left parts in Azure')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /as checked in Azure/ })).toBeNull();
    expect(mt.attempts.markChecked).not.toHaveBeenCalled();
  });
});


describe('operator-action failure parity', () => {
  it.each(Object.entries(START_OPERATOR_ACTIONS))('%s is visible without a misleading Wake or Retry', (lastStartError, note) => {
    for (const priority of ['spot', 'ondemand']) {
      expect(boxStatus(vm({ priority, powerState: 'deallocated', lastStartError }))).toMatchObject({ label: 'Start blocked', action: 'none', attention: true, note });
      expect(boxStatus(vm({ priority, powerState: 'running', lastStartError }))).toMatchObject({ label: 'Running', action: 'stop' });
    }
  });
});
