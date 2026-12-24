import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import type { PlatformRefundHold, PlatformSubRow } from '../api';
vi.mock('../api', async original => ({ ...(await original<typeof import('../api')>()), api: { platformBilling: { previewRefundHold: vi.fn(), refreshRefundHold: vi.fn() } } }));
import { api } from '../api';
import { HeldRefunds } from './SaasPlatform';
const digest = 'a'.repeat(64);
const review = { revision: 2, snapshotDigest: digest, heldSince: '2026-09-25T00:00:00.000Z', snapshotAt: '2026-09-26T00:00:00.000Z', detailsComplete: true,
  sources: ['re_one', 're_two'].map((refundId, i) => ({ refundId, paymentIntentId: 'pi_one', invoiceIds: ['in_one'], amount: 1000 + i * 1000, currency: 'usd', createdAt: '2026-09-20T00:00:00.000Z', status: 'succeeded' as const, observedKind: 'unlabelled' as const, mode: 'test' as const })) };
const d1: PlatformRefundHold = { subscriptionId: 'sub_one', currency: 'usd', reason: 'unlabelled-prior-refund', unlabelledAmount: 3000, unlabelledCount: 2, ifService: 2000, ifGoodwill: 5000, review };
const outside: PlatformRefundHold = { subscriptionId: 'sub_one', currency: 'usd', reason: 'unclassified-invoice-line', lines: [], review };
const actions = { busy: null, onReload: vi.fn(async () => {}), onDecide: vi.fn(async () => {}), onResolveOutside: vi.fn(async () => {}) };
function view(hold = d1) { return <MantineProvider><HeldRefunds rows={[{ rootOrgId: 'org', orgName: 'Acme', refundHolds: [hold] } as PlatformSubRow]} {...actions} /></MantineProvider>; }
async function choose(id: string, name: string) { await userEvent.click(screen.getByLabelText(`Purpose of refund ${id}`, { selector: 'input' })); await userEvent.click(screen.getByRole('option', { name })); }
const preview = { subscriptionId: 'sub_one', revision: 2, snapshotDigest: digest, previewDigest: 'b'.repeat(64), amount: 4000, currency: 'usd' };
beforeEach(() => { vi.mocked(api.platformBilling.previewRefundHold).mockResolvedValue({ preview }); });
afterEach(() => vi.clearAllMocks());
describe('granular held-refund review', () => {
  it('identifies each source and safe mode URL, previews mixed purposes without paying, then confirms the exact amount', async () => {
    render(view());
    expect(screen.getByText(/Held since 2026-09-25/)).toBeTruthy();
    for (const link of screen.getAllByRole('link')) expect(link).toHaveAttribute('href', 'https://dashboard.stripe.com/test/payments');
    await choose('re_one', 'Returned service value — subtract it');
    expect(screen.getByRole('button', { name: 'Preview refund amount' })).toBeDisabled();
    await choose('re_two', 'Goodwill gesture — do not subtract it');
    await userEvent.click(screen.getByRole('button', { name: 'Preview refund amount' }));
    expect(api.platformBilling.previewRefundHold).toHaveBeenCalledWith('org', { subscriptionId: 'sub_one', revision: 2, snapshotDigest: digest, decisions: [{ refundId: 're_one', treatAs: 'service' }, { refundId: 're_two', treatAs: 'goodwill' }] });
    expect(actions.onDecide).not.toHaveBeenCalled();
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm refund $40.00' }));
    expect(actions.onDecide).toHaveBeenCalledWith('org', expect.objectContaining({ previewDigest: preview.previewDigest, snapshotDigest: digest }));
    expect(screen.getByRole('button', { name: 'Preview refund amount' })).toBeDisabled();
  });
  it('same revision with changed checkpoint digest clears choices and preview rather than rebinding old consent', async () => {
    const rendered = render(view()); await choose('re_one', 'Returned service value — subtract it'); await choose('re_two', 'Goodwill gesture — do not subtract it');
    await userEvent.click(screen.getByRole('button', { name: 'Preview refund amount' })); await screen.findByRole('button', { name: 'Confirm refund $40.00' });
    rendered.rerender(view({ ...d1, review: { ...review, snapshotDigest: 'c'.repeat(64) } }));
    expect(screen.queryByRole('button', { name: 'Confirm refund $40.00' })).toBeNull(); expect(screen.getByRole('button', { name: 'Preview refund amount' })).toBeDisabled();
    expect(screen.getByLabelText('Purpose of refund re_one', { selector: 'input' })).toHaveValue('');
  });
  it('preview409 clears choices and reloads current state', async () => {
    vi.mocked(api.platformBilling.previewRefundHold).mockRejectedValue(Object.assign(new Error('History changed'), { status: 409 }));
    render(view()); await choose('re_one', 'Returned service value — subtract it'); await choose('re_two', 'Goodwill gesture — do not subtract it');
    await userEvent.click(screen.getByRole('button', { name: 'Preview refund amount' }));
    await waitFor(() => expect(actions.onReload).toHaveBeenCalledOnce()); expect(actions.onDecide).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Preview refund amount' })).toBeDisabled();
  });
  it('a Stripe service label is immutable and unknown mode never gains a guessed dashboard link', () => {
    render(view({ ...d1, review: { ...review, sources: [{ ...review.sources[0], observedKind: 'service', mode: 'unknown' }] } }));
    expect(screen.queryByLabelText(/Purpose of refund/)).toBeNull(); expect(screen.queryByRole('link')).toBeNull(); expect(screen.getByText(/Stripe label: service/)).toBeTruthy();
  });
  it.each([['12.34', 1234], ['0', 0], ['', undefined]] as const)('outside statement %s records exact minor units or explicit omission', async (text, amountMinor) => {
    render(view(outside)); await userEvent.click(screen.getByRole('button', { name: /I settled this/ }));
    if (text) await userEvent.type(screen.getByLabelText('Amount settled outside (optional)'), text);
    await userEvent.click(screen.getByRole('button', { name: /confirm it is settled/ }));
    expect(actions.onResolveOutside).toHaveBeenCalledWith('org', 'sub_one', { revision: 2, snapshotDigest: digest }, amountMinor === undefined ? undefined : { amountMinor, currency: 'usd' });
  });
  it('same revision/new digest clears an outside statement and its confirmation', async () => {
    const r = render(view(outside)); await userEvent.click(screen.getByRole('button', { name: /I settled this/ })); await userEvent.type(screen.getByLabelText('Amount settled outside (optional)'), '12.34');
    r.rerender(view({ ...outside, review: { ...review, snapshotDigest: 'c'.repeat(64) } }));
    expect(screen.queryByLabelText('Amount settled outside (optional)')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: /I settled this/ })); expect(screen.getByLabelText('Amount settled outside (optional)')).toHaveValue('');
  });
  it('invalid fractional minor amount is not silently rounded; unknown currency still permits omission', async () => {
    const r = render(view(outside)); await userEvent.click(screen.getByRole('button', { name: /I settled this/ })); await userEvent.type(screen.getByLabelText('Amount settled outside (optional)'), '1.001');
    expect(screen.getByRole('button', { name: /confirm it is settled/ })).toBeDisabled();
    r.rerender(view({ ...outside, currency: 'xyz', review: { ...review, snapshotDigest: 'c'.repeat(64) } })); await userEvent.click(screen.getByRole('button', { name: /I settled this/ }));
    expect(screen.getByLabelText('Amount settled outside (optional)')).toBeDisabled(); expect(screen.getByRole('button', { name: /confirm it is settled/ })).toBeEnabled();
  });
});
