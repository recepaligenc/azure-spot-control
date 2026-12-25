import { useState, type ReactNode } from 'react';
import { MicrosoftConnectionManager } from './MicrosoftConnectionManager';
import { CompleteGrants } from './CompleteGrants';
import { Accordion, Alert, Button, Card, Group, Stack, Table, Tabs, Text } from '@mantine/core';
import { StatusBadge } from './StatusBadge';
import { VerifyChecksPanel } from './ConnectAccountWizard';
import { CloudConnectionsPanel } from './CloudConnectionsPanel';
import { SaasPermissions } from './SaasPermissions';
import { SaasEventSources } from './SaasEventSources';
import { connectionChip, rowAction } from '../ui-model/connectionState';
import { awsChecks, awsRowHealth } from '../ui-model/accountHealth';
import { debugLog } from '../lib/debug';
import { api, type MtAccount } from '../api';
import type { CloudConnectionV1, ExpressAvailabilityV1 } from '@idlezero/contracts';
import type { SaasRole } from './SaasSidebar';

/**
 * The connection's HOME (GATE-B1 pick "A", design/gate-b1/connection-screens — concept A,
 * connection-first): one question on screen — "is this connection ok, and if not, fix it
 * here" — via the 3-check panel; everything else (details · settings) is collapsed (§4.0
 * low-density bar). Durable state home: the health checks + propagation retry live on the
 * PAGE, not inside a modal (AUDIT F4). Mutations stay in the wizard (one source of truth,
 * §3.6): Fix/Manage open it via onOpenWizard.
 */
export function SaasAccountDetail({
  account,
  role = 'admin',
  onBack,
  onOpenWizard,
  onRowChanged,
  onVerify,
  availability = null,
}: {
  account: MtAccount;
  role?: SaasRole;
  onBack: () => void;
  onOpenWizard: (account: MtAccount) => void;
  onRowChanged?: () => void;
  onVerify?: (id: string, manual?: boolean) => Promise<MtAccount | null>;
  /** Server readiness for automatic setup, read once by the accounts screen; null = unknown. */
  availability?: ExpressAvailabilityV1 | null;
}) {
  const canManage = role === 'admin';
  const [rechecking, setRechecking] = useState(false);
  const [recheckErr, setRecheckErr] = useState<string | null>(null);
  // state parity (AUDIT F3): repair framing ONLY for broken states — unchecked/expiring are not 'Fix'
  const needsFix = rowAction(account) === 'fix';

  // `manual` distinguishes the HUMAN "Verify now" click from the panel's AUTOMATIC role-lag retry
  // (codex r2: an auto retry must never open the cost-grant retry window — that window is manual-gated).
  const recheck = async (manual = false): Promise<MtAccount | null> => {
    setRechecking(true);
    setRecheckErr(null);
    try {
      // The list owns the shared in-flight probe and persisted account refresh.
      // Automatic role retries must retain their non-manual semantics.
      if (onVerify) {
        const current = await onVerify(account.id, manual);
        if (!current || current.id !== account.id) throw new Error('The access check could not finish. The saved connection is unchanged; try again.');
        return current;
      }
      const row = await api.mt.accounts.recheck(account.id);
      onRowChanged?.();
      return row;
    } catch (e) {
      setRecheckErr(e instanceof Error ? e.message : 'Verify failed');
      return null;
    } finally {
      setRechecking(false);
    }
  };

  if (account.source === 'express-app') return <MicrosoftConnectionManager key={account.id} account={account} role={role}
    onBack={onBack} onReconfirm={onOpenWizard} onVerify={onVerify} availability={availability}
    onChanged={() => onRowChanged?.()} onRemoved={() => { onRowChanged?.(); onBack(); }}/>
  return (
    <Stack>
      <Group justify="space-between">
        <Group gap="xs">
          <Button variant="subtle" size="xs" onClick={onBack} aria-label="Back to accounts">← Accounts</Button>
          <Text fw={700} size="lg">{account.name}</Text>
          {(() => { const chip = connectionChip(account); return <StatusBadge color={chip.color}>{chip.label}</StatusBadge>; })()}
        </Group>
        <Text size="xs" c="dimmed">{account.cloud} · {account.identity}</Text>
      </Group>

      <Card withBorder>
        <Group justify="space-between" mb="xs">
          <Text fw={600} size="sm">Health — the three checks</Text>
          <Group gap="xs">
            <Button size="xs" variant="light" loading={rechecking} onClick={() => void recheck(true)}>Verify now</Button>
            {canManage && needsFix ? (
              <Button size="xs" onClick={() => onOpenWizard(account)}>Fix this →</Button>
            ) : null}
          </Group>
        </Group>
        <VerifyChecksPanel row={account} onRetry={() => void recheck()} retrying={rechecking} />
        {/* D7 (owner 2026-07-05): existing accounts complete MISSING grants here — one role per step (V1). */}
        <CompleteGrants
          account={account}
          onRecheck={() => recheck(true)}
          onChanged={onRowChanged}
        />
        {recheckErr ? <Alert color="red" variant="light" mt="xs">{recheckErr}</Alert> : null}
      </Card>

      <Accordion variant="separated">
        <Accordion.Item value="details">
          <Accordion.Control>Connection details</Accordion.Control>
          <Accordion.Panel>
            <Stack gap={4}>
              <Text size="sm">Identity: <Text span c="dimmed">{account.identity}</Text></Text>
              <Text size="sm">Scope: <Text span c="dimmed">{account.scopeRg ? `resource group “${account.scopeRg}”` : 'whole subscription'}</Text></Text>
              <Text size="sm">Role: <Text span c="dimmed">granted role at the scope — the connection itself</Text></Text>
            </Stack>
          </Accordion.Panel>
        </Accordion.Item>
        <Accordion.Item value="settings">
          <Accordion.Control>Settings</Accordion.Control>
          <Accordion.Panel>
            {canManage ? (
              <Group gap="xs">
                <Button size="xs" variant="light" onClick={() => onOpenWizard(account)}>Manage (rename · groups · remove)</Button>
              </Group>
            ) : (
              <Text size="xs" c="dimmed">Managing this connection needs the Admin role.</Text>
            )}
          </Accordion.Panel>
        </Accordion.Item>
      </Accordion>
    </Stack>
  );
}

/**
 * The Azure account's pages (UI redesign wave 7, Mock 2): the health checks above stay the first page, and the
 * account's permissions and event sources are tabs beside them — the same screens the Cloud accounts section also
 * offers, opened here on this account. Only the open tab is mounted, so a tab reads its data only when it is chosen.
 * Permissions follow the nav's own gate (org-admin and auditor, matching /mt/permissions); event sources are readable
 * by everyone who sees Cloud accounts, their mutations gated inside the screen. The server re-checks every read.
 */
export function AzureAccountTabs({ account, role, onBack, health }: { account: MtAccount; role: SaasRole; onBack: () => void; health: ReactNode }) {
  const [tab, setTab] = useState<string>('health');
  // The Permissions screen opens on THIS account; its own selector can still switch to another or to the vendor policy.
  const [permissionsAccount, setPermissionsAccount] = useState<string | null>(account.id);
  const canSeePermissions = role === 'admin' || role === 'auditor';
  const chip = connectionChip(account);
  // The health page carries the account's own header (with its way back); the other pages repeat it compactly.
  const header = <Group gap="xs" mb="md">
    <Button variant="subtle" size="xs" onClick={onBack} aria-label="Back to accounts">← Accounts</Button>
    <Text fw={700} size="lg">{account.name}</Text>
    <StatusBadge color={chip.color}>{chip.label}</StatusBadge>
  </Group>;
  return (
    <Tabs value={tab} keepMounted={false} onChange={(next) => {
      if (!next || next === tab) return;
      debugLog('accounts.detail.tab', { cloud: 'azure', from: tab, to: next });
      setTab(next);
    }}>
      <Tabs.List aria-label="Account pages" mb="md">
        <Tabs.Tab value="health">Health checks</Tabs.Tab>
        {canSeePermissions && <Tabs.Tab value="permissions">Permissions</Tabs.Tab>}
        <Tabs.Tab value="events">Event sources</Tabs.Tab>
      </Tabs.List>
      <Tabs.Panel value="health">{health}</Tabs.Panel>
      {canSeePermissions && <Tabs.Panel value="permissions">{header}<SaasPermissions selectedAccountId={permissionsAccount} onSelectAccount={setPermissionsAccount}/></Tabs.Panel>}
      <Tabs.Panel value="events">{header}<SaasEventSources role={role}/></Tabs.Panel>
    </Tabs>
  );
}

/**
 * The AWS account's detail (UI redesign wave 7, Mock 2): its stored checks first, then the AWS setup and controls — the
 * existing AWS connection screen, unchanged (power, schedule and billing setup, tagged cost, power requests, inventory,
 * disconnect). Nothing here calls AWS on open: the checks are the saved results of the last verification, and every
 * live action stays behind its own button inside the setup screen.
 */
export function AwsAccountDetail({ connection, role, onBack, panelProps }: {
  connection: CloudConnectionV1;
  role: SaasRole;
  onBack: () => void;
  panelProps: { canManage: boolean; canOperate: boolean; canReadCost: boolean; canQueryCost: boolean };
}) {
  const [tab, setTab] = useState<string>('health');
  const health = awsRowHealth(connection);
  const canFix = health.needsFix && role === 'admin';
  const open = (next: string) => {
    if (next === tab) return;
    debugLog('accounts.detail.tab', { cloud: 'aws', from: tab, to: next });
    setTab(next);
  };
  return (
    <Stack>
      <Group justify="space-between">
        <Group gap="xs">
          <Button variant="subtle" size="xs" onClick={onBack} aria-label="Back to accounts">← Accounts</Button>
          <Text fw={700} size="lg">{connection.name}</Text>
          <StatusBadge color="orange">aws</StatusBadge>
          <StatusBadge color={health.color}>{health.label}</StatusBadge>
        </Group>
        <Text size="xs" c="dimmed" style={{ overflowWrap: 'anywhere' }}>AWS account {connection.scopeId}{connection.regions.length ? ` · ${connection.regions.join(', ')}` : ''}</Text>
      </Group>
      <Text size="sm">{health.consequence}</Text>
      <Tabs value={tab} keepMounted={false} onChange={(next) => { if (next) open(next); }}>
        <Tabs.List aria-label="Account pages" mb="md">
          <Tabs.Tab value="health">Health checks</Tabs.Tab>
          <Tabs.Tab value="setup">AWS setup and controls</Tabs.Tab>
        </Tabs.List>
        <Tabs.Panel value="health">
          <Card withBorder>
            <Group justify="space-between" mb="xs">
              <Text fw={600} size="sm">Health — saved results of the last checks</Text>
              {canFix ? <Button size="xs" onClick={() => open('setup')}>Fix in AWS setup →</Button> : null}
            </Group>
            <Table.ScrollContainer minWidth={420}>
              <Table aria-label="AWS account checks">
                <Table.Tbody>
                  {awsChecks(connection).map((check) => (
                    <Table.Tr key={check.name}>
                      <Table.Th scope="row" tt="none" lts="normal">{check.name}</Table.Th>
                      <Table.Td><StatusBadge color={check.color}>{check.state}</StatusBadge></Table.Td>
                      <Table.Td><Text size="xs" c="dimmed">{check.detail}</Text></Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            </Table.ScrollContainer>
            <Text size="xs" c="dimmed" mt="xs">Checking again happens in AWS setup and controls, where each verification has its own button.</Text>
          </Card>
        </Tabs.Panel>
        <Tabs.Panel value="setup">
          <Text size="xs" c="dimmed" mb="xs">This screen lists every AWS account of the workspace; {connection.name} is one of its rows.</Text>
          <CloudConnectionsPanel providerOnly="aws" {...panelProps}/>
        </Tabs.Panel>
      </Tabs>
    </Stack>
  );
}
