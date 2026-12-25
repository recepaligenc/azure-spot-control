import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Button, Group, Loader, Stack, Text } from '@mantine/core';
import type { ExpressConnectAttemptV1 } from '@idlezero/contracts';
import { api, type MtAccount } from '../api';
import { canRepairMicrosoftCost, microsoftAccessReady, type MicrosoftWizardStep } from '../ui-model/microsoftWizard';
import { useCostRetry } from '../lib/useCostRetry';
import { AzureInteractiveConnectPanel, type AzureAutomationSelection, type AzureConnectionWizardState, type AzureInteractiveListState } from './AzureInteractiveConnectPanel';
import { ConnectionWizardFrame } from './ConnectionWizardFrame';
import { ExpressConnectFlow, type ExpressConnectFlowProps } from './ExpressConnectFlow';
import { ExpressReturnBanner } from './ExpressReturnBanner';
import { ExpressProviderResults } from './ExpressGrantReview';
import { MicrosoftAccessSummary } from './MicrosoftConnectionManager';
import type { SaasRole } from './SaasSidebar';

export interface MicrosoftReturn {
  attemptId: string;
  reason: string | null;
  handoffToken: string | null;
}

export function MicrosoftConnectionWizard({ opened, role, accounts, accountsStatus, onConnectionsChange, selectionRequest, startRequest = 0, closeRequest = 0, isCurrent, returned, reauthorizeAccount, onClose, onSaved, onOpenAccount, onVerify, onRepair }: {
  opened: boolean;
  role: SaasRole;
  accounts: readonly MtAccount[];
  accountsStatus: 'loading' | 'ready' | 'error';
  onConnectionsChange: (state: AzureInteractiveListState) => void;
  selectionRequest?: { id: string; requestId: number } | null;
  startRequest?: number;
  /** BACK-NAV: incremented by the list when the browser's Back leaves this wizard's history entry. */
  closeRequest?: number;
  /**
   * BACK-NAV-13: asked synchronously before a late attempt update is accepted — is this wizard still the screen the person
   * is on? After Back (or a hidden wizard), a response that arrives late must not touch the wizard or write its
   * ?attempt= into the address of the entry the person went to. Absent, every update is accepted (standalone use).
   */
  isCurrent?: () => boolean;
  returned?: MicrosoftReturn | null;
  reauthorizeAccount?: MtAccount | null;
  onClose: (pending?: MicrosoftReturn | null) => void;
  onSaved: () => void;
  onOpenAccount: (id: string) => void;
  onVerify?: (id: string, manual?: boolean, afterChange?: boolean) => Promise<MtAccount | null>;
  onRepair?: (account: MtAccount) => void;
}) {
  const canManage = role === 'admin';
  const canUseMicrosoft = canManage || role === 'operator';
  const [session, setSession] = useState<AzureConnectionWizardState>({ step: 'connect', name: '', subscription: null, busy: false });
  const [target, setTarget] = useState<ExpressConnectFlowProps['target'] | null>(null);
  const [attempt, setAttempt] = useState<ExpressConnectAttemptV1 | null>(null);
  const [localChecked, setChecked] = useState<MtAccount | null>(null);
  // The accounts page owns persisted health. Never merge its GET with a second
  // POST-result copy: that copy can outlive a rotation, denial or external repair.
  const grantedId = attempt?.state === 'granted' ? attempt.accountId : '';
  const checked = onVerify ? accounts.find(row => row.id === grantedId) ?? null : localChecked;
  const costWaiting = useCostRetry(checked?.lastCostRetryAt);
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [result, setResult] = useState(false);
  const checkRevision = useRef(0);
  const manualInFlight = useRef<number | null>(null);
  const automatic = useRef<{ key: string; promise: Promise<MtAccount | null> } | null>(null);
  const restoredGrant = useRef<string | null>(null);
  const sawPendingAttempt = useRef(false);
  const accountSnapshot = useRef(accounts);
  accountSnapshot.current = accounts;
  const restoringReturn = !!returned;
  const savedCallback = useRef(onSaved);
  useEffect(() => () => { checkRevision.current += 1; }, []);
  useEffect(() => { savedCallback.current = onSaved; }, [onSaved]);
  const verifyAccount = useCallback((id: string, afterChange = false) => onVerify
    ? afterChange ? onVerify(id, false, true) : onVerify(id)
    : api.mt.accounts.recheck(id), [onVerify]);
  useEffect(() => {
    if (!canUseMicrosoft) onConnectionsChange({ status: 'ready', enabled: false, connections: [] });
  }, [canUseMicrosoft, onConnectionsChange]);
  useEffect(() => {
    setTarget(null); setAttempt(null); setChecked(null); setResult(false); setCheckError(null); setChecking(false);
    automatic.current = null; restoredGrant.current = null; sawPendingAttempt.current = false; manualInFlight.current = null; checkRevision.current += 1;
    // BACK-NAV-12: also when the attempt being returned to changes (Back/Forward onto another entry's ?attempt=), so the
    // wizard reads THAT attempt instead of keeping another one's result and checks on screen.
  }, [startRequest, selectionRequest?.requestId, reauthorizeAccount?.id, returned?.attemptId]);
  const isCurrentRef = useRef(isCurrent);
  useEffect(() => { isCurrentRef.current = isCurrent; }, [isCurrent]);
  const acceptAttempt = useCallback((next: ExpressConnectAttemptV1) => {
    if (isCurrentRef.current && !isCurrentRef.current()) return; // a late answer for a wizard the person has left
    if (next.state !== 'granted') sawPendingAttempt.current = true;
    setAttempt(previous => previous?.attemptId === next.attemptId && Date.parse(previous.updatedAt) > Date.parse(next.updatedAt) ? previous : next);
    // The opaque attempt ID is a routing hint; reload still reads server state. Never persist OAuth URLs/tokens.
    const url = new URL(window.location.href);
    if (url.searchParams.get('attempt') !== next.attemptId) {
      url.searchParams.set('attempt', next.attemptId); url.searchParams.delete('reason');
      window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
    }
  }, []);
  const enableAutomation = useCallback((selection: AzureAutomationSelection) => {
    if (!opened || !canManage) return;
    setResult(false); setChecked(null); setAttempt(null); setTarget({ interactiveConnection: selection.connection });
  }, [opened, canManage]);
  const grantedAttempt = attempt?.state === 'granted' ? attempt.attemptId : '';
  useEffect(() => {
    if (!opened || !canManage || !grantedId || !grantedAttempt) return;
    if (onVerify && accountsStatus !== 'ready') return;
    const key = `${grantedAttempt}:${grantedId}`;
    // A returned, already-saved grant displays its persisted result. Reopening
    // the URL must not create another Azure cost query just to repaint the view.
    const saved = accountSnapshot.current.find(row => row.id === grantedId);
    // Regrant clears success markers but can retain a role error. That coarse
    // status is not proof that this credential generation has been checked.
    const hasRuntimeResult = saved && (saved.healthStatus === 'token-error'
      || (saved.lastTokenOkAt != null && (saved.lastRoleOkAt != null || !!saved.lastRoleError)));
    if (onVerify && restoringReturn && !sawPendingAttempt.current && hasRuntimeResult && !automatic.current) {
      restoredGrant.current = key;
    }
    if (restoredGrant.current === key) return;
    let alive = true;
    const revision = ++checkRevision.current;
    if (automatic.current?.key !== key) {
      automatic.current = { key, promise: verifyAccount(grantedId, true) };
      savedCallback.current();
    }
    setChecking(true); setCheckError(null);
    void automatic.current.promise.then(row => {
      if (!alive || revision !== checkRevision.current) return;
      if (!row || row.id !== grantedId) throw new Error('The saved connection could not be checked. Retry the access check.');
      if (!onVerify) setChecked(row);
    }).catch(error => {
      if (alive && revision === checkRevision.current) setCheckError(error instanceof Error ? error.message : 'Azure access could not be checked.');
    }).finally(() => { if (alive && revision === checkRevision.current) setChecking(false); });
    return () => { alive = false; };
  }, [opened, canManage, grantedId, grantedAttempt, verifyAccount, onVerify, accountsStatus, restoringReturn]);
  useEffect(() => {
    if (onVerify && checked) setCheckError(null);
  }, [onVerify, checked]);
  const retryVerification = async () => {
    if (!canManage || !grantedId || checking || manualInFlight.current !== null) return;
    const revision = ++checkRevision.current;
    manualInFlight.current = revision;
    setChecking(true); setCheckError(null);
    try {
      const row = await verifyAccount(grantedId);
      if (revision !== checkRevision.current) return;
      if (!row || row.id !== grantedId) throw new Error('The access check did not finish. Your saved connection remains available.');
      if (!onVerify) setChecked(row);
    } catch (error) { if (revision === checkRevision.current) setCheckError(error instanceof Error ? error.message : 'Azure access could not be checked.'); }
    finally {
      if (manualInFlight.current === revision) manualInFlight.current = null;
      if (revision === checkRevision.current) setChecking(false);
    }
  };
  const close = () => {
    checkRevision.current += 1; setTarget(null); setAttempt(null); setResult(false); setChecking(false);
    const pending = attempt && attempt.state !== 'granted' ? {attemptId:attempt.attemptId,reason:null,handoffToken:returned?.attemptId===attempt.attemptId?returned.handoffToken:null} : !attempt ? returned : null;
    onClose(pending);
  };
  // BACK-NAV: Back closes through this same step, so it resets the wizard and hands up an unfinished outcome exactly
  // like the close button. The closure is the one from the render where the request changed, so `close` is current.
  const handledCloseRequest = useRef(closeRequest);
  useEffect(() => {
    if (closeRequest === handledCloseRequest.current) return;
    handledCloseRequest.current = closeRequest;
    close();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs once per request, not on every new `close`
  }, [closeRequest]);
  const activeTarget = reauthorizeAccount ? { accountId: reauthorizeAccount.id } : target;
  const permissions = !!activeTarget || !!returned;
  const sessionDone = !permissions && session.step === 'done';
  const active: MicrosoftWizardStep = permissions ? grantedId ? result ? 4 : 3 : 2 : sessionDone ? 4 : session.step === 'resources' || session.step === 'review' ? 1 : 0;
  const title = active === 0 ? 'Connect your Microsoft account' : active === 1 ? 'Choose your Azure resources' : active === 2 ? 'Review the access you are creating'
    : active === 3 ? 'Check Azure access' : sessionDone ? 'Your Microsoft session connection' : checked && microsoftAccessReady(checked) && !checkError ? 'Your Azure connection is ready' : 'Connection saved — access needs attention';
  const selectedSubscription = session.selected?.subscriptions.find(item => item.id === session.subscription);
  const summary = <Stack gap="sm"><Text fw={600}>{reauthorizeAccount?.name || session.name || attempt?.pendingAccount?.name || 'New Azure connection'}</Text>
    <Text size="sm" style={{ overflowWrap: 'anywhere' }}>{checked ? `${checked.subscriptionId ?? 'Subscription unavailable'} · ${checked.scopeRg ?? 'Whole subscription'}` : attempt?.scope || attempt?.suggestedScope || (reauthorizeAccount ? `${reauthorizeAccount.subscriptionId} · ${reauthorizeAccount.scopeRg ?? 'Whole subscription'}` : selectedSubscription ? `${selectedSubscription.name} · ${session.resourceGroup ?? 'All visible resource groups'}` : 'Choose resources in the next step.')}</Text>
    <Text size="xs" c="dimmed">{permissions ? 'Ongoing automation access is verified separately from your Microsoft session.' : 'Your Microsoft session and an automation account are separate connections.'}</Text></Stack>;
  if (!canUseMicrosoft) return opened ? <Alert color="blue">Connecting a Microsoft account needs the Admin or Operator role. Automation permissions need Admin.</Alert> : null;
  return <div hidden={!opened}>
    <ConnectionWizardFrame visible={opened} active={active} title={title} summary={summary} onClose={close} skipped={sessionDone ? [2, 3] : []} attention={result && (!checked || !!checkError || !microsoftAccessReady(checked)) ? [3] : []}>
      <AzureInteractiveConnectPanel wizard visible={opened && !permissions} accounts={accounts} accountsStatus={accountsStatus} selectionRequest={selectionRequest} startRequest={startRequest} onConnectionsChange={onConnectionsChange} onWizardStateChange={setSession} onEnableAutomation={canManage ? enableAutomation : undefined}/>
      {opened && permissions && !canManage && <Alert color="blue">Ongoing automation setup needs the Admin role. Your Microsoft session connection can still be used separately.</Alert>}
      {opened && permissions && canManage && !grantedId && (returned
        ? <ExpressReturnBanner guided attemptId={returned.attemptId} reason={returned.reason} handoffToken={returned.handoffToken} onAttemptChange={acceptAttempt}/>
        : activeTarget && <ExpressConnectFlow compact key={JSON.stringify(activeTarget)} target={activeTarget} onAttemptChange={acceptAttempt} onBack={reauthorizeAccount ? close : () => { setTarget(null); setAttempt(null); const url = new URL(window.location.href); url.searchParams.delete('attempt'); url.searchParams.delete('reason'); window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`); }} />)}
      {opened && grantedId && <Stack gap="lg">
        <Text size="sm">The reviewed permissions were saved. These checks use the saved application identity to confirm current access.</Text>
        {/* GRANT-1 W3: what happened to each resource provider, kept apart from the role result above. */}
        <ExpressProviderResults providers={attempt?.evidence?.providers}/>
        {checking && <Group><Loader size="sm"/><Text role="status">Checking application sign-in, machine access and cost access…</Text></Group>}
        {checkError && <Alert color="orange" title="Connection saved; check incomplete">{checkError}</Alert>}
        {checked && <MicrosoftAccessSummary account={checked}/>}
        {!checking && (!checked || checkError || !microsoftAccessReady(checked)) && <Text size="sm">{costWaiting
          ? 'Cost queries are paused until the time shown above. You can check application sign-in and machine access now; cost access stays unverified until a later successful cost check.'
          : checked?.lastCostErrorCategory === 'forbidden'
            ? canRepairMicrosoftCost(checked) && onRepair ? 'Azure refused cost access. Choose Repair cost access to review permissions for this saved connection. Waiting alone does not repair a missing permission.' : 'Azure refused cost access. Ask an Azure administrator to review the required cost permission. Waiting alone does not repair a missing permission.'
            : 'Azure permissions can take time to become available. Review the check results or try again; the account has not been removed.'}</Text>}
        <Group>
          {result ? <Button disabled={checking} onClick={()=>{close();onOpenAccount(grantedId);}}>Open connection</Button>
            : <Button disabled={checking} onClick={()=>setResult(true)}>{checked&&microsoftAccessReady(checked)&&!checkError?'Continue':'Continue to connection summary'}</Button>}
          {canManage && onRepair && checked && canRepairMicrosoftCost(checked) && <Button disabled={checking} onClick={()=>onRepair(checked)}>Repair cost access</Button>}
          {(!checking || checkError) && <Button variant="light" loading={checking} onClick={()=>void retryVerification()}>{costWaiting ? 'Check sign-in and machines' : 'Check again'}</Button>}
        </Group>
      </Stack>}
    </ConnectionWizardFrame>
  </div>;
}
