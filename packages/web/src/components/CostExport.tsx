import { useState } from 'react';
import { Badge, Button, Card, Group, Stack, Text, Tooltip } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { api } from '../api';
import { describeMtdRange } from '../lib/mtdRange';
import { debugLog } from '../lib/debug';
import type { SaasRole } from './SaasSidebar';

/** Who may read money out of the org — the SAME set the server enforces (`@OrgRoles` on the export route). */
const CAN_EXPORT: SaasRole[] = ['admin', 'finops', 'auditor'];
const NEEDS_ROLE_HINT = 'Exporting cost needs the Admin, FinOps or Auditor role';

/**
 * Download the org's attributed cost (decision D13, group D).
 *
 * The route behind this has existed, been role-guarded, rate-limited, audited and hardened against CSV formula
 * injection since the observability module landed — and had no caller at all. The whole of that module was
 * unreachable (finding `api-capabilities-unreachable-from-ui`); this brings one route of it to a screen.
 *
 * THE RANGE IS NOT A CHOICE, and that is a cost-honesty decision rather than a missing feature. The cost reader
 * returns month-to-date figures only, so the server refuses any other range instead of labelling this month's
 * numbers with the dates somebody asked for (DOMAIN §3). Offering a date picker would produce a control that
 * mostly errors, so the window is stated plainly instead.
 *
 * A viewer without the role gets a DISABLED control that names the role it needs — never a button that errors
 * (§4.0 RBAC-shaped UI). The server re-checks regardless; this only makes the boundary visible.
 */
export function CostExport({ role }: { role: SaasRole }) {
  const [busy, setBusy] = useState<'csv' | 'json' | null>(null);
  const allowed = CAN_EXPORT.includes(role);

  const run = async (format: 'csv' | 'json') => {
    debugLog('cost.export.click', { format });
    setBusy(format);
    try {
      const out = await api.mt.observability.exportCost(format);
      debugLog('cost.export.end', { format, outcome: 'ok', rows: out.rowCount });
      download(out.body, out.contentType, `spot-cost-${new Date().toISOString().slice(0, 10)}.${format}`);
      notifications.show({
        color: 'green',
        title: 'Cost exported',
        // `rowCount` is the SERVER's count. When the header is missing it is null — the message then says the
        // file was downloaded without claiming a number it does not have.
        message: out.rowCount == null ? 'The file has been downloaded.' : `${out.rowCount} row${out.rowCount === 1 ? '' : 's'} downloaded.`,
      });
    } catch (e: unknown) {
      debugLog('cost.export.end', { format, outcome: 'error' });
      // The server's own reason, not a generic apology — a refused range and a missing role read very differently.
      notifications.show({ color: 'red', title: 'Export failed', message: e instanceof Error ? e.message : 'The export could not be produced.' });
    } finally {
      setBusy(null);
    }
  };

  const buttons = (
    <Group gap="xs">
      <Button size="compact-sm" variant="default" disabled={!allowed || busy !== null} loading={busy === 'csv'} onClick={() => void run('csv')}>
        Download CSV
      </Button>
      <Button size="compact-sm" variant="default" disabled={!allowed || busy !== null} loading={busy === 'json'} onClick={() => void run('json')}>
        Download JSON
      </Button>
    </Group>
  );

  return (
    <Card withBorder>
      <Group justify="space-between" align="flex-start" wrap="wrap" gap="sm">
        <Stack gap={2}>
          <Text fw={600}>Export cost</Text>
          <Text size="sm" c="dimmed">This month so far — {describeMtdRange()}</Text>
        </Stack>
        {allowed ? buttons : <Tooltip label={NEEDS_ROLE_HINT}><div>{buttons}</div></Tooltip>}
      </Group>
      <Text size="xs" c="dimmed" mt="xs">
        {allowed
          ? 'Only this month is available: the figures behind it are month-to-date, so any other range would carry the wrong dates.'
          : NEEDS_ROLE_HINT}
      </Text>
      {/* Designed in the approved mock, not built: named as new, never offered as a control. */}
      <Text size="xs" c="dimmed" mt={4}>
        Monthly report by email: <Badge component="span" size="xs" variant="light" color="violet">New</Badge> not available yet.
      </Text>
    </Card>
  );
}

/**
 * Hand the file to the browser.
 *
 * A blob URL rather than a data: URI, because an export can be large and a data: URI of that size is a
 * memory copy for no benefit. The object URL is revoked immediately after the click — a leaked one keeps the
 * whole blob alive for the life of the document.
 */
function download(body: string, contentType: string, filename: string): void {
  const url = URL.createObjectURL(new Blob([body], { type: contentType }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}
