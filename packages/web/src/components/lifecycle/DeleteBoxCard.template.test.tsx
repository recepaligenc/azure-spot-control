import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import { Notifications } from '@mantine/notifications';
import type { BoxOperationV1, SavedSshKeyV1, VmDisk } from '@idlezero/contracts';

vi.mock('../../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api')>()), // keep ApiError
  api: {
    mt: {
      vms: { remove: vi.fn(), disks: vi.fn() },
      boxOperations: { list: vi.fn(), get: vi.fn(), resume: vi.fn(), cancel: vi.fn(), acknowledge: vi.fn() },
      boxTemplates: { list: vi.fn(), create: vi.fn() },
    },
    sshKeys: { list: vi.fn(), save: vi.fn() },
  },
}));
import { api, type MtVm } from '../../api';
import { DeleteBoxCard } from './DeleteBoxCard';

const m = api.mt as unknown as {
  vms: { remove: ReturnType<typeof vi.fn>; disks: ReturnType<typeof vi.fn> };
  boxOperations: { list: ReturnType<typeof vi.fn> };
  boxTemplates: { list: ReturnType<typeof vi.fn>; create: ReturnType<typeof vi.fn> };
};
const ssh = api.sshKeys as unknown as { list: ReturnType<typeof vi.fn>; save: ReturnType<typeof vi.fn> };
const FP = 'SHA256:boxkey';
const vm = (over: Partial<MtVm> = {}): MtVm => ({
  id: 'v1', azureId: '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/web-eu', accountId: 'ac1', name: 'web-eu',
  region: 'eastus', size: 'F8', priority: 'spot', powerState: 'deallocated', desiredState: 'stopped', project: null,
  sshKeys: { assigned: [{ fingerprint: FP, label: 'laptop', verdict: 'not-reported' }] }, ...over,
});
const dataDisk: VmDisk = { id: 'd-1', name: 'web-eu-data-0', role: 'data', sizeGiB: 128, sku: 'StandardSSD_LRS', lun: 0, monthlyCost: 9.6, currency: 'USD', encryption: 'platform', createdByApp: true, zones: [], instanceId: 'INST-D1' };
const DISK_IDS = [{ id: 'd-1', instanceId: 'inst-d1' }]; // what the delete carries: the disks the dialog SHOWED, lower-cased
const savedKey = (over: Partial<SavedSshKeyV1> = {}): SavedSshKeyV1 => ({ v: 1, id: 'k1', scope: 'user', label: 'laptop', publicKey: 'ssh-ed25519 AAA', fingerprint: FP, createdAt: '2026-10-01T00:00:00Z', ...over });
const completedOp = (): BoxOperationV1 => ({
  id: 'op_1', kind: 'delete', boxId: 'v1', boxName: 'web-eu', state: 'completed', choices: { dataDisks: 'keep' },
  steps: [{ kind: 'vm', name: 'web-eu', decision: 'delete', status: 'removed', reason: null, monthlyCost: null }],
  createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), acknowledged: false, seenAt: null,
  autoRetry: { count: 0, nextAt: null, stoppedReason: null }, allowed: { resume: false, cancel: false, acknowledge: false }, summary: 'Deleted web-eu.',
});
const render1 = (ui: React.ReactElement) => render(<MantineProvider><Notifications />{ui}</MantineProvider>);

function realBox(opts: { keys?: 'match' | 'none' | 'error' } = {}) {
  m.boxOperations.list.mockResolvedValue([]);
  m.vms.disks.mockResolvedValue([dataDisk]);
  m.boxTemplates.list.mockResolvedValue([]);
  if (opts.keys === 'error') ssh.list.mockRejectedValue(new Error('keys down'));
  else ssh.list.mockResolvedValue({ v: 1, canManageOrg: false, org: [], personal: opts.keys === 'none' ? [] : [savedKey()] });
  m.vms.remove.mockResolvedValue(completedOp());
  render1(<DeleteBoxCard vm={vm()} onDeleted={vi.fn()} />);
}
async function openDialog() {
  const del = await screen.findByRole('button', { name: /delete box…/i });
  await waitFor(() => expect(del).toBeEnabled());
  await userEvent.click(del);
  await userEvent.click(await screen.findByRole('radio', { name: /keep these data disks/i }));
}
const confirmDelete = async () => {
  await userEvent.type(await screen.findByLabelText(/type .* to confirm/i), 'web-eu');
  await userEvent.click(screen.getByRole('button', { name: 'Delete box' }));
};

afterEach(() => vi.resetAllMocks());

describe('Delete dialog — "Save this box\'s settings as a template" (design §3.3)', () => {
  it('is OFF by default: a plain delete reads no template data and sends no receipt', async () => {
    realBox();
    await openDialog();
    expect(screen.getByRole('checkbox', { name: /Save this box’s settings as a template/ })).not.toBeChecked();
    await confirmDelete();
    await waitFor(() => expect(m.vms.remove).toHaveBeenCalledTimes(1));
    expect(m.vms.remove).toHaveBeenCalledWith('v1', { dataDisks: 'keep', dataDiskIds: DISK_IDS });
    expect(m.boxTemplates.create).not.toHaveBeenCalled();
    expect(m.boxTemplates.list).not.toHaveBeenCalled();
  });

  it('SAVE FIRST, then DELETE with the receipt: the name is prefilled, the key is a saved-key reference, the choice for the disk is carried', async () => {
    realBox();
    m.boxTemplates.create.mockResolvedValue({ id: 'tpl_1', name: 'web-eu' });
    await openDialog();
    await userEvent.click(screen.getByRole('checkbox', { name: /Save this box’s settings as a template/ }));
    expect(screen.getByLabelText('Template name')).toHaveValue('web-eu');
    expect(await screen.findByText(/SSH key saved as a reference: “laptop”\./)).toBeInTheDocument();
    expect(screen.getByText(/to be confirmed by the server, which reads the box itself/)).toBeInTheDocument();
    expect(screen.getByText(/Saves the template “web-eu” first — if that fails, nothing is deleted/)).toBeInTheDocument();
    await confirmDelete();
    await waitFor(() => expect(m.vms.remove).toHaveBeenCalledTimes(1));
    expect(m.boxTemplates.create).toHaveBeenCalledWith(expect.objectContaining({
      boxId: 'v1', name: 'web-eu', dataDiskChoice: 'keep', sshKey: { kind: 'saved', keyId: 'k1' }, requestId: expect.stringMatching(/^[0-9a-f-]{36}$/),
    }));
    expect(m.vms.remove).toHaveBeenCalledWith('v1', { dataDisks: 'keep', dataDiskIds: DISK_IDS, templateReceipt: { templateId: 'tpl_1' } });
    expect(m.boxTemplates.create.mock.invocationCallOrder[0]).toBeLessThan(m.vms.remove.mock.invocationCallOrder[0]); // save BEFORE delete
    expect(await screen.findByText(/Template “web-eu” was saved — find it under Templates\./)).toBeInTheDocument(); // in the delete outcome too
  });

  it('a FAILED save deletes NOTHING, says so, keeps the dialog, and a retry with the same name reuses the same request id', async () => {
    realBox();
    m.boxTemplates.create.mockRejectedValueOnce(new Error('box identity not yet observed — refresh and retry')).mockResolvedValueOnce({ id: 'tpl_2', name: 'web-eu' });
    await openDialog();
    await userEvent.click(screen.getByRole('checkbox', { name: /Save this box’s settings as a template/ }));
    await screen.findByText(/SSH key saved as a reference/);
    await confirmDelete();
    expect(await screen.findByText(/The template could not be saved, so nothing was deleted: box identity not yet observed — refresh and retry/)).toBeInTheDocument();
    expect(m.vms.remove).not.toHaveBeenCalled();
    // (the dialog re-opens its confirm step as after any failed send: the data-disk choice is asked again, the template choice and name stay)
    expect(screen.getByRole('checkbox', { name: /Save this box’s settings as a template/ })).toBeChecked();
    expect(screen.getByLabelText('Template name')).toHaveValue('web-eu');
    await userEvent.click(await screen.findByRole('radio', { name: /keep these data disks/i }));
    await userEvent.type(await screen.findByLabelText(/type .* to confirm/i), 'web-eu');
    await userEvent.click(screen.getByRole('button', { name: 'Delete box' }));
    await waitFor(() => expect(m.vms.remove).toHaveBeenCalledWith('v1', { dataDisks: 'keep', dataDiskIds: DISK_IDS, templateReceipt: { templateId: 'tpl_2' } }));
    const ids = m.boxTemplates.create.mock.calls.map(([x]) => x.requestId);
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBe(ids[1]); // a retried save finds the first attempt
  });

  it('the template name is validated as typed and blocks the delete with its reason; a taken name is prefilled around', async () => {
    realBox();
    m.boxTemplates.list.mockResolvedValue([{ name: 'web-eu' }]);
    await openDialog();
    await userEvent.click(screen.getByRole('checkbox', { name: /Save this box’s settings as a template/ }));
    await waitFor(() => expect(screen.getByLabelText('Template name')).toHaveValue('web-eu-2')); // the prefill is a FREE name
    const field = screen.getByLabelText('Template name');
    await userEvent.clear(field);
    expect(screen.getAllByText('Enter a name.').length).toBeGreaterThan(0);
    await userEvent.type(field, 'Web EU!');
    expect(field).toHaveValue('webeu'); // filtered as typed
    await userEvent.clear(field);
    await userEvent.type(field, 'web-eu');
    expect(screen.getAllByText('A template with this name already exists.').length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: 'Delete box' })).toBeDisabled();
  });

  it('SSH: no saved key matches → none is saved, said so; an unreadable key list blocks until Retry or "Leave the key out"', async () => {
    realBox({ keys: 'none' });
    m.boxTemplates.create.mockResolvedValue({ id: 'tpl_3', name: 'web-eu' });
    await openDialog();
    await userEvent.click(screen.getByRole('checkbox', { name: /Save this box’s settings as a template/ }));
    expect(await screen.findByText(/None of your saved SSH keys matches this box’s keys/)).toBeInTheDocument();
    await confirmDelete();
    await waitFor(() => expect(m.boxTemplates.create).toHaveBeenCalledWith(expect.objectContaining({ sshKey: { kind: 'none' } })));
  });
  it('SSH: the key list cannot be read → the delete is blocked until Retry works or the key is left out', async () => {
    realBox({ keys: 'error' });
    await openDialog();
    await userEvent.click(screen.getByRole('checkbox', { name: /Save this box’s settings as a template/ }));
    expect(await screen.findByText(/Could not read your saved SSH keys: keys down/)).toBeInTheDocument();
    expect(screen.getByText(/retry, or leave the key out of the template/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Leave the key out' }));
    await waitFor(() => expect(screen.queryByText(/retry, or leave the key out of the template/)).toBeNull());
  });

  it('a demo (mock) box can be saved too: the choice for a disk is "none", and the receipt rides on the delete', async () => {
    m.boxTemplates.list.mockResolvedValue([]);
    ssh.list.mockResolvedValue({ v: 1, canManageOrg: false, org: [], personal: [savedKey()] });
    m.boxTemplates.create.mockResolvedValue({ id: 'tpl_4', name: 'demo-1' });
    m.vms.remove.mockResolvedValue(undefined); // 204: only the record goes
    const onDeleted = vi.fn();
    render1(<DeleteBoxCard vm={vm({ name: 'demo-1', azureId: '/subscriptions/mock/x' })} onDeleted={onDeleted} />);
    await userEvent.click(await screen.findByRole('button', { name: /delete box…/i }));
    await userEvent.click(await screen.findByRole('checkbox', { name: /Save this box’s settings as a template/ }));
    await screen.findByText(/SSH key saved as a reference/);
    await userEvent.type(screen.getByLabelText(/type .* to confirm/i), 'demo-1');
    await userEvent.click(screen.getByRole('button', { name: 'Delete box' }));
    await waitFor(() => expect(onDeleted).toHaveBeenCalled());
    expect(m.boxTemplates.create).toHaveBeenCalledWith(expect.objectContaining({ boxId: 'v1', name: 'demo-1', dataDiskChoice: 'none' }));
    expect(m.vms.remove).toHaveBeenCalledWith('v1', { templateReceipt: { templateId: 'tpl_4' } });
  });
});

// Real keys (ssh-keygen, 2026-10-27) and their `ssh-keygen -lf` fingerprints: the dialog compares what is pasted with the box's own fingerprints.
const BOX_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJfcNnb0Np0f+FksdNw2fZLBO4GCXRLL1Y6cQneT3bj1 paste@test';
const BOX_KEY_FP = 'SHA256:cn/DZFXHJuNU88TlpC9Dmc3LP1EnTd6CRuIBcpx5jRQ';
const OTHER_KEY = 'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQCedT4Or24GVjfpWxXm2CkbZ5WuvUsfE/qPEDlx1wTdTp5yinTWobULFgn84aQOmpiEO/H0z7yI1C09/qjqwYkWqwob7U43GqqxTzZMZ1z50qwnsF4CmrXMpSnSPllX9DKJJ7Z8PP63WQHWehVsHf0Yj8fJQD+G9RPb0B5ax5nAFaXi3vquKAjP9VoDd10POKVsYcYhvbdRNT+Edvv0jEAzF0l+FkvuU9Zxy3JuD1jQC4od0dZSXNwkaWOp5rNaHG34NtIO56ZLgptmLVv5iv4Hbc96GklN9kkpOUEc9d2rdYCESnMUFQ6x5WFwYU7dJv0J4mCXmkcSyMRkgoEQVKfZ rsa@test';

describe('Delete dialog — "paste the key again" when no saved key belongs to the box (design §3.3a)', () => {
  async function openWithUnsavedBoxKey() {
    m.boxOperations.list.mockResolvedValue([]);
    m.vms.disks.mockResolvedValue([dataDisk]);
    m.boxTemplates.list.mockResolvedValue([]);
    ssh.list.mockResolvedValue({ v: 1, canManageOrg: false, org: [], personal: [savedKey({ id: 'k-other', fingerprint: 'SHA256:somethingElse', label: 'someone else' })] });
    m.boxTemplates.create.mockResolvedValue({ id: 'tpl_9', name: 'web-eu' });
    m.vms.remove.mockResolvedValue(completedOp());
    render1(<DeleteBoxCard vm={vm({ sshKeys: { assigned: [{ fingerprint: BOX_KEY_FP, label: 'build', verdict: 'not-reported' }] } })} onDeleted={vi.fn()} />);
    await openDialog();
    await userEvent.click(screen.getByRole('checkbox', { name: /Save this box’s settings as a template/ }));
    await screen.findByText('Paste the box’s public key again to save it with the template, or leave it out.');
  }
  const pasteInto = async (text: string) => {
    await userEvent.click(screen.getByLabelText('Box public key'));
    await userEvent.paste(text);
  };

  it('no match → the paste block is offered; a key that is NOT the box\'s is refused BEFORE anything is saved', async () => {
    await openWithUnsavedBoxKey();
    expect(screen.getByText(/None of your saved SSH keys matches this box’s keys/)).toBeInTheDocument();
    await pasteInto(OTHER_KEY);
    await userEvent.click(screen.getByRole('button', { name: 'Check and save this key' }));
    expect(await screen.findByText(/This is not that box’s key\./)).toBeInTheDocument();
    expect(ssh.save).not.toHaveBeenCalled(); // no stray saved key is left behind
    expect(screen.queryByText(/SSH key saved as a reference/)).toBeNull();
  });

  it('text that is not a public key is named, not guessed at, and nothing is saved', async () => {
    await openWithUnsavedBoxKey();
    await pasteInto('hello there');
    await userEvent.click(screen.getByRole('button', { name: 'Check and save this key' }));
    expect(await screen.findByText(/not a valid OpenSSH public key/)).toBeInTheDocument();
    expect(ssh.save).not.toHaveBeenCalled();
  });

  it('the box\'s own key → saved through the key service as the person\'s own key, then carried as the template\'s key REFERENCE', async () => {
    await openWithUnsavedBoxKey();
    ssh.save.mockResolvedValue(savedKey({ id: 'k9', label: 'web-eu key', fingerprint: BOX_KEY_FP, publicKey: BOX_KEY }));
    await pasteInto(`  ${BOX_KEY}\n`); // outer whitespace is the one thing trimmed
    await userEvent.click(screen.getByRole('button', { name: 'Check and save this key' }));
    expect(await screen.findByText(/SSH key saved as a reference: “web-eu key”\./)).toBeInTheDocument();
    expect(ssh.save).toHaveBeenCalledWith({ scope: 'user', label: 'web-eu key', publicKey: BOX_KEY });
    expect(screen.queryByLabelText('Box public key')).toBeNull(); // the block is replaced by the saved reference
    await confirmDelete();
    await waitFor(() => expect(m.vms.remove).toHaveBeenCalledTimes(1));
    expect(m.boxTemplates.create).toHaveBeenCalledWith(expect.objectContaining({ sshKey: { kind: 'saved', keyId: 'k9' } }));
  });

  it('a key service failure is shown and nothing is referenced; and leaving the field empty saves the template without a key', async () => {
    await openWithUnsavedBoxKey();
    ssh.save.mockRejectedValue(new Error('key store unavailable'));
    await pasteInto(BOX_KEY);
    await userEvent.click(screen.getByRole('button', { name: 'Check and save this key' }));
    expect(await screen.findByText(/Could not save the key: key store unavailable/)).toBeInTheDocument();
    await userEvent.clear(screen.getByLabelText('Box public key'));
    expect(screen.getByRole('button', { name: 'Check and save this key' })).toBeDisabled(); // nothing pasted → nothing to check
    await confirmDelete();
    await waitFor(() => expect(m.boxTemplates.create).toHaveBeenCalledWith(expect.objectContaining({ sshKey: { kind: 'none' } })));
  });

  it('a box with NO recorded key offers no paste block (no key could match)', async () => {
    m.boxOperations.list.mockResolvedValue([]);
    m.vms.disks.mockResolvedValue([dataDisk]);
    m.boxTemplates.list.mockResolvedValue([]);
    ssh.list.mockResolvedValue({ v: 1, canManageOrg: false, org: [], personal: [] });
    render1(<DeleteBoxCard vm={vm({ sshKeys: { assigned: [] } })} onDeleted={vi.fn()} />);
    await openDialog();
    await userEvent.click(screen.getByRole('checkbox', { name: /Save this box’s settings as a template/ }));
    expect(await screen.findByText(/None of your saved SSH keys matches this box’s keys/)).toBeInTheDocument();
    expect(screen.queryByLabelText('Box public key')).toBeNull();
  });
});
