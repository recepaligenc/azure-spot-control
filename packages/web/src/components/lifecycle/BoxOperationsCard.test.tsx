import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import { Notifications } from '@mantine/notifications';
import type { BoxOperationStepV1, BoxOperationV1 } from '@idlezero/contracts';

vi.mock('../../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api')>()),
  api: { mt: { boxOperations: { list: vi.fn(), get: vi.fn(), resume: vi.fn(), cancel: vi.fn(), acknowledge: vi.fn(), seen: vi.fn() } } },
}));
import { api } from '../../api';
import { BoxOperationsCard, FINISHED_SHOWN } from './BoxOperationsCard';

const bo = api.mt.boxOperations as unknown as Record<'list' | 'get' | 'resume' | 'cancel' | 'acknowledge' | 'seen', ReturnType<typeof vi.fn>>;
const op = (over: Partial<BoxOperationV1> = {}): BoxOperationV1 => ({
  id: 'op_1', kind: 'delete', boxId: 'v1', boxName: 'web-eu', state: 'unknown', choices: { dataDisks: null }, steps: [],
  createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), acknowledged: false, seenAt: null,
  autoRetry: { count: 0, nextAt: null, stoppedReason: null }, allowed: { resume: true, cancel: false, acknowledge: false }, summary: 'Not finished yet.', ...over,
});
const step = (kind: BoxOperationStepV1['kind'], name: string, status: BoxOperationStepV1['status'], over: Partial<BoxOperationStepV1> = {}): BoxOperationStepV1 => ({
  kind, name, status, decision: kind === 'store-row' || kind === 'store-audit' ? 'store' : 'delete', reason: null, monthlyCost: null, ...over,
});
const stores = (status: BoxOperationStepV1['status'] = 'done') => [step('store-row', 'box record', status), step('store-audit', 'activity log', status)];
const NONE = { resume: false, cancel: false, acknowledge: false };
/** A finished delete whose VM step is `removed` — the evidence "Deleted" needs. */
const deleted = (over: Partial<BoxOperationV1> = {}): BoxOperationV1 =>
  op({ state: 'completed', allowed: NONE, steps: [step('vm', 'web-eu', 'removed'), step('nic', 'web-eu-nic', 'removed'), ...stores()], ...over });
const radio = (name: RegExp | string) => screen.getByRole('radio', { name });
const render1 = () => render(<MantineProvider><Notifications /><h1>Boxes</h1><BoxOperationsCard /></MantineProvider>);
afterEach(() => { vi.useRealTimers(); vi.resetAllMocks(); });

describe('BoxOperationsCard (design §2, §9)', () => {
  it('renders nothing when there is nothing to show', async () => {
    bo.list.mockResolvedValue([]);
    render1();
    await waitFor(() => expect(bo.list).toHaveBeenCalled());
    expect(screen.queryByRole('heading', { name: 'Operations in progress and finished' })).toBeNull();
  });

  it('loading: nothing is shown before the first read answers (no flash of an empty card)', async () => {
    bo.list.mockImplementation(() => new Promise<BoxOperationV1[]>(() => { /* never answers */ }));
    render1();
    await waitFor(() => expect(bo.list).toHaveBeenCalled());
    expect(screen.queryByRole('heading', { name: 'Operations in progress and finished' })).toBeNull();
    expect(screen.queryByRole('radiogroup')).toBeNull();
  });

  it('a failed read says so with a Retry — never a silent empty card', async () => {
    bo.list.mockRejectedValueOnce(new Error('upstream down')).mockResolvedValueOnce([op()]);
    render1();
    expect(await screen.findByText('upstream down')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: /retry/i }));
    expect(await screen.findByRole('heading', { name: 'Operations in progress and finished' })).toBeTruthy();
  });

  it('each in-progress row: heading, state, summary, retry line, the locked line, and ONLY the allowed actions; a finished row is in another view', async () => {
    bo.list.mockResolvedValue([
      op({ allowed: { resume: true, cancel: true, acknowledge: false }, autoRetry: { count: 0, nextAt: null, stoppedReason: 'stopped: the nic box-nic needs you (forbidden)' } }),
      deleted({ id: 'op_2', boxName: 'gone-box', steps: [step('vm', 'gone-box', 'removed'), ...stores()] }),
    ]);
    render1();
    const row1 = (await screen.findByRole('heading', { name: 'Deleting web-eu is not finished' })).closest('[data-op-row]') as HTMLElement;
    expect(within(row1).getByText('Not finished')).toBeTruthy();
    expect(within(row1).getAllByText("The app has not listed this box's parts yet.").length).toBeGreaterThan(0); // the summary (and the collapsed Details)
    expect(within(row1).getByText(/automatic retries stopped: stopped: the nic box-nic needs you/i)).toBeTruthy();
    expect(within(row1).getByText(/may still be running and billing/i)).toBeTruthy();
    expect(within(row1).getByRole('button', { name: /^resume$/i })).toBeTruthy();
    expect(within(row1).getByRole('button', { name: /cancel the delete/i })).toBeTruthy();
    expect(within(row1).queryByRole('button', { name: /dismiss/i })).toBeNull();
    expect(screen.queryByText('gone-box is deleted')).toBeNull(); // the default view is In progress
    await userEvent.click(radio(/^deleted$/i));
    const row2 = (await screen.findByRole('heading', { name: 'gone-box is deleted' })).closest('[data-op-row]') as HTMLElement;
    expect(within(row2).getByText('Deleted')).toBeTruthy();
    expect(within(row2).queryByText(/may still be running/i)).toBeNull();
    expect(within(row2).queryByRole('button', { name: /resume/i })).toBeNull();
    expect(within(row2).getByRole('button', { name: /dismiss/i })).toBeTruthy();
    expect(screen.queryByText('Deleting web-eu is not finished')).toBeNull();
  });

  it('the locked line (about the in-progress MACHINE) shows on in-progress rows and never on Deleted / Not-deleted rows', async () => {
    const locked = /may still be running and billing/i;
    bo.list.mockResolvedValue([
      op({ id: 'o1' }), op({ id: 'o2', boxName: 'run-box', state: 'running', allowed: NONE }),
      deleted({ id: 'd1', boxName: 'gone-box' }),
      deleted({ id: 'd2', boxName: 'parts-box', steps: [step('vm', 'parts-box', 'removed'), step('nic', 'n', 'failed'), ...stores()] }),
      op({ id: 'f1', boxName: 'failed-box', state: 'failed', allowed: NONE, steps: [step('vm', 'failed-box', 'failed'), ...stores('not-run')] }),
      op({ id: 'f2', boxName: 'unclear-box', state: 'completed', allowed: NONE, steps: stores() }),
    ]);
    render1();
    await screen.findByRole('radiogroup');
    expect(screen.getAllByText(locked)).toHaveLength(2); // one per in-progress row
    await userEvent.click(radio('Deleted'));
    await screen.findByRole('heading', { name: 'gone-box is deleted' });
    expect(document.querySelectorAll('[data-op-row]')).toHaveLength(2);
    expect(screen.queryByText(locked)).toBeNull();
    await userEvent.click(radio('Not deleted or uncertain'));
    await screen.findByRole('heading', { name: 'Deleting failed-box failed' });
    expect(document.querySelectorAll('[data-op-row]')).toHaveLength(2);
    expect(screen.queryByText(locked)).toBeNull();
  });

  it('AC4: with only finished results the card is the filter and ONE line, "No deletion in progress"', async () => {
    bo.list.mockResolvedValue([deleted(), deleted({ id: 'op_3', boxName: 'other' })]);
    render1();
    expect(await screen.findByText('No deletion in progress')).toBeTruthy();
    expect(radio(/in progress \(0\)/i)).toBeChecked();
    expect(document.querySelectorAll('[data-op-row]')).toHaveLength(0);
    expect(screen.queryByRole('button', { name: /dismiss|details/i })).toBeNull();
  });

  it('AC3: four views; In progress shows its exact count; the finished views carry the "recent" label, All its own', async () => {
    bo.list.mockResolvedValue([
      op({ id: 'o1', updatedAt: '2026-10-07T10:00:00Z' }), op({ id: 'o2', boxName: 'b2', updatedAt: '2026-10-07T11:00:00Z' }),
      op({ id: 'o3', boxName: 'b3', state: 'running', allowed: NONE, updatedAt: '2026-10-07T09:00:00Z' }),
      deleted({ id: 'd1', boxName: 'd1', updatedAt: '2026-10-07T12:00:00Z' }),
    ]);
    render1();
    await screen.findByRole('radiogroup', { name: 'Show box operations' });
    expect(screen.getAllByRole('radio').map((r) => r.getAttribute('value'))).toEqual(['in-progress', 'deleted', 'not-deleted', 'all']);
    expect(radio('In progress (3)')).toBeChecked();
    expect(radio('Deleted')).not.toBeChecked();
    expect(radio('Not deleted or uncertain')).toBeTruthy();
    expect(radio('All')).toBeTruthy();
    expect(screen.queryByText(/^Recent:/)).toBeNull();
    expect(document.querySelectorAll('[data-op-row]')).toHaveLength(3);
    await userEvent.click(radio('Deleted'));
    const recent = 'Recent: updated in the last 7 days, not dismissed — the newest 50 finished results, shared by both views.';
    expect(await screen.findByText(recent)).toBeTruthy();
    expect(screen.getByRole('radiogroup', { name: 'Show box operations' }).getAttribute('aria-describedby')).toBe(screen.getByText(recent).id);
    expect(document.querySelectorAll('[data-op-row]')).toHaveLength(1);
    await userEvent.click(radio('Not deleted or uncertain'));
    expect(await screen.findByText(recent)).toBeTruthy();
    await userEvent.click(radio('All'));
    expect(await screen.findByText('Everything in progress + up to 50 recent finished results.')).toBeTruthy();
    expect(document.querySelectorAll('[data-op-row]')).toHaveLength(4);
    // in All the in-progress rows come first, then the rest
    expect([...document.querySelectorAll('[data-op-row]')].map((r) => r.getAttribute('data-op-row'))).toEqual(['o2', 'o1', 'o3', 'd1']); // in-progress by update time, then the finished ones
  });

  it('AC5: radios share one name and arrow keydown is not default-prevented (real arrow behaviour is checked in the browser harness)', async () => {
    bo.list.mockResolvedValue([op(), deleted({ id: 'd1' })]);
    render1();
    const group = await screen.findByRole('radiogroup', { name: 'Show box operations' });
    const radios = within(group).getAllByRole('radio') as HTMLInputElement[];
    expect(radios).toHaveLength(4);
    // one shared `name` is what makes a browser move the selection with the arrow keys (user-event's own arrow walk
    // clicks EVERY radio on its way round, so it cannot stand in for the browser here)
    expect(new Set(radios.map((r) => r.name)).size).toBe(1);
    await userEvent.tab();
    await waitFor(() => expect(document.activeElement).toBe(radio(/in progress/i)));
    const key = new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true });
    document.activeElement!.dispatchEvent(key);
    expect(key.defaultPrevented).toBe(false); // nothing swallows the arrow key
    // what the browser then does on ArrowRight: move focus to the next radio and select it (a click)
    radio('Deleted').focus();
    await userEvent.click(radio('Deleted'));
    await waitFor(() => expect(radio('Deleted')).toBeChecked());
    expect(radio(/in progress/i)).not.toBeChecked();
    expect(await screen.findByRole('heading', { name: 'web-eu is deleted' })).toBeTruthy();
    expect(document.activeElement).toBe(radio('Deleted')); // focus stays on the filter after a view change
  });

  it('AC5: a view change by mouse leaves focus on the selected view', async () => {
    bo.list.mockResolvedValue([op(), deleted({ id: 'd1' })]);
    render1();
    await screen.findByRole('radiogroup');
    await userEvent.click(screen.getByText('All'));
    await waitFor(() => expect(document.activeElement).toBe(radio('All')));
  });

  it('long names get overflowWrap:anywhere and the filter is vertical under 36em (layout is checked in the harness)', async () => {
    const real = window.matchMedia;
    window.matchMedia = ((q: string) => ({ ...real(q), matches: /max-width:\s*36em/.test(q) })) as typeof window.matchMedia;
    try {
      bo.list.mockResolvedValue([op({ boxName: 'a-very-long-box-name-'.repeat(8) })]);
      render1();
      const group = await screen.findByRole('radiogroup');
      expect(group.getAttribute('data-orientation')).toBe('vertical');
      const h = screen.getByRole('heading', { name: /a-very-long-box-name/ });
      expect(h.style.overflowWrap).toBe('anywhere'); // a long name wraps instead of widening the row
    } finally { window.matchMedia = real; }
  });

  it('empty state per view: each says what is missing', async () => {
    bo.list.mockResolvedValue([op()]);
    render1();
    await screen.findByRole('radiogroup');
    await userEvent.click(radio('Deleted'));
    expect(await screen.findByText('No recent deleted boxes.')).toBeTruthy();
    await userEvent.click(radio('Not deleted or uncertain'));
    expect(await screen.findByText('No recent results that were not deleted or are unclear.')).toBeTruthy();
    await userEvent.click(radio(/in progress/i));
    expect(screen.queryByText(/^No recent/)).toBeNull();
    expect(screen.queryByText('No deletion in progress')).toBeNull(); // one is in progress
  });

  it('Not deleted or uncertain holds a failed delete and a not-confirmed one, each with its own badge and words', async () => {
    bo.list.mockResolvedValue([
      op({ id: 'f1', boxName: 'cancelled-box', state: 'failed', allowed: NONE, steps: [step('vm', 'cancelled-box', 'failed', { reason: 'cancelled by you' }), ...stores('not-run')] }),
      op({ id: 'f2', boxName: 'replaced-box', state: 'failed', allowed: NONE, steps: [step('vm', 'replaced-box', 'skipped'), ...stores('not-run')] }),
      op({ id: 'f3', boxName: 'no-vm-box', state: 'completed', allowed: NONE, steps: stores() }),
    ]);
    render1();
    await screen.findByRole('radiogroup');
    await userEvent.click(radio('Not deleted or uncertain'));
    const r1 = (await screen.findByRole('heading', { name: 'Deleting cancelled-box failed' })).closest('[data-op-row]') as HTMLElement;
    expect(within(r1).getByText('Delete failed')).toBeTruthy();
    expect(within(r1).getByText('Whether the machine is gone is not confirmed. 0 of 1 recorded parts removed.')).toBeTruthy();
    const r2 = screen.getByRole('heading', { name: 'replaced-box: result not confirmed' }).closest('[data-op-row]') as HTMLElement;
    expect(within(r2).getByText('Not confirmed')).toBeTruthy();
    const r3 = screen.getByRole('heading', { name: 'no-vm-box: result not confirmed' }).closest('[data-op-row]') as HTMLElement;
    expect(within(r3).getByText(/^No record of the machine step\./)).toBeTruthy();
    expect(within(r3).getByRole('button', { name: /dismiss/i })).toBeTruthy();
  });

  it('Deleted · check parts: amber badge, parts named with their evidence, a pointer to Kept disks', async () => {
    bo.list.mockResolvedValue([deleted({ choices: { dataDisks: 'keep' }, steps: [
      step('vm', 'web-eu', 'removed'), step('data-disk', 'web-eu-data-0', 'kept', { decision: 'keep-by-choice', reason: 'kept as you chose — it bills until you delete it', monthlyCost: 9.6 }), ...stores()] })]);
    render1();
    await screen.findByRole('radiogroup');
    await userEvent.click(radio('Deleted'));
    const row = (await screen.findByRole('heading', { name: 'web-eu is deleted — check parts' })).closest('[data-op-row]') as HTMLElement;
    expect(within(row).getByText('Deleted · check parts')).toBeTruthy();
    // the §2b sentence keeps its exact text with "see Kept disks" as the link (so the text is read from the whole summary)
    const summary = within(row).getByRole('link', { name: 'See Kept disks' }).closest('p') as HTMLElement;
    expect(summary.textContent).toBe('The machine was removed. Removal not confirmed for: Data disk web-eu-data-0 — kept — you chose to keep data disks. Kept data disks: see Kept disks.');
    expect(row.textContent).not.toMatch(/\$\s?\d/); // no price from the delete record
  });

  it('"see Kept disks" is a link to the Kept disks card on the row and in the Details table, reachable by keyboard', async () => {
    bo.list.mockResolvedValue([deleted({ choices: { dataDisks: 'keep' }, steps: [
      step('vm', 'web-eu', 'removed'), step('data-disk', 'web-eu-data-0', 'kept', { decision: 'keep-by-choice', reason: 'kept as you chose — it bills until you delete it', monthlyCost: 9.6 }), ...stores()] })]);
    render1();
    await screen.findByRole('radiogroup');
    await userEvent.click(radio('Deleted'));
    const row = (await screen.findByRole('heading', { name: 'web-eu is deleted — check parts' })).closest('[data-op-row]') as HTMLElement;
    const inSummary = within(row).getByRole('link', { name: 'See Kept disks' });
    expect(inSummary.getAttribute('href')).toBe('/boxes#kept-disks');
    expect(inSummary.textContent).toBe('see Kept disks');
    // Details: the "Per month" cell of the kept data disk is the same link
    await userEvent.click(within(row).getByRole('button', { name: 'Details' }));
    await waitFor(() => expect(within(row).getAllByRole('link', { name: 'See Kept disks' })).toHaveLength(2)); // the Details open (Collapse)
    const links = within(row).getAllByRole('link', { name: 'See Kept disks' });
    expect(links.map((a) => a.getAttribute('href'))).toEqual(['/boxes#kept-disks', '/boxes#kept-disks']);
    expect(links[1].closest('td')).not.toBeNull();
    // keyboard: Tab reaches the summary link first, and a click on it goes to the card's address (client-side)
    (document.activeElement as HTMLElement | null)?.blur();
    await userEvent.tab();
    for (let i = 0; i < 10 && document.activeElement !== inSummary; i += 1) await userEvent.tab();
    expect(document.activeElement).toBe(inSummary);
    const popped = vi.fn();
    window.addEventListener('popstate', popped);
    await userEvent.keyboard('{Enter}');
    window.removeEventListener('popstate', popped);
    expect(window.location.pathname + window.location.hash).toBe('/boxes#kept-disks');
    expect(popped).toHaveBeenCalledTimes(1);
    window.history.replaceState({}, '', '/');
  });

  it('Acknowledge confirms with the parts listed by their evidence label (never the recorded reason), then calls acknowledge', async () => {
    bo.list.mockResolvedValue([op({
      state: 'partial-failed', allowed: { resume: true, cancel: false, acknowledge: true },
      steps: [step('vm', 'web-eu', 'removed'), step('nic', 'web-eu-nic', 'failed', { reason: 'not allowed' }), ...stores()],
    })]);
    bo.acknowledge.mockResolvedValue(op({ state: 'partial-failed', acknowledged: true, allowed: NONE }));
    render1();
    await screen.findByRole('button', { name: /accept leftovers…/i });
    // allowed = resume + acknowledge: Cancel (not allowed for a partly failed delete) is never offered
    expect(screen.queryByRole('button', { name: /cancel the delete/i })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: /accept leftovers…/i }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('The app stops trying to clean up the parts listed below. Some of them may still be in Azure and may bill — check in Azure.')).toBeTruthy();
    expect(within(dialog).getByText('Network card web-eu-nic — delete failed — removal not confirmed')).toBeTruthy();
    expect(dialog.textContent).not.toMatch(/not allowed|keep billing|bills until/i);
    await userEvent.click(within(dialog).getByRole('button', { name: /^accept leftovers$/i }));
    await waitFor(() => expect(bo.acknowledge).toHaveBeenCalledWith('op_1'));
  });

  it('the Cancel dialog is conditional: it does not promise the box is untouched', async () => {
    bo.list.mockResolvedValue([op({ allowed: { resume: true, cancel: true, acknowledge: false } })]);
    render1();
    await userEvent.click(await screen.findByRole('button', { name: /cancel the delete/i }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('If the app confirms that nothing has been sent to Azure yet, it stops the delete and unlocks the box, which is left as it was. If it cannot confirm that, it refuses and tells you.');
    expect(dialog.textContent).not.toMatch(/still billing|nothing has been sent to azure yet\. the box/i);
  });

  it('Dismiss (Deleted view) marks a result seen; when the card empties, focus goes to the page heading', async () => {
    bo.list.mockResolvedValueOnce([deleted()]).mockResolvedValue([]);
    bo.seen.mockResolvedValue(undefined);
    render1();
    await userEvent.click(await screen.findByRole('radio', { name: /^deleted$/i }));
    await userEvent.click(await screen.findByRole('button', { name: /dismiss/i }));
    await waitFor(() => expect(bo.seen).toHaveBeenCalledWith('op_1'));
    await waitFor(() => expect(document.activeElement?.tagName).toBe('H1'));
  });

  it('AC5/AC6: after Dismiss the row leaves the view and focus lands on the filter', async () => {
    bo.list.mockResolvedValueOnce([deleted({ id: 'd1' }), deleted({ id: 'd2', boxName: 'second' })]).mockResolvedValue([deleted({ id: 'd2', boxName: 'second' })]);
    bo.seen.mockResolvedValue(undefined);
    render1();
    await userEvent.click(await screen.findByRole('radio', { name: /^deleted$/i }));
    const row = (await screen.findByRole('heading', { name: 'web-eu is deleted' })).closest('[data-op-row]') as HTMLElement;
    await userEvent.click(within(row).getByRole('button', { name: /dismiss/i }));
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'web-eu is deleted' })).toBeNull());
    expect(screen.getByRole('heading', { name: 'second is deleted' })).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(radio('Deleted')));
  });

  it('AC6: a failed Dismiss says so, keeps the row and moves nothing', async () => {
    bo.list.mockResolvedValue([deleted()]);
    bo.seen.mockRejectedValue(new Error('server busy'));
    render1();
    await userEvent.click(await screen.findByRole('radio', { name: /^deleted$/i }));
    await userEvent.click(await screen.findByRole('button', { name: /dismiss/i }));
    expect(await screen.findByText('server busy')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'web-eu is deleted' })).toBeTruthy();
    expect(bo.list).toHaveBeenCalledTimes(1); // no refresh was asked for
  });

  it('W6-H4: after Resume the row survives but its button is gone — focus goes to the row\'s own heading', async () => {
    bo.list.mockResolvedValueOnce([op()]).mockResolvedValue([op({ state: 'running', allowed: NONE })]);
    bo.resume.mockResolvedValue(op());
    render1();
    await userEvent.click(await screen.findByRole('button', { name: /^resume$/i }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Deleting web-eu in Azure…' })));
  });

  it('after Resume finished the delete the row leaves the In-progress view — focus goes to the filter, not to nowhere', async () => {
    bo.list.mockResolvedValueOnce([op()]).mockResolvedValue([deleted({ summary: 'x' })]);
    bo.resume.mockResolvedValue(op());
    render1();
    await userEvent.click(await screen.findByRole('button', { name: /^resume$/i }));
    expect(await screen.findByText('No deletion in progress')).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(radio(/in progress/i)));
  });

  it('W6-H1/H2: a failed poll does not stop polling, and a read started before an action is dropped', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let releaseOld!: (l: BoxOperationV1[]) => void;
    bo.list
      .mockResolvedValueOnce([op()]) // first load
      .mockRejectedValueOnce(new Error('blip')) // the 30 s poll fails…
      .mockImplementationOnce(() => new Promise<BoxOperationV1[]>((r) => { releaseOld = r; })) // …the next one hangs
      .mockResolvedValue([deleted()]);
    bo.resume.mockResolvedValue(op());
    render1();
    await screen.findByText('Not finished');
    await act(async () => { await vi.advanceTimersByTimeAsync(30_100); });
    await act(async () => { await vi.advanceTimersByTimeAsync(30_100); });
    await waitFor(() => expect(bo.list).toHaveBeenCalledTimes(3)); // polling went on after the failure
    await userEvent.click(screen.getByRole('button', { name: /^resume$/i })); // a person's action: its own fresh read
    await act(async () => { releaseOld([op()]); }); // the hung, older read lands: dropped (it started before the action)
    expect(await screen.findByText('No deletion in progress')).toBeTruthy(); // the action's read, run right after it, wins
  });

  it('W6-R2-H2: one read at a time — an action\'s read waits for the read already out, then wins', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let releaseOld!: (l: BoxOperationV1[]) => void;
    bo.list
      .mockResolvedValueOnce([op()])
      .mockImplementationOnce(() => new Promise<BoxOperationV1[]>((r) => { releaseOld = r; })) // the 30 s poll hangs
      .mockResolvedValue([deleted()]);
    bo.resume.mockResolvedValue(op());
    render1();
    await screen.findByText('Not finished');
    await act(async () => { await vi.advanceTimersByTimeAsync(30_100); });
    await waitFor(() => expect(bo.list).toHaveBeenCalledTimes(2));
    await userEvent.click(screen.getByRole('button', { name: /^resume$/i }));
    await new Promise((r) => setTimeout(r, 30));
    expect(bo.list).toHaveBeenCalledTimes(2); // the action's read did NOT start beside the one out
    await act(async () => { releaseOld([op()]); }); // the old read lands (stale) → the action's read runs now
    expect(await screen.findByText('No deletion in progress')).toBeTruthy();
    expect(bo.list).toHaveBeenCalledTimes(3);
  });

  it('a read that started before an action is never shown, even while the action\'s own read is still out', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let releaseOld!: (l: BoxOperationV1[]) => void;
    bo.list
      .mockResolvedValueOnce([op()])
      .mockImplementationOnce(() => new Promise<BoxOperationV1[]>((r) => { releaseOld = r; })) // the poll hangs
      .mockImplementation(() => new Promise<BoxOperationV1[]>(() => { /* the action's read never answers here */ }));
    bo.resume.mockResolvedValue(op());
    render1();
    await screen.findByText('Not finished');
    await act(async () => { await vi.advanceTimersByTimeAsync(30_100); });
    await userEvent.click(screen.getByRole('button', { name: /^resume$/i }));
    await act(async () => { releaseOld([]); }); // stale: "nothing left" — must not empty the card
    expect(screen.getByRole('heading', { name: 'Operations in progress and finished' })).toBeTruthy();
    expect(screen.getByText('Not finished')).toBeTruthy();
  });

  it('W6-R2-H3: if the action\'s own read fails, a later background poll never moves focus', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    bo.list.mockResolvedValueOnce([op()]).mockRejectedValueOnce(new Error('blip')).mockResolvedValue([op()]);
    bo.resume.mockResolvedValue(op());
    render1();
    await userEvent.click(await screen.findByRole('button', { name: /^resume$/i }));
    expect(await screen.findByText(/could not refresh: blip/i)).toBeTruthy();
    const details = screen.getByRole('button', { name: /details/i });
    details.focus();
    await act(async () => { await vi.advanceTimersByTimeAsync(30_100); }); // a later poll succeeds
    await waitFor(() => expect(bo.list).toHaveBeenCalledTimes(3));
    expect(document.activeElement).toBe(details);
  });

  it('AC6: a failed refresh keeps the rows on show and says so', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    bo.list.mockResolvedValueOnce([op()]).mockRejectedValue(new Error('upstream down'));
    render1();
    await screen.findByText('Not finished');
    await act(async () => { await vi.advanceTimersByTimeAsync(30_100); });
    expect(await screen.findByText(/could not refresh: upstream down/i)).toBeTruthy();
    expect(screen.getByText('Not finished')).toBeTruthy();
  });

  it('AC6: a delete that finishes while another view is shown moves groups on the next read; a poll never moves focus', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    bo.list
      .mockResolvedValueOnce([op({ id: 'live', boxName: 'live-box', state: 'running', allowed: NONE }), deleted({ id: 'old', boxName: 'old-box' })])
      .mockResolvedValue([deleted({ id: 'live', boxName: 'live-box' }), deleted({ id: 'old', boxName: 'old-box' })]);
    render1();
    await userEvent.click(await screen.findByRole('radio', { name: /^deleted$/i }));
    expect(await screen.findByRole('heading', { name: 'old-box is deleted' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'live-box is deleted' })).toBeNull();
    const deletedRadio = radio('Deleted');
    expect(document.activeElement).toBe(deletedRadio);
    await act(async () => { await vi.advanceTimersByTimeAsync(5_100); }); // the running delete is polled every 5 s
    expect(await screen.findByRole('heading', { name: 'live-box is deleted' })).toBeTruthy();
    expect(document.activeElement).toBe(deletedRadio); // focus did not jump
    expect(radio(/in progress \(0\)/i)).toBeTruthy(); // the count follows the data, not the view
  });

  it('AC6: a view change while a read is out — the read that lands is shown in the NEW view', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let release!: (l: BoxOperationV1[]) => void;
    bo.list
      .mockResolvedValueOnce([op({ state: 'running', allowed: NONE })])
      .mockImplementationOnce(() => new Promise<BoxOperationV1[]>((r) => { release = r; }))
      .mockResolvedValue([]);
    render1();
    await screen.findByText('Running');
    await act(async () => { await vi.advanceTimersByTimeAsync(5_100); }); // a poll goes out and hangs
    await userEvent.click(radio('Deleted'));
    await act(async () => { release([op({ state: 'running', allowed: NONE }), deleted({ id: 'new', boxName: 'new-box' })]); });
    expect(await screen.findByRole('heading', { name: 'new-box is deleted' })).toBeTruthy();
    expect(screen.queryByText('Running')).toBeNull();
    expect(radio('Deleted')).toBeChecked();
  });

  it(`says when finished results are capped at the newest ${FINISHED_SHOWN}`, async () => {
    bo.list.mockResolvedValue(Array.from({ length: FINISHED_SHOWN }, (_, i) => deleted({ id: `d${i}`, boxName: `b${i}` })));
    render1();
    await userEvent.click(await screen.findByRole('radio', { name: /^deleted$/i }));
    expect(await screen.findByText(`Showing the ${FINISHED_SHOWN} newest results.`)).toBeTruthy();
  });

  it('polls every 5 s while an attempt runs, and an automatic retry that finished the delete is seen without a reload', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    bo.list
      .mockResolvedValueOnce([op({ state: 'running', allowed: NONE })])
      .mockResolvedValue([deleted()]);
    render1();
    expect(await screen.findByText('Running')).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(5_100); });
    expect(await screen.findByText('No deletion in progress')).toBeTruthy();
    expect(radio('Deleted')).toBeTruthy();
    expect(bo.list).toHaveBeenCalledTimes(2);
  });

  it('R2-02: an acknowledged running operation stays in the In-progress view and keeps being polled', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    bo.list.mockResolvedValue([op({ state: 'running', acknowledged: true, allowed: NONE })]);
    render1();
    expect(await screen.findByText('Running')).toBeTruthy();
    expect(radio('In progress (1)')).toBeChecked();
    await act(async () => { await vi.advanceTimersByTimeAsync(5_100); });
    await waitFor(() => expect(bo.list).toHaveBeenCalledTimes(2));
  });
});

// ── AC1/AC2: every surface of the card says only what the evidence proves ───────────────────────────────────────────
describe('BoxOperationsCard wording (AC1, AC2): no server summary, recorded reasons only under "Recorded at deletion"', () => {
  const SUMMARY = 'SENTINEL-SUMMARY web-eu was not deleted. 2 part(s) were kept';
  const REASON = 'SENTINEL-REASON it is kept — it bills until you delete it in Azure';
  const forbidden = /still exists|still bills?|bills until|keeps? billing|should be removed|delete it in Azure|was not deleted|were kept|\(not deleted\)|\$\d/i;
  const fixtures: Record<string, BoxOperationV1> = {
    running: op({ state: 'running', allowed: NONE, steps: [step('vm', 'web-eu', 'sent', { reason: REASON }), step('nic', 'n', 'planned', { reason: REASON })] }),
    unfinished: op({ steps: [step('vm', 'web-eu', 'unknown', { reason: REASON })] }),
    partlyFailedWithReplacedChild: op({ state: 'partial-failed', allowed: { resume: true, cancel: false, acknowledge: true },
      steps: [step('vm', 'web-eu', 'removed'), step('nic', 'n', 'skipped', { reason: REASON }), step('os-disk', 'o', 'failed', { reason: REASON, monthlyCost: 4 }), ...stores('planned')] }),
    deleted: deleted({ steps: [step('vm', 'web-eu', 'removed', { reason: REASON }), step('nic', 'n', 'removed'), ...stores()] }),
    keptDisk: deleted({ choices: { dataDisks: 'keep' }, steps: [step('vm', 'web-eu', 'removed'), step('data-disk', 'd', 'kept', { decision: 'keep-by-choice', reason: REASON, monthlyCost: 9.6 }), ...stores()] }),
    unprovenOsDisk: deleted({ steps: [step('vm', 'web-eu', 'removed'), step('os-disk', 'o', 'skipped', { decision: 'skip-for-safety', reason: REASON, monthlyCost: 4 }), ...stores()] }),
    sendTimeNotFound: deleted({ state: 'partial-failed', acknowledged: true, steps: [step('vm', 'web-eu', 'removed'), step('os-disk', 'o', 'failed', { reason: REASON }), ...stores()] }),
    cancelled: op({ state: 'failed', allowed: NONE, steps: [step('vm', 'web-eu', 'failed', { reason: REASON }), ...stores('not-run')] }),
    replaced: op({ state: 'failed', allowed: NONE, steps: [step('vm', 'web-eu', 'skipped', { reason: REASON }), step('nic', 'n', 'skipped', { reason: REASON }), ...stores('not-run')] }),
    noVm: op({ state: 'completed', allowed: NONE, steps: stores() }),
  };
  for (const [name, fixture] of Object.entries(fixtures)) {
    it(`${name}`, async () => {
      bo.list.mockResolvedValue([{ ...fixture, summary: SUMMARY }]);
      render1();
      await userEvent.click(await screen.findByRole('radio', { name: 'All' }));
      const row = (await screen.findByRole('button', { name: /^details$/i })).closest('[data-op-row]') as HTMLElement;
      await userEvent.click(within(row).getByRole('button', { name: /^details$/i }));
      const clone = row.cloneNode(true) as HTMLElement;
      // the one column that may carry recorded text
      const headers = [...clone.querySelectorAll('th')].map((h) => h.textContent);
      const col = headers.indexOf('Recorded at deletion');
      const cells = [...clone.querySelectorAll('tbody tr')].map((tr) => tr.children[col] as HTMLElement);
      if (headers.length) expect(col).toBe(3);
      const recordedCells = cells.filter((c) => c.textContent?.includes('SENTINEL-REASON'));
      expect(recordedCells.length).toBe(fixture.steps.filter((s) => s.reason && s.decision !== 'store').length);
      cells.forEach((c) => c.remove());
      const text = clone.textContent ?? '';
      expect(text).not.toContain('SENTINEL'); // neither the server summary nor a recorded reason, outside its column
      expect(text).not.toMatch(forbidden);
      // the row never shows a price from the record
      expect(text).not.toMatch(/\$\s?\d|per month \d/);
    });
  }
});
