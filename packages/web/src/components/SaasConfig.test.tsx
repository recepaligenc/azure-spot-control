import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';

vi.mock('../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api')>()), // keep real exports (ApiError etc.) — only `api` is stubbed
  api: {
    myIp: vi.fn(async () => ({ ip: null })),
    billing: { me: vi.fn(async () => ({ planTier: 'standard', status: 'active', entitlement: { maxServers: 5, maxUsers: 10 }, canGrow: true, reason: 'active', usage: { users: 1, servers: 1 } })) },
    mt: {
      domains: vi.fn(), settings: vi.fn(), accounts: vi.fn(),
      // D13 group C — see SaasCreate.test.tsx; advisory only, rejected here.
      vms: { create: vi.fn(), placement: vi.fn(() => Promise.reject(new Error('not under test here'))) },
      // SaasCreate's pre-create estimate effect calls api.mt.cost.estimate on mount (debounced) — a resolved default
      // keeps these config-focused tests from throwing; the estimate block itself is covered in SaasCreate.test.tsx.
      cost: Object.assign(vi.fn(), { estimate: vi.fn(async () => ({ runningMonthly: 40, idleMonthly: 12, currency: 'USD', status: 'ok', asOf: '' })) }),
    },
  },
}));
import { api } from '../api';
import { formatSizeSpec } from '@spot/contracts';
import { SaasCreate } from './SaasCreate';
import { openFullForm } from './create/test-helpers';
import { SaasDomains } from './SaasDomains';
import { SaasSettings } from './SaasSettings';

const myIp = api.myIp as unknown as ReturnType<typeof vi.fn>;
const mt = api.mt as unknown as {
  domains: ReturnType<typeof vi.fn>; settings: ReturnType<typeof vi.fn>;
  accounts: ReturnType<typeof vi.fn>; vms: { create: ReturnType<typeof vi.fn> };
};
const oneAccount = [{ id: 'a1', cloud: 'azure', name: 'acme-prod', identity: 'sp: gatekeeper', health: 'healthy', healthDetail: '', tier: 'power' }];
const ED_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIB3BJ2mZ4pYQZ7f8Q2n9X1o5T6u7v8w9x0y1z2A3b4C5 dev@laptop';
// UI-P1-003 W6: a fresh create (admin) opens on the guided wizard — these tests drive the full form, one click away
const render1 = (ui: React.ReactElement) => { const r = render(<MantineProvider>{ui}</MantineProvider>); if (ui.type === SaasCreate && (ui.props as { role: string }).role === 'admin') openFullForm(); return r; };
// The wizard's LAST-RESORT egress lookup calls ipify from the BROWSER — tests must never hit the network (§3.4):
// default = reject (no autofill); the ipify-path test overrides with a resolved response.
const fetchMock = vi.fn(async () => { throw new Error('network disabled in tests'); });
vi.stubGlobal('fetch', fetchMock);
afterEach(() => vi.clearAllMocks());
afterEach(() => sessionStorage.clear()); // create-draft persistence must not leak between tests

describe('SaasCreate (wizard — M12 create-box)', () => {
  it('is cost-honest + spot-only; Create stays disabled until the form is COMPLETE (no dead-looking live button)', async () => {
    mt.accounts.mockResolvedValueOnce(oneAccount);
    render1(<SaasCreate role="admin" />);
    expect(screen.getByText(/not free/i)).toBeTruthy();
    expect(screen.getByText(/no automatic on-demand fallback/i)).toBeTruthy(); // spot default: honest about no auto-fallback
    expect(screen.getByRole('button', { name: /create box/i })).toHaveProperty('disabled', true); // incomplete form
    expect(screen.getAllByText('Standard_D2as_v5').length).toBeGreaterThan(0); // min spot-capable default in the size field
  });

  it('the selected-size field surfaces the size + its vCPU/RAM (the searchable catalog lives in the explorer)', async () => {
    mt.accounts.mockResolvedValueOnce(oneAccount);
    render1(<SaasCreate role="admin" />);
    // the selected size's capacity is surfaced in the field without opening the explorer
    expect(screen.getAllByText(/2 vCPU · 8 GiB/).length).toBeGreaterThan(0); // Standard_D2as_v5 default
    expect(screen.getByRole('button', { name: /Change/i })).toBeInTheDocument(); // opens the size explorer
    // the per-series spec math stays correct (Fasv7 = 4 GiB/vCPU, NOT Fsv2's 2)
    expect(formatSizeSpec('Standard_F8as_v7')).toBe('8 vCPU · 32 GiB');
  });

  it('completing the form enables Create; submit posts the M12 payload and a MOCK result is badged as mock', async () => {
    mt.accounts.mockResolvedValueOnce(oneAccount);
    mt.vms.create.mockResolvedValueOnce({
      id: 'v1', azureId: '/subscriptions/mock/resourceGroups/spot-rg/providers/Microsoft.Compute/virtualMachines/v1',
      name: 'devbox-ali', region: 'eastus', size: 'Standard_D2as_v5', priority: 'spot', powerState: 'starting',
    });
    render1(<SaasCreate role="admin" />);
    await screen.findByDisplayValue('acme-prod · sp: gatekeeper'); // account preselected once loaded
    await userEvent.type(screen.getByLabelText('Box name'), 'devbox-ali');
    await userEvent.type(screen.getByLabelText('SSH allowed from'), '203.0.113.7/32');
    await userEvent.click(screen.getByLabelText('SSH public key'));
    await userEvent.paste(ED_KEY);
    const btn = screen.getByRole('button', { name: /create box/i });
    expect(btn).toHaveProperty('disabled', false);
    await userEvent.click(btn);
    expect(mt.vms.create).toHaveBeenCalledWith(expect.objectContaining({
      name: 'devbox-ali', accountId: 'a1', region: 'eastus', size: 'Standard_D2as_v5',
      publicIp: true, sshSourceCidr: '203.0.113.7/32', sshPublicKey: ED_KEY, osDiskGb: 64, dataDiskGb: 0, maxPrice: -1,
    }));
    expect(await screen.findByText(/mock — live create disabled/i)).toBeTruthy(); // never passed off as a live box
  });

  it('a public box demands a CIDR (named error), a private one does not show the field at all', async () => {
    mt.accounts.mockResolvedValue(oneAccount);
    render1(<SaasCreate role="admin" />);
    await userEvent.type(screen.getByLabelText('SSH allowed from'), '0.0.0.0/0');
    expect(await screen.findByText(/prefix wider than \/8/i)).toBeTruthy(); // the §4.8 named error, not the caption
    await userEvent.click(screen.getByText('Private'));
    expect(screen.queryByLabelText('SSH allowed from')).toBeNull();
  });

  it('a PRIVATE server-observed IP (localhost/Docker) is never autofilled — the browser asks ipify for the real egress', async () => {
    mt.accounts.mockResolvedValue(oneAccount);
    myIp.mockResolvedValueOnce({ ip: '172.22.0.1', private: true }); // the owner-reported bridge address
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ ip: '198.51.100.77' }) } as never);
    render1(<SaasCreate role="admin" />);
    expect(await screen.findByDisplayValue('198.51.100.77/32')).toBeTruthy(); // the PUBLIC egress, not the LAN ip
    expect(screen.getByText(/detected via ipify\.org/i)).toBeTruthy(); // the source is named honestly
    expect(screen.queryByDisplayValue('172.22.0.1/32')).toBeNull();
  });

  it('when BOTH sources fail the field stays manual — no fabricated value, form still usable', async () => {
    mt.accounts.mockResolvedValue(oneAccount);
    myIp.mockRejectedValueOnce(new Error('down'));
    render1(<SaasCreate role="admin" />);
    await screen.findByDisplayValue('acme-prod · sp: gatekeeper');
    const cidr = screen.getByLabelText('SSH allowed from') as HTMLInputElement;
    expect(cidr.value).toBe(''); // empty + placeholder — never a guessed address
  });

  it('autofills "SSH allowed from" with the server-observed egress IP as /32 — but NEVER over a typed value', async () => {
    mt.accounts.mockResolvedValue(oneAccount);
    myIp.mockResolvedValueOnce({ ip: '198.51.100.9', private: false });
    render1(<SaasCreate role="admin" />);
    const cidr = (await screen.findByDisplayValue('198.51.100.9/32')) as HTMLInputElement; // auto-filled
    expect(screen.getByText(/auto-filled with your current ip/i)).toBeTruthy();
    await userEvent.clear(cidr);
    await userEvent.type(cidr, '10.0.0.0/24'); // the user's own value…
    expect(cidr.value).toBe('10.0.0.0/24');
    await userEvent.click(screen.getByRole('button', { name: /use my ip/i })); // …until they ASK for their IP back
    expect((screen.getByDisplayValue('198.51.100.9/32') as HTMLInputElement).value).toBe('198.51.100.9/32');
  });

  it('SSH-key help discloses find/create commands behind a toggle (never auto-open noise)', async () => {
    mt.accounts.mockResolvedValue(oneAccount);
    render1(<SaasCreate role="admin" />);
    const toggle = screen.getByRole('button', { name: /where do i find my ssh key/i });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    await userEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText(/ssh-keygen -t ed25519/)).toBeTruthy();
    expect(screen.getByText(/without \.pub/i)).toBeTruthy(); // the private-key warning
  });

  it('layout A: rare settings live behind a collapsed Advanced row whose summary shows the effective values', async () => {
    mt.accounts.mockResolvedValueOnce(oneAccount);
    render1(<SaasCreate role="admin" />);
    // The summary now states the EFFECTIVE values and says plainly that they are not applied from here yet — it
    // used to read "workload (dev box) · idle auto-sleep (on)", which was the opposite of what the server did.
    const toggle = screen.getByRole('button', { name: /advanced — max spot price \(-1\) · workload \(serving\) · idle auto-sleep \(off, not yet applied\)/i });
    expect(toggle.getAttribute('aria-expanded')).toBe('false'); // collapsed by default (progressive disclosure)
    await userEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
  });

  it('accounts load FAILURE shows an error + Retry — never the "no account connected" empty copy (codex cbr-R1)', async () => {
    mt.accounts.mockRejectedValueOnce(new Error('boom'));
    mt.accounts.mockResolvedValueOnce(oneAccount);
    render1(<SaasCreate role="admin" />);
    expect(await screen.findByText(/couldn’t load cloud accounts/i)).toBeTruthy();
    expect(screen.queryByText(/no azure account connected/i)).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: /retry/i }));
    expect(await screen.findByDisplayValue('acme-prod · sp: gatekeeper')).toBeTruthy(); // retry re-runs the load
  });

  it('F08: the workload / idle controls SHOW what the server applies and are not editable', async () => {
    /**
     * This test replaces one that drove the old interaction ("pick Dev box → idle turns on"). That interaction is
     * deliberately unreachable now, and pinning it would pin a lie: the two values were NEVER sent when a box was
     * created, so a person could pick "Dev box, sleep when idle" and get a serving box that is never slept. The
     * server's real default is `serving` with auto-sleep OFF — the exact opposite of what the form displayed.
     *
     * Owner decision D9 (2026-09-09) chose A-THEN-B: show the truth now, make it choosable when automatic
     * sleeping itself ships. So what is pinned is the truth — the displayed values and the fact that nobody can
     * change them yet — and re-enabling either control has to change this test first.
     */
    mt.accounts.mockResolvedValueOnce(oneAccount);
    render1(<SaasCreate role="admin" />);
    const idle = screen.getByLabelText('Idle auto-sleep') as HTMLInputElement;
    expect(idle.checked).toBe(false);   // what the server actually applies
    expect(idle.disabled).toBe(true);   // …and it cannot be flipped into a promise nothing keeps
    // Queried by VALUE on the DOM, not by text or role. "Serving" also appears in the explanatory sentence, so a
    // text query matches two nodes; and Mantine renders a DISABLED SegmentedControl without exposing a radio
    // role, so the role query finds nothing. Both were tried before this one — the input itself is the fact.
    const serving = document.querySelector('input[value="serving"]') as HTMLInputElement;
    expect(serving.checked).toBe(true);
    expect(serving.disabled).toBe(true);
    // The customer is told WHY, not left with a dead control (§4.0: disabled with a reason, never a dead button).
    expect(screen.getByText(/become editable when automatic sleeping itself ships/i)).toBeTruthy();
  });

  it('non-admin roles are told creation is admin-only (server enforces org-admin — codex R1-M8)', () => {
    for (const role of ['operator', 'auditor'] as const) {
      const { unmount } = render1(<SaasCreate role={role} />);
      expect(screen.getByText(/needs the Admin role/i)).toBeTruthy();
      expect(screen.queryByRole('button', { name: /create box/i })).toBeNull();
      unmount();
    }
  });
});

describe('SaasDomains', () => {
  // UI-F-014: the fixture has the server's MtDomainV1 shape (`tls` is an object) — the old string `tls` was a shape the
  // server never sends, so this test stayed green while the real list crashed the screen.
  // UI-F-015: adding a domain is built now, so the button is enabled (it was disabled with a "not built yet" note).
  it('renders domains with ownership + TLS status; add-domain is enabled', async () => {
    const dns = { wildcardRecord: 'pending', recordType: 'ALIAS', target: 'activator.spot-gatekeeper.net' };
    mt.domains.mockResolvedValueOnce([
      { id: 'd1', domain: 'acme.dev', accountId: 'ac1', ownership: 'verified', apexKind: 'apex', dns, tls: { status: 'active' }, binding: 'ac1' },
      { id: 'd2', domain: 'acme-eu.com', accountId: 'ac2', ownership: 'verifying', apexKind: 'apex', dns, tls: { status: 'pending' }, binding: null },
    ]);
    render1(<SaasDomains />);
    expect(await screen.findByText('acme.dev')).toBeTruthy();
    expect(screen.getByText('verifying')).toBeTruthy();
    expect(screen.getByRole('button', { name: /add domain/i })).toHaveProperty('disabled', false);
  });

  it('empty + error states', async () => {
    mt.domains.mockResolvedValueOnce([]);
    const { unmount } = render1(<SaasDomains />);
    expect(await screen.findByText(/No domains yet/i)).toBeTruthy();
    unmount();
    mt.domains.mockRejectedValueOnce(new Error('x'));
    render1(<SaasDomains />);
    expect(await screen.findByText(/Couldn’t load domains/i)).toBeTruthy();
  });
});

describe('SaasSettings', () => {
  it('shows org default policies + the cost-honest idle note', async () => {
    mt.settings.mockResolvedValueOnce({
      idleDev: true, idleServing: false, defaultSchedule: 'Mon–Fri 08:00–20:00 UTC',
      defaultAccess: 'public', resourceCap: 50, retentionDays: 90, theme: 'light',
    });
    render1(<SaasSettings role="admin" />);
    expect(await screen.findByText(/dev: on · serving\/k8s: off/i)).toBeTruthy();
    expect(screen.getByText(/disk \+ IP still bill/i)).toBeTruthy();
    expect(screen.getByText(/max 50 boxes \/ org/i)).toBeTruthy();
  });

  it('error state', async () => {
    mt.settings.mockRejectedValueOnce(new Error('x'));
    render1(<SaasSettings role="admin" />);
    expect(await screen.findByText(/Couldn’t load settings/i)).toBeTruthy();
  });
});
