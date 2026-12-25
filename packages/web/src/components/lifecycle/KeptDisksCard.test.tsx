import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import { Notifications } from '@mantine/notifications';
import type { KeptDiskStatusV1, KeptDiskV1, KeptDisksViewV1 } from '@idlezero/contracts';

vi.mock('../../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api')>()),
  api: { mt: { disks: { kept: vi.fn(), status: vi.fn(), remove: vi.fn(), releaseHold: vi.fn(), confirmDeleteGone: vi.fn() }, vms: { attachExistingDisk: vi.fn() } } },
}));
import { api, type MtVm } from '../../api';
import { KeptDisksCard, MAX_READS, POLL_MS } from './KeptDisksCard';
import { KeptDisksLink } from './BoxOperationView';
import { KEPT_DISKS_EMPTY_LINE } from './rules';

const d = api.mt.disks as unknown as Record<'kept' | 'status' | 'remove' | 'releaseHold' | 'confirmDeleteGone', ReturnType<typeof vi.fn>>;
const attach = (api.mt.vms as unknown as { attachExistingDisk: ReturnType<typeof vi.fn> }).attachExistingDisk;
const ID = '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Compute/disks/data-1';
const disk = (over: Partial<KeptDiskV1> = {}): KeptDiskV1 => ({
  id: ID, name: 'data-1', instanceId: 'u1', accountId: 'ac1', accountName: 'acme', sizeGiB: 64, sku: 'StandardSSD_LRS', region: 'eastus',
  zones: [], monthlyCost: 4.8, currency: 'USD', fromBox: { name: 'old-box', operationId: 'op_7' }, keptSince: '2026-10-01T10:00:00Z', deleting: false, ...over,
});
const view = (disks: KeptDiskV1[], unavailable: KeptDisksViewV1['unavailable'] = []): KeptDisksViewV1 => ({ disks, unavailable });
const box = (over: Partial<MtVm> = {}): MtVm => ({
  id: 'v1', azureId: '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/b1', accountId: 'ac1', name: 'b1',
  region: 'eastus', size: 'F8', priority: 'spot', powerState: 'running', desiredState: 'running', project: null, zones: [], ...over,
});
const status = (state: KeptDiskStatusV1['state'], attachedTo: string | null = null): KeptDiskStatusV1 => ({ state, attachedTo });
const render1 = (vms: MtVm[] = []) => render(<MantineProvider><Notifications /><KeptDisksCard vms={vms} /></MantineProvider>);
afterEach(() => { vi.useRealTimers(); vi.resetAllMocks(); window.history.replaceState({}, '', '/'); });

const row = (name: string) => screen.getByText(name).closest('tr') as HTMLElement;
async function deleteAccepted() {
  d.remove.mockResolvedValue({ state: 'accepted', note: 'Azure accepted the delete but has not confirmed it yet.' });
  await userEvent.click(within(row('data-1')).getByRole('button', { name: /delete…/i }));
  const dialog = await screen.findByRole('dialog');
  await userEvent.type(within(dialog).getByLabelText(/type .* to confirm/i), 'data-1');
  await userEvent.click(within(dialog).getByRole('button', { name: /delete disk/i }));
  await waitFor(() => expect(d.remove).toHaveBeenCalledWith(ID, { confirmName: 'data-1', instanceId: 'u1' }));
}
const tick = () => act(async () => { await vi.advanceTimersByTimeAsync(POLL_MS + 50); });

describe('KeptDisksCard — the list is honest about cost and about what it could not read (design §3)', () => {
  it('total says "at least" with an unknown price and flags unreadable accounts; nulls are said, never guessed', async () => {
    d.kept.mockResolvedValue(view(
      [disk(), disk({ id: `${ID}-2`, name: 'data-2', monthlyCost: null, fromBox: null, keptSince: null, sizeGiB: null, region: null })],
      [{ accountId: 'ac2', accountName: 'other', reason: 'forbidden' }],
    ));
    render1();
    expect(await screen.findByText('Total: at least $4.80 per month (some prices unknown) (some accounts could not be read)')).toBeTruthy();
    expect(screen.getByText('Could not read the disks of other: forbidden')).toBeTruthy();
    const r2 = row('data-2');
    expect(within(r2).getByText(/size unknown/)).toBeTruthy();
    expect(within(r2).getByText(/region unknown/)).toBeTruthy();
    expect(within(r2).queryByText(/from /)).toBeNull();
    expect(within(r2).getByRole('button', { name: /attach to a box/i })).toHaveProperty('disabled', true);
    expect(within(row('data-1')).getByText(/from old-box/)).toBeTruthy();
  });

  it('a disk without an instance id cannot be deleted (the server would refuse), and says why', async () => {
    d.kept.mockResolvedValue(view([disk({ instanceId: null })]));
    render1();
    const del = within((await screen.findByText('data-1')).closest('tr') as HTMLElement).getByRole('button', { name: /delete…/i });
    expect(del).toHaveProperty('disabled', true);
    expect(del.getAttribute('aria-description')).toMatch(/identity/);
  });

  it('a delete Azure confirmed removes the row with a note', async () => {
    d.kept.mockResolvedValue(view([disk()]));
    d.remove.mockResolvedValue({ state: 'deleted', note: 'Azure confirmed the disk is deleted; it no longer bills.' });
    render1();
    await screen.findByText('data-1');
    await userEvent.click(within(row('data-1')).getByRole('button', { name: /delete…/i }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.type(within(dialog).getByLabelText(/type .* to confirm/i), 'data-1');
    await userEvent.click(within(dialog).getByRole('button', { name: /delete disk/i }));
    expect(await screen.findByText('Azure deleted data-1', { selector: 'p' })).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole('cell', { name: /data-1/ })).toBeNull());
  });

  it('a failed delete request says "Could not confirm the delete result" (an unconfirmed result is not "not deleted"), with no box-operation pointer', async () => {
    d.kept.mockResolvedValue(view([disk()]));
    d.remove.mockRejectedValue(new Error('network error'));
    render1();
    await screen.findByText('data-1');
    await userEvent.click(within(row('data-1')).getByRole('button', { name: /delete…/i }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.type(within(dialog).getByLabelText(/type .* to confirm/i), 'data-1');
    await userEvent.click(within(dialog).getByRole('button', { name: /delete disk/i }));
    const box = (await within(dialog).findByText(/network error/)).closest('[role="alert"]') as HTMLElement;
    expect(within(box).getByText('Could not confirm the delete result')).toBeTruthy();
    expect(box.textContent).not.toMatch(/Operations in progress and finished/); // a kept-disk delete creates no box operation
    expect(within(dialog).queryByText('Not deleted')).toBeNull();
  });
});

describe('KeptDisksCard — after an ACCEPTED delete, only Azure\'s word on that instance settles the row', () => {
  it('deleting → gone: "Azure is deleting", actions disabled; then the row goes with a note', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    d.kept.mockResolvedValue(view([disk()]));
    d.status.mockResolvedValueOnce(status('deleting')).mockResolvedValue(status('gone'));
    render1();
    await screen.findByText('data-1');
    await deleteAccepted();
    expect(await screen.findByText('Azure is deleting this disk')).toBeTruthy();
    expect(d.status).toHaveBeenCalledWith(ID, 'u1');
    expect(within(row('data-1')).getByRole('button', { name: /delete…/i })).toHaveProperty('disabled', true);
    await tick();
    expect(await screen.findByText('Azure deleted data-1', { selector: 'p' })).toBeTruthy();
  });

  it('leaving the kept LIST is never announced as deleted: the row stays while Azure still says deleting', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    d.kept.mockResolvedValueOnce(view([disk()])).mockResolvedValue(view([])); // e.g. it was attached, or lost its marker
    d.status.mockResolvedValue(status('deleting'));
    render1();
    await screen.findByText('data-1');
    await deleteAccepted();
    expect(await screen.findByText('Azure is deleting this disk')).toBeTruthy();
    await tick();
    expect(screen.getByText('data-1')).toBeTruthy();
    expect(screen.queryByText(/Azure deleted data-1/)).toBeNull();
  });

  it('a failed status read keeps the row as "Status unknown" — an unreadable account is not deletion', async () => {
    d.kept.mockResolvedValue(view([disk()]));
    d.status.mockRejectedValue(new Error('the account could not be reached'));
    render1();
    await screen.findByText('data-1');
    await deleteAccepted();
    expect(await screen.findByText(/Status unknown — could not read acme: the account could not be reached/)).toBeTruthy();
    expect(screen.queryByText(/Azure deleted/)).toBeNull();
  });

  it('present: "may have failed", reading ends, actions return; attached: it says where and offers no Delete', async () => {
    d.kept.mockResolvedValue(view([disk()]));
    d.status.mockResolvedValueOnce(status('present'));
    render1();
    await screen.findByText('data-1');
    await deleteAccepted();
    expect(await screen.findByText(/still exists and Azure is not reporting a delete in progress — the delete may have failed\. You can try again\./)).toBeTruthy();
    expect(within(row('data-1')).getByRole('button', { name: /delete…/i })).toHaveProperty('disabled', false);
  });

  it('present and attached: said once — it bills as that VM\'s disk — and it leaves the card (never "deleted")', async () => {
    d.kept.mockResolvedValueOnce(view([disk()])).mockResolvedValue(view([])); // attached → no longer a kept disk
    d.status.mockResolvedValueOnce(status('present', '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/vm2'));
    render1();
    await screen.findByText('data-1');
    await deleteAccepted();
    expect(await screen.findByText(/data-1 still exists and is now attached to the VM vm2 — it bills as that VM’s disk\./)).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole('button', { name: /delete…/i })).toBeNull());
    expect(screen.queryByText(/Azure deleted/)).toBeNull();
  });

  it('W6-I1: every status read asks about the instance that was DELETED — never a replacement listed later at that address', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    d.kept.mockResolvedValueOnce(view([disk()])).mockResolvedValue(view([disk({ instanceId: 'u-replacement' })]));
    d.status.mockResolvedValue(status('deleting'));
    render1();
    await screen.findByText('data-1');
    await deleteAccepted();
    await waitFor(() => expect(d.status).toHaveBeenCalledTimes(1));
    await tick();
    await waitFor(() => expect(d.status).toHaveBeenCalledTimes(2));
    expect(d.status.mock.calls.map((c) => c[1])).toEqual(['u1', 'u1']);
  });

  it('W6-I2: once Azure says gone, that instance never comes back on the card — a replacement at the address is its own row', async () => {
    d.kept.mockResolvedValueOnce(view([disk()]))
      .mockResolvedValue(view([disk(), disk({ instanceId: 'u-replacement', name: 'data-1' })])); // a lagging list + a new disk
    d.status.mockResolvedValue(status('gone'));
    render1();
    await screen.findByText('data-1');
    await deleteAccepted();
    expect(await screen.findByText('Azure deleted data-1', { selector: 'p' })).toBeTruthy();
    await waitFor(() => expect(screen.getAllByRole('row')).toHaveLength(2)); // header + the replacement only
    expect(within(screen.getAllByRole('row')[1]).getByRole('button', { name: /delete…/i })).toHaveProperty('disabled', false);
  });

  it('W6-I3: a round asks one thing at a time — the second followed disk waits for the first answer', async () => {
    const two = [disk(), disk({ id: `${ID}-2`, name: 'data-2', instanceId: 'u2' })];
    d.kept.mockResolvedValue(view(two));
    d.remove.mockResolvedValue({ state: 'accepted', note: 'accepted' });
    let release!: (s: KeptDiskStatusV1) => void;
    d.status.mockImplementation(() => new Promise<KeptDiskStatusV1>((r) => { release = r; }));
    render1();
    await screen.findByText('data-2');
    for (const n of ['data-1', 'data-2']) {
      await userEvent.click(within(row(n)).getByRole('button', { name: /delete…/i }));
      const dialog = await screen.findByRole('dialog');
      await userEvent.type(within(dialog).getByLabelText(/type .* to confirm/i), n);
      await userEvent.click(within(dialog).getByRole('button', { name: /delete disk/i }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    }
    await waitFor(() => expect(d.status).toHaveBeenCalled());
    const before = d.status.mock.calls.length;
    await new Promise((r) => setTimeout(r, 50));
    expect(d.status.mock.calls.length).toBe(before); // nothing else starts while one read is out
    await act(async () => { release(status('deleting')); });
    await waitFor(() => expect(d.status.mock.calls.length).toBe(before + 1));
  });

  it(`stops after ${MAX_READS} reads with "Still not confirmed", and Refresh restarts the count`, async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    d.kept.mockResolvedValue(view([disk()]));
    d.status.mockResolvedValue(status('deleting'));
    render1();
    await screen.findByText('data-1');
    await deleteAccepted();
    for (let i = 0; i < MAX_READS + 2; i += 1) await tick();
    expect(await screen.findByText(/Still not confirmed — Refresh to check again\./)).toBeTruthy();
    const calls = d.status.mock.calls.length;
    await tick();
    expect(d.status.mock.calls.length).toBe(calls); // stopped
    await userEvent.click(screen.getByRole('button', { name: /^refresh$/i }));
    await waitFor(() => expect(d.status.mock.calls.length).toBeGreaterThan(calls));
    expect(screen.queryByText(/Still not confirmed/)).toBeNull();
  });

  it('an answer that started before the person\'s Refresh is discarded — a slow old "gone" never overwrites the newer read', async () => {
    d.kept.mockResolvedValue(view([disk()]));
    let releaseOld!: (s: KeptDiskStatusV1) => void;
    d.status
      .mockImplementationOnce(() => new Promise<KeptDiskStatusV1>((r) => { releaseOld = r; }))
      .mockResolvedValue(status('deleting'));
    render1();
    await screen.findByText('data-1');
    await deleteAccepted();
    await waitFor(() => expect(d.status).toHaveBeenCalledTimes(1));
    // the person's action happens while the old read is still in flight
    await userEvent.click(screen.getByRole('button', { name: /^refresh$/i }));
    await act(async () => { releaseOld(status('gone')); });
    await waitFor(() => expect(d.status).toHaveBeenCalledTimes(2));
    expect(await screen.findByText('Azure is deleting this disk')).toBeTruthy();
    expect(screen.queryByText(/Azure deleted data-1/)).toBeNull();
  });
});

describe('KeptDisksCard — review round 2 (W6-I-R2-1, W6-I-R2-2)', () => {
  it('a stale round leaves nothing behind: no "attached" note from an answer that started before Refresh', async () => {
    d.kept.mockResolvedValue(view([disk()]));
    let releaseOld!: (s: KeptDiskStatusV1) => void;
    d.status.mockImplementationOnce(() => new Promise<KeptDiskStatusV1>((r) => { releaseOld = r; })).mockResolvedValue(status('deleting'));
    render1();
    await screen.findByText('data-1');
    await deleteAccepted();
    await waitFor(() => expect(d.status).toHaveBeenCalledTimes(1));
    await userEvent.click(screen.getByRole('button', { name: /^refresh$/i }));
    await act(async () => { releaseOld(status('present', '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/vm2')); });
    expect(await screen.findByText('Azure is deleting this disk')).toBeTruthy();
    expect(screen.queryByText(/attached to the VM/)).toBeNull();
    // the stale round stopped at once: it made no list read of its own (first load + the fresh round only)
    expect(d.kept).toHaveBeenCalledTimes(2);
  });

  it('a stale "gone" never hides the row a fresh read still shows', async () => {
    d.kept.mockResolvedValue(view([disk()]));
    let releaseOld!: (s: KeptDiskStatusV1) => void;
    d.status.mockImplementationOnce(() => new Promise<KeptDiskStatusV1>((r) => { releaseOld = r; })).mockResolvedValue(status('present'));
    render1();
    await screen.findByText('data-1');
    await deleteAccepted();
    await waitFor(() => expect(d.status).toHaveBeenCalledTimes(1));
    await userEvent.click(screen.getByRole('button', { name: /^refresh$/i }));
    await act(async () => { releaseOld(status('gone')); });
    expect(await screen.findByText(/the delete may have failed/)).toBeTruthy();
    expect(screen.getByText('data-1')).toBeTruthy();
    expect(screen.queryByText(/Azure deleted data-1/)).toBeNull();
  });

  it('attached, and the list read fails: the row still leaves — no stale "kept" row with live actions', async () => {
    d.kept.mockResolvedValueOnce(view([disk()])).mockRejectedValue(new Error('list down'));
    d.status.mockResolvedValueOnce(status('present', '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/vm2'));
    render1();
    await screen.findByText('data-1');
    await deleteAccepted();
    expect(await screen.findByText(/data-1 still exists and is now attached to the VM vm2/)).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole('button', { name: /delete…/i })).toBeNull());
    expect(screen.getByText(/could not refresh the kept disks: list down/i)).toBeTruthy();
  });
});

describe('KeptDisksCard — attach offers only boxes that can take the disk', () => {
  it('lists only same-account, same-region, placement-fitting real boxes, then attaches', async () => {
    d.kept.mockResolvedValue(view([disk()]));
    attach.mockResolvedValue(undefined);
    render1([box(), box({ id: 'v2', name: 'other-acct', accountId: 'ac9' }), box({ id: 'v3', name: 'zonal', zones: ['1'] }),
      box({ id: 'v4', name: 'deleting', deleting: true }), box({ id: 'v5', name: 'demo', azureId: '/subscriptions/mock/x' })]);
    await screen.findByText('data-1');
    await userEvent.click(within(row('data-1')).getByRole('button', { name: /attach to a box/i }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('textbox', { name: 'Box' }));
    const options = within(dialog).getAllByRole('option').map((o) => o.textContent);
    expect(options).toEqual(['b1 · eastus']);
    await userEvent.click(within(dialog).getByRole('option', { name: 'b1 · eastus' }));
    await userEvent.click(within(dialog).getByRole('button', { name: /^attach$/i }));
    await waitFor(() => expect(attach).toHaveBeenCalledWith('v1', ID));
  });

  it('a zonal disk with no box in its zone says it cannot be reused right now', async () => {
    d.kept.mockResolvedValue(view([disk({ zones: ['1'], sku: 'Premium_LRS' })]));
    render1([box()]);
    await screen.findByText('data-1');
    await userEvent.click(within(row('data-1')).getByRole('button', { name: /attach to a box/i }));
    expect(await screen.findByText(/Only a box in zone 1 of eastus can take this disk, and there is none/)).toBeTruthy();
  });
});

describe('the card is the target of the "see Kept disks" links', () => {
  it('carries the anchor id and keeps its heading reachable (focusable)', async () => {
    d.kept.mockResolvedValue(view([disk()]));
    render1();
    const h = await screen.findByRole('heading', { name: 'Kept disks' });
    expect(h.id).toBe('kept-disks-heading');
    expect(h.getAttribute('tabindex')).toBe('-1');
    expect(h.closest('#kept-disks')).not.toBeNull();
  });

  it('arriving with #kept-disks in the address moves focus to the heading once the card shows, and drops the anchor', async () => {
    window.history.replaceState({}, '', '/#kept-disks');
    d.kept.mockResolvedValue(view([disk()]));
    render1();
    const h = await screen.findByRole('heading', { name: 'Kept disks' });
    await waitFor(() => expect(document.activeElement).toBe(h));
    expect(window.location.hash).toBe('');
  });
  it('arriving with #kept-disks when the list is EMPTY shows a minimal focusable destination, focuses it, and drops the anchor', async () => {
    window.history.replaceState({}, '', '/#kept-disks');
    d.kept.mockResolvedValue(view([]));
    render1();
    const h = await screen.findByRole('heading', { name: 'Kept disks' });
    expect(h.id).toBe('kept-disks-heading');
    expect(h.closest('#kept-disks')).not.toBeNull();
    expect(screen.getByText(KEPT_DISKS_EMPTY_LINE)).toBeTruthy();
    expect(KEPT_DISKS_EMPTY_LINE).toBe('No kept disks right now. A disk that was kept at deletion may since have been attached to a box or deleted.');
    await waitFor(() => expect(document.activeElement).toBe(h));
    expect(window.location.hash).toBe('');
    expect(screen.queryByRole('button', { name: /refresh/i })).toBeNull();
  });

  it('arriving with #kept-disks when the read FAILED anchors the error card with a focusable heading, keeps the error and Retry, and drops the anchor', async () => {
    window.history.replaceState({}, '', '/#kept-disks');
    d.kept.mockRejectedValue(new Error('azure is unreachable'));
    render1();
    const h = await screen.findByRole('heading', { name: 'Kept disks' });
    expect(h.id).toBe('kept-disks-heading');
    expect(h.getAttribute('tabindex')).toBe('-1');
    expect(h.closest('#kept-disks')).not.toBeNull();
    expect(screen.getByText('Could not read the kept disks')).toBeTruthy();
    expect(screen.getByText('azure is unreachable')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(h));
    expect(window.location.hash).toBe('');
  });

  it('the address is NOT consumed while the read is still loading, only once it settles', async () => {
    window.history.replaceState({}, '', '/#kept-disks');
    let finish!: (v: KeptDisksViewV1) => void;
    d.kept.mockReturnValue(new Promise<KeptDisksViewV1>((res) => { finish = res; }));
    render1();
    await act(async () => { await Promise.resolve(); });
    expect(window.location.hash).toBe('#kept-disks');
    expect(screen.queryByRole('heading', { name: 'Kept disks' })).toBeNull();
    await act(async () => { finish(view([])); });
    const h = await screen.findByRole('heading', { name: 'Kept disks' });
    await waitFor(() => expect(document.activeElement).toBe(h));
    expect(window.location.hash).toBe('');
  });

  // review C3-01: navigation EVENTS are separate from the destination's visibility latch
  for (const evt of ['popstate', 'hashchange'] as const) {
    it(`a second ${evt} to #kept-disks after the first was consumed focuses the heading again and drops the anchor again`, async () => {
      window.history.replaceState({}, '', '/#kept-disks');
      d.kept.mockResolvedValue(view([disk()]));
      render(<MantineProvider><Notifications /><KeptDisksCard vms={[]} /><button type="button">elsewhere</button></MantineProvider>);
      const h = await screen.findByRole('heading', { name: 'Kept disks' });
      await waitFor(() => expect(document.activeElement).toBe(h));
      expect(window.location.hash).toBe('');
      const other = screen.getByRole('button', { name: 'elsewhere' });
      other.focus();
      expect(document.activeElement).toBe(other);
      window.history.pushState({}, '', '/#kept-disks');
      await act(async () => { window.dispatchEvent(evt === 'popstate' ? new PopStateEvent('popstate') : new HashChangeEvent('hashchange')); });
      await waitFor(() => expect(document.activeElement).toBe(h));
      expect(window.location.hash).toBe('');
    });
  }

  it('a later poll that changes the list does NOT take focus from the control the person is using', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    window.history.replaceState({}, '', '/#kept-disks');
    const second = disk({ id: `${ID}-2`, name: 'data-2' });
    d.kept.mockResolvedValueOnce(view([disk(), second])).mockResolvedValue(view([second]));
    d.status.mockResolvedValue(status('deleting'));
    render(<MantineProvider><Notifications /><KeptDisksCard vms={[]} /><button type="button">elsewhere</button></MantineProvider>);
    const h = await screen.findByRole('heading', { name: 'Kept disks' });
    await waitFor(() => expect(document.activeElement).toBe(h));
    expect(window.location.hash).toBe('');
    await deleteAccepted();
    expect(await screen.findByText('Azure is deleting this disk')).toBeTruthy();
    const other = screen.getByRole('button', { name: 'elsewhere' });
    other.focus();
    // a stale request must not be pending: put the hash back WITHOUT any event, as a leftover would be
    window.history.replaceState({}, '', '/#kept-disks');
    const calls = d.kept.mock.calls.length;
    await tick();
    await waitFor(() => expect(d.kept.mock.calls.length).toBeGreaterThan(calls));
    expect(document.activeElement).toBe(other);
    expect(window.location.hash).toBe('#kept-disks');
  });

  it('popstate and hashchange for ONE navigation focus the heading exactly once', async () => {
    window.history.replaceState({}, '', '/#kept-disks');
    d.kept.mockResolvedValue(view([disk()]));
    render(<MantineProvider><Notifications /><KeptDisksCard vms={[]} /><button type="button">elsewhere</button></MantineProvider>);
    const h = await screen.findByRole('heading', { name: 'Kept disks' });
    await waitFor(() => expect(document.activeElement).toBe(h));
    screen.getByRole('button', { name: 'elsewhere' }).focus();
    const focus = vi.spyOn(h, 'focus');
    window.history.pushState({}, '', '/#kept-disks');
    await act(async () => {
      window.dispatchEvent(new PopStateEvent('popstate'));
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    await waitFor(() => expect(document.activeElement).toBe(h));
    expect(focus).toHaveBeenCalledTimes(1);
    expect(window.location.hash).toBe('');
  });

  it('without the hash an empty list still renders nothing (the card stays hidden)', async () => {
    d.kept.mockResolvedValue(view([]));
    const { container } = render1();
    await waitFor(() => expect(d.kept).toHaveBeenCalled());
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByRole('heading', { name: 'Kept disks' })).toBeNull();
    expect(container.querySelector('#kept-disks')).toBeNull();
  });

  it('a same-page "see Kept disks" click while the card is empty and hidden makes the empty destination appear and take focus', async () => {
    d.kept.mockResolvedValue(view([]));
    render(<MantineProvider><Notifications /><KeptDisksLink /><KeptDisksCard vms={[]} /></MantineProvider>);
    await waitFor(() => expect(d.kept).toHaveBeenCalled());
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByRole('heading', { name: 'Kept disks' })).toBeNull();
    await userEvent.click(screen.getByRole('link', { name: 'See Kept disks' }));
    const h = await screen.findByRole('heading', { name: 'Kept disks' });
    expect(screen.getByText(KEPT_DISKS_EMPTY_LINE)).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(h));
    expect(window.location.hash).toBe('');
  });
});

describe('KeptDisksCard — a disk another operation holds (REQ-BOX-TEMPLATE, design §3.2 / AC12)', () => {
  it('says "held by <purpose> since <time>" in the status and waits: Attach and Delete are off with the reason', async () => {
    d.kept.mockResolvedValue(view([disk({ heldBy: { purpose: 'create', since: '2026-10-27T20:40:00Z' } })]));
    render1([box()]);
    await screen.findByText('data-1');
    const r = row('data-1');
    expect(within(r).getByText(/kept — held by a box that is being created with it since 27 Oct 2026/)).toBeTruthy();
    const attachBtn = within(r).getByRole('button', { name: /attach to a box…/i });
    const deleteBtn = within(r).getByRole('button', { name: /delete…/i });
    expect(attachBtn).toBeDisabled();
    expect(deleteBtn).toBeDisabled();
    expect(attachBtn.getAttribute('title')).toMatch(/held by a box that is being created with it since .* it can be attached or deleted once that finishes/);
    expect(deleteBtn.getAttribute('title')).toMatch(/once that finishes/);
  });

  it.each([['attach', /an attach to a box/], ['delete', /a delete of the disk/]] as const)('the %s purpose is said in plain words', async (purpose, words) => {
    d.kept.mockResolvedValue(view([disk({ heldBy: { purpose, since: '2026-10-27T20:40:00Z' } })]));
    render1([box()]);
    await screen.findByText('data-1');
    expect(within(row('data-1')).getByText(words)).toBeTruthy();
  });

  it('a disk with no hold (absent or null) keeps both actions, and "kept" stays the whole status', async () => {
    d.kept.mockResolvedValue(view([disk(), disk({ id: `${ID}-2`, name: 'data-2', heldBy: null })]));
    render1([box()]);
    await screen.findByText('data-2');
    for (const n of ['data-1', 'data-2']) {
      expect(within(row(n)).getByRole('button', { name: /delete…/i })).toBeEnabled();
      expect(within(row(n)).getByText('kept')).toBeTruthy();
    }
  });
});

describe('KeptDisksCard — the way out of a stuck hold (REQ-BOX-TEMPLATE T7, design §3.2 (e))', () => {
  const SINCE = '2026-10-27T20:40:00Z';
  const RESIDUAL = 'If the earlier attach request reached Azure and Azure completes it late, the disk can still end up attached to the box it was aimed at. Nothing is lost and no new charge starts (the disk already bills); the Kept disks card shows where it ended up.';
  const heldRelease = () => disk({ heldBy: { purpose: 'attach', since: SINCE, operatorAction: 'release' } });
  const heldGone = () => disk({ heldBy: { purpose: 'delete', since: SINCE, operatorAction: 'confirm-gone' } });

  it.each([
    ['release', /release this hold/i, /i deleted it in azure/i],
    ['confirm-gone', /i deleted it in azure/i, /release this hold/i],
  ] as const)('operatorAction %s offers exactly its own button, beside the held line (Attach and Delete stay off)', async (action, offered, notOffered) => {
    d.kept.mockResolvedValue(view([disk({ heldBy: { purpose: action === 'release' ? 'attach' : 'delete', since: SINCE, operatorAction: action } })]));
    render1([box()]);
    await screen.findByText('data-1');
    const r = row('data-1');
    expect(within(r).getByRole('button', { name: offered })).toBeEnabled();
    expect(within(r).queryByRole('button', { name: notOffered })).toBeNull();
    expect(within(r).getByText(/kept — held by/)).toBeTruthy();
    expect(within(r).getByRole('button', { name: /attach to a box…/i })).toBeDisabled();
    expect(within(r).getByRole('button', { name: /delete…/i })).toBeDisabled();
  });

  it.each([['absent', undefined], ['null', null]] as const)('operatorAction %s (an ordinary in-flight hold) offers neither button', async (_label, operatorAction) => {
    d.kept.mockResolvedValue(view([disk({ heldBy: { purpose: 'attach', since: SINCE, ...(operatorAction === undefined ? {} : { operatorAction }) } })]));
    render1([box()]);
    await screen.findByText('data-1');
    expect(screen.queryByRole('button', { name: /release this hold/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /i deleted it in azure/i })).toBeNull();
  });

  it('a disk with no hold offers neither button', async () => {
    d.kept.mockResolvedValue(view([disk()]));
    render1([box()]);
    await screen.findByText('data-1');
    expect(screen.queryByRole('button', { name: /release this hold/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /i deleted it in azure/i })).toBeNull();
  });

  it('a disk without an instance id offers neither button (the route needs the instance)', async () => {
    d.kept.mockResolvedValue(view([{ ...heldRelease(), instanceId: null }]));
    render1([box()]);
    await screen.findByText('data-1');
    expect(screen.queryByRole('button', { name: /release this hold/i })).toBeNull();
  });

  it('Release this hold: the dialog states the residual in plain words and the Release button waits for the exact disk name', async () => {
    d.kept.mockResolvedValue(view([heldRelease()]));
    render1([box()]);
    await screen.findByText('data-1');
    await userEvent.click(within(row('data-1')).getByRole('button', { name: /release this hold/i }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/a late attach could still land/i)).toBeTruthy();
    expect(within(dialog).getByText(/aimed at/i)).toBeTruthy();
    expect(within(dialog).getByText(/no new charge starts/i)).toBeTruthy();
    expect(within(dialog).getByText(/no data is lost/i)).toBeTruthy();
    const go = within(dialog).getByRole('button', { name: 'Release hold' });
    expect(go).toBeDisabled();
    await userEvent.type(within(dialog).getByLabelText(/type .* to confirm/i), 'data-');
    expect(go).toBeDisabled();
    await userEvent.type(within(dialog).getByLabelText(/type .* to confirm/i), '1');
    expect(go).toBeEnabled();
    expect(d.releaseHold).not.toHaveBeenCalled();
  });

  it('a release that is accepted re-reads the list (the held line goes), says the audited residual sentence once, and the dialog closes', async () => {
    d.kept.mockResolvedValueOnce(view([heldRelease()])).mockResolvedValue(view([disk()]));
    d.releaseHold.mockResolvedValue({ released: true, residual: RESIDUAL });
    render1([box()]);
    await screen.findByText('data-1');
    await userEvent.click(within(row('data-1')).getByRole('button', { name: /release this hold/i }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.type(within(dialog).getByLabelText(/type .* to confirm/i), 'data-1');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Release hold' }));
    await waitFor(() => expect(d.releaseHold).toHaveBeenCalledWith(ID, { instanceId: 'u1' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(await screen.findByText(`Released the hold on data-1. ${RESIDUAL}`)).toBeTruthy();
    expect(screen.getAllByText(/can still end up attached/)).toHaveLength(1);
    await waitFor(() => expect(within(row('data-1')).queryByText(/held by/)).toBeNull());
    expect(within(row('data-1')).queryByRole('button', { name: /release this hold/i })).toBeNull();
    expect(within(row('data-1')).getByRole('button', { name: /delete…/i })).toBeEnabled();
  });

  it('a 409 is shown in place with the server\'s own words, nothing is claimed released, and the list is re-read', async () => {
    d.kept.mockResolvedValue(view([heldRelease()]));
    d.releaseHold.mockRejectedValue(new Error('the disk is attached'));
    render1([box()]);
    await screen.findByText('data-1');
    await userEvent.click(within(row('data-1')).getByRole('button', { name: /release this hold/i }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.type(within(dialog).getByLabelText(/type .* to confirm/i), 'data-1');
    const before = d.kept.mock.calls.length;
    await userEvent.click(within(dialog).getByRole('button', { name: 'Release hold' }));
    expect(await within(dialog).findByText('the disk is attached')).toBeTruthy();
    expect(screen.getByRole('dialog')).toBeTruthy(); // still open: the person reads the reason where they pressed
    expect(screen.queryByText(/^Released the hold/)).toBeNull();
    await waitFor(() => expect(d.kept.mock.calls.length).toBeGreaterThan(before));
  });

  it('I deleted it in Azure: a lighter confirm (no typed name) that says Azure must already show the disk gone', async () => {
    d.kept.mockResolvedValue(view([heldGone()]));
    render1([box()]);
    await screen.findByText('data-1');
    await userEvent.click(within(row('data-1')).getByRole('button', { name: /i deleted/i }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/Azure must already show the disk gone; the app checks before clearing/)).toBeTruthy();
    expect(within(dialog).queryByLabelText(/type .* to confirm/i)).toBeNull();
    expect(d.confirmDeleteGone).not.toHaveBeenCalled();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(d.confirmDeleteGone).not.toHaveBeenCalled();
  });

  it('a confirmed-gone clears the hold: the route gets the instance, the row leaves with a note', async () => {
    d.kept.mockResolvedValueOnce(view([heldGone()])).mockResolvedValue(view([]));
    d.confirmDeleteGone.mockResolvedValue({ cleared: true });
    render1([box()]);
    await screen.findByText('data-1');
    await userEvent.click(within(row('data-1')).getByRole('button', { name: /i deleted/i }));
    await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Check and clear' }));
    await waitFor(() => expect(d.confirmDeleteGone).toHaveBeenCalledWith(ID, { instanceId: 'u1' }));
    expect(await screen.findByText('Cleared the delete hold on data-1 — Azure reads the disk gone.')).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(screen.queryByRole('cell', { name: /data-1/ })).toBeNull());
  });

  it('a refused confirm-gone shows the server\'s reason in place and keeps the hold', async () => {
    d.kept.mockResolvedValue(view([heldGone()]));
    d.confirmDeleteGone.mockRejectedValue(new Error('Azure still shows the disk — it is not offered for reuse until it reads gone'));
    render1([box()]);
    await screen.findByText('data-1');
    await userEvent.click(within(row('data-1')).getByRole('button', { name: /i deleted/i }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Check and clear' }));
    expect(await within(dialog).findByText(/Azure still shows the disk/)).toBeTruthy();
    expect(screen.queryByText(/^Cleared the delete hold/)).toBeNull();
    expect(within(row('data-1')).getByText(/held by a delete of the disk/)).toBeTruthy();
  });
});
