import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import type { ReactElement } from 'react';

// Plan-limit / upgrade UX (§9.2): an at-cap org sees the upgrade path when the create screen OPENS
// (pre-check), and a server 402 PLAN_LIMIT on submit renders the upgrade panel — never a dead error.
vi.mock('../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api')>()), // keep the REAL ApiError so instanceof matches
  api: {
    myIp: vi.fn(async () => ({ ip: null, private: true })),
    billing: { me: vi.fn() },
    mt: {
      accounts: vi.fn(),
      // D13 group C — the spot-capacity hint is advisory; rejecting keeps these tests about the plan limit.
      vms: { create: vi.fn(), provisionConfig: vi.fn(async () => ({ liveCreateEnabled: false })), placement: vi.fn(() => Promise.reject(new Error('not under test here'))) },
      cost: Object.assign(vi.fn(), { estimate: vi.fn(async () => ({ runningMonthly: null, idleMonthly: null, currency: 'USD', status: 'ok', asOf: '' })) }),
    },
    sshKeys: { list: vi.fn(async () => { throw new Error('unavailable'); }), save: vi.fn(), remove: vi.fn() },
  },
}));
import { ApiError, api } from '../api';
import { SaasCreate } from './SaasCreate';
import { openFullForm } from './create/test-helpers';

const mt = api.mt as unknown as { accounts: ReturnType<typeof vi.fn>; vms: { create: ReturnType<typeof vi.fn>; provisionConfig: ReturnType<typeof vi.fn> } };
const billing = api.billing as unknown as { me: ReturnType<typeof vi.fn> };
const oneAccount = [{ id: 'a1', cloud: 'azure', name: 'acme-prod', identity: 'sp: gatekeeper', scopeRg: 'granted-rg', health: 'healthy', healthDetail: '', tier: 'power' }];
const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl me@laptop';
const me = (over: Partial<{ planTier: string; maxServers: number | null; servers: number; canGrow: boolean }> = {}) => ({
  planTier: over.planTier ?? 'standard',
  status: 'active',
  entitlement: { maxServers: over.maxServers === undefined ? 5 : over.maxServers, maxUsers: 10 },
  canGrow: over.canGrow ?? true,
  reason: 'active',
  usage: { users: 1, servers: over.servers ?? 1 },
});
// UI-P1-003 W6: a fresh create opens on the guided wizard — these tests drive the full form, one click away
const render1 = (ui: ReactElement) => { const r = render(<MantineProvider>{ui}</MantineProvider>); openFullForm(); return r; };
vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network disabled in tests'); }));
afterEach(() => vi.clearAllMocks());

afterEach(() => sessionStorage.clear()); // create-draft persistence must not leak between tests

describe('SaasCreate — plan-limit pre-check on open (§9.2 upgrade affordance)', () => {
  it('at cap: shows the limit banner with usage + plan label, DISABLES Create, and the upgrade button navigates', async () => {
    mt.accounts.mockResolvedValue(oneAccount);
    billing.me.mockResolvedValue(me({ servers: 5 })); // 5 of 5 on Standard
    const onUpgrade = vi.fn();
    render1(<SaasCreate role="admin" onUpgrade={onUpgrade} />);
    expect(await screen.findByText('Box limit reached')).toBeInTheDocument();
    expect(screen.getByText(/5 of 5 boxes used on the Standard plan/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^create box$/i })).toBeDisabled();
    expect(screen.getByText(/Paused by your plan limit/)).toBeInTheDocument(); // the reason is visible AT the button too
    // the suggested tier is the smallest that fits one more box (6 → Professional)
    await userEvent.click(screen.getByRole('button', { name: 'Upgrade to Professional' }));
    expect(onUpgrade).toHaveBeenCalled();
  });

  it('under cap: no banner', async () => {
    mt.accounts.mockResolvedValue(oneAccount);
    billing.me.mockResolvedValue(me({ servers: 4 }));
    render1(<SaasCreate role="admin" onUpgrade={vi.fn()} />);
    await screen.findByText('Machine'); // screen settled
    await waitFor(() => expect(billing.me).toHaveBeenCalled());
    expect(screen.queryByText('Box limit reached')).not.toBeInTheDocument();
  });

  it('unlimited (enterprise wire-null ceiling): no banner even with many boxes', async () => {
    mt.accounts.mockResolvedValue(oneAccount);
    billing.me.mockResolvedValue(me({ planTier: 'enterprise', maxServers: null, servers: 250 }));
    render1(<SaasCreate role="admin" onUpgrade={vi.fn()} />);
    await screen.findByText('Machine');
    await waitFor(() => expect(billing.me).toHaveBeenCalled());
    expect(screen.queryByText('Box limit reached')).not.toBeInTheDocument();
  });

  it('past due: a red banner explains, and "Open billing" navigates', async () => {
    mt.accounts.mockResolvedValue(oneAccount);
    billing.me.mockResolvedValue(me({ servers: 1, canGrow: false }));
    const onUpgrade = vi.fn();
    render1(<SaasCreate role="admin" onUpgrade={onUpgrade} />);
    expect(await screen.findByText('Subscription past due')).toBeInTheDocument();
    expect(screen.getByText(/past due — creating new boxes is paused/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Open billing' }));
    expect(onUpgrade).toHaveBeenCalled();
  });

  it('pre-check unavailable: FAIL-OPEN — no banner, the form stays usable (the server still enforces)', async () => {
    mt.accounts.mockResolvedValue(oneAccount);
    billing.me.mockRejectedValue(new Error('billing read failed'));
    render1(<SaasCreate role="admin" onUpgrade={vi.fn()} />);
    await screen.findByText('Machine');
    expect(screen.queryByText('Box limit reached')).not.toBeInTheDocument();
    expect(screen.queryByText(/Paused by your plan limit/)).not.toBeInTheDocument();
  });

  it('Re-check clears the banner when capacity has freed since the block (codex R1-F3 recovery)', async () => {
    mt.accounts.mockResolvedValue(oneAccount);
    billing.me.mockResolvedValueOnce(me({ servers: 5 })).mockResolvedValueOnce(me({ servers: 4 })); // a box was deleted meanwhile
    render1(<SaasCreate role="admin" onUpgrade={vi.fn()} />);
    expect(await screen.findByText('Box limit reached')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Re-check limit' }));
    await waitFor(() => expect(screen.queryByText('Box limit reached')).not.toBeInTheDocument());
    expect(screen.queryByText(/Paused by your plan limit/)).not.toBeInTheDocument();
  });
});

describe('SaasCreate — 402 PLAN_LIMIT on submit (covers a stale/failed pre-check)', () => {
  it('renders the upgrade panel with the SERVER message + suggested tier, not a dead "Create failed"', async () => {
    const u = userEvent.setup();
    mt.accounts.mockResolvedValue(oneAccount);
    billing.me.mockResolvedValue(me({ servers: 4 })); // pre-check says one slot left — a race lost to another admin
    mt.vms.create.mockRejectedValue(new ApiError(402, 'servers limit reached (5); upgrade to add more', 'PLAN_LIMIT', undefined, { resource: 'servers', limit: 5, current: 5, upgradeTo: 'professional' }));
    const onUpgrade = vi.fn();
    render1(<SaasCreate role="admin" onUpgrade={onUpgrade} />);
    await screen.findByText('Machine');
    await u.click(await screen.findByLabelText(/ssh public key/i));
    await u.paste(KEY);
    await u.type(screen.getByLabelText(/box name/i), 'overbox');
    await u.type(screen.getByLabelText(/ssh allowed from/i), '203.0.113.7/32');
    await u.click(screen.getByRole('button', { name: /^create box$/i }));
    // the panel carries the server's own message + an upgrade action; the generic error alert does NOT render
    expect(await screen.findByText('Box limit reached')).toBeInTheDocument();
    expect(screen.getByText(/servers limit reached \(5\); upgrade to add more/)).toBeInTheDocument();
    expect(screen.queryByText('Create failed')).not.toBeInTheDocument();
    await u.click(screen.getByRole('button', { name: 'Upgrade to Professional' }));
    expect(onUpgrade).toHaveBeenCalled();
    // and the Create button is now disabled (the screen knows it is at cap)
    expect(screen.getByRole('button', { name: /^create box$/i })).toBeDisabled();
    // the 402 does NOT poison the screen forever: an explicit Re-check against fresh capacity
    // (another admin deleted a box) clears the block and re-enables the still-filled form
    await u.click(screen.getByRole('button', { name: 'Re-check limit' }));
    await waitFor(() => expect(screen.queryByText('Box limit reached')).not.toBeInTheDocument());
    expect(screen.getByRole('button', { name: /^create box$/i })).toBeEnabled();
  });
});

// DEV provision-mode toggle (double-gate): the client can pick "live" ONLY when the server gate is on.
describe('SaasCreate — DEV provision-mode toggle', () => {
  const liveRadio = () => screen.getAllByRole('radio').find((r) => (r as HTMLInputElement).value === 'live') as HTMLInputElement | undefined;

  it('gate OFF: "Live" is DISABLED and the IDLEZERO_ALLOW_LIVE_CREATE hint shows; mode stays mock', async () => {
    mt.accounts.mockResolvedValue(oneAccount);
    billing.me.mockResolvedValue(me({ servers: 1 }));
    mt.vms.provisionConfig.mockResolvedValue({ liveCreateEnabled: false });
    render1(<SaasCreate role="admin" onUpgrade={vi.fn()} />);
    expect(await screen.findByText(/IDLEZERO_ALLOW_LIVE_CREATE/)).toBeInTheDocument();
    // BOX-GATE-01: the hint names BOTH switches — with only the first on, the server still refuses a live create.
    expect(screen.getByText(/ALLOW_LIVE_VM_CREATE=true/)).toBeInTheDocument();
    await waitFor(() => expect(liveRadio()).toBeDisabled());
    expect(screen.queryByText(/REAL Azure spot VM/i)).not.toBeInTheDocument(); // mock → no money warning
  });

  it('gate ON: "Live" is selectable and picking it surfaces the real-money warning', async () => {
    mt.accounts.mockResolvedValue(oneAccount);
    billing.me.mockResolvedValue(me({ servers: 1 }));
    mt.vms.provisionConfig.mockResolvedValue({ liveCreateEnabled: true });
    render1(<SaasCreate role="admin" onUpgrade={vi.fn()} />);
    const live = await waitFor(() => { const r = liveRadio(); expect(r).toBeDefined(); expect(r).not.toBeDisabled(); return r!; });
    await userEvent.click(live);
    expect(await screen.findByText(/REAL Azure spot VM/i)).toBeInTheDocument(); // creating LIVE spends real money
  });
});
