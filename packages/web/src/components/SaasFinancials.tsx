import { useEffect, useState } from 'react';
import { Alert, Card, Group, Loader, Table, Text } from '@mantine/core';
import { StatusBadge } from './StatusBadge';
import { api, type MtFinanceRow } from '../api';
import { formatMoney } from '../lib/money';
import { debugLog } from '../lib/debug';

/**
 * Account financials — the Cost section's "By account" tab (UI redesign wave 5): per account, this org's billed spend
 * and the part of it this product manages. Honest about access (forbidden = '—', never $0).
 */
type L = { s: 'loading' } | { s: 'error'; m: string } | { s: 'ok'; rows: MtFinanceRow[] };
const ACCESS: Record<MtFinanceRow['access'], { color: string; label: string }> = {
  ok: { color: 'green', label: 'Cost reader OK' }, forbidden: { color: 'red', label: 'forbidden' }, unavailable: { color: 'yellow', label: 'unavailable' },
  // the cost API rejected the subscription/credential (unsupported offer / tenant mismatch) — a role grant won't fix it
  unauthorized: { color: 'yellow', label: 'rejected — not a role issue' },
};
const CCOLOR: Record<MtFinanceRow['cloud'], string> = { azure: 'blue', aws: 'orange', gcp: 'green' };

export function SaasFinancials() {
  const [l, setL] = useState<L>({ s: 'loading' });
  useEffect(() => {
    debugLog('cost.by-account.read.start');
    api.mt.financials().then(
      (rows) => { debugLog('cost.by-account.read.end', { outcome: 'ok', count: rows.length }); setL({ s: 'ok', rows }); },
      (e: unknown) => { debugLog('cost.by-account.read.end', { outcome: 'error' }); setL({ s: 'error', m: e instanceof Error ? e.message : 'failed to load' }); },
    );
  }, []);

  if (l.s === 'loading') return <Group justify="center" p="xl"><Loader aria-label="Loading financials" /></Group>;
  if (l.s === 'error') return <Alert color="red" title="Couldn’t load financials">{l.m}</Alert>;
  if (l.rows.length === 0) return <Text c="dimmed" ta="center" p="xl">No connected accounts.</Text>;

  return (
    <Card withBorder p={0}>
      <Table>
        <Table.Thead><Table.Tr><Table.Th>Account</Table.Th><Table.Th>Org total (this month, billed)</Table.Th><Table.Th>The part we manage (billed)</Table.Th><Table.Th>Access</Table.Th></Table.Tr></Table.Thead>
        <Table.Tbody>
          {l.rows.map((r) => {
            const a = ACCESS[r.access];
            return (
              <Table.Tr key={r.account}>
                <Table.Td><Group gap="xs"><StatusBadge color={CCOLOR[r.cloud]}>{r.cloud}</StatusBadge>{r.account}</Group></Table.Td>
                <Table.Td>{formatMoney(r.wholeSubMtdUsd, r.currency)}</Table.Td>
                <Table.Td>{formatMoney(r.managedSliceUsd, r.currency)}</Table.Td>
                <Table.Td><StatusBadge color={a.color}>{a.label}</StatusBadge></Table.Td>
              </Table.Tr>
            );
          })}
        </Table.Tbody>
      </Table>
      <Text size="xs" c="dimmed" p="sm">
        “Org total” is THIS org’s billed spend in the account this month (scoped to your organization’s owner tag) — the
        whole-subscription figure is withheld on shared subscriptions so another tenant’s spend never leaks in. “The part
        we manage” narrows further to the resources we actively manage. Billed actuals lag ~2 days; a blocked read shows the access reason
        (forbidden / rejected / unavailable), never $0.
      </Text>
    </Card>
  );
}
