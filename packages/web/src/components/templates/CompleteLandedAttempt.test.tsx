import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import { CompleteLandedAttempt } from './CompleteLandedAttempt';
import { api } from '../../api';
import { handle, resetMockState, setScenario, setRole } from '@idlezero/web-mock';
vi.mock('../../api', () => ({ api: { mt: { vms: { attempt: vi.fn(), attempts: { verifyComplete: vi.fn(), attestComplete: vi.fn() } } } } }));
const attempt = vi.mocked(api.mt.vms.attempt), verify = vi.mocked(api.mt.vms.attempts.verifyComplete), attest = vi.mocked(api.mt.vms.attempts.attestComplete);
const revision = '1'.repeat(64), requestId = '5d0b9c77-61aa-4f3e-8e12-9b7a4c1d2e55';
const snapshot = { requestId, state: 'landed-incomplete' as const, boxId: 'box1', completionRevision: revision, leftovers: [{ kind: 'data-disk', id: '/disk', name: 'current-data-disk', status: 'unknown' as const }] };
function mount() { const onComplete = vi.fn(), onRefused = vi.fn(); render(<MantineProvider><CompleteLandedAttempt requestId={requestId} name="box" onComplete={onComplete} onRefused={onRefused} /></MantineProvider>); return { onComplete, onRefused }; }
beforeEach(() => { attempt.mockResolvedValue(snapshot); });
afterEach(() => vi.resetAllMocks());
describe('landed completion confirmation', () => {
  it('shows the freshly read missing parts and requires a reason before recording an attestation', async () => {
    const user = userEvent.setup(), { onComplete } = mount();
    attest.mockResolvedValue({ completed: true, already: false, boxId: 'box1', completion: { kind: 'operator-attested', actorUserId: 'u1', at: '2026-11-03T00:00:00Z', reason: 'Checked myself' } });
    await user.click(screen.getByRole('button', { name: 'Accept completion yourself…' }));
    expect(await screen.findByText(/current-data-disk/)).toBeInTheDocument();
    expect(screen.getByText(/operator attestation/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Record my attestation' })).toBeDisabled();
    await user.type(screen.getByLabelText(/Reason for accepting completion/), 'Checked myself');
    await user.click(screen.getByRole('button', { name: 'Record my attestation' }));
    await waitFor(() => expect(attest).toHaveBeenCalledWith(requestId, revision, 'Checked myself'));
    expect(onComplete).toHaveBeenCalledOnce(); expect(verify).not.toHaveBeenCalled();
  });
  it('keeps a stale/refused confirmation visible and refreshes the caller without reporting completion', async () => {
    const user = userEvent.setup(), { onComplete, onRefused } = mount(); attest.mockRejectedValue(new Error('Attempt changed; review it again'));
    await user.click(screen.getByRole('button', { name: 'Accept completion yourself…' }));
    await user.type(await screen.findByLabelText(/Reason for accepting completion/), 'My review');
    await user.click(screen.getByRole('button', { name: 'Record my attestation' }));
    expect(await screen.findByText('Attempt changed; review it again')).toBeInTheDocument();
    expect(onComplete).not.toHaveBeenCalled(); expect(onRefused).toHaveBeenCalledOnce();
  });
  it('requests fresh technical verification and leaves the attempt open when evidence is unreadable', async () => {
    const user = userEvent.setup(), { onComplete } = mount(); verify.mockRejectedValue(new Error('Fresh Azure evidence is incomplete'));
    await user.click(screen.getByRole('button', { name: 'Verify completion in Azure' }));
    expect(await screen.findByText('Fresh Azure evidence is incomplete')).toBeInTheDocument();
    expect(verify).toHaveBeenCalledWith(requestId, revision); expect(attest).not.toHaveBeenCalled(); expect(onComplete).not.toHaveBeenCalled();
  });
  it('mock contract keeps technical evidence unresolved and preserves operator provenance and idempotence', () => {
    resetMockState(); setScenario('templates-two'); setRole('admin');
    const route = `/mt/vms/attempts/${requestId}`;
    expect(handle('POST', route + '/verify-complete', { expectedRevision: revision }).status).toBe(409);
    expect(handle('POST', route + '/attest-complete', { expectedRevision: revision, reason: '' }).status).toBe(400);
    const input = { expectedRevision: revision, reason: 'Accepted after checking' };
    expect(handle('POST', route + '/attest-complete', input).body).toMatchObject({ completed: true, already: false });
    expect(handle('POST', route + '/attest-complete', input).body).toMatchObject({ already: true });
    expect(handle('GET', route, undefined).body).toMatchObject({ state: 'succeeded', resolvedBy: 'operator-attested', completion: { acceptedUnverified: [{ kind: 'data-disk' }] } });
    setRole('auditor'); expect(handle('POST', route + '/attest-complete', input).status).toBe(403);
  });
});
