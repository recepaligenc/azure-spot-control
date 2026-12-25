import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Card, Code, Container, Loader, Select, Stack, Text, Title } from '@mantine/core';
import type { DiscoveryResultV1, ExpressConnectAttemptV1 } from '@idlezero/contracts';
import { expressFailureMessage, expressFailureTitle } from './ExpressConnectFlow';
import { ExpressGrantPreviewBody, ExpressProviderAdvisory, ExpressProviderResults, NO_RESOURCE_GROUP, OUT_OF_DATE_PREVIEW, PICK_OWN_GROUP, grantPermissionNotice, isCurrentPreview } from './ExpressGrantReview';

/**
 * The server's own refusal of a whole-subscription machine grant (owner answer SCOPE=RG, GRANT-1) is written for the
 * administrator and is shown as is. Every other refusal keeps the generic text below: this page is public, and a
 * provider's detail must not reach it.
 */
const SCOPE_REFUSAL = /^This connection grants machine access inside one resource group only\./;

async function guest<T>(path: string, body?: unknown): Promise<T> {
  const origin = (import.meta.env?.VITE_GATEWAY_ORIGIN as string | undefined)?.replace(/\/$/,'') ?? '';
  const response = await fetch(`${origin}/api/mt/express/handoff/${path}`, {credentials:'include',
    method:body === undefined ? 'GET' : 'POST',headers:body === undefined ? undefined : {'content-type':'application/json','X-Express-Handoff':'1'},
    body:body === undefined ? undefined : JSON.stringify(body)});
  if (!response.ok) {
    const refusal = response.status === 400 ? await response.json().then((body: { message?: unknown }) => body?.message, () => undefined) : undefined;
    throw Object.assign(new Error(typeof refusal === 'string' && SCOPE_REFUSAL.test(refusal) ? refusal
      : response.status === 403 ? 'This administrator session expired or is invalid. Ask the connection owner for a new link.' : 'Azure connection could not continue. Retry or ask the connection owner for a new link.'), { status: response.status });
  }
  return response.json() as Promise<T>;
}

/** Public route with an attempt-limited guest capability, independent of application login. */
export function ExpressHandoffPage() {
  const [attempt,setAttempt] = useState<ExpressConnectAttemptV1|null>(null);
  const [discovery,setDiscovery] = useState<DiscoveryResultV1|null>(null);
  const [error,setError] = useState<string|null>(null);
  const [busy,setBusy] = useState(false);
  const [authorizationUnavailable,setAuthorizationUnavailable] = useState(false);
  /** Where Microsoft sent the administrator back: `ready`, `refused`, or nothing on first arrival (W2, 2026-10-04). */
  const [microsoftResult] = useState<'ready'|'refused'|null>(()=>{
    const value = typeof window === 'undefined' ? null : new URLSearchParams(window.location.search).get('result');
    return value === 'ready' || value === 'refused' ? value : null;
  });
  const expired = attempt?.failureReason === 'expired' || authorizationUnavailable;
  const permissionNotice = grantPermissionNotice(discovery, 'guest');
  const initialized = useRef(false);
  const saveDiscovery = (next: DiscoveryResultV1) => {
    setDiscovery(next);
    // Discovery clears the server preview; the sponsor's previous choice is no longer confirmable.
    setAttempt(previous => previous ? { ...previous, scope: null, preview: undefined } : previous);
  };
  async function run<T>(fn:()=>Promise<T>,save:(v:T)=>void) {
    setBusy(true);setError(null);try{save(await fn());}catch(e){
      if (e instanceof Error && 'status' in e && e.status === 403) setAuthorizationUnavailable(true);
      setError(e instanceof Error?e.message:'The administrator connection failed');
    }finally{setBusy(false);}
  }
  useEffect(()=>{
    if(initialized.current)return;
    initialized.current=true;
    const url = new URL(window.location.href);
    const token = new URLSearchParams(url.hash.slice(1)).get('handoff');
    // Strip the bearer before any request/render. It is never placed in localStorage or a query string.
    if (url.hash) window.history.replaceState(null,'',`${url.pathname}${url.search}`);
    if (token) void run(()=>guest<ExpressConnectAttemptV1>('redeem',{orgId:url.searchParams.get('org'),attemptId:url.searchParams.get('attempt'),token}),setAttempt);
    else void run(()=>guest<ExpressConnectAttemptV1>('session'),setAttempt);
  },[]);
  return <Container component="main" size="sm" py="xl"><Stack>
    <Title order={2}>Complete an Azure connection</Title>
    <Text>You are approving access for one connection attempt. This does not create an application account or organization membership.</Text>
    {error&&<Alert color="red" title="Could not continue">{error}</Alert>}
    {!attempt&&!error&&<Loader size="sm"/>}
    {attempt&&<>
      <Text size="sm">Application organization: <Code>{attempt.orgId}</Code></Text>
      <Text size="sm">Azure directory: <Code>{attempt.consentedTenantId}</Code></Text>
      {!expired&&microsoftResult==='refused'&&attempt.state==='awaiting-subscription-admin'&&<Alert color="red" title="Microsoft authorization was not accepted">
        <Text size="sm">Microsoft returned without an authorization this connection can use. This happens when the sign-in was cancelled, a different account was used, or the page waited too long. You can try again with the directory administrator account.</Text>
      </Alert>}
      {/* Also after a plain reload: the one-time Microsoft address is never saved, so the page asks for a fresh one (review F5). */}
      {!expired&&attempt.state==='awaiting-subscription-admin'&&!attempt.authorizationUrl&&<Button loading={busy}
        onClick={()=>void run(()=>guest<ExpressConnectAttemptV1>('authorize',{}),setAttempt)}>{microsoftResult==='refused'?'Authorize this Azure directory again':'Continue to Microsoft sign-in'}</Button>}
      {!expired&&microsoftResult==='ready'&&attempt.state==='granting'&&!attempt.operation&&<Alert color="green" title="Microsoft authorization completed">Choose the subscription and scope below, then review and grant.</Alert>}
      {expired&&<Alert color="yellow" title={authorizationUnavailable?'Administrator authorization unavailable':'Administrator authorization expired'}>Ask the connection owner for a new link. The previous attempt and its recorded progress are kept.</Alert>}
      {!expired&&attempt.failureReason&&<Alert color={expressFailureTitle(attempt.failureReason).color} title={expressFailureTitle(attempt.failureReason).title}>{expressFailureMessage(attempt.failureReason, false, 'guest')}</Alert>}
      {!expired&&attempt.authorizationUrl&&<Button component="a" href={attempt.authorizationUrl}>Authorize this Azure directory</Button>}
      {!expired&&attempt.state==='granting'&&!attempt.operation&&<Button loading={busy} onClick={()=>void run(()=>guest<DiscoveryResultV1>('discover',{}),saveDiscovery)}>Read subscriptions</Button>}
      {discovery&&<>
        <Select label="Azure subscription" value={discovery.subscriptionId||null} disabled={busy||expired||!!attempt.operation}
          data={(discovery.subscriptions??[]).map(s=>({value:s.subscriptionId,label:s.displayName}))}
          onChange={v=>{if(v)void run(()=>guest<DiscoveryResultV1>('discover',{subscriptionId:v}),saveDiscovery);}}/>
        {/* Owner answer SCOPE=RG (GRANT-1): resource groups only; the server refuses a whole-subscription grant. */}
        {discovery.subscriptionId&&!discovery.visibleResourceGroups.length&&<Alert color="blue" title="No resource group to choose">{NO_RESOURCE_GROUP}</Alert>}
        {discovery.subscriptionId&&discovery.visibleResourceGroups.length>0&&<Select label="Machine access scope" description={PICK_OWN_GROUP} placeholder="Choose a resource group" value={attempt.scope??null} disabled={busy||expired||!!attempt.operation}
          data={discovery.visibleResourceGroups.map(g=>({value:`/subscriptions/${discovery.subscriptionId}/resourceGroups/${g}`,label:g}))}
          onChange={v=>{if(v)void run(()=>guest<ExpressConnectAttemptV1>('scope',{scope:v}),setAttempt);}}/>}
        {/* Discovery-time advice ends with the grant (5W1-N4); the same permission rule as the owner's page (5W1-B1). */}
        {attempt.state!=='granted'&&permissionNotice&&<Text size="sm">{permissionNotice.text}</Text>}
        {attempt.state!=='granted'&&discovery.subscriptionId&&<ExpressProviderAdvisory discovery={discovery}/>}
      </>}
      {attempt.preview&&<Card withBorder><Stack gap="xs">
        <ExpressGrantPreviewBody preview={attempt.preview} subscriptionLabel={discovery?.subscriptions?.find(s=>`/subscriptions/${s.subscriptionId}`.toLowerCase()===attempt.preview!.costScope.toLowerCase())?.displayName}/>
        {!expired&&(attempt.state==='granting'||attempt.retryable)&&(isCurrentPreview(attempt.preview)
          ? <Button loading={busy} disabled={attempt.operation?.status==='running'||!!permissionNotice?.blocked} onClick={()=>void run(()=>guest<ExpressConnectAttemptV1>('grant',{previewDigest:attempt.preview!.digest}),setAttempt)}>Confirm Azure role grants</Button>
          : <Text size="sm" fw={500}>{OUT_OF_DATE_PREVIEW}</Text>)}
      </Stack></Card>}
      {attempt.state==='granted'&&<Alert color="green" title="Azure connected"><Stack gap="xs"><Text size="sm">The application now has the reviewed Azure roles. You may close this page.</Text><ExpressProviderResults providers={attempt.evidence?.providers}/></Stack></Alert>}
      {/* A superseded setup is not incomplete: a connection for the target is already saved (blue alert above). */}
      {attempt.operation&&attempt.state!=='granted'&&attempt.failureReason!=='superseded'&&<Alert color="yellow" title="Permission setup is incomplete">This operation is incomplete. {attempt.operation.journal.length} checkpoints are retained for reconciliation. Existing permissions were not deleted.
        {!attempt.operation.journal.length&&<Text size="sm">No steps have been recorded. This does not establish that no Azure write occurred.</Text>}
        <Text size="sm">Planned steps do not confirm completed Azure changes.</Text>
      </Alert>}
    </>}
  </Stack></Container>;
}
