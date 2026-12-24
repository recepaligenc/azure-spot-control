import { useEffect, useState } from 'react';
import { Alert, Card, Group, Loader, Stack, Text, ThemeIcon } from '@mantine/core';
import { StatusBadge } from './StatusBadge';
import { api, notificationStreamUrl, type MtNotification } from '../api';
import { WhenAgo } from './WhenAgo';
import { startNotificationUpdates, type NotificationConnection } from '../lib/notification-updates';

/** Notification center (DOMAIN §3.8 async UI) — events pushed off the stream; eventual/out-of-order safe. Read-only. */
type L = { s: 'loading' } | { s: 'error'; m: string } | { s: 'ok'; n: MtNotification[] };
const ICON: Record<MtNotification['kind'], { ch: string; color: string }> = {
  eviction: { ch: '⚡', color: 'yellow' }, idle: { ch: '⏰', color: 'blue' }, budget: { ch: '$', color: 'orange' }, health: { ch: '⛨', color: 'red' }, cost: { ch: '↑', color: 'grape' },
};

export function SaasNotifications() {
  const [l, setL] = useState<L>({ s: 'loading' });
  const [connection, setConnection] = useState<NotificationConnection>('connecting');
  const [refreshError, setRefreshError] = useState<string | null>(null);
  useEffect(() => {
    return startNotificationUpdates({
      load: () => api.mt.notifications(),
      connect: (cursor) => {
        return new EventSource(notificationStreamUrl(cursor), { withCredentials: true });
      },
      data: n => { setL({ s: 'ok', n }); setRefreshError(null); },
      error: e => {
        const message = e instanceof Error ? e.message : 'failed to refresh';
        setL(current => current.s === 'ok' ? current : { s: 'error', m: message }); setRefreshError(message);
      },
      status: setConnection,
    });
  }, []);

  if (l.s === 'loading') return <Group justify="center" p="xl"><Loader aria-label="Loading notifications" /></Group>;
  if (l.s === 'error') return <Alert color="red" title="Couldn’t load notifications">{l.m}</Alert>;
  return (
    <Stack gap="xs">
      <Text size="xs" c="dimmed" role="status">{connection === 'live' ? 'Live updates connected' : connection === 'paused'
        ? 'Updates paused while this page is hidden' : connection === 'polling'
          ? 'Live updates unavailable — refreshing every 15 seconds while visible' : 'Connecting live updates…'}</Text>
      {refreshError ? <Alert color="yellow" title="Notifications may be out of date">Couldn’t refresh: {refreshError}</Alert> : null}
      {l.n.length === 0 ? <Text c="dimmed" ta="center" p="xl">No notifications.</Text> : null}
      {l.n.map((n) => {
        const i = ICON[n.kind];
        return (
          <Card withBorder key={n.id}>
            <Stack gap="xs">
              <Group justify="space-between" gap="xs" wrap="wrap">
                <Group gap="xs" wrap="wrap">
                  <ThemeIcon color={i.color} variant="light" aria-hidden>{i.ch}</ThemeIcon>
                  <StatusBadge color={i.color} size="xs">{n.kind}</StatusBadge>
                  {n.stopCause ? <StatusBadge color={n.stopCause.status === 'legacy' ? 'gray' : n.stopCause.coverage?.status === 'limited' ? 'orange' : 'blue'} size="xs">{n.stopCause.status === 'legacy' ? 'Legacy report' : n.stopCause.coverage?.status === 'limited' ? 'Evidence expired' : 'Evidence-backed'}</StatusBadge> : null}
                </Group>
                <Text size="xs" c="dimmed"><WhenAgo iso={n.at} /></Text>
              </Group>
              <Text size="sm" style={{ overflowWrap: 'anywhere' }}>{n.text}</Text>
            </Stack>
          </Card>
        );
      })}
    </Stack>
  );
}
