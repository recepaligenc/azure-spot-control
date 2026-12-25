import { useEffect, useState } from 'react';
import { Alert, Card, Group, Loader, Stack, Text } from '@mantine/core';
import type { ConnectorComponentKind, MtConnectorHealthV1 } from '@idlezero/contracts';
import { StatusBadge } from './StatusBadge';
import { api } from '../api';

/**
 * Connector & agent health (DOMAIN §10) — "is wake/power/events trustworthy right now?". Read-only. Renders the
 * server's `GET /v1/mt/connector` view as one row per reported component: what it is, its status, and the server's
 * human-safe detail (plain text). A not-yet-deployed part says so; it is never shown as healthy.
 */
type L = { s: 'loading' } | { s: 'error'; m: string } | { s: 'ok'; h: MtConnectorHealthV1 };
const LABEL: Record<ConnectorComponentKind, string> = {
  connector: 'Connector', activator: 'Activator', agent: 'In-VM agent', 'event-pipeline': 'Event pipeline',
  role: 'Account credential', worker: 'Reconcile worker',
};
const COLOR: Record<string, string> = { healthy: 'green', degraded: 'yellow', down: 'red' };

export function SaasConnector() {
  const [l, setL] = useState<L>({ s: 'loading' });
  useEffect(() => {
    api.mt.connector().then(
      (h) => setL({ s: 'ok', h }),
      (e: unknown) => setL({ s: 'error', m: e instanceof Error ? e.message : 'failed to load' }),
    );
  }, []);

  if (l.s === 'loading') return <Group justify="center" p="xl"><Loader aria-label="Loading connector health" /></Group>;
  if (l.s === 'error') return <Alert color="red" title="Couldn’t load connector health">{l.m}</Alert>;
  const h = l.h;

  return (
    <Card withBorder>
      <Stack gap="sm">
        {h.components.length === 0
          ? <Text c="dimmed">No connector components reported yet</Text>
          : h.components.map((c) => (
            <Group key={c.kind} justify="space-between" wrap="nowrap" align="flex-start">
              <Text size="sm" fw={600}>{LABEL[c.kind] ?? c.kind}</Text>
              <Stack gap={2} align="flex-end">
                <StatusBadge color={COLOR[c.status] ?? 'gray'}>{c.status}</StatusBadge>
                <Text size="xs" c="dimmed" ta="right">{c.detail}</Text>
              </Stack>
            </Group>
          ))}
        <Text size="xs" c="dimmed">as of {new Date(h.asOf).toLocaleTimeString()}</Text>
      </Stack>
    </Card>
  );
}
