import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import type { ReactElement } from 'react';

vi.mock('../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api')>()),
  api: {
    myIp: vi.fn(async () => ({ ip: null, private: true })),
    billing: { me: vi.fn(async () => ({ planTier: 'standard', status: 'active', entitlement: { maxServers: null, maxUsers: null }, canGrow: true, reason: 'active', usage: { users: 1, servers: 0 } })) },
    mt: {
      accounts: vi.fn(async () => [{ id: 'a1', cloud: 'azure', name: 'acme-prod', identity: 'sp', scopeRg: 'rg', health: 'healthy', healthDetail: '', tier: 'power' }]),
      // D13 group C — the capacity hint is advisory and must not affect what counts as draft-worthy intent.
      vms: { create: vi.fn(async () => ({ id: 'vm1', name: 'devbox' })), placement: vi.fn(() => Promise.reject(new Error('not under test here'))) },
      cost: Object.assign(vi.fn(), { estimate: vi.fn(async () => ({ runningMonthly: null, idleMonthly: null, currency: 'USD', status: 'ok', asOf: '' })) }),
    },
    sshKeys: { list: vi.fn(async () => { throw new Error('unavailable'); }), save: vi.fn(), remove: vi.fn() },
  },
}));
import { api } from '../api';
import { SaasCreate } from './SaasCreate';
import { openFullForm } from './create/test-helpers';
import { saveCreateDraft, loadCreateDraft } from '../lib/createDraft';

const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl me@laptop';
const DRAFT = {
  accountId: 'a1', name: 'my-restored-box', region: 'westeurope', size: 'Standard_D2s_v5',
  osDiskGb: 64, dataDiskGb: 0, access: 'public', sshSourceCidr: '9.9.9.9/32',
  sshPublicKey: KEY, maxPrice: -1, priority: 'spot', workload: 'dev', idle: true,
};
// UI-P1-003 W6: a fresh create opens on the guided wizard — these tests drive the full form, one click away
const render1 = (ui: ReactElement) => { const r = render(<MantineProvider>{ui}</MantineProvider>); openFullForm(); return r; };
afterEach(() => {
  sessionStorage.clear();
  vi.clearAllMocks();
});

describe('SaasCreate — draft survives the upgrade detour (codex R1-F5)', () => {
  it('a saved draft is RESTORED on mount: fields repopulated + a dismissible "Draft restored" note', async () => {
    saveCreateDraft(DRAFT);
    render1(<SaasCreate role="admin" />);
    expect(await screen.findByText('Draft restored')).toBeInTheDocument();
    expect(screen.getByDisplayValue('my-restored-box')).toBeInTheDocument();
    expect(screen.getByDisplayValue('9.9.9.9/32')).toBeInTheDocument();
  });

  it('the restored CIDR counts as USER input — the egress-IP autofill must not overwrite it (§4.8)', async () => {
    (api.myIp as ReturnType<typeof vi.fn>).mockResolvedValue({ ip: '203.0.113.7', private: false });
    saveCreateDraft(DRAFT);
    render1(<SaasCreate role="admin" />);
    await screen.findByText('Draft restored');
    await new Promise((r) => setTimeout(r, 50)); // let any autofill effect run
    expect(screen.getByDisplayValue('9.9.9.9/32')).toBeInTheDocument(); // NOT 203.0.113.7/32
  });

  it('Discard draft clears storage and resets the form to defaults', async () => {
    saveCreateDraft(DRAFT);
    render1(<SaasCreate role="admin" />);
    await screen.findByText('Draft restored');
    await userEvent.click(screen.getByRole('button', { name: 'Discard draft' }));
    expect(loadCreateDraft()).toBeNull();
    expect(screen.queryByDisplayValue('my-restored-box')).not.toBeInTheDocument();
  });

  it('typing into the form SAVES a draft (the upgrade detour then finds it)', async () => {
    render1(<SaasCreate role="admin" />);
    const name = await screen.findByLabelText(/name/i);
    await userEvent.type(name, 'typed-box');
    expect(loadCreateDraft()?.name).toBe('typed-box');
  });

  it('an UNTOUCHED form never saves a draft — the auto-selected account and autofilled CIDR are not user intent (codex: phantom drafts)', async () => {
    (api.myIp as ReturnType<typeof vi.fn>).mockResolvedValue({ ip: '203.0.113.7', private: false });
    render1(<SaasCreate role="admin" />);
    await screen.findByDisplayValue(/acme-prod/); // account auto-selected
    await new Promise((r) => setTimeout(r, 100)); // let the CIDR autofill land
    expect(loadCreateDraft()).toBeNull(); // nothing typed → nothing persisted
  });

  it('a DELIBERATE non-default choice (data-disk size) saves a draft even with nothing typed (codex R2: a configured form is worth preserving)', async () => {
    render1(<SaasCreate role="admin" />);
    await screen.findByDisplayValue(/acme-prod/);
    await userEvent.click(screen.getByRole('radio', { name: 'New empty disk' })); // LIFE-1 W6: None · New · Kept
    const dataDisk = await screen.findByLabelText('Data disk (GiB)');
    await userEvent.clear(dataDisk);
    await userEvent.type(dataDisk, '256');
    expect(loadCreateDraft()?.dataDiskGb).toBe(256);
  });

  it('Cancel wipes the canceled fields from the PERSISTED draft too — name/key/CIDR must not come back on the next visit (codex R2; deliberate config choices MAY persist)', async () => {
    saveCreateDraft(DRAFT);
    render1(<SaasCreate role="admin" />);
    await screen.findByText('Draft restored');
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    const after = loadCreateDraft();
    // either fully cleared (all-defaults config) or re-saved WITHOUT the canceled identifying fields
    expect(after?.name ?? '').toBe('');
    expect(after?.sshPublicKey ?? '').toBe('');
    expect(after?.sshSourceCidr ?? '').toBe('');
  });

  it('the account-load AUTO region reconcile alone never saves a draft (codex R3: programmatic region ≠ intent)', async () => {
    (api.mt.cost as unknown as { regions?: ReturnType<typeof vi.fn> }).regions = vi.fn(async () => ({ regions: [{ name: 'swedencentral', displayName: 'Sweden Central' }] })); // static default NOT offered → auto-switch
    render1(<SaasCreate role="admin" />);
    await screen.findByDisplayValue(/acme-prod/);
    await screen.findByDisplayValue('Sweden Central'); // the reconcile moved the region programmatically
    await new Promise((r) => setTimeout(r, 100));
    expect(loadCreateDraft()).toBeNull(); // still not a draft — nothing was the user's doing
    delete (api.mt.cost as unknown as { regions?: unknown }).regions;
  });

  it('a restored draft pointing at a DELETED account falls back to a live account (codex: a stale id must not reach submit)', async () => {
    saveCreateDraft({ ...DRAFT, accountId: 'gone-account' });
    render1(<SaasCreate role="admin" />);
    await screen.findByText('Draft restored');
    expect(await screen.findByDisplayValue(/acme-prod/)).toBeInTheDocument(); // reconciled to the real option, not the ghost
  });
});
