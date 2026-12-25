import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import axe from 'axe-core';
import { Notifications, cleanNotifications } from '@mantine/notifications';

vi.mock('../api', () => ({
  api: {
    myIp: vi.fn(),
    mt: {
      vms: {
        disks: vi.fn(), snapshots: vi.fn(), network: vi.fn(),
        resize: vi.fn(), setMaxPrice: vi.fn(), reimage: vi.fn(), release: vi.fn(), runCommand: vi.fn(), attachDisk: vi.fn(),
        detachDisk: vi.fn(), deleteSnapshot: vi.fn(), restrictNsg: vi.fn(), clone: vi.fn(), quotaIncrease: vi.fn(), provisionBastion: vi.fn(),
        provisionConfig: vi.fn().mockResolvedValue({ liveCreateEnabled: false, spendEnabled: true }),
      },
      cost: { vmSizes: vi.fn(), sizePrice: vi.fn() },
      accounts: vi.fn(),
    },
  },
}));
import { api } from '../api';
import { ADMIN_ONLY_OPS, BoxManageMenu, EXPRESS_QUOTA_EXCLUDED, SPEND_OPS, allowedOps, bastionSearchLine, cidrError } from './BoxOperations';
import { EXPRESS_EXCLUDED_BUNDLES } from '@idlezero/contracts';
import type { MtVm } from '../api';
import { DIMMED_AA, TEXT_AA, WHITE, contrastRatio } from '../theme.contrast';

const vms = api.mt.vms as unknown as Record<string, ReturnType<typeof vi.fn>>;
const cost = api.mt.cost as unknown as Record<string, ReturnType<typeof vi.fn>>;
const vm = (over: Partial<MtVm> = {}): MtVm => ({
  id: 'v1', azureId: '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/web-eu', accountId: 'ac1',
  name: 'web-eu', region: 'eastus', size: 'Standard_D2s_v5', priority: 'spot', powerState: 'running', desiredState: 'running', project: null, maxPrice: -1, ...over,
});
function renderMenu(role: 'admin' | 'operator' | 'viewer' | 'finops', v: MtVm = vm(), cb = { onChanged: vi.fn(), onGone: vi.fn() }) {
  render(<MantineProvider><Notifications /><BoxManageMenu vm={v} role={role} onChanged={cb.onChanged} onGone={cb.onGone} /></MantineProvider>);
  return cb;
}
async function openOp(label: RegExp) {
  await userEvent.click(screen.getByRole('button', { name: /Manage/ }));
  await userEvent.click(await screen.findByRole('menuitem', { name: label }));
  return screen.findByRole('dialog');
}
/** Open a select once its list has LOADED — it is disabled until then, so an empty list can never be opened. */
async function pick(dialog: HTMLElement, label: RegExp, option: RegExp) {
  const input = within(dialog).getByRole('textbox', { name: label });
  await waitFor(() => expect(input).not.toBeDisabled());
  await userEvent.click(input);
  await userEvent.click(await screen.findByRole('option', { name: option }));
}

beforeEach(() => {
  (api as unknown as { myIp: ReturnType<typeof vi.fn> }).myIp.mockResolvedValue({ ip: '198.51.100.7', private: false });
  vms.disks.mockResolvedValue([
    { id: 'd-os', name: 'web-eu-os', role: 'os', sizeGiB: 128, sku: 'Premium_LRS', lun: null, monthlyCost: 17, currency: 'USD', encryption: 'platform' },
    { id: 'd-1', name: 'web-eu-data-0', role: 'data', sizeGiB: 256, sku: 'StandardSSD_LRS', lun: 0, monthlyCost: 19, currency: 'USD', encryption: 'platform' },
  ]);
  vms.snapshots.mockResolvedValue([]);
  vms.network.mockResolvedValue({ nsgInbound: [{ name: 'ssh', port: 22, source: '0.0.0.0/0' }] });
  cost.vmSizes.mockResolvedValue({ v: 1, region: 'eastus', source: 'cache', fetchedAt: '', note: '', sizes: [
    { name: 'Standard_D2s_v5', category: 'general-purpose', vCpus: 2, ramGiB: 8, gpus: 0, maxDataDisks: 4, spotCapable: true, restricted: false },
    { name: 'Standard_D4s_v5', category: 'general-purpose', vCpus: 4, ramGiB: 16, gpus: 0, maxDataDisks: 8, spotCapable: true, restricted: false },
    { name: 'Standard_B2s', category: 'general-purpose', vCpus: 2, ramGiB: 4, gpus: 0, maxDataDisks: 4, spotCapable: false, restricted: false },
    { name: 'Standard_D8s_v5', category: 'general-purpose', vCpus: 8, ramGiB: 32, gpus: 0, maxDataDisks: 16, spotCapable: true, restricted: true },
  ] });
  cost.sizePrice.mockImplementation(async (_r: string, size: string) => ({ size, region: 'eastus', currency: 'USD', spotHourly: size === 'Standard_D4s_v5' ? 0.036 : 0.018, onDemandHourly: 0.1, onDemandMonthly247: 70, spotCapable: true, basis: 'payg-list-compute-only' }));
});
afterEach(() => { vi.clearAllMocks(); cleanNotifications(); });

describe('allowedOps — the server\'s permission split, and spot-only operations only on spot boxes', () => {
  it('an operator gets every operation except the org-admin ones; viewers and finance get none', () => {
    const op = allowedOps('operator', { priority: 'spot' });
    for (const a of ADMIN_ONLY_OPS) expect(op).not.toContain(a);
    expect(op).toContain('resize');
    expect(allowedOps('admin', { priority: 'spot' })).toEqual(expect.arrayContaining([...ADMIN_ONLY_OPS]));
    expect(allowedOps('viewer', { priority: 'spot' })).toEqual([]);
    expect(allowedOps('finops', { priority: 'spot' })).toEqual([]);
  });
  it('max price and spot quota never appear on an on-demand box — it has no bid and no spot quota', () => {
    const od = allowedOps('admin', { priority: 'on-demand' });
    expect(od).not.toContain('max-price');
    expect(od).not.toContain('quota');
  });
});

describe('LIFE-1 W6 — "Attach a kept disk…" is org-admin, never money-gated, and not offered while the box is being deleted', () => {
  it('admin gets it, operator does not; a box being deleted does not', () => {
    expect(allowedOps('admin', { priority: 'spot' })).toContain('attach-kept-disk');
    expect(allowedOps('operator', { priority: 'spot' })).not.toContain('attach-kept-disk');
    expect(allowedOps('admin', { priority: 'spot', deleting: true })).not.toContain('attach-kept-disk');
    expect(allowedOps('admin', { priority: 'on-demand' })).toContain('attach-kept-disk');
  });
  it('it creates nothing, so the money switch never disables it', () => {
    expect(SPEND_OPS.has('attach-kept-disk')).toBe(false);
  });
});

describe('BoxManageMenu', () => {
  it('while the api would answer 409 to an ownership action, ONLY "Stop managing…" is paused — with the reason; the other entries stay', async () => {
    const why = 'A release is in progress on this VM — this is paused until it finishes';
    render(<MantineProvider><Notifications /><BoxManageMenu vm={vm()} role="admin" onChanged={vi.fn()} onGone={vi.fn()} releasePausedReason={why} /></MantineProvider>);
    await userEvent.click(screen.getByRole('button', { name: /Manage/ }));
    const release = await screen.findByRole('menuitem', { name: /Stop managing/ });
    expect(release).toBeDisabled();
    expect(release.getAttribute('aria-description')).toBe(why);
    expect(release.textContent).toContain(`Paused — ${why}`);
    expect(screen.getByRole('menuitem', { name: 'Change size…' })).not.toBeDisabled();
    expect(screen.getByRole('menuitem', { name: /^Reimage…/ })).not.toBeDisabled();
  });

  it('a role that may run nothing sees a disabled Manage button that says who can', async () => {
    renderMenu('viewer');
    expect(screen.getByRole('button', { name: 'Manage' })).toBeDisabled();
  });

  it('an operator\'s menu has no org-admin items', async () => {
    renderMenu('operator');
    await userEvent.click(screen.getByRole('button', { name: /Manage/ }));
    expect(await screen.findByRole('menuitem', { name: 'Change size…' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: 'Run a command…' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'Stop managing…' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'Clone…' })).toBeNull();
  });

  it('resize offers only spot-capable, unrestricted, different sizes, shows both prices, and warns of the restart', async () => {
    vms.resize.mockResolvedValue(undefined);
    const cb = renderMenu('operator');
    const dialog = await openOp(/Change size/);
    const sizeInput = within(dialog).getByRole('textbox', { name: /New size/ });
    await waitFor(() => expect(sizeInput).not.toBeDisabled());
    await userEvent.click(sizeInput);
    const options = (await screen.findAllByRole('option')).map((o) => o.textContent ?? '');
    expect(options.some((o) => o.startsWith('Standard_D4s_v5'))).toBe(true);
    expect(options.some((o) => o.startsWith('Standard_B2s'))).toBe(false); // not spot-capable
    expect(options.some((o) => o.startsWith('Standard_D8s_v5'))).toBe(false); // restricted here
    expect(options.some((o) => o.startsWith('Standard_D2s_v5'))).toBe(false); // the current size
    await userEvent.click(screen.getByRole('option', { name: /Standard_D4s_v5/ }));
    expect(await within(dialog).findByText(/New: Standard_D4s_v5 · \$0\.036\/hr/)).toBeTruthy();
    expect(within(dialog).getByText(/A running box restarts/)).toBeTruthy();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Change size' }));
    await waitFor(() => expect(vms.resize).toHaveBeenCalledWith('v1', 'Standard_D4s_v5'));
    await waitFor(() => expect(cb.onChanged).toHaveBeenCalled());
  });

  it('max price: a cap below $0.001 is refused before sending; up-to-on-demand sends -1', async () => {
    vms.setMaxPrice.mockResolvedValue(undefined);
    renderMenu('operator');
    const dialog = await openOp(/Change max price/);
    await userEvent.click(within(dialog).getByRole('radio', { name: /A cap I choose/ }));
    const input = within(dialog).getByRole('textbox', { name: /Cap/ });
    await userEvent.clear(input); await userEvent.type(input, '0');
    expect(within(dialog).getByRole('button', { name: 'Change max price' })).toBeDisabled();
    await userEvent.click(within(dialog).getByRole('radio', { name: /Up to the on-demand price/ }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Change max price' }));
    await waitFor(() => expect(vms.setMaxPrice).toHaveBeenCalledWith('v1', -1));
  });

  it('reimage needs the box name typed and says the OS disk is wiped', async () => {
    vms.reimage.mockResolvedValue(undefined);
    renderMenu('operator');
    const dialog = await openOp(/Reimage/);
    expect(within(dialog).getByText(/Everything written to the OS disk since then is lost/)).toBeTruthy();
    const go = within(dialog).getByRole('button', { name: 'Reimage' });
    expect(go).toBeDisabled();
    await userEvent.type(within(dialog).getByLabelText(/Type “web-eu” to confirm/), 'web-eu');
    await userEvent.click(go);
    await waitFor(() => expect(vms.reimage).toHaveBeenCalledWith('v1'));
  });

  it('stop managing says the VM keeps billing, and afterwards leaves for the list instead of reloading a box that is gone', async () => {
    vms.release.mockResolvedValue(undefined);
    const cb = renderMenu('admin');
    const dialog = await openOp(/Stop managing/);
    expect(within(dialog).getByText(/keeps running in Azure and keeps billing/)).toBeTruthy();
    await userEvent.type(within(dialog).getByLabelText(/Type “web-eu” to confirm/), 'web-eu');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Stop managing' }));
    await waitFor(() => expect(cb.onGone).toHaveBeenCalled());
    expect(cb.onChanged).not.toHaveBeenCalled();
  });

  it('a stop-managing that meets a held operation says so in plain words, without the operation id (409 ownership-op-in-progress)', async () => {
    vms.release.mockRejectedValue(Object.assign(new Error('x'), { status: 409, body: { statusCode: 409, code: 'ownership-op-in-progress', request: 'release', operationId: '01HZX3K9R5WQ4T8V2B6N7M0P1D', message: 'release is in progress for this VM (operation 01HZX3K9R5WQ4T8V2B6N7M0P1D)' } }));
    const cb = renderMenu('admin');
    const dialog = await openOp(/Stop managing/);
    await userEvent.type(within(dialog).getByLabelText(/Type “web-eu” to confirm/), 'web-eu');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Stop managing' }));
    expect(await within(dialog).findByText('Release is in progress for this VM')).toBeTruthy();
    expect(dialog.textContent).not.toContain('01HZX3K9R5WQ4T8V2B6N7M0P1D');
    expect(cb.onGone).not.toHaveBeenCalled();
  });

  it('detaching WITHOUT delete warns the disk keeps billing; WITH delete it needs the disk\'s name typed', async () => {
    vms.detachDisk.mockResolvedValue(undefined);
    renderMenu('operator');
    const dialog = await openOp(/Detach a disk/);
    await pick(dialog, /Data disk/, /Data disk 0/);
    expect(within(dialog).getByText(/keeps billing/)).toBeTruthy();
    await userEvent.click(within(dialog).getByRole('checkbox', { name: /Also delete the disk/ }));
    const go = within(dialog).getByRole('button', { name: 'Detach and delete' });
    expect(go).toBeDisabled();
    await userEvent.type(within(dialog).getByLabelText(/Type “web-eu-data-0” to confirm/), 'web-eu-data-0');
    await userEvent.click(go);
    await waitFor(() => expect(vms.detachDisk).toHaveBeenCalledWith('v1', 'd-1', true));
  });

  it('with the money switch off, the seven spend-raising actions are disabled with the reason; the rest stay (LIFE-1 Part G)', async () => {
    vms.provisionConfig.mockResolvedValue({ liveCreateEnabled: false, spendEnabled: false });
    renderMenu('admin');
    await userEvent.click(screen.getByRole('button', { name: /Manage/ }));
    for (const name of [/Add a data disk/, /Grow a disk/, /Take a snapshot/, /Restore a snapshot/, /Change size/, /Add a public IP/, /Add Azure Bastion/]) {
      await waitFor(() => expect(screen.getByRole('menuitem', { name })).toBeDisabled());
    }
    expect(screen.getAllByText('Needs the money switch').length).toBe(7);
    for (const name of [/Detach a disk/, /Change max price/, /Remove the public IP/, /Redeploy/]) {
      expect(screen.getByRole('menuitem', { name })).not.toBeDisabled();
    }
  });

  it('a delete the server refused (disk not created by the app) is reported as detached but NOT deleted (LIFE-1 Part P)', async () => {
    vms.detachDisk.mockResolvedValue({ deleted: false, reason: 'not created by the app — it was left in place; delete it in Azure if you want it gone' });
    renderMenu('operator');
    const dialog = await openOp(/Detach a disk/);
    await pick(dialog, /Data disk/, /Data disk 0/);
    await userEvent.click(within(dialog).getByRole('checkbox', { name: /Also delete the disk/ }));
    expect(within(dialog).getByText(/Only a disk the app created is deleted/)).toBeTruthy();
    await userEvent.type(within(dialog).getByLabelText(/Type “web-eu-data-0” to confirm/), 'web-eu-data-0');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Detach and delete' }));
    expect(await screen.findByText(/was detached but NOT deleted: not created by the app/)).toBeTruthy();
    expect(screen.queryByText(/was detached and deleted/)).toBeNull();
  });

  it('restricting who can connect refuses the whole internet and offers the caller\'s own address', async () => {
    vms.restrictNsg.mockResolvedValue({});
    renderMenu('operator');
    const dialog = await openOp(/Restrict who can connect/);
    await pick(dialog, /Inbound rule/, /ssh — port 22/);
    await userEvent.type(within(dialog).getByRole('textbox', { name: /Allow connections only from/ }), '0.0.0.0/0');
    expect(within(dialog).getByText(/That is the whole internet/)).toBeTruthy();
    await userEvent.click(await within(dialog).findByRole('button', { name: 'use 198.51.100.7/32' }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Restrict' }));
    await waitFor(() => expect(vms.restrictNsg).toHaveBeenCalledWith('v1', 'ssh', '198.51.100.7/32'));
  });

  it('a box created in demo mode says WHY the server refused — there is no Azure VM behind it', async () => {
    vms.reimage.mockRejectedValue(new Error('VM is not a managed server of this organization (not-managed)'));
    renderMenu('operator', vm({ azureId: '/subscriptions/mock/resourceGroups/spot-rg/providers/Microsoft.Compute/virtualMachines/vx' }));
    const dialog = await openOp(/Reimage/);
    await userEvent.type(within(dialog).getByLabelText(/Type “web-eu” to confirm/), 'web-eu');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Reimage' }));
    expect(await within(dialog).findByText(/created in demo mode and has no Azure VM behind it/)).toBeTruthy();
  });

  it('run-command shows the output and exit code, and stays open to read them', async () => {
    vms.runCommand.mockResolvedValue({ output: 'hello\n', exitCode: 0 });
    renderMenu('admin');
    const dialog = await openOp(/Run a command/);
    await userEvent.type(within(dialog).getByRole('textbox', { name: /Script/ }), 'echo hello');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Run' }));
    expect(await within(dialog).findByText('Exit code: 0')).toBeTruthy();
    expect(within(dialog).getByText(/hello/)).toBeTruthy();
  });
});

describe('cidrError', () => {
  it('accepts a real IPv4 range and refuses the whole internet and malformed input', () => {
    expect(cidrError('203.0.113.0/24')).toBeNull();
    expect(cidrError('0.0.0.0/0')).toMatch(/whole internet/);
    expect(cidrError('300.1.1.1/24')).toMatch(/IPv4 range/);
    expect(cidrError('10.0.0.1')).toMatch(/IPv4 range/);
  });
});

describe('parity with the server — the org-admin-only operations are the SAME list on both sides', () => {
  it('ADMIN_ONLY_OPS matches every route the controller marks org-admin only (delete is its own admin-only card)', () => {
    // Read the controller itself: a hand-copied list on this side would drift silently the first time a route's role
    // changes there, and the menu would then offer an operator something the server refuses (or hide what it allows).
    const src = readFileSync(resolve(__dirname, '../../../api/src/org/mt-vms/mt-vmops.controller.ts'), 'utf8');
    const adminOnlyRoutes = [...src.matchAll(/@(?:Post|Delete)\((?:'([^']*)')?\)\s*\n\s*@OrgRoles\('org-admin'\)\s*\n/g)].map((m) => m[1] ?? '(delete)');
    const ROUTE: Record<string, string> = { 'run-command': 'run-command', clone: 'clone', quota: 'quota-increase', release: 'release', 'attach-kept-disk': 'disks/attach-existing' };
    expect(adminOnlyRoutes.slice().sort()).toEqual([...ADMIN_ONLY_OPS.map((o) => ROUTE[o]), '(delete)'].sort());
  });
});


describe('GRANT-1 W5 — Bastion search scope and express-only refusals, said as the server says them', () => {
  it('an empty search in the bound resource group never reads as "no Bastion exists"', () => {
    expect(bastionSearchLine({ bastionHostsAvailable: [], bastionSearch: { kind: 'resource-group', resourceGroup: 'rg-legacy' } }))
      .toBe('No Bastion found in rg-legacy; other resource groups are not visible to this connection.');
    expect(bastionSearchLine({ bastionHostsAvailable: [], bastionSearch: { kind: 'subscription' } })).toBe('No Bastion serving this network was found in this subscription.');
    expect(bastionSearchLine({ bastionHostsAvailable: ['hub-bastion'], bastionSearch: { kind: 'subscription' } })).toBe('A Bastion already serves this network: hub-bastion.');
    expect(bastionSearchLine({ bastionHostsAvailable: undefined })).toBeNull(); // not searched → nothing is claimed
    for (const net of [{ bastionHostsAvailable: [], bastionSearch: { kind: 'resource-group' as const, resourceGroup: 'rg' } }, { bastionHostsAvailable: [] }]) {
      expect(bastionSearchLine(net)).not.toMatch(/no Bastion exists|does not exist/i);
    }
  });

  it('the Bastion dialog says where it searched, and an outside-connection-scope refusal is shown as is', async () => {
    const refusal = 'outside-connection-scope: Azure Bastion would be created in the resource group of this machine\'s virtual network, which is not "rg-legacy" — the only resource group this connection may manage. Set it up for that network in the Azure portal.';
    vms.network.mockResolvedValue({ publicIp: null, nsgInbound: [], bastionHostsAvailable: [], bastionSearch: { kind: 'resource-group', resourceGroup: 'rg-legacy' } });
    vms.provisionBastion.mockRejectedValue(new Error(refusal));
    vms.provisionConfig.mockResolvedValue({ liveCreateEnabled: false, spendEnabled: true }); // an earlier test turns the money switch off
    renderMenu('admin');
    const dialog = await openOp(/Add Azure Bastion/);
    expect(await within(dialog).findByText('No Bastion found in rg-legacy; other resource groups are not visible to this connection.')).toBeVisible();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Add Azure Bastion' }));
    expect(await within(dialog).findByText(refusal)).toBeVisible();
  });

  it('a quota request on an express account says before the click that it is not part of the connection', async () => {
    (api.mt as unknown as { accounts: ReturnType<typeof vi.fn> }).accounts.mockResolvedValue([{ id: 'ac1', source: 'express-app' }]);
    renderMenu('admin');
    const dialog = await openOp(/Request more spot quota/);
    expect(EXPRESS_QUOTA_EXCLUDED).toBe(EXPRESS_EXCLUDED_BUNDLES['quota-request']);
    expect(await within(dialog).findByText(`Not part of this connection: ${EXPRESS_QUOTA_EXCLUDED}`)).toBeVisible();
    await userEvent.type(within(dialog).getByRole('textbox', { name: /New spot vCPU limit/ }), '16');
    expect(within(dialog).getByRole('button', { name: 'Send request' })).toBeDisabled();
    expect(vms.quotaIncrease).not.toHaveBeenCalled();
  });

  it("any other account's quota refusal (capability-unavailable) still reaches the dialog unchanged", async () => {
    const refused = `capability-unavailable: asking Azure for more quota is not part of the permissions this subscription granted (express connection). ${EXPRESS_EXCLUDED_BUNDLES['quota-request']}`;
    (api.mt as unknown as { accounts: ReturnType<typeof vi.fn> }).accounts.mockRejectedValue(new Error('unavailable'));
    vms.quotaIncrease.mockRejectedValue(new Error(refused));
    renderMenu('admin');
    const dialog = await openOp(/Request more spot quota/);
    await userEvent.type(within(dialog).getByRole('textbox', { name: /New spot vCPU limit/ }), '16');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Send request' }));
    expect(await within(dialog).findByText(refused)).toBeVisible();
  });
});

describe('BoxManageMenu — the OPEN menu keeps the ARIA role contract and the paused reason stays readable (finding manage-menu-a11y)', () => {
  const WHY = 'A release is in progress on this VM — this is paused until it finishes';
  async function openMenu(spendEnabled: boolean) {
    vms.provisionConfig.mockResolvedValue({ liveCreateEnabled: false, spendEnabled });
    render(<MantineProvider><BoxManageMenu vm={vm()} role="admin" onChanged={vi.fn()} onGone={vi.fn()} releasePausedReason={WHY} /></MantineProvider>);
    await userEvent.click(screen.getByRole('button', { name: /Manage/ }));
    await screen.findByRole('menuitem', { name: /Change size/ });
    return document.querySelector('[role="menu"]') as HTMLElement;
  }
  it('every direct menu child is a named group; no role-less focus placeholder is present', async () => {
    const menu = await openMenu(true);
    expect(menu.querySelector(':scope > [data-autofocus]')).toBeNull();
    const kids = [...menu.children];
    expect(kids.length).toBe(4); // Size & price · Storage · Network · Maintenance (admin)
    for (const g of kids) {
      expect(g.getAttribute('role')).toBe('group');
      expect(g.getAttribute('aria-label')).toBeTruthy();
      const [heading, ...items] = [...g.children];
      expect(heading.getAttribute('aria-hidden')).toBe('true'); // the group's own name already says it
      expect(heading.textContent).toBe(g.getAttribute('aria-label'));
      expect(items.length).toBeGreaterThan(0);
      for (const it of items) expect(it.getAttribute('role')).toBe('menuitem');
    }
  });

  it('axe reports zero menu structure violations without exemptions', async () => {
    const menu = await openMenu(false);
    const r = await axe.run(menu, { runOnly: { type: 'rule', values: ['aria-required-children', 'aria-required-parent', 'aria-allowed-role', 'aria-allowed-attr', 'aria-valid-attr-value', 'aria-hidden-focus'] } });
    expect(r.violations).toEqual([]);
  });

  it.each([true, false])('keyboard navigation skips disabled entries with spendEnabled=%s', async (spendEnabled) => {
    vms.provisionConfig.mockResolvedValue({ liveCreateEnabled: false, spendEnabled });
    renderMenu('admin');
    const user = userEvent.setup();
    const trigger = screen.getByRole('button', { name: /Manage/ });
    trigger.focus();
    await user.keyboard('{Enter}');
    const first = await screen.findByRole('menuitem', { name: spendEnabled ? 'Change size…' : 'Change max price…' });
    await waitFor(() => expect(first).toHaveFocus());
    await user.keyboard('{ArrowDown}');
    const enabled = within(screen.getByRole('menu')).getAllByRole('menuitem').filter((item) => !(item as HTMLButtonElement).disabled);
    expect(enabled[1]).toHaveFocus();
    await user.keyboard('{ArrowUp}');
    expect(first).toHaveFocus();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it('a late money-switch response moves focus off an item that becomes disabled', async () => {
    let resolve!: (value: { liveCreateEnabled: boolean; spendEnabled: boolean }) => void;
    vms.provisionConfig.mockReturnValue(new Promise((done) => { resolve = done; }));
    renderMenu('admin');
    const user = userEvent.setup();
    screen.getByRole('button', { name: /Manage/ }).focus();
    await user.keyboard('{Enter}');
    const resize = await screen.findByRole('menuitem', { name: 'Change size…' });
    await waitFor(() => expect(resize).toHaveFocus());
    await act(async () => resolve({ liveCreateEnabled: false, spendEnabled: false }));
    expect(resize).toBeDisabled();
    expect(screen.getByRole('menuitem', { name: 'Change max price…' })).toHaveFocus();
  });

  it('the paused reason is the server\'s words, in readable text: the item keeps full opacity and the colour clears AA on white', async () => {
    const menu = await openMenu(false);
    const release = within(menu).getByRole('menuitem', { name: /Stop managing/ });
    const reason = within(release).getByText(`Paused — ${WHY}`);
    expect(reason.textContent).toBe(`Paused — ${WHY}`); // verbatim — nothing invented, nothing trimmed
    expect(release.style.opacity).toBe('1'); // Mantine fades a disabled item to .6 and that multiplies into the sentence (measured 2.59:1)
    expect(release.getAttribute('aria-description')).toBe(WHY);
    expect(release).toBeDisabled(); // still not activatable
    expect(contrastRatio(DIMMED_AA, WHITE)).toBeGreaterThanOrEqual(4.5); // the colour the reason reads in (theme `dimmed`)
    // the money-switch reason gets the same treatment; an ordinary enabled entry is left exactly as Mantine renders it
    expect(within(menu).getByRole('menuitem', { name: /Change size/ }).style.opacity).toBe('1');
    expect(within(menu).getByRole('menuitem', { name: 'Change max price…' }).style.opacity).toBe('');
  });

  it('danger entries use the project\'s AA red, not Mantine\'s red-6 (3.6:1 on white)', async () => {
    const menu = await openMenu(true);
    const reimage = within(menu).getByRole('menuitem', { name: /^Reimage…/ });
    expect(reimage.style.getPropertyValue('--menu-item-color')).toBe(TEXT_AA.red);
    expect(contrastRatio(TEXT_AA.red, WHITE)).toBeGreaterThanOrEqual(4.5);
  });

  it('risky entries say so in words, not only in red (UI-P1-003-W4)', async () => {
    const menu = await openMenu(true);
    const reimage = within(menu).getByRole('menuitem', { name: /^Reimage…/ });
    expect(within(reimage).getByText('Risky — wipes the OS disk')).toBeInTheDocument();
    expect(within(menu).getByRole('menuitem', { name: 'Change size…' })).toBeInTheDocument(); // a safe one carries no mark
  });
});
