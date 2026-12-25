import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Card, Checkbox, Code, Group, Stack, Text } from '@mantine/core';
import type { CloudConnectionV1, CloudCostAllowanceV1, CloudCostCacheV1, CloudSetupArtifactV1 } from '@idlezero/contracts';
import { api } from '../api';
function checked(value: CloudCostCacheV1, connection: Pick<CloudConnectionV1, 'id' | 'generation' | 'scopeId'>) {
  if (value.connectionId !== connection.id || value.generation !== connection.generation || (value.snapshot && value.snapshot.accountId !== connection.scopeId)) throw new Error('Cost result scope changed');
  return value;
}
const identity = () => crypto.randomUUID().replaceAll('-', '');

/** Reads never refresh billing at AWS. Each paid send requires a separate deliberate click. */
export function CloudCostPanel({ connection, canManage, canQuery, onChanged }: {
  connection: CloudConnectionV1; canManage: boolean; canQuery: boolean; onChanged: () => Promise<void>;
}) {
  const [cache, setCache] = useState<CloudCostCacheV1 | null>(null);
  const [allowance, setAllowance] = useState<CloudCostAllowanceV1 | null>(null);
  const [setup, setSetup] = useState<{ generation: number; artifact: CloudSetupArtifactV1 } | null>(null);
  const [applied, setApplied] = useState(false), [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null);
  const { id, generation, scopeId } = connection;
  const epoch = useRef(0), approvalId = useRef(identity()), requestId = useRef(identity());
  const attempted = useRef(false);
  useEffect(() => {
    const current = ++epoch.current;
    setCache(null); setAllowance(null); setSetup(null); setApplied(false); setConsent(false); setError(null); setBusy(false);
    approvalId.current = identity(); requestId.current = identity(); attempted.current = false;
    api.cloudConnections.cost(id).then(result => { if (epoch.current === current) setCache(checked(result, { id, generation, scopeId })); })
      .catch(e => { if (epoch.current === current) setError(e instanceof Error ? e.message : 'Could not read saved cost'); });
    return () => { epoch.current = current + 1; };
  }, [id, generation, scopeId]);
  const run = async (work: (current: () => boolean) => Promise<void>) => {
    const stamp = epoch.current;
    if (busy) return;
    setBusy(true); setError(null);
    try { await work(() => stamp === epoch.current); }
    catch (e) { if (stamp === epoch.current) setError(e instanceof Error ? e.message : 'Cost action failed. No automatic retry was sent.'); }
    finally { if (stamp === epoch.current) setBusy(false); }
  };
  const reload = async (current: () => boolean) => {
    const value = await api.cloudConnections.cost(connection.id); if (current()) setCache(checked(value, connection));
  };
  const snapshot = cache?.snapshot;
  return <Card withBorder aria-label="AWS tagged cost"><Stack gap="sm">
    <Text fw={600}>AWS tagged cost · {connection.name}</Text>
    <Text size="sm">This is a tagged usage slice, not your full AWS bill. Untagged usage, tag activation delays and other charges may be missing. Stopped VMs can still incur disk and address charges.</Text>
    {error && <Alert color="red" role="alert">{error}</Alert>}
    {snapshot?.status === 'available' ? <>
      <Text size="sm">Last successful saved result</Text>
      <Text fw={600}>{snapshot.amount} {snapshot.currency}</Text>
      <Text size="sm">{snapshot.window.start} to {snapshot.window.endExclusive} (end excluded, UTC). Estimate: {snapshot.estimated === null ? 'unknown' : snapshot.estimated ? 'yes' : 'no'}.</Text>
      <Text size="sm">Collected {snapshot.collectedAt}. Provider billing freshness and coverage are unverified.</Text>
    </> : <Text>No verified cost amount is available. Missing data does not mean zero spend.</Text>}
    {cache?.latest?.code === 'cost-forbidden' && <Alert color="yellow">AWS refused billing access. No new cost amount was received. The query allowance remains consumed.</Alert>}
    {cache?.latest && <Text size="sm">Latest query: {cache.latest.state}{cache.latest.code ? ` · ${cache.latest.code}` : ''}. {cache.latest.state === 'outcome-unknown' ? 'Its allowance remains consumed; it will not retry automatically.' : ''}</Text>}
    <Button variant="light" disabled={busy} onClick={() => void run(reload)}>Read saved result (no AWS query)</Button>
    {canManage && <Group>
      <Button variant="light" disabled={busy || connection.awsBilling?.status === 'trust-verified'} onClick={() => void run(async current => {
        const result = await api.cloudConnections.prepareBilling(connection.id, { expectedGeneration: connection.generation });
        if (current()) setSetup(result);
      })}>Prepare separate billing access</Button>
      {connection.awsBilling && connection.awsBilling.status !== 'revoked' && <Button variant="subtle" color="red" disabled={busy} onClick={() => void run(async current => {
        await api.cloudConnections.revokeBilling(connection.id, { expectedGeneration: setup?.generation ?? connection.generation }); if (current()) await onChanged();
      })}>Revoke billing access</Button>}
    </Group>}
    {setup && <Stack gap="xs">
      {setup.artifact.instructions.map(line => <Text size="sm" key={line}>{line}</Text>)}
      <Code block mah={220} style={{ overflow: 'auto' }}>{setup.artifact.content}</Code>
      <Checkbox checked={applied} onChange={e => setApplied(e.currentTarget.checked)} label="I applied this separate billing stack in the selected AWS account" />
      <Button disabled={busy || !applied} onClick={() => void run(async current => {
        await api.cloudConnections.verifyBilling(connection.id, { expectedGeneration: setup.generation, setupApplied: true });
        if (current()) { setSetup(null); await onChanged(); }
      })}>Verify trust (no billed cost query)</Button>
    </Stack>}
    {canQuery && <Stack gap="xs">
      <Text size="sm">One primary-view Cost Explorer request is estimated at USD 0.01. This allowance permits one request within one hour and does not renew. Preflight failures or interruptions can consume the allowance without sending a query. It does not cap your full AWS bill.</Text>
      <Checkbox checked={consent} disabled={busy || !!allowance} onChange={e => setConsent(e.currentTarget.checked)} label="I approve one paid AWS query with an estimated query charge of USD 0.01" />
      <Button disabled={busy || !consent || !!allowance || !cache?.queryEnabled || connection.awsBilling?.status !== 'trust-verified'} onClick={() => void run(async current => {
        const result = await api.cloudConnections.approveCost(connection.id, { expectedGeneration: connection.generation, approvalId: approvalId.current, maxRequests: 1, acknowledgePaidQueries: true });
        if (current()) setAllowance(result);
      })}>Approve one query allowance</Button>
      {allowance && <>
        <Text size="sm">Allowance expires {allowance.expiresAt}. Maximum estimated query charge: USD {allowance.estimatedMaximumQueryChargesUsd}.</Text>
        <Button disabled={busy || attempted.current || allowance.status !== 'active' || Date.parse(allowance.expiresAt) <= Date.now()} onClick={() => void run(async current => {
          attempted.current = true;
          await api.cloudConnections.queryCost(connection.id, { expectedGeneration: connection.generation, budgetId: allowance.budgetId, requestId: requestId.current, acknowledgePaidQuery: true });
          if (current()) await reload(current);
        })}>Run approved paid query once</Button>
        <Button variant="subtle" color="red" disabled={busy || allowance.status === 'revoked'} onClick={() => void run(async current => {
          await api.cloudConnections.revokeCost(connection.id, { expectedGeneration: connection.generation, budgetId: allowance.budgetId });
          if (current()) setAllowance({ ...allowance, status: 'revoked' });
        })}>Revoke unused allowance</Button>
      </>}
      {!cache?.queryEnabled && <Text size="sm">Paid queries are disabled in this deployment. Saved results remain readable.</Text>}
    </Stack>}
  </Stack></Card>;
}
