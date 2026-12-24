import { useEffect, useState } from 'react';
import { Alert, Button, Card, Group, Loader, Table, Text } from '@mantine/core';
import { StatusBadge } from './StatusBadge';
import { api, type MtMember } from '../api';
import type { SaasRole } from './SaasSidebar';

/**
 * Members & invites. Read-only for auditors; admins can invite. Roles are scoped to an org subtree and
 * re-resolved server-side per request (§5.2) — the UI only shapes what's offered. RBAC-shaped: the invite
 * action is offered to admins only (the real authz is still server-side).
 */
type L = { s: 'loading' } | { s: 'error'; m: string } | { s: 'ok'; rows: MtMember[] };

export function SaasMembers({ role }: { role: SaasRole }) {
  const [l, setL] = useState<L>({ s: 'loading' });
  useEffect(() => {
    let alive = true;
    api.mt.members().then(
      (rows) => { if (alive) setL({ s: 'ok', rows }); },
      (e: unknown) => { if (alive) setL({ s: 'error', m: e instanceof Error ? e.message : 'failed to load members' }); },
    );
    return () => { alive = false; };
  }, []);

  if (l.s === 'loading') return <Group justify="center" p="xl"><Loader aria-label="Loading members" /></Group>;
  if (l.s === 'error') return <Alert color="red" title="Couldn’t load members">{l.m}</Alert>;

  return (
    <>
      {/* Invite shows for admin even on an empty org (so the first member can be added). Disabled until the
          backend invite endpoint exists — an honest design-stage affordance, not a live-but-broken button. */}
      {role === 'admin' ? (
        <Group justify="flex-end" mb="sm">
          <Button size="xs" disabled title="Invites wire with the backend (design-stage)">＋ Invite member</Button>
        </Group>
      ) : null}
      {l.rows.length === 0 ? (
        <Text c="dimmed" ta="center" p="xl">No members yet.</Text>
      ) : (
        <Card withBorder p={0}>
          <Table>
            <Table.Thead>
              <Table.Tr><Table.Th>Member</Table.Th><Table.Th>Scope</Table.Th><Table.Th>Role</Table.Th><Table.Th>Status</Table.Th></Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {l.rows.map((m) => (
                <Table.Tr key={m.id}>
                  <Table.Td>{m.name}</Table.Td>
                  <Table.Td>{m.scope}</Table.Td>
                  <Table.Td>{m.role}</Table.Td>
                  <Table.Td><StatusBadge color={m.status === 'active' ? 'green' : 'violet'}>{m.status}</StatusBadge></Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </Card>
      )}
      <Text size="xs" c="dimmed" mt="xs">Roles are scoped to an org subtree and re-resolved server-side per request.</Text>
    </>
  );
}
