import { useEffect, useState } from 'react';
import { Alert, Card, Group, Loader, Table, Text } from '@mantine/core';
import { api, type MtActivityEntry } from '../api';
import { auditLabel } from '../lib/auditLabels';
import { WhenAgo } from './WhenAgo';

/** Activity log (oversight) — wired to the REAL org activity feed (GET /mt/activity, MtSaasFeedModule). Read-only;
 *  exposed to admin/auditor only in the sidebar (matches the backend oversight gate). */
type L = { s: 'loading' } | { s: 'error'; m: string } | { s: 'ok'; rows: MtActivityEntry[] };

export function SaasActivity() {
  const [l, setL] = useState<L>({ s: 'loading' });
  useEffect(() => {
    let alive = true;
    api.mt.activity().then(
      (rows) => { if (alive) setL({ s: 'ok', rows }); },
      (e: unknown) => { if (alive) setL({ s: 'error', m: e instanceof Error ? e.message : 'failed to load' }); },
    );
    return () => { alive = false; };
  }, []);

  if (l.s === 'loading') return <Group justify="center" p="xl"><Loader aria-label="Loading activity" /></Group>;
  if (l.s === 'error') return <Alert color="red" title="Couldn’t load activity">{l.m}</Alert>;
  if (l.rows.length === 0) return <Text c="dimmed" ta="center" p="xl">No activity.</Text>;

  return (
    <Card withBorder p={0}>
      <Table aria-label="Activity log">
        <Table.Thead><Table.Tr><Table.Th>When</Table.Th><Table.Th>Actor</Table.Th><Table.Th>Action</Table.Th><Table.Th>Target</Table.Th></Table.Tr></Table.Thead>
        <Table.Tbody>
          {l.rows.map((r) => (
            <Table.Tr key={r.id}>
              <Table.Td><WhenAgo iso={r.at} /></Table.Td><Table.Td>{r.actor}</Table.Td><Table.Td title={r.action}>{auditLabel(r.action)}</Table.Td><Table.Td>{r.target}</Table.Td>
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
    </Card>
  );
}
