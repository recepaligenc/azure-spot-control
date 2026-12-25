import { useEffect, useRef, type ReactNode } from 'react';
import { Alert, Badge, Box, Button, CloseButton, Group, Stack, Text, Textarea, Tooltip } from '@mantine/core';
import { ASSISTANT_QUESTION_MAX_CHARS, type AssistantMessageV1 } from '@idlezero/contracts';
import { useAssistant, type AssistantApi } from './AssistantProvider';
import { sourceLine, starters, topicText } from './topics';

/**
 * The pieces the Assistant page and the drawer share (approved Mock 2 `.bub`, `.cmp`, the drawer's topic chip): the
 * messages of the open chat, the composer with the month's usage, and the topic chip. Questions sit on the right, answers on
 * the left; every answer lists the records it considered ("Records read"), each one not read with its reason in plain
 * words, and its proposed actions as buttons that only open the product's own confirm dialog or page.
 */

/**
 * Keep keyboard focus inside the chat when the control that had it goes away (the topic's ✕, a starter, a disabled Send):
 * the chat's own container when it is focusable (the drawer), else the question box. `[data-assistant-chat]` marks it.
 */
export function refocusChat(from: HTMLElement): void {
  const root = from.closest<HTMLElement>('[data-assistant-chat]');
  if (!root) return;
  if (root.hasAttribute('tabindex')) root.focus();
  else root.querySelector<HTMLTextAreaElement>('textarea')?.focus();
}

/** "Topic: spot-blocked ✕" before the first question (removable), "Topic: Cost" (fixed) after it. */
export function TopicChip({ a }: { a: AssistantApi }) {
  const { chat } = a;
  const label = topicText(chat.topic, chat.topic?.kind === 'vm' ? chat.topicLabel ?? a.machineName(chat.topic.vmId) : chat.topicLabel);
  const fixed = !!chat.threadId || !!a.pending;
  if (fixed) {
    return (
      <Tooltip label="The topic of a sent chat does not change; start a new chat for another topic">
        <Badge variant="light" color="gray" size="lg" tt="none" style={{ maxWidth: '100%' }}>Topic: {label}</Badge>
      </Tooltip>
    );
  }
  if (!chat.topic) return <Badge variant="light" color="gray" size="lg" tt="none">Topic: general</Badge>;
  return (
    <Badge variant="light" color="brand" size="lg" tt="none" style={{ maxWidth: '100%' }}
      rightSection={<CloseButton size="xs" aria-label="Remove topic" onClick={(e) => { const el = e.currentTarget; a.removeTopic(); refocusChat(el); }} />}>
      Topic: {label}
    </Badge>
  );
}

function Answer({ m, a }: { m: AssistantMessageV1; a: AssistantApi }) {
  if (m.failed) {
    // A failed answer says what happened; nothing was invented, so it is a calm notice rather than a bubble.
    return <Alert color="gray" variant="light" title="No answer this time" maw="92%">{m.text}</Alert>;
  }
  const sources = m.sources ?? [];
  const actions = m.actions ?? [];
  return (
    <Box data-author="assistant" p="sm" maw="92%" style={{ background: 'var(--mantine-color-white)', border: '1px solid var(--mantine-color-gray-3)', borderRadius: 12 }}>
      <Text size="sm" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{m.text}</Text>
      {actions.length > 0 ? (
        <Stack gap={4} mt="xs">
          <Group gap="xs" wrap="wrap">
            {actions.map((act, i) => (
              <Button key={`${act.kind}-${i}`} size="xs" variant={i === 0 ? 'filled' : 'default'} onClick={() => a.runAction(act)}>{act.label}</Button>
            ))}
          </Group>
          <Text size="xs" c="dimmed">A button opens the usual confirm dialog or page. The assistant does not change anything itself.</Text>
        </Stack>
      ) : null}
      {sources.length > 0 ? (
        <Box component="details" mt="xs" style={{ fontSize: 'var(--mantine-font-size-sm)' }}>
          <Box component="summary" style={{ cursor: 'pointer', fontWeight: 700, color: 'var(--mantine-color-brand-7)' }}>Records read ({sources.length})</Box>
          <Box component="ul" m={0} mt={6} pl={18}>
            {sources.map((s, i) => <li key={`${s.source}-${i}`}><Text size="sm" span>{sourceLine(s)}</Text></li>)}
          </Box>
        </Box>
      ) : null}
    </Box>
  );
}

const Question = ({ text }: { text: string }) => (
  <Box data-author="user" ml="auto" maw="85%" px="sm" py={8}
    style={{ background: 'var(--mantine-color-brand-filled)', color: 'var(--mantine-color-white)', borderRadius: 12 }}>
    <Text size="sm" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{text}</Text>
  </Box>
);

/** The open chat's messages, the question in flight, the hidden-answers line and a refused question's notice. */
export function Messages({ empty }: { empty: ReactNode }) {
  const a = useAssistant();
  const end = useRef<HTMLDivElement>(null);
  const count = (a?.thread?.messages.length ?? 0) + (a?.pending ? 1 : 0);
  useEffect(() => { end.current?.scrollIntoView?.({ block: 'end' }); }, [count]);
  if (!a) return null;
  const { thread, pending, askError, chat } = a;
  const messages = thread?.messages ?? [];
  const loading = !!chat.threadId && !thread && !a.threadError;
  return (
    <Stack gap="sm" role="log" aria-label="Conversation" aria-live="polite">
      {thread && thread.hiddenCount > 0 ? (
        <Text size="xs" c="dimmed" ta="center">Some earlier answers are hidden because your role changed.</Text>
      ) : null}
      {a.threadError ? <Alert color="gray" variant="light" title="This chat could not be opened">{a.threadError}</Alert> : null}
      {loading ? <Text size="sm" c="dimmed" role="status">Opening the chat…</Text> : null}
      {!chat.threadId && !pending && messages.length === 0 ? empty : null}
      {messages.map((m) => (m.author === 'user' ? <Question key={m.id} text={m.text} /> : <Answer key={m.id} m={m} a={a} />))}
      {pending ? (
        <>
          <Question text={pending} />
          <Text size="sm" c="dimmed" role="status">Reading the records…</Text>
        </>
      ) : null}
      {askError ? <Alert color="yellow" variant="light" title="The question was not answered">{askError}</Alert> : null}
      <div ref={end} />
    </Stack>
  );
}

/** Ready questions for the open chat's topic, as real buttons; one sends that question. */
export function Starters({ a }: { a: AssistantApi }) {
  return (
    <Group gap="xs" wrap="wrap">
      {starters(a.chat.topic).map((q) => (
        <Button key={q} size="compact-sm" variant="light" radius="xl" disabled={!!a.pending}
          onClick={(e) => { const el = e.currentTarget; void a.ask(q); el.closest<HTMLElement>('[data-assistant-chat]')?.querySelector<HTMLTextAreaElement>('textarea')?.focus(); }}>
          {q}
        </Button>
      ))}
    </Group>
  );
}

/** The question box, Send, and "<used> of <limit> questions this month". */
export function Composer({ note, autoFocus = false }: { note: string; autoFocus?: boolean }) {
  const a = useAssistant();
  if (!a) return null;
  const usage = a.status?.usage;
  const atLimit = !!usage && usage.used >= usage.limit;
  const send = () => { if (a.chat.draft.trim() && !a.pending && !atLimit) void a.ask(a.chat.draft); };
  return (
    <Stack gap={6}>
      <Group gap="xs" align="flex-end" wrap="nowrap">
        <Textarea
          aria-label="Your question"
          placeholder={a.chat.threadId ? 'Continue…' : 'Ask something…'}
          value={a.chat.draft}
          onChange={(e) => a.setDraft(e.currentTarget.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } }}
          maxLength={ASSISTANT_QUESTION_MAX_CHARS}
          autosize
          minRows={1}
          maxRows={6}
          autoFocus={autoFocus}
          style={{ flex: 1, minWidth: 0 }}
        />
        <Button onClick={(e) => { const el = e.currentTarget; send(); el.closest<HTMLElement>('[data-assistant-chat]')?.querySelector<HTMLTextAreaElement>('textarea')?.focus(); }}
          disabled={!a.chat.draft.trim() || !!a.pending || atLimit} loading={!!a.pending}>Send</Button>
      </Group>
      {usage ? (
        <Text size="xs" c={atLimit ? 'red.8' : 'dimmed'}>
          {usage.used} of {usage.limit} questions this month{atLimit ? ' — the limit is reached; an organisation admin can raise it in Settings → Assistant.' : ''}
        </Text>
      ) : null}
      <Text size="xs" c="dimmed">{note}</Text>
    </Stack>
  );
}
