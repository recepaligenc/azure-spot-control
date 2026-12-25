import { useEffect, useState } from 'react';
import { Alert, Button, Card, Group, Loader, SegmentedControl, SimpleGrid, Stack, Text } from '@mantine/core';
import { PLAN_CATALOG_V1, PLAN_TIER_ORDER_V1, type PlanTierV1 } from '@idlezero/contracts';
import { hasCreateDraft } from '../lib/createDraft';
import { formatStripeMinor as fmtMoney, hasKnownStripeAmount } from '../lib/stripe-money';
import { api, type BillingInterval, type MtBilling, type PriceCatalog } from '../api';
import type { SaasRole } from './SaasSidebar';
import { ALERT_A11Y } from './alert-a11y';

/**
 * Subscription & seats — the customer's plan WITH US (separate from their cloud bill). First subscription =
 * Stripe Checkout; an EXISTING subscription upgrades IN PLACE (immediate, Stripe-prorated — the preview shows
 * the exact charge with unused time credited) and downgrades via a period-end schedule (§4b). Amounts come from
 * /billing/prices (Stripe is the price authority — nothing hardcoded); the interval (monthly/yearly) is the
 * user's choice. Payment-method management stays design-stage (disclosed, disabled).
 */
type L = { s: 'loading' } | { s: 'error'; m: string } | { s: 'ok'; v: MtBilling };
const Row = ({ k, v }: { k: string; v: string }) => (
  <Group justify="space-between"><Text size="sm" c="dimmed">{k}</Text><Text size="sm">{v}</Text></Group>
);

const fmtCap = (n: number | null) => (n === null ? 'Unlimited' : String(n));

export function SaasBilling({ role, redirect = (url: string) => window.location.assign(url), onContinueCreate }: { role: SaasRole; redirect?: (url: string) => void; onContinueCreate?: () => void }) {
  const [l, setL] = useState<L>({ s: 'loading' });
  const [pickerOpen, setPickerOpen] = useState(false);
  const [changing, setChanging] = useState<PlanTierV1 | null>(null); // tier whose checkout is in flight
  const [changeError, setChangeError] = useState<string | null>(null);
  const [changedTo, setChangedTo] = useState<string | null>(null); // PROVEN success notice (refetch confirmed the tier)
  const [checkoutPending, setCheckoutPending] = useState(false); // checkout started but the entitlement hasn't changed yet
  const [downgrading, setDowngrading] = useState<PlanTierV1 | null>(null); // tier whose downgrade request is in flight
  const [downgradeScheduled, setDowngradeScheduled] = useState<string | null>(null); // human notice after a 2xx + refetch
  const [interval, setInterval] = useState<BillingInterval>('month'); // the user's billing-period choice
  const [prices, setPrices] = useState<PriceCatalog | null>(null); // real Stripe amounts (null until loaded / unavailable)
  const [stripeTestMode, setStripeTestMode] = useState(false); // dev hint only — never rendered in live mode
  const [cancelPending, setCancelPending] = useState(false); // cancel accepted but the refetch hasn't confirmed yet
  // an in-place upgrade shows the PRORATED charge and asks for one explicit confirm before any money moves.
  // The preview CAPTURES its tier+interval+prorationDate: confirm submits exactly what was shown, and a
  // late response for a superseded request (user toggled the interval meanwhile) is discarded (seq guard).
  const [preview, setPreview] = useState<{ tier: Exclude<PlanTierV1, 'free'>; interval: BillingInterval; amountDue: number; currency: string; prorationDate: number } | null>(null);
  const [previewLoading, setPreviewLoading] = useState<PlanTierV1 | null>(null);
  const [previewSeq, setPreviewSeq] = useState(0); // bumped on every new request/interval change; stale responses lose
  const [downgradePending, setDowngradePending] = useState(false); // request accepted but the refetch has not confirmed the marker yet
  const [cancelingDowngrade, setCancelingDowngrade] = useState(false);
  const [checkoutConfirm, setCheckoutConfirm] = useState<Exclude<PlanTierV1, 'free'> | null>(null); // pre-Stripe summary step (owner: detailed info BEFORE payment)
  const [checkoutCanceled, setCheckoutCanceled] = useState(false); // returned from Stripe via cancel_url
  const [downgradeCanceled, setDowngradeCanceled] = useState(false); // proven by the refetch (marker gone)

  useEffect(() => {
    // returning from Stripe's page via cancel_url (?checkout=canceled): show an honest, friendly banner
    const params = new URLSearchParams(window.location.search);
    if (params.get('checkout') === 'canceled') {
      setCheckoutCanceled(true);
      const url = new URL(window.location.href);
      url.searchParams.delete('checkout');
      window.history.replaceState({}, '', url);
    }
    let alive = true;
    api.mt.billing().then(
      (v) => { if (alive) setL({ s: 'ok', v }); },
      (e: unknown) => { if (alive) setL({ s: 'error', m: e instanceof Error ? e.message : 'failed to load billing' }); },
    );
    return () => { alive = false; };
  }, []);
  // THE PERIOD THE CUSTOMER IS ON, not a default (owner rule 2026-09-24). A yearly plan may not move to monthly,
  // so presenting Monthly as the selected period would price every card in a period this customer cannot buy.
  useEffect(() => {
    if (l.s === 'ok' && l.v.billingInterval === 'year') setInterval('year');
  }, [l]);
  useEffect(() => {
    if (!pickerOpen || prices !== null) return;
    let alive = true;
    // A missing price renders "—" and prevents amount-based consent until a readable price is available.
    api.billing.prices().then(
      (r) => { if (alive) { setPrices(r.prices); setStripeTestMode(r.testMode === true); } },
      () => { if (alive) setPrices({}); },
    );
    return () => { alive = false; };
  }, [pickerOpen, prices]);

  const isAdmin = role === 'admin';
  const pricesLoading = prices === null; // in flight — NOT the same as "we asked and there is no amount"
  const priceKnown = (tier: PlanTierV1): boolean => {
    const price = prices?.[tier]?.[interval];
    return tier === 'free' || (!pricesLoading && hasKnownStripeAmount(price?.amount, price?.currency));
  };
  const priceLabel = (tier: PlanTierV1): string => {
    if (tier === 'free') return '$0';
    if (pricesLoading) return 'Loading…'; // never a failure word for a request that has not failed
    const p = prices?.[tier]?.[interval];
    if (!p || !hasKnownStripeAmount(p.amount, p.currency)) return '—'; // unknown ≠ free — never fabricate a 0 (DOMAIN honesty)
    return `${fmtMoney(p.amount, p.currency)}/${interval === 'year' ? 'yr' : 'mo'}`;
  };

  const refetchAfterChange = async (tier: Exclude<PlanTierV1, 'free'>) => {
    // §9.4 honesty: success is claimed ONLY after a refetch PROVES the effective tier changed — the
    // entitlement writer is the webhook, never this UI's own say-so.
    const fresh = await api.mt.billing();
    setL({ s: 'ok', v: fresh });
    if (fresh.planTier === tier) {
      setChangedTo(PLAN_CATALOG_V1[tier].label);
      setPickerOpen(false);
    } else {
      setCheckoutPending(true); // honest interim state: paid state not confirmed yet
    }
  };

  // FIRST subscription (current plan Free): click → an in-app SUMMARY step (what you pay, how billing works,
  // that STRIPE processes the payment) → only an explicit "Continue to Stripe" redirects (owner UX rule).
  const startCheckout = (tier: Exclude<PlanTierV1, 'free'>) => {
    setChangeError(null);
    setCheckoutCanceled(false);
    setCheckoutConfirm(tier);
  };
  const chooseCheckout = async (tier: Exclude<PlanTierV1, 'free'>) => {
    if (!priceKnown(tier)) return;
    setChanging(tier);
    setChangeError(null);
    setChangedTo(null);
    setCheckoutPending(false);
    let url: string;
    try {
      ({ url } = await api.billing.checkout(tier, interval));
    } catch (e) {
      setChangeError(e instanceof Error ? e.message : 'plan change failed');
      setChanging(null);
      return;
    }
    try {
      if (/^https?:\/\//.test(url)) {
        redirect(url); // real deployment → Stripe Checkout; entitlement changes only via the webhook
      } else {
        await refetchAfterChange(tier); // mock/internal path
      }
    } catch {
      setCheckoutPending(true); // checkout STARTED; only the proof-read failed — honest interim (codex)
    } finally {
      setChanging(null);
    }
  };

  // EXISTING subscription → in-place prorated upgrade: first show the exact charge (unused time credited),
  // then one explicit confirm — money never moves from a single click.
  const loadUpgradePreview = async (tier: Exclude<PlanTierV1, 'free'>) => {
    const seq = previewSeq + 1;
    setPreviewSeq(seq);
    const forInterval = interval; // capture: the response must render/submit as what was REQUESTED
    setPreviewLoading(tier);
    setChangeError(null);
    setPreview(null);
    try {
      const p = await api.billing.upgradePreview(tier, forInterval);
      setPreviewSeq((cur) => {
        if (cur === seq) setPreview({ tier, interval: forInterval, amountDue: p.amountDue, currency: p.currency, prorationDate: p.prorationDate });
        return cur; // a newer request/interval change superseded this response → discard it
      });
    } catch (e) {
      // a STALE failure is discarded too — an obsolete request's error must not stamp the current view (codex)
      setPreviewSeq((cur) => {
        if (cur === seq) setChangeError(e instanceof Error ? e.message : 'could not preview the upgrade');
        return cur;
      });
    } finally {
      setPreviewLoading(null);
    }
  };
  const confirmUpgrade = async () => {
    if (!preview || !hasKnownStripeAmount(preview.amountDue, preview.currency)) return;
    const { tier, interval: previewInterval, prorationDate } = preview; // submit EXACTLY what was previewed
    setChanging(tier);
    setChangeError(null);
    setChangedTo(null);
    setCheckoutPending(false);
    try {
      await api.billing.upgrade(tier, previewInterval, prorationDate);
    } catch (e) {
      setChangeError(e instanceof Error ? e.message : 'upgrade failed');
      setChanging(null);
      return;
    }
    setPreview(null);
    try {
      await refetchAfterChange(tier);
    } catch {
      setCheckoutPending(true); // the CHARGE succeeded; only the proof-read failed — honest interim, never "failed" (codex)
    } finally {
      setChanging(null);
    }
  };

  // UNDO a scheduled downgrade — "keep my current plan". Success is claimed only when the refetch PROVES
  // the marker is gone (§9.4).
  const cancelScheduledDowngrade = async () => {
    setCancelingDowngrade(true);
    setChangeError(null);
    setDowngradeCanceled(false);
    setDowngradeScheduled(null);
    setDowngradePending(false);
    setCancelPending(false);
    try {
      await api.billing.cancelDowngrade();
    } catch (e) {
      setChangeError(e instanceof Error ? e.message : 'could not cancel the scheduled change');
      setCancelingDowngrade(false);
      return;
    }
    try {
      const fresh = await api.mt.billing();
      setL({ s: 'ok', v: fresh });
      if (!fresh.pendingDowngradeTier) setDowngradeCanceled(true);
      else setCancelPending(true); // honest interim with CANCELLATION wording (codex) — not the downgrade text
    } catch {
      setCancelPending(true);
    } finally {
      setCancelingDowngrade(false);
    }
  };

  // §4b: a downgrade only SCHEDULES (applies at period end) — success is "scheduled", never "changed now".
  const chooseDowngrade = async (tier: Exclude<PlanTierV1, 'enterprise'>) => {
    setDowngrading(tier);
    setChangeError(null);
    setDowngradeScheduled(null);
    setDowngradePending(false);
    let r: { effectiveAt: string | null };
    try {
      r = await api.billing.downgrade(tier, interval);
    } catch (e) {
      setChangeError(e instanceof Error ? e.message : 'downgrade failed');
      setDowngrading(null);
      return;
    }
    try {
      const fresh = await api.mt.billing(); // refetch so the pending marker comes from the server, not our own say-so
      setL({ s: 'ok', v: fresh });
      if (fresh.pendingDowngradeTier === tier) {
        const when = r.effectiveAt ? new Date(r.effectiveAt).toLocaleDateString() : 'the end of the current period';
        setDowngradeScheduled(`${PLAN_CATALOG_V1[tier].label} — takes effect ${r.effectiveAt ? `on ${when}` : `at ${when}`}`);
      } else {
        setDowngradePending(true); // §9.4 honesty: accepted, but the marker isn't visible yet — no success claim
      }
    } catch {
      setDowngradePending(true); // the SCHEDULE succeeded; only the proof-read failed — honest interim, never "failed" (codex)
    } finally {
      setDowngrading(null);
    }
  };

  if (l.s === 'loading') return <Group justify="center" p="xl"><Loader aria-label="Loading billing" /></Group>;
  if (l.s === 'error') return <Alert color="red" title="Couldn’t load billing">{l.m}</Alert>;
  const v = l.v;
  // At-capacity is a COUNT fact (boxes vs cap); canGrow is the SUBSCRIPTION's growth state (past-due
  // pauses growth even under the cap) — two different truths, rendered separately (codex R1-F6).
  const atCapacity = v.boxesTotal !== null && v.managedBoxes >= v.boxesTotal;

  return (
    <Stack>
      {changedTo && (
        <Alert {...ALERT_A11Y} color="teal" title="Plan changed" withCloseButton onClose={() => setChangedTo(null)}>
          <Group gap="sm">
            <Text size="sm">Your organization is now on the {changedTo} plan.</Text>
            {onContinueCreate && hasCreateDraft() && (
              <Button size="compact-xs" variant="light" onClick={onContinueCreate}>
                Continue creating your box
              </Button>
            )}
          </Group>
        </Alert>
      )}
      {checkoutPending && (
        <Alert color="blue" title="Checkout started" withCloseButton onClose={() => setCheckoutPending(false)}>
          Your plan updates when the payment confirms — refresh this page in a moment.
        </Alert>
      )}
      {downgradePending && (
        <Alert color="blue" title="Downgrade requested" withCloseButton onClose={() => setDowngradePending(false)}>
          The change was accepted but is not confirmed yet — refresh this page in a moment.
        </Alert>
      )}
      {changeError && (
        <Alert color="red" title="Plan change failed" withCloseButton onClose={() => setChangeError(null)}>{changeError}</Alert>
      )}
      {cancelPending && (
        <Alert color="blue" title="Cancellation accepted" withCloseButton onClose={() => setCancelPending(false)}>
          Awaiting confirmation — refresh this page in a moment.
        </Alert>
      )}
      {checkoutCanceled && (
        <Alert {...ALERT_A11Y} color="yellow" title="Payment not completed" withCloseButton onClose={() => setCheckoutCanceled(false)}>
          You returned from Stripe without paying — nothing was charged. You can restart the upgrade any time.
        </Alert>
      )}
      {downgradeCanceled && (
        <Alert {...ALERT_A11Y} color="teal" title="Scheduled change canceled" withCloseButton onClose={() => setDowngradeCanceled(false)}>
          Your subscription continues on the current plan.
        </Alert>
      )}
      {downgradeScheduled && (
        <Alert color="blue" title="Downgrade scheduled" withCloseButton onClose={() => setDowngradeScheduled(null)}>
          Your organization moves to {downgradeScheduled}. Until then you keep the current plan’s limits.
        </Alert>
      )}
      <SimpleGrid cols={{ base: 1, sm: 2 }}>
        <Card withBorder>
          <Text fw={600} mb="sm">Plan <Text span size="xs" c="dimmed">(separate from your cloud bill)</Text></Text>
          <Row k="Tier" v={v.plan} />
          {v.billingInterval && <Row k="Billing period" v={v.billingInterval === 'year' ? 'Yearly' : 'Monthly'} />}
          <Row k="Seats" v={v.seatsTotal == null ? `${v.seatsUsed} used (unlimited)` : `${v.seatsUsed} of ${v.seatsTotal} used`} />
          <Row k="Managed boxes" v={`${v.boxesTotal == null ? `${v.managedBoxes} (unlimited)` : `${v.managedBoxes} of ${v.boxesTotal} used`}${atCapacity ? ' — at capacity' : ''}`} />
          {v.canGrow === false && <Text size="xs" c="red.8">Growth paused — resolve billing to add boxes or seats.</Text>}
          <Row k="Renews" v={v.renews ?? '—'} />
          {v.pendingDowngradeTier && (
            <>
              <Row
                k="Scheduled change"
                v={`→ ${PLAN_CATALOG_V1[v.pendingDowngradeTier as PlanTierV1]?.label ?? v.pendingDowngradeTier}${v.changeEffectiveAt ? ` on ${new Date(v.changeEffectiveAt).toLocaleDateString()}` : ' at period end'}`}
              />
              {isAdmin && (
                <Button
                  size="xs"
                  variant="light"
                  mt={4}
                  loading={cancelingDowngrade}
                  onClick={() => void cancelScheduledDowngrade()}
                  aria-label="Cancel the scheduled plan change and keep the current plan"
                >
                  Cancel scheduled change
                </Button>
              )}
            </>
          )}
          <Group mt="md">
            <Button size="xs" disabled={!isAdmin} onClick={() => { setPickerOpen((o) => !o); setChangeError(null); }} aria-expanded={pickerOpen}>Change plan</Button>
            <Button size="xs" variant="default" disabled>Payment method</Button>
          </Group>
          <Text size="xs" c="dimmed" mt="xs">
            {isAdmin
              ? 'Plan changes check out through billing; payment-method management is design-stage.'
              : 'Changing the plan needs the Admin role.'}
          </Text>
        </Card>
        <Card withBorder>
          <Text fw={600} mb="sm">Usage</Text>
          <Text size="sm" c="dimmed">Seats &amp; managed boxes feed the plan. Detailed usage &amp; invoice preview
            wire with the backend (Stripe).</Text>
        </Card>
      </SimpleGrid>
      {pickerOpen && isAdmin && (() => {
        const curIdx = PLAN_TIER_ORDER_V1.indexOf(v.planTier as PlanTierV1);
        const upgrades = PLAN_TIER_ORDER_V1
          .filter((t): t is Exclude<PlanTierV1, 'free'> => PLAN_CATALOG_V1[t].paid)
          .filter((t) => PLAN_TIER_ORDER_V1.indexOf(t) > curIdx);
        // Downgrades (§4b): tiers BELOW the current PAID tier, incl. Free (= cancel at period end). The
        // server enforces the usage-fit rule (§3) — a 409 explains what to reduce; buttons stay enabled so
        // the error is honest and actionable, never a silently dead control.
        const downgrades = PLAN_CATALOG_V1[v.planTier as PlanTierV1]?.paid
          ? PLAN_TIER_ORDER_V1.filter((t): t is Exclude<PlanTierV1, 'enterprise'> => PLAN_TIER_ORDER_V1.indexOf(t) < curIdx)
          : [];
        const busy = changing !== null || downgrading !== null || previewLoading !== null;
        const hasLiveSub = PLAN_CATALOG_V1[v.planTier as PlanTierV1]?.paid === true;
        return (
          <Card withBorder aria-label="Change your plan">
            <Stack gap="sm">
              <Group justify="space-between" align="center">
                <Text fw={600}>Change your plan</Text>
                {pricesLoading && <Text size="xs" c="dimmed" aria-label="loading plan prices">Loading prices…</Text>}
                <Group gap="xs" align="center">
                  {v.billingInterval === 'year' && (
                    <Text size="xs" c="dimmed" id="billing-period-note">Billed yearly — it runs to the end of the year</Text>
                  )}
                  <SegmentedControl
                    size="xs"
                    value={interval}
                    onChange={(val) => { setInterval(val as BillingInterval); setPreview(null); setPreviewSeq((n) => n + 1); }}
                    data={[
                      // A yearly plan cannot become monthly (owner rule 2026-09-24), so Monthly is DISABLED with its
                      // reason beside it rather than left clickable to fail at the server (§4.0: no dead button).
                      { label: 'Monthly', value: 'month', disabled: v.billingInterval === 'year' },
                      { label: 'Yearly', value: 'year' },
                    ]}
                    aria-label="Billing period"
                    aria-describedby={v.billingInterval === 'year' ? 'billing-period-note' : undefined}
                  />
                </Group>
              </Group>
              {checkoutConfirm && (() => {
                const spec = PLAN_CATALOG_V1[checkoutConfirm];
                return (
                  <Alert color="blue" title={`Subscribe to ${spec.label} (${interval === 'year' ? 'yearly' : 'monthly'})`}>
                    <Stack gap="xs">
                      <Text size="sm">
                        You are subscribing to <Text span fw={700}>{spec.label}</Text> at{' '}
                        <Text span fw={700}>{priceLabel(checkoutConfirm)}</Text> — {fmtCap(spec.maxServers)} managed boxes,{' '}
                        {fmtCap(spec.maxUsers)} seats. Renews automatically each {interval === 'year' ? 'year' : 'month'};
                        you can downgrade or cancel any time (changes apply at the period end).
                      </Text>
                      <Text size="sm">
                        Payment is processed securely by <Text span fw={700}>Stripe</Text>: the next page collects your
                        card and billing address (individual or company, with tax ID). Use the ← back control on
                        Stripe's page to return here without paying.
                      </Text>
                      {!priceKnown(checkoutConfirm) && (
                        <Text size="xs" c="dimmed">{pricesLoading ? 'Fetching the exact price… Continue enables when it is shown (you never consent to an unknown amount).' : 'The exact price is unavailable. Cancel and reload before continuing.'}</Text>
                      )}
                      <Group>
                        <Button size="xs" loading={changing === checkoutConfirm} disabled={changing !== null || !priceKnown(checkoutConfirm)} onClick={() => void chooseCheckout(checkoutConfirm)}>
                          Continue to Stripe
                        </Button>
                        <Button size="xs" variant="default" disabled={changing !== null} onClick={() => setCheckoutConfirm(null)}>Cancel</Button>
                      </Group>
                    </Stack>
                  </Alert>
                );
              })()}
              {preview && (
                <Alert color="blue" title={`Upgrade to ${PLAN_CATALOG_V1[preview.tier].label} (${preview.interval === 'year' ? 'yearly' : 'monthly'})`}>
                  <Stack gap="xs">
                    <Text size="sm">
                      You pay <Text span fw={700}>{fmtMoney(preview.amountDue, preview.currency)}</Text> now — the unused
                      part of your current plan is already credited in this amount. Renews at the full price afterwards.
                    </Text>
                    {!hasKnownStripeAmount(preview.amountDue, preview.currency) && <Text size="sm" c="red">The exact charge is unavailable. Cancel and request a new preview.</Text>}
                    <Group>
                      <Button size="xs" loading={changing === preview.tier} disabled={changing !== null || !hasKnownStripeAmount(preview.amountDue, preview.currency)} onClick={() => void confirmUpgrade()}>
                        Confirm upgrade
                      </Button>
                      <Button size="xs" variant="default" disabled={changing !== null} onClick={() => setPreview(null)}>Cancel</Button>
                    </Group>
                  </Stack>
                </Alert>
              )}
              {/* §4.0 one-job-per-frame (owner): while a consent/preview step is open, the card grid hides —
                  the user answers ONE question at a time, then Cancel restores the grid */}
              {checkoutConfirm || preview ? null : upgrades.length === 0 && downgrades.length === 0 ? (
                <Text size="sm" c="dimmed">There is no other plan available from your current tier.</Text>
              ) : (
                <SimpleGrid cols={{ base: 1, sm: 3 }}>
                  {upgrades.map((tier) => {
                    const spec = PLAN_CATALOG_V1[tier];
                    return (
                      <Card withBorder key={tier} padding="sm">
                        <Stack gap={6}>
                          <Text fw={600} size="sm">{spec.label}</Text>
                          <Text size="sm">{priceLabel(tier)}</Text>
                          <Text size="xs" c="dimmed">{fmtCap(spec.maxServers)} managed boxes · {fmtCap(spec.maxUsers)} seats</Text>
                          <Text size="xs" c="dimmed">Billed {interval === 'year' ? 'yearly' : 'monthly'} via Stripe</Text>
                          <Button
                            size="xs"
                            disabled={busy}
                            loading={changing === tier || previewLoading === tier}
                            onClick={() => (hasLiveSub ? void loadUpgradePreview(tier) : startCheckout(tier))}
                            aria-label={`Upgrade to the ${spec.label} plan`}
                          >
                            Upgrade to {spec.label}
                          </Button>
                        </Stack>
                      </Card>
                    );
                  })}
                  {downgrades.map((tier) => {
                    const spec = PLAN_CATALOG_V1[tier];
                    const isPending = v.pendingDowngradeTier === tier;
                    const knownPrice = priceKnown(tier);
                    return (
                      <Card withBorder key={tier} padding="sm">
                        <Stack gap={6}>
                          <Text fw={600} size="sm">{spec.label}</Text>
                          <Text size="sm">{priceLabel(tier)}</Text>
                          <Text size="xs" c="dimmed">{fmtCap(spec.maxServers)} managed boxes · {fmtCap(spec.maxUsers)} seats</Text>
                          <Text size="xs" c="dimmed">{tier === 'free' ? 'No billing' : `Billed ${interval === 'year' ? 'yearly' : 'monthly'} via Stripe`}</Text>
                          <Button
                            size="xs"
                            variant="default"
                            disabled={busy || isPending || !knownPrice}
                            loading={downgrading === tier}
                            onClick={() => void chooseDowngrade(tier)}
                            aria-label={`Downgrade to the ${spec.label} plan (takes effect at the end of the billing period)`}
                          >
                            {isPending ? 'Downgrade scheduled' : `Downgrade to ${spec.label}`}
                          </Button>
                          {!knownPrice && !pricesLoading && !isPending && (
                            <Text size="xs" c="dimmed">Price unavailable right now — try again shortly.</Text>
                          )}
                        </Stack>
                      </Card>
                    );
                  })}
                </SimpleGrid>
              )}
              {stripeTestMode && (
                <Alert color="yellow" variant="light" p="xs">
                  Test mode — on the Stripe payment page use the test card 4242 4242 4242 4242 (any future expiry, any CVC).
                </Alert>
              )}
              <Text size="xs" c="dimmed">
                A first subscription opens Stripe Checkout; an upgrade on an existing subscription charges the
                shown prorated amount immediately (unused time credited) and applies when payment confirms.
                Downgrades take effect at the end of the current billing period and need your usage to fit the
                smaller plan first — until then you keep your current limits.
              </Text>
            </Stack>
          </Card>
        );
      })()}
    </Stack>
  );
}
