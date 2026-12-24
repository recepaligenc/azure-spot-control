import { useEffect, useState } from 'react';
import { Alert, Card, Group, Loader, SimpleGrid, Stack, Table, Text } from '@mantine/core';
import { api, type MtEviction } from '../api';

/**
 * Eviction & spot advisory (DOMAIN §4). Spot-only — evictions, capacity-blocks and quota-blocks are DISTINCT
 * (never collapsed), and there is no on-demand fallback. Read-only.
 */
type L = { s: 'loading' } | { s: 'error'; m: string } | { s: 'ok'; e: MtEviction };

function Stat({ n, label, color }: { n: number; label: string; color?: string }) {
  return <Card withBorder><Text fz="xl" fw={700} c={color}>{n}</Text><Text size="xs" c="dimmed">{label}</Text></Card>;
}

export function SaasEviction() {
  const [l, setL] = useState<L>({ s: 'loading' });
  useEffect(() => {
    api.mt.eviction().then(
      (e) => setL({ s: 'ok', e }),
      (err: unknown) => setL({ s: 'error', m: err instanceof Error ? err.message : 'failed to load' }),
    );
  }, []);

  if (l.s === 'loading') return <Group justify="center" p="xl"><Loader aria-label="Loading eviction data" /></Group>;
  if (l.s === 'error') return <Alert color="red" title="Couldn’t load eviction data">{l.m}</Alert>;
  const e = l.e;

  return (
    <Stack>
      <Text size="sm" c="dimmed">Spot boxes only — evictions, capacity-blocks and quota-blocks are distinct, and a blocked box never falls back to on-demand.</Text>
      {e.causeCoverage?.provenance === 'legacy' ? <Alert color="gray" title="Unverified historical reports">These reports predate cause verification and are not confirmed evictions.</Alert> : null}
      {e.causeCoverage?.provenance === 'durable' ? <Alert color={e.causeCoverage.coverage === 'retained' ? 'blue' : 'yellow'}
        title={e.causeCoverage.coverage === 'retained' ? 'Confirmed causes' : 'Evidence coverage is incomplete'}>
        {e.causeCoverage.coverage === 'none' ? 'No stop evidence has been published yet. Zero confirmed events does not establish an eviction rate.'
          : `Only confirmed causes are counted. ${e.causeCoverage.provisional} provisional and ${e.causeCoverage.limited} evidence-expired events are excluded; ${e.causeCoverage.pendingGroups} groups are awaiting updates.`}
      </Alert> : null}
      <SimpleGrid cols={{ base: 1, sm: 3 }}>
        <Stat n={e.evictions30d} label={e.causeCoverage?.provenance === 'legacy' ? 'unverified reports / 30d' : e.causeCoverage?.provenance === 'durable' ? 'confirmed evictions / 30d' : 'evictions / 30d'} />
        <Stat n={e.capacityBlockedNow} label="capacity-blocked now" color={e.capacityBlockedNow ? 'red' : undefined} />
        <Stat n={e.quotaBlockedNow} label="quota-blocked — raise quota" color={e.quotaBlockedNow ? 'red' : undefined} />
      </SimpleGrid>
      <Card withBorder p={0}>
        <Table>
          <Table.Thead><Table.Tr><Table.Th>SKU / region</Table.Th><Table.Th>Evictions</Table.Th><Table.Th>Advisory</Table.Th></Table.Tr></Table.Thead>
          <Table.Tbody>
            {e.perSku.map((r) => (
              <Table.Tr key={`${r.sku}-${r.region}`}>
                <Table.Td>{r.sku} · {r.region}</Table.Td>
                <Table.Td>{r.evictions}</Table.Td>
                <Table.Td><Text size="xs" c="dimmed">{r.advisory}</Text></Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      </Card>
    </Stack>
  );
}
