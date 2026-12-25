import { Alert, Button, Group, Radio, Stack, Text } from '@mantine/core';
import type { BoxTemplateV1, KeptDiskV1 } from '@idlezero/contracts';
import { OS_NOTE, knownValue } from '../../lib/boxTemplates';
import { ALERT_A11Y } from '../alert-a11y';
import { keptDiskEstimateLine } from '../lifecycle/DataDiskChoice';
import type { KeptDiskVerdict } from './keptDiskVerdict';
import { formatSavedAt } from './TemplateDetailsDrawer';

/** One line the form shows about the template start: `block` = the form cannot be submitted until it is resolved. */
export interface StartNote { id: string; tone: 'info' | 'warn' | 'block'; text: string }

export type DiskChoice = 'reattach' | 'new';

/**
 * The create form's "Started from a template" block (design §3.3 (c)–(g)): where the values came from, the OS
 * disclosure, every value that is held back or not known (said, never silently replaced), and — when the template
 * pointed at a kept data disk — the one-time re-attach question as a labelled radio group.
 */
export function TemplateStartPanel({ template, notes, verdict, verdictLoading, diskChoice, onDiskChoice, onRetryDisks, onDemand }: {
  template: BoxTemplateV1;
  notes: StartNote[];
  verdict: KeptDiskVerdict;
  /** The kept-disk read has not answered yet. */
  verdictLoading: boolean;
  diskChoice: DiskChoice | null;
  onDiskChoice: (c: DiskChoice) => void;
  onRetryDisks: () => void;
  /** A real on-demand source: the person chooses between a mock box and a real spot box (design §3.3 (c)). */
  onDemand?: { value: 'mock' | 'spot' | null; onChange: (v: 'mock' | 'spot') => void };
}) {
  const dd = knownValue(template.settings.dataDisk);
  const diskGb = dd && dd.kind !== 'none' ? dd.sizeGb : null;
  return (
    <Alert {...ALERT_A11Y} color="blue" variant="light" title={`Started from template ${template.name}`} role="region" aria-label="Started from a template">
      <Stack gap="xs">
        <Text size="sm">Saved {formatSavedAt(template.createdAt)} from box {template.source.boxName}. Everything below is filled in from it and can be changed.</Text>
        <Text size="xs" c="dimmed">{OS_NOTE}</Text>
        {notes.map((n) => (
          <Text key={n.id} size="sm" role={n.tone === 'block' ? 'alert' : undefined} fw={n.tone === 'block' ? 600 : undefined} c={n.tone === 'info' ? 'dimmed' : undefined}>{n.text}</Text>
        ))}
        {onDemand ? (
          <Radio.Group label="This was a real on-demand box" description="A real on-demand box cannot be created from a template yet. Choose how to start:" value={onDemand.value} onChange={(v) => onDemand.onChange(v as 'mock' | 'spot')}>
            <Stack gap={6} mt={6}>
              <Radio value="mock" label="Start a mock (demo) box with these settings" description="No cloud, no cost." />
              <Radio value="spot" label="Start a real spot box instead" description="Cheaper, may be evicted; the on-demand setting is dropped." />
            </Stack>
          </Radio.Group>
        ) : null}
        {verdict.kind === 'ask' ? (
          <Radio.Group label="Re-attach your old data disk?" description="Asked once. You can still change the data disk below." value={diskChoice} onChange={(v) => onDiskChoice(v as DiskChoice)}>
            <Stack gap={6} mt={6}>
              <Radio value="reattach" label={`Re-attach ${verdict.disk.name} (${verdict.disk.sizeGiB ?? '?'} GiB) — your old data is still on it`} description={<KeptLine d={verdict.disk} />} />
              <Radio value="new" label={`Create a new empty ${diskGb ?? ''} GiB disk instead`.replace('  ', ' ')} description="A new disk is billed on top of the old one, which keeps billing until you delete it. It is included in the estimate below." />
            </Stack>
          </Radio.Group>
        ) : verdict.kind === 'new-disk' ? (
          <Text size="sm">Your old data disk cannot be re-attached: {verdict.reason} A new empty disk of {diskGb ?? 'the same'} GiB is created instead (priced in the estimate below).</Text>
        ) : verdict.kind === 'unknown' ? (
          verdictLoading ? <Text size="sm" role="status">Looking for your old data disk…</Text> : (
            <Group gap="xs" align="center">
              <Text size="sm" role="alert">Unknown — {verdict.reason}. Re-attaching is off until it can be read; a new empty disk of {diskGb ?? 'the same'} GiB is offered instead.</Text>
              <Button size="compact-xs" variant="default" onClick={onRetryDisks}>Retry</Button>
            </Group>
          )
        ) : null}
      </Stack>
    </Alert>
  );
}

function KeptLine({ d }: { d: KeptDiskV1 }) {
  return <>{keptDiskEstimateLine(d).replace(/^Kept disk: /, '')} (see Kept disks).</>;
}
