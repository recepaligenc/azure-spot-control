import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Badge, Button, Card, Group, Loader, Menu, Modal, SimpleGrid, Stack, Text, TextInput } from '@mantine/core';
import { useMediaQuery } from '@mantine/hooks';
import { notifications } from '@mantine/notifications';
import type { BoxTemplateV1 } from '@idlezero/contracts';
import { ApiError, api, type MtVm } from '../api';
import {
  CAN_MANAGE_TEMPLATES, CAN_SEE_PRICES, OS_NOTE, estimateRequestFor, hasReattachableDisk, knownValue, referenceBlockedReason,
  templateNameError, TEMPLATE_NAME_ALLOWED, TEMPLATE_NAME_MAX, whatItCreatesLine,
} from '../lib/boxTemplates';
import { ALERT_A11Y } from './alert-a11y';
import type { SaasRole } from './SaasSidebar';
import { TypedNameConfirm } from './TypedNameConfirm';
import { TemplateDetailsDrawer, formatSavedAt } from './templates/TemplateDetailsDrawer';
import { UnresolvedAttempts } from './templates/UnresolvedAttempts';

/**
 * TEMPLATES (REQ-BOX-TEMPLATE, GATE B1 pick A — design/gate-b1/box-templates/sketches.html frame A): the saved settings of
 * deleted boxes, each of which can be started again as a FRESH machine. One card per template at low density: name, source,
 * what it creates, a monthly estimate (roles that may see prices), the OS note, and the actions. Members read; an org-admin
 * starts, renames and deletes (the server re-checks, §5.2). Saving, renaming or deleting a template changes nothing in Azure.
 *
 * LIST-VIEW MODEL (global §4.9, design/UI-CONSISTENCY.md §1b): a plain card list with NO filter, group or sort controls yet;
 * newest first as the server sends it. When a filter appears it is declared in the model first.
 */
type Load = { s: 'loading' } | { s: 'error'; m: string } | { s: 'ok'; templates: BoxTemplateV1[] };
type Estimate = { s: 'loading' } | { s: 'ok'; monthly: number | null; currency: string | null } | { s: 'error' };

const estimateKey = (t: BoxTemplateV1): string => `${t.id}:${t.versionId}:${t.reference?.state ?? '-'}`;

function approxMonthly(n: number, currency: string | null): string {
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency: currency ?? 'USD', maximumFractionDigits: 0 }).format(n);
  } catch {
    return `${currency ?? '$'} ${Math.round(n)}`;
  }
}

export function SaasTemplates({ role, onStartAgain, onOpenBoxes }: { role: SaasRole; onStartAgain: (templateId: string) => void; onOpenBoxes?: () => void }) {
  const canManage = CAN_MANAGE_TEMPLATES.includes(role);
  const canSeePrices = CAN_SEE_PRICES.includes(role);
  const narrow = useMediaQuery('(max-width: 47.99em)') ?? false;
  const [load, setLoad] = useState<Load>({ s: 'loading' });
  const [attempts, setAttempts] = useState<MtVm[]>([]);
  const [estimates, setEstimates] = useState<Record<string, Estimate>>({});
  const requested = useRef(new Set<string>());
  const [details, setDetails] = useState<BoxTemplateV1 | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<BoxTemplateV1 | null>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const reload = useCallback(() => {
    setLoad({ s: 'loading' });
    api.mt.boxTemplates.list().then(
      (templates) => { if (alive.current) setLoad({ s: 'ok', templates }); },
      (e: unknown) => { if (alive.current) setLoad({ s: 'error', m: e instanceof Error ? e.message : 'the read failed' }); },
    );
  }, []);
  useEffect(() => { reload(); }, [reload]);

  // Unresolved create attempts ride on the box list (`createState`). Best effort: a failed read shows nothing here — the
  // Boxes page still has the rows; this screen's job is the templates.
  const loadAttempts = useCallback(() => {
    Promise.resolve(api.mt.vms.list()).then((rows) => { if (alive.current && Array.isArray(rows)) setAttempts(rows.filter((v) => v.createState)); }, () => { /* see above */ });
  }, []);
  useEffect(() => { loadAttempts(); }, [loadAttempts]);

  // One estimate per template version (never for a role that may not see prices). A failure is "unavailable", never $0.
  useEffect(() => {
    if (!canSeePrices || load.s !== 'ok') return;
    for (const t of load.templates) {
      const key = estimateKey(t);
      const req = estimateRequestFor(t);
      if (!req || requested.current.has(key)) continue;
      requested.current.add(key);
      setEstimates((m) => ({ ...m, [key]: { s: 'loading' } }));
      Promise.resolve(api.mt.cost.estimate(req)).then(
        (r) => { if (alive.current) setEstimates((m) => ({ ...m, [key]: { s: 'ok', monthly: r.runningMonthly, currency: r.currency } })); },
        () => { if (alive.current) setEstimates((m) => ({ ...m, [key]: { s: 'error' } })); },
      );
    }
  }, [canSeePrices, load]);

  if (load.s === 'loading') return <Group justify="center" py="xl"><Loader aria-label="Loading templates" /></Group>;
  if (load.s === 'error') {
    return (
      <Alert {...ALERT_A11Y} color="red" title="Could not load templates">
        <Group gap="sm"><Text size="sm">{load.m}</Text><Button size="compact-xs" variant="default" onClick={reload}>Retry</Button></Group>
      </Alert>
    );
  }
  const templates = load.templates;

  const estimateLine = (t: BoxTemplateV1): string => {
    if (!canSeePrices) return 'estimate shown to admins';
    if (!estimateRequestFor(t)) return '—';
    const e = estimates[estimateKey(t)];
    if (!e || e.s === 'loading') return 'Estimating…';
    if (e.s === 'error') return 'unavailable right now (never $0)';
    if (e.monthly === null) return '—';
    return `about ${approxMonthly(e.monthly, e.currency)} / month if it runs all month${hasReattachableDisk(t) ? ', plus its kept data disk (already billing)' : ''}`;
  };

  return (
    <Stack gap="md">
      <Text size="sm" c="dimmed">Saved settings you can start again as a fresh machine.</Text>
      <UnresolvedAttempts boxes={attempts} canMarkChecked={role === 'admin'} onChecked={loadAttempts} />
      {templates.length === 0 ? (
        <Card withBorder>
          <Stack gap="xs" align="center" py="md">
            <Text fw={600}>No templates yet</Text>
            <Text size="sm" c="dimmed" ta="center">No templates yet — save one from a box’s delete dialog.</Text>
            <Text size="xs" c="dimmed" ta="center">Boxes deleted before this feature cannot become templates.</Text>
            {onOpenBoxes ? <Button size="xs" onClick={onOpenBoxes}>Open Boxes</Button> : null}
          </Stack>
        </Card>
      ) : (
        <SimpleGrid cols={{ base: 1, md: 2 }} spacing="md">
          {templates.map((t) => (
            <TemplateCard
              key={t.id}
              t={t} others={templates.filter((x) => x.id !== t.id).map((x) => x.name)} canManage={canManage} narrow={narrow}
              estimate={estimateLine(t)} renaming={renaming === t.id}
              onStart={() => onStartAgain(t.id)} onDetails={() => setDetails(t)}
              onRename={() => setRenaming(t.id)} onRenameDone={(changed) => { setRenaming(null); if (changed) reload(); }}
              onDelete={() => setDeleting(t)}
            />
          ))}
        </SimpleGrid>
      )}
      <TemplateDetailsDrawer template={details} onClose={() => setDetails(null)} />
      <DeleteTemplateDialog template={deleting} onClose={() => setDeleting(null)} onDeleted={() => { setDeleting(null); reload(); }} />
    </Stack>
  );
}

function TemplateCard({ t, others, canManage, narrow, estimate, renaming, onStart, onDetails, onRename, onRenameDone, onDelete }: {
  t: BoxTemplateV1; others: string[]; canManage: boolean; narrow: boolean; estimate: string; renaming: boolean;
  onStart: () => void; onDetails: () => void; onRename: () => void; onRenameDone: (changed: boolean) => void; onDelete: () => void;
}) {
  const blocked = referenceBlockedReason(t);
  return (
    <Card withBorder h="100%" component="section" aria-label={`Template ${t.name}`}>
      <Stack gap={6} h="100%">
        {renaming ? <RenameForm t={t} others={others} onDone={onRenameDone} /> : <Text fw={700} fz="md">{t.name}</Text>}
        <Text size="sm" c="dimmed">From box {t.source.boxName} · saved by {t.createdBy.label} · {formatSavedAt(t.createdAt)}</Text>
        <Group gap={6}>
          <Text size="sm">{whatItCreatesLine(t)}</Text>
          {knownValue(t.settings.priority) === 'on-demand' ? <Badge size="xs" variant="light" color="orange">on-demand</Badge> : null}
          {t.source.kind === 'mock' ? <Badge size="xs" variant="light" color="gray">demo box</Badge> : null}
        </Group>
        <Group justify="space-between" gap="xs" wrap="nowrap" align="flex-start">
          <Text size="sm" c="dimmed">Estimate</Text>
          <Text size="sm" ta="right" aria-label={`Estimate for ${t.name}`}>{estimate}</Text>
        </Group>
        {blocked ? <Text size="xs" c="dimmed">{blocked}</Text> : null}
        <Text size="xs" c="dimmed" style={{ background: 'var(--mantine-color-gray-0)', border: '1px solid var(--mantine-color-gray-3)', borderRadius: 4, padding: '5px 8px' }}>{OS_NOTE}</Text>
        <Group gap={6} mt="auto" pt={6} wrap="wrap">
          {canManage ? <Button size="xs" onClick={onStart}>Start again</Button> : null}
          <Button size="xs" variant="default" onClick={onDetails} aria-label={`Details of ${t.name}`}>Details</Button>
          {canManage && !narrow ? (
            <>
              <Button size="xs" variant="default" onClick={onRename} aria-label={`Rename ${t.name}`}>Rename</Button>
              <Button size="xs" variant="light" color="red" onClick={onDelete} aria-label={`Delete template ${t.name}`}>Delete template</Button>
            </>
          ) : null}
          {canManage && narrow ? (
            <Menu position="bottom-end" withinPortal>
              <Menu.Target><Button size="xs" variant="default" aria-label={`More actions for ${t.name}`}>⋯</Button></Menu.Target>
              <Menu.Dropdown>
                <Menu.Item onClick={onRename}>Rename</Menu.Item>
                <Menu.Item color="red" onClick={onDelete}>Delete template</Menu.Item>
              </Menu.Dropdown>
            </Menu>
          ) : null}
        </Group>
        {!canManage ? <Text size="xs" c="dimmed">Starting, renaming and deleting a template need the Admin role.</Text> : null}
      </Stack>
    </Card>
  );
}

/** Inline rename — a template-name field is CHARSET-filtered as typed (global §4.8 tier 4; UI-CONSISTENCY §5a `box-template-name`). */
function RenameForm({ t, others, onDone }: { t: BoxTemplateV1; others: string[]; onDone: (changed: boolean) => void }) {
  const [name, setName] = useState(t.name);
  const [busy, setBusy] = useState(false);
  const [serverErr, setServerErr] = useState<string | null>(null);
  const fieldErr = name === t.name ? null : templateNameError(name, others);
  const unchanged = name === t.name;
  const save = async () => {
    if (unchanged || fieldErr) return;
    setBusy(true); setServerErr(null);
    try {
      await api.mt.boxTemplates.rename(t.id, { name });
      notifications.show({ color: 'green', title: 'Template renamed', message: `${t.name} is now ${name}. Nothing in Azure changed.` });
      onDone(true);
    } catch (e) {
      setServerErr(e instanceof ApiError && e.code === 'TEMPLATE_NAME_TAKEN' ? 'A template with this name already exists.' : e instanceof Error ? e.message : 'the rename failed');
      setBusy(false);
    }
  };
  return (
    <Stack gap={4}>
      <TextInput
        size="xs" label="Template name" value={name} maxLength={TEMPLATE_NAME_MAX} error={fieldErr ?? serverErr} data-autofocus
        description={`Allowed: ${TEMPLATE_NAME_ALLOWED}.`}
        onChange={(e) => { setServerErr(null); setName(e.currentTarget.value.toLowerCase().replace(/[^a-z0-9-]/g, '')); }}
        onKeyDown={(e) => { if (e.key === 'Enter') void save(); if (e.key === 'Escape') onDone(false); }}
      />
      <Group gap={6}>
        <Button size="compact-xs" loading={busy} disabled={unchanged || !!fieldErr} onClick={() => void save()}>Save</Button>
        <Button size="compact-xs" variant="default" disabled={busy} onClick={() => onDone(false)}>Cancel</Button>
      </Group>
    </Stack>
  );
}

function DeleteTemplateDialog({ template, onClose, onDeleted }: { template: BoxTemplateV1 | null; onClose: () => void; onDeleted: () => void }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { setBusy(false); setErr(null); }, [template]);
  return (
    <Modal opened={!!template} onClose={onClose} title="Delete template" centered>
      {template ? (
        <Stack gap="xs">
          <TypedNameConfirm
            name={template.name} title="Delete this template — this cannot be undone" actionLabel="Delete template" busy={busy}
            consequences={['Deletes only the template. Nothing in Azure changes.', 'Boxes and activity records that came from it keep their history and show “template deleted”.']}
            onConfirm={() => {
              setBusy(true); setErr(null);
              api.mt.boxTemplates.remove(template.id).then(
                () => { notifications.show({ color: 'green', title: 'Template deleted', message: `${template.name} was deleted. Nothing in Azure changed.` }); onDeleted(); },
                (e: unknown) => { setErr(e instanceof Error ? e.message : 'the delete failed'); setBusy(false); },
              );
            }}
          />
          {err ? <Alert {...ALERT_A11Y} color="red" variant="light" title="Could not delete the template">{err}</Alert> : null}
          <Group><Button size="xs" variant="subtle" onClick={onClose}>Cancel</Button></Group>
        </Stack>
      ) : null}
    </Modal>
  );
}
