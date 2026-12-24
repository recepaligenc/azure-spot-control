import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import type { ReactElement } from 'react';

// Subscription & seats — the upgrade flow (§9.2/§9.4): admin checks out a HIGHER paid tier (downgrades are
// not self-serve — no server fit-check yet); success is claimed only after a refetch PROVES the tier changed
// (webhook-only entitlement); the real path (https URL) redirects to Stripe; non-admin roles see a DISABLED
// control with a "needs Admin" hint, never a dead button.
vi.mock('../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api')>()),
  api: {
    mt: { billing: vi.fn() },
    billing: {
      me: vi.fn(),
      checkout: vi.fn(),
      downgrade: vi.fn(),
      upgrade: vi.fn(),
      upgradePreview: vi.fn(),
      cancelDowngrade: vi.fn(),
      // factory-level default (survives clearAllMocks): known amounts, so consent flows are price-complete
      prices: vi.fn(async () => ({ prices: {
        standard: { month: { amount: 1900, currency: 'usd' }, year: { amount: 19000, currency: 'usd' } },
        professional: { month: { amount: 4900, currency: 'usd' }, year: { amount: 49000, currency: 'usd' } },
        enterprise: { month: { amount: 19900, currency: 'usd' }, year: { amount: 199000, currency: 'usd' } },
      }, testMode: true })),
    },
  },
}));
import { api } from '../api';
import { SaasBilling } from './SaasBilling';

const mtBilling = api.mt.billing as unknown as ReturnType<typeof vi.fn>;
const checkout = api.billing.checkout as unknown as ReturnType<typeof vi.fn>;
const downgrade = api.billing.downgrade as unknown as ReturnType<typeof vi.fn>;
const upgrade = api.billing.upgrade as unknown as ReturnType<typeof vi.fn>;
const upgradePreview = api.billing.upgradePreview as unknown as ReturnType<typeof vi.fn>;
const pricesApi = api.billing.prices as unknown as ReturnType<typeof vi.fn>;
const view = (over: Partial<{ planTier: string; managedBoxes: number; boxesTotal: number | null; canGrow: boolean; pendingDowngradeTier: string | null; changeEffectiveAt: string | null; billingInterval: 'month' | 'year' | null }> = {}) => ({
  plan: 'Standard',
  planTier: over.planTier ?? 'standard',
  seatsUsed: 1,
  seatsTotal: 10,
  managedBoxes: over.managedBoxes ?? 4,
  boxesTotal: over.boxesTotal === undefined ? 5 : over.boxesTotal,
  canGrow: over.canGrow ?? true,
  renews: '2026-08-01',
  pendingDowngradeTier: over.pendingDowngradeTier ?? null,
  changeEffectiveAt: over.changeEffectiveAt ?? null,
  billingInterval: over.billingInterval ?? null, // the period the plan is billed on (null = unrecorded, as the server sends it)
});
const render1 = (ui: ReactElement) => render(<MantineProvider>{ui}</MantineProvider>);
afterEach(() => {
  vi.clearAllMocks();
  pricesApi.mockResolvedValue({ prices: {
    standard: { month: { amount: 1900, currency: 'usd' }, year: { amount: 19000, currency: 'usd' } },
    professional: { month: { amount: 4900, currency: 'usd' }, year: { amount: 49000, currency: 'usd' } },
    enterprise: { month: { amount: 19900, currency: 'usd' }, year: { amount: 199000, currency: 'usd' } },
  }, testMode: true });
});

describe('SaasBilling — plan upgrade (admin)', () => {
  it('opens the picker: HIGHER tiers as upgrades, LOWER tiers (incl. Free) as period-end downgrades', async () => {
    mtBilling.mockResolvedValue(view()); // current: standard
    render1(<SaasBilling role="admin" />);
    await userEvent.click(await screen.findByRole('button', { name: 'Change plan' }));
    expect(await screen.findByText('Change your plan')).toBeInTheDocument();
    expect(screen.getByText('10 managed boxes · 25 seats')).toBeInTheDocument();
    expect(screen.getByText('Unlimited managed boxes · Unlimited seats')).toBeInTheDocument();
    // the own tier is never re-offered; Free appears as a DOWNGRADE, not an upgrade
    expect(screen.queryByRole('button', { name: /Upgrade to the Standard plan/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Downgrade to the Free plan/ })).toBeInTheDocument();
    expect(screen.getByText(/Downgrades take effect at the end of the current billing period/)).toBeInTheDocument();
  });

  it('a professional org: Enterprise as upgrade; Standard + Free as downgrades; own tier absent', async () => {
    mtBilling.mockResolvedValue(view({ planTier: 'professional', boxesTotal: 10 }));
    render1(<SaasBilling role="admin" />);
    await userEvent.click(await screen.findByRole('button', { name: 'Change plan' }));
    expect(await screen.findByText('Change your plan')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Upgrade to the Enterprise plan' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Downgrade to the Standard plan/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Downgrade to the Free plan/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /the Professional plan/ })).not.toBeInTheDocument(); // own tier not re-offered
  });

  it('enterprise (top tier): no upgrades — only the three lower tiers as downgrades', async () => {
    mtBilling.mockResolvedValue(view({ planTier: 'enterprise', boxesTotal: null }));
    render1(<SaasBilling role="admin" />);
    await userEvent.click(await screen.findByRole('button', { name: 'Change plan' }));
    expect(await screen.findByText('Change your plan')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Upgrade to/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Downgrade to the Professional plan/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Downgrade to the Free plan/ })).toBeInTheDocument();
  });

  it('internal (mock) path — FIRST subscription from Free: success only after the refetch PROVES the tier changed', async () => {
    mtBilling.mockResolvedValueOnce(view({ planTier: 'free', boxesTotal: 1 })).mockResolvedValueOnce(view({ planTier: 'professional', boxesTotal: 10 }));
    checkout.mockResolvedValue({ url: '/billing?upgraded=professional' });
    render1(<SaasBilling role="admin" />);
    await userEvent.click(await screen.findByRole('button', { name: 'Change plan' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Upgrade to the Professional plan' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Continue to Stripe' })); // informed-consent step
    expect(checkout).toHaveBeenCalledWith('professional', 'month');
    expect(await screen.findByText('Plan changed')).toBeInTheDocument();
    expect(screen.getByText(/now on the Professional plan/)).toBeInTheDocument();
    await waitFor(() => expect(mtBilling).toHaveBeenCalledTimes(2)); // the proof refetch
  });

  it('internal path, webhook NOT landed yet: an honest "Checkout started" note — no success claim (§9.4)', async () => {
    mtBilling.mockResolvedValueOnce(view({ planTier: 'free', boxesTotal: 1 })).mockResolvedValueOnce(view({ planTier: 'free', boxesTotal: 1 })); // refetch still says free
    checkout.mockResolvedValue({ url: '/billing?upgraded=professional' });
    render1(<SaasBilling role="admin" />);
    await userEvent.click(await screen.findByRole('button', { name: 'Change plan' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Upgrade to the Professional plan' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Continue to Stripe' })); // informed-consent step
    expect(await screen.findByText('Checkout started')).toBeInTheDocument();
    expect(screen.getByText(/updates when the payment confirms/)).toBeInTheDocument();
    expect(screen.queryByText('Plan changed')).not.toBeInTheDocument();
  });

  it('real path (https URL, from Free): redirects to Stripe Checkout instead of applying anything locally', async () => {
    mtBilling.mockResolvedValue(view({ planTier: 'free', boxesTotal: 1 }));
    checkout.mockResolvedValue({ url: 'https://checkout.stripe.com/c/pay/cs_test_123' });
    const redirect = vi.fn();
    render1(<SaasBilling role="admin" redirect={redirect} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Change plan' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Upgrade to the Enterprise plan' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Continue to Stripe' })); // informed-consent step
    await waitFor(() => expect(redirect).toHaveBeenCalledWith('https://checkout.stripe.com/c/pay/cs_test_123'));
    expect(screen.queryByText('Plan changed')).not.toBeInTheDocument(); // entitlement changes only via the webhook
  });

  it('checkout failure: names the problem in an alert, no success claim', async () => {
    mtBilling.mockResolvedValue(view({ planTier: 'free', boxesTotal: 1 }));
    checkout.mockRejectedValue(new Error('org-admin required to change the plan'));
    render1(<SaasBilling role="admin" />);
    await userEvent.click(await screen.findByRole('button', { name: 'Change plan' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Upgrade to the Professional plan' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Continue to Stripe' })); // informed-consent step
    expect(await screen.findByText('Plan change failed')).toBeInTheDocument();
    expect(screen.getByText('org-admin required to change the plan')).toBeInTheDocument();
    expect(screen.queryByText('Plan changed')).not.toBeInTheDocument();
  });

  it('while one checkout is in flight, no second submission is possible (grid hidden; Continue disabled)', async () => {
    mtBilling.mockResolvedValue(view({ planTier: 'free', boxesTotal: 1 }));
    let resolveCheckout!: (v: { url: string }) => void;
    checkout.mockReturnValue(new Promise((r) => { resolveCheckout = r; }));
    const redirect = vi.fn(); // seam, so the late settle never hits jsdom navigation
    render1(<SaasBilling role="admin" redirect={redirect} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Change plan' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Upgrade to the Professional plan' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Continue to Stripe' })); // informed-consent step
    expect(screen.queryByRole('button', { name: 'Upgrade to the Enterprise plan' })).not.toBeInTheDocument(); // grid hidden during the step
    expect(screen.getByRole('button', { name: 'Continue to Stripe' })).toBeDisabled(); // and the one live control is locked
    expect(checkout).toHaveBeenCalledTimes(1);
    resolveCheckout({ url: 'https://checkout.stripe.com/x' });
    await waitFor(() => expect(redirect).toHaveBeenCalled()); // settle IN-test so no state update leaks past teardown
  });
});

describe('SaasBilling — capacity vs subscription state (codex R1-F6)', () => {
  it('at cap by COUNT shows "at capacity" even while the subscription can grow', async () => {
    mtBilling.mockResolvedValue(view({ managedBoxes: 5, boxesTotal: 5, canGrow: true }));
    render1(<SaasBilling role="admin" />);
    expect(await screen.findByText(/5 of 5 used — at capacity/)).toBeInTheDocument();
    expect(screen.queryByText(/Growth paused/)).not.toBeInTheDocument();
  });

  it('past-due (canGrow false) under the cap shows "Growth paused", NOT "at capacity"', async () => {
    mtBilling.mockResolvedValue(view({ managedBoxes: 1, boxesTotal: 5, canGrow: false }));
    render1(<SaasBilling role="admin" />);
    expect(await screen.findByText(/Growth paused — resolve billing/)).toBeInTheDocument();
    expect(screen.queryByText(/at capacity/)).not.toBeInTheDocument();
  });
});

describe('SaasBilling — RBAC shape (§4.0: forbidden ≠ dead)', () => {
  it.each(['finops', 'auditor'] as const)('%s sees Change plan DISABLED with a needs-Admin hint', async (role) => {
    mtBilling.mockResolvedValue(view());
    render1(<SaasBilling role={role} />);
    expect(await screen.findByRole('button', { name: 'Change plan' })).toBeDisabled();
    expect(screen.getByText('Changing the plan needs the Admin role.')).toBeInTheDocument();
  });

  it('load failure renders the error state, not an empty page', async () => {
    mtBilling.mockRejectedValue(new Error('boom'));
    render1(<SaasBilling role="admin" />);
    expect(await screen.findByText('Couldn’t load billing')).toBeInTheDocument();
  });
});

describe('SaasBilling — self-serve downgrade (§4b: schedules at period end, never applies now)', () => {
  it('downgrade success: "scheduled" notice + pending marker from the refetch — the tier itself is UNCHANGED', async () => {
    pricesApi.mockResolvedValue({ prices: { standard: { month: { amount: 1900, currency: 'usd' } } } });
    mtBilling
      .mockResolvedValueOnce(view({ planTier: 'professional', boxesTotal: 10 }))
      .mockResolvedValueOnce(view({ planTier: 'professional', boxesTotal: 10, pendingDowngradeTier: 'standard', changeEffectiveAt: '2026-08-19T14:42:31.000Z' }));
    downgrade.mockResolvedValue({ scheduled: true, tier: 'standard', effectiveAt: '2026-08-19T14:42:31.000Z' });
    render1(<SaasBilling role="admin" />);
    await userEvent.click(await screen.findByRole('button', { name: 'Change plan' }));
    await userEvent.click(await screen.findByRole('button', { name: /Downgrade to the Standard plan/ }));
    expect(downgrade).toHaveBeenCalledWith('standard', 'month');
    expect(await screen.findByText(/Your organization moves to Standard/)).toBeInTheDocument();
    // §9.4 honesty: no "Plan changed" claim — the plan is still Professional until period end
    expect(screen.queryByText('Plan changed')).not.toBeInTheDocument();
    expect(screen.getByText('Scheduled change')).toBeInTheDocument();
    // the scheduled tier's button flips to a disabled "Downgrade scheduled" state
    expect(screen.getByRole('button', { name: /Downgrade to the Standard plan/ })).toBeDisabled();
  });

  it('downgrade blocked by usage (409): the server reason is shown, nothing is claimed scheduled', async () => {
    pricesApi.mockResolvedValue({ prices: { standard: { month: { amount: 1900, currency: 'usd' } } } });
    mtBilling.mockResolvedValue(view({ planTier: 'professional', boxesTotal: 10, managedBoxes: 7 }));
    downgrade.mockRejectedValue(new Error('current usage exceeds the Standard plan (boxes 7/5, seats 3/10) — reduce usage first'));
    render1(<SaasBilling role="admin" />);
    await userEvent.click(await screen.findByRole('button', { name: 'Change plan' }));
    await userEvent.click(await screen.findByRole('button', { name: /Downgrade to the Standard plan/ }));
    expect(await screen.findByText('Plan change failed')).toBeInTheDocument();
    expect(screen.getByText(/reduce usage first/)).toBeInTheDocument();
    expect(screen.queryByText('Downgrade scheduled')).not.toBeInTheDocument();
  });

  it('a pending downgrade renders the Plan card row and disables that tier button on load', async () => {
    mtBilling.mockResolvedValue(view({ planTier: 'professional', boxesTotal: 10, pendingDowngradeTier: 'free', changeEffectiveAt: '2026-08-19T14:42:31.000Z' }));
    render1(<SaasBilling role="admin" />);
    expect(await screen.findByText('Scheduled change')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Change plan' }));
    expect(screen.getByRole('button', { name: /Downgrade to the Free plan/ })).toBeDisabled();
  });
});

describe('SaasBilling — in-place prorated upgrade (existing subscription) + interval choice', () => {
  it('paid current plan: clicking Upgrade first shows the PRORATED amount and asks for an explicit confirm', async () => {
    mtBilling.mockResolvedValue(view({ planTier: 'standard' }));
    upgradePreview.mockResolvedValue({ amountDue: 3450, currency: 'usd', prorationDate: 1752940000 });
    render1(<SaasBilling role="admin" />);
    await userEvent.click(await screen.findByRole('button', { name: 'Change plan' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Upgrade to the Professional plan' }));
    expect(upgradePreview).toHaveBeenCalledWith('professional', 'month');
    expect(await screen.findByText('$34.50')).toBeInTheDocument(); // the exact charge, unused time credited
    expect(screen.getByText(/unused\s+part of your current plan is already credited/)).toBeInTheDocument();
    expect(upgrade).not.toHaveBeenCalled(); // money never moves from a single click
  });

  it('Confirm upgrade calls the in-place upgrade and success is proven by the refetch', async () => {
    mtBilling
      .mockResolvedValueOnce(view({ planTier: 'standard' }))
      .mockResolvedValueOnce(view({ planTier: 'professional', boxesTotal: 10 }));
    upgradePreview.mockResolvedValue({ amountDue: 3450, currency: 'usd', prorationDate: 1752940000 });
    upgrade.mockResolvedValue({ accepted: true, tier: 'professional' });
    render1(<SaasBilling role="admin" />);
    await userEvent.click(await screen.findByRole('button', { name: 'Change plan' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Upgrade to the Professional plan' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm upgrade' }));
    expect(upgrade).toHaveBeenCalledWith('professional', 'month', 1752940000);
    expect(await screen.findByText('Plan changed')).toBeInTheDocument();
    expect(checkout).not.toHaveBeenCalled(); // an existing subscription NEVER re-checkouts (no double subscription)
  });

  it('Cancel dismisses the preview without any charge', async () => {
    mtBilling.mockResolvedValue(view({ planTier: 'standard' }));
    upgradePreview.mockResolvedValue({ amountDue: 3450, currency: 'usd', prorationDate: 1752940000 });
    render1(<SaasBilling role="admin" />);
    await userEvent.click(await screen.findByRole('button', { name: 'Change plan' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Upgrade to the Professional plan' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(screen.queryByText(/already credited/)).not.toBeInTheDocument();
    expect(upgrade).not.toHaveBeenCalled();
  });

  it('the Yearly toggle flows the interval into preview/upgrade and re-prices the cards', async () => {
    mtBilling.mockResolvedValue(view({ planTier: 'standard' }));
    pricesApi.mockResolvedValue({ prices: { professional: { month: { amount: 4900, currency: 'usd' }, year: { amount: 49000, currency: 'usd' } } } });
    upgradePreview.mockResolvedValue({ amountDue: 46550, currency: 'usd', prorationDate: 1752940000 });
    render1(<SaasBilling role="admin" />);
    await userEvent.click(await screen.findByRole('button', { name: 'Change plan' }));
    expect(await screen.findByText('$49.00/mo')).toBeInTheDocument(); // Stripe's amount, not hardcoded
    await userEvent.click(screen.getByRole('radio', { name: 'Yearly' }));
    expect(await screen.findByText('$490.00/yr')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Upgrade to the Professional plan' }));
    expect(upgradePreview).toHaveBeenCalledWith('professional', 'year');
  });

  /**
   * THE OWNER'S PERIOD RULE ON SCREEN (2026-09-24): a yearly plan may not become monthly. The server refuses it;
   * the screen must not offer it, or the customer meets a 400 from a button that looked available (§4.0).
   */
  it('a YEARLY customer: the period starts on Yearly and Monthly is disabled WITH its reason', async () => {
    mtBilling.mockResolvedValue(view({ planTier: 'standard', billingInterval: 'year' }));
    pricesApi.mockResolvedValue({ prices: { professional: { month: { amount: 4900, currency: 'usd' }, year: { amount: 49000, currency: 'usd' } } } });
    render1(<SaasBilling role="admin" />);
    await userEvent.click(await screen.findByRole('button', { name: 'Change plan' }));
    expect(await screen.findByText('$490.00/yr')).toBeInTheDocument(); // priced in the period they are actually on
    expect(screen.getByRole('radio', { name: 'Monthly' })).toBeDisabled();
    expect(screen.getByText(/runs to the end of the year/)).toBeInTheDocument(); // the reason, not a silently dead control
  });

  it('the summary SAYS which period you are on — the toggle being locked has to be explicable', async () => {
    mtBilling.mockResolvedValue(view({ planTier: 'standard', billingInterval: 'year' }));
    render1(<SaasBilling role="admin" />);
    expect(await screen.findByText('Billing period')).toBeInTheDocument();
    expect(screen.getByText('Yearly')).toBeInTheDocument();
  });

  it('no recorded period → no Billing period row, rather than a guessed "Monthly"', async () => {
    mtBilling.mockResolvedValue(view({ planTier: 'standard' }));
    render1(<SaasBilling role="admin" />);
    expect(await screen.findByText('Tier')).toBeInTheDocument();
    expect(screen.queryByText('Billing period')).not.toBeInTheDocument();
  });

  /**
   * LOADING IS NOT FAILING. While the amounts were in flight the cards said "Price unavailable right now — try
   * again shortly" and disabled the button — a failure message for a request that had not failed. Found by
   * LOOKING at a harness screenshot (§4.4), then measured in a real browser: the amounts do arrive.
   */
  it('while the prices are loading the screen says so — never "unavailable"', async () => {
    mtBilling.mockResolvedValue(view({ planTier: 'professional' }));
    pricesApi.mockReturnValue(new Promise(() => {})); // in flight, forever
    render1(<SaasBilling role="admin" />);
    await userEvent.click(await screen.findByRole('button', { name: 'Change plan' }));
    expect(await screen.findByText('Loading prices…')).toBeInTheDocument();
    expect(screen.queryByText(/Price unavailable right now/)).not.toBeInTheDocument();
    expect(screen.getAllByText('Loading…').length).toBeGreaterThan(0);
  });

  it('once the answer really carries no amount, THEN it says unavailable', async () => {
    mtBilling.mockResolvedValue(view({ planTier: 'professional' }));
    pricesApi.mockResolvedValue({ prices: {} });
    render1(<SaasBilling role="admin" />);
    await userEvent.click(await screen.findByRole('button', { name: 'Change plan' }));
    expect(await screen.findByText(/Price unavailable right now/)).toBeInTheDocument();
    expect(screen.queryByText('Loading prices…')).not.toBeInTheDocument();
  });

  it('a MONTHLY customer keeps both periods — lengthening to yearly stays available', async () => {
    mtBilling.mockResolvedValue(view({ planTier: 'standard', billingInterval: 'month' }));
    render1(<SaasBilling role="admin" />);
    await userEvent.click(await screen.findByRole('button', { name: 'Change plan' }));
    expect(await screen.findByRole('radio', { name: 'Monthly' })).not.toBeDisabled();
    expect(screen.getByRole('radio', { name: 'Yearly' })).not.toBeDisabled();
    expect(screen.queryByText(/runs to the end of the year/)).not.toBeInTheDocument();
  });

  it('a price the server does not know renders "—", never a fabricated $0 (DOMAIN honesty)', async () => {
    mtBilling.mockResolvedValue(view({ planTier: 'standard' }));
    pricesApi.mockResolvedValue({ prices: {} });
    render1(<SaasBilling role="admin" />);
    await userEvent.click(await screen.findByRole('button', { name: 'Change plan' }));
    expect(await screen.findByText('Change your plan')).toBeInTheDocument();
    expect(screen.getAllByText('—').length).toBeGreaterThan(0);
    expect(screen.queryByText('$0.00/mo')).not.toBeInTheDocument();
  });
});

describe('SaasBilling — codex R1 hardening (preview race · downgrade honesty · unknown price)', () => {
  it('toggling the interval while a preview is in flight DISCARDS the stale response (no wrong-interval charge)', async () => {
    mtBilling.mockResolvedValue(view({ planTier: 'standard' }));
    let resolvePreview!: (v: { amountDue: number; currency: string; prorationDate: number }) => void;
    upgradePreview.mockReturnValue(new Promise((r) => { resolvePreview = r; }));
    render1(<SaasBilling role="admin" />);
    await userEvent.click(await screen.findByRole('button', { name: 'Change plan' }));
    await userEvent.click(screen.getByRole('button', { name: 'Upgrade to the Professional plan' }));
    await userEvent.click(screen.getByRole('radio', { name: 'Yearly' })); // supersedes the monthly request
    resolvePreview({ amountDue: 3450, currency: 'usd', prorationDate: 1 }); // the STALE monthly response lands late
    await waitFor(() => expect(upgradePreview).toHaveBeenCalled());
    expect(screen.queryByText(/already credited/)).not.toBeInTheDocument(); // never rendered as "yearly"
    expect(screen.queryByRole('button', { name: 'Confirm upgrade' })).not.toBeInTheDocument();
  });

  it('confirm submits EXACTLY the previewed tier+interval+prorationDate, even after a later toggle', async () => {
    mtBilling.mockResolvedValue(view({ planTier: 'standard' }));
    upgradePreview.mockResolvedValue({ amountDue: 46550, currency: 'usd', prorationDate: 777 });
    upgrade.mockResolvedValue({ accepted: true, tier: 'professional' });
    render1(<SaasBilling role="admin" />);
    await userEvent.click(await screen.findByRole('button', { name: 'Change plan' }));
    await userEvent.click(screen.getByRole('radio', { name: 'Yearly' }));
    await userEvent.click(screen.getByRole('button', { name: 'Upgrade to the Professional plan' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm upgrade' }));
    expect(upgrade).toHaveBeenCalledWith('professional', 'year', 777);
  });

  it('downgrade whose refetch does NOT show the marker → honest "requested" interim, no scheduled claim', async () => {
    pricesApi.mockResolvedValue({ prices: { standard: { month: { amount: 1900, currency: 'usd' } } } });
    mtBilling
      .mockResolvedValueOnce(view({ planTier: 'professional', boxesTotal: 10 }))
      .mockResolvedValueOnce(view({ planTier: 'professional', boxesTotal: 10 })); // marker NOT visible yet
    downgrade.mockResolvedValue({ scheduled: true, tier: 'standard', effectiveAt: '2026-08-19T00:00:00Z' });
    render1(<SaasBilling role="admin" />);
    await userEvent.click(await screen.findByRole('button', { name: 'Change plan' }));
    await userEvent.click(await screen.findByRole('button', { name: /Downgrade to the Standard plan/ }));
    expect(await screen.findByText('Downgrade requested')).toBeInTheDocument();
    expect(screen.queryByText(/takes effect/)).not.toBeInTheDocument(); // no unproven "scheduled" claim
  });

  it('a PAID downgrade with an unknown price is disabled with a hint (Free needs no price)', async () => {
    mtBilling.mockResolvedValue(view({ planTier: 'professional', boxesTotal: 10 }));
    pricesApi.mockResolvedValue({ prices: {} }); // no amounts known
    render1(<SaasBilling role="admin" />);
    await userEvent.click(await screen.findByRole('button', { name: 'Change plan' }));
    expect(await screen.findByRole('button', { name: /Downgrade to the Standard plan/ })).toBeDisabled();
    expect(screen.getByText(/Price unavailable right now/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Downgrade to the Free plan/ })).toBeEnabled();
  });
});

describe('SaasBilling — cancel a scheduled downgrade (undo)', () => {
  const cancelDowngrade = api.billing.cancelDowngrade as unknown as ReturnType<typeof vi.fn>;

  it('the Scheduled-change row offers Cancel (admin); success is proven by the refetch clearing the marker', async () => {
    mtBilling
      .mockResolvedValueOnce(view({ planTier: 'professional', boxesTotal: 10, pendingDowngradeTier: 'free', changeEffectiveAt: '2026-08-19T14:42:31.000Z' }))
      .mockResolvedValueOnce(view({ planTier: 'professional', boxesTotal: 10 })); // marker gone after cancel
    cancelDowngrade.mockResolvedValue({ reverted: true });
    render1(<SaasBilling role="admin" />);
    await userEvent.click(await screen.findByRole('button', { name: /Cancel the scheduled plan change/ }));
    expect(cancelDowngrade).toHaveBeenCalled();
    expect(await screen.findByText('Scheduled change canceled')).toBeInTheDocument();
    expect(screen.queryByText('Scheduled change')).not.toBeInTheDocument(); // the row is gone with the marker
  });

  it('non-admin roles see the row but NO cancel control', async () => {
    mtBilling.mockResolvedValue(view({ planTier: 'professional', boxesTotal: 10, pendingDowngradeTier: 'free' }));
    render1(<SaasBilling role="finops" />);
    expect(await screen.findByText('Scheduled change')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Cancel the scheduled plan change/ })).not.toBeInTheDocument();
  });

  it('a cancel failure names the problem and keeps the scheduled row (no false undo)', async () => {
    mtBilling.mockResolvedValue(view({ planTier: 'professional', boxesTotal: 10, pendingDowngradeTier: 'free' }));
    cancelDowngrade.mockRejectedValue(new Error('stripe down'));
    render1(<SaasBilling role="admin" />);
    await userEvent.click(await screen.findByRole('button', { name: /Cancel the scheduled plan change/ }));
    expect(await screen.findByText('stripe down')).toBeInTheDocument();
    expect(screen.getByText('Scheduled change')).toBeInTheDocument();
  });
});

describe('SaasBilling — pre-Stripe summary + cancel return (owner UX rules)', () => {
  it('clicking a plan from Free shows the DETAILED summary (price, renewal, Stripe disclosure) — no redirect yet', async () => {
    mtBilling.mockResolvedValue(view({ planTier: 'free', boxesTotal: 1 }));
    pricesApi.mockResolvedValue({ prices: { professional: { month: { amount: 4900, currency: 'usd' } } } });
    render1(<SaasBilling role="admin" />);
    await userEvent.click(await screen.findByRole('button', { name: 'Change plan' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Upgrade to the Professional plan' }));
    expect(checkout).not.toHaveBeenCalled(); // informed consent first — no silent redirect
    expect(await screen.findByText(/Payment is processed securely by/)).toBeInTheDocument();
    expect(screen.getAllByText('$49.00/mo').length).toBe(1); // in the summary — the card grid is hidden during the step
    expect(screen.getByRole('button', { name: 'Continue to Stripe' })).toBeInTheDocument();
  });

  it('Continue to Stripe performs the actual checkout call', async () => {
    mtBilling.mockResolvedValue(view({ planTier: 'free', boxesTotal: 1 }));
    checkout.mockResolvedValue({ url: 'https://checkout.stripe.com/x' });
    const redirect = vi.fn();
    render1(<SaasBilling role="admin" redirect={redirect} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Change plan' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Upgrade to the Professional plan' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Continue to Stripe' }));
    expect(checkout).toHaveBeenCalledWith('professional', 'month');
    await waitFor(() => expect(redirect).toHaveBeenCalledWith('https://checkout.stripe.com/x'));
  });

  it('returning from Stripe with ?checkout=canceled shows the friendly banner and cleans the URL', async () => {
    window.history.replaceState({}, '', '/billing?checkout=canceled');
    mtBilling.mockResolvedValue(view({ planTier: 'free', boxesTotal: 1 }));
    render1(<SaasBilling role="admin" />);
    expect(await screen.findByText('Payment not completed')).toBeInTheDocument();
    expect(screen.getByText(/nothing was charged/)).toBeInTheDocument();
    expect(new URLSearchParams(window.location.search).get('checkout')).toBeNull();
    window.history.replaceState({}, '', '/');
  });

  it('every plan card discloses Stripe billing on the FIRST screen', async () => {
    mtBilling.mockResolvedValue(view({ planTier: 'free', boxesTotal: 1 }));
    render1(<SaasBilling role="admin" />);
    await userEvent.click(await screen.findByRole('button', { name: 'Change plan' }));
    expect((await screen.findAllByText('Billed monthly via Stripe')).length).toBeGreaterThanOrEqual(3);
  });
});


describe('SaasBilling — consent price gating + universal Stripe disclosure (codex)', () => {
  it('Continue to Stripe is DISABLED while the exact price is unknown — no consent to an unknown amount', async () => {
    mtBilling.mockResolvedValue(view({ planTier: 'free', boxesTotal: 1 }));
    pricesApi.mockResolvedValue({ prices: {}, testMode: true }); // catalog failed/empty
    render1(<SaasBilling role="admin" />);
    await userEvent.click(await screen.findByRole('button', { name: 'Change plan' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Upgrade to the Professional plan' }));
    expect(await screen.findByRole('button', { name: 'Continue to Stripe' })).toBeDisabled();
    expect(screen.getByText('The exact price is unavailable. Cancel and reload before continuing.')).toBeInTheDocument();
    expect(screen.queryByText(/Fetching the exact price/)).not.toBeInTheDocument();
  });

  it('DOWNGRADE cards disclose Stripe billing too (paid current plan view)', async () => {
    mtBilling.mockResolvedValue(view({ planTier: 'professional', boxesTotal: 10 }));
    render1(<SaasBilling role="admin" />);
    await userEvent.click(await screen.findByRole('button', { name: 'Change plan' }));
    // Enterprise upgrade card + Standard downgrade card both disclose; Free says "No billing"
    expect((await screen.findAllByText('Billed monthly via Stripe')).length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText('No billing')).toBeInTheDocument();
  });
});


describe('SaasBilling — the consent step and the card grid never show together (owner UX rule)', () => {
  it('opening the summary hides the plan cards; Cancel restores them', async () => {
    mtBilling.mockResolvedValue(view({ planTier: 'free', boxesTotal: 1 }));
    render1(<SaasBilling role="admin" />);
    await userEvent.click(await screen.findByRole('button', { name: 'Change plan' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Upgrade to the Standard plan' }));
    expect(screen.queryByRole('button', { name: 'Upgrade to the Professional plan' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Continue to Stripe' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(await screen.findByRole('button', { name: 'Upgrade to the Professional plan' })).toBeInTheDocument();
  });

  it('the prorated-upgrade preview hides the grid the same way', async () => {
    mtBilling.mockResolvedValue(view({ planTier: 'standard' }));
    upgradePreview.mockResolvedValue({ amountDue: 3450, currency: 'usd', prorationDate: 1 });
    render1(<SaasBilling role="admin" />);
    await userEvent.click(await screen.findByRole('button', { name: 'Change plan' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Upgrade to the Professional plan' }));
    expect(await screen.findByRole('button', { name: 'Confirm upgrade' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Upgrade to the Enterprise plan' })).not.toBeInTheDocument();
  });
});

describe('R4 Stripe amount presentation', () => {
  it('shows a JPY price in whole yen before checkout', async () => {
    mtBilling.mockResolvedValue(view({ planTier: 'free' }));
    pricesApi.mockResolvedValue({ prices: { professional: { month: { amount: 4900, currency: 'jpy' } } }, testMode: true });
    render1(<SaasBilling role="admin" />);
    await userEvent.click(await screen.findByRole('button', { name: 'Change plan' }));
    expect(await screen.findByText('JPY 4,900/mo')).toBeInTheDocument();
  });
  it.each([{ currency: 'ZZZ', amountDue: 3450 }, { currency: 'usd', amountDue: 3.45 }])('does not enable upgrade consent for unreadable amount %j', async value => {
    mtBilling.mockResolvedValue(view({ planTier: 'standard' }));
    upgradePreview.mockResolvedValue({ ...value, prorationDate: 1 });
    render1(<SaasBilling role="admin" />);
    await userEvent.click(await screen.findByRole('button', { name: 'Change plan' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Upgrade to the Professional plan' }));
    const confirm = await screen.findByRole('button', { name: 'Confirm upgrade' });
    expect(confirm).toBeDisabled();
    await userEvent.click(confirm); expect(upgrade).not.toHaveBeenCalled();
  });
  it('does not enable checkout consent while prices are still loading', async () => {
    mtBilling.mockResolvedValue(view({ planTier: 'free' }));
    pricesApi.mockReturnValue(new Promise(() => {}));
    render1(<SaasBilling role="admin" />);
    await userEvent.click(await screen.findByRole('button', { name: 'Change plan' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Upgrade to the Professional plan' }));
    expect(await screen.findByRole('button', { name: 'Continue to Stripe' })).toBeDisabled();
    expect(checkout).not.toHaveBeenCalled();
  });
});
