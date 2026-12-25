import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';

// UI redesign wave 5: this page is the one Existing machines page — it also reads the observed VMs (and their billed
// cost), and the AWS inventory on an explicit click.
vi.mock('../api', () => ({
  api: {
    mt: {
      governance: { report: vi.fn(), adopt: vi.fn() },
      vms: { list: vi.fn() },
      observe: Object.assign(vi.fn(), { cost: vi.fn(), release: vi.fn(), discover: vi.fn(), setScope: vi.fn(), start: vi.fn() }),
      accounts: vi.fn(),
    },
    cloudConnections: { list: vi.fn(), inventory: vi.fn() },
  },
}));
import { api } from '../api';
import { SaasGovernance } from './SaasGovernance';
import type { ObservedVmV1, UnmanagedReportV1 } from '../api';

const report = api.mt.governance.report as unknown as ReturnType<typeof vi.fn>;
const adopt = api.mt.governance.adopt as unknown as ReturnType<typeof vi.fn>;
const vmsList = api.mt.vms.list as unknown as ReturnType<typeof vi.fn>;
const observe = api.mt.observe as unknown as ReturnType<typeof vi.fn> & { cost: ReturnType<typeof vi.fn> };

const SPOT = {
  accountId: 'a1', azureId: '/subscriptions/s1/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/legacy-1',
  name: 'legacy-1', resourceGroup: 'rg', region: 'eastus', size: 'Standard_D4s_v5', priority: 'Spot', isSpot: true, powerState: 'unknown',
};
const REGULAR = { ...SPOT, azureId: SPOT.azureId.replace('legacy-1', 'ondemand-1'), name: 'ondemand-1', priority: 'Regular', isSpot: false };

const ok = (over: Partial<UnmanagedReportV1> = {}): UnmanagedReportV1 => ({
  vms: [SPOT, REGULAR],
  accounts: [{ accountId: 'a1', name: 'eng-acct', nameGeneration: 1, status: 'ok', vmCount: 2 }],
  ...over,
});

function renderIt(role: 'admin' | 'finops' | 'auditor' = 'admin') {
  return render(<MantineProvider><SaasGovernance role={role} onNavigate={vi.fn()} /></MantineProvider>);
}

// An observed VM in another resource group (not in the unmanaged report), so it is a row of its own.
const observedRow = (i: number): ObservedVmV1 => ({
  v: 1, id: `obs${i}`, accountId: 'a1', canonicalResourceId: `/subscriptions/s1/resourceGroups/obs/providers/Microsoft.Compute/virtualMachines/watched-${i}`,
  vmInstanceId: `uuid-${i}`, attachedResources: [], observeStartAt: '2026-07-01T00:00:00Z', lastVerifiedMatchAt: '2026-07-11T00:00:00Z',
  name: `watched-${i}`, size: 'Standard_B2ms', region: 'eastus', priorityAsSeen: 'on-demand', state: 'observed-active', lastSeenAt: '2026-07-11T00:00:00Z',
});

function arm(data: UnmanagedReportV1, counts: { managed?: number | null; observed?: number | null } = {}) {
  report.mockResolvedValue(data);
  if (counts.managed === null) vmsList.mockRejectedValue(new Error('403'));
  else vmsList.mockResolvedValue(new Array(counts.managed ?? 3).fill({}));
  if (counts.observed === null) observe.mockRejectedValue(new Error('403'));
  else observe.mockResolvedValue({ v: 1, canManage: true, observed: Array.from({ length: counts.observed ?? 0 }, (_, i) => observedRow(i)) });
  observe.cost.mockReturnValue(new Promise(() => {})); // the billed cost is not under test here
}

afterEach(() => vi.clearAllMocks());

describe('SaasGovernance (GAP-CONN A1 — Existing VMs)', () => {
  it('shows a loader while the report loads (a11y label)', () => {
    report.mockReturnValue(new Promise(() => {}));
    vmsList.mockReturnValue(new Promise(() => {}));
    observe.mockReturnValue(new Promise(() => {}));
    renderIt();
    expect(screen.getByLabelText('Loading existing VMs')).toBeInTheDocument();
  });

  it('renders the table with account binding and spot/regular badges', async () => {
    arm(ok());
    renderIt();
    expect(await screen.findByText('legacy-1')).toBeInTheDocument();
    expect(screen.getByText('ondemand-1')).toBeInTheDocument();
    expect(screen.getAllByText('eng-acct').length).toBeGreaterThan(0); // account column
    expect(screen.getByText('Spot')).toBeInTheDocument();
    expect(screen.getByText('On-demand')).toBeInTheDocument(); // Azure's "Regular" priority, in the product's word
  });

  it('summary strip shows managed/unmanaged/observed counts, "—" for an unreadable count (never a fake 0)', async () => {
    arm(ok(), { managed: null, observed: 4 });
    renderIt('finops');
    expect(await screen.findByText(/Fleet across your connected accounts/)).toBeInTheDocument();
    // managed unreadable → its count AND the total render "—" (unknown component ⇒ unknown total, never a fake sum)
    await waitFor(() => expect(screen.getAllByText(/—/).length).toBeGreaterThanOrEqual(1));
    expect(screen.getByText('4')).toBeInTheDocument(); // observed count
    expect(screen.getByText('2')).toBeInTheDocument(); // unmanaged count
  });

  it('a failing account renders a status banner naming it — NOT a silent omission', async () => {
    arm(ok({
      vms: [SPOT],
      accounts: [
        { accountId: 'a1', name: 'eng-acct', status: 'ok', vmCount: 1 },
        { accountId: 'a2', name: 'ops-acct', status: 'forbidden', reason: 'The account lacks permission for this operation', vmCount: 0 },
      ],
    }));
    renderIt();
    expect(await screen.findByText(/ops-acct — its VMs are NOT listed below/)).toBeInTheDocument();
    expect(screen.getByText('No permission')).toBeInTheDocument(); // the AA-safe status badge
    expect(screen.getByText(/lacks permission/)).toBeInTheDocument();
  });

  it('empty-with-failures is honest: distinguishes "no VMs" from "accounts unreadable"', async () => {
    arm(ok({ vms: [], accounts: [{ accountId: 'a1', name: 'eng-acct', status: 'token-error', reason: 'expired', vmCount: 0 }] }));
    renderIt();
    expect(await screen.findByText(/could\s*not be read/)).toBeInTheDocument();
    expect(screen.queryByText(/no unmanaged VMs found/i)).not.toBeInTheDocument();
  });

  it('empty-all-ok says the fleet is clean', async () => {
    arm(ok({ vms: [], accounts: [{ accountId: 'a1', name: 'eng-acct', status: 'ok', vmCount: 0 }] }));
    renderIt();
    expect(await screen.findByText(/All accounts read successfully — no unmanaged VMs found/)).toBeInTheDocument();
  });

  it.each([[2, 'managedBy=idlezero'], [undefined, null]] as const)('taking under management names the tag of the machine\'s own connection (generation %s)', async (nameGeneration, tag) => {
    arm(ok({ vms: [SPOT], accounts: [{ accountId: 'a1', name: 'eng-acct', nameGeneration, status: 'ok', vmCount: 1 }] }));
    renderIt('admin');
    await userEvent.click(await screen.findByRole('button', { name: 'Take legacy-1 under management' }));
    const line = (await screen.findByText(/organization tags are written/)).textContent;
    expect(line).toContain(tag ? `The ${tag} and organization tags` : 'The management and organization tags');
    expect(line).not.toContain('spot-gatekeeper');
  });

  it('admin adopt: opens the consequence modal and posts accountId + azureId (account binding)', async () => {
    arm(ok());
    adopt.mockResolvedValue(undefined);
    renderIt('admin');
    await userEvent.click(await screen.findByRole('button', { name: 'Take legacy-1 under management' }));
    expect(await screen.findByText(/managedBy=spot-gatekeeper/)).toBeInTheDocument(); // consequences listed
    await userEvent.click(screen.getByRole('button', { name: 'Take under management' }));
    await waitFor(() => expect(adopt).toHaveBeenCalledWith({ accountId: 'a1', azureId: SPOT.azureId }));
  });

  it('a non-spot VM has a DISABLED adopt with the spot-only reason (never a dead erroring button)', async () => {
    arm(ok());
    renderIt('admin');
    const btn = await screen.findByRole('button', { name: 'Observe only: ondemand-1' });
    expect(btn).toBeDisabled();
    // Pin the BEHAVIOUR (the disabled control explains itself), not the wording. This assertion used to match
    // /Spot-only/ and so pinned a phrase that stated the categorical rule owner GATE-A reversed in 2026-07;
    // correcting the tooltip then turned a green test red for saying something TRUER (F11 sweep, 2026-09-08).
    expect(btn).toHaveAttribute('title', expect.stringMatching(/cannot be adopted/i));
  });

  it('non-admin roles see "needs org-admin" instead of adopt buttons (RBAC-shaped UI)', async () => {
    arm(ok());
    renderIt('auditor');
    await screen.findByText('legacy-1');
    expect(screen.queryByRole('button', { name: /under management/ })).not.toBeInTheDocument();
    // the spot VM names the role it needs; the on-demand VM is "Observe only" for every role (wave 5, the mock's row)
    expect(screen.getAllByText('needs org-admin').length).toBe(1);
    expect(screen.getByRole('button', { name: 'Observe only: ondemand-1' })).toBeDisabled();
  });

  it('adopt failure surfaces the error inside the modal (no silent swallow)', async () => {
    arm(ok());
    adopt.mockRejectedValue(new Error('VM is already managed — adoption refused'));
    renderIt('admin');
    await userEvent.click(await screen.findByRole('button', { name: 'Take legacy-1 under management' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Take under management' }));
    expect(await screen.findByText(/adoption refused/)).toBeInTheDocument();
  });

  it('§4.9 facets: spot-only toggle and account filter narrow the rows (filter axis, no reorder)', async () => {
    arm(ok());
    renderIt('admin');
    await screen.findByText('legacy-1');
    await userEvent.click(screen.getByLabelText('Only manageable (spot)'));
    expect(screen.queryByText('ondemand-1')).not.toBeInTheDocument(); // non-spot filtered out
    expect(screen.getByText('legacy-1')).toBeInTheDocument();
    expect(screen.getByText(/1 of 2 shown/)).toBeInTheDocument(); // honest narrowed-count disclosure
  });

  it('the summary strip shows the owner-approved TOTAL when all components are readable', async () => {
    arm(ok(), { managed: 3, observed: 1 });
    renderIt('admin');
    expect(await screen.findByText(/6 total/)).toBeInTheDocument(); // 3 managed + 2 unmanaged + 1 observed
  });

  it('report load failure renders the error state', async () => {
    report.mockRejectedValue(new Error('boom'));
    vmsList.mockResolvedValue([]);
    observe.mockResolvedValue({ observed: [] });
    renderIt();
    expect(await screen.findByText('Couldn’t load existing VMs')).toBeInTheDocument();
  });
});
