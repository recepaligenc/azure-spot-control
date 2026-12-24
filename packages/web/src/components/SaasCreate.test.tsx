import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import type { ReactElement } from 'react';

// Controllable api mock — the pre-create estimate is the unit under test, so `cost.estimate` is a per-test spy.
vi.mock('../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api')>()), // keep real exports (ApiError etc.) — only `api` is stubbed
  api: {
    myIp: vi.fn(async () => ({ ip: null, private: true })),
    billing: { me: vi.fn(async () => ({ planTier: 'standard', status: 'active', entitlement: { maxServers: 5, maxUsers: 10 }, canGrow: true, reason: 'active', usage: { users: 1, servers: 1 } })) },
    mt: {
      accounts: vi.fn(),
      // The create form now also asks for SPOT CAPACITY advice for the chosen size+region (decision D13, group C).
      // Rejecting by default keeps these tests about the form: the hint degrades to "—" and blocks nothing, which
      // is the behaviour the hint's own tests pin.
      vms: { create: vi.fn(), placement: vi.fn(() => Promise.reject(new Error('not under test here'))) },
      cost: Object.assign(vi.fn(), { estimate: vi.fn() }),
    },
    // default REJECT → the picker fails soft and hides (the pre-existing behavior of these tests);
    // the saved-key-summary test overrides `list` with a real payload.
    sshKeys: { list: vi.fn(async () => { throw new Error('unavailable'); }), save: vi.fn(), remove: vi.fn() },
  },
}));
import { api } from '../api';
import { SaasCreate } from './SaasCreate';
import { openFullForm } from './create/test-helpers';

const mt = api.mt as unknown as {
  accounts: ReturnType<typeof vi.fn>;
  vms: { create: ReturnType<typeof vi.fn> };
  cost: { estimate: ReturnType<typeof vi.fn> };
};
const sshKeysMock = api.sshKeys as unknown as { list: ReturnType<typeof vi.fn> };
const oneAccount = [{ id: 'a1', cloud: 'azure', name: 'acme-prod', identity: 'sp: gatekeeper', scopeRg: 'granted-rg', health: 'healthy', healthDetail: '', tier: 'power' }];
// UI-P1-003 W6: a fresh create opens on the guided wizard — these tests drive the full form, one click away
const render1 = (ui: ReactElement) => { const r = render(<MantineProvider>{ui}</MantineProvider>); openFullForm(); return r; };
// The wizard's last-resort egress lookup calls ipify from the browser — tests never hit the network (§3.4).
vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network disabled in tests'); }));
afterEach(() => vi.clearAllMocks());

afterEach(() => sessionStorage.clear()); // create-draft persistence must not leak between tests

describe('SaasCreate — pre-create monthly cost estimate', () => {
  it("shows a whole running + idle monthly figure when everything priced ('ok')", async () => {
    mt.accounts.mockResolvedValue(oneAccount);
    mt.cost.estimate.mockResolvedValue({ runningMonthly: 42.5, idleMonthly: 13.29, currency: 'USD', status: 'ok', asOf: '' });
    render1(<SaasCreate role="admin" />);
    // the section is present and labelled for a11y
    expect(await screen.findByLabelText('Estimated monthly cost')).toBeTruthy();
    // both figures render (debounced fetch resolves) — running strictly above the idle floor
    expect(await screen.findByText(/Running/)).toBeTruthy();
    expect(await screen.findByText(/\$42\.50\/mo/)).toBeTruthy();
    expect(await screen.findByText(/\$13\.29\/mo/)).toBeTruthy();
    expect(screen.getByText(/Idle base/)).toBeTruthy();
    // the estimate was asked for the default config (spot D2as_v5, 64GiB OS, no data disk, public IP)
    expect(mt.cost.estimate).toHaveBeenCalledWith(expect.objectContaining({ size: 'Standard_D2as_v5', region: 'eastus', osDiskGb: 64, dataDiskGb: 0, publicIp: true }));
  });

  it("shows the idle floor but '—' (never $0) for running when the compute rate is unknown ('partial')", async () => {
    mt.accounts.mockResolvedValue(oneAccount);
    mt.cost.estimate.mockResolvedValue({ runningMonthly: null, idleMonthly: 13.29, currency: 'USD', status: 'partial', asOf: '' });
    render1(<SaasCreate role="admin" />);
    expect(await screen.findByText(/\$13\.29\/mo/)).toBeTruthy(); // idle floor still shown honestly
    expect(screen.getByText(/~—\/mo/)).toBeTruthy(); // running is "—", NOT a fabricated $0
    expect(screen.getByText(/means unknown, never \$0/)).toBeTruthy();
  });

  it('discloses "unavailable" (never $0) when the estimate call fails', async () => {
    mt.accounts.mockResolvedValue(oneAccount);
    mt.cost.estimate.mockRejectedValue(new Error('network'));
    render1(<SaasCreate role="admin" />);
    expect(await screen.findByText(/Estimate unavailable right now/)).toBeTruthy();
    expect(screen.getByText(/Unknown, never \$0/)).toBeTruthy();
  });

  it('recomputes the estimate when a cost-moving knob changes (public IP → private drops the 24/7 IP)', async () => {
    mt.accounts.mockResolvedValue(oneAccount);
    mt.cost.estimate.mockResolvedValue({ runningMonthly: 42.5, idleMonthly: 13.29, currency: 'USD', status: 'ok', asOf: '' });
    render1(<SaasCreate role="admin" />);
    await screen.findByText(/\$42\.50\/mo/); // initial estimate landed (publicIp: true)
    await userEvent.click(screen.getByRole('radio', { name: 'Private' })); // no public IP → the bill moves
    // a later call carries publicIp:false (debounced) — the estimate re-ran for the cheaper config
    await vi.waitFor(() => expect(mt.cost.estimate).toHaveBeenCalledWith(expect.objectContaining({ publicIp: false })));
  });

  it('rejects a 1..31-GiB data disk with a §4.8 grammar error (0 or ≥32) — no quoting an uncreatable config', async () => {
    mt.accounts.mockResolvedValue(oneAccount);
    mt.cost.estimate.mockResolvedValue({ runningMonthly: 42.5, idleMonthly: 13.29, currency: 'USD', status: 'ok', asOf: '' });
    render1(<SaasCreate role="admin" />);
    await screen.findByText(/\$42\.50\/mo/); // a valid initial estimate is on screen (dataDiskGb 0)
    mt.cost.estimate.mockClear(); // count only calls AFTER the invalid entry
    await userEvent.click(screen.getByRole('radio', { name: 'New empty disk' })); // LIFE-1 W6: None · New · Kept
    const dd = await screen.findByLabelText('Data disk (GiB)');
    await userEvent.clear(dd);
    await userEvent.type(dd, '16'); // not a real managed-disk size
    expect(await screen.findByText(/32.4095 GiB \(choose None for no data disk\)/)).toBeTruthy();
    // an uncreatable config is NEVER quoted (codex round-3): no estimate request fires, no $ figure renders, and the
    // block points at the fix instead of showing a stale/invalid number or a perpetual "Estimating…"
    expect(await screen.findByText(/Enter a valid data disk size/)).toBeTruthy();
    await waitFor(() => expect(screen.queryByText(/\$42\.50\/mo/)).toBeNull());
    expect(mt.cost.estimate).not.toHaveBeenCalledWith(expect.objectContaining({ dataDiskGb: 16 }));
  });

  it('never shows a STALE figure next to a changed config — Public→Private hides the old IP-inclusive number until the new estimate lands', async () => {
    mt.accounts.mockResolvedValue(oneAccount);
    // first call (public IP) resolves; the second (private) PENDS, so we can observe the intermediate state
    mt.cost.estimate
      .mockResolvedValueOnce({ runningMonthly: 42.5, idleMonthly: 13.29, currency: 'USD', status: 'ok', asOf: '' })
      .mockImplementationOnce(() => new Promise(() => { /* never resolves within this test */ }));
    render1(<SaasCreate role="admin" />);
    await screen.findByText(/\$42\.50\/mo/); // the public-IP estimate is on screen
    await userEvent.click(screen.getByRole('radio', { name: 'Private' })); // config changed — the old number no longer applies
    // the stale $42.50 must disappear immediately (its config no longer matches), replaced by "Estimating…" — never
    // shown beside the now-"disk only" caption
    await waitFor(() => expect(screen.queryByText(/\$42\.50\/mo/)).toBeNull());
    expect(screen.getByText('Estimating…')).toBeTruthy();
  });

  it('a SAVED key renders as a compact label+fingerprint summary — the raw key text (and its comment) never shows (owner ask 2026-07-19)', async () => {
    const u = userEvent.setup();
    mt.accounts.mockResolvedValue(oneAccount);
    mt.cost.estimate.mockResolvedValue({ runningMonthly: 42.5, idleMonthly: 13.29, currency: 'USD', status: 'ok', asOf: '' });
    const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl me@laptop';
    sshKeysMock.list.mockResolvedValue({
      v: 1, canManageOrg: false, org: [],
      personal: [{ v: 1, id: 'k1', scope: 'user', label: 'ubuntu-spotcontrol', publicKey: KEY, fingerprint: 'SHA256:vKhd4KrqFP', createdAt: '2026-07-19T00:00:00Z' }],
    });
    render1(<SaasCreate role="admin" />);
    const ta = await screen.findByLabelText(/ssh public key/i);
    await u.click(ta);
    await u.paste(KEY); // same effect as picking it from the saved-key select (the picker's own tests cover pick)
    // the compact summary replaces the textarea — label + fingerprint only
    expect(await screen.findByText(/using saved key “ubuntu-spotcontrol”/i)).toBeInTheDocument();
    expect(screen.getByText('SHA256:vKhd4KrqFP')).toBeInTheDocument();
    expect(screen.queryByLabelText(/ssh public key/i)).not.toBeInTheDocument(); // no textarea
    expect(screen.queryByText(/AAAAC3NzaC1lZDI1NTE5/)).not.toBeInTheDocument(); // no raw base64 anywhere
    expect(screen.queryByText(/me@laptop/)).not.toBeInTheDocument(); // the key comment (e-mail) stays off screen
    // Clear returns to the empty paste field
    await u.click(screen.getByRole('button', { name: /clear the selected ssh key/i }));
    expect(await screen.findByLabelText(/ssh public key/i)).toHaveValue('');
    // re-select and SUBMIT: the create request still carries the FULL public key (display-only hiding — codex NB)
    await u.click(await screen.findByLabelText(/ssh public key/i));
    await u.paste(KEY);
    await screen.findByText(/using saved key “ubuntu-spotcontrol”/i);
    mt.vms.create.mockResolvedValue({ id: 'v9', azureId: '/subscriptions/mock/x', name: 'kbox', region: 'eastus', size: 'Standard_D2as_v5', priority: 'spot', powerState: 'starting', desiredState: 'running', project: null });
    await u.type(screen.getByLabelText(/box name/i), 'kbox');
    await u.type(screen.getByLabelText(/ssh allowed from/i), '203.0.113.7/32'); // public access requires a CIDR
    await u.click(screen.getByRole('button', { name: /^create box$/i }));
    await waitFor(() => expect(mt.vms.create).toHaveBeenCalledWith(expect.objectContaining({ sshPublicKey: KEY })));
  });
});
