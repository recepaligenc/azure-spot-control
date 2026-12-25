import { CloudConnectionsPanel } from './CloudConnectionsPanel';
import type { AzureInteractiveListState } from './AzureInteractiveConnectPanel';
import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { Alert, Box, Button, Card, Group, Loader, SegmentedControl, Stack, Text } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import type { CloudConnectionV1 } from '@idlezero/contracts';
import { StatusBadge } from './StatusBadge';
import { MicrosoftConnectionWizard, type MicrosoftReturn } from './MicrosoftConnectionWizard';
import { ExpressAccountMarks } from './ExpressAccountMarks';
import { ConnectAccountWizard } from './ConnectAccountWizard';
import { AwsAccountDetail, AzureAccountTabs, SaasAccountDetail } from './SaasAccountDetail';
import { connectionChip, costRetryPending, inRetryWindow, roleAtScope, rowAction, withPropagation } from '../ui-model/connectionState';
import { awsRowHealth, azureConsequence } from '../ui-model/accountHealth';
import { automationFor, subscriptionLabel } from '../ui-model/azureTarget';
import { useCostRetry } from '../lib/useCostRetry';
import { useExpressAvailability } from '../lib/useExpressAvailability';
import { debugLog } from '../lib/debug';
import { api, type MtAccount } from '../api';
import type { SaasRole } from './SaasSidebar';

/** Microsoft session setup and automation permissions share one guided surface.
 * Server authorization owns access; session records and automation accounts retain separate identities. */
type L = { s: 'loading' } | { s: 'error'; m: string } | { s: 'ok'; a: MtAccount[] };
const CCOLOR: Record<MtAccount['cloud'], string> = { azure: 'blue', aws: 'orange', gcp: 'green' };
const CAN_MANAGE: SaasRole[] = ['admin']; // connect/fix = org-admin (matches the mock's "your admin runs it")

/**
 * BACK-NAV (2026-10-07): the Microsoft wizard and the browser's Back/Forward. The wizard used to open as screen state
 * only while the account detail is a history entry, so Back left Cloud accounts (from the list) or changed the
 * address under an open wizard (from an account detail).
 *
 * Each history entry this screen touches now carries ONE disposition in its history state, and entering an entry
 * (Back, Forward, a reload, a return from another screen) makes the screen agree with it:
 *   OPEN(t)  — pushed by an opening (one entry per opening, same address): the wizard is shown. Reached again, it
 *              comes back passively: no start request, no reconfirm replay, an unfinished outcome in its address is
 *              read back; so no sign-in starts, no action repeats, nothing is granted.
 *   BELOW(t) — the entry the wizard was opened from. Landing on it from OPEN(t) closes the wizard through the
 *              wizard's own close step, which hands up any unfinished outcome.
 *   CLOSED   — where a wizard was closed. Its ?attempt= shows the outcome banner, never the wizard, also after a
 *              reload. The app's own close marks the wizard's entry CLOSED before stepping back off it, so Forward
 *              never brings back a wizard the person closed.
 * BELOW and CLOSED can sit on the same entry (a wizard closed there, then opened again from it): CLOSED describes the
 * entry itself, BELOW only says an OPEN entry sits above it. Precedence on entering: OPEN, then the pending close's
 * BELOW landing, then CLOSED (which only the initializer reads). The outcome banner always follows the entry's address.
 * A real return from Microsoft is a new entry with none of these, and opens the wizard from its address as before.
 * Steps inside the wizard add no entries: some go out to Microsoft and back, and a Back that re-ran one could repeat
 * an action. Independent review: process/review-logs/2026-10-07-accounts-back-navigation/review-log.json.
 */
const WIZARD_ENTRY = 'spotAccountsWizard';
/** Marks the entry the wizard was opened FROM, so the app's own close knows its traversal reached it (review 2026-10-07). */
const BELOW_WIZARD = 'spotAccountsBelowWizard';
const marker = (state: unknown, key: string): string | null => {
  const value = state && typeof state === 'object' ? (state as Record<string, unknown>)[key] : undefined;
  return typeof value === 'string' ? value : null;
};
const entryToken = (state: unknown) => marker(state, WIZARD_ENTRY);
/** CLOSED (see above). History state survives reloads and Back/Forward, which is why it lives there (BACK-NAV-06/08). */
const WIZARD_CLOSED = 'spotAccountsWizardClosed';
const closedHere = (state: unknown) => !!state && typeof state === 'object' && (state as Record<string, unknown>)[WIZARD_CLOSED] === true;
const withoutMarkers = (state: unknown): Record<string, unknown> => {
  const rest = state && typeof state === 'object' ? { ...(state as Record<string, unknown>) } : {};
  delete rest[WIZARD_ENTRY]; delete rest[BELOW_WIZARD];
  return rest;
};
/**
 * The unfinished outcome an address carries (?attempt=), read on load and again when Forward brings an open wizard
 * back. F06 — the one-time handoff code arrives in the FRAGMENT, never the query: when the person who consented
 * cannot assign roles, the callback mints a link for a colleague and hands it back here. It is a bearer credential,
 * so the server puts it after the `#`: a fragment is never sent to any server, which keeps it out of access logs and
 * out of the `Referer` of everything this page loads next. It is erased from the address bar right after loading.
 */
const expressReturnFromAddress = (): { attemptId: string; reason: string | null; handoffToken: string | null } | null => {
  if (typeof window === 'undefined') return null;
  const q = new URLSearchParams(window.location.search);
  const attemptId = q.get('attempt');
  if (!attemptId) return null;
  const handoffToken = new URLSearchParams(window.location.hash.replace(/^#/, '')).get('handoff');
  return { attemptId, reason: q.get('reason'), handoffToken };
};

/**
 * The merged Cloud accounts list (UI redesign wave 7, Mock 2): Azure sign-ins, Azure automation accounts and AWS
 * connections as cards in ONE list, grouped by what kind of access they are. A group is a heading followed by its own
 * list of cards, so assistive technology reads each card with its group.
 */
const CARD_GRID: CSSProperties = {
  display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 460px), 1fr))', gap: 'var(--mantine-spacing-md)',
  listStyle: 'none', margin: 0, padding: 0,
};
function ConnectionGroup({ title, detail, children }: { title: string; detail: string; children: ReactNode }) {
  return <Stack gap={6}>
    <Box><Text component="h3" size="sm" fw={600} c="dark.7" m={0}>{title}</Text><Text size="xs" c="dimmed">{detail}</Text></Box>
    <Box component="ul" style={CARD_GRID}>{children}</Box>
  </Stack>;
}
/** The account's detail address for an AWS connection: the AWS id space is separate from the Azure account ids. */
const AWS_DETAIL = 'aws:';
type AwsList = { s: 'loading' } | { s: 'error'; m: string } | { s: 'ok'; rows: CloudConnectionV1[] };
export type AccountsFilter = 'all' | 'azure' | 'aws';
/** `/accounts?cloud=aws` (the former AWS accounts tab) opens this list filtered to AWS. */
const filterFromAddress = (): AccountsFilter => new URLSearchParams(window.location.search).get('cloud') === 'aws' ? 'aws' : 'all';

export function SaasAccounts({ role = 'admin', detailId: detailIdProp, onDetailId }: { role?: SaasRole; detailId?: string | null; onDetailId?: (id: string | null) => void } = {}) {
  const [l, setL] = useState<L>({ s: 'loading' });
  const accountRows = useRef<readonly MtAccount[]>([]);
  accountRows.current = l.s === 'ok' ? l.a : [];
  const nextCostRetry = Math.min(...accountRows.current.map(row => Date.parse(row.lastCostRetryAt ?? '')).filter(time => time > Date.now()));
  useCostRetry(Number.isFinite(nextCostRetry) ? new Date(nextCostRetry).toISOString() : null);
  const [interactive, setInteractive] = useState<AzureInteractiveListState>({ status: 'loading', enabled: false, connections: [] });
  const [interactiveSelection, setInteractiveSelection] = useState<{ id: string; requestId: number } | null>(null);
  const [connectionNow, setConnectionNow] = useState(Date.now);
  // null = closed; { account } = managing/fixing an existing row (pre-fills the cloud + names that row); {} = a new connect.
  const [wizard, setWizard] = useState<{ account?: MtAccount } | null>(null);
  const [microsoftOpen, setMicrosoftOpen] = useState(() => {
    if (entryToken(window.history.state)) return true; // OPEN(t): back to an open wizard (Back from another screen, a reload)
    if (closedHere(window.history.state)) return false; // CLOSED: the address shows the outcome, not the wizard
    const query = new URLSearchParams(window.location.search);
    return ['attempt', 'azure_connection', 'azure_directory', 'azure_error', 'azure_connection_id', 'azure_discovery_id'].some(key => query.has(key));
  });
  const [startRequest, setStartRequest] = useState(0);
  // BACK-NAV: the token of the history entry this wizard opening pushed; the address a close set, carried to the
  // entry underneath after the app's own close steps back off the wizard's entry; and a request for the wizard to
  // run its own close (so Back hands up an unfinished outcome exactly like the app's close does).
  const wizardEntry = useRef<string | null>(null);
  /** The app's own close in flight: the traversal it started, the address to keep, and navigation to run after it. */
  const closing = useRef<{ token: string; url: string; after: Array<() => void> } | null>(null);
  const detailIdRef = useRef<string | null>(null);
  const microsoftOpenRef = useRef(microsoftOpen);
  /**
   * BACK-NAV-13: whether the wizard is the screen the person is on, kept SYNCHRONOUSLY (a state update lands only at the
   * next render, while a late network answer can arrive in between). Set by every opening and every reopen, cleared by
   * every close and every Back that leaves or hides it; the wizard asks it before accepting a late attempt update.
   */
  const wizardShown = useRef(microsoftOpen);
  const wizardIsCurrent = useCallback(() => wizardShown.current, []);
  const [closeRequest, setCloseRequest] = useState(0);
  const [reauthorizeAccount, setReauthorizeAccount] = useState<MtAccount | null>(null);
  const [otherClouds, setOtherClouds] = useState(false);
  // UI redesign wave 7: AWS connections are rows of the same list, read from the SAVED connection records only — never
  // the live inventory check (it calls AWS under a per-connection lock), so opening this screen makes no provider call.
  const [aws, setAws] = useState<AwsList>({ s: 'loading' });
  const [awsConnectOpen, setAwsConnectOpen] = useState(false);
  const [filter, setFilterState] = useState<AccountsFilter>(filterFromAddress);
  // concept A (GATE-B1 pick, 2026-07-04): the connection's durable home is a DETAIL VIEW, not a modal.
  // CONTROLLED/UNCONTROLLED: when the shell passes `onDetailId`, the selected account lives in the URL
  // (/accounts/<id>) and the shell owns it (controlled) — a direct link / refresh / back reopens the exact account.
  // Standalone (tests, no `onDetailId`) keeps internal state so the list↔detail flow still works. No two-way sync
  // loop: controlled reads the prop directly (no mirrored state), uncontrolled reads the local state.
  const [internalDetailId, setInternalDetailId] = useState<string | null>(null);
  const controlled = onDetailId !== undefined;
  const detailId = controlled ? detailIdProp ?? null : internalDetailId;
  const setDetailId = (id: string | null) => { if (controlled) onDetailId!(id); else setInternalDetailId(id); };
  // AUDIT F4 (minimal honest form): verification is ROW-visible state — the chip says "verifying…"
  // while the probe runs, so the state survives outside any modal/detail context.
  const [verifyingIds, setVerifyingIds] = useState<ReadonlySet<string>>(new Set());
  const canManage = CAN_MANAGE.includes(role);
  const canUseMicrosoft = role === 'admin' || role === 'operator';
  const alive = useRef(true);
  const openInteractive = (id: string) => whenSettled(() => {
    setInteractiveSelection(previous => ({ id, requestId: (previous?.requestId ?? 0) + 1 }));
    resetMicrosoft(); setReauthorizeAccount(null); setExpressReturn(null); pushWizardEntry(); setMicrosoftOpen(true);
  });
  useEffect(() => {
    const now = Date.now();
    const nextExpiry = Math.min(...interactive.connections.flatMap(item => [Date.parse(item.expiresAt), item.sessionExpiresAt ? Date.parse(item.sessionExpiresAt) : NaN]).filter(expiresAt => Number.isFinite(expiresAt) && expiresAt > now));
    if (!Number.isFinite(nextExpiry)) return;
    const timer = window.setTimeout(() => setConnectionNow(Date.now()), Math.min(nextExpiry - now + 1, 2_147_483_647));
    return () => window.clearTimeout(timer);
  }, [interactive.connections, connectionNow]);

  // AUDIT F4 (GATE-B build wave): first-seen times of role-blocked rows — inside the RBAC lag
  // window the chip reads propagation-in-progress and the list re-probes; past it, an honest
  // "broken: role". Session-scoped (the server-side blocked-at timestamp is the backend wave).
  const roleBlockedSince = useRef(new Map<string, number>());
  // BUG-2 (owner 2026-07-04 "verify hata alınca tekrar verify etmiyor"): a COST grant has the same RBAC
  // propagation lag as a role grant, but got no retry window — a failed manual Verify just sat until the
  // next click, so a just-granted role was never picked up. The window OPENS ONLY on a MANUAL verify that
  // leaves the row cost-blocked with a GRANTABLE (forbidden) category (auto-opening would hammer
  // never-granted accounts forever; unauthorized is not grantable so retrying is pointless).
  const manualVerifyAt = useRef(new Map<string, number>());
  const [retryWindowRevision, setRetryWindowRevision] = useState(0);
  const probesInFlight = useRef(new Map<string, {
    promise: Promise<MtAccount | null>;
    intent: { manualCostRetryAt?: number };
    invalidated: boolean;
  }>());
  // Out-of-order guard (codex build-check): only the LATEST load may set the list — a slow earlier
  // response must never overwrite a fresher one after overlapping re-probes.
  const loadSeq = useRef(0);
  const loadInFlight = useRef<Promise<MtAccount[] | null> | null>(null);
  const loadQueued = useRef<Promise<MtAccount[] | null> | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const load = useCallback(function loadAccounts(fresh = false): Promise<MtAccount[] | null> {
    if (!alive.current) return Promise.resolve(null);
    if (loadInFlight.current) {
      if (!fresh) return loadInFlight.current;
      // A completed POST needs a GET started afterwards, never an older read.
      if (!loadQueued.current) loadQueued.current = loadInFlight.current.then(() => {
        loadQueued.current = null;
        return loadAccounts();
      });
      return loadQueued.current;
    }
    const seq = ++loadSeq.current;
    const pending = api.mt.accounts().then(
      (a) => {
        if (!alive.current || seq !== loadSeq.current) return null;
        const seen = roleBlockedSince.current;
        const now = Date.now();
        for (const row of a) {
          if (row.healthStatus === 'role-blocked') { if (!seen.has(row.id)) seen.set(row.id, now); }
          else seen.delete(row.id);
          // cost-grant retry bookkeeping: a RESOLVED row drops its manual-verify marker (window closes).
          if (!(row.healthStatus === 'cost-blocked' && row.lastCostErrorCategory === 'forbidden')) {
            manualVerifyAt.current.delete(row.id);
          }
        }
        accountRows.current = a;
        debugLog('accounts.azure.loaded', { count: a.length });
        setL({ s: 'ok', a });
        setRefreshError(null);
        return a;
      },
      (e: unknown) => {
        if (alive.current && seq === loadSeq.current) {
          const message = e instanceof Error ? e.message : 'failed to load accounts';
          setRefreshError(message);
          setL(previous => previous.s === 'ok' ? previous : { s: 'error', m: message });
        }
        return null;
      },
    ).finally(() => { if (loadInFlight.current === pending) loadInFlight.current = null; });
    loadInFlight.current = pending;
    return pending;
  }, []);
  // Mutation completion must observe a read started after that change. Ordinary
  // polling/focus reads may still share the request already in flight.
  const reloadAfterChange = useCallback((changedAccountId?: string) => {
    const oldProbe = changedAccountId ? probesInFlight.current.get(changedAccountId) : undefined;
    if (oldProbe) oldProbe.invalidated = true;
    void load(true);
  }, [load]);
  useEffect(() => { alive.current = true; load(); return () => { alive.current = false; }; }, [load]);
  const awsSeq = useRef(0);
  const loadAws = useCallback(() => {
    const seq = ++awsSeq.current;
    // Started inside a promise so a client that throws synchronously still lands in the list's own error state.
    void Promise.resolve().then(() => api.cloudConnections.list()).then(
      (rows) => {
        if (!alive.current || seq !== awsSeq.current) return;
        const awsRows = rows.filter((row) => row.provider === 'aws');
        debugLog('accounts.aws.loaded', { count: awsRows.length });
        setAws({ s: 'ok', rows: awsRows });
      },
      (e: unknown) => {
        if (!alive.current || seq !== awsSeq.current) return;
        debugLog('accounts.aws.load-failed', { error: e instanceof Error ? e.name : typeof e });
        setAws({ s: 'error', m: e instanceof Error ? e.message : 'failed to load AWS connections' });
      },
    );
  }, []);
  useEffect(() => { loadAws(); }, [loadAws]);
  useEffect(() => { detailIdRef.current = detailId; }, [detailId]);
  useEffect(() => { microsoftOpenRef.current = microsoftOpen; }, [microsoftOpen]);
  // BACK-NAV: make the screen agree with the entry just entered (dispositions at the top of this file). Nothing here
  // depends on running before SaasShell's own listener: every rewrite keeps the PATH (an OPEN entry is pushed with the
  // address it was opened from and the wizard changes only the query), and the shell routes on the path alone.
  useEffect(() => {
    const loaded = entryToken(window.history.state);
    if (loaded) wizardEntry.current = loaded; // the initializer reopened the wizard on its own entry: own it again
    else if (marker(window.history.state, BELOW_WIZARD)) {
      window.history.replaceState(withoutMarkers(window.history.state), '', window.location.href);
    }
    const onPop = () => {
      const pending = closing.current;
      if (pending) {
        closing.current = null;
        // Only the traversal this close started may rewrite where it lands (and mark it CLOSED); if another
        // navigation got there first, the address is left alone and the ordinary handling below applies to it.
        if (marker(window.history.state, BELOW_WIZARD) === pending.token) {
          window.history.replaceState({ ...withoutMarkers(window.history.state), [WIZARD_CLOSED]: true }, '', pending.url);
        }
        // Navigation and openings asked for while the close was in flight run now, from where it landed.
        pending.after.forEach(run => run());
      }
      const token = entryToken(window.history.state);
      if (token) {
        if (wizardEntry.current !== token) { // OPEN(t) reached again: bring the wizard back, passively
          wizardEntry.current = token; wizardShown.current = true;
          setReauthorizeAccount(null); setInteractiveSelection(null);
          setExpressReturn(expressReturnFromAddress()); setMicrosoftOpen(true);
        }
        return;
      }
      if (wizardEntry.current) { // left the wizard's entry: its own close, which also hands up any unfinished outcome
        wizardEntry.current = null; wizardShown.current = false;
        setCloseRequest(value => value + 1);
        return;
      }
      // The outcome banner is part of the screen too: it follows the entry's address, so "Review permission setup"
      // opens the attempt THIS entry names (review BACK-NAV-10). The one-time handoff code is never in an address
      // (F06), so it is kept only while the attempt is the same one.
      setExpressReturn(previous => {
        const next = expressReturnFromAddress();
        return next && previous?.attemptId === next.attemptId ? { ...next, handoffToken: next.handoffToken ?? previous.handoffToken } : next;
      });
      // A CLOSED entry shows no wizard, even one this screen does not own (opened from a return address). It is
      // hidden without the close step, which would write the departing attempt into THIS entry (review BACK-NAV-11).
      if (closedHere(window.history.state) && microsoftOpenRef.current) { wizardShown.current = false; setMicrosoftOpen(false); }
      if (marker(window.history.state, BELOW_WIZARD)) {
        window.history.replaceState(withoutMarkers(window.history.state), '', window.location.href);
      }
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);
  useEffect(() => {
    if (!microsoftOpen && !detailId) return;
    const refresh = () => { if (document.visibilityState === 'visible') void load(); };
    const timer = window.setInterval(refresh, 30_000);
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [microsoftOpen, detailId, load]);

  /**
   * The express-connect return, read ONCE on mount.
   *
   * Read from the URL rather than from state because the customer arrives here by a full page navigation from
   * Microsoft — there is no in-app state to carry across it.
   */
  // F06: read once from the address (see expressReturnFromAddress); the fragment is erased by the effect below.
  const [expressReturn, setExpressReturn] = useState(expressReturnFromAddress);

  /**
   * ERASE THE FRAGMENT IMMEDIATELY — not on dismiss, and not never.
   *
   * The value is already in React state by the time this runs, so nothing is lost; what goes away is the copy
   * sitting in the address bar, in the history entry a screenshot would capture, and in whatever a reload would
   * re-expose. It is stripped in an effect rather than in the initializer above because rewriting history during
   * render is a side effect in the wrong place.
   */
  useEffect(() => {
    if (typeof window === 'undefined' || !window.location.hash) return;
    const url = new URL(window.location.href);
    url.hash = '';
    window.history.replaceState(window.history.state, '', url.toString()); // keeps BACK-NAV's markers (review BACK-NAV-05)
  }, []);

  // Per-row in-flight guard (codex build-check): the 30s propagation interval and a manual Verify
  // must never stack probes on the same row — a ref (not state) so interval closures read fresh.
  const recheckRow = useCallback(function recheckAccount(id: string, manual = false, requestedAt = Date.now(), afterChange = false): Promise<MtAccount | null> {
    if (!alive.current) return Promise.resolve(null);
    const existing = probesInFlight.current.get(id);
    if (afterChange || existing?.invalidated) {
      // A saved credential/scope or grant cannot reuse a probe begun before it.
      // Keep the old entry until its own cleanup; later callers share the fresh probe.
      if (existing) existing.invalidated = true;
      return (async () => {
        if (existing) await existing.promise;
        const current = await load(true);
        if (!alive.current || !current?.some(account => account.id === id)) return null;
        return recheckAccount(id, manual, requestedAt);
      })();
    }
    const known = accountRows.current.find(row => row.id === id);
    // recheck enforces the cost deadline server-side while still checking sign-in
    // and machines. A manual check during that wait must not open a cost retry loop.
    const openCostRetryWindow = manual && (!known || !costRetryPending(known, requestedAt));
    if (existing) {
      // Share the request, but retain the first eligible manual caller's intent.
      // Further callers must not extend that bounded window.
      if (openCostRetryWindow && (existing.intent.manualCostRetryAt === undefined || requestedAt < existing.intent.manualCostRetryAt)) {
        existing.intent.manualCostRetryAt = requestedAt;
        manualVerifyAt.current.set(id, existing.intent.manualCostRetryAt);
      }
      return existing.promise;
    }
    const startedAt = requestedAt;
    const intent = { manualCostRetryAt: openCostRetryWindow ? startedAt : undefined };
    if (openCostRetryWindow) manualVerifyAt.current.set(id, startedAt);
    setVerifyingIds(prev => new Set(prev).add(id));
    let refreshed: MtAccount | null = null;
    const pending = api.mt.accounts.recheck(id).then(async row => {
      if (!alive.current || row.id !== id) return null;
      const current = await load(true);
      refreshed = current?.find(account => account.id === id) ?? null;
      return refreshed;
    }).catch(async () => {
      const current = await load(true);
      refreshed = current?.find(account => account.id === id) ?? null;
      return null;
    }).finally(() => {
      probesInFlight.current.delete(id);
      if (alive.current) {
        if (intent.manualCostRetryAt !== undefined) {
          // A successful fresh read closes the window; never revive it from the
          // pre-check row after load() cleared its marker.
          if (refreshed?.healthStatus === 'cost-blocked' && refreshed.lastCostErrorCategory === 'forbidden') {
            manualVerifyAt.current.set(id, intent.manualCostRetryAt);
            // The refresh can render before this decision; notify the interval owner.
            setRetryWindowRevision(value => value + 1);
          } else manualVerifyAt.current.delete(id);
        }
        setVerifyingIds(prev => { const next = new Set(prev); next.delete(id); return next; });
      }
    });
    probesInFlight.current.set(id, { promise: pending, intent, invalidated: false });
    return pending;
  }, [load]);
  const verifyMicrosoft = useCallback((id: string, manual = true, afterChange = false) => recheckRow(id, manual, Date.now(), afterChange), [recheckRow]);

  // While any row sits in the RBAC lag window, re-probe every 30s at LIST level — the propagation
  // state survives closing any modal/detail (AUDIT F4); it times out into the honest broken chip.
  useEffect(() => {
    if (l.s !== 'ok') return;
    const inWindow = l.a.filter((a) =>
      inRetryWindow(a, roleBlockedSince.current.get(a.id), manualVerifyAt.current.get(a.id), Date.now()));
    if (!inWindow.length) return;
    // the bound is re-checked at EVERY tick (codex: a stalled reload must never keep fresh probes —
    // which bypass the negative cache — running past the 5-min window)
    const t = setInterval(() => {
      const now = Date.now();
      for (const a of inWindow) {
        if (inRetryWindow(a, roleBlockedSince.current.get(a.id), manualVerifyAt.current.get(a.id), now)) void recheckRow(a.id);
      }
    }, 30_000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [l, retryWindowRevision]);

  // Cascade after a successful account change: the list + Financials re-load (§4.0 side-effect chain). The toast copy
  // matches the OUTCOME — a connect, an upgrade, and an offboard each read accurately (codex F4: a single "connected"
  // string for all three meant an offboard surfaced "Account connected — is now managed").
  const onChanged = ({ kind, accountName }: { kind: 'connected' | 'registered' | 'upgraded' | 'offboarded' | 'fixed'; accountName: string }) => {
    setWizard(null);
    reloadAfterChange();
    const toast =
      kind === 'offboarded'
        ? { color: 'blue', title: 'Account offboarded', message: `${accountName}: vendor use stopped. Delete the role in your cloud to fully revoke — your data is untouched.` }
        : kind === 'fixed'
          // the FIX flow only reaches Done after the live sign-in probe succeeded — "verified" here is honest
          ? { color: 'green', title: 'Account fixed', message: `${accountName}: the credential signs in again. Boxes reconcile once the role is in place (confirm least-privilege in your portal).` }
        : kind === 'upgraded'
          ? { color: 'green', title: 'Access tier upgraded', message: `${accountName} — the new least-privilege grant is verified.` }
          : kind === 'registered'
            // an SP credential is STORED but its RBAC is not yet verified — do NOT claim "is now managed" (domain honesty)
            ? { color: 'blue', title: 'Credential registered', message: `${accountName}: stored in the vault. Grant the service principal its least-privilege role in your subscription, then verify it signs in — it isn’t managed until access is confirmed.` }
            : { color: 'green', title: 'Account connected', message: `${accountName} is now managed — it appears in Cloud accounts and Account financials.` };
    notifications.show(toast);
  };

  /** One history entry per opening; reused when the wizard is already on its own entry (opened again from inside). */
  const pushWizardEntry = () => {
    wizardShown.current = true; // every opening goes through here, including one reusing its entry (onRepair)
    if (wizardEntry.current && entryToken(window.history.state) === wizardEntry.current) return;
    const token = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const base = withoutMarkers(window.history.state);
    window.history.replaceState({ ...base, [BELOW_WIZARD]: token }, '', window.location.href); // keeps a "closed here" mark
    const open: Record<string, unknown> = { ...base, [WIZARD_ENTRY]: token };
    delete open[WIZARD_CLOSED];
    window.history.pushState(open, '', window.location.href);
    wizardEntry.current = token;
  };
  /** An opening asked for while the app's own close is still stepping back waits until that step lands (BACK-NAV-07). */
  const whenSettled = (open: () => void) => { if (closing.current) closing.current.after.push(open); else open(); };
  /** The app's own close: also steps back off the wizard's entry (unless something was opened on top of it). */
  const closeMicrosoft = (pending?: MicrosoftReturn | null) => {
    const token = wizardEntry.current && entryToken(window.history.state) === wizardEntry.current ? wizardEntry.current : null;
    resetMicrosoft(pending);
    wizardEntry.current = null;
    if (token) {
      // Mark the wizard's own entry CLOSED before stepping back off it, so Forward never brings this wizard back.
      window.history.replaceState({ ...withoutMarkers(window.history.state), [WIZARD_CLOSED]: true }, '', window.location.href);
      closing.current = { token, url: window.location.href, after: [] };
      window.history.back();
    }
    else window.history.replaceState({ ...withoutMarkers(window.history.state), [WIZARD_CLOSED]: true }, '', window.location.href);
  };
  /**
   * "Open connection" closes the wizard and opens an account in one click. The account opens only AFTER the close's
   * traversal lands — opened first, the traversal would land on the new entry instead — and an account that is
   * already on screen is not opened again (no second entry for the same detail).
   */
  const openAccountFromWizard = (id: string) => {
    const open = () => { if (id !== detailIdRef.current) setDetailId(id); };
    if (closing.current) closing.current.after.push(open); else open();
  };
  /** Screen state and address only, no history traversal: used before every opening and by every close. */
  const resetMicrosoft = (pending?: MicrosoftReturn | null) => {
    wizardShown.current = false; setMicrosoftOpen(false); setExpressReturn(pending ?? null); setReauthorizeAccount(null);
    const url = new URL(window.location.href);
    for (const key of ['attempt', 'reason', 'azure_connection', 'azure_directory', 'azure_error', 'azure_connection_id', 'azure_discovery_id']) url.searchParams.delete(key);
    if(pending)url.searchParams.set('attempt',pending.attemptId);
    window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
  };
  const startMicrosoft = () => whenSettled(() => {
    resetMicrosoft(); setInteractiveSelection(null); setStartRequest(value => value + 1); pushWizardEntry(); setMicrosoftOpen(true);
  });
  const openManagement = (account: MtAccount) => {
    if (account.source === 'express-app') setDetailId(account.id);
    else setWizard({ account });
  };
  const reconfirm = (account: MtAccount) => {
    if (account.source !== 'express-app') { setWizard({ account }); return; }
    whenSettled(() => { resetMicrosoft(); setReauthorizeAccount(account); setStartRequest(value => value + 1); pushWizardEntry(); setMicrosoftOpen(true); });
  };
  /** `/accounts?cloud=aws` stays the address of the AWS-only list, so a refresh or a shared link keeps the filter. */
  const setFilter = (next: AccountsFilter) => {
    debugLog('accounts.filter', { from: filter, to: next });
    setFilterState(next);
    const url = new URL(window.location.href);
    if (next === 'aws') url.searchParams.set('cloud', 'aws'); else url.searchParams.delete('cloud');
    window.history.replaceState(window.history.state, '', url.toString()); // keeps BACK-NAV's markers
  };
  const openAws = (id: string) => { debugLog('accounts.aws.open', { id }); setDetailId(`${AWS_DETAIL}${id}`); };
  // Leaving an AWS view re-reads the saved connections: its setup screen may have created, verified or disconnected one.
  const closeAws = () => { setAwsConnectOpen(false); if (detailId?.startsWith(AWS_DETAIL)) setDetailId(null); loadAws(); };
  const connectBtn = <Group gap="xs">
    {canUseMicrosoft && <Button size="sm" onClick={startMicrosoft}>Connect Microsoft account</Button>}
    <Button size="sm" variant="default" disabled={!canManage} title={!canManage ? 'Connecting an automation account needs the Admin role' : undefined} onClick={() => setWizard({})}>Other connection methods</Button>
    <Button size="sm" disabled={!canManage} title={!canManage ? 'Connecting an AWS account needs the Admin role' : undefined} onClick={() => { debugLog('accounts.aws.connect-open'); setAwsConnectOpen(true); }}>Connect AWS account</Button>
  </Group>;
  const automationAccounts = l.s === 'ok' ? l.a : [];
  const detailRow = detailId ? automationAccounts.find(a => a.id === detailId) : undefined;
  const awsRows = aws.s === 'ok' ? aws.rows : [];
  const awsDetailRow = detailId?.startsWith(AWS_DETAIL) ? awsRows.find(row => `${AWS_DETAIL}${row.id}` === detailId) : undefined;
  const awsPanelProps = { canManage, canOperate: role === 'admin' || role === 'operator', canReadCost: ['admin', 'finops', 'auditor'].includes(role), canQueryCost: ['admin', 'finops'].includes(role) };
  const showAzure = filter !== 'aws';
  const showAws = filter !== 'azure';
  const azureEmpty = automationAccounts.length === 0 && interactive.connections.length === 0 && l.s === 'ok' && interactive.status === 'ready';
  const azureRowsShown = showAzure && (automationAccounts.length > 0 || interactive.connections.length > 0);
  const awsRowsShown = showAws && awsRows.length > 0;
  // Read once for the whole screen (list rows AND the manage view), and only when an express account exists to show it on.
  const expressAvailability = useExpressAvailability(automationAccounts.some(a => a.source === 'express-app'));

  return (
    <Stack>
      <MicrosoftConnectionWizard opened={microsoftOpen} role={role} accounts={automationAccounts}
        accountsStatus={l.s === 'ok' ? 'ready' : l.s === 'loading' ? 'loading' : 'error'}
        onConnectionsChange={setInteractive} selectionRequest={interactiveSelection} startRequest={startRequest}
        returned={expressReturn} reauthorizeAccount={reauthorizeAccount} onClose={closeMicrosoft} closeRequest={closeRequest} isCurrent={wizardIsCurrent}
        onSaved={reloadAfterChange} onOpenAccount={openAccountFromWizard} onVerify={verifyMicrosoft} onRepair={reconfirm}/>
      {refreshError && l.s === 'ok' && <Alert color="orange" title="Connection status could not refresh">{refreshError} Previous saved results remain visible.<Button variant="subtle" onClick={() => void load()}>Refresh connection status</Button></Alert>}
      {microsoftOpen && l.s === 'error' && <Alert color="orange" title="Workspace accounts are unavailable">{l.m}<Button variant="subtle" onClick={() => void load()}>Retry automation accounts</Button></Alert>}
      {!microsoftOpen && expressReturn && <Alert color="orange" title="Your permission setup has an unfinished outcome">
        Closing the wizard does not cancel the attempt or undo recorded Azure changes.
        <Button variant="light" onClick={() => whenSettled(() => { pushWizardEntry(); setMicrosoftOpen(true); })}>Review permission setup</Button>
      </Alert>}
      {!microsoftOpen && (awsDetailRow ? <AwsAccountDetail connection={awsDetailRow} role={role} onBack={closeAws} panelProps={awsPanelProps}/>
      : awsConnectOpen ? <Stack>
        <Group gap="xs"><Button variant="subtle" size="xs" onClick={closeAws} aria-label="Back to accounts">← Accounts</Button><Text fw={700} size="lg">Connect AWS account</Text></Group>
        <CloudConnectionsPanel key="aws-connect" providerOnly="aws" {...awsPanelProps}/>
      </Stack>
      : detailRow ? <AzureAccountTabs account={detailRow} role={role} onBack={() => setDetailId(null)}
        health={<SaasAccountDetail account={detailRow} role={role}
          onBack={() => setDetailId(null)} onOpenWizard={reconfirm} onRowChanged={reloadAfterChange}
          onVerify={verifyMicrosoft} availability={expressAvailability}/>}/>
      : <>
      {/* Mock 2: the ways to connect first, one per cloud, then the one list. */}
      <Group justify="space-between" align="center">
        {connectBtn}
        <Text size="sm" c="dimmed">Each account reaches only its own cloud.</Text>
      </Group>
      {/* The copy advertised secret-less federation as an equal option; it cannot finish on a real build
          (finding `wif-route-recommended-but-cannot-register`), so it is no longer offered here either. */}
      <Text size="sm" c="dimmed">Microsoft connections use your own Azure access in this application session. Automation accounts use a service principal and can run independently of your session.</Text>
      <SegmentedControl w="fit-content" size="xs" aria-label="Show accounts" value={filter} onChange={v => setFilter(v === 'aws' ? 'aws' : v === 'azure' ? 'azure' : 'all')}
        data={[{ value: 'all', label: 'All clouds' }, { value: 'azure', label: 'Azure' }, { value: 'aws', label: 'AWS' }]}/>

      {showAzure && interactive.status === 'loading' && <Text size="sm" role="status" aria-label="loading the Microsoft connection">Checking your Microsoft connections…</Text>}
      {showAzure && interactive.status === 'error' && <Alert color="orange" title="Microsoft connection status unavailable">Open the Microsoft connection wizard to retry and see the current status.<Button variant="subtle" onClick={startMicrosoft}>Review Microsoft connection</Button></Alert>}
      {showAzure && l.s === 'loading' && <Group justify="center" p="xl"><Loader aria-label="Loading accounts" /></Group>}
      {showAzure && l.s === 'error' && <Alert color="red" title="Couldn’t load accounts">{l.m} <Button size="xs" variant="subtle" onClick={() => void load()}>Retry automation accounts</Button></Alert>}
      {showAws && aws.s === 'loading' && <Text size="sm" role="status">Loading AWS accounts…</Text>}
      {showAws && aws.s === 'error' && <Alert color="red" title="Couldn’t load AWS accounts">{aws.m} <Button size="xs" variant="subtle" onClick={loadAws}>Retry AWS accounts</Button></Alert>}
      {showAzure && azureEmpty && (filter === 'azure' || awsRows.length === 0) ? (
        <Card withBorder p="xl">
          <Stack align="center" gap="xs">
            <Text c="dimmed">{interactive.enabled ? 'No Azure accounts connected yet.' : 'No Azure automation accounts connected yet.'}</Text>
            <Text size="xs" c="dimmed" ta="center" maw={420}>
              Connect a personal or company Microsoft account, choose your resources, then review the access you want to enable.
            </Text>
            {canUseMicrosoft ? <Button size="xs" mt="xs" onClick={startMicrosoft}>Connect your first account</Button> : null}
          </Stack>
        </Card>
      ) : null}
      {filter === 'aws' && aws.s === 'ok' && awsRows.length === 0 && <Card withBorder p="xl"><Stack align="center" gap="xs">
        <Text c="dimmed">No AWS accounts connected yet.</Text>
        {canManage ? <Button size="xs" mt="xs" onClick={() => setAwsConnectOpen(true)}>Connect your first AWS account</Button> : null}
      </Stack></Card>}
      {azureRowsShown || awsRowsShown ? (
        <Stack component="section" aria-label="Cloud account connections" gap="lg">
          {/* ACCOUNTS-CLARITY (2026-10-07): a sign-in that lasts this session and an account that keeps working are
              different things, so they are grouped and named — they were one undifferentiated list, and a sign-in
              beside the automation account made from it read as the same account twice. */}
          {showAzure && interactive.connections.length > 0 && <ConnectionGroup title="Your Microsoft sign-in · this session only"
            detail="Uses your own Azure permissions while you are signed in here. It ends with your session and runs nothing in the background.">
            {interactive.connections.map(connection => {
              const name = connection.name || `${connection.tenants.find(tenant => tenant.id === connection.tenantId)?.name ?? 'Azure connection'} · ${connection.id.slice(-8)}`;
              const expiry = Date.parse(connection.expiresAt);
              const expired = Number.isFinite(expiry) && expiry <= Math.max(connectionNow, Date.now());
              const sessionExpired = !!connection.sessionExpiresAt && Date.parse(connection.sessionExpiresAt) <= Math.max(connectionNow, Date.now());
              const reauthorize = (connection.authorizationStatus === 'reauth-required' && !connection.canRenew) || sessionExpired || (expired && !connection.canRenew);
              const ready = !!connection.name && !!connection.scope;
              const state = interactive.status !== 'ready' || !Number.isFinite(expiry) ? 'Status unavailable' : reauthorize ? 'Reconnect required' : (expired || connection.authorizationStatus === 'reauth-required') && connection.canRenew ? 'Renewal due' : ready ? 'Signed in' : 'Setup needed';
              const subscription = connection.subscriptions.find(item => item.id === connection.scope?.subscriptionId);
              const automation = automationFor(automationAccounts, connection.tenantId, connection.scope);
              return <Card component="li" withBorder radius="md" padding="md" key={`interactive:${connection.id}`}>
                <Group justify="space-between" align="flex-start" wrap="nowrap" gap="xs">
                  <Group gap="xs" wrap="nowrap" style={{ minWidth: 0 }}><StatusBadge color="blue">azure</StatusBadge>
                    {canUseMicrosoft ? <Button variant="transparent" p={0} h="auto" aria-label={`Open Microsoft connection ${name}`} onClick={() => openInteractive(connection.id)}><Text fw={600} style={{ wordBreak: 'break-word' }}>{name}</Text></Button> : <Text fw={600}>{name}</Text>}
                  </Group>
                  <StatusBadge color={reauthorize ? 'orange' : ready ? 'blue' : 'gray'}>{state}</StatusBadge>
                </Group>
                <Text size="sm" mt={6}>{reauthorize ? 'Sign in again to use this connection' : ready ? 'Usable while you are signed in here' : 'Finish choosing its resources to use it'}</Text>
                <Text size="xs" c="dimmed">{Number.isFinite(expiry) && expiry > 0 ? `${expired ? 'Current access expired' : 'Current access expires'} ${new Date(expiry).toLocaleString()}` : reauthorize ? 'No current Microsoft access' : 'Authorization time unavailable'}</Text>
                {connection.canRenew && !reauthorize && <Text size="xs" c="dimmed">Renews during this session</Text>}
                {connection.sessionExpiresAt && <Text size="xs" c="dimmed">Session ends {new Date(connection.sessionExpiresAt).toLocaleString()}</Text>}
                <Text size="xs" mt={6}>Microsoft account · this session</Text>
                <Text size="xs" c="dimmed">Your Microsoft permissions</Text>
                {connection.scope ? <><Text size="xs">{subscription?.name ?? connection.scope.subscriptionId}</Text><Text size="xs">{connection.scope.resourceGroup ?? 'All visible resource groups'}</Text></> : <Text size="xs" c="dimmed">Choose a subscription and resource group</Text>}
                {automation && <Button variant="transparent" p={0} h="auto" onClick={() => setDetailId(automation.id)}><Text size="xs">Automation account: {automation.name}</Text></Button>}
                <Group justify="flex-end" mt="sm">{canUseMicrosoft ? <Button size="xs" variant="default" aria-label={`Manage Microsoft connection ${name}`} onClick={() => openInteractive(connection.id)}>{ready ? 'Manage' : 'Continue setup'}</Button> : <Text size="xs" c="dimmed">view only</Text>}</Group>
              </Card>;
            })}
          </ConnectionGroup>}
          {showAzure && automationAccounts.length > 0 && <ConnectionGroup title="Automation accounts · keep working after you sign out"
            detail="Use the application's own identity and the permissions granted to it, so your machines stay managed when you are not here.">
            {automationAccounts.map((a) => {
              // state-matched action + one state vocabulary (concept A — AUDIT F2/F3/F5)
              const chip = verifyingIds.has(a.id)
                ? { label: 'verifying…', color: 'blue' }
                : withPropagation(connectionChip(a), roleBlockedSince.current.get(a.id), Date.now());
              const action = rowAction(a);
              return (
                <Card component="li" withBorder radius="md" padding="md" key={`automation:${a.id}`}>
                  <Group justify="space-between" align="flex-start" wrap="nowrap" gap="xs">
                    <Group gap="xs" wrap="nowrap" style={{ minWidth: 0 }}>
                      <StatusBadge color={CCOLOR[a.cloud]}>{a.cloud}</StatusBadge>
                      <Button variant="transparent" p={0} h="auto" onClick={() => setDetailId(a.id)} aria-label={`Open ${a.name}`}>
                        <Text fw={600} style={{ wordBreak: 'break-word' }}>{a.name}</Text>
                      </Button>
                    </Group>
                    <StatusBadge color={chip.color}>{chip.label}</StatusBadge>
                  </Group>
                  {/* GRANT-1 W4: an express account on an older permission set, or with a provider not confirmed registered,
                      says so on its card with the one next step that helps (the same re-authorization as Manage). */}
                  <ExpressAccountMarks account={a} canManage={canManage} onReauthorize={reconfirm} availability={expressAvailability}/>
                  <Text size="sm" mt={6}>{azureConsequence(a)}</Text>
                  <Text size="xs" mt={6}>{a.source === 'express-app' ? 'Microsoft application · automation' : a.identity}</Text>
                  <Text size="xs" c="dimmed">{roleAtScope(a)}</Text>{a.cloud === 'azure' && <Text size="xs">{subscriptionLabel(a.subscriptionId, interactive.connections)}</Text>}
                  <Group justify="flex-end" mt="sm">
                    {canManage ? (
                      // Verify lives ON the card (owner ask 2026-07-04: "bu ekranda verify da olmalı") — a re-check
                      // must not require opening Manage. It sits beside the state-matched primary (Fix/Manage);
                      // for a never-checked row Verify IS the primary.
                      <Group gap={6} wrap="nowrap">
                        <Button size="xs" variant={action === 'verify' ? 'filled' : 'outline'} loading={verifyingIds.has(a.id)} title={costRetryPending(a) ? `Check sign-in and machine access now. Cost checks wait until ${new Date(a.lastCostRetryAt!).toLocaleString()}.` : undefined} onClick={() => void recheckRow(a.id, true)} aria-label={`Verify ${a.name}`}>Verify</Button>
                        {action === 'fix' ? (
                          <Button size="xs" variant="filled" color="orange.6" aria-label={`Fix ${a.name}`} onClick={() => openManagement(a)}>Fix</Button>
                        ) : (
                          <Button size="xs" variant="default" aria-label={`Manage ${a.name}`} onClick={() => openManagement(a)}>Manage</Button>
                        )}
                      </Group>
                    ) : (
                      <Text size="xs" c="dimmed">view only</Text>
                    )}
                  </Group>
                </Card>
              );
            })}
          </ConnectionGroup>}
          {awsRowsShown && <ConnectionGroup title="AWS accounts"
            detail="Saved results of each connection's last setup checks. Open an account to see its checks and its AWS setup.">
            {awsRows.map((c) => {
              const health = awsRowHealth(c);
              // One action per AWS card: a repair for an admin when a check is missing, otherwise open the account.
              const fix = health.needsFix && canManage;
              return <Card component="li" withBorder radius="md" padding="md" key={`aws:${c.id}`}>
                <Group justify="space-between" align="flex-start" wrap="nowrap" gap="xs">
                  <Group gap="xs" wrap="nowrap" style={{ minWidth: 0 }}><StatusBadge color={CCOLOR.aws}>aws</StatusBadge><Text fw={600} style={{ wordBreak: 'break-word' }}>{c.name}</Text></Group>
                  <StatusBadge color={health.color}>{health.label}</StatusBadge>
                </Group>
                <Text size="sm" mt={6}>{health.consequence}</Text>
                <Text size="xs" mt={6} c="dimmed" style={{ overflowWrap: 'anywhere' }}>AWS account {c.scopeId}{c.regions.length ? ` · ${c.regions.join(', ')}` : ''}</Text>
                <Group justify="flex-end" mt="sm">
                  <Button size="xs" variant={fix ? 'filled' : 'default'} color={fix ? 'orange.6' : undefined} aria-label={`${fix ? 'Fix' : 'Open'} ${c.name}`} onClick={() => openAws(c.id)}>{fix ? 'Fix' : 'Open'}</Button>
                </Group>
              </Card>;
            })}
          </ConnectionGroup>}
        </Stack>
      ) : null}

      {!canManage ? (
        <Text size="xs" c="dimmed">Connecting or fixing an account needs the Admin role. You can review the connected accounts and their health.</Text>
      ) : null}

      <Button variant="subtle" size="xs" w="fit-content" onClick={() => setOtherClouds(value => !value)} aria-expanded={otherClouds}>AWS and Google Cloud connections</Button>
      {otherClouds && <CloudConnectionsPanel canManage={canManage} canOperate={role === 'admin' || role === 'operator'} canReadCost={['admin', 'finops', 'auditor'].includes(role)} canQueryCost={['admin', 'finops'].includes(role)}/>}
      </>)}
      {wizard ? (
        <ConnectAccountWizard
          opened
          managing={wizard.account ?? null}
          onClose={() => setWizard(null)}
          onChanged={onChanged}
          onRowChanged={reloadAfterChange}
          onVerify={verifyMicrosoft}
        />
      ) : null}
    </Stack>
  );
}
