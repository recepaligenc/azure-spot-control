import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Badge, Button, Card, Group, Stack, Text, UnstyledButton } from '@mantine/core';
import { useMediaQuery } from '@mantine/hooks';
import {
  BOX_ENVIRONMENT_LABEL, regionLabel, type BoxPriorityV1, type CostEstimateResultV1, type SelectedSizePriceV1,
} from '@idlezero/contracts';
import { api } from '../../api';
import { debugLog } from '../../lib/debug';
import { adviseSizing, type SizingOption } from '../../ui-model/sizing-advice';
import {
  SCHEDULE_LABEL, WIZARD_STEPS, fmtMoney, itemiseEstimate, onDemandRatio, scheduleFor, type ItemisedEstimate, type WakeDomains, type WizardAnswers,
} from './wizard-model';
import { AnswersStep, DataStep, PurposeStep, RecommendationStep, TimeStep, type OptionPrice } from './WizardSteps';

/**
 * THE GUIDED "NEW MACHINE" WIZARD (UI-P1-003 wave 6 — Mock 2, `create(m)` with m === 'm2'): five numbered steps
 * (Purpose · What will you run · Our recommendation · Your data · Time and summary), Back / Continue, and the "Your choices"
 * aside with the monthly estimate, which sits beside the steps from 1,100 px and below them on narrower screens.
 *
 * It owns NO create state of its own: every value it shows or changes is the create screen's (`SaasCreate`), and its Create
 * button runs that screen's one submission — the same request, validation, live/mock gate, plan limit and on-demand
 * confirmation as the full form, which stays one click away ("Choose a size directly"). The wizard only adds its answers
 * (kept by the screen in `answers`) and the additive request fields `environment`, `workloadType`, (UI-F-005) `idle` and (UI-F-008) `address`.
 */

export interface WizardAccountOption { value: string; label: string }

export interface CreateWizardProps {
  answers: WizardAnswers;
  setAnswers: (fn: (a: WizardAnswers) => WizardAnswers) => void;
  accounts: WizardAccountOption[] | null;
  accountsError: boolean;
  onRetryAccounts: () => void;
  accountId: string | null;
  onAccount: (id: string | null) => void;
  noScope: boolean;
  region: string;
  regionOptions: { value: string; label: string }[];
  onRegion: (region: string) => void;
  size: string;
  /** "4 vCPU · 16 GiB" for the selected size, '' when not known. */
  sizeSpec: string;
  onPickSize: (size: string) => void;
  sizeAvailability: (size: string) => 'ok' | 'unavailable' | 'unknown';
  sizeProblem: string | null;
  selectedPrice: SelectedSizePriceV1 | null;
  priority: BoxPriorityV1;
  onPriority: (p: BoxPriorityV1) => void;
  maxPrice: number;
  onMaxPrice: (n: number) => void;
  /** On-demand can be chosen only for a mock create — a real (live) on-demand create fails closed on the server today. */
  onDemandAllowed: boolean;
  provisionMode: 'mock' | 'live';
  name: string;
  onName: (v: string) => void;
  nameError: string | null;
  access: string;
  onAccess: (v: string) => void;
  osDiskGb: number;
  /** The data disk the request carries now: 0 = none; `kept` = an existing disk is re-attached. */
  dataDisk: { kind: 'none' } | { kind: 'new'; sizeGb: number } | { kind: 'kept'; label: string };
  onApplyDataDisk: (sizeGb: number) => void;
  /** The data-disk size is not creatable: no estimate is asked for and none is shown (never a number for it). */
  dataDiskError: string | null;
  estimateInput: { region: string; size: string; osDiskGb: number; dataDiskGb: number; priority: BoxPriorityV1 } | null;
  est: CostEstimateResultV1 | null;
  estimating: boolean;
  estimateError: boolean;
  plan: { used: number; max: number | null } | null;
  /** UI-F-005: the person may set a box's idle policy (the box page's Idle card rule: org-admin); else the org default applies. */
  canSetIdle: boolean;
  /** UI-F-008: the verified domains of the chosen account a new machine's wake address can be mapped under (step 5 shows or asks). */
  wake: WakeDomains;
  canSubmit: boolean;
  submitting: boolean;
  missing: string[];
  onCreate: () => void;
  onOpenFullForm: () => void;
  onStartTemplate?: (templateId: string) => void;
  onOpenTemplates?: () => void;
  explorerOpen: boolean;
  onToggleExplorer: () => void;
  slots: {
    /** Notes about an earlier create, the plan-limit panel — shown above every step. */
    top: ReactNode;
    /** The restored-draft banner (step 1). */
    draft: ReactNode;
    sshKey: ReactNode;
    cidr: ReactNode;
    provision: ReactNode;
    errors: ReactNode;
    placement: ReactNode;
    explorer: ReactNode;
    dataDisk: ReactNode;
  };
}

/** The selected size's label in the wizard's words: the option it is, else the size name. */
function sizeWords(size: string, options: readonly SizingOption[], spec: string): string {
  const opt = options.find((o) => o.size === size);
  const tier = opt ? opt.label.replace(/^Recommended: /, '') : null;
  const s = opt ? `${opt.vCpus} vCPU · ${opt.ramGiB} GiB` : spec;
  return [tier, s || size].filter(Boolean).join(' · ');
}

export function CreateWizard(p: CreateWizardProps) {
  const { answers: a, setAnswers } = p;
  const wide = useMediaQuery('(min-width: 68.75em)') ?? false; // 1,100 px: the aside sits beside the steps (BUILD-PLAN layout)

  // ── the recommendation (pure, rule-based) — recomputed from the answers; logged with how long it took ──
  const advice = useMemo(() => {
    const t0 = performance.now();
    const out = adviseSizing({ purpose: a.purpose, workloads: a.workloads, techs: a.techs, users: a.users, data: a.data, tolerance: a.tolerance });
    return { out, ms: Math.round((performance.now() - t0) * 1000) / 1000 };
  }, [a.purpose, a.workloads, a.techs, a.users, a.data, a.tolerance]);
  useEffect(() => {
    debugLog('create.wizard.recommendation', { purpose: a.purpose, options: advice.out.options.map((o) => o.size), recommended: advice.out.recommended.size, dataDiskGb: advice.out.dataDisk.sizeGb, notSure: advice.out.notSure, ms: advice.ms });
  }, [advice, a.purpose]);

  // ── step navigation: arriving at the recommendation applies it once, until the person picks a size themselves ──
  const prodUnanswered = a.purpose === 'prod' && a.prodChoice === null;
  const { sizeAvailability, onPickSize, onApplyDataDisk } = p;
  const goTo = (to: number) => {
    if (to === a.step || to < 0 || to >= WIZARD_STEPS.length) return;
    if (to > 0 && prodUnanswered) return; // production needs its explicit spot-or-on-demand answer first
    debugLog('create.wizard.step', { from: a.step + 1, to: to + 1 });
    if (to >= 2 && a.step < 2 && !a.sizePicked) {
      const order = [advice.out.recommended, advice.out.options[2], advice.out.options[0]];
      const pick = order.find((o) => sizeAvailability(o.size) !== 'unavailable') ?? advice.out.recommended;
      onPickSize(pick.size);
      onApplyDataDisk(advice.out.dataDisk.sizeGb);
    }
    setAnswers((x) => ({ ...x, step: to }));
  };

  // ── prices of the three options (the existing per-size price API; "—" when unknown, never $0) ──
  const [prices, setPrices] = useState<Record<string, OptionPrice>>({});
  const optionSizes = advice.out.options.map((o) => o.size).join(',');
  useEffect(() => {
    let live = true;
    for (const sz of optionSizes.split(',')) {
      const key = `${p.region}|${sz}`;
      setPrices((m) => (m[key] ? m : { ...m, [key]: { s: 'loading' } }));
      Promise.resolve(api.mt.cost.sizePrice?.(p.region, sz)).then(
        (r) => { if (live) setPrices((m) => ({ ...m, [key]: r ? { s: 'ok', spotHourly: r.spotHourly, onDemandHourly: r.onDemandHourly } : { s: 'error' } })); },
        () => { if (live) setPrices((m) => ({ ...m, [key]: { s: 'error' } })); },
      );
    }
    return () => { live = false; };
  }, [optionSizes, p.region]);
  const priceOf = (sz: string): OptionPrice => prices[`${p.region}|${sz}`] ?? { s: 'loading' };

  // ── the disk-only floor: the same config WITHOUT the public IP, so the IP's share can be itemised ──
  const [noIp, setNoIp] = useState<{ key: string; idle: number | null } | null>(null);
  const ei = p.estimateInput;
  const [eiRegion, eiSize, eiOs, eiData, eiPriority] = ei ? [ei.region, ei.size, ei.osDiskGb, ei.dataDiskGb, ei.priority] : [null, null, null, null, null];
  const noIpKey = ei ? `${eiRegion}|${eiSize}|${eiOs}|${eiData}|${eiPriority}` : null;
  const wantNoIp = p.access === 'public' && ei !== null;
  useEffect(() => {
    if (!wantNoIp || noIpKey === null || eiRegion === null || eiSize === null || eiOs === null || eiData === null || eiPriority === null) return undefined;
    let cancelled = false;
    const input = { region: eiRegion, size: eiSize, osDiskGb: eiOs, dataDiskGb: eiData, priority: eiPriority };
    const timer = setTimeout(() => {
      const t0 = performance.now();
      debugLog('create.wizard.estimate.requested', { kind: 'disk-only', size: input.size, region: input.region, priority: input.priority });
      Promise.resolve(api.mt.cost.estimate({ ...input, publicIp: false })).then(
        (r) => {
          debugLog('create.wizard.estimate.answered', { kind: 'disk-only', status: r?.status ?? null, ms: Math.round(performance.now() - t0) });
          if (!cancelled) setNoIp({ key: noIpKey, idle: r?.idleMonthly ?? null });
        },
        () => {
          debugLog('create.wizard.estimate.failed', { kind: 'disk-only', ms: Math.round(performance.now() - t0) });
          if (!cancelled) setNoIp({ key: noIpKey, idle: null });
        },
      );
    }, 400);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [wantNoIp, noIpKey, eiRegion, eiSize, eiOs, eiData, eiPriority]);

  const scheduleInput = scheduleFor(a.schedule, a.tz);
  const items: ItemisedEstimate | null = p.est
    ? itemiseEstimate(p.est, { publicIp: p.access === 'public', noIpIdle: noIp && noIp.key === noIpKey ? noIp.idle : null, schedule: a.schedule, scheduleInput })
    : null;

  const purposeLabel = BOX_ENVIRONMENT_LABEL[a.purpose];
  const options = advice.out.options;
  const machineWords = sizeWords(p.size, options, p.sizeSpec);
  const purchaseWords = p.priority === 'spot' ? 'Spot' : 'On-demand';
  const dataWords = p.dataDisk.kind === 'none' ? 'No data disk' : p.dataDisk.kind === 'kept' ? `Kept disk ${p.dataDisk.label} (persistent)` : `Separate data disk, ${p.dataDisk.sizeGb} GiB (persistent)`;
  const ratio = onDemandRatio(p.selectedPrice && p.selectedPrice.size === p.size ? p.selectedPrice : null);

  const body = (() => {
    switch (a.step) {
      case 0: return (
        <PurposeStep
          answers={a} setAnswers={setAnswers} draft={p.slots.draft} plan={p.plan} ratio={ratio} ratioSize={p.size}
          onDemandAllowed={p.onDemandAllowed} priority={p.priority} onPriority={p.onPriority}
          onStartTemplate={p.onStartTemplate} onOpenTemplates={p.onOpenTemplates}
        />
      );
      case 1: return <AnswersStep answers={a} setAnswers={setAnswers} onOpenFullForm={p.onOpenFullForm} />;
      case 2: return (
        <RecommendationStep
          advice={advice.out} size={p.size} priceOf={priceOf} availability={p.sizeAvailability}
          onPick={(o) => { debugLog('create.wizard.size.picked', { option: o.key, size: o.size }); p.onPickSize(o.size); setAnswers((x) => ({ ...x, sizePicked: true })); }}
          region={p.region} regionOptions={p.regionOptions} onRegion={p.onRegion} placement={p.slots.placement}
          explorerOpen={p.explorerOpen} onToggleExplorer={p.onToggleExplorer} explorer={p.slots.explorer} sizeProblem={p.sizeProblem}
        />
      );
      case 3: return <DataStep dataDisk={p.dataDisk} dataDiskControl={p.slots.dataDisk} />;
      default: return (
        <TimeStep
          {...p} answers={a} items={items} purposeLabel={purposeLabel} machineWords={`${purchaseWords} · ${machineWords}`}
          locationWords={`Azure · ${regionLabel(p.region)}`}
          disksWords={`${p.osDiskGb} GiB system${p.dataDisk.kind === 'none' ? '' : p.dataDisk.kind === 'kept' ? ` + kept disk ${p.dataDisk.label}` : ` + ${p.dataDisk.sizeGb} GiB data`}`}
        />
      );
    }
  })();

  const header = (
    <Group justify="space-between" gap="xs" wrap="wrap" mb="md" component="nav" aria-label="Wizard steps">
      {WIZARD_STEPS.map((label, i) => {
        const done = i < a.step;
        const current = i === a.step;
        const reached = i <= a.step;
        return (
          <UnstyledButton
            key={label} onClick={() => goTo(i)} aria-label={`Step ${i + 1}: ${label}${done ? ' (done)' : ''}`} aria-current={current ? 'step' : undefined}
            disabled={i > 0 && prodUnanswered}
            style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 700, color: reached ? 'var(--mantine-primary-color-filled)' : 'var(--mantine-color-dimmed)' }}
          >
            <span
              aria-hidden
              style={{
                width: 28, height: 28, borderRadius: '50%', display: 'grid', placeItems: 'center', border: '2px solid currentColor', flex: 'none',
                background: done ? 'var(--mantine-primary-color-filled)' : 'var(--mantine-color-body)', color: done ? 'var(--mantine-primary-color-contrast)' : 'inherit',
              }}
            >{done ? '✓' : i + 1}</span>
            <Text span fw={700} size="sm" visibleFrom="lg">{label}</Text>
          </UnstyledButton>
        );
      })}
    </Group>
  );

  const nav = (
    <Group mt="md" gap="sm">
      <Text size="sm" c="dimmed">Step {a.step + 1} / {WIZARD_STEPS.length} · {WIZARD_STEPS[a.step]}</Text>
      <span style={{ flex: 1 }} />
      {a.step > 0 ? <Button variant="default" onClick={() => goTo(a.step - 1)}>Back</Button> : null}
      {a.step < WIZARD_STEPS.length - 1 ? <Button onClick={() => goTo(a.step + 1)} disabled={a.step === 0 && prodUnanswered}>Continue</Button> : null}
    </Group>
  );

  const estimateFigure = a.step < 2 ? null : items;
  const aside = (
    <Card withBorder component="aside" aria-label="Your choices" style={wide ? { position: 'sticky', top: 0 } : undefined}>
      <Text fw={700} mb="xs">Your choices</Text>
      <dl style={{ display: 'grid', gridTemplateColumns: 'auto minmax(0, 1fr)', gap: '6px 14px', margin: 0 }}>
        {([
          ['Purpose', purposeLabel],
          ['Size', a.step >= 2 ? machineWords : '—'],
          ['Data', a.step >= 3 ? dataWords : '—'],
          ['Schedule', a.step >= 4 ? SCHEDULE_LABEL[a.schedule] : '—'],
          ['Purchase', purchaseWords],
        ] as const).map(([k, v]) => (
          <div key={k} style={{ display: 'contents' }}>
            <Text component="dt" size="sm" c="dimmed">{k}</Text>
            <Text component="dd" size="sm" fw={600} ta="right" m={0}>{v}</Text>
          </div>
        ))}
      </dl>
      <div style={{ marginTop: 10, paddingTop: 10, borderTop: '1px solid var(--mantine-color-default-border)' }}>
        <Text size="sm" c="dimmed">Estimated monthly</Text>
        {estimateFigure === null ? (
          <>
            <Text fz={22} fw={800}>—</Text>
            <Text size="xs" c="dimmed">{a.step < 2 ? 'Calculated once a size is chosen.' : p.estimateError ? 'Estimate unavailable right now — unknown, never $0. A sleeping machine still bills disk + IP.' : 'Estimating…'}</Text>
          </>
        ) : (
          <>
            <Group gap={6} align="baseline">
              <Text fz={22} fw={800} style={{ opacity: p.estimating ? 0.55 : 1 }}>
                {estimateFigure.totalMonthly !== null ? `≈ ${fmtMoney(estimateFigure.totalMonthly, estimateFigure.currency, 0)}` : estimateFigure.floorMonthly !== null && estimateFigure.hours === null ? `≥ ${fmtMoney(estimateFigure.floorMonthly, estimateFigure.currency, 0)}` : '—'}
              </Text>
              {estimateFigure.partial ? <Badge size="xs" color="yellow" variant="light">partial</Badge> : null}
            </Group>
            <Text size="xs" c="dimmed">
              compute {fmtMoney(estimateFigure.computeMonthly, estimateFigure.currency, 0)} · disk {fmtMoney(estimateFigure.diskMonthly, estimateFigure.currency, 0)}
              {estimateFigure.publicIp ? ` · IP ${fmtMoney(estimateFigure.ipMonthly, estimateFigure.currency, 0)}` : ''}; network excluded. While asleep, disk{estimateFigure.publicIp ? ' and IP' : ''} keep billing.
            </Text>
          </>
        )}
      </div>
    </Card>
  );

  return (
    <Stack gap="md" maw={1440} mx="auto" w="100%">
      <Group justify="space-between" gap="xs" wrap="wrap">
        <Text size="sm" c="dimmed" style={{ flex: '1 1 260px' }}>Five short questions — we suggest the size, schedule and protection, and you can change everything.</Text>
        <Button variant="subtle" size="compact-sm" onClick={p.onOpenFullForm}>Choose a size directly</Button>
      </Group>
      {p.slots.top}
      <div style={wide ? { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) 300px', gap: 14, alignItems: 'start' } : { display: 'grid', gap: 14 }}>
        <Card withBorder style={{ minWidth: 0 }}>
          {header}
          {body}
          {nav}
        </Card>
        {aside}
      </div>
    </Stack>
  );
}
