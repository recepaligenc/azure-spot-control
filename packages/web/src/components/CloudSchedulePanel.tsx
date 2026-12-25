import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Badge, Button, Card, Checkbox, Group, MultiSelect, Stack, Text, TextInput, Textarea, Title } from '@mantine/core';
import type { CloudConnectionV1, CloudIntentResultV1, CloudScheduleViewV1, CloudScheduleWindowV1 } from '@idlezero/contracts';
import { api, ApiError } from '../api';
const terminal = (status: string) => ['observed', 'failed', 'operator-closed'].includes(status);
const days = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'].map((label, i) => ({ label, value: String(i + 1) }));
const defaults: CloudScheduleWindowV1 = { enabled: false, openUk: '08:00', closeUk: '18:00', days: [1, 2, 3, 4, 5], tz: 'Europe/London' };
const displayedWindow = (data: CloudScheduleViewV1) => ({ ...defaults, ...data.schedule, openUk: data.schedule?.openUk || defaults.openUk,
  closeUk: data.schedule?.closeUk || defaults.closeUk, days: data.schedule?.days.length ? data.schedule.days : defaults.days });

/** One actual VM/connection generation. Saved request IDs are for observation only, never automatic resubmission. */
export function CloudSchedulePanel({ connection, resourceId, canOperate, canResolve, onBusyChange, onSettled }: {
  connection: CloudConnectionV1; resourceId: string; canOperate: boolean; canResolve: boolean;
  onBusyChange: (busy: boolean) => void; onSettled: () => void;
}) {
  const [view, setView] = useState<CloudScheduleViewV1 | null>(null), [window, setWindow] = useState(defaults);
  const [pending, setPending] = useState<CloudIntentResultV1 | null>(null), [error, setError] = useState<string | null>(null);
  const pendingNow = useRef<CloudIntentResultV1 | null>(null);
  const [busy, setBusy] = useState(false), [loading, setLoading] = useState(true), [charges, setCharges] = useState(false);
  const [settled, setSettled] = useState(false), [reason, setReason] = useState('');
  const epoch = useRef(0), callbacks = useRef({ onBusyChange, onSettled }); callbacks.current = { onBusyChange, onSettled };
  const scope = `${connection.id}:${connection.generation}:${connection.awsSchedule?.ownershipTag.value ?? connection.awsControl?.ownershipTag.value ?? 'unprepared'}:${resourceId}`, scopeNow = useRef(scope); scopeNow.current = scope;
  const key = 'cloud-intent:' + scope;
  const editWindow = (value: CloudScheduleWindowV1) => { setWindow(value); setCharges(false); setError(null); };
  useEffect(() => { if (!canOperate) setCharges(false); }, [canOperate]);
  const checkResult = (result: CloudIntentResultV1, requestId: string) => {
    if (result.connectionId !== connection.id || result.resourceId !== resourceId || result.requestId !== requestId) throw new Error('Schedule response scope changed. Keep the original request ID.');
  };
  const load = useCallback(async () => {
    const data = await api.cloudConnections.schedule(connection.id, resourceId);
    if (data.connectionId !== connection.id || data.generation !== connection.generation || data.resourceId !== resourceId
        || !Number.isSafeInteger(data.commandVersion) || data.commandVersion < 0 || (data.revision !== null && !/^[a-f0-9]{64}$/.test(data.revision))) throw new Error('Connection changed. Reopen VM details.'); return data;
  }, [connection.id, connection.generation, resourceId]);
  useEffect(() => {
    const current = ++epoch.current; let saved: CloudIntentResultV1 | null = null;
    setLoading(true); setView(null); setError(null); setCharges(false); setSettled(false); setReason(''); setPending(null); pendingNow.current = null;
    try {
      const raw = sessionStorage.getItem(key);
      if (raw) {
        const value = JSON.parse(raw) as CloudIntentResultV1;
        if (value.connectionId !== connection.id || value.resourceId !== resourceId || !/^[a-f0-9]{32}$/.test(value.requestId)) throw new Error('Invalid saved request reference');
        saved = value; setPending(value); pendingNow.current = value; callbacks.current.onBusyChange(!terminal(value.status));
      }
    } catch { setError('The browser request reference could not be read. Check the server outcome before another change.'); }
    void load().then(data => {
      if (epoch.current !== current) return;
      setView(data); setWindow(displayedWindow(data));
      if (!saved && data.pending) { setPending(data.pending); pendingNow.current = data.pending; try { sessionStorage.setItem(key, JSON.stringify(data.pending)); } catch { setError('Browser request storage is unavailable. The server journal is still retained.'); } }
      callbacks.current.onBusyChange(!!data.blocker || !!saved && !terminal(saved.status) || !!data.pending && !terminal(data.pending.status));
    }).catch(e => { if (epoch.current === current) setError(e instanceof Error ? e.message : 'Could not read active hours'); })
      .finally(() => { if (epoch.current === current) setLoading(false); });
    return () => { epoch.current = current + 1; };
  }, [connection.id, key, load, resourceId]);
  const isCurrent = (token: number, selection: string) => token === epoch.current && selection === scopeNow.current;
  const remember = (value: CloudIntentResultV1 | null, required = false) => {
    try { if (value) sessionStorage.setItem(key, JSON.stringify(value)); else sessionStorage.removeItem(key); }
    catch (error) { if (required) throw error; setError('The browser reference could not be updated. Retain this request ID and observe its server outcome.'); }
    setPending(value); pendingNow.current = value; callbacks.current.onBusyChange(!!value && !terminal(value.status));
  };
  const refresh = async () => {
    const token = epoch.current, selection = scope; setBusy(true); setError(null);
    try {
      const result = pending ? await api.cloudConnections.scheduleResult(connection.id, pending.requestId) : null;
      if (!isCurrent(token, selection)) return;
      if (result) { checkResult(result, pending!.requestId); remember(result); }
      const data = await load(); if (!isCurrent(token, selection)) return; setView(data); setWindow(displayedWindow(data)); setCharges(false);
      if (result && terminal(result.status)) { remember(null); callbacks.current.onBusyChange(!!data.blocker); callbacks.current.onSettled(); }
      else callbacks.current.onBusyChange(!!data.blocker || !!result && !terminal(result.status));
    } catch (e) { if (isCurrent(token, selection)) setError(e instanceof Error ? e.message : 'Outcome unavailable. Keep the request ID; no retry was sent.'); }
    finally { if (isCurrent(token, selection)) setBusy(false); }
  };
  const send = async (kind: 'schedule' | 'resume') => {
    if (!canOperate || !view?.available || !view.revision || busy || pendingNow.current || view.blocker || loading || error || ((kind === 'resume' || window.enabled) && !charges)) return;
    const token = epoch.current, selection = scope, requestId = crypto.randomUUID().replaceAll('-', '');
    const local: CloudIntentResultV1 = { requestId, connectionId: connection.id, resourceId, action: kind === 'schedule' ? 'schedule' : 'override',
      status: 'preparing', code: null, commandVersion: view.commandVersion + 1, intentRevision: null, at: new Date().toISOString() };
    try { remember(local, true); } catch { setError('Browser request storage is unavailable. No request was sent.'); return; }
    setBusy(true); setError(null); setCharges(false);
    const input = { resourceId, requestId, expectedGeneration: connection.generation, expectedCommandVersion: view.commandVersion, expectedRevision: view.revision, acknowledgeComputeCharges: charges };
    try {
      const result = kind === 'schedule' ? await api.cloudConnections.saveSchedule(connection.id, { ...input, schedule: window })
        : await api.cloudConnections.scheduleOverride(connection.id, { ...input, override: 'none' });
      if (!isCurrent(token, selection)) return; checkResult(result, requestId); remember(result);
      if (terminal(result.status)) { const data = await load(); if (!isCurrent(token, selection)) return; setView(data); remember(null); callbacks.current.onSettled(); }
    } catch (e) {
      if (isCurrent(token, selection)) {
        // These controller/DTO rejections happen before the durable command; uncertain server/transport errors retain the ID.
        if (e instanceof ApiError && [400, 401, 403, 404].includes(e.status)) remember(null);
        else remember({ ...local, status: 'outcome-unknown', code: 'response-missing' });
        setError(e instanceof Error ? e.message : 'Response unavailable. Refresh this request; it will not be resent.');
      }
    } finally { if (isCurrent(token, selection)) setBusy(false); }
  };
  const resolve = async () => {
    if (!canResolve || !pending || !settled || reason.trim().length < 20 || busy) return;
    const token = epoch.current, selection = scope; setBusy(true); setError(null);
    try {
      const result = await api.cloudConnections.resolveSchedule(connection.id, pending.requestId, { expectedGeneration: connection.generation, providerSettled: true, reason: reason.trim() });
      if (!isCurrent(token, selection)) return; checkResult(result, pending.requestId); remember(null); callbacks.current.onSettled();
    } catch (e) { if (isCurrent(token, selection)) setError(e instanceof Error ? e.message : 'Resolution unavailable'); }
    finally { if (isCurrent(token, selection)) setBusy(false); }
  };
  const locked = busy || loading || !!pending || !!view?.blocker || !!error;
  return <Card withBorder role="region" aria-label="AWS active hours"><Stack gap="sm">
    <Group justify="space-between"><Title order={4}>AWS active hours</Title><Badge color={view?.authority === 'approved' ? 'green' : 'gray'}>{view?.authority ?? 'Loading'}</Badge></Group>
    {error && <Alert color="red" title="Active hours need attention">{error}</Alert>}
    {loading && <Text role="status">Reading current active hours…</Text>}
    {view && !view.available && <Alert color="yellow">Scheduling is disabled or separate schedule access has not been verified. A workspace admin can review Schedule setup for this connection.</Alert>}
    {view?.available && !view.revision && <Alert color="yellow">Active hours could not be verified ({view.code ?? 'unavailable'}). No automation change can be sent until the saved intent is readable.</Alert>}
    {view?.available && view.revision && view.schedule && <>
      {view.authority !== 'approved' && view.schedule?.enabled && <Alert color="yellow">Hours are saved, but automation is paused. Review and save them with fresh consent to authorize future starts.</Alert>}
      {view.manualOverride !== 'none' && view.manualOverride && <Alert color="blue">Manual choice: {view.manualOverride === 'run' ? 'keep running' : 'keep stopped'}{view.manualOverrideUntil ? ` until ${view.manualOverrideUntil}` : ' until you resume active hours'}.</Alert>}
      <Checkbox label="Use automatic active hours" checked={window.enabled} disabled={!canOperate || locked} onChange={e => editWindow({ ...window, enabled: e.currentTarget.checked })} />
      <Group grow><TextInput type="time" label="Starts at" value={window.openUk ?? ''} disabled={!canOperate || locked || !window.enabled} onChange={e => editWindow({ ...window, openUk: e.currentTarget.value })} /><TextInput type="time" label="Stops at" value={window.closeUk ?? ''} disabled={!canOperate || locked || !window.enabled} onChange={e => editWindow({ ...window, closeUk: e.currentTarget.value })} /></Group>
      <MultiSelect label="Active days" data={days} value={window.days.map(String)} disabled={!canOperate || locked || !window.enabled} onChange={value => editWindow({ ...window, days: value.map(Number) })} />
      <TextInput label="Time zone" description="For example Europe/London or America/New_York; daylight-saving changes follow this zone." value={window.tz} maxLength={64} disabled={!canOperate || locked} onChange={e => editWindow({ ...window, tz: e.currentTarget.value })} />
      <Text size="sm" c="dimmed">Disabling clears saved hours and leaves the VM in its current power state. Stop the VM separately to stop compute charges; disks can still bill. Manual power choices hold until you resume active hours.</Text>
      {canOperate && <><Checkbox label="I allow automatic starts and understand ongoing AWS compute charges" checked={charges} disabled={locked} onChange={e => setCharges(e.currentTarget.checked)} /><Group>
        <Button disabled={locked || !view.revision || (window.enabled && !charges)} onClick={() => void send('schedule')}>Save active hours</Button>
        {view.manualOverride !== 'none' && <Button variant="light" disabled={locked || !charges || !view.schedule?.enabled} onClick={() => void send('resume')}>Resume active hours</Button>}
      </Group></>}
    </>}
    {view?.blocker && !pending && <Alert color="yellow">A {view.blocker.action} request is still pending. Observe that request before changing active hours.</Alert>}
    {pending && <Alert color={['outcome-unknown', 'dispatching'].includes(pending.status) ? 'yellow' : 'blue'} title={`Schedule request: ${pending.status}`}>
      <Text size="sm" style={{ overflowWrap: 'anywhere' }}>Request ID: {pending.requestId}</Text>
      <Text size="sm">An earlier write may still finish. New commands are blocked. Refresh only reads its outcome; it never sends another change.</Text>
      <Button variant="light" size="xs" disabled={busy} onClick={() => void refresh()}>Refresh schedule outcome</Button>
      {canResolve && ['outcome-unknown', 'dispatching'].includes(pending.status) && <Stack gap="xs" mt="sm">
        <Text size="sm">Only after independently confirming the AWS request has settled, an admin can release its lock. This does not prove the old write succeeded or resume automation.</Text>
        <Checkbox label="I confirmed the earlier AWS write has fully settled" checked={settled} onChange={e => setSettled(e.currentTarget.checked)} />
        <Textarea label="Resolution explanation" value={reason} maxLength={500} onChange={e => setReason(e.currentTarget.value)} />
        <Button color="orange.8" disabled={!settled || reason.trim().length < 20 || busy} onClick={() => void resolve()}>Record admin resolution</Button>
      </Stack>}
    </Alert>}
    <Button size="xs" variant="subtle" w="fit-content" disabled={busy || loading} onClick={() => void refresh()}>Refresh active hours</Button>
  </Stack></Card>;
}
