import { useEffect, useState } from 'react';
import { Alert, Button, Card, Group, Select, Stack, Table, Text } from '@mantine/core';
import { StatusBadge } from './StatusBadge';
import { api, type DiscoveredVmV1, type MtAccount, type ObservedStateV1 } from '../api';
import { debugLog } from '../lib/debug';
import { ALERT_A11Y } from './alert-a11y';

/**
 * BEYOND-SPOT C2 — READ-ONLY cost tracking of an EXISTING VM the org already owns. The control plane NEVER powers,
 * schedules, tags, or mutates an observed VM; it only reads its cost. Observation is unlocked per account by
 * declaring the account's subscription EXCLUSIVE (dedicated to this org) — a trust-sensitive, org-admin action.
 *
 * UI redesign wave 5: the observed VMs are rows of the one Existing machines page (`SaasGovernance`); this module keeps
 * the observe-specific parts that page uses — the state labels and the admin's "observe a machine" flow.
 */
export const OBSERVED_STATE: Record<ObservedStateV1, { color: string; label: string }> = {
  'observed-active': { color: 'green', label: 'Tracking' },
  'observed-not-found': { color: 'yellow', label: 'VM gone — finalized' },
  'observed-forbidden': { color: 'red', label: 'Lost read access' },
  'observed-cost-unavailable': { color: 'yellow', label: 'Cost unavailable' },
  released: { color: 'gray', label: 'Stopped' },
};

/** The admin-only add flow: pick a connected account, declare its subscription exclusive, discover its VMs, observe. */
export function TrackNewVm({ onChanged }: { onChanged: () => void }) {
  const [accounts, setAccounts] = useState<MtAccount[]>([]);
  const [accountId, setAccountId] = useState<string | null>(null);
  const [candidates, setCandidates] = useState<DiscoveredVmV1[] | null>(null);
  const [needsExclusive, setNeedsExclusive] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    api.mt.accounts().then((rows) => setAccounts(rows), () => {
      debugLog('existing.observe.accounts.end', { outcome: 'error' }); // the picker stays empty; nothing can be observed
      setAccounts([]);
    });
  }, []);

  const discover = (id: string) => {
    debugLog('existing.observe.discover.click', { accountId: id });
    setBusy(true); setErr(null); setCandidates(null);
    api.mt.observe.discover(id).then(
      (r) => { setCandidates(r.candidates); setNeedsExclusive(false); },
      (e: unknown) => {
        // a 403 here means the account isn't marked exclusive yet — offer the (trust-sensitive) declaration.
        const m = e instanceof Error ? e.message : 'discover failed';
        if (/exclusive/i.test(m)) setNeedsExclusive(true); else setErr(m);
      },
    ).finally(() => setBusy(false));
  };
  const markExclusiveAndDiscover = () => {
    if (!accountId) return;
    debugLog('existing.observe.exclusive.click', { accountId });
    setBusy(true); setErr(null);
    api.mt.observe.setScope(accountId, 'exclusive').then(() => discover(accountId)).catch((e: unknown) => { setErr(e instanceof Error ? e.message : 'failed'); setBusy(false); });
  };
  const observe = (azureVmId: string) => {
    if (!accountId) return;
    debugLog('existing.observe.start.click', { accountId });
    setBusy(true); setErr(null);
    api.mt.observe.start(accountId, azureVmId).then(() => { onChanged(); if (accountId) discover(accountId); }, (e: unknown) => { setErr(e instanceof Error ? e.message : 'failed'); setBusy(false); });
  };

  return (
    <Card withBorder>
      <Stack gap="sm">
        <Text fw={600} size="sm">Track a new VM</Text>
        <Group align="flex-end">
          <Select
            label="Connected account" placeholder="Pick an account" style={{ minWidth: 240 }}
            data={accounts.map((a) => ({ value: a.id, label: a.name }))}
            value={accountId} onChange={(v) => { setAccountId(v); setCandidates(null); setNeedsExclusive(false); setErr(null); }}
          />
          <Button disabled={!accountId || busy} loading={busy && !needsExclusive} onClick={() => accountId && discover(accountId)}>Discover VMs</Button>
        </Group>

        {needsExclusive && (
          <Alert {...ALERT_A11Y} color="yellow" title="Mark this account’s subscription as exclusive?">
            <Text size="sm" mb="xs">
              Observing an untagged VM is only safe when the subscription is <b>dedicated to this org alone</b>. If
              another of your orgs also connects this same Azure subscription, do not mark it exclusive — you could see
              their VM’s cost. This is recorded (audited).
            </Text>
            <Button size="xs" loading={busy} onClick={markExclusiveAndDiscover}>Mark exclusive &amp; discover</Button>
          </Alert>
        )}

        {err && <Alert color="red" title="Couldn’t discover">{err}</Alert>}

        {candidates && (candidates.length === 0 ? (
          <Text c="dimmed" size="sm">No un-managed VMs found in this account’s scope.</Text>
        ) : (
          <Table>
            <Table.Thead><Table.Tr><Table.Th>VM</Table.Th><Table.Th>Size</Table.Th><Table.Th>Region</Table.Th><Table.Th>Type</Table.Th><Table.Th>Power</Table.Th><Table.Th /></Table.Tr></Table.Thead>
            <Table.Tbody>
              {candidates.map((c) => (
                <Table.Tr key={c.vmInstanceId}>
                  <Table.Td>{c.name}</Table.Td>
                  <Table.Td>{c.size}</Table.Td>
                  <Table.Td>{c.region}</Table.Td>
                  <Table.Td><StatusBadge color={c.priorityAsSeen === 'spot' ? 'violet' : 'blue'}>{c.priorityAsSeen}</StatusBadge></Table.Td>
                  <Table.Td>{c.powerStateAsSeen}</Table.Td>
                  <Table.Td><Button size="compact-xs" variant="light" loading={busy} onClick={() => observe(c.azureVmId)} aria-label={`Observe ${c.name}`}>Track cost</Button></Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        ))}
      </Stack>
    </Card>
  );
}
