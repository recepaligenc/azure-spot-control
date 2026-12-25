import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Button, Card, Code, CopyButton, Group, Loader, Select, Stack, Text } from '@mantine/core';
import { api } from '../api';
import { expressUnavailableHint } from '../ui-model/expressAvailability';
import { matchesMicrosoftAccount, microsoftAccountScope, type MicrosoftAccountScope } from '../ui-model/microsoftWizard';
import type { DiscoveryResultV1, ExpressConnectAttemptV1, ExpressFailureReason } from '@idlezero/contracts';
import { AzureDirectoryFields, azureDirectoryError } from './AzureDirectoryFields';
import { ExpressGrantPreviewBody, ExpressProviderAdvisory, ExpressProviderJournal, ExpressProviderResults, NO_RESOURCE_GROUP, OUT_OF_DATE_PREVIEW, PICK_OWN_GROUP, grantPermissionNotice, isCurrentPreview } from './ExpressGrantReview';

export interface ExpressConnectFlowProps {
  target: (({ accountId: string } | { name: string }) & { tenantId?: string }) | { interactiveConnection: string };
  initialAttemptId?: string;
  compact?: boolean;
  reusedDirectory?: string | null;
  onDone?: () => void;
  onBack?: () => void;
  onAttemptChange?: (attempt: ExpressConnectAttemptV1) => void;
}

async function startReady(target: ExpressConnectFlowProps['target']) {
  const available = await api.mt.express.availability();
  if (!available.ready) throw new Error(expressUnavailableHint(available, 'wizard')
    ?? 'Automatic Azure connection is not configured on this server. Ask the application administrator to complete the setup, then retry.');
  return api.mt.express.start(target);
}

async function prepareAttempt(attempt: ExpressConnectAttemptV1, locked?: MicrosoftAccountScope): Promise<{ attempt: ExpressConnectAttemptV1; discovery?: DiscoveryResultV1; locked?: MicrosoftAccountScope }> {
  const suggestion = locked?.scope ?? attempt.suggestedScope;
  if (attempt.failureReason === 'expired' || attempt.state !== 'granting' || attempt.handoffId || attempt.preview || attempt.operation || !suggestion) return { attempt, locked };
  const match = /^\/subscriptions\/([^/]+)(?:\/resourceGroups\/([^/]+))?$/i.exec(suggestion);
  if (!match) return { attempt, locked };
  // Recheck the saved choice with the newly authorized identity. A suggestion never grants access.
  const discovery = await api.mt.express.discover(attempt.attemptId, match[1]);
  const group = match[2] && discovery.visibleResourceGroups.find(rg => rg.toLowerCase() === match[2].toLowerCase());
  if (discovery.subscriptionId.toLowerCase() !== match[1].toLowerCase()
    || (match[2] && !group)) return { attempt, discovery, locked };
  const scope = `/subscriptions/${discovery.subscriptionId}${group ? `/resourceGroups/${group}` : ''}`;
  return { attempt: await api.mt.express.chooseScope(attempt.attemptId, scope), discovery, locked };
}

async function loadAttempt(target: ExpressConnectFlowProps['target'], initialAttemptId?: string) {
  let locked: MicrosoftAccountScope | undefined;
  if ('accountId' in target) {
    const account = (await api.mt.accounts()).find(item => item.id === target.accountId);
    const scope = account && microsoftAccountScope(account);
    if (!scope) throw new Error('The original Azure account could not be loaded. Return to accounts and check this connection before trying again.');
    locked = scope;
  }
  return prepareAttempt(initialAttemptId ? await api.mt.express.get(initialAttemptId) : await startReady(target), locked);
}
/**
 * `finishSetupOffered`: the same screen offers "Finish setup" (VIS-01, 2026-10-04). The expired and generic
 * messages were written before that path existed and told the person to start a new attempt right above the button
 * that continues this one; with the button on screen they state only what happened and leave the next step to it.
 */
/**
 * GRANT-1 (build review round 4): the two endings of a lease race, told apart. `superseded` = a connection for the
 * target was READ as saved, so nothing is left to do; `taken-over` = another setup only took over and may still fail,
 * so this one stays finishable. One title source for every screen that shows them.
 */
export const SUPERSEDED_TITLE = 'Already connected';
export const TAKEN_OVER_TITLE = 'Another setup took over';
export function expressFailureTitle(reason: string | null): { title: string; color: 'blue' | 'yellow' | 'red' } {
  if (reason === 'superseded') return { title: SUPERSEDED_TITLE, color: 'blue' };
  if (reason === 'taken-over') return { title: TAKEN_OVER_TITLE, color: 'yellow' };
  return { title: 'Connection not completed', color: 'red' };
}

/**
 * 5W1-B3 (codex round 5): a message names an action its READER has. The administrator on the private link page has no
 * "Finish setup", no restart and no directory choice — those belong to the person who started the connection — so every
 * reason has a guest wording that sends them to that person (or says nothing more is needed).
 */
const ASK_SENDER = 'Ask the person who sent you this link to finish the setup in the app.';
// Typed against the contract union (R7W-N1): a new ExpressFailureReason does not compile until it has a guest wording.
// `admin-rights-missing` is an older stored reason kept for records written before it was renamed.
const GUEST_FAILURE: Record<ExpressFailureReason | 'admin-rights-missing', string> = {
  'azure-directory-required': `Microsoft sign-in completed, but the Azure directory could not be determined automatically. ${ASK_SENDER}`,
  'consent-declined': 'Microsoft approval was declined. Ask the person who sent you this link to start the connection again when an administrator is ready.',
  'provider-unavailable': `Azure could not be reached. ${ASK_SENDER}`,
  'no-role-assignment-right': 'Your Microsoft account cannot assign roles on this subscription. Ask the person who sent you this link to send a new one to an administrator who can.',
  'admin-rights-missing': 'Your Microsoft account cannot assign roles on this subscription. Ask the person who sent you this link to send a new one to an administrator who can.',
  'role-definition-rejected': `Azure rejected the requested role definition. Review the recorded role changes in Azure, then ask the person who sent you this link to finish the setup in the app.`,
  'assignment-refused': `The requested Azure role assignment could not be completed or verified. Check the role assignments in Azure, then ask the person who sent you this link to finish the setup in the app.`,
  'grant-identity-mismatch': 'The saved connection or an Azure role assignment no longer matches the reviewed identity and scope. Ask the person who sent you this link to review it in the app; if the Azure assignment differs, they can ask application support to reconcile it.',
  expired: 'This link’s time ran out. Ask the person who sent you this link for a new one.',
  'timed-out': `This setup ran out of time before its next Azure change; nothing further was started. ${ASK_SENDER}`,
  'names-not-ready': `IdleZero could not check that every part of it is up to date, so this setup stopped before its next step. ${ASK_SENDER}`,
  superseded: 'A connection for the same Azure subscription and resource group is already saved. Nothing else is needed for this attempt; you may close this page.',
  'taken-over': 'Another setup for the same Azure subscription and resource group took over after this one ran out of time. If it finished, the connection is saved and nothing else is needed; otherwise, ask the person who sent you this link to finish the setup in the app.',
  'name-taken': 'An account with this connection’s name was created meanwhile. Ask the person who sent you this link to set up the connection again under another name.',
};

export function expressFailureMessage(reason: string | null, finishSetupOffered = false, audience: 'owner' | 'guest' = 'owner'): string {
  if (audience === 'guest') {
    // A value outside the union (a newer server, a corrupt record) still gets a wording the guest can act on.
    const known = reason != null && Object.prototype.hasOwnProperty.call(GUEST_FAILURE, reason) ? GUEST_FAILURE[reason as keyof typeof GUEST_FAILURE] : null;
    return known ?? `The connection did not finish. ${ASK_SENDER}`;
  }
  switch(reason) {
    case 'azure-directory-required': return 'Microsoft sign-in completed, but your Azure directory could not be determined automatically. Choose the directory that contains your subscription to continue.';
    case 'consent-declined': return 'Microsoft approval was declined. Start again when the administrator is ready.';
    case 'provider-unavailable': return 'Azure could not be reached. Retry later.';
    case 'no-role-assignment-right': case 'admin-rights-missing': return 'An Azure administrator with role-assignment permission must finish this connection.';
    case 'role-definition-rejected': return 'Azure rejected the requested role definition. Ask your Azure administrator to review the recorded role changes.';
    case 'assignment-refused': return 'The requested Azure role assignment could not be completed or verified. Ask your Azure administrator to review this attempt.';
    case 'grant-identity-mismatch': return 'The saved connection or an Azure role assignment no longer matches the reviewed identity and scope. Review this attempt’s recorded progress. Return to the saved connection and start a new permission review if its details changed; if the Azure assignment differs, ask application support to reconcile it.';
    case 'expired': return finishSetupOffered ? 'The Microsoft sign-in for this setup expired.' : 'This connection attempt expired. Start a new attempt.';
    // GRANT-1 W2: the setup's target lease ran out before its next Azure change; nothing further was started.
    case 'timed-out': return finishSetupOffered
      ? 'This setup ran out of time before its next Azure change; nothing further was started. Use Finish setup to complete it.'
      : 'This setup ran out of time before its next Azure change; nothing further was started. Start the permission review again.';
    // OSS-P2-005: a setup that uses the IdleZero names is refused while an older version could still reach the database.
    case 'names-not-ready': return finishSetupOffered
      ? 'IdleZero could not check that every part of it is up to date, so this setup stopped before its next step. Restart IdleZero with its current version, then use Finish setup.'
      : 'IdleZero could not check that every part of it is up to date, so this setup stopped before its next step. Restart IdleZero with its current version, then start again.';
    case 'superseded': return 'A connection for the same Azure subscription and resource group is already saved. Nothing else is needed for this attempt.';
    case 'taken-over': return finishSetupOffered
      ? 'Another setup for the same Azure subscription and resource group took over after this one ran out of time. If it finished, the connection is saved and nothing else is needed; otherwise use Finish setup.'
      : 'Another setup for the same Azure subscription and resource group took over after this one ran out of time. If it finished, the connection is saved; otherwise start the permission review again.';
    // API-F-002: the name check at setup start passed, but another account took the name before this one was saved.
    case 'name-taken': return 'An account with this name was created meanwhile — pick another name and start again.';
    default: return finishSetupOffered ? 'This setup stopped before it finished.' : 'The connection did not finish. Start a new attempt or ask the Azure administrator for help.';
  }
}

/** The persisted attempt is the state; preview confirmation is required before any ARM mutation. */
export function ExpressConnectFlow({target,initialAttemptId,onDone,onBack,onAttemptChange,compact=false}: ExpressConnectFlowProps) {
  const [attempt,setAttempt] = useState<ExpressConnectAttemptV1|null>(null);
  const [previousAttempt,setPreviousAttempt] = useState<ExpressConnectAttemptV1|null>(null);
  const [showResources,setShowResources] = useState(false);
  const [discovery,setDiscovery] = useState<import('@idlezero/contracts').DiscoveryResultV1|null>(null);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState<string|null>(null);
  const [handoff,setHandoff] = useState<string|null>(null);
  const [retryDirectory,setRetryDirectory] = useState('');
  const [watchPaused,setWatchPaused] = useState(false);
  const [watchRefresh,setWatchRefresh] = useState(0);
  const [locked,setLocked] = useState<MicrosoftAccountScope|undefined>();
  const initialization = useRef<{key:string;promise:ReturnType<typeof loadAttempt>}|null>(null);
  const requestSequence = useRef(0);
  const targetKey = JSON.stringify(target);
  const run = useCallback(async <T,>(task:()=>Promise<T>,save:(v:T)=>void) => {
    const sequence = ++requestSequence.current;
    setBusy(true);setError(null);
    try { const result = await task(); if(sequence === requestSequence.current) save(result); }
    catch(e){if(sequence === requestSequence.current)setError(e instanceof Error?e.message:'The connection request failed');}
    finally{if(sequence === requestSequence.current)setBusy(false);}
  },[]);
  useEffect(()=>{
    let alive = true;
    const key=JSON.stringify([initialAttemptId,targetKey]);
    if(initialization.current?.key!==key) {
      initialization.current={key,promise:loadAttempt(JSON.parse(targetKey),initialAttemptId)};
      setAttempt(null);setPreviousAttempt(null);setDiscovery(null);setHandoff(null);setLocked(undefined);
    }
    const pending=initialization.current.promise;
    void run(()=>pending,v=>{if(alive){setAttempt(v.attempt);setDiscovery(v.discovery??null);setLocked(v.locked);}});
    return()=>{alive=false;requestSequence.current+=1;};
  },[initialAttemptId,targetKey,run]);
  useEffect(()=>{if(attempt)onAttemptChange?.(attempt);},[attempt,onAttemptChange]);
  const watchedId = attempt?.attemptId;
  const watch = !initialAttemptId && !!attempt && (attempt.state === 'awaiting-subscription-admin'
    || (attempt.state === 'granting' && (!!attempt.handoffId || attempt.operation?.status === 'running'))
    || attempt.state === 'cancellation-requested');
  useEffect(() => {
    if (!watch || !watchedId) return;
    let alive = true;
    let pending = false;
    let stopped = false;
    let failures = 0;
    let timer: ReturnType<typeof setTimeout>;
    const deadline = Date.now() + 10 * 60_000;
    setWatchPaused(false);
    const schedule = () => { timer = setTimeout(() => void read(), Math.min(5_000, Math.max(0, deadline - Date.now()))); };
    const read = async () => {
      if (!alive || pending || stopped) return;
      clearTimeout(timer);
      if (Date.now() >= deadline) { stopped = true; setWatchPaused(true); return; }
      if (document.visibilityState === 'hidden') { schedule(); return; }
      const sequence = requestSequence.current;
      pending = true;
      try {
        const next = await api.mt.express.get(watchedId);
        failures = 0;
        if (alive && sequence === requestSequence.current && next.attemptId === watchedId) {
          setAttempt(previous => previous?.attemptId === next.attemptId && Date.parse(previous.updatedAt) > Date.parse(next.updatedAt) ? previous : next);
        }
      } catch {
        // One failed read is not a reason to stop watching a grant or an administrator (W2, 2026-10-04):
        // automatic checks pause only after three failures in a row.
        if (alive && sequence === requestSequence.current && ++failures >= 3) { stopped = true; setWatchPaused(true); }
      } finally { pending = false; if (alive && !stopped) schedule(); }
    };
    const focus = () => { void read(); };
    window.addEventListener('focus', focus);
    if (watchRefresh) void read(); else schedule();
    return () => { alive = false; clearTimeout(timer); window.removeEventListener('focus', focus); };
  }, [watch, watchedId, watchRefresh, initialAttemptId]);
  if (!attempt) return error?<Stack><Alert color="red" title="Could not start Azure connection">{error}</Alert><Button loading={busy} onClick={()=>void run(()=>loadAttempt(target,initialAttemptId),v=>{setAttempt(v.attempt);setDiscovery(v.discovery??null);setLocked(v.locked);})}>Retry connection request</Button>{onBack&&<Button variant="subtle" onClick={onBack}>Back</Button>}</Stack>:<Loader size="sm"/>;
  const title = { 'not-started':'Not started','awaiting-admin-consent':'Authorize Azure access',
    'awaiting-subscription-admin':'Another administrator can finish this connection',granting:'Choose and review Azure access',
    partial:'Permission setup is incomplete','recovery-required':'Azure changes need reconciliation',
    'cancellation-requested':'Cancellation requested',granted:'Azure connected',failed:'Connection could not finish',abandoned:'Connection stopped'}[attempt.state];
  const expired = attempt.failureReason === 'expired' && attempt.operation?.status !== 'running' && attempt.state !== 'cancellation-requested' && attempt.state !== 'granted';
  /** The screen offers "Finish setup" — every other sentence on it defers to that button (VIS-01). */
  const finishSetupOffered = !!attempt.resumable && !attempt.retryable;
  const superseded = attempt.failureReason === 'superseded';
  const permissionNotice = grantPermissionNotice(discovery, 'owner');
  const administratorWorking = !!attempt.handoffId && !expired;
  const mayDiscover = !expired && !administratorWorking && ['granting','partial','recovery-required'].includes(attempt.state) && attempt.operation?.status !== 'running';
  const terminal = ['granted','failed','abandoned'].includes(attempt.state);
  const directoryRequired = attempt.state === 'failed' && attempt.failureReason === 'azure-directory-required';
  const subscriptionName = (value:string) => { const parsed = /^\/subscriptions\/([^/]+)/i.exec(value); if(!parsed)return value; return discovery?.subscriptions?.find(item=>item.subscriptionId.toLowerCase()===parsed[1].toLowerCase())?.displayName??parsed[1]; };
  const scopeMismatch = !!locked && !!attempt.preview && !matchesMicrosoftAccount(attempt, locked);
  const saveDiscovery = (next: DiscoveryResultV1) => {
    setDiscovery(next);
    // The discovery endpoint invalidates the old preview. Never display its confirmation for a new selection.
    setAttempt(previous => previous ? { ...previous, scope: null, preview: undefined } : previous);
  };
  // A directory named by the caller survives a restart unless one is given (W2 / S5). `null` is the explicit
  // "use another account" choice, which deliberately drops it; a missing argument never erases it by accident.
  const restart = (tenantId?: string | null) => run(() => loadAttempt('interactiveConnection' in target || 'accountId' in target ? target
    : { ...target, ...(tenantId === null ? { tenantId: undefined } : tenantId ? { tenantId } : {}) }), next => {
    if (expired) setPreviousAttempt(attempt);
    setDiscovery(next.discovery??null); setHandoff(null); setAttempt(next.attempt);setLocked(next.locked);
  });
  return <Stack>
    {(!compact||(!initialAttemptId&&['partial','recovery-required','cancellation-requested','abandoned'].includes(attempt.state)))&&<Text fw={600}>{title}</Text>}
    <Text size="sm">Review the resources and permissions for ongoing automation. Microsoft may ask for sign-in, verification or your organization’s approval.</Text>
    {error&&<Alert color="red" title="Connection request failed">{error}</Alert>}
    {(attempt.state==='failed'||attempt.failureReason)&&<Alert color={expired?'yellow':expressFailureTitle(attempt.failureReason).color} title={expired?'Authorization expired':expressFailureTitle(attempt.failureReason).title}>{expressFailureMessage(attempt.failureReason, finishSetupOffered)}</Alert>}
    {finishSetupOffered&&<Stack gap="xs">
      <Text size="sm">Your recorded progress is kept. Finishing needs a new Microsoft sign-in and your organization’s approval page. Permissions Azure already holds are checked, not written again.</Text>
      <Button loading={busy} onClick={()=>void run(()=>api.mt.express.resumeSetup(attempt.attemptId),next=>{setPreviousAttempt(attempt);setDiscovery(null);setHandoff(null);setAttempt(next);})}>Finish setup</Button>
    </Stack>}
    {expired&&!attempt.resumable&&<Stack gap="xs">
      <Text size="sm">The previous attempt and any recorded Azure changes are kept. A new authorization requires a fresh permission review.</Text>
      {'interactiveConnection' in target
        ? <Text size="sm">Go back and reconnect the selected Microsoft account to start a new permission attempt.</Text>
        : <Button loading={busy} onClick={()=>void restart(attempt.consentedTenantId??undefined)}>Restart authorization for this connection</Button>}
    </Stack>}
    {previousAttempt&&<details><summary>Previous attempt and recorded progress</summary><Text size="xs">Support reference: {previousAttempt.attemptId}</Text><ExpressGrantProgress attempt={previousAttempt}/></details>}
    {directoryRequired&&'interactiveConnection' in target&&<Text size="sm">Go back and reconnect the selected Microsoft account before enabling automation again.</Text>}
    {directoryRequired&&!('interactiveConnection' in target)&&<>
      <AzureDirectoryFields directory={retryDirectory} onDirectoryChange={setRetryDirectory} required disabled={busy}/>
      <Group>
        <Button loading={busy} disabled={!retryDirectory.trim()||!!azureDirectoryError(retryDirectory)} onClick={()=>void restart(retryDirectory.trim().toLowerCase())}>Continue with this Azure directory</Button>
        <Button variant="subtle" disabled={busy} onClick={()=>void restart(null)}>Try another Microsoft account</Button>
      </Group>
    </>}
    {!compact&&attempt.consentedTenantId&&<Text size="sm">Azure directory: <Code>{attempt.consentedTenantId}</Code></Text>}
    {!expired&&(attempt.authorizationUrl??attempt.consentUrl)&&<Button component="a" href={attempt.authorizationUrl??attempt.consentUrl}>Continue to Microsoft</Button>}
    {!expired&&attempt.state==='awaiting-admin-consent'&&!attempt.authorizationUrl&&!attempt.consentUrl&&<>
      <Text size="sm">The Microsoft page for this connection was closed or lost. Continue the same connection; start a new one only if you signed in to this application again since.</Text>
      <Group>
        <Button loading={busy} onClick={()=>void run(()=>api.mt.express.reauthorize(attempt.attemptId),next=>{const url=next.authorizationUrl??next.consentUrl;if(url)window.location.assign(url);else setAttempt(next);})}>Continue to Microsoft</Button>
        <Button variant="subtle" disabled={busy} onClick={()=>void restart(attempt.consentedTenantId??undefined)}>Start a new authorization</Button>
      </Group>
    </>}
    {administratorWorking&&!terminal&&<Text size="sm">The Azure administrator is finishing this connection. Your page is read-only while they work.</Text>}
    {locked&&<Text size="sm">Existing connection scope: <Code>{locked.scope}</Code>. Reconfirming keeps this directory and resource scope. Connect a new account to use different resources.</Text>}
    {scopeMismatch&&<Alert color="red" title="The resource scope changed">This preview does not match the original account. Return to accounts and restart this connection. No new grant will be submitted from this page.</Alert>}
    {!expired&&compact&&attempt.preview&&!locked&&!administratorWorking&&!attempt.operation&&<Button variant="subtle" aria-expanded={showResources} onClick={()=>setShowResources(value=>!value)}>Change resource scope</Button>}
    {(!compact||!attempt.preview||showResources)&&<>
    {mayDiscover&&!attempt.operation&&<Button loading={busy} variant={attempt.preview?'subtle':'filled'} onClick={()=>{
      setAttempt(previous=>previous?{...previous,scope:null,preview:undefined}:previous);
      void run(async()=>{
      const next=await (locked ? api.mt.express.discover(attempt.attemptId,locked.subscriptionId) : api.mt.express.discover(attempt.attemptId));
      if(locked){
        const rg=/\/resourceGroups\/([^/]+)$/i.exec(locked.scope)?.[1];
        if(next.subscriptionId.toLowerCase()!==locked.subscriptionId.toLowerCase()||(rg&&!next.visibleResourceGroups.some(item=>item.toLowerCase()===rg.toLowerCase())))throw new Error('The original resource scope is no longer available to this Microsoft account.');
        return {discovery:next,attempt:await api.mt.express.chooseScope(attempt.attemptId,locked.scope)};
      }
      return {discovery:next,attempt:null};
    },next=>{setDiscovery(next.discovery);if(next.attempt)setAttempt(next.attempt);else saveDiscovery(next.discovery);});}}>Read available subscriptions</Button>}
    {discovery&&<>
      <Select label="Azure subscription" value={discovery.subscriptionId||null} data={(discovery.subscriptions??[{subscriptionId:discovery.subscriptionId,displayName:discovery.subscriptionId}]).filter(s=>s.subscriptionId).map(s=>({value:s.subscriptionId,label:s.displayName}))}
        disabled={busy||expired||!!attempt.operation||!!locked||administratorWorking} onChange={v=>{if(v&&!expired&&!attempt.operation&&!locked&&!administratorWorking)void run(()=>api.mt.express.discover(attempt.attemptId,v),saveDiscovery);}}/>
      {/* Owner answer SCOPE=RG (GRANT-1): machine access is granted inside ONE resource group; the server refuses a
          whole-subscription grant, so it is not offered. */}
      {discovery.subscriptionId&&!discovery.visibleResourceGroups.length&&<Alert color="blue" title="No resource group to choose">{NO_RESOURCE_GROUP}</Alert>}
      {discovery.subscriptionId&&discovery.visibleResourceGroups.length>0&&<Select label="Machine access scope" description={PICK_OWN_GROUP} placeholder="Choose a resource group" disabled={busy||expired||!!attempt.operation||!!locked||administratorWorking} value={attempt.scope??null}
        data={discovery.visibleResourceGroups.map(rg=>({value:`/subscriptions/${discovery.subscriptionId}/resourceGroups/${rg}`,label:rg}))}
        onChange={v=>{if(v&&!expired&&!attempt.operation&&!locked&&!administratorWorking)void run(()=>api.mt.express.chooseScope(attempt.attemptId,v),setAttempt);}}/>}
    </>}
    </>}
    {/* Discovery-time advice (5W1-N4): it speaks about a grant still to come, so it ends when the grant is saved — the
        recorded provider results below speak for the outcome. */}
    {!administratorWorking&&attempt.state!=='granted'&&permissionNotice&&<Text size="sm">{permissionNotice.text}</Text>}
    {/* W3 advisory: whether each provider can be registered. It never disables the confirm button below. */}
    {!administratorWorking&&attempt.state!=='granted'&&discovery?.subscriptionId&&<ExpressProviderAdvisory discovery={discovery}/>}
    {attempt.preview&&<Card withBorder padding="sm"><Stack gap="xs">
      <ExpressGrantPreviewBody preview={attempt.preview} subscriptionLabel={subscriptionName(attempt.preview.costScope)}/>
    {/* A pre-GRANT-1 review (v2) can no longer be granted — the server recomputes the digest from the current manifest. */}
    {/* A superseded setup has nothing left to confirm: a connection for the target is already saved. */}
    {!expired&&!superseded&&['granting','partial','recovery-required','cancellation-requested'].includes(attempt.state)&&!administratorWorking&&(!isCurrentPreview(attempt.preview)?<Text size="sm" fw={500}>{OUT_OF_DATE_PREVIEW}</Text>:<Button loading={busy} disabled={scopeMismatch||!!permissionNotice?.blocked||attempt.state==='cancellation-requested'||attempt.operation?.status==='running'||(!attempt.retryable&&!!attempt.operation)}
        onClick={()=>{if(!scopeMismatch&&!administratorWorking)void run(async()=>{
          try { return await api.mt.express.grant(attempt.attemptId,attempt.preview!.digest); }
          catch (grantError) {
            // A page may remain open beyond authorization expiry. Refresh only this attempt;
            // the owner must explicitly start a new authorization and confirm its preview.
            try {
              const current = await api.mt.express.get(attempt.attemptId);
              if (current.failureReason === 'expired') return current;
              // A refused or interrupted grant may already have recorded progress: show it (W2, 2026-10-04).
              setAttempt(previous => previous?.attemptId === current.attemptId ? current : previous);
            } catch { /* Keep the original grant failure if the status read is unavailable. */ }
            throw grantError;
          }
        },setAttempt);}}>{attempt.retryable?'Reconcile and retry the same grant':'Confirm and grant Azure access'}</Button>)}
    </Stack></Card>}
    <ExpressGrantProgress attempt={attempt}/>
    {!expired&&(mayDiscover||attempt.state==='awaiting-subscription-admin')&&!attempt.operation&&<Button variant={permissionNotice?.blocked?'filled':'light'} loading={busy} onClick={()=>void run(()=>api.mt.express.handoff(attempt.attemptId),result=>{
      setAttempt(result.attempt);const u=new URL('/express-handoff',window.location.origin);u.searchParams.set('org',attempt.orgId);u.searchParams.set('attempt',attempt.attemptId);u.hash=`handoff=${encodeURIComponent(result.handoffToken)}`;setHandoff(u.toString());
    })}>Create a link for another Azure administrator</Button>}
    {watch&&<Stack gap={4}><Text size="sm">{watchPaused?'Automatic status checks are paused. Check again when the administrator has finished.':'This page checks for completion automatically for up to 10 minutes.'}</Text><Button variant="light" disabled={busy} onClick={()=>setWatchRefresh(value=>value+1)}>Check connection status</Button></Stack>}
    {handoff&&attempt.state==='awaiting-subscription-admin'&&<Card withBorder><Text size="sm">This one-time link grants access only to this connection attempt. Send it privately to the Azure administrator.</Text><CopyButton value={handoff}>{({copy,copied})=><Button variant="light" onClick={copy}>{copied?'Copied':'Copy administrator link'}</Button>}</CopyButton></Card>}
    {attempt.state==='granted'&&<><Text size="sm">The reviewed Azure role grants were saved. Runtime access is checked separately in the account list; Azure can revoke or change the roles at any time.</Text>{attempt.evidence&&<Text size="xs">Last confirmed against Azure {new Date(attempt.evidence.verifiedAt).toLocaleString()} · scope {attempt.evidence.scope}</Text>}<ExpressProviderResults providers={attempt.evidence?.providers}/><Button onClick={onDone}>Done</Button></>}
    {!expired&&!terminal&&<Button variant="subtle" loading={busy} onClick={()=>void run(()=>api.mt.express.abandon(attempt.attemptId,'user-abandoned'),setAttempt)}>Stop this connection attempt</Button>}
    {onBack&&<Button variant="subtle" disabled={busy||(!expired&&(!!attempt.operation||administratorWorking))} onClick={onBack}>Back</Button>}
  </Stack>;
}

/** Read-only journal survives outcomes that no longer expose grant controls. */
export function ExpressGrantProgress({attempt}: {attempt: ExpressConnectAttemptV1}) {
  if (!attempt.operation || attempt.state === 'granted') return null;
  const stage = {planned:'Planned — write not confirmed','definition-written':'Role definition written','assignment-written':'Role assignment written',verified:'Role assignment verified'};
  const ownership = {unknown:'Ownership not confirmed',preexisting:'Existing assignment',created:'Assignment created by this attempt'};
  const inFlight = attempt.operation.status === 'running' || attempt.state === 'cancellation-requested';
  const stopped = attempt.state === 'abandoned' || attempt.state === 'failed';
  return <Alert color="yellow" title="Recorded permission progress">
    <Stack gap="sm">
      <Text size="sm">{attempt.operation.journal.length} checkpoints retained. Cancellation cannot undo a completed Azure write. Existing roles are reconciled before a retry; shared roles are not deleted.</Text>
      <Text size="sm">{inFlight ? 'An Azure request may still finish. Keep this page open or check the saved attempt again.'
        // Before the expired branch (VIS-01): a setup that can be finished must not be described as needing a new one.
        : attempt.resumable && !attempt.retryable ? 'Use "Finish setup" to complete it with a new Microsoft sign-in. Recorded steps are checked against Azure, not repeated.'
        : attempt.failureReason === 'expired' ? 'This authorization expired. Recorded steps remain available; a new attempt must review existing Azure permissions again.'
        : attempt.failureReason === 'superseded' ? 'A connection for the same target is already saved. These steps are kept for reference.'
        : stopped ? 'This attempt is no longer running. Ask your Azure administrator or application support to reconcile any recorded changes before starting another.'
        : attempt.handoffId ? 'The Azure administrator who opened the private link must review this result.'
        : attempt.retryable ? 'Review the recorded steps, then explicitly reconcile and retry the same grant.'
        : 'Automatic retry is unavailable for this result. Ask your Azure administrator or application support to reconcile this attempt before starting another.'}</Text>
      <details><summary>Recorded permission steps</summary><Stack gap="sm" mt="sm">
        <Text size="xs" style={{overflowWrap:'anywhere'}}>Support reference: {attempt.attemptId}</Text>
        <Text size="sm">Planned work and unknown ownership do not prove a completed Azure write.</Text>
        {!attempt.operation.journal.length&&<Text size="sm">No steps have been recorded. This does not establish that no write occurred.</Text>}
        {attempt.operation.journal.map((entry,index)=><div key={`${entry.key}:${entry.stage}:${entry.at}:${index}`} role="group" aria-label={`Permission checkpoint ${index+1}`}>
          <Text size="sm" fw={600}>{stage[entry.stage]}</Text><Text size="sm">{ownership[entry.ownership]}</Text>
          <Text size="xs" style={{overflowWrap:'anywhere'}}>Scope: {entry.scope}</Text>
          <Text size="xs" c="dimmed">Recorded <time dateTime={entry.at}>{new Date(entry.at).toLocaleString()}</time></Text>
        </div>)}
        {/* GRANT-1 W3: provider steps live in their own array and their own list — never mixed into the role journal. */}
        <ExpressProviderJournal entries={attempt.operation.providerJournal}/>
      </Stack></details>
    </Stack>
  </Alert>;
}

export { AzureInteractiveConnectPanel } from './AzureInteractiveConnectPanel';
