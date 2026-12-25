import { parseStripeMoneyInput } from '../lib/stripe-money-input';
import type { RefundDecisionConfirmV1, RefundDecisionPreviewV1, RefundOutsideAttestationV1, RefundReviewRequestV1 } from '@idlezero/contracts';
import { useEffect, useRef, useState } from 'react';
import { PlatformHealth } from './PlatformHealth';
import { Alert, Anchor, Button, Card, Code, Group, Loader, Modal, Stack, Table, Text, Select, TextInput, Textarea, VisuallyHidden } from '@mantine/core';
import { StatusBadge } from './StatusBadge';
import { api, type MtOrgSummary, type PlatformInvoice, type PlatformRefundHold, type PlatformRefundOutcome, type PlatformSubRow, type ReconcileJob } from '../api';
import { formatMoney } from '../lib/money';
import { formatStripeMinor, hasKnownStripeAmount } from '../lib/stripe-money';

/**
 * Platform-operator console — cross-org HOST operations (DOMAIN §10 / MULTI-TENANT-DESIGN §7). Default-deny;
 * every action is audited with the target org; suspension is a break-glass action. Reachable only by the
 * platform-operator role (a separate audited subsystem, never the normal org-scoped path).
 */
type L = { s: 'loading' } | { s: 'error'; m: string } | { s: 'ok'; rows: MtOrgSummary[] };
const STATE: Record<MtOrgSummary['state'], string> = { active: 'green', suspended: 'red', review: 'yellow' };

export function SaasPlatform() {
  const [l, setL] = useState<L>({ s: 'loading' });
  useEffect(() => {
    let alive = true;
    api.mt.platformOrgs().then(
      (rows) => { if (alive) setL({ s: 'ok', rows }); },
      (e: unknown) => { if (alive) setL({ s: 'error', m: e instanceof Error ? e.message : 'failed to load orgs' }); },
    );
    return () => { alive = false; };
  }, []);

  // Health first, on every path: it loads on its own, so an orgs-list delay or failure never hides whether the
  // machinery itself is working (concept A, design/gate-b1/platform-health/).
  if (l.s === 'loading') return <><PlatformHealth /><Group justify="center" p="xl"><Loader aria-label="Loading orgs" /></Group></>;
  // an orgs-list failure must NOT hide the rest of the console (billing oversight still works) — codex/§4.2
  if (l.s === 'error') {
    return (
      <>
        <PlatformHealth />
        <Alert color="red" title="Couldn’t load orgs">{l.m}</Alert>
        <PlatformBilling />
      </>
    );
  }

  return (
    <>
      <PlatformHealth />
      <Text size="sm" c="dimmed" mb="sm" mt="md">Cross-org host operations — default-deny · every action audited with the target org · break-glass.</Text>
      <Card withBorder p={0}>
        <Table>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Org</Table.Th><Table.Th>Boxes</Table.Th><Table.Th>Spend</Table.Th><Table.Th>State</Table.Th>
              <Table.Th><VisuallyHidden>Actions</VisuallyHidden></Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {l.rows.map((o) => (
              <Table.Tr key={o.id}>
                <Table.Td>{o.name}</Table.Td>
                <Table.Td>{o.boxes}</Table.Td>
                <Table.Td>{formatMoney(o.spend, o.currency)}</Table.Td>
                <Table.Td><StatusBadge color={STATE[o.state]}>{o.state}</StatusBadge></Table.Td>
                <Table.Td ta="right">
                  {/* break-glass actions wire with the backend (confirm + reason + audit); disabled until then. */}
                  {o.state === 'suspended'
                    ? <Button size="xs" variant="default" disabled title="Reinstate wires with the backend (design-stage)">Reinstate</Button>
                    : <Button size="xs" color="red" variant="light" disabled title="Suspend wires with the backend — confirm + reason + audit (design-stage)">Suspend</Button>}
                </Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      </Card>
      <PlatformBilling />
    </>
  );
}

type BL = { s: 'loading' } | { s: 'error'; m: string } | { s: 'ok'; rows: PlatformSubRow[]; summary: Record<string, { month: number; year: number; unknown: number }>; orphaned: number };
const SUB_STATE: Record<string, string> = { active: 'green', trialing: 'blue', past_due: 'yellow', canceled: 'red', incomplete: 'gray' };

/**
 * Platform billing oversight (§10 console, global admin): every root org's subscription, tier × monthly/yearly
 * breakdown, Stripe invoices, force-cancel (break-glass, confirmed), and a Stripe reconcile sweep (the
 * lost-webhook self-repair). Stripe stays the ledger — invoice links open Stripe-hosted pages.
 */
function PlatformBilling() {
  const [l, setL] = useState<BL>({ s: 'loading' });
  const [invoicesFor, setInvoicesFor] = useState<{ org: string; rows: PlatformInvoice[] } | null>(null);
  /**
   * The org awaiting the cancel choice AND the subscription it was showing when the choice was OPENED.
   *
   * Holding only the org id was not enough: a refresh landing while the confirmation is open (a Sync, or the
   * reload after any action) swaps the row underneath it, and the buttons then submitted the NEW subscription —
   * so an operator who opened "cancel A" could cancel and refund B without the identity ever changing on screen
   * (independent review, 2026-09-10). The server's mismatch check cannot help there, because the request would
   * name B and B is genuinely current. The intent has to be captured when it is FORMED.
   */
  const [confirmCancel, setConfirmCancel] = useState<{ org: string; subscriptionId: string | null } | null>(null);
  /**
   * D18 — ending an ABUSIVE or FRAUDULENT account. Its own state, its own panel, deliberately NOT a third button
   * beside the two cancels: it refunds nothing and cannot be undone, so it follows the destructive-action canon —
   * the consequences are listed, the operator RE-TYPES the organisation's name, and the reason is mandatory
   * because the audit row is the only record of why someone's service was cut off.
   */
  const [terminating, setTerminating] = useState<{ org: string; orgName: string; subscriptionId: string | null } | null>(null);
  const [termName, setTermName] = useState('');
  const [termReason, setTermReason] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Records a press left behind. Separate from `error` because an INCOMPLETE run is not a failed one — but it
  // still needs the Retry control on screen, which previously lived only inside the error alert.
  const [refundRemaining, setRefundRemaining] = useState<number>(0);
  const [syncJob, setSyncJob] = useState<ReconcileJob | null>(null); // live progress while the sweep runs
  const pollTimer = useRef<number | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true; // StrictMode re-runs setup after a teardown — reset, or polling would die on first poll (codex)
    return () => { mounted.current = false; if (pollTimer.current) window.clearTimeout(pollTimer.current); };
  }, []);

  const reload = () =>
    api.platformBilling.subscriptions().then(
      (r) => setL({ s: 'ok', rows: r.subscriptions, summary: r.summary, orphaned: r.orphanedRefunds ?? 0 }),
      (e: unknown) => {
        const m = e instanceof Error ? e.message : 'failed to load subscriptions';
        /**
         * A REFRESH that fails must not take the screen with it. The whole panel used to be replaced by an error
         * state, so a re-read failing right after a refund — exactly when the operator most needs the row — hid
         * the outstanding-money banner AND every control that could act on it, recoverable only by reloading the
         * browser (independent review, 2026-09-10).
         *
         * A failed FIRST load still shows the error state: there is nothing behind it to keep. A failed refresh
         * keeps the last known rows and reports the failure beside them — stale and labelled beats absent.
         */
        setL((prev) => (prev.s === 'ok' ? prev : { s: 'error', m }));
        setError(`Could not refresh the subscription list: ${m}`);
      },
    );
  useEffect(() => { void reload(); }, []);

  const showInvoices = async (row: PlatformSubRow) => {
    setBusy(row.rootOrgId);
    setError(null);
    try {
      const r = await api.platformBilling.invoices(row.rootOrgId);
      setInvoicesFor({ org: row.orgName, rows: r.invoices });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'failed to load invoices');
    } finally {
      setBusy(null);
    }
  };
  const doCancel = async (rootOrgId: string, immediate: boolean, expectedSubscriptionId?: string | null) => {
    setBusy(rootOrgId);
    setConfirmCancel(null);
    setError(null);
    try {
      const r = await api.platformBilling.cancel(rootOrgId, immediate, expectedSubscriptionId);
      if (!immediate) setNotice('Subscription set to cancel at period end.');
      // No local retry flag to set: the reload below re-reads the server's own count of what this org still
      // owes, and the row's Retry control follows from that.
      else if (r.refund?.error) setError(`Canceled, but the refund FAILED: ${r.refund.error}`);
      // HELD is its own outcome (D1): nothing failed and nothing is settled — a person decides, below.
      else if (r.refund?.held) setNotice(`Subscription canceled immediately — the refund is HELD: ${whyHeld(r.refund.held)}. See "Refunds waiting for a decision".`);
      else if (r.refund && r.refund.amount > 0) setNotice(`Subscription canceled immediately — ${formatStripeMinor(r.refund.amount, r.refund.currency)} refund started (arrives in ~5–10 business days).`);
      else setNotice(`Subscription canceled immediately — nothing refundable (${r.refund?.reason ?? 'no unused amount'}).`);
      await reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'cancel failed');
    } finally {
      setBusy(null);
    }
  };
  // D1: decide a held refund. The server re-plans it with the decision and pays it; the reload then drops the hold.
  const doTerminate = async (rootOrgId: string, subscriptionId: string | null) => {
    setBusy(rootOrgId);
    setError(null);
    try {
      await api.platformBilling.terminate(rootOrgId, termReason.trim(), subscriptionId);
      setNotice('Subscription terminated immediately for abuse/fraud — nothing was refunded.');
      setTerminating(null); setTermName(''); setTermReason('');
      await reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'terminate failed');
    } finally {
      setBusy(null);
    }
  };

  const doDecideHold = async (rootOrgId: string, review: RefundDecisionConfirmV1) => {
    const subscriptionId = review.subscriptionId;
    setBusy(`${subscriptionId}:decision`);
    setError(null);
    try {
      const r = await api.platformBilling.decideRefundHold(rootOrgId, review);
      if (r.refund.error) setError(`Decided, but the refund FAILED: ${r.refund.error} — use Retry refund on the row.`);
      // A decision re-plans the refund, and the re-plan can be held again for another reason — never "nothing to refund".
      else if (r.refund.held) setNotice(`Decided, but the refund is still held: ${whyHeld(r.refund.held)}. See "Refunds waiting for a decision".`);
      else setNotice(r.refund.amount > 0
        ? `${formatStripeMinor(r.refund.amount, r.refund.currency)} refund started (arrives in ~5–10 business days).`
        : `Decided — nothing more to refund (${r.refund.reason ?? 'the earlier refund already covered it'}).`);
      await reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'decision failed');
      if (e && typeof e === 'object' && 'status' in e && e.status === 409) await reload();
    } finally {
      setBusy(null);
    }
  };
  // A hold with no in-system answer: the person settled it in Stripe and says so here. Audited server-side.
  const doResolveOutside = async (rootOrgId: string, subscriptionId: string, review: { revision: number; snapshotDigest: string }, attestation?: RefundOutsideAttestationV1) => {
    setBusy(`${subscriptionId}:outside`);
    setError(null);
    try {
      await api.platformBilling.resolveRefundOutside(rootOrgId, subscriptionId, review, attestation);
      // Said exactly: the record keeps WHO closed it only when the session names a user (T14), and the audit log has it.
      setNotice('Closed — recorded as settled outside this system, and written to the audit log.');
      await reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'could not close the refund');
      if (e && typeof e === 'object' && 'status' in e && e.status === 409) await reload();
    } finally {
      setBusy(null);
    }
  };
  // A failed refund exposes a dedicated RETRY (the cancel is terminal — re-running it is impossible); the
  // retry replays the persisted plan server-side, so the amount can never drift.
  const doRefundRetry = async (rootOrgId: string) => {
    setBusy(rootOrgId);
    setError(null);
    try {
      const r = await api.platformBilling.refundRetry(rootOrgId);
      const remaining = r.refund.deferred ?? 0;
      setRefundRemaining(remaining);
      // One press may cover several subscriptions and is capped, so THREE outcomes have to be told apart here.
      // Collapsing "some are still queued" into either of the other two is what stranded a refund in the first
      // place: reported as failure it cries wolf, reported as success it clears the control and nobody returns.
      if (r.refund.error) {
        setError(`Refund retry failed again: ${r.refund.error}${remaining ? ` (${remaining} more still queued)` : ''}`);
      } else if (remaining > 0) {
        // Deliberately NOT an error, and deliberately NOT a dismissal: the Retry control stays so the operator
        // can continue, and each press reaches records the last one could not.
        setNotice(`${formatStripeMinor(r.refund.amount, r.refund.currency)} refund started; ${remaining} more still queued — press Retry again to continue.`);
      } else {
        setRefundRemaining(0);
        // A held record is its own outcome and never reads as "nothing refundable" (refund review M6).
        const held = r.refund.heldCount ? ` ${r.refund.heldCount === 1 ? 'One refund is' : `${r.refund.heldCount} refunds are`} held — see "Refunds waiting for a decision".` : '';
        setNotice(r.refund.amount > 0
          ? `${formatStripeMinor(r.refund.amount, r.refund.currency)} refund started (arrives in ~5–10 business days).${held}`
          : held ? held.trim() : `Nothing refundable (${r.refund.reason ?? 'no unused amount'}).`);
      }
      // The row's own Retry count is SERVER state, so it is re-read rather than adjusted from here — otherwise
      // the durable control would drift from the truth it exists to reflect.
      await reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'refund retry failed');
    } finally {
      setBusy(null);
    }
  };
  // ASYNC sweep (owner ask): start returns instantly; progress is polled and the table refreshes the moment
  // the job completes — many subscriptions never block the click.
  const doReconcile = async () => {
    setBusy('_reconcile');
    setError(null);
    setNotice(null);
    try {
      const r = await api.platformBilling.reconcile();
      setSyncJob(r.job);
      const poll = async (): Promise<void> => {
        let job: ReconcileJob | null;
        try {
          ({ job } = await api.platformBilling.reconcileStatus());
        } catch {
          job = null; // transient status-read failure — keep polling rather than falsely declaring an outcome
        }
        if (job) setSyncJob(job);
        if (!mounted.current) return; // navigated away — stop polling (codex: no orphan interval)
        if (!job || job.status === 'running') {
          pollTimer.current = window.setTimeout(() => void poll(), 1500);
          return;
        }
        setSyncJob(null);
        setBusy(null);
        setNotice(
          job.status === 'completed'
            ? `Synced ${job.synced}/${job.total} subscription(s) from Stripe${job.skipped ? ` (${job.skipped} skipped — no Stripe subscription)` : ''}${job.failed.length ? `; failed: ${job.failed.map((f) => `${f.rootOrgId} (${f.reason})`).join(', ')}` : ''}.`
            : `Sync job failed${job.failReason ? ` — ${job.failReason}` : ' — check the api logs and re-run.'}`,
        );
        await reload(); // the table reflects Stripe truth IMMEDIATELY on completion
      };
      await poll();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'reconcile failed');
      setBusy(null);
    }
  };

  if (l.s === 'loading') return <Group justify="center" p="xl"><Loader aria-label="Loading subscriptions" /></Group>;
  if (l.s === 'error') return <Alert color="red" mt="md" title="Couldn’t load subscriptions">{l.m}</Alert>;
  const summaryLine = Object.entries(l.summary)
    .map(([tier, c]) => `${tier}: ${c.month} monthly · ${c.year} yearly${c.unknown ? ` · ${c.unknown} unknown` : ''}`)
    .join('  |  ') || 'no live subscriptions';

  return (
    <Stack mt="lg" gap="sm">
      {/*
        D18 — the abuse/fraud termination, in a MODAL rather than in the table cell it started in. Seen rendered
        (§4.4), the inline version squeezed a long consequence sentence and two inputs into a narrow right-aligned
        column and tripled the row height. A destructive confirmation that asks the operator to RE-TYPE a name and
        write a reason needs the reader's whole attention, which is what a modal is for.
      */}
      <Modal
        opened={terminating !== null}
        onClose={() => { setTerminating(null); setTermName(''); setTermReason(''); }}
        title={terminating ? `Terminate ${terminating.orgName} for abuse or fraud` : ''}
        size="md" centered
      >
        {terminating && (
          <Stack gap="sm">
            <Text size="sm" c="red">
              Ends {terminating.orgName}&apos;s service NOW and refunds nothing — they lose the rest of the period they
              paid for. This cannot be undone.
            </Text>
            <TextInput
              value={termName} onChange={(e) => setTermName(e.currentTarget.value)}
              label={`Type ${terminating.orgName} to confirm`}
              aria-label={`Type ${terminating.orgName} to confirm termination`}
            />
            <Textarea
              value={termReason} onChange={(e) => setTermReason(e.currentTarget.value)} autosize minRows={3}
              label="Reason (audited — the only record of why)"
              aria-label="Reason for terminating this subscription"
            />
            <Group justify="flex-end" gap="xs">
              <Button variant="default" onClick={() => { setTerminating(null); setTermName(''); setTermReason(''); }}>Keep the subscription</Button>
              <Button
                color="red" loading={busy === terminating.org}
                disabled={termName !== terminating.orgName || termReason.trim().length < 10 || !terminating.subscriptionId}
                onClick={() => void doTerminate(terminating.org, terminating.subscriptionId)}
                aria-label={`Confirm termination of ${terminating.orgName}`}
              >Terminate</Button>
            </Group>
          </Stack>
        )}
      </Modal>
      <Group justify="space-between" align="center">
        <Text fw={600}>Subscriptions &amp; billing</Text>
        <Button size="xs" variant="default" loading={busy === '_reconcile'} onClick={() => void doReconcile()} aria-label="Reconcile all subscriptions from Stripe">
          Sync with Stripe
        </Button>
      </Group>
      <Text size="xs" c="dimmed">Live breakdown — {summaryLine}. Stripe is the ledger; invoice links open Stripe-hosted pages.</Text>
      {syncJob?.status === 'running' && (
        <Alert color="blue" aria-live="polite">
          Syncing with Stripe… {syncJob.processed}/{syncJob.total}{syncJob.failed.length ? ` (${syncJob.failed.length} failed)` : ''}
        </Alert>
      )}
      {notice && <Alert color="teal" withCloseButton onClose={() => setNotice(null)}>{notice}</Alert>}
      {/*
        A run that succeeded but did not FINISH gets its own alert, with the control. Telling the operator to
        "press Retry again" while the Retry button lives inside the error alert — which a successful run clears —
        left the instruction on screen and the button gone, so the remaining refunds sat there. Not an error
        colour: nothing failed, the work is simply not done.
      */}
      {!error && refundRemaining > 0 && (
        <Alert color="yellow" title="More refunds still queued">
          <Text size="sm">{refundRemaining} more record(s) still need action — use Retry refund on the row to continue.</Text>
        </Alert>
      )}
      {/*
        Refund records no ROW can carry — no org id, or an org with no subscription row. Today's cancel paths
        cannot create one, so this stays at zero; if that ever changes, the money is visible instead of silently
        unreachable. Deliberately not dismissable: it describes outstanding money, not an event.
      */}
      {l.s === 'ok' && l.orphaned > 0 && (
        <Alert color="orange" title="Refunds not attached to any org">
          <Text size="sm">
            {l.orphaned} refund record(s) still need action but name no organisation on this list, so they cannot
            be retried from here. They need a look in the platform_refunds records.
          </Text>
        </Alert>
      )}
      {l.s === 'ok' && l.rows.some((r) => (r.refundHolds ?? []).length > 0) && (
        <HeldRefunds rows={l.rows} busy={busy} onReload={reload} onDecide={doDecideHold} onResolveOutside={doResolveOutside} />
      )}
      {error && (
        <Alert color="red" withCloseButton onClose={() => { setError(null); }} title="Action failed">
          <Text size="sm">{error}</Text>
        </Alert>
      )}
      <Card withBorder p={0}>
        {/* Scrolls inside its card on a phone: at 390 px the actions column (Invoices / Cancel) was pushed off the
            screen and the status badges were cut to one letter (eyes-on, 2026-09-19). */}
        <Table.ScrollContainer minWidth={720}>
        <Table>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Org</Table.Th><Table.Th>Plan</Table.Th><Table.Th>Billing</Table.Th><Table.Th>Status</Table.Th>
              <Table.Th>Period end</Table.Th><Table.Th><VisuallyHidden>Actions</VisuallyHidden></Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {l.rows.length === 0 && (
              <Table.Tr><Table.Td colSpan={6}><Text size="sm" c="dimmed" p="sm">No subscriptions yet — every org is on Free.</Text></Table.Td></Table.Tr>
            )}
            {l.rows.map((r) => (
              <Table.Tr key={r.rootOrgId}>
                <Table.Td>{r.orgName}</Table.Td>
                <Table.Td>
                  {r.planLabel}
                  {r.pendingDowngradeTier && <Text span size="xs" c="dimmed"> → {r.pendingDowngradeTier} scheduled</Text>}
                </Table.Td>
                <Table.Td>{r.billingInterval === 'year' ? 'Yearly' : r.billingInterval === 'month' ? 'Monthly' : '—'}</Table.Td>
                <Table.Td>
                  <StatusBadge color={SUB_STATE[r.status] ?? 'gray'}>{r.status}</StatusBadge>
                  {r.needsReconcile && <Text span size="xs" c="orange.8"> needs sync</Text>}
                </Table.Td>
                <Table.Td>{r.currentPeriodEnd ? new Date(r.currentPeriodEnd).toLocaleDateString() : '—'}</Table.Td>
                <Table.Td ta="right">
                  {confirmCancel?.org === r.rootOrgId ? (
                    <Group gap={4} justify="flex-end" wrap="nowrap">
                      <Text size="xs" c="dimmed">Cancel:</Text>
                      {/*
                        Disabled when the confirmation carries no subscription id. The open control is already
                        disabled for a row without one, so this should be unreachable — but if it ever were
                        reached, the request would name no subscription, the server's mismatch check would have
                        nothing to compare, and the press would cancel whatever the org has NOW. Blocking is the
                        safe direction: the operator can close and reopen against a row that shows one.
                      */}
                      <Button size="xs" variant="default" disabled={!confirmCancel.subscriptionId} onClick={() => void doCancel(r.rootOrgId, false, confirmCancel.subscriptionId)} aria-label={`Cancel ${r.orgName}'s subscription at period end`}>At period end</Button>
                      <Button size="xs" variant="light" color="red" disabled={!confirmCancel.subscriptionId} onClick={() => void doCancel(r.rootOrgId, true, confirmCancel.subscriptionId)} aria-label={`Cancel ${r.orgName}'s subscription immediately`}>Immediately</Button>
                      <Button size="xs" variant="default" onClick={() => setConfirmCancel(null)}>Keep</Button>
                    </Group>
                  ) : (
                    <Group gap={4} justify="flex-end" wrap="nowrap">
                      <Button size="xs" variant="default" loading={busy === r.rootOrgId} onClick={() => void showInvoices(r)} aria-label={`Show ${r.orgName}'s invoices`}>Invoices</Button>
                      {/* D18 — abuse/fraud. Separate from Cancel because it refunds nothing; disabled without a
                          subscription id for the same reason the cancels are (the server would have nothing to check). */}
                      <Button
                        // Same condition as Cancel: an already-canceled subscription has nothing to terminate, and
                        // pressing it would only produce a Stripe error. Seen on the render (§4.4) — Cancel was
                        // correctly greyed on a canceled row while this one stayed live.
                        size="xs" variant="subtle" color="red" disabled={!r.stripeSubscriptionId || r.status === 'canceled'}
                        onClick={() => { setTerminating({ org: r.rootOrgId, orgName: r.orgName, subscriptionId: r.stripeSubscriptionId ?? null }); setTermName(''); setTermReason(''); }}
                        aria-label={`Terminate ${r.orgName}'s subscription for abuse`}
                      >Abuse</Button>
                      {/*
                        U03 — the DURABLE Retry. It is derived from the server's own count of refunds this org
                        still needs action on, so it is present whenever money is genuinely outstanding: after a
                        reload, after opening another panel, and for each org independently. The alerts above are
                        immediate feedback for the press you just made; THIS is the one that cannot be lost.
                      */}
                      {(r.refundsNeedingAction ?? 0) > 0 && (
                        <Button
                          size="xs"
                          color="orange"
                          variant="light"
                          loading={busy === r.rootOrgId}
                          onClick={() => void doRefundRetry(r.rootOrgId)}
                          aria-label={`Retry ${r.refundsNeedingAction} outstanding refund(s) for ${r.orgName}`}
                        >
                          Retry refund ({r.refundsNeedingAction})
                        </Button>
                      )}
                      <Button
                        size="xs"
                        color="red"
                        variant="light"
                        disabled={!r.stripeSubscriptionId || r.status === 'canceled'}
                        onClick={() => setConfirmCancel({ org: r.rootOrgId, subscriptionId: r.stripeSubscriptionId })}
                        aria-label={`Cancel ${r.orgName}'s subscription`}
                      >
                        Cancel…
                      </Button>
                    </Group>
                  )}
                </Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
        </Table.ScrollContainer>
      </Card>
      {invoicesFor && (
        <Card withBorder aria-label={`Invoices for ${invoicesFor.org}`}>
          <Group justify="space-between" mb="xs">
            <Text fw={600} size="sm">Invoices — {invoicesFor.org}</Text>
            <Button size="xs" variant="default" onClick={() => setInvoicesFor(null)}>Close</Button>
          </Group>
          {invoicesFor.rows.length === 0 ? (
            <Text size="sm" c="dimmed">No invoices at Stripe for this org.</Text>
          ) : (
            <Table.ScrollContainer minWidth={680}>
            <Table>
              <Table.Thead>
                <Table.Tr><Table.Th>Number</Table.Th><Table.Th>Date</Table.Th><Table.Th>Amount paid</Table.Th><Table.Th>Invoice amount due</Table.Th><Table.Th>Status</Table.Th><Table.Th>Links</Table.Th></Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {invoicesFor.rows.map((inv) => (
                  <Table.Tr key={inv.id}>
                    <Table.Td>{inv.number ?? inv.id}</Table.Td>
                    <Table.Td>{new Date(inv.created).toLocaleDateString()}</Table.Td>
                    <Table.Td>{formatStripeMinor(inv.amountPaid, inv.currency)}</Table.Td>
                    <Table.Td>{formatStripeMinor(inv.amountDue, inv.currency)}</Table.Td>
                    <Table.Td><StatusBadge color={inv.status === 'paid' ? 'green' : inv.status === 'open' ? 'yellow' : 'gray'}>{inv.status ?? 'unknown'}</StatusBadge></Table.Td>
                    <Table.Td>
                      {inv.hostedInvoiceUrl && <Anchor size="xs" href={inv.hostedInvoiceUrl} target="_blank" rel="noreferrer">View</Anchor>}
                      {inv.invoicePdf && <Anchor size="xs" ml="xs" href={inv.invoicePdf} target="_blank" rel="noreferrer">PDF</Anchor>}
                    </Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
            </Table.ScrollContainer>
          )}
        </Card>
      )}
    </Stack>
  );
}

/** What changed mid-refund, as money. Falls back to the server's sentence only for a change with no numbers. */
function changedWords(
  h: Extract<PlatformRefundHold, { reason: 'changed-during-refund' }>,
  money: (minor: number, currency: string | null) => string,
): string {
  const parts: string[] = [];
  if (h.refundsOutside) parts.push(`refunds made outside this cancellation went from ${money(h.refundsOutside.from, h.currency)} to ${money(h.refundsOutside.to, h.currency)}`);
  if (h.creditNotes) parts.push(`credit notes went from ${money(h.creditNotes.from, h.currency)} to ${money(h.creditNotes.to, h.currency)}`);
  if (h.invoicesChanged) parts.push('the paid invoices or their payments changed');
  return parts.length ? parts.join('; ') : h.what;
}

/** Why a refund is held, in one clause — the same words wherever a hold is reported. */
function whyHeld(held: NonNullable<PlatformRefundOutcome['held']>): string {
  switch (held.reason) {
    case 'unlabelled-prior-refund': return 'an earlier refund on this customer\'s payment has no service/goodwill label';
    case 'unclassified-invoice-line': return 'an invoice on this customer cannot be read at face value';
    case 'changed-during-refund': return 'the customer\'s payment history changed while the refund was being paid';
    // A reason this screen does not know yet is NOT guessed as one it does (T14): it says only what is certain.
    default: return 'a person has to decide it';
  }
}

/**
 * Refunds HELD for a person, instead of guessing with real money. Three kinds: an earlier refund with no label (D1 —
 * the person picks between two amounts), an invoice that cannot be read at face value, and a history that changed after
 * part of the refund was paid. The last two have no in-system answer: the person settles them in Stripe and closes them
 * here. Not dismissable: it is money waiting, not an event.
 */
type HeldRefundActions = {
  busy: string | null;
  onReload: () => Promise<void>;
  onDecide: (rootOrgId: string, review: RefundDecisionConfirmV1) => Promise<void>;
  onResolveOutside: (rootOrgId: string, subscriptionId: string, review: { revision: number; snapshotDigest: string }, attestation?: RefundOutsideAttestationV1) => Promise<void>;
};
export function HeldRefunds({ rows, ...actions }: { rows: PlatformSubRow[] } & HeldRefundActions) {
  return <Alert color="orange" title={<Text span inherit c="bright">Refunds waiting for a decision</Text>}>
    <Stack gap="sm">
      <Text size="sm">Review the recorded Stripe facts. Decisions below apply to this cancellation; they do not change earlier refunds in Stripe.</Text>
      {rows.flatMap(r => (r.refundHolds ?? []).map(h => <HeldRefundCard key={`${r.rootOrgId}:${h.subscriptionId}:${h.review?.revision ?? 'legacy'}:${h.review?.snapshotDigest ?? 'none'}`} row={r} hold={h} {...actions} />))}
      <Text size="xs" c="dimmed">A refund made in the Stripe dashboard can carry metadata <Code>idlezeroRefundType</Code> = <Code>service</Code> or <Code>goodwill</Code>. The old label <Code>spotctlRefundType</Code> is still understood. Existing Stripe labels remain authoritative.</Text>
    </Stack>
  </Alert>;
}
function HeldRefundCard({ row, hold: h, busy, onReload, onDecide, onResolveOutside }: HeldRefundActions & { row: PlatformSubRow; hold: PlatformRefundHold }) {
  const [choices, setChoices] = useState<Record<string, 'service' | 'goodwill'>>({});
  const [preview, setPreview] = useState<RefundDecisionPreviewV1 | null>(null);
  const [reading, setReading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [outsideAmount, setOutsideAmount] = useState('');
  const meta = h.review;
  const unknown = (meta?.sources ?? []).filter(s => s.observedKind === 'unlabelled' && !['failed', 'canceled'].includes(s.status));
  const decisions = unknown.flatMap(s => choices[s.refundId] ? [{ refundId: s.refundId, treatAs: choices[s.refundId] }] : []);
  const ready = !!meta?.detailsComplete && !!meta.snapshotDigest && decisions.length === unknown.length;
  const request: RefundReviewRequestV1 | null = ready ? { subscriptionId: h.subscriptionId, revision: meta!.revision, snapshotDigest: meta!.snapshotDigest!, decisions } : null;
  const disabled = busy !== null || reading;
  const amount = outsideAmount === '' ? undefined : parseStripeMoneyInput(outsideAmount, h.currency);
  const outsideValid = outsideAmount === '' || amount !== null;
  const performRead = async (refresh: boolean) => {
    setReading(true); setError(null); setPreview(null);
    try {
      if (refresh) { await api.platformBilling.refreshRefundHold(row.rootOrgId, h.subscriptionId); await onReload(); }
      else if (request) setPreview((await api.platformBilling.previewRefundHold(row.rootOrgId, request)).preview);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Refund details could not be read');
      if (e && typeof e === 'object' && 'status' in e && e.status === 409) { setChoices({}); setPreview(null); setConfirming(false); setOutsideAmount(''); await onReload(); }
    }
    finally { setReading(false); }
  };
  return <Stack gap={6}>
    <Text size="sm" fw={600}>{row.orgName} — refund {h.subscriptionId}</Text>
    <Text size="xs">{meta?.heldSince ? `Held since ${new Date(meta.heldSince).toISOString()}` : 'Held since: not recorded for this older hold'}{meta?.snapshotAt ? ` · Stripe facts read ${new Date(meta.snapshotAt).toISOString()}` : ''}</Text>
    {h.reason === 'unlabelled-prior-refund' ? <>
      <Text size="sm">{h.unlabelledCount} earlier refunds without a label: {formatStripeMinor(h.unlabelledAmount, h.currency)}.</Text>
      {!meta?.detailsComplete && <Text size="sm">Individual refund details have not been recorded. Refresh them before deciding.</Text>}
      {(meta?.sources ?? []).map(source => <Card key={source.refundId} withBorder p="xs">
        <Text size="sm">Refund <Code>{source.refundId}</Code> · {formatStripeMinor(source.amount, source.currency)} · {source.status}</Text>
        <Text size="xs">Created {source.createdAt}; payment <Code>{source.paymentIntentId}</Code>; invoices {source.invoiceIds.join(', ')}; {source.mode} mode.</Text>
        {source.mode !== 'unknown' && <Anchor size="xs" href={source.mode === 'test' ? 'https://dashboard.stripe.com/test/payments' : 'https://dashboard.stripe.com/payments'} target="_blank" rel="noopener noreferrer">Open Stripe Payments ({source.mode}); search using the IDs above</Anchor>}
        {unknown.some(r => r.refundId === source.refundId) ? <Select label={`Purpose of refund ${source.refundId}`} value={choices[source.refundId] ?? null} disabled={disabled}
          placeholder="Choose its purpose" data={[{ value: 'service', label: 'Returned service value — subtract it' }, { value: 'goodwill', label: 'Goodwill gesture — do not subtract it' }]}
          onChange={value => { setPreview(null); setChoices(old => { const next = { ...old }; if (value === 'service' || value === 'goodwill') next[source.refundId] = value; else delete next[source.refundId]; return next; }); }} />
          : <Text size="xs">Stripe label: {source.observedKind}; {['failed', 'canceled'].includes(source.status) ? 'this failed/canceled refund is not deducted.' : 'this label is not changed here.'}</Text>}
      </Card>)}
      <Group gap="xs">
        <Button size="xs" variant="default" disabled={disabled} onClick={() => void performRead(true)}>Refresh refund details</Button>
        <Button size="xs" variant="default" disabled={disabled || !ready} onClick={() => void performRead(false)}>Preview refund amount</Button>
      </Group>
      {preview && request && <>
        <Text size="sm">The reviewed choices would refund {formatStripeMinor(preview.amount, preview.currency)}. Confirming authorizes this amount; it does not mean Stripe has settled it.</Text>
        <Button size="xs" disabled={disabled || !hasKnownStripeAmount(preview.amount, preview.currency)} onClick={() => { const proof = preview; setPreview(null); setChoices({}); void onDecide(row.rootOrgId, { ...request, previewDigest: proof.previewDigest }); }}>Confirm refund {formatStripeMinor(preview.amount, preview.currency)}</Button>
      </>}
    </> : <>
      {h.reason === 'unclassified-invoice-line' ? <>
        <Text size="sm">An invoice this system cannot read at face value.</Text>
        <ul>{h.lines.map((l, i) => <li key={`${l.invoiceId}:${i}`}>{formatStripeMinor(l.amount, h.currency)} — {l.description ?? 'no description'} (invoice {l.invoiceId})</li>)}</ul>
        <Text size="xs">Nothing was refunded by this plan. Settle it in Stripe — refund by hand if anything is owed — then close it here.</Text>
      </> : <>
        <Text size="sm">The payment history changed while the refund was being paid: {changedWords(h, formatStripeMinor)}.</Text>
        <Text size="sm">{h.live ? `Current recorded refunds: ${formatStripeMinor(h.live.settled, h.currency)} succeeded, ${formatStripeMinor(h.live.pending, h.currency)} still settling, ${formatStripeMinor(h.live.failed, h.currency)} failed/canceled.` : 'Current refund settlement states are unavailable; refresh before closing.'}</Text>
        <Text size="xs">Work out the remainder in Stripe. No further automatic refund is authorized by closing this hold.</Text>
      </>}
      {confirming ? <>
        <TextInput label="Amount settled outside (optional)" description={`An operator statement only; it is not verified by Stripe here. ${h.currency?.toUpperCase() ?? 'Currency unavailable'}. Enter the currency amount using a decimal point when needed (for example USD 12.34 or JPY 12). Leave empty if not recorded; zero is an explicit statement.`} value={outsideAmount} onChange={e => setOutsideAmount(e.currentTarget.value)} disabled={disabled || !hasKnownStripeAmount(0, h.currency)} error={!outsideValid ? 'Enter a valid non-negative currency amount, without rounding' : undefined} />
        {amount !== undefined && amount !== null && outsideValid && <Text size="xs">Statement to record: {formatStripeMinor(amount, h.currency)} settled outside.</Text>}
        <Group><Button size="xs" color="orange.6" autoFocus loading={busy === `${h.subscriptionId}:outside`} disabled={disabled || !outsideValid || !meta?.snapshotDigest || (h.reason === 'changed-during-refund' && (!h.live || h.live.pending > 0))}
          aria-label={`${row.orgName}: confirm it is settled in Stripe — close it`}
          onClick={() => { if (meta?.snapshotDigest && amount !== null) { setConfirming(false); setOutsideAmount(''); void onResolveOutside(row.rootOrgId, h.subscriptionId, { revision: meta.revision, snapshotDigest: meta.snapshotDigest }, amount === undefined ? undefined : { amountMinor: amount, currency: h.currency! }); } }}>Confirm — it is settled in Stripe</Button>
          <Button size="xs" variant="subtle" disabled={disabled} onClick={() => setConfirming(false)}>Not yet</Button></Group>
      </> : <Button size="xs" variant="default" disabled={disabled} onClick={() => setConfirming(true)} aria-label={`${row.orgName}: I settled this in Stripe — close it`}>I settled it in Stripe — close it</Button>}
    </>}
    {error && <Alert color="red">{error}</Alert>}
  </Stack>;
}
