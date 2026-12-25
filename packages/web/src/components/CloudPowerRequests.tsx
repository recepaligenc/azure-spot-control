import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Button, Card, Checkbox, Group, Stack, Text, Textarea } from '@mantine/core';
import type { CloudConnectionV1, CloudPowerResultV1 } from '@idlezero/contracts';
import { api } from '../api';

/** The durable journal remains visible after control revocation/disconnect; observation never retries a mutation. */
export function CloudPowerRequests({ connection, canResolve }: { connection: CloudConnectionV1; canResolve: boolean }) {
  const [rows, setRows] = useState<CloudPowerResultV1[]>([]), [error, setError] = useState<string | null>(null), [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState<string | null>(null), [reason, setReason] = useState(''), [settled, setSettled] = useState(false);
  const sequence = useRef(0), scope = useRef({ id: connection.id, generation: connection.generation });
  const mounted = useRef(false);
  scope.current = { id: connection.id, generation: connection.generation };
  const load = useCallback(async () => {
    const ticket = ++sequence.current; setBusy(true); setError(null);
    try {
      const items = await api.cloudConnections.powerRequests(connection.id);
      if (ticket !== sequence.current) return;
      if (items.some(r => r.connectionId !== connection.id || !/^[a-f0-9]{32}$/.test(r.requestId))) throw new Error('Power request scope changed');
      setRows(items);
    } catch (e) { if (ticket === sequence.current) setError(e instanceof Error ? e.message : 'Power requests unavailable'); }
    finally { if (ticket === sequence.current) setBusy(false); }
  }, [connection.id]);
  const invalidate = useCallback(() => { mounted.current = false; sequence.current++; }, []);
  useEffect(() => {
    mounted.current = true;
    setRows([]); setSelected(null); setReason(''); setSettled(false); void load();
    return invalidate;
  }, [load, connection.generation, invalidate]);
  const work = async (action: () => Promise<unknown>) => {
    const before = { ...scope.current }; setBusy(true); setError(null);
    try {
      await action();
      if (!mounted.current || scope.current.id !== before.id || scope.current.generation !== before.generation) return;
      setSelected(null); setReason(''); setSettled(false); await load();
    } catch (e) { if (mounted.current && scope.current.id === before.id && scope.current.generation === before.generation) setError(e instanceof Error ? e.message : 'Power request update unavailable'); }
    finally { if (mounted.current && scope.current.id === before.id && scope.current.generation === before.generation) setBusy(false); }
  };
  return <Card withBorder role="region" aria-label="AWS power requests"><Stack gap="xs">
    <Group justify="space-between"><Text fw={600}>AWS power requests</Text><Button size="xs" disabled={busy} onClick={() => void load()}>Reload requests</Button></Group>
    {error && <Alert color="red">{error}</Alert>}
    {connection.status === 'disconnected' && <Text size="sm">Application access is disconnected. Investigate earlier requests in AWS before resolving them here.</Text>}
    {!busy && rows.length === 0 && <Text>No power requests recorded for this connection.</Text>}
    {rows.map(row => <Card withBorder key={row.requestId}><Stack gap="xs">
      <Text size="sm" style={{ overflowWrap: 'anywhere' }}>{row.source === 'schedule' ? 'Scheduled' : 'Manual'} {row.action}: {row.resourceId}</Text>
      <Text size="sm">Status: {row.status}. {row.code ?? ''}</Text>
      <Text size="xs" style={{ overflowWrap: 'anywhere' }}>Request ID: {row.requestId}</Text>
      {row.status === 'operator-closed' && <Text size="sm">Closed by operator attestation. This is not provider completion evidence.</Text>}
      {!['observed', 'failed', 'operator-closed'].includes(row.status) && <Group gap="xs">
        <Button size="xs" variant="light" disabled={busy} onClick={() => void work(() => api.cloudConnections.powerResult(connection.id, row.requestId))}>Observe outcome</Button>
        {canResolve && row.status !== 'preparing' && <Button size="xs" variant="subtle" disabled={busy} onClick={() => { setSelected(row.requestId); setReason(''); setSettled(false); }}>Resolve after AWS investigation</Button>}
      </Group>}
      {canResolve && selected === row.requestId && <Stack gap="xs">
        <Text size="sm">Use this only after confirming in AWS that the earlier request is finished and cannot complete later. New commands remain blocked until then. Closing preserves the request and dispatch history.</Text>
        <Textarea label="Resolution explanation" value={reason} maxLength={500} onChange={e => setReason(e.currentTarget.value)} />
        <Checkbox label="I verified the prior AWS request has settled" checked={settled} onChange={e => setSettled(e.currentTarget.checked)} />
        <Button size="xs" color="orange.8" disabled={busy || !settled || reason.trim().length < 20} onClick={() => void work(() => api.cloudConnections.resolvePower(connection.id, row.requestId, { expectedGeneration: connection.generation, providerSettled: true, reason: reason.trim() }))}>Close with operator attestation</Button>
      </Stack>}
    </Stack></Card>)}
  </Stack></Card>;
}
