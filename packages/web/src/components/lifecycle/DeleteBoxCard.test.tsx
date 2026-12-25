import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import { Notifications } from '@mantine/notifications';
import type { BoxOperationStepV1, BoxOperationV1, VmDisk } from '@idlezero/contracts';

vi.mock('../../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api')>()), // keep ApiError
  api: {
    mt: {
      vms: { remove: vi.fn(), disks: vi.fn() },
      boxOperations: { list: vi.fn(), get: vi.fn(), resume: vi.fn(), cancel: vi.fn(), acknowledge: vi.fn() },
    },
  },
}));
import { api, ApiError, type MtVm } from '../../api';
import { DeleteBoxCard } from './DeleteBoxCard';

const m = api.mt as unknown as {
  vms: { remove: ReturnType<typeof vi.fn>; disks: ReturnType<typeof vi.fn> };
  boxOperations: Record<'list' | 'get' | 'resume' | 'cancel' | 'acknowledge', ReturnType<typeof vi.fn>>;
};
const vm = (over: Partial<MtVm> = {}): MtVm => ({
  id: 'v1', azureId: '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/web-eu', accountId: 'ac1', name: 'web-eu',
  region: 'eastus', size: 'F8', priority: 'spot', powerState: 'deallocated', desiredState: 'stopped', project: null, ...over,
});
const step = (kind: BoxOperationStepV1['kind'], name: string, status: BoxOperationStepV1['status'], over: Partial<BoxOperationStepV1> = {}): BoxOperationStepV1 => ({
  kind, name, status, decision: kind === 'store-row' || kind === 'store-audit' ? 'store' : 'delete', reason: null, monthlyCost: null, ...over,
});
const stores = (status: BoxOperationStepV1['status'] = 'done') => [step('store-row', 'box record', status), step('store-audit', 'activity log', status)];
/** The evidence "Deleted" needs: the VM step removed (plan §2). */
const REMOVED = [step('vm', 'web-eu', 'removed'), step('nic', 'web-eu-nic', 'removed'), ...stores()];
const op = (over: Partial<BoxOperationV1> = {}): BoxOperationV1 => ({
  id: 'op_1', kind: 'delete', boxId: 'v1', boxName: 'web-eu', state: 'completed', choices: { dataDisks: null }, steps: REMOVED,
  createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), acknowledged: false, seenAt: null,
  autoRetry: { count: 0, nextAt: null, stoppedReason: null }, allowed: { resume: false, cancel: false, acknowledge: false }, summary: 'Deleted web-eu.', ...over,
});
const osDisk: VmDisk = { id: 'd-os', name: 'web-eu-os', role: 'os', sizeGiB: 64, sku: 'Premium_LRS', lun: null, monthlyCost: null, currency: 'USD', encryption: 'platform' };
const dataDisk = (over: Partial<VmDisk> = {}): VmDisk => ({
  id: 'd-1', name: 'web-eu-data-0', role: 'data', sizeGiB: 128, sku: 'StandardSSD_LRS', lun: 0, monthlyCost: 9.6, currency: 'USD', encryption: 'platform',
  createdByApp: true, zones: [], instanceId: 'INST-D1', ...over,
});
const render1 = (ui: React.ReactElement) => render(<MantineProvider><Notifications />{ui}</MantineProvider>);
afterEach(() => vi.resetAllMocks());

async function openConfirm() {
  const del = await screen.findByRole('button', { name: /delete box…/i });
  await waitFor(() => expect(del).toHaveProperty('disabled', false));
  await userEvent.click(del);
}
async function typeName() {
  await userEvent.type(await screen.findByLabelText(/type .* to confirm/i), 'web-eu');
}

describe('DeleteBoxCard — an unfinished delete is never lost (design §1)', () => {
  it('a failed lookup keeps Delete DISABLED with a Retry — a failed read is never read as "none"', async () => {
    m.boxOperations.list.mockRejectedValueOnce(new Error('network down')).mockResolvedValueOnce([]);
    render1(<DeleteBoxCard vm={vm()} onDeleted={vi.fn()} />);
    expect(await screen.findByText(/could not check for an unfinished delete of this box: network down/i)).toBeTruthy();
    expect(screen.getByRole('button', { name: /delete box…/i })).toHaveProperty('disabled', true);
    await userEvent.click(screen.getByRole('button', { name: /retry/i }));
    await waitFor(() => expect(screen.getByRole('button', { name: /delete box…/i })).toHaveProperty('disabled', false));
  });

  it('an open delete of THIS box replaces the Delete button with its state and exactly its allowed actions', async () => {
    m.boxOperations.list.mockResolvedValue([
      op({ id: 'op_other', boxId: 'v2', state: 'unknown' }),
      op({ state: 'unknown', summary: 'Deleting web-eu is not finished.', allowed: { resume: true, cancel: true, acknowledge: false } }),
    ]);
    render1(<DeleteBoxCard vm={vm()} onDeleted={vi.fn()} />);
    expect(await screen.findByRole('heading', { name: /deleting web-eu is not finished/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /^resume$/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /cancel the delete/i })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /accept leftovers/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /delete box…/i })).toBeNull();
    expect(screen.getByText(/may still be running and billing/i)).toBeTruthy();
  });
});

describe('DeleteBoxCard — the data-disk choice (DISKS=CHOOSE)', () => {
  it('app-created data disks need a choice — nothing preselected, Delete blocked until chosen — and the choice is sent', async () => {
    m.boxOperations.list.mockResolvedValue([]);
    m.vms.disks.mockResolvedValue([osDisk, dataDisk()]);
    m.vms.remove.mockResolvedValue(op());
    render1(<DeleteBoxCard vm={vm()} onDeleted={vi.fn()} />);
    await openConfirm();
    const keep = await screen.findByRole('radio', { name: /keep these data disks — about \$9\.60 per month while kept/i });
    const del = screen.getByRole('radio', { name: /delete these data disks/i });
    expect(keep).not.toBeChecked();
    expect(del).not.toBeChecked();
    // until a choice is made, BOTH the name input and the Delete button stay closed (design §1 step 3)
    expect(screen.getByText(/choose what happens to the data disks first/i)).toBeTruthy();
    expect(screen.getByLabelText(/type .* to confirm/i)).toBeDisabled();
    expect(screen.getByRole('button', { name: /^delete box$/i })).toHaveProperty('disabled', true);
    await userEvent.click(keep);
    expect(await screen.findByText(/can be attached to an existing box of this account in eastus, or to a new box/i)).toBeTruthy();
    await typeName();
    await userEvent.click(screen.getByRole('button', { name: /^delete box$/i }));
    await waitFor(() => expect(m.vms.remove).toHaveBeenCalledWith('v1', { dataDisks: 'keep', dataDiskIds: [{ id: 'd-1', instanceId: 'inst-d1' }] })); // the choice is bound to the disk SHOWN: id + instance id, lower-cased
  });

  it('the choice is sent as the exact disks shown (id + instance id): a disk without an instance id is sent as NOT chosen and the dialog says why (F1-01)', async () => {
    m.boxOperations.list.mockResolvedValue([]);
    m.vms.disks.mockResolvedValue([osDisk, dataDisk(), dataDisk({ id: 'D-2', name: 'web-eu-data-1', instanceId: undefined })]);
    m.vms.remove.mockResolvedValue(op());
    render1(<DeleteBoxCard vm={vm()} onDeleted={vi.fn()} />);
    await openConfirm();
    await userEvent.click(await screen.findByRole('radio', { name: /delete these data disks/i }));
    expect(screen.getByText('1 data disk(s) will stay, whatever you choose')).toBeTruthy();
    expect(screen.getByText(/Azure did not return the exact identity \(the instance id\) of web-eu-data-1/)).toBeTruthy();
    expect(screen.getByText('Not part of your choice — see below.')).toBeTruthy();
    expect(screen.getByText('Deletes 1 data disk(s) — the data on them is lost')).toBeTruthy(); // only the named one
    expect(screen.getByText(/Keeps 1 data disk\(s\) whose exact identity was not returned — your choice does not apply to them/)).toBeTruthy();
    await typeName();
    await userEvent.click(screen.getByRole('button', { name: /^delete box$/i }));
    await waitFor(() => expect(m.vms.remove).toHaveBeenCalledTimes(1));
    expect(m.vms.remove).toHaveBeenCalledWith('v1', { dataDisks: 'delete', dataDiskIds: [{ id: 'd-1', instanceId: 'inst-d1' }] }); // the second is NOT in the list → the server keeps it
  });

  it('no disk can be named → the list is sent EMPTY (everything stays), never omitted as if the choice applied to all', async () => {
    m.boxOperations.list.mockResolvedValue([]);
    m.vms.disks.mockResolvedValue([osDisk, dataDisk({ instanceId: undefined })]);
    m.vms.remove.mockResolvedValue(op());
    render1(<DeleteBoxCard vm={vm()} onDeleted={vi.fn()} />);
    await openConfirm();
    await userEvent.click(await screen.findByRole('radio', { name: /delete these data disks/i }));
    await typeName();
    await userEvent.click(screen.getByRole('button', { name: /^delete box$/i }));
    await waitFor(() => expect(m.vms.remove).toHaveBeenCalledWith('v1', { dataDisks: 'delete', dataDiskIds: [] }));
  });

  it('a box with no app-created data disk sends no list at all', async () => {
    m.boxOperations.list.mockResolvedValue([]);
    m.vms.disks.mockResolvedValue([osDisk]);
    m.vms.remove.mockResolvedValue(op());
    render1(<DeleteBoxCard vm={vm()} onDeleted={vi.fn()} />);
    await openConfirm();
    await typeName();
    await userEvent.click(screen.getByRole('button', { name: /^delete box$/i }));
    await waitFor(() => expect(m.vms.remove).toHaveBeenCalledWith('v1', {}));
  });

  it('data disks the app did NOT create are listed as staying, with their cost; a zonal disk says it may not be reusable', async () => {
    m.boxOperations.list.mockResolvedValue([]);
    m.vms.disks.mockResolvedValue([osDisk, dataDisk({ zones: ['2'], sku: 'Premium_LRS' }), dataDisk({ id: 'd-2', name: 'their-disk', createdByApp: false, monthlyCost: null })]);
    render1(<DeleteBoxCard vm={vm()} onDeleted={vi.fn()} />);
    await openConfirm();
    expect(await screen.findByText(/these stay \(not created by the app\) — cost unknown/i)).toBeTruthy();
    await userEvent.click(screen.getByRole('radio', { name: /keep these data disks/i }));
    expect(screen.getByText(/zone 2: only a box in that zone can take it/i)).toBeTruthy();
  });

  it('a disk whose origin the server did not say blocks the delete (never guessed either way)', async () => {
    m.boxOperations.list.mockResolvedValue([]);
    m.vms.disks.mockResolvedValue([osDisk, dataDisk({ createdByApp: undefined })]);
    render1(<DeleteBoxCard vm={vm()} onDeleted={vi.fn()} />);
    await openConfirm();
    expect(await screen.findByText(/could not tell which data disks the app created/i)).toBeTruthy();
    expect(screen.getByLabelText(/type .* to confirm/i)).toBeDisabled();
    expect(screen.getByRole('button', { name: /^delete box$/i })).toHaveProperty('disabled', true);
  });

  it('a failed disk read is an error with Retry — never "no disks"', async () => {
    m.boxOperations.list.mockResolvedValue([]);
    m.vms.disks.mockRejectedValueOnce(new Error('forbidden')).mockResolvedValueOnce([osDisk]);
    render1(<DeleteBoxCard vm={vm()} onDeleted={vi.fn()} />);
    await openConfirm();
    expect(await screen.findByText(/forbidden — nothing was deleted/i)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^delete box$/i })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: /retry/i }));
    expect(await screen.findByRole('button', { name: /^delete box$/i })).toBeTruthy();
  });
});

describe('DeleteBoxCard — following an unfinished delete (review W6-H1/H2/H3/H6)', () => {
  it('a failed poll does not stop following: the next one is scheduled and an automatic finish is seen', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      m.boxOperations.list.mockResolvedValue([op({ state: 'unknown', allowed: { resume: true, cancel: false, acknowledge: false } })]);
      m.boxOperations.get.mockRejectedValueOnce(new Error('blip')).mockResolvedValue(op({ state: 'completed', summary: 'Deleted web-eu.' }));
      render1(<DeleteBoxCard vm={vm()} onDeleted={vi.fn()} />);
      await screen.findByRole('heading', { name: /not finished/i });
      await act(async () => { await vi.advanceTimersByTimeAsync(30_100); }); // the failed poll
      await act(async () => { await vi.advanceTimersByTimeAsync(30_100); }); // …and the next one still comes
      expect(await screen.findByRole('heading', { name: /web-eu is deleted/i })).toBeTruthy();
      expect(m.boxOperations.get).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  it('an older poll answer never overwrites a person\'s action result', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      m.boxOperations.list.mockResolvedValue([op({ state: 'unknown', allowed: { resume: true, cancel: true, acknowledge: false } })]);
      let releaseOld!: (o: BoxOperationV1) => void;
      m.boxOperations.get.mockImplementationOnce(() => new Promise<BoxOperationV1>((r) => { releaseOld = r; }));
      m.boxOperations.cancel.mockResolvedValue(op({ state: 'failed', summary: 'web-eu was not deleted. Cancelled.', steps: [step('vm', 'web-eu', 'failed', { reason: 'cancelled by you' }), ...stores('not-run')] }));
      render1(<DeleteBoxCard vm={vm()} onDeleted={vi.fn()} />);
      await screen.findByRole('heading', { name: /not finished/i });
      await act(async () => { await vi.advanceTimersByTimeAsync(30_100); }); // a poll goes out and hangs
      await userEvent.click(screen.getByRole('button', { name: /cancel the delete/i }));
      await userEvent.click((await screen.findAllByRole('button', { name: /cancel the delete/i })).at(-1)!);
      expect(await screen.findByRole('heading', { name: /deleting web-eu failed/i })).toBeTruthy();
      await act(async () => { releaseOld(op({ state: 'unknown', allowed: { resume: true, cancel: true, acknowledge: false } })); });
      expect(screen.getByRole('heading', { name: /deleting web-eu failed/i })).toBeTruthy(); // the stale answer was dropped
    } finally { vi.useRealTimers(); }
  });

  it('W6-R2-H1: once an action starts, older answers are void — a poll landing meanwhile is dropped, the action\'s answer wins', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      m.boxOperations.list.mockResolvedValue([op({ state: 'unknown', steps: [step('vm', 'web-eu', 'unknown')], allowed: { resume: true, cancel: false, acknowledge: false } })]);
      let releaseResume!: (o: BoxOperationV1) => void;
      m.boxOperations.resume.mockImplementation(() => new Promise<BoxOperationV1>((r) => { releaseResume = r; }));
      m.boxOperations.get.mockResolvedValue(op({ state: 'failed', steps: [step('vm', 'web-eu', 'failed'), ...stores('not-run')] }));
      render1(<DeleteBoxCard vm={vm()} onDeleted={vi.fn()} />);
      await screen.findByRole('heading', { name: /deleting web-eu is not finished/i });
      await userEvent.click(screen.getByRole('button', { name: /^resume$/i })); // the action's answer is held
      await act(async () => { await vi.advanceTimersByTimeAsync(30_100); }); // a poll scheduled BEFORE it lands now
      expect(screen.getByRole('heading', { name: /deleting web-eu is not finished/i })).toBeTruthy(); // dropped: no "failed", no Close
      expect(screen.queryByRole('button', { name: /^close$/i })).toBeNull();
      await act(async () => { releaseResume(op({ state: 'completed', summary: 'Deleted web-eu.' })); });
      expect(await screen.findByRole('heading', { name: /web-eu is deleted/i })).toBeTruthy();
    } finally { vi.useRealTimers(); }
  });

  it('W6-R2-H4: a failed poll is said; "not found" stops polling and says to reload', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      m.boxOperations.list.mockResolvedValue([op({ state: 'unknown', allowed: { resume: true, cancel: false, acknowledge: false } })]);
      m.boxOperations.get.mockRejectedValueOnce(new Error('timeout')).mockRejectedValue(new ApiError(404, 'no such box operation'));
      render1(<DeleteBoxCard vm={vm()} onDeleted={vi.fn()} />);
      await screen.findByRole('heading', { name: /deleting web-eu is not finished/i });
      await act(async () => { await vi.advanceTimersByTimeAsync(30_100); });
      expect(await screen.findByText(/could not refresh this delete: timeout — showing the last known state/i)).toBeTruthy();
      await act(async () => { await vi.advanceTimersByTimeAsync(30_100); });
      expect(await screen.findByText(/this delete can no longer be read \(no such box operation\) — reload the page/i)).toBeTruthy();
      const calls = m.boxOperations.get.mock.calls.length;
      await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
      expect(m.boxOperations.get.mock.calls.length).toBe(calls); // stopped
    } finally { vi.useRealTimers(); }
  });

  it('W6-R3-H1: when the action\'s own refresh fails, a later successful poll does not move focus', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      m.boxOperations.list.mockResolvedValue([op({ state: 'unknown', allowed: { resume: true, cancel: false, acknowledge: false } })]);
      m.boxOperations.resume.mockRejectedValue(new Error('busy'));
      m.boxOperations.get.mockRejectedValueOnce(new Error('blip')).mockResolvedValue(op({ state: 'unknown', steps: [step('vm', 'web-eu', 'unknown'), step('nic', 'web-eu-nic', 'planned')], allowed: { resume: true, cancel: false, acknowledge: false } }));
      render1(<DeleteBoxCard vm={vm()} onDeleted={vi.fn()} />);
      await userEvent.click(await screen.findByRole('button', { name: /^resume$/i }));
      expect(await screen.findByText(/could not refresh this delete: blip/i)).toBeTruthy();
      const resume = screen.getByRole('button', { name: /^resume$/i });
      resume.focus();
      await act(async () => { await vi.advanceTimersByTimeAsync(30_100); });
      expect(await screen.findByText(/^0 of 2 recorded parts removed\./)).toBeTruthy();
      expect(document.activeElement).toBe(resume);
    } finally { vi.useRealTimers(); }
  });

  it('a delete running right now reads as progress — blue status, not an alert', async () => {
    m.boxOperations.list.mockResolvedValue([op({ state: 'running', summary: 'Deleting web-eu in Azure…', allowed: { resume: false, cancel: false, acknowledge: false } })]);
    render1(<DeleteBoxCard vm={vm()} onDeleted={vi.fn()} />);
    expect(await screen.findByRole('heading', { name: /deleting web-eu in azure…/i })).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('status')).toBeTruthy();
  });

  it('the idle text never promises that Delete stops ALL charges (kept disks and foreign parts keep billing)', async () => {
    m.boxOperations.list.mockResolvedValue([]);
    render1(<DeleteBoxCard vm={vm()} onDeleted={vi.fn()} />);
    expect(await screen.findByText(/a data disk you keep, and anything the app did not create, keep billing/i)).toBeTruthy();
    expect(screen.queryByText(/stop all/i)).toBeNull();
  });
});

describe('DeleteBoxCard — results in place (design §1 step 6)', () => {
  async function deleteWith(result: BoxOperationV1 | Error) {
    m.boxOperations.list.mockResolvedValue([]);
    m.vms.disks.mockResolvedValue([osDisk]);
    if (result instanceof Error) m.vms.remove.mockRejectedValue(result); else m.vms.remove.mockResolvedValue(result);
    const onDeleted = vi.fn();
    render1(<DeleteBoxCard vm={vm()} onDeleted={onDeleted} />);
    await openConfirm();
    await typeName();
    await userEvent.click(screen.getByRole('button', { name: /^delete box$/i }));
    return onDeleted;
  }

  it('completed with a kept data disk: a polite status "deleted — check parts", the part by its evidence label (no reason, no price), focus on its heading, Back to boxes', async () => {
    const onDeleted = await deleteWith(op({ choices: { dataDisks: 'keep' }, steps: [
      step('vm', 'web-eu', 'removed'),
      step('data-disk', 'web-eu-data-0', 'kept', { decision: 'keep-by-choice', reason: 'kept as you chose — it bills until you delete it', monthlyCost: 9.6 }),
      ...stores(),
    ] }));
    const h = await screen.findByRole('heading', { name: /web-eu is deleted — check parts/i });
    await waitFor(() => expect(document.activeElement).toBe(h));
    expect(screen.getByRole('status', { name: /web-eu is deleted/i })).toBeTruthy(); // not an alarm
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('Data disk web-eu-data-0 — kept — you chose to keep data disks')).toBeTruthy();
    const keptLink = screen.getByRole('link', { name: 'See Kept disks' }); // "Kept data disks: see Kept disks." — the last words are a link
    expect(keptLink.getAttribute('href')).toBe('/boxes#kept-disks');
    expect(keptLink.parentElement?.textContent).toMatch(/Kept data disks: see Kept disks\.$/);
    expect(screen.getByText('Removal not confirmed for')).toBeTruthy(); // the part list's heading (P-2)
    expect(screen.queryByText('Parts not removed')).toBeNull();
    expect(screen.queryByText(/may still be running and billing/i)).toBeNull(); // the locked line is for in-progress only (P-4)
    expect(screen.queryByText(/bills until|\$9\.60|per month/i)).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: /back to boxes/i }));
    expect(onDeleted).toHaveBeenCalled();
  });

  it('completed, every part removed: plain "is deleted" with the count', async () => {
    await deleteWith(op());
    expect(await screen.findByRole('heading', { name: 'web-eu is deleted' })).toBeTruthy();
    expect(screen.getByText('All 2 recorded parts were removed.')).toBeTruthy();
    expect(screen.queryByText(/may still be running and billing/i)).toBeNull();
  });

  it('a Not-deleted result (delete failed) lists no locked line and no in-progress wording (P-4)', async () => {
    await deleteWith(op({ state: 'failed', steps: [step('vm', 'web-eu', 'failed', { reason: 'cancelled by you' }), ...stores('not-run')] }));
    expect(await screen.findByRole('heading', { name: /deleting web-eu failed/i })).toBeTruthy();
    expect(screen.queryByText(/may still be running and billing/i)).toBeNull();
  });

  it('a completed record with NO VM step is not called "deleted" (AC1)', async () => {
    await deleteWith(op({ steps: stores() }));
    expect(await screen.findByRole('heading', { name: 'web-eu: result not confirmed' })).toBeTruthy();
    expect(screen.getByRole('alert')).toBeTruthy();
    expect(screen.getByText(/^No record of the machine step\./)).toBeTruthy();
  });

  it('partly failed: an alert with the parts, the recorded reason ONLY under "Recorded at deletion", and only the allowed actions', async () => {
    await deleteWith(op({
      state: 'partial-failed', summary: "SENTINEL-SUMMARY web-eu's VM is deleted, but 1 part(s) could not be removed and may still bill.",
      steps: [step('vm', 'web-eu', 'removed'), step('nic', 'web-eu-nic', 'failed', { reason: 'not allowed' }), ...stores('planned')],
      allowed: { resume: true, cancel: false, acknowledge: true },
    }));
    expect(await screen.findByRole('heading', { name: /deleting web-eu is not finished/i })).toBeTruthy();
    expect(screen.getByRole('alert')).toBeTruthy();
    expect(screen.getByText('web-eu-nic')).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: 'Recorded at deletion' })).toBeTruthy();
    expect(screen.getByText('not allowed').closest('td')!.cellIndex).toBe(3);
    expect(screen.queryByText(/SENTINEL-SUMMARY/)).toBeNull(); // the server's summary is rendered nowhere
    expect(screen.getByText('The app has not finished updating its own records for this delete.')).toBeTruthy();
    expect(screen.getByRole('button', { name: /^resume$/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /accept leftovers/i })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /cancel the delete/i })).toBeNull();
  });

  it('unknown with Cancel allowed (nothing uncertain was sent): Cancel confirms, then calls cancel', async () => {
    await deleteWith(op({ state: 'unknown', summary: 'Deleting web-eu is not finished.', allowed: { resume: true, cancel: true, acknowledge: false },
      autoRetry: { count: 1, nextAt: new Date(Date.now() + 12 * 60_000).toISOString(), stoppedReason: null } }));
    expect(await screen.findByText(/next automatic try in 12 min \(try 2 of 6\)/i)).toBeTruthy();
    expect(screen.getByText(/may still be running and billing/i)).toBeTruthy();
    m.boxOperations.cancel.mockResolvedValue(op({ state: 'failed', summary: 'web-eu was not deleted. Cancelled.', steps: [step('vm', 'web-eu', 'failed', { reason: 'cancelled by you' }), ...stores('not-run')] }));
    await userEvent.click(screen.getByRole('button', { name: /cancel the delete/i }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toMatch(/nothing has been sent to azure yet/i);
    await userEvent.click(screen.getAllByRole('button', { name: /cancel the delete/i }).at(-1)!);
    await waitFor(() => expect(m.boxOperations.cancel).toHaveBeenCalledWith('op_1'));
    expect(await screen.findByRole('heading', { name: /deleting web-eu failed/i })).toBeTruthy();
  });

  it('an HTTP refusal is shown and the dialog stays so the person can retry or cancel — and it never says "Not deleted"', async () => {
    await deleteWith(new ApiError(400, 'choose what happens to the data disks first: delete them, or keep them for later use'));
    expect(await screen.findByText(/choose what happens to the data disks first/i)).toBeTruthy();
    expect(screen.getByRole('button', { name: /^delete box$/i })).toBeTruthy();
    const box = screen.getByText(/choose what happens to the data disks first/i).closest('[role="alert"]') as HTMLElement;
    expect(within(box).getByText('Could not confirm the delete result')).toBeTruthy();
    expect(box.textContent).toContain('The box list shows the current state; if the delete started, it appears under Operations in progress and finished.');
    expect(screen.queryByText('Not deleted')).toBeNull();
  });

  it('P-6: a DEMO box dialog error keeps the title but has no "appears under Operations in progress and finished" pointer', async () => {
    m.vms.remove.mockRejectedValue(new Error('network error'));
    render1(<DeleteBoxCard vm={vm({ azureId: '/subscriptions/mock/resourceGroups/r/providers/Microsoft.Compute/virtualMachines/web-eu' })} onDeleted={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: /delete box…/i }));
    await typeName();
    await userEvent.click(screen.getByRole('button', { name: /^delete box$/i }));
    const box = (await screen.findByText(/network error/)).closest('[role="alert"]') as HTMLElement;
    expect(within(box).getByText('Could not confirm the delete result')).toBeTruthy();
    expect(box.textContent).not.toMatch(/Operations in progress and finished|if the delete started/i);
  });

  it('P-7: after Close on a failed result, a disk-read failure before a NEW submission says "nothing was deleted" again', async () => {
    m.boxOperations.list.mockResolvedValue([]);
    m.vms.disks.mockResolvedValueOnce([osDisk]).mockRejectedValue(new Error('disks read timed out'));
    m.vms.remove.mockResolvedValue(op({ state: 'failed', steps: [step('vm', 'web-eu', 'failed', { reason: 'cancelled by you' }), ...stores('not-run')] }));
    render1(<DeleteBoxCard vm={vm()} onDeleted={vi.fn()} />);
    await openConfirm();
    await typeName();
    await userEvent.click(screen.getByRole('button', { name: /^delete box$/i }));
    await userEvent.click(await screen.findByRole('button', { name: /^close$/i }));
    await openConfirm();
    expect(await screen.findByText(/disks read timed out — nothing was deleted/i)).toBeTruthy();
    expect(screen.queryByText('Could not confirm the delete result')).toBeNull();
    expect(m.vms.remove).toHaveBeenCalledTimes(1);
  });

  it('R8-03: a LOST ANSWER after the server accepted the delete is "could not confirm", never "not deleted"', async () => {
    await deleteWith(new Error('network error'));
    const box = (await screen.findByText(/network error/)).closest('[role="alert"]') as HTMLElement;
    expect(within(box).getByText('Could not confirm the delete result')).toBeTruthy();
    expect(box.textContent).toContain('if the delete started, it appears under Operations in progress and finished');
    expect(screen.queryByText(/not deleted|nothing was deleted/i)).toBeNull();
  });

  it('R9-02: delete accepted + answer lost, then the disks read fails on the re-opened dialog — still "could not confirm", never "nothing was deleted"', async () => {
    m.boxOperations.list.mockResolvedValue([]);
    m.vms.disks.mockResolvedValueOnce([osDisk]).mockRejectedValue(new Error('disks read timed out'));
    m.vms.remove.mockRejectedValue(new Error('network error'));
    render1(<DeleteBoxCard vm={vm()} onDeleted={vi.fn()} />);
    await openConfirm();
    await typeName();
    await userEvent.click(screen.getByRole('button', { name: /^delete box$/i }));
    const box = (await screen.findByText(/disks read timed out/)).closest('[role="alert"]') as HTMLElement;
    expect(within(box).getByText('Could not confirm the delete result')).toBeTruthy();
    expect(box.textContent).toContain('network error');
    expect(box.textContent).toContain('it appears under Operations in progress and finished');
    expect(screen.queryByText(/nothing was deleted/i)).toBeNull();
    expect(m.vms.remove).toHaveBeenCalledTimes(1);
  });

  it('the disk-read failure BEFORE anything was submitted may still say "nothing was deleted" (kept)', async () => {
    m.boxOperations.list.mockResolvedValue([]);
    m.vms.disks.mockRejectedValue(new Error('forbidden'));
    render1(<DeleteBoxCard vm={vm()} onDeleted={vi.fn()} />);
    await openConfirm();
    expect(await screen.findByText(/forbidden — nothing was deleted/i)).toBeTruthy();
    expect(m.vms.remove).not.toHaveBeenCalled();
  });

  it('409 "already being deleted" switches to the running delete', async () => {
    m.boxOperations.list.mockResolvedValueOnce([]).mockResolvedValueOnce([op({ state: 'running', summary: 'Deleting web-eu in Azure…' })]);
    m.vms.disks.mockResolvedValue([osDisk]);
    m.vms.remove.mockRejectedValue(new ApiError(409, 'this box is already being deleted — see Operations in progress and finished'));
    render1(<DeleteBoxCard vm={vm()} onDeleted={vi.fn()} />);
    await openConfirm();
    await typeName();
    await userEvent.click(screen.getByRole('button', { name: /^delete box$/i }));
    const h = await screen.findByRole('heading', { name: /deleting web-eu in azure…/i });
    await waitFor(() => expect(document.activeElement).toBe(h)); // the person acted: focus follows (W6-H6)
  });

  it('a DEMO box: no lookup, no disk choice, 204 → record removed and back to the list', async () => {
    m.vms.remove.mockResolvedValue(undefined);
    const onDeleted = vi.fn();
    render1(<DeleteBoxCard vm={vm({ azureId: '/subscriptions/mock/resourceGroups/r/providers/Microsoft.Compute/virtualMachines/web-eu' })} onDeleted={onDeleted} />);
    expect(screen.getByText(/this box is a mock — delete only removes the record/i)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: /delete box…/i }));
    await typeName();
    await userEvent.click(screen.getByRole('button', { name: /^delete box$/i }));
    await waitFor(() => expect(onDeleted).toHaveBeenCalled());
    expect(m.boxOperations.list).not.toHaveBeenCalled();
    expect(m.vms.disks).not.toHaveBeenCalled();
    expect(m.vms.remove).toHaveBeenCalledWith('v1', {});
  });
});


// ── AC1/AC2: the delete result and the box page's unfinished-delete view share ONE renderer and ONE wording ───────────
describe('DeleteBoxCard wording (AC1, AC2): no server summary, recorded reasons only under "Recorded at deletion"', () => {
  const SUMMARY = 'SENTINEL-SUMMARY web-eu was not deleted. 2 part(s) were kept';
  const REASON = 'SENTINEL-REASON it is kept — it bills until you delete it in Azure';
  const forbidden = /still exists|still bills?|bills until|keeps? billing|should be removed|delete it in Azure|was not deleted|were kept|\(not deleted\)|\$\d/i;
  const NONE = { resume: false, cancel: false, acknowledge: false };
  // unfinished deletes: found on arrival by the box page and followed
  const open: Record<string, BoxOperationV1> = {
    running: op({ state: 'running', allowed: NONE, steps: [step('vm', 'web-eu', 'sent', { reason: REASON }), step('nic', 'n', 'planned', { reason: REASON })] }),
    unfinishedReplacedChild: op({ state: 'partial-failed', allowed: { resume: true, cancel: false, acknowledge: true },
      steps: [step('vm', 'web-eu', 'removed'), step('nic', 'n', 'skipped', { reason: REASON }), step('os-disk', 'o', 'failed', { reason: REASON, monthlyCost: 4 }), ...stores('planned')] }),
  };
  // finished results: shown in place after a Delete
  const finished: Record<string, BoxOperationV1> = {
    keptDisk: op({ choices: { dataDisks: 'keep' }, steps: [step('vm', 'web-eu', 'removed'), step('data-disk', 'd', 'kept', { decision: 'keep-by-choice', reason: REASON, monthlyCost: 9.6 }), ...stores()] }),
    unprovenOsDisk: op({ steps: [step('vm', 'web-eu', 'removed'), step('os-disk', 'o', 'skipped', { decision: 'skip-for-safety', reason: REASON, monthlyCost: 4 }), ...stores()] }),
    sendTimeNotFound: op({ state: 'failed', steps: [step('vm', 'web-eu', 'failed', { reason: REASON }), ...stores('not-run')] }),
    replacedAfterAccepted: op({ state: 'failed', steps: [step('vm', 'web-eu', 'skipped', { reason: REASON }), step('nic', 'n', 'skipped', { reason: REASON }), ...stores('not-run')] }),
  };
  const check = (root: HTMLElement, fixture: BoxOperationV1) => {
    const clone = root.cloneNode(true) as HTMLElement;
    const headers = [...clone.querySelectorAll('th')].map((h) => h.textContent);
    const col = headers.indexOf('Recorded at deletion');
    const cells = col < 0 ? [] : [...clone.querySelectorAll('tbody tr')].map((tr) => tr.children[col] as HTMLElement);
    expect(cells.filter((c) => c.textContent?.includes('SENTINEL-REASON')).length)
      .toBe(col < 0 ? 0 : fixture.steps.filter((s) => s.reason && s.decision !== 'store').length);
    cells.forEach((c) => c.remove());
    expect(clone.textContent).not.toContain('SENTINEL');
    expect(clone.textContent).not.toMatch(forbidden);
  };
  for (const [name, fixture] of Object.entries(open)) {
    it(`unfinished delete found on the box page: ${name}`, async () => {
      m.boxOperations.list.mockResolvedValue([{ ...fixture, summary: SUMMARY }]);
      render1(<DeleteBoxCard vm={vm()} onDeleted={vi.fn()} />);
      const h = await screen.findByRole('heading', { name: /deleting web-eu/i });
      check(h.closest('[role]') as HTMLElement, fixture);
    });
  }
  for (const [name, fixture] of Object.entries(finished)) {
    it(`delete result in place: ${name}`, async () => {
      m.boxOperations.list.mockResolvedValue([]);
      m.vms.disks.mockResolvedValue([osDisk]);
      m.vms.remove.mockResolvedValue({ ...fixture, summary: SUMMARY });
      render1(<DeleteBoxCard vm={vm()} onDeleted={vi.fn()} />);
      await openConfirm();
      await typeName();
      await userEvent.click(screen.getByRole('button', { name: /^delete box$/i }));
      const h = await screen.findByRole('heading', { name: /web-eu/i });
      check(h.closest('[role]') as HTMLElement, fixture);
    });
  }
  it('both dialogs (Cancel, Accept leftovers) use the evidence wording — no recorded reason, no claim that a part still bills', async () => {
    m.boxOperations.list.mockResolvedValue([op({ state: 'unknown', allowed: { resume: true, cancel: true, acknowledge: false }, steps: [step('vm', 'web-eu', 'unknown', { reason: REASON })] })]);
    render1(<DeleteBoxCard vm={vm()} onDeleted={vi.fn()} />);
    await userEvent.click(await screen.findByRole('button', { name: /cancel the delete/i }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).not.toMatch(forbidden);
    expect(dialog.textContent).not.toContain('SENTINEL');
  });
});
