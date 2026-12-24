import { useMemo, useState } from 'react';
import { Badge, Button, Group, Paper, Stack, Text } from '@mantine/core';
import { GrantStepsV1, type GrantRoleKey } from './GrantStepsV1';
import { evidenceTime } from '../lib/evidence-time';
import { costVerifiedNow, roleVerifiedNow, signInOkNow } from '../ui-model/connectionState';
import type { MtAccount } from '../api';

/**
 * Manage → "Complete grants" (design D7, missing-only rule): an EXISTING account walks ONLY
 * the roles it lacks. VMC/CMR presence from LIVE evidence; NetC/MonReader from the operator
 * declaration (honest "declared", never a fabricated ✓). "Grant now" opens that single role's
 * V1 step. Missing grants never escalate account health (cost has its own D4 arc) — this is
 * the capability-incomplete surface.
 */
export function CompleteGrants({ account, onRecheck, onChanged }: {
  account: MtAccount;
  onRecheck: () => Promise<MtAccount | null>;
  onChanged?: () => void;
}) {
  const [granting, setGranting] = useState<GrantRoleKey | null>(null);
  const rows = useMemo(() => ([
    {
      key: 'vmc' as const, label: 'VM Contributor', sub: account.scopeRg ? `rg “${account.scopeRg}”` : 'whole subscription',
      state: roleVerifiedNow(account)
        ? { t: `verified ok · ${evidenceTime(account.lastRoleOkAt!)}`, c: 'green' }
        : signInOkNow(account) ? { t: 'missing / blocked', c: 'orange' } : { t: 'unknowable — sign-in failing', c: 'gray' },
      // "missing" (→ count + Grant now) ONLY under a working sign-in — a broken credential makes the
      // state unknowable, and offering "Grant now" there would be a false verdict (codex r3).
      missing: signInOkNow(account) && !roleVerifiedNow(account),
    },
    {
      key: 'cmr' as const, label: 'Cost Management Reader', sub: 'subscription',
      state: costVerifiedNow(account)
        ? { t: `verified ok · ${evidenceTime(account.lastCostOkAt!)}`, c: 'green' }
        : signInOkNow(account) ? { t: 'missing / blocked', c: 'orange' } : { t: 'unknowable — sign-in failing', c: 'gray' },
      missing: signInOkNow(account) && !costVerifiedNow(account),
    },
    {
      key: 'netc' as const, label: 'Network Contributor', sub: 'grant to enable NSG/IP management',
      state: account.declaredGrants?.networkContributor
        ? { t: `granted (declared) · ${evidenceTime(account.declaredGrants.networkContributor)}`, c: 'gray' }
        : { t: 'missing → Grant now', c: 'yellow' },
      missing: !account.declaredGrants?.networkContributor,
    },
    {
      key: 'monreader' as const, label: 'Monitoring Reader', sub: 'activity-log read (verify check 4)',
      // A5: a LIVE probe ok OUTRANKS the declaration — "verified ok" (green) vs "granted (declared)" (gray)
      // stay visually DISTINCT so an operator's say-so never reads as proof.
      state: signInOkNow(account) && account.lastMonitoringOkAt && !account.lastMonitoringError
        ? { t: `verified ok · ${evidenceTime(account.lastMonitoringOkAt)}`, c: 'green' }
        : account.declaredGrants?.monitoringReader
          ? { t: `granted (declared — not live-verified) · ${evidenceTime(account.declaredGrants.monitoringReader)}`, c: 'gray' }
          : { t: 'missing → Grant now', c: 'yellow' },
      missing: !(signInOkNow(account) && account.lastMonitoringOkAt && !account.lastMonitoringError) && !account.declaredGrants?.monitoringReader,
    },
  ]), [account]);
  const missingCount = rows.filter((r) => r.missing).length;

  if (granting) {
    return (
      <GrantStepsV1
        account={account}
        roles={[granting]}
        onRecheck={onRecheck}
        onDone={() => { setGranting(null); onChanged?.(); }}
      />
    );
  }

  return (
    <Stack gap={6}>
      <Text size="xs" fw={700} c="brand.7" tt="uppercase">Complete grants{missingCount ? ` · ${missingCount} missing` : ' · all present'}</Text>
      {rows.map((r) => (
        <Paper key={r.key} withBorder p="xs">
          <Group justify="space-between" wrap="nowrap">
            <div>
              <Text size="xs" fw={700}>{r.label}</Text>
              <Text size="xs" c="dimmed">{r.sub}</Text>
            </div>
            <Group gap={8} wrap="nowrap">
              <Badge size="sm" variant="light" color={r.state.c}>{r.state.t}</Badge>
              {r.missing ? (
                <Button size="xs" variant="light" onClick={() => setGranting(r.key)} aria-label={`Grant ${r.label}`}>Grant now</Button>
              ) : null}
            </Group>
          </Group>
        </Paper>
      ))}
      <Text size="xs" c="dimmed">
        “Grant now” opens that role’s single step — command + portal walk, then a live verify where the role is
        provable (VM Contributor / Cost Management Reader / Monitoring Reader). Network Contributor is a write
        permission — it can’t be proven without changing your network, so we record your grant and show it as
        “declared”. That is the honest state, not a missing step: the app never fabricates a green ✓ for a write
        it hasn’t performed.
      </Text>
    </Stack>
  );
}
