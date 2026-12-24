import { useEffect, useRef, type KeyboardEvent, type ReactNode } from 'react';
import { Box, Button, Group, Modal, Paper, Stack, Text, UnstyledButton } from '@mantine/core';
import { useMediaQuery } from '@mantine/hooks';
import { IconMessage } from '../../icons';
import { WhenAgo } from '../WhenAgo';
import { useAssistant, type AssistantApi } from './AssistantProvider';
import { Composer, Messages, Starters, TopicChip } from './Conversation';
import { topicText } from './topics';

/**
 * The assistant reachable from every screen (UI-P1-003 wave 8, BUILD-PLAN "Assistant drawer", approved Mock 2 `drawer()`):
 *  - wider than 760 px: an "Ask the assistant" button in the top bar opens a NON-MODAL side panel (focus moves into it,
 *    Esc closes it and returns focus to the button that opened it, the page behind stays usable);
 *  - 760 px and narrower: a floating button opens a FULL-SCREEN MODAL dialog (aria-modal, focus kept inside, the page
 *    behind made inert, Esc closes it without losing anything).
 * Both show the ONE shared chat (AssistantProvider). With the assistant off, none of this renders.
 */
export const ASSISTANT_NARROW_QUERY = '(max-width: 760px)';
export const useAssistantNarrow = (): boolean => useMediaQuery(ASSISTANT_NARROW_QUERY, undefined, { getInitialValueInEffect: false }) === true;

const DRAWER_NOTE = 'Your chat is saved with your first question and is listed on the Assistant page. Closing this panel or changing pages keeps it here.';

/** The top-bar entry (wide) or the floating entry (narrow). On the Assistant page it starts a new empty chat (Codex R4). */
export function AssistantEntryButton({ placement }: { placement: 'top-bar' | 'fab' }) {
  const a = useAssistant();
  const narrow = useAssistantNarrow();
  if (!a || !a.enabled) return null;
  if (placement === 'top-bar' ? narrow : !narrow || a.drawerOpen) return null;
  const onClick = (el: HTMLElement) => (a.onAssistantPage ? a.newChat(null) : a.openDrawer({ from: placement, opener: el }));
  const icon = <IconMessage size={18} stroke={1.8} aria-hidden />;
  if (placement === 'top-bar') {
    return (
      <Button data-assistant-entry variant="outline" color="white" size="compact-md" radius={8} leftSection={icon}
        onClick={(e) => onClick(e.currentTarget)} style={{ flexShrink: 0 }}>
        Ask the assistant
      </Button>
    );
  }
  return (
    <Button data-assistant-entry radius="xl" size="md" leftSection={icon} onClick={(e) => onClick(e.currentTarget)}
      style={{ position: 'fixed', right: 16, bottom: 16, zIndex: 180, boxShadow: '0 6px 18px rgba(30, 50, 110, 0.28)' }}>
      Ask the assistant
    </Button>
  );
}

function RecentChats({ a }: { a: AssistantApi }) {
  const recent = (a.threads ?? []).slice(0, 3);
  if (recent.length === 0) return null;
  return (
    <Stack gap={6}>
      <Text size="xs" c="dimmed">Recent chats</Text>
      {recent.map((t) => (
        <UnstyledButton key={t.id} onClick={() => { a.selectChat(t.id); a.fullScreen(); }} p={8}
          style={{ display: 'block', width: '100%', background: 'var(--mantine-color-white)', border: '1px solid var(--mantine-color-gray-3)', borderRadius: 8 }}>
          <Text size="sm" fw={700} truncate="end">{t.title}</Text>
          <Text size="xs" c="dimmed">{topicText(t.topic, t.topicLabel)} · <WhenAgo iso={t.updatedAt} /></Text>
        </UnstyledButton>
      ))}
    </Stack>
  );
}

function NewChatIntro({ a }: { a: AssistantApi }) {
  const { chat } = a;
  const label = topicText(chat.topic, chat.topic?.kind === 'vm' ? chat.topicLabel ?? a.machineName(chat.topic.vmId) : chat.topicLabel);
  return (
    <Stack gap="sm">
      <div>
        <Text fw={700} size="sm">New chat</Text>
        <Text size="sm" c="dimmed">
          {chat.topic
            ? <>The topic is <b>{label}</b>, from the screen you opened this on (remove it with ✕ before sending).</>
            : 'No topic; you can ask a general question.'}
          {' '}Type your question or pick one:
        </Text>
      </div>
      <Starters a={a} />
      <RecentChats a={a} />
    </Stack>
  );
}

function DrawerHeader({ a, title }: { a: AssistantApi; title: ReactNode }) {
  return (
    <Stack gap={6} px="sm" py={10} style={{ borderBottom: '1px solid var(--mantine-color-gray-3)' }}>
      <Group gap="xs" wrap="nowrap">
        <Box style={{ flex: '1 1 auto', minWidth: 0 }}>{title}</Box>
        {a.chat.threadId || a.pending ? <Button size="compact-sm" variant="default" onClick={() => a.newChat(a.screen.topic, a.screen.label)}>+ New</Button> : null}
        <Button size="compact-sm" variant="default" onClick={a.fullScreen}>Full screen</Button>
        <Button size="compact-sm" variant="default" aria-label="Close (Esc)" onClick={a.closeDrawer}>✕</Button>
      </Group>
      <Box><TopicChip a={a} /></Box>
    </Stack>
  );
}

function DrawerBody({ a }: { a: AssistantApi }) {
  return (
    <>
      <Box p="sm" style={{ flex: 1, minHeight: 0, overflowY: 'auto', background: 'var(--mantine-color-gray-0)' }}>
        <Messages empty={<NewChatIntro a={a} />} />
      </Box>
      <Box px="sm" py={10} style={{ borderTop: '1px solid var(--mantine-color-gray-3)' }}>
        <Composer note={DRAWER_NOTE} />
      </Box>
    </>
  );
}

export function AssistantDrawer() {
  const a = useAssistant();
  const narrow = useAssistantNarrow();
  const panel = useRef<HTMLDivElement>(null);
  const open = !!a && a.enabled && a.drawerOpen;
  // Wide: focus moves INTO the panel when it opens (it is not modal, so nothing else is trapped).
  useEffect(() => { if (open && !narrow) panel.current?.focus(); }, [open, narrow]);
  // Narrow: the page behind the full-screen dialog is inert (no focus, no clicks, not read out) while it is open.
  useEffect(() => {
    if (!open || !narrow) return undefined;
    const roots = Array.from(document.querySelectorAll<HTMLElement>('[data-assistant-inert-root]'));
    roots.forEach((r) => r.setAttribute('inert', ''));
    return () => roots.forEach((r) => r.removeAttribute('inert'));
  }, [open, narrow]);
  if (!a || !open) return null;

  if (narrow) {
    return (
      <Modal.Root opened onClose={a.closeDrawer} fullScreen trapFocus returnFocus={false} closeOnEscape>
        <Modal.Content aria-label="Assistant" data-assistant-chat>
          <Stack gap={0} h="100dvh">
            <DrawerHeader a={a} title={<Modal.Title fw={700}>Assistant</Modal.Title>} />
            <DrawerBody a={a} />
          </Stack>
        </Modal.Content>
      </Modal.Root>
    );
  }
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') { e.stopPropagation(); a.closeDrawer(); }
  };
  return (
    <Paper
      ref={panel}
      data-assistant-chat
      role="dialog"
      aria-modal="false"
      aria-labelledby="assistant-drawer-title"
      tabIndex={-1}
      onKeyDown={onKeyDown}
      shadow="xl"
      radius={0}
      style={{ position: 'fixed', top: 58, right: 0, bottom: 0, width: 400, maxWidth: '100%', zIndex: 190, display: 'flex', flexDirection: 'column', outline: 'none' }}
    >
      <DrawerHeader a={a} title={<Text id="assistant-drawer-title" fw={700}>Assistant</Text>} />
      <DrawerBody a={a} />
    </Paper>
  );
}
