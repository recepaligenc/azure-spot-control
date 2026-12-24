import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import type { ReactElement } from 'react';

vi.mock('../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api')>()),
  api: {
    mt: {
      platformOrgs: vi.fn(async () => [{ id: 'o1', name: 'Acme', boxes: 2, spend: 12.5, currency: 'USD', state: 'active' }]),
      systemHealth: vi.fn(async () => ({
        reconcile: { lastRunAt: new Date(Date.now() - 42_000).toISOString(), ageSeconds: 42, stale: false, lastRunOk: true, runsLastHour: 59, expectedRunsPerHour: 60, errors: [] },
        fleet: { managedVms: 14, running: 6, evictions24h: 1, capacityBlocked: 0, quotaBlocked: 0 },
        eventDrain: { verdict: 'stalled', intervalSeconds: 60, lastRunAt: new Date(Date.now() - 540_000).toISOString(), ageSeconds: 540, lastRunOk: true, running: false, drained: 0, parked: 0, awaitingCapability: 2, errors: [] },
        asOf: new Date().toISOString(),
      })),
    },
    platformBilling: {
      subscriptions: vi.fn(),
      invoices: vi.fn(),
      cancel: vi.fn(),
      terminate: vi.fn(),
      refundRetry: vi.fn(),
      decideRefundHold: vi.fn(), previewRefundHold: vi.fn(), refreshRefundHold: vi.fn(),
      resolveRefundOutside: vi.fn(),
      reconcile: vi.fn(),
      reconcileStatus: vi.fn(),
    },
  },
}));
import { api } from '../api';
import { SaasPlatform } from './SaasPlatform';

const subsApi = api.platformBilling.subscriptions as unknown as ReturnType<typeof vi.fn>;
const cancelApi = api.platformBilling.cancel as unknown as ReturnType<typeof vi.fn>;
const terminateApi = api.platformBilling.terminate as unknown as ReturnType<typeof vi.fn>;
const invoicesApi = api.platformBilling.invoices as unknown as ReturnType<typeof vi.fn>;
const reconcileApi = api.platformBilling.reconcile as unknown as ReturnType<typeof vi.fn>;
const reconcileStatusApi = api.platformBilling.reconcileStatus as unknown as ReturnType<typeof vi.fn>;
const refundRetryApi = api.platformBilling.refundRetry as unknown as ReturnType<typeof vi.fn>;
const previewHoldApi = api.platformBilling.previewRefundHold as unknown as ReturnType<typeof vi.fn>;
const decideHoldApi = api.platformBilling.decideRefundHold as unknown as ReturnType<typeof vi.fn>;
const resolveOutsideApi = api.platformBilling.resolveRefundOutside as unknown as ReturnType<typeof vi.fn>;

const ROW = {
  rootOrgId: 'oRoot', orgName: 'Acme', planTier: 'professional', planLabel: 'Professional', status: 'active',
  billingInterval: 'month' as const, currentPeriodEnd: '2026-08-19T00:00:00.000Z', pendingDowngradeTier: null,
  stripeSubscriptionId: 'sub_1', lastStripeEventAt: '2026-07-19T00:00:00.000Z', needsReconcile: false, updatedAt: '2026-07-19T00:00:00.000Z',
};
const render1 = (ui: ReactElement) => render(<MantineProvider>{ui}</MantineProvider>);
afterEach(() => vi.clearAllMocks());

describe('SaasPlatform — billing oversight panel', () => {
  it('renders subscriptions with the tier × monthly/yearly breakdown', async () => {
    subsApi.mockResolvedValue({ subscriptions: [ROW], summary: { professional: { month: 3, year: 1, unknown: 0 } } });
    render1(<SaasPlatform />);
    expect(await screen.findByText('Subscriptions & billing')).toBeInTheDocument();
    expect(screen.getByText(/professional: 3 monthly · 1 yearly/)).toBeInTheDocument();
    expect(screen.getByText('Professional')).toBeInTheDocument();
    expect(screen.getByText('Monthly')).toBeInTheDocument();
  });

  it('force-cancel is a TWO-step choice (period end vs immediately) — one click never cancels', async () => {
    subsApi.mockResolvedValue({ subscriptions: [ROW], summary: {} });
    cancelApi.mockResolvedValue({ canceled: true, immediate: false });
    render1(<SaasPlatform />);
    await userEvent.click(await screen.findByRole('button', { name: /Cancel Acme's subscription$/ }));
    expect(cancelApi).not.toHaveBeenCalled(); // first click only opens the choice
    await userEvent.click(screen.getByRole('button', { name: /at period end/i }));
    expect(cancelApi).toHaveBeenCalledWith('oRoot', false, 'sub_1'); // carries the row's subscription (R7-02)
    expect(await screen.findByText(/cancel at period end/)).toBeInTheDocument();
  });

  /**
   * D17 (2026-09-24): the server now REFUSES an immediate cancel for a workspace that used the service, and the
   * refusal carries the reason and the alternative. That is worth nothing if the console swallows it — so the
   * operator seeing the server's own words is asserted, not assumed from reading the handler.
   */
  it('a refused immediate cancel shows the server\'s reason, including what to do instead', async () => {
    subsApi.mockResolvedValue({ subscriptions: [ROW], summary: {} });
    cancelApi.mockRejectedValue(new Error('this workspace has used the service — the plan runs to the end of the period it was paid for and nothing is refunded. Cancel at period end instead. Nothing was canceled.'));
    render1(<SaasPlatform />);
    await userEvent.click(await screen.findByRole('button', { name: /Cancel Acme's subscription$/ }));
    await userEvent.click(screen.getByRole('button', { name: /immediately/i }));
    expect(await screen.findByText(/has used the service/)).toBeInTheDocument();
    expect(screen.getByText(/Cancel at period end instead/)).toBeInTheDocument();
  });

  /**
   * D18 (2026-09-24) — ending an ABUSIVE or FRAUDULENT account. It refunds nothing and cannot be undone, so it
   * follows the destructive-action canon: consequences shown, the org name RE-TYPED, and a mandatory reason.
   */
  describe('terminate for abuse (D18)', () => {
    const open = async () => {
      subsApi.mockResolvedValue({ subscriptions: [ROW], summary: {} });
      render1(<SaasPlatform />);
      await userEvent.click(await screen.findByRole('button', { name: /Terminate Acme's subscription for abuse/ }));
    };

    it('shows what it costs the customer before anything can be pressed', async () => {
      await open();
      expect(await screen.findByText(/refunds nothing/)).toBeInTheDocument();
      expect(screen.getByText(/cannot be undone/)).toBeInTheDocument();
      expect(await screen.findByRole('button', { name: /Confirm termination of Acme/ })).toBeDisabled();
    });

    it('stays disabled until the org name matches AND a real reason is given', async () => {
      await open();
      const confirm = () => screen.getByRole('button', { name: /Confirm termination of Acme/ });
      await screen.findByLabelText(/Type Acme to confirm/); // the modal's transition
      await userEvent.type(await screen.findByLabelText(/Type Acme to confirm/), 'Acme');
      expect(confirm()).toBeDisabled();                                    // name alone is not enough
      await userEvent.type(await screen.findByLabelText(/Reason for terminating/), 'abuse');
      expect(confirm()).toBeDisabled();                                    // a throwaway reason is not enough
      await userEvent.type(await screen.findByLabelText(/Reason for terminating/), ' — three chargebacks');
      expect(confirm()).toBeEnabled();
      expect(terminateApi).not.toHaveBeenCalled();                         // nothing fired while typing
    });

    it('a WRONG org name keeps it disabled — the wrong customer is never cut off', async () => {
      await open();
      await userEvent.type(await screen.findByLabelText(/Type Acme to confirm/), 'acme');  // case differs
      await userEvent.type(await screen.findByLabelText(/Reason for terminating/), 'chargeback fraud confirmed');
      expect(await screen.findByRole('button', { name: /Confirm termination of Acme/ })).toBeDisabled();
    });

    it('sends the reason AND the row\'s subscription id, then reports that nothing was refunded', async () => {
      terminateApi.mockResolvedValue({ terminated: true, refunded: false, reason: 'chargeback fraud confirmed' });
      await open();
      await userEvent.type(await screen.findByLabelText(/Type Acme to confirm/), 'Acme');
      await userEvent.type(await screen.findByLabelText(/Reason for terminating/), 'chargeback fraud confirmed');
      await userEvent.click(await screen.findByRole('button', { name: /Confirm termination of Acme/ }));
      expect(terminateApi).toHaveBeenCalledWith('oRoot', 'chargeback fraud confirmed', 'sub_1');
      expect(await screen.findByText(/nothing was refunded/)).toBeInTheDocument();
    });

    it('an already-canceled subscription cannot be terminated — the control is disabled, like Cancel', async () => {
      subsApi.mockResolvedValue({ subscriptions: [{ ...ROW, status: 'canceled' }], summary: {} });
      render1(<SaasPlatform />);
      expect(await screen.findByRole('button', { name: /Terminate Acme's subscription for abuse/ })).toBeDisabled();
    });

    it('a server refusal is shown, not swallowed', async () => {
      terminateApi.mockRejectedValue(new Error('a refund for this subscription is still planned — resolve or retry it first'));
      await open();
      await userEvent.type(await screen.findByLabelText(/Type Acme to confirm/), 'Acme');
      await userEvent.type(await screen.findByLabelText(/Reason for terminating/), 'chargeback fraud confirmed');
      await userEvent.click(await screen.findByRole('button', { name: /Confirm termination of Acme/ }));
      expect(await screen.findByText(/still planned/)).toBeInTheDocument();
    });
  });

  it('Invoices opens the org invoice list with Stripe links', async () => {
    subsApi.mockResolvedValue({ subscriptions: [ROW], summary: {} });
    invoicesApi.mockResolvedValue({ invoices: [{ id: 'in_1', number: 'ACME-1', created: '2026-07-01T00:00:00.000Z', amountDue: 4900, amountPaid: 4900, currency: 'usd', status: 'paid', hostedInvoiceUrl: 'https://stripe/i', invoicePdf: null }] });
    render1(<SaasPlatform />);
    await userEvent.click(await screen.findByRole('button', { name: /Show Acme's invoices/ }));
    expect(await screen.findByText('Invoices — Acme')).toBeInTheDocument();
    expect(screen.getByText('ACME-1')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'View' })).toHaveAttribute('href', 'https://stripe/i');
  });

  it('Sync with Stripe is ASYNC: starts a job, then shows the completed outcome and refreshes the table', async () => {
    subsApi.mockResolvedValue({ subscriptions: [ROW], summary: {} });
    const running = { status: 'running', startedAt: 'x', total: 2, processed: 0, synced: 0, failed: [] };
    reconcileApi.mockResolvedValue({ started: true, job: running });
    reconcileStatusApi.mockResolvedValue({ job: { ...running, status: 'completed', processed: 2, synced: 2 } });
    render1(<SaasPlatform />);
    await userEvent.click(await screen.findByRole('button', { name: /Reconcile all subscriptions/ }));
    expect(await screen.findByText(/Synced 2\/2 subscription/)).toBeInTheDocument();
    expect(subsApi.mock.calls.length).toBeGreaterThanOrEqual(2); // the table reloads on completion
  });

  it('while the job runs, LIVE progress is shown (polling keeps going)', async () => {
    subsApi.mockResolvedValue({ subscriptions: [ROW], summary: {} });
    const running = { status: 'running', startedAt: 'x', total: 240, processed: 12, synced: 12, failed: [] };
    reconcileApi.mockResolvedValue({ started: true, job: running });
    reconcileStatusApi.mockResolvedValue({ job: { ...running, processed: 37, synced: 36, failed: [{ rootOrgId: 'oX', reason: 'boom' }] } });
    render1(<SaasPlatform />);
    await userEvent.click(await screen.findByRole('button', { name: /Reconcile all subscriptions/ }));
    expect(await screen.findByText(/Syncing with Stripe… 37\/240 \(1 failed\)/)).toBeInTheDocument();
  });
});

describe('SaasPlatform — immediate-cancel refund outcomes (owner rule 2026-07-19)', () => {
  const doImmediateCancel = async () => {
    render1(<SaasPlatform />);
    await userEvent.click(await screen.findByRole('button', { name: /Cancel Acme's subscription$/ }));
    await userEvent.click(screen.getByRole('button', { name: /immediately/i }));
  };

  it('a started refund is announced with its amount (never a silent cancel)', async () => {
    subsApi.mockResolvedValue({ subscriptions: [ROW], summary: {} });
    cancelApi.mockResolvedValue({ canceled: true, immediate: true, refund: { amount: 2450, currency: 'usd', refunds: [{ paymentIntent: 'pi_1', amount: 2450, refundId: 're_1', status: 'pending' }], error: null } });
    await doImmediateCancel();
    expect(await screen.findByText(/\$24\.50 refund started/)).toBeInTheDocument();
  });

  /**
   * A failed refund must leave a way to finish it — and that way is now the row's own control, fed by the
   * server's count of what the org still owes. The button used to live in the error alert off a single
   * component slot, which meant two orgs in play could aim it at the wrong one; the alert now only reports.
   *
   * This exercises the real round-trip: cancel fails → the list is re-read and the row says one refund is
   * outstanding → the operator presses Retry on that row → the list is re-read again and the control retires.
   */
  it('a FAILED refund reports the error and leaves the row Retry action to finish it', async () => {
    subsApi.mockResolvedValueOnce({ subscriptions: [ROW], summary: {} })            // first paint: nothing owed
      .mockResolvedValueOnce({ subscriptions: [{ ...ROW, refundsNeedingAction: 1 }], summary: {} }) // after the failed cancel
      .mockResolvedValue({ subscriptions: [{ ...ROW, refundsNeedingAction: 0 }], summary: {} });    // after the retry
    cancelApi.mockResolvedValue({ canceled: true, immediate: true, refund: { amount: 2450, currency: 'usd', refunds: [], error: 'stripe down' } });
    refundRetryApi.mockResolvedValue({ refund: { amount: 2450, currency: 'usd', refunds: [{ paymentIntent: 'pi_1', amount: 2450, refundId: 're_2', status: 'pending' }], deferred: 0, error: null } });

    await doImmediateCancel();
    expect(await screen.findByText(/refund FAILED: stripe down/)).toBeInTheDocument();

    // The way to finish it is on the ROW, and it is there because the SERVER says the money is still owed.
    const retry = await screen.findByRole('button', { name: /Retry 1 outstanding refund/ });
    await userEvent.click(retry);
    expect(refundRetryApi).toHaveBeenCalledWith('oRoot');

    expect(await screen.findByText(/\$24\.50 refund started/)).toBeInTheDocument();
    // Resolved — the server now reports nothing outstanding, so the action retires on its own.
    await waitFor(() => expect(screen.queryByRole('button', { name: /outstanding refund/ })).not.toBeInTheDocument());
  });

  /**
   * B05 — an INCOMPLETE run is a third outcome: it succeeded without finishing, and must be told apart from
   * both. Reported as a failure it cries wolf; reported as plain success the operator never comes back.
   */
  it('a CAPPED but successful retry says work remains, without calling the run a failure', async () => {
    subsApi.mockResolvedValue({ subscriptions: [{ ...ROW, refundsNeedingAction: 4 }], summary: {} });
    refundRetryApi.mockResolvedValue({ refund: { amount: 2450, currency: 'usd', refunds: [], deferred: 3, error: null } });
    render1(<SaasPlatform />);
    await userEvent.click(await screen.findByRole('button', { name: /Retry 4 outstanding refund/ }));

    expect(await screen.findByText(/3 more record\(s\) still need action/)).toBeInTheDocument();
    expect(screen.queryByText(/Refund retry failed again/)).not.toBeInTheDocument();
    // And the row control is still there to press again.
    expect(screen.getByRole('button', { name: /outstanding refund/ })).toBeInTheDocument();
  });

  it('the retry re-reads server state rather than adjusting the count locally', async () => {
    // Both answers queued BEFORE the render: the mount effect fires asynchronously, so overriding the mock
    // after render1 replaced the answer the FIRST load was about to receive.
    // The second answer is 7, deliberately HIGHER. A 2→1 pair is satisfied by an implementation that fetches,
    // discards the response and decrements locally; only a number it could not have derived proves the rendered
    // count comes from the server.
    subsApi.mockResolvedValueOnce({ subscriptions: [{ ...ROW, refundsNeedingAction: 2 }], summary: {} })
      .mockResolvedValue({ subscriptions: [{ ...ROW, refundsNeedingAction: 7 }], summary: {} });
    refundRetryApi.mockResolvedValue({ refund: { amount: 2450, currency: 'usd', refunds: [], deferred: 0, error: null } });
    render1(<SaasPlatform />);
    const retry = await screen.findByRole('button', { name: /Retry 2 outstanding refund/ });
    await userEvent.click(retry);
    /**
     * Asserts the RENDERED result, not merely that another request went out. Checking the call count alone
     * passes against an implementation that fetches and throws the answer away, deriving the number locally —
     * which is precisely the local-state drift this design removes.
     */
    expect(await screen.findByRole('button', { name: /Retry 7 outstanding refund/ })).toBeInTheDocument();
  });

  /**
   * R7-02 — the press carries the subscription the ROW was showing, so a stale screen cannot cancel (and refund)
   * a replacement subscription the operator never saw. The server refuses a mismatch; this is the half that
   * makes the refusal possible.
   */
  /**
   * R8-01 — the confirmation must remember WHICH subscription the operator was cancelling.
   *
   * Holding only the org id meant a refresh landing while the confirmation was open swapped the row underneath
   * it, and "Immediately" then submitted the NEW subscription. The server's mismatch check cannot catch that:
   * the request names the current subscription, so it is accepted, and the operator has cancelled and refunded
   * something they never chose.
   */
  it.each([
    ['Immediately', /immediately/i, true],
    ['At period end', /at period end/i, false],
  ])('R8-01: the %s confirmation keeps the subscription it was opened for, even if the row refreshes', async (_label, pattern, immediate) => {
    // The replacement row differs VISIBLY (status), so the test can prove the refreshed data actually rendered
    // rather than merely that another fetch happened — otherwise an implementation that discards the response
    // and submits the stale row's id passes for the wrong reason.
    subsApi.mockResolvedValueOnce({ subscriptions: [ROW], summary: {} })
      .mockResolvedValue({ subscriptions: [{ ...ROW, stripeSubscriptionId: 'sub_REPLACEMENT', status: 'past_due' }], summary: {} });
    cancelApi.mockResolvedValue({ canceled: true, immediate, refund: null });
    render1(<SaasPlatform />);

    // Open the confirmation against the subscription on screen...
    await userEvent.click(await screen.findByRole('button', { name: /Cancel Acme's subscription$/ }));
    // ...then a Stripe reconcile sweep lands and replaces it.
    const running = { status: 'running', startedAt: 'x', total: 1, processed: 0, synced: 0, failed: [] };
    reconcileApi.mockResolvedValue({ started: true, job: running });
    reconcileStatusApi.mockResolvedValue({ job: { ...running, status: 'completed', processed: 1, synced: 1 } });
    await userEvent.click(screen.getByRole('button', { name: /Reconcile all subscriptions/ }));
    // The REPLACEMENT is really on screen now — this is the assertion that makes the rest mean something.
    expect(await screen.findByText(/past_due/i)).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: pattern }));

    // Exactly one call, naming what the operator chose — never the replacement that arrived behind it.
    expect(cancelApi).toHaveBeenCalledTimes(1);
    expect(cancelApi).toHaveBeenCalledWith('oRoot', immediate, 'sub_1');
  });

  it('cancel names the subscription the row was displaying, not just the org', async () => {
    subsApi.mockResolvedValue({ subscriptions: [ROW], summary: {} });
    cancelApi.mockResolvedValue({ canceled: true, immediate: true, refund: null });
    await doImmediateCancel();
    expect(cancelApi).toHaveBeenCalledWith('oRoot', true, ROW.stripeSubscriptionId);
  });

  /**
   * R6-02 — a failed REFRESH must not take the screen with it. It used to replace the whole panel, so a re-read
   * failing right after a refund hid the outstanding-money row and every control that could act on it.
   */
  it('a failed refresh keeps the rows and their Retry action, reporting the failure beside them', async () => {
    subsApi.mockResolvedValueOnce({ subscriptions: [{ ...ROW, refundsNeedingAction: 2 }], summary: {} })
      .mockRejectedValue(new Error('gateway timeout'));
    refundRetryApi.mockResolvedValue({ refund: { amount: 2450, currency: 'usd', refunds: [], deferred: 1, error: null } });
    render1(<SaasPlatform />);
    await userEvent.click(await screen.findByRole('button', { name: /Retry 2 outstanding refund/ }));

    expect(await screen.findByText(/Could not refresh the subscription list/)).toBeInTheDocument();
    // The row — and the only way to finish the refund — survived the failed refresh.
    expect(screen.getByRole('button', { name: /outstanding refund/ })).toBeInTheDocument();
  });

  it('a failed FIRST load still shows the error state — there is nothing behind it to keep', async () => {
    subsApi.mockRejectedValue(new Error('gateway timeout'));
    render1(<SaasPlatform />);
    expect(await screen.findByText(/gateway timeout/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /outstanding refund/ })).not.toBeInTheDocument();
  });

  /**
   * U03 — the Retry that CANNOT be lost.
   *
   * The old Retry existed only in component state, so a refund the server still considered unfinished became
   * unreachable the moment the component remounted, the operator opened another panel, or a second org's flow
   * overwrote the single slot holding it. Here nothing has happened in this session at all: the row simply
   * arrives from the server saying two refunds still need action, and the control is there.
   */
  it('U03: an org with outstanding refunds shows Retry from SERVER state, with no prior session activity', async () => {
    subsApi.mockResolvedValue({ subscriptions: [{ ...ROW, refundsNeedingAction: 2 }], summary: {} });
    render1(<SaasPlatform />);
    const retry = await screen.findByRole('button', { name: /Retry 2 outstanding refund/ });
    expect(retry).toBeInTheDocument();
    refundRetryApi.mockResolvedValue({ refund: { amount: 2450, currency: 'usd', refunds: [], deferred: 0, error: null } });
    await userEvent.click(retry);
    expect(refundRetryApi).toHaveBeenCalledWith('oRoot');
  });

  it('U03: an org with nothing outstanding shows no durable Retry', async () => {
    subsApi.mockResolvedValue({ subscriptions: [{ ...ROW, refundsNeedingAction: 0 }], summary: {} });
    render1(<SaasPlatform />);
    expect(await screen.findByText(/Invoices/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /outstanding refund/ })).not.toBeInTheDocument();
  });

  /**
   * B05 — an INCOMPLETE run is a third outcome, and it must keep the control on screen.
   *
   * One press covers every subscription the org still owes on and is capped, so a press can succeed without
   * finishing. The first version of this told the operator to "press Retry again" while the Retry button lived
   * inside the ERROR alert — which a successful run clears — so the instruction was on screen and the button was
   * not, and the remaining refunds simply sat there. It is not shown as a failure either: nothing failed.
   */
  it('nothing-refundable is stated with its reason, not implied as $0 owed back', async () => {
    subsApi.mockResolvedValue({ subscriptions: [ROW], summary: {} });
    cancelApi.mockResolvedValue({ canceled: true, immediate: true, refund: { amount: 0, currency: 'usd', refunds: [], reason: 'period fully used', error: null } });
    await doImmediateCancel();
    expect(await screen.findByText(/nothing refundable \(period fully used\)/)).toBeInTheDocument();
  });
});

/** Owner decision D1 = BYTYPE-HOLD (2026-09-19): a held refund is decided by a person, between two stated amounts. */
describe('SaasPlatform — refunds waiting for a decision (D1)', () => {
  const REVIEW = { revision: 0, snapshotDigest: 'a'.repeat(64), heldSince: null, snapshotAt: '2026-09-26T00:00:00.000Z', detailsComplete: true, sources: [{ refundId: 're_prior', paymentIntentId: 'pi_prior', invoiceIds: ['in_prior'], amount: 2000, currency: 'usd', createdAt: '2026-09-20T00:00:00.000Z', status: 'succeeded', observedKind: 'unlabelled', mode: 'test' }] };
  const chooseGoodwillAndConfirm = async () => {
    previewHoldApi.mockResolvedValue({ preview: { subscriptionId: 'sub_1', revision: 0, snapshotDigest: REVIEW.snapshotDigest, previewDigest: 'b'.repeat(64), amount: 5000, currency: 'usd' } });
    await userEvent.click(await screen.findByLabelText('Purpose of refund re_prior', { selector: 'input' }));
    await userEvent.click(screen.getByRole('option', { name: 'Goodwill gesture — do not subtract it' }));
    await userEvent.click(screen.getByRole('button', { name: 'Preview refund amount' }));
    expect(decideHoldApi).not.toHaveBeenCalled();
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm refund $50.00' }));
  };
  const HOLD = { review: REVIEW, subscriptionId: 'sub_1', currency: 'usd', reason: 'unlabelled-prior-refund' as const, unlabelledAmount: 2000, unlabelledCount: 1, ifService: 3000, ifGoodwill: 5000 };
  const ODD_LINE = { review: { ...REVIEW, sources: [] }, subscriptionId: 'sub_2', currency: 'usd', reason: 'unclassified-invoice-line' as const,
    lines: [{ invoiceId: 'in_9', amount: 2500, description: 'Onboarding fee' }] };

  it('a held refund shows its source identities and waits for a purpose and explicit preview', async () => {
    subsApi.mockResolvedValue({ subscriptions: [{ ...ROW, refundHolds: [HOLD], refundsNeedingAction: 0 }], summary: {} });
    render1(<SaasPlatform />);
    expect(await screen.findByText('Refunds waiting for a decision')).toBeTruthy();
    expect(screen.getByText(/1 earlier refunds without a label: \$20\.00/)).toBeTruthy();
    expect(screen.getByText('re_prior')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Preview refund amount' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: /Retry .* outstanding refund/ })).toBeNull();
  });

  it('deciding sends WHICH refund and HOW, then reports the refund and re-reads server state', async () => {
    subsApi
      .mockResolvedValueOnce({ subscriptions: [{ ...ROW, refundHolds: [HOLD] }], summary: {} })
      .mockResolvedValue({ subscriptions: [{ ...ROW, refundHolds: [] }], summary: {} });
    decideHoldApi.mockResolvedValue({ refund: { amount: 5000, currency: 'usd', refunds: [], error: null } });
    render1(<SaasPlatform />);
    await chooseGoodwillAndConfirm();
    expect(decideHoldApi).toHaveBeenCalledWith('oRoot', expect.objectContaining({ subscriptionId: 'sub_1', decisions: [{ refundId: 're_prior', treatAs: 'goodwill' }], previewDigest: 'b'.repeat(64) }));
    expect(await screen.findByText(/\$50\.00 refund started/)).toBeTruthy();
    await waitFor(() => expect(screen.queryByText('Refunds waiting for a decision')).toBeNull());
  });

  it('a line nobody could classify is named with NO amount offered — the two-amount question does not apply (F02)', async () => {
    subsApi.mockResolvedValue({ subscriptions: [{ ...ROW, refundHolds: [ODD_LINE] }], summary: {} });
    render1(<SaasPlatform />);
    expect(await screen.findByText(/An invoice this system cannot read at face value/)).toBeTruthy();
    expect(screen.getByText(/\$25\.00 — Onboarding fee \(invoice in_9\)/)).toBeTruthy();
    expect(screen.getByText(/Nothing was refunded by this plan\. Settle it in Stripe/)).toBeTruthy();
    // The old copy sent the person to "re-run Cancel", which cannot re-plan a held record (refund review M7).
    expect(screen.queryByText(/re-run Cancel/)).toBeNull();
    expect(screen.queryByRole('button', { name: /it was a goodwill gesture/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Preview refund amount' })).toBeNull();
  });

  it('an immediate cancel that comes back HELD says so — never "nothing refundable"', async () => {
    subsApi.mockResolvedValue({ subscriptions: [ROW], summary: {} });
    cancelApi.mockResolvedValue({ canceled: true, immediate: true, refund: { amount: 0, currency: 'usd', refunds: [], reason: 'held — …', held: { reason: 'unlabelled-prior-refund', unlabelledAmount: 2000, unlabelledCount: 1, ifService: 3000, ifGoodwill: 5000 }, error: null } });
    render1(<SaasPlatform />);
    await userEvent.click(await screen.findByRole('button', { name: /Cancel Acme's subscription$/ }));
    await userEvent.click(screen.getByRole('button', { name: /Cancel Acme's subscription immediately/ }));
    expect(await screen.findByText(/the refund is HELD: an earlier refund on this customer's payment has no service\/goodwill label/)).toBeTruthy();
    expect(screen.queryByText(/nothing refundable/)).toBeNull();
  });

  it('a hold reason this screen does not know is NOT guessed as a known one (T14)', async () => {
    subsApi.mockResolvedValue({ subscriptions: [ROW], summary: {} });
    cancelApi.mockResolvedValue({ canceled: true, immediate: true, refund: { amount: 0, currency: 'usd', refunds: [], reason: 'held — …', held: { reason: 'a-reason-from-a-newer-server' } as never, error: null } });
    render1(<SaasPlatform />);
    await userEvent.click(await screen.findByRole('button', { name: /Cancel Acme's subscription$/ }));
    await userEvent.click(screen.getByRole('button', { name: /Cancel Acme's subscription immediately/ }));
    expect(await screen.findByText(/the refund is HELD: a person has to decide it/)).toBeTruthy();
    expect(screen.queryByText(/payment history changed/)).toBeNull();
  });

  /** Refund review 2026-09-22, M7: the holds with no in-system answer are closed here, in two presses. */
  it('an unreadable invoice is closed by a person in TWO presses — the first only asks — and the list is re-read', async () => {
    subsApi
      .mockResolvedValueOnce({ subscriptions: [{ ...ROW, refundHolds: [ODD_LINE] }], summary: {} })
      .mockResolvedValue({ subscriptions: [{ ...ROW, refundHolds: [] }], summary: {} });
    resolveOutsideApi.mockResolvedValue({ refund: { amount: 0, currency: 'usd', refunds: [], settled: true, reason: 'settled outside this system by a person', error: null } });
    render1(<SaasPlatform />);
    await userEvent.click(await screen.findByRole('button', { name: /Acme: I settled this in Stripe — close it/ }));
    expect(resolveOutsideApi).not.toHaveBeenCalled();
    // The first press REPLACES the button focus was on; focus moves to the confirm step, never falls to <body> (T14).
    const confirm = screen.getByRole('button', { name: /Acme: confirm it is settled in Stripe/ });
    expect(document.activeElement).toBe(confirm);
    await userEvent.click(confirm);
    expect(resolveOutsideApi).toHaveBeenCalledWith('oRoot', 'sub_2', { revision: 0, snapshotDigest: REVIEW.snapshotDigest }, undefined);
    expect(await screen.findByText(/recorded as settled outside this system, and written to the audit log/)).toBeTruthy();
    await waitFor(() => expect(screen.queryByText('Refunds waiting for a decision')).toBeNull());
  });

  it('"Not yet" backs out of closing without calling the server', async () => {
    subsApi.mockResolvedValue({ subscriptions: [{ ...ROW, refundHolds: [ODD_LINE] }], summary: {} });
    render1(<SaasPlatform />);
    await userEvent.click(await screen.findByRole('button', { name: /I settled this in Stripe/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Not yet' }));
    expect(resolveOutsideApi).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /I settled this in Stripe/ })).toBeTruthy();
  });

  it('a history that changed mid-refund shows what was paid, of what, and what changed — and offers no amount to pick', async () => {
    const CHANGED = { review: REVIEW, live: { settled: 0, pending: 0, failed: 3000 }, subscriptionId: 'sub_3', currency: 'usd', reason: 'changed-during-refund' as const, refundedSoFar: 3000, plannedTotal: 5000,
      what: 'refunds made outside this cancellation went from 0 to 1200 (minor units)', refundsOutside: { from: 0, to: 1200 } };
    subsApi.mockResolvedValue({ subscriptions: [{ ...ROW, refundHolds: [CHANGED] }], summary: {} });
    render1(<SaasPlatform />);
    expect(await screen.findByText(/The payment history changed while the refund was being paid/)).toBeTruthy();
    // The change is shown as MONEY — "from 0 to 1200" in minor units could be read as twelve hundred dollars.
    expect(screen.getByText(/\$0\.00 succeeded, \$0\.00 still settling, \$30\.00 failed\/canceled/)).toBeTruthy();
    expect(screen.queryByText(/was refunded before/)).toBeNull();
    expect(screen.queryByRole('button', { name: /it was a goodwill gesture/ })).toBeNull();
    expect(screen.getByRole('button', { name: /I settled this in Stripe/ })).toBeTruthy();
  });

  it('a decision whose re-plan is held AGAIN says so — never "nothing more to refund" (M3)', async () => {
    subsApi.mockResolvedValue({ subscriptions: [{ ...ROW, refundHolds: [HOLD] }], summary: {} });
    decideHoldApi.mockResolvedValue({ refund: { amount: 0, currency: 'usd', refunds: [], reason: 'held — …', held: { reason: 'unclassified-invoice-line', lines: [] }, error: null } });
    render1(<SaasPlatform />);
    await chooseGoodwillAndConfirm();
    expect(await screen.findByText(/Decided, but the refund is still held: an invoice on this customer cannot be read at face value/)).toBeTruthy();
    expect(screen.queryByText(/nothing more to refund/)).toBeNull();
  });

  it('a retry that meets a HELD record reports the hold — never "Nothing refundable" (M6)', async () => {
    subsApi.mockResolvedValue({ subscriptions: [{ ...ROW, refundsNeedingAction: 1 }], summary: {} });
    refundRetryApi.mockResolvedValue({ refund: { amount: 0, currency: 'usd', refunds: [], reason: 'a refund is held for a decision', held: { reason: 'unlabelled-prior-refund', unlabelledAmount: 1, unlabelledCount: 1, ifService: 0, ifGoodwill: 1 }, heldCount: 1, deferred: 0, error: null } });
    render1(<SaasPlatform />);
    await userEvent.click(await screen.findByRole('button', { name: /Retry 1 outstanding refund/ }));
    expect(await screen.findByText(/One refund is held — see "Refunds waiting for a decision"/)).toBeTruthy();
    expect(screen.queryByText(/Nothing refundable/)).toBeNull();
  });
});

describe('Platform console — Health section (2026-09-19)', () => {
  it('shows each worker\'s verdict first: a stalled drain reads Stalled, the healthy reconcile reads Running', async () => {
    render(<MantineProvider><SaasPlatform /></MantineProvider>);
    const drain = (await screen.findByText('Event drain')).closest('.mantine-Card-root') as HTMLElement;
    expect(within(drain).getByText('Stalled')).toBeTruthy();
    expect(within(drain).getByText('2')).toBeTruthy(); // waiting for an unbuilt feature — a VISIBLE backlog
    const rec = screen.getByText('Reconcile worker').closest('.mantine-Card-root') as HTMLElement;
    expect(within(rec).getByText('Running')).toBeTruthy();
    expect(within(rec).getByText('59 of about 60')).toBeTruthy();
  });
});

describe('R4 invoice and refund units', () => {
  it('reports the actual JPY amount returned by a refund retry', async () => {
    subsApi.mockResolvedValue({ subscriptions: [{ ...ROW, refundsNeedingAction: 1 }], summary: {} });
    refundRetryApi.mockResolvedValue({ refund: { amount: 2450, currency: 'jpy', refunds: [], deferred: 0, error: null } });
    render1(<SaasPlatform />);
    await userEvent.click(await screen.findByRole('button', { name: /Retry 1 outstanding refund/ }));
    expect(await screen.findByText(/JPY 2,450 refund started/)).toBeInTheDocument();
  });
  it.each([
    { currency: 'ZZZ', ifService: 3000, unlabelledAmount: 2000 },
    { currency: 'KWD', ifService: 3000, unlabelledAmount: 2000 },
    { currency: 'usd', ifService: 3.5, unlabelledAmount: 2000 },
    { currency: 'usd', ifService: 3000, unlabelledAmount: NaN },
  ])('refuses amount-based refund consent for unreadable money: %j', async values => {
    const hold = { subscriptionId: 'sub_1', reason: 'unlabelled-prior-refund', unlabelledCount: 1, ifGoodwill: 5000, ...values };
    subsApi.mockResolvedValue({ subscriptions: [{ ...ROW, refundHolds: [hold] }], summary: {} });
    render1(<SaasPlatform />);
    const service = await screen.findByRole('button', { name: 'Preview refund amount' });
    expect(service).toBeDisabled();
    await userEvent.click(service);
    expect(decideHoldApi).not.toHaveBeenCalled();
  });
  it('keeps zero paid distinct from the amount due and uses JPY minor units', async () => {
    subsApi.mockResolvedValue({ subscriptions: [ROW], summary: {} });
    invoicesApi.mockResolvedValue({ invoices: [{ id: 'in_jpy', number: 'JPY-1', created: '2026-07-01T00:00:00.000Z', amountDue: 4900, amountPaid: 0, currency: 'jpy', status: 'open', hostedInvoiceUrl: null, invoicePdf: null }] });
    render1(<SaasPlatform />);
    await userEvent.click(await screen.findByRole('button', { name: /Show Acme's invoices/ }));
    expect(await screen.findByRole('columnheader', { name: 'Amount paid' })).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'Invoice amount due' })).toBeInTheDocument();
    expect(screen.getByText('JPY 0')).toBeInTheDocument();
    expect(screen.getByText('JPY 4,900')).toBeInTheDocument();
  });
  it('never invents USD when a refund hold has no currency', async () => {
    const hold = { subscriptionId: 'sub_1', currency: null, reason: 'unlabelled-prior-refund', unlabelledAmount: 2000, unlabelledCount: 1, ifService: 3000, ifGoodwill: 5000 };
    subsApi.mockResolvedValue({ subscriptions: [{ ...ROW, refundHolds: [hold] }], summary: {} });
    render1(<SaasPlatform />);
    expect(await screen.findByText(/earlier refunds without a label: Currency unavailable/)).toBeInTheDocument();
    expect(screen.queryByText(/an earlier refund of \$20\.00/)).not.toBeInTheDocument();
    const service = screen.getByRole('button', { name: 'Preview refund amount' });
    const goodwill = screen.getByRole('button', { name: 'Preview refund amount' });
    expect(service).toBeDisabled();
    expect(goodwill).toBeDisabled();
    await userEvent.click(service);
    await userEvent.click(goodwill);
    expect(decideHoldApi).not.toHaveBeenCalled();
  });
});
