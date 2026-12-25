import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Button, Card, Code, CopyButton, Group, Loader, Stack, Text } from '@mantine/core';
import { StatusBadge } from './StatusBadge';
import { api } from '../api';
import type { ExpressConnectAttemptV1 } from '@idlezero/contracts';
import { ALERT_A11Y } from './alert-a11y';
import { ExpressConnectFlow, ExpressGrantProgress, SUPERSEDED_TITLE, TAKEN_OVER_TITLE, expressFailureMessage, type ExpressConnectFlowProps } from './ExpressConnectFlow';
import { ExpressProviderResults } from './ExpressGrantReview';

/**
 * What the customer sees when Microsoft sends them back.
 *
 * WHY IT EXISTS. The OAuth callbacks bounce the browser to `/accounts?attempt=…&reason=…`, and NOTHING read those
 * parameters: the person landed on an ordinary account list with the outcome sitting unread in the address bar.
 * They had no way to tell whether anything had connected — which the owner asked directly, and which is the whole
 * point of returning them here rather than leaving them on a Microsoft page.
 *
 * IT REPORTS THE ATTEMPT'S OWN STATE, not the query string. `reason` explains what went wrong on the way back, but
 * whether the account is connected is a fact about the attempt, and the server owns it. Trusting a URL the customer
 * could edit — or that could simply be stale after a reload — to say "connected" is exactly the kind of claim §1.8
 * forbids.
 */

/** Plain sentences, one per state. Each says what HAPPENED and what the person can do next. */
const OUTCOME: Record<ExpressConnectAttemptV1['state'], { title: string; body: string; tone: 'ok' | 'wait' | 'bad' | 'info' }> = {
  'not-started': { tone: 'info', title: 'Nothing has been requested yet', body: 'This attempt never reached Microsoft.' },
  'awaiting-admin-consent': {
    tone: 'wait',
    title: 'Not connected yet — the approval is still outstanding',
    body: 'You came back before approving, or the approval did not reach us. You can continue whenever you are ready.',
  },
  'awaiting-subscription-admin': {
    tone: 'wait',
    title: 'Not connected yet — waiting for an account owner',
    body: 'The approval went through, but the person who signed in cannot assign roles. Someone who can has to finish it.',
  },
  granting: {
    tone: 'info',
    title: 'Approved — choosing where we may manage machines',
    body: 'Review the selected resource scope and the current permission outcome before continuing.',
  },
  granted: {
    tone: 'ok',
    title: 'Permissions saved',
    body: 'The reviewed role grants were saved. Application sign-in and runtime access are checked separately; permissions can be changed in Azure at any time.',
  },
  partial: {tone:'wait',title:'Permission setup is incomplete',body:'Review the saved steps and the next action below. Any changes already made in Azure are preserved.'},
  'recovery-required': {tone:'wait',title:'Azure changes need reconciliation',body:'The result is incomplete or uncertain. The operation journal has been retained.'},
  'cancellation-requested': {tone:'wait',title:'Cancellation requested',body:'An in-flight Azure write may still finish; recorded changes remain visible.'},
  failed: { tone: 'bad', title: 'Not connected', body: '' }, // the reason below carries the real message
  abandoned: { tone: 'info', title: 'Stopped', body: 'This attempt was stopped. Stopping does not undo Azure changes that were already recorded.' },
};

const COLOR = { ok: 'green', wait: 'yellow', bad: 'red', info: 'blue' } as const;

/**
 * Alert props shared by every render — both fixes come from the FIRST visual audit this surface ever received.
 *
 * `closeButtonLabel`: `withCloseButton` renders an icon-only button with no accessible name. axe rates that
 * `button-name` CRITICAL, and it is: a screen-reader user is offered a control that announces nothing.
 *
 * `styles.title`: the tone accent is `yellow` for the waiting states, and CLAUDE.md already records that the warm
 * accents are AA for LARGE text only — an owner brand-palette call. So the accent keeps doing what it is good at
 * (the icon and border identify the tone at a glance) and the TITLE renders in body text colour, which is what a
 * reader actually has to read. This changes no brand colour and takes nothing away: the title's words already
 * carry the state, so colour was never the only cue.
 */

export interface ExpressReturnBannerProps {
  attemptId: string;
  guided?: boolean;
  /**
   * The one-time handoff code, when the callback minted one (F06). Shown ONLY here and only now: the server keeps
   * a fingerprint of it and never the link, so it cannot be looked up again — which is exactly why a wait with no
   * link rendered was the dead end §5.5 forbids.
   */
  handoffToken?: string | null;
  /** The short sentence the callback attached, when the return itself went wrong. */
  reason?: string | null;
  onDismiss?: () => void;
  /** Refresh the account list once this attempt has a persisted successful grant. */
  onConnected?: (attempt: ExpressConnectAttemptV1) => void;
  onAttemptChange?: (attempt: ExpressConnectAttemptV1) => void;
}

export function ExpressReturnBanner(props: ExpressReturnBannerProps) {
  // A different return is a different lifetime, including its reads, handoff token and completion notification.
  return <ExpressReturnStatus key={props.attemptId} {...props} />;
}

function ExpressReturnStatus({ attemptId, reason, handoffToken, onDismiss, onConnected, onAttemptChange, guided }: ExpressReturnBannerProps) {
  const [attempt, setAttempt] = useState<ExpressConnectAttemptV1 | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [resumeTarget, setResumeTarget] = useState<ExpressConnectFlowProps['target'] | null>(null);
  const [resumeOpen, setResumeOpen] = useState(false);
  const [flowVersion, setFlowVersion] = useState(0);
  const [resumeAttemptId, setResumeAttemptId] = useState(attemptId);
  const [refresh, setRefresh] = useState(0);
  const [watchError, setWatchError] = useState<string | null>(null);
  const [watchPaused, setWatchPaused] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [readRetry, setReadRetry] = useState(0);
  const current = useRef<ExpressConnectAttemptV1 | null>(null);
  const revision = useRef(0);
  const replaced = useRef(new Set<string>());
  const waitingForAdmin = useRef(false);
  const notified = useRef(new Set<string>());
  const connectedCallback = useRef(onConnected);
  const changedCallback = useRef(onAttemptChange);
  useEffect(() => { connectedCallback.current = onConnected; }, [onConnected]);
  useEffect(() => { changedCallback.current = onAttemptChange; }, [onAttemptChange]);
  useEffect(() => { if (attempt) changedCallback.current?.(attempt); }, [attempt]);

  const acceptAttempt = useCallback((next: ExpressConnectAttemptV1) => {
    const previous = current.current;
    if (replaced.current.has(next.attemptId)) return;
    if (previous?.attemptId === next.attemptId && Date.parse(next.updatedAt) < Date.parse(previous.updatedAt)) return;
    if (previous && previous.attemptId !== next.attemptId) {
      replaced.current.add(previous.attemptId);
      waitingForAdmin.current = false;
    }
    if (next.state === 'awaiting-subscription-admin' || next.handoffId) waitingForAdmin.current = true;
    revision.current += 1;
    current.current = next;
    setAttempt(next);
  }, []);

  useEffect(() => {
    let alive = true;
    setError(null);
    api.mt.express
      .get(attemptId)
      .then((a) => { if (alive) {
        acceptAttempt(a);
        // A restart keeps the directory this setup already used, so it does not begin again at the account picker (S5).
        const originalTarget = a.accountId ? { accountId: a.accountId }
          : a.pendingAccount?.name ? { name: a.pendingAccount.name, ...(a.consentedTenantId ? { tenantId: a.consentedTenantId } : {}) } : null;
        setResumeTarget(originalTarget);
        setResumeOpen(!!originalTarget && (['granting','partial','recovery-required','awaiting-subscription-admin','awaiting-admin-consent'].includes(a.state) || a.failureReason === 'expired' || (a.state === 'failed' && a.failureReason === 'azure-directory-required')));
      } })
      .catch((e: unknown) => { if (alive) setError(e instanceof Error ? e.message : String(e)); });
    return () => { alive = false; };
  }, [attemptId, acceptAttempt, readRetry]);

  useEffect(() => {
    if (attempt?.state !== 'granted' || notified.current.has(attempt.attemptId)) return;
    notified.current.add(attempt.attemptId);
    connectedCallback.current?.(attempt);
  }, [attempt]);

  const activeAttemptId = attempt?.attemptId;
  const watching = attempt?.state === 'awaiting-subscription-admin'
    || (attempt?.state === 'granting' && (waitingForAdmin.current || attempt.operation?.status === 'running'))
    || attempt?.state === 'cancellation-requested';
  useEffect(() => {
    if (!watching || !activeAttemptId) return;
    let alive = true;
    let inFlight = false;
    let stopped = false;
    let failures = 0;
    let timer: ReturnType<typeof setTimeout>;
    const deadline = Date.now() + 10 * 60_000;
    setWatchError(null);
    setWatchPaused(false);
    setRefreshing(false);
    const pause = () => {
      stopped = true;
      clearTimeout(timer);
      if (alive) setWatchPaused(true);
    };
    const read = async () => {
      if (!alive || stopped || inFlight) return;
      if (Date.now() >= deadline) { pause(); return; }
      if (document.visibilityState === 'hidden') { schedule(); return; }
      clearTimeout(timer);
      inFlight = true;
      setRefreshing(true);
      const startedRevision = revision.current;
      try {
        const next = await api.mt.express.get(activeAttemptId);
        failures = 0;
        if (alive) setWatchError(null);
        // A scope/grant/restart action completed while this read was pending. Its result owns the newer state.
        if (alive && startedRevision === revision.current && next.attemptId === activeAttemptId) {
          // A colleague can advance the flow in another browser. Reload the embedded flow only on a state
          // transition; repeated waiting snapshots must not erase an in-progress form.
          if (current.current?.state !== next.state) {
            setResumeAttemptId(next.attemptId);
            setFlowVersion(value => value + 1);
          }
          acceptAttempt(next);
        }
      } catch (e: unknown) {
        if (alive && startedRevision === revision.current) {
          setWatchError(e instanceof Error ? e.message : 'Could not refresh the connection status.');
          // One failed read does not end the watch (W2, 2026-10-04); three in a row pause it.
          if (++failures >= 3) pause();
        }
      } finally {
        inFlight = false;
        if (alive) setRefreshing(false);
        if (alive && !stopped) schedule();
      }
    };
    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(() => void read(), Math.min(5_000, Math.max(0, deadline - Date.now())));
    };
    const onFocus = () => { void read(); };
    const onVisible = () => { if (document.visibilityState === 'visible') void read(); };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisible);
    if (refresh) void read(); else schedule();
    return () => {
      alive = false;
      clearTimeout(timer);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [activeAttemptId, watching, refresh, acceptAttempt]);

  if (error) {
    return (
      <Alert color="red" title="Could not read what happened" withCloseButton onClose={onDismiss} {...ALERT_A11Y}>
        <Stack><Text size="sm">{error}</Text><Button onClick={() => setReadRetry(value => value + 1)}>Retry connection status</Button></Stack>
      </Alert>
    );
  }
  if (!attempt) {
    return (
      <Alert color="blue" title="Checking what happened…" {...ALERT_A11Y}><Loader size="xs" /></Alert>
    );
  }

  const expired = attempt.failureReason === 'expired' && attempt.operation?.status !== 'running' && attempt.state !== 'cancellation-requested' && attempt.state !== 'granted';
  const o = expired ? { tone: 'wait' as const, title: 'Authorization expired', body: 'The saved attempt cannot continue with its old authorization. Its recorded progress is preserved.' }
    // GRANT-1 W2: not a failure to reconcile — a connection for the same target is already saved.
    : attempt.failureReason === 'superseded' ? { tone: 'info' as const, title: SUPERSEDED_TITLE, body: '' }
    // ...whereas a takeover may still fail: this setup stays finishable, so it reads as waiting, not done.
    : attempt.failureReason === 'taken-over' ? { tone: 'wait' as const, title: TAKEN_OVER_TITLE, body: '' } : OUTCOME[attempt.state];
  const administratorWorking = !expired && attempt.state === 'granting' && !!attempt.handoffId;
  const showResume = !!resumeTarget && !administratorWorking && resumeOpen && (['granting', 'partial', 'recovery-required', 'awaiting-subscription-admin', 'awaiting-admin-consent'].includes(attempt.state)
    || expired || (attempt.state === 'failed' && attempt.failureReason === 'azure-directory-required'));
  const handoffUrl = new URL('/express-handoff',window.location.origin);
  handoffUrl.searchParams.set('org',attempt.orgId);handoffUrl.searchParams.set('attempt',attempt.attemptId);
  if(handoffToken)handoffUrl.hash=`handoff=${encodeURIComponent(handoffToken)}`;
  /**
   * NO `withCloseButton` on this alert — the §4.4 eyes-on audit found TWO controls for ONE action: the icon ✕ in
   * the corner and the labelled "Dismiss" button below, both calling `onDismiss`. A reader has to work out that
   * they are the same thing. Keeping the explicit, discoverable button and dropping the icon also removes the
   * unnamed-icon-control class outright rather than patching it with a label. The ERROR render above keeps its ✕
   * (labelled), because it has no in-body Dismiss to keep.
   */
  return (
    <Alert color={COLOR[o.tone]} title={o.title} {...ALERT_A11Y}>
      <Stack gap={6}>
        {/* The state is shown as well as described: a support conversation needs the exact word, a person needs the
            sentence, and they must not be able to disagree. */}
        <Group gap="xs">
          {/* StatusBadge, not a raw Badge: the codebase already owns the AA-safe status chip, and this surface was
              using Mantine's light variant directly. Yellow — the waiting tone — is one of the three hues that
              cannot reach 4.5:1 as small light-variant text at any in-scale shade, which is exactly what the audit
              caught. The shared component keeps the hue and switches variant; the drift was simply never visible
              here before, because nothing could render this screen. */}
          <StatusBadge size="sm" color={COLOR[o.tone]}>{attempt.state}</StatusBadge>
          {!guided && attempt.consentedTenantId && (
            <Text size="xs" c="dimmed">directory {attempt.consentedTenantId}</Text>
          )}
        </Group>

        {o.body && !administratorWorking && <Text size="sm">{o.body}</Text>}
        {administratorWorking && <Text size="sm">The Azure administrator is reviewing this connection in their browser. This page will show the result automatically.</Text>}
        {(attempt.state==='failed'||attempt.failureReason)&&!showResume&&<Text size="sm">{expressFailureMessage(attempt.failureReason)}</Text>}
        {attempt.state==='failed'&&attempt.failureReason==='azure-directory-required'&&!resumeTarget&&<Text size="sm">Start a new connection from Connect account to choose your Azure directory.</Text>}
        {showResume && resumeTarget && (
          <ExpressConnectFlow compact={guided} key={flowVersion} target={resumeTarget} initialAttemptId={resumeAttemptId} onDone={onDismiss} onAttemptChange={acceptAttempt}/>
        )}
        {!showResume && <ExpressGrantProgress attempt={attempt}/>}

        {watching && <Stack gap={4}>
          <Text size="sm">{watchPaused ? 'Automatic status checks are paused. Check again when the administrator has finished.' : 'This page checks for completion automatically for up to 10 minutes.'}</Text>
          {watchError && <Text size="sm" c="red" role="status">Status refresh failed: {watchError}</Text>}
          <Group><Button size="xs" variant="light" disabled={refreshing} onClick={() => setRefresh(value => value + 1)}>Check connection status</Button></Group>
        </Stack>}

        {/* The callback's own message, when the RETURN went wrong — kept separate from the state, because "you
            signed in with a personal account" and "the attempt is still awaiting consent" are different facts. */}
        {reason && attempt.attemptId === attemptId && <Text size="sm">{reason}</Text>}

        {attempt.state === 'granted' && attempt.evidence && (
          <Text size="xs" c="dimmed">
            Last confirmed against Azure {new Date(attempt.evidence.verifiedAt).toLocaleString()} · scope{' '}
            {attempt.evidence.scope}
          </Text>
        )}
        {attempt.state === 'granted' && <ExpressProviderResults providers={attempt.evidence?.providers}/>}

        {/* F06 — the only way forward when the signer cannot assign roles, so it renders ABOVE the dismiss. */}
        {handoffToken && attempt.attemptId === attemptId && attempt.state === 'awaiting-subscription-admin' && (
          <Card withBorder padding="sm">
            <Text size="sm" fw={600} mb={4}>Give this link to an Azure administrator</Text>
            <Text size="xs" c="dimmed" mb="xs">This private link works once and expires. It allows only this connection attempt and does not create an application account.</Text>
            <Group gap="xs" wrap="nowrap">
              <Code style={{ flex: 1, overflowWrap: 'anywhere' }}>{handoffUrl.toString()}</Code>
              <CopyButton value={handoffUrl.toString()}>
                {({ copied, copy: doCopy }) => (
                  <Button size="xs" variant="light" onClick={doCopy} aria-label="Copy administrator link">
                    {copied ? 'Copied' : 'Copy'}
                  </Button>
                )}
              </CopyButton>
            </Group>
          </Card>
        )}

        {onDismiss && (
          <Group>
            <Button size="xs" variant="light" onClick={onDismiss}>Dismiss</Button>
          </Group>
        )}
      </Stack>
    </Alert>
  );
}
