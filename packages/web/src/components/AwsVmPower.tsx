import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Checkbox, Group, Stack, Text } from '@mantine/core';
import type { CloudConnectionV1, CloudPowerPendingV1, CloudPowerResultV1, CloudVmDetailsV1 } from '@idlezero/contracts';
import { api } from '../api';
import { awsPowerBlockedReason, awsSpotRequestSettling } from '../lib/awsPowerEligibility';

const matches = (value: CloudPowerResultV1, connectionId: string, resourceId: string, requestId?: string) =>
  value.connectionId === connectionId && value.resourceId === resourceId && (!requestId || value.requestId === requestId)
  && /^[a-f0-9]{32}$/.test(value.requestId) && Number.isSafeInteger(value.powerVersion) && value.powerVersion >= 0;

/** Mounted by an exact connection/generation/VM/observation key. All writes go through the durable server gate. */
export function AwsVmPower({ connection, vm, canOperate, intentBusy = false, onBusyChange }: { connection: CloudConnectionV1; vm: CloudVmDetailsV1; canOperate: boolean; intentBusy?: boolean; onBusyChange?: (value: boolean) => void }) {
  const reason = awsPowerBlockedReason(connection, vm, canOperate);
  // EC2 state can settle before its persistent Spot request. Keep read-only
  // observation available while preventing a command the provider will refuse.
  const requestSettling = awsSpotRequestSettling(vm);
  const scope = JSON.stringify([connection.id, connection.generation, vm.id, vm.asOf, vm.state, vm.awsPowerFacts?.spotRequestState, canOperate, reason]);
  const current = useRef(scope); current.current = scope;
  const lock = useRef(false);
  const [state, setState] = useState<{ scope: string; loading: boolean; data?: CloudPowerPendingV1; error?: string }>({ scope, loading: true });
  const [accepted, setAccepted] = useState(false);
  useEffect(() => {
    let active = true; setAccepted(false); lock.current = false;
    if (reason) return;
    setState({ scope, loading: true });
    api.cloudConnections.pendingPower(connection.id, vm.id).then(data => {
      if (!Number.isSafeInteger(data.version) || data.version < 0 || (data.pending && !matches(data.pending, connection.id, vm.id))) throw new Error('Power request scope changed. Refresh VM details.');
      if (active) setState({ scope, loading: false, data });
    }).catch(error => { if (active) setState({ scope, loading: false, error: error instanceof Error ? error.message : 'Could not read power status.' }); });
    return () => { active = false; };
  }, [scope, connection.id, vm.id, reason]);
  useEffect(() => () => { current.current = ''; }, []);
  const visible = state.scope === scope ? state : { scope, loading: true };
  const pending = visible.data?.pending;
  useEffect(() => { onBusyChange?.(!reason && (visible.loading || !!pending || !!visible.error)); }, [onBusyChange, reason, visible.loading, pending, visible.error]);
  const disabled = !!reason || requestSettling || intentBusy || visible.loading || !!visible.error || !visible.data || !!pending || !!visible.data.intentBlocker;
  const send = async (action: 'start' | 'stop') => {
    if (disabled || lock.current || (action === 'start' && (!accepted || vm.state !== 'stopped')) || (action === 'stop' && vm.state !== 'running')) return;
    lock.current = true;
    const before = scope, requestId = crypto.randomUUID().replaceAll('-', '');
    const data = visible.data!;
    const preparing: CloudPowerResultV1 = { connectionId: connection.id, resourceId: vm.id, requestId, action, status: 'preparing', code: null, at: new Date().toISOString(), observedState: null, powerVersion: data.version + 1 };
    setState({ scope, loading: true, data: { ...data, pending: preparing } });
    try {
      const result = await api.cloudConnections.power(connection.id, { expectedGeneration: connection.generation, expectedPowerVersion: data.version, resourceId: vm.id, requestId, action, acknowledgeComputeCharges: action === 'start' && accepted });
      if (!matches(result, connection.id, vm.id, requestId) || result.action !== action) throw new Error('Power response scope changed. Observe the original request before any new command.');
      if (current.current === before) setState({ scope, loading: false, data: { version: result.powerVersion, pending: result } });
    } catch (error) {
      if (current.current === before) setState({ scope, loading: false, data: { ...data, pending: { ...preparing, status: 'outcome-unknown' } }, error: error instanceof Error ? error.message : 'Request outcome unknown. Observe before acting again.' });
    } finally { if (current.current === before) lock.current = false; }
  };
  const observe = async () => {
    if (!pending || visible.loading || lock.current) return;
    lock.current = true; const before = scope;
    setState({ ...visible, loading: true, error: undefined });
    try {
      const result = await api.cloudConnections.powerResult(connection.id, pending.requestId);
      if (!matches(result, connection.id, vm.id, pending.requestId) || result.action !== pending.action) throw new Error('Power observation scope changed.');
      if (current.current === before) setState({ scope, loading: false, data: { version: result.powerVersion, pending: result } });
    } catch (error) {
      if (current.current === before) setState({ ...visible, loading: false, error: error instanceof Error ? error.message : 'Could not observe power request.' });
    } finally { if (current.current === before) lock.current = false; }
  };
  return <Stack gap="xs" role="region" aria-label="AWS VM power">
    <Text fw={600}>Power</Text>
    {reason ? <Alert color="blue">{reason}</Alert> : <>
      <Text size="sm">The server checks VM ownership and eligibility before each command.</Text>
      {requestSettling && <Alert color="blue">The AWS Spot request is not ready for this power action. Refresh VM details after AWS finishes updating it.</Alert>}
      {visible.loading && <Text role="status">Checking power request…</Text>}
      {visible.error && <Alert color="yellow">{visible.error}</Alert>}
      {(intentBusy || visible.data?.intentBlocker) && <Alert color="yellow">A schedule change is pending. Observe it before another power command.</Alert>}
      {pending && <Alert color="yellow">
        <Text>Power request: {pending.status}. {pending.code ?? ''}</Text>
        <Text size="xs" style={{ overflowWrap: 'anywhere' }}>Request ID: {pending.requestId}</Text>
        <Text size="sm">New commands remain blocked. Observation never resends the command.</Text>
        <Button variant="light" disabled={visible.loading} onClick={() => void observe()}>Observe power outcome</Button>
        {['observed', 'failed', 'operator-closed'].includes(pending.status) && <Text size="sm">Refresh VM details before another action.</Text>}
      </Alert>}
      <Checkbox label="I understand starting this VM incurs ongoing AWS compute charges" checked={accepted} disabled={disabled} onChange={event => setAccepted(event.currentTarget.checked)} />
      <Group>
        <Button disabled={disabled || vm.state !== 'stopped' || !accepted} onClick={() => void send('start')}>Check and start VM</Button>
        <Button color="orange.8" disabled={disabled || vm.state !== 'running'} onClick={() => void send('stop')}>Check and stop VM</Button>
      </Group>
    </>}
  </Stack>;
}
