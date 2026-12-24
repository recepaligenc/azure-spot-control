import { useEffect, useState } from 'react';
import { Badge, Card, Group, Loader, Stack, Text } from '@mantine/core';
import { api, type CostForecast } from '../api';
import { formatMoney } from '../lib/money';

type S = { s: 'loading' } | { s: 'error'; m: string } | { s: 'ok'; f: CostForecast };
/** A forecast read a parent already made (the Cost overview reads it once for its figure card and this card). */
export type ForecastRead = S;

/**
 * Where this month is heading, if the schedules hold (decision D13, group A).
 *
 * The projection has existed on the server since the multi-tenant cut-over and nothing called it (finding
 * `api-capabilities-unreachable-from-ui`). The interesting part is not the number — it is the CONTRAST: a naive
 * run-rate over-projects a scheduled fleet, because compute stops overnight while disk and public IP bill all
 * day. Showing both is what makes the schedule's saving visible, and showing only the projection would hide the
 * one thing this calculation exists to demonstrate.
 *
 * EVERY CAVEAT IS THE SERVER'S OWN. `assumptions[]` comes down with the figure — including, when the basis is
 * the estimate, that network egress and snapshots were never measured (DOMAIN §3). Re-writing those sentences
 * here would put the truth in one renderer and let the next consumer ship without it, so this component
 * deliberately renders the list rather than composing its own.
 */
export function CostForecastCard({ read }: { read?: ForecastRead } = {}) {
  const [own, setSt] = useState<S>({ s: 'loading' });
  const st = read ?? own;
  const parentReads = read !== undefined;

  useEffect(() => {
    if (parentReads) return undefined; // the parent's read is shown; no second request for the same figure
    let live = true;
    api.mt.cost.forecast().then(
      (f) => { if (live) setSt({ s: 'ok', f }); },
      (e: unknown) => { if (live) setSt({ s: 'error', m: e instanceof Error ? e.message : 'failed to load the forecast' }); },
    );
    return () => { live = false; };
  }, [parentReads]);

  return (
    <Card withBorder>
      <Group justify="space-between" mb="xs" wrap="nowrap">
        <Text fw={600}>Month-end projection</Text>
        {st.s === 'ok' ? (
          // The basis decides what the number means, so it is stated beside it rather than left to be assumed:
          // a projection off our own estimate is a different claim from one off Azure's bill.
          <Badge variant="light" color={st.f.basis === 'billed' ? 'teal' : 'gray'}>
            {st.f.basis === 'billed' ? 'from billed' : 'from estimate'}
          </Badge>
        ) : null}
      </Group>

      {st.s === 'loading' ? <Loader size="sm" aria-label="Loading the projection" /> : null}
      {/* A failing projection is a candid line, not a crashed screen — the rest of Cost still works. */}
      {st.s === 'error' ? <Text size="sm" c="dimmed">The projection is unavailable right now.</Text> : null}

      {st.s === 'ok' ? (
        <Stack gap="xs">
          <Group justify="space-between" align="flex-end" wrap="wrap" gap="xs">
            <Stack gap={0}>
              <Text fz="xl" fw={700}>{formatMoney(st.f.projectedTotal, st.f.currency)}</Text>
              <Text size="xs" c="dimmed">if the schedules hold</Text>
            </Stack>
            <Stack gap={0} align="flex-end">
              <Text size="sm" c="dimmed">{formatMoney(st.f.naiveProjection, st.f.currency)}</Text>
              {/* NOT "without the schedule": spend so far already reflects how the boxes ran, schedule included — this is
                  that pace continued (DA1, 2026-09-22). The label claimed a saving that did not exist. */}
              <Text size="xs" c="dimmed">at this month's pace so far</Text>
            </Stack>
          </Group>

          <Text size="sm">
            Spent so far: {formatMoney(st.f.spentSoFar, st.f.currency)}
          </Text>

          {/* The server's own words. Listed, not merged into a sentence: each one is a separate caveat and
              flattening them into prose is how the inconvenient half gets dropped. */}
          <Stack gap={2}>
            {st.f.assumptions.map((a) => (
              <Text key={a} size="xs" c="dimmed">· {a}</Text>
            ))}
          </Stack>

          <Text size="xs" c="dimmed">A projection, not a bill.</Text>
        </Stack>
      ) : null}
    </Card>
  );
}
