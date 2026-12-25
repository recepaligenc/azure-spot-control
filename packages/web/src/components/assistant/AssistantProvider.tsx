import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type {
  AssistantActionV1, AssistantStatusV1, AssistantThreadSummaryV1, AssistantThreadV1, AssistantTopicV1, AssistantUsageV1,
} from '@idlezero/contracts';
import { api, ApiError } from '../../api';
import { debugLog } from '../../lib/debug';
import type { SaasView, Workspace } from '../SaasSidebar';
import { sameTopic, screenTopic } from './topics';

/**
 * ONE shared chat state for the Assistant page and the drawer (UI-P1-003 wave 8, BUILD-PLAN "Assistant drawer", Codex R1–R4).
 *
 * The drawer and the page are two VIEWS of the same open chat: its thread id (set by the first answer), its topic and the
 * unsent draft live here, so closing the drawer, changing pages and reopening it loses nothing, and "Full screen" simply
 * shows the same chat on the Assistant page. A question in flight is bound to the chat it was asked in (its `key`), not
 * to whatever is open when the answer arrives: the answer lands in its own thread even if the person moved on.
 *
 * LIFETIME = THE SHELL'S. This provider is mounted inside `SaasShell`, which App keys by the active organisation and
 * unmounts on sign-out, so an organisation switch or a sign-out drops every cached thread list, thread and draft with it
 * — the same boundary the rest of the shell's per-org state relies on. Nothing here is written to browser storage.
 *
 * It never acts: a proposed action is handed to the shell (`onAction`), which opens the machine page's normal confirm
 * dialog or navigates. No mutating route is called from the chat.
 */

/** The open chat. `key` identifies it before it has a thread id (`n:<seq>`) and after (`t:<threadId>`). */
export interface ChatState {
  key: string;
  threadId: string | null;
  topic: AssistantTopicV1 | null;
  /** Machine name for a machine topic, when known. */
  topicLabel: string | null;
  draft: string;
}
/** A first question still waiting for its answer: listed at the top of the thread list at once. */
export interface PendingNewChat { key: string; title: string; topic: AssistantTopicV1 | null; topicLabel: string | null }
export type EntryFrom = 'top-bar' | 'fab' | 'why-box' | 'event';

export interface AssistantApi {
  status: AssistantStatusV1 | null;
  enabled: boolean;
  refreshStatus: () => void;
  threads: AssistantThreadSummaryV1[] | null;
  threadsError: string | null;
  loadThreads: () => void;
  pendingNew: PendingNewChat[];
  chat: ChatState;
  /** The open chat's thread, when it has one and it has loaded. */
  thread: AssistantThreadV1 | null;
  threadError: string | null;
  /** The question in flight for the OPEN chat, if any. */
  pending: string | null;
  /** Why the open chat's last question was not answered (a calm notice, never an invented answer). */
  askError: string | null;
  setDraft: (draft: string) => void;
  removeTopic: () => void;
  ask: (text: string) => Promise<void>;
  newChat: (topic: AssistantTopicV1 | null, label?: string | null) => void;
  selectChat: (idOrKey: string) => void;
  rename: (id: string, title: string) => Promise<void>;
  remove: (id: string) => Promise<void>;
  drawerOpen: boolean;
  openDrawer: (opts: { from: EntryFrom; opener?: HTMLElement | null; topic?: AssistantTopicV1 | null; label?: string | null }) => void;
  closeDrawer: () => void;
  fullScreen: () => void;
  /** The screen the open chat would get as its topic now (the drawer explains it). */
  screen: { topic: AssistantTopicV1 | null; label: string | null };
  machineName: (vmId: string) => string | null;
  noteMachine: (vmId: string, name: string) => void;
  runAction: (action: AssistantActionV1) => void;
  onAssistantPage: boolean;
}

const AssistantContext = createContext<AssistantApi | null>(null);
/** The shared chat state, or null outside the shell (components render no assistant entry then). */
export const useAssistant = (): AssistantApi | null => useContext(AssistantContext);

/** The shell reads the status itself (the sidebar entry hides when it is off) and hands it to the provider. */
export function useAssistantStatus(): { status: AssistantStatusV1 | null; refresh: () => void; setUsage: (u: AssistantUsageV1) => void } {
  const [status, setStatus] = useState<AssistantStatusV1 | null>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const refresh = useCallback(() => {
    api.mt.assistant.status().then(
      (s) => { debugLog('assistant.status', { enabled: s.enabled, used: s.usage.used, limit: s.usage.limit }); if (alive.current) setStatus(s); },
      // Fail closed for the ENTRY POINTS only: an unreadable status shows no assistant entry (the server still decides).
      (e: unknown) => { debugLog('assistant.status.failed', { status: e instanceof ApiError ? e.status : null }); if (alive.current) setStatus(null); },
    );
  }, []);
  useEffect(() => { refresh(); }, [refresh]);
  const setUsage = useCallback((usage: AssistantUsageV1) => setStatus((s) => (s ? { ...s, usage } : s)), []);
  return { status, refresh, setUsage };
}

const message = (e: unknown): string => {
  if (e instanceof ApiError) {
    if (e.status === 403) return 'The assistant is turned off for your organisation, or your role may not use it.';
    if (e.status === 404) return 'This chat or machine is no longer available to you.';
    if (e.status === 429) return e.message || 'The question limit is reached. Please try again later.';
    return e.message;
  }
  return e instanceof Error ? e.message : 'The question could not be sent.';
};
const without = <T,>(m: Record<string, T>, k: string): Record<string, T> => { const { [k]: _gone, ...rest } = m; return rest; };

export function AssistantProvider({
  status, refreshStatus, setUsage, view, entityId, workspace, onNavigate, onAction, children,
}: {
  status: AssistantStatusV1 | null;
  refreshStatus: () => void;
  setUsage: (u: AssistantUsageV1) => void;
  view: SaasView;
  entityId: string | null;
  workspace: Workspace;
  onNavigate: (v: SaasView) => void;
  onAction: (action: AssistantActionV1) => void;
  children: ReactNode;
}) {
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const seq = useRef(0);
  const [machines, setMachines] = useState<Record<string, string>>({});
  const machineName = useCallback((id: string) => machines[id] ?? null, [machines]);
  const noteMachine = useCallback((id: string, name: string) => setMachines((m) => (m[id] === name ? m : { ...m, [id]: name })), []);
  const screen = useMemo(() => screenTopic(view, entityId, workspace, machineName), [view, entityId, workspace, machineName]);

  const [threads, setThreads] = useState<AssistantThreadSummaryV1[] | null>(null);
  const [threadsError, setThreadsError] = useState<string | null>(null);
  const [cache, setCache] = useState<Record<string, AssistantThreadV1>>({});
  const [threadErrors, setThreadErrors] = useState<Record<string, string>>({});
  const [pending, setPending] = useState<Record<string, string>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [pendingNew, setPendingNew] = useState<PendingNewChat[]>([]);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const fresh = useCallback((topic: AssistantTopicV1 | null, label: string | null): ChatState =>
    ({ key: `n:${++seq.current}`, threadId: null, topic, topicLabel: label, draft: '' }), []);
  const [chat, setChat] = useState<ChatState>(() => ({ key: 'n:0', threadId: null, topic: null, topicLabel: null, draft: '' }));
  const chatRef = useRef(chat);
  chatRef.current = chat;
  const pendingRef = useRef(pending);
  pendingRef.current = pending;

  const [drawerOpen, setDrawerOpen] = useState(false);
  const opener = useRef<HTMLElement | null>(null);

  const loadThreads = useCallback(() => {
    api.mt.assistant.threads().then(
      (list) => { if (alive.current) { setThreads(list); setThreadsError(null); } },
      (e: unknown) => { debugLog('assistant.threads.failed', { status: e instanceof ApiError ? e.status : null }); if (alive.current) setThreadsError(message(e)); },
    );
  }, []);

  const loadThread = useCallback((id: string) => {
    api.mt.assistant.thread(id).then(
      (t) => { if (alive.current) { setCache((c) => ({ ...c, [id]: t })); setThreadErrors((m) => without(m, id)); } },
      (e: unknown) => { debugLog('assistant.thread.failed', { threadId: id, status: e instanceof ApiError ? e.status : null }); if (alive.current) setThreadErrors((m) => ({ ...m, [id]: message(e) })); },
    );
  }, []);
  // The open chat's thread is read when it is first opened (and kept while the shell lives).
  useEffect(() => { if (chat.threadId && !cache[chat.threadId]) loadThread(chat.threadId); }, [chat.threadId, cache, loadThread]);

  /** Switch the open chat, keeping the one being left's unsent draft for when it is opened again. */
  const switchTo = useCallback((next: ChatState) => {
    const cur = chatRef.current;
    setDrafts((d) => ({ ...d, [cur.key]: cur.draft }));
    setChat({ ...next, draft: next.draft || drafts[next.key] || '' });
  }, [drafts]);

  const newChat = useCallback((topic: AssistantTopicV1 | null, label: string | null = null) => {
    debugLog('assistant.chat.new', { topic: topic?.kind ?? 'none' });
    switchTo(fresh(topic, label));
  }, [fresh, switchTo]);

  const selectChat = useCallback((idOrKey: string) => {
    const waiting = pendingNew.find((p) => p.key === idOrKey);
    if (waiting) { switchTo({ key: waiting.key, threadId: null, topic: waiting.topic, topicLabel: waiting.topicLabel, draft: '' }); return; }
    const summary = threads?.find((t) => t.id === idOrKey);
    debugLog('assistant.chat.open', { threadId: idOrKey });
    switchTo({ key: `t:${idOrKey}`, threadId: idOrKey, topic: summary?.topic ?? null, topicLabel: summary?.topicLabel ?? null, draft: '' });
  }, [pendingNew, threads, switchTo]);

  const setDraft = useCallback((draft: string) => setChat((c) => ({ ...c, draft })), []);
  const removeTopic = useCallback(() => {
    // Only before the first question: a sent chat's topic is fixed (another topic is a new chat).
    setChat((c) => (c.threadId || pendingRef.current[c.key] ? c : { ...c, topic: null, topicLabel: null }));
    debugLog('assistant.topic.removed', {});
  }, []);

  const ask = useCallback(async (raw: string) => {
    const text = raw.trim();
    const c = chatRef.current;
    if (!text || pendingRef.current[c.key]) return;
    const started = performance.now();
    debugLog('assistant.ask.start', { chat: c.key, threadId: c.threadId, topic: c.topic?.kind ?? 'none' });
    setPending((p) => ({ ...p, [c.key]: text }));
    setErrors((m) => without(m, c.key));
    if (!c.threadId) setPendingNew((list) => [{ key: c.key, title: text, topic: c.topic, topicLabel: c.topicLabel }, ...list]);
    setChat((cur) => (cur.key === c.key ? { ...cur, draft: '' } : cur));
    try {
      // The topic goes ONLY with the first question, and only if it was not removed (no machine id is sent then).
      const res = await api.mt.assistant.ask(c.threadId ? { threadId: c.threadId, text } : { topic: c.topic, text });
      const ms = Math.round(performance.now() - started);
      debugLog('assistant.ask.end', { chat: c.key, threadId: res.thread.id, ms, outcome: res.answer.failed ? 'failed-answer' : 'answered' });
      if (!alive.current) return;
      const id = res.thread.id;
      setCache((cache0) => {
        const prev = cache0[id];
        if (prev) return { ...cache0, [id]: { ...prev, ...res.thread, messages: [...prev.messages, res.question, res.answer] } };
        // A follow-up in a thread that was never loaded here: read it whole rather than show only the last pair.
        if (c.threadId) return cache0;
        return { ...cache0, [id]: { ...res.thread, messages: [res.question, res.answer], hiddenCount: 0 } };
      });
      if (c.threadId && !cache[id]) loadThread(id);
      setThreads((list) => [res.thread, ...(list ?? []).filter((t) => t.id !== id)]);
      setPendingNew((list) => list.filter((p) => p.key !== c.key));
      // The answer stays bound to its chat: the open chat follows it only if it is still that chat.
      setChat((cur) => (cur.key === c.key ? { ...cur, key: `t:${id}`, threadId: id, topic: res.thread.topic, topicLabel: res.thread.topicLabel } : cur));
      setUsage(res.usage);
    } catch (e) {
      const ms = Math.round(performance.now() - started);
      debugLog('assistant.ask.end', { chat: c.key, threadId: c.threadId, ms, outcome: 'refused', status: e instanceof ApiError ? e.status : null });
      if (!alive.current) return;
      setErrors((m) => ({ ...m, [c.key]: message(e) }));
      setPendingNew((list) => list.filter((p) => p.key !== c.key));
      // Give the question back so it is not lost (only if nothing new was typed meanwhile).
      setChat((cur) => (cur.key === c.key && !cur.draft ? { ...cur, draft: text } : cur));
      if (e instanceof ApiError && (e.status === 403 || e.status === 429)) refreshStatus();
    } finally {
      if (alive.current) setPending((p) => without(p, c.key));
    }
  }, [cache, loadThread, refreshStatus, setUsage]);

  const rename = useCallback(async (id: string, title: string) => {
    const s = await api.mt.assistant.rename(id, title);
    debugLog('assistant.chat.renamed', { threadId: id });
    if (!alive.current) return;
    setThreads((list) => (list ?? []).map((t) => (t.id === id ? s : t)));
    setCache((c) => (c[id] ? { ...c, [id]: { ...c[id], title: s.title } } : c));
  }, []);

  const remove = useCallback(async (id: string) => {
    await api.mt.assistant.remove(id);
    debugLog('assistant.chat.deleted', { threadId: id });
    if (!alive.current) return;
    setThreads((list) => (list ?? []).filter((t) => t.id !== id));
    setCache((c) => without(c, id));
    if (chatRef.current.threadId === id) setChat(fresh(null, null));
  }, [fresh]);

  const openDrawer = useCallback<AssistantApi['openDrawer']>(({ from, opener: el, topic, label }) => {
    opener.current = el ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    const c = chatRef.current;
    const busy = !!c.threadId || !!pendingRef.current[c.key];
    if (topic !== undefined) {
      // An entry that NAMES its topic (the "why" box, an event) starts a chat about it — unless the open chat is that
      // same unsent chat, whose draft is kept.
      if (busy || !sameTopic(c.topic, topic)) switchTo(fresh(topic, label ?? null));
      else if (label && !c.topicLabel) setChat({ ...c, topicLabel: label });
    } else if (!busy && !c.draft) {
      // The top bar / floating button: an open chat (sent, or with a draft) is reopened as it was; an empty new chat
      // takes the topic of the screen it is opened from.
      setChat({ ...c, topic: screen.topic, topicLabel: screen.label });
    }
    debugLog('assistant.open', { from, chat: c.key, threadId: c.threadId, topic: (topic === undefined ? screen.topic : topic)?.kind ?? 'none' });
    setDrawerOpen(true);
    loadThreads();
  }, [fresh, switchTo, screen, loadThreads]);

  const closeDrawer = useCallback(() => {
    debugLog('assistant.close', { chat: chatRef.current.key });
    setDrawerOpen(false);
  }, []);
  // Focus returns to the button that opened the drawer once it has closed (Codex R3).
  const wasOpen = useRef(false);
  useEffect(() => {
    if (wasOpen.current && !drawerOpen) {
      const el = opener.current;
      if (el && el.isConnected) el.focus();
      else document.querySelector<HTMLElement>('[data-assistant-entry]')?.focus();
    }
    wasOpen.current = drawerOpen;
  }, [drawerOpen]);
  // The Assistant page shows the same chat full size: arriving there closes the side panel.
  useEffect(() => { if (view === 'assistant') setDrawerOpen(false); }, [view]);

  const fullScreen = useCallback(() => {
    debugLog('assistant.full-screen', { chat: chatRef.current.key, threadId: chatRef.current.threadId });
    setDrawerOpen(false);
    onNavigate('assistant');
  }, [onNavigate]);

  const runAction = useCallback((action: AssistantActionV1) => {
    debugLog('assistant.action', { kind: action.kind, vmId: action.vmId ?? null, page: action.page ?? null });
    setDrawerOpen(false);
    onAction(action);
  }, [onAction]);

  const value = useMemo<AssistantApi>(() => ({
    status,
    enabled: status?.enabled === true,
    refreshStatus,
    threads,
    threadsError,
    loadThreads,
    pendingNew,
    chat,
    thread: chat.threadId ? cache[chat.threadId] ?? null : null,
    threadError: chat.threadId ? threadErrors[chat.threadId] ?? null : null,
    pending: pending[chat.key] ?? null,
    askError: errors[chat.key] ?? null,
    setDraft, removeTopic, ask, newChat, selectChat, rename, remove,
    drawerOpen, openDrawer, closeDrawer, fullScreen,
    screen, machineName, noteMachine, runAction,
    onAssistantPage: view === 'assistant',
  }), [status, refreshStatus, threads, threadsError, loadThreads, pendingNew, chat, cache, threadErrors, pending, errors, setDraft, removeTopic, ask,
    newChat, selectChat, rename, remove, drawerOpen, openDrawer, closeDrawer, fullScreen, screen, machineName, noteMachine, runAction, view]);

  return <AssistantContext.Provider value={value}>{children}</AssistantContext.Provider>;
}
