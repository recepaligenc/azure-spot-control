import { useEffect, useState } from 'react';
import { Alert, Box, Button, Card, Group, Loader, Menu, Modal, Stack, Tabs, Text, TextInput, ThemeIcon, UnstyledButton } from '@mantine/core';
import { modals } from '@mantine/modals';
import { notifications } from '@mantine/notifications';
import { ASSISTANT_TITLE_MAX_CHARS, type AssistantThreadSummaryV1 } from '@idlezero/contracts';
import { api } from '../api';
import { debugLog } from '../lib/debug';
import { IconBell } from '../icons';
import type { SaasRole } from './SaasSidebar';
import { StatusBadge } from './StatusBadge';
import { WhenAgo } from './WhenAgo';
import { useAssistant, type AssistantApi } from './assistant/AssistantProvider';
import { useAssistantNarrow } from './assistant/AssistantDrawer';
import { Composer, Messages, Starters, TopicChip } from './assistant/Conversation';
import { HISTORY_ACTION, KIND_LABEL, ORGANISATION_TITLE, historyEventTitle, notificationTitle } from './assistant/eventTitles';
import { topicText } from './assistant/topics';

/**
 * The Assistant page (UI-P1-003 wave 8, approved Mock 2 `aiM2()`): two tabs. "Assistant" is one simple chat screen — the
 * person's chats on the left (newest first, "+ New chat", each with its topic and the last answer's first line), one
 * conversation in the centre (rename and delete in its ⋯ menu). "Events" lists what happened recently, each with "Ask the
 * assistant", which opens the drawer about that machine. It is read-only: it answers from the product's own records,
 * names the records it read, and its proposed actions are buttons that open the normal confirm dialog.
 *
 * The chat state is the shell's shared one (AssistantProvider), so the drawer's "Full screen" lands here on the same chat.
 */
const PAGE_NOTE = 'The assistant reads only what you can see. Passwords and secret keys are removed before anything is sent to it.';

export function SaasAssistant({ role }: { role: SaasRole }) {
  const a = useAssistant();
  const [tab, setTab] = useState<string | null>('chat');
  if (!a) return null;
  if (!a.status) return <Group justify="center" p="xl"><Loader aria-label="Loading the assistant" /></Group>;
  if (!a.enabled) {
    return (
      <Alert color="gray" variant="light" title="The assistant is turned off">
        {role === 'admin'
          ? 'Your organisation has not turned the assistant on. You can turn it on in Settings → Assistant after reading what it sends to the AI provider.'
          : 'Your organisation has not turned the assistant on. An organisation admin can turn it on.'}
      </Alert>
    );
  }
  return (
    <Tabs value={tab} onChange={(v) => { debugLog('assistant.page.tab', { tab: v }); setTab(v); }} keepMounted={false}>
      <Tabs.List mb="sm" aria-label="Assistant pages">
        <Tabs.Tab value="chat">Assistant</Tabs.Tab>
        <Tabs.Tab value="events">Events</Tabs.Tab>
      </Tabs.List>
      <Tabs.Panel value="chat"><ChatScreen a={a} /></Tabs.Panel>
      <Tabs.Panel value="events"><AssistantEvents a={a} /></Tabs.Panel>
    </Tabs>
  );
}

function ThreadButton({ t, active, onClick, waiting = false }: { t: Pick<AssistantThreadSummaryV1, 'title' | 'topic' | 'topicLabel'> & { updatedAt?: string; preview?: string | null }; active: boolean; onClick: () => void; waiting?: boolean }) {
  return (
    <UnstyledButton onClick={onClick} aria-current={active ? 'true' : undefined} px={14} py={10}
      style={{ display: 'block', width: '100%', minWidth: 0, borderLeft: `3px solid ${active ? 'var(--mantine-color-brand-filled)' : 'transparent'}`, background: active ? 'var(--mantine-color-brand-0)' : undefined }}>
      <Text size="sm" fw={700} truncate="end">{t.title}</Text>
      <Text size="xs" c="dimmed">{topicText(t.topic, t.topicLabel)}{t.updatedAt ? <> · <WhenAgo iso={t.updatedAt} /></> : null}</Text>
      <Text size="xs" c="dimmed" lineClamp={1}>{waiting ? 'Waiting for the answer…' : t.preview ?? 'Answer hidden for your current role'}</Text>
    </UnstyledButton>
  );
}

function ChatScreen({ a }: { a: AssistantApi }) {
  const narrow = useAssistantNarrow();
  const { loadThreads } = a;
  useEffect(() => { loadThreads(); }, [loadThreads]);
  const [renaming, setRenaming] = useState<string | null>(null);
  const { chat, thread } = a;
  const title = thread?.title ?? a.threads?.find((t) => t.id === chat.threadId)?.title ?? (a.pending && !chat.threadId ? a.pending : 'New chat');

  const confirmDelete = (id: string) => modals.openConfirmModal({
    title: 'Delete this chat?',
    children: <Text size="sm">The chat and its answers are deleted for good. This does not change anything on your machines.</Text>,
    labels: { confirm: 'Delete chat', cancel: 'Cancel' },
    confirmProps: { color: 'red' },
    onConfirm: () => {
      a.remove(id).then(
        () => notifications.show({ color: 'green', title: 'Chat deleted', message: 'The chat is gone from your list.' }),
        (e: unknown) => notifications.show({ color: 'red', title: 'Couldn’t delete the chat', message: e instanceof Error ? e.message : 'Please retry.' }),
      );
    },
  });

  const list = (
    <Stack gap={0} style={{ minWidth: 0, minHeight: 0, borderRight: narrow ? undefined : '1px solid var(--mantine-color-gray-3)', borderBottom: narrow ? '1px solid var(--mantine-color-gray-3)' : undefined }}>
      <Box p="sm"><Button fullWidth onClick={() => a.newChat(null)}>+ New chat</Button></Box>
      <Box component="nav" aria-label="Your chats" style={{ overflowY: 'auto', maxHeight: narrow ? 220 : undefined, flex: 1 }} tabIndex={0}>
        {a.pendingNew.map((p) => <ThreadButton key={p.key} t={p} waiting active={chat.key === p.key} onClick={() => a.selectChat(p.key)} />)}
        {a.threadsError ? <Text size="sm" c="red.8" p="sm">Your chats could not be listed: {a.threadsError}</Text> : null}
        {a.threads === null && !a.threadsError ? <Group p="sm"><Loader size="sm" aria-label="Loading your chats" /></Group> : null}
        {a.threads?.length === 0 && a.pendingNew.length === 0 ? <Text size="sm" c="dimmed" p="sm">No chats yet.</Text> : null}
        {(a.threads ?? []).map((t) => <ThreadButton key={t.id} t={t} active={chat.threadId === t.id} onClick={() => a.selectChat(t.id)} />)}
      </Box>
    </Stack>
  );

  const conversation = (
    <Stack gap={0} style={{ minWidth: 0, minHeight: 0 }} data-assistant-chat>
      <Group gap="xs" px="md" py={10} wrap="wrap" style={{ borderBottom: '1px solid var(--mantine-color-gray-3)' }}>
        <Text component="h2" fw={700} size="md" m={0} truncate="end" style={{ flex: '1 1 160px', minWidth: 0 }}>{title}</Text>
        <TopicChip a={a} />
        {chat.threadId ? (
          <Menu position="bottom-end" withinPortal>
            <Menu.Target><Button size="compact-sm" variant="default" aria-label="Chat options">⋯</Button></Menu.Target>
            <Menu.Dropdown>
              <Menu.Item onClick={() => setRenaming(chat.threadId)}>Rename</Menu.Item>
              <Menu.Item color="red" onClick={() => confirmDelete(chat.threadId!)}>Delete…</Menu.Item>
            </Menu.Dropdown>
          </Menu>
        ) : null}
      </Group>
      <Box p="md" style={{ flex: 1, minHeight: narrow ? 240 : 0, overflowY: 'auto', background: 'var(--mantine-color-gray-0)' }}>
        <Messages empty={(
          <Stack gap="sm" align="center" mt="xl">
            <Text c="dimmed" ta="center">New chat. What would you like to ask?</Text>
            <Starters a={a} />
          </Stack>
        )} />
      </Box>
      <Box px="md" py="sm" style={{ borderTop: '1px solid var(--mantine-color-gray-3)' }}>
        <Composer note={PAGE_NOTE} />
      </Box>
    </Stack>
  );

  return (
    <Card withBorder p={0} radius="md" style={{ overflow: 'hidden' }}>
      <Box style={narrow
        ? { display: 'flex', flexDirection: 'column' }
        : { display: 'grid', gridTemplateColumns: '270px minmax(0, 1fr)', height: 'max(560px, calc(100dvh - 260px))' }}>
        {list}
        {conversation}
      </Box>
      {renaming ? <RenameDialog a={a} id={renaming} onClose={() => setRenaming(null)} /> : null}
    </Card>
  );
}

function RenameDialog({ a, id, onClose }: { a: AssistantApi; id: string; onClose: () => void }) {
  const current = a.threads?.find((t) => t.id === id)?.title ?? a.thread?.title ?? '';
  const [value, setValue] = useState(current);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    const title = value.trim();
    if (!title) { setError('Give the chat a name.'); return; }
    setBusy(true);
    try {
      await a.rename(id, title);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The chat could not be renamed.');
      setBusy(false);
    }
  };
  return (
    <Modal opened onClose={onClose} title="Rename chat">
      <Stack>
        <TextInput label="Name" value={value} onChange={(e) => setValue(e.currentTarget.value)} maxLength={ASSISTANT_TITLE_MAX_CHARS} error={error} data-autofocus
          onKeyDown={(e) => { if (e.key === 'Enter') void save(); }} />
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>Cancel</Button>
          <Button onClick={() => void save()} loading={busy}>Save</Button>
        </Group>
      </Stack>
    </Modal>
  );
}

/**
 * One recent event: an eviction or recovery of a machine (from the eviction history) or an in-app notification. Its
 * title is the machine it is about, or "Organisation" (the rule in `assistant/eventTitles.ts`, UI-F-007); its category
 * is the small label beside it.
 */
interface EventRow { id: string; title: string; category: string; text: string; at: string; vmId: string | null }

function AssistantEvents({ a }: { a: AssistantApi }) {
  const [rows, setRows] = useState<EventRow[] | null>(null);
  const [failed, setFailed] = useState<string[]>([]);
  useEffect(() => {
    let alive = true;
    // Each source fails on its own: an unreadable one is named, the other still lists its events.
    Promise.allSettled([api.mt.evictionHistory(), api.mt.notifications(), api.mt.vms.list()]).then(([ev, notes, vms]) => {
      if (!alive) return;
      // The eviction history names a machine by its AZURE id; the assistant's topic is the platform's machine id.
      const machines = vms.status === 'fulfilled' ? vms.value : [];
      const byAzureId = new Map(machines.map((v) => [v.azureId, v]));
      const out: EventRow[] = [];
      if (ev.status === 'fulfilled') {
        // Stop-cause corrections reach the person as notifications too, so only the eviction-side rows are taken here.
        for (const e of ev.value.events) {
          const action = HISTORY_ACTION[e.action];
          if (!action) continue;
          out.push({ id: `e-${e.id}`, ...historyEventTitle(e.vmId, byAzureId), category: KIND_LABEL[action.kind],
            text: `${action.text}${e.detail ? ` (${e.detail})` : ''}`, at: e.createdAt });
        }
      }
      if (notes.status === 'fulfilled') {
        for (const n of notes.value) out.push({ id: `n-${n.id}`, ...notificationTitle(n.text, machines, n), category: KIND_LABEL[n.kind], text: n.text, at: n.at });
      }
      const failedSources = [...(ev.status === 'rejected' ? ['eviction history'] : []), ...(notes.status === 'rejected' ? ['notifications'] : [])];
      const listed = out.sort((x, y) => y.at.localeCompare(x.at)).slice(0, 30);
      debugLog('assistant.events.loaded', {
        rows: listed.length, onMachine: listed.filter((r) => r.vmId).length,
        organisation: listed.filter((r) => r.title === ORGANISATION_TITLE).length, machinesRead: vms.status === 'fulfilled', failed: failedSources,
      });
      setFailed(failedSources);
      setRows(listed);
    });
    return () => { alive = false; };
  }, []);

  if (rows === null) return <Group justify="center" p="xl"><Loader aria-label="Loading recent events" /></Group>;
  return (
    <Card withBorder radius="md">
      {failed.length > 0 ? <Alert color="yellow" variant="light" mb="sm" title="Some events are missing">Could not read: {failed.join(', ')}.</Alert> : null}
      {rows.length === 0 ? <Text c="dimmed" ta="center" p="lg">No recent events.</Text> : null}
      <Stack gap={0}>
        {rows.map((r, i) => (
          <Group key={r.id} gap="sm" wrap="wrap" py="sm" style={{ borderTop: i === 0 ? undefined : '1px solid var(--mantine-color-gray-2)' }}>
            <ThemeIcon variant="light" color="brand" radius="md" size={34} aria-hidden><IconBell size={18} /></ThemeIcon>
            <Box style={{ flex: '1 1 220px', minWidth: 0 }}>
              <Group gap={6} wrap="wrap">
                <Text size="sm" fw={700} style={{ overflowWrap: 'anywhere' }}>{r.title}</Text>
                <StatusBadge size="xs" color="gray">{r.category}</StatusBadge>
              </Group>
              <Text size="sm" c="dimmed" style={{ overflowWrap: 'anywhere' }}>{r.text}</Text>
            </Box>
            <Text size="xs" c="dimmed"><WhenAgo iso={r.at} /></Text>
            <Button size="xs" variant="default" aria-label={`Ask the assistant about ${r.title}`}
              onClick={(e) => a.openDrawer({
                from: 'event',
                opener: e.currentTarget,
                topic: r.vmId ? { kind: 'vm', vmId: r.vmId } : { kind: 'page', page: 'events' },
                label: r.vmId ? r.title : null,
              })}>
              Ask the assistant
            </Button>
          </Group>
        ))}
      </Stack>
    </Card>
  );
}
