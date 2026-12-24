import { useCallback, useEffect, useState } from 'react';
import { Alert, Card, Group, Loader, Select, Stack, Switch, Table, Text, Tooltip } from '@mantine/core';
import { capabilityFreshness } from '../lib/capabilityFreshness';
import { StatusBadge } from './StatusBadge';
import { api, type MtAccount, type MtPermissionRow, type CapabilityStatusV1, type CapabilityGrantState, type ToggleableCapabilityKey } from '../api';
import { evidenceTime } from '../lib/evidence-time';

/** grantState → a badge colour + short label (design/CAPABILITY-MANAGEMENT-DESIGN.md §4). Honest: `declared` is
 *  rendered DISTINCTLY from a live-proven `granted` (never conflated). */
const GRANT: Record<CapabilityGrantState, { c: string; t: string }> = {
  granted: { c: 'green', t: 'granted' },
  declared: { c: 'gray', t: 'declared — not live-verified' },
  partial: { c: 'orange', t: 'partial' },
  denied: { c: 'red', t: 'denied' },
  missing: { c: 'orange', t: 'not granted' },
  unknown: { c: 'yellow', t: 'unknown — re-verify' },
  // GENERIC on purpose: `not-applicable` has two causes — an install-time capability, and run-command on an
  // express connection — and the row's own `reason` says which. The old label asserted the first for both.
  'not-applicable': { c: 'gray', t: 'n/a' },
};

/** Per-account capability management: the real grantState + the org-admin intent toggle. `effective = intent ∧ grant`
 *  is re-enforced server-side (UI is not authorization). A disabled/ungranted capability shows WHY, never a dead row. */
function useEvidenceClock() {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const refresh = () => setNow(Date.now());
    const timer = window.setInterval(refresh, 60_000);
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => { window.clearInterval(timer); window.removeEventListener('focus', refresh); document.removeEventListener('visibilitychange', refresh); };
  }, []);
  return now;
}

function CapabilitiesCard({ accountId }: { accountId: string }) {
  const now = useEvidenceClock();
  const [rows, setRows] = useState<CapabilityStatusV1[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    setRows(null); setErr(null);
    api.mt.capabilities(accountId).then(
      (r) => { if (alive) setRows(r); },
      (e: unknown) => { if (alive) setErr(e instanceof Error ? e.message : 'failed to load capabilities'); },
    );
    return () => { alive = false; };
  }, [accountId]);
  const toggle = useCallback((key: ToggleableCapabilityKey, intent: boolean) => {
    setBusy(key);
    api.mt.setCapabilityIntent(accountId, key, intent).then(
      (r) => setRows(r),
      (e: unknown) => setErr(e instanceof Error ? e.message : 'failed to update'),
    ).finally(() => setBusy(null));
  }, [accountId]);

  if (err) return <Alert color="red" title="Couldn’t load capabilities">{err}</Alert>;
  if (!rows) return <Group justify="center" p="md"><Loader aria-label="Loading capabilities" /></Group>;
  return (
    <Card withBorder p={0}>
      <Table aria-label="Account capabilities">
        <Table.Thead>
          <Table.Tr>
            <Table.Th>Capability</Table.Th>
            <Table.Th>Required role</Table.Th>
            <Table.Th>Detected</Table.Th>
            <Table.Th>Enabled</Table.Th>
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {rows.map((r) => (
            <Table.Tr key={r.key} style={{ opacity: r.effective || r.grantState === 'not-applicable' ? 1 : 0.72 }}>
              <Table.Td>
                <Text size="sm" fw={600}>{r.title}</Text>
                {r.reason ? <Text size="xs" c="dimmed">{r.reason}</Text> : null}
                {/* Locked-feature guidance (design Fig. 4): a not-effective capability that needs a GRANT (not just an
                    admin toggle) tells the operator exactly what to do — grant the role, then re-verify in Manage. */}
                {!r.effective && r.intent && (r.grantState === 'missing' || r.grantState === 'partial' || r.grantState === 'denied') ? (
                  <Text size="xs" c="dimmed">
                    {r.missing.includes('scopeRg') ? 'Set the resource group in Cloud accounts → Manage. ' : ''}
                    {r.missing.filter((m) => m !== 'scopeRg').length > 0 || !r.missing.includes('scopeRg')
                      ? <>If needed, grant <b>{r.missing.filter((m) => m !== 'scopeRg').join(' + ') || r.requiredRole}</b> in Azure</> : null}
                    , then re-verify the account under <b>Cloud accounts → Manage → Verify access</b>.
                  </Text>
                ) : null}
              </Table.Td>
              <Table.Td><Text size="xs" c="dimmed">{r.requiredRole ?? '—'}</Text></Table.Td>
              <Table.Td>
                {(() => {
                  const expired = r.verification?.expiresAt != null && Date.parse(r.verification.expiresAt) < now;
                  const verified = r.verification?.complete === true && !expired;
                  const badge = r.grantState === 'granted' && !verified ? { c: 'gray', t: expired ? 'verification expired' : 'unverified — attemptable' } : GRANT[r.grantState];
                  return <StatusBadge color={badge.c}>{badge.t}</StatusBadge>;
                })()}
                {/* The badge has no TENSE — two accounts both read "granted" while one was proven minutes ago and
                    the other a week ago. The age is what an operator needs, and a stale ✓ must never render as a
                    fresh one (repo rule). `qualifiesBadge` marks the cases where the badge beside it may NOT be
                    read as a live fact, so they are visually distinct rather than a footnote. */}
                {(() => {
                  const basis = r.verification?.complete ? 'verified' : r.verification?.evidence.length ? 'partial'
                    : r.verification?.basis === 'declaration' ? 'declaration' : 'legacy';
                  const maxAge = r.verification?.expiresAt && r.lastSuccessAt
                    ? Math.max(0, Date.parse(r.verification.expiresAt) - Date.parse(r.lastSuccessAt)) : undefined;
                  const f = capabilityFreshness(r.lastSuccessAt, r.probeHealth, now, maxAge, basis);
                  return (
                    <Text size="xs" c={f.qualifiesBadge ? 'orange.7' : 'dimmed'} mt={2}>
                      {f.text}
                    </Text>
                  );
                })()}
                {r.verification ? <Text size="xs" c="dimmed">
                  Actions recorded: {r.verification.verifiedActions.length}/{r.verification.requiredActions.length}
                  {r.verification.scope ? ` · ${r.verification.scope}` : ' · scope unknown'}
                  {r.verification.evidence.length ? ` · ${[...new Set(r.verification.evidence.map((p) => p.source))].join(', ')}` : ''}
                </Text> : null}
              </Table.Td>
              <Table.Td>
                {r.toggleable ? (
                  <Switch
                    checked={r.intent}
                    onChange={(e) => toggle(r.key as ToggleableCapabilityKey, e.currentTarget.checked)}
                    disabled={busy === r.key}
                    aria-label={`Enable ${r.title}`}
                    size="sm"
                  />
                ) : (
                  <Tooltip label={r.key === 'observe' ? 'Always on — nothing renders without it' : 'Install-time only'}>
                    <Text size="xs" c="dimmed">{r.key === 'observe' ? 'always on' : 'n/a'}</Text>
                  </Tooltip>
                )}
              </Table.Td>
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
    </Card>
  );
}

/**
 * Permissions — the vendor's least-privilege REQUIREMENTS (Azure), for the customer's security reviewer: the roles
 * we REQUEST (scoped to the managed RG) + what we deliberately do NOT (never your data / never IAM). A live
 * "is this role actually assigned?" check needs Azure RBAC introspection — a disclosed follow-up; we never
 * fabricate a granted/denied verdict (DOMAIN honesty). Read-only; admin/auditor.
 */
type L = { s: 'loading' } | { s: 'error'; m: string } | { s: 'ok'; rows: MtPermissionRow[] };
// Truth-model (PERMISSIONS-AT-CONNECT §2): each status says exactly what the CONNECT flow does — the old
// blanket "we request this" over-claimed (only VM Contributor was requested; Monitoring Reader had no feature).
const S: Record<MtPermissionRow['status'], { c: string; t: string }> = {
  required: { c: 'blue', t: 'requested at connect' },
  // blue (AA-proven family, same as 'required') — teal-light failed axe color-contrast (harness 2026-07-04);
  // the label text carries the required-vs-default-on distinction.
  'optional-default-on': { c: 'blue', t: 'default-on at connect (loud opt-out)' },
  'optional-contextual': { c: 'blue', t: 'offered when the feature is used' },
  covered: { c: 'gray', t: 'covered by a requested role' },
  // D6R: `future` retired — Monitoring Reader is requested AHEAD of its feature, disclosed honestly.
  'requested-ahead': { c: 'blue', t: 'requested ahead — upcoming feature' },
  denied: { c: 'gray', t: 'never requested' },
};
const EVIDENCE: Record<string, { c: string; t: (at?: string) => string }> = {
  ok: { c: 'green', t: (at) => `verified ok${at ? ` · ${evidenceTime(at)}` : ''}` },
  blocked: { c: 'orange', t: () => 'blocked (see Verify access)' },
  unauthorized: { c: 'yellow', t: () => 'rejected — not a role issue' },
  unknowable: { c: 'gray', t: () => 'unknowable — sign-in failing' },
};

export function SaasPermissions({ selectedAccountId, onSelectAccount }: { selectedAccountId?: string | null; onSelectAccount?: (id: string | null) => void } = {}) {
  const now = useEvidenceClock();
  const [l, setL] = useState<L>({ s: 'loading' });
  const [accounts, setAccounts] = useState<MtAccount[]>([]);
  // null = the vendor-policy view; an account id = that account's live capabilities. CONTROLLED when the shell passes
  // `onSelectAccount` (the selection lives in the URL, /permissions/<id>, so a link/refresh reopens that account) —
  // else internal state (standalone/tests). No two-way loop: controlled reads the prop, uncontrolled the local state.
  const [internalSelected, setInternalSelected] = useState<string | null>(null);
  const controlled = onSelectAccount !== undefined;
  const selected = controlled ? selectedAccountId ?? null : internalSelected;
  const setSelected = (id: string | null) => { if (controlled) onSelectAccount!(id); else setInternalSelected(id); };
  useEffect(() => {
    let alive = true;
    api.mt.accounts().then((rows) => { if (alive) setAccounts(rows); }, () => undefined); // selector is best-effort
    return () => { alive = false; };
  }, []);
  useEffect(() => {
    let alive = true;
    setL({ s: 'loading' });
    api.mt.permissions(selected ?? undefined).then(
      (rows) => { if (alive) setL({ s: 'ok', rows }); },
      (e: unknown) => { if (alive) setL({ s: 'error', m: e instanceof Error ? e.message : 'failed to load permissions' }); },
    );
    return () => { alive = false; };
  }, [selected]);

  if (l.s === 'loading') return <Group justify="center" p="xl"><Loader aria-label="Loading permissions" /></Group>;
  if (l.s === 'error') return <Alert color="red" title="Couldn’t load permissions">{l.m}</Alert>;
  if (l.rows.length === 0) return <Text c="dimmed" ta="center" p="xl">No permissions to show.</Text>;

  const showEvidence = selected != null;
  return (
    <Stack>
      {accounts.length > 0 && (
        <Select
          aria-label="Permissions view"
          value={selected ?? 'policy'}
          onChange={(v) => setSelected(v === 'policy' ? null : v)}
          data={[{ value: 'policy', label: 'Our policy (what the connect flow requests)' }, ...accounts.map((a) => ({ value: a.id, label: `${a.name} — live evidence` }))]}
          maw={420}
        />
      )}
      {selected != null && (
        <Stack gap="xs">
          <div>
            <Text fw={700} size="sm">Capabilities for this account</Text>
            <Text size="xs" c="dimmed">
              Enabled is your preference to attempt the operation. Verified evidence shows the exact actions and
              scope checked. A declaration can permit first use; Azure checks permission on each real request.
            </Text>
          </div>
          <CapabilitiesCard accountId={selected} />
        </Stack>
      )}
      <Card withBorder p={0}>
        <Table.ScrollContainer minWidth={550} type="native" role="region" aria-label="Permission policy table" tabIndex={0}>
        <Table aria-label="Least-privilege permissions">
          <Table.Thead>
            <Table.Tr><Table.Th>Capability</Table.Th><Table.Th>Required role (Azure)</Table.Th><Table.Th>Status</Table.Th>{showEvidence ? <Table.Th>Live evidence</Table.Th> : null}</Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {l.rows.map((r) => (
              <Table.Tr key={r.capability}>
                <Table.Td>{r.capability}</Table.Td>
                <Table.Td>{r.requiredRole}</Table.Td>
                <Table.Td><StatusBadge color={S[r.status].c}>{S[r.status].t}</StatusBadge></Table.Td>
                {showEvidence ? (
                  <Table.Td>
                    {r.evidence?.kind === 'live-probed' && r.evidence.state
                      ? (() => { const fresh = capabilityFreshness(r.evidence.at, 'ok', now);
                        return <StatusBadge color={r.evidence.state === 'ok' && fresh.qualifiesBadge ? 'orange' : EVIDENCE[r.evidence.state].c}>
                          {r.evidence.state === 'ok' ? fresh.text : EVIDENCE[r.evidence.state].t(r.evidence.at)}
                        </StatusBadge>; })()
                      : r.evidence?.kind === 'disclosed-not-provable'
                        ? <Text size="xs" c="dimmed">granted (declared) — recorded, never a fabricated live ✓</Text>
                        : (r.status === 'required' || r.status === 'optional-default-on' || r.status === 'requested-ahead')
                          /* "not verified" — NOT "missing" (2026-09-25). `kind: 'none'` means we never probed this
                             row, which is not the same as having probed and found it absent. Since the inventory
                             probe stopped lending its evidence to rows it does not prove, most write rows land here,
                             and calling them "missing" would send a customer to grant what they may already hold.
                             The wording is "no verification RECORDED", not "we do not probe this": cost and
                             monitoring DO have their own probes and simply may not have run yet, so the narrower
                             sentence would have been a second false claim (round-5 review). The how-to-grant hint
                             stays — it is useful — but it no longer asserts an absence. */
                          ? <Text size="xs" c="dimmed">no verification recorded. <b>If you need it:</b> open the account’s Manage → Complete grants (one step per role)</Text>
                          : <Text size="xs" c="dimmed">—</Text>}
                  </Table.Td>
                ) : null}
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
        </Table.ScrollContainer>
      </Card>
      <Text size="xs" c="dimmed">
        Statuses mirror the CONNECT flow exactly: “requested at connect” roles are in the wizard’s default grant;
        billed cost (Cost Management Reader) is default-on at the SUBSCRIPTION scope — an RG grant is not enough —
        and skipping it is a loud opt-out (spend would go untracked). We don’t request subscription-wide Owner /
        User Access Administrator, and Virtual Machine Contributor cannot grant us more access. We don’t use our
        access to read your application data — an operational commitment + scoping, not a role-level impossibility.
        “Live evidence” cells show what the verify probes actually proved (never a fabricated granted/denied); a
        full role-assignment introspection check is a disclosed follow-up.
      </Text>
    </Stack>
  );
}
