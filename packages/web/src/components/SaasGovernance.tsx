import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Alert, Anchor, Badge, Box, Button, Card, Chip, Group, Loader, Modal, Select, SimpleGrid, Stack, Table, Text, VisuallyHidden,
} from '@mantine/core';
import { CONNECTION_SCREEN_NAMES, type CloudConnectionV1, type CloudResourceV1 } from '@idlezero/contracts';
import { StatusBadge } from './StatusBadge';
import { api, type ObservedCostV1, type ObservedVmV1, type UnmanagedReportV1, type UnmanagedVmWithAccountV1 } from '../api';
import type { SaasRole } from './SaasSidebar';
import { OBSERVED_STATE, TrackNewVm } from './SaasObserve';
import { useAwsMachines, type AwsMachinesLoad } from './useAwsMachines';
import { formatMoney } from '../lib/money';
import { debugLog } from '../lib/debug';

/**
 * Existing machines (UI redesign 2026-12, wave 5 — the approved Mock 2 `ext` frame): ONE page for the machines this
 * product did not create. It merges three slices that used to be separate screens:
 *  - GAP-CONN A1 governance — the subscription VMs NOT managed by this control plane, per connected account, with HONEST
 *    per-account read status (a failing account is a visible banner, never a silent empty list — A2's UnmanagedReportV1).
 *    Adoption ("Take under management", org-admin) brings a SPOT VM under management by stamping the managedBy + org
 *    tags; the live tag write stays owner-gated (GATE-D).
 *  - BEYOND-SPOT C2 observe — read-only cost tracking of an existing VM (never powered, scheduled, tagged or changed);
 *    its "This month" is the BILLED figure only (Cost Management actuals, ~2-day lag) — never an estimate, "—" when it
 *    cannot be read, never $0. A bill is read ONLY on a click ("Read bill" on a row, or "Read this month's bills" for
 *    every observed row, one after another): `GET /mt/observe/:id/cost` re-verifies the VM against live Azure, runs a
 *    Cost Management query and may update the row's state — a live provider call with side effects, so opening the page
 *    never issues one.
 *  - the AWS inventory — read ONLY when the user clicks "Refresh AWS data": an inventory read is a LIVE provider check
 *    holding a per-connection lease (409 on a parallel read, an audit row on failure), so opening the page never
 *    issues one. Reads go one connection after another through the shared queue (`useAwsMachines` → `connectionRead`).
 *
 * Every read is independent and fail-soft: one broken read leaves its own card or banner, the rest renders.
 */
const ACCOUNT_STATUS: Record<string, { color: string; label: string }> = {
  forbidden: { color: 'orange', label: 'No permission' },
  'token-error': { color: 'red', label: 'Sign-in failed' },
  transient: { color: 'yellow', label: 'Temporarily unreachable' },
  unavailable: { color: 'gray', label: 'Unavailable' },
};

type Read<T> = { s: 'loading' } | { s: 'error'; m: string } | { s: 'ok'; d: T };
/** One observed VM's billed cost read. Absent from the map = not read yet (reads happen only on a click). */
type CostRead = { s: 'loading' } | { s: 'error' } | { s: 'ok'; c: ObservedCostV1 };

type AzureRow = { cloud: 'azure'; key: string; name: string; vm?: UnmanagedVmWithAccountV1; obs?: ObservedVmV1 };
type AwsRow = { cloud: 'aws'; key: string; name: string; connection: CloudConnectionV1; resource: CloudResourceV1 };
type Row = AzureRow | AwsRow;

const failure = (e: unknown, fallback: string) => (e instanceof Error ? e.message : fallback);
const ONLY_SPOT = 'Only spot machines can be taken under management';

/** Azure resource ids are case-insensitive; the report and the observed row may spell one VM differently. */
const idKey = (id: string) => id.toLowerCase();
const isSpot = (r: Row) => (r.cloud === 'aws' ? r.resource.spot : r.vm ? r.vm.isSpot : r.obs?.priorityAsSeen === 'spot');
const activeObserved = (rows: ObservedVmV1[]) => rows.filter((o) => o.state !== 'released');

export function SaasGovernance({ role, onNavigate }: { role: SaasRole; onNavigate?: (view: string) => void }) {
  const isAdmin = role === 'admin';
  const [report, setReport] = useState<Read<UnmanagedReportV1>>({ s: 'loading' });
  const [observed, setObserved] = useState<Read<ObservedVmV1[]>>({ s: 'loading' });
  const [costs, setCosts] = useState<Record<string, CostRead>>({});
  const [readingAll, setReadingAll] = useState(false);
  // Late results of a bill read must not land after the page is gone.
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);
  // Summary-strip count from the managed slice — a count we may not read (role) degrades to null → "—", never a fake 0.
  const [managedCount, setManagedCount] = useState<number | null>(null);
  // The AWS inventory is read only after an explicit click (see the header): false until "Refresh AWS data".
  const [awsRequested, setAwsRequested] = useState(false);
  const aws = useAwsMachines(awsRequested);
  const [confirm, setConfirm] = useState<UnmanagedVmWithAccountV1 | null>(null);
  const [adoptBusy, setAdoptBusy] = useState(false);
  const [adoptErr, setAdoptErr] = useState<string | null>(null);
  const [releaseErr, setReleaseErr] = useState<string | null>(null);
  const [observeOpen, setObserveOpen] = useState(false);
  const [howTo, setHowTo] = useState<AwsRow | null>(null);
  // Tags are named only when the connection's own names are known; otherwise the text stays general.
  const confirmGeneration = report.s === 'ok' ? report.d.accounts.find((a) => a.accountId === confirm?.accountId)?.nameGeneration : undefined;
  const confirmTag = confirmGeneration ? CONNECTION_SCREEN_NAMES[confirmGeneration].managedTag : null;
  const howToTag = howTo?.connection.awsControl?.ownershipTag.key ?? null;
  // §4.9 facets (FILTER axis — one-tap, distinct from sort): which rows, never reordering them.
  const [accountFilter, setAccountFilter] = useState<string | null>(null);
  const [spotOnly, setSpotOnly] = useState(false);

  const loadReport = () => {
    setReport({ s: 'loading' });
    debugLog('existing.report.start');
    Promise.resolve().then(() => api.mt.governance.report()).then(
      (d) => { debugLog('existing.report.end', { outcome: 'ok', vms: d.vms.length, accounts: d.accounts.length }); setReport({ s: 'ok', d }); },
      (e: unknown) => { debugLog('existing.report.end', { outcome: 'error' }); setReport({ s: 'error', m: failure(e, 'failed to load') }); },
    );
  };

  // The observed list only. Bills are read on a click (see the header comment): never here.
  const loadObserved = () => {
    let alive = true;
    setObserved({ s: 'loading' });
    debugLog('existing.observed.start');
    Promise.resolve().then(() => api.mt.observe()).then(
      (list) => {
        debugLog('existing.observed.end', { outcome: 'ok', count: list.observed.length });
        if (alive) setObserved({ s: 'ok', d: list.observed });
      },
      (e: unknown) => {
        debugLog('existing.observed.end', { outcome: 'error' });
        if (alive) setObserved({ s: 'error', m: failure(e, 'failed to load') });
      },
    );
    return () => { alive = false; };
  };

  // One observed VM's bill: a live Cost Management read with side effects, so it runs only from a click.
  const readCost = async (o: ObservedVmV1) => {
    setCosts((old) => ({ ...old, [o.id]: { s: 'loading' } }));
    try {
      const c = await api.mt.observe.cost(o.id);
      debugLog('existing.observed.cost.end', { id: o.id, outcome: c.totalMonthToDate === null ? 'unknown' : 'ok' });
      if (mounted.current) setCosts((old) => ({ ...old, [o.id]: { s: 'ok', c } }));
    } catch {
      // The row shows "the bill could not be read"; the card then shows no partial total.
      debugLog('existing.observed.cost.end', { id: o.id, outcome: 'error' });
      if (mounted.current) setCosts((old) => ({ ...old, [o.id]: { s: 'error' } }));
    }
  };
  const readBill = (o: ObservedVmV1) => {
    debugLog('existing.observed.cost.click', { id: o.id });
    void readCost(o);
  };
  // Every observed row, one after another — a page of observed VMs never fires a burst of Cost Management queries.
  const readAllBills = async () => {
    const active = observed.s === 'ok' ? activeObserved(observed.d) : [];
    debugLog('existing.observed.cost-all.click', { count: active.length });
    setReadingAll(true);
    for (const o of active) {
      if (!mounted.current) return;
      await readCost(o);
    }
    if (mounted.current) setReadingAll(false);
  };

  useEffect(loadReport, []);
  useEffect(loadObserved, []);
  useEffect(() => {
    Promise.resolve().then(() => api.mt.vms.list()).then(
      (vms) => setManagedCount(vms.length),
      () => { debugLog('existing.managed-count.end', { outcome: 'error' }); setManagedCount(null); },
    );
  }, []);

  const discover = () => {
    debugLog('existing.discover.click');
    loadReport();
  };
  const openObserve = () => {
    debugLog('existing.observe.click');
    setObserveOpen(true);
  };
  const refreshAws = () => {
    debugLog('existing.aws.refresh.click', { first: !awsRequested });
    if (awsRequested) aws.refresh(); else setAwsRequested(true);
  };
  const askAdopt = (vm: UnmanagedVmWithAccountV1) => {
    debugLog('existing.adopt.open', { accountId: vm.accountId });
    setAdoptErr(null);
    setConfirm(vm);
  };
  const adopt = (vm: UnmanagedVmWithAccountV1) => {
    debugLog('existing.adopt.confirm', { accountId: vm.accountId });
    setAdoptBusy(true);
    setAdoptErr(null);
    api.mt.governance.adopt({ accountId: vm.accountId, azureId: vm.azureId }).then(
      () => { debugLog('existing.adopt.end', { outcome: 'ok' }); setConfirm(null); setAdoptBusy(false); loadReport(); },
      (e: unknown) => { debugLog('existing.adopt.end', { outcome: 'error' }); setAdoptErr(failure(e, 'adopt failed')); setAdoptBusy(false); },
    );
  };
  const release = (o: ObservedVmV1) => {
    debugLog('existing.release.click', { id: o.id });
    setReleaseErr(null);
    api.mt.observe.release(o.id).then(
      () => { debugLog('existing.release.end', { id: o.id, outcome: 'ok' }); loadObserved(); },
      (e: unknown) => { debugLog('existing.release.end', { id: o.id, outcome: 'error' }); setReleaseErr(`${o.name}: ${failure(e, 'could not stop observing')}`); },
    );
  };
  const showHowTo = (r: AwsRow) => {
    debugLog('existing.aws.how-to.click', { connectionId: r.connection.id });
    setHowTo(r);
  };

  const accountName = (id: string) => (report.s === 'ok' ? report.d.accounts.find((a) => a.accountId === id)?.name : undefined) ?? id;

  const rows = useMemo<Row[]>(() => {
    const azure = new Map<string, AzureRow>();
    if (report.s === 'ok') {
      for (const vm of report.d.vms) azure.set(idKey(vm.azureId), { cloud: 'azure', key: `azure:${idKey(vm.azureId)}`, name: vm.name, vm });
    }
    if (observed.s === 'ok') {
      for (const obs of observed.d) {
        const k = idKey(obs.canonicalResourceId);
        const known = azure.get(k);
        azure.set(k, known ? { ...known, obs } : { cloud: 'azure', key: `azure:${k}`, name: obs.name, obs });
      }
    }
    const awsReads = aws.load.state === 'ok' ? aws.load.reads : [];
    const awsRows: AwsRow[] = awsReads.flatMap((r) => (r.state === 'ok'
      ? r.data.resources.map((resource) => ({ cloud: 'aws' as const, key: `aws:${r.connection.id}:${resource.id}`, name: resource.name, connection: r.connection, resource }))
      : []));
    return [...azure.values(), ...awsRows];
  }, [report, observed, aws.load]);

  const visibleRows = rows.filter((r) =>
    (!accountFilter || (r.cloud === 'azure' && (r.vm?.accountId ?? r.obs?.accountId) === accountFilter)) && (!spotOnly || isSpot(r)));
  const observedActive = observed.s === 'ok' ? activeObserved(observed.d) : null;

  return (
    <Stack>
      <Text size="sm" c="dimmed">
        Machines in your connected accounts that this product did not create. They are never started, stopped, tagged, or
        changed — unless an org-admin takes a spot machine under management.
      </Text>

      <SimpleGrid cols={{ base: 1, sm: 3 }}>
        <ObservedFigure observed={observedActive} loading={observed.s === 'loading'} />
        <BilledFigure observed={observedActive} costs={costs} loading={observed.s === 'loading'} />
        <AwsFigure load={aws.load} />
      </SimpleGrid>

      {report.s === 'ok' && (
        <SummaryStrip managed={managedCount} unmanaged={report.d.vms.length} observed={observedActive ? observedActive.length : null} onNavigate={onNavigate} />
      )}

      <Card withBorder>
        <Stack gap="sm">
          <Group gap="xs" wrap="wrap">
            <Button onClick={discover} loading={report.s === 'loading'}>Discover machines</Button>
            <Button
              variant="default"
              onClick={openObserve}
              disabled={!isAdmin}
              title={isAdmin ? undefined : 'Only an org-admin can start or stop observing a VM (cost is money data)'}
            >
              Observe a machine
            </Button>
            <Button variant="default" onClick={refreshAws} loading={aws.load.state === 'loading'}>Refresh AWS data</Button>
            <Button
              variant="default"
              onClick={() => { void readAllBills(); }}
              loading={readingAll}
              disabled={!observedActive || observedActive.length === 0}
              title={observedActive && observedActive.length === 0 ? 'No machine is observed yet' : undefined}
            >
              Read this month’s bills
            </Button>
            <Box style={{ flex: 1 }} />
            {report.s === 'ok' && report.d.accounts.length > 0 ? (
              <Select
                size="xs" clearable placeholder="All accounts" aria-label="Filter by account"
                data={report.d.accounts.map((a) => ({ value: a.accountId, label: a.name }))}
                value={accountFilter} onChange={setAccountFilter} style={{ width: 200 }}
              />
            ) : null}
            <Chip size="sm" checked={spotOnly} onChange={setSpotOnly}>Only manageable (spot)</Chip>
          </Group>
          {!isAdmin ? <Text size="xs" c="dimmed">Only an org-admin can start or stop observing a VM (cost is money data).</Text> : null}
          {(accountFilter || spotOnly) && rows.length > 0 ? (
            <Text size="xs" c="dimmed">{visibleRows.length} of {rows.length} shown</Text>
          ) : null}

          {report.s === 'error' ? <Alert color="red" title="Couldn’t load existing VMs">{report.m}</Alert> : null}
          {observed.s === 'error' ? <Alert color="red" title="Couldn’t load observed VMs">{observed.m}</Alert> : null}
          {releaseErr ? <Alert color="red" title="Couldn’t stop observing" withCloseButton closeButtonLabel="Dismiss this message" onClose={() => setReleaseErr(null)}>{releaseErr}</Alert> : null}
          {report.s === 'ok' ? <AccountBanners report={report.d} onNavigate={onNavigate} /> : null}
          <AwsBanners load={aws.load} />

          <RowsTable
            rows={visibleRows}
            loading={report.s === 'loading' || observed.s === 'loading'}
            emptyText={emptyText(report, observed)}
            isAdmin={isAdmin}
            accountName={accountName}
            costs={costs}
            onAdopt={askAdopt}
            onRelease={release}
            onReadBill={readBill}
            onHowTo={showHowTo}
          />
          <Text size="sm" c="dimmed">
            We make no estimate for these machines: every amount comes from the cloud bill only. Without access to read the
            bill you see “—”, not $0.
          </Text>
        </Stack>
      </Card>

      <SimpleGrid cols={{ base: 1, md: 2 }}>
        <Box p="md" style={{ background: 'var(--mantine-color-gray-0)', borderRadius: 10 }}>
          <Text fw={700} size="sm">What can we do with these machines?</Text>
          <Box component="ul" m={0} mt={6} pl={18} style={{ fontSize: 'var(--mantine-font-size-sm)' }}>
            <li><b>Azure spot machine:</b> “Take under management” adds our tags; after that we start and stop it and keep
              its schedule. Taking it under management deletes nothing.</li>
            <li><b>Azure on-demand machine:</b> we only follow its cost from the bill, once you observe it. We do not start
              or stop it.</li>
            <li><b>AWS machine:</b> it appears in the list after “Refresh AWS data”. To manage it, set up the control
              permission for its AWS account and tag the machine.</li>
          </Box>
        </Box>
        <Box p="md" style={{ background: 'var(--mantine-color-violet-0)', borderRadius: 10 }}>
          <Badge variant="white" color="violet">Suggestion · not available today</Badge>
          <Text size="sm" mt={6}>
            On-demand machines that sit idle at night and at weekends could also be stopped on a schedule. Today we manage
            only spot machines, so this is not something you can turn on yet.
          </Text>
        </Box>
      </SimpleGrid>

      <Modal opened={confirm !== null} onClose={() => !adoptBusy && setConfirm(null)} title={`Take ${confirm?.name ?? ''} under management?`}>
        <Stack gap="sm">
          <Text size="sm">Taking it under management brings this VM under the control plane. What happens:</Text>
          <Text size="sm" component="ul" style={{ margin: 0, paddingLeft: '1.2em' }}>
            <li>The {confirmTag ? <b>{confirmTag}</b> : 'management'} and organization tags are written onto the VM (and its disks/IP).</li>
            <li>The VM becomes <b>schedule-managed</b>: the worker may start/stop it per its schedule and overrides.</li>
            <li>It appears in <b>Machines</b> and leaves this list. Removing the tags releases it again.</li>
          </Text>
          {adoptErr && <Alert color="red" title="Taking it under management failed">{adoptErr}</Alert>}
          <Group justify="flex-end">
            <Button variant="default" onClick={() => setConfirm(null)} disabled={adoptBusy}>Cancel</Button>
            <Button loading={adoptBusy} onClick={() => confirm && adopt(confirm)}>Take under management</Button>
          </Group>
        </Stack>
      </Modal>

      <Modal opened={observeOpen} onClose={() => setObserveOpen(false)} title="Observe a machine" size="lg">
        <TrackNewVm onChanged={loadObserved} />
      </Modal>

      <Modal opened={howTo !== null} onClose={() => setHowTo(null)} title={`How to manage ${howTo?.name ?? ''}`}>
        <Stack gap="xs">
          <Text size="sm">Today this AWS machine is only listed. To manage it from here:</Text>
          <Text size="sm" component="ol" style={{ margin: 0, paddingLeft: '1.2em' }}>
            <li>A workspace admin sets up the <b>control permission</b> for its AWS account ({howTo?.connection.name}) in
              Cloud accounts → Power setup — a separate access, verified on its own.</li>
            <li>The machine gets the <b>ownership tag</b>{howToTag ? <> (<code>{howToTag}</code>)</> : null} shown during that setup, in AWS.</li>
          </Text>
          <Text size="sm" c="dimmed">
            Power controls also need a persistent Spot request, persistent root storage, no local disks and disabled stop
            protection. Its cost appears only in Cost → AWS tagged cost, as part of one tagged total — never per machine.
          </Text>
          {onNavigate ? (
            <Group justify="flex-end">
              <Button variant="default" onClick={() => { setHowTo(null); onNavigate('accounts'); }}>Open Cloud accounts</Button>
            </Group>
          ) : null}
        </Stack>
      </Modal>
    </Stack>
  );
}

function emptyText(report: Read<UnmanagedReportV1>, observed: Read<ObservedVmV1[]>): ReactNode {
  if (report.s === 'ok' && report.d.accounts.some((a) => a.status !== 'ok')) {
    const n = report.d.accounts.filter((a) => a.status !== 'ok').length;
    return <>No VMs listed — but {n} account(s) could not be read (see above), so this is <b>not</b> proof the fleet is empty.</>;
  }
  if (report.s === 'ok' && observed.s === 'ok' && observed.d.length === 0) {
    return 'All accounts read successfully — no unmanaged VMs found, and no VMs are being observed yet.';
  }
  if (report.s === 'ok') return 'All accounts read successfully — no unmanaged VMs found.';
  return 'No machines to list.';
}

/* ── the three figure cards ────────────────────────────────────────────────────────────────────────────────────── */

const Scope = ({ children }: { children: ReactNode }) => <Text size="sm" c="dimmed">{children}</Text>;

function Figure({ label, figure, loading, loadingLabel, children }: {
  label: string; figure: string; loading: boolean; loadingLabel?: string; children: ReactNode;
}) {
  return (
    <Card withBorder>
      <Text size="sm" c="dimmed">{label}</Text>
      {loading ? <Loader size="sm" my={6} aria-label={loadingLabel ?? `Loading ${label.toLowerCase()}`} /> : <Text fz={26} fw={700} lh={1.2}>{figure}</Text>}
      <Stack gap={2} mt={4}>{children}</Stack>
    </Card>
  );
}

const machines = (n: number) => `${n} machine${n === 1 ? '' : 's'}`;

function ObservedFigure({ observed, loading }: { observed: ObservedVmV1[] | null; loading: boolean }) {
  return (
    <Figure label="Only observed" figure={observed ? machines(observed.length) : '—'} loading={loading} loadingLabel="Loading observed VMs">
      <Scope>{observed ? 'set up by you · we read their bill and never touch them' : 'The observed machines could not be read right now'}</Scope>
    </Figure>
  );
}

/**
 * This month's BILLED cost of the observed Azure VMs — the sum of each one's Cost Management total. A total is shown only
 * when every observed VM's bill was read, in one currency: a missing one would make the sum short, and a short sum
 * read as the whole is the defect DOMAIN §3 forbids. Otherwise "—", with how many could not be read.
 */
function BilledFigure({ observed, costs, loading }: { observed: ObservedVmV1[] | null; costs: Record<string, CostRead>; loading: boolean }) {
  const label = 'This month (Azure, billed)';
  if (!observed) return <Figure label={label} figure="—" loading={loading} loadingLabel="Loading this month's billed cost"><Scope>The observed machines could not be read right now</Scope></Figure>;
  if (observed.length === 0) return <Figure label={label} figure="—" loading={false}><Scope>No machine is observed yet · nothing to read from the bill</Scope></Figure>;
  const scopeLine = `billed · the ${machines(observed.length)} observed · VM + disks + public IP, snapshots excluded · ~2 days behind`;
  const unreadYet = observed.filter((o) => !costs[o.id]).length;
  if (unreadYet > 0 && !observed.some((o) => costs[o.id]?.s === 'loading')) {
    return (
      <Figure label={label} figure="—" loading={false}>
        <Scope>{scopeLine}</Scope>
        <Scope>not read yet — Read this month’s bills</Scope>
      </Figure>
    );
  }
  const reads = observed.map((o) => costs[o.id] ?? { s: 'loading' as const });
  const pending = reads.some((r) => r.s === 'loading');
  const known = reads.flatMap((r) => (r.s === 'ok' && r.c.totalMonthToDate !== null ? [r.c] : []));
  const currencies = new Set(known.map((c) => c.currency ?? 'USD'));
  const unread = observed.length - known.length;
  const total = !pending && unread === 0 && currencies.size === 1 ? known.reduce((t, c) => t + (c.totalMonthToDate ?? 0), 0) : null;
  return (
    <Figure label={label} figure={total === null ? '—' : formatMoney(Math.round(total * 100) / 100, [...currencies][0])} loading={pending}>
      <Scope>{scopeLine}</Scope>
      {!pending && total === null ? (
        <Scope>
          {unread > 0
            ? `The bill could not be read for ${unread} of ${observed.length} — no partial total is shown`
            : 'The bills are in different currencies — no single total is shown'}
        </Scope>
      ) : null}
    </Figure>
  );
}

function AwsFigure({ load }: { load: AwsMachinesLoad }) {
  const label = 'Cost not visible';
  if (load.state === 'off') return <Figure label={label} figure="—" loading={false}><Scope>AWS machines are counted after “Refresh AWS data”</Scope></Figure>;
  if (load.state === 'error') return <Figure label={label} figure="—" loading={false}><Scope>The AWS accounts could not be read</Scope></Figure>;
  if (load.state === 'loading' || load.reads.some((r) => r.state === 'loading')) return <Figure label={label} figure="—" loading><Scope>Reading AWS…</Scope></Figure>;
  const n = load.reads.reduce((t, r) => t + (r.state === 'ok' ? r.data.resources.length : 0), 0);
  const failed = load.reads.filter((r) => r.state === 'error').length;
  return (
    <Figure label={label} figure={`${n} AWS machine${n === 1 ? '' : 's'}`} loading={false}>
      <Scope>no per-machine cost: AWS reports only usage that carries our tag, as one total (Cost → AWS tagged cost)</Scope>
      {failed > 0 ? <Scope>{failed} AWS account{failed === 1 ? '' : 's'} could not be read — the count may be short</Scope> : null}
    </Figure>
  );
}

/* ── banners ───────────────────────────────────────────────────────────────────────────────────────────────────── */

function AccountBanners({ report, onNavigate }: { report: UnmanagedReportV1; onNavigate?: (view: string) => void }) {
  return (
    <>
      {report.accounts.filter((a) => a.status !== 'ok').map((a) => {
        const s = ACCOUNT_STATUS[a.status] ?? ACCOUNT_STATUS.unavailable;
        return (
          // No hue-colored `title` prop: small orange/yellow text cannot reach AA (accepted palette
          // tradeoff) — the headline is default-ink text + an AA-safe StatusBadge carries the color.
          <Alert key={a.accountId} color={s.color} variant="light">
            <Group gap="xs" mb={4}>
              <StatusBadge color={s.color}>{s.label}</StatusBadge>
              <Text size="sm" fw={700}>{a.name} — its VMs are NOT listed below</Text>
            </Group>
            <Text size="sm">
              {a.reason ?? 'This account could not be read.'}{' '}
              {onNavigate ? (
                // dark ink + always-underline: the tinted alert background drops the default anchor hue
                // below AA — affordance comes from the underline, contrast from the ink (§4.5).
                <Anchor component="button" type="button" size="sm" c="dark.9" underline="always" onClick={() => onNavigate('accounts')}>
                  Fix it in Cloud accounts → Verify
                </Anchor>
              ) : 'Fix it in Cloud accounts → Verify.'}
            </Text>
          </Alert>
        );
      })}
    </>
  );
}

function AwsBanners({ load }: { load: AwsMachinesLoad }) {
  if (load.state === 'error') return <Alert color="red" title="Couldn’t read the AWS accounts">{load.message}</Alert>;
  if (load.state !== 'ok') return null;
  if (load.reads.length === 0) return <Text size="sm" c="dimmed">No connected AWS accounts — nothing to list from AWS.</Text>;
  return (
    <>
      {load.reads.map((r) => (r.state === 'error' ? (
        <Alert key={r.connection.id} color="red" variant="light" title={`${r.connection.name}: AWS machines not listed`}>{r.message}</Alert>
      ) : r.state === 'ok' && !r.data.complete ? (
        <Alert key={r.connection.id} color="gray" variant="light" title={`${r.connection.name}: partly read`}>
          Some regions could not be read, so this account’s list may be short.
        </Alert>
      ) : null))}
    </>
  );
}

/* ── the machines table ────────────────────────────────────────────────────────────────────────────────────────── */

const powerLabel = (s: string) => (s && s.toLowerCase() !== 'unknown' ? s.charAt(0).toUpperCase() + s.slice(1) : 'Power state unknown');
const priorityLabel = (r: AzureRow) => (r.vm ? (r.vm.isSpot ? 'Spot' : 'On-demand')
  : r.obs?.priorityAsSeen === 'spot' ? 'Spot' : r.obs?.priorityAsSeen === 'on-demand' ? 'On-demand' : 'Priority unknown');

function RowsTable({ rows, loading, emptyText, isAdmin, accountName, costs, onAdopt, onRelease, onReadBill, onHowTo }: {
  rows: Row[];
  loading: boolean;
  emptyText: ReactNode;
  isAdmin: boolean;
  accountName: (id: string) => string;
  costs: Record<string, CostRead>;
  onAdopt: (vm: UnmanagedVmWithAccountV1) => void;
  onRelease: (o: ObservedVmV1) => void;
  onReadBill: (o: ObservedVmV1) => void;
  onHowTo: (r: AwsRow) => void;
}) {
  if (loading && rows.length === 0) return <Group justify="center" p="xl"><Loader aria-label="Loading existing VMs" /></Group>;
  if (rows.length === 0) return <Text c="dimmed" ta="center" p="xl">{emptyText}</Text>;
  return (
    // Focusable so a keyboard user can scroll it even when no row offers a focusable control (a read-only role's rows
    // carry text and disabled buttons only — axe scrollable-region-focusable, §4.5).
    <Table.ScrollContainer minWidth={640} type="native" tabIndex={0} role="region" aria-label="Existing machines, horizontally scrollable">
      <Table verticalSpacing="sm">
        <Table.Thead><Table.Tr>
          <Table.Th>Machine</Table.Th><Table.Th>Cloud</Table.Th><Table.Th>State</Table.Th><Table.Th>This month</Table.Th>
          <Table.Th><VisuallyHidden>Action</VisuallyHidden></Table.Th>
        </Table.Tr></Table.Thead>
        <Table.Tbody>
          {rows.map((r) => (r.cloud === 'aws'
            ? <AwsTableRow key={r.key} row={r} onHowTo={onHowTo} />
            : <AzureTableRow key={r.key} row={r} isAdmin={isAdmin} accountName={accountName} cost={r.obs ? costs[r.obs.id] : undefined} onAdopt={onAdopt} onRelease={onRelease} onReadBill={onReadBill} />))}
        </Table.Tbody>
      </Table>
    </Table.ScrollContainer>
  );
}

const Sub = ({ children }: { children: ReactNode }) => <Text size="xs" c="dimmed">{children}</Text>;

function AzureTableRow({ row, isAdmin, accountName, cost, onAdopt, onRelease, onReadBill }: {
  row: AzureRow;
  isAdmin: boolean;
  accountName: (id: string) => string;
  cost: CostRead | undefined;
  onAdopt: (vm: UnmanagedVmWithAccountV1) => void;
  onRelease: (o: ObservedVmV1) => void;
  onReadBill: (o: ObservedVmV1) => void;
}) {
  const { vm, obs } = row;
  const spot = isSpot(row);
  const accountId = vm?.accountId ?? obs?.accountId ?? '';
  const state = obs ? OBSERVED_STATE[obs.state] ?? { color: 'gray', label: obs.state } : null;
  return (
    <Table.Tr>
      <Table.Td>
        <Text size="sm" fw={700}>{row.name}</Text>
        <Group gap={6} wrap="wrap">
          <Sub>{vm?.size ?? obs?.size}{vm ? ` · ${vm.resourceGroup}` : ''}</Sub>
          {/* violet/blue (AA-comfortable light-text overrides) — teal-light is 4.56:1 and axe's rendered measurement
              flags it (the SaasBoxes precedent). */}
          <StatusBadge color={spot ? 'violet' : 'blue'}>{priorityLabel(row)}</StatusBadge>
        </Group>
      </Table.Td>
      <Table.Td>
        <StatusBadge color="blue">Azure</StatusBadge>
        <Sub>{vm?.region ?? obs?.region}</Sub>
        <Sub>{accountName(accountId)}</Sub>
      </Table.Td>
      <Table.Td>
        {vm ? <Text size="sm">{powerLabel(vm.powerState)}</Text> : null}
        {state ? <StatusBadge color={state.color}>{state.label}</StatusBadge> : null}
      </Table.Td>
      <Table.Td style={{ whiteSpace: 'nowrap' }}><MonthCell obs={obs} cost={cost} name={row.name} onReadBill={onReadBill} /></Table.Td>
      <Table.Td>
        <Group gap={6} wrap="nowrap" align="flex-start">
          {spot ? (
            isAdmin ? (
              <Button
                size="compact-sm"
                disabled={!vm}
                title={vm ? undefined : 'Run “Discover machines” first: this machine is not in the latest discovery report'}
                onClick={() => vm && onAdopt(vm)}
                aria-label={`Take ${row.name} under management`}
              >
                Take under management
              </Button>
            ) : (
              <Text size="xs" c="dimmed">needs org-admin</Text>
            )
          ) : (
            <Stack gap={2}>
              <Button
                size="compact-sm" variant="default" disabled
                title={`${ONLY_SPOT} — an on-demand VM cannot be adopted`}
                aria-label={`Observe only: ${row.name}`}
              >
                Observe only
              </Button>
              <Sub>{ONLY_SPOT.toLowerCase()}</Sub>
            </Stack>
          )}
          {obs && isAdmin && obs.state !== 'released' ? (
            <Button size="compact-sm" variant="subtle" color="red" onClick={() => onRelease(obs)} aria-label={`Stop observing ${row.name}`}>×</Button>
          ) : null}
        </Group>
      </Table.Td>
    </Table.Tr>
  );
}

/** "This month" of an existing VM: its BILLED Cost Management total only — never an estimate, "—" when not readable. */
function MonthCell({ obs, cost, name, onReadBill }: { obs: ObservedVmV1 | undefined; cost: CostRead | undefined; name: string; onReadBill: (o: ObservedVmV1) => void }) {
  if (!obs) return <><Text size="sm" fw={700}>—</Text><Sub>not observed · no bill read</Sub></>;
  if (obs.state === 'released') return <><Text size="sm" fw={700}>—</Text><Sub>no longer observed</Sub></>;
  if (!cost) {
    return (
      <>
        <Text size="sm" fw={700}>—</Text>
        <Button size="compact-xs" variant="subtle" px={0} onClick={() => onReadBill(obs)} aria-label={`Read the bill of ${name}`}>Read bill</Button>
      </>
    );
  }
  if (cost.s === 'loading') return <Loader size="xs" aria-label="Loading cost" />;
  if (cost.s === 'error') return <><Text size="sm" fw={700}>—</Text><Sub>the bill could not be read</Sub></>;
  if (cost.c.totalMonthToDate === null) {
    return <><Text size="sm" fw={700} title={cost.c.disclosure}>—</Text><Sub>bill unavailable</Sub></>;
  }
  return (
    <>
      <Text size="sm" fw={700}>{formatMoney(cost.c.totalMonthToDate, cost.c.currency ?? 'USD')}</Text>
      <Sub>billed · VM + disks + IP</Sub>
    </>
  );
}

function AwsTableRow({ row, onHowTo }: { row: AwsRow; onHowTo: (r: AwsRow) => void }) {
  return (
    <Table.Tr>
      <Table.Td>
        <Text size="sm" fw={700}>{row.name}</Text>
        <Group gap={6}><StatusBadge color={row.resource.spot ? 'violet' : 'blue'}>{row.resource.spot ? 'Spot' : 'On-demand'}</StatusBadge></Group>
      </Table.Td>
      <Table.Td>
        <StatusBadge color="orange">AWS</StatusBadge>
        <Sub>{row.resource.location}</Sub>
        <Sub>{row.connection.name}</Sub>
      </Table.Td>
      <Table.Td><Text size="sm">{powerLabel(row.resource.state)}</Text></Table.Td>
      <Table.Td style={{ whiteSpace: 'nowrap' }}><Text size="sm" fw={700}>—</Text><Sub>no per-machine cost · AWS reports tagged usage as one total</Sub></Table.Td>
      <Table.Td>
        <Button size="compact-sm" variant="default" onClick={() => onHowTo(row)} aria-label={`How to manage ${row.name}?`}>How to manage?</Button>
      </Table.Td>
    </Table.Tr>
  );
}

/** The owner-picked cross-slice summary: one line ties the fleet together (managed · unmanaged · observed). */
function SummaryStrip({ managed, unmanaged, observed, onNavigate }: {
  managed: number | null; unmanaged: number; observed: number | null; onNavigate?: (view: string) => void;
}) {
  const n = (v: number | null) => (v === null ? '—' : String(v));
  // The owner-approved "X total": honest only when every component is readable — any unknown makes the total unknown.
  const total = managed === null || observed === null ? null : managed + unmanaged + observed;
  return (
    <Group gap="xs" wrap="wrap">
      <Text size="sm">Fleet across your connected accounts: <b>{n(total)} total</b> —</Text>
      <Text size="sm">
        <b>{n(managed)}</b> managed — {onNavigate ? (
          <Anchor component="button" type="button" size="sm" fw={600} onClick={() => onNavigate('boxes')}>Machines</Anchor>
        ) : <Text span size="sm" fw={600}>Machines</Text>}
      </Text>
      <Text size="sm" c="dimmed">·</Text>
      <Text size="sm"><b>{unmanaged}</b> not managed (below)</Text>
      <Text size="sm" c="dimmed">·</Text>
      <Text size="sm"><b>{n(observed)}</b> observed for cost (below)</Text>
    </Group>
  );
}
