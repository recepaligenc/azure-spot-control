import { Badge, Drawer, Group, Stack, Table, Text } from '@mantine/core';
import type { BoxTemplateV1 } from '@idlezero/contracts';
import { OS_NOTE, referenceBlockedReason, settingRows } from '../../lib/boxTemplates';

/** "24 Oct 2026, 14:10" — the saved-at instant in the person's locale; an unparseable value is shown as it came. */
export function formatSavedAt(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

/**
 * Details of ONE saved template version (design §1 point 2, AC11): its id, when and by whom it was saved, the source box,
 * and EVERY setting as Known or Not known (with the reason) — an unknown setting is never shown as a default.
 */
export function TemplateDetailsDrawer({ template, onClose }: { template: BoxTemplateV1 | null; onClose: () => void }) {
  const t = template;
  return (
    <Drawer opened={!!t} onClose={onClose} position="right" size="md" title={t ? `Details — ${t.name}` : 'Details'}>
      {t ? (
        <Stack gap="md">
          <Stack gap={2}>
            <Text size="sm" fw={600}>Saved version</Text>
            <Table withRowBorders={false} verticalSpacing={2} aria-label="Saved version">
              <Table.Tbody>
                <Table.Tr><Table.Th scope="row" w="40%"><Text size="xs" c="dimmed" fw={500}>Version id</Text></Table.Th><Table.Td><Text size="sm" ff="monospace">{t.versionId}</Text></Table.Td></Table.Tr>
                <Table.Tr><Table.Th scope="row"><Text size="xs" c="dimmed" fw={500}>Saved</Text></Table.Th><Table.Td><Text size="sm">{formatSavedAt(t.createdAt)} by {t.createdBy.label}</Text></Table.Td></Table.Tr>
                <Table.Tr><Table.Th scope="row"><Text size="xs" c="dimmed" fw={500}>From box</Text></Table.Th>
                  <Table.Td>
                    <Group gap={6}><Text size="sm">{t.source.boxName}</Text><Badge size="xs" variant="light" color={t.source.kind === 'real' ? 'blue' : 'gray'}>{t.source.kind === 'real' ? 'real box' : 'demo box'}</Badge></Group>
                  </Table.Td>
                </Table.Tr>
                <Table.Tr><Table.Th scope="row"><Text size="xs" c="dimmed" fw={500}>Deleted by</Text></Table.Th><Table.Td><Text size="sm">{t.source.deleteOperationIds.length === 0 ? 'not recorded yet' : `${t.source.deleteOperationIds.length} delete${t.source.deleteOperationIds.length === 1 ? '' : 's'} (${t.source.deleteOperationIds.join(', ')})`}</Text></Table.Td></Table.Tr>
              </Table.Tbody>
            </Table>
          </Stack>
          <Stack gap={2}>
            <Text size="sm" fw={600}>Settings it would create</Text>
            <Table withRowBorders={false} verticalSpacing={2} aria-label="Saved settings">
              <Table.Tbody>
                {settingRows(t).map((r) => (
                  <Table.Tr key={r.key}>
                    <Table.Th scope="row" w="40%"><Text size="xs" c="dimmed" fw={500}>{r.label}</Text></Table.Th>
                    <Table.Td><Text size="sm" fs={r.known ? undefined : 'italic'}>{r.text}</Text></Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          </Stack>
          {referenceBlockedReason(t) ? <Text size="sm">{referenceBlockedReason(t)} A new empty disk of the same size is created instead.</Text> : null}
          <Text size="xs" c="dimmed">{OS_NOTE}</Text>
        </Stack>
      ) : null}
    </Drawer>
  );
}
