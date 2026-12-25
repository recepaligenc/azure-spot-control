import { isStartOperatorAction, START_OPERATOR_ACTIONS } from '@idlezero/contracts';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Alert, Anchor, Badge, Button, Card, Group, List, Loader, Modal, SegmentedControl, SimpleGrid,
  Stack, Switch, Tabs, Text, Tooltip,
} from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { StatusBadge } from './StatusBadge';
import {
  api, ApiError, type MtVm, type MtVmSchedule, type VmIdleStatus, type AccessViewV1, type WorkloadType, type AccessMode, type VmNetwork,
  type MtVmAuditEntry, type MtDomain,
} from '../api';
import { auditLabel } from '../lib/auditLabels';
import type { DomainBoxHostV1, StopCauseSummary, VmCostEstimate, VmPlan } from '@idlezero/contracts';
import { WhenAgo } from './WhenAgo';
import { navForRole, type SaasRole, type SaasView } from './SaasSidebar';
import { boxStatus, quarantineReasonText, type BoxStatus } from './SaasBoxes';
import { ScheduleFields, useScheduleFields } from './ScheduleFields';
import { ALERT_A11Y } from './alert-a11y';
import { ago } from '../lib/time';
import { debugLog } from '../lib/debug';
import { allowedOps, BoxAdvancedOps, BoxManageMenu, BoxOpButton, BoxOpDialog, BoxOpsList, opBlockReason, StorageCard, useSpendEnabled, type BoxOp } from './BoxOperations';
import { useAssistant } from './assistant/AssistantProvider';
import { DeleteBoxCard } from './lifecycle/DeleteBoxCard';
import { boxEvictionSummary, type BoxEvictionSummary } from '../lib/evictionSummary';
import { OwnershipOperationPanel } from './OwnershipOperationPanel';
import { ownershipActionBlock, ownershipRefusalOf, refusalWords, type OwnershipRefusal } from '../lib/ownershipOperation';

/**
 * Box detail — opened from a Boxes row. Layout follows the owner-approved Mock 2 (design/ui-redesign-2026-12/mocks.html,
 * `detail()` / `detailCore()`; BUILD-PLAN row 4, UI-P1-003-W4): a header (name, cloud + region, size, state, the ONE
 * primary action for the state, and the Manage menu), a "Why is it in this state?" sentence right under it, then four
 * tabs — Overview (cost now / this month with scope, schedule, settings, folded Advanced operations) · Data and delete
 * (disks, snapshots, the storage operations, the delete flow) · Clone · History (the box Timeline). Every card the
 * previous single-page detail had is still here (BUILD-PLAN criterion 2); the tab panels stay MOUNTED while hidden, so
 * every read and every cascade between cards works exactly as before.
 *
 * RBAC (§5.2 — re-checked server-side; UI hiding is never authz): power/idle/workload/schedule/access mutations
 * are admin/operator-gated; a forbidden control is disabled with a "needs <role>" hint, never a dead erroring
 * button. Reads are visible to viewers.
 *
 * §4.0 side-effect chain on every mutation: validate → optimistic update → audit (mock) → notify (toast +
 * the notification center, via the mock's mock:notify stream) → cascade (re-load the affected view) → rollback
 * on failure (re-load to the server truth + an error toast).
 *
 * IDLE STATE IS SHARED (codex #1): VmIdleStatus is fetched ONCE in this parent and passed to every idle consumer
 * (Power/keep-awake, Idle, Workload). A mutation calls the single reloadIdle() so ALL of them refresh together —
 * changing the workload re-warns the idle card, keeping a box awake updates every consumer (true §4.0 cascade).
 * The SCHEDULE is read once here too: the Power card shows and edits it, and the "why" sentence reads it.
 *
 * MUTATION BOUNDARY (hard): the LIVE cloud apply of any power / schedule / idle / access change is ⛔ GATE-D
 * owner-run (no-azure-vm-mutations memory, §1.7). In mock mode it is SIMULATED (the mock store updates) — no
 * live call. The copy says so where a change implies a live transition.
 *
 * Cost honesty (DOMAIN §3): a stopped/asleep box still bills disk + public IP — never "$0/free" anywhere; an unknown
 * rate is "—"; every estimate names its components and says network is excluded.
 */
const CAN_POWER: SaasRole[] = ['admin', 'operator']; // power / schedule / keep-awake / access set
const CAN_POLICY: SaasRole[] = ['admin']; // idle policy + workload type = org-admin (matches @OrgRoles('org-admin'))

const WORKLOAD_LABEL: Record<WorkloadType, string> = { interactive: 'Dev box', serving: 'Serving', k8s: 'k8s node' };
const NEEDS_POLICY_HINT = 'Changing this needs the Admin role';
const NEEDS_POWER_HINT = 'This needs the Admin or Operator role';

/** The operation that answers a blocked state — the header's primary action when the box cannot simply be started. */
const STATE_OP: Partial<Record<NonNullable<BoxStatus['kind']>, { op: BoxOp; label: string }>> = {
  'max-price': { op: 'max-price', label: 'Change max price…' },
  quota: { op: 'quota', label: 'Request more spot quota…' },
  sku: { op: 'resize', label: 'Change size…' },
};
/** The Overview's folded list; Storage lives on the Data tab and Clone on its own tab, so they are not repeated here. */
const ADVANCED_GROUPS = ['Size & price', 'Network', 'Maintenance'] as const;
const DATA_GROUPS = ['Storage'] as const;

/** Mock 2's seven tabs, in its order (mocks.html `TB`: Özet · Zamanlama ve uyku · Erişim · Spot · Veri ve silme · Kopyasını oluştur · Geçmiş). */
const TABS = [
  { v: 'overview', label: 'Overview' },
  { v: 'schedule', label: 'Schedule and sleep' },
  { v: 'access', label: 'Access' },
  { v: 'spot', label: 'Spot' },
  { v: 'data', label: 'Data and delete' },
  { v: 'clone', label: 'Clone' },
  { v: 'history', label: 'History' },
] as const;
type DetailTab = (typeof TABS)[number]['v'];
/** The cost routes allow org-admin, finops and auditor — the same roles whose nav holds the Cost view (as SaasOverview). */
const hasView = (groups: { items: { v: SaasView }[] }[], v: SaasView) => groups.some((g) => g.items.some((i) => i.v === v));
type L = { s: 'loading' } | { s: 'error'; m: string } | { s: 'ok'; vm: MtVm };

/**
 * An action an Assistant answer proposed for this machine (UI-P1-003 wave 8). The chat never runs it: the shell opens this
 * page with it, and the page opens that action's NORMAL confirm dialog (wake, keep awake), editor (schedule) or operation
 * dialog (resize) — the same route, auth guard, CSRF check and audit row as the manual action. `nonce` tells two
 * proposals of the same action apart.
 */
export interface BoxAssistantAction { kind: 'wake' | 'keep-awake' | 'add-schedule' | 'resize'; vmId: string; nonce: number }

export function SaasBoxDetail({ vmId, role, onBack, assistantAction = null, onAssistantActionDone, onOpenDomains }: {
  vmId: string; role: SaasRole; onBack: () => void;
  assistantAction?: BoxAssistantAction | null; onAssistantActionDone?: () => void;
  /** Opens the Domains screen — passed only when this user can actually open it (never a dead link). */
  onOpenDomains?: () => void;
}) {
  const [l, setL] = useState<L>({ s: 'loading' });
  const canPower = CAN_POWER.includes(role);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const load = useCallback(() => {
    setL({ s: 'loading' });
    debugLog('box-detail.load', { vmId });
    api.mt.vms.get(vmId).then(
      (vm) => { debugLog('box-detail.loaded', { vmId }); if (alive.current) setL({ s: 'ok', vm }); },
      (e: unknown) => { debugLog('box-detail.load-failed', { vmId }); if (alive.current) setL({ s: 'error', m: e instanceof Error ? e.message : 'failed to load box' }); },
    );
  }, [vmId]);
  useEffect(() => { load(); }, [load]);

  // Bumped after a VM operation, so the Storage card re-reads its disks and snapshots.
  const [opsVersion, setOpsVersion] = useState(0);
  // Bumped after ANY change made on this screen (schedule, keep-awake, idle policy, workload, access), so the two
  // reads that DESCRIBE the box — the "what happens next" dry-run and the Timeline — re-read with it. They were
  // loaded once per box and went stale the moment the screen's own edit landed (same-model falsification T10).
  const [factsVersion, setFactsVersion] = useState(0);
  const factsChanged = useCallback(() => setFactsVersion((n) => n + 1), []);
  // ── codex #1: ONE shared idle-status hook for the whole detail view (every idle consumer reads + reloads this) ──
  const idle = useSub<VmIdleStatus>(() => api.mt.vms.idleStatus(vmId), [vmId], alive);
  // The schedule, read once: the Power card shows and edits it, the "why" sentence reads it.
  const sched = useSub<MtVmSchedule>(() => api.mt.vms.schedule(vmId), [vmId], alive);
  // The money switch, read once for every operation entry on this screen (the Manage menu reads its own).
  const spendEnabled = useSpendEnabled();
  // Bumped after ANY change on this screen — declared above; the dry-run and the box audit are read ONCE here and shared:
  // the Overview's "next tick" and the Power card read the same plan, the Spot tab's stop causes and the Timeline the same rows.
  const plan = useSub<VmPlan>(() => api.mt.vms.plan(vmId), [vmId, factsVersion], alive);
  const audit = useSub<MtVmAuditEntry[]>(() => api.mt.vms.audit(vmId), [vmId, factsVersion], alive);
  // UI-F-009: the box's address comes ONLY from the domain mappings (GET /v1/mt/domains carries each domain's mapped hosts
  // and whether each routes). No mapping = no address — never a host made up from the box name.
  const domains = useSub<MtDomain[]>(() => Promise.resolve().then(() => api.mt.domains()), [vmId], alive);
  // This box's month-to-date estimate (GET /mt/cost/:vmId) — read only for roles that may see cost. 'none' = the role
  // does not read it; null = the server has no estimate for this box (404), which is "—", never a failure or $0.
  const canSeeCost = hasView(navForRole(role), 'cost');
  const costRow = useSub<VmCostEstimate | null | 'none'>(
    () => (canSeeCost
      ? Promise.resolve().then(() => api.mt.cost.vm(vmId)).catch((e: unknown) => { if (e instanceof ApiError && e.status === 404) return null; throw e; })
      : Promise.resolve('none' as const)),
    [vmId, canSeeCost], alive);
  const [tab, setTab] = useState<DetailTab>('overview');
  // Re-adopt in flight (quarantined boxes). Declared with the other hooks: a hook after the early returns below
  // changes the hook count between the loading render and the loaded one, which React rejects.
  const [readopting, setReadopting] = useState(false);
  // A re-adopt the server refused with an ownership 409 (the proof's refusal, the ambiguity, a held operation): shown in place, not in a toast.
  const [refusal, setRefusal] = useState<OwnershipRefusal | null>(null);
  // The Assistant (wave 8): the machine's name for the drawer's topic, and the action an answer proposed for this box.
  const assistant = useAssistant();
  const noteMachine = assistant?.noteMachine;
  const loadedVm = l.s === 'ok' ? l.vm : null;
  useEffect(() => { if (loadedVm && noteMachine) noteMachine(loadedVm.id, loadedVm.name); }, [loadedVm, noteMachine]);
  const [suggested, setSuggested] = useState<BoxAssistantAction | null>(null);
  const [openScheduleEditor, setOpenScheduleEditor] = useState(0);
  useEffect(() => {
    if (!assistantAction || !loadedVm || assistantAction.vmId !== loadedVm.id) return;
    debugLog('box-detail.assistant-action', { vmId: loadedVm.id, kind: assistantAction.kind });
    if (assistantAction.kind === 'add-schedule') { setTab('schedule'); setOpenScheduleEditor(assistantAction.nonce); }
    else { setTab('overview'); setSuggested(assistantAction); }
    onAssistantActionDone?.();
  }, [assistantAction, loadedVm, onAssistantActionDone]);

  const back = <Button variant="subtle" size="xs" onClick={onBack}>← Boxes</Button>;
  if (l.s === 'loading') return <Group justify="center" p="xl"><Loader aria-label="Loading box" /></Group>;
  if (l.s === 'error') return <Stack>{back}<Alert color="red" title="Couldn’t load box">{l.m}</Alert></Stack>;

  const vm = l.vm;
  const s = boxStatus(vm);
  // Quarantined VMs need special handling - they're outside management
  const isQuarantined = !!vm.quarantinedAt;
  // Every idle consumer already reloads the shared idle state after its mutation; that same moment is a change to
  // the box, so the reload also tells the dry-run and the Timeline (T10). One place, not one call per card.
  const idleAndFacts: UseSub<VmIdleStatus> = { ...idle, reload: () => { idle.reload(); factsChanged(); } };
  const down = s.billing === 'down';
  const act = async (op: 'start' | 'stop') => {
    debugLog('box-detail.power', { vmId: vm.id, op });
    try {
      await (op === 'start' ? api.mt.vms.start(vm.id) : api.mt.vms.stop(vm.id));
    } catch (e) {
      if (alive.current) setL({ s: 'error', m: e instanceof Error ? e.message : 'action failed' });
      return;
    }
    if (alive.current) { load(); idle.reload(); } // power change cascades to the idle card too
  };
  // An ownership operation held on this box (design §13.13 AC12): the api answers 409 to the OWNERSHIP actions it conflicts with, so
  // Re-adopt and Stop managing are paused here with the reason — the UI explains before the click. Power is not gated by the api
  // (§13.11: power and project-tag requests are outside the protocol), so Stop / Wake / Retry stay exactly as they were.
  const readoptPaused = ownershipActionBlock(vm.ownershipOperation, 'readopt');
  const releasePaused = ownershipActionBlock(vm.ownershipOperation, 'release');
  const opsChanged = () => { load(); setOpsVersion((n) => n + 1); };
  const opEntry = { vm, role, spendEnabled, releasePausedReason: releasePaused, onChanged: opsChanged, onGone: onBack };
  // A blocked state whose fix is an operation (max price, quota, size): that operation's own dialog is the primary action.
  const stateOp = s.kind ? STATE_OP[s.kind] : undefined;
  const stateOpBtn = stateOp ? <BoxOpButton {...opEntry} op={stateOp.op} label={stateOp.label} variant="filled" /> : null;
  const powerBtn = s.action === 'stop' ? <Button size="xs" variant="default" onClick={() => void act('stop')}>Stop</Button>
    : s.action === 'wake' ? <Button size="xs" onClick={() => void act('start')}>Wake now</Button>
    : s.action === 'retry' ? <Button size="xs" color="orange.6" onClick={() => void act('start')}>Retry</Button>
    : s.pendingStart ? null // the existing StartAcceptedNotice owns the pending explanation
    : s.note ? <Text size="xs" c="dimmed">{s.note}</Text> : null;
  // The header's one action: the power action, or — for a blocked state the box cannot simply be started out of — the
  // operation that fixes it (the Power card keeps the plain note, as before).
  const primary = s.action === 'none' && !s.pendingStart && stateOpBtn ? stateOpBtn : powerBtn;

  // Re-adopt handler for quarantined VMs (org-admin only)
  const readopt = async () => {
    if (role !== 'admin') return;
    debugLog('box-detail.readopt', { vmId: vm.id });
    setReadopting(true);
    setRefusal(null);
    try {
      const updated = await api.mt.vms.readopt(vm.id);
      if (alive.current) {
        notifications.show({ color: 'green', title: 'Re-adopted', message: `${vm.name} is back under management.` });
        setL({ s: 'ok', vm: updated });
        idle.reload();
      }
    } catch (e) {
      const refused = ownershipRefusalOf(e);
      if (refused) {
        // The server's own sentence, in place (plain words — no organization, count, account or tag value, and no operation id).
        if (alive.current) setRefusal(refused);
        // A held or unconfirmed operation changes what the box page shows (the operation panel): re-read it without the loading flash.
        if (refused.code.startsWith('ownership-op') || refused.code === 'ownership-write-unconfirmed') {
          api.mt.vms.get(vm.id).then((fresh) => { if (alive.current) setL({ s: 'ok', vm: fresh }); }, () => undefined);
        }
      } else if (alive.current) {
        notifications.show({ color: 'red', title: 'Re-adopt failed', message: e instanceof Error ? e.message : 'failed' });
      }
    } finally {
      if (alive.current) setReadopting(false);
    }
  };

  const schedule = sched.st.s === 'ok' ? sched.st.data : null;
  const workload = idle.st.s === 'ok' ? idle.st.data.workload : vm.workload;
  const why = whyLine(vm, s, schedule);
  const monthRow: MonthRow = !canSeeCost || (costRow.st.s === 'ok' && costRow.st.data === 'none') ? { s: 'no-role' }
    : costRow.st.s === 'loading' ? { s: 'loading' }
      : costRow.st.s === 'error' ? { s: 'error' }
        : { s: 'ok', row: costRow.st.data === 'none' ? null : costRow.st.data };

  return (
    <Stack>
      {/* ── Header: who, where, what size, what state, and the one action for that state ── */}
      <Stack gap={4}>
        <Group justify="space-between" wrap="wrap" gap="sm">
          <Group gap="sm" wrap="wrap">
            {back}
            <Text component="h2" fw={700} fz="lg" m={0}>{vm.name}</Text>
            <StatusBadge color="blue">Azure</StatusBadge>
            <StatusBadge color={s.color}>{s.label}</StatusBadge>
            {workload ? <StatusBadge color="gray">{WORKLOAD_LABEL[workload]}</StatusBadge> : null}
            {vm.project ? <StatusBadge color="gray">{`project ${vm.project}`}</StatusBadge> : null}
          </Group>
          <Group gap="xs">
            {isQuarantined && role === 'admin' ? (
              readoptPaused ? <Tooltip label={readoptPaused}><Button size="xs" color="orange.6" disabled aria-description={readoptPaused}>Re-adopt</Button></Tooltip> : <Button size="xs" color="orange.6" onClick={() => void readopt()} loading={readopting}>Re-adopt</Button>
            ) : canPower ? primary : <Text size="xs" c="dimmed">view only</Text>}
            <BoxManageMenu vm={vm} role={role} releasePausedReason={releasePaused} onChanged={opsChanged} onGone={onBack} />
          </Group>
        </Group>
        <Text size="xs" c="dimmed">{vm.region} · {vm.size} · {vm.priority}</Text>
      </Stack>

      {/* ── Why is it in this state? One plain sentence from what the screen already knows — on the Overview only,
          as in the mock (`T==='ozet'?why:''`). ── */}
      {tab === 'overview' ? (
      <Card withBorder bg={s.attention ? 'var(--mantine-color-red-0)' : 'var(--mantine-color-gray-0)'} component="section" aria-label="Why is it in this state?">
        <Group justify="space-between" wrap="wrap" gap="xs" mb={4}>
          <Text fw={700} size="sm">Why is it in this state?</Text>
          {/* Only when the organisation has the assistant on: it opens the drawer about THIS machine. */}
          {assistant?.enabled ? (
            <Button size="compact-xs" variant="default"
              onClick={(e) => assistant.openDrawer({ from: 'why-box', opener: e.currentTarget, topic: { kind: 'vm', vmId: vm.id }, label: vm.name })}>
              Ask the assistant
            </Button>
          ) : null}
        </Group>
        <Text size="sm" data-testid="why-line">{why}</Text>
      </Card>
      ) : null}

      {suggested ? (
        <AssistantSuggestion action={suggested} vm={vm} role={role} s={s} idle={idleAndFacts} alive={alive} spendEnabled={spendEnabled}
          onWake={() => void act('start')} onChanged={opsChanged} onGone={onBack} onClose={() => setSuggested(null)} />
      ) : null}

      {vm.ownershipOperation ? <OwnershipOperationPanel op={vm.ownershipOperation} /> : null}

      {isQuarantined ? (
        <Alert {...ALERT_A11Y} color="orange" variant="light" title="Quarantined — outside management">
          <Stack gap="xs">
            <Text>This VM left management ({quarantineReasonText(vm.quarantineReason)}). The app no longer watches, schedules or controls it, so its power state and cost here may be out of date — Azure keeps billing it as usual.</Text>
            {role === 'admin' ? (
              <Text>Use <b>Re-adopt</b> to bring it back under management. The managedBy tag will be re-applied.</Text>
            ) : (
              <Text c="dimmed">An admin must re-adopt it to restore management.</Text>
            )}
          </Stack>
        </Alert>
      ) : null}

      {refusal ? (
        <Alert {...ALERT_A11Y} color="red" variant="light" title="Re-adopt not done" data-refusal-code={refusal.code}>
          {/* the proof's own words are verbatim and start in lower case, so they follow "Re-adopt refused —"; a held operation is a sentence of its own */}
          <Text>{refusal.code === 'readopt-refused' || refusal.code === 'ownership-ambiguous' ? `Re-adopt refused — ${refusalWords(refusal)}` : refusalWords(refusal)}</Text>
        </Alert>
      ) : null}

      <Tabs value={tab} onChange={(v) => { if (!v) return; debugLog('box-detail.tab', { vmId: vm.id, tab: v }); setTab(v as DetailTab); }} keepMounted>
        <Tabs.List>
          {TABS.map((t) => <Tabs.Tab key={t.v} value={t.v}>{t.label}</Tabs.Tab>)}
        </Tabs.List>

        <Tabs.Panel value="overview" pt="md">
          <Stack>
            <CostNowCard vm={vm} s={s} down={down && !isQuarantined} month={monthRow} />
            <KeyFactsCard vm={vm} role={role} sched={sched} idle={idleAndFacts} plan={plan} alive={alive} workload={workload} domains={domains} onOpenDomains={onOpenDomains} />
            <BoxAdvancedOps {...opEntry} groups={ADVANCED_GROUPS} exclude={['clone']} />
          </Stack>
        </Tabs.Panel>

        <Tabs.Panel value="schedule" pt="md">
          <SimpleGrid cols={{ base: 1, sm: 2 }}>
            <PowerCard vm={vm} role={role} sched={sched} powerBtn={canPower ? powerBtn : null} alive={alive} onChanged={factsChanged} openEditor={openScheduleEditor} />
            <IdleCard vm={vm} role={role} idle={idleAndFacts} alive={alive} />
            <WorkloadCard vm={vm} role={role} idle={idleAndFacts} alive={alive} />
          </SimpleGrid>
        </Tabs.Panel>

        <Tabs.Panel value="access" pt="md">
          <SimpleGrid cols={{ base: 1, sm: 2 }}>
            <AccessCard vm={vm} role={role} alive={alive} onChanged={factsChanged} domains={domains} onOpenDomains={onOpenDomains} />
            <SshKeysCard vm={vm} />
          </SimpleGrid>
        </Tabs.Panel>

        <Tabs.Panel value="spot" pt="md">
          <SimpleGrid cols={{ base: 1, sm: 2 }}>
            <Stack>
              <SpotHealthCard vm={vm} />
              {vm.priority === 'spot' ? (
                <Group>
                  {/* The same dialog as Manage → Change max price (a running box restarts; the dialog says so first). */}
                  <BoxOpButton {...opEntry} op="max-price" label="Change max price…" />
                </Group>
              ) : null}
            </Stack>
            <StopCausesCard rows={audit} />
          </SimpleGrid>
        </Tabs.Panel>

        <Tabs.Panel value="data" pt="md">
          <Stack>
            <StorageCard vm={vm} version={opsVersion} />
            <PublicIpRow month={monthRow} />
            <Card withBorder>
              <Text fw={600} mb="xs">Disks and snapshots</Text>
              <BoxOpsList {...opEntry} groups={DATA_GROUPS} />
            </Card>
            {role === 'admin' ? <DeleteBoxCard vm={vm} onDeleted={onBack} /> : (
              <Card withBorder><Text fw={600} mb="xs">Delete this box</Text><Text size="sm" c="dimmed">Deleting a box needs the org-admin role.</Text></Card>
            )}
          </Stack>
        </Tabs.Panel>

        <Tabs.Panel value="clone" pt="md">
          <CloneTab {...opEntry} />
        </Tabs.Panel>

        <Tabs.Panel value="history" pt="md">
          <TimelineCard rows={audit} />
        </Tabs.Panel>
      </Tabs>
    </Stack>
  );
}

// ── "Why is it in this state?" — one plain sentence per state (UI-P1-003-W4, BUILD-PLAN criterion 5) ──

/** The window's next change, in the SCHEDULE's own zone: { kind, when: "Mon 08:00", away: "14h" }; null when unknown. */
function windowNext(d: MtVmSchedule, now: number): { kind: 'open' | 'close'; when: string; away: string } | null {
  const t = d.nextTransition;
  if (!t) return null;
  const at = Date.parse(t.atIso);
  if (Number.isNaN(at)) return null;
  let when: string;
  try {
    when = new Intl.DateTimeFormat('en-GB', { timeZone: d.tz, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(at);
  } catch {
    return null; // a zone this browser cannot render is not shown in a different one
  }
  const mins = Math.max(0, Math.round((at - now) / 60_000));
  const away = mins < 60 ? `${mins} min` : mins < 48 * 60 ? `${Math.round(mins / 60)}h` : `${Math.round(mins / 1440)}d`;
  return { kind: t.kind, when, away };
}

const STILL_BILLS = 'Compute is off, but the disk and public IP still bill.';

/**
 * WHY the box is in its state, in one or two plain sentences, from facts this screen already has (the box record, its
 * status, the schedule). Capacity, max price, quota and eviction are DIFFERENT sentences (DOMAIN §4 — never collapsed):
 * each names its own cause and its own way out. Nothing here is a number the record does not carry. PURE (tests).
 */
export function whyLine(vm: MtVm, s: BoxStatus, sched: MtVmSchedule | null, now: number = Date.now()): string {
  const next = sched?.enabled ? windowNext(sched, now) : null;
  switch (s.kind) {
    case 'quarantined':
      return `This box left management (${quarantineReasonText(vm.quarantineReason)}). The app no longer watches, schedules or controls it; Azure keeps billing it as usual.`;
    case 'start-blocked':
      return `Starting is refused until something outside the app is fixed: ${isStartOperatorAction(vm.lastStartError) ? START_OPERATOR_ACTIONS[vm.lastStartError] : s.note ?? 'see the reason below'}. ${STILL_BILLS}`;
    case 'max-price':
      return `The spot price for ${vm.size} in ${vm.region} is above the max price you set${vm.maxPrice != null && vm.maxPrice > 0 ? ` ($${vm.maxPrice}/hr)` : ''}, so Azure will not start it. Raise the max price, or allow up to the on-demand price, and it can start; until then it stays down. ${STILL_BILLS}`;
    case 'sku':
      return `Azure does not offer ${vm.size} in ${vm.region} for this subscription right now. Change the size to start it. ${STILL_BILLS}`;
    case 'quota':
      return vm.priority === 'spot'
        ? `Starting is blocked by quota: the subscription's spot vCPU limit in ${vm.region} is used up. Request more spot quota (or free up spot vCPUs), then start it again. ${STILL_BILLS}`
        : `Starting is blocked by quota: the subscription's vCPU limit for this size family in ${vm.region} is used up. Raise it in Azure, then start it again. ${STILL_BILLS}`;
    case 'capacity': {
      const retryAt = vm.nextRetryAt ? Date.parse(vm.nextRetryAt) : NaN;
      const nextTry = vm.backoffActive && Number.isFinite(retryAt) ? ` Next attempt in about ${Math.max(0, Math.round((retryAt - now) / 60_000))} min.` : '';
      return vm.priority === 'spot'
        ? `Azure has no spot capacity for ${vm.size} in ${vm.region} right now, so the box stays down. The worker keeps retrying, waiting longer after each failed attempt (up to 30 minutes), and never switches to on-demand on its own.${nextTry}`
        : `Azure has no capacity for ${vm.size} in ${vm.region} right now, so the box stays down. The worker keeps retrying, waiting longer after each failed attempt (up to 30 minutes).${nextTry}`;
    }
    case 'eviction': {
      const then = next?.kind === 'close' ? 'The schedule window is open, so the worker tries to start it again.'
        : next?.kind === 'open' ? `It is started again when the schedule window opens (${next.when}, in ${next.away}), or now with Retry.`
          : 'Use Retry to start it again.';
      return `Azure took the spot capacity back (an eviction, announced 30 seconds ahead). The disk is kept and keeps billing. ${then}`;
    }
    default: break;
  }
  if (s.pendingStart) return `Azure accepted a start${vm.startAcceptedAt ? ` ${ago(vm.startAcceptedAt)}` : ''}; the box has not been reported running yet.`;
  switch (vm.powerState) {
    case 'running':
      if (!sched) return 'Running.';
      if (!sched.enabled) return 'Running with no schedule: it stays on until someone stops it, or idle sleep does.';
      if (next?.kind === 'close') return `Running inside its schedule window; it goes to sleep when the window closes ${next.when} (in ${next.away}).`;
      if (next?.kind === 'open') return `Running outside its schedule window — a manual start keeps it on, or the worker has not stopped it yet. The window next opens ${next.when} (in ${next.away}).`;
      return 'Running on a schedule.';
    case 'deallocated':
    case 'stopped':
      if (!sched) return `Asleep. ${STILL_BILLS}`;
      if (!sched.enabled) return `Asleep with no schedule: it stays down until someone wakes it. ${STILL_BILLS}`;
      if (next?.kind === 'open') return `Asleep because the schedule window is closed; it wakes when the window opens ${next.when} (in ${next.away}). ${STILL_BILLS}`;
      if (next?.kind === 'close') return `Asleep while the schedule window is open — it was stopped by hand or by idle sleep. ${STILL_BILLS}`;
      return `Asleep, on a schedule. ${STILL_BILLS}`;
    case 'starting': return 'Waking up: Azure is starting it.';
    case 'deallocating': return 'Going to sleep: Azure is deallocating it.';
    case 'creating': return 'Being created.';
    default:
      return `Azure reported a state the app does not recognise (${vm.powerState}), so no power action is offered until a later read says what it is.`;
  }
}

// ── Cost now / this month (DOMAIN §3: every component named; "—" never $0; a sleeping box is not free) ──

/** A rate counts as KNOWN only when finite and > 0 — the same rule as the Boxes list, so a 0 never renders as "$0". */
const knownRate = (n: number | null | undefined): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0;
function money(n: number, currency: string | undefined): string {
  const v = n.toFixed(n < 0.1 ? 3 : 2);
  return !currency || currency === 'USD' ? `$${v}/hr` : `${v} ${currency}/hr`;
}

/** The box's GET /mt/cost/:vmId estimate, as the Cost card needs it: not readable for this role, loading, unreadable, or read. */
type MonthRow = { s: 'no-role' } | { s: 'loading' } | { s: 'error' } | { s: 'ok'; row: VmCostEstimate | null };

function fmtAmount(n: number, currency: string): string {
  return currency === 'USD' ? `$${n.toFixed(2)}` : `${n.toFixed(2)} ${currency}`;
}
/** "compute + disk + public IP" from the server's own `basis` (it names exactly the components that priced). */
function basisWords(r: VmCostEstimate): string {
  if (!r.storageSynced) return 'compute only — disk and public IP are not priced yet, and they still bill';
  const words: Record<string, string> = { compute: 'compute', disk: 'disk', ip: 'public IP' };
  return r.basis.split('+').map((k) => words[k] ?? k).join(' + ');
}
/**
 * This month, from GET /mt/cost/:vmId (`liveEstimate`, month-to-date). The scope is said with the figure: an estimate,
 * which components, network excluded; approximate when disk/IP are not all priced; compute missing when its rate is
 * unknown; "counted until" for a box that left management. "—" for anything unknown — never $0.
 */
export function monthFigure(m: MonthRow): { v: string; scope: string } {
  if (m.s === 'no-role') return { v: '—', scope: 'your role does not see cost' };
  if (m.s === 'loading') return { v: '…', scope: 'reading the month-to-date estimate' };
  if (m.s === 'error') return { v: '—', scope: 'the month-to-date estimate could not be read right now' };
  const r = m.row;
  if (!r) return { v: '—', scope: 'no month-to-date estimate for this box yet' };
  if (r.liveEstimate === null) return { v: '—', scope: 'no part of this box could be priced yet' };
  const parts = [`estimate so far this month · ${basisWords(r)} · network excluded`];
  if (r.computeEstimate === null && r.runningHours > 0) parts.push('compute is not in it: its rate is unknown');
  if (!r.storageSynced || r.storageIncomplete) parts.push('approximate: disk and public IP are not all priced');
  if (r.leftManagementAt) {
    const d = new Date(r.leftManagementAt);
    if (!Number.isNaN(d.getTime())) parts.push(`counted until ${d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })}, when it left management`);
  }
  return { v: fmtAmount(r.liveEstimate, r.currency), scope: parts.join(' · ') };
}

function CostNowCard({ vm, s, down, month }: { vm: MtVm; s: BoxStatus; down: boolean; month: MonthRow }) {
  const cur = vm.rateCurrency;
  let now: { v: string; scope: string };
  if (s.billing === 'running') {
    now = knownRate(vm.computeRatePerHr) && knownRate(vm.idleRatePerHr)
      ? { v: money(vm.computeRatePerHr + vm.idleRatePerHr, cur), scope: `estimate · compute ${money(vm.computeRatePerHr, cur)} + disk and public IP ${money(vm.idleRatePerHr, cur)} · network excluded` }
      : knownRate(vm.computeRatePerHr)
        ? { v: money(vm.computeRatePerHr, cur), scope: 'estimate · compute only — disk and public IP also bill, their rate is unknown · network excluded' }
        : { v: '—', scope: 'the compute rate is unknown, so no estimate is shown' };
  } else if (s.billing === 'down') {
    now = knownRate(vm.idleRatePerHr)
      ? { v: money(vm.idleRatePerHr, cur), scope: 'estimate · disk and public IP, which keep billing while it is down · network excluded' }
      : { v: '—', scope: 'disk and public IP keep billing while it is down; their rate is unknown' };
  } else {
    now = { v: '—', scope: s.billing === 'transitional' ? 'changing state — no estimate until it settles' : 'its power state is not known, so neither is its cost' };
  }
  const asleep = knownRate(vm.idleRatePerHr)
    ? { v: money(vm.idleRatePerHr, cur), scope: 'estimate · disk and public IP keep billing while it sleeps · network excluded' }
    : { v: '—', scope: 'disk and public IP keep billing while it sleeps; their rate is unknown' };
  const mo = monthFigure(month);
  const cell = (label: string, f: { v: string; scope: string }, testId: string) => (
    <Stack gap={2} data-testid={testId}>
      <Text size="sm" c="dimmed">{label}</Text>
      <Text fw={700} fz="xl">{f.v}</Text>
      <Text size="xs" c="dimmed">{f.scope}</Text>
    </Stack>
  );
  return (
    <Card withBorder component="section" aria-label="Cost">
      <SimpleGrid cols={{ base: 1, sm: 3 }}>
        {cell('Cost now', now, 'cost-now')}
        {cell('This month', mo, 'cost-month')}
        {cell('While asleep', asleep, 'cost-asleep')}
      </SimpleGrid>
      {down ? (
        <Alert {...ALERT_A11Y} color="orange" variant="light" mt="sm" title={`${s.label} — not free`}>
          Compute is off, but disk + public IP still bill. Deleting the box stops the charges of the parts the app created; a data disk you keep, and anything the app did not create, keep billing.
        </Alert>
      ) : null}
    </Card>
  );
}

/**
 * The Overview's key facts (Mock 2 "Özet"): what happens next and Keep awake on the left; schedule, idle sleep, how to
 * connect and the workload type on the right. Every value comes from a read this screen already makes (no new number).
 */
function KeyFactsCard({ vm, role, sched, idle, plan, alive, workload, domains, onOpenDomains }: {
  vm: MtVm; role: SaasRole; sched: UseSub<MtVmSchedule>; idle: UseSub<VmIdleStatus>; plan: UseSub<VmPlan>; alive: Alive; workload: WorkloadType | undefined;
  domains: UseSub<MtDomain[]>; onOpenDomains?: () => void;
}) {
  const scheduleText = sched.st.s === 'loading' ? '…' : sched.st.s === 'error' ? 'Schedule unavailable'
    : !sched.st.data.enabled ? 'No schedule — always-on / manual'
      : `${daysLabel(sched.st.data.days)} ${sched.st.data.openUk}–${sched.st.data.closeUk} ${sched.st.data.tz}`;
  const idleText = idle.st.s === 'loading' ? '…' : idle.st.s === 'error' ? 'unavailable'
    : idle.st.data.phase === 'skipped-spot-state' ? 'paused by a spot state'
      : idle.st.data.policy.enabled && idle.st.data.policy.enabledWorkloads.includes(idle.st.data.workload)
        ? `on — after ${idle.st.data.policy.idleThresholdMin} min without traffic` : 'off';
  return (
    <Card withBorder component="section" aria-label="Key facts">
      <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="lg">
        <Stack gap="xs">
          <NextTickLine plan={plan} />
          <Group justify="space-between">
            <Text size="sm" c="dimmed">Keep awake</Text>
            <KeepAwakeControl vm={vm} role={role} idle={idle} alive={alive} />
          </Group>
          <Text size="xs" c="dimmed">Keeping it awake defers idle sleep — the idle budget-guard can still sleep it.</Text>
        </Stack>
        <Stack gap={4}>
          <KV k="Schedule" v={scheduleText} />
          <KV k="Idle sleep" v={idleText} />
          <Group justify="space-between" wrap="nowrap" gap="md" align="flex-start">
            <Text size="sm" c="dimmed">Connect</Text>
            <BoxAddress vm={vm} domains={domains} onOpenDomains={onOpenDomains} align="right" />
          </Group>
          <KV k="Workload type" v={workload ? WORKLOAD_LABEL[workload] : '—'} />
        </Stack>
      </SimpleGrid>
    </Card>
  );
}

/**
 * The public IP's line on the Data tab. The box record carries no monthly IP figure, so its monthly column is "—"; what
 * IS known is the month-to-date IP estimate from GET /mt/cost/:vmId (`ipEstimate`, 0 only when the server confirmed
 * there is no static IP). Nothing else is said as a number.
 */
function PublicIpRow({ month }: { month: MonthRow }) {
  const r = month.s === 'ok' ? month.row : null;
  const none = !!r && r.storageSynced && r.ipEstimate === 0;
  const sofar = r && r.ipEstimate !== null && r.ipEstimate > 0 ? `so far this month ${fmtAmount(r.ipEstimate, r.currency)} (estimate)` : null;
  return (
    <Card withBorder component="section" aria-label="Public IP">
      <Group justify="space-between" wrap="nowrap" gap="md">
        <Stack gap={0} style={{ minWidth: 0 }}>
          <Text size="sm" fw={600}>Public IP</Text>
          <Text size="xs" c="dimmed">
            {none ? 'No static public IP on this box — nothing bills for one.'
              : 'A static public IP bills every hour, including while the box is asleep. Its monthly price is not on the box record.'}
            {sofar ? ` ${sofar[0].toUpperCase()}${sofar.slice(1)}.` : ''}
          </Text>
        </Stack>
        <Text size="sm" ta="right" style={{ flexShrink: 0 }}>{none ? 'none' : '—'}</Text>
      </Group>
    </Card>
  );
}

// ── Clone tab: the existing clone operation, with what to check first ──
function CloneTab(p: { vm: MtVm; role: SaasRole; spendEnabled: boolean | null; releasePausedReason?: string | null; onChanged: () => void; onGone: () => void }) {
  return (
    <Card withBorder component="section" aria-label="Clone this box">
      <Text fw={600} mb="xs">Clone this box</Text>
      <Text size="sm">
        A second box is created from a snapshot of this one: same size, region and disks. It counts toward your plan's
        box limit and bills like any other box — compute while running; disks and public IP all the time.
      </Text>
      <Text fw={600} size="sm" mt="md" mb={4}>Check before you clone</Text>
      <List size="sm" spacing={4}>
        <List.Item><b>Secrets are copied.</b> .env files, API keys and SSH keys stay the same — change them on the copy.</List.Item>
        <List.Item><b>Connections stay the same.</b> The copy may keep talking to the same databases and services.</List.Item>
        <List.Item><b>Personal data is copied.</b> Moving live data into a test box can be a privacy problem — mask it.</List.Item>
        <List.Item><b>Scheduled jobs run twice.</b> Cron jobs, e-mail sends and payment runs start on the copy too.</List.Item>
        <List.Item><b>It gets a new address.</b> The copy has its own name and IP.</List.Item>
      </List>
      <Group mt="md">
        {/* The same dialog as Manage → Clone: it asks for the new name and says what it costs before anything is sent. */}
        {allowedOps(p.role, p.vm).includes('clone') ? <BoxOpButton {...p} op="clone" label="Clone…" variant="filled" /> : <Text size="sm" c="dimmed">Cloning needs the org-admin role.</Text>}
      </Group>
    </Card>
  );
}

/**
 * The box's TIMELINE — what happened to THIS box, newest first.
 *
 * The org-wide activity feed already existed; what did not was the answer to "what happened to this one?", which
 * is the question someone asks while looking at a box that is not doing what they expect. The route behind it
 * (`GET /mt/vms/:id/audit`) has been built, role-guarded and tested since the multi-tenant cut-over and had no
 * caller at all until 2026-09-19 — one instance of finding `api-capabilities-unreachable-from-ui`.
 *
 * It is a full-width card BELOW the grid on purpose: it is the one thing here that is read as a sequence, and a
 * sequence squeezed into a half-width tile wraps into something you have to re-read (§4.0 — one primary job per
 * frame, low density).
 *
 * Who did it is shown by NAME when the id resolves to a user, and by the recorded id when it does not — a
 * platform actor such as `system:reconcile` is the product acting on its own, and calling that "unknown" would
 * be less true than showing what was written down.
 */
/** The most the Timeline route returns (packages/api mt-vms.service `audit(ctx, id, limit = 50)`). */
const TIMELINE_MAX = 50;

function TimelineCard({ rows }: { rows: UseSub<MtVmAuditEntry[]> }) {
  return (
    <Card withBorder>
      <Group justify="space-between" mb="xs">
        <Text fw={600}>Timeline</Text>
        <Text size="xs" c="dimmed">what happened to this box</Text>
      </Group>
      {rows.st.s === 'loading' ? <Loader size="sm" aria-label="Loading timeline" /> : null}
      {/* A failing timeline is a candid line, never a crashed detail page — the rest of the screen still works. */}
      {rows.st.s === 'error' ? <Text size="sm" c="dimmed">Timeline unavailable right now</Text> : null}
      {rows.st.s === 'ok' && rows.st.data.length === 0 ? (
        <Text size="sm" c="dimmed">Nothing recorded for this box yet.</Text>
      ) : null}
      {rows.st.s === 'ok' && rows.st.data.length > 0 ? (
        <Stack gap="xs">
          {rows.st.data.map((r) => (
            <Group key={r.id} justify="space-between" align="flex-start" wrap="nowrap" gap="sm">
              <Stack gap={0} style={{ minWidth: 0 }}>
                <Text size="sm" title={r.action}>{entryLabel(r)}</Text>
                {r.stopCause ? <Text size="xs" c="dimmed">{stopCauseNote(r)}</Text> : null}
                {r.detail ? <Text size="xs" c="dimmed" style={{ overflowWrap: 'anywhere' }}>{r.detail}</Text> : null}
              </Stack>
              <Stack gap={0} align="flex-end" style={{ flexShrink: 0 }}>
                <Text size="xs" c="dimmed"><WhenAgo iso={r.createdAt} /></Text>
                <Text size="xs" c="dimmed">{r.actorName ?? r.actorUserId}</Text>
              </Stack>
            </Group>
          ))}
          {/* The server returns at most the latest 50 (mt-vms.service audit). A box stuck retrying writes a row per
              attempt and can push its history off the list — so the cut is SAID, never implied complete (DA10). */}
          {rows.st.data.length >= TIMELINE_MAX ? (
            <Text size="xs" c="dimmed">The latest {TIMELINE_MAX} entries — older ones are not shown here.</Text>
          ) : null}
        </Stack>
      ) : null}
    </Card>
  );
}

function entryLabel(r: MtVmAuditEntry): string {
  return r.stopCause?.status === 'legacy' ? r.action === 'recovered' ? 'Legacy recovery report' : 'Legacy stop report' : auditLabel(r.action);
}
function stopCauseNote(r: MtVmAuditEntry): string {
  return r.stopCause?.status === 'legacy' ? 'Legacy report — cause not verified' : r.stopCause?.coverage?.status === 'limited' ? 'Evidence expired — cause unresolved' : 'Evidence-backed correction';
}

/** The Timeline actions that record why the box stopped or could not start (mocks.html Spot tab, "Durma nedenleri"). */
const STOP_ACTIONS = new Set(['evicted', 'recovered', 'capacity-blocked', 'quota-blocked', 'power-failed', 'stop-cause-corrected']);

/**
 * Stop causes — the stops and refused starts of THIS box, taken from the same Timeline rows (the latest 50; one shared
 * read). Each keeps its own words, so an eviction, a capacity block and a quota block stay distinct (DOMAIN §4).
 */
function StopCausesCard({ rows }: { rows: UseSub<MtVmAuditEntry[]> }) {
  const stops = rows.st.s === 'ok' ? rows.st.data.filter((r) => r.stopCause || STOP_ACTIONS.has(r.action)) : [];
  return (
    <Card withBorder component="section" aria-label="Stop causes">
      <Text fw={600} mb="xs">Stop causes</Text>
      {rows.st.s === 'loading' ? <Loader size="sm" aria-label="Loading stop causes" /> : null}
      {rows.st.s === 'error' ? <Text size="sm" c="dimmed">Stop causes unavailable right now</Text> : null}
      {rows.st.s === 'ok' && stops.length === 0 ? <Text size="sm" c="dimmed">No stop or refused start in this box's latest {TIMELINE_MAX} Timeline entries.</Text> : null}
      {stops.length > 0 ? (
        <Stack gap="xs">
          {stops.map((r) => (
            <Group key={r.id} justify="space-between" align="flex-start" wrap="nowrap" gap="sm">
              <Stack gap={0} style={{ minWidth: 0 }}>
                <Text size="sm" title={r.action}>{entryLabel(r)}</Text>
                {r.stopCause ? <Text size="xs" c="dimmed">{stopCauseNote(r)}</Text> : null}
                {r.detail ? <Text size="xs" c="dimmed" style={{ overflowWrap: 'anywhere' }}>{r.detail}</Text> : null}
              </Stack>
              <Text size="xs" c="dimmed" style={{ flexShrink: 0 }}><WhenAgo iso={r.createdAt} /></Text>
            </Group>
          ))}
        </Stack>
      ) : null}
      <Text size="xs" c="dimmed" mt="xs">A legacy or expired report does not verify why the box stopped. Full history is on the History tab.</Text>
    </Card>
  );
}

/**
 * "window opens Mon 08:00 (in 14h)" — the time in the SCHEDULE's own zone (that is the zone the window is written in),
 * and how far away it is. null when the server sent no next change or an unreadable one.
 */
export function windowChange(d: MtVmSchedule, now: number = Date.now()): string | null {
  const n = windowNext(d, now);
  return n ? `window ${n.kind === 'open' ? 'opens' : 'closes'} ${n.when} (in ${n.away})` : null;
}

// ── shared loader for a sub-resource (idle status / access view / schedule) ──
// `alive` is the OWNER component's mounted ref (codex #2): the hook guards its fetch, and every CALLER guards its
// post-await setOptimistic/reload with the same ref, so no setState-after-unmount on a slow mutation.
type Sub<T> = { s: 'loading' } | { s: 'error'; m: string } | { s: 'ok'; data: T };
interface UseSub<T> {
  st: Sub<T>;
  setOptimistic: (next: T) => void;
  reload: () => void;
}
function useSub<T>(fetcher: () => Promise<T>, deps: unknown[], alive: React.MutableRefObject<boolean>): UseSub<T> {
  const [st, setSt] = useState<Sub<T>>({ s: 'loading' });
  const reload = useCallback(() => {
    setSt({ s: 'loading' });
    fetcher().then(
      (data) => { if (alive.current) setSt({ s: 'ok', data }); },
      (e: unknown) => { if (alive.current) setSt({ s: 'error', m: e instanceof Error ? e.message : 'failed to load' }); },
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  useEffect(() => { reload(); }, [reload]);
  const setOptimistic = useCallback((next: T) => { if (alive.current) setSt({ s: 'ok', data: next }); }, [alive]);
  return { st, setOptimistic, reload };
}

type Alive = React.MutableRefObject<boolean>;

// ── Power card: now / schedule / keep-awake ──
// The dry-run ("next tick") and the keep-awake action moved to the Overview's key facts (Mock 2); this card keeps the
// power action and the schedule with its editor.
function PowerCard({ vm, role, sched, powerBtn, alive, onChanged, openEditor = 0 }: { vm: MtVm; role: SaasRole; sched: UseSub<MtVmSchedule>; powerBtn: React.ReactNode; alive: Alive; onChanged: () => void; openEditor?: number }) {
  const canPower = CAN_POWER.includes(role);
  const [editing, setEditing] = useState(false);
  // An assistant answer proposed a schedule: the same editor opens (the person still presses Save).
  useEffect(() => { if (openEditor) setEditing(true); }, [openEditor]);

  const scheduleLine = () => {
    if (sched.st.s === 'loading') return <Loader size="xs" aria-label="Loading schedule" />;
    // codex #6: degrade gracefully if the schedule route is missing/404 (mock-ahead of the real mt-vms route) —
    // a candid line, never a crashed page. Editing is hidden while the schedule is unavailable.
    if (sched.st.s === 'error') return <Text size="xs" c="dimmed">Schedule unavailable</Text>;
    const d = sched.st.data;
    if (!d.enabled) return <Text size="sm" c="dimmed">No schedule — always-on / manual</Text>;
    const next = windowChange(d);
    return (
      <Stack gap={0} align="flex-end">
        <Text size="sm">{daysLabel(d.days)} {d.openUk}–{d.closeUk} {d.tz}</Text>
        {/* The WINDOW's next change, not a power promise — an override, capacity or an admin switch-off can keep the
            box where it is. Restored 2026-09-22: the legacy screen showed it and the SaaS rewrite dropped it. */}
        {next ? <Text size="xs" c="dimmed">{next}</Text> : null}
      </Stack>
    );
  };

  return (
    <Card withBorder>
      <Text fw={600} mb="xs">Power</Text>
      <Stack gap="xs">
        <Group justify="space-between"><Text size="sm" c="dimmed">Now</Text>{powerBtn ?? <Text size="xs" c="dimmed">view only</Text>}</Group>
        <Group justify="space-between" align="flex-start">
          <Text size="sm" c="dimmed">Schedule</Text>
          <Group gap="xs">
            {scheduleLine()}
            {canPower && sched.st.s === 'ok' ? (
              <Button size="compact-xs" variant="subtle" onClick={() => setEditing((e) => !e)} aria-label="Edit schedule">{editing ? 'Cancel' : 'Edit'}</Button>
            ) : !canPower ? <Tooltip label={NEEDS_POWER_HINT}><Text size="xs" c="dimmed">(needs Operator)</Text></Tooltip> : null}
          </Group>
        </Group>
        {editing && sched.st.s === 'ok' && canPower ? (
          <ScheduleEditor vm={vm} initial={sched.st.data} onDone={() => { if (alive.current) { setEditing(false); sched.reload(); onChanged(); } }} />
        ) : null}
      </Stack>
    </Card>
  );
}

/**
 * "What the worker would do next, and why" — the dry-run, on the card whose subject it is.
 *
 * It answers the question a schedule and an override together make hard to answer by reading: with an override,
 * a window, a cooldown and a backoff all in play, "will this box be on in ten minutes?" is not obvious from any
 * one of them. The server computes it with the SAME pure function the worker uses, from the org mirror and with
 * no Azure call, so it costs nothing and can mutate nothing.
 *
 * TWO THINGS IT DELIBERATELY DOES NOT CLAIM. It is not a promise: `asOf` is the mirror's timestamp, and tags,
 * power or the clock can move before the next tick — so the freshness is shown rather than implied. And a
 * suppressed action is not the same as no action: `willAct: false` means the worker WANTS to act and is holding
 * off this tick (cooldown or backoff), which reads very differently from a box that is already where it belongs.
 */
function NextTickLine({ plan }: { plan: UseSub<VmPlan> }) {
  if (plan.st.s === 'loading') return <Loader size="xs" aria-label="Loading what happens next" />;
  // A missing or failing dry-run must never take the Power card down with it — the card's own job still works.
  if (plan.st.s === 'error') return <Text size="xs" c="dimmed">What happens next is unavailable right now</Text>;
  const p = plan.st.data;
  const verb = p.action === 'none' ? 'Nothing to do' : p.action === 'start' ? 'Start it' : 'Stop it';
  const held = p.action !== 'none' && !p.willAct;
  return (
    <Group justify="space-between" align="flex-start" wrap="nowrap">
      <Text size="sm" c="dimmed" style={{ whiteSpace: 'nowrap' }}>Next tick</Text>
      <Stack gap={2} align="flex-end">
        <Text size="sm" ta="right">{held ? `${verb} — held this tick` : verb}</Text>
        <Text size="xs" c="dimmed" ta="right">{p.reason}</Text>
        <Text size="xs" c="dimmed" ta="right">from the mirror, <WhenAgo iso={p.asOf} /> — the live tick can differ</Text>
      </Stack>
    </Group>
  );
}

// days are ISO weekdays 1..7 (1=Mon..7=Sun) — the canonical backend encoding (packages/api vm-tags.ts).
export function daysLabel(days: number[]): string {
  if (days.length === 7) return 'Every day';
  if (days.length === 5 && [1, 2, 3, 4, 5].every((d) => days.includes(d))) return 'Mon–Fri';
  const N = ['', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']; // N[1]=Mon..N[7]=Sun (index 0 unused)
  return days.map((d) => N[d] ?? '?').join(', ');
}

function ScheduleEditor({ vm, initial, onDone }: { vm: MtVm; initial: MtVmSchedule; onDone: () => void }) {
  const [enabled, setEnabled] = useState(initial.enabled);
  // the window, timezone and days are the shared control (ScheduleFields) — the create form's "Set active hours?" renders it too
  const f = useScheduleFields(initial);
  const [busy, setBusy] = useState(false);
  // This editor mounts/unmounts on the Cancel/edit toggle INDEPENDENTLY of the owner, so its OWN mounted ref (not the
  // owner `alive`, which stays true after the editor alone unmounts) guards save()'s post-await work: a save→Cancel→
  // reject must not toast/setBusy on the unmounted editor, and a save→Cancel→success must not call onDone() (codex).
  const mounted = useRef(true);
  // Setup sets it TRUE, not only teardown false: StrictMode (main.tsx) mounts → tears down → mounts again in dev, and a
  // cleanup-only flag stayed false after that, so every save in the dev/mock build succeeded at the server and was then
  // dropped here — no toast, the editor never closed (found 2026-09-22 by driving the save in a real browser).
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  const save = async () => {
    f.setErr(null);
    const window = enabled ? f.build() : null;
    if (enabled && !window) return; // the control names the problem
    setBusy(true);
    try {
      // §4.0: validate → mutate (SIMULATED — the live power transition is the worker's GATE-D action) → audit/notify
      // are produced by the mock → cascade (parent re-loads the schedule via onDone).
      await api.mt.vms.setSchedule(vm.id, window ? { enabled: true, openUk: window.openUk, closeUk: window.closeUk, days: window.days, tz: window.tz } : { enabled: false });
      if (!mounted.current) return; // do not toast/onDone after the editor unmounted (e.g. the user hit Cancel mid-save)
      notifications.show({ color: 'green', title: 'Schedule updated', message: `${vm.name}: ${window ? `${window.openUk}–${window.closeUk} ${window.tz}` : 'schedule off'}. The live power transition runs via the worker.` });
      onDone(); // unmounts this editor — nothing runs after it below
    } catch (e) {
      if (!mounted.current) return;
      notifications.show({ color: 'red', title: 'Schedule change failed', message: e instanceof Error ? e.message : 'failed' });
      setBusy(false); // stay mounted on failure (no onDone) → re-enable Save
    }
  };

  return (
    <Card withBorder p="xs" bg="var(--mantine-color-gray-0)">
      <Stack gap="xs">
        <Switch checked={enabled} onChange={(e) => setEnabled(e.currentTarget.checked)} label="Schedule enabled" size="sm" />
        {enabled ? <ScheduleFields f={f} /> : null}
        <Group gap="xs">
          <Button size="compact-xs" onClick={() => void save()} loading={busy}>Save schedule</Button>
        </Group>
        <Text size="xs" c="dimmed">Editing the window is a policy write the worker reads — the live start/stop is GATE-D, owner-run.</Text>
      </Stack>
    </Card>
  );
}

/** Keep the box awake for 60 minutes — the ONE call behind the Keep awake button and the assistant's confirm dialog. */
async function keepAwakeFor(vm: MtVm, idle: UseSub<VmIdleStatus>, alive: Alive): Promise<void> {
  if (idle.st.s !== 'ok') return;
  const prev = idle.st.data;
  idle.setOptimistic({ ...prev, suppressedUntil: new Date(Date.now() + 60 * 60_000).toISOString(), phase: 'suppressed' });
  try {
    await api.mt.vms.keepAwake(vm.id, { minutes: 60 });
    if (!alive.current) return; // codex #2
    notifications.show({ color: 'blue', title: 'Kept awake', message: `${vm.name} will stay awake for 60 min (idle sleep deferred).` });
    idle.reload(); // codex #1: cascades to every idle consumer
  } catch (e) {
    if (!alive.current) return;
    idle.setOptimistic(prev); // rollback
    notifications.show({ color: 'red', title: 'Keep-awake failed', message: e instanceof Error ? e.message : 'failed' });
  }
}

/**
 * An action an assistant answer proposed, on this machine's page (UI-P1-003 wave 8). Each opens the action's normal
 * dialog; when the action is not possible here (the role, the box's state, the money switch) the page says why instead.
 */
function AssistantSuggestion({ action, vm, role, s, idle, alive, spendEnabled, onWake, onChanged, onGone, onClose }: {
  action: BoxAssistantAction; vm: MtVm; role: SaasRole; s: BoxStatus; idle: UseSub<VmIdleStatus>; alive: Alive; spendEnabled: boolean | null;
  onWake: () => void; onChanged: () => void; onGone: () => void; onClose: () => void;
}) {
  const canPower = CAN_POWER.includes(role);
  const [busy, setBusy] = useState(false);
  const unavailable = (reason: string) => (
    <Alert {...ALERT_A11Y} color="gray" variant="light" title="The assistant’s suggestion is not available here" withCloseButton onClose={onClose} closeButtonLabel="Dismiss">
      {reason}
    </Alert>
  );
  if (action.kind === 'resize') {
    if (!allowedOps(role, vm).includes('resize')) return unavailable('Changing the size needs the org-admin role.');
    const block = opBlockReason('resize', spendEnabled);
    if (block) return unavailable(block);
    return <BoxOpDialog op="resize" vm={vm} onClose={onClose} onChanged={onChanged} onGone={onGone} />;
  }
  if (!canPower) return unavailable(NEEDS_POWER_HINT);
  if (action.kind === 'wake') {
    if (s.action !== 'wake' && s.action !== 'retry') return unavailable(`${vm.name} cannot be woken from its current state (${s.label}).`);
    return (
      <Modal opened onClose={onClose} title={`Wake ${vm.name}?`}>
        <Stack>
          <Text size="sm">This starts the machine in Azure, so compute billing starts again while it runs. Its disk and public IP bill either way.</Text>
          <Text size="xs" c="dimmed">The assistant suggested this. Nothing has changed yet.</Text>
          <Group justify="flex-end">
            <Button variant="default" onClick={onClose}>Cancel</Button>
            <Button onClick={() => { onClose(); onWake(); }}>Wake now</Button>
          </Group>
        </Stack>
      </Modal>
    );
  }
  // keep-awake
  if (idle.st.s !== 'ok') return unavailable('The idle state of this machine could not be read.');
  const held = idle.st.data.suppressedUntil && new Date(idle.st.data.suppressedUntil).getTime() > Date.now();
  if (held) return unavailable(`${vm.name} is already being kept awake.`);
  return (
    <Modal opened onClose={onClose} title={`Keep ${vm.name} awake for 60 minutes?`}>
      <Stack>
        <Text size="sm">Idle sleep is put off for 60 minutes, so the machine keeps billing compute while it runs. The idle budget guard can still put it to sleep.</Text>
        <Text size="xs" c="dimmed">The assistant suggested this. Nothing has changed yet.</Text>
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose} disabled={busy}>Cancel</Button>
          <Button loading={busy} onClick={() => {
            setBusy(true);
            void keepAwakeFor(vm, idle, alive).finally(() => { if (alive.current) onClose(); });
          }}>Keep awake 60m</Button>
        </Group>
      </Stack>
    </Modal>
  );
}

function KeepAwakeControl({ vm, role, idle, alive }: { vm: MtVm; role: SaasRole; idle: UseSub<VmIdleStatus>; alive: Alive }) {
  const canPower = CAN_POWER.includes(role);
  const [busy, setBusy] = useState(false);

  if (idle.st.s === 'loading') return <Loader size="xs" aria-label="Loading keep-awake state" />;
  if (idle.st.s === 'error') return <Text size="xs" c="red">—</Text>;
  const suppressed = idle.st.data.suppressedUntil && new Date(idle.st.data.suppressedUntil).getTime() > Date.now();

  const keepAwake = async () => {
    if (!canPower || idle.st.s !== 'ok') return;
    setBusy(true);
    try {
      await keepAwakeFor(vm, idle, alive);
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  if (suppressed) return <Badge color="blue" variant="light">Awake (held)</Badge>;
  if (!canPower) return <Tooltip label={NEEDS_POWER_HINT}><Text size="xs" c="dimmed">Off (needs Operator)</Text></Tooltip>;
  return <Button size="compact-xs" variant="default" onClick={() => void keepAwake()} loading={busy}>Keep awake 60m</Button>;
}

// ── Idle auto-sleep card (M9) ──
function IdleCard({ vm, role, idle, alive }: { vm: MtVm; role: SaasRole; idle: UseSub<VmIdleStatus>; alive: Alive }) {
  const canPolicy = CAN_POLICY.includes(role);
  const [busy, setBusy] = useState(false);

  if (idle.st.s === 'loading') return <Card withBorder><Text fw={600} mb="xs">Idle auto-sleep</Text><Loader size="sm" aria-label="Loading idle policy" /></Card>;
  if (idle.st.s === 'error') return <Card withBorder><Text fw={600} mb="xs">Idle auto-sleep</Text><Alert color="red" variant="light">Couldn’t load idle policy: {idle.st.m}</Alert></Card>;

  const d = idle.st.data;
  const enabled = d.policy.enabled && d.policy.enabledWorkloads.includes(d.workload);
  const heavyWorkload = d.workload === 'serving' || d.workload === 'k8s';

  const toggle = async (next: boolean) => {
    if (!canPolicy || idle.st.s !== 'ok') return;
    setBusy(true);
    const prev = idle.st.data;
    idle.setOptimistic({ ...prev, policy: { ...prev.policy, enabled: next, enabledWorkloads: next ? [...new Set([...prev.policy.enabledWorkloads, prev.workload])] : prev.policy.enabledWorkloads } });
    try {
      await api.mt.vms.setIdlePolicy(vm.id, { enabled: next });
      if (!alive.current) return; // codex #2
      notifications.show({ color: 'green', title: 'Idle policy updated', message: `${vm.name}: sleep-when-idle ${next ? 'on' : 'off'}.` });
      idle.reload(); // codex #1: re-reads the shared idle status for every consumer
    } catch (e) {
      if (!alive.current) return;
      idle.setOptimistic(prev); // rollback → the toggle reverts to its prior value
      notifications.show({ color: 'red', title: 'Idle policy change failed', message: e instanceof Error ? e.message : 'failed' });
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  return (
    <Card withBorder>
      <Text fw={600} mb="xs">Idle auto-sleep</Text>
      <Group justify="space-between" mb="xs">
        {canPolicy ? (
          <Switch checked={enabled} disabled={busy} onChange={(e) => void toggle(e.currentTarget.checked)} label="Sleep when idle" size="sm" />
        ) : (
          <Tooltip label={NEEDS_POLICY_HINT}>
            <Switch checked={enabled} disabled label="Sleep when idle (needs Admin)" size="sm" />
          </Tooltip>
        )}
        <StatusBadge color={enabled ? 'blue' : 'gray'}>{phaseLabel(d.phase, enabled)}</StatusBadge>
      </Group>

      {heavyWorkload ? (
        <Alert {...ALERT_A11Y} color="orange" variant="light" mb="xs" title={`${WORKLOAD_LABEL[d.workload]} — auto-sleep is off by default`}>
          For serving / k8s, auto-sleep is OFF by default. Turning it on drains &amp; stops the node when there’s no
          traffic / no pods running — make sure that’s safe for this workload.
        </Alert>
      ) : null}

      <Stack gap={4}>
        <KV k="Idle after" v={`${d.policy.idleThresholdMin} min no traffic`} />
        <KV k="Warn first" v={`${d.policy.graceMin} min “keep awake?” prompt`} />
        <KV k="Boot grace" v={`${d.policy.bootGraceMin} min after a wake (anti-flap)`} />
        {/* Cost honesty (DOMAIN §3) — never imply $0/free. */}
        <KV k="Saves" v="compute only — disk + public IP keep billing" />
      </Stack>
      <Text size="xs" c="dimmed" mt="xs">{d.costDisclosure}. The live deallocate runs via the worker (GATE-D), simulated here.</Text>
    </Card>
  );
}

function phaseLabel(phase: VmIdleStatus['phase'], enabled: boolean): string {
  if (phase === 'skipped-spot-state') return 'Spot-blocked'; // a DISTINCT spot concern, never "idle/off" (DOMAIN §4)
  if (!enabled) return 'Off';
  switch (phase) {
    case 'grace': return 'Sleeping soon';
    case 'idle-candidate': return 'Idle';
    case 'suppressed': return 'Kept awake';
    case 'boot-grace': return 'Booting';
    default: return 'Active';
  }
}

// ── Workload type card ──
function WorkloadCard({ vm, role, idle, alive }: { vm: MtVm; role: SaasRole; idle: UseSub<VmIdleStatus>; alive: Alive }) {
  const canPolicy = CAN_POLICY.includes(role);
  const [busy, setBusy] = useState(false);

  if (idle.st.s === 'loading') return <Card withBorder><Text fw={600} mb="xs">Workload type</Text><Loader size="sm" aria-label="Loading workload type" /></Card>;
  if (idle.st.s === 'error') return <Card withBorder><Text fw={600} mb="xs">Workload type</Text><Alert color="red" variant="light">Couldn’t load workload type</Alert></Card>;

  const d = idle.st.data;
  const setWorkload = async (next: WorkloadType) => {
    if (!canPolicy || idle.st.s !== 'ok' || next === d.workload) return;
    setBusy(true);
    const prev = idle.st.data;
    idle.setOptimistic({ ...prev, workload: next });
    try {
      await api.mt.vms.setWorkload(vm.id, { workload: next });
      if (!alive.current) return; // codex #2
      notifications.show({ color: 'green', title: 'Workload type set', message: `${vm.name} is now a ${WORKLOAD_LABEL[next]} — it drives the idle/wake defaults.` });
      idle.reload(); // codex #1: the Idle card re-evaluates its workload-aware warning from the SAME state
    } catch (e) {
      if (!alive.current) return;
      idle.setOptimistic(prev); // rollback → the segmented control reverts to its prior value
      notifications.show({ color: 'red', title: 'Workload change failed', message: e instanceof Error ? e.message : 'failed' });
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  return (
    <Card withBorder>
      <Text fw={600} mb="xs">Workload type</Text>
      {canPolicy ? (
        <SegmentedControl
          fullWidth size="xs" value={d.workload} disabled={busy}
          onChange={(v) => void setWorkload(v as WorkloadType)}
          aria-label="Workload type"
          data={[
            { label: 'Dev box', value: 'interactive' },
            { label: 'Serving', value: 'serving' },
            { label: 'k8s', value: 'k8s' },
          ]}
        />
      ) : (
        <Tooltip label={NEEDS_POLICY_HINT}>
          <Text size="sm">{WORKLOAD_LABEL[d.workload]} <Text span size="xs" c="dimmed">(needs Admin to change)</Text></Text>
        </Tooltip>
      )}
      <Text size="xs" c="dimmed" mt="xs">
        The operator-set type is authoritative over the agent’s advisory — it drives the idle / wake defaults
        (serving &amp; k8s default to auto-sleep OFF).
      </Text>
    </Card>
  );
}

// ── Access mode card (M10) ──
function AccessCard({ vm, role, alive, onChanged, domains, onOpenDomains }: {
  vm: MtVm; role: SaasRole; alive: Alive; onChanged: () => void; domains: UseSub<MtDomain[]>; onOpenDomains?: () => void;
}) {
  const acc = useSub<AccessViewV1>(() => api.mt.vms.access(vm.id), [vm.id], alive);
  const canPower = CAN_POWER.includes(role);
  const [busy, setBusy] = useState(false);

  if (acc.st.s === 'loading') return <Card withBorder><Text fw={600} mb="xs">Access</Text><Loader size="sm" aria-label="Loading access mode" /></Card>;
  if (acc.st.s === 'error') return <Card withBorder><Text fw={600} mb="xs">Access</Text><Alert color="red" variant="light">Couldn’t load access mode</Alert></Card>;

  const d = acc.st.data;
  const setMode = async (next: AccessMode) => {
    if (!canPower || acc.st.s !== 'ok' || next === d.accessMode) return;
    setBusy(true);
    const prev = acc.st.data;
    acc.setOptimistic({ ...prev, accessMode: next });
    try {
      await api.mt.vms.setAccessMode(vm.id, { mode: next });
      if (!alive.current) return; // codex #2
      notifications.show({ color: 'green', title: 'Access mode set', message: `${vm.name}: ${next}. The live NSG lockdown runs via the worker (GATE-D).` });
      acc.reload();
      onChanged(); // the Timeline records the change (T10)
    } catch (e) {
      if (!alive.current) return;
      acc.setOptimistic(prev); // rollback → the segmented control reverts to its prior value
      notifications.show({ color: 'red', title: 'Access mode change failed', message: e instanceof Error ? e.message : 'failed' });
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  return (
    <Card withBorder>
      <Text fw={600} mb="xs">Access</Text>
      <Stack mb="xs"><BoxAddress vm={vm} domains={domains} onOpenDomains={onOpenDomains} /></Stack>
      <Group justify="space-between" mb="xs">
        <Text size="sm" c="dimmed">Mode</Text>
        {canPower ? (
          <SegmentedControl
            size="xs" value={d.accessMode} disabled={busy}
            onChange={(v) => void setMode(v as AccessMode)}
            aria-label="Access mode"
            data={[
              { label: 'Public IP', value: 'public' },
              { label: 'Private (Bastion)', value: 'private' },
            ]}
          />
        ) : (
          <Tooltip label={NEEDS_POWER_HINT}>
            <Text size="sm">{d.accessMode === 'private' ? 'Private (Bastion)' : 'Public IP'} <Text span size="xs" c="dimmed">(needs Operator)</Text></Text>
          </Tooltip>
        )}
      </Group>
      <Text size="xs" c="dimmed">
        {d.accessMode === 'private'
          ? 'No public IP — reach it via Bastion. Management: ' + d.mgmtAccess + '.'
          : 'Public IP is NSG-locked to the activator, so wake/auth can’t be bypassed.'}
      </Text>
      {/* Cost honesty (DOMAIN §3) — the IP / Bastion still bills. */}
      <Text size="xs" c={d.cost.hasStaticIpCost ? undefined : 'dimmed'} fw={d.cost.hasStaticIpCost ? 600 : undefined} mt={4}>{d.cost.line}</Text>
      {/* Direct-connect endpoint (advanced), ONLY for a public-mode box — mounted conditionally so a private box
          fires no network describe and switching to private immediately unmounts any stale readout (codex). */}
      {d.accessMode === 'public' && <DirectConnect vm={vm} alive={alive} />}
    </Card>
  );
}

// ── Direct-connect readout (mounted only for a public-mode box) — the STABLE DNS name + the FQDN-preferring ssh
//    hint, secondary to the auto-wake box URL. A live read-only network describe; degrades quietly on load/error. ──
function DirectConnect({ vm, alive }: { vm: MtVm; alive: Alive }) {
  const net = useSub<VmNetwork>(() => api.mt.vms.network(vm.id), [vm.id], alive);
  if (net.st.s !== 'ok' || !net.st.data.publicIp) return null; // no public IP (or not loaded) → nothing to show
  const n = net.st.data;
  return (
    <Stack gap={2} mt="xs">
      {n.publicFqdn && (
        <Text size="xs"><Text span c="dimmed">DNS name </Text><Text span ff="monospace">{n.publicFqdn}</Text><Text span c="dimmed"> — stable across IP changes</Text></Text>
      )}
      {n.sshEndpoint && (
        <Text size="xs"><Text span c="dimmed">Direct SSH </Text><Text span ff="monospace">{n.sshEndpoint}</Text></Text>
      )}
    </Stack>
  );
}

// ── Spot health card (enriched: real max-price + the DISTINCT start-block reason + eviction history) ──
function SpotHealthCard({ vm }: { vm: MtVm }) {
  /**
   * An on-demand server gets an honest card instead of this one. It used to render unconditionally, which was
   * harmless only while no on-demand box could reach a detail screen — owner decision D10 (`ISLET`, 2026-09-09)
   * changed that. On such a box every line here is wrong, and one of them is FABRICATED: `evictions30d` falls back
   * to a hardcoded 3 when there is no failure history, so a server that can never be evicted would have shown
   * "3 evictions in the last 30 days". A blank card would also be wrong — the reader would wonder where spot health
   * went — so the slot says WHY it does not apply.
   */
  // A box whose type the last read could not recognise is neither: the server refuses power actions on it until a
  // read says what it is (vm-priority.ts, 2026-09-19). Calling it on-demand here would be the same guess, on screen.
  if (vm.priority === 'unknown') {
    return (
      <Card withBorder>
        <Text fw={600} mb="xs">Spot health</Text>
        <Text size="sm" c="dimmed">
          The last read of this server did not report a type we recognise, so we cannot say whether it is spot or
          on-demand. Start and stop are refused until a read does — nothing is guessed in the meantime.
        </Text>
      </Card>
    );
  }
  if (vm.priority != null && vm.priority !== 'spot') {
    return (
      <Card withBorder>
        <Text fw={600} mb="xs">Spot health</Text>
        <Stack gap={4}>
          <Text size="sm" c="dimmed">
            This is an <strong>on-demand</strong> server, so spot health does not apply to it: it is not bid on,
            not evicted when a price moves, and never waits for spot capacity.
          </Text>
          <Text size="sm" c="dimmed">
            It still scales to zero on its schedule and when idle, exactly like a spot server.
          </Text>
        </Stack>
        {/* An on-demand start can still be refused — quota, no room for this size, a size the region does not
            offer. The reason is recorded since 2026-09-19 and shown here, in the card this box has. */}
        {vm.startBlockReason ? (
          <Alert {...ALERT_A11Y} color="red" variant="light" mt="xs" title={`Start blocked — ${vm.lastStartError ?? 'reason recorded'}`}>
            {vm.startBlockReason}
          </Alert>
        ) : null}
        <StartAcceptedNotice vm={vm} />
        <BackoffIndicator vm={vm} />
      </Card>
    );
  }
  return <SpotHealthBody vm={vm} />;
}

/**
 * The spot box's card. Its own component so the history fetch below is a hook on EVERY render of it — the
 * on-demand branch above returns before any hook could run.
 */
function SpotHealthBody({ vm }: { vm: MtVm }) {
  /**
   * The eviction line is READ, not invented (2026-09-19). It used to be computed from nothing: a box with no failure
   * history showed "3 / 30d", and "last recovered 51s" was a constant — on every spot box, in the real build, as a
   * fact about that box. It now comes from the org's eviction feed, filtered to this box, and says when it cannot be
   * sure (a full page whose oldest row is still inside the window means the count may be short).
   */
  const [history, setHistory] = useState<BoxEvictionSummary | 'loading' | 'unavailable'>('loading');
  const [published, setPublished] = useState<StopCauseSummary | null>(null);
  useEffect(() => {
    let live = true;
    setHistory('loading');
    setPublished(null);
    api.mt.stopSummary(vm.id).then(async summary => {
      if (summary.provenance === 'durable') { if (live) setPublished(summary); return; }
      const h = await api.mt.evictionHistory();
      if (live) setHistory(boxEvictionSummary(h.events, vm.azureId));
    })
      .catch(() => { if (live) setHistory('unavailable'); });
    return () => { live = false; };
  }, [vm.id, vm.azureId]);
  // codex #3: render the REAL bid ceiling, not a hardcoded "cap = on-demand". -1 / null = up-to-on-demand (never
  // evicted on price); a finite number = that explicit cap (evicted when the spot price exceeds it).
  const maxPriceLine = vm.maxPrice == null || vm.maxPrice === -1
    ? 'up to on-demand — never evicted on price'
    : `capped at $${vm.maxPrice}/hr — evicted when the spot price exceeds it`;
  // codex #3 + #4: surface the DISTINCT spot start-block class + its operator action when present (price ≠ capacity
  // ≠ quota ≠ sku — DOMAIN §4). The block reason names the RIGHT next step; never collapsed.
  const blockReason = vm.startBlockReason ?? null;
  const blockClass = vm.lastStartError ?? null;
  const evictionsLine = published ? `${published.confirmed} confirmed in the last 30 days · ${published.coverage === 'retained' ? 'evidence retained' : 'coverage incomplete'}` : history === 'loading' ? 'loading…'
    : history === 'unavailable' ? 'history unavailable right now'
      : `${history.atLeast ? 'at least ' : ''}${history.evictions30d} in the last 30 days · ${
        history.lastRecoveredAt ? `last recovered ${ago(history.lastRecoveredAt)}` : 'no recovery recorded'}`;
  return (
    <Card withBorder>
      <Text fw={600} mb="xs">Spot health</Text>
      <Stack gap={4}>
        {/* The old line TEMPLATED the priority into a sentence written for spot: an on-demand box rendered
            "on-demand only — never an on-demand fallback", which contradicts itself in front of the customer.
            Since GATE-A (2026-07-10) on-demand is a deliberate choice, so the two cases say different things —
            and the no-fallback promise stays on the case it is actually about (F11 sweep, 2026-09-08). */}
        <KV
          k="Priority"
          v={vm.priority === 'spot' ? 'spot — never an on-demand fallback' : `${vm.priority} — chosen at create`}
        />
        <KV k="Max price" v={maxPriceLine} />
        {vm.evictedAt ? <KV k={vm.stopCauseMarker?.provenance === 'legacy' ? 'Legacy eviction report' : 'Evicted'} v={`now — since ${ago(vm.evictedAt)}, coming back`} /> : null}
        <KV k={published ? "Confirmed evictions" : "Legacy eviction reports"} v={evictionsLine} />
        {published?.coverage !== 'retained' && published ? <Text size="xs" c="dimmed">Pending or expired evidence is excluded; this is not an eviction rate.</Text> : !published && history !== 'loading' ? <Text size="xs" c="dimmed">Historical reports do not verify the stop cause.</Text> : null}
      </Stack>
      {blockReason ? (
        <Alert color="red" variant="light" mt="xs" title={`Start blocked — ${blockClass}`}>
          {blockReason}
        </Alert>
      ) : null}
      <StartAcceptedNotice vm={vm} />
      {/* Backoff indicator (S6): shows when VM is in exponential backoff after failed start attempts. */}
      <BackoffIndicator vm={vm} />
      {/* This used to be a disabled "Change…" labelled owner-gated — true while no screen could reach the operation.
          It is in the Manage menu now (2026-09-19), so the card points there instead of contradicting it. */}
      <Text size="xs" c="dimmed" mt="xs">Change the bid under <b>Manage → Change max price</b> (a running box restarts).</Text>
      <Text size="xs" c="dimmed" mt="xs">On eviction: autosave is <b>advisory</b> (opt-in in-VM agent; pre-warning not guaranteed).</Text>
    </Card>
  );
}

/**
 * Shown only while Azure has ACCEPTED a start and the box has not been observed running yet. A failure that was on
 * record before stays visible as a previous failure (the server projects it as `priorStartError`, not as a current
 * block) until the worker sees the box running, or records a new reason if the start does not complete.
 */
function StartAcceptedNotice({ vm }: { vm: MtVm }) {
  if (!vm.startAcceptedAt) return null;
  return (
    <Alert {...ALERT_A11Y} color="blue" variant="light" mt="xs" title="Start accepted — waiting for Azure to report it running">
      {`Accepted ${ago(vm.startAcceptedAt)}.`}
      {vm.priorStartError ? ` Previous failure: ${vm.priorStartError} — if the box is still down at the next check, the worker records it as a failed start and backs off.` : ''}
    </Alert>
  );
}

/**
 * The hosts mapped to this box, from the domain list's mappings. `null` = unknowable: a domain row without `boxes` (an
 * older server) could hide a mapping, so the answer is "unknown", never "none". ARM ids are case-insensitive.
 */
export function hostsForBox(domains: MtDomain[], azureId: string): DomainBoxHostV1[] | null {
  if (domains.some((d) => !Array.isArray(d.boxes))) return null;
  const id = azureId.toLowerCase();
  return domains.flatMap((d) => d.boxes ?? []).filter((b) => b.boxAzureId.toLowerCase() === id);
}

/** Only `active` may read as reachable; a pending or disabled binding says plainly that opening the host does not wake the box. */
const HOST_STATE: Record<DomainBoxHostV1['state'], { label: string; color: string; note: string }> = {
  active: { label: 'Active', color: 'green', note: 'opening it wakes the box (~60s)' },
  pending: { label: 'Pending', color: 'gray', note: 'mapped, not routing yet — opening it does not wake the box' },
  inactive: { label: 'Inactive', color: 'red', note: 'routing is off — opening it does not wake the box' },
};

/** How to reach this box (UI-F-009): its real mapped host(s) with their state, or "No address yet" — never a placeholder host. */
function BoxAddress({ vm, domains, onOpenDomains, align = 'left' }: { vm: MtVm; domains: UseSub<MtDomain[]>; onOpenDomains?: () => void; align?: 'left' | 'right' }) {
  if (domains.st.s === 'loading') return <Text size="sm" ta={align}>…</Text>;
  const hosts = domains.st.s === 'ok' ? hostsForBox(domains.st.data, vm.azureId) : null;
  if (!hosts) return <Text size="sm" ta={align}>Address unknown — the domain mappings could not be read</Text>;
  if (hosts.length === 0) {
    return (
      <Stack gap={2} align={align === 'right' ? 'flex-end' : 'flex-start'}>
        <Text size="sm" ta={align}>No address yet — a machine gets one at create when its account has a verified domain</Text>
        {onOpenDomains ? <Anchor component="button" type="button" size="sm" onClick={onOpenDomains}>Open Domains</Anchor> : null}
      </Stack>
    );
  }
  return (
    <Stack gap={4} align={align === 'right' ? 'flex-end' : 'flex-start'} style={{ minWidth: 0 }}>
      {hosts.map((h) => (
        <Stack key={h.host} gap={0} align={align === 'right' ? 'flex-end' : 'flex-start'} style={{ minWidth: 0 }}>
          <Group gap={6} wrap="nowrap" style={{ minWidth: 0 }}>
            <Text size="sm" fw={500} style={{ overflowWrap: 'anywhere' }}>{h.host}</Text>
            <StatusBadge color={HOST_STATE[h.state].color}>{HOST_STATE[h.state].label}</StatusBadge>
          </Group>
          <Text size="xs" c="dimmed" ta={align}>{HOST_STATE[h.state].note}</Text>
        </Stack>
      ))}
    </Stack>
  );
}

function KV({ k, v }: { k: string; v: string }) {
  return (
    <Group justify="space-between" wrap="nowrap" gap="md">
      <Text size="sm" c="dimmed">{k}</Text>
      <Text size="sm" ta="right">{v}</Text>
    </Group>
  );
}


/**
 * Backoff notice (S6): while the worker is spacing out start attempts after failed spot starts, say when it tries next.
 * Information only — the header's Retry button (capacity / eviction) is the one action that starts the box now; a
 * separate "force retry" was removed by owner decision (DEC-2026-10-21-OCT, RETRY=REMOVE). The cadence mirrors
 * `backoffIntervalMs` (packages/api/src/reconcile-shared/reconcile-backoff.ts): capacity doubles from 1 minute up to
 * 30; quota / price / SKU blocks are re-checked every 30 minutes because only an action outside the app clears them.
 */
const OPERATOR_ACTION_BLOCKS = ['quota', 'spot_price_too_low', 'sku_region_unavailable'];
/** The reason sentence for a non-operator-action backoff, picked by the failure class on record. */
function backoffReason(cls: string | null | undefined): string {
  const waits = 'The worker waits longer after each one (up to 30 minutes)';
  if (cls === 'transient') return `${waits} so it does not keep hitting Azure while it is unreachable or busy.`;
  if (cls === 'capacity') return `${waits} so it does not keep hitting Azure while capacity is short.`;
  return `${waits} before trying again.`;
}
function BackoffIndicator({ vm }: { vm: MtVm }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const interval = setInterval(() => setNow(Date.now()), 60_000); // keep the countdown fresh
    return () => clearInterval(interval);
  }, []);

  if (!vm.backoffActive) return null;

  const retryAt = vm.nextRetryAt ? new Date(vm.nextRetryAt).getTime() : NaN;
  const retryInMin = Number.isFinite(retryAt) ? Math.max(0, Math.round((retryAt - now) / 60_000)) : null;
  const retryInText = retryInMin === null ? 'soon'
    : retryInMin < 60 ? `about ${retryInMin} min` : `about ${Math.floor(retryInMin / 60)} h ${retryInMin % 60} min`;
  const failures = vm.retryCount ?? 0;
  const operatorAction = (OPERATOR_ACTION_BLOCKS.includes(vm.lastStartError ?? '') || isStartOperatorAction(vm.lastStartError));
  return (
    <Alert {...ALERT_A11Y} color="orange" variant="light" mt="xs" title={`Next start attempt ${retryInText}`}>
      <Text size="sm">
        {operatorAction
          ? 'Starting needs an action outside the app (see above). The worker re-checks every 30 minutes until it succeeds.'
          : `${failures} start attempt${failures === 1 ? '' : 's'} failed in a row. ${backoffReason(vm.lastStartError)}`}
      </Text>
    </Alert>
  );
}
/**
 * W3 (design 2026-07-19 rev 6) — per-assigned-SSH-key installed verdicts. ADVISORY, evidence-fresh: every
 * verdict claims ONLY what the agent's last accepted observation supports ("reported installed", never
 * "installed"), a stale/non-ok observation renders as UNKNOWN with its timestamp (an old ✓ never looks
 * fresh), and a box never observed reads "not reported yet". Hidden entirely for pre-W3 boxes (no snapshot).
 */
function SshKeysCard({ vm }: { vm: MtVm }) {
  const ssh = vm.sshKeys;
  if (!ssh || ssh.assigned.length === 0) return null;
  const t = (iso?: string) => (iso ? new Date(iso).toLocaleTimeString() : '');
  const verdictEl = (k: (typeof ssh.assigned)[number]) => {
    switch (k.verdict) {
      case 'reported-installed':
        return <Badge size="sm" variant="light" color="teal">reported installed {t(k.observedAt)}</Badge>;
      case 'not-in-last-report':
        return <Badge size="sm" variant="light" color="orange">not in last report {t(k.observedAt)}</Badge>;
      case 'unknown':
        return (
          <Text size="xs" c="dimmed">
            unknown — last observed {t(k.observedAt)}, not re-verified{k.reason ? ` (${k.reason})` : ''}
          </Text>
        );
      default:
        return <Text size="xs" c="dimmed">not reported yet</Text>;
    }
  };
  return (
    <Card withBorder component="section" aria-label="SSH keys">
      <Text fw={600} mb="xs">SSH keys</Text>
      {ssh.assigned.map((k) => (
        <Group key={k.fingerprint} justify="space-between" wrap="nowrap" gap="md" mt={4}>
          <Stack gap={0} style={{ minWidth: 0 }}>
            <Text size="sm">{k.label ?? 'pasted key'}</Text>
            <Text size="xs" c="dimmed" ff="monospace" truncate title={k.fingerprint}>{k.fingerprint}</Text>
          </Stack>
          {verdictEl(k)}
        </Group>
      ))}
      {(ssh.unassignedObservedCount ?? 0) > 0 && (
        <Text size="xs" c="dimmed" mt="xs">
          {ssh.unassignedObservedCount} other key{ssh.unassignedObservedCount === 1 ? '' : 's'} observed on the box
          (not assigned at create).
        </Text>
      )}
      <Text size="xs" c="dimmed" mt="xs">
        Agent-reported, advisory. Removing a saved key from the registry never removes it from this box.
      </Text>
    </Card>
  );
}
