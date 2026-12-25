import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import { useState } from 'react';
import type { KeptDiskV1 } from '@idlezero/contracts';

vi.mock('../../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api')>()),
  api: { mt: { disks: { kept: vi.fn() } } },
}));
import { api } from '../../api';
import { DataDiskChoice, keptDiskEstimateLine, type DataDiskMode, type KeptCheck } from './DataDiskChoice';

const kept = (api.mt.disks as unknown as { kept: ReturnType<typeof vi.fn> }).kept;
const disk = (over: Partial<KeptDiskV1> = {}): KeptDiskV1 => ({
  id: '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Compute/disks/d1', name: 'd1', instanceId: 'u1', accountId: 'ac1',
  accountName: 'acme', sizeGiB: 64, sku: 'StandardSSD_LRS', region: 'eastus', zones: [], monthlyCost: 4.8, currency: 'USD',
  fromBox: { name: 'old-box', operationId: 'op_1' }, keptSince: null, deleting: false, ...over,
});
afterEach(() => vi.resetAllMocks());

/** The wizard's state around the control, so the test sees exactly what the wizard would be allowed to submit. */
function Harness({ live = true, region = 'eastus', onCheck }: { live?: boolean; region?: string; onCheck: (c: KeptCheck, id: string | null) => void }) {
  const [mode, setMode] = useState<DataDiskMode>('none');
  const [gb, setGb] = useState(0);
  const [id, setId] = useState<string | null>(null);
  return (
    <MantineProvider>
      <DataDiskChoice accountId="ac1" region={region} live={live} mode={mode} onMode={setMode} dataDiskGb={gb} onDataDiskGb={setGb}
        dataDiskError={null} keptId={id} onKept={(next, check) => { setId(next); onCheck(check, next); }} />
    </MantineProvider>
  );
}

describe('DataDiskChoice — a kept disk only when verified (design §4)', () => {
  it('the choice carries a visible "Data disk" label that names the radio group (vision audit)', () => {
    render(<Harness onCheck={vi.fn()} />);
    expect(screen.getByText('Data disk')).toBeVisible();
    expect(screen.getByRole('radiogroup', { name: 'Data disk' })).toBeTruthy();
  });

  it('outside Live the Kept option is disabled and says why', async () => {
    render(<Harness live={false} onCheck={vi.fn()} />);
    expect(screen.getByRole('radio', { name: 'Kept disk' })).toBeDisabled();
    expect(screen.getByText(/only for a real box/i)).toBeTruthy();
    expect(kept).not.toHaveBeenCalled();
  });

  it('loading, a failed read and an unreadable account each block submission and say so', async () => {
    const onCheck = vi.fn();
    kept.mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce({ disks: [], unavailable: [{ accountId: 'ac1', accountName: 'acme', reason: 'forbidden' }] });
    render(<Harness onCheck={onCheck} />);
    await userEvent.click(screen.getByRole('radio', { name: 'Kept disk' }));
    expect(await screen.findByText('Could not read the kept disks: timeout')).toBeTruthy();
    expect(onCheck).toHaveBeenLastCalledWith(expect.objectContaining({ ok: false }), null);
    await userEvent.click(screen.getByRole('button', { name: /retry/i }));
    expect(await screen.findByText('Could not read the disks of acme: forbidden')).toBeTruthy();
    expect(onCheck).toHaveBeenLastCalledWith(expect.objectContaining({ ok: false, reason: 'Could not read the disks of acme' }), null);
    expect(screen.queryByText(/No kept disk of this account/)).toBeNull(); // "empty" only when the account WAS read
  });

  it('lists only disks a NEW (regional) box can take; identity-less ones disabled; a fitting pick is ok to submit', async () => {
    const onCheck = vi.fn();
    kept.mockResolvedValue({ disks: [
      disk(), disk({ id: 'z', name: 'zonal', zones: ['1'], sku: 'Premium_LRS' }), disk({ id: 'n', name: 'noid', instanceId: null }),
      disk({ id: 'o', name: 'other-acct', accountId: 'ac9' }), disk({ id: 'w', name: 'west', region: 'westeurope' }),
    ], unavailable: [] });
    render(<Harness onCheck={onCheck} />);
    await userEvent.click(screen.getByRole('radio', { name: 'Kept disk' }));
    await userEvent.click(await screen.findByRole('textbox', { name: 'Kept disk' }));
    const names = screen.getAllByRole('option').map((o) => o.textContent);
    expect(names).toEqual(['d1 · 64 GiB · from old-box', expect.stringMatching(/^noid .*identity/)]);
    expect(screen.getByRole('option', { name: /noid/ }).getAttribute('data-combobox-disabled')).toBe('true');
    await userEvent.click(screen.getByRole('option', { name: /^d1/ }));
    await waitFor(() => expect(onCheck).toHaveBeenLastCalledWith(expect.objectContaining({ ok: true, disk: expect.objectContaining({ name: 'd1' }) }), expect.stringMatching(/d1$/)));
  });

  it('an account read but nothing fitting is the empty message', async () => {
    kept.mockResolvedValue({ disks: [disk({ zones: ['2'], sku: 'Premium_LRS' })], unavailable: [] });
    render(<Harness onCheck={vi.fn()} />);
    await userEvent.click(screen.getByRole('radio', { name: 'Kept disk' }));
    expect(await screen.findByText('No kept disk of this account can be used in this region.')).toBeTruthy();
  });

  it('the estimate line never shows the kept disk as $0', () => {
    expect(keptDiskEstimateLine(disk())).toBe('Kept disk: no additional cost — it already bills about $4.80 per month');
    expect(keptDiskEstimateLine(disk({ monthlyCost: null }))).toMatch(/already billing \(price unknown\)/);
  });
});
