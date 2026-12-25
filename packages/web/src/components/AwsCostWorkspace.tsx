import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Select, Stack, Text } from '@mantine/core';
import type { CloudConnectionV1 } from '@idlezero/contracts';
import { api } from '../api';
import { CloudCostPanel } from './CloudCostPanel';

/** Navigation reads only persisted cost; the existing panel gates every priced query with explicit consent. */
export function AwsCostWorkspace({ canManage, canQuery }: { canManage: boolean; canQuery: boolean }) {
  const [connections, setConnections] = useState<CloudConnectionV1[] | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(false), sequence = useRef(0);
  const load = useCallback(async () => {
    const ticket = ++sequence.current;
    try {
      const data = await api.cloudConnections.list();
      if (mounted.current && sequence.current === ticket) {
        setConnections(data.filter(row => row.provider === 'aws' && row.status === 'connected')); setError(null);
      }
    } catch (cause) {
      if (mounted.current && sequence.current === ticket) { setConnections(null); setError(cause instanceof Error ? cause.message : 'Could not load AWS connections.'); }
    }
  }, []);
  useEffect(() => { mounted.current = true; void load(); return () => { mounted.current = false; }; }, [load]);
  const connection = connections?.find(row => row.id === selected) ?? (!selected ? connections?.[0] : undefined);
  return <Stack>
    <Text>Saved tagged costs. Opening this page does not query AWS billing.</Text>
    {error ? <Alert color="red">{error}</Alert> : !connections ? <Text role="status">Loading AWS connections…</Text> : <>
      <Select label="AWS billing connection" value={connection?.id ?? null} allowDeselect={false}
        data={connections.map(row => ({ value: row.id, label: `${row.name} (${row.scopeId})` }))} onChange={setSelected} />
      {connection ? <CloudCostPanel key={`${connection.id}:${connection.generation}`} connection={connection} canManage={canManage} canQuery={canQuery} onChanged={load} /> : <Alert color="yellow">No connected AWS billing scope is selected. A workspace admin can connect an account in Cloud accounts.</Alert>}
    </>}
  </Stack>;
}
