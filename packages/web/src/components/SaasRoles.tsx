import { Card, Table } from '@mantine/core';

/**
 * Roles & RBAC reference — what each role can do. Static documentation of the role model (the sidebar a user
 * sees is derived from this same model via `navForRole`). The authoritative enforcement is server-side per
 * membership (§5.2); this screen just explains the surface.
 */
interface Row { cap: string; admin: string; operator: string; finops: string; auditor: string }
// Mirrors `navForRole` exactly (the single source of the role→surface mapping) — keep in sync.
const CAPS: Row[] = [
  { cap: 'View boxes & status', admin: '✓', operator: '✓', finops: '✓', auditor: '✓' },
  { cap: 'Start / stop / wake boxes', admin: '✓', operator: '✓', finops: '—', auditor: '—' },
  { cap: 'Create / delete boxes', admin: '✓', operator: '✓', finops: '—', auditor: '—' },
  { cap: 'Cost & financials', admin: '✓', operator: '—', finops: '✓', auditor: 'view' },
  { cap: 'Edit budgets', admin: '✓', operator: '—', finops: '✓', auditor: '—' },
  { cap: 'Members', admin: '✓', operator: '—', finops: '—', auditor: 'view' },
  { cap: 'Billing & seats', admin: '✓', operator: '—', finops: '✓', auditor: 'view' },
  { cap: 'Activity log (oversight)', admin: '✓', operator: '—', finops: '—', auditor: '✓' },
];

export function SaasRoles() {
  return (
    <Card withBorder p={0}>
      <Table>
        <Table.Thead>
          <Table.Tr>
            <Table.Th>Capability</Table.Th><Table.Th>Admin</Table.Th><Table.Th>Operator</Table.Th><Table.Th>FinOps</Table.Th><Table.Th>Auditor</Table.Th>
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {CAPS.map((c) => (
            <Table.Tr key={c.cap}>
              <Table.Td>{c.cap}</Table.Td>
              <Table.Td>{c.admin}</Table.Td>
              <Table.Td>{c.operator}</Table.Td>
              <Table.Td>{c.finops}</Table.Td>
              <Table.Td>{c.auditor}</Table.Td>
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
    </Card>
  );
}
