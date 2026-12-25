import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { Alert, Button, Card, Group, List, Loader, SimpleGrid, Stack, Text } from '@mantine/core';
import type { DrainHealth, SystemHealth } from '@idlezero/contracts';
import { api } from '../api';
import { ago } from '../lib/time';
import { StatusBadge } from './StatusBadge';
import { ALERT_A11Y } from './alert-a11y';

/**
 * The platform's own health, at the top of the Platform console (GATE-B1 concept A, design/gate-b1/platform-health/,
 * auto-picked under D12 on 2026-09-19). The API has served this snapshot for months; nothing rendered it, so a stalled
 * worker was visible only to someone calling the endpoint by hand (finding platform-worker-health-has-no-screen).
 *
 * Each verdict claims only what its evidence supports. A worker that has not run because this process never started it
 * is NOT shown as a fault, and a server too old to report the drain says so instead of showing an empty green card.
 */
type Verdict = { label: string; color: 'green' | 'orange' | 'red' | 'gray'; detail: string };

export function reconcileVerdict(r: SystemHealth['reconcile']): Verdict {
  if (!r.lastRunAt) return { label: 'Not run yet', color: 'gray', detail: 'No pass has completed since the server started.' };
  if (r.stale) return { label: 'Stalled', color: 'red', detail: 'The worker has not completed a pass for longer than it should. Boxes are not being started, stopped or recovered.' };
  if (!r.lastRunOk) return { label: 'Last pass failed', color: 'orange', detail: 'The worker is running, but its latest pass reported errors (below).' };
  return { label: 'Running', color: 'green', detail: 'Passes are completing on time.' };
}

export function drainVerdict(d: DrainHealth | undefined): Verdict {
  if (!d) return { label: 'Not reported', color: 'gray', detail: 'This server version does not report the event drain.' };
  switch (d.verdict) {
    case 'running': return d.lastRunOk
      ? { label: 'Running', color: 'green', detail: 'Passes are completing on time.' }
      : { label: 'Last pass failed', color: 'orange', detail: 'The drain is running, but its latest pass reported errors (below).' };
    case 'stalled': return { label: 'Stalled', color: 'red', detail: 'No pass has completed for three intervals. Events that the fast path did not finish are waiting.' };
    case 'idle-no-database': return { label: 'Idle — no database', color: 'orange', detail: 'The database was not connected when the server started, so the drain never began. Restart once the database is up.' };
    case 'not-started': return { label: 'Not started', color: 'gray', detail: 'This process does not run the drain loop (test mode).' };
  }
}

function Errors({ errors }: { errors: string[] }) {
  if (errors.length === 0) return null;
  const shown = errors.slice(0, 5);
  return (
    <Stack gap={2} mt={6}>
      <Text size="xs" fw={600}>Errors in the last pass</Text>
      <List size="xs" spacing={2}>{shown.map((e, i) => <List.Item key={i} style={{ overflowWrap: 'anywhere' }}>{e}</List.Item>)}</List>
      {errors.length > shown.length ? <Text size="xs" c="dimmed">and {errors.length - shown.length} more</Text> : null}
    </Stack>
  );
}

function Row({ k, v }: { k: string; v: ReactNode }) {
  return <Group justify="space-between" wrap="nowrap" gap="md"><Text size="sm" c="dimmed">{k}</Text><Text size="sm" ta="right">{v}</Text></Group>;
}

export function PlatformHealth() {
  const [st, setSt] = useState<{ s: 'loading' } | { s: 'error'; m: string } | { s: 'ok'; h: SystemHealth }>({ s: 'loading' });
  const load = useCallback(() => {
    setSt({ s: 'loading' });
    api.mt.systemHealth().then(
      (h) => setSt({ s: 'ok', h }),
      (e: unknown) => setSt({ s: 'error', m: e instanceof Error ? e.message : 'Could not load platform health' }),
    );
  }, []);
  useEffect(load, [load]);

  return (
    <Stack gap="sm" mb="lg">
      <Group justify="space-between">
        <Text fw={600} component="h2" size="md">Health</Text>
        <Group gap="xs">
          {st.s === 'ok' ? <Text size="xs" c="dimmed">as of {new Date(st.h.asOf).toLocaleTimeString()}</Text> : null}
          <Button size="xs" variant="default" onClick={load} loading={st.s === 'loading'}>Refresh</Button>
        </Group>
      </Group>
      {st.s === 'loading' ? <Group justify="center" p="md"><Loader size="sm" aria-label="Loading platform health" /></Group> : null}
      {st.s === 'error' ? <Alert {...ALERT_A11Y} color="red" variant="light" title="Couldn’t load platform health">{st.m}</Alert> : null}
      {st.s === 'ok' ? <HealthCards h={st.h} /> : null}
    </Stack>
  );
}

function HealthCards({ h }: { h: SystemHealth }) {
  const rv = reconcileVerdict(h.reconcile);
  const dv = drainVerdict(h.eventDrain);
  const d = h.eventDrain;
  /**
   * A STALLED worker is said above the cards, in the one colour that reads loudest here. The badge system renders red
   * in its light variant for contrast (StatusBadge), so on the badges alone a stall looked quieter than an orange
   * "last pass failed" — the opposite of how much each one matters (eyes-on capture, 2026-09-19).
   */
  const stalled = [rv.label === 'Stalled' ? 'the reconcile worker' : null, dv.label === 'Stalled' ? 'the event drain' : null].filter(Boolean);
  return (
    <>
    {stalled.length ? (
      <Alert {...ALERT_A11Y} color="red" title="Needs attention">
        {stalled.length === 2
          ? 'Both the reconcile worker and the event drain are stalled — their work is not happening until they recover or the server is restarted.'
          : `${stalled[0]!.charAt(0).toUpperCase()}${stalled[0]!.slice(1)} is stalled — its work is not happening until it recovers or the server is restarted.`}
      </Alert>
    ) : null}
    <SimpleGrid cols={{ base: 1, sm: 2, lg: 3 }}>
      <Card withBorder>
        <Group justify="space-between" mb={4}><Text fw={600}>Reconcile worker</Text><StatusBadge color={rv.color}>{rv.label}</StatusBadge></Group>
        <Text size="xs" c="dimmed" mb="xs">{rv.detail}</Text>
        <Row k="Last pass" v={h.reconcile.lastRunAt ? ago(h.reconcile.lastRunAt) : '—'} />
        <Row k="Passes this hour" v={`${h.reconcile.runsLastHour} of about ${h.reconcile.expectedRunsPerHour}`} />
        <Errors errors={h.reconcile.errors} />
      </Card>
      <Card withBorder>
        <Group justify="space-between" mb={4}><Text fw={600}>Event drain</Text><StatusBadge color={dv.color}>{dv.label}</StatusBadge></Group>
        <Text size="xs" c="dimmed" mb="xs">{dv.detail}</Text>
        {d ? (
          <>
            <Row k="Last pass" v={d.lastRunAt ? ago(d.lastRunAt) : '—'} />
            <Row k="Finished in the last pass" v={d.drained} />
            <Row k="Set aside (retries used up)" v={d.parked} />
            <Row k="Waiting for an unbuilt feature" v={d.awaitingCapability} />
            <Errors errors={d.errors} />
          </>
        ) : null}
      </Card>
      <Card withBorder>
        <Text fw={600} mb={4}>Fleet</Text>
        <Row k="Managed boxes" v={h.fleet.managedVms} />
        <Row k="Running now" v={h.fleet.running} />
        <Row k="Evicted in the last 24 h" v={h.fleet.evictions24h} />
        <Row k="Waiting for spot capacity" v={h.fleet.capacityBlocked} />
        <Row k="Blocked by quota" v={h.fleet.quotaBlocked} />
        {h.deliveryIndexEnsure ? (
          <Text size="xs" c="dimmed" mt="xs">
            Delivery-log index backstop since restart: {h.deliveryIndexEnsure.admitted} admitted, {h.deliveryIndexEnsure.denied} deferred,
            {' '}{h.deliveryIndexEnsure.succeeded} built, {h.deliveryIndexEnsure.failed} failed.
          </Text>
        ) : null}
      </Card>
    </SimpleGrid>
    </>
  );
}
