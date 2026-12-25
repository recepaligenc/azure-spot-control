import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Badge, Button, Card, Checkbox, Code, Group, Select, Stack, Table, Text, TextInput, Title } from '@mantine/core';
import type { CloudConnectionV1, CloudInventoryV1, CloudReadinessV1, CloudSetupArtifactV1, CloudVmDetailsV1, ConnectedCloud, GcpSigningKeyMetadataV1, CloudPowerResultV1 } from '@idlezero/contracts';
import { api } from '../api';
import { CloudCostPanel } from './CloudCostPanel';
import { CloudPowerRequests } from './CloudPowerRequests';
import { CloudSchedulePanel } from './CloudSchedulePanel';

type DetailSelection = { connectionId: string; generation: number; resourceId: string };
type DetailState = { selection: DetailSelection; loading: boolean; data: CloudVmDetailsV1 | null; error: string | null };
const knownFact = (value: string | null | undefined) => value && value.trim() && value.toLowerCase() !== 'unknown' ? value : 'Unknown';
const factLabel = (value: string) => value === 'unknown' ? 'Unknown' : value.charAt(0).toUpperCase() + value.slice(1);

/** The app's own AWS certificate (PLAT-P2-026): plain date, a warning from 14 days before the end, an error after it. */
function AwsCertificateNotice({ end }: { end: Date }) {
  const [now] = useState(() => Date.now());
  const day = end.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
  if (end.getTime() <= now) return <Alert color="red" title="AWS access has ended">This app's AWS certificate ended on {day}. AWS machines cannot be read until the platform administrator renews it.</Alert>;
  if (end.getTime() - now <= 14 * 86_400_000) return <Alert color="yellow" title="AWS access ends soon">This app's AWS certificate ends on {day}. Ask the platform administrator to renew it before then.</Alert>;
  return <Text size="sm" c="dimmed">This app's AWS certificate is valid until {day}.</Text>;
}

/** Durable cloud authorization belongs to the current workspace, after application login. */
export function CloudConnectionsPanel({ canManage, canOperate = canManage, canReadCost = canManage, canQueryCost = canManage, providerOnly }: { canManage: boolean; canOperate?: boolean; canReadCost?: boolean; canQueryCost?: boolean; providerOnly?: ConnectedCloud }) {
  const [rows, setRows] = useState<CloudConnectionV1[]>([]);
  const [readiness, setReadiness] = useState<CloudReadinessV1 | null>(null);
  const [provider, setProvider] = useState<ConnectedCloud>(providerOnly ?? 'aws');
  const [name, setName] = useState('');
  const [account, setAccount] = useState('');
  const [regions, setRegions] = useState('eu-west-2');
  const [project, setProject] = useState('');
  const [number, setNumber] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [setup, setSetup] = useState<{ id: string; artifact: CloudSetupArtifactV1; purpose?: 'power' | 'schedule' } | null>(null);
  const [controlSetup, setControlSetup] = useState<{ id: string; generation: number; applied: boolean; resourceId: string } | null>(null);
  const [power, setPower] = useState<{ loading: boolean; version: number; pending: CloudPowerResultV1 | null; error: string | null; blocker?: boolean }>({ loading: false, version: 0, pending: null, error: null });
  const [chargesAccepted, setChargesAccepted] = useState(false);
  const [intentBusy, setIntentBusy] = useState(false);
  const [scheduleSetup, setScheduleSetup] = useState<{ id: string; generation: number; applied: boolean; resourceId: string } | null>(null);
  const [costConnection, setCostConnection] = useState<string | null>(null);
  const [powerHistory, setPowerHistory] = useState<string | null>(null);
  const [inventory, setInventory] = useState<{ id: string; data: CloudInventoryV1 } | null>(null);
  const [rotation, setRotation] = useState<{ id: string; metadata: GcpSigningKeyMetadataV1; targetKid: string | null; applied: boolean } | null>(null);
  const [details, setDetails] = useState<DetailState | null>(null);
  const mounted = useRef(true);
  const detailSequence = useRef(0);
  const detailSelection = useRef<DetailSelection | null>(null);
  const currentRows = useRef<CloudConnectionV1[]>([]);
  const closeDetails = useCallback(() => {
    detailSequence.current++; detailSelection.current = null;
    if (mounted.current) { setDetails(null); setChargesAccepted(false); setIntentBusy(false); setPower({ loading: false, version: 0, pending: null, error: null }); }
  }, []);
  const acceptConnections = useCallback((connections: CloudConnectionV1[]) => {
    if (!mounted.current) return;
    connections = providerOnly ? connections.filter(row => row.provider === providerOnly) : connections;
    currentRows.current = connections;
    const selected = detailSelection.current;
    if (selected && !connections.some(row => row.id === selected.connectionId && row.generation === selected.generation && row.status !== 'disconnected')) closeDetails();
    setRows(connections);
  }, [closeDetails, providerOnly]);
  const load = useCallback(async () => {
    const [connections, ready] = await Promise.all([api.cloudConnections.list(), api.cloudConnections.readiness()]);
    if (mounted.current) { acceptConnections(connections); setReadiness(ready); }
  }, [acceptConnections]);
  useEffect(() => {
    let active = true; mounted.current = true;
    Promise.all([api.cloudConnections.list(), api.cloudConnections.readiness()]).then(([connections, ready]) => {
      if (active) { acceptConnections(connections); setReadiness(ready); }
    }).catch(e => { if (active) setError(e instanceof Error ? e.message : 'Could not load cloud connections'); });
    return () => { active = false; mounted.current = false; closeDetails(); };
  }, [acceptConnections, closeDetails]);
  const showDetails = async (connectionId: string, resourceId: string) => {
    const connection = currentRows.current.find(row => row.id === connectionId && row.status !== 'disconnected');
    if (!connection) { closeDetails(); return; }
    const selection = { connectionId, resourceId, generation: connection.generation };
    const sequence = ++detailSequence.current;
    detailSelection.current = selection;
    setDetails({ selection, loading: true, data: null, error: null });
    setChargesAccepted(false); setPower({ loading: connection.capabilities.power, version: 0, pending: null, error: null });
    const isCurrent = () => mounted.current && sequence === detailSequence.current && detailSelection.current === selection
      && currentRows.current.some(row => row.id === connectionId && row.generation === selection.generation && row.status !== 'disconnected');
    try {
      const data = await api.cloudConnections.vm(connectionId, resourceId);
      if (!isCurrent()) return;
      if (data.connectionId !== connectionId || data.generation !== selection.generation || data.id !== resourceId || data.provider !== connection.provider) {
        throw new Error('The connection or VM changed. Reload inventory before opening its details.');
      }
      setDetails({ selection, loading: false, data, error: null });
      if (connection.capabilities.power) {
        try {
          const pending = await api.cloudConnections.pendingPower(connectionId, resourceId);
          if (!isCurrent()) return;
          if (!Number.isSafeInteger(pending.version) || pending.version < 0 || (pending.pending && (pending.pending.connectionId !== connectionId || pending.pending.resourceId !== resourceId))) throw new Error('Power action scope changed. Refresh details.');
          setPower({ loading: false, version: pending.version, pending: pending.pending, error: null, blocker: !!pending.intentBlocker });
        } catch (e) { if (isCurrent()) setPower({ loading: false, version: 0, pending: null, error: e instanceof Error ? e.message : 'Power action status unavailable' }); }
      }
    } catch (e) {
      if (isCurrent()) setDetails({ selection, loading: false, data: null, error: e instanceof Error ? e.message : 'The VM details request failed. Try refreshing.' });
    }
  };
  const run = async (work: () => Promise<void>) => {
    closeDetails(); setBusy(true); setError(null);
    try { await work(); await load(); } catch (e) {
      setError(e instanceof Error ? e.message : 'The cloud request failed');
      if (e && typeof e === 'object' && 'code' in e && e.code === 'signing-key-result-unknown') {
        setRotation(null); setSetup(null);
        try { await load(); } catch { /* Keep the explicit unknown-result message and require reload. */ }
      }
    }
    finally { setBusy(false); }
  };
  const showSetup = async (id: string) => { setRotation(null); setControlSetup(null); setScheduleSetup(null); setSetup({ id, artifact: await api.cloudConnections.setup(id) }); };
  const showRotation = async (id: string) => {
    setControlSetup(null);
    const [artifact, metadata] = await Promise.all([api.cloudConnections.setup(id), api.cloudConnections.signingKey(id)]);
    setSetup({ id, artifact });
    setRotation({ id, metadata, applied: false, targetKid: metadata.candidates.find(k => k.kid !== metadata.current?.kid)?.kid ?? metadata.candidates[0]?.kid ?? null });
  };
  const showControl = async (row: CloudConnectionV1) => {
    setRotation(null); setScheduleSetup(null);
    const prepared = row.awsControl && row.awsControl.status !== 'revoked';
    const result = prepared ? { generation: row.generation, artifact: await api.cloudConnections.controlSetup(row.id) }
      : await api.cloudConnections.prepareControl(row.id, { expectedGeneration: row.generation });
    setSetup({ id: row.id, artifact: result.artifact, purpose: 'power' });
    setControlSetup(row.awsControl?.status === 'verified' ? null : { id: row.id, generation: result.generation, applied: false, resourceId: '' });
  };
  const showSchedule = async (row: CloudConnectionV1) => {
    setRotation(null); setControlSetup(null);
    const prepared = row.awsSchedule && row.awsSchedule.status !== 'revoked';
    const result = prepared ? { generation: row.generation, artifact: await api.cloudConnections.scheduleSetup(row.id) }
      : await api.cloudConnections.prepareSchedule(row.id, { expectedGeneration: row.generation });
    setSetup({ id: row.id, artifact: result.artifact, purpose: 'schedule' });
    setScheduleSetup(row.awsSchedule?.status === 'verified' ? null : { id: row.id, generation: result.generation, applied: false, resourceId: '' });
  };
  const powerScopeCurrent = (selection: DetailSelection) => mounted.current && detailSelection.current === selection &&
    currentRows.current.some(row => row.id === selection.connectionId && row.generation === selection.generation && row.status === 'connected');
  const sendPower = async (action: 'start' | 'stop') => {
    const selection = details?.selection;
    if (!selection || !canOperate || power.loading || power.error || power.pending || power.blocker || intentBusy || (action === 'start' && !chargesAccepted)) return;
    const requestId = crypto.randomUUID().replaceAll('-', '');
    const pending: CloudPowerResultV1 = { requestId, connectionId: selection.connectionId, resourceId: selection.resourceId, action,
      status: 'preparing', code: null, observedState: null, at: new Date().toISOString(), powerVersion: power.version + 1 };
    setPower({ ...power, loading: true, pending, error: null }); setBusy(true);
    try {
      const result = await api.cloudConnections.power(selection.connectionId, { requestId, resourceId: selection.resourceId, action,
        expectedGeneration: selection.generation, expectedPowerVersion: power.version, acknowledgeComputeCharges: chargesAccepted });
      if (!powerScopeCurrent(selection)) return;
      if (result.requestId !== requestId || result.connectionId !== selection.connectionId || result.resourceId !== selection.resourceId || result.action !== action) throw new Error('Power response scope changed; retain the request ID and refresh its outcome.');
      setPower({ loading: false, version: result.powerVersion, pending: result, error: null });
    } catch (e) {
      if (powerScopeCurrent(selection)) setPower({ ...power, loading: false, pending: { ...pending, status: 'outcome-unknown' }, error: e instanceof Error ? e.message : 'Request outcome unknown. Refresh this request before acting again.' });
    } finally { if (mounted.current) setBusy(false); }
  };
  const refreshPower = async () => {
    const selection = details?.selection, pending = power.pending;
    if (!selection || !pending || power.loading) return;
    setPower({ ...power, loading: true, error: null });
    try {
      const result = await api.cloudConnections.powerResult(selection.connectionId, pending.requestId);
      if (!powerScopeCurrent(selection)) return;
      if (result.requestId !== pending.requestId || result.connectionId !== selection.connectionId || result.resourceId !== selection.resourceId) throw new Error('Power response scope changed.');
      setPower({ loading: false, version: result.powerVersion, pending: result, error: null });
    } catch (e) { if (powerScopeCurrent(selection)) setPower({ ...power, loading: false, error: e instanceof Error ? e.message : 'Power result unavailable' }); }
  };
  const download = () => {
    if (!setup) return;
    const url = URL.createObjectURL(new Blob([setup.artifact.content], { type: 'text/plain' }));
    const link = document.createElement('a'); link.href = url; link.download = setup.artifact.filename; link.click(); URL.revokeObjectURL(url);
  };
  const awsEnd = providerOnly !== 'gcp' && readiness?.aws.certificateExpiresAt ? new Date(readiness.aws.certificateExpiresAt) : null;
  return <Card withBorder><Stack>
    <Title order={3}>{providerOnly === 'aws' ? 'AWS connections' : providerOnly === 'gcp' ? 'Google Cloud connections' : 'AWS and Google Cloud connections'}</Title>
    <Text size="sm" c="dimmed">{rows.some(row => row.capabilities.automation) ? 'AWS power and active hours require separate verified access and fresh safety checks. Automatic starts require explicit compute-charge consent.' : rows.some(row => row.capabilities.power) ? 'AWS power actions require separately verified control access and fresh safety checks. Cost reporting and automation are not available yet.' : 'Connect a cloud account to view its virtual machines. Power controls, cost reporting and automation are not available for these connections yet.'}</Text>
    {error && <Alert color="red" title="Connection needs attention">{error}</Alert>}
    {canManage && awsEnd && <AwsCertificateNotice end={awsEnd} />}
    {canManage && rows.some(row => row.awsSchedule?.status === 'verified') && <Alert color="yellow">Changing cloud access pauses saved active-hours approvals. Running VMs stay as they are and keep billing. Review and save active hours again after changing setup.</Alert>}
    {canManage && <Stack gap="xs">
      <Group grow align="end">{providerOnly ? <Text size="sm">Cloud provider: {providerOnly === 'aws' ? 'AWS' : 'Google Cloud'}</Text> : <Select label="Cloud provider" value={provider} data={[{ value: 'aws', label: 'AWS' }, { value: 'gcp', label: 'Google Cloud' }]} onChange={v => { setProvider(v === 'gcp' ? 'gcp' : 'aws'); setSetup(null); setRotation(null); }} />}<TextInput label="Connection name" value={name} onChange={e => setName(e.currentTarget.value)} maxLength={80} /></Group>
      {provider === 'aws' ? <Group grow><TextInput label="AWS account ID" value={account} onChange={e => setAccount(e.currentTarget.value)} placeholder="12 digits" /><TextInput label="AWS regions" description="Comma-separated regions to include" value={regions} onChange={e => setRegions(e.currentTarget.value)} /></Group> : <Group grow><TextInput label="Google Cloud project ID" value={project} onChange={e => setProject(e.currentTarget.value)} /><TextInput label="Google Cloud project number" value={number} onChange={e => setNumber(e.currentTarget.value)} /></Group>}
      {readiness && !readiness[provider].configured && <Alert color="yellow">{provider === 'aws' ? 'AWS runtime identity' : 'Google Cloud workload identity issuer'} is not configured by the platform administrator.</Alert>}
      <Button w="fit-content" loading={busy} disabled={!readiness?.[provider].configured || !name.trim()} onClick={() => void run(async () => {
        const row = await api.cloudConnections.create({ provider, name, ...(provider === 'aws' ? { accountId: account.trim(), regions: regions.split(',').map(r => r.trim()).filter(Boolean) } : { projectId: project.trim(), projectNumber: number.trim() }) });
        await showSetup(row.id); setName('');
      })}>Prepare cloud connection</Button>
    </Stack>}
    {!canManage && <Text size="sm" c="dimmed">A workspace admin can create or disconnect a cloud connection.</Text>}
    {setup && <Card withBorder><Stack gap="xs"><Text fw={600}>Apply the connection setup in your cloud account</Text>{setup.artifact.instructions.map(i => <Text size="sm" key={i}>{i}</Text>)}<Button w="fit-content" onClick={download}>Download {setup.artifact.filename}</Button><Text size="xs" style={{ overflowWrap: 'anywhere' }}>SHA-256: {setup.artifact.sha256}</Text><Code block mah={220} style={{ overflow: 'auto' }}>{setup.artifact.content}</Code>{!rotation && !setup.purpose && <Button w="fit-content" loading={busy} onClick={() => void run(async () => { const result = await api.cloudConnections.verify(setup.id); setInventory({ id: setup.id, data: result.inventory }); if (result.inventory.complete) setSetup(null); })}>Verify and load inventory</Button>}
      {rotation?.id === setup.id && <Stack gap="xs"><Text fw={600}>Verify a replacement signing key</Text><Text size="sm">Current key: {rotation.metadata.current?.kid ?? 'unbound legacy connection'}. It remains unchanged unless the replacement completes verification.</Text>{!rotation.metadata.available && <Alert color="yellow">The current signing key is unavailable. Apply the complete public key setup before verifying a replacement.</Alert>}<Select label="Replacement signing key" value={rotation.targetKid} data={rotation.metadata.candidates.map(k => ({value:k.kid,label:k.kid}))} onChange={targetKid => setRotation({...rotation,targetKid,applied:false})} /><Checkbox label="I applied this complete public key setup in the customer project" checked={rotation.applied} onChange={e => setRotation({...rotation,applied:e.currentTarget.checked})} /><Button w="fit-content" loading={busy} disabled={!rotation.applied || !rotation.targetKid} onClick={() => void run(async () => { const result = await api.cloudConnections.verifySigningKey(rotation.id,{targetKid:rotation.targetKid!,expectedGeneration:rotation.metadata.generation,jwksDigest:rotation.metadata.jwksDigest}); setInventory({id:rotation.id,data:result.inventory}); setRotation(null);setSetup(null); })}>Verify replacement key</Button></Stack>}
      {setup.purpose === 'power' && controlSetup?.id === setup.id && <Stack gap="xs">
        <Text fw={600}>Verify AWS power access</Text>
        <TextInput label="Verification VM ARN" value={controlSetup.resourceId} onChange={e => setControlSetup({ ...controlSetup, resourceId: e.currentTarget.value })} />
        <Checkbox label="I applied the separate control stack and adopted this VM with the displayed ownership tags" checked={controlSetup.applied} onChange={e => setControlSetup({ ...controlSetup, applied: e.currentTarget.checked })} />
        <Button w="fit-content" loading={busy} disabled={!controlSetup.applied || !controlSetup.resourceId.trim()} onClick={() => void run(async () => {
          await api.cloudConnections.verifyControl(setup.id, { expectedGeneration: controlSetup.generation, resourceId: controlSetup.resourceId.trim(), setupApplied: true });
          setControlSetup(null); setSetup(null);
        })}>Verify power permissions without starting or stopping</Button>
      </Stack>}
      {setup.purpose === 'schedule' && scheduleSetup?.id === setup.id && <Stack gap="xs">
        <Text fw={600}>Verify AWS schedule tag access</Text>
        <TextInput label="Schedule verification VM ARN" maxLength={512} value={scheduleSetup.resourceId} onChange={e => setScheduleSetup({ ...scheduleSetup, resourceId: e.currentTarget.value })} />
        <Checkbox label="I applied the separate schedule stack for this owned VM" checked={scheduleSetup.applied} onChange={e => setScheduleSetup({ ...scheduleSetup, applied: e.currentTarget.checked })} />
        <Button w="fit-content" loading={busy} disabled={!scheduleSetup.applied || !scheduleSetup.resourceId.trim()} onClick={() => void run(async () => {
          await api.cloudConnections.verifySchedule(setup.id, { expectedGeneration: scheduleSetup.generation, resourceId: scheduleSetup.resourceId.trim(), setupApplied: true });
          setScheduleSetup(null); setSetup(null);
        })}>Verify schedule access without changing the VM</Button>
      </Stack>}
    </Stack></Card>}
    {rows.length === 0 ? <Text size="sm" c="dimmed">No AWS or Google Cloud connections yet.</Text> : <Table.ScrollContainer minWidth={620}><Table><Table.Thead><Table.Tr><Table.Th>Connection</Table.Th><Table.Th>Cloud scope</Table.Th><Table.Th>Status</Table.Th><Table.Th>Actions</Table.Th></Table.Tr></Table.Thead><Table.Tbody>{rows.map(row => <Table.Tr key={row.id}><Table.Td>{row.name}<Text size="xs" c="dimmed">{row.provider === 'aws' ? 'AWS' : 'Google Cloud'}</Text></Table.Td><Table.Td>{row.scopeId}</Table.Td><Table.Td><Badge color={row.status === 'connected' ? 'green' : 'gray'}>{row.status}</Badge>{row.errorCode && <Text size="xs" c="red">{row.errorCode}</Text>}{row.signingKey && <Text size="xs" c={row.signingKey.status === 'unavailable' ? 'red' : 'dimmed'}>Signing key: {row.signingKey.kid ?? 'unbound'} ({row.signingKey.status})</Text>}</Table.Td><Table.Td><Group gap="xs">
      {row.status === 'connected' && <Button size="xs" variant="light" disabled={busy} onClick={() => void run(async () => { setInventory(null); setInventory({ id: row.id, data: await api.cloudConnections.inventory(row.id) }); })}>Inventory</Button>}
      {row.status === 'disconnected' && <Text size="xs" c="dimmed">Application access is disabled. Remove this connection's {row.provider === 'aws' ? 'CloudFormation stack' : 'Terraform configuration'} to revoke cloud trust.</Text>}
      {canReadCost && row.provider === 'aws' && row.status === 'connected' && <Button size="xs" variant="light" disabled={busy} onClick={() => setCostConnection(costConnection === row.id ? null : row.id)}>Tagged cost</Button>}
      {row.provider === 'aws' && <Button size="xs" variant="light" disabled={busy} onClick={() => setPowerHistory(powerHistory === row.id ? null : row.id)}>Power requests</Button>}
      {canManage && row.provider === 'aws' && row.status === 'connected' && <>
        <Text size="xs">Power access: {row.awsControl?.status ?? 'not prepared'}</Text>
        <Button size="xs" variant="light" disabled={busy} onClick={() => void run(() => showControl(row))}>Power setup</Button>
        {row.awsControl && row.awsControl.status !== 'revoked' && <Button size="xs" color="red" variant="subtle" disabled={busy} onClick={() => void run(async () => {
          await api.cloudConnections.revokeControl(row.id, { expectedGeneration: row.generation }); setControlSetup(null); if (setup?.id === row.id && setup.purpose === 'power') setSetup(null);
        })}>Revoke power access</Button>}
      </>}
      {canManage && row.provider === 'aws' && row.status === 'connected' && <>
        <Text size="xs">Schedule access: {row.awsSchedule?.status ?? 'not prepared'}</Text>
        {row.awsControl?.status === 'verified' && <Button size="xs" variant="light" disabled={busy} onClick={() => void run(() => showSchedule(row))}>Schedule setup</Button>}
        {row.awsSchedule && row.awsSchedule.status !== 'revoked' && <Button size="xs" color="red" variant="subtle" disabled={busy} onClick={() => void run(async () => {
          await api.cloudConnections.revokeSchedule(row.id, { expectedGeneration: row.generation }); setScheduleSetup(null); if (setup?.id === row.id && setup.purpose === 'schedule') setSetup(null);
        })}>Revoke schedule access</Button>}
      </>}
      {canManage && row.status !== 'disconnected' && <><Button size="xs" variant="light" disabled={busy} onClick={() => void run(() => showSetup(row.id))}>Setup / verify</Button>{row.provider === 'gcp' && <Button size="xs" variant="light" disabled={busy} onClick={() => void run(() => showRotation(row.id))}>Rotate signing key</Button>}<Button size="xs" color="red" variant="subtle" disabled={busy} onClick={() => void run(async () => { await api.cloudConnections.disconnect(row.id); if (inventory?.id === row.id) setInventory(null); if (setup?.id === row.id) setSetup(null); if(rotation?.id === row.id)setRotation(null); })}>Disconnect</Button></>}
    </Group></Table.Td></Table.Tr>)}</Table.Tbody></Table></Table.ScrollContainer>}
    {inventory && <Stack gap="xs"><Text fw={600}>Cloud inventory</Text>{!inventory.data.complete && <Alert color="yellow">Inventory is incomplete. {inventory.data.errors.map(e => `${e.scope}: ${e.code}`).join('; ')}</Alert>}<Text size="xs" c="dimmed">Checked {new Date(inventory.data.asOf).toLocaleString()}</Text>{inventory.data.resources.length === 0 ? <Text>No virtual machines found{inventory.data.complete ? ' in the selected scope.' : ' in the available results.'}</Text> : <Table.ScrollContainer minWidth={520}><Table><Table.Thead><Table.Tr><Table.Th>Name</Table.Th><Table.Th>Location</Table.Th><Table.Th>State</Table.Th><Table.Th>Spot</Table.Th><Table.Th>Actions</Table.Th></Table.Tr></Table.Thead><Table.Tbody>{inventory.data.resources.map(vm => <Table.Tr key={vm.id}><Table.Td>{vm.name}</Table.Td><Table.Td>{vm.location}</Table.Td><Table.Td>{vm.state}</Table.Td><Table.Td>{vm.spot ? 'Yes' : 'No'}</Table.Td><Table.Td><Button size="xs" variant="light" disabled={busy || !rows.some(row => row.id === inventory.id && row.status !== 'disconnected')} onClick={() => void showDetails(inventory.id, vm.id)}>Details</Button></Table.Td></Table.Tr>)}</Table.Tbody></Table></Table.ScrollContainer>}</Stack>}
    {canReadCost && costConnection && rows.find(row => row.id === costConnection && row.status === 'connected') && <CloudCostPanel key={costConnection} connection={rows.find(row => row.id === costConnection)!} canManage={canManage} canQuery={canQueryCost} onChanged={load} />}
    {powerHistory && rows.find(row => row.id === powerHistory) && <CloudPowerRequests connection={rows.find(row => row.id === powerHistory)!} canResolve={canManage} />}
    {details && <Card withBorder role="region" aria-label="Virtual machine details"><Stack gap="xs">
      <Group justify="space-between"><Text fw={600}>Virtual machine details</Text><Group gap="xs">
        <Button size="xs" variant="light" disabled={busy} onClick={() => void showDetails(details.selection.connectionId, details.selection.resourceId)}>Refresh details</Button>
        <Button size="xs" variant="subtle" onClick={closeDetails}>Close details</Button>
      </Group></Group>
      {details.loading && <Text role="status">Loading current VM details…</Text>}
      {details.error && <Alert color="red" title="Could not load VM details" role="alert">{details.error}</Alert>}
      {details.data && <>
        <Table><Table.Tbody>{[
          ['Name', knownFact(details.data.name)], ['State', knownFact(details.data.state)], ['Location', knownFact(details.data.location)],
          ['Machine type', knownFact(details.data.machineType)], ['Provisioning', factLabel(details.data.provisioning)],
          ['Root storage', factLabel(details.data.rootStorage)], ['Local storage', factLabel(details.data.localStorage)],
          ...(details.data.provider === 'aws' ? [
            ['Spot request type', factLabel(details.data.awsPowerFacts?.spotRequestType ?? 'unknown')],
            ['Spot request state', factLabel(details.data.awsPowerFacts?.spotRequestState ?? 'unknown')],
            ['Stop protection', factLabel(details.data.awsPowerFacts?.stopProtection ?? 'unknown')],
          ] : []),
          ['Checked', Number.isFinite(Date.parse(details.data.asOf)) ? new Date(details.data.asOf).toLocaleString() : 'Unknown'],
        ].map(([label, value]) => <Table.Tr key={label}><Table.Th scope="row">{label}</Table.Th><Table.Td>{value}</Table.Td></Table.Tr>)}</Table.Tbody></Table>
        <Text size="sm">Power controls: {details.data.management.power === 'enabled' ? 'Enabled' : 'Not enabled'}. Management eligibility: Not assessed.</Text>
        <Text size="sm" c="dimmed">Spot provisioning and persistent storage do not establish that starting or stopping this VM is safe.</Text>
        {details.data.provider === 'aws' && details.data.management.power === 'enabled' && <Stack gap="xs">
          {(power.blocker || intentBusy) && <Alert color="yellow">A schedule change is pending. Observe its outcome before another power command.</Alert>}
          {power.error && <Alert color="red">{power.error}</Alert>}
          {power.loading && <Text role="status">Checking the power request</Text>}
          {power.pending && <Alert color={['failed', 'outcome-unknown', 'dispatching'].includes(power.pending.status) ? 'yellow' : 'blue'}>
            Power request: {power.pending.status}. {power.pending.code ?? ''}
            <Text size="xs" style={{ overflowWrap: 'anywhere' }}>Request ID: {power.pending.requestId}</Text>
            {['dispatching', 'outcome-unknown'].includes(power.pending.status) && <Text size="sm">An earlier action may still complete. New commands remain blocked; refreshing never sends another power command.</Text>}
            <Button size="xs" variant="light" disabled={power.loading} onClick={() => void refreshPower()}>Refresh power outcome</Button>
            {['failed', 'observed', 'operator-closed'].includes(power.pending.status) && <Text size="sm">Refresh VM details before requesting another action.</Text>}
          </Alert>}
          {canOperate && <>
            <Checkbox label="I understand starting this VM incurs ongoing AWS compute charges" checked={chargesAccepted} onChange={e => setChargesAccepted(e.currentTarget.checked)} disabled={busy || !!power.pending || !!power.blocker || intentBusy} />
            <Group gap="xs">
              <Button size="xs" disabled={busy || power.loading || !!power.error || !!power.pending || !!power.blocker || intentBusy || details.data.state !== 'stopped' || !chargesAccepted} onClick={() => void sendPower('start')}>Check and start VM</Button>
              <Button size="xs" color="orange.8" disabled={busy || power.loading || !!power.error || !!power.pending || !!power.blocker || intentBusy || details.data.state !== 'running'} onClick={() => void sendPower('stop')}>Check and stop VM</Button>
            </Group>
          </>}
        </Stack>}
        {details.data.provider === 'aws' && rows.find(row => row.id === details.selection.connectionId)?.awsSchedule && <CloudSchedulePanel
          key={`${details.selection.connectionId}:${details.selection.generation}:${details.selection.resourceId}`}
          connection={rows.find(row => row.id === details.selection.connectionId)!} resourceId={details.selection.resourceId}
          canOperate={canOperate} canResolve={canManage} onBusyChange={setIntentBusy}
          onSettled={() => { void showDetails(details.selection.connectionId, details.selection.resourceId); }} />}
      </>}
    </Stack></Card>}
  </Stack></Card>;
}
