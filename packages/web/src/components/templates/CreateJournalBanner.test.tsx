import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import type { CreateAttemptStatusV1, CreateBoxRequestV1 } from '@idlezero/contracts';

vi.mock('../../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api')>()), // keep ApiError
  api: { mt: { vms: { attempt: vi.fn(), create: vi.fn(), attempts: { markChecked: vi.fn() } } } },
}));
import { ApiError, api } from '../../api';
import type { CreateJournalV1 } from '../../lib/createJournal';
import { CreateJournalBanner, type JournalEnd } from './CreateJournalBanner';

const vms = (api.mt as unknown as { vms: { attempt: ReturnType<typeof vi.fn>; create: ReturnType<typeof vi.fn>; attempts: { markChecked: ReturnType<typeof vi.fn> } } }).vms;
const payload: CreateBoxRequestV1 = { name: 'web-2', accountId: 'ac1', region: 'eastus', size: 'Standard_D2as_v5', requestId: '00000000-0000-4000-8000-0000000000aa' };
const journal: CreateJournalV1 = { v: 1, requestId: payload.requestId!, scope: { orgId: 'o', userId: 'u' }, name: 'web-2', templateId: null, payload, startedAt: '2026-10-27T10:00:00Z' };
const st = (state: CreateAttemptStatusV1['state'], over: Partial<CreateAttemptStatusV1> = {}): CreateAttemptStatusV1 => ({ requestId: payload.requestId!, state, boxId: null, leftovers: [], ...over });
const api4xx = (status: number, body?: Record<string, unknown>) => new ApiError(status, `m${status}`, undefined, undefined, undefined, body);

function mount(over: { onEnd?: (e: JournalEnd) => void; onStartNew?: () => void } = {}) {
  const onEnd = over.onEnd ?? vi.fn();
  const onStartNew = over.onStartNew ?? vi.fn();
  render(<MantineProvider><CreateJournalBanner journal={journal} onEnd={onEnd} onStartNew={onStartNew} pollMs={20} /></MantineProvider>);
  return { onEnd: onEnd as ReturnType<typeof vi.fn>, onStartNew: onStartNew as ReturnType<typeof vi.fn> };
}
afterEach(() => vi.resetAllMocks());

describe('CreateJournalBanner — what each answer about the open attempt does', () => {
  it('pending / timed-out: keep waiting and say that nothing new is started', async () => {
    vms.attempt.mockResolvedValue(st('timed-out'));
    const { onEnd } = mount();
    expect(await screen.findByText(/it will not start a second one on its own/)).toBeInTheDocument();
    await waitFor(() => expect(vms.attempt.mock.calls.length).toBeGreaterThan(2)); // polls
    expect(onEnd).not.toHaveBeenCalled();
    expect(vms.create).not.toHaveBeenCalled();
  });
  it('succeeded ends the journal with the box; failed-safely ends it with no box', async () => {
    vms.attempt.mockResolvedValueOnce(st('succeeded', { boxId: 'v9' }));
    const a = mount();
    await waitFor(() => expect(a.onEnd).toHaveBeenCalledWith({ kind: 'succeeded', boxId: 'v9', name: 'web-2' }));
    vms.attempt.mockResolvedValueOnce(st('failed-safely'));
    const b = mount();
    await waitFor(() => expect(b.onEnd).toHaveBeenCalledWith({ kind: 'failed-safely' }));
  });
  it('compensation-unresolved: the EXACT parts are listed, polling goes on, and no "Start a new create" is offered', async () => {
    vms.attempt.mockResolvedValue(st('compensation-unresolved', { leftovers: [
      { kind: 'data-disk', id: '/d/1', name: 'web-2-data-0', status: 'unknown' }, { kind: 'public-ip', id: '/ip/1', name: 'web-2-ip', status: 'failed' },
    ] }));
    const { onEnd } = mount();
    expect(await screen.findByText(/web-2-data-0/)).toBeInTheDocument();
    expect(screen.getByText(/not confirmed/)).toBeInTheDocument();
    expect(screen.getByText(/removal failed/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Start a new create' })).toBeNull();
    await waitFor(() => expect(vms.attempt.mock.calls.length).toBeGreaterThan(2));
    expect(onEnd).not.toHaveBeenCalled();
  });
  it('landed-incomplete: the box is usable, the missing part is listed, the journal stays open', async () => {
    vms.attempt.mockResolvedValue(st('landed-incomplete', { boxId: 'v7', leftovers: [{ kind: 'data-disk', id: '', name: 'web-2-data-0', status: 'unknown' }] }));
    const { onEnd } = mount();
    expect(await screen.findByText('The box exists, but a part you asked for is not confirmed')).toBeInTheDocument();
    expect(screen.getByText(/web-2-data-0/)).toBeInTheDocument();
    expect(onEnd).not.toHaveBeenCalled();
  });
  it.each(['deleted', 'reaped-unresolved'] as const)('%s is TERMINAL: polling stops and only the explicit "Start a new create" (a new id) closes it', async (state) => {
    vms.attempt.mockResolvedValue(st(state));
    const { onEnd, onStartNew } = mount();
    const btn = await screen.findByRole('button', { name: 'Start a new create' });
    await new Promise((r) => setTimeout(r, 120));
    expect(vms.attempt).toHaveBeenCalledTimes(1); // no further reads
    expect(onEnd).not.toHaveBeenCalled();
    await userEvent.click(btn);
    expect(onStartNew).toHaveBeenCalledTimes(1);
  });
  describe('"Mark as checked in Azure…" on a given-up (reaped-unresolved) attempt — the audited operator action (T8)', () => {
    const CONSEQUENCE = 'The app stops listing this attempt and frees its own bookkeeping. Nothing in Azure changes: any resource you saw there — a VM, a disk, a public IP — stays yours to delete, and a disk or public IP keeps billing until you do.';
    it('NOT offered for a deleted box (only a given-up attempt can be marked as checked)', async () => {
      vms.attempt.mockResolvedValue(st('deleted'));
      const d = mount();
      await screen.findByRole('button', { name: 'Start a new create' });
      expect(screen.queryByRole('button', { name: /Mark the create of web-2 as checked in Azure/ })).toBeNull();
      expect(d.onEnd).not.toHaveBeenCalled();
    });
    it('reaped: the dialog states the consequence word for word (no typed name — nothing is destroyed); Cancel changes nothing', async () => {
      vms.attempt.mockResolvedValue(st('reaped-unresolved'));
      const { onEnd } = mount();
      await userEvent.click(await screen.findByRole('button', { name: 'Mark the create of web-2 as checked in Azure' }));
      const dialog = await screen.findByRole('dialog');
      expect(dialog).toHaveTextContent(CONSEQUENCE);
      expect(screen.queryByRole('textbox')).toBeNull(); // light confirm: no typed name
      await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(vms.attempts.markChecked).not.toHaveBeenCalled();
      expect(onEnd).not.toHaveBeenCalled();
    });
    it('Mark as checked sends the request id and ENDS the journal with kind "checked"', async () => {
      vms.attempt.mockResolvedValue(st('reaped-unresolved'));
      vms.attempts.markChecked.mockResolvedValue({ resolved: true, already: false });
      const { onEnd } = mount();
      await userEvent.click(await screen.findByRole('button', { name: 'Mark the create of web-2 as checked in Azure' }));
      await userEvent.click(await screen.findByRole('button', { name: 'Mark as checked' }));
      await waitFor(() => expect(onEnd).toHaveBeenCalledWith({ kind: 'checked' }));
      expect(vms.attempts.markChecked).toHaveBeenCalledWith(payload.requestId);
    });
    it('a refusal (409) is shown in the dialog in the server\'s words and the journal stays open', async () => {
      vms.attempt.mockResolvedValue(st('reaped-unresolved'));
      vms.attempts.markChecked.mockRejectedValue(new ApiError(409, 'this attempt is not waiting for a check (it is deleted)'));
      const { onEnd } = mount();
      await userEvent.click(await screen.findByRole('button', { name: 'Mark the create of web-2 as checked in Azure' }));
      await userEvent.click(await screen.findByRole('button', { name: 'Mark as checked' }));
      expect(await screen.findByText('this attempt is not waiting for a check (it is deleted)')).toBeInTheDocument();
      expect(onEnd).not.toHaveBeenCalled();
    });
  });
  it('a failed READ is said and retried — it never ends the journal', async () => {
    vms.attempt.mockRejectedValueOnce(new Error('network down')).mockResolvedValue(st('pending'));
    const { onEnd } = mount();
    expect(await screen.findByText(/Could not read the status: network down — trying again\./)).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText(/Could not read the status/)).toBeNull()); // the next read worked
    expect(onEnd).not.toHaveBeenCalled();
  });
});

describe('a 404 means "not reserved yet" — the SAME journaled submission is sent again with the SAME id', () => {
  it('re-sends the journal\'s exact payload; success ends the journal with the box', async () => {
    vms.attempt.mockRejectedValue(api4xx(404));
    vms.create.mockResolvedValue({ id: 'v1' });
    const { onEnd } = mount();
    await waitFor(() => expect(onEnd).toHaveBeenCalledWith({ kind: 'succeeded', boxId: 'v1', name: 'web-2' }));
    expect(vms.create).toHaveBeenCalledTimes(1);
    expect(vms.create).toHaveBeenCalledWith(payload); // the very object: same requestId, never a re-read of the form
  });
  it('a no-attempt rejection of that re-send ends the journal; any other answer keeps it and retries', async () => {
    vms.attempt.mockRejectedValue(api4xx(404));
    vms.create.mockRejectedValueOnce(api4xx(409, { code: 'CREATE_IN_PROGRESS' })).mockRejectedValueOnce(api4xx(400, { attempt: 'none' }));
    const { onEnd } = mount();
    expect(await screen.findByText(/Sending it again did not work: m409 — trying again\./)).toBeInTheDocument();
    await waitFor(() => expect(onEnd).toHaveBeenCalledWith({ kind: 'none', message: 'm400' }));
    expect(vms.create).toHaveBeenCalledTimes(2);
    expect(vms.create.mock.calls.every(([p]) => p === payload)).toBe(true);
  });
});
