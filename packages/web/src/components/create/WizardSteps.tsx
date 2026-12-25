import { useEffect, useState, type CSSProperties, type ReactNode } from 'react';
import {
  Anchor, Badge, Button, Chip, Collapse, Group, NumberInput, Radio, SegmentedControl, Select, SimpleGrid, Stack, Text, TextInput, UnstyledButton,
} from '@mantine/core';
import { regionLabel, type BoxPriorityV1, type BoxTemplateV1 } from '@idlezero/contracts';
import { api } from '../../api';
import { debugLog } from '../../lib/debug';
import { hasReattachableDisk, knownValue, referenceBlockedReason, whatItCreatesLine } from '../../lib/boxTemplates';
import { formatSavedAt } from '../templates/TemplateDetailsDrawer';
import {
  DATA_LABEL, TECH_LABEL, TOLERANCE_LABEL, USERS_LABEL, WORKLOAD_LABEL,
  type DataKey, type SizingAdvice, type SizingOption, type TechKey, type ToleranceKey, type UsersKey, type WorkloadKey,
} from '../../ui-model/sizing-advice';
import {
  IDLE_LABEL, PURPOSES, SCHEDULE_LABEL, WORKLOAD_TYPE_LABEL, effectiveIdleChoice, fmtHourly, fmtMoney, wakeDomainFor, wakeNameProblem,
  workloadTypeFor, type IdleChoice, type ItemisedEstimate, type ScheduleChoice, type WakeDomains, type WizardAnswers,
} from './wizard-model';
import type { CreateWizardProps } from './CreateWizard';

/** The five step bodies of the create wizard (Mock 2 `wStep(i)`). Each only renders and reports; the screen owns the state. */

type SetAnswers = (fn: (a: WizardAnswers) => WizardAnswers) => void;
export type OptionPrice = { s: 'loading' } | { s: 'error' } | { s: 'ok'; spotHourly: number | null; onDemandHourly: number | null };

/** The selectable card of the mock (`.opt` / `.opt.on`). */
function optStyle(on: boolean, disabled = false): CSSProperties {
  return {
    display: 'block', width: '100%', height: '100%', textAlign: 'left', padding: 12, borderRadius: 10,
    border: `1.5px solid ${on ? 'var(--mantine-primary-color-filled)' : 'var(--mantine-color-default-border)'}`,
    boxShadow: on ? '0 0 0 3px color-mix(in srgb, var(--mantine-primary-color-filled) 18%, transparent)' : undefined,
    background: 'var(--mantine-color-body)', opacity: disabled ? 0.6 : 1, cursor: disabled ? 'not-allowed' : 'pointer',
  };
}

const softBox: CSSProperties = { background: 'var(--mantine-color-gray-0)', borderRadius: 10, padding: '12px 14px' };

/** One labelled chip question; `multiple` = pick any, else one (a radio group). */
function ChipQuestion<K extends string>({ label, hint, options, labels, value, onChange, disabled }: {
  label: string; hint?: string; options: readonly K[]; labels: Record<K, string>;
  value: K[] | K | null; onChange: (v: K[] | K) => void; disabled?: readonly K[];
}) {
  const multiple = Array.isArray(value);
  return (
    <div role="group" aria-label={label}>
      <Text size="sm" fw={700}>{label}{hint ? <Text span size="sm" c="dimmed" fw={400}> {hint}</Text> : null}</Text>
      <Group gap={6} mt={6} mb="sm">
        {multiple ? (
          <Chip.Group multiple value={value as string[]} onChange={(v) => onChange(v as K[])}>
            {options.map((k) => <Chip key={k} value={k} size="sm" disabled={disabled?.includes(k)}>{labels[k]}</Chip>)}
          </Chip.Group>
        ) : (
          <Chip.Group value={(value as string | null) ?? ''} onChange={(v) => onChange(v as K)}>
            {options.map((k) => <Chip key={k} value={k} size="sm" disabled={disabled?.includes(k)}>{labels[k]}</Chip>)}
          </Chip.Group>
        )}
      </Group>
    </div>
  );
}

// ── Step 1 · Purpose ─────────────────────────────────────────────────────────────────────────────────────────────────

export function PurposeStep({ answers, setAnswers, draft, plan, ratio, ratioSize, onDemandAllowed, priority, onPriority, onStartTemplate, onOpenTemplates }: {
  answers: WizardAnswers; setAnswers: SetAnswers; draft: ReactNode; plan: { used: number; max: number | null } | null;
  ratio: number | null; ratioSize: string; onDemandAllowed: boolean; priority: BoxPriorityV1; onPriority: (p: BoxPriorityV1) => void;
  onStartTemplate?: (id: string) => void; onOpenTemplates?: () => void;
}) {
  const sel = PURPOSES.find((x) => x.key === answers.purpose) ?? PURPOSES[0];
  const choose = (key: WizardAnswers['purpose']) => {
    const card = PURPOSES.find((x) => x.key === key) ?? PURPOSES[0];
    // on-demand is ONLY ever the production answer someone gave: leaving production returns the purchase to spot
    if (key !== 'prod' && answers.prodChoice === 'on-demand' && priority === 'on-demand') onPriority('spot');
    setAnswers((a) => ({ ...a, purpose: key, schedule: a.scheduleTouched ? a.schedule : card.schedule, prodChoice: key === 'prod' ? a.prodChoice : null }));
  };
  const onProd = (v: 'on-demand' | 'spot') => {
    setAnswers((a) => ({ ...a, prodChoice: v }));
    onPriority(v === 'on-demand' ? 'on-demand' : 'spot');
  };
  return (
    <Stack gap="sm">
      {draft || plan ? (
        <Group justify="space-between" align="flex-start" gap="sm" wrap="wrap">
          <div style={{ flex: '1 1 320px', minWidth: 0 }}>{draft}</div>
          {plan ? <Text size="sm" c="dimmed">{plan.max === null ? `Machines: ${plan.used} · no limit on your plan` : `Machine limit: ${plan.used} / ${plan.max}`}</Text> : null}
        </Group>
      ) : null}
      <Text size="sm"><b>What are you setting this machine up for?</b> <Text span size="sm" c="dimmed">From your answer we suggest the size, schedule and protection.</Text></Text>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 10 }}>
        {PURPOSES.map((p) => (
          <UnstyledButton key={p.key} style={optStyle(p.key === answers.purpose)} aria-pressed={p.key === answers.purpose} onClick={() => choose(p.key)}>
            <Text fw={700} size="sm">{p.label}</Text>
            <Text size="sm" c="dimmed">{p.sub}</Text>
            <Text size="xs" mt={6}>{p.line}</Text>
          </UnstyledButton>
        ))}
      </div>
      {answers.purpose === 'prod' ? (
        <div style={{ ...softBox, background: 'var(--mantine-color-yellow-0)' }} role="region" aria-label="Spot interruption warning">
          <Text size="sm" fw={700}>Production: a spot machine can be taken back at any moment.</Text>
          <Text size="sm">
            When Azure needs the capacity it stops a spot machine with a 30-second notice — the data disk keeps your data, the running
            work stops. If your users cannot accept that, choose one of these two:
          </Text>
          <Group gap={6} mt="xs" mb={6} role="radiogroup" aria-label="Production purchase choice">
            <Chip.Group value={answers.prodChoice ?? ''} onChange={(v) => onProd(v as 'on-demand' | 'spot')}>
              <Chip value="on-demand" size="sm" disabled={!onDemandAllowed}>
                {`Choose on-demand knowingly${ratio !== null ? ` · ~${ratio}× more expensive` : ''}`}
              </Chip>
              <Chip value="spot" size="sm">Stay on spot, I accept interruptions</Chip>
            </Chip.Group>
          </Group>
          <Text size="xs" c="dimmed">
            We never switch to on-demand on our own — it is only ever your choice.{' '}
            {ratio !== null
              ? `~${ratio}× is the on-demand ÷ spot list price of ${ratioSize}, compute only.`
              : 'No price ratio is shown: the spot or on-demand price of this size is not known right now.'}
          </Text>
          <Text size="xs" c="dimmed" mt={4}>
            {onDemandAllowed
              ? 'On-demand can be created as a mock today; creating a real on-demand machine is a separate, later step.'
              : 'On-demand is not available yet for a real (live) machine — the server refuses a live on-demand create today. Stay on spot, or switch Provision to Mock on the last step to try it.'}
          </Text>
          {answers.prodChoice === null ? <Text size="xs" c="red.8" mt={4}>Choose one of the two to continue.</Text> : null}
        </div>
      ) : (
        <Text size="sm" c="dimmed">Selected: <b>{sel.label}</b>. It is saved with the machine as its environment (and as an “environment” tag on a real machine).</Text>
      )}
      {onStartTemplate ? <TemplateStarts onStartTemplate={onStartTemplate} onOpenTemplates={onOpenTemplates} /> : null}
    </Stack>
  );
}

/** "Or start from a saved template" — the templates feature's own list and its Start again (which opens the prefilled form). */
function TemplateStarts({ onStartTemplate, onOpenTemplates }: { onStartTemplate: (id: string) => void; onOpenTemplates?: () => void }) {
  const [load, setLoad] = useState<{ s: 'loading' } | { s: 'error' } | { s: 'ok'; list: BoxTemplateV1[] }>({ s: 'loading' });
  useEffect(() => {
    let live = true;
    Promise.resolve(api.mt.boxTemplates?.list?.()).then(
      (list) => { if (live) setLoad(Array.isArray(list) ? { s: 'ok', list } : { s: 'error' }); },
      () => { if (live) setLoad({ s: 'error' }); },
    );
    return () => { live = false; };
  }, []);
  return (
    <div style={{ marginTop: 8 }}>
      <Group justify="space-between" gap="xs">
        <Text size="sm" fw={700}>Or start from a saved template</Text>
        {onOpenTemplates ? <Anchor component="button" type="button" size="sm" onClick={onOpenTemplates}>All templates (rename, delete)</Anchor> : null}
      </Group>
      {load.s === 'loading' ? <Text size="sm" c="dimmed" mt={6}>Loading templates…</Text> : null}
      {load.s === 'error' ? <Text size="sm" c="dimmed" mt={6}>Saved templates could not be read right now.</Text> : null}
      {load.s === 'ok' && load.list.length === 0 ? <Text size="sm" c="dimmed" mt={6}>No saved templates yet — a template is saved when you delete a machine.</Text> : null}
      {load.s === 'ok' && load.list.length > 0 ? (
        <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="sm" mt={8}>
          {load.list.slice(0, 4).map((t) => {
            const dd = knownValue(t.settings.dataDisk);
            const diskNote = hasReattachableDisk(t) ? 'Its old data disk is kept — you will be asked whether to re-attach it.'
              : referenceBlockedReason(t) ?? (dd?.kind === 'none' ? 'No data disk.' : 'Starts with an empty data disk.');
            return (
              <div key={t.id} style={optStyle(false)} role="region" aria-label={`Saved template ${t.name}`}>
                <Group justify="space-between" gap="xs" wrap="nowrap">
                  <Text fw={700} size="sm" truncate>{t.name}</Text>
                  <Button size="compact-xs" variant="default" onClick={() => onStartTemplate(t.id)}>Start again</Button>
                </Group>
                <Text size="xs" c="dimmed">Saved {formatSavedAt(t.createdAt)} · {whatItCreatesLine(t)}</Text>
                <Text size="xs" mt={2}>{diskNote}</Text>
              </div>
            );
          })}
        </SimpleGrid>
      ) : null}
    </div>
  );
}

// ── Step 2 · What will you run ───────────────────────────────────────────────────────────────────────────────────────

const WORKLOADS: readonly WorkloadKey[] = ['web', 'db', 'compose', 'k8s', 'jobs', 'ide'];
const TECHS: readonly TechKey[] = ['node', 'dotnet', 'java', 'python', 'postgres', 'mysql', 'redis', 'mongodb', 'unsure'];
const USERS: readonly UsersKey[] = ['me', 'few', 'many', 'crowd', 'unsure'];
const DATA: readonly DataKey[] = ['here', 'external', 'unsure'];
const TOLERANCE: readonly ToleranceKey[] = ['yes', 'no', 'unsure'];

export function AnswersStep({ answers, setAnswers, onOpenFullForm }: { answers: WizardAnswers; setAnswers: SetAnswers; onOpenFullForm: () => void }) {
  return (
    <Stack gap={0}>
      <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="lg">
        <div>
          <ChipQuestion label="What will you run?" hint="(pick any)" options={WORKLOADS} labels={WORKLOAD_LABEL} value={answers.workloads}
            onChange={(v) => setAnswers((a) => ({ ...a, workloads: v as WorkloadKey[] }))} />
          <ChipQuestion label="Which technologies?" options={TECHS} labels={TECH_LABEL} value={answers.techs}
            onChange={(v) => setAnswers((a) => ({ ...a, techs: v as TechKey[] }))} />
        </div>
        <div>
          <ChipQuestion label="How many people use it at the same time?" options={USERS} labels={USERS_LABEL} value={answers.users}
            onChange={(v) => setAnswers((a) => ({ ...a, users: v as UsersKey }))} />
          <ChipQuestion label="Does the data live on this machine?" options={DATA} labels={DATA_LABEL} value={answers.data}
            onChange={(v) => setAnswers((a) => ({ ...a, data: v as DataKey }))} />
          <ChipQuestion label="Does your app cope with interruptions?" options={TOLERANCE} labels={TOLERANCE_LABEL} value={answers.tolerance}
            onChange={(v) => setAnswers((a) => ({ ...a, tolerance: v as ToleranceKey }))} />
        </div>
      </SimpleGrid>
      <Text size="sm" c="dimmed">
        If you pick “Not sure” (or skip a question), we suggest a size that stays on the safe side. Know the technical details?{' '}
        <Anchor component="button" type="button" size="sm" onClick={onOpenFullForm}>choose a size directly</Anchor>.
      </Text>
    </Stack>
  );
}

// ── Step 3 · Our recommendation ──────────────────────────────────────────────────────────────────────────────────────

export function RecommendationStep({ advice, size, priceOf, availability, onPick, region, regionOptions, onRegion, placement, explorerOpen, onToggleExplorer, explorer, sizeProblem }: {
  advice: SizingAdvice; size: string; priceOf: (size: string) => OptionPrice; availability: (size: string) => 'ok' | 'unavailable' | 'unknown';
  onPick: (o: SizingOption) => void; region: string; regionOptions: { value: string; label: string }[]; onRegion: (r: string) => void;
  placement: ReactNode; explorerOpen: boolean; onToggleExplorer: () => void; explorer: ReactNode; sizeProblem: string | null;
}) {
  const tier = advice.recommended.label.replace(/^Recommended: /, '');
  const priceText = (p: OptionPrice, k: 'spotHourly' | 'onDemandHourly') => (p.s === 'loading' ? '…' : p.s === 'error' ? '—' : fmtHourly(p[k]));
  return (
    <Stack gap="sm">
      <SimpleGrid cols={{ base: 1, sm: 3 }} spacing="sm">
        {advice.options.map((o) => {
          const on = o.size === size;
          const blocked = availability(o.size) === 'unavailable';
          const p = priceOf(o.size);
          const od = p.s === 'ok' && p.onDemandHourly !== null ? fmtHourly(p.onDemandHourly) : null;
          return (
            <UnstyledButton key={o.key} style={optStyle(on, blocked)} aria-pressed={on} disabled={blocked} onClick={() => onPick(o)}
              aria-label={`${o.label}: ${o.vCpus} vCPU, ${o.ramGiB} GiB (${o.size})`}>
              <Text fw={700} size="sm">{o.label}</Text>
              <Text size="sm" c="dimmed">{o.vCpus} vCPU · {o.ramGiB} GiB{o.key === 'recommended' && advice.dataDisk.sizeGb > 0 ? ` + ${advice.dataDisk.sizeGb} GiB data disk` : ''}</Text>
              <Text size="xs" c="dimmed">{o.size}</Text>
              <Text fw={700} size="sm" my={6}>{priceText(p, 'spotHourly')} <Text span size="xs" c="dimmed" fw={400}>spot, while running</Text></Text>
              {od ? <Text size="xs" c="dimmed">on-demand {od}</Text> : null}
              <Text size="xs" mt={4}>{blocked ? `Not available in ${regionLabel(region)} for this subscription.` : o.note}</Text>
            </UnstyledButton>
          );
        })}
      </SimpleGrid>
      <div style={softBox}>
        <Text size="sm" fw={700}>Why {tier}?</Text>
        <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
          {advice.reasons.map((r) => <li key={r}><Text size="sm" span>{r}</Text></li>)}
        </ul>
        {advice.gpuNote ? <Text size="sm" mt={6} fw={600}>{advice.gpuNote}</Text> : null}
      </div>
      <div>
        <Group gap="xs" align="center" wrap="wrap">
          <Text size="sm" fw={700}>Region:</Text>
          <Select aria-label="Region" size="xs" w={220} data={regionOptions} value={region} onChange={(v) => { if (v) onRegion(v); }} searchable />
        </Group>
        {/* the existing spot-capacity advice for THIS size in THIS region is the region's reason — advice, never a gate */}
        {placement}
      </div>
      <div>
        <UnstyledButton onClick={onToggleExplorer} aria-expanded={explorerOpen} aria-controls="size-explorer-panel">
          <Text size="sm" fw={700}>All sizes (advanced) {explorerOpen ? '⌃' : '⌄'}</Text>
        </UnstyledButton>
        {explorer}
      </div>
      {sizeProblem ? <Text size="xs" c="red">{sizeProblem}</Text> : null}
      <Text size="xs" c="dimmed">List price, compute only. A size whose price is not known shows “—”, never $0.</Text>
    </Stack>
  );
}

// ── Step 4 · Your data ───────────────────────────────────────────────────────────────────────────────────────────────

export function DataStep({ dataDisk, dataDiskControl }: { dataDisk: CreateWizardProps['dataDisk']; dataDiskControl: ReactNode }) {
  const hasDisk = dataDisk.kind !== 'none';
  const classes: { bg: string; fg: string; title: string; what: string; body: string }[] = [
    { bg: 'var(--mantine-color-teal-0)', fg: 'var(--mantine-color-teal-9)', title: 'Persistent',
      what: dataDisk.kind === 'new' ? `Data disk ${dataDisk.sizeGb} GiB · /data` : dataDisk.kind === 'kept' ? `Kept disk ${dataDisk.label} · /data` : 'Data disk · /data (none chosen yet)',
      body: 'Survives sleep, eviction and restarts. When you delete the machine you can keep it — a kept disk keeps billing until you delete it.' },
    { bg: 'var(--mantine-color-yellow-0)', fg: 'var(--mantine-color-yellow-9)', title: 'Wiped on sleep',
      what: 'Temporary disk · /mnt (on sizes that have one)', body: 'Emptied on every sleep and eviction. Only for caches and temporary files.' },
    { bg: 'var(--mantine-color-red-0)', fg: 'var(--mantine-color-red-9)', title: 'Deleted with the machine',
      what: 'OS disk · /, /home', body: 'Installed packages and settings. A machine’s settings can be saved as a template; its files are not.' },
  ];
  const checks: { mark: string; title: ReactNode; note: string }[] = [
    { mark: hasDisk ? '✓' : '☐', title: 'Put your data under /data (the data disk)',
      note: hasDisk ? 'Recommended: a database writes its data to the persistent disk.' : 'No data disk is chosen — add one below if anything here must survive a restart.' },
    { mark: '—', title: <>Nightly backup (snapshot) <Badge size="xs" variant="light" color="gray">New · not available</Badge></>,
      note: 'Not built yet. Manual snapshots exist today on the machine’s page; an automatic nightly backup does not.' },
    { mark: '✓', title: 'Delete protection', note: 'Always on: deleting the machine needs its name typed.' },
  ];
  return (
    <Stack gap="sm">
      <Text size="sm"><b>Which data is lost when?</b> <Text span size="sm" c="dimmed">Place what you install accordingly.</Text></Text>
      <SimpleGrid cols={{ base: 1, sm: 3 }} spacing="sm">
        {classes.map((c) => (
          <div key={c.title} style={{ background: c.bg, borderRadius: 10, padding: 12 }}>
            <Text fw={700} size="sm" style={{ color: c.fg }}>{c.title}</Text>
            <Text fw={600} size="sm" my={4}>{c.what}</Text>
            <Text size="xs">{c.body}</Text>
          </div>
        ))}
      </SimpleGrid>
      <div style={{ border: '1px solid var(--mantine-color-default-border)', borderRadius: 10 }}>
        {checks.map((r, i) => (
          <Group key={i} gap="sm" wrap="nowrap" align="flex-start" p="sm" style={i > 0 ? { borderTop: '1px solid var(--mantine-color-default-border)' } : undefined}>
            <Text fw={700} w={18} aria-hidden>{r.mark}</Text>
            <div style={{ flex: 1, minWidth: 0 }}>
              <Text component="div" size="sm" fw={700}>{r.title}</Text>
              <Text size="sm" c="dimmed">{r.note}</Text>
            </div>
          </Group>
        ))}
      </div>
      {dataDiskControl}
    </Stack>
  );
}

// ── Step 5 · Time and summary ────────────────────────────────────────────────────────────────────────────────────────

const ALL_TZ = (() => { try { return (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.('timeZone') ?? ['UTC']; } catch { return ['UTC']; } })();
const SCHEDULES: readonly ScheduleChoice[] = ['weekdays', 'always', 'manual'];
const IDLES: readonly IdleChoice[] = ['org', '30', '60', 'never'];

/**
 * UI-F-008 — the wake address of the new machine: `<name>.<domain>` on the chosen account's verified domain. None → the note that
 * says so; one → shown (it follows the typed name); several → a required choice. A name that cannot be an address is warned about.
 */
function WakeAddress({ wake, name, pickedId, onPick }: { wake: WakeDomains; name: string; pickedId: string | null; onPick: (id: string | null) => void }) {
  if (wake.state === 'loading') return <Text size="xs" c="dimmed" mt={6} mb="sm">Checking this account’s verified domains…</Text>;
  if (wake.state === 'error') {
    return <Text size="xs" c="dimmed" mt={6} mb="sm">Couldn’t read your domains, so this machine gets no wake address now — you can map one on the Domains screen after create.</Text>;
  }
  if (wake.domains.length === 0) {
    return <Text size="xs" c="dimmed" mt={6} mb="sm">No verified domain on this account — this machine gets no wake address. Add and verify a domain on the Domains screen.</Text>;
  }
  const chosen = wakeDomainFor(wake, pickedId);
  const problem = chosen ? wakeNameProblem(name) : null;
  return (
    <Stack gap={4} mt={6} mb="sm">
      {wake.domains.length > 1 ? (
        <Select
          label="Wake address domain" required placeholder="Choose a domain" data={wake.domains.map((d) => ({ value: d.id, label: d.domain }))} value={chosen?.id ?? null}
          onChange={(v) => { debugLog('create.wizard.wake.domain', { domainId: v }); onPick(v); }}
        />
      ) : null}
      {chosen ? <Text size="sm">Wakes at <Text span fw={700}>{name || '<name>'}.{chosen.domain}</Text> — it starts (about 60 s) when someone opens that address while it sleeps.</Text> : null}
      {problem ? <Text size="xs" c="orange.9">{problem}</Text> : null}
    </Stack>
  );
}

export function TimeStep(p: CreateWizardProps & {
  items: ItemisedEstimate | null; purposeLabel: string; machineWords: string; locationWords: string; disksWords: string;
}) {
  const { answers: a, setAnswers, items } = p;
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const scheduleNote = a.schedule === 'weekdays'
    ? `Runs 08:00–20:00 on weekdays (${a.tz}) and sleeps outside those hours.`
    : a.schedule === 'always' ? 'Starts now and runs until you stop it.' : 'Starts once now; after you stop it, it runs only when you start it.';
  const cur = items?.currency ?? null;
  // the M9 workload this create applies (the same words as the box page's Workload card); none named → the server default
  const wt = workloadTypeFor(a.workloads);
  const workloadWords = wt ? `${WORKLOAD_TYPE_LABEL[wt]}, from your answers on step 2` : `${WORKLOAD_TYPE_LABEL.serving}, the default when no workload is named`;
  // UI-F-005: the idle choice the request carries (the organisation default sends nothing). 30/60 min only for a dev box; nothing
  // but the organisation default for someone who may not set the idle policy (the box page's Idle card rule: org-admin).
  const idle = effectiveIdleChoice(a.idle, wt, p.canSetIdle);
  const idleDisabled: IdleChoice[] = !p.canSetIdle ? ['30', '60', 'never'] : wt !== 'interactive' ? ['30', '60'] : [];
  // UI-F-008: the wake address the create will ask for, repeated in the summary ('—' while the domains are read or none is picked)
  const wakeDomain = wakeDomainFor(p.wake, a.wakeDomainId);
  const wakeWords = wakeDomain ? `${p.name || '<name>'}.${wakeDomain.domain}`
    : p.wake.state === 'ok' && p.wake.domains.length === 0 ? 'None (no verified domain on this account)'
      : p.wake.state === 'error' ? 'None (domains could not be read)' : '—';
  const idleNote = !p.canSetIdle
    ? 'Only an organisation admin can set this; the box follows the organisation default.'
    : wt !== 'interactive'
      ? `Serving and cluster boxes stay awake unless the organisation’s idle default includes that workload (this one: ${workloadWords}).`
      : idle === 'org'
        ? 'The box follows your organisation’s idle default; you can change it later on the machine’s page (its Idle card).'
        : idle === 'never'
          ? 'Idle sleep is off for this box — it still stops when its schedule window closes, when you stop it, or when spot capacity takes it back.'
          : `It sleeps after ${idle} minutes without use: compute stops, disk + IP keep billing.`;
  return (
    <SimpleGrid cols={{ base: 1, md: 2 }} spacing="lg">
      <div>
        <ChipQuestion label="When should it run?" options={SCHEDULES} labels={SCHEDULE_LABEL} value={a.schedule}
          onChange={(v) => setAnswers((x) => ({ ...x, schedule: v as ScheduleChoice, scheduleTouched: true }))} />
        <Text size="xs" c="dimmed" mt={-6} mb="sm">{scheduleNote}</Text>
        <ChipQuestion label="When it is idle" options={IDLES} labels={IDLE_LABEL} value={idle} disabled={idleDisabled}
          onChange={(v) => { debugLog('create.wizard.idle', { choice: v, workload: wt ?? null }); setAnswers((x) => ({ ...x, idle: v as IdleChoice })); }} />
        <Text size="xs" c="dimmed" mt={-6} mb="sm">{idleNote}</Text>
        {/* UI-F-008: the address IS the wake — mapped at create, the machine wakes when it is opened. One answer, no separate choice. */}
        <Text size="sm" fw={700}>When its address is opened</Text>
        <WakeAddress wake={p.wake} name={p.name} pickedId={a.wakeDomainId} onPick={(id) => setAnswers((x) => ({ ...x, wakeDomainId: id }))} />

        <UnstyledButton onClick={() => setAdvancedOpen((o) => !o)} aria-expanded={advancedOpen} aria-controls="wizard-advanced" mt="xs">
          <Text size="sm" fw={700}>Advanced settings {advancedOpen ? '⌃' : '⌄'}</Text>
        </UnstyledButton>
        <Collapse in={advancedOpen} id="wizard-advanced">
          <Stack gap="sm" mt="sm">
            {p.accountsError ? (
              <Group gap="sm">
                <Text size="sm" c="red.8">Couldn’t load cloud accounts.</Text>
                <Button size="compact-xs" variant="default" onClick={p.onRetryAccounts}>Retry</Button>
              </Group>
            ) : p.accounts && p.accounts.length === 0 ? (
              <Text size="sm" c="dimmed">No Azure account connected — connect one under Connections first.</Text>
            ) : (
              <Select label="Cloud account" data={p.accounts ?? []} value={p.accountId} onChange={p.onAccount} placeholder={p.accounts ? 'Select account' : 'Loading…'} />
            )}
            {p.noScope ? (
              <Text size="xs" c="dimmed">
                This account has no granted resource group: a real (live) create needs one — the mock path still works. The grant steps
                are on the full form (“Choose a size directly”).
              </Text>
            ) : null}
            <TextInput label="Box name" value={p.name} error={p.nameError} placeholder="devbox-ali" onChange={(e) => p.onName(e.currentTarget.value)} />
            {p.slots.sshKey}
            <div>
              <Text size="sm" fw={500} mb={4}>Allowed IP</Text>
              <SegmentedControl aria-label="Access" value={p.access} onChange={p.onAccess} data={[{ value: 'public', label: 'Public IP' }, { value: 'private', label: 'Private' }]} />
            </div>
            {p.slots.cidr}
            <Radio.Group
              label="Purchase" value={p.priority}
              onChange={(v) => {
                p.onPriority(v as BoxPriorityV1);
                if (a.purpose === 'prod') setAnswers((x) => ({ ...x, prodChoice: v === 'on-demand' ? 'on-demand' : 'spot' }));
              }}
            >
              <Stack gap={6} mt={6}>
                <Radio value="spot" label="Spot (recommended)" description="Cheapest; Azure may stop it with a 30-second notice when it needs the capacity." />
                <Radio
                  value="on-demand" label="On-demand" disabled={!p.onDemandAllowed && p.priority !== 'on-demand'}
                  description={p.onDemandAllowed
                    ? 'A regular machine: no eviction, bills the on-demand rate whenever running; a large monthly spend asks you to confirm.'
                    : 'Not available for a real (live) machine yet — the server refuses a live on-demand create today.'}
                />
              </Stack>
            </Radio.Group>
            <NumberInput
              label="Max spot price ($/hr)" hideControls min={-1} max={1000} step={0.01} value={p.maxPrice}
              description={p.priority === 'on-demand' ? 'Not applicable to on-demand' : '-1 = evicted on capacity only, never on price'}
              onChange={(v) => p.onMaxPrice(typeof v === 'number' ? v : -1)} disabled={p.priority === 'on-demand'}
            />
            <Select
              label="Timezone" description="The weekday schedule runs in this zone — defaults to your browser’s." searchable nothingFoundMessage="No zone"
              data={Array.from(new Set([a.tz, 'UTC', ...ALL_TZ]))} value={a.tz} onChange={(v) => { if (v) setAnswers((x) => ({ ...x, tz: v })); }}
            />
          </Stack>
        </Collapse>
      </div>

      <div style={softBox}>
        <Text fw={700}>Summary</Text>
        <dl style={{ display: 'grid', gridTemplateColumns: 'auto minmax(0, 1fr)', gap: '6px 14px', margin: '8px 0' }}>
          {([['Environment', p.purposeLabel], ['Machine', p.machineWords], ['Location', p.locationWords], ['Disks', p.disksWords], ['Idle', IDLE_LABEL[idle]], ['Wake address', wakeWords]] as const).map(([k, v]) => (
            <div key={k} style={{ display: 'contents' }}>
              <Text component="dt" size="sm" c="dimmed">{k}</Text>
              <Text component="dd" size="sm" fw={600} ta="right" m={0}>{v}</Text>
            </div>
          ))}
        </dl>
        <section aria-label="Estimated monthly cost">
          {p.dataDiskError ? (
            <Text size="sm" c="dimmed">Enter a valid data disk size on the “Your data” step to see the estimate.</Text>
          ) : items === null ? (
            <Text size="sm" c="dimmed">
              {p.estimateError ? 'Estimate unavailable right now — a running machine still bills compute + disk + IP, a sleeping one disk + IP. Unknown, never $0.' : 'Estimating…'}
            </Text>
          ) : (
            <Stack gap={2} style={{ opacity: p.estimating ? 0.55 : 1 }}>
              <Group gap={6} align="baseline">
                <Text fz={20} fw={800}>
                  {items.totalMonthly !== null ? `≈ ${fmtMoney(items.totalMonthly, cur, 0)} / month` : items.hours === null && items.floorMonthly !== null ? `≥ ${fmtMoney(items.floorMonthly, cur, 0)} / month` : '— / month'}
                </Text>
                {items.partial ? <Badge size="xs" color="yellow" variant="light">partial</Badge> : null}
              </Group>
              <Text size="xs">
                Compute {items.hours === null
                  ? `${fmtHourly(items.computePerHour)} per running hour — it depends on how long you run it`
                  : `${fmtMoney(items.computeMonthly, cur)} (${items.hours} h at the ${p.priority === 'spot' ? 'spot' : 'on-demand'} rate)`}
              </Text>
              <Text size="xs">Disk {fmtMoney(items.diskMonthly, cur)}{items.publicIp && items.ipMonthly === null && items.diskMonthly === null ? ` · disk + public IP together ${fmtMoney(items.floorMonthly, cur)}` : ''}</Text>
              <Text size="xs">Public IP {items.publicIp ? fmtMoney(items.ipMonthly, cur) : 'none (private machine)'}</Text>
              <Text size="xs" c="dimmed">Network excluded (billed separately; appears only in billed figures).</Text>
              <Text size="xs" c="dimmed">While asleep, disk{items.publicIp ? ' + IP' : ''} still bill ~{fmtHourly(items.asleepPerHour)}.</Text>
              {items.partial ? <Text size="xs" c="dimmed">Partial: some rates are unavailable right now — “—” means unknown, never $0.</Text> : null}
            </Stack>
          )}
        </section>
        <div style={{ marginTop: 10 }}>{p.slots.provision}</div>
        {p.slots.errors}
        {!p.canSubmit && p.missing.length > 0 ? (
          <Text size="xs" c="red.9" mt="xs">
            Before creating: {p.missing.join(', ')}.{' '}
            {!advancedOpen ? <Anchor component="button" type="button" size="xs" onClick={() => setAdvancedOpen(true)}>Open advanced settings</Anchor> : null}
          </Text>
        ) : null}
        <Group mt="sm">
          <Button disabled={!p.canSubmit} loading={p.submitting} onClick={p.onCreate}>Create machine</Button>
        </Group>
        <Text size="xs" c="dimmed" mt="xs">Creating a new machine on AWS is not available yet; existing AWS machines can be powered and scheduled.</Text>
      </div>
    </SimpleGrid>
  );
}
