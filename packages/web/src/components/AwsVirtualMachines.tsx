import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Button, Card, Group, Select, SimpleGrid, Stack, Table, Tabs, Text } from '@mantine/core';
import type { CloudConnectionV1, CloudInventoryV1, CloudVmDetailsV1 } from '@idlezero/contracts';
import { api } from '../api';
import { awsVmDetailId, connectionRead } from '../lib/awsConnectionRead';
import { awsPowerBlockedReason, awsSpotRequestSettling } from '../lib/awsPowerEligibility';
import { debugLog } from '../lib/debug';
import { StatusBadge } from './StatusBadge';

const AwsVmPower = lazy(() => import('./AwsVmPower').then(module => ({ default: module.AwsVmPower })));

const AwsVmSchedule = lazy(() => import('./AwsVmSchedule').then(module => ({ default: module.AwsVmSchedule })));

type Selection = { connectionId: string; resourceId: string };
function selectionFrom(id: string | null): Selection | null {
  try {
    const value: unknown = JSON.parse(id ?? 'null');
    if (value && typeof value === 'object' && 'connectionId' in value && 'resourceId' in value
      && typeof value.connectionId === 'string' && typeof value.resourceId === 'string') return value as Selection;
  } catch { /* An invalid bookmark must not issue a provider request. */ }
  return null;
}
const message = (error: unknown) => error instanceof Error ? error.message : 'AWS read request failed.';

/** Scoped inventory and fresh details; power actions use the separate durable-gated component. */
export function AwsVirtualMachines({ detailId, onSelect, canOperate = false, canResolve = false }: { detailId: string | null; onSelect: (id: string | null) => void; canOperate?: boolean; canResolve?: boolean }) {
  const selection = selectionFrom(detailId);
  const selectionToken = useMemo(() => ({ detailId }), [detailId]);
  const [connections, setConnections] = useState<CloudConnectionV1[] | null>(null);
  const [connectionId, setConnectionId] = useState(selection?.connectionId ?? '');
  const [revision, setRevision] = useState(0);
  const [intentState, setIntentState] = useState({ scope: '', value: false }), [powerState, setPowerState] = useState({ scope: '', value: false });
  const [listError, setListError] = useState<string | null>(null);
  const [inventory, setInventory] = useState<{ key: string; data?: CloudInventoryV1; error?: string } | null>(null);
  const [detail, setDetail] = useState<{ key: string; selection: { detailId: string | null }; data?: CloudVmDetailsV1; error?: string } | null>(null);
  useEffect(() => {
    let active = true;
    api.cloudConnections.list().then(rows => {
      if (active) setConnections(rows.filter(row => row.provider === 'aws' && row.status === 'connected'));
    }).catch(error => { if (active) setListError(message(error)); });
    return () => { active = false; };
  }, []);
  const selectedConnectionId = selection?.connectionId ?? connectionId;
  const connection = connections?.find(row => row.id === selectedConnectionId)
    ?? (!selectedConnectionId ? connections?.[0] : undefined);
  const key = connection ? `${connection.id}:${connection.generation}:${revision}` : '';
  useEffect(() => {
    if (!connection || detailId) return;
    let active = true;
    connectionRead(connection.id, () => active, () => api.cloudConnections.inventory(connection.id)).then(data => {
      if (active && data) setInventory({ key, data });
    }).catch(error => { if (active) setInventory({ key, error: message(error) }); });
    return () => { active = false; };
  }, [connection, key, detailId]);
  const resourceId = selection?.resourceId;
  const busyScope = JSON.stringify([key, resourceId]);
  const intentBusy = intentState.scope === busyScope && intentState.value, powerBusy = powerState.scope === busyScope && powerState.value;
  const setIntentBusy = useCallback((value: boolean) => setIntentState(old => old.scope === busyScope && old.value === value ? old : { scope: busyScope, value }), [busyScope]);
  const setPowerBusy = useCallback((value: boolean) => setPowerState(old => old.scope === busyScope && old.value === value ? old : { scope: busyScope, value }), [busyScope]);
  const detailKey = resourceId ? JSON.stringify([key, resourceId]) : '';
  useEffect(() => {
    if (!connection || !resourceId) return;
    let active = true;
    connectionRead(connection.id, () => active, () => api.cloudConnections.vm(connection.id, resourceId)).then(data => {
      if (!active || !data) return;
      if (data.connectionId !== connection.id || data.generation !== connection.generation || data.provider !== 'aws' || data.id !== resourceId) {
        throw new Error('The connection or VM changed. Reload the VM list.');
      }
      if (active) setDetail({ key: detailKey, selection: selectionToken, data });
    }).catch(error => { if (active) setDetail({ key: detailKey, selection: selectionToken, error: message(error) }); });
    return () => { active = false; };
  }, [connection, resourceId, detailKey, selectionToken]);
  const currentDetail = detail?.key === detailKey && detail.selection === selectionToken ? detail : null;
  const vm = currentDetail?.data;
  const currentInventory = inventory?.key === key ? inventory : null;
  if (listError) return <Alert color="red">{listError}</Alert>;
  if (!connections) return <Text role="status">Loading AWS connections…</Text>;
  if (detailId && !selection) return <Alert color="yellow">Invalid VM link. <Button onClick={() => onSelect(null)}>Back to VM list</Button></Alert>;
  // An open VM is its own page, as the Azure machine detail (Mock 2): no inventory intro, connection picker or region line
  // above it. "Back to VM list" returns to the merged machines list.
  if (selection && connection) {
    const back = () => { setConnectionId(connection.id); onSelect(null); };
    return <Stack>
      <Group justify="flex-end"><Button variant="light" size="xs" loading={!currentDetail} onClick={() => setRevision(value => value + 1)}>Refresh AWS data</Button></Group>
      {currentDetail?.error ? <Stack><Button variant="subtle" w="fit-content" onClick={back}>Back to VM list</Button><Alert color="red">{currentDetail.error}</Alert></Stack>
        : !vm ? <Stack><Button variant="subtle" w="fit-content" onClick={back}>Back to VM list</Button><Text role="status">Loading VM details…</Text></Stack>
          : <AwsVmDetail connection={connection} vm={vm} canOperate={canOperate} canResolve={canResolve} intentBusy={intentBusy} powerBusy={powerBusy}
            setPowerBusy={setPowerBusy} setIntentBusy={setIntentBusy} onSettled={() => setRevision(value => value + 1)} onBack={back} />}
    </Stack>;
  }
  return <Stack>
    <Text c="dimmed">AWS inventory. Open a VM to see its management eligibility.</Text>
    <Select label="AWS connection" value={connection?.id ?? null} data={connections.map(row => ({ value: row.id, label: `${row.name} (${row.scopeId})` }))}
      onChange={value => { onSelect(null); setConnectionId(value ?? ''); }} allowDeselect={false} />
    {!connection ? <Alert color="yellow">{selectedConnectionId ? 'This AWS connection is unavailable in the current organization or is not connected.' : 'No connected AWS accounts. Use Cloud accounts to connect.'}</Alert> : <>
      <Group><Text>Regions: {connection.regions.join(', ')}</Text><Button variant="light" loading={selection ? !currentDetail : inventory?.key !== key} onClick={() => setRevision(value => value + 1)}>Refresh AWS data</Button></Group>
      {selection ? <Card withBorder>
        {currentDetail?.error ? <Stack><Button variant="subtle" w="fit-content" onClick={() => { setConnectionId(connection.id); onSelect(null); }}>Back to VM list</Button><Alert color="red">{currentDetail.error}</Alert></Stack>
          : !vm ? <Stack><Button variant="subtle" w="fit-content" onClick={() => { setConnectionId(connection.id); onSelect(null); }}>Back to VM list</Button><Text role="status">Loading VM details…</Text></Stack>
            : <AwsVmDetail connection={connection} vm={vm} canOperate={canOperate} canResolve={canResolve} intentBusy={intentBusy} powerBusy={powerBusy}
              setPowerBusy={setPowerBusy} setIntentBusy={setIntentBusy} onSettled={() => setRevision(value => value + 1)}
              onBack={() => { setConnectionId(connection.id); onSelect(null); }} />}
      </Card> : !currentInventory ? <Text role="status">Loading AWS VMs…</Text> : currentInventory.error ? <Alert color="red">{currentInventory.error}</Alert> : currentInventory.data && <>
        {!currentInventory.data.complete && <Alert color="yellow">Inventory is incomplete. Some regions could not be read: {currentInventory.data.errors.map(error => `${error.scope}: ${error.code}`).join('; ')}</Alert>}
        <Text size="sm">Observed: {currentInventory.data.asOf}</Text>
        {currentInventory.data.resources.length === 0 ? <Text>No AWS VMs found in the readable regions.</Text> : <Table.ScrollContainer minWidth={560}><Table><Table.Thead><Table.Tr><Table.Th>VM</Table.Th><Table.Th>Region</Table.Th><Table.Th>State</Table.Th><Table.Th>Provisioning</Table.Th></Table.Tr></Table.Thead><Table.Tbody>
          {currentInventory.data.resources.map(resource => <Table.Tr key={resource.id}><Table.Td><Button variant="subtle" onClick={() => onSelect(awsVmDetailId(connection.id, resource.id))}>{resource.name}</Button></Table.Td><Table.Td>{resource.location}</Table.Td><Table.Td>{resource.state}</Table.Td><Table.Td>{resource.spot ? 'Spot' : 'OnDemand'}</Table.Td></Table.Tr>)}
        </Table.Tbody></Table></Table.ScrollContainer>}
      </>}
    </>}
  </Stack>;
}

const purchaseLabel = (p: CloudVmDetailsV1['provisioning']) => p === 'spot' ? 'Spot' : p === 'regular' ? 'On-demand' : String(p);
const stateColor = (state: string) => state === 'running' ? 'green' : state === 'stopped' ? 'gray' : state === 'pending' || state === 'stopping' ? 'violet' : 'gray';

/**
 * WHY the AWS VM is in its state, from the detail read alone (no other read). AWS shows inventory, power, schedule and
 * tagged cost only (BUILD-PLAN criterion 5, Codex B8): nothing here speaks of idle sleep or eviction. PURE (tests).
 */
export function awsWhyLine(vm: CloudVmDetailsV1): string {
  const observed = `AWS reported it ${vm.state} when it was read (${vm.asOf}).`;
  if (vm.provisioning === 'regular') return `${observed} It is an on-demand VM, so the app only lists it: it does not start, stop or schedule it.`;
  if (vm.provisioning !== 'spot') return `${observed} Its purchase type could not be read, so the app does not start, stop or schedule it.`;
  if (vm.awsPowerFacts?.spotRequestType === 'persistent' && awsSpotRequestSettling(vm) && (vm.state === 'running' || vm.state === 'stopped')) {
    return `${observed} AWS is still updating its Spot request, so a power action waits until that settles.`;
  }
  if (vm.state === 'stopped') return `${observed} Compute is off; its root volume${vm.rootStorage === 'persistent' ? ' is kept and still bills' : ' may still bill'}.`;
  if (vm.state === 'running') return `${observed} Compute and storage are billing.`;
  return observed;
}

/**
 * The AWS VM detail in Mock 2's shape (UI-P1-003-W4): a header (back, name, AWS, state, region · type · purchase, and the
 * primary power action when eligible), a "Why is it in this state?" line on the Overview, and only the tabs AWS supports:
 * Overview (facts, cost, the power controls) and Schedule. No idle sleep, eviction, Spot, data/delete or clone here.
 * The header action does not send anything: it brings the power controls into view, where the charge acknowledgement
 * and every check of AwsVmPower still apply. Both tab panels stay mounted, so the reads they make are unchanged.
 */
function AwsVmDetail({ connection, vm, canOperate, canResolve, intentBusy, powerBusy, setPowerBusy, setIntentBusy, onSettled, onBack }: {
  connection: CloudConnectionV1; vm: CloudVmDetailsV1; canOperate: boolean; canResolve: boolean; intentBusy: boolean; powerBusy: boolean;
  setPowerBusy: (value: boolean) => void; setIntentBusy: (value: boolean) => void; onSettled: () => void; onBack: () => void;
}) {
  const [tab, setTab] = useState<'overview' | 'schedule'>('overview');
  const powerRef = useRef<HTMLDivElement>(null);
  useEffect(() => { debugLog('aws-vm-detail.loaded', { connectionId: connection.id, resourceId: vm.id }); }, [connection.id, vm.id]);
  const eligible = !awsPowerBlockedReason(connection, vm, canOperate) && !awsSpotRequestSettling(vm);
  const primary = eligible && vm.state === 'stopped' ? 'Start…' : eligible && vm.state === 'running' ? 'Stop…' : null;
  const goToPower = () => {
    debugLog('aws-vm-detail.power', { connectionId: connection.id, resourceId: vm.id, action: primary });
    setTab('overview');
    requestAnimationFrame(() => {
      powerRef.current?.scrollIntoView?.({ block: 'center' });
      powerRef.current?.querySelector<HTMLElement>('input:not(:disabled), button:not(:disabled)')?.focus();
    });
  };
  return <Stack>
    <Stack gap={4}>
      <Group justify="space-between" wrap="wrap" gap="sm">
        <Group gap="sm" wrap="wrap">
          <Button variant="subtle" size="xs" onClick={onBack}>Back to VM list</Button>
          <Text component="h2" fw={700} fz="lg" m={0}>{vm.name}</Text>
          <StatusBadge color="orange">AWS</StatusBadge>
          <StatusBadge color={stateColor(vm.state)}>{vm.state}</StatusBadge>
        </Group>
        {primary ? <Button size="xs" onClick={goToPower} aria-description="Opens the power controls; nothing is sent until you confirm there">{primary}</Button> : null}
      </Group>
      <Text size="xs" c="dimmed">{vm.location} · {vm.machineType ?? 'type unknown'} · {purchaseLabel(vm.provisioning)}</Text>
    </Stack>
    {tab === 'overview' ? (
      <Card withBorder bg="var(--mantine-color-gray-0)" component="section" aria-label="Why is it in this state?">
        <Text fw={700} size="sm" mb={4}>Why is it in this state?</Text>
        <Text size="sm" data-testid="aws-why-line">{awsWhyLine(vm)}</Text>
      </Card>
    ) : null}
    <Tabs value={tab} keepMounted onChange={(v) => { if (!v) return; debugLog('aws-vm-detail.tab', { connectionId: connection.id, resourceId: vm.id, tab: v }); setTab(v as 'overview' | 'schedule'); }}>
      <Tabs.List>
        <Tabs.Tab value="overview">Overview</Tabs.Tab>
        <Tabs.Tab value="schedule">Schedule</Tabs.Tab>
      </Tabs.List>
      <Tabs.Panel value="overview" pt="md">
        <Stack>
          <SimpleGrid cols={{ base: 1, sm: 2 }}>
            <Card withBorder component="section" aria-label="Facts">
              <Stack gap={4}>
                <Text style={{ overflowWrap: 'anywhere' }} size="sm">{vm.id}</Text>
                <Text>State: {vm.state} · Region: {vm.location}</Text>
                <Text>Machine type: {vm.machineType ?? 'Unknown'}</Text>
                <Text>Provisioning: {vm.provisioning === 'regular' ? 'OnDemand' : vm.provisioning}</Text>
                <Text>Root storage: {vm.rootStorage} · Local storage: {vm.localStorage}</Text>
                <Text size="sm">Observed: {vm.asOf}</Text>
              </Stack>
            </Card>
            <Card withBorder component="section" aria-label="Cost">
              <Text size="sm" c="dimmed">This month</Text>
              <Text fw={700} fz="xl">—</Text>
              <Text size="xs" c="dimmed">AWS tagged cost is per account, on the Cost page; it is not read for a single VM.{vm.state === 'stopped' ? ' A stopped VM is not free: its root volume keeps billing.' : ''}</Text>
            </Card>
          </SimpleGrid>
          <Alert color="blue">{vm.provisioning === 'regular' ? 'OnDemand VM: Spot power and scheduling are not supported. This VM is read-only.' : 'Spot status alone does not prove power/scheduling eligibility.'}</Alert>
          <div ref={powerRef}>
            <Suspense fallback={<Text role="status">Loading power controls…</Text>}><AwsVmPower key={JSON.stringify([connection.id, connection.generation, vm.id, vm.asOf, canOperate])} connection={connection} vm={vm} canOperate={canOperate} intentBusy={intentBusy} onBusyChange={setPowerBusy} /></Suspense>
          </div>
        </Stack>
      </Tabs.Panel>
      <Tabs.Panel value="schedule" pt="md">
        <Suspense fallback={<Text role="status">Loading active hours…</Text>}><AwsVmSchedule key={JSON.stringify([connection.id, connection.generation, vm.id, vm.asOf])} connection={connection} vm={vm} canOperate={canOperate} canResolve={canResolve} powerBusy={powerBusy} onBusyChange={setIntentBusy} onSettled={onSettled} /></Suspense>
      </Tabs.Panel>
    </Tabs>
  </Stack>;
}
