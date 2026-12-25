import { useEffect, useId, useRef, useState } from 'react';
import { Alert, Button, Card, Grid, Group, Stack, Text, TextInput, Title } from '@mantine/core';
import { api, type MtAccount } from '../api';
import { canRepairMicrosoftCost, microsoftAccessChecks, microsoftAccessReady, microsoftAccountScope } from '../ui-model/microsoftWizard';
import { useCostRetry } from '../lib/useCostRetry';
import { StatusBadge } from './StatusBadge';
import { TypedNameConfirm } from './TypedNameConfirm';
import type { ExpressAvailabilityV1 } from '@idlezero/contracts';
import { ExpressAccountMarks, expressMark } from './ExpressAccountMarks';
import { expressUnavailableHint } from '../ui-model/expressAvailability';
import type { SaasRole } from './SaasSidebar';

export function MicrosoftAccessSummary({ account }: { account: MtAccount }) {
  const waiting = useCostRetry(account.lastCostRetryAt);
  return <Stack gap="md" aria-label="Current Azure access checks">
    {microsoftAccessChecks(account).map(check => <div key={check.key}>
      <Group gap="xs"><StatusBadge color={check.ok ? 'green' : check.failed ? 'orange' : 'gray'}>{check.ok ? 'Verified' : check.failed ? 'Needs attention' : 'Not verified'}</StatusBadge><Text fw={600} size="sm">{check.title}</Text></Group>
      <Text size="sm" mt={4}>{check.detail}</Text>
      {check.key === 'cost' && account.lastCostRetryAt != null && <Alert color="orange" title={waiting ? 'Cost check is waiting' : 'Cost check can be retried'} mt="xs">
        {waiting ? <>Azure temporarily limited cost queries. Cost access can be checked after {new Date(account.lastCostRetryAt).toLocaleString()}. Sign-in and machine access can be checked now.</> : 'The waiting period has ended. Run an access check to verify cost access.'}
        {' '}{['forbidden', 'unauthorized'].includes(account.lastCostErrorCategory ?? '') ? 'The earlier cost access refusal remains unresolved. ' : ''}Waiting does not verify access.
      </Alert>}
      {check.at && <Text size="xs" c="dimmed">{check.ok ? 'Last verified' : 'Previous successful check'} {new Date(check.at).toLocaleString()}</Text>}
    </div>)}
  </Stack>;
}

/** Express accounts use the current account APIs. Legacy WIF checks and manual grant commands do not apply. */
export function MicrosoftConnectionManager({ account, role = 'admin', onBack, onChanged, onRemoved, onReconfirm, onVerify, availability = null }: {
  account: MtAccount;
  role?: SaasRole;
  onBack: () => void;
  onChanged: () => void;
  onRemoved: () => void;
  onReconfirm: (account: MtAccount) => void;
  onVerify?: (id: string) => Promise<MtAccount | null>;
  /** The server's readiness for automatic setup, read once by the accounts screen; null = unknown (button stays enabled). */
  availability?: ExpressAvailabilityV1 | null;
}) {
  const hintId = useId();
  const [localRow, setRow] = useState(account);
  const row = onVerify ? account : localRow;
  const [task, setTask] = useState<'overview' | 'rename' | 'remove'>('overview');
  const [name, setName] = useState(account.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [boxCount, setBoxCount] = useState<number | null>(null);
  const alive = useRef(true);
  const operation = useRef(0);
  const inFlight = useRef(false);
  const canManage = role === 'admin';
  const costWaiting = useCostRetry(row.lastCostRetryAt);
  const heading = useRef<HTMLHeadingElement>(null);
  const taskHeading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus(); heading.current?.scrollIntoView?.({ block: 'start' }); }, [account.id]);
  useEffect(() => { if (task !== 'overview') { taskHeading.current?.focus(); taskHeading.current?.scrollIntoView?.({ block: 'start' }); } }, [task]);
  useEffect(() => { alive.current = true; return () => { alive.current = false; operation.current += 1; }; }, []);
  useEffect(() => { setRow(account); }, [account]);
  useEffect(() => {
    setTask('overview'); setName(account.name); setError(null); setNotice(null); operation.current += 1;
  }, [account.id, account.name]); // The target's identity owns this manager lifetime.
  useEffect(() => {
    if (task !== 'remove') return;
    let current = true;
    setBoxCount(null);
    void api.mt.vms.list().then(rows => {
      if (current && rows.every(vm => typeof vm.accountId === 'string')) setBoxCount(rows.filter(vm => vm.accountId === account.id).length);
    }).catch(() => { /* Unknown still carries all removal consequences. */ });
    return () => { current = false; };
  }, [task, account.id]);
  const run = async (work: () => Promise<void>) => {
    if (!canManage || inFlight.current) return;
    inFlight.current = true; setBusy(true); setError(null); setNotice(null);
    try { await work(); }
    catch (failure) { if (alive.current) setError(failure instanceof Error ? failure.message : 'The connection could not be updated. Try again.'); }
    finally { inFlight.current = false; if (alive.current) setBusy(false); }
  };
  const verify = () => run(async () => {
    const revision = ++operation.current;
    const next = onVerify ? await onVerify(row.id) : await api.mt.accounts.recheck(row.id);
    if (!alive.current || revision !== operation.current) return;
    if (!next || next.id !== row.id) throw new Error('The access check could not finish. The connection is saved; check again when Azure is available.');
    if (!onVerify) setRow(next);
    onChanged();
    setNotice('The check finished. Review the current access results.');
  });
  const nameInvalid = !name.trim() || name.trim().length > 80 || Array.from(name).some(character => { const code = character.charCodeAt(0); return code < 32 || (code >= 127 && code <= 159); });
  const scope = microsoftAccountScope(row);
  // GRANT-1 W4: the re-authorization below is ALSO how an older permission set is updated and how an unfinished provider
  // registration is retried. A whole-subscription account cannot be updated that way (SCOPE=RG): it is not offered.
  const mark = expressMark(row);
  const unavailable = expressUnavailableHint(availability, 'screen');
  const reconfirmLabel = mark === 'update' ? 'Update permissions' : mark === 'setup-incomplete' ? 'Finish Azure setup'
    : canRepairMicrosoftCost(row) ? 'Repair cost access' : 'Reconfirm existing permissions';
  return <Stack gap="lg" aria-label="Manage Microsoft automation connection">
    <Group justify="space-between" align="flex-start"><div><Button variant="subtle" size="xs" disabled={busy} onClick={onBack}>← Accounts</Button><Title order={2} ref={heading} tabIndex={-1} style={{ scrollMarginTop: 'calc(var(--app-shell-header-height, 52px) + 40px)' }}>{row.name}</Title><Text size="sm" c="dimmed">Microsoft application · ongoing automation access</Text></div><StatusBadge color={microsoftAccessReady(row) ? 'green' : 'orange'}>{microsoftAccessReady(row) ? 'Access verified' : 'Needs attention'}</StatusBadge></Group>
    <Grid gutter="lg">
      <Grid.Col span={{ base: 12, md: 7 }}><Card withBorder padding="lg"><Stack gap="lg"><Title order={3}>Azure access</Title><div><Text size="sm">Subscription: {row.subscriptionId ?? 'Unavailable'}</Text><Text size="sm">Machine scope: {row.scopeRg ?? 'Whole subscription'}</Text><Text size="sm">Cost and quota: read access across the subscription</Text><ExpressAccountMarks account={row}/><details><summary>Connection details</summary><Text size="xs" style={{ overflowWrap: 'anywhere' }}>Directory: {row.azureTenantId ?? 'Unavailable'} · Application: {row.clientId ?? row.identity}</Text></details></div><MicrosoftAccessSummary account={row}/></Stack></Card></Grid.Col>
      <Grid.Col span={{ base: 12, md: 5 }}><Card withBorder padding="lg"><Stack gap="md">
        <Title order={3} ref={taskHeading} tabIndex={-1} style={{ scrollMarginTop: 'calc(var(--app-shell-header-height, 52px) + 16px)' }}>{task === 'rename' ? 'Rename connection' : task === 'remove' ? 'Remove connection' : 'Manage connection'}</Title>
        {error && <Alert color="red" title="Action could not finish">{error}</Alert>}
        {notice && <Text size="sm" role="status">{notice}</Text>}
        {!canManage ? <Text size="sm">Managing this connection needs the Admin role.</Text> : task === 'overview' ? <>
          <Button loading={busy} onClick={()=>void verify()}>{costWaiting ? 'Check sign-in and machines' : 'Verify access'}</Button>
          <Button variant="default" disabled={busy} onClick={()=>{setName(row.name);setTask('rename');setError(null);setNotice(null);}}>Rename connection</Button>
          {mark === 'new-connection' ? <Text size="sm">To use the current permissions, connect a new account and choose a resource group. This account keeps working with its earlier permissions until then.</Text> : <>
          <Button variant={mark || canRepairMicrosoftCost(row) ? 'filled' : 'default'} disabled={busy||!scope||unavailable!==null} aria-describedby={unavailable?hintId:undefined} onClick={()=>{if(scope)onReconfirm(row);}}>{reconfirmLabel}</Button>
          {unavailable&&<Text id={hintId} size="sm" c="dimmed">{unavailable}</Text>}
          {!scope&&<Text size="sm">The saved directory or subscription is unavailable. Reconfirmation cannot start until the original account can be loaded.</Text>}
          <Text size="sm" c="dimmed">Reconfirmation keeps this account’s directory, subscription and machine scope. Connect a new account for different resources.</Text>
          </>}
          <Text size="sm" c="dimmed">Your Microsoft session is separate. Renewing a session does not replace this automation account.</Text>
          <Button variant="subtle" color="red" disabled={busy} onClick={()=>{setTask('remove');setError(null);setNotice(null);}}>Remove from this app</Button>
        </> : task === 'rename' ? <>
          <TextInput autoFocus label="Connection name" value={name} maxLength={81} disabled={busy} onChange={event=>setName(event.currentTarget.value)} error={nameInvalid?'Use 1–80 characters without control characters.':undefined}/>
          <Text size="sm" c="dimmed">The name changes only in this app. Azure permissions and resources stay the same.</Text>
          <Button loading={busy} disabled={nameInvalid} onClick={()=>void run(async()=>{
            const revision=++operation.current;
            const next=await api.mt.accounts.update(row.id,{name:name.trim()});
            if(!alive.current||revision!==operation.current)return;
            if(next.id!==row.id)throw new Error('A different connection was returned. Reload this account before continuing.');
            setRow(next);setTask('overview');setNotice('Connection renamed.');onChanged();
          })}>Save name</Button>
          <Button variant="subtle" disabled={busy} onClick={()=>{setTask('overview');setError(null);}}>Back</Button>
        </> : <>
          <TypedNameConfirm name={row.name} title="Remove from this app" actionLabel={`Remove ${row.name}`} busy={busy} consequences={[
            'Removes this automation account from the app. It does not remove your separate Microsoft session connection.',
            boxCount===null?'Any machine records managed through this account will also leave this workspace. Their exact count could not be confirmed.':`${boxCount} managed machine record${boxCount===1?'':'s'} will leave this workspace.`,
            'App schedules and management stop for those records. The Azure VMs remain: running machines keep billing compute, disk and public IP; stopped machines can still bill disk and public IP.',
            'Azure role assignments and the shared application identity are not deleted. These shared permissions can support other accounts. Review those dependencies with your Azure administrator before revoking access.',
          ]} onConfirm={()=>void run(async()=>{const revision=++operation.current;await api.mt.accounts.remove(row.id);if(alive.current&&revision===operation.current)onRemoved();})}/>
          <Button variant="subtle" disabled={busy} onClick={()=>{setTask('overview');setError(null);}}>Back</Button>
        </>}
      </Stack></Card></Grid.Col>
    </Grid>
  </Stack>;
}
