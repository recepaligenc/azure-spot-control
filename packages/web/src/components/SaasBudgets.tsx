import { useEffect, useState } from 'react';
import { Alert, Badge, Box, Button, Card, Group, Loader, Modal, NumberInput, SegmentedControl, Stack, Table, Text, TextInput } from '@mantine/core';
import { StatusBadge } from './StatusBadge';
import { api, type MtBudgetRow, type MtOrgBudget } from '../api';
import type { ScopedBudget } from '@idlezero/contracts';
import type { SaasRole } from './SaasSidebar';
import { formatMoney } from '../lib/money';
import { debugLog } from '../lib/debug';

/**
 * Distinguish "near the threshold" from "over budget" (codex) — and convey it as TEXT, not colour alone (§4.5).
 * COST GATE: a confident over/under verdict shows ONLY when the row is comparable (authoritative billed actuals,
 * same currency). An estimate undercount, a cross-currency spend, or an unbudgeted row gets NO false verdict.
 */
function budgetStatus(r: MtBudgetRow): { pct: number | null; color: string; label: string } {
  // currencyMismatch is the HIGHEST-priority disclosure: some spend is in another currency excluded from the sum, so
  // the shown amount understates spend — never let it read as a clean verdict OR as "no budget set" (cost gate).
  if (r.currencyMismatch) return { pct: null, color: 'gray', label: 'cross-currency — no verdict' };
  if (r.unbudgeted || r.budgetUsd <= 0) return { pct: null, color: 'gray', label: 'no budget set' };
  if (r.comparable === false) return { pct: null, color: 'gray', label: 'estimate — no verdict' };
  const pct = Math.round((r.spentUsd / r.budgetUsd) * 100);
  if (pct >= 100) return { pct, color: 'red', label: 'Over budget' };
  if (r.thresholdPct > 0 && pct >= r.thresholdPct) return { pct, color: 'orange', label: 'At threshold' };
  return { pct, color: 'gray', label: 'OK' };
}

/**
 * Budgets — the Cost section's Budgets tab, laid out as the approved Mock 2 frame (UI redesign wave 5). The
 * organisation-wide budget (`GET /mt/budget`) comes first, then the project and unallocated rows (`GET /mt/budgets`), then
 * every saved tag budget, on every tag key (`GET /mt/budget/tags`), as "tag <key>=<value>" rows.
 * Every spend says its basis (billed, or an estimate that leaves network out). What is not built — alerts outside the
 * app, stepped thresholds — is named as new and not available, never offered as a control.
 *
 * The two "+ budget" buttons set the org-wide budget (`PUT /mt/budget`) and a project or tag budget
 * (`POST /mt/budget/projects`, `POST /mt/budget/tag`). The routes allow org-admin and finops only, so only those roles
 * see the buttons; the server re-checks the role on every write.
 */
type L = { s: 'loading' } | { s: 'error'; m: string } | { s: 'ok'; rows: MtBudgetRow[] };
type O = { s: 'loading' } | { s: 'error'; m: string } | { s: 'ok'; b: MtOrgBudget };
type T = { s: 'loading' } | { s: 'error'; m: string } | { s: 'ok'; rows: MtBudgetRow[] };

/** A tag budget as a table row: the same columns, basis line and verdict rules as the project rows. */
const tagRows = (budgets: ScopedBudget[]): MtBudgetRow[] => budgets.map((b) => ({
  scope: `tag ${b.tagKey}=${b.label}`, budgetUsd: b.target, spentUsd: b.spent, thresholdPct: b.thresholdPct ?? 0, currency: b.currency,
  spentBasis: b.spentBasis, comparable: b.comparable, currencyMismatch: b.currencyMismatch, unbudgeted: b.target <= 0,
}));
type Dialog = null | 'org' | 'scoped';

const BUDGET_WRITERS: SaasRole[] = ['admin', 'finops'];
const failure = (e: unknown, fallback: string) => (e instanceof Error ? e.message : fallback);

export function SaasBudgets({ role }: { role: SaasRole }) {
  const [l, setL] = useState<L>({ s: 'loading' });
  const [org, setOrg] = useState<O>({ s: 'loading' });
  const [tags, setTags] = useState<T>({ s: 'loading' });
  const [dialog, setDialog] = useState<Dialog>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const canEdit = BUDGET_WRITERS.includes(role);

  const load = () => {
    debugLog('cost.budgets.read.start');
    Promise.resolve().then(() => api.mt.budgets()).then(
      (rows) => { debugLog('cost.budgets.read.end', { outcome: 'ok', count: rows.length }); setL({ s: 'ok', rows }); },
      (e: unknown) => { debugLog('cost.budgets.read.end', { outcome: 'error' }); setL({ s: 'error', m: failure(e, 'failed to load') }); },
    );
    debugLog('cost.org-budget.read.start');
    Promise.resolve().then(() => api.mt.budget()).then(
      (b) => { debugLog('cost.org-budget.read.end', { outcome: 'ok', set: b.target > 0 }); setOrg({ s: 'ok', b }); },
      (e: unknown) => { debugLog('cost.org-budget.read.end', { outcome: 'error' }); setOrg({ s: 'error', m: failure(e, 'failed to load') }); },
    );
    debugLog('cost.tag-budgets.read.start');
    Promise.resolve().then(() => api.mt.budget.tags()).then(
      (d) => { debugLog('cost.tag-budgets.read.end', { outcome: 'ok', count: d.length }); setTags({ s: 'ok', rows: tagRows(d) }); },
      (e: unknown) => { debugLog('cost.tag-budgets.read.end', { outcome: 'error' }); setTags({ s: 'error', m: failure(e, 'failed to load') }); },
    );
  };
  useEffect(load, []);

  const open = (d: Exclude<Dialog, null>) => {
    debugLog('cost.budgets.add.click', { kind: d });
    setSaved(null);
    setDialog(d);
  };
  const done = (message: string) => {
    setDialog(null);
    setSaved(message);
    load();
  };

  if (l.s === 'loading') return <Group justify="center" p="xl"><Loader aria-label="Loading budgets" /></Group>;
  if (l.s === 'error') return <Alert color="red" title="Couldn’t load budgets">{l.m}</Alert>;
  const orgRow = org.s === 'ok' && org.b.target > 0 ? org.b : null;
  const rows = [...l.rows, ...(tags.s === 'ok' ? tags.rows : [])];
  return (
    <Card withBorder>
      <Group gap="xs" mb="sm" wrap="wrap">
        <Text component="h2" fw={700} fz="md" mt={0} mb={0}>Budgets</Text>
        <Box style={{ flex: 1 }} />
        {canEdit ? (
          <>
            <Button size="xs" variant="default" onClick={() => open('org')}>+ Organisation budget</Button>
            <Button size="xs" variant="default" onClick={() => open('scoped')}>+ Project / tag budget</Button>
          </>
        ) : null}
      </Group>
      {saved ? <Alert color="green" mb="sm" withCloseButton closeButtonLabel="Dismiss this message" onClose={() => setSaved(null)}>{saved}</Alert> : null}
      {org.s === 'error' ? <Alert color="red" mb="sm" title="Couldn’t load the organisation budget">{org.m}</Alert> : null}
      {tags.s === 'error' ? <Alert color="red" mb="sm" title="Couldn’t load the tag budgets">{tags.m}</Alert> : null}
      {rows.length === 0 && !orgRow ? <Text c="dimmed" ta="center" p="xl">No budgets set.</Text> : (
        // A read-only table: the scroll region itself is focusable so a keyboard user can scroll it (axe
        // scrollable-region-focusable, §4.5), as the monthly history table does.
        <Table.ScrollContainer minWidth={560} type="native" tabIndex={0} role="region" aria-label="Budgets, horizontally scrollable">
          <Table>
            <Table.Thead><Table.Tr><Table.Th>Scope</Table.Th><Table.Th>Budget</Table.Th><Table.Th>Spent (this month)</Table.Th><Table.Th>Alert threshold</Table.Th><Table.Th>Status</Table.Th></Table.Tr></Table.Thead>
            <Table.Tbody>
              {orgRow ? <OrgRow b={orgRow} /> : null}
              {rows.map((r, i) => {
                const s = budgetStatus(r);
                return (
                  <Table.Tr key={`${r.scope}-${r.currency}-${i}`}>
                    <Table.Td>{r.scope}</Table.Td>
                    <Table.Td>{r.budgetUsd > 0 ? formatMoney(r.budgetUsd, r.currency) : <Text c="dimmed" span>—</Text>}</Table.Td>
                    <Table.Td>
                      {r.currencyMismatch && r.spentUsd === 0 ? <Text c="dimmed" span>— (other currency)</Text> : formatMoney(r.spentUsd, r.currency)}
                      {/* The spend's basis, so an estimate never reads as the bill (DOMAIN §3). Absent basis = not stated. */}
                      {r.spentBasis ? <Text size="xs" c="dimmed">{r.spentBasis === 'billed' ? 'billed' : 'estimate · network excluded'}</Text> : null}
                    </Table.Td>
                    <Table.Td>{r.thresholdPct > 0 ? `${r.thresholdPct}%` : '—'}</Table.Td>
                    <Table.Td><StatusBadge color={s.color}>{s.pct === null ? s.label : `${s.pct}% · ${s.label}`}</StatusBadge></Table.Td>
                  </Table.Tr>
                );
              })}
            </Table.Tbody>
          </Table>
        </Table.ScrollContainer>
      )}
      <Text size="sm" c="dimmed" mt="sm">
        Budget alerts appear in this app only. Email, Slack and Teams alerts: <NewBadge /> not available yet. One alert
        threshold per budget; stepped thresholds: <NewBadge /> not available yet.
      </Text>
      {dialog === 'org' ? (
        <OrgBudgetDialog current={org.s === 'ok' ? org.b : null} onClose={() => setDialog(null)} onSaved={done} />
      ) : null}
      {dialog === 'scoped' ? <ScopedBudgetDialog onClose={() => setDialog(null)} onSaved={done} /> : null}
    </Card>
  );
}

/** The organisation-wide row. Its spend may be in another currency than the budget: then it is shown in its own. */
function OrgRow({ b }: { b: MtOrgBudget }) {
  const s = budgetStatus({
    scope: 'Whole organisation', budgetUsd: b.target, spentUsd: b.spent, thresholdPct: b.thresholdPct, currency: b.currency,
    spentBasis: b.spentBasis, comparable: b.comparable, currencyMismatch: b.currencyMismatch,
  });
  return (
    <Table.Tr>
      <Table.Td>Whole organisation</Table.Td>
      <Table.Td>{formatMoney(b.target, b.currency)}</Table.Td>
      <Table.Td>
        {formatMoney(b.spent, b.spentCurrency)}
        <Text size="xs" c="dimmed">{b.spentBasis === 'billed' ? 'billed' : 'estimate · network excluded'}</Text>
      </Table.Td>
      <Table.Td>{b.thresholdPct}%</Table.Td>
      <Table.Td><StatusBadge color={s.color}>{s.pct === null ? s.label : `${s.pct}% · ${s.label}`}</StatusBadge></Table.Td>
    </Table.Tr>
  );
}

const amountOk = (v: number | string) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1_000_000;
const thresholdOk = (v: number | string) => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 100;

/** Set (or change) the organisation-wide monthly budget — `PUT /mt/budget`. */
function OrgBudgetDialog({ current, onClose, onSaved }: { current: MtOrgBudget | null; onClose: () => void; onSaved: (m: string) => void }) {
  const currency = current?.currency ?? 'USD';
  const [target, setTarget] = useState<number | string>(current && current.target > 0 ? current.target : '');
  const [threshold, setThreshold] = useState<number | string>(current?.thresholdPct ?? 80);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const valid = amountOk(target) && thresholdOk(threshold);
  const save = () => {
    if (!valid) return;
    debugLog('cost.budgets.org.save.click');
    setBusy(true);
    setErr(null);
    api.mt.budget.setOrg({ target: target as number, thresholdPct: threshold as number }).then(
      (b) => { debugLog('cost.budgets.org.save.end', { outcome: 'ok' }); setBusy(false); onSaved(`Organisation budget set: ${formatMoney(b.target, b.currency)} a month, alert at ${b.thresholdPct}%.`); },
      (e: unknown) => { debugLog('cost.budgets.org.save.end', { outcome: 'error' }); setBusy(false); setErr(failure(e, 'could not save the budget')); },
    );
  };
  return (
    <Modal opened onClose={onClose} title="Organisation budget">
      <Stack gap="sm">
        <Text size="sm" c="dimmed">One monthly budget for every machine we manage. The Overview’s Budget card compares this month’s spend with it.</Text>
        <NumberInput label={`Monthly budget (${currency})`} min={0} max={1_000_000} decimalScale={2} value={target} onChange={setTarget}
          error={target !== '' && !amountOk(target) ? 'A number from 0 to 1,000,000' : null} />
        <NumberInput label="Alert threshold (%)" min={1} max={100} allowDecimal={false} value={threshold} onChange={setThreshold}
          error={!thresholdOk(threshold) ? 'A whole number from 1 to 100' : null} />
        {err ? <Alert color="red" title="Couldn’t save the budget">{err}</Alert> : null}
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>Cancel</Button>
          <Button onClick={save} loading={busy} disabled={!valid}>Save budget</Button>
        </Group>
      </Stack>
    </Modal>
  );
}

/** Set a project budget (`POST /mt/budget/projects`) or a budget on any tag (`POST /mt/budget/tag`). */
function ScopedBudgetDialog({ onClose, onSaved }: { onClose: () => void; onSaved: (m: string) => void }) {
  const [kind, setKind] = useState<'project' | 'tag'>('project');
  const [project, setProject] = useState('');
  const [tagKey, setTagKey] = useState('');
  const [tagValue, setTagValue] = useState('');
  const [target, setTarget] = useState<number | string>('');
  const [threshold, setThreshold] = useState<number | string>(80);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const named = kind === 'project' ? project.trim() !== '' : tagKey.trim() !== '' && tagValue.trim() !== '';
  const valid = named && amountOk(target) && thresholdOk(threshold);
  const save = () => {
    if (!valid) return;
    debugLog('cost.budgets.scoped.save.click', { kind });
    setBusy(true);
    setErr(null);
    const amount = target as number;
    const thresholdPct = threshold as number;
    const call = kind === 'project'
      ? api.mt.budget.setProject({ project: project.trim(), target: amount, thresholdPct })
      : api.mt.budget.setTag({ tagKey: tagKey.trim(), tagValue: tagValue.trim(), target: amount, thresholdPct });
    call.then(
      (b) => {
        debugLog('cost.budgets.scoped.save.end', { kind, outcome: 'ok' });
        setBusy(false);
        onSaved(kind === 'project'
          ? `Budget set for project ${b.label}: ${formatMoney(b.target, b.currency)} a month.`
          : `Budget set for tag ${tagKey.trim()}=${b.label}: ${formatMoney(b.target, b.currency)} a month.`);
      },
      (e: unknown) => { debugLog('cost.budgets.scoped.save.end', { kind, outcome: 'error' }); setBusy(false); setErr(failure(e, 'could not save the budget')); },
    );
  };
  return (
    <Modal opened onClose={onClose} title="Project or tag budget">
      <Stack gap="sm">
        <SegmentedControl
          value={kind}
          onChange={(v) => setKind(v === 'tag' ? 'tag' : 'project')}
          data={[{ value: 'project', label: 'Project' }, { value: 'tag', label: 'Tag' }]}
          aria-label="Budget by"
        />
        {kind === 'project'
          ? <TextInput label="Project" value={project} onChange={(e) => setProject(e.currentTarget.value)} />
          : (
            <Group grow>
              <TextInput label="Tag name" value={tagKey} onChange={(e) => setTagKey(e.currentTarget.value)} />
              <TextInput label="Tag value" value={tagValue} onChange={(e) => setTagValue(e.currentTarget.value)} />
            </Group>
          )}
        <NumberInput label="Monthly budget" description="In the currency of your cost data" min={0} max={1_000_000} decimalScale={2} value={target} onChange={setTarget}
          error={target !== '' && !amountOk(target) ? 'A number from 0 to 1,000,000' : null} />
        <NumberInput label="Alert threshold (%)" min={1} max={100} allowDecimal={false} value={threshold} onChange={setThreshold}
          error={!thresholdOk(threshold) ? 'A whole number from 1 to 100' : null} />
        <Text size="xs" c="dimmed">Spend per project or tag is an estimate (compute + disk + IP, network excluded), so these budgets give no over/under verdict.</Text>
        {err ? <Alert color="red" title="Couldn’t save the budget">{err}</Alert> : null}
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>Cancel</Button>
          <Button onClick={save} loading={busy} disabled={!valid}>Save budget</Button>
        </Group>
      </Stack>
    </Modal>
  );
}

/** The mock's "New" mark: a capability that is designed but not built. */
const NewBadge = () => <Badge component="span" size="sm" variant="light" color="violet">New</Badge>;
