import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  Alert, Button, Card, Code, CopyButton, Drawer, Group, Loader, Modal, Radio, Select, Stack, Table, Text,
  TextInput, Tooltip,
} from '@mantine/core';
import { useMediaQuery } from '@mantine/hooks';
import { notifications } from '@mantine/notifications';
import {
  VERIFIABLE_INGEST_AUTH_MODES,
  type EventDeliveryRowV1, type EventSourceCreatedV1, type EventSourcePrereqV1, type EventSourceView, type IngestAuthMode,
} from '@idlezero/contracts';
import { api, type MtAccount } from '../api';
import { ago } from '../lib/time';
import { authLabel, hasRotatableKey, outcomeLabel, rejectWords, sourceState } from '../lib/eventSourceView';
import { StatusBadge } from './StatusBadge';
import { TypedNameConfirm } from './TypedNameConfirm';
import { ALERT_A11Y } from './alert-a11y';
import type { SaasRole } from './SaasSidebar';

/**
 * EVENT SOURCES — how Azure can tell us that a box was evicted or stopped (owner decision D4 = concept B,
 * 2026-09-09: a source table with a role-gated detail drawer; creation in a modal).
 *
 * Two permission levels, on purpose: the LIST is for any member who can see accounts, the DELIVERY LOG is org-admin
 * only, because its rows carry request headers and body previews. The two are fetched separately, so a member
 * never loses the list to the log's 403.
 *
 * What this screen will NOT say: that a quiet source is broken. A week with no evictions sends nothing, so the
 * last delivery is shown as information beside the state, never as the state.
 */
const SUB_NAME = /^[A-Za-z0-9._-]{1,128}$/; // the create route's own grammar (event-sources.controller.ts)

type Load<T> = { s: 'loading' } | { s: 'error'; m: string } | { s: 'ok'; v: T };

export function SaasEventSources({ role }: { role: SaasRole }) {
  const isAdmin = role === 'admin';
  const [sources, setSources] = useState<Load<EventSourceView[]>>({ s: 'loading' });
  const [accounts, setAccounts] = useState<MtAccount[]>([]);
  const [openId, setOpenId] = useState<string | null>(null);
  const [creating, setCreating] = useState<{ accountId: string | null } | null>(null);

  const load = useCallback(() => {
    api.mt.eventSources.list().then(
      (v) => setSources({ s: 'ok', v }),
      (e: unknown) => setSources({ s: 'error', m: e instanceof Error ? e.message : 'Could not load event sources' }),
    );
    // Names only. A failure here costs the friendly names, never the list.
    api.mt.accounts().then(setAccounts, () => setAccounts([]));
  }, []);
  useEffect(load, [load]);

  const nameOf = useCallback((accountId: string) => accounts.find((a) => a.id === accountId)?.name ?? accountId, [accounts]);

  if (sources.s === 'loading') return <Group justify="center" p="xl"><Loader aria-label="Loading event sources" /></Group>;
  if (sources.s === 'error') return <Alert {...ALERT_A11Y} color="red" title="Couldn’t load event sources">{sources.m}</Alert>;

  const list = [...sources.v].sort((a, b) => (a.status === b.status ? 0 : a.status === 'active' ? -1 : 1));
  // First run is a row per account, not an empty table: the next step is visible where it belongs.
  const unconnected = accounts.filter((a) => !sources.v.some((s) => s.accountId === a.id && s.status === 'active'));
  const open = openId ? sources.v.find((s) => s.endpointId === openId) ?? null : null;

  return (
    <Stack>
      <Group justify="space-between" align="flex-start" wrap="wrap">
        <Text size="sm" c="dimmed" maw={640}>
          An event source receives Azure VM events. This page records webhook validation and deliveries; it does not
          verify that both required Azure event subscriptions are installed. The reconcile loop also checks VM state
          about once a minute while the API is running.
        </Text>
        {!isAdmin
          ? <Tooltip label="Adding a source needs org-admin"><Button size="xs" disabled>Add source</Button></Tooltip>
          : accounts.length === 0
            ? <Tooltip label="Connect a cloud account first"><Button size="xs" disabled>Add source</Button></Tooltip>
            : <Button size="xs" onClick={() => setCreating({ accountId: null })}>Add source</Button>}
      </Group>

      <Card withBorder p={0}>
        <Table.ScrollContainer minWidth={640}>
          <Table>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Account</Table.Th><Table.Th>Authentication</Table.Th><Table.Th>State</Table.Th>
                <Table.Th>Last delivery</Table.Th><Table.Th aria-label="Actions" />
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {list.map((s) => {
                const st = sourceState(s);
                return (
                  <Table.Tr key={s.endpointId}>
                    <Table.Td><Text size="sm" fw={500}>{nameOf(s.accountId)}</Text></Table.Td>
                    <Table.Td><Text size="sm">{authLabel(s.authMode)}</Text></Table.Td>
                    <Table.Td>
                      <Tooltip label={st.detail} multiline w={260}><StatusBadge color={st.color}>{st.label}</StatusBadge></Tooltip>
                    </Table.Td>
                    <Table.Td><Text size="sm" c="dimmed">{s.lastDeliveryAt ? ago(s.lastDeliveryAt) : 'none yet'}</Text></Table.Td>
                    <Table.Td>
                      {/* The mode and state are IN the name: one account can hold several sources, and two buttons both
                          called "Open event source for acme-prod" cannot be told apart by a screen reader. */}
                      <Button size="xs" variant="default" aria-label={`Open event source for ${nameOf(s.accountId)} (${authLabel(s.authMode)}, ${st.label})`} onClick={() => setOpenId(s.endpointId)}>
                        Open
                      </Button>
                    </Table.Td>
                  </Table.Tr>
                );
              })}
              {unconnected.map((a) => (
                <Table.Tr key={`none-${a.id}`}>
                  <Table.Td><Text size="sm" fw={500}>{a.name}</Text></Table.Td>
                  <Table.Td colSpan={3}><Text size="sm" c="dimmed">No event source yet — changes are noticed within about a minute.</Text></Table.Td>
                  <Table.Td>
                    {isAdmin
                      ? <Button size="xs" variant="light" aria-label={`Connect events for ${a.name}`} onClick={() => setCreating({ accountId: a.id })}>Connect</Button>
                      : <Text size="xs" c="dimmed">needs org-admin</Text>}
                  </Table.Td>
                </Table.Tr>
              ))}
              {list.length === 0 && unconnected.length === 0 ? (
                <Table.Tr><Table.Td colSpan={5}><Text size="sm" c="dimmed" ta="center" py="md">No cloud accounts yet — connect one under Cloud accounts first.</Text></Table.Td></Table.Tr>
              ) : null}
            </Table.Tbody>
          </Table>
        </Table.ScrollContainer>
      </Card>
      <Alert {...ALERT_A11Y} color="blue" variant="light" title="Azure setup has two subscriptions">
        Point both a Microsoft.Resources subscription (VM operations) and a Microsoft.ResourceNotifications.HealthResources
        subscription (health reasons) at this webhook. Endpoint validation alone does not prove that either subscription
        will deliver a Spot eviction. Check their status in Azure and inspect the delivery log here.
      </Alert>
      <Text size="xs" c="dimmed">
        “Last delivery” is information, not a health signal: a quiet week with no evictions sends nothing.
      </Text>

      <SourceDrawer source={open} accountName={open ? nameOf(open.accountId) : ''} isAdmin={isAdmin} onClose={() => setOpenId(null)} onChanged={load} />
      {creating ? (
        <CreateSourceModal accounts={accounts} initialAccountId={creating.accountId} onClose={() => setCreating(null)} onCreated={load} />
      ) : null}
    </Stack>
  );
}

function KV({ k, children }: { k: string; children: ReactNode }) {
  return (
    <Group justify="space-between" wrap="nowrap" gap="md" align="flex-start">
      <Text size="sm" c="dimmed" style={{ flexShrink: 0 }}>{k}</Text>
      <div style={{ textAlign: 'right', minWidth: 0, overflowWrap: 'anywhere' }}>{children}</div>
    </Group>
  );
}

/** The webhook URL the customer points Event Grid at: this deployment's origin + the source's path. */
const webhookUrl = (path: string) => `${window.location.origin}${path}`;

function OneTimeKey({ created }: { created: EventSourceCreatedV1 }) {
  if (!created.oneTimeSecret) return null;
  return (
    <Alert {...ALERT_A11Y} color="yellow" variant="light" title="Copy this key now — it is shown once">
      <Stack gap={6}>
        <Group gap="xs" wrap="nowrap" align="flex-start">
          <Code style={{ overflowWrap: 'anywhere', flex: 1, minWidth: 0 }}>{created.oneTimeSecret}</Code>
          <CopyButton value={created.oneTimeSecret}>
            {({ copied, copy }) => <Button size="compact-xs" variant="default" style={{ flexShrink: 0 }} onClick={copy}>{copied ? 'Copied' : 'Copy key'}</Button>}
          </CopyButton>
        </Group>
        <Text size="xs">
          In Azure, add a delivery header named <Code>x-spot-secret</Code> with this value to the Event Grid
          subscription (mark it secret). It cannot be shown again; if it is lost, rotate the key.
        </Text>
      </Stack>
    </Alert>
  );
}

function SourceDrawer({ source, accountName, isAdmin, onClose, onChanged }: {
  source: EventSourceView | null; accountName: string; isAdmin: boolean; onClose: () => void; onChanged: () => void;
}) {
  // Below ~900px the drawer is the whole width: a 560px panel beside a phone-width list is unreadable (manifest
  // `forkImpact.responsive-strategy`). Mantine's Drawer moves focus in on open and back to the row's button on close.
  const narrow = useMediaQuery('(max-width: 900px)');
  const [rotated, setRotated] = useState<EventSourceCreatedV1 | null>(null);
  const [busy, setBusy] = useState<'rotate' | 'disable' | null>(null);
  const [actionErr, setActionErr] = useState<string | null>(null);
  useEffect(() => { setRotated(null); setActionErr(null); }, [source?.endpointId]);

  const rotate = async () => {
    if (!source) return;
    setBusy('rotate'); setActionErr(null);
    try { setRotated(await api.mt.eventSources.rotateKey(source.endpointId)); onChanged(); } catch (e) { setActionErr(e instanceof Error ? e.message : 'Rotation failed'); } finally { setBusy(null); }
  };
  const disable = async () => {
    if (!source) return;
    setBusy('disable'); setActionErr(null);
    try {
      await api.mt.eventSources.disable(source.endpointId);
      notifications.show({ color: 'gray', title: 'Event source disabled', message: `${accountName}: deliveries to this endpoint are now refused.` });
      onChanged();
    } catch (e) { setActionErr(e instanceof Error ? e.message : 'Disable failed'); } finally { setBusy(null); }
  };

  const st = source ? sourceState(source) : null;
  const names = source ? [source.expectedSubscriptionName, ...(source.expectedSubscriptionNames ?? [])].filter((n): n is string => !!n) : [];
  const verifiable = source ? VERIFIABLE_INGEST_AUTH_MODES.includes(source.authMode) : true;

  return (
    <Drawer opened={source !== null} onClose={onClose} position="right" size={narrow ? '100%' : 560} title={<Text fw={600} component="h2" size="md">Event source — {accountName}</Text>}>
      {source && st ? (
        <Stack gap="md">
          {!verifiable ? (
            <Alert {...ALERT_A11Y} color="orange" variant="light" title="Deliveries to this source are refused">
              {authLabel(source.authMode)} validation is not switched on in this deployment, so every delivery to this
              endpoint is refused. Create a shared-secret source to receive events today.
            </Alert>
          ) : null}
          <Stack gap={6}>
            <KV k="State"><StatusBadge color={st.color}>{st.label}</StatusBadge><Text size="xs" c="dimmed" mt={4}>{st.detail}</Text></KV>
            {/* Its own block, not a key/value row: at phone width a long URL beside its label pushed the Copy
                button out of the drawer (seen in the eyes-on capture, 2026-09-19). The URL shrinks and wraps;
                the button keeps its width. */}
            <Stack gap={4}>
              <Text size="sm" c="dimmed">Webhook URL</Text>
              <Group gap={6} wrap="nowrap" align="flex-start">
                <Code style={{ overflowWrap: 'anywhere', flex: 1, minWidth: 0 }}>{webhookUrl(source.webhookPath)}</Code>
                <CopyButton value={webhookUrl(source.webhookPath)}>
                  {({ copied, copy }) => <Button size="compact-xs" variant="default" style={{ flexShrink: 0 }} onClick={copy}>{copied ? 'Copied' : 'Copy'}</Button>}
                </CopyButton>
              </Group>
            </Stack>
            <KV k="Authentication"><Text size="sm">{authLabel(source.authMode)}</Text></KV>
            <KV k="Accepts"><Text size="sm">{names.length ? names.join(', ') : 'any Event Grid subscription on this subscription'}</Text></KV>
            <KV k="Created"><Text size="sm">{new Date(source.createdAt).toLocaleString()}</Text></KV>
            <KV k="Validated"><Text size="sm">{source.lastValidatedAt ? new Date(source.lastValidatedAt).toLocaleString() : 'not yet'}</Text></KV>
            <KV k="Last delivery"><Text size="sm">{source.lastDeliveryAt ? ago(source.lastDeliveryAt) : 'none yet'}</Text></KV>
          </Stack>
          <Alert {...ALERT_A11Y} color="blue" variant="light" title="Azure subscriptions require separate verification">
            This source records webhook validation and deliveries only. Confirm Microsoft.Resources and
            Microsoft.ResourceNotifications.HealthResources subscriptions in Azure. A quiet delivery log does not
            establish that either subscription is missing.
          </Alert>

          {isAdmin && source.status === 'active' ? (
            <Stack gap="xs">
              {hasRotatableKey(source.authMode) ? (
                <Card withBorder p="sm">
                  <Text size="sm" fw={600}>Rotate key</Text>
                  <Text size="xs" c="dimmed" mb="xs">
                    Issues a new key. The previous one keeps being accepted until you rotate again, so you can update
                    Azure without losing events; rotate a second time to retire it.
                  </Text>
                  <Button size="xs" variant="default" loading={busy === 'rotate'} onClick={() => void rotate()}>Rotate key</Button>
                </Card>
              ) : null}
              {rotated ? <OneTimeKey created={rotated} /> : null}
              <TypedNameConfirm
                name={accountName}
                title="Disable this source"
                actionLabel="Disable source"
                consequences={[
                  'Every delivery to this endpoint is refused from now on.',
                  'Evictions and stops are then noticed by the reconcile loop, within about a minute, instead of in seconds.',
                  'There is no re-enable: to receive events again, add a new source and point Azure at its URL.',
                ]}
                busy={busy === 'disable'}
                onConfirm={() => void disable()}
              />
            </Stack>
          ) : null}
          {actionErr ? <Alert {...ALERT_A11Y} color="red" variant="light">{actionErr}</Alert> : null}

          <DeliveryLog endpointId={source.endpointId} isAdmin={isAdmin} />
        </Stack>
      ) : null}
    </Drawer>
  );
}

function DeliveryLog({ endpointId, isAdmin }: { endpointId: string; isAdmin: boolean }) {
  const [rows, setRows] = useState<EventDeliveryRowV1[]>([]);
  const [state, setState] = useState<'idle' | 'loading' | 'error'>('idle');
  const [err, setErr] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);

  const fetchPage = useCallback(async (cursor?: { before: string; beforeId: string }) => {
    setState('loading'); setErr(null);
    try {
      const page = await api.mt.eventSources.deliveries(endpointId, cursor);
      setRows((prev) => (cursor ? [...prev, ...page.rows] : page.rows));
      setHasMore(page.hasMore);
      setState('idle');
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not load deliveries');
      setState('error');
    }
  }, [endpointId]);

  useEffect(() => {
    setRows([]); setExpanded(null);
    if (isAdmin) void fetchPage();
  }, [isAdmin, fetchPage]);

  if (!isAdmin) {
    return (
      <Alert {...ALERT_A11Y} color="gray" variant="light" title="Delivery log">
        The delivery log needs org-admin: its rows carry request headers and body previews.
      </Alert>
    );
  }
  const last = rows.at(-1);
  return (
    <Stack gap="xs">
      <Text fw={600} size="sm" component="h3">Delivery log</Text>
      <Text size="xs" c="dimmed">Deliveries that reached this source, newest first. Traffic to unknown endpoints is not attributed to your organization and is not listed.</Text>
      {rows.length === 0 && state === 'idle' ? <Text size="sm" c="dimmed">No deliveries recorded for this source yet.</Text> : null}
      <Stack gap={4}>
        {rows.map((r) => {
          const o = outcomeLabel(r.outcome);
          const why = rejectWords(r.rejectCode);
          const isOpen = expanded === r._id;
          return (
            <Card key={r._id} withBorder p="xs">
              {/* Wraps instead of truncating: at phone width the badge read "ACCEPT…" and the reason was cut, which
                  is the one thing a row exists to say (eyes-on capture, 2026-09-19). */}
              <Group justify="space-between" wrap="wrap" gap="xs">
                <Group gap="xs" wrap="nowrap" style={{ minWidth: 0, flex: '1 1 220px' }}>
                  <StatusBadge color={o.color} style={{ flexShrink: 0 }}>{o.label}</StatusBadge>
                  <Text size="sm" style={{ minWidth: 0 }}>{why ?? (r.eventsTotal !== undefined ? `${r.accepted ?? 0} of ${r.eventsTotal} event(s) recorded` : `HTTP ${r.httpStatus}`)}</Text>
                </Group>
                <Group gap="xs" wrap="nowrap" style={{ marginLeft: 'auto' }}>
                  <Tooltip label={new Date(r.receivedAt).toLocaleString()}><Text size="xs" c="dimmed" style={{ whiteSpace: 'nowrap' }}>{ago(r.receivedAt)}</Text></Tooltip>
                  <Button size="compact-xs" variant="subtle" aria-expanded={isOpen} aria-label={`${isOpen ? 'Hide' : 'Show'} details of the delivery ${ago(r.receivedAt)}`} onClick={() => setExpanded(isOpen ? null : r._id)}>
                    {isOpen ? 'Hide' : 'Details'}
                  </Button>
                </Group>
              </Group>
              {isOpen ? <DeliveryDetail r={r} /> : null}
            </Card>
          );
        })}
      </Stack>
      {state === 'loading' ? <Group justify="center"><Loader size="sm" aria-label="Loading deliveries" /></Group> : null}
      {err ? <Alert {...ALERT_A11Y} color="red" variant="light">{err}</Alert> : null}
      {hasMore && last && state !== 'loading' ? (
        <Button size="xs" variant="default" onClick={() => void fetchPage({ before: last.receivedAt, beforeId: last._id })}>Load older</Button>
      ) : null}
    </Stack>
  );
}

function DeliveryDetail({ r }: { r: EventDeliveryRowV1 }) {
  const sent = Object.entries(r.headers.present);
  return (
    <Stack gap={6} mt="xs">
      <Text size="xs">HTTP {r.httpStatus}{r.rejectCode ? ` · ${r.rejectCode}` : ''} · {r.durationMs} ms{r.sourceIp ? ` · from ${r.sourceIp}` : ''}</Text>
      {r.eventsTotal !== undefined ? (
        <Text size="xs">{r.eventsTotal} event(s): {r.accepted ?? 0} recorded, {r.deduped ?? 0} already seen</Text>
      ) : null}
      {r.actions.length ? (
        <Stack gap={2}>
          <Text size="xs" fw={600}>What was done</Text>
          {r.actions.map((a, i) => (
            <Text key={i} size="xs" style={{ overflowWrap: 'anywhere' }}>
              {a.action}{a.reason ? ` (${a.reason})` : ''}{a.vmAzureId ? ` — ${a.vmAzureId.split('/').at(-1)}` : ''}
            </Text>
          ))}
        </Stack>
      ) : <Text size="xs" c="dimmed">Nothing was acted on — the delivery was refused before any event was read.</Text>}
      <Stack gap={2}>
        <Text size="xs" fw={600}>Headers</Text>
        {Object.entries(r.headers.values).map(([k, v]) => <Text key={k} size="xs" style={{ overflowWrap: 'anywhere' }}><Code>{k}</Code> {v}</Text>)}
        {sent.map(([k, p]) => <Text key={k} size="xs"><Code>{k}</Code> {p ? 'sent (value not kept)' : 'not sent'}</Text>)}
        {r.headers.droppedCount ? <Text size="xs" c="dimmed">{r.headers.droppedCount} other header(s) not kept</Text> : null}
      </Stack>
      <Stack gap={2}>
        <Text size="xs" fw={600}>Body ({r.body.bytes.toLocaleString()} bytes{r.body.truncated ? ', preview truncated' : ''})</Text>
        {r.body.text ? <Code block style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{r.body.text}</Code> : <Text size="xs" c="dimmed">empty</Text>}
      </Stack>
    </Stack>
  );
}

function prereqLine(p: EventSourcePrereqV1): { color: string; text: string } {
  switch (p.verdict) {
    case 'registered': return { color: 'green', text: 'Event Grid is registered on this subscription.' };
    case 'in-progress': return { color: 'yellow', text: 'Event Grid registration is in progress on this subscription — try the Azure step in a few minutes.' };
    case 'not-registered': return { color: 'orange', text: p.action ?? 'Event Grid is not registered on this subscription; register it in the Azure portal before creating the subscription.' };
    case 'unknown': return { color: 'gray', text: `We could not check Event Grid registration: ${p.reason ?? 'no reason given'}.` };
  }
}

function CreateSourceModal({ accounts, initialAccountId, onClose, onCreated }: {
  accounts: MtAccount[]; initialAccountId: string | null; onClose: () => void; onCreated: () => void;
}) {
  const [accountId, setAccountId] = useState<string | null>(initialAccountId);
  // Only a mode this build can VERIFY is offered as a choice; the rest are shown, disabled, with the reason.
  const [authMode, setAuthMode] = useState<IngestAuthMode>('eventgrid-secret');
  const [subName, setSubName] = useState('');
  const [healthSubName, setHealthSubName] = useState('');
  const [prereq, setPrereq] = useState<EventSourcePrereqV1 | 'loading' | 'error' | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [created, setCreated] = useState<EventSourceCreatedV1 | null>(null);

  useEffect(() => {
    if (!accountId) { setPrereq(null); return; }
    let live = true;
    setPrereq('loading');
    api.mt.eventSources.prerequisites(accountId).then((p) => { if (live) setPrereq(p); }, () => { if (live) setPrereq('error'); });
    return () => { live = false; };
  }, [accountId]);

  const subNameErr = subName.trim() && !SUB_NAME.test(subName.trim()) ? 'Letters, digits, dot, dash and underscore only' : null;
  const healthSubNameErr = healthSubName.trim() && !SUB_NAME.test(healthSubName.trim())
    ? 'Letters, digits, dot, dash and underscore only'
    : healthSubName.trim() && healthSubName.trim().toLowerCase() === subName.trim().toLowerCase()
      ? 'Use a different name for the health subscription'
      : null;
  // `hmac-relay` is not offered: it only works behind a signing relay the customer runs (an owner-gated setup), so a
  // choice here would create a source nothing can deliver to. Entra IS listed — disabled, with the reason — because
  // it is the mode a customer will look for, and hiding it would read as "not supported" rather than "not yet".
  const offered = useMemo(() => (['eventgrid-secret', 'eventgrid-entra'] as IngestAuthMode[]), []);

  const submit = async () => {
    if (!accountId || subNameErr || healthSubNameErr) return;
    setBusy(true); setErr(null);
    try {
      const res = await api.mt.eventSources.create({
        accountId, authMode,
        ...(subName.trim() ? { expectedSubscriptionName: subName.trim() } : {}),
        ...(healthSubName.trim() ? { expectedSubscriptionNames: [healthSubName.trim()] } : {}),
      });
      setCreated(res);
      onCreated();
    } catch (e) { setErr(e instanceof Error ? e.message : 'Could not create the source'); } finally { setBusy(false); }
  };

  return (
    <Modal opened onClose={onClose} title={created ? 'Event source created' : 'Add an event source'} size="lg">
      {created ? (
        <Stack gap="sm">
          <Text size="sm">Point an Azure Event Grid subscription at this URL (endpoint type: Web Hook):</Text>
          <Group gap={6} wrap="nowrap">
            <Code style={{ overflowWrap: 'anywhere', flex: 1, minWidth: 0 }}>{webhookUrl(created.source.webhookPath)}</Code>
            <CopyButton value={webhookUrl(created.source.webhookPath)}>
              {({ copied, copy }) => <Button size="compact-xs" variant="default" style={{ flexShrink: 0 }} onClick={copy}>{copied ? 'Copied' : 'Copy URL'}</Button>}
            </CopyButton>
          </Group>
          <OneTimeKey created={created} />
          <Text size="xs" c="dimmed">Azure validates this webhook when an Event Grid subscription is created. Set up both Microsoft.Resources and Microsoft.ResourceNotifications.HealthResources subscriptions. Validation will appear as “Endpoint validated”; confirm both subscriptions in Azure and check deliveries here.</Text>
          <Group justify="flex-end"><Button onClick={onClose}>Done</Button></Group>
        </Stack>
      ) : (
        <Stack gap="sm">
          <Select comboboxProps={{ withinPortal: false }} maxDropdownHeight={180}
            label="Cloud account"
            placeholder="Choose an account"
            data={accounts.map((a) => ({ value: a.id, label: a.name }))}
            value={accountId}
            onChange={setAccountId}
            allowDeselect={false}
          />
          {prereq === 'loading' ? <Text size="xs" c="dimmed">Checking Event Grid on this subscription…</Text> : null}
          {prereq === 'error' ? <Text size="xs" c="dimmed">Could not check Event Grid on this subscription right now.</Text> : null}
          {prereq && typeof prereq === 'object' ? (
            <Alert {...ALERT_A11Y} color={prereqLine(prereq).color} variant="light">{prereqLine(prereq).text}</Alert>
          ) : null}
          <Radio.Group label="How Azure proves it is Azure" value={authMode} onChange={(v) => setAuthMode(v as IngestAuthMode)}>
            <Stack gap={6} mt={4}>
              {offered.map((m) => {
                const ok = VERIFIABLE_INGEST_AUTH_MODES.includes(m);
                return (
                  <Radio
                    key={m}
                    value={m}
                    disabled={!ok}
                    label={authLabel(m)}
                    description={m === 'eventgrid-secret'
                      ? 'Azure sends a key you copy into the Event Grid subscription once.'
                      : ok ? 'Azure signs each delivery with a Microsoft Entra token.' : 'Not available in this deployment yet — token validation is not switched on, so every delivery would be refused.'}
                  />
                );
              })}
            </Stack>
          </Radio.Group>
          <TextInput
            label="VM operations subscription name (optional)"
            description="The Microsoft.Resources Event Grid subscription. If set, only listed subscription names are accepted."
            value={subName}
            onChange={(e) => setSubName(e.currentTarget.value)}
            error={subNameErr}
          />
          <TextInput
            label="VM health subscription name (optional)"
            description="The Microsoft.ResourceNotifications.HealthResources Event Grid subscription. Use a different name from operations."
            value={healthSubName}
            onChange={(e) => setHealthSubName(e.currentTarget.value)}
            error={healthSubNameErr}
          />
          {(!!subName.trim() !== !!healthSubName.trim()) ? (
            <Text size="xs" c="orange">Only one subscription name is pinned. Deliveries from the other name will be refused until you add a new source with both names, or use an unpinned source.</Text>
          ) : null}
          {err ? <Alert {...ALERT_A11Y} color="red" variant="light">{err}</Alert> : null}
          <Group justify="flex-end">
            <Button variant="subtle" onClick={onClose}>Cancel</Button>
            <Button onClick={() => void submit()} loading={busy} disabled={!accountId || !!subNameErr || !!healthSubNameErr}>Create source</Button>
          </Group>
        </Stack>
      )}
    </Modal>
  );
}
